/**
 * Live's replayable event log, behind one interface. PostgreSQL no longer stores the events (the old
 * `live_event_log` grew without bound and duplicated every projected payload); it keeps only each topic's dense
 * head and the cursor of its newest event (`pim_projection.live_stream_heads`), written in the projection's own
 * transaction. The events themselves sit in a bounded log: NATS JetStream in a deployment (see jetstream-log.ts),
 * memory otherwise. A cursor that has fallen out of the bounded log resolves to `{ missing: "expired" }`, and the
 * hub tells the client to take a snapshot from PostgreSQL.
 */
import type { PartitionId } from "@pim/contracts/identity";
import type { ProjectionCursor } from "@pim/contracts/live-seam";
import type { Pool } from "pg";
import type { LiveEvent } from "../contracts.ts";
import { withOwner } from "../owner-tx.ts";

export type Resolved = { seq: number } | { missing: "projection_version" | "expired" };

export interface EventLog {
	/** Records a committed event after its projection transaction committed. Idempotent for an event already recorded. */
	append(ownerId: string, event: LiveEvent): Promise<void>;
	/** The newest seq of a topic (0 when it has none) and the oldest seq still replayable (null when none is). */
	bounds(ownerId: string, topic: string): Promise<{ head: number; min: number | null }>;
	/** Events of a topic with `seq > after`, oldest first, at most `limit`. */
	read(ownerId: string, topic: string, after: number, limit: number): Promise<LiveEvent[]>;
	/** The newest seq of each of the topics that have events. */
	heads(ownerId: string, topics: string[]): Promise<Map<string, number>>;
	/** Where a client's cursor is in a topic: its event's seq, or why there is none. */
	resolve(ownerId: string, topic: string, cursor: ProjectionCursor): Promise<Resolved>;
	/** Forgets everything of one owner (a rebuild starts the owner's seqs again). */
	clearOwner?(ownerId: string): Promise<void>;
	/** True for a log private to one process that cannot see the projector's appends: the hub then records the inline rows of the hints it hears. */
	readonly learnsFromHints?: boolean;
	close?(): Promise<void>;
}

/** What PostgreSQL knows of a topic: its head and the cursor of its newest event. */
export type HeadRow = { seq: number; cursor: ProjectionCursor | null };

/** Reads of `live_stream_heads`, as one owner (row-level security keeps another owner's rows out). */
export class StreamHeads {
	readonly #pool: Pool;

	constructor(pool: Pool) {
		this.#pool = pool;
	}

	row(ownerId: string, topic: string): Promise<HeadRow | null> {
		return withOwner(this.#pool, ownerId, async (client) => {
			const { rows } = await client.query<{ head_seq: string; partition_id: string | null; projection_version: number | null; commit_seq: string | null }>(
				"SELECT head_seq, partition_id, projection_version, commit_seq FROM pim_projection.live_stream_heads WHERE owner_id = $1 AND topic = $2",
				[ownerId, topic],
			);
			const row = rows[0];
			if (!row) return null;
			const cursor = row.partition_id === null || row.projection_version === null || row.commit_seq === null ? null : { partitionId: row.partition_id as PartitionId, projectionVersion: row.projection_version, commitSeq: BigInt(row.commit_seq) };
			return { seq: Number(row.head_seq), cursor };
		});
	}

	heads(ownerId: string, topics: string[]): Promise<Map<string, number>> {
		return withOwner(this.#pool, ownerId, async (client) => {
			const { rows } = await client.query<{ topic: string; head_seq: string }>("SELECT topic, head_seq FROM pim_projection.live_stream_heads WHERE owner_id = $1 AND topic = ANY($2)", [ownerId, topics]);
			return new Map(rows.map((row) => [row.topic, Number(row.head_seq)]));
		});
	}
}

const sameCursor = (a: ProjectionCursor, b: ProjectionCursor) => a.partitionId === b.partitionId && a.projectionVersion === b.projectionVersion && a.commitSeq === b.commitSeq;

/**
 * Resolves a cursor against the events a log still holds and, when PostgreSQL is consulted, the topic's head row:
 * the head row's cursor is always resolvable (it is the topic's newest event), even after the log restarted empty,
 * which is what lets a client that took a snapshot resume from it.
 */
export function resolveCursor(events: readonly LiveEvent[], head: HeadRow | null, cursor: ProjectionCursor): Resolved {
	const exact = events.find((event) => sameCursor(event.cursor, cursor));
	if (exact) return { seq: exact.seq };
	if (head?.cursor && sameCursor(head.cursor, cursor)) return { seq: head.seq };
	// A cursor of another projection version of this partition: the views were rebuilt since.
	const other = events.some((event) => event.cursor.partitionId === cursor.partitionId && event.cursor.projectionVersion !== cursor.projectionVersion) || (head?.cursor?.partitionId === cursor.partitionId && head.cursor.projectionVersion !== cursor.projectionVersion);
	return { missing: other ? "projection_version" : "expired" };
}

