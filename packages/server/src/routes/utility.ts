/**
 * The utility model: the one small model a person chooses in Settings → Model for side jobs around a chat, which are naming a chat, summarizing
 * it, improving a prompt before it is sent, and suggesting what to say next. With none chosen every job is off, as in v1.
 *
 * The Gate asks it over plain HTTP, without a conversation: one system prompt, one user message, one answer. It reaches the deployment's AI
 * gateway, a person's own OpenAI-compatible provider, and the Anthropic, OpenAI and Google services whose key they added. A model run on a
 * ChatGPT plan is reached with the person's plan token on OpenAI's own API, as the Runner does.
 */
import { randomUUID } from "node:crypto";
import { createModels, type Message } from "@earendil-works/pi-ai";
import type { App } from "@pim/app/app";
import { PimError } from "@pim/app/errors";
import type { Principal } from "@pim/contracts/identity";
import { transcriptPage } from "@pim/live/projections/snapshots";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { HANDOFF, INTRODUCTION, isReplyReminder, replyOfProjected, sentOfCall, type TranscriptMessage } from "@pim/shared/transcript";
import { priceOf } from "../model-prices.ts";

type Env = Record<string, string | undefined>;
type ModelRef = { provider: string; id: string };

/**
 * The background and utility jobs a person can turn off in Settings → Model, each with its honest fallback when it is off: chat names keep the first words
 * of what was said, progress lines keep the tools' names, suggestions stay empty, and a prompt is not improved. Memory summarization and memory-tree
 * compression are not cosmetic: turning them off makes no model calls and keeps what is already remembered, it does not forget anything. Turning the
 * dedicated compaction model off is different again: compaction still runs, on the chat's own model, exactly as when none is chosen. Every job is on
 * unless the person turned it off, so existing owners keep the behavior they had.
 */
export const BACKGROUND_TASKS = ["nameChat", "progressLabel", "improvePrompt", "summarizeChat", "suggestPrompts", "memoryNap", "memoryTree", "compactionModel"] as const;
export type BackgroundTaskId = (typeof BACKGROUND_TASKS)[number];
export type BackgroundTasks = Record<BackgroundTaskId, boolean>;
export const DEFAULT_BACKGROUND_TASKS: BackgroundTasks = { nameChat: true, progressLabel: true, improvePrompt: true, summarizeChat: true, suggestPrompts: true, memoryNap: true, memoryTree: true, compactionModel: true };

/** The person's background-task choices over the defaults, from whatever is stored; anything not a choice of theirs stays on. */
export function parseBackgroundTasks(value: unknown): BackgroundTasks {
	const stored = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
	return Object.fromEntries(BACKGROUND_TASKS.map((id) => [id, typeof stored[id] === "boolean" ? stored[id] : DEFAULT_BACKGROUND_TASKS[id]])) as BackgroundTasks;
}

/** Whether one background job is on, in the stored choices (`background_tasks` in Settings). */
export function backgroundTaskEnabled(value: unknown, id: BackgroundTaskId): boolean {
	return parseBackgroundTasks(value)[id];
}

/** The person's background-task choices, as stored in `owner_settings` under `background_tasks`. */
export async function backgroundTasksOf(app: App, ownerId: string): Promise<BackgroundTasks> {
	const value = await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT value FROM pim_app.owner_settings WHERE key = 'background_tasks'")).rows[0]?.value);
	return parseBackgroundTasks(value);
}

export type UtilityTask = { id: BackgroundTaskId; instructions: string; maxTokens: number; clean?: (answer: string) => string };

