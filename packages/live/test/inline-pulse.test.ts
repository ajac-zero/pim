import { describe, expect, it } from "vitest";
import { serializeCursor } from "@pim/contracts/live-seam";
import type { LiveEvent } from "../src/contracts.ts";
import { LiveHub } from "../src/server/hub.ts";
import { MemoryPulse } from "../src/server/pulse.ts";
import { ADA, C1, FakeTransport, P1, principal } from "./support/fixtures.ts";

const TOPIC = `chat:${C1}`;
const cursorOf = (commitSeq: bigint) => ({ partitionId: P1 as never, projectionVersion: 1, commitSeq });

class FakeLogStore {
	rows: LiveEvent[] = [];
	readCalls = 0;

	async resolve() {
		return { seq: 0 };
	}
	async bounds() {
		const head = this.rows.length > 0 ? this.rows[this.rows.length - 1]!.seq : 0;
		const min = this.rows.length > 0 ? this.rows[0]!.seq : null;
		return { head, min };
	}
	async read(_ownerId: string, _topic: string, afterSeq: number, limit: number): Promise<LiveEvent[]> {
		this.readCalls++;
		return this.rows.filter((row) => row.seq > afterSeq).slice(0, limit);
	}
}

describe("LiveHub inline PulseHint delivery", () => {
	async function setup() {
		const log = new FakeLogStore();
		const pulse = new MemoryPulse();
		const identity = { stillValid: async () => true };
		const authorizer = { authorize: async () => {} };
		const hub = new LiveHub(log as never, pulse, identity as never, authorizer as never, { heartbeatMs: 0, revalidateMs: 0, pumpMs: 1 });
		const transport = new FakeTransport();
		const conn = hub.connect(principal(ADA, "s1"), transport);
		await conn.receive(JSON.stringify({ type: "subscribe", topic: TOPIC }));
		// Subscribe does one initial catchUp read (0 rows).
		const baselineReads = log.readCalls;
		return { log, pulse, hub, transport, baselineReads };
	}

	it("delivers contiguous inline rows with zero log.read queries and suppresses duplicates", async () => {
		const { log, pulse, hub, transport, baselineReads } = await setup();
		try {
			const c1 = serializeCursor(cursorOf(1n));
			await pulse.publish(TOPIC, { ownerId: ADA, cursor: c1, row: { seq: 1, kind: "message.partial", data: { text: "hel" }, replaceableKey: "entry:-1" } });
			// Duplicate of seq 1 should be ignored without reading Postgres.
			await pulse.publish(TOPIC, { ownerId: ADA, cursor: c1, row: { seq: 1, kind: "message.partial", data: { text: "hel" }, replaceableKey: "entry:-1" } });
			const c2 = serializeCursor(cursorOf(2n));
			await pulse.publish(TOPIC, { ownerId: ADA, cursor: c2, row: { seq: 2, kind: "message", data: { text: "hello" }, replaceableKey: null } });
			await new Promise((r) => setTimeout(r, 20));

			expect(log.readCalls).toBe(baselineReads);
			expect(transport.events(TOPIC).map((e) => ({ kind: e.kind, data: e.data }))).toEqual([
				{ kind: "message.partial", data: { text: "hel" } },
				{ kind: "message", data: { text: "hello" } },
			]);
		} finally {
			await hub.close();
		}
	});

	it("falls back to log.read on a sequence gap or when a hint omits row", async () => {
		const { log, pulse, hub, transport, baselineReads } = await setup();
		try {
			// Populate seq 1 and 2 in the backing log, but only publish seq 2 inline (simulating a dropped seq 1 hint).
			log.rows.push(
				{ topic: TOPIC, seq: 1, cursor: cursorOf(1n), kind: "message", replaceableKey: null, data: { text: "one" } },
				{ topic: TOPIC, seq: 2, cursor: cursorOf(2n), kind: "message", replaceableKey: null, data: { text: "two" } },
			);
			await pulse.publish(TOPIC, { ownerId: ADA, cursor: serializeCursor(cursorOf(2n)), row: { seq: 2, kind: "message", data: { text: "two" }, replaceableKey: null } });
			await new Promise((r) => setTimeout(r, 20));

			expect(log.readCalls).toBe(baselineReads + 1);
			expect(transport.events(TOPIC).map((e) => e.data)).toEqual([{ text: "one" }, { text: "two" }]);

			// Hint without inline row (e.g. oversized payload) also falls back to log.read.
			log.rows.push({ topic: TOPIC, seq: 3, cursor: cursorOf(3n), kind: "message", replaceableKey: null, data: { text: "three" } });
			await pulse.publish(TOPIC, { ownerId: ADA, cursor: serializeCursor(cursorOf(3n)) });
			await new Promise((r) => setTimeout(r, 20));

			expect(log.readCalls).toBe(baselineReads + 2);
			expect(transport.events(TOPIC).map((e) => e.data)).toEqual([{ text: "one" }, { text: "two" }, { text: "three" }]);
		} finally {
			await hub.close();
		}
	});
});

