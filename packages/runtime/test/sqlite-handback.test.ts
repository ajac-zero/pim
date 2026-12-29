/**
 * Handing a large forked family back from SQLite to PostgreSQL: pi's real Harness writes it, and what PostgreSQL then holds is compared with what SQLite held, with the
 * size of every read and write recorded. `PIM_HANDBACK_TURNS` makes it larger for a measurement; the default is a few pages of every table.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { type Conversation, createRegistry, type EntryId, Harness, type Storage } from "@earendil-works/pi-durable";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FAMILY_HOLDER, PartitionDirectory } from "../src/directory.ts";
import { pgIdSource } from "../src/ids.ts";
import { Steward } from "../src/ownership.ts";
import type { DurableSqliteStorage } from "../src/sqlite-db.ts";
import { fenceHandback, handBackPartition } from "../src/sqlite-handback.ts";
import { PgPiStorage } from "../src/storage.ts";
import { uniqueOwner } from "./support/partition.ts";
import { createTestDatabase, type TestDatabase } from "./support/pg.ts";
import { openSqlite, sqliteDir } from "./support/sqlite.ts";

const ctx = BACKGROUND_CONTEXT;
const TURNS = Number(process.env.PIM_HANDBACK_TURNS ?? 600);
/** The handback's own page: rows, and characters of text before a page ends early. */
const PAGE = 200;
const PAGE_TEXT = 4_000_000;
/** A message larger than one SQLite row, so it is kept in parts. */
const LARGE = 1_500_000;

const files = sqliteDir();
let database: TestDatabase;
beforeAll(async () => {
	database = await createTestDatabase();
});
afterAll(async () => {
	files.remove();
	await database.drop();
});

const rowsOf = <T>(storage: DurableSqliteStorage, query: string, ...bindings: (string | number)[]) => storage.sql.exec(query, ...bindings).toArray() as T[];

/** The outbox as it was first written, with the whole history in memory: the order PostgreSQL's projector must be given, worked out apart from the paged code. */
function wholeOutbox(storage: DurableSqliteStorage) {
	const commits = new Map<number, Map<number, { type: string; id: number; conversationId: number }[]>>();
	const changed = (seq: number, conversationId: number, type: string, id: number) => {
		const commit = commits.get(seq) ?? new Map();
		commits.set(seq, commit);
		commit.set(conversationId, [...(commit.get(conversationId) ?? []), { type, id, conversationId }]);
	};
	for (const conversation of rowsOf<{ id: number; parent_at: number }>(storage, "SELECT id, parent_at FROM pim_rt_conversations WHERE parent_conversation_id IS NOT NULL ORDER BY id")) {
		const first = (query: string, ...bindings: number[]) => rowsOf<{ seq: number | null }>(storage, query, ...bindings)[0]?.seq ?? undefined;
		const seq =
			first("SELECT min(created_at) AS seq FROM pim_rt_documents WHERE scope_kind = 'conversation' AND scope_id = ?", conversation.id) ??
			first("SELECT min(commit_seq) AS seq FROM pim_rt_entries WHERE conversation_id = ?", conversation.id) ??
			first("SELECT commit_seq AS seq FROM pim_rt_entries WHERE id = ?", conversation.parent_at);
		if (seq !== undefined) changed(seq, conversation.id, "conversation", conversation.id);
	}
	for (const entry of rowsOf<{ id: number; conversation_id: number; commit_seq: number }>(storage, "SELECT id, conversation_id, commit_seq FROM pim_rt_entries ORDER BY commit_seq, id")) changed(entry.commit_seq, entry.conversation_id, "entry", entry.id);
	const current = rowsOf<{ seq: number }>(storage, "SELECT max(seq) + 1 AS seq FROM pim_rt_receipts")[0]!.seq;
	for (const document of rowsOf<{ id: number; scope_id: number }>(storage, "SELECT id, scope_id FROM pim_rt_documents WHERE scope_kind = 'conversation' AND retired_at IS NULL AND kind IN ('w:pi.live', 'w:pi.inbox') ORDER BY id")) changed(current, document.scope_id, "document.change", document.id);
	return [...commits]
		.sort(([a], [b]) => a - b)
		.flatMap(([seq, conversations]) => [...conversations].map(([conversationId, changes], index) => ({ commit_seq: seq, ordinal: index + 1, conversation_id: conversationId, payload: JSON.stringify({ changes }) })));
}

const textOf = (value: unknown): number => (typeof value === "string" ? value.length : Array.isArray(value) ? value.reduce((sum: number, item) => sum + textOf(item), 0) : 0);

