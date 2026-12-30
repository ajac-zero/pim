/**
 * The partition's source outbox in SQLite: what each commit wrote, as it was at that commit, written in the commit's
 * own transaction. A downstream mapper needs no later read of the partition, so it never sees a newer state than the
 * commit it is mapping.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationRecord, DocumentRecord, EntryRecord, SubmissionRecord } from "@earendil-works/pi-durable";
import type { AnyTask } from "./records.ts";
import { type DurableSqliteStorage, getText, partitionRow, rows } from "./sqlite-db.ts";

/** The shape version of `SourceCommit`; a consumer reads it before it reads a change. */
export const SOURCE_VERSION = 1;

/**
 * What the outbox copies of a commit. `full`: every record, and each changed document's whole value.
 * `progress-markers`: a commit that only streamed more of an answer or a tool's output into `pi.live` has no changes,
 * only a `progress` marker, and copies no value (which would be the whole answer so far at every step). Every other
 * commit is as under `full`.
 */
export type SourcePolicy = "full" | "progress-markers";

/** The conversation a change belongs to, as pi numbers it and as clients name it. */
type InConversation = { readonly conversationId: number; readonly publicChatId: string };

export type SourceChange =
	| (InConversation & { readonly type: "conversation"; readonly id: number; readonly parentPublicChatId?: string; readonly record: ConversationRecord })
	/** The entry as stored: a picture kept in the object store is its reference, never base64. */
	| (InConversation & { readonly type: "entry"; readonly id: number; readonly record: EntryRecord })
	| (InConversation & { readonly type: "task"; readonly id: number; readonly record: AnyTask })
	| (InConversation & { readonly type: "submission"; readonly id: number; readonly record: SubmissionRecord })
	/**
	 * A document this commit created, changed or retired: its record and, unless retired, its whole value after the
	 * commit. Its conversation is that of its conversation or task scope; a session document has none.
	 */
	| (Partial<InConversation> & { readonly type: "document"; readonly id: number; readonly record: DocumentRecord; readonly content?: { readonly version: number; readonly value: JsonValue } });

/**
 * Document `id`, a `pi.live`, got more streamed text or tool output. The value is not copied, and no later read of the
 * outbox gives it: the next `document` change of this id has the state as it was then, and
 * `Storage.document(id, "current")` has it now.
 */
export type SourceProgress = InConversation & { readonly id: number };

/** A row of the outbox: a change, or a marker. */
export type StoredChange = SourceChange | (SourceProgress & { readonly type: "progress" });

export type SourceCommit = {
	readonly version: typeof SOURCE_VERSION;
	readonly ownerId: string;
	readonly partitionId: string;
	/** Gapless per partition. */
	readonly seq: number;
	readonly batchId: string;
	readonly committedAt: string;
	readonly changes: readonly SourceChange[];
	/** Only under `progress-markers`, on a commit that only streamed progress; its `changes` are empty. */
	readonly progress?: readonly SourceProgress[];
};

/** A commit from its header and its stored rows. */
export function sourceCommit(header: Pick<SourceCommit, "ownerId" | "partitionId" | "seq" | "batchId" | "committedAt">, stored: readonly string[]): SourceCommit {
	const changes: SourceChange[] = [];
	const progress: SourceProgress[] = [];
	for (const text of stored) {
		const change = JSON.parse(text) as StoredChange;
		if (change.type !== "progress") changes.push(change);
		else progress.push({ id: change.id, conversationId: change.conversationId, publicChatId: change.publicChatId });
	}
	return { version: SOURCE_VERSION, ...header, changes, ...(progress.length === 0 ? {} : { progress }) };
}

/** Bounds of one page or one trim. A value above the maximum is lowered to it. */
export type SourceBounds = {
	/** Commits; default 100, at most 1,000. */
	readonly limit?: number;
	/** UTF-8 bytes of stored changes; default 4 MiB, at most 16 MiB. A first commit larger than this is taken alone. */
	readonly maxBytes?: number;
};

export type SourcePage = {
	/** Commits after `after`, oldest first. */
	readonly commits: SourceCommit[];
	/** UTF-8 bytes of the stored changes of `commits`. */
	readonly bytes: number;
	/** The bounds applied. */
	readonly limit: number;
	readonly maxBytes: number;
	/** The first commit alone is larger than `maxBytes`: it is returned by itself, so a reader always moves on. */
	readonly oversized: boolean;
	/** Commits follow the last one returned. A page can hold fewer than `limit` and still have more. */
	readonly more: boolean;
};

