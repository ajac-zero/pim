/** The family object's live log and transcript over a real SQLite file, served by Live's own hub. `family-workerd.test.ts` runs them on a Durable Object's. */
import { LiveHub } from "@pim/live/server/hub";
import { serializeCursor } from "@pim/contracts/live-seam";
import type { SourceCommit } from "@pim/runtime/sqlite-outbox";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSqlite, sqliteDir } from "../../runtime/test/support/sqlite.ts";
import { FamilyStore } from "../src/family/store.ts";
import { LocalPulse } from "../src/pulse.ts";

const PARTITION = "0b5d3c9e-8a51-4a6f-9d6b-2f7b2a1c9e11";
const CHAT = "7a1f0d52-9a56-4f6e-8f0e-1c2d3e4f5a6b";
const files = sqliteDir();
afterAll(() => files.remove());

function family(retain?: number) {
	const store = new FamilyStore(nodeSqlite(files.path()), retain === undefined ? {} : { retain });
	store.bind({ ownerId: "o_ada", partitionId: PARTITION, kind: "family" });
	let seq = 0;
	const commit = (...changes: unknown[]) => store.record({ version: 1, ownerId: "o_ada", partitionId: PARTITION, seq: ++seq, batchId: String(seq), committedAt: "2026-01-01T00:00:00Z", changes } as SourceCommit);
	const said = (id: number, content: string) => commit({ type: "entry", id, conversationId: 2, publicChatId: CHAT, record: { id, conversationId: 2, kind: "pi.user", model: [{ role: "user", content, timestamp: 0 }] } });
	commit({ type: "conversation", id: 2, conversationId: 2, publicChatId: CHAT, record: { id: 2 } });
	return { store, commit, said, seq: () => seq };
}

/** Subscribes from `cursor` as a reconnecting client does, and returns the frames it is sent. */
async function subscribe(store: FamilyStore, cursor: string): Promise<{ type: string; reason?: string; data?: unknown }[]> {
	const hub = new LiveHub(store, new LocalPulse(), { authenticate: async () => null, stillValid: async () => true }, { authorize: async () => ({ outcome: "allow" }) }, { heartbeatMs: 0, revalidateMs: 0 });
	const frames: { type: string }[] = [];
	const connection = hub.connect({ kind: "user", ownerId: "o_ada" as never, role: "member", sessionId: "s" }, { send: (data) => frames.push(JSON.parse(data)), buffered: () => 0, close: () => {} });
	await connection.receive(JSON.stringify({ type: "subscribe", topic: `chat:${CHAT}`, cursor }));
	await hub.close();
	return frames;
}

describe("FamilyStore", () => {
	it("replays from a cursor it still holds, and asks for a snapshot once the events after it are gone", async () => {
		const { store, said, seq } = family(3);
		said(10, "one");
		const early = store.page(CHAT).liveCursor!;
		said(11, "two");
		said(12, "three");
		const replayed = (await subscribe(store, early)).filter((frame) => frame.type === "event");
		expect(replayed.map((frame) => (frame.data as { message: { id: string } }).message.id)).toEqual(["11", "12"]);
		said(13, "four");
		expect(await subscribe(store, early)).toMatchObject([{ type: "snapshot_required", reason: "expired" }]);
		// A cursor of another partition names nothing here.
		expect(await subscribe(store, serializeCursor({ partitionId: CHAT as never, projectionVersion: 1, commitSeq: BigInt(seq()) }))).toMatchObject([{ type: "snapshot_required" }]);
		// The transcript itself is not trimmed with the log.
		expect(store.page(CHAT).messages.map((message) => message.id)).toEqual(["10", "11", "12", "13"]);
		expect(store.page(CHAT, { limit: 2 })).toMatchObject({ nextBefore: "12", messages: [{ id: "12" }, { id: "13" }] });
		expect(store.page(CHAT, { limit: 2, before: "12" })).toMatchObject({ nextBefore: null, messages: [{ id: "10" }, { id: "11" }] });
	});

	it("never writes a live value older than what a chat already shows, however the read and the commits interleave", async () => {
		const { store, commit, said, seq } = family();
		const chat = { conversationId: 2, publicChatId: CHAT };
		const writing = (text: string) => ({ run: { taskId: 9 }, generation: { message: { role: "assistant", content: [{ type: "text", text }], timestamp: 0 } } });
		const texts = () => store.page(CHAT).messages.map((message) => `${message.partial ? "…" : ""}${(message.parts[0] as { text: string }).text}`);
		said(10, "question");
		// A commit that only streamed: it has no changes, and its value is read afterwards.
		commit();
		await store.progress(chat, seq, async () => writing("half"));
		expect(texts()).toEqual(["question", "…half"]);
		// The answer commits while the next value is being read, so what that read found is out of date.
		commit();
		let reads = 0;
		await store.progress(chat, seq, async () => {
			if (reads++ > 0) return {};
			commit({ type: "entry", id: 11, conversationId: 2, publicChatId: CHAT, record: { id: 11, conversationId: 2, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "whole answer" }], timestamp: 0 }] } });
			return writing("half an");
		});
		expect(reads).toBe(2);
		expect(texts()).toEqual(["question", "whole answer"]);
		// Commits that never stop landing: the marker is let go after a few reads.
		reads = 0;
		expect(await store.progress(chat, seq, async () => (reads++, commit(), writing("late")))).toBeUndefined();
		expect(reads).toBe(3);
		// A chat with an event as new as the read keeps it, so cursors only rise.
		said(12, "next question");
		expect(await store.progress(chat, seq, async () => writing("behind"))).toBeUndefined();
		const events = await store.read("o_ada", `chat:${CHAT}`, 0, 50);
		const cursors = events.map((event) => Number(event.cursor.commitSeq));
		expect(cursors).toEqual([...new Set(cursors)].sort((a, b) => a - b));
	});

	it("keeps a message too large for one row whole, whatever falls on the split", async () => {
		const { store, said } = family();
		// Surrogate pairs at both parities, so one of the two is cut through unless the split steps back.
		const texts = ["😀".repeat(300_000), `x${"😀".repeat(300_000)}`];
		said(10, texts[0]!);
		said(11, texts[1]!);
		expect(store.page(CHAT).messages.map((message) => (message.parts[0] as { text: string }).text)).toEqual(texts);
		const events = await store.read("o_ada", `chat:${CHAT}`, 0, 10);
		expect(events.map((event) => (event.data as { message: { parts: { text: string }[] } }).message.parts[0]!.text)).toEqual(texts);
	});
});
