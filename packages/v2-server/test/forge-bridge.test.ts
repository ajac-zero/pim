import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeOrbClient } from "@pim/coding/orb/fake";
import { projectEntries } from "@pim/shared/transcript";
import { Authz, type Actor } from "@pim/v2-forge/authz";
import type { Db as ForgeDb } from "@pim/v2-forge/db";
import { Forge } from "@pim/v2-forge/forge";
import { MemoryObjects } from "@pim/v2-forge/ports";
import { ForgeScheduler } from "@pim/v2-forge/scheduler";
import { ForgeStore } from "@pim/v2-forge/store";
import { Credentials } from "@pim/v2-forge/tokens";
import { keepDiff, MAX_DIFF_CHARS } from "@pim/v2-forge/checkpoint";
import { connect } from "@pim/v2-app/db";
import { Usage } from "@pim/v2-app/usage";
import { Projector } from "@pim/v2-live/projections/projector";
import { sidebarPage, transcriptPage } from "@pim/v2-live/projections/snapshots";
import { combineSources, forgeOutboxSource, forgePartitionId } from "../src/forge-source.ts";
import { deliverCosts } from "../src/deliveries.ts";
import { deliverForgeWakes } from "../src/forge-wakes.ts";
import { runtimeOutboxSource } from "../src/runtime-source.ts";
import { assembleForge } from "../src/forge-assembly.ts";
import { readTranscript, textOf, waitFor } from "../../v2-runtime/test/support/rig.ts";
import { createStack, type Stack } from "./support/stack.ts";
import { ADA, createTurnRig, fauxAssistantMessage } from "./support/turn.ts";

const REPO = "https://github.com/acme/app";
const ada: Actor = { ownerId: ADA, role: "member" };

