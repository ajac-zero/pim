/**
 * What each command kind does to a conversation, over the few things a host of a partition provides. The PostgreSQL Runner (`./runner.ts`)
 * and a conversation family's object (`@pim/worker`) both apply commands with these, so a message, a decision, a queued edit or a retry
 * means the same wherever a chat is kept.
 */
import type { Context } from "@earendil-works/chord/context";
import {
	type Conversation,
	type ConversationId,
	type Cursor,
	ConversationBusy,
	defineEntry,
	type EntryId,
	type EntryRecord,
	type Harness,
	InboxDoc,
	LiveDoc,
	type SubmissionDraft,
	type TaskId,
} from "@earendil-works/pi-durable";
import type { DurableSignal, Command } from "./signals.ts";

export type { Command };

export type ChatAgent = NonNullable<Parameters<Harness["createConversation"]>[0]["agent"]> & {
	readonly explicit?: boolean;
	/** Tools the chat does not have, by name: a chat's kind decides, and the tools stay registered for the chats that have them. The model is not offered them, `tool_search` does not find them and a `codemode` script cannot call them. */
	readonly hideTools?: readonly string[];
	/** Extensions the chat does not have, by name: their tools and the namespaces they declare are left out as with `hideTools`. */
	readonly hideExtensions?: readonly string[];
};
export const removing = (names: readonly string[]) => ({ remove: names.map((name) => ({ name }) as never) });
export const withoutExplicit = ({ explicit: _explicit, hideTools, hideExtensions, ...agent }: ChatAgent) => ({
	...agent,
	...(hideTools && hideTools.length > 0 ? { tools: removing(hideTools) } : {}),
	...(hideExtensions && hideExtensions.length > 0 ? { extensions: removing(hideExtensions) } : {}),
});

/** A partition as a command reaches it: its Harness, and the host's own ways of doing what reaches outside a conversation. */
export type CommandHost = {
	readonly partitionId: string;
	readonly ownerId: string;
	readonly harness: Harness;
	/** The public chat id of a conversation about to be made. */
	readonly storage: { reservePublicChatId(publicChatId: string): void };
	readonly chatAgent?: ((ownerId: string, publicChatId?: string) => ChatAgent | Promise<ChatAgent>) | undefined;
	/** See `RunnerOptions.beforeUserMessage`. */
	readonly beforeUserMessage?: ((ownerId: string, publicChatId: string) => Promise<{ readonly before: readonly { readonly type: "text"; readonly text: string }[]; readonly taken?: () => Promise<void> } | undefined>) | undefined;
	report(error: unknown): void;
	/** Truthy when a chat already has a conversation, which is what a redelivered fork finds. */
	routed(publicChatId: string): Promise<unknown>;
	heldGeneration(conversation: Conversation, context: Context): Promise<TaskId | undefined>;
	resumeHeld(command: Command, taskId: TaskId): Promise<void>;
	/** Store a decision or a wake before anything acts on it. */
	recordSignal(signal: { key: string; kind: DurableSignal["kind"]; taskId: number; callId?: string; payload?: unknown }): Promise<unknown>;
	applySignals(): Promise<void>;
	stopRun(conversation: Conversation, context: Context): Promise<void>;
};

/** A command the partition cannot ever run: it is completed, not retried. */
export class CommandRejected extends Error {
	constructor(
		message: string,
		/** `busy` where the agent is at work, which a person can stop or wait out. */
		readonly code: "busy" | "rejected" = "rejected",
	) {
		super(message);
		this.name = "CommandRejected";
	}
}

/** The entry that takes a conversation back to a person's message (`retryFromCommand`): what it omits is the retried turn and what came after it. */
const RETRY_KIND = "pim.retry"; // also named in `projectEntries` (@pim/shared), which hides it
const RetryEntry = defineEntry<{ from: number; request: string }>(RETRY_KIND);

export type Input = Extract<SubmissionDraft, { type: "input" }>["content"];

