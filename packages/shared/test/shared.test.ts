import { readdirSync, readFileSync } from "node:fs";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { describe, expect, it } from "vitest";
import { codingWakeText } from "../src/coding-wake";
import { base64UrlDecode, base64UrlEncode } from "../src/encoding";
import { API_KEY_HARNESSES, apiKeyEntry, apiKeyProblem, HARNESS_API_KEYS, HARNESS_DISCLOSURES, HARNESS_FILES, HARNESSES, isApiKeyHarness, isLoginHarness, LOGIN_HARNESSES, museModelProblem } from "../src/harnesses";
import { dispatch, HttpError, match, type Route, routeOf } from "../src/http";
import { normalizeImagePart, sniffImage } from "../src/image";
import { maskCode } from "../src/markdown-code";
import { quotaDelta, type HarnessQuotaSnapshot } from "../src/quota";
import { redact, redactSecrets } from "../src/redact";
import { ampProjectUrl, isRepository, normalizeRepository, repositoryAllowed } from "../src/repository";
import { thinkingLevelFor } from "../src/thinking";
import { pimThemes } from "../src/theme-data/index";
import { PimThemes } from "../src/themes";
import { CUT_OFF_REMINDER, finalReply, fromPerson, isReplyReminder, noReply, projectEntries, REPLY_REMINDER, replyOfProjected, replyOwed, replyProvenance, sendProvenance, withProvenance } from "../src/transcript";
import { widgetNamesIn, WIDGET_FENCE } from "../src/widgets";

/** The harness's reminder in chats from before agents answered in plain text. */
const DELIVERY_REMINDER = "[Delivery required] Use send_to_user to deliver your answer now.";

describe("base64url", () => {
	it("round-trips bytes that base64 would pad and escape", () => {
		const bytes = new Uint8Array([251, 255, 190, 1, 2]);
		const text = base64UrlEncode(bytes);
		expect(text).toBe("-_--AQI");
		expect([...base64UrlDecode(text)]).toEqual([...bytes]);
	});
});

