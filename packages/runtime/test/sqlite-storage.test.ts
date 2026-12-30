import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { StorageWrite } from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import type { ObjectStore } from "@pim/contracts/platform";
import { afterAll, describe, expect, it } from "vitest";
import { entryMedia, mediaKey } from "../src/entry-media.ts";
import { AmbiguousCommit, OwnershipLost, StorageRejected, UnconfirmedCommit } from "../src/errors.ts";
import { readSourceOutbox, readSourcePage, type SourceCommit, trimSourceOutbox } from "../src/sqlite-outbox.ts";
import { reconcileSqliteCommit, SqlitePiStorage } from "../src/sqlite-storage.ts";
import { memoryIds, nodeSqlite, openSqlite, sqliteDir } from "./support/sqlite.ts";

const ctx = BACKGROUND_CONTEXT;
const files = sqliteDir();
afterAll(() => files.remove());

const conversation = (id: number, parent?: { conversationId: number; at: number }) => ({ type: "conversation", value: { id, ...(parent === undefined ? {} : { parent }) } }) as unknown as StorageWrite;
const entry = (id: number, conversationId: number, extra: object = {}) => ({ type: "entry", value: { id, conversationId, kind: "note", ...extra } }) as unknown as StorageWrite;
const task = (id: number, conversationId: number, status: string, extra: object = {}) => ({ type: "task", value: { id, conversationId, kind: "t", abortRequested: false, background: false, state: { status }, ...extra } }) as unknown as StorageWrite;
const submission = (id: number, conversationId: number, requestId: string, extra: object = {}) => ({ type: "submission", value: { id, conversationId, requestId, status: "queued", ...extra } }) as unknown as StorageWrite;
const latest = (id: number, value: object, conversationId = 2) =>
	({ type: "document.create", record: { id, kind: "live", scope: { kind: "conversation", conversationId }, history: "latest" }, content: { kind: "base", version: 1, value } }) as unknown as StorageWrite;
