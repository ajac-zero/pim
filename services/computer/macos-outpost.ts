/**
 * Native macOS Outpost bridge for `pim-computer.ts`.
 *
 * Delegates macOS-only native operations (descriptor-relative no-follow scoped file access via
 * POSIX `openat`/`O_NOFOLLOW`/`fstatat`/`renameat`, Keychain secret lookup, authenticated local
 * IPC with the SwiftUI menu-bar app, TCC permission inspection, interactive macOS PTY terminals,
 * agent-owned Chrome discovery, and ScreenCaptureKit/AXUIElement/CGEvent desktop control) to the
 * compiled Swift `pim-outpost-helper`. Never falls back to `realpath`-only checks for scoped files
 * on macOS, and never depends on Linux `displayd` or `/proc`.
 */
import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { type GuestPty, GuestTerminals } from "./guest-terminal.ts";
import { buildDarwinChildEnv, type OutpostControl, type OutpostPermissions, resolvePosixShell } from "./outpost-control.ts";
import type { DriverHost, DriverResult, ScreenChannel, ScreenHost } from "./pim-computer.ts";

export type NativeFileConflict = {
	readonly error: "conflict";
	readonly code: "hash_mismatch" | "missing" | "exists";
	readonly path: string;
	readonly expectedHash: string;
	readonly currentHash: string | null;
	readonly currentSize: number | null;
	readonly currentMtime: number | null;
};

export type NativeFileErrorPayload = {
	readonly code: string;
	readonly message: string;
	readonly conflict?: NativeFileConflict;
};

export type NativeFileOpRequest = {
	readonly op: "static_read" | "static_list" | "static_identity" | "static_mkdir" | "static_write";
	readonly baseRoot: string;
	readonly root: string;
	readonly path?: string;
	readonly text?: string;
	readonly data?: string;
	readonly expectedRevision?: string;
	readonly mode?: number;
	readonly limit?: number;
};

export type IPCResponse<T = unknown> = {
	readonly id: string;
	readonly ok: boolean;
	readonly result?: T;
	readonly error?: { readonly code: string; readonly message: string };
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELPER_TIMEOUT_MS = 30_000;
const MAX_IPC_BYTES = 4 * 1024 * 1024;
const MAX_BOOTSTRAP_BYTES = 64 * 1024;

let cachedHelperBin: string | undefined;

/** Caches the resolved `pim-outpost-helper` path in process memory so `PIM_MACOS_HELPER_BIN` does not stay in `process.env`. */
export function setMacOSHelperBin(binPath: string | undefined): void {
	const trimmed = binPath?.trim();
	cachedHelperBin = trimmed ? trimmed : undefined;
}

export type OneShotBootstrapPayload = {
	readonly outpostId?: string;
	readonly origin?: string;
	readonly token?: string;
	readonly grantedRoots?: string[];
	readonly helperBin?: string;
};

/**
 * Reads a bounded, one-shot JSON bootstrap payload from an inherited pipe (such as `process.stdin`
 * opened by `PimOutpostApp` and closed immediately after writing). Never reads from argv, env,
 * files, or the helper CLI.
 */
export async function readOneShotCredentialFromStream(
	stream: NodeJS.ReadableStream,
	timeoutMs = 5_000,
): Promise<OneShotBootstrapPayload | null> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let done = false;
		const finish = (fn: () => void) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			stream.removeListener("data", onData);
			stream.removeListener("end", onEnd);
			stream.removeListener("error", onError);
			fn();
		};
		const timer = setTimeout(() => {
			finish(() => reject(new Error("Timed out reading one-shot Outpost credential from stdin pipe")));
		}, timeoutMs);
		const onData = (chunk: Buffer | string) => {
			const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			total += buf.byteLength;
			if (total > MAX_BOOTSTRAP_BYTES) {
				finish(() => reject(new Error("One-shot Outpost credential payload exceeded size limit")));
				return;
			}
			chunks.push(buf);
		};
		const onError = (err: Error) => {
			finish(() => reject(err));
		};
		const onEnd = () => {
			finish(() => {
				const raw = Buffer.concat(chunks).toString("utf8").trim();
				if (!raw) return resolve(null);
				try {
					const parsed = JSON.parse(raw) as Record<string, unknown>;
					if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
						return reject(new Error("One-shot Outpost credential payload must be a JSON object"));
					}
					const roots = Array.isArray(parsed.grantedRoots)
						? parsed.grantedRoots.filter((item): item is string => typeof item === "string")
						: undefined;
					resolve({
						...(typeof parsed.outpostId === "string" ? { outpostId: parsed.outpostId } : {}),
						...(typeof parsed.origin === "string" ? { origin: parsed.origin } : {}),
						...(typeof parsed.token === "string" ? { token: parsed.token } : {}),
						...(roots ? { grantedRoots: roots } : {}),
						...(typeof parsed.helperBin === "string" ? { helperBin: parsed.helperBin } : {}),
					});
				} catch {
					reject(new Error("One-shot Outpost credential payload is not valid JSON"));
				}
			});
		};
		stream.on("data", onData);
		stream.on("end", onEnd);
		stream.on("error", onError);
	});
}

