import { runInNewContext } from "node:vm";
import { createHmac } from "node:crypto";
import { computerAppId } from "../src/hosted-run.ts";
import { handlePimOsHook } from "../src/pimos-hooks.ts";
import { type Server, request as httpRequest } from "node:http";
import { OwnerId, type Principal } from "@pim/contracts/identity";
import { WebSocket } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/app.ts";
import { connect } from "../src/db.ts";
import { createGate } from "../src/gate.ts";
import { MemoryObjectStore } from "../src/objects.ts";
import { Relay, type RelayBus, RelayNobody } from "../src/relay.ts";
import { BROWSER_SELECTION_EXPRESSION, attachSockets } from "../src/sockets.ts";
import { bootstrap, freshDatabase, member } from "./support/fixture.ts";

let app: App;
let admin: Awaited<ReturnType<typeof bootstrap>>;
let server: Server;
let base: string;
let wsBase: string;
let sockets: { close(): void };

beforeAll(async () => {
	const urls = await freshDatabase();
	app = new App(connect(urls.appUrl, 10), new MemoryObjectStore(), { appKey: "test-app-key" });
	admin = await bootstrap(app, "rootly");
	await app.identity.setRegistrationOpen(admin.principal, true);
	const options = { appsOrigin: "http://apps.test", publicUrl: "http://pim.test" };
	server = createGate(app, options);
	sockets = attachSockets(server, app, options);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	base = `http://127.0.0.1:${port}`;
	wsBase = `ws://127.0.0.1:${port}`;
});
afterAll(async () => {
	sockets.close();
	server.closeAllConnections();
	await new Promise<void>((r) => server.close(() => r()));
	await app.db.end();
});

const mk = async (name: string) => {
	const m = await member(app, admin.principal, name);
	const session = await app.identity.createSession(m.account.ownerId);
	return { ...m, session, cookie: `pim_session=${session}` };
};
type User = Awaited<ReturnType<typeof mk>>;

/** A software pim-computer: connects with its token, says hello, answers the Relay's calls from `handlers`, and records what it was asked. */
class FakeComputer {
	readonly calls: { op: string; args: any }[] = [];
	readonly frames: any[] = [];
	closed: { code: number; reason: string } | null = null;
	readonly handlers = new Map<string, (args: any) => unknown>();
	ws!: WebSocket;
	constructor(private readonly token: string, private readonly version: number | null = 2) {}

	async connect(): Promise<this> {
		this.ws = new WebSocket(`${wsBase}/api/computer/connect`, { headers: { Authorization: `Bearer ${this.token}` } });
		this.ws.on("message", (data) => {
			const m = JSON.parse(data.toString());
			this.frames.push(m);
			if (m.type !== "call") return;
			this.calls.push({ op: m.op, args: m.args });
			const handler = this.handlers.get(m.op);
			try {
				const result = handler ? handler(m.args) : m.op === "unwatch_all" || m.op === "ping" ? {} : undefined;
				if (result === undefined && !handler && !["unwatch_all", "ping"].includes(m.op)) return this.ws.send(JSON.stringify({ type: "reply", id: m.id, error: { message: `unknown op ${m.op}`, code: "EUNKNOWN" } }));
				this.ws.send(JSON.stringify({ type: "reply", id: m.id, result }));
			} catch (error) {
				this.ws.send(JSON.stringify({ type: "reply", id: m.id, error: { message: (error as Error).message, ...(error as { remote?: object }).remote } }));
			}
		});
		this.ws.on("close", (code, reason) => (this.closed = { code, reason: reason.toString() }));
		await new Promise<void>((resolve, reject) => {
			this.ws.once("open", () => resolve());
			this.ws.once("unexpected-response", (_req, res) => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })));
			this.ws.once("error", reject);
		});
		this.ws.send(JSON.stringify({ type: "hello", agent: "pim-computer", hostname: "box", platform: "linux", arch: "x64", user: "me", root: "/home/me/files", browser: "/usr/bin/chrome", screen: true, desktop: false, ...(this.version === null ? {} : { version: this.version }) }));
		await until(() => app.relay.require !== undefined && this.helloSeen());
		return this;
	}

	helloSeen(): boolean {
		try {
			return [...(this.owner ? [this.owner] : [])].every((o) => app.relay.require(o, "x").info !== null);
		} catch {
			return false;
		}
	}
	owner = "";
	reply(id: string, result: unknown) {
		this.ws.send(JSON.stringify({ type: "reply", id, result }));
	}
	waitClosed = () => until(() => this.closed !== null, 3000);
}

async function until(fn: () => boolean | Promise<boolean>, ms = 2000) {
	const start = Date.now();
	while (!(await fn())) {
		if (Date.now() - start > ms) throw new Error("timed out waiting");
		await new Promise((r) => setTimeout(r, 15));
	}
}

async function pairAndConnect(u: User, version: number | null = 2) {
	const { token, computerId } = await app.relay.pair(u.principal, "laptop", version === 2 ? 2 : 1);
	const c = new FakeComputer(token, version);
	c.owner = u.account.ownerId;
	await c.connect();
	return { c, token, computerId };
}

