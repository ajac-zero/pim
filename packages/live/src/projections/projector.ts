/**
 * Idempotent projection of committed runtime truth into the read models, and (after each commit) the live event log.
 *
 * The projector reads `pim_runtime.runtime_outbox` (one `RuntimeOutboxEvent` per commit, `commitSeq` gapless per
 * partition) and writes only `pim_projection`. It has no handle on tools, models or billing, so replaying history
 * cannot repeat an effect. Each commit is applied in one transaction, as its owner, guarded by
 * `(partition_id, commit_seq, projection_version)`: applying it twice, or from two projector processes, changes
 * nothing the second time. A commit is applied only when it is the next one of its partition; a gap waits (and
 * shows as lag) rather than being skipped.
 */
import type { JsonValue } from "@earendil-works/pi-ai";
import { projectEntries, withProvenance } from "@pim/shared/transcript";
import { type PulseHintRow, serializeCursor } from "@pim/contracts/live-seam";
import type { PoolClient, Pool } from "pg";
import { type LiveEvent, type OutboxPayloads, type OwnerId, type RuntimeOutboxEvent, SIDEBAR_TOPIC, PROJECTED_KINDS, chatTopic, codingTopic } from "../contracts.ts";
import { withOwner } from "../owner-tx.ts";
import { type CommitUnit, type OutboxSource, tableOutboxSource } from "./outbox-source.ts";
import { type EventLog, MemoryEventLog } from "../server/log-store.ts";
import type { Pulse } from "../server/pulse.ts";

/** Inline row payload cap on Pulse hints: larger rows fall back to a PostgreSQL read in LiveHub. */
const MAX_INLINE_PULSE_BYTES = 65_536;
const TABLES = ["projection_watermarks", "projection_applied", "chat_transcript_projection", "chat_fork_links", "sidebar_session_projection", "coding_thread_projection", "live_stream_heads"];

export type ProjectorOptions = {
	/** Announces new events after they commit. Optional: a Live service finds them in PostgreSQL either way. */
	pulse?: Pulse;
	/** Where emitted events go after their transaction commits: what Live replays. PostgreSQL keeps only each topic's head and newest cursor. Default: a memory log of this projector's own, which only a test reads. */
	log?: EventLog;
	/** Project only this owner's commits; unset projects any owner's, as a shared projector does. A per-owner shard (a Worker `RunnerDO` for one owner) sets it so its drains never project another owner's commits. */
	ownerId?: string;
	/** The projection's version: the outbox events it projects are those stamped with it. Bumped when a projection's logic changes. */
	projectionVersion?: number;
	/** Where committed runtime truth is read from. Default: the rows of `pim_runtime.runtime_outbox` taken as Live's events. */
	source?: OutboxSource;
	now?: () => number;
};

/** How long a partition waits after its first failed commit, doubling with each further failure up to the cap. */
export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;

export const backoffDelay = (attempts: number): number => Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));

export type Lag = { ownerId: string; partitionId: string; maxCommitSeq: number; projectedSeq: number; lagCommits: number; oldestUnprojectedAgeMs: number };

type Emitted = { kind: string; data: JsonValue; replaceableKey: string | null };

const num = (value: string | number | null | undefined) => (value === null || value === undefined ? 0 : Number(value));

/**
 * `value` without U+0000, which PostgreSQL's text and jsonb refuse. The runtime keeps records as text that may hold one, such as a tool's dump of a
 * PDF; projecting it as is would fail that commit on every attempt and leave its partition's chats frozen.
 */
function withoutNul(value: unknown): unknown {
	if (typeof value === "string") return value.includes("\u0000") ? value.replaceAll("\u0000", "") : value;
	if (Array.isArray(value)) return value.map(withoutNul);
	if (typeof value === "object" && value !== null && !(value instanceof Date)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [withoutNul(k), withoutNul(v)]));
	return value;
}

