import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { PIM_CLI_EXIT, PIM_CLI_SHELL } from "../../../packages/shared/src/computer-cli.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	callMacOSIPC,
	createMacOSDesktopDriver,
	createMacOSScreenHost,
	createMacOSTerminals,
	MacOSOutpostBridgeClient,
	readOneShotCredentialFromStream,
	resolveMacOSHelperBin,
	setMacOSHelperBin,
	syncMacOSEngineState,
	verifySecureIPCDir,
} from "../macos-outpost.ts";
import { buildDarwinChildEnv, isDisallowedAutoRoot, LocalReceiptJournal, OutpostControl, redactSecrets } from "../outpost-control.ts";
import { Apps, buildSpawnEnv, describeAgentTask, killAllActiveExecs, Link, type Machine, runCommand } from "../pim-computer.ts";

let root: string;

beforeEach(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pim-outpost-")));
});

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

describe("OutpostControl capability advertisement, local revocation, and fencing", () => {
	it("advertises supported, enabled, permission_blocked, temporarily_unavailable, and headless states truthfully", () => {
		const control = new OutpostControl({
			outpostId: "pc_mac1",
			platform: "darwin",
			headless: false,
			grantedRoots: [],
			permissions: { screenRecording: false, accessibility: true, appManagement: true, chromePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
			desktopSupported: true,
			terminalSupported: true,
			appsSupported: true,
			triggersSupported: true,
		});

		expect(control.availability()).toBe("permission_blocked");
		const caps = control.capabilities();
		expect(caps.files.status).toBe("permission_blocked");
		expect(caps.desktop_read.status).toBe("permission_blocked");
		expect(caps.desktop_stream.status).toBe("permission_blocked");
		expect(caps.desktop_control.status).toBe("enabled");
		expect(caps.browser.status).toBe("enabled");
		expect(caps.exec.status).toBe("enabled");
		expect(caps.terminal.status).toBe("enabled");

		// Grant a user-selected folder and Screen Recording -> online.
		control.setGrantedRoots([root]);
		control.updatePermissions({ screenRecording: true, appManagement: true });
		expect(control.availability()).toBe("online");
		expect(control.capabilities().files.status).toBe("enabled");
		expect(control.capabilities().desktop_read.status).toBe("enabled");

		// Screen lock makes desktop temporarily unavailable and bumps epoch.
		const preLock = control.epoch;
		control.setScreenLocked(true);
		expect(control.availability()).toBe("locked");
		expect(control.epoch).toBeGreaterThan(preLock);
		expect(control.capabilities().desktop_control.status).toBe("temporarily_unavailable");
		expect(control.checkCall("driver", { tool: "click", expectedEpoch: preLock })).toMatchObject({ code: "ESTALE" });

		// Sleep makes capabilities temporarily unavailable.
		control.setScreenLocked(false);
		control.setSleeping(true);
		expect(control.availability()).toBe("sleeping");
		expect(control.capabilities().exec.status).toBe("temporarily_unavailable");

		// Headless outpost with no desktop is valid and online.
		control.setSleeping(false);
		control.setHeadless(true);
		control.updatePermissions({ screenRecording: false, accessibility: false, appManagement: false, chromePath: null });
		expect(control.availability()).toBe("online");
		expect(control.capabilities().desktop_read.status).toBe("unsupported");
		expect(control.capabilities().browser.status).toBe("unsupported");
	});

	it("never auto-exports the bare home directory or filesystem root", () => {
		expect(isDisallowedAutoRoot(os.homedir())).toBe(true);
		expect(isDisallowedAutoRoot("/")).toBe(true);
		expect(isDisallowedAutoRoot(path.join(os.homedir(), "Projects"))).toBe(false);
	});

	it("enforces local revocation and pause over cached server approvals and rejects wrong outpost bindings", async () => {
		const control = new OutpostControl({
			outpostId: "pc_mac1",
			platform: "darwin",
			grantedRoots: [root],
			permissions: { screenRecording: true, accessibility: true, appManagement: true, chromePath: null },
			desktopSupported: true,
		});
		const replies: Record<string, unknown>[] = [];
		const machine: Machine = {
			root,
			control,
			exec: (args, cwd) => runCommand(args, cwd, root, control),
		};
		const link = new Link(machine, (msg) => {
			if (typeof msg === "string") replies.push(JSON.parse(msg));
		});

		const call = async (id: string, op: string, args: Record<string, unknown> = {}) => {
			const before = replies.length;
			link.receive(JSON.stringify({ type: "call", id, op, args }));
			for (let i = 0; i < 100 && replies.length === before; i++) await new Promise((r) => setTimeout(r, 10));
			return replies[before] as { id: string; result?: unknown; error?: { code?: string; message?: string } };
		};

		// Wrong outpost binding refused.
		const wrongOutpost = await call("c1", "stat", { path: "/workspace", outpostId: "pc_other" });
		expect(wrongOutpost.error?.code).toBe("EACCES");

		// Local revocation wins immediately.
		control.revokeLocally("files");
		const revoked = await call("c2", "stat", { path: "/workspace" });
		expect(revoked.error?.code).toBe("EACCES");
		control.restoreLocalGrant("files");

		// Pause blocks calls immediately.
		control.setPaused(true);
		const paused = await call("c3", "stat", { path: "/workspace" });
		expect(paused.error?.code).toBe("EPAUSED");
		control.setPaused(false);

		const allowed = await call("c4", "stat", { path: "/workspace" });
		expect(allowed.error).toBeUndefined();
		link.close();
	});

	it("stops only the active task process group without touching unrelated processes, and disconnect does not cancel running tasks", async () => {
		const control = new OutpostControl({
			outpostId: "pc_mac1",
			platform: process.platform,
			grantedRoots: [root],
		});

		// Launch an unrelated user process in its own process group.
		const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
		const unrelatedPid = unrelated.pid!;
		const alive = (pid: number) => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};

		try {
			// Start an agent command tracked by OutpostControl.
			const running = runCommand({ command: "sleep 30", timeoutMs: 30_000 }, root, root, control);
			for (let i = 0; i < 50 && control.activeTasks().length === 0; i++) await new Promise((r) => setTimeout(r, 20));
			expect(control.activeTasks()).toHaveLength(1);
			const taskPgid = control.activeTasks()[0]!.pgid!;
			expect(taskPgid).toBeGreaterThan(0);

			// Disconnecting a Link socket must NOT cancel the running command.
			const link = new Link({ root, control, exec: (args, cwd) => runCommand(args, cwd, root, control) }, () => {});
			link.close();
			expect(alive(taskPgid)).toBe(true);

			// Explicit Stop kills ONLY the task's process group, leaving unrelated user processes untouched.
			const stopped = control.stopCurrentTasks(100);
			expect(stopped.stoppedTaskIds).toHaveLength(1);
			const result = await running;
			expect(result.exitCode === null || result.exitCode !== 0).toBe(true);
			expect(alive(unrelatedPid)).toBe(true);
		} finally {
			try {
				process.kill(-unrelatedPid, "SIGKILL");
			} catch {}
		}
	});
});

describe("LocalReceiptJournal and secret redaction", () => {
	it("prevents duplicate execution, promotes interrupted entries to unknown on restart, and redacts tokens", () => {
		const journalPath = path.join(root, "state", "receipts.jsonl");
		const j1 = new LocalReceiptJournal(journalPath);

		expect(j1.begin("op_1", "pc_1", "exec", "run curl -H Bearer pimc_secret123")).toEqual({ decision: "proceed" });
		j1.finish("op_1", "completed", "ok pimc_another_secret");

		const dup = j1.begin("op_1", "pc_1", "exec", "run again");
		expect(dup.decision).toBe("duplicate_completed");
		if (dup.decision === "duplicate_completed") {
			expect(dup.entry.summary).not.toContain("pimc_secret123");
			expect(dup.entry.outcome).not.toContain("pimc_another_secret");
		}

		// Start op_2 and reload without finishing -> promoted to unknown.
		expect(j1.begin("op_2", "pc_1", "desktop_control", "click submit")).toEqual({ decision: "proceed" });
		const j2 = new LocalReceiptJournal(journalPath);
		expect(j2.get("op_2")?.state).toBe("unknown");
		expect(j2.begin("op_2", "pc_1", "desktop_control", "click submit")).toMatchObject({ decision: "unknown_prior_outcome" });
		expect(redactSecrets("token=pimc_abc.123")).toBe("token=pimc_[REDACTED]");
	});
});

