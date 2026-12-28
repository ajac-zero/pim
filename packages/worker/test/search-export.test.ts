/**
 * The search export end to end on Node: pi's real Harness writing through `SqlitePiStorage`, the exporter in the same
 * database, the real queue consumer, and the real `SearchSink` on its own SQLite file. Only the queue (which can lose,
 * reorder, repeat and refuse), the reachability of the index and the clock are simulated.
 * `search-export-workerd.test.ts` runs the same parts in workerd.
 */
import type { FamilyBatch } from "@pim/live/sink/contract";
import { SearchSink, type SinkStorage } from "@pim/live/sink/search-sink";
import { afterAll, describe, expect, it, vi } from "vitest";
import { memoryIds, type NodeSqlite, nodeSqlite, sqliteDir } from "../../runtime/test/support/sqlite.ts";
import type { UserIndexStub } from "../src/do/user-index.ts";
import { type ExportLimits, FamilySearchExporter } from "../src/sink/exporter.ts";
import { armAlarm } from "../src/sink/alarm.ts";
import { searchGuard } from "../src/sink/guard.ts";
import type { ChatSource } from "../src/sink/mapping.ts";
import { consumeSearchQueue, type SearchQueueMessage } from "../src/sink/transport.ts";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall, openFamily } from "./support/search-family.ts";

const OWNER = "o_ana";
const FAMILY = "0f0f0f0f-0000-4000-8000-000000000001";
const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const FORK = "cccccccc-0000-4000-8000-000000000003";

const files = sqliteDir();
const opened: (() => Promise<void> | void)[] = [];
afterAll(async () => {
	for (const close of opened) await close();
	files.remove();
});

async function world(limits: Partial<ExportLimits> = {}) {
	const clock = { now: Date.now() };
	const familyDb = nodeSqlite(files.path());
	const options = { ownerId: OWNER, familyId: FAMILY, ids: memoryIds(), limits: { ackTimeoutMs: 1_000, ...limits }, now: () => clock.now };
	const family = await openFamily(familyDb, options);

	let indexDb: NodeSqlite;
	let sink: SearchSink;
	const wipeIndex = () => {
		indexDb = nodeSqlite(files.path());
		sink = new SearchSink(indexDb as unknown as SinkStorage, { ownerId: OWNER });
	};
	wipeIndex();

	/** `down` refuses every call; `loseAnswers` applies and then fails, as a consumer killed before it reports. */
	const faults = { down: false, loseAnswers: 0, queueDown: false };
	const reach = () => {
		if (faults.down) throw new Error("index unreachable");
	};
	const stub: UserIndexStub = {
		apply: async (batch) => {
			reach();
			const result = sink.apply(batch);
			if (faults.loseAnswers > 0) {
				faults.loseAnswers--;
				throw new Error("killed after applying");
			}
			return result;
		},
		search: async (...args) => sink.search(...args),
		beginRebuild: async (...args) => (reach(), sink.beginRebuild(...args)),
		stageSnapshot: async (...args) => (reach(), sink.stageSnapshot(...args)),
		sealRebuild: async (...args) => (reach(), sink.sealRebuild(...args)),
		commitRebuild: async (...args) => (reach(), sink.commitRebuild(...args)),
	};
	const namespace = { getByName: () => stub };

	const queue: SearchQueueMessage[] = [];
	/** Everything ever published, and every batch resolved for the index. */
	const published: string[] = [];
	const transport = {
		index: stub,
		send: async (message: SearchQueueMessage) => {
			if (faults.queueDown) throw new Error("queue unreachable");
			const body = JSON.stringify(message);
			published.push(body);
			queue.push(JSON.parse(body));
		},
	};
	const deliver = async (messages: readonly unknown[] = queue.splice(0)) => {
		const retried: unknown[] = [];
		let acked = 0;
		await consumeSearchQueue(
			{ messages: messages.map((body) => ({ body, ack: () => void acked++, retry: () => void retried.push(body) })) },
			{ index: namespace, family: () => family.exporter },
		);
		return { acked, retried: retried.length };
	};
	const tick = () => family.exporter.tick(transport);
	/** Ticks and delivers until nothing is due at the current time. */
	const run = async () => {
		for (let round = 0; round < 500; round++) {
			const next = await tick();
			if (queue.length === 0 && (next === null || next > clock.now)) return;
			await deliver();
		}
		throw new Error("the export did not settle");
	};
	/** As `run`, moving the clock on to whatever is due next, until nothing is. */
	const settle = async () => {
		for (let round = 0; round < 100; round++) {
			await run();
			const next = family.exporter.nextDeadline();
			if (next === null) return;
			clock.now = Math.max(clock.now, next);
		}
		throw new Error(`the export did not finish: ${JSON.stringify(family.exporter.health())}`);
	};

	const app = new Map<string, ChatSource & { deleted: boolean }>();
	let version = 0;
	/** The application changes a chat and tells the exporter, as an authenticated request does. */
	const change = (chatId: string, patch: Partial<ChatSource & { deleted: boolean }>) => {
		const next = { agentId: null, title: "Untitled", archived: false, deleted: false, ...app.get(chatId), ...patch };
		app.set(chatId, next);
		return family.exporter.acceptChatMetadata({ ...next, ownerId: OWNER, chatId, version: ++version, updatedAt: clock.now });
	};
	const chat = async (chatId: string, title: string) => {
		await family.newChat(chatId);
		change(chatId, { title });
	};
	const guard = searchGuard({
		chats: async (ids) => ids.flatMap((chatId) => (app.get(chatId)?.deleted === false ? [{ chatId, ...app.get(chatId)! }] : [])),
		messages: async (refs) => family.exporter.visibleMessages(refs),
	});
	const search = async (query: string) => {
		const found = await sink.search(OWNER, { query, limit: 50 }, guard);
		if (found.status !== "ok") throw new Error(found.detail);
		return found.hits;
	};
	const chatsWith = async (query: string) => (await search(query)).map((hit) => hit.chatId).sort();

	opened.push(async () => {
		await family.close();
		familyDb.close();
	});
	return {
		get exporter() {
			return family.exporter;
		},
		clock, family, familyDb, faults, queue, published, transport, deliver, tick, run, settle, app, change, chat, search, chatsWith, stub, wipeIndex, sink: () => sink, indexDb: () => indexDb,
	};
}

