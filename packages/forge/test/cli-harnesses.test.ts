// The other two vendor CLIs through the same real runner: Codex (a subscription login, tokens but no dollars) and Mistral Vibe (an API key, a run's cost from its export.json).
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { antigravity } from "@pim/coding/harness/antigravity";
import { claudeCode } from "@pim/coding/harness/claude-code";
import { codex } from "@pim/coding/harness/codex";
import { muse } from "@pim/coding/harness/muse";
import { mistralVibe } from "@pim/coding/harness/vibe";
import { ANTIGRAVITY_SESSION, antigravityFixture, antigravityToken } from "@pim/coding/support/antigravity";
import { claudeCredentials, claudeFixture, CLAUDE_SESSION } from "@pim/coding/support/claude-code";
import { codexFixture, CODEX_SESSION } from "@pim/coding/support/codex";
import { museAuth, museFixture } from "@pim/coding/support/muse";
import { vibeExport, vibeOutput, VIBE_SESSION } from "@pim/coding/support/vibe";
import { FakeWorkspaceProvider } from "@pim/coding/workspace/fake";
import { CliTurnPort } from "../src/cli-port";
import { loadHarnessQuota } from "../src/quotas";
import { ForgeVault, LocalEnvelopeCrypto } from "../src/vault";
import { Seeded } from "./seeded";
import { ada, startReq, stack } from "./stack";

/** A latch n arrivals must reach before any of them goes on, so a race test forces the overlap it means to exercise
 * (both runs active at once or holding the same old login) instead of hoping a sleep creates it on whatever machine runs the suite. */
const barrier = (n: number, timeoutMs = 10_000) => {
	let arrived = 0;
	let open!: () => void;
	let fail!: (error: Error) => void;
	const gate = new Promise<void>((resolve, reject) => {
		open = resolve;
		fail = reject;
	});
	let timer: ReturnType<typeof setTimeout> | null = null;
	return async () => {
		if (!timer) {
			timer = setTimeout(() => fail(new Error(`barrier(${n}) timed out after ${timeoutMs}ms (${arrived}/${n} arrived)`)), timeoutMs);
			timer.unref?.();
		}
		if (++arrived === n) {
			if (timer) clearTimeout(timer);
			open();
		}
		await gate;
	};
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for what a sync step does, however long a loaded machine takes over it; gives up after a while, so the assertion that follows says what is missing. */
const until = async (done: () => Promise<boolean>, timeoutMs = 5_000) => {
	for (const deadline = Date.now() + timeoutMs; !(await done()) && Date.now() < deadline; ) await pause(10);
};

describe("codex and mistral-vibe turns", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let agent: Seeded;
	let vault: ForgeVault;
	const argv: Record<string, string[][]> = { codex: [], vibe: [] };
	const env: Record<string, Record<string, string>[]> = { vibe: [] };

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		const backing = new FakeWorkspaceProvider({ maxConcurrent: 5 });
		backing.register("codex", async (ctx) => {
			argv.codex!.push(ctx.argv);
			return { stdout: codexFixture("turn"), code: 0 };
		});
		// Vibe runs through `sh -c <script> vibe <dir> …`: the script's effect is the run's export.json in its output directory.
		const vibe = async (ctx: { argv: string[]; env: Record<string, string>; workspace: any }) => {
			if (!ctx.argv.includes("vibe")) return { stdout: "", code: 0 };
			argv.vibe!.push(ctx.argv);
			env.vibe!.push(ctx.env);
			const dir = ctx.argv[ctx.argv.indexOf("vibe") + 1]!;
			await ctx.workspace.writeFile(`${dir}/out/export.json`, new TextEncoder().encode(vibeExport("turn")));
			return { stdout: vibeOutput("turn"), code: 0 };
		};
		backing.register("sh", vibe as never);
		backing.register("/bin/sh", vibe as never);
		agent = new Seeded(backing);
		vault = new ForgeVault(s.db, new LocalEnvelopeCrypto({ keyId: "k", key: randomBytes(32) }));
	});
	afterAll(async () => s.close());

	const run = (cli: typeof codex | typeof mistralVibe) => s.worker({ compute: agent, turns: { [cli.id]: new CliTurnPort({ cli, compute: agent, store: s.store, scheduler: s.scheduler, vault }) } });

	it("codex: signs in from the vault, resumes its session, and reports tokens with no dollars", async () => {
		const { threadId } = await s.forge.start(ada, startReq("codex-1", { harness: "codex" }));
		const w = run(codex);
		// No login: the thread waits for the person.
		await w.step(threadId);
		expect(await s.store.get(threadId)).toMatchObject({ state: "waiting_input", stateReason: "login_required" });
		await vault.save("ada", "codex", [{ path: "auth.json", mode: 0o600, data: new TextEncoder().encode('{"tokens":{"access_token":"secret-codex"}}') }], 0);
		await s.forge.continueThread(ada, threadId, "codex-go");
		await w.step(threadId);
		const t = (await s.store.get(threadId))!;
		expect(t).toMatchObject({ state: "idle", spentUsd: 0 });
		expect(argv.codex!.at(-1)).toEqual(expect.arrayContaining(["codex", "exec"]));
		const call = (await s.store.events(threadId, { kind: "model_call" }))[0]!;
		expect(Number(call.tokens_in) + Number(call.tokens_out)).toBeGreaterThan(0);
		const sess = (await s.pool.query("select session_id from pim_forge.forge_harness_sessions where thread_id = $1", [threadId])).rows[0];
		expect(sess.session_id).toBe(CODEX_SESSION);
		const ws = await agent.workspace(t.workspaceRef);
		await expect(ws.readFile("/workspace/.codex/auth.json")).rejects.toThrow();
		await s.forge.steer(ada, threadId, "more", "codex-2");
		await w.step(threadId);
		expect(argv.codex!.at(-1)).toContain("resume");
		expect((await s.forge.transcript(ada, threadId)).events.some((e) => e.role === "assistant")).toBe(true);
		// The shell command the assistant actually sent is preserved in telemetry, never overwritten by the
		// bare tool name when the result carries no command text of its own.
		const codexCmds = await s.forge.commands(ada, threadId, { limit: 10 });
		const codexShells = codexCmds.commands.filter((c) => c.kind === "shell");
		expect(codexShells.length).toBeGreaterThan(0);
		expect(codexShells.every((c) => c.command !== "bash")).toBe(true);
		expect(codexShells.map((c) => c.command).join(" ")).toContain("npm test");
	});

	it("mistral-vibe: runs on the person's API key, which never reaches the transcript, and charges the run's cost from export.json", async () => {
		const key = "mistral-key-0123456789abcdef";
		const { threadId } = await s.forge.start(ada, startReq("vibe-1", { harness: "mistral-vibe" }));
		const w = run(mistralVibe);
		await w.step(threadId);
		expect(await s.store.get(threadId)).toMatchObject({ state: "waiting_input", stateReason: "login_required" });
		await vault.saveApiKey("ada", "mistral-vibe", key);
		await s.forge.continueThread(ada, threadId, "vibe-go");
		await w.step(threadId);
		const t = (await s.store.get(threadId))!;
		expect(t.state).toBe("idle");
		expect(env.vibe!.at(-1)!.MISTRAL_API_KEY).toBe(key);
		const all = JSON.stringify([...(await s.store.events(threadId)), t]);
		expect(all).not.toContain(key);
		expect(t.spentUsd).toBeGreaterThan(0);
		expect((await s.pool.query("select session_id from pim_forge.forge_harness_sessions where thread_id = $1", [threadId])).rows[0].session_id).toBeTruthy();
		void VIBE_SESSION;
		// An API key harness takes no login lock and leaves nothing locked.
		expect(await s.scheduler.acquireLogin("ada", "mistral-vibe", "other")).toBe(true);
	});
});

