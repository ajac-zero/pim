/**
 * Live's event log on NATS JetStream: one bounded, memory-backed stream (`PIM_LIVE`) holding the newest events of
 * every topic, one subject per (owner, topic). It is a cache of what PostgreSQL's projections already say, never
 * a source of truth: nothing is persisted, so a NATS restart or an event older than the retention simply makes a
 * cursor unresolvable, and the hub sends the client to a PostgreSQL snapshot.
 *
 * `live_stream_heads` in PostgreSQL stays the authority on each topic's head and newest cursor (written in the
 * projection's transaction), so `heads` and `bounds().head` are right even when this log is empty or behind.
 *
 * Reads use direct get (`next_by_subj`), which every JetStream server since 2.9 answers.
 */
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { DiscardPolicy, jetstream, type JetStreamClient, type JetStreamManager, jetstreamManager, RetentionPolicy, StorageType, type StoredMsg } from "@nats-io/jetstream";
import type { PartitionId } from "@pim/contracts/identity";
import type { ProjectionCursor } from "@pim/contracts/live-seam";
import type { Pool } from "pg";
import type { LiveEvent } from "../contracts.ts";
import { type EventLog, type HeadRow, type Resolved, StreamHeads, resolveCursor } from "./log-store.ts";

export const LIVE_STREAM = "PIM_LIVE";
export const LIVE_SUBJECT_ROOT = "pim.live.evt";
export const MAX_EVENTS_PER_TOPIC = 500;
const MAX_AGE_NANOS = 3_600_000_000_000;
/** How long one JetStream request may take: short, so a lost stream is noticed and recreated quickly. */
const REQUEST_TIMEOUT_MS = 1_500;
const MAX_BYTES = 128 * 1_048_576;

/** A subject token for any text: bytes outside `[A-Za-z0-9_-]` become `%HH`, so `.`, `*`, `>`, spaces and `%` itself never reach NATS as syntax and the mapping is injective. */
export function encodeToken(text: string): string {
	let out = "";
	for (const byte of new TextEncoder().encode(text)) {
		const ch = String.fromCharCode(byte);
		out += /[A-Za-z0-9_-]/.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
	}
	return out || "%";
}

export const ownerSubject = (ownerId: string) => `${LIVE_SUBJECT_ROOT}.${encodeToken(ownerId)}`;
export const topicSubject = (ownerId: string, topic: string) => `${ownerSubject(ownerId)}.${encodeToken(topic)}`;

type Wire = { topic: string; seq: number; cursor: { partitionId: string; projectionVersion: number; commitSeq: string }; kind: string; replaceableKey: string | null; data: unknown };

const toWire = (event: LiveEvent): Wire => ({ topic: event.topic, seq: event.seq, cursor: { partitionId: event.cursor.partitionId, projectionVersion: event.cursor.projectionVersion, commitSeq: event.cursor.commitSeq.toString() }, kind: event.kind, replaceableKey: event.replaceableKey, data: event.data });
const fromWire = (wire: Wire): LiveEvent => ({ topic: wire.topic, seq: wire.seq, cursor: { partitionId: wire.cursor.partitionId as PartitionId, projectionVersion: wire.cursor.projectionVersion, commitSeq: BigInt(wire.cursor.commitSeq) }, kind: wire.kind, replaceableKey: wire.replaceableKey, data: wire.data as LiveEvent["data"] });

export type JetStreamEventLogOptions = {
	/** When given, heads and `bounds().head` come from `live_stream_heads`, which survives a restart of NATS. */
	pool?: Pool;
	/** Called with what could not be done, instead of throwing: the log is best effort. */
	warn?: (message: string, error: unknown) => void;
};

type Stored = { streamSeq: number; event: LiveEvent };
const KNOWN_LIMIT = 10_000;

/** Events in seq order, one per seq (the latest append of a seq wins). */
const uniqueBySeq = (events: LiveEvent[]): LiveEvent[] => [...new Map(events.map((event) => [event.seq, event])).values()].sort((a, b) => a.seq - b.seq);