describe("Authenticated local Unix domain socket IPC client", () => {
	it("rejects insecure directory permissions and completes authenticated RPC over a 0700 socket directory", async () => {
		const base = await fs.mkdtemp("/tmp/pim-ipc-node-");
		try {
			const badDir = path.join(base, "bad");
			await fs.mkdir(badDir, { mode: 0o755 });
			await fs.chmod(badDir, 0o755);
			await expect(verifySecureIPCDir(path.join(badDir, "o.sock"))).rejects.toThrow(/0700/);

			const goodDir = path.join(base, "run");
			await fs.mkdir(goodDir, { mode: 0o700 });
			await fs.chmod(goodDir, 0o700);
			const sockPath = path.join(goodDir, "o.sock");

			const server = net.createServer((socket) => {
				let buf = "";
				socket.on("data", (chunk) => {
					buf += chunk.toString("utf8");
					const nl = buf.indexOf("\n");
					if (nl >= 0) {
						const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string };
						socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { method: req.method } })}\n`);
					}
				});
			});
			await new Promise<void>((resolve) => server.listen(sockPath, resolve));
			try {
				const reply = await callMacOSIPC<{ method: string }>(sockPath, "status");
				expect(reply.ok).toBe(true);
				expect(reply.result?.method).toBe("status");

				// Desktop driver routes through the authenticated 0700 IPC socket and respects local OutpostControl fencing.
				const control = new OutpostControl({
					outpostId: "pc_mac1",
					platform: "darwin",
					grantedRoots: [root],
					permissions: { screenRecording: true, accessibility: true, appManagement: true, chromePath: null },
					desktopSupported: true,
				});
				const driver = createMacOSDesktopDriver(sockPath, control);
				const okResult = await driver.call("list_apps", {});
				expect(okResult.isError).toBeUndefined();
				control.setPaused(true);
				const pausedResult = await driver.call("click", { x: 10, y: 20 });
				expect(pausedResult.isError).toBe(true);
				expect(String((pausedResult.content[0] as { text?: string })?.text)).toContain("EPAUSED");
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		} finally {
			await fs.rm(base, { recursive: true, force: true });
		}
	});

	it("streams rcdp.v2 text and binary frames over createMacOSScreenHost, forwards viewer input, and enforces pause", async () => {
		const base = await fs.mkdtemp(path.join(os.tmpdir(), "pim-scr-"));
		const sockPath = path.join(base, "outpost.sock");
		try {
			await fs.chmod(base, 0o700);
			const receivedInputs: string[] = [];
			let closedOnServer = false;
			let pollCount = 0;
			const binaryPayload = Buffer.from([0x72, 0x63, 0x64, 0x70, 0x02, 0x01, 0x02, 0x03]);
			const server = net.createServer((socket) => {
				let buf = "";
				socket.on("data", (chunk) => {
					buf += chunk.toString("utf8");
					const nl = buf.indexOf("\n");
					if (nl < 0) return;
					const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string; params?: Record<string, unknown> };
					if (req.method === "screen_open") {
						socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { sessionId: "sess-1" } })}\n`);
					} else if (req.method === "screen_poll") {
						pollCount += 1;
						if (pollCount === 1) {
							socket.end(
								`${JSON.stringify({
									id: req.id,
									ok: true,
									result: {
										closed: false,
										frames: [
											{ kind: "text", data: JSON.stringify({ type: "hello", payload: { protocol: "rcdp.v2" } }) },
											{ kind: "binary", data: binaryPayload.toString("base64") },
										],
									},
								})}\n`,
							);
						} else {
							socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { closed: true, frames: [] } })}\n`);
						}
					} else if (req.method === "screen_input") {
						receivedInputs.push(String(req.params?.data ?? ""));
						socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { accepted: true } })}\n`);
					} else if (req.method === "screen_close") {
						closedOnServer = true;
						socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { closed: true } })}\n`);
					} else if (req.method === "screen_clipboard") {
						socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { text: "from-mac-clipboard" } })}\n`);
					}
				});
			});
			await new Promise<void>((resolve) => server.listen(sockPath, resolve));
			try {
				const control = new OutpostControl({
					outpostId: "pc_mac1",
					platform: "darwin",
					grantedRoots: [root],
					permissions: { screenRecording: true, accessibility: true, appManagement: true, chromePath: null },
					desktopSupported: true,
				});
				const screen = createMacOSScreenHost(sockPath, control);
				const messages: (string | Uint8Array)[] = [];
				let closedCount = 0;
				const ch = await screen.open(
					(msg) => messages.push(msg),
					() => {
						closedCount += 1;
					},
				);
				ch.send(JSON.stringify({ type: "frame_ack", payload: { sequence: 1 } }));
				await new Promise((r) => setTimeout(r, 150));
				expect(messages.length).toBe(2);
				expect(typeof messages[0]).toBe("string");
				expect(JSON.parse(messages[0] as string).type).toBe("hello");
				expect(messages[1]).toBeInstanceOf(Uint8Array);
				expect(Buffer.from(messages[1] as Uint8Array).equals(binaryPayload)).toBe(true);
				expect(receivedInputs).toEqual([JSON.stringify({ type: "frame_ack", payload: { sequence: 1 } })]);
				expect(closedCount).toBe(1);
				expect(await screen.clipboard()).toBe("from-mac-clipboard");
				ch.close();
				expect(closedOnServer).toBe(false);

				// Paused Outpost refuses new live stream sessions immediately.
				control.setPaused(true);
				await expect(screen.open(() => {}, () => {})).rejects.toThrow(/paused/i);
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		} finally {
			await fs.rm(base, { recursive: true, force: true });
		}
	});
});

describe("Desktop session epoch synchronization across restart and reconnect", () => {
	it("learns the host epoch on engine_state connect/reconnect and recovers from host epoch drift without breaking explicit epoch fencing", async () => {
		const base = await fs.mkdtemp(path.join(os.tmpdir(), "pim-epoch-"));
		const sockPath = path.join(base, "outpost.sock");
		try {
			await fs.chmod(base, 0o700);
			let hostEpoch = 1;
			let hostPaused = false;
			const observedExpectedEpochs: (number | undefined)[] = [];

			const server = net.createServer((socket) => {
				let buf = "";
				socket.on("data", (chunk) => {
					buf += chunk.toString("utf8");
					const nl = buf.indexOf("\n");
					if (nl < 0) return;
					const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string; params?: Record<string, unknown> };
					if (req.method === "engine_state") {
						// Mirrors Swift OutpostStateMachine.setConnected(_:), which bumps sessionEpoch on every transition.
						hostEpoch += 1;
						socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { epoch: hostEpoch } })}\n`);
						return;
					}
					if (req.method === "status") {
						socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { status: hostPaused ? "paused" : "online", epoch: hostEpoch } })}\n`);
						return;
					}
					if (req.method === "desktop_driver_call") {
						const expected = typeof req.params?.expectedEpoch === "number" ? req.params.expectedEpoch : undefined;
						observedExpectedEpochs.push(expected);
						if (expected !== undefined && expected !== hostEpoch) {
							socket.end(
								`${JSON.stringify({
									id: req.id,
									ok: true,
									result: {
										content: [{ type: "text", text: `stale_epoch: Stale session epoch ${expected}; current epoch is ${hostEpoch}` }],
										isError: true,
										epoch: hostEpoch,
									},
								})}\n`,
							);
							return;
						}
						if (hostPaused) {
							socket.end(
								`${JSON.stringify({
									id: req.id,
									ok: true,
									result: {
										content: [{ type: "text", text: "outpost_paused: Outpost access is paused locally" }],
										isError: true,
										epoch: hostEpoch,
									},
								})}\n`,
							);
							return;
						}
						socket.end(
							`${JSON.stringify({
								id: req.id,
								ok: true,
								result: {
									content: [{ type: "text", text: `desktop ok at epoch ${hostEpoch}` }],
									isError: false,
									epoch: hostEpoch,
								},
							})}\n`,
						);
						return;
					}
					socket.end(`${JSON.stringify({ id: req.id, ok: false, error: { code: "ENOSYS", message: "unknown" } })}\n`);
				});
			});
			await new Promise<void>((resolve) => server.listen(sockPath, resolve));

			try {
				const control = new OutpostControl({
					outpostId: "pc_mac1",
					platform: "darwin",
					grantedRoots: [root],
					permissions: { screenRecording: true, accessibility: true, appManagement: true, chromePath: null },
					desktopSupported: true,
				});
				const driver = createMacOSDesktopDriver(sockPath, control);

				// 1. Fresh app startup / restart (new incarnation): engine_state bumps host epoch 1 -> 2 and syncs control.epoch.
				expect(control.epoch).toBe(1);
				const syncedEpoch = await syncMacOSEngineState(sockPath, control, { connected: true, connecting: false });
				expect(syncedEpoch).toBe(2);
				expect(control.epoch).toBe(2);

				const firstLook = await driver.call("get_desktop_state", {});
				expect(firstLook.isError).toBeUndefined();
				expect(String((firstLook.content[0] as { text?: string })?.text)).toContain("epoch 2");

				// 2. Reconnect (new incarnation): disconnect -> 3, reconnect -> 4, desktopLook succeeds at epoch 4.
				await syncMacOSEngineState(sockPath, control, { connected: false, connecting: true });
				await syncMacOSEngineState(sockPath, control, { connected: true, connecting: false });
				expect(control.epoch).toBe(4);
				const afterReconnect = await driver.call("get_desktop_state", {});
				expect(afterReconnect.isError).toBeUndefined();
				expect(String((afterReconnect.content[0] as { text?: string })?.text)).toContain("epoch 4");

				// 3. Host epoch advances independently (e.g. screen lock/unlock or restart before engine synced):
				// driver learns new epoch, retries once, and recovers permanently instead of failing persistently with stale_epoch.
				hostEpoch = 6;
				const recovered = await driver.call("get_desktop_state", {});
				expect(recovered.isError).toBeUndefined();
				expect(String((recovered.content[0] as { text?: string })?.text)).toContain("epoch 6");
				expect(control.epoch).toBe(6);

				// 4. Subsequent call sends epoch 6 immediately on the first try.
				const beforeCount = observedExpectedEpochs.length;
				const nextLook = await driver.call("get_desktop_state", {});
				expect(nextLook.isError).toBeUndefined();
				expect(observedExpectedEpochs.slice(beforeCount)).toEqual([6]);

				// 5. Explicit expectedEpoch fencing MUST still fail closed and never auto-retry.
				const fenced = await driver.call("click", { x: 10, y: 20, expectedEpoch: 1 });
				expect(fenced.isError).toBe(true);
				expect(String((fenced.content[0] as { text?: string })?.text)).toContain("ESTALE");

				// 6. If the host was paused when its epoch advanced, syncing + retrying once still fails closed with outpost_paused.
				hostEpoch = 7;
				hostPaused = true;
				const pausedRes = await driver.call("get_desktop_state", {});
				expect(pausedRes.isError).toBe(true);
				expect(String((pausedRes.content[0] as { text?: string })?.text)).toContain("outpost_paused");
				expect(control.epoch).toBe(7);
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		} finally {
			await fs.rm(base, { recursive: true, force: true });
		}
	});
});

