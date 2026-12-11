/**
 * Compaction on a model of the person's choosing. pi-durable summarizes the older part of a long chat with the chat's own model, so a long chat on an expensive model pays its
 * full uncached price for the summary. A person can choose another model for it in Settings (`model_compaction`); `beforeCompact` then writes the summary on that one and
 * hands it to pi-durable, which places it exactly as it places its own. The cut (what is summarized and what is kept) is still pi-durable's: this runs after it.
 *
 * The prompt, the way the conversation is written out for the summarizer and the request's options are pi-durable's own (`harness/compaction.js`, which does not export them), so
 * a summary reads the same whichever model wrote it. With no model chosen, one that is not in the person's catalog, or a call that fails or answers no summary, the hook
 * declines to decide and pi-durable summarizes on the chat's model as it always has. The call goes through the owner's metered models, so its tokens and price are in the
 * usage ledger under the model that answered.
 */
import { CompactionTask, DEFAULT_COMPACTION_POLICY, hook } from "@earendil-works/pi-durable";

type ModelRef = { provider: string; id: string };
type Block = { type: string; text?: string; name?: string; arguments?: Record<string, unknown> };
type Turn = { role: string; content: string | Block[]; toolCallId?: string };

/** Longest tool result text a serialized summary source keeps. */
const TOOL_RESULT_MAX_CHARS = 2000;

const SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const textOf = (content: string | Block[]): string => (typeof content === "string" ? content : content.flatMap((b) => (b.type === "text" && b.text !== undefined ? [b.text] : [])).join("\n"));
const truncate = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}\n\n[... ${text.length - max} more characters truncated]`);

/** The messages as plain text, so the summarizer reads a transcript instead of continuing it; thinking and system messages are left out. */
export function serializeConversation(messages: readonly Turn[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			const text = textOf(message.content);
			if (text.length > 0) parts.push(`[User]: ${text}`);
		} else if (message.role === "assistant") {
			const blocks = message.content as Block[];
			const text = blocks.flatMap((b) => (b.type === "text" ? [b.text ?? ""] : []));
			const calls = blocks.flatMap((b) => (b.type === "toolCall" ? [`${b.name}(${Object.entries(b.arguments ?? {}).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(", ")})`] : []));
			if (text.length > 0) parts.push(`[Assistant]: ${text.join("\n")}`);
			if (calls.length > 0) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
		} else if (message.role === "toolResult") {
			const text = textOf(message.content);
			if (text.length > 0) parts.push(`[Tool result]: ${truncate(text, TOOL_RESULT_MAX_CHARS)}`);
		}
	}
	return parts.join("\n\n");
}

/** The summary of a clean `stop` with text and no tool call; anything else is not a summary. */
function summaryText(message: { stopReason?: string; content: Block[] }): string | undefined {
	if (message.stopReason !== "stop" || message.content.some((b) => b.type === "toolCall")) return undefined;
	const text = message.content.flatMap((b) => (b.type === "text" ? [b.text ?? ""] : [])).join("\n").trim();
	return text.length === 0 ? undefined : text;
}

type Models = { getModel(provider: string, id: string): any; completeSimple(model: any, context: any, options: any): Promise<any> };

/**
 * The hook that writes a chat's compaction summary on `chosen`'s model, which says which model that is for an owner (null when none is chosen). It memoizes the summary in the
 * task, so a compaction restarted after the summary was written places it without asking the model again.
 */
export const compactionModelHook = (chosen: () => Promise<ModelRef | null>, now: () => number = Date.now) =>
	hook(CompactionTask, {
		async beforeCompact(compaction, api, context) {
			const ref = await chosen().catch(() => null);
			const model = ref ? api.models.getModel(ref.provider, ref.id) : undefined;
			if (!ref || !model) return undefined;
			const kept = await api.memo<string>("summary", context);
			if (kept !== undefined) return { kind: "summary", summary: kept };
			const at = now();
			const messages = [
				{ role: "system", content: SYSTEM_PROMPT, timestamp: at },
				{ role: "user", content: [{ type: "text", text: `<conversation>\n${serializeConversation(compaction.messages as never)}\n</conversation>\n\n${PROMPT}${compaction.instructions === undefined ? "" : `\n\nAdditional focus: ${compaction.instructions}`}` }], timestamp: at },
			];
			try {
				const message = await (api.models as unknown as Models).completeSimple(model, { messages }, {
					// Named for the ledger (`meter` in agent-host.ts reads it): this call is compaction, and no other meter records it again.
					task: "compaction",
					cacheRetention: "none",
					maxTokens: Math.min(Math.floor(0.8 * DEFAULT_COMPACTION_POLICY.reserveTokens), model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY),
					signal: context.abortSignal,
					telemetry: context.telemetry,
					...(model.reasoning ? { reasoning: "low" } : {}),
				});
				context.abortSignal?.throwIfAborted();
				const summary = summaryText(message);
				return summary === undefined ? undefined : { kind: "summary", summary: await api.memo("summary", summary, context) };
			} catch (error) {
				// A cancelled compaction stays cancelled; any other failure is pi-durable's to handle on the chat's own model.
				if (context.abortSignal?.aborted) throw error;
				return undefined;
			}
		},
	});
