// The memory nap on the real stack: a chat nobody is in is read by a Runner and kept as one memory on the memory model (here pi-ai's faux provider, as a deployment's own
// provider would be), rewritten when the chat moves on, forgotten when nothing in it is worth keeping, and never written twice. A chat too short to say anything is only marked.
// The same loop summarizes a scope's memories into its tree, which the prompt shows older memories by, and builds again what a forgotten memory was in.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import pg from "pg";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { fauxProvider } from "./support/faux.ts";
import { App } from "@pim/app/app";
import { connect as connectApp } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import type { Process } from "../src/main.ts";
import { chatText, napMemoryId, napPass, type NapOptions } from "../src/memory-nap.ts";
import { openTestPartition } from "../../runtime/test/support/partition.ts";
import { readTranscript, waitFor } from "../../runtime/test/support/rig.ts";
import { Client } from "./support/client.ts";
import { type Deployment, base, start, startS3 } from "./support/processes.ts";
import { createStack, describeWith, freePort, hasNats, startNats, repliesIn, type Stack } from "./support/stack.ts";

const real = describeWith(hasNats());

describe("what a nap reads of a chat", () => {
	it("is what the person said and what the agent replied: never its notes between tool calls or a failed answer, and what an older chat sent", () => {
		const answer = (content: unknown[], extra: Record<string, unknown> = {}) => ({ model: [{ role: "assistant", content, stopReason: "stop", directReply: true, ...extra }] });
		const text = (t: string) => ({ type: "text", text: t });
		const entries = [
			{ model: [{ role: "user", content: "Remember I like tea." }] },
			answer([text("Saving that."), { type: "toolCall", id: "n", name: "note", arguments: { title: "Tea" } }], { stopReason: "toolUse" }),
			{ model: [{ role: "toolResult", toolCallId: "n", toolName: "note", content: [] }] },
			answer([text("Noted: you like tea.")]),
			{ model: [{ role: "user", content: "[Scheduled task] check" }] },
			{ model: [{ role: "user", content: "again" }] },
			answer([text("Half")], { stopReason: "error" }),
			{ model: [{ role: "user", content: "and from before" }] },
			{ model: [{ role: "assistant", content: [text("private"), { type: "toolCall", id: "s", name: "send_to_user", arguments: { message: "Sent the old way." } }], stopReason: "toolUse" }] },
		];
		expect(chatText(entries)).toBe("Person: Remember I like tea.\n\nAssistant: Noted: you like tea.\n\nEvent: [Scheduled task] check\n\nPerson: again\n\nPerson: and from before\n\nAssistant: Sent the old way.");
	});
});

