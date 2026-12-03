// Contract test for the Amp internal-API client against recorded fixtures
// (packages/coding/test/support/amp-internal, shapes verified live, tokens redacted).
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { AmpCancelError, AmpHttpOrbClient, AMP_CLI_VERSION_LABEL, AMP_MAX_MESSAGE_CHARS, AMP_MAX_TOOL_OUTPUT_CHARS, AMP_MAX_TOOL_VALUE_CHARS, AMP_RIVET_PUBLIC_KEY, type AmpSocket, type AmpHttpOptions, type AmpHttpStore } from "../src/orb/amp-http";
import { runOrbClientConformanceSuite } from "../src/orb/conformance";
import { OrbAuthError, OrbLostError, OrbUnreachableError, OrbUnsupportedError } from "../src/orb/types";

class MemoryStore implements AmpHttpStore {
	values = new Map<string, unknown>();
	async get(key: string) { return structuredClone(this.values.get(key) ?? null); }
	async put(key: string, value: unknown) { this.values.set(key, structuredClone(value)); }
	async claim(key: string, value: unknown) {
		if (this.values.get(key)) return false;
		this.values.set(key, structuredClone(value));
		return true;
	}
}
declare global {
	interface ImportMeta {
		glob(patterns: string[], options: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
	}
}
const raw = import.meta.glob(["./support/amp-internal/*.json"], { query: "?raw", import: "default", eager: true });
const fixtureText = (name: string) => raw[`./support/amp-internal/${name}.json`]!;
const fx = (name: string) => JSON.parse(fixtureText(name)) as Record<string, any>;
const reply = (name: string, status = 200, headers = {}) => new Response(fixtureText(name), { status, headers: { "content-type": "application/json", ...headers } });
const json = (body: unknown, status = 200, headers = {}) => Response.json(body, { status, headers });
const start = { project: "https://github.com/acme/demo.git", prompt: "Fix it", mode: "openai/gpt-6.1-sol", title: null, idempotencyKey: "one" };
const TOKEN = "sgamp_saved";
const routes: Record<string, string> = { resolveProjectByRepositoryURLs: "resolve-project", createRemoteExecutorThread: "create-thread", getThreadTail: "tail-working", sendMessageToThread: "send-message", archiveThread: "archive" };
const methodOf = (init?: RequestInit) => JSON.parse(init?.body as string).method as string;

function fixture(options: Partial<AmpHttpOptions> = {}) {
	let created = 0;
	const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
		const method = methodOf(init);
		if (method === "listAgentModes") return json({ ok: true, result: [{ key: "openai/gpt-6.1-sol", pickerModel: { startsNewThreads: true } }] });
		if (method !== "createRemoteExecutorThread") return reply(routes[method]!);
		// The first thread is the recorded one; later ones get their own id, as Amp would give.
		const id = ++created === 1 ? "T-abc-1" : `T-abc-${created}`;
		return new Response(fixtureText("create-thread").replaceAll("T-abc-1", id));
	});
	const store = new MemoryStore();
	const client = new AmpHttpOrbClient({ store, token: async () => TOKEN, fetch: fetcher, ...options });
	return { client, fetcher, store };
}
const bodies = (fetcher: ReturnType<typeof fixture>["fetcher"]) => fetcher.mock.calls.map(([, init]) => JSON.parse(init?.body as string));

runOrbClientConformanceSuite("Amp internal API", () => fixture().client, { project: "acme/demo", stopHalts: false, cancellable: false });