const conversationOf = async (host: CommandHost, command: Command, context: Context): Promise<Conversation> => {
	if (command.conversationId === undefined) throw new CommandRejected(`Command ${command.commandId} names no conversation`);
	const conversation = await host.harness.conversation(command.conversationId as ConversationId, context);
	if (conversation === undefined) throw new CommandRejected(`Conversation ${command.conversationId} is not in partition ${host.partitionId}`);
	return conversation;
};

/**
 * The chat's model is read again before each message, so a model chosen for this chat alone (or the agent's, or Settings') is the next turn's, and so is the reasoning effort the
 * application chose, for a chat that was made before it chose one as for a new one.
 */
const refreshAgent = async (host: CommandHost, conversation: Conversation, command: Command, context: Context): Promise<void> => {
	if (command.publicChatId === undefined || host.chatAgent === undefined) return;
	try {
		const chosen = await host.chatAgent(host.ownerId, command.publicChatId);
		const wanted = chosen.explicit === false ? undefined : chosen.model;
		const current = await conversation.agent(context);
		// The tools and extensions its kind of chat does not have are left out, also for a chat made before they were; a chat that has them again (a chat that became an agent's again) gets them back.
		const change = {
			...(chosen.hideTools !== undefined ? { tools: chosen.hideTools.length > 0 ? removing(chosen.hideTools) : null } : {}),
			...(chosen.hideExtensions !== undefined ? { extensions: chosen.hideExtensions.length > 0 ? removing(chosen.hideExtensions) : null } : {}),
			...(wanted != null && (wanted.provider !== current.model?.provider || wanted.modelId !== current.model?.modelId) ? { model: wanted } : {}),
			...(chosen.thinkingLevel !== undefined && chosen.thinkingLevel !== current.thinkingLevel ? { thinkingLevel: chosen.thinkingLevel } : {}),
		};
		if (Object.keys(change).length > 0) await conversation.configure(change, context);
	} catch (error) {
		host.report(error);
	}
};

/** user_message, trigger_fire and coding_wake each put input in front of a conversation; the contract's `piRequestId` deduplicates a redelivery. */
const inputCommand = async (host: CommandHost, command: Command, context: Context) => {
	const conversation = await conversationOf(host, command, context);
	let content = (command.payload.content ?? command.payload.text) as Input | undefined;
	if (content === undefined) throw new CommandRejected(`Command ${command.commandId} has no content`);
	// A message written with `write` goes into the conversation without waking its agent (a hook's words): it is in its context from its next request.
	if (command.payload.write === true) {
		await conversation.submit({ type: "write", requestId: command.piRequestId, entry: { kind: "pim.write", model: [{ role: "user", content, timestamp: Date.now() }] } }, context);
		return;
	}
	// A run held after its model request failed for good waits for a person: a retry asks the model again without saying the message twice, and a new message goes on with it.
	const held = command.kind === "user_message" ? await host.heldGeneration(conversation, context) : undefined;
	// A retry the system asks for (a usage limit that reset) changes nothing for a chat that is no longer held: the person went on, or tried again, in the meantime.
	if (held === undefined && command.payload.retry === true && command.payload.onlyIfHeld === true) return;
	if (command.kind === "user_message") await refreshAgent(host, conversation, command, context);
	if (held !== undefined && command.payload.retry === true) return host.resumeHeld(command, held);
	const whenBusy = command.payload.whenBusy as "steer" | "followUp" | "reject" | undefined;
	// What the host wants the agent to know before the person's words (the files that changed since it last saw them) goes first, in the same message.
	let told: (() => Promise<void>) | undefined;
	if (command.kind === "user_message" && command.publicChatId !== undefined && host.beforeUserMessage !== undefined) {
		try {
			const extra = await host.beforeUserMessage(host.ownerId, command.publicChatId);
			if (extra !== undefined && extra.before.length > 0) {
				content = [...extra.before, ...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content)] as Input;
				told = extra.taken;
			}
		} catch (error) {
			host.report(error);
		}
	}
	try {
		await conversation.submit({ type: "input", content, requestId: command.piRequestId, ...(whenBusy === undefined ? {} : { whenBusy }) }, context);
	} catch (error) {
		// A message sent to be refused while the agent is at work was not taken, and never will be.
		if (error instanceof ConversationBusy) throw new CommandRejected(`Conversation ${command.conversationId} is at work`, "busy");
		throw error;
	}
	if (told !== undefined) await told().catch((error) => host.report(error));
	if (held !== undefined) await host.resumeHeld(command, held);
};