describe("pairing and the computer's connection", () => {
	it("connects a protocol 2 computer and answers calls, mapping its errors", async () => {
		const u = await mk("rl-basic");
		expect(await app.relay.status(u.principal)).toMatchObject({ state: "none", computer: null });
		const { c } = await pairAndConnect(u);
		expect(await app.relay.status(u.principal)).toMatchObject({ state: "online", computer: { name: "laptop", info: { protocol: 2, hostname: "box", root: "/home/me/files", browser: "/usr/bin/chrome" } } });
		c.handlers.set("file_read", (a) => ({ content: `contents of ${a.path}`, sha256: "abc" }));
		expect(await app.relay.call(u.principal, "files", "file_read", { path: "/a.txt" })).toEqual({ content: "contents of /a.txt", sha256: "abc" });
		// A compare-and-swap write that lost: the computer's conflict comes back with its code, not as a generic failure.
		c.handlers.set("file_write", () => {
			throw Object.assign(new Error("The file changed"), { remote: { code: "hash_mismatch", path: "/a.txt", currentHash: "def" } });
		});
		await expect(app.relay.call(u.principal, "files", "file_write", { path: "/a.txt", expectedHash: "abc" })).rejects.toMatchObject({ status: 502, remote: { code: "hash_mismatch", currentHash: "def" } });
		// A call the computer never answers fails at its own timeout, not forever.
		c.handlers.set("hang", () => { throw new Error("unused"); });
		c.ws.removeAllListeners("message");
		await expect(app.relay.require(u.account.ownerId, "x").call("hang", {}, 80)).rejects.toMatchObject({ status: 504 });
		c.ws.close();
		await until(() => { try { app.relay.require(u.account.ownerId, "x"); return false; } catch { return true; } });
		// Offline is a clean, named absence; nothing else of the space is affected.
		await expect(app.relay.call(u.principal, "shell", "exec", {})).rejects.toMatchObject({ name: "CapabilityUnavailableError", capability: "shell" });
		await expect(app.relay.appHttp(u.account.ownerId, "a", { method: "GET", path: "/", headers: {} })).rejects.toMatchObject({ name: "CapabilityUnavailableError" });
		expect((await app.conversations.create(u.principal, {})).length).toBeGreaterThan(10);
	});

	it("streams a coding exec over ws_exec frames, with stdin, pause and exactly one exit", async () => {
		const u = await mk("rl-coding-exec");
		const { c } = await pairAndConnect(u);
		let channel = 0;
		c.handlers.set("coding_ws_exec_open", (a) => {
			channel = a.channel;
			return null;
		});
		const computer = await app.relay.acquire(u.account.ownerId, "coding workspace");
		const events: unknown[] = [];
		const handle = await computer.openExec!({ sessionId: "thread-one", cmd: ["cat"], timeoutMs: 5_000 }, (e) => events.push(e));
		expect(channel).toBeGreaterThan(0);
		c.ws.send(JSON.stringify({ type: "ws_exec", channel, event: { type: "stdout", data: "hi" } }));
		handle.write("in");
		handle.setPaused?.(true);
		handle.setPaused?.(false);
		await until(() => c.frames.some((f) => f.type === "ws_exec_in" && f.data === "in"));
		await until(() => c.frames.some((f) => f.type === "ws_exec_pause" && f.paused === true));
		c.ws.send(JSON.stringify({ type: "ws_exec", channel, event: { type: "stderr", data: "err" } }));
		c.ws.send(JSON.stringify({ type: "ws_exec", channel, event: { type: "exit", code: 3 } }));
		await until(() => events.some((e) => (e as { type: string }).type === "exit"));
		expect(events).toEqual([
			{ type: "stdout", data: "hi" },
			{ type: "stderr", data: "err" },
			{ type: "exit", code: 3 },
		]);
		c.ws.close();
		await until(() => { try { app.relay.require(u.account.ownerId, "x"); return false; } catch { return true; } });
	});

	it("lets an older protocol 1 computer connect and asks it, once it is idle, to update", async () => {
		const u = await mk("rl-v1");
		const { c } = await pairAndConnect(u, null);
		expect(app.relay.require(u.account.ownerId, "x").info).toMatchObject({ protocol: 1 });
		await c.waitClosed();
		expect(c.closed!.code).toBe(4410); // OUTDATED: pim-computer fetches the newer script and reconnects
		// A computer already at the current protocol is left alone.
		const v2 = await mk("rl-v2");
		const { c: current } = await pairAndConnect(v2, 2);
		await new Promise((r) => setTimeout(r, 1300));
		expect(current.closed).toBeNull();
	});

	it("replaces a connection that another one with the same token supersedes, and keeps the newer one", async () => {
		const u = await mk("rl-replace");
		const { c: first, token } = await pairAndConnect(u);
		const second = new FakeComputer(token);
		second.owner = u.account.ownerId;
		await second.connect();
		await first.waitClosed();
		expect(first.closed).toMatchObject({ code: 4409 });
		await new Promise((r) => setTimeout(r, 50));
		expect(app.relay.require(u.account.ownerId, "x")).toBeDefined(); // the old socket closing did not unseat the new one
		second.handlers.set("ping", () => ({}));
		expect(await app.relay.require(u.account.ownerId, "x").ping()).not.toBeNull();
	});

	it("asks for watches again when a computer reconnects, as often as they were counted", async () => {
		const u = await mk("rl-watch");
		const { c, token } = await pairAndConnect(u);
		c.handlers.set("watch", (a) => ({ exists: true, sha256: "s", size: 1, path: a.path }));
		const conn = app.relay.require(u.account.ownerId, "x");
		const events: any[] = [];
		conn.onFileEvent((e) => events.push(e));
		await conn.watch("/notes.md");
		await conn.watch("/notes.md");
		await conn.watch("/other.md");
		await conn.unwatch("/other.md");
		c.ws.send(JSON.stringify({ type: "event", event: "file_changed", path: "/notes.md", kind: "modified" }));
		await until(() => events.length === 1);
		expect(events[0]).toMatchObject({ event: "file_changed", path: "/notes.md" });
		c.ws.close();
		await c.waitClosed();
		const again = new FakeComputer(token);
		again.owner = u.account.ownerId;
		again.handlers.set("watch", (a) => ({ exists: true, sha256: "s", size: 1, path: a.path }));
		await again.connect();
		await until(() => again.calls.filter((x) => x.op === "watch").length === 2);
		expect(again.calls.map((x) => x.op)).toEqual(["unwatch_all", "watch", "watch"]); // the Relay's set is the truth: let go of any, then each as counted
		expect(again.calls.filter((x) => x.op === "watch").map((x) => x.args.path)).toEqual(["/notes.md", "/notes.md"]);
		// A watch the computer refuses is dropped and the listeners are told.
		again.handlers.set("watch", () => { throw Object.assign(new Error("no"), { remote: { code: "ENOENT" } }); });
		again.ws.close();
		await again.waitClosed();
		const third = new FakeComputer(token);
		third.owner = u.account.ownerId;
		third.handlers.set("watch", () => { throw Object.assign(new Error("no"), { remote: { code: "EACCES" } }); });
		await third.connect();
		await until(() => events.some((e) => e.event === "watch_error"));
		expect(events.find((e) => e.event === "watch_error")).toMatchObject({ path: "/notes.md", code: "EACCES" });
	});
});

describe("refusing and cutting off computers", () => {
	it("refuses a token that is not a computer's, a revoked one, a suspended owner (403) and a deleted one (410)", async () => {
		const u = await mk("rl-cut");
		const api = await app.identity.createToken(u.principal, { name: "t", scopes: ["*"] });
		await expect(new FakeComputer(api.token).connect()).rejects.toMatchObject({ status: 401 }); // not a pimc_ token
		await expect(new FakeComputer("pimc_unknown").connect()).rejects.toMatchObject({ status: 401 });
		const { c, token } = await pairAndConnect(u);
		await app.identity.setStatus(admin.principal, u.account.ownerId, "suspended");
		expect(await app.relay.sweep()).toBe(1); // what the Relay holds open for a suspended owner is closed
		await c.waitClosed();
		expect(c.closed!.code).toBe(4003);
		await expect(new FakeComputer(token).connect()).rejects.toMatchObject({ status: 403 });
		await app.identity.setStatus(admin.principal, u.account.ownerId, "active");
		await app.identity.setStatus(admin.principal, u.account.ownerId, "deleted");
		await expect(new FakeComputer(token).connect()).rejects.toMatchObject({ status: 401 }); // its tokens were revoked with it
	});

	it("closes the socket and refuses the token when the person unpairs, and a new pairing replaces the old computer", async () => {
		const u = await mk("rl-unpair");
		const { c, token } = await pairAndConnect(u);
		await app.relay.unpair(u.principal);
		await c.waitClosed();
		await expect(new FakeComputer(token).connect()).rejects.toMatchObject({ status: 401 });
		const second = await pairAndConnect(u);
		const third = await app.relay.pair(u.principal, "desktop", 2);
		await second.c.waitClosed(); // one computer per space
		await expect(new FakeComputer(second.token).connect()).rejects.toMatchObject({ status: 401 });
		expect(third.token).not.toBe(second.token);
	});
});

const wsOpen = (path: string, headers: Record<string, string> = {}) =>
	new Promise<WebSocket>((resolve, reject) => {
		const ws = new WebSocket(`${wsBase}${path}`, { headers });
		ws.once("open", () => resolve(ws));
		ws.once("unexpected-response", (_r, res) => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })));
		ws.once("error", reject);
	});

