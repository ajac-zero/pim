// The other two vendor CLIs through the same real runner: Codex (a subscription login, tokens but no dollars) and Mistral Vibe (an API key, a run's cost from its export.json).
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codex } from "@pim/coding/harness/codex";
import { mistralVibe } from "@pim/coding/harness/vibe";
import { codexFixture, CODEX_SESSION } from "@pim/coding/support/codex";
import { vibeExport, vibeOutput, VIBE_SESSION } from "@pim/coding/support/vibe";
import { FakeWorkspaceProvider } from "@pim/coding/workspace/fake";
import { CliTurnPort } from "../src/cli-port";
import { ForgeVault, LocalEnvelopeCrypto } from "../src/vault";
import { Seeded } from "./seeded";
import { ada, startReq, stack } from "./stack";

describe("codex and mistral-vibe turns", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let agent: Seeded;
	let vault: ForgeVault;
	let codexFailure: string | null = null;
	const argv: Record<string, string[][]> = { codex: [], vibe: [] };
	const env: Record<string, Record<string, string>[]> = { vibe: [] };

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		const backing = new FakeWorkspaceProvider({ maxConcurrent: 20 });
		backing.register("codex", async (ctx) => {
			argv.codex!.push(ctx.argv);
			if (codexFailure) return { stdout: [JSON.stringify({ type: "thread.started", thread_id: CODEX_SESSION }), JSON.stringify({ type: "turn.failed", error: { message: codexFailure } })].join("\n") + "\n", code: 1 };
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

	const run = (cli: typeof codex | typeof mistralVibe) => s.worker({ retryDelayMs: 0, compute: agent, turns: { [cli.id]: new CliTurnPort({ cli, compute: agent, store: s.store, scheduler: s.scheduler, vault }) } });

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
	});

	it.each((["steer", "continue"] as const).flatMap((action) => [
		{ action, reason: "provider_quota", error: "You've hit your usage limit. Your quota resets tomorrow." },
		{ action, reason: "rate_limit", error: "HTTP 429: too many requests" },
		{ action, reason: "error", error: "Provider unavailable: HTTP 503" },
	]))("Codex $reason failure: $action keeps the workspace, branch, history and vendor session", async ({ action, reason, error }) => {
		const { threadId } = await s.forge.start(ada, startReq(`codex-retry-${reason}-${action}`, { harness: "codex" }));
		const w = run(codex);
		codexFailure = error;
		try {
			await w.step(threadId);
		} finally {
			codexFailure = null;
		}
		const failed = (await s.store.get(threadId))!;
		expect(failed).toMatchObject({ state: "failed", stateReason: reason });
		expect(failed.stateDetail).toContain(error);
		const ws = await agent.workspace(failed.workspaceRef);
		await ws.writeFile("/workspace/repo/unfinished.txt", new TextEncoder().encode("keep this work"));
		const before = (await s.forge.transcript(ada, threadId)).events;
		const operationId = `codex-manual-retry-${reason}-${action}`;
		const retry = () => action === "steer"
			? s.forge.steer(ada, threadId, "Continue where you left off.", operationId)
			: s.forge.continueThread(ada, threadId, operationId);
		expect(await retry()).toEqual({ queued: true });
		expect(await retry()).toEqual({ queued: false });
		await w.step(threadId);
		const resumed = (await s.store.get(threadId))!;
		expect(resumed).toMatchObject({ state: "idle", workspaceRef: failed.workspaceRef, branch: failed.branch });
		expect(new TextDecoder().decode(await ws.readFile("/workspace/repo/unfinished.txt"))).toBe("keep this work");
		expect(argv.codex!.at(-1)).toEqual(expect.arrayContaining(["resume", CODEX_SESSION]));
		expect((await s.forge.transcript(ada, threadId)).events.slice(0, before.length)).toEqual(before);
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
