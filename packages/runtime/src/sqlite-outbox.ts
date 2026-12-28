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

export type SourceCommit = {
	readonly version: typeof SOURCE_VERSION;
	readonly ownerId: string;
	readonly partitionId: string;
	/** Gapless per partition. */
	readonly seq: number;
	readonly batchId: string;
	readonly committedAt: string;
	readonly changes: readonly SourceChange[];
};

/** Up to `limit` commits after Seq `after`, oldest first. Throws if commits after `after` were already trimmed. */
export function readSourceOutbox(storage: DurableSqliteStorage, options: { after?: number; limit?: number } = {}): SourceCommit[] {
	const after = options.after ?? 0;
	const partition = partitionRow(storage);
	if (partition === undefined) return [];
	if (after < partition.trimmed_seq) throw new RangeError(`The source outbox has been trimmed through Seq ${partition.trimmed_seq}; it cannot be read after ${after}`);
	const receipts = rows<{ seq: number; batch_id: string; committed_at: number }>(storage, "SELECT seq, batch_id, committed_at FROM pim_rt_receipts WHERE seq > ? ORDER BY seq LIMIT ?", after, options.limit ?? 100);
	return receipts.map((receipt) => ({
		version: SOURCE_VERSION,
		ownerId: partition.owner_id,
		partitionId: partition.partition_id,
		seq: receipt.seq,
		batchId: receipt.batch_id,
		committedAt: new Date(receipt.committed_at).toISOString(),
		changes: rows<{ ordinal: number; change: string }>(storage, "SELECT ordinal, change FROM pim_rt_outbox WHERE seq = ? ORDER BY ordinal", receipt.seq).map(
			(row) => JSON.parse(getText(storage, "outbox", receipt.seq, row.change, row.ordinal)) as SourceChange,
		),
	}));
}

/** Drop the changes of commits through `through`, once they are durable downstream. Repeating it changes nothing. */
export function trimSourceOutbox(storage: DurableSqliteStorage, through: number): void {
	if (!Number.isSafeInteger(through) || through < 0) throw new RangeError(`Not a Seq: ${through}`);
	storage.transactionSync(() => {
		const partition = partitionRow(storage);
		if (partition === undefined) return;
		const bound = Math.min(through, partition.next_seq - 1);
		storage.sql.exec("DELETE FROM pim_rt_outbox WHERE seq <= ?", bound);
		storage.sql.exec("DELETE FROM pim_rt_chunks WHERE scope = 'outbox' AND id <= ?", bound);
		storage.sql.exec("UPDATE pim_rt_partition SET trimmed_seq = max(trimmed_seq, ?) WHERE singleton = 1", bound);
	});
}
