/**
 * Reads of a family's own runtime tables, never of anything the exporter or the index keeps: what its messages are right
 * now (the guard asks this before it shows a hit), whether a commit of the source outbox is whole, and the bounded pages
 * a recovery rebuilds from. These are the tables of `@pim/runtime/sqlite-db`; pi never deletes a conversation or an entry.
 */
import type { ConversationRecord, EntryRecord } from "@earendil-works/pi-durable";
import { type DurableSqliteStorage, getText, partitionRow, rows } from "@pim/runtime/sqlite-db";
import { type SourceCommit, sourceCommit } from "@pim/runtime/sqlite-outbox";
import { type SearchMessage, searchMessage } from "./mapping.ts";

export type MessageRef = { readonly chatId: string; readonly messageId: string };

/** A record the runtime wrote that can no longer be read whole. Nothing built from this family's history is complete. */
export class TruthUnreadable extends Error {
	override readonly name = "TruthUnreadable";
}

function read<T>(storage: DurableSqliteStorage, scope: "conversation" | "entry", id: number, column: string): T {
	try {
		return JSON.parse(getText(storage, scope, id, column)) as T;
	} catch (error) {
		throw new TruthUnreadable(`${scope} ${id} cannot be read`, { cause: error });
	}
}

/** The entry, if it is stored in that conversation. */
export function readEntry(storage: DurableSqliteStorage, conversationId: number, entryId: number): EntryRecord | undefined {
	const row = rows<{ record: string }>(storage, "SELECT record FROM pim_rt_entries WHERE id = ? AND conversation_id = ?", entryId, conversationId)[0];
	return row === undefined ? undefined : read<EntryRecord>(storage, "entry", entryId, row.record);
}

/** The home's root, and pi's own sub-conversations that a task owns, are no chat of the person's. */
export function isInternalConversation(storage: DurableSqliteStorage, conversationId: number): boolean {
	if (conversationId === 1) return true;
	const row = rows<{ record: string }>(storage, "SELECT record FROM pim_rt_conversations WHERE id = ?", conversationId)[0];
	if (row === undefined) throw new TruthUnreadable(`conversation ${conversationId} is missing`);
	return read<ConversationRecord>(storage, "conversation", conversationId, row.record).owner !== undefined;
}

/** Conversations after id `after`, oldest first. */
export const conversationsAfter = (storage: DurableSqliteStorage, after: number, limit: number) =>
	rows<{ id: number; chatId: string }>(storage, "SELECT id, public_chat_id AS chatId FROM pim_rt_conversations WHERE id > ? ORDER BY id LIMIT ?", after, limit);

/** A conversation's own entries after id `after` that were committed by Seq `until`, with about how large each is stored. */
export const entriesAfter = (storage: DurableSqliteStorage, conversationId: number, after: number, until: number, limit: number) =>
	// A record over the row limit is stored in parts of about a million characters, and its column says how many.
	rows<{ id: number; bytes: number }>(
		storage,
		`SELECT id, CASE WHEN record LIKE '@%' THEN CAST(substr(record, 2) AS INTEGER) * 1000000 ELSE length(record) END AS bytes
		 FROM pim_rt_entries WHERE conversation_id = ? AND id > ? AND commit_seq <= ? ORDER BY id LIMIT ?`,
		conversationId,
		after,
		until,
		limit,
	);

/**
 * Checks one page of the ids the runtime claimed: each conversation and entry among them must still have its row.
 * Returns the last id checked, or undefined when there are none after `after`.
 */
export function checkRecords(storage: DurableSqliteStorage, after: number, limit: number): number | undefined {
	const page = "SELECT id, kind FROM pim_rt_record_ids WHERE id > ? ORDER BY id LIMIT ?";
	const missing = rows<{ id: number; kind: string }>(
		storage,
		`SELECT r.id, r.kind FROM (${page}) r
		 WHERE (r.kind = 'entry' AND NOT EXISTS (SELECT 1 FROM pim_rt_entries e WHERE e.id = r.id))
			OR (r.kind = 'conversation' AND NOT EXISTS (SELECT 1 FROM pim_rt_conversations c WHERE c.id = r.id))
		 LIMIT 1`,
		after,
		limit,
	)[0];
	if (missing !== undefined) throw new TruthUnreadable(`${missing.kind} ${missing.id} is missing`);
	return rows<{ last: number | null }>(storage, `SELECT max(id) AS last FROM (${page})`, after, limit)[0]?.last ?? undefined;
}

const utf8 = new TextEncoder();

/**
 * The source commit `seq`, or undefined when the outbox does not hold it whole: its receipt is gone, or the changes
 * stored are not the bytes the receipt says the commit wrote.
 */
export function readCommit(storage: DurableSqliteStorage, seq: number): SourceCommit | undefined {
	const receipt = rows<{ batch_id: string; committed_at: number; bytes: number }>(storage, "SELECT batch_id, committed_at, bytes FROM pim_rt_receipts WHERE seq = ?", seq)[0];
	const partition = partitionRow(storage);
	if (receipt === undefined || partition === undefined) return undefined;
	const found = rows<{ ordinal: number; change: string }>(storage, "SELECT ordinal, change FROM pim_rt_outbox WHERE seq = ? ORDER BY ordinal", seq);
	let stored: string[];
	try {
		stored = found.map((row) => getText(storage, "outbox", seq, row.change, row.ordinal));
	} catch {
		return undefined;
	}
	if (stored.reduce((sum, change) => sum + utf8.encode(change).length, 0) !== receipt.bytes) return undefined;
	const header = { ownerId: partition.owner_id, partitionId: partition.partition_id, seq, batchId: receipt.batch_id, committedAt: new Date(receipt.committed_at).toISOString() };
	return sourceCommit(header, stored);
}

/** The entries a later entry of the conversation took out of the transcript, as a retry does. */
function omitted(storage: DurableSqliteStorage, conversationId: number): Set<number> {
	// A record over the row limit is stored in parts, and its column says only how many.
	const found = rows<{ id: number; record: string }>(storage, `SELECT id, record FROM pim_rt_entries WHERE conversation_id = ? AND (record LIKE '%"action":"omit"%' OR record LIKE '@%')`, conversationId);
	return new Set(found.flatMap((row) => (read<EntryRecord>(storage, "entry", row.id, row.record).edits ?? []).flatMap((edit) => (edit.action === "omit" ? [Number(edit.target)] : []))));
}

/** The visible messages among `refs`, mapped as they are indexed. A fork's inherited messages belong to the chat that wrote them. */
export function visibleMessages(storage: DurableSqliteStorage, refs: readonly MessageRef[]): (MessageRef & SearchMessage)[] {
	const chats = new Map<string, { id: number; omitted: Set<number> } | undefined>();
	return refs.flatMap(({ chatId, messageId }) => {
		if (!chats.has(chatId)) {
			const row = rows<{ id: number; record: string }>(storage, "SELECT id, record FROM pim_rt_conversations WHERE public_chat_id = ?", chatId)[0];
			chats.set(chatId, row === undefined ? undefined : { id: row.id, omitted: omitted(storage, row.id) });
		}
		const chat = chats.get(chatId);
		const entryId = Number(messageId);
		if (chat === undefined || !Number.isSafeInteger(entryId) || chat.omitted.has(entryId)) return [];
		const entry = readEntry(storage, chat.id, entryId);
		const message = entry === undefined ? undefined : searchMessage(entry);
		return message === undefined ? [] : [{ chatId, messageId, ...message }];
	});
}
