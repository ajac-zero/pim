import { describe, expect, it } from "vitest";
import type { LiveEvent } from "../src/contracts.ts";
import { MemoryEventLog } from "../src/server/log-store.ts";
import { ADA, C1, GRACE, P1 } from "./support/fixtures.ts";

const TOPIC = `chat:${C1}`;
const event = (seq: number, patch: Partial<LiveEvent> = {}, version = 1): LiveEvent => ({ topic: TOPIC, seq, cursor: { partitionId: P1, projectionVersion: version, commitSeq: BigInt(seq) }, kind: "message", replaceableKey: null, data: { text: `m${seq}` }, ...patch });

describe("MemoryEventLog", () => {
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
