// The default agent host on the real stack: a Runner started without any `harnessOptions` runs a real Pim agent. The only thing given to it is a model provider (pi-ai's
// faux one, as a deployment's own provider would be) and the databases the tools write through. The agent keeps memory, loads shell workflow skills, makes an
// HTTP request that is sent at once and only once, and starts a coding thread under an admin's grant; every model call lands in the cost ledger.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { fauxProvider, toolResultsFrom } from "./support/faux.ts";
import { JetStreamEventLog } from "@pim/live/server/jetstream-log";
import { App } from "@pim/app/app";
import { connect as connectApp } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import type { Db as ForgeDb } from "@pim/forge/db";
import { ForgeScheduler } from "@pim/forge/scheduler";
import { closedUiSources, uiBlockIds } from "@pim/ui-lang";
import { chatToolLimits, WORKER_HIDDEN } from "../src/agent-tools.ts";
import { imageCopyId } from "../src/reply-blocks.ts";
import type { Process } from "../src/main.ts";
import { readTranscript, waitFor } from "../../runtime/test/support/rig.ts";
import { Client } from "./support/client.ts";
import { type Deployment, base, start, startS3 } from "./support/processes.ts";
import { createStack, describeWith, freePort, hasNats, replied, repliesIn, startNats } from "./support/stack.ts";

const real = describeWith(hasNats());
const REPO = "https://github.com/acme/app";
const KEK = { PIM_KEK_K1: randomBytes(32).toString("base64"), PIM_KEK_CURRENT: "k1" };
const API = "http://93.184.216.34/orders";

