/**
 * pi-durable's `Storage` on the embedded SQLite of a Cloudflare Durable Object, for one partition (one conversation
 * family, or an owner's home) of one owner. It follows `PgPiStorage`: the same batches, refusals, scans and documents.
 * One database holds one partition, so no row carries an owner or a partition.
 *
 * A batch is prepared first (pictures go to the object store, explicit ids raise the owner's sequence) and then written
 * in one `transactionSync` with nothing awaited inside it: the fence, the records, the receipt, the source outbox and
 * the caller's `enqueue`.
 */
import type { Context } from "@earendil-works/chord/context";
import type {
	CommitResult,
	ConversationId,
	ConversationQuery,
	ConversationRecord,
	Cursor,
	DocumentAddress,
	DocumentId,
	DocumentPoint,
	DocumentQuery,
	DocumentRecord,
	EntryId,
	EntryQuery,
	EntryRecord,
	Id,
	Page,
	ScanOrder,
	Seq,
	Storage,
	StorageWrite,
	StoredDocument,
	SubmissionId,
	SubmissionQuery,
	SubmissionRecord,
	TaskId,
	TaskQuery,
} from "@earendil-works/pi-durable";
import { LiveDoc } from "@earendil-works/pi-durable";
import { type EntryMedia, mediaRefsIn } from "./entry-media.ts";
import { OwnershipLost, StorageRejected, type UnconfirmedBatch, UnconfirmedCommit } from "./errors.ts";
import { IdAllocator, type IdSource } from "./id-allocator.ts";
import {
	aliveAt,
	type AmbiguousOutcome,
	type AnyTask,
	type Batch,
	changedDocumentIds,
	copyAsCreate,
	type DocAction,
	type DocContent,
	docRecord,
	documentActions,
	type DocumentWrite,
	ident,
	identOrNull,
	isCurrentOnly,
	pageOf,
	parse,
	prepareBatch,
	replayDocument,
	scanStart,
	scopeIdOf,
} from "./records.ts";
import { type ChunkScope, createSchema, dropText, type DurableSqliteStorage, getText, partitionRow, putText, rows, SCHEMA_VERSION, type SqlValue } from "./sqlite-db.ts";
import { type SourceChange, type SourceCommit, sourceCommit, type SourcePolicy, type StoredChange } from "./sqlite-outbox.ts";

const MAX_ID = Number.MAX_SAFE_INTEGER;

export type SqlitePiStorageOptions = {
	/** `ctx.storage` of the partition's Durable Object. */
	readonly storage: DurableSqliteStorage;
	readonly ownerId: string;
	readonly partitionId: string;
	/** Only an owner's home partition holds conversation 1. */
	readonly kind: "home" | "family";
	/** The owner's one id sequence, shared by all of their partitions. */
	readonly ids: IdSource;
	/** Where the pictures of entries are kept, as for `PgPiStorage`. */
	readonly media?: EntryMedia;
	/** What the source outbox copies of each commit; default `full`. It changes nothing pi stores or reads. */
	readonly sourcePolicy?: SourcePolicy;
	/**
	 * Called inside each commit's transaction, after its records and outbox rows are written, to enqueue the caller's own
	 * work atomically with them through `sql`. It must be synchronous. If it throws, the batch is rolled back: a
	 * `StorageRejected` refuses it, anything else fails the commit.
	 */
	readonly enqueue?: (commit: SourceCommit, sql: DurableSqliteStorage["sql"]) => void;
};

type Segment = { conversation_id: number; upper: number };
type Row = { id: number; record: string };
type DocRow = { id: number; scope_kind: string; history: string | null; created_at: number; retired_at: number | null; record: string };
type Filter = [clause: string, value: SqlValue | undefined];

export class SqlitePiStorage implements Storage {
	readonly ownerId: string;
	readonly partitionId: string;
	/** The fence this instance commits with. Opening the database again takes a higher one and ends this instance's writes. */
	readonly epoch: number;
	readonly #db: DurableSqliteStorage;
	readonly #home: boolean;
	readonly #ids: IdAllocator;
	readonly #media: EntryMedia | undefined;
	readonly #enqueue: SqlitePiStorageOptions["enqueue"];
	readonly #sourcePolicy: SourcePolicy;
	#closed = false;
	#unconfirmed: readonly UnconfirmedBatch[] | undefined;
	#reservedPublicChat: string | undefined;

	private constructor(options: SqlitePiStorageOptions, epoch: number, maxId: number) {
		this.#db = options.storage;
		this.ownerId = options.ownerId;
		this.partitionId = options.partitionId;
		this.epoch = epoch;
		this.#home = options.kind === "home";
		this.#ids = new IdAllocator(options.ids);
		this.#ids.startAt(maxId);
		this.#media = options.media;
		this.#enqueue = options.enqueue;
		this.#sourcePolicy = options.sourcePolicy ?? "full";
	}

