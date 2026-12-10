import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callMacOSIPC, createMacOSDesktopDriver, createMacOSScreenHost, createMacOSTerminals, verifySecureIPCDir } from "../macos-outpost.ts";
import { isDisallowedAutoRoot, LocalReceiptJournal, OutpostControl, redactSecrets } from "../outpost-control.ts";
import { Link, type Machine, runCommand } from "../pim-computer.ts";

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

describe("Credential isolation across Linux host vs macOS/PimOS", () => {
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

describe("Interactive PTY terminal support via createMacOSTerminals", () => {
	it.runIf(hasPython3)("opens, writes, reads, and closes a real POSIX PTY session without leaking PIM_COMPUTER_TOKEN", async () => {
		const terminals = createMacOSTerminals(root, { ...process.env, SHELL: "/bin/sh", PIM_COMPUTER_TOKEN: "pimc_must_not_leak" });
		const { id } = await terminals.open(80, 24);
		try {
			await terminals.input(id, 1, "echo OUTPOST_PTY_OK:$PIM_COMPUTER_TOKEN\n", 80, 24);
			let output = "";
			let offset = 0;
			for (let i = 0; i < 20 && !output.includes("OUTPOST_PTY_OK:"); i++) {
				const page = await terminals.read(id, offset);
				output += Buffer.from(page.data, "base64").toString("utf8");
				offset = page.offset;
				if (!output.includes("OUTPOST_PTY_OK:")) await new Promise((r) => setTimeout(r, 50));
			}
			expect(output).toContain("OUTPOST_PTY_OK:");
			expect(output).not.toContain("pimc_must_not_leak");
		} finally {
			await terminals.closeAll();
		}
	});
});
