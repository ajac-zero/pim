import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Link, type Machine } from "../pim-computer.ts";
import { CodingWorkspaceEngine, CodingWorkspaceError, type CodingExecEvent } from "../coding-workspace.ts";

const dirs: string[] = [];
const base = async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pim-coding-ws-"));
	dirs.push(dir);
	return dir;
};
afterEach(async () => {
	await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

const collect = (engine: CodingWorkspaceEngine, input: Parameters<CodingWorkspaceEngine["openExec"]>[0]) => {
	const events: CodingExecEvent[] = [];
	const handle = engine.openExec(input, (e) => events.push(e));
	return { events, handle, done: new Promise<void>((resolve) => {
		const check = () => (events.some((e) => e.type === "exit") ? resolve() : setTimeout(check, 5));
		check();
	}) };
};
const text = (events: CodingExecEvent[], type: "stdout" | "stderr") => events.filter((e) => e.type === type).map((e) => (e as { data: string }).data).join("");

describe("CodingWorkspaceEngine", () => {
	it("writes and reads a file over 1 MiB in offset pages, with its mode", async () => {
		const engine = new CodingWorkspaceEngine({ baseDir: await base() });
		await engine.create("thread-one");
		const big = Buffer.alloc(1_500_000, 7);
		for (let offset = 0; offset < big.length; offset += 256 * 1024) {
			await engine.write("thread-one", "big.bin", offset, big.subarray(offset, Math.min(big.length, offset + 256 * 1024)).toString("base64"), { truncate: offset === 0, mode: 0o600 });
		}
		const stat = await engine.stat("thread-one", "big.bin");
		expect(stat).toMatchObject({ type: "file", size: big.length });
		expect(stat.mode & 0o777).toBe(0o600);
		const page = await engine.read("thread-one", "big.bin", 1_400_000, 256 * 1024);
		expect(Buffer.from(page.data, "base64")).toEqual(big.subarray(1_400_000));
		expect((await engine.listSessions()).map((s) => s.sessionId)).toEqual(["thread-one"]);
	});

	it("refuses a path that escapes through .. or a symlink without touching the outside", async () => {
		const dir = await base();
		const engine = new CodingWorkspaceEngine({ baseDir: dir });
		await engine.create("thread-one");
		const outside = path.join(dir, "outside.txt");
		await fs.writeFile(outside, "secret");
		await fs.symlink(outside, path.join(dir, "thread-one", "work", "link.txt"));
		await expect(engine.read("thread-one", "link.txt", 0, 10)).rejects.toMatchObject({ code: "EACCES" });
		await expect(engine.read("thread-one", "../outside.txt", 0, 10)).rejects.toMatchObject({ code: "EACCES" });
		await expect(engine.write("thread-one", "/etc/passwd", 0, "x", {})).rejects.toMatchObject({ code: "EACCES" });
	});

	it("streams stdout and stderr in order, feeds stdin, and puts HOME inside the session", async () => {
		const engine = new CodingWorkspaceEngine({ baseDir: await base() });
		await engine.create("thread-one");
		const run = collect(engine, { sessionId: "thread-one", cmd: ["sh", "-c", "cat; echo out; echo err >&2; printf %s \"$HOME\""], stdin: "hi\n", timeoutMs: 10_000 });
		await run.done;
		expect(text(run.events, "stdout")).toContain("hi\nout");
		expect(text(run.events, "stdout")).toContain(path.join("thread-one", "home"));
		expect(text(run.events, "stderr")).toContain("err");
		expect(run.events.at(-1)).toEqual({ type: "exit", code: 0 });
		expect(run.events.filter((e) => e.type === "exit")).toHaveLength(1);
	});

	it("kills the process group on abort and on timeout, each with one exit", async () => {
		const engine = new CodingWorkspaceEngine({ baseDir: await base() });
		await engine.create("thread-one");
		const aborted = collect(engine, { sessionId: "thread-one", cmd: ["sh", "-c", "sleep 30 & wait"], timeoutMs: 60_000 });
		await new Promise((r) => setTimeout(r, 150));
		aborted.handle.abort();
		await aborted.done;
		expect(aborted.events.at(-1)).toMatchObject({ type: "exit", code: null });
		const timed = collect(engine, { sessionId: "thread-one", cmd: ["sleep", "30"], timeoutMs: 200 });
		await timed.done;
		expect(timed.events.at(-1)).toMatchObject({ type: "exit", code: null, timedOut: true });
	});

	it("holds output while paused and releases it in order", async () => {
		const engine = new CodingWorkspaceEngine({ baseDir: await base() });
		await engine.create("thread-one");
		const run = collect(engine, { sessionId: "thread-one", cmd: ["sh", "-c", "printf a; sleep 0.2; printf b"], timeoutMs: 10_000 });
		run.handle.setPaused(true);
		await new Promise((r) => setTimeout(r, 350));
		const held = run.events.filter((e) => e.type === "stdout").map((e) => (e as { data: string }).data).join("");
		if (held) run.handle.setPaused(false);
		await run.done;
		expect(text(run.events, "stdout")).toBe("ab");
	});

	it("quiesce is busy while a command runs, frozen writes refuse, and only the matching safe destroy deletes", async () => {
		const dir = await base();
		const engine = new CodingWorkspaceEngine({ baseDir: dir });
		await engine.create("thread-one");
		await engine.write("thread-one", "keep.txt", 0, Buffer.from("work").toString("base64"), { truncate: true });
		const running = collect(engine, { sessionId: "thread-one", cmd: ["sleep", "30"], timeoutMs: 60_000 });
		await new Promise((r) => setTimeout(r, 150));
		await expect(engine.quiesce("thread-one")).rejects.toMatchObject({ code: "session_busy" });
		running.handle.abort();
		await running.done;
		const frozen = await engine.quiesce("thread-one");
		await expect(engine.write("thread-one", "keep.txt", 0, "eA==", {})).rejects.toMatchObject({ code: "session_frozen" });
		const denied = collect(engine, { sessionId: "thread-one", cmd: ["true"], timeoutMs: 5_000 });
		await denied.done;
		expect(denied.events.at(-1)).toMatchObject({ type: "exit", code: null, signal: "session_frozen" });
		const allowed = collect(engine, { sessionId: "thread-one", cmd: ["true"], timeoutMs: 5_000, quiesceToken: frozen.token });
		await allowed.done;
		expect(allowed.events.at(-1)).toEqual({ type: "exit", code: 0 });
		await expect(engine.destroy("thread-one", { safe: true, token: "wrong", instanceId: frozen.instanceId })).rejects.toMatchObject({ code: "session_freeze_mismatch" });
		expect(await engine.read("thread-one", "keep.txt", 0, 4, frozen.token)).toEqual({ data: Buffer.from("work").toString("base64") });
		await engine.destroy("thread-one", { safe: true, token: frozen.token, instanceId: frozen.instanceId });
		await expect(engine.stat("thread-one", "")).rejects.toBeInstanceOf(CodingWorkspaceError);
	});

	it("a freeze from a previous engine boot cannot destroy, and unfreezing it is the way back", async () => {
		const dir = await base();
		const first = new CodingWorkspaceEngine({ baseDir: dir });
		await first.create("thread-one");
		const frozen = await first.quiesce("thread-one");
		const second = new CodingWorkspaceEngine({ baseDir: dir });
		await expect(second.destroy("thread-one", { safe: true, token: frozen.token, instanceId: frozen.instanceId })).rejects.toMatchObject({ code: "session_instance_mismatch" });
		await expect(second.quiesce("thread-one")).rejects.toMatchObject({ code: "session_freeze_mismatch" });
		await second.unfreeze("thread-one", frozen.token, frozen.instanceId);
		const refrozen = await second.quiesce("thread-one");
		expect(refrozen.instanceId).toBe(second.instanceId);
		await second.destroy("thread-one", { safe: true, token: refrozen.token, instanceId: refrozen.instanceId });
	});
});

describe("Link coding_ws frames", () => {
	it("answers coding calls and streams exec output, stdin and abort over ws_exec frames", async () => {
		const dir = await base();
		const engine = new CodingWorkspaceEngine({ baseDir: dir });
		const sent: string[] = [];
		const machine: Machine = {
			root: dir,
			codingWorkspaces: engine,
			exec: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false }),
		};
		const link = new Link(machine, (m) => sent.push(String(m)));
		const call = (id: string, op: string, args: Record<string, unknown>) => link.receive(JSON.stringify({ type: "call", id, op, args }));
		const replies = () => sent.filter((s) => s.includes('"reply"')).map((s) => JSON.parse(s));
		const execFrames = () => sent.filter((s) => s.includes('"ws_exec"')).map((s) => JSON.parse(s));
		call("c1", "coding_ws_create", { sessionId: "thread-one" });
		await new Promise((r) => setTimeout(r, 50));
		expect(replies().at(-1)).toMatchObject({ id: "c1", result: { sessionId: "thread-one" } });
		call("c2", "coding_ws_exec_open", { channel: 7, sessionId: "thread-one", cmd: ["cat"], timeoutMs: 10_000 });
		await new Promise((r) => setTimeout(r, 50));
		expect(replies().at(-1)).toMatchObject({ id: "c2", result: null });
		link.receive(JSON.stringify({ type: "ws_exec_in", channel: 7, data: "hello" }));
		link.receive(JSON.stringify({ type: "ws_exec_in", channel: 7, end: true }));
		await new Promise((r) => setTimeout(r, 200));
		expect(execFrames().filter((f) => f.event.type === "stdout").map((f) => f.event.data).join("")).toContain("hello");
		expect(execFrames().at(-1)?.event).toEqual({ type: "exit", code: 0 });
		link.close();
	});

	it("refuses coding calls on a machine with no coding engine, asking for an update", async () => {
		const dir = await base();
		const sent: string[] = [];
		const link = new Link({ root: dir, exec: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false }) }, (m) => sent.push(String(m)));
		link.receive(JSON.stringify({ type: "call", id: "c9", op: "coding_ws_create", args: { sessionId: "thread-one" } }));
		await new Promise((r) => setTimeout(r, 50));
		expect(sent.join("\n")).toContain("ENOSYS");
		expect(sent.join("\n")).toContain("Update pim-computer");
	});
});