/**
 * Takes the conversation back to just after the person's message in entry `from` and asks the model again, in place: every later entry is left out of what the model reads
 * (pi's `omit` edit, so the entries stay and the prompt up to the message is exactly what it was, which keeps the provider's cache), and the Live projection hides them. A compaction
 * or a new context after the message is undone with it: the head marker in effect at the message is written again, so the context is what it was then, not what the
 * compaction made of it. A run at work is not cut off; one held after its request failed is the person's to end, which withdraws the messages queued behind it.
 * Redelivered, it does nothing the first time did not: the entry it wrote says which command wrote it.
 */
const retryFromCommand = async (host: CommandHost, command: Command, context: Context) => {
	const conversation = await conversationOf(host, command, context);
	const from = Number(command.payload.entry);
	if (!Number.isSafeInteger(from)) throw new CommandRejected(`Command ${command.commandId} names no message to retry from`);
	const live = await host.harness.snapshot(LiveDoc, conversation.id, context);
	if (live?.run !== undefined) {
		if ((await host.heldGeneration(conversation, context)) === undefined) throw new CommandRejected(`Conversation ${command.conversationId} is at work`, "busy");
		await host.stopRun(conversation, context);
	}
	await refreshAgent(host, conversation, command, context);
	await conversation.commit(async (tx) => {
		const message = await tx.entry(from as EntryId);
		if (message?.conversationId !== conversation.id || message.kind !== "pi.user") throw new CommandRejected(`Entry ${from} is not a message of conversation ${command.conversationId}`);
		const later: EntryRecord[] = [];
		for (let cursor: Cursor | undefined; ; ) {
			const page = await tx.scanEntries({ conversationId: conversation.id, minEntryId: (from + 1) as EntryId, order: "ascending" }, 500, cursor);
			later.push(...page.items);
			if (page.next === undefined) break;
			cursor = page.next;
		}
		if (later.some((entry) => entry.kind === RETRY_KIND && (entry.data as { request?: string } | undefined)?.request === command.piRequestId)) return;
		// What a compaction or a reset after the message did to the context is undone by the marker that was in effect at it, or by the start of the conversation.
		let restore: { head: EntryId; model?: EntryRecord["model"] } | undefined;
		if (later.some((entry) => entry.head !== undefined)) {
			let found: EntryRecord | undefined;
			for (let cursor: Cursor | undefined; found === undefined; ) {
				const page = await tx.scanEntries({ conversationId: conversation.id, maxEntryId: from as EntryId, order: "descending" }, 200, cursor);
				found = page.items.find((entry) => entry.head !== undefined);
				if (page.next === undefined) break;
				cursor = page.next;
			}
			const first = found === undefined ? (await tx.scanEntries({ conversationId: conversation.id, order: "ascending" }, 1)).items[0] : undefined;
			restore = found !== undefined ? { head: found.head!, ...(found.model === undefined ? {} : { model: found.model }) } : { head: first!.id };
		}
		if (later.length === 0 && restore === undefined) return;
		await tx.appendEntry(RetryEntry, conversation.id, { edits: later.map((entry) => ({ target: entry.id, action: "omit" as const })), data: { from, request: command.piRequestId }, ...restore });
	}, context);
	await conversation.submit({ type: "continue", requestId: command.piRequestId }, context);
};

/**
 * Summarizes the older part of the conversation now, in place: pi-durable's own compaction (`Conversation.compact`), the one it runs by itself near the end of the model's context
 * window. The entries all stay; the summary entry names the first one the model still reads, so it is sent the summary and what came after. The conversation is not at work
 * meanwhile (a run, or a compaction already under way, is refused: the person asks again), and one with too little to summarize is left as it was. The summary is written once the
 * model has answered, which is after this command is done; a failed one is in the conversation's live document (`compactionFailure`).
 */
