// A stored answer with nothing to say (`[text "\n", thinking ""]`, which a model leaves after a tool's result) was replayed to Vertex on every call, which refused it ("must
// include at least one parts field") and left the chat unusable. Every provider's request is built without such an answer, and what is stored is left as it is.
import { describe, expect, it } from "vitest";
import type { Db as RuntimeDb } from "@pim/runtime/db";
import { createAgentHost, withoutEmptyAssistants } from "../src/agent-host.ts";
import { withoutSendToUser } from "../src/legacy-replies.ts";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistant = (provider: string, api: string, model: string, content: unknown[], stopReason = "stop") => ({ role: "assistant", content, api, provider, model, usage, stopReason, timestamp: 1 });
const tell = { type: "toolCall", id: "t1", name: "note", arguments: { text: "hi" } };

/** The history of the incident: a turn that ends in a tool call, an empty answer, and the person's next message. */
const incident = (provider: string, api: string, model: string, signature?: string) => ({
	messages: [
		{ role: "user", content: "hello", timestamp: 1 },
		assistant(provider, api, model, [tell], "toolUse"),
		{ role: "toolResult", toolCallId: "t1", toolName: "note", content: [{ type: "text", text: "sent" }], isError: false, timestamp: 1 },
		assistant(provider, api, model, [{ type: "text", text: "\n" }, { type: "thinking", thinking: "", ...(signature ? { thinkingSignature: signature } : {}) }]),
		{ role: "user", content: "and now?", timestamp: 2 },
	],
});

describe("an assistant message with nothing in it", () => {
	it("is left out of a history, with the user messages it separated joined", () => {
		const context = incident("p", "anthropic-messages", "m", "sig");
		const clean = withoutEmptyAssistants(context);
		expect(clean.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "toolResult", "user"]);
		expect(context.messages).toHaveLength(5);
		const two = withoutEmptyAssistants({ messages: [{ role: "user", content: "a", timestamp: 1 }, assistant("p", "x", "m", [{ type: "text", text: " " }]), { role: "user", content: [{ type: "text", text: "b" }], timestamp: 2 }] });
		expect(two.messages).toEqual([{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }], timestamp: 1 }]);
	});

	it("does not replay a failed answer, and joins the person's message with the reminder to answer that an empty answer led to", () => {
		const error = { ...assistant("p", "x", "m", [], "error"), errorMessage: "The agent ended its turn without answering." };
		const reminder = "[Reply required] Your last answer had no text.";
		const clean = withoutEmptyAssistants({
			messages: [
				{ role: "user", content: "hello", timestamp: 1 },
				assistant("p", "x", "m", [{ type: "text", text: " " }]),
				{ role: "user", content: reminder, timestamp: 2 },
				assistant("p", "x", "m", [{ type: "text", text: "\n" }]),
				{ role: "user", content: reminder, timestamp: 3 },
				error,
				{ role: "user", content: "again", timestamp: 4 },
			],
		});
		expect(clean.messages.map((m: any) => m.role)).toEqual(["user"]);
		expect(JSON.stringify((clean.messages[0] as any).content)).toBe(JSON.stringify([{ type: "text", text: "hello" }, { type: "text", text: reminder }, { type: "text", text: reminder }, { type: "text", text: "again" }]));
	});

	it("keeps a message that calls tools, and the words next to blank parts", () => {
		const calls = assistant("p", "x", "m", [{ type: "text", text: "\n" }, { type: "thinking", thinking: "", thinkingSignature: "sig" }, tell], "toolUse");
		const said = assistant("p", "x", "m", [{ type: "thinking", thinking: "", thinkingSignature: "s" }, { type: "text", text: "Done." }, { type: "text", text: " " }]);
		const clean = withoutEmptyAssistants({ messages: [{ role: "user", content: "go", timestamp: 1 }, calls, { role: "toolResult", toolCallId: "t1", toolName: "note", content: [], isError: false, timestamp: 1 }, said] });
		expect((clean.messages[1] as any).content).toEqual([{ type: "thinking", thinking: "", thinkingSignature: "sig" }, tell]);
		expect((clean.messages[3] as any).content).toEqual([{ type: "text", text: "Done." }]);
	});
});

