/**
 * Hands a partition kept in a Durable Object's SQLite back to PostgreSQL, where a Runner serves it as any other: every record pi stored is copied as it is stored, read back
 * and compared, and only then is the lease released, all in the caller's one transaction. So PostgreSQL either holds the whole partition and owns it, or nothing of it.
 *
 * The object must have stopped writing before this runs. None of its records change: the one thing written to SQLite is a scratch table of which commit wrote what, dropped
 * before this returns. Nothing is held in memory for the whole partition: everything is read, written and compared a page at a time.
 */
import type { PoolClient } from "pg";
import { SCHEMA } from "./db.ts";
import { FAMILY_HOLDER } from "./directory.ts";
import { type ChunkScope, type DurableSqliteStorage, getText, partitionRow, rows, type SqlValue } from "./sqlite-db.ts";
import { PROJECTION_VERSION } from "./storage.ts";

const S = SCHEMA;
/** Records read, written and compared at a time. */
const PAGE = 200;
/** Text those records may hold, in characters, before the page ends early: one record larger than this is read alone. */
const PAGE_TEXT = 4_000_000;
/** Which commit wrote what, in the order the projector reads it: a fork's creation (rank 0), then entries (1), then the live state and queue as they are now (2). */
const CHANGES = "pim_rt_handback_changes";

export type HandbackCounts = {
	readonly conversations: number;
	readonly entries: number;
	readonly tasks: number;
	readonly submissions: number;
	readonly documents: number;
	readonly revisions: number;
	readonly commits: number;
};

export type Handback = {
	readonly ownerId: string;
	readonly partitionId: string;
	/** The partition's epoch in PostgreSQL as it was before this attempt (`fenceHandback`). An attempt that was since given up on finds another, and hands nothing over. */
	readonly fence: number;
	/** Signals the object applied: PostgreSQL holds them too, and must not apply them again. */
	readonly settledSignals: readonly string[];
	/** What stopped runs left to be said (`pim_runtime.pending_notes`). */
	readonly notes: readonly { readonly key: string; readonly conversationId: number; readonly entry: unknown }[];
};

/** PostgreSQL does not hold what the object holds; the transaction must be rolled back. */
export class HandbackMismatch extends Error {
	override readonly name = "HandbackMismatch";
}

type Cell = string | number | boolean | null;
type Table = {
	readonly name: string;
	/** Columns copied and compared, with their PostgreSQL types. */
	readonly columns: readonly (readonly [string, string])[];
	/** The first columns that together name a row. */
	readonly key: number;
	/** Rows after `after` (a key), in key order. */
	readonly read: (after: readonly Cell[] | undefined) => Cell[][];
};

/**
 * The key of the last row of the next page after `after`: at most `PAGE` rows, fewer once their text reaches `PAGE_TEXT`, and at least one. Undefined when none are left.
 * Only the sizes are read, so a page of large records is never loaded to find out how large it is.
 */
function pageEnd(storage: DurableSqliteStorage, table: string, key: readonly string[], after: readonly Cell[] | undefined, text?: { column: string; scope: ChunkScope }): SqlValue[] | undefined {
	const chunked = text && `(SELECT coalesce(sum(length(data)), 0) FROM pim_rt_chunks c WHERE c.scope = '${text.scope}' AND c.id = t.${key[0]} AND c.sub = ${key[1] ? `t.${key[1]}` : 0})`;
	const size = text ? `CASE WHEN t.${text.column} LIKE '@%' THEN ${chunked} ELSE length(t.${text.column}) END` : "0";
	const sizes = rows<Record<string, SqlValue>>(storage, `SELECT ${key.join(", ")}, ${size} AS size FROM ${table} t WHERE (${key.join(", ")}) > (${key.map(() => "?").join(", ")}) ORDER BY ${key.join(", ")} LIMIT ${PAGE}`, ...key.map((_, index) => Number(after?.[index] ?? -1)));
	let held = 0;
	let last: Record<string, SqlValue> | undefined;
	for (const row of sizes) {
		held += Number(row.size);
		if (last && held > PAGE_TEXT) break;
		last = row;
	}
	return last && key.map((name) => last[name]!);
}

