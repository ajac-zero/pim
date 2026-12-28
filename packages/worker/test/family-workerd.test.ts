/**
 * `ConversationFamilyDO` in real workerd (Miniflare): the wrangler-built bundle, its own SQLite, pi-durable and the production agent host, against a real migrated
 * PostgreSQL. A second worker stands in for the gateway and calls the object through its `FAMILY` binding. The model, the external service and sandboxd are
 * stand-ins (`support/family.ts`), so this says nothing about a provider, a network or Cloudflare's own eviction and placement.
 *
 * Runs when `PIM_WORKERD_E2E_DATABASE_URL` (or `PIM_V2_PG_URL`) names a PostgreSQL, as `workerd-e2e.test.ts` does.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { App } from "@pim/app/app";
import { createChat } from "@pim/app/conversations";
import { Db } from "@pim/app/db";
import { S3ObjectStore } from "@pim/app/objects";
import { migrateAll } from "@pim/server/migrate";
import { LiveClient, type LiveSocket, type LiveUpdate } from "@pim/shared/live-client";
import { replyOfMessage, replyOfProjected, type TranscriptMessage } from "@pim/shared/transcript";
import { Miniflare, Response } from "miniflare";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockSandboxd } from "../../server/test/support/mock-sandboxd.ts";
import type { FamilyCaller, FamilyReply, FamilyScope, FamilySnapshot } from "../src/do/family.ts";
import { buildWorker, compatibilityDate } from "./support/build.ts";
import { LOSSY_ENTRY, PostgresProxy, proxySocket, StandInModel, StandInService } from "./support/family.ts";

const adminUrl = process.env.PIM_WORKERD_E2E_DATABASE_URL ?? process.env.PIM_V2_PG_URL;
if (!adminUrl && process.env.PIM_WORKERD_E2E_REQUIRED) throw new Error("a PostgreSQL URL is required here (PIM_WORKERD_E2E_REQUIRED is set)");
const database = `pim_family_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

const DRIVER = `export default {
	async fetch(request, env) {
		const stub = env.FAMILY.getByName(new URL(request.url).searchParams.get("name"));
		if (request.headers.get("upgrade") === "websocket") return stub.fetch(request);
		const { method, args } = await request.json();
		try { return Response.json(await stub[method](...args)); } catch (error) { return Response.json({ thrown: error.message }, { status: 500 }); }
	},
};`;

type Person = { caller: FamilyCaller; token: string; home: string };
type Chat = { id: string; scope: FamilyScope };
type Outbox = { commits: { seq: number; changes: unknown[]; progress?: unknown[] }[]; more: boolean };
type Message = { id: string; role: string; partial: boolean; parts: { type: string; text?: string }[] };

const model = new StandInModel();
const service = new StandInService();
const sandboxd = new MockSandboxd();
let proxy: PostgresProxy;
let databaseUrl = "";
let pool: pg.Pool;
let app: App;
let dir = "";
let persist = "";
let bundle = "";
let mf: Miniflare;
const people: Record<string, Person> = {};
const measured: Record<string, number> = {};
/** What the Worker wrote to its console. */
let logged = "";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 40_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await wait(25);
	}
}

/** A fresh workerd over the same Durable Object files: what a restart or an eviction leaves. */
async function start(): Promise<void> {
	await mf?.dispose();
	const sandboxdUrl = `ws://127.0.0.1:${sandboxd.port}`;
	mf = new Miniflare({
		durableObjectsPersist: persist,
		handleRuntimeStdio: (stdout: Readable, stderr: Readable) => {
			for (const stream of [stdout, stderr]) stream.on("data", (chunk: Buffer) => void (logged += chunk.toString()));
		},
		workers: [
			{ name: "driver", modules: true, script: DRIVER, compatibilityDate, durableObjects: { FAMILY: { className: "ConversationFamilyDO", scriptName: "pim" } } },
			{
				name: "pim",
				modules: [
					{ type: "ESModule", path: `${dir}/entry.js`, contents: LOSSY_ENTRY },
					{ type: "ESModule", path: `${dir}/index.js`, contents: bundle },
				],
				modulesRoot: dir,
				compatibilityDate,
				compatibilityFlags: ["nodejs_compat"],
				durableObjects: { FAMILY: { className: "ConversationFamilyDO", useSQLite: true }, LIVE_RELAY: { className: "LiveRelayDO", useSQLite: true }, MAINTENANCE: { className: "MaintenanceDO", useSQLite: true }, RUNNER: { className: "RunnerDO", useSQLite: true } },
				r2Buckets: ["OBJECTS"],
				bindings: {
					PIM_DATABASE_URL: databaseUrl,
					PIM_PUBLIC_URL: "http://localhost",
					PIM_AI_GATEWAY_URL: "http://model.example.com/v1",
					PIM_AI_GATEWAY_KEY: "stand-in",
					PIM_AI_GATEWAY_MODELS: "stand-in",
					PIM_DEFAULT_MODEL: "gateway/stand-in",
					PIM_SANDBOXD_URL: sandboxdUrl,
					PIM_APPROVAL_POLICY: "explicit",
				},
				// Only `fetch` passes here: PostgreSQL is reached over TCP, through the proxy.
				outboundService: async (request: Request) => {
					const url = new URL(request.url);
					if (request.headers.get("upgrade") === "websocket") return proxySocket(request.url);
					if (url.hostname === "model.example.com") return model.handle(request);
					if (url.hostname === "effects.example.com") return service.handle(request);
					// The sandboxd client asks for its build hash and takes a default when it has none.
					if (url.pathname === "/status") return new Response("", { status: 404 });
					throw new Error(`unexpected request to ${url.host}`);
				},
			},
		],
	});
	await mf.ready;
}