	/**
	 * Take ownership of the partition's database, creating it on first use. A database belongs to the owner, partition and
	 * kind that created it. Call it before `Harness.open`, which rewrites live tasks.
	 */
	static async open(options: SqlitePiStorageOptions): Promise<SqlitePiStorage> {
		const { storage, ownerId, partitionId, kind } = options;
		const claimed = storage.transactionSync(() => {
			createSchema(storage);
			const row = partitionRow(storage);
			if (row === undefined) {
				storage.sql.exec(
					"INSERT INTO pim_rt_partition (singleton, schema_version, owner_id, partition_id, kind, epoch, next_seq, max_id, trimmed_seq) VALUES (1, ?, ?, ?, ?, 1, 1, 0, 0)",
					SCHEMA_VERSION,
					ownerId,
					partitionId,
					kind,
				);
				return { epoch: 1, maxId: 0 };
			}
			if (row.schema_version !== SCHEMA_VERSION) throw new Error(`This database has schema version ${row.schema_version}; this code reads ${SCHEMA_VERSION}`);
			if (row.owner_id !== ownerId || row.partition_id !== partitionId || row.kind !== kind) {
				throw new Error(`This database is the ${row.kind} partition ${row.partition_id} of owner ${row.owner_id}, not the ${kind} partition ${partitionId} of owner ${ownerId}`);
			}
			storage.sql.exec("UPDATE pim_rt_partition SET epoch = epoch + 1 WHERE singleton = 1");
			return { epoch: row.epoch + 1, maxId: row.max_id };
		});
		await storage.sync();
		return new SqlitePiStorage(options, claimed.epoch, claimed.maxId);
	}

	/** The public chat id (a UUID) the next conversation this storage creates will have, as `PgPiStorage.reservePublicChatId`. */
	reservePublicChatId(publicChatId: string): void {
		this.#reservedPublicChat = publicChatId;
	}

	/**
	 * The batches whose durability is unknown, if a commit failed that way, in the order they were written; the storage
	 * refuses everything until it is reopened. `reconcileSqliteCommit` then says of each whether it landed.
	 */
	get ambiguousBatches(): readonly UnconfirmedBatch[] | undefined {
		return this.#unconfirmed;
	}

	async mintId<I extends Id<string>>(): Promise<I> {
		this.#assertUsable();
		return this.#ids.mint<I>();
	}

	// ---- commit ----