real("the default agent host", () => {
	let d: Deployment;
	let gate: Process;
	let runner: Process;
	let maintenance: Process;
	let live: Process;
	let web: Client;
	let app: App;
	let events: JetStreamEventLog;
	let ownerId: string;
	let chatId: string;
	let n = 0;
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }, { id: "m2" }, { id: "thinker", reasoning: true }] });
	const prompts: string[] = [];
	const sent: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
	let failNext = false;
	const toolUse = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
	/** A response that notes the prompt it was asked with. */
	const efforts: unknown[] = [];
	const seen = (message: ReturnType<typeof fauxAssistantMessage>) => (ctx: { systemPrompt?: string }, options?: { reasoning?: unknown }) => (prompts.push(ctx.systemPrompt ?? ""), efforts.push(options?.reasoning), message);

	const say = async (words: string, ...script: unknown[]) => {
		// Every turn ends the way an agent's does: with its reply, the text of its last answer.
		faux.setResponses([...script, fauxAssistantMessage(`done ${++n}`)] as never);
		expect((await web.call("POST", `/api/sessions/${chatId}/messages`, { commandId: `m-${n}`, text: words })).status).toBe(202);
		await waitFor(`the turn "${words}" to end`, async () => {
			const text = await transcript();
			const parts = (JSON.parse(text) as { model?: { content?: { type?: string }[] }[] }[]).flatMap((e) => e.model ?? []);
			const calls = parts.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "toolCall").length;
			return text.includes(`done ${n}`) && calls === parts.filter((m) => (m as { role?: string }).role === "toolResult").length ? true : undefined;
		}, 60_000);
	};
	/** What a tool answered, as the model read it. */
	const results = async (tool: string) => toolResultsFrom(await transcript(), tool);
	const transcript = async () => {
		const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_app.conversations WHERE public_chat_id = $1", [chatId])).rows[0];
		return JSON.stringify(await readTranscript(d.stack.runtime, ownerId, c.partition_id, Number(c.conversation_id)));
	};

	beforeAll(async () => {
		const stack = await createStack();
		d = { stack, nats: await startNats(), s3: await startS3(), gatePort: await freePort(), ingressSecret: "ingress" };
		events = await JetStreamEventLog.connect(d.nats.url, { pool: stack.live });
		app = new App(connectApp(stack.url("gate"), 4), new MemoryObjectStore());
		gate = await start(d, "gate", {}, KEK);
		web = new Client(base(gate), d.ingressSecret);
		const claim = await app.identity.issueClaim("bootstrap", null, 3_600_000);
		const registered = await web.call("POST", "/auth/register", { username: "anibal", bootstrap: claim, session: true });
		expect(registered.status).toBe(201);
		ownerId = registered.json.account.ownerId;
		// The starter agent is the person's first, so the default agent that answers the chats made without choosing one.
		await web.call("GET", "/api/agents");
		chatId = (await web.call("POST", "/api/sessions", { title: "Work" })).json.id;
		// No harness options, no tool registry: the host builds them. Only a provider and what the tools reach are given.
		runner = await start(
			d,
			"runner",
			{
				pollMs: 40,
				providers: () => [faux.provider],
				fetch: (async (url: string | URL, init?: RequestInit) => {
					// A page that names an image, and the image: what `send_to_user` may show only once a tool's result gave its address.
					if (String(url) === "http://93.184.216.34/page") return new Response('{"image":"http://93.184.216.34/cat.png"}');
					if (String(url) === "http://93.184.216.34/cat.png") return new Response(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"), { headers: { "content-type": "image/png" } });
					// Pages for fetch_url and http_request: a page with markup, a redirect to it, a redirect to a private address, a loop, a long text, and a long answer.
					const pages: Record<string, () => Response> = {
						"http://93.184.216.34/article": () => new Response('<html><head><title>T</title><style>.a{color:red}</style><meta property="og:image" content="/preview.png"></head><body><script>var secret = 1;</script><h1>Hello &amp; welcome</h1><p>Some <b>bold</b> text</p><img src="http://93.184.216.34/inline.png"><svg><text>drawing</text></svg></body></html>', { headers: { "content-type": "text/html" } }),
						"http://93.184.216.34/go": () => new Response(null, { status: 302, headers: { location: "/article" } }),
						"http://93.184.216.34/to-private": () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/secret" } }),
						"http://93.184.216.34/loop": () => new Response(null, { status: 302, headers: { location: "/loop" } }),
						"http://93.184.216.34/long": () => new Response("x".repeat(25_000), { headers: { "content-type": "text/plain" } }),
						"http://93.184.216.34/big": () => new Response("y".repeat(9_000), { headers: { "content-type": "text/plain" } }),
					};
					const page = pages[String(url)];
					if (page) return page();
					if (failNext) throw new Error("the connection timed out");
					sent.push({ url: String(url), method: init?.method ?? "GET", headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body });
					return new Response('{"ok":true}', { status: 201, headers: { "content-type": "application/json" } });
				}) as typeof fetch,
			},
			{ PIM_DEFAULT_MODEL: "faux/m", PIM_APP_DATABASE_URL: stack.url("gate"), PIM_FORGE_DATABASE_URL: stack.url("forge"), ...KEK },
		);
		// Maintenance applies approval timeouts, as the auto policy needs.
		maintenance = await start(d, "maintenance", { pollMs: 100 });
		// Live projects the transcript the Gate serves, which a retry reads.
		live = await start(d, "live", { pollMs: 40 });
	}, 180_000);
	afterAll(async () => {
		await Promise.allSettled([live?.close(), maintenance?.close(), runner?.close(), gate?.close()]);
		await app?.db.end();
		await events?.close();
		d?.nats.stop();
		await d?.s3.stop();
		await d?.stack.drop();
	}, 60_000);

	it("keeps memories with the application service and puts them in the next prompt", async () => {
		await say(
			"remember my tea and write it down",
			toolUse(
				fauxToolCall("note", { title: "Tea", body: "Anibal drinks black tea" }),
			),
			toolUse(fauxToolCall("recall", { pattern: "black" })),
		);
		const rows = async (sql: string) => (await d.stack.admin.query(sql)).rows;
		// A chat made without choosing an agent is answered by the default agent, which keeps what it notes in its own scope.
		const starter = (await rows("SELECT id FROM pim_app.agents ORDER BY created_at LIMIT 1"))[0].id as string;
		expect((await rows("SELECT scope, title FROM pim_app.memories")).map((r) => [r.scope, r.title])).toEqual([[`agent-${starter}`, "Tea"]]);
		expect((await results("recall"))[0]).toContain("Tea");
		// The next turn's prompt carries what the agent knows: who it is and its memory.
		await say("what do you know?", seen(toolUse(fauxToolCall("current_time", {}))) as never);
		expect(prompts).toHaveLength(1);
		// Every chat runs at a low reasoning effort, as in v1.
		expect(efforts).toEqual(["low"]);
		const shown = await transcript();
		expect(shown).toContain("<agent>");
		// Every agent is told that its reply is what the person reads, that text between tool calls is a progress note, and what to do when something else wakes it and there is nothing for the person: mark the chat Done.
		expect(shown).toMatch(/<agent>[\s\S]*They read your reply[\s\S]*progress note[\s\S]*tools\.mark_done\(\)/);
		expect(shown).not.toContain("send_to_user");
		expect(shown).toContain("anibal");
		expect(shown).not.toContain("<active_goals>");
		expect(shown).toMatch(/<memory>[\s\S]*Tea/);
		// Every model call is a row in the ledger, with its tokens.
		const calls = await rows("SELECT provider, model, output_tokens FROM pim_app.model_calls");
		expect(calls.length).toBeGreaterThanOrEqual(5);
		expect(calls[0]).toMatchObject({ provider: "faux", model: "m" });
		// The faux model bills a first prompt as cache writes (pi 1.5), so the ledger's input column can be 0 while its output is not.
		expect(Number(calls[0].output_tokens)).toBeGreaterThan(0);
		// A chat's calls are attributed to the chat, which is what its cost and activity read.
		expect(new Set((await rows("SELECT public_chat_id, run_kind FROM pim_app.model_calls WHERE run_kind = 'chat'")).map((r) => r.public_chat_id))).toEqual(new Set([chatId]));
		const priced = (await web.call("GET", `/api/sessions/${chatId}/cost`)).json;
		expect(priced.models).toEqual([expect.objectContaining({ provider: "faux", model: "m" })]);
		// The chat's latest turn, step by step, read from its transcript: each model call with how long the ledger says it took, and each tool call with how long it ran.
		const steps = (await web.call("GET", `/api/sessions/${chatId}/activity`)).json.steps as { kind: string; ms: number | null; model?: string; name?: string }[];
		expect(steps.length).toBeGreaterThanOrEqual(3);
		expect(steps.filter((step) => step.kind === "model").every((step) => typeof step.ms === "number" && step.model === "faux/m")).toBe(true);
		expect(steps.some((step) => step.kind === "tool" && typeof step.ms === "number")).toBe(true);
	}, 120_000);

	it("thinks at the level the person chose for the chat when its model takes it, and at a low one when it does not", async () => {
		const pin = (id: string) => d.stack.admin.query("UPDATE pim_app.conversations SET model = $2 WHERE public_chat_id = $1", [chatId, JSON.stringify({ provider: "faux", id })]);
		const choose = async (level: string | null) => expect((await web.call("PUT", `/api/sessions/${chatId}/thinking`, { level })).status).toBe(200);
		const askedAt = async (words: string) => {
			efforts.length = 0;
			await say(words, seen(toolUse(fauxToolCall("current_time", {}))) as never);
			return efforts.slice();
		};
		// A model that does not reason takes no level: the chat thinks at the default, whatever was chosen.
		await choose("high");
		expect(await askedAt("plain model")).toEqual(["low"]);
		// The reasoning model takes pi's levels but xhigh and max, which its catalog entry does not map.
		await pin("thinker");
		expect(await askedAt("think hard")).toEqual(["high"]);
		// It holds for every later turn, until it is changed.
		expect(await askedAt("and again")).toEqual(["high"]);
		await choose("minimal");
		expect(await askedAt("less")).toEqual(["minimal"]);
		await choose("xhigh");
		expect(await askedAt("too much")).toEqual(["low"]);
		await choose(null);
		expect(await askedAt("default")).toEqual(["low"]);
		await pin("m");
	}, 120_000);

	it("offers the shell and file tools, tells of the built-in skills by their files when no computer is connected, and keeps skill-writing tools out", async () => {
		let offered: string[] = [];
		await say("work with a document", (ctx: { messages: { role: string; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] }[] }) => {
			const tools = new Set<string>();
			for (const message of ctx.messages) if (message.role === "system") {
				for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
				for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
			}
			offered = [...tools];
			return toolUse(fauxToolCall("current_time", {}));
		});
		expect(offered).toEqual(["codemode"]);
		// The apps' tools and retired tools are never offered directly to the model.
		for (const deferred of ["app_deploy", "app_backends", "app_logs", "app_stop", "outpost_app_deploy"]) expect(offered).not.toContain(deferred);
		for (const retired of ["write_skill", "install_skill", "note_create", "note_show", "note_read", "note_edit", "note_list", "app_create", "app_update", "app_read", "app_show", "app_list"]) expect(offered).not.toContain(retired);
		// With no computer to ask, the built-in skills are the ones told of, each with the file an agent reads it from.
		const transcriptText = await transcript();
		expect(transcriptText).toContain("Skills in /workspace/skills (read SKILL.md via codemode tools.file_read when relevant):");
		expect(transcriptText).toContain("- computer-apps (/workspace/skills/computer-apps/SKILL.md): Build and open static multi-file apps");
		expect(transcriptText).toContain("- shared-documents (/workspace/skills/shared-documents/SKILL.md): Work with ordinary shared Markdown files");
	}, 120_000);

	it("leaves what the agent wrote in its reply, a ui block that cannot be drawn and a widget it cannot show included, and tells it what a reply can hold", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Blocks" })).json.id as string;
		const written = "Try:\n```ui\n<box><gauge/></box>\n```\n\n```widget\npim.nothing/here\npim.memory/recent\n```";
		faux.setResponses([fauxAssistantMessage(written)] as never);
		expect((await message(chat, "show me")).status).toBe(202);
		await sentIn(chat, 1);
		// Nothing refuses the answer or changes it: the person's app draws what it can, and shows the rest as code.
		expect(await repliesOf(chat)).toEqual([written]);
		// The prompt says what a reply can hold: the blocks, the ui language, and the widgets there are with what each shows; and nothing of a tool to send with.
		const prompt = await transcriptOf(chat);
		expect(prompt).toContain("```cards");
		expect(prompt).toContain("```ui block");
		expect(prompt).toContain("```widget block");
		expect(prompt).toContain("pim.memory/recent: The newest memories");
		expect(prompt).not.toContain("send_to_user");
		// The widgets are loaded as the person reads: the chat's own widgets route, which names only those it can show.
		const loaded = await web.call("GET", `/api/sessions/${chat}/widgets?ref=pim.nothing/here&ref=pim.memory/recent`);
		expect(loaded.status).toBe(200);
		expect(loaded.json.widgets).toMatchObject([{ id: "pim.memory/recent", kind: "list", items: [{ title: "Tea", detail: "Anibal drinks black tea" }] }]);
	}, 120_000);

	it("sends an HTTP request at once, and only once: a request whose outcome is unknown is never sent again", async () => {
		const request = { method: "POST", url: API, headers: { authorization: "Bearer secret-token" }, body: '{"sku":1}' };
		await say("place the order", toolUse(fauxToolCall("http_request", request)));
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ method: "POST", url: API, body: '{"sku":1}' });
		expect(sent[0]!.headers["idempotency-key"]).toMatch(/^pim-/);
		expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.approvals WHERE tool = 'http:request'")).rows[0].n).toBe(0);
		expect((await d.stack.admin.query("SELECT state, tool_name FROM pim_runtime.external_operations WHERE owner_id = $1", [ownerId])).rows).toEqual([{ state: "completed", tool_name: "http_request" }]);

		// The connection fails after the request may have gone out: it is not sent again and waits for reconciliation.
		failNext = true;
		await say("place it again", toolUse(fauxToolCall("http_request", { ...request, body: '{"sku":2}' })));
		failNext = false;
		expect((await results("http_request")).at(-1)).toMatch(/may or may not have reached/);
		expect(sent).toHaveLength(1);
		expect((await d.stack.admin.query("SELECT state FROM pim_runtime.external_operations WHERE owner_id = $1 ORDER BY created_at", [ownerId])).rows.map((r) => r.state)).toEqual(["completed", "needs_reconciliation"]);
	}, 120_000);

	it("runs a chat on the model chosen for it as often as the person changes it, and not on another", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Switching" })).json.id as string;
		const pin = (id: string | null) => d.stack.admin.query("UPDATE pim_app.conversations SET model = $2 WHERE public_chat_id = $1", [chat, id && JSON.stringify({ provider: "faux", id })]);
		const modelsRun = async () => {
			const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_runtime.conversation_partitions WHERE public_chat_id = $1", [chat])).rows[0];
			if (!c) return [];
			return (await readTranscript(d.stack.runtime, ownerId, c.partition_id, Number(c.conversation_id))).flatMap((e) => ((e as { model?: { role: string; model?: string }[] }).model ?? []).filter((m) => m.role === "assistant").map((m) => m.model));
		};
		let sentCount = 0;
		const ask = async (id: string | null, expected: (string | undefined)[]) => {
			await pin(id);
			const word = `reply ${++sentCount}`;
			faux.setResponses([fauxAssistantMessage(word)] as never);
			expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: `switch-${sentCount}`, text: "hi" })).status).toBe(202);
			await waitFor(`the turn ${sentCount}`, async () => ((await modelsRun()).length >= expected.length ? true : undefined), 30_000);
			expect(await modelsRun()).toEqual(expected);
		};
		await ask("m2", ["m2"]);
		await ask("m", ["m2", "m"]);
		await ask("m2", ["m2", "m", "m2"]);
		// A model the catalog cannot run is not a reason to stay on the one before it: the chat falls back to the deployment's default, which is what shows it is not on m2.
		await ask("gone", ["m2", "m", "m2", "m"]);
	}, 120_000);

	it("ends a turn at its reply, and asks a person's message that was answered with nothing, or cut off, to be answered once more but background work never", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Guard" })).json.id as string;
		const idle = async () => (await d.stack.admin.query("SELECT busy FROM pim_projection.sidebar_session_projection WHERE chat_id = $1", [chat])).rows[0]?.busy === false;
		const blank = () => fauxAssistantMessage([{ type: "text", text: "\n" }, { type: "thinking", thinking: "" }] as never);
		const asked: string[] = [];
		const noting = (answer: unknown) => (ctx: { messages: unknown[] }) => (asked.push(JSON.stringify(ctx.messages.at(-1))), answer);
		let turn = 0;
		const run = async (text: string, script: unknown[]) => {
			asked.length = 0;
			faux.setResponses(script.map((answer) => noting(answer)) as never);
			expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: `guard-${++turn}`, text })).status).toBe(202);
			await waitFor(`the turn ${turn} to end`, async () => (asked.length >= script.length && (await idle()) ? true : undefined), 60_000);
			// A request that was never made would show up late, so give the Runner a moment to make it.
			await new Promise((r) => setTimeout(r, 1000));
			faux.setResponses([] as never);
			return asked.length;
		};
		const note = () => fauxToolCall("note", { title: `Tea ${turn}`, body: "Black tea" });
		// A reply with text after a tool round ends the turn: one request for the round, one for the reply, and no more.
		expect(await run("go", [toolUse(note()), fauxAssistantMessage("Noted.")])).toBe(2);
		// Text beside a tool call is a note on the way, not the reply: the turn goes on until an answer with no tool call.
		expect(await run("go again", [fauxAssistantMessage([{ type: "text", text: "Noting it." }, note()] as never, { stopReason: "toolUse" }), fauxAssistantMessage("Noted again.")])).toBe(2);
		// A person's message answered with nothing is asked once more, and its reply is what the person reads.
		expect(await run("hello", [blank(), fauxAssistantMessage("Hi there.")])).toBe(2);
		expect(asked[1]).toContain("[Reply required]");
		// Answered with nothing twice, the turn fails and is not held.
		expect(await run("hello?", [blank(), blank()])).toBe(2);
		await waitFor("the error as the last message", async () => {
			const last = (await d.stack.admin.query("SELECT message FROM pim_projection.chat_transcript_projection WHERE chat_id = $1 AND NOT partial ORDER BY position DESC LIMIT 1", [chat])).rows[0]?.message;
			return last?.stopReason === "error" && last.error === "The agent ended its turn without answering." ? true : undefined;
		}, 60_000);
		expect(await repliesOf(chat)).toEqual(["Noted.", "Noted again.", "Hi there."]);
		// Background work owes no reply: a scheduled task that stops with nothing is left alone.
		expect(await run('[Scheduled task "Report" s1] check', [blank()])).toBe(1);
	}, 240_000);

	it("asks the model again in a chat whose request failed, and starts a new context at a person's request", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Retry" })).json.id as string;
		const entries = async () => {
			// A chat made after the cutover has its real conversation id in the runtime's directory; the application's is provisional.
			const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_runtime.conversation_partitions WHERE public_chat_id = $1", [chat])).rows[0];
			return c ? readTranscript(d.stack.runtime, ownerId, c.partition_id, Number(c.conversation_id)) : [];
		};
		const said = async (words: string) => (await entries()).some((e) => JSON.stringify(e).includes(words));
		// A request that fails for a reason of the provider's, which neither the Runner's failover nor pi retries, ends the turn with the error and holds the run.
		faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "the provider crashed" })] as never);
		expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: "retry-1", text: "what is 2+2" })).status).toBe(202);
		await waitFor("the failed request", async () => ((await said("the provider crashed")) ? true : undefined), 60_000);
		// The runtime's transcript is ahead of Live's projection, which a retry reads: wait until the error is the last message the Gate would see.
		await waitFor("the error projected as the chat's last message", async () => {
			const last = (await d.stack.admin.query("SELECT message FROM pim_projection.chat_transcript_projection WHERE chat_id = $1 AND NOT partial ORDER BY position DESC LIMIT 1", [chat])).rows[0]?.message;
			return last?.role === "assistant" && last.stopReason === "error" ? true : undefined;
		}, 60_000);
		// Nothing to retry in a chat that is not held.
		const other = (await web.call("POST", "/api/sessions", { title: "Fine" })).json.id as string;
		expect((await web.call("POST", `/api/sessions/${other}/retry`, {})).status).toBe(409);
		// The failed run is held, so retrying asks the model again where it stopped: it answers, and the message is in the transcript once.
		faux.setResponses([fauxAssistantMessage("Four.")] as never);
		expect((await web.call("POST", `/api/sessions/${chat}/retry`, {})).status).toBe(200);
		await waitFor("the answer after the retry", async () => ((await said("Four.")) ? true : undefined), 60_000);
		expect((await entries()).filter((e) => e.kind === "pi.user" && JSON.stringify(e).includes("what is 2+2"))).toHaveLength(1);
		// A chat that has been answered is not held any more, once the Gate's view of it has the answer's send as its last message.
		await waitFor("the answer as the chat's last message", async () => {
			const last = (await d.stack.admin.query("SELECT message FROM pim_projection.chat_transcript_projection WHERE chat_id = $1 AND NOT partial ORDER BY position DESC LIMIT 1", [chat])).rows[0]?.message;
			return last?.role === "assistant" && last.stopReason === "stop" ? true : undefined;
		}, 60_000);
		expect((await web.call("POST", `/api/sessions/${chat}/retry`, {})).status).toBe(409);

		// Reset: the chat starts a new context, carrying the handoff the person gave, and keeps answering from there.
		expect((await web.call("POST", `/api/sessions/${chat}/reset`, { commandId: "reset-1", handoff: "We were doing sums; the last answer was four." })).status).toBe(202);
		await waitFor("the new context", async () => ((await entries()).some((e) => e.kind === "pi.reset") && (await said("We were doing sums")) ? true : undefined), 60_000);
		faux.setResponses([fauxAssistantMessage("Six.")] as never);
		expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: "retry-2", text: "and 3+3" })).status).toBe(202);
		await waitFor("the answer in the new context", async () => ((await said("Six.")) ? true : undefined), 60_000);
	}, 180_000);

	it("ends a turn the provider refused as invalid, instead of holding it, and does not keep an answer that stopped with nothing in it", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Refused" })).json.id as string;
		const busy = async () => (await d.stack.admin.query("SELECT busy FROM pim_projection.sidebar_session_projection WHERE chat_id = $1", [chat])).rows[0]?.busy as boolean | undefined;
		const lastShown = async () => (await d.stack.admin.query("SELECT message FROM pim_projection.chat_transcript_projection WHERE chat_id = $1 AND NOT partial ORDER BY position DESC LIMIT 1", [chat])).rows[0]?.message;
		const entries = async () => {
			const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_runtime.conversation_partitions WHERE public_chat_id = $1", [chat])).rows[0];
			return readTranscript(d.stack.runtime, ownerId, c.partition_id, Number(c.conversation_id));
		};
		// Vertex's refusal of a message without parts: asking again fails the same way, so the chat is not left at work, and the error is the last thing in it.
		faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 INVALID_ARGUMENT: Unable to submit request because it must include at least one parts field" })] as never);
		expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: "refused-1", text: "hello" })).status).toBe(202);
		await waitFor("the refused turn to end", async () => ((await lastShown())?.stopReason === "error" && (await busy()) === false ? true : undefined), 60_000);
		// A later message is a new turn: the model narrates a tool call, then stops with a lone newline and an empty thought, as in the incident, and is reminded to answer, which it then does.
		faux.setResponses([fauxAssistantMessage([{ type: "text", text: "Hello!" }, fauxToolCall("trigger", { action: "list" })] as never, { stopReason: "toolUse" }), fauxAssistantMessage([{ type: "text", text: "\n" }, { type: "thinking", thinking: "" }] as never), fauxAssistantMessage("Hello again!")] as never);
		expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: "refused-2", text: "hello again" })).status).toBe(202);
		await waitFor("the turn after the refusal", async () => ((await entries()).some((e) => JSON.stringify(e).includes("Hello again!")) && (await busy()) === false ? true : undefined), 60_000);
		// The blank stop is stored with no content, and the chat shows nothing for it: only the answer after the reminder is a stop it shows.
		const answers = (await entries()).flatMap((e) => ((e as { model?: { role: string; stopReason?: string; content: unknown[] }[] }).model ?? []).filter((m) => m.role === "assistant" && m.stopReason === "stop"));
		expect(answers).toEqual([expect.objectContaining({ content: [] }), expect.objectContaining({ content: [expect.objectContaining({ text: "Hello again!" })] })]);
		const shown = (await d.stack.admin.query("SELECT message FROM pim_projection.chat_transcript_projection WHERE chat_id = $1 AND NOT partial ORDER BY position", [chat])).rows.map((r) => r.message as { role: string; stopReason?: string; parts: { text?: string }[] });
		expect(shown.filter((m) => m.role === "assistant" && m.stopReason === "stop").map((m) => m.parts[0]?.text)).toEqual(["Hello again!"]);
	}, 180_000);

	it("ends the turn when the agent keeps stopping without answering, and the empty answers do not poison the next request", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Silent" })).json.id as string;
		const busy = async () => (await d.stack.admin.query("SELECT busy FROM pim_projection.sidebar_session_projection WHERE chat_id = $1", [chat])).rows[0]?.busy as boolean | undefined;
		const lastShown = async () => (await d.stack.admin.query("SELECT message FROM pim_projection.chat_transcript_projection WHERE chat_id = $1 AND NOT partial ORDER BY position DESC LIMIT 1", [chat])).rows[0]?.message;
		const blank = () => fauxAssistantMessage([{ type: "text", text: "\n" }, { type: "thinking", thinking: "" }] as never);
		// The answer, and the reminder that follows it, are empty: the second stop fails the run.
		faux.setResponses([blank(), blank()] as never);
		expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: "silent-1", text: "hello" })).status).toBe(202);
		await waitFor("the failed turn to end", async () => ((await lastShown())?.error?.includes("without answering") && (await busy()) === false ? true : undefined), 60_000);
		const stored = (await d.stack.admin.query("SELECT message FROM pim_projection.chat_transcript_projection WHERE chat_id = $1 AND NOT partial", [chat])).rows.map((r) => r.message as { role: string; parts: unknown[] });
		// Nothing the model said is shown but the error, which has no parts.
		expect(stored.filter((m) => m.role === "assistant")).toEqual([expect.objectContaining({ stopReason: "error", parts: [] })]);
		const asked: string[] = [];
		faux.setResponses([(ctx: { messages: unknown[] }) => (asked.push(JSON.stringify(ctx.messages)), fauxAssistantMessage("Hi!"))] as never);
		expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: "silent-2", text: "anyone there?" })).status).toBe(202);
		await waitFor("the next turn", async () => ((await lastShown())?.stopReason === "stop" && (await busy()) === false ? true : undefined), 60_000);
		// The request had no assistant message with nothing in it, and the person's messages and the reminders were sent together.
		const sent = JSON.parse(asked[0]!) as { role: string; content: unknown }[];
		expect(sent.filter((m) => m.role === "assistant")).toEqual([]);
		expect(JSON.stringify(sent)).toContain("anyone there?");
	}, 180_000);

	it("retries from a message in place: later messages leave the chat and the model's context, and the message is answered again", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Retry here" })).json.id as string;
		const shown = async () => (await d.stack.admin.query("SELECT entry_id, message FROM pim_projection.chat_transcript_projection WHERE chat_id = $1 AND NOT partial ORDER BY position", [chat])).rows as { entry_id: string; message: { role: string; parts: { text?: string; arguments?: { message?: string } }[] } }[];
		const words = async () => JSON.stringify((await shown()).map((r) => r.message));
		const turn = async (text: string, answer: string) => {
			faux.setResponses([fauxAssistantMessage(answer)] as never);
			expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: `retry-turn-${answer}`, text })).status).toBe(202);
			await waitFor(`the answer ${answer}`, async () => {
				const rows = await shown();
				return (await words()).includes(answer) && rows.at(-1)?.message.role === "assistant" ? true : undefined;
			}, 60_000);
		};
		await turn("one", "A1");
		await turn("two", "A2");
		await turn("three", "A3");
		const user = async (text: string) => (await shown()).find((r) => r.message.role === "user" && r.message.parts[0]?.text === text)!.entry_id;
		const two = await user("two");
		// Not a message to retry from: an answer, a message that is not there, a chat that is not the person's, and a caller that has not signed in.
		const answerId = (await shown()).find((r) => r.message.role === "assistant")!.entry_id;
		expect((await web.call("POST", `/api/sessions/${chat}/messages/${answerId}/retry`, {})).status).toBe(400);
		expect((await web.call("POST", `/api/sessions/${chat}/messages/999999/retry`, {})).status).toBe(400);
		expect((await web.call("POST", `/api/sessions/00000000-0000-4000-8000-000000000000/messages/${two}/retry`, {})).status).toBe(404);
		expect((await new Client(web.base, d.ingressSecret).call("POST", `/api/sessions/${chat}/messages/${two}/retry`, {})).status).toBe(401);
		expect(await words()).toContain("A3");
		// The model is asked again with what it had been given up to the message: not its own first answer to it, and nothing the person said after.
		const asked: string[] = [];
		faux.setResponses([(ctx: { messages: unknown[] }) => (asked.push(JSON.stringify(ctx.messages)), fauxAssistantMessage("A2 again"))] as never);
		expect((await web.call("POST", `/api/sessions/${chat}/messages/${two}/retry`, {})).status).toBe(202);
		await waitFor("the answer again", async () => ((await words()).includes("A2 again") && (await shown()).at(-1)?.message.role === "assistant" ? true : undefined), 60_000);
		expect(asked).toHaveLength(1);
		expect(asked[0]).toContain("A1");
		expect(asked[0]).toContain('"two"');
		for (const gone of ["A2\"", "three", "A3"]) expect(asked[0]).not.toContain(gone);
		// The chat shows the message once, with the answer again after it, and the chat's own record of the messages says the same.
		const after = (await shown()).filter((r) => r.message.role === "user").map((r) => r.message.parts[0]?.text);
		expect(after).toEqual(["one", "two"]);
		expect((await shown()).find((r) => r.message.role === "user" && r.message.parts[0]?.text === "two")?.entry_id).toBe(two);
		const listed = await web.call("GET", `/api/sessions/${chat}/messages`);
		expect(JSON.stringify(listed.json.messages)).not.toContain("A3");
		// Open apps are told which messages went, and the chat goes on from there.
		expect((await events.read(ownerId, `chat:${chat}`, 0, 500)).filter((e) => e.kind === "message.removed").length).toBeGreaterThan(0);
		await turn("four", "A4");
		// A chat at work is refused, and nothing leaves it: the person stops it first.
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		faux.setResponses([(async () => (await held, fauxAssistantMessage("A5")))] as never);
		expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: "retry-turn-five", text: "five" })).status).toBe(202);
		const refused = await web.call("POST", `/api/sessions/${chat}/messages/${two}/retry`, {});
		expect(refused).toMatchObject({ status: 409, json: { error: "busy" } });
		release();
		await waitFor("the answer A5", async () => ((await words()).includes("A5") && (await shown()).at(-1)?.message.role === "assistant" ? true : undefined), 60_000);
		expect(await words()).toContain("A4");
	}, 180_000);

	it("retries from a message in a chat whose request failed and is held, which ends the held run", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Held" })).json.id as string;
		const shown = async () => (await d.stack.admin.query("SELECT entry_id, message FROM pim_projection.chat_transcript_projection WHERE chat_id = $1 AND NOT partial ORDER BY position", [chat])).rows as { entry_id: string; message: { role: string; stopReason?: string; parts: { text?: string }[] } }[];
		faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "the provider crashed" })] as never);
		expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: "held-1", text: "what is 2+2" })).status).toBe(202);
		await waitFor("the error as the chat's last message", async () => ((await shown()).at(-1)?.message.stopReason === "error" ? true : undefined), 60_000);
		const asked = (await shown()).find((r) => r.message.role === "user")!.entry_id;
		faux.setResponses([fauxAssistantMessage("Four.")] as never);
		expect((await web.call("POST", `/api/sessions/${chat}/messages/${asked}/retry`, {})).status).toBe(202);
		await waitFor("the answer", async () => ((await shown()).at(-1)?.message.stopReason === "stop" ? true : undefined), 60_000);
		// The error is gone with the rest that came after the message, and the chat is not at work.
		expect((await shown()).map((r) => r.message.role)).toEqual(["user", "assistant"]);
		await waitFor("the chat to be idle", async () => ((await d.stack.admin.query("SELECT busy FROM pim_projection.sidebar_session_projection WHERE chat_id = $1", [chat])).rows[0]?.busy === false ? true : undefined), 60_000);
	}, 180_000);

	it("forks a chat at a message of the agent's, or before one of the person's so it can be sent again changed", async () => {
		const shown = async (chat: string) => (await d.stack.admin.query("SELECT entry_id, message FROM pim_projection.chat_transcript_resolved((SELECT owner_id FROM pim_app.conversations WHERE public_chat_id = $1::uuid), $1::text) WHERE NOT partial ORDER BY position", [chat])).rows as { entry_id: string; message: { role: string; parts: { text?: string }[] } }[];
		const texts = async (chat: string) => JSON.stringify((await shown(chat)).map((r) => r.message));
		const turn = async (chat: string, text: string, answer: string) => {
			faux.setResponses([fauxAssistantMessage(answer)] as never);
			expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: `fork-${answer}`, text })).status).toBe(202);
			// The answer is in the chat as the Gate shows it, and the chat is not at work: a fork at the answer has it.
			await waitFor(`the turn ended ${answer}`, async () => {
				const rows = (await shown(chat)).map((r) => r.message);
				const busy = (await d.stack.admin.query("SELECT busy FROM pim_projection.sidebar_session_projection WHERE chat_id = $1", [chat])).rows[0]?.busy;
				return rows.some((m) => m.role === "assistant" && JSON.stringify(m).includes(answer)) && busy === false ? true : undefined;
			}, 60_000);
		};
		const chat = (await web.call("POST", "/api/sessions", { title: "Trip" })).json.id as string;
		await turn(chat, "first question", "first answer");
		await turn(chat, "second question", "second answer");
		const parent = await shown(chat);
		const user = parent.filter((r) => r.message.role === "user");
		expect(user).toHaveLength(2);

		// What can't be forked there is refused: an agent's message to edit, a person's to fork at, and a message that isn't in the chat.
		const assistant = parent.find((r) => r.message.role === "assistant")!;
		expect((await web.call("POST", `/api/sessions/${chat}/fork`, { before: assistant.entry_id })).status).toBe(400);
		expect((await web.call("POST", `/api/sessions/${chat}/fork`, { at: user[0]!.entry_id })).status).toBe(400);
		expect((await web.call("POST", `/api/sessions/${chat}/fork`, { before: "999999999" })).status).toBe(400);
		expect((await web.call("POST", `/api/sessions/${chat}/fork`, {})).status).toBe(400);

		// Editing the second question: a fork that has what came before it, and nothing from it on.
		const edited = await web.call("POST", `/api/sessions/${chat}/fork`, { before: user[1]!.entry_id });
		expect(edited.status).toBe(200);
		const fork = edited.json.id as string;
		expect(fork).not.toBe(chat);
		expect(edited.json.title).toBe("Trip (fork #1)");
		const before = parent.slice(0, parent.findIndex((r) => r.entry_id === user[1]!.entry_id));
		await waitFor("the fork's transcript", async () => ((await shown(fork)).length === before.length ? true : undefined), 60_000);
		expect((await shown(fork)).map((r) => r.entry_id)).toEqual(before.map((r) => r.entry_id));
		// Sending the edited message goes to the fork, which asks the model with the first exchange and the edit, not the question it replaced.
		await turn(fork, "second question, reworded", "reworded answer");
		expect(await texts(fork)).toContain("first answer");
		expect(await texts(fork)).not.toContain('"second question"');
		expect(await texts(chat)).not.toContain("reworded");
		expect((await shown(chat)).map((r) => r.entry_id)).toEqual(parent.map((r) => r.entry_id));

		// A fork at the agent's first message ends at that message, which called no tool, so nothing is left unanswered; its number goes on from the first fork's.
		const at = await web.call("POST", `/api/sessions/${chat}/fork`, { at: assistant.entry_id });
		expect(at.status).toBe(200);
		expect(at.json.title).toBe("Trip (fork #2)");
		await waitFor("the fork at a message", async () => ((await shown(at.json.id)).at(-1)?.entry_id === assistant.entry_id ? true : undefined), 60_000);

		// Editing the first message leaves nothing before it: a new chat, not a fork.
		const fresh = await web.call("POST", `/api/sessions/${chat}/fork`, { before: user[0]!.entry_id });
		expect(fresh.status).toBe(200);
		expect((await d.stack.admin.query("SELECT forked_from FROM pim_app.conversations WHERE public_chat_id = $1", [fresh.json.id])).rows[0].forked_from).toBeNull();
		await turn(fresh.json.id, "first question, reworded", "fresh answer");
	}, 180_000);

	it("starts a coding thread only under an admin's grant, through Forge", async () => {
		// Every thread runs on a model that is named: a pi thread's is one of the person's own providers' (added below), and an Amp thread's is Amp's.
		let pi = { provider: "own:pv_none", model: "tiny" };
		const ampModel = { provider: "openai", model: "gpt-6.1-sol" };
		await say("start a coding thread", toolUse(fauxToolCall("coding_start", { task: "Fix the flaky test", repo: REPO, profile: pi })));
		expect((await results("coding_start"))[0]).toMatch(/no-coding-grant/);
		// With no sandbox pool to run a thread in, and no Amp to run one in an orb, the prompt says coding is unavailable; the pool made below takes the line away.
		expect(await transcript()).toContain("Coding threads are unavailable");
		expect((await d.stack.admin.query("SELECT 1 FROM pim_forge.forge_threads WHERE owner_id = $1", [ownerId])).rowCount).toBe(0);

		expect((await web.call("POST", "/api/admin/coding-grants", { ownerId, permissions: ["coding:start", "coding:steer"], repositories: ["github.com/acme/*"], pools: ["default"] })).status).toBe(201);
		const forgeDb = d.stack.admin as unknown as ForgeDb;
		await new ForgeScheduler(forgeDb, new (await import("@pim/forge/store")).ForgeStore(forgeDb), Date.now).upsertPool({ poolId: "default", provider: "local", size: 10 });
		const added = await web.call("POST", "/api/providers", { name: "Local", url: "http://127.0.0.1:9/v1", models: ["tiny"], key: "sk-local" });
		expect(added.status).toBe(201);
		pi = { provider: `own:${added.json.provider.id}`, model: "tiny" };
		// A start that names no model, or half of one, is refused where it starts, with nothing recorded and nothing defaulted.
		const none = (await d.stack.admin.query("SELECT 1 FROM pim_forge.forge_threads WHERE owner_id = $1", [ownerId])).rowCount;
		for (const profile of [undefined, {}, { provider: "faux" }, { model: "m" }, { provider: "faux", model: " " }]) {
			await say("no model", toolUse(fauxToolCall("coding_start", { task: "Fix the flaky test", repo: REPO, ...(profile ? { profile } : {}) } as never)));
			expect((await results("coding_start")).at(-1), JSON.stringify(profile)).toMatch(/profile/);
		}
		expect((await d.stack.admin.query("SELECT 1 FROM pim_forge.forge_threads WHERE owner_id = $1", [ownerId])).rowCount).toBe(none);
		await say("try again", toolUse(fauxToolCall("coding_start", { task: "Fix the flaky test", repo: REPO, profile: pi })));
		const threads = (await d.stack.admin.query("SELECT thread_id, repo, task FROM pim_forge.forge_threads WHERE owner_id = $1", [ownerId])).rows;
		expect(threads).toHaveLength(1);
		expect(threads[0]).toMatchObject({ task: "Fix the flaky test" });
		expect((await d.stack.admin.query("SELECT profile FROM pim_forge.forge_threads WHERE thread_id = $1", [threads[0].thread_id])).rows[0].profile).toEqual({ providerId: pi.provider, model: "tiny" });
		expect((await results("coding_start")).at(-1)).toContain(threads[0].thread_id);
		// A pi thread asked to run on a model the person doesn't have is refused where it starts, with nothing recorded.
		const threadsNow = (await d.stack.admin.query("SELECT 1 FROM pim_forge.forge_threads WHERE owner_id = $1", [ownerId])).rowCount;
		await say("a model I don't have", toolUse(fauxToolCall("coding_start", { task: "Nope", repo: REPO, harness: "pi", profile: { provider: "own:nope", model: "x" } })));
		expect((await results("coding_start")).at(-1)).toMatch(/no model provider own:nope/);
		expect((await d.stack.admin.query("SELECT 1 FROM pim_forge.forge_threads WHERE owner_id = $1", [ownerId])).rowCount).toBe(threadsNow);
		// Its state reads back through the tool, as the owner's.
		await say("how is it going?", toolUse(fauxToolCall("coding_inspect", { thread: threads[0].thread_id })));
		expect((await results("coding_inspect")).at(-1)).toContain(threads[0].thread_id);
		// v1's spelling and shapes still work: `thread_id`, a brief that never carries what signs the thread's grants, a list when no thread is named, and each view: a diff that says nothing is committed yet, the transcript, a message whole, and the test runs.
		const inspect = async (args: Record<string, any>) => {
			await say("inspect", toolUse(fauxToolCall("coding_inspect", args)));
			return (await results("coding_inspect")).at(-1)!;
		};
		const one = await inspect({ thread_id: threads[0].thread_id, view: "status" });
		const list = await inspect({});
		const diff = await inspect({ thread_id: threads[0].thread_id, view: "diff" });
		const page = await inspect({ thread: threads[0].thread_id, view: "transcript", tail: true, limit: 5 });
		const output = await inspect({ thread: threads[0].thread_id, view: "transcript_output" });
		const tests = await inspect({ thread: threads[0].thread_id, view: "tests" });
		const nameless = await inspect({ view: "diff" });
		expect(JSON.parse(one)).toMatchObject({ thread_id: threads[0].thread_id, repo: REPO, harness: "pi", task: "Fix the flaky test", turn_under_way: false });
		expect(one).not.toMatch(/gatewayNonce|gateway_nonce|leaseHolder/);
		expect(JSON.parse(list)).toEqual({ threads: [expect.objectContaining({ thread_id: threads[0].thread_id, task: "Fix the flaky test", status: expect.any(String) })] });
		expect(diff).toMatch(/Nothing committed yet/);
		expect(JSON.parse(page)).toHaveProperty("messages");
		expect(output).toBeDefined();
		expect(tests).toBe("It hasn't run any tests.");
		expect(nameless).toMatch(/Say which coding thread/);
		// Inspection never executes: a command with the tests view is refused with the explicit check tool named,
		// and nothing is recorded as run.
		const runsBefore = (await d.stack.admin.query("SELECT count(*) c FROM pim_forge.forge_test_runs WHERE thread_id = $1", [threads[0].thread_id])).rows[0].c;
		const withCommand = await inspect({ thread: threads[0].thread_id, view: "tests", command: ["pnpm", "test"] });
		expect(withCommand).toMatch(/coding_inspect never runs commands/);
		expect(withCommand).toContain("coding_run_check");
		expect((await d.stack.admin.query("SELECT count(*) c FROM pim_forge.forge_test_runs WHERE thread_id = $1", [threads[0].thread_id])).rows[0].c).toBe(runsBefore);
		// The structured command record reads back (empty here: this thread has run nothing), and an explicit check
		// is refused where no workspace runs, recording nothing.
		await say("which commands?", toolUse(fauxToolCall("coding_commands", { thread: threads[0].thread_id })));
		expect(JSON.parse((await results("coding_commands")).at(-1)!)).toMatchObject({ thread_id: threads[0].thread_id, commands: [], total: 0 });
		await say("run the tests", toolUse(fauxToolCall("coding_run_check", { thread: threads[0].thread_id, command: ["pnpm", "test"] })));
		expect((await results("coding_run_check")).at(-1)).toMatch(/workspace/);
		expect((await d.stack.admin.query("SELECT count(*) c FROM pim_forge.forge_test_runs WHERE thread_id = $1", [threads[0].thread_id])).rows[0].c).toBe(runsBefore);
		await say("interrupt it", toolUse(fauxToolCall("coding_interrupt", { thread: threads[0].thread_id })));
		expect(JSON.parse((await results("coding_interrupt")).at(-1)!)).toMatchObject({ thread_id: threads[0].thread_id, interrupted: true });
		// The supported steer surface can revoke an existing PR grant without starting a turn or replacing the workspace.
		const grantedPr = { repo: REPO, number: 57, branch: "existing-layout", grantedBy: ownerId };
		await d.stack.admin.query("UPDATE pim_forge.forge_threads SET pull_request_grant = $2 WHERE thread_id = $1", [threads[0].thread_id, grantedPr]);
		expect(JSON.parse(await inspect({ thread: threads[0].thread_id }))).toMatchObject({ update_pull_request: grantedPr });
		let offeredTools: string[] = [];
		await say("revoke the existing PR target", (ctx: { messages: { role: string; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] }[] }) => {
			// Inspect the tool surface actually offered to the model and the codemode schema of coding_steer in this existing conversation.
			const tools = new Set<string>();
			for (const m of ctx.messages) if (m.role === "system") {
				for (const t of m.toolsRemoved ?? []) tools.delete(t.name);
				for (const t of m.toolsAdded ?? []) tools.add(t.name);
			}
			offeredTools = [...tools];
			return toolUse(
				fauxToolCall("codemode", {
					code: `const desc = await describeTool("coding_steer"); const res = await tools.coding_steer(${JSON.stringify({ thread: threads[0].thread_id, update_pull_request: null })}); return { desc, res };`,
				}),
			);
		});
		expect(offeredTools).toEqual(["codemode"]);
		const revokeOut = JSON.parse((await results("coding_steer")).at(-1)!) as { desc: string; res: string };
		expect(revokeOut.desc).toContain("coding_steer");
		expect(revokeOut.desc).toMatch(/update_pull_request\?:\s*(?:number\s*\|\s*null|null\s*\|\s*number)/);
		expect(JSON.parse(revokeOut.res)).toEqual({ status: "done", pullRequestGrant: null });
		expect((await d.stack.admin.query("SELECT pull_request_grant FROM pim_forge.forge_threads WHERE thread_id = $1", [threads[0].thread_id])).rows[0].pull_request_grant).toBeNull();
		// Stopping keeps the thread and its work; archiving ends it for good. Both need the right to steer, which this grant holds.
		const id = threads[0].thread_id;
		await say("stop it", toolUse(fauxToolCall("coding_stop", { thread: id })));
		expect(JSON.parse((await results("coding_stop")).at(-1)!)).toMatchObject({ thread_id: id });
		await say("start another", toolUse(fauxToolCall("coding_start", { task: "A second one", repo: REPO, profile: pi })));
		const second = (await d.stack.admin.query("SELECT thread_id FROM pim_forge.forge_threads WHERE owner_id = $1 AND task = 'A second one'", [ownerId])).rows[0].thread_id as string;
		await say("end it", toolUse(fauxToolCall("coding_stop", { thread: second, archive: true })));
		expect(JSON.parse((await results("coding_stop")).at(-1)!)).toEqual({ thread_id: second, status: "archived", workspace_retained: true });
		// A scoped call (bound to one outpost) against this cloud thread is refused at the tool boundary on the
		// canonical ref — thread_id alone included — before anything runs or mutates; execution tools fail
		// closed on the unconnected fabricated device first, and equally mutate nothing.
		const fakeScope = { outpostId: "pc-fake-mac", incarnation: "inc-fake-1", label: "Fake Mac" };
		const inboxCount = async (t: string) => Number((await d.stack.admin.query("SELECT count(*) c FROM pim_forge.forge_inbox WHERE thread_id = $1", [t])).rows[0].c);
		await say("scoped inspect by thread_id", toolUse(fauxToolCall("coding_inspect", { thread_id: id, __outpost: fakeScope })));
		expect((await results("coding_inspect")).at(-1)).toMatch(/placed in the cloud, not on the outpost this scope is bound to/);
		await say("scoped commands with disagreeing spellings", toolUse(fauxToolCall("coding_commands", { thread_id: id, thread: second, __outpost: fakeScope })));
		expect((await results("coding_commands")).at(-1)).toMatch(/name different coding threads/);
		const inboxBefore = await inboxCount(id);
		await say("scoped steer by thread_id", toolUse(fauxToolCall("coding_steer", { thread_id: id, text: "scoped steer must not land", __outpost: fakeScope })));
		expect((await results("coding_steer")).at(-1)).toMatch(/no longer connected as it was when this was asked/);
		expect(await inboxCount(id)).toBe(inboxBefore);
		await say("scoped pull request grant", toolUse(fauxToolCall("coding_steer", { thread_id: id, update_pull_request: 57, __outpost: fakeScope })));
		expect((await results("coding_steer")).at(-1)).toMatch(/no longer connected as it was when this was asked/);
		expect((await d.stack.admin.query("SELECT pull_request_grant FROM pim_forge.forge_threads WHERE thread_id = $1", [id])).rows[0].pull_request_grant).toBeNull();
		await say("scoped steer with disagreeing spellings", toolUse(fauxToolCall("coding_steer", { thread_id: id, thread: second, text: "must not land either", __outpost: fakeScope })));
		expect((await results("coding_steer")).at(-1)).toMatch(/no longer connected as it was when this was asked|name different coding threads/);
		expect(await inboxCount(id)).toBe(inboxBefore);
		// A person's push, pull request and merge are their own act (the app's routes, gated by their own permissions): an agent has no tool for any of them.
		const registered = ((await import("../src/agent-tools.ts")).pimExtensions({ ownerId: "o_".padEnd(28, "0"), partitionId: "", runtime: {} } as never, []).flatMap((e) => e.tools ?? []) as unknown as { name: string }[]).map((t) => t.name);
		expect(registered.filter((n) => /^coding_/.test(n)).sort()).toEqual(["coding_commands", "coding_discard_workspace", "coding_inspect", "coding_interrupt", "coding_run_check", "coding_start", "coding_steer", "coding_stop"]);
	}, 120_000);
	it("shows a person the push, pull request or merge Forge needs them to approve when they ask for it in the app, and carries their answer back to it", async () => {
		const id = (await d.stack.admin.query("SELECT thread_id FROM pim_forge.forge_threads WHERE owner_id = $1", [ownerId])).rows[0].thread_id as string;
		const granted = await web.call("POST", "/api/admin/coding-grants", { ownerId, permissions: ["coding:pr"], repositories: ["github.com/acme/*"], pools: ["default"] });
		expect(granted.status).toBe(201);
		const waiting = async () => (await d.stack.admin.query("SELECT id, tool, public_chat_id, args FROM pim_app.approvals WHERE state = 'waiting' AND args ? 'forgeApproval'")).rows;
		const forgeState = async () => (await d.stack.admin.query("SELECT status FROM pim_forge.forge_approvals WHERE thread_id = $1 AND action = 'pr'", [id])).rows.map((r) => r.status);
		const ask = () => web.call("POST", `/api/coding/threads/${id}/pull-request`, {});
		// Asking twice files one approval, in the person's list.
		expect((await ask()).json).toMatchObject({ status: "approval_required" });
		expect((await ask()).json).toMatchObject({ status: "approval_required" });
		const [filed, ...others] = await waiting();
		expect(others).toEqual([]);
		expect(filed).toMatchObject({ tool: "coding:pr", args: { explicit: true } });
		expect((await web.call("GET", "/api/approvals?status=pending")).json.approvals.map((a: { id: string }) => a.id)).toContain(filed.id);
		expect(await forgeState()).toEqual(["pending"]);
		// Their yes is Forge's, so the next try goes past the approval; a no is Forge's too.
		expect((await web.call("POST", `/api/approvals/${filed.id}/approve`, {})).status).toBe(200);
		expect(await forgeState()).toEqual(["approved"]);
		expect(JSON.stringify((await ask()).json)).not.toMatch(/approval_required/);
		await d.stack.admin.query("DELETE FROM pim_forge.forge_approvals WHERE thread_id = $1", [id]);
		expect((await ask()).json).toMatchObject({ status: "approval_required" });
		const [second] = await waiting();
		expect(second.id).not.toBe(filed.id);
		expect((await web.call("POST", `/api/approvals/${second.id}/deny`, {})).status).toBe(200);
		expect(await forgeState()).toEqual(["denied"]);
		await web.call("DELETE", `/api/admin/coding-grants/${ownerId}/${granted.json.grantId}`);
	}, 120_000);
	it("lets an admin list, give and revoke coding access, and an amp thread needs no pool", async () => {
		// The model each thread names: refused for the grant before it is looked at, or an Amp model, which is Amp's to know.
		const pi = { provider: "faux", model: "m" };
		const ampModel = { provider: "openai", model: "gpt-6.1-sol" };
		const forgeDb = d.stack.admin as unknown as ForgeDb;
		const access = (await web.call("GET", "/api/admin/coding-access")).json;
		expect(access.harnesses.find((h: { id: string }) => h.id === "amp")).toMatchObject({ available: true, runsIn: "orb" });
		expect(access.harnesses.find((h: { id: string }) => h.id === "pi")).toMatchObject({ available: true, runsIn: "sandbox" });
		// The grant the earlier test made by hand is listed, with its holder.
		const listed = (await web.call("GET", "/api/admin/coding-grants")).json.grants;
		expect(listed).toEqual([expect.objectContaining({ ownerId, username: "anibal", permissions: ["coding:start", "coding:steer"], repositories: ["github.com/acme/*"] })]);
		const forgeRows = async () => (await d.stack.admin.query("SELECT permission, source_grant_id FROM pim_forge.forge_grants WHERE subject_id = $1 AND revoked_at IS NULL ORDER BY permission", [ownerId])).rows;
		expect((await forgeRows()).map((r) => r.permission)).toEqual(["coding:abort", "coding:start", "coding:steer"]);

		// Revoking takes both tables' rows back (this grant has no link to its Forge rows, so they are found by what they say) and stops the agent at once.
		expect((await web.call("DELETE", `/api/admin/coding-grants/${ownerId}/${listed[0].grantId}`)).status).toBe(200);
		expect((await web.call("GET", "/api/admin/coding-grants")).json.grants).toEqual([]);
		expect(await forgeRows()).toEqual([]);
		await say("start one", toolUse(fauxToolCall("coding_start", { task: "Nope", repo: REPO, harness: "amp", profile: ampModel })));
		expect((await results("coding_start")).at(-1)).toMatch(/no-coding-grant/);

		// With no sandbox pool and Amp set up, a grant for a host-less repository pattern is enough, and an agent that names no harness gets amp.
		await d.stack.admin.query("UPDATE pim_forge.forge_pools SET enabled = false");
		const given = await web.call("POST", "/api/admin/coding-grants", { ownerId, permissions: ["coding:start", "coding:steer", "coding:push", "coding:pr"], repositories: ["acme/*"] });
		expect(given.status).toBe(201);
		const rows = await forgeRows();
		expect(rows.map((r) => r.permission)).toEqual(["coding:abort", "coding:pr", "coding:push", "coding:start", "coding:steer"]);
		expect(rows.every((r) => r.source_grant_id === given.json.grantId)).toBe(true);
		const before = (await d.stack.admin.query("SELECT 1 FROM pim_forge.forge_threads WHERE owner_id = $1", [ownerId])).rowCount!;
		await say("start one", toolUse(fauxToolCall("coding_start", { task: "Update the docs", repo: REPO, profile: ampModel })));
		const started = (await d.stack.admin.query("SELECT harness, repo FROM pim_forge.forge_threads WHERE owner_id = $1 ORDER BY created_at DESC LIMIT 1", [ownerId])).rows[0];
		expect((await d.stack.admin.query("SELECT 1 FROM pim_forge.forge_threads WHERE owner_id = $1", [ownerId])).rowCount).toBe(before + 1);
		expect(started).toMatchObject({ harness: "amp", repo: REPO });
		// A sandbox harness still needs a pool the grant covers, and a repository outside the grant is refused.
		await say("start another", toolUse(fauxToolCall("coding_start", { task: "Nope", repo: REPO, harness: "pi", profile: pi })));
		expect((await results("coding_start")).at(-1)).toMatch(/no compute pool/);
		await say("start a third", toolUse(fauxToolCall("coding_start", { task: "Nope", repo: "https://github.com/other/app", harness: "amp", profile: ampModel })));
		expect((await results("coding_start")).at(-1)).toMatch(/repository-not-granted/);

		// Guests are never granted, nor are accounts that don't exist or permissions that aren't coding's.
		expect((await web.call("POST", "/api/admin/coding-grants", { ownerId: "o_nobody", permissions: ["coding:start"], repositories: ["acme/*"] })).status).toBe(404);
		expect((await web.call("POST", "/api/admin/coding-grants", { ownerId, permissions: ["coding:start"], repositories: ["not a repo"] })).status).toBe(400);
		expect((await web.call("POST", "/api/admin/coding-grants", { ownerId, permissions: ["admin:grants"], repositories: ["acme/*"] })).status).toBe(400);
		// Amp models belong to the person's Amp account, not Pim's pi model catalog. The tool keeps the selected model and effort in Forge's profile.
		await say("use this Amp model", toolUse(fauxToolCall("coding_start", { task: "Use this Amp model", repo: REPO, harness: "amp", profile: { provider: "openai", model: "gpt-6.1-sol", effort: "xhigh" } })));
		const selected = (await d.stack.admin.query("SELECT thread_id, harness, profile FROM pim_forge.forge_threads WHERE owner_id = $1 AND task = 'Use this Amp model'", [ownerId])).rows;
		expect(selected).toHaveLength(1);
		expect(selected[0]).toMatchObject({ harness: "amp", profile: { providerId: "openai", model: "gpt-6.1-sol", effort: "xhigh" } });
		expect((await results("coding_start")).at(-1)).toContain(selected[0].thread_id);
		void forgeDb;
	}, 120_000);
	it("starts an Amp thread on an Amp project an all-repositories grant covers, and tells a bad address from a missing grant", async () => {
		const project = "https://ampcode.com/@ajac-zero/baku-modeling";
		const profile = { provider: "openai", model: "gpt-6.1-sol" };
		const given = await web.call("POST", "/api/admin/coding-grants", { ownerId, permissions: ["coding:start"], repositories: ["*"] });
		expect(given.status).toBe(201);
		const start = async (repo: string, harness?: string) => {
			await say("start on the Amp project", toolUse(fauxToolCall("coding_start", { task: "Fit the model", repo, profile, ...(harness ? { harness } : {}) })));
			return (await results("coding_start")).at(-1)!;
		};
		const threads = async () => (await d.stack.admin.query("SELECT harness, repo FROM pim_forge.forge_threads WHERE owner_id = $1 AND task = 'Fit the model' ORDER BY created_at", [ownerId])).rows;
		const first = await start(project, "amp");
		expect(await threads(), first).toEqual([{ harness: "amp", repo: project }]);
		// Only Amp can clone it, so it is what an unnamed harness means, even where a sandbox pool exists.
		await d.stack.admin.query("UPDATE pim_forge.forge_pools SET enabled = true");
		const second = await start(`${project}.git`);
		expect(await threads(), second).toEqual([{ harness: "amp", repo: project }, { harness: "amp", repo: project }]);
		expect(await start(project, "pi")).toMatch(/only the amp harness/);
		await d.stack.admin.query("UPDATE pim_forge.forge_pools SET enabled = false");
		const bad = await start("https://ampcode.com/threads/T-1", "amp");
		expect(bad).toMatch(/Not a supported repository address/);
		expect(bad).not.toMatch(/repository-not-granted/);
		expect(await threads()).toHaveLength(2);
		expect((await web.call("DELETE", `/api/admin/coding-grants/${ownerId}/${given.json.grantId}`)).status).toBe(200);

		// A grant that names the project or its owner reaches Forge too, whichever way the admin spelled it, and covers nothing else.
		for (const [granted, count] of [[project, 3], ["ampcode.com/@ajac-zero/*", 4]] as const) {
			const narrow = await web.call("POST", "/api/admin/coding-grants", { ownerId, permissions: ["coding:start"], repositories: [granted] });
			const answer = await start(project, "amp");
			expect(await threads(), answer).toHaveLength(count);
			expect(await start("https://ampcode.com/@someone/baku-modeling", "amp")).toMatch(/repository-not-granted/);
			// The coding page's own route is Forge's check of that copy alone.
			const page = (repo: string) => web.call("POST", "/api/coding/threads", { repo, task: "From the coding page", harness: "amp", provider: "orbs", profile: { providerId: "openai", model: "gpt-6.1-sol" }, operationId: `page:${granted}:${repo}` });
			expect((await page(project)).json.repo).toMatchObject({ url: project });
			expect((await page("https://ampcode.com/@someone/baku-modeling")).status).toBe(403);
			expect((await web.call("DELETE", `/api/admin/coding-grants/${ownerId}/${narrow.json.grantId}`)).status).toBe(200);
			expect((await d.stack.admin.query("SELECT 1 FROM pim_forge.forge_grants WHERE subject_id = $1 AND revoked_at IS NULL AND source_grant_id = $2", [ownerId, narrow.json.grantId])).rowCount).toBe(0);
		}
		// Keeping Amp's host in the copy widens no other grant: one URL for a GitHub repository opens no namesake on another host.
		const url = await web.call("POST", "/api/admin/coding-grants", { ownerId, permissions: ["coding:start"], repositories: ["https://github.com/solo/app"] });
		expect((await web.call("POST", "/api/coding/threads", { repo: "https://gitea.example.test/solo/app", task: "From the coding page", harness: "amp", provider: "orbs", profile, operationId: "page:solo" })).status).toBe(403);
		expect((await web.call("DELETE", `/api/admin/coding-grants/${ownerId}/${url.json.grantId}`)).status).toBe(200);
	}, 120_000);
	it("manages agents and triggers", async () => {
		await say("set things up", toolUse(fauxToolCall("create_agent", { name: "Poet", description: "Writes verse", instructions: "Answer in verse." })));
		const agentId = (await d.stack.admin.query("SELECT id FROM pim_app.agents WHERE name = 'Poet'")).rows[0].id as string;
		const trigger = { action: "create", label: "Hourly", instruction: "check in", source: { kind: "time", schedule: "cron", expression: "0 * * * *", timeZone: "UTC" }, agentId, newChat: true };
		await say(
			"more",
			toolUse(fauxToolCall("trigger", { action: "create", instruction: "Stretch", label: "Stretching", source: { kind: "time", delay_seconds: 3600 } }), fauxToolCall("trigger", trigger)),
			toolUse(fauxToolCall("trigger", { action: "list" }), fauxToolCall("update_agent", { id: agentId, name: "Bard" })),
		);
		expect((await d.stack.admin.query("SELECT name FROM pim_app.agents WHERE id = $1", [agentId])).rows[0].name).toBe("Bard");
		// The shorthand delay is a time trigger, on at once, beside the hourly draft.
		expect((await d.stack.admin.query("SELECT lifecycle FROM pim_app.triggers")).rows).toEqual(expect.arrayContaining([{ lifecycle: "draft" }, { lifecycle: "enabled" }]));
		const stretching = (await d.stack.admin.query("SELECT id, spec FROM pim_app.triggers WHERE title = 'Stretching'")).rows[0];
		expect(stretching.spec.source).toMatchObject({ kind: "time", schedule: "once" });
		expect(stretching.spec.source.at).toBeGreaterThan(Date.now() + 3_500_000);
		expect(stretching.spec.destination).toMatchObject({ type: "existing_chat" });
		const results2 = (await results("trigger")).map((r) => JSON.parse(r));
		expect(results2.find((r) => r.trigger?.label === "Stretching")).toMatchObject({ trigger: { label: "Stretching", instruction: "Stretch", lifecycle: "enabled" } });
		// A listing holds both triggers, the shorthand one among them.
		const listed2 = results2.find((r) => r.triggers);
		expect(listed2.triggers).toHaveLength(2);
		expect(listed2.triggers).toEqual(expect.arrayContaining([expect.objectContaining({ label: "Hourly", lifecycle: "draft" }), expect.objectContaining({ label: "Stretching", lifecycle: "enabled" })]));
		expect(listed2.nextCursor).toBeNull();
		// A time trigger that is on is listed with its next firing, and deleted by its id like any other.
		await say("a daily one", toolUse(fauxToolCall("trigger", { ...trigger, label: "Daily", source: { kind: "time", schedule: "cron", expression: "30 7 * * *", timeZone: "Europe/Lisbon" }, enabled: true })));
		const daily = (await d.stack.admin.query("SELECT id FROM pim_app.triggers WHERE title = 'Daily' AND lifecycle = 'enabled'")).rows[0].id as string;
		await say("what is scheduled", toolUse(fauxToolCall("trigger", { action: "list", sourceKind: "time", lifecycle: "enabled" })));
		const listed = JSON.parse((await results("trigger")).at(-1)!);
		expect(listed.triggers).toEqual(expect.arrayContaining([expect.objectContaining({ id: daily, label: "Daily", instruction: "check in", agentId, schedule: expect.objectContaining({ nextFiringAt: expect.any(Number) }) }), expect.objectContaining({ label: "Stretching" })]));
		expect(listed).not.toHaveProperty("scheduled");
		const task = stretching.id as string;
		await say("look at it", toolUse(fauxToolCall("trigger", { action: "get", id: task })));
		await say("pause it", toolUse(fauxToolCall("trigger", { action: "pause", id: task })));
		const [got, paused] = (await results("trigger")).slice(-2).map((r) => JSON.parse(r));
		expect(got).toMatchObject({ trigger: { id: task, label: "Stretching" } });
		expect(paused).toMatchObject({ trigger: { id: task, lifecycle: "paused" } });
		for (const id of [daily, task, task]) await say("drop it", toolUse(fauxToolCall("trigger", { action: "delete", id })));
		const [gone, goneTask, again] = (await results("trigger")).slice(-3).map((r) => JSON.parse(r));
		expect([gone, goneTask]).toEqual([{ deleted: true, id: daily }, { deleted: true, id: task }]);
		expect(again).toMatchObject({ error: { code: "not_found" } });
		expect((await d.stack.admin.query("SELECT lifecycle FROM pim_app.triggers WHERE id = $1", [daily])).rows).toEqual([{ lifecycle: "deleted" }]);
		expect((await d.stack.admin.query("SELECT lifecycle FROM pim_app.triggers WHERE id = $1", [task])).rows).toEqual([{ lifecycle: "deleted" }]);
	}, 120_000);

	/** A turn in a chat of its own that ends with a reply. */
	const say2 = async (chat: string, words: string) => {
		faux.setResponses([fauxAssistantMessage(`reply to ${words}`)] as never);
		expect((await message(chat, words)).status).toBe(202);
		await waitFor(`the reply to ${words}`, async () => ((await repliesOf(chat)).length > 0 ? true : undefined), 90_000);
	};
	/** A chat's transcript as the model read it, and what its tools answered. */
	const transcriptOf = async (chat: string) => {
		// A chat made after the cutover has its real conversation id in the runtime's directory; the application's is provisional.
		const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_runtime.conversation_partitions WHERE public_chat_id = $1", [chat])).rows[0];
		return c ? JSON.stringify(await readTranscript(d.stack.runtime, ownerId, c.partition_id, Number(c.conversation_id))) : "[]";
	};
	/** The replies the agent has given in a chat, oldest first. */
	const repliesOf = async (chat: string) => repliesIn(await transcriptOf(chat));
	/** Waits until a chat has `count` replies, so that what it was scripted is all used before the next test scripts the model again. */
	const sentIn = (chat: string, count: number) => waitFor(`${count} replies in the chat`, async () => ((await repliesOf(chat)).length >= count ? true : undefined), 90_000);
	const resultsIn = async (chat: string, tool: string) => toolResultsFrom(await transcriptOf(chat), tool);
	const calledNested = (msg: { role?: string; toolName?: string; details?: { calls?: { name?: string }[] }; content?: { text?: string }[] } | undefined, name: string) =>
		msg?.role === "toolResult" &&
		(msg.toolName === name ||
			(msg.toolName === "codemode" &&
				((msg.details?.calls ?? []).some((c) => c.name === name) || (msg.content ?? []).some((p) => (p.text ?? "").includes(`tools.${name} does not exist`)))));
	const said = async (id: string) => JSON.stringify((await d.stack.admin.query("SELECT message FROM pim_projection.chat_transcript_projection WHERE chat_id = $1 AND NOT partial ORDER BY position", [id])).rows);
	const newAgent = async (name: string, description: string, extra: Record<string, unknown> = {}) => (await web.call("POST", "/api/agents", { name, description, instructions: `You are ${name}.`, apps: [], contacts: [], ...extra })).json.id as string;
	const message = (chat: string, text: string) => web.call("POST", `/api/sessions/${chat}/messages`, { commandId: `m-${chat}-${++n}`, text });
	const updatesIn = async (chat: string) => (await d.stack.admin.query("SELECT payload->>'text' AS text FROM pim_app.accepted_commands WHERE public_chat_id = $1 AND payload->>'text' LIKE '[Task update]%' ORDER BY accepted_at", [chat])).rows.map((r) => r.text as string);
	/** What each agent does, told by who it is and what it was just given: the requester hands tasks out, a task agent answers, and the requester relays what comes back. */
	const offered: { worker?: string[]; requester?: string[] } = {};
	const team = (calls: ReturnType<typeof fauxToolCall>[], options: { wait?: boolean } = {}) => (ctx: { messages: { role: string; toolName?: string; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] }[] }) => {
		const asked = JSON.stringify(ctx.messages);
		const last = ctx.messages.at(-1);
		const given = /\[From Pim\]\\n(Find A|Write B|Find C|Find D)/.exec(asked)?.[1];
		// The tools a request offers are what its system messages add and remove, in order.
		const tools = new Set<string>();
		for (const m of ctx.messages) if (m.role === "system") for (const t of m.toolsAdded ?? []) tools.add(t.name);
		for (const m of ctx.messages) if (m.role === "system") for (const t of m.toolsRemoved ?? []) tools.delete(t.name);
		if (given) offered.worker = [...tools];
		else offered.requester ??= [...tools];
		if (given) return fauxAssistantMessage({ "Find A": "A found", "Write B": "B written", "Find C": "C found", "Find D": "" }[given]!);
		if (calledNested(last as never, "delegate")) return fauxAssistantMessage(options.wait ? "Waited" : "On it");
		if (JSON.stringify(last).includes("[Task update]")) return fauxAssistantMessage("Relayed both");
		return toolUse(...calls);
	};

	it("hands several tasks out at once, tells the requester their answers in one update, and tells the agent who its peers are", async () => {
		await web.call("GET", "/api/agents");
		const researcher = await newAgent("Researcher", "Finds things out", { role: "Researcher" });
		await newAgent("Writer", "Writes text");
		faux.setResponses(Array(12).fill(team([fauxToolCall("delegate", { tasks: [{ to: "Researcher", task: "Find A" }, { to: "Writer", task: "Write B" }] })])) as never);
		const chat = (await web.call("POST", "/api/sessions", { title: "Asker" })).json.id as string;
		expect((await message(chat, "please hand it off")).status).toBe(202);
		await waitFor("the requester to hear back", async () => ((await said(chat)).includes("Relayed both") ? true : undefined), 90_000);
		// The agent is told who the person's agents are and what each is for, though it has no contacts configured, and that they are its peers it may hand work to, or a temporary agent.
		const prompt = await transcriptOf(chat);
		expect(prompt).toContain(`- Researcher: Finds things out [id: ${researcher}]`);
		expect(prompt).toContain("They are your peers");
		expect(prompt).toContain("Hand tasks to others with `delegate`");
		expect(prompt).toContain("start a temporary agent");
		expect(prompt).not.toContain("majordomo");
		// Two tasks, each in a chat of its own, answered with what its agent sent; the requester heard of both in one update.
		const tasks = (await d.stack.admin.query("SELECT t.status, t.result, t.batch, c.kind, a.name FROM pim_app.tasks t JOIN pim_app.conversations c ON c.public_chat_id = t.task_chat JOIN pim_app.agents a ON a.id = c.agent_id WHERE t.started_by = $1 ORDER BY t.position", [chat])).rows;
		expect(tasks).toMatchObject([{ status: "completed", result: "A found", kind: "task", name: "Researcher" }, { status: "completed", result: "B written", kind: "task", name: "Writer" }]);
		expect(tasks[0].batch).toBe(tasks[1].batch);
		const updates = await updatesIn(chat);
		expect(updates).toHaveLength(1);
		expect(updates[0]).toContain("A found");
		expect(updates[0]).toContain("B written");
		// A task agent is told who handed it its task, and its first message is from them.
		const taskChat = (await d.stack.admin.query("SELECT task_chat FROM pim_app.tasks WHERE started_by = $1 ORDER BY position", [chat])).rows[0].task_chat as string;
		expect(await said(taskChat)).toContain("[From Pim]\\nFind A");
		// Both requester and worker see only `codemode` as the model-facing gateway; hidden tools are enforced in chatToolLimits and inside codemode.
		expect(offered.requester).toEqual(["codemode"]);
		expect(offered.worker).toEqual(["codemode"]);
		// The tools it never has are left out of what a script can call.
		expect((await chatToolLimits(app, ownerId, taskChat)).hidden).toEqual(expect.arrayContaining([...WORKER_HIDDEN]));
	}, 180_000);

	it("starts a temporary agent for a task, with no memory and a short list of tools, follows up on it while its chat lasts, and deletes its chat when the task chats are marked done", async () => {
		const worker: { tools: Set<string>; tasks: string[] } = { tools: new Set(), tasks: [] };
		let first = "";
		const toolNames = (ctx: { messages: { role: string; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] }[] }) => {
			const tools = new Set<string>();
			for (const m of ctx.messages) if (m.role === "system") for (const t of m.toolsAdded ?? []) tools.add(t.name);
			for (const m of ctx.messages) if (m.role === "system") for (const t of m.toolsRemoved ?? []) tools.delete(t.name);
			return tools;
		};
		const script = (ctx: { messages: { role: string; toolName?: string; content?: unknown; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] }[] }) => {
			const asked = JSON.stringify(ctx.messages);
			const last = ctx.messages.at(-1)!;
			const lastText = JSON.stringify(last);
			if (asked.includes("You are Scout, a temporary agent")) {
				worker.tools = toolNames(ctx);
				const job = /Scout job (\d)/.exec(lastText)?.[1];
				if (job === "2" && last.role === "user") return toolUse(fauxToolCall("note", { title: "Scout's note", body: "should not be kept" }));
				if (job) worker.tasks.push(job);
				return fauxAssistantMessage(job === "2" || calledNested(last as never, "note") ? "Scouted again" : "Scouted");
			}
			if (calledNested(last as never, "delegate")) return fauxAssistantMessage("On it");
			if (calledNested(last as never, "mark_task_chats_done")) return fauxAssistantMessage("Cleaned");
			if (lastText.includes("[Task update]")) return fauxAssistantMessage("Relayed");
			if (lastText.includes("follow up")) return toolUse(fauxToolCall("delegate", { tasks: [{ to: "scout", temporary: true, task: "Scout job 2", continues: first }] }));
			if (lastText.includes("clean up")) return toolUse(fauxToolCall("mark_task_chats_done", {}));
			return toolUse(fauxToolCall("delegate", { tasks: [{ to: "Scout", temporary: true, task: "Scout job 1", instructions: "Be quick.", connectors: [] }] }));
		};
		faux.setResponses(Array(40).fill(script) as never);
		const chat = (await web.call("POST", "/api/sessions", { title: "Spawner" })).json.id as string;
		await message(chat, "go");
		await waitFor("the requester to hear back", async () => ((await said(chat)).includes("Relayed") ? true : undefined), 90_000);
		const row = async () => (await d.stack.admin.query("SELECT t.task_id, t.status, t.agent_id, t.task_chat, c.agent_id AS chat_agent, c.ephemeral_agent, c.deleted_at FROM pim_app.tasks t JOIN pim_app.conversations c ON c.public_chat_id = t.task_chat WHERE t.started_by = $1 ORDER BY t.created_at", [chat])).rows;
		const [task] = await row();
		first = task.task_id as string;
		// The temporary agent is the task chat's own: no agent row, no agent id, and not among the person's agents.
		expect(task).toMatchObject({ status: "completed", agent_id: null, chat_agent: null, deleted_at: null, ephemeral_agent: { name: "Scout", instructions: "Be quick.", apps: [] } });
		expect((await web.call("GET", "/api/agents")).json.agents.map((a: { name: string }) => a.name)).not.toContain("Scout");
		// Its prompt says who it is and holds no memory, other agents or delegation; its tools are for doing work.
		const prompt = await transcriptOf(task.task_chat as string);
		expect(prompt).toContain("You are Scout, a temporary agent");
		expect(prompt).toContain("Be quick.");
		for (const section of ['"memory":', '"your_agents":', '"delegates":']) expect(prompt).not.toContain(section);
		expect([...worker.tools]).toEqual(["codemode"]);
		const hiddenForScout = (await chatToolLimits(app, ownerId, task.task_chat as string)).hidden;
		for (const hidden of ["note", "recall", "zoom", "forget", "move_memory", "create_memory_scope", "share_memory_scope", "delegate", "create_agent", "update_agent", "trigger", "mark_task_chats_done", "manage_connectors", "add_custom_connector"]) expect(hiddenForScout).toContain(hidden);
		expect(await updatesIn(chat)).toEqual([expect.stringContaining("Scout answered")]);
		expect(await said(task.task_chat as string)).toContain("Scouted");
		// A follow-up carries on in the same chat, where its earlier work is; what it tries to keep in memory is kept nowhere.
		await message(chat, "follow up");
		await waitFor("the follow-up to be answered", async () => ((await updatesIn(chat)).length === 2 ? true : undefined), 90_000);
		expect((await row()).map((r) => [r.task_chat, r.status])).toEqual([[task.task_chat, "completed"], [task.task_chat, "completed"]]);
		expect((await d.stack.admin.query("SELECT 1 FROM pim_app.memories WHERE title = 'Scout''s note'")).rowCount).toBe(0);
		expect((await resultsIn(task.task_chat as string, "note")).join("")).not.toMatch(/Saved as/);
		// It is never napped, and once the requester marks its task chats done, its chat is deleted and cannot be continued.
		await message(chat, "clean up");
		await waitFor("the chats to be marked done", async () => (((await resultsIn(chat, "mark_task_chats_done")).length > 0) ? true : undefined), 90_000);
		expect((await resultsIn(chat, "mark_task_chats_done"))[0]).toMatch(/^Marked \d+ task chats done\.$/);
		expect((await d.stack.admin.query("SELECT deleted_at FROM pim_app.conversations WHERE public_chat_id = $1", [task.task_chat])).rows[0].deleted_at).not.toBeNull();
		expect((await d.stack.admin.query("SELECT public_chat_id FROM pim_app.nap_candidates(0, 1000)")).rows.map((r) => r.public_chat_id)).not.toContain(task.task_chat);
	}, 240_000);

	it("hands tasks to itself in fresh chats of the same agent: parallel siblings, shared memory written and read back, none of the asking conversation, and no delegating from a self task chat", async () => {
		const solace = await newAgent("Solace", "Thinks in parallel", { instructions: "Solace instructions here." });
		const agentsBefore = (await web.call("GET", "/api/agents")).json.agents.length as number;
		const sawSecret: { value?: boolean } = {};
		const script = (ctx: { messages: { role: string; toolName?: string; details?: { calls?: { name?: string }[] }; content?: { text?: string }[] }[] }) => {
			const asked = JSON.stringify(ctx.messages);
			const last = ctx.messages.at(-1);
			const lastText = JSON.stringify(last);
			// The newest user message that is not a context update (one can follow it, saying a prompt section such as memory changed), whether nothing has answered it yet, and the newest tool result after it.
			const lastUserAt = ctx.messages.map((m, i) => (m.role === "user" && !JSON.stringify(m).includes("[Context update]") ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
			const lastUserText = lastUserAt >= 0 ? JSON.stringify(ctx.messages[lastUserAt]) : "";
			const freshTurn = lastUserAt >= 0 && !ctx.messages.slice(lastUserAt + 1).some((m) => m.role === "toolResult");
			const lastToolAt = ctx.messages.map((m, i) => (m.role === "toolResult" ? i : -1)).filter((i) => i > lastUserAt).pop() ?? -1;
			const lastTool = lastToolAt >= 0 ? ctx.messages[lastToolAt] : undefined;
			const lastToolText = lastTool ? JSON.stringify(lastTool) : "";
			if (asked.includes("You started this chat yourself")) {
				sawSecret.value = asked.includes("PARENTSECRET");
				if (freshTurn && lastUserText.includes("MEMWRITE")) return toolUse(fauxToolCall("note", { title: "SelfMarker", body: "shared-tea-body" }));
				if (calledNested(lastTool as never, "note")) return fauxAssistantMessage("memwritten");
				if (freshTurn && lastUserText.includes("MEMREAD")) return toolUse(fauxToolCall("recall", { pattern: "SelfMarker" }));
				if (calledNested(lastTool as never, "recall")) return fauxAssistantMessage(lastToolText.includes("SelfMarker") ? "memread found" : "memread missing");
				if (freshTurn && lastUserText.includes("PROBEDELEGATE")) return toolUse(fauxToolCall("delegate", { tasks: [{ to: "self", task: "nested self" }] }));
				if (calledNested(lastTool as never, "delegate")) return fauxAssistantMessage("probe answered");
				if (freshTurn && lastUserText.includes("PARA")) return fauxAssistantMessage("para done");
				if (freshTurn && lastUserText.includes("PARB")) return fauxAssistantMessage("parb done");
				return fauxAssistantMessage("self child other");
			}
			if (calledNested(lastTool as never, "delegate")) return fauxAssistantMessage("On it");
			if (freshTurn && lastUserText.includes("[Task update]") && lastUserText.includes("memwritten")) return toolUse(fauxToolCall("delegate", { tasks: [{ to: "self", task: "MEMREAD" }] }));
			if (freshTurn && lastUserText.includes("[Task update]")) return fauxAssistantMessage(lastUserText.includes("memread") ? "RelayedMem" : "RelayedSelf");
			if (freshTurn && lastUserText.includes("parallel")) return toolUse(fauxToolCall("delegate", { tasks: [{ to: "self", task: "PARA" }, { to: "Self", task: "PARB" }] }));
			if (freshTurn && lastUserText.includes("memory")) return toolUse(fauxToolCall("delegate", { tasks: [{ to: "SELF", task: "MEMWRITE" }] }));
			if (freshTurn && lastUserText.includes("probe")) return toolUse(fauxToolCall("delegate", { tasks: [{ to: "self", task: "PROBEDELEGATE" }] }));
			return fauxAssistantMessage("unexpected");
		};
		faux.setResponses(Array(60).fill(script) as never);
		const chat = (await web.call("POST", "/api/sessions", { title: "Selfish", agentId: solace })).json.id as string;
		expect((await message(chat, "go parallel PARENTSECRET")).status).toBe(202);
		await waitFor("the parallel self tasks to be relayed", async () => ((await said(chat)).includes("RelayedSelf") ? true : undefined), 90_000);
		const updates1 = await updatesIn(chat);
		expect(updates1).toHaveLength(1);
		expect(updates1[0]).toContain("para done");
		expect(updates1[0]).toContain("parb done");
		expect((await message(chat, "memory please")).status).toBe(202);
		await waitFor("the memory written by one self task to be read back by another", async () => ((await said(chat)).includes("RelayedMem") ? true : undefined), 90_000);
		expect((await message(chat, "probe delegation")).status).toBe(202);
		await waitFor("the probe self task to be relayed", async () => ((await updatesIn(chat)).length === 4 ? true : undefined), 90_000);
		const rows = (await d.stack.admin.query("SELECT t.task_id, t.status, t.agent_id, t.task_chat, t.body, c.kind, c.agent_id AS chat_agent, c.ephemeral_agent FROM pim_app.tasks t JOIN pim_app.conversations c ON c.public_chat_id = t.task_chat WHERE t.started_by = $1 ORDER BY t.created_at, t.position", [chat])).rows;
		expect(rows).toHaveLength(5);
		expect(new Set(rows.map((r) => r.task_chat)).size).toBe(5);
		for (const r of rows) expect(r).toMatchObject({ status: "completed", agent_id: solace, chat_agent: solace, kind: "task", ephemeral_agent: null });
		expect((await web.call("GET", "/api/agents")).json.agents).toHaveLength(agentsBefore);
		expect(sawSecret.value).toBe(false);
		const para = rows.find((r) => r.body === "PARA")!;
		const prompt = await transcriptOf(para.task_chat as string);
		expect(prompt).toContain("You started this chat yourself");
		expect(prompt).toContain("Solace instructions here.");
		expect(prompt).not.toContain("PARENTSECRET");
		expect((await d.stack.admin.query("SELECT scope FROM pim_app.memories WHERE title = 'SelfMarker'")).rows).toEqual([{ scope: `agent-${solace}` }]);
		const memread = rows.find((r) => r.body === "MEMREAD")!;
		expect((await resultsIn(memread.task_chat as string, "recall")).join("")).toContain("SelfMarker");
		expect((await resultsIn(memread.task_chat as string, "recall")).join("")).toContain(`agent-${solace}`);
		const probe = rows.find((r) => r.body === "PROBEDELEGATE")!;
		expect((await resultsIn(probe.task_chat as string, "delegate")).join("")).toMatch(/does not exist|isn't available in a chat made for a task/);
		expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.tasks WHERE started_by = $1", [probe.task_chat])).rows[0].n).toBe(0);
		expect((await updatesIn(chat))[3]).toContain("probe answered");
	}, 240_000);

	it("waits on a task to itself that continues an earlier one, and the replayed call returns its answer once instead of refusing its own follow-up", async () => {
		const wren = await newAgent("Wren", "Waits on itself");
		const followUp = { self: "" };
		const script = (ctx: { messages: { role: string; toolName?: string; details?: { calls?: { name?: string }[] }; content?: { text?: string }[] }[] }) => {
			const asked = JSON.stringify(ctx.messages);
			const lastUserAt = ctx.messages.map((m, i) => (m.role === "user" && !JSON.stringify(m).includes("[Context update]") ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
			const lastUserText = lastUserAt >= 0 ? JSON.stringify(ctx.messages[lastUserAt]) : "";
			const freshTurn = lastUserAt >= 0 && !ctx.messages.slice(lastUserAt + 1).some((m) => m.role === "toolResult");
			const lastToolAt = ctx.messages.map((m, i) => (m.role === "toolResult" ? i : -1)).filter((i) => i > lastUserAt).pop() ?? -1;
			const lastTool = lastToolAt >= 0 ? ctx.messages[lastToolAt] : undefined;
			if (asked.includes("You started this chat yourself")) {
				if (freshTurn && lastUserText.includes("WAITJOB2")) return toolUse(fauxToolCall("current_time", {}));
				if (calledNested(lastTool as never, "current_time")) return fauxAssistantMessage("waitjob done");
				if (freshTurn && lastUserText.includes("FIRSTJOB")) return fauxAssistantMessage("first done");
				return fauxAssistantMessage("self child other");
			}
			if (calledNested(lastTool as never, "delegate")) return fauxAssistantMessage(JSON.stringify(lastTool).includes("waitjob done") ? "WaitedDone" : "On it");
			if (freshTurn && lastUserText.includes("[Task update]")) return fauxAssistantMessage("RelayedFirst");
			if (freshTurn && lastUserText.includes("again")) return toolUse(fauxToolCall("delegate", { tasks: [{ to: "self", task: "WAITJOB2", continues: followUp.self }], wait: true }));
			if (freshTurn && lastUserText.includes("first")) return toolUse(fauxToolCall("delegate", { tasks: [{ to: "self", task: "FIRSTJOB" }] }));
			return fauxAssistantMessage("unexpected");
		};
		faux.setResponses(Array(40).fill(script) as never);
		const chat = (await web.call("POST", "/api/sessions", { title: "Waiting self", agentId: wren })).json.id as string;
		expect((await message(chat, "first please")).status).toBe(202);
		await waitFor("the first self task to be relayed", async () => ((await said(chat)).includes("RelayedFirst") ? true : undefined), 90_000);
		followUp.self = (await d.stack.admin.query("SELECT task_id FROM pim_app.tasks WHERE body = 'FIRSTJOB' AND started_by = $1", [chat])).rows[0]!.task_id as string;
		expect((await message(chat, "again please")).status).toBe(202);
		await waitFor("the waited follow-up's answer to come back as the call's result", async () => ((await said(chat)).includes("WaitedDone") ? true : undefined), 90_000);
		const rows = (await d.stack.admin.query("SELECT task_id, task_chat, body, status FROM pim_app.tasks WHERE started_by = $1 ORDER BY created_at, position", [chat])).rows;
		expect(rows).toMatchObject([
			{ body: "FIRSTJOB", status: "completed" },
			{ body: "WAITJOB2", status: "completed" },
		]);
		expect(rows[1].task_chat).toBe(rows[0].task_chat);
		const delegateResults = (await resultsIn(chat, "delegate")).join("\n");
		expect(delegateResults).toContain("waitjob done");
		expect(delegateResults).not.toContain("still working");
		expect(await updatesIn(chat)).toHaveLength(1);
	}, 240_000);

	it("waits for the answers of the tasks it hands out when asked to, and gets them as the call's result instead of an update", async () => {
		// A call id as long as OpenAI's (`call_…|fc_…`) must not make the batch's command id too long to accept.
		const answer = team([fauxToolCall("delegate", { tasks: [{ to: "Researcher", task: "Find C" }], wait: true }, { id: `call_${"a".repeat(60)}|fc_${"b".repeat(400)}` })], { wait: true });
		faux.setResponses(Array(8).fill(answer) as never);
		const chat = (await web.call("POST", "/api/sessions", { title: "Waiter" })).json.id as string;
		expect((await message(chat, "please hand it off")).status).toBe(202);
		await waitFor("the requester to finish waiting", async () => ((await said(chat)).includes("Waited") ? true : undefined), 90_000);
		expect((await resultsIn(chat, "delegate"))[0]).toMatch(/^Task task_\w+: Researcher answered:\nC found$/);
		expect(await updatesIn(chat)).toEqual([]);
	}, 180_000);

	it("tells the agent that asked when a task's agent ended with no text", async () => {
		const answer = team([fauxToolCall("delegate", { tasks: [{ to: "Researcher", task: "Find D" }], wait: true })], { wait: true });
		faux.setResponses(Array(8).fill(answer) as never);
		const chat = (await web.call("POST", "/api/sessions", { title: "Silent task" })).json.id as string;
		expect((await message(chat, "please hand it off quietly")).status).toBe(202);
		await waitFor("the requester to finish waiting", async () => ((await said(chat)).includes("Waited") ? true : undefined), 90_000);
		// The task's agent ended with no text, so the agent that asked is told it gave no answer.
		expect((await resultsIn(chat, "delegate"))[0]).toMatch(/^Task task_\w+: Researcher answered:\n\(It gave no answer\.\)$/);
	}, 180_000);

	it("fails a task whose agent's run ends without an answer, and tells the agent that asked, instead of holding the run for a person", async () => {
		const answer = (ctx: { messages: { role: string; toolName?: string }[] }) => {
			const asked = JSON.stringify(ctx.messages);
			const last = ctx.messages.at(-1);
			if (asked.includes("[From Pim]")) return fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 invalid request body" });
			if (calledNested(last as never, "delegate")) return fauxAssistantMessage("On it");
			if (JSON.stringify(last).includes("[Task update]")) return fauxAssistantMessage("It failed");
			return toolUse(fauxToolCall("delegate", { tasks: [{ to: "Researcher", task: "Find D" }] }));
		};
		faux.setResponses(Array(8).fill(answer) as never);
		const chat = (await web.call("POST", "/api/sessions", { title: "Failing" })).json.id as string;
		expect((await message(chat, "please hand it off")).status).toBe(202);
		await waitFor("the requester to hear of the failure", async () => ((await said(chat)).includes("It failed") ? true : undefined), 90_000);
		expect((await d.stack.admin.query("SELECT status, result FROM pim_app.tasks WHERE started_by = $1", [chat])).rows).toEqual([{ status: "failed", result: expect.stringMatching(/^It didn't finish: /) }]);
		expect(await updatesIn(chat)).toEqual([expect.stringContaining("didn't finish task")]);
	}, 180_000);

	it("refuses a task for no one it may hand tasks to, and lets any agent hand one to another that is not on its chain", async () => {
		const worker = (await d.stack.admin.query("SELECT id FROM pim_app.agents WHERE name = 'Researcher'")).rows[0].id as string;
		faux.setResponses([toolUse(fauxToolCall("delegate", { tasks: [{ to: "Nobody", task: "x" }] })), fauxAssistantMessage("ok")] as never);
		const chat = (await web.call("POST", "/api/sessions", { title: "Nobody" })).json.id as string;
		expect((await message(chat, "go")).status).toBe(202);
		await waitFor("the refusal", async () => ((await said(chat)).includes('"ok"') ? true : undefined), 90_000);
		expect((await resultsIn(chat, "delegate"))[0]).toMatch(/^No one called Nobody to hand tasks to\. You can hand them to: .*Researcher.*Writer.*, to yourself with to: "self", or start a temporary agent with temporary: true\.$/);
		// An agent with no contacts hands a task to another all the same, and never to one already on its chain of tasks, itself included.
		const handed = (ctx: { messages: { role: string; toolName?: string }[] }) => {
			const asked = JSON.stringify(ctx.messages);
			const last = ctx.messages.at(-1);
			if (asked.includes("[From Researcher]")) return fauxAssistantMessage("Written");
			if (calledNested(last as never, "delegate")) return fauxAssistantMessage("On it");
			if (JSON.stringify(last).includes("[Task update]")) return fauxAssistantMessage("Relayed");
			return toolUse(fauxToolCall("delegate", { tasks: [{ to: "Researcher", task: "x" }] }), fauxToolCall("delegate", { tasks: [{ to: "Writer", task: "x" }] }));
		};
		faux.setResponses(Array(8).fill(handed) as never);
		const workerChat = (await web.call("POST", "/api/sessions", { title: "Worker", agentId: worker })).json.id as string;
		expect((await message(workerChat, "go")).status).toBe(202);
		await waitFor("the worker to hear back", async () => ((await said(workerChat)).includes("Relayed") ? true : undefined), 90_000);
		expect((await resultsIn(workerChat, "delegate")).some((r) => /^No one called Researcher to hand tasks to\. You can hand them to: .*Writer/.test(r))).toBe(true);
		expect((await resultsIn(workerChat, "delegate")).some((r) => /^Task task_\w+: Writer is on it\./.test(r))).toBe(true);
		const tasks = (await d.stack.admin.query("SELECT t.status, t.result, a.name FROM pim_app.tasks t JOIN pim_app.conversations c ON c.public_chat_id = t.task_chat JOIN pim_app.agents a ON a.id = c.agent_id WHERE t.started_by = $1", [workerChat])).rows;
		expect(tasks).toEqual([{ status: "completed", result: "Written", name: "Writer" }]);
	}, 180_000);

	it("keeps a task's chain from going round in a circle or on for ever", async () => {
		const [a, b, c, e] = [await newAgent("Ann", "A"), await newAgent("Bo", "B"), await newAgent("Cy", "C"), await newAgent("Di", "D")];
		const chatFor = async (agent: string, startedBy?: string) => {
			const id = (await web.call("POST", "/api/sessions", { title: "chain", agentId: agent })).json.id as string;
			if (startedBy) await d.stack.admin.query("INSERT INTO pim_app.tasks (task_id, owner_id, started_by, task_chat, origin_principal, title) VALUES ($1,$2,$3,$4,'{}','t')", [`t_${id.slice(0, 8)}`, ownerId, startedBy, id]);
			return id;
		};
		const everyone = (await d.stack.admin.query("SELECT name FROM pim_app.agents WHERE deleted_at IS NULL")).rows.map((r) => r.name as string);
		const without = (...gone: string[]) => everyone.filter((name) => !gone.includes(name)).sort();
		const delegates = async (chat: string) => ((await d.stack.admin.query("SELECT pim_app.runner_agents($1, $2, 3) AS r", [ownerId, chat])).rows[0].r.delegates as { name: string }[]).map((x) => x.name).sort();
		// Every agent may hand a task to any other, whatever the contacts it has; never back to one that is on the chain of tasks that led to its chat.
		const first = await chatFor(a);
		expect(await delegates(first)).toEqual(without("Ann"));
		// Bo, working on a task Ann handed it, may hand one to Cy but not back to Ann.
		const second = await chatFor(b, first);
		expect(await delegates(second)).toEqual(without("Ann", "Bo"));
		expect(await delegates(second)).toContain("Cy");
		// Three agents deep, Di is still handed tasks; four deep, no one hands anything out.
		const third = await chatFor(c, second);
		expect(await delegates(third)).toEqual(without("Ann", "Bo", "Cy"));
		const fourth = await chatFor(e, third);
		expect(await delegates(fourth)).toEqual([]);
	}, 120_000);

	it("keeps an agent's role and description, makes one agent for one name, and lets any agent change another", async () => {
		await say("make a coach", toolUse(fauxToolCall("create_agent", { name: "Ada", role: "Coach", description: "Coaches runners", instructions: "Coach.", emoji: "🏃", color: "teal", connectors: ["gmail"] })), toolUse(fauxToolCall("create_agent", { name: "ada", role: "Runner", description: "Another coach" })));
		const [created, again] = (await results("create_agent")).slice(-2).map((r) => JSON.parse(r));
		expect(created).toMatchObject({ created: true, agent: { name: "Ada", description: "Coaches runners", connectors: ["gmail"] } });
		// The same name is the same agent: it is not made twice, whatever its case or role.
		expect(again).toMatchObject({ exists: true, agent: { id: created.agent.id, name: "Ada" } });
		expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.agents WHERE lower(name) = 'ada'")).rows[0].n).toBe(1);
		// The app's own list and form carry them too, and the form's symbol is the agent's emoji.
		const listed = (await web.call("GET", "/api/agents")).json.agents.find((a: { id: string }) => a.id === created.agent.id);
		expect(listed).toMatchObject({ name: "Ada", role: "Coach", description: "Coaches runners", symbol: "🏃" });
		const edited = await web.call("PUT", `/api/agents/${created.agent.id}`, { description: "Coaches runners and walkers", symbol: "🚶" });
		expect(edited.json).toMatchObject({ role: "Coach", description: "Coaches runners and walkers", symbol: "🚶" });
		// An agent changes itself, with no id, and another of the person's agents by its id: every agent is a peer.
		const worker = (await d.stack.admin.query("SELECT id FROM pim_app.agents WHERE name = 'Writer'")).rows[0].id as string;
		const adaChat = (await web.call("POST", "/api/sessions", { title: "Ada", agentId: created.agent.id })).json.id as string;
		faux.setResponses([toolUse(fauxToolCall("update_agent", { description: "Runs with people" }), fauxToolCall("update_agent", { id: worker, instructions: "You are Writer, and you write carefully." })), fauxAssistantMessage("ok")] as never);
		expect((await message(adaChat, "update")).status).toBe(202);
		await waitFor("Ada's edits", async () => ((await resultsIn(adaChat, "update_agent")).length === 2 ? true : undefined), 90_000);
		expect((await resultsIn(adaChat, "update_agent")).sort()).toEqual(["Ada is updated. The change applies from its next step.", "Writer is updated. The change applies from its next step."].sort());
		await sentIn(adaChat, 1);
		expect((await d.stack.admin.query("SELECT instructions FROM pim_app.agents WHERE id = $1", [worker])).rows[0].instructions).toBe("You are Writer, and you write carefully.");
		await say("rename the writer", toolUse(fauxToolCall("update_agent", { id: worker, role: "Author", description: "Writes long text" })));
		expect((await results("update_agent")).at(-1)).toBe("Writer is updated. The change applies from its next step.");
		expect((await d.stack.admin.query("SELECT role, description FROM pim_app.agents WHERE id = $1", [worker])).rows[0]).toEqual({ role: "Author", description: "Writes long text" });
	}, 180_000);

	it("keeps the images a reply shows as Pim's own copies, only those a tool's result in the chat gave, and leaves out any other", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Images" })).json.id as string;
		const cat = "http://93.184.216.34/cat.png";
		const made = "http://93.184.216.34/made-up.png";
		const sheet = "/workspace/Websrc/_raptor6_latest/v6_tex_compare.png";
		const page = toolUse(fauxToolCall("fetch_url", { url: "http://93.184.216.34/page" }));
		faux.setResponses([page, fauxAssistantMessage(`Here:\n\n\`\`\`gallery\n${JSON.stringify([{ image: cat, caption: "A cat" }, { image: made, caption: "Made up" }, { image: sheet, caption: "Compare" }, { image: "/workspace/../secret.png", caption: "Escaped" }])}\n\`\`\`\n\n\`\`\`cards\n${JSON.stringify([{ title: "Cat", image: cat }, { title: "Ghost", image: made }, { title: "Compare", image: sheet }, { title: "Notes", image: "/workspace/notes.md" }])}\n\`\`\`\n\n![inline](${cat}) ![bad](${made}) ![sheet](${sheet})`)] as never);
		expect((await message(chat, "show me a cat")).status).toBe(202);
		await sentIn(chat, 1);
		const [reply] = await repliesOf(chat);
		// What the person's app loads is Pim's own copy of each image, which is the same object for the same image of the same chat; a replayed turn keeps it.
		const copy = `/api/images/${imageCopyId(chat, cat)}`;
		expect(copy).toMatch(/^\/api\/images\/img-[0-9a-f]{32}$/);
		expect(reply).toContain(`\`\`\`gallery\n${JSON.stringify([{ image: copy, caption: "A cat" }, { image: sheet, caption: "Compare" }])}\n\`\`\``);
		expect(reply).toContain(`\`\`\`cards\n${JSON.stringify([{ title: "Cat", image: copy }, { title: "Ghost" }, { title: "Compare", image: sheet }, { title: "Notes" }])}\n\`\`\``);
		expect(reply).toContain(`![inline](${copy}) bad ![sheet](${sheet})`);
		// An image in the person's files stays by its path — no copy is made of it and no tool need have given it — while one that isn't
		// a canonical image path leaves the reply out, as a made-up web address does.
		expect(reply).not.toContain("secret.png");
		expect(reply).not.toContain("notes.md");
		// No third party's address is left in what was stored: the answer is the one the person's app and every client reads.
		expect(reply).not.toContain("93.184.216.34");
		const served = await fetch(base(gate) + copy, { headers: { "x-pim-ingress-secret": d.ingressSecret, cookie: web.cookie } });
		expect(served.status).toBe(200);
		expect(served.headers.get("content-type")).toBe("image/png");
	}, 120_000);

	it("reads back what the person set in a ui block of the agent's latest reply that has one, and keeps a block's state only as its program allows", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Forms" })).json.id as string;
		const form = '```ui\n$a = 5\ns = Slider("a", null, 0, 10, $a)\nroot = Stack([s])\n```';
		faux.setResponses([fauxAssistantMessage(form)] as never);
		expect((await message(chat, "a form")).status).toBe(202);
		await sentIn(chat, 1);
		// A block's id comes from its text, and its state is kept under the id of the message that holds it.
		const block = uiBlockIds(closedUiSources(form))[0]!;
		const held = await waitFor("the message to be projected", async () => (await d.stack.admin.query("SELECT entry_id FROM pim_projection.chat_transcript_projection WHERE chat_id = $1 AND NOT partial AND message->>'role' = 'assistant'", [chat])).rows[0]?.entry_id as string | undefined, 60_000);
		// A block the message does not hold has no state; one it does keeps what its program lets it, not more.
		expect((await web.call("PUT", `/api/messages/${held}/ui-state/nope`, { version: 0, state: { values: { a: 1 } } })).status).toBe(404);
		expect((await web.call("PUT", `/api/messages/${held}/ui-state/${block}`, { version: 0, state: { values: { a: "x".repeat(40_000) } } })).status).toBe(400);
		expect((await web.call("PUT", `/api/messages/${held}/ui-state/${block}`, { version: 0, state: { values: { a: 7 } } })).json).toMatchObject({ version: 1, state: { values: { a: 7 } } });
		// The agent reads it back without waiting for a submit, wherever its reply with the block is: a later reply with none does not hide it, and a block can be asked for by its id.
		faux.setResponses([toolUse(fauxToolCall("ui_state", {})), toolUse(fauxToolCall("ui_state", { block })), toolUse(fauxToolCall("ui_state", { block: "nope" })), fauxAssistantMessage("thanks")] as never);
		expect((await message(chat, "I set it")).status).toBe(202);
		await sentIn(chat, 2);
		const read = (await resultsIn(chat, "ui_state")).map((r) => (r.startsWith("{") ? JSON.parse(r) : r));
		expect(read[0]).toMatchObject({ message: held, blocks: [{ block, values: { a: 7 }, submitted: false }] });
		expect(read[1]).toEqual(read[0]);
		expect(read[2]).toBe("No ui block nope in this chat.");
	}, 120_000);

	it("schedules as v1 did: a label, a delay in seconds, never a time in the past, another agent's work for any agent", async () => {
		const writer = (await d.stack.admin.query("SELECT id FROM pim_app.agents WHERE name = 'Writer'")).rows[0].id as string;
		await say(
			"schedule things",
			toolUse(
				fauxToolCall("trigger", { action: "create", instruction: "Too early", source: { kind: "time", at: "2020-01-01T00:00:00Z" } }),
				fauxToolCall("trigger", { action: "create", instruction: "Both", source: { kind: "time", delay_seconds: 5, cron: "0 * * * *" } }),
				fauxToolCall("trigger", { action: "create", instruction: "Weekly report", label: "Report", source: { kind: "time", cron: "0 9 * * 1" }, agentId: writer }),
				fauxToolCall("trigger", { action: "create", instruction: "Nope", source: { kind: "time", cron: "0 9 * * 1" }, agentId: "a_missing" }),
			),
		);
		const made = (await results("trigger")).slice(-4);
		const [past, both, report, missing] = ["is in the past", "Give exactly one", '"label": "Report"', "No agent has the id"].map((needle) => made.find((r) => r.includes(needle)));
		expect(past).toBe("2020-01-01T00:00:00Z is in the past.");
		expect(both).toBe("Give exactly one of delay_seconds, at, or cron.");
		// The cron shorthand is an enabled time trigger for the other agent, starting new chats.
		expect(JSON.parse(report!)).toMatchObject({ trigger: { label: "Report", lifecycle: "enabled", agentId: writer, source: { kind: "time", schedule: "cron", expression: "0 9 * * 1", timeZone: "UTC" }, destination: { type: "new_chat" } } });
		expect(missing).toContain("No agent has the id a_missing");
		const row = (await d.stack.admin.query("SELECT title, spec->'destination' AS destination, agent_id FROM pim_app.triggers WHERE id = $1", [JSON.parse(report!).trigger.id])).rows[0];
		expect(row).toEqual({ title: "Report", destination: { type: "new_chat" }, agent_id: writer });
		// What fires reads as the trigger, by its label and id.
		const id = JSON.parse(report!).trigger.id as string;
		const next = JSON.parse(report!).trigger.schedule.nextFiringAt as number;
		const due = new Date(next + 60_000);
		faux.setResponses([fauxAssistantMessage("On it")] as never);
		await app.triggers.tickTime(ownerId, due);
		const fired = (await d.stack.admin.query("SELECT payload->>'text' AS text, public_chat_id FROM pim_app.accepted_commands WHERE command_id LIKE $1", [`trigger:${id}:%`])).rows[0];
		// Its run is the agent's own, in a chat of its own; let it end before the next test scripts the model.
		await sentIn(fired.public_chat_id, 1);
		expect(fired.text).toBe(`[Trigger "Report" ${id}] Weekly report\n\n(Due at ${new Date(next).toISOString()} (UTC).)`);
	}, 180_000);

	it("lets any agent read another of the person's chats by its id", async () => {
		const earlier = (await web.call("POST", "/api/sessions", { title: "Earlier" })).json.id as string;
		const later = (await web.call("POST", "/api/sessions", { title: "Later" })).json.id as string;
		await say2(earlier, "first words");
		faux.setResponses([toolUse(fauxToolCall("read_chat", { id: earlier })), toolUse(fauxToolCall("read_chat", { id: "not-a-chat" })), fauxAssistantMessage("read it")] as never);
		expect((await message(later, "what came before?")).status).toBe(202);
		await sentIn(later, 1);
		const [found, missing] = await resultsIn(later, "read_chat");
		expect(found).toMatch(/^Chat "Earlier":\n\n/);
		expect(found).toContain("Person: first words");
		expect(missing).toBe("The person has no chat with id not-a-chat.");
	}, 180_000);
	/** A turn in `chat` for the calls given; the first call that asks a person first is answered as `approve` says, after `during` has seen what was filed. */
	const turnWith = async (chat: string, calls: ReturnType<typeof fauxToolCall>[], ask?: { action: string; approve: boolean; during?: (filed: { id: string; args: Record<string, any> }) => Promise<void> }) => {
		const before = (await repliesOf(chat)).length;
		faux.setResponses([toolUse(...calls), fauxAssistantMessage(`settled ${++n}`)] as never);
		expect((await message(chat, `go ${n}`)).status).toBe(202);
		if (ask) {
			const filed = await waitFor(`the ${ask.action} approval`, async () => (await d.stack.admin.query("SELECT id, args FROM pim_app.approvals WHERE tool = $1 AND state = 'waiting' AND public_chat_id = $2", [ask.action, chat])).rows[0], 60_000);
			await ask.during?.(filed);
			expect((await web.call("POST", `/api/approvals/${filed.id}/decision`, { approve: ask.approve })).status).toBe(200);
		}
		await waitFor("the turn to end", async () => ((await repliesOf(chat)).length > before ? true : undefined), 90_000);
	};

	it("keeps an agent to the memory scopes it reads, one line of at most 280 bytes to a memory title, and says when recall shows only the newest", async () => {
		const other = await newAgent("Keeper", "Keeps secrets");
		const mine = await newAgent("Rememberer", "Remembers");
		const chat = (await web.call("POST", "/api/sessions", { title: "Memory", agentId: mine })).json.id as string;
		const secret = await app.memories.remember({ kind: "agent", ownerId: ownerId as never, agentId: "pim" }, `agent-${other}`, "Keeper's secret", "hidden");
		// The calls of one turn run side by side, so each answer is found by what it says, and what depends on another call waits for the next turn.
		await turnWith(chat, [
			fauxToolCall("note", { title: "x".repeat(281), body: "too long a title" }),
			fauxToolCall("note", { title: "two\nlines", body: "b" }),
			fauxToolCall("note", { title: "Fine", body: "b", scope: `agent-${other}` }),
			fauxToolCall("note", { title: "Oolong one", body: "t" }),
			fauxToolCall("note", { title: "Oolong two", body: "t" }),
			fauxToolCall("note", { title: "Oolong three", body: "t" }),
		]);
		const noted = await resultsIn(chat, "note");
		expect(noted).toContain("Too long: the title is 281 bytes, the limit is 280. Compress it, and put the rest in the text.");
		expect(noted).toContain("A memory's title is one line: merge it, or note each part separately.");
		expect(noted.filter((r) => r.startsWith("You can't keep memories in agent-"))).toHaveLength(1);
		expect(noted.filter((r) => /^Saved as m_\w+ in agent-/.test(r))).toHaveLength(3);
		await turnWith(chat, [
			fauxToolCall("recall", { pattern: "Oolong", limit: 2 }),
			fauxToolCall("recall", { pattern: "(" }),
			fauxToolCall("recall", { pattern: ".", scope: `agent-${other}` }),
			fauxToolCall("recall", { pattern: "Oolong" }),
			fauxToolCall("forget", { id: secret }),
			fauxToolCall("zoom", { id: secret }),
			fauxToolCall("move_memory", { id: secret, scope: "everyone" }),
		]);
		const recalls = await resultsIn(chat, "recall");
		expect(recalls.find((r) => r.includes("Newest 2 of 3"))).toMatch(/^(\[m_\w+\] \(agent-\w+\) Oolong \w+\n){2}Newest 2 of 3 matches\. Narrow the pattern\.$/);
		expect(recalls.find((r) => r.startsWith("Invalid pattern: "))).toBeDefined();
		expect(recalls).toContain(`You don't read the scope agent-${other}.`);
		expect(recalls.find((r) => r.endsWith("\n3 matches."))).toMatch(/Oolong one[\s\S]*Oolong two|Oolong two[\s\S]*Oolong one/);
		// Another agent's private memory is neither read, forgotten nor moved.
		for (const tool of ["forget", "zoom", "move_memory"]) expect((await resultsIn(chat, tool))[0]).toBe(`There is no memory ${secret}.`);
		expect((await d.stack.admin.query("SELECT scope, deleted_at FROM pim_app.memories WHERE id = $1", [secret])).rows[0]).toEqual({ scope: `agent-${other}`, deleted_at: null });

		// Any agent names a scope, which it then reads, and shares it with another only once the person approves.
		await turnWith(chat, [fauxToolCall("create_memory_scope", { name: "Garden" })]);
		const garden = /as (scope-\w+)\./.exec((await resultsIn(chat, "create_memory_scope"))[0]!)![1]!;
		expect((await app.agents.get({ kind: "agent", ownerId: ownerId as never, agentId: "pim" }, mine)).memoryScopes).toEqual([garden]);
		await turnWith(chatId, [fauxToolCall("create_memory_scope", { name: "Health" })]);
		await turnWith(chatId, [fauxToolCall("create_memory_scope", { name: "health" })]);
		const [made, again] = (await resultsIn(chatId, "create_memory_scope")).slice(-2);
		const key = /as (scope-\w+)\./.exec(made!)![1]!;
		expect(again).toBe(`The scope "Health" is there already, as ${key}.`);
		await turnWith(chatId, [fauxToolCall("share_memory_scope", { scope: key, agent: mine })], { action: "memory:share", approve: false, during: async (filed) => expect(filed.args.summary).toBe('Let "Rememberer" read the memory scope "Health"') });
		expect((await app.agents.get({ kind: "agent", ownerId: ownerId as never, agentId: "pim" }, mine)).memoryScopes).toEqual([garden]);
		await turnWith(chatId, [fauxToolCall("share_memory_scope", { scope: key, agent: mine })], { action: "memory:share", approve: true });
		expect((await app.agents.get({ kind: "agent", ownerId: ownerId as never, agentId: "pim" }, mine)).memoryScopes).toEqual([garden, key]);
		expect((await resultsIn(chatId, "share_memory_scope")).at(-1)).toBe('Rememberer reads "Health" from its next step.');
	}, 300_000);


	it("reads a web page as text with its images, follows redirects only to public addresses, clips long pages, and clips an HTTP answer", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Web" })).json.id as string;
		await turnWith(chat, [
			fauxToolCall("fetch_url", { url: "http://93.184.216.34/go" }),
			fauxToolCall("fetch_url", { url: "http://93.184.216.34/to-private" }),
			fauxToolCall("fetch_url", { url: "http://93.184.216.34/loop" }),
			fauxToolCall("fetch_url", { url: "http://93.184.216.34/long" }),
			fauxToolCall("fetch_url", { url: "http://93.184.216.34/cat.png" }),
			fauxToolCall("http_request", { method: "GET", url: "http://93.184.216.34/big" }),
		]);
		// The calls of a turn run side by side, so each answer is found by what it says.
		const pages = await resultsIn(chat, "fetch_url");
		const page = (re: RegExp) => pages.find((r) => re.test(r));
		// The redirect is followed to the page, whose markup, script, style and drawing are gone; its preview image comes first, then the others.
		expect(page(/article/)).toBe("HTTP 200 http://93.184.216.34/article\n\nHello & welcome\nSome bold text\n\nImages:\n- http://93.184.216.34/preview.png\n- http://93.184.216.34/inline.png");
		expect(page(/public internet/)).toBe("That address is not on the public internet");
		expect(page(/^Too many redirects/)).toBeDefined();
		expect(page(/long/)).toBe(`HTTP 200 http://93.184.216.34/long\n\n${"x".repeat(20_000)}\n[... 5000 more characters]`);
		expect(page(/not readable as text/)).toBe("HTTP 200: image/png content is not readable as text.");
		expect((await resultsIn(chat, "http_request"))[0]).toBe(`200 text/plain\n${"y".repeat(8_000)}\n[... 1000 more characters]`);
	}, 180_000);
	it("makes triggers from a typed draft, lets any agent see and make those of the others, refuses a stale edit, and asks the person before a computer source runs", async () => {
		const [ann, bob] = [await newAgent("Anya", "Works"), await newAgent("Bobby", "Also works")];
		const [annChat, bobChat] = [(await web.call("POST", "/api/sessions", { title: "Ann", agentId: ann })).json.id as string, (await web.call("POST", "/api/sessions", { title: "Bob", agentId: bob })).json.id as string];
		let turns = 0;
		/** Starts a turn that calls `calls` and then answers; what it returns waits for the answer, which a tool that waits for the person delays. */
		const begin = async (chat: string, ...calls: ReturnType<typeof fauxToolCall>[]) => {
			const mine = ++turns;
			faux.setResponses([toolUse(...calls), fauxAssistantMessage(`reply ${mine}`)] as never);
			expect((await message(chat, `turn ${mine}`)).status).toBe(202);
			return () => waitFor(`turn ${mine}`, async () => (replied(await transcriptOf(chat), `reply ${mine}`) ? true : undefined), 90_000);
		};
		const turn = async (chat: string, ...calls: ReturnType<typeof fauxToolCall>[]) => (await begin(chat, ...calls))();
		const last = async (chat: string, tool: string) => (await resultsIn(chat, tool)).at(-1)!;
		const cron = { kind: "time", schedule: "cron", expression: "0 9 * * *", timeZone: "UTC" };
		/** One turn of `trigger` calls, and what each answered. */
		const triggers = async (chat: string, ...calls: Record<string, any>[]) => {
			for (const c of calls) await turn(chat, fauxToolCall("trigger", c));
			return (await resultsIn(chat, "trigger")).slice(-calls.length);
		};

		// What the model gives is a label, an instruction and a source; Pim fills in the rest: the owner, the chat it belongs to, where its work goes.
		const [madeText] = await triggers(annChat, { action: "create", label: "Morning", instruction: "Say good morning", source: cron });
		const made = JSON.parse(madeText!);
		expect(made.trigger).toMatchObject({ lifecycle: "draft", label: "Morning", agentId: ann, origin: { type: "chat", chatId: annChat }, destination: { type: "existing_chat", chatId: annChat }, capability: { status: "available" } });
		const id = made.trigger.id as string;
		// Every agent works with the triggers of the person's agents: another's is seen, listed, and made for it, and changed like its own.
		const [seen, listed, madeFor] = await triggers(bobChat, { action: "get", id }, { action: "list" }, { action: "create", label: "For Ann", instruction: "x", source: cron, agentId: ann });
		expect(JSON.parse(seen!).trigger).toMatchObject({ id, agentId: ann });
		expect(JSON.parse(listed!).triggers.map((t: { id: string }) => t.id)).toContain(id);
		const forAnn = JSON.parse(madeFor!).trigger;
		expect(forAnn).toMatchObject({ agentId: ann, label: "For Ann", destination: { type: "new_chat" } });
		const [deleted] = await triggers(bobChat, { action: "delete", id: forAnn.id });
		expect(JSON.parse(deleted!)).toEqual({ deleted: true, id: forAnn.id });
		expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.triggers WHERE id = $1 AND lifecycle = 'draft'", [id])).rows[0].n).toBe(1);

		// A change needs the revision it is for: a stale or missing one is refused with the current one, and the right one is applied.
		const [stale, missing, updated] = await triggers(annChat, { action: "update", id, expectedRevision: made.trigger.revision - 1, label: "Stale" }, { action: "update", id, label: "No revision" }, { action: "update", id, expectedRevision: made.trigger.revision, label: "Morning!", newChat: true });
		expect(JSON.parse(stale!).error).toMatchObject({ status: 409, code: "revision_conflict" });
		expect(JSON.parse(missing!).error).toMatchObject({ code: "revision_required" });
		expect(JSON.parse(updated!).trigger).toMatchObject({ label: "Morning!", destination: { type: "new_chat" } });
		const [resumed, runs, got] = await triggers(annChat, { action: "resume", id, expectedRevision: JSON.parse(updated!).trigger.revision }, { action: "runs", id }, { action: "get", id });
		expect(JSON.parse(resumed!).trigger.lifecycle).toBe("enabled");
		expect(JSON.parse(runs!)).toEqual({ runs: [], nextCursor: null });
		expect(JSON.parse(got!)).toMatchObject({ trigger: { id, lifecycle: "enabled" }, runs: [] });
		// A dry run changes nothing: it says when a trigger would fire.
		const [dry] = await triggers(annChat, { action: "test", trigger: { label: "Dry", instruction: "x", source: cron }, count: 2 });
		expect(JSON.parse(dry!)).toMatchObject({ dryRun: true, valid: true, sourceKind: "time" });
		expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.triggers WHERE title = 'Dry'")).rows[0].n).toBe(0);

		// A source on the computer runs only as the person's own user: with no computer paired it is a draft that cannot start, and once one is, only their approval grants it.
		const stream = { kind: "stream", command: "tail -f /var/log/syslog" };
		const [sources, streamed] = await triggers(annChat, { action: "sources" }, { action: "create", label: "Log", instruction: "Read the line", source: stream, newChat: true, enabled: true });
		expect(JSON.parse(sources!).sources.find((x: { kind: string }) => x.kind === "stream")).toMatchObject({ status: "draft_only", delivers: false, reason: "computer_not_paired" });
		expect(streamed).toContain("source_not_wired");
		const logId = (await d.stack.admin.query("SELECT id FROM pim_app.triggers WHERE title = 'Log'")).rows[0].id as string;
		expect((await web.call("POST", "/api/computer", {})).status).toBe(201);
		const granted = await begin(annChat, fauxToolCall("trigger", { action: "sources" }), fauxToolCall("trigger_computer_grant", { triggerId: logId }));
		const approval = await waitFor("the grant to wait for the person", async () => (await d.stack.admin.query("SELECT id, args FROM pim_app.approvals WHERE tool = 'trigger:computer_grant' AND state = 'waiting'")).rows[0], 60_000);
		expect(approval.args.summary).toContain("tail -f /var/log/syslog");
		expect(approval.args.explicit).toBe(true);
		expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.trigger_computer_grants WHERE trigger_id = $1", [logId])).rows[0].n).toBe(0);
		expect((await web.call("POST", `/api/approvals/${approval.id}/decision`, { approve: true })).status).toBe(200);
		await granted();
		expect(JSON.parse((await resultsIn(annChat, "trigger")).at(-1)!).sources.find((x: { kind: string }) => x.kind === "stream")).toMatchObject({ status: "available", delivers: true });
		expect(await last(annChat, "trigger_computer_grant")).toContain("Granted");
		const view = (await web.call("GET", `/api/triggers/${logId}`)).json;
		expect(view.grant.state).toBe("current");
		const [grantResumed] = await triggers(annChat, { action: "resume", id: logId, expectedRevision: view.revision });
		expect(JSON.parse(grantResumed!).trigger).toMatchObject({ lifecycle: "enabled", grant: { state: "current" } });

		// A retried create with the same Idempotency-Key gives the trigger the first one made; the same key for another request is refused.
		const body = { agentId: ann, label: "Once", instruction: "x", destination: { type: "new_chat" }, source: cron };
		const first = await web.call("POST", "/api/triggers", body, { "idempotency-key": "k-1" });
		const again = await web.call("POST", "/api/triggers", body, { "idempotency-key": "k-1" });
		expect([first.status, again.status, again.json.id === first.json.id]).toEqual([201, 200, true]);
		expect((await web.call("POST", "/api/triggers", { ...body, label: "Other" }, { "idempotency-key": "k-1" })).status).toBe(409);
		expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.triggers WHERE title = 'Once'")).rows[0].n).toBe(1);
	}, 240_000);

	it("hands a task out at the reasoning effort its caller chose, for permanent and temporary agents, on the first step and on a follow-up, and uses a level its model takes", async () => {
		const analyst = await newAgent("Analyst", "Analyses", { model: { provider: "faux", id: "thinker" } });
		const thinker = { provider: "faux", id: "thinker" };
		const taskOf = async (job: string) => (await d.stack.admin.query("SELECT task_id FROM pim_app.tasks WHERE body = $1", [job])).rows[0]!.task_id as string;
		// What each task's agent thought at on the turn that answered its job: the reasoning option its model call was made with.
		const thought: Record<string, unknown> = {};
		const script = (ctx: { messages: { role: string; toolName?: string }[] }, options?: { reasoning?: unknown }) => {
			const asked = JSON.stringify(ctx.messages);
			const last = ctx.messages.at(-1);
			const job = [...asked.matchAll(/\[From Pim\]\\n(job_\w+)/g)].at(-1)?.[1];
			if (job) return ((thought[job] = options?.reasoning), fauxAssistantMessage(`${job} done`));
			const lastText = JSON.stringify(last);
			if (calledNested(last as never, "delegate")) return fauxAssistantMessage("On it");
			if (lastText.includes("[Task update]")) return fauxAssistantMessage("Relayed");
			if (lastText.includes("again")) {
				return toolUse(fauxToolCall("delegate", { tasks: [{ to: "Analyst", task: "job_analyst2", continues: followUp.analyst }, { to: "Scout", temporary: true, task: "job_scout2", continues: followUp.scout, thinkingLevel: "medium" }] }));
			}
			if (lastText.includes("turbo")) return toolUse(fauxToolCall("delegate", { tasks: [{ to: "Analyst", task: "job_turbo", thinkingLevel: "turbo" }] }));
			return toolUse(fauxToolCall("delegate", { tasks: [
				{ to: "Analyst", task: "job_analyst", thinkingLevel: "high" },
				{ to: "Scout", temporary: true, task: "job_scout", model: thinker, thinkingLevel: "minimal" },
				{ to: "Plain", temporary: true, task: "job_plain", model: thinker },
				{ to: "Dull", temporary: true, task: "job_dull", thinkingLevel: "high" },
				{ to: "Max", temporary: true, task: "job_max", model: thinker, thinkingLevel: "xhigh" },
			] }));
		};
		const followUp = { analyst: "", scout: "" };
		faux.setResponses(Array(40).fill(script) as never);
		const chat = (await web.call("POST", "/api/sessions", { title: "Effort" })).json.id as string;
		await message(chat, "go");
		await waitFor("the requester to hear back", async () => ((await said(chat)).includes("Relayed") ? true : undefined), 90_000);
		// A level the model takes is the one the task's chat thinks at from its first step; none chosen is the default, and so is one the model does not take (a model with no reasoning, or xhigh on one whose catalog maps no such level).
		expect(thought).toEqual({ job_analyst: "high", job_scout: "minimal", job_plain: "low", job_dull: "low", job_max: "low" });
		const chats = (await d.stack.admin.query("SELECT t.body, c.thinking_level, c.agent_id FROM pim_app.tasks t JOIN pim_app.conversations c ON c.public_chat_id = t.task_chat WHERE t.started_by = $1", [chat])).rows;
		expect(Object.fromEntries(chats.map((r) => [r.body, r.thinking_level]))).toEqual({ job_analyst: "high", job_scout: "minimal", job_plain: null, job_dull: "high", job_max: "xhigh" });
		expect((await d.stack.admin.query("SELECT thinking_level FROM pim_app.conversations WHERE public_chat_id = $1", [chat])).rows[0].thinking_level).toBeNull();
		expect((await d.stack.admin.query("SELECT config FROM pim_app.agents WHERE id = $1", [analyst])).rows[0].config).toEqual({ apps: [], contacts: [], model: thinker });
		// A follow-up that names a level changes that chat's level from then on; one that names none leaves what the chat had.
		[followUp.analyst, followUp.scout] = [await taskOf("job_analyst"), await taskOf("job_scout")];
		await message(chat, "again");
		await waitFor("the follow-ups to be answered", async () => ((await updatesIn(chat)).length === 2 ? true : undefined), 90_000);
		expect(thought).toMatchObject({ job_analyst2: "high", job_scout2: "medium" });
		// A level that is not one of pi's is refused with the tool's own error, and no task is made for it.
		await message(chat, "turbo");
		await waitFor("the refusal", async () => ((await resultsIn(chat, "delegate")).length === 3 ? true : undefined), 90_000);
		expect((await resultsIn(chat, "delegate")).at(-1)).toMatch(/thinkingLevel/);
		expect((await d.stack.admin.query("SELECT 1 FROM pim_app.tasks WHERE body = 'job_turbo'")).rowCount).toBe(0);
	}, 240_000);
});