export type SourceTrim = {
	/** The Seq the outbox is now trimmed through. */
	readonly trimmedThrough: number;
	/** False while commits at or below `through` remain: call again. */
	readonly done: boolean;
};

type Receipt = { seq: number; batch_id: string; committed_at: number; bytes: number };

function bound(name: string, value: number | undefined, fallback: number, max: number): number {
	if (value === undefined) return fallback;
	if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer, not ${value}`);
	return Math.min(value, max);
}

function checkSeq(name: string, value: number): number {
	if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} is not a Seq: ${value}`);
	return value;
}

/** The oldest commits after `after`, up to `through`, that fit the bounds: at least one if there is any. Reads no changes. */
function fitting(storage: DurableSqliteStorage, after: number, through: number, options: SourceBounds) {
	const limit = bound("limit", options.limit, 100, 1_000);
	const maxBytes = bound("maxBytes", options.maxBytes, 4 * 1024 * 1024, 16 * 1024 * 1024);
	const found = rows<Receipt>(storage, "SELECT seq, batch_id, committed_at, bytes FROM pim_rt_receipts WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?", after, through, limit + 1);
	let bytes = 0;
	let count = 0;
	while (count < Math.min(found.length, limit) && (count === 0 || bytes + found[count]!.bytes <= maxBytes)) bytes += found[count++]!.bytes;
	return { receipts: found.slice(0, count), bytes, limit, maxBytes, more: count < found.length };
}

/** One bounded page of commits after Seq `after`. Throws if commits after `after` were already trimmed. */
export function readSourcePage(storage: DurableSqliteStorage, options: SourceBounds & { after?: number } = {}): SourcePage {
	const after = checkSeq("after", options.after ?? 0);
	const partition = partitionRow(storage);
	if (partition !== undefined && after < partition.trimmed_seq) throw new RangeError(`The source outbox has been trimmed through Seq ${partition.trimmed_seq}; it cannot be read after ${after}`);
	const { receipts, bytes, limit, maxBytes, more } = fitting(storage, after, Number.MAX_SAFE_INTEGER, options);
	const commits = receipts.map((receipt) =>
		sourceCommit(
			{ ownerId: partition!.owner_id, partitionId: partition!.partition_id, seq: receipt.seq, batchId: receipt.batch_id, committedAt: new Date(receipt.committed_at).toISOString() },
			rows<{ ordinal: number; change: string }>(storage, "SELECT ordinal, change FROM pim_rt_outbox WHERE seq = ? ORDER BY ordinal", receipt.seq).map((row) => getText(storage, "outbox", receipt.seq, row.change, row.ordinal)),
		),
	);
	return { commits, bytes, limit, maxBytes, oversized: bytes > maxBytes, more };
}

/** The commits of `readSourcePage`. Continue after the last one's Seq until a read returns none. */
export function readSourceOutbox(storage: DurableSqliteStorage, options: SourceBounds & { after?: number } = {}): SourceCommit[] {
	return readSourcePage(storage, options).commits;
}

/**
 * Drop the changes of the oldest commits through `through`, once they are durable downstream: at most one bounded page,
 * in one transaction. Call again until `done`. Progress is stored, so it resumes after a restart, and repeating it
 * changes nothing.
 */
export function trimSourceOutbox(storage: DurableSqliteStorage, through: number, options: SourceBounds = {}): SourceTrim {
	checkSeq("through", through);
	return storage.transactionSync(() => {
		const partition = partitionRow(storage);
		const from = partition?.trimmed_seq ?? 0;
		const { receipts, more } = fitting(storage, from, Math.min(through, (partition?.next_seq ?? 1) - 1), options);
		const last = receipts.at(-1)?.seq;
		if (last === undefined) return { trimmedThrough: from, done: true };
		storage.sql.exec("DELETE FROM pim_rt_outbox WHERE seq <= ?", last);
		storage.sql.exec("DELETE FROM pim_rt_chunks WHERE scope = 'outbox' AND id <= ?", last);
		storage.sql.exec("UPDATE pim_rt_partition SET trimmed_seq = ? WHERE singleton = 1", last);
		return { trimmedThrough: last, done: !more };
	});
}
