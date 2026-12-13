import { describe, expect, it } from "vitest";
import { AgentDoc, InboxDoc } from "@earendil-works/pi-durable";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { activeContext, compactionModelHook, isPrematureThresholdCompaction, serializeConversation } from "../src/compaction-model.ts";

type Handler = (compaction: unknown, api: unknown, context: unknown) => Promise<{ kind: "summary"; summary: string } | undefined>;

/** The hook run against a fake model catalog: `answers` are what the models return in turn, `requests` what they were asked. `guard` is what the duplicate-compaction guard reads: a queued compaction write, the conversation's entries, and the model its agent names. */
function rig(chosen: { provider: string; id: string } | null, answers: unknown[], models: Record<string, unknown> = { "p/cheap": { id: "cheap", maxTokens: 8000, reasoning: true } }, guard: { pending?: boolean; entries?: unknown[]; agentModel?: { provider: string; modelId: string } } = {}) {
	const requests: { model: unknown; context: any; options: any }[] = [];
	const memo = new Map<string, string>();
	const api = {
		conversationId: 7,
		models: {
			getModel: (provider: string, id: string) => models[`${provider}/${id}`],
			completeSimple: async (model: unknown, context: unknown, options: unknown) => {
				requests.push({ model, context, options });
				const next = answers.shift();
				if (next instanceof Error) throw next;
				return next;
			},
		},
		snapshot: async (token: unknown) =>
			token === InboxDoc ? { items: guard.pending ? [{ id: 1, mode: "write", entry: { kind: "pi.compaction", head: 3 } }] : [] } : token === AgentDoc ? (guard.agentModel ? { model: guard.agentModel } : undefined) : undefined,
		entries: async () => ({ items: guard.entries ?? [], next: undefined }),
		memo: async (name: string, candidate?: unknown) => (typeof candidate === "string" ? (memo.has(name) || memo.set(name, candidate), memo.get(name)) : memo.get(name)),
	};
	const run = (compaction: Record<string, unknown> = { messages: [{ role: "user", content: "hello", timestamp: 1 }] }, context: Record<string, unknown> = {}) =>
		((compactionModelHook(async () => chosen, () => 42).handlers as { beforeCompact: Handler }).beforeCompact)(compaction, api, { abortSignal: undefined, telemetry: undefined, ...context });
	return { run, requests, memo };
}
const answer = (text: string, stopReason = "stop") => ({ stopReason, content: [{ type: "text", text }] });

describe("the compaction model hook", () => {
	it("summarizes on the chosen model with pi-durable's own prompt and options, and returns the summary trimmed", async () => {
		const { run, requests } = rig({ provider: "p", id: "cheap" }, [answer("  ## Goal\nship it \n")]);
		expect(await run({ messages: [{ role: "user", content: "hello", timestamp: 1 }], instructions: "focus on tests" })).toEqual({ kind: "summary", summary: "## Goal\nship it" });
		const { context, options } = requests[0]!;
		expect(context.messages[0]).toMatchObject({ role: "system", content: expect.stringContaining("context summarization assistant"), timestamp: 42 });
		expect(context.messages[1].content[0].text).toMatch(/^<conversation>\n\[User\]: hello\n<\/conversation>\n\nThe messages above are a conversation to summarize\..*\n\nAdditional focus: focus on tests$/s);
		// No prompt cache for a one-off summary, a reply sized as pi-durable sizes it, low reasoning only for a model that reasons, and the call named compaction for the ledger (its only meter records it once, under that name).
		expect(options).toMatchObject({ cacheRetention: "none", maxTokens: 8000, reasoning: "low", task: "compaction" });
	});

	it("declines, so pi-durable summarizes on the chat's own model, when none is chosen or the chosen one is not in the catalog", async () => {
		for (const chosen of [null, { provider: "p", id: "gone" }]) {
			const { run, requests } = rig(chosen, [answer("unused")]);
			expect(await run()).toBeUndefined();
			expect(requests).toHaveLength(0);
		}
	});

	it("declines when the call throws or answers no summary, and for a model that does not reason asks without reasoning", async () => {
		for (const next of [new Error("boom"), answer("partial", "length"), answer("   "), { stopReason: "stop", content: [{ type: "toolCall", name: "x", arguments: {} }] }]) {
			expect(await rig({ provider: "p", id: "cheap" }, [next]).run()).toBeUndefined();
		}
		const { run, requests } = rig({ provider: "p", id: "plain" }, [answer("ok")], { "p/plain": { id: "plain", maxTokens: 0 } });
		expect(await run()).toEqual({ kind: "summary", summary: "ok" });
		expect(requests[0]!.options.reasoning).toBeUndefined();
		expect(requests[0]!.options.maxTokens).toBe(Math.floor(0.8 * 16_384));
	});

	it("does not ask again once the summary is kept, and lets a cancelled compaction stay cancelled", async () => {
		const first = rig({ provider: "p", id: "cheap" }, [answer("one"), answer("two")]);
		expect(await first.run()).toEqual({ kind: "summary", summary: "one" });
		expect(await first.run()).toEqual({ kind: "summary", summary: "one" });
		expect(first.requests).toHaveLength(1);
		const controller = new AbortController();
		controller.abort(new Error("stop"));
		await expect(rig({ provider: "p", id: "cheap" }, [answer("late")]).run(undefined, { abortSignal: controller.signal })).rejects.toThrow("stop");
	});
});

