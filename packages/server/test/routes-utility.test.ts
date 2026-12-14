// The utility model's suggestions, its request shapes and caps, what its responses report used, and the background-task switches: turning a job off
// makes no call at all, and a call that runs is metered under the job's own name from the provider's own usage.
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildUtilityRequest, cacheWriteSplit, NAME_CHAT, parseBackgroundTasks, runUtility, suggestionsIn, utilityCostMicroUsd, utilityUsageOf } from "../src/routes/utility.ts";

describe("suggestionsIn", () => {
	it("keeps the usable suggestions of an answer that follows the schema but holds nonsense", () => {
		const messages = [" Plan my long run ", "Plan my long run", "", 7, "x".repeat(101), "How was my pace?", "Add a rest day", "Should I taper?", "One more"];
		expect(suggestionsIn(JSON.stringify({ messages }))).toEqual(["Plan my long run", "How was my pace?"]);
		for (const nothing of ["", "no json", "{}", '{"messages":"no"}', '{"messages":[]}']) expect(suggestionsIn(nothing)).toEqual([]);
	});
});

describe("background task switches", () => {
	it("are all on by default, and only a stored boolean turns one off", () => {
		const allOn = parseBackgroundTasks(undefined);
		expect(Object.values(allOn).every(Boolean)).toBe(true);
		expect(parseBackgroundTasks({ nameChat: false, nonsense: false, memoryNap: "no" })).toMatchObject({ nameChat: false, memoryNap: true, progressLabel: true });
		expect(parseBackgroundTasks("junk")).toEqual(allOn);
	});
});

describe("a utility request", () => {
	it("asks for the task's own output cap, never a reasoning model's allowance on top", () => {
		const chat = buildUtilityRequest({ api: "chat", provider: "gateway", url: "https://gw.test/v1/chat/completions", key: "k", model: "claude-sonnet-5-5" }, NAME_CHAT, "Person: hi");
		expect(chat.body).toMatchObject({ model: "claude-sonnet-5-5", max_completion_tokens: 32 });
		const anthropic = buildUtilityRequest({ api: "anthropic", provider: "anthropic", key: "k", model: "claude-sonnet-5-5" }, NAME_CHAT, "Person: hi");
		expect(anthropic.body).toMatchObject({ max_tokens: 32, thinking: { type: "disabled" } });
		const google = buildUtilityRequest({ api: "google", provider: "google", key: "k", model: "gemini-4-hydrogen" }, NAME_CHAT, "Person: hi");
		expect(google.body).toMatchObject({ generationConfig: { maxOutputTokens: 32 } });
		expect(JSON.stringify(google.body)).not.toContain("thinking");
	});

	it("turns thinking off only where the endpoint is known to take it", () => {
		// A non-Claude model with no reasoning flag, or with an explicit false, is sent no thinking: a gateway fronting another maker's model may refuse it.
		for (const reasoning of [undefined, false] as const) {
			const other = buildUtilityRequest({ api: "anthropic", provider: "own:gw", key: "k", model: "gemini-4-hydrogen", url: "https://gw.test/v1/messages", ...(reasoning === undefined ? {} : { reasoning }) }, NAME_CHAT, "Person: hi");
			expect(other.body).not.toHaveProperty("thinking");
			expect(other.body).toMatchObject({ max_tokens: 32 });
		}
		// The provider's reasoning flag says the endpoint takes Anthropic's thinking parameter for this model, so it is turned off even though it is not Claude:
		// left on, a reasoning model spends a 32-token cap thinking and answers nothing.
		const flagged = buildUtilityRequest({ api: "anthropic", provider: "own:gw", key: "k", model: "gemini-4-hydrogen", url: "https://gw.test/v1/messages", reasoning: true }, NAME_CHAT, "Person: hi");
		expect(flagged.body).toMatchObject({ thinking: { type: "disabled" } });
		// A Claude model with no flag keeps the old behavior, under either id spelling, and an explicit false turns it off.
		expect(buildUtilityRequest({ api: "anthropic", provider: "anthropic", key: "k", model: "claude-sonnet-5-5" }, NAME_CHAT, "Person: hi").body).toMatchObject({ thinking: { type: "disabled" } });
		expect(buildUtilityRequest({ api: "anthropic", provider: "own:gw", key: "k", model: "anthropic/claude-sonnet-5-5", url: "https://gw.test/v1/messages" }, NAME_CHAT, "Person: hi").body).toMatchObject({ thinking: { type: "disabled" } });
		expect(buildUtilityRequest({ api: "anthropic", provider: "anthropic", key: "k", model: "claude-sonnet-5-5", reasoning: false }, NAME_CHAT, "Person: hi").body).not.toHaveProperty("thinking");
	});
});

