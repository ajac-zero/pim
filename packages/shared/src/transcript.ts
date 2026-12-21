import type { ImageContent, JsonValue, Message, TextContent } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import type { EntryRecord } from "@earendil-works/pi-durable";

/** Private harness continuation after a person's message was answered with nothing, never a message from the person. */
export const REPLY_REMINDER = "[Reply required] Your last answer had no text, so the person saw nothing. Answer their message now: your answer is the text you write when you are done with your tools.";

/** What the harness says after an answer was cut off at the output limit, once: a shorter answer is asked for, since the cut-off one could not be shown. */
export const CUT_OFF_REMINDER = "[Reply required] Your previous output was cut off at the output limit, so it was not shown or run. Answer now with a much shorter reply, and do not think at length. Put anything long in smaller pieces, such as an app in several app_create calls.";

/** The first words of the harness's own prompts of the old delivery protocol, which chats stored before replies were plain text still hold. */
const LEGACY_REMINDER = "[Delivery required]";

/** Whether a user-role message is one of the harness's reminders to answer, not something the person said. */
export function isReplyReminder(text: string): boolean {
	return text === REPLY_REMINDER || text === CUT_OFF_REMINDER || text.startsWith(LEGACY_REMINDER);
}

/** Why a run fails when a person's message is still unanswered after one reminder: trying the model again wouldn't help. */
export const NOT_ANSWERED = "The agent ended its turn without answering.";

/**
 * How the error starts when an answer was cut off at the output limit twice in a row: the model ran out of output
 * tokens (reasoning counts) before it finished. Not retried, since another request ends the same way; the rest of the message
 * says the limit it hit, so the person can raise the model's longest answer or pick another model.
 */
export const OUT_OF_OUTPUT_TOKENS = "The model ran out of output tokens before finishing";

/** The error for an answer cut off at `limit` output tokens, with what the person can do. */
export function outOfOutputTokens(limit: number): string {
	const base = `${OUT_OF_OUTPUT_TOKENS}, twice`;
	const advice = "Ask for something smaller, use a model with a longer output limit or less reasoning, or set the model's longest answer in its provider settings.";
	const message = limit > 0 ? `${base} (limit ${limit}). ${advice}` : `${base}. ${advice}`;
	// A number such as 4500 would read as an HTTP status to pi's retry check; fail without it rather than retry.
	return isRetryableAssistantError({ stopReason: "error", errorMessage: message } as Parameters<typeof isRetryableAssistantError>[0]) ? `${base}. ${advice}` : message;
}

/**
 * Whether the turn a request is about to continue answers a person's message, and whether the harness has asked it to answer since. The turn is whatever follows the last input that is not
 * the harness's own reminder; background inputs (a scheduled task, a connector's event, an approval's decision, a team message) may end with no reply at all.
 */
export function replyOwed(messages: readonly Message[]): { required: boolean; reminded: boolean } {
	let required = false;
	let reminded = false;
	for (const message of messages) {
		if (message.role !== "user") continue;
		const input = typeof message.content === "string" ? message.content : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
		if (isReplyReminder(input)) {
			reminded = true;
			continue;
		}
		required = fromPerson(input) || input.startsWith(INTRODUCTION);
		reminded = false;
	}
	return { required, reminded };
}

/**
 * What a final answer that a person's message is waiting on comes to when it has no reply to show: `empty` when it stopped with nothing to say, `cut` when it was cut off at the output
 * limit. Undefined for an answer that has something to show, makes tool calls, or failed.
 */
export function noReply(answer: { stopReason: string; content: readonly { type: string; text?: string }[] }): "empty" | "cut" | undefined {
	if (answer.stopReason === "length") return "cut";
	if (answer.stopReason !== "stop" && answer.stopReason !== "toolUse") return undefined;
	if (answer.content.some((part) => part.type === "toolCall" || (part.type === "text" && (part.text ?? "").trim() !== ""))) return undefined;
	return "empty";
}

