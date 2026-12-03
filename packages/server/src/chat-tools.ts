/**
 * The tool that reads other chats, ported from v1 (`src/extensions/chats.ts`): any agent reads another of the person's chats with `read_chat`.
 */
import { Type } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { App } from "@pim/app/app";
import type { Principal } from "@pim/contracts/identity";
import { transcriptPage } from "@pim/live/projections/snapshots";
import { conversationText } from "./compat/utility.ts";

type Result = { output: { type: "text"; text: string }[]; isError?: boolean };
type Call = { chat: string | null; p: Principal; api: any; agentId: string | null; context: any };
type Define = (name: string, description: string, parameters: any, run: (app: App, call: Call, args: any) => Promise<Result>) => ToolRegistration;

const text = (s: string, isError = false): Result => ({ output: [{ type: "text", text: s }], ...(isError ? { isError } : {}) });

/** How much of a chat a read keeps: its latest part. */
const READ_CHAT_CHARS = 48_000;

export function chatTools(deps: { ownerId: string; read: Define }): ToolRegistration[] {
	const { ownerId } = deps;
	const readChat = deps.read(
		"read_chat",
		"Read another of the person's chats by its id, which they can copy from the chat's title bar: what they said and what the agent in it sent them. Use it to carry on from a chat in a new one, or to check what was done in a previous chat. A long chat is cut to its latest part.",
		Type.Object({ id: Type.String({ minLength: 1, description: "The chat's id." }) }),
		async (app, _call, a) => {
			const id = String(a.id).trim();
			const chat = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
				? (await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT title FROM pim_app.conversations WHERE public_chat_id = $1 AND deleted_at IS NULL AND kind <> 'visit'", [id])).rows))[0]
				: undefined;
			if (!chat) return text(`The person has no chat with id ${a.id}.`, true);
			const said = conversationText((await transcriptPage(app.db.pool, ownerId, id)).messages, READ_CHAT_CHARS);
			return text(`Chat${chat.title ? ` "${chat.title}"` : ""}:\n\n${said || "(nothing was said)"}`);
		},
	);
	return [readChat];
}
