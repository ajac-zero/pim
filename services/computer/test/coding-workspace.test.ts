import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { createServer } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { Link, type Machine } from "../pim-computer.ts";
import { workspaceCredentialHelper } from "../../../packages/coding/src/git-broker/workspace-credential.ts";
import { antigravity } from "../../../packages/coding/src/harness/antigravity.ts";
import { HarnessRunner } from "../../../packages/coding/src/harness/runner.ts";
import type { ArchiveFile } from "../../../packages/coding/src/vault/archive.ts";
import { restoreHarnessCredentials, syncHarnessCredentials, writeBackHarnessCredentials } from "../../../packages/coding/src/vault/inject.ts";
import type { CodingVault } from "../../../packages/coding/src/vault/vault.ts";
import { OutpostWorkspaceProvider, type OutpostTransport } from "../../../packages/coding/src/workspace/outpost.ts";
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

const collect = async (engine: CodingWorkspaceEngine, input: Parameters<CodingWorkspaceEngine["openExec"]>[0]) => {
	const events: CodingExecEvent[] = [];
	const handle = await engine.openExec(input, (e) => events.push(e));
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
		const run = await collect(engine, { sessionId: "thread-one", cmd: ["sh", "-c", "cat; echo out; echo err >&2; printf %s \"$HOME\""], stdin: "hi\n", timeoutMs: 10_000 });
		await run.done;
		expect(text(run.events, "stdout")).toContain("hi\nout");
		expect(text(run.events, "stdout")).toContain(path.join("thread-one", "home"));
		expect(text(run.events, "stderr")).toContain("err");
		expect(run.events.at(-1)).toEqual({ type: "exit", code: 0 });
		expect(run.events.filter((e) => e.type === "exit")).toHaveLength(1);
	});

	it("decodes stdout across pipe chunk boundaries without splitting a character", async () => {
		const engine = new CodingWorkspaceEngine({ baseDir: await base() });
		await engine.create("thread-one");
		const run = await collect(engine, { sessionId: "thread-one", cmd: ["node", "-e", "process.stdout.write('é'.repeat(50000))"], timeoutMs: 10_000 });
		await run.done;
		expect(text(run.events, "stdout")).toBe("é".repeat(50_000));
		expect(run.events.filter((e) => e.type === "stdout").every((e) => (e as { data: string }).data.length <= 32_768)).toBe(true);
	});

	it("kills the process group on abort and on timeout, each with one exit", async () => {
		const engine = new CodingWorkspaceEngine({ baseDir: await base() });
		await engine.create("thread-one");
		const aborted = await collect(engine, { sessionId: "thread-one", cmd: ["sh", "-c", "sleep 30 & wait"], timeoutMs: 60_000 });
		await new Promise((r) => setTimeout(r, 150));
		aborted.handle.abort();
		await aborted.done;
		expect(aborted.events.at(-1)).toMatchObject({ type: "exit", code: null });
		const timed = await collect(engine, { sessionId: "thread-one", cmd: ["sleep", "30"], timeoutMs: 200 });
		await timed.done;
		expect(timed.events.at(-1)).toMatchObject({ type: "exit", code: null, timedOut: true });
	});

	it("holds output while paused and releases it in order", async () => {
		const engine = new CodingWorkspaceEngine({ baseDir: await base() });
		await engine.create("thread-one");
		const run = await collect(engine, { sessionId: "thread-one", cmd: ["sh", "-c", "printf a; sleep 0.2; printf b"], timeoutMs: 10_000 });
		run.handle.setPaused(true);
		await new Promise((r) => setTimeout(r, 350));
		const held = run.events.filter((e) => e.type === "stdout").map((e) => (e as { data: string }).data).join("");
		if (held) run.handle.setPaused(false);
		await run.done;
		expect(text(run.events, "stdout")).toBe("ab");
	});

	it("the root itself stats and lists (the provider's get depends on it)", async () => {
		const engine = new CodingWorkspaceEngine({ baseDir: await base() });
		await engine.create("thread-one");
		expect(await engine.stat("thread-one", "")).toMatchObject({ type: "dir" });
		expect(await engine.stat("thread-one", "/workspace")).toMatchObject({ type: "dir" });
		expect(await engine.list("thread-one", "")).toEqual([]);
	});

	it("maps /workspace argv paths onto the session folder, as it maps cwd", async () => {
		const engine = new CodingWorkspaceEngine({ baseDir: await base() });
		await engine.create("thread-one");
		const made = await collect(engine, { sessionId: "thread-one", cmd: ["mkdir", "-p", "/workspace/repo/.git/pim-stage"], timeoutMs: 10_000 });
		await made.done;
		expect(made.events.at(-1)).toEqual({ type: "exit", code: 0 });
		expect(await engine.stat("thread-one", "repo/.git/pim-stage")).toMatchObject({ type: "dir" });
		const listed = await collect(engine, { sessionId: "thread-one", cmd: ["ls", "-a", "/workspace/repo"], timeoutMs: 10_000 });
		await listed.done;
		expect(text(listed.events, "stdout")).toContain(".git");
		const envRun = await collect(engine, {
			sessionId: "thread-one",
			cmd: ["sh", "-c", "printf %s \"$GIT_INDEX_FILE\""],
			env: { GIT_INDEX_FILE: "/workspace/repo/.git/fp.index" },
			timeoutMs: 10_000,
		});
		await envRun.done;
		expect(text(envRun.events, "stdout")).toContain(path.join("thread-one", "work", "repo", ".git", "fp.index"));
	});

	it("resolves Forge's credential-helper command to the session's real helper, quoted for a root with spaces and a quote, and Git clones through it", async () => {
		const execFileAsync = promisify(execFile);
		// A native-style base directory whose name needs shell quoting, as a home folder with a space and an apostrophe would.
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pim coding ws'quote-"));
		dirs.push(dir);
		// The spread inherits any GIT_CONFIG_* the developer's shell exported, including config injection
		// (GIT_CONFIG_KEY_n/GIT_CONFIG_PARAMETERS can set credential.helper from the environment), so each one is
		// deliberately overridden: no env-injected pairs, no parameters, no system file, global under the temp home.
		const hostEnv = { ...process.env, HOME: dir, XDG_CONFIG_HOME: path.join(dir, ".config"), GIT_CONFIG_GLOBAL: path.join(dir, ".gitconfig"), GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_CONFIG_PARAMETERS: "", GIT_TERMINAL_PROMPT: "0" };
		const hostGit = (cwd: string, ...args: string[]) => execFileAsync("git", args, { cwd, env: hostEnv });
		const source = path.join(dir, "source");
		await fs.mkdir(source);
		await hostGit(source, "init", "-q", "-b", "main");
		await hostGit(source, "config", "user.email", "test@example.test");
		await hostGit(source, "config", "user.name", "Test");
		await fs.writeFile(path.join(source, "a.txt"), "one");
		await hostGit(source, "add", ".");
		await hostGit(source, "commit", "-qm", "one");
		await hostGit(dir, "clone", "--quiet", "--bare", source, path.join(dir, "demo.git"));
		let token = "pimgit_initial.grant";
		let renewals = 0;
		const requests: string[] = [];
		const server = createServer((req, res) => {
			const requestUrl = new URL(req.url!, "http://broker.test");
			requests.push(requestUrl.pathname);
			const auth = req.headers.authorization;
			if (auth !== `Bearer ${token}` && auth !== `Basic ${Buffer.from("pim:" + token).toString("base64")}`) return void res.writeHead(401, { "www-authenticate": 'Basic realm="Pim git broker"' }).end();
			if (requestUrl.pathname === "/demo.git/credential") {
				token = `pimgit_renewed${++renewals}.grant`;
				return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token }));
			}
			if (requestUrl.pathname.includes("receive-pack")) return void res.writeHead(403).end();
			const backend = spawn("git", ["http-backend"], { env: { ...hostEnv, GIT_PROJECT_ROOT: dir, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: requestUrl.pathname, QUERY_STRING: requestUrl.search.slice(1), REQUEST_METHOD: req.method!, CONTENT_TYPE: req.headers["content-type"] ?? "" } });
			let buffered = Buffer.alloc(0);
			let headersSent = false;
			backend.stdout.on("data", (chunk: Buffer) => {
				if (headersSent) return void res.write(chunk);
				buffered = Buffer.concat([buffered, chunk]);
				const end = buffered.indexOf("\r\n\r\n");
				if (end < 0) return;
				const headers = Object.fromEntries(buffered.subarray(0, end).toString().split("\r\n").map((line) => {
					const at = line.indexOf(":");
					return [line.slice(0, at), line.slice(at + 1).trim()];
				}));
				res.writeHead(200, headers);
				headersSent = true;
				res.write(buffered.subarray(end + 4));
			});
			backend.on("close", () => res.end());
			req.pipe(backend.stdin);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/demo.git`;
			const engine = new CodingWorkspaceEngine({ baseDir: dir });
			await engine.create("thread-one");
			await engine.write("thread-one", ".config/pim/git/helper.mjs", 0, Buffer.from(workspaceCredentialHelper).toString("base64"), { truncate: true, mode: 0o700 });
			await engine.write("thread-one", ".config/pim/git/credential.json", 0, Buffer.from(JSON.stringify({ url, token })).toString("base64"), { truncate: true, mode: 0o600 });
			const env = { NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
			const run = async (cmd: string[], cwd: string) => {
				const done = await collect(engine, { sessionId: "thread-one", cmd, cwd, env, timeoutMs: 30_000 });
				await done.done;
				return done.events;
			};
			// The exact argv Forge's prepareCheckout issues for a `/workspace` workspace; the engine resolves the helper command it carries.
			expect((await run(["git", "config", "--global", `credential.${url}.helper`, "!node /workspace/.config/pim/git/helper.mjs"], "/workspace")).at(-1)).toEqual({ type: "exit", code: 0 });
			expect((await run(["git", "config", "--global", `credential.${url}.useHttpPath`, "true"], "/workspace")).at(-1)).toEqual({ type: "exit", code: 0 });
			const gitconfig = await fs.readFile(path.join(dir, "thread-one", "home", ".gitconfig"), "utf8");
			const hostHelper = path.join(dir, "thread-one", "work", ".config/pim/git/helper.mjs");
			// Read back through Git itself, as Git will when it invokes the helper: one shell-quoted host path, spaces and quote intact.
			const readBack = await run(["git", "config", "--global", "--get", `credential.${url}.helper`], "/workspace");
			expect(text(readBack, "stdout").trim()).toBe(`!node '${hostHelper.replaceAll("'", `'"'"'`)}'`);
			expect(gitconfig).not.toContain("!node /workspace");
			expect(gitconfig).not.toContain("pimgit_");
			const cloned = await run(["git", "clone", "--quiet", url, "/workspace/repo"], "/workspace");
			expect(cloned.at(-1), `${text(cloned, "stderr")}${text(cloned, "stdout")} renewals=${renewals} requests=${requests.join(",")}`).toEqual({ type: "exit", code: 0 });
			expect(text(cloned, "stderr")).not.toContain("pimgit_");
			expect(Buffer.from((await engine.read("thread-one", "repo/a.txt", 0, 16)).data, "base64").toString()).toBe("one");
			expect(renewals).toBeGreaterThanOrEqual(1);
			expect(requests.every((p) => p.startsWith("/demo.git"))).toBe(true);
			const credential = JSON.parse(Buffer.from((await engine.read("thread-one", ".config/pim/git/credential.json", 0, 4096)).data, "base64").toString());
			expect(credential).toEqual({ url, token });
			// The pull-request instruction's relative form resolves the same helper from the checkout root on this host.
			expect((await run(["node", "../.config/pim/git/helper.mjs", "store"], "/workspace/repo")).at(-1)).toEqual({ type: "exit", code: 0 });
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("a session nothing ran in freezes and safe-destroys; frozen exec spends the freeze, so nothing is deleted after it", async () => {
		const dir = await base();
		const engine = new CodingWorkspaceEngine({ baseDir: dir });
		await engine.create("thread-clean");
		await engine.write("thread-clean", "keep.txt", 0, Buffer.from("work").toString("base64"), { truncate: true });
		const frozen = await engine.quiesce("thread-clean");
		await expect(engine.write("thread-clean", "keep.txt", 0, "eA==", {})).rejects.toMatchObject({ code: "session_frozen" });
		await expect(engine.openExec({ sessionId: "thread-clean", cmd: ["true"], timeoutMs: 5_000 }, () => {})).rejects.toMatchObject({ code: "session_frozen" });
		const allowed = await collect(engine, { sessionId: "thread-clean", cmd: ["true"], timeoutMs: 5_000, quiesceToken: frozen.token });
		await allowed.done;
		expect(allowed.events.at(-1)).toEqual({ type: "exit", code: 0 });
		// The frozen command spent the freeze: the old token proves nothing any more, and the files stay.
		await expect(engine.destroy("thread-clean", { safe: true, token: frozen.token, instanceId: frozen.instanceId })).rejects.toMatchObject({ code: "session_not_frozen" });
		expect(await engine.read("thread-clean", "keep.txt", 0, 4)).toEqual({ data: Buffer.from("work").toString("base64") });
	});

	it("a session that ran commands is busy while they run, then unverifiable forever: retained, never deleted", async () => {
		const dir = await base();
		const engine = new CodingWorkspaceEngine({ baseDir: dir });
		await engine.create("thread-ran");
		await engine.write("thread-ran", "keep.txt", 0, Buffer.from("work").toString("base64"), { truncate: true });
		const running = await collect(engine, { sessionId: "thread-ran", cmd: ["sleep", "30"], timeoutMs: 60_000 });
		await expect(engine.quiesce("thread-ran")).rejects.toMatchObject({ code: "session_busy" });
		// Reconciling create during the command must not lose track of it.
		await engine.create("thread-ran");
		await expect(engine.quiesce("thread-ran")).rejects.toMatchObject({ code: "session_busy" });
		running.handle.abort();
		await running.done;
		await expect(engine.quiesce("thread-ran")).rejects.toMatchObject({ code: "quiesce_unverifiable" });
		await expect(engine.destroy("thread-ran", { safe: true, token: "any", instanceId: engine.instanceId })).rejects.toMatchObject({ code: "session_not_frozen" });
		expect(await engine.read("thread-ran", "keep.txt", 0, 4)).toEqual({ data: Buffer.from("work").toString("base64") });
	});

	it("a daemonized escapee and a TERM-ignoring command never make quiesce pass, and abort still kills the stubborn one", async () => {
		const dir = await base();
		const engine = new CodingWorkspaceEngine({ baseDir: dir });
		await engine.create("thread-one");
		await engine.write("thread-one", "keep.txt", 0, Buffer.from("work").toString("base64"), { truncate: true });
		const daemon = await collect(engine, { sessionId: "thread-one", cmd: ["sh", "-c", "setsid sleep 37 >/dev/null 2>&1 & echo $! > daemon.pid; echo started"], timeoutMs: 10_000 });
		await daemon.done;
		expect(daemon.events.at(-1)).toEqual({ type: "exit", code: 0 });
		await expect(engine.quiesce("thread-one")).rejects.toMatchObject({ code: "quiesce_unverifiable" });
		const pidText = await engine.read("thread-one", "daemon.pid", 0, 64).then((r) => Buffer.from(r.data, "base64").toString("utf8").trim()).catch(() => "");
		const stubborn = await collect(engine, { sessionId: "thread-one", cmd: ["sh", "-c", "trap \"\" TERM; echo ready; sleep 5"], timeoutMs: 60_000 });
		await new Promise((r) => setTimeout(r, 200));
		stubborn.handle.abort();
		await stubborn.done;
		expect(stubborn.events.at(-1)).toMatchObject({ type: "exit", code: null, signal: "SIGKILL" });
		expect(await engine.read("thread-one", "keep.txt", 0, 4)).toEqual({ data: Buffer.from("work").toString("base64") });
		if (/^\d+$/.test(pidText)) {
			try {
				process.kill(Number(pidText), "SIGKILL");
			} catch {}
		}
	});

	it("quiesce and a write serialize in call order, in both directions", async () => {
		const engine = new CodingWorkspaceEngine({ baseDir: await base() });
		await engine.create("thread-a");
		const written = engine.write("thread-a", "a.txt", 0, Buffer.from("one").toString("base64"), { truncate: true });
		const frozenA = engine.quiesce("thread-a");
		await written;
		const tokenA = await frozenA;
		expect(await engine.read("thread-a", "a.txt", 0, 3, tokenA.token)).toEqual({ data: Buffer.from("one").toString("base64") });
		await engine.destroy("thread-a", { safe: true, token: tokenA.token, instanceId: tokenA.instanceId });
		await engine.create("thread-b");
		const frozenB = engine.quiesce("thread-b");
		const late = engine.write("thread-b", "b.txt", 0, Buffer.from("two").toString("base64"), { truncate: true });
		await frozenB;
		await expect(late).rejects.toMatchObject({ code: "session_frozen" });
	});

	it("stdin in the open request is refused whole; frames carry it instead", async () => {
		const engine = new CodingWorkspaceEngine({ baseDir: await base() });
		await engine.create("thread-one");
		await expect(engine.openExec({ sessionId: "thread-one", cmd: ["cat"], stdin: "x".repeat(70_000), timeoutMs: 5_000 }, () => {})).rejects.toMatchObject({ code: "EINVAL" });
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

	it("a session active in the dead boot is uncertain in the new one: no freeze, no safe destroy, files retained", async () => {
		const dir = await base();
		const first = new CodingWorkspaceEngine({ baseDir: dir });
		await first.create("thread-one");
		await first.write("thread-one", "keep.txt", 0, Buffer.from("work").toString("base64"), { truncate: true });
		const running = await collect(first, { sessionId: "thread-one", cmd: ["sleep", "30"], timeoutMs: 60_000 });
		const second = new CodingWorkspaceEngine({ baseDir: dir });
		await expect(second.quiesce("thread-one")).rejects.toMatchObject({ code: "quiesce_unverifiable" });
		await expect(second.destroy("thread-one", { safe: true, token: "any", instanceId: first.instanceId })).rejects.toMatchObject({ code: "session_not_frozen" });
		running.handle.abort();
		await running.done;
		await expect(second.quiesce("thread-one")).rejects.toMatchObject({ code: "quiesce_unverifiable" });
		expect(await second.read("thread-one", "keep.txt", 0, 4)).toEqual({ data: Buffer.from("work").toString("base64") });
	});
});