const delta = (id: number, path: string, text: unknown) => ({ type: "document.change", id, content: { kind: "delta", version: 1, ops: [["s", [path], text]] } }) as unknown as StorageWrite;
const base = (id: number, value: object) => ({ type: "document.change", id, content: { kind: "base", version: 1, value } }) as unknown as StorageWrite;
const scan = (storage: SqlitePiStorage, conversationId: number) => storage.scanEntries({ conversationId: conversationId as never, order: "ascending" }, 100, undefined, ctx).then((page) => page.items.map((e) => e.id as number));
const documentValue = (commit: SourceCommit) => commit.changes.flatMap((c) => (c.type === "document" ? [c.content?.value] : []));
const fields = (database: ReturnType<typeof nodeSqlite>, table: string) => (database.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("restart", () => {
	it("reads the same records, forks, documents and outbox from the file, and continues the Seq and ids above them", async () => {
		const path = files.path();
		const ids = memoryIds();
		const first = await openSqlite(path, { ids });
		await commitWrites(first.storage, [conversation(2), entry(3, 2), entry(4, 2)], ctx);
		await commitWrites(first.storage, [conversation(5, { conversationId: 2, at: 3 }), entry(6, 5), task(7, 5, "waiting"), submission(8, 5, "r")], ctx);
		await commitWrites(first.storage, [latest(9, { a: 1 })], ctx);
		await commitWrites(first.storage, [delta(9, "a", 2)], ctx);
		const before = readSourceOutbox(first.database);
		await first.storage.close(ctx);
		first.database.close();

		const second = await openSqlite(path, { ids });
		expect(second.storage.epoch).toBe(first.storage.epoch + 1);
		expect(await scan(second.storage, 2)).toEqual([3, 4]);
		expect(await scan(second.storage, 5)).toEqual([3, 6]); // the fork sees its parent only up to where it forked
		expect(await second.storage.task(7 as never, ctx)).toMatchObject({ state: { status: "waiting" } });
		expect(await second.storage.submissionByRequest(5 as never, "r", ctx)).toMatchObject({ id: 8 });
		expect((await second.storage.document(9 as never, "current", ctx))?.value).toEqual({ a: 2 });
		expect(readSourceOutbox(second.database)).toEqual(before);
		expect(await second.storage.mintId()).toBeGreaterThan(9);
		expect(await commitWrites(second.storage, [entry(10, 5)], ctx)).toBe(5);
	});
});

describe("one database, one partition, one writer", () => {
	it("keeps two partitions apart, and refuses to open a database as another owner, partition or kind", async () => {
		const a = await openSqlite(files.path());
		const path = files.path();
		const b = await openSqlite(path, { partitionId: "family", kind: "family" });
		await commitWrites(a.storage, [conversation(2), entry(3, 2, { data: "A" })], ctx);
		await commitWrites(b.storage, [conversation(2), entry(3, 2, { data: "B" })], ctx);
		expect((await a.storage.entry(3 as never, ctx))?.entry.data).toBe("A");
		expect((await b.storage.entry(3 as never, ctx))?.entry.data).toBe("B");
		for (const other of [{ ownerId: "intruder" }, { partitionId: "other" }, { kind: "home" as const }]) {
			await expect(SqlitePiStorage.open({ storage: b.database, ownerId: "owner", partitionId: "family", kind: "family", ids: memoryIds(), ...other })).rejects.toThrow("This database is the family partition family of owner owner");
		}
		await commitWrites(b.storage, [entry(4, 2)], ctx); // the refused opens fenced nothing out
	});

	it("keeps conversation 1 to the home partition", async () => {
		const family = await openSqlite(files.path(), { partitionId: "family", kind: "family" });
		await expect(commitWrites(family.storage, [conversation(1)], ctx)).rejects.toThrow("The root conversation 1 belongs to the home partition");
		await commitWrites((await openSqlite(files.path())).storage, [conversation(1)], ctx);
	});

	it("fences out the instance that opened before: it writes nothing", async () => {
		const path = files.path();
		const old = await openSqlite(path);
		await commitWrites(old.storage, [conversation(2)], ctx);
		const next = await SqlitePiStorage.open({ storage: old.database, ownerId: "owner", partitionId: "home", kind: "home", ids: memoryIds() });
		const received: number[] = [];
		await expect(old.storage.commit([[entry(3, 2)]], (_, seq) => received.push(seq), ctx)).rejects.toBeInstanceOf(OwnershipLost);
		expect(received).toEqual([]);
		expect(await scan(next, 2)).toEqual([]);
		expect(await commitWrites(next, [entry(3, 2)], ctx)).toBe(2);
	});
});

describe("atomic batches", () => {
	it("stores the batches before the one refused and leaves nothing of it or of those after it", async () => {
		const { storage, database } = await openSqlite(files.path());
		const received: [number, number][] = [];
		const result = await storage.commit(
			// The second batch writes an entry and a task before its document change is found to have no document.
			[[conversation(2)], [entry(3, 2), task(4, 2, "pending"), delta(99, "a", 1)], [entry(5, 2)]],
			(index, seq) => received.push([index, seq]),
			ctx,
		);
		expect(result).toMatchObject({ kind: "refused", stored: 1 });
		expect(received).toEqual([[0, 1]]);
		expect(await storage.task(4 as never, ctx)).toBeUndefined();
		expect(await scan(storage, 2)).toEqual([]);
		expect(readSourceOutbox(database).map((c) => c.seq)).toEqual([1]);
		// Neither the ids nor the Seq were consumed.
		expect(await commitWrites(storage, [entry(3, 2), entry(5, 2)], ctx)).toBe(2);
	});

	it("rejects the call on a database error, keeping and receipting only the prefix", async () => {
		const { storage, database } = await openSqlite(files.path());
		const received: number[] = [];
		const duplicateRequest = [entry(3, 2), submission(4, 2, "r"), submission(5, 2, "r")];
		await expect(storage.commit([[conversation(2)], duplicateRequest], (_, seq) => received.push(seq), ctx)).rejects.toThrow(/UNIQUE/);
		expect(received).toEqual([1]);
		expect(await scan(storage, 2)).toEqual([]);
		expect(readSourceOutbox(database)).toHaveLength(1);
	});
});

/** Every commit, read page by page. */
function pages(database: ReturnType<typeof nodeSqlite>, bounds: { limit?: number; maxBytes?: number }, after = 0) {
	const found = [];
	for (;;) {
		const page = readSourcePage(database, { ...bounds, after });
		found.push(page);
		if (!page.more) return found;
		after = page.commits.at(-1)!.seq;
	}
}

describe("source outbox", () => {
	it("keeps what each commit wrote as it was then, after later commits change or prune it", async () => {
		const { storage, database } = await openSqlite(files.path());
		storage.reservePublicChatId("parent-chat");
		await commitWrites(storage, [conversation(2), entry(3, 2), latest(4, { text: "a" }), task(5, 2, "running")], ctx);
		await commitWrites(storage, [delta(4, "text", "ab"), task(5, 2, "waiting")], ctx);
		await commitWrites(storage, [base(4, { text: "abc" }), conversation(6, { conversationId: 2, at: 3 })], ctx); // prunes the earlier revisions
		await commitWrites(storage, [{ type: "document.retire", id: 4 as never }, task(5, 2, "terminal")], ctx);
		const commits = readSourceOutbox(database);
		expect(commits.map((c) => [c.seq, c.ownerId, c.partitionId, c.version])).toEqual([1, 2, 3, 4].map((seq) => [seq, "owner", "home", 1]));
		expect(commits.map(documentValue)).toEqual([[{ text: "a" }], [{ text: "ab" }], [{ text: "abc" }], [undefined]]);
		expect(commits.flatMap((c) => c.changes.flatMap((change) => (change.type === "task" ? [change.record.state.status] : [])))).toEqual(["running", "waiting", "terminal"]);
		expect(commits[2]!.changes[0]).toMatchObject({ type: "conversation", conversationId: 6, parentPublicChatId: "parent-chat", record: { parent: { conversationId: 2, at: 3 } } });
		expect(commits[3]!.changes.find((c) => c.type === "document")).toMatchObject({ conversationId: 2, record: { createdAt: 1, retiredAt: 4 } });
		// Every change names its chat as clients do, so a consumer looks nothing up.
		expect(commits.flatMap((c) => c.changes).filter((c) => c.conversationId === 2).map((c) => [c.type, c.publicChatId])).toEqual(
			["conversation", "entry", "task", "document", "task", "document", "document", "task", "document"].map((type) => [type, "parent-chat"]),
		);
		expect(readSourceOutbox(database, { after: 1, limit: 2 })).toEqual(commits.slice(1, 3));
	});

	it("trims idempotently, refuses to read over what it trimmed, and keeps the receipts", async () => {
		const { storage, database } = await openSqlite(files.path());
		await commitWrites(storage, [conversation(2)], ctx);
		await commitWrites(storage, [entry(3, 2)], ctx);
		const [first, second] = readSourceOutbox(database);
		trimSourceOutbox(database, 1);
		trimSourceOutbox(database, 1);
		expect(readSourceOutbox(database, { after: 1 })).toEqual([second]);
		expect(() => readSourceOutbox(database)).toThrow(/trimmed through Seq 1/);
		expect(reconcileSqliteCommit(database, first!.batchId)).toEqual({ committed: true, seq: 1 });
		// A bound past the head trims only what exists, so later commits are still delivered.
		expect(trimSourceOutbox(database, 1_000)).toEqual({ trimmedThrough: 2, done: true });
		await commitWrites(storage, [entry(4, 2)], ctx);
		expect(readSourceOutbox(database, { after: 2 }).map((c) => c.seq)).toEqual([3]);
	});
});

describe("source outbox bounds", () => {
	/** Commits of one entry each, whose data is `sizes[i]` two-byte characters. */
	async function filled(path: string, sizes: number[]) {
		const opened = await openSqlite(path);
		await commitWrites(opened.storage, [conversation(2)], ctx);
		for (const [i, size] of sizes.entries()) await commitWrites(opened.storage, [entry(3 + i, 2, { data: "é".repeat(size) })], ctx);
		return opened;
	}

	it("refuses bounds that are not positive integers, and lowers ones that are too large", async () => {
		const { database } = await filled(files.path(), [1]);
		for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
			expect(() => readSourceOutbox(database, { limit: bad }), `limit ${bad}`).toThrow(RangeError);
			expect(() => readSourcePage(database, { maxBytes: bad }), `maxBytes ${bad}`).toThrow(RangeError);
			expect(() => trimSourceOutbox(database, 2, { limit: bad }), `trim ${bad}`).toThrow(RangeError);
		}
		expect(() => readSourceOutbox(database, { after: -1 })).toThrow(RangeError);
		expect(readSourcePage(database, { limit: 5_000, maxBytes: 2 ** 40 })).toMatchObject({ limit: 1_000, maxBytes: 16 * 1024 * 1024, more: false });
		expect(readSourcePage(database)).toMatchObject({ limit: 100, maxBytes: 4 * 1024 * 1024 });
		expect(readSourceOutbox(database)).toHaveLength(2); // nothing was trimmed by the refused calls
	});

	it("bounds a page by commits and by UTF-8 bytes, and returns a commit over the budget alone", async () => {
		// Seq 1 is the conversation; then 400, 400, 6,000,000 and 400 bytes of data.
		const { database } = await filled(files.path(), [200, 200, 3_000_000, 200]);
		expect(pages(database, { limit: 2, maxBytes: 16 * 1024 * 1024 }).map((p) => p.commits.map((c) => c.seq))).toEqual([[1, 2], [3, 4], [5]]);
		// Counted in characters, the third commit would still fit 1,000 with the first two; counted in bytes it does not.
		const narrow = pages(database, { maxBytes: 1_000 });
		expect(narrow.map((p) => p.commits.map((c) => c.seq))).toEqual([[1, 2], [3], [4], [5]]);
		expect(narrow.map((p) => [p.oversized, p.more])).toEqual([[false, true], [false, true], [true, true], [false, false]]);
		for (const page of narrow) expect(page.oversized || page.bytes <= page.maxBytes).toBe(true);
		expect(narrow[2]!.bytes).toBeGreaterThan(6_000_000);
		expect(readSourcePage(database, { after: 5 })).toMatchObject({ commits: [], bytes: 0, more: false, oversized: false });
	});

	it("trims one bounded page per call and resumes after a restart", async () => {
		const path = files.path();
		const first = await filled(path, [200, 1_500_000, 200, 200, 200]);
		expect(trimSourceOutbox(first.database, 6, { limit: 2 })).toEqual({ trimmedThrough: 2, done: false });
		expect(fields(first.database, "pim_rt_outbox")).toBe(4);
		expect(() => readSourceOutbox(first.database, { after: 1 })).toThrow(/trimmed through Seq 2/);
		expect(readSourceOutbox(first.database, { after: 2 }).map((c) => c.seq)).toEqual([3, 4, 5, 6]);
		// The large commit goes alone, though it is over the budget.
		expect(trimSourceOutbox(first.database, 6, { maxBytes: 1_000 })).toEqual({ trimmedThrough: 3, done: false });
		expect(fields(first.database, "pim_rt_chunks WHERE scope = 'outbox'")).toBe(0);
		first.database.close();

		const second = await openSqlite(path);
		const results = [];
		do results.push(trimSourceOutbox(second.database, 5, { limit: 1 }));
		while (!results.at(-1)!.done);
		expect(results).toEqual([
			{ trimmedThrough: 4, done: false },
			{ trimmedThrough: 5, done: true },
		]);
		expect(trimSourceOutbox(second.database, 2)).toEqual({ trimmedThrough: 5, done: true }); // an older bound changes nothing
		expect(readSourceOutbox(second.database, { after: 5 }).map((c) => c.seq)).toEqual([6]);
	});
});