describe("antigravity turns", () => {
	const TOKEN = "/workspace/.gemini/antigravity-cli/antigravity-oauth-token";
	let s: Awaited<ReturnType<typeof stack>>;
	let agent: Seeded;
	let vault: ForgeVault;
	/** What each `agy` run was given and found: its command line, environment, and the login files it saw when it started. */
	const runs: { argv: string[]; env: Record<string, string>; token: string | null; settings: string | null }[] = [];

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		const backing = new FakeWorkspaceProvider({ maxConcurrent: 5 });
		// agy runs through `sh -c <script> agy <restored dir> agy …`: the script links $HOME at that directory, and the fake is agy itself.
		const agy = async (ctx: { argv: string[]; env: Record<string, string>; workspace: any }) => {
			if (!ctx.argv.includes("agy")) return { stdout: "", code: 0 };
			// The runner's quota reading around the turn: not a turn, and no side effects.
			if (ctx.argv.includes("usage")) return { stdout: "", code: 0 };
			const read = async (path: string) => new TextDecoder().decode(await ctx.workspace.readFile(path)).trim();
			runs.push({ argv: ctx.argv, env: ctx.env, token: await read(TOKEN).catch(() => null), settings: await read("/workspace/.gemini/antigravity-cli/settings.json").catch(() => null) });
			// As agy does when it refreshes: the token file is written again.
			await ctx.workspace.writeFile(TOKEN, new TextEncoder().encode(antigravityToken({ access: `refreshed-${runs.length}`, expiry: "2026-12-11T00:00:00.000000000Z" })), 0o600);
			return { stdout: antigravityFixture("turn"), code: 0 };
		};
		backing.register("sh", agy as never);
		backing.register("/bin/sh", agy as never);
		agent = new Seeded(backing);
		vault = new ForgeVault(s.db, new LocalEnvelopeCrypto({ keyId: "k", key: randomBytes(32) }));
	});
	afterAll(async () => s.close());

	it("signs in from files in a subdirectory of the vault's, runs with the thread's model and effort, keeps the refreshed token, and resumes its conversation with --conversation", async () => {
		const { threadId } = await s.forge.start(ada, startReq("agy-1", { harness: "antigravity", profile: { providerId: "antigravity", model: "gemini-4-neon", effort: "high" } }));
		const w = s.worker({ compute: agent, turns: { antigravity: new CliTurnPort({ cli: antigravity, compute: agent, store: s.store, scheduler: s.scheduler, vault }) } });
		// No login: the thread waits for the person.
		await w.step(threadId);
		expect(await s.store.get(threadId)).toMatchObject({ state: "waiting_input", stateReason: "login_required" });
		const file = (path: string, text: string) => ({ path, mode: 0o600, data: new TextEncoder().encode(text) });
		await vault.save("ada", "antigravity", [file("antigravity-cli/antigravity-oauth-token", antigravityToken({ access: "secret-agy" })), file("antigravity-cli/settings.json", '{"theme":"dark"}')], 0);
		await s.forge.continueThread(ada, threadId, "agy-go");
		await w.step(threadId);
		const t = (await s.store.get(threadId))!;
		expect(t).toMatchObject({ state: "idle", spentUsd: 0 });
		// The files were where agy looks for them under HOME, with no variable pointing elsewhere.
		expect(runs[0]).toMatchObject({ token: antigravityToken({ access: "secret-agy" }), settings: '{"theme":"dark"}', env: { HOME: "/workspace", SSH_CONNECTION: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "true" } });
		// Through `sh`: $0 is `agy`, then the restored directory, then agy's own command line.
		const first = runs[0]!.argv;
		expect(first.slice(0, 3)).toEqual(["/bin/sh", "-c", expect.any(String)]);
		expect(first.slice(3, 5)).toEqual(["agy", "/workspace/.gemini/antigravity-cli"]);
		const agyRun = first.slice(5);
		expect(agyRun.slice(0, 2)).toEqual(["agy", "-p"]);
		expect(agyRun.slice(agyRun.indexOf("--model"))).toEqual(["--model", "gemini-4-neon", "--effort", "high"]);
		expect(agyRun).not.toContain("--conversation");
		// The token agy refreshed is in the vault, and nothing of the login stays in the workspace.
		const kept = (await vault.load("ada", "antigravity")).files!;
		expect(kept.map((f) => [f.path, new TextDecoder().decode(f.data)])).toEqual([["antigravity-cli/antigravity-oauth-token", antigravityToken({ access: "refreshed-1", expiry: "2026-12-11T00:00:00.000000000Z" })], ["antigravity-cli/settings.json", '{"theme":"dark"}']]);
		const ws = await agent.workspace(t.workspaceRef);
		await expect(ws.readFile(TOKEN)).rejects.toThrow();
		await expect(ws.readFile("/workspace/.gemini/antigravity-cli/settings.json")).rejects.toThrow();
		// The conversation agy named is the thread's session; its tokens, with no dollars.
		expect((await s.pool.query("select session_id from pim_forge.forge_harness_sessions where thread_id = $1", [threadId])).rows[0].session_id).toBe(ANTIGRAVITY_SESSION);
		const call = (await s.store.events(threadId, { kind: "model_call" }))[0]!;
		expect(Number(call.tokens_in) + Number(call.tokens_out)).toBeGreaterThan(0);
		// A later turn resumes it, with the token the last one left, and its tokens count once more, not the sum again.
		await s.forge.steer(ada, threadId, "more", "agy-2");
		await w.step(threadId);
		const second = runs[1]!;
		expect(second.token).toBe(antigravityToken({ access: "refreshed-1", expiry: "2026-12-11T00:00:00.000000000Z" }));
		const resumed = second.argv.slice(5);
		expect(resumed.slice(resumed.indexOf("--conversation"), resumed.indexOf("--conversation") + 2)).toEqual(["--conversation", ANTIGRAVITY_SESSION]);
		expect(resumed[2]).toBe("more");
		// Its runs take no lock.
		expect(await s.scheduler.acquireLogin("ada", "antigravity", "other")).toBe(true);
	});
});