describe("a request built from the stored history of the incident", () => {
	const rows = [
		{ id: "pv_chat", kind: "openai_compatible", config: { name: "C", url: "http://127.0.0.1:1/v1", models: [{ id: "m-chat" }] }, secret: null },
		{ id: "pv_msgs", kind: "openai_compatible", config: { name: "M", url: "http://127.0.0.1:1/anthropic", api: "anthropic-messages", models: [{ id: "gemini-4-neon" }] }, secret: null },
	];
	const db = {
		read: async (_owner: string, sql: string) => (sql.includes("runner_providers") ? { rows: [{ p: rows }] } : { rows: [] }),
	} as unknown as RuntimeDb;

	it.each([
		["anthropic", "anthropic", "claude-sonnet-5-5", "anthropic-messages"],
		["openai", "openai", "gpt-5.5", "openai-responses"],
		["google", "google", "gemini-2.5-flash", "google-generative-ai"],
		["an OpenAI-compatible endpoint", "pv_chat", "m-chat", "openai-completions"],
		["an Anthropic-style gateway", "pv_msgs", "gemini-4-neon", "anthropic-messages"],
	])("sends %s no message without content", async (_name, provider, id, api) => {
		const host = createAgentHost({ db, env: {} });
		const models = (await host.harnessOptions({ ownerId: "o_ada", partitionId: "p1" } as never)).models as any;
		const model = models.getModels?.().find((m: any) => m.provider === provider && m.id === id) ?? models.getModel(provider, id);
		expect(model).toBeTruthy();
		const bodies: any[] = [];
		const real = globalThis.fetch;
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => (bodies.push(JSON.parse(String(init?.body))), new Response("{}", { status: 500 }))) as typeof fetch;
		try {
			await models.stream(model, incident(provider, api, id, "sig"), { apiKey: "k", maxRetries: 0 }).result();
		} finally {
			globalThis.fetch = real;
		}
		expect(bodies).toHaveLength(1);
		const wire = JSON.stringify(bodies[0]);
		// Nothing of the empty answer is sent, and the only assistant message left is the one that called a tool (OpenAI's Responses API has it as a bare function_call).
		expect(wire).not.toMatch(/"text":"\\n"|"thinking":""|"parts":\[\]/);
		expect(wire.match(/"role":"(assistant|model)"/g) ?? []).toHaveLength(provider === "openai" ? 0 : 1);
		expect(wire).toContain("note");
		expect(wire).toContain("and now?");
	});

	it("sends a chat from before agents answered in plain text with what the agent said, and no call of a tool it no longer has", async () => {
		const host = createAgentHost({ db, env: {} });
		const models = (await host.harnessOptions({ ownerId: "o_ada", partitionId: "p1" } as never)).models as any;
		const model = models.getModel("pv_chat", "m-chat");
		const bodies: any[] = [];
		const real = globalThis.fetch;
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => (bodies.push(JSON.parse(String(init?.body))), new Response("{}", { status: 500 }))) as typeof fetch;
		try {
			const old = { messages: [{ role: "user", content: "hello", timestamp: 1 }, assistant("pv_chat", "openai-completions", "m-chat", [{ type: "toolCall", id: "t1", name: "send_to_user", arguments: { message: "Hi from before." } }], "toolUse"), { role: "toolResult", toolCallId: "t1", toolName: "send_to_user", content: [{ type: "text", text: "Sent." }], isError: false, timestamp: 1 }, { role: "user", content: "and now?", timestamp: 2 }] };
			await models.stream(model, old, { apiKey: "k", maxRetries: 0 }).result();
		} finally {
			globalThis.fetch = real;
		}
		const wire = JSON.stringify(bodies[0]);
		expect(wire).toContain("Hi from before.");
		expect(wire).not.toContain("send_to_user");
		expect(wire).not.toContain("tool_calls");
	});
});

