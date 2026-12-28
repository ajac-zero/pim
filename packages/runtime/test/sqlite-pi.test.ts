/** pi's real Harness over `SqlitePiStorage`, with a scripted model: turns, a tool, a fork, and a restart in the middle of a tool call. */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type Conversation, createRegistry, defineExtension, defineTool, Harness, type Storage } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OwnershipLost } from "../src/errors.ts";
import { PgPiStorage } from "../src/storage.ts";
import { readSourceOutbox } from "../src/sqlite-outbox.ts";
import { openTestPartition } from "./support/partition.ts";
import { createTestDatabase, type TestDatabase } from "./support/pg.ts";
import { waitFor } from "./support/rig.ts";
import { memoryIds, openSqlite, sqliteDir } from "./support/sqlite.ts";

const ctx = BACKGROUND_CONTEXT;
const files = sqliteDir();
let database: TestDatabase;
beforeAll(async () => {
	database = await createTestDatabase();
});
afterAll(async () => {
	files.remove();
	await database.drop();
});

/** A scripted model and a tool whose first run never finishes unless released, as a process that died under it. */
function rig() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const runs: (() => void)[] = [];
	const lookup = defineTool({
		name: "lookup",
		description: "Looks something up",
		parameters: Type.Object({ stall: Type.Optional(Type.Boolean()) }),
		replay: "safe",
		execute: async (args, _api, context) => {
			if (args.stall && runs.push(() => {}) === 1) {
				await new Promise<void>((resolve) => {
					runs[0] = resolve;
					context.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
				});
				context.abortSignal?.throwIfAborted();
			}
			return { output: [{ type: "text", text: "found" }] };
		},
	});
	const registry = createRegistry();
	registry.install(defineExtension({ name: "lookup", tools: [lookup] }));
	const open = async (storage: Storage) => {
		const harness = await Harness.open(storage, { models, registry, settings: { retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 } } }, ctx);
		const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "m" } } });
		harness.resume();
		return { harness, root };
	};
	const call = (stall: boolean) => fauxAssistantMessage([fauxToolCall("lookup", { stall })], { stopReason: "toolUse" });
	return { faux, open, runs, call };
}

const say = async (conversation: Conversation, content: string, requestId: string) => {
	const submission = await conversation.submit({ type: "input", content, requestId }, ctx);
	await submission.wait(ctx);
	return submission.id;
};

/** The transcript without ids and times. */
const transcript = async (conversation: Conversation) =>
	(await conversation.entries({ order: "ascending" }, 500, undefined, ctx)).items.map((entry) => ({
		kind: entry.kind,
		model: (entry.model ?? []).map((m) => ({ role: m.role, content: typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : c.type === "toolCall" ? `${c.name}(${JSON.stringify(c.arguments)})` : c.type)) })),
	}));

async function scenario(reopen: () => Promise<Storage>) {
	const { faux, open, runs, call } = rig();
	const first = await open(await reopen());
	faux.setResponses([call(false), fauxAssistantMessage("black tea")]);
	const asked = await say(first.root, "which tea?", "r1");
	expect(await say(first.root, "which tea?", "r1")).toBe(asked); // a redelivered request is not a second turn
	const at = (await first.root.entries({ order: "descending" }, 1, undefined, ctx)).items[0]!.id;
	const fork = await first.root.fork(at, { ownership: { kind: "ownerless" } }, ctx);
	faux.setResponses([fauxAssistantMessage("green, on the fork")]);
	await say(fork, "and another?", "f1");
	faux.setResponses([call(true), fauxAssistantMessage("finished after the restart")]);
	const running = await first.root.submit({ type: "input", content: "look again", requestId: "r2" }, ctx);
	await waitFor("the tool to be running", () => runs.length === 1);
	await first.harness.close(ctx);

	const second = await open(await reopen());
	await second.root.waitForIdle(ctx);
	expect((await second.root.submit({ type: "input", content: "look again", requestId: "r2" }, ctx)).id).toBe(running.id);
	const reforked = (await second.harness.conversation(fork.id, ctx))!;
	const result = { root: await transcript(second.root), fork: await transcript(reforked), toolRuns: runs.length };
	await second.harness.close(ctx);
	return result;
}

describe("pi on SqlitePiStorage", () => {
	it("runs turns, a fork and a restart in the middle of a tool to the same transcripts as on PostgreSQL", { timeout: 60_000 }, async () => {
		const path = files.path();
		const ids = memoryIds();
		const sqlite = await scenario(async () => (await openSqlite(path, { ids })).storage);
		const part = await openTestPartition(database.db);
		const postgres = await scenario(() => PgPiStorage.openForOwner({ db: database.db, fence: part.lease }));
		expect(sqlite).toEqual(postgres);
		expect(sqlite.root.flatMap((e) => e.model.map((m) => m.content)).at(-1)).toEqual(["finished after the restart"]);
		const said = (entries: typeof sqlite.root) => entries.flatMap((e) => e.model.map((m) => String(m.content)));
		expect(said(sqlite.fork)).toEqual(expect.arrayContaining(["which tea?", "black tea", "green, on the fork"]));
		expect(said(sqlite.fork)).not.toContain("look again");
		expect(said(sqlite.root)).not.toContain("green, on the fork");
		expect(said(sqlite.root).filter((text) => text === "which tea?")).toHaveLength(1);
		expect(sqlite.toolRuns).toBe(2);
	});

	it("fences an instance that was abandoned mid-turn: when its tool finally returns, it writes nothing", { timeout: 60_000 }, async () => {
		const path = files.path();
		const ids = memoryIds();
		const { faux, open, runs, call } = rig();
		const stale = await openSqlite(path, { ids });
		const commits: unknown[] = [];
		const commit = stale.storage.commit.bind(stale.storage);
		stale.storage.commit = (batches, receive, context) =>
			commit(batches, receive, context).catch((error: unknown) => {
				commits.push(error);
				throw error;
			});
		const old = await open(stale.storage);
		faux.setResponses([call(true), fauxAssistantMessage("answered by the new instance")]);
		await old.root.submit({ type: "input", content: "look", requestId: "r" }, ctx);
		await waitFor("the tool to be running", () => runs.length === 1);

		const next = await openSqlite(path, { ids });
		const current = await open(next.storage);
		await current.root.waitForIdle(ctx);
		const settled = readSourceOutbox(next.database, { limit: 1_000 });
		runs[0]!(); // the old tool returns
		await waitFor("the old instance to be refused", () => commits.some((error) => error instanceof OwnershipLost));
		expect(readSourceOutbox(next.database, { limit: 1_000 })).toEqual(settled);
		expect((await transcript(current.root)).at(-1)!.model[0]!.content).toEqual(["answered by the new instance"]);
		await current.harness.close(ctx);
		await old.harness.close(ctx).catch(() => {});
	});
});