	async commit(batches: readonly (readonly StorageWrite[])[], receive: (index: number, seq: Seq) => void, _context: Context): Promise<CommitResult> {
		const stored: { seq: Seq; batchId: string }[] = [];
		let refused: StorageRejected | undefined;
		try {
			for (const writes of batches) {
				try {
					stored.push(await this.#commitBatch(writes));
				} catch (error) {
					if (!(error instanceof StorageRejected)) throw error;
					refused = error;
					break;
				}
			}
		} finally {
			// Receipts are handed over only for a durable prefix, also when a later batch failed.
			if (stored.length > 0) {
				await this.#confirm(stored);
				for (const [index, { seq }] of stored.entries()) receive(index, seq);
			}
		}
		return refused === undefined ? { kind: "stored", stored: stored.length } : { kind: "refused", stored: stored.length, refused };
	}

	/**
	 * Wait until the writes are durable. If that fails, whether they landed is unknown: the storage is poisoned and keeps
	 * every batch of the call, because an earlier one may have landed without a later one (other work is awaited between
	 * them). `reconcileSqliteCommit` answers for each after a reopen.
	 */
	async #confirm(batches: readonly UnconfirmedBatch[]): Promise<void> {
		try {
			await this.#db.sync();
		} catch (error) {
			this.#unconfirmed = batches.map(({ batchId, seq }) => ({ batchId, seq }));
			throw new UnconfirmedCommit(this.#unconfirmed, { cause: error });
		}
	}

	async #commitBatch(writes: readonly StorageWrite[]): Promise<{ seq: Seq; batchId: string }> {
		this.#assertUsable();
		const batch = prepareBatch(writes);
		if (this.#media !== undefined) batch.entries = await Promise.all(batch.entries.map((entry) => this.#media!.offload(this.ownerId, entry)));
		await this.#ids.observe(batch.maxId);
		this.#assertUsable();
		const batchId = crypto.randomUUID();
		const { seq, usedReserved } = this.#db.transactionSync(() => this.#apply(batch, batchId));
		if (usedReserved) this.#reservedPublicChat = undefined;
		return { seq: seq as Seq, batchId };
	}

	/** Everything one batch writes. Runs inside `transactionSync`: nothing here may await. */
	#apply(batch: Batch, batchId: string): { seq: number; usedReserved: boolean } {
		const partition = partitionRow(this.#db);
		if (partition === undefined || partition.epoch !== this.epoch) {
			throw new OwnershipLost(this.partitionId, BigInt(this.epoch), `the database was opened again, at epoch ${partition?.epoch}`);
		}
		const seq = partition.next_seq;
		if (!this.#home && batch.conversations.some((c) => c.id === 1)) throw new StorageRejected("The root conversation 1 belongs to the home partition");
		this.#claimIds(batch);
		this.#db.sql.exec("UPDATE pim_rt_partition SET next_seq = ?, max_id = max(max_id, ?) WHERE singleton = 1", seq + 1, batch.maxId);
		const publicIds = this.#writeConversations(batch);
		this.#checkReferences(batch);
		this.#writeEntries(batch, seq);
		this.#writeTasks(batch);
		this.#writeSubmissions(batch);
		const documents = this.#writeDocuments(batch, seq);

		const committedAt = Date.now();
		const changes = this.#changes(batch, publicIds.ids, documents).map((change) => JSON.stringify(change));
		const bytes = changes.reduce((sum, change) => sum + utf8.encode(change).length, 0);
		this.#db.sql.exec("INSERT INTO pim_rt_receipts (seq, batch_id, epoch, write_count, committed_at, bytes) VALUES (?, ?, ?, ?, ?, ?)", seq, batchId, this.epoch, batch.count, committedAt, bytes);
		for (const [index, change] of changes.entries()) {
			this.#db.sql.exec("INSERT INTO pim_rt_outbox (seq, ordinal, change) VALUES (?, ?, ?)", seq, index + 1, putText(this.#db, "outbox", seq, change, index + 1));
		}
		if (this.#enqueue !== undefined) {
			// Parsed back from what was stored: the caller shares no object with pi, and sees what a reader will.
			const header = { ownerId: this.ownerId, partitionId: this.partitionId, seq, batchId, committedAt: new Date(committedAt).toISOString() };
			const result: unknown = this.#enqueue(sourceCommit(header, changes), this.#db.sql);
			const pending = result as PromiseLike<unknown> | undefined;
			if (typeof pending?.then === "function") {
				pending.then(undefined, () => {});
				throw new TypeError("enqueue must be synchronous: it runs inside the commit's transaction");
			}
		}
		return { seq, usedReserved: publicIds.usedReserved };
	}

	/** Record every new id; a duplicate of another record's id refuses the batch. */
	#claimIds(batch: Batch): void {
		const claims: [id: number, kind: string][] = [
			...batch.conversations.map((v): [number, string] => [v.id, "conversation"]),
			...batch.entries.map((v): [number, string] => [v.id, "entry"]),
			...batch.tasks.map((v): [number, string] => [v.id, "task"]),
			...batch.submissions.map((v): [number, string] => [v.id, "submission"]),
			...batch.documents.flatMap((d): [number, string][] => (d.type === "document.create" || d.type === "document.copy" ? [[d.record.id, "document"]] : [])),
		];
		for (const [id, kind] of claims) {
			if (!Number.isSafeInteger(id) || id < 1) throw new StorageRejected(`ID ${id} is not a valid record ID`);
			const earlier = rows<{ kind: string }>(this.#db, "SELECT kind FROM pim_rt_record_ids WHERE id = ?", id)[0];
			if (earlier === undefined) this.#db.sql.exec("INSERT INTO pim_rt_record_ids (id, kind) VALUES (?, ?)", id, kind);
			// A task or submission is written again as it moves on.
			else if ((kind !== "task" && kind !== "submission") || earlier.kind !== kind) throw new StorageRejected(`ID ${id} already belongs to ${earlier.kind}`);
		}
	}

	#writeConversations(batch: Batch): { ids: Map<number, string>; usedReserved: boolean } {
		// The reserved public chat id goes to the first conversation that is not the root.
		const reservedFor = this.#reservedPublicChat === undefined ? undefined : batch.conversations.find((c) => c.id !== 1)?.id;
		const ids = new Map<number, string>();
		for (const c of batch.conversations) {
			const publicChatId = c.id === reservedFor ? (this.#reservedPublicChat as string) : crypto.randomUUID();
			ids.set(c.id, publicChatId);
			this.#db.sql.exec(
				"INSERT INTO pim_rt_conversations (id, parent_conversation_id, parent_at, owner_conversation_id, owner_task_id, public_chat_id, record) VALUES (?, ?, ?, ?, ?, ?, ?)",
				c.id,
				c.parent?.conversationId ?? null,
				c.parent?.at ?? null,
				c.owner?.conversationId ?? null,
				c.owner?.taskId ?? null,
				publicChatId,
				putText(this.#db, "conversation", c.id, JSON.stringify(c)),
			);
		}
		return { ids, usedReserved: reservedFor !== undefined };
	}

	/** Closure: every conversation a record refers to, a fork's parent included, is in this partition. */
	#checkReferences(batch: Batch): void {
		const wanted = new Set<number>();
		for (const c of batch.conversations) if (c.parent !== undefined) wanted.add(c.parent.conversationId);
		for (const record of [...batch.entries, ...batch.tasks, ...batch.submissions]) wanted.add(record.conversationId);
		for (const d of batch.documents) {
			if ((d.type === "document.create" || d.type === "document.copy") && d.record.scope.kind === "conversation") wanted.add(d.record.scope.conversationId);
		}
		if (wanted.size === 0) return;
		const found = new Set(rows<{ id: number }>(this.#db, "SELECT id FROM pim_rt_conversations WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify([...wanted])).map((r) => r.id));
		for (const id of wanted) if (!found.has(id)) throw new StorageRejected(`Conversation ${id} is not in partition ${this.partitionId}`);
	}

	#writeEntries(batch: Batch, seq: number): void {
		for (const e of batch.entries) {
			this.#db.sql.exec(
				"INSERT INTO pim_rt_entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, ?, ?, ?)",
				e.id,
				e.conversationId,
				e.head ?? null,
				seq,
				putText(this.#db, "entry", e.id, JSON.stringify(e)),
			);
		}
	}

	#writeTasks(batch: Batch): void {
		for (const task of batch.tasks) {
			dropText(this.#db, "task", task.id);
			this.#db.sql.exec(
				`INSERT INTO pim_rt_tasks (id, conversation_id, kind, status, abort_requested, background, record) VALUES (?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT (id) DO UPDATE SET conversation_id = excluded.conversation_id, kind = excluded.kind, status = excluded.status,
				   abort_requested = excluded.abort_requested, background = excluded.background, record = excluded.record`,
				task.id,
				task.conversationId,
				ident(task.kind),
				task.state.status,
				task.abortRequested ? 1 : 0,
				task.background ? 1 : 0,
				putText(this.#db, "task", task.id, JSON.stringify(task)),
			);
		}
	}

	#writeSubmissions(batch: Batch): void {
		for (const submission of batch.submissions) {
			dropText(this.#db, "submission", submission.id);
			this.#db.sql.exec(
				`INSERT INTO pim_rt_submissions (id, conversation_id, status, request_id, record) VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT (id) DO UPDATE SET conversation_id = excluded.conversation_id, status = excluded.status, request_id = excluded.request_id, record = excluded.record`,
				submission.id,
				submission.conversationId,
				submission.status,
				identOrNull(submission.requestId),
				putText(this.#db, "submission", submission.id, JSON.stringify(submission)),
			);
		}
	}

	#writeDocuments(batch: Batch, seq: number): Map<number, DocAction> {
		// Copies read the source as committed before this batch.
		const changed = changedDocumentIds(batch.documents);
		const resolved = batch.documents.map((write): DocumentWrite => {
			if (write.type !== "document.copy") return write;
			try {
				if (changed.has(write.source.id)) throw new Error(`Fork source document ${write.source.id} is changed in the copy batch`);
				return copyAsCreate(write, this.#materialize(write.source.id, write.source.at));
			} catch (error) {
				throw new StorageRejected(`Document copy ${write.record.id} was rejected`, { cause: error });
			}
		});
		const actions = documentActions(resolved);

		// Documents that already exist first (a retire frees an address a create in the same batch takes), then new ones.
		for (const [id, action] of actions) {
			if (action.create !== undefined) continue;
			const row = this.#documentRow(id);
			if (row === undefined) throw new StorageRejected(`Unknown document: ${id}`);
			if (row.retired_at !== null) throw new StorageRejected(`Document ${id} is retired`);
			const currentOnly = isCurrentOnly({ scope: { kind: row.scope_kind }, history: row.history ?? undefined });
			if (action.content !== undefined) {
				if (action.content.kind === "delta") {
					const last = rows<{ version: number }>(this.#db, "SELECT version FROM pim_rt_document_revisions WHERE document_id = ? ORDER BY seq DESC LIMIT 1", id)[0];
					if (last === undefined) throw new StorageRejected(`Document ${id} delta has no base`);
					if (last.version !== action.content.version) throw new StorageRejected(`Document ${id} version transition requires a base`);
				}
				this.#insertRevision(id, seq, action.content);
				if (action.content.kind === "base" && currentOnly) this.#dropRevisions(id, seq);
			}
			if (action.retire) {
				this.#db.sql.exec("UPDATE pim_rt_documents SET retired_at = ? WHERE id = ?", seq, id);
				if (currentOnly) this.#dropRevisions(id, MAX_ID);
			}
		}
		for (const [id, action] of actions) {
			const create = action.create;
			if (create === undefined) continue;
			const record = create.record;
			const history = (record as { history?: string }).history;
			const address = [ident(record.kind), record.scope.kind, scopeIdOf(record.scope) ?? 0, record.key === undefined ? 0 : 1, record.key === undefined ? "" : ident(record.key)];
			if (!action.retire && rows(this.#db, `SELECT 1 FROM pim_rt_documents WHERE ${ADDRESS} AND retired_at IS NULL`, ...address).length > 0) {
				throw new StorageRejected("Document address already has a current incarnation");
			}
			this.#db.sql.exec(
				"INSERT INTO pim_rt_documents (id, kind, doc_key, scope_kind, scope_id, history, created_at, retired_at, record) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				id,
				ident(record.kind),
				identOrNull(record.key),
				record.scope.kind,
				scopeIdOf(record.scope) ?? null,
				history ?? null,
				seq,
				action.retire ? seq : null,
				putText(this.#db, "document", id, JSON.stringify(record)),
			);
			if (action.content === undefined) throw new StorageRejected(`Document ${id} has no content`);
			// A document created and retired in one commit keeps its base only when it retains history.
			if (!(action.retire && isCurrentOnly(record as { scope: { kind: string }; history?: string }))) this.#insertRevision(id, seq, action.content);
		}
		return actions;
	}

	#insertRevision(id: number, seq: number, content: DocContent): void {
		this.#db.sql.exec(
			"INSERT INTO pim_rt_document_revisions (document_id, seq, kind, version, content) VALUES (?, ?, ?, ?, ?)",
			id,
			seq,
			content.kind,
			content.version,
			putText(this.#db, "revision", id, JSON.stringify(content.kind === "base" ? content.value : content.ops), seq),
		);
	}

	#dropRevisions(id: number, before: number): void {
		this.#db.sql.exec("DELETE FROM pim_rt_chunks WHERE scope = 'revision' AND id = ? AND sub < ?", id, before);
		this.#db.sql.exec("DELETE FROM pim_rt_document_revisions WHERE document_id = ? AND seq < ?", id, before);
	}

	/** What the commit wrote, as it is now, inside its transaction. */
	#changes(batch: Batch, publicIds: ReadonlyMap<number, string>, documents: ReadonlyMap<number, DocAction>): StoredChange[] {
		const known = new Map(publicIds);
		const publicChatId = (id: number): string => {
			let found = known.get(id);
			if (found === undefined) known.set(id, (found = rows<{ public_chat_id: string }>(this.#db, "SELECT public_chat_id FROM pim_rt_conversations WHERE id = ?", id)[0]!.public_chat_id));
			return found;
		};
		const within = (conversationId: number) => ({ conversationId, publicChatId: publicChatId(conversationId) });
		const marked = this.#sourcePolicy === "progress-markers" && this.#isProgressOnly(batch);
		return [
			...batch.conversations.map((record): SourceChange => ({
				type: "conversation",
				id: record.id,
				...within(record.id),
				...(record.parent === undefined ? {} : { parentPublicChatId: publicChatId(record.parent.conversationId) }),
				record,
			})),
			...batch.entries.map((record): SourceChange => ({ type: "entry", id: record.id, ...within(record.conversationId), record })),
			...batch.tasks.map((record): SourceChange => ({ type: "task", id: record.id, ...within(record.conversationId), record })),
			...batch.submissions.map((record): SourceChange => ({ type: "submission", id: record.id, ...within(record.conversationId), record })),
			...[...documents].map(([id, action]): StoredChange => {
				const record = this.#documentRecord(this.#documentRow(id)!);
				if (marked && record.scope.kind === "conversation") return { type: "progress", id, ...within(record.scope.conversationId) };
				const conversationId =
					record.scope.kind === "conversation"
						? record.scope.conversationId
						: record.scope.kind === "task"
							? rows<{ conversation_id: number }>(this.#db, "SELECT conversation_id FROM pim_rt_tasks WHERE id = ?", record.scope.taskId)[0]?.conversation_id
							: undefined;
				// A base is the value; after a delta it is read back from the revisions.
				const content = record.retiredAt !== undefined ? undefined : action.content?.kind === "base" ? action.content : this.#materialize(id, "current");
				return {
					type: "document",
					id,
					...(conversationId === undefined ? {} : within(conversationId)),
					record,
					...(content === undefined ? {} : { content: { version: content.version, value: content.value } }),
				};
			}),
		];
	}

	/**
	 * Whether a batch only streamed more of an answer or of a tool's output into `pi.live`: it writes nothing else, so no
	 * entry, task (and with it no approval) or submission, and changes no state `pi.live` holds. Anything it does not
	 * recognize is not progress.
	 */
	#isProgressOnly(batch: Batch): boolean {
		if (batch.conversations.length + batch.entries.length + batch.tasks.length + batch.submissions.length > 0) return false;
		return batch.documents.every(
			(write) =>
				write.type === "document.change" &&
				write.content.kind === "delta" &&
				write.content.ops.every(isProgressOp) &&
				rows<{ kind: string }>(this.#db, "SELECT kind FROM pim_rt_documents WHERE id = ?", write.id)[0]?.kind === ident(LiveDoc.definition.kind),
		);
	}

	// ---- reads ----

	/** The stored JSON of one row, or undefined. */
	#text(table: string, scope: ChunkScope, id: number): string | undefined {
		this.#assertUsable();
		const row = rows<{ record: string }>(this.#db, `SELECT record FROM pim_rt_${table} WHERE id = ?`, id)[0];
		return row === undefined ? undefined : getText(this.#db, scope, id, row.record);
	}

	#record<T>(table: string, scope: ChunkScope, id: number): T | undefined {
		const text = this.#text(table, scope, id);
		return text === undefined ? undefined : parse<T>(text);
	}

	#scan<T extends { id: number }>(table: string, scope: ChunkScope, filters: Filter[], start: { order: ScanOrder; after: number | undefined }, limit: number): Page<T, Cursor> {
		this.#assertUsable();
		if (start.after !== undefined) filters.push([start.order === "ascending" ? "id > ?" : "id < ?", start.after]);
		const used = filters.filter((filter): filter is [string, SqlValue] => filter[1] !== undefined);
		const found = rows<Row>(
			this.#db,
			`SELECT id, record FROM pim_rt_${table}${used.length === 0 ? "" : ` WHERE ${used.map(([clause]) => clause).join(" AND ")}`} ORDER BY id ${start.order === "ascending" ? "ASC" : "DESC"} LIMIT ?`,
			...used.map(([, value]) => value),
			limit + 1,
		);
		return pageOf(found.map((row) => parse<T>(getText(this.#db, scope, row.id, row.record))), limit, start.order);
	}

	async conversation(id: ConversationId, _context: Context): Promise<ConversationRecord | undefined> {
		return this.#record<ConversationRecord>("conversations", "conversation", id);
	}

	async scanConversations(query: ConversationQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<Page<ConversationRecord, Cursor>> {
		return this.#scan<ConversationRecord>(
			"conversations",
			"conversation",
			[
				["owner_task_id = ?", query.ownerTaskId],
				["owner_conversation_id = ?", query.ownerConversationId],
			],
			scanStart(query.order, cursor, "ascending"),
			limit,
		);
	}

	#requireConversation(id: number): void {
		this.#assertUsable();
		if (rows(this.#db, "SELECT 1 FROM pim_rt_conversations WHERE id = ?", id).length === 0) throw new Error(`Unknown conversation: ${id}`);
	}

	/**
	 * The fork chain of a conversation from itself back: each segment's conversation and the highest entry id visible in
	 * it, as far back as entries from `lower` on can be.
	 */
	#chain(conversationId: number, lower: number, upper: number): Segment[] {
		return rows<Segment>(
			this.#db,
			`WITH RECURSIVE chain(conversation_id, upper) AS (
				SELECT CAST(? AS INTEGER), CAST(? AS INTEGER)
				UNION ALL
				SELECT c.parent_conversation_id, min(chain.upper, c.parent_at)
				FROM chain JOIN pim_rt_conversations c ON c.id = chain.conversation_id
				WHERE c.parent_conversation_id IS NOT NULL AND min(chain.upper, c.parent_at) >= ?
			) SELECT conversation_id, upper FROM chain`,
			conversationId,
			upper,
			lower,
		);
	}

	async entry(idOrConversationId: number, idOrContext?: number | Context, context?: Context): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined> {
		let id = idOrConversationId;
		if (context !== undefined) {
			if (typeof idOrContext !== "number") throw new TypeError("Storage.entry() requires an entry ID");
			id = idOrContext;
			this.#requireConversation(idOrConversationId);
		}
		this.#assertUsable();
		const row = rows<{ conversation_id: number; commit_seq: number; record: string }>(this.#db, "SELECT conversation_id, commit_seq, record FROM pim_rt_entries WHERE id = ?", id)[0];
		if (row === undefined) return undefined;
		if (context !== undefined && !this.#chain(idOrConversationId, id, id).some((s) => s.conversation_id === row.conversation_id && id <= s.upper)) return undefined;
		return { entry: await this.#hydrate(parse<EntryRecord>(getText(this.#db, "entry", id, row.record))), commitSeq: row.commit_seq as Seq };
	}

	/**
	 * Up to `limit` entries visible in a conversation, in id order. Each segment of the chain is read from its own index
	 * with the limit and the results merged, so a long chat is not read whole for its newest page.
	 */
	#visible(conversationId: number, lower: number, upper: number, order: ScanOrder, limit: number, extra = ""): Row[] {
		this.#requireConversation(conversationId);
		const direction = order === "ascending" ? "ASC" : "DESC";
		const found = this.#chain(conversationId, lower, upper).flatMap((segment) =>
			rows<Row>(
				this.#db,
				`SELECT id, record FROM pim_rt_entries WHERE conversation_id = ? AND id >= ? AND id <= ?${extra} ORDER BY id ${direction} LIMIT ?`,
				segment.conversation_id,
				lower,
				segment.upper,
				limit,
			),
		);
		return found.sort((a, b) => (order === "ascending" ? a.id - b.id : b.id - a.id)).slice(0, limit);
	}

	async findLatestHeadMarker(conversationId: ConversationId, atOrBeforeEntryId: EntryId | undefined, _context: Context): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
		const row = this.#visible(conversationId, 0, atOrBeforeEntryId ?? MAX_ID, "descending", 1, " AND head IS NOT NULL")[0];
		return row === undefined ? undefined : ((await this.#hydrate(parse<EntryRecord>(getText(this.#db, "entry", row.id, row.record)))) as EntryRecord & { readonly head: EntryId });
	}

	async scanEntries(query: EntryQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<Page<EntryRecord, Cursor>> {
		const { order, after } = scanStart(query.order, cursor, "descending");
		let min: number = query.minEntryId ?? 0;
		let max: number = query.maxEntryId ?? MAX_ID;
		if (after !== undefined && order === "descending") max = Math.min(max, after - 1);
		if (after !== undefined && order === "ascending") min = Math.max(min, after + 1);
		// Read every row before the first await: a later commit must not change the page.
		const entries = this.#visible(query.conversationId, min, max, order, limit + 1).map((row) => parse<EntryRecord>(getText(this.#db, "entry", row.id, row.record)));
		return pageOf(await Promise.all(entries.map((entry) => this.#hydrate(entry))), limit, order);
	}

	/** An entry as a model is given it: its pictures inline again, when this storage keeps them elsewhere. */
	async #hydrate(entry: EntryRecord): Promise<EntryRecord> {
		return this.#media === undefined ? entry : this.#media.hydrate(this.ownerId, entry);
	}

	async task(id: TaskId, _context: Context): Promise<AnyTask | undefined> {
		return this.#record<AnyTask>("tasks", "task", id);
	}

	async scanTasks(query: TaskQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<Page<AnyTask, Cursor>> {
		return this.#scan<AnyTask>(
			"tasks",
			"task",
			[
				["conversation_id = ?", query.conversationId],
				["kind = ?", query.kind === undefined ? undefined : ident(query.kind)],
				["status = ?", query.status],
				["abort_requested = ?", query.abortRequested === undefined ? undefined : Number(query.abortRequested)],
				["background = ?", query.background === undefined ? undefined : Number(query.background)],
			],
			scanStart(query.order, cursor, "ascending"),
			limit,
		);
	}

	async submission(id: SubmissionId, _context: Context): Promise<SubmissionRecord | undefined> {
		return this.#record<SubmissionRecord>("submissions", "submission", id);
	}

	async scanSubmissions(query: SubmissionQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<Page<SubmissionRecord, Cursor>> {
		return this.#scan<SubmissionRecord>(
			"submissions",
			"submission",
			[
				["conversation_id = ?", query.conversationId],
				["status = ?", query.status],
			],
			scanStart(query.order, cursor, "ascending"),
			limit,
		);
	}

	async submissionByRequest(conversationId: ConversationId, requestId: string, _context: Context): Promise<SubmissionRecord | undefined> {
		this.#assertUsable();
		const row = rows<Row>(this.#db, "SELECT id, record FROM pim_rt_submissions WHERE conversation_id = ? AND request_id = ?", conversationId, ident(requestId))[0];
		return row === undefined ? undefined : parse(getText(this.#db, "submission", row.id, row.record));
	}

	// ---- documents ----

	#documentRow(id: number): DocRow | undefined {
		return rows<DocRow>(this.#db, "SELECT id, scope_kind, history, created_at, retired_at, record FROM pim_rt_documents WHERE id = ?", id)[0];
	}

	#documentRecord(row: DocRow): DocumentRecord {
		return docRecord({ ...row, record: getText(this.#db, "document", row.id, row.record) });
	}

	#materialize(id: number, at: DocumentPoint): StoredDocument | undefined {
		const row = this.#documentRow(id);
		if (row === undefined) return undefined;
		const record = this.#documentRecord(row);
		if (!aliveAt(record, at)) return undefined;
		const bound = at === "current" ? MAX_ID : at;
		const revisions = rows<{ seq: number; kind: "base" | "delta"; version: number; content: string }>(
			this.#db,
			`SELECT seq, kind, version, content FROM pim_rt_document_revisions
			 WHERE document_id = ? AND seq <= ?
			   AND seq >= ifnull((SELECT max(seq) FROM pim_rt_document_revisions WHERE document_id = ? AND kind = 'base' AND seq <= ?), 0)
			 ORDER BY seq`,
			id,
			bound,
			id,
			bound,
		);
		return replayDocument(record, revisions.map((r) => ({ ...r, content: getText(this.#db, "revision", id, r.content, r.seq) })));
	}

	async findDocument(address: DocumentAddress, at: DocumentPoint, _context: Context): Promise<DocumentRecord | undefined> {
		this.#assertUsable();
		const row = rows<DocRow>(
			this.#db,
			`SELECT id, scope_kind, history, created_at, retired_at, record FROM pim_rt_documents
			 WHERE ${ADDRESS} AND ${at === "current" ? "retired_at IS NULL" : "created_at <= ? AND (retired_at IS NULL OR ? < retired_at)"} ORDER BY id LIMIT 1`,
			ident(address.kind),
			address.scope.kind,
			scopeIdOf(address.scope) ?? 0,
			address.key === undefined ? 0 : 1,
			address.key === undefined ? "" : ident(address.key),
			...(at === "current" ? [] : [at, at]),
		)[0];
		return row === undefined ? undefined : this.#documentRecord(row);
	}

	async document(id: DocumentId, at: DocumentPoint, _context: Context): Promise<StoredDocument | undefined> {
		this.#assertUsable();
		return this.#materialize(id, at);
	}

	async scanDocuments(query: DocumentQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<Page<DocumentRecord, Cursor>> {
		this.#assertUsable();
		const { after } = scanStart("ascending", cursor, "ascending");
		const at = query.at;
		const found = rows<DocRow>(
			this.#db,
			`SELECT id, scope_kind, history, created_at, retired_at, record FROM pim_rt_documents
			 WHERE scope_kind = ? AND ifnull(scope_id, 0) = ?${query.kind === undefined ? "" : " AND kind = ?"} AND id > ?
			   AND ${at === "current" ? "retired_at IS NULL" : "created_at <= ? AND (retired_at IS NULL OR ? < retired_at)"} ORDER BY id LIMIT ?`,
			query.scope.kind,
			scopeIdOf(query.scope) ?? 0,
			...(query.kind === undefined ? [] : [ident(query.kind)]),
			after ?? -1,
			...(at === "current" ? [] : [at, at]),
			limit + 1,
		);
		return pageOf(found.map((row) => this.#documentRecord(row)), limit, "ascending");
	}

	async close(_context: Context): Promise<void> {
		this.#closed = true;
	}

	#assertUsable(): void {
		if (this.#closed) throw new Error("SqlitePiStorage is closed");
		if (this.#unconfirmed !== undefined) {
			const batches = this.#unconfirmed.map((batch) => batch.batchId).join(", ");
			throw new Error(`The storage of partition ${this.partitionId} is poisoned by commit batches whose outcome is unknown (${batches}); reconcile and reopen it`);
		}
	}
}

const utf8 = new TextEncoder();

/** The fields of a `pi.live` tool slot that only show how far a running call has got. */
const SLOT_PROGRESS = new Set<unknown>(["output", "details", "diagnostics", "droppedBytes", "droppedLines"]);

/**
 * Whether a delta operation on `pi.live` touches only what is streaming: inside the partial answer, or a tool slot's
 * output and details. A removal or a replacement of the whole value does not count.
 */
function isProgressOp(op: Extract<DocContent, { kind: "delta" }>["ops"][number]): boolean {
	if (op[0] === "r" || op[0] === "d") return false;
	const path = op[1] as readonly unknown[];
	if (path[0] === "generation") return path[1] === "message";
	return (path[0] === "tools" || path[0] === "nestedTools") && typeof path[1] === "number" && SLOT_PROGRESS.has(path[2]);
}

/** A document's logical address, written as the indexes are so they serve it. */
const ADDRESS = "kind = ? AND scope_kind = ? AND ifnull(scope_id, 0) = ? AND (doc_key IS NOT NULL) = ? AND ifnull(doc_key, '') = ?";

/** Whether a batch whose durability was never confirmed landed: its receipt was written in the same transaction. */
/**
 * The pictures the family's entries name in the object store, by their hashes. They are named nowhere else, so account erasure
 * reads them here before the database goes (`@pim/runtime/entry-media`).
 */
export function sqliteMediaRefs(storage: DurableSqliteStorage): string[] {
	const found = new Set<string>();
	// A record over the row limit is stored in parts, so a reference may be split: each record is read whole.
	for (const row of rows<{ id: number; record: string }>(storage, `SELECT id, record FROM pim_rt_entries WHERE record LIKE '%"mediaRef"%' OR record LIKE '@%'`)) {
		for (const sha256 of mediaRefsIn(getText(storage, "entry", row.id, row.record))) found.add(sha256);
	}
	return [...found];
}

export function reconcileSqliteCommit(storage: DurableSqliteStorage, batchId: string): AmbiguousOutcome {
	const row = rows<{ seq: number }>(storage, "SELECT seq FROM pim_rt_receipts WHERE batch_id = ?", batchId)[0];
	return row === undefined ? { committed: false } : { committed: true, seq: row.seq };
}