/**
 * Resolves the native `pim-outpost-helper` executable path on macOS:
 * 1. Explicit `PIM_MACOS_HELPER_BIN` environment variable (used in CI/tests; scrubbed from `process.env` at startup).
 * 2. In-memory path supplied by `PimOutpostApp` over the one-shot stdin bootstrap pipe.
 * 3. Sibling `pim-outpost-helper` next to the bundled engine inside `PimOutpost.app/Contents/MacOS/`.
 * 4. Local SwiftPM build outputs under `services/computer/macos/.build/{release,debug}/pim-outpost-helper`.
 */
export async function resolveMacOSHelperBin(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
	if (env.PIM_MACOS_HELPER_BIN !== undefined) {
		const explicit = env.PIM_MACOS_HELPER_BIN.trim();
		if (!explicit) return null;
		return (await fs.access(explicit, fs.constants.X_OK).then(() => true, () => false)) ? explicit : null;
	}
	if (cachedHelperBin) {
		return (await fs.access(cachedHelperBin, fs.constants.X_OK).then(() => true, () => false)) ? cachedHelperBin : null;
	}
	const candidates = [
		path.resolve(HERE, "..", "..", "MacOS", "pim-outpost-helper"),
		path.join(HERE, "macos", ".build", "release", "pim-outpost-helper"),
		path.join(HERE, "macos", ".build", "debug", "pim-outpost-helper"),
	];
	for (const candidate of candidates) {
		if (await fs.access(candidate, fs.constants.X_OK).then(() => true, () => false)) return candidate;
	}
	return null;
}

/**
 * Verifies that a local IPC socket's parent directory is owned by the current user, is not a
 * symlink, and has strict `0700` permissions (no group/other bits).
 */
export async function verifySecureIPCDir(socketPath: string): Promise<void> {
	const dir = path.dirname(socketPath);
	const st = await fs.lstat(dir);
	if (!st.isDirectory()) throw new Error(`IPC directory is not a directory: ${dir}`);
	if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
		throw new Error(`IPC directory is not owned by the current user: ${dir}`);
	}
	if ((st.mode & 0o077) !== 0) {
		throw new Error(`IPC directory permissions must be 0700: ${dir}`);
	}
}

/**
 * Sends a single authenticated JSON-line RPC call over the local Unix domain socket.
 * Enforces `0700` parent directory verification and strict `MAX_IPC_BYTES` framing bounds.
 */