describe("Credential isolation across Linux host vs macOS/PimOS", () => {
	it("uses an allowlist-based child env on darwin that strips PIM_MACOS_HELPER_BIN, IPC socket, credentials, and unrelated secrets", () => {
		const polluted: NodeJS.ProcessEnv = {
			HOME: "/Users/anibal",
			PATH: "/usr/bin:/bin",
			LANG: "en_US.UTF-8",
			PIM_COMPUTER_TOKEN: "pimc_secret_token",
			PIM_COMPUTER_TOKEN_FILE: "/tmp/token",
			PIM_MACOS_HELPER_BIN: "/Applications/PimOutpost.app/Contents/MacOS/pim-outpost-helper",
			PIM_OUTPOST_IPC_SOCKET: "/Users/anibal/Library/Application Support/PimOutpost/run/outpost.sock",
			PIM_KEYCHAIN_ACCOUNT: "pc_mac1",
			PIM_URL: "https://pim.example.test",
			AWS_SECRET_ACCESS_KEY: "aws_should_not_leak",
		};
		const darwinEnv = buildDarwinChildEnv(polluted, {
			PIM_WORKSPACE: "/Users/anibal/Projects",
			PIM_MACOS_HELPER_BIN: "/should/still/be/blocked",
			PIM_COMPUTER_TOKEN: "pimc_blocked_extra",
		});
		expect(darwinEnv.HOME).toBe("/Users/anibal");
		expect(darwinEnv.PATH).toBe("/usr/bin:/bin:/Users/anibal/.local/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/sbin:/sbin");
		expect(darwinEnv.LANG).toBe("en_US.UTF-8");
		expect(darwinEnv.PIM_WORKSPACE).toBe("/Users/anibal/Projects");
		expect(darwinEnv.PIM_COMPUTER_TOKEN).toBeUndefined();
		expect(darwinEnv.PIM_COMPUTER_TOKEN_FILE).toBeUndefined();
		expect(darwinEnv.PIM_MACOS_HELPER_BIN).toBeUndefined();
		expect(darwinEnv.PIM_OUTPOST_IPC_SOCKET).toBeUndefined();
		expect(darwinEnv.PIM_KEYCHAIN_ACCOUNT).toBeUndefined();
		expect(darwinEnv.PIM_URL).toBeUndefined();
		expect(darwinEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();

		const spawnEnv = buildSpawnEnv(polluted, {
			platform: "darwin",
			extra: { PIM_WORKSPACE: "/Users/anibal/Projects", PIM_MACOS_HELPER_BIN: "/blocked" },
		});
		expect(spawnEnv.PIM_WORKSPACE).toBe("/Users/anibal/Projects");
		expect(spawnEnv.PIM_MACOS_HELPER_BIN).toBeUndefined();
		expect(spawnEnv.PIM_OUTPOST_IPC_SOCKET).toBeUndefined();
		expect(spawnEnv.PIM_COMPUTER_TOKEN).toBeUndefined();
		expect(spawnEnv.PIM_KEYCHAIN_ACCOUNT).toBeUndefined();
	});

	it("augments a minimal LaunchServices PATH with the user's bin and Homebrew, idempotently", () => {
		// What a Finder/Dock-launched app inherits: no ~/.local/bin, no Homebrew.
		const minimal: NodeJS.ProcessEnv = { HOME: "/Users/anibal", PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" };
		const once = buildDarwinChildEnv(minimal);
		const entries = once.PATH!.split(":");
		// Explicit entries keep their order and come first; additions follow, no duplicates.
		expect(entries.slice(0, 5)).toEqual(["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
		expect(entries).toContain("/Users/anibal/.local/bin");
		expect(entries).toContain("/opt/homebrew/bin");
		expect(new Set(entries).size).toBe(entries.length);
		// Idempotent: feeding the augmented PATH back changes nothing.
		expect(buildDarwinChildEnv({ ...minimal, PATH: once.PATH }).PATH).toBe(once.PATH);
		expect(buildSpawnEnv({ ...minimal, PATH: once.PATH }, { platform: "darwin" }).PATH).toBe(once.PATH);
		// An explicit custom PATH keeps its entries, in order, ahead of the additions.
		const custom = buildDarwinChildEnv({ HOME: "/Users/anibal", PATH: "/custom/a:/custom/b" });
		expect(custom.PATH!.startsWith("/custom/a:/custom/b:")).toBe(true);
		expect(custom.PATH!.split(":")).toContain("/Users/anibal/.local/bin");
		// Relative and absolute entries are distinct (only trailing slashes are
		// normalised for duplicate comparison, never leading ones), entries are
		// preserved verbatim including whitespace, and a trailing-slash spelling
		// of a standard addition is kept once without re-adding the plain form.
		const relative = buildDarwinChildEnv({ HOME: "/Users/anibal", PATH: "foo/bin:/foo/bin:/usr/bin" });
		expect(relative.PATH!.split(":").slice(0, 3)).toEqual(["foo/bin", "/foo/bin", "/usr/bin"]);
		const slashed = buildDarwinChildEnv({ HOME: "/Users/anibal", PATH: "/opt/homebrew/bin/:/usr/bin" });
		expect(slashed.PATH!.split(":")).toContain("/opt/homebrew/bin/");
		expect(slashed.PATH!.split(":")).not.toContain("/opt/homebrew/bin");
		const spaced = buildDarwinChildEnv({ HOME: "/Users/anibal", PATH: " spaced/bin:/usr/bin" });
		expect(spaced.PATH!.startsWith(" spaced/bin:")).toBe(true);
		expect(buildSpawnEnv({ HOME: "/Users/anibal", PATH: "foo/bin:/foo/bin" }, { platform: "darwin" }).PATH!.split(":").slice(0, 2)).toEqual(["foo/bin", "/foo/bin"]);
	});

	it("builds the engine child's environment through the augmenting helper on the normal app startup path", async () => {
		// The Swift helper alone is not enough: OutpostAppController's normal startup
		// (startEngineIfConfigured) must route the engine Process environment through
		// its engineEnvironment seam into OutpostChildEnvironment, never copy
		// ProcessInfo env unchanged — that copy is what left a GUI-launched app with
		// LaunchServices' short PATH and no ~/.local/bin.
		const controller = await fs.readFile(new URL("../macos/Sources/PimOutpostApp/OutpostAppController.swift", import.meta.url), "utf8");
		expect(controller).toContain("process.environment = Self.engineEnvironment(from: ProcessInfo.processInfo.environment)");
		const seam = /static func engineEnvironment\(from source: \[String: String\]\) -> \[String: String\] \{\s*OutpostChildEnvironment\.childEnvironment\(from: source\)\s*\}/;
		expect(controller).toMatch(seam);
		expect(controller).not.toContain("var env = ProcessInfo.processInfo.environment");
	});

	it("ensures a real spawned shell on the darwin path cannot see helper path, IPC socket, or credential variables", async () => {
		const saved: Record<string, string | undefined> = {};
		const injected: Record<string, string> = {
			PIM_COMPUTER_TOKEN: "pimc_must_not_reach_shell",
			PIM_COMPUTER_TOKEN_FILE: "/tmp/secret-token-file",
			PIM_MACOS_HELPER_BIN: "/tmp/fake-pim-outpost-helper",
			PIM_OUTPOST_IPC_SOCKET: "/tmp/fake-outpost.sock",
			PIM_KEYCHAIN_ACCOUNT: "pc_mac1",
			PIM_URL: "https://pim.example.test",
		};
		for (const [k, v] of Object.entries(injected)) {
			saved[k] = process.env[k];
			process.env[k] = v;
		}
		try {
			const res = await runCommand(
				{
					command:
						'printf "%s|%s|%s|%s|%s|%s|%s" "${PIM_COMPUTER_TOKEN:-unset}" "${PIM_COMPUTER_TOKEN_FILE:-unset}" "${PIM_MACOS_HELPER_BIN:-unset}" "${PIM_OUTPOST_IPC_SOCKET:-unset}" "${PIM_KEYCHAIN_ACCOUNT:-unset}" "${PIM_URL:-unset}" "${PIM_WORKSPACE:-unset}"',
				},
				root,
				root,
				undefined,
				"darwin",
			);
			expect(res.exitCode).toBe(0);
			expect(res.stdout).toBe(`unset|unset|unset|unset|unset|unset|${root}`);
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	it("reads one-shot Outpost credentials from an inherited pipe stream and caches helperBin in memory", async () => {
		const payload = JSON.stringify({
			outpostId: "pc_mac1",
			origin: "https://pim.example.test",
			token: "pimc_stdin_secret_123",
			grantedRoots: [root],
			helperBin: process.execPath,
		});
		const parsed = await readOneShotCredentialFromStream(Readable.from([`${payload}\n`]));
		expect(parsed).toEqual({
			outpostId: "pc_mac1",
			origin: "https://pim.example.test",
			token: "pimc_stdin_secret_123",
			grantedRoots: [root],
			helperBin: process.execPath,
		});
		expect(await readOneShotCredentialFromStream(Readable.from([""]))).toBeNull();
		await expect(readOneShotCredentialFromStream(Readable.from(["not-json"]))).rejects.toThrow(/valid JSON/);
		await expect(readOneShotCredentialFromStream(Readable.from(["x".repeat(70_000)]))).rejects.toThrow(/size limit/);

		// In-memory cached helper path resolves even when PIM_MACOS_HELPER_BIN is absent from env.
		setMacOSHelperBin(process.execPath);
		try {
			expect(await resolveMacOSHelperBin({})).toBe(process.execPath);
		} finally {
			setMacOSHelperBin(undefined);
		}
	});

	it.runIf(process.platform === "darwin")("rejects `pim-outpost-helper keychain get` with non-zero status and empty stdout", async () => {
		const helperBin = await resolveMacOSHelperBin();
		expect(helperBin).toBeTruthy();
		const res = spawnSync(helperBin!, ["keychain", "get", "--account", "pc_test"], { encoding: "utf8" });
		expect(res.status).not.toBe(0);
		expect(res.stdout).toBe("");
		expect(res.stderr).toContain("Unknown command");
	});

	it.runIf(process.platform === "linux")("preserves PIM_COMPUTER_TOKEN for Linux host pim-deploy while stripping it under PIM_COMPUTER_BACKEND=pimos", async () => {
		const prevToken = process.env.PIM_COMPUTER_TOKEN;
		const prevBackend = process.env.PIM_COMPUTER_BACKEND;
		try {
			process.env.PIM_COMPUTER_TOKEN = "pimc_linux_host_deploy";
			delete process.env.PIM_COMPUTER_BACKEND;
			const hostRes = await runCommand({ command: 'printf "%s" "${PIM_COMPUTER_TOKEN:-unset}"' }, root, root);
			expect(hostRes.stdout).toBe("pimc_linux_host_deploy");

			process.env.PIM_COMPUTER_BACKEND = "pimos";
			const pimosRes = await runCommand({ command: 'printf "%s" "${PIM_COMPUTER_TOKEN:-unset}"' }, root, root);
			expect(pimosRes.stdout).toBe("unset");
		} finally {
			if (prevToken === undefined) delete process.env.PIM_COMPUTER_TOKEN;
			else process.env.PIM_COMPUTER_TOKEN = prevToken;
			if (prevBackend === undefined) delete process.env.PIM_COMPUTER_BACKEND;
			else process.env.PIM_COMPUTER_BACKEND = prevBackend;
		}
	});
});

const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

async function waitForPtyMatch(
	terminals: ReturnType<typeof createMacOSTerminals>,
	id: string,
	pattern: RegExp,
	timeoutMs = 5_000,
): Promise<string> {
	let output = "";
	let offset = 0;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const page = await terminals.read(id, offset);
		output += Buffer.from(page.data, "base64").toString("utf8");
		offset = page.offset;
		if (pattern.test(output)) break;
		await new Promise((r) => setTimeout(r, 50));
	}
	return output;
}

describe("Interactive PTY terminal support via createMacOSTerminals", () => {
	it.runIf(hasPython3)("opens, writes, reads, and closes a real POSIX PTY session without leaking credentials or helper paths", async () => {
		const terminals = createMacOSTerminals(root, {
			...process.env,
			SHELL: "/bin/sh",
			PIM_COMPUTER_TOKEN: "pimc_must_not_leak",
			PIM_MACOS_HELPER_BIN: "/tmp/must-not-leak-helper",
			PIM_OUTPOST_IPC_SOCKET: "/tmp/must-not-leak.sock",
		});
		const { id } = await terminals.open(80, 24);
		try {
			await terminals.input(
				id,
				1,
				'printf "OUTPOST_PTY_%s:%s:%s:%s:%s\\n" "RES" "${PIM_COMPUTER_TOKEN:-unset}" "${PIM_MACOS_HELPER_BIN:-unset}" "${PIM_OUTPOST_IPC_SOCKET:-unset}" "END"\n',
				80,
				24,
			);
			const output = await waitForPtyMatch(terminals, id, /OUTPOST_PTY_RES:[^\r\n]*:END/);
			expect(output).toContain("OUTPOST_PTY_RES:unset:unset:unset:END");
			expect(output).not.toContain("pimc_must_not_leak");
			expect(output).not.toContain("must-not-leak-helper");
			expect(output).not.toContain("must-not-leak.sock");
		} finally {
			await terminals.closeAll();
		}
	});

	it.runIf(hasPython3)("ignores non-POSIX login shells like fish in createMacOSTerminals and still runs POSIX commands", async () => {
		const fakeFish = path.join(root, "fake-fish-pty");
		await fs.writeFile(
			fakeFish,
			`#!/bin/sh\necho "fish: Unexpected ')' found, expecting '}'" >&2\nexit 127\n`,
			{ mode: 0o755 },
		);
		const terminals = createMacOSTerminals(root, {
			...process.env,
			SHELL: fakeFish,
			PIM_COMPUTER_TOKEN: "pimc_must_not_leak_pty_fish",
		});
		const { id } = await terminals.open(80, 24);
		try {
			await terminals.input(
				id,
				1,
				'case foo in foo) printf "PTY_%s:%s:%s\\n" "FISH_OK" "${PIM_COMPUTER_TOKEN:-unset}" "DONE" ;; esac\n',
				80,
				24,
			);
			const output = await waitForPtyMatch(terminals, id, /PTY_FISH_OK:[^\r\n]*:DONE/);
			expect(output).toContain("PTY_FISH_OK:unset:DONE");
			expect(output).not.toContain("fish: Unexpected");
			expect(output).not.toContain("pimc_must_not_leak_pty_fish");
		} finally {
			await terminals.closeAll();
		}
	});
});

describe("POSIX shell execution independent of user login $SHELL (fish compatibility)", () => {
	it("runs exec commands with PIM_CLI_SHELL prelude and darwin allowlist env even when SHELL is fish or a stub fish shell", async () => {
		const fakeFish = path.join(root, "fake-fish");
		await fs.writeFile(
			fakeFish,
			`#!/bin/sh\necho "fish: Unexpected ')' found, expecting '}'  send|attach|ask|approve|worktree|sessions|event) pim_hooks=1 ;;" >&2\nexit 127\n`,
			{ mode: 0o755 },
		);
		const prevShell = process.env.SHELL;
		const prevToken = process.env.PIM_COMPUTER_TOKEN;
		const prevHelper = process.env.PIM_MACOS_HELPER_BIN;
		try {
			process.env.PIM_COMPUTER_TOKEN = "pimc_must_not_leak_under_fish";
			process.env.PIM_MACOS_HELPER_BIN = "/tmp/fake-helper-fish";

			for (const shellPath of [fakeFish, "/opt/homebrew/bin/fish"]) {
				process.env.SHELL = shellPath;

				// Direct runCommand with the POSIX PIM_CLI_SHELL prelude on the darwin allowlist path.
				const res = await runCommand(
					{
						command: `${PIM_CLI_SHELL}\nprintf "%s|%s|%s" "fish-proof" "\${PIM_COMPUTER_TOKEN:-unset}" "\${PIM_MACOS_HELPER_BIN:-unset}"`,
					},
					root,
					root,
					undefined,
					"darwin",
				);
				expect(res.exitCode).toBe(0);
				expect(res.stderr).toBe("");
				expect(res.stdout).toBe("fish-proof|unset|unset");

				// Full Link exec call with controlPrelude: PIM_CLI_SHELL invoking the pim() shell function.
				const replies: Record<string, unknown>[] = [];
				const link = new Link({ root, exec: (args, cwd) => runCommand(args, cwd, root, undefined, "darwin") }, (msg) => {
					if (typeof msg === "string") replies.push(JSON.parse(msg));
				});
				link.receive(
					JSON.stringify({
						type: "call",
						id: "exec-fish",
						op: "exec",
						args: { command: "pim app list", controlPrelude: PIM_CLI_SHELL },
					}),
				);
				for (let i = 0; i < 100 && replies.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
				link.close();
				const reply = replies[0] as { result?: { exitCode: number; stdout: string; stderr: string }; error?: unknown };
				expect(reply.error).toBeUndefined();
				expect(reply.result?.exitCode).toBe(PIM_CLI_EXIT);
				expect(reply.result?.stdout).toMatch(/^PIM-CONTROL-1:/);
				expect(reply.result?.stderr).toBe("");
			}
		} finally {
			if (prevShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = prevShell;
			if (prevToken === undefined) delete process.env.PIM_COMPUTER_TOKEN;
			else process.env.PIM_COMPUTER_TOKEN = prevToken;
			if (prevHelper === undefined) delete process.env.PIM_MACOS_HELPER_BIN;
			else process.env.PIM_MACOS_HELPER_BIN = prevHelper;
		}
	});

	it("starts background apps through an explicit POSIX shell even when SHELL is a fish-like stub", async () => {
		const fakeFish = path.join(root, "fake-fish-apps");
		await fs.writeFile(
			fakeFish,
			`#!/bin/sh\necho "fish: Unexpected ')' found, expecting '}'" >&2\nexit 127\n`,
			{ mode: 0o755 },
		);
		const port = await new Promise<number>((resolve) => {
			const s = net.createServer().listen(0, "127.0.0.1", () => {
				const addr = s.address() as net.AddressInfo;
				s.close(() => resolve(addr.port));
			});
		});
		const prevShell = process.env.SHELL;
		const apps = new Apps({ readyMs: 10_000, pollMs: 50, killMs: 500 });
		try {
			process.env.SHELL = fakeFish;
			const started = await apps.start({
				id: "fish-app",
				cwd: root,
				root,
				data: root,
				port,
				env: {},
				command: `case ok in ok) exec ${JSON.stringify(process.execPath)} -e "require('node:http').createServer((_, r) => r.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')" ;; esac`,
			});
			expect(started.state).toBe("running");
		} finally {
			await apps.stopAll();
			if (prevShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = prevShell;
		}
	});
});

async function waitForCondition(check: () => boolean | Promise<boolean>, timeoutMs = 5_000, stepMs = 20): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, stepMs));
	}
	throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("Defect 1: Resilient macOS engine_state sync across socket startup race and periodic resync", () => {
	it("retries engine_state with backoff when the IPC socket appears after connect, logs failures, and resyncs after app restart", async () => {
		const base = await fs.mkdtemp(path.join(os.tmpdir(), "pim-sync-race-"));
		const sockPath = path.join(base, "outpost.sock");
		await fs.chmod(base, 0o700);

		const logs: string[] = [];
		const control = new OutpostControl({
			outpostId: "pc_mac1",
			platform: "darwin",
			grantedRoots: [root],
			permissions: { screenRecording: true, accessibility: true, appManagement: true, chromePath: null },
			desktopSupported: true,
		});
		const bridge = new MacOSOutpostBridgeClient({
			ipcSocketPath: sockPath,
			control,
			log: (line) => logs.push(line),
			initialBackoffMs: 40,
			maxBackoffMs: 120,
			resyncIntervalMs: 120,
			controlPollTimeoutMs: 100,
			ipcTimeoutMs: 1_000,
		});

		let server: net.Server | undefined;
		try {
			// Reproduce startup race: engine connects and reports online BEFORE the app's IPC socket exists.
			bridge.start();
			const firstAttempt = await bridge.setState({ connected: true, connecting: false, connectionId: "ws-1" });
			expect(firstAttempt).toBeNull();
			expect(bridge.acknowledged).toBe(false);
			expect(logs.some((line) => line.includes("Couldn't sync Outpost state"))).toBe(true);

			// Now the native app's IPC server starts listening.
			let appStatus: "offline" | "online" = "offline";
			let appEpoch = 1;
			let appLastConnId: string | undefined;
			let engineStateCalls = 0;

			server = net.createServer((socket) => {
				socket.on("error", () => {});
				let buf = "";
				socket.on("data", (chunk) => {
					buf += chunk.toString("utf8");
					const nl = buf.indexOf("\n");
					if (nl < 0) return;
					const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string; params?: Record<string, unknown> };
					if (req.method === "engine_state") {
						engineStateCalls += 1;
						const connected = req.params?.connected === true;
						const connId = typeof req.params?.connectionId === "string" ? req.params.connectionId : undefined;
						const nextStatus = connected ? "online" : "offline";
						if (nextStatus !== appStatus || (connected && connId && connId !== appLastConnId)) {
							appEpoch += 1;
						}
						appStatus = nextStatus;
						if (connected && connId) appLastConnId = connId;
						if (!socket.destroyed) socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { epoch: appEpoch, status: appStatus, paused: false, stopSequence: 0 } })}\n`);
						return;
					}
					if (req.method === "control_poll") {
						const timer = setTimeout(() => {
							if (!socket.destroyed) {
								socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { stopSequence: 0, paused: false, epoch: appEpoch, status: appStatus } })}\n`);
							}
						}, 40);
						socket.on("close", () => clearTimeout(timer));
						return;
					}
					if (!socket.destroyed) socket.end(`${JSON.stringify({ id: req.id, ok: false, error: { code: "ENOSYS", message: "unknown" } })}\n`);
				});
			});
			await new Promise<void>((resolve) => server!.listen(sockPath, resolve));

			// Backoff retry delivers engine_state automatically and flips app to online + syncs epoch.
			await waitForCondition(() => appStatus === "online" && bridge.acknowledged);
			expect(appStatus).toBe("online");
			expect(control.epoch).toBe(2);

			// Simulate app losing state (e.g. app restarted and reset to offline with a fresh epoch).
			appStatus = "offline";
			appLastConnId = undefined;
			appEpoch = 5;
			const callsBefore = engineStateCalls;

			// Periodic resync heals app state back to online without needing a WebSocket reconnect, and client learns the new epoch.
			await waitForCondition(() => appStatus === "online" && engineStateCalls > callsBefore && control.epoch === 6);
			expect(appStatus).toBe("online");
			expect(control.epoch).toBe(6);
		} finally {
			bridge.close();
			if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
			await fs.rm(base, { recursive: true, force: true });
		}
	});
});