async function rpc<T>(scope: FamilyScope, method: string, ...args: unknown[]): Promise<FamilyReply<T>> {
	const response = await mf.dispatchFetch(`http://localhost/?name=family:${scope.ownerId}:${scope.partitionId}`, { method: "POST", body: JSON.stringify({ method, args: [scope, ...args] }) });
	const body = (await response.json()) as FamilyReply<T> & { thrown?: string };
	if (body.thrown !== undefined) throw new Error(body.thrown);
	return body;
}

async function value<T>(reply: Promise<FamilyReply<T>>): Promise<T> {
	const answer = await reply;
	if (!answer.ok) throw new Error(`${answer.status} ${answer.code}: ${answer.message}`);
	return answer.value;
}

const socketRequest = (scope: FamilyScope, token: string | undefined) =>
	mf.dispatchFetch(`http://localhost/live?name=family:${scope.ownerId}:${scope.partitionId}`, { headers: { upgrade: "websocket", ...(token ? { cookie: `pim_session=${token}` } : {}) } });

/** A person's app following one chat: Pim's own `LiveClient`, which loads a snapshot and then applies events from its cursor. */
function follow(chat: Chat, person: Person) {
	const view = { messages: new Map<string, Message>(), busy: false, snapshots: 0, unauthorized: false, events: 0 };
	let online = true;
	let drop: (() => void) | undefined;
	const apply = (update: LiveUpdate) => {
		const data = update.data as { events?: { kind: string; data: unknown }[] };
		for (const event of update.kind === "batch" ? data.events! : [{ kind: update.kind === "progress" ? "message.partial" : update.kind, data: update.data }]) {
			view.events++;
			if (event.kind === "message" || event.kind === "message.partial") {
				const { message, partial, replaces } = event.data as { message: Message; partial: boolean; replaces?: string };
				if (replaces !== undefined) view.messages.delete(replaces);
				view.messages.set(message.id, { ...message, partial });
			} else if (event.kind === "message.removed") for (const id of (event.data as { ids: string[] }).ids) view.messages.delete(id);
			else if (event.kind === "meta") view.busy = (event.data as { busy: boolean }).busy;
		}
	};
	const live = new LiveClient({
		openSocket: () => {
			let ws: Awaited<ReturnType<typeof socketRequest>>["webSocket"] = null;
			let closed = false;
			const socket: LiveSocket = { onopen: null, onmessage: null, onclose: null, send: (data) => ws?.send(data), close: () => ws?.close(1000) };
			const close = (code: number) => {
				if (closed) return;
				closed = true;
				socket.onclose?.({ code });
			};
			void (async () => {
				await until("the device to be online", () => online, 120_000);
				const response = await socketRequest(chat.scope, person.token);
				ws = response.webSocket;
				if (!ws) return close(1006);
				ws.accept();
				ws.addEventListener("message", (event) => !closed && socket.onmessage?.({ data: event.data }));
				ws.addEventListener("close", (event) => close(event.code));
				drop = () => {
					ws?.close(1000);
					close(1006);
				};
				socket.onopen?.();
			})().catch(() => close(1006));
			return socket;
		},
		loadSnapshot: async () => {
			const page = await value(rpc<FamilySnapshot>(chat.scope, "snapshot", person.caller, chat.id));
			view.snapshots++;
			view.messages = new Map(page.messages.map((message) => [message.id, message as unknown as Message]));
			view.busy = page.busy;
			return { liveCursor: page.liveCursor };
		},
		onUpdate: apply,
		onUnauthorized: () => void (view.unauthorized = true),
	});
	live.follow([`chat:${chat.id}`]);
	return {
		view,
		live,
		said: () => [...view.messages.values()].filter((message) => message.role === "assistant").map((message) => message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")),
		connected: () => until("the socket to follow", () => live.status === "live"),
		disconnect: () => {
			online = false;
			drop?.();
		},
		reconnect: () => void (online = true),
		stop: () => live.stop(),
	};
}

async function newPerson(username: string): Promise<Person> {
	const account = await app.identity.register({ username, trusted: true });
	await app.agents.adoptDefault({ kind: "user", ownerId: account.ownerId, role: account.role, sessionId: "setup" } as never);
	const home = (await pool.query("SELECT partition_id FROM pim_app.partitions WHERE owner_id = $1 AND home", [account.ownerId])).rows[0].partition_id as string;
	return { ...(await signIn(account.ownerId)), home };
}

async function signIn(ownerId: string): Promise<{ caller: FamilyCaller; token: string }> {
	const token = await app.identity.createSession(ownerId);
	return { token, caller: (await app.identity.authenticate(token)) as FamilyCaller };
}

/** A chat as the application makes it, in a family of its own or in the owner's home partition; its runtime conversation is the object's to make. */
async function newChat(person: Person, kind: "home" | "family" = "family"): Promise<Chat> {
	const ownerId = person.caller.ownerId;
	const id = kind === "home" ? await app.db.owner(ownerId, (tx) => createChat(tx, ownerId, {}, person.home)) : await app.conversations.create(person.caller, {});
	const partitionId = (await pool.query("SELECT partition_id FROM pim_app.conversations WHERE public_chat_id = $1", [id])).rows[0].partition_id as string;
	return { id, scope: { ownerId, partitionId, kind } };
}

const create = async (chat: Chat, person: Person) => value(rpc(chat.scope, "create", person.caller, { commandId: `create:${chat.id}`, publicChatId: chat.id }));
const say = (chat: Chat, person: Person, content: string, commandId: string = randomUUID()) => rpc<{ state: string; duplicate: boolean }>(chat.scope, "submit", person.caller, { commandId, publicChatId: chat.id, content });
const turnFor = (text: string, after = 0) => until(`the model to be asked about ${text}`, () => model.turns.slice(after).find((turn) => turn.lastUser.includes(text)));
const snapshot = (chat: Chat, person: Person) => value(rpc<FamilySnapshot>(chat.scope, "snapshot", person.caller, chat.id));
const answers = async (chat: Chat, person: Person) => (await snapshot(chat, person)).messages.filter((message) => message.role === "assistant" && !message.partial).map((message) => message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""));
const answered = (chat: Chat, person: Person, text: string) => until(`the answer ${text}`, async () => (await answers(chat, person)).includes(text));
const idle = (chat: Chat) => until("the object to let go", async () => {
	const status = await value(rpc<{ open: boolean; alarm: number | null }>(chat.scope, "status"));
	return !status.open && status.alarm === null;
});

