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
import { isDeepStrictEqual } from "node:util";
import { App } from "@pim/app/app";
import { createChat, createFork } from "@pim/app/conversations";
import { Db } from "@pim/app/db";
import { Db as RuntimeDb } from "@pim/runtime/db";
import { PartitionInbox } from "@pim/runtime/signals";
import { S3ObjectStore } from "@pim/app/objects";
import { migrateAll } from "@pim/server/migrate";
import { LiveClient, type LiveSocket, type LiveUpdate } from "@pim/shared/live-client";
import { replyOfMessage, replyOfProjected, type TranscriptMessage } from "@pim/shared/transcript";
import { Miniflare, Response } from "miniflare";
import pg from "pg";
import { afterEach, afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockSandboxd } from "../../server/test/support/mock-sandboxd.ts";
import type { FamilyCaller, FamilyReply, FamilyScope, FamilySnapshot } from "../src/do/family.ts";
import { MaintenanceDO } from "../src/do/maintenance.ts";
import { closeWorkerPools } from "../src/env.ts";
import { buildWorker, compatibilityDate } from "./support/build.ts";
import { FakeDOContext } from "./support/fakes.ts";
import { LOSSY_ENTRY, PostgresProxy, proxySocket, StandInModel, StandInService } from "./support/family.ts";

const adminUrl = process.env.PIM_WORKERD_E2E_DATABASE_URL ?? process.env.PIM_V2_PG_URL;
if (!adminUrl && process.env.PIM_WORKERD_E2E_REQUIRED) throw new Error("a PostgreSQL URL is required here (PIM_WORKERD_E2E_REQUIRED is set)");
/** The database of the suite that is running. */
let database = "";

const DRIVER = `export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		// To the Gate as a browser sends it, with the Host the page was opened at. Miniflare would put its own address there.
		if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/") || url.pathname === "/internal/runner-status") {
			const forwarded = new Request(request);
			forwarded.headers.set("host", url.host);
			// As the proxy in front of a deployment does; a Worker with no ingress secret ignores it.
			forwarded.headers.set("x-pim-ingress-secret", "proxy-secret");
			return env.PIM.fetch(forwarded);
		}
		if (url.pathname === "/maintenance") return env.MAINTENANCE.getByName("maintenance").fetch("http://pim/run", { method: "POST" });
		const space = url.searchParams.get("space") === "index" ? env.USER_INDEX : env.FAMILY;
		const stub = space.getByName(url.searchParams.get("name"));
		if (request.headers.get("upgrade") === "websocket") return stub.fetch(request);
		const { method, args } = await request.json();
		// Asked of the index directly, a search vouches for everything it holds.
		const all = space === env.USER_INDEX && method === "search" ? [...args, async (candidates) => candidates] : args;
		try { return Response.json((await Reflect.apply(stub[method], stub, all)) ?? null); } catch (error) { return Response.json({ thrown: error.message }, { status: 500 }); }
	},
};`;

type Person = { caller: FamilyCaller; token: string; home: string };
type Chat = { id: string; scope: FamilyScope };
type Outbox = { commits: { seq: number; changes: unknown[]; progress?: unknown[] }[]; more: boolean };
type Message = { id: string; role: string; partial: boolean; parts: { type: string; text?: string }[] };

const model = new StandInModel();
const service = new StandInService();
let sandboxd: MockSandboxd;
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
/** Variables the suite that is running adds to the Worker's own. */
let variables: Record<string, string> = {};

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

