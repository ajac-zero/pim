import { describe, expect, it } from "vitest";
import { compactionModelHook, serializeConversation } from "../src/compaction-model.ts";

type Handler = (compaction: unknown, api: unknown, context: unknown) => Promise<{ kind: "summary"; summary: string } | undefined>;

/** The hook run against a fake model catalog: `answers` are what the models return in turn, `requests` what they were asked. */
function rig(chosen: { provider: string; id: string } | null, answers: unknown[], models: Record<string, unknown> = { "p/cheap": { id: "cheap", maxTokens: 8000, reasoning: true } }) {
	const requests: { model: unknown; context: any; options: any }[] = [];
	const memo = new Map<string, string>();
	const api = {
		models: {
			getModel: (provider: string, id: string) => models[`${provider}/${id}`],
			completeSimple: async (model: unknown, context: unknown, options: unknown) => {
				requests.push({ model, context, options });
				const next = answers.shift();
				if (next instanceof Error) throw next;
				return next;
			},
		},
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
