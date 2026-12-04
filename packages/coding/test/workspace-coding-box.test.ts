import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CodingBoxWorkspaceProvider } from "../src/workspace/coding-box";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { createCodingTools, MemoryToolJournal } from "../src/tools/index";
import { runWorkspaceConformance } from "../src/workspace/conformance";
import { type ExecEvent, WorkspaceFileError, WorkspaceNotFoundError, WorkspacePathError, type WorkspaceSpec } from "../src/workspace/types";

// The provider against the real agentd (services/workspace-agentd), started in this process on a temporary sessions root: every command is a real process and every file a real file.

const TOKEN = "coding-box-test-token";
let dir: string;
let server: Server;
let url: string;

beforeAll(async () => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "coding-box-")));
	const agentd = pathToFileURL(join(import.meta.dirname, "../../../services/workspace-agentd/server.mjs")).href;
	const { createAgentd } = (await import(/* @vite-ignore */ agentd)) as { createAgentd(config: Record<string, unknown>): Promise<Server> };
	const sessions = join(dir, "workspaces");
	server = await createAgentd({ token: TOKEN, root: sessions, sessionsRoot: sessions });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
	await new Promise((resolve) => server.close(resolve));
	rmSync(dir, { recursive: true, force: true });
});

const provider = () => new CodingBoxWorkspaceProvider({ url, token: TOKEN });
const spec = (sessionId: string): WorkspaceSpec => ({ sessionId, image: "x", repo: { url: "", ref: "HEAD", branch: "" }, limits: { cpu: 1, memMiB: 256, diskMiB: 64, pids: 64, wallClockMin: null }, egress: { allow: [] }, gitAuth: { mode: "none" } });
async function run(workspace: { exec(cmd: string[], o: { timeoutMs: number }): AsyncIterable<ExecEvent> }, cmd: string[]) {
	let out = "";
	let exit: ExecEvent | undefined;
	for await (const event of workspace.exec(cmd, { timeoutMs: 10_000 })) {
		if (event.type === "exit") exit = event;
		else if (event.type === "stdout") out += event.data;
	}
	return { out, exit };
}

runWorkspaceConformance("coding-box", provider);