/** A fresh workerd over the same Durable Object files: what a restart or an eviction leaves. With `search`, the index and its queue are bound. */
async function start({ search = false, families = true } = {}): Promise<void> {
	await mf?.dispose();
	const sandboxdUrl = `ws://127.0.0.1:${sandboxd.port}`;
	mf = new Miniflare({
		durableObjectsPersist: persist,
		handleRuntimeStdio: (stdout: Readable, stderr: Readable) => {
			for (const stream of [stdout, stderr]) stream.on("data", (chunk: Buffer) => { logged += chunk.toString(); if (process.env.WLOG) process.stdout.write(chunk); });
		},
		workers: [
			{
				name: "driver",
				modules: true,
				script: DRIVER,
				compatibilityDate,
				serviceBindings: { PIM: "pim" },
				durableObjects: { ...(families ? { FAMILY: { className: "ConversationFamilyDO", scriptName: "pim" } } : {}), USER_INDEX: { className: "UserIndexDO", scriptName: "pim" }, MAINTENANCE: { className: "MaintenanceDO", scriptName: "pim" } },
			},
			{
				name: "pim",
				modules: [
					{ type: "ESModule", path: `${dir}/entry.js`, contents: LOSSY_ENTRY },
					{ type: "ESModule", path: `${dir}/index.js`, contents: bundle },
				],
				modulesRoot: dir,
				compatibilityDate,
				compatibilityFlags: ["nodejs_compat"],
				// Without `families` this is the Worker as it was before conversation families: what a rollback runs.
				durableObjects: { ...(families ? { FAMILY: { className: "ConversationFamilyDO", useSQLite: true } } : {}), LIVE_RELAY: { className: "LiveRelayDO", useSQLite: true }, MAINTENANCE: { className: "MaintenanceDO", useSQLite: true }, RUNNER: { className: "RunnerDO", useSQLite: true }, ...(search ? { USER_INDEX: { className: "UserIndexDO", useSQLite: true } } : {}) },
				...(search ? { queueProducers: { SEARCH_QUEUE: "pim-search" }, queueConsumers: { "pim-search": { maxBatchSize: 10, maxBatchTimeout: 0.05, maxRetries: 5 } } } : {}),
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
					...variables,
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

/** Waits until PostgreSQL has heard nothing for a while: no Runner or maintenance drain is under way. */
async function quiet(forMs = 2_000): Promise<void> {
	let seen = proxy.statements;
	let since = Date.now();
	await until("PostgreSQL to fall quiet", () => {
		if (proxy.statements !== seen) [seen, since] = [proxy.statements, Date.now()];
		return Date.now() - since >= forMs;
	}, 90_000);
}

async function administer(...statements: string[]): Promise<void> {
	const client = new pg.Client({ connectionString: adminUrl });
	await client.connect();
	for (const statement of statements) await client.query(statement);
	await client.end();
}

/**
 * A new migrated database, a PostgreSQL proxy and a fresh workerd. With `asLogin`, the Worker connects as a deployment's login does, a member of the process roles
 * that row-level security binds, rather than as the administrator.
 */
async function setUp({ search = false, asLogin = false, bindings = {} as Record<string, string> } = {}): Promise<void> {
	variables = bindings;
	database = `pim_family_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
	await administer(`CREATE DATABASE ${database}`);
	const url = new URL(adminUrl!);
	url.pathname = `/${database}`;
	pool = new pg.Pool({ connectionString: url.toString(), max: 4 }).on("error", () => {});
	await migrateAll(pool);
	// The test's own reads and set-up go to PostgreSQL directly; only the Worker goes through the proxy.
	app = new App(new Db(pool), new S3ObjectStore("unused", { endpoint: "http://127.0.0.1:1", region: "us-east-1", credentials: { accessKeyId: "unused", secretAccessKey: "unused" } }));
	if (asLogin) {
		await administer(`CREATE ROLE ${database}_login LOGIN PASSWORD 'pim' NOSUPERUSER NOBYPASSRLS IN ROLE pim_gate, pim_runtime, pim_live, pim_forge, pim_maintenance`);
		url.username = `${database}_login`;
		url.password = "pim";
	}
	proxy = new PostgresProxy(url.toString());
	databaseUrl = await proxy.start();
	sandboxd = new MockSandboxd();
	await sandboxd.start();
	people.ada = await newPerson("ada");
	people.bo = await newPerson("bob");
	({ dir } = await buildWorker());
	bundle = await readFile(`${dir}/index.js`, "utf8");
	expect((await readdir(dir)).some((file) => file.endsWith(".wasm"))).toBe(false);
	persist = await mkdtemp(join(tmpdir(), "pim-family-"));
	await start({ search });
}

async function tearDown(): Promise<void> {
	await mf?.dispose();
	mf = undefined as never;
	await sandboxd?.stop();
	await proxy?.stop();
	await pool?.end();
	await administer(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`, `DROP ROLE IF EXISTS ${database}_login`);
	if (persist) await rm(persist, { recursive: true, force: true });
}

(adminUrl ? describe : describe.skip)("ConversationFamilyDO in workerd", () => {
	beforeAll(() => setUp(), 300_000);
	afterAll(async () => {
		console.log("measured", JSON.stringify(measured));
		await tearDown();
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
		// The Runner a finished turn woke may still be draining.
		await quiet();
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

// ---- the same object with its search export: a deployment's login, the real index and the real queue ----

type Hit = { chatId: string; messageId?: string; title: string; snippet?: string; archived: boolean };
type Found = { hits: Hit[]; index: { complete: boolean; families: number; behind: Record<string, number>; unindexedChats: number; changesPending: boolean } };
type SearchState = { status: string; logBytes: number; recovery: unknown; awaitingMetadata: number };

/** A request to the Gate itself, as the web app makes it. */
async function gate<T = unknown>(person: Person, method: string, path: string, body?: unknown, origin = "http://localhost"): Promise<{ status: number; body: T }> {
	const response = await mf.dispatchFetch(`http://localhost${path}`, {
		method,
		headers: { cookie: `pim_session=${person.token}`, origin, "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const text = await response.text();
	return { status: response.status, body: (text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text) as T };
}

const search = async (person: Person, query: string): Promise<Found> => {
	const answer = await gate<Found>(person, "GET", `/api/search?q=${encodeURIComponent(query)}`);
	expect(answer.status).toBe(200);
	return answer.body;
};
const found = (person: Person, query: string, check: (result: Found) => unknown, timeoutMs = 60_000) =>
	until(`search for ${query}`, async () => {
		const result = await search(person, query);
		return check(result) ? result : undefined;
	}, timeoutMs);

/** What the index holds, whether or not anyone may still be shown it. */
async function indexed(ownerId: string, query: string): Promise<Hit[]> {
	const response = await mf.dispatchFetch(`http://localhost/?space=index&name=search:${ownerId}`, { method: "POST", body: JSON.stringify({ method: "search", args: [ownerId, { query }] }) });
	return ((await response.json()) as { hits?: Hit[] }).hits ?? [];
}

async function fault(name: "indexDown" | "queueLost" | "familyDown" | "wakeLost" | "runnerHang" | "familyHang", on: boolean | string): Promise<void> {
	await (await mf.getWorker("pim")).fetch(`http://localhost/__fault?name=${name}&on=${typeof on === "string" ? on : on ? 1 : 0}`);
}

const searchState = async (chat: Chat) => (await value(rpc<{ search: SearchState | null }>(chat.scope, "status"))).search;
const exported = (chat: Chat) => until("the family's export to settle", async () => {
	const state = await searchState(chat);
	return state?.status === "ok" && state.logBytes === 0;
}, 90_000);

/** A chat made, asked and answered. */
async function talk(person: Person, chat: Chat, text: string, reply: string): Promise<void> {
	const asked = model.turns.length;
	await value(say(chat, person, text));
	(await turnFor(text, asked)).finish(reply);
	await answered(chat, person, reply);
}

/** A fork the application made of a chat, at one of its messages, as the Gate would before it asks the object to start it. */
async function forkOf(person: Person, chat: Chat, at: string): Promise<Chat> {
	const id = await app.db.owner(person.caller.ownerId, (tx) => createFork(tx, person.caller.ownerId, chat.id, randomUUID()));
	const fork = { id, scope: chat.scope };
	await value(rpc(chat.scope, "fork", person.caller, { commandId: `fork:${id}`, publicChatId: id, from: chat.id, at }));
	return fork;
}

(adminUrl ? describe : describe.skip)("conversation families and search in workerd", () => {
	beforeAll(() => setUp({ search: true, asLogin: true }), 300_000);
	afterAll(tearDown);

	let tide: Chat;
	let fork: Chat;

	it("starts an answer on one device, resumes it on another mid-generation, interrupts it there, and forks the chat", { timeout: 90_000 }, async () => {
		const ada = people.ada!;
		tide = await newChat(ada);
		await create(tide, ada);
		const laptop = follow(tide, ada);
		await laptop.connected();
		let asked = model.turns.length;
		await value(say(tide, ada, "when is the spring tide"));
		const turn = await turnFor("when is the spring tide", asked);
		turn.write("The spring ");
		await until("the first words", () => laptop.said().includes("The spring "));
		laptop.disconnect();
		turn.write("tide is ");
		const phone = follow(tide, { ...ada, ...(await signIn(ada.caller.ownerId)) });
		await until("the other device to catch up", () => phone.said().includes("The spring tide is "));
		// Its snapshot held the answer so far, and events from the snapshot's cursor brought the rest.
		turn.write("on friday");
		await until("the next words", () => phone.said().includes("The spring tide is on friday"));
		await value(rpc(tide.scope, "interrupt", ada.caller, { commandId: randomUUID(), publicChatId: tide.id }));
		await until("the run to stop", () => !phone.view.busy);
		turn.write(" never written");
		laptop.reconnect();
		const shown = (view: typeof laptop.view) => JSON.stringify([...view.messages.values()].map(({ id, partial, parts }) => ({ id, partial, parts })));
		await until("the first device to catch up", () => !laptop.view.busy && shown(laptop.view) === shown(phone.view));
		expect(laptop.view.snapshots).toBe(1);
		expect(shown(laptop.view)).not.toContain("never written");
		laptop.stop();
		phone.stop();

		await talk(ada, tide, "and the neap tide", "The neap tide is a week later");
		const before = await snapshot(tide, ada);
		const at = before.messages.filter((message) => message.role === "assistant").at(-1)!;
		await talk(ada, tide, "after the fork point", "only the first chat has this");
		fork = await forkOf(ada, tide, at.id);
		// The fork shows what was said up to the fork and nothing after it.
		const inherited = (await snapshot(fork, ada)).messages.map((message) => message.id);
		expect(inherited).toEqual(before.messages.filter((message) => !message.partial).map((message) => message.id));
		const watcher = follow(fork, ada);
		await watcher.connected();
		await talk(ada, fork, "what about the lantern festival", "The lantern festival is in june");
		await until("the fork's follower", () => watcher.said().includes("The lantern festival is in june"));
		watcher.stop();
		expect((await answers(tide, ada)).join(" ")).not.toContain("lantern");

		// One id sequence for the owner, whichever family or fork minted.
		const other = await newChat(ada);
		await create(other, ada);
		await talk(ada, other, "a second family", "second family answers");
		const own = [...(await snapshot(tide, ada)).messages, ...(await snapshot(other, ada)).messages, ...(await snapshot(fork, ada)).messages.slice(inherited.length)].map((message) => message.id);
		expect(new Set(own).size).toBe(own.length);
	});

	it("finds what was said, in chats and forks, and says the history it searched is complete", { timeout: 90_000 }, async () => {
		const ada = people.ada!;
		await exported(tide);
		const neap = await found(ada, "neap tide", (result) => result.index.complete && result.hits.length > 0);
		expect(neap.hits.map((hit) => hit.chatId)).toContain(tide.id);
		expect(neap.index).toMatchObject({ complete: true, behind: {}, unindexedChats: 0, changesPending: false });
		expect((await found(ada, "lantern festival", (result) => result.hits.length > 0)).hits.every((hit) => hit.chatId === fork.id)).toBe(true);
		// Another person's search finds nothing of it, and a signed-out one is refused.
		expect((await search(people.bo!, "lantern")).hits).toEqual([]);
		const ended = { ...ada, ...(await signIn(ada.caller.ownerId)) };
		await app.identity.revokeSession(ada.caller.ownerId, (ended.caller as { sessionId: string }).sessionId);
		expect((await gate(ended, "GET", "/api/search?q=lantern")).status).toBe(401);
	});

	it("goes on answering through a search outage, a lost queue and a restart, lists the chat all along, and search catches up", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		await fault("indexDown", true);
		await fault("queueLost", true);
		const chat = await newChat(ada);
		await create(chat, ada);
		// The directory and the chat list know it, with no index.
		expect((await pool.query("SELECT partition_id FROM pim_runtime.conversation_partitions WHERE public_chat_id = $1", [chat.id])).rows).toEqual([{ partition_id: chat.scope.partitionId }]);
		const listed = await gate<{ sessions: { id: string }[] }>(ada, "GET", "/api/sessions");
		expect(listed.body.sessions.map((session) => session.id)).toContain(chat.id);
		expect((await gate(ada, "GET", "/api/search?q=anything")).status).toBe(503);
		const device = follow(chat, ada);
		await device.connected();
		const asked = model.turns.length;
		await value(say(chat, ada, "tell me about the heron"));
		(await turnFor("tell me about the heron", asked)).write("The heron ");
		await until("the answer to stream", () => device.said().includes("The heron "));
		await until("the partial to be stored", async () => (await snapshot(chat, ada)).messages.some((message) => message.partial));
		device.stop();
		await start({ search: true });
		await fault("queueLost", true);
		const retry = await until("the model to be asked again", () => model.turns[asked + 1]);
		retry.finish("The heron stands very still");
		await answered(chat, ada, "The heron stands very still");
		await until("the export to be owed", async () => (await searchState(chat))?.status === "lagging");
		const owed = await search(ada, "heron");
		expect(owed.hits).toEqual([]);
		expect(owed.index).toMatchObject({ complete: false });
		await fault("queueLost", false);
		// The family publishes again what no one acknowledged.
		const caught = await found(ada, "heron", (result) => result.hits.length === 2 && result.index.complete, 120_000);
		expect(caught.hits.every((hit) => hit.chatId === chat.id)).toBe(true);
	});

	it("never returns what was renamed, deleted or erased from view, even while the index has not heard", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		const chat = await newChat(ada);
		await create(chat, ada);
		expect(await gate(ada, "PUT", `/api/sessions/${chat.id}`, { title: "Kingfisher notes" }, "https://elsewhere.example")).toMatchObject({ status: 403, body: { error: "csrf" } });
		expect(await gate(ada, "PUT", `/api/sessions/${chat.id}`, { title: "Kingfisher notes" })).toMatchObject({ status: 200 });
		await talk(ada, chat, "the kingfisher dives at dawn", "Noted about the dawn dive");
		await found(ada, "kingfisher", (result) => result.hits.length === 2);

		// Renamed and marked Done: the old title is gone at once, the new one comes with the index.
		expect((await gate(ada, "PUT", `/api/sessions/${chat.id}`, { title: "Cormorant notes" })).status).toBe(200);
		expect((await search(ada, "kingfisher")).hits.filter((hit) => hit.messageId === undefined)).toEqual([]);
		await found(ada, "cormorant", (result) => result.hits.length === 1);
		expect((await gate(ada, "POST", `/api/sessions/${chat.id}/done`)).status).toBeLessThan(300);
		await found(ada, "cormorant", (result) => result.hits[0]?.archived === true);
		// A change no request made, as an agent's own rename is: maintenance hands it over, with no search to prompt it.
		await app.db.owner(ada.caller.ownerId, (tx) => tx.query("UPDATE pim_app.conversations SET title = 'Cormorant ledger' WHERE public_chat_id = $1", [chat.id]));
		await mf.dispatchFetch("http://localhost/maintenance");
		await until("maintenance to hand the change over", async () => (await indexed(ada.caller.ownerId, "ledger")).length === 1);

		await exported(chat);
		await fault("queueLost", true);
		expect((await gate(ada, "DELETE", `/api/sessions/${chat.id}`)).status).toBe(200);
		// The index has not heard, and still nothing is shown.
		expect((await indexed(ada.caller.ownerId, "dawn")).length).toBeGreaterThan(0);
		expect((await search(ada, "dawn")).hits).toEqual([]);
		expect((await search(ada, "cormorant")).hits).toEqual([]);
		await fault("queueLost", false);
		await until("the index to drop the chat", async () => (await indexed(ada.caller.ownerId, "dawn")).length === 0, 120_000);

		// Deleting a chat mid-answer stops the run, and whoever follows it hears no more.
		const doomed = await newChat(ada);
		await create(doomed, ada);
		const device = follow(doomed, ada);
		await device.connected();
		const asked = model.turns.length;
		await value(say(doomed, ada, "count the oystercatchers"));
		const turn = await turnFor("count the oystercatchers", asked);
		turn.write("One oystercatcher ");
		await until("the words", () => device.said().includes("One oystercatcher "));
		expect((await gate(ada, "DELETE", `/api/sessions/${doomed.id}`)).status).toBe(200);
		await idle(doomed).catch(() => undefined);
		await until("the run to stop", async () => (await value(rpc<{ open: boolean }>(doomed.scope, "status"))).open === false);
		turn.write("two, three, four");
		await wait(1_000);
		expect(device.said()).not.toContain("two, three");
		expect((await search(ada, "oystercatcher")).hits).toEqual([]);
		device.stop();
	});

	it("does not run a message it had accepted for a chat deleted before it could apply it", { timeout: 90_000 }, async () => {
		const ada = people.ada!;
		const chat = await newChat(ada);
		await create(chat, ada);
		await idle(chat);
		const asked = model.turns.length;
		// Opening the object fails at this table, so the message is admitted and stays to be applied.
		proxy.failOn = "pim_runtime.external_operations";
		expect(await value(say(chat, ada, "wake the puffins"))).toMatchObject({ state: "accepted" });
		expect((await gate(ada, "DELETE", `/api/sessions/${chat.id}`)).status).toBe(200);
		proxy.failOn = undefined;
		await until("the command to be settled", async () => (await value(rpc<{ pendingCommands: number }>(chat.scope, "status"))).pendingCommands === 0);
		await wait(1_000);
		expect(model.turns.slice(asked)).toEqual([]);
	});

	it("backfills chats whose outbox was trimmed before anything exported them, and leaves out the deleted", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		// A deployment before search: families keep their history, and their outboxes are trimmed.
		await start();
		const kept = await newChat(ada);
		await create(kept, ada);
		await talk(ada, kept, "the sandpiper wades in the shallows", "Sandpipers follow the water's edge");
		await talk(ada, kept, "and the turnstone", "The turnstone flips pebbles");
		expect((await gate(ada, "PUT", `/api/sessions/${kept.id}`, { title: "Shore birds" })).status).toBe(200);
		const gone = await newChat(ada);
		await create(gone, ada);
		await talk(ada, gone, "the albatross glides", "Over open ocean");
		expect((await gate(ada, "DELETE", `/api/sessions/${gone.id}`)).status).toBe(200);
		for (const chat of [kept, gone]) {
			await idle(chat);
			const outbox = await value(rpc<Outbox>(chat.scope, "outbox", { limit: 1_000 }));
			await value(rpc(chat.scope, "trimOutbox", outbox.commits.at(-1)!.seq));
			await until("the trim", async () => !(await value(rpc<{ trimPending: boolean }>(chat.scope, "status"))).trimPending);
			expect((await value(rpc<Outbox>(chat.scope, "outbox", {}))).commits).toEqual([]);
		}

		await start({ search: true });
		// The first search wakes the families that never reported.
		expect((await search(ada, "sandpiper")).index.complete).toBe(false);
		const whole = await found(ada, "sandpiper", (result) => result.index.complete && result.hits.length > 0, 120_000);
		expect(whole.hits.map((hit) => hit.chatId)).toContain(kept.id);
		expect((await search(ada, "turnstone")).hits.length).toBe(2);
		expect((await search(ada, "shore")).hits).toMatchObject([{ chatId: kept.id, title: "Shore birds" }]);
		expect((await search(ada, "albatross")).hits).toEqual([]);
		expect(await indexed(ada.caller.ownerId, "albatross")).toEqual([]);
		expect(await searchState(kept)).toMatchObject({ status: "ok", recovery: null, awaitingMetadata: 0 });
		expect(await searchState(gone)).toMatchObject({ status: "ok", awaitingMetadata: 0 });
	});

	it("erases an account's families, their pictures and its index, and takes nothing back from the queue", { timeout: 120_000 }, async () => {
		const bo = people.bo!;
		const ownerId = bo.caller.ownerId;
		const chat = await newChat(bo);
		await create(chat, bo);
		const bytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("a picture of a curlew")]);
		const key = `owners/${ownerId}/media/${createHash("sha256").update(bytes).digest("hex")}`;
		const asked = model.turns.length;
		await value(rpc(chat.scope, "submit", bo.caller, { commandId: randomUUID(), publicChatId: chat.id, content: [{ type: "text", text: "here is a curlew" }, { type: "image", data: bytes.toString("base64"), mimeType: "image/png" }] }));
		(await turnFor("here is a curlew", asked)).finish("A fine curlew");
		await answered(chat, bo, "A fine curlew");
		await found(bo, "curlew", (result) => result.index.complete && result.hits.length > 0);
		const objects = await mf.getR2Bucket("OBJECTS", "pim");
		expect(await objects.head(key)).not.toBeNull();
		// The object refuses while the account lives.
		expect(await rpc(chat.scope, "erase")).toMatchObject({ ok: false, code: "not_deleting" });

		await app.identity.deleteSelf(bo.caller);
		await mf.dispatchFetch("http://localhost/maintenance");
		await until("the account to be erased", async () => (await pool.query("SELECT status FROM pim_app.accounts WHERE owner_id = $1", [ownerId])).rows[0]?.status === "deleted");
		expect(await objects.head(key)).toBeNull();
		for (const table of ["partitions", "conversation_partitions", "chat_feed_cursors"]) {
			expect((await pool.query(`SELECT 1 FROM pim_runtime.${table} WHERE owner_id = $1`, [ownerId])).rows).toEqual([]);
		}
		expect(await value(rpc(chat.scope, "status"))).toMatchObject({ search: null, pendingCommands: 0, alarm: null });
		expect(await indexed(ownerId, "curlew")).toEqual([]);
		// A batch that was still on its way brings nothing back.
		const late = { v: 1, ownerId, familyId: chat.scope.partitionId, seq: 1, changes: [{ type: "chat.upsert", chatId: chat.id, agentId: "a_wren", title: "curlew again", archived: false, updatedAt: 1 }] };
		const response = await mf.dispatchFetch(`http://localhost/?space=index&name=search:${ownerId}`, { method: "POST", body: JSON.stringify({ method: "apply", args: [late] }) });
		expect(await response.json()).toMatchObject({ status: "rejected", delivery: "set_aside" });
		expect(await indexed(ownerId, "curlew")).toEqual([]);
	});
});

// ---- the public gateway, as the web and native apps use it: nothing here names a family, a partition or an object ----

type Row = { chatId: string; title: string | null; busy: boolean; unread: boolean; updatedAt: number; summary: { done?: boolean } | null };
type Page = { messages: Message[]; nextBefore: string | null; queue: { id: number; content: unknown }[]; liveCursor: string | null };

const get = async <T>(person: Person, path: string): Promise<T> => {
	const answer = await gate<T>(person, "GET", path);
	expect(answer.status, `GET ${path}: ${JSON.stringify(answer.body)}`).toBe(200);
	return answer.body;
};
const post = async <T>(person: Person, path: string, body?: unknown, method = "POST"): Promise<T> => {
	const answer = await gate<T>(person, method, path, body);
	expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
	return answer.body;
};
const sidebarOf = async (person: Person, query = "") => (await get<{ sessions: Row[] }>(person, `/api/snapshot/sidebar${query}`)).sessions;
const chatOf = (person: Person, chat: string, query = "") => get<Page>(person, `/api/snapshot/chat/${chat}${query}`);
const textOfMessage = (message: Message) => message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
const transcriptOf = async (person: Person, chat: string) => (await chatOf(person, chat)).messages.filter((message) => !message.partial);
/** What the agent finished saying: not what it was stopped or cut off in the middle of. */
const answersOf = async (person: Person, chat: string) =>
	(await transcriptOf(person, chat)).filter((message) => message.role === "assistant" && !["aborted", "error"].includes((message as { stopReason?: string }).stopReason ?? "")).map(textOfMessage).filter(Boolean);
const newChatAtGate = async (person: Person) => (await post<{ id: string }>(person, "/api/sessions", {})).id;
const sendAtGate = (person: Person, chat: string, text: string, extra: Record<string, unknown> = {}) => post<{ duplicate: boolean }>(person, `/api/sessions/${chat}/messages`, { commandId: randomUUID(), text, ...extra });
const holderOf = async (chat: string) =>
	(await pool.query("SELECT p.holder_id FROM pim_app.conversations c JOIN pim_runtime.partitions p ON p.owner_id = c.owner_id AND p.partition_id = c.partition_id WHERE c.public_chat_id = $1", [chat])).rows[0]?.holder_id as string | null | undefined;
const answeredAtGate = (person: Person, chat: string, text: string) => until(`the answer ${text}`, async () => (await answersOf(person, chat)).includes(text), 60_000);
const restAtGate = (person: Person, chat: string) => until("the chat to come to rest", async () => (await sidebarOf(person)).find((row) => row.chatId === chat)?.busy === false, 60_000);

/** A person's app: one Live socket to the Gate, following the sidebar and at most one chat, each loaded from its snapshot first. */
function client(person: Person) {
	const view = { sidebar: new Map<string, Row>(), messages: new Map<string, Message>(), queue: [] as Page["queue"], snapshots: 0, unauthorized: false };
	let chat: string | undefined;
	let online = true;
	let drop: (() => void) | undefined;
	const apply = (update: LiveUpdate) => {
		const data = update.data as { events?: { kind: string; data: unknown }[] };
		for (const event of update.kind === "batch" ? data.events! : [{ kind: update.kind === "progress" ? "message.partial" : update.kind, data: update.data }]) {
			if (update.topic === "sidebar") {
				if (event.kind === "sidebar.summary") view.sidebar.set((event.data as Row).chatId, event.data as Row);
				else if (event.kind === "sidebar.deleted") view.sidebar.delete((event.data as { chatId: string }).chatId);
			} else if (update.topic === `chat:${chat}`) {
				if (event.kind === "message" || event.kind === "message.partial") {
					const { message, partial, replaces } = event.data as { message: Message; partial: boolean; replaces?: string };
					if (replaces !== undefined) view.messages.delete(replaces);
					view.messages.set(message.id, { ...message, partial });
				} else if (event.kind === "message.removed") for (const id of (event.data as { ids: string[] }).ids) view.messages.delete(id);
				else if (event.kind === "queue") view.queue = (event.data as { items: Page["queue"] }).items;
			}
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
				await until("the device to be online", () => online, 180_000);
				const response = await mf.dispatchFetch("http://localhost/api/ws", { headers: { upgrade: "websocket", cookie: `pim_session=${person.token}`, origin: "http://localhost" } });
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
		loadSnapshot: async (topic) => {
			view.snapshots++;
			if (topic === "sidebar") {
				const page = await get<{ sessions: Row[]; liveCursor: string | null }>(person, "/api/snapshot/sidebar");
				view.sidebar = new Map(page.sessions.map((row) => [row.chatId, row]));
				return { liveCursor: page.liveCursor };
			}
			const page = await chatOf(person, topic.slice("chat:".length));
			view.messages = new Map(page.messages.map((message) => [message.id, message]));
			view.queue = page.queue;
			return { liveCursor: page.liveCursor };
		},
		onUpdate: apply,
		onUnauthorized: () => void (view.unauthorized = true),
	});
	const follow = (id?: string) => {
		chat = id;
		view.messages = new Map();
		live.follow(["sidebar", ...(id ? [`chat:${id}`] : [])]);
	};
	follow();
	return {
		view,
		follow,
		said: () => [...view.messages.values()].filter((message) => message.role === "assistant").map(textOfMessage),
		connected: () => until("the socket to follow", () => live.status === "live"),
		disconnect: () => {
			online = false;
			drop?.();
		},
		reconnect: () => void (online = true),
		stop: () => live.stop(),
	};
}

(adminUrl ? describe : describe.skip)("conversation families behind the public gateway", () => {
	beforeAll(() => setUp({ search: true, asLogin: true }), 300_000);
	afterAll(tearDown);

	let ferry: string;
	const other = async () => ({ ...people.ada!, ...(await signIn(people.ada!.caller.ownerId)) });

	it("lists a new chat at once, and lets a second device find, resume and control it while search is down, across a restart, losing and doubling nothing", { timeout: 240_000 }, async () => {
		const laptopPerson = people.ada!;
		const phonePerson = await other();
		await fault("indexDown", true);
		const laptop = client(laptopPerson);
		await laptop.connected();
		ferry = await newChatAtGate(laptopPerson);
		// Kept in a family from the moment it exists, and listed by the time the create answers, with search and no Runner needed for that.
		expect(await holderOf(ferry)).toBe("do:family");
		expect((await sidebarOf(laptopPerson)).map((row) => row.chatId)).toContain(ferry);
		expect((await gate(laptopPerson, "GET", "/api/search?q=ferry")).status).toBe(503);
		laptop.follow(ferry);
		await laptop.connected();
		let asked = model.turns.length;
		const commandId = randomUUID();
		const started = Date.now();
		await post(laptopPerson, `/api/sessions/${ferry}/messages`, { commandId, text: "when does the ferry leave" });
		const turn = await turnFor("when does the ferry leave", asked);
		turn.write("The ferry ");
		await until("the first words on the first device", () => laptop.said().includes("The ferry "));
		measured.gatewayFirstPartialMs = Date.now() - started;
		laptop.disconnect();
		turn.write("leaves ");

		// The second device knows no chat id: it opens what the sidebar says is at work.
		const phone = client(phonePerson);
		await phone.connected();
		const found = await until("the chat at work in the sidebar", () => [...phone.view.sidebar.values()].find((row) => row.busy));
		expect(found.chatId).toBe(ferry);
		phone.follow(found.chatId);
		await until("the answer so far", () => phone.said().includes("The ferry leaves "));
		turn.write("at noon");
		await until("the next words", () => phone.said().includes("The ferry leaves at noon"));

		// It queues a follow-up behind the run, and changes it before the agent reads it.
		await sendAtGate(phonePerson, ferry, "and the way back", { whenBusy: "followUp" });
		await sendAtGate(phonePerson, ferry, "never mind this one", { whenBusy: "followUp" });
		const queued = await until("both queued", () => phone.view.queue.length === 2 && phone.view.queue);
		await post(phonePerson, `/api/sessions/${ferry}/queue/${queued[0]!.id}`, { text: "and the last way back" }, "PUT");
		await post(phonePerson, `/api/sessions/${ferry}/queue/${queued[1]!.id}`, undefined, "DELETE");
		await until("the queue to show the changes", () => phone.view.queue.length === 1 && JSON.stringify(phone.view.queue).includes("last way back"));
		// The same message sent again is taken once.
		expect((await post<{ duplicate: boolean }>(phonePerson, `/api/sessions/${ferry}/messages`, { commandId, text: "when does the ferry leave" })).duplicate).toBe(true);
		phone.stop();
		laptop.stop();

		// A restart mid-answer, with no client there.
		await start({ search: true });
		await fault("indexDown", true);
		const retry = await until("the model to be asked again", () => model.turns[asked + 1], 90_000);
		expect(retry.lastUser).toContain("when does the ferry leave");
		retry.finish("The ferry leaves at noon.");
		const followUp = await turnFor("and the last way back", asked + 2);
		followUp.finish("The last one back is at five.");
		await answeredAtGate(phonePerson, ferry, "The last one back is at five.");
		await restAtGate(phonePerson, ferry);
		const transcript = await transcriptOf(phonePerson, ferry);
		expect(transcript.filter((message) => message.role === "user").map(textOfMessage)).toEqual(["when does the ferry leave", "and the last way back"]);
		expect(await answersOf(phonePerson, ferry)).toEqual(["The ferry leaves at noon.", "The last one back is at five."]);
		expect(model.turns.length).toBe(asked + 3);
		// Nothing of it was written into PostgreSQL's runtime tables or projections.
		expect((await pool.query("SELECT 1 FROM pim_runtime.entries e JOIN pim_app.conversations c ON c.partition_id = e.partition_id WHERE c.public_chat_id = $1", [ferry])).rows).toEqual([]);
		expect((await pool.query("SELECT 1 FROM pim_projection.chat_transcript_projection WHERE chat_id = $1", [ferry])).rows).toEqual([]);

		// Each reply says which model wrote it, as a PostgreSQL chat's does.
		const finished = (await transcriptOf(phonePerson, ferry)).filter((message) => message.role === "assistant" && (message as { directReply?: boolean }).directReply && !["aborted", "error"].includes((message as { stopReason?: string }).stopReason ?? ""));
		expect(finished).toHaveLength(2);
		for (const message of finished) expect((message as { provenance?: unknown }).provenance, textOfMessage(message)).toMatchObject({ emitter: { model: "stand-in" }, complete: true });

		// The reply is unread until read, on whichever device, and Done is Done on both.
		await until("the unread mark", async () => (await sidebarOf(phonePerson)).find((row) => row.chatId === ferry)?.unread === true);
		const again = client(await other());
		await again.connected();
		await post(phonePerson, `/api/sessions/${ferry}/read`, {});
		await until("the unread mark to go on the other device", () => again.view.sidebar.get(ferry)?.unread === false);
		await post(phonePerson, `/api/sessions/${ferry}/done`, {});
		await until("Done on the other device", () => again.view.sidebar.get(ferry)?.summary?.done === true);
		expect((await sidebarOf(phonePerson, "?done=1")).map((row) => row.chatId)).toContain(ferry);
		await post(phonePerson, `/api/sessions/${ferry}/reopen`, {});
		again.stop();
	});

	it("catches search up once it returns, and finds what was said", { timeout: 180_000 }, async () => {
		await fault("indexDown", false);
		// A chat nobody has written in yet does not make the answer incomplete.
		await newChatAtGate(people.ada!);
		const result = await found(people.ada!, "ferry", (answer) => answer.index.complete && answer.hits.length > 0, 150_000);
		expect(result.hits.every((hit) => hit.chatId === ferry)).toBe(true);
	});

	it("stops, forks, retries and compacts a family's chat through the Gate, and reads it from another chat", { timeout: 240_000 }, async () => {
		const ada = people.ada!;
		const chat = await newChatAtGate(ada);
		const device = client(ada);
		device.follow(chat);
		await device.connected();
		let asked = model.turns.length;
		await sendAtGate(ada, chat, "tell me a long story");
		const turn = await turnFor("tell me a long story", asked);
		turn.write("Once upon ");
		await until("the words", () => device.said().includes("Once upon "));
		await post(ada, `/api/sessions/${chat}/abort`, { commandId: randomUUID() });
		await restAtGate(ada, chat);
		turn.write("a time that was never written");
		expect(JSON.stringify(await transcriptOf(ada, chat))).not.toContain("never written");

		// A request the provider refuses holds the run; Try again asks the model again without saying the message twice.
		model.refuseNext = 401;
		asked = model.turns.length;
		await sendAtGate(ada, chat, "a refused question");
		await until("the refusal to show", async () => (await transcriptOf(ada, chat)).at(-1)?.role === "assistant" && model.refused.some((said) => said.includes("a refused question")));
		await post(ada, `/api/sessions/${chat}/retry`, { commandId: randomUUID() });
		(await turnFor("a refused question", asked)).finish("Answered on the second try");
		await answeredAtGate(ada, chat, "Answered on the second try");
		await restAtGate(ada, chat);
		expect((await transcriptOf(ada, chat)).filter((message) => textOfMessage(message) === "a refused question")).toHaveLength(1);
		expect(model.refused).toHaveLength(1);

		// Retry from a message takes the chat back to it.
		asked = model.turns.length;
		await sendAtGate(ada, chat, "name a bird");
		(await turnFor("name a bird", asked)).finish("Puffin");
		await answeredAtGate(ada, chat, "Puffin");
		await restAtGate(ada, chat);
		const said = (await transcriptOf(ada, chat)).find((message) => textOfMessage(message) === "name a bird")!;
		asked = model.turns.length;
		await post(ada, `/api/sessions/${chat}/messages/${said.id}/retry`, { commandId: randomUUID() });
		(await turnFor("name a bird", asked)).finish("Tern");
		await answeredAtGate(ada, chat, "Tern");
		await until("the old answer to go on the open device", () => !device.said().includes("Puffin"));
		expect(await answersOf(ada, chat)).not.toContain("Puffin");
		await restAtGate(ada, chat);

		// A fork through the Gate stays in its parent's family and shows the chat up to where it was made.
		const at = (await transcriptOf(ada, chat)).filter((message) => message.role === "assistant").at(-1)!;
		const fork = (await post<{ id: string }>(ada, `/api/sessions/${chat}/fork`, { at: at.id })).id;
		expect(await holderOf(fork)).toBe("do:family");
		expect((await pool.query("SELECT count(DISTINCT partition_id)::int AS n FROM pim_app.conversations WHERE public_chat_id = ANY($1)", [[chat, fork]])).rows[0].n).toBe(1);
		await until("the fork to hold what it was made from", async () => (await transcriptOf(ada, fork)).length === (await transcriptOf(ada, chat)).length);
		asked = model.turns.length;
		await sendAtGate(ada, fork, "only in the fork");
		(await turnFor("only in the fork", asked)).finish("Forked answer");
		await answeredAtGate(ada, fork, "Forked answer");
		expect(await answersOf(ada, chat)).not.toContain("Forked answer");

		// What a person sets in a ui block of a reply is kept, the message read from the family.
		asked = model.turns.length;
		await sendAtGate(ada, chat, "show me a slider");
		(await turnFor("show me a slider", asked)).finish('Here:\n```ui\ns = Slider("v", null, 0, 9)\nroot = Stack([s])\n```');
		await until("the block", async () => (await transcriptOf(ada, chat)).some((message) => textOfMessage(message).includes("```ui")));
		await restAtGate(ada, chat);
		const slider = (await transcriptOf(ada, chat)).filter((message) => message.role === "assistant").at(-1)!.id;
		expect(await post(ada, `/api/messages/${slider}/ui-state/01f99ee0e7c31c?chat=${chat}`, { version: 0, state: { values: { v: 7 } } }, "PUT")).toMatchObject({ version: 1 });
		expect(await get(ada, `/api/messages/${slider}/ui-state`)).toMatchObject({ blocks: { "01f99ee0e7c31c": { version: 1 } } });

		// Another chat of the person's reads it with `read_chat`.
		const reader = await newChatAtGate(ada);
		asked = model.turns.length;
		await sendAtGate(ada, reader, "what did the ferry chat say");
		(await turnFor("what did the ferry chat say", asked)).call("codemode", { code: `text(await tools.read_chat({ id: "${ferry}" }));` });
		const heard = await until("the other chat's words", () => model.turns.slice(asked + 1).find((next) => next.toolResult !== undefined));
		expect(heard.toolResult).toContain("The last one back is at five.");
		heard.finish("It said five.");
		await answeredAtGate(ada, reader, "It said five.");

		// Older messages come a page at a time.
		const newest = await chatOf(ada, chat, "?limit=2");
		expect(newest.messages).toHaveLength(2);
		const older = await chatOf(ada, chat, `?limit=2&before=${newest.nextBefore}`);
		expect(older.messages.map((message) => Number(message.id)).every((id) => id < Number(newest.messages[0]!.id))).toBe(true);

		// Compaction once there is enough to summarize: the provider says the request is large.
		for (const word of ["first", "second"]) {
			asked = model.turns.length;
			await sendAtGate(ada, chat, `${word} long passage ${"lorem ipsum ".repeat(6_000)}`);
			(await turnFor(`${word} long passage`, asked)).finish(`${word} passage read`, 60_000);
			await answeredAtGate(ada, chat, `${word} passage read`);
			await restAtGate(ada, chat);
		}
		await until("the context to be known", async () => ((await get<{ context: { tokens: number } | null }>(ada, `/api/sessions/${chat}/context`)).context?.tokens ?? 0) > 20_000);
		await post(ada, `/api/sessions/${chat}/compact`, { commandId: randomUUID() });
		// The summary is asked of the model with no tools, which the stand-in answers "ok".
		await until("the summary in the transcript", async () => (await transcriptOf(ada, chat)).some((message) => (message as { compaction?: unknown }).compaction !== undefined));
		device.stop();
	});

	it("asks approval, times it out, hands out tasks, fires triggers and wakes, and notifies, all in families", { timeout: 300_000 }, async () => {
		const ada = people.ada!;
		await pool.query("INSERT INTO pim_app.tool_permissions (owner_id, app, tool, permission) VALUES ($1, '', 'http_request', 'ask') ON CONFLICT DO NOTHING", [ada.caller.ownerId]);
		const chat = await newChatAtGate(ada);
		const waiting = async () => (await pool.query("SELECT id FROM pim_app.approvals WHERE public_chat_id = $1 AND state = 'waiting'", [chat])).rows[0]?.id as string | undefined;
		const charge = 'const r = await tools.http_request({ method: "POST", url: "http://effects.example.com/ok", body: "42" }); text(typeof r === "string" ? r : JSON.stringify(r));';
		let asked = model.turns.length;
		const effects = service.requests.length;
		await sendAtGate(ada, chat, "charge the card");
		(await turnFor("charge the card", asked)).call("codemode", { code: charge });
		const approval = await until("the approval", waiting);
		expect(JSON.stringify(await get(ada, "/api/approvals"))).toContain(approval);
		await post(ada, `/api/approvals/${approval}/decision`, { approve: true });
		const after = await until("the model to hear the result", () => model.turns.slice(asked + 1).find((next) => next.toolResult !== undefined));
		expect(after.toolResult).toContain("charged");
		after.finish("Charged once.");
		await answeredAtGate(ada, chat, "Charged once.");
		expect(service.requests.length).toBe(effects + 1);

		// One nobody answers times out, and maintenance delivers that too.
		asked = model.turns.length;
		await restAtGate(ada, chat);
		await sendAtGate(ada, chat, "charge it again");
		(await turnFor("charge it again", asked)).call("codemode", { code: charge });
		await until("the second approval", waiting);
		await pool.query("UPDATE pim_app.approvals SET expires_at = now() - interval '1 second' WHERE state = 'waiting'");
		await mf.dispatchFetch("http://localhost/maintenance");
		const timedOut = await until("the model to hear nobody answered", () => model.turns.slice(asked + 1).find((next) => next.toolResult !== undefined), 60_000);
		timedOut.finish("Nobody answered.");
		await answeredAtGate(ada, chat, "Nobody answered.");
		expect(service.requests.length).toBe(effects + 1);
		await restAtGate(ada, chat);

		// A task handed to a temporary agent runs in a family of its own, and its answer comes back to the chat that asked.
		asked = model.turns.length;
		await sendAtGate(ada, chat, "find the tide times");
		(await turnFor("find the tide times", asked)).call("codemode", { code: `text(await tools.delegate({ tasks: [{ to: "Tide clerk", temporary: true, task: "List today's tides" }] }));` });
		const clerk = await turnFor("List today's tides", asked);
		const handedOut = await until("the tool to answer", () => model.turns.slice(asked + 1).find((next) => next !== clerk && next.toolResult?.includes("is on it")));
		handedOut.finish("I asked the tide clerk.");
		const child = (await pool.query("SELECT task_chat::text AS chat FROM pim_app.tasks WHERE started_by = $1", [chat])).rows[0].chat as string;
		expect(await holderOf(child)).toBe("do:family");
		clerk.finish("High water at nine.");
		const update = await turnFor("Task update", asked);
		expect(update.lastUser).toContain("High water at nine.");
		update.finish("High water is at nine.");
		await answeredAtGate(ada, chat, "High water is at nine.");
		await restAtGate(ada, chat);

		// A scheduled trigger fires into the chat.
		await post(ada, "/api/agents", { name: "Tea keeper", instructions: "Say when it is tea time." });
		asked = model.turns.length;
		await post(ada, "/api/triggers", { label: "Tea", instruction: "Say it is tea time", source: { kind: "time", schedule: "once", at: new Date(Date.now() + 2_000).toISOString() }, destination: { type: "existing_chat", chatId: chat }, enabled: true });
		await wait(2_500);
		await mf.dispatchFetch("http://localhost/maintenance");
		const tea = await turnFor("tea time", asked);
		tea.finish("Tea time.");
		await answeredAtGate(ada, chat, "Tea time.");
		expect(tea.lastUser).toContain('[Trigger "Tea"');
		await restAtGate(ada, chat);

		// A coding thread's wake is written into the runtime's inbox: it is taken from there for a family, once.
		asked = model.turns.length;
		const partition = (await pool.query("SELECT partition_id, conversation_id FROM pim_app.conversations WHERE public_chat_id = $1", [chat])).rows[0];
		const wake = { commandId: `wake:${randomUUID()}`, ownerId: ada.caller.ownerId, partitionId: partition.partition_id as string, conversationId: Number(partition.conversation_id), publicChatId: chat, piRequestId: `pi:${randomUUID()}`, kind: "coding_wake" as const, payload: { content: "The build finished", whenBusy: "followUp" }, submittedAt: new Date().toISOString() };
		const inbox = new PartitionInbox(new RuntimeDb(pool));
		await inbox.enqueueCommand(wake as never);
		await inbox.enqueueCommand(wake as never);
		await post(ada, `/api/sessions/${chat}/read`, {});
		(await turnFor("The build finished", asked)).finish("Noted the build.");
		await answeredAtGate(ada, chat, "Noted the build.");
		await restAtGate(ada, chat);
		expect((await transcriptOf(ada, chat)).filter((message) => textOfMessage(message) === "The build finished")).toHaveLength(1);
		expect((await pool.query("SELECT 1 FROM pim_runtime.due_work WHERE partition_id = $1", [partition.partition_id])).rows).toEqual([]);

		// A reply in a chat no one is reading is announced, from what the family stored.
		await mf.dispatchFetch("http://localhost/maintenance");
		await until("the reply's alert", async () => (await pool.query("SELECT 1 FROM pim_app.push_queue WHERE public_chat_id = $1 AND kind = 'reply' AND body LIKE '%Noted the build.%'", [chat])).rows[0]);
	});

	it("leaves a chat PostgreSQL already held where it is, and serves both", { timeout: 120_000 }, async () => {
		const ada = people.ada!;
		// Made as before this change: nothing placed it in a family.
		const old = await app.conversations.create(ada.caller, {});
		const device = client(ada);
		device.follow(old);
		await device.connected();
		const asked = model.turns.length;
		await sendAtGate(ada, old, "an old chat speaks");
		const turn = await turnFor("an old chat speaks", asked);
		turn.write("Still ");
		await until("the old chat to stream", () => device.said().includes("Still "), 60_000);
		turn.finish("here");
		await answeredAtGate(ada, old, "Still here");
		expect(await holderOf(old)).not.toBe("do:family");
		expect((await pool.query("SELECT 1 FROM pim_projection.chat_transcript_projection WHERE chat_id = $1", [old])).rows.length).toBeGreaterThan(0);
		await restAtGate(ada, old);
		expect((await sidebarOf(ada)).map((row) => row.chatId)).toEqual(expect.arrayContaining([old, ferry]));
		device.stop();
	});

	it("shows another person nothing of it, and a signed-out device nothing more", { timeout: 120_000 }, async () => {
		const ada = people.ada!;
		const bo = people.bo!;
		expect((await sidebarOf(bo)).map((row) => row.chatId)).not.toContain(ferry);
		expect((await chatOf(bo, ferry)).messages).toEqual([]);
		expect((await gate(bo, "POST", `/api/sessions/${ferry}/messages`, { commandId: randomUUID(), text: "let me in" })).status).toBe(404);
		expect((await gate(bo, "POST", `/api/sessions/${ferry}/fork`, { at: "1" })).status).toBe(404);
		const spy = client(bo);
		spy.follow(ferry);
		await spy.connected();
		const session = await other();
		const mine = client(session);
		mine.follow(ferry);
		await mine.connected();
		let asked = model.turns.length;
		await sendAtGate(ada, ferry, "a private word");
		(await turnFor("a private word", asked)).finish("kept private");
		await until("the owner to hear it", () => mine.said().includes("kept private"));
		expect(spy.said()).toEqual([]);
		expect(spy.view.sidebar.has(ferry)).toBe(false);
		spy.stop();
		await post(session, "/auth/sign-out", {});
		await until("the signed-out device's socket to close", () => mine.view.unauthorized);
		expect((await gate(session, "GET", `/api/snapshot/chat/${ferry}`)).status).toBe(401);
		asked = model.turns.length;
		await sendAtGate(ada, ferry, "after the sign-out");
		(await turnFor("after the sign-out", asked)).finish("not for that device");
		await answeredAtGate(ada, ferry, "not for that device");
		expect(mine.said()).not.toContain("not for that device");
		mine.stop();

		// A deleted chat is gone for every read, and its socket replays nothing.
		expect((await gate(ada, "DELETE", `/api/sessions/${ferry}`)).status).toBe(200);
		expect((await gate(ada, "GET", `/api/snapshot/chat/${ferry}`)).status).toBe(404);
		expect((await sidebarOf(ada)).map((row) => row.chatId)).not.toContain(ferry);
	});
});

// ---- the run watchdog: a run that makes no progress is stopped, as the Runner stops it ----

/** Long enough that nothing honest trips it here, short enough to wait for. */
const STALL_MS = 3_000;
const stalledNotes = async (chat: Chat, person: Person) => (await snapshot(chat, person)).messages.filter((message) => (message as { error?: string }).error?.startsWith("Pim stopped this turn"));
const said = async (chat: Chat, person: Person) => (await snapshot(chat, person)).messages.filter((message) => message.role === "user").map((message) => message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""));

(adminUrl ? describe : describe.skip)("the run watchdog of a conversation family", () => {
	beforeAll(() => setUp({ bindings: { PIM_RUN_STALL_MS: String(STALL_MS), PIM_STOP_GRACE_MS: "1000" } }), 300_000);
	afterAll(tearDown);

	/** After a stall: the note is there once, nothing is left streaming or busy, and the chat answers again. */
	async function recovered(chat: Chat, person: Person, device: ReturnType<typeof follow>, next: string): Promise<void> {
		await until("the note on the open device", () => [...device.view.messages.values()].some((message) => (message as { error?: string }).error?.startsWith("Pim stopped this turn")));
		await until("the device to see the run over", () => !device.view.busy);
		expect([...device.view.messages.values()].filter((message) => message.partial)).toEqual([]);
		expect(await stalledNotes(chat, person)).toHaveLength(1);
		const asked = model.turns.length;
		await value(say(chat, person, next));
		(await turnFor(next, asked)).finish(`heard ${next}`);
		await answered(chat, person, `heard ${next}`);
		await until("the answer on the open device", () => device.said().includes(`heard ${next}`));
		expect(await stalledNotes(chat, person)).toHaveLength(1);
		await idle(chat);
		expect(device.view.snapshots).toBe(1);
	}

	it("stops a model call that went silent mid-answer, tells who is listening, and takes the next message", { timeout: 90_000 }, async () => {
		const ada = people.ada!;
		const chat = await newChat(ada);
		await create(chat, ada);
		const device = follow(chat, ada);
		await device.connected();
		const asked = model.turns.length;
		const started = Date.now();
		await value(say(chat, ada, "a question that hangs"));
		const turn = await turnFor("a question that hangs", asked);
		turn.write("half an ");
		await until("the partial", () => device.said().includes("half an "));
		await recovered(chat, ada, device, "are you there");
		measured.hungModelStoppedAfterMs = Date.now() - started;
		expect(measured.hungModelStoppedAfterMs).toBeGreaterThan(STALL_MS);
		turn.write("answer that never arrives");
		expect(JSON.stringify(await snapshot(chat, ada))).not.toContain("never arrives");
		expect(await said(chat, ada)).toEqual(["a question that hangs", "are you there"]);
		device.stop();
	});

	it("gives up the Harness of a run that does not stop, and still says why, once", { timeout: 90_000 }, async () => {
		const ada = people.ada!;
		const chat = await newChat(ada);
		await create(chat, ada);
		const device = follow(chat, ada);
		await device.connected();
		const asked = model.turns.length;
		await value(say(chat, ada, "a stop that does not take"));
		(await turnFor("a stop that does not take", asked)).write("half an ");
		await until("the partial", () => device.said().includes("half an "));
		// Stopping takes longer than the grace, as it does when a tool ignores its abort.
		await value(rpc(chat.scope, "confirmNextLate", 4_000));
		await recovered(chat, ada, device, "still there");
		expect(logged).toMatch(/stopped a stalled run in chat \d+ of \S+, giving up its Harness/);
		expect(await said(chat, ada)).toEqual(["a stop that does not take", "still there"]);
		device.stop();
	});

	it("stops a turn stuck in a tool call, with no client attached and across a restart, without sending its effect again", { timeout: 120_000 }, async () => {
		const ada = people.ada!;
		const chat = await newChat(ada);
		await create(chat, ada);
		const asked = model.turns.length;
		const sent = service.requests.length;
		await value(say(chat, ada, "call the service that never answers"));
		(await turnFor("call the service", asked)).call("codemode", { code: 'await tools.http_request({ method: "POST", url: "http://effects.example.com/hang", body: "once" });' });
		await until("the effect", () => service.requests.length > sent);
		// The object dies while the call hangs: its alarm brings it back, the watchdog's window starts over, and the call is not made again.
		await start();
		const after = await until("the model to hear the call was lost", () => model.turns.slice(asked + 1).find((turn) => turn.toolResult !== undefined), 60_000);
		// The model hangs too now, so only the watchdog can end the turn.
		const device = follow(chat, ada);
		await device.connected();
		await recovered(chat, ada, device, "and now");
		after.finish("too late to matter");
		expect(service.requests.length).toBe(sent + 1);
		expect(await said(chat, ada)).toEqual(["call the service that never answers", "and now"]);
		expect(logged).not.toContain("alarm not in the future");
		device.stop();
	});

	it("stops a hung tool call itself, and leaves a slow answer and a call waiting on a person alone", { timeout: 150_000 }, async () => {
		const ada = people.ada!;
		const chat = await newChat(ada);
		await create(chat, ada);
		const device = follow(chat, ada);
		await device.connected();
		let asked = model.turns.length;
		await value(say(chat, ada, "a slow story"));
		const story = await turnFor("a slow story", asked);
		// Twice the window, but never silent for as long as it.
		for (let word = 0; word < 6; word++) {
			story.write(`w${word} `);
			await wait(STALL_MS / 3);
		}
		story.finish();
		await answered(chat, ada, "w0 w1 w2 w3 w4 w5 ");
		expect(await stalledNotes(chat, ada)).toEqual([]);

		await pool.query("INSERT INTO pim_app.tool_permissions (owner_id, app, tool, permission) VALUES ($1, '', 'http_request', 'ask')", [ada.caller.ownerId]);
		asked = model.turns.length;
		const sent = service.requests.length;
		await value(say(chat, ada, "ask before you call"));
		(await turnFor("ask before you call", asked)).call("codemode", { code: 'await tools.http_request({ method: "POST", url: "http://effects.example.com/hang", body: "approved" });' });
		const approval = await until("the approval", async () => (await pool.query("SELECT id FROM pim_app.approvals WHERE public_chat_id = $1 AND state = 'waiting'", [chat.id])).rows[0]?.id as string | undefined);
		await wait(2 * STALL_MS);
		expect(await stalledNotes(chat, ada)).toEqual([]);
		// Once approved the call goes out and never comes back: the watchdog ends it.
		await app.approvals.decide(ada.caller, approval, true);
		await value(rpc(chat.scope, "decide", ada.caller, { approvalId: approval }));
		await until("the effect", () => service.requests.length > sent);
		await recovered(chat, ada, device, "after the hung call");
		expect(service.requests.length).toBe(sent + 1);
		device.stop();
	});
});

// ---- the way back: families handed to PostgreSQL, then served by its Runner, then by a Worker without them ----

/** A real 1x1 PNG, which the Gate accepts as a picture. */
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
type Evacuation = { results: { partitionId: string; state: string; error?: string; running?: number; copied?: Record<string, number> }[]; remaining: number };
type Exported = { chats: { id: string; messages: { id: string; role: string; parts: unknown[]; stopReason?: string }[] }[] };
/** A transcript as a person reads it: what each message is and says, apart from how it was stored. */
const read = (messages: { id: string; role: string; parts: unknown[]; stopReason?: string }[]) => messages.map(({ id, role, parts, stopReason }) => ({ id, role, parts, stopReason })).sort((a, b) => Number(a.id) - Number(b.id));

const talkAtGate = async (person: Person, chat: string, text: string, reply: string) => {
	const asked = model.turns.length;
	await sendAtGate(person, chat, text);
	const turn = await turnFor(text, asked);
	turn.finish(reply);
	await answeredAtGate(person, chat, reply);
	await restAtGate(person, chat);
	return turn;
};
const evacuate = (person: Person, body: Record<string, unknown>) => gate<Evacuation & { error?: string }>(person, "POST", "/api/admin/families/evacuate", body);
/** Asked until no object holds a chat of the owner's, or the one family named is handed over: a family with a run under way answers `draining` first. */
const handBack = (person: Person, body: Record<string, unknown>) =>
	until(
		"every family to be handed back",
		async () => {
			const done = await evacuate(person, body);
			expect(done.body.results.filter((result) => result.state === "failed")).toEqual([]);
			return done.body.results.every((result) => result.state !== "draining") && (body.partitionId !== undefined || done.body.remaining === 0) && done;
		},
		60_000,
	);
const usersAtGate = async (person: Person, chat: string) => (await transcriptOf(person, chat)).filter((message) => message.role === "user").map(textOfMessage);
const partitionOf = async (chat: string) => (await pool.query("SELECT partition_id FROM pim_app.conversations WHERE public_chat_id = $1", [chat])).rows[0].partition_id as string;

(adminUrl ? describe : describe.skip)("conversation families handed back to PostgreSQL", () => {
	beforeAll(() => setUp({ asLogin: true }), 300_000);
	afterAll(tearDown);

	let story: string;
	let fork: string;
	let midAnswer: string;
	let unused: string;
	let shared: string;
	let before: Record<string, ReturnType<typeof read>>;
	let exportedBefore: Record<string, ReturnType<typeof read>>;
	let sharedBefore: unknown[];
	const sha256 = createHash("sha256").update(Buffer.from(PIXEL, "base64")).digest("hex");

	const exported = async (person: Person) => Object.fromEntries((await get<Exported>(person, "/api/export")).chats.map((chat) => [chat.id, read(chat.messages)]));
	const sharedCopy = async (person: Person, chat: string) => {
		const made = await post<{ link: { url: string } }>(person, `/api/sessions/${chat}/link`, undefined, "PUT");
		const response = await mf.dispatchFetch(made.link.url.replace("/shared/", "/api/shared/"));
		expect(response.status).toBe(200);
		return ((await response.json()) as { messages: { role: string; text: string; at: number }[] }).messages.map(({ role, text }) => ({ role, text }));
	};
	it("exports and links a family's chats as it does PostgreSQL's, pictures included, and to their owner alone", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		const bo = people.bo!;
		story = await newChatAtGate(ada);
		const asked = model.turns.length;
		await post(ada, `/api/sessions/${story}/messages`, { commandId: randomUUID(), text: "what is in this picture", content: [{ type: "text", text: "what is in this picture" }, { type: "image", data: PIXEL, mimeType: "image/png" }] });
		(await turnFor("what is in this picture", asked)).finish("A single pixel.");
		await answeredAtGate(ada, story, "A single pixel.");
		await restAtGate(ada, story);
		// A tool call, and a message retried: both are in what has to come along.
		const second = model.turns.length;
		await sendAtGate(ada, story, "add two numbers");
		(await turnFor("add two numbers", second)).call("codemode", { code: 'text("four");' });
		(await until("the tool's result", () => model.turns.slice(second + 1).find((turn) => turn.toolResult !== undefined))).finish("Two and two is four.");
		await answeredAtGate(ada, story, "Two and two is four.");
		await restAtGate(ada, story);
		await talkAtGate(ada, story, "name a bird", "Puffin");
		const bird = (await transcriptOf(ada, story)).find((message) => textOfMessage(message) === "name a bird")!;
		const forkPoint = (await transcriptOf(ada, story)).filter((message) => message.role === "assistant").at(-1)!;
		fork = (await post<{ id: string }>(ada, `/api/sessions/${story}/fork`, { at: forkPoint.id })).id;
		await until("the fork to hold what it was made from", async () => (await transcriptOf(ada, fork)).length === (await transcriptOf(ada, story)).length);
		await talkAtGate(ada, fork, "only in the fork", "Forked answer");
		// Retried after the fork was made, so the fork still shows the answer this chat no longer does.
		const retried = model.turns.length;
		await post(ada, `/api/sessions/${story}/messages/${bird.id}/retry`, { commandId: randomUUID() });
		(await turnFor("name a bird", retried)).finish("Tern");
		await answeredAtGate(ada, story, "Tern");
		await restAtGate(ada, story);
		expect(await answersOf(ada, story)).not.toContain("Puffin");
		expect(await answersOf(ada, fork)).toContain("Puffin");

		before = { [story]: read(await transcriptOf(ada, story)), [fork]: read(await transcriptOf(ada, fork)) };
		exportedBefore = await exported(ada);
		expect(exportedBefore[story]).toEqual(before[story]);
		expect(exportedBefore[fork]).toEqual(before[fork]);
		expect(JSON.stringify(exportedBefore[story])).toContain(`/api/media/${sha256}`);
		expect(JSON.stringify(exportedBefore[story])).not.toContain(PIXEL);
		const picture = await mf.dispatchFetch(`http://localhost/api/media/${sha256}`, { headers: { cookie: `pim_session=${ada.token}` } });
		expect([picture.status, picture.headers.get("content-type")]).toEqual([200, "image/png"]);
		sharedBefore = await sharedCopy(ada, story);
		expect(sharedBefore).toEqual([
			{ role: "user", text: "what is in this picture" },
			{ role: "agent", text: "A single pixel." },
			{ role: "user", text: "add two numbers" },
			{ role: "agent", text: "Two and two is four." },
			{ role: "user", text: "name a bird" },
			{ role: "agent", text: "Tern" },
		]);
		shared = (await get<{ link: { url: string } }>(ada, `/api/sessions/${story}/link`)).link.url.replace("/shared/", "/api/shared/");

		// Another person gets none of it: not the export, the picture, a link to it, nor the way back.
		expect(Object.keys(await exported(bo))).not.toContain(story);
		expect(JSON.stringify(await get(bo, "/api/export"))).not.toContain("Tern");
		expect((await mf.dispatchFetch(`http://localhost/api/media/${sha256}`, { headers: { cookie: `pim_session=${bo.token}` } })).status).toBe(404);
		expect((await gate(bo, "PUT", `/api/sessions/${story}/link`)).status).toBe(404);
		expect((await gate(bo, "GET", "/api/admin/families")).status).toBe(403);
		expect((await evacuate(bo, { ownerId: ada.caller.ownerId })).status).toBe(403);
		// An admin's API token is not enough: only their own browser.
		const token = (await post<{ token: string }>(ada, "/auth/tokens", { name: "script" })).token;
		const byToken = await mf.dispatchFetch("http://localhost/api/admin/families/evacuate", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ ownerId: ada.caller.ownerId }) });
		expect(byToken.status).toBe(403);
		expect((await gate(ada, "POST", "/api/admin/families/evacuate", { ownerId: ada.caller.ownerId }, "https://elsewhere.example")).status).toBe(403);
		expect(await holderOf(story)).toBe("do:family");
	});

	it("leaves a family its object's when the copy cannot be made, and nothing half copied", { timeout: 120_000 }, async () => {
		const ada = people.ada!;
		const partition = (await pool.query("SELECT partition_id FROM pim_app.conversations WHERE public_chat_id = $1", [story])).rows[0].partition_id as string;
		proxy.failOn = "pim_runtime.document_revisions (";
		const failed = await evacuate(ada, { ownerId: ada.caller.ownerId, partitionId: partition });
		proxy.failOn = undefined;
		expect(failed.body.results).toEqual([{ partitionId: partition, state: "failed", error: "unavailable" }]);
		expect(await holderOf(story)).toBe("do:family");
		for (const table of ["conversations", "entries", "record_ids", "runtime_outbox", "commit_receipts", "family_evacuations"]) {
			expect((await pool.query(`SELECT 1 FROM pim_runtime.${table} WHERE partition_id = $1`, [partition])).rows, table).toEqual([]);
		}
		// It is served and written as before.
		await talkAtGate(ada, story, "still here after a failed copy", "Still here.");
		before[story] = read(await transcriptOf(ada, story));
	});

	it("waits for a run under way to end before it hands its family back, holding what is sent meanwhile", { timeout: 240_000 }, async () => {
		const ada = people.ada!;
		midAnswer = await newChatAtGate(ada);
		unused = await newChatAtGate(ada);
		await talkAtGate(ada, midAnswer, "remember the word heron", "I will remember heron.");
		const device = client(ada);
		device.follow(midAnswer);
		await device.connected();
		let asked = model.turns.length;
		await sendAtGate(ada, midAnswer, "count slowly");
		const counting = await turnFor("count slowly", asked);
		counting.write("one, ");
		await until("the words", () => device.said().includes("one, "));
		await sendAtGate(ada, midAnswer, "then say the word", { whenBusy: "followUp" });
		await until("the follow-up queued", () => device.view.queue.length === 1);
		await restAtGate(ada, story);

		// The families at rest go; the one with a run under way stays its object's, and nothing of it is copied.
		const first = await evacuate(ada, { ownerId: ada.caller.ownerId });
		const busy = await partitionOf(midAnswer);
		expect(first.body.results.filter((result) => result.state !== "handed_back")).toEqual([{ partitionId: busy, state: "draining", running: expect.any(Number) }]);
		expect(first.body.remaining).toBe(1);
		expect(await holderOf(midAnswer)).toBe("do:family");
		expect((await pool.query("SELECT 1 FROM pim_runtime.entries WHERE partition_id = $1", [busy])).rows).toEqual([]);
		// Sent while it drains: kept by the application, not taken by the object.
		await sendAtGate(ada, midAnswer, "and one more");
		counting.finish("two, three");
		const queued = await turnFor("then say the word", asked + 1);
		queued.finish("heron");
		const done = await handBack(ada, { ownerId: ada.caller.ownerId });
		expect(done.body.results).toEqual([expect.objectContaining({ partitionId: busy, state: "handed_back" })]);

		// PostgreSQL's Runner may hold them already; no object does.
		for (const chat of [story, fork, midAnswer, unused]) expect(await holderOf(chat), chat).not.toBe("do:family");
		expect((await get<{ owners: unknown[] }>(ada, "/api/admin/families")).owners).toEqual([]);
		// Asked again, nothing is copied again.
		const partition = await partitionOf(story);
		expect((await evacuate(ada, { ownerId: ada.caller.ownerId, partitionId: partition })).body.results).toEqual([{ partitionId: partition, state: "already" }]);
		expect((await evacuate(ada, { ownerId: ada.caller.ownerId })).body).toEqual({ results: [], remaining: 0 });

		// PostgreSQL shows what the objects showed, and links and exports say the same.
		await until("the history to be projected", async () => (await transcriptOf(ada, story)).length === before[story]!.length);
		expect(read(await transcriptOf(ada, story))).toEqual(before[story]);
		expect(read(await transcriptOf(ada, fork))).toEqual(before[fork]);
		expect((await exported(ada))[story]).toEqual(before[story]);
		expect(await sharedCopy(ada, story)).toEqual([...(sharedBefore as object[]), { role: "user", text: "still here after a failed copy" }, { role: "agent", text: "Still here." }]);

		// The held message is answered by PostgreSQL's Runner, after the two the object answered: the model was asked once for each, and nothing was cut off.
		const held = await turnFor("and one more", asked + 2);
		expect(held.history).toContain("heron");
		held.finish("One more.");
		await answeredAtGate(ada, midAnswer, "One more.");
		await restAtGate(ada, midAnswer);
		expect(await usersAtGate(ada, midAnswer)).toEqual(["remember the word heron", "count slowly", "then say the word", "and one more"]);
		expect(await answersOf(ada, midAnswer)).toEqual(["I will remember heron.", "one, two, three", "heron", "One more."]);
		expect((await transcriptOf(ada, midAnswer)).filter((message) => (message as { stopReason?: string }).stopReason === "aborted")).toEqual([]);
		const stored = await transcriptOf(ada, midAnswer);
		await until("the open device to show the same", () => isDeepStrictEqual(read([...device.view.messages.values()]), read(stored)));
		device.stop();
		expect(model.turns.length).toBe(asked + 3);
	});

	it("takes a message sent while its family is being handed back exactly once, whichever gets there first", { timeout: 240_000 }, async () => {
		const ada = people.ada!;
		model.onTurn = (turn) => void setTimeout(() => turn.finish(`heard ${turn.lastUser.split("\n").at(-1)}`), 100);
		for (const [round, lead] of [0, 30, 150, -300].entries()) {
			const chat = await newChatAtGate(ada);
			await sendAtGate(ada, chat, `opening ${round}`);
			await answeredAtGate(ada, chat, `heard opening ${round}`);
			expect(await holderOf(chat)).toBe("do:family");
			const send = () => sendAtGate(ada, chat, `crossing ${round}`);
			const back = () => evacuate(ada, { ownerId: ada.caller.ownerId });
			const [, moved] = await Promise.all([lead < 0 ? wait(-lead).then(send) : send(), lead > 0 ? wait(lead).then(back) : back()]);
			expect(moved.body.results.filter((result) => result.state === "failed")).toEqual([]);
			await handBack(ada, { ownerId: ada.caller.ownerId });
			await answeredAtGate(ada, chat, `heard crossing ${round}`);
			await restAtGate(ada, chat);
			expect(await holderOf(chat)).not.toBe("do:family");
			const transcript = await transcriptOf(ada, chat);
			expect(transcript.filter((message) => message.role === "user").map(textOfMessage)).toEqual([`opening ${round}`, `crossing ${round}`]);
			expect((await answersOf(ada, chat)).filter((answer) => answer === `heard crossing ${round}`)).toHaveLength(1);
		}
		model.onTurn = undefined;
	});

	it("goes on with the same chats on PostgreSQL, forks included, and then on a Worker without families", { timeout: 240_000 }, async () => {
		const ada = people.ada!;
		const next = await talkAtGate(ada, story, "and another bird", "Gannet");
		for (const text of ["what is in this picture", "A single pixel.", "Two and two is four.", "Tern", "Still here."]) expect(next.history).toContain(text);
		expect(next.history).not.toContain("Puffin");
		const inFork = await talkAtGate(ada, fork, "what did you say in the fork", "Forked answer.");
		expect(inFork.history).toContain("Puffin");
		await talkAtGate(ada, unused, "first words ever", "Welcome.");
		expect(await holderOf(unused)).not.toBe("do:family");
		const again = (await post<{ id: string }>(ada, `/api/sessions/${story}/fork`, { at: (await transcriptOf(ada, story)).filter((message) => message.role === "assistant").at(-1)!.id })).id;
		await until("the new fork", async () => (await transcriptOf(ada, again)).length === (await transcriptOf(ada, story)).length);
		const ids = (await transcriptOf(ada, story)).map((message) => message.id);
		expect(new Set(ids).size).toBe(ids.length);

		// The Runner lets go of its leases before the Worker is replaced.
		await quiet(3_000);
		await start({ families: false });
		const last = await talkAtGate(ada, story, "after the rollback", "Served without families.");
		expect(last.history).toContain("Gannet");
		expect((await transcriptOf(ada, story)).map(textOfMessage)).toContain("what is in this picture");
		expect((await mf.dispatchFetch(shared)).status).toBe(200);
		const fresh = await newChatAtGate(ada);
		await talkAtGate(ada, fresh, "a chat made after the rollback", "Hello.");
		expect(await holderOf(fresh)).not.toBe("do:family");
	});

	it("erases the sealed copies with their account", { timeout: 120_000 }, async () => {
		const bo = people.bo!;
		await start();
		const chat = await newChatAtGate(bo);
		await talkAtGate(bo, chat, "bo keeps a secret", "Kept.");
		const scope = { ownerId: bo.caller.ownerId, partitionId: (await pool.query("SELECT partition_id FROM pim_app.conversations WHERE public_chat_id = $1", [chat])).rows[0].partition_id as string, kind: "family" as const };
		expect((await evacuate(people.ada!, { ownerId: bo.caller.ownerId })).body).toMatchObject({ remaining: 0, results: [{ state: "handed_back" }] });
		// A route still pointing at the object is refused rather than answered from the copy it keeps, for reads and writes.
		expect(await rpc(scope, "page", chat)).toMatchObject({ ok: false, code: "chat_moved" });
		await expect(rpc(scope, "submit", bo.caller, { commandId: randomUUID(), publicChatId: chat, content: "to the old place" })).rejects.toThrow("handed back to PostgreSQL");
		expect((await value(rpc<{ commits: unknown[] }>(scope, "outbox"))).commits.length).toBeGreaterThan(0);
		await app.identity.deleteSelf(bo.caller);
		await mf.dispatchFetch("http://localhost/maintenance");
		await until("the account to be erased", async () => (await pool.query("SELECT status FROM pim_app.accounts WHERE owner_id = $1", [bo.caller.ownerId])).rows[0]?.status === "deleted", 60_000);
		for (const table of ["partitions", "entries", "family_evacuations"]) expect((await pool.query(`SELECT 1 FROM pim_runtime.${table} WHERE owner_id = $1`, [bo.caller.ownerId])).rows, table).toEqual([]);
		expect(await value(rpc(scope, "status"))).toMatchObject({ alarm: null, pendingCommands: 0 });
		expect(await rpc(scope, "outbox")).toMatchObject({ ok: false, status: 404 });
	});
});

// ---- a rollback with work under way: tool calls in flight, and a handover cut short ----

/** Every request that reached the external service, counted in PostgreSQL, so that the count outlives any Worker. */
async function countEffects(): Promise<void> {
	await pool.query("CREATE TABLE effect_ledger (id bigserial PRIMARY KEY, key text, body text NOT NULL)");
	service.ledger = (key, body) => pool.query("INSERT INTO effect_ledger (key, body) VALUES ($1, $2)", [key, body]);
}
const effects = async (body: string) => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM effect_ledger WHERE body = $1", [body])).rows[0]!.n;
/** The model calls `http_request` in a new chat, on a path that decides whether the service answers. */
async function charging(person: Person, path: "ok" | "held" | "hang", body: string) {
	const chat = await newChatAtGate(person);
	const asked = model.turns.length;
	await sendAtGate(person, chat, `charge ${body}`);
	(await turnFor(`charge ${body}`, asked)).call("codemode", { code: `await tools.http_request({ method: "POST", url: "http://effects.example.com/${path}", body: "${body}" }); text("done");` });
	return { chat, scope: { ownerId: person.caller.ownerId, partitionId: await partitionOf(chat), kind: "family" as const } };
}
const toolResult = (after: number) => until("the model to be given the tool's result", () => model.turns.slice(after).find((turn) => turn.toolResult !== undefined), 60_000);
/** How far the object has written: it must not move once PostgreSQL holds the family. */
const written = async (scope: FamilyScope) => (await value(rpc<{ commits: { seq: number }[] }>(scope, "outbox"))).commits.at(-1)!.seq;
const fromObject = async (partitionId: string) => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pim_runtime.commit_receipts WHERE partition_id = $1 AND holder_id = 'do:family'", [partitionId])).rows[0]!.n;

(adminUrl ? describe : describe.skip)("conversation families handed back with a tool call in flight", () => {
	beforeAll(async () => {
		await setUp({ asLogin: true, bindings: { PIM_STOP_GRACE_MS: "1000" } });
		await countEffects();
	}, 300_000);
	afterAll(async () => {
		service.ledger = undefined;
		await tearDown();
	});

	it("waits for the call, makes it once, and leaves one writer", { timeout: 240_000 }, async () => {
		const ada = people.ada!;
		const { chat, scope } = await charging(ada, "held", "drained");
		await until("the effect", async () => (await effects("drained")) === 1);
		const asked = model.turns.length;
		const own = { ownerId: ada.caller.ownerId, partitionId: scope.partitionId };
		expect((await evacuate(ada, own)).body).toEqual({ remaining: 1, results: [{ partitionId: scope.partitionId, state: "draining", running: expect.any(Number) }] });
		await sendAtGate(ada, chat, "and the receipt?");
		expect(await holderOf(chat)).toBe("do:family");
		service.release();
		(await toolResult(asked)).finish("Charged.");
		await handBack(ada, own);
		const seq = await written(scope);
		const receipts = await fromObject(scope.partitionId);
		(await turnFor("and the receipt?", asked)).finish("Here it is.");
		await answeredAtGate(ada, chat, "Here it is.");
		await restAtGate(ada, chat);
		expect(await usersAtGate(ada, chat)).toEqual(["charge drained", "and the receipt?"]);
		expect(await answersOf(ada, chat)).toEqual(["Charged.", "Here it is."]);
		expect([await effects("drained"), model.turns.length]).toEqual([1, asked + 2]);
		expect([await written(scope), await fromObject(scope.partitionId)]).toEqual([seq, receipts]);
	});

	it("lets a person stop a run while their next message waits for PostgreSQL", { timeout: 240_000 }, async () => {
		const ada = people.ada!;
		const chat = await newChatAtGate(ada);
		let asked = model.turns.length;
		await sendAtGate(ada, chat, "go on and on");
		(await turnFor("go on and on", asked)).write("On ");
		// Stopped before these words are stored, the run would leave no answer to tell by.
		await until("the words to be kept", async () => (await chatOf(ada, chat)).messages.some((message) => textOfMessage(message) === "On "));
		const own = { ownerId: ada.caller.ownerId, partitionId: await partitionOf(chat) };
		expect((await evacuate(ada, own)).body.results).toEqual([expect.objectContaining({ state: "draining" })]);
		await sendAtGate(ada, chat, "something else");
		asked = model.turns.length;
		await post(ada, `/api/sessions/${chat}/abort`, { commandId: randomUUID() });
		await until("the run to be stopped", async () => (await transcriptOf(ada, chat)).some((message) => (message as { stopReason?: string }).stopReason === "aborted"));
		expect(model.turns.length).toBe(asked);
		await handBack(ada, own);
		(await turnFor("something else", asked)).finish("Something else.");
		await answeredAtGate(ada, chat, "Something else.");
		expect(await usersAtGate(ada, chat)).toEqual(["go on and on", "something else"]);
	});

	it("ends a call that never returns when asked to, keeping what was queued and never sending it again", { timeout: 240_000 }, async () => {
		const ada = people.ada!;
		const { chat, scope } = await charging(ada, "hang", "stuck");
		await until("the effect", async () => (await effects("stuck")) === 1);
		await sendAtGate(ada, chat, "queued behind the charge", { whenBusy: "followUp" });
		await until("the queue", async () => (await value(rpc<{ queue: unknown[] }>(scope, "page", chat))).queue.length === 1);
		const asked = model.turns.length;
		// Without `stop` it only waits: the call is still out.
		const own = { ownerId: ada.caller.ownerId, partitionId: scope.partitionId };
		for (let ask = 0; ask < 2; ask++) expect((await evacuate(ada, own)).body.results).toEqual([expect.objectContaining({ state: "draining" })]);
		await handBack(ada, { ...own, stop: true });
		expect(await holderOf(chat)).not.toBe("do:family");
		const seq = await written(scope);
		// Neither Runner nor object asks the model or the service again; the queued message is still the person's.
		await quiet(3_000);
		expect([await effects("stuck"), model.turns.length]).toEqual([1, asked]);
		expect((await pool.query("SELECT state FROM pim_runtime.external_operations WHERE partition_id = $1", [scope.partitionId])).rows).toEqual([{ state: expect.stringMatching(/^(needs_reconciliation|failed)$/) }]);
		model.onTurn = (turn) => void setTimeout(() => turn.finish(`heard ${turn.lastUser.split("\n").at(-1)}`), 100);
		await sendAtGate(ada, chat, "and after");
		await answeredAtGate(ada, chat, "heard and after");
		await restAtGate(ada, chat);
		model.onTurn = undefined;
		expect(await usersAtGate(ada, chat)).toEqual(["charge stuck", "queued behind the charge", "and after"]);
		expect([await effects("stuck"), await written(scope)]).toEqual([1, seq]);
	});

	it("does not send a call again after the object is lost with it in flight, before or after the handover", { timeout: 240_000 }, async () => {
		const ada = people.ada!;
		const { chat, scope } = await charging(ada, "hang", "lost");
		await until("the effect", async () => (await effects("lost")) === 1);
		const asked = model.turns.length;
		await start();
		(await toolResult(asked)).finish("Unsure whether that went through.");
		await answeredAtGate(ada, chat, "Unsure whether that went through.");
		await restAtGate(ada, chat);
		await handBack(ada, { ownerId: ada.caller.ownerId, partitionId: scope.partitionId });
		await quiet(3_000);
		expect([await effects("lost"), await holderOf(chat)]).toEqual([1, null]);
		expect((await pool.query("SELECT state FROM pim_runtime.external_operations WHERE partition_id = $1", [scope.partitionId])).rows).toEqual([{ state: "needs_reconciliation" }]);
	});

	it("refuses while a task that has not ended has a call of unknown outcome, and hands a call waiting on a person over", { timeout: 240_000 }, async () => {
		const ada = people.ada!;
		await pool.query("INSERT INTO pim_app.tool_permissions (owner_id, app, tool, permission) VALUES ($1, '', 'http_request', 'ask')", [ada.caller.ownerId]);
		const { chat, scope } = await charging(ada, "ok", "approved");
		const approval = await until("the approval", async () => (await pool.query("SELECT id, args->>'taskId' AS task FROM pim_app.approvals WHERE public_chat_id = $1 AND state = 'waiting'", [chat])).rows[0] as { id: string; task: string } | undefined);
		await until("the call to be parked", async () => !(await value(rpc<{ open: boolean }>(scope, "status"))).open);
		// As an operation left by a process that died would be. The tools here settle theirs before they park, so it is made by hand.
		await pool.query("INSERT INTO pim_runtime.external_operations (owner_id, operation_id, partition_id, task_id, tool_name, capability, idempotency_key, state) VALUES ($1, 'by-hand', $2, $3, 'http_request', 'http', 'by-hand', 'needs_reconciliation')", [ada.caller.ownerId, scope.partitionId, approval.task]);
		const own = { ownerId: ada.caller.ownerId, partitionId: scope.partitionId, stop: true };
		const refused = await evacuate(ada, own);
		expect(refused.body.results).toEqual([{ partitionId: scope.partitionId, state: "failed", error: "effects_uncertain" }]);
		expect(await holderOf(chat)).toBe("do:family");
		expect((await pool.query("SELECT 1 FROM pim_runtime.entries WHERE partition_id = $1", [scope.partitionId])).rows).toEqual([]);

		await pool.query("DELETE FROM pim_runtime.external_operations WHERE operation_id = 'by-hand'");
		// A parked call is nobody's process to wait for: it goes over as it is, `stop` or not, and is made once when approved.
		expect((await evacuate(ada, own)).body.results).toMatchObject([{ state: "handed_back" }]);
		expect(await effects("approved")).toBe(0);
		const asked = model.turns.length;
		await post(ada, `/api/approvals/${approval.id}/decision`, { approve: true });
		(await toolResult(asked)).finish("Charged once.");
		await answeredAtGate(ada, chat, "Charged once.");
		expect(await effects("approved")).toBe(1);
	});
});

(adminUrl ? describe : describe.skip)("a handover of a conversation family that is cut short", () => {
	beforeAll(() => setUp({ asLogin: true }), 300_000);
	afterAll(tearDown);

	/** A chat with one turn whose family is being handed back, stopped where the proxy was told to stop it; then the Worker is lost, as in a crash. */
	async function cutAt(where: "drop" | "swallow" | "delay", said: string) {
		const ada = people.ada!;
		const chat = await newChatAtGate(ada);
		await talkAtGate(ada, chat, said, `kept ${said}`);
		await quiet(2_000);
		const scope = { ownerId: ada.caller.ownerId, partitionId: await partitionOf(chat), kind: "family" as const };
		const seq = await written(scope);
		proxy.met = false;
		proxy.handover = where;
		const asked = evacuate(ada, { ownerId: ada.caller.ownerId, partitionId: scope.partitionId }).catch(() => undefined);
		await until("the COMMIT", () => proxy.met);
		if (where === "swallow") await until("PostgreSQL to take the family", async () => (await holderOf(chat)) !== "do:family");
		await start();
		await asked;
		return { ada, chat, scope, seq };
	}
	const projected = async (partitionId: string) => (await pool.query("SELECT 1 FROM pim_projection.chat_transcript_projection WHERE partition_id = $1", [partitionId])).rows.length;

	it("before COMMIT leaves the family its object's, which goes on and can be handed back again", { timeout: 240_000 }, async () => {
		const { ada, chat, scope } = await cutAt("drop", "before the commit");
		expect(await holderOf(chat)).toBe("do:family");
		await talkAtGate(ada, chat, "still the object's", "Still here.");
		expect((await pool.query("SELECT 1 FROM pim_runtime.entries WHERE partition_id = $1", [scope.partitionId])).rows).toEqual([]);
		await handBack(ada, { ownerId: ada.caller.ownerId });
		await talkAtGate(ada, chat, "now PostgreSQL's", "Moved.");
		expect(await usersAtGate(ada, chat)).toEqual(["before the commit", "still the object's", "now PostgreSQL's"]);
	});

	it("after COMMIT, before the answer and the wake, is finished by the object's alarm with no one asking", { timeout: 240_000 }, async () => {
		const { ada, chat, scope, seq } = await cutAt("swallow", "after the commit");
		// Nothing has asked for this chat since: the alarm finds PostgreSQL holds the family and wakes its Runner, which builds the transcript.
		await until("the Runner to have projected it", async () => (await projected(scope.partitionId)) > 0, 60_000);
		await expect(rpc(scope, "submit", ada.caller, { commandId: randomUUID(), publicChatId: chat, content: "by a stale route" })).rejects.toThrow("handed back to PostgreSQL");
		expect(await rpc(scope, "page", chat)).toMatchObject({ ok: false, code: "chat_moved" });
		expect((await evacuate(ada, { ownerId: ada.caller.ownerId, partitionId: scope.partitionId })).body.results).toEqual([{ partitionId: scope.partitionId, state: "already" }]);
		await talkAtGate(ada, chat, "carry on", "Carrying on.");
		expect(await usersAtGate(ada, chat)).toEqual(["after the commit", "carry on"]);
		expect(await written(scope)).toBe(seq);
	});

	it("with COMMIT still on its way when the object asks, waits for it and never writes again", { timeout: 240_000 }, async () => {
		const { ada, chat, scope, seq } = await cutAt("delay", "a slow commit");
		expect(await holderOf(chat)).toBe("do:family");
		const asked = model.turns.length;
		// Messages while PostgreSQL has not finished, one straight to the object as a stale route would and one through the Gate: the object may neither take them nor run
		// anything until it knows.
		const stale = rpc(scope, "submit", ada.caller, { commandId: randomUUID(), publicChatId: chat, content: "by a stale route" }).then(
			() => "taken",
			(error: Error) => error.message,
		);
		await sendAtGate(ada, chat, "first while unsure");
		await sendAtGate(ada, chat, "second while unsure", { whenBusy: "followUp" });
		await wait(3_000);
		expect([await holderOf(chat), await written(scope), model.turns.length]).toEqual(["do:family", seq, asked]);
		proxy.release();
		await until("PostgreSQL to take the family", async () => (await holderOf(chat)) !== "do:family");
		expect(await stale).toMatch("handed back to PostgreSQL");
		model.onTurn = (turn) => void setTimeout(() => turn.finish(`heard ${turn.lastUser.split("\n").at(-1)}`), 200);
		await answeredAtGate(ada, chat, "heard second while unsure");
		await restAtGate(ada, chat);
		model.onTurn = undefined;
		expect(await usersAtGate(ada, chat)).toEqual(["a slow commit", "first while unsure", "second while unsure"]);
		expect(await written(scope)).toBe(seq);
	});
});

// ---- commands admitted after a handover: the Gate's own wakes and the objects' own alarms, and nothing woken by hand ----

(adminUrl ? describe : describe.skip)("commands admitted after conversation families were handed back", () => {
	// As a deployment behind a proxy: search bound, and every request to the Worker carrying the ingress secret.
	beforeAll(() => setUp({ search: true, asLogin: true, bindings: { PIM_INGRESS_SECRET: "proxy-secret", PIM_DEBUG_TOKEN: "debug-token-123456" } }), 300_000);
	afterAll(tearDown);

	// A test that fails leaves nothing broken for the next.
	afterEach(async () => {
		proxy.failOn = undefined;
		for (const name of ["wakeLost", "runnerHang", "familyHang"] as const) await fault(name, false);
	});

	/** What each request to the model was last told. */
	const asked: string[] = [];
	beforeAll(() => {
		model.onTurn = (turn) => {
			const said = turn.lastUser.split("\n").at(-1)!;
			asked.push(said);
			setTimeout(() => turn.finish(`heard ${said}`), 200);
		};
	});
	afterAll(() => void (model.onTurn = undefined));

	/** The chat has the message once, one answer to it, and the model was asked once. */
	async function answeredOnce(chat: string, text: string): Promise<void> {
		const ada = people.ada!;
		await answeredAtGate(ada, chat, `heard ${text}`);
		await restAtGate(ada, chat);
		expect((await usersAtGate(ada, chat)).filter((said) => said === text)).toHaveLength(1);
		expect((await answersOf(ada, chat)).filter((answer) => answer === `heard ${text}`)).toHaveLength(1);
		expect(asked.filter((said) => said === text)).toHaveLength(1);
	}
	const nothingWaits = () =>
		until("no command to be left waiting", async () => (await pool.query("SELECT 1 FROM pim_app.command_inbox UNION ALL SELECT 1 FROM pim_runtime.command_inbox WHERE done_at IS NULL")).rowCount === 0, 60_000);
	/** A chat of PostgreSQL's that was a family's, empty until now. */
	async function movedChat(): Promise<string> {
		const chat = await newChatAtGate(people.ada!);
		await handBack(people.ada!, { ownerId: people.ada!.caller.ownerId, partitionId: await partitionOf(chat) });
		return chat;
	}
	const runnerStatus = async () => {
		const response = await mf.dispatchFetch(`http://localhost/internal/runner-status?ownerId=${people.ada!.caller.ownerId}`, { headers: { "x-pim-debug": "debug-token-123456", "x-pim-ingress-secret": "proxy-secret" } });
		expect(response.status).toBe(200);
		return (await response.json()) as { lastError: { source: string; category: string; code?: string } | null; lastStall: { step: string } | null; nextAlarm: number | null };
	};

	it("answers what is sent to both holders after an empty and a populated family were handed back", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		const [empty, other, full] = [await newChatAtGate(ada), await newChatAtGate(ada), await newChatAtGate(ada)];
		await sendAtGate(ada, full, "first of full");
		await answeredOnce(full, "first of full");
		await until("search to find it", async () => (await search(ada, "first of full")).hits.length > 0);
		await handBack(ada, { ownerId: ada.caller.ownerId, partitionId: await partitionOf(empty) });
		await sendAtGate(ada, empty, "into the empty one");
		await answeredOnce(empty, "into the empty one");
		await handBack(ada, { ownerId: ada.caller.ownerId, partitionId: await partitionOf(full) });
		await Promise.all([sendAtGate(ada, full, "after the handover"), sendAtGate(ada, other, "still a family")]);
		await answeredOnce(full, "after the handover");
		await answeredOnce(other, "still a family");
		// PostgreSQL's Runner may still hold the one it just answered; no object does.
		expect(await holderOf(full)).not.toBe("do:family");
		expect(await holderOf(other)).toBe("do:family");
		await nothingWaits();
		// At rest the Runner holds no alarm.
		await until("the Runner to sleep", async () => (await runnerStatus()).nextAlarm === null, 60_000);
	});

	it("serves every other chat while one PostgreSQL partition cannot be opened, and answers it once it can", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		const [broken, family] = [await movedChat(), await newChatAtGate(ada)];
		await quiet(2_000);
		// Only the PostgreSQL Runner's open reads this.
		proxy.failOn = "owner_id_allocators WHERE owner_id = $1\0";
		await sendAtGate(ada, broken, "into the broken one");
		await wait(2_000);
		await sendAtGate(ada, family, "past the broken one");
		await answeredOnce(family, "past the broken one");
		// Tried again now and then, not in a loop (which tried hundreds of times in this long).
		const before = logged.length;
		await wait(10_000);
		expect(logged.slice(before).match(/runner error: relation/g)?.length ?? 0).toBeLessThanOrEqual(5);
		// PostgreSQL's code for a relation that is not there, and nothing of what it said.
		expect((await runnerStatus()).lastError).toEqual({ at: expect.any(Number), source: "runner", category: "database", code: "42P01" });
		proxy.failOn = undefined;
		await answeredOnce(broken, "into the broken one");
		await nothingWaits();
	});

	it("is taken up by its own alarm when the Runner is lost in the middle of a drain", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		const chat = await movedChat();
		await quiet(2_000);
		await fault("runnerHang", true);
		await sendAtGate(ada, chat, "while the Runner is lost");
		await until("the command to reach the runtime", async () => (await pool.query("SELECT 1 FROM pim_runtime.command_inbox WHERE done_at IS NULL")).rowCount! > 0);
		await start({ search: true });
		await answeredOnce(chat, "while the Runner is lost");
		await nothingWaits();
	});

	it("resets a Runner whose drain stopped moving, and finishes what waited behind it", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		const [stuck, family] = [await movedChat(), await newChatAtGate(ada)];
		await quiet(2_000);
		await fault("runnerHang", "stall");
		await sendAtGate(ada, stuck, "into a stuck drain");
		await wait(1_000);
		await sendAtGate(ada, family, "behind a stuck drain");
		await answeredOnce(stuck, "into a stuck drain");
		await answeredOnce(family, "behind a stuck drain");
		expect((await runnerStatus()).lastStall?.step).toContain("start");
		await nothingWaits();
	});

	it("has maintenance make up a wake that never reached the Runner", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		const chat = await movedChat();
		await quiet(2_000);
		await fault("wakeLost", true);
		await sendAtGate(ada, chat, "nobody was woken");
		await wait(3_000);
		expect(asked).not.toContain("nobody was woken");
		await fault("wakeLost", false);
		await answeredOnce(chat, "nobody was woken");
		await nothingWaits();
	});

	it("does not let a family that never takes its command hold up another chat", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		const [silent, family] = [await newChatAtGate(ada), await newChatAtGate(ada)];
		await fault("familyHang", await partitionOf(silent));
		await sendAtGate(ada, silent, "to a silent family");
		await sendAtGate(ada, family, "behind a silent family");
		await answeredOnce(family, "behind a silent family");
		expect(asked).not.toContain("to a silent family");
		await fault("familyHang", false);
		await answeredOnce(silent, "to a silent family");
		await nothingWaits();
	});
});

