/**
 * Differential: the same seeded workload of valid and refused batches goes to `PgPiStorage` and `SqlitePiStorage`, and
 * every read must agree. PostgreSQL, read right after each commit, is also the oracle for what the SQLite source
 * outbox says that commit wrote.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Cursor, Page, Storage, StorageWrite } from "@earendil-works/pi-durable";
import { afterAll, beforeAll, expect, it } from "vitest";
import { readSourceOutbox, type SourceChange } from "../src/sqlite-outbox.ts";
import { openTestPartition } from "./support/partition.ts";
import { createTestDatabase, type TestDatabase } from "./support/pg.ts";
import { openSqlite, sqliteDir } from "./support/sqlite.ts";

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

/** mulberry32: the same seed gives the same workload. */
function random(seed: number) {
	let state = seed;
	const next = () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const int = (n: number) => Math.floor(next() * n);
	return { int, chance: (p: number) => next() < p, pick: <T>(list: readonly T[]): T => list[int(list.length)]! };
}

type Doc = { id: number; scope: any; kind: string; key?: string; history?: string; fork?: string; version: number };

const KINDS = ["a", "b", "lone\ud800", "b𐀀"];

function workload(seed: number) {
	const r = random(seed);
	let id = 1;
	const conversations: number[] = [];
	const entries: number[] = [];
	/** Ids taken long before they are written, so entries commit out of id order. */
	const held: number[] = [];
	const tasks: { id: number; conversationId: number; kind: string }[] = [];
	const submissions: { id: number; conversationId: number; requestId?: string }[] = [];
	const documents: Doc[] = [];
	const seqs: number[] = [];

	const document = (): { write: StorageWrite; doc: Doc } => {
		const scopeKind = r.pick(["session", "conversation", "conversation", "conversation", "task"]);
		const scope = scopeKind === "conversation" ? { kind: "conversation", conversationId: r.pick(conversations) } : scopeKind === "task" && tasks.length > 0 ? { kind: "task", taskId: r.pick(tasks).id } : { kind: "session" };
		const rewindable = scope.kind === "conversation" && r.chance(0.6);
		const record = {
			id: id++,
			kind: r.pick(KINDS),
			scope,
			...(r.chance(0.5) ? { key: r.pick(["k", "", "k\ud800"]) } : {}),
			...(scope.kind === "conversation" ? { history: rewindable ? "rewindable" : "latest", ...(rewindable ? { fork: "asOf" } : {}) } : {}),
		};
		return { write: { type: "document.create", record, content: { kind: "base", version: 1, value: { n: 0, text: "", list: [] } } } as never, doc: { ...record, version: 1 } };
	};

	const one = (docs: Doc[]): StorageWrite | undefined => {
		const roll = r.int(12);
		if (roll === 0) {
			const forked = conversations.length > 0 && r.chance(0.7);
			const conversation = { id: id++, ...(forked ? { parent: { conversationId: r.pick(conversations), at: entries.length > 0 ? r.pick(entries) : 1 } } : {}), ...(r.chance(0.3) && tasks.length > 0 ? { owner: { conversationId: r.pick(conversations), taskId: r.pick(tasks).id } } : {}) };
			return { type: "conversation", value: conversation as never };
		}
		if (conversations.length === 0) return undefined;
		if (roll <= 3) {
			if (r.chance(0.2)) held.push(id++);
			const entry = { id: held.length > 0 && r.chance(0.2) ? held.shift()! : id++, conversationId: r.pick(conversations), kind: "note", data: r.pick(["x", "é\u0000", "\ud800", 1]), ...(entries.length > 0 && r.chance(0.2) ? { head: r.pick(entries) } : {}) };
			return { type: "entry", value: entry as never };
		}
		if (roll === 4) {
			const known = tasks.length > 0 && r.chance(0.6) ? r.pick(tasks) : { id: id++, conversationId: r.pick(conversations), kind: r.pick(KINDS) };
			const status = r.pick(["pending", "running", "waiting", "terminal"]);
			return { type: "task", value: { ...known, abortRequested: r.chance(0.3), background: r.chance(0.3), state: { status, ...(status === "terminal" ? { outcome: { status: "completed" } } : {}) } } as never };
		}
		if (roll === 5) {
			const known = submissions.length > 0 && r.chance(0.5) ? r.pick(submissions) : { id: id++, conversationId: r.pick(conversations), ...(r.chance(0.7) ? { requestId: `q${id}` } : {}) };
			return { type: "submission", value: { ...known, status: r.pick(["queued", "placed", "done", "unanswered"]) } as never };
		}
		if (roll === 6 || docs.length === 0) return document().write;
		const doc = r.pick(docs);
		if (roll === 7) return { type: "document.retire", id: doc.id as never };
		if (roll === 8 && doc.scope.kind === "conversation") {
			const at = seqs.length > 0 && r.chance(0.5) ? r.pick(seqs) : "current";
			const record = { id: id++, kind: doc.kind, scope: { kind: "conversation", conversationId: r.pick(conversations) }, history: doc.history, ...(doc.key === undefined ? {} : { key: doc.key }), ...(doc.fork === undefined ? {} : { fork: doc.fork }) };
			return { type: "document.copy", record: record as never, source: { id: doc.id as never, at: at as never } };
		}
		const version = r.chance(0.1) ? doc.version + 1 : doc.version;
		if (roll === 9) return { type: "document.change", id: doc.id as never, content: { kind: "base", version, value: { n: r.int(99), text: "base", list: [] } } };
		return { type: "document.change", id: doc.id as never, content: { kind: "delta", version, ops: [["s", ["n"], r.int(99)], ["a", ["text"], "+"], ["p", ["list"], 0, 0, [r.int(9)]]] as never } };
	};

	/** A batch of one to four writes, sometimes made to be refused. */
	const batch = (): StorageWrite[] => {
		const writes: StorageWrite[] = [];
		if (conversations.length === 0) return [{ type: "conversation", value: { id: id++ as never } }];
		for (let i = 1 + r.int(4); i > 0; i--) {
			const write = one(documents);
			if (write !== undefined) writes.push(write);
		}
		if (r.chance(0.1)) {
			writes.push(
				r.pick<StorageWrite>([
					{ type: "entry", value: { id: (entries[0] ?? conversations[0]) as never, conversationId: conversations[0] as never, kind: "again" } },
					{ type: "entry", value: { id: id++ as never, conversationId: 987_654 as never, kind: "nowhere" } },
					{ type: "conversation", value: { id: id++ as never, parent: { conversationId: 987_654 as never, at: 1 as never } } },
					{ type: "document.change", id: 987_654 as never, content: { kind: "delta", version: 1, ops: [] } },
					{ type: "task", value: { id: conversations[0], conversationId: conversations[0], kind: "a", abortRequested: false, background: false, state: { status: "pending" } } as never },
				]),
			);
		}
		return writes.length > 0 ? writes : batch();
	};

	/** Learn what an accepted batch wrote. */
	const accept = (writes: readonly StorageWrite[], seq: number): void => {
		seqs.push(seq);
		for (const write of writes) {
			if (write.type === "conversation") conversations.push(write.value.id);
			else if (write.type === "entry") entries.push(write.value.id);
			else if (write.type === "task" && !tasks.some((t) => t.id === write.value.id)) tasks.push(write.value);
			else if (write.type === "submission" && !submissions.some((s) => s.id === write.value.id)) submissions.push(write.value);
			else if (write.type === "document.create" || write.type === "document.copy") documents.push({ ...(write.record as unknown as Doc), version: write.type === "document.create" ? write.content.version : documents.find((d) => d.id === write.source.id)!.version });
			else if (write.type === "document.change") documents.find((d) => d.id === write.id)!.version = write.content.version;
		}
	};

	return { batch, accept, conversations, entries, tasks, submissions, documents, seqs, top: () => id };
}