describe("AmpHttpOrbClient contract", () => {
	afterEach(() => vi.restoreAllMocks());
	const logs = () => vi.spyOn(console, "warn").mockImplementation(() => {});

	it("never reserves a start whose token couldn't be read, but keeps the reservation once the request is sent", async () => {
		// The project is already known, so the first call to the API is the create itself, whose token is read after the claim.
		let broken = false;
		const overloaded = Object.assign(new Error("Durable Object is overloaded. Requests queued for too long."), { overloaded: true });
		const { client, fetcher, store } = fixture({ token: async () => { if (broken) throw overloaded; return TOKEN; } });
		await client.start({ ...start, idempotencyKey: "warm" });
		const before = fetcher.mock.calls.length;
		broken = true;
		await expect(client.start({ ...start, idempotencyKey: "two" })).rejects.toBe(overloaded);
		expect(fetcher.mock.calls.length).toBe(before);
		// Nothing was sent, so nothing is held against the key: the same key goes through once the token can be read.
		expect(store.values.get("amp:start:two")).toBeNull();
		broken = false;
		await expect(client.start({ ...start, idempotencyKey: "two" })).resolves.toMatchObject({ threadId: expect.any(String) });
		// A request that was sent and then lost still holds the key.
		const lost = fixture();
		await lost.client.start({ ...start, idempotencyKey: "warm" });
		lost.fetcher.mockRejectedValueOnce(new TypeError("fetch failed"));
		logs();
		await expect(lost.client.start({ ...start, idempotencyKey: "three" })).rejects.toBeInstanceOf(OrbUnreachableError);
		expect(lost.store.values.get("amp:start:three")).toMatchObject({ pending: true });
	});

	it("declares steer and stop (archive) but no usage", async () => {
		const { client } = fixture();
		expect(client.capabilities()).toEqual({ steer: true, stop: true, cancel: true, usage: false });
		await expect(client.usage("T")).rejects.toBeInstanceOf(OrbUnsupportedError);
	});

	it("calls the global fetch without the client as `this` when none is injected", async () => {
		const original = globalThis.fetch;
		const stub = vi.fn(function (this: unknown, _url: unknown, init?: RequestInit) {
			if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
			return Promise.resolve(reply(routes[methodOf(init)]!));
		});
		globalThis.fetch = stub as unknown as typeof fetch;
		try {
			const client = new AmpHttpOrbClient({ store: new MemoryStore(), token: async () => TOKEN });
			await expect(client.start(start)).resolves.toMatchObject({ threadId: "T-abc-1" });
			expect(stub).toHaveBeenCalledTimes(2);
		} finally {
			globalThis.fetch = original;
		}
	});

	it("resolves the project, then creates the thread with exactly the documented request", async () => {
		const { client, fetcher, store } = fixture();
		const thread = await client.start({ ...start, mode: " openai/gpt-6.1-sol ", title: "ignored" });
		expect(thread).toEqual({ threadId: "T-abc-1", url: "https://ampcode.com/threads/T-abc-1" });
		expect(fetcher).toHaveBeenCalledTimes(2);
		const [[url1, init1], [url2, init2]] = fetcher.mock.calls as [[string, RequestInit], [string, RequestInit]];
		expect(url1).toBe("https://ampcode.com/api/internal?resolveProjectByRepositoryURLs");
		expect(url2).toBe("https://ampcode.com/api/internal?createRemoteExecutorThread");
		for (const init of [init1, init2]) {
			expect(init.method).toBe("POST");
			expect(init.redirect).toBe("manual");
			expect(init.signal).toBeInstanceOf(AbortSignal);
			expect(init.headers).toEqual({ Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" });
		}
		expect(JSON.parse(init1.body as string)).toEqual({ method: "resolveProjectByRepositoryURLs", params: { repositoryURLs: ["https://github.com/acme/demo"] } });
		expect(JSON.parse(init2.body as string)).toEqual({
			method: "createRemoteExecutorThread",
			params: { agentMode: "openai/gpt-6.1-sol", content: [{ type: "text", text: "Fix it" }], features: [], userState: { currentlyVisibleFiles: [], timeZone: "UTC" }, projectID: "P-1234", executeMode: true, threadMeta: { visibility: "private", sharedGroupIDs: [] } },
		});
		expect(await store.get("amp:start:one")).toEqual({ thread });
		expect(await store.get("amp:project:https://github.com/acme/demo")).toBe("P-1234");
	});

	it.each([undefined, null, "", "   ", " xhigh "])("sends reasoningEffort only for a non-empty effort (%j)", async (effort) => {
		const { client, fetcher } = fixture();
		await client.start({ ...start, effort });
		const params = bodies(fetcher).find((b) => b.method === "createRemoteExecutorThread").params;
		expect(params.agentMode).toBe("openai/gpt-6.1-sol");
		if (effort?.trim()) expect(params.reasoningEffort).toBe("xhigh");
		else expect(params).not.toHaveProperty("reasoningEffort");
		expect(bodies(fetcher).some((b) => b.method === "listAgentModes")).toBe(false);
	});

	it.each([null, "", "  "])("resolves Amp's new-thread default for mode %j, ahead of the first entry", async (mode) => {
		const { client, fetcher } = fixture();
		fetcher.mockImplementation(async (_url, init) => methodOf(init) === "listAgentModes"
			? json({ ok: true, result: [{ key: "first-model" }, { key: "openai/gpt-6.1-sol", pickerModel: { startsNewThreads: true } }] })
			: reply(routes[methodOf(init)]!));
		await client.start({ ...start, mode });
		expect(bodies(fetcher)).toEqual([
			{ method: "resolveProjectByRepositoryURLs", params: { repositoryURLs: ["https://github.com/acme/demo"] } },
			{ method: "listAgentModes", params: { client: "model-picker" } },
			{ method: "createRemoteExecutorThread", params: expect.objectContaining({ agentMode: "openai/gpt-6.1-sol" }) },
		]);
	});

	it("falls back to the first non-empty model key when none starts new threads", async () => {
		const { client, fetcher } = fixture();
		fetcher.mockImplementation(async (_url, init) => methodOf(init) === "listAgentModes"
			? json({ ok: true, result: [{ key: " " }, {}, { key: "custom-agent" }, { key: "other-model" }] })
			: reply(routes[methodOf(init)]!));
		await client.start({ ...start, mode: null });
		expect(bodies(fetcher).at(-1).params.agentMode).toBe("custom-agent");
	});

	it.each([{ modes: [] }, { modes: [{ key: " " }, { pickerModel: { startsNewThreads: true } }] }])("rejects an empty model list before reserving a start ($modes)", async ({ modes }) => {
		const { client, fetcher, store } = fixture();
		fetcher.mockImplementation(async (_url, init) => methodOf(init) === "listAgentModes"
			? json({ ok: true, result: modes })
			: reply(routes[methodOf(init)]!));
		await expect(client.start({ ...start, mode: null })).rejects.toMatchObject({ code: "orb_request", message: expect.stringContaining("Amp returned no model") });
		expect(store.values.has("amp:start:one")).toBe(false);
		expect(bodies(fetcher).some((b) => b.method === "createRemoteExecutorThread")).toBe(false);
		await expect(client.start(start)).resolves.toMatchObject({ threadId: "T-abc-1" });
	});

	it("accepts agent keys and caches the project in memory and the store", async () => {
		const { client, fetcher, store } = fixture();
		await client.start({ ...start, mode: "custom-agent" });
		await client.start({ ...start, idempotencyKey: "two" });
		expect(bodies(fetcher).map((b) => b.method)).toEqual(["resolveProjectByRepositoryURLs", "createRemoteExecutorThread", "createRemoteExecutorThread"]);
		expect(bodies(fetcher)[1].params.agentMode).toBe("custom-agent");
		// A new client (as after a DO restart) reads the stored project.
		const restarted = new AmpHttpOrbClient({ ...client.options });
		await restarted.start({ ...start, idempotencyKey: "three" });
		expect(fetcher).toHaveBeenCalledTimes(4);
		expect(store.values.get("amp:start:one")).toBeTruthy();
		// The saved handle is returned without any call.
		await restarted.start(start);
		expect(fetcher).toHaveBeenCalledTimes(4);
	});

	it("accepts namespace/name projects and honors a base URL override", async () => {
		const { client, fetcher } = fixture({ baseUrl: "https://amp.test/" });
		await client.start({ ...start, project: "acme/demo" });
		expect(fetcher.mock.calls[0]![0]).toBe("https://amp.test/api/internal?resolveProjectByRepositoryURLs");
		expect(bodies(fetcher)[0].params.repositoryURLs).toEqual(["https://github.com/acme/demo"]);
		await expect(client.start({ ...start, project: "nonsense", idempotencyKey: "x" })).rejects.toMatchObject({ code: "orb_request" });
	});

	it("never repeats an ambiguous create, even after restart or concurrent calls", async () => {
		const { client, fetcher } = fixture();
		fetcher.mockImplementation(async (_u, init) => {
			if (methodOf(init) === "resolveProjectByRepositoryURLs") return reply("resolve-project");
			throw new Error("network lost");
		});
		logs();
		const results = await Promise.allSettled([client.start(start), client.start(start)]);
		expect(results.every((r) => r.status === "rejected")).toBe(true);
		await expect(new AmpHttpOrbClient(client.options).start(start)).rejects.toMatchObject({ code: "orb_start_uncertain" });
		expect(bodies(fetcher).filter((b) => b.method === "createRemoteExecutorThread")).toHaveLength(1);
	});

	it("maps tail states: working -> working, idle -> idle after working was seen", async () => {
		let now = 0;
		const { client, fetcher } = fixture({ now: () => now });
		await client.start(start);
		fetcher.mockClear();
		fetcher.mockImplementation(async () => reply("tail-idle"));
		// idle straight after creation is not trusted yet
		expect((await client.state("T-abc-1")).state).toBe("working");
		fetcher.mockImplementation(async () => reply("tail-working"));
		expect(await client.state("T-abc-1")).toEqual({ state: "working", lastEventAt: Date.parse("2026-01-01T00:00:05Z") });
		fetcher.mockImplementation(async () => reply("tail-idle"));
		expect((await client.state("T-abc-1")).state).toBe("idle");
		expect(bodies(fetcher)[0]).toEqual({ method: "getThreadTail", params: { thread: "T-abc-1", limit: 1 } });
		expect(fetcher.mock.calls[0]![0]).toBe("https://ampcode.com/api/internal?getThreadTail");
	});

	it("allows idle after the creation grace period, waits two minutes on errors, treats unknown states as working", async () => {
		let now = 0;
		const { client, fetcher } = fixture({ now: () => now });
		const warn = logs();
		await client.start(start);
		const state = async (value?: string) => {
			fetcher.mockImplementation(async () => json({ ok: true, result: { thread: { data: { meta: value ? { lastKnownAgentState: { state: value } } : {} } }, messages: [] } }));
			return (await client.state("T-abc-1")).state;
		};
		expect(await state()).toBe("working");
		expect(await state("surprising")).toBe("working");
		expect(warn.mock.calls.join("\n")).toContain("amp_http_unknown_state");
		expect(await state("awaiting_approval")).toBe("awaiting_approval");
		expect(await state("error")).toBe("working");
		now = 120_000;
		expect(await state("error")).toBe("error");
		expect(await state("idle")).toBe("idle");
	});

	it.each(["streaming", "tool_use", "running_tools"])("treats %s as an active turn: a later idle ends it at once, with no unknown-state warning", async (value) => {
		const { client, fetcher } = fixture({ now: () => 0 });
		const warn = logs();
		await client.start(start);
		const tail = (state: string) => fetcher.mockImplementation(async () => json({ ok: true, result: { thread: { data: { meta: { lastKnownAgentState: { state } } } }, messages: [] } }));
		tail(value);
		expect((await client.state("T-abc-1")).state).toBe("working");
		// With no clock movement, only a seen working state lets this idle count (otherwise it waits out the 60s grace period).
		tail("idle");
		expect((await client.state("T-abc-1")).state).toBe("idle");
		await expect(client.readThread("T-abc-1")).resolves.toMatchObject({ state: "idle" });
		tail(value);
		await expect(client.readThread("T-abc-1")).resolves.toMatchObject({ state: "working" });
		expect(warn.mock.calls.join("\n")).not.toContain("amp_http_unknown_state");
	});

	it("still warns about a state it does not know, and treats it as working", async () => {
		const { client, fetcher } = fixture({ now: () => 0 });
		const warn = logs();
		await client.start(start);
		fetcher.mockImplementation(async () => json({ ok: true, result: { thread: { data: { meta: { lastKnownAgentState: { state: "thinking_hard" } } } }, messages: [] } }));
		expect((await client.state("T-abc-1")).state).toBe("working");
		expect(warn.mock.calls.join("\n")).toContain("amp_http_unknown_state");
		// An unknown state is not a sighting of work: idle still waits for the grace period.
		fetcher.mockImplementation(async () => reply("tail-idle"));
		expect((await client.state("T-abc-1")).state).toBe("working");
	});

	it("maps tool_use and tool_result blocks to tool calls and outputs", async () => {
		const { client, fetcher } = fixture();
		fetcher.mockImplementation(async () => reply("tail-tools"));
		const all = await client.messages("T-abc-1");
		expect(all[1]!.text).toBe("Reading.");
		// What the agent reasoned is kept apart from its words, in the order it came.
		expect(all[1]!.parts).toEqual([
			{ type: "thinking", text: "hmm" },
			{ type: "text", text: "Reading." },
			{ type: "toolCall", id: "toolu_1", name: "Read", arguments: { path: "a.ts" } },
			{ type: "toolCall", id: "toolu_2", name: "Bash", arguments: { cmd: "echo hi" } },
			{ type: "toolCall", id: "toolu_3", name: "edit_file", arguments: { path: "a.ts", new_str: "LONG" } },
		]);
		expect(all[2]!.parts).toEqual([
			{ type: "toolResult", id: "toolu_1", name: "Read", text: "const a = 1;", isError: false },
			{ type: "toolResult", id: "toolu_2", name: "Bash", text: "hi\n", isError: false },
			{ type: "toolResult", id: "toolu_3", name: "edit_file", text: "old_str not found", isError: true },
		]);
		expect(all[4]!.parts).toEqual([
			{ type: "toolResult", id: "toolu_4", name: "Grep", text: "a.ts:1\na.ts:2", isError: false },
			{ type: "toolResult", id: "toolu_5", name: "Task", text: "nested", isError: true },
		]);
		expect(all[0]!.parts).toBeUndefined();
	});

	it("reports what each assistant message cost only when Amp says so, and shows a tool still running as a call without a result", async () => {
		const { client, fetcher } = fixture();
		fetcher.mockImplementation(async () => json({ ok: true, result: { thread: {}, messages: [
			{ role: "user", content: [{ type: "text", text: "Fix it" }], messageId: 0, usage: { credits: 99 } },
			{ role: "assistant", content: [{ type: "text", text: "a" }], messageId: 1, usage: { model: "claude-opus-4-5", inputTokens: 10, outputTokens: 220, cacheCreationInputTokens: 6904, cacheReadInputTokens: 16371, credits: 0.0425 } },
			{ role: "assistant", content: [{ type: "text", text: "b" }], messageId: 2, usage: { model: "gpt-x", inputTokens: 5, outputTokens: 6 } },
			{ role: "assistant", content: [{ type: "text", text: "c" }], messageId: 3 },
			{ role: "assistant", content: [{ type: "text", text: "d" }], messageId: 4, usage: { credits: -3, inputTokens: "many" } },
			{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { cmd: "sleep 9" } }], messageId: 5 },
			{ role: "user", content: [{ type: "tool_result", toolUseID: "t1", run: { status: "in-progress" } }], messageId: 6 },
		] } }));
		const all = await client.messages("T-abc-1");
		expect(all[0]!.usage).toBeUndefined();
		expect(all[1]!.usage).toEqual({ usd: 0.0425, model: "claude-opus-4-5", input: 10, output: 220, cacheRead: 16371, cacheWrite: 6904 });
		// Tokens without credits carry no dollars; no usage block, or a malformed one, carries nothing.
		expect(all[2]!.usage).toEqual({ model: "gpt-x", input: 5, output: 6 });
		expect(all[3]!.usage).toBeUndefined();
		expect(all[4]!.usage).toBeUndefined();
		expect(all[5]!.parts).toEqual([{ type: "toolCall", id: "t1", name: "Bash", arguments: { cmd: "sleep 9" } }]);
		expect(all[6]).toMatchObject({ text: "" });
		expect(all[6]!.parts).toBeUndefined();
	});

	it("truncates long tool inputs and outputs with a marker", async () => {
		const { client, fetcher } = fixture();
		const long = "x".repeat(AMP_MAX_TOOL_OUTPUT_CHARS + 50);
		fetcher.mockImplementation(async () => json({ ok: true, result: { thread: {}, messages: [
			{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "Write", input: { content: long, n: 1, deep: { a: long } } }], messageId: 1 },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: long }, { type: "tool_result", tool_use_id: "u", content: "orphan" }], messageId: 2 },
		] } }));
		const [call, result] = await client.messages("T-abc-1");
		const args = (call!.parts![0] as { arguments: Record<string, unknown> }).arguments;
		expect(args.content).toBe(`${"x".repeat(AMP_MAX_TOOL_VALUE_CHARS)}… [truncated]`);
		expect(args.n).toBe(1);
		expect(String(args.deep)).toMatch(/… \[truncated\]$/);
		const out = result!.parts as unknown as { text: string; name: string }[];
		expect(out[0]!.text).toBe(`${"x".repeat(AMP_MAX_TOOL_OUTPUT_CHARS)}… [truncated]`);
		expect(out[1]).toMatchObject({ name: "tool", text: "orphan" });
	});

	it("maps the transcript, tolerating non-text blocks, and resumes after a message id", async () => {
		const { client, fetcher } = fixture();
		fetcher.mockImplementation(async () => reply("tail-idle"));
		const all = await client.messages("T-abc-1");
		expect(all.map((m) => [m.id, m.role, m.text])).toEqual([
			["0", "user", "Fix it"],
			["1", "assistant", "Reading."],
			["2", "user", ""],
			["3", "assistant", "Done.\nAll fixed."],
		]);
		expect(all[1]!.at).toBe(1767225610000);
		expect((await client.messages("T-abc-1", { after: "2" })).map((m) => m.id)).toEqual(["3"]);
		expect(bodies(fetcher)[0]).toEqual({ method: "getThreadTail", params: { thread: "T-abc-1", limit: 200 } });
	});

	it("survives garbage message shapes and truncates huge text", async () => {
		const { client, fetcher } = fixture();
		const huge = "x".repeat(AMP_MAX_MESSAGE_CHARS * 3);
		fetcher.mockImplementation(async () => json({ ok: true, result: { messages: [null, 5, {}, { messageId: "a", role: "assistant", content: null }, { messageId: "b", content: [null, 3, { type: 9 }, { type: "text" }, { type: "text", text: huge }] }, { messageId: "b", content: [] }] } }));
		const all = await client.messages("T");
		expect(all.map((m) => m.id)).toEqual(["a", "b"]);
		expect(all[1]!.text.length).toBeLessThan(AMP_MAX_MESSAGE_CHARS + 50);
		expect(all[1]!.text.endsWith("[truncated]")).toBe(true);
	});

	it("caps the response size, retrying the transcript with a smaller window", async () => {
		const { client, fetcher } = fixture();
		logs();
		const big = () => new Response(`{"ok":true,"result":{"pad":"${"x".repeat(2_100_000)}"}}`);
		fetcher.mockImplementationOnce(async () => big()).mockImplementationOnce(async () => reply("tail-idle"));
		expect(await client.messages("T")).toHaveLength(4);
		expect(bodies(fetcher).map((b) => b.params.limit)).toEqual([200, 80]);
		fetcher.mockImplementation(async () => big());
		await expect(client.state("T")).rejects.toMatchObject({ code: "orb_request", message: expect.stringContaining("size cap") });
	});

	it("steps the transcript window down 200, 80, 30, 10 before giving up", async () => {
		const { client, fetcher } = fixture();
		logs();
		const big = () => new Response(`{"ok":true,"result":{"pad":"${"x".repeat(2_100_000)}"}}`);
		fetcher.mockImplementation(async () => big());
		fetcher.mockImplementationOnce(async () => big()).mockImplementationOnce(async () => big()).mockImplementationOnce(async () => big()).mockImplementationOnce(async () => reply("tail-idle"));
		expect(await client.messages("T")).toHaveLength(4);
		expect(bodies(fetcher).map((b) => b.params.limit)).toEqual([200, 80, 30, 10]);
		fetcher.mockClear();
		await expect(client.messages("T")).rejects.toMatchObject({ message: expect.stringContaining("size cap") });
		expect(bodies(fetcher).map((b) => b.params.limit)).toEqual([200, 80, 30, 10]);
	});

	it("keeps long replies and tool output up to the raised caps", () => {
		expect(AMP_MAX_MESSAGE_CHARS).toBe(64_000);
		expect(AMP_MAX_TOOL_OUTPUT_CHARS).toBe(32_000);
	});

	it("reads a thread it never started, with its state and link", async () => {
		const { client, fetcher } = fixture();
		fetcher.mockImplementation(async () => reply("tail-idle"));
		const thread = await client.readThread("T-other-9");
		expect(thread).toMatchObject({ threadId: "T-other-9", url: "https://ampcode.com/threads/T-other-9", state: "idle" });
		expect(thread.messages.map((m) => m.id)).toEqual(["0", "1", "2", "3"]);
		expect(bodies(fetcher)[0]).toEqual({ method: "getThreadTail", params: { thread: "T-other-9", limit: 200 } });
	});

	it("steers with sendMessageToThread", async () => {
		const { client, fetcher } = fixture();
		await client.steer("T-abc-1", "also add tests");
		expect(fetcher.mock.calls[0]![0]).toBe("https://ampcode.com/api/internal?sendMessageToThread");
		expect(fetcher.mock.calls[0]![1]?.headers).toEqual({ Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" });
		expect(bodies(fetcher)[0]).toEqual({ method: "sendMessageToThread", params: { threadID: "T-abc-1", content: [{ type: "text", text: "also add tests" }], userState: { currentlyVisibleFiles: [], timeZone: "UTC" } } });
	});

	it("doesn't take an idle from before a steered message was picked up as the end of its turn", async () => {
		let now = 0;
		const { client, fetcher } = fixture({ now: () => now });
		await client.start(start);
		const tail = (state: string, messageID: number) => json({ ok: true, result: { thread: { data: { meta: { lastKnownAgentState: { state, messageID } } } }, messages: [] } });
		let cursor = 0;
		fetcher.mockImplementation(async (_url, init) => (methodOf(init) === "sendMessageToThread" ? json({ ok: true, result: { latestCursor: String(cursor) } }) : tail(next.state, next.id)));
		const next = { state: "working", id: 0 };
		const look = async (state: string, messageID: number) => {
			Object.assign(next, { state, id: messageID });
			cursor = messageID;
			return (await client.state("T-abc-1")).state;
		};
		expect(await look("working", 0)).toBe("working");
		expect(await look("idle", 1)).toBe("idle");
		// Steered after idle (cursor 1): Amp still says idle with the old message until it picks the new one up.
		await client.steer("T-abc-1", "again");
		expect(await look("idle", 1)).toBe("working");
		expect(await look("working", 1)).toBe("working");
		expect(await look("idle", 1)).toBe("idle");
		// A turn that was taken and finished before the first look has a newer message.
		await client.steer("T-abc-1", "quick");
		expect(await look("idle", 2)).toBe("idle");
		// Or it is trusted after a minute.
		await client.steer("T-abc-1", "slow");
		expect(await look("idle", 2)).toBe("working");
		now += 60_000;
		expect(await look("idle", 2)).toBe("idle");
		// A steer in the middle of a turn leaves its progress alone.
		await client.steer("T-abc-1", "more");
		expect(await look("working", 2)).toBe("working");
		await client.steer("T-abc-1", "mid-turn");
		expect(await look("idle", 2)).toBe("idle");
	});

	it("stops by archiving with the `thread` key", async () => {
		const { client, fetcher } = fixture();
		await client.stop("T-abc-1");
		expect(fetcher.mock.calls[0]![0]).toBe("https://ampcode.com/api/internal?archiveThread");
		expect(bodies(fetcher)[0]).toEqual({ method: "archiveThread", params: { thread: "T-abc-1", archived: true } });
	});

	it("never touches /api/v2", async () => {
		const { client, fetcher } = fixture();
		await client.start(start);
		await client.state("T-abc-1");
		await client.messages("T-abc-1");
		await client.steer("T-abc-1", "x");
		await client.stop("T-abc-1");
		for (const [url] of fetcher.mock.calls) expect(String(url)).toMatch(/^https:\/\/ampcode\.com\/api\/internal\?[A-Za-z]+$/);
	});

	describe("errors", () => {
		it("asks to connect without a token and sends nothing", async () => {
			const { client, fetcher } = fixture({ token: async () => null });
			await expect(client.start(start)).rejects.toBeInstanceOf(OrbAuthError);
			expect(fetcher).not.toHaveBeenCalled();
		});
		it("maps 401 {status,message} to an auth error without leaking the token", async () => {
			const spy = logs();
			const { client, fetcher } = fixture();
			fetcher.mockImplementation(async () => reply("error-401", 401, { "x-request-id": "req-1", "www-authenticate": `Bearer ${TOKEN}` }));
			const error = await client.start(start).catch((e) => e);
			expect(error).toBeInstanceOf(OrbAuthError);
			expect(error.message).toContain("HTTP 401");
			expect(error.message).toContain("unauthorized");
			const logged = spy.mock.calls.map((c) => String(c[0])).join("\n");
			expect(logged).toContain("req-1");
			expect(logged).toContain('"status":401');
			expect(logged + error.message).not.toContain(TOKEN);
		});
		it("treats ok:false as a definitive, redacted rejection that frees the start", async () => {
			const spy = logs();
			const { client, fetcher, store } = fixture();
			fetcher.mockImplementation(async (_u, init) => methodOf(init) === "resolveProjectByRepositoryURLs" ? reply("resolve-project") : reply("error-ok-false"));
			const error = await client.start(start).catch((e) => e);
			expect(error).toMatchObject({ code: "orb_request" });
			expect(error.message).toContain("invalid-params");
			expect(error.message).not.toContain("sgamp_");
			expect(store.values.get("amp:start:one")).toBeNull();
			expect(spy.mock.calls.join("\n")).not.toContain("sgamp_");
			// ok:false is not retried with backoff, and can be started again.
			fetcher.mockImplementation(async (_u, init) => reply(routes[methodOf(init)]!));
			await expect(client.start(start)).resolves.toMatchObject({ threadId: "T-abc-1" });
		});
		it("maps a thread-not-found ok:false on a thread call to a lost thread, and an auth code to auth", async () => {
			const { client, fetcher } = fixture();
			fetcher.mockResolvedValue(json({ ok: false, error: { code: "thread-not-found", message: "nope" } }));
			await expect(client.state("T")).rejects.toBeInstanceOf(OrbLostError);
			fetcher.mockResolvedValue(json({ ok: false, error: { code: "unauthorized", message: "no" } }));
			await expect(client.state("T")).rejects.toBeInstanceOf(OrbAuthError);
			fetcher.mockResolvedValue(json({}, 404));
			await expect(client.state("T")).rejects.toBeInstanceOf(OrbLostError);
		});
		it("fails on malformed JSON and unexpected shapes without echoing the token", async () => {
			const spy = logs();
			const { client, fetcher } = fixture();
			fetcher.mockResolvedValue(new Response(`not json ${TOKEN}`, { status: 200 }));
			const error = await client.state("T").catch((e) => e);
			expect(error).toMatchObject({ code: "orb_request" });
			expect(error.message).toContain("invalid JSON (status 200: not json [redacted])");
			fetcher.mockResolvedValue(json({ hello: "world" }));
			await expect(client.steer("T", "x")).rejects.toMatchObject({ code: "orb_request" });
			expect(JSON.stringify([error.message, spy.mock.calls])).not.toContain(TOKEN);
		});
		it("keeps the first failure for an uncertain create, redacted", async () => {
			const spy = logs();
			const { client, fetcher, store } = fixture();
			fetcher.mockImplementation(async (_u, init) => {
				if (methodOf(init) === "resolveProjectByRepositoryURLs") return reply("resolve-project");
				throw new TypeError(`fetch failed ${TOKEN} Bearer ${TOKEN}`);
			});
			await client.start(start).catch(() => null);
			const message = await client.start(start).then(() => "", (e: Error) => e.message);
			expect(message).toContain("first attempt: fetch failed [redacted] Bearer [redacted]");
			expect(JSON.stringify([spy.mock.calls, message, [...store.values]])).not.toContain(TOKEN);
		});
		it("retries a 429 on create after backoff, but never a 5xx create", async () => {
			let now = 0;
			const { client, fetcher } = fixture({ now: () => now });
			logs();
			const create = vi.fn(async (): Promise<Response> => json({}, 429, { "Retry-After": "90" }));
			fetcher.mockImplementation(async (_u, init) => methodOf(init) === "resolveProjectByRepositoryURLs" ? reply("resolve-project") : create());
			await expect(client.start(start)).rejects.toMatchObject({ retryAfterMs: 90_000 });
			await expect(client.start(start)).rejects.toBeInstanceOf(OrbUnreachableError);
			expect(create).toHaveBeenCalledTimes(1);
			now = 90_000;
			create.mockImplementation(async () => reply("create-thread"));
			expect(await client.start(start)).toMatchObject({ threadId: "T-abc-1" });
			const uncertain = fixture();
			uncertain.fetcher.mockImplementation(async (_u, init) => methodOf(init) === "resolveProjectByRepositoryURLs" ? reply("resolve-project") : json({}, 503));
			await expect(uncertain.client.start(start)).rejects.toBeInstanceOf(OrbUnreachableError);
			await expect(uncertain.client.start(start)).rejects.toMatchObject({ code: "orb_start_uncertain" });
		});
		it("honors Retry-After and bounds retries", async () => {
			let now = 0;
			const { client, fetcher } = fixture({ now: () => now });
			logs();
			fetcher.mockImplementation(async () => json({}, 429, { "Retry-After": "90" }));
			await expect(client.state("T")).rejects.toMatchObject({ retryAfterMs: 90_000 });
			await expect(client.state("T")).rejects.toBeInstanceOf(OrbUnreachableError);
			expect(fetcher).toHaveBeenCalledTimes(1);
			for (let i = 0; i < 5; i++) {
				now += 1_000_000;
				await expect(client.state("T")).rejects.toBeInstanceOf(OrbUnreachableError);
			}
			now += 1_000_000;
			await expect(client.state("T")).rejects.toMatchObject({ code: "orb_retry_exhausted" });
		});
		it("keeps a 500 body snippet, bounded and redacted", async () => {
			const spy = logs();
			const { client, fetcher } = fixture();
			fetcher.mockResolvedValue(new Response(`boom ${TOKEN} ${"x".repeat(500)}`, { status: 500 }));
			const error = await client.state("T").catch((e) => e);
			expect(error).toBeInstanceOf(OrbUnreachableError);
			expect(error.message).toContain("HTTP 500: boom [redacted]");
			expect(JSON.parse(String(spy.mock.calls[0]![0])).errMessage.length).toBeLessThanOrEqual(200);
			expect(JSON.stringify([spy.mock.calls, error.message])).not.toContain(TOKEN);
		});
	});

	describe("redirects", () => {
		const workersFetch = (inner: (init?: RequestInit) => Response) => vi.fn<typeof fetch>(async (_url, init) => {
			if (init?.redirect !== "follow" && init?.redirect !== "manual") throw new TypeError('Invalid redirect value, must be one of "follow" or "manual"');
			return inner(init);
		});
		it("works with a Workers-style fetch that rejects redirect: error", async () => {
			const { client } = fixture({ fetch: workersFetch((init) => reply(routes[methodOf(init)]!)) });
			await expect(client.start(start)).resolves.toMatchObject({ threadId: "T-abc-1" });
		});
		it("treats a 302 as a definitive non-retryable error without leaking the target", async () => {
			logs();
			const { client } = fixture({ fetch: workersFetch(() => new Response(null, { status: 302, headers: { Location: "https://evil.example/path?secret=abc" } })) });
			const error = await client.state("T").catch((e: Error) => e);
			expect(error).toMatchObject({ code: "orb_request" });
			expect(error).not.toBeInstanceOf(OrbUnreachableError);
			expect((error as Error).message).toContain("302");
			expect((error as Error).message).not.toMatch(/sgamp_saved|secret=abc|evil\.example/);
		});
	});
});