// ---- maintenance's sweep for commands whose wake was lost, read as the deployment's login ----

(adminUrl ? describe : describe.skip)("maintenance's look for commands still waiting", () => {
	beforeAll(() => setUp({ asLogin: true }), 300_000);
	afterAll(async () => {
		await closeWorkerPools("maintenance");
		await tearDown();
	});

	class Probe extends MaintenanceDO {
		owners = (limit: number) => this.waitingOwnerIds(limit);
		next = () => this.nextDueAt();
	}
	/** A command of this owner's, waiting since now, claimed or put off by `later` seconds. */
	async function waiting(person: Person, later: { claimed?: number; available?: number } = {}): Promise<void> {
		const ownerId = person.caller.ownerId;
		const chat = await app.conversations.create(person.caller, {});
		await pool.query("INSERT INTO pim_app.accepted_commands (owner_id, command_id, kind, public_chat_id, pi_request_id, payload) VALUES ($1, $2::text, 'user_message', $2::uuid, $2::text, '{}'::jsonb)", [ownerId, chat]);
		await pool.query("INSERT INTO pim_app.command_inbox (owner_id, command_id, available_at, claimed_until) VALUES ($1, $2, now() + make_interval(secs => $3), now() + make_interval(secs => $4::int))", [ownerId, chat, later.available ?? 0, later.claimed ?? null]);
	}

	it("gets to every owner though the first ones never move, and leaves a command that is not due until it is", { timeout: 120_000 }, async () => {
		const probe = new Probe(new FakeDOContext() as never, { PIM_DATABASE_URL: databaseUrl });
		const owners = [];
		for (const name of ["wim", "wren", "wyn", "cleo", "lark"]) owners.push(await newPerson(name));
		const [claimed, later] = owners.splice(3) as [Person, Person];
		owners.sort((a, b) => (a.caller.ownerId < b.caller.ownerId ? -1 : 1));
		for (const person of owners) await waiting(person);
		await waiting(claimed, { claimed: 3_600 });
		await waiting(later, { available: 7_200 });
		const [first, second, third] = owners.map((person) => person.caller.ownerId);
		// Nothing is taken between passes, as with commands that fail for good.
		expect([await probe.owners(2), await probe.owners(2), await probe.owners(2)]).toEqual([[first, second], [third, first], [second, third]]);
		expect((await probe.next())! - Date.now()).toBeLessThanOrEqual(30_000);

		await pool.query("DELETE FROM pim_app.command_inbox WHERE owner_id = ANY($1)", [[first, second, third]]);
		expect(await probe.owners(2)).toEqual([]);
		const until_ = (await probe.next())! - Date.now();
		expect(until_).toBeGreaterThan(3_500_000);
		expect(until_).toBeLessThanOrEqual(3_600_000);
	});
});