const attempt = async <T>(read: () => Promise<T>): Promise<T | { threw: string }> => {
	try {
		return await read();
	} catch (error) {
		return { threw: (error as Error).message };
	}
};

/** Every page of a scan, with the cursors between them. */
async function pages<T>(scan: (cursor: Cursor | undefined) => Promise<Page<T, Cursor>>): Promise<unknown> {
	return attempt(async () => {
		const all: Page<T, Cursor>[] = [];
		let cursor: Cursor | undefined;
		do {
			const page = await scan(cursor);
			all.push(page);
			cursor = page.next;
		} while (cursor !== undefined && all.length < 1_000);
		return all;
	});
}

/** Every read the contract offers, over everything the workload named. */
async function everything(storage: Storage, w: ReturnType<typeof workload>, seed: number) {
	const r = random(seed + 1);
	const out: Record<string, unknown> = {};
	const read = async (name: string, run: () => Promise<unknown>) => {
		out[name] = await attempt(run);
	};
	const some = (list: readonly number[]) => (list.length === 0 ? [1] : [r.pick(list), r.pick(list)]);
	for (const order of [undefined, "ascending", "descending"] as const) {
		out[`conversations ${order}`] = await pages((c) => storage.scanConversations({ ...(order === undefined ? {} : { order }) }, 3, c, ctx));
		out[`tasks ${order}`] = await pages((c) => storage.scanTasks({ ...(order === undefined ? {} : { order }) }, 3, c, ctx));
		out[`submissions ${order}`] = await pages((c) => storage.scanSubmissions({ ...(order === undefined ? {} : { order }) }, 3, c, ctx));
	}
	for (const task of w.tasks) {
		await read(`task ${task.id}`, () => storage.task(task.id as never, ctx));
		out[`owned by task ${task.id}`] = await pages((c) => storage.scanConversations({ ownerTaskId: task.id as never }, 2, c, ctx));
	}
	for (const status of ["pending", "running", "waiting", "terminal"] as const) {
		out[`tasks ${status}`] = await pages((c) => storage.scanTasks({ status, abortRequested: false }, 2, c, ctx));
		out[`background ${status}`] = await pages((c) => storage.scanTasks({ status, background: true, order: "descending" }, 2, c, ctx));
	}
	for (const kind of KINDS) out[`kind ${JSON.stringify(kind)}`] = await pages((c) => storage.scanTasks({ kind }, 2, c, ctx));
	for (const submission of w.submissions) {
		await read(`submission ${submission.id}`, () => storage.submission(submission.id as never, ctx));
		if (submission.requestId !== undefined) await read(`request ${submission.id}`, () => storage.submissionByRequest(submission.conversationId as never, submission.requestId!, ctx));
	}
	for (const conversationId of [...w.conversations, 987_654] as never[]) {
		await read(`conversation ${conversationId}`, () => storage.conversation(conversationId, ctx));
		out[`owned by ${conversationId}`] = await pages((c) => storage.scanConversations({ ownerConversationId: conversationId }, 2, c, ctx));
		out[`conversation tasks ${conversationId}`] = await pages((c) => storage.scanTasks({ conversationId }, 2, c, ctx));
		out[`conversation submissions ${conversationId}`] = await pages((c) => storage.scanSubmissions({ conversationId, status: "queued" }, 2, c, ctx));
		for (const order of ["ascending", "descending"] as const) {
			out[`entries ${conversationId} ${order}`] = await pages((c) => storage.scanEntries({ conversationId, order }, 3, c, ctx));
			const [a, b] = some(w.entries) as [number, number];
			out[`entries ${conversationId} ${order} between`] = await pages((c) => storage.scanEntries({ conversationId, order, minEntryId: Math.min(a, b) as never, maxEntryId: Math.max(a, b) as never }, 2, c, ctx));
		}
		await read(`head ${conversationId}`, () => storage.findLatestHeadMarker(conversationId, undefined, ctx));
		for (const cut of some(w.entries)) await read(`head ${conversationId} at ${cut}`, () => storage.findLatestHeadMarker(conversationId, cut as never, ctx));
		for (const entry of w.entries) await read(`entry ${entry} in ${conversationId}`, () => storage.entry(conversationId, entry as never, ctx));
	}
	for (let entry = 1; entry < w.top(); entry++) await read(`entry ${entry}`, () => storage.entry(entry as never, ctx));
	const points = ["current" as const, ...w.seqs.filter((_, i) => i % 3 === 0)];
	for (const doc of w.documents) {
		for (const at of points) {
			await read(`document ${doc.id} at ${at}`, () => storage.document(doc.id as never, at as never, ctx));
			await read(`address of ${doc.id} at ${at}`, () => storage.findDocument({ kind: doc.kind, scope: doc.scope, ...(doc.key === undefined ? {} : { key: doc.key }) } as never, at as never, ctx));
		}
	}
	const scopes = [{ kind: "session" }, ...w.conversations.map((conversationId) => ({ kind: "conversation", conversationId })), ...w.tasks.map((t) => ({ kind: "task", taskId: t.id }))];
	for (const scope of scopes) {
		for (const at of [points[0]!, points.at(-1)!]) {
			out[`scope ${JSON.stringify(scope)} at ${at}`] = await pages((c) => storage.scanDocuments({ scope, at } as never, 2, c, ctx));
			out[`scope ${JSON.stringify(scope)} of kind a at ${at}`] = await pages((c) => storage.scanDocuments({ scope, at, kind: "a" } as never, 2, c, ctx));
		}
	}
	return out;
}

