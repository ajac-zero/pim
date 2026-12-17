// Pim in one process with no NATS and no S3, as `deploy/quickstart` runs it: `all-in-one` keeps Pulse and the Relay's bus in memory and objects as files in a directory. First the bus on its own, then the
// whole thing against real PostgreSQL: the Gate over HTTP, Live over a real WebSocket (revocation, notices, what an app says back), a Runner's turn that writes and reads /workspace, and a real
// pim-computer that connects out to the Gate and answers a call the Runner makes through the in-process bus.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { App } from "@pim/app/app";
import { connect as connectApp } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import type { RelayReply, RelayRequest, RelayStreamMessage } from "@pim/app/relay";
import { startProcess, type Process } from "../src/main.ts";
import { localRelayBus, RelayNobody } from "../src/relay-bus.ts";
import { readTranscript, waitFor } from "../../runtime/test/support/rig.ts";
import { Client } from "./support/client.ts";
import { fauxProvider, toolResultsFrom } from "./support/faux.ts";
import { base } from "./support/processes.ts";
import { createStack, freePort, replied, type Stack } from "./support/stack.ts";
import pg from "pg";
import { WakeBus, WakeWait } from "../src/wake-bus.ts";

/**
 * Counts the queries this process issues while `on`, across every pool and client, and notes any `LISTEN`: the
 * idle-quiet proof below boots `all-in-one`, lets it settle, and asserts the count does not move. The test's own
 * pools go through the same prototypes, so counting is switched on only for the windows being measured.
 */
const queryCounter = { count: 0, on: false, listens: [] as string[], texts: [] as string[] };
const countQuery = (text: unknown) => {
	if (!queryCounter.on) return;
	queryCounter.count++;
	if (typeof text === "string" && queryCounter.texts.length < 60) queryCounter.texts.push(text.replace(/\s+/g, " ").slice(0, 110));
	if (typeof text === "string" && /^\s*LISTEN\b/i.test(text)) queryCounter.listens.push(text.trim());
};
const unpatchedPoolQuery = pg.Pool.prototype.query;
const unpatchedClientQuery = pg.Client.prototype.query;
pg.Pool.prototype.query = function (this: unknown, ...args: unknown[]) {
	countQuery(args[0]);
	return (unpatchedPoolQuery as unknown as (...a: unknown[]) => unknown).apply(this, args);
} as typeof pg.Pool.prototype.query;
pg.Client.prototype.query = function (this: unknown, ...args: unknown[]) {
	countQuery(args[0]);
	return (unpatchedClientQuery as unknown as (...a: unknown[]) => unknown).apply(this, args);
} as typeof pg.Client.prototype.query;

const OWNER = "o_ada";
const OTHER = "o_bob";
const reply = (result: unknown): RelayReply => ({ ok: true, result });