const compactCommand = async (host: CommandHost, command: Command, context: Context) => {
	const conversation = await conversationOf(host, command, context);
	const live = await host.harness.snapshot(LiveDoc, conversation.id, context);
	if (live?.run !== undefined || (live?.compactions?.length ?? 0) > 0) throw new CommandRejected(`Conversation ${command.conversationId} is at work`, "busy");
	await refreshAgent(host, conversation, command, context);
	await conversation.compact(undefined, context);
};

/** approval_decision and task_wake become durable signals: the decision is in PostgreSQL before anything acts on it, and is applied now and at every later activation. */
const signalCommand = async (host: CommandHost, command: Command, context: Context) => {
	const taskId = Number(command.payload.taskId);
	if (!Number.isSafeInteger(taskId)) throw new CommandRejected(`Command ${command.commandId} names no task`);
	await host.recordSignal({
		key: `${command.kind}:${command.commandId}`,
		kind: command.kind === "approval_decision" ? "approval" : "resume",
		taskId,
		...(typeof command.payload.callId === "string" ? { callId: command.payload.callId } : {}),
		payload: command.payload,
	});
	await host.applySignals();
	void context;
};

const abortCommand = async (host: CommandHost, command: Command, context: Context) => {
	await host.stopRun(await conversationOf(host, command, context), context);
};

const handoffCommand = async (host: CommandHost, command: Command, context: Context) => {
	// The application names the summary it carries `summary` (`Conversations.handoff`); `handoff` is the runtime's own word for it.
	const handoff = command.payload.handoff ?? command.payload.summary;
	await (await conversationOf(host, command, context)).reset(typeof handoff === "string" ? handoff : undefined, context);
};

/**
 * Forks the conversation the command is addressed to at the entry `at`, under the new chat's public id. The commit that creates the fork writes its
 * directory row, so a redelivered command finds the chat routed and does nothing.
 */
const forkCommand = async (host: CommandHost, command: Command, context: Context) => {
	const parent = await conversationOf(host, command, context);
	if (command.publicChatId === undefined) throw new CommandRejected(`Command ${command.commandId} names no chat for the fork`);
	if (await host.routed(command.publicChatId)) return;
	host.storage.reservePublicChatId(command.publicChatId);
	await parent.fork(Number(command.payload.at) as EntryId, { ownership: { kind: "ownerless" } }, context);
};

/**
 * Changes a message queued behind the conversation's running turn, before the agent reads it: `steer` has it join the running work after the agent's
 * current step, `edit` replaces its content, `cancel` takes it back. A message the agent has read already, or that was taken back, is no longer there:
 * nothing changes, and nothing is retried. Only inputs are changed, never the entries Pim queued for itself.
 */
const queueChangeCommand = async (host: CommandHost, command: Command, context: Context) => {
	const conversation = await conversationOf(host, command, context);
	const id = Number(command.payload.id);
	const change = command.payload.change;
	if (!Number.isSafeInteger(id) || (change !== "steer" && change !== "cancel" && change !== "edit")) throw new CommandRejected(`Command ${command.commandId} names no change of a queued message`);
	if (change === "edit" && command.payload.content === undefined) throw new CommandRejected(`Command ${command.commandId} edits a queued message to nothing`);
	await conversation.commit(async (tx) => {
		const items = (await tx.doc(InboxDoc, conversation.id)).items;
		const index = items.findIndex((item) => item.id === id);
		const item = items[index];
		if (!item || item.mode === "write") return;
		if (change === "steer") item.mode = "steer";
		else if (change === "cancel") {
			tx.settleSubmission(item.id, { status: "unanswered", reason: "aborted" });
			items.splice(index, 1);
		} else item.content = command.payload.content as typeof item.content;
	}, context);
};

/** What each contract command kind does in the owning partition. */
export const BUILTIN_COMMANDS: Readonly<Record<string, (host: CommandHost, command: Command, context: Context) => Promise<void>>> = {
	user_message: inputCommand,
	trigger_fire: inputCommand,
	coding_wake: inputCommand,
	approval_decision: signalCommand,
	task_wake: signalCommand,
	abort: abortCommand,
	compaction_handoff: handoffCommand,
	fork: forkCommand,
	queue_change: queueChangeCommand,
	retry_from: retryFromCommand,
	compact: compactCommand,
};