describe("the desktop and the browser, relayed", () => {
	it("streams the desktop between the computer and the viewer, isolated from other people's", async () => {
		const u = await mk("rl-screen");
		const other = await mk("rl-screen2");
		await expect(wsOpen("/api/computer/screen", { cookie: u.cookie })).rejects.toMatchObject({ status: 501 }); // no computer: a clean refusal
		const { c } = await pairAndConnect(u);
		c.handlers.set("screen_open", () => ({}));
		c.handlers.set("screen_close", () => ({}));
		c.handlers.set("screen_clipboard", () => "copied text");
		await expect(wsOpen("/api/computer/screen")).rejects.toMatchObject({ status: 401 });
		await expect(wsOpen("/api/computer/screen", { cookie: u.cookie, origin: "https://evil.example" })).rejects.toMatchObject({ status: 403 });
		await expect(wsOpen("/api/computer/screen", { cookie: other.cookie })).rejects.toMatchObject({ status: 501 }); // theirs is not connected
		const viewer = await wsOpen(`/api/computer/screen?token=${u.session}`); // ?token= is what a browser WebSocket may use
		await until(() => c.calls.some((x) => x.op === "screen_open"));
		const channel = c.calls.find((x) => x.op === "screen_open")!.args.channel as number;
		const got: (string | Buffer)[] = [];
		viewer.on("message", (d, bin) => got.push(bin ? (d as Buffer) : d.toString()));
		// Binary video frames carry their channel in the first four bytes; the viewer gets the rest.
		const frame = Buffer.concat([Buffer.alloc(4), Buffer.from("VIDEO")]);
		frame.writeUInt32BE(channel, 0);
		c.ws.send(frame);
		c.ws.send(JSON.stringify({ type: "screen", channel, data: '{"offer":"sdp"}' }));
		await until(() => got.length === 2);
		expect(Buffer.from(got[0] as Buffer).toString()).toBe("VIDEO");
		expect(got[1]).toBe('{"offer":"sdp"}');
		// The viewer's input goes to the stream; its pings and clipboard reads are answered by the Relay itself.
		viewer.send('{"type":"key","k":"a"}');
		await until(() => c.frames.some((f) => f.type === "screen" && f.data === '{"type":"key","k":"a"}'));
		viewer.send('{"type":"pim_ping","payload":{"n":1}}');
		await until(() => got.length === 3);
		viewer.send('{"type":"pim_clipboard"}');
		await until(() => got.length === 4);
		expect(JSON.parse(got[2] as string)).toMatchObject({ type: "pim_pong", payload: { n: 1, computer_ms: expect.any(Number) } });
		expect(JSON.parse(got[3] as string)).toEqual({ type: "pim_clipboard_text", payload: { text: "copied text" } });
		// The computer ending the stream ends the viewer's socket; the viewer leaving closes the stream.
		viewer.close();
		await until(() => c.calls.some((x) => x.op === "screen_close" && x.args.channel === channel));
	});

	it("delivers what the computer says while it answers screen_open, and forgets a stream that failed to open", async () => {
		const u = await mk("rl-screen-early");
		const { c } = await pairAndConnect(u);
		const say = (args: any, data: string) => c.ws.send(JSON.stringify({ type: "screen", channel: args.channel, data }));
		c.handlers.set("screen_open", (args: any) => {
			if (args.display === "broken") {
				say(args, "too late");
				throw new Error("no such display");
			}
			// The computer's hello and session_opened go out before its reply does.
			say(args, '{"type":"hello"}');
			say(args, '{"type":"session_opened"}');
			return {};
		});
		const computer = await app.relay.acquire(u.principal.ownerId, "desktop_screen");
		const heard: (string | Uint8Array | null)[] = [];
		await computer.openScreen(5, (data) => void heard.push(data));
		await until(() => heard.length === 2);
		expect(heard).toEqual(['{"type":"hello"}', '{"type":"session_opened"}']);
		const failed: (string | Uint8Array | null)[] = [];
		await expect(computer.openScreen(6, (data) => void failed.push(data), "broken")).rejects.toThrow(/no such display/);
		c.ws.send(JSON.stringify({ type: "screen", channel: 6, data: "after" }));
		c.ws.send(JSON.stringify({ type: "screen", channel: 5, data: "sentinel" }));
		await until(() => heard.length === 3);
		expect(failed.filter((data) => data !== "too late")).toEqual([]);
	});

	it.each([false, true])("takes the browser over through DevTools (legacy=%s)", async (legacy) => {
		const u = await mk(legacy ? "rl-browser-old" : "rl-browser");
		const { c } = await pairAndConnect(u);
		const sent: any[] = [];
		let selectedText = "remote selection";
		c.handlers.set("browser_connect", () => ({ channel: 77 }));
		c.handlers.set("browser_disconnect", () => ({}));
		c.handlers.set("browser_control", (args: any) => { if (legacy) throw new Error("This computer doesn't know the call browser_control. Update pim-computer."); return { userControlled: args.mode === "user" }; });
		c.ws.on("message", (data) => {
			const m = JSON.parse(data.toString());
			if (m.type !== "cdp") return;
			const cdp = JSON.parse(m.data);
			sent.push(cdp);
			const answer = (result: unknown) => c.ws.send(JSON.stringify({ type: "cdp", channel: 77, data: JSON.stringify({ id: cdp.id, result }) }));
			if (cdp.method === "Target.getTargets") answer({ targetInfos: [{ type: "page", targetId: "T1" }] });
			else if (cdp.method === "Target.attachToTarget") answer({ sessionId: "S1" });
			else if (cdp.method === "Page.startScreencast") {
				answer({});
				c.ws.send(JSON.stringify({ type: "cdp", channel: 77, data: JSON.stringify({ sessionId: "S1", method: "Page.screencastFrame", params: { data: "JPEGDATA", sessionId: 5, metadata: { deviceWidth: 800, deviceHeight: 600 } } }) }));
				c.ws.send(JSON.stringify({ type: "cdp", channel: 77, data: JSON.stringify({ sessionId: "S1", method: "Page.frameNavigated", params: { frame: { url: "https://example.com/" } } }) }));
			} else if (cdp.method === "Runtime.evaluate") answer({ result: { value: selectedText } });
			else if (cdp.method === "Page.getNavigationHistory") answer({ currentIndex: 1, entries: [{ id: 7 }, { id: 8 }] });
			else answer({});
		});
		const viewer = await wsOpen("/api/browser/live?session=chat1", { cookie: u.cookie });
		const got: any[] = [];
		viewer.on("message", (d) => got.push(JSON.parse(d.toString())));
		await until(() => got.length === 3);
		expect(got).toEqual([{ type: "frame", data: "JPEGDATA", width: 800, height: 600 }, { type: "page", url: "https://example.com/", title: "" }, { type: "control", userControlled: false }]);
		expect(c.calls.find((x) => x.op === "browser_connect")!.args).toEqual({ thread: "chat1" });
		await until(() => sent.some((s) => s.method === "Page.screencastFrameAck" && s.params.sessionId === 5));
		viewer.send(JSON.stringify({ type: "copy" }));
		viewer.send(JSON.stringify({ type: "control", mode: "user" }));
		await until(() => got.some((message) => message.type === "control" && message.userControlled));
		expect(c.calls.find((x) => x.op === "browser_control")!.args).toEqual({ thread: "chat1", channel: 77, mode: "user" });
		expect(sent.some((s) => s.method === "Runtime.evaluate")).toBe(false);
		viewer.send(JSON.stringify({ type: "copy" }));
		await until(() => got.some((message) => message.type === "clipboard"));
		expect(got.find((message) => message.type === "clipboard")).toEqual({ type: "clipboard", text: "remote selection" });
		expect(sent.find((s) => s.method === "Runtime.evaluate")).toMatchObject({ sessionId: "S1", params: { expression: BROWSER_SELECTION_EXPRESSION, returnByValue: true } });
		selectedText = "";
		viewer.send(JSON.stringify({ type: "copy" }));
		await until(() => got.filter((message) => message.type === "clipboard").length === 2);
		expect(got.filter((message) => message.type === "clipboard").at(-1)).toEqual({ type: "clipboard", text: "" });
		viewer.send(JSON.stringify({ type: "key", event: "keyDown", key: "a", modifiers: 4 }));
		await until(() => sent.some((s) => s.params?.commands?.includes("selectAll")));
		const computer = await app.relay.acquire(u.principal.ownerId, "browser");
		await expect(computer.call("browser_assert_control", { thread: "chat1" })).rejects.toThrow(/browser_user_controlled/);
		viewer.send(JSON.stringify({ type: "mouse", event: "mousePressed", x: 10, y: 20, button: "left", clickCount: 1 }));
		await until(() => sent.some((s) => s.method === "Input.dispatchMouseEvent"));
		expect(sent.find((s) => s.method === "Input.dispatchMouseEvent")).toMatchObject({ sessionId: "S1", params: { type: "mousePressed", x: 10, y: 20, button: "left", buttons: 1, clickCount: 1 } });
		viewer.send(JSON.stringify({ type: "key", event: "keyDown", key: "a", code: "KeyA", text: "a", keyCode: 65 }));
		await until(() => sent.some((s) => s.method === "Input.dispatchKeyEvent"));
		// What the browser screen sends besides the pointer and keys: typed text, an address, and back, forward and reload.
		viewer.send(JSON.stringify({ type: "text", text: "hello" }));
		viewer.send(JSON.stringify({ type: "navigate", url: "https://example.org/" }));
		viewer.send(JSON.stringify({ type: "reload" }));
		await until(() => sent.some((s) => s.method === "Page.reload"));
		expect(sent.find((s) => s.method === "Input.insertText")).toMatchObject({ sessionId: "S1", params: { text: "hello" } });
		expect(sent.find((s) => s.method === "Page.navigate")).toMatchObject({ sessionId: "S1", params: { url: "https://example.org/" } });
		viewer.send(JSON.stringify({ type: "back" }));
		await until(() => sent.some((s) => s.method === "Page.navigateToHistoryEntry"));
		expect(sent.find((s) => s.method === "Page.navigateToHistoryEntry")!.params).toEqual({ entryId: 7 });
		viewer.send(JSON.stringify({ type: "control", mode: "agent" }));
		await until(() => got.filter((message) => message.type === "control" && !message.userControlled).length === 2);
		await expect(computer.call("browser_assert_control", { thread: "chat1" })).resolves.toBeNull();
		viewer.close();
		await until(() => c.calls.some((x) => x.op === "browser_disconnect"));
	});

	it("takes over the shared browser when the computer has no displayd to give the chat one", async () => {
		const u = await mk("rl-browser-shared");
		const { c } = await pairAndConnect(u);
		c.handlers.set("browser_connect", (args: any) => {
			if (args.thread) throw Object.assign(new Error("no display allocated: displayd is not reachable on this computer"), { code: "ENODISPLAY" });
			return { channel: 78 };
		});
		c.handlers.set("browser_disconnect", () => ({}));
		c.ws.on("message", (data) => {
			const m = JSON.parse(data.toString());
			if (m.type !== "cdp") return;
			const cdp = JSON.parse(m.data);
			const answer = (result: unknown) => c.ws.send(JSON.stringify({ type: "cdp", channel: 78, data: JSON.stringify({ id: cdp.id, result }) }));
			if (cdp.method === "Target.getTargets") answer({ targetInfos: [{ type: "page", targetId: "T1" }] });
			else if (cdp.method === "Target.attachToTarget") answer({ sessionId: "S1" });
			else answer({});
		});
		const viewer = await wsOpen("/api/browser/live?session=chat1", { cookie: u.cookie });
		await until(() => c.calls.filter((x) => x.op === "browser_connect").length === 2);
		expect(c.calls.filter((x) => x.op === "browser_connect").map((x) => x.args)).toEqual([{ thread: "chat1" }, {}]);
		viewer.close();
	});
});