describe("Defect 2 & 3: Task registration, Stop current task cancellation, and safe task summaries", () => {
	it("registers shell tasks via task_begin, kills the entire process tree on Stop via control_poll, returns ECANCELED, and always sends task_end", async () => {
		const base = await fs.mkdtemp(path.join(os.tmpdir(), "pim-stop-task-"));
		const sockPath = path.join(base, "outpost.sock");
		await fs.chmod(base, 0o700);

		const activeTasks = new Map<string, { capability: string; summary: string }>();
		const completedTasks: Array<{ id: string; capability: string; summary: string; state: string; outcome?: string }> = [];
		let stopSequence = 0;
		let hostEpoch = 2;
		const waitingPolls: Array<(seq: number) => void> = [];

		const triggerStopFromMenuBar = () => {
			stopSequence += 1;
			hostEpoch += 1;
			activeTasks.clear();
			while (waitingPolls.length > 0) {
				waitingPolls.shift()!(stopSequence);
			}
		};

		const server = net.createServer((socket) => {
			socket.on("error", () => {});
			let buf = "";
			socket.on("data", (chunk) => {
				buf += chunk.toString("utf8");
				const nl = buf.indexOf("\n");
				if (nl < 0) return;
				const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string; params?: Record<string, unknown> };
				if (req.method === "engine_state") {
					socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { epoch: hostEpoch, status: "online", paused: false, stopSequence } })}\n`);
					return;
				}
				if (req.method === "task_begin") {
					activeTasks.set(String(req.params?.id), {
						capability: String(req.params?.capability ?? ""),
						summary: String(req.params?.summary ?? ""),
					});
					socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { taskId: req.params?.id, activeCount: activeTasks.size, epoch: hostEpoch, stopSequence } })}\n`);
					return;
				}
				if (req.method === "task_end") {
					const id = String(req.params?.id);
					activeTasks.delete(id);
					completedTasks.push({
						id,
						capability: String(req.params?.capability ?? ""),
						summary: String(req.params?.summary ?? ""),
						state: String(req.params?.state ?? ""),
						outcome: typeof req.params?.outcome === "string" ? req.params.outcome : undefined,
					});
					socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { taskId: id, activeCount: activeTasks.size, epoch: hostEpoch } })}\n`);
					return;
				}
				if (req.method === "control_poll") {
					const since = typeof req.params?.sinceStopSequence === "number" ? req.params.sinceStopSequence : stopSequence;
					const respond = (seq: number) => {
						if (!socket.destroyed) {
							socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { stopSequence: seq, paused: false, epoch: hostEpoch, status: "online" } })}\n`);
						}
					};
					if (stopSequence > since) {
						respond(stopSequence);
						return;
					}
					const timer = setTimeout(() => {
						const idx = waitingPolls.indexOf(onWake);
						if (idx >= 0) waitingPolls.splice(idx, 1);
						respond(stopSequence);
					}, 200);
					const onWake = (seq: number) => {
						clearTimeout(timer);
						respond(seq);
					};
					waitingPolls.push(onWake);
					socket.on("close", () => {
						clearTimeout(timer);
						const idx = waitingPolls.indexOf(onWake);
						if (idx >= 0) waitingPolls.splice(idx, 1);
					});
					return;
				}
				socket.end(`${JSON.stringify({ id: req.id, ok: false, error: { code: "ENOSYS", message: "unknown" } })}\n`);
			});
		});
		await new Promise<void>((resolve) => server.listen(sockPath, resolve));

		const control = new OutpostControl({
			outpostId: "pc_mac1",
			platform: process.platform,
			grantedRoots: [root],
		});
		let link!: Link;
		const bridge = new MacOSOutpostBridgeClient({
			ipcSocketPath: sockPath,
			control,
			initialBackoffMs: 25,
			maxBackoffMs: 100,
			resyncIntervalMs: 10_000,
			controlPollTimeoutMs: 200,
			onStopRequested: () => link.cancelActiveCalls("Stopped by user from Pim Outpost menu bar"),
		});
		const replies: Array<{ id: string; result?: unknown; error?: { code?: string; message?: string } }> = [];
		const machine: Machine = {
			root,
			control,
			taskObserver: {
				begin: (task) => bridge.reportTaskBegin(task),
				end: (task) => bridge.reportTaskEnd(task),
			},
			exec: (args, cwd) => runCommand({ ...args, killGraceMs: 120 }, cwd, root, control),
		};
		link = new Link(machine, (msg) => {
			if (typeof msg === "string") replies.push(JSON.parse(msg));
		});

		const childPidFile1 = path.join(root, "stop-child-1.pid");
		const childPidFile2 = path.join(root, "stop-child-2.pid");
		let childPid1: number | null = null;
		let childPid2: number | null = null;

		try {
			bridge.start();
			await bridge.setState({ connected: true, connecting: false, connectionId: "ws-stop-1" });

			// Launch two concurrent shell tasks, each spawning a backgrounded child process.
			link.receive(
				JSON.stringify({
					type: "call",
					id: "shell-1",
					op: "exec",
					args: { command: `sleep 60 >/dev/null 2>&1 & echo $! > ${JSON.stringify(childPidFile1)}; wait`, timeoutMs: 30_000 },
				}),
			);
			link.receive(
				JSON.stringify({
					type: "call",
					id: "shell-2",
					op: "exec",
					args: { command: `sleep 60 >/dev/null 2>&1 & echo $! > ${JSON.stringify(childPidFile2)}; wait`, timeoutMs: 30_000 },
				}),
			);

			// Wait for both tasks to register via task_begin and spawn their child processes.
			await waitForCondition(async () => {
				if (activeTasks.size < 2) return false;
				const p1 = await fs.readFile(childPidFile1, "utf8").then((s) => Number(s.trim()), () => 0);
				const p2 = await fs.readFile(childPidFile2, "utf8").then((s) => Number(s.trim()), () => 0);
				if (p1 > 0 && p2 > 0 && pidAlive(p1) && pidAlive(p2)) {
					childPid1 = p1;
					childPid2 = p2;
					return true;
				}
				return false;
			});
			expect(activeTasks.size).toBe(2);
			for (const entry of activeTasks.values()) {
				expect(entry.capability).toBe("exec");
				expect(entry.summary).toContain("shell:");
			}

			// Click "Stop current task" on the app side -> control_poll wakes immediately.
			triggerStopFromMenuBar();

			// Both calls must return a clear ECANCELED error to Pim.
			await waitForCondition(() => replies.length === 2);
			for (const reply of replies) {
				expect(reply.error?.code).toBe("ECANCELED");
				expect(reply.error?.message).toMatch(/stopped|cancelled/i);
			}

			// Both child processes must be dead (process trees killed for real).
			await waitForCondition(() => !pidAlive(childPid1!) && !pidAlive(childPid2!));
			expect(pidAlive(childPid1!)).toBe(false);
			expect(pidAlive(childPid2!)).toBe(false);

			// Both tasks must have sent task_end so the menu can never stay stuck.
			await waitForCondition(() => completedTasks.length === 2);
			expect(activeTasks.size).toBe(0);
			expect(control.activeTasks()).toHaveLength(0);
			expect(completedTasks.every((t) => t.state === "failed")).toBe(true);

			// Verify a normal completing file op also sends task_begin and task_end cleanly.
			const beforeCompleted = completedTasks.length;
			link.receive(JSON.stringify({ type: "call", id: "stat-1", op: "stat", args: { path: "/workspace" } }));
			await waitForCondition(() => completedTasks.length === beforeCompleted + 1);
			const statTask = completedTasks[completedTasks.length - 1]!;
			expect(statTask.capability).toBe("files");
			expect(statTask.state).toBe("completed");
			expect(activeTasks.size).toBe(0);
		} finally {
			if (childPid1) {
				try {
					process.kill(childPid1, "SIGKILL");
				} catch {}
			}
			if (childPid2) {
				try {
					process.kill(childPid2, "SIGKILL");
				} catch {}
			}
			link.close();
			bridge.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await fs.rm(base, { recursive: true, force: true });
		}
	});

	it("sanitizes task summaries and never records secrets or typed desktop text", () => {
		const typed = describeAgentTask("driver", { tool: "type_text", arguments: { text: "my-super-secret-password" } });
		expect(typed).toEqual({ capability: "desktop_control", summary: "desktop: type_text" });
		expect(typed!.summary).not.toContain("my-super-secret-password");

		const shellWithSecret = describeAgentTask("exec", {
			command: "API_KEY=sk-live-secret123 curl -H 'Bearer mybearer999999' -H 'pimc_tok123' https://x.test",
		});
		expect(shellWithSecret?.capability).toBe("exec");
		expect(shellWithSecret?.summary).not.toContain("sk-live-secret123");
		expect(shellWithSecret?.summary).not.toContain("mybearer999999");
		expect(shellWithSecret?.summary).not.toContain("pimc_tok123");
		expect(shellWithSecret?.summary).toContain("pimc_[REDACTED]");

		// Expanded inline secret shapes: Authorization/--header, -u/--user, --password/--token/--api-key, URLs with user:pass@.
		const examples: Array<{ cmd: string; secrets: string[]; kept?: string[] }> = [
			{
				cmd: "curl -H 'Authorization: Basic dXNlcjpzZWNyZXQ=' https://api.example.com",
				secrets: ["dXNlcjpzZWNyZXQ="],
				kept: ["https://api.example.com"],
			},
			{
				cmd: 'curl --header="X-Api-Key: sk_live_abcdef0123456789" https://api.example.com',
				secrets: ["sk_live_abcdef0123456789"],
			},
			{
				cmd: "curl --header=X-Auth-Token:deadbeef0123456789abcdef https://api.example.com",
				secrets: ["deadbeef0123456789abcdef"],
			},
			{
				cmd: "curl -u alice:s3cr3tpass https://api.example.com",
				secrets: ["alice:s3cr3tpass", "s3cr3tpass"],
			},
			{
				cmd: "curl --user=bob:hunter2 https://api.example.com",
				secrets: ["bob:hunter2", "hunter2"],
			},
			{
				cmd: "mycli --password topsecret --token 0123456789abcdef0123456789abcdef01234567",
				secrets: ["topsecret", "0123456789abcdef0123456789abcdef01234567"],
			},
			{
				cmd: "mycli --api-key=YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo=",
				secrets: ["YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo="],
			},
			{
				cmd: "psql postgres://admin:superpass123@db.internal:5432/app",
				secrets: ["admin:superpass123", "superpass123"],
				kept: ["db.internal:5432/app"],
			},
			{
				cmd: "git clone https://bot:ghp_9988776655443322@github.com/org/repo.git",
				secrets: ["ghp_9988776655443322"],
				kept: ["github.com/org/repo.git"],
			},
			{
				cmd: "git push -u origin main",
				secrets: [],
				kept: ["git push -u origin main"],
			},
		];
		for (const example of examples) {
			const redacted = redactSecrets(example.cmd);
			const task = describeAgentTask("exec", { command: example.cmd });
			for (const secret of example.secrets) {
				expect(redacted).not.toContain(secret);
				expect(task?.summary).not.toContain(secret);
			}
			for (const keep of example.kept ?? []) {
				expect(redacted).toContain(keep);
				expect(task?.summary).toContain(keep);
			}
		}

		expect(describeAgentTask("ping", {})).toBeNull();
		expect(describeAgentTask("terminal_read", { thread: "t1" })).toBeNull();
		expect(describeAgentTask("pty_input", { id: "1", data: "secret-typed-chars" })).toBeNull();
	});
});

