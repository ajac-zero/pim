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
import { buildDarwinChildEnv, type OutpostControl, type OutpostPermissions, redactSecrets, resolvePosixShell } from "./outpost-control.ts";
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
	readonly codingProjectsDir?: string;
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
						...(typeof parsed.codingProjectsDir === "string" && parsed.codingProjectsDir.trim() ? { codingProjectsDir: parsed.codingProjectsDir.trim() } : {}),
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
	signal?: AbortSignal,
): Promise<IPCResponse<T>> {
	if (signal?.aborted) {
		throw Object.assign(new Error(`Local IPC call ${method} was cancelled`), { code: "ECANCELED" });
	}
	await verifySecureIPCDir(socketPath);
	if (signal?.aborted) {
		throw Object.assign(new Error(`Local IPC call ${method} was cancelled`), { code: "ECANCELED" });
	}
	const id = `node-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
	const payload = `${JSON.stringify({ id, method, ...(params ? { params } : {}) })}\n`;
	if (Buffer.byteLength(payload) > MAX_IPC_BYTES) {
		throw new Error(`IPC request exceeds ${MAX_IPC_BYTES} byte limit`);
	}

	return new Promise((resolve, reject) => {
		const socket = net.createConnection({ path: socketPath });
		let buffer = Buffer.alloc(0);
		let settled = false;
		const onAbort = () => {
			finish(Object.assign(new Error(`Local IPC call ${method} was cancelled`), { code: "ECANCELED" }));
		};
		const finish = (err: Error | null, res?: IPCResponse<T>) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			socket.destroy();
			if (err) reject(err);
			else resolve(res!);
		};
		const timer = setTimeout(() => finish(new Error(`Local IPC call ${method} timed out`)), timeoutMs);
		if (signal) {
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
		}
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

/** Queries real macOS Screen Recording, Accessibility, App Management, and Chrome availability via `pim-outpost-helper`. */
export async function inspectMacOSPermissions(
	options: { helperBin?: string | null; env?: NodeJS.ProcessEnv } = {},
): Promise<OutpostPermissions> {
	const chromeFallback = (await findMacOSChrome()) ?? null;
	const helperBin = options.helperBin !== undefined ? options.helperBin : await resolveMacOSHelperBin(options.env);
	if (!helperBin) {
		return { screenRecording: false, accessibility: false, appManagement: false, chromePath: chromeFallback };
	}
	return new Promise((resolve) => {
		execFile(helperBin, ["permissions"], { timeout: 10_000, maxBuffer: 256 * 1024 }, (error, stdout) => {
			if (error) return resolve({ screenRecording: false, accessibility: false, appManagement: false, chromePath: chromeFallback });
			try {
				const parsed = JSON.parse(stdout.trim()) as Partial<OutpostPermissions>;
				resolve({
					screenRecording: parsed.screenRecording === true,
					accessibility: parsed.accessibility === true,
					appManagement: parsed.appManagement === true,
					chromePath: typeof parsed.chromePath === "string" ? parsed.chromePath : chromeFallback,
				});
			} catch {
				resolve({ screenRecording: false, accessibility: false, appManagement: false, chromePath: chromeFallback });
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

export type MacOSEngineStatePayload = {
	readonly connected: boolean;
	readonly connecting: boolean;
	readonly connectionId?: string;
};

export type MacOSEngineStateReply = {
	readonly epoch: number | null;
	readonly status?: string;
	readonly paused?: boolean;
	readonly stopSequence?: number;
};

/**
 * Notifies the native macOS Outpost host of an engine connection state and synchronizes
 * `OutpostControl.epoch` and `paused` with the authoritative values returned by `PimOutpostApp`.
 * Throws if the local IPC server rejects the call or cannot be reached.
 */
export async function syncMacOSEngineStateDetailed(
	ipcSocketPath: string,
	control: OutpostControl | undefined,
	state: MacOSEngineStatePayload,
	timeoutMs = 5_000,
	signal?: AbortSignal,
): Promise<MacOSEngineStateReply> {
	const params: Record<string, unknown> = {
		connected: state.connected,
		connecting: state.connecting,
		...(state.connectionId ? { connectionId: state.connectionId } : {}),
	};
	const reply = await callMacOSIPC<{
		epoch?: number;
		status?: string;
		paused?: boolean;
		stopSequence?: number;
	}>(ipcSocketPath, "engine_state", params, timeoutMs, signal);
	if (!reply.ok) {
		throw new Error(reply.error?.message ?? "Native macOS app rejected engine_state");
	}
	const epoch = typeof reply.result?.epoch === "number" ? reply.result.epoch : null;
	const paused = typeof reply.result?.paused === "boolean" ? reply.result.paused : undefined;
	if (control) {
		control.syncHostState(paused, epoch);
	}
	return {
		epoch,
		...(typeof reply.result?.status === "string" ? { status: reply.result.status } : {}),
		...(typeof reply.result?.paused === "boolean" ? { paused: reply.result.paused } : {}),
		...(typeof reply.result?.stopSequence === "number" ? { stopSequence: reply.result.stopSequence } : {}),
	};
}

/**
 * Notifies the native macOS Outpost host of an engine connection transition and synchronizes
 * `OutpostControl.epoch` with the authoritative session epoch returned by `PimOutpostApp`.
 */
export async function syncMacOSEngineState(
	ipcSocketPath: string,
	control: OutpostControl | undefined,
	state: MacOSEngineStatePayload,
	timeoutMs = 5_000,
	signal?: AbortSignal,
): Promise<number | null> {
	const detailed = await syncMacOSEngineStateDetailed(ipcSocketPath, control, state, timeoutMs, signal);
	return detailed.epoch;
}

export type MacOSOutpostBridgeOptions = {
	readonly ipcSocketPath: string;
	readonly control?: OutpostControl;
	readonly log?: (line: string) => void;
	readonly initialBackoffMs?: number;
	readonly maxBackoffMs?: number;
	readonly resyncIntervalMs?: number;
	readonly controlPollTimeoutMs?: number;
	readonly ipcTimeoutMs?: number;
	readonly onStopRequested?: () => void;
};

/**
 * Maintains reliable bidirectional coordination between `pim-computer.ts` and `PimOutpostApp`
 * over the authenticated local Unix domain socket:
 * - Retries `engine_state` updates with exponential backoff until acknowledged, logs failures,
 *   and periodically resyncs so app status cannot drift to `offline` after startup races or restarts.
 * - Long-polls `control_poll` so Stop and Pause clicks in the menu bar cancel running engine
 *   tasks immediately.
 * - Reports `task_begin` and `task_end` for active tasks and durable local receipts.
 */
export class MacOSOutpostBridgeClient {
	readonly #socketPath: string;
	readonly #control?: OutpostControl;
	readonly #log: (line: string) => void;
	readonly #initialBackoffMs: number;
	readonly #maxBackoffMs: number;
	readonly #resyncIntervalMs: number;
	readonly #controlPollTimeoutMs: number;
	readonly #ipcTimeoutMs: number;
	readonly #onStopRequested?: () => void;

	#desiredState: MacOSEngineStatePayload = { connected: false, connecting: true };
	#desiredVersion = 0;
	#ackedVersion = -1;
	#backoffMs: number;
	#retryTimer: ReturnType<typeof setTimeout> | undefined;
	#resyncTimer: ReturnType<typeof setInterval> | undefined;
	#syncInFlight: Promise<number | null> | null = null;
	#closed = false;
	#controlAbort = new AbortController();
	#controlLoopRunning = false;
	#lastSeenStopSequence: number | null = null;
	#lastLoggedSyncError = "";

	constructor(options: MacOSOutpostBridgeOptions) {
		this.#socketPath = options.ipcSocketPath;
		this.#control = options.control;
		this.#log = options.log ?? (() => undefined);
		this.#initialBackoffMs = options.initialBackoffMs ?? 250;
		this.#maxBackoffMs = options.maxBackoffMs ?? 5_000;
		this.#resyncIntervalMs = options.resyncIntervalMs ?? 15_000;
		this.#controlPollTimeoutMs = options.controlPollTimeoutMs ?? 2_000;
		this.#ipcTimeoutMs = options.ipcTimeoutMs ?? 3_000;
		this.#onStopRequested = options.onStopRequested;
		this.#backoffMs = this.#initialBackoffMs;
	}

	/** Starts periodic state resynchronization and the menu-bar Stop/Pause control watcher. */
	start(): void {
		if (this.#closed) return;
		if (!this.#resyncTimer && this.#resyncIntervalMs > 0) {
			this.#resyncTimer = setInterval(() => {
				if (!this.#closed && !this.#retryTimer) {
					void this.resyncNow();
				}
			}, this.#resyncIntervalMs);
			this.#resyncTimer.unref();
		}
		if (!this.#controlLoopRunning) {
			this.#controlLoopRunning = true;
			void this.#runControlLoop();
		}
	}

	/** Updates the desired connection state, sends it immediately, and retries with backoff until acknowledged. */
	setState(state: MacOSEngineStatePayload): Promise<number | null> {
		if (this.#closed) return Promise.resolve(null);
		this.#desiredState = { ...state };
		this.#desiredVersion += 1;
		this.#backoffMs = this.#initialBackoffMs;
		if (this.#retryTimer) {
			clearTimeout(this.#retryTimer);
			this.#retryTimer = undefined;
		}
		return this.#attemptSync();
	}

	/** Re-sends the latest desired state immediately (for example on WebSocket ping or periodic timer). */
	resyncNow(): Promise<number | null> {
		if (this.#closed) return Promise.resolve(null);
		return this.#attemptSync();
	}

	/** Whether the latest desired connection state has been acknowledged by the native app. */
	get acknowledged(): boolean {
		return this.#ackedVersion >= this.#desiredVersion;
	}

	#attemptSync(): Promise<number | null> {
		if (this.#closed) return Promise.resolve(null);
		if (this.#syncInFlight) return this.#syncInFlight;
		const run = (async (): Promise<number | null> => {
			const version = this.#desiredVersion;
			const snapshot = { ...this.#desiredState };
			try {
				const reply = await syncMacOSEngineStateDetailed(
					this.#socketPath,
					this.#control,
					snapshot,
					this.#ipcTimeoutMs,
					this.#controlAbort.signal,
				);
				this.#ackedVersion = Math.max(this.#ackedVersion, version);
				this.#backoffMs = this.#initialBackoffMs;
				this.#lastLoggedSyncError = "";
				if (typeof reply.stopSequence === "number") {
					this.#handleStopSequence(reply.stopSequence, reply.epoch);
				}
				return reply.epoch;
			} catch (error) {
				if (!this.#closed) {
					const reason = redactSecrets(error instanceof Error ? error.message : String(error));
					if (reason !== this.#lastLoggedSyncError) {
						this.#lastLoggedSyncError = reason;
						this.#log(`Couldn't sync Outpost state with PimOutpost.app (${reason}); retrying.`);
					}
					this.#scheduleRetry();
				}
				return null;
			} finally {
				this.#syncInFlight = null;
				if (!this.#closed && this.#desiredVersion > version && !this.#retryTimer) {
					void this.#attemptSync();
				}
			}
		})();
		this.#syncInFlight = run;
		return run;
	}

	#scheduleRetry(): void {
		if (this.#closed || this.#retryTimer) return;
		const delay = this.#backoffMs;
		this.#backoffMs = Math.min(this.#backoffMs * 2, this.#maxBackoffMs);
		this.#retryTimer = setTimeout(() => {
			this.#retryTimer = undefined;
			void this.#attemptSync();
		}, delay);
		this.#retryTimer.unref();
	}

	#handleStopSequence(stopSequence: number, hostEpoch?: number | null): void {
		if (this.#lastSeenStopSequence === null) {
			this.#lastSeenStopSequence = stopSequence;
			return;
		}
		if (stopSequence > this.#lastSeenStopSequence) {
			this.#lastSeenStopSequence = stopSequence;
			this.#log("Stop current task requested from PimOutpost.app.");
			this.#control?.stopCurrentTasks();
			if (hostEpoch !== null && hostEpoch !== undefined) {
				this.#control?.adoptEpoch(hostEpoch);
			}
			this.#onStopRequested?.();
		}
	}

	async #runControlLoop(): Promise<void> {
		let pollBackoff = this.#initialBackoffMs;
		while (!this.#closed) {
			try {
				const params: Record<string, unknown> = {
					timeoutMs: this.#controlPollTimeoutMs,
					...(this.#lastSeenStopSequence !== null ? { sinceStopSequence: this.#lastSeenStopSequence } : {}),
					...(this.#control ? { knownPaused: this.#control.paused } : {}),
				};
				const reply = await callMacOSIPC<{
					stopSequence?: number;
					paused?: boolean;
					epoch?: number;
				}>(
					this.#socketPath,
					"control_poll",
					params,
					this.#controlPollTimeoutMs + 5_000,
					this.#controlAbort.signal,
				);
				if (this.#closed) break;
				if (!reply.ok) {
					const delay = reply.error?.code === "ENOSYS" ? 15_000 : pollBackoff;
					pollBackoff = Math.min(pollBackoff * 2, this.#maxBackoffMs);
					await this.#sleep(delay);
					continue;
				}
				pollBackoff = this.#initialBackoffMs;
				const epoch = typeof reply.result?.epoch === "number" ? reply.result.epoch : null;
				const paused = typeof reply.result?.paused === "boolean" ? reply.result.paused : undefined;
				if (this.#control) {
					this.#control.syncHostState(paused, epoch);
				}
				if (typeof reply.result?.stopSequence === "number") {
					this.#handleStopSequence(reply.result.stopSequence, epoch);
				}
			} catch {
				if (this.#closed) break;
				const delay = pollBackoff;
				pollBackoff = Math.min(pollBackoff * 2, this.#maxBackoffMs);
				await this.#sleep(delay);
			}
		}
		this.#controlLoopRunning = false;
	}

	#sleep(ms: number): Promise<void> {
		return new Promise((resolve) => {
			if (this.#closed) return resolve();
			const onAbort = () => {
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(() => {
				this.#controlAbort.signal.removeEventListener("abort", onAbort);
				resolve();
			}, ms);
			timer.unref();
			this.#controlAbort.signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	/** Reports the start of an agent-driven task to `PimOutpostApp` so the menu bar enables Stop and logs a receipt. */
	async reportTaskBegin(task: {
		readonly id: string;
		readonly capability: string;
		readonly summary: string;
		readonly agent?: string;
	}): Promise<boolean> {
		if (this.#closed) return false;
		try {
			const reply = await callMacOSIPC<{ epoch?: number; stopSequence?: number }>(
				this.#socketPath,
				"task_begin",
				{
					id: task.id,
					capability: task.capability,
					summary: task.summary,
					...(task.agent ? { agent: task.agent } : {}),
				},
				this.#ipcTimeoutMs,
			);
			if (reply.ok && typeof reply.result?.epoch === "number") {
				this.#control?.adoptEpoch(reply.result.epoch);
			}
			return reply.ok;
		} catch (error) {
			this.#log(`Couldn't register task ${task.id} with PimOutpost.app (${redactSecrets(error instanceof Error ? error.message : String(error))}).`);
			return false;
		}
	}

	/** Reports task completion, error, cancellation, or timeout to `PimOutpostApp`. */
	async reportTaskEnd(task: {
		readonly id: string;
		readonly capability: string;
		readonly summary: string;
		readonly state: "completed" | "failed" | "unknown";
		readonly outcome?: string;
	}): Promise<boolean> {
		if (this.#closed) return false;
		try {
			const reply = await callMacOSIPC<{ epoch?: number }>(
				this.#socketPath,
				"task_end",
				{
					id: task.id,
					capability: task.capability,
					summary: task.summary,
					state: task.state,
					...(task.outcome !== undefined ? { outcome: task.outcome } : {}),
				},
				this.#ipcTimeoutMs,
			);
			if (reply.ok && typeof reply.result?.epoch === "number") {
				this.#control?.adoptEpoch(reply.result.epoch);
			}
			return reply.ok;
		} catch (error) {
			this.#log(`Couldn't end task ${task.id} with PimOutpost.app (${redactSecrets(error instanceof Error ? error.message : String(error))}).`);
			return false;
		}
	}

	/** Stops all timers and background IPC polling cleanly. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		if (this.#retryTimer) {
			clearTimeout(this.#retryTimer);
			this.#retryTimer = undefined;
		}
		if (this.#resyncTimer) {
			clearInterval(this.#resyncTimer);
			this.#resyncTimer = undefined;
		}
		this.#controlAbort.abort();
	}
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
export function createMacOSDesktopDriver(
	ipcSocketPath: string,
	control?: OutpostControl,
	options: { readonly trackedByTask?: boolean } = {},
): DriverHost {
	return {
		async call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<DriverResult> {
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
						...(options.trackedByTask ? { trackedByTask: true } : {}),
					},
					60_000,
					signal,
				);

			let reply = await invoke(explicitEpoch ?? control?.epoch);

			// When the caller did not pin an explicit epoch and the native host advanced its session
			// epoch (for example after restart, reconnect, pause/resume, or screen unlock), learn the
			// authoritative epoch and retry once. Because stale_epoch rejects before any desktop action
			// executes, retrying once cannot duplicate side effects.
			if (explicitEpoch === undefined && control && reply.ok && isStaleEpochDriverResult(reply.result)) {
				let freshEpoch = parseCurrentEpochFromDriverResult(reply.result);
				if (freshEpoch === null || freshEpoch === control.epoch) {
					const statusReply = await callMacOSIPC<{ epoch?: number }>(ipcSocketPath, "status", {}, 5_000, signal).catch(() => null);
					if (statusReply?.ok && typeof statusReply.result?.epoch === "number") {
						freshEpoch = statusReply.result.epoch;
					}
				}
				if (freshEpoch !== null && freshEpoch !== control.epoch) {
					control.adoptEpoch(freshEpoch);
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
