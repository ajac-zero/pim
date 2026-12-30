/**
 * What happens to an agent's answer once the model has written it. An agent's reply is the text of its final answer, so the pieces that `send_to_user` used to check and do at send time
 * are done here, on every answer a chat's model gives, without refusing anything:
 *
 * - the images it shows by a web address (`imagesIn`) are kept: only those a tool's result in this chat gave, at most `MAX_REPLY_IMAGES`, each copied into Pim's own object storage under
 *   `imageCopyId` and written into the answer as `/api/images/<id>`, so a reply never loads from a third party and a replayed turn keeps the same copies. Any other web image is left out; an image
 *   in the person's files stays by its `/workspace/...` path, which is served only to that person;
 * - when a run ends with a reply, the chat is marked as answered (`Conversations.markResponse`), which is what the unread mark and the notifier go by.
 *
 * A ```ui block that cannot be drawn and a widget the chat cannot show stay in the text, and the web app draws them as code with a note.
 */
import { GenerationTask, hook } from "@earendil-works/pi-durable";
import type { App } from "@pim/app/app";
import type { Principal } from "@pim/contracts/identity";
import type { Db as RuntimeDb } from "@pim/runtime/db";
import { replyOfMessage } from "@pim/shared/transcript";
import { fetchImage, imageCopyId, imagesIn, MAX_REPLY_IMAGES, rewriteImages } from "./reply-blocks.ts";

export type ReplyDeps = {
	ownerId: string;
	runtime: RuntimeDb;
	app: App | undefined;
	fetch: typeof fetch;
	publicUrl: (raw: string) => Promise<URL>;
	chatOf(conversationId: number | string): Promise<string | null>;
	principalOf(app: App, chat: string | null): Promise<Principal>;
	toolResultsOf?: ((conversationId: number | string) => Promise<string>) | undefined;
};

type Block = { type: string; text?: string };

/** The hooks, which the agent's extension carries with its tools. */
export function replyHook(deps: ReplyDeps) {
	const { ownerId, app } = deps;
	return hook(GenerationTask, {
				async afterResponse(answer: { stopReason: string; content: Block[] }, api: { conversationId: number | string }) {
					if (answer.stopReason === "error" || answer.stopReason === "aborted") return;
					const shown = imagesIn(answer.content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join("\n"));
					if (shown.length === 0) return;
					// A copy that can't be made leaves its image out: an answer never keeps an address from the web.
					const copies = await keepImages(deps, api.conversationId, shown).catch(() => new Map<string, string>());
					for (const block of answer.content) if (block.type === "text") block.text = rewriteImages(block.text ?? "", (url) => copies.get(url) ?? null);
				},
				async afterRun(run: { answer: unknown }, api: { conversationId: number | string; entry(id: unknown, context: unknown): Promise<{ model?: readonly object[] } | undefined> }, context: unknown) {
					if (!app) return;
					const message = (await api.entry(run.answer, context))?.model?.[0];
					if (replyOfMessage(message && { ...message, directReply: true }) === undefined) return;
					const chat = await deps.chatOf(api.conversationId);
					if (chat) await app.conversations.markResponse(ownerId, chat);
				},
			} as never);
}

/**
 * Copies of the images an answer shows, by their addresses on the web: those a tool's result in the chat gave and Pim could load, the first `MAX_REPLY_IMAGES` of them. An image no tool gave
 * (which the model may have made up, or been told to by a page it read) has none.
 */
async function keepImages(deps: ReplyDeps, conversationId: number | string, shown: string[]): Promise<Map<string, string>> {
	const { ownerId, runtime, app } = deps;
	const copies = new Map<string, string>();
	const chat = await deps.chatOf(conversationId);
	if (!app || !chat) return copies;
	// What the tools of this chat returned; the old protocol's own results (`send_to_user`'s copies, `ui_state`'s) are not a tool giving an image.
	const seen = deps.toolResultsOf ? await deps.toolResultsOf(conversationId) : (await runtime.read<{ record: string }>(ownerId, "SELECT record FROM pim_runtime.entries WHERE owner_id = $1 AND conversation_id = $2 AND record LIKE '%\"role\":\"toolResult\"%' AND record NOT LIKE '%\"toolName\":\"send_to_user\"%' AND record NOT LIKE '%\"toolName\":\"ui_state\"%'", [ownerId, conversationId])).rows.map((r) => r.record).join("\n");
	const p = await deps.principalOf(app, chat);
	for (const url of shown.filter((candidate) => seen.includes(candidate)).slice(0, MAX_REPLY_IMAGES)) {
		const got = await fetchImage(url, deps.publicUrl, deps.fetch);
		if (!got) continue;
		const id = imageCopyId(chat, url);
		await app.objects.put(p, { bytes: got.bytes, contentType: got.type, purpose: "image", key: `${ownerId}/${id}` });
		copies.set(url, `/api/images/${id}`);
	}
	return copies;
}