const call = (host: string, path: string, headers: Record<string, string> = {}, method = "GET", body?: string) =>
	new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
		const port = (server.address() as { port: number }).port;
		const req = httpRequest({ host: "127.0.0.1", port, path, method, headers: { host, ...headers } }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString() }));
		});
		req.on("error", reject);
		req.end(body);
	});

const backend = (files: Record<string, string> = {}, access: "owner" | "circles" | "public" = "owner") => ({ title: "Notes", kind: "backend" as const, files: { "pim.app.json": JSON.stringify({ backend: { command: "node server.js" }, access }), "server.js": "x", ...files } });

describe("apps with a backend, through the computer", () => {
	it("deploys only with a person's approval or a standing one, and only where a computer is connected", async () => {
		const u = await mk("rl-deploy");
		const ref = await app.apps.create(u.principal, backend());
		const manifest = { backend: { command: "node server.js" }, access: "owner" };
		const deploy = (p: Principal) => app.relay.deployApp(p, { id: ref.id, version: 1, files: { "server.js": "x" }, manifest, port: 18_000 });
		const agent: Principal = { kind: "agent", ownerId: OwnerId.parse(u.account.ownerId), agentId: "builder" };
		await expect(deploy(u.principal)).rejects.toMatchObject({ name: "CapabilityUnavailableError", capability: "app_deploy" }); // a person approved by asking, but nothing is connected
		const { c } = await pairAndConnect(u);
		c.handlers.set("app_start", () => ({ running: true }));
		// The release is copied first: a folder that is not there yet, its files, and the rename that makes it whole.
		c.handlers.set("stat", () => { throw new Error("ENOENT"); });
		for (const op of ["mkdir", "write", "rename"]) c.handlers.set(op, () => null);
		await expect(deploy(agent)).rejects.toMatchObject({ name: "ApprovalRequiredError", action: "app:deploy" });
		expect(await deploy(u.principal)).toEqual({ running: true });
		const start = c.calls.find((x) => x.op === "app_start")!.args;
		expect(start).toMatchObject({ id: computerAppId(ref.id), dir: `/workspace/.pim/apps/${computerAppId(ref.id)}/v1`, command: "node server.js", port: 18_000, data: `/workspace/.pim/apps/${computerAppId(ref.id)}/data`, env: { PIM_APP_ID: ref.id, PIM_APP_SECRET: app.relay.appSecret(u.account.ownerId, ref.id) } });
		expect(c.calls.filter((x) => x.op === "write").map((x) => x.args.path)).toEqual([`/workspace/.pim/apps/${computerAppId(ref.id)}/v1.${(c.calls.find((x) => x.op === "rename")!.args.from as string).split(".").pop()}/server.js`]);
		await app.identity.authz.grantStanding(admin.principal, { ownerId: u.account.ownerId, action: "app:deploy", scope: { app: ref.id, access: "owner" } });
		expect(await deploy(agent)).toEqual({ running: true }); // the standing approval stands in for the person
		// Another app's secret is another secret.
		expect(app.relay.appSecret(u.account.ownerId, "other")).not.toBe(app.relay.appSecret(u.account.ownerId, ref.id));
	});

	it("relays a token path to the backend with Pim's rules: no cookies in or out, a policy of its own, and the owner's status", async () => {
		const u = await mk("rl-token");
		const ref = await app.apps.create(u.principal, backend());
		const { path } = await app.apps.openHosted(u.principal, ref.id);
		expect((await call("127.0.0.1", path)).status).toBe(501); // no computer is connected: the page says its backend isn't running
		expect((await call("127.0.0.1", path.replace(/\/[^/]+\/$/, "/bogus/"))).status).toBe(404);
		const { c } = await pairAndConnect(u);
		c.handlers.set("app_http", (a) => ({ status: 200, headers: { "content-type": "application/json", "set-cookie": "sid=1; Path=/", "strict-transport-security": "max-age=1", "content-security-policy": "default-src *" }, body: Buffer.from(JSON.stringify(a)).toString("base64") }));
		const r = await call("127.0.0.1", `${path}api/items?x=1`, { cookie: "pim_session=SECRET; other=1", authorization: "Bearer SECRET", "user-agent": "t", "x-pim-user": "forged", accept: "application/json" }, "POST", "payload");
		expect(r.status).toBe(200);
		const seen = JSON.parse(r.body);
		const sent = Object.fromEntries(seen.headers as [string, string][]);
		expect(seen).toMatchObject({ id: computerAppId(ref.id), method: "POST", path: "/api/items?x=1", body: Buffer.from("payload").toString("base64") });
		expect(sent).toEqual({ "user-agent": "t", accept: "application/json", "x-forwarded-prefix": path.replace(/\/$/, "") }); // never Pim's cookies, authorization, or forged x-pim-*
		expect(r.headers["set-cookie"]).toBeUndefined();
		expect(r.headers["strict-transport-security"]).toBeUndefined();
		expect(r.headers["content-security-policy"]).toContain("default-src 'self'");
		expect(r.headers["content-security-policy"]).not.toContain("*");
		// Too-large requests are refused, a hung-up computer is 503, and the owner's status governs.
		expect((await call("127.0.0.1", path, {}, "POST", "x".repeat(1_048_577))).status).toBe(400);
		await app.identity.setStatus(admin.principal, u.account.ownerId, "suspended");
		expect((await call("127.0.0.1", path)).status).toBe(403);
		await app.identity.setStatus(admin.principal, u.account.ownerId, "active");
		expect((await call("127.0.0.1", path)).status).toBe(200);
		await app.identity.setStatus(admin.principal, u.account.ownerId, "deleted");
		expect((await call("127.0.0.1", path)).status).toBe(410); // gone, however the address was reached
	});

	it("serves an app at <label>.<apps origin>: public to anyone, circles only to members after /hosted/enter, owner-only otherwise", async () => {
		const owner = await mk("rl-own");
		const friend = await mk("rl-friend");
		const stranger = await mk("rl-stranger");
		const { c } = await pairAndConnect(owner);
		c.handlers.set("app_http", (a) => ({ status: 200, headers: { "set-cookie": ["a=1; Domain=apps.test; Path=/", "pim_app=hijack"] }, body: Buffer.from(JSON.stringify(Object.fromEntries(a.headers as [string, string][]))).toString("base64") }));
		const pub = await app.apps.create(owner.principal, backend({}, "public"));
		const label = (await app.apps.byLabel((await (async () => (await import("../src/apps.ts")).appLabel(owner.account.ownerId, pub.id))())))!;
		expect(label).toMatchObject({ id: pub.id, access: "private" }); // the manifest's access is a statement of intent: sharing is set explicitly
		const host = (await import("../src/apps.ts")).appLabel(owner.account.ownerId, pub.id) + ".apps.test";
		await app.apps.setAccess(owner.principal, pub.id, "public");
		const open = await call(host, "/page?x=1");
		expect(open.status).toBe(200);
		expect(JSON.parse(open.body)).toMatchObject({ "x-forwarded-host": host, "x-forwarded-proto": "http" });
		expect(JSON.parse(open.body)["x-pim-user"]).toBeUndefined(); // nobody known: no identity headers
		expect(open.headers["set-cookie"]).toEqual(["a=1; Path=/"]); // its own cookie kept to its own address; Domain removed; the one Pim keeps dropped
		expect((await call("nobody-here.apps.test", "/")).status).toBe(404);

		// Circles: no cookie sends the visitor to Pim to sign in; Pim answers a signed-in member with a one-minute code that the app trades for its cookie.
		await app.apps.setAccess(owner.principal, pub.id, "circles", [(await app.sharing.createCircle(owner.principal, "Friends")).id]);
		const circle = (await app.sharing.circles(owner.principal))[0]!;
		await app.apps.setAccess(owner.principal, pub.id, "circles", [circle.id]);
		await app.sharing.addMember(owner.principal, circle.id, "rl-friend");
		const anon = await call(host, "/");
		expect(anon.status).toBe(302);
		expect(anon.headers.location).toBe(`http://pim.test/hosted/enter?app=${encodeURIComponent(host.split(".")[0]!)}&next=%2F`);
		const label0 = host.split(".")[0]!;
		// The cookie Pim keeps is not sent with a visit from another site, so the first answer is a page that sends the browser back here itself (`go`); a visit without the cookie then is told to sign in.
		const interstitial = await call("127.0.0.1", `/hosted/enter?app=${label0}&next=%2Fdash`);
		expect(interstitial.status).toBe(200);
		expect(String(interstitial.headers["content-type"])).toContain("text/html");
		expect(interstitial.body).toContain("url=http://pim.test/hosted/enter");
		expect(interstitial.body).toContain("go=1");
		const signedOut = await call("127.0.0.1", `/hosted/enter?app=${label0}&go=1`);
		expect(signedOut.status).toBe(401);
		expect(signedOut.body).toContain("Sign in to Pim");
		const enter = await call("127.0.0.1", `/hosted/enter?app=${label0}&go=1&next=%2Fdash`, { cookie: friend.cookie });
		expect(enter.status).toBe(302);
		const to = new URL(enter.headers.location as string);
		expect(to.hostname).toBe(host);
		expect(to.pathname).toBe("/dash");
		const code = to.searchParams.get("pim_enter")!;
		const exchanged = await call(host, `/dash?pim_enter=${code}`);
		expect(exchanged.status).toBe(302);
		expect(exchanged.headers.location).toBe("/dash");
		const appCookie = String(exchanged.headers["set-cookie"]).split(";")[0]!;
		expect(String(exchanged.headers["set-cookie"])).toMatch(/HttpOnly; SameSite=Lax/);
		expect((await call(host, `/dash?pim_enter=${code}`)).status).toBe(404); // a code answers once
		const member = await call(host, "/dash", { cookie: `${appCookie}; theme=dark` });
		expect(member.status).toBe(200);
		const headers = JSON.parse(member.body);
		expect(headers).toMatchObject({ "x-pim-user": "rl-friend", "x-pim-user-id": friend.account.ownerId, cookie: "theme=dark" }); // the app's own cookies pass; Pim's does not
		// The signature is the HMAC of <user id>.<time> under the app's own secret, which a backend can check.
		expect(headers["x-pim-signature"]).toBe(createHmac("sha256", app.relay.appSecret(owner.account.ownerId, pub.id)).update(`${friend.account.ownerId}.${headers["x-pim-time"]}`).digest("base64url"));
		// A stranger is not let in; taking the friend out of the circle stops them at their next request.
		expect((await call("127.0.0.1", `/hosted/enter?app=${label0}&go=1`, { cookie: stranger.cookie })).status).toBe(404);
		await app.sharing.removeMember(owner.principal, circle.id, friend.account.ownerId);
		expect((await call(host, "/dash", { cookie: appCookie })).status).toBe(404);
		// Back in, but suspended: the app does not run for anyone while its owner is suspended.
		await app.sharing.addMember(owner.principal, circle.id, "rl-friend");
		expect((await call(host, "/dash", { cookie: appCookie })).status).toBe(200);
		await app.identity.setStatus(admin.principal, owner.account.ownerId, "suspended");
		expect((await call(host, "/dash", { cookie: appCookie })).status).toBe(403);
		await app.identity.setStatus(admin.principal, owner.account.ownerId, "active");
		// Guests never open an app.
		await app.identity.setRole(admin.principal, friend.account.ownerId, "guest");
		expect((await call(host, "/dash", { cookie: appCookie })).status).toBe(404);
	});

	it("relays an app's WebSocket through the computer, by token path and at its own address, after the same checks", async () => {
		const u = await mk("rl-appws");
		const ref = await app.apps.create(u.principal, backend());
		const { path } = await app.apps.openHosted(u.principal, ref.id);
		await expect(wsOpen(`${path}socket`)).rejects.toMatchObject({ status: 501 }); // no computer
		const { c } = await pairAndConnect(u);
		c.handlers.set("app_ws_open", () => ({ channel: 9 }));
		c.handlers.set("app_ws_close", () => ({}));
		await expect(wsOpen(`${path.replace(/\/[^/]+\/$/, "/bogus/")}socket`)).rejects.toMatchObject({ status: 404 });
		const ws = await wsOpen(`${path}socket?room=1`);
		await until(() => c.calls.some((x) => x.op === "app_ws_open"));
		expect(c.calls.find((x) => x.op === "app_ws_open")!.args).toMatchObject({ id: computerAppId(ref.id), path: "/socket?room=1", headers: { "x-forwarded-prefix": path.replace(/\/$/, "") } });
		const got: (string | Buffer)[] = [];
		ws.on("message", (d, bin) => got.push(bin ? (d as Buffer) : d.toString()));
		ws.send("hello");
		ws.send(Buffer.from([1, 2, 3]));
		await until(() => c.frames.filter((f) => f.type === "app_ws").length === 2);
		expect(c.frames.filter((f) => f.type === "app_ws")).toEqual([{ type: "app_ws", channel: 9, data: "hello", binary: false }, { type: "app_ws", channel: 9, data: Buffer.from([1, 2, 3]).toString("base64"), binary: true }]);
		c.ws.send(JSON.stringify({ type: "app_ws", channel: 9, data: "pong" }));
		c.ws.send(JSON.stringify({ type: "app_ws", channel: 9, data: Buffer.from("bin").toString("base64"), binary: true }));
		await until(() => got.length === 2);
		expect([got[0], Buffer.from(got[1] as Buffer).toString()]).toEqual(["pong", "bin"]);
		ws.close();
		await until(() => c.calls.some((x) => x.op === "app_ws_close"));
		await app.identity.setStatus(admin.principal, u.account.ownerId, "suspended");
		await expect(wsOpen(`${path}socket`)).rejects.toMatchObject({ status: 403 });
	});
});