const logged = (w: { familyDb: NodeSqlite }) => (w.familyDb.sql.exec("SELECT count(*) AS n FROM pim_search_log").toArray()[0] as { n: number }).n;

describe("search export", () => {
	it("indexes what a person and their agent said, and nothing else pi committed", async () => {
		const w = await world();
		await w.chat(A, "Tide tables");
		const secret = "sk-proj-abcdefghijklmnopqrstuvwx";
		await w.family.say(
			A,
			`When is high water at Plover Quay? My key is ${secret}`,
			fauxAssistantMessage([fauxThinking("thought-dunlin"), fauxText("progressnote-sanderling"), fauxToolCall("lookup", { q: "toolarg-knot" })], { stopReason: "toolUse" }),
			"High water is at noon, says the curlew table.",
		);
		await w.family.say(A, "[Scheduled task 7] notice-godwit", "Checked, turnstone.");
		await w.family.say(A, "[Via app: Birds]\nLog a redshank", "Logged.");
		await w.run();

		expect(await w.search("curlew")).toMatchObject([{ chatId: A, role: "assistant", agentId: "_default", title: "Tide tables", archived: false }]);
		const asked = await w.search("plover");
		expect(asked).toMatchObject([{ chatId: A, role: "user" }]);
		expect(asked[0]!.snippet).toContain("[REDACTED]");
		expect((await w.search("redshank"))[0]!.snippet).toBe("Log a redshank");
		expect(await w.search("turnstone")).toHaveLength(1);
		expect(await w.search("tide")).toMatchObject([{ chatId: A, title: "Tide tables" }]);
		for (const word of ["thought-dunlin", "progressnote-sanderling", "toolarg-knot", "tooloutput-capercaillie", "notice-godwit", secret]) {
			expect(await w.search(word), word).toEqual([]);
			expect(w.published.join("\n"), word).not.toContain(word);
		}
		// Most commits export nothing, so the source cursor runs ahead of the batch sequence.
		const health = w.exporter.health();
		expect(health).toMatchObject({ status: "ok", sourceLag: 0, ackedSeq: health.lastSeq, logBytes: 0 });
		expect(health.sourceCursor).toBeGreaterThan(health.lastSeq);
		expect(w.exporter.nextDeadline()).toBeNull();
	});

	it("orders the application's changes by version, hides what is stale, and never brings back a deleted chat", async () => {
		const w = await world();
		// Said of the chat before the source has shown it, so nothing is told yet.
		await w.chat(A, "Heron watch");
		expect(w.exporter.health().lastSeq).toBe(0);
		await w.family.say(A, "a bittern in the reeds", "noted");
		await w.run();
		expect(await w.chatsWith("heron")).toEqual([A]);

		// Renamed in the application, not yet told: the guard hides the old title and the chat's messages.
		w.app.set(A, { ...w.app.get(A)!, title: "Egret watch" });
		expect(await w.search("heron")).toEqual([]);
		expect(await w.search("bittern")).toEqual([]);
		expect(w.change(A, {})).toEqual({ status: "applied" });
		await w.run();
		expect(await w.chatsWith("egret")).toEqual([A]);
		expect(await w.chatsWith("bittern")).toEqual([A]);

		const late = { ownerId: OWNER, chatId: A, version: 1, agentId: null, title: "Heron watch", archived: false, deleted: false, updatedAt: 1 };
		expect(w.exporter.acceptChatMetadata(late)).toEqual({ status: "stale" });
		const seq = w.exporter.health().lastSeq;
		expect(w.change(A, {})).toEqual({ status: "unchanged" });
		expect(w.exporter.health().lastSeq).toBe(seq);
		w.change(A, { archived: true, agentId: "a_wren" });
		await w.run();
		expect((await w.search("egret"))[0]).toMatchObject({ archived: true, agentId: "a_wren" });
		expect(() => w.exporter.acceptChatMetadata({ ...late, ownerId: "o_bob", version: 99 })).toThrow("another owner");

		// A delete counts even with a version older than the last seen, and nothing after it does.
		expect(w.exporter.acceptChatMetadata({ ...late, version: 1, deleted: true })).toEqual({ status: "applied" });
		expect(w.exporter.acceptChatMetadata({ ...late, version: 1_000, title: "Back again" })).toEqual({ status: "deleted" });
		const sentBefore = w.published.length;
		await w.family.say(A, "a late avocet", "noted");
		await w.run();
		// Even to a gateway that had not heard of the delete.
		w.app.set(A, { ...w.app.get(A)!, deleted: false });
		for (const word of ["egret", "bittern", "avocet", "back"]) expect(await w.search(word), word).toEqual([]);
		expect(w.published.slice(sentBefore).join("\n")).not.toContain("avocet");

		// Deleted before the exporter read the chat at all: no text of it is ever published.
		await w.chat(B, "Scratch");
		await w.family.say(B, "an unseen phalarope", "noted");
		w.change(B, { deleted: true });
		await w.run();
		expect(w.published.join("\n")).not.toContain("phalarope");

		// A chat this family never held is not claimed, whatever it is told.
		const before = w.exporter.health().lastSeq;
		w.change(FORK, { title: "Somewhere else" });
		await w.run();
		expect(w.exporter.health().lastSeq).toBe(before);
	});

	it("exports a fork's own messages only, and takes back what a retry leaves out", async () => {
		const w = await world();
		await w.chat(A, "Marsh");
		await w.family.say(A, "first avocet", "reply bittern");
		await w.family.say(A, "second whimbrel", "reply ruff");
		await w.family.fork(A, FORK);
		w.change(FORK, { title: "Marsh fork" });
		await w.family.say(FORK, "forked phalarope", "reply stint");
		await w.run();
		expect(await w.chatsWith("avocet")).toEqual([A]);
		expect(await w.chatsWith("whimbrel")).toEqual([A]);
		expect(await w.chatsWith("phalarope")).toEqual([FORK]);

		const bittern = (await w.family.entries(A)).find((entry) => JSON.stringify(entry.model).includes("reply bittern"))!;
		await w.family.retract(A, bittern.id);
		// The index has not heard yet; the guard reads the family's storage, which has.
		expect(await w.search("whimbrel")).toEqual([]);
		await w.run();
		expect(w.published.at(-1)).toContain("message.delete");
		expect(await w.chatsWith("avocet")).toEqual([A]);
		const left = w.indexDb().sql.exec("SELECT count(*) AS n FROM sink_fts WHERE sink_fts MATCH 'whimbrel OR ruff'").toArray()[0] as { n: number };
		expect(left.n).toBe(0);
	});

	it("gets every batch through a queue that loses, reorders and repeats, and an index that is down", async () => {
		const w = await world({ batchChanges: 1, maxBackoffMs: 8_000 });
		await w.chat(A, "Estuary");
		await w.family.say(A, "one dunlin", "two sanderling");
		await w.family.say(A, "three knot", "four godwit");

		await w.tick();
		const first = w.queue.splice(0); // lost
		expect(first.length).toBeGreaterThan(2);
		expect(await w.tick()).toBe(w.clock.now + 1_000);
		expect(w.queue).toEqual([]);
		w.clock.now += 1_000;
		await w.tick();
		expect(w.queue.map((m) => m.seq)).toEqual(first.map((m) => m.seq));
		expect(w.exporter.health()).toMatchObject({ status: "lagging", attempts: 1 });

		// Backwards, and every one twice.
		const reversed = [...w.queue.splice(0)].reverse();
		expect((await w.deliver(reversed.flatMap((m) => [m, m]))).acked).toBe(reversed.length * 2);
		// A Durable Object's alarm holds whole milliseconds: a fraction would fire it just before the work is due.
		expect(Number.isInteger(w.exporter.nextDeadline())).toBe(true);
		await w.settle();
		for (const word of ["dunlin", "sanderling", "knot", "godwit"]) expect(await w.search(word), word).toHaveLength(1);
		expect(w.exporter.health()).toMatchObject({ status: "ok", attempts: 0 });

		// An outage longer than any queue's retries: the family keeps the batches and backs off.
		w.faults.down = true;
		await w.family.say(A, "five ruff", "six stint");
		const waits: number[] = [];
		for (let attempt = 0; attempt < 6; attempt++) {
			await w.tick();
			expect((await w.deliver()).retried).toBeGreaterThan(0);
			const next = w.exporter.nextDeadline()!;
			waits.push(next - w.clock.now);
			w.clock.now = next;
		}
		expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 8_000, 8_000]);
		w.faults.down = false;
		// Applied, but the consumer dies before it reports: the same batch comes again and counts as a duplicate.
		w.faults.loseAnswers = 1;
		await w.settle();
		expect(await w.search("ruff")).toHaveLength(1);
		expect(w.exporter.health()).toMatchObject({ status: "ok", logBytes: 0 });
	});

	it("shares one alarm: never later than what is armed, never a millisecond already past", async () => {
		let armed: number | null = null;
		const storage = { getAlarm: async () => armed, setAlarm: async (at: number) => void (armed = at) };
		const soon = Date.now() + 60_000;
		await armAlarm(storage, null, soon + 0.5, undefined);
		expect(armed).toBe(soon + 1);
		await armAlarm(storage, soon + 10_000);
		expect(armed).toBe(soon + 1);
		await armAlarm(storage, soon - 10_000);
		expect(armed).toBe(soon - 10_000);
		// One workerd still reports but will not fire again.
		armed = Date.now() - 5_000;
		await armAlarm(storage, soon);
		expect(armed).toBeGreaterThan(Date.now() - 100);
		expect(armed).toBeLessThan(soon);
	});

	it("keeps what it could not publish across a restart", async () => {
		const w = await world();
		await w.chat(A, "Harbour");
		await w.family.say(A, "a turnstone", "noted");
		w.faults.queueDown = true;
		await w.tick();
		expect(w.exporter.health()).toMatchObject({ lastError: "send_failed", attempts: 1, ackedSeq: 0 });
		// Another process over the same database finds the batch and the wait.
		const reopened = FamilySearchExporter.open(w.familyDb, { ownerId: OWNER, familyId: FAMILY, limits: { ackTimeoutMs: 1_000 }, now: () => w.clock.now });
		expect(reopened.nextDeadline()).toBe(w.clock.now + 2_000);
		w.faults.queueDown = false;
		await w.settle();
		expect(await w.search("turnstone")).toHaveLength(1);
		expect(() => FamilySearchExporter.open(w.familyDb, { ownerId: "o_bob", familyId: FAMILY })).toThrow("another owner");
		await expect(w.exporter.readSearchBatch({ ownerId: "o_bob", familyId: FAMILY, seq: 1, digest: "" })).rejects.toThrow("not the one");
	});

	it("publishes a large batch by reference, and stops at a rejected one without skipping or leaking it", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const w = await world({ inlineBytes: 300, batchChanges: 2 });
		// Another family's live rows claim the chat first, so the index refuses this family's first batch for good.
		w.sink().apply({ v: 1, ownerId: OWNER, familyId: B, seq: 1, changes: [{ type: "chat.upsert", chatId: A, agentId: "a_1", title: "Claimed", archived: false, updatedAt: 1 }] });
		await w.chat(A, "Mudflat");
		await w.family.say(A, `a curlew ${"and more ".repeat(100)}`, "noted");
		await w.family.say(A, "a second shelduck", "noted");
		await w.run();
		expect(w.exporter.health()).toMatchObject({ status: "blocked", blocked: { reason: "chat_family_conflict", seq: 1 }, ackedSeq: 0 });
		expect(w.exporter.nextDeadline()).toBeNull();
		const byReference = w.published.map((body) => JSON.parse(body) as SearchQueueMessage).filter((m) => m.batch === undefined);
		expect(byReference.length).toBeGreaterThan(0);
		expect(JSON.stringify([w.exporter.health(), warn.mock.calls])).not.toContain("curlew");

		// Fixed (here, a new index); the operator releases it and everything arrives in order.
		w.wipeIndex();
		w.exporter.release();
		await w.settle();
		expect(await w.search("curlew")).toHaveLength(1);
		expect(await w.search("shelduck")).toHaveLength(1);

		// A message that is not the family's batch is left alone.
		await w.family.say(A, "a pintail", "noted");
		await w.tick();
		const [real] = w.queue.splice(0);
		const batch = (await w.exporter.readSearchBatch(real!)) as FamilyBatch;
		const forged = { ...real!, batch: { ...batch, changes: [] } };
		await w.deliver([forged, { nonsense: "curlew" }]);
		expect(await w.search("pintail")).toEqual([]);
		expect(JSON.stringify(warn.mock.calls)).toContain("batch_mismatch");
		expect(JSON.stringify(warn.mock.calls)).not.toContain("curlew");
		await w.settle();
		expect(await w.search("pintail")).toHaveLength(1);
		warn.mockRestore();
	});

	it("stops reading the source when the log is full, loses nothing, and still sends a delete", async () => {
		const w = await world({ batchChanges: 1, logBatches: 3 });
		await w.chat(A, "Kept");
		await w.chat(B, "Doomed");
		await w.family.say(B, "doomed wigeon", "noted");
		await w.run();
		w.faults.down = true;
		const words = ["teal", "smew", "scaup", "gadwall"];
		for (const word of words) await w.family.say(A, `a ${word}`, "noted");
		await w.tick();
		await w.deliver();
		const full = w.exporter.health();
		expect(logged(w)).toBeLessThanOrEqual(5);
		expect(full.sourceLag).toBeGreaterThan(0);
		expect(w.exporter.sourceCursor()).toBe(full.sourceCursor);
		// Full: the rename waits (only the latest is sent), the delete does not.
		w.change(A, { title: "Renamed once" });
		w.change(A, { title: "Renamed twice" });
		const held = logged(w);
		w.change(B, { deleted: true });
		expect(logged(w)).toBe(held + 1);

		w.faults.down = false;
		await w.settle();
		for (const word of words) expect(await w.search(word), word).toHaveLength(1);
		expect(await w.search("wigeon")).toEqual([]);
		expect(await w.chatsWith("twice")).toEqual([A]);
		expect(w.published.join("\n")).not.toContain("Renamed once");
		expect(w.exporter.health()).toMatchObject({ status: "ok", sourceLag: 0, logBytes: 0 });
	});

	it("rebuilds an index that lost its rows from a snapshot and the tail, with writes going on", async () => {
		const w = await world({ batchChanges: 1, rebuildStepsPerTick: 1 });
		await w.chat(A, "Saltings");
		await w.chat(B, "Gone");
		await w.family.say(A, "a lapwing", "reply snipe");
		await w.family.say(B, "a gone garganey", "noted");
		await w.family.say(A, "a retracted ouzel", "reply brambling");
		const snipe = (await w.family.entries(A)).find((entry) => JSON.stringify(entry.model).includes("reply snipe"))!;
		await w.family.retract(A, snipe.id);
		await w.run();
		w.change(B, { deleted: true });
		await w.settle();

		w.wipeIndex();
		await w.family.say(A, "after the loss: siskin", "noted");
		await w.tick();
		await w.deliver();
		expect(w.exporter.health().status).toBe("rebuilding");
		// One call of the rebuild per tick, with a rename and a new message in between.
		for (let i = 0; i < 3; i++) await w.tick();
		expect(w.exporter.health().rebuild).not.toBeNull();
		w.change(A, { title: "Saltmarsh" });
		await w.family.say(A, "during the rebuild: fieldfare", "noted");
		await w.settle();

		expect(w.exporter.health()).toMatchObject({ status: "ok", rebuild: null, logBytes: 0 });
		for (const word of ["lapwing", "snipe", "siskin", "fieldfare", "saltmarsh"]) expect(await w.chatsWith(word), word).toEqual([A]);
		for (const word of ["garganey", "ouzel", "brambling", "saltings"]) expect(await w.search(word), word).toEqual([]);
	});

	it("keeps a batch that only a rebuild holds until the live rows have it", async () => {
		const w = await world({ batchChanges: 1, rebuildStepsPerTick: 1 });
		await w.chat(A, "Sluice");
		await w.family.say(A, "a held smew", "noted");
		await w.tick();
		const [, second] = w.queue.splice(0); // the first is lost, so the live rows cannot take the second
		w.exporter.requestRebuild();
		for (let i = 0; i < 10 && w.exporter.health().rebuild?.phase !== "tail"; i++) await w.tick();
		w.queue.splice(0);
		const held = logged(w);
		await w.deliver([second]);
		expect(w.sink().apply((await w.exporter.readSearchBatch(second!))!)).toMatchObject({ status: "staged" });
		expect(w.exporter.health().ackedSeq).toBe(0);
		expect(logged(w)).toBe(held);
		await w.settle();
		expect(await w.search("smew")).toHaveLength(1);
		expect(w.exporter.health()).toMatchObject({ status: "ok", logBytes: 0 });
	});

	it("starts an old rebuild again so what it staged is deleted, and backs off from an index that fails it", async () => {
		const w = await world({ batchChanges: 1, rebuildStepsPerTick: 1, rebuildLifetimeMs: 60_000 });
		await w.chat(A, "Lagoon");
		await w.family.say(A, "a stale goosander", "noted");
		await w.settle();
		const generations = () => (w.indexDb().sql.exec("SELECT count(DISTINCT generation) AS n FROM sink_doc").toArray()[0] as { n: number }).n;

		w.exporter.requestRebuild();
		for (let i = 0; i < 4; i++) await w.tick();
		expect(generations()).toBe(2);
		w.faults.down = true;
		await w.tick();
		expect(w.exporter.health()).toMatchObject({ status: "rebuilding", lastError: "rebuild_unreachable" });
		expect(w.exporter.nextDeadline()).toBe(w.clock.now + 2_000);
		w.faults.down = false;
		w.clock.now += 60_001;
		await w.settle();
		while (w.sink().reclaimPending()) w.sink().reclaim();
		expect(generations()).toBe(1);
		// A second rebuild replaced the old one rather than carrying it on.
		expect(w.indexDb().sql.exec("SELECT last_generation AS n FROM sink_family").toArray()).toEqual([{ n: 2 }]);
		expect(await w.search("goosander")).toHaveLength(1);
		expect(w.exporter.health()).toMatchObject({ status: "ok", rebuild: null });
	});
});