describe("muse threads", () => {
	const AUTH = "/workspace/.config/muse/auth.json";
	const KEY = "LLM_1607358788850350_TESTMUSEKEY0123456789";
	let s: Awaited<ReturnType<typeof stack>>;
	let agent: Seeded;
	let vault: ForgeVault;
	/** What each `muse` run was given and found: its command line, environment, and the login file it saw when it started. */
	const runs: { argv: string[]; env: Record<string, string>; login: string | null }[] = [];

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		const backing = new FakeWorkspaceProvider({ maxConcurrent: 5 });
		backing.register("muse", async (ctx) => {
			if (ctx.argv[1] === "usage") return { stdout: "", code: 0 };
			const login = await ctx.workspace.readFile(AUTH).then((data) => new TextDecoder().decode(data), () => null);
			runs.push({ argv: ctx.argv, env: ctx.env, login });
			// As muse does when the Model API refuses its key: it mints another and writes the file again.
			if (login !== null) await ctx.workspace.writeFile(AUTH, new TextEncoder().encode(museAuth({ key: `LLM_1_key${runs.length + 1}` })), 0o600);
			// The model's words are the key too, as a tool's output could be.
			return { stdout: museFixture("turn").replace("The tests ran.", `The key is ${KEY}`), code: 0 };
		});
		agent = new Seeded(backing);
		vault = new ForgeVault(s.db, new LocalEnvelopeCrypto({ keyId: "k", key: randomBytes(32) }));
	});
	afterAll(async () => s.close());

	it("waits for a login or a key, then runs on the key without a restore or the lock, and never lets it reach the transcript", async () => {
		const { threadId } = await s.forge.start(ada, startReq("muse-1", { harness: "muse", profile: { providerId: "meta", model: "muse-ember-1.1", effort: "high" } }));
		const w = s.worker({ compute: agent, turns: { muse: new CliTurnPort({ cli: muse, compute: agent, store: s.store, scheduler: s.scheduler, vault }) } });
		await w.step(threadId);
		expect(await s.store.get(threadId)).toMatchObject({ state: "waiting_input", stateReason: "login_required" });
		expect(runs).toHaveLength(0);
		await vault.saveApiKey("ada", "muse", KEY);
		await s.forge.continueThread(ada, threadId, "muse-go");
		await w.step(threadId);
		const t = (await s.store.get(threadId))!;
		expect(t).toMatchObject({ state: "idle", spentUsd: 0 });
		// Command telemetry: live at each call's true start, finished with the log's real times, and its output
		// reference resolves to the transcript event the result was recorded as.
		const cmds = await s.forge.commands(ada, threadId, { limit: 10 });
		const shells = cmds.commands.filter((c) => c.kind === "shell");
		expect(shells.map((c) => c.command)).toEqual(["echo hi && git status --short | head -3", "pnpm test"]);
		expect(shells.map((c) => c.status)).toEqual(["completed", "failed"]);
		for (const c of shells) {
			expect(c.duration_ms).toBeGreaterThan(0);
			expect(c.output_ref).toMatch(/^event:\d+$/);
			const seq = Number(c.output_ref!.slice("event:".length));
			expect(((await s.store.events(threadId)) as unknown as { seq: number }[]).some((e) => Number(e.seq) === seq)).toBe(true);
		}
		const first = runs[0]!;
		expect(first.env).toMatchObject({ META_API_KEY: KEY, MUSE_CONTRIBUTOR_MODE: "0", HOME: "/workspace", XDG_CONFIG_HOME: "/workspace/.config" });
		expect(first.login).toBeNull();
		// Contributor mode off and the model named on every run, and the key never on the command line.
		expect(first.argv.slice(0, 2)).toEqual(["muse", "exec"]);
		expect(first.argv.slice(first.argv.indexOf("--contributor-mode"), first.argv.indexOf("--contributor-mode") + 2)).toEqual(["--contributor-mode", "off"]);
		expect(first.argv.slice(first.argv.indexOf("--model"), first.argv.indexOf("--model") + 4)).toEqual(["--model", "muse-ember-1.1", "--reasoning-effort", "high"]);
		expect(JSON.stringify(first.argv)).not.toContain(KEY);
		const everything = JSON.stringify([...(await s.store.events(threadId)), t, (await s.forge.transcript(ada, threadId)).events]);
		expect(everything).not.toContain(KEY);
		expect(everything).toContain("[redacted]");
		// The session is the one named on the command line, and its tokens are counted with no dollars.
		const sid = first.argv[first.argv.indexOf("--session-id") + 1]!;
		expect((await s.pool.query("select session_id from pim_forge.forge_harness_sessions where thread_id = $1", [threadId])).rows[0].session_id).toBe(sid);
		const call = (await s.store.events(threadId, { kind: "model_call" }))[0]!;
		expect(Number(call.tokens_in) + Number(call.tokens_out)).toBeGreaterThan(0);
		// A key harness takes no login lock.
		expect(await s.scheduler.acquireLogin("ada", "muse", "other")).toBe(true);
		await s.scheduler.releaseLogin("ada", "muse", "other");
		// The next turn resumes that session with the prompt alone.
		await s.forge.steer(ada, threadId, "more", "muse-2");
		await w.step(threadId);
		const second = runs[1]!;
		expect(second.argv.at(-1)).toBe("more");
		expect(second.argv[second.argv.indexOf("--session-id") + 1]).toBe(sid);
	});

	it("runs a thread on the person's login when they have one, in the key's place: restored under $HOME/.config, kept refreshed, and gone from the workspace after", async () => {
		await vault.delete("ada", "muse");
		const { threadId } = await s.forge.start(ada, startReq("muse-2", { harness: "muse", profile: { providerId: "meta", model: "default" } }));
		const w = s.worker({ compute: agent, turns: { muse: new CliTurnPort({ cli: muse, compute: agent, store: s.store, scheduler: s.scheduler, vault }) } });
		await vault.saveApiKey("ada", "muse", KEY);
		await vault.save("ada", "muse", [{ path: "muse/auth.json", mode: 0o600, data: new TextEncoder().encode(museAuth()) }], (await vault.load("ada", "muse")).version);
		const before = runs.length;
		await w.step(threadId);
		const t = (await s.store.get(threadId))!;
		expect(t.state).toBe("idle");
		const run = runs[before]!;
		// Both are connected: the login runs, and the key is not handed over, since the CLI would use it first.
		expect(run.login).toBe(museAuth());
		expect(run.env).not.toHaveProperty("META_API_KEY");
		// `default` is no model for the CLI to choose: Pim names its own.
		expect(run.argv[run.argv.indexOf("--model") + 1]).toBe("muse-spark-1.2");
		const kept = (await vault.load("ada", "muse")).files!;
		expect(kept.map((f) => [f.path, new TextDecoder().decode(f.data)])).toEqual([["muse/auth.json", museAuth({ key: `LLM_1_key${runs.length + 1}` })]]);
		await expect((await agent.workspace(t.workspaceRef)).readFile(AUTH)).rejects.toThrow();
		// A login's runs take no lock either.
		expect(await s.scheduler.acquireLogin("ada", "muse", "other")).toBe(true);
		await s.scheduler.releaseLogin("ada", "muse", "other");
		expect(await vault.loadApiKey("ada", "muse")).toBe(KEY);
	});
});