describe("what a utility response reports used", () => {
	it("reads Anthropic's cache tiers apart, by retention", () => {
		const usage = utilityUsageOf("anthropic", {
			usage: { input_tokens: 100, output_tokens: 9, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500, cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 200 } },
		});
		expect(usage).toEqual({ input: 100, output: 9, cacheRead: 4000, cacheWrite: 500, cacheWrite1h: 200 });
		expect(cacheWriteSplit(usage)).toEqual({ cacheWrite5m: 300, cacheWrite1h: 200 });
		// A split wider than the total is clamped back to it.
		expect(cacheWriteSplit({ cacheWrite: 10, cacheWrite1h: 99 })).toEqual({ cacheWrite5m: 0, cacheWrite1h: 10 });
	});

	it("reads an OpenAI-compatible response's cached prompt tokens out of its prompt count", () => {
		expect(utilityUsageOf("chat", { usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } } })).toEqual({ input: 60, output: 5, cacheRead: 40, cacheWrite: 0, cacheWrite1h: 0 });
		// A gateway that names one read (and one write) two ways at once counts once, by pi-ai's precedence, and the uncached input excludes both.
		expect(
			utilityUsageOf("chat", {
				usage: {
					prompt_tokens: 1000,
					completion_tokens: 5,
					prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 300 },
					prompt_cache_hit_tokens: 999,
					cached_tokens: 888,
					cache_read_input_tokens: 777,
					cache_creation_input_tokens: 555,
					cache_write_input_tokens: 444,
				},
			}),
		).toEqual({ input: 660, output: 5, cacheRead: 40, cacheWrite: 300, cacheWrite1h: 0 });
		// An Anthropic-shaped gateway's own names, with its 1-hour part kept apart.
		expect(utilityUsageOf("chat", { usage: { prompt_tokens: 1000, completion_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 200, cache_creation: { ephemeral_1h_input_tokens: 50 } } })).toEqual({ input: 700, output: 5, cacheRead: 100, cacheWrite: 200, cacheWrite1h: 50 });
		expect(utilityUsageOf("google", { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 7, cachedContentTokenCount: 30 } })).toEqual({ input: 70, output: 7, cacheRead: 30, cacheWrite: 0, cacheWrite1h: 0 });
		expect(utilityUsageOf("chat", null)).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
	});

	it("prices a 1-hour write at twice the base input rate, a 5-minute write at the table's, and a plan call at nothing", () => {
		// claude-sonnet-5-5 in the deployment's table: input 2, output 10, cache read 0.2, cache write 2.5 per million.
		const base = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
		expect(utilityCostMicroUsd("anthropic", "claude-sonnet-5-5", { ...base, cacheWrite: 1_000_000, cacheWrite1h: 1_000_000 })).toBe(4_000_000);
		expect(utilityCostMicroUsd("anthropic", "claude-sonnet-5-5", { ...base, cacheWrite: 1_000_000 })).toBe(2_500_000);
		expect(utilityCostMicroUsd("plan", "claude-sonnet-5-5", { ...base, input: 1_000_000 })).toBe(0);
		expect(utilityCostMicroUsd("anthropic", "a-model-without-a-price", { ...base, input: 1_000_000 })).toBe(0);
	});
});

