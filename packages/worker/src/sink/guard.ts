/** The gateway's trusted `SearchGuard`: revisions computed from current source truth, mapped as the exporter maps it. */
import { chatRevision, messageRevision } from "@pim/live/sink/contract";
import type { SearchGuard } from "@pim/live/sink/search-sink";
import type { MessageRef } from "./family-truth.ts";
import { type ChatSource, type SearchMessage, searchChat } from "./mapping.ts";

export type SearchTruth = {
	/** The chats among `chatIds` that exist, are not deleted and the searching principal may see now. */
	chats(chatIds: readonly string[]): Promise<readonly (ChatSource & { readonly chatId: string })[]>;
	/** The messages among `refs` visible now, from their families (`visibleMessages`). Every chat in it is one `chats` returned. */
	messages(refs: readonly MessageRef[]): Promise<readonly (MessageRef & SearchMessage)[]>;
};

export function searchGuard(truth: SearchTruth): SearchGuard {
	return async (candidates) => {
		const chats = new Map((await truth.chats([...new Set(candidates.map((c) => c.chatId))])).map((chat) => [chat.chatId, chatRevision(searchChat(chat))]));
		const wanted = candidates.flatMap((c) => (c.messageId !== undefined && chats.has(c.chatId) ? [{ chatId: c.chatId, messageId: c.messageId }] : []));
		const messages = new Map((wanted.length === 0 ? [] : await truth.messages(wanted)).map((m) => [`${m.chatId}\n${m.messageId}`, messageRevision(m)]));
		return candidates.flatMap(({ chatId, messageId }) => {
			const chat = chats.get(chatId);
			if (chat === undefined) return [];
			if (messageId === undefined) return [{ chatId, chatRevision: chat }];
			const message = messages.get(`${chatId}\n${messageId}`);
			return message === undefined ? [] : [{ chatId, messageId, chatRevision: chat, messageRevision: message }];
		});
	};
}