/** The text of an assistant message's text blocks, joined as the chat draws them. */
export const textOfBlocks = (content: readonly { type: string; text?: string }[]): string => content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("\n\n");

/**
 * The reply an assistant message is, in the shape pi stores it (`content` blocks): its text, when it was written as a plain-text answer (`directReply`), is finished, and makes no tool
 * call; otherwise undefined. Text beside a tool call is a progress note.
 */
export function replyOfMessage(message: { role?: string; content?: unknown; stopReason?: string; directReply?: unknown } | undefined): string | undefined {
	if (message?.role !== "assistant" || message.directReply !== true || message.stopReason === "error" || !Array.isArray(message.content)) return undefined;
	const content = message.content as { type: string; text?: string }[];
	if (content.some((part) => part.type === "toolCall")) return undefined;
	const text = textOfBlocks(content).trim();
	return text === "" ? undefined : text;
}

/** The reply a projected assistant message is (see `replyOfMessage`): the same, from its parts. */
export function replyOfProjected(message: Pick<TranscriptMessage, "role" | "parts" | "directReply" | "stopReason">): string | undefined {
	if (message.role !== "assistant" || message.directReply !== true || message.stopReason === "error" || message.parts.some((part) => part.type === "tool-call")) return undefined;
	const text = textOfBlocks(message.parts as readonly { type: string; text?: string }[]).trim();
	return text === "" ? undefined : text;
}

/** What a `send_to_user` call of the old delivery protocol sent the person in the chat: its message, undefined for a call with none or one that went to their inbox. */
export const sentOfCall = (arguments_: unknown): string | undefined => {
	const { message, channel } = (arguments_ ?? {}) as { message?: unknown; channel?: unknown };
	return typeof message === "string" && message.trim() !== "" && channel !== "email" ? message : undefined;
};

/**
 * The reply a turn ended with, from its entries newest first: the newest message's (see `replyOfMessage`). Undefined when it is anything else (a person's message, a tool's result, a failed
 * answer) or says nothing to show.
 */
export function finalReply(entries: readonly { model?: readonly object[] | undefined; kind?: string }[]): string | undefined {
	const entry = entries.find((candidate) => candidate.model?.[0] !== undefined && candidate.kind !== "pi.system");
	return replyOfMessage(entry?.model?.[0] as Parameters<typeof replyOfMessage>[0]);
}

/** How the message started that had an agent open a person's first chat by introducing itself, which an earlier release sent; chats that hold one still hide it, and apps don't show it. */
export const INTRODUCTION = "[Introduction]";

/** How the messages start that Pim gives an agent itself, not the person: an approval's decision, a scheduled task or a trigger firing, a connector event, tasks' answers. */
export const NOTICE_PREFIXES = [
	[/^\[Approval ([^\]]+)\]\s*/, "approval"],
	[/^\[Scheduled task[^\]]*\]\s*/, "schedule"],
	[/^\[Trigger "[^\n]*" [^\]\s]+\]\s*/, "schedule"],
	[/^\[(?:Connector|App) event\]\s*/, "event"],
	[/^\[Task update\]\s*/, "task"],
	[/^\[Coding thread [^\]\n]+\]\s*/, "coding"],
] as const;

/** How a message starts that tells an agent a coding thread it started ended a turn (see ./coding/supervisor.ts). */
export const CODING_EVENT = /^\[Coding thread /;

/** How a message starts that another agent put in a task's chat, with its name: the task it handed over (`delegateTasks` in `@pim/app/conversations`). */
export const HANDOFF = /^\[From ([^\]\n]+)\]\n?/;

/**
 * How a message starts that a computer app sent in the person's name (`pim.chat.compose({ send: true })`, see ../app/computer-apps.ts), with the app's title. It is the person's own
 * turn, so the agent answers it as any message, and the web app shows the label in its place and the rest as the message. The title is cleaned of what would end the label.
 */
export const APP_POST = /^\[Via app: ([^\]\n]+)\]\n?/;