/** A scripted model that answers every request by itself. */
function rig() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m", contextWindow: 100_000_000 }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	const open = async (storage: Storage) => {
		const harness = await Harness.open(storage, { models, registry, settings: { retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 }, compaction: { enabled: false } } }, ctx);
		harness.resume();
		return harness;
	};
	let turn = 0;
	const say = async (conversation: Conversation, content = `message ${turn}`) => {
		faux.setResponses([fauxAssistantMessage(`answer ${turn}`)]);
		turn++;
		await (await conversation.submit({ type: "input", content, requestId: randomUUID() }, ctx)).wait(ctx);
	};
	return { open, say, turns: () => turn };
}

const newestFirst = async (conversation: Conversation) => (await conversation.entries({ order: "descending" }, 1, undefined, ctx)).items[0]!.id as EntryId;
const transcript = async (conversation: Conversation) => (await conversation.entries({ order: "ascending" }, 100_000, undefined, ctx)).items.map((entry) => ({ id: entry.id, kind: entry.kind, model: JSON.stringify(entry.model) }));

describe("handing a large forked family back to PostgreSQL", () => {
	it("copies it a page at a time, in the projector's order, and PostgreSQL goes on with every conversation", { timeout: 1_200_000 }, async () => {
		const ownerId = uniqueOwner();
		const partitionId = await new PartitionDirectory(database.db).createPartition(ownerId, { kind: "family" });
		await database.db.read(ownerId, "UPDATE pim_runtime.partitions SET holder_id = $3, lease_expires_at = '9999-01-01' WHERE owner_id = $1 AND partition_id = $2", [ownerId, partitionId, FAMILY_HOLDER]);

		const path = files.path();
		const { database: sqlite, storage } = await openSqlite(path, { ownerId, partitionId, kind: "family", ids: pgIdSource(database.db, ownerId) });
		const { open, say, turns } = rig();
		const harness = await open(storage);
		const agent = { agent: { model: { provider: "faux", modelId: "m" } } };
		const started = performance.now();
		// Conversations of a few hundred turns at most, each with forks that go on beside it, and forks of those: commits of many conversations are interleaved.
		const conversations: Conversation[] = [];
		while (turns() < TURNS) {
			const root = await harness.createConversation({ ownership: { kind: "ownerless" }, ...agent }, ctx);
			conversations.push(root);
			for (let index = 0; index < 20; index++) await say(root);
			const fork = await root.fork(await newestFirst(root), { ownership: { kind: "ownerless" } }, ctx);
			for (let index = 0; index < 8; index++) {
				await say(root);
				await say(fork);
			}
			const second = await fork.fork(await newestFirst(fork), { ownership: { kind: "ownerless" } }, ctx);
			// A fork nothing was said in yet.
			const untouched = await root.fork(await newestFirst(root), { ownership: { kind: "ownerless" } }, ctx);
			await say(second);
			conversations.push(fork, second, untouched);
		}
		for (let index = 0; index < 4; index++) await say(conversations[index % conversations.length]!, `large ${index} ${"lorem ".repeat(LARGE / 6)}`);
		const before = new Map<number, Awaited<ReturnType<typeof transcript>>>();
		for (const conversation of conversations) before.set(Number(conversation.id), await transcript(conversation));
		await harness.close(ctx);
		const written = performance.now() - started;
		const expected = wholeOutbox(sqlite);
		const count = (table: string) => rowsOf<{ n: number }>(sqlite, `SELECT count(*) AS n FROM ${table}`)[0]!.n;

		// The largest thing read at once from SQLite, and sent at once to PostgreSQL.
		const largest = { rowsRead: 0, textRead: 0, rowsSent: 0, textSent: 0 };
		let largestRecord = 0;
		const exec = sqlite.sql.exec.bind(sqlite.sql);
		sqlite.sql.exec = (query, ...bindings) => {
			const found = exec(query, ...bindings).toArray() as Record<string, unknown>[];
			const text = found.reduce((sum, row) => sum + Object.values(row).reduce<number>((in_, value) => in_ + textOf(value), 0), 0);
			largest.rowsRead = Math.max(largest.rowsRead, found.length);
			largest.textRead = Math.max(largest.textRead, text);
			// A record kept in parts is read whole, on its own.
			if (query.includes("FROM pim_rt_chunks WHERE")) largestRecord = Math.max(largestRecord, text);
			return { toArray: () => found };
		};
		const watched = (client: pg.PoolClient) =>
			({
				query: (query: string, values?: unknown[]) => {
					largest.rowsSent = Math.max(largest.rowsSent, ...(values ?? []).map((value) => (Array.isArray(value) ? value.length : 0)));
					largest.textSent = Math.max(largest.textSent, textOf(values ?? []));
					return client.query(query, values);
				},
			}) as unknown as pg.PoolClient;

		const epoch = Number((await database.db.read<{ epoch: string }>(ownerId, "SELECT epoch FROM pim_runtime.partitions WHERE owner_id = $1 AND partition_id = $2", [ownerId, partitionId])).rows[0]!.epoch);
		const handback = { ownerId, partitionId, fence: epoch, settledSignals: [], notes: [] };

		// An attempt that was given up on (the object looked, found the family still its own, and went on) hands nothing over, however late it arrives.
		expect(await database.db.transaction(ownerId, (client) => fenceHandback(client, ownerId, partitionId))).toBe(true);
		await expect(database.db.transaction(ownerId, (client) => handBackPartition(client, sqlite, handback))).rejects.toThrow("was given up on");

		const from = performance.now();
		const counts = await database.db.transaction(ownerId, (client) => handBackPartition(watched(client), sqlite, { ...handback, fence: epoch + 1 }));
		const elapsed = performance.now() - from;
		sqlite.sql.exec = exec;
		expect(await database.db.transaction(ownerId, (client) => fenceHandback(client, ownerId, partitionId))).toBe(false);

		console.log(
			"handback",
			JSON.stringify({ turns: turns(), ...counts, outboxRows: expected.length, sqliteMiB: Number((statSync(path).size / 2 ** 20).toFixed(1)), writeSeconds: Number((written / 1000).toFixed(1)), handbackSeconds: Number((elapsed / 1000).toFixed(1)), ...largest }),
		);
		expect(counts.entries).toBe(count("pim_rt_entries"));
		expect(counts.entries).toBeGreaterThan(2 * PAGE);
		expect(counts.revisions).toBe(count("pim_rt_document_revisions"));
		expect(counts.revisions).toBeGreaterThan(PAGE);
		expect(largest.rowsRead).toBeLessThanOrEqual(PAGE);
		expect(largest.rowsSent).toBeLessThanOrEqual(PAGE);
		expect(largest.textRead).toBeLessThanOrEqual(PAGE_TEXT + 2 * largestRecord);
		expect(largest.textSent).toBeLessThanOrEqual(PAGE_TEXT + 2 * largestRecord);
		expect(rowsOf(sqlite, "SELECT name FROM sqlite_master WHERE name = 'pim_rt_handback_changes'")).toEqual([]);

		const outbox = await database.db.read<{ commit_seq: string; ordinal: number; conversation_id: string; payload: string }>(
			ownerId,
			"SELECT commit_seq, ordinal, conversation_id, payload::text AS payload FROM pim_runtime.runtime_outbox WHERE owner_id = $1 AND partition_id = $2 ORDER BY commit_seq, ordinal",
			[ownerId, partitionId],
		);
		expect(outbox.rows.map((row) => ({ commit_seq: Number(row.commit_seq), ordinal: row.ordinal, conversation_id: Number(row.conversation_id), payload: row.payload }))).toEqual(expected);
		// Each fork is told of at or before its first entry, after the parent entry it was made from.
		const forks = rowsOf<{ id: number; parent_at: number }>(sqlite, "SELECT id, parent_at FROM pim_rt_conversations WHERE parent_conversation_id IS NOT NULL");
		expect(forks.length).toBeGreaterThan(2);
		const at = (id: number, type: string, conversation?: number) => expected.findIndex((row) => (conversation === undefined || row.conversation_id === conversation) && JSON.parse(row.payload).changes.some((change: { type: string; id: number }) => change.type === type && change.id === id));
		for (const fork of forks) {
			const made = at(fork.id, "conversation");
			expect(made).toBeGreaterThan(at(fork.parent_at, "entry"));
			const first = expected.findIndex((row) => row.conversation_id === fork.id && row.payload.includes('"entry"'));
			if (first >= 0) expect(made).toBeLessThanOrEqual(first);
		}

		// PostgreSQL's Runner claims it, reads every conversation as SQLite held it, and goes on with a fork.
		const steward = new Steward({ db: database.db, holderId: "runner", leaseTtlMs: 600_000 });
		const lease = (await steward.acquire(ownerId, partitionId))!;
		const next = rig();
		const served = await next.open(await PgPiStorage.openForOwner({ db: database.db, fence: lease }));
		for (const [id, entries] of before) expect(await transcript((await served.conversation(id as never, ctx))!), `conversation ${id}`).toEqual(entries);
		const fork = (await served.conversation(forks.at(-1)!.id as never, ctx))!;
		await next.say(fork, "and on PostgreSQL");
		expect((await transcript(fork)).length).toBe(before.get(Number(fork.id))!.length + 2);
		await served.close(ctx);
		sqlite.close();
	});
});
