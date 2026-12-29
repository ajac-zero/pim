/**
 * What a conversation family's Durable Object keeps beside pi's tables in the same SQLite database: the scope it is bound to, the
 * commands it has admitted, the transcript as clients read it, and the bounded log of live events. `record` runs inside each commit's
 * transaction, so no projector and no PostgreSQL read stands between a commit and a client. A commit that only streamed more of an
 * answer carries no value (`progress-markers`): the marker only says that what is shown is out of date, and `progress` reads the
 * answer as it is now. The log is Live's `EventLog`; its cursors are the usual `partition:version:commitSeq`, rising with each event
 * of a chat.
 */
import type { PartitionId } from "@pim/contracts/identity";
import { type ProjectionCursor, serializeCursor } from "@pim/contracts/live-seam";
import { chatTopic, type LiveEvent } from "@pim/live/contracts";
import type { EventLog, Resolved } from "@pim/live/server/log-store";
import type { UnconfirmedBatch } from "@pim/runtime/errors";
import { type DurableSqliteStorage, rows, type SqlValue } from "@pim/runtime/sqlite-db";
import type { SourceChange, SourceCommit, SourceProgress } from "@pim/runtime/sqlite-outbox";
import { partialId } from "@pim/server/runtime-source";
import { answersOf } from "@pim/server/send-provenance";
import { projectEntries, replyProvenance, type TranscriptMessage, withProvenance } from "@pim/shared/transcript";
import type { EntryRecord } from "@earendil-works/pi-durable";

/** The one owner and partition an object serves. `home` holds conversation 1; every other partition is a `family`. */
export type FamilyScope = { readonly ownerId: string; readonly partitionId: string; readonly kind: "home" | "family" };

export type StoredCommand = { readonly seq: number; readonly fingerprint: string; readonly body: string; readonly state: "accepted" | "done" | "refused"; readonly result: string | null };

/** One page of a chat, in the shape of Live's `/snapshot/chat/<id>`, plus whether its agent is at work. */
export type FamilySnapshot = {
	messages: (TranscriptMessage & { partial: boolean; uiState: Record<string, unknown> })[];
	nextBefore: string | null;
	queue: unknown[];
	busy: boolean;
	liveCursor: string | null;
};

/** What a chat's sidebar line says of its run. */
export type ChatStatus = { conversationId: number; publicChatId: string; version: number; busy: boolean; queued: number; compacting: boolean; compactionFailure: { task: number; error: string } | null };

const PROJECTION_VERSION = 1;
/** Entries read at a time, and at most, to tell who wrote a reply. */
const PROVENANCE_PAGE = 100;
const PROVENANCE_MAX = 2_000;
/** Live events kept per chat. A cursor older than these gets `snapshot_required`. */
const RETAINED = 500;
/** How often a live value is read again because a commit landed during the read, before the marker is let go. */
const READS = 3;
/** JSON longer than this is kept in several rows: a Durable Object limits the size of one. */
const PART = 500_000;
/** Where a conversation's queue is kept among its messages: queued pictures can make it larger than one row. No entry has this id. */
const QUEUE = 0;

