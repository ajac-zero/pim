/**
 * The search exporter of one conversation family. It lives in the family's own SQLite beside pi's records, and is the one
 * sequencer of everything search hears about the family: what pi committed (the source outbox) and what the application
 * said of its chats both become numbered `FamilyBatch`es in one log.
 *
 * Two numbers move separately. The source cursor is the last commit of the outbox it has read; most commits (streaming,
 * tools) export nothing. The batch sequence is gapless and counts batches only. A batch and the cursor that produced it
 * are written in one transaction, a batch never changes, and it is kept until the index has applied it and every batch
 * before it. The exporter never trims the source outbox: whoever does must keep what is after `sourceCursor()`.
 *
 * No text of a chat is published until the application has said what the chat is, since only it knows whether the chat was
 * deleted. When the outbox no longer holds what comes after the cursor (trimmed, or a commit missing or cut short), the
 * exporter recovers from the family's own tables: it checks that no conversation or entry pi wrote is gone, then goes
 * through every chat's entries a page at a time, publishing what is not yet published and taking back what a retry left
 * out. Commits made meanwhile are read from the outbox as usual. Until that ends, and while a chat waits for its
 * metadata, `health` does not say `ok`.
 *
 * It holds no timer and reads nothing but this database. The host calls `tick` from the object's alarm, which it shares
 * with execution: `nextDeadline` says when search next has work.
 */
import type { EntryRecord } from "@earendil-works/pi-durable";
import { type Change, type FamilyBatch, chatRevision, isId, parseFamilyBatch, parseFamilyId, parseOwnerId, sha256 } from "@pim/live/sink/contract";
import { type DurableSqliteStorage, partitionRow, rows, type SqlValue } from "@pim/runtime/sqlite-db";
import type { SourceChange, SourceCommit } from "@pim/runtime/sqlite-outbox";
import type { UserIndexStub } from "../do/user-index.ts";
import { checkRecords, conversationsAfter, entriesAfter, isInternalConversation, type MessageRef, readCommit, readEntry, TruthUnreadable, visibleMessages } from "./family-truth.ts";
import { type ChatSource, messageTime, searchChat, searchMessage, type SearchMessage } from "./mapping.ts";
import type { DeliveryReport, FamilySearchSource, SearchQueueMessage } from "./transport.ts";

/** What the application says of one chat. The host passes only what an authenticated request or its own store says. */
export type ChatMetadata = ChatSource & {
	readonly ownerId: string;
	readonly chatId: string;
	/** Higher for each later change of this chat, such as the sequence of the owner's chat feed. */
	readonly version: number;
	/** A deleted chat stays deleted, whatever version or order anything else arrives in. */
	readonly deleted: boolean;
	readonly updatedAt: number;
};

export type MetadataResult = { readonly status: "applied" | "unchanged" | "stale" | "deleted" };

export type ExportLimits = {
	/** Changes and text bytes of one batch. One longer message travels alone. */
	readonly batchChanges: number;
	readonly batchBytes: number;
	/** Batches and bytes the log holds before the exporter stops reading the source, which keeps what it has not read. */
	readonly logBatches: number;
	readonly logBytes: number;
	/** How many unacknowledged batches are published at once. */
	readonly window: number;
	/** The first wait for an acknowledgement; each resend doubles it, up to `maxBackoffMs`. */
	readonly ackTimeoutMs: number;
	readonly maxBackoffMs: number;
	/** A batch larger than this, as JSON, is published as a reference. A queue message holds 128 KB. */
	readonly inlineBytes: number;
	/** Commits read, recovery pages and rebuild calls made in one `tick`. */
	readonly commitsPerTick: number;
	readonly recoveryStepsPerTick: number;
	readonly rebuildStepsPerTick: number;
	/** About how many bytes of stored entries one recovery page reads. */
	readonly recoveryReadBytes: number;
	/** A rebuild older than this is started again, which lets the index delete what the old one staged. */
	readonly rebuildLifetimeMs: number;
};

export const EXPORT_LIMITS: ExportLimits = {
	batchChanges: 100,
	batchBytes: 512 * 1024,
	logBatches: 500,
	logBytes: 16 * 1024 * 1024,
	window: 10,
	ackTimeoutMs: 30_000,
	maxBackoffMs: 15 * 60_000,
	inlineBytes: 96_000,
	commitsPerTick: 200,
	recoveryStepsPerTick: 20,
	rebuildStepsPerTick: 20,
	recoveryReadBytes: 4 * 1024 * 1024,
	rebuildLifetimeMs: 30 * 60_000,
};

export type ExporterOptions = {
	readonly ownerId: string;
	/** The runtime's partition id. */
	readonly familyId: string;
	readonly limits?: Partial<ExportLimits>;
	readonly now?: () => number;
};

export type ExportTransport = {
	/** The search queue's `send`. */
	readonly send: (message: SearchQueueMessage) => Promise<unknown>;
	/** The owner's `UserIndexDO`, for rebuilds. */
	readonly index: Pick<UserIndexStub, "apply" | "beginRebuild" | "stageSnapshot" | "sealRebuild" | "commitRebuild">;
};

export type ExportHealth = {
	/**
	 * `recovering`: messages are still to be read from the family's tables, after the outbox lost history or a chat's
	 * metadata came later than its messages. `incomplete`: a chat's text waits for the application's metadata.
	 */
	readonly status: "ok" | "lagging" | "incomplete" | "recovering" | "rebuilding" | "blocked";
	/** Commits of the source outbox not yet read. */
	readonly sourceLag: number;
	readonly sourceCursor: number;
	readonly lastSeq: number;
	readonly ackedSeq: number;
	readonly logBytes: number;
	readonly oldestPendingMs: number;
	readonly attempts: number;
	/** How far a recovery is: checking records, listing conversations, then reading chats' messages. */
	readonly recovery: { readonly phase: Recovery["phase"] | "messages" } | null;
	/** Chats the source has shown that the application has said nothing of (`chatsAwaitingMetadata`). */
	readonly awaitingMetadata: number;
	/** `rejected`'s reason and the batch it was for, or `truth_unreadable`. Codes only. */
	readonly blocked: { readonly reason: string; readonly seq: number | null } | null;
	readonly rebuild: { readonly phase: Rebuild["phase"]; readonly ageMs: number } | null;
	readonly lastAckAt: number | null;
	readonly lastError: string | null;
};