describe("the duplicate threshold-compaction guard", () => {
	const usage = (input: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
	const measured = (tokens: number) => [
		{ id: 1, kind: "pi.user", model: [{ role: "user", content: "earlier", timestamp: 1 }] },
		{ id: 2, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "earlier answer" }], provider: "p", model: "big", usage: usage(tokens), stopReason: "stop", timestamp: 2 }] },
	];

	it("declines only threshold compactions that are pending or already under the background threshold, on the active model's window", () => {
		const base = { reserveTokens: 16_384, backgroundTokens: 32_768 };
		// A queued summary declines whatever the size is measured at.
		expect(isPrematureThresholdCompaction({ reason: "threshold", pendingCompactionWrite: true, contextTokens: 999_999, contextWindow: 272_000, ...base })).toBe(true);
		// At or below the background threshold (272,000 - 16,384 - 32,768 = 222,848) declines; above it (a genuine background or blocking compaction) runs.
		expect(isPrematureThresholdCompaction({ reason: "threshold", pendingCompactionWrite: false, contextTokens: 222_848, contextWindow: 272_000, ...base })).toBe(true);
		expect(isPrematureThresholdCompaction({ reason: "threshold", pendingCompactionWrite: false, contextTokens: 222_849, contextWindow: 272_000, ...base })).toBe(false);
		// The same context that is over a 272k model's threshold (a genuine compaction there) is far under a 1M
		// fallback's, where declining is the point: the chat moved models and this compaction is no longer needed.
		expect(isPrematureThresholdCompaction({ reason: "threshold", pendingCompactionWrite: false, contextTokens: 300_000, contextWindow: 272_000, ...base })).toBe(false);
		expect(isPrematureThresholdCompaction({ reason: "threshold", pendingCompactionWrite: false, contextTokens: 300_000, contextWindow: 1_048_576, ...base })).toBe(true);
		// Manual and overflow compactions are never declined, and an unmeasured context or window declines nothing.
		for (const reason of ["manual", "overflow"]) expect(isPrematureThresholdCompaction({ reason, pendingCompactionWrite: true, contextTokens: 1, contextWindow: 272_000, ...base })).toBe(false);
		expect(isPrematureThresholdCompaction({ reason: "threshold", pendingCompactionWrite: false, ...base })).toBe(false);
		expect(isPrematureThresholdCompaction({ reason: "threshold", pendingCompactionWrite: false, contextTokens: 1, ...base })).toBe(false);
	});

	it("declines a threshold compaction with a summary already queued, with and without a chosen compaction model, without calling any model", async () => {
		for (const chosen of [null, { provider: "p", id: "cheap" }]) {
			const { run, requests } = rig(chosen, [answer("unused")], undefined, { pending: true });
			expect(await run({ reason: "threshold", messages: [{ role: "user", content: "hello", timestamp: 1 }] })).toEqual({ kind: "decline" });
			expect(requests).toHaveLength(0);
		}
	});

	it("declines a threshold compaction whose active context is already small on the active (fallback) model's window, and lets a genuinely over-threshold one run", async () => {
		const models = { "p/cheap": { id: "cheap", maxTokens: 8000, reasoning: true }, "p/big": { id: "big", maxTokens: 8000, contextWindow: 1_048_576 } };
		const guard = { entries: measured(300_000), agentModel: { provider: "p", modelId: "big" } };
		// 300k tokens is over a 272k model's background threshold but far under the 1M fallback's: declined with no chosen model, so pi-durable does not summarize either.
		const small = rig(null, [answer("unused")], models, guard);
		expect(await small.run({ reason: "threshold", messages: [{ role: "user", content: "hello", timestamp: 1 }] })).toEqual({ kind: "decline" });
		expect(small.requests).toHaveLength(0);
		// Over the active model's own background threshold: not declined.
		const over = rig(null, [answer("unused")], models, { entries: measured(1_040_000), agentModel: { provider: "p", modelId: "big" } });
		expect(await over.run({ reason: "threshold", messages: [{ role: "user", content: "hello", timestamp: 1 }] })).toBeUndefined();
		const overChosen = rig({ provider: "p", id: "cheap" }, [answer("summary")], models, { entries: measured(1_040_000), agentModel: { provider: "p", modelId: "big" } });
		expect(await overChosen.run({ reason: "threshold", messages: [{ role: "user", content: "hello", timestamp: 1 }] })).toEqual({ kind: "summary", summary: "summary" });
	});

	it("never declines a manual or overflow compaction, even with a summary queued and a small context", async () => {
		for (const reason of ["manual", "overflow"]) {
			for (const chosen of [null, { provider: "p", id: "cheap" }]) {
				const { run, requests } = rig(chosen, [answer("summary")], { "p/cheap": { id: "cheap", maxTokens: 8000, reasoning: true, contextWindow: 272_000 } }, { pending: true, entries: measured(10), agentModel: { provider: "p", modelId: "cheap" } });
				const decision = await run({ reason, messages: [{ role: "user", content: "hello", timestamp: 1 }] });
				expect(decision).not.toEqual({ kind: "decline" });
				if (chosen) {
					expect(decision).toEqual({ kind: "summary", summary: "summary" });
					expect(requests).toHaveLength(1);
				} else expect(decision).toBeUndefined();
			}
		}
	});
});

