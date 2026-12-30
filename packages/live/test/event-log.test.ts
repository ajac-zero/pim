import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import type { LiveEvent } from "../src/contracts.ts";
import { MemoryEventLog } from "../src/server/log-store.ts";
import { ADA, C1, GRACE, P1 } from "./support/fixtures.ts";

const TOPIC = `chat:${C1}`;
const event = (seq: number, patch: Partial<LiveEvent> = {}, version = 1): LiveEvent => ({ topic: TOPIC, seq, cursor: { partitionId: P1, projectionVersion: version, commitSeq: BigInt(seq) }, kind: "message", replaceableKey: null, data: { text: `m${seq}` }, ...patch });

/** A pool whose read of a topic's head answers when the test says, with the newest event's seq it then has. */
function deferredHead() {
	let asked!: (answer: (seq: number) => void) => void;
	const pending = new Promise<(seq: number) => void>((resolve) => (asked = resolve));
	const query = (sql: string) => {
		if (!sql.startsWith("SELECT head_seq")) return Promise.resolve({ rows: [] });
		return new Promise((resolve) => asked((seq) => resolve({ rows: [{ head_seq: String(seq), partition_id: P1, projection_version: 1, commit_seq: String(seq) }] })));
	};
	return { pool: { connect: async () => ({ query, release: () => {} }) } as unknown as Pool, pending };
}

describe("MemoryEventLog", () => {
	it("sees a topic's first event when it is appended while PostgreSQL is still answering for the head", async () => {
		const bounding = deferredHead();
		const first = new MemoryEventLog({ pool: bounding.pool });
		const bounds = first.bounds(ADA, TOPIC);
		const answerBounds = await bounding.pending;
		await first.append(ADA, event(1));
		answerBounds(1);
		expect(await bounds).toEqual({ head: 1, min: 1 });

		// The head has moved past the cursor, so only the log itself can place it.
		const resolving = deferredHead();
		const second = new MemoryEventLog({ pool: resolving.pool });
		const resolved = second.resolve(ADA, TOPIC, event(1).cursor);
		const answerResolve = await resolving.pending;
		await second.append(ADA, event(1));
		answerResolve(2);
		expect(await resolved).toEqual({ seq: 1 });
	});

	it("still has a gap, or a reset, where PostgreSQL knows of events the log never got", async () => {
		const answered = async <T>(run: (log: MemoryEventLog) => Promise<T>) => {
			const head = deferredHead();
			const read = run(new MemoryEventLog({ pool: head.pool }));
			(await head.pending)(3);
			return read;
		};
		expect(await answered((log) => log.bounds(ADA, TOPIC))).toEqual({ head: 3, min: null });
		expect(await answered((log) => log.resolve(ADA, TOPIC, event(1).cursor))).toEqual({ missing: "expired" });
		expect(await answered((log) => log.resolve(ADA, TOPIC, event(1, {}, 2).cursor))).toEqual({ missing: "projection_version" });
		expect(await answered((log) => log.resolve(ADA, TOPIC, event(3).cursor))).toEqual({ seq: 3 });
	});

	it("replays what was appended, in seq order, after a cursor and up to a limit", async () => {
		const log = new MemoryEventLog();
		for (const seq of [1, 2, 4, 3, 5]) await log.append(ADA, event(seq));
		expect((await log.read(ADA, TOPIC, 0, 10)).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
		expect((await log.read(ADA, TOPIC, 2, 2)).map((e) => e.seq)).toEqual([3, 4]);
		expect(await log.bounds(ADA, TOPIC)).toEqual({ head: 5, min: 1 });
		expect([...(await log.heads(ADA, [TOPIC, "sidebar"]))]).toEqual([[TOPIC, 5]]);
		// Appending an event twice records it once.
		await log.append(ADA, event(5));
		expect((await log.read(ADA, TOPIC, 4, 10)).length).toBe(1);
	});

	it("keeps owners and topics apart and forgets one owner on clearOwner", async () => {
		const log = new MemoryEventLog();
		await log.append(ADA, event(1));
		await log.append(GRACE, event(1));
		await log.append(ADA, event(1, { topic: "sidebar" }));
		await log.clearOwner(ADA);
		expect(await log.read(ADA, TOPIC, 0, 10)).toEqual([]);
		expect(await log.read(ADA, "sidebar", 0, 10)).toEqual([]);
		expect((await log.read(GRACE, TOPIC, 0, 10)).length).toBe(1);
		expect(await log.bounds(ADA, TOPIC)).toEqual({ head: 0, min: null });
	});

	it("evicts the oldest events of a topic past its count, and resolves an evicted cursor as expired", async () => {
		const log = new MemoryEventLog({ maxEventsPerTopic: 3 });
		for (let seq = 1; seq <= 6; seq++) await log.append(ADA, event(seq));
		expect((await log.read(ADA, TOPIC, 0, 10)).map((e) => e.seq)).toEqual([4, 5, 6]);
		expect(await log.bounds(ADA, TOPIC)).toEqual({ head: 6, min: 4 });
		expect(await log.resolve(ADA, TOPIC, event(2).cursor)).toEqual({ missing: "expired" });
		expect(await log.resolve(ADA, TOPIC, event(4).cursor)).toEqual({ seq: 4 });
	});

	it("resolves a cursor of another projection version of the partition as projection_version", async () => {
		const log = new MemoryEventLog();
		await log.append(ADA, event(1));
		expect(await log.resolve(ADA, TOPIC, event(1, {}, 2).cursor)).toEqual({ missing: "projection_version" });
	});

	it("expires events older than the maximum age, and keeps the head", async () => {
		let now = 0;
		const log = new MemoryEventLog({ maxAgeMs: 1_000, now: () => now });
		await log.append(ADA, event(1));
		now = 500;
		await log.append(ADA, event(2));
		now = 1_200;
		expect((await log.read(ADA, TOPIC, 0, 10)).map((e) => e.seq)).toEqual([2]);
		now = 5_000;
		expect(await log.read(ADA, TOPIC, 0, 10)).toEqual([]);
		expect(await log.bounds(ADA, TOPIC)).toEqual({ head: 2, min: null });
		expect(log.bytes).toBe(0);
	});

	it("holds to a global byte cap, giving back the topics that took events least recently first", async () => {
		const big = { text: "x".repeat(1_000) };
		const log = new MemoryEventLog({ maxBytes: 5_000 });
		await log.append(ADA, event(1, { topic: "old", data: big }));
		await log.append(ADA, event(1, { topic: "old", data: big }, 1));
		for (let seq = 1; seq <= 10; seq++) await log.append(ADA, event(seq, { data: big }));
		expect(log.bytes).toBeLessThanOrEqual(5_000);
		expect(await log.read(ADA, "old", 0, 10)).toEqual([]);
		expect((await log.read(ADA, TOPIC, 0, 100)).at(-1)?.seq).toBe(10);
	});
});