export class Projector {
	readonly version: number;
	readonly #pool: Pool;
	readonly #pulse: Pulse | undefined;
	readonly #events: EventLog;
	readonly #source: OutboxSource;
	readonly #now: () => number;
	readonly #ownerId: string | undefined;
	/** Partitions whose last commits failed: consecutive failures and when `drainAll` may try again. A success clears the entry. */
	readonly #backoff = new Map<string, { attempts: number; retryAt: number }>();
	/** The commit each partition is applying, so a failure can say which one. */
	readonly #applying = new Map<string, bigint>();

	constructor(pool: Pool, options: ProjectorOptions = {}) {
		this.#pool = pool;
		this.#pulse = options.pulse;
		this.#events = options.log ?? new MemoryEventLog({ pool });
		this.version = options.projectionVersion ?? 1;
		this.#source = options.source ?? tableOutboxSource(pool);
		this.#now = options.now ?? Date.now;
		this.#ownerId = options.ownerId;
	}

	/** Whether this projector may project `ownerId`'s commits: always when unscoped, only its own owner when scoped. */
	#inScope(ownerId: string): boolean {
		return this.#ownerId === undefined || this.#ownerId === ownerId;
	}

	/** Projects the commits of one partition after its watermark, in order, until the source has none next; how many were applied. */
	async drain(ownerId: string, partitionId: string, batch = 200, knownMark?: number): Promise<number> {
		if (!this.#inScope(ownerId)) return 0;
		let applied = 0;
		let nextKnownMark = knownMark;
		for (;;) {
			const mark =
				nextKnownMark !== undefined
					? nextKnownMark
					: await withOwner(this.#pool, ownerId, async (client) => {
						const marked = await client.query<{ projected_seq: string }>("SELECT projected_seq FROM pim_projection.projection_watermarks WHERE partition_id = $1 AND projection_version = $2", [partitionId, this.version]);
						return num(marked.rows[0]?.projected_seq);
					});
			nextKnownMark = undefined;
			const commits = await this.#source.commitsAfter(ownerId, partitionId, this.version, mark, batch);
			let expected = mark;
			for (const commit of commits) {
				// Gapless: the next commit is the next number. A hole is a commit not visible yet; it is waited for.
				if (Number(commit.commitSeq) !== expected + 1) return applied;
				this.#applying.set(partitionId, commit.commitSeq);
				const status = await this.#applyCommit(ownerId, partitionId, commit, expected);
				this.#applying.delete(partitionId);
				if (status === "reset") return applied;
				if (status === "applied") applied++;
				expected++;
			}
			if (commits.length < batch) return applied;
		}
	}

	/**
	 * The partitions whose newest commit is past their watermark: one query for the heads and one per owner for the watermarks,
	 * so a pass over a database a round trip away costs a few queries when nothing is new, not several transactions for each partition ever made.
	 * A partition with no watermark (never projected, or reset by a rebuild) counts as due at sequence zero.
	 */
	async #partitionsDue(): Promise<{ ownerId: string; partitionId: string; mark: number }[]> {
		const heads = (await this.#source.heads(this.version)).filter((head) => this.#inScope(head.ownerId));
		const marks = new Map<string, number>();
		for (const ownerId of new Set(heads.map((head) => head.ownerId))) {
			await withOwner(this.#pool, ownerId, async (client) => {
				const rows = await client.query<{ partition_id: string; projected_seq: string }>("SELECT partition_id, projected_seq FROM pim_projection.projection_watermarks WHERE projection_version = $1", [this.version]);
				for (const row of rows.rows) marks.set(row.partition_id, num(row.projected_seq));
			});
		}
		return heads
			.map(({ ownerId, partitionId, maxSeq }) => ({ ownerId, partitionId, maxSeq, mark: marks.get(partitionId) ?? 0 }))
			.filter((head) => head.maxSeq > head.mark)
			.map(({ ownerId, partitionId, mark }) => ({ ownerId, partitionId, mark }));
	}

	/**
	 * Projects every partition the source has commits for. A partition that fails waits for the next pass without holding back the others, whose failures are thrown together after them;
	 * it is then left alone for a bounded, doubling time (1s up to 60s), so a commit that cannot be applied is not retried in a tight loop. Its first success ends the wait.
	 */
	async drainAll(): Promise<number> {
		let applied = 0;
		const failures: unknown[] = [];
		for (const { ownerId, partitionId, mark } of await this.#partitionsDue()) {
			const waiting = this.#backoff.get(partitionId);
			if (waiting && this.#now() < waiting.retryAt) continue;
			try {
				applied += await this.drain(ownerId, partitionId, 200, mark);
				this.#backoff.delete(partitionId);
			} catch (error) {
				const attempts = (waiting?.attempts ?? 0) + 1;
				const retryAt = this.#now() + backoffDelay(attempts);
				this.#backoff.set(partitionId, { attempts, retryAt });
				console.warn(JSON.stringify({ level: "warn", msg: "projector: partition commit failed, backing off", partitionId, commitSeq: String(this.#applying.get(partitionId) ?? mark + 1), attempts, nextRetryAt: new Date(retryAt).toISOString(), error: error instanceof Error ? error.message : String(error) }));
				this.#applying.delete(partitionId);
				failures.push(error);
			}
		}
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) throw new AggregateError(failures, `${failures.length} partitions could not be projected`);
		return applied;
	}

	/** Applies one event as a commit of its own; false when it was applied before or is not one Live projects. */
	async apply(event: RuntimeOutboxEvent): Promise<boolean> {
		if (!this.#inScope(event.ownerId)) return false;
		return (await this.#applyCommit(event.ownerId, event.partitionId, { commitSeq: event.commitSeq, committedAt: new Date(event.committedAt), events: [event] }, null)) === "applied";
	}

	/** Applies every event of a commit in one transaction; reports whether it was applied, skipped as already applied, or stopped because a rebuild reset the watermark behind `expectedPredecessor`. */
	async #applyCommit(ownerId: string, partitionId: string, commit: CommitUnit, expectedPredecessor: number | null): Promise<"applied" | "skipped" | "reset"> {
		const events = commit.events.filter((event) => event.projectionVersion === this.version);
		if (events.length === 0 && commit.events.length > 0) return "skipped";
		const hints: { topic: string; cursor: string; row?: PulseHintRow; event: LiveEvent }[] = [];
		const status = await withOwner(this.#pool, ownerId, async (client) => {
			// Serialize against an owner-wide rebuild (exclusive) while letting partitions of the same owner project concurrently (shared).
			await client.query("SELECT pg_advisory_xact_lock_shared(hashtext('pim_projection'), hashtext($1))", [ownerId]);
			// One projector at a time per partition: the watermark row is the lock. If draining a commit whose predecessor must already be projected and a rebuild cleared the partition, stop the stale batch without recreating a zero watermark.
			let mark = await client.query<{ projected_seq: string }>("SELECT projected_seq FROM pim_projection.projection_watermarks WHERE partition_id = $1 AND projection_version = $2 FOR UPDATE", [partitionId, this.version]);
			if (mark.rowCount === 0) {
				if (expectedPredecessor !== null && expectedPredecessor > 0) return "reset" as const;
				await client.query("INSERT INTO pim_projection.projection_watermarks (owner_id, partition_id, projection_version) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [ownerId, partitionId, this.version]);
				mark = await client.query<{ projected_seq: string }>("SELECT projected_seq FROM pim_projection.projection_watermarks WHERE partition_id = $1 AND projection_version = $2 FOR UPDATE", [partitionId, this.version]);
			}
			if (expectedPredecessor !== null && num(mark.rows[0]?.projected_seq) < expectedPredecessor) return "reset" as const;
			const fresh = await client.query("INSERT INTO pim_projection.projection_applied (owner_id, partition_id, commit_seq, projection_version) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [ownerId, partitionId, commit.commitSeq.toString(), this.version]);
			if (fresh.rowCount === 0) return "skipped" as const;
			// A commit has one cursor, so a topic gets one row per commit: several events for it fold into a batch.
			const emitted = new Map<string, Emitted[]>();
			for (const event of events) if (PROJECTED_KINDS.includes(event.eventKind)) await this.#project(client, { ...event, payload: withoutNul(event.payload) as RuntimeOutboxEvent["payload"] }, emitted);
			for (const [topic, list] of emitted) hints.push(await this.#log(client, ownerId, partitionId, commit.commitSeq, topic, list));
			await client.query("UPDATE pim_projection.projection_watermarks SET projected_seq = greatest(projected_seq, $3), updated_at = now() WHERE partition_id = $1 AND projection_version = $2", [partitionId, this.version, commit.commitSeq.toString()]);
			return "applied" as const;
		});
		if (status === "applied" && hints.length > 0) {
			// After the commit, before the hint: the log is a bounded cache of what PostgreSQL committed. If it cannot be written now, the commit stands and clients that miss the event take a snapshot.
			await Promise.all(hints.map(({ event }) => this.#events.append(ownerId, event).catch((error) => console.warn(`[live] could not append ${event.topic}#${event.seq} to the event log; clients will resync from snapshots`, error instanceof Error ? error.message : error))));
		}
		// Only a hint: if this is lost, Live finds the events in the log, or takes a snapshot.
		if (status === "applied" && this.#pulse && hints.length > 0) {
			await Promise.all(hints.map(({ topic, cursor, row }) => this.#pulse!.publish(topic, { ownerId: ownerId as OwnerId, cursor, ...(row ? { row } : {}) }).catch(() => {})));
		}
		return status;
	}

	async #project(client: PoolClient, event: RuntimeOutboxEvent, emitted: Map<string, Emitted[]>): Promise<void> {
		const { ownerId, partitionId, commitSeq } = event;
		const version = this.version;
		const seq = commitSeq.toString();
		const emit = async (topic: string, kind: string, data: JsonValue, replaceableKey: string | null) => {
			const list = emitted.get(topic) ?? [];
			list.push({ kind, data, replaceableKey });
			emitted.set(topic, list);
		};
		switch (event.eventKind) {
			case "chat.entry": {
				const payload = event.payload as OutboxPayloads["chat.entry"];
				const stream = payload.stream ?? "chat";
				const id = stream === "chat" ? event.publicChatId : (payload.threadId ?? event.publicChatId);
				const partial = payload.partial === true;
				// A final message takes the place of the partial that showed it while it streamed.
				if (payload.replaces !== undefined) await client.query("DELETE FROM pim_projection.chat_transcript_projection WHERE owner_id = $1 AND stream_kind = $2 AND chat_id = $3 AND entry_id = $4 AND partial", [ownerId, stream, id, payload.replaces]);
				for (const projected of payload.message ? [payload.message] : projectEntries([payload.entry!])) {
					const message = withProvenance(projected, payload.provenance, payload.replyProvenance);
					await client.query(
						`INSERT INTO pim_projection.chat_transcript_projection (owner_id, stream_kind, chat_id, entry_id, position, partial, message, partition_id, commit_seq, projection_version)
						 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
						 ON CONFLICT (owner_id, stream_kind, chat_id, entry_id) DO UPDATE SET partial = excluded.partial, message = excluded.message, partition_id = excluded.partition_id, commit_seq = excluded.commit_seq, projection_version = excluded.projection_version
						 WHERE chat_transcript_projection.commit_seq <= excluded.commit_seq`,
						[ownerId, stream, id, message.id, payload.position ?? Number(message.id), partial, JSON.stringify(message), partitionId, seq, version],
					);
					// Streaming partials of one message replace each other; the committed message is canonical.
					await emit(stream === "chat" ? chatTopic(id) : codingTopic(id), partial ? "message.partial" : "message", { message, partial, ...(payload.replaces === undefined ? {} : { replaces: payload.replaces }) } as unknown as JsonValue, partial ? `entry:${message.id}` : null);
				}
				// An entry that takes the chat back (a retry from a message) leaves later messages out: they are no longer in the transcript, and the chat's open apps are told which.
				const omitted = (payload.entry?.edits ?? []).flatMap((edit) => (edit.action === "omit" ? [String(edit.target)] : []));
				if (omitted.length > 0) {
					// Forks read their ancestors' rows, so while one depends on this chat the omitted rows are tombstoned with this commit instead of deleted.
					const forked = stream === "chat" && (await client.query("SELECT 1 FROM pim_projection.chat_fork_links WHERE owner_id = $1 AND parent_chat_id = $2 LIMIT 1", [ownerId, id])).rowCount! > 0;
					if (forked) await client.query("UPDATE pim_projection.chat_transcript_projection SET omitted_at_seq = coalesce(omitted_at_seq, $5::bigint) WHERE owner_id = $1 AND stream_kind = $2 AND chat_id = $3 AND entry_id = ANY($4::text[])", [ownerId, stream, id, omitted, seq]);
					else await client.query("DELETE FROM pim_projection.chat_transcript_projection WHERE owner_id = $1 AND stream_kind = $2 AND chat_id = $3 AND entry_id = ANY($4::text[])", [ownerId, stream, id, omitted]);
					// A fork's ancestors' entries are not its own rows: what it takes back of them is remembered on its link, which readers honour.
					if (stream === "chat") await client.query("UPDATE pim_projection.chat_fork_links SET omitted = (SELECT coalesce(array_agg(DISTINCT o), '{}') FROM unnest(omitted || $3::text[]) o) WHERE owner_id = $1 AND chat_id = $2", [ownerId, id, omitted]);
					await emit(stream === "chat" ? chatTopic(id) : codingTopic(id), "message.removed", { ids: omitted } as unknown as JsonValue, null);
				}
				return;
			}
			case "chat.fork": {
				const payload = event.payload as OutboxPayloads["chat.fork"];
				// Idempotent, and the entries it shows stay in the parent's rows.
				await client.query(
					`INSERT INTO pim_projection.chat_fork_links (owner_id, chat_id, parent_chat_id, parent_at, partition_id, commit_seq, projection_version)
					 VALUES ($1, $2, $3, $4, $5, $6, $7)
					 ON CONFLICT (owner_id, chat_id) DO UPDATE SET parent_chat_id = excluded.parent_chat_id, parent_at = excluded.parent_at, partition_id = excluded.partition_id, commit_seq = excluded.commit_seq, projection_version = excluded.projection_version
					 WHERE chat_fork_links.commit_seq <= excluded.commit_seq`,
					[ownerId, event.publicChatId, payload.parentChatId, payload.parentAt, partitionId, seq, version],
				);
				await emit(chatTopic(event.publicChatId), "chat.fork", { parentChatId: payload.parentChatId, parentAt: payload.parentAt } as unknown as JsonValue, "fork");
				return;
			}
			case "chat.deleted": {
				// The chat is gone: no sidebar line, no transcript, and every open client is told so it drops the chat at once instead of offering a ghost.
				await client.query("DELETE FROM pim_projection.sidebar_session_projection WHERE owner_id = $1 AND chat_id = $2", [ownerId, event.publicChatId]);
				await this.#dropTranscript(client, ownerId, event.publicChatId);
				await emit(SIDEBAR_TOPIC, "sidebar.deleted", { chatId: event.publicChatId } as unknown as JsonValue, `chat:${event.publicChatId}`);
				await emit(chatTopic(event.publicChatId), "chat.deleted", { chatId: event.publicChatId } as unknown as JsonValue, null);
				return;
			}
			case "chat.ui_state": {
				const payload = event.payload as OutboxPayloads["chat.ui_state"];
				const state = JSON.stringify({ [payload.block]: payload.state });
				const updated = await client.query("UPDATE pim_projection.chat_transcript_projection SET ui_state = ui_state || $4::jsonb WHERE owner_id = $1 AND stream_kind = 'chat' AND chat_id = $2 AND entry_id = $3", [ownerId, event.publicChatId, payload.entryId, state]);
				// A fork shows an ancestor's message: its state is its own, so that one row is copied into the fork and changed there.
				if (updated.rowCount === 0) {
					await client.query(
						`INSERT INTO pim_projection.chat_transcript_projection (owner_id, stream_kind, chat_id, entry_id, position, partial, message, ui_state, partition_id, commit_seq, projection_version)
						 SELECT $1, 'chat', $2, r.entry_id, r."position", r.partial, r.message, r.ui_state || $4::jsonb, $5, $6, $7 FROM pim_projection.chat_transcript_resolved($1, $2) r WHERE r.entry_id = $3
						 ON CONFLICT DO NOTHING`,
						[ownerId, event.publicChatId, payload.entryId, state, partitionId, seq, version],
					);
				}
				await emit(chatTopic(event.publicChatId), "ui_state", { entryId: payload.entryId, block: payload.block, state: payload.state }, `ui:${payload.entryId}:${payload.block}`);
				return;
			}
			case "chat.meta": {
				const p = event.payload as OutboxPayloads["chat.meta"];
				const { rows } = await client.query(
					`INSERT INTO pim_projection.sidebar_session_projection (owner_id, chat_id, title, busy, unread, stalled, updated_at, summary, partition_id, commit_seq, projection_version, queue)
					 VALUES ($1, $2, $3::text, coalesce($4::boolean, false), coalesce($5::boolean, false), coalesce($6::boolean, false), coalesce($7::bigint, 0), $8::jsonb, $9, $10, $11, coalesce($13::jsonb, '[]'::jsonb))
					 ON CONFLICT (owner_id, chat_id) DO UPDATE SET
					   title = CASE WHEN $12::boolean THEN excluded.title ELSE sidebar_session_projection.title END,
					   busy = coalesce($4::boolean, sidebar_session_projection.busy), unread = coalesce($5::boolean, sidebar_session_projection.unread), stalled = coalesce($6::boolean, sidebar_session_projection.stalled),
					   updated_at = greatest(sidebar_session_projection.updated_at, coalesce($7::bigint, 0)), summary = sidebar_session_projection.summary || excluded.summary,
					   queue = coalesce($13::jsonb, sidebar_session_projection.queue),
					   partition_id = excluded.partition_id, commit_seq = excluded.commit_seq, projection_version = excluded.projection_version
					 WHERE sidebar_session_projection.commit_seq <= excluded.commit_seq OR sidebar_session_projection.partition_id <> excluded.partition_id
					 RETURNING chat_id, title, busy, unread, stalled, updated_at, summary`,
					[ownerId, event.publicChatId, p.title ?? null, p.busy ?? null, p.unread ?? null, p.stalled ?? null, p.updatedAt ?? null, JSON.stringify(p.summary ?? {}), partitionId, seq, version, p.title !== undefined, p.queue === undefined ? null : JSON.stringify(p.queue)],
				);
				// The chat on screen shows its queue, and what changed in it.
				if (p.queue !== undefined) await emit(chatTopic(event.publicChatId), "queue", { items: p.queue } as unknown as JsonValue, "queue");
				const row = rows[0];
				if (row) await emit(SIDEBAR_TOPIC, "sidebar.summary", { chatId: row.chat_id, title: row.title, busy: row.busy, unread: row.unread, stalled: row.stalled, updatedAt: num(row.updated_at), summary: row.summary }, `chat:${event.publicChatId}`);
				return;
			}
			case "coding.thread": {
				const p = event.payload as OutboxPayloads["coding.thread"];
				const { rows } = await client.query(
					`INSERT INTO pim_projection.coding_thread_projection (owner_id, thread_id, title, harness, state, running, unread, updated_at, summary, partition_id, commit_seq, projection_version)
					 VALUES ($1, $2, $3::text, $4::text, coalesce($5::text, 'idle'), coalesce($6::boolean, false), coalesce($7::boolean, false), coalesce($8::bigint, 0), $9::jsonb, $10, $11, $12)
					 ON CONFLICT (owner_id, thread_id) DO UPDATE SET
					   title = CASE WHEN $13::boolean THEN excluded.title ELSE coding_thread_projection.title END, harness = coalesce($4::text, coding_thread_projection.harness),
					   state = coalesce($5::text, coding_thread_projection.state), running = coalesce($6::boolean, coding_thread_projection.running), unread = coalesce($7::boolean, coding_thread_projection.unread),
					   updated_at = greatest(coding_thread_projection.updated_at, coalesce($8::bigint, 0)), summary = coding_thread_projection.summary || excluded.summary,
					   partition_id = excluded.partition_id, commit_seq = excluded.commit_seq, projection_version = excluded.projection_version
					 WHERE coding_thread_projection.commit_seq <= excluded.commit_seq OR coding_thread_projection.partition_id <> excluded.partition_id
					 RETURNING thread_id, title, harness, state, running, unread, updated_at, summary`,
					[ownerId, p.threadId, p.title ?? null, p.harness ?? null, p.state ?? null, p.running ?? null, p.unread ?? null, p.updatedAt ?? null, JSON.stringify(p.summary ?? {}), partitionId, seq, version, p.title !== undefined],
				);
				const row = rows[0];
				if (!row) return;
				const data = { threadId: row.thread_id, title: row.title, harness: row.harness, state: row.state, running: row.running, unread: row.unread, updatedAt: num(row.updated_at), summary: row.summary } as JsonValue;
				await emit(codingTopic(p.threadId), "coding.thread", data, "thread");
				// The compact line the sidebar shows for it, coalesced like a chat's.
				await emit(SIDEBAR_TOPIC, "coding.summary", data, `coding:${p.threadId}`);
				return;
			}
		}
	}

	/** Deletes a chat's tombstoned rows that no remaining fork reads: a fork reads one only if it branched before the commit that omitted it. */
	async #pruneTombstones(client: PoolClient, ownerId: string, chatId: string): Promise<void> {
		await client.query(
			`DELETE FROM pim_projection.chat_transcript_projection t
			 WHERE t.owner_id = $1 AND t.stream_kind = 'chat' AND t.chat_id = $2 AND t.omitted_at_seq IS NOT NULL
			 AND NOT EXISTS (SELECT 1 FROM pim_projection.chat_fork_links l WHERE l.owner_id = $1 AND l.parent_chat_id = $2 AND l.commit_seq < t.omitted_at_seq)`,
			[ownerId, chatId],
		);
	}

	/**
	 * Removes a deleted chat's transcript, unless forks still read it: then its rows stay (and its own link, which leads on to its parent) until the last fork is gone.
	 * Rows kept for forks of an ancestor that was deleted earlier are removed here once nothing depends on them.
	 */
	async #dropTranscript(client: PoolClient, ownerId: string, chatId: string): Promise<void> {
		let current: string | undefined = chatId;
		for (let depth = 0; current !== undefined && depth < 64; depth++) {
			const dependents = await client.query("SELECT 1 FROM pim_projection.chat_fork_links WHERE owner_id = $1 AND parent_chat_id = $2 LIMIT 1", [ownerId, current]);
			if (dependents.rowCount! > 0) {
				if (current !== chatId) await this.#pruneTombstones(client, ownerId, current);
				return;
			}
			// Going up, only an ancestor that is itself gone (no sidebar line) is cleaned up.
			if (current !== chatId && (await client.query("SELECT 1 FROM pim_projection.sidebar_session_projection WHERE owner_id = $1 AND chat_id = $2", [ownerId, current])).rowCount! > 0) {
				await this.#pruneTombstones(client, ownerId, current);
				return;
			}
			await client.query("DELETE FROM pim_projection.chat_transcript_projection WHERE owner_id = $1 AND stream_kind = 'chat' AND chat_id = $2", [ownerId, current]);
			const link: { rows: { parent_chat_id: string }[] } = await client.query<{ parent_chat_id: string }>("DELETE FROM pim_projection.chat_fork_links WHERE owner_id = $1 AND chat_id = $2 RETURNING parent_chat_id", [ownerId, current]);
			current = link.rows[0]?.parent_chat_id;
		}
	}

	/**
	 * Writes what a commit emitted to one topic as the topic's single row for that commit (a cursor names one row per
	 * topic). Several events fold into one `batch`, in the order they were emitted; one goes out as it is.
	 */
	async #log(client: PoolClient, ownerId: string, partitionId: string, commitSeq: bigint, topic: string, list: Emitted[]): Promise<{ topic: string; cursor: string; row?: PulseHintRow; event: LiveEvent }> {
		const only = list.length === 1 ? list[0]! : undefined;
		const kind = only ? only.kind : "batch";
		const data = only ? only.data : ({ events: list.map((e) => ({ kind: e.kind, data: e.data })) } as JsonValue);
		const key = only ? only.replaceableKey : null;
		const serialized = JSON.stringify(data);
		const { rows } = await client.query<{ head_seq: string }>(
			"INSERT INTO pim_projection.live_stream_heads (owner_id, topic, head_seq, partition_id, projection_version, commit_seq) VALUES ($1, $2, 1, $3, $4, $5) ON CONFLICT (owner_id, topic) DO UPDATE SET head_seq = live_stream_heads.head_seq + 1, partition_id = EXCLUDED.partition_id, projection_version = EXCLUDED.projection_version, commit_seq = EXCLUDED.commit_seq RETURNING head_seq",
			[ownerId, topic, partitionId, this.version, commitSeq.toString()],
		);
		const seq = num(rows[0]!.head_seq);
		const cursor = { partitionId: partitionId as never, projectionVersion: this.version, commitSeq };
		const event: LiveEvent = { topic, seq, cursor, kind, replaceableKey: key, data };
		const row: PulseHintRow | undefined = serialized.length <= MAX_INLINE_PULSE_BYTES ? { seq, kind, data, replaceableKey: key } : undefined;
		return { topic, cursor: serializeCursor(cursor), event, ...(row ? { row } : {}) };
	}

	/**
	 * Forgets one owner's views and log and projects their partitions' outbox again, in commit order. Clients with
	 * cursors into the old rows are served from the new ones where their row exists, and told to take a snapshot where it doesn't.
	 */
	async rebuild(ownerId: string): Promise<number> {
		if (!this.#inScope(ownerId)) return 0;
		await withOwner(this.#pool, ownerId, async (client) => {
			await client.query("SELECT pg_advisory_xact_lock(hashtext('pim_projection'), hashtext($1))", [ownerId]);
			for (const table of TABLES) await client.query(`DELETE FROM pim_projection.${table}`);
		});
		// The owner's seqs start again, so what the log holds of them no longer names anything.
		await this.#events.clearOwner?.(ownerId).catch((error) => console.warn("[live] could not clear the owner's event log", error instanceof Error ? error.message : error));
		let applied = 0;
		for (const partitionId of await this.#source.partitionsOf(ownerId, this.version)) applied += await this.drain(ownerId, partitionId);
		return applied;
	}

	/** How far behind the outbox each partition's projection is, in commits and in the age of its oldest unprojected commit. */
	async lag(): Promise<Lag[]> {
		const lags: Lag[] = [];
		for (const group of (await this.#source.heads(this.version)).filter((head) => this.#inScope(head.ownerId))) {
			const projected = await withOwner(this.#pool, group.ownerId, async (client) => {
				const mark = await client.query<{ projected_seq: string }>("SELECT projected_seq FROM pim_projection.projection_watermarks WHERE partition_id = $1 AND projection_version = $2", [group.partitionId, this.version]);
				return num(mark.rows[0]?.projected_seq);
			});
			const oldest = await this.#source.oldestAfter(group.ownerId, group.partitionId, this.version, projected);
			lags.push({ ownerId: group.ownerId, partitionId: group.partitionId, maxCommitSeq: group.maxSeq, projectedSeq: projected, lagCommits: Math.max(0, group.maxSeq - projected), oldestUnprojectedAgeMs: oldest ? Math.max(0, this.#now() - oldest.getTime()) : 0 });
		}
		return lags;
	}
}
