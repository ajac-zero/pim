import { connect } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { LiveEvent } from "../src/contracts.ts";
import { LIVE_STREAM, JetStreamEventLog, MAX_EVENTS_PER_TOPIC, encodeToken, ownerSubject, topicSubject } from "../src/server/jetstream-log.ts";
import { Projector } from "../src/projections/projector.ts";
import { transcriptPage } from "../src/projections/snapshots.ts";
import { type Database, type Nats, NATS_SERVER, POSTGRES, describeWith, startNats, startPostgres } from "./support/infra.ts";
import { ADA, C1, GRACE, Outbox, P1, assistant, reset } from "./support/fixtures.ts";

const TOPIC = `chat:${C1}`;
const event = (seq: number, patch: Partial<LiveEvent> = {}, version = 1): LiveEvent => ({ topic: TOPIC, seq, cursor: { partitionId: P1, projectionVersion: version, commitSeq: BigInt(seq) }, kind: "message", replaceableKey: null, data: { text: `m${seq}` }, ...patch });

describe("JetStream subjects", () => {
	it("maps an owner and topic to one safe subject, injectively", () => {
		expect(topicSubject("o_ada", `chat:${C1}`)).toBe(`pim.live.evt.o_ada.chat%3A${C1}`);
		expect(topicSubject("o_ada", "sidebar")).toBe("pim.live.evt.o_ada.sidebar");
		expect(encodeToken("a.b*c>d e%")).toBe("a%2Eb%2Ac%3Ed%20e%25");
		expect(encodeToken("")).toBe("%");
		expect(encodeToken("é")).toBe("%C3%A9");
		// No topic can climb out of its owner's subject, or into another's.
		for (const topic of ["x.y", ">", "*", "a b", "chat:1.2"]) expect(topicSubject("o_ada", topic).split(".")).toHaveLength(5);
		expect(topicSubject("o_ada", "a.b")).not.toBe(topicSubject("o_ada", "a%2Eb"));
		expect(ownerSubject("o_ada")).toBe("pim.live.evt.o_ada");
	});
});

const nats = describeWith(!!NATS_SERVER);