describe("Defect 5: Aborted, cancelled, disconnected, and shutdown shell calls kill backgrounded children", () => {
	it("kills a backgrounded child (including one that ignores SIGTERM) when a shell call is aborted via Link cancel", async () => {
		const replies: Array<{ id: string; result?: unknown; error?: { code?: string; message?: string } }> = [];
		const link = new Link(
			{ root, exec: (args, cwd) => runCommand({ ...args, killGraceMs: 120 }, cwd, root) },
			(msg) => {
				if (typeof msg === "string") replies.push(JSON.parse(msg));
			},
		);
		const childPidFile = path.join(root, "bg-term-ignore.pid");
		let childPid: number | null = null;
		try {
			// Backgrounded child redirects stdio AND traps SIGTERM so only SIGKILL to the process group can kill it.
			link.receive(
				JSON.stringify({
					type: "call",
					id: "abort-bg-1",
					op: "exec",
					args: {
						command: `sh -c 'trap "" TERM; exec sleep 600' >/dev/null 2>&1 & echo $! > ${JSON.stringify(childPidFile)}; wait`,
						timeoutMs: 30_000,
					},
				}),
			);
			await waitForCondition(async () => {
				const pid = await fs.readFile(childPidFile, "utf8").then((s) => Number(s.trim()), () => 0);
				if (pid > 0 && pidAlive(pid)) {
					childPid = pid;
					return true;
				}
				return false;
			});
			expect(pidAlive(childPid!)).toBe(true);

			// Harness aborts the call.
			link.receive(JSON.stringify({ type: "cancel", id: "abort-bg-1" }));

			await waitForCondition(() => replies.length === 1);
			expect(replies[0]?.error?.code).toBe("ECANCELED");

			// SIGTERM escalates to SIGKILL after graceMs and kills the backgrounded child too.
			await waitForCondition(() => !pidAlive(childPid!));
			expect(pidAlive(childPid!)).toBe(false);
		} finally {
			if (childPid) {
				try {
					process.kill(childPid, "SIGKILL");
				} catch {}
			}
			link.close();
		}
	});

	it("keeps in-flight exec running on non-darwin Link.close(), while killing backgrounded children on macOS Outpost Link.close() and engine shutdown", async () => {
		// 1. Non-darwin / Linux Link (no cancelOnDisconnect): transient WebSocket close MUST NOT kill in-flight exec.
		const linuxControl = new OutpostControl({ outpostId: "linux-1", platform: "linux", grantedRoots: [root] });
		const linuxLink = new Link(
			{ root, backend: "pimos", control: linuxControl, exec: (args, cwd) => runCommand({ ...args, killGraceMs: 100 }, cwd, root, linuxControl, "linux") },
			() => {},
		);
		const linuxPidFile = path.join(root, "linux-ws-close.pid");
		let linuxChildPid: number | null = null;

		// 2. macOS Outpost Link (cancelOnDisconnect: true): WebSocket close kills the entire process group.
		const macosLink = new Link(
			{ root, backend: "macos", cancelOnDisconnect: true, exec: (args, cwd) => runCommand({ ...args, killGraceMs: 100 }, cwd, root) },
			() => {},
		);
		const wsPidFile = path.join(root, "ws-close-bg.pid");
		const shutdownPidFile = path.join(root, "shutdown-bg.pid");
		let wsChildPid: number | null = null;
		let shutdownChildPid: number | null = null;

		try {
			linuxLink.receive(
				JSON.stringify({
					type: "call",
					id: "linux-ws-1",
					op: "exec",
					args: {
						command: `sleep 600 >/dev/null 2>&1 & echo $! > ${JSON.stringify(linuxPidFile)}; wait`,
						timeoutMs: 30_000,
					},
				}),
			);
			await waitForCondition(async () => {
				const pid = await fs.readFile(linuxPidFile, "utf8").then((s) => Number(s.trim()), () => 0);
				if (pid > 0 && pidAlive(pid)) {
					linuxChildPid = pid;
					return true;
				}
				return false;
			});
			// Closing the Linux Link leaves the foreground shell and its child alive.
			linuxLink.close();
			await new Promise((r) => setTimeout(r, 150));
			expect(pidAlive(linuxChildPid!)).toBe(true);
			// Clean up the Linux test command via explicit stopCurrentTasks.
			linuxControl.stopCurrentTasks(100);
			await waitForCondition(() => !pidAlive(linuxChildPid!));

			macosLink.receive(
				JSON.stringify({
					type: "call",
					id: "ws-close-1",
					op: "exec",
					args: {
						command: `sleep 600 >/dev/null 2>&1 & echo $! > ${JSON.stringify(wsPidFile)}; wait`,
						timeoutMs: 30_000,
					},
				}),
			);
			await waitForCondition(async () => {
				const pid = await fs.readFile(wsPidFile, "utf8").then((s) => Number(s.trim()), () => 0);
				if (pid > 0 && pidAlive(pid)) {
					wsChildPid = pid;
					return true;
				}
				return false;
			});

			// Closing the macOS Outpost Link kills the entire process group of its in-flight shell call.
			macosLink.close();
			await waitForCondition(() => !pidAlive(wsChildPid!));
			expect(pidAlive(wsChildPid!)).toBe(false);

			// Standalone runCommand with a backgrounded child is also cleaned up on engine shutdown.
			const running = runCommand(
				{
					command: `sleep 600 >/dev/null 2>&1 & echo $! > ${JSON.stringify(shutdownPidFile)}; wait`,
					timeoutMs: 30_000,
					killGraceMs: 100,
				},
				root,
				root,
			);
			await waitForCondition(async () => {
				const pid = await fs.readFile(shutdownPidFile, "utf8").then((s) => Number(s.trim()), () => 0);
				if (pid > 0 && pidAlive(pid)) {
					shutdownChildPid = pid;
					return true;
				}
				return false;
			});
			killAllActiveExecs(100);
			await waitForCondition(() => !pidAlive(shutdownChildPid!));
			await running;
			expect(pidAlive(shutdownChildPid!)).toBe(false);
		} finally {
			for (const pid of [linuxChildPid, wsChildPid, shutdownChildPid]) {
				if (pid) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				}
			}
			linuxLink.close();
			macosLink.close();
		}
	});
});

