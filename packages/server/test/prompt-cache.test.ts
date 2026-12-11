// Prompt-cache diagnostics: what a model request looks like to the provider's cache (`../src/request-fingerprint.ts`), taken from the body the real provider adapters build, and what the
// cache would do with consecutive requests. Anthropic writes a prefix to its cache only at a cache breakpoint, and a later request reads it only when that prefix, byte for byte, still leads
// it and lies within 20 blocks of one of its own breakpoints; `cacheModel` below applies exactly those rules to the real wire bodies, so what it says of a request is what the provider's cache
// does with it, with no model called.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Db as RuntimeDb } from "@pim/runtime/db";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { takeCall, trackAttempt } from "../src/call-details.ts";
import { createFailover, failureMessage } from "../src/provider-failover.ts";
import { applyCacheTtl, cacheRetentionFor, createAgentHost, supportsLongCacheTtl, withConsistentThinking, withoutThinkingMidToolRound } from "../src/agent-host.ts";
import { compareTraces, createFingerprinter } from "../src/request-fingerprint.ts";

const tool = { name: "say", description: "Say something.", parameters: { type: "object", properties: { text: { type: "string" } } } };
const tagged = (key: string, text: string) => `<${key}>\n${text}\n</${key}>`;
const system = (sections: Record<string, string | null>, extra: object = {}) => ({ role: "system", content: "", sections, timestamp: 1, ...extra });
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const OWNER = "o_ada";

/** A chat as pi stores it: a system message with the tools and sections, then rounds of an assistant tool call and its result. */
const first = system({ agent: tagged("agent", "You are Pim."), memory: tagged("memory", "- [1] likes tea") }, { toolsAdded: [tool] });
const memoryV2 = system({ memory: tagged("memory", "- [1] likes tea\n- [2] moved to Oslo") });
const person = { role: "user", content: "hello there", timestamp: 2 };
const round = (n: number, api = "anthropic-messages", provider = "anthropic", model = "claude-sonnet-5-5") => [
	{ role: "assistant", content: [{ type: "toolCall", id: `t${n}`, name: "say", arguments: { text: `round ${n}` } }], api, provider, model, providerThinkingLevel: "high", usage, stopReason: "toolUse", timestamp: 100 + n },
	{ role: "toolResult", toolCallId: `t${n}`, toolName: "say", content: [{ type: "text", text: `sent ${n}` }], isError: false, timestamp: 200 + n },
];
/** The harness writes a change of a section after the tool result the next request answers (here the first round's), so the patches sit there and the rounds after them follow. */
const chat = (rounds: number, ...patches: object[]) => [first, person, ...round(1), ...patches, ...Array.from({ length: rounds - 1 }, (_, i) => round(i + 2)).flat()];