describe("progress markers", () => {
	const scope = { kind: "conversation", conversationId: 2 };
	const live = { generation: { attempt: 1, message: { content: [{ type: "text", text: "a" }] } }, tools: [{ taskId: 9, status: "running", output: "o" }] };
	const create = (id: number, kind: string) => ({ type: "document.create", record: { id, kind, scope, history: "latest" }, content: { kind: "base", version: 1, value: live } }) as unknown as StorageWrite;
	const change = (id: number, ...ops: unknown[]) => ({ type: "document.change", id, content: { kind: "delta", version: 1, ops } }) as unknown as StorageWrite;
	const text = ["a", ["generation", "message", "content", 0, "text"], "b"];

	async function after(writes: StorageWrite[], sourcePolicy?: "progress-markers") {
		const { storage, database } = await openSqlite(files.path(), sourcePolicy === undefined ? {} : { sourcePolicy });
		await commitWrites(storage, [conversation(2), create(3, "pi.live"), create(4, "other")], ctx);
		await commitWrites(storage, writes, ctx);
		return { commit: readSourceOutbox(database, { after: 1 })[0]!, value: (await storage.document(3 as never, "current", ctx))!.value };
	}

	it.each([
		["more text", [change(3, text)]],
		["a new content block", [change(3, ["p", ["generation", "message", "content"], 1, 0, [{ type: "text", text: "" }]])]],
		["tool output", [change(3, ["a", ["tools", 0, "output"], "p"], ["t", ["tools", 0, "output"], 1])]],
		["tool details", [change(3, ["s", ["tools", 0, "details"], { done: 1 }])]],
	])("marks a commit that only streamed %s, and stores the same document", async (_name, writes) => {
		const marked = await after(writes, "progress-markers");
		const full = await after(writes);
		expect(marked.commit.changes).toEqual([]);
		expect(marked.commit.progress).toEqual([{ id: 3, conversationId: 2, publicChatId: expect.any(String) }]);
		expect(marked.value).toEqual(full.value);
		expect(full.commit.progress).toBeUndefined();
		expect(documentValue(full.commit)).toEqual([full.value]);
	});

	it.each([
		["a tool's status", [change(3, text, ["s", ["tools", 0, "status"], "done"])]],
		["a new generation attempt", [change(3, ["s", ["generation"], { attempt: 2 }])]],
		["a retry", [change(3, ["s", ["generation", "retry"], { at: 1 }])]],
		["a new tool slot", [change(3, ["p", ["tools"], 1, 0, [{ taskId: 10, status: "pending" }]])]],
		["a removed field", [change(3, ["d", ["tools", 0, "output"]])]],
		["a new base", [base(3, {})]],
		["text with a task", [change(3, text), task(5, 2, "waiting")]],
		["text with an entry", [change(3, text), entry(5, 2)]],
		["text with a submission", [change(3, text), submission(5, 2, "r")]],
		["text beside another document", [change(3, text), change(4, text)]],
		["the same operation on another kind", [change(4, text)]],
	])("copies the value in full for %s", async (_name, writes) => {
		const { commit } = await after(writes, "progress-markers");
		expect(commit.progress).toBeUndefined();
		const documents = commit.changes.filter((c) => c.type === "document");
		expect(documents.length).toBeGreaterThan(0);
		for (const document of documents) expect(document.content).toBeDefined();
	});
});