/** The line that starts a message sent from the app titled `title`. */
export function viaApp(title: string): string {
	return `[Via app: ${title.replace(/[\p{Cc}[\]]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "App"}]\n`;
}

/** How the text part starts that Pim puts before the person's message when files the agent saw changed since its last turn (see ./file-changes.ts); the person's own message follows it, and the app shows only that. */
export const FILE_CHANGES = "[Files you changed since your last turn]";

/** The person's message without Pim's block of file changes. */
export function withoutFileChanges<T extends string | readonly (TextContent | ImageContent)[]>(content: T): T {
	if (typeof content === "string") return content;
	return (content as readonly (TextContent | ImageContent)[]).filter((part) => !(part.type === "text" && part.text.startsWith(FILE_CHANGES))) as unknown as T;
}

/** Whether a user-role message's text is the person's own, rather than something Pim or another agent gave the agent. */
export function fromPerson(text: string): boolean {
	if (isReplyReminder(text) || text.startsWith(INTRODUCTION) || HANDOFF.test(text)) return false;
	return NOTICE_PREFIXES.every(([prefix]) => !prefix.test(text));
}

/**
 * The headings of a model's summarized reasoning, in order. OpenAI's models
 * summarize theirs as sections that each start with a bold line, such as
 * "**Comparing flight prices**"; raw reasoning from other models has none.
 */
export function reasoningHeadings(thinking: string): string[] {
	return [...thinking.matchAll(/^\*\*([^*\n]+)\*\*[ \t]*$/gm)].map((match) => match[1]!.trim()).filter((heading) => heading !== "");
}

/**
 * A picture kept in the object store (`@pim/runtime/entry-media`), as a transcript shows it: by the address the Gate serves it from, with no bytes in the message.
 * A picture an entry still holds inline (one written before they were moved out) projects as `ImageContent`, `data` and all.
 */
export type MediaImagePart = { readonly type: "image"; readonly mimeType: string; readonly url: string; readonly sha256: string; readonly bytes: number };

/** Where the Gate serves a stored picture to its owner. */
export const mediaUrl = (sha256: string): string => `/api/media/${sha256}`;

/** `content` with each picture an entry stores by reference (`mediaRef`) shown by its address; pictures held inline, and other parts, are as they were. */
function projectContent<T extends { readonly type: string }>(content: readonly T[]): (T | MediaImagePart)[] {
	return content.map((part) => {
		const ref = (part as { mediaRef?: { sha256?: unknown; bytes?: unknown } }).mediaRef;
		if (part.type !== "image" || typeof ref?.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(ref.sha256) || typeof (part as { data?: unknown }).data === "string") return part;
		return { type: "image", mimeType: String((part as { mimeType?: unknown }).mimeType ?? ""), url: mediaUrl(ref.sha256), sha256: ref.sha256, bytes: Number(ref.bytes) || 0 };
	});
}

/**
 * A display-ready transcript message, projected from pi's entries for the
 * REST API. Streaming clients receive pi's own agent events instead and fold
 * them the same way.
 */
export type MessagePart =
	| TextContent
	| ImageContent
	| MediaImagePart
	| { readonly type: "thinking"; readonly text: string }
	| { readonly type: "tool-call"; readonly id: string; readonly name: string; readonly arguments: JsonValue; /** For a `send_to_user` call of the old delivery protocol, written since models were recorded: who is behind what it sent. */ readonly provenance?: Provenance }
	| {
			readonly type: "tool-result";
			readonly id: string;
			readonly name: string;
			readonly content: readonly (TextContent | ImageContent | MediaImagePart)[];
			readonly error: boolean;
			/** Structured tool details (for example codemode's nested calls and Outpost labels). */
			readonly details?: JsonValue;
	  };

/**
 * The model a request actually ran on, as the request itself recorded it: the provider and model the failover called (never the one a chat selected, which a fallback can
 * replace), and `served`, the model id the provider's response named when that differs from the one asked for, as a gateway's does.
 */
export type ModelIdentity = { readonly provider: string; readonly model: string; readonly served?: string };

