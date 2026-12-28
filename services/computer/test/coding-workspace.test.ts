import { execFile, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { createServer } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { Link, type Machine } from "../pim-computer.ts";
import { workspaceCredentialHelper } from "../../../packages/coding/src/git-broker/workspace-credential.ts";
import { antigravity } from "../../../packages/coding/src/harness/antigravity.ts";
import { claudeCode } from "../../../packages/coding/src/harness/claude-code.ts";
import { codex } from "../../../packages/coding/src/harness/codex.ts";
import { muse } from "../../../packages/coding/src/harness/muse.ts";
import { HarnessRunner } from "../../../packages/coding/src/harness/runner.ts";
import { mistralVibe } from "../../../packages/coding/src/harness/vibe.ts";
import type { ArchiveFile } from "../../../packages/coding/src/vault/archive.ts";
import { restoreHarnessCredentials, syncHarnessCredentials, writeBackHarnessCredentials } from "../../../packages/coding/src/vault/inject.ts";
import type { CodingVault } from "../../../packages/coding/src/vault/vault.ts";
import { OutpostWorkspaceProvider, type OutpostTransport } from "../../../packages/coding/src/workspace/outpost.ts";
import {
	buildLinuxCodingChildEnv,
	CodingWorkspaceEngine,
	CodingWorkspaceError,
	defaultCodingProjectsDir,
	validateCodingProjectsRoot,
	type CodingExecEvent,
} from "../coding-workspace.ts";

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
		const created = await engine.create("thread-one");
		const outside = path.join(dir, "outside.txt");
		await fs.writeFile(outside, "secret");
		await fs.symlink(outside, path.join(dir, "thread-one", "auth", "link.txt"));
		await fs.symlink(outside, path.join(created.sourcePath!, "escape.txt"));
		await expect(engine.read("thread-one", "link.txt", 0, 10)).rejects.toMatchObject({ code: "EACCES" });
		await expect(engine.read("thread-one", "repo/escape.txt", 0, 10)).rejects.toMatchObject({ code: "EACCES" });
		await expect(engine.read("thread-one", "../outside.txt", 0, 10)).rejects.toMatchObject({ code: "EACCES" });
		await expect(engine.write("thread-one", "/etc/passwd", 0, "x", {})).rejects.toMatchObject({ code: "EACCES" });
	});

	it("streams stdout and stderr in order, feeds stdin, and retains the user's real HOME and PATH", async () => {
		const fakeHome = await base();
		const engine = new CodingWorkspaceEngine({ baseDir: await base(), homeDir: fakeHome });
		await engine.create("thread-one");
		const run = await collect(engine, { sessionId: "thread-one", cmd: ["sh", "-c", 'cat; echo out; echo err >&2; printf "HOME=%s\\nPATH=%s\\n" "$HOME" "$PATH"'], stdin: "hi\n", timeoutMs: 10_000 });
		await run.done;
		expect(text(run.events, "stdout")).toContain("hi\nout");
		expect(text(run.events, "stdout")).toContain(`HOME=${fakeHome}`);
		expect(text(run.events, "stdout")).toContain(`PATH=${process.env.PATH ?? ""}`);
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
		expect(await engine.stat("thread-one", "/workspace/repo")).toMatchObject({ type: "dir", name: "repo" });
		expect((await engine.list("thread-one", "")).map((e) => e.name)).toEqual(["repo"]);
	});

	it("maps /workspace/repo to the visible project folder and /workspace to auth state, as it maps cwd", async () => {
		const engine = new CodingWorkspaceEngine({ baseDir: await base() });
		const created = await engine.create("thread-one");
		const made = await collect(engine, { sessionId: "thread-one", cmd: ["mkdir", "-p", "/workspace/repo/.git/pim-stage"], timeoutMs: 10_000 });
		await made.done;
		expect(made.events.at(-1)).toEqual({ type: "exit", code: 0 });
		expect(await engine.stat("thread-one", "repo/.git/pim-stage")).toMatchObject({ type: "dir" });
		const listed = await collect(engine, { sessionId: "thread-one", cmd: ["ls", "-a", "/workspace/repo"], timeoutMs: 10_000 });
		await listed.done;
		expect(text(listed.events, "stdout")).toContain(".git");
		const envRun = await collect(engine, {
			sessionId: "thread-one",
			cmd: ["sh", "-c", 'printf %s "$GIT_INDEX_FILE"'],
			env: { GIT_INDEX_FILE: "/workspace/repo/.git/fp.index" },
			timeoutMs: 10_000,
		});
		await envRun.done;
		expect(text(envRun.events, "stdout")).toBe(path.join(created.sourcePath!, ".git", "fp.index"));
	});

	it("resolves Forge's credential-helper command into the session overlay without mutating user ~/.gitconfig, quoted for spaces and quotes, and Git clones through it", async () => {
		const execFileAsync = promisify(execFile);
		// A native-style base directory whose name needs shell quoting, as a home folder with a space and an apostrophe would.
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pim coding ws'quote-"));
		dirs.push(dir);
		const realHome = path.join(dir, "real-home");
		await fs.mkdir(realHome, { recursive: true });
		const userGitConfigContent = "[user]\n\tname = Ada Real\n\temail = ada@real.example\n";
		await fs.writeFile(path.join(realHome, ".gitconfig"), userGitConfigContent);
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
			const stateDir = path.join(dir, "state");
			const projectsRoot = path.join(dir, "projects");
			const engine = new CodingWorkspaceEngine({ stateDir, projectsRoot, homeDir: realHome });
			await engine.create("thread-one");
			await engine.write("thread-one", ".config/pim/git/helper.mjs", 0, Buffer.from(workspaceCredentialHelper).toString("base64"), { truncate: true, mode: 0o700 });
			await engine.write("thread-one", ".config/pim/git/credential.json", 0, Buffer.from(JSON.stringify({ url, token })).toString("base64"), { truncate: true, mode: 0o600 });
			const env = { NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
			const run = async (cmd: string[], cwd: string) => {
				const done = await collect(engine, { sessionId: "thread-one", cmd, cwd, env, timeoutMs: 30_000 });
				await done.done;
				return done.events;
			};
			// Forge's prepareCheckout issues `--global` credential writes; v2 redirects them to the session's overlay gitconfig, never touching user ~/.gitconfig.
			expect((await run(["git", "config", "--global", `credential.${url}.helper`, "!node /workspace/.config/pim/git/helper.mjs"], "/workspace")).at(-1)).toEqual({ type: "exit", code: 0 });
			expect((await run(["git", "config", "--global", `credential.${url}.useHttpPath`, "true"], "/workspace")).at(-1)).toEqual({ type: "exit", code: 0 });
			expect(await fs.readFile(path.join(realHome, ".gitconfig"), "utf8")).toBe(userGitConfigContent);
			const overlayConfig = await fs.readFile(path.join(stateDir, "thread-one", "gitconfig"), "utf8");
			const hostHelper = path.join(await fs.realpath(stateDir), "thread-one", "auth", ".config/pim/git/helper.mjs");
			// Read back through Git itself: user identity from real ~/.gitconfig AND broker helper from the session overlay both apply.
			const readUser = await run(["git", "config", "--get", "user.name"], "/workspace");
			expect(text(readUser, "stdout").trim()).toBe("Ada Real");
			const readBack = await run(["git", "config", "--get", `credential.${url}.helper`], "/workspace");
			expect(text(readBack, "stdout").trim()).toBe(`!node '${hostHelper.replaceAll("'", `'"'"'`)}'`);
			expect(overlayConfig).not.toContain("!node /workspace");
			expect(overlayConfig).not.toContain("pimgit_");
			const cloned = await run(["git", "clone", "--quiet", url, "/workspace/repo"], "/workspace");
			expect(cloned.at(-1), `${text(cloned, "stderr")}${text(cloned, "stdout")} renewals=${renewals} requests=${requests.join(",")}`).toEqual({ type: "exit", code: 0 });
			expect(text(cloned, "stderr")).not.toContain("pimgit_");
			expect(Buffer.from((await engine.read("thread-one", "repo/a.txt", 0, 16)).data, "base64").toString()).toBe("one");
			expect(renewals).toBeGreaterThanOrEqual(1);
			expect(requests.every((p) => p.startsWith("/demo.git"))).toBe(true);
			const credential = JSON.parse(Buffer.from((await engine.read("thread-one", ".config/pim/git/credential.json", 0, 4096)).data, "base64").toString());
			expect(credential).toEqual({ url, token });
			// $PIM_GIT_HELPER resolves the exact session helper from inside the separated project checkout root.
			expect((await run(["sh", "-c", 'node "$PIM_GIT_HELPER" store'], "/workspace/repo")).at(-1)).toEqual({ type: "exit", code: 0 });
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
				return engine.create(sessionId, {
					...(args.repo && typeof args.repo === "object" ? { repo: args.repo as { url?: string; ref?: string; branch?: string } } : {}),
					...(args.ephemeral === true ? { ephemeral: true } : {}),
				});
			case "coding_ws_config_get":
				return engine.getConfig();
			case "coding_ws_config_set":
				return engine.setProjectsRoot(String(args.projectsRoot ?? ""));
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

	it("runs the credential-config reset with its empty argument through the provider and the real engine without modifying user ~/.gitconfig", async () => {
		const fakeHome = await base();
		await fs.writeFile(path.join(fakeHome, ".gitconfig"), "[user]\n\tname = Ada\n");
		const engine = new CodingWorkspaceEngine({ baseDir: await base(), homeDir: fakeHome });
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
		// Effective config (real ~/.gitconfig + session include.path overlay) exposes both values, while ~/.gitconfig itself is untouched.
		const values = out(await run(["git", "config", "--get-all", `credential.${url}.helper`])).replace(/\n$/, "").split("\n");
		expect(values).toHaveLength(2);
		expect(values[0]).toBe("");
		expect(values[1]).toContain("/thread-reset/auth/.config/pim/git/helper.mjs");
		expect(await fs.readFile(path.join(fakeHome, ".gitconfig"), "utf8")).toBe("[user]\n\tname = Ada\n");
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

// Antigravity (`agy`) reads strictly under `$HOME/.gemini/antigravity-cli/` and has no vendor config-dir env var.
// On a v2 personal Outpost, `antigravity` uses the narrow `requiresIsolatedHome` exception so `HOME` is mapped to
// the session's Pim-owned `auth/` directory and the user's real `~/.gemini/antigravity-cli/` is never modified or deleted.
describe("Antigravity narrow isolated-HOME exception on a personal Outpost", () => {
	const enc = (text: string) => new TextEncoder().encode(text);
	const tokenOf = (access: string, expiry = "2026-12-11T00:00:00.000000000Z") =>
		JSON.stringify({ token: { access_token: access, token_type: "Bearer", refresh_token: "gr-1", expiry, expires_in: 3600 }, auth_method: "consumer" });
	const SETTINGS = '{"theme":"dark"}';
	const REFRESHED = tokenOf("refreshed-by-agy", "2026-12-11T01:00:00.000000000Z");
	const TOKEN_PATH = "/workspace/.gemini/antigravity-cli/antigravity-oauth-token";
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
printf 'GIT_USER=%s\\n' "$(git config --get user.name 2>/dev/null || true)"
printf 'TOKEN=%s\\n' "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")"
printf 'SETTINGS=%s\\n' "$(cat "$HOME/.gemini/antigravity-cli/settings.json")"
} > "$cap"
printf '%s' '${REFRESHED}' > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
printf '{"event":"init","conversation_id":"agy-engine-conversation","init":{"model":"gemini-4-neon"}}\\n'
printf '{"event":"result","result":{"conversation_id":"agy-engine-conversation","status":"SUCCESS","response":"done","usage":{"input_tokens":10,"cache_read_tokens":0,"output_tokens":5,"total_tokens":15}}}\\n'
`;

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

	const setup = async (sessionId: string) => {
		const root = await base();
		const realHome = path.join(root, "real-home");
		const stateDir = path.join(root, "state");
		const projectsRoot = path.join(root, "projects");
		await fs.mkdir(path.join(realHome, ".gemini", "antigravity-cli"), { recursive: true });
		await fs.writeFile(path.join(realHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "PERSONAL_USER_AGY_TOKEN");
		await fs.writeFile(path.join(realHome, ".gitconfig"), "[user]\n\tname = Ada Personal\n");
		const engine = new CodingWorkspaceEngine({ stateDir, projectsRoot, homeDir: realHome });
		const provider = new OutpostWorkspaceProvider({ transport: engineTransport(engine), id: "outpost:owner:pc1" });
		const ref = await provider.create(spec(sessionId));
		const ws = await provider.get(ref);
		if (!ws) throw new Error("the provider lost the workspace it just made");
		const bin = path.join(root, "bin");
		await fs.mkdir(bin, { recursive: true });
		await fs.writeFile(path.join(bin, "agy"), FAKE_AGY, { mode: 0o755 });
		const sessionDir = path.join(await fs.realpath(stateDir), sessionId);
		return { ref, ws, bin, realHome, sessionDir, authDir: path.join(sessionDir, "auth") };
	};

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

	it("uses isolated Pim authDir as HOME for agy, preserves real user ~/.gemini/antigravity-cli and git user, keeps agy's refresh in vault, and scrubs authDir", async () => {
		const { ref, ws, bin, realHome, sessionDir, authDir } = await setup("agy-thread");
		const seeded = tokenOf("seeded");
		const { vault, entry } = memoryVault([
			{ path: "antigravity-cli/antigravity-oauth-token", data: seeded },
			{ path: "antigravity-cli/settings.json", data: SETTINGS },
		]);
		const owns = async (userId: string, sessionId: string) => userId === "ada" && sessionId === ref.sessionId;
		const target = { userId: "ada", ref, workspace: ws };
		const restored = await restoreHarnessCredentials(vault, owns, target, "antigravity");
		expect(restored.connected).toBe(true);
		expect(await fs.readFile(path.join(authDir, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8")).toBe(seeded);
		expect(await fs.readFile(path.join(authDir, ".gemini/antigravity-cli/settings.json"), "utf8")).toBe(SETTINGS);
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
		const capture = await fs.readFile(path.join(sessionDir, "agy-capture.txt"), "utf8");
		expect(capture).toContain(`HOME=${authDir}`);
		expect(capture).toContain("GIT_USER=Ada Personal");
		expect(capture).toContain(`TOKEN=${seeded}`);
		expect(capture).toContain(`SETTINGS=${SETTINGS}`);
		// Personal ~/.gemini/antigravity-cli was NEVER overwritten, symlinked, or deleted.
		expect(await fs.readFile(path.join(realHome, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8")).toBe("PERSONAL_USER_AGY_TOKEN");
		const kept = entry.files.find((f) => f.path === "antigravity-cli/antigravity-oauth-token")!;
		expect(new TextDecoder().decode(kept.data)).toBe(REFRESHED);
		await expect(ws.readFile(TOKEN_PATH)).rejects.toThrow();
		await expect(ws.readFile("/workspace/.gemini/antigravity-cli/settings.json")).rejects.toThrow();
	});

	it("sync saves the refresh agy wrote under isolated authDir, and write-back then only scrubs", async () => {
		const { ref, ws, bin, realHome, sessionDir, authDir } = await setup("agy-sync");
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
			for await (const event of ws.exec(antigravity.buildCommand(turn), { cwd: "/workspace/repo", env: { HOME: "/workspace", PIM_HARNESS_ISOLATED_HOME: "1", ...antigravity.env }, timeoutMs: 10_000 })) events.push(event);
			expect(events.at(-1)).toEqual({ type: "exit", code: 0 });
			expect(events.filter((e) => e.type === "stdout").map((e) => e.data ?? "").join("")).toContain('"SUCCESS"');
		});
		expect(new TextDecoder().decode(await ws.readFile(TOKEN_PATH))).toBe(REFRESHED);
		expect(await fs.readFile(path.join(sessionDir, "agy-capture.txt"), "utf8")).toContain(`HOME=${authDir}`);
		expect(await fs.readFile(path.join(realHome, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8")).toBe("PERSONAL_USER_AGY_TOKEN");
		const synced = await syncHarnessCredentials(vault, owns, restored, target);
		expect(synced.version).toBe(restored.version + 1);
		expect(new TextDecoder().decode(entry.files.find((f) => f.path === "antigravity-cli/antigravity-oauth-token")!.data)).toBe(REFRESHED);
		expect(await writeBackHarnessCredentials(vault, owns, synced, target)).toMatchObject({ outcome: "unchanged" });
		await expect(ws.readFile(TOKEN_PATH)).rejects.toThrow();
	});
});

describe("Personal Outpost workspaces: real HOME, harness isolation, custom roots, legacy v1, and fail-closed safety", () => {
	it("defaults personal projects root to ~/Developer/Pim and rejects unsafe project roots", async () => {
		const root = await base();
		const fakeHome = path.join(root, "home");
		const stateDir = path.join(fakeHome, ".pim", "coding-workspaces");
		await fs.mkdir(fakeHome, { recursive: true });
		expect(defaultCodingProjectsDir(fakeHome)).toBe(path.join(fakeHome, "Developer", "Pim"));

		// Valid visible subfolder
		const okDir = path.join(fakeHome, "Developer", "Pim");
		expect(await validateCodingProjectsRoot("~/Developer/Pim", { homeDir: fakeHome, stateDir })).toBe(path.join(await fs.realpath(fakeHome), "Developer", "Pim"));

		// Unsafe roots refused
		await expect(validateCodingProjectsRoot("/", { homeDir: fakeHome, stateDir })).rejects.toMatchObject({ code: "EINVAL" });
		await expect(validateCodingProjectsRoot(fakeHome, { homeDir: fakeHome, stateDir })).rejects.toMatchObject({ code: "EINVAL" });
		await expect(validateCodingProjectsRoot("~", { homeDir: fakeHome, stateDir })).rejects.toMatchObject({ code: "EINVAL" });
		await expect(validateCodingProjectsRoot("/etc", { homeDir: fakeHome, stateDir })).rejects.toMatchObject({ code: "EINVAL" });
		await expect(validateCodingProjectsRoot(path.join(fakeHome, ".ssh"), { homeDir: fakeHome, stateDir })).rejects.toMatchObject({ code: "EINVAL" });
		await expect(validateCodingProjectsRoot(path.join(fakeHome, ".pim"), { homeDir: fakeHome, stateDir })).rejects.toMatchObject({ code: "EINVAL" });
		await expect(validateCodingProjectsRoot(stateDir, { homeDir: fakeHome, stateDir })).rejects.toMatchObject({ code: "EINVAL" });
		await expect(validateCodingProjectsRoot("relative/path", { homeDir: fakeHome, stateDir })).rejects.toMatchObject({ code: "EINVAL" });

		// Existing Git repository (and subdirectory inside it) refused
		const existingRepo = path.join(fakeHome, "existing-repo");
		await fs.mkdir(path.join(existingRepo, ".git"), { recursive: true });
		await expect(validateCodingProjectsRoot(existingRepo, { homeDir: fakeHome, stateDir })).rejects.toMatchObject({ code: "EINVAL" });
		await expect(validateCodingProjectsRoot(path.join(existingRepo, "subdir"), { homeDir: fakeHome, stateDir })).rejects.toMatchObject({ code: "EINVAL" });

		// Symlink placed at configured root refused
		const symRoot = path.join(fakeHome, "Developer", "SymPim");
		await fs.mkdir(path.dirname(symRoot), { recursive: true });
		await fs.symlink(okDir, symRoot);
		await expect(validateCodingProjectsRoot(symRoot, { homeDir: fakeHome, stateDir })).rejects.toMatchObject({ code: "EINVAL" });
	});

	it("keeps real HOME and user personal CLI configs untouched for claude-code, codex, mistral-vibe, and muse while isolating Pim auth in authDir", async () => {
		const root = await base();
		const realHome = path.join(root, "real-home");
		const stateDir = path.join(root, "state");
		const projectsRoot = path.join(root, "projects");
		const bin = path.join(root, "bin");
		await fs.mkdir(bin, { recursive: true });
		// Seed personal user CLI configs that must NEVER be overwritten or read as Pim's vault login.
		await fs.mkdir(path.join(realHome, ".claude"), { recursive: true });
		await fs.writeFile(path.join(realHome, ".claude", ".credentials.json"), '{"personal":"claude"}');
		await fs.mkdir(path.join(realHome, ".codex"), { recursive: true });
		await fs.writeFile(path.join(realHome, ".codex", "auth.json"), '{"personal":"codex"}');
		await fs.mkdir(path.join(realHome, ".vibe"), { recursive: true });
		await fs.writeFile(path.join(realHome, ".vibe", "oidc_tokens.json"), '{"personal":"vibe"}');
		await fs.mkdir(path.join(realHome, ".config", "muse"), { recursive: true });
		await fs.writeFile(path.join(realHome, ".config", "muse", "auth.json"), '{"personal":"muse"}');
		await fs.writeFile(path.join(realHome, ".gitconfig"), "[user]\n\tname = Personal User\n\temail = personal@example.test\n");

		const captureScript = (name: string, envVar: string, resultLine: string) => `#!/bin/sh
printf 'HOME=%s\\nVAR=%s\\nGIT=%s\\n' "$HOME" "\${${envVar}:-}" "$(git config --get user.email 2>/dev/null || true)" > "${root}/${name}.txt"
printf '%s\\n' '${resultLine}'
`;
		await fs.writeFile(path.join(bin, "claude"), captureScript("claude", "CLAUDE_CONFIG_DIR", '{"type":"result","subtype":"success","session_id":"s1","total_cost_usd":0,"result":"ok"}'), { mode: 0o755 });
		await fs.writeFile(path.join(bin, "codex"), captureScript("codex", "CODEX_HOME", '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'), { mode: 0o755 });
		await fs.writeFile(path.join(bin, "vibe"), captureScript("vibe", "VIBE_HOME", '{"role":"assistant","content":"ok"}'), { mode: 0o755 });
		await fs.writeFile(path.join(bin, "muse"), captureScript("muse", "XDG_CONFIG_HOME", '{"payload_type":"run.terminal.completed","payload":{"reason":"ok"}}'), { mode: 0o755 });

		const engine = new CodingWorkspaceEngine({ stateDir, projectsRoot, homeDir: realHome });
		const provider = new OutpostWorkspaceProvider({ transport: engineTransport(engine), id: "outpost:ada:pc1" });
		const ref = await provider.create(spec("harness-audit"));
		const ws = (await provider.get(ref))!;
		const authDir = path.join(await fs.realpath(stateDir), "harness-audit", "auth");

		const originalPath = process.env.PATH;
		process.env.PATH = `${bin}:${originalPath ?? ""}`;
		try {
			const cases = [
				{ harness: claudeCode, file: "claude.txt", expectedVar: path.join(authDir, ".claude") },
				{ harness: codex, file: "codex.txt", expectedVar: path.join(authDir, ".codex") },
				{ harness: mistralVibe, file: "vibe.txt", expectedVar: path.join(authDir, ".vibe") },
				{ harness: muse, file: "muse.txt", expectedVar: path.join(authDir, ".config") },
			] as const;
			for (const c of cases) {
				const runner = new HarnessRunner({
					harness: c.harness,
					workspace: ws,
					auth: { mode: "env", env: {} },
					credentials: { restore: async () => ({ userId: "ada", sessionId: "harness-audit", harness: c.harness.id as never, version: 0, connected: true, fingerprint: null }), writeBack: async () => ({ outcome: "unchanged", version: 0 }) },
					lock: { acquire: async () => true, release: async () => {} },
					journal: { save: () => {}, clear: () => {} },
				});
				expect(await runner.prepare(`op-${c.harness.id}`, { sessionId: `turn-${c.harness.id}`, resume: false })).toEqual({ status: "ready" });
				await runner.run({ prompt: "hello", sessionId: `turn-${c.harness.id}`, resume: false, maxBudgetUsd: null, model: null, instructions: "brief", sessionBefore: { costUsd: 0, usage: null } }, 15_000);
				const captured = await fs.readFile(path.join(root, c.file), "utf8");
				expect(captured).toContain(`HOME=${realHome}`);
				expect(captured).toContain(`VAR=${c.expectedVar}`);
				expect(captured).toContain("GIT=personal@example.test");
			}
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;
		}
		// User's personal CLI config files remain completely untouched!
		expect(await fs.readFile(path.join(realHome, ".claude", ".credentials.json"), "utf8")).toBe('{"personal":"claude"}');
		expect(await fs.readFile(path.join(realHome, ".codex", "auth.json"), "utf8")).toBe('{"personal":"codex"}');
		expect(await fs.readFile(path.join(realHome, ".vibe", "oidc_tokens.json"), "utf8")).toBe('{"personal":"vibe"}');
		expect(await fs.readFile(path.join(realHome, ".config", "muse", "auth.json"), "utf8")).toBe('{"personal":"muse"}');
		// Visible project folder stays clean (no .claude/.codex/.vibe/.config written there).
		const projectEntries = await fs.readdir(path.join(await fs.realpath(projectsRoot), "example.invalid-repo"));
		expect(projectEntries).toHaveLength(1);
		expect(await fs.readdir(path.join(await fs.realpath(projectsRoot), "example.invalid-repo", projectEntries[0]!))).toEqual([]);
	});

	it("does not dump arbitrary process.env secrets into child commands on Linux", () => {
		const env = buildLinuxCodingChildEnv({
			HOME: "/home/ada",
			PATH: "/usr/local/bin:/usr/bin",
			MISE_DATA_DIR: "/home/ada/.local/share/mise",
			PIM_COMPUTER_TOKEN: "pimc_secret",
			AWS_SECRET_ACCESS_KEY: "aws_secret",
			OPENAI_API_KEY: "sk-secret",
			MY_CUSTOM_TOKEN: "tok-secret",
		});
		expect(env).toEqual({
			HOME: "/home/ada",
			PATH: "/usr/local/bin:/usr/bin",
			MISE_DATA_DIR: "/home/ada/.local/share/mise",
		});
	});

	it("supports custom roots and root changes without moving or deleting existing sessions, and persists config across restarts", async () => {
		const root = await base();
		const fakeHome = path.join(root, "home");
		const stateDir = path.join(root, "state");
		const rootA = path.join(fakeHome, "Developer", "PimA");
		const rootB = path.join(fakeHome, "Developer", "PimB");
		const configFile = path.join(root, "coding-config.json");
		await fs.mkdir(fakeHome, { recursive: true });

		const engine1 = new CodingWorkspaceEngine({ stateDir, projectsRoot: rootA, configFile, homeDir: fakeHome });
		const s1 = await engine1.create("session-old", { repo: { url: "https://pim.test/api/coding/git/acme/app.git", branch: "pim/one" } });
		expect(s1.sourcePath!.startsWith(await fs.realpath(rootA))).toBe(true);
		await engine1.write("session-old", "repo/file.txt", 0, Buffer.from("keep-a").toString("base64"), { truncate: true });

		// Change projectsRoot -> persisted to configFile, old session NOT moved or deleted.
		const updated = await engine1.setProjectsRoot(rootB);
		expect(updated.projectsRoot).toBe(path.join(await fs.realpath(fakeHome), "Developer", "PimB"));
		expect(await fs.readFile(path.join(s1.sourcePath!, "file.txt"), "utf8")).toBe("keep-a");

		// New session after root change lands in rootB; old session still resumes from rootA after engine restart.
		const engine2 = new CodingWorkspaceEngine({ stateDir, projectsRoot: updated.projectsRoot, configFile, homeDir: fakeHome });
		const s2 = await engine2.create("session-new", { repo: { url: "https://pim.test/api/coding/git/acme/app.git", branch: "pim/two" } });
		expect(s2.sourcePath!.startsWith(await fs.realpath(rootB))).toBe(true);
		expect(Buffer.from((await engine2.read("session-old", "repo/file.txt", 0, 16)).data, "base64").toString()).toBe("keep-a");

		// Discarding session-old deletes only its folder under rootA, leaving rootA and session-new untouched.
		await engine2.destroy("session-old", { force: true });
		await expect(fs.access(s1.sourcePath!)).rejects.toThrow();
		expect(await fs.stat(s2.sourcePath!)).toBeTruthy();
	});

	it("resumes, inspects, and discards legacy v1 sessions with their original work/home/tmp layout without migrating them", async () => {
		const root = await base();
		const stateDir = path.join(root, "state");
		const projectsRoot = path.join(root, "projects");
		const v1Dir = path.join(stateDir, "legacy-v1");
		await fs.mkdir(path.join(v1Dir, "work", "repo"), { recursive: true });
		await fs.mkdir(path.join(v1Dir, "home"), { recursive: true });
		await fs.mkdir(path.join(v1Dir, "tmp"), { recursive: true });
		await fs.writeFile(path.join(v1Dir, "work", "repo", "legacy.txt"), "from-v1");
		await fs.writeFile(path.join(v1Dir, "meta.json"), JSON.stringify({ createdAt: 1700000000000, frozen: null, executions: [], everSpawned: false, uncertain: false }));

		const engine = new CodingWorkspaceEngine({ stateDir, projectsRoot });
		expect(await engine.listSessions()).toEqual([{ sessionId: "legacy-v1", createdAt: 1700000000000, layoutVersion: 1 }]);
		// Idempotent create keeps v1 layout.
		expect(await engine.create("legacy-v1")).toEqual({ sessionId: "legacy-v1", createdAt: 1700000000000, layoutVersion: 1 });
		expect(Buffer.from((await engine.read("legacy-v1", "repo/legacy.txt", 0, 16)).data, "base64").toString()).toBe("from-v1");
		const run = await collect(engine, { sessionId: "legacy-v1", cmd: ["sh", "-c", 'printf "%s" "$HOME"'], cwd: "/workspace/repo", timeoutMs: 10_000 });
		await run.done;
		expect(text(run.events, "stdout")).toBe(path.join(v1Dir, "home"));
		await engine.destroy("legacy-v1", { force: true });
		await expect(fs.access(v1Dir)).rejects.toThrow();
	});

	it("never modifies or deletes an attached user repository on discard", async () => {
		const root = await base();
		const userRepo = path.join(root, "my-repo");
		await fs.mkdir(userRepo, { recursive: true });
		const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: userRepo, env: gitEnv });
		execFileSync("git", ["-c", "user.name=U", "-c", "user.email=u@u", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: userRepo, env: gitEnv });
		execFileSync("git", ["branch", "my-local-branch"], { cwd: userRepo, env: gitEnv });
		await fs.writeFile(path.join(userRepo, "README.md"), "user-work\n");
		const configBefore = await fs.readFile(path.join(userRepo, ".git", "config"), "utf8");

		const stateDir = path.join(root, "state");
		const engine = new CodingWorkspaceEngine({ stateDir, projectsRoot: path.join(root, "projects") });
		const created = await engine.create("attached-one", { attachedPath: userRepo });
		expect(created.sourceOwnership).toBe("attached_user_path");
		expect(Buffer.from((await engine.read("attached-one", "repo/README.md", 0, 32)).data, "base64").toString()).toBe("user-work\n");

		await engine.destroy("attached-one", { force: true });
		// Pim state is gone, user repo, local branch, working tree, and .git/config are 100% intact.
		await expect(fs.access(path.join(stateDir, "attached-one"))).rejects.toThrow();
		expect(await fs.readFile(path.join(userRepo, "README.md"), "utf8")).toBe("user-work\n");
		expect(await fs.readFile(path.join(userRepo, ".git", "config"), "utf8")).toBe(configBefore);
		expect(execFileSync("git", ["branch", "--list", "my-local-branch"], { cwd: userRepo, env: gitEnv, encoding: "utf8" }).trim()).toBe("my-local-branch");
	});

	it("fails closed on symlink attacks, replaced directories, tampered/missing metadata, and active external processes during destroy", async () => {
		const root = await base();
		const stateDir = path.join(root, "state");
		const projectsRoot = path.join(root, "projects");
		const victim = path.join(root, "victim");
		await fs.mkdir(victim, { recursive: true });
		await fs.writeFile(path.join(victim, "precious.txt"), "do-not-delete");

		const engine = new CodingWorkspaceEngine({ stateDir, projectsRoot });

		// 1. Symlink replacing sourcePath -> refuses to delete victim!
		const s1 = await engine.create("attack-symlink");
		await fs.rm(s1.sourcePath!, { recursive: true });
		await fs.symlink(victim, s1.sourcePath!);
		await expect(engine.destroy("attack-symlink", { force: true })).rejects.toMatchObject({ code: "ownership_mismatch" });
		expect(await fs.readFile(path.join(victim, "precious.txt"), "utf8")).toBe("do-not-delete");

		// 2. Replaced directory with different inode -> refuses to delete!
		const s2 = await engine.create("attack-inode");
		const movedAside = `${s2.sourcePath!}.moved`;
		await fs.rename(s2.sourcePath!, movedAside);
		await fs.mkdir(s2.sourcePath!);
		await fs.writeFile(path.join(s2.sourcePath!, "user.txt"), "keep-me");
		await expect(engine.destroy("attack-inode", { force: true })).rejects.toMatchObject({ code: "ownership_mismatch" });
		expect(await fs.readFile(path.join(s2.sourcePath!, "user.txt"), "utf8")).toBe("keep-me");

		// 3. Tampered meta.json pointing sourcePath at victim -> refuses to delete!
		const s3 = await engine.create("attack-tamper");
		const metaPath3 = path.join(stateDir, "attack-tamper", "meta.json");
		const meta3 = JSON.parse(await fs.readFile(metaPath3, "utf8"));
		meta3.sourcePath = victim;
		await fs.writeFile(metaPath3, JSON.stringify(meta3));
		const freshEngine = new CodingWorkspaceEngine({ stateDir, projectsRoot });
		await expect(freshEngine.destroy("attack-tamper", { force: true })).rejects.toMatchObject({ code: "ownership_mismatch" });
		expect(await fs.readFile(path.join(victim, "precious.txt"), "utf8")).toBe("do-not-delete");

		// 4. Missing meta.json in existing session dir -> fails closed!
		await fs.mkdir(path.join(stateDir, "attack-nometa"), { recursive: true });
		await expect(freshEngine.destroy("attack-nometa", { force: true })).rejects.toMatchObject({ code: "metadata_invalid" });

		// 5. Active external process whose cwd is inside sourcePath -> refuses discard!
		const s5 = await freshEngine.create("attack-active-proc");
		const sleeper = spawn("sleep", ["30"], { cwd: s5.sourcePath!, stdio: "ignore" });
		try {
			await new Promise((r) => setTimeout(r, 100));
			await expect(freshEngine.destroy("attack-active-proc", { force: true })).rejects.toMatchObject({ code: "session_busy" });
			expect(await fs.stat(s5.sourcePath!)).toBeTruthy();
		} finally {
			sleeper.kill("SIGKILL");
			await new Promise((r) => sleeper.once("close", r));
		}
		await freshEngine.destroy("attack-active-proc", { force: true });
		await expect(fs.access(s5.sourcePath!)).rejects.toThrow();
	});

	it("validates worktree .git references strictly inside Pim mirrors and rejects tampered external gitdir", async () => {
		const root = await base();
		const stateDir = path.join(root, "state");
		const projectsRoot = path.join(root, "projects");
		const engine = new CodingWorkspaceEngine({ stateDir, projectsRoot });
		const s = await engine.create("wt-security");
		const outsideGit = path.join(root, "outside-git");
		await fs.mkdir(outsideGit, { recursive: true });
		await fs.writeFile(path.join(outsideGit, "secret"), "nope");
		// Tampered .git pointing outside Pim's mirrors dir -> refused!
		await fs.writeFile(path.join(s.sourcePath!, ".git"), `gitdir: ${outsideGit}\n`);
		await expect(engine.read("wt-security", ".pim-gitdir/secret", 0, 16)).rejects.toMatchObject({ code: "EACCES" });
		await expect(engine.destroy("wt-security", { force: true })).rejects.toMatchObject({ code: "ownership_mismatch" });
		expect(await fs.readFile(path.join(outsideGit, "secret"), "utf8")).toBe("nope");
	});

	it("rejects traversal and symlink metadata paths on restart without modifying any user files", async () => {
		const root = await base();
		const stateDir = path.join(root, "state");
		const projectsRoot = path.join(root, "projects");
		const personal = path.join(root, "personal");
		await fs.mkdir(personal, { recursive: true });
		const precious = path.join(personal, "precious.txt");
		await fs.writeFile(precious, "keep-personal");

		const engine = new CodingWorkspaceEngine({ stateDir, projectsRoot });
		const makeMeta = async (id: string) => {
			await engine.create(id);
			const metaPath = path.join(stateDir, id, "meta.json");
			return { metaPath, meta: JSON.parse(await fs.readFile(metaPath, "utf8")) as Record<string, unknown> };
		};

		// 1. Textual prefix traversal in authDir/gitConfigPath/tmpDir (`<state>/../../personal`) -> rejected on restart.
		for (const field of ["authDir", "gitConfigPath", "tmpDir"] as const) {
			const id = `trav-${field.toLowerCase()}`;
			const { metaPath, meta } = await makeMeta(id);
			meta[field] = `${String(meta.stateDir)}/../../personal`;
			await fs.writeFile(metaPath, JSON.stringify(meta));
			const restarted = new CodingWorkspaceEngine({ stateDir, projectsRoot });
			await expect(restarted.stat(id, "")).rejects.toMatchObject({ code: "metadata_invalid" });
			await expect(restarted.destroy(id, { force: true })).rejects.toMatchObject({ code: "metadata_invalid" });
		}

		// 2. Traversal in sourcePath and projectsRootReal -> rejected on restart.
		{
			const { metaPath, meta } = await makeMeta("trav-source");
			meta.sourcePath = `${String(meta.projectsRootReal)}/../personal`;
			await fs.writeFile(metaPath, JSON.stringify(meta));
			const restarted = new CodingWorkspaceEngine({ stateDir, projectsRoot });
			await expect(restarted.stat("trav-source", "repo")).rejects.toMatchObject({ code: "metadata_invalid" });
			await expect(restarted.destroy("trav-source", { force: true })).rejects.toMatchObject({ code: "metadata_invalid" });
		}
		{
			const { metaPath, meta } = await makeMeta("trav-root");
			meta.projectsRootReal = `${String(meta.projectsRootReal)}/..`;
			await fs.writeFile(metaPath, JSON.stringify(meta));
			const restarted = new CodingWorkspaceEngine({ stateDir, projectsRoot });
			await expect(restarted.stat("trav-root", "repo")).rejects.toMatchObject({ code: "metadata_invalid" });
			await expect(restarted.destroy("trav-root", { force: true })).rejects.toMatchObject({ code: "metadata_invalid" });
		}

		// 3. Traversal in worktree.mirrorPath / worktree.gitDir -> rejected on restart.
		{
			const { metaPath, meta } = await makeMeta("trav-wt");
			const mirrorsReal = await fs.realpath(path.join(stateDir, "mirrors"));
			meta.sourceOwnership = "pim_owned_worktree";
			meta.worktree = {
				mirrorPath: `${mirrorsReal}/../../personal/repo.git`,
				worktreeName: "wt1",
				gitDir: `${mirrorsReal}/../../personal/repo.git/worktrees/wt1`,
			};
			await fs.writeFile(metaPath, JSON.stringify(meta));
			const restarted = new CodingWorkspaceEngine({ stateDir, projectsRoot });
			await expect(restarted.stat("trav-wt", "")).rejects.toMatchObject({ code: "metadata_invalid" });
			await expect(restarted.destroy("trav-wt", { force: true })).rejects.toMatchObject({ code: "metadata_invalid" });
		}

		// 4. Symlinked auth dir and symlinked gitconfig on disk -> rejected on restart.
		{
			await engine.create("sym-auth");
			const authPath = path.join(stateDir, "sym-auth", "auth");
			await fs.rm(authPath, { recursive: true });
			await fs.symlink(personal, authPath);
			const restarted = new CodingWorkspaceEngine({ stateDir, projectsRoot });
			await expect(restarted.stat("sym-auth", "")).rejects.toMatchObject({ code: "metadata_invalid" });
			await expect(restarted.destroy("sym-auth", { force: true })).rejects.toMatchObject({ code: "metadata_invalid" });
		}
		{
			await engine.create("sym-gitconfig");
			const gcPath = path.join(stateDir, "sym-gitconfig", "gitconfig");
			await fs.rm(gcPath);
			await fs.symlink(precious, gcPath);
			const restarted = new CodingWorkspaceEngine({ stateDir, projectsRoot });
			await expect(restarted.stat("sym-gitconfig", "")).rejects.toMatchObject({ code: "metadata_invalid" });
			await expect(restarted.destroy("sym-gitconfig", { force: true })).rejects.toMatchObject({ code: "metadata_invalid" });
		}

		// Personal files outside Pim were never modified or deleted by any restart/destroy attempt.
		expect(await fs.readFile(precious, "utf8")).toBe("keep-personal");
	});

	it("revalidates disk metadata on destroy for live cached sessions and rejects corruption, deletion, path tamper, and version stripping", async () => {
		const root = await base();
		const stateDir = path.join(root, "state");
		const projectsRoot = path.join(root, "projects");
		const engine = new CodingWorkspaceEngine({ stateDir, projectsRoot });

		const seedSession = async (id: string) => {
			const created = await engine.create(id);
			await fs.writeFile(path.join(created.sourcePath!, "keep.txt"), `keep-${id}`);
			// Touch the session so it is guaranteed cached in memory.
			await engine.stat(id, "repo/keep.txt");
			return { sourcePath: created.sourcePath!, metaPath: path.join(stateDir, id, "meta.json") };
		};

		// 1. Corrupt meta.json after create/load -> live cached engine refuses destroy!
		{
			const { sourcePath, metaPath } = await seedSession("live-corrupt");
			await fs.writeFile(metaPath, "{corrupt-json");
			await expect(engine.destroy("live-corrupt", { force: true })).rejects.toMatchObject({ code: "metadata_invalid" });
			expect(await fs.readFile(path.join(sourcePath, "keep.txt"), "utf8")).toBe("keep-live-corrupt");
		}

		// 2. Deleted meta.json after create/load -> live cached engine refuses destroy!
		{
			const { sourcePath, metaPath } = await seedSession("live-deleted");
			await fs.rm(metaPath);
			await expect(engine.destroy("live-deleted", { force: true })).rejects.toMatchObject({ code: "metadata_invalid" });
			expect(await fs.readFile(path.join(sourcePath, "keep.txt"), "utf8")).toBe("keep-live-deleted");
		}

		// 3. Path change on disk after create/load -> live cached engine rejects mismatch against in-memory record!
		{
			const { sourcePath, metaPath } = await seedSession("live-path-change");
			const otherDir = path.join(projectsRoot, "other-user-dir");
			await fs.mkdir(otherDir, { recursive: true });
			await fs.writeFile(path.join(otherDir, "other.txt"), "safe");
			const meta = JSON.parse(await fs.readFile(metaPath, "utf8"));
			meta.sourcePath = await fs.realpath(otherDir);
			await fs.writeFile(metaPath, JSON.stringify(meta));
			await expect(engine.destroy("live-path-change", { force: true })).rejects.toMatchObject({ code: "metadata_invalid" });
			expect(await fs.readFile(path.join(sourcePath, "keep.txt"), "utf8")).toBe("keep-live-path-change");
			expect(await fs.readFile(path.join(otherDir, "other.txt"), "utf8")).toBe("safe");
		}

		// 4. Version stripping (both keeping v2 keys and stripping to bare v1-shaped JSON) must NEVER fall back to unvalidated v1 cleanup, neither live nor after restart!
		{
			const { sourcePath, metaPath } = await seedSession("live-strip-version");
			const meta = JSON.parse(await fs.readFile(metaPath, "utf8"));
			delete meta.version;
			await fs.writeFile(metaPath, JSON.stringify(meta));
			await expect(engine.destroy("live-strip-version", { force: true })).rejects.toMatchObject({ code: "metadata_invalid" });
			const restarted = new CodingWorkspaceEngine({ stateDir, projectsRoot });
			await expect(restarted.destroy("live-strip-version", { force: true })).rejects.toMatchObject({ code: "metadata_invalid" });
			expect(await fs.readFile(path.join(sourcePath, "keep.txt"), "utf8")).toBe("keep-live-strip-version");
		}
		{
			const { sourcePath, metaPath } = await seedSession("live-strip-all-v2");
			// Even if all v2 keys are stripped to look like a v1 meta.json, v2 disk layout (`auth/`, `gitconfig`) blocks v1 fallback!
			await fs.writeFile(metaPath, JSON.stringify({ createdAt: Date.now(), frozen: null, executions: [], everSpawned: false, uncertain: false }));
			await expect(engine.destroy("live-strip-all-v2", { force: true })).rejects.toMatchObject({ code: "metadata_invalid" });
			const restarted = new CodingWorkspaceEngine({ stateDir, projectsRoot });
			await expect(restarted.destroy("live-strip-all-v2", { force: true })).rejects.toMatchObject({ code: "metadata_invalid" });
			expect(await fs.readFile(path.join(sourcePath, "keep.txt"), "utf8")).toBe("keep-live-strip-all-v2");
		}
	});

	it("enforces exact bound worktree gitdir + reverse binding on destroy and never prunes arbitrary mirrorPath when source is missing", async () => {
		const root = await base();
		const stateDir = path.join(root, "state");
		const projectsRoot = path.join(root, "projects");
		const engine = new CodingWorkspaceEngine({ stateDir, projectsRoot });

		const seedRepo = path.join(root, "seed");
		const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
		await fs.mkdir(seedRepo, { recursive: true });
		git(seedRepo, "init", "-q", "-b", "main");
		await fs.writeFile(path.join(seedRepo, "README.md"), "hello\n");
		git(seedRepo, "add", ".");
		git(seedRepo, "commit", "-qm", "init");

		const sA = await engine.create("wt-bind-a");
		const sB = await engine.create("wt-bind-b");
		const mirrorsReal = await fs.realpath(path.join(stateDir, "mirrors"));
		const mirror = path.join(mirrorsReal, "abcd1234.git");
		git(root, "init", "-q", "--bare", mirror);
		git(mirror, "fetch", "-q", seedRepo, "+refs/heads/*:refs/remotes/origin/*");
		git(mirror, "worktree", "add", "-q", "-B", "branch-a", sA.sourcePath!, "refs/remotes/origin/main");
		git(mirror, "worktree", "add", "-q", "-B", "branch-b", sB.sourcePath!, "refs/remotes/origin/main");

		// Bind both worktrees via `/workspace/.pim-gitdir`.
		await engine.stat("wt-bind-a", ".pim-gitdir");
		await engine.stat("wt-bind-b", ".pim-gitdir");
		const metaA = JSON.parse(await fs.readFile(path.join(stateDir, "wt-bind-a", "meta.json"), "utf8"));
		const metaB = JSON.parse(await fs.readFile(path.join(stateDir, "wt-bind-b", "meta.json"), "utf8"));
		expect(metaA.worktree.gitDir).toBeTruthy();
		expect(metaB.worktree.gitDir).toBeTruthy();
		expect(metaA.worktree.gitDir).not.toBe(metaB.worktree.gitDir);

		// 1. Tamper wt-bind-a's `.git` to point at sibling wt-bind-b's admin dir (still inside mirrors!) -> MUST fail closed!
		const originalDotGitA = await fs.readFile(path.join(sA.sourcePath!, ".git"), "utf8");
		await fs.writeFile(path.join(sA.sourcePath!, ".git"), `gitdir: ${metaB.worktree.gitDir}\n`);
		await expect(engine.stat("wt-bind-a", ".pim-gitdir")).rejects.toMatchObject({ code: "EACCES" });
		await expect(engine.destroy("wt-bind-a", { force: true })).rejects.toMatchObject({ code: "ownership_mismatch" });
		expect(await fs.readFile(path.join(sA.sourcePath!, "README.md"), "utf8")).toBe("hello\n");
		expect(await fs.readFile(path.join(sB.sourcePath!, "README.md"), "utf8")).toBe("hello\n");

		// Restore `.git`, then tamper reverse `<gitDir>/gitdir` to point elsewhere -> MUST fail closed!
		await fs.writeFile(path.join(sA.sourcePath!, ".git"), originalDotGitA);
		const reverseFileA = path.join(metaA.worktree.gitDir, "gitdir");
		const originalReverseA = await fs.readFile(reverseFileA, "utf8");
		await fs.writeFile(reverseFileA, `${path.join(sB.sourcePath!, ".git")}\n`);
		await expect(engine.stat("wt-bind-a", ".pim-gitdir")).rejects.toMatchObject({ code: "EACCES" });
		await expect(engine.destroy("wt-bind-a", { force: true })).rejects.toMatchObject({ code: "ownership_mismatch" });
		await fs.writeFile(reverseFileA, originalReverseA);

		// 2. When sourcePath is missing, tampered metadata pointing at an arbitrary external bare repo MUST fail closed and NEVER prune it!
		const externalBare = path.join(root, "external-user.git");
		const externalStaleWt = path.join(root, "external-wt");
		git(root, "init", "-q", "--bare", externalBare);
		git(externalBare, "fetch", "-q", seedRepo, "+refs/heads/*:refs/remotes/origin/*");
		git(externalBare, "worktree", "add", "-q", "-B", "ext", externalStaleWt, "refs/remotes/origin/main");
		await fs.rm(externalStaleWt, { recursive: true }); // leave a prunable entry in externalBare/worktrees/
		const externalAdminEntriesBefore = await fs.readdir(path.join(externalBare, "worktrees"));
		expect(externalAdminEntriesBefore.length).toBe(1);

		const sC = await engine.create("wt-missing-tamper");
		await fs.rm(sC.sourcePath!, { recursive: true });
		const metaPathC = path.join(stateDir, "wt-missing-tamper", "meta.json");
		const metaC = JSON.parse(await fs.readFile(metaPathC, "utf8"));
		metaC.sourceOwnership = "pim_owned_worktree";
		metaC.worktree = {
			mirrorPath: await fs.realpath(externalBare),
			worktreeName: externalAdminEntriesBefore[0]!,
			gitDir: path.join(await fs.realpath(externalBare), "worktrees", externalAdminEntriesBefore[0]!),
		};
		await fs.writeFile(metaPathC, JSON.stringify(metaC));
		const restarted = new CodingWorkspaceEngine({ stateDir, projectsRoot });
		await expect(restarted.destroy("wt-missing-tamper", { force: true })).rejects.toMatchObject({ code: "ownership_mismatch" });
		// External bare repo's worktrees dir was NOT pruned!
		expect(await fs.readdir(path.join(externalBare, "worktrees"))).toEqual(externalAdminEntriesBefore);

		// 3. Even inside Pim's mirrors dir, pointing missing session at sibling wt-bind-b's worktree admin dir fails closed on reverse binding check!
		metaC.worktree = { ...metaB.worktree };
		await fs.writeFile(metaPathC, JSON.stringify(metaC));
		await expect(restarted.destroy("wt-missing-tamper", { force: true })).rejects.toMatchObject({ code: "ownership_mismatch" });
		expect(await fs.readFile(path.join(sB.sourcePath!, "README.md"), "utf8")).toBe("hello\n");
	});
});
