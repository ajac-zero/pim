/**
 * A Durable Object that runs `SqlitePiStorage` on its own `ctx.storage`, for `sqlite-workerd.test.ts` to bundle and
 * drive in real workerd. Each request is one step and answers with what it saw.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type Conversation, createRegistry, defineExtension, defineTool, Harness, type StorageWrite } from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { Type } from "typebox";
import { StorageRejected } from "../../src/errors.ts";
import type { IdSource } from "../../src/id-allocator.ts";
import type { DurableSqliteStorage } from "../../src/sqlite-db.ts";
import { readSourcePage, type SourceCommit, trimSourceOutbox } from "../../src/sqlite-outbox.ts";
import { SqlitePiStorage, type SqlitePiStorageOptions } from "../../src/sqlite-storage.ts";

const ctx = BACKGROUND_CONTEXT;

/** Stands in for the owner's central sequence; kept in the object so a restart does not reissue ids. */
function ids(storage: DurableSqliteStorage): IdSource {
	const high = () => (storage.sql.exec("SELECT high FROM test_ids").toArray()[0] as { high: number }).high;
	storage.sql.exec("CREATE TABLE IF NOT EXISTS test_ids (one INTEGER PRIMARY KEY, high INTEGER)");
	storage.sql.exec("INSERT OR IGNORE INTO test_ids VALUES (1, 1)");
	return {
		async lease(size) {
			const first = high() + 1;
			storage.sql.exec("UPDATE test_ids SET high = high + ?", size);
			return { first, last: high() };
		},
		async seed(max) {
			storage.sql.exec("UPDATE test_ids SET high = max(high, ?)", max);
		},
	};
}

function open(storage: DurableSqliteStorage, extra: Partial<SqlitePiStorageOptions> = {}) {
	return SqlitePiStorage.open({ storage, ownerId: "owner", partitionId: "home", kind: "home", ids: ids(storage), ...extra });
}

const texts = async (conversation: Conversation) =>
	(await conversation.entries({ order: "ascending" }, 500, undefined, ctx)).items.flatMap((entry) =>
		(entry.model ?? []).map((m) => `${m.role}: ${typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : c.type)).join("")}`),
	);

const count = (storage: DurableSqliteStorage, table: string) => (storage.sql.exec(`SELECT count(*) AS n FROM ${table}`).toArray()[0] as { n: number }).n;

/** Every commit, read in bounded pages. */
function everyCommit(storage: DurableSqliteStorage, after = 0): SourceCommit[] {
	const commits: SourceCommit[] = [];
	for (;;) {
		const page = readSourcePage(storage, { after: commits.at(-1)?.seq ?? after });
		commits.push(...page.commits);
		if (!page.more) return commits;
	}
}

/** Longer than a row may be. */
const LARGE = "y".repeat(9_000_000);