/** The identity an assistant message records, or undefined when it names none: a message stored without one, or a placeholder, is not guessed at. */
export function modelIdentity(message: { readonly provider?: unknown; readonly model?: unknown; readonly responseModel?: unknown }): ModelIdentity | undefined {
	const { provider, model, responseModel } = message;
	if (typeof provider !== "string" || typeof model !== "string" || provider === "" || model === "") return undefined;
	return { provider, model, ...(typeof responseModel === "string" && responseModel !== "" && responseModel !== model ? { served: responseModel } : {}) };
}

/**
 * The models behind a message the agent said, as the server worked it out from the conversation's own entries when the message was written, and kept with it. `emitter` is the model
 * whose request wrote the message (null when the request recorded none). `contributors` are the models whose successful requests the message rests on, in the order they
 * answered, the emitter's among them; a request that failed is never one. `complete` is false when a successful request of that work recorded no model, or the work reaches back past
 * entries that could not be read (a fork's parent): the list may then be missing models, and none is guessed.
 */
export type Provenance = { readonly emitter: ModelIdentity | null; readonly contributors: readonly ModelIdentity[]; readonly complete: boolean };

/**
 * Whether the entries given are the whole of the work before the target: `more` when older entries exist and could be read, `start` when the first of them is where the conversation
 * began, `cut` when older ones exist that will not be read.
 */
export type ProvenanceEdge = "more" | "start" | "cut";

const sameModel = (a: ModelIdentity, b: ModelIdentity) => a.provider === b.provider && a.model === b.model && a.served === b.served;