// OpenAI rotates a Codex login's refresh tokens: a refresh spends the token it used and issues the next, and a spent one is refused for good. The fake `codex` below
// does what the real one does with `auth.json` (reads it when it starts, refreshes a stale access token, saves what it got), so a run that spends a token another run
// already spent fails as the real one does.
describe("codex threads of one person at once", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let agent: Seeded;
	let vault: ForgeVault;
	/** The refresh token OpenAI would accept now, and how many refreshes it has served and refused. */
	const openai = { valid: "R1", issued: 1, served: 0, refused: 0 };
	/** What each fake `codex` does after it has its login: how long it works, and anything else a test wants to happen in the middle. */
	let work: { ms: number; during?: (login: Login) => Promise<void>; beforeRefresh?: () => Promise<void> } = { ms: 0 };
	let running = 0;
	let peak = 0;
	let runs = 0;
	type Login = { tokens: { access_token: string; refresh_token: string }; last_refresh: string };
	const enc = (login: Login) => new TextEncoder().encode(JSON.stringify(login));
	const login = (refresh: string, access: string, at: string): Login => ({ tokens: { access_token: access, refresh_token: refresh }, last_refresh: at });
	const AUTH = "/workspace/.codex/auth.json";

	/** The person's login in the vault, replaced whatever it was. */
	const setLogin = async (value: Login) => void (await vault.save("ada", "codex", [{ path: "auth.json", mode: 0o600, data: enc(value) }], (await vault.load("ada", "codex")).version));
	const vaulted = async () => {
		const entry = await vault.load("ada", "codex");
		return { version: entry.version, login: JSON.parse(new TextDecoder().decode(entry.files!.find((f) => f.path === "auth.json")!.data)) as Login };
	};

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		const backing = new FakeWorkspaceProvider({ maxConcurrent: 10 });
		backing.register("codex", async (ctx) => {
			runs++;
			running++;
			peak = Math.max(peak, running);
			try {
				let have: Login = JSON.parse(new TextDecoder().decode(await ctx.workspace.readFile(AUTH)));
				if (have.tokens.access_token.startsWith("stale")) {
					await work.beforeRefresh?.();
					if (have.tokens.refresh_token !== openai.valid) {
						openai.refused++;
						return { stdout: codexFixture("expired"), code: 1 };
					}
					openai.served++;
					openai.valid = `R${++openai.issued}`;
					have = login(openai.valid, `fresh-${openai.valid}`, new Date().toISOString());
					await ctx.workspace.writeFile(AUTH, enc(have), 0o600);
				}
				await work.during?.(have);
				await new Promise((resolve) => setTimeout(resolve, work.ms));
				return { stdout: codexFixture("turn"), code: 0 };
			} finally {
				running--;
			}
		});
		agent = new Seeded(backing);
		vault = new ForgeVault(s.db, new LocalEnvelopeCrypto({ keyId: "k", key: randomBytes(32) }));
	});
	afterAll(async () => s.close());

	const start = async (name: string, port = new CliTurnPort({ cli: codex, compute: agent, store: s.store, scheduler: s.scheduler, vault, syncMs: 10, renew: { waitMs: 3000, pollMs: 20 } })) => {
		const { threadId } = await s.forge.start(ada, startReq(name, { harness: "codex" }));
		return { threadId, step: () => s.worker({ compute: agent, turns: { codex: port } }, name).step(threadId) };
	};
	const reset = (o: Partial<typeof openai> = {}) => {
		Object.assign(openai, { valid: "R1", issued: 1, served: 0, refused: 0 }, o);
		running = peak = runs = 0;
		work = { ms: 0 };
	};

	it("runs two threads of one person together, with no one waiting for the other, and leaves the login as it was", async () => {
		reset();
		await setLogin(login("R1", "fresh-R1", "2026-01-01T00:00:00.000Z"));
		const before = await vaulted();
		work = { ms: 0, during: barrier(2) };
		const [a, b] = await Promise.all([start("par-a"), start("par-b")]);
		expect(await Promise.all([a.step(), b.step()])).toEqual(["done", "done"]);
		expect(peak).toBe(2);
		for (const { threadId } of [a, b]) expect(await s.store.get(threadId)).toMatchObject({ state: "idle", stateReason: null });
		// Nothing was refreshed, so nothing was written: the login is the version the runs restored.
		expect(await vaulted()).toEqual(before);
		// No lock was taken for Codex.
		expect(await s.scheduler.acquireLogin("ada", "codex", "probe")).toBe(true);
		await s.scheduler.releaseLogin("ada", "codex", "probe");
	});

	it("survives a rotation race: the run that refreshed second finds the first one's login in the vault and goes on with it, and OpenAI never sees a spent token twice", async () => {
		reset();
		await setLogin(login("R1", "stale-R1", "2026-01-01T00:00:00.000Z"));
		// Both runs start from the same stale login and both try to refresh it. The barrier holds each run at the
		// refresh until both have captured that login, so the collision happens on every machine, not only when a
		// sleep lines the runs up. Whichever is second is refused, and has to find the other's login.
		work = { ms: 250, beforeRefresh: barrier(2) };
		const [a, b] = await Promise.all([start("race-a"), start("race-b")]);
		expect(await Promise.all([a.step(), b.step()])).toEqual(["done", "done"]);
		expect(openai).toMatchObject({ served: 1, refused: 1, valid: "R2" });
		// Three runs of Codex in all: one refreshed, one was refused, and was run again with the login that refresh made.
		expect(runs).toBe(3);
		for (const { threadId } of [a, b]) expect(await s.store.get(threadId)).toMatchObject({ state: "idle", stateReason: null });
		const kept = await vaulted();
		expect(kept.login.tokens).toEqual({ access_token: "fresh-R2", refresh_token: "R2" });
		// The login that stays is the one OpenAI still accepts; and no workspace keeps a copy.
		expect(kept.login.tokens.refresh_token).toBe(openai.valid);
		for (const { threadId } of [a, b]) await expect((await agent.workspace((await s.store.get(threadId))!.workspaceRef)).readFile(AUTH)).rejects.toThrow();
	});

	it("saves a refresh while the run goes on, so a thread that starts then has it, not a spent token", async () => {
		reset();
		await setLogin(login("R1", "stale-R1", "2026-01-01T00:00:00.000Z"));
		const slow = await start("early-a");
		let late: Awaited<ReturnType<typeof start>> | null = null;
		// The first run refreshes, then keeps working. Meanwhile a second thread starts: the vault already has the refresh (a run's copy is saved as the run goes on, not at its end).
		work = {
			ms: 0,
			during: async () => {
				work = { ms: 0 };
				await until(async () => (await vaulted()).login.tokens.refresh_token === "R2");
				late = await start("early-b");
				expect(await late.step()).toBe("done");
			},
		};
		expect(await slow.step()).toBe("done");
		expect(late).not.toBeNull();
		// The second run began with R2 (fresh) and so refreshed nothing and was refused nothing.
		expect(openai).toMatchObject({ served: 1, refused: 0, valid: "R2" });
		expect((await vaulted()).login.tokens.refresh_token).toBe("R2");
	});

	it("puts a login another run refreshed into a running workspace, where Codex's own reload before it refreshes finds it, and doesn't write it back as its own", async () => {
		reset();
		await setLogin(login("R1", "fresh-R1", "2026-01-01T00:00:00.000Z"));
		const t = await start("pull");
		const before = (await vaulted()).version;
		const newer = login("R2", "fresh-R2", "2026-02-01T00:00:00.000Z");
		let seen: Login | null = null;
		work = {
			ms: 0,
			during: async () => {
				await setLogin(newer);
				const readWorkspaceLogin = async () =>
					JSON.parse(new TextDecoder().decode(await (await agent.workspace((await s.store.get(t.threadId))!.workspaceRef)).readFile(AUTH))) as Login;
				await until(async () => (await readWorkspaceLogin()).tokens.refresh_token === newer.tokens.refresh_token);
				seen = await readWorkspaceLogin();
			},
		};
		expect(await t.step()).toBe("done");
		expect(seen).toEqual(newer);
		// The vault was only ever given R2 by the other run: this run's write-back found it unchanged.
		expect((await vaulted()).version).toBe(before + 1);
		expect((await vaulted()).login).toEqual(newer);
	});

	it("refuses a stale write-back: a login another run refreshed later stays in the vault, and one refreshed later than it replaces it", async () => {
		// No steps while the run goes on: only what it writes back at its end.
		const port = new CliTurnPort({ cli: codex, compute: agent, store: s.store, scheduler: s.scheduler, vault, syncMs: 3_600_000 });
		const other = login("R9", "fresh-R9", "2026-06-01T00:00:00.000Z");
		// A run begins from the January login and refreshes it to R2, which it stamps as the test says; while it works, another run saves R9, refreshed in June.
		const settle = async (name: string, stamp: string) => {
			reset();
			await setLogin(login("R1", "stale-R1", "2026-01-01T00:00:00.000Z"));
			const t = await start(name, port);
			work = {
				ms: 0,
				during: async (have) => {
					await (await agent.workspace((await s.store.get(t.threadId))!.workspaceRef)).writeFile(AUTH, enc({ ...have, last_refresh: stamp }), 0o600);
					await setLogin(other);
				},
			};
			expect(await t.step()).toBe("done");
			return (await vaulted()).login;
		};
		// Refreshed in March, before June: the run's write-back is refused, though it was made from the version the vault has moved on from.
		expect(await settle("stale-wb", "2026-03-01T00:00:00.000Z")).toEqual(other);
		// Refreshed in August, after June: it goes over R9.
		expect((await settle("newer-wb", "2026-08-01T00:00:00.000Z")).tokens).toEqual({ access_token: "fresh-R2", refresh_token: "R2" });
	});

	it("still ends the turn login_required when the login really is gone: no newer one in the vault, so nothing is run again", async () => {
		reset();
		// A refresh token OpenAI no longer knows, and no other run to have refreshed it.
		await setLogin(login("R0", "stale-R0", "2026-01-01T00:00:00.000Z"));
		const t = await start("dead-login", new CliTurnPort({ cli: codex, compute: agent, store: s.store, scheduler: s.scheduler, vault, syncMs: 10, renew: { waitMs: 150, pollMs: 20 } }));
		await t.step();
		expect(await s.store.get(t.threadId)).toMatchObject({ state: "waiting_input", stateReason: "login_required" });
		expect(runs).toBe(1);
	});
});