describe("activeContext after a compaction landed", () => {
	const usage = (input: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
	const user = (text: string, timestamp = 1) => ({ role: "user", content: [{ type: "text", text }], timestamp });
	const answer = (text: string, tokens: number, timestamp = 2) => ({ role: "assistant", content: [{ type: "text", text }], provider: "p", model: "big", usage: usage(tokens), stopReason: "stop", timestamp });
	const apiWith = (entries: unknown[]) => ({ entries: async () => ({ items: entries, next: undefined }) });

	it("counts the entries a compaction kept (head naming an earlier firstKept), not only those after the compaction entry", async () => {
		const keptUser = user("kept user words ".repeat(20), 3);
		const keptAnswer = answer("kept answer words ".repeat(20), 0, 4);
		const summary = user("the summary of everything before", 5);
		const entries = [
			{ id: 1, kind: "pi.user", model: [user("old words ".repeat(50), 1)] },
			{ id: 2, kind: "pi.assistant", model: [answer("old answer", 999_999)] },
			{ id: 3, kind: "pi.user", model: [keptUser] },
			{ id: 4, kind: "pi.assistant", model: [keptAnswer] },
			{ id: 5, kind: "pi.compaction", head: 3, model: [summary] },
		];
		// No assistant has answered since the compaction landed, so every active message is estimated: the summary
		// and the kept entries from firstKept (3) onward. The summarized entries before it, huge usage and all, are out.
		const expected = [summary, keptUser, keptAnswer].reduce((sum, m) => sum + estimateMessageTokens(m as never), 0);
		expect(await activeContext(apiWith(entries), {})).toEqual({ tokens: expected });
		expect(expected).toBeGreaterThan(estimateMessageTokens(summary as never));
	});

	it("a reset entry (head \"self\") leaves only what follows it\\u2026 and a measured answer after a compaction still measures from its own usage", async () => {
		const afterReset = user("after the reset", 2);
		const resetAnswer = answer("after reset answer", 0, 3);
		const reset = [
			{ id: 1, kind: "pi.assistant", model: [answer("before the reset", 999_999, 1)] },
			{ id: 2, kind: "pi.reset", head: "self", model: [afterReset] },
			{ id: 3, kind: "pi.assistant", model: [resetAnswer] },
		];
		expect(await activeContext(apiWith(reset), {})).toEqual({ tokens: estimateMessageTokens(afterReset as never) + estimateMessageTokens(resetAnswer as never) });

		// With a measured answer after the head marker, only its usage and what followed it count, kept entries before it included in neither.
		const keptUser = user("kept user", 3);
		const summary = user("summary", 5);
		const measuredAnswer = answer("measured", 1234, 6);
		const later = user("later words", 7);
		const compacted = [
			{ id: 3, kind: "pi.user", model: [keptUser] },
			{ id: 5, kind: "pi.compaction", head: 3, model: [summary] },
			{ id: 6, kind: "pi.assistant", model: [measuredAnswer] },
			{ id: 7, kind: "pi.user", model: [later] },
		];
		expect(await activeContext(apiWith(compacted), {})).toEqual({ tokens: 1234 + estimateMessageTokens(later as never) });
	});
});

describe("serializeConversation", () => {
	it("writes the visible conversation as pi-durable does: no thinking, tool calls inline and long tool results cut", () => {
		const text = serializeConversation([
			{ role: "user", content: [{ type: "text", text: "do it" }] },
			{ role: "assistant", content: [{ type: "thinking", text: "secret" }, { type: "text", text: "ok" }, { type: "toolCall", name: "read", arguments: { path: "a.ts", n: 1 } }] },
			{ role: "toolResult", content: [{ type: "text", text: "x".repeat(2005) }], toolCallId: "1" },
		]);
		expect(text).toBe(`[User]: do it\n\n[Assistant]: ok\n\n[Assistant tool calls]: read(path="a.ts", n=1)\n\n[Tool result]: ${"x".repeat(2000)}\n\n[... 5 more characters truncated]`);
	});
});
