/**
 * What search holds of a conversation family, as a mapping from the source of truth. The exporter builds its batches with
 * these functions and the gateway's guard builds its revisions with them, so the two agree on what a chat and a message
 * are. A change here changes revisions: rebuild the indexes with it.
 *
 * A message is the person's own words, or the agent's finished reply, and nothing else: no notices or reminders Pim gives
 * the agent itself, no thinking, no tool calls or results, no progress note, summary or system prompt, no streaming
 * partial. Anything shaped like a credential is masked.
 */
import type { EntryRecord } from "@earendil-works/pi-durable";
import { isId, MAX_TEXT_BYTES, sha256 } from "@pim/live/sink/contract";
import { redactSecrets } from "@pim/shared/redact";
import { APP_POST, fromPerson, replyOfMessage, withoutFileChanges } from "@pim/shared/transcript";

/** The agent of a chat that names none: it is answered by whichever agent is the person's default when they write. */
export const DEFAULT_AGENT_ID = "_default";
/** The agent of a temporary agent's chat, which keeps no agent. */
export const TEMPORARY_AGENT_ID = "_temporary";

/** A chat as the application holds it. */
export type ChatSource = {
	readonly agentId: string | null;
	/** `conversations.ephemeral_agent` is set. */
	readonly temporaryAgent?: boolean;
	readonly title: string | null;
	/** Whether the chat was marked Done (`conversations.archived_at`). Done by age is worked out when listing and is not here. */
	readonly archived: boolean;
};

export type SearchMessage = { readonly role: "user" | "assistant"; readonly text: string };

const utf8 = new TextEncoder();

/** At most `MAX_TEXT_BYTES` of UTF-8, cut between characters. */
function cut(value: string): string {
	if (value.length * 3 <= MAX_TEXT_BYTES) return value;
	const bytes = utf8.encode(value);
	if (bytes.length <= MAX_TEXT_BYTES) return value;
	let end = MAX_TEXT_BYTES;
	// Back to the first byte of the character the limit falls in.
	while ((bytes[end]! & 0xc0) === 0x80) end--;
	return new TextDecoder().decode(bytes.subarray(0, end));
}

export const searchText = (value: string): string => cut(redactSecrets(value));

export function searchAgentId(chat: Pick<ChatSource, "agentId" | "temporaryAgent">): string {
	if (chat.temporaryAgent) return TEMPORARY_AGENT_ID;
	if (chat.agentId === null || chat.agentId === "") return DEFAULT_AGENT_ID;
	return isId(chat.agentId) ? chat.agentId : `_x${sha256(chat.agentId).slice(0, 32)}`;
}

/** A chat's indexed fields, the ones `chatRevision` covers. */
export const searchChat = (chat: ChatSource): { agentId: string; title: string; archived: boolean } => ({ agentId: searchAgentId(chat), title: searchText(chat.title ?? ""), archived: chat.archived });

/** The message an entry shows, or undefined when it shows none that search holds. */
export function searchMessage(entry: EntryRecord): SearchMessage | undefined {
	const message = entry.model?.[0];
	if (entry.kind === "pi.user" && message?.role === "user") {
		const content = withoutFileChanges(message.content);
		const said = typeof content === "string" ? content : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n");
		if (!fromPerson(said)) return undefined;
		const text = said.replace(APP_POST, "");
		return text.trim() === "" ? undefined : { role: "user", text: searchText(text) };
	}
	if (entry.kind === "pi.assistant" && message?.role === "assistant") {
		const reply = replyOfMessage(message as Parameters<typeof replyOfMessage>[0]);
		return reply === undefined ? undefined : { role: "assistant", text: searchText(reply) };
	}
	return undefined;
}

/** When an entry's message was written, or 0 when it does not say. */
export function messageTime(entry: EntryRecord): number {
	const at = (entry.model?.[0] as { timestamp?: unknown } | undefined)?.timestamp;
	return Number.isSafeInteger(at) && (at as number) >= 0 ? (at as number) : 0;
}