describe("AmpHttpOrbClient cancel (recorded frames, injected WebSocket)", () => {
	afterEach(() => vi.restoreAllMocks());
	const WS_TOKEN = `eyJhbGciOiJIUzI1NiJ9.${"A".repeat(300)}.sig`;
	const actors = { threadId: "T-abc-1", userId: "u", ownerUserId: "u", threadVersion: 1, usesDtw: false, usesThreadActors: true, executorType: "x", agentMode: "medium", wsToken: WS_TOKEN, capability: "write", poolName: "p" };

	class FakeSocket implements AmpSocket {
		sent: string[] = [];
		closed: [number | undefined, string | undefined][] = [];
		accepted = false;
		#on = new Map<string, (event: any) => void>();
		constructor(private script: (socket: FakeSocket, frame: any) => void) {}
		accept() { this.accepted = true; }
		send(data: string) { this.sent.push(data); const frame = JSON.parse(data); queueMicrotask(() => this.script(this, frame)); }
		close(code?: number, reason?: string) { this.closed.push([code, reason]); }
		addEventListener(type: string, listener: (event: any) => void) { this.#on.set(type, listener); }
		emit(type: string, event: any) { this.#on.get(type)?.(event); }
		message(frame: unknown) { this.emit("message", { data: typeof frame === "string" ? frame : JSON.stringify(frame) }); }
	}
	const ok = (socket: FakeSocket, frame: any) => socket.message({ jsonrpc: "2.0", id: frame.id, result: { ok: true } });

	function setup(script: (socket: FakeSocket, frame: any) => void, o: { upgrade?: { status: number; webSocket?: boolean }; actorsResponse?: () => Response; token?: string | null; timeout?: number } = {}) {
		const socket = new FakeSocket(script);
		const fetcher = vi.fn<typeof fetch>(async () => o.actorsResponse?.() ?? Response.json(actors));
		const connect = vi.fn(async (_url: string, _init: { headers: Record<string, string> }) => ({ status: o.upgrade?.status ?? 101, webSocket: o.upgrade?.webSocket === false ? null : socket }));
		const client = new AmpHttpOrbClient({ store: new MemoryStore(), token: async () => o.token === undefined ? TOKEN : o.token, fetch: fetcher, connect, cancelTimeoutMs: o.timeout ?? 1000 });
		return { client, socket, fetcher, connect };
	}
	// No secret may be in an error message, or in what was logged.
	const noSecrets = (error: unknown, warn: ReturnType<typeof vi.spyOn>) => {
		const all = [String((error as Error).message), JSON.stringify(warn.mock.calls)].join("\n");
		for (const secret of [TOKEN, WS_TOKEN, "rivet_conn_params.%7B", "eyJ"]) expect(all).not.toContain(secret);
	};

	it("sends the recorded requests and frame and resolves on {ok:true}", async () => {
		const { client, socket, fetcher, connect } = setup(ok);
		await client.cancel("T-abc-1");
		const [url, init] = fetcher.mock.calls[0]!;
		expect(url).toBe("https://ampcode.com/api/thread-actors");
		expect(init?.method).toBe("POST");
		expect(init?.headers).toEqual({ Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" });
		expect(JSON.parse(init?.body as string)).toEqual({ threadId: "T-abc-1", usesThreadActors: true });
		const [wsUrl, wsInit] = connect.mock.calls[0]!;
		expect(wsUrl).toBe(`https://ampcode.com/actors/gateway/threadActor/websocket/?rvt-namespace=default&rvt-method=get&rvt-key=T-abc-1&rvt-token=${AMP_RIVET_PUBLIC_KEY}&rvt-skip-ready-wait=true`);
		expect(Object.keys(wsInit.headers).sort()).toEqual(["Sec-WebSocket-Protocol", "Upgrade"]);
		expect(wsInit.headers.Upgrade).toBe("websocket");
		const protocols = wsInit.headers["Sec-WebSocket-Protocol"]!.split(", ");
		expect(protocols.slice(0, 3)).toEqual(["rivet", "rivet_encoding.bare", "rivet_skip_ready_wait"]);
		expect(protocols).toHaveLength(4);
		expect(protocols[3]!.startsWith("rivet_conn_params.")).toBe(true);
		const params = JSON.parse(decodeURIComponent(protocols[3]!.slice("rivet_conn_params.".length)));
		expect(params).toEqual({ wsToken: WS_TOKEN, clientApplication: { type: "cli", name: "CLI", version: AMP_CLI_VERSION_LABEL }, interactiveClient: true, transport: "json-rpc" });
		expect(socket.accepted).toBe(true);
		expect(socket.sent).toHaveLength(1);
		expect(JSON.parse(socket.sent[0]!)).toEqual({ jsonrpc: "2.0", id: expect.stringMatching(/^pim-cancel-.+/), method: "client_cancel", params: {} });
		expect(socket.closed).toEqual([[1000, expect.any(String)]]);
	});

	it("ignores pong, notifications and other ids before the response", async () => {
		const { client, socket } = setup((s, frame) => {
			s.message("pong");
			s.message("not json");
			s.message({ jsonrpc: "2.0", method: "tool_approval_queue", params: { approvals: [] } });
			s.message({ jsonrpc: "2.0", id: "someone-else", result: { ok: false } });
			ok(s, frame);
		});
		await client.cancel("T-abc-1");
		expect(socket.closed).toHaveLength(1);
	});

	it("fails with the redacted JSON-RPC error message", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { client, socket } = setup((s, frame) => s.message({ jsonrpc: "2.0", id: frame.id, error: { code: -1, message: `nope ${WS_TOKEN} ${TOKEN}` } }));
		const error = await client.cancel("T-abc-1").catch((e) => e);
		expect(error).toBeInstanceOf(AmpCancelError);
		expect(error.message).toContain("nope [redacted]");
		noSecrets(error, warn);
		expect(socket.closed).toHaveLength(1);
	});

	it("times out when no response comes, and still closes the socket", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { client, socket } = setup((s) => s.message("pong"), { timeout: 20 });
		const error = await client.cancel("T-abc-1").catch((e) => e);
		expect(error).toBeInstanceOf(OrbUnreachableError);
		expect(error.message).toContain("did not answer");
		noSecrets(error, warn);
		expect(socket.closed).toEqual([[1000, expect.any(String)]]);
	});

	it.each([[401, OrbAuthError], [403, OrbAuthError], [500, AmpCancelError]])("fails an upgrade answered with %s", async (status, type) => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { client, socket } = setup(ok, { upgrade: { status } });
		const error = await client.cancel("T-abc-1").catch((e) => e);
		expect(error).toBeInstanceOf(type);
		noSecrets(error, warn);
		expect(socket.sent).toEqual([]);
	});

	it("fails an upgrade with no webSocket", async () => {
		const { client } = setup(ok, { upgrade: { status: 101, webSocket: false } });
		const error = await client.cancel("T-abc-1").catch((e) => e);
		expect(error).toBeInstanceOf(AmpCancelError);
		expect(error.message).toContain("no webSocket");
	});

	it("maps a 1008 auth.invalid_token close to the rotated-key error", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { client, socket } = setup((s) => s.emit("close", { code: 1008, reason: "auth.invalid_token#abc123" }));
		const error = await client.cancel("T-abc-1").catch((e) => e);
		expect(error).toBeInstanceOf(AmpCancelError);
		expect(error.message).toBe("Amp rejected the rivet key (it may have rotated; see AMP_RIVET_PUBLIC_KEY)");
		noSecrets(error, warn);
		expect(socket.closed).toHaveLength(1);
	});

	it("maps thread-actors 401 to an auth error, never opening a socket", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { client, connect } = setup(ok, { actorsResponse: () => Response.json({ error: `bad ${TOKEN}` }, { status: 401 }) });
		const error = await client.cancel("T-abc-1").catch((e) => e);
		expect(error).toBeInstanceOf(OrbAuthError);
		noSecrets(error, warn);
		expect(connect).not.toHaveBeenCalled();
	});

	it("maps another thread-actors failure to a typed error", async () => {
		const { client } = setup(ok, { actorsResponse: () => new Response("boom", { status: 502 }) });
		const error = await client.cancel("T-abc-1").catch((e) => e);
		expect(error).toBeInstanceOf(AmpCancelError);
		expect(error.message).toContain("502");
	});

	it("needs a saved token", async () => {
		const { client, fetcher } = setup(ok, { token: null });
		await expect(client.cancel("T-abc-1")).rejects.toBeInstanceOf(OrbAuthError);
		expect(fetcher).not.toHaveBeenCalled();
	});
});

