/**
 * Compaction on a model of the person's choosing. pi-durable summarizes the older part of a long chat with the chat's own model, so a long chat on an expensive model pays its
 * full uncached price for the summary. A person can choose another model for it in Settings (`model_compaction`); `beforeCompact` then writes the summary on that one and
 * hands it to pi-durable, which places it exactly as it places its own. The cut (what is summarized and what is kept) is still pi-durable's: this runs after it.
 *
 * The prompt, the way the conversation is written out for the summarizer and the request's options are pi-durable's own (`harness/compaction.js`, which does not export them), so
 * a summary reads the same whichever model wrote it. With no model chosen, one that is not in the person's catalog, or a call that fails or answers no summary, the hook
 * declines to decide and pi-durable summarizes on the chat's model as it always has. The call goes through the owner's metered models, so its tokens and price are in the
 * usage ledger under the model that answered.
 *
 * Before either, a duplicate or premature threshold compaction is declined outright (`isPrematureThresholdCompaction`):
 * pi-durable can start a second background compaction in the window between a finished one's summary being queued and
 * that summary being placed, and both a queued summary and an already-small active context (measured afresh, on the
 * active model's window) say it has nothing to do. The guard runs whatever compaction model is chosen, and never
 * declines a manual or overflow compaction.
 */
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { AgentDoc, CompactionTask, DEFAULT_COMPACTION_POLICY, hook, InboxDoc } from "@earendil-works/pi-durable";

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
 * Whether a threshold compaction is a duplicate or premature and should be declined without summarizing. pi-durable
 * clears a finished background compaction from the live document the moment its summary is queued as a write, but
 * places that write only at the next boundary: a generation prepared in between still measures the old, over-threshold
 * context, cannot see that a compaction is listed, and starts a second one, which then re-compacts the already-small
 * context the first summary left behind. So a threshold compaction is declined when a compaction summary is already
 * queued to be placed, or when the active context (measured afresh, so a summary that has since landed counts) is
 * already at or below the active model's background threshold (`contextWindow - reserveTokens - backgroundTokens`),
 * the line generation itself starts background compactions above. Manual and overflow compactions are never declined:
 * the person asked for the one, and the provider refused the other.
 */
export function isPrematureThresholdCompaction(input: { reason: string; pendingCompactionWrite: boolean; contextTokens?: number | undefined; contextWindow?: number | undefined; reserveTokens?: number | undefined; backgroundTokens?: number | undefined }): boolean {
	if (input.reason !== "threshold") return false;
	if (input.pendingCompactionWrite) return true;
	const { contextTokens, contextWindow } = input;
	if (contextTokens === undefined || contextWindow === undefined || !(contextWindow > 0)) return false;
	const reserve = input.reserveTokens ?? DEFAULT_COMPACTION_POLICY.reserveTokens;
	const background = input.backgroundTokens ?? DEFAULT_COMPACTION_POLICY.backgroundTokens;
	return contextTokens <= contextWindow - reserve - background;
}

/** Whether a compaction summary is queued in the conversation's inbox, placed at its next boundary but not yet in its entries. */
async function pendingCompactionWrite(api: any, context: any): Promise<boolean> {
	if (typeof api?.snapshot !== "function") return false;
	const inbox = await api.snapshot(InboxDoc, api.conversationId, context).catch(() => undefined);
	return (inbox?.items ?? []).some((item: any) => item?.mode === "write" && item?.entry?.kind === "pi.compaction");
}

/** Messages pi-durable leaves out of the context a model is sent: an answer that failed or was cut off (as in `./runtime-source.ts`). */
const countsTowardContext = (message: any) => !(message?.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "deferred"));

/**
 * The active context's size as pi-durable measures it (`estimateContext`): what the newest answer after the head
 * marker reported as its request's size, plus estimates of what followed; without one, estimates of every active
 * message. Read afresh from the conversation's entries, so a compaction that landed after this compaction was started
 * is already counted. Undefined when the entries cannot be read.
 *
 * The active entries follow pi-durable's context view: a compaction entry sits at the tail with `head` naming the
 * first kept entry (an entry id before it, whose kept entries sit earlier in the entry list), so the active context
 * is the compaction entry first, then every entry from `firstKept` onward (the kept entries and any newer ones). A
 * reset entry's `head` is `"self"` and everything before it is gone, so the active context is the reset entry onward.
 */