/** An answer's first line without what small models add all the same: a label, quotes, a full stop. */
function line(answer: string, label: RegExp): string {
	return answer.trim().split(/\r?\n/)[0]!.trim().replace(label, "").replace(/^["'“‘*]+|["'”’*.。]+$/g, "").trim();
}

export const NAME_CHAT: UtilityTask = {
	id: "nameChat",
	instructions:
		"You name chats. Reply with only a title of 2 to 5 words for the conversation you are given, in its language. When it has moved on from where it began, name what its latest messages are about. No quotes, no ending punctuation, nothing else.",
	maxTokens: 32,
	clean: (answer) => line(answer, /^title\s*:\s*/i).slice(0, 100),
};

/** What an agent is doing now, in a few words, for the person waiting on it (see ../progress.ts). */
export const DESCRIBE_WORK: UtilityTask = {
	id: "progressLabel",
	instructions: [
		"You tell a person what their AI assistant is doing right now, while they wait for its answer.",
		"You are given their request, what the assistant found so far, its notes and the tools it is calling now.",
		'Reply with only one line of 3 to 8 words, in the language of the request, starting with a verb in the present progressive, such as "Comparing flight prices for May".',
		"Say what it is doing for them, not how: no tool names, code or quotes, no ending punctuation, and not the same as the previous line.",
	].join(" "),
	maxTokens: 32,
	clean: (answer) => line(answer, /^line\s*:\s*/i).slice(0, 120),
};

export const IMPROVE_PROMPT: UtilityTask = {
	id: "improvePrompt",
	instructions: [
		"You improve messages a person is about to send to their AI assistant.",
		"Rewrite the message so the assistant can act on it: make the goal clear, add the useful details and constraints it implies, and say what a good answer looks like.",
		"Keep the person's voice, language and intent. Don't invent facts about them, don't answer the message, and keep it short enough to type.",
		"Reply with only the rewritten message.",
	].join(" "),
	maxTokens: 1024,
};

export const SUMMARIZE_CHAT: UtilityTask = {
	id: "summarizeChat",
	instructions: [
		"You summarize conversations between a person and their AI assistant, in the conversation's language.",
		"Reply in Markdown: first a few bullets on what was discussed and decided,",
		"then a heading Next steps (in the conversation's language) with bullets on what is still open and who does what, or a line saying there are none.",
		"Use only what the conversation says, and reply with nothing else.",
	].join(" "),
	maxTokens: 800,
};

export const SUGGEST_PROMPTS: UtilityTask = {
	id: "suggestPrompts",
	instructions: [
		"You suggest what a person might say next to their AI assistant, from what they talked about in the conversation you are given.",
		"Write 2 messages the person could send, each a direct command in their own voice, of 2 to 6 words, such as 'Plan my week' or 'Summarize the Acme thread'. Skip filler like 'Help me', 'Can you', 'Could you' or 'Please'.",
		"Use only what you are given: don't invent facts, and don't suggest what the conversation already finished.",
		"Write in the language of the conversation, or else the language you are given.",
		'Reply with only a JSON object with the messages in a list, such as {"messages": ["Plan my week", "Summarize the thread"]}.',
	].join(" "),
	maxTokens: 300,
};

/** What the person said and what their agent replied, one turn after another; events Pim delivers, tool calls and progress notes are left out. A long one keeps its latest `limit` characters. */
export function conversationText(messages: readonly TranscriptMessage[], limit: number): string {
	const turns: string[] = [];
	for (const message of messages) {
		const body = message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n").trim();
		if (message.role === "user") {
			if (body === "" || isReplyReminder(body) || body.startsWith(INTRODUCTION)) continue;
			const handoff = HANDOFF.exec(body);
			turns.push(handoff ? `${handoff[1]}: ${body.slice(handoff[0].length).trim()}` : `${body.startsWith("[") ? "Event" : "Person"}: ${body}`);
		} else if (message.compaction) {
			if (body !== "") turns.push(`Earlier in this chat: ${body}`);
		} else if (message.role === "assistant") {
			const reply = replyOfProjected(message);
			if (reply !== undefined) turns.push(`Assistant: ${reply}`);
			// A chat from before agents answered in plain text holds what they sent.
			else for (const part of message.parts) {
				if (part.type !== "tool-call" || part.name !== "send_to_user") continue;
				const sent = sentOfCall(part.arguments);
				if (sent !== undefined) turns.push(`Assistant: ${sent.trim()}`);
			}
		}
	}
	const joined = turns.join("\n\n");
	return joined.length > limit ? `…${joined.slice(joined.length - limit)}` : joined;
}

type Endpoint =
	| { api: "chat"; provider: string; url: string; key: string | null; model: string }
	| { api: "plan"; provider: string; resource: string; token: string; model: string }
	| { api: "anthropic"; provider: string; key: string | null; model: string; url?: string; reasoning?: boolean }
	| { api: "google"; provider: string; key: string; model: string };

/** What one utility call used, from the provider's own response usage: never guessed from the input. `cacheWrite1h` is the subset of `cacheWrite` written with 1-hour retention. */
export type UtilityUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number };
const ZERO_USAGE: UtilityUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
const countOf = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

/** A cache-write total split into its 5-minute and 1-hour parts; the parts always add back to the total the provider reported. */
export function cacheWriteSplit(usage: { cacheWrite: number; cacheWrite1h?: number | undefined }): { cacheWrite5m: number; cacheWrite1h: number } {
	const oneHour = Math.min(Math.max(Math.round(usage.cacheWrite1h ?? 0), 0), Math.max(Math.round(usage.cacheWrite), 0));
	return { cacheWrite5m: Math.max(Math.round(usage.cacheWrite) - oneHour, 0), cacheWrite1h: oneHour };
}

/**
 * The usage in a utility response body, by the shape that answered it. Anthropic reports its cache creation split by retention; an OpenAI-compatible
 * endpoint reports cached prompt tokens and, when it writes a cache, its creation count; Google reports prompt, cached and candidate counts. A shape
 * that reports nothing is all zeros, and the call is recorded without tokens rather than with invented ones.
 */
export function utilityUsageOf(api: Endpoint["api"], body: any): UtilityUsage {
	if (body === null || typeof body !== "object") return { ...ZERO_USAGE };
	if (api === "anthropic") {
		const u = body.usage ?? {};
		const creation = u.cache_creation ?? {};
		return { input: countOf(u.input_tokens), output: countOf(u.output_tokens), cacheRead: countOf(u.cache_read_input_tokens), cacheWrite: countOf(u.cache_creation_input_tokens), cacheWrite1h: countOf(creation.ephemeral_1h_input_tokens) };
	}
	if (api === "google") {
		const u = body.usageMetadata ?? {};
		const read = countOf(u.cachedContentTokenCount);
		return { input: Math.max(countOf(u.promptTokenCount) - read, 0), output: countOf(u.candidatesTokenCount) + countOf(u.thoughtsTokenCount), cacheRead: read, cacheWrite: 0, cacheWrite1h: 0 };
	}
	if (api === "chat") {
		const u = body.usage ?? {};
		// One count, whichever name the endpoint gives it: pi-ai's own precedence for the same response shapes (OpenAI's `prompt_tokens_details.cached_tokens`, DeepSeek's `prompt_cache_hit_tokens`, Kimi's top-level `cached_tokens`, then an Anthropic-shaped gateway's `cache_read_input_tokens`), summed aliases would count one read twice when a gateway emits two names for it. The same for writes: the detail count, then Anthropic's creation count, then the write alias. Uncached input excludes both, as pi-ai computes it.
		const firstOf = (...values: unknown[]): number => {
			for (const v of values) if (typeof v === "number" && Number.isFinite(v)) return countOf(v);
			return 0;
		};
		const read = firstOf(u.prompt_tokens_details?.cached_tokens, u.prompt_cache_hit_tokens, u.cached_tokens, u.cache_read_input_tokens);
		const write = firstOf(u.prompt_tokens_details?.cache_write_tokens, u.cache_creation_input_tokens, u.cache_write_input_tokens);
		const oneHour = countOf(u.cache_creation?.ephemeral_1h_input_tokens);
		return { input: Math.max(countOf(u.prompt_tokens) - read - write, 0), output: countOf(u.completion_tokens), cacheRead: read, cacheWrite: write, cacheWrite1h: oneHour };
	}
	return { ...ZERO_USAGE };
}

/** What a utility call costs in micro-dollars at the deployment's price table for its model, or 0 when no price is known (the ledger then counts it unpriced). A ChatGPT plan call is a subscription, never an invoice, so it stays 0. */
export function utilityCostMicroUsd(api: Endpoint["api"], model: string, usage: UtilityUsage): number {
	if (api === "plan") return 0;
	const price = priceOf(model);
	if (!price) return 0;
	const { cacheWrite5m, cacheWrite1h } = cacheWriteSplit(usage);
	const dollars = (usage.input * price.input + usage.output * price.output + usage.cacheRead * price.cacheRead + cacheWrite5m * price.cacheWrite + cacheWrite1h * price.input * 2) / 1_000_000;
	return Math.round(dollars * 1_000_000);
}

/**
 * The request one utility job sends, by endpoint shape. The output cap is the task's own: naming a chat asks for 32 tokens, and sending 1024 for it let a
 * reasoning model spend a title's budget thinking. Reasoning is turned off or minimal only where the shape is known to take it: Anthropic's Messages API
 * takes `thinking: {type: "disabled"}` when the endpoint's `reasoning` flag says it accepts the parameter (for an `anthropic-messages` provider, the flag
 * recorded on the model, as `agent-host.ts` reads it), and for a Claude model id when no flag is recorded. With an explicit false, or on a non-Claude model
 * with no flag, no `thinking` is sent, since a gateway fronting another maker's model may refuse it. The plan's pi-ai path asks for minimal. An
 * OpenAI-compatible or Google endpoint is sent no reasoning field it might refuse.
 */
export function buildUtilityRequest(endpoint: Exclude<Endpoint, { api: "plan" }>, task: UtilityTask, input: string): { url: string; headers: Record<string, string>; body: unknown } {
	if (endpoint.api === "chat")
		return { url: endpoint.url, headers: endpoint.key ? { authorization: `Bearer ${endpoint.key}` } : {}, body: { model: endpoint.model, stream: false, max_completion_tokens: task.maxTokens, messages: [{ role: "system", content: task.instructions }, { role: "user", content: input }] } };
	if (endpoint.api === "anthropic")
		return {
			url: endpoint.url ?? "https://api.anthropic.com/v1/messages",
			headers: { "x-api-key": endpoint.key ?? "none", "anthropic-version": "2023-06-01", ...(endpoint.url && endpoint.key ? { authorization: `Bearer ${endpoint.key}` } : {}) },
			body: { model: endpoint.model, max_tokens: task.maxTokens, system: task.instructions, messages: [{ role: "user", content: input }], ...((endpoint.reasoning ?? /^(anthropic\/)?claude/i.test(endpoint.model)) ? { thinking: { type: "disabled" } } : {}) },
		};
	return {
		url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(endpoint.model)}:generateContent`,
		headers: { "x-goog-api-key": endpoint.key },
		body: { systemInstruction: { parts: [{ text: task.instructions }] }, contents: [{ role: "user", parts: [{ text: input }] }], generationConfig: { maxOutputTokens: task.maxTokens } },
	};
}

const warned = new Set<string>();
/** Says once per owner and model that the chosen utility model cannot be reached, so the jobs that stay off are not silent. */
function unreachable(p: Principal, chosen: ModelRef): null {
	const key = `${p.ownerId}/${chosen.provider}/${chosen.id}`;
	if (!warned.has(key)) {
		warned.add(key);
		console.warn(`the utility model ${chosen.provider}/${chosen.id} cannot be reached from the Gate (no gateway, address or key for it), so chats are not named`);
	}
	return null;
}

/** Where the person's chosen utility model is reached, or null when none is chosen or it cannot be reached from here. */
async function endpointOf(app: App, env: Env, p: Principal): Promise<Endpoint | null> {
	const chosen = (await app.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT value FROM pim_app.owner_settings WHERE key = 'model_utility'")).rows[0]?.value)) as ModelRef | undefined;
	if (!chosen?.provider || !chosen.id) return null;
	const strip = (u: string) => u.replace(/\/+$/, "");
	if (chosen.provider === "gateway") return env.PIM_AI_GATEWAY_URL ? { api: "chat", provider: "gateway", url: `${strip(env.PIM_AI_GATEWAY_URL)}/chat/completions`, key: env.PIM_AI_GATEWAY_KEY ?? null, model: chosen.id } : unreachable(p, chosen);
	// A person signed in with ChatGPT runs `openai` on their plan, here as for the Runner.
	if (chosen.provider === "openai") {
		const plan = await app.chatgpt.access(p.ownerId);
		if (plan) return { api: "plan", provider: "openai", resource: strip(plan.resource), token: plan.token, model: chosen.id };
	}
	const rows = await app.providers.list(p);
	const own = rows.find((r) => r.id === chosen.provider);
	if (own) {
		const url = (own.config.baseUrl ?? own.config.url) as unknown;
		if (typeof url !== "string") return unreachable(p, chosen);
		const key = await app.providers.reveal(p.ownerId, own.id);
		// An endpoint that speaks Anthropic's Messages API, such as a gateway in front of Claude, has no /chat/completions; its URL may already end in /v1.
		// The model's recorded `reasoning` flag rides along, so a non-Claude reasoning model is sent `thinking: {type: "disabled"}` as `agent-host.ts` reads it.
		if (own.config.api === "anthropic-messages") {
			const configured = Array.isArray(own.config.models) ? own.config.models.find((m: any) => m?.id === chosen.id) : undefined;
			return { api: "anthropic", provider: own.id, url: /\/v1$/.test(strip(url)) ? `${strip(url)}/messages` : `${strip(url)}/v1/messages`, key, model: chosen.id, ...(typeof configured?.reasoning === "boolean" ? { reasoning: configured.reasoning as boolean } : {}) };
		}
		return { api: "chat", provider: own.id, url: `${strip(url)}/chat/completions`, key, model: chosen.id };
	}
	const service = rows.find((r) => ((r.config.builtin as string | undefined) ?? r.kind) === chosen.provider && r.hasKey);
	const key = service ? await app.providers.reveal(p.ownerId, service.id) : null;
	if (!key) return unreachable(p, chosen);
	if (chosen.provider === "anthropic") return { api: "anthropic", provider: "anthropic", key, model: chosen.id };
	if (chosen.provider === "google") return { api: "google", provider: "google", key, model: chosen.id };
	if (chosen.provider === "openai") return { api: "chat", provider: "openai", url: "https://api.openai.com/v1/chat/completions", key, model: chosen.id };
	return unreachable(p, chosen);
}

/**
 * A side job on the person's ChatGPT plan, run by pi-ai's own OpenAI provider with the plan token as its key, as the Runner runs the plan's models: the same base URL,
 * a streamed Responses request and the fields the plan accepts (it rejects `max_output_tokens`), which pi-ai chooses. `resource` is where OpenAI's API is, unless a proxy stands in.
 */
export async function planAnswer(endpoint: { resource: string; token: string; model: string }, task: UtilityTask, input: string, fetcher?: typeof fetch): Promise<string> {
	return (await planResult(endpoint, task, input, fetcher)).text;
}

/** A plan call's answer with what pi-ai reports it used. Reasoning is minimal where the model takes it; no output cap is sent, because the plan rejects `max_output_tokens` and pi-ai chooses the fields it accepts. */
async function planResult(endpoint: { resource: string; token: string; model: string }, task: UtilityTask, input: string, fetcher?: typeof fetch): Promise<{ text: string; usage: UtilityUsage }> {
	const base = openaiProvider();
	const moved = (list: readonly any[]) => list.map((m) => ({ ...m, baseUrl: endpoint.resource }));
	const provider = endpoint.resource === "https://api.openai.com/v1" ? base : { ...base, getModels: () => moved(base.getModels()), ...(base.getAllModels ? { getAllModels: () => moved(base.getAllModels!()) } : {}) };
	const credentials = { read: async () => ({ type: "api_key", key: endpoint.token }), list: async () => [{ providerId: "openai", type: "api_key" }], modify: async (_id: string, fn: (c: unknown) => Promise<unknown>) => fn(undefined), delete: async () => {} };
	const models = createModels({ credentials: credentials as never });
	models.setProvider(provider as never);
	const model = models.getModel("openai", endpoint.model);
	if (!model) throw new Error(`OpenAI has no model ${endpoint.model} for the utility model`);
	const user: Message = { role: "user", content: input, timestamp: Date.now() };
	const answer = await models.completeSimple(model as never, { systemPrompt: task.instructions, messages: [user] } as never, { signal: AbortSignal.timeout(30_000), reasoning: "minimal", ...(fetcher ? { fetch: fetcher } : {}) } as never);
	if (answer.stopReason === "error") throw new Error(`The utility model failed: ${String(answer.errorMessage ?? "").slice(0, 300)}`);
	const u = (answer as any).usage ?? {};
	return { text: answer.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""), usage: { input: countOf(u.input), output: countOf(u.output), cacheRead: countOf(u.cacheRead), cacheWrite: countOf(u.cacheWrite), cacheWrite1h: countOf(u.cacheWrite1h) } };
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * Runs a side job on the person's utility model and returns its answer, cleaned as the task says, metering the call into the owner's ledger as background
 * work under the job's own name. Null when the job is turned off in Settings, when there is no utility model, or (for the callers that keep a fallback)
 * when it cannot be reached; throws a `UtilityModelFailed` when there is one and it fails. The metering is recorded even when the answer cleans to nothing,
 * because the provider billed it all the same, and a failure to record it never loses the answer.
 */
export async function runUtility(app: App, env: Env, p: Principal, task: UtilityTask, input: string, chatId?: string): Promise<string | null> {
	if (!(await backgroundTasksOf(app, p.ownerId))[task.id]) return null;
	const endpoint = await endpointOf(app, env, p);
	if (!endpoint) return null;
	try {
		const { text, usage } = await rawAnswer(endpoint, task, input);
		await recordUtilityCall(app, p, endpoint, task, usage, chatId).catch((error) => console.warn("recording a utility call failed", error instanceof Error ? error.message : String(error)));
		const cleaned = (task.clean ? task.clean(text) : text.trim()).trim();
		if (cleaned === "") throw new Error("The utility model answered nothing usable");
		return cleaned;
	} catch (error) {
		throw new UtilityModelFailed(error);
	}
}

/** One utility call into the ledger, under its job's name, with its cache writes split by retention. A call that used no tokens and cost nothing is still a row: it happened. */
async function recordUtilityCall(app: App, p: Principal, endpoint: Endpoint, task: UtilityTask, usage: UtilityUsage, chatId?: string): Promise<void> {
	const { cacheWrite5m, cacheWrite1h } = cacheWriteSplit(usage);
	await app.usage.record(p.ownerId, {
		id: `mc_${randomUUID()}`,
		runKind: "background",
		task: task.id,
		chatId,
		provider: endpoint.provider,
		model: endpoint.model,
		inputTokens: usage.input,
		outputTokens: usage.output,
		cacheReadTokens: usage.cacheRead,
		cacheWriteTokens: usage.cacheWrite,
		cacheWrite5mTokens: cacheWrite5m,
		cacheWrite1hTokens: cacheWrite1h,
		costMicroUsd: utilityCostMicroUsd(endpoint.api, endpoint.model, usage),
	});
}

/** A utility model is chosen and reachable from here, but the call to it failed; the routes say so, rather than that none is configured. */
export class UtilityModelFailed extends PimError {
	constructor(cause: unknown) {
		super(502, "utility_model_failed", `The utility model is configured but failed: ${cause instanceof Error ? cause.message : String(cause)}`);
		this.cause = cause;
	}
}

async function rawAnswer(endpoint: Endpoint, task: UtilityTask, input: string): Promise<{ text: string; usage: UtilityUsage }> {
	if (endpoint.api === "plan") return planResult(endpoint, task, input);
	const { url, headers, body } = buildUtilityRequest(endpoint, task, input);
	const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(30_000), headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
	if (!response.ok) throw new Error(`The utility model answered ${response.status}: ${(await response.text().catch(() => "")).slice(0, 300)}`);
	const parsed = (await response.json()) as any;
	const text =
		endpoint.api === "chat"
			? str(parsed.choices?.[0]?.message?.content)
			: endpoint.api === "anthropic"
				? (parsed.content ?? []).map((part: { text?: unknown }) => str(part.text)).join("")
				: (parsed.candidates?.[0]?.content?.parts ?? []).map((part: { text?: unknown }) => str(part.text)).join("");
	return { text, usage: utilityUsageOf(endpoint.api, parsed) };
}

/** The messages a suggestions answer offers: JSON `{ messages }` as the task asks, found even when the model wraps it in words. */
export function suggestionsIn(answer: string): string[] {
	const found = /\{[\s\S]*\}/.exec(answer)?.[0];
	if (!found) return [];
	try {
		const messages = (JSON.parse(found) as { messages?: unknown }).messages;
		if (!Array.isArray(messages)) return [];
		return [...new Set(messages.flatMap((m) => (typeof m === "string" && m.trim() !== "" && m.length <= 100 ? [m.trim()] : [])))].slice(0, 2);
	} catch {
		return [];
	}
}

/** A chat's conversation as the utility model reads it, as the person who owns it; empty until something has been said in it. */
export async function chatConversation(app: App, p: Principal, chatId: string, limit = 6000): Promise<string> {
	return conversationText((await transcriptPage(app.db.pool, p.ownerId, chatId)).messages, limit);
}

/**
 * Names a chat from what has been said in it and keeps the title, unless the person renamed it meanwhile. Null when there is no utility model or
 * nothing has been said yet.
 */
export async function titleChat(app: App, env: Env, p: Principal, chatId: string): Promise<string | null> {
	const conversation = await chatConversation(app, p, chatId, 2000);
	if (conversation === "") return null;
	const title = await runUtility(app, env, p, NAME_CHAT, conversation, chatId);
	if (title === null) return null;
	await app.db.owner(p.ownerId, (tx) => tx.query("UPDATE pim_app.conversations SET title = $2 WHERE public_chat_id = $1 AND deleted_at IS NULL", [chatId, title]));
	return title;
}

const titleTried = new Map<string, number>();

/**
 * Names the first of these chats that has no title and has not been tried in the last minute, and returns its title; one chat per call, and a wait of 8 seconds at
 * most, so a list is never held for long. A slow answer is still kept, and shows the next time the list is read. A failure is logged, not thrown.
 */
export async function nameOneUntitled(app: App, env: Env, p: Principal, chats: readonly { id: string; title: string | null | undefined }[]): Promise<{ id: string; title: string } | null> {
	const chat = chats.find((c) => !c.title && (titleTried.get(c.id) ?? 0) < Date.now() - 60_000);
	if (!chat) return null;
	titleTried.set(chat.id, Date.now());
	const title = await Promise.race([titleChat(app, env, p, chat.id).catch((error) => (console.warn(`naming chat ${chat.id} failed`, error), null)), new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000))]);
	return title ? { id: chat.id, title } : null;
}

/** A chat's first name: the start of the first thing the person said, until the utility model names it (v1's `clipTitle`): its first line, at most 80 characters. */
export function clipTitle(text: string): string {
	const first = text.trim().split(/\r?\n/)[0]!.trim();
	return first.length > 80 ? `${first.slice(0, 79).trimEnd()}…` : first;
}

const FORK_TITLE = / \(fork #\d+\)$/;

/**
 * Gives a chat a name when its person says the first thing in it, as v1 did. The chat is titled at once from what they said, and, with a utility model chosen, named from it in the
 * background in place of that, unless they renamed it meanwhile. A fork keeps the title it was given ("Trip (fork #2)") until its first message, which names it anew for where it went,
 * from what was said before it and that message. Without a utility model the first words stay as the title.
 */
export function nameChatsFromFirstMessage(app: App, env: Env): void {
	const admit = app.conversations.admit.bind(app.conversations);
	const warn = (chat: string, error: unknown) => console.warn(JSON.stringify({ event: "pim.title", chat, error: String(error).slice(0, 300) }));
	app.conversations.admit = async (p, input) => {
		const admitted = await admit(p, input);
		const text = typeof input.payload?.text === "string" ? input.payload.text : "";
		if (input.kind !== "user_message" || admitted.duplicate || !admitted.chatId || text.trim() === "" || input.payload?.retry === true || input.payload?.write === true) return admitted;
		const chat = admitted.chatId;
		const naming = await titleFromFirstMessage(app, p, chat, text).catch((error) => (warn(chat, error), null));
		if (naming) void nameInBackground(app, env, p, chat, naming).catch((error) => warn(chat, error));
		return admitted;
	};
}

/** Titles a chat that has none from what its person said, and says what the utility model is to name it from, in place of that title; null when the chat keeps the name it has. */
async function titleFromFirstMessage(app: App, p: Principal, chatId: string, text: string): Promise<{ current: string; conversation: string } | null> {
	const chat = (await app.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT title, kind FROM pim_app.conversations WHERE public_chat_id = $1 AND deleted_at IS NULL", [chatId])).rows[0])) as { title: string | null; kind: string } | undefined;
	// A visit is a chat in someone else's space.
	if (!chat || chat.kind === "visit") return null;
	const said = `Person: ${text.slice(0, 2_000)}`;
	if (!chat.title?.trim()) {
		const current = clipTitle(text);
		const set = await app.db.owner(p.ownerId, async (tx) => (await tx.query("UPDATE pim_app.conversations SET title = $2 WHERE public_chat_id = $1 AND (title IS NULL OR title = '')", [chatId, current])).rowCount);
		return set ? { current, conversation: said } : null;
	}
	if (!FORK_TITLE.test(chat.title)) return null;
	const before = await chatConversation(app, p, chatId, 6_000);
	return { current: chat.title, conversation: before === "" ? said : `${before}\n\n${said}` };
}

async function nameInBackground(app: App, env: Env, p: Principal, chatId: string, { current, conversation }: { current: string; conversation: string }): Promise<void> {
	const title = await runUtility(app, env, p, NAME_CHAT, conversation, chatId);
	if (title === null) return;
	await app.db.owner(p.ownerId, (tx) => tx.query("UPDATE pim_app.conversations SET title = $3 WHERE public_chat_id = $1 AND title = $2", [chatId, current, clipTitle(title)]));
}