// A person's Muse Code threads share one subscription login. The fake `muse` below does what the real 1.4.28 was seen to do with `auth.json` (docs/coding-muse.md, "Several threads at once"):
// it reads the file once, uses `api_key`, and when the Model API refuses that key mints another from `access_token` and writes the file again; it never refreshes the token. If the access token
// isn't accepted either, the run ends with the message of a login that is no longer valid.
describe("muse threads of one person at once", () => {
	const AUTH = "/workspace/.config/muse/auth.json";
	let s: Awaited<ReturnType<typeof stack>>;
	let agent: Seeded;
	let vault: ForgeVault;
	/** What the Meta account accepts now: one access token, and the API keys it has minted (a mint doesn't revoke the others). */
	const meta = { access: "A1", keys: new Set<string>(), minted: 0, mints: 0, refused: 0 };
	let work: { ms: number; during?: () => Promise<void>; beforeMint?: () => Promise<void> } = { ms: 0 };
	let running = 0;
	let peak = 0;
	let runs = 0;
	const calls: { argv: string[]; env: Record<string, string> }[] = [];
	const enc = (text: string) => new TextEncoder().encode(text);
	type Meta = { access_token: string; refresh_token: string; api_key: string; expires_at: number };
	const parse = (text: string): Meta => (JSON.parse(text) as { providers: { meta: Meta } }).providers.meta;

	/** The person's login in the vault, replaced whatever it was. */
	const setLogin = async (text: string) => void (await vault.save("ada", "muse", [{ path: "muse/auth.json", mode: 0o600, data: enc(text) }], (await vault.load("ada", "muse")).version));
	const vaulted = async () => {
		const entry = await vault.load("ada", "muse");
		return { version: entry.version, text: new TextDecoder().decode(entry.files!.find((f) => f.path === "muse/auth.json")!.data) };
	};
	const workspaceLogin = async (threadId: string) => new TextDecoder().decode(await (await agent.workspace((await s.store.get(threadId))!.workspaceRef)).readFile(AUTH));

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		const backing = new FakeWorkspaceProvider({ maxConcurrent: 20 });
		backing.register("muse", async (ctx) => {
			if (ctx.argv[1] === "usage") return { stdout: "", code: 0 };
			runs++;
			running++;
			peak = Math.max(peak, running);
			calls.push({ argv: ctx.argv, env: ctx.env });
			try {
				const have = parse(new TextDecoder().decode(await ctx.workspace.readFile(AUTH)));
				if (!meta.keys.has(have.api_key)) {
					await work.beforeMint?.();
					if (have.access_token !== meta.access) {
						meta.refused++;
						return { stderr: museFixture("expired"), code: 1 };
					}
					const key = `LLM_1_key${++meta.minted}`;
					meta.keys.add(key);
					meta.mints++;
					await ctx.workspace.writeFile(AUTH, enc(museAuth({ access: have.access_token, refresh: have.refresh_token, expiresAt: have.expires_at, key })), 0o600);
				}
				await work.during?.();
				await new Promise((resolve) => setTimeout(resolve, work.ms));
				return { stdout: museFixture("turn"), code: 0 };
			} finally {
				running--;
			}
		});
		agent = new Seeded(backing);
		vault = new ForgeVault(s.db, new LocalEnvelopeCrypto({ keyId: "k", key: randomBytes(32) }));
	});
	afterAll(async () => s.close());

	const port = (renew = { waitMs: 3000, pollMs: 20 }) => new CliTurnPort({ cli: muse, compute: agent, store: s.store, scheduler: s.scheduler, vault, syncMs: 10, renew });
	const start = async (name: string, p = port()) => {
		const { threadId } = await s.forge.start(ada, startReq(name, { harness: "muse", profile: { providerId: "meta", model: "default" } }));
		return { threadId, step: () => s.worker({ compute: agent, turns: { muse: p } }, name).step(threadId) };
	};
	/** Meta accepts the access token `access` and the keys listed; the vault holds a login with `access` and the first of them. */
	const reset = async (o: { access?: string; keys?: string[]; vault?: { access?: string; key?: string; expiresAt?: number } } = {}) => {
		Object.assign(meta, { access: o.access ?? "A1", keys: new Set(o.keys ?? ["LLM_1_key1"]), minted: 1, mints: 0, refused: 0 });
		running = peak = runs = 0;
		calls.length = 0;
		work = { ms: 0 };
		await setLogin(museAuth({ access: o.vault?.access ?? "A1", key: o.vault?.key ?? "LLM_1_key1", expiresAt: o.vault?.expiresAt }));
	};

	it("runs two threads of one person together, with no lock and no waiting, on the unmodified CLI with contributor mode off, and leaves the login as it was", async () => {
		await reset();
		const before = await vaulted();
		work = { ms: 0, during: barrier(2) };
		const [a, b] = await Promise.all([start("par-a"), start("par-b")]);
		expect(await Promise.all([a.step(), b.step()])).toEqual(["done", "done"]);
		expect(peak).toBe(2);
		for (const { threadId } of [a, b]) expect(await s.store.get(threadId)).toMatchObject({ state: "idle", stateReason: null });
		// Each run has the person's own login and no key of anyone's, and Contributor mode is off on both.
		expect(calls).toHaveLength(2);
		for (const call of calls) {
			expect(call.argv.slice(call.argv.indexOf("--contributor-mode"), call.argv.indexOf("--contributor-mode") + 2)).toEqual(["--contributor-mode", "off"]);
			expect(call.env).toMatchObject({ MUSE_CONTRIBUTOR_MODE: "0" });
			expect(call.env).not.toHaveProperty("META_API_KEY");
		}
		// Nothing was refreshed, so nothing was written; no lock was taken; no workspace keeps a copy.
		expect(await vaulted()).toEqual(before);
		expect(await s.scheduler.acquireLogin("ada", "muse", "probe")).toBe(true);
		await s.scheduler.releaseLogin("ada", "muse", "probe");
		for (const { threadId } of [a, b]) await expect((await agent.workspace((await s.store.get(threadId))!.workspaceRef)).readFile(AUTH)).rejects.toThrow();
	});

	it("lets two runs that both have their key refused each mint another, keeps one login in the vault, and gives the other run that copy", async () => {
		// The vault's key is one Meta no longer accepts; both runs mint, together. The barrier holds each run at
		// the mint until both have captured the refused key, so both mint on every machine, not only when a sleep
		// lines them up.
		await reset({ keys: [] });
		work = { ms: 250, beforeMint: barrier(2) };
		const [a, b] = await Promise.all([start("mint-a"), start("mint-b")]);
		expect(await Promise.all([a.step(), b.step()])).toEqual(["done", "done"]);
		expect(meta).toMatchObject({ mints: 2, refused: 0 });
		for (const { threadId } of [a, b]) expect(await s.store.get(threadId)).toMatchObject({ state: "idle", stateReason: null });
		// One of the two minted keys is kept, over the same sign-in: the token the person signed in with is untouched.
		const kept = parse((await vaulted()).text);
		expect(["LLM_1_key2", "LLM_1_key3"]).toContain(kept.api_key);
		expect(kept).toMatchObject({ access_token: "A1", refresh_token: "R1" });
		expect(meta.keys.has(kept.api_key)).toBe(true);
	});

	it("puts a sign-in the person made meanwhile into a running workspace, and doesn't write it back as the run's own", async () => {
		await reset();
		const t = await start("pull");
		const before = (await vaulted()).version;
		const again = museAuth({ access: "A2", refresh: "R2", key: "LLM_1_key9", expiresAt: 1799999999 });
		let seen = "";
		work = {
			ms: 0,
			during: async () => {
				await setLogin(again);
				await until(async () => (await workspaceLogin(t.threadId)) === again);
				seen = await workspaceLogin(t.threadId);
			},
		};
		expect(await t.step()).toBe("done");
		expect(seen).toBe(again);
		expect(await vaulted()).toEqual({ version: before + 1, text: again });
	});

	it("goes on with the sign-in a person made again when its own was refused, instead of failing the turn", async () => {
		// Meta accepts only the new sign-in (A2); the vault still holds the old one, which the run is given.
		await reset({ access: "A2", keys: [] });
		const t = await start("renew");
		const again = museAuth({ access: "A2", refresh: "R2", key: "LLM_1_key0", expiresAt: 1799999999 });
		// The person signs in again after the first run has read the old login from the workspace and right
		// before Meta refuses it, so the runner picks up the renewed login without relying on a timer race.
		work = {
			ms: 0,
			beforeMint: async () => {
				if (runs === 1) await setLogin(again);
			},
		};
		expect(await t.step()).toBe("done");
		// The first run was refused, the second minted a key from the new token.
		expect(meta).toMatchObject({ refused: 1, mints: 1 });
		expect(runs).toBe(2);
		expect(await s.store.get(t.threadId)).toMatchObject({ state: "idle", stateReason: null });
		expect(parse((await vaulted()).text)).toMatchObject({ access_token: "A2", refresh_token: "R2", api_key: "LLM_1_key2" });
	});

	it("still ends the turn login_required when the sign-in really is gone: nothing newer in the vault, nothing run again", async () => {
		await reset({ access: "A2", keys: [] });
		const t = await start("dead", port({ waitMs: 150, pollMs: 20 }));
		await t.step();
		expect(await s.store.get(t.threadId)).toMatchObject({ state: "waiting_input", stateReason: "login_required" });
		expect(runs).toBe(1);
		// The login the person has is left as it was.
		expect(parse((await vaulted()).text)).toMatchObject({ access_token: "A1" });
	});
});

