import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { detectTarget, run } from "../bin/pim-cli.ts";
import { createPimOsRelay, diffListeners, type Listener, parseProcNetTcp, parseSs, type PimOsHook, type PimOsHookRelay, prepareHook, readListeners, startPimOsHooks, startPortWatcher } from "../pimos-hooks.ts";

const computer = (file: string) => fileURLToPath(new URL(`../${file}`, import.meta.url));
const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pimos-")));
const workspace = path.join(scratch, "workspace");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeAll(() => {
	mkdirSync(path.join(workspace, "src"), { recursive: true });
	writeFileSync(path.join(workspace, "src", "report.md"), "# Report\nall good\n");
	writeFileSync(path.join(workspace, "image.bin"), Buffer.from([137, 80, 78, 71, 0, 1, 2]));
	mkdirSync(path.join(scratch, "outside"));
	writeFileSync(path.join(scratch, "outside", "secret.txt"), "secret");
	symlinkSync(path.join(scratch, "outside"), path.join(workspace, "escape"));
});

/** A relay that records what was sent and answers from `answer`. */
function fakeRelay(answer: (hook: PimOsHook) => unknown = () => ({ delivered: true })) {
	const sent: PimOsHook[] = [];
	const relay: PimOsHookRelay = {
		async send(hook) {
			sent.push(hook);
			return answer(hook);
		},
	};
	return { sent, relay };
}

let counter = 0;
const started: { close(): Promise<void> }[] = [];
async function daemon(relay: PimOsHookRelay, extra: { ports?: false; socketPath?: string } = {}) {
	const socketPath = extra.socketPath ?? path.join(scratch, `hooks-${++counter}.sock`);
	const hooks = await startPimOsHooks({ socketPath, workspace, relay, ports: false, ...extra });
	started.push(hooks);
	return { socketPath, hooks };
}
afterEach(async () => {
	for (const one of started.splice(0)) await one.close();
});

/** Writes lines to the socket and returns the reply lines that come back before it closes. */
function talk(socketPath: string, lines: string[]): Promise<Record<string, unknown>[]> {
	return new Promise((resolve, reject) => {
		const socket = net.connect(socketPath);
		let received = "";
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(lines.map((line) => `${line}\n`).join("")));
		socket.on("data", (chunk: string) => {
			received += chunk;
			if (received.split("\n").filter(Boolean).length >= lines.length) socket.end();
		});
		socket.on("close", () => resolve(received.split("\n").filter(Boolean).map((line) => JSON.parse(line))));
		socket.on("error", reject);
	});
}

