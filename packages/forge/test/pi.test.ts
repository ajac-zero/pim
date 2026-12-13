// Family A: a real pi-durable 1.8.0 Harness per thread, on PostgreSQL, with the coding tools running in the sandbox.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { FakeWorkspaceProvider } from "@pim/coding/workspace/fake";
import { chooseModel, PiTurnPort } from "../src/pi-port";
import { PgPiStorage, piCommitCount } from "../src/pi-storage";
import { Seeded } from "./seeded";
import type { WorkspaceAgentComputeProvider } from "../src/workspace-agent";
import { ada, startReq, stack } from "./stack";

describe("pi on pi-durable and PostgreSQL", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let agent: WorkspaceAgentComputeProvider;
	let port: PiTurnPort;
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-model", contextWindow: 200_000 }] });
	const ran: string[][] = [];

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		const backing = new FakeWorkspaceProvider({ maxConcurrent: 10 });
		backing.register("sh", async (ctx) => {
			ran.push(ctx.argv);
			if (ctx.argv.join(" ").includes("sleepy")) await new Promise((r) => setTimeout(r, 800));
			return { stdout: "built ok\n", code: 0 };
		});
		agent = new Seeded(backing);
		const models = createModels();
		models.setProvider(faux.provider);
		port = new PiTurnPort({ store: s.store, compute: agent, models: async () => models, defaultModel: { provider: "faux", modelId: "faux-model" }, lookMs: 50 });
	});
	afterAll(async () => s.close());

	const worker = () => s.worker({ compute: agent, turns: { pi: port } });

	it("runs a thread's turn through pi-durable: the model calls a tool that runs in the sandbox, journaled, and the transcript and commits are in pim_forge", async () => {
		faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "make build" }), { stopReason: "toolUse" }), fauxAssistantMessage("Built it.")]);
		const { threadId } = await s.forge.start(ada, startReq("pi-real", { harness: "pi" }));
		expect(await worker().step(threadId)).toBe("done");
		expect(faux.getPendingResponseCount()).toBe(0);
		expect(ran.some((a) => a.join(" ").includes("make build"))).toBe(true);
		expect(await s.store.get(threadId)).toMatchObject({ state: "idle" });
		const events = (await s.forge.transcript(ada, threadId)).events;
		expect(events.map((e) => e.role)).toEqual(["user", "assistant", "tool", "assistant"]);
		expect(events[1]!.data.toolCalls[0]).toMatchObject({ name: "bash" });
		// A model that reasoned nothing leaves no reasoning on its message.
		expect(events[1]!.data).not.toHaveProperty("thinking");
		expect(events[2]!.data.text).toContain("built ok");
		expect(await s.forge.transcriptOutput(ada, threadId)).toEqual({ text: "Built it." });
		// The call was journaled in forge_tool_journal before and after it ran.
		const journal = (await s.pool.query("select tool, result from pim_forge.forge_tool_journal where thread_id = $1", [threadId])).rows;
		expect(journal).toHaveLength(1);
		expect(journal[0]).toMatchObject({ tool: "bash", result: { state: "done" } });
		expect(await piCommitCount(s.store, threadId)).toBeGreaterThan(3);
	});

	it("a resumed turn finds its submission by request id: no second model call, no second tool run, no duplicate transcript", async () => {
		faux.setResponses([fauxAssistantMessage("only once")]);
		const { threadId } = await s.forge.start(ada, startReq("pi-resume", { harness: "pi" }));
		const w = worker();
		await w.step(threadId);
		const calls = ran.length;
		const before = (await s.forge.transcript(ada, threadId)).events.length;
		// A dead worker's turn comes back as a resume of the same root operation.
		faux.setResponses([fauxAssistantMessage("must not be used")]);
		await s.store.locked(threadId, (q) => s.store.enqueueInbox(q, threadId, "resume-pi-resume-1", "resume", { prompt: "Continue." }));
		await w.step(threadId);
		expect(faux.getPendingResponseCount()).toBe(1);
		expect(ran.length).toBe(calls);
		expect((await s.forge.transcript(ada, threadId)).events.length).toBe(before);
	});

	it("keeps each thread's storage apart and fences a worker that lost the lease", async () => {
		faux.setResponses([fauxAssistantMessage("a")]);
		const a = (await s.forge.start(ada, startReq("pi-a", { harness: "pi" }))).threadId;
		await worker().step(a);
		const b = (await s.forge.start(ada, startReq("pi-b", { harness: "pi" }))).threadId;
		expect(await piCommitCount(s.store, b)).toBe(0);
		// Reopening replays the log: the conversation is there, with the same entries.
		const epoch = (await s.store.get(a))!.leaseEpoch;
		const reopened = await PgPiStorage.open(s.store, a, epoch);
		const entries = await reopened.scanConversations({}, 10, undefined, undefined as never);
		expect(entries.items.length).toBeGreaterThan(0);
		// A stale epoch can validate a write in memory but never reaches the log.
		const before = await piCommitCount(s.store, a);
		const stale = await PgPiStorage.open(s.store, a, epoch - 1);
		await expect(stale.commit([], () => {}, undefined as never)).rejects.toMatchObject({ code: "lease_lost" });
		expect(await piCommitCount(s.store, a)).toBe(before);
	});

	it("stops a turn when its spend crosses the budget, mid-turn, and fails the thread for it", async () => {
		// The faux provider reports no cost, so every call it answers is billed $2 here.
		const priced = fauxProvider({ provider: "priced", models: [{ id: "m", contextWindow: 200_000 }] });
		const bill = <M extends { usage: any }>(m: M): M => ({ ...m, usage: { ...m.usage, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 } } });
		const billed = (stream: (...a: any[]) => any) => (...a: any[]) => {
			const out = createAssistantMessageEventStream();
			void (async () => {
				const inner = stream(...a);
				for await (const e of inner) out.push("message" in e ? { ...e, message: bill(e.message) } : "error" in e ? { ...e, error: bill(e.error) } : e);
				out.end(bill(await inner.result()));
			})();
			return out;
		};
		const models = createModels();
		models.setProvider({ ...priced.provider, stream: billed(priced.provider.stream), streamSimple: billed(priced.provider.streamSimple) } as never);
		const pricey = new PiTurnPort({ store: s.store, compute: agent, models: async () => models, defaultModel: { provider: "priced", modelId: "m" }, lookMs: 50 });
		priced.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "sleepy one" }), { stopReason: "toolUse" }), fauxAssistantMessage("never reached")]);
		const { threadId } = await s.forge.start(ada, startReq("pi-budget", { harness: "pi", budgetUsd: 0.5, profile: { providerId: "priced", model: "m" } }));
		await s.worker({ compute: agent, turns: { pi: pricey } }).step(threadId);
		// The first call alone cost $2 of the $0.50: the second was never made.
		expect(priced.getPendingResponseCount()).toBe(1);
		expect(await s.store.get(threadId)).toMatchObject({ state: "failed", stateReason: "budget" });
	});

	it("a steer sent while the turn runs joins it after its current step, instead of waiting for a second turn", async () => {
		faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "sleepy two" }), { stopReason: "toolUse" }), fauxAssistantMessage("Did both.")]);
		const { threadId } = await s.forge.start(ada, startReq("pi-steer", { harness: "pi" }));
		const running = worker().step(threadId);
		for (let i = 0; i < 200 && !ran.some((a) => a.join(" ").includes("sleepy two")); i++) await new Promise((r) => setTimeout(r, 25));
		expect(await s.forge.steer(ada, threadId, "also add tests", "pi-steer-1")).toMatchObject({ queued: true, delivery: "mid-turn" });
		await running;
		expect(faux.getPendingResponseCount()).toBe(0);
		const events = (await s.forge.transcript(ada, threadId)).events;
		expect(events.filter((e) => e.role === "user").map((e) => e.data.text)).toEqual(["Fix the login bug", "also add tests"]);
		expect((await s.pool.query("select status from pim_forge.forge_inbox where thread_id = $1 and operation_id = 'pi-steer-1'", [threadId])).rows[0]!.status).toBe("done");
		const delivered = await s.pool.query("select data from pim_forge.forge_events where thread_id = $1 and kind = 'steer.delivered'", [threadId]);
		expect(delivered.rows.map((r) => r.data)).toEqual([expect.objectContaining({ operationId: "pi-steer-1", via: "mid-turn" })]);
		// One turn, not two.
		expect((await s.pool.query("select count(*) c from pim_forge.forge_harness_runs where thread_id = $1", [threadId])).rows[0]!.c).toBe("1");
	});
	/** A thread as it was saved before every start named a model: no profile at all. */
	const unnamed = async (operationId: string) => {
		const { threadId } = await s.forge.start(ada, startReq(operationId, { harness: "pi" }));
		await s.pool.query("update pim_forge.forge_threads set profile = null where thread_id = $1", [threadId]);
		return threadId;
	};

	it("runs on the model the thread asked for in the person's own catalog, with its thinking level, and a thread saved with none runs on the first model they can run when the default is not theirs", async () => {
		const own = fauxProvider({ provider: "pv_own", models: [{ id: "local", reasoning: true }] });
		const models = createModels();
		models.setProvider(own.provider);
		const mine = new PiTurnPort({ store: s.store, compute: agent, models: async () => models, defaultModel: { provider: "faux", modelId: "faux-model" }, lookMs: 50 });
		own.setResponses([fauxAssistantMessage("On mine.")]);
		const asked = await s.forge.start(ada, startReq("pi-own-model", { harness: "pi", profile: { providerId: "own:pv_own", model: "local", thinking: "high" } as never }));
		await s.worker({ compute: agent, turns: { pi: mine } }).step(asked.threadId);
		expect(own.getPendingResponseCount()).toBe(0);
		expect(await s.store.get(asked.threadId)).toMatchObject({ state: "idle", resolvedProfile: { provider: "pv_own", model: "local", source: "explicit" } });
		// No profile (a thread saved before every start named one), and the deployment's default model is not in this person's catalog: their first available model answers.
		own.setResponses([fauxAssistantMessage("On the first I can run.")]);
		const plain = { threadId: await unnamed("pi-default-model") };
		await s.worker({ compute: agent, turns: { pi: mine } }).step(plain.threadId);
		expect(own.getPendingResponseCount()).toBe(0);
		expect(await s.store.get(plain.threadId)).toMatchObject({ state: "idle", resolvedProfile: { provider: "pv_own", model: "local", source: "default" } });
	});

	it("reasons at a low effort unless the profile asks for more, and records what it reasoned apart from what it said, before it", async () => {
		const thinker = fauxProvider({ provider: "think", models: [{ id: "m", reasoning: true }] });
		const models = createModels();
		models.setProvider(thinker.provider);
		// Its own sandboxes: the ones this file's other threads still hold would leave these threads no room.
		const room = new Seeded(new FakeWorkspaceProvider({ maxConcurrent: 10 }));
		const mind = new PiTurnPort({ store: s.store, compute: room, models: async () => models, defaultModel: { provider: "think", modelId: "m" }, lookMs: 50 });
		const asked: unknown[] = [];
		const answer = (text: string) => (_context: unknown, options?: { reasoning?: unknown }) => {
			asked.push(options?.reasoning);
			return fauxAssistantMessage([{ type: "thinking", thinking: "  The date test reads the clock.  " }, { type: "thinking", thinking: "" }, { type: "text", text }] as never);
		};
		const run = async (name: string, profile: object) => {
			thinker.setResponses([answer(`Done ${name}.`) as never]);
			const { threadId } = await s.forge.start(ada, startReq(name, { harness: "pi", profile }));
			await s.worker({ compute: room, turns: { pi: mind } }).step(threadId);
			expect(thinker.getPendingResponseCount()).toBe(0);
			return threadId;
		};
		// A profile that says nothing of effort reasons a little, as every chat does; the profile's `thinking`, or the tools' `effort`, asks for another level; a word that is no level changes nothing.
		const id = await run("think-default", { providerId: "think", model: "m" });
		await run("think-thinking", { providerId: "think", model: "m", thinking: "high" });
		await run("think-effort", { providerId: "think", model: "m", effort: "XHigh" });
		await run("think-bogus", { providerId: "think", model: "m", effort: "ultra" });
		expect(asked).toEqual(["low", "high", "xhigh", "low"]);
		// The reasoning is kept with the message it came before, never in its words.
		const events = (await s.forge.transcript(ada, id)).events;
		expect(events.map((e) => e.role)).toEqual(["user", "assistant"]);
		expect(events[1]!.data).toMatchObject({ text: "Done think-default.", thinking: "The date test reads the clock." });
		expect((await s.forge.transcriptMessages(ada, id)).map((m) => [m.role, m.parts])).toEqual([
			["user", [{ type: "text", text: "Fix the login bug" }]],
			["assistant", [{ type: "thinking", text: "The date test reads the clock." }, { type: "text", text: "Done think-default." }]],
		]);
		// What an agent reads of the thread is its words and its work, not its reasoning.
		expect((await s.forge.transcriptOutput(ada, id)).text).toBe("Done think-default.");
	});

	it("never falls back to `chat-latest`, which a ChatGPT account refuses: a thread with no model of its own runs on the person's chosen model, else the deployment's, else the best model they can run", async () => {
		// A catalog as pi-ai lists the OpenAI provider, alphabetically, so that `chat-latest` is first.
		const openai = fauxProvider({ provider: "openai", models: ["chat-latest", "gpt-4.1", "gpt-5", "gpt-5.4", "gpt-5.5", "gpt-5.5-pro", "o3"].map((id) => ({ id })) });
		const models = createModels();
		models.setProvider(openai.provider);
		// Its own sandboxes: the ones this file's other threads still hold would leave this test no room.
		const room = new Seeded(new FakeWorkspaceProvider({ maxConcurrent: 10 }));
		const run = async (name: string, deployment: { provider: string; modelId: string }, preferred?: { provider: string; modelId: string }[]) => {
			const thread = { threadId: await unnamed(name) };
			const mine = new PiTurnPort({ store: s.store, compute: room, models: async () => models, defaultModel: deployment, ...(preferred ? { preferred: async () => preferred } : {}), lookMs: 50 });
			openai.setResponses([fauxAssistantMessage("ok")]);
			await s.worker({ compute: room, turns: { pi: mine } }).step(thread.threadId);
			const row = (await s.store.get(thread.threadId))!;
			expect(openai.getPendingResponseCount(), JSON.stringify([row.state, row.stateDetail, row.resolvedProfile])).toBe(0);
			return row;
		};
		// The deployment's default is Anthropic's, which a person signed in with ChatGPT cannot run: not `chat-latest`, but the best of what they can.
		expect(await run("pi-chatgpt-fallback", { provider: "anthropic", modelId: "claude-sonnet-5" })).toMatchObject({ state: "idle", resolvedProfile: { provider: "openai", model: "gpt-5.5", source: "default" } });
		// The deployment's default, when it is theirs to run.
		expect(await run("pi-deployment-default", { provider: "openai", modelId: "gpt-5.4" })).toMatchObject({ resolvedProfile: { provider: "openai", model: "gpt-5.4" } });
		// What the person chose in Settings beats the deployment's default; one they cannot run is passed over.
		expect(await run("pi-chosen", { provider: "openai", modelId: "gpt-5.4" }, [{ provider: "openai", modelId: "o3" }])).toMatchObject({ resolvedProfile: { provider: "openai", model: "o3" } });
		expect(await run("pi-chosen-gone", { provider: "openai", modelId: "gpt-5.4" }, [{ provider: "anthropic", modelId: "claude-opus-5" }])).toMatchObject({ resolvedProfile: { provider: "openai", model: "gpt-5.4" } });
		// A chosen model that cannot be read does not stop the thread.
		const thread = { threadId: await unnamed("pi-chosen-unreadable") };
		const failing = new PiTurnPort({ store: s.store, compute: room, models: async () => models, defaultModel: { provider: "openai", modelId: "gpt-5" }, preferred: async () => Promise.reject(new Error("no")), lookMs: 50 });
		openai.setResponses([fauxAssistantMessage("ok")]);
		await s.worker({ compute: room, turns: { pi: failing } }).step(thread.threadId);
		expect(await s.store.get(thread.threadId)).toMatchObject({ state: "idle", resolvedProfile: { model: "gpt-5" } });
	});

	it("chooses a pi model: the first wanted that is available, else the first provider's best model with chat models left out", () => {
		const catalog = (...ids: string[]) => ids.map((id) => ({ provider: "openai", id }));
		const all = catalog("chat-latest", "gpt-4.1", "gpt-5", "gpt-5-chat-latest", "gpt-5.5");
		expect(chooseModel([{ provider: "openai", modelId: "gpt-4.1" }, { provider: "anthropic", modelId: "x" }], all)).toEqual({ provider: "openai", modelId: "gpt-4.1" });
		expect(chooseModel([{ provider: "anthropic", modelId: "x" }], all)).toEqual({ provider: "openai", modelId: "gpt-5.5" });
		// Nothing preferred is there: the first provider's first model that is not a chat model, when the catalog has no preferred one.
		expect(chooseModel([], catalog("chat-latest", "gpt-5-chat-latest", "o3", "o4-mini"))).toEqual({ provider: "openai", modelId: "o3" });
		// A catalog of nothing but chat models still gives one, which then fails with the provider's own words.
		expect(chooseModel([], catalog("chat-latest"))).toEqual({ provider: "openai", modelId: "chat-latest" });
		expect(chooseModel([{ provider: "a", modelId: "b" }], [])).toBeNull();
		// The first provider's, as the catalog lists them, not another's better one.
		expect(chooseModel([], [{ provider: "pv_own", id: "local" }, ...all])).toEqual({ provider: "pv_own", modelId: "local" });
	});

	it("tells the person why the model request failed, with the provider's own words and no credential, and always names the model", async () => {
		faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: '400 {"error":{"type":"invalid_request_error","message":"model: not-a-model; key sk-ant-api03-abcdefghijklmnopqrstuvwx"}}' })]);
		const refused = await s.forge.start(ada, startReq("pi-model-refused", { harness: "pi" }));
		await worker().step(refused.threadId);
		const row = await s.store.get(refused.threadId);
		expect(row).toMatchObject({ state: "failed", stateReason: "error" });
		expect(row!.stateDetail).toMatch(/^The model request failed on faux\/faux-model: HTTP 400 \(invalid_request_error\): model: not-a-model/);
		expect(row!.stateDetail).not.toContain("sk-ant-api03");
		faux.setResponses([fauxAssistantMessage([], { stopReason: "error" })]);
		const silent = await s.forge.start(ada, startReq("pi-model-silent", { harness: "pi" }));
		await worker().step(silent.threadId);
		expect((await s.store.get(silent.threadId))!.stateDetail).toMatch(/^The model request failed on faux\/faux-model: /);
	});
});