describe("the caller's enqueue", () => {
	const enqueuing = (decide: (commit: SourceCommit) => void | Promise<void>) => async () => {
		const database = nodeSqlite(files.path());
		database.db.exec("CREATE TABLE work (seq INTEGER PRIMARY KEY, entries TEXT)");
		const storage = await SqlitePiStorage.open({
			storage: database,
			ownerId: "owner",
			partitionId: "home",
			kind: "home",
			ids: memoryIds(),
			enqueue: (commit, sql) => {
				sql.exec("INSERT INTO work (seq, entries) VALUES (?, ?)", commit.seq, JSON.stringify(commit.changes.flatMap((c) => (c.type === "entry" ? [c.id] : []))));
				return decide(commit);
			},
		});
		await commitWrites(storage, [conversation(2)], ctx);
		return { database, storage };
	};
	const only = (commit: SourceCommit) => commit.changes.some((c) => c.type === "entry");

	it("writes the caller's rows with the batch, from the commit the outbox holds", async () => {
		let seen: SourceCommit | undefined;
		const { database, storage } = await enqueuing((commit) => void (seen = commit))();
		await commitWrites(storage, [entry(3, 2), latest(4, { a: 1 })], ctx);
		expect(database.db.prepare("SELECT * FROM work ORDER BY seq").all()).toEqual([
			{ seq: 1, entries: "[]" },
			{ seq: 2, entries: "[3]" },
		]);
		expect(seen).toEqual(readSourceOutbox(database, { after: 1 })[0]);
	});

	it.each([
		["a refusal", () => { throw new StorageRejected("no"); }, "no"],
		["an error", () => { throw new Error("queue is broken"); }, "queue is broken"],
		["a promise", async () => {}, "enqueue must be synchronous"],
	] as const)("rolls the batch and the caller's rows back on %s", async (_name, fail, message) => {
		const { database, storage } = await enqueuing((commit) => (only(commit) ? fail() : undefined))();
		await expect(commitWrites(storage, [entry(3, 2)], ctx)).rejects.toThrow(message);
		expect(await scan(storage, 2)).toEqual([]);
		expect(fields(database, "work")).toBe(1);
		expect(readSourceOutbox(database)).toHaveLength(1);
		expect(await commitWrites(storage, [conversation(5)], ctx)).toBe(2);
	});
});