const SCHEMA = [
	"CREATE TABLE IF NOT EXISTS pim_host_scope (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), owner_id TEXT NOT NULL, partition_id TEXT NOT NULL, kind TEXT NOT NULL)",
	"CREATE TABLE IF NOT EXISTS pim_host_commands (seq INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'accepted', result TEXT)",
	// `published` says the chat is in PostgreSQL's directory, which is how anything else finds it.
	"CREATE TABLE IF NOT EXISTS pim_host_chats (conversation_id INTEGER PRIMARY KEY, public_chat_id TEXT NOT NULL UNIQUE, published INTEGER NOT NULL DEFAULT 0, busy INTEGER NOT NULL DEFAULT 0, queue TEXT NOT NULL DEFAULT '[]', compaction TEXT NOT NULL DEFAULT '{\"compacting\":false,\"compactionFailure\":null}')",
	// Chats whose line in the sidebar is out of date, until it has been told (`../family/status.ts`).
	"CREATE TABLE IF NOT EXISTS pim_host_status (conversation_id INTEGER PRIMARY KEY, version INTEGER NOT NULL)",
	// The answer still being written is the row with the conversation's negative `partialId`.
	"CREATE TABLE IF NOT EXISTS pim_host_messages (conversation_id INTEGER NOT NULL, entry_id INTEGER NOT NULL, part INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (conversation_id, entry_id, part))",
	"CREATE TABLE IF NOT EXISTS pim_host_live (topic TEXT NOT NULL, seq INTEGER NOT NULL, part INTEGER NOT NULL, commit_seq INTEGER NOT NULL, kind TEXT NOT NULL, replaceable TEXT, data TEXT NOT NULL, PRIMARY KEY (topic, seq, part))",
	"CREATE INDEX IF NOT EXISTS pim_host_live_by_commit ON pim_host_live (topic, commit_seq)",
	// A person's decision or a wake, kept until the parked call it wakes has been seen to wake.
	"CREATE TABLE IF NOT EXISTS pim_host_signals (signal_key TEXT PRIMARY KEY, task_id INTEGER NOT NULL, settled INTEGER NOT NULL DEFAULT 0)",
	// `wake_at` is when the Harness next has to be open (null: not until something is asked). `acked` is how far a consumer has taken the source outbox.
	"CREATE TABLE IF NOT EXISTS pim_host_state (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), wake_at INTEGER, acked INTEGER NOT NULL DEFAULT 0, trim_limit INTEGER NOT NULL DEFAULT 100, status_seq INTEGER NOT NULL DEFAULT 0)",
	"INSERT INTO pim_host_state (singleton, wake_at) VALUES (1, 0) ON CONFLICT DO NOTHING",
	// Commit batches whose durability was never confirmed, until each is reconciled by its id.
	"CREATE TABLE IF NOT EXISTS pim_host_unconfirmed (batch_id TEXT PRIMARY KEY, seq INTEGER NOT NULL)",
	// What a chat says of a run the watchdog stopped, when the run would not end: written once the recovered conversation is idle.
	"CREATE TABLE IF NOT EXISTS pim_host_notes (note_key TEXT PRIMARY KEY, conversation_id INTEGER NOT NULL, entry TEXT NOT NULL)",
	// Present once the family is being handed back to PostgreSQL ('sealing') or has been ('done'): the object writes nothing more.
	"CREATE TABLE IF NOT EXISTS pim_host_handback (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), state TEXT NOT NULL)",
	// Until when the family holds new work, so that what runs can end before it is handed back.
	"CREATE TABLE IF NOT EXISTS pim_host_drain (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), until INTEGER NOT NULL)",
];

type Emitted = { kind: string; data: unknown; replaceable?: string };

function parts(text: string): string[] {
	const out: string[] = [];
	for (let start = 0; start < text.length; ) {
		let end = Math.min(start + PART, text.length);
		// A split surrogate pair would be stored as two replacement characters.
		const last = text.charCodeAt(end - 1);
		if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
		out.push(text.slice(start, end));
		start = end;
	}
	return out;
}

export class FamilyStore implements EventLog {
	readonly #db: DurableSqliteStorage;
	readonly #retain: number;

	constructor(storage: DurableSqliteStorage, options: { retain?: number } = {}) {
		this.#db = storage;
		this.#retain = options.retain ?? RETAINED;
		for (const statement of SCHEMA) storage.sql.exec(statement);
	}

	#rows<T>(query: string, ...bindings: SqlValue[]): T[] {
		return rows<T>(this.#db, query, ...bindings);
	}

	scope(): FamilyScope | undefined {
		const row = this.#rows<{ owner_id: string; partition_id: string; kind: FamilyScope["kind"] }>("SELECT owner_id, partition_id, kind FROM pim_host_scope WHERE singleton = 1")[0];
		return row && { ownerId: row.owner_id, partitionId: row.partition_id, kind: row.kind };
	}