type Rebuild =
	| { readonly phase: "begin" }
	| { readonly phase: "chats" | "messages" | "tail"; readonly id: string; readonly snapshotSeq: number; readonly startedAt: number; readonly after: readonly [string, number]; readonly next: number };

/** The pages a recovery has still to take before it reads the chats' messages. */
type Recovery = { readonly phase: "records" | "conversations"; readonly after: number };

type State = {
	owner_id: string;
	family_id: string;
	cursor: number;
	last_seq: number;
	acked_seq: number;
	sent_through: number;
	attempts: number;
	/** When what was sent is sent again. */
	retry_at: number | null;
	/** Nothing is sent before this, after the queue refused a message. */
	hold_until: number;
	blocked_reason: string | null;
	blocked_seq: number | null;
	/** The index asked for batches it had applied: it lost them, and only a rebuild brings them back. */
	lost: number;
	rebuild: string | null;
	rebuild_hold: number;
	rebuild_failures: number;
	last_ack_at: number | null;
	last_error: string | null;
	recovery: string | null;
	/** Set when the family's own tables cannot be read whole: nothing more is read from them until `release`. */
	truth_fault: string | null;
};

type ChatRow = {
	chat_id: string;
	/** Null until the source has shown the conversation: the index is told nothing of a chat before that. */
	conversation_id: number | null;
	internal: number;
	/** 0 until the application has said anything of it. */
	version: number;
	deleted: number;
	agent_id: string | null;
	title: string | null;
	archived: number | null;
	updated_at: number | null;
	emitted: string | null;
	dirty: number;
	/** Messages still to be read from the entries: 0 none, 1 what retries left out, 2 the messages. */
	backfill: number;
	backfill_after: number;
	/** The source commit through which they are read; later ones come through the outbox. */
	backfill_until: number;
};

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS pim_search_state (
		one INTEGER PRIMARY KEY CHECK (one = 1), owner_id TEXT NOT NULL, family_id TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0,
		last_seq INTEGER NOT NULL DEFAULT 0, acked_seq INTEGER NOT NULL DEFAULT 0, sent_through INTEGER NOT NULL DEFAULT 0,
		attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER, hold_until INTEGER NOT NULL DEFAULT 0, blocked_reason TEXT, blocked_seq INTEGER,
		lost INTEGER NOT NULL DEFAULT 0, rebuild TEXT, rebuild_hold INTEGER NOT NULL DEFAULT 0, rebuild_failures INTEGER NOT NULL DEFAULT 0,
		last_ack_at INTEGER, last_error TEXT, recovery TEXT, truth_fault TEXT)`,
	`CREATE TABLE IF NOT EXISTS pim_search_chat (
		chat_id TEXT PRIMARY KEY, conversation_id INTEGER, internal INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0,
		agent_id TEXT, title TEXT, archived INTEGER, updated_at INTEGER, emitted TEXT, dirty INTEGER NOT NULL DEFAULT 0,
		backfill INTEGER NOT NULL DEFAULT 0, backfill_after INTEGER NOT NULL DEFAULT 0, backfill_until INTEGER NOT NULL DEFAULT 0)`,
	"CREATE INDEX IF NOT EXISTS pim_search_chat_dirty ON pim_search_chat (chat_id) WHERE dirty = 1",
	"CREATE INDEX IF NOT EXISTS pim_search_chat_backfill ON pim_search_chat (chat_id) WHERE backfill > 0",
	"CREATE INDEX IF NOT EXISTS pim_search_chat_awaiting ON pim_search_chat (chat_id) WHERE version = 0 AND internal = 0 AND deleted = 0 AND conversation_id IS NOT NULL",
	// Which messages were published (`deleted` 0), taken back since (1) or left out before they ever were (2). Their text is
	// read from pi's entries, which never change.
	"CREATE TABLE IF NOT EXISTS pim_search_message (chat_id TEXT NOT NULL, message_id INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (chat_id, message_id)) WITHOUT ROWID",
	"CREATE TABLE IF NOT EXISTS pim_search_log (seq INTEGER PRIMARY KEY, digest TEXT NOT NULL, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL)",
	"CREATE TABLE IF NOT EXISTS pim_search_log_part (seq INTEGER NOT NULL, part INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (seq, part)) WITHOUT ROWID",
];

/** UTF-16 units of one part of a batch: at most 1.5 MB of UTF-8, under a Durable Object's row limit. */
const PART = 500_000;
/** The chats `pim_search_chat_awaiting` lists. */
const AWAITING = "version = 0 AND internal = 0 AND deleted = 0 AND conversation_id IS NOT NULL";
/** Claimed ids checked in one recovery page. */
const RECORDS_PAGE = 500;
const utf8 = new TextEncoder();
const textBytes = (change: Change) => utf8.encode(change.type === "chat.upsert" ? change.title : change.type === "message.upsert" ? change.text : "").length;

export class FamilySearchExporter implements FamilySearchSource {
	readonly ownerId: string;
	readonly familyId: string;
	readonly #db: DurableSqliteStorage;
	readonly #limits: ExportLimits;
	readonly #now: () => number;
	#ticking: Promise<number | null> | undefined;

	private constructor(storage: DurableSqliteStorage, options: ExporterOptions) {
		this.#db = storage;
		this.ownerId = parseOwnerId(options.ownerId);
		this.familyId = parseFamilyId(options.familyId);
		this.#limits = { ...EXPORT_LIMITS, ...options.limits };
		this.#now = options.now ?? Date.now;
	}

	/** Over the storage `SqlitePiStorage` was opened on. The database belongs to the owner and family that first did this. */
	static open(storage: DurableSqliteStorage, options: ExporterOptions): FamilySearchExporter {
		const exporter = new FamilySearchExporter(storage, options);
		storage.transactionSync(() => {
			for (const statement of SCHEMA) storage.sql.exec(statement);
			const partition = partitionRow(storage);
			storage.sql.exec("INSERT OR IGNORE INTO pim_search_state (one, owner_id, family_id) VALUES (1, ?, ?)", exporter.ownerId, exporter.familyId);
			const state = exporter.#state();
			const owner = partition?.owner_id ?? state.owner_id;
			const family = partition?.partition_id ?? state.family_id;
			if (state.owner_id !== exporter.ownerId || state.family_id !== exporter.familyId || owner !== exporter.ownerId || family !== exporter.familyId) {
				throw new Error("This database is another owner's or family's");
			}
		});
		return exporter;
	}

	/** The last source commit read. The source outbox may be trimmed through this and no further. */
	sourceCursor(): number {
		return this.#state().cursor;
	}

	// ---- from the source and the application to the log ----

	/** Reads commits into batches, one transaction each, until the source is read, the log is full or the tick's share is used. */
	capture(): void {
		this.#readingTruth(() => {
			for (let read = 0; read < this.#limits.commitsPerTick; ) {
				const partition = partitionRow(this.#db);
				const { cursor, truth_fault } = this.#state();
				if (partition === undefined || truth_fault !== null) return;
				const head = partition.next_seq - 1;
				if (gapAt(cursor, partition)) {
					this.#recoverThrough(head);
					continue;
				}
				if (cursor >= head || this.#full()) return;
				const commit = readCommit(this.#db, cursor + 1);
				// A commit inside the outbox is gone or cut short: what it changed is read from the tables instead.
				if (commit === undefined) this.#recoverThrough(head);
				else {
					this.#db.transactionSync(() => this.#take(commit));
					read++;
				}
			}
		});
	}

	/** Whether there are commits to read and room for what they export, or a gap to recover from. */
	#sourceWaiting(): boolean {
		const partition = partitionRow(this.#db);
		const { cursor, truth_fault } = this.#state();
		if (partition === undefined || truth_fault !== null) return false;
		return gapAt(cursor, partition) || (partition.next_seq - 1 > cursor && !this.#full());
	}

	/** Gives up reading the outbox through `head`, and starts reading what it held from the family's tables. */
	#recoverThrough(head: number): void {
		const recovery: Recovery = { phase: "records", after: 0 };
		this.#exec("UPDATE pim_search_state SET cursor = ?, recovery = ?", head, JSON.stringify(recovery));
	}

	/** Records that the tables cannot be read whole, instead of failing every alarm. */
	#readingTruth(run: () => void): void {
		try {
			run();
		} catch (error) {
			if (!(error instanceof TruthUnreadable)) throw error;
			this.#exec("UPDATE pim_search_state SET truth_fault = 'truth_unreadable'");
		}
	}

	#take(commit: SourceCommit): void {
		if (commit.ownerId !== this.ownerId || commit.partitionId !== this.familyId) throw new Error("A commit of another family");
		const changes: Change[] = [];
		for (const change of commit.changes) {
			if (change.type === "conversation") this.#see(change, changes);
			else if (change.type === "entry") this.#takeEntry(change, changes);
		}
		this.#append(changes);
		this.#exec("UPDATE pim_search_state SET cursor = ?", commit.seq);
	}

	/** The source shows a conversation. What the application already said of its chat can now be told. */
	#see(at: { publicChatId: string; conversationId: number }, changes: Change[]): ChatRow {
		const before = this.#chat(at.publicChatId);
		if (before !== undefined && before.conversation_id !== null) return before;
		this.#exec(
			"INSERT INTO pim_search_chat (chat_id, conversation_id, internal) VALUES (?, ?, ?) ON CONFLICT (chat_id) DO UPDATE SET conversation_id = excluded.conversation_id, internal = excluded.internal",
			at.publicChatId,
			at.conversationId,
			Number(isInternalConversation(this.#db, at.conversationId)),
		);
		if (before !== undefined) this.#announce(at.publicChatId, changes);
		return this.#chat(at.publicChatId)!;
	}

	#takeEntry(change: Extract<SourceChange, { type: "entry" }>, changes: Change[]): void {
		const chat = this.#see(change, changes);
		if (chat.internal || chat.deleted) return;
		const entry = change.record;
		this.#takeBack(chat.chat_id, entry, changes);
		// Held until the application says what the chat is; its metadata then has these read from the entries.
		if (chat.version === 0) return;
		const message = searchMessage(entry);
		if (message !== undefined) this.#upsert(chat.chat_id, entry, message, changes);
	}

	/** A retry leaves messages out of the transcript. Only this chat's own are its rows. */
	#takeBack(chatId: string, entry: EntryRecord, changes: Change[]): void {
		for (const edit of entry.edits ?? []) {
			if (edit.action !== "omit") continue;
			const target = Number(edit.target);
			const row = this.#one<{ deleted: number }>("SELECT deleted FROM pim_search_message WHERE chat_id = ? AND message_id = ?", chatId, target);
			if (row === undefined) this.#exec("INSERT INTO pim_search_message (chat_id, message_id, deleted) VALUES (?, ?, 2)", chatId, target);
			else if (row.deleted === 0) {
				this.#exec("UPDATE pim_search_message SET deleted = 1 WHERE chat_id = ? AND message_id = ?", chatId, target);
				changes.push({ type: "message.delete", chatId, messageId: String(target) });
			}
		}
	}

	#upsert(chatId: string, entry: EntryRecord, message: SearchMessage, changes: Change[]): void {
		this.#exec("INSERT OR IGNORE INTO pim_search_message (chat_id, message_id) VALUES (?, ?)", chatId, Number(entry.id));
		changes.push({ type: "message.upsert", chatId, messageId: String(entry.id), ...message, updatedAt: messageTime(entry) });
	}

	// ---- recovery from the family's tables ----

	/** Has a chat's messages committed through the cursor read from its entries. */
	#readAgain(chatId: string): void {
		this.#exec("UPDATE pim_search_chat SET backfill = 1, backfill_after = 0, backfill_until = (SELECT cursor FROM pim_search_state) WHERE chat_id = ?", chatId);
	}

	/** Takes bounded pages, each with the progress it made in one transaction, so a stop anywhere loses nothing. */
	#recover(): void {
		this.#readingTruth(() => {
			for (let step = 0; step < this.#limits.recoveryStepsPerTick; step++) {
				if (this.#state().truth_fault !== null || this.#full()) return;
				if (!this.#db.transactionSync(() => this.#recoverPage())) return;
			}
		});
	}

	/** Returns false when there is nothing left to read. */
	#recoverPage(): boolean {
		const { recovery } = this.#state();
		if (recovery === null) {
			const chat = this.#one<ChatRow>("SELECT * FROM pim_search_chat WHERE backfill > 0 ORDER BY chat_id LIMIT 1");
			if (chat !== undefined) this.#readEntries(chat);
			return chat !== undefined;
		}
		const { phase, after } = JSON.parse(recovery) as Recovery;
		let next: Recovery | null;
		if (phase === "records") {
			const last = checkRecords(this.#db, after, RECORDS_PAGE);
			next = last === undefined ? { phase: "conversations", after: 0 } : { phase, after: last };
		} else {
			const page = conversationsAfter(this.#db, after, this.#limits.batchChanges);
			const changes: Change[] = [];
			for (const { id, chatId } of page) {
				const chat = this.#see({ publicChatId: chatId, conversationId: id }, changes);
				if (!chat.internal && !chat.deleted && chat.version > 0) this.#readAgain(chatId);
			}
			this.#append(changes);
			next = page.length < this.#limits.batchChanges ? null : { phase, after: page.at(-1)!.id };
		}
		this.#exec("UPDATE pim_search_state SET recovery = ?", next === null ? null : JSON.stringify(next));
		return true;
	}

	/**
	 * One page of a chat's entries: first everything retries left out is taken back, then the messages not yet published
	 * are. Entries never change, so a page read twice comes to the same.
	 */
	#readEntries(chat: ChatRow): void {
		const page = entriesAfter(this.#db, chat.conversation_id!, chat.backfill_after, chat.backfill_until, this.#limits.batchChanges);
		const changes: Change[] = [];
		let read = 0;
		let published = 0;
		let taken = 0;
		let after = chat.backfill_after;
		for (const { id, bytes } of page) {
			if (taken > 0 && (read + bytes > this.#limits.recoveryReadBytes || published > this.#limits.batchBytes)) break;
			const entry = readEntry(this.#db, chat.conversation_id!, id)!;
			read += bytes;
			if (chat.backfill === 1) this.#takeBack(chat.chat_id, entry, changes);
			else if (!this.#one("SELECT 1 AS found FROM pim_search_message WHERE chat_id = ? AND message_id = ?", chat.chat_id, id)) {
				const message = searchMessage(entry);
				if (message !== undefined) {
					this.#upsert(chat.chat_id, entry, message, changes);
					published += utf8.encode(message.text).length;
				}
			}
			after = id;
			taken++;
		}
		this.#append(changes);
		const done = taken === page.length && page.length < this.#limits.batchChanges;
		this.#exec("UPDATE pim_search_chat SET backfill = ?, backfill_after = ? WHERE chat_id = ?", done ? (chat.backfill === 1 ? 2 : 0) : chat.backfill, done ? 0 : after, chat.chat_id);
	}

	/** Chats whose text waits for `acceptChatMetadata`. A chat the application no longer has is answered with `deleted`. */
	chatsAwaitingMetadata(limit = 100, after = ""): string[] {
		return this.#all<{ chat_id: string }>(`SELECT chat_id FROM pim_search_chat WHERE ${AWAITING} AND chat_id > ? ORDER BY chat_id LIMIT ?`, after, limit).map((row) => row.chat_id);
	}

	/** Adds what the index does not yet know of a chat the source has shown. */
	#announce(chatId: string, changes: Change[]): void {
		const chat = this.#chat(chatId)!;
		this.#exec("UPDATE pim_search_chat SET dirty = 0 WHERE chat_id = ?", chatId);
		if (chat.conversation_id === null || chat.internal || chat.version === 0) return;
		const change = chatChange(chat);
		const emitted = change.type === "chat.upsert" ? chatRevision(change) : "deleted";
		if (chat.emitted === emitted) return;
		this.#exec("UPDATE pim_search_chat SET emitted = ? WHERE chat_id = ?", emitted, chatId);
		changes.push(change);
	}

	/**
	 * Takes what the application says of a chat. Repeats and older versions change nothing, except that a delete always
	 * counts. The index hears of it once the source has shown the chat in this family, so a chat of another family that is
	 * sent here by mistake is never claimed.
	 */
	acceptChatMetadata(input: ChatMetadata): MetadataResult {
		if (input.ownerId !== this.ownerId) throw new Error("Metadata of another owner's chat");
		if (!isId(input.chatId) || !Number.isSafeInteger(input.version) || input.version < 1 || !Number.isSafeInteger(input.updatedAt) || input.updatedAt < 0) throw new RangeError("Chat metadata needs a chat id, a version from 1 and a time");
		return this.#db.transactionSync((): MetadataResult => {
			const before = this.#chat(input.chatId);
			if (before?.deleted) return { status: "deleted" };
			if (!input.deleted && before !== undefined && input.version <= before.version) return { status: "stale" };
			const fields = input.deleted ? { agentId: null, title: null, archived: false } : searchChat(input);
			const changed = input.deleted || before === undefined || before.version === 0 || before.agent_id !== fields.agentId || before.title !== fields.title || before.archived !== Number(fields.archived);
			this.#exec(
				`INSERT INTO pim_search_chat (chat_id, version, deleted, agent_id, title, archived, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT (chat_id) DO UPDATE SET version = max(version, excluded.version), deleted = excluded.deleted, agent_id = excluded.agent_id, title = excluded.title, archived = excluded.archived, updated_at = excluded.updated_at`,
				input.chatId,
				input.version,
				Number(input.deleted),
				fields.agentId,
				fields.title,
				Number(fields.archived),
				input.updatedAt,
			);
			if (input.deleted) {
				this.#exec("DELETE FROM pim_search_message WHERE chat_id = ?", input.chatId);
				this.#exec("UPDATE pim_search_chat SET backfill = 0 WHERE chat_id = ?", input.chatId);
			} else if ((before?.version ?? 0) === 0 && before !== undefined && before.conversation_id !== null && !before.internal) {
				// What was committed of it until now was held back.
				this.#readAgain(input.chatId);
			}
			if (!changed) return { status: "unchanged" };
			// A delete is small and goes at once. Other changes wait for room, and only the latest of them is sent.
			if (input.deleted || !this.#full()) {
				const changes: Change[] = [];
				this.#announce(input.chatId, changes);
				this.#append(changes);
			} else this.#exec("UPDATE pim_search_chat SET dirty = 1 WHERE chat_id = ?", input.chatId);
			return { status: "applied" };
		});
	}

	#announceWaiting(): void {
		for (const { chat_id } of this.#all<{ chat_id: string }>("SELECT chat_id FROM pim_search_chat WHERE dirty = 1 ORDER BY chat_id LIMIT ?", this.#limits.batchChanges)) {
			if (this.#full()) return;
			this.#db.transactionSync(() => {
				const changes: Change[] = [];
				this.#announce(chat_id, changes);
				this.#append(changes);
			});
		}
	}

	/** Numbers the changes into batches within the limits. Inside the caller's transaction. */
	#append(changes: readonly Change[]): void {
		let group: Change[] = [];
		let bytes = 0;
		const flush = () => {
			if (group.length === 0) return;
			const seq = this.#state().last_seq + 1;
			const json = JSON.stringify(parseFamilyBatch({ v: 1, ownerId: this.ownerId, familyId: this.familyId, seq, changes: group }));
			this.#exec("INSERT INTO pim_search_log (seq, digest, bytes, created_at) VALUES (?, ?, ?, ?)", seq, sha256(json), utf8.encode(json).length, this.#now());
			for (let start = 0, part = 0; start < json.length; part++) {
				let end = Math.min(start + PART, json.length);
				// A split surrogate pair would be stored as two replacement characters.
				const last = json.charCodeAt(end - 1);
				if (end < json.length && last >= 0xd800 && last <= 0xdbff) end--;
				this.#exec("INSERT INTO pim_search_log_part (seq, part, data) VALUES (?, ?, ?)", seq, part, json.slice(start, end));
				start = end;
			}
			this.#exec("UPDATE pim_search_state SET last_seq = ?", seq);
			group = [];
			bytes = 0;
		};
		for (const change of changes) {
			const size = textBytes(change);
			if (group.length >= this.#limits.batchChanges || (group.length > 0 && bytes + size > this.#limits.batchBytes)) flush();
			group.push(change);
			bytes += size;
		}
		flush();
	}

	#full(): boolean {
		const log = this.#one<{ batches: number; bytes: number }>("SELECT count(*) AS batches, ifnull(sum(bytes), 0) AS bytes FROM pim_search_log")!;
		return log.batches >= this.#limits.logBatches || log.bytes >= this.#limits.logBytes;
	}

	/** A batch of the log, or undefined when it was applied and dropped. */
	#load(seq: number): { batch: FamilyBatch; digest: string; bytes: number } | undefined {
		const row = this.#one<{ digest: string; bytes: number }>("SELECT digest, bytes FROM pim_search_log WHERE seq = ?", seq);
		if (row === undefined) return undefined;
		const json = this.#all<{ data: string }>("SELECT data FROM pim_search_log_part WHERE seq = ? ORDER BY part", seq).map((part) => part.data).join("");
		return { batch: JSON.parse(json) as FamilyBatch, ...row };
	}

	/** What the family's storage says of these messages now, for the gateway's guard. */
	visibleMessages(refs: readonly MessageRef[]) {
		return visibleMessages(this.#db, refs);
	}

	// ---- delivery ----

	async readSearchBatch(ref: Parameters<FamilySearchSource["readSearchBatch"]>[0]): Promise<FamilyBatch | null> {
		this.#mine(ref);
		const found = this.#load(ref.seq);
		return found !== undefined && found.digest === ref.digest ? found.batch : null;
	}

	async searchDelivered(report: DeliveryReport): Promise<void> {
		this.#mine(report);
		this.#db.transactionSync(() => {
			const state = this.#state();
			const logged = this.#one<{ digest: string }>("SELECT digest FROM pim_search_log WHERE seq = ?", report.seq);
			if (logged !== undefined && logged.digest !== report.digest) return;
			const { result } = report;
			if (result.status === "applied" || result.status === "duplicate" || result.status === "staged") return this.#acknowledge(result.seq);
			if (report.seq <= state.acked_seq) return;
			if (result.status === "rejected") {
				if (logged !== undefined) this.#exec("UPDATE pim_search_state SET blocked_reason = ?, blocked_seq = ?", result.reason, report.seq);
			} else if (result.status === "gap" && result.replayFrom <= report.after) {
				// It had already acknowledged that batch when this one was sent, so it has lost it since.
				this.#exec("UPDATE pim_search_state SET lost = 1");
			} else {
				// Out of order, or a batch before this one went missing: send again from the watermark soon.
				const soon = this.#now() + Math.ceil(Math.min(this.#limits.ackTimeoutMs, this.#backoff(state.attempts) / 16));
				this.#exec("UPDATE pim_search_state SET retry_at = min(ifnull(retry_at, ?), ?)", soon, soon);
			}
		});
	}

	/** The index has applied every batch through `watermark`. */
	#acknowledge(watermark: number): void {
		const state = this.#state();
		if (watermark > state.last_seq) return this.#exec("UPDATE pim_search_state SET blocked_reason = 'sink_ahead', blocked_seq = ?", state.last_seq);
		if (watermark <= state.acked_seq) return;
		const now = this.#now();
		this.#exec(
			"UPDATE pim_search_state SET acked_seq = ?, sent_through = max(sent_through, ?), attempts = 0, hold_until = 0, retry_at = ?, last_ack_at = ?, last_error = NULL",
			watermark,
			watermark,
			now + this.#limits.ackTimeoutMs,
			now,
		);
		if (state.blocked_seq !== null && state.blocked_seq <= watermark) this.#exec("UPDATE pim_search_state SET blocked_reason = NULL, blocked_seq = NULL");
		this.#trim();
	}

	/** Drops applied batches, keeping those a rebuild under way has yet to replay. */
	#trim(): void {
		const state = this.#state();
		const rebuild = parseRebuild(state.rebuild);
		const through = rebuild === null || rebuild.phase === "begin" ? state.acked_seq : Math.min(state.acked_seq, rebuild.snapshotSeq);
		this.#exec("DELETE FROM pim_search_log WHERE seq <= ?", through);
		this.#exec("DELETE FROM pim_search_log_part WHERE seq <= ?", through);
	}

	/** The batches that may be sent: after the watermark, within the window and before a rejected one. */
	#top(state: State): number {
		return Math.min(state.last_seq, state.acked_seq + this.#limits.window, state.blocked_seq === null ? Number.MAX_SAFE_INTEGER : state.blocked_seq - 1);
	}

	async #publish(send: ExportTransport["send"]): Promise<void> {
		const state = this.#state();
		const now = this.#now();
		const top = this.#top(state);
		if (state.lost || now < state.hold_until || top <= state.acked_seq) return;
		let sent = Math.max(state.sent_through, state.acked_seq);
		let { attempts, retry_at: retryAt } = state;
		// No acknowledgement in time: the queue lost it, or the consumer or the index is down.
		if (retryAt !== null && now >= retryAt && sent > state.acked_seq) {
			sent = state.acked_seq;
			attempts++;
		}
		if (sent >= top) return;
		if (retryAt === null || sent === state.acked_seq) retryAt = now + this.#backoff(attempts);
		this.#exec("UPDATE pim_search_state SET sent_through = ?, attempts = ?, retry_at = ?", top, attempts, retryAt);
		for (let seq = sent + 1; seq <= top; seq++) {
			const found = this.#load(seq);
			if (found === undefined) continue;
			const message: SearchQueueMessage = { v: 1, ownerId: this.ownerId, familyId: this.familyId, seq, digest: found.digest, after: this.#state().acked_seq, ...(found.bytes <= this.#limits.inlineBytes ? { batch: found.batch } : {}) };
			try {
				await send(message);
			} catch {
				const failed = this.#state().attempts + 1;
				this.#exec("UPDATE pim_search_state SET sent_through = ?, attempts = ?, hold_until = ?, last_error = 'send_failed'", seq - 1, failed, this.#now() + this.#backoff(failed));
				return;
			}
		}
	}

	#backoff(attempts: number): number {
		return Math.min(this.#limits.maxBackoffMs, this.#limits.ackTimeoutMs * 2 ** Math.min(attempts, 20));
	}

	// ---- the alarm ----

	/**
	 * One bounded round: read the source, carry a rebuild on, publish what is due. Returns `nextDeadline()`. The host calls
	 * it from the alarm it shares with execution, and after a commit or a metadata change.
	 */
	tick(transport: ExportTransport): Promise<number | null> {
		this.#ticking ??= (async () => {
			this.capture();
			this.#announceWaiting();
			this.#recover();
			await this.#rebuildStep(transport.index);
			await this.#publish(transport.send);
			return this.nextDeadline();
		})().finally(() => {
			this.#ticking = undefined;
		});
		return this.#ticking;
	}

	/**
	 * When `tick` next has something to do, in Unix milliseconds, or null when it waits for a new commit, change or report.
	 * Arm the shared alarm with `armAlarm`.
	 */
	nextDeadline(): number | null {
		const state = this.#state();
		const now = this.#now();
		const times: number[] = [];
		if (this.#sourceWaiting() || (!this.#full() && this.#one("SELECT 1 AS found FROM pim_search_chat WHERE dirty = 1 LIMIT 1"))) times.push(now);
		if (state.truth_fault === null && !this.#full() && (state.recovery !== null || this.#backfilling())) times.push(now);
		if (state.truth_fault === null && (state.rebuild !== null || state.lost)) times.push(Math.max(now, state.rebuild_hold));
		const top = this.#top(state);
		if (!state.lost && top > state.acked_seq) {
			const waiting = Math.max(state.sent_through, state.acked_seq) >= top;
			times.push(Math.max(now, state.hold_until, waiting ? (state.retry_at ?? now) : 0));
		}
		return times.length === 0 ? null : Math.ceil(Math.min(...times));
	}

	#backfilling(): boolean {
		return this.#one("SELECT 1 AS found FROM pim_search_chat WHERE backfill > 0 LIMIT 1") !== undefined;
	}

	health(): ExportHealth {
		const state = this.#state();
		const partition = partitionRow(this.#db);
		const head = (partition?.next_seq ?? 1) - 1;
		const log = this.#one<{ bytes: number; oldest: number | null }>("SELECT ifnull(sum(bytes), 0) AS bytes, min(CASE WHEN seq > ? THEN created_at END) AS oldest FROM pim_search_log", state.acked_seq)!;
		const rebuild = parseRebuild(state.rebuild);
		const reason = state.truth_fault ?? state.blocked_reason;
		const blocked = reason === null ? null : { reason, seq: state.truth_fault === null ? state.blocked_seq : null };
		const recovery = state.recovery !== null ? { phase: (JSON.parse(state.recovery) as Recovery).phase } : this.#backfilling() ? { phase: "messages" as const } : null;
		const gap = partition !== undefined && gapAt(state.cursor, partition);
		const awaiting = this.#one<{ n: number }>(`SELECT count(*) AS n FROM pim_search_chat WHERE ${AWAITING}`)!.n;
		const behind = state.acked_seq < state.last_seq || state.cursor < head;
		return {
			status: blocked ? "blocked" : rebuild || state.lost ? "rebuilding" : recovery || gap ? "recovering" : awaiting > 0 ? "incomplete" : behind ? "lagging" : "ok",
			sourceLag: head - state.cursor,
			sourceCursor: state.cursor,
			lastSeq: state.last_seq,
			ackedSeq: state.acked_seq,
			logBytes: log.bytes,
			oldestPendingMs: log.oldest === null ? 0 : this.#now() - log.oldest,
			attempts: state.attempts,
			recovery,
			awaitingMetadata: awaiting,
			blocked,
			rebuild: rebuild === null ? null : { phase: rebuild.phase, ageMs: rebuild.phase === "begin" ? 0 : this.#now() - rebuild.startedAt },
			lastAckAt: state.last_ack_at,
			lastError: state.last_error,
		};
	}

	/** Tries again, after what rejected a batch or made the tables unreadable has been fixed. Nothing is ever skipped. */
	release(): void {
		this.#exec("UPDATE pim_search_state SET blocked_reason = NULL, blocked_seq = NULL, truth_fault = NULL, sent_through = acked_seq, attempts = 0, hold_until = 0");
	}

	// ---- rebuild ----

	/** Rebuilds this family's rows in the index from a snapshot and the batches after it, over the next ticks. */
	requestRebuild(): void {
		this.#exec(`UPDATE pim_search_state SET rebuild = ifnull(rebuild, '{"phase":"begin"}'), rebuild_hold = 0, rebuild_failures = 0`);
	}

	async #rebuildStep(index: ExportTransport["index"]): Promise<void> {
		if (this.#state().lost) this.#exec(`UPDATE pim_search_state SET rebuild = ifnull(rebuild, '{"phase":"begin"}')`);
		if (this.#now() < this.#state().rebuild_hold || this.#state().truth_fault !== null) return;
		try {
			for (let step = 0; step < this.#limits.rebuildStepsPerTick; step++) {
				let rebuild = parseRebuild(this.#state().rebuild);
				if (rebuild === null) return;
				if (rebuild.phase !== "begin" && this.#now() - rebuild.startedAt > this.#limits.rebuildLifetimeMs) rebuild = { phase: "begin" };
				const refused = await this.#advance(index, rebuild);
				if (refused === undefined) continue;
				// The index replaced or dropped it: start over.
				if (refused === "unknown_rebuild") this.#saveRebuild({ phase: "begin" });
				else return await this.#giveUp(index, refused);
			}
		} catch (error) {
			if (error instanceof TruthUnreadable) return this.#exec("UPDATE pim_search_state SET truth_fault = 'truth_unreadable'");
			const failures = this.#state().rebuild_failures + 1;
			this.#exec("UPDATE pim_search_state SET rebuild_failures = ?, rebuild_hold = ?, last_error = 'rebuild_unreachable'", failures, this.#now() + this.#backoff(failures));
		}
	}

	/** Replaces the rebuild with an empty one, so the index deletes the text it staged, and tries again later. */
	async #giveUp(index: ExportTransport["index"], reason: string): Promise<void> {
		await index.beginRebuild(this.ownerId, this.familyId, this.#state().last_seq);
		const failures = this.#state().rebuild_failures + 1;
		this.#exec("UPDATE pim_search_state SET rebuild = NULL, rebuild_failures = ?, rebuild_hold = ?, last_error = ?", failures, this.#now() + this.#backoff(failures), `rebuild_${reason}`);
		this.#trim();
	}

	/** One call to the index. Returns the reason when it refuses. */
	async #advance(index: ExportTransport["index"], rebuild: Rebuild): Promise<string | undefined> {
		const { ownerId, familyId } = this;
		if (rebuild.phase === "begin") {
			this.capture();
			const snapshotSeq = this.#state().last_seq;
			const begun = await index.beginRebuild(ownerId, familyId, snapshotSeq);
			if (begun.status === "rejected") return begun.reason;
			this.#saveRebuild({ phase: "chats", id: begun.rebuildId, snapshotSeq, startedAt: this.#now(), after: ["", 0], next: 0 });
		} else if (rebuild.phase !== "tail") {
			// The rows as they are now, which is at least as new as `snapshotSeq`: the tail brings a later state to the same end.
			const page = this.#snapshot(rebuild.phase, rebuild.after);
			if (page.changes.length > 0) {
				const staged = await index.stageSnapshot(ownerId, familyId, rebuild.id, page.changes);
				if (staged.status === "rejected") return staged.reason;
			}
			if (!page.done) this.#saveRebuild({ ...rebuild, after: page.after });
			else if (rebuild.phase === "chats") this.#saveRebuild({ ...rebuild, phase: "messages", after: ["", 0] });
			else {
				const sealed = await index.sealRebuild(ownerId, familyId, rebuild.id);
				if (sealed.status === "rejected") return sealed.reason;
				this.#saveRebuild({ ...rebuild, phase: "tail", next: sealed.replayFrom });
			}
		} else if (rebuild.next <= this.#state().last_seq) {
			const found = this.#load(rebuild.next);
			// Dropped from the log: the snapshot no longer meets the tail.
			if (found === undefined) return void this.#saveRebuild({ phase: "begin" });
			const applied = await index.apply(found.batch);
			if (applied.status === "rejected") return applied.reason;
			if (applied.status === "applied" || applied.status === "duplicate") this.#db.transactionSync(() => this.#acknowledge(applied.seq));
			this.#saveRebuild({ ...rebuild, next: applied.status === "gap" ? applied.replayFrom : rebuild.next + 1 });
		} else {
			const committed = await index.commitRebuild(ownerId, familyId, rebuild.id);
			if (committed.status === "rejected") return committed.reason;
			if (committed.status === "behind") {
				// The log cannot catch up with an index that is ahead of it, as after this database was restored to an earlier time.
				if (committed.through > this.#state().last_seq) return "sink_ahead";
				return void this.#saveRebuild({ ...rebuild, next: committed.replayFrom });
			}
			this.#db.transactionSync(() => {
				this.#exec("UPDATE pim_search_state SET rebuild = NULL, lost = 0, rebuild_failures = 0, last_error = NULL");
				this.#acknowledge(committed.seq);
				this.#trim();
			});
		}
		return undefined;
	}

	#snapshot(phase: "chats" | "messages", after: readonly [string, number]): { changes: Change[]; after: readonly [string, number]; done: boolean } {
		const limit = this.#limits.batchChanges;
		const found =
			phase === "chats"
				? this.#all<ChatRow & { message_id?: number }>("SELECT * FROM pim_search_chat WHERE chat_id > ? AND conversation_id IS NOT NULL AND internal = 0 AND version > 0 ORDER BY chat_id LIMIT ?", after[0], limit)
				: this.#all<ChatRow & { message_id?: number; message_deleted?: number }>(
						`SELECT m.chat_id, m.message_id, m.deleted AS message_deleted, c.conversation_id FROM pim_search_message m JOIN pim_search_chat c ON c.chat_id = m.chat_id
						 WHERE (m.chat_id, m.message_id) > (?, ?) AND m.deleted < 2 AND c.internal = 0 AND c.deleted = 0 ORDER BY m.chat_id, m.message_id LIMIT ?`,
						after[0],
						after[1],
						limit,
					);
		const changes: Change[] = [];
		let bytes = 0;
		let last = after;
		let taken = 0;
		for (const row of found) {
			let change: Change | undefined;
			if (phase === "chats") change = chatChange(row);
			else if ((row as { message_deleted?: number }).message_deleted) change = { type: "message.delete", chatId: row.chat_id, messageId: String(row.message_id) };
			else {
				const entry = readEntry(this.#db, row.conversation_id!, row.message_id!);
				const message = entry && searchMessage(entry);
				if (entry && message) change = { type: "message.upsert", chatId: row.chat_id, messageId: String(row.message_id), ...message, updatedAt: messageTime(entry) };
			}
			const size = change ? textBytes(change) : 0;
			if (changes.length > 0 && bytes + size > this.#limits.batchBytes) break;
			if (change) changes.push(change);
			bytes += size;
			last = [row.chat_id, row.message_id ?? 0];
			taken++;
		}
		return { changes, after: last, done: taken === found.length && found.length < limit };
	}

	#saveRebuild(rebuild: Rebuild): void {
		this.#exec("UPDATE pim_search_state SET rebuild = ?", JSON.stringify(rebuild));
	}

	// ---- SQL ----

	#mine(ref: { ownerId: string; familyId: string }): void {
		if (ref.ownerId !== this.ownerId || ref.familyId !== this.familyId) throw new Error("This family is not the one asked for");
	}

	#state(): State {
		return this.#one<State>("SELECT * FROM pim_search_state WHERE one = 1")!;
	}

	#chat(chatId: string): ChatRow | undefined {
		return this.#one<ChatRow>("SELECT * FROM pim_search_chat WHERE chat_id = ?", chatId);
	}

	#all<T>(query: string, ...bindings: SqlValue[]): T[] {
		return rows<T>(this.#db, query, ...bindings);
	}

	#one<T>(query: string, ...bindings: SqlValue[]): T | undefined {
		return this.#all<T>(query, ...bindings)[0];
	}

	#exec(query: string, ...bindings: SqlValue[]): void {
		this.#db.sql.exec(query, ...bindings).toArray();
	}
}

/** The outbox no longer holds what comes after the cursor. */
const gapAt = (cursor: number, partition: { trimmed_seq: number }): boolean => cursor < partition.trimmed_seq;

const parseRebuild = (value: string | null): Rebuild | null => (value === null ? null : (JSON.parse(value) as Rebuild));

/** The change that tells the index what a chat's row holds. */
const chatChange = (chat: ChatRow): Change =>
	chat.deleted
		? { type: "chat.delete", chatId: chat.chat_id }
		: { type: "chat.upsert", chatId: chat.chat_id, agentId: chat.agent_id!, title: chat.title!, archived: chat.archived === 1, updatedAt: chat.updated_at! };