describe("remote browser selection expression", () => {
  const selection = (document: object) => runInNewContext(BROWSER_SELECTION_EXPRESSION, { document });
  it("reads page selection and empty selections", () => {
    expect(selection({ activeElement: null, defaultView: { getSelection: () => "page text" } })).toBe("page text");
    expect(selection({ activeElement: null, defaultView: { getSelection: () => null } })).toBe("");
  });
  it.each(["INPUT", "TEXTAREA"])("reads the focused %s range instead of page selection", (tagName) => {
    expect(selection({ activeElement: { tagName, value: "hello world", selectionStart: 1, selectionEnd: 5 } })).toBe("ello");
    expect(selection({ activeElement: { tagName, value: "hello", selectionStart: 2, selectionEnd: 2 } })).toBe("");
  });
  it("follows focused same-origin frames and shadow roots", () => {
    const field = { tagName: "TEXTAREA", value: "nested", selectionStart: 0, selectionEnd: 6 };
    expect(selection({ activeElement: { contentDocument: { activeElement: { shadowRoot: { activeElement: field } } } } })).toBe("nested");
  });
  it("tolerates inaccessible frames", () => {
    const frame = { get contentDocument() { throw new Error("cross origin"); } };
    expect(selection({ activeElement: frame, defaultView: { getSelection: () => "" } })).toBe("");
  });
});