export type MemoryEventLogOptions = {
	/** When given, heads (and `bounds().head`) are PostgreSQL's, which stay authoritative across restarts of this process. */
	pool?: Pool;
	maxEventsPerTopic?: number;
	maxAgeMs?: number;
	/** The most bytes of event data held across all topics. */
	maxBytes?: number;
	now?: () => number;
};

type Held = { event: LiveEvent; bytes: number; at: number };
type Topic = { held: Held[]; head: number };

const keyOf = (ownerId: string, topic: string) => `${ownerId}\u0000${topic}`;

/** A bounded in-process log: for Zero-VM, quickstart, workerd and tests, where there is no NATS. */
export class MemoryEventLog implements EventLog {
	readonly learnsFromHints = true;
	readonly #topics = new Map<string, Topic>();
	readonly #heads: StreamHeads | undefined;
	readonly #maxEvents: number;
	readonly #maxAge: number;
	readonly #maxBytes: number;
	readonly #now: () => number;
	#bytes = 0;

	constructor(options: MemoryEventLogOptions = {}) {
		this.#heads = options.pool ? new StreamHeads(options.pool) : undefined;
		this.#maxEvents = options.maxEventsPerTopic ?? 500;
		this.#maxAge = options.maxAgeMs ?? 3_600_000;
		this.#maxBytes = options.maxBytes ?? 64 * 1_048_576;
		this.#now = options.now ?? Date.now;
	}

	/** Bytes of event data currently held. */
	get bytes(): number {
		return this.#bytes;
	}

	#drop(topic: Topic, count: number): void {
		for (const gone of topic.held.splice(0, count)) this.#bytes -= gone.bytes;
	}

	#expire(topic: Topic): void {
		const cutoff = this.#now() - this.#maxAge;
		let old = 0;
		while (old < topic.held.length && topic.held[old]!.at < cutoff) old++;
		if (old > 0) this.#drop(topic, old);
	}

	async append(ownerId: string, event: LiveEvent): Promise<void> {
		const key = keyOf(ownerId, event.topic);
		let topic = this.#topics.get(key);
		if (topic) this.#topics.delete(key);
		topic ??= { held: [], head: 0 };
		// Reinserted last, so the topics that least recently took an event are the first to give bytes back.
		this.#topics.set(key, topic);
		topic.head = Math.max(topic.head, event.seq);
		let at = topic.held.length;
		while (at > 0 && topic.held[at - 1]!.event.seq >= event.seq) {
			if (topic.held[at - 1]!.event.seq === event.seq) return;
			at--;
		}
		const bytes = JSON.stringify(event.data).length + 256;
		topic.held.splice(at, 0, { event, bytes, at: this.#now() });
		this.#bytes += bytes;
		this.#expire(topic);
		if (topic.held.length > this.#maxEvents) this.#drop(topic, topic.held.length - this.#maxEvents);
		// Over the global cap: the topic that least recently took an event gives up its oldest events first.
		if (this.#bytes > this.#maxBytes) {
			for (const other of this.#topics.values()) {
				while (this.#bytes > this.#maxBytes && other.held.length > 0) this.#drop(other, 1);
				if (this.#bytes <= this.#maxBytes) break;
			}
		}
	}

	#topic(ownerId: string, topic: string): Topic | undefined {
		const found = this.#topics.get(keyOf(ownerId, topic));
		if (found) this.#expire(found);
		return found;
	}

	async bounds(ownerId: string, topic: string): Promise<{ head: number; min: number | null }> {
		// The topic is read after PostgreSQL answers, so it holds what was appended meanwhile, the first event included.
		const row = this.#heads ? await this.#heads.row(ownerId, topic) : null;
		const held = this.#topic(ownerId, topic);
		const head = this.#heads ? (row?.seq ?? 0) : (held?.head ?? 0);
		return { head, min: held?.held[0]?.event.seq ?? null };
	}

	async read(ownerId: string, topic: string, after: number, limit: number): Promise<LiveEvent[]> {
		const held = this.#topic(ownerId, topic);
		if (!held) return [];
		return held.held.filter((entry) => entry.event.seq > after).slice(0, limit).map((entry) => entry.event);
	}

	async heads(ownerId: string, topics: string[]): Promise<Map<string, number>> {
		if (this.#heads) return this.#heads.heads(ownerId, topics);
		const heads = new Map<string, number>();
		for (const topic of topics) {
			const held = this.#topics.get(keyOf(ownerId, topic));
			if (held && held.head > 0) heads.set(topic, held.head);
		}
		return heads;
	}

	async resolve(ownerId: string, topic: string, cursor: ProjectionCursor): Promise<Resolved> {
		// As in `bounds`: the events are taken after PostgreSQL answers.
		const head = this.#heads ? await this.#heads.row(ownerId, topic) : null;
		const held = this.#topic(ownerId, topic);
		return resolveCursor(held?.held.map((entry) => entry.event) ?? [], head, cursor);
	}

	async clearOwner(ownerId: string): Promise<void> {
		const prefix = `${ownerId}\u0000`;
		for (const [key, topic] of [...this.#topics]) {
			if (!key.startsWith(prefix)) continue;
			this.#drop(topic, topic.held.length);
			this.#topics.delete(key);
		}
	}
}
