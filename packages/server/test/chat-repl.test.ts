// A chat's codemode REPL over the real routes and a real PostgreSQL, with a mock sandboxd
// speaking the real framing: turns keep their state across requests (each builds its own
// manager and WebSocket, as on a Worker), an evicted session restores from its snapshot, and
// another person's chat answers 404 as if it were not there.
import { once } from "node:events";
import { type Server } from "node:http";
import { WebSocket as WsWebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { App } from "@pim/app/app";
import { connect } from "@pim/app/db";
import { createGate } from "@pim/app/gate";
import { MemoryObjectStore } from "@pim/app/objects";
import { replSessionId } from "../src/codemode/sandboxd-client.ts";
import { chatRoutesFor } from "../src/routes/chat.ts";
import { createStack, type Stack } from "./support/stack.ts";
import { MockSandboxd } from "./support/mock-sandboxd.ts";

let stack: Stack;
let app: App;
let mock: MockSandboxd;
let server: Server;
let plainServer: Server;
let doServer: Server;
let base: string;
let plainBase: string;
let doBase: string;
let ada: string;
let bob: string;
let adaOwner: string;
/** The shard names the bridged SANDBOXD namespace was addressed by, and the clients it dialed. */
const bridgeNames: string[] = [];
const bridgedClients: WsWebSocket[] = [];

/** One end of a bridged Durable Object WebSocket: a real `ws` client dressed as the socket a stub fetch hands back. */
class BridgedDoSocket {
	readonly #ws: WsWebSocket;
	readonly #listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();
	readonly #buffered: string[] = [];
	constructor(ws: WsWebSocket) {
		this.#ws = ws;
		ws.on("message", (data) => {
			const text = String(data);
			const list = this.#listeners.get("message");
			if (!list?.length) this.#buffered.push(text);
			else for (const callback of list) callback({ data: text });
		});
		ws.on("close", () => this.#fire("close"));
		ws.on("error", () => this.#fire("error"));
	}
	accept(): void {}
	send(data: string | ArrayBuffer | Uint8Array): void {
		this.#ws.send(data);
	}
	close(): void {
		this.#ws.close();
	}
	addEventListener(type: string, callback: (event: { data?: unknown }) => void): void {
		const list = this.#listeners.get(type) ?? [];
		list.push(callback);
		this.#listeners.set(type, list);
		if (type === "message") for (const text of this.#buffered.splice(0)) callback({ data: text });
	}
	#fire(type: string): void {
		for (const callback of this.#listeners.get(type) ?? []) callback({});
	}
}

/** A `SANDBOXD` namespace whose upgrade fetches dial the mock sandboxd, as `SandboxdContainerDO` dials the real sidecar. */
function bridgeNamespace(origin: string) {
	return {
		getByName(name: string) {
			bridgeNames.push(name);
			return {
				async fetch(_input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
					if ((init?.headers as Record<string, string> | undefined)?.["Upgrade"] !== "websocket") return new Response("not found", { status: 404 });
					const ws = new WsWebSocket(`${origin}/v1/ws`);
					bridgedClients.push(ws);
					try {
						await once(ws, "open");
					} catch {
						return { status: 502 } as unknown as Response;
					}
					return { status: 101, webSocket: new BridgedDoSocket(ws) } as unknown as Response;
				},
			};
		},
	};
}

const call = async (origin: string, token: string, method: string, path: string, body?: unknown) => {
	const response = await fetch(origin + path, {
		method,
		headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const text = await response.text();
	return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text };
};

const listen = async (s: Server): Promise<string> => {
	await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
};

const chatOf = async (token: string, title: string): Promise<string> =>
	(await call(base, token, "POST", "/api/sessions", { title })).body.id as string;

beforeAll(async () => {
	stack = await createStack();
	mock = new MockSandboxd();
	const sandboxdUrl = await mock.start();
	app = new App(connect(stack.url("gate"), 4), new MemoryObjectStore()).limitSpaces();
	server = createGate(app, { first: [...chatRoutesFor({ PIM_SANDBOXD_URL: sandboxdUrl })] });
	base = await listen(server);
	plainServer = createGate(app, { first: [...chatRoutesFor({})] });
	plainBase = await listen(plainServer);
	doServer = createGate(app, { first: [...chatRoutesFor({ SANDBOXD: bridgeNamespace(sandboxdUrl) })] });
	doBase = await listen(doServer);
	const claim = await app.identity.issueClaim("bootstrap", null, 3600_000);
	const a = await app.identity.register({ username: "ada", bootstrap: claim });
	adaOwner = a.ownerId;
	ada = await app.identity.createSession(a.ownerId);
	await app.identity.setRegistrationOpen((await app.identity.authenticate(ada)) as never, true);
	const b = await app.identity.register({ username: "bob" });
	bob = await app.identity.createSession(b.ownerId);
}, 120_000);

afterAll(async () => {
	for (const client of bridgedClients) client.terminate();
	server?.close();
	plainServer?.close();
	doServer?.close();
	await mock?.stop();
	await app?.db.end();
	await stack?.drop();
}, 60_000);

describe("a chat's codemode REPL", () => {
	it("answers availability before any turn, with no session yet", async () => {
		const chat = await chatOf(ada, "Fresh REPL");
		const got = await call(base, ada, "GET", `/api/sessions/${chat}/repl`);
		expect(got.status).toBe(200);
		expect(got.body).toEqual({ available: true });
	});

	it("keeps state across turns and requests without restoring over the live session", async () => {
		const chat = await chatOf(ada, "Stateful REPL");
		const first = await call(base, ada, "POST", `/api/sessions/${chat}/repl/eval`, { code: "let x = 41;" });
		expect(first.status).toBe(200);
		expect(first.body).toMatchObject({ ok: true, turns: 1, restored: false, sessionId: replSessionId(adaOwner, chat) });

		const second = await call(base, ada, "POST", `/api/sessions/${chat}/repl/eval`, { code: "x + 1" });
		expect(second.body).toMatchObject({ ok: true, value: 42, turns: 2, restored: false });
		// Each request built a fresh manager, yet sandboxd's live session was attached to, not restored over.
		expect(mock.restoreCalls).toEqual([]);

		const got = await call(base, ada, "GET", `/api/sessions/${chat}/repl`);
		expect(got.body.available).toBe(true);
		expect(got.body.session).toMatchObject({ live: true, turns: 2 });
		expect(typeof got.body.session.savedAt).toBe("number");
	});

	it("restores the persisted snapshot after sandboxd forgets the session", async () => {
		const chat = await chatOf(ada, "Evicted REPL");
		await call(base, ada, "POST", `/api/sessions/${chat}/repl/eval`, { code: "let y = 40;" });
		mock.dropSessions();
		const restored = await call(base, ada, "POST", `/api/sessions/${chat}/repl/eval`, { code: "y + 2" });
		expect(restored.body).toMatchObject({ ok: true, value: 42, restored: true });
		expect(mock.restoreCalls).toEqual([replSessionId(adaOwner, chat)]);
	});

	it("reports a turn's error without losing the session", async () => {
		const chat = await chatOf(ada, "Failing REPL");
		await call(base, ada, "POST", `/api/sessions/${chat}/repl/eval`, { code: "let z = 1;" });
		const failed = await call(base, ada, "POST", `/api/sessions/${chat}/repl/eval`, { code: "throw new Error('boom')" });
		expect(failed.body.ok).toBe(false);
		expect(failed.body.error.message).toContain("boom");
		const after = await call(base, ada, "POST", `/api/sessions/${chat}/repl/eval`, { code: "z + 41" });
		expect(after.body).toMatchObject({ ok: true, value: 42 });
	});

	it("refuses a turn with no code", async () => {
		const chat = await chatOf(ada, "Empty REPL");
		for (const body of [{}, { code: "" }, { code: "   " }, { code: 42 }]) {
			expect((await call(base, ada, "POST", `/api/sessions/${chat}/repl/eval`, body)).status, JSON.stringify(body)).toBe(400);
		}
	});

	it("reset closes the session on sandboxd, even when this manager never tracked it, and forgets the snapshot", async () => {
		const chat = await chatOf(ada, "Reset REPL");
		await call(base, ada, "POST", `/api/sessions/${chat}/repl/eval`, { code: "let w = 42;" });
		const sessionId = replSessionId(adaOwner, chat);

		mock.dropSessions();
		const reset = await call(base, ada, "POST", `/api/sessions/${chat}/repl/reset`);
		expect(reset.body).toEqual({ ok: true });
		expect(mock.closeCalls).toContain(sessionId);

		const got = await call(base, ada, "GET", `/api/sessions/${chat}/repl`);
		expect(got.body).toEqual({ available: true });
		const after = await call(base, ada, "POST", `/api/sessions/${chat}/repl/eval`, { code: "w" });
		expect(after.body.ok).toBe(false);
	});

	it("is another person's chat not found, and a bad id with it", async () => {
		const chat = await chatOf(ada, "Ada only");
		expect((await call(base, bob, "GET", `/api/sessions/${chat}/repl`)).status).toBe(404);
		expect((await call(base, bob, "POST", `/api/sessions/${chat}/repl/eval`, { code: "1" })).status).toBe(404);
		expect((await call(base, bob, "POST", `/api/sessions/${chat}/repl/reset`)).status).toBe(404);
		expect((await call(base, ada, "GET", `/api/sessions/not-a-chat/repl`)).status).toBe(404);
		expect((await call(base, ada, "GET", `/api/sessions/00000000-0000-4000-8000-000000000000/repl`)).status).toBe(404);
	});

	it("over the SANDBOXD binding: available, stateful across requests, sharded to the owner", async () => {
		const chat = await chatOf(ada, "Bound REPL");
		const got = await call(doBase, ada, "GET", `/api/sessions/${chat}/repl`);
		expect(got.body).toEqual({ available: true });

		const first = await call(doBase, ada, "POST", `/api/sessions/${chat}/repl/eval`, { code: "let q = 41;" });
		expect(first.body).toMatchObject({ ok: true, turns: 1 });
		const second = await call(doBase, ada, "POST", `/api/sessions/${chat}/repl/eval`, { code: "q + 1" });
		expect(second.body).toMatchObject({ ok: true, value: 42, turns: 2 });
		expect(bridgeNames).toContain(`sandboxd:${adaOwner}`);

		const after = await call(doBase, ada, "GET", `/api/sessions/${chat}/repl`);
		expect(after.body.session).toMatchObject({ live: true, turns: 2 });

		expect((await call(doBase, ada, "POST", `/api/sessions/${chat}/repl/reset`)).body).toEqual({ ok: true });
		expect(mock.closeCalls).toContain(replSessionId(adaOwner, chat));
	});

	it("a deployment without sandboxd says so, and refuses to evaluate", async () => {
		const chat = await chatOf(ada, "No sandboxd");
		const got = await call(plainBase, ada, "GET", `/api/sessions/${chat}/repl`);
		expect(got.status).toBe(200);
		expect(got.body).toEqual({ available: false, reason: "sandboxd_not_configured" });

		const evaluated = await call(plainBase, ada, "POST", `/api/sessions/${chat}/repl/eval`, { code: "1 + 1" });
		expect(evaluated.status).toBe(501);
		expect(evaluated.body).toMatchObject({ error: "capability_unavailable" });

		expect((await call(plainBase, ada, "POST", `/api/sessions/${chat}/repl/reset`)).body).toEqual({ ok: true });
	});
});