/** A fake App just enough for `runUtility`: the owner's settings by key, the providers it lists, and the ledger calls it records. */
function fakeApp(settings: Record<string, unknown>, recorded: Record<string, unknown>[], providers: { id: string; config: Record<string, unknown> }[] = []) {
	return {
		db: {
			owner: async (_owner: string, fn: (tx: { query: (sql: string) => Promise<{ rows: { value: unknown }[] }> }) => unknown) =>
				fn({
					query: async (sql: string) => {
						for (const [key, value] of Object.entries(settings)) if (sql.includes(`'${key}'`)) return { rows: [{ value }] };
						return { rows: [] };
					},
				}),
		},
		providers: { list: async () => providers.map((p) => ({ kind: "custom", name: p.id, hasKey: true, fallbackOrder: null, ...p })), reveal: async () => "k" },
		chatgpt: { access: async () => null },
		usage: {
			record: async (_owner: string, call: Record<string, unknown>) => {
				recorded.push(call);
				return true;
			},
		},
	} as never;
}

const principal = { kind: "user", ownerId: "o_ada", role: "member", sessionId: "s1" } as never;
const env = { PIM_AI_GATEWAY_URL: "https://gw.example.test/v1", PIM_AI_GATEWAY_KEY: "k" };

afterEach(() => vi.unstubAllGlobals());

describe("runUtility with the switches", () => {
	it("makes no call when the job is turned off", async () => {
		const recorded: Record<string, unknown>[] = [];
		const fetcher = vi.fn(async () => new Response("{}", { status: 500 }));
		vi.stubGlobal("fetch", fetcher);
		const app = fakeApp({ background_tasks: { nameChat: false }, model_utility: { provider: "gateway", id: "claude-sonnet-5-5" } }, recorded);
		expect(await runUtility(app, env, principal, NAME_CHAT, "Person: hi")).toBeNull();
		expect(fetcher).not.toHaveBeenCalled();
		expect(recorded).toEqual([]);
	});

	it("meters a call it makes under the job's name, from the provider's reported usage", async () => {
		const recorded: Record<string, unknown>[] = [];
		let sent: { url: string; body: any } | undefined;
		vi.stubGlobal(
			"fetch",
			async (url: unknown, init?: RequestInit) => {
				sent = { url: String(url), body: JSON.parse(String(init?.body)) };
				return new Response(JSON.stringify({ choices: [{ message: { content: "Garden Plan" } }], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } } }), { headers: { "content-type": "application/json" } });
			},
		);
		const app = fakeApp({ model_utility: { provider: "gateway", id: "claude-sonnet-5-5" } }, recorded);
		expect(await runUtility(app, env, principal, NAME_CHAT, "Person: hi", "chat-1")).toBe("Garden Plan");
		expect(sent?.body).toMatchObject({ model: "claude-sonnet-5-5", max_completion_tokens: 32 });
		expect(recorded).toHaveLength(1);
		expect(recorded[0]).toMatchObject({ runKind: "background", task: "nameChat", chatId: "chat-1", provider: "gateway", model: "claude-sonnet-5-5", inputTokens: 60, outputTokens: 5, cacheReadTokens: 40 });
	});

	it("turns thinking off for an own Anthropic-shaped provider whose model is flagged reasoning", async () => {
		const recorded: Record<string, unknown>[] = [];
		let sent: { url: string; body: any } | undefined;
		vi.stubGlobal(
			"fetch",
			async (url: unknown, init?: RequestInit) => {
				sent = { url: String(url), body: JSON.parse(String(init?.body)) };
				return new Response(JSON.stringify({ content: [{ type: "thinking", thinking: "…" }, { type: "text", text: "Garden Plan" }], usage: { input_tokens: 10, output_tokens: 3 } }), { headers: { "content-type": "application/json" } });
			},
		);
		const app = fakeApp({ model_utility: { provider: "own:ai-gateway", id: "gemini-4-hydrogen" } }, recorded, [
			{ id: "own:ai-gateway", config: { api: "anthropic-messages", baseUrl: "https://gw.test", models: [{ id: "gemini-4-hydrogen", reasoning: true }] } },
		]);
		expect(await runUtility(app, env, principal, NAME_CHAT, "Person: hi")).toBe("Garden Plan");
		expect(sent?.url).toBe("https://gw.test/v1/messages");
		expect(sent?.body).toMatchObject({ model: "gemini-4-hydrogen", max_tokens: 32, thinking: { type: "disabled" } });
	});
});