/** What PostgreSQL holds, right after a commit, for what the outbox says that commit wrote. */
async function asCommitted(pg: Storage, change: SourceChange): Promise<unknown> {
	if (change.type === "conversation") return pg.conversation(change.id as never, ctx);
	if (change.type === "entry") return (await pg.entry(change.id as never, ctx))?.entry;
	if (change.type === "task") return pg.task(change.id as never, ctx);
	if (change.type === "submission") return pg.submission(change.id as never, ctx);
	return (await pg.document(change.id as never, "current", ctx))?.value;
}

it.each([1, 7, 4242])("agrees with PostgreSQL on a seeded workload (seed %i)", { timeout: 120_000 }, async (seed) => {
	const part = await openTestPartition(database.db);
	const { database: file, storage: sqlite } = await openSqlite(files.path(), { partitionId: part.partitionId });
	const pg = part.storage;
	const w = workload(seed);
	let refusals = 0;
	const touchedDocuments = new Set<number>();
	for (let step = 0; step < 160; step++) {
		// Sometimes several batches in one call, so a refusal in the middle keeps exactly the prefix.
		const batches = Array.from({ length: step % 8 === 0 ? 3 : 1 }, () => w.batch());
		const results = [];
		for (const storage of [pg, sqlite]) {
			const receipts: [number, number][] = [];
			const result = await storage.commit(batches, (index, seq) => receipts.push([index, seq]), ctx);
			results.push({ receipts, stored: result.stored, kind: result.kind, refused: result.kind === "refused" ? (result.refused as Error).message : undefined });
		}
		expect(results[1], `step ${step}: ${JSON.stringify(batches)}`).toEqual(results[0]);
		const { stored, receipts, refused } = results[0]!;
		if (refused !== undefined) refusals++;
		for (let i = 0; i < stored; i++) w.accept(batches[i]!, receipts[i]![1]);
		if (stored > 0) {
			// The last accepted batch is the state PostgreSQL is in now.
			const commit = readSourceOutbox(file, { after: receipts.at(-1)![1] - 1 })[0]!;
			for (const change of commit.changes) {
				const expected = await asCommitted(pg, change);
				const actual = change.type === "document" ? change.content?.value : change.record;
				expect(actual, `step ${step}: outbox ${change.type} ${change.id}`).toEqual(expected);
				if (change.type === "document") touchedDocuments.add(change.id);
			}
		}
	}
	// The workload really exercised what it claims to.
	expect(refusals).toBeGreaterThan(10);
	expect(w.conversations.length).toBeGreaterThan(8);
	expect(w.entries.length).toBeGreaterThan(40);
	expect(touchedDocuments.size).toBeGreaterThan(10);
	const [expected, actual] = [await everything(pg, w, seed), await everything(sqlite, w, seed)];
	expect(Object.keys(expected).length).toBeGreaterThan(500);
	expect(actual).toEqual(expected);
});