const steps: Record<string, (storage: DurableSqliteStorage) => Promise<unknown>> = {
	/** A turn with a tool, then a fork, through pi's Harness. */
	async turn(storage) {
		storage.sql.exec("CREATE TABLE IF NOT EXISTS work (seq INTEGER PRIMARY KEY)");
		const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		const registry = createRegistry();
		registry.install(defineExtension({ name: "lookup", tools: [defineTool({ name: "lookup", description: "Looks something up", parameters: Type.Object({}), replay: "safe", execute: async () => ({ output: [{ type: "text", text: "found" }] }) })] }));
		const sqlite = await open(storage, { enqueue: (commit, sql) => void sql.exec("INSERT INTO work (seq) VALUES (?)", commit.seq) });
		const harness = await Harness.open(sqlite, { models, registry }, ctx);
		const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "m" } } });
		harness.resume();
		faux.setResponses([fauxAssistantMessage([fauxToolCall("lookup", {})], { stopReason: "toolUse" }), fauxAssistantMessage("black tea"), fauxAssistantMessage("green, on the fork")]);
		await (await root.submit({ type: "input", content: "which tea?", requestId: "r1" }, ctx)).wait(ctx);
		const at = (await root.entries({ order: "descending" }, 1, undefined, ctx)).items[0]!.id;
		const fork = await root.fork(at, { ownership: { kind: "ownerless" } }, ctx);
		await (await fork.submit({ type: "input", content: "and another?", requestId: "f1" }, ctx)).wait(ctx);
		await root.waitForIdle(ctx);
		await fork.waitForIdle(ctx);
		const result = { fork: fork.id, root: await texts(root), forkTexts: await texts(fork), commits: everyCommit(storage).length, work: count(storage, "work") };
		await harness.close(ctx);
		return result;
	},

	/** The limits and rollback behaviour that only the real runtime can show. */
	async limits(storage) {
		storage.sql.exec("CREATE TABLE IF NOT EXISTS raw (value TEXT)");
		let rowLimit = "none";
		try {
			storage.sql.exec("INSERT INTO raw (value) VALUES (?)", LARGE);
		} catch (error) {
			rowLimit = (error as Error).message;
		}
		let failNext = false;
		const sqlite = await open(storage, {
			enqueue: () => {
				if (failNext) throw new StorageRejected("the queue refused");
			},
		});
		const older = sqlite;
		const conversation = (await sqlite.mintId()) as number;
		const big = (await sqlite.mintId()) as number;
		await commitWrites(sqlite, [{ type: "conversation", value: { id: conversation } } as never, { type: "entry", value: { id: big, conversationId: conversation, kind: "note", data: LARGE } } as never], ctx);
		const read = (await sqlite.entry(big as never, ctx))!.entry.data === LARGE;
		const before = everyCommit(storage).length;
		const refusedWrite = { type: "entry", value: { id: (await sqlite.mintId()) as number, conversationId: conversation, kind: "note" } } as unknown as StorageWrite;
		failNext = true;
		const hook = await sqlite.commit([[refusedWrite]], () => {}, ctx);
		failNext = false;
		const afterHook = everyCommit(storage).length;
		const unknown = await sqlite.commit([[refusedWrite], [{ type: "document.retire", id: 999_999 } as never]], () => {}, ctx);
		const newer = await open(storage);
		const fenced = await older.commit([[{ type: "entry", value: { id: (await older.mintId()) as number, conversationId: conversation, kind: "note" } } as never]], () => {}, ctx).catch((error: Error) => error.name);
		return {
			rowLimit,
			big,
			read,
			hook: { kind: hook.kind, stored: hook.stored, rolledBack: afterHook === before },
			unknown: { kind: unknown.kind, stored: unknown.stored },
			fenced,
			epoch: newer.epoch,
		};
	},

	/** What a fresh process finds. */
	async reread(storage) {
		const sqlite = await open(storage);
		const conversations = (await sqlite.scanConversations({}, 100, undefined, ctx)).items.map((c) => c.id);
		const all = everyCommit(storage);
		const big = all.flatMap((c) => c.changes).find((c) => c.type === "entry" && c.record.kind === "note");
		// Trim up to the large commit, one bounded transaction at a time.
		const through = all.find((c) => c.changes.some((change) => change.type === "entry" && change.record.kind === "note"))!.seq;
		let trims = 0;
		for (let done = false; !done; trims++) done = trimSourceOutbox(storage, through, { limit: 4 }).done;
		const left = everyCommit(storage, through).length;
		const rootTexts = (await sqlite.scanEntries({ conversationId: 1 as never, order: "ascending" }, 100, undefined, ctx)).items.flatMap((e) => (e.model ?? []).map((m) => m.role));
		return { epoch: sqlite.epoch, conversations, commits: all.length, rootTexts, big: big?.type === "entry" && big.record.data === LARGE, nextId: await sqlite.mintId(), trims, left, through };
	},
};

export class Family {
	readonly #storage: DurableSqliteStorage;
	constructor(state: { storage: DurableSqliteStorage }) {
		this.#storage = state.storage;
	}
	async fetch(request: Request): Promise<Response> {
		try {
			return Response.json(await steps[new URL(request.url).pathname.slice(1)]!(this.#storage));
		} catch (error) {
			return Response.json({ error: (error as Error).stack }, { status: 500 });
		}
	}
}

export default {
	fetch(request: Request, env: { FAMILY: { getByName(name: string): { fetch(request: Request): Promise<Response> } } }): Promise<Response> {
		return env.FAMILY.getByName("home").fetch(request);
	},
};