describe("a history from before agents answered in plain text", () => {
	const send = (id: string, args: Record<string, unknown>) => ({ type: "toolCall", id, name: "send_to_user", arguments: args });
	const note = { type: "toolCall", id: "n", name: "note", arguments: { title: "Tea" } };
	const result = (id: string, name: string, text = "Sent.", isError = false) => ({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError, timestamp: 1 });
	const roles = (messages: any[]) => messages.map((m) => m.role);
	const textOf = (m: any) => m.content.filter((b: any) => b.type === "text").map((b: any) => b.text);

	it("tells the model what it said, not a tool it no longer has: a send becomes the text of its message, and its result and the harness's reminders go", () => {
		const context = {
			messages: [
				{ role: "user", content: "hello", timestamp: 1 },
				assistant("p", "x", "m", [{ type: "text", text: "Private note." }, send("a", { message: "Hi there.", complete: false, widgets: ["pim.memory/recent"] })], "toolUse"),
				result("a", "send_to_user"),
				assistant("p", "x", "m", [send("b", { message: "Anything else?" })], "toolUse"),
				result("b", "send_to_user"),
				{ role: "user", content: "[Delivery required] Use send_to_user to deliver your answer now.", timestamp: 2 },
				{ role: "user", content: "no thanks", timestamp: 3 },
			],
		};
		const clean = withoutSendToUser(context);
		// Roles alternate: the two sends, with the result and the reminder that were between them, are one message of the agent's.
		expect(roles(clean.messages)).toEqual(["user", "assistant", "user"]);
		expect(textOf(clean.messages[1])).toEqual(["Hi there.\n\n```widget\npim.memory/recent\n```", "Anything else?"]);
		expect(JSON.stringify(clean)).not.toContain("send_to_user");
		expect(JSON.stringify(clean)).not.toContain("Private note.");
		expect((clean.messages[1] as any).stopReason).toBe("stop");
		// Nothing stored is changed.
		expect(JSON.stringify(context)).toContain("send_to_user");
	});

	it("keeps every other tool call with its result, and a send that shares its round with them is text beside them", () => {
		const clean = withoutSendToUser({
			messages: [
				{ role: "user", content: "go", timestamp: 1 },
				assistant("p", "x", "m", [note, send("a", { message: "Saved it." })], "toolUse"),
				result("n", "note", "ok"),
				result("a", "send_to_user"),
				{ role: "user", content: "thanks", timestamp: 2 },
			],
		});
		expect(roles(clean.messages)).toEqual(["user", "assistant", "toolResult", "user"]);
		expect((clean.messages[1] as any).content).toEqual([note, { type: "text", text: "Saved it." }]);
		expect((clean.messages[1] as any).stopReason).toBe("toolUse");
		expect(clean.messages[2]).toMatchObject({ toolCallId: "n", toolName: "note" });
	});

	it("leaves out a send that failed, with its result, and turns one that went to the inbox into the email_me call it would be now", () => {
		const clean = withoutSendToUser({
			messages: [
				{ role: "user", content: "mail me", timestamp: 1 },
				assistant("p", "x", "m", [send("bad", { message: "x", widgets: ["pim.nothing/here"] })], "toolUse"),
				result("bad", "send_to_user", "Not sent: nope", true),
				assistant("p", "x", "m", [send("mail", { message: "The report", title: "Report", channel: "email" })], "toolUse"),
				result("mail", "send_to_user", "Emailed it to a@b.c."),
				assistant("p", "x", "m", [{ type: "text", text: "Emailed." }]),
			],
		});
		expect(roles(clean.messages)).toEqual(["user", "assistant", "toolResult", "assistant"]);
		expect((clean.messages[1] as any).content).toEqual([{ type: "toolCall", id: "mail", name: "email_me", arguments: { message: "The report", title: "Report" } }]);
		expect(clean.messages[2]).toMatchObject({ toolCallId: "mail", toolName: "email_me", content: [{ text: "Emailed it to a@b.c." }] });
	});

	// Anthropic refuses a message whose signed thinking was changed, so a message this rewrites or joins goes without its thinking, and one it leaves alone keeps it.
	describe("with signed thinking", () => {
		const thought = (n: number) => ({ type: "thinking", thinking: `Thought ${n}.`, thinkingSignature: `sig-${n}` });
		const redacted = { type: "thinking", thinking: "", thinkingSignature: "opaque", redacted: true };
		const thinking = (messages: any[]) => messages.flatMap((m) => (m.role === "assistant" ? m.content.filter((b: any) => b.type === "thinking" || b.type === "redacted_thinking") : []));

		it("leaves no thinking on a message that was a send", () => {
			const clean = withoutSendToUser({ messages: [{ role: "user", content: "hi", timestamp: 1 }, assistant("p", "x", "m", [thought(1), redacted, send("a", { message: "Hello." })], "toolUse"), result("a", "send_to_user"), { role: "user", content: "and?", timestamp: 2 }] });
			expect(roles(clean.messages)).toEqual(["user", "assistant", "user"]);
			expect((clean.messages[1] as any).content).toEqual([{ type: "text", text: "Hello." }]);
		});

		it("leaves no thinking on a message whose private text beside a send went", () => {
			const clean = withoutSendToUser({ messages: [{ role: "user", content: "hi", timestamp: 1 }, assistant("p", "x", "m", [thought(1), { type: "text", text: "Private." }, send("a", { message: "Hello." })], "toolUse"), result("a", "send_to_user"), { role: "user", content: "and?", timestamp: 2 }] });
			expect((clean.messages[1] as any).content).toEqual([{ type: "text", text: "Hello." }]);
		});

		it("leaves no thinking on messages that were joined, and no empty message for the model", () => {
			const clean = withoutSendToUser({
				messages: [
					{ role: "user", content: "hi", timestamp: 1 },
					assistant("p", "x", "m", [thought(1), send("a", { message: "One." })], "toolUse"),
					result("a", "send_to_user"),
					assistant("p", "x", "m", [thought(2), { type: "text", text: "Two." }]),
					assistant("p", "x", "m", [thought(3), send("b", { message: "x" })], "toolUse"),
					result("b", "send_to_user", "Not sent: nope", true),
					{ role: "user", content: "and?", timestamp: 2 },
				],
			});
			expect(roles(clean.messages)).toEqual(["user", "assistant", "user"]);
			expect(thinking(clean.messages)).toEqual([]);
			expect((clean.messages[1] as any).content).toEqual([{ type: "text", text: "One." }, { type: "text", text: "Two." }]);
			// A message with only thinking and a failed send is nothing once the thinking goes, and is left out like any empty answer.
			const only = withoutSendToUser({ messages: [{ role: "user", content: "hi", timestamp: 1 }, assistant("p", "x", "m", [thought(1), send("b", { message: "x" })], "toolUse"), result("b", "send_to_user", "Not sent: nope", true), { role: "user", content: "and?", timestamp: 2 }] });
			expect(roles(withoutEmptyAssistants(only).messages)).toEqual(["user"]);
		});

		it("keeps the thinking of a message it does not touch, even beside ones it rewrites", () => {
			const kept = assistant("p", "x", "m", [thought(1), { type: "text", text: "Fine." }]);
			const clean = withoutSendToUser({
				messages: [{ role: "user", content: "a", timestamp: 1 }, kept, { role: "user", content: "b", timestamp: 2 }, assistant("p", "x", "m", [thought(2), send("a", { message: "Hi." })], "toolUse"), result("a", "send_to_user"), { role: "user", content: "c", timestamp: 3 }],
			});
			expect(clean.messages[1]).toBe(kept);
			expect(thinking(clean.messages)).toEqual([thought(1)]);
		});
	});

	it("is the same history when it holds nothing of the old way, and makes the request the provider can take once the empty answers are left out", () => {
		const plain = { messages: [{ role: "user", content: "hi", timestamp: 1 }, assistant("p", "x", "m", [{ type: "text", text: "Hello." }])] };
		expect(withoutSendToUser(plain)).toBe(plain);
		const old = { messages: [{ role: "user", content: "hi", timestamp: 1 }, assistant("p", "x", "m", [send("a", { message: "Hello." })], "toolUse"), result("a", "send_to_user"), assistant("p", "x", "m", [{ type: "text", text: "\n" }]), { role: "user", content: "and?", timestamp: 2 }] };
		expect(roles(withoutEmptyAssistants(withoutSendToUser(old)).messages)).toEqual(["user", "assistant", "user"]);
	});
});