describe("an unconfirmed commit", () => {
	it("reports every batch it wrote, so one that landed is found when a later one was lost", async () => {
		const survived = files.path();
		const ids = memoryIds();
		const seed = ids.seed.bind(ids);
		const { storage, database } = await openSqlite(files.path(), { ids });
		// The second batch's new id is seeded between the two transactions: what the file holds then is all that survives.
		ids.seed = async (max) => {
			if (max === 3) database.db.exec(`VACUUM INTO '${survived}'`);
			await seed(max);
		};
		database.failSync = true;
		const received: number[] = [];
		const error = (await storage.commit([[conversation(2)], [entry(3, 2)]], (_, seq) => received.push(seq), ctx).catch((e: unknown) => e)) as UnconfirmedCommit;
		expect(error).toBeInstanceOf(UnconfirmedCommit);
		expect(error.batches.map((b) => b.seq)).toEqual([1, 2]);
		expect(error.batchId).toBe(error.batches[1]!.batchId);
		expect(storage.ambiguousBatches).toEqual(error.batches);
		expect(received).toEqual([]);

		const reopened = await openSqlite(survived, { ids });
		expect(error.batches.map((b) => reconcileSqliteCommit(reopened.database, b.batchId))).toEqual([{ committed: true, seq: 1 }, { committed: false }]);
		// The lost batch's Seq goes to the next commit, so only the batch id says which batch landed.
		expect(await commitWrites(reopened.storage, [entry(4, 2)], ctx)).toBe(2);
		expect(reconcileSqliteCommit(reopened.database, error.batches[1]!.batchId)).toEqual({ committed: false });
	});

	it("reports only the batches written when a later one fails too", async () => {
		const { storage, database } = await openSqlite(files.path());
		database.failSync = true;
		const error = (await storage.commit([[conversation(2)], [entry(3, 2), submission(4, 2, "r"), submission(5, 2, "r")]], () => {}, ctx).catch((e: unknown) => e)) as UnconfirmedCommit;
		expect(error).toBeInstanceOf(UnconfirmedCommit);
		expect(error.batches.map((b) => b.seq)).toEqual([1]);
	});

	it("is poisoned without a receipt, and its receipt answers after a reopen, however often it is asked", async () => {
		const path = files.path();
		const { storage, database } = await openSqlite(path);
		await commitWrites(storage, [conversation(2)], ctx);
		database.failSync = true;
		const received: number[] = [];
		const error = await storage.commit([[submission(3, 2, "request")]], (_, seq) => received.push(seq), ctx).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(AmbiguousCommit);
		expect(received).toEqual([]);
		await expect(storage.conversation(2 as never, ctx)).rejects.toThrow(/poisoned/);
		database.failSync = false;
		const reopened = await SqlitePiStorage.open({ storage: database, ownerId: "owner", partitionId: "home", kind: "home", ids: memoryIds() });
		const batchId = (error as AmbiguousCommit).batchId;
		expect(reconcileSqliteCommit(database, batchId)).toEqual({ committed: true, seq: 2 });
		expect(reconcileSqliteCommit(database, batchId)).toEqual({ committed: true, seq: 2 });
		expect(reconcileSqliteCommit(database, "never-sent")).toEqual({ committed: false });
		// The redelivered request is found, so it is not applied twice.
		expect(await reopened.submissionByRequest(2 as never, "request", ctx)).toMatchObject({ id: 3 });
	});
});