nats("JetStreamEventLog", () => {
	let server: Nats;
	let log: JetStreamEventLog;
	beforeAll(async () => {
		server = await startNats({ jetstream: true });
	});
	afterAll(() => server?.stop());
	beforeEach(async () => {
		log = await JetStreamEventLog.connect(server.url);
		await log.clearOwner(ADA);
		await log.clearOwner(GRACE);
	});
	afterEach(() => log.close());

	it("creates the bounded memory stream, and reconfiguring it is idempotent", async () => {
		await log.ensureStream();
		const nc = await connect({ servers: server.url });
		const info = await (await jetstreamManager(nc)).streams.info(LIVE_STREAM);
		expect(info.config).toMatchObject({ storage: "memory", max_age: 3_600_000_000_000, max_bytes: 134_217_728, max_msgs_per_subject: 500, subjects: ["pim.live.evt.>"] });
		const again = await JetStreamEventLog.connect(server.url);
		await again.close();
		await nc.close();
	});

	it("appends, reads after a cursor, and reports bounds and heads", async () => {
		for (let seq = 1; seq <= 5; seq++) await log.append(ADA, event(seq));
		await log.append(ADA, event(1, { topic: "sidebar", kind: "sidebar.summary", replaceableKey: "chat:x" }));
		await log.append(GRACE, event(1));
		const read = await log.read(ADA, TOPIC, 2, 2);
		expect(read).toEqual([event(3), event(4)]);
		expect(typeof read[0]!.cursor.commitSeq).toBe("bigint");
		// A second read from where the last one ended continues from there.
		expect((await log.read(ADA, TOPIC, 4, 10)).map((e) => e.seq)).toEqual([5]);
		expect(await log.read(ADA, TOPIC, 5, 10)).toEqual([]);
		expect(await log.bounds(ADA, TOPIC)).toEqual({ head: 5, min: 1 });
		expect(await log.bounds(ADA, "nothing")).toEqual({ head: 0, min: null });
		expect(Object.fromEntries(await log.heads(ADA, [TOPIC, "sidebar", "nothing"]))).toEqual({ [TOPIC]: 5, sidebar: 1 });
		// Another process's log over the same stream reads the same events without having appended them.
		const other = await JetStreamEventLog.connect(server.url);
		expect((await other.read(ADA, TOPIC, 3, 10)).map((e) => e.seq)).toEqual([4, 5]);
		await other.close();
	});

	it("serves events out of order of arrival in seq order and appends an event once", async () => {
		for (const seq of [2, 1, 3]) await log.append(ADA, event(seq));
		await log.append(ADA, event(3));
		expect((await log.read(ADA, TOPIC, 0, 10)).map((e) => e.seq)).toEqual([1, 2, 3]);
	});

	it("resolves a cursor to its seq, and an unknown one as expired or projection_version", async () => {
		for (let seq = 1; seq <= 3; seq++) await log.append(ADA, event(seq));
		expect(await log.resolve(ADA, TOPIC, event(2).cursor)).toEqual({ seq: 2 });
		expect(await log.resolve(ADA, TOPIC, event(9).cursor)).toEqual({ missing: "expired" });
		expect(await log.resolve(ADA, TOPIC, event(2, {}, 2).cursor)).toEqual({ missing: "projection_version" });
		expect(await log.resolve(GRACE, TOPIC, event(2).cursor)).toEqual({ missing: "expired" });
	});

	it("keeps at most 500 events per topic, so an older cursor is expired", async () => {
		for (let seq = 1; seq <= MAX_EVENTS_PER_TOPIC + 5; seq++) await log.append(ADA, event(seq, { data: {} }));
		expect(await log.bounds(ADA, TOPIC)).toEqual({ head: 505, min: 6 });
		expect(await log.resolve(ADA, TOPIC, event(3).cursor)).toEqual({ missing: "expired" });
		expect(await log.resolve(ADA, TOPIC, event(6).cursor)).toEqual({ seq: 6 });
	});

	it("forgets one owner's events on clearOwner and no one else's", async () => {
		await log.append(ADA, event(1));
		await log.append(GRACE, event(1));
		await log.clearOwner(ADA);
		expect(await log.read(ADA, TOPIC, 0, 10)).toEqual([]);
		expect((await log.read(GRACE, TOPIC, 0, 10)).length).toBe(1);
	});

	it("recreates the stream when the server lost it, and then finds the log empty", async () => {
		await log.append(ADA, event(1));
		const nc = await connect({ servers: server.url });
		await (await jetstreamManager(nc)).streams.delete(LIVE_STREAM);
		await nc.close();
		expect(await log.read(ADA, TOPIC, 0, 10)).toEqual([]);
		await log.append(ADA, event(2));
		expect((await log.read(ADA, TOPIC, 0, 10)).map((e) => e.seq)).toEqual([2]);
	}, 20_000);

	describeWith(!!POSTGRES)("with PostgreSQL heads", () => {
		let db: Database;
		let outbox: Outbox;
		beforeAll(async () => {
			db = await startPostgres();
			outbox = new Outbox(db.admin);
		});
		afterAll(() => db?.stop());

		it("takes heads and the snapshot cursor from live_stream_heads, so a restarted log still resumes a snapshot's cursor", async () => {
			await reset(db.admin);
			outbox.reset();
			const withPg = await JetStreamEventLog.connect(server.url, { pool: db.pool });
			try {
				const projector = new Projector(db.pool, { log: withPg });
				for (let id = 1; id <= 3; id++) await outbox.entry(P1, ADA, C1, assistant(id, `m${id}`));
				await projector.drain(ADA, P1);
				expect((await withPg.read(ADA, TOPIC, 0, 10)).map((e) => e.cursor.commitSeq)).toEqual([1n, 2n, 3n]);
				const snapshot = await transcriptPage(db.pool, ADA, C1);
				expect(snapshot.liveCursor).toBe(`${P1}:1:3`);
				// NATS restarts empty: PostgreSQL's heads still answer.
				await withPg.clearOwner(ADA);
				expect(await withPg.bounds(ADA, TOPIC)).toEqual({ head: 3, min: null });
				expect(Object.fromEntries(await withPg.heads(ADA, [TOPIC]))).toEqual({ [TOPIC]: 3 });
				expect(await withPg.resolve(ADA, TOPIC, { partitionId: P1, projectionVersion: 1, commitSeq: 3n })).toEqual({ seq: 3 });
				expect(await withPg.resolve(ADA, TOPIC, { partitionId: P1, projectionVersion: 1, commitSeq: 1n })).toEqual({ missing: "expired" });
				expect(await withPg.resolve(ADA, TOPIC, { partitionId: P1, projectionVersion: 2, commitSeq: 1n })).toEqual({ missing: "projection_version" });
			} finally {
				await withPg.close();
			}
		});
	});
});