export async function activeContext(api: any, context: any): Promise<{ tokens: number } | undefined> {
	if (typeof api?.entries !== "function") return undefined;
	const entries: any[] = [];
	let cursor: any;
	for (let page = 0; page < 50; page++) {
		const result = await api.entries({ order: "ascending" }, 500, cursor, context).catch(() => undefined);
		if (!result) return undefined;
		entries.push(...result.items);
		if (!result.next) break;
		cursor = result.next;
	}
	let head = -1;
	entries.forEach((entry, index) => {
		if (entry?.head !== undefined) head = index;
	});
	const headValue = head >= 0 ? entries[head]!.head : undefined;
	const active = head < 0 || typeof headValue !== "number" ? (head >= 0 ? entries.slice(head) : entries) : [entries[head]!, ...entries.filter((entry, index) => index !== head && Number(entry?.id) >= headValue)];
	const messages = active.flatMap((entry) => (entry?.model ?? []).filter(countsTowardContext));
	let measured: any;
	for (let index = entries.length - 1; index > head; index--) {
		const found = (entries[index]?.model ?? []).filter(countsTowardContext).findLast((m: any) => m?.role === "assistant" && calculateContextTokens(m.usage) > 0);
		if (found) {
			measured = found;
			break;
		}
	}
	if (measured === undefined) return { tokens: messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0) };
	const after = messages.lastIndexOf(measured);
	return { tokens: calculateContextTokens(measured.usage) + messages.slice(after + 1).reduce((sum, m) => sum + estimateMessageTokens(m), 0) };
}

/** The context window of the model the conversation's agent names (its fallback-promoted model included), else of the newest answer's model, else undefined. */
async function activeContextWindow(api: any, context: any, compaction: any): Promise<number | undefined> {
	try {
		const agent = typeof api?.snapshot === "function" ? await api.snapshot(AgentDoc, api.conversationId, context).catch(() => undefined) : undefined;
		const ref = agent?.model;
		const model = ref ? api.models?.getModel?.(ref.provider, ref.modelId) : undefined;
		if (typeof model?.contextWindow === "number" && model.contextWindow > 0) return model.contextWindow;
	} catch {
		// Fall through to the newest answer's model.
	}
	const messages = (compaction?.messages ?? []) as any[];
	for (let index = messages.length - 1; index >= 0; index--) {
		const m = messages[index]!;
		if (m?.role === "assistant" && typeof m.provider === "string" && typeof m.model === "string") {
			const model = api.models?.getModel?.(m.provider, m.model);
			if (typeof model?.contextWindow === "number" && model.contextWindow > 0) return model.contextWindow;
			break;
		}
	}
	return undefined;
}

/**
 * The hook that writes a chat's compaction summary on `chosen`'s model, which says which model that is for an owner (null when none is chosen). It memoizes the summary in the
 * task, so a compaction restarted after the summary was written places it without asking the model again.
 */
export const compactionModelHook = (chosen: () => Promise<ModelRef | null>, now: () => number = Date.now) =>
	hook(CompactionTask, {
		async beforeCompact(compaction, api, context) {
			// A duplicate or premature threshold compaction is declined before any model is chosen or called, so it
			// costs nothing and places no second summary; with no custom compaction model configured this guard is
			// the only thing standing between the race above and a wasted re-compaction.
			if ((compaction as { reason?: string }).reason === "threshold") {
				try {
					const [pending, active, window] = await Promise.all([pendingCompactionWrite(api, context), activeContext(api, context), activeContextWindow(api, context, compaction)]);
					if (isPrematureThresholdCompaction({ reason: "threshold", pendingCompactionWrite: pending, contextTokens: active?.tokens, contextWindow: window })) return { kind: "decline" };
				} catch {
					// A guard that could not read the conversation must not stop a compaction from running.
				}
			}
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
