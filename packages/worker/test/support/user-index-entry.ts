// A Worker for `user-index.test.ts` only: it plays the gateway and the transport in front of `UserIndexDO`, inside workerd,
// so the RPC calls and the guard callback are the real ones. Nothing deploys it.
import { chatRevision, messageRevision } from "@pim/live/sink/contract";
import type { SearchCandidate } from "@pim/live/sink/search-sink";
import { consumeFamilyBatch, UserIndexDO as Index, type UserIndexStub } from "../../src/do/user-index.ts";

/** The object, plus counts of what it holds, which nothing but this test can ask for. */
export class UserIndexDO extends Index {
	stored(word = ""): { docs: number; remnants: number; pending: number; pagesWithWord: number } {
		const { sql } = this.ctx.storage as unknown as { sql: SqlStorage };
		const count = (query: string, ...bindings: string[]) => sql.exec<{ n: number }>(query, ...bindings).one().n;
		return {
			docs: count("SELECT count(*) AS n FROM sink_doc"),
			remnants: count("SELECT count(*) AS n FROM sink_doc d JOIN sink_reclaim r ON r.family_id = d.family_id AND r.generation = d.generation AND r.chat_id = ''"),
			pending: count("SELECT count(*) AS n FROM sink_reclaim"),
			// Pages of the text index that hold the word's bytes, whether or not a search could find it.
			pagesWithWord: word ? count("SELECT count(*) AS n FROM sink_fts_data WHERE instr(block, CAST(? AS BLOB)) > 0", word) : 0,
		};
	}
}

export interface Call {
	/** `consume` delivers `message` as the transport would; anything else is a method of the named object. */
	readonly method: "consume" | "fetch" | "stored" | keyof UserIndexStub;
	readonly name?: string;
	readonly message?: unknown;
	readonly args?: unknown[];
	/** For `search`: the source of truth now, which the guard answers from. */
	readonly truth?: Record<string, { agentId: string; title: string; archived: boolean; messages: Record<string, { role: "user" | "assistant"; text: string }> }>;
}

interface Env {
	readonly USER_INDEX: { getByName(name: string): UserIndexStub & { fetch(url: string): Promise<Response> } };
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const call = (await request.json()) as Call;
		try {
			if (call.method === "consume") return Response.json(await consumeFamilyBatch(env.USER_INDEX, call.message));
			const stub = env.USER_INDEX.getByName(call.name!);
			if (call.method === "fetch") return Response.json({ status: (await stub.fetch("http://index/search?query=heron")).status });
			const guard = async (candidates: SearchCandidate[]): Promise<SearchCandidate[]> =>
				candidates.flatMap(({ chatId, messageId }) => {
					const chat = call.truth?.[chatId];
					const message = messageId ? chat?.messages[messageId] : undefined;
					if (!chat || (messageId && !message)) return [];
					return [{ chatId, chatRevision: chatRevision(chat), ...(message ? { messageId, messageRevision: messageRevision(message) } : {}) }];
				});
			const method = (stub as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[call.method]!;
			const args = call.method === "search" ? [...call.args!, guard] : (call.args ?? []);
			// Called on the stub, not through the taken-off function: an RPC method is found by the property it is called as.
			return Response.json(await Reflect.apply(method, stub, args));
		} catch (error) {
			return Response.json({ thrown: String(error) });
		}
	},
};