describe("pictures", () => {
	const PNG = Buffer.from("bytes the store must give back exactly");
	const sha = createHash("sha256").update(PNG).digest("hex");
	const picture = (id: number) => entry(id, 2, { model: [{ role: "user", content: [{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }] }] });

	it("keeps only a reference in the database and outbox, gives the bytes back on a read, and waits for the store before the transaction", async () => {
		const blobs = new Map<string, Uint8Array>();
		let down = false;
		const store = {
			async head(key: string) {
				if (down) throw new Error("the store is down");
				return blobs.has(key) ? ({} as never) : null;
			},
			async put(key: string, body: Uint8Array) {
				blobs.set(key, body);
				return {} as never;
			},
			async get(key: string) {
				const body = blobs.get(key);
				return body ? ({ body } as never) : null;
			},
		} as unknown as ObjectStore;
		const { storage, database } = await openSqlite(files.path(), { media: entryMedia(store) });
		await commitWrites(storage, [conversation(2), picture(3)], ctx);
		expect([...blobs.keys()]).toEqual([mediaKey("owner", sha)]);
		const image = (value: unknown) => (value as { model: { content: unknown[] }[] }).model[0]!.content[0];
		expect(image(readSourceOutbox(database)[0]!.changes[1]!.record)).toEqual({ type: "image", mimeType: "image/png", mediaRef: { sha256: sha, bytes: PNG.length } });
		expect(JSON.stringify(database.db.prepare("SELECT record FROM pim_rt_entries").all())).not.toContain(PNG.toString("base64"));
		expect(image((await storage.entry(3 as never, ctx))!.entry)).toEqual({ type: "image", data: PNG.toString("base64"), mimeType: "image/png" });
		// A store that fails leaves the earlier batch and nothing of this one.
		down = true;
		const received: number[] = [];
		await expect(storage.commit([[entry(4, 2)], [picture(5)]], (_, seq) => received.push(seq), ctx)).rejects.toThrow("the store is down");
		expect(received).toEqual([2]);
		expect(await scan(storage, 2)).toEqual([3, 4]);
	});
});