describe("a picture bound for a model", () => {
	// Only the signatures matter to this check; whether the pixels decode whole is the fitting layer's
	// question, tested where sharp lives. Each kind's own magic bytes, and their base64.
	const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest of a png")]);
	const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("rest of a jpeg")]);
	const gif = Buffer.from("GIF89a rest of a gif");
	const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([4, 0, 0, 0]), Buffer.from("WEBP rest")]);
	const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>`);
	const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

	it("reads the type from the bytes, whatever was declared, and hands back canonical base64", () => {
		expect(sniffImage(png)).toBe("image/png");
		expect(sniffImage(svg)).toBeNull();
		expect(normalizeImagePart({ data: b64(png), mimeType: "image/png" })).toEqual({ type: "image", data: b64(png), mimeType: "image/png" });
		// The wrong declared type is corrected from the bytes, as providers reject a mismatch outright.
		expect(normalizeImagePart({ data: b64(jpeg), mimeType: "image/png" })).toEqual({ type: "image", data: b64(jpeg), mimeType: "image/jpeg" });
		expect(normalizeImagePart({ data: b64(gif) })).toMatchObject({ type: "image", mimeType: "image/gif" });
		expect(normalizeImagePart({ data: b64(webp) })).toMatchObject({ type: "image", mimeType: "image/webp" });
		// Wrapped lines, missing padding and the URL-safe alphabet all read as the same picture.
		const wrapped = `${b64(png).slice(0, 12)}\n${b64(png).slice(12).replace(/=+$/, "")}`;
		expect(normalizeImagePart({ data: wrapped, mimeType: "image/png" })).toEqual({ type: "image", data: b64(png), mimeType: "image/png" });
		expect(normalizeImagePart({ data: `data:image/png;base64,${b64(png)}` })).toEqual({ type: "image", data: b64(png), mimeType: "image/png" });
		// A picture larger than one encoding piece still comes back byte for byte.
		const large = Buffer.concat([png, Buffer.from(Array.from({ length: 70_000 }, (_, i) => i % 251))]);
		expect(normalizeImagePart({ data: b64(large), mimeType: "image/png" })).toEqual({ type: "image", data: b64(large), mimeType: "image/png" });
	});

	it("becomes a placeholder naming what was dropped, for each way a picture can be unusable", () => {
		// Not a picture in these bytes at all, including an SVG declared as a PNG (the harness's old default).
		expect(normalizeImagePart({ data: b64(svg), mimeType: "image/png" })).toEqual({ type: "text", text: expect.stringContaining("(declared image/png)") });
		expect(normalizeImagePart({ data: b64(svg), mimeType: "image/svg+xml" })).toMatchObject({ type: "text", text: expect.stringContaining("not a PNG, JPEG, GIF or WebP") });
		// Not base64, and base64 cut so its last character carries no byte.
		expect(normalizeImagePart({ data: "!!!not-base64!!!", mimeType: "image/png" })).toMatchObject({ type: "text", text: expect.stringContaining("not valid base64") });
		expect(normalizeImagePart({ data: b64(jpeg).slice(0, 9), mimeType: "image/jpeg" })).toMatchObject({ type: "text", text: expect.stringContaining("not valid base64") });
		// A URL with no bytes: providers behind a gateway cannot be counted on to fetch it, and the Google
		// converter sends no bytes for one at all.
		expect(normalizeImagePart({ url: "https://example.com/x.png", mimeType: "image/png" })).toMatchObject({ type: "text", text: expect.stringContaining("given as a URL") });
		expect(normalizeImagePart({ mimeType: "image/png" })).toMatchObject({ type: "text", text: expect.stringContaining("carried no image data") });
		// Over the caller's own limit for one picture.
		expect(normalizeImagePart({ data: b64(png), mimeType: "image/png" }, { maxBytes: 8 })).toMatchObject({ type: "text", text: expect.stringContaining("over the 8 byte limit") });
	});
});

describe("routes", () => {
	const routes: Route[] = [
		["GET", "/things/:id", (params) => ({ id: params.id })],
		["POST", "/things/:id", () => {
			throw new HttpError(409, "taken", { error: "taken", code: "x" });
		}],
	];

	it("answers with the handler's value, its error, 405 for another method and 404 for another path", async () => {
		const get = await dispatch(routes, new Request("https://pim.test/things/a%20b"), "/things/a%20b");
		expect(await get.json()).toEqual({ id: "a b" });
		const post = await dispatch(routes, new Request("https://pim.test/things/1", { method: "POST" }), "/things/1");
		expect([post.status, await post.json()]).toEqual([409, { error: "taken", code: "x" }]);
		expect((await dispatch(routes, new Request("https://pim.test/things/1", { method: "PUT" }), "/things/1")).status).toBe(405);
		expect((await dispatch(routes, new Request("https://pim.test/other"), "/other")).status).toBe(404);
	});

	it("names the pattern of a path, and only for whole matches", () => {
		expect(routeOf(routes, "/things/7")).toBe("/things/:id");
		expect(routeOf(routes, "/things/7/more")).toBeUndefined();
		expect(match("/a/:b", ["a", "x"])).toEqual({ b: "x" });
		expect(match("/a/:b", ["z", "x"])).toBeNull();
	});
});

describe("redaction", () => {
	it("hides credentials and keeps the words around them", () => {
		const token = `ghp_${"a1".repeat(18)}`;
		expect(redact(`pushed with ${token} today`)).toBe("pushed with [REDACTED] today");
		expect(redact("API_KEY=abcdef123456 ok")).toBe("API_KEY=[REDACTED] ok");
		expect(redactSecrets("failed: Authorization: Bearer abcdefghijklmnop")).not.toContain("abcdefghijklmnop");
		expect(redactSecrets("Rate limited, retry in 5 s")).toBe("Rate limited, retry in 5 s");
	});
});

describe("harness API keys", () => {
	it("checks a key's prefix and length", () => {
		const prefix = HARNESS_API_KEYS.amp.prefix;
		expect(apiKeyProblem("amp", `${prefix}${"x".repeat(20)}`)).toBeNull();
		expect(apiKeyProblem("amp", "short")).not.toBeNull();
	});
});

describe("Muse Code's sign-in", () => {
	it("takes a login and a key, the key in an entry of its own, and every other harness one or the other with its own entry", () => {
		expect(isLoginHarness("muse") && isApiKeyHarness("muse")).toBe(true);
		expect(apiKeyEntry("muse")).toBe("muse-api-key");
		expect(apiKeyEntry("amp")).toBe("amp");
		expect(apiKeyEntry("mistral-vibe")).toBe("vibe-api-key");
		// Muse Code and Mistral Vibe are both, and every harness is one of the two.
		expect(LOGIN_HARNESSES.filter((h) => (API_KEY_HARNESSES as readonly string[]).includes(h))).toEqual(["muse", "mistral-vibe"]);
		for (const harness of HARNESSES) expect(isLoginHarness(harness) || isApiKeyHarness(harness), harness).toBe(true);
		// Its login is one file under $HOME/.config, and has its disclosure.
		expect(HARNESS_FILES.muse).toEqual({ dir: ".config", files: ["muse/auth.json"] });
		expect(HARNESS_DISCLOSURES.muse.paragraphs.join(" ")).toMatch(/Contributor/);
	});

	it("gives Mistral Vibe a subscription login in its file token store, beside its key", () => {
		expect(isLoginHarness("mistral-vibe") && isApiKeyHarness("mistral-vibe")).toBe(true);
		expect(HARNESS_FILES["mistral-vibe"]).toEqual({ dir: ".vibe", env: "VIBE_HOME", files: ["auth_mechanism.json", "oidc_tokens.json"] });
		expect(HARNESS_DISCLOSURES["mistral-vibe"].title).toMatch(/account or API key/);
		expect(HARNESS_DISCLOSURES["mistral-vibe"].paragraphs.join(" ")).toMatch(/subscription is used/);
	});

	it("takes Meta's keys, which start with LLM_, and no other maker's", () => {
		expect(HARNESS_API_KEYS.muse.prefix).toBe("LLM_");
		expect(apiKeyProblem("muse", "LLM_1607358788850350_nx9abcdefghijklmnopLJY")).toBeNull();
		expect(apiKeyProblem("muse", "sgamp_abcdefghijklmnop1234567890")).toBe("This key should start with LLM_");
		expect(apiKeyProblem("muse", "LLM_ has spaces and is long enough")).not.toBeNull();
	});

	it("takes a Standard Muse model, `default`, and a Muse model it hasn't heard of, and refuses Contributor models, other makers' and anything shaped like a flag", () => {
		for (const model of ["muse-ember-1.1", "muse-ember-1.0", "muse-spark-1.1", "muse-spark-1.2", "muse-spark-1.3", "default", "Default", "muse-spark-2.0", "muse-wonder-1"]) expect(museModelProblem(model), model).toBeNull();
		for (const model of ["muse-spark-1.2Contributor", "muse-spark-1.2-contributor", "muse-ember-1.1-CONTRIBUTOR", "Contributor"]) expect(museModelProblem(model), model).toMatch(/Contributor model/);
		for (const model of ["", "llama-4", "gpt-6", "--yolo", "-c", "muse-spark-1.2 --yolo", "muse-", "muse--x", "muse-spark-1.2\n--yolo", "MUSE-SPARK-1.2", "muse_spark"]) expect(museModelProblem(model), JSON.stringify(model)).toMatch(/Muse models/);
	});
});

describe("subscription quota", () => {
	const snapshot = (buckets: HarnessQuotaSnapshot["buckets"], capturedAt = "2026-12-12T10:00:00.000Z"): HarnessQuotaSnapshot => ({ harness: "muse", plan: "pro", capturedAt, buckets });

	it("counts a turn's growth in each window, amounts included", () => {
		const before = snapshot([
			{ id: "5h", label: "5h", window: "5h", usedPercent: 10, remainingPercent: 90, resetsAt: "2026-12-12T14:00:00.000Z" },
			{ id: "vibe_budget", label: "Vibe budget", window: "monthly", usedPercent: 25, remainingPercent: 75, used: 5, limit: 20, currency: "EUR" },
		]);
		const after = snapshot([
			{ id: "5h", label: "5h", window: "5h", usedPercent: 13.5, remainingPercent: 86.5, resetsAt: "2026-12-12T14:00:00.000Z" },
			{ id: "vibe_budget", label: "Vibe budget", window: "monthly", usedPercent: 30, remainingPercent: 70, used: 6, limit: 20, currency: "EUR" },
		]);
		expect(quotaDelta(before, after)).toEqual({
			harness: "muse",
			capturedAt: "2026-12-12T10:00:00.000Z",
			sharedOverlap: false,
			buckets: [
				{ id: "5h", usedPercent: 3.5 },
				{ id: "vibe_budget", usedPercent: 5, used: 1 },
			],
		});
	});

	it("marks a window that reset between the readings and counts only the new window's use", () => {
		const before = snapshot([{ id: "5h", label: "5h", window: "5h", usedPercent: 98, remainingPercent: 2, resetsAt: "2026-12-12T10:00:00.000Z" }]);
		const after = snapshot([{ id: "5h", label: "5h", window: "5h", usedPercent: 4, remainingPercent: 96, resetsAt: "2026-12-12T15:00:00.000Z" }]);
		expect(quotaDelta(before, after)?.buckets).toEqual([{ id: "5h", usedPercent: 4, reset: true }]);
	});

	it("carries a shared overlap, counts a new window whole, and says nothing without both readings", () => {
		const before = snapshot([{ id: "5h", label: "5h", window: "5h", usedPercent: 10, remainingPercent: 90 }]);
		const after = snapshot([
			{ id: "5h", label: "5h", window: "5h", usedPercent: 12, remainingPercent: 88 },
			{ id: "weekly", label: "Weekly", window: "weekly", usedPercent: 40, remainingPercent: 60 },
		]);
		expect(quotaDelta(before, after, true)).toMatchObject({ sharedOverlap: true, buckets: [{ id: "5h", usedPercent: 2 }, { id: "weekly", usedPercent: 40 }] });
		expect(quotaDelta(null, after)).toBeNull();
		expect(quotaDelta(before, null)).toBeNull();
		expect(quotaDelta(before, snapshot([]))).toBeNull();
	});
});

describe("transcript", () => {
	it("tells a person's message from Pim's own notices", () => {
		expect(fromPerson("hello")).toBe(true);
		expect(fromPerson("[Introduction]")).toBe(false);
		expect(fromPerson("[From Ada]\nPlease find a flight")).toBe(false);
	});

	it("does not show an answer that stopped with nothing in it, but shows an error or an aborted answer that has none", () => {
		const answer = (id: number, stopReason: string, content: unknown[]) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content, stopReason, timestamp: id }] }) as never;
		const shown = projectEntries([
			answer(1, "stop", [{ type: "text", text: "\n" }, { type: "thinking", thinking: "" }]),
			answer(2, "stop", []),
			answer(3, "stop", [{ type: "text", text: "Hi" }]),
			answer(4, "error", []),
			answer(5, "aborted", []),
		]);
		expect(shown.map((m) => m.id)).toEqual(["3", "4", "5"]);
	});
});

describe("pictures in a projected transcript", () => {
	const sha = "a".repeat(64);
	const entry = (id: number, message: object) => ({ id, kind: "pi.message", model: [message] }) as never;

	it("shows a stored picture by its address, with no bytes, in a person's message and in a tool's result", () => {
		const [user, tool] = projectEntries([
			entry(1, { role: "user", content: [{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", mediaRef: { sha256: sha, bytes: 12 } }], timestamp: 1 }),
			entry(2, { role: "toolResult", toolCallId: "c", toolName: "codemode", content: [{ type: "image", mimeType: "image/jpeg", mediaRef: { sha256: sha, bytes: 12 } }], isError: false, timestamp: 2 }),
		]);
		const picture = { type: "image", mimeType: "image/png", url: `/api/media/${sha}`, sha256: sha, bytes: 12 };
		expect(user!.parts).toEqual([{ type: "text", text: "look" }, picture]);
		expect(tool!.parts[0]).toMatchObject({ type: "tool-result", content: [{ ...picture, mimeType: "image/jpeg" }] });
		expect(JSON.stringify([user, tool])).not.toContain('"data"');
	});

	it("still shows a picture an entry holds inline as it was, and leaves a malformed reference alone", () => {
		const inline = { type: "image", data: "QUJD", mimeType: "image/png" };
		const odd = { type: "image", mimeType: "image/png", mediaRef: { sha256: "../../etc", bytes: 1 } };
		const [shown] = projectEntries([entry(1, { role: "user", content: [inline, odd], timestamp: 1 })]);
		expect(shown!.parts).toEqual([inline, odd]);
	});
});

describe("the notices of a model that was asked again or replaced", () => {
	const retry = { kind: "retry", model: "gemini-4-neon" };
	const fallback = { kind: "fallback", from: "gemini-4-neon", to: "gpt-6.1-sol", cause: "stalled" };
	const answer = (id: number, content: unknown[], modelNotices?: unknown, stopReason = "stop") => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content, stopReason, timestamp: id, ...(modelNotices === undefined ? {} : { modelNotices }) }] }) as never;

	it("go with the assistant message of the request they happened in, and the stored shape is checked", () => {
		const [shown, plain, odd] = projectEntries([answer(1, [{ type: "text", text: "Hi" }], [retry, fallback]), answer(2, [{ type: "text", text: "Hi" }]), answer(3, [{ type: "text", text: "Hi" }], [{ kind: "x" }, { kind: "retry" }, { kind: "fallback", from: "a", to: "b" }])]);
		expect(shown).toMatchObject({ role: "assistant", notices: [retry, fallback] });
		expect(plain && "notices" in plain).toBe(false);
		// What does not have the shape is left out; a fallback of no stated cause is a failure.
		expect(odd?.notices).toEqual([{ kind: "fallback", from: "a", to: "b", cause: "failed" }]);
	});

	it("are still told by a request that answered with nothing, as a notice of their own, and an empty answer without them stays hidden", () => {
		const shown = projectEntries([answer(1, [{ type: "text", text: "\n" }], [retry]), answer(2, [{ type: "text", text: "\n" }])]);
		expect(shown).toEqual([{ id: "1", role: "notice", parts: [], timestamp: 1, notices: [retry] }]);
	});

	it("open no new work for a send's provenance, which counts the same models with them as without", () => {
		const send = { type: "toolCall", id: "a", name: "send_to_user", arguments: { message: "Hi" } };
		const search = { type: "toolCall", id: "s", name: "web_search", arguments: {} };
		const neon = { provider: "ai-gateway", model: "gemini-4-neon" };
		const sol = { provider: "openai", model: "gpt-6.1-sol" };
		const entries = (notices?: unknown) => [
			{ id: 1, kind: "pi.message", model: [{ role: "user", content: "Go", timestamp: 1 }] },
			{ id: 2, kind: "pi.assistant", model: [{ role: "assistant", content: [search], stopReason: "toolUse", timestamp: 2, ...neon, ...(notices ? { modelNotices: notices } : {}) }] },
			{ id: 3, kind: "pi.message", model: [{ role: "toolResult", toolCallId: "s", toolName: "web_search", content: [], isError: false, timestamp: 3 }] },
			{ id: 4, kind: "pi.assistant", model: [{ role: "assistant", content: [send], stopReason: "stop", timestamp: 4, ...sol, ...(notices ? { modelNotices: notices } : {}) }] },
		] as never[];
		const told = sendProvenance(entries([retry, fallback]), "start");
		expect(told).toEqual(sendProvenance(entries(), "start"));
		expect(told?.a?.contributors.map((m) => m.model)).toEqual(["gemini-4-neon", "gpt-6.1-sol"]);
	});
});

describe("a message's model", () => {
	const answer = (id: number, fields: Record<string, unknown>) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "Hi" }], stopReason: "stop", timestamp: id, ...fields }] }) as never;

	it("is the provider and model the request recorded, with the model the response named only when it differs, and none when the message recorded none", () => {
		const [gateway, same, blank, user] = projectEntries([
			answer(1, { provider: "ai-gateway", model: "gemini-4-neon", responseModel: "gemini-4-neon-0925" }),
			answer(2, { provider: "openai", model: "gpt-6-sol", responseModel: "gpt-6-sol" }),
			answer(3, { provider: "", model: "" }),
			{ id: 4, kind: "pi.message", model: [{ role: "user", content: "x", timestamp: 4 }] } as never,
		]);
		expect(gateway?.model).toEqual({ provider: "ai-gateway", model: "gemini-4-neon", served: "gemini-4-neon-0925" });
		expect(same?.model).toEqual({ provider: "openai", model: "gpt-6-sol" });
		expect(blank && "model" in blank).toBe(false);
		expect(user && "model" in user).toBe(false);
	});
});

describe("who is behind a message that was sent", () => {
	const neon = { provider: "ai-gateway", model: "gemini-4-neon" };
	const sol = { provider: "openai", model: "gpt-6-sol" };
	let next = 0;
	const entry = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id: ++next, kind: "pi.message", model: [message], ...extra }) as never;
	const user = (text: string) => entry({ role: "user", content: text, timestamp: 0 });
	const answer = (model: Record<string, string> | null, content: unknown[], stopReason = "stop") => entry({ role: "assistant", content, stopReason, timestamp: 0, ...(model ?? {}) });
	const result = (id: string, isError = false) => entry({ role: "toolResult", toolCallId: id, toolName: "x", content: [], isError, timestamp: 0 });
	const send = (id: string, message = "Hi") => ({ type: "toolCall", id, name: "send_to_user", arguments: { message } });
	const search = { type: "toolCall", id: "s", name: "web_search", arguments: {} };
	const names = (list: readonly { model: string }[] | undefined) => list?.map((m) => m.model);
	const run = (entries: unknown[], edge: "more" | "start" | "cut" = "start") => sendProvenance(entries as never, edge);

	it("names the emitter and the models that succeeded toward the send, never one that only failed, in the order they answered", () => {
		const found = run([user("Weather?"), answer(neon, [], "error"), answer(sol, [search], "toolUse"), result("s"), answer(neon, [send("m")])]);
		expect(found?.m?.emitter).toEqual(neon);
		expect(names(found?.m?.contributors)).toEqual(["gpt-6-sol", "gemini-4-neon"]);
		expect(found?.m?.complete).toBe(true);
	});

	it("counts a request once: its sends share one answer, trailing text leads nowhere, and another tool call it made carries it into the next message", () => {
		const note = { type: "text", text: "Done." };
		const only = [user("Go"), answer(neon, [send("a"), send("b"), note]), result("a"), result("b"), answer(sol, [send("c")])];
		expect(names(run(only.slice(0, 2))?.a?.contributors)).toEqual(["gemini-4-neon"]);
		const sent = run(only.slice(0, 2));
		expect(sent?.a).toBe(sent?.b);
		expect(names(run(only)?.c?.contributors)).toEqual(["gpt-6-sol"]);
		const also = [user("Go"), answer(neon, [send("a"), search], "toolUse"), result("a"), result("s"), answer(sol, [send("c")])];
		expect(names(run(also)?.c?.contributors)).toEqual(["gemini-4-neon", "gpt-6-sol"]);
	});

	it("starts after a person's message, a context reset, another agent's handoff or the message sent before, but not after a compaction, the harness's reminders or a send that was refused", () => {
		const reset = { id: ++next, kind: "pi.reset", head: "self" } as never;
		const compaction = { id: ++next, kind: "pi.compaction", model: [{ role: "user", content: "summary", timestamp: 0 }] } as never;
		const after = (middle: unknown) => names(run([user("Go"), answer(sol, [search], "toolUse"), result("s"), middle, answer(neon, [send("a")])])?.a?.contributors);
		expect(after(user("Next"))).toEqual(["gemini-4-neon"]);
		expect(after(user("[From Ada]\nhi"))).toEqual(["gemini-4-neon"]);
		expect(after(reset)).toEqual(["gemini-4-neon"]);
		expect(after(compaction)).toEqual(["gpt-6-sol", "gemini-4-neon"]);
		expect(after(user(DELIVERY_REMINDER))).toEqual(["gpt-6-sol", "gemini-4-neon"]);
		expect(names(run([user("Go"), answer(sol, [send("r")], "toolUse"), result("r", true), answer(neon, [send("a")])])?.a?.contributors)).toEqual(["gpt-6-sol", "gemini-4-neon"]);
		expect(names(run([user("Go"), answer(sol, [send("r")], "toolUse"), result("r"), answer(neon, [send("a")])])?.a?.contributors)).toEqual(["gemini-4-neon"]);
	});

	it("does not see entries a retry left out", () => {
		const first = answer(sol, [send("old")], "toolUse");
		const retry = { id: ++next, kind: "pim.retry", edits: [{ target: (first as { id: number }).id, action: "omit" }] } as never;
		expect(names(run([user("Go"), first, retry, answer(neon, [send("a")])])?.a?.contributors)).toEqual(["gemini-4-neon"]);
	});

	it("is never complete when a successful request recorded no model, or the work reaches past what was read, and asks for older entries when it is not settled", () => {
		expect(run([user("Go"), answer(null, [search], "toolUse"), result("s"), answer(neon, [send("a")])])?.a).toMatchObject({ complete: false, contributors: [neon] });
		const open = [answer(sol, [search], "toolUse"), result("s"), answer(neon, [send("a")])];
		expect(run(open, "more")).toBeUndefined();
		expect(run(open, "start")?.a?.complete).toBe(true);
		expect(run(open, "cut")?.a?.complete).toBe(false);
		expect(run([user("Go"), answer(neon, [search], "toolUse")], "start")).toEqual({});
	});

	it("names the emitter while the answer is still being written, and counts it as a contributor only once it ended well", () => {
		const earlier = [user("Go"), answer(sol, [search], "toolUse"), result("s")];
		for (const stopReason of ["pending", "error", "aborted"]) {
			const found = run([...earlier, answer(neon, [send("a")], stopReason)])?.a;
			expect(found?.emitter).toEqual(neon);
			expect(names(found?.contributors)).toEqual(["gpt-6-sol"]);
		}
		for (const stopReason of ["toolUse", "stop"]) expect(names(run([...earlier, answer(neon, [send("a")], stopReason)])?.a?.contributors)).toEqual(["gpt-6-sol", "gemini-4-neon"]);
	});

	it("is put on a projected message by call id", () => {
		const [message] = projectEntries([answer(neon, [send("a"), send("b")])]);
		const found = run([user("Go"), answer(neon, [send("a")])])!;
		const withIt = withProvenance(message!, found);
		expect(withIt.parts.map((part) => ("provenance" in part ? part.provenance : undefined))).toEqual([found.a, undefined]);
	});
});

describe("a reply", () => {
	const neon = { provider: "ai-gateway", model: "gemini-4-neon" };
	const sol = { provider: "openai", model: "gpt-6-sol" };
	let next = 100;
	const entry = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id: ++next, kind: "pi.message", model: [message], ...extra }) as never;
	const user = (text: string) => entry({ role: "user", content: text, timestamp: 0 });
	const answer = (model: Record<string, string> | null, content: unknown[], stopReason = "stop") => entry({ role: "assistant", content, stopReason, timestamp: 0, directReply: true, ...(model ?? {}) });
	const result = (id: string) => entry({ role: "toolResult", toolCallId: id, toolName: "x", content: [], isError: false, timestamp: 0 });
	const text = (t: string) => ({ type: "text", text: t });
	const search = { type: "toolCall", id: "s", name: "web_search", arguments: {} };
	const names = (list: readonly { model: string }[] | undefined) => list?.map((m) => m.model);

	it("is the text of the answer that makes no tool call, never a progress note beside one, and never a failed answer", () => {
		const reply = (content: unknown[], extra: Record<string, unknown> = {}) => replyOfProjected(projectEntries([entry({ role: "assistant", content, stopReason: "stop", timestamp: 0, directReply: true, ...extra })])[0] as never);
		expect(reply([text("Here you go."), text("More.")])).toBe("Here you go.\n\nMore.");
		expect(reply([text("Let me look."), search])).toBeUndefined();
		expect(reply([text("Oops")], { stopReason: "error" })).toBeUndefined();
		// A chat from before agents answered in plain text keeps its private notes private: only the Runner's mark makes text a reply.
		expect(replyOfProjected(projectEntries([entry({ role: "assistant", content: [text("private")], stopReason: "stop", timestamp: 0 })])[0] as never)).toBeUndefined();
		expect(finalReply([answer(neon, [text("Done.")]), user("Go")] as never)).toBe("Done.");
		expect(finalReply([entry({ role: "toolResult", toolCallId: "t", toolName: "x", content: [], isError: false, timestamp: 0 }), answer(neon, [text("Done.")])] as never)).toBeUndefined();
	});

	it("is put on a projected message with the models behind it", () => {
		const [message] = projectEntries([answer(neon, [text("Hi")])]);
		expect(message).toMatchObject({ role: "assistant", directReply: true });
		const found = replyProvenance([user("Go"), answer(neon, [text("Hi")])] as never, "start")!;
		expect(withProvenance(message!, undefined, found).provenance).toEqual(found);
	});

	it("rests on every successful request since the turn began, including earlier text and the harness's reminder, never a failed one", () => {
		const found = replyProvenance([user("Weather?"), answer(neon, [], "error"), answer(sol, [text("Looking."), search], "toolUse"), result("s"), answer(neon, [text("Sunny.")])] as never, "start");
		expect(found?.emitter).toEqual(neon);
		expect(names(found?.contributors)).toEqual(["gpt-6-sol", "gemini-4-neon"]);
		expect(found?.complete).toBe(true);
		// A reminder opens nothing; a person's message, or a context reset, does.
		const remind = [user("Go"), answer(sol, [text("Partial")], "length"), user(CUT_OFF_REMINDER), answer(neon, [text("Short.")])];
		expect(replyProvenance(remind as never, "start")?.contributors).toEqual([neon]);
		expect(names(replyProvenance([user("Go"), answer(sol, [text("x")], "stop"), user(REPLY_REMINDER), answer(neon, [text("Short.")])] as never, "start")?.contributors)).toEqual(["gpt-6-sol", "gemini-4-neon"]);
		expect(names(replyProvenance([user("Go"), answer(sol, [search], "toolUse"), result("s"), user("Next"), answer(neon, [text("Hi")])] as never, "start")?.contributors)).toEqual(["gemini-4-neon"]);
		// Not a reply when it makes a tool call; asks for older entries until the turn's start is in view.
		expect(replyProvenance([user("Go"), answer(neon, [text("x"), search], "toolUse")] as never, "start")).toBeNull();
		const open = [answer(sol, [search], "toolUse"), result("s"), answer(neon, [text("Hi")])] as never;
		expect(replyProvenance(open, "more")).toBeUndefined();
		expect(replyProvenance(open, "cut")?.complete).toBe(false);
	});

	it("is owed to a person's message, not to background work, and one reminder has been sent when it comes again", () => {
		const messages = (...texts: string[]) => texts.map((content) => ({ role: "user", content, timestamp: 0 })) as never;
		expect(replyOwed(messages("hello"))).toEqual({ required: true, reminded: false });
		expect(replyOwed(messages("[Scheduled task] check"))).toEqual({ required: false, reminded: false });
		expect(replyOwed(messages("[Approval ap_1] approved"))).toEqual({ required: false, reminded: false });
		expect(replyOwed(messages("[From Ada]\ndo it"))).toEqual({ required: false, reminded: false });
		expect(replyOwed(messages("[Introduction]"))).toEqual({ required: true, reminded: false });
		expect(replyOwed(messages("hello", REPLY_REMINDER))).toEqual({ required: true, reminded: true });
		expect(replyOwed(messages("hello", CUT_OFF_REMINDER, "again"))).toEqual({ required: true, reminded: false });
		expect(replyOwed(messages("[Scheduled task] x", REPLY_REMINDER))).toEqual({ required: false, reminded: true });
		expect([REPLY_REMINDER, CUT_OFF_REMINDER, DELIVERY_REMINDER, "hello"].map(isReplyReminder)).toEqual([true, true, true, false]);
	});

	it("has no reply to show when it stopped with nothing, or was cut off, and has one when it has text or calls a tool", () => {
		const answerOf = (stopReason: string, content: unknown[]) => ({ stopReason, content }) as never;
		expect(noReply(answerOf("stop", []))).toBe("empty");
		expect(noReply(answerOf("stop", [text("  \n")]))).toBe("empty");
		expect(noReply(answerOf("toolUse", [{ type: "thinking", thinking: "hm" }]))).toBe("empty");
		expect(noReply(answerOf("length", [text("Half an ans")]))).toBe("cut");
		expect(noReply(answerOf("stop", [text("Hi")]))).toBeUndefined();
		expect(noReply(answerOf("toolUse", [search]))).toBeUndefined();
		expect(noReply(answerOf("error", []))).toBeUndefined();
	});

	it("names its widgets one to a line, each once", () => {
		expect([..."```widget\npim.schedule/upcoming\n\n pim.memory/recent \npim.schedule/upcoming\n```".matchAll(WIDGET_FENCE)].map((m) => widgetNamesIn(m[1]!))).toEqual([["pim.schedule/upcoming", "pim.memory/recent"]]);
	});
});

describe("Pim's own themes", () => {
	it("uses Allo for UI text without replacing monospace or Pixel fonts", () => {
		const css = new PimThemes([{ id: "pim", themes: pimThemes }], "tokyo-night").stylesheet();
		for (const theme of pimThemes) {
			const typography = css.match(new RegExp(`\\[data-theme="${theme.id}"\\] \\{\\s*--theme-font-ui: ([^;]+);\\s*--theme-font-code: ([^;]+);`));
			expect(typography, theme.id).not.toBeNull();
			expect(typography![1]).toBe(theme.fonts?.ui === "pixel"
				? '"Pixeloid Sans", ui-sans-serif, system-ui, sans-serif, "Apple Color Emoji", "Segoe UI Emoji"'
				: '"Allo", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif');
			expect(typography![2]).toBe(theme.fonts?.code === "pixel"
				? '"Pixeloid Mono", ui-monospace, monospace'
				: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace');
		}
	});

	it("each have both modes with the colors the app reads", () => {
		expect(new Set(pimThemes.map((theme) => theme.id)).size).toBe(pimThemes.length);
		for (const theme of pimThemes) {
			for (const mode of ["light", "dark"] as const) {
				expect(theme[mode].background, `${theme.id} ${mode}`).toMatch(/^(#|oklch)/);
				expect(theme[mode].foreground, `${theme.id} ${mode}`).toMatch(/^(#|oklch)/);
			}
		}
	});
});

describe("naming repositories", () => {
	it("matches repositories by exact name or owner wildcard only", () => {
		expect(repositoryAllowed(["github.com/org/*"], "github.com/org/repo")).toBe(true);
		expect(repositoryAllowed(["github.com/org/*"], "github.com/organ/repo")).toBe(false);
		expect(repositoryAllowed(["github.com/org/repo"], "github.com/org/repo2")).toBe(false);
		expect(repositoryAllowed([], "github.com/org/repo")).toBe(false);
	});
	it("matches the same repository however it is spelled, on either side", () => {
		for (const entry of ["ajac-zero/*", "github.com/ajac-zero/*", "AJAC-zero/pim", "*"]) {
			for (const repo of ["ajac-zero/pim", "github.com/ajac-zero/pim", "https://github.com/ajac-zero/pim.git", "https://github.com/ajac-zero/pim/"]) expect(repositoryAllowed([entry], repo), `${entry} ~ ${repo}`).toBe(true);
		}
		// A host in the entry pins the host; a repository with no host is on GitHub; an entry with no host covers any.
		expect(repositoryAllowed(["github.com/ajac-zero/*"], "git.example.com/ajac-zero/pim")).toBe(false);
		expect(repositoryAllowed(["git.example.com/ajac-zero/*"], "ajac-zero/pim")).toBe(false);
		expect(repositoryAllowed(["ajac-zero/*"], "https://git.example.com/ajac-zero/pim")).toBe(true);
		expect(repositoryAllowed(["ajac-zero/*"], "ajac-zero-evil/pim")).toBe(false);
		expect(repositoryAllowed(["*"], "not a repo")).toBe(false);
		expect(normalizeRepository("https://GitHub.com/Ajac-Zero/Pim.git")).toBe("github.com/ajac-zero/pim");
		expect(normalizeRepository("ajac-zero/*")).toBe("ajac-zero/*");
		expect(normalizeRepository("nonsense")).toBeNull();
	});

	it("matches an Amp project by its owner and name, and nothing that only looks like one", () => {
		const project = "https://ampcode.com/@ajac-zero/baku-modeling";
		for (const spelled of [project, `${project}.git`, `${project}/`, "ampcode.com/@ajac-zero/baku-modeling", "https://AmpCode.com/@Ajac-Zero/Baku-Modeling"]) expect(normalizeRepository(spelled), spelled).toBe("ampcode.com/@ajac-zero/baku-modeling");
		for (const entry of ["*", "ampcode.com/@ajac-zero/baku-modeling", project, "ampcode.com/@ajac-zero/*"]) expect(repositoryAllowed([entry], project), entry).toBe(true);
		// Grants for other projects and owners, and for the same names on a git host, leave it refused.
		for (const entry of ["ampcode.com/@ajac-zero/other", "ampcode.com/@ajac/*", "github.com/ajac-zero/*", "ajac-zero/*", "ajac-zero/baku-modeling"]) expect(repositoryAllowed([entry], project), entry).toBe(false);
		expect(repositoryAllowed(["ampcode.com/@ajac-zero/*"], "github.com/ajac-zero/baku-modeling")).toBe(false);
		expect(ampProjectUrl(`${project}.git/`)).toBe(project);
		for (const bad of [
			"https://ampcode.com/threads/T-1", "https://ampcode.com/ajac-zero/baku-modeling", "https://ampcode.com/@ajac-zero", "https://ampcode.com/@/baku", "https://ampcode.com/@@ajac-zero/baku",
			`${project}/extra`, "https://ampcode.com/@ajac-zero//baku-modeling", "https://ampcode.com/@ajac-zero/..", "https://ampcode.com/@ajac-zero/.git", `${project}.git.git`, "https://ampcode.com/x/../@ajac-zero/baku",
			"https://ampcode.com/%40ajac-zero/baku-modeling", "https://ampcode.com/@ajac-zero%2Fbaku-modeling", "https://ampcode.com/@ajac-zero/baku%2e%2e", "https://ampcode.com\\@ajac-zero\\baku-modeling", "https://ampcode.com/@aja\u212a/baku", `${project}?ref=x`, `${project}#x`,
			"https://ampcode.com.evil.example/@ajac-zero/baku-modeling", "https://evil-ampcode.com/@ajac-zero/baku-modeling", "https://www.ampcode.com/@ajac-zero/baku-modeling", "https://evil.example/ampcode.com/@ajac-zero/baku-modeling",
			"https://ampcode.com@evil.example/@ajac-zero/baku-modeling", "https://user@ampcode.com/@ajac-zero/baku-modeling", "https://amp:secret@ampcode.com/@ajac-zero/baku-modeling", "https://evil.example#@ampcode.com/@ajac-zero/baku", "https://ampcode.com:8443/@ajac-zero/baku-modeling",
			"https://github.com/@ajac-zero/baku-modeling", "@ajac-zero/baku-modeling", "@ajac-zero/*", "ssh://ampcode.com/@ajac-zero/baku-modeling",
		]) {
			expect(isRepository(bad), bad).toBe(false);
			expect(ampProjectUrl(bad), bad).toBeNull();
			expect(repositoryAllowed(["*"], bad), bad).toBe(false);
		}
		for (const pattern of ["ampcode.com/@ajac-zero/*", "acme/*", "*"]) expect(isRepository(pattern), pattern).toBe(false);
		expect(ampProjectUrl("http://ampcode.com/@ajac-zero/baku-modeling")).toBeNull();
	});
});

