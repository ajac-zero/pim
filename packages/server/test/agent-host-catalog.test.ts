// The Runner keeps a partition resident while chats in it are active. A provider whose address changes in the meantime (an imported one pointed at a reachable host, a
// key rotated) must be what the next message runs on, not what the partition was opened with: a stale address failed every call with "Connection error" and never
// reached the server.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createModels } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { Db as RuntimeDb } from "@pim/runtime/db";
import { compatibleProvider, createAgentHost } from "../src/agent-host.ts";

describe("the agent host's model catalog", () => {
	it("follows a provider changed while the partition is resident", async () => {
		let url = "http://127.0.0.1:1/v1";
		const db = {
			read: async (_owner: string, sql: string) => {
				if (sql.includes("runner_providers")) return { rows: [{ p: [{ id: "pv_a", kind: "openai_compatible", config: { name: "A", url, models: [{ id: "m" }] }, secret: null }] }] };
				if (sql.includes("runner_context")) return { rows: [{ c: { username: "ada", agent: null, skills: [], memories: [], contacts: [], fallbacks: [] } }] };
				return { rows: [] };
			},
		} as unknown as RuntimeDb;
		const host = createAgentHost({ db, env: {} });
		const options = await host.harnessOptions({ ownerId: "o_ada", partitionId: "p1" } as never);
		const models = options.models as { getModel(provider: string, id: string): { baseUrl: string } | undefined };
		expect(models.getModel("pv_a", "m")?.baseUrl).toBe("http://127.0.0.1:1/v1");
		url = "http://172.18.0.1:9/v1";
		// The next message in the chat sets its model, and sees the provider as it is now.
		expect(await host.chatAgent("o_ada", null as never)).toMatchObject({ model: expect.objectContaining({ provider: "pv_a" }) });
		expect(models.getModel("pv_a", "m")?.baseUrl).toBe("http://172.18.0.1:9/v1");
	});

	it("prices a custom endpoint's models by what the person set, else by the price table, and gives an unknown model room to think", async () => {
		const provider = compatibleProvider("own", "Mine", "http://127.0.0.1:1/v1", [{ id: "local-llm", contextWindow: 64_000 }, { id: "anthropic/claude-sonnet-5-5" }, { id: "paid", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }, { id: "huge", contextWindow: 1_000_000, maxTokens: 4_000 }], () => "k");
		const model = (id: string) => (provider as any).getModels().find((m: any) => m.id === id);
		// An unknown model is free to the ledger, and its longest answer is a quarter of its window (v1), not 8192.
		expect(model("local-llm")).toMatchObject({ cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64_000, maxTokens: 16_000 });
		expect(model("huge")).toMatchObject({ maxTokens: 4_000 });
		// One the price table knows, under its gateway prefix, is priced; the person's own price beats the table.
		expect(model("anthropic/claude-sonnet-5-5").cost).toEqual({ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 });
		expect(model("paid").cost).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
		expect(compatibleProvider("own", "Mine", "http://x/v1", [{ id: "unlisted" }], () => "k").getModels()[0]).toMatchObject({ contextWindow: 128_000, maxTokens: 32_000 });
	});

	it("calls the Meta Model API as Chat Completions takes it: the bearer key, Ember's limits, and none of the parameters it refuses", async () => {
		const seen: { url: string; authorization: string | undefined; body: Record<string, unknown> }[] = [];
		const server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk) => chunks.push(chunk));
			req.on("end", () => {
				seen.push({ url: req.url ?? "", authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(`data: ${JSON.stringify({ id: "1", model: "muse-ember-1.1", choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] })}\n\n`);
				res.write(`data: ${JSON.stringify({ id: "1", model: "muse-ember-1.1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\n`);
				res.end("data: [DONE]\n\n");
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const models = createModels();
			// As a person adds it: the address, their key, and Muse Ember's window and longest answer, which the API's model list doesn't give.
			models.setProvider(compatibleProvider("own", "Meta Model API", `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, [{ id: "muse-ember-1.1", contextWindow: 1_048_576, maxTokens: 524_288, images: true }], () => "LLM_1607358788850350_abcdefghijklmnop") as never);
			const tools = [{ name: "read_file", description: "Reads a file", parameters: Type.Object({ path: Type.String() }) }];
			for (const reasoning of [undefined, "high"]) {
				const context = { systemPrompt: "You are an agent.", messages: [{ role: "user", content: "hi", timestamp: 1 }], tools } as never;
				const answer: any = await models.completeSimple(models.getModel("own", "muse-ember-1.1")!, context, { ...(reasoning ? { reasoning } : {}) } as never);
				expect(answer.content[0].text).toBe("ok");
			}
			expect(seen.map((request) => [request.url, request.authorization])).toEqual(Array(2).fill(["/v1/chat/completions", "Bearer LLM_1607358788850350_abcdefghijklmnop"]));
			for (const { body } of seen) {
				expect(body).toMatchObject({ model: "muse-ember-1.1", stream: true, max_completion_tokens: 524_288 });
				// Meta's Chat Completions answers 400 to these (https://dev.meta.ai/docs/protocols/chat-completions, "OpenAI compatibility notes"): they are never sent, nor the Responses API's own.
				for (const refused of ["stop", "n", "logit_bias", "prediction", "web_search_options", "modalities", "audio", "logprobs", "top_logprobs", "frequency_penalty", "presence_penalty", "verbosity", "seed", "max_output_tokens", "text", "max_tokens"]) expect(body, refused).not.toHaveProperty(refused);
				// A reasoning model can't be told `none`, and the instructions go as the one role the API takes at the highest precedence's level.
				expect(body.reasoning_effort).not.toBe("none");
				expect((body.messages as { role: string }[]).map((message) => message.role)).toEqual(["system", "user"]);
			}
			// A model that isn't flagged as reasoning gets no effort at all, so Ember answers at its own default, "max": a custom endpoint's models can't be marked as reasoning.
			expect(seen[1]!.body).not.toHaveProperty("reasoning_effort");
		} finally {
			server.close();
			server.closeAllConnections();
		}
	});

	it("sends a failed tool's result to a gateway's non-Claude model as text, and to Claude as an error", async () => {
		const bodies: any[] = [];
		const real = globalThis.fetch;
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => (bodies.push(JSON.parse(String(init?.body))), new Response("{}", { status: 500 }))) as typeof fetch;
		try {
			const gateway = compatibleProvider("gw", "AI Gateway", "http://127.0.0.1:1/anthropic", [{ id: "claude-sonnet-5-5" }, { id: "gemini-4-carbon" }], () => "k", "anthropic-messages");
			const at = 1;
			const context = {
				messages: [
					{ role: "user", content: "go", timestamp: at },
					{ role: "assistant", content: [{ type: "toolCall", id: "t1", name: "fetch_url", arguments: {} }], api: "anthropic-messages", provider: "gw", model: "gemini-4-carbon", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: at },
					{ role: "toolResult", toolCallId: "t1", toolName: "fetch_url", content: [{ type: "text", text: "404 not found" }], isError: true, timestamp: at },
				],
			};
			for (const id of ["gemini-4-carbon", "claude-sonnet-5-5"]) {
				const model = gateway.getModels().find((m: any) => m.id === id) as any;
				await (gateway as any).stream(model, context, { apiKey: "k", maxRetries: 0 }).result();
			}
		} finally {
			globalThis.fetch = real;
		}
		const result = (body: any) => body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).find((b: any) => b.type === "tool_result");
		expect(bodies.map((b) => b.model)).toEqual(["gemini-4-carbon", "claude-sonnet-5-5"]);
		expect(result(bodies[0])).not.toHaveProperty("is_error");
		expect(JSON.stringify(result(bodies[0]).content)).toContain("Error: 404 not found");
		expect(result(bodies[1])).toMatchObject({ is_error: true });
		expect(JSON.stringify(result(bodies[1]).content)).not.toContain("Error:");
	});

	it("sends no `thinking` parameter to a non-Claude model behind an Anthropic-messages endpoint, which refuses it, and still does to Claude", async () => {
		const bodies: any[] = [];
		const real = globalThis.fetch;
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => (bodies.push(JSON.parse(String(init?.body))), new Response("{}", { status: 500 }))) as typeof fetch;
		try {
			// gpt-6.1-sol is in pi-ai's OpenAI catalog as a reasoning model; gpt-6-luna and told-to-think carry the
			// `reasoning` flag a gateway's model listing records for a model that reasons natively. Neither makes the
			// Anthropic `thinking` parameter one the endpoint accepts: that flag says the model reasons, not that a
			// Messages-speaking gateway fronting it forwards Anthropic's parameter (it answered 400, "Unknown
			// parameter: 'thinking'", for gpt-6-luna, which also silenced the memory nap and tree behind it).
			const gateway = compatibleProvider("ai-gateway", "AI Gateway", "http://127.0.0.1:1/anthropic", [{ id: "claude-sonnet-5-5" }, { id: "gpt-6.1-sol" }, { id: "gemini-4-carbon" }, { id: "told-to-think", reasoning: true }, { id: "gpt-6-luna", reasoning: true }], () => "k", "anthropic-messages");
			const context = { messages: [{ role: "user", content: "go", timestamp: 1 }] };
			const ids = ["claude-sonnet-5-5", "gpt-6.1-sol", "gemini-4-carbon", "told-to-think", "gpt-6-luna"];
			// Both what a chat asks for (a low effort) and what a turn that asks for none sends.
			for (const options of [{ reasoning: "low" }, {}]) {
				for (const id of ids) {
					const model = gateway.getModels().find((m: any) => m.id === id) as any;
					await (gateway as any).streamSimple(model, context, { apiKey: "k", maxRetries: 0, ...options }).result();
				}
			}
			// The capability the adapter reads: Claude reasons through this transport, the others do not take its parameter.
			expect(gateway.getModels().map((m: any) => [m.id, m.reasoning])).toEqual([
				["claude-sonnet-5-5", true],
				["gpt-6.1-sol", false],
				["gemini-4-carbon", false],
				["told-to-think", false],
				["gpt-6-luna", false],
			]);
		} finally {
			globalThis.fetch = real;
		}
		expect(bodies.map((b) => b.model)).toEqual([...["claude-sonnet-5-5", "gpt-6.1-sol", "gemini-4-carbon", "told-to-think", "gpt-6-luna"], ...["claude-sonnet-5-5", "gpt-6.1-sol", "gemini-4-carbon", "told-to-think", "gpt-6-luna"]]);
		const thinking = (at: number) => bodies[at].thinking;
		// With an effort asked for, only Claude is sent the parameter.
		expect(thinking(0)).toBeDefined();
		expect(thinking(1)).toBeUndefined();
		expect(thinking(2)).toBeUndefined();
		expect(thinking(3)).toBeUndefined();
		expect(thinking(4)).toBeUndefined();
		// With no effort asked for, a model that does not take the parameter is told nothing.
		expect(thinking(6)).toBeUndefined();
		expect(thinking(7)).toBeUndefined();
		expect(thinking(9)).toBeUndefined();
	});

	it("keeps an explicit reasoning off for a Claude model behind an Anthropic-messages endpoint", async () => {
		const bodies: any[] = [];
		const real = globalThis.fetch;
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => (bodies.push(JSON.parse(String(init?.body))), new Response("{}", { status: 500 }))) as typeof fetch;
		try {
			const gateway = compatibleProvider("ai-gateway", "AI Gateway", "http://127.0.0.1:1/anthropic", [{ id: "claude-sonnet-5-5", reasoning: false }], () => "k", "anthropic-messages");
			const model = gateway.getModels()[0] as any;
			expect(model.reasoning).toBe(false);
			await (gateway as any).streamSimple(model, { messages: [{ role: "user", content: "go", timestamp: 1 }] }, { apiKey: "k", maxRetries: 0, reasoning: "low" }).result();
		} finally {
			globalThis.fetch = real;
		}
		expect(bodies).toHaveLength(1);
		expect(bodies[0].thinking).toBeUndefined();
	});

	it("answers background memory work on a gateway GPT model flagged reasoning, instead of failing on the `thinking` it must not send", async () => {
		// The gateway as it answered in production: a Messages-shaped request carrying Anthropic's `thinking` for a
		// GPT model is refused whole (400), so the nap and the tree got no answer at all and no marker could converge.
		const bodies: any[] = [];
		const real = globalThis.fetch;
		const sse = (text: string) =>
			new Response(
				[
					["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "gpt-6-luna", content: [], stop_reason: null, usage: { input_tokens: 4, output_tokens: 0 } } }],
					["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
					["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
					["content_block_stop", { type: "content_block_stop", index: 0 }],
					["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }],
					["message_stop", { type: "message_stop" }],
				]
					.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
					.join(""),
				{ headers: { "content-type": "text/event-stream" } },
			);
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body));
			bodies.push(body);
			if ("thinking" in body) return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Unknown parameter: 'thinking'." } }), { status: 400, headers: { "content-type": "application/json" } });
			return sse(body.model === "gpt-6-luna" ? "Alpha title\nAlpha body" : "Sum 0-1");
		}) as typeof fetch;
		const db = {
			read: async (_owner: string, sql: string) => {
				if (sql.includes("runner_providers"))
					return {
						rows: [
							{
								p: [
									{
										id: "ai-gateway",
										kind: "openai_compatible",
										config: { name: "AI Gateway", url: "http://127.0.0.1:1/anthropic", api: "anthropic-messages", models: [{ id: "gpt-6-luna", reasoning: true }, { id: "claude-sonnet-5-5" }] },
										secret: null,
									},
								],
							},
						],
					};
				if (sql.includes("runner_utility_model")) return { rows: [{ m: { provider: "ai-gateway", id: "gpt-6-luna" } }] };
				return { rows: [] };
			},
		} as unknown as RuntimeDb;
		try {
			const host = createAgentHost({ db, env: {} });
			expect(await host.complete("o_ada", "You keep memory.", "Chat: hi\n\nPerson: I like tea.", undefined, "memoryNap")).toBe("Alpha title\nAlpha body");
			expect(await host.complete("o_ada", "You compress memory.", "Compress memories #0-1", 200, "memoryTree")).toBe("Alpha title\nAlpha body");
		} finally {
			globalThis.fetch = real;
		}
		expect(bodies.map((b) => b.model)).toEqual(["gpt-6-luna", "gpt-6-luna"]);
		for (const body of bodies) expect(body).not.toHaveProperty("thinking");
	});

	it("sends a gateway's non-Claude model tool schemas Vertex takes, and Claude's as the tool gave them", async () => {
		const bodies: any[] = [];
		const real = globalThis.fetch;
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => (bodies.push(JSON.parse(String(init?.body))), new Response("{}", { status: 500 }))) as typeof fetch;
		try {
			const gateway = compatibleProvider("gw", "AI Gateway", "http://127.0.0.1:1/anthropic", [{ id: "claude-sonnet-5-5" }, { id: "gemini-4-carbon" }], () => "k", "anthropic-messages");
			const parameters = Type.Object({
				icon: Type.Union([Type.String(), Type.Null()]),
				color: Type.Optional(Type.Union([Type.Literal("red"), Type.Literal("blue")], { description: "A color." })),
				where: Type.Union([Type.Object({ city: Type.String() }), Type.Object({ zip: Type.Number() })]),
			});
			const before = JSON.stringify(parameters);
			// pi-ai carries a transcript's tools in its leading system message.
			const context = { messages: [{ role: "system", content: "", toolsAdded: [{ name: "create_agent", description: "Make an agent.", parameters }], timestamp: 0 }, { role: "user", content: "go", timestamp: 1 }] };
			for (const id of ["gemini-4-carbon", "claude-sonnet-5-5"]) {
				const model = gateway.getModels().find((m: any) => m.id === id) as any;
				await (gateway as any).stream(model, context, { apiKey: "k", maxRetries: 0 }).result();
			}
			const [gemini, claude] = bodies.map((b) => b.tools[0].input_schema);
			expect(gemini.properties.icon).toEqual({ type: "string" });
			expect(gemini.properties.color).toEqual({ type: "string", enum: ["red", "blue"], description: "A color." });
			// A union that is a real choice stays one, with every branch typed and nothing else set beside `anyOf`.
			expect(Object.keys(gemini.properties.where)).toEqual(["anyOf"]);
			expect(gemini.properties.where.anyOf.every((branch: any) => branch.type === "object")).toBe(true);
			expect(JSON.stringify(gemini)).not.toContain('"type":"null"');
			expect(claude.properties.icon).toHaveProperty("anyOf");
			// The tool's own schema, which checks the model's arguments, is not changed.
			expect(JSON.stringify(parameters)).toBe(before);
		} finally {
			globalThis.fetch = real;
		}
	});
});