export async function callMacOSIPC<T = unknown>(
	socketPath: string,
	method: string,
	params?: Record<string, unknown>,
	timeoutMs = 15_000,
): Promise<IPCResponse<T>> {
	await verifySecureIPCDir(socketPath);
	const id = `node-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
	const payload = `${JSON.stringify({ id, method, ...(params ? { params } : {}) })}\n`;
	if (Buffer.byteLength(payload) > MAX_IPC_BYTES) {
		throw new Error(`IPC request exceeds ${MAX_IPC_BYTES} byte limit`);
	}

	return new Promise((resolve, reject) => {
		const socket = net.createConnection({ path: socketPath });
		let buffer = Buffer.alloc(0);
		let settled = false;
		const finish = (err: Error | null, res?: IPCResponse<T>) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			if (err) reject(err);
			else resolve(res!);
		};
		const timer = setTimeout(() => finish(new Error(`Local IPC call ${method} timed out`)), timeoutMs);
		socket.on("error", (err) => finish(err));
		socket.on("connect", () => {
			socket.write(payload);
		});
		socket.on("data", (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			if (buffer.length > MAX_IPC_BYTES + 1) {
				finish(new Error(`IPC response exceeds ${MAX_IPC_BYTES} byte limit`));
				return;
			}
			const newline = buffer.indexOf(0x0a);
			if (newline >= 0) {
				const line = buffer.subarray(0, newline).toString("utf8");
				try {
					finish(null, JSON.parse(line) as IPCResponse<T>);
				} catch {
					finish(new Error("Malformed JSON response from local IPC server"));
				}
			}
		});
		socket.on("end", () => {
			if (!settled) finish(new Error("Local IPC server closed before answering"));
		});
	});
}

/**
 * Invokes `pim-outpost-helper file-op` over stdin/stdout JSON so scoped file operations on macOS
 * execute exclusively through POSIX `openat(..., O_NOFOLLOW | O_CLOEXEC)` descriptor-relative
 * traversal without exposing file contents in argv or environment variables.
 */
export async function runMacOSFileOp<T = unknown>(
	request: NativeFileOpRequest,
	options: { helperBin?: string | null; env?: NodeJS.ProcessEnv } = {},
): Promise<{ ok: true; result?: T } | { ok: false; error: NativeFileErrorPayload }> {
	const helperBin = options.helperBin !== undefined ? options.helperBin : await resolveMacOSHelperBin(options.env);
	if (!helperBin) {
		return {
			ok: false,
			error: {
				code: "ENOTSUP",
				message: "Scoped app files on macOS require the native pim-outpost-helper descriptor-relative adapter",
			},
		};
	}
	return new Promise((resolve) => {
		const child = execFile(
			helperBin,
			["file-op"],
			{ timeout: HELPER_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
			(error, stdout, stderr) => {
				const raw = stdout.trim();
				if (raw) {
					try {
						resolve(JSON.parse(raw) as { ok: true; result?: T } | { ok: false; error: NativeFileErrorPayload });
						return;
					} catch {
						// Fall through to error handling below.
					}
				}
				resolve({
					ok: false,
					error: {
						code: "EIO",
						message: stderr.trim() || error?.message || "Native macOS file helper failed",
					},
				});
			},
		);
		child.stdin?.end(JSON.stringify(request));
	});
}

/** Queries real macOS Screen Recording, Accessibility, and Chrome availability via `pim-outpost-helper`. */
export async function inspectMacOSPermissions(
	options: { helperBin?: string | null; env?: NodeJS.ProcessEnv } = {},
): Promise<OutpostPermissions> {
	const chromeFallback = (await findMacOSChrome()) ?? null;
	const helperBin = options.helperBin !== undefined ? options.helperBin : await resolveMacOSHelperBin(options.env);
	if (!helperBin) {
		return { screenRecording: false, accessibility: false, chromePath: chromeFallback };
	}
	return new Promise((resolve) => {
		execFile(helperBin, ["permissions"], { timeout: 10_000, maxBuffer: 256 * 1024 }, (error, stdout) => {
			if (error) return resolve({ screenRecording: false, accessibility: false, chromePath: chromeFallback });
			try {
				const parsed = JSON.parse(stdout.trim()) as Partial<OutpostPermissions>;
				resolve({
					screenRecording: parsed.screenRecording === true,
					accessibility: parsed.accessibility === true,
					chromePath: typeof parsed.chromePath === "string" ? parsed.chromePath : chromeFallback,
				});
			} catch {
				resolve({ screenRecording: false, accessibility: false, chromePath: chromeFallback });
			}
		});
	});
}

/**
 * Finds Google Chrome or Chromium on macOS for the explicitly agent-owned browser profile.
 * Safari is desktop-control only and is never returned for CDP/DOM automation.
 */
export async function findMacOSChrome(homeDir: string = os.homedir()): Promise<string | undefined> {
	const candidates = [
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		path.join(homeDir, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
		"/Applications/Chromium.app/Contents/MacOS/Chromium",
		path.join(homeDir, "Applications/Chromium.app/Contents/MacOS/Chromium"),
		"/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
	];
	for (const candidate of candidates) {
		if (await fs.access(candidate, fs.constants.X_OK).then(() => true, () => false)) return candidate;
	}
	return undefined;
}

/** Reads the macOS clipboard via `pbpaste` (never Linux `xclip`/`xsel`/`wl-paste`). */
export async function readMacOSClipboard(): Promise<string> {
	return new Promise((resolve) => {
		execFile("/usr/bin/pbpaste", [], { timeout: 5_000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
			if (error) return resolve("");
			resolve(stdout);
		});
	});
}

/**
 * Notifies the native macOS Outpost host of an engine connection transition and synchronizes
 * `OutpostControl.epoch` with the authoritative session epoch returned by `PimOutpostApp`.
 */
export async function syncMacOSEngineState(
	ipcSocketPath: string,
	control: OutpostControl | undefined,
	state: { readonly connected: boolean; readonly connecting: boolean },
	timeoutMs = 5_000,
): Promise<number | null> {
	const reply = await callMacOSIPC<{ epoch?: number }>(ipcSocketPath, "engine_state", state, timeoutMs);
	const epoch = reply.ok && typeof reply.result?.epoch === "number" ? reply.result.epoch : null;
	if (epoch !== null) control?.syncEpoch(epoch);
	return epoch;
}

function isStaleEpochDriverResult(result: { content?: unknown[]; isError?: boolean } | undefined): boolean {
	if (!result?.isError || !Array.isArray(result.content)) return false;
	return result.content.some(
		(part) =>
			typeof part === "object" &&
			part !== null &&
			typeof (part as { text?: unknown }).text === "string" &&
			(part as { text: string }).text.startsWith("stale_epoch:"),
	);
}

function parseCurrentEpochFromDriverResult(result: { epoch?: unknown; content?: unknown[] } | undefined): number | null {
	if (typeof result?.epoch === "number" && Number.isInteger(result.epoch)) return result.epoch;
	if (!Array.isArray(result?.content)) return null;
	for (const part of result.content) {
		const text = typeof part === "object" && part !== null ? (part as { text?: unknown }).text : undefined;
		if (typeof text === "string") {
			const match = /current epoch is (\d+)/.exec(text);
			if (match) return Number(match[1]);
		}
	}
	return null;
}

/**
 * Desktop driver backed by the native macOS Swift app/helper over the authenticated `0700` Unix
 * domain socket. Never depends on Linux `displayd`, X11, Wayland, or `cua-spacesd`.
 */
export function createMacOSDesktopDriver(ipcSocketPath: string, control?: OutpostControl): DriverHost {
	return {
		async call(tool: string, args: Record<string, unknown>): Promise<DriverResult> {
			const denial = control?.checkCall("driver", { tool, ...args });
			if (denial) {
				return { content: [{ type: "text", text: `${denial.code}: ${denial.message}` }], isError: true };
			}
			const explicitEpoch = typeof args.expectedEpoch === "number" ? args.expectedEpoch : undefined;
			const invoke = (epoch: number | undefined) =>
				callMacOSIPC<{ content?: unknown[]; isError?: boolean; epoch?: number }>(
					ipcSocketPath,
					"desktop_driver_call",
					{
						tool,
						arguments: args,
						...(epoch !== undefined ? { expectedEpoch: epoch } : {}),
					},
					60_000,
				);

			let reply = await invoke(explicitEpoch ?? control?.epoch);

			// When the caller did not pin an explicit epoch and the native host advanced its session
			// epoch (for example after restart, reconnect, pause/resume, or screen unlock), learn the
			// authoritative epoch and retry once. Because stale_epoch rejects before any desktop action
			// executes, retrying once cannot duplicate side effects.
			if (explicitEpoch === undefined && control && reply.ok && isStaleEpochDriverResult(reply.result)) {
				let freshEpoch = parseCurrentEpochFromDriverResult(reply.result);
				if (freshEpoch === null || freshEpoch <= control.epoch) {
					const statusReply = await callMacOSIPC<{ epoch?: number }>(ipcSocketPath, "status", {}, 5_000).catch(() => null);
					if (statusReply?.ok && typeof statusReply.result?.epoch === "number") {
						freshEpoch = statusReply.result.epoch;
					}
				}
				if (freshEpoch !== null && freshEpoch > control.epoch) {
					control.syncEpoch(freshEpoch);
					reply = await invoke(control.epoch);
				}
			}

			if (!reply.ok || !reply.result) {
				return {
					content: [{ type: "text", text: reply.error?.message ?? "Native macOS desktop driver failed" }],
					isError: true,
				};
			}
			return {
				content: Array.isArray(reply.result.content) ? reply.result.content : [],
				...(reply.result.isError === true ? { isError: true } : {}),
			};
		},
	};
}

type PolledScreenFrame = { readonly kind?: string; readonly data?: string };

/**
 * Live desktop stream host backed by the native macOS Swift app's ScreenCaptureKit + VideoToolbox
 * H.264 `MacOSLiveStreamHub` over the authenticated `0700` Unix domain socket. Produces the exact
 * `rcdp.v2` text/binary frames expected by `web/src/lib/computer-screen.ts`, stops capture
 * immediately on close or pause, and never depends on Linux `displayd` or `cua-spacesd`.
 */
export function createMacOSScreenHost(ipcSocketPath: string, control?: OutpostControl): ScreenHost {
	return {
		async open(onMessage: (data: string | Uint8Array) => void, onClose: () => void): Promise<ScreenChannel> {
			const denial = control?.checkCall("screen_open", {});
			if (denial) {
				throw Object.assign(new Error(denial.message), { code: denial.code });
			}
			const opened = await callMacOSIPC<{ sessionId?: string }>(ipcSocketPath, "screen_open", {}, 15_000);
			if (!opened.ok || !opened.result?.sessionId) {
				throw Object.assign(
					new Error(opened.error?.message ?? "Native macOS live stream could not open"),
					{ code: opened.error?.code ?? "EACCES" },
				);
			}
			const sessionId = opened.result.sessionId;
			let closed = false;
			const finish = () => {
				if (closed) return;
				closed = true;
				onClose();
			};
			void (async () => {
				while (!closed) {
					try {
						const polled = await callMacOSIPC<{ closed?: boolean; frames?: PolledScreenFrame[] }>(
							ipcSocketPath,
							"screen_poll",
							{ sessionId, timeoutMs: 250 },
							10_000,
						);
						if (!polled.ok || !polled.result) {
							finish();
							return;
						}
						for (const frame of polled.result.frames ?? []) {
							if (closed) return;
							if (frame.kind === "binary" && typeof frame.data === "string") {
								onMessage(new Uint8Array(Buffer.from(frame.data, "base64")));
							} else if (frame.kind === "text" && typeof frame.data === "string") {
								onMessage(frame.data);
							}
						}
						if (polled.result.closed) {
							finish();
							return;
						}
					} catch {
						finish();
						return;
					}
				}
			})();
			return {
				send(data: string) {
					if (closed) return;
					void callMacOSIPC(ipcSocketPath, "screen_input", { sessionId, data }, 5_000).catch(() => undefined);
				},
				close() {
					if (closed) return;
					closed = true;
					void callMacOSIPC(ipcSocketPath, "screen_close", { sessionId }, 5_000).catch(() => undefined);
					onClose();
				},
			};
		},
		async clipboard(): Promise<string> {
			const reply = await callMacOSIPC<{ text?: string }>(ipcSocketPath, "screen_clipboard", {}, 5_000).catch(() => null);
			if (reply?.ok && typeof reply.result?.text === "string") return reply.result.text;
			return process.platform === "darwin" ? readMacOSClipboard() : "";
		},
	};
}

/**
 * Creates POSIX PTY interactive terminals on macOS using `services/computer/pty-helper.py`.
 * Uses the allowlist-based darwin child environment so terminal sessions never inherit Outpost
 * credentials, helper paths, or internal socket variables.
 */
export function createMacOSTerminals(root: string, baseEnv: NodeJS.ProcessEnv = process.env): GuestTerminals {
	const helperScript = path.join(HERE, "pty-helper.py");
	return new GuestTerminals(async (cols, rows): Promise<GuestPty> => {
		const shell = resolvePosixShell();
		const env: NodeJS.ProcessEnv = buildDarwinChildEnv(baseEnv, {
			TERM: "xterm-256color",
			PIM_WORKSPACE: root,
			BASH_SILENCE_DEPRECATION_WARNING: "1",
		});
		const child = spawn("python3", [helperScript, String(cols), String(rows), shell], {
			cwd: root,
			env,
			stdio: ["pipe", "pipe", "pipe", "pipe"],
		});
		const control = child.stdio[3] as import("node:stream").Writable | null;
		child.stdin?.on("error", () => {});
		control?.on("error", () => {});
		await new Promise<void>((resolve, reject) => {
			child.once("spawn", () => resolve());
			child.once("error", (err) => reject(err));
		});
		const ended = new Promise<number | null>((resolve) => {
			child.once("exit", (code) => resolve(code));
			child.once("error", () => resolve(null));
		});
		const output = Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>;
		return {
			output,
			write: (data) =>
				new Promise<void>((resolve) => {
					if (!child.stdin || child.stdin.destroyed) return resolve();
					child.stdin.write(data, () => resolve());
				}),
			resize: (nextCols, nextRows) => {
				if (control && !control.destroyed) control.write(`${nextCols} ${nextRows}\n`, () => {});
			},
			close: async () => {
				child.stdin?.end();
				control?.end();
				try {
					child.kill("SIGTERM");
				} catch {}
				await Promise.race([ended, new Promise((r) => setTimeout(r, 1_500))]);
			},
			ended,
		};
	});
}