// ---- adversarial: two devices at once, an object lost mid-turn, a long outage, and who may see what ----

type Frame = { type: string; topic?: string; cursor?: string; kind?: string; data?: unknown };
/** A socket to the Gate as a client that keeps every frame it is sent, following one chat from a cursor. */
async function raw(person: Person, chat: string, cursor: string) {
	const response = await mf.dispatchFetch("http://localhost/api/ws", { headers: { upgrade: "websocket", cookie: `pim_session=${person.token}`, origin: "http://localhost" } });
	const socket = response.webSocket!;
	const frames: Frame[] = [];
	socket.accept();
	socket.addEventListener("message", (event) => {
		const frame = JSON.parse(event.data as string) as Frame;
		if (frame.topic === `chat:${chat}`) frames.push(frame);
	});
	socket.send(JSON.stringify({ type: "subscribe", topic: `chat:${chat}`, cursor }));
	const events = () => frames.filter((frame) => frame.type === "event" || frame.type === "coalesced_progress");
	return {
		frames,
		events,
		/** Where it would resume from. */
		cursor: () => events().at(-1)?.cursor ?? cursor,
		close: () => socket.close(1000),
	};
}
const commitOf = (cursor: string) => Number(cursor.split(":")[2]);
/** What a frame says of messages that are committed: not the passing states of an answer still being written. */
const committed = (frames: Frame[]) =>
	frames.flatMap((frame) => {
		const data = frame.data as { events?: { kind: string; data: unknown }[] };
		const events = frame.kind === "batch" ? data.events! : [{ kind: frame.kind!, data: frame.data }];
		return events.flatMap((event) => {
			if (event.kind === "message") return [`${commitOf(frame.cursor!)} message ${(event.data as { message: { id: string } }).message.id}`];
			if (event.kind === "message.removed") return [`${commitOf(frame.cursor!)} removed ${(event.data as { ids: string[] }).ids.join()}`];
			return [];
		});
	});