function tablesOf(storage: DurableSqliteStorage): Table[] {
	/** Rows of one SQLite table by id, each with `record` whole. */
	const byId = (table: string, scope: ChunkScope, columns: string, cells: (row: Record<string, SqlValue>, record: string) => Cell[]) => (after: readonly Cell[] | undefined) => {
		const end = pageEnd(storage, table, ["id"], after, { column: "record", scope });
		if (!end) return [];
		return rows<Record<string, SqlValue>>(storage, `SELECT ${columns} FROM ${table} WHERE id > ? AND id <= ? ORDER BY id`, Number(after?.[0] ?? -1), ...end).map((row) => cells(row, getText(storage, scope, Number(row.id), String(row.record))));
	};
	return [
		{
			name: "record_ids",
			columns: [["id", "bigint"], ["kind", "text"]],
			key: 1,
			read: (after) => rows<{ id: number; kind: string }>(storage, `SELECT id, kind FROM pim_rt_record_ids WHERE id > ? ORDER BY id LIMIT ${PAGE}`, Number(after?.[0] ?? -1)).map((row) => [row.id, row.kind]),
		},
		{
			name: "conversations",
			columns: [["id", "bigint"], ["parent_conversation_id", "bigint"], ["parent_at", "bigint"], ["owner_conversation_id", "bigint"], ["owner_task_id", "bigint"], ["record", "text"]],
			key: 1,
			read: byId("pim_rt_conversations", "conversation", "id, parent_conversation_id, parent_at, owner_conversation_id, owner_task_id, record", (row, record) => [row.id!, row.parent_conversation_id!, row.parent_at!, row.owner_conversation_id!, row.owner_task_id!, record]),
		},
		{
			name: "entries",
			columns: [["id", "bigint"], ["conversation_id", "bigint"], ["head", "bigint"], ["commit_seq", "bigint"], ["record", "text"]],
			key: 1,
			read: byId("pim_rt_entries", "entry", "id, conversation_id, head, commit_seq, record", (row, record) => [row.id!, row.conversation_id!, row.head!, row.commit_seq!, record]),
		},
		{
			name: "tasks",
			columns: [["id", "bigint"], ["conversation_id", "bigint"], ["kind", "text"], ["status", "text"], ["outcome_status", "text"], ["abort_requested", "boolean"], ["background", "boolean"], ["record", "text"]],
			key: 1,
			read: byId("pim_rt_tasks", "task", "id, conversation_id, kind, status, abort_requested, background, record", (row, record) => [
				row.id!,
				row.conversation_id!,
				row.kind!,
				row.status!,
				(JSON.parse(record) as { state: { outcome?: { status?: string } } }).state.outcome?.status ?? null,
				row.abort_requested === 1,
				row.background === 1,
				record,
			]),
		},
		{
			name: "submissions",
			columns: [["id", "bigint"], ["conversation_id", "bigint"], ["status", "text"], ["request_id", "text"], ["record", "text"]],
			key: 1,
			read: byId("pim_rt_submissions", "submission", "id, conversation_id, status, request_id, record", (row, record) => [row.id!, row.conversation_id!, row.status!, row.request_id!, record]),
		},
		{
			name: "documents",
			columns: [["id", "bigint"], ["kind", "text"], ["doc_key", "text"], ["scope_kind", "text"], ["scope_id", "bigint"], ["history", "text"], ["fork", "text"], ["created_at", "bigint"], ["retired_at", "bigint"], ["record", "text"]],
			key: 1,
			read: byId("pim_rt_documents", "document", "id, kind, doc_key, scope_kind, scope_id, history, created_at, retired_at, record", (row, record) => [
				row.id!,
				row.kind!,
				row.doc_key!,
				row.scope_kind!,
				row.scope_id!,
				row.history!,
				(JSON.parse(record) as { fork?: string }).fork ?? null,
				row.created_at!,
				row.retired_at!,
				record,
			]),
		},
		{
			name: "document_revisions",
			columns: [["document_id", "bigint"], ["seq", "bigint"], ["kind", "text"], ["version", "integer"], ["content", "text"]],
			key: 2,
			read: (after) => {
				const end = pageEnd(storage, "pim_rt_document_revisions", ["document_id", "seq"], after, { column: "content", scope: "revision" });
				if (!end) return [];
				return rows<{ document_id: number; seq: number; kind: string; version: number; content: string }>(
					storage,
					"SELECT document_id, seq, kind, version, content FROM pim_rt_document_revisions WHERE (document_id, seq) > (?, ?) AND (document_id, seq) <= (?, ?) ORDER BY document_id, seq",
					Number(after?.[0] ?? -1),
					Number(after?.[1] ?? -1),
					...end,
				).map((row) => [row.document_id, row.seq, row.kind, row.version, getText(storage, "revision", row.document_id, row.content, row.seq)]);
			},
		},
	];
}

