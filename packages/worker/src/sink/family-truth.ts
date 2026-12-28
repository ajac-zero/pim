/**
 * What a family's own storage says its messages are right now, read from the runtime's records and never from anything
 * the exporter or the index keeps. The gateway's guard asks the family this before it shows a hit.
 */
import type { EntryRecord } from "@earendil-works/pi-durable";
import { type DurableSqliteStorage, getText, rows } from "@pim/runtime/sqlite-db";
import { type SearchMessage, searchMessage } from "./mapping.ts";

export type MessageRef = { readonly chatId: string; readonly messageId: string };

/** The entry, if it is stored in that conversation. */
export function readEntry(storage: DurableSqliteStorage, conversationId: number, entryId: number): EntryRecord | undefined {
	const row = rows<{ record: string }>(storage, "SELECT record FROM pim_rt_entries WHERE id = ? AND conversation_id = ?", entryId, conversationId)[0];
	return row === undefined ? undefined : (JSON.parse(getText(storage, "entry", entryId, row.record)) as EntryRecord);
}

/** The entries a later entry of the conversation took out of the transcript, as a retry does. */
function omitted(storage: DurableSqliteStorage, conversationId: number): Set<number> {
	// A record over the row limit is stored in parts, and its column says only how many.
	const found = rows<{ id: number; record: string }>(storage, `SELECT id, record FROM pim_rt_entries WHERE conversation_id = ? AND (record LIKE '%"action":"omit"%' OR record LIKE '@%')`, conversationId);
	return new Set(found.flatMap((row) => ((JSON.parse(getText(storage, "entry", row.id, row.record)) as EntryRecord).edits ?? []).flatMap((edit) => (edit.action === "omit" ? [Number(edit.target)] : []))));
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