	/** Bind the object to its scope. It is bound once; a second binding changes nothing. */
	bind(scope: FamilyScope): void {
		this.#db.sql.exec("INSERT INTO pim_host_scope (singleton, owner_id, partition_id, kind) VALUES (1, ?, ?, ?) ON CONFLICT DO NOTHING", scope.ownerId, scope.partitionId, scope.kind);
	}

	// ---- commands ----

	command(commandId: string): StoredCommand | undefined {
		return this.#rows<StoredCommand>("SELECT seq, fingerprint, body, state, result FROM pim_host_commands WHERE command_id = ?", commandId)[0];
	}

	accept(commandId: string, fingerprint: string, body: string): void {
		this.#db.sql.exec("INSERT INTO pim_host_commands (command_id, fingerprint, body) VALUES (?, ?, ?)", commandId, fingerprint, body);
		this.setWakeAt(0);
	}

	pendingCommands(): StoredCommand[] {
		return this.#rows<StoredCommand>("SELECT seq, fingerprint, body, state, result FROM pim_host_commands WHERE state = 'accepted' ORDER BY seq");
	}

	finish(seq: number, state: "done" | "refused", result: unknown): void {
		this.#db.sql.exec("UPDATE pim_host_commands SET state = ?, result = ? WHERE seq = ?", state, JSON.stringify(result ?? null), seq);
	}

	// ---- what is owed ----

	wakeAt(): number | null {
		return this.#rows<{ wake_at: number | null }>("SELECT wake_at FROM pim_host_state")[0]!.wake_at;
	}

	setWakeAt(at: number | null): void {
		this.#db.sql.exec("UPDATE pim_host_state SET wake_at = ?", at);
	}

	/** How far the outbox is acknowledged, and the commits one trim drops. */
	acknowledged(): { through: number; limit: number } {
		const row = this.#rows<{ acked: number; trim_limit: number }>("SELECT acked, trim_limit FROM pim_host_state")[0]!;
		return { through: row.acked, limit: row.trim_limit };
	}

	/** An acknowledgement only moves forward. */
	acknowledge(through: number, limit: number): void {
		this.#db.sql.exec("UPDATE pim_host_state SET acked = max(acked, ?), trim_limit = ?", through, limit);
	}

	keepUnconfirmed(batches: readonly UnconfirmedBatch[]): void {
		for (const { batchId, seq } of batches) this.#db.sql.exec("INSERT INTO pim_host_unconfirmed (batch_id, seq) VALUES (?, ?) ON CONFLICT DO NOTHING", batchId, seq);
	}

	unconfirmed(): UnconfirmedBatch[] {
		return this.#rows<{ batch_id: string; seq: number }>("SELECT batch_id, seq FROM pim_host_unconfirmed ORDER BY seq").map((row) => ({ batchId: row.batch_id, seq: row.seq }));
	}

	reconciled(batchId: string): void {
		this.#db.sql.exec("DELETE FROM pim_host_unconfirmed WHERE batch_id = ?", batchId);
	}

	// ---- the way back to PostgreSQL ----

	handback(): "sealing" | "done" | undefined {
		return this.#rows<{ state: "sealing" | "done" }>("SELECT state FROM pim_host_handback")[0]?.state;
	}

	setHandback(state: "sealing" | "done" | undefined): void {
		if (state === undefined) this.#db.sql.exec("DELETE FROM pim_host_handback");
		else this.#db.sql.exec("INSERT INTO pim_host_handback (singleton, state) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET state = excluded.state", state);
	}

	drainingUntil(): number {
		return this.#rows<{ until: number }>("SELECT until FROM pim_host_drain")[0]?.until ?? 0;
	}

	drainUntil(at: number): void {
		this.#db.sql.exec("INSERT INTO pim_host_drain (singleton, until) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET until = excluded.until", at);
	}

