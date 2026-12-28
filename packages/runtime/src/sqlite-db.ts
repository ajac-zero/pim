/**
 * The SQLite database of one partition: the narrow part of a Durable Object's storage the adapter uses, the tables, and
 * text too large for one row. It imports nothing from Cloudflare; `ctx.storage` of a SQLite-backed class fits as it is.
 */

export type SqlValue = string | number | null;

export interface DurableSqliteStorage {
	/** Runs one statement at once and returns its rows. */
	readonly sql: { exec(query: string, ...bindings: SqlValue[]): { toArray(): unknown[] } };
	/** Runs `closure` in a transaction that rolls back if it throws. */
	transactionSync<T>(closure: () => T): T;
	/** Resolves once every write made so far is durable. */
	sync(): Promise<void>;
}

export const SCHEMA_VERSION = 1;

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS pim_rt_partition (
		singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
		schema_version INTEGER NOT NULL,
		owner_id TEXT NOT NULL,
		partition_id TEXT NOT NULL,
		kind TEXT NOT NULL CHECK (kind IN ('home', 'family')),
		epoch INTEGER NOT NULL,
		next_seq INTEGER NOT NULL,
		max_id INTEGER NOT NULL,
		trimmed_seq INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS pim_rt_record_ids (id INTEGER PRIMARY KEY, kind TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS pim_rt_conversations (
		id INTEGER PRIMARY KEY, parent_conversation_id INTEGER, parent_at INTEGER, owner_conversation_id INTEGER, owner_task_id INTEGER,
		public_chat_id TEXT NOT NULL UNIQUE, record TEXT NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS pim_rt_conversations_by_owner_task ON pim_rt_conversations (owner_task_id, id) WHERE owner_task_id IS NOT NULL`,
	`CREATE INDEX IF NOT EXISTS pim_rt_conversations_by_owner_conversation ON pim_rt_conversations (owner_conversation_id, id) WHERE owner_conversation_id IS NOT NULL`,
	`CREATE TABLE IF NOT EXISTS pim_rt_entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL)`,
	`CREATE INDEX IF NOT EXISTS pim_rt_entries_by_conversation ON pim_rt_entries (conversation_id, id)`,
	`CREATE INDEX IF NOT EXISTS pim_rt_entries_head_markers ON pim_rt_entries (conversation_id, id) WHERE head IS NOT NULL`,
	`CREATE TABLE IF NOT EXISTS pim_rt_tasks (
		id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
		abort_requested INTEGER NOT NULL, background INTEGER NOT NULL, record TEXT NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS pim_rt_tasks_by_status ON pim_rt_tasks (status, id)`,
	`CREATE INDEX IF NOT EXISTS pim_rt_tasks_by_conversation ON pim_rt_tasks (conversation_id, id)`,
	`CREATE INDEX IF NOT EXISTS pim_rt_tasks_by_kind ON pim_rt_tasks (kind, id)`,
	`CREATE TABLE IF NOT EXISTS pim_rt_submissions (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, status TEXT NOT NULL, request_id TEXT, record TEXT NOT NULL)`,
	`CREATE INDEX IF NOT EXISTS pim_rt_submissions_by_status ON pim_rt_submissions (status, id)`,
	`CREATE INDEX IF NOT EXISTS pim_rt_submissions_by_conversation ON pim_rt_submissions (conversation_id, id)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS pim_rt_submissions_by_request ON pim_rt_submissions (conversation_id, request_id) WHERE request_id IS NOT NULL`,
	`CREATE TABLE IF NOT EXISTS pim_rt_documents (
		id INTEGER PRIMARY KEY, kind TEXT NOT NULL, doc_key TEXT, scope_kind TEXT NOT NULL, scope_id INTEGER, history TEXT,
		created_at INTEGER NOT NULL, retired_at INTEGER, record TEXT NOT NULL
	)`,
	// At most one live incarnation per logical address.
	`CREATE UNIQUE INDEX IF NOT EXISTS pim_rt_documents_one_current ON pim_rt_documents
		(kind, scope_kind, ifnull(scope_id, 0), (doc_key IS NOT NULL), ifnull(doc_key, '')) WHERE retired_at IS NULL`,
	`CREATE INDEX IF NOT EXISTS pim_rt_documents_by_address ON pim_rt_documents (kind, scope_kind, ifnull(scope_id, 0), (doc_key IS NOT NULL), ifnull(doc_key, ''), created_at)`,
	`CREATE INDEX IF NOT EXISTS pim_rt_documents_by_scope ON pim_rt_documents (scope_kind, ifnull(scope_id, 0), id)`,
	`CREATE TABLE IF NOT EXISTS pim_rt_document_revisions (document_id INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY (document_id, seq))`,
	// One per commit, kept: it answers whether a batch landed, after its outbox rows are trimmed too.
	`CREATE TABLE IF NOT EXISTS pim_rt_receipts (seq INTEGER PRIMARY KEY, batch_id TEXT NOT NULL UNIQUE, epoch INTEGER NOT NULL, write_count INTEGER NOT NULL, committed_at INTEGER NOT NULL, bytes INTEGER NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS pim_rt_outbox (seq INTEGER NOT NULL, ordinal INTEGER NOT NULL, change TEXT NOT NULL, PRIMARY KEY (seq, ordinal))`,
	`CREATE TABLE IF NOT EXISTS pim_rt_chunks (scope TEXT NOT NULL, id INTEGER NOT NULL, sub INTEGER NOT NULL, part INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (scope, id, sub, part)) WITHOUT ROWID`,
];

export function createSchema(storage: DurableSqliteStorage): void {
	for (const statement of SCHEMA) storage.sql.exec(statement);
}

export function rows<T>(storage: DurableSqliteStorage, query: string, ...bindings: SqlValue[]): T[] {
	return storage.sql.exec(query, ...bindings).toArray() as T[];
}

export type PartitionRow = {
	schema_version: number;
	owner_id: string;
	partition_id: string;
	kind: "home" | "family";
	epoch: number;
	next_seq: number;
	max_id: number;
	trimmed_seq: number;
};

export function partitionRow(storage: DurableSqliteStorage): PartitionRow | undefined {
	return rows<PartitionRow>(storage, "SELECT * FROM pim_rt_partition WHERE singleton = 1")[0];
}

// ---- large text ----

/**
 * A Durable Object refuses a row over 8 MB. Text above this many UTF-16 units (at most 3 MB of UTF-8) is split into
 * `pim_rt_chunks`, and its column holds `@<parts>`, which no JSON text starts with.
 */
const CHUNK = 1_000_000;

export type ChunkScope = "conversation" | "entry" | "task" | "submission" | "document" | "revision" | "outbox";

/** The column value for `text`, stored beside the row `(scope, id, sub)`. Call `dropText` first when replacing a row. */
export function putText(storage: DurableSqliteStorage, scope: ChunkScope, id: number, text: string, sub = 0): string {
	if (text.length <= CHUNK) return text;
	let parts = 0;
	for (let start = 0; start < text.length; ) {
		let end = Math.min(start + CHUNK, text.length);
		// A split surrogate pair would be stored as two replacement characters.
		const last = text.charCodeAt(end - 1);
		if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
		storage.sql.exec("INSERT INTO pim_rt_chunks (scope, id, sub, part, data) VALUES (?, ?, ?, ?, ?)", scope, id, sub, parts++, text.slice(start, end));
		start = end;
	}
	return `@${parts}`;
}

export function getText(storage: DurableSqliteStorage, scope: ChunkScope, id: number, column: string, sub = 0): string {
	if (!column.startsWith("@")) return column;
	const parts = rows<{ data: string }>(storage, "SELECT data FROM pim_rt_chunks WHERE scope = ? AND id = ? AND sub = ? ORDER BY part", scope, id, sub);
	if (parts.length !== Number(column.slice(1))) throw new Error(`Stored ${scope} ${id} is missing parts`);
	return parts.map((part) => part.data).join("");
}

export function dropText(storage: DurableSqliteStorage, scope: ChunkScope, id: number): void {
	storage.sql.exec("DELETE FROM pim_rt_chunks WHERE scope = ? AND id = ?", scope, id);
}