const isMissingStream = (error: unknown): boolean => {
	const text = `${(error as { name?: string })?.name ?? ""} ${(error as { message?: string })?.message ?? ""}`.toLowerCase();
	// A server that lost the stream answers a direct get with no responders, a 503, "stream not found", or (while it reconnects or before the stream is back) not at all.
	return text.includes("no responders") || text.includes("stream not found") || text.includes("noresponders") || text.includes("timeout") || text.includes("503") || text.includes("not found") || text.includes("connection");
};

export class JetStreamEventLog implements EventLog {
	readonly #nc: NatsConnection;
	readonly #owned: boolean;
	readonly #js: JetStreamClient;
	readonly #heads: StreamHeads | undefined;
	readonly #warn: (message: string, error: unknown) => void;
	#ready: Promise<JetStreamManager> | null = null;
	/** The newest event this process saw per subject and where it sits in the stream, so a read after it starts there rather than at the beginning. */
	readonly #known = new Map<string, Stored>();

	constructor(nc: NatsConnection, options: JetStreamEventLogOptions & { owned?: boolean } = {}) {
		this.#nc = nc;
		this.#owned = options.owned ?? false;
		this.#js = jetstream(nc, { timeout: REQUEST_TIMEOUT_MS });
		this.#heads = options.pool ? new StreamHeads(options.pool) : undefined;
		this.#warn = options.warn ?? ((message, error) => console.warn(`[live] ${message}`, error instanceof Error ? error.message : error));
	}

	/** Connects to NATS and makes sure the stream exists; a NATS that is not up yet is waited for (the stream is ensured again on first use). */
	static async connect(servers: string | string[], options: JetStreamEventLogOptions = {}): Promise<JetStreamEventLog> {
		const log = new JetStreamEventLog(await connect({ servers, maxReconnectAttempts: -1, reconnectTimeWait: 250 }), { ...options, owned: true });
		await log.ensureStream().catch((error) => log.#warn("could not ensure the JetStream stream yet", error));
		return log;
	}

	/** Creates the stream, or brings an existing one to this configuration: safe to call from every replica. */
	ensureStream(): Promise<JetStreamManager> {
		this.#ready ??= (async () => {
			const manager = await jetstreamManager(this.#nc, { timeout: REQUEST_TIMEOUT_MS });
			const config = { subjects: [`${LIVE_SUBJECT_ROOT}.>`], max_age: MAX_AGE_NANOS, max_bytes: MAX_BYTES, max_msgs_per_subject: MAX_EVENTS_PER_TOPIC, discard: DiscardPolicy.Old, allow_direct: true };
			let exists = true;
			try {
				await manager.streams.info(LIVE_STREAM);
			} catch (error) {
				if (!/not found/i.test(String((error as Error)?.message))) throw error;
				exists = false;
			}
			if (exists) await manager.streams.update(LIVE_STREAM, config);
			else {
				try {
					await manager.streams.add({ name: LIVE_STREAM, retention: RetentionPolicy.Limits, storage: StorageType.Memory, num_replicas: 1, ...config });
				} catch (error) {
					// Another replica created it first: bring it to this configuration.
					if (!/already|in use/i.test(String((error as Error)?.message))) throw error;
					await manager.streams.update(LIVE_STREAM, config);
				}
			}
			return manager;
		})().catch((error) => {
			this.#ready = null;
			throw error;
		});
		return this.#ready;
	}

