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
	readOneShotCredentialFromStream,
	resolveMacOSHelperBin,
	setMacOSHelperBin,
	syncMacOSEngineState,
	verifySecureIPCDir,
} from "../macos-outpost.ts";
import { buildDarwinChildEnv, isDisallowedAutoRoot, LocalReceiptJournal, OutpostControl, redactSecrets } from "../outpost-control.ts";
import { Apps, buildSpawnEnv, Link, type Machine, runCommand } from "../pim-computer.ts";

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
			permissions: { screenRecording: false, accessibility: true, chromePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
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
		control.updatePermissions({ screenRecording: true });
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
		control.updatePermissions({ screenRecording: false, accessibility: false, chromePath: null });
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
			permissions: { screenRecording: true, accessibility: true, chromePath: null },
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
					permissions: { screenRecording: true, accessibility: true, chromePath: null },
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
					permissions: { screenRecording: true, accessibility: true, chromePath: null },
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
					permissions: { screenRecording: true, accessibility: true, chromePath: null },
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
		expect(darwinEnv.PATH).toBe("/usr/bin:/bin");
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