describe("the hook daemon", () => {
	test("listens on a socket only its user can use, and answers each line with its id", async () => {
		const { sent, relay } = fakeRelay((hook) => (hook.action === "send" ? { delivered: true } : null));
		const { socketPath } = await daemon(relay);
		expect(statSync(socketPath).mode & 0o777).toBe(0o600);
		const replies = await talk(socketPath, [JSON.stringify({ id: 7, action: "send", chatId: "chat-1", message: "hello" }), JSON.stringify({ id: "b", action: "send", message: "second", level: "warn" })]);
		expect(replies).toEqual([
			{ id: 7, ok: true, result: { delivered: true } },
			{ id: "b", ok: true, result: { delivered: true } },
		]);
		expect(sent).toEqual([
			{ action: "send", chatId: "chat-1", message: "hello" },
			{ action: "send", message: "second", level: "warn" },
		]);
	});

	test("refuses what is not a hook, without sending it on, and tells the program why", async () => {
		const { sent, relay } = fakeRelay();
		const { socketPath } = await daemon(relay);
		const bad = [
			"not json",
			JSON.stringify({ action: "nope" }),
			JSON.stringify({ action: "send" }),
			JSON.stringify({ action: "send", message: 5 }),
			JSON.stringify({ action: "send", message: "x", level: "loud" }),
			JSON.stringify({ action: "send", message: "x", chatId: "../../etc" }),
			JSON.stringify({ action: "open", target: { kind: "app", url: "file:///etc/passwd" } }),
			JSON.stringify({ action: "open", target: { kind: "terminal", session: "a;b" } }),
			JSON.stringify({ action: "event", kind: "pimos.other", payload: {} }),
			JSON.stringify({ action: "approve", title: "t", timeoutMs: 5 }),
			JSON.stringify({ action: "done" }),
		];
		const replies = await talk(socketPath, bad);
		expect(replies.map((reply) => reply.ok)).toEqual(bad.map(() => false));
		expect(replies.map((reply) => reply.error)).toEqual([
			"That is not a JSON object",
			"action is send, attach, ask, done, open, approve or event",
			"message is required",
			"message must be text",
			"level is one of info, success, warn, error",
			"chatId is not an id",
			"target.url must be http or https",
			"target.session is not a tmux session name",
			"kind is one of pimos.cmd.done, pimos.port.opened, pimos.pane.bell",
			"timeoutMs is at least 1000",
			"done is for a chat: run it from a terminal that has PIM_CHAT_ID, or name one with chatId",
		]);
		expect(sent).toEqual([]);
	});

	test("says why Pim refused a hook, or could not be reached", async () => {
		const relay: PimOsHookRelay = { send: async () => Promise.reject(new Error("This is not linked to a chat")) };
		const { socketPath } = await daemon(relay);
		expect(await talk(socketPath, [JSON.stringify({ action: "send", message: "x" })])).toEqual([{ ok: false, error: "This is not linked to a chat" }]);
	});

	test("names a file as Pim does, reads a small text file for an attach, and keeps to the workspace", async () => {
		const { sent, relay } = fakeRelay();
		const { socketPath } = await daemon(relay);
		const replies = await talk(socketPath, [
			JSON.stringify({ action: "attach", chatId: "c", path: path.join(workspace, "src", "report.md"), caption: "the report" }),
			JSON.stringify({ action: "attach", path: "/workspace/src/report.md" }),
			JSON.stringify({ action: "attach", path: path.join(workspace, "image.bin") }),
			JSON.stringify({ action: "attach", path: path.join(scratch, "outside", "secret.txt") }),
			JSON.stringify({ action: "attach", path: path.join(workspace, "escape", "secret.txt") }),
			JSON.stringify({ action: "attach", path: path.join(workspace, "src") }),
			JSON.stringify({ action: "attach", path: path.join(workspace, "src", "..", "..", "outside", "secret.txt") }),
			JSON.stringify({ action: "attach", path: path.join(workspace, "missing.txt") }),
		]);
		expect(replies.map((reply) => reply.ok)).toEqual([true, true, true, false, false, false, false, false]);
		expect(replies.slice(3).map((reply) => reply.error)).toEqual([
			`${path.join(scratch, "outside", "secret.txt")} is not in the workspace (/workspace)`,
			`${path.join(workspace, "escape", "secret.txt")} is not in the workspace (/workspace)`,
			"/workspace/src is not a file",
			`${path.join(workspace, "src", "..", "..", "outside", "secret.txt")} is not in the workspace (/workspace)`,
			"/workspace/missing.txt is not a file",
		]);
		expect(sent).toEqual([
			{ action: "attach", chatId: "c", path: "/workspace/src/report.md", caption: "the report", size: 18, text: "# Report\nall good\n" },
			{ action: "attach", path: "/workspace/src/report.md", size: 18, text: "# Report\nall good\n" },
			// A binary file is named and sized, and its bytes are not put in a chat.
			{ action: "attach", path: "/workspace/image.bin", size: 7 },
		]);
	});

	test("puts the directory of an ask and the file of an open in the workspace's names, and gives an approval its bounds", async () => {
		const { sent, relay } = fakeRelay((hook) => (hook.action === "approve" ? { decision: "approved" } : null));
		const { socketPath } = await daemon(relay);
		const replies = await talk(socketPath, [
			JSON.stringify({ action: "ask", prompt: "why?", cwd: path.join(workspace, "src"), exitCode: 2, scrollback: "boom" }),
			JSON.stringify({ action: "ask", prompt: "elsewhere", cwd: "/home/me" }),
			JSON.stringify({ action: "open", target: { kind: "file", path: path.join(workspace, "src", "new.ts") } }),
			JSON.stringify({ action: "open", target: { kind: "app", url: "http://127.0.0.1:3000" } }),
			JSON.stringify({ action: "approve", title: "Deploy", detail: "v1", timeoutMs: 99 * 3600_000 }),
			JSON.stringify({ action: "approve", title: "Deploy" }),
		]);
		expect(replies.map((reply) => reply.ok)).toEqual([true, true, true, true, true, true]);
		expect(sent).toEqual([
			{ action: "ask", prompt: "why?", cwd: "/workspace/src", exitCode: 2, scrollback: "boom" },
			{ action: "ask", prompt: "elsewhere", cwd: "/home/me" },
			{ action: "open", target: { kind: "file", path: "/workspace/src/new.ts" } },
			{ action: "open", target: { kind: "app", url: "http://127.0.0.1:3000/" } },
			{ action: "approve", title: "Deploy", detail: "v1", timeoutMs: 3600_000 },
			{ action: "approve", title: "Deploy", detail: "", timeoutMs: 600_000 },
		]);
	});

	test("maps /workspace to where the workspace is when it is kept elsewhere, and only then", async () => {
		await expect(prepareHook(workspace, { action: "open", target: { kind: "file", path: "/workspace/src/report.md" } })).resolves.toMatchObject({ target: { path: "/workspace/src/report.md" } });
		await expect(prepareHook("/workspace", { action: "open", target: { kind: "file", path: "/etc/hosts" } })).rejects.toThrow("is not in the workspace");
	});

	test("takes a burst of events and then asks the shell to slow down", async () => {
		const { sent, relay } = fakeRelay();
		const { socketPath } = await daemon(relay);
		const line = JSON.stringify({ action: "event", kind: "pimos.pane.bell", payload: { session: "work" } });
		const replies = await talk(socketPath, Array.from({ length: 32 }, () => line));
		expect(replies.filter((reply) => reply.ok)).toHaveLength(30);
		expect(replies.filter((reply) => !reply.ok).map((reply) => reply.error)).toEqual(["Too many events; try again in a few seconds", "Too many events; try again in a few seconds"]);
		expect(sent).toHaveLength(30);
	});

	test("answers a program that writes its line and closes, and replaces a stale socket but not a live one", async () => {
		const { sent, relay } = fakeRelay();
		const socketPath = path.join(scratch, "shared.sock");
		await daemon(relay, { socketPath });
		await new Promise<void>((resolve) => {
			const socket = net.connect(socketPath, () => socket.end(JSON.stringify({ action: "send", message: "no newline, then closed" }), resolve));
		});
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(sent).toEqual([{ action: "send", message: "no newline, then closed" }]);
		await expect(startPimOsHooks({ socketPath, workspace, relay, ports: false })).rejects.toThrow("Another PimOS hook daemon");
		await started.pop()!.close();
		expect(existsSync(socketPath)).toBe(false);
		// A file left by a daemon that died is a socket nothing listens on: replaced.
		const dead = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(socketPath)}, () => console.log("up"))`], { stdio: ["ignore", "pipe", "ignore"] });
		await new Promise((resolve) => dead.stdout.once("data", resolve));
		dead.kill("SIGKILL");
		await new Promise((resolve) => dead.once("close", resolve));
		expect(existsSync(socketPath)).toBe(true);
		await daemon(relay, { socketPath });
		expect(await talk(socketPath, [JSON.stringify({ action: "send", message: "again" })])).toEqual([{ ok: true, result: { delivered: true } }]);
	});
});

describe("the relay over the computer's connection", () => {
	test("sends a hook as a frame, resolves with the reply that names it, and rejects with Pim's reason", async () => {
		const relay = createPimOsRelay();
		const written: string[] = [];
		await expect(relay.send({ action: "send", message: "x" })).rejects.toThrow("not connected");
		relay.attach((message) => written.push(message));
		const first = relay.send({ action: "send", message: "one" });
		const second = relay.send({ action: "send", message: "two" });
		const frames = written.map((frame) => JSON.parse(frame));
		expect(frames.map((frame) => [frame.type, frame.hook.message])).toEqual([["pimos", "one"], ["pimos", "two"]]);
		expect(relay.receive("pong")).toBe(false);
		expect(relay.receive(JSON.stringify({ type: "pimos_reply", id: frames[1].id, ok: false, error: { status: 404, message: "No such chat" } }))).toBe(true);
		expect(relay.receive(JSON.stringify({ type: "pimos_reply", id: frames[0].id, ok: true, result: { delivered: true } }))).toBe(true);
		expect(relay.receive(JSON.stringify({ type: "pimos_reply", id: "unknown", ok: true }))).toBe(true);
		await expect(first).resolves.toEqual({ delivered: true });
		await expect(second).rejects.toThrow("No such chat");
		// A connection that drops fails what waited on it.
		const third = relay.send({ action: "approve", title: "t", detail: "", timeoutMs: 600_000 });
		relay.detach();
		await expect(third).rejects.toThrow("not connected");
	});
});

describe("the listening-port watcher", () => {
	// What `/proc/net/tcp` holds for 127.0.0.1:3000 listening, 0.0.0.0:8080 listening, 127.0.0.1:5432 established and a listener on 192.168.1.5:4000.
	const proc = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 11111 1 0000000000000000 100 0 0 10 0
   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 22222 1 0000000000000000 100 0 0 10 0
   2: 0100007F:1538 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 33333 1 0000000000000000 100 0 0 10 0
   3: 0501A8C0:0FA0 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 44444 1 0000000000000000 100 0 0 10 0`;
	const ss = `LISTEN 0      511        127.0.0.1:3000      0.0.0.0:*    users:(("node",pid=412,fd=19))
LISTEN 0      4096         0.0.0.0:8080      0.0.0.0:*
LISTEN 0      128             [::]:22           [::]:*
LISTEN 0      128            [::1]:9000         [::]:*    users:(("python3",pid=9,fd=3))
LISTEN 0      4096              *:5173              *:*
LISTEN 0      4096    192.168.1.5:4000      0.0.0.0:*
ESTAB  0      0        127.0.0.1:5432     127.0.0.1:50000`;
	const none = new Set<number>();

	test("reads the listeners of /proc/net/tcp and of ss", () => {
		expect(parseProcNetTcp(proc, false)).toEqual([
			{ port: 3000, address: "127.0.0.1" },
			{ port: 8080, address: "0.0.0.0" },
			{ port: 4000, address: "192.168.1.5" },
		]);
		expect(parseProcNetTcp("  sl\n   0: 00000000000000000000000001000000:2328 00000000000000000000000000000000:0000 0A x\n   1: 00000000000000000000000000000000:0016 00000000000000000000000000000000:0000 0A x\n   2: 0000000000000000FFFF00000100007F:2329 00000000000000000000000000000000:0000 0A x", true)).toEqual([
			{ port: 9000, address: "::1" },
			{ port: 22, address: "::" },
		]);
		expect(parseSs(ss)).toEqual([
			{ port: 3000, address: "127.0.0.1", process: "node", pid: 412 },
			{ port: 8080, address: "0.0.0.0" },
			{ port: 22, address: "[::]" },
			{ port: 9000, address: "[::1]", process: "python3", pid: 9 },
			{ port: 5173, address: "*" },
			{ port: 4000, address: "192.168.1.5" },
		]);
	});

	test("finds the user ports that are new: not system ports, not other machines' addresses, not Pim's own, and each only once", () => {
		const found: Listener[] = [
			{ port: 3000, address: "127.0.0.1" },
			{ port: 3000, address: "0.0.0.0" },
			{ port: 22, address: "0.0.0.0" },
			{ port: 4000, address: "192.168.1.5" },
			{ port: 9900, address: "127.0.0.1" },
			{ port: 3211, address: "0.0.0.0" },
			{ port: 8080, address: "*" },
		];
		const first = diffListeners(none, found, new Set([9900, 3211]));
		expect(first.opened.map((one) => one.port)).toEqual([3000, 8080]);
		expect([...first.open]).toEqual([3000, 8080]);
		// Nothing changed: nothing is new. One closed and another opened: only the other is. A port that closed and opens again is new again.
		expect(diffListeners(first.open, found, new Set([9900, 3211])).opened).toEqual([]);
		const next = diffListeners(first.open, [{ port: 8080, address: "*" }, { port: 4100, address: "127.0.0.1" }], none);
		expect(next.opened).toEqual([{ port: 4100, address: "127.0.0.1" }]);
		expect([...next.open]).toEqual([8080, 4100]);
		expect(diffListeners(next.open, [{ port: 3000, address: "127.0.0.1" }], none).opened).toEqual([{ port: 3000, address: "127.0.0.1" }]);
		// A program that listens on all interfaces and loopback is the same port, so it is told of once.
		expect(diffListeners(none, [{ port: 7000, address: "::" }, { port: 7000, address: "127.0.0.1" }], none).opened).toHaveLength(1);
	});

	test("announces what opens after it started, never what was open, and reads again only to compare", async () => {
		const polls: Listener[][] = [
			[{ port: 3000, address: "127.0.0.1" }],
			[{ port: 3000, address: "127.0.0.1" }],
			[{ port: 3000, address: "127.0.0.1" }, { port: 5173, address: "0.0.0.0", process: "node", pid: 7 }, { port: 9900, address: "127.0.0.1" }],
			[{ port: 3000, address: "127.0.0.1" }, { port: 5173, address: "0.0.0.0" }],
			[],
		];
		let reads = 0;
		const told: unknown[] = [];
		const watcher = startPortWatcher({ onOpened: (port) => told.push(port), read: async () => polls[reads++] ?? [], intervalMs: 3_600_000 });
		await watcher.ready;
		expect(reads).toBe(1);
		expect(told).toEqual([]); // 3000 was open when the watcher started
		expect(await watcher.poll()).toEqual([]);
		expect(await watcher.poll()).toEqual([{ port: 5173, address: "0.0.0.0", host: "127.0.0.1", url: "http://127.0.0.1:5173", process: "node", pid: 7 }]);
		expect(await watcher.poll()).toEqual([]);
		expect(await watcher.poll()).toEqual([]);
		expect(told).toHaveLength(1);
		watcher.stop();
	});

	test("keeps going when a read fails", async () => {
		const lines: string[] = [];
		let reads = 0;
		const watcher = startPortWatcher({ onOpened: () => {}, read: async () => (++reads === 2 ? Promise.reject(new Error("ss is not installed")) : []), intervalMs: 3_600_000, log: (line) => lines.push(line) });
		await watcher.ready;
		await watcher.poll();
		await watcher.poll();
		expect(lines).toEqual(["The port watcher could not read the listeners: ss is not installed"]);
		expect(reads).toBe(3);
		watcher.stop();
	});

	test("sees a real listener open on this machine, and the daemon sends it on as an event", async () => {
		if (process.platform !== "linux") return;
		const { sent, relay } = fakeRelay();
		const hooks = await startPimOsHooks({ socketPath: path.join(scratch, "ports.sock"), workspace, relay, ports: { intervalMs: 50 } });
		started.push(hooks);
		await new Promise((resolve) => setTimeout(resolve, 150));
		const server = net.createServer();
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as net.AddressInfo;
		try {
			for (let i = 0; i < 100 && !sent.some((hook) => hook.action === "event"); i++) await new Promise((resolve) => setTimeout(resolve, 50));
			expect((await readListeners()).some((one) => one.port === port)).toBe(true);
			expect(sent).toContainEqual({ action: "event", kind: "pimos.port.opened", payload: { port, address: "127.0.0.1", host: "127.0.0.1", url: `http://127.0.0.1:${port}` } });
		} finally {
			server.close();
		}
	});
});