describe("PimOS hooks over the computer's connection", () => {
	it("answers a hook a terminal sent for the space the connection belongs to, and says why when it refuses", async () => {
		app.relay.pimosHook = (owner, hook, signal) => handlePimOsHook(app, owner, hook, { signal });
		try {
			const u = await mk("rl-pimos");
			const other = await mk("rl-pimos-other");
			const chat = await app.conversations.create(u.principal, {});
			const otherChat = await app.conversations.create(other.principal, {});
			const { c } = await pairAndConnect(u);
			const answer = async (id: string, hook: unknown) => {
				c.ws.send(JSON.stringify({ type: "pimos", id, hook }));
				await until(() => c.frames.some((f) => f.type === "pimos_reply" && f.id === id));
				return c.frames.find((f) => f.type === "pimos_reply" && f.id === id);
			};
			expect(await answer("h1", { action: "send", chatId: chat, message: "hello from the terminal" })).toMatchObject({ ok: true, result: { delivered: true, chatId: chat } });
			expect((await app.conversations.pending(u.account.ownerId, chat)).map((one) => one.kind)).toEqual(["user_message"]);
			// Another space's chat, and a hook that is not one: each is refused with its status, and nothing is written.
			expect(await answer("h2", { action: "send", chatId: otherChat, message: "no" })).toMatchObject({ ok: false, error: { status: 404 } });
			expect(await answer("h3", { action: "nope" })).toMatchObject({ ok: false, error: { status: 400 } });
			expect(await app.conversations.pending(other.account.ownerId, otherChat)).toEqual([]);
		} finally {
			app.relay.pimosHook = null;
		}
	});

	it("says so when this Pim has no handler for hooks", async () => {
		const u = await mk("rl-pimos-none");
		const { c } = await pairAndConnect(u);
		c.ws.send(JSON.stringify({ type: "pimos", id: "h1", hook: { action: "send", message: "hi" } }));
		await until(() => c.frames.some((f) => f.type === "pimos_reply"));
		expect(c.frames.find((f) => f.type === "pimos_reply")).toMatchObject({ id: "h1", ok: false, error: { status: 501 } });
	});
});