describe("AmpHttpOrbClient cancel (real WebSocket on Node)", () => {
	const WS_TOKEN = `eyJhbGciOiJIUzI1NiJ9.${"A".repeat(300)}.sig`;
	const servers: Server[] = [];
	afterEach(() => { vi.restoreAllMocks(); for (const server of servers.splice(0)) server.closeAllConnections(); });

	type Seen = { url: string; protocols: string[]; frames: any[]; closed: [number, string][] };
	/** A local gateway: an HTTP server that either refuses the upgrade or accepts it and runs `onFrame` for each JSON-RPC frame. */
	async function gateway(o: { onFrame?: (socket: WebSocket, frame: any) => void; onOpen?: (socket: WebSocket) => void; refuse?: number } = {}) {
		const seen: Seen = { url: "", protocols: [], frames: [], closed: [] };
		const wss = new WebSocketServer({ noServer: true, handleProtocols: (protocols) => protocols.has("rivet") ? "rivet" : false });
		const server = createServer((_request, response) => { response.statusCode = 404; response.end(); });
		server.on("upgrade", (request: IncomingMessage, socket, head) => {
			seen.url = request.url ?? "";
			seen.protocols = String(request.headers["sec-websocket-protocol"] ?? "").split(/,\s*/);
			if (o.refuse) { socket.end(`HTTP/1.1 ${o.refuse} Refused\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`); return; }
			wss.handleUpgrade(request, socket, head, (ws) => {
				ws.on("message", (data) => { const frame = JSON.parse(String(data)); seen.frames.push(frame); o.onFrame?.(ws, frame); });
				ws.on("close", (code, reason) => seen.closed.push([code, reason.toString()]));
				o.onOpen?.(ws);
			});
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		return { seen, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
	}
	// Only the gateway is local: thread-actors is served by the injected fetch, and `connect` is the default (the real WebSocket).
	const client = (baseUrl: string, timeout = 2000) => new AmpHttpOrbClient({
		store: new MemoryStore(), baseUrl, cancelTimeoutMs: timeout, token: async () => TOKEN,
		fetch: vi.fn<typeof fetch>(async () => Response.json({ wsToken: WS_TOKEN })),
	});
	const noSecrets = (error: unknown, warn: ReturnType<typeof vi.spyOn>) => {
		const all = [String((error as Error).message), JSON.stringify(warn.mock.calls)].join("\n");
		for (const secret of [TOKEN, WS_TOKEN, "rivet_conn_params.%7B", "eyJ"]) expect(all).not.toContain(secret);
	};
	const ok = (socket: WebSocket, frame: any) => socket.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { ok: true } }));

	it("connects with the rvt query and subprotocols, sends client_cancel, and closes 1000", async () => {
		const { seen, baseUrl } = await gateway({ onOpen: (socket) => socket.send("pong"), onFrame: ok });
		await client(baseUrl).cancel("T-abc/1");
		expect(seen.url).toBe(`/actors/gateway/threadActor/websocket/?rvt-namespace=default&rvt-method=get&rvt-key=T-abc%2F1&rvt-token=${AMP_RIVET_PUBLIC_KEY}&rvt-skip-ready-wait=true`);
		expect(seen.protocols.slice(0, 3)).toEqual(["rivet", "rivet_encoding.bare", "rivet_skip_ready_wait"]);
		expect(seen.protocols).toHaveLength(4);
		expect(seen.protocols[3]!.startsWith("rivet_conn_params.")).toBe(true);
		expect(JSON.parse(decodeURIComponent(seen.protocols[3]!.slice("rivet_conn_params.".length)))).toEqual({ wsToken: WS_TOKEN, clientApplication: { type: "cli", name: "CLI", version: AMP_CLI_VERSION_LABEL }, interactiveClient: true, transport: "json-rpc" });
		expect(seen.frames).toEqual([{ jsonrpc: "2.0", id: expect.stringMatching(/^pim-cancel-.+/), method: "client_cancel", params: {} }]);
		await vi.waitFor(() => expect(seen.closed).toEqual([[1000, "done"]]));
	});

	it("fails with the redacted JSON-RPC error", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { baseUrl } = await gateway({ onFrame: (socket, frame) => socket.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -1, message: `nope ${WS_TOKEN} ${TOKEN}` } })) });
		const error = await client(baseUrl).cancel("T-abc-1").catch((e) => e);
		expect(error).toBeInstanceOf(AmpCancelError);
		expect(error.message).toContain("nope [redacted]");
		noSecrets(error, warn);
	});

	it("maps a 1008 auth.invalid_token close to the rotated-key error", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { baseUrl } = await gateway({ onOpen: (socket) => socket.close(1008, "auth.invalid_token#abc123") });
		const error = await client(baseUrl).cancel("T-abc-1").catch((e) => e);
		expect(error).toBeInstanceOf(AmpCancelError);
		expect(error.message).toBe("Amp rejected the rivet key (it may have rotated; see AMP_RIVET_PUBLIC_KEY)");
		noSecrets(error, warn);
	});

	it("reports another close as unreachable", async () => {
		const { baseUrl } = await gateway({ onFrame: (socket) => socket.close(1011, "boom") });
		const error = await client(baseUrl).cancel("T-abc-1").catch((e) => e);
		expect(error).toBeInstanceOf(OrbUnreachableError);
		expect(error.message).toContain("1011: boom");
	});

	it("times out when the gateway never answers, and closes the socket", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { baseUrl, seen } = await gateway({ onFrame: (socket) => socket.send("pong") });
		const error = await client(baseUrl, 50).cancel("T-abc-1").catch((e) => e);
		expect(error).toBeInstanceOf(OrbUnreachableError);
		expect(error.message).toContain("did not answer");
		noSecrets(error, warn);
		await vi.waitFor(() => expect(seen.closed).toEqual([[1000, "done"]]));
	});

	it.each([[401, OrbAuthError], [403, OrbAuthError], [502, AmpCancelError]])("classifies an upgrade refused with HTTP %s", async (status, type) => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { baseUrl, seen } = await gateway({ refuse: status });
		const error = await client(baseUrl).cancel("T-abc-1").catch((e) => e);
		expect(error).toBeInstanceOf(type);
		expect(error.message).toContain(String(status));
		expect(seen.frames).toEqual([]);
		noSecrets(error, warn);
	});

	it("reports a refused connection as unreachable without leaking secrets", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { baseUrl, server } = await gateway();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		const error = await client(baseUrl).cancel("T-abc-1").catch((e) => e);
		expect(error).toBeInstanceOf(OrbUnreachableError);
		expect(error.message).toContain("Amp cancel failed (upgrade)");
		noSecrets(error, warn);
	});

	it("gives up on a gateway that accepts the TCP connection but never completes the upgrade", async () => {
		const stuck = createServer();
		stuck.on("upgrade", () => {});
		servers.push(stuck);
		await new Promise<void>((resolve) => stuck.listen(0, "127.0.0.1", resolve));
		const started = Date.now();
		const error = await client(`http://127.0.0.1:${(stuck.address() as AddressInfo).port}`, 100).cancel("T-abc-1").catch((e) => e);
		expect(error).toBeInstanceOf(OrbUnreachableError);
		expect(Date.now() - started).toBeLessThan(1500);
	});
});