// A person's Antigravity threads share one Google login. `agy` rewrites its token file in place and two processes that refresh together have left it as `{"token":null}` (antigravity-cli#2098), so each run has
// a copy of its own and the vault keeps the copies in step. The fake `agy` below does what the real 1.5.26 was seen to do (docs/coding-antigravity.md, "Several threads at once"): it reads the token file
// once, refreshes an expired token with its refresh token and writes the result over the file in place, and with a refresh token Google refuses it ends the turn as signed out.
describe("antigravity threads of one person at once", () => {
	const TOKEN = "/workspace/.gemini/antigravity-cli/antigravity-oauth-token";
	const PATH = "antigravity-cli/antigravity-oauth-token";
	const NOW = Date.parse("2026-12-10T21:00:00Z");
	/** The expiry of the `n`th access token Google issued: an hour after the refresh, so later refreshes expire later. */
	const expiryOf = (n: number) => new Date(NOW + 3_600_000 + n * 60_000).toISOString().replace("Z", "000000Z");
	const STALE = "2026-12-10T20:00:00.000000000Z";
	let s: Awaited<ReturnType<typeof stack>>;
	let agent: Seeded;
	let vault: ForgeVault;
	/** The refresh token Google accepts now, whether it rotates, and how many refreshes it has served and refused. */
	const google = { refresh: "gr-1", rotate: false, issued: 0, served: 0, refused: 0 };
	let work: { ms: number; during?: (write: (text: string) => Promise<void>) => Promise<void>; beforeRefresh?: () => Promise<void> } = { ms: 0 };
	let running = 0;
	let peak = 0;
	let runs = 0;
	const enc = (text: string) => new TextEncoder().encode(text);
	const parse = (text: string) => (JSON.parse(text) as { token: { access_token: string; refresh_token: string; expiry: string } }).token;

	/** The person's login in the vault, replaced whatever it was (its settings stay). */
	const setLogin = async (text: string) => void (await vault.save("ada", "antigravity", [{ path: PATH, mode: 0o600, data: enc(text) }], (await vault.load("ada", "antigravity")).version));
	const vaulted = async () => {
		const entry = await vault.load("ada", "antigravity");
		return { version: entry.version, text: new TextDecoder().decode(entry.files!.find((f) => f.path === PATH)!.data) };
	};
	const workspaceLogin = async (threadId: string) => new TextDecoder().decode(await (await agent.workspace((await s.store.get(threadId))!.workspaceRef)).readFile(TOKEN));

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		const backing = new FakeWorkspaceProvider({ maxConcurrent: 20 });
		// Through `sh` like the single-thread fake above: the wrapper links $HOME at the restored directory, and this fake is agy itself.
		const agy = async (ctx: { argv: string[]; workspace: any }) => {
			if (!ctx.argv.includes("agy")) return { stdout: "", code: 0 };
			if (ctx.argv.includes("usage")) return { stdout: "", code: 0 };
			runs++;
			running++;
			peak = Math.max(peak, running);
			try {
				const have = parse(new TextDecoder().decode(await ctx.workspace.readFile(TOKEN)));
				if (Date.parse(have.expiry) <= NOW) {
					await work.beforeRefresh?.();
					if (have.refresh_token !== google.refresh) {
						google.refused++;
						return { stdout: antigravityFixture("unauth"), code: 1 };
					}
					google.served++;
					const n = ++google.issued;
					if (google.rotate) google.refresh = `gr-${n + 1}`;
					await ctx.workspace.writeFile(TOKEN, enc(antigravityToken({ access: `ga-${n + 1}`, refresh: google.rotate ? google.refresh : have.refresh_token, expiry: expiryOf(n) })), 0o600);
				}
				await work.during?.((text) => ctx.workspace.writeFile(TOKEN, enc(text), 0o600));
				await new Promise((resolve) => setTimeout(resolve, work.ms));
				return { stdout: antigravityFixture("turn"), code: 0 };
			} finally {
				running--;
			}
		};
		backing.register("sh", agy as never);
		backing.register("/bin/sh", agy as never);
		agent = new Seeded(backing);
		vault = new ForgeVault(s.db, new LocalEnvelopeCrypto({ keyId: "k", key: randomBytes(32) }));
	});
	afterAll(async () => s.close());

	const port = (o: { syncMs?: number; renew?: { waitMs: number; pollMs: number } } = {}) => new CliTurnPort({ cli: antigravity, compute: agent, store: s.store, scheduler: s.scheduler, vault, syncMs: o.syncMs ?? 10, renew: o.renew ?? { waitMs: 3000, pollMs: 20 } });
	const start = async (name: string, p = port()) => {
		const { threadId } = await s.forge.start(ada, startReq(name, { harness: "antigravity", profile: { providerId: "antigravity", model: "default" } }));
		return { threadId, step: () => s.worker({ compute: agent, turns: { antigravity: p } }, name).step(threadId) };
	};
	const reset = async (token: string, o: { rotate?: boolean } = {}) => {
		Object.assign(google, { refresh: "gr-1", rotate: o.rotate ?? false, issued: 0, served: 0, refused: 0 });
		running = peak = runs = 0;
		work = { ms: 0 };
		await setLogin(token);
	};

	it("runs two threads of one person together, with no lock and no waiting, and leaves the login as it was", async () => {
		await reset(antigravityToken({ expiry: expiryOf(0) }));
		const before = await vaulted();
		work = { ms: 0, during: barrier(2) };
		const [a, b] = await Promise.all([start("agy-par-a"), start("agy-par-b")]);
		expect(await Promise.all([a.step(), b.step()])).toEqual(["done", "done"]);
		expect(peak).toBe(2);
		for (const { threadId } of [a, b]) expect(await s.store.get(threadId)).toMatchObject({ state: "idle", stateReason: null });
		expect(await vaulted()).toEqual(before);
		expect(await s.scheduler.acquireLogin("ada", "antigravity", "probe")).toBe(true);
		await s.scheduler.releaseLogin("ada", "antigravity", "probe");
		for (const { threadId } of [a, b]) await expect((await agent.workspace((await s.store.get(threadId))!.workspaceRef)).readFile(TOKEN)).rejects.toThrow();
	});

	it("lets two runs refresh the same expired token together, each in its own file, and keeps the refresh that expires later", async () => {
		await reset(antigravityToken({ expiry: STALE }));
		// Each run is held until both have the ended token, or one could restore the other's refresh and have nothing to do.
		work = { ms: 250, beforeRefresh: barrier(2) };
		const [a, b] = await Promise.all([start("agy-both-a"), start("agy-both-b")]);
		expect(await Promise.all([a.step(), b.step()])).toEqual(["done", "done"]);
		expect(google).toMatchObject({ served: 2, refused: 0 });
		// Google issued two access tokens; the one that lasts longer is the one that stays, whichever run saved first, and the refresh token is as it was.
		expect(parse((await vaulted()).text)).toEqual({ access_token: "ga-3", token_type: "Bearer", refresh_token: "gr-1", expiry: expiryOf(2), expires_in: 3600 });
	});

	it("goes on with the vault's login when a rotated refresh token was spent by the other run, and Google never sees a spent token twice", async () => {
		await reset(antigravityToken({ expiry: STALE }), { rotate: true });
		// Both runs start from the same stale login; Google rotates the refresh token, so whichever is second is
		// refused, and has to find the other's login. The barrier holds each run at the refresh until both have
		// captured that login, so the collision happens on every machine, not only when a sleep lines them up.
		work = { ms: 250, beforeRefresh: barrier(2) };
		const [a, b] = await Promise.all([start("agy-rot-a"), start("agy-rot-b")]);
		expect(await Promise.all([a.step(), b.step()])).toEqual(["done", "done"]);
		expect(google).toMatchObject({ served: 1, refused: 1, refresh: "gr-2" });
		// One refresh, one refusal, and the refused run run again with the login that refresh made.
		expect(runs).toBe(3);
		expect(parse((await vaulted()).text)).toMatchObject({ access_token: "ga-2", refresh_token: "gr-2" });
	});

	it("never keeps a null or cut-off token: one the CLI left in the workspace is put right from the vault while it runs, and the vault's login stays", async () => {
		const good = antigravityToken({ expiry: expiryOf(0) });
		await reset(good);
		const before = await vaulted();
		const t = await start("agy-null");
		let seen = "";
		work = {
			ms: 0,
			during: async (write) => {
				// What #2098 leaves, written in place; the run goes on, and the next sync finds it still so a moment later.
				await write('{"token":null}');
				await until(async () => (await workspaceLogin(t.threadId)) === good);
				seen = await workspaceLogin(t.threadId);
			},
		};
		expect(await t.step()).toBe("done");
		expect(seen).toBe(good);
		expect(await vaulted()).toEqual(before);
	});

	it("refuses to write back a token the CLI left null or cut off, and leaves the last good one in the vault", async () => {
		const good = antigravityToken({ expiry: expiryOf(0) });
		const whole = antigravityToken({ access: "ga-9", expiry: expiryOf(9) });
		for (const [name, bad] of [["null", '{"token":null}'], ["empty", ""], ["cut off", whole.slice(0, 60)], ["no method", '{"token":{"access_token":"x"}}']] as const) {
			await reset(good);
			const before = await vaulted();
			// No sync step before the end: only the write-back at the turn's end sees what the run left.
			const t = await start(`agy-bad-${name}`, port({ syncMs: 3_600_000 }));
			work = { ms: 0, during: (write) => write(bad) };
			expect(await t.step()).toBe("done");
			expect(await vaulted(), name).toEqual(before);
		}
	});

	it("doesn't take a token being written in place for a broken one: it is read again a moment later, and the whole one is saved", async () => {
		await reset(antigravityToken({ expiry: expiryOf(0) }));
		const t = await start("agy-inplace");
		const next = antigravityToken({ access: "ga-7", expiry: expiryOf(7) });
		let midWrite = "";
		work = {
			ms: 0,
			during: async (write) => {
				// Truncated first, written a moment after, as `agy` does.
				await write("");
				await new Promise((resolve) => setTimeout(resolve, 40));
				// Several sync steps have gone by, and none has put anything over what the CLI is writing.
				midWrite = await workspaceLogin(t.threadId);
				await new Promise((resolve) => setTimeout(resolve, 40));
				await write(next);
				await until(async () => (await vaulted()).text === next);
			},
		};
		expect(await t.step()).toBe("done");
		expect(midWrite).toBe("");
		expect((await vaulted()).text).toBe(next);
	});

	it("refuses a stale write-back: a login another run refreshed later stays in the vault, and one refreshed later than it replaces it", async () => {
		const other = antigravityToken({ access: "ga-other", refresh: "gr-other", expiry: expiryOf(5) });
		const settle = async (name: string, expiry: string) => {
			await reset(antigravityToken({ expiry: STALE }));
			// No sync step: only what the run writes back, from the version it restored, which another run has moved on from.
			const t = await start(name, port({ syncMs: 3_600_000 }));
			work = {
				ms: 0,
				during: async (write) => {
					await write(antigravityToken({ access: "ga-mine", expiry }));
					await setLogin(other);
				},
			};
			expect(await t.step()).toBe("done");
			return parse((await vaulted()).text);
		};
		// Mine expires before the other's: refused.
		expect(await settle("agy-stale", expiryOf(3))).toMatchObject({ access_token: "ga-other" });
		// Mine expires after it: it goes over the other's.
		expect(await settle("agy-newer", expiryOf(8))).toMatchObject({ access_token: "ga-mine" });
	});
});