	/** Runs a JetStream call, ensuring the stream first and again (a few times, briefly apart) if the server lost it: a NATS restart empties a memory stream. */
	async #run<T>(task: (manager: JetStreamManager) => Promise<T>): Promise<T> {
		for (let attempt = 1; ; attempt++) {
			try {
				return await task(await this.ensureStream());
			} catch (error) {
				if (attempt >= 3 || !isMissingStream(error)) throw error;
				this.#ready = null;
				await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
			}
		}
	}

	#remember(subject: string, stored: Stored): void {
		const known = this.#known.get(subject);
		if (known && known.event.seq >= stored.event.seq) return;
		this.#known.delete(subject);
		this.#known.set(subject, stored);
		if (this.#known.size > KNOWN_LIMIT) this.#known.delete(this.#known.keys().next().value!);
	}

	/** No `Nats-Msg-Id`: JetStream would drop, for two minutes, an event a rebuild projects again with the cursor it had. A duplicate append is harmless instead, because reads keep one event per seq. */
	async append(ownerId: string, event: LiveEvent): Promise<void> {
		const subject = topicSubject(ownerId, event.topic);
		const ack = await this.#run(async () => this.#js.publish(subject, JSON.stringify(toWire(event)), { timeout: 5_000 }));
		this.#remember(subject, { streamSeq: ack.seq, event });
	}

	/** Every event of a subject from stream position `from` on, in stream order. */
	async #scan(subject: string, from: number, limit: number): Promise<Stored[]> {
		return this.#run(async (manager) => {
			const out: Stored[] = [];
			let seq = from;
			while (out.length < limit) {
				const msg: StoredMsg | null = await manager.direct.getMessage(LIVE_STREAM, { next_by_subj: subject, seq });
				if (!msg) break;
				out.push({ streamSeq: msg.seq, event: fromWire(msg.json<Wire>()) });
				seq = msg.seq + 1;
			}
			return out;
		});
	}

	async #last(subject: string): Promise<Stored | null> {
		return this.#run(async (manager) => {
			const msg = await manager.direct.getMessage(LIVE_STREAM, { last_by_subj: subject });
			return msg ? { streamSeq: msg.seq, event: fromWire(msg.json<Wire>()) } : null;
		});
	}

	/** Events of a topic in seq order (a late append can sit after a later seq in the stream). */
	async #all(ownerId: string, topic: string): Promise<LiveEvent[]> {
		const subject = topicSubject(ownerId, topic);
		const stored = await this.#scan(subject, 0, MAX_EVENTS_PER_TOPIC + 8);
		const last = stored[stored.length - 1];
		if (last) this.#remember(subject, last);
		return uniqueBySeq(stored.map((s) => s.event));
	}

	async bounds(ownerId: string, topic: string): Promise<{ head: number; min: number | null }> {
		const events = await this.#all(ownerId, topic);
		const head = this.#heads ? ((await this.#heads.row(ownerId, topic))?.seq ?? 0) : (events[events.length - 1]?.seq ?? 0);
		return { head, min: events[0]?.seq ?? null };
	}

	async read(ownerId: string, topic: string, after: number, limit: number): Promise<LiveEvent[]> {
		const subject = topicSubject(ownerId, topic);
		const known = this.#known.get(subject);
		// Resume right behind the last event a read of this process ended on; otherwise read the whole (bounded) subject.
		const from = known && known.event.seq === after ? known.streamSeq + 1 : 0;
		const stored = await this.#scan(subject, from, from === 0 ? MAX_EVENTS_PER_TOPIC + 8 : limit + 8);
		const events = uniqueBySeq(stored.filter((s) => s.event.seq > after).map((s) => s.event)).slice(0, limit);
		const end = stored.findLast((s) => s.event.seq === events[events.length - 1]?.seq);
		if (end) this.#remember(subject, end);
		return events;
	}

	async heads(ownerId: string, topics: string[]): Promise<Map<string, number>> {
		if (this.#heads) return this.#heads.heads(ownerId, topics);
		const heads = new Map<string, number>();
		for (const topic of topics) {
			const last = await this.#last(topicSubject(ownerId, topic));
			if (last) heads.set(topic, last.event.seq);
		}
		return heads;
	}

	async resolve(ownerId: string, topic: string, cursor: ProjectionCursor): Promise<Resolved> {
		const head: HeadRow | null = this.#heads ? await this.#heads.row(ownerId, topic) : null;
		// The usual reconnect, a client at the head: PostgreSQL answers it without reading the stream.
		if (head?.cursor && head.cursor.partitionId === cursor.partitionId && head.cursor.projectionVersion === cursor.projectionVersion && head.cursor.commitSeq === cursor.commitSeq) return { seq: head.seq };
		return resolveCursor(await this.#all(ownerId, topic), head, cursor);
	}

	async clearOwner(ownerId: string): Promise<void> {
		const filter = `${ownerSubject(ownerId)}.>`;
		await this.#run((manager) => manager.streams.purge(LIVE_STREAM, { filter }));
		const prefix = `${ownerSubject(ownerId)}.`;
		for (const subject of [...this.#known.keys()]) if (subject.startsWith(prefix)) this.#known.delete(subject);
	}

	async close(): Promise<void> {
		this.#known.clear();
		if (this.#owned) await this.#nc.drain().catch(() => undefined);
	}
}