/** How PostgreSQL writes a value as text. */
const asText = (value: Cell): string | null => (value === null ? null : String(value));

async function copy(client: PoolClient, table: Table, ownerId: string, partitionId: string): Promise<number> {
	const names = table.columns.map(([name]) => name);
	let copied = 0;
	for (let after: Cell[] | undefined; ; ) {
		const page = table.read(after);
		if (page.length === 0) break;
		const values = names.map((_, column) => page.map((row) => row[column]!));
		await client.query(
			`INSERT INTO ${S}.${table.name} (owner_id, partition_id, ${names.join(", ")}) SELECT $1, $2, x.* FROM unnest(${table.columns.map(([, type], column) => `$${column + 3}::${type}[]`).join(", ")}) AS x`,
			[ownerId, partitionId, ...values],
		);
		const key = names.slice(0, table.key);
		const found = await client.query<Record<string, string | null>>(
			`SELECT ${names.map((name) => `t.${name}::text AS ${name}`).join(", ")} FROM ${S}.${table.name} t
			 JOIN unnest(${key.map((_, column) => `$${column + 3}::bigint[]`).join(", ")}) AS k(${key.join(", ")}) USING (${key.join(", ")})
			 WHERE t.owner_id = $1 AND t.partition_id = $2 ORDER BY ${key.map((name) => `t.${name}`).join(", ")}`,
			[ownerId, partitionId, ...values.slice(0, table.key)],
		);
		if (found.rows.length !== page.length || page.some((row, index) => row.some((value, column) => asText(value) !== found.rows[index]![names[column]!]))) {
			throw new HandbackMismatch(`${table.name} of partition ${partitionId} did not copy as stored`);
		}
		copied += page.length;
		after = page.at(-1)!;
	}
	const counted = await client.query<{ n: string }>(`SELECT count(*) AS n FROM ${S}.${table.name} WHERE owner_id = $1 AND partition_id = $2`, [ownerId, partitionId]);
	if (Number(counted.rows[0]!.n) !== copied) throw new HandbackMismatch(`${table.name} of partition ${partitionId} holds ${counted.rows[0]!.n} rows, not the ${copied} of the object`);
	return copied;
}

/**
 * What the Live projector reads to build the transcript PostgreSQL serves (`pim_runtime.commit_receipts` and `runtime_outbox`): each commit's receipt, the conversations and
 * entries it wrote, and one more commit that reports every conversation's live state and queue as they are now.
 */