(adminUrl ? describe : describe.skip)("ConversationFamilyDO in workerd", () => {
	beforeAll(async () => {
		const client = new pg.Client({ connectionString: adminUrl });
		await client.connect();
		await client.query(`CREATE DATABASE ${database}`);
		await client.end();
		const url = new URL(adminUrl!);
		url.pathname = `/${database}`;
		pool = new pg.Pool({ connectionString: url.toString(), max: 4 }).on("error", () => {});
		await migrateAll(pool);
		// The test's own reads and set-up go to PostgreSQL directly; only the Worker goes through the proxy.
		app = new App(new Db(pool), new S3ObjectStore("unused", { endpoint: "http://127.0.0.1:1", region: "us-east-1", credentials: { accessKeyId: "unused", secretAccessKey: "unused" } }));
		proxy = new PostgresProxy(url.toString());
		databaseUrl = await proxy.start();
		await sandboxd.start();
		people.ada = await newPerson("ada");
		people.bo = await newPerson("bob");
		({ dir } = await buildWorker());
		bundle = await readFile(`${dir}/index.js`, "utf8");
		expect((await readdir(dir)).some((file) => file.endsWith(".wasm"))).toBe(false);
		persist = await mkdtemp(join(tmpdir(), "pim-family-"));
		await start();
	}, 300_000);

	afterAll(async () => {
		console.log("measured", JSON.stringify(measured));
		await mf?.dispose();
		await sandboxd.stop();
		await proxy?.stop();
		await pool?.end();
		const client = new pg.Client({ connectionString: adminUrl });
		await client.connect();
		await client.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
		await client.end();
		if (persist) await rm(persist, { recursive: true, force: true });
	});

	let first: Chat;

	it("creates a chat once, finds it through the directory, and keeps PostgreSQL's Runner off it", async () => {
		const ada = people.ada!;
		first = await newChat(ada);
		const before = proxy.statements;
		const started = Date.now();
		await create(first, ada);
		measured.createMs = Date.now() - started;
		measured.createStatements = proxy.statements - before;
		const again = await value(rpc<{ duplicate: boolean; state: string }>(first.scope, "create", ada.caller, { commandId: `create:${first.id}`, publicChatId: first.id }));
		expect(again).toMatchObject({ duplicate: true, state: "done" });
		const directory = await pool.query("SELECT partition_id, conversation_id FROM pim_runtime.conversation_partitions WHERE owner_id = $1 AND public_chat_id = $2", [first.scope.ownerId, first.id]);
		expect(directory.rows).toHaveLength(1);
		expect(directory.rows[0].partition_id).toBe(first.scope.partitionId);
		const partition = await pool.query("SELECT holder_id, lease_expires_at > now() + interval '100 years' AS held FROM pim_runtime.partitions WHERE owner_id = $1 AND partition_id = $2", [first.scope.ownerId, first.scope.partitionId]);
		expect(partition.rows).toEqual([{ holder_id: "do:family", held: true }]);
		expect((await pool.query("SELECT 1 FROM pim_runtime.due_work WHERE partition_id = $1", [first.scope.partitionId])).rows).toEqual([]);
		// The runtime's own tables hold nothing of it: the object is its only writer.
		expect((await pool.query("SELECT 1 FROM pim_runtime.conversations WHERE partition_id = $1", [first.scope.partitionId])).rows).toEqual([]);

		// A partition PostgreSQL already holds is not taken over.
		const kept = await newChat(ada);
		await pool.query("INSERT INTO pim_runtime.partitions (owner_id, partition_id, kind) VALUES ($1, $2, 'family')", [kept.scope.ownerId, kept.scope.partitionId]);
		expect(await rpc(kept.scope, "create", ada.caller, { commandId: `create:${kept.id}`, publicChatId: kept.id })).toMatchObject({ ok: false, code: "partition_in_postgres" });
		expect((await pool.query("SELECT holder_id FROM pim_runtime.partitions WHERE partition_id = $1", [kept.scope.partitionId])).rows).toEqual([{ holder_id: null }]);
		// Nothing was stored for it, so nothing wakes to try again.
		expect(await value(rpc<{ alarm: number | null }>(kept.scope, "status"))).toMatchObject({ alarm: null, pendingCommands: 0 });
	});

	it("streams to one device, resumes it on another, lets that one interrupt, and replays what the first missed", async () => {
		const ada = people.ada!;
		const laptop = follow(first, ada);
		await laptop.connected();
		const asked = model.turns.length;
		const commandId = randomUUID();
		const started = Date.now();
		expect(await value(say(first, ada, "tell me a story", commandId))).toMatchObject({ state: "done", duplicate: false });
		const turn = await turnFor("tell me a story", asked);
		turn.write("Once ");
		await until("the first words", () => laptop.said().includes("Once "));
		measured.firstPartialMs = Date.now() - started;
		expect(await value(say(first, ada, "tell me a story", commandId))).toMatchObject({ duplicate: true });
		expect(await say(first, ada, "another thing", commandId)).toMatchObject({ ok: false, code: "command_id_reused" });
		laptop.disconnect();
		turn.write("upon ");

		const phone = follow(first, await signIn(first.scope.ownerId).then((session) => ({ ...ada, ...session })));
		await until("the other device to catch up", () => phone.said().includes("Once upon "));
		expect(phone.view.busy).toBe(true);
		turn.write("a time");
		await until("the next words", () => phone.said().includes("Once upon a time"));

		// Another family goes on while this one is mid-answer.
		const second = await newChat(ada);
		await create(second, ada);
		const other = model.turns.length;
		await value(say(second, ada, "and meanwhile"));
		(await turnFor("and meanwhile", other)).finish("meanwhile done");
		await answered(second, ada, "meanwhile done");

		await value(rpc(first.scope, "interrupt", ada.caller, { commandId: randomUUID(), publicChatId: first.id }));
		await until("the run to stop", () => !phone.view.busy);
		turn.write(" that never ends");
		laptop.reconnect();
		// `uiState` is the snapshot's own, and this chat has none.
		const shown = (view: typeof laptop.view) => JSON.stringify([...view.messages.values()].map(({ id, role, partial, parts }) => ({ id, role, partial, parts })));
		await until("the first device to catch up", () => !laptop.view.busy && shown(laptop.view) === shown(phone.view));
		// From its cursor: no second snapshot, and nothing of the stopped run is still being written.
		expect(laptop.view.snapshots).toBe(1);
		expect([...laptop.view.messages.values()].some((message) => message.partial)).toBe(false);
		expect(model.turns.length).toBe(other + 1);
		laptop.stop();
		phone.stop();
	});

	it("still reaches a socket after the object has slept", async () => {
		const ada = people.ada!;
		const device = follow(first, ada);
		await device.connected();
		await idle(first);
		// Past the idle time after which workerd hibernates an object, keeping its sockets.
		await wait(12_000);
		const asked = model.turns.length;
		await value(say(first, ada, "after a sleep"));
		(await turnFor("after a sleep", asked)).finish("still heard");
		await until("the answer on the same socket", () => device.said().includes("still heard"));
		expect(device.view.snapshots).toBe(1);
		device.stop();
	});

	it("answers a message after the object was restarted mid-answer, with no client there, and never takes it twice", async () => {
		const ada = people.ada!;
		const commandId = randomUUID();
		const asked = model.turns.length;
		await value(say(first, ada, "survive a restart", commandId));
		(await turnFor("survive a restart", asked)).write("half an ");
		await until("the partial to be stored", async () => (await snapshot(first, ada)).messages.some((message) => message.partial));
		const restarted = Date.now();
		await start();
		// Nothing is asked of the object: its alarm opens it, and the model is asked again.
		const retry = await until("the model to be asked again", () => model.turns[asked + 1]);
		measured.recoveredAfterMs = Date.now() - restarted;
		expect(retry.lastUser).toContain("survive a restart");
		retry.finish("whole answer");
		await answered(first, ada, "whole answer");
		expect(await value(say(first, ada, "survive a restart", commandId))).toMatchObject({ duplicate: true, state: "done" });
		await idle(first);
		expect(model.turns.length).toBe(asked + 2);
		expect((await snapshot(first, ada)).messages.filter((message) => message.role === "user" && JSON.stringify(message.parts).includes("survive a restart"))).toHaveLength(1);
	});

	it("waits for approval across a restart, and does not send an effect again when its outcome is unknown", async () => {
		const ada = people.ada!;
		// The person has `http_request` ask first.
		await pool.query("INSERT INTO pim_app.tool_permissions (owner_id, app, tool, permission) VALUES ($1, '', 'http_request', 'ask')", [ada.caller.ownerId]);
		const chat = await newChat(ada);
		await create(chat, ada);
		const asked = model.turns.length;
		await value(say(chat, ada, "charge the card"));
		(await turnFor("charge the card", asked)).call("codemode", { code: 'const r = await tools.http_request({ method: "POST", url: "http://effects.example.com/charge", body: "42" }); text(typeof r === "string" ? r : JSON.stringify(r));' });
		const approval = await until("the approval", async () => (await pool.query("SELECT id FROM pim_app.approvals WHERE public_chat_id = $1 AND state = 'waiting'", [chat.id])).rows[0]?.id as string | undefined);
		await idle(chat);
		expect(service.requests).toEqual([]);
		expect(await rpc(chat.scope, "decide", ada.caller, { approvalId: approval })).toMatchObject({ ok: false, code: "approval_waiting" });
		await start();
		await app.approvals.decide(ada.caller, approval, true);
		await value(rpc(chat.scope, "decide", ada.caller, { approvalId: approval }));
		await until("the effect", () => service.requests.length > 0);
		await value(rpc(chat.scope, "decide", ada.caller, { approvalId: approval }));
		// The object dies while the other service has the request and has not answered.
		await start();
		const after = await until("the model to hear what became of it", () => model.turns.slice(asked + 1).find((turn) => turn.toolResult !== undefined));
		expect(after.toolResult).toMatch(/not sent again|not known|interrupted/i);
		after.finish("I could not confirm the charge.");
		await answered(chat, ada, "I could not confirm the charge.");
		expect(service.requests).toHaveLength(1);
		expect(service.requests[0]).toMatchObject({ method: "POST", body: "42" });
		await idle(chat);

		// Stopping a chat withdraws what it waits on, and nothing is sent.
		const again = model.turns.length;
		await value(say(chat, ada, "charge it once more"));
		(await turnFor("charge it once more", again)).call("codemode", { code: 'await tools.http_request({ method: "POST", url: "http://effects.example.com/charge", body: "43" });' });
		const second = await until("the second approval", async () => (await pool.query("SELECT id FROM pim_app.approvals WHERE public_chat_id = $1 AND state = 'waiting'", [chat.id])).rows[0]?.id as string | undefined);
		await idle(chat);
		await value(rpc(chat.scope, "interrupt", ada.caller, { commandId: randomUUID(), publicChatId: chat.id }));
		await idle(chat);
		expect((await pool.query("SELECT state FROM pim_app.approvals WHERE id = $1", [second])).rows).toEqual([{ state: "denied" }]);
		expect((await snapshot(chat, ada)).busy).toBe(false);
		expect(service.requests).toHaveLength(1);
	});

	it("goes on answering and streaming while PostgreSQL is unreachable, and keeps what has to reach it", async () => {
		const ada = people.ada!;
		const device = follow(first, ada);
		await device.connected();
		const asked = model.turns.length;
		await value(say(first, ada, "the database goes away"));
		const turn = await turnFor("the database goes away", asked);
		turn.write("still ");
		await until("the first words", () => device.said().includes("still "));
		proxy.down(true);
		turn.write("here");
		await until("words with PostgreSQL gone", () => device.said().includes("still here"));
		turn.finish();
		await until("the answer to settle", () => !device.view.busy);
		proxy.down(false);
		await answered(first, ada, "still here");
		const outbox = await value(rpc<Outbox>(first.scope, "outbox", { limit: 1_000 }));
		expect(outbox.commits.map((commit) => commit.seq)).toEqual(outbox.commits.map((_, index) => index + 1));
		// Streamed steps are marked there, not copied with the answer so far.
		const marked = outbox.commits.filter((commit) => commit.progress !== undefined);
		expect(marked.length).toBeGreaterThan(0);
		expect(marked.every((commit) => commit.changes.length === 0)).toBe(true);
		expect(JSON.stringify(marked)).not.toContain("still");
		device.stop();

		// A chat whose directory write fails is accepted, and the alarm finishes it with no one asking.
		const chat = await newChat(ada);
		proxy.failOn = "pim_runtime.conversation_partitions (";
		const made = await value(rpc<{ state: string }>(chat.scope, "create", ada.caller, { commandId: `create:${chat.id}`, publicChatId: chat.id }));
		expect(made.state).toBe("accepted");
		const listed = async () => (await pool.query("SELECT 1 FROM pim_runtime.conversation_partitions WHERE public_chat_id = $1", [chat.id])).rows.length;
		expect(await listed()).toBe(0);
		proxy.failOn = undefined;
		await until("the directory entry", async () => (await listed()) === 1);
		await idle(chat);
		expect(await value(rpc<{ duplicate: boolean }>(chat.scope, "create", ada.caller, { commandId: `create:${chat.id}`, publicChatId: chat.id }))).toMatchObject({ duplicate: true, state: "done" });
	});

	it("routes the home partition to conversation 1 and keeps one id sequence across an owner's objects", async () => {
		const ada = people.ada!;
		const home = await newChat(ada, "home");
		expect(await rpc({ ...home.scope, kind: "family" }, "create", ada.caller, { commandId: "wrong-kind", publicChatId: home.id })).toMatchObject({ ok: false, status: 400 });
		await create(home, ada);
		const rows = (await pool.query("SELECT conversation_id, partition_id, public_chat_id FROM pim_runtime.conversation_partitions WHERE owner_id = $1 ORDER BY conversation_id", [ada.caller.ownerId])).rows;
		expect(rows.find((row) => Number(row.conversation_id) === 1)?.partition_id).toBe(ada.home);
		expect(rows.find((row) => row.public_chat_id === home.id)?.partition_id).toBe(ada.home);
		expect(new Set(rows.map((row) => String(row.conversation_id))).size).toBe(rows.length);
		const asked = model.turns.length;
		await value(say(home, ada, "hello from home"));
		(await turnFor("hello from home", asked)).finish("home answers");
		await answered(home, ada, "home answers");
		const ids = async (chat: Chat) => (await snapshot(chat, ada)).messages.map((message) => message.id);
		const firstIds = new Set(await ids(first));
		expect((await ids(home)).filter((id) => firstIds.has(id))).toEqual([]);
	});

	it("measures a plain turn", async () => {
		const ada = people.ada!;
		const asked = model.turns.length;
		const before = proxy.statements;
		const started = Date.now();
		await value(say(first, ada, "a plain turn"));
		(await turnFor("a plain turn", asked)).finish("plain");
		await idle(first);
		measured.plainTurnMs = Date.now() - started;
		measured.plainTurnStatements = proxy.statements - before;
		await answered(first, ada, "plain");
	});

	it("marks only the finished reply as the agent's words to the person, as the Runner does", async () => {
		const ada = people.ada!;
		const chat = await newChat(ada);
		await create(chat, ada);
		const device = follow(chat, ada);
		await device.connected();
		const seen = () => [...device.view.messages.values()] as unknown as (TranscriptMessage & { partial: boolean })[];
		const asked = model.turns.length;
		await value(say(chat, ada, "look it up"));
		const first = await turnFor("look it up", asked);
		first.think("private-thought");
		first.write("private-narration");
		first.call("codemode", { code: 'text("private-" + "output");' });
		const second = await until("the tool's result to reach the model", () => model.turns.slice(asked + 1).find((turn) => turn.toolResult !== undefined));
		second.write("public-");
		await until("the answer as it streams", () => seen().find((message) => message.partial && JSON.stringify(message.parts).includes("public-")));
		expect(seen().filter((message) => message.partial && message.directReply !== undefined)).toEqual([]);
		second.finish("reply");
		await answered(chat, ada, "public-reply");
		await idle(chat);
		await until("the run to be shown over", () => !device.view.busy);

		// What a person is told, from the snapshot, the live events and the entries an export reads: the reply and nothing else.
		const page = (await snapshot(chat, ada)).messages as unknown as TranscriptMessage[];
		for (const shown of [page, seen()]) {
			// The rest is there to be told apart.
			for (const text of ["private-thought", "private-narration", "private-output"]) expect(JSON.stringify(shown)).toContain(text);
			expect(shown.flatMap((message) => replyOfProjected(message) ?? [])).toEqual(["public-reply"]);
			expect(shown.find((message) => replyOfProjected(message) !== undefined)?.directReply).toBe(true);
			expect(shown.filter((message) => message.role !== "assistant" && message.directReply !== undefined)).toEqual([]);
		}
		const { commits } = await value(rpc<{ commits: { changes: { type: string; record: { model?: Parameters<typeof replyOfMessage>[0][] } }[] }[] }>(chat.scope, "outbox", { limit: 1_000 }));
		const entries = commits.flatMap((commit) => commit.changes).filter((change) => change.type === "entry");
		expect(entries.flatMap((entry) => replyOfMessage(entry.record.model?.[0]) ?? [])).toEqual(["public-reply"]);
		expect(entries.filter((entry) => entry.record.model?.[0]?.role !== "assistant" && entry.record.model?.[0]?.directReply !== undefined)).toEqual([]);
		device.stop();
	});

	it("keeps a picture in the object store, not in the object's database", async () => {
		const ada = people.ada!;
		const bytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("not much of a picture")]);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const data = bytes.toString("base64");
		const asked = model.turns.length;
		await value(rpc(first.scope, "submit", ada.caller, { commandId: randomUUID(), publicChatId: first.id, content: [{ type: "text", text: "look at this" }, { type: "image", data, mimeType: "image/png" }] }));
		(await turnFor("look at this", asked)).finish("seen");
		await answered(first, ada, "seen");
		const media = await mf.getR2Bucket("OBJECTS", "pim");
		expect(await media.head(`owners/${first.scope.ownerId}/media/${sha256}`)).toMatchObject({ size: bytes.length });
		for (const kept of [await value(rpc<Outbox>(first.scope, "outbox", { limit: 1_000 })), await snapshot(first, ada)]) {
			expect(JSON.stringify(kept)).not.toContain(data);
			expect(JSON.stringify(kept)).toContain(sha256);
		}
	});

	it("reconciles a commit it could not confirm, by its id, and does not submit its message again", async () => {
		const ada = people.ada!;
		await idle(first);
		await value(rpc(first.scope, "loseNextSubmissionConfirm"));
		const asked = model.turns.length;
		const commandId = randomUUID();
		expect(await value(say(first, ada, "was it kept", commandId))).toMatchObject({ state: "accepted" });
		(await turnFor("was it kept", asked)).finish("kept once");
		await answered(first, ada, "kept once");
		await idle(first);
		expect(logged).toMatch(/family reconciled \{"batchId":"[0-9a-f-]{36}","seq":\d+,"committed":true\}/);
		expect(model.turns.length).toBe(asked + 1);
		expect((await snapshot(first, ada)).messages.filter((message) => message.role === "user" && JSON.stringify(message.parts).includes("was it kept"))).toHaveLength(1);
		expect(await value(say(first, ada, "was it kept", commandId))).toMatchObject({ duplicate: true, state: "done" });
	});

	it("keeps the outbox until it is acknowledged, then trims it a page per wake with no one asking, across a restart", async () => {
		const ada = people.ada!;
		await idle(first);
		// Everything since the first commit is still there, through every restart above.
		const held = await value(rpc<Outbox>(first.scope, "outbox", { limit: 1_000 }));
		expect(held.commits[0]!.seq).toBe(1);
		expect(held.more).toBe(false);
		const latest = held.commits.at(-1)!.seq;
		const page = await value(rpc<Outbox>(first.scope, "outbox", { limit: 2 }));
		expect(page).toMatchObject({ more: true, commits: [{ seq: 1 }, { seq: 2 }] });
		expect(await rpc(first.scope, "trimOutbox", latest + 1)).toMatchObject({ ok: false, status: 400 });

		const through = latest - 3;
		const before = proxy.statements;
		expect(await value(rpc(first.scope, "trimOutbox", through, { limit: 1 }))).toEqual({ trimmedThrough: 1, done: false });
		await start();
		// The restart landed in the middle of the trim: the acknowledgement and the alarm are what finish it.
		expect(await value(rpc(first.scope, "status"))).toMatchObject({ open: false, trimPending: true });
		await until("the alarm to finish the trim", async () => !(await value(rpc<{ trimPending: boolean }>(first.scope, "status"))).trimPending);
		await idle(first);
		expect(proxy.statements).toBe(before);
		measured.trimmedCommits = through;
		expect((await value(rpc<Outbox>(first.scope, "outbox", {}))).commits.map((commit) => commit.seq)).toEqual([through + 1, through + 2, through + 3]);
		expect(await rpc(first.scope, "outbox", { after: 1 })).toMatchObject({ ok: false, code: "outbox_trimmed" });
		// Every alarm the object armed, through all of the above, was for later than the moment it was armed in.
		expect(logged).not.toContain("alarm not in the future");
		// The transcript and the chat go on as before.
		const asked = model.turns.length;
		await value(say(first, ada, "after the trim"));
		(await turnFor("after the trim", asked)).finish("unharmed");
		await answered(first, ada, "unharmed");
	});

	it("serves no one but the owner, and drops a socket whose sign-in ended", async () => {
		const ada = people.ada!;
		const bo = people.bo!;
		expect(await rpc(first.scope, "snapshot", bo.caller, first.id)).toMatchObject({ ok: false, status: 403, code: "wrong_owner" });
		expect(await say(first, bo, "let me in")).toMatchObject({ ok: false, status: 403 });
		expect(await rpc(first.scope, "snapshot", { ...ada.caller, sessionId: "made-up" }, first.id)).toMatchObject({ ok: false, status: 401 });
		// The same partition id under bo's own name is another object, and ada's chat is not bo's.
		const borrowed: FamilyScope = { ownerId: bo.caller.ownerId, partitionId: first.scope.partitionId, kind: "family" };
		expect(await rpc(borrowed, "create", bo.caller, { commandId: "borrow", publicChatId: first.id })).toMatchObject({ ok: false, status: 404 });
		expect((await pool.query("SELECT 1 FROM pim_runtime.partitions WHERE owner_id = $1 AND partition_id = $2", [bo.caller.ownerId, first.scope.partitionId])).rows).toEqual([]);
		expect((await socketRequest(first.scope, undefined)).status).toBe(401);
		expect((await socketRequest(first.scope, bo.token)).status).toBe(403);
		// Nothing of the Worker's public surface reaches a family.
		const gateway = await mf.getWorker("pim");
		expect((await gateway.fetch(`http://localhost/internal/family?name=family:${first.scope.ownerId}:${first.scope.partitionId}`)).status).not.toBe(200);

		const session = await signIn(first.scope.ownerId);
		const device = follow(first, { ...ada, ...session });
		await device.connected();
		await app.identity.revokeSession(first.scope.ownerId, (session.caller as { sessionId: string }).sessionId);
		await wait(5_500);
		const events = device.view.events;
		const asked = model.turns.length;
		await value(say(first, ada, "after the sign-out"));
		(await turnFor("after the sign-out", asked)).finish("only for those signed in");
		await answered(first, ada, "only for those signed in");
		await until("the socket to be closed", () => device.view.unauthorized);
		expect(device.view.events).toBe(events);
	});
});