const sse = (events: [string, object][]) => new Response(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const answer = (id: string) =>
	sse([
		["message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 4, output_tokens: 1 } } }],
		["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
		["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }],
		["content_block_stop", { type: "content_block_stop", index: 0 }],
		["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }],
		["message_stop", { type: "message_stop" }],
	]);

type Sent = { body: any; trace: any; message: any };
type Host = { models: any; model: any; send(messages: any[], options?: Record<string, unknown>): Promise<Sent> };

/** The host's own models, with the failover that watches every attempt, over a fetch that records the body and answers as the test says. */
async function rig(provider: string, id: string, env: NodeJS.ProcessEnv = {}, reply: (n: number) => Response = (n) => answer(`msg_${n}`)): Promise<Host & { bodies: any[] }> {
	// "neon" is a person's own endpoint that speaks Anthropic's Messages API, "gw" one that speaks OpenAI's chat API.
	const own = { neon: { name: "Neon", url: "https://neon.example.test/v1", api: "anthropic-messages" }, gw: { name: "Gateway", url: "https://gw.example.test/v1" } }[provider as "neon" | "gw"];
	const providers = own ? [{ id: provider, kind: "openai_compatible", config: { ...own, models: [{ id }] }, secret: null }] : [];
	const db = { read: async (_owner: string, sql: string) => (sql.includes("runner_providers") ? { rows: [{ p: providers }] } : { rows: [] }) } as unknown as RuntimeDb;
	const host = createAgentHost({ db, env });
	const models = (await host.harnessOptions({ ownerId: OWNER, partitionId: "p1" } as never)).models as any;
	const model = models.getModel(provider, id);
	const bodies: any[] = [];
	return {
		models,
		model,
		bodies,
		async send(messages, options = {}) {
			const fetcher = async (_url: unknown, init?: RequestInit) => (bodies.push(JSON.parse(String(init?.body))), reply(bodies.length));
			const message = await models.stream(model, { messages }, { apiKey: "k", maxRetries: 0, fetch: fetcher, ...options }).result();
			// The failover leaves its record just after the answer's last event, which the caller sees first.
			await new Promise((resolve) => setImmediate(resolve));
			const kept = takeCall(OWNER, message);
			return { body: bodies[bodies.length - 1], trace: kept?.cacheTrace, message };
		},
	};
}

/**
 * Anthropic's prompt cache as its documentation states it, applied to a request body: a prefix is written at each cache breakpoint (the tools, then the system prompt, then the messages,
 * each block in order, `cache_control` not part of what is cached), and a request reads the longest earlier-written prefix that ends within 20 blocks before one of its own breakpoints.
 * Returns how many leading blocks were read, how many the request has, how many lead up to its last breakpoint, and how many bytes follow the blocks read. Independent of the fingerprint: it works on the wire body alone.
 */
function cacheModel() {
	const written = new Set<string>();
	return (body: any) => {
		const blocks: { text: string; marked: boolean }[] = [];
		const add = (value: any) => blocks.push({ text: JSON.stringify(value, (k, v) => (k === "cache_control" ? undefined : v)), marked: !!value?.cache_control });
		for (const t of body.tools ?? []) add(t);
		for (const s of body.system ?? []) add(s);
		for (const m of body.messages ?? []) {
			const content = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
			// A message with no blocks (the effort markers) is still bytes of the prefix.
			if (content.length === 0) add({ role: m.role, ...m });
			for (const block of content) add({ role: m.role, ...block, cache_control: block.cache_control });
		}
		const prefix: string[] = [];
		const hash = createHash("sha256");
		for (const block of blocks) prefix.push((hash.update(block.text), hash.copy().digest("hex")));
		let read = 0;
		blocks.forEach((block, at) => {
			if (!block.marked) return;
			for (let q = at; q >= Math.max(0, at - 19); q--) if (written.has(prefix[q]!)) return void (read = Math.max(read, q + 1));
		});
		blocks.forEach((block, at) => block.marked && written.add(prefix[at]!));
		// What the provider bills at the full input rate: the bytes of the blocks after the ones it read.
		const uncachedBytes = blocks.slice(read).reduce((n, block) => n + block.text.length, 0);
		return { read, total: blocks.length, marked: blocks.findLastIndex((block) => block.marked) + 1, uncachedBytes };
	};
}

describe("what is recorded of a request", () => {
	it("is taken from the body the Anthropic adapter really sends, hashes only", async () => {
		const r = await rig("anthropic", "claude-sonnet-5-5");
		const image = { role: "user", content: [{ type: "text", text: "see this" }, { type: "image", data: "AAAASECRETIMAGEBYTES", mimeType: "image/png" }], timestamp: 3 };
		const { body, trace } = await r.send([...chat(2), image]);
		expect(trace).toMatchObject({ v: 2, counts: { tools: 2, system: 1, messages: body.messages.length }, breakpoints: [{ in: "tools", index: 0 }, { in: "system", index: 0 }, { in: "messages" }] });
		expect(trace.tail.roles).toMatch(/^[uats]+$/);
		// Nothing a person or an agent wrote, no key and no signature, is in it: only hex, counts, role letters and the names of the request's settings.
		const text = JSON.stringify(trace);
		for (const secret of ["hello there", "Pim", "likes tea", "say", "sent 1", "see this", "SECRETIMAGEBYTES", "claude", "ephemeral"]) expect(text).not.toContain(secret);
		expect(Object.keys(trace.settingKeys)).toEqual(expect.arrayContaining(["model", "max_tokens", "thinking", "output_config"]));
		expect(text.length).toBeLessThan(2_000);
	});

	it("is kept for a call that was fast and succeeded, and for one that failed", async () => {
		const ok = await rig("anthropic", "claude-sonnet-5-5");
		const fast = await ok.send(chat(1));
		expect(fast.message.stopReason).toBe("stop");
		expect(fast.trace).toMatchObject({ v: 2, counts: { messages: expect.any(Number) } });
		const bad = await rig("anthropic", "claude-sonnet-5-5", {}, () => new Response("{}", { status: 400 }));
		const failed = await bad.send(chat(1));
		expect(failed.message.stopReason).toBe("error");
		expect(failed.trace.messages).toBe(fast.trace.messages);
	});
});

describe("a provider that is not Anthropic", () => {
	it("is traced from its own body shape: OpenAI's chat API has no system field and no markers", async () => {
		const r = await rig("gw", "m-chat");
		const { body, trace } = await r.send(chat(2, memoryV2));
		expect(trace).toMatchObject({ system: null, counts: { tools: 1, messages: body.messages.length }, breakpoints: [] });
		expect(JSON.stringify(trace)).not.toContain("likes tea");
	});
});

describe("the attempts of one request", () => {
	it("each keep the trace of the body they sent, so a fallback is told apart from the model it replaced", async () => {
		const bodyOf = (model: string) => ({ model, system: [{ type: "text", text: `for ${model}`, cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "hi" }] });
		const models: any = {
			getModel: (provider: string, id: string) => ({ provider, id, api: "anthropic-messages" }),
			getAuth: async () => ({}),
			stream(model: any, _context: unknown, options: any) {
				const out = createAssistantMessageEventStream();
				void (async () => {
					await options.onPayload(bodyOf(model.id), model);
					const message: any = failureMessage(model, "529 overloaded", "error", 5);
					if (model.id !== "down") Object.assign(message, { stopReason: "stop", content: [{ type: "text", text: "ok" }], errorMessage: undefined });
					if (model.id === "down") out.push({ type: "error", reason: "error", error: message } as never);
					else (out.push({ type: "done", reason: "stop", message } as never), out.end(message));
				})();
				return out;
			},
		};
		const failover = createFailover({ now: () => 5, fingerprint: (owner) => createFingerprinter({}, owner) });
		failover.setChain(OWNER, { provider: "anthropic", id: "down" }, [{ provider: "anthropic", id: "down" }, { provider: "anthropic", id: "up" }]);
		const message = await failover.wrap(models, OWNER).stream({ provider: "anthropic", id: "down", api: "anthropic-messages" } as never, { messages: [{ role: "user", content: "hi", timestamp: 1 }] } as never, { apiKey: "k" } as never).result();
		await new Promise((resolve) => setImmediate(resolve));
		const kept = takeCall(OWNER, message)!;
		const [failed] = kept.failures;
		expect(message.model).toBe("up");
		expect(failed).toMatchObject({ model: "down", detail: { stopReason: "error" } });
		const mine = createFingerprinter({}, OWNER);
		expect(failed!.detail.cacheTrace).toEqual(mine(bodyOf("down")));
		expect(kept.cacheTrace).toEqual(mine(bodyOf("up")));
		expect(kept.cacheTrace!.system).not.toBe(failed!.detail.cacheTrace!.system);
	});

	it("keep the trace of the body that was sent last when the adapter builds it again", () => {
		const fingerprint = createFingerprinter({}, OWNER);
		const attempt = trackAttempt({ api: "anthropic-messages" }, { messages: [] }, {}, () => 1, fingerprint);
		void attempt.options.onPayload({ model: "m", messages: [{ role: "user", content: "first" }] }, {});
		void attempt.options.onPayload({ model: "m", messages: [{ role: "user", content: "second" }] }, {});
		expect(attempt.finish({ stopReason: "stop" }).cacheTrace).toEqual(fingerprint({ model: "m", messages: [{ role: "user", content: "second" }] }));
	});
});

describe("comparing consecutive requests", () => {
	const settle = async (r: Host, ...requests: any[][]) => {
		const out: Sent[] = [];
		for (const messages of requests) out.push(await r.send(messages));
		return out;
	};

	it("says which section changed first, and where the shared messages end", async () => {
		const r = await rig("anthropic", "claude-sonnet-5-5");
		const [base, grown, edited, retooled, rewritten, resized] = (await settle(
			r,
			chat(3),
			chat(4),
			// The result of the first round of tools is different: everything before it is shared.
			chat(3).map((m: any) => (m.toolCallId === "t1" ? { ...m, content: [{ type: "text", text: "changed" }] } : m)),
			[{ ...first, toolsAdded: [{ ...tool, description: "Say something else." }] }, ...chat(3).slice(1)],
			[{ ...first, sections: { ...first.sections, agent: tagged("agent", "You are someone else.") } }, ...chat(3).slice(1)],
			chat(3),
		)) as [Sent, Sent, Sent, Sent, Sent, Sent];
		const at = base.body.messages.findIndex((m: any) => JSON.stringify(m).includes("sent 1"));
		const diff = (a: Sent, b: Sent) => compareTraces(a.trace, b.trace) as any;
		expect(diff(base, grown)).toMatchObject({ firstChange: "none", sharedMessages: base.body.messages.length, window: 1, addedMessages: 3 });
		expect(diff(base, edited)).toMatchObject({ firstChange: "messages", sharedMessages: at });
		expect(diff(base, retooled)).toMatchObject({ firstChange: "tools" });
		expect(diff(base, rewritten)).toMatchObject({ firstChange: "system" });
		expect(diff(base, resized)).toMatchObject({ firstChange: "none", settings: [], sharedMessages: base.body.messages.length });
		// A setting that differs is named.
		const lower = await r.send(chat(3), { maxTokens: 1000 });
		expect(diff(base, lower)).toMatchObject({ firstChange: "none", settings: ["max_tokens"] });
	});

	it("does not count where the cache markers are, or how long they last", async () => {
		const r = await rig("anthropic", "claude-sonnet-5-5");
		const short = await r.send(chat(2));
		const long = await r.send(chat(2), { cacheRetention: "long" });
		expect(JSON.stringify(long.body)).toContain('"ttl":"1h"');
		expect(JSON.stringify(short.body)).not.toContain('"ttl"');
		const { breakpoints: _a, ...one } = short.trace;
		const { breakpoints: _b, ...two } = long.trace;
		expect(two).toEqual(one);
		expect(long.trace.breakpoints).toEqual(short.trace.breakpoints);
	});

	it("is the same for the same owner and secret, and never for another owner", () => {
		const body = { model: "m", system: [{ type: "text", text: "s" }], messages: [{ role: "user", content: "hi" }] };
		const env = { PIM_INGRESS_SECRET: "a secret" };
		expect(createFingerprinter(env, "o_ada")(body)).toEqual(createFingerprinter(env, "o_ada")(body));
		const other = createFingerprinter(env, "o_bob")(body)!;
		const mine = createFingerprinter(env, "o_ada")(body)!;
		expect(other.key).not.toBe(mine.key);
		for (const field of ["system", "settings", "head", "messages"] as const) expect(other[field]).not.toBe(mine[field]);
		expect(compareTraces(mine, other)).toMatchObject({ comparable: false });
		expect(compareTraces(mine, createFingerprinter({ PIM_INGRESS_SECRET: "another" }, "o_ada")(body)!)).toMatchObject({ comparable: false });
	});

	it("stays small however long the chat is, and still finds where two long chats part", () => {
		const fingerprint = createFingerprinter({}, "o_ada");
		const long = (n: number, edit = -1) => ({ model: "m", messages: Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: i === edit ? "edited" : `message ${i}` })) });
		const a = fingerprint(long(5000))!;
		const b = fingerprint(long(5000, 3001))!;
		expect(a.stride).toBe(8);
		expect(a.chain.length).toBeLessThanOrEqual(1024 * 4);
		expect(JSON.stringify(a).length).toBeLessThan(6_000);
		expect(compareTraces(a, b)).toMatchObject({ firstChange: "messages", window: 8, sharedMessages: 3000 });
		// A trace of a short chat against one of a long chat that continues it.
		expect(compareTraces(fingerprint(long(40))!, fingerprint(long(41))!)).toMatchObject({ firstChange: "none", sharedMessages: 40 });
	});

	it("does not say a breakpoint survived when the traces cannot tell, or when its message is gone", () => {
		const fingerprint = createFingerprinter({}, "o_ada");
		const mark = { cache_control: { type: "ephemeral" } };
		const body = (messages: any[]) => ({ model: "m", messages });
		const text = (t: string, marked = false) => ({ type: "text", text: t, ...(marked ? mark : {}) });
		const user = (...blocks: any[]) => ({ role: "user", content: blocks });
		const earlier = fingerprint(body([user(text("one")), user(text("two")), user(text("history", true), text("old suffix"))]))!;
		const at = (later: any[]) => (compareTraces(earlier, fingerprint(body(later))!) as any).breakpoints[0].stillThere;
		// The breakpoint is inside the last message, which keeps its first block and changes the rest: the traces hold messages whole, so they cannot say; never "true".
		expect(at([user(text("one")), user(text("two")), user(text("history"), text("new suffix")), user(text("more"))])).toBeNull();
		// Something before the message changed: it is gone.
		expect(at([user(text("ONE")), user(text("two")), user(text("history"), text("old suffix"))])).toBe(false);
		// The message with the same blocks is still there.
		expect(at([user(text("one")), user(text("two")), user(text("history"), text("old suffix")), user(text("next"))])).toBe(true);
		// The later history is shorter: the message the breakpoint was on is gone, and the request is told so.
		const shorter = compareTraces(earlier, fingerprint(body([user(text("one")), user(text("two"))]))!) as any;
		expect(shorter).toMatchObject({ firstChange: "truncated", sharedMessages: 2, addedMessages: 0 });
		expect(shorter.breakpoints[0].stillThere).toBe(false);
	});

	it("is conservative where a long chat's thinned chain cannot see", () => {
		const fingerprint = createFingerprinter({}, "o_ada");
		const long = (n: number, edit = -1, marked = -1) => ({ model: "m", messages: Array.from({ length: n }, (_, i) => ({ role: "user", content: [{ type: "text", text: i === edit ? "edited" : `message ${i}`, ...(i === marked ? { cache_control: { type: "ephemeral" } } : {}) }] })) });
		const a = fingerprint(long(5003, -1, 5001))!;
		expect(a.stride).toBe(8);
		// The same length with its last message changed differs, though no checkpoint is at the end.
		expect(compareTraces(a, fingerprint(long(5003, 5002))!)).toMatchObject({ firstChange: "messages" });
		// A longer chat whose last messages were changed in the part the chain does not reach: nothing seen differs, but "none" would be a claim the traces cannot make.
		const longer = compareTraces(a, fingerprint(long(5010, 5002))!) as any;
		expect(longer.firstChange).toBe("unknown");
		expect(longer.breakpoints[0].stillThere).toBeNull();
		// A shorter later chat is truncated, and the breakpoint beyond its end is gone.
		const shorter = compareTraces(a, fingerprint(long(4000))!) as any;
		expect(shorter).toMatchObject({ firstChange: "truncated" });
		expect(shorter.breakpoints[0].stillThere).toBe(false);
	});

	it("never throws or names content when a body cannot be read", () => {
		const fingerprint = createFingerprinter({}, "o_ada");
		const loop: any = { messages: [{ role: "user", content: "my private note" }] };
		loop.messages[0].self = loop;
		expect(fingerprint(loop)).toBeUndefined();
		expect(fingerprint({ messages: [{ role: "user", content: 10n }] })).toBeUndefined();
		expect(fingerprint(null)).toBeUndefined();
		expect(fingerprint("text")).toBeUndefined();
		// A body the code does not know still gets a trace; OpenAI's chat shape has its system prompt as the first message.
		expect(fingerprint({ model: "gpt", messages: [{ role: "system", content: "s" }, { role: "user", content: "u" }], tools: [{ type: "function" }] })).toMatchObject({ system: null, counts: { tools: 1, messages: 2 }, breakpoints: [] });
	});
});

describe("the cache across the tool rounds of one chat", () => {
	/** What the provider's cache reads of each request of a chat that grows by a tool round every time: [blocks read, blocks sent]. */
	const run = async (provider: string, id: string, patches: object[], rounds = [1, 2, 3, 4], options: Record<string, unknown> = {}) => {
		const r = await rig(provider, id);
		const cache = cacheModel();
		const out: { read: number; total: number; marked: number; trace: any; body: any }[] = [];
		for (const n of rounds) {
			const sent = await r.send(chat(n, ...patches), options);
			out.push({ ...cache(sent.body), trace: sent.trace, body: sent.body });
		}
		return out;
	};
	// What every request reads when nothing of the history is reused: its tools and its system prompt.
	const headOf = (body: any) => (body.tools?.length ?? 0) + (body.system?.length ?? 0);
	const models = [["anthropic", "claude-sonnet-5-5"], ["neon", "claude-sonnet-5-5"]] as const;

	for (const [provider, id] of models) {
		it(`reads the whole earlier history on ${provider}/${id} when nothing changes mid-chat`, async () => {
			const calls = await run(provider, id, []);
			for (const [i, call] of calls.entries()) if (i > 0) expect(call.read).toBe(calls[i - 1]!.marked);
		});

		it(`reads the earlier history on ${provider}/${id} when a memory has changed, as when nothing has`, async () => {
			// The context update is part of the history from where it was stored, so each request's write, the last message included, is what the next one starts with.
			const calls = await run(provider, id, [memoryV2]);
			for (const [i, call] of calls.entries()) {
				const wire = JSON.stringify(call.body.messages);
				expect(wire.split("[Context update]").length - 1).toBe(1);
				expect(JSON.stringify(call.body).split('"cache_control"').length - 1).toBeLessThanOrEqual(4);
				// The last breakpoint is on the last block of the history (only the empty effort marker follows it): the newest message, however long ago the update was.
				expect(call.total - call.marked).toBeLessThanOrEqual(1);
				if (i > 0) expect(call.read).toBe(calls[i - 1]!.marked);
			}
			const [one, two] = calls;
			// The whole first request, the update in it, is the shared prefix, and its breakpoint lies on the second.
			expect(compareTraces(one!.trace, two!.trace)).toMatchObject({ breakpoints: [{ stillThere: true }, { stillThere: true }, { in: "messages", stillThere: true }] });
		});

		it(`still reads it on ${provider}/${id} when the update itself changes between requests`, async () => {
			const r = await rig(provider, id);
			const cache = cacheModel();
			const memoryV3 = system({ memory: tagged("memory", "- [1] likes tea\n- [3] has a dog") });
			let before: ReturnType<typeof cache> | undefined;
			// Each change is stored where it was first seen: the first after round 1, the second after round 2.
			const history = (n: number) => [first, person, ...round(1), memoryV2, ...round(2), ...(n >= 3 ? [memoryV3, ...round(3)] : []), ...(n >= 4 ? round(4) : [])];
			for (const n of [2, 3, 4]) {
				const now = cache((await r.send(history(n))).body);
				if (before) expect(now.read).toBe(before.marked);
				before = now;
			}
		});
	}

	it("bills only the new messages of each call, with sections as large as a real chat's changing mid-chat", async () => {
		const r = await rig("anthropic", "claude-sonnet-5-5");
		const cache = cacheModel();
		// About 57 KB of memory, the size the section reaches in a long-lived space.
		const lines = (label: string, n: number) => Array.from({ length: n }, (_, i) => `- [${i}] ${label} ${"x".repeat(150)}`).join("\n");
		const big = (n: number) => system({ memory: tagged("memory", lines("memory", 350 + n)) });
		const section = big(0).sections.memory!.length;
		const base = [system({ agent: tagged("agent", "You are Pim."), memory: tagged("memory", lines("memory", 350)) }, { toolsAdded: [tool] }), person, ...round(1)];
		// Round 1 is answered with the sections as they began; a change lands before round 2 and another before round 4.
		const calls = [
			base,
			[...base, big(1), ...round(2)],
			[...base, big(1), ...round(2), ...round(3)],
			[...base, big(1), ...round(2), ...round(3), big(2), ...round(4)],
			[...base, big(1), ...round(2), ...round(3), big(2), ...round(4), ...round(5)],
		];
		const bills: number[] = [];
		for (const messages of calls) bills.push(cache((await r.send(messages)).body).uncachedBytes);
		// A call's uncached tail is the messages added since the one before (a tool round, and a change when one landed), never the sections again.
		const [, afterFirstChange, nextRound, afterSecondChange, lastRound] = bills as [number, number, number, number, number];
		expect(section).toBeGreaterThan(50_000);
		expect(afterFirstChange).toBeGreaterThan(section);
		expect(afterFirstChange).toBeLessThan(section + 2_000);
		expect(nextRound).toBeLessThan(1_000);
		expect(afterSecondChange).toBeGreaterThan(section);
		expect(afterSecondChange).toBeLessThan(section + 2_000);
		expect(lastRound).toBeLessThan(1_000);
	});

	it("does not depend on the effort a request asks for", async () => {
		const r = await rig("anthropic", "claude-sonnet-5-5");
		const cache = cacheModel();
		const one = await r.send(chat(2), { effort: "low" });
		const first = cache(one.body);
		// The effort of the earlier answers is stored with them; only the marker after the last message follows the request's, and it comes after the breakpoint.
		const two = await r.send(chat(3), { effort: "high" });
		expect(cache(two.body).read).toBe(first.marked);
		expect(two.trace.settings).toBe(one.trace.settings);
	});
});

describe("thinking settings through a tool round", () => {
	const options = { reasoning: "high", thinkingEnabled: true, maxTokens: 1000 };
	const toolRound = (blocks: unknown[]) => ({
		messages: [person, { role: "assistant", content: blocks, api: "anthropic-messages", provider: "neon", model: "claude-sonnet-5-5", usage, stopReason: "toolUse", timestamp: 5 }, { role: "toolResult", toolCallId: "t1", toolName: "say", content: [{ type: "text", text: "sent 1" }], isError: false, timestamp: 6 }],
	});
	const call = { type: "toolCall", id: "t1", name: "say", arguments: { text: "round 1" } };

	it("keeps the chosen settings when the round's answer has no thinking block, or a signed one", () => {
		expect(withoutThinkingMidToolRound(toolRound([call]), options)).toBe(options);
		expect(withoutThinkingMidToolRound(toolRound([{ type: "thinking", thinking: "a thought", thinkingSignature: "sig" }, call]), options)).toBe(options);
		expect(withoutThinkingMidToolRound(toolRound([{ type: "thinking", thinking: "a thought", redacted: true }, call]), options)).toBe(options);
		// A blank thinking block is left out of every history, so it changes nothing either.
		expect(withoutThinkingMidToolRound(toolRound([{ type: "thinking", thinking: "  " }, call]), options)).toBe(options);
	});

	it("leaves an unsigned thinking block out of the history and keeps the settings with it", () => {
		const consistent = withConsistentThinking(toolRound([{ type: "thinking", thinking: "a thought" }, call]), options);
		expect(consistent.options).toBe(options);
		expect(JSON.stringify(consistent.context)).not.toContain("a thought");
		const signed = withConsistentThinking(toolRound([{ type: "thinking", thinking: "a thought", thinkingSignature: "sig" }, call]), options);
		expect(signed.context).toBe(signed.context);
		expect(JSON.stringify(signed.context)).toContain("a thought");
	});

	it("takes the thinking options off only for a starter whose unsigned thinking is still there to be sent back", () => {
		const stripped = withoutThinkingMidToolRound(toolRound([{ type: "thinking", thinking: "a thought" }, call]), options);
		expect(stripped).toEqual({ maxTokens: 1000 });
	});

	it("leaves a request that is not continuing a tool round alone", () => {
		expect(withoutThinkingMidToolRound({ messages: [person] }, options)).toBe(options);
		expect(withoutThinkingMidToolRound(toolRound([call]).messages.length === 3 ? { messages: [person, { role: "assistant", content: [call], stopReason: "stop", timestamp: 5 }] } : toolRound([call]), options)).toBe(options);
	});

	it("sends the same thinking on the wire after an unsigned-thinking round, so the warm prefix stays readable", async () => {
		const r = await rig("neon", "claude-sonnet-5-5");
		const cache = cacheModel();
		const sendSimple = async (messages: any[]) => {
			const fetcher = async (_url: unknown, init?: RequestInit) => (r.bodies.push(JSON.parse(String(init?.body))), answer(`msg_${r.bodies.length}`));
			const message = await r.models.streamSimple(r.model, { messages }, { apiKey: "k", maxRetries: 0, reasoning: "high", fetch: fetcher }).result();
			await new Promise((resolve) => setImmediate(resolve));
			return { body: r.bodies[r.bodies.length - 1], message };
		};
		const base = [first, person, ...round(1)];
		const one = await sendSimple(base);
		const firstMarked = cache(one.body).marked;
		expect(one.body.thinking).toBeDefined();
		// The same round, except its answer carried a thinking block with no signature (as a restored or switched-model history can).
		const unsigned = [first, person, { ...round(1)[0]!, content: [{ type: "thinking", thinking: "secret thought" }, ...round(1)[0]!.content] }, ...round(1).slice(1)];
		const two = await sendSimple(unsigned);
		// The settings did not flip: thinking is still asked for, and the unsigned block itself is not sent back.
		expect(two.body.thinking).toEqual(one.body.thinking);
		expect(two.body.output_config).toEqual(one.body.output_config);
		expect(JSON.stringify(two.body.messages)).not.toContain("secret thought");
		// The unchanged warm prefix is read whole, with only the tail written: a tool round's tail, not a full rewrite.
		expect(cache(two.body).read).toBe(firstMarked);
	});
});

describe("cache retention by workload", () => {
	it("is an hour for a person's main chats and five minutes for rapid work, unless the person chose", () => {
		expect(cacheRetentionFor(null, false)).toBe("long");
		expect(cacheRetentionFor("auto", false)).toBe("long");
		expect(cacheRetentionFor(null, true)).toBe("short");
		expect(cacheRetentionFor("auto", true)).toBe("short");
		expect(cacheRetentionFor("long", true)).toBe("long");
		expect(cacheRetentionFor("short", false)).toBe("short");
	});

	it("marks only the documented breakpoints, leaving tool and user data byte-identical", () => {
		const body: any = {
			tools: [{ name: "say", cache_control: { type: "ephemeral" }, input_schema: { type: "object", properties: { example: { cache_control: { type: "ephemeral" } } }, default: { cache_control: { type: "ephemeral" } } } }],
			system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
			messages: [
				{ role: "user", content: [{ type: "text", text: "{\"cache_control\":{\"type\":\"ephemeral\"}}", cache_control: { type: "ephemeral" } }] },
				{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "say", cache_control: { type: "ephemeral" }, input: { cache_control: { type: "ephemeral" }, note: "keep" } }] },
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", cache_control: { type: "ephemeral" }, content: [{ type: "text", text: "ok", cache_control: { type: "ephemeral" } }] }] },
			],
		};
		const before = structuredClone(body);
		applyCacheTtl(body, "long");
		// The breakpoints themselves now carry the hour.
		expect(body.tools[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
		expect(body.system[0].cache_control.ttl).toBe("1h");
		expect(body.messages[0].content[0].cache_control.ttl).toBe("1h");
		expect(body.messages[1].content[0].cache_control.ttl).toBe("1h");
		expect(body.messages[2].content[0].cache_control.ttl).toBe("1h");
		// Everything inside a breakpoint is somebody else's data and is untouched, byte for byte.
		expect(JSON.stringify(body.tools[0].input_schema)).toBe(JSON.stringify(before.tools[0].input_schema));
		expect(body.messages[0].content[0].text).toBe(before.messages[0].content[0].text);
		expect(JSON.stringify(body.messages[1].content[0].input)).toBe(JSON.stringify(before.messages[1].content[0].input));
		expect(JSON.stringify(body.messages[2].content[0].content)).toBe(JSON.stringify(before.messages[2].content[0].content));
	});

	it("takes 1-hour retention only on routes known to support it, never from the transport shape alone", () => {
		const route = (extra: Record<string, unknown>) => ({ api: "anthropic-messages", id: "claude-sonnet-5-5", ...extra });
		// Anthropic's own route, by its provider or its endpoint.
		expect(supportsLongCacheTtl(route({ provider: "anthropic", baseUrl: "https://api.anthropic.com" }))).toBe(true);
		expect(supportsLongCacheTtl(route({ provider: "own:gw", baseUrl: "https://api.anthropic.com" }))).toBe(true);
		// An explicit declaration on the model, as pi-ai's compat flag carries one.
		expect(supportsLongCacheTtl(route({ provider: "gateway", baseUrl: "https://gw.test", compat: { supportsLongCacheRetention: true } }))).toBe(true);
		// An explicit refusal wins over every other signal.
		expect(supportsLongCacheTtl(route({ provider: "anthropic", baseUrl: "https://api.anthropic.com", compat: { supportsLongCacheRetention: false } }))).toBe(false);
		// A gateway or custom endpoint speaking the Anthropic shape, with a Claude model and no declaration: unknown, so nothing new is sent.
		expect(supportsLongCacheTtl(route({ provider: "gateway", baseUrl: "https://gw.test" }))).toBe(false);
		expect(supportsLongCacheTtl(route({ provider: "own:gemini-gw", baseUrl: "https://gw.test/v1" }))).toBe(false);
		// Another transport altogether, and no model at all.
		expect(supportsLongCacheTtl({ api: "openai-completions", provider: "anthropic", compat: { supportsLongCacheRetention: true } })).toBe(false);
		expect(supportsLongCacheTtl({ api: "anthropic-messages" })).toBe(false);
		expect(supportsLongCacheTtl(null)).toBe(false);
	});

	it("marks every breakpoint of an Anthropic body at 1 hour, and leaves a short body as it was", () => {
		const body = {
			tools: [{ name: "say", cache_control: { type: "ephemeral" } }],
			system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
			messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
		};
		const long = applyCacheTtl(structuredClone(body), "long");
		expect(JSON.stringify(long).match(/"ttl":"1h"/g)).toHaveLength(3);
		expect(applyCacheTtl(structuredClone(body), "short")).toEqual(body);
		expect(applyCacheTtl(null, "long")).toBeNull();
	});
});
