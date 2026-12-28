/**
 * One conversation family as a host would run it: `SqlitePiStorage`, pi's own Harness with a scripted model, and the
 * search exporter over the same database. It writes as the Runner does (a reserved public chat id, forks, `pim.retry`)
 * and marks answers as the server's reply hook does. Node's tests and the workerd Durable Object both use it.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { type FauxResponseStep, fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { createRegistry, type Cursor, defineEntry, defineExtension, defineTool, type EntryId, type EntryRecord, GenerationTask, Harness, hook } from "@earendil-works/pi-durable";
import type { IdSource } from "@pim/runtime/id-allocator";
import type { DurableSqliteStorage } from "@pim/runtime/sqlite-db";
import { trimSourceOutbox } from "@pim/runtime/sqlite-outbox";
import { SqlitePiStorage } from "@pim/runtime/sqlite-storage";
import { DIRECT_REPLY } from "@pim/shared/transcript";
import { Type } from "typebox";
import { type ExportLimits, FamilySearchExporter } from "../../src/sink/exporter.ts";

const ctx = BACKGROUND_CONTEXT;
const RetryEntry = defineEntry<{ from: number; request: string }>("pim.retry");

export { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall };

export type FamilyOptions = {
	readonly ownerId: string;
	readonly familyId: string;
	/** Stands in for the owner's central sequence. */
	readonly ids: IdSource;
	readonly limits?: Partial<ExportLimits>;
	readonly now?: () => number;
};

export async function openFamily(storage: DurableSqliteStorage, options: FamilyOptions) {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "lookup",
			tools: [defineTool({ name: "lookup", description: "Looks something up", parameters: Type.Object({ q: Type.String() }), replay: "safe", execute: async () => ({ output: [{ type: "text", text: "tooloutput-capercaillie" }] }) })],
		}),
	);
	registry.install(defineExtension({ name: "replies", hooks: [hook(GenerationTask, { afterResponse: (answer: unknown) => void ((answer as Record<string, unknown>)[DIRECT_REPLY] = true) } as never)] }));
	const pi = await SqlitePiStorage.open({ storage, ownerId: options.ownerId, partitionId: options.familyId, kind: "family", ids: options.ids, sourcePolicy: "progress-markers" });
	const harness = await Harness.open(pi, { models, registry, settings: { retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 } } }, ctx);
	harness.resume();
	// Opened when first asked for, so a test can write history that search has never seen.
	let exporter: FamilySearchExporter | undefined;
	const open = () => FamilySearchExporter.open(storage, { ownerId: options.ownerId, familyId: options.familyId, ...(options.limits ? { limits: options.limits } : {}), ...(options.now ? { now: options.now } : {}) });

	const conversation = async (chatId: string) => {
		const row = storage.sql.exec("SELECT id FROM pim_rt_conversations WHERE public_chat_id = ?", chatId).toArray()[0] as { id: number } | undefined;
		if (!row) throw new Error(`No conversation of chat ${chatId}`);
		return (await harness.conversation(row.id as never, ctx))!;
	};
	const entries = async (chatId: string): Promise<EntryRecord[]> => [...(await (await conversation(chatId)).entries({ order: "ascending" }, 500, undefined, ctx)).items];
	let requests = 0;

	return {
		pi,
		harness,
		get exporter() {
			return (exporter ??= open());
		},
		/** As after a restart: the next use opens another over the same database. */
		restartExporter(): void {
			exporter = undefined;
		},
		entries,
		/** Trims the source outbox through `through`, by default all of it. */
		trim(through = Number.MAX_SAFE_INTEGER): void {
			while (!trimSourceOutbox(storage, through).done);
		},
		/** A sub-conversation a task of this chat owns, as pi's own tools make them, saying `text`. */
		async subconversation(chatId: string, text: string): Promise<void> {
			const owner = { conversationId: (await conversation(chatId)).id, taskId: await pi.mintId() };
			const id = await pi.mintId();
			const entry = { id: await pi.mintId(), conversationId: id, kind: "pi.user", model: [{ role: "user", content: text, timestamp: Date.now() }] };
			await commitWrites(pi, [{ type: "conversation", value: { id, owner } } as never, { type: "entry", value: entry } as never], ctx);
		},
		async newChat(chatId: string): Promise<void> {
			pi.reservePublicChatId(chatId);
			await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "m" } } }, ctx);
		},
		/** A turn: the person says `text` and the model answers with `replies`, every one of which is used. */
		async say(chatId: string, text: string, ...replies: (string | FauxResponseStep)[]): Promise<void> {
			faux.setResponses(replies.map((reply) => (typeof reply === "string" ? fauxAssistantMessage(reply) : reply)));
			const submission = await (await conversation(chatId)).submit({ type: "input", content: text, requestId: `r${++requests}-${crypto.randomUUID()}` }, ctx);
			await submission.wait(ctx);
			await (await conversation(chatId)).waitForIdle(ctx);
		},
		async fork(parentChatId: string, chatId: string): Promise<void> {
			const parent = await conversation(parentChatId);
			const at = (await parent.entries({ order: "descending" }, 1, undefined, ctx)).items[0]!.id;
			pi.reservePublicChatId(chatId);
			await parent.fork(at, { ownership: { kind: "ownerless" } }, ctx);
		},
		/** Leaves out everything after entry `from`, as the Runner's `retry_from` does. */
		async retract(chatId: string, from: number): Promise<void> {
			const chat = await conversation(chatId);
			await chat.commit(async (tx) => {
				const later: EntryRecord[] = [];
				for (let cursor: Cursor | undefined; ; ) {
					const page = await tx.scanEntries({ conversationId: chat.id, minEntryId: (from + 1) as EntryId, order: "ascending" }, 500, cursor);
					later.push(...page.items);
					if (page.next === undefined) break;
					cursor = page.next;
				}
				await tx.appendEntry(RetryEntry, chat.id, { edits: later.map((entry) => ({ target: entry.id, action: "omit" as const })), data: { from, request: crypto.randomUUID() } });
			}, ctx);
		},
		async close(): Promise<void> {
			await harness.close(ctx);
		},
	};
}

export type Family = Awaited<ReturnType<typeof openFamily>>;