real("the memory nap", () => {
	let d: Deployment;
	let gate: Process;
	let runner: Process;
	let web: Client;
	let app: App;
	let ownerId: string;
	let n = 0;
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
	// A reply is the text of a turn's last answer, which ends it.
	const reply = (message: string) => fauxAssistantMessage(message);

	const transcript = async (chat: string) => {
		const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_runtime.conversation_partitions WHERE public_chat_id = $1", [chat])).rows[0];
		return c ? JSON.stringify(await readTranscript(d.stack.runtime, ownerId, c.partition_id, Number(c.conversation_id))) : "";
	};
	const say = async (chat: string, words: string, ...script: unknown[]) => {
		const id = ++n;
		faux.setResponses((script.length > 0 ? script : [reply(`done ${id}`)]) as never);
		const before = repliesIn(await transcript(chat)).length;
		expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: `m-${id}`, text: words })).status).toBe(202);
		await waitFor(`the turn to end`, async () => (repliesIn(await transcript(chat)).length > before ? true : undefined), 60_000);
	};
	const memory = async (chat: string) => (await d.stack.admin.query("SELECT scope, title, body, deleted_at FROM pim_app.memories WHERE id = $1", [napMemoryId(chat)])).rows[0];
	const napped = async (chat: string) => (await d.stack.admin.query("SELECT napped_at, memory_id FROM pim_app.chat_naps WHERE public_chat_id = $1", [chat])).rows[0];
	const background = async () => Number((await d.stack.admin.query("SELECT count(*) FROM pim_app.model_calls WHERE run_kind = 'background'")).rows[0].count);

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
		runner = await start(d, "runner", { pollMs: 40, providers: () => [faux.provider] }, { PIM_DEFAULT_MODEL: "faux/m", PIM_APP_DATABASE_URL: stack.url("gate"), PIM_MEMORY_NAP: "on", PIM_MEMORY_NAP_IDLE_SECONDS: "1", PIM_MEMORY_NAP_POLL_MS: "200", PIM_MEMORY_LINES: "8" });
	}, 180_000);
	afterAll(async () => {
		await Promise.allSettled([runner?.close(), gate?.close()]);
		await app?.db.end();
		d?.nats.stop();
		await d?.s3.stop();
		await d?.stack.drop();
	}, 60_000);

	it("keeps a quiet chat as one memory, rewrites it when the chat moves on, and never writes it twice", async () => {
		const chat = (await web.call("POST", "/api/sessions", { title: "Breakfast and running" })).json.id;
		await say(chat, "I prefer oat milk in my coffee, I'm training for a 10k in May, and please remember that I'm allergic to peanuts.", reply("Noted all of that."));
		faux.setResponses([fauxAssistantMessage("Preferences and health\nPrefers oat milk. Training for a 10k in May. Allergic to peanuts.")] as never);
		const first = await waitFor("the nap to write a memory", async () => (await memory(chat)) ?? undefined, 30_000);
		expect(first).toMatchObject({ scope: "everyone", title: "Preferences and health", body: "Prefers oat milk. Training for a 10k in May. Allergic to peanuts.", deleted_at: null });
		expect((await napped(chat)).memory_id).toBe(napMemoryId(chat));
		// The memory is the person's own: the memory screen lists it, and the agent's next prompt carries its title.
		expect(JSON.stringify((await web.call("GET", "/api/memory/log")).json)).toContain("Preferences and health");
		// Nothing moved, so nothing more is napped: the chat is not read again however long it is left.
		const calls = await background();
		await new Promise((resolve) => setTimeout(resolve, 2500));
		expect(await background()).toBe(calls);
		expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.memories WHERE id LIKE 'm_nap_%'")).rows[0].n).toBe(1);

		// The chat moves on: the same memory is rewritten.
		await say(chat, "Update: the 10k moved to June, and I switched to almond milk.", reply("Updated."));
		faux.setResponses([fauxAssistantMessage("Preferences, health and running\nPrefers almond milk. The 10k is in June. Allergic to peanuts.")] as never);
		await waitFor("the memory to be rewritten", async () => ((await memory(chat))?.title === "Preferences, health and running" ? true : undefined), 30_000);
		expect((await memory(chat)).body).toContain("almond milk");
		expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.memories WHERE id LIKE 'm_nap_%'")).rows[0].n).toBe(1);
		// Each nap is a model call in the ledger, as background work under the memory nap's own name.
		expect(await background()).toBe(calls + 1);
		expect((await d.stack.admin.query("SELECT task FROM pim_app.model_calls WHERE run_kind = 'background' ORDER BY at DESC LIMIT 1")).rows[0].task).toBe("memoryNap");
	}, 180_000);

	it("marks a chat with nothing to say without asking a model, and forgets a memory the chat no longer deserves", async () => {
		const short = (await web.call("POST", "/api/sessions", { title: "Hi" })).json.id;
		const before = await background();
		await say(short, "hi", reply("Hello."));
		await waitFor("the short chat to be marked", async () => (await napped(short)) ?? undefined, 30_000);
		expect((await napped(short)).memory_id).toBeNull();
		expect(await memory(short)).toBeUndefined();
		expect(await background()).toBe(before);

		// A chat whose memory was written and then found worth nothing: the model says so, and the memory is forgotten.
		const chat = (await d.stack.admin.query("SELECT public_chat_id FROM pim_app.chat_naps WHERE memory_id IS NOT NULL")).rows[0].public_chat_id as string;
		await say(chat, "Never mind all of that, ignore everything I said about food and running, it was a joke test.", reply("Alright."));
		faux.setResponses([fauxAssistantMessage("NOTHING")] as never);
		await waitFor("the memory to be forgotten", async () => ((await memory(chat))?.deleted_at ? true : undefined), 30_000);
		expect((await napped(chat)).memory_id).toBeNull();
	}, 120_000);

	it("summarizes a scope into its tree, shows older memories by their summaries, opens one with zoom, and rebuilds what a forgotten memory was in", async () => {
		// The chat memory the tests above kept and forgot holds place 0 of everyone; 39 more memories take places 1 to 39.
		expect((await d.stack.admin.query("SELECT pos, deleted_at IS NOT NULL AS forgotten FROM pim_app.memories WHERE owner_id = $1 AND scope = 'everyone'", [ownerId])).rows).toEqual([{ pos: 0, forgotten: true }]);
		await d.stack.admin.query("INSERT INTO pim_app.memories (id, owner_id, scope, title, body) SELECT 'm_tree_' || lpad(i::text, 2, '0'), $1, 'everyone', 'fact ' || lpad(i::text, 2, '0'), 'b' FROM generate_series(1, 39) i", [ownerId]);
		expect((await d.stack.admin.query("SELECT array_agg(pos ORDER BY id) AS p FROM pim_app.memories WHERE id LIKE 'm_tree_%'")).rows[0].p).toEqual([...Array(40).keys()].slice(1));
		// The model is asked for each block that can be built, smallest first: 20 + 10 + 5 + 2 + 1, the last from its halves' summaries. An empty place is left out.
		const asked: string[] = [];
		const summarize = (context: any) => {
			const prompt = String(context.messages.at(-1).content);
			asked.push(prompt);
			return fauxAssistantMessage(`Sum ${/#(\d+-\d+) of the scope/.exec(prompt)![1]}`);
		};
		const summaries = async () => (await d.stack.admin.query("SELECT size, lo, text FROM pim_app.memory_summaries WHERE owner_id = $1 AND scope = 'everyone' ORDER BY size, lo", [ownerId])).rows;
		faux.setResponses(Array.from({ length: 38 }, () => summarize) as never);
		await waitFor("the tree to be built", async () => ((await summaries()).length === 38 ? true : undefined), 60_000);
		expect(faux.getPendingResponseCount()).toBe(0);
		// The tree's calls are background work under the tree's own name, not the nap's.
		expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.model_calls WHERE task = 'memoryTree'")).rows[0].n).toBeGreaterThan(0);
		expect(asked[0]).toMatch(/#0-1 of the scope everyone into one line\. Here are its memories, each with the day it was kept:\n\d{4}-\d\d-\d\d fact 01$/);
		expect(asked.at(-1)).toMatch(/#0-31 of the scope everyone into one line\. Here are the summaries of its two halves:\nSum 0-15\nSum 16-31$/);

		// The prompt shows the oldest memories by summaries and the newest as they are, and zoom opens a summary into its halves.
		const chat = (await web.call("POST", "/api/sessions", { title: "Tree" })).json.id;
		let zoomed = "";
		await say(chat, "What do you know?", fauxAssistantMessage([fauxToolCall("zoom", { id: "everyone/0-31" })], { stopReason: "toolUse" }), (context: any) => {
			zoomed = JSON.stringify(context.messages.at(-1).content);
			return reply("Here is what I know.");
		});
		// The memory section is in the transcript, where pi keeps the prompt's sections.
		const shown = await transcript(chat);
		const view = ["Scope everyone (your own):", "#everyone/0-15 Sum 0-15", "#everyone/16-23 Sum 16-23", "#everyone/24-31 Sum 24-31", "#everyone/32-35 Sum 32-35", "[m_tree_36] fact 36", "[m_tree_37] fact 37", "[m_tree_38] fact 38", "[m_tree_39] fact 39"].join("\n");
		expect(shown).toContain(JSON.stringify(view).slice(1, -1));
		expect(zoomed).toContain(JSON.stringify("#everyone/0-15 Sum 0-15\n#everyone/16-31 Sum 16-31").slice(1, -1));

		// Forgetting a memory drops every summary built over its place, and the pass builds them again without it.
		const before = asked.length;
		faux.setResponses(Array.from({ length: 5 }, () => summarize) as never);
		expect((await web.call("DELETE", "/api/memory/log/m_tree_05")).status).toBeLessThan(300);
		await waitFor("the tree to be built again", async () => ((await summaries()).length === 38 && faux.getPendingResponseCount() === 0 ? true : undefined), 60_000);
		const again = asked.slice(before);
		expect(again.map((p) => /#(\d+-\d+) of the scope/.exec(p)![1])).toEqual(["4-5", "4-7", "0-7", "0-15", "0-31"]);
		expect(again[0]).toContain("fact 04");
		expect(again[0]).not.toContain("fact 05");
	}, 180_000);
});

// The nap's revision watermark against real PostgreSQL, driven directly (no gate, runner or model provider): a chat's
// `updated_at` carries microseconds a JavaScript `Date` cannot hold, so the revision the nap saw must come back from
// the candidate read and go into `chat_naps.napped_at` at full precision, or the chat is due again forever.
describe("the memory nap's revision watermark", () => {
	let stack: Stack;
	let app: App;
	let runtimePool: pg.Pool;
	let seq = 0;
	let nextEntry = 10_000;

	const stamp = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
	// One owner and one normal chat per case, at an exact microsecond revision in the past (due at idle 0). With no
	// transcript the nap reads nothing and keeps nothing; with one it reads the person's long message below.
	const seedChat = async (updatedAt: string, transcript = true) => {
		seq++;
		const ownerId = `o_napwm_${seq}`;
		const chatId = randomUUID();
		const partitionId = randomUUID();
		const conversationId = seq + 1;
		await stack.admin.query("INSERT INTO pim_app.accounts (owner_id, username, status) VALUES ($1, $2, 'active')", [ownerId, `nap-wm-${seq}`]);
		await stack.admin.query("INSERT INTO pim_app.partitions (owner_id, partition_id) VALUES ($1, $2)", [ownerId, partitionId]);
		await stack.admin.query(
			"INSERT INTO pim_app.conversations (public_chat_id, owner_id, partition_id, conversation_id, title, kind, updated_at) VALUES ($1, $2, $3, $4, 'Watermark chat', 'normal', $5::timestamptz)",
			[chatId, ownerId, partitionId, conversationId, updatedAt],
		);
		if (transcript) {
			const part = await openTestPartition(stack.runtime, { ownerId, partitionId, kind: "family" });
			try {
				part.storage.reservePublicChatId(chatId);
				const entryId = nextEntry++;
				await commitWrites(
					part.storage,
					[
						{ type: "conversation", value: { id: conversationId } },
						{
							type: "entry",
							value: {
								id: entryId,
								conversationId,
								kind: "message",
								head: entryId,
								model: [{ role: "user", content: "I prefer oat milk in my coffee, I am training for a 10k in May, I am allergic to peanuts, and I am learning to bake sourdough on Sundays.", timestamp: 1_730_000_000_000 }],
							},
						},
					] as never,
					BACKGROUND_CONTEXT,
				);
			} finally {
				await part.lease.stopHeartbeat();
				await part.storage.close(BACKGROUND_CONTEXT);
			}
		}
		return { ownerId, chatId, partitionId, conversationId };
	};
	const nap = (complete: NapOptions["complete"]) => napPass({ pool: runtimePool, db: stack.runtime, app, complete, env: { PIM_MEMORY_NAP_IDLE_SECONDS: "0" } }, new Map());
	const stub = (answer: string | (() => Promise<string>)) => {
		const calls = { n: 0, task: undefined as string | undefined };
		const complete: NapOptions["complete"] = async (_ownerId, _system, _prompt, _maxTokens, task) => {
			calls.n++;
			calls.task = task;
			return typeof answer === "function" ? answer() : answer;
		};
		return { calls, complete };
	};
	const nappedAt = async (chatId: string) => (await stack.admin.query(`SELECT ${stamp("napped_at")} AS s, memory_id FROM pim_app.chat_naps WHERE public_chat_id = $1`, [chatId])).rows[0];
	const eligible = async (chatId: string) => (await stack.admin.query("SELECT public_chat_id::text AS id FROM pim_app.nap_candidates(0, 100)")).rows.some((r) => r.id === chatId);
	const napMemory = async (chatId: string) =>
		(await stack.admin.query(`SELECT scope, title, body, deleted_at IS NOT NULL AS forgotten, ${stamp("updated_at")} AS updated FROM pim_app.memories WHERE id = $1`, [napMemoryId(chatId)])).rows[0];
	const summariesOf = async (ownerId: string) => (await stack.admin.query("SELECT size, text FROM pim_app.memory_summaries WHERE owner_id = $1 ORDER BY size", [ownerId])).rows;
	const keep = "Alpha title\nAlpha body about oat milk and running.";

	beforeAll(async () => {
		stack = await createStack();
		app = new App(connectApp(stack.url("gate"), 4), new MemoryObjectStore());
		runtimePool = new pg.Pool({ connectionString: stack.url("runtime"), max: 4 }).on("error", () => {});
	});
	afterAll(async () => {
		await runtimePool?.end().catch(() => undefined);
		await app?.db.end();
		await stack?.drop();
	});

	it("keeps the exact microsecond revision the nap saw, so an unchanged chat is napped once and never due again", async () => {
		const { chatId } = await seedChat("2026-01-02T03:04:05.123456Z");
		const { calls, complete } = stub(keep);
		expect(await eligible(chatId)).toBe(true);
		expect(await nap(complete)).toBe(1);
		expect(calls).toMatchObject({ n: 1, task: "memoryNap" });
		expect((await nappedAt(chatId)).s).toBe("2026-01-02T03:04:05.123456Z");
		expect((await nappedAt(chatId)).memory_id).toBe(napMemoryId(chatId));
		expect(await napMemory(chatId)).toMatchObject({ scope: "everyone", title: "Alpha title", body: "Alpha body about oat milk and running.", forgotten: false });
		for (let i = 0; i < 3; i++) expect(await nap(complete)).toBe(0);
		expect(calls.n).toBe(1);
		expect((await nappedAt(chatId)).s).toBe("2026-01-02T03:04:05.123456Z");
		expect(await eligible(chatId)).toBe(false);
	});

	it("leaves a chat that changed while the nap's model worked due again, marked at the revision the nap saw (not now)", async () => {
		const { chatId } = await seedChat("2026-01-03T00:00:00.111111Z");
		let moved = false;
		const { calls, complete } = stub(async () => {
			if (!moved) {
				moved = true;
				await stack.admin.query("UPDATE pim_app.conversations SET updated_at = '2026-01-03T00:00:00.222222Z'::timestamptz WHERE public_chat_id = $1", [chatId]);
			}
			return keep;
		});
		await nap(complete);
		expect((await nappedAt(chatId)).s).toBe("2026-01-03T00:00:00.111111Z");
		expect(await eligible(chatId)).toBe(true);
		await nap(complete);
		expect(calls.n).toBe(2);
		expect((await nappedAt(chatId)).s).toBe("2026-01-03T00:00:00.222222Z");
		expect(await eligible(chatId)).toBe(false);
	});

	it("converges a marker an older nap truncated to milliseconds on the next successful nap", async () => {
		const { ownerId, chatId } = await seedChat("2026-01-04T05:06:07.333333Z");
		await stack.admin.query("INSERT INTO pim_app.memories (id, owner_id, scope, title, body) VALUES ($1, $2, 'everyone', 'Old title', 'Old body')", [napMemoryId(chatId), ownerId]);
		await stack.admin.query("INSERT INTO pim_app.chat_naps (owner_id, public_chat_id, napped_at, memory_id) VALUES ($1, $2, '2026-01-04T05:06:07.333Z'::timestamptz, $3)", [ownerId, chatId, napMemoryId(chatId)]);
		const { calls, complete } = stub("Recovered title\nRecovered body.");
		expect(await eligible(chatId)).toBe(true);
		await nap(complete);
		expect((await nappedAt(chatId)).s).toBe("2026-01-04T05:06:07.333333Z");
		expect(await napMemory(chatId)).toMatchObject({ title: "Recovered title", body: "Recovered body.", forgotten: false });
		expect(await eligible(chatId)).toBe(false);
		await nap(complete);
		expect(calls.n).toBe(1);
	});

	it("does not rewrite an unchanged memory or drop its tree summaries, rewrites a changed body in place, and drops them for a changed title", async () => {
		const { ownerId, chatId } = await seedChat("2026-01-05T00:00:00.123456Z");
		await stack.admin.query("INSERT INTO pim_app.memories (id, owner_id, scope, title, body) VALUES ($1, $2, 'everyone', 'Alpha title', 'Alpha body about oat milk and running.')", [napMemoryId(chatId), ownerId]);
		const pos = Number((await stack.admin.query("SELECT pos FROM pim_app.memories WHERE id = $1", [napMemoryId(chatId)])).rows[0].pos);
		expect(pos).toBe(0);
		await stack.admin.query("INSERT INTO pim_app.memory_summaries (owner_id, scope, size, lo, text) VALUES ($1, 'everyone', 2, $2, 'sum-2'), ($1, 'everyone', 4, $2, 'sum-4'), ($1, 'everyone', 8, $2, 'sum-8')", [ownerId, pos]);
		const before = await napMemory(chatId);

		// The nap keeps exactly what is stored: no rewrite (its `updated_at` stands), no summary dropped, marker exact.
		const same = stub(keep);
		await nap(same.complete);
		expect(await eligible(chatId)).toBe(false);
		expect((await nappedAt(chatId)).s).toBe("2026-01-05T00:00:00.123456Z");
		expect((await napMemory(chatId)).updated).toBe(before.updated);
		expect(await summariesOf(ownerId)).toEqual([
			{ size: 2, text: "sum-2" },
			{ size: 4, text: "sum-4" },
			{ size: 8, text: "sum-8" },
		]);

		// The chat moves on and only the body changes: the memory is rewritten, the summaries (made from titles) stand.
		await stack.admin.query("UPDATE pim_app.conversations SET updated_at = '2026-01-05T00:00:00.456789Z'::timestamptz WHERE public_chat_id = $1", [chatId]);
		await nap(stub("Alpha title\nAlpha body, revised to almond milk.").complete);
		expect((await nappedAt(chatId)).s).toBe("2026-01-05T00:00:00.456789Z");
		expect((await napMemory(chatId)).body).toBe("Alpha body, revised to almond milk.");
		expect((await summariesOf(ownerId)).length).toBe(3);

		// A changed title is what the summaries over this place were made from: they go, as before.
		await stack.admin.query("UPDATE pim_app.conversations SET updated_at = '2026-01-05T00:00:00.789012Z'::timestamptz WHERE public_chat_id = $1", [chatId]);
		await nap(stub("Alpha title revised\nAlpha body, revised to almond milk.").complete);
		expect((await nappedAt(chatId)).s).toBe("2026-01-05T00:00:00.789012Z");
		expect((await napMemory(chatId)).title).toBe("Alpha title revised");
		expect(await summariesOf(ownerId)).toEqual([]);
		expect(await eligible(chatId)).toBe(false);
	});

	it("marks a chat with nothing to keep at its exact revision, asks no model, and writes no memory", async () => {
		const { chatId } = await seedChat("2026-01-06T07:08:09.999888Z", false);
		const { calls, complete } = stub(keep);
		expect(await nap(complete)).toBe(0);
		expect(calls.n).toBe(0);
		expect(await nappedAt(chatId)).toMatchObject({ s: "2026-01-06T07:08:09.999888Z", memory_id: null });
		expect(await napMemory(chatId)).toBeUndefined();
		expect(await eligible(chatId)).toBe(false);
		await nap(complete);
		expect(calls.n).toBe(0);
	});
});