describe("Pause-Resume epoch consistency (defect a)", () => {
	it("keeps app and engine epochs consistent across Pause->Resume without stale_epoch", async () => {
		const base = await fs.mkdtemp(path.join(os.tmpdir(), "pim-pause-epoch-"));
		const sockPath = path.join(base, "outpost.sock");
		try {
			await fs.chmod(base, 0o700);
			let hostEpoch = 1;
			let hostPaused = false;
			const hostBumpPause = (paused: boolean) => {
				if (hostPaused !== paused) {
					hostPaused = paused;
					hostEpoch += 1;
				}
				return hostEpoch;
			};
			const server = net.createServer((socket) => {
				let buf = "";
				socket.on("data", (chunk) => {
					buf += chunk.toString("utf8");
					const nl = buf.indexOf("\n");
					if (nl < 0) return;
					const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string; params?: Record<string, unknown> };
					if (req.method === "engine_state" || req.method === "control_poll" || req.method === "status") {
						socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { epoch: hostEpoch, paused: hostPaused, status: hostPaused ? "paused" : "online", stopSequence: 0 } })}\n`);
						return;
					}
					if (req.method === "desktop_driver_call") {
						const expected = typeof req.params?.expectedEpoch === "number" ? req.params.expectedEpoch : undefined;
						if (expected !== undefined && expected !== hostEpoch) {
							socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { content: [{ type: "text", text: `stale_epoch: Stale session epoch ${expected}; current epoch is ${hostEpoch}` }], isError: true, epoch: hostEpoch } })}\n`);
							return;
						}
						socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { content: [{ type: "text", text: `ok at ${hostEpoch}` }], isError: false, epoch: hostEpoch } })}\n`);
						return;
					}
					socket.end(`${JSON.stringify({ id: req.id, ok: false, error: { code: "ENOSYS", message: "unknown" } })}\n`);
				});
			});
			await new Promise<void>((resolve) => server.listen(sockPath, resolve));
			try {
				const control = new OutpostControl({
					outpostId: "pc_mac1",
					platform: "darwin",
					grantedRoots: [root],
					permissions: { screenRecording: true, accessibility: true, appManagement: true, chromePath: null },
					desktopSupported: true,
				});
				const driver = createMacOSDesktopDriver(sockPath, control);
				// Initial sync: host 1 -> engine 1, then connect bumps to 2
				hostEpoch = 2;
				await syncMacOSEngineState(sockPath, control, { connected: true, connecting: false });
				expect(control.epoch).toBe(2);
				expect((await driver.call("get_desktop_state", {})).isError).toBeUndefined();

				// Pause: host 2->3
				hostBumpPause(true);
				// Simulate engine receiving control_poll with new paused true and epoch 3 via syncHostState (atomic, no double bump)
				control.syncHostState(true, hostEpoch);
				expect(control.epoch).toBe(3);
				expect(control.paused).toBe(true);
				// Desktop call while paused should be EPAUSED, not stale_epoch
				const pausedRes = await driver.call("get_desktop_state", {});
				expect(pausedRes.isError).toBe(true);

				// Resume: host 3->4
				hostBumpPause(false);
				control.syncHostState(false, hostEpoch);
				expect(control.epoch).toBe(4);
				expect(control.paused).toBe(false);
				// After resume, desktop calls must work without restart (no stale_epoch)
				const afterResume = await driver.call("get_desktop_state", {});
				expect(afterResume.isError).toBeUndefined();
				expect(String((afterResume.content[0] as { text?: string })?.text)).toContain("ok at 4");

				// Verify that old buggy double-bump would have left engine at 5 vs host 4; new code stays at 4
				// Simulate second pause/resume to ensure idempotent
				hostBumpPause(true);
				control.syncHostState(true, hostEpoch);
				expect(control.epoch).toBe(5);
				hostBumpPause(false);
				control.syncHostState(false, hostEpoch);
				expect(control.epoch).toBe(6);
				const secondResume = await driver.call("list_apps", {});
				expect(secondResume.isError).toBeUndefined();
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		} finally {
			await fs.rm(base, { recursive: true, force: true });
		}
	});

	it("recovers from stale_epoch when engine is behind or ahead by adopting host epoch", async () => {
		const base = await fs.mkdtemp(path.join(os.tmpdir(), "pim-epoch-recover-"));
		const sockPath = path.join(base, "outpost.sock");
		try {
			await fs.chmod(base, 0o700);
			let hostEpoch = 10;
			const server = net.createServer((socket) => {
				let buf = "";
				socket.on("data", (chunk) => {
					buf += chunk.toString("utf8");
					const nl = buf.indexOf("\n");
					if (nl < 0) return;
					const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string; params?: Record<string, unknown> };
					if (req.method === "desktop_driver_call") {
						const expected = typeof req.params?.expectedEpoch === "number" ? req.params.expectedEpoch : undefined;
						if (expected !== undefined && expected !== hostEpoch) {
							socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { content: [{ type: "text", text: `stale_epoch: Stale session epoch ${expected}; current epoch is ${hostEpoch}` }], isError: true, epoch: hostEpoch } })}\n`);
							return;
						}
						socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { content: [{ type: "text", text: "ok" }], isError: false, epoch: hostEpoch } })}\n`);
						return;
					}
					if (req.method === "status") {
						socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { epoch: hostEpoch } })}\n`);
						return;
					}
					socket.end(`${JSON.stringify({ id: req.id, ok: true, result: { epoch: hostEpoch } })}\n`);
				});
			});
			await new Promise<void>((resolve) => server.listen(sockPath, resolve));
			try {
				const control = new OutpostControl({
					outpostId: "pc_mac1",
					platform: "darwin",
					grantedRoots: [root],
					permissions: { screenRecording: true, accessibility: true, appManagement: true, chromePath: null },
					desktopSupported: true,
				});
				control.adoptEpoch(5); // engine behind
				const driver = createMacOSDesktopDriver(sockPath, control);
				const recovered = await driver.call("get_desktop_state", {});
				expect(recovered.isError).toBeUndefined();
				expect(control.epoch).toBe(10);

				// Now engine ahead (simulate prior double-bump): engine 12 vs host 10, should recover downward
				control.adoptEpoch(12);
				hostEpoch = 10;
				const recoveredDown = await driver.call("get_desktop_state", {});
				expect(recoveredDown.isError).toBeUndefined();
				expect(control.epoch).toBe(10);
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		} finally {
			await fs.rm(base, { recursive: true, force: true });
		}
	});
});

