import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import type { Principal } from "@pim/contracts/identity";
import { WebSocket, WebSocketServer } from "ws";
import type { App } from "./app.ts";
import { type GateOptions, originOf } from "./gate.ts";
import { computerAppId } from "./hosted-run.ts";
import { fromAnotherSite, bearerOf } from "./http.ts";
import { httpStatus, NotFoundError } from "./errors.ts";
import type { ComputerConnection } from "./relay.ts";

/** The paths the Gate upgrades to WebSockets. */
export const COMPUTER_CONNECT = "/api/computer/connect";
export const COMPUTER_SCREEN = "/api/computer/screen";
export const BROWSER_LIVE = "/api/browser/live";
/** Retired compatibility endpoint: old clients receive a migration-needed refusal, never a live document. */
export const NOTES_LIVE = "/api/notes/live";

/** How a message from an app showing the desktop begins when it times its round trips, which the Relay answers itself. */
const SCREEN_PING = '{"type":"pim_ping"';
const SCREEN_CLIPBOARD = '{"type":"pim_clipboard"';

function refuse(socket: Duplex, status: number, message: string): void {
	socket.write(`HTTP/1.1 ${status} ${message.replace(/[\r\n]/g, " ").slice(0, 80)}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
	socket.destroy();
}

/**
 * The Gate's WebSockets, handled by the Relay rather than the request router: a computer connecting (`/api/computer/connect`, `pimc_` token),
 * the app showing its desktop (`/api/computer/screen`) and taking its browser over (`/api/browser/live`).
 * Screen and browser media go straight between the computer's socket and the viewer's, never through the Runner or the chat bus. A browser's
 * socket must come from this app's own origin, and its credential is the session cookie (or `?token=`, which only an upgrade may use).
 */
export function attachSockets(server: Server, app: App, options: GateOptions = {}): { close(): void } {
	const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
	const sweeper = setInterval(() => void app.relay.sweep().catch(() => undefined), 30_000);
	sweeper.unref();

	server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
		void (async () => {
			try {
				const origin = originOf(req, options);
				const url = new URL(req.url ?? "/", origin);
				const secure = origin.startsWith("https:");
				if (url.pathname === COMPUTER_CONNECT) {
					const token = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : undefined;
					if (!token?.startsWith("pimc_")) return refuse(socket, 401, "Unauthorized");
					// Authorized before the upgrade completes, so a refusal is an HTTP status the computer can read.
					await app.identity.authenticate(token);
					wss.handleUpgrade(req, socket, head, (ws) => void attachComputer(app, token, ws));
					return;
				}
				// An app's own WebSocket, relayed to its backend: by its token path, or at its own address.
				const hostedPath = /^\/hosted\/([^/]+)\/([^/]+)\/([^/]+)(\/.*)?$/.exec(url.pathname);
				const appsHost = options.appsOrigin ? new URL(options.appsOrigin).hostname : null;
				const host = (req.headers.host ?? "").split(":")[0] ?? "";
				if (hostedPath || (appsHost && host.endsWith(`.${appsHost}`))) {
					const target = await authorizeAppSocket(app, req, url, hostedPath, appsHost ? host.slice(0, -(appsHost.length + 1)) : null);
					const link = await app.relay.acquire(target.ownerId, "hosted app backend", target.computerId ? { computerId: target.computerId } : undefined);
					const pinned: AppTarget = { ...target, ...(link.computerId ? { computerId: link.computerId } : {}) };
					wss.handleUpgrade(req, socket, head, (ws) => void proxyAppSocket(app, pinned, ws));
					return;
				}
				if (url.pathname === NOTES_LIVE) return refuse(socket, 410, "migration_needed: Open the retained note read-only and migrate it to computer files");
				if (![COMPUTER_SCREEN, BROWSER_LIVE].includes(url.pathname)) return refuse(socket, 404, "Not found");
				if (fromAnotherSite(req)) return refuse(socket, 403, "Requests must come from this app");
				const { bearer } = bearerOf(req, url, secure);
				const p = await app.identity.authenticate(bearer);
				await app.identity.authz.enforce(p, "api:read");
				// The desktop takes input as if at the computer itself: only the person, signed in in their browser, uses it.
				if (url.pathname === COMPUTER_SCREEN) await app.identity.authz.enforce(p, "computer:screen");
				// Before upgrading: bind to explicit `?outpost=` when provided, or deterministic default; ambiguous multi-device Outposts are refused with 409.
				const capability = url.pathname === COMPUTER_SCREEN ? "desktop_screen" : "browser_live";
				const outpostParam = url.searchParams.get("outpost");
				const acquired = outpostParam
					? (await app.relay.resolveOutpost(p, outpostParam, capability)).computer
					: await app.relay.acquire(p.ownerId, capability);
				const pinnedTarget = { ...(acquired.computerId ? { computerId: acquired.computerId } : {}), ...(acquired.incarnation ? { incarnation: acquired.incarnation } : {}) };
				wss.handleUpgrade(req, socket, head, (ws) => {
					if (url.pathname === COMPUTER_SCREEN) void viewScreen(app, p, ws, url, pinnedTarget);
					else if (url.pathname === BROWSER_LIVE) void viewBrowser(app, p, ws, url, pinnedTarget);
				});
			} catch (error) {
				const known = httpStatus(error);
				refuse(socket, known?.status ?? 500, known ? (error as Error).message : "Something went wrong");
			}
		})();
	});
	return { close: () => (clearInterval(sweeper), [...wss.clients].forEach((c) => c.terminate()), wss.close()) };
}

type AppTarget = { ownerId: string; appId: string; path: string; headers: Record<string, string>; computerId: string | null };

/** Who may open an app's socket is who may open its page: a token path, or the cookie at its own address. Never `?token=`: published and app paths are strict. */
async function authorizeAppSocket(app: App, req: IncomingMessage, url: URL, byToken: RegExpExecArray | null, label: string | null): Promise<AppTarget> {
	const headers: Record<string, string> = {};
	for (const name of ["sec-websocket-protocol", "user-agent", "accept-language"]) if (typeof req.headers[name] === "string") headers[name] = req.headers[name] as string;
	if (byToken) {
		const [, owner, id, token, rest] = byToken as unknown as [string, string, string, string, string | undefined];
		const auth = await app.apps.authorizeHosted(decodeURIComponent(owner), decodeURIComponent(id), decodeURIComponent(token));
		return { ownerId: decodeURIComponent(owner), appId: decodeURIComponent(id), path: (rest ?? "/") + url.search, headers: { ...headers, "x-forwarded-prefix": `/hosted/${owner}/${id}/${token}` }, computerId: auth.computerId };
	}
	const found = await app.apps.byLabel(label ?? "");
	if (!found) throw new NotFoundError();
	const cookie = /(?:^|;\s*)pim_app=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
	if (!(await app.apps.mayOpen(found, await app.apps.cookieVisitor(label!, cookie)))) throw new NotFoundError();
	return { ownerId: found.ownerId, appId: found.id, path: url.pathname + url.search, headers, computerId: found.computerId };
}

async function proxyAppSocket(app: App, target: AppTarget, ws: WebSocket): Promise<void> {
	try {
		const backend = await (await app.relay.acquire(target.ownerId, "hosted app backend", target.computerId ? { computerId: target.computerId } : undefined)).openAppSocket(computerAppId(target.appId), target.path, target.headers, (data) => {
			if (data === null) return ws.close(1001, "The app closed the connection");
			if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary: typeof data !== "string" });
		});
		ws.on("message", (data, isBinary) => backend.send(isBinary ? new Uint8Array(Array.isArray(data) ? Buffer.concat(data) : (data as Buffer)) : data.toString()));
		ws.on("close", () => backend.close());
	} catch (error) {
		ws.close(1013, (error as Error).message.slice(0, 100));
	}
	ws.on("error", () => undefined);
}

/** `readyState` of a socket that sends and receives, in the WebSocket numbers every transport shares. */
export const OUTPOST_SOCKET_OPEN = 1;

/**
 * A computer socket in the few terms every WebSocket transport shares: Node's `ws` socket adapted, a
 * Durable Object's `WebSocketPair` end, or a fake in tests. Text frames arrive as strings, binary as bytes.
 */
export interface OutpostSocket {
	send(data: string | Uint8Array): void;
	close(code?: number, reason?: string): void;
	readonly readyState?: number;
	onMessage(callback: (data: string | Uint8Array) => void): void;
	onClose(callback: () => void): void;
	onError?(callback: () => void): void;
}

/**
 * Attaches an authenticated outpost connection to the Relay over any `OutpostSocket`: the same protocol
 * and session handling `attachSockets` runs for a Node `ws` upgrade, with no `ws` type in the way, so a
 * Web-standard transport (a Durable Object's socket) attaches exactly as Node's does.
 */
export async function attachOutpostConnection(app: App, token: string, socket: OutpostSocket): Promise<void> {
	// A computer says hello the moment it connects, before the Relay has finished registering it: nothing it sends may be lost.
	let conn: ComputerConnection | null = null;
	const early: (string | Uint8Array)[] = [];
	socket.onMessage((frame) => {
		if (conn) conn.receive(frame);
		else early.push(frame);
	});
	socket.onError?.(() => undefined);
	try {
		conn = await app.relay.connect(token, socket);
	} catch (error) {
		socket.close(4003, (error as Error).message.slice(0, 100));
		return;
	}
	const connected = conn;
	socket.onClose(() => app.relay.disconnected(connected));
	if (socket.readyState !== undefined && socket.readyState !== OUTPOST_SOCKET_OPEN) app.relay.disconnected(connected);
	for (const frame of early) connected.receive(frame);
}

/** A Node `ws` socket as the portable socket above, binary frames as bytes and text as strings, as the Relay has always read them. */
function outpostSocketOf(ws: WebSocket): OutpostSocket {
	return {
		send: (data) => ws.send(data),
		close: (code, reason) => ws.close(code, reason),
		get readyState() {
			return ws.readyState;
		},
		onMessage: (callback) =>
			ws.on("message", (data, isBinary) => {
				const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
				callback(isBinary ? new Uint8Array(bytes) : bytes.toString("utf8"));
			}),
		onClose: (callback) => ws.on("close", callback),
		onError: (callback) => ws.on("error", callback),
	};
}

async function attachComputer(app: App, token: string, ws: WebSocket): Promise<void> {
	await attachOutpostConnection(app, token, outpostSocketOf(ws));
}

/** The app showing the computer's desktop: a stream opens on a channel of its own, what it says goes to the viewer as it is, and what the viewer sends goes to the stream. */
async function viewScreen(app: App, p: Principal, ws: WebSocket, url: URL, target?: { computerId?: string; incarnation?: string }): Promise<void> {
	const conn = await app.relay.acquire(p.ownerId, "desktop_screen", target);
	const channel = (Math.floor(Math.random() * 0xfffffffe) + 1) >>> 0;
	const display = url.searchParams.get("display") || undefined;
	try {
		await conn.openScreen(channel, (data) => {
			if (data === null) return ws.close(1001, "The computer closed the stream");
			if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary: typeof data !== "string" });
		}, display);
	} catch (error) {
		ws.close(1011, (error as Error).message.slice(0, 100));
		return;
	}
	ws.on("message", async (data, isBinary) => {
		if (isBinary) return;
		const raw = data.toString();
		if (raw.startsWith(SCREEN_PING)) {
			const payload = (JSON.parse(raw) as { payload?: object }).payload ?? {};
			const ms = await conn.ping();
			if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "pim_pong", payload: { ...payload, computer_ms: ms } }));
		} else if (raw.startsWith(SCREEN_CLIPBOARD)) {
			let payload: { text: string; error?: string };
			try {
				payload = { text: await conn.call<string>("screen_clipboard", display ? { display } : {}) };
			} catch (error) {
				payload = { text: "", error: (error as Error).message };
			}
			if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "pim_clipboard_text", payload }));
		} else conn.screenInput(channel, raw);
	});
	ws.on("close", () => conn.closeScreen(channel));
	ws.on("error", () => undefined);
}

// Runs in the remote page, following focus into same-origin frames and shadow roots.
export const BROWSER_SELECTION_EXPRESSION = `(() => {
  let doc = document;
  let el = doc.activeElement;
  while (el) {
    if (el.shadowRoot?.activeElement) { el = el.shadowRoot.activeElement; continue; }
    try {
      if (el.contentDocument) { doc = el.contentDocument; el = doc.activeElement; continue; }
    } catch {}
    break;
  }
  if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA") &&
      typeof el.selectionStart === "number" && typeof el.selectionEnd === "number") {
    return el.value.slice(el.selectionStart, el.selectionEnd);
  }
  return doc.defaultView?.getSelection()?.toString() || "";
})()`;

/**
 * Taking the agent's browser over: the page as JPEG frames (`{type:"frame"}`), the page's address and title (`{type:"page"}`), and the viewer's mouse
 * and keyboard as DevTools input. The Relay speaks DevTools itself over the computer's `cdp` channel, so no Runner or Harness is in this path.
 */
async function viewBrowser(app: App, p: Principal, ws: WebSocket, url: URL, target?: { computerId?: string; incarnation?: string }): Promise<void> {
	const conn = await app.relay.acquire(p.ownerId, "browser_live", target);
	const thread = url.searchParams.get("session") || undefined;
	let nextId = 0;
	let sessionId: string | undefined;
	const waiting = new Map<number, (result: any) => void>();
	const send = (message: object) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(message));
	const open = (t: string | undefined) => conn.openBrowser((raw) => {
		if (raw === null) return ws.close(1001, "The browser closed");
		const m = JSON.parse(raw) as { id?: number; result?: unknown; method?: string; params?: any; sessionId?: string };
		if (m.id !== undefined) return waiting.get(m.id)?.(m.result), void waiting.delete(m.id);
		if (m.sessionId !== sessionId) return;
		if (m.method === "Page.screencastFrame") {
			send({ type: "frame", data: m.params.data, width: m.params.metadata?.deviceWidth ?? 0, height: m.params.metadata?.deviceHeight ?? 0 });
			void command("Page.screencastFrameAck", { sessionId: m.params.sessionId });
		} else if (m.method === "Page.frameNavigated" && !m.params.frame.parentId) send({ type: "page", url: m.params.frame.url, title: "" });
		else if (m.method === "Target.targetInfoChanged") send({ type: "page", url: m.params.targetInfo.url, title: m.params.targetInfo.title });
	}, t);
	// A computer without displayd has one browser, which the chats share: a chat with no display of its own takes that one over.
	const transport = await open(thread).catch((error: Error) => (/no display allocated|displayd is not reachable/.test(error.message) ? open(undefined) : Promise.reject(error))).catch((error: Error) => (send({ type: "error", message: error.message }), ws.close(1011, "No browser"), null));
	if (!transport) return;
	if (ws.readyState !== WebSocket.OPEN) { transport.close(); return; }
	ws.once("close", () => transport.close());
	const command = (method: string, params: object = {}, session = sessionId): Promise<any> =>
		new Promise((resolve) => {
			const id = ++nextId;
			waiting.set(id, resolve);
			transport.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
		});
	const { targetInfos } = await command("Target.getTargets", {}, undefined);
	const page = (targetInfos as { type: string; targetId: string }[]).find((t) => t.type === "page");
	if (!page) return void (send({ type: "error", message: "The browser has no page open." }), ws.close(1011, "No page"));
	sessionId = (await command("Target.attachToTarget", { targetId: page.targetId, flatten: true }, undefined)).sessionId;
	await command("Page.enable");
	await command("Page.startScreencast", { format: "jpeg", quality: 60, everyNthFrame: 1 });
	let userControlled = false;
	send({ type: "control", userControlled });
	ws.on("message", async (data) => {
		let input: any;
		try {
			input = JSON.parse(data.toString());
		} catch {
			return;
		}
		if (input.type === "control") {
			try {
				if (input.mode === "agent") userControlled = false;
				const state = await conn.call<{ userControlled: boolean }>("browser_control", { thread, channel: transport.channel, mode: input.mode });
				userControlled = state.userControlled;
				send({ type: "control", userControlled });
			} catch (error) {
				if (/ENOSYS|doesn.t know the call/.test((error as Error).message)) {
					userControlled = input.mode === "user";
					send({ type: "control", userControlled });
				} else send({ type: "error", message: (error as Error).message });
			}
			return;
		}
		if (!userControlled) return;
		if (input.type === "copy") {
			const result = await command("Runtime.evaluate", { expression: BROWSER_SELECTION_EXPRESSION, returnByValue: true });
			if (userControlled) send({ type: "clipboard", text: typeof result?.result?.value === "string" ? result.result.value : "" });
		} else if (input.type === "mouse") void command("Input.dispatchMouseEvent", { type: input.event, x: input.x, y: input.y, button: input.button ?? "none", buttons: input.event === "mouseReleased" ? 0 : input.button === "left" ? 1 : input.button === "right" ? 2 : input.button === "middle" ? 4 : 0, clickCount: input.clickCount ?? 0, deltaX: input.deltaX ?? 0, deltaY: input.deltaY ?? 0, modifiers: input.modifiers ?? 0 });
		else if (input.type === "key") void command("Input.dispatchKeyEvent", { type: input.event, key: input.key, code: input.code, ...(input.text ? { text: input.text } : {}), windowsVirtualKeyCode: input.keyCode ?? 0, modifiers: input.modifiers ?? 0, ...(input.event === "keyDown" && input.key?.toLowerCase() === "a" && (input.modifiers & 6) && !(input.modifiers & 1) ? { commands: ["selectAll"] } : {}) });
		else if (input.type === "text" && typeof input.text === "string") void command("Input.insertText", { text: input.text });
		else if (input.type === "navigate" && typeof input.url === "string") void command("Page.navigate", { url: input.url });
		else if (input.type === "reload") void command("Page.reload");
		else if (input.type === "back" || input.type === "forward") {
			void command("Page.getNavigationHistory").then((history) => {
				const entry = history?.entries?.[history.currentIndex + (input.type === "back" ? -1 : 1)];
				if (entry) void command("Page.navigateToHistoryEntry", { entryId: entry.id });
			});
		}
	});
	ws.on("error", () => undefined);
}