describe("the in-process Relay bus", () => {
	it("answers a request with what the owner's handler says, and says at once that nobody does when no handler serves the owner", async () => {
		const bus = localRelayBus();
		await expect(bus.request(OWNER, { op: "info" }, 1_000)).rejects.toBeInstanceOf(RelayNobody);
		const seen: RelayRequest[] = [];
		const stop = bus.serve(OWNER, { rpc: async (request) => (seen.push(request), reply({ got: request.op })), stream: () => undefined });
		expect(await bus.request(OWNER, { op: "info" }, 1_000)).toEqual(reply({ got: "info" }));
		// Another owner's computer is another owner's.
		await expect(bus.request(OTHER, { op: "info" }, 1_000)).rejects.toBeInstanceOf(RelayNobody);
		// A handler that stops serving (its socket closed) leaves nobody again.
		stop();
		await expect(bus.request(OWNER, { op: "info" }, 1_000)).rejects.toBeInstanceOf(RelayNobody);
		expect(seen).toHaveLength(1);
	});

	it("carries what would cross a wire: both sides get copies, a failing handler answers 500, and an answer that does not come rejects at the timeout", async () => {
		const bus = localRelayBus();
		const received: RelayRequest[] = [];
		const result = { list: [1, 2], gone: undefined as unknown };
		let mode: "ok" | "throw" | "hang" = "ok";
		bus.serve(OWNER, {
			rpc: async (request) => {
				received.push(request);
				if (mode === "throw") throw new Error("the computer broke");
				if (mode === "hang") return new Promise<RelayReply>(() => undefined);
				(request as { args: { mutated?: boolean } }).args.mutated = true;
				return reply(result);
			},
			stream: () => undefined,
		});
		const asked = { op: "call" as const, name: "file_read", args: { path: "/a", missing: undefined } };
		const answer = await bus.request(OWNER, asked, 1_000);
		// The handler's change to its copy is not the caller's, and `undefined` does not survive JSON, as over NATS.
		expect(Object.keys(asked.args)).toEqual(["path", "missing"]);
		expect(Object.keys((received[0] as { args: object }).args)).toEqual(["path", "mutated"]);
		expect(answer).toEqual(reply({ list: [1, 2] }));
		expect(Object.keys((answer as { result: object }).result)).toEqual(["list"]);
		result.list.push(3);
		expect(answer).toEqual(reply({ list: [1, 2] }));
		mode = "throw";
		expect(await bus.request(OWNER, { op: "info" }, 1_000)).toEqual({ ok: false, status: 500, message: "the computer broke" });
		mode = "hang";
		const began = Date.now();
		await expect(bus.request(OWNER, { op: "info" }, 80)).rejects.toThrow("TIMEOUT");
		expect(Date.now() - began).toBeLessThan(1_000);
	});

	it("streams a published message to the owner's subscribers and to the handler that serves them, later and as a copy, and to no one else or once unsubscribed", async () => {
		const bus = localRelayBus();
		const subscribed: RelayStreamMessage[] = [];
		const served: RelayStreamMessage[] = [];
		const others: RelayStreamMessage[] = [];
		const off = bus.subscribe(OWNER, (m) => subscribed.push(m));
		bus.subscribe(OTHER, (m) => others.push(m));
		bus.serve(OWNER, { rpc: async () => reply(null), stream: (m) => served.push(m) });
		const message: RelayStreamMessage = { k: "data", id: "s1", dir: "up", binary: false, data: "hello" };
		bus.publish(OWNER, message);
		expect(subscribed).toEqual([]);
		await Promise.resolve();
		expect(subscribed).toEqual([message]);
		expect(served).toEqual([message]);
		expect(subscribed[0]).not.toBe(message);
		expect(others).toEqual([]);
		off();
		bus.publish(OWNER, { k: "end", id: "s1", dir: "up" });
		await Promise.resolve();
		expect(subscribed).toHaveLength(1);
		expect(served).toHaveLength(2);
		// A hearer that throws does not stop the others hearing.
		bus.subscribe(OWNER, () => {
			throw new Error("a bad hearer");
		});
		bus.subscribe(OWNER, (m) => subscribed.push(m));
		bus.publish(OWNER, { k: "end", id: "s2", dir: "down" });
		await Promise.resolve();
		expect(subscribed.at(-1)).toEqual({ k: "end", id: "s2", dir: "down" });
		// Owner ids are validated as the NATS subjects do.
		expect(() => bus.publish("not an owner id!", message)).toThrow();
	});
});