describe("App Management permission (defect c)", () => {
	it("marks apps capability permission_blocked when appManagement false and enabled when true, and availability reflects it", () => {
		const controlBlocked = new OutpostControl({
			outpostId: "pc_mac1",
			platform: "darwin",
			grantedRoots: [root],
			permissions: { screenRecording: true, accessibility: true, appManagement: false, chromePath: null },
			desktopSupported: true,
		});
		expect(controlBlocked.capabilities().apps.status).toBe("permission_blocked");
		expect(controlBlocked.availability()).toBe("permission_blocked");
		expect(controlBlocked.checkCall("app_start", { id: "test" })?.code).toBe("EACCES");

		const controlGranted = new OutpostControl({
			outpostId: "pc_mac1",
			platform: "darwin",
			grantedRoots: [root],
			permissions: { screenRecording: true, accessibility: true, appManagement: true, chromePath: null },
			desktopSupported: true,
		});
		expect(controlGranted.capabilities().apps.status).toBe("enabled");
		expect(controlGranted.availability()).toBe("online");
		expect(controlGranted.checkCall("app_start", { id: "test" })).toBeNull();

		// Loss of appManagement bumps epoch
		const beforeEpoch = controlGranted.epoch;
		controlGranted.updatePermissions({ appManagement: false });
		expect(controlGranted.epoch).toBeGreaterThan(beforeEpoch);
		expect(controlGranted.capabilities().apps.status).toBe("permission_blocked");
	});

	it("syncHostState and adoptEpoch correctly handle appManagement permission changes without epoch drift", () => {
		const control = new OutpostControl({
			outpostId: "pc_mac1",
			platform: "darwin",
			grantedRoots: [root],
			permissions: { screenRecording: true, accessibility: true, appManagement: true, chromePath: null },
			desktopSupported: true,
		});
		const baseEpoch = control.epoch;
		control.updatePermissions({ appManagement: false });
		expect(control.epoch).toBe(baseEpoch + 1);
		control.syncHostState(undefined, baseEpoch + 5);
		expect(control.epoch).toBe(baseEpoch + 5);
	});
});