describe("Forge's outbox joined to the runtime's inbox and to Live", () => {
	let stack: Stack;
	let rig: Awaited<ReturnType<typeof createTurnRig>>;
	let forge: Forge;
	let store: ForgeStore;
	let projector: Projector;
	let chat: string;
	const unroutable: string[] = [];
	const forgeDb = () => stack.admin as unknown as ForgeDb;

	beforeAll(async () => {
		stack = await createStack();
		rig = await createTurnRig(stack);
		store = new ForgeStore(forgeDb());
		const authz = new Authz(forgeDb());
		const scheduler = new ForgeScheduler(forgeDb(), store, Date.now);
		await scheduler.upsertPool({ poolId: "default", provider: "local", size: 50 });
		for (const owner of [ADA, "ada"]) for (const p of ["coding:start"] as const) await authz.grant({ subjectType: "user", subjectId: owner, permission: p, grantedBy: "admin" });
		forge = new Forge({ db: forgeDb(), store, authz, scheduler, credentials: new Credentials(forgeDb(), "test-signing-key", Date.now), git: {} as never, objects: new MemoryObjects(), orbs: () => new FakeOrbClient(), compute: {} as never, ampConfigured: false });
		projector = new Projector(stack.live, { source: combineSources(runtimeOutboxSource(stack.live), forgeOutboxSource(stack.live)) });
		rig.faux.setResponses([fauxAssistantMessage("Hello, Ada.")]);
		await rig.submit("c0", "hi");
		chat = await waitFor("the chat's public id", () => rig.chatId());
	});
	afterAll(async () => {
		await rig?.runner.stop();
		await stack?.drop();
	});

	const wakes = () => deliverForgeWakes({ forge, forgeDb: forgeDb(), runtime: stack.runtime, inbox: rig.runner.inbox, onUnroutable: (id, why) => unroutable.push(`${id}: ${why}`) });

	it("assembles credential-free Forge processes and reads persisted and checkpoint-relative diffs without OpenShell or a git host", async () => {
		const isolated = await createStack();
		const db = new pg.Pool({ connectionString: isolated.url("forge"), max: 2 });
		const objects = new MemoryObjects();
		const gateway = { PIM_OPENSHELL_GATEWAY: "https://unreachable.invalid:8080" };
		const certs = { PIM_OPENSHELL_CA: "/not-mounted/ca", PIM_OPENSHELL_CERT: "/not-mounted/cert", PIM_OPENSHELL_KEY: "/not-mounted/key" };
		const dir = mkdtempSync(join(tmpdir(), "runner-diff-"));
		const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		try {
			// Each missing credential disables the provider, not just the CA. The Runner opts out even if credential paths leaked into its environment.
			for (const env of [gateway, ...Object.keys(certs).map((key) => ({ ...gateway, ...certs, [key]: undefined }))]) {
				const parts = assembleForge(db as unknown as ForgeDb, objects, env);
				expect(parts.compute).toBeNull();
				expect(parts.workspaces).toBeNull();
			}
			const parts = assembleForge(db as unknown as ForgeDb, objects, { ...gateway, ...certs }, undefined, { deferTeardown: true });
			expect(parts.compute).toBeNull();
			expect(parts.workspaces).toBeNull();
			const runner = assembleForge(db as unknown as ForgeDb, objects, gateway, undefined, { deferTeardown: true });
			await runner.authz.grant({ subjectType: "user", subjectId: ADA, permission: "coding:steer", grantedBy: "admin" });
			const { thread: t } = await runner.store.start({ ownerId: ADA, operationId: "runner-diff", harness: "pi", task: "Edit", repo: REPO, createdBy: ADA });
			expect(await runner.forge.diff(ada, t.threadId)).toMatchObject({ diff: "", head: null, since: null });
			git("init", "-q", "-b", "main");
			writeFileSync(join(dir, "value.txt"), "base\n");
			git("add", ".");
			git("commit", "-qm", "base");
			const base = git("rev-parse", "HEAD").trim();
			writeFileSync(join(dir, "value.txt"), "first\n");
			writeFileSync(join(dir, "first-only.txt"), "kept from the first turn\n");
			git("add", ".");
			git("commit", "-qm", "first");
			const first = git("rev-parse", "HEAD").trim();
			writeFileSync(join(dir, "value.txt"), "second\n");
			git("commit", "-qam", "second");
			const head = git("rev-parse", "HEAD").trim();
			await runner.store.locked(t.threadId, async (q) => {
				await runner.store.patch(q, t.threadId, { workspace_ref: { id: "active", provider: "openshell", tag: t.threadId }, base_sha: base });
				await runner.store.setState(q, t.threadId, "idle");
				await q.query("insert into pim_forge.forge_checkpoints (thread_id, seq, sha) values ($1,1,$2), ($1,2,$3)", [t.threadId, first, head]);
			});
			await keepDiff(runner.db, t.threadId, { since: base, head, diff: git("diff", base, head), truncated: false });
			// A saved comparison with an older head must not shadow the requested comparison to the latest checkpoint.
			await keepDiff(runner.db, t.threadId, { since: first, head: first, diff: "", truncated: false });
			const ordinary = await runner.forge.diff(ada, t.threadId);
			expect(ordinary).toMatchObject({ since: base, head, truncated: false, diff: expect.stringContaining("+second") });
			expect(ordinary.diff).toContain("first-only.txt");
			// Nothing was ever pushed; a full autosave bundle has the earlier checkpoints as well as HEAD.
			const save = async () => {
				git("bundle", "create", "autosave.bundle", "HEAD");
				const bytes = readFileSync(join(dir, "autosave.bundle"));
				await objects.put("saved.bundle", bytes, { contentType: "application/x-git-bundle" });
				await db.query("insert into pim_forge.forge_autosaves (thread_id, head_sha, object_key, bytes) values ($1,$2,'saved.bundle',$3) on conflict (thread_id) do update set head_sha = $2, bytes = $3", [t.threadId, git("rev-parse", "HEAD").trim(), bytes.length]);
			};
			await save();
			for (const f of [runner.forge, assembleForge(db as unknown as ForgeDb, objects, gateway).forge]) {
				expect(await f.diff(ada, t.threadId)).toEqual(ordinary);
				const relative = await f.diff(ada, t.threadId, { since: first });
				expect(relative).toMatchObject({ source: "workspace", since: first, head, truncated: false, unpushedOrb: false });
				expect(relative.diff).toContain("-first\n+second");
				expect(relative.diff).not.toContain("first-only.txt");
				expect(await f.diff(ada, t.threadId, { since: head })).toMatchObject({ since: head, head, diff: "" });
				expect(await f.diff(ada, t.threadId, { since: base, head: first })).toMatchObject({ since: base, head: first, diff: expect.stringContaining("+first") });
				await expect(f.diff(ada, t.threadId, { since: "deadbeef" })).rejects.toMatchObject({ code: "workspace_not_running" });
				await expect(f.diff({ ownerId: "someone-else", role: "member" }, t.threadId, { since: first })).rejects.toMatchObject({ code: "not_found" });
				expect(await f.unpushed(ada, t.threadId)).toBeNull();
				expect(await f.tests(ada, t.threadId)).toEqual([]);
				await expect(f.runTests(ada, t.threadId, ["true"])).rejects.toMatchObject({ code: "workspace_not_running" });
				await f.autosave(t.threadId);
			}
			writeFileSync(join(dir, "large.txt"), "x".repeat(MAX_DIFF_CHARS + 100));
			git("add", "large.txt");
			git("commit", "-qm", "large");
			const largeHead = git("rev-parse", "HEAD").trim();
			await save();
			const large = await runner.forge.diff(ada, t.threadId, { since: head, head: largeHead });
			expect(large).toMatchObject({ since: head, head: largeHead, truncated: true });
			expect(large.diff).toHaveLength(MAX_DIFF_CHARS);
			await runner.forge.archive(ada, t.threadId);
			expect(await runner.forge.diff(ada, t.threadId, { since: first })).toMatchObject({ head, diff: expect.stringContaining("+second") });
			await objects.delete("saved.bundle");
			await expect(runner.forge.diff(ada, t.threadId, { since: first })).rejects.toMatchObject({ code: "workspace_not_running" });
			expect(await runner.forge.diff(ada, t.threadId)).toEqual(ordinary);
		} finally {
			rmSync(dir, { recursive: true, force: true });
			await db.end();
			await isolated.drop();
		}
	});

	it("shows a coding thread in the sidebar and its transcript in a coding topic, in order, and survives an owner id Live can't project", async () => {
		const { threadId } = await forge.start(ada, { operationId: "op-1", task: "Fix the flaky login test\nand add a regression test", repo: REPO, chatId: chat });
		await store.locked(threadId, async (q) => {
			await store.setState(q, threadId, "running");
			await store.appendEvent(q, threadId, { kind: "message", role: "assistant", data: { text: "Looking at it", toolCalls: [{ id: "t1", name: "read", arguments: { path: "a.ts" } }] } });
			await store.appendEvent(q, threadId, { kind: "message", role: "tool", data: { toolCallId: "t1", name: "read", text: "contents" } });
			await store.appendEvent(q, threadId, { kind: "message", role: "assistant", data: { text: "Fixed." }, costUsd: 0.25 });
		});
		// An owner id that isn't Pim's (Forge doesn't check) must not stop anyone else's projection.
		await forge.start({ ownerId: "ada", role: "member" }, { operationId: "op-x", task: "x", repo: REPO });
		await projector.drainAll();

		const sidebar = await sidebarPage(stack.live, ADA);
		expect(sidebar.coding).toMatchObject([{ threadId, title: "Fix the flaky login test", harness: "pi", state: "running", running: true }]);
		const coding = await transcriptPage(stack.live, ADA, threadId, { kind: "coding" });
		expect(coding.messages.map((m) => [m.id, m.role])).toEqual([["1", "assistant"], ["2", "tool"], ["3", "assistant"]]);
		expect(coding.messages[0]!.parts).toEqual([{ type: "text", text: "Looking at it" }, { type: "tool-call", id: "t1", name: "read", arguments: { path: "a.ts" } }]);
		// Every outbox row of the owner took the next number: the watermark has no hole, and the cost row took one without being projected.
		const mark = (await stack.admin.query("SELECT projected_seq FROM pim_projection.projection_watermarks WHERE partition_id = $1", [forgePartitionId(ADA)])).rows[0].projected_seq;
		const last = (await stack.admin.query("SELECT last_seq FROM pim_forge.forge_outbox_counters WHERE owner_id = $1", [ADA])).rows[0].last_seq;
		expect(mark).toBe(last);
		expect(Number(last)).toBeGreaterThanOrEqual(6);

		// A rebuild gives the same views from Forge's outbox alone.
		const before = JSON.stringify([(await sidebarPage(stack.live, ADA)).coding, coding.messages]);
		await projector.rebuild(ADA);
		expect(JSON.stringify([(await sidebarPage(stack.live, ADA)).coding, (await transcriptPage(stack.live, ADA, threadId, { kind: "coding" })).messages])).toBe(before);
	});

	it("wakes the chat that started a thread once, as a coding_wake the agent answers, and leaves other topics for their own consumers", async () => {
		const { threadId } = await forge.start(ada, { operationId: "op-2", task: "Bump the dependency", repo: REPO, chatId: chat });
		await store.locked(threadId, async (q) => {
			await store.appendEvent(q, threadId, { kind: "message", role: "assistant", data: { text: "done" }, costUsd: 0.1 });
			await store.emitCompletionWake(q, { threadId, chatId: chat }, "op-2", "completed", "Opened a pull request.");
		});
		rig.faux.setResponses([fauxAssistantMessage("Thanks, I will tell her.")]);
		expect(await wakes()).toBe(1);
		const sees = async () => (await readTranscript(stack.runtime, ADA, rig.home, 1)).map(textOf);
		await waitFor("the agent to answer the wake", async () => ((await sees()).includes("Thanks, I will tell her.") ? true : undefined));
		const heard = (await sees()).filter((t) => t.startsWith("[Coding thread"));
		expect(heard).toHaveLength(1);
		expect(heard[0]).toContain(`[Coding thread ${threadId}] It finished its turn.\nState: `);
		expect(heard[0]).toContain("Detail: Opened a pull request.");
		expect(heard[0]).toContain("It last said:\ndone");
		expect(heard[0]).toContain("It pushes its own branch and opens its own pull request when its work is ready.");
		expect(heard[0]).toContain("You may push or merge only when authorized by the user, subject to applicable approvals and repository branch protection.");
		expect(heard[0]).not.toMatch(/a person merges it|you cannot/);
		// Delivered rows are not delivered again, and the same wake sent again is the same command.
		expect(await wakes()).toBe(0);
		await store.locked(threadId, (q) => store.emitCompletionWake(q, { threadId, chatId: chat }, "op-2", "completed", "Opened a pull request."));
		expect(await wakes()).toBe(0);
		// The cost row was left for the ledger's consumer.
		expect((await stack.admin.query("SELECT count(*)::int AS n FROM pim_forge.forge_outbox WHERE topic = 'cost_ledger' AND delivered_at IS NULL")).rows[0].n).toBeGreaterThan(0);
		expect(unroutable).toEqual([]);
	});

	it("keeps a coding thread's cost under the chat that started it, once, and projects tool steps recorded as an Amp thread's are", async () => {
		const { threadId } = await forge.start(ada, { operationId: "op-amp", task: "Fix it", repo: REPO, chatId: chat });
		await store.locked(threadId, async (q) => {
			await store.appendEvent(q, threadId, { kind: "message", role: "assistant", sourceCursor: "orb:1", data: { text: "Reading.", parts: [{ type: "text", text: "Reading." }, { type: "toolCall", id: "toolu_1", name: "Read", arguments: { path: "a.ts" } }] } });
			await store.appendEvent(q, threadId, { kind: "model_call", costUsd: 0.12, tokensIn: 7, tokensOut: 9, sourceCursor: "usage:msg:1", data: { via: "orb", model: "claude-opus-4-5", cacheReadTokens: 40 } });
			await store.appendEvent(q, threadId, { kind: "message", role: "user", sourceCursor: "orb:2", data: { text: "", parts: [{ type: "toolResult", id: "toolu_1", name: "Read", text: "const a = 1;", isError: false }] } });
		});
		await projector.drainAll();
		const projected = await transcriptPage(stack.live, ADA, threadId, { kind: "coding" });
		expect(projected.messages.map((m) => [m.role, m.parts.map((p) => p.type)])).toEqual([["assistant", ["text", "tool-call"]], ["tool", ["tool-result"]]]);
		await stack.admin.query("INSERT INTO pim_app.accounts (owner_id, username, role, status) VALUES ($1, 'ada', 'member', 'active') ON CONFLICT DO NOTHING", [ADA]);
		const usage = new Usage(connect(stack.url("gate"), 2));
		await deliverCosts({ forge, forgeDb: forgeDb(), usage });
		await deliverCosts({ forge, forgeDb: forgeDb(), usage });
		const rows = (await stack.admin.query("SELECT public_chat_id, run_kind, provider, model, input_tokens, output_tokens, cache_read_tokens, cost_microusd FROM pim_app.model_calls WHERE thread_id = $1", [threadId])).rows;
		expect(rows).toEqual([{ public_chat_id: chat, run_kind: "coding_thread", provider: "pi", model: "claude-opus-4-5", input_tokens: "7", output_tokens: "9", cache_read_tokens: "40", cost_microusd: "120000" }]);
		// A row recorded before cost carried its chat takes the thread's chat from migration 0718.
		await stack.admin.query("UPDATE pim_app.model_calls SET public_chat_id = NULL, provider = NULL WHERE thread_id = $1", [threadId]);
		await stack.admin.query(readFileSync(new URL("../migrations/0718_coding_cost_chat.sql", import.meta.url), "utf8"));
		expect((await stack.admin.query("SELECT public_chat_id, provider FROM pim_app.model_calls WHERE thread_id = $1", [threadId])).rows).toEqual([{ public_chat_id: chat, provider: "pi" }]);
	});

	it("reports and drops a wake whose chat does not exist instead of retrying it forever", async () => {
		const gone = "99999999-9999-4999-8999-999999999999";
		const { threadId } = await forge.start(ada, { operationId: "op-3", task: "Orphan", repo: REPO, chatId: gone });
		await store.locked(threadId, (q) => store.emitCompletionWake(q, { threadId, chatId: gone }, "op-3", "failed"));
		expect(await wakes()).toBe(1);
		expect(unroutable).toHaveLength(1);
		expect(unroutable[0]).toMatch(/no such chat/);
		expect(await wakes()).toBe(0);
	});
});
