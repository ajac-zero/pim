/**
 * The Live service's network edge: an HTTP server with the WebSocket endpoint (`/live`) and the bounded
 * snapshot reads (`/snapshot/...`), both authenticated by `LiveIdentity`. It holds no state that a restart or
 * another replica could not rebuild.
 *
 * The snapshot reads and the connection attach are Web-standard (`liveFetchSnapshot`, `attachLiveConnection`):
 * the same handlers run on Node's `ws` server here and on a Durable Object's `WebSocketPair` in workerd,
 * with no `node:http` or `ws` type in the way.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { Pool } from "pg";
import { WebSocket, WebSocketServer } from "ws";
import { CLOSE_UNAUTHORIZED, type Principal } from "../contracts.ts";
import { sidebarPage, transcriptPage } from "../projections/snapshots.ts";
import type { LiveConnection, LiveHub, Transport } from "./hub.ts";
import { liveMethodOf, liveUrlOf, type LiveRequest } from "./identity.ts";

export type LiveServer = { server: Server; port: number; close(): Promise<void> };

/**
 * What a Live connection writes to and hears on, in the few terms every WebSocket transport shares: Node's
 * `ws` socket, a Durable Object's `WebSocketPair` end, or a fake in tests. `onMessage`/`onClose`/`onError`
 * are how a transport with registration hooks hands frames over; `addEventListener` (the WebSocketPair
 * shape) is used when those are absent. A socket with neither is driven through the handle `attachLiveConnection` returns.
 */
export interface LiveSocketLike {
	send(data: string): void;
	close(code?: number, reason?: string): void;
	/** Bytes accepted by `send` but not yet written to the network; 0 when the transport does not say. */
	readonly bufferedAmount?: number;
	readonly readyState?: number;
	onMessage?(callback: (data: string | Uint8Array) => void): void;
	onClose?(callback: () => void): void;
	onError?(callback: () => void): void;
	addEventListener?(type: string, callback: (event: { data?: unknown }) => void): void;
}

/** An attached Live connection: the hub's connection, and the two things a transport does with it by hand. */
export type AttachedLiveConnection = {
	connection: LiveConnection;
	/** One text frame from the client, as the connection reads it. */
	receive(data: string): Promise<void>;
	/** Ends the connection: what a transport's own close does when it is not wired to the socket. */
	close(code?: number, reason?: string): void;
};

const decoder = new TextDecoder();
const asText = (data: string | Uint8Array | ArrayBuffer): string | null =>
	typeof data === "string" ? data : data instanceof Uint8Array ? decoder.decode(data) : data instanceof ArrayBuffer ? decoder.decode(new Uint8Array(data)) : null;

/**
 * Starts serving an authenticated principal on a Web-standard socket: the hub connection is made over a
 * `Transport` adapted from the socket, and — unless `wire` is false, for a caller already holding the
 * socket's events (Node's upgrade, which buffers a client's first frames until the principal is known) —
 * the socket's messages, close and error are wired to it. Both a Node `ws` socket and a Durable Object's
 * `WebSocketPair` end attach with this one call.
 */
export function attachLiveConnection(hub: LiveHub, principal: Principal, socket: LiveSocketLike, options: { wire?: boolean } = {}): AttachedLiveConnection {
	const transport: Transport = {
		send: (data) => socket.send(data),
		buffered: () => socket.bufferedAmount ?? 0,
		close: (code, reason) => socket.close(code, reason),
	};
	const connection = hub.connect(principal, transport);
	const attached: AttachedLiveConnection = {
		connection,
		receive: (data) => connection.receive(data),
		close: (code = 1000, reason = "closed") => connection.close(code, reason),
	};
	if (options.wire === false) return attached;
	if (socket.onMessage) {
		socket.onMessage((data) => {
			const text = asText(data);
			if (text !== null) void connection.receive(text);
		});
		socket.onClose?.(() => connection.close(1000, "closed"));
		socket.onError?.(() => connection.close(1011, "error"));
	} else if (socket.addEventListener) {
		socket.addEventListener("message", (event) => {
			const text = event.data === undefined ? null : asText(event.data as string | Uint8Array | ArrayBuffer);
			if (text !== null) void connection.receive(text);
		});
		socket.addEventListener("close", () => connection.close(1000, "closed"));
		socket.addEventListener("error", () => connection.close(1011, "error"));
	}
	return attached;
}

