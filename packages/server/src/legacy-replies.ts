/**
 * Chats stored before agents answered in plain text are full of `send_to_user` calls and their results, and of the harness's `[Delivery required]` reminders. A model that reads them would
 * learn to call a tool that no longer exists, so when a request is built (as `withoutEmptyAssistants` does: nothing stored is changed) each old send becomes what it was, the agent's
 * words: a call that went to the chat becomes the text of its message, a call that went to the person's inbox becomes the `email_me` call it would be now, and a send that failed, the
 * result of every send and the reminders go. Every other tool call keeps its result, and the messages that were apart because of a send are made one, so roles still alternate for every provider.
 */
import { MAX_WIDGETS } from "@pim/shared/widgets";

const SEND = "send_to_user";
const LEGACY_REMINDER = "[Delivery required]";

const textOf = (content: string | { type: string; text?: string }[]): string => (typeof content === "string" ? content : content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join("\n"));

/** What an old send said: its message, with the widgets it asked for as the ```widget block they are written as now. */
function sentText(args: { message?: unknown; widgets?: unknown }): string {
	const message = typeof args.message === "string" ? args.message : "";
	const widgets = Array.isArray(args.widgets) ? args.widgets.filter((name): name is string => typeof name === "string").slice(0, MAX_WIDGETS) : [];
	return widgets.length === 0 ? message : `${message}\n\n\`\`\`widget\n${widgets.join("\n")}\n\`\`\``;
}

/**
 * An assistant message without its thinking. Anthropic signs thinking and refuses a request in which a message that carries it was changed ("thinking or redacted_thinking blocks in
 * the latest assistant message cannot be modified"), while every provider accepts a history that leaves thinking out. So a message this file rewrites or joins goes without its thinking.
 */
const withoutThinking = (message: any): any => ({ ...message, content: message.content.filter((block: any) => block.type !== "thinking" && block.type !== "redacted_thinking") });

/** One assistant message made of two that followed each other, with no thinking; what the later one carries (its stop and usage) wins. */
function merged(first: any, second: any): any {
	return withoutThinking({ ...second, content: [...first.content, ...second.content] });
}

export function withoutSendToUser<C extends { messages: any[] }>(context: C): C {
	const old = context.messages.some((m) => (m.role === "assistant" && Array.isArray(m.content) && m.content.some((block: any) => block.type === "toolCall" && block.name === SEND)) || (m.role === "user" && textOf(m.content).startsWith(LEGACY_REMINDER)));
	if (!old) return context;
	const failed = new Set<string>(context.messages.flatMap((m) => (m.role === "toolResult" && m.toolName === SEND && m.isError ? [m.toolCallId] : [])));
	/** The sends that went to the inbox: they stay calls, as `email_me`'s, with their results. */
	const emailed = new Set<string>(context.messages.flatMap((m) => (m.role === "assistant" && Array.isArray(m.content) ? m.content.filter((block: any) => block.type === "toolCall" && block.name === SEND && block.arguments?.channel === "email" && !failed.has(block.id)).map((block: any) => block.id) : [])));
	const out: any[] = [];
	for (const message of context.messages) {
		if (message.role === "user" && textOf(message.content).startsWith(LEGACY_REMINDER)) continue;
		if (message.role === "toolResult" && message.toolName === SEND) {
			if (emailed.has(message.toolCallId)) out.push({ ...message, toolName: "email_me" });
			continue;
		}
		if (message.role !== "assistant" || !Array.isArray(message.content) || !message.content.some((block: any) => block.type === "toolCall" && block.name === SEND)) {
			out.push(message);
			continue;
		}
		const said = message.content.some((block: any) => block.type === "toolCall" && block.name === SEND && !failed.has(block.id) && !emailed.has(block.id));
		const content = message.content.flatMap((block: any) => {
			if (block.type === "text" && said) return []; // Private notes beside a send were not for the person, and the send now says what they read.
			if (block.type !== "toolCall" || block.name !== SEND) return [block];
			if (failed.has(block.id)) return [];
			if (emailed.has(block.id)) return [{ ...block, name: "email_me", arguments: { message: sentText(block.arguments ?? {}), ...(typeof block.arguments?.title === "string" ? { title: block.arguments.title } : {}) } }];
			const text = sentText(block.arguments ?? {});
			return text.trim() === "" ? [] : [{ type: "text", text }];
		});
		out.push(withoutThinking({ ...message, content, ...(content.some((block: any) => block.type === "toolCall") ? {} : { stopReason: message.stopReason === "toolUse" ? "stop" : message.stopReason }) }));
	}
	// An assistant message left next to another (a send's result and a reminder went between them) is one message with it.
	const joined: any[] = [];
	for (const message of out) {
		const before = joined[joined.length - 1];
		if (message.role === "assistant" && Array.isArray(message.content) && before?.role === "assistant" && Array.isArray(before.content) && message.stopReason !== "error" && before.stopReason !== "error" && message.stopReason !== "aborted" && before.stopReason !== "aborted") joined[joined.length - 1] = merged(before, message);
		else joined.push(message);
	}
	return { ...context, messages: joined };
}