describe("the package's boundary", () => {
	it("imports nothing of the Worker, the web app or another package, and no Cloudflare runtime", () => {
		const src = new URL("../src/", import.meta.url);
		const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"));
		expect(files.length).toBeGreaterThan(10);
		for (const file of files) {
			const url = new URL(file, src);
			const specifiers = [...readFileSync(url, "utf8").matchAll(/(?:from|import\()\s*["']([^"']+)["']/g)].map((match) => match[1] ?? "");
			for (const specifier of specifiers) {
				expect(specifier, file).not.toMatch(/^cloudflare:|^@pim\//);
				if (specifier.startsWith(".")) expect(new URL(specifier, url).href, file).toMatch(/\/packages\/shared\/src\//);
			}
		}
	});
});

describe("maskCode", () => {
	it("blanks fenced code and inline code, keeping every index and line break", () => {
		const text = "a `b` c\n```js\n<x>\n```\n~~~\n<y>\n~~~\nd ``e ` f`` g";
		const masked = maskCode(text);
		expect(masked).toHaveLength(text.length);
		expect(masked.split("\n").map((line) => line.trim())).toEqual(["a     c", "", "", "", "", "", "", `d${" ".repeat(11)}g`]);
	});

	it("keeps an unclosed backtick, and a fence's longer closing line", () => {
		expect(maskCode("it` is")).toBe("it` is");
		expect(maskCode("````\n```\n````\nx")).toBe("    \n   \n    \nx");
	});
});

describe("the wake for a coding thread that failed", () => {
	const facts = { threadId: "t1", outcome: "failed", state: "failed", spentUsd: 0, budgetUsd: null, origin: null } as const;

	it("tells the agent to continue the same thread, and to start a fresh one only when its workspace can't be made again", () => {
		const text = codingWakeText(facts);
		expect(text).toContain("continue the same thread with coding_steer");
		expect(text).toContain("only if coding_steer reports workspace_not_running");
		expect(text).not.toContain("retry once");
		expect(codingWakeText({ ...facts, outcome: "completed", state: "idle" })).not.toContain("workspace_not_running");
	});
});

describe("thinkingLevelFor", () => {
	it("keeps a level the model takes, and otherwise settles on the default as pi-ai's clamp does for every model in its catalog", () => {
		expect(thinkingLevelFor(["low", "medium", "high"], "high")).toBe("high");
		expect(thinkingLevelFor([], "high")).toBeUndefined();
		// The default is low; a model without it moves up first (Gemma has minimal and high), and only then down.
		expect(thinkingLevelFor(["minimal", "high"], null)).toBe("high");
		expect(thinkingLevelFor(["minimal"], "xhigh")).toBe("minimal");
		const models = [anthropicProvider(), openaiProvider(), googleProvider()].flatMap((p) => (p as unknown as { getModels(): any[] }).getModels());
		for (const model of models) {
			const levels = getSupportedThinkingLevels(model);
			expect(thinkingLevelFor(levels, undefined), `${model.provider}/${model.id}`).toBe(clampThinkingLevel(model, "low"));
			expect(thinkingLevelFor(levels, "xhigh"), `${model.provider}/${model.id}`).toBe(levels.includes("xhigh") ? "xhigh" : clampThinkingLevel(model, "low"));
		}
	});

	it("resolves GPT-6.3 Astra in the OpenAI and ChatGPT-plan catalogs, with its Responses protocol, reasoning levels and official pricing", () => {
		const api = openaiProvider().getModels().find((m) => m.id === "gpt-6.3-astra");
		expect(api).toMatchObject({ id: "gpt-6.3-astra", provider: "openai", api: "openai-responses", reasoning: true, maxTokens: 128_000 });
		expect(api?.input).toContain("image");
		expect(api?.cost).toMatchObject({ input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 });
		expect(getSupportedThinkingLevels(api!)).toEqual(["low", "medium", "high", "xhigh", "max"]);

		const plan = openaiCodexProvider().getModels().find((m) => m.id === "gpt-6.3-astra");
		expect(plan).toMatchObject({ id: "gpt-6.3-astra", provider: "openai-codex", api: "openai-codex-responses", reasoning: true, maxTokens: 128_000 });
		expect(plan?.cost).toMatchObject({ input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 });
		// The plan catalog maps `minimal` onto `low`, so it lists minimal where the API catalog does not.
		expect(getSupportedThinkingLevels(plan!)).toEqual(["minimal", "low", "medium", "high", "xhigh", "max"]);
	});
});
