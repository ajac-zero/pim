// What happens to a chat over its life, end to end on the real stack with a scripted model: read state (an agent's reply makes it unread, reading it clears that, and the
// sidebar and the chat agree), compaction (a chat that outgrows the model's context is compacted in place by pi, and the next turn runs on the summary), and reset with a
// handoff (a summary carried into a new chat that continues the old one, which is archived and detaches again when the person writes in it), and a group chat (a room: a
// seat for each agent, who hears what the person says, answers when mentioned, and speaks into the host chat as "[From Name]").
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { App } from "@pim/app/app";
import { connect as connectApp } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import type { Process } from "../src/main.ts";
import { readTranscript, waitFor } from "../../runtime/test/support/rig.ts";
import { Client } from "./support/client.ts";
import { type Deployment, base, start, startS3 } from "./support/processes.ts";
import { createStack, describeWith, freePort, hasNats, startNats, sentAndAnswered } from "./support/stack.ts";

const real = describeWith(hasNats());

real("a chat over its life", () => {
	let d: Deployment;
	let gate: Process;
	let runner: Process;
	let live: Process;
	let web: Client;
	let app: App;
	let ownerId: string;
	let n = 0;
	// A modest context window, so that the second of two long messages (each about 40,000 tokens) is over pi's compaction threshold (the window less 16,384 reserved tokens), with something
	// old enough to summarise (pi keeps about the last 20,000 tokens verbatim), and the first is not over the background threshold (32,768 tokens lower), which would have it summarised sooner.
	// The agent's own prompt, about 24,000 tokens, counts in each: a bigger prompt moves these limits.
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m", contextWindow: 116_000 }, { id: "cheap", contextWindow: 116_000 }] });
	const prompts: string[] = [];
	const toolUse = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
	// A reply that does not end the turn: the turn ends with the send `say` adds.
	const reply = (message: string) => toolUse(fauxToolCall("send_to_user", { message, complete: false }));
	/** A response that notes every message it was asked with. */
	const asked = (build: () => ReturnType<typeof fauxAssistantMessage>) => (ctx: { messages?: unknown[] }) => (prompts.push(JSON.stringify(ctx.messages ?? [])), build());

	const transcript = async (chat: string) => {
		const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_runtime.conversation_partitions WHERE public_chat_id = $1", [chat])).rows[0];
		// The Runner makes the conversation when it takes the chat's first command.
		if (!c) return [];
		return readTranscript(d.stack.runtime, ownerId, c.partition_id, Number(c.conversation_id));
	};
	const say = async (chat: string, words: string, ...script: unknown[]) => {
		const id = ++n;
		// A turn ends by sending its answer, except background work, which may stay silent.
		const background = words.startsWith("[Scheduled task");
		// What the model is asked for decides the answer: pi's own request to summarise a chat (compaction starts when the prompt and the chat pass its thresholds, which a longer prompt moves) is answered
		// with the summary, and every other request takes the next of the script, then the send that ends the turn.
		const queue: unknown[] = [...script, ...(background ? [] : [toolUse(fauxToolCall("send_to_user", { message: `done ${id}` }))])];
		const answer = (ctx: { messages?: unknown[] }) => {
			if (JSON.stringify(ctx.messages?.[0] ?? "").includes("context summarization assistant")) return fauxAssistantMessage("SUMMARY: the person sent alpha words and beta words.");
			const next = queue.shift() ?? fauxAssistantMessage(`ended ${id}`);
			return typeof next === "function" ? (next as (c: unknown) => unknown)(ctx) : next;
		};
		faux.setResponses(Array(40).fill(answer) as never);
		expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: `m-${id}`, text: words })).status).toBe(202);
		await waitFor(`the turn "${words.slice(0, 20)}" to end`, async () => ((background ? JSON.stringify(await transcript(chat)).includes(`ended ${id}`) : sentAndAnswered(await transcript(chat), `done ${id}`)) ? true : undefined), 60_000);
	};
	/** How full the chat's context is, once Live has projected what the runtime counted. */
	const contextOf = async (chat: string, until: (tokens: number) => boolean = () => true) =>
		waitFor("the chat's context size", async () => {
			const { context } = (await web.call("GET", `/api/sessions/${chat}/context`)).json;
			return context && until(context.tokens) ? (context as { tokens: number; window: number; model: string }) : undefined;
		}, 30_000);
	const listed = async (chat: string) => (await web.call("GET", "/api/sessions")).json.sessions.find((s: { id: string }) => s.id === chat);
	const sidebarOf = async (chat: string) => (await web.call("GET", "/api/snapshot/sidebar")).json.sessions.find((s: { chatId: string }) => s.chatId === chat) as { chatId: string; busy: boolean; unread: boolean; summary?: { compacting?: boolean } } | undefined;

	beforeAll(async () => {
		const stack = await createStack();
		d = { stack, nats: await startNats(), s3: await startS3(), gatePort: await freePort(), ingressSecret: "ingress" };
		app = new App(connectApp(stack.url("gate"), 4), new MemoryObjectStore());
		gate = await start(d, "gate", {}, { PIM_DEFAULT_MODEL: "faux/m" });
		web = new Client(base(gate), d.ingressSecret);
		const claim = await app.identity.issueClaim("bootstrap", null, 3_600_000);
		const registered = await web.call("POST", "/auth/register", { username: "anibal", bootstrap: claim, session: true });
		expect(registered.status).toBe(201);
		ownerId = registered.json.account.ownerId;
		live = await start(d, "live", { pollMs: 40 });
		runner = await start(d, "runner", { pollMs: 40, providers: () => [faux.provider] }, { PIM_DEFAULT_MODEL: "faux/m", PIM_APP_DATABASE_URL: stack.url("gate"), PIM_MEMORY_NAP: "off" });
	}, 180_000);
	afterAll(async () => {
		await Promise.allSettled([runner?.close(), live?.close(), gate?.close()]);
		await app?.db.end();
		d?.nats.stop();
		await d?.s3.stop();
		await d?.stack.drop();
	}, 60_000);

	it("marks a chat unread when the agent replies, and read when the person reads it, in the chat and in the sidebar", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Reading" })).json.id;
		expect((await listed(chat)).unread).toBe(false);
		await say(chat, "hello", reply("Hi there."));
		const afterReply = await listed(chat);
		expect(afterReply.unread).toBe(true);
		expect(afterReply.responseAt).toBeTruthy();
		const sidebar = async () => (await waitFor("the chat in the sidebar", async () => (await web.call("GET", "/api/snapshot/sidebar")).json.sessions.find((s: { chatId: string }) => s.chatId === chat), 30_000)) as { unread: boolean };
		expect((await sidebar()).unread).toBe(true);
		// The person opens it.
		expect((await web.call("POST", `/api/sessions/${chat}/read`)).status).toBe(200);
		expect((await listed(chat)).unread).toBe(false);
		expect((await sidebar()).unread).toBe(false);
		// A background turn that sends nothing leave it read; the next reply makes it unread again.
		await say(chat, "[Scheduled task: tidy] and again");
		expect((await listed(chat)).unread).toBe(false);
		await say(chat, "one more", reply("Here you go."));
		expect((await listed(chat)).unread).toBe(true);
		expect((await sidebar()).unread).toBe(true);
		// Acknowledging an earlier reply does not read this newer one, and a bad value is refused; acknowledging this one does, and answers the chat as it is then.
		const newer = new Date((await listed(chat)).responseAt).getTime();
		expect((await web.call("POST", `/api/sessions/${chat}/read`, { responseAt: newer - 5_000 })).json).toMatchObject({ id: chat, unread: true });
		expect((await listed(chat)).unread).toBe(true);
		expect((await web.call("POST", `/api/sessions/${chat}/read`, { responseAt: -1 })).status).toBe(400);
		expect((await web.call("POST", `/api/sessions/${chat}/read`, { responseAt: newer })).json).toMatchObject({ id: chat, unread: false });
		expect((await listed(chat)).unread).toBe(false);
		await say(chat, "and again", reply("Once more."));
		expect((await listed(chat)).unread).toBe(true);
		// Reading is the person's own: another owner's read of this chat finds nothing.
		expect((await web.call("POST", `/api/sessions/00000000-0000-4000-8000-000000000000/read`)).status).toBe(404);
	}, 160_000);

	it("tells the sidebar, as it happens, of a chat's title and whether the person archived it", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Shelved" })).json.id;
		await say(chat, "hello", reply("Hi there."));
		// The newest sidebar row Live sent for the chat, which is what the app puts in its list whatever else it knew of the chat before.
		const sent = async (until: (row: { title: string | null; summary: { archived?: boolean; agent: unknown } }) => boolean) =>
			waitFor("the sidebar row", async () => {
				const { rows } = await d.stack.admin.query("SELECT payload AS data FROM pim_projection.live_event_log WHERE topic = 'sidebar' AND event_kind = 'sidebar.summary' AND payload->>'chatId' = $1 ORDER BY stream_seq DESC LIMIT 1", [chat]);
				return rows[0] && until(rows[0].data) ? rows[0].data : undefined;
			}, 30_000);
		expect(await sent((row) => row.title === "Shelved")).toMatchObject({ summary: { archived: false } });
		expect((await web.call("PUT", `/api/sessions/${chat}`, { title: "Renamed" })).status).toBe(200);
		expect(await sent((row) => row.title === "Renamed")).toMatchObject({ summary: { archived: false } });
		expect((await web.call("POST", `/api/sessions/${chat}/archive`)).status).toBe(200);
		await sent((row) => row.summary.archived === true);
		// The snapshot says the same, and archived chats come back when unarchived.
		const snapshot = async () => (await web.call("GET", "/api/snapshot/sidebar")).json.sessions.find((s: { chatId: string }) => s.chatId === chat);
		expect(await snapshot()).toMatchObject({ title: "Renamed", summary: { archived: true } });
		expect((await web.call("POST", `/api/sessions/${chat}/unarchive`)).status).toBe(200);
		expect(await sent((row) => row.summary.archived === false && row.title === "Renamed")).toBeTruthy();
		expect(await snapshot()).toMatchObject({ summary: { archived: false } });
	});

	it("compacts a chat that outgrew the model's context in place, and the next turn runs on the summary", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Long" })).json.id;
		const filler = (word: string) => Array.from({ length: 15_000 }, (_, i) => `${word}${i}`).join(" ");
		expect((await web.call("GET", `/api/sessions/${chat}/context`)).json).toEqual({ context: null });
		await say(chat, `first: ${filler("alpha")}`, reply("Noted the first."));
		// The meter counts what the model was asked with and answered, as pi does: the chat's prompt and the first message. The window is 128,000 here, the fallback for a model no provider lists, and pi-durable compacts 16,384 tokens short of it.
		expect(await contextOf(chat, (tokens) => tokens > 60_000)).toMatchObject({ window: 128_000, compactAt: 128_000 - 16_384, model: "m" });
		// The second message is over the threshold: pi summarises before answering, with the model.
		await say(chat, `second: ${filler("beta")}`, reply("Noted the second."));
		// Left whole, the chat would now hold both messages, about 104,000 tokens, past pi's threshold; compacted, only the second and the summary.
		expect((await contextOf(chat, (tokens) => tokens < 116_000 - 16_384)).tokens).toBeGreaterThan(40_000);
		const entries = await transcript(chat);
		const kinds = entries.map((e) => e.kind);
		expect(kinds.some((k) => k.includes("compaction"))).toBe(true);
		// The turn after it runs on the summary and what is kept, not on everything: the model is asked with the summary and without the first message's words.
		await say(chat, "what did I send?", asked(() => reply("You sent alpha and beta words.")) as never);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("SUMMARY: the person sent alpha words and beta words.");
		expect(prompts[0]).not.toContain("alpha5000");
		expect(JSON.stringify(await transcript(chat))).toContain("You sent alpha and beta words.");
	}, 180_000);

	it("compacts a chat when the person asks, once the agent is idle and the chat has something in it, and keeps every message in the transcript", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Compact me" })).json.id;
		const compact = (body: unknown = {}) => web.call("POST", `/api/sessions/${chat}/compact`, body);
		const filler = Array.from({ length: 15_000 }, (_, i) => `gamma${i}`).join(" ");
		// A chat with nothing said has nothing to summarise: the runtime has counted no context for it.
		expect(await compact()).toMatchObject({ status: 409, json: { error: "nothing_to_compact" } });
		await say(chat, `big: ${filler}`, reply("Noted."));
		const before = (await contextOf(chat, (tokens) => tokens > 60_000)).tokens;
		// Not the person's chat, not signed in, and a token that may only read are refused, whatever the chat holds.
		expect((await web.call("POST", "/api/sessions/00000000-0000-4000-8000-000000000000/compact", {})).status).toBe(404);
		expect((await new Client(web.base, d.ingressSecret).call("POST", `/api/sessions/${chat}/compact`, {})).status).toBe(401);
		const invite = ((await web.call("POST", "/api/admin/invites", {})).json.links as string[])[0]!.split("#invite=")[1];
		const bob = new Client(web.base, d.ingressSecret);
		expect((await bob.call("POST", "/auth/register", { username: "bob", invite, session: true })).status).toBe(201);
		expect((await bob.call("POST", `/api/sessions/${chat}/compact`, {})).status).toBe(404);
		const principal = { kind: "user", ownerId, role: "member", sessionId: "test" } as never;
		const reader = (await app.identity.createToken(principal, { name: "reader", scopes: ["api:read"] })).token;
		expect((await new Client(web.base, d.ingressSecret).call("POST", `/api/sessions/${chat}/compact`, {}, { authorization: `Bearer ${reader}` })).status).toBe(403);
		const background = async () => Number((await d.stack.admin.query("SELECT count(*) FROM pim_app.model_calls WHERE run_kind = 'background'")).rows[0].count);
		const calls = await background();
		// A chat at work is refused, and nothing is compacted.
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		faux.setResponses([async () => (await held, toolUse(fauxToolCall("send_to_user", { message: "Slow." })))] as never);
		expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: "compact-busy", text: "slowly" })).status).toBe(202);
		expect(await compact()).toMatchObject({ status: 409, json: { error: "busy" } });
		// The sidebar projection follows the runtime a little behind. Waiting on the sidebar snapshot (which reads `sidebar_session_projection` directly, not the inbox) ensures the projection
		// has recorded this turn as busy before we release it, so seeing it become idle afterwards is guaranteed to reflect the turn's end rather than the pre-turn state.
		await waitFor("the sidebar projection to show the chat at work", async () => ((await sidebarOf(chat))?.busy === true ? true : undefined), 30_000);
		expect((await listed(chat)).busy).toBe(true);
		release();
		await waitFor("the slow turn to end", async () => (sentAndAnswered(await transcript(chat), "Slow.") ? true : undefined), 60_000);
		expect((await transcript(chat)).some((e) => e.kind.includes("compaction"))).toBe(false);
		await waitFor("the chat to be idle", async () => ((await sidebarOf(chat))?.busy === false && (await listed(chat)).busy === false && (await web.call("GET", `/api/sessions/${chat}/pending`)).json.commands.every((c: { inboxAccepted: boolean }) => !c.inboxAccepted) ? true : undefined), 30_000);
		// Idle, it is compacted: the model is asked to summarise, the summary is in the transcript, and the context is smaller.
		faux.setResponses([(ctx: { messages?: unknown[] }) => (JSON.stringify(ctx.messages?.[0] ?? "").includes("context summarization assistant") ? fauxAssistantMessage("SUMMARY: gamma words and a slow turn.") : fauxAssistantMessage("unexpected"))] as never);
		const accepted = await compact({ commandId: "compact-1" });
		expect(accepted).toMatchObject({ status: 202, json: { session: chat, commandId: "compact-1", duplicate: false } });
		await waitFor("the compaction", async () => ((await transcript(chat)).some((e) => e.kind.includes("compaction")) ? true : undefined), 60_000);
		const after = (await contextOf(chat, (tokens) => tokens < before)).tokens;
		expect(after).toBeLessThan(before);
		await waitFor("the chat to be done compacting", async () => ((await sidebarOf(chat))?.busy === false && (await listed(chat)).busy === false && (await d.stack.admin.query("SELECT summary FROM pim_projection.sidebar_session_projection WHERE chat_id = $1", [chat])).rows[0]?.summary.compacting === false ? true : undefined), 30_000);
		// Nothing is deleted: every message is still in the transcript, and the summary's model call is in the usage ledger like an automatic compaction's.
		expect(JSON.stringify(await transcript(chat))).toContain("gamma5000");
		expect(await background()).toBe(calls + 1);
		// The same command id again is the same compaction, not a second one.
		expect(await compact({ commandId: "compact-1" })).toMatchObject({ status: 202, json: { duplicate: true } });
		expect(await background()).toBe(calls + 1);
	}, 180_000);

	it("compacts on the model the person chose for it, records the call under that model, and falls back to the chat's own model when it is gone", async () => {
		const filler = Array.from({ length: 15_000 }, (_, i) => `delta${i}`).join(" ");
		const summarizedBy = async (chosen: string | null) => {
			await d.stack.admin.query("DELETE FROM pim_app.owner_settings WHERE owner_id = $1 AND key = 'model_compaction'", [ownerId]);
			if (chosen) await d.stack.admin.query("INSERT INTO pim_app.owner_settings (owner_id, key, value) VALUES ($1, 'model_compaction', $2)", [ownerId, JSON.stringify({ provider: "faux", id: chosen })]);
			const chat = (await web.call("POST", "/api/sessions", { title: `Compact on ${chosen}` })).json.id;
			await say(chat, `big: ${filler}`, reply("Noted."));
			const before = (await contextOf(chat, (tokens) => tokens > 60_000)).tokens;
			// The chat's last call is what the web app reads the prompt cache's warmth from.
			const { context } = (await web.call("GET", `/api/sessions/${chat}/context`)).json;
			expect(Date.now() - Date.parse(context.lastCallAt)).toBeLessThan(120_000);
			expect(context).toHaveProperty("inputPricePerM");
			const calls = async () => (await d.stack.admin.query("SELECT model FROM pim_app.model_calls WHERE run_kind = 'background' ORDER BY at")).rows.map((r) => r.model as string);
			const earlier = (await calls()).length;
			faux.setResponses(Array(5).fill((ctx: { messages?: unknown[] }) => (JSON.stringify(ctx.messages?.[0] ?? "").includes("context summarization assistant") ? fauxAssistantMessage(`SUMMARY: delta words on ${chosen}.`) : fauxAssistantMessage("unexpected"))) as never);
			// The context's size is projected a little before the turn's busy flag clears, so a request that comes first is told the agent is at work ("busy"): that one answer, and only that, is asked again.
			// Any other answer (nothing to compact, already compacting, a refusal) fails at once, and a chat that never becomes idle fails after the wait.
			let asked: { status: number; json: any } = { status: 0, json: null };
			await waitFor("the chat to accept the compaction", async () => {
				asked = await web.call("POST", `/api/sessions/${chat}/compact`, {});
				return asked.status === 409 && asked.json?.error === "busy" ? undefined : true;
			}, 30_000);
			expect(asked.status).toBe(202);
			await waitFor("the compaction", async () => ((await transcript(chat)).some((e) => e.kind.includes("compaction")) ? true : undefined), 60_000);
			expect((await contextOf(chat, (tokens) => tokens < before)).tokens).toBeLessThan(before);
			expect(JSON.stringify(await transcript(chat))).toContain(`SUMMARY: delta words on ${chosen}.`);
			return (await calls()).slice(earlier);
		};
		expect(await summarizedBy("cheap")).toEqual(["cheap"]);
		// A model that is not in the catalog is not a failure: pi-durable summarizes on the chat's own model, and so it does with none chosen.
		expect(await summarizedBy("gone")).toEqual(["m"]);
		expect(await summarizedBy(null)).toEqual(["m"]);
	}, 240_000);

	it("carries a chat on through a handoff: the summary starts a new chat, the old one is archived, and writing in the old one detaches them", async () => {
		const old = (await web.call("POST", "/api/sessions", { title: "Trip planning" })).json.id;
		await say(old, "we are planning a trip to Lisbon", reply("Lisbon it is."));
		const principal = { kind: "user", ownerId, role: "member", sessionId: "test" } as never;
		const carried = await app.conversations.handoff(principal, old, "Summary: planning a trip to Lisbon in May; flights not booked.");
		expect(carried).not.toBe(old);
		// The same handoff again is the same chat, not a second one.
		expect(await app.conversations.handoff(principal, old, "Summary: planning a trip to Lisbon in May; flights not booked.")).toBe(carried);
		const oldView = (await web.call("GET", `/api/sessions/${old}/info`)).json;
		expect(oldView).toBeDefined();
		const sessions = (await web.call("GET", "/api/sessions?archived=1")).json.sessions;
		expect(sessions.find((s: { id: string }) => s.id === carried)).toMatchObject({ continuedFrom: old, title: "Trip planning" });
		expect((await app.conversations.get(ownerId, old)).archived).toBe(true);
		// The Runner reset the new chat's conversation with the summary as its first message: the next turn is asked with it, and with nothing of the old chat.
		await waitFor("the new chat to start from the summary", async () => (JSON.stringify(await transcript(carried)).includes("flights not booked") ? true : undefined), 60_000);
		prompts.length = 0;
		await say(carried, "when do we go?", asked(() => reply("In May.")) as never);
		expect(prompts[0]).toContain("flights not booked");
		expect(prompts[0]).not.toContain("we are planning a trip");
		expect(JSON.stringify(await transcript(old))).toContain("Lisbon it is.");
		// Writing in the old chat brings it back and detaches the pair.
		await say(old, "one more thing about Lisbon", reply("Go on."));
		expect((await app.conversations.get(ownerId, old))).toMatchObject({ archived: false, continuedTo: null });
	}, 180_000);

});
