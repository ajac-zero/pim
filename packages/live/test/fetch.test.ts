import { afterEach, describe, expect, it } from "vitest";
import { LiveHub } from "../src/server/hub.ts";
import { MemoryPulse } from "../src/server/pulse.ts";
import { attachLiveConnection, liveFetchSnapshot, type LiveSocketLike } from "../src/server/ws-server.ts";

const OWNER = "o_ada";
const CHAT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const principal = { kind: "user", ownerId: OWNER, role: "member", sessionId: "s1" } as never;

const identity = { authenticate: async () => principal, stillValid: async () => true };
const authorizer = { authorize: async () => ({ outcome: "allow" as const }) };
const log = {
	bounds: async () => ({ head: 0, min: null }),
	read: async () => [],
	heads: async () => new Map<string, number>(),
	resolve: async () => ({ missing: "gap" }),
} as never;

/** A pool whose every query comes back empty: enough for the snapshot pages' shapes. */
const emptyPool = {
	connect: async () => ({ query: async () => ({ rows: [] }), release: () => undefined }),
} as never;

class MockSocket implements LiveSocketLike {
	readonly sent: string[] = [];
	readonly closes: [number | undefined, string | undefined][] = [];
	bufferedAmount = 0;
	readonly readyState = 1;
	#message: ((data: string | Uint8Array) => void) | null = null;
	#close: (() => void) | null = null;

	send(data: string): void {
		this.sent.push(data);
	}
	close(code?: number, reason?: string): void {
		this.closes.push([code, reason]);
	}
	onMessage(callback: (data: string | Uint8Array) => void): void {
		this.#message = callback;
	}
	onClose(callback: () => void): void {
		this.#close = callback;
	}
	onError(): void {}
	emit(data: string | Uint8Array): void {
		this.#message?.(data);
	}
	emitClose(): void {
		this.#close?.();
	}
}

/** A Durable Object `WebSocketPair` end, in shape only: events arrive through `addEventListener`. */
class PairSocket implements LiveSocketLike {
	readonly sent: string[] = [];
	readonly closes: [number | undefined, string | undefined][] = [];
	readonly #handlers = new Map<string, ((event: { data?: unknown }) => void)[]>();

	send(data: string): void {
		this.sent.push(data);
	}
	close(code?: number, reason?: string): void {
		this.closes.push([code, reason]);
	}
	addEventListener(type: string, callback: (event: { data?: unknown }) => void): void {
		this.#handlers.set(type, [...(this.#handlers.get(type) ?? []), callback]);
	}
	emit(data: unknown): void {
		for (const handler of this.#handlers.get("message") ?? []) handler({ data });
	}
}

describe("liveFetchSnapshot (Web Request/Response)", () => {
	it("answers the sidebar snapshot for an authenticated request", async () => {
		const hub = { identity } as never;
		const res = await liveFetchSnapshot(hub, emptyPool, new Request("http://live/snapshot/sidebar"));
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("application/json");
		expect(await res.json()).toEqual({ sessions: [], coding: [], nextAfter: null, liveCursor: null });
	});

	it("answers 401 without a principal and 404 for an unknown snapshot path", async () => {
		const signedOut = { identity: { authenticate: async () => null, stillValid: async () => true } } as never;
		const unauthorized = await liveFetchSnapshot(signedOut, emptyPool, new Request("http://live/snapshot/sidebar"));
		expect(unauthorized.status).toBe(401);

		const hub = { identity } as never;
		const missing = await liveFetchSnapshot(hub, emptyPool, new Request("http://live/snapshot/nope"));
		expect(missing.status).toBe(404);
	});

	it("answers 500 when authentication itself fails", async () => {
		const broken = {
			identity: {
				authenticate: async () => {
					throw new Error("down");
				},
				stillValid: async () => true,
			},
		} as never;
		const res = await liveFetchSnapshot(broken, emptyPool, new Request("http://live/snapshot/sidebar"));
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: "Unavailable" });
	});

	it("does not call stillValid redundantly after authenticate succeeds on HTTP snapshots", async () => {
		let stillValidCalls = 0;
		const hub = {
			identity: {
				authenticate: async () => principal,
				stillValid: async () => {
					stillValidCalls++;
					return true;
				},
			},
		} as never;
		const res = await liveFetchSnapshot(hub, emptyPool, new Request("http://live/snapshot/nope"));
		expect(res.status).toBe(404);
		expect(stillValidCalls).toBe(0);
	});
});

describe("attachLiveConnection (mock transports, no ws, no node:http)", () => {
	let hub: LiveHub | undefined;
	afterEach(async () => {
		await hub?.close();
		hub = undefined;
	});

	const newHub = () => {
		hub = new LiveHub(log, new MemoryPulse(), identity, authorizer, { heartbeatMs: 60_000, revalidateMs: 60_000, pumpMs: 1 });
		return hub;
	};

	it("subscribes over a registration-style socket and delivers events to it", async () => {
		const socket = new MockSocket();
		const attached = attachLiveConnection(newHub(), principal, socket);
		expect(hub!.connections).toBe(1);

		socket.emit(JSON.stringify({ type: "subscribe", topic: `chat:${CHAT}` }));
		await attached.receive(JSON.stringify({ type: "subscribe", topic: `chat:${CHAT}` }));
		expect(attached.connection.topics).toContain(`chat:${CHAT}`);

		attached.connection.deliver({ topic: `chat:${CHAT}`, seq: 1, cursor: { partitionId: "p1", projectionVersion: 1, commitSeq: 1n }, kind: "message", replaceableKey: null, data: { text: "hi" } } as never);
		const frames = socket.sent.map((s) => JSON.parse(s));
		expect(frames).toContainEqual(expect.objectContaining({ type: "event", topic: `chat:${CHAT}` }));

		attached.close();
		expect(hub!.connections).toBe(0);
		expect(socket.closes.length).toBe(1);
	});

	it("wires a WebSocketPair-style socket through addEventListener", async () => {
		const socket = new PairSocket();
		const attached = attachLiveConnection(newHub(), principal, socket);
		socket.emit(JSON.stringify({ type: "subscribe", topic: "sidebar" }));
		// The wiring hands the frame to the connection without awaiting it: give the bridge a turn.
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(attached.connection.topics).toContain("sidebar");
		attached.close();
	});

	it("drives a plain mock Transport by hand, with no socket events to wire", async () => {
		const sent: string[] = [];
		const closes: [number, string][] = [];
		const transport = { send: (d: string) => void sent.push(d), buffered: () => 0, close: (c: number, r: string) => void closes.push([c, r]) };
		const attached = attachLiveConnection(newHub(), principal, transport as never);
		await attached.receive(JSON.stringify({ type: "subscribe", topic: "sidebar" }));
		expect(attached.connection.topics).toContain("sidebar");
		attached.connection.deliver({ topic: "sidebar", seq: 1, cursor: { partitionId: "p1", projectionVersion: 1, commitSeq: 1n }, kind: "sidebar", replaceableKey: null, data: {} } as never);
		expect(sent.map((s) => JSON.parse(s))).toContainEqual(expect.objectContaining({ type: "event", topic: "sidebar" }));
	});
});