describe("the wake bus", () => {
	it("delivers a wake with its payload to that topic's hearers only, and to no one once unsubscribed", () => {
		const bus = new WakeBus();
		const seen: string[] = [];
		const off = bus.on("forge_cancel", ({ threadId }) => seen.push(threadId));
		bus.on("commands", () => seen.push("commands"));
		bus.wake("forge_cancel", { threadId: "t1" });
		bus.wake("commands");
		off();
		bus.wake("forge_cancel", { threadId: "t2" });
		expect(seen).toEqual(["t1", "commands"]);
	});

	it("a hearer that throws does not stop the others hearing, nor the wake itself", () => {
		const bus = new WakeBus();
		const seen: string[] = [];
		bus.on("projector", () => {
			throw new Error("bad hearer");
		});
		bus.on("projector", () => seen.push("heard"));
		expect(() => bus.wake("projector")).not.toThrow();
		expect(seen).toEqual(["heard"]);
	});

	it("a wait resolves on its wake, on its timeout, at once when woken while busy, and on dispose", async () => {
		const bus = new WakeBus();
		const wait = new WakeWait(bus, "tasks");
		const timed = wait.wait(20);
		await expect(timed).resolves.toBeUndefined();
		const woken = wait.wait();
		bus.wake("tasks");
		await expect(woken).resolves.toBeUndefined();
		// Woken while no one waits: the next wait does not sleep.
		bus.wake("tasks");
		await wait.wait(60_000);
		const disposed = wait.wait();
		wait.dispose();
		await expect(disposed).resolves.toBeUndefined();
	});
});

const COMPUTER = fileURLToPath(new URL("../../../services/computer/pim-computer.ts", import.meta.url));

/** A person's open app: a Live socket that records what it is sent. */
class OpenApp {
	readonly frames: any[] = [];
	closed: number | null = null;
	readonly ws: WebSocket;
	constructor(port: number, cookie: string, ingress: string, onFrame: (frame: any, app: OpenApp) => void = () => undefined) {
		this.ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, { headers: { cookie, "x-pim-ingress-secret": ingress } });
		this.ws.on("message", (data) => {
			const frame = JSON.parse(data.toString());
			this.frames.push(frame);
			onFrame(frame, this);
		});
		this.ws.on("close", (code) => (this.closed = code));
	}
	opened = () => new Promise<void>((resolve, reject) => (this.ws.once("open", () => resolve()), this.ws.once("error", reject)));
	send = (frame: object) => this.ws.send(JSON.stringify(frame));
	notices = (kind: string) => this.frames.filter((f) => f.type === "notice" && f.kind === kind).map((f) => f.data);
}