describe("records larger than a Durable Object row", () => {
	// Longer than one stored part, with a surrogate pair across the boundary wherever a part would end.
	const large = `x${"🙂".repeat(1_100_000)}`;

	it("splits them, reads them back exactly, and drops the parts a rewrite or trim replaces", async () => {
		const { storage, database } = await openSqlite(files.path());
		await commitWrites(storage, [conversation(2), entry(3, 2, { data: large }), task(4, 2, "running", { data: large }), latest(5, { large })], ctx);
		await commitWrites(storage, [delta(5, "more", large)], ctx);
		expect((await storage.entry(3 as never, ctx))?.entry.data === large).toBe(true);
		expect((await storage.scanEntries({ conversationId: 2 as never }, 1, undefined, ctx)).items[0]?.data === large).toBe(true);
		expect((await storage.task(4 as never, ctx) as unknown as { data: string }).data === large).toBe(true);
		expect((await storage.document(5 as never, "current", ctx))?.value).toEqual({ large, more: large });
		expect(readSourcePage(database)).toMatchObject({ oversized: true, more: true, commits: [{ seq: 1 }] });
		expect(documentValue(readSourceOutbox(database, { after: 1 })[0]!)[0]).toEqual({ large, more: large });
		const parts = (scope: string) => (database.db.prepare("SELECT count(*) AS n, max(length(CAST(data AS BLOB))) AS bytes FROM pim_rt_chunks WHERE scope = ?").get(scope) as { n: number; bytes: number | null });
		expect(parts("entry").bytes).toBeLessThan(4_000_000);
		expect(parts("task").n).toBeGreaterThan(1);
		await commitWrites(storage, [task(4, 2, "terminal"), base(5, {})], ctx);
		expect(parts("task").n).toBe(0);
		expect(parts("revision").n).toBe(0);
		while (!trimSourceOutbox(database, 3).done);
		expect(parts("outbox").n).toBe(0);
		expect(parts("entry").n).toBeGreaterThan(1); // the entry itself stays
	});
});