describe("multi-device Outpost safety, uniqueness, and legacy compatibility", () => {
	const connectToken = async (ownerId: string, token: string, computerId: string) => {
		const c = new FakeComputer(token, 2);
		await c.connect();
		await until(async () => {
			try {
				return (await app.relay.acquire(ownerId, "status", { computerId })).info !== null;
			} catch {
				return false;
			}
		});
		return c;
	};

	it("enforces transaction-safe active Outpost name uniqueness under concurrent pair and rename", async () => {
		const u = await mk("rl-unique");
		const results = await Promise.allSettled([
			app.relay.pairOutpost(u.principal, "Studio", 2),
			app.relay.pairOutpost(u.principal, "  studio  ", 2),
		]);
		const ok = results.filter((r): r is PromiseFulfilledResult<{ computerId: string; name: string; token: string }> => r.status === "fulfilled");
		const err = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
		expect(ok).toHaveLength(1);
		expect(err).toHaveLength(1);
		expect(err[0]!.reason).toMatchObject({ status: 409 });
		// Only one active computer consumer exists; the failed attempt's consumer was revoked cleanly.
		const activeConsumers = await app.db.owner(u.account.ownerId, async (tx) => (await tx.query("SELECT id FROM pim_app.token_consumers WHERE kind = 'computer' AND revoked_at IS NULL")).rowCount);
		expect(activeConsumers).toBe(1);

		const second = await app.relay.pairOutpost(u.principal, "Laptop", 2);
		const third = await app.relay.pairOutpost(u.principal, "Workstation", 2);
		const renames = await Promise.allSettled([
			app.relay.renameOutpost(u.principal, second.computerId, "SharedName"),
			app.relay.renameOutpost(u.principal, third.computerId, " sharedname "),
		]);
		expect(renames.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(renames.filter((r) => r.status === "rejected")).toHaveLength(1);
		expect((renames.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
	});

	it("preserves additional Outposts across legacy pair/unpair and refuses ambiguous untargeted unpair/acquire", async () => {
		const u = await mk("rl-legacy-safe");
		const alpha = await app.relay.pairOutpost(u.principal, "Alpha", 2);
		const beta = await app.relay.pairOutpost(u.principal, "Beta", 2);
		const cAlpha = await connectToken(u.account.ownerId, alpha.token, alpha.computerId);
		const cBeta = await connectToken(u.account.ownerId, beta.token, beta.computerId);
		cAlpha.handlers.set("shell", () => ({ stdout: "from-alpha", code: 0 }));
		cBeta.handlers.set("shell", () => ({ stdout: "from-beta", code: 0 }));
		try {
			// With two Outposts and no legacy default, untargeted acquire and legacy unpair refuse with 409 instead of picking or revoking arbitrarily.
			await expect(app.relay.acquire(u.account.ownerId, "shell")).rejects.toMatchObject({ status: 409, code: "ambiguous_outpost" });
			expect(await app.relay.status(u.principal)).toMatchObject({ state: "none", computer: null, ambiguous: true });
			await expect(app.relay.unpair(u.principal)).rejects.toMatchObject({ status: 409, code: "ambiguous_outpost" });
			expect(cAlpha.closed).toBeNull();
			expect(cBeta.closed).toBeNull();

			// Legacy pair creates a deterministic legacy default without revoking Alpha or Beta.
			const legacy1 = await app.relay.pair(u.principal, "Legacy Default", 2);
			const cLegacy1 = await connectToken(u.account.ownerId, legacy1.token, legacy1.computerId);
			cLegacy1.handlers.set("shell", () => ({ stdout: "from-legacy1", code: 0 }));
			expect(cAlpha.closed).toBeNull();
			expect(cBeta.closed).toBeNull();
			expect((await app.relay.listOutposts(u.principal)).map((o) => o.name).sort()).toEqual(["Alpha", "Beta", "Legacy Default"]);

			// Untargeted acquire deterministically picks Legacy Default (never Alpha/Beta), and fails offline if Legacy Default drops rather than switching.
			expect(await (await app.relay.acquire(u.account.ownerId, "shell")).call("shell", {})).toEqual({ stdout: "from-legacy1", code: 0 });
			cLegacy1.ws.close();
			await until(() => cLegacy1.closed !== null);
			await expect(app.relay.acquire(u.account.ownerId, "shell")).rejects.toMatchObject({ name: "CapabilityUnavailableError" });
			expect(await (await app.relay.acquireTarget(u.principal, { computerId: alpha.computerId }, "shell")).call("shell", {})).toEqual({ stdout: "from-alpha", code: 0 });
			expect(await (await app.relay.acquireTarget(u.principal, { computerId: beta.computerId }, "shell")).call("shell", {})).toEqual({ stdout: "from-beta", code: 0 });

			// Name collision on legacy pair rolls back cleanly without revoking Legacy Default, Alpha, or Beta.
			await expect(app.relay.pair(u.principal, "Alpha", 2)).rejects.toMatchObject({ status: 409 });
			expect((await app.relay.listOutposts(u.principal)).map((o) => o.id).sort()).toEqual([alpha.computerId, beta.computerId, legacy1.computerId].sort());

			// Re-pairing legacy replaces ONLY Legacy Default; Alpha and Beta remain active and connected.
			const legacy2 = await app.relay.pair(u.principal, "Legacy Default 2", 2);
			const cLegacy2 = await connectToken(u.account.ownerId, legacy2.token, legacy2.computerId);
			expect(cAlpha.closed).toBeNull();
			expect(cBeta.closed).toBeNull();
			expect((await app.relay.listOutposts(u.principal)).map((o) => o.name).sort()).toEqual(["Alpha", "Beta", "Legacy Default 2"]);

			// Legacy unpair revokes ONLY Legacy Default 2; Alpha and Beta remain active and connected.
			await app.relay.unpair(u.principal);
			await until(() => cLegacy2.closed !== null);
			expect(cAlpha.closed).toBeNull();
			expect(cBeta.closed).toBeNull();
			expect((await app.relay.listOutposts(u.principal)).map((o) => o.name).sort()).toEqual(["Alpha", "Beta"]);
			expect(await (await app.relay.acquireTarget(u.principal, { computerId: alpha.computerId }, "shell")).call("shell", {})).toEqual({ stdout: "from-alpha", code: 0 });
			expect(await (await app.relay.acquireTarget(u.principal, { computerId: beta.computerId }, "shell")).call("shell", {})).toEqual({ stdout: "from-beta", code: 0 });
		} finally {
			cAlpha.ws.terminate();
			cBeta.ws.terminate();
		}
	});

	it("pins a hosted backend app to its deployed Outpost and never silently switches to another online Outpost", async () => {
		const u = await mk("rl-backend-pin");
		const alpha = await app.relay.pairOutpost(u.principal, "Alpha", 2);
		const beta = await app.relay.pairOutpost(u.principal, "Beta", 2);
		const cAlpha = await connectToken(u.account.ownerId, alpha.token, alpha.computerId);
		const cBeta = await connectToken(u.account.ownerId, beta.token, beta.computerId);
		cAlpha.handlers.set("app_http", () => ({ status: 200, headers: {}, body: Buffer.from("served-by-alpha").toString("base64") }));
		cBeta.handlers.set("app_http", () => ({ status: 200, headers: {}, body: Buffer.from("served-by-beta").toString("base64") }));
		try {
			const ref = await app.apps.create(u.principal, backend());
			await app.apps.backendRan(u.principal, ref.id, 1, "owner", alpha.computerId);
			const { path } = await app.apps.openHosted(u.principal, ref.id);
			const first = await call("127.0.0.1", path);
			expect(first.status).toBe(200);
			expect(first.body).toBe("served-by-alpha");

			// When Alpha drops while Beta stays online, hosted traffic fails offline (501) and NEVER silently switches to Beta.
			cAlpha.ws.close();
			await until(() => cAlpha.closed !== null);
			const offline = await call("127.0.0.1", path);
			expect(offline.status).toBe(501);
			expect(cBeta.calls.filter((c) => c.op === "app_http")).toHaveLength(0);
		} finally {
			cAlpha.ws.terminate();
			cBeta.ws.terminate();
		}
	});

	it("serializes concurrent legacy pair() calls (empty and existing default) with one final default and zero orphan consumers", async () => {
		const u = await mk("rl-concurrent-legacy");
		const alpha = await app.relay.pairOutpost(u.principal, "Alpha", 2);
		const beta = await app.relay.pairOutpost(u.principal, "Beta", 2);
		const cAlpha = await connectToken(u.account.ownerId, alpha.token, alpha.computerId);
		const cBeta = await connectToken(u.account.ownerId, beta.token, beta.computerId);
		const activeState = async () =>
			app.db.owner(u.account.ownerId, async (tx) => {
				const computers = (await tx.query("SELECT id, name, consumer_id, is_legacy_default FROM pim_app.computers WHERE revoked_at IS NULL ORDER BY id")).rows as {
					id: string;
					name: string;
					consumer_id: string;
					is_legacy_default: boolean;
				}[];
				const consumers = (await tx.query("SELECT id FROM pim_app.token_consumers WHERE kind = 'computer' AND revoked_at IS NULL ORDER BY id")).rows as { id: string }[];
				return { computers, consumers };
			});
		try {
			// Case 1: no existing legacy default — two concurrent legacy pair() calls with distinct names serialize cleanly.
			const firstPair = await Promise.all([
				app.relay.pair(u.principal, "Legacy-A", 2),
				app.relay.pair(u.principal, "Legacy-B", 2),
			]);
			const afterFirst = await activeState();
			const legacyAfterFirst = afterFirst.computers.filter((c) => c.is_legacy_default);
			expect(legacyAfterFirst).toHaveLength(1);
			expect(["Legacy-A", "Legacy-B"]).toContain(legacyAfterFirst[0]!.name);
			expect(afterFirst.computers.filter((c) => !c.is_legacy_default).map((c) => c.name).sort()).toEqual(["Alpha", "Beta"]);
			expect(afterFirst.consumers.map((c) => c.id).sort()).toEqual(afterFirst.computers.map((c) => c.consumer_id).sort());
			expect(cAlpha.closed).toBeNull();
			expect(cBeta.closed).toBeNull();

			// Connect the winning first default so we also verify disconnect on concurrent replacement.
			const winner1 = firstPair.find((p) => p.computerId === legacyAfterFirst[0]!.id)!;
			const cLegacy1 = await connectToken(u.account.ownerId, winner1.token, winner1.computerId);

			// Case 2: existing legacy default — two more concurrent legacy pair() calls replace the old default cleanly with zero orphan consumers.
			await Promise.all([
				app.relay.pair(u.principal, "Legacy-C", 2),
				app.relay.pair(u.principal, "Legacy-D", 2),
			]);
			await until(() => cLegacy1.closed !== null);
			const afterSecond = await activeState();
			const legacyAfterSecond = afterSecond.computers.filter((c) => c.is_legacy_default);
			expect(legacyAfterSecond).toHaveLength(1);
			expect(["Legacy-C", "Legacy-D"]).toContain(legacyAfterSecond[0]!.name);
			expect(afterSecond.computers.filter((c) => !c.is_legacy_default).map((c) => c.name).sort()).toEqual(["Alpha", "Beta"]);
			expect(afterSecond.consumers.map((c) => c.id).sort()).toEqual(afterSecond.computers.map((c) => c.consumer_id).sort());
			expect(cAlpha.closed).toBeNull();
			expect(cBeta.closed).toBeNull();
		} finally {
			cAlpha.ws.terminate();
			cBeta.ws.terminate();
		}
	});

	it("preserves Outpost capabilities, headless mode, and availability from hello and updates them on capabilities_update", async () => {
		const u = await mk("rl-caps");
		const mac = await app.relay.pairOutpost(u.principal, "Anibal MacBook", 2);
		const ws = await wsOpen("/api/computer/connect", { Authorization: `Bearer ${mac.token}` });
		try {
			ws.send(
				JSON.stringify({
					type: "hello",
					agent: "pim-computer",
					hostname: "anibals-macbook",
					platform: "darwin",
					arch: "arm64",
					user: "anibal",
					root: "/Users/anibal/Projects",
					browser: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
					screen: true,
					desktop: true,
					version: 2,
					headless: false,
					availability: "permission_blocked",
					codingProjectsDir: "/Users/anibal/Developer/Pim",
					capabilities: {
						files: { status: "enabled" },
						desktop_read: { status: "permission_blocked", reason: "Screen Recording permission required" },
						desktop_control: { status: "enabled" },
					},
				}),
			);
			const findMac = async () => (await app.relay.listOutposts(u.principal)).find((o) => o.id === mac.computerId);
			await until(async () => Boolean((await findMac())?.info));
			const initial = await findMac();
			expect(initial?.info).toMatchObject({
				platform: "darwin",
				arch: "arm64",
				headless: false,
				availability: "permission_blocked",
				codingProjectsDir: "/Users/anibal/Developer/Pim",
				capabilities: {
					files: { status: "enabled" },
					desktop_read: { status: "permission_blocked", reason: "Screen Recording permission required" },
					desktop_control: { status: "enabled" },
				},
			});

			// Live capability update when permission is granted, codingProjectsDir changes, or user pauses locally.
			ws.send(
				JSON.stringify({
					type: "capabilities_update",
					availability: "paused",
					codingProjectsDir: "/Users/anibal/Code/Pim",
					capabilities: {
						files: { status: "temporarily_unavailable", reason: "Outpost access is paused locally" },
						desktop_read: { status: "temporarily_unavailable", reason: "Outpost access is paused locally" },
					},
				}),
			);
			await until(async () => (await findMac())?.info?.availability === "paused");
			const paused = await findMac();
			expect(paused?.info?.codingProjectsDir).toBe("/Users/anibal/Code/Pim");
			expect(paused?.info?.capabilities?.files).toEqual({
				status: "temporarily_unavailable",
				reason: "Outpost access is paused locally",
			});
		} finally {
			ws.terminate();
		}
	});
});

describe("a computer's presence", () => {
	const HELLO = JSON.stringify({ type: "hello", agent: "pim-outpost", hostname: "air", platform: "darwin", arch: "arm64", user: "me", root: "/Users/me/Pim", version: 2 });

	/** A socket that never says it closed, as one to a powered-off computer or through a network that drops packets doesn't. */
	class DeadSocket {
		readonly sent: string[] = [];
		closedWith: number | null = null;
		send(data: string | Uint8Array) {
			this.sent.push(String(data));
		}
		close(code?: number) {
			this.closedWith = code ?? 1000;
		}
	}

	const START = new Date("2026-12-28T11:00:00Z").getTime();
	const at = (ms: number) => vi.setSystemTime(START + ms);
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		at(0);
	});
	afterEach(() => vi.useRealTimers());

	const held = async (name: string) => {
		const u = await mk(name);
		const { computerId, token } = await app.relay.pairOutpost(u.principal, "M1 Native");
		const socket = new DeadSocket();
		const connection = await app.relay.connect(token, socket);
		connection.receive(HELLO);
		const online = async () => (await app.relay.listOutposts(u.principal)).find((o) => o.id === computerId)!;
		return { u, computerId, token, socket, connection, online };
	};

	it("answers ping with pong, and keeps a computer that pings online", async () => {
		const { socket, connection, online } = await held("rl-pinging");
		for (let t = 30_000; t <= 600_000; t += 30_000) {
			at(t);
			connection.receive("ping");
		}
		expect(socket.sent.filter((s) => s === "pong")).toHaveLength(20);
		expect((await online()).online).toBe(true);
		expect(socket.closedWith).toBeNull();
	});

	it("takes a computer silent for 100 seconds offline everywhere, with no close event", async () => {
		const { u, computerId, socket, online } = await held("rl-silent");
		const incarnation = (await online()).incarnation!;
		const pending = app.relay.require(u.account.ownerId, "shell").call("exec", {}, 35_000);
		at(100_000);
		expect(await online()).toMatchObject({ online: true, incarnation });
		expect(await app.relay.status(u.principal)).toMatchObject({ state: "online" });
		const told: string[] = [];
		const before = app.relay.changed;
		app.relay.changed = (owner) => void told.push(owner);
		try {
			at(100_001);
			expect(await online()).toMatchObject({ online: false, incarnation: null, info: null });
			await expect(pending).rejects.toMatchObject({ status: 503 });
			expect(socket.closedWith).toBe(4408);
			expect(told).toEqual([u.account.ownerId]);
		} finally {
			app.relay.changed = before;
		}
		expect(await app.relay.status(u.principal)).toMatchObject({ state: "offline", computer: { incarnation: null, info: null } });
		for (const reach of [
			() => app.relay.acquire(u.account.ownerId, "shell"),
			() => app.relay.acquireTarget(u.principal, { computerId, incarnation }, "shell"),
			() => app.relay.resolveOutpost(u.principal, "M1 Native", "shell"),
			async () => app.relay.require(u.account.ownerId, "shell", computerId),
		]) await expect(reach()).rejects.toMatchObject({ name: "CapabilityUnavailableError" });
	});

	it("keeps a stale connection's frames and close away from the one that replaced it", async () => {
		const { u, token, socket: old, connection: first, online } = await held("rl-replaced");
		const pending = app.relay.require(u.account.ownerId, "shell").call("exec", {}, 35_000);
		const socket = new DeadSocket();
		const second = await app.relay.connect(token, socket);
		second.receive(HELLO);
		expect(old.closedWith).toBe(4409);
		await expect(pending).rejects.toMatchObject({ status: 503 });
		await expect(app.relay.acquireTarget(u.principal, { computerId: second.computerId, incarnation: first.incarnation }, "shell")).rejects.toMatchObject({ status: 409 });
		// The old incarnation is still being heard from, which says nothing of the new one.
		at(90_000);
		first.receive("ping");
		expect(old.sent).not.toContain("pong");
		app.relay.disconnected(first);
		expect(await online()).toMatchObject({ online: true, incarnation: second.incarnation });
		at(100_001);
		first.receive("ping");
		expect((await online()).online).toBe(false);
	});

	it("keeps the session of a socket its host kept open, and tells nobody", async () => {
		const { u, token, connection, online } = await held("rl-kept");
		const session = { incarnation: connection.incarnation, info: connection.info };
		app.relay.disconnected(connection);
		const told: string[] = [];
		const before = app.relay.changed;
		app.relay.changed = (owner) => void told.push(owner);
		try {
			at(60_000);
			await app.relay.connect(token, Object.assign(new DeadSocket(), { session, heardAt: () => START + 50_000 }));
			expect(await online()).toMatchObject({ online: true, incarnation: session.incarnation, info: { hostname: "air" } });
			expect(told).toEqual([]);
			// Silence is counted from when its host last heard it, not from the rebuild.
			at(150_001);
			expect((await online()).online).toBe(false);
			expect(told).toEqual([u.account.ownerId]);
		} finally {
			app.relay.changed = before;
		}
	});

	it("refuses another process's call once the computer is silent", async () => {
		const served = new Map<string, Parameters<RelayBus["serve"]>[1]>();
		const bus: RelayBus = {
			serve: (owner, handlers, target) => (served.set(`${owner} ${target}`, handlers), () => void served.delete(`${owner} ${target}`)),
			request: async (owner, request, _timeout, target) => {
				const handlers = served.get(`${owner} ${target}`);
				if (!handlers) throw new RelayNobody();
				return handlers.rpc(request);
			},
			publish: () => undefined,
			subscribe: () => () => undefined,
		};
		const holder = new Relay(app.db);
		holder.useBus(bus);
		const other = new Relay(app.db);
		other.useBus(bus);
		const u = await mk("rl-bus-silent");
		const { computerId, token } = await holder.pairOutpost(u.principal, "M1 Native");
		(await holder.connect(token, new DeadSocket())).receive(HELLO);
		const remote = await other.acquire(u.account.ownerId, "shell", { computerId });
		expect((await other.listOutposts(u.principal))[0]).toMatchObject({ online: true });
		at(100_001);
		await expect(remote.call("exec", {})).rejects.toMatchObject({ name: "CapabilityUnavailableError" });
		expect((await other.listOutposts(u.principal))[0]).toMatchObject({ online: false, incarnation: null });
	});

	it("has the Gate drop a half-open socket on its own, with nobody asking", async () => {
		vi.useRealTimers();
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		at(0);
		const gate = createGate(app, {});
		const attached = attachSockets(gate, app, {});
		await new Promise<void>((r) => gate.listen(0, "127.0.0.1", r));
		const u = await mk("rl-half-open");
		const { token } = await app.relay.pairOutpost(u.principal, "M1 Native");
		const ws = new WebSocket(`ws://127.0.0.1:${(gate.address() as { port: number }).port}/api/computer/connect`, { headers: { Authorization: `Bearer ${token}` } });
		const told: string[] = [];
		const before = app.relay.changed;
		try {
			const heard: string[] = [];
			ws.on("message", (data) => heard.push(data.toString()));
			await new Promise<void>((resolve, reject) => (ws.once("open", () => resolve()), ws.once("error", reject)));
			ws.send(HELLO);
			ws.send("ping");
			await until(() => heard.includes("pong"));
			// The computer stops reading and writing, and its socket never closes.
			(ws as unknown as { _socket: { pause(): void } })._socket.pause();
			app.relay.changed = (owner) => void told.push(owner);
			await vi.advanceTimersByTimeAsync(110_000);
			expect(told).toEqual([u.account.ownerId]);
		} finally {
			app.relay.changed = before;
			ws.terminate();
			attached.close();
			gate.closeAllConnections();
			await new Promise<void>((r) => gate.close(() => r()));
		}
	});
});