const SECRET = "sk-proj-abcdefghijklmnopqrstuvwx";
/** A message's words that search must never hold: hidden ones, and what a retry took back. */
const absent = async (w: Awaited<ReturnType<typeof world>>, words: string[]) => {
	for (const word of words) {
		expect(await w.search(word), word).toEqual([]);
		// Nor in the index itself, whatever the guard would do with it.
		const held = w.indexDb().sql.exec("SELECT count(*) AS n FROM sink_fts WHERE sink_fts MATCH ?", `"${word}"`).toArray()[0] as { n: number };
		expect(held.n, word).toBe(0);
	}
};
const entryOf = async (w: Awaited<ReturnType<typeof world>>, chatId: string, text: string) => (await w.family.entries(chatId)).find((entry) => JSON.stringify(entry.model ?? []).includes(text))!.id;
const sourceHead = (w: { familyDb: NodeSqlite }) => (w.familyDb.sql.exec("SELECT next_seq - 1 AS n FROM pim_rt_partition").toArray()[0] as { n: number }).n;

describe("search export recovery", () => {
	it("reads a family whose outbox was trimmed before search opened it, holding each chat until the application describes it", async () => {
		const w = await world({ batchChanges: 2, logBatches: 3 });
		// Written and trimmed with no exporter, as a family that predates search.
		await w.family.newChat(A);
		await w.family.newChat(B);
		await w.family.say(A, `a lapwing, key ${SECRET}`, fauxAssistantMessage([fauxThinking("dunlin"), fauxText("sanderling"), fauxToolCall("lookup", { q: "knot" })], { stopReason: "toolUse" }), "reply snipe");
		await w.family.say(A, "[Scheduled task 7] notice godwit", "seen turnstone");
		await w.family.say(A, "a retracted ouzel", "reply brambling");
		await w.family.retract(A, await entryOf(w, A, "seen turnstone"));
		await w.family.say(B, "a gone garganey", "noted");
		await w.family.fork(A, FORK);
		await w.family.say(FORK, "forked phalarope", "reply stint");
		await w.family.subconversation(A, "subagent whimbrel");
		w.family.trim();

		expect(w.exporter.health()).toMatchObject({ status: "recovering", sourceCursor: 0, lastSeq: 0 });
		expect(w.exporter.nextDeadline()).not.toBeNull();
		await w.settle();
		// Nothing says what these chats are, so none of their text has left the family.
		expect(w.exporter.health()).toMatchObject({ status: "incomplete", awaitingMetadata: 3, recovery: null, sourceLag: 0 });
		expect(w.exporter.chatsAwaitingMetadata()).toEqual([A, B, FORK]);
		expect(w.exporter.chatsAwaitingMetadata(1, A)).toEqual([B]);
		expect(w.published).toEqual([]);

		w.change(B, { title: "Gone", deleted: true });
		w.change(A, { title: "Saltings" });
		expect(w.exporter.health().status).toBe("recovering");
		w.change(FORK, { title: "Fork" });
		// With the index away, the reading stops when the log is full.
		w.faults.down = true;
		for (let i = 0; i < 4; i++) {
			await w.tick();
			await w.deliver();
		}
		expect(logged(w)).toBeLessThanOrEqual(3);
		expect(w.exporter.health().status).toBe("recovering");
		w.faults.down = false;
		await w.settle();

		expect(w.exporter.health()).toMatchObject({ status: "ok", awaitingMetadata: 0, logBytes: 0 });
		for (const word of ["lapwing", "snipe", "turnstone"]) expect(await w.chatsWith(word), word).toEqual([A]);
		for (const word of ["phalarope", "stint"]) expect(await w.chatsWith(word), word).toEqual([FORK]);
		expect((await w.search("lapwing"))[0]!.snippet).toContain("[REDACTED]");
		const hidden = ["dunlin", "sanderling", "knot", "capercaillie", "godwit", "ouzel", "brambling", "garganey", "whimbrel", "abcdefghijklmnopqrstuvwx"];
		await absent(w, hidden);
		for (const word of hidden) expect(w.published.join("\n"), word).not.toContain(word);
	});

	it("resumes after every page, with writes, retries, a delete, a trim and a failure meanwhile, and never reads ok before it is whole", async () => {
		const w = await world({ batchChanges: 1, recoveryStepsPerTick: 1 });
		await w.chat(A, "Saltings");
		await w.chat(B, "Doomed");
		await w.family.say(A, "one lapwing", "two snipe");
		await w.family.say(A, "three ouzel", "four brambling");
		await w.family.say(B, "doomed garganey", "noted");
		await w.settle();
		// The exporter never reads these: a retry takes back what is already indexed, and a turn follows.
		await w.family.retract(A, await entryOf(w, A, "two snipe"));
		await w.family.say(A, "five siskin", "six twite");
		w.family.trim();

		/** What search must show once, and only once, the export says it is whole. */
		const whole = async () => {
			for (const word of ["lapwing", "snipe", "siskin", "fieldfare", "saltmarsh"]) expect(await w.chatsWith(word), word).toEqual([A]);
			await absent(w, ["ouzel", "brambling", "twite", "redwing"]);
			expect(await w.search("garganey")).toEqual([]);
		};
		const meanwhile: Record<number, () => unknown> = {
			4: () => w.change(A, { title: "Saltmarsh" }),
			// A retry takes back a message the recovery has not read yet: it must never be published.
			6: async () => {
				expect(w.exporter.health().recovery).toEqual({ phase: "messages" });
				expect(w.published.join("\n")).not.toContain("twite");
				await w.family.retract(A, await entryOf(w, A, "five siskin"));
			},
			8: () => w.family.say(A, "seven fieldfare", "eight redwing"),
			// And one that was published while the recovery ran.
			10: async () => w.family.retract(A, await entryOf(w, A, "seven fieldfare")),
			// The host may trim what the exporter has passed, recovery or not.
			11: () => w.family.trim(w.exporter.sourceCursor()),
			12: () => w.change(B, { deleted: true }),
			// The database fails partway through a page's writes: the whole page is taken again.
			13: () => {
				const exec = w.familyDb.sql.exec;
				w.familyDb.sql.exec = (query, ...bindings) => {
					if (!query.startsWith("INSERT INTO pim_search_log_part")) return exec(query, ...bindings);
					w.familyDb.sql.exec = exec;
					throw new Error("the disk did not answer");
				};
			},
		};
		let steps = 0;
		let failures = 0;
		const phases = new Set<string>();
		for (; steps < 300; steps++) {
			await meanwhile[steps]?.();
			await w.tick().catch(() => failures++);
			await w.deliver();
			w.family.restartExporter();
			const health = w.exporter.health();
			if (health.recovery) phases.add(health.recovery.phase);
			if (health.status === "ok" && steps > 13) break;
			expect(health.status, `step ${steps}`).not.toBe("blocked");
			if (health.status === "ok") await whole();
		}
		expect([...phases].sort()).toEqual(["conversations", "messages", "records"]);
		expect(failures).toBe(1);
		expect(steps).toBeLessThan(300);
		await w.settle();
		while (w.sink().reclaimPending()) w.sink().reclaim();
		await whole();
		await absent(w, ["garganey"]);
		expect(w.exporter.health()).toMatchObject({ status: "ok", logBytes: 0, recovery: null });
	});

	it.each([
		["a commit's changes", "DELETE FROM pim_rt_outbox WHERE seq = ?"],
		["one of a commit's changes", `DELETE FROM pim_rt_outbox WHERE seq = ? AND change LIKE '%"type":"entry"%'`],
		["a commit's receipt", "DELETE FROM pim_rt_receipts WHERE seq = ?"],
	])("notices that %s is missing inside the outbox, and reads it from the family", async (_name, lose) => {
		const w = await world();
		await w.chat(A, "Estuary");
		await w.family.say(A, "a dunlin", "reply knot");
		await w.settle();
		await w.family.say(A, "a sanderling", "reply godwit");
		const [{ seq }] = w.familyDb.sql.exec(`SELECT seq FROM pim_rt_outbox WHERE change LIKE '%"type":"entry"%sanderling%'`).toArray() as [{ seq: number }];
		expect(seq).toBeLessThan(sourceHead(w));
		w.familyDb.sql.exec(lose, seq);

		w.exporter.capture();
		expect(w.exporter.health()).toMatchObject({ status: "recovering", sourceLag: 0 });
		await w.settle();
		expect(w.exporter.health()).toMatchObject({ status: "ok", recovery: null });
		for (const word of ["dunlin", "knot", "sanderling", "godwit"]) expect(await w.search(word), word).toHaveLength(1);
	});

	it.each([
		["gone", "DELETE FROM pim_rt_entries WHERE id = ?"],
		["cut short", "UPDATE pim_rt_entries SET record = '@2' WHERE id = ?"],
	])("stays blocked over a record that is %s, and finishes once it is restored", async (_name, damage) => {
		const w = await world();
		await w.family.newChat(A);
		await w.family.say(A, "a smew", "noted");
		await w.family.say(A, "a scaup", "noted");
		const id = await entryOf(w, A, "scaup");
		const row = w.familyDb.sql.exec("SELECT * FROM pim_rt_entries WHERE id = ?", id).toArray()[0] as Record<string, number | string | null>;
		w.familyDb.sql.exec(damage, id);
		w.family.trim();
		w.change(A, { title: "Sluice" });
		await w.settle();
		expect(w.exporter.health()).toMatchObject({ status: "blocked", blocked: { reason: "truth_unreadable", seq: null } });
		expect(w.exporter.nextDeadline()).toBeNull();
		expect(w.published.join("\n")).not.toContain("scaup");

		w.familyDb.sql.exec("INSERT OR REPLACE INTO pim_rt_entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, ?, ?, ?)", row.id!, row.conversation_id!, row.head!, row.commit_seq!, row.record!);
		w.exporter.release();
		await w.settle();
		expect(w.exporter.health()).toMatchObject({ status: "ok", blocked: null });
		for (const word of ["smew", "scaup"]) expect(await w.search(word), word).toHaveLength(1);
	});

	it("publishes nothing of a new chat before its metadata, then all of it", async () => {
		const w = await world();
		await w.family.newChat(A);
		await w.family.say(A, "an early wigeon", "reply pintail");
		await w.settle();
		expect(w.published).toEqual([]);
		expect(w.exporter.health()).toMatchObject({ status: "incomplete", awaitingMetadata: 1 });
		w.change(A, { title: "Pool" });
		await w.settle();
		for (const word of ["wigeon", "pintail", "pool"]) expect(await w.chatsWith(word), word).toEqual([A]);
		expect(w.exporter.health().status).toBe("ok");
	});
});