describe("pim", () => {
	/** `pim` against a daemon whose relay is `answer`; returns the exit status, what it printed and what the relay was sent. */
	async function pim(argv: string[], options: { env?: Record<string, string | undefined>; cwd?: string; answer?: (hook: PimOsHook) => unknown; stdin?: string } = {}) {
		const { sent, relay } = fakeRelay(options.answer);
		const { socketPath } = await daemon(relay);
		let out = "";
		let err = "";
		const code = await run(argv, {
			env: { PATH: process.env.PATH, PIM_OS_SOCK: socketPath, ...options.env },
			cwd: options.cwd ?? workspace,
			stdout: (text) => (out += text),
			stderr: (text) => (err += text),
			...(options.stdin !== undefined ? { stdin: async () => options.stdin! } : {}),
		});
		return { code, out, err, sent };
	}

	test("send: says it in the linked chat, with a level, or from standard input", async () => {
		const linked = { PIM_CHAT_ID: "chat-9", PIM_AGENT_ID: "agent-3" };
		expect(await pim(["send", "build", "finished"], { env: linked })).toMatchObject({ code: 0, sent: [{ action: "send", chatId: "chat-9", agentId: "agent-3", message: "build finished" }] });
		expect((await pim(["send", "--level", "warn", "--chat", "other", "--", "-careful"], { env: linked })).sent).toEqual([{ action: "send", chatId: "other", agentId: "agent-3", message: "-careful", level: "warn" }]);
		expect((await pim(["send", "-"], { stdin: "from a pipe\n" })).sent).toEqual([{ action: "send", message: "from a pipe" }]);
		expect(await pim(["send"])).toMatchObject({ code: 2, err: expect.stringContaining("say what to send") });
	});

	test("attach: names a file relative to where it runs, with a caption", async () => {
		const result = await pim(["attach", "src/report.md", "the", "report"], { env: { PIM_CHAT_ID: "c" } });
		expect(result.code).toBe(0);
		expect(result.sent).toEqual([{ action: "attach", chatId: "c", path: "/workspace/src/report.md", caption: "the report", size: 18, text: "# Report\nall good\n" }]);
		const outside = await pim(["attach", "../outside/secret.txt"]);
		expect(outside).toMatchObject({ code: 1, err: expect.stringContaining("is not in the workspace") });
		expect(outside.sent).toEqual([]);
	});

	test("ask: sends where it ran, how the last command ended, and the last 60 lines of the tmux pane", async () => {
		const bin = path.join(scratch, "fake-bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(path.join(bin, "tmux"), `#!/bin/sh\nif [ "$1" = capture-pane ]; then echo "args: $*"; printf 'line one\\nline two\\n\\n\\n'; exit 0; fi\nexit 1\n`, { mode: 0o755 });
		const inTmux = { PATH: `${bin}:${process.env.PATH}`, TMUX: "/tmp/tmux-0/pimos,1,0", TMUX_PANE: "%5", PIM_CHAT_ID: "c1" };
		const result = await pim(["ask", "@coder", "why", "did", "this", "fail?"], { env: { ...inTmux, PIM_LAST_EXIT: "127" }, cwd: path.join(workspace, "src") });
		expect(result.code).toBe(0);
		expect(result.sent).toEqual([{ action: "ask", chatId: "c1", targetAgent: "coder", prompt: "why did this fail?", cwd: "/workspace/src", exitCode: 127, scrollback: "args: capture-pane -p -S -60 -t %5\nline one\nline two" }]);
		// --exit-code wins over what the shell hook kept; outside tmux there is no scrollback; and without an @agent the chat's own agent answers.
		const plain = await pim(["ask", "--exit-code", "2", "what", "now?"], { env: { PIM_LAST_EXIT: "0" } });
		expect(plain.sent).toEqual([{ action: "ask", prompt: "what now?", cwd: "/workspace", exitCode: 2 }]);
		expect(await pim(["ask", "@coder"])).toMatchObject({ code: 2 });
		expect(await pim(["ask", "--exit-code", "abc", "hi"])).toMatchObject({ code: 2, err: expect.stringContaining("whole number") });
	});

	test("done: marks the linked chat Done, and is refused without one", async () => {
		expect(await pim(["done"], { env: { PIM_CHAT_ID: "chat-9", PIM_AGENT_ID: "agent-3" } })).toMatchObject({ code: 0, sent: [{ action: "done", chatId: "chat-9" }] });
		expect((await pim(["done", "--chat", "other"], { env: { PIM_CHAT_ID: "chat-9" } })).sent).toEqual([{ action: "done", chatId: "other" }]);
		// The agent alone does not name a chat: it is not guessed.
		expect(await pim(["done"], { env: { PIM_AGENT_ID: "agent-3" } })).toMatchObject({ code: 2, err: expect.stringContaining("PIM_CHAT_ID"), sent: [] });
	});

	test("open: tells a file, a URL, a tmux session and the desktop apart", async () => {
		expect(detectTarget("/workspace/src/main.ts", "/")).toEqual({ kind: "file", path: "/workspace/src/main.ts" });
		expect(detectTarget("src/report.md", workspace)).toEqual({ kind: "file", path: path.join(workspace, "src", "report.md") });
		expect(detectTarget("./new.ts", workspace)).toEqual({ kind: "file", path: path.join(workspace, "new.ts") });
		expect(detectTarget("~/notes.md", "/", "/home/me")).toEqual({ kind: "file", path: "/home/me/notes.md" });
		expect(detectTarget("http://127.0.0.1:3000/app", "/")).toEqual({ kind: "app", url: "http://127.0.0.1:3000/app" });
		expect(detectTarget("https://example.com", "/")).toEqual({ kind: "app", url: "https://example.com" });
		expect(detectTarget("localhost:5173", "/")).toEqual({ kind: "app", url: "http://localhost:5173" });
		expect(detectTarget("0.0.0.0:8080", "/")).toEqual({ kind: "app", url: "http://127.0.0.1:8080" });
		expect(detectTarget("tmux:work", "/")).toEqual({ kind: "terminal", session: "work" });
		expect(detectTarget("tmux:work:%3", "/")).toEqual({ kind: "terminal", session: "work", pane: "%3" });
		expect(detectTarget("desktop", "/")).toEqual({ kind: "desktop" });
		expect(detectTarget("desktop:2", "/")).toEqual({ kind: "desktop", workspace: "2" });
		expect(() => detectTarget("whatever", workspace)).toThrow("I can't tell what");

		expect((await pim(["open", "src/report.md"], { env: { PIM_CHAT_ID: "c" } })).sent).toEqual([{ action: "open", chatId: "c", target: { kind: "file", path: "/workspace/src/report.md" } }]);
		expect((await pim(["open", "http://127.0.0.1:3000"])).sent).toEqual([{ action: "open", target: { kind: "app", url: "http://127.0.0.1:3000/" } }]);
		expect((await pim(["open", "tmux:build"])).sent).toEqual([{ action: "open", target: { kind: "terminal", session: "build" } }]);
		expect(await pim(["open", "nonsense"])).toMatchObject({ code: 2 });
		expect(await pim(["open", "/etc/passwd"])).toMatchObject({ code: 1, err: expect.stringContaining("is not in the workspace") });
	});

	test("approve: exits 0 only when the person approved", async () => {
		const decide = (decision: string) => pim(["approve", "Deploy", "to", "prod", "--detail", "v2.3", "--timeout", "30"], { env: { PIM_CHAT_ID: "c" }, answer: () => ({ decision }) });
		const yes = await decide("approved");
		expect(yes).toMatchObject({ code: 0, out: "approved\n" });
		expect(yes.sent).toEqual([{ action: "approve", chatId: "c", title: "Deploy to prod", detail: "v2.3", timeoutMs: 30_000 }]);
		expect(await decide("denied")).toMatchObject({ code: 1, out: "denied\n" });
		expect(await decide("timeout")).toMatchObject({ code: 1, out: "timeout\n" });
		expect(await pim(["approve"])).toMatchObject({ code: 2 });
		expect(await pim(["approve", "x", "--timeout", "0"])).toMatchObject({ code: 2 });
	});

	test("event: the plumbing the shell hook and tmux use", async () => {
		expect((await pim(["event", "pimos.pane.bell", '{"session":"work"}'])).sent).toEqual([{ action: "event", kind: "pimos.pane.bell", payload: { session: "work" } }]);
		expect(await pim(["event", "pimos.pane.bell", "{oops"])).toMatchObject({ code: 2 });
		expect(await pim(["event", "pimos.nothing"])).toMatchObject({ code: 1 });
	});

	describe("worktree", () => {
		const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
		const repo = path.join(workspace, "app");
		const trees = path.join(scratch, "worktrees");
		beforeAll(() => {
			mkdirSync(repo, { recursive: true });
			git(repo, "init", "-q", "-b", "main");
			writeFileSync(path.join(repo, "a.txt"), "a");
			git(repo, "add", ".");
			git(repo, "commit", "-q", "-m", "first");
		});
		const wt = (argv: string[], cwd = repo) => pim(["worktree", ...argv], { env: { PIM_WORKTREES_DIR: trees }, cwd });

		test("makes a worktree on its own branch, reuses it, and keeps two apart", async () => {
			const first = await wt(["fix-login"]);
			expect(first).toMatchObject({ code: 0, out: `${path.join(trees, "fix-login")}\n`, err: expect.stringContaining("made the worktree") });
			expect(git(path.join(trees, "fix-login"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("pim/fix-login");
			expect(await wt(["fix-login"])).toMatchObject({ code: 0, out: `${path.join(trees, "fix-login")}\n`, err: expect.stringContaining("reusing") });
			const second = await wt(["other", "--branch", "feature/x"], path.join(repo));
			expect(second.code).toBe(0);
			// Each has its own index: staging in one shows nothing in the other, nor in the main checkout.
			writeFileSync(path.join(trees, "fix-login", "new.txt"), "n");
			git(path.join(trees, "fix-login"), "add", "new.txt");
			expect(git(path.join(trees, "fix-login"), "status", "--porcelain")).toBe("A  new.txt");
			expect(git(path.join(trees, "other"), "status", "--porcelain")).toBe("");
			expect(git(repo, "status", "--porcelain")).toBe("");
			expect(git(path.join(trees, "other"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/x");
		});

		test("takes a branch that exists, names the repository with --repo, and refuses what is wrong", async () => {
			git(repo, "branch", "old-work");
			expect(await wt(["resume", "--branch", "old-work", "--repo", repo], workspace)).toMatchObject({ code: 0 });
			expect(git(path.join(trees, "resume"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("old-work");
			expect(await wt(["resume", "--branch", "different"])).toMatchObject({ code: 1, err: expect.stringContaining("is already a worktree, on old-work, not different") });
			expect(await wt(["../escape"])).toMatchObject({ code: 2 });
			expect(await wt([])).toMatchObject({ code: 2 });
			expect(await wt(["nope"], scratch)).toMatchObject({ code: 1, err: expect.stringContaining("is not in a git repository") });
			mkdirSync(path.join(trees, "taken"), { recursive: true });
			expect(await wt(["taken"])).toMatchObject({ code: 1, err: expect.stringContaining("exists and is not a worktree") });
		});
	});

	test("sessions: lists the tmux sessions of this computer with whether each is attached", async () => {
		const bin = path.join(scratch, "tmux-bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(path.join(bin, "tmux"), `#!/bin/sh\necho "$*" >> "${scratch}/tmux-calls"\nprintf 'work\\t1\\t3\\nbuild\\t0\\t1\\n'\n`, { mode: 0o755 });
		const listed = await pim(["sessions"], { env: { PATH: bin } });
		expect(listed).toMatchObject({ code: 0, out: "work   attached  3 windows\nbuild  detached  1 window\n" });
		expect(execFileSync("cat", [`${scratch}/tmux-calls`], { encoding: "utf8" })).toContain("-L pimos list-sessions");
		writeFileSync(path.join(bin, "tmux"), `#!/bin/sh\necho "no server running on /tmp/tmux-0/pimos" >&2\nexit 1\n`, { mode: 0o755 });
		expect(await pim(["sessions"], { env: { PATH: bin } })).toMatchObject({ code: 0, out: "No sessions.\n" });
		expect(await pim(["sessions"], { env: { PATH: path.join(scratch, "nothing-here") } })).toMatchObject({ code: 1, err: expect.stringContaining("tmux is not installed") });
	});

	test("desktop reset: removes the desktop's configuration from the home's, and nothing else", async () => {
		const home = path.join(scratch, "reset-home");
		const config = path.join(home, ".config");
		for (const file of ["xfce4/helpers.rc", "labwc/rc.xml", "tmux/tmux.conf", "mise/config.toml"]) {
			mkdirSync(path.dirname(path.join(config, file)), { recursive: true });
			writeFileSync(path.join(config, file), "mine\n");
		}
		const reset = await pim(["desktop", "reset"], { env: { HOME: home } });
		expect(reset).toMatchObject({ code: 0, out: expect.stringContaining(`Removed ${path.join(config, "xfce4")} and ${path.join(config, "labwc")}.`) });
		expect(existsSync(path.join(config, "xfce4"))).toBe(false);
		expect(existsSync(path.join(config, "labwc"))).toBe(false);
		// What else the home has is left alone.
		expect(existsSync(path.join(config, "tmux/tmux.conf"))).toBe(true);
		expect(existsSync(path.join(config, "mise/config.toml"))).toBe(true);
		// Again, there is nothing to remove, which is not a failure. XDG_CONFIG_HOME is where the configuration is where it is set.
		expect(await pim(["desktop", "reset"], { env: { HOME: home } })).toMatchObject({ code: 0, out: expect.stringContaining("already at its defaults") });
		mkdirSync(path.join(scratch, "elsewhere", "labwc"), { recursive: true });
		expect(await pim(["desktop", "reset"], { env: { HOME: home, XDG_CONFIG_HOME: path.join(scratch, "elsewhere") } })).toMatchObject({ code: 0, out: expect.stringContaining(`Removed ${path.join(scratch, "elsewhere", "labwc")}.`) });
		expect(existsSync(path.join(scratch, "elsewhere", "labwc"))).toBe(false);
		// Only `reset`; and a home to find the configuration in.
		expect(await pim(["desktop"], { env: { HOME: home } })).toMatchObject({ code: 2, err: expect.stringContaining("pim desktop reset") });
		expect(await pim(["desktop", "wipe"], { env: { HOME: home } })).toMatchObject({ code: 2 });
		expect(await pim(["desktop", "reset"], { env: {} })).toMatchObject({ code: 1, err: expect.stringContaining("neither XDG_CONFIG_HOME nor HOME") });
	});

	test("--help, no command, an unknown one and a daemon that is not there", async () => {
		const help = await pim(["--help"]);
		expect(help.code).toBe(0);
		for (const word of ["pim send", "pim attach", "pim ask", "pim done", "pim open", "pim approve", "pim worktree", "pim sessions", "pim desktop reset"]) expect(help.out).toContain(word);
		expect(await pim([])).toMatchObject({ code: 2, out: expect.stringContaining("Usage:") });
		expect(await pim(["frobnicate"])).toMatchObject({ code: 2, err: expect.stringContaining('no command "frobnicate"') });
		expect(await pim(["send", "--wat", "x"])).toMatchObject({ code: 2 });
		let err = "";
		const code = await run(["send", "hi"], { env: { PIM_OS_SOCK: path.join(scratch, "nobody.sock") }, cwd: "/", stdout: () => {}, stderr: (text) => (err += text) });
		expect(code).toBe(1);
		expect(err).toContain("cannot reach the PimOS hook daemon");
	});

	test("runs as a program under Node's strip-only TypeScript, from its own file", async () => {
		const { sent, relay } = fakeRelay();
		const { socketPath } = await daemon(relay);
		const result = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
			const child = spawn(process.execPath, [computer("bin/pim-cli.ts"), "send", "from the real binary"], { env: { PATH: process.env.PATH, PIM_OS_SOCK: socketPath, PIM_CHAT_ID: "real" }, stdio: ["ignore", "pipe", "pipe"] });
			let stdout = "";
			child.stdout.on("data", (chunk) => (stdout += chunk));
			child.on("close", (code) => resolve({ code, stdout }));
		});
		expect(result.code).toBe(0);
		expect(sent).toEqual([{ action: "send", chatId: "real", message: "from the real binary" }]);
		expect(spawnSync(process.execPath, [computer("bin/pim-cli.ts"), "--help"], { encoding: "utf8" }).stdout).toContain("pim send");
	});
});

describe("the shell hook", () => {
	const hook = computer("pimos-shell-hook.sh");
	const hasSender = ["socat", "nc"].some((tool) => spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0);

	/** Runs an interactive bash (reading its commands from a pipe, which still shows prompts) with the hook loaded; returns what the daemon was sent and what the shell printed. */
	async function inBash(commands: string[], env: Record<string, string> = {}) {
		const { sent, relay } = fakeRelay();
		const { socketPath } = await daemon(relay);
		const result = spawnSync("bash", ["--norc", "--noprofile", "-i"], {
			input: [`. ${hook}`, ...commands, "exit"].join("\n") + "\n",
			encoding: "utf8",
			env: { PATH: process.env.PATH, HOME: scratch, PIM_OS_SOCK: socketPath, PS1: "", ...env },
			timeout: 30_000,
		});
		for (let i = 0; i < 40 && sent.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
		await new Promise((resolve) => setTimeout(resolve, 150));
		return { sent, stdout: result.stdout, stderr: result.stderr };
	}

	test.skipIf(!hasSender)("tells of a command that failed, with its status, where it ran and the text exactly as typed", async () => {
		const { sent, stdout } = await inBash(["cd /tmp", 'false "a \\"quoted\\" word" \'and\\back\'', 'echo "last=$PIM_LAST_EXIT"'], { TMUX_PANE: "%2", PIM_CHAT_ID: "chat-5" });
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			action: "event",
			kind: "pimos.cmd.done",
			payload: { command: 'false "a \\"quoted\\" word" \'and\\back\'', exitCode: 1, durationSec: 0, cwd: "/tmp", pane: "%2", chatId: "chat-5" },
		});
		// `pim ask` reads the status of the last command from the environment.
		expect(stdout).toContain("last=1");
	});

	test.skipIf(!hasSender)("says nothing of a quick command that worked, and tells of a slow one whatever its status", async () => {
		const quick = await inBash(["true", "echo hi"]);
		expect(quick.sent).toEqual([]);
		const slow = await inBash(["sleep 2"], { PIM_HOOK_MIN_SEC: "1" });
		expect(slow.sent).toHaveLength(1);
		expect(slow.sent[0]).toMatchObject({ kind: "pimos.cmd.done", payload: { command: "sleep 2", exitCode: 0, cwd: expect.any(String) } });
		expect((slow.sent[0] as unknown as { payload: { durationSec: number } }).payload.durationSec).toBeGreaterThanOrEqual(1);
		// Under the threshold it says nothing; PIM_HOOK_MIN_SEC=0 tells of every command.
		expect((await inBash(["sleep 1"], { PIM_HOOK_MIN_SEC: "30" })).sent).toEqual([]);
		expect((await inBash(["true"], { PIM_HOOK_MIN_SEC: "0" })).sent).toHaveLength(1);
	});

	test.skipIf(!hasSender)("does not wait for the daemon, print job numbers, or run twice when sourced twice", async () => {
		const hung = createServerThatNeverAnswers();
		const result = await new Promise<{ ms: number; stdout: string; stderr: string }>((resolve) => {
			const started = Date.now();
			const child = spawn("bash", ["--norc", "--noprofile", "-i"], { env: { PATH: process.env.PATH, HOME: scratch, PIM_OS_SOCK: hung.path, PS1: "" }, stdio: ["pipe", "pipe", "pipe"] });
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (chunk) => (stdout += chunk));
			child.stderr.on("data", (chunk) => (stderr += chunk));
			child.on("close", () => resolve({ ms: Date.now() - started, stdout, stderr }));
			child.stdin.end(`. ${hook}\n. ${hook}\nfalse\nfalse\nexit\n`);
		});
		await hung.close();
		expect(result.ms).toBeLessThan(5000);
		expect(result.stderr).not.toMatch(/\[\d+\]/);
		expect(hung.received.filter((line) => line.includes("pimos.cmd.done"))).toHaveLength(2);
	});

	test("is for interactive shells only: a script that sources it is not hooked", () => {
		const result = spawnSync("bash", ["--norc", "--noprofile", "-c", `. ${hook}; type __pimos_precmd 2>&1 | head -1`], { encoding: "utf8" });
		expect(result.stdout).toContain("not found");
	});

	test.skipIf(spawnSync("sh", ["-c", "command -v zsh"]).status !== 0 || !hasSender)("hooks zsh the same way", async () => {
		const { sent, relay } = fakeRelay();
		const { socketPath } = await daemon(relay);
		spawnSync("zsh", ["-f", "-i"], { input: `. ${hook}\nfalse\nexit\n`, encoding: "utf8", env: { PATH: process.env.PATH, HOME: scratch, PIM_OS_SOCK: socketPath }, timeout: 30_000 });
		for (let i = 0; i < 40 && sent.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
		expect(sent[0]).toMatchObject({ kind: "pimos.cmd.done", payload: { command: "false", exitCode: 1 } });
	});
});

/** A socket that takes what it is sent and never answers or closes, like a daemon that hung. */
function createServerThatNeverAnswers() {
	const sockets = new Set<net.Socket>();
	const received: string[] = [];
	const socketPath = path.join(scratch, `hung-${++counter}.sock`);
	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => received.push(...chunk.split("\n").filter(Boolean)));
		socket.on("error", () => {});
	});
	server.listen(socketPath);
	return {
		path: socketPath,
		received,
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	};
}