/** A Node `ws` socket as the Web-standard socket above: frames already arriving wait for the caller, who said `wire: false`. */
function socketOf(socket: WebSocket): LiveSocketLike {
	return {
		send: (data) => socket.send(data),
		close: (code, reason) => socket.close(code, reason),
		get bufferedAmount() {
			return socket.bufferedAmount;
		},
		get readyState() {
			return socket.readyState;
		},
	};
}

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function json(response: ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/** The snapshot reads, answered in the transport's own terms: a status and a body, which Node writes out and `liveFetchSnapshot` wraps in a `Response`. */
async function snapshotPage(hub: LiveHub, pool: Pool, request: LiveRequest): Promise<{ status: number; body: unknown }> {
	const url = liveUrlOf(request);
	// authenticate() already verifies the credential is active, unrevoked, and unexpired; calling stillValid() immediately after adds a redundant DB checkout and RTT on every HTTP snapshot.
	const principal = await hub.identity.authenticate(request);
	if (!principal) return { status: 401, body: { error: "Sign in" } };
	const ownerId = principal.ownerId;
	const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined;
	const parts = url.pathname.split("/").filter(Boolean);
	const method = liveMethodOf(request);
	if (method === "GET" && parts[0] === "snapshot" && parts[1] === "sidebar") {
		return { status: 200, body: await sidebarPage(pool, ownerId, { after: url.searchParams.get("after"), done: url.searchParams.get("done") === "1", query: url.searchParams.get("q"), ...(limit === undefined ? {} : { limit }) }) };
	}
	if (method === "GET" && parts[0] === "snapshot" && (parts[1] === "chat" || parts[1] === "coding") && parts[2]) {
		return { status: 200, body: await transcriptPage(pool, ownerId, decodeURIComponent(parts[2]), { kind: parts[1], before: url.searchParams.get("before"), ...(limit === undefined ? {} : { limit }) }) };
	}
	return { status: 404, body: { error: "Not found" } };
}

/**
 * The bounded snapshot reads (`/snapshot/sidebar`, `/snapshot/chat/<id>`, `/snapshot/coding/<id>`) as a
 * Web-standard handler: a `Request` in, a `Response` out, on Node and in workerd alike.
 */
export async function liveFetchSnapshot(hub: LiveHub, pool: Pool, request: Request): Promise<Response> {
	try {
		const { status, body } = await snapshotPage(hub, pool, request);
		return jsonResponse(status, body);
	} catch {
		return jsonResponse(500, { error: "Unavailable" });
	}
}

/**
 * The WebSocket endpoint and the snapshot reads of a Live service, for a host that owns the HTTP server: `upgrade` handles an upgrade request
 * for one of `paths` (anything else is not its to answer, and it says so), `snapshot` answers `/snapshot/...`. `startLiveServer` hosts them alone;
 * the `live` role hosts them with its health endpoints, and `all-in-one` beside the Gate.
 */
export function liveEndpoint(hub: LiveHub, pool: Pool, options: { paths?: readonly string[] } = {}) {
	const paths = options.paths ?? ["/live"];
	const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

	async function snapshot(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const { status, body } = await snapshotPage(hub, pool, request);
		json(response, status, body);
	}

	/** True when the request was for a Live path. */
	function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
		if (!paths.includes(new URL(request.url ?? "/", "http://live").pathname)) return false;
		// The upgrade completes first, so an unauthenticated client gets the close code the app acts on.
		const principal = hub.identity.authenticate(request).catch(() => null);
		sockets.handleUpgrade(request, socket, head, (ws) => {
			// Frames that arrive while the principal is being looked up wait for it, in order.
			let connection: LiveConnection | null = null;
			const early: string[] = [];
			ws.on("message", (data, isBinary) => {
				if (isBinary) return;
				if (connection) void connection.receive(data.toString());
				else early.push(data.toString());
			});
			ws.on("close", () => connection?.close(1000, "closed"));
			ws.on("error", () => connection?.close(1011, "error"));
			void principal.then(async (who) => {
				if (!who) return ws.close(CLOSE_UNAUTHORIZED, "unauthorized");
				if (ws.readyState !== WebSocket.OPEN) return;
				connection = attachLiveConnection(hub, who, socketOf(ws), { wire: false }).connection;
				for (const frame of early.splice(0)) await connection.receive(frame);
			});
		});
		return true;
	}

	return {
		snapshot: (request: IncomingMessage, response: ServerResponse) => snapshot(request, response).catch(() => json(response, 500, { error: "Unavailable" })),
		upgrade,
		close() {
			for (const client of sockets.clients) if (client.readyState === WebSocket.OPEN) client.terminate();
			sockets.close();
		},
	};
}

export async function startLiveServer(hub: LiveHub, pool: Pool, options: { port?: number; host?: string } = {}): Promise<LiveServer> {
	const live = liveEndpoint(hub, pool);
	const server = createServer((request, response) => void live.snapshot(request, response));
	server.on("upgrade", (request, socket, head) => {
		if (!live.upgrade(request, socket, head)) socket.destroy();
	});
	await new Promise<void>((resolve) => server.listen(options.port ?? 0, options.host ?? "127.0.0.1", resolve));
	return {
		server,
		port: (server.address() as AddressInfo).port,
		async close() {
			live.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