// A person's Claude Code threads share one subscription login. The fake `claude` below does what the real 2.1.311 was seen to do (docs/coding-claude-code.md, "Several threads at once"):
// it writes `.claude.json` as it starts, refreshes a login whose access token has ended, and when Anthropic refuses the refresh token as spent it blanks both tokens in its file and fails.
describe("claude-code threads of one person at once", () => {
	const AUTH = "/workspace/.claude/.credentials.json";
	const STATE = "/workspace/.claude/.claude.json";
	let s: Awaited<ReturnType<typeof stack>>;
	let agent: Seeded;
	let vault: ForgeVault;
	/** The refresh token Anthropic accepts now, and how many refreshes it has served and refused. */
	const anthropic = { valid: "rt-1", issued: 1, served: 0, refused: 0 };
	let work: { ms: number; beforeRefresh?: () => Promise<void>; during?: () => Promise<void> } = { ms: 0 };
	let running = 0;
	let peak = 0;
	const calls: string[][] = [];
	const enc = (text: string) => new TextEncoder().encode(text);
	const dec = (data: Uint8Array) => new TextDecoder().decode(data);
	type Oauth = { accessToken: string; refreshToken: string; expiresAt: number };
	const parse = (text: string) => (JSON.parse(text) as { claudeAiOauth: Oauth }).claudeAiOauth;

	const PAST = Date.parse("2026-01-01T00:00:00Z");
	/** When the `n`th access token ends: far ahead, and later for a later refresh. */
	const endOf = (n: number) => Date.now() + 8 * 3_600_000 + n * 60_000;
	const login = (n: number, expiresAt = endOf(n)) => claudeCredentials({ access: `at-${n}`, refresh: `rt-${n}`, expiresAt });
	/** A login whose access token has ended, so the CLI refreshes it. */
	const stale = login(1, PAST);

	/** The person's login in the vault, replaced whatever it was, with what the CLI keeps beside it. */
	const setLogin = async (credentials: string, state = "{}") =>
		void (await vault.save("ada", "claude-code", [{ path: ".credentials.json", mode: 0o600, data: enc(credentials) }, { path: ".claude.json", mode: 0o600, data: enc(state) }], (await vault.load("ada", "claude-code")).version));
	const vaulted = async () => {
		const entry = await vault.load("ada", "claude-code");
		const text = (path: string) => dec(entry.files!.find((f) => f.path === path)!.data);
		return { version: entry.version, login: parse(text(".credentials.json")), state: text(".claude.json") };
	};
	const workspaceOf = async (threadId: string) => agent.workspace((await s.store.get(threadId))!.workspaceRef);

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		const backing = new FakeWorkspaceProvider({ maxConcurrent: 20 });
		backing.register("claude", async (ctx) => {
			calls.push(ctx.argv);
			const call = calls.length;
			running++;
			peak = Math.max(peak, running);
			try {
				await ctx.workspace.writeFile(STATE, enc(`{"startedBy":${call}}`), 0o600);
				const have = parse(dec(await ctx.workspace.readFile(AUTH)));
				if (have.expiresAt <= Date.now()) {
					await work.beforeRefresh?.();
					if (have.refreshToken !== anthropic.valid) {
						anthropic.refused++;
						await ctx.workspace.writeFile(AUTH, enc(claudeCredentials({ access: "", refresh: "", expiresAt: 0 })), 0o600);
						return { stdout: claudeFixture("expired"), code: 1 };
					}
					anthropic.served++;
					const n = ++anthropic.issued;
					anthropic.valid = `rt-${n}`;
					await ctx.workspace.writeFile(AUTH, enc(login(n)), 0o600);
				}
				await work.during?.();
				await pause(work.ms);
				return { stdout: claudeFixture("turn"), code: 0 };
			} finally {
				running--;
			}
		});
		agent = new Seeded(backing);
		vault = new ForgeVault(s.db, new LocalEnvelopeCrypto({ keyId: "k", key: randomBytes(32) }));
	});
	afterAll(async () => s.close());

	const port = (o: { syncMs?: number; renew?: { waitMs: number; pollMs: number } } = {}) => new CliTurnPort({ cli: claudeCode, compute: agent, store: s.store, scheduler: s.scheduler, vault, syncMs: o.syncMs ?? 10, renew: o.renew ?? { waitMs: 3000, pollMs: 20 } });
	const start = async (name: string, p = port()) => {
		const { threadId } = await s.forge.start(ada, startReq(name, { harness: "claude-code" }));
		return { threadId, step: () => s.worker({ compute: agent, turns: { "claude-code": p } }, name).step(threadId) };
	};
	const reset = async (credentials: string, o: Partial<typeof anthropic> = {}) => {
		Object.assign(anthropic, { valid: "rt-1", issued: 1, served: 0, refused: 0 }, o);
		running = peak = 0;
		calls.length = 0;
		work = { ms: 0 };
		await setLogin(credentials);
	};

	it("runs two threads of one person together, with no lock and no waiting, and leaves the login as it was", async () => {
		await reset(login(1));
		const before = (await vaulted()).login;
		work = { ms: 0, during: barrier(2) };
		const [a, b] = await Promise.all([start("cc-par-a"), start("cc-par-b")]);
		expect(await Promise.all([a.step(), b.step()])).toEqual(["done", "done"]);
		expect(peak).toBe(2);
		for (const { threadId } of [a, b]) expect(await s.store.get(threadId)).toMatchObject({ state: "idle", stateReason: null });
		expect((await vaulted()).login).toEqual(before);
		expect(await s.scheduler.acquireLogin("ada", "claude-code", "probe")).toBe(true);
		await s.scheduler.releaseLogin("ada", "claude-code", "probe");
		for (const { threadId } of [a, b]) await expect((await workspaceOf(threadId)).readFile(AUTH)).rejects.toThrow();
	});

	it("survives a rotation race: the refused run's blanked file is never saved, and it resumes its session with the other run's login", async () => {
		await reset(stale);
		// Both runs hold the same ended login at the refresh, so one of them is refused on every machine.
		work = { ms: 250, beforeRefresh: barrier(2) };
		const [a, b] = await Promise.all([start("cc-race-a"), start("cc-race-b")]);
		expect(await Promise.all([a.step(), b.step()])).toEqual(["done", "done"]);
		expect(anthropic).toMatchObject({ served: 1, refused: 1, valid: "rt-2" });
		expect(calls).toHaveLength(3);
		expect(calls[2]).toEqual(expect.arrayContaining(["--resume", CLAUDE_SESSION]));
		for (const { threadId } of [a, b]) expect(await s.store.get(threadId)).toMatchObject({ state: "idle", stateReason: null });
		expect((await vaulted()).login).toMatchObject({ accessToken: "at-2", refreshToken: "rt-2" });
	});

	it("goes on with the other run's login when a step had already put it in the workspace before the refusal", async () => {
		await reset(stale, { valid: "rt-2", issued: 2 });
		const t = await start("cc-pulled");
		let pulled = "";
		work = {
			ms: 0,
			// The CLI holds the ended login in memory. The run that spent its token saves the next one, a step puts it here, and only then is this refresh refused.
			beforeRefresh: async () => {
				await setLogin(login(2));
				const ws = await workspaceOf(t.threadId);
				const held = async () => parse(dec(await ws.readFile(AUTH))).refreshToken;
				await until(async () => (await held()) === "rt-2");
				pulled = await held();
			},
		};
		expect(await t.step()).toBe("done");
		expect(pulled).toBe("rt-2");
		expect(calls).toHaveLength(2);
		expect(await s.store.get(t.threadId)).toMatchObject({ state: "idle", stateReason: null });
		expect((await vaulted()).login.refreshToken).toBe("rt-2");
	});

	it("saves a refresh while the run goes on, so a thread that starts then has it, not a spent token", async () => {
		await reset(stale);
		const slow = await start("cc-early-a");
		let late = "";
		work = {
			ms: 0,
			during: async () => {
				work = { ms: 0 };
				await until(async () => (await vaulted()).login.refreshToken === "rt-2");
				const next = await start("cc-early-b");
				late = await next.step();
			},
		};
		expect(await slow.step()).toBe("done");
		expect(late).toBe("done");
		expect(anthropic).toMatchObject({ served: 1, refused: 0, valid: "rt-2" });
		expect((await vaulted()).login.refreshToken).toBe("rt-2");
	});

	it("moves only the login between running workspaces: what a CLI keeps beside it is saved at its turn's end and is never written over another run's", async () => {
		await reset(login(1));
		const t = await start("cc-state");
		const before = (await vaulted()).version;
		let midRun: number | null = null;
		let seen: { login: string; state: string } | null = null;
		work = {
			ms: 0,
			during: async () => {
				await pause(100);
				// The CLI rewrote `.claude.json` as it started, with the login untouched: no step saved that.
				midRun = (await vaulted()).version;
				// Another run refreshes, and keeps its own `.claude.json` beside the new login.
				await setLogin(login(2), '{"startedBy":"another"}');
				const ws = await workspaceOf(t.threadId);
				await until(async () => parse(dec(await ws.readFile(AUTH))).refreshToken === "rt-2");
				seen = { login: parse(dec(await ws.readFile(AUTH))).refreshToken, state: dec(await ws.readFile(STATE)) };
			},
		};
		expect(await t.step()).toBe("done");
		expect(midRun).toBe(before);
		expect(seen).toEqual({ login: "rt-2", state: '{"startedBy":1}' });
		// The write-back keeps the newer login and this run's state.
		expect(await vaulted()).toMatchObject({ login: { refreshToken: "rt-2" }, state: '{"startedBy":1}' });
	});

	it("refuses a stale write-back: a login another run refreshed later stays in the vault, and one refreshed later than it replaces it", async () => {
		const settle = async (name: string, mine: number) => {
			await reset(login(1));
			// No step before the end: only the write-back sees the two logins.
			const t = await start(name, port({ syncMs: 3_600_000 }));
			work = {
				ms: 0,
				during: async () => {
					await setLogin(login(9, endOf(5)));
					await (await workspaceOf(t.threadId)).writeFile(AUTH, enc(login(mine, endOf(mine))), 0o600);
				},
			};
			expect(await t.step()).toBe("done");
			return (await vaulted()).login.refreshToken;
		};
		expect(await settle("cc-stale", 3)).toBe("rt-9");
		expect(await settle("cc-newer", 8)).toBe("rt-8");
	});

	it("ends the turn login_required when the login really is gone, and keeps the blanked file out of the vault", async () => {
		await reset(stale, { valid: "rt-9" });
		const t = await start("cc-dead", port({ renew: { waitMs: 150, pollMs: 20 } }));
		await t.step();
		expect(await s.store.get(t.threadId)).toMatchObject({ state: "waiting_input", stateReason: "login_required" });
		expect(calls).toHaveLength(1);
		expect((await vaulted()).login).toMatchObject({ accessToken: "at-1", refreshToken: "rt-1" });
		await expect((await workspaceOf(t.threadId)).readFile(AUTH)).rejects.toThrow();
	});
});