const scopeOf = async (person: Person, chat: string): Promise<FamilyScope> => ({
	ownerId: person.caller.ownerId,
	partitionId: (await pool.query("SELECT partition_id FROM pim_app.conversations WHERE public_chat_id = $1", [chat])).rows[0].partition_id as string,
	kind: "family",
});
/** Waits until the chat's family has nothing left to apply or run. */
const atRest = async (person: Person, chat: string) => {
	const scope = await scopeOf(person, chat);
	await until("the family to come to rest", async () => {
		const pending = (await pool.query("SELECT 1 FROM pim_app.accepted_commands WHERE public_chat_id = $1 AND state = 'inbox_accepted'", [chat])).rowCount;
		const status = await value(rpc<{ pendingCommands: number; open: boolean }>(scope, "status"));
		return !pending && status.pendingCommands === 0 && !status.open;
	}, 60_000);
};

(adminUrl ? describe : describe.skip)("conversation families under races, restarts and outages", () => {
	beforeAll(() => setUp({ search: true, asLogin: true }), 300_000);
	afterAll(tearDown);

	/** The model answers each request by itself, a little later, naming what it was last told. */
	const answering = (after = 200) => {
		model.onTurn = (turn) => void setTimeout(() => turn.finish(`heard ${turn.lastUser.split("\n").at(-1)}`), after);
	};
	/** Both at once, or the one given a head start of `lead` ms: the first when it is positive, the second when negative. */
	const raced = <A, B>(first: () => Promise<A>, second: () => Promise<B>, lead: number): Promise<[A, B]> =>
		Promise.all([lead < 0 ? wait(-lead).then(first) : first(), lead > 0 ? wait(lead).then(second) : second()]);
	const secondDevice = async () => ({ ...people.ada!, ...(await signIn(people.ada!.caller.ownerId)) });
	const usersOf = async (person: Person, chat: string) => (await transcriptOf(person, chat)).filter((message) => message.role === "user").map(textOfMessage);
	const talked = async (person: Person, chat: string, text: string) => {
		await sendAtGate(person, chat, text);
		await answeredAtGate(person, chat, `heard ${text}`);
	};

	it("settles a message and a stop sent at once from two devices, losing and repeating nothing", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		const phone = await secondDevice();
		answering(400);
		const chat = await newChatAtGate(ada);
		await talked(ada, chat, "hello");
		const sent: { text: string; commandId: string }[] = [];
		// At once, the stop just after or well after the message, and the stop first.
		for (const [round, lead] of [0, 0, 50, 150, 1_500, -300].entries()) {
			const text = `race ${round}`;
			const commandId = randomUUID();
			sent.push({ text, commandId });
			const send = () => post(ada, `/api/sessions/${chat}/messages`, { commandId, text });
			const stop = () => post(phone, `/api/sessions/${chat}/abort`, { commandId: randomUUID() });
			await (round % 2 ? raced(stop, send, -lead) : raced(send, stop, lead));
			await atRest(ada, chat);
		}
		const scope = await scopeOf(ada, chat);
		const users = await usersOf(ada, chat);
		expect(new Set(users).size).toBe(users.length);
		for (const { text, commandId } of sent) {
			const ledger = (await pool.query("SELECT state, pi_request_id FROM pim_app.accepted_commands WHERE command_id = $1", [commandId])).rows[0];
			expect(ledger.state).toBe("runtime_committed");
			const submission = (await (await mf.dispatchFetch(`http://localhost/?name=family:${scope.ownerId}:${scope.partitionId}`, { method: "POST", body: JSON.stringify({ method: "submission", args: [scope, chat, ledger.pi_request_id] }) })).json()) as { status: string };
			// Taken once: answered, or withdrawn by the stop before the agent read it.
			expect(["done", "unanswered"], `${text}: ${submission.status}`).toContain(submission.status);
			if (submission.status === "done") expect(users).toContain(text);
			expect((await answersOf(ada, chat)).filter((answer) => answer === `heard ${text}`).length).toBeLessThanOrEqual(1);
		}
		// The races went both ways: some turns were stopped, and some answered.
		const heard = (await answersOf(ada, chat)).filter((answer) => answer.startsWith("heard race"));
		expect(heard.length).toBeGreaterThan(0);
		expect(heard.length).toBeLessThan(sent.length);
		await talked(ada, chat, "after the races");
		model.onTurn = undefined;
	});

	it("leaves nothing of a chat deleted while another device sends to it", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		const phone = await secondDevice();
		answering(500);
		const outcomes: number[] = [];
		// At once, the message well first, and the delete well first.
		for (const [round, lead] of [0, 500, -500, 10].entries()) {
			const chat = await newChatAtGate(ada);
			await talked(ada, chat, `opening ${round}`);
			const scope = await scopeOf(ada, chat);
			const send = () => gate(phone, "POST", `/api/sessions/${chat}/messages`, { commandId: randomUUID(), text: `into the void ${round}` });
			const remove = () => gate(ada, "DELETE", `/api/sessions/${chat}`);
			const [sent, deleted] = await raced(send, remove, lead);
			expect(deleted.status).toBe(200);
			expect([200, 202, 404]).toContain(sent.status);
			outcomes.push(sent.status);
			await atRest(ada, chat);
			expect((await value(rpc<{ pendingCommands: number; open: boolean }>(scope, "status"))).open).toBe(false);
			expect((await gate(ada, "GET", `/api/snapshot/chat/${chat}`)).status).toBe(404);
			expect((await sidebarOf(ada)).map((row) => row.chatId)).not.toContain(chat);
			expect(JSON.stringify(await get(ada, "/api/export"))).not.toContain(`into the void ${round}`);
		}
		expect(outcomes[1]).toBe(202);
		expect(outcomes[2]).toBe(404);
		model.onTurn = undefined;
	});

	it("forks a chat or refuses to while another device deletes it, never half", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		const phone = await secondDevice();
		answering();
		const outcomes: number[] = [];
		// At once, the delete part way into the fork, the fork well first, and the delete well first.
		for (const [round, lead] of [0, 40, 1_500, -500].entries()) {
			const parent = await newChatAtGate(ada);
			await talked(ada, parent, `keep this ${round}`);
			const before = read(await transcriptOf(ada, parent));
			const at = before.filter((message) => message.role === "assistant").at(-1)!.id;
			const fork = () => gate<{ id: string }>(phone, "POST", `/api/sessions/${parent}/fork`, { at });
			const remove = () => gate(ada, "DELETE", `/api/sessions/${parent}`);
			const [forked, deleted] = await raced(fork, remove, lead);
			expect(deleted.status).toBe(200);
			expect([200, 400, 404]).toContain(forked.status);
			outcomes.push(forked.status);
			const made = (await pool.query("SELECT public_chat_id::text AS id FROM pim_app.conversations WHERE forked_from = $1 AND deleted_at IS NULL", [parent])).rows.map((row) => row.id as string);
			if (forked.status !== 200) {
				expect(made).toEqual([]);
				continue;
			}
			expect(made).toEqual([forked.body.id]);
			await until("the fork to hold what it was made from", async () => isDeepStrictEqual(read(await transcriptOf(ada, forked.body.id)), before));
			let history = "";
			const answer = model.onTurn!;
			model.onTurn = (turn) => (history = turn.history, answer(turn));
			await talked(ada, forked.body.id, `go on ${round}`);
			expect(history).toContain(`keep this ${round}`);
			model.onTurn = answer;
			expect((await gate(ada, "GET", `/api/snapshot/chat/${parent}`)).status).toBe(404);
		}
		expect(outcomes[2]).toBe(200);
		expect(outcomes[3]).toBe(404);
		model.onTurn = undefined;
	});

	it("never answers a search with a title renamed away, however far behind the index is", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		answering();
		const chat = await newChatAtGate(ada);
		await talked(ada, chat, "the wren sings");
		expect((await gate(ada, "PUT", `/api/sessions/${chat}`, { title: "Goldcrest diary" })).status).toBe(200);
		await found(ada, "goldcrest", (result) => result.hits.length === 1);
		await fault("queueLost", true);
		await Promise.all([
			gate(ada, "PUT", `/api/sessions/${chat}`, { title: "Dunnock diary" }),
			sendAtGate(ada, chat, "and the dunnock hops"),
		]);
		await answeredAtGate(ada, chat, "heard and the dunnock hops");
		// The index still has the old title and none of the new words: nothing stale is shown, and it says it is behind.
		expect((await indexed(ada.caller.ownerId, "goldcrest")).length).toBeGreaterThan(0);
		const lagging = await search(ada, "goldcrest");
		expect(lagging.hits.filter((hit) => hit.messageId === undefined)).toEqual([]);
		await fault("queueLost", false);
		const caught = await found(ada, "dunnock", (result) => result.index.complete && result.hits.length === 3, 150_000);
		expect(caught.hits.filter((hit) => hit.messageId === undefined).map((hit) => hit.title)).toEqual(["Dunnock diary"]);
		expect((await search(ada, "goldcrest")).hits).toEqual([]);
		model.onTurn = undefined;
	});

	it("replays exactly from a device's cursor after the object is lost mid-answer and mid-tool-call", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		answering();
		const chat = await newChatAtGate(ada);
		await talked(ada, chat, "start");
		model.onTurn = undefined;
		const origin = (await chatOf(ada, chat)).liveCursor!;

		/** Follows from `from`, loses the object once `lose` says to, finishes the turn, and resumes from the last frame heard. */
		const across = async (from: string, turn: () => Promise<void>, finish: () => Promise<void>) => {
			const first = await raw(ada, chat, from);
			await turn();
			await until("something of it on the socket", () => first.events().length > 0);
			await start({ search: true });
			const resumed = first.cursor();
			first.close();
			await finish();
			await atRest(ada, chat);
			const second = await raw(ada, chat, resumed);
			const whole = await raw(ada, chat, from);
			const last = (await chatOf(ada, chat)).liveCursor!;
			await until("both sockets to catch up", () => second.cursor() === last && whole.cursor() === last);
			const heard = [...first.events(), ...second.events()];
			const commits = heard.map((frame) => commitOf(frame.cursor!));
			// Nothing twice, nothing out of order, nothing at or before where it began, and no reload.
			expect(commits).toEqual([...new Set(commits)].sort((a, b) => a - b));
			expect(commits[0]).toBeGreaterThan(commitOf(from));
			expect([...first.frames, ...second.frames].filter((frame) => frame.type === "snapshot_required")).toEqual([]);
			// And every message the log holds, once: what one socket replaying it all from the start is told.
			expect(committed(heard)).toEqual(committed(whole.events()));
			expect(committed(heard).length).toBeGreaterThan(0);
			second.close();
			whole.close();
			return last;
		};

		let asked = model.turns.length;
		const after = await across(
			origin,
			async () => {
				await sendAtGate(ada, chat, "a long answer");
				(await turnFor("a long answer", asked)).write("part one ");
			},
			async () => (await until("the model to be asked again", () => model.turns[asked + 1], 60_000)).finish("the whole answer"),
		);
		await answeredAtGate(ada, chat, "the whole answer");

		asked = model.turns.length;
		const sent = service.requests.length;
		await across(
			after,
			async () => {
				await sendAtGate(ada, chat, "call and wait");
				(await turnFor("call and wait", asked)).call("codemode", { code: 'await tools.http_request({ method: "POST", url: "http://effects.example.com/hang", body: "once" });' });
				await until("the effect", () => service.requests.length > sent);
			},
			async () => (await until("the model to hear the call was lost", () => model.turns.slice(asked + 1).find((turn) => turn.toolResult !== undefined), 60_000)).finish("I could not tell."),
		);
		await answeredAtGate(ada, chat, "I could not tell.");
		expect(service.requests.length).toBe(sent + 1);
		expect(await usersOf(ada, chat)).toEqual(["start", "a long answer", "call and wait"]);
	});

	it("rebuilds a lost index from the families after a long outage and a trimmed outbox, while chats go on streaming", { timeout: 300_000 }, async () => {
		const ada = people.ada!;
		answering();
		const one = await newChatAtGate(ada);
		const two = await newChatAtGate(ada);
		await talked(ada, one, "avocet one");
		await talked(ada, two, "avocet two");
		await found(ada, "avocet", (result) => result.index.complete && result.hits.length === 4, 150_000);
		for (const chat of [one, two]) await exported(await scopeOf(ada, chat).then((scope) => ({ id: chat, scope })));

		// The index and the queue go, for long enough that more is said and every outbox is trimmed as far as it may be.
		await fault("indexDown", true);
		await fault("queueLost", true);
		await talked(ada, one, "avocet three");
		await talked(ada, two, "avocet four");
		for (const chat of [one, two]) {
			const scope = await scopeOf(ada, chat);
			const outbox = await value(rpc<Outbox>(scope, "outbox", { limit: 1_000 }));
			await value(rpc(scope, "trimOutbox", outbox.commits.at(-1)!.seq));
			await until("the trim", async () => !(await value(rpc<{ trimPending: boolean }>(scope, "status"))).trimPending);
		}
		// An answer is streaming when the runtime goes down and the index is lost with it.
		model.onTurn = undefined;
		const asked = model.turns.length;
		await sendAtGate(ada, one, "avocet five");
		(await turnFor("avocet five", asked)).write("heard ");
		await mf.dispose();
		const lost = (await readdir(persist)).filter((name) => name.includes("UserIndexDO"));
		expect(lost.length).toBeGreaterThan(0);
		for (const name of lost) await rm(join(persist, name), { recursive: true });
		mf = undefined as never;
		await start({ search: true });
		(await until("the model to be asked again", () => model.turns[asked + 1], 90_000)).finish("heard avocet five");
		await answeredAtGate(ada, one, "heard avocet five");
		answering();
		await talked(ada, two, "avocet six");

		// Everything said before, during and after the outage is found again, each message once.
		const whole = await found(ada, "avocet", (result) => result.index.complete && result.hits.length === 12, 240_000);
		expect(new Set(whole.hits.map((hit) => `${hit.chatId}/${hit.messageId}`)).size).toBe(12);
		expect(await usersOf(ada, one)).toEqual(["avocet one", "avocet three", "avocet five"]);
		expect(await usersOf(ada, two)).toEqual(["avocet two", "avocet four", "avocet six"]);
		model.onTurn = undefined;
	});

	it("shows nobody else a family's words by search, link or export, and never stands in PostgreSQL for a family", { timeout: 180_000 }, async () => {
		const ada = people.ada!;
		const bo = people.bo!;
		answering();
		const chat = await newChatAtGate(ada);
		await talked(ada, chat, "the bittern booms in secret");
		await found(ada, "bittern", (result) => result.hits.length === 2);
		const { link } = await post<{ link: { url: string; id: string } }>(ada, `/api/sessions/${chat}/link`, undefined, "PUT");
		const page = link.url.replace("/shared/", "/api/shared/");

		expect((await search(bo, "bittern")).hits).toEqual([]);
		expect(await indexed(bo.caller.ownerId, "bittern")).toEqual([]);
		expect(JSON.stringify(await get(bo, "/api/export"))).not.toContain("bittern");
		expect((await gate(bo, "GET", `/api/sessions/${chat}/link`)).body).toEqual({ link: null });
		expect((await gate(bo, "PUT", `/api/sessions/${chat}/link`)).status).toBe(404);
		expect((await gate(bo, "DELETE", `/api/sessions/${chat}/link`)).status).toBeLessThan(300);
		// The owner's link stands, and reads only under the owner's name.
		expect((await mf.dispatchFetch(page)).status).toBe(200);
		expect((await mf.dispatchFetch(page.replace(ada.caller.ownerId, bo.caller.ownerId))).status).toBe(404);

		// With the family not answering, each read fails: none is served empty from PostgreSQL, which holds none of it.
		await fault("familyDown", true);
		for (const [method, path] of [["GET", `/api/snapshot/chat/${chat}`], ["GET", `/api/sessions/${chat}/messages`], ["GET", "/api/export"], ["PUT", `/api/sessions/${chat}/link`]] as const) {
			const answer = await gate(ada, method, path);
			expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body).slice(0, 200)}`).toBeGreaterThanOrEqual(500);
		}
		// The copy made before stays as it was.
		expect((await mf.dispatchFetch(page)).status).toBe(200);
		await fault("familyDown", false);
		expect(JSON.stringify(await get(ada, "/api/export"))).toContain("bittern");

		expect((await gate(ada, "DELETE", `/api/sessions/${chat}/link`)).status).toBeLessThan(300);
		expect((await mf.dispatchFetch(page)).status).toBe(404);
		model.onTurn = undefined;
	});
});

// ---- the native client (`apps/native/crates/pim-client`): the requests it makes, with its token and nothing a browser adds ----

// Run against a family's chats and, with `PIM_FAMILY_CHATS=off`, against PostgreSQL's: the same requests must be answered the same way.
describe.each([
	["conversation families", {} as Record<string, string>],
	["PostgreSQL", { PIM_FAMILY_CHATS: "off" }],
])("the native client against %s", (kept, bindings) => {
	const family = kept === "conversation families";
	if (!adminUrl) return it.skip("needs PostgreSQL");
	beforeAll(() => setUp({ asLogin: true, bindings }), 300_000);
	afterAll(tearDown);

	let token = "";
	const request = (method: string, path: string, body?: unknown) =>
		mf.dispatchFetch(`http://localhost${path}`, {
			method,
			headers: { authorization: `Bearer ${token}`, accept: "application/json", "user-agent": "pim-native/0.1.0", ...(body === undefined ? {} : { "content-type": "application/json" }) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const call = async <T = any>(method: string, path: string, body?: unknown): Promise<T> => {
		const response = await request(method, path, body);
		const text = await response.text();
		expect(response.status, `${method} ${path}: ${text.slice(0, 300)}`).toBeLessThan(300);
		return (text ? JSON.parse(text) : undefined) as T;
	};
	/** Its Live socket: the token in a header, no cookie and no Origin, topics subscribed from their snapshots' cursors. */
	async function live() {
		const response = await mf.dispatchFetch("http://localhost/api/ws", { headers: { upgrade: "websocket", authorization: `Bearer ${token}` } });
		expect(response.status).toBe(101);
		const socket = response.webSocket!;
		const frames: Frame[] = [];
		let closed: number | undefined;
		socket.accept();
		socket.addEventListener("message", (event) => frames.push(JSON.parse(event.data as string) as Frame));
		socket.addEventListener("close", (event) => (closed = event.code));
		return {
			frames,
			closed: () => closed,
			subscribe: (topic: string, cursor?: string | null) => socket.send(JSON.stringify({ type: "subscribe", topic, ...(cursor ? { cursor } : {}) })),
			/** The latest text of each message of a chat the frames told of. */
			said(chat: string) {
				const messages = new Map<string, Message>();
				for (const frame of frames.filter((f) => f.topic === `chat:${chat}` && f.kind)) {
					const data = frame.data as { events?: { kind: string; data: any }[] };
					for (const event of frame.kind === "batch" ? data.events! : [{ kind: frame.kind!, data: frame.data as any }]) {
						if (event.kind === "message" || event.kind === "message.partial") {
							if (event.data.replaces !== undefined) messages.delete(event.data.replaces);
							messages.set(event.data.message.id, event.data.message);
						} else if (event.kind === "message.removed") for (const id of event.data.ids) messages.delete(id);
					}
				}
				return [...messages.values()].map(textOfMessage).filter(Boolean);
			},
			close: () => socket.close(1000),
		};
	}
	const chatPage = (chat: string) => call<Omit<Page, "messages"> & { messages: (Message & { stopReason?: string })[] }>("GET", `/api/snapshot/chat/${chat}?limit=100`);
	const answered = (chat: string, text: string) => until(`the answer ${text}`, async () => (await chatPage(chat)).messages.some((message) => message.role === "assistant" && !message.partial && textOfMessage(message) === text), 60_000);
	/** Not at work, and every command taken: the Worker tells of a PostgreSQL chat's command a little after its run has taken it. */
	const resting = async (chat: string) => {
		await until("the chat to come to rest", async () => (await call<{ sessions: Row[] }>("GET", "/api/snapshot/sidebar?limit=50")).sessions.find((row) => row.chatId === chat)?.busy === false, 60_000);
		// Read from the ledger itself: polled through the API this would meet the token's rate limit.
		await until("its messages to be taken", async () => (await pool.query("SELECT 1 FROM pim_app.accepted_commands WHERE public_chat_id = $1 AND state = 'inbox_accepted' AND kind IN ('user_message', 'retry_from', 'compact')", [chat])).rowCount === 0, 60_000);
	};

	it("follows, sends, steers, stops, retries, forks, compacts, finishes and reconnects as it does on PostgreSQL", { timeout: 240_000 }, async () => {
		const ada = people.ada!;
		token = (await post<{ token: string }>(ada, "/auth/tokens", { name: "native" })).token;
		expect((await call("GET", "/api/account")).username).toBe("ada");
		const agent = (await call<{ agents: { id: string; default?: boolean }[] }>("GET", "/api/agents")).agents[0]!;
		const model_ = (await call<{ choices: { provider: string; id: string }[] }>("GET", "/api/model")).choices[0]!;
		const sidebar = await call<{ sessions: Row[]; liveCursor: string | null }>("GET", "/api/snapshot/sidebar?limit=50");
		const socket = await live();
		socket.subscribe("sidebar", sidebar.liveCursor);
		const chat = (await call<{ id: string }>("POST", "/api/sessions", { agent: agent.id })).id;
		expect((await holderOf(chat)) === "do:family").toBe(family);
		socket.subscribe(`chat:${chat}`, (await chatPage(chat)).liveCursor);
		await call("PUT", `/api/sessions/${chat}/model`, { provider: model_.provider, id: model_.id });
		await call("PUT", `/api/sessions/${chat}/thinking`, { level: "high" });

		// A message with a picture, as both apps send one.
		const operation = () => ({ operationId: randomUUID() });
		const send = async (text: string, extra: Record<string, unknown> = {}) => {
			const id = operation().operationId;
			await call("POST", `/api/sessions/${chat}/messages`, { content: text, text, operationId: id, commandId: id, ...extra });
		};
		let asked = model.turns.length;
		const id = randomUUID();
		await call("POST", `/api/sessions/${chat}/messages`, { content: [{ type: "text", text: "what is this" }, { type: "image", data: PIXEL, mimeType: "image/png" }], text: "what is this", operationId: id, commandId: id });
		(await turnFor("what is this", asked)).write("A pi");
		await until("the answer as it streams", () => socket.said(chat).includes("A pi"));
		model.turns[asked]!.finish("xel.");
		await answered(chat, "A pixel.");
		await until("the answer on the socket", () => socket.said(chat).includes("A pixel."));
		await resting(chat);
		const picture = (await chatPage(chat)).messages[0]!.parts.find((part) => part.type === "image") as unknown as { url: string };
		const bytes = await request("GET", picture.url);
		expect([bytes.status, bytes.headers.get("content-type")]).toEqual([200, "image/png"]);
		// One cut short is refused rather than kept in the chat.
		const cut = randomUUID();
		expect((await request("POST", `/api/sessions/${chat}/messages`, { content: [{ type: "image", data: PIXEL.slice(0, 40), mimeType: "image/png" }], text: "", operationId: cut, commandId: cut })).status).toBe(400);

		// Queued behind a run: one is steered into it, another taken back.
		asked = model.turns.length;
		await send("take your time");
		(await turnFor("take your time", asked)).write("Taking ");
		await send("join in now");
		await send("forget this one");
		const queue = await until("both queued", async () => {
			const found = (await chatPage(chat)).queue;
			return found.length === 2 && found;
		});
		await call("POST", `/api/sessions/${chat}/queue/${queue[0]!.id}/steer`, {});
		await call("DELETE", `/api/sessions/${chat}/queue/${queue[1]!.id}`);
		await until("the queue to show it", async () => (await chatPage(chat)).queue.length === 1);
		model.turns[asked]!.finish("my time.");
		const steered = await turnFor("join in now", asked + 1);
		steered.finish("Joined.");
		await answered(chat, "Joined.");
		await resting(chat);
		expect(JSON.stringify((await chatPage(chat)).messages)).not.toContain("forget this one");

		asked = model.turns.length;
		await send("stop me");
		(await turnFor("stop me", asked)).write("Going ");
		await until("the words", () => socket.said(chat).includes("Going "));
		await call("POST", `/api/sessions/${chat}/abort`, { commandId: randomUUID() });
		await resting(chat);

		// A held run asked again, then a retry from a message.
		model.refuseNext = 401;
		await send("refused at first");
		await until("the refusal", async () => (await chatPage(chat)).messages.at(-1)!.stopReason === "error");
		asked = model.turns.length;
		await call("POST", `/api/sessions/${chat}/retry`, {});
		(await turnFor("refused at first", asked)).finish("Now answered.");
		await answered(chat, "Now answered.");
		await resting(chat);
		const own = (await chatPage(chat)).messages.find((message) => textOfMessage(message) === "refused at first")!;
		asked = model.turns.length;
		await call("POST", `/api/sessions/${chat}/messages/${own.id}/retry`, { commandId: `retry-${randomUUID()}` });
		(await turnFor("refused at first", asked)).finish("Answered again.");
		await answered(chat, "Answered again.");
		await resting(chat);

		const at = (await chatPage(chat)).messages.filter((message) => message.role === "assistant").at(-1)!.id;
		const fork = await call<{ id: string }>("POST", `/api/sessions/${chat}/fork`, { at });
		expect((await holderOf(fork.id)) === "do:family").toBe(family);
		await until("the fork to hold what it was made from", async () => (await chatPage(fork.id)).messages.length === (await chatPage(chat)).messages.length);

		// Once there is enough to summarize: what is left of the context, what it cost, and compaction.
		for (const word of ["first", "second"]) {
			asked = model.turns.length;
			await send(`${word} long passage ${"lorem ipsum ".repeat(6_000)}`);
			(await turnFor(`${word} long passage`, asked)).finish(`${word} passage read`, 60_000);
			await answered(chat, `${word} passage read`);
			await resting(chat);
		}
		await until("the context to be known", async () => ((await call<{ context: { tokens: number; window: number } | null }>("GET", `/api/sessions/${chat}/context`)).context?.tokens ?? 0) > 20_000);
		expect((await call<{ models: unknown[] }>("GET", `/api/sessions/${chat}/cost`)).models.length).toBeGreaterThan(0);
		await call("POST", `/api/sessions/${chat}/compact`, { commandId: `compact-${randomUUID()}` });
		await until("the summary in the transcript", async () => (await chatPage(chat)).messages.some((message) => (message as { compaction?: unknown }).compaction !== undefined));
		await resting(chat);
		const older = await call<Page>("GET", `/api/snapshot/chat/${chat}?limit=2`);
		expect((await call<Page>("GET", `/api/snapshot/chat/${chat}?limit=2&before=${older.nextBefore}`)).messages).toHaveLength(2);

		await call("PUT", `/api/sessions/${chat}/tags`, { tags: ["native"] });
		await call("PUT", `/api/sessions/${chat}`, { title: "Native errands" });
		await call("POST", `/api/sessions/${chat}/done`, {});
		expect((await call("GET", `/api/sessions/${chat}`)).done).toBe(true);
		await until("the Done search to find it", async () => (await call<{ sessions: Row[] }>("GET", "/api/snapshot/sidebar?limit=50&done=1&q=errands")).sessions.some((row) => row.chatId === chat));
		await call("POST", `/api/sessions/${chat}/reopen`, { commandId: randomUUID() });
		await call("POST", `/api/sessions/${chat}/read`, {});
		expect((await call("GET", `/api/sessions/${chat}`)).done).toBe(false);

		// Approvals, decided with the token.
		await pool.query("INSERT INTO pim_app.tool_permissions (owner_id, app, tool, permission) VALUES ($1, '', 'http_request', 'ask')", [ada.caller.ownerId]);
		for (const [verb, heard] of [["approve", "charged"], ["deny", "did not approve"]] as const) {
			asked = model.turns.length;
			const sent = service.requests.length;
			await send(`charge the card, ${verb}`);
			(await turnFor(`charge the card, ${verb}`, asked)).call("codemode", { code: 'const r = await tools.http_request({ method: "POST", url: "http://effects.example.com/ok", body: "42" }); text(typeof r === "string" ? r : JSON.stringify(r));' });
			const approval = await until("the approval", async () => (await call<{ approvals: { id: string; status: string }[] }>("GET", "/api/approvals?status=pending")).approvals[0]);
			await call("POST", `/api/approvals/${approval.id}/${verb}`, {});
			const after = await until("the model to hear", () => model.turns.slice(asked + 1).find((turn) => turn.toolResult !== undefined));
			expect(after.toolResult).toContain(heard);
			after.finish(`It was ${verb}d.`);
			await answered(chat, `It was ${verb}d.`);
			await resting(chat);
			expect(service.requests.length).toBe(sent + (verb === "approve" ? 1 : 0));
		}
		await call("GET", "/api/notifications");

		// The socket drops; what is said meanwhile arrives from its cursor, with no reload.
		const from = socket.frames.filter((frame) => frame.topic === `chat:${chat}` && frame.cursor).at(-1)!.cursor!;
		socket.close();
		asked = model.turns.length;
		await sendAtGate(ada, chat, "while you were away");
		(await turnFor("while you were away", asked)).finish("Missed you.");
		await answered(chat, "Missed you.");
		await resting(chat);
		const again = await live();
		again.subscribe(`chat:${chat}`, from);
		// A family replays it all from its log. The Worker's log of a PostgreSQL chat lacks an event too large to travel with its hint, and then says to load the chat
		// again, which the client does; what it may never do is follow on as if nothing had happened.
		const caughtUp = () => again.said(chat).includes("Missed you.") && again.said(chat).includes("while you were away");
		await until("what was missed, or to be told to reload", () => caughtUp() || (!family && again.frames.some((frame) => frame.type === "snapshot_required")), 20_000);
		if (family) expect(again.frames.filter((frame) => frame.type === "snapshot_required")).toEqual([]);
		expect((await chatPage(chat)).messages.map(textOfMessage)).toEqual(expect.arrayContaining(["while you were away", "Missed you."]));
		again.close();
	});
});