	settledSignals(): string[] {
		return this.#rows<{ signal_key: string }>("SELECT signal_key FROM pim_host_signals WHERE settled = 1").map((row) => row.signal_key);
	}

	// ---- notes a stopped run left ----

	addNote(note: { key: string; conversationId: number; entry: unknown }): void {
		this.#db.sql.exec("INSERT INTO pim_host_notes (note_key, conversation_id, entry) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", note.key, note.conversationId, JSON.stringify(note.entry));
	}

	notes(): { key: string; conversationId: number; entry: unknown }[] {
		return this.#rows<{ note_key: string; conversation_id: number; entry: string }>("SELECT note_key, conversation_id, entry FROM pim_host_notes ORDER BY note_key").map((row) => ({ key: row.note_key, conversationId: row.conversation_id, entry: JSON.parse(row.entry) as unknown }));
	}

	settleNote(key: string): void {
		this.#db.sql.exec("DELETE FROM pim_host_notes WHERE note_key = ?", key);
	}

	// ---- chats and decisions ----

	busyChats(): { conversationId: number; publicChatId: string }[] {
		return this.#rows<{ conversation_id: number; public_chat_id: string }>("SELECT conversation_id, public_chat_id FROM pim_host_chats WHERE busy = 1 ORDER BY conversation_id").map((row) => ({ conversationId: row.conversation_id, publicChatId: row.public_chat_id }));
	}

	conversationOf(publicChatId: string): number | undefined {
		return this.#rows<{ conversation_id: number }>("SELECT conversation_id FROM pim_host_chats WHERE public_chat_id = ?", publicChatId)[0]?.conversation_id;
	}

	chatOf(conversationId: number): string | null {
		return this.#rows<{ public_chat_id: string }>("SELECT public_chat_id FROM pim_host_chats WHERE conversation_id = ?", conversationId)[0]?.public_chat_id ?? null;
	}

	unpublished(): { conversationId: number; publicChatId: string }[] {
		return this.#rows<{ conversation_id: number; public_chat_id: string }>("SELECT conversation_id, public_chat_id FROM pim_host_chats WHERE published = 0 ORDER BY conversation_id").map((row) => ({ conversationId: row.conversation_id, publicChatId: row.public_chat_id }));
	}

	published(conversationId: number): void {
		this.#db.sql.exec("UPDATE pim_host_chats SET published = 1 WHERE conversation_id = ?", conversationId);
	}

	signal(key: string, taskId: number): void {
		this.#db.sql.exec("INSERT INTO pim_host_signals (signal_key, task_id) VALUES (?, ?) ON CONFLICT DO NOTHING", key, taskId);
	}

	unsettledSignals(): { key: string; taskId: number }[] {
		return this.#rows<{ signal_key: string; task_id: number }>("SELECT signal_key, task_id FROM pim_host_signals WHERE settled = 0").map((row) => ({ key: row.signal_key, taskId: row.task_id }));
	}

	settle(key: string): void {
		this.#db.sql.exec("UPDATE pim_host_signals SET settled = 1 WHERE signal_key = ?", key);
	}

	// ---- what the sidebar has not been told ----