describe("Pim in one process with no NATS and objects in a directory", () => {
	let stack: Stack;
	let proc: Process;
	let web: Client;
	let admin: App;
	let ownerId: string;
	let chatId: string;
	let objects: string;
	let home: string;
	let daemon: ChildProcess | undefined;
	let n = 0;
	let app: OpenApp;
	/** The `LISTEN`s issued while the process booted: none for the runtime, the projector or Forge may be among them. */
	let bootListens: string[] = [];
	/**
	 * Waits until this process stops issuing queries (every loop asleep), sampling the counter without touching the
	 * database itself. A resident partition released after its idle unload, a relay confirming handed commands and
	 * maintenance's startup pass all finish inside this wait.
	 */
	const settledQuiet = async (maxMs = 120_000): Promise<void> => {
		queryCounter.on = true;
		const deadline = Date.now() + maxMs;
		let last = -1;
		let stable = 0;
		while (Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 400));
			if (queryCounter.count === last) {
				if (++stable >= 6) break;
			} else {
				stable = 0;
				last = queryCounter.count;
			}
		}
		queryCounter.on = false;
	};
	/**
	 * Waits until the latest reply's device alert has been delivered or dropped: it is queued ten seconds after the
	 * reply, and maintenance wakes at that deadline — a legitimate query a quiet window must not straddle.
	 */
	const drainReplyPush = async () => {
		const conv = (await stack.admin.query("SELECT response_at FROM pim_app.conversations WHERE public_chat_id = $1", [chatId])).rows[0];
		if (!conv?.response_at) return;
		const id = `reply-${chatId}-${new Date(conv.response_at).getTime()}`;
		await waitFor("the reply alert to be delivered or dropped", async () => {
			const rows = (await stack.admin.query("SELECT state FROM pim_app.push_queue WHERE id = $1", [id])).rows;
			return rows.length && rows[0].state !== "pending" ? true : undefined;
		}, 60_000);
	};
	/** Asserts no query is issued for `ms` once quiet (the counter-reading itself queries nothing). */
	const expectQuietFor = async (ms: number) => {
		queryCounter.count = 0;
		queryCounter.listens = [];
		queryCounter.texts = [];
		queryCounter.on = true;
		await new Promise((resolve) => setTimeout(resolve, ms));
		const issued = queryCounter.count;
		const listens = [...queryCounter.listens];
		const texts = [...queryCounter.texts];
		queryCounter.on = false;
		if (issued > 0) console.log("queries while expecting quiet:", texts);
		expect(issued).toBe(0);
		expect(listens).toEqual([]);
	};
	const tabs = [{ path: "/workspace/notes/a.md", dirty: true }];
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
	const toolUse = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
	const transcript = async () => {
		const c = (await stack.admin.query("SELECT partition_id, conversation_id FROM pim_app.conversations WHERE public_chat_id = $1", [chatId])).rows[0];
		return JSON.stringify(await readTranscript(stack.runtime, ownerId, c.partition_id, Number(c.conversation_id)));
	};
	const results = async (tool: string) => toolResultsFrom(await transcript(), tool);
	const turn = async (words: string, ...script: unknown[]) => {
		faux.setResponses([...script, fauxAssistantMessage(`done ${++n}`)] as never);
		const mine = n;
		expect((await web.call("POST", `/api/sessions/${chatId}/messages`, { commandId: `m-${mine}`, text: words })).status).toBe(202);
		await waitFor(`the turn "${words}" to end`, async () => (replied(await transcript(), `done ${mine}`) ? true : undefined), 60_000);
	};
	const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)).map((f) => `${e.name}/${f}`) : [e.name]));

	beforeAll(async () => {
		stack = await createStack();
		objects = mkdtempSync(join(tmpdir(), "pim-quickstart-objects-"));
		home = mkdtempSync(join(tmpdir(), "pim-quickstart-home-"));
		// The quickstart's one login: a member of all five process roles, and still neither a superuser nor able to bypass row-level security.
		await stack.admin.query("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'srv_all_login') THEN CREATE ROLE srv_all_login LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB IN ROLE pim_gate, pim_runtime, pim_live, pim_forge, pim_maintenance; END IF; END $$");
		const login = new URL(stack.url("gate"));
		login.username = "srv_all_login";
		const port = await freePort();
		// No proxy stands in front here, so no ingress secret: the computer connects straight to the Gate as it would through Caddy.
		const ingress = "";
		admin = new App(connectApp(stack.url("gate"), 4), new MemoryObjectStore());
		queryCounter.listens = [];
		queryCounter.on = true;
		proc = await startProcess(
			"all-in-one",
			{
				PIM_PUBLIC_URL: `http://127.0.0.1:${port}`,
				PIM_DATABASE_URL: login.toString(),
				PIM_APP_DATABASE_URL: login.toString(),
				PIM_FORGE_DATABASE_URL: login.toString(),
				PIM_OBJECT_STORE_DIR: objects,
				PIM_INGRESS_SECRET: ingress,
				PIM_HTTP_PORT: String(port),
				PIM_METRICS_PORT: "0",
				PIM_DRAIN_WINDOW_SECONDS: "1",
				PIM_RATE_API: "1000000",
				PIM_APPROVAL_POLICY: "explicit",
				PIM_MEMORY_NAP: "off",
				PIM_DEFAULT_MODEL: "faux/m",
			},
			// Production runs codemode on sandboxd (`PIM_SANDBOXD_URL`, unset here); inject pi-codemode's own sandbox as the shared test support does.
			{ pollMs: 40, idleUnloadMs: 500, providers: () => [faux.provider], codemodeSandbox: new CodemodeSandbox({ memoryLimitBytes: 128 * 1024 * 1024 }) },
		);
		bootListens = [...queryCounter.listens];
		queryCounter.on = false;
		web = new Client(base(proc), ingress);
		const claim = await admin.identity.issueClaim("bootstrap", null, 3_600_000);
		const registered = await web.call("POST", "/auth/register", { username: "ada", bootstrap: claim, session: true });
		expect(registered.status).toBe(201);
		ownerId = registered.json.account.ownerId;
		chatId = (await web.call("POST", "/api/sessions", { title: "Work" })).json.id;
		// What an open app does: it answers a question about its canvas, as the web app does.
		app = new OpenApp(proc.host.port, web.cookie, ingress, (frame, self) => {
			if (frame.type === "notice" && frame.kind === "canvas_query") self.send({ type: "say", kind: "canvas_answer", data: { request: frame.data.request, tabs, active: tabs[0]?.path ?? null } });
		});
		await app.opened();
		app.send({ type: "subscribe", topic: "sidebar" });
		app.send({ type: "subscribe", topic: `chat:${chatId}` });
	}, 180_000);
	afterAll(async () => {
		pg.Pool.prototype.query = unpatchedPoolQuery;
		pg.Client.prototype.query = unpatchedClientQuery;
		app?.ws.terminate();
		daemon?.kill("SIGKILL");
		await Promise.allSettled([proc?.close()]);
		await admin?.db.end();
		await stack?.drop();
		for (const dir of [objects, home]) if (dir) rmSync(dir, { recursive: true, force: true });
	}, 60_000);

	it("runs every role in one process with nothing else to connect to, and is ready", async () => {
		expect(proc.roles.map((r) => r.name).sort()).toEqual(["forge", "gate", "live", "maintenance", "runner"]);
		expect((await fetch(`${base(proc)}/readyz`)).status).toBe(200);
		expect((await web.call("GET", "/health")).status).toBe(200);
		expect((await web.call("GET", "/api/account")).status).toBe(200);
	});

	it("runs a turn that writes and reads /workspace, whose files are files in the object directory, and tells the open app by notice and by Live", async () => {
		const text = "alpha\nbeta\n";
		await turn(
			"keep notes and show me",
			toolUse(fauxToolCall("file_write", { path: "/workspace/notes/a.md", content: text, expectedHash: "absent" })),
			toolUse(fauxToolCall("file_read", { path: "/workspace/notes/a.md" })),
			toolUse(fauxToolCall("tool_search", { query: "canvas_open_file", limit: 2 })),
			toolUse(fauxToolCall("canvas_open_file", { path: "/workspace/notes/a.md", line: 2 })),
			toolUse(fauxToolCall("canvas_list_open", {})),
		);
		expect((await results("file_write"))[0]).toBe("Wrote /workspace/notes/a.md (11 bytes).");
		expect((await results("file_read"))[0]).toContain("alpha\nbeta");
		// The object is a file in the directory, written whole (no temporary file is left), and the Gate serves it from there.
		const stored = files(objects);
		expect(stored.some((f) => f.endsWith("files/workspace/notes/a%2Emd.o")), stored.join(", ")).toBe(true);
		expect(stored.filter((f) => f.endsWith(".tmp"))).toEqual([]);
		expect((await web.call("GET", `/api/files/content?path=${encodeURIComponent("/workspace/notes/a.md")}`)).json).toBe(text);
		// The agent's notice reached the open app through the shared Pulse, and the app's answer went back to the agent through it: the tool read the app's open tabs.
		await waitFor("the canvas notice", () => (app.notices("canvas_open").length ? true : undefined), 10_000);
		expect(app.notices("canvas_open")[0]).toMatchObject({ session: chatId, path: "/workspace/notes/a.md", line: 2 });
		expect((await results("canvas_list_open"))[0]).toBe("/workspace/notes/a.md (shown) (unsaved changes)");
		expect(app.notices("canvas_query")[0]).toMatchObject({ session: chatId, what: "tabs" });
		// Live carried the turn's events to the app's subscriptions.
		await waitFor("the chat's events over Live", () => (app.frames.some((f) => f.type === "event" && f.topic === `chat:${chatId}` && JSON.stringify(f.data).includes("done 1")) ? true : undefined), 15_000);
		expect(app.frames.some((f) => f.type === "event" && f.topic === "sidebar")).toBe(true);
		expect(app.frames.filter((f) => f.type === "error")).toEqual([]);
	}, 120_000);

	it("serves an uploaded image from the directory with ranges, and keeps a private one to its owner", async () => {
		const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64");
		const send = (path: string, init: RequestInit = {}, cookie = web.cookie) => fetch(`${base(proc)}${path}`, { ...init, headers: { "x-pim-ingress-secret": web.ingress, ...(cookie ? { cookie } : {}), ...(init.headers as object) } });
		const uploaded = await send("/api/images", { method: "POST", body: png, headers: { "content-type": "image/png", origin: base(proc) } });
		expect(uploaded.status).toBeLessThan(300);
		const { key } = (await uploaded.json()) as { key: string };
		const part = await send(`/api/images/${key}`, { headers: { range: "bytes=0-7" } });
		expect(part.status).toBe(206);
		expect([...Buffer.from(await part.arrayBuffer())]).toEqual([...png.subarray(0, 8)]);
		expect((await send(`/api/images/${key}`, {}, "")).status).toBeGreaterThanOrEqual(401);
	});

	it("is called by a real pim-computer that connects out to the Gate: the Runner's shell and file calls reach it through the in-process bus, and the open app is told it came", async () => {
		const paired = await web.call("POST", "/api/computer", {});
		expect(paired.status).toBe(201);
		const root = join(home, "files");
		daemon = spawn(process.execPath, [COMPUTER, "--url", `http://127.0.0.1:${proc.host.port}`, "--token", paired.json.token, "--root", root], { stdio: process.env.PIM_TEST_DAEMON_LOG ? "inherit" : "ignore", env: { ...process.env, HOME: home } });
		await waitFor("the computer to be online", async () => ((await web.call("GET", "/api/computer")).json.state === "online" ? true : undefined), 30_000);
		await waitFor("the open app to be told of the computer", () => (app.notices("computer").length || app.frames.some((f) => f.type === "notice" && f.kind === "computer") ? true : undefined), 10_000);
		// The Runner, which holds no socket, reaches the Gate's connection over the bus the two share.
		await turn("run a command", toolUse(fauxToolCall("shell", { command: "echo from-the-computer > made.txt; echo $((6*7))" })), toolUse(fauxToolCall("outpost_file_read", { path: "/workspace/made.txt" })));
		expect((await results("shell"))[0]).toMatch(/Exit code 0[\s\S]*42/);
		expect((await results("outpost_file_read")).at(-1)).toContain("from-the-computer");
		expect(existsSync(join(root, "made.txt"))).toBe(true);
		expect(readFileSync(join(root, "made.txt"), "utf8")).toBe("from-the-computer\n");
		// Gone, the computer fails offline at once, not a timeout.
		daemon.kill("SIGKILL");
		await waitFor("the computer to be offline", async () => ((await web.call("GET", "/api/computer")).json.state === "offline" ? true : undefined), 30_000);
		await turn("run it again", toolUse(fauxToolCall("shell", { command: "ls" })));
		expect((await results("shell")).at(-1)).toMatch(/(?:Unavailable: (?:shell|outpost).*(?:none is connected|not connected)|is offline)/);
	}, 180_000);

	it("issues zero PostgreSQL queries while idle, and holds no LISTEN connection at all", async () => {
		// Quiet means nobody here: no open app (a Live connection's heartbeat and revalidation are per-connection
		// work, not idle polling), no computer, no turn in flight.
		app.ws.terminate();
		await drainReplyPush();
		await settledQuiet();
		await expectQuietFor(4_000);
		// Boot issued no LISTEN at all: no runtime wake, no projector outbox, no Forge channels, and not even the
		// notice bridge's — in an `all-in-one` it listens only while a Live socket is open in this process, and
		// none is.
		expect(bootListens).toEqual([]);
		// And the server agrees: with no Live WebSocket connected, zero LISTEN connections of any kind remain in this
		// file's database. Scoped by database, not the whole cluster: test files run side by side on one shared
		// PostgreSQL, each in its own database, and a neighbour's split Gate/Live/Runner processes legitimately hold
		// LISTEN connections (pim_notice, pim_runtime_outbox, pim_runtime_wake) in theirs while this process holds
		// none in its own — an all-in-one holds no LISTEN at all once its last Live socket closes.
		const listening = (await stack.admin.query("SELECT query FROM pg_stat_activity WHERE datname = current_database() AND query ILIKE 'LISTEN %'")).rows.map((r) => r.query as string);
		expect(listening).toEqual([]);
	}, 240_000);

	it("wakes from idle for a command at once, projects it to Live, and goes quiet again", async () => {
		await settledQuiet();
		app = new OpenApp(proc.host.port, web.cookie, "");
		await app.opened();
		app.send({ type: "subscribe", topic: `chat:${chatId}` });
		await turn("wake me");
		await waitFor("the woken turn over Live", () => (app.frames.some((f) => f.type === "event" && f.topic === `chat:${chatId}` && JSON.stringify(f.data).includes(`done ${n}`)) ? true : undefined), 15_000);
		app.ws.terminate();
		await drainReplyPush();
		await settledQuiet();
		await expectQuietFor(3_000);
	}, 240_000);

	it("maintenance sleeps until a trigger's exact deadline, fires it, and sleeps again", async () => {
		await settledQuiet();
		faux.setResponses([fauxAssistantMessage("deadline fired")] as never);
		const at = Date.now() + 6_000;
		const agents = (await web.call("GET", "/api/agents")).json.agents as { id: string; default?: boolean }[];
		const agent = agents.find((a) => a.default) ?? agents[0];
		if (!agent) throw new Error("the chat's turns made no agent");
		const agentId = agent.id;
		const created = await web.call("POST", "/api/triggers", { label: "Deadline", instruction: "Deadline check", agentId, source: { kind: "time", schedule: "once", at }, destination: { type: "existing_chat", chatId }, enabled: true });
		expect(created.status, JSON.stringify(created.json)).toBe(201);
		const triggerId = created.json.id as string;
		// The create woke maintenance once; that pass armed one timer for the deadline. From that pass settling
		// until the deadline passes, nothing queries: the wait between is slept, not polled.
		await settledQuiet();
		queryCounter.count = 0;
		queryCounter.on = true;
		const until = Math.max(0, at - Date.now() - 400);
		await new Promise((resolve) => setTimeout(resolve, until));
		const beforeFire = queryCounter.count;
		queryCounter.on = false;
		expect(beforeFire).toBe(0);
		await waitFor("the trigger's turn", async () => (replied(await transcript(), "deadline fired") ? true : undefined), 30_000);
		const runs = (await stack.admin.query("SELECT phase FROM pim_app.trigger_runs WHERE trigger_id = $1", [triggerId])).rows;
		expect(runs).toHaveLength(1);
		expect(["fired", "completed"]).toContain(runs[0].phase);
		// The reply's device alert is queued with its own ten-second delay: maintenance wakes at that deadline too,
		// sends (here: finds no subscription and drops it), and only then is the process quiet to stay.
		await drainReplyPush();
		await settledQuiet();
		await expectQuietFor(3_000);
	}, 240_000);

	it("tells Live at once when a session is revoked, which the periodic check would take seconds to find", async () => {
		app = new OpenApp(proc.host.port, web.cookie, "");
		await app.opened();
		const began = Date.now();
		expect((await web.call("POST", "/auth/sign-out")).status).toBe(200);
		await waitFor("the open app's socket to be closed", () => (app.closed !== null ? true : undefined), 4_000);
		expect(Date.now() - began).toBeLessThan(4_000);
	});
});