const textOfUser = (message: Extract<Message, { role: "user" }>): string => (typeof message.content === "string" ? message.content : withoutFileChanges(message.content).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"));

/**
 * The provenance of each `send_to_user` call of the last entry (the old delivery protocol, kept for the chats that hold such calls), from the conversation's entries in order up to and including it; undefined when the entries do not yet reach back to a
 * boundary and `edge` is `more`, for the caller to read older ones. The work toward a message is every successful request (`stop` or `toolUse`) since the last thing that opened new work:
 * a person's message, a notice, another agent's handoff, a context reset, or the message sent before. A compaction is not one, and entries a retry left out are not seen. A request counts once,
 * by its entry; its sends share one provenance, and a request that sent counts toward the next message only if it also made another tool call, whose result that message rests on.
 */
export function sendProvenance(entries: readonly EntryRecord[], edge: ProvenanceEdge): Record<string, Provenance> | undefined {
	const target = entries.at(-1);
	const message = target?.model?.[0];
	if (message?.role !== "assistant") return {};
	const calls = message.content.flatMap((part) => (part.type === "toolCall" && part.name === "send_to_user" ? [part.id] : []));
	if (calls.length === 0) return {};
	const omitted = new Set(entries.flatMap((entry) => (entry.edits ?? []).flatMap((edit) => (edit.action === "omit" ? [Number(edit.target)] : []))));
	const ok = (m: Extract<Message, { role: "assistant" }>) => m.stopReason === "stop" || m.stopReason === "toolUse";
	/** Newest first: the target's own request, then those before it. */
	const worked: (ModelIdentity | null)[] = ok(message) ? [modelIdentity(message) ?? null] : [];
	const failedSends = new Set<string>();
	let settled = false;
	for (let index = entries.length - 2; index >= 0 && !settled; index--) {
		const entry = entries[index]!;
		if (omitted.has(Number(entry.id))) continue;
		if (entry.kind === "pi.reset") {
			settled = true;
			break;
		}
		const m = entry.model?.[0];
		if (m === undefined || entry.kind === "pi.compaction") continue;
		if (m.role === "toolResult") {
			if (m.isError) failedSends.add(m.toolCallId);
		} else if (m.role === "user") {
			const text = textOfUser(m);
			// The harness's own prompts open nothing; whatever else a user-role message says, the person or Pim, starts new work.
			if (!isReplyReminder(text) && !text.startsWith(INTRODUCTION)) settled = true;
		} else if (m.role === "assistant" && ok(m)) {
			const delivered = m.content.some((part) => part.type === "toolCall" && part.name === "send_to_user" && !failedSends.has(part.id) && typeof (part.arguments as { message?: unknown } | undefined)?.message === "string" && (part.arguments as { message: string }).message !== "");
			const forward = m.content.some((part) => part.type === "toolCall" && part.name !== "send_to_user");
			if (!delivered || forward) worked.push(modelIdentity(m) ?? null);
			if (delivered) settled = true;
		}
	}
	if (!settled && edge === "more") return undefined;
	const contributors: ModelIdentity[] = [];
	for (const model of [...worked].reverse()) if (model && !contributors.some((other) => sameModel(other, model))) contributors.push(model);
	const provenance: Provenance = { emitter: modelIdentity(message) ?? null, contributors, complete: !worked.includes(null) && (settled || edge === "start") };
	return Object.fromEntries(calls.map((call) => [call, provenance]));
}

/**
 * The provenance of the last entry's reply, from the conversation's entries in order up to and including it; null when that entry is not a reply (it makes a tool call, or is not an
 * assistant's answer), and undefined when the entries do not yet reach back to a boundary and `edge` is `more`, for the caller to read older ones. A reply is the text of the answer that
 * ended a turn, so the work toward it is every successful request (`stop` or `toolUse`) since the last thing that opened new work: a person's message, a notice, another agent's handoff or
 * a context reset. A compaction is not one, and entries a retry left out are not seen.
 */
export function replyProvenance(entries: readonly EntryRecord[], edge: ProvenanceEdge): Provenance | null | undefined {
	const target = entries.at(-1);
	const message = target?.model?.[0];
	if (message?.role !== "assistant" || message.content.some((part) => part.type === "toolCall") || textOfBlocks(message.content).trim() === "") return null;
	const omitted = new Set(entries.flatMap((entry) => (entry.edits ?? []).flatMap((edit) => (edit.action === "omit" ? [Number(edit.target)] : []))));
	const ok = (m: Extract<Message, { role: "assistant" }>) => m.stopReason === "stop" || m.stopReason === "toolUse";
	/** Newest first: the target's own request, then those before it. */
	const worked: (ModelIdentity | null)[] = ok(message) ? [modelIdentity(message) ?? null] : [];
	let settled = false;
	for (let index = entries.length - 2; index >= 0 && !settled; index--) {
		const entry = entries[index]!;
		if (omitted.has(Number(entry.id))) continue;
		if (entry.kind === "pi.reset") settled = true;
		const m = entry.model?.[0];
		if (m === undefined || entry.kind === "pi.compaction") continue;
		if (m.role === "user") {
			// The harness's own prompts open nothing; whatever else a user-role message says, the person or Pim, starts new work.
			if (!isReplyReminder(textOfUser(m)) && !textOfUser(m).startsWith(INTRODUCTION)) settled = true;
		} else if (m.role === "assistant" && ok(m)) worked.push(modelIdentity(m) ?? null);
	}
	if (!settled && edge === "more") return undefined;
	const contributors: ModelIdentity[] = [];
	for (const model of [...worked].reverse()) if (model && !contributors.some((other) => sameModel(other, model))) contributors.push(model);
	return { emitter: modelIdentity(message) ?? null, contributors, complete: !worked.includes(null) && (settled || edge === "start") };
}

/**
 * What the person is told in the chat when the model that was asked is replaced (`provider-failover.ts` in server writes it, `modelNoticesOf` reads it): a stalled model asked once
 * more, or a fallback that took over for the rest of the chat (the host makes it the chat's selected model, and the chat runs on it from then on). It is kept on the assistant message of the request it happened in, which is no entry of its own, so it is never in what a
 * model reads, opens no work, and goes with the message when a retry leaves it out.
 */
export type ModelNotice =
	| { readonly kind: "retry"; readonly model: string }
	| { readonly kind: "fallback"; readonly from: string; readonly to: string; readonly cause: "stalled" | "failed" };

/** The name an assistant message carries its notices under, in the stored message. */
export const MODEL_NOTICES = "modelNotices";

/** The name under which the Runner marks an assistant message it wrote as a plain-text answer, so a chat from before that, whose private notes look the same, is told apart. */
export const DIRECT_REPLY = "directReply";

/** The notices an assistant message carries, read defensively since they come from stored JSON; those that do not have the shape are left out. */
export function modelNoticesOf(message: object): readonly ModelNotice[] {
	const list = (message as Record<string, unknown>)[MODEL_NOTICES];
	if (!Array.isArray(list)) return [];
	return list.flatMap((n: any): ModelNotice[] => {
		if (n?.kind === "retry" && typeof n.model === "string") return [{ kind: "retry", model: n.model }];
		if (n?.kind === "fallback" && typeof n.from === "string" && typeof n.to === "string") return [{ kind: "fallback", from: n.from, to: n.to, cause: n.cause === "stalled" ? "stalled" : "failed" }];
		return [];
	});
}

export type TranscriptMessage = {
	/** The pi entry id. */
	readonly id: string;
	readonly role: "user" | "assistant" | "tool" | "notice";
	/** An assistant message's model, as it was recorded when the request ran; absent when it was not recorded, which is not the chat's current model. */
	readonly model?: ModelIdentity;
	readonly parts: readonly MessagePart[];
	readonly timestamp: number;
	readonly stopReason?: string;
	readonly error?: string;
	/** A notice that is the summary of what the chat said before it was compacted. */
	readonly compaction?: true;
	/** The notices of a model that was replaced while this message was being answered, shown before it. On an assistant message; a request that answered with nothing is a `notice` message that carries only these. */
	readonly notices?: readonly ModelNotice[];
	/** True on an assistant message written when agents answered in plain text: its last text is the person's reply, not private notes. Absent on messages of the old delivery protocol, whose replies are `send_to_user` calls. */
	readonly directReply?: true;
	/** Who is behind the message's reply, when it is one: kept with it by the server (see `replyProvenance`). */
	readonly provenance?: Provenance;
	/** A person's steer that is queued but not yet delivered to the thread: shown as queued until the turn that reads it writes the real user message, which replaces it (never beside it). */
	readonly steerQueued?: true;
};

/** What pi puts before a compaction's summary and after it, in the message that carries it. */
export const SUMMARY_PREFIX = "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
export const SUMMARY_SUFFIX = "\n</summary>";

/** The summary a compaction entry's message holds, without the words pi wraps it in. */
export function compactionSummaryText(text: string): string {
	const trimmed = text.trim();
	if (!trimmed.startsWith(SUMMARY_PREFIX.trim()) || !trimmed.endsWith(SUMMARY_SUFFIX.trim())) return trimmed;
	return trimmed.slice(SUMMARY_PREFIX.trim().length, trimmed.length - SUMMARY_SUFFIX.trim().length).trim();
}

/** The text of the message a compaction entry carries. */
export function compactionText(message: Message | undefined): string {
	if (message?.role !== "user") return "";
	const text = typeof message.content === "string" ? message.content : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
	return compactionSummaryText(text);
}

function projectMessage(message: Message, id: string): TranscriptMessage | undefined {
	switch (message.role) {
		case "user":
			return {
				id,
				role: "user",
				parts: typeof message.content === "string" ? [{ type: "text", text: message.content }] : projectContent(withoutFileChanges(message.content)),
				timestamp: message.timestamp,
			};
		case "assistant":
			// An answer that stopped with nothing in it (a lone newline, an empty thinking block) says nothing, so it is not shown.
			const notices = modelNoticesOf(message);
			// The notices of such a request are still told, as a message of their own.
			if (message.stopReason === "stop" && message.content.every((part) => (part.type === "text" ? part.text.trim() === "" : part.type === "thinking" && part.thinking.trim() === ""))) return notices.length === 0 ? undefined : { id, role: "notice", parts: [], timestamp: message.timestamp, notices };
			return {
				id,
				role: "assistant",
				...(modelIdentity(message) ? { model: modelIdentity(message)! } : {}),
				parts: message.content.map((part): MessagePart => {
					switch (part.type) {
						case "text":
							return { type: "text", text: part.text };
						case "thinking":
							return { type: "thinking", text: part.thinking };
						case "toolCall":
							return { type: "tool-call", id: part.id, name: part.name, arguments: part.arguments as JsonValue };
					}
				}),
				timestamp: message.timestamp,
				stopReason: message.stopReason,
				...(message.errorMessage === undefined ? {} : { error: message.errorMessage }),
				...(notices.length === 0 ? {} : { notices }),
				...((message as unknown as Record<string, unknown>)[DIRECT_REPLY] === true ? { directReply: true as const } : {}),
			};
		case "toolResult": {
			const details = (message as unknown as { details?: unknown }).details;
			return {
				id,
				role: "tool",
				parts: [
					{
						type: "tool-result",
						id: message.toolCallId,
						name: message.toolName,
						content: projectContent(message.content),
						error: message.isError,
						...(details === undefined ? {} : { details: details as JsonValue }),
					},
				],
				timestamp: message.timestamp,
			};
		}
		default:
			// System prompt changes are bookkeeping, not conversation.
			return undefined;
	}
}

/**
 * The entry a fork of a transcript ends at, by a message's entry id: an
 * agent's message with the results of the tools it called, so the fork asks
 * nothing left unanswered, or, `before` a person's message, the entry just
 * before it, so it can be sent again changed. Null when nothing comes before
 * that message, and undefined when `id` names no such message.
 */
export function forkPoint(entries: readonly EntryRecord[], id: string, before: boolean): EntryRecord | null | undefined {
	const index = entries.findIndex((entry) => String(entry.id) === id);
	const message = entries[index]?.model?.[0];
	if (before) return message?.role === "user" ? (entries[index - 1] ?? null) : undefined;
	if (message?.role !== "assistant") return undefined;
	const calls = new Set(message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : [])));
	let end = index;
	while (calls.size > 0) {
		const result = entries[end + 1]?.model?.[0];
		if (result?.role !== "toolResult" || !calls.delete(result.toolCallId)) break;
		end++;
	}
	return entries[end];
}