	stale(): ChatStatus[] {
		return this.#rows<{ conversation_id: number; public_chat_id: string; version: number; busy: number; queue: string; compaction: string }>(
			"SELECT c.conversation_id, c.public_chat_id, s.version, c.busy, c.queue, c.compaction FROM pim_host_status s JOIN pim_host_chats c ON c.conversation_id = s.conversation_id ORDER BY c.conversation_id",
		).map((row) => ({ conversationId: row.conversation_id, publicChatId: row.public_chat_id, version: row.version, busy: Boolean(row.busy), queued: (JSON.parse(row.queue) as unknown[]).length, ...(JSON.parse(row.compaction) as Pick<ChatStatus, "compacting" | "compactionFailure">) }));
	}

	/** The status has been told, unless it changed again meanwhile. */
	reported(conversationId: number, version: number): void {
		this.#db.sql.exec("DELETE FROM pim_host_status WHERE conversation_id = ? AND version = ?", conversationId, version);
	}

	/** Orders the statuses told of this partition's chats, one higher for each. */
	nextStatusSeq(): number {
		return this.#rows<{ status_seq: number }>("UPDATE pim_host_state SET status_seq = status_seq + 1 RETURNING status_seq")[0]!.status_seq;
	}

	#changed(conversationId: number): void {
		this.#db.sql.exec("INSERT INTO pim_host_status (conversation_id, version) VALUES (?, 1) ON CONFLICT (conversation_id) DO UPDATE SET version = version + 1", conversationId);
	}

	// ---- the transcript and the live log, written with each commit ----

	/** Apply one commit to the chats' transcripts and append its live events. Synchronous: it runs in the commit's transaction. Returns the topics that have new events. */
	record(commit: SourceCommit): string[] {
		const events = new Map<string, Emitted[]>();
		const emit = (publicChatId: string, event: Emitted) => {
			const topic = chatTopic(publicChatId);
			events.set(topic, [...(events.get(topic) ?? []), event]);
		};
		for (const change of commit.changes) {
			if (change.type !== "conversation") continue;
			const added = this.#rows("INSERT INTO pim_host_chats (conversation_id, public_chat_id) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING 1", change.id, change.publicChatId).length > 0;
			// A fork shows what its parent said up to where it was made, which no commit writes again.
			const parent = change.record.parent;
			if (added && parent) {
				this.#db.sql.exec(
					"INSERT INTO pim_host_messages (conversation_id, entry_id, part, data) SELECT ?, entry_id, part, data FROM pim_host_messages WHERE conversation_id = ? AND entry_id > 0 AND entry_id <= ?",
					change.id,
					parent.conversationId,
					parent.at,
				);
			}
		}
		// Entries before documents: a committed answer takes the place of its partial.
		for (const change of commit.changes) if (change.type === "entry") this.#recordEntry(change, (event) => emit(change.publicChatId, event));
		for (const change of commit.changes) {
			if (change.type === "document" && change.publicChatId !== undefined) this.#recordDocument(change, (event) => emit(change.publicChatId!, event));
		}
		for (const [topic, list] of events) this.#appendLive(topic, commit.seq, list);
		return [...events.keys()];
	}

	/**
	 * A chat's answer moved on without its value being copied: show the live document as `read` finds it now. What was read is used
	 * only if no commit landed meanwhile (`latest`, the newest commit's Seq, is unchanged), so an older value is never written over
	 * a newer one, and only if the chat has no event as new as it, so its cursors keep rising. Returns where a new event landed.
	 */
	async progress({ conversationId, publicChatId }: Pick<SourceProgress, "conversationId" | "publicChatId">, latest: () => number, read: () => Promise<unknown>): Promise<{ topic: string; seq: number } | undefined> {
		const topic = chatTopic(publicChatId);
		for (let attempt = 0; attempt < READS; attempt++) {
			const at = latest();
			const live = await read();
			if (latest() !== at) continue;
			if (live === undefined) return undefined;
			return this.#db.transactionSync(() => {
				if ((this.#newest(topic) ?? 0) >= at) return undefined;
				const events: Emitted[] = [];
				this.#recordLive(conversationId, live, (event) => events.push(event));
				if (events.length === 0) return undefined;
				this.#appendLive(topic, at, events);
				return { topic, seq: at };
			});
		}
		return undefined;
	}

	/** The commit of a chat's newest event. */
	#newest(topic: string): number | undefined {
		return this.#rows<{ commit_seq: number }>("SELECT commit_seq FROM pim_host_live WHERE topic = ? ORDER BY seq DESC LIMIT 1", topic)[0]?.commit_seq;
	}

	/** Every chat with events, at its newest commit: what to say again when it is not known what was said. */
	newest(): { topic: string; seq: number }[] {
		return this.#rows<{ topic: string; seq: number }>("SELECT topic, max(commit_seq) AS seq FROM pim_host_live GROUP BY topic");
	}

	#recordEntry(change: Extract<SourceChange, { type: "entry" }>, emit: (event: Emitted) => void): void {
		const { conversationId, record } = change;
		const omitted = (record.edits ?? []).flatMap((edit) => (edit.action === "omit" ? [Number(edit.target)] : []));
		for (const id of omitted) this.#drop(conversationId, id);
		if (omitted.length > 0) emit({ kind: "message.removed", data: { ids: omitted.map(String) } });
		for (const projected of projectEntries([record])) {
			const message = withProvenance(projected, undefined, this.#provenance(conversationId, record, false));
			const answer = message.role === "assistant";
			// How full the chat's context is changes with each answer.
			if (answer) this.#changed(conversationId);
			if (answer) this.#drop(conversationId, partialId(conversationId));
			this.#put(conversationId, Number(message.id), JSON.stringify(message));
			emit({ kind: "message", data: { message, partial: false, ...(answer ? { replaces: String(partialId(conversationId)) } : {}) } });
		}
	}

	#recordDocument(change: Extract<SourceChange, { type: "document" }>, emit: (event: Emitted) => void): void {
		const conversationId = change.conversationId!;
		if (change.record.kind === "pi.inbox") {
			const items = (change.content?.value as { items?: { mode: string }[] } | undefined)?.items?.filter((item) => item.mode !== "write") ?? [];
			const queue = JSON.stringify(items);
			if ((this.#message(conversationId, QUEUE) ?? "[]") === queue) return;
			this.#drop(conversationId, QUEUE);
			this.#put(conversationId, QUEUE, queue);
			// The chat's row only counts what waits.
			this.#db.sql.exec("UPDATE pim_host_chats SET queue = ? WHERE conversation_id = ?", JSON.stringify(items.map(({ mode }) => ({ mode }))), conversationId);
			this.#changed(conversationId);
			emit({ kind: "queue", data: { items }, replaceable: "queue" });
			return;
		}
		if (change.record.kind === "pi.live") this.#recordLive(conversationId, change.content?.value, emit);
	}

	/** The answer being written and whether the agent is at work, from a conversation's `pi.live`. */
	#recordLive(conversationId: number, value: unknown, emit: (event: Emitted) => void): void {
		const live = value as { run?: unknown; generation?: { message?: unknown }; compactions?: unknown[]; compactionFailure?: { taskId: unknown; error: string } } | undefined;
		const id = partialId(conversationId);
		const writing = live?.generation?.message;
		const partial = writing === undefined ? undefined : ({ id, kind: "pi.assistant", model: [writing] } as unknown as EntryRecord);
		const projected = partial && projectEntries([partial])[0];
		const message = projected && withProvenance(projected, undefined, this.#provenance(conversationId, partial, true));
		if (message !== undefined) {
			const text = JSON.stringify(message);
			if (this.#message(conversationId, id) !== text) {
				this.#drop(conversationId, id);
				this.#put(conversationId, id, text);
				emit({ kind: "message.partial", data: { message, partial: true }, replaceable: `entry:${message.id}` });
			}
		} else if (this.#drop(conversationId, id)) emit({ kind: "message.removed", data: { ids: [String(id)] } });
		const busy = live?.run !== undefined;
		if (Boolean(this.#chat(conversationId).busy) !== busy) {
			this.#db.sql.exec("UPDATE pim_host_chats SET busy = ? WHERE conversation_id = ?", busy ? 1 : 0, conversationId);
			this.#changed(conversationId);
			emit({ kind: "meta", data: { busy }, replaceable: "meta" });
		}
		const compaction = JSON.stringify({ compacting: (live?.compactions?.length ?? 0) > 0, compactionFailure: live?.compactionFailure === undefined ? null : { task: Number(live.compactionFailure.taskId), error: live.compactionFailure.error } });
		if (this.#rows("UPDATE pim_host_chats SET compaction = ? WHERE conversation_id = ? AND compaction <> ? RETURNING 1", compaction, conversationId, compaction).length > 0) this.#changed(conversationId);
	}

	/** The model behind a reply, read back from the entries before it as Live's projector does for PostgreSQL's chats (`provenanceOfEntry` in `@pim/server`). */
	#provenance(conversationId: number, entry: EntryRecord, partial: boolean) {
		if (!answersOf(entry, partial) || this.#rows("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pim_rt_entries'").length === 0) return undefined;
		const fork = this.#rows("SELECT 1 FROM pim_rt_conversations WHERE id = ? AND parent_conversation_id IS NOT NULL", conversationId).length > 0;
		let older: EntryRecord[] = [];
		// The answer being written comes after everything committed.
		const target = partial ? ({ ...entry, id: Number.MAX_SAFE_INTEGER } as unknown as EntryRecord) : entry;
		for (;;) {
			const page = this.#rows<{ record: string }>("SELECT record FROM pim_rt_entries WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT ?", conversationId, Number(older[0]?.id ?? target.id), PROVENANCE_PAGE);
			older = [...page.reverse().map((row) => JSON.parse(row.record) as EntryRecord), ...older];
			const edge = page.length < PROVENANCE_PAGE ? (fork ? "cut" : "start") : older.length >= PROVENANCE_MAX ? "cut" : "more";
			const found = replyProvenance([...older, target], edge);
			if (found !== undefined) return found ?? undefined;
			if (edge !== "more") return undefined;
		}
	}

	#chat(conversationId: number): { busy: number } {
		return this.#rows<{ busy: number }>("SELECT busy FROM pim_host_chats WHERE conversation_id = ?", conversationId)[0]!;
	}

	#message(conversationId: number, entryId: number): string | undefined {
		const found = this.#rows<{ data: string }>("SELECT data FROM pim_host_messages WHERE conversation_id = ? AND entry_id = ? ORDER BY part", conversationId, entryId);
		return found.length === 0 ? undefined : found.map((row) => row.data).join("");
	}

	#put(conversationId: number, entryId: number, text: string): void {
		for (const [part, data] of parts(text).entries()) this.#db.sql.exec("INSERT INTO pim_host_messages (conversation_id, entry_id, part, data) VALUES (?, ?, ?, ?)", conversationId, entryId, part, data);
	}

	#drop(conversationId: number, entryId: number): boolean {
		return this.#rows("DELETE FROM pim_host_messages WHERE conversation_id = ? AND entry_id = ? RETURNING part", conversationId, entryId).length > 0;
	}

	#appendLive(topic: string, commitSeq: number, list: Emitted[]): void {
		const only = list.length === 1 ? list[0] : undefined;
		const seq = this.#head(topic) + 1;
		const data = JSON.stringify(only ? only.data : { events: list.map(({ kind, data }) => ({ kind, data })) });
		for (const [part, text] of parts(data).entries()) {
			this.#db.sql.exec("INSERT INTO pim_host_live (topic, seq, part, commit_seq, kind, replaceable, data) VALUES (?, ?, ?, ?, ?, ?, ?)", topic, seq, part, commitSeq, only?.kind ?? "batch", only?.replaceable ?? null, text);
		}
		this.#db.sql.exec("DELETE FROM pim_host_live WHERE topic = ? AND seq <= ?", topic, seq - this.#retain);
	}

	#head(topic: string): number {
		return this.#rows<{ head: number | null }>("SELECT max(seq) AS head FROM pim_host_live WHERE topic = ?", topic)[0]?.head ?? 0;
	}

	#cursor(commitSeq: number): ProjectionCursor {
		return { partitionId: this.scope()!.partitionId as PartitionId, projectionVersion: PROJECTION_VERSION, commitSeq: BigInt(commitSeq) };
	}

	/** The cursor of commit `commitSeq`, as it travels in frames. */
	cursorText(commitSeq: number): string {
		return serializeCursor(this.#cursor(commitSeq));
	}

	/** The newest `limit` messages of a chat older than `before`, oldest first, read with the cursor they are as of. */
	page(publicChatId: string, options: { before?: string; limit?: number } = {}): FamilySnapshot {
		const conversationId = this.conversationOf(publicChatId)!;
		const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
		const before = options.before === undefined ? Number.MAX_SAFE_INTEGER : Number(options.before);
		const found = this.#rows<{ entry_id: number }>("SELECT DISTINCT entry_id FROM pim_host_messages WHERE conversation_id = ? AND entry_id > 0 AND entry_id < ? ORDER BY entry_id DESC LIMIT ?", conversationId, before, limit + 1);
		const shown = found.slice(0, limit).reverse();
		const read = (entryId: number, partial: boolean) => ({ ...(JSON.parse(this.#message(conversationId, entryId)!) as TranscriptMessage), partial, uiState: {} });
		const messages = shown.map((row) => read(row.entry_id, false));
		if (options.before === undefined && this.#message(conversationId, partialId(conversationId)) !== undefined) messages.push(read(partialId(conversationId), true));
		const chat = this.#chat(conversationId);
		const newest = this.#newest(chatTopic(publicChatId));
		return {
			messages,
			nextBefore: found.length > limit ? String(shown[0]!.entry_id) : null,
			queue: JSON.parse(this.#message(conversationId, QUEUE) ?? "[]") as unknown[],
			busy: Boolean(chat.busy),
			liveCursor: newest === undefined ? null : this.cursorText(newest),
		};
	}

	// ---- Live's EventLog. The object's storage is one owner's, so the owner is not part of any query. ----

	/** Events are written by `record`, in the commit's own transaction. */
	async append(): Promise<void> {}

	async bounds(_ownerId: string, topic: string): Promise<{ head: number; min: number | null }> {
		return { head: this.#head(topic), min: this.#rows<{ min: number | null }>("SELECT min(seq) AS min FROM pim_host_live WHERE topic = ?", topic)[0]?.min ?? null };
	}

	async read(_ownerId: string, topic: string, after: number, limit: number): Promise<LiveEvent[]> {
		const found = this.#rows<{ seq: number; commit_seq: number; kind: string; replaceable: string | null; data: string }>(
			"SELECT seq, commit_seq, kind, replaceable, data FROM pim_host_live WHERE topic = ? AND seq IN (SELECT DISTINCT seq FROM pim_host_live WHERE topic = ? AND seq > ? ORDER BY seq LIMIT ?) ORDER BY seq, part",
			topic,
			topic,
			after,
			limit,
		);
		const bySeq = new Map<number, typeof found>();
		for (const row of found) bySeq.set(row.seq, [...(bySeq.get(row.seq) ?? []), row]);
		return [...bySeq].map(([seq, split]) => ({ topic, seq, cursor: this.#cursor(split[0]!.commit_seq), kind: split[0]!.kind, replaceableKey: split[0]!.replaceable, data: JSON.parse(split.map((row) => row.data).join("")) }));
	}

	async heads(_ownerId: string, topics: string[]): Promise<Map<string, number>> {
		return new Map(topics.map((topic) => [topic, this.#head(topic)] as const).filter(([, head]) => head > 0));
	}

	async resolve(_ownerId: string, topic: string, cursor: ProjectionCursor): Promise<Resolved> {
		if (cursor.partitionId !== this.scope()?.partitionId) return { missing: "expired" };
		if (cursor.projectionVersion !== PROJECTION_VERSION) return { missing: "projection_version" };
		const row = this.#rows<{ seq: number }>("SELECT seq FROM pim_host_live WHERE topic = ? AND commit_seq = ? LIMIT 1", topic, Number(cursor.commitSeq))[0];
		return row ? { seq: row.seq } : { missing: "expired" };
	}
}