// The readings a subscription harness's probe takes around a turn: what the turn consumed is recorded on
// its model_call, the last reading is the person's cached one, and a turn that ran alongside another of
// the person's on the same harness says so.
describe("subscription quota remembered around a turn", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let agent: Seeded;
	let vault: ForgeVault;
	/** The five-hour percentages the fake CLI answers its usage readings with, in order. */
	let readings: number[] = [];
	/** Set while a turn runs: a run row to leave behind, overlapping it. */
	let overlapWith: string | null = null;

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		const backing = new FakeWorkspaceProvider({ maxConcurrent: 5 });
		backing.register("muse", async (ctx) => {
			if (ctx.argv[1] === "usage") {
				const usedPercent = readings.shift() ?? 0;
				return { stdout: `${JSON.stringify({ allowance: { tier: "pro", window: { usedPercent, resetsAtMs: Date.parse("2026-12-12T15:00:00.000Z") }, weekly: { usedPercent: usedPercent / 2, resetsAtMs: Date.parse("2026-12-15T00:00:00.000Z") } } })}\n`, code: 0 };
			}
			if (overlapWith) {
				await s.pool.query("insert into pim_forge.forge_harness_runs (thread_id, operation_id, harness, status) values ($1, 'other', 'muse', 'running')", [overlapWith]);
				overlapWith = null;
			}
			return { stdout: museFixture("turn"), code: 0 };
		});
		agent = new Seeded(backing);
		vault = new ForgeVault(s.db, new LocalEnvelopeCrypto({ keyId: "k", key: randomBytes(32) }));
		await vault.save("ada", "muse", [{ path: "muse/auth.json", mode: 0o600, data: new TextEncoder().encode(museAuth()) }], 0);
	});
	afterAll(async () => s.close());

	const step = async (name: string) => {
		const { threadId } = await s.forge.start(ada, startReq(name, { harness: "muse", profile: { providerId: "meta", model: "default" } }));
		const w = s.worker({ compute: agent, turns: { muse: new CliTurnPort({ cli: muse, compute: agent, store: s.store, scheduler: s.scheduler, vault }) } });
		await w.step(threadId);
		expect((await s.store.get(threadId))!.state).toBe("idle");
		return threadId;
	};
	const lastCall = async (threadId: string) => (await s.store.events(threadId, { kind: "model_call" })).at(-1)!;

	it("records what the turn consumed, caches the later reading, and reports both on the thread", async () => {
		readings = [10, 14];
		const threadId = await step("quota-1");
		const call = await lastCall(threadId);
		expect(call.data).toMatchObject({
			via: "harness",
			sharedOverlap: false,
			quotaBefore: { buckets: [{ id: "5h", usedPercent: 10 }, { id: "weekly", usedPercent: 5 }] },
			quotaAfter: { buckets: [{ id: "5h", usedPercent: 14 }, { id: "weekly", usedPercent: 7 }] },
			quotaDelta: { harness: "muse", sharedOverlap: false, buckets: [{ id: "5h", usedPercent: 4 }, { id: "weekly", usedPercent: 2 }] },
		});
		expect((await loadHarnessQuota(s.db, "ada", "muse"))?.buckets[0]).toMatchObject({ id: "5h", usedPercent: 14 });
		const view = await s.forge.status(ada, threadId);
		expect(view.quota?.buckets[0]).toMatchObject({ id: "5h", usedPercent: 14 });
		expect(view.lastQuotaDelta?.buckets[0]).toMatchObject({ id: "5h", usedPercent: 4 });
	});

	it("marks the consumption shared when another of the person's turns on the harness overlapped it", async () => {
		readings = [20, 30];
		const { threadId: other } = await s.forge.start(ada, startReq("quota-other", { harness: "muse", profile: { providerId: "meta", model: "default" } }));
		overlapWith = other;
		const threadId = await step("quota-2");
		const call = await lastCall(threadId);
		expect(call.data).toMatchObject({ sharedOverlap: true, quotaDelta: { sharedOverlap: true, buckets: [{ id: "5h", usedPercent: 10 }, { id: "weekly", usedPercent: 5 }] } });
		await s.pool.query("delete from pim_forge.forge_harness_runs where operation_id = 'other'");
	});
});