describe("Link coding_ws frames", () => {
	/** Waits (bounded) for the actual reply/frame instead of sleeping a fixed guess: on a slow or loaded host the ack, not the clock, is the signal. */
	const waitForSent = async (sent: string[], check: () => boolean, what: string): Promise<void> => {
		const deadline = Date.now() + 10_000;
		while (!check()) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last frames: ${sent.slice(-3).join(" | ")}`);
			await new Promise((r) => setTimeout(r, 10));
		}
	};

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
		try {
			const call = (id: string, op: string, args: Record<string, unknown>) => link.receive(JSON.stringify({ type: "call", id, op, args }));
			const replies = () => sent.filter((s) => s.includes('"reply"')).map((s) => JSON.parse(s));
			const execFrames = () => sent.filter((s) => s.includes('"ws_exec"')).map((s) => JSON.parse(s));
			call("c1", "coding_ws_create", { sessionId: "thread-one" });
			await waitForSent(sent, () => replies().some((r) => r.id === "c1"), "c1 create reply");
			expect(replies().find((r) => r.id === "c1")).toMatchObject({ id: "c1", result: { sessionId: "thread-one" } });
			call("c2", "coding_ws_exec_open", { channel: 7, sessionId: "thread-one", cmd: ["cat"], timeoutMs: 10_000 });
			await waitForSent(sent, () => replies().some((r) => r.id === "c2"), "c2 exec-open ack");
			expect(replies().find((r) => r.id === "c2")).toMatchObject({ id: "c2", result: null });
			link.receive(JSON.stringify({ type: "ws_exec_in", channel: 7, data: "hello" }));
			link.receive(JSON.stringify({ type: "ws_exec_in", channel: 7, end: true }));
			await waitForSent(sent, () => execFrames().some((f) => f.event?.type === "exit"), "cat exit frame");
			expect(execFrames().filter((f) => f.event.type === "stdout").map((f) => f.event.data).join("")).toContain("hello");
			expect(execFrames().at(-1)?.event).toEqual({ type: "exit", code: 0 });
		} finally {
			link.close();
		}
	});

	it("drops an oversize stdin frame instead of writing it whole", async () => {
		const dir = await base();
		const engine = new CodingWorkspaceEngine({ baseDir: dir });
		const sent: string[] = [];
		const link = new Link(
			{ root: dir, codingWorkspaces: engine, exec: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false }) },
			(m) => sent.push(String(m)),
		);
		try {
			const call = (id: string, op: string, args: Record<string, unknown>) => link.receive(JSON.stringify({ type: "call", id, op, args }));
			const replies = () => sent.filter((s) => s.includes('"reply"')).map((s) => JSON.parse(s));
			const execFrames = () => sent.filter((s) => s.includes('"ws_exec"')).map((s) => JSON.parse(s));
			call("c1", "coding_ws_create", { sessionId: "thread-one" });
			await waitForSent(sent, () => replies().some((r) => r.id === "c1"), "c1 create reply");
			call("c2", "coding_ws_exec_open", { channel: 9, sessionId: "thread-one", cmd: ["cat"], timeoutMs: 10_000 });
			await waitForSent(sent, () => replies().some((r) => r.id === "c2"), "c2 exec-open ack");
			link.receive(JSON.stringify({ type: "ws_exec_in", channel: 9, data: "x".repeat(300_000) }));
			link.receive(JSON.stringify({ type: "ws_exec_in", channel: 9, data: "ok" }));
			link.receive(JSON.stringify({ type: "ws_exec_in", channel: 9, end: true }));
			await waitForSent(sent, () => execFrames().some((f) => f.event?.type === "exit"), "cat exit frame");
			const out = execFrames().filter((f) => f.event.type === "stdout").map((f) => f.event.data).join("");
			expect(out).toBe("ok");
		} finally {
			link.close();
		}
	});

	it("refuses coding calls on a machine with no coding engine, asking for an update", async () => {
		const dir = await base();
		const sent: string[] = [];
		const link = new Link({ root: dir, exec: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false }) }, (m) => sent.push(String(m)));
		try {
			link.receive(JSON.stringify({ type: "call", id: "c9", op: "coding_ws_create", args: { sessionId: "thread-one" } }));
			await waitForSent(sent, () => sent.join("\n").includes("ENOSYS"), "ENOSYS reply");
			expect(sent.join("\n")).toContain("Update pim-computer");
		} finally {
			link.close();
		}
	});
});

/** The engine behind the provider's transport, in-process: the same calls the Link answers, without the wire. */
const engineTransport = (engine: CodingWorkspaceEngine): OutpostTransport => ({
	call: async <T>(op: string, args: Record<string, unknown>): Promise<T> => {
		const result = (await (async (): Promise<unknown> => {
		const sessionId = String(args.sessionId ?? "");
		const rel = String(args.path ?? "");
		const token = typeof args.quiesceToken === "string" ? args.quiesceToken : undefined;
		const instanceId = typeof args.instanceId === "string" ? args.instanceId : undefined;
		switch (op) {
			case "coding_ws_create":
				return engine.create(sessionId);
			case "coding_ws_list_sessions":
				return engine.listSessions();
			case "coding_ws_stat":
				return engine.stat(sessionId, rel, token);
			case "coding_ws_list":
				return engine.list(sessionId, rel, token);
			case "coding_ws_read":
				return engine.read(sessionId, rel, Number(args.offset ?? 0), Number(args.length ?? 0), token);
			case "coding_ws_write":
				return engine.write(sessionId, rel, Number(args.offset ?? 0), String(args.data ?? ""), { truncate: args.truncate === true, ...(typeof args.mode === "number" ? { mode: args.mode } : {}), token });
			case "coding_ws_remove":
				return engine.remove(sessionId, rel, token);
			case "coding_ws_quiesce":
				return engine.quiesce(sessionId);
			case "coding_ws_unfreeze":
				return engine.unfreeze(sessionId, String(args.quiesceToken ?? ""), instanceId);
			case "coding_ws_destroy":
				return engine.destroy(sessionId, { force: args.force === true, safe: args.safe === true, token, instanceId });
			default:
				throw new CodingWorkspaceError("ENOSYS", "Update pim-computer");
			}
		})()) as T;
		return result;
	},
	openExec: (input, onEvent) => engine.openExec(input, onEvent),
});

const spec = (sessionId: string) => ({
	sessionId,
	image: "unused-by-an-outpost",
	repo: { url: "https://example.invalid/repo.git", ref: "HEAD", branch: "main" },
	limits: { cpu: 1, memMiB: 512, diskMiB: 512, pids: 64, wallClockMin: null },
	egress: { allow: [] },
	gitAuth: { mode: "none" as const },
});

describe("OutpostWorkspaceProvider over the real engine", () => {
	it("create, get (root stat), chunked files and exec all agree with the device side", async () => {
		const engine = new CodingWorkspaceEngine({ baseDir: await base() });
		const provider = new OutpostWorkspaceProvider({ transport: engineTransport(engine), id: "outpost:owner:pc1" });
		const ref = await provider.create(spec("thread-one"));
		const ws = await provider.get(ref);
		expect(ws).not.toBeNull();
		expect(await ws!.stat("/workspace")).toMatchObject({ type: "dir" });
		const data = new Uint8Array(300_000).map((_, i) => i % 251);
		await ws!.writeFile("notes/big.txt", data);
		expect(await ws!.readFile("notes/big.txt")).toEqual(data);
		const events: CodingExecEvent[] = [];
		for await (const event of ws!.exec(["sh", "-c", "cat notes/big.txt | wc -c"], { timeoutMs: 10_000 })) events.push(event);
		expect(events.filter((e) => e.type === "stdout").map((e) => (e as { data: string }).data).join("").trim()).toBe("300000");
		expect(events.at(-1)).toEqual({ type: "exit", code: 0 });
		// It ran commands, so a freeze cannot prove it still: retained, with its files.
		await expect(provider.quiesce(ref)).rejects.toMatchObject({ code: "quiesce_unverifiable" });
		expect(await ws!.readFile("notes/big.txt")).toEqual(data);
	});

	it("runs the credential-config reset with its empty argument through the provider and the real engine", async () => {
		const engine = new CodingWorkspaceEngine({ baseDir: await base() });
		const provider = new OutpostWorkspaceProvider({ transport: engineTransport(engine), id: "outpost:owner:pc1" });
		const ref = await provider.create(spec("thread-reset"));
		const ws = await provider.get(ref);
		const run = async (cmd: string[]) => {
			const events: CodingExecEvent[] = [];
			for await (const event of ws!.exec(cmd, { cwd: "/workspace", timeoutMs: 10_000 })) events.push(event);
			return events;
		};
		const out = (events: CodingExecEvent[]) => events.filter((e) => e.type === "stdout").map((e) => (e as { data: string }).data).join("");
		const url = "https://broker.example.test/api/coding/git/acme/app.git";
		// The exact commands the deployed refresh issues; the empty reset value is a real argv element the engine must admit.
		expect((await run(["git", "config", "--global", "--replace-all", `credential.${url}.helper`, ""])).at(-1)).toEqual({ type: "exit", code: 0 });
		expect((await run(["git", "config", "--global", "--add", `credential.${url}.helper`, "!node /workspace/.config/pim/git/helper.mjs"])).at(-1)).toEqual({ type: "exit", code: 0 });
		const values = out(await run(["git", "config", "--global", "--get-all", `credential.${url}.helper`])).replace(/\n$/, "").split("\n");
		// The reset landed, and the engine's own helper translation applied to the value after it (the real device boundary).
		expect(values).toHaveLength(2);
		expect(values[0]).toBe("");
		expect(values[1]).toContain("/thread-reset/work/.config/pim/git/helper.mjs");
		// And an empty argv0 is still refused.
		await expect(engine.openExec({ sessionId: "thread-reset", cmd: ["", "x"], timeoutMs: 1_000 }, () => {})).rejects.toMatchObject({ code: "EINVAL" });
	});

	it("a never-run session freezes, takes a checkpoint-style exec under the token, and is then retained (freeze spent)", async () => {
		const engine = new CodingWorkspaceEngine({ baseDir: await base() });
		const provider = new OutpostWorkspaceProvider({ transport: engineTransport(engine), id: "outpost:owner:pc1" });
		const ref = await provider.create(spec("thread-clean"));
		const ws = await provider.get(ref);
		await ws!.writeFile("keep.txt", new TextEncoder().encode("work"));
		const quiesce = await provider.quiesce(ref);
		const frozen = await provider.get(ref, { quiesceToken: quiesce.token });
		expect(frozen).not.toBeNull();
		const events: CodingExecEvent[] = [];
		for await (const event of frozen!.exec(["git", "status", "--porcelain"], { timeoutMs: 10_000 })) events.push(event);
		expect(events.at(-1)?.type).toBe("exit");
		await expect(provider.destroySafe(ref, quiesce)).rejects.toMatchObject({ code: "session_not_frozen" });
		expect((await provider.list({ sessionId: "thread-clean" })).length).toBe(1);
	});
});

// On a native Outpost the vault restores a login under the workspace root (`work/`) while the engine runs
// commands with `HOME` at the session's own `home/` (where prepareCheckout's `.gitconfig` lives). `agy`
// reads strictly under `$HOME/.gemini/antigravity-cli/` and has no config-directory variable, so its
// command line links that path at the restored directory first. These run the real engine and a real
// shell against a stand-in `agy`, through the provider Forge's threads use.
describe("Antigravity on a native Outpost (HOME apart from the workspace root)", () => {
	const enc = (text: string) => new TextEncoder().encode(text);
	const tokenOf = (access: string, expiry = "2026-12-11T00:00:00.000000000Z") =>
		JSON.stringify({ token: { access_token: access, token_type: "Bearer", refresh_token: "gr-1", expiry, expires_in: 3600 }, auth_method: "consumer" });
	const SETTINGS = '{"theme":"dark"}';
	const REFRESHED = tokenOf("refreshed-by-agy", "2026-12-11T01:00:00.000000000Z");
	const TOKEN_PATH = "/workspace/.gemini/antigravity-cli/antigravity-oauth-token";
	/** A stand-in `agy`: records what it found under `$HOME`, refreshes its token in place there as the real one does, and ends with a successful result. Its `usage` (the runner's quota reading around a turn) only reads the token through the link and answers with a usage payload, mutating nothing. */
	const FAKE_AGY = `#!/bin/sh
if [ "$1" = "usage" ]; then
  token=$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token") || exit 1
  case "$token" in *access_token*) ;; *) exit 1 ;; esac
  printf '%s\\n' '{"command":{"data":{"groups":[{"label":"Gemini Models","buckets":[{"window":"5h","remaining_fraction":0.82,"reset_time":"2026-12-12T15:00:00Z"},{"window":"weekly","remaining_fraction":0.45,"reset_time":"2026-12-15T00:00:00Z"}]}]}}}'
  exit 0
fi
cap="$HOME/../agy-capture.txt"
{
printf 'HOME=%s\\n' "$HOME"
printf 'LINK=%s\\n' "$(readlink "$HOME/.gemini/antigravity-cli")"
printf 'TOKEN=%s\\n' "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")"
printf 'SETTINGS=%s\\n' "$(cat "$HOME/.gemini/antigravity-cli/settings.json")"
} > "$cap"
printf '%s' '${REFRESHED}' > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
printf '{"event":"init","conversation_id":"agy-engine-conversation","init":{"model":"gemini-4-neon"}}\\n'
printf '{"event":"result","result":{"conversation_id":"agy-engine-conversation","status":"SUCCESS","response":"done","usage":{"input_tokens":10,"cache_read_tokens":0,"output_tokens":5,"total_tokens":15}}}\\n'
`;

	/** An in-memory vault holding one Antigravity login at version 1. */
	const memoryVault = (seed: { path: string; data: string }[]) => {
		const entry: { version: number; files: ArchiveFile[] } = { version: 1, files: seed.map((f) => ({ path: f.path, mode: 0o600, data: new Uint8Array(enc(f.data)) })) };
		const stub = {
			load: async () => ({ version: entry.version, files: entry.files, unreadable: false }),
			save: async (_user: string, _harness: string, files: readonly ArchiveFile[], expected: number) => {
				if (expected !== entry.version) return { ok: false as const, version: entry.version };
				entry.version += 1;
				entry.files = [...files];
				return { ok: true as const, version: entry.version };
			},
			status: async () => [{ harness: "antigravity" as const, connected: true, updatedAt: null, byteLength: 0, version: entry.version }],
		};
		return { vault: stub as unknown as CodingVault, entry };
	};

	/** The real engine behind the provider, a checkout for the runner's cwd, and the stand-in `agy` in `bin/`. */
	const setup = async (sessionId: string) => {
		const baseDir = await base();
		const engine = new CodingWorkspaceEngine({ baseDir });
		const provider = new OutpostWorkspaceProvider({ transport: engineTransport(engine), id: "outpost:owner:pc1" });
		const ref = await provider.create(spec(sessionId));
		const ws = await provider.get(ref);
		if (!ws) throw new Error("the provider lost the workspace it just made");
		const bin = path.join(baseDir, "bin");
		await fs.mkdir(bin, { recursive: true });
		await fs.writeFile(path.join(bin, "agy"), FAKE_AGY, { mode: 0o755 });
		const sessionDir = path.join(baseDir, sessionId);
		await fs.mkdir(path.join(sessionDir, "work", "repo"), { recursive: true });
		return { ref, ws, bin, sessionDir, homeDir: path.join(sessionDir, "home"), workDir: path.join(sessionDir, "work") };
	};

	/** The engine's children inherit this process's PATH; put the stand-in first for `fn` only. */
	const withFakeAgy = async (bin: string, fn: () => Promise<void>) => {
		const original = process.env.PATH;
		process.env.PATH = `${bin}:${original ?? ""}`;
		try {
			await fn();
		} finally {
			if (original === undefined) delete process.env.PATH;
			else process.env.PATH = original;
		}
	};

	it("restores into work/, links home/ at it for agy, keeps agy's refresh in the vault, and scrubs both", async () => {
		const { ref, ws, bin, sessionDir, homeDir, workDir } = await setup("agy-thread");
		const seeded = tokenOf("seeded");
		const { vault, entry } = memoryVault([
			{ path: "antigravity-cli/antigravity-oauth-token", data: seeded },
			{ path: "antigravity-cli/settings.json", data: SETTINGS },
		]);
		const owns = async (userId: string, sessionId: string) => userId === "ada" && sessionId === ref.sessionId;
		const target = { userId: "ada", ref, workspace: ws };
		// A failed earlier run left a real directory holding a stale login where the link must go.
		await fs.mkdir(path.join(homeDir, ".gemini/antigravity-cli"), { recursive: true });
		await fs.writeFile(path.join(homeDir, ".gemini/antigravity-cli/antigravity-oauth-token"), "stale");
		const gitconfig = '[credential "https://broker.example.test"]\n\thelper = !node /helper.mjs\n';
		await fs.writeFile(path.join(homeDir, ".gitconfig"), gitconfig);
		const restored = await restoreHarnessCredentials(vault, owns, target, "antigravity");
		expect(restored.connected).toBe(true);
		expect(await fs.readFile(path.join(workDir, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8")).toBe(seeded);
		expect(await fs.readFile(path.join(workDir, ".gemini/antigravity-cli/settings.json"), "utf8")).toBe(SETTINGS);
		await withFakeAgy(bin, async () => {
			const runner = new HarnessRunner({
				harness: antigravity,
				workspace: ws,
				auth: { mode: "subscription" },
				credentials: {
					restore: async () => restored,
					writeBack: async (r) => writeBackHarnessCredentials(vault, owns, r, target),
					sync: async (r) => syncHarnessCredentials(vault, owns, r, target),
				},
				lock: { acquire: async () => true, release: async () => {} },
				journal: { save: () => {}, clear: () => {} },
			});
			expect(await runner.prepare("op-1", { sessionId: "agy-turn-one", resume: false })).toEqual({ status: "ready" });
			const turn = { prompt: "Fix it", sessionId: "agy-turn-one", resume: false, maxBudgetUsd: null, model: null, instructions: "Be brief.", sessionBefore: { costUsd: 0, usage: null } };
			expect(await runner.run(turn, 60_000)).toMatchObject({ status: "done", sessionId: "agy-engine-conversation" });
		});
		// What agy saw: HOME stayed the session's home, its .gemini/antigravity-cli was a link at the restored
		// directory (the stale directory is gone), and the restored token and settings were there to read.
		const capture = await fs.readFile(path.join(sessionDir, "agy-capture.txt"), "utf8");
		expect(capture).toContain(`HOME=${homeDir}`);
		expect(capture).toContain(`TOKEN=${seeded}`);
		expect(capture).toContain(`SETTINGS=${SETTINGS}`);
		expect(capture).toContain(`LINK=${path.join(workDir, ".gemini/antigravity-cli")}`);
		expect(await fs.readFile(path.join(homeDir, ".gitconfig"), "utf8")).toBe(gitconfig);
		// The refresh agy wrote under HOME is the vault's now, and no copy of the login remains in either place.
		const kept = entry.files.find((f) => f.path === "antigravity-cli/antigravity-oauth-token")!;
		expect(new TextDecoder().decode(kept.data)).toBe(REFRESHED);
		await expect(ws.readFile(TOKEN_PATH)).rejects.toThrow();
		await expect(ws.readFile("/workspace/.gemini/antigravity-cli/settings.json")).rejects.toThrow();
		await expect(fs.readFile(path.join(homeDir, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8")).rejects.toThrow();
		await expect(fs.readFile(path.join(homeDir, ".gemini/antigravity-cli/settings.json"), "utf8")).rejects.toThrow();
	});

	it("sync saves the refresh agy wrote under HOME, and write-back then only scrubs", async () => {
		const { ref, ws, bin, sessionDir, homeDir } = await setup("agy-sync");
		const seeded = tokenOf("seeded");
		const { vault, entry } = memoryVault([
			{ path: "antigravity-cli/antigravity-oauth-token", data: seeded },
			{ path: "antigravity-cli/settings.json", data: SETTINGS },
		]);
		const owns = async (userId: string, sessionId: string) => userId === "ada" && sessionId === ref.sessionId;
		const target = { userId: "ada", ref, workspace: ws };
		const restored = await restoreHarnessCredentials(vault, owns, target, "antigravity");
		expect(restored.connected).toBe(true);
		const turn = { prompt: "Fix it", sessionId: "agy-turn-two", resume: false, maxBudgetUsd: null, model: null, instructions: "Be brief.", sessionBefore: { costUsd: 0, usage: null }, home: "/workspace" };
		await withFakeAgy(bin, async () => {
			const events: { type: string; data?: string; code?: number | null }[] = [];
			for await (const event of ws.exec(antigravity.buildCommand(turn), { cwd: "/workspace/repo", env: { HOME: "/workspace", ...antigravity.env }, timeoutMs: 10_000 })) events.push(event);
			expect(events.at(-1)).toEqual({ type: "exit", code: 0 });
			expect(events.filter((e) => e.type === "stdout").map((e) => e.data ?? "").join("")).toContain('"SUCCESS"');
		});
		// The refresh written under HOME is the restored file in work/: one file, two names.
		expect(new TextDecoder().decode(await ws.readFile(TOKEN_PATH))).toBe(REFRESHED);
		expect(await fs.readFile(path.join(sessionDir, "agy-capture.txt"), "utf8")).toContain(`HOME=${homeDir}`);
		const synced = await syncHarnessCredentials(vault, owns, restored, target);
		expect(synced.version).toBe(restored.version + 1);
		expect(new TextDecoder().decode(entry.files.find((f) => f.path === "antigravity-cli/antigravity-oauth-token")!.data)).toBe(REFRESHED);
		expect(await writeBackHarnessCredentials(vault, owns, synced, target)).toMatchObject({ outcome: "unchanged" });
		await expect(ws.readFile(TOKEN_PATH)).rejects.toThrow();
		await expect(fs.readFile(path.join(homeDir, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8")).rejects.toThrow();
		await expect(fs.readFile(path.join(homeDir, ".gemini/antigravity-cli/settings.json"), "utf8")).rejects.toThrow();
	});
});
