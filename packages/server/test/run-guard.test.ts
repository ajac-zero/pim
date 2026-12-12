// What keeps a chat from staying busy for ever: a model stream that goes silent is cut off (and, before any output, the request goes to the next model), and a tool whose
// work never ends is stopped by the person's stop or by its timeout. The Runner's own stop and watchdog are tested in runtime/test/runner.test.ts.
import { describe, expect, it } from "vitest";
import { createAssistantMessageEventStream, createModels } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { REPLY_REMINDER } from "@pim/shared/transcript";
import { stoppable } from "../src/agent-tools.ts";
import { type CooldownStore, createFailover, failureMessage, isMalformedImageError, normalizeContextImages, stripContextImages, turnOf, WITHOUT_IMAGES_NOTE } from "../src/provider-failover.ts";

const never = () => new Promise<never>(() => {});

describe("a silent model stream", () => {
	const rig = () => {
		const faux = fauxProvider({ provider: "faux", models: [{ id: "a" }, { id: "b" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		return { faux, models };
	};
	const ask = (models: any, id: string, signal?: AbortSignal) => models.stream(models.getModel("faux", id), { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, { signal }).result();

	it("goes to the next model when it stalls before any output, and cools the one that stalled", async () => {
		const { faux, models } = rig();
		const failover = createFailover({ stallMs: 150, stallRetryMs: 10 });
		failover.setChain("o", { provider: "faux", id: "a" }, [{ provider: "faux", id: "a" }, { provider: "faux", id: "b" }]);
		// The silent model is asked once more before the next one is.
		faux.setResponses([never, never, fauxAssistantMessage("from b")]);
		const message = await ask(failover.wrap(models, "o"), "a");
		expect(message.stopReason).toBe("stop");
		expect(JSON.stringify(message.content)).toContain("from b");
		// The message records the model that answered, not the one the chat asked for: what every transcript's model label is read from.
		expect([message.provider, message.model]).toEqual(["faux", "b"]);
		expect(failover.isCooling("o", { provider: "faux", id: "a" })).toBe(true);
	});

	it("ends with a visible error when nothing else can answer, and with an aborted message when the person stops it", async () => {
		const { faux, models } = rig();
		const failover = createFailover({ stallMs: 150, stallRetryMs: 10 });
		faux.setResponses([never, never]);
		const message = await ask(failover.wrap(models, "o"), "a");
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toMatch(/timed out.*nothing/);

		faux.setResponses([never]);
		const stop = new AbortController();
		const pending = ask(createFailover({ stallMs: 60_000 }).wrap(models, "o"), "a", stop.signal);
		setTimeout(() => stop.abort(), 50);
		expect((await pending).stopReason).toBe("aborted");
	});
});

describe("a stalled model is asked once more, then replaced for the rest of the turn", () => {
	const rig = () => {
		const faux = fauxProvider({ provider: "faux", models: [{ id: "a" }, { id: "b" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		return { faux, models };
	};
	const events: { kind: string; detail: Record<string, unknown> }[] = [];
	const failover = (extra: Parameters<typeof createFailover>[0] = {}) => {
		events.length = 0;
		const f = createFailover({ stallMs: 100, stallRetryMs: 20, event: (_o, kind, detail) => void events.push({ kind, detail }), ...extra });
		f.setChain("o", { provider: "faux", id: "a" }, [{ provider: "faux", id: "a" }, { provider: "faux", id: "b" }]);
		return f;
	};
	const user = (text: string, timestamp: number) => ({ role: "user", content: text, timestamp });
	const ask = (models: any, messages: unknown[], signal?: AbortSignal) => models.stream(models.getModel("faux", "a"), { messages }, { signal, sessionId: "s1" }).result();
	const from = (m: any) => JSON.stringify(m.content);
	const limited = (text: string) => fauxAssistantMessage([], { stopReason: "error", errorMessage: text });

	it("asks the same model again after a stall, and says so, without cooling it", async () => {
		const { faux, models } = rig();
		const f = failover();
		faux.setResponses([never, fauxAssistantMessage("from a")]);
		const message = await ask(f.wrap(models, "o"), [user("hi", 1)]);
		expect(from(message)).toContain("from a");
		expect(faux.state.callCount).toBe(2);
		expect(f.isCooling("o", { provider: "faux", id: "a" })).toBe(false);
		expect(events.map((e) => e.kind)).toEqual(["model_call_failed"]);
		expect(events[0]!.detail).toMatchObject({ retrying: true, tryingNext: false, note: "model stalled; retrying once" });
	});

	it("falls back after the second stall, about two idle limits and a pause later", async () => {
		const { faux, models } = rig();
		const f = failover();
		faux.setResponses([never, never, fauxAssistantMessage("from b")]);
		const started = Date.now();
		const message = await ask(f.wrap(models, "o"), [user("hi", 1)]);
		const took = Date.now() - started;
		expect(from(message)).toContain("from b");
		expect(took).toBeGreaterThanOrEqual(2 * 100 + 20 - 10);
		expect(took).toBeLessThan(2 * 100 + 20 + 400);
		expect(f.isCooling("o", { provider: "faux", id: "a" })).toBe(true);
		expect(events.map((e) => e.kind)).toEqual(["model_call_failed", "model_call_failed", "provider_cooldown", "failover"]);
		expect(events.filter((e) => e.kind === "model_call_failed").map((e) => e.detail.note)).toEqual(["model stalled; retrying once", "model stalled twice; falling back"]);
	});

	it("ends with the timeout error when the only model stalls twice", async () => {
		const { faux, models } = rig();
		const f = createFailover({ stallMs: 80, stallRetryMs: 10 });
		faux.setResponses([never, never]);
		const message = await ask(f.wrap(models, "o"), [user("hi", 1)]);
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toMatch(/timed out/);
		expect(faux.state.callCount).toBe(2);
	});

	it("does not ask again after quota, a refused credential or an invalid request", async () => {
		for (const [text, next] of [["429 rate limit reached: usage limit", true], ["401 unauthorized", true], ["400 invalid_request_error: bad", false]] as const) {
			const { faux, models } = rig();
			faux.setResponses([limited(text), fauxAssistantMessage("from b")]);
			const message = await ask(failover().wrap(models, "o"), [user("hi", 1)]);
			expect(faux.state.callCount, text).toBe(next ? 2 : 1);
			expect(message.stopReason, text).toBe(next ? "stop" : "error");
			expect(events.some((e) => e.detail.retrying), text).toBe(false);
		}
	});

	it("keeps the fallback for the rest of the turn, and goes back to the agent's model on the next message", async () => {
		const { faux, models } = rig();
		const f = failover({ cooldowns: { transientMs: 1 } });
		const wrapped = f.wrap(models, "o");
		faux.setResponses([never, never, fauxAssistantMessage("b1")]);
		const turn = [user("hi", 1)];
		const first: any = await ask(wrapped, turn);
		expect(first.model).toBe("b");
		await new Promise((r) => setTimeout(r, 30));
		expect(f.isCooling("o", { provider: "faux", id: "a" })).toBe(false);
		// A later request of the same turn (after a tool round and the harness's reminder to answer) is b's, though a's cooldown has ended.
		const round = [...turn, first, { role: "toolResult", toolCallId: "t", toolName: "x", content: [], isError: false, timestamp: 2 }, user(REPLY_REMINDER, 3)];
		faux.setResponses([fauxAssistantMessage("b2")]);
		expect(((await ask(wrapped, round)) as any).model).toBe("b");
		// The person's next message is another turn: a is asked first again.
		faux.setResponses([fauxAssistantMessage("a3")]);
		expect(((await ask(wrapped, [...round, user("again", 9)])) as any).model).toBe("a");
		expect(events.filter((e) => e.kind === "failover")).toHaveLength(1);
	});

	const told = (m: any) => m.modelNotices;

	it("tells the person once about each retry and each fallback, on the answer of the request they happened in", async () => {
		const { faux, models } = rig();
		const wrapped = failover({ cooldowns: { transientMs: 1 } }).wrap(models, "o");
		// A stall that the second try answers: a retry, and no fallback.
		faux.setResponses([never, fauxAssistantMessage("again a")]);
		const retried: any = await ask(wrapped, [user("hi", 1)]);
		expect(retried.model).toBe("a");
		expect(told(retried)).toEqual([{ kind: "retry", model: "a" }]);
		// Two stalls: the retry and the fallback, in the order they happened, naming both models.
		faux.setResponses([never, never, fauxAssistantMessage("from b")]);
		const turn = [user("again", 10)];
		const first: any = await ask(wrapped, turn);
		expect(first.model).toBe("b");
		expect(told(first)).toEqual([{ kind: "retry", model: "a" }, { kind: "fallback", from: "a", to: "b", cause: "stalled" }]);
		// The rest of the turn runs on b without a word: a later request that finds the fallback kept has nothing to tell, though a's cooldown ended.
		await new Promise((r) => setTimeout(r, 30));
		faux.setResponses([fauxAssistantMessage("b2")]);
		const round = [...turn, first, { role: "toolResult", toolCallId: "t", toolName: "x", content: [], isError: false, timestamp: 11 }];
		const later: any = await ask(wrapped, round);
		expect(later.model).toBe("b");
		expect(told(later)).toBeUndefined();
		// The next message is a new turn, asked of a, which says nothing either.
		faux.setResponses([fauxAssistantMessage("a3")]);
		expect(told(await ask(wrapped, [...round, later, user("next", 20)]))).toBeUndefined();
		// The admin's events are told as before.
		expect(events.filter((e) => e.kind === "failover")).toHaveLength(1);
		expect(events.some((e) => e.detail.note === "model stalled; retrying once")).toBe(true);
	});

	it("words a fallback after a failure, not a stall, as the model having been unavailable", async () => {
		const { faux, models } = rig();
		faux.setResponses([limited("429 rate limit reached"), fauxAssistantMessage("from b")]);
		const message: any = await ask(failover().wrap(models, "o"), [user("hi", 1)]);
		expect(told(message)).toEqual([{ kind: "fallback", from: "a", to: "b", cause: "failed" }]);
	});

	it("says nothing for a request that needed nothing, and keeps the notices on the failure when every model failed", async () => {
		const { faux, models } = rig();
		faux.setResponses([fauxAssistantMessage("fine")]);
		expect(told(await ask(failover().wrap(models, "o"), [user("hi", 1)]))).toBeUndefined();
		const only = createFailover({ stallMs: 80, stallRetryMs: 10 });
		faux.setResponses([never, never]);
		const failed: any = await ask(only.wrap(models, "o"), [user("hi", 1)]);
		expect(failed.stopReason).toBe("error");
		expect(told(failed)).toEqual([{ kind: "retry", model: "a" }]);
	});

	it("does not announce a retry the person's stop cut short", async () => {
		const { faux, models } = rig();
		faux.setResponses([never, fauxAssistantMessage("never asked")]);
		const stop = new AbortController();
		setTimeout(() => stop.abort(), 200);
		const message: any = await ask(createFailover({ stallMs: 50, stallRetryMs: 60_000 }).wrap(models, "o"), [user("hi", 1)], stop.signal);
		expect(message.stopReason).toBe("aborted");
		expect(told(message)).toBeUndefined();
	});

	it("counts a turn by the person's messages only: the notices are on the answer, not a message of their own", () => {
		const answer = { role: "assistant", content: [], timestamp: 2, modelNotices: [{ kind: "retry", model: "a" }] };
		expect(turnOf({ messages: [user("hi", 1), answer] })).toBe(turnOf({ messages: [user("hi", 1)] }));
		expect(turnOf({ messages: [user("hi", 1), answer, user("again", 3)] })).not.toBe(turnOf({ messages: [user("hi", 1), answer] }));
	});

	it("stops at once when the person stops it during the pause", async () => {
		const { faux, models } = rig();
		const f = createFailover({ stallMs: 50, stallRetryMs: 60_000 });
		faux.setResponses([never, fauxAssistantMessage("never asked")]);
		const stop = new AbortController();
		setTimeout(() => stop.abort(), 200);
		const started = Date.now();
		const message = await ask(f.wrap(models, "o"), [user("hi", 1)], stop.signal);
		expect(message.stopReason).toBe("aborted");
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(faux.state.callCount).toBe(1);
	});
});

describe("a tool that never returns", () => {
	const hung = (timeoutMs?: number) => stoppable(defineTool({ name: "hung", description: "x", parameters: Type.Object({}), execute: never } as never) as never, timeoutMs) as any;

	it("ends with the stop, even though its own work ignores the abort signal", async () => {
		const stop = new AbortController();
		const call = hung().execute({}, {}, { abortSignal: stop.signal });
		setTimeout(() => stop.abort(new Error("stopped")), 30);
		await expect(call).rejects.toThrow("stopped");
	});

	it("ends with an error result at its timeout, and a tool that returns is untouched", async () => {
		const result = await hung(80).execute({}, {}, { abortSignal: new AbortController().signal });
		expect(result.isError).toBe(true);
		expect(result.output[0].text).toMatch(/did not finish/);
		const quick = stoppable(defineTool({ name: "q", description: "x", parameters: Type.Object({}), execute: async () => ({ output: [{ type: "text", text: "ok" }] }) } as never) as never, 50) as any;
		expect((await quick.execute({}, {}, { abortSignal: new AbortController().signal })).output[0].text).toBe("ok");
	});
});

describe("cooldowns and failover across Runners", () => {
	const rig = () => {
		const faux = fauxProvider({ provider: "faux", models: [{ id: "a" }, { id: "b" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		return { faux, models };
	};
	const ask = (models: any, id: string) => models.stream(models.getModel("faux", id), { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, {}).result();
	const limited = (blocks: unknown[] = []) => fauxAssistantMessage(blocks as never, { stopReason: "error", errorMessage: "429 rate limit reached" });
	const memoryStore = (): CooldownStore => {
		const rows = new Map<string, number>();
		return { load: async () => new Map(rows), save: async (_o, provider, id, until) => void rows.set(`${provider}/${id}`, until) };
	};
	const chain = (f: ReturnType<typeof createFailover>) => f.setChain("o", { provider: "faux", id: "a" }, [{ provider: "faux", id: "a" }, { provider: "faux", id: "b" }]);

	it("a model one Runner found down is skipped by another, which never calls it", async () => {
		const store = memoryStore();
		const first = rig();
		const one = createFailover({ store });
		chain(one);
		first.faux.setResponses([limited(), fauxAssistantMessage("from b")]);
		expect(JSON.stringify((await ask(one.wrap(first.models, "o"), "a")).content)).toContain("from b");

		// A second Runner, with its own memory and the same store, asks for `a` and is answered by `b` at once: `a` is given no request.
		const second = rig();
		const two = createFailover({ store });
		chain(two);
		second.faux.setResponses([fauxAssistantMessage("b again")]);
		expect(JSON.stringify((await ask(two.wrap(second.models, "o"), "a")).content)).toContain("b again");
		expect(second.faux.state.callCount).toBe(1);
		expect(two.isCooling("o", { provider: "faux", id: "a" })).toBe(true);
	});

	it("goes to the next model when a request fails after only thinking, and never after an answer began", async () => {
		const { faux, models } = rig();
		const failover = createFailover({});
		chain(failover);
		faux.setResponses([limited([{ type: "thinking", thinking: "let me see" }]), fauxAssistantMessage("from b")]);
		const events: string[] = [];
		const stream = failover.wrap(models, "o").stream(models.getModel("faux", "a")!, { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never, {});
		for await (const e of stream) events.push(e.type);
		expect(JSON.stringify((await stream.result()).content)).toContain("from b");
		expect(events).not.toContain("error");

		// Text already shown is final: the failure ends the turn, and `b` is not asked.
		const cooled = createFailover({});
		chain(cooled);
		const again = rig();
		again.faux.setResponses([limited([{ type: "text", text: "half an answer" }]), fauxAssistantMessage("from b")]);
		const message = await ask(cooled.wrap(again.models, "o"), "a");
		expect(message.stopReason).toBe("error");
		expect(JSON.stringify(message.content)).toContain("half an answer");
		expect(again.faux.state.callCount).toBe(1);
	});
});

describe("a picture a provider cannot decode", () => {
	const MALFORMED = `400 {"error":{"message":"The provided file is malformed or corrupted and could not be decoded.","type":"INVALID_ARGUMENT"}}`;
	// A 1x1 PNG (its signature is what this layer checks) and SVG bytes declared as a PNG.
	const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
	const svgAsPng = { type: "image", data: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>`).toString("base64"), mimeType: "image/png" };
	const jpegBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("rest of a jpeg")]).toString("base64");
	const poisoned = () => ({
		messages: [
			{ role: "user", content: [{ type: "text", text: "look" }, svgAsPng], timestamp: 1 },
			{ role: "toolResult", toolCallId: "t1", toolName: "shot", content: [{ type: "text", text: "taken" }, { type: "image", data: jpegBytes, mimeType: "image/png" }], isError: false, timestamp: 2 },
			{ role: "user", content: "and this?", timestamp: 3 },
		],
	});

	it("recognizes the refusal, and normalizes or strips a history's pictures without mutating it", () => {
		expect(isMalformedImageError(MALFORMED)).toBe(true);
		expect(isMalformedImageError("400 INVALID_ARGUMENT: bad request")).toBe(false);
		expect(isMalformedImageError(undefined)).toBe(false);

		const context = poisoned();
		const normalized = normalizeContextImages(context);
		const [user, result, plain] = normalized.messages;
		// The SVG declared as a PNG is a placeholder; the JPEG declared as a PNG is itself, type corrected.
		expect(user.content[1]).toMatchObject({ type: "text", text: expect.stringContaining("not a PNG, JPEG, GIF or WebP") });
		expect(result.content[1]).toEqual({ type: "image", data: jpegBytes, mimeType: "image/jpeg" });
		expect(plain).toBe(context.messages[2]);
		// The history as it stands is untouched: the same bad picture is still in it, to be left out again next time.
		expect(context.messages[0]!.content[1]).toBe(svgAsPng);

		const stripped = stripContextImages(normalized);
		for (const message of stripped.messages) {
			if (Array.isArray(message.content)) expect(message.content.some((part: any) => part.type === "image")).toBe(false);
		}
		expect(stripped.messages[1].content[1]).toMatchObject({ type: "text", text: expect.stringContaining("could not be decoded by the provider") });

		const bare = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		expect(normalizeContextImages(bare)).toBe(bare);
		expect(stripContextImages(bare)).toBe(bare);
	});

	/** A models stand-in that records the context of every call and answers from a queue: refused for its picture, or fine. */
	const rig = (answers: ("malformed" | "ok")[]) => {
		const seen: { model: string; context: any }[] = [];
		const queue = [...answers];
		const models: any = {
			getModel: (provider: string, id: string) => ({ provider, id, api: "google-generative-ai" }),
			getAuth: async () => ({}),
			stream(model: any, context: any, options: any = {}) {
				seen.push({ model: model.id, context });
				const out = createAssistantMessageEventStream();
				const answer = queue.shift() ?? "ok";
				void (async () => {
					await options.onPayload?.();
					const message: any = failureMessage(model, MALFORMED, "error", 5);
					if (answer === "malformed") out.push({ type: "error", reason: "error", error: message } as never);
					else {
						Object.assign(message, { stopReason: "stop", content: [{ type: "text", text: "ok" }], errorMessage: undefined });
						out.push({ type: "done", reason: "stop", message } as never);
					}
					out.end(message);
				})();
				return out;
			},
		};
		const events: { kind: string; detail: Record<string, unknown> }[] = [];
		const failover = createFailover({ event: (_o, kind, detail) => void events.push({ kind, detail }) });
		failover.setChain("o", { provider: "gw", id: "a" }, [{ provider: "gw", id: "a" }, { provider: "gw", id: "b" }]);
		const ask = (context: any) => failover.wrap(models, "o").stream(models.getModel("gw", "a"), context, {}).result();
		return { seen, failover, events, ask };
	};
	const imagesIn = (context: any) => context.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((part: any) => part.type === "image");

	it("leaves a bad picture out of the request before it is sent, so the chat goes on", async () => {
		const { seen, ask } = rig(["ok"]);
		const message: any = await ask(poisoned());
		expect(message.stopReason).toBe("stop");
		expect(seen).toHaveLength(1);
		expect(imagesIn(seen[0]!.context)).toEqual([{ type: "image", data: jpegBytes, mimeType: "image/jpeg" }]);
		expect(JSON.stringify(seen[0]!.context)).toContain("not a PNG, JPEG, GIF or WebP");
	});

	it("is made once more on the same model without its images when a provider still refuses a picture, and the model is not cooled", async () => {
		const { seen, failover, events, ask } = rig(["malformed", "ok"]);
		const context = { messages: [{ role: "toolResult", toolCallId: "t1", toolName: "shot", content: [{ type: "text", text: "taken" }, { type: "image", data: PNG, mimeType: "image/png" }], isError: false, timestamp: 2 }] };
		const message: any = await ask(context);
		expect(message.stopReason).toBe("stop");
		expect(seen.map((s) => s.model)).toEqual(["a", "a"]);
		expect(imagesIn(seen[0]!.context)).toHaveLength(1);
		expect(imagesIn(seen[1]!.context)).toEqual([]);
		expect(JSON.stringify(seen[1]!.context)).toContain("could not be decoded by the provider");
		expect(failover.isCooling("o", { provider: "gw", id: "a" })).toBe(false);
		expect(events).toContainEqual({ kind: "model_call_failed", detail: expect.objectContaining({ model: "a", tryingNext: false, note: WITHOUT_IMAGES_NOTE }) });
	});

	it("gives up after that one retry, and does not retry at all where the request carried no picture", async () => {
		const refused = rig(["malformed", "malformed", "ok"]);
		const context = { messages: [{ role: "user", content: [{ type: "image", data: PNG, mimeType: "image/png" }], timestamp: 1 }] };
		const failed: any = await refused.ask(context);
		expect(failed.stopReason).toBe("error");
		expect(failed.errorMessage).toBe(MALFORMED);
		expect(refused.seen).toHaveLength(2);

		const bare = rig(["malformed", "ok"]);
		const noPicture: any = await bare.ask({ messages: [{ role: "user", content: "hi", timestamp: 0 }] });
		expect(noPicture.stopReason).toBe("error");
		expect(bare.seen).toHaveLength(1);
	});
});