describe("CodingBoxWorkspaceProvider", () => {
	it("makes a session whose id is the thread's and whose root is its directory", async () => {
		const p = provider();
		const ref = await p.create(spec("thread-one"));
		expect(ref).toEqual({ id: "thread-one", providerId: "coding-box", sessionId: "thread-one" });
		const ws = (await p.get(ref))!;
		expect(ws.root).toBe(join(dir, "workspaces", "thread-one"));
		// The root is where commands run and what HOME is, and /workspace names it.
		expect((await run(ws, ["sh", "-c", "pwd; echo $HOME; echo $TMPDIR"])).out.split("\n")).toEqual([ws.root, ws.root, `${ws.root}/.tmp`, ""]);
		await ws.writeFile("/workspace/x.txt", new TextEncoder().encode("x"));
		expect((await run(ws, ["cat", `${ws.root}/x.txt`])).out).toBe("x");
		await p.destroy(ref);
		expect(await p.get(ref)).toBeNull();
	});

	it("gives a session id agentd would refuse a name of its own, and finds the session by the original id", async () => {
		const p = provider();
		const sessionId = "Login_Claude.Code/With Odd Characters";
		const ref = await p.create(spec(sessionId));
		expect(ref.sessionId).toBe(sessionId);
		expect(ref.id).toMatch(/^s[0-9a-f]{40}$/);
		expect((await p.list({ sessionId })).map((w) => w.ref.id)).toEqual([ref.id]);
		expect(await p.get(ref)).not.toBeNull();
		// A handle whose id isn't the session's own opens nothing.
		expect(await p.get({ ...ref, id: "another" })).toBeNull();
		await p.destroy(ref);
	});

	it("reports a command that cannot start as exit 127 and a path error as itself", async () => {
		const p = provider();
		const ref = await p.create(spec("errors-one"));
		const ws = (await p.get(ref))!;
		const missing = await run(ws, ["definitely-not-a-command"]);
		expect(missing.exit).toMatchObject({ type: "exit", code: 127 });
		await expect(async () => {
			for await (const _ of ws.exec(["pwd"], { cwd: "/etc", timeoutMs: 1000 })) void _;
		}).rejects.toBeInstanceOf(WorkspacePathError);
		await expect(async () => {
			for await (const _ of ws.exec(["pwd"], { cwd: "nowhere", timeoutMs: 1000 })) void _;
		}).rejects.toBeInstanceOf(WorkspaceFileError);
		await expect(ws.readFile("nowhere")).rejects.toBeInstanceOf(WorkspaceFileError);
		await p.destroy(ref);
	});

	it("refuses a link out of the session, and keeps the files of a session apart", async () => {
		const p = provider();
		const a = await p.create(spec("apart-a"));
		const b = await p.create(spec("apart-b"));
		const [wa, wb] = [(await p.get(a))!, (await p.get(b))!];
		await wb.writeFile("secret.txt", new TextEncoder().encode("b"));
		symlinkSync(wb.root!, join(wa.root!, "to-b"));
		await expect(wa.readFile("to-b/secret.txt")).rejects.toBeInstanceOf(WorkspacePathError);
		await expect(wa.readFile(`${wb.root}/secret.txt`)).rejects.toBeInstanceOf(WorkspacePathError);
		await expect(wa.readFile("secret.txt")).rejects.toBeInstanceOf(WorkspaceFileError);
		await p.destroy(a);
		await p.destroy(b);
	});

	it("kills the commands of a session that is destroyed, and the workspace is then gone", async () => {
		const p = provider();
		const ref = await p.create(spec("destroyed"));
		const ws = (await p.get(ref))!;
		const events: ExecEvent[] = [];
		const running = (async () => {
			for await (const event of ws.exec(["sleep", "60"], { timeoutMs: 120_000 })) events.push(event);
		})();
		await new Promise((resolve) => setTimeout(resolve, 300));
		await p.destroy(ref);
		await running;
		expect(events.at(-1)).toMatchObject({ type: "exit", code: null });
		await expect(ws.readFile("x")).rejects.toBeInstanceOf(WorkspaceNotFoundError);
	});

	it("runs the coding tools in the session's checkout, whatever the session's root is called", async () => {
		const p = provider();
		const ref = await p.create(spec("tools-one"));
		const ws = (await p.get(ref))!;
		const tools = createCodingTools({ workspace: async () => ws, journal: new MemoryToolJournal() });
		let calls = 0;
		const call = async (name: string, args: Record<string, unknown>) => {
			const api = { taskId: `task-${++calls}`, callId: "call", conversationId: "c", output: () => {}, diagnostic: () => {} };
			const result = await tools.find((tool) => tool.name === name)!.execute(args as never, api as unknown as ToolExecutionApi, { abortSignal: undefined, value: () => undefined } as unknown as Context);
			return { text: (result.output ?? []).map((part) => (part.type === "text" ? part.text : "")).join(""), isError: result.isError === true };
		};
		await call("write", { path: "src/a.txt", content: "from the tool\n" });
		expect(new TextDecoder().decode(await ws.readFile(`${ws.root}/repo/src/a.txt`))).toBe("from the tool\n");
		expect((await call("read", { path: "/workspace/repo/src/a.txt" })).text).toContain("from the tool");
		expect((await call("bash", { command: "pwd" })).text).toContain(`${ws.root}/repo`);
		// Ripgrep is not on every machine that runs this test.
		if ((process.env.PATH ?? "").split(":").some((dir) => existsSync(join(dir, "rg")))) expect((await call("grep", { pattern: "tool" })).text).toContain("src/a.txt:1:from the tool");
		expect((await call("read", { path: "/etc/passwd" })).isError).toBe(true);
		await p.destroy(ref);
	});

	it("says when its token is wrong, and when the box is not there", async () => {
		await expect(new CodingBoxWorkspaceProvider({ url, token: "wrong" }).create(spec("nope"))).rejects.toThrow(/refused the token/);
		await expect(new CodingBoxWorkspaceProvider({ url: "http://127.0.0.1:1", token: TOKEN }).create(spec("nope"))).rejects.toThrow(/fetch failed/);
	});
});