async function writeHistory(client: PoolClient, storage: DurableSqliteStorage, ownerId: string, partitionId: string, last: number): Promise<number> {
	for (let after = 0; ; ) {
		const page = rows<{ seq: number; batch_id: string; epoch: number; write_count: number; committed_at: number }>(storage, `SELECT seq, batch_id, epoch, write_count, committed_at FROM pim_rt_receipts WHERE seq > ? ORDER BY seq LIMIT ${PAGE}`, after);
		if (page.length === 0) break;
		await client.query(
			`INSERT INTO ${S}.commit_receipts (owner_id, partition_id, batch_id, commit_seq, holder_id, epoch, write_count, committed_at)
			 SELECT $1, $2, x.batch_id, x.seq, $3, x.epoch, x.write_count, to_timestamp(x.at / 1000.0) FROM unnest($4::uuid[], $5::bigint[], $6::bigint[], $7::int[], $8::double precision[]) AS x(batch_id, seq, epoch, write_count, at)`,
			[ownerId, partitionId, FAMILY_HOLDER, page.map((r) => r.batch_id), page.map((r) => r.seq), page.map((r) => r.epoch), page.map((r) => r.write_count), page.map((r) => r.committed_at)],
		);
		after = page.at(-1)!.seq;
	}

	const current = last + 1;
	storage.sql.exec(`DROP TABLE IF EXISTS ${CHANGES}`);
	storage.sql.exec(`CREATE TABLE ${CHANGES} (seq INTEGER NOT NULL, rank INTEGER NOT NULL, id INTEGER NOT NULL, conversation_id INTEGER NOT NULL, PRIMARY KEY (seq, rank, id)) WITHOUT ROWID`);
	// A fork is linked to its parent at the commit that made it, which its copied documents say.
	storage.sql.exec(
		`INSERT INTO ${CHANGES} SELECT seq, 0, id, id FROM (SELECT c.id, coalesce(
			(SELECT min(created_at) FROM pim_rt_documents d WHERE d.scope_kind = 'conversation' AND d.scope_id = c.id),
			(SELECT min(commit_seq) FROM pim_rt_entries e WHERE e.conversation_id = c.id),
			(SELECT commit_seq FROM pim_rt_entries e WHERE e.id = c.parent_at)) AS seq
		 FROM pim_rt_conversations c WHERE c.parent_conversation_id IS NOT NULL) WHERE seq IS NOT NULL`,
	);
	storage.sql.exec(`INSERT INTO ${CHANGES} SELECT commit_seq, 1, id, conversation_id FROM pim_rt_entries`);
	storage.sql.exec(`INSERT INTO ${CHANGES} SELECT ?, 2, id, scope_id FROM pim_rt_documents WHERE scope_kind = 'conversation' AND retired_at IS NULL AND kind IN ('w:pi.live', 'w:pi.inbox')`, current);
	const reported = rows(storage, `SELECT 1 FROM ${CHANGES} WHERE rank = 2 LIMIT 1`).length > 0;
	if (reported) {
		await client.query(`INSERT INTO ${S}.commit_receipts (owner_id, partition_id, batch_id, commit_seq, holder_id, epoch, write_count) VALUES ($1, $2, gen_random_uuid(), $3, $4, 0, 0)`, [ownerId, partitionId, current, FAMILY_HOLDER]);
	}

	type Row = { seq: number; ordinal: number; conversationId: number; chat: string; payload: string };
	let pending: Row[] = [];
	let text = 0;
	const send = async () => {
		if (pending.length === 0) return;
		await client.query(
			`INSERT INTO ${S}.runtime_outbox (owner_id, partition_id, commit_seq, ordinal, projection_version, public_chat_id, conversation_id, event_kind, payload)
			 SELECT $1, $2, x.seq, x.ordinal, ${PROJECTION_VERSION}, x.chat, x.conversation, 'commit', x.payload FROM unnest($3::bigint[], $4::int[], $5::uuid[], $6::bigint[], $7::text[]) AS x(seq, ordinal, chat, conversation, payload)`,
			[ownerId, partitionId, pending.map((r) => r.seq), pending.map((r) => r.ordinal), pending.map((r) => r.chat), pending.map((r) => r.conversationId), pending.map((r) => r.payload)],
		);
		pending = [];
		text = 0;
	};
	/** The commit being gathered: by conversation, in the order each first appears, which is its ordinal. */
	let commit: { seq: number; conversations: Map<number, { chat: string; changes: { type: string; id: number; conversationId: number }[] }> } | undefined;
	const close = async () => {
		if (!commit) return;
		let ordinal = 0;
		for (const [conversationId, { chat, changes }] of commit.conversations) {
			const payload = JSON.stringify({ changes });
			pending.push({ seq: commit.seq, ordinal: ++ordinal, conversationId, chat, payload });
			text += payload.length;
			if (pending.length >= PAGE || text >= PAGE_TEXT) await send();
		}
		commit = undefined;
	};
	const types = ["conversation", "entry", "document.change"];
	for (let after: [number, number, number] = [-1, -1, -1]; ; ) {
		const page = rows<{ seq: number; rank: number; id: number; conversation_id: number; public_chat_id: string }>(
			storage,
			`SELECT c.seq, c.rank, c.id, c.conversation_id, n.public_chat_id FROM ${CHANGES} c LEFT JOIN pim_rt_conversations n ON n.id = c.conversation_id
			 WHERE (c.seq, c.rank, c.id) > (?, ?, ?) ORDER BY c.seq, c.rank, c.id LIMIT ${PAGE}`,
			...after,
		);
		if (page.length === 0) break;
		for (const row of page) {
			if (commit && commit.seq !== row.seq) await close();
			commit ??= { seq: row.seq, conversations: new Map() };
			let conversation = commit.conversations.get(row.conversation_id);
			if (!conversation) commit.conversations.set(row.conversation_id, (conversation = { chat: row.public_chat_id, changes: [] }));
			conversation.changes.push({ type: types[row.rank]!, id: row.id, conversationId: row.conversation_id });
		}
		const end = page.at(-1)!;
		after = [end.seq, end.rank, end.id];
	}
	await close();
	await send();
	storage.sql.exec(`DROP TABLE ${CHANGES}`);
	return reported ? current : last;
}