export function projectEntries(entries: readonly EntryRecord[]): TranscriptMessage[] {
	return entries.flatMap((entry) => {
		if (entry.kind === "pi.reset") {
			return [{ id: String(entry.id), role: "notice" as const, parts: [{ type: "text" as const, text: "Context reset" }], timestamp: 0 }];
		}
		if (entry.kind === "pi.compaction") {
			return [{ id: String(entry.id), role: "notice" as const, parts: [{ type: "text" as const, text: compactionText(entry.model?.[0]) }], timestamp: entry.model?.[0]?.timestamp ?? 0, compaction: true as const }];
		}
		const message = entry.model?.[0];
		// The entry of a retry from a message (`pim.retry`) only leaves entries out; any messages it carries are the context it restores, which are not said again.
		if (entry.kind === "pi.system" || entry.kind === "pim.retry" || message === undefined) return [];
		const projected = projectMessage(message, String(entry.id));
		return projected ? [projected] : [];
	});
}


/** A projected message with the provenance the server worked out for it: its reply's, and each `send_to_user` call of the old protocol by its id. */
export function withProvenance(message: TranscriptMessage, calls: Readonly<Record<string, Provenance>> | undefined, reply?: Provenance): TranscriptMessage {
	if (message.role !== "assistant") return message;
	const called = calls === undefined ? message : { ...message, parts: message.parts.map((part) => (part.type === "tool-call" && calls[part.id] !== undefined ? { ...part, provenance: calls[part.id]! } : part)) };
	return reply === undefined ? called : { ...called, provenance: reply };
}