describe("Fail-closed engine watchdog (defect b)", () => {
	it("OutpostControl stopCurrentTasks is used for fail-closed and epoch realignment via adoptEpoch", () => {
		const control = new OutpostControl({
			outpostId: "pc_mac1",
			platform: "darwin",
			grantedRoots: [root],
			permissions: { screenRecording: true, accessibility: true, appManagement: true, chromePath: null },
			desktopSupported: true,
		});
		// Simulate running task
		const task = { taskId: "t1", description: "sleep 30", abort: new AbortController(), startedAt: Date.now() } as unknown as import("../outpost-control.ts").ActiveTask;
		control.registerTask(task);
		expect(control.activeTasks()).toHaveLength(1);
		const beforeEpoch = control.epoch;
		const stopped = control.stopCurrentTasks(10);
		expect(stopped.stoppedTaskIds).toContain("t1");
		expect(control.activeTasks()).toHaveLength(0);
		expect(control.epoch).toBe(beforeEpoch + 1);
		// Adopt host epoch after stop to realign (fail-closed watchdog does this)
		control.adoptEpoch(beforeEpoch + 1);
		expect(control.epoch).toBe(beforeEpoch + 1);
	});
});

describe("Linux exec result shape", () => {
	it("preserves exact Linux exec result shape across success, failure, timeout, and taskId-less owned runtimes", async () => {
		const expectedKeys = ["cwd", "exitCode", "signal", "stderr", "stdout", "timedOut", "truncated"];
		const control = new OutpostControl({ outpostId: "linux-shape", platform: "linux", grantedRoots: [root] });
		const replies: Array<{ id: string; result?: Record<string, unknown>; error?: unknown }> = [];
		const link = new Link(
			{ root, control, exec: (args, cwd) => runCommand(args, cwd, root, control, "linux") },
			(msg) => {
				if (typeof msg === "string") replies.push(JSON.parse(msg));
			},
		);

		const callExec = async (id: string, args: Record<string, unknown>) => {
			const before = replies.length;
			link.receive(JSON.stringify({ type: "call", id, op: "exec", args }));
			await waitForCondition(() => replies.length > before);
			return replies[before]!;
		};

		try {
			const ok = await callExec("ok-1", { command: "printf hello" });
			expect(ok.error).toBeUndefined();
			expect(Object.keys(ok.result!).sort()).toEqual(expectedKeys);
			expect(ok.result).toEqual({
				exitCode: 0,
				signal: null,
				stdout: "hello",
				stderr: "",
				timedOut: false,
				truncated: false,
				cwd: root,
			});

			const fail = await callExec("fail-1", { command: "echo oops >&2; exit 7" });
			expect(fail.error).toBeUndefined();
			expect(Object.keys(fail.result!).sort()).toEqual(expectedKeys);
			expect(fail.result).toMatchObject({
				exitCode: 7,
				signal: null,
				stderr: "oops\n",
				timedOut: false,
				truncated: false,
				cwd: root,
			});

			const timed = await callExec("timeout-1", { command: "sleep 30", timeoutMs: 120 });
			expect(timed.error).toBeUndefined();
			expect(Object.keys(timed.result!).sort()).toEqual(expectedKeys);
			expect(timed.result).toMatchObject({
				exitCode: null,
				signal: "SIGKILL",
				timedOut: true,
				truncated: false,
				cwd: root,
			});

			// Task tracking on Linux without macosBridge must never leave lingering tasks.
			expect(control.activeTasks()).toHaveLength(0);
		} finally {
			link.close();
		}

		// Owned / unkernel-style runtime that ignores taskId and signal returns the exact same shape.
		const ownedReplies: Array<{ id: string; result?: Record<string, unknown>; error?: unknown }> = [];
		const ownedControl = new OutpostControl({ outpostId: "owned-1", platform: "linux", grantedRoots: [root] });
		const ownedLink = new Link(
			{
				root,
				backend: "unkernel",
				control: ownedControl,
				exec: async (args) => ({
					exitCode: 0,
					signal: null,
					stdout: `owned:${args.command}`,
					stderr: "",
					timedOut: false,
					truncated: false,
				}),
			},
			(msg) => {
				if (typeof msg === "string") ownedReplies.push(JSON.parse(msg));
			},
		);
		try {
			ownedLink.receive(JSON.stringify({ type: "call", id: "owned-exec", op: "exec", args: { command: "echo hi" } }));
			await waitForCondition(() => ownedReplies.length === 1);
			expect(ownedReplies[0]?.error).toBeUndefined();
			expect(Object.keys(ownedReplies[0]!.result!).sort()).toEqual(expectedKeys);
			expect(ownedReplies[0]!.result).toEqual({
				exitCode: 0,
				signal: null,
				stdout: "owned:echo hi",
				stderr: "",
				timedOut: false,
				truncated: false,
				cwd: root,
			});
			expect(ownedControl.activeTasks()).toHaveLength(0);
		} finally {
			ownedLink.close();
		}
	});
});