/**
 * Give up on every earlier attempt to hand a partition over, and say whether it is still its object's. It waits for an attempt that PostgreSQL is still committing: the
 * answer is what became of it, not what was true before it landed. Call it in a transaction of its own as the owner.
 */
export async function fenceHandback(client: Pick<PoolClient, "query">, ownerId: string, partitionId: string): Promise<boolean> {
	return ((await client.query(`UPDATE ${S}.partitions SET epoch = epoch + 1 WHERE owner_id = $1 AND partition_id = $2 AND holder_id = $3`, [ownerId, partitionId, FAMILY_HOLDER])).rowCount ?? 0) > 0;
}

/**
 * Copy the partition `storage` holds into PostgreSQL and hand it over. `client` is in a transaction as the owner. `storage` may be undefined for a partition whose object never
 * stored anything. Throws `HandbackMismatch` when the copy is not exact, and anything else when the partition is not the object's to give; either way, roll back.
 */
export async function handBackPartition(client: PoolClient, storage: DurableSqliteStorage | undefined, handback: Handback): Promise<HandbackCounts> {
	const { ownerId, partitionId } = handback;
	const held = (await client.query<{ holder_id: string | null; epoch: string }>(`SELECT holder_id, epoch FROM ${S}.partitions WHERE owner_id = $1 AND partition_id = $2 FOR UPDATE`, [ownerId, partitionId])).rows[0];
	if (held?.holder_id !== FAMILY_HOLDER) throw new Error(`Partition ${partitionId} is not held by its object`);
	if (Number(held.epoch) !== handback.fence) throw new Error(`This attempt to hand partition ${partitionId} over was given up on`);
	const counts = { conversations: 0, entries: 0, tasks: 0, submissions: 0, documents: 0, revisions: 0, commits: 0 };
	let nextSeq = 1;
	let epoch = 0;
	const partition = storage && partitionRow(storage);
	if (storage && partition) {
		if (partition.owner_id !== ownerId || partition.partition_id !== partitionId) throw new Error("The object's records are another partition's");
		const written: Record<string, number> = {};
		for (const table of tablesOf(storage)) written[table.name] = await copy(client, table, ownerId, partitionId);
		Object.assign(counts, { conversations: written.conversations, entries: written.entries, tasks: written.tasks, submissions: written.submissions, documents: written.documents, revisions: written.document_revisions });

		// The directory already holds the chats the object published; the rest are added now.
		for (let after = -1; ; ) {
			const chats = rows<{ id: number; public_chat_id: string }>(storage, `SELECT id, public_chat_id FROM pim_rt_conversations WHERE id > ? ORDER BY id LIMIT ${PAGE}`, after);
			if (chats.length === 0) break;
			const ids = chats.map((chat) => chat.id);
			const publicIds = chats.map((chat) => chat.public_chat_id);
			await client.query(`INSERT INTO ${S}.conversation_partitions (owner_id, conversation_id, partition_id, public_chat_id) SELECT $1, x.id, $2, x.chat FROM unnest($3::bigint[], $4::uuid[]) AS x(id, chat) ON CONFLICT DO NOTHING`, [ownerId, partitionId, ids, publicIds]);
			const routed = await client.query<{ n: string }>(
				`SELECT count(*) AS n FROM ${S}.conversation_partitions c JOIN unnest($3::bigint[], $4::uuid[]) AS x(id, chat) ON c.conversation_id = x.id AND c.public_chat_id = x.chat WHERE c.owner_id = $1 AND c.partition_id = $2`,
				[ownerId, partitionId, ids, publicIds],
			);
			if (Number(routed.rows[0]!.n) !== chats.length) throw new HandbackMismatch(`The directory does not route every chat of partition ${partitionId} as the object does`);
			after = ids.at(-1)!;
		}

		counts.commits = partition.next_seq - 1;
		nextSeq = (await writeHistory(client, storage, ownerId, partitionId, partition.next_seq - 1)) + 1;
		epoch = partition.epoch;
	}
	for (const note of handback.notes) {
		await client.query(`INSERT INTO ${S}.pending_notes (owner_id, partition_id, note_key, conversation_id, entry) VALUES ($1, $2, $3, $4, $5::json) ON CONFLICT DO NOTHING`, [ownerId, partitionId, note.key, note.conversationId, JSON.stringify(note.entry)]);
	}
	if (handback.settledSignals.length > 0) {
		await client.query(`UPDATE ${S}.durable_signals SET settled_at = clock_timestamp() WHERE owner_id = $1 AND partition_id = $2 AND signal_key = ANY($3) AND settled_at IS NULL`, [ownerId, partitionId, handback.settledSignals]);
	}
	// A Runner claims it at once, resumes what was under way, and releases it if nothing was.
	await client.query(
		`INSERT INTO ${S}.due_work (owner_id, partition_id, state, activation_seq, reason) VALUES ($1, $2, 'needs_owner', 1, 'handed back')
		 ON CONFLICT (owner_id, partition_id) DO UPDATE SET state = 'needs_owner', next_due_at = NULL, activation_seq = ${S}.due_work.activation_seq + 1, reason = 'handed back', updated_at = clock_timestamp()`,
		[ownerId, partitionId],
	);
	await client.query(`UPDATE ${S}.partitions SET holder_id = NULL, lease_expires_at = NULL, next_seq = $3, epoch = greatest(epoch, $4) WHERE owner_id = $1 AND partition_id = $2`, [ownerId, partitionId, nextSeq, epoch]);
	return counts;
}
