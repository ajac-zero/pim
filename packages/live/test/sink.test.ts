/** The search Sink on real SQLite FTS5 (`node:sqlite`), against a small model of the source of truth that plays the gateway's guard. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { type Change, type FamilyBatch, MAX_BATCH_TEXT_BYTES, MAX_CHANGES, MAX_TEXT_BYTES, chatRevision, messageRevision } from "../src/sink/contract.ts";
import { RECLAIM_ROWS, RECLAIM_TEXT_BYTES, SearchSink, type SearchGuard, type SearchHit, type SinkStorage } from "../src/sink/search-sink.ts";

const ANA = "o_ana";
const F1 = "0f0f0f0f-0000-4000-8000-000000000001";
const F2 = "0f0f0f0f-0000-4000-8000-000000000002";

/** A Durable Object's storage, as the sink uses it, over `node:sqlite`. `failOn` makes a matching statement throw, after `failSkip` of them. */
function sqlite(path = ":memory:") {
	const db = new DatabaseSync(path);
	const storage: SinkStorage & { db: DatabaseSync; failOn?: RegExp; failSkip: number } = {
		db,
		failSkip: 0,
		sql: {
			exec<T>(query: string, ...bindings: (string | number | null)[]) {
				if (storage.failOn?.test(query) && storage.failSkip-- <= 0) throw new Error("disk I/O error");
				const rows = db.prepare(query).all(...bindings) as T[];
				return { toArray: () => rows };
			},
		},
		transactionSync<T>(run: () => T): T {
			db.exec("BEGIN");
			try {
				const result = run();
				db.exec("COMMIT");
				return result;
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		},
	};
	return storage;
}

const chat = (chatId: string, title: string, extra: Partial<Extract<Change, { type: "chat.upsert" }>> = {}): Change => ({ type: "chat.upsert", chatId, agentId: "a_1", title, archived: false, updatedAt: 1, ...extra });
const message = (chatId: string, messageId: string, text: string, updatedAt = 1, role: "user" | "assistant" = "user"): Change => ({ type: "message.upsert", chatId, messageId, role, text, updatedAt });
const dropMessage = (chatId: string, messageId: string): Change => ({ type: "message.delete", chatId, messageId });
const dropChat = (chatId: string): Change => ({ type: "chat.delete", chatId });
const batch = (seq: number, changes: Change[], familyId = F1, ownerId = ANA): FamilyBatch => ({ v: 1, ownerId, familyId, seq, changes });

/** What is true now: the same rules as the source (a deleted id never returns), written apart from the sink's. */
function source() {
	const chats = new Map<string, Extract<Change, { type: "chat.upsert" }>>();
	const messages = new Map<string, Extract<Change, { type: "message.upsert" }>>();
	const deletedChats = new Set<string>();
	const deletedMessages = new Set<string>();
	const hidden = new Set<string>();
	const apply = (changes: readonly Change[]) => {
		for (const c of changes) {
			if (deletedChats.has(c.chatId)) continue;
			if (c.type === "chat.upsert") chats.set(c.chatId, c);
			else if (c.type === "chat.delete") {
				deletedChats.add(c.chatId);
				chats.delete(c.chatId);
				for (const key of [...messages.keys()]) if (key.startsWith(`${c.chatId}/`)) messages.delete(key);
			} else if (c.type === "message.delete") {
				deletedMessages.add(`${c.chatId}/${c.messageId}`);
				messages.delete(`${c.chatId}/${c.messageId}`);
			} else if (!deletedMessages.has(`${c.chatId}/${c.messageId}`)) messages.set(`${c.chatId}/${c.messageId}`, c);
		}
	};
	const guard: SearchGuard = async (candidates) =>
		candidates.flatMap(({ chatId, messageId }) => {
			const now = chats.get(chatId);
			const said = messageId ? messages.get(`${chatId}/${messageId}`) : undefined;
			if (!now || hidden.has(chatId) || (messageId && !said)) return [];
			return [{ chatId, chatRevision: chatRevision(now), ...(said ? { messageId: said.messageId, messageRevision: messageRevision(said) } : {}) }];
		});
	/** The snapshot a producer would export: everything there is, and a delete for everything deleted. */
	const snapshot = (): Change[] => [
		...chats.values(),
		...messages.values(),
		...[...deletedChats].map(dropChat),
		...[...deletedMessages].filter((key) => !deletedChats.has(key.split("/")[0]!)).map((key) => dropMessage(key.split("/")[0]!, key.split("/")[1]!)),
	];
	return { apply, guard, snapshot, hidden, chats, messages };
}

/** A sink and its source, fed together. */
function world(storage = sqlite()) {
	const sink = new SearchSink(storage, { ownerId: ANA });
	const truth = source();
	const next = new Map<string, number>();
	const send = (changes: Change[], familyId = F1) => {
		const seq = (next.get(familyId) ?? 0) + 1;
		const result = sink.apply(batch(seq, changes, familyId));
		expect(result).toEqual({ status: "applied", delivery: "ack", seq });
		next.set(familyId, seq);
		truth.apply(changes);
	};
	return { storage, sink, truth, send };
}

/** `chatId` or `chatId/messageId` of every hit, over all pages. */
async function found(sink: SearchSink, query: string, guard: SearchGuard, limit = 50): Promise<string[]> {
	const names: string[] = [];
	let cursor: string | null = null;
	do {
		const page = await sink.search(ANA, { query, limit, cursor }, guard);
		if (page.status !== "ok") throw new Error(page.detail);
		names.push(...page.hits.map((hit) => (hit.messageId ? `${hit.chatId}/${hit.messageId}` : hit.chatId)));
		cursor = page.nextCursor;
	} while (cursor);
	return names;
}

const hitsOf = async (sink: SearchSink, query: string, guard: SearchGuard): Promise<SearchHit[]> => {
	const page = await sink.search(ANA, { query }, guard);
	if (page.status !== "ok") throw new Error(page.detail);
	return page.hits;
};

/** Reclaims until nothing obsolete is left, and says how many chunks that took. */
function drain(sink: SearchSink): number {
	let chunks = 0;
	while (sink.reclaimPending()) {
		sink.reclaim();
		if (++chunks > 10_000) throw new Error("reclaim does not finish");
	}
	return chunks;
}

const count = (storage: ReturnType<typeof sqlite>, table: "sink_doc" | "sink_fts" | "sink_claim" | "sink_reclaim") => (storage.db.prepare(`SELECT count(*) AS rows FROM ${table}`).get() as { rows: number }).rows;

/** Whether a word is anywhere in the text index's pages, searchable or not. */
const inPages = (storage: ReturnType<typeof sqlite>, word: string) => (storage.db.prepare("SELECT block FROM sink_fts_data").all() as { block: Uint8Array }[]).some((row) => Buffer.from(row.block).includes(word));

/** Throws if the text index disagrees with itself or with the rows it holds. */
const checkIntegrity = (storage: ReturnType<typeof sqlite>) => storage.db.exec("INSERT INTO sink_fts (sink_fts, rank) VALUES ('integrity-check', 1)");

/** Stages a whole snapshot, sealed. */
function begin(sink: SearchSink, snapshotSeq: number, changes: Change[] = [], familyId = F1): string {
	const started = sink.beginRebuild(ANA, familyId, snapshotSeq);
	if (started.status !== "ok") throw new Error(started.detail);
	if (changes.length > 0) expect(sink.stageSnapshot(ANA, familyId, started.rebuildId, changes)).toEqual({ status: "ok" });
	expect(sink.sealRebuild(ANA, familyId, started.rebuildId)).toMatchObject({ status: "ok" });
	return started.rebuildId;
}

/** Everything the database holds as text, to show what a delete leaves behind. */
const storedText = (storage: ReturnType<typeof sqlite>) => (storage.db.prepare("SELECT body FROM sink_fts").all() as { body: string }[]).map((row) => row.body).join("\n");

describe("what search finds", () => {
	it("finds chats by title and messages by text, newest first, with links", async () => {
		const { sink, truth, send } = world();
		send([chat("c1", "Heron survey", { updatedAt: 10, archived: true }), message("c1", "4", "Where does the heron nest?", 30), message("c1", "5", "In the reeds.", 40, "assistant")]);
		expect(await hitsOf(sink, "heron", truth.guard)).toEqual([
			{ chatId: "c1", messageId: "4", agentId: "a_1", title: "Heron survey", archived: true, role: "user", snippet: "Where does the heron nest?", updatedAt: 30, href: "/chat/c1#message-4" },
			{ chatId: "c1", agentId: "a_1", title: "Heron survey", archived: true, updatedAt: 10, href: "/chat/c1" },
		]);
	});

	it("follows edits and renames", async () => {
		const { sink, truth, send } = world();
		send([chat("c1", "Lunch"), message("c1", "1", "soup and bread")]);
		send([message("c1", "1", "salad and bread"), chat("c1", "Dinner")]);
		expect(await found(sink, "soup", truth.guard)).toEqual([]);
		expect(await found(sink, "lunch", truth.guard)).toEqual([]);
		expect(await found(sink, "salad", truth.guard)).toEqual(["c1/1"]);
		expect(await found(sink, "dinner", truth.guard)).toEqual(["c1"]);
	});

	it("keeps no text of anything deleted, and nothing brings a deleted id back", async () => {
		const { sink, truth, send, storage } = world();
		send([chat("c1", "Kept"), message("c1", "1", "ephemeral walrus"), message("c1", "2", "lasting walrus"), chat("c2", "Doomed walrus"), message("c2", "1", "secret walrus")]);
		send([dropMessage("c1", "1"), dropChat("c2")]);
		// A run that finished after the delete, or a late announcement of the chat.
		send([message("c1", "1", "ephemeral walrus"), chat("c2", "Doomed walrus"), message("c2", "1", "secret walrus"), message("c2", "9", "late walrus")]);
		expect(await found(sink, "walrus", truth.guard)).toEqual(["c1/2"]);
		drain(sink);
		expect(storedText(storage)).not.toMatch(/ephemeral|secret|Doomed|late/);
		// A tombstone is ids: no content, and no hash of it.
		expect(storage.db.prepare("SELECT chat_id, message_id, revision, role, agent_id, updated_at FROM sink_doc WHERE chat_id = 'c2' OR message_id = '1' AND chat_id = 'c1' ORDER BY chat_id").all()).toEqual(
			[["c1", "1"], ["c2", ""]].map(([chat_id, message_id]) => ({ chat_id, message_id, revision: null, role: null, agent_id: null, updated_at: null })),
		);
	});

	it("takes edited and deleted words out of the index's pages as they are delivered", () => {
		const { storage, send } = world();
		// Words that share no start with another, so a page holds each whole.
		send([chat("c1", "qqtitle"), message("c1", "1", "jjedited"), message("c1", "2", "zzdeleted"), chat("c2", "xxchat")]);
		for (const word of ["qqtitle", "jjedited", "zzdeleted", "xxchat"]) expect(inPages(storage, word), word).toBe(true);
		send([chat("c1", "Plain"), message("c1", "1", "plain"), dropMessage("c1", "2"), dropChat("c2")]);
		for (const word of ["qqtitle", "jjedited", "zzdeleted", "xxchat"]) expect(inPages(storage, word), word).toBe(false);
		checkIntegrity(storage);
	});

	it("does not show a message until its chat is there", async () => {
		const { sink, truth, send } = world();
		send([message("c1", "1", "orphan otter")]);
		expect(await found(sink, "otter", async (candidates) => candidates)).toEqual([]);
		send([chat("c1", "River")]);
		expect(await found(sink, "otter", truth.guard)).toEqual(["c1/1"]);
	});

	it("scopes a fork's entries by chat", async () => {
		const { sink, truth, send } = world();
		send([chat("parent", "Trip"), message("parent", "3", "ferry to Gotland")]);
		send([chat("fork", "Trip"), message("fork", "3", "ferry to Gotland")]);
		expect((await found(sink, "gotland", truth.guard)).sort()).toEqual(["fork/3", "parent/3"]);
		send([message("fork", "3", "ferry to Visby")]);
		send([dropChat("parent")]);
		expect(await found(sink, "gotland", truth.guard)).toEqual([]);
		expect(await found(sink, "visby", truth.guard)).toEqual(["fork/3"]);
	});

	it("takes the query as words, never as FTS5 syntax, folding case and accents", async () => {
		const { sink, truth, send } = world();
		send([chat("c1", "Notes"), message("c1", "1", "La Reunión es NOT today"), message("c1", "2", "apples OR pears")]);
		expect(await found(sink, "reunion", truth.guard)).toEqual(["c1/1"]);
		expect(await found(sink, "today NOT", truth.guard)).toEqual(["c1/1"]);
		expect(await found(sink, "apples OR", truth.guard)).toEqual(["c1/2"]);
		expect(await found(sink, "apples reunion", truth.guard)).toEqual([]);
		// Whole words only: no prefixes, and `*` is not one.
		expect(await found(sink, "appl*", truth.guard)).toEqual([]);
		for (const query of ['"', "a:b", "body:apples", "NEAR(a b)", "(", "^apples", "- -", "", "   ", "\0"]) {
			expect((await sink.search(ANA, { query }, truth.guard)).status, query).toBe("ok");
		}
		expect(await found(sink, 'pears" "apples', truth.guard)).toEqual(["c1/2"]);
		expect(await found(sink, "- apples -", truth.guard)).toEqual(["c1/2"]);
		expect(await found(sink, "- -", truth.guard)).toEqual([]);
	});

	it("gives snippets and titles as one bounded plain line", async () => {
		const { sink, truth, send } = world();
		send([chat("c1", `<b>title</b>\n‮gnp.exe ${"x".repeat(500)}`), message("c1", "1", `<script>alert(1)</script>\u0000\u0007\n\tbadger ${"y".repeat(5000)}`)]);
		const [title] = await hitsOf(sink, "title", truth.guard);
		const [said] = await hitsOf(sink, "badger", truth.guard);
		expect(title!.title.startsWith("<b>title</b> gnp.exe xxx")).toBe(true);
		expect(title!.title).toHaveLength(201);
		expect(said!.snippet!.startsWith("<script>alert(1)</script> badger yyy")).toBe(true);
		expect(said!.snippet).toHaveLength(301);
	});

	it("pages through matches of the same instant without repeating or missing one", async () => {
		const { sink, truth, send } = world();
		send([chat("c1", "Log"), ...Array.from({ length: 7 }, (_, i) => message("c1", String(i + 1), "tick", i < 5 ? 100 : 200))]);
		const all = await found(sink, "tick", truth.guard, 2);
		expect([...all].sort()).toEqual(["c1/1", "c1/2", "c1/3", "c1/4", "c1/5", "c1/6", "c1/7"]);
		expect(all.slice(0, 2).sort()).toEqual(["c1/6", "c1/7"]);
		const page = await sink.search(ANA, { query: "tick", limit: 2 }, truth.guard);
		expect(page.status === "ok" && page.nextCursor).toMatch(/^200:[0-9a-f]{32}$/);
		for (const request of [{ query: "tick", limit: 0 }, { query: "tick", limit: 51 }, { query: "tick", limit: 1.5 }, { query: "tick", cursor: "1:c1" }, { query: "x".repeat(201) }, { query: 4 as unknown as string }]) {
			expect(await sink.search(ANA, request, truth.guard), JSON.stringify(request)).toMatchObject({ status: "rejected", reason: "invalid" });
		}
	});
});

describe("stale access", () => {
	it("asks the guard about ids and revisions only, and shows what it vouches for", async () => {
		const { sink, truth, send } = world();
		send([chat("c1", "Alpha moose"), message("c1", "1", "moose tracks"), chat("c2", "Beta moose")]);
		truth.hidden.add("c2");
		const asked: unknown[] = [];
		const hits = await found(sink, "moose", async (candidates) => {
			asked.push(...candidates);
			return truth.guard(candidates);
		});
		expect(hits.sort()).toEqual(["c1", "c1/1"]);
		expect(JSON.stringify(asked)).not.toMatch(/Alpha|Beta|tracks/);
		expect(asked).toHaveLength(3);
		truth.hidden.add("c1");
		expect(await found(sink, "moose", truth.guard)).toEqual([]);
	});

	it("hides what the source has changed and the index has not heard of", async () => {
		const { sink, truth, send } = world();
		send([chat("c1", "Plans"), message("c1", "1", "meet at the lynx statue"), message("c1", "2", "lynx again")]);
		truth.apply([message("c1", "1", "(removed) lynx")]);
		expect(await found(sink, "lynx", truth.guard)).toEqual(["c1/2"]);
		// A renamed chat hides its messages too: their hit would show the old title.
		truth.apply([chat("c1", "New plans")]);
		expect(await found(sink, "lynx", truth.guard)).toEqual([]);
	});

	it("does not show a revision that was replaced while the guard ran", async () => {
		const { sink, truth, send } = world();
		send([chat("c1", "Plans"), message("c1", "1", "old ibex"), message("c1", "2", "other ibex")]);
		const hits = await found(sink, "ibex", async (candidates) => {
			const approved = await truth.guard(candidates);
			send([message("c1", "1", "new ibex with a secret"), dropMessage("c1", "2")]);
			return approved;
		});
		expect(hits).toEqual([]);
	});

	it("shows nothing when the guard fails or answers with something else", async () => {
		const { sink, send } = world();
		send([chat("c1", "vole"), message("c1", "1", "vole")]);
		await expect(sink.search(ANA, { query: "vole" }, async () => Promise.reject(new Error("PostgreSQL is away")))).rejects.toThrow("PostgreSQL is away");
		for (const answer of [undefined, null, true, [null], [{ chatId: "c1" }], [{ chatId: "c1", chatRevision: "0" }], [{ chatId: "c2", chatRevision: "0" }]]) {
			expect(await found(sink, "vole", async () => answer as never), JSON.stringify(answer)).toEqual([]);
		}
		expect(await sink.search(ANA, { query: "vole" }, undefined as never)).toMatchObject({ status: "rejected" });
	});

	it("still pages past matches the guard hid", async () => {
		const { sink, truth, send } = world();
		send([chat("seen", "Seen"), message("seen", "1", "crane", 1), chat("gone", "Gone"), message("gone", "1", "crane", 2)]);
		truth.hidden.add("gone");
		const first = await sink.search(ANA, { query: "crane", limit: 1 }, truth.guard);
		expect(first).toMatchObject({ status: "ok", hits: [] });
		expect(await found(sink, "crane", truth.guard, 1)).toEqual(["seen/1"]);
	});
});

describe("receiving batches", () => {
	it("takes each sequence once, in order, and says where to replay from", async () => {
		const { sink, truth } = world();
		const batches = [batch(1, [chat("c1", "Seq")]), batch(2, [message("c1", "1", "first gnu")]), batch(3, [message("c1", "1", "second gnu")]), batch(4, [dropMessage("c1", "1")])];
		for (const b of batches) truth.apply(b.changes);
		expect(sink.apply(batches[2]!)).toEqual({ status: "gap", delivery: "retry", seq: 0, replayFrom: 1 });
		expect(sink.apply(batches[0]!)).toEqual({ status: "applied", delivery: "ack", seq: 1 });
		expect(sink.apply(batches[2]!)).toEqual({ status: "gap", delivery: "retry", seq: 1, replayFrom: 2 });
		expect(sink.apply(batches[1]!)).toEqual({ status: "applied", delivery: "ack", seq: 2 });
		expect(sink.apply(batches[2]!)).toEqual({ status: "applied", delivery: "ack", seq: 3 });
		// A redelivery, with the fields in another order, changes nothing and does not undo what came after it.
		const redelivered = JSON.parse(JSON.stringify(batches[1], ["changes", "v", "text", "type", "role", "seq", "updatedAt", "messageId", "chatId", "familyId", "ownerId"])) as FamilyBatch;
		expect(sink.apply(redelivered)).toEqual({ status: "duplicate", delivery: "ack", seq: 3 });
		expect(sink.apply(batches[3]!)).toEqual({ status: "applied", delivery: "ack", seq: 4 });
		expect(sink.apply(batches[2]!)).toEqual({ status: "duplicate", delivery: "ack", seq: 4 });
		expect(await found(sink, "gnu", truth.guard)).toEqual([]);
		expect(sink.apply(batch(2, [message("c1", "1", "something else")]))).toMatchObject({ status: "rejected", reason: "batch_conflict" });
	});

	it("leaves index and watermark untouched when a write fails part way", async () => {
		const { sink, truth, send, storage } = world();
		send([chat("c1", "Atomic"), message("c1", "1", "before yak")]);
		const changes = [message("c1", "1", "after yak"), message("c1", "2", "more yak")];
		for (const statement of [/^INSERT INTO sink_fts/, /^INSERT OR REPLACE INTO sink_family/, /^INSERT INTO sink_batch/]) {
			storage.failOn = statement;
			expect(() => sink.apply(batch(2, changes))).toThrow("disk I/O error");
			storage.failOn = undefined;
			expect(await found(sink, "before", truth.guard)).toEqual(["c1/1"]);
			expect(storedText(storage)).not.toMatch(/after|more/);
		}
		send(changes);
		expect((await found(sink, "yak", truth.guard)).sort()).toEqual(["c1/1", "c1/2"]);
	});

	it("refuses a whole batch that reaches into another family's chat", async () => {
		const { sink, truth, send, storage } = world();
		send([chat("c1", "Family one"), message("c1", "1", "tapir")]);
		send([chat("c2", "Family two"), message("c2", "1", "tapir")], F2);
		for (const intrusion of [message("c1", "1", "overwritten"), chat("c1", "overwritten"), dropChat("c1"), dropMessage("c1", "1")]) {
			expect(sink.apply(batch(2, [message("c2", "2", "smuggled"), intrusion], F2))).toMatchObject({ status: "rejected", reason: "chat_family_conflict" });
		}
		expect(storedText(storage)).not.toMatch(/overwritten|smuggled/);
		expect((await found(sink, "tapir", truth.guard)).sort()).toEqual(["c1/1", "c2/1"]);
		// Each family counts for itself.
		send([message("c2", "2", "tapir")], F2);
		send([message("c1", "2", "tapir")]);
	});

	it("refuses malformed batches without writing or binding anything", () => {
		const storage = sqlite();
		const sink = new SearchSink(storage);
		const good = batch(1, [chat("c1", "ok")]);
		const change = (extra: Record<string, unknown>, base: Change = message("c1", "1", "hi")) => ({ ...good, changes: [{ ...base, ...extra }] });
		const bad: unknown[] = [
			null, "batch", [], { ...good, v: 2 }, { ...good, extra: 1 },
			{ ...good, seq: 0 }, { ...good, seq: 1.5 }, { ...good, seq: "1" }, { ...good, seq: Number.MAX_SAFE_INTEGER + 1 },
			{ ...good, ownerId: "ana" }, { ...good, ownerId: "o_" }, { ...good, familyId: "" }, { ...good, familyId: "a b" },
			{ ...good, changes: {} }, { ...good, changes: [null] }, { ...good, changes: Array(MAX_CHANGES + 1).fill(dropChat("c1")) },
			change({ type: "message.partial" }), change({ type: "toString" }), change({ toolCalls: [] }), change({ role: "system" }), change({ role: "toolResult" }),
			change({ chatId: "c1/../2" }), change({ messageId: 1 }), change({ text: null }), change({ updatedAt: -1 }), change({ updatedAt: "now" }),
			change({ text: "é".repeat(MAX_TEXT_BYTES / 2 + 1) }), { ...good, changes: Array(MAX_BATCH_TEXT_BYTES / MAX_TEXT_BYTES + 1).fill(message("c1", "1", "a".repeat(MAX_TEXT_BYTES))) }, change({ archived: 0 }, chat("c1", "t")), change({ agentId: "" }, chat("c1", "t")),
			// One bad change spoils the good ones with it.
			{ ...good, changes: [chat("c1", "ok"), { type: "chat.delete" }] },
		];
		for (const input of bad) expect(sink.apply(input as FamilyBatch), JSON.stringify(input)?.slice(0, 200)).toMatchObject({ status: "rejected", reason: "invalid" });
		expect(storage.db.prepare("SELECT (SELECT count(*) FROM sink_doc) + (SELECT count(*) FROM sink_owner) + (SELECT count(*) FROM sink_family) AS rows").get()).toEqual({ rows: 0 });
		expect(sink.apply(batch(1, [message("c1", "1", "é".repeat(MAX_TEXT_BYTES / 2))]))).toEqual({ status: "applied", delivery: "ack", seq: 1 });
	});
});

describe("whose index it is", () => {
	const dir = mkdtempSync(join(tmpdir(), "pim-sink-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it("stays one owner's, across restarts", async () => {
		const path = join(dir, "index.sqlite");
		const first = new SearchSink(sqlite(path));
		expect(first.apply(batch(1, [chat("c1", "quokka")]))).toEqual({ status: "applied", delivery: "ack", seq: 1 });
		const storage = sqlite(path);
		const reopened = new SearchSink(storage);
		const approveAll: SearchGuard = async (candidates) => candidates;
		expect(reopened.apply(batch(2, [chat("c1", "stolen")], F1, "o_bo"))).toMatchObject({ status: "rejected", reason: "owner_mismatch" });
		expect(await reopened.search("o_bo", { query: "quokka" }, approveAll)).toMatchObject({ status: "rejected", reason: "owner_mismatch" });
		expect(reopened.beginRebuild("o_bo", F1, 0)).toMatchObject({ status: "rejected", reason: "owner_mismatch" });
		expect(await found(reopened, "quokka", approveAll)).toEqual(["c1"]);
		// A host that names another owner than the stored one gets nothing either way.
		const misaddressed = new SearchSink(storage, { ownerId: "o_bo" });
		expect(misaddressed.apply(batch(2, [], F1, "o_bo"))).toMatchObject({ reason: "owner_mismatch" });
		expect(misaddressed.apply(batch(2, []))).toMatchObject({ reason: "owner_mismatch" });
	});

	it("is the host's owner from the start when the host names one", () => {
		const sink = new SearchSink(sqlite(), { ownerId: ANA });
		expect(sink.apply(batch(1, [], F1, "o_bo"))).toMatchObject({ reason: "owner_mismatch" });
		expect(sink.apply(batch(1, []))).toEqual({ status: "applied", delivery: "ack", seq: 1 });
	});
});

describe("rebuilding", () => {
	const open = (sink: SearchSink, snapshotSeq: number, familyId = F1) => {
		const started = sink.beginRebuild(ANA, familyId, snapshotSeq);
		if (started.status !== "ok") throw new Error(started.detail);
		return started.rebuildId;
	};

	it("serves the old rows until it commits, with batches arriving throughout", async () => {
		const { sink, truth, send } = world();
		const log: FamilyBatch[] = [];
		/** Records the changes as F1's next exported batch, for the replay. */
		const emit = (changes: Change[]) => {
			log.push(batch(log.length + 1, changes));
			return changes;
		};
		send(emit([chat("c1", "Zoo"), message("c1", "1", "okapi one")]));
		send([chat("c2", "Elsewhere okapi")], F2);
		send(emit([message("c1", "2", "okapi two")]));
		const snapshot = [chat("c1", "Zoo"), message("c1", "1", "okapi one"), message("c1", "2", "okapi two")];
		const rebuildId = open(sink, 2);
		expect(sink.stageSnapshot(ANA, F1, rebuildId, snapshot.slice(0, 2))).toEqual({ status: "ok" });
		expect(sink.commitRebuild(ANA, F1, rebuildId)).toMatchObject({ status: "rejected", reason: "rebuild_not_sealed" });
		// Arrives while the snapshot is still being staged: the live rows take it.
		send(emit([message("c1", "1", "okapi one, edited")]));
		expect(sink.stageSnapshot(ANA, F1, rebuildId, snapshot.slice(2))).toEqual({ status: "ok" });
		expect(sink.sealRebuild(ANA, F1, rebuildId)).toEqual({ status: "ok", replayFrom: 3, through: 3 });
		expect(sink.stageSnapshot(ANA, F1, rebuildId, snapshot)).toMatchObject({ status: "rejected" });
		// Arrives before the tail has been replayed: live only, and the commit says it is behind.
		send(emit([dropMessage("c1", "2"), message("c1", "3", "okapi three")]));
		const before = await found(sink, "okapi", truth.guard);
		expect(before.sort()).toEqual(["c1/1", "c1/3", "c2"]);
		expect(sink.commitRebuild(ANA, F1, rebuildId)).toEqual({ status: "behind", replayFrom: 3, through: 4 });
		expect(sink.apply(log[3]!)).toEqual({ status: "duplicate", delivery: "ack", seq: 4 });
		// Replayed into the rebuild, and done with: the live rows hold it already.
		expect(sink.apply(log[2]!)).toEqual({ status: "duplicate", delivery: "ack", seq: 4 });
		expect(sink.apply(batch(6, []))).toEqual({ status: "gap", delivery: "retry", seq: 4, replayFrom: 4 });
		expect(sink.apply(log[3]!)).toEqual({ status: "duplicate", delivery: "ack", seq: 4 });
		// Once caught up, both take the next batch.
		send(emit([message("c1", "4", "okapi four")]));
		expect(sink.commitRebuild(ANA, F1, rebuildId)).toEqual({ status: "committed", seq: 5 });
		expect((await found(sink, "okapi", truth.guard)).sort()).toEqual(["c1/1", "c1/3", "c1/4", "c2"]);
		expect(await found(sink, "edited", truth.guard)).toEqual(["c1/1"]);
		expect(sink.commitRebuild(ANA, F1, rebuildId)).toMatchObject({ status: "rejected", reason: "unknown_rebuild" });
		send(emit([message("c1", "5", "okapi five")]));
		expect(await found(sink, "five", truth.guard)).toEqual(["c1/5"]);
	});

	it("repairs an index that fell behind, or holds what the source does not", async () => {
		const { sink, storage } = world();
		sink.apply(batch(1, [chat("c1", "Stale"), message("c1", "1", "numbat"), message("c1", "2", "phantom numbat")]));
		const rebuildId = open(sink, 9);
		sink.stageSnapshot(ANA, F1, rebuildId, [chat("c1", "Fresh"), message("c1", "1", "numbat")]);
		sink.sealRebuild(ANA, F1, rebuildId);
		expect(sink.apply(batch(10, [message("c1", "3", "tail numbat")]))).toEqual({ status: "staged", delivery: "retry", seq: 1 });
		expect(sink.commitRebuild(ANA, F1, rebuildId)).toEqual({ status: "committed", seq: 10 });
		expect(sink.apply(batch(11, []))).toEqual({ status: "applied", delivery: "ack", seq: 11 });
		expect((await found(sink, "numbat", async (candidates) => candidates)).sort()).toEqual(["c1/1", "c1/3"]);
		drain(sink);
		expect(storedText(storage)).not.toMatch(/phantom|Stale/);
	});

	it("starts over when begun again", async () => {
		const { sink, storage } = world();
		const first = open(sink, 0);
		sink.stageSnapshot(ANA, F1, first, [chat("c1", "abandoned")]);
		const second = open(sink, 0);
		expect(sink.stageSnapshot(ANA, F1, first, [])).toMatchObject({ reason: "unknown_rebuild" });
		expect(sink.stageSnapshot(ANA, F1, second, [{ type: "chat.upsert" } as never])).toMatchObject({ reason: "invalid" });
		drain(sink);
		expect(storedText(storage)).toBe("");
		for (const seq of [-1, 1.5, Number.NaN]) expect(sink.beginRebuild(ANA, F1, seq)).toMatchObject({ reason: "invalid" });
	});

	it("comes to the same index from any snapshot and its tail", async () => {
		// A seeded history over few ids, so edits, deletes and late upserts of deleted ids collide often.
		let state = 7;
		const roll = (n: number) => (state = (state * 48271) % 2147483647) % n;
		let clock = 0;
		const history = Array.from({ length: 40 }, (_, i) =>
			batch(i + 1, Array.from({ length: 1 + roll(4) }, (): Change => {
				const chatId = `c${roll(6)}`;
				const messageId = String(roll(5));
				const kind = roll(20);
				if (kind === 0) return dropChat(chatId);
				if (kind < 4) return dropMessage(chatId, messageId);
				if (kind < 8) return chat(chatId, `emu v${roll(9)}`, { updatedAt: ++clock, archived: roll(2) === 1 });
				return message(chatId, messageId, `emu says ${roll(1000)}`, ++clock);
			})),
		);

		const direct = world();
		for (const b of history) direct.send(b.changes as Change[]);
		const expected = await hitsOf(direct.sink, "emu", direct.truth.guard);
		// The model's own count of what should be there.
		const visible = [...direct.truth.messages.values()].filter((m) => direct.truth.chats.has(m.chatId)).length + direct.truth.chats.size;
		expect(visible).toBeGreaterThan(5);
		expect(expected).toHaveLength(visible);

		for (let at = 0; at <= history.length; at += 1) {
			const truth = source();
			for (const b of history.slice(0, at)) truth.apply(b.changes);
			const { sink } = world();
			// The index being rebuilt has got anywhere from nowhere to all of it, ahead of the snapshot or behind.
			const had = roll(history.length + 1);
			for (const b of history.slice(0, had)) sink.apply(b);
			const rebuildId = open(sink, at);
			expect(sink.stageSnapshot(ANA, F1, rebuildId, truth.snapshot())).toEqual({ status: "ok" });
			sink.sealRebuild(ANA, F1, rebuildId);
			for (const b of history.slice(at)) expect(sink.apply(b).status).not.toBe("gap");
			expect(sink.commitRebuild(ANA, F1, rebuildId)).toEqual({ status: "committed", seq: history.length });
			expect(await hitsOf(sink, "emu", direct.truth.guard), `snapshot at ${at}`).toEqual(expected);
			drain(sink);
			expect(await hitsOf(sink, "emu", direct.truth.guard), `snapshot at ${at}, reclaimed`).toEqual(expected);
		}
	});
});

describe("delivery of what only a rebuild holds", () => {
	const six = batch(6, [message("c1", "6", "sixth puffin")]);
	const filler = (seq: number) => batch(seq, [message("c1", String(seq), `puffin ${seq}`)]);
	const base: Change[] = [chat("c1", "Cliffs")];
	const approveAll: SearchGuard = async (candidates) => candidates;

	/** Live at 1, a sealed rebuild at 5, and seq 6 in the rebuild only. */
	function staged(storage = sqlite()) {
		const sink = new SearchSink(storage, { ownerId: ANA });
		expect(sink.apply(batch(1, base))).toEqual({ status: "applied", delivery: "ack", seq: 1 });
		const rebuildId = begin(sink, 5, base);
		expect(sink.apply(six)).toEqual({ status: "staged", delivery: "retry", seq: 1 });
		return { sink, storage, rebuildId };
	}

	it("is never acknowledged, however often it is redelivered", async () => {
		const { sink } = staged();
		for (let i = 0; i < 3; i++) expect(sink.apply(six)).toEqual({ status: "staged", delivery: "retry", seq: 1 });
		// Covered by the snapshot, never delivered before: nothing the live rows hold, so not done with either.
		expect(sink.apply(filler(4))).toEqual({ status: "staged", delivery: "retry", seq: 1 });
		expect(sink.apply(batch(8, []))).toEqual({ status: "gap", delivery: "retry", seq: 1, replayFrom: 2 });
		expect(sink.apply(batch(6, [message("c1", "6", "other")]))).toMatchObject({ status: "rejected", reason: "batch_conflict", delivery: "set_aside" });
		expect(await found(sink, "sixth", approveAll)).toEqual([]);
	});

	it("survives the rebuild being replaced, because the transport still has it", async () => {
		const { sink } = staged();
		const started = sink.beginRebuild(ANA, F1, 5);
		if (started.status !== "ok") throw new Error(started.detail);
		// The replacement does not hold seq 6, and says nothing that would let the transport drop it.
		expect(sink.apply(six)).toEqual({ status: "gap", delivery: "retry", seq: 1, replayFrom: 2 });
		expect(sink.stageSnapshot(ANA, F1, started.rebuildId, base)).toEqual({ status: "ok" });
		sink.sealRebuild(ANA, F1, started.rebuildId);
		expect(sink.commitRebuild(ANA, F1, started.rebuildId)).toEqual({ status: "committed", seq: 5 });
		expect(await found(sink, "sixth", approveAll)).toEqual([]);
		expect(sink.apply(six)).toEqual({ status: "applied", delivery: "ack", seq: 6 });
		expect(await found(sink, "sixth", approveAll)).toEqual(["c1/6"]);
	});

	it("is acknowledged once a commit covers it, across crashes before and after", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pim-sink-"));
		try {
			const path = join(dir, "index.sqlite");
			const { rebuildId, storage } = staged(sqlite(path));
			storage.db.close();
			// The process died after staging: the message is still the transport's.
			const second = sqlite(path);
			const reopened = new SearchSink(second, { ownerId: ANA });
			expect(reopened.apply(six)).toEqual({ status: "staged", delivery: "retry", seq: 1 });
			// It dies part way through the commit, which leaves the old rows live and the rebuild as it was.
			second.failOn = /^INSERT OR REPLACE INTO sink_family/;
			expect(() => reopened.commitRebuild(ANA, F1, rebuildId)).toThrow("disk I/O error");
			second.failOn = undefined;
			expect(reopened.apply(six)).toEqual({ status: "staged", delivery: "retry", seq: 1 });
			expect(reopened.commitRebuild(ANA, F1, rebuildId)).toEqual({ status: "committed", seq: 6 });
			second.db.close();
			// And after the commit but before the acknowledgement.
			const third = new SearchSink(sqlite(path), { ownerId: ANA });
			expect(third.apply(six)).toEqual({ status: "duplicate", delivery: "ack", seq: 6 });
			expect(await found(third, "sixth", approveAll)).toEqual(["c1/6"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("is acknowledged once the live rows catch up without any commit", () => {
		const { sink } = staged();
		for (const seq of [2, 3, 4, 5]) expect(sink.apply(filler(seq))).toMatchObject({ status: "applied", delivery: "ack" });
		expect(sink.apply(six)).toEqual({ status: "applied", delivery: "ack", seq: 6 });
	});

	it("loses nothing acknowledged, whatever order deliveries, rebuilds, commits and crashes come in", async () => {
		const log = Array.from({ length: 12 }, (_, i) => batch(i + 1, [chat("c1", "Log"), message("c1", String(i + 1), `tern ${i + 1}`)]));
		const all = log.map((_, i) => `c1/${i + 1}`).concat("c1").sort();
		let state = 11;
		const roll = (n: number) => (state = (state * 48271) % 2147483647) % n;
		const seen = { staged: 0, replaced: 0, committed: 0 };
		for (let run = 0; run < 60; run++) {
			const storage = sqlite();
			let sink = new SearchSink(storage, { ownerId: ANA });
			const queue = new Set(log);
			let rebuild: { id: string; next: number } | undefined;
			const deliver = (b: FamilyBatch) => {
				const result = sink.apply(b);
				if (result.status === "staged") seen.staged++;
				if (result.delivery === "ack") queue.delete(b);
				expect(result.delivery).not.toBe("set_aside");
			};
			for (let step = 0; step < 60; step++) {
				const waiting = [...queue];
				const move = roll(10);
				if (move < 4 && waiting.length > 0) deliver(waiting[roll(Math.min(waiting.length, 4))]!);
				else if (move === 4) {
					const at = roll(log.length);
					if (rebuild) seen.replaced++;
					const id = begin(sink, at, [chat("c1", "Log"), ...log.slice(0, at).map((b) => b.changes[1]!)]);
					rebuild = { id, next: at };
				} else if (move < 7 && rebuild && rebuild.next < log.length) {
					// The orchestrator replays the tail from the producer's log; its answers acknowledge nothing.
					sink.apply(log[rebuild.next]!);
					rebuild.next++;
				} else if (move === 7 && rebuild) {
					if (sink.commitRebuild(ANA, F1, rebuild.id).status === "committed") {
						seen.committed++;
						rebuild = undefined;
					}
				} else if (move === 8) sink = new SearchSink(storage, { ownerId: ANA });
				else sink.reclaim();
			}
			// The rebuild is abandoned: what the transport still holds must be enough.
			for (let pass = 0; queue.size > 0; pass++) {
				expect(pass, `run ${run} is stuck with ${[...queue].map((b) => b.seq)}`).toBeLessThan(log.length);
				for (const b of [...queue]) deliver(b);
			}
			expect((await found(sink, "tern", approveAll)).concat(await found(sink, "log", approveAll)).sort(), `run ${run}`).toEqual(all);
			drain(sink);
			checkIntegrity(storage);
		}
		// The runs reached what they are here to test.
		expect(Math.min(seen.staged, seen.replaced, seen.committed)).toBeGreaterThan(10);
	});
});

describe("reclaiming obsolete generations", () => {
	const approveAll: SearchGuard = async (candidates) => candidates;
	const rows = (chats: number, perChat: number, word: string, familyChat = "c"): Change[] =>
		Array.from({ length: chats }, (_, c) => [chat(`${familyChat}${c}`, `${word} chat`), ...Array.from({ length: perChat }, (_, m) => message(`${familyChat}${c}`, String(m), `${word} ${m}`, m))]).flat();
	const pages = (changes: Change[]) => Array.from({ length: Math.ceil(changes.length / MAX_CHANGES) }, (_, i) => changes.slice(i * MAX_CHANGES, (i + 1) * MAX_CHANGES));
	const load = (sink: SearchSink, changes: Change[], familyId = F1, from = 1) => {
		for (const [i, page] of pages(changes).entries()) expect(sink.apply(batch(from + i, page, familyId)).status).toBe("applied");
	};

	it("switches generations without deleting, then reclaims a large family in bounded chunks that interruptions do not undo", async () => {
		const storage = sqlite();
		let sink = new SearchSink(storage, { ownerId: ANA });
		load(sink, rows(20, 1000, "before"));
		load(sink, rows(1, 10, "bystander", "other"), F2);
		const started = sink.beginRebuild(ANA, F1, 100);
		if (started.status !== "ok") throw new Error(started.detail);
		for (const page of pages(rows(20, 1000, "after"))) sink.stageSnapshot(ANA, F1, started.rebuildId, page);
		sink.sealRebuild(ANA, F1, started.rebuildId);
		const held = count(storage, "sink_doc");
		expect(held).toBe(2 * 20 * 1001 + 11);

		expect(sink.commitRebuild(ANA, F1, started.rebuildId)).toEqual({ status: "committed", seq: 100 });
		expect(count(storage, "sink_doc")).toBe(held);
		expect(sink.reclaimPending()).toBe(true);
		// Remnants are never found, even by a guard that would pass them.
		expect(await found(sink, "before", approveAll)).toEqual([]);

		let chunks = 0;
		let interrupted = 0;
		while (sink.reclaimPending()) {
			const rowsBefore = count(storage, "sink_doc");
			if (chunks % 7 === 3) {
				// Cut short part way through: the chunk is undone whole.
				storage.failOn = /^DELETE FROM sink_doc/;
				storage.failSkip = RECLAIM_ROWS / 2;
				// While more obsolete rows are left than the failure skips.
				if (rowsBefore > 20_100) {
					interrupted++;
					expect(() => sink.reclaim()).toThrow("disk I/O error");
					expect(count(storage, "sink_doc")).toBe(rowsBefore);
					expect(count(storage, "sink_fts")).toBe(rowsBefore);
				}
				storage.failOn = undefined;
				storage.failSkip = 0;
				sink = new SearchSink(storage, { ownerId: ANA });
			}
			sink.reclaim();
			expect(rowsBefore - count(storage, "sink_doc")).toBeLessThanOrEqual(RECLAIM_ROWS);
			// Live writes and searches go on between chunks.
			if (chunks === 10) {
				expect(sink.apply(batch(101, [message("c3", "new", "during reclaim")]))).toMatchObject({ status: "applied" });
				expect(await found(sink, "during", approveAll)).toEqual(["c3/new"]);
				expect(await found(sink, "bystander", approveAll, 50)).toHaveLength(11);
			}
			if (++chunks > (2 * 20_020) / RECLAIM_ROWS) throw new Error("reclaim does not finish");
		}
		expect(chunks).toBeGreaterThanOrEqual(Math.ceil(20_020 / RECLAIM_ROWS));
		expect(interrupted).toBeGreaterThan(10);
		expect(count(storage, "sink_doc")).toBe(20_020 + 11 + 1);
		expect(count(storage, "sink_fts")).toBe(20_020 + 11 + 1);
		expect(count(storage, "sink_claim")).toBe(21);
		expect(storedText(storage)).not.toMatch(/before/);
		expect(await found(sink, "after 7", approveAll)).toHaveLength(20);
		expect(sink.reclaim()).toEqual({ pending: false });
	});

	it("hides a large chat at once, and removes its text in bounded steps that interruptions do not undo", async () => {
		const storage = sqlite();
		let sink = new SearchSink(storage, { ownerId: ANA });
		load(sink, [chat("big", "Doomed"), ...Array.from({ length: 5000 }, (_, m) => message("big", String(m), `zzdoomed ${m}`)), chat("other", "Kept"), message("other", "1", "kept zzsafe")]);
		const last = pages(Array(5004)).length;
		expect(sink.apply(batch(last + 1, [dropChat("big")]))).toMatchObject({ status: "applied" });
		// One tombstone was written; the rows wait, and nothing finds them, whatever a guard would pass.
		expect(count(storage, "sink_doc")).toBe(5003);
		for (const word of ["zzdoomed", "Doomed", "4999"]) expect(await found(sink, word, approveAll)).toEqual([]);
		// Not even as candidates: the guard is not asked about a deleted chat.
		const asked: unknown[] = [];
		await found(sink, "zzdoomed", async (candidates) => (asked.push(...candidates), candidates));
		expect(asked).toEqual([]);

		let chunks = 0;
		while (sink.reclaimPending()) {
			const before = count(storage, "sink_doc");
			if (chunks % 10 === 3 && before > 100) {
				storage.failOn = /^DELETE FROM sink_doc/;
				storage.failSkip = RECLAIM_ROWS / 2;
				expect(() => sink.reclaim()).toThrow("disk I/O error");
				storage.failOn = undefined;
				storage.failSkip = 0;
				expect(count(storage, "sink_doc")).toBe(before);
				sink = new SearchSink(storage, { ownerId: ANA });
			}
			sink.reclaim();
			expect(before - count(storage, "sink_doc")).toBeLessThanOrEqual(RECLAIM_ROWS);
			if (chunks === 20) {
				expect(await found(sink, "zzdoomed", approveAll)).toEqual([]);
				expect(sink.apply(batch(last + 2, [message("other", "2", "during zzsafe"), message("big", "new", "zzdoomed again")]))).toMatchObject({ status: "applied" });
				expect(await found(sink, "during", approveAll)).toEqual(["other/2"]);
			}
			if (++chunks > 500) throw new Error("reclaim does not finish");
		}
		// The deleted chat's tombstone, and the other chat.
		expect(count(storage, "sink_doc")).toBe(4);
		expect(count(storage, "sink_fts")).toBe(3);
		expect(inPages(storage, "zzdoomed")).toBe(false);
		expect(inPages(storage, "zzsafe")).toBe(true);
		checkIntegrity(storage);
		// The chat stays its family's.
		expect(sink.apply(batch(1, [chat("big", "taken")], F2))).toMatchObject({ reason: "chat_family_conflict" });
	});

	it("applies a delete to the rebuild under way too, which may never commit", async () => {
		const storage = sqlite();
		const sink = new SearchSink(storage, { ownerId: ANA });
		const before: Change[] = [chat("c1", "Kept"), message("c1", "1", "zzmessage"), chat("c2", "Gone"), message("c2", "1", "zzchat")];
		load(sink, before);
		const started = sink.beginRebuild(ANA, F1, 1);
		if (started.status !== "ok") throw new Error(started.detail);
		expect(sink.stageSnapshot(ANA, F1, started.rebuildId, before.slice(0, 2))).toEqual({ status: "ok" });
		expect(sink.apply(batch(2, [dropMessage("c1", "1"), dropChat("c2"), message("c1", "2", "kept")]))).toMatchObject({ status: "applied" });
		// An older snapshot page that arrives afterwards cannot bring them back.
		expect(sink.stageSnapshot(ANA, F1, started.rebuildId, before)).toEqual({ status: "ok" });
		drain(sink);
		for (const word of ["zzmessage", "zzchat"]) expect(inPages(storage, word), word).toBe(false);
		sink.sealRebuild(ANA, F1, started.rebuildId);
		// The other changes of the batch still come by the tail.
		expect(sink.commitRebuild(ANA, F1, started.rebuildId)).toEqual({ status: "behind", replayFrom: 2, through: 2 });
		expect(sink.apply(batch(2, [dropMessage("c1", "1"), dropChat("c2"), message("c1", "2", "kept")]))).toMatchObject({ delivery: "ack" });
		expect(sink.commitRebuild(ANA, F1, started.rebuildId)).toEqual({ status: "committed", seq: 2 });
		drain(sink);
		expect((await found(sink, "kept", approveAll)).sort()).toEqual(["c1", "c1/2"]);
		for (const word of ["zzmessage", "zzchat"]) expect(inPages(storage, word), word).toBe(false);
		checkIntegrity(storage);
	});

	it("bounds a chunk by its text as well as its rows", () => {
		const storage = sqlite();
		const sink = new SearchSink(storage, { ownerId: ANA });
		const big = "x ".repeat(MAX_TEXT_BYTES / 2);
		load(sink, [chat("c1", "Big"), ...Array.from({ length: 7 }, (_, i) => message("c1", String(i), big))]);
		sink.commitRebuild(ANA, F1, begin(sink, 1));
		const held = () => (storage.db.prepare("SELECT total(bytes) AS n FROM sink_doc").get() as { n: number }).n;
		for (let chunks = 0; sink.reclaimPending(); chunks++) {
			expect(chunks).toBeLessThan(20);
			const before = held();
			sink.reclaim();
			expect(before - held()).toBeLessThanOrEqual(RECLAIM_TEXT_BYTES + MAX_TEXT_BYTES);
		}
		expect(count(storage, "sink_doc")).toBe(0);
	});

	it("never gives a new rebuild the number of rows still waiting to be deleted", async () => {
		const storage = sqlite();
		const sink = new SearchSink(storage, { ownerId: ANA });
		load(sink, [chat("c1", "kite one")]);
		// Replaced twice, then committed, with nothing reclaimed yet.
		begin(sink, 1, [chat("c1", "kite two")]);
		begin(sink, 1, [chat("c1", "kite three")]);
		sink.commitRebuild(ANA, F1, begin(sink, 1, [chat("c1", "kite four")]));
		// A rebuild abandoned for another family's write, too.
		begin(sink, 1, [chat("c1", "kite five"), chat("shared", "kite shared")]);
		load(sink, [chat("shared", "kite mine")], F2);
		const last = begin(sink, 1, [chat("c1", "kite six")]);
		drain(sink);
		expect(sink.commitRebuild(ANA, F1, last)).toEqual({ status: "committed", seq: 1 });
		drain(sink);
		expect(await found(sink, "kite", approveAll)).toEqual(expect.arrayContaining(["c1", "shared"]));
		expect(storedText(storage).split("\n").sort()).toEqual(["kite mine", "kite six"]);
	});

	it("lets no rebuild or remnant of one family turn another's live write away", async () => {
		const storage = sqlite();
		const sink = new SearchSink(storage, { ownerId: ANA });
		load(sink, [chat("moved", "lark old")], F2);
		// F2's rebuild finds the chat is not its own after all; the old rows wait to be reclaimed.
		sink.commitRebuild(ANA, F2, begin(sink, 1, [], F2));
		load(sink, [chat("moved", "lark new")]);
		// A rebuild of F2 that may never commit claims a chat that F1 then writes.
		const abandoned = begin(sink, 1, [chat("claimed", "lark wrong")], F2);
		// Another rebuild is refused it, and a chat the other holds live.
		for (const changes of [[chat("claimed", "no")], [chat("moved", "no")]]) {
			const other = sink.beginRebuild(ANA, F1, 1);
			if (other.status !== "ok") throw new Error(other.detail);
			expect(sink.stageSnapshot(ANA, F1, other.rebuildId, changes)).toMatchObject(changes[0]!.chatId === "claimed" ? { reason: "chat_family_conflict" } : { status: "ok" });
		}
		expect(sink.apply(batch(2, [chat("claimed", "lark right")]))).toEqual({ status: "applied", delivery: "ack", seq: 2 });
		expect(sink.commitRebuild(ANA, F2, abandoned)).toMatchObject({ reason: "unknown_rebuild" });
		expect((await found(sink, "lark", approveAll)).sort()).toEqual(["claimed", "moved"]);
		// The families stay apart: F2's live write to F1's chat is still refused.
		expect(sink.apply(batch(2, [chat("claimed", "no")], F2))).toMatchObject({ reason: "chat_family_conflict", delivery: "set_aside" });
		drain(sink);
		expect((await found(sink, "lark", approveAll)).sort()).toEqual(["claimed", "moved"]);
		expect(storedText(storage)).not.toMatch(/old|wrong/);
	});
});
