import { describe, expect, it, vi } from "vitest";
import { openString, sealString, KeyringCrypto } from "@pim/app/crypto";
import { LiveRelayDO } from "../src/do/live-relay.ts";
import type { WorkerEnv } from "../src/env.ts";
import { LocalPulse } from "../src/pulse.ts";
import { FakeDOContext, FakeWebSocket, RecordingNamespace, RecordingStub } from "./support/fakes.ts";

const cryptoKey = new KeyringCrypto("test", { test: new Uint8Array(32).fill(7) });
const principal = { kind: "user", ownerId: "owner-1", role: "member", sessionId: "s1" } as never;

interface Fakes {
	readonly liveFrames: string[];
	readonly liveCloses: [number, string][];
	readonly outpostFrames: (string | Uint8Array)[];
	readonly disconnected: unknown[];
	readonly connectedTokens: string[];
	readonly pulse: LocalPulse;
	/** Hints a hub connection heard on a topic it subscribed to, by connection number: which connection heard what matters across a simulated hibernation. */
	readonly liveHints: { conn: number; topic: string; hint: unknown }[];
	nextConn: number;
}

/** A relay object over fakes: no database, the hub and relay recording what the sockets do. */
class TestLiveRelayDO extends LiveRelayDO {
	constructor(
		ctx: FakeDOContext,
		env: WorkerEnv,
		readonly fakes: Fakes,
	) {
		super(ctx as never, env);
	}

	/** The owner this shard serves, from its name. */
	shardOwner(): string | undefined {
		return this.ownerId();
	}

	/** Publishes one frame on this object's relay bus, as a held Outpost socket's frame would. */
	publishRelay(ownerId: string, message: never): void {
		this.relayBus().publish(ownerId, message);
	}

	protected override createRuntime(): never {
		const { fakes } = this;
		const app = {
			crypto: cryptoKey,
			identity: {
				authenticate: async (token: string) => {
					if (token === "pimc_good") return principal;
					throw new Error("bad token");
				},
			},
			relay: {
				connect: async (token: string) => {
					fakes.connectedTokens.push(token);
					return {
						receive: (frame: string | Uint8Array) => void fakes.outpostFrames.push(frame),
					};
				},
				disconnected: (conn: unknown) => void fakes.disconnected.push(conn),
			},
		};
		const hub = {
			identity: {
				authenticate: async (request: Request) => (request.headers.get("x-test-user") ? principal : null),
				stillValid: async () => true,
			},
			connect: (_principal: unknown, transport: { send(data: string): void; close(code: number, reason: string): void }) => {
				const conn = ++fakes.nextConn;
				const subs: { topic: string; cursor?: string }[] = [];
				const connection = {
					onSubscriptionsChanged: undefined as (() => void) | undefined,
					receive: async (data: string) => {
						fakes.liveFrames.push(data);
						try {
							const frame = JSON.parse(data) as { type?: string; topic?: string; cursor?: string };
							if (frame.type === "subscribe" && frame.topic) {
								subs.push({ topic: frame.topic, ...(frame.cursor === undefined ? {} : { cursor: frame.cursor }) });
								fakes.pulse.subscribe("owner-1", frame.topic, (hint) => void fakes.liveHints.push({ conn, topic: frame.topic!, hint }));
								connection.onSubscriptionsChanged?.();
							} else if (frame.type === "unsubscribe" && frame.topic) {
								const at = subs.findIndex((s) => s.topic === frame.topic);
								if (at >= 0) subs.splice(at, 1);
								connection.onSubscriptionsChanged?.();
							}
						} catch {
							// Not a JSON frame: recorded above, nothing to track.
						}
					},
					subscriptions: () => [...subs],
					close: (code: number, reason: string) => {
						fakes.liveCloses.push([code, reason]);
						transport.close(code, reason);
					},
				};
				return connection;
			},
			queuedBytes: 0,
		};
		return { app, hub, pulse: fakes.pulse } as never;
	}
}

const fakesOf = (): Fakes => ({
	liveFrames: [],
	liveCloses: [],
	outpostFrames: [],
	disconnected: [],
	connectedTokens: [],
	pulse: new LocalPulse(),
	liveHints: [],
	nextConn: 0,
});

describe("LiveRelayDO", () => {
	it("restores a hibernated Live socket from its sealed record and delivers its frames", async () => {
		const ctx = new FakeDOContext();
		const fakes = fakesOf();
		const id = "sock-live-1";
		const sealed = await sealString(cryptoKey, JSON.stringify({ kind: "live", principal }), `live-relay:${id}`);
		await ctx.storage.put(`attach:${id}`, sealed);
		const socket = new FakeWebSocket();
		ctx.acceptWebSocket(socket, [`t-${id}`]);

		// A fresh object over the same context is the wake after hibernation.
		const relay = new TestLiveRelayDO(ctx, {}, fakes);
		await relay.webSocketMessage(socket, "hello-live");
		expect(fakes.liveFrames).toEqual(["hello-live"]);

		const status = await relay.fetch(new Request("http://relay/internal/status"));
		expect(await status.json()).toMatchObject({ live: 1, outpost: 0 });

		await relay.webSocketClose(socket);
		expect(fakes.liveCloses).toEqual([[1000, "closed"]]);
		expect(await ctx.storage.get(`attach:${id}`)).toBeUndefined();
	});

	it("restores a hibernated Outpost socket, reconnecting its token to the Relay", async () => {
		const ctx = new FakeDOContext();
		const fakes = fakesOf();
		const id = "sock-outpost-1";
		const sealed = await sealString(cryptoKey, JSON.stringify({ kind: "outpost", token: "pimc_good", acceptedAt: Date.now() }), `live-relay:${id}`);
		await ctx.storage.put(`attach:${id}`, sealed);
		const socket = new FakeWebSocket();
		ctx.acceptWebSocket(socket, [`t-${id}`]);

		const relay = new TestLiveRelayDO(ctx, {}, fakes);
		await relay.webSocketMessage(socket, new Uint8Array([1, 2]).buffer as ArrayBuffer);
		expect(fakes.connectedTokens).toEqual(["pimc_good"]);
		expect(fakes.outpostFrames).toEqual([new Uint8Array([1, 2])]);

		await relay.webSocketClose(socket);
		expect(fakes.disconnected.length).toBe(1);
	});

	it("restores only the computers that have pinged recently, and ends the sockets of the silent ones", async () => {
		const ctx = new FakeDOContext();
		const fakes = fakesOf();
		const hourAgo = Date.now() - 3_600_000;
		const hold = async (id: string) => {
			await ctx.storage.put(`attach:${id}`, await sealString(cryptoKey, JSON.stringify({ kind: "outpost", token: "pimc_good", acceptedAt: hourAgo }), `live-relay:${id}`));
			const socket = new FakeWebSocket();
			ctx.acceptWebSocket(socket, [`t-${id}`]);
			return socket;
		};
		const pinging = await hold("pinging");
		const dead = await hold("dead");
		ctx.answered.set(pinging, new Date(Date.now() - 20_000));
		ctx.answered.set(dead, new Date(Date.now() - 101_000));

		const relay = new TestLiveRelayDO(ctx, {}, fakes);
		await relay.fetch(new Request("http://relay/internal/status"));

		expect(ctx.autoResponse).toMatchObject({ request: "ping", response: "pong" });
		expect(fakes.connectedTokens).toEqual(["pimc_good"]);
		expect([dead.closes, pinging.closes]).toEqual([[[4408, "The computer went silent"]], []]);
		expect(await ctx.storage.get("attach:dead")).toBeUndefined();
		expect(await ctx.storage.get("attach:pinging")).toBeDefined();
	});

	it("ends a socket whose sealed record its key can no longer open", async () => {
		const ctx = new FakeDOContext();
		const fakes = fakesOf();
		const id = "sock-stale";
		await ctx.storage.put(`attach:${id}`, "not-a-sealed-value");
		const socket = new FakeWebSocket();
		ctx.acceptWebSocket(socket, [`t-${id}`]);

		const relay = new TestLiveRelayDO(ctx, {}, fakes);
		await relay.webSocketMessage(socket, "anything");
		expect(socket.closes).toEqual([[1011, "The connection could not be restored"]]);
		expect(await ctx.storage.get(`attach:${id}`)).toBeUndefined();
	});

	it("delivers internal pulse posts to the hub's pulse, behind the ingress secret when set", async () => {
		const ctx = new FakeDOContext();
		const fakes = fakesOf();
		const hints: unknown[] = [];
		fakes.pulse.subscribe("owner-1", "sidebar", (hint) => void hints.push(hint));
		const relay = new TestLiveRelayDO(ctx, { PIM_INGRESS_SECRET: "s3cr3t" }, fakes);

		const refused = await relay.fetch(
			new Request("http://relay/internal/pulse", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ topic: "sidebar", hint: { ownerId: "owner-1", cursor: "p:s:1" } }) }),
		);
		expect(refused.status).toBe(403);

		const accepted = await relay.fetch(
			new Request("http://relay/internal/pulse", {
				method: "POST",
				headers: { "content-type": "application/json", "x-pim-ingress-secret": "s3cr3t" },
				body: JSON.stringify({ topic: "sidebar", hint: { ownerId: "owner-1", cursor: "p:s:1" } }),
			}),
		);
		expect(accepted.status).toBe(200);
		expect(hints).toEqual([{ ownerId: "owner-1", cursor: "p:s:1" }]);
	});

	it("restores a hibernated socket's subscriptions before delivering an internal pulse", async () => {
		const ctx = new FakeDOContext();
		const fakes = fakesOf();
		const id = "sock-live-subs";
		const sealed = await sealString(
			cryptoKey,
			JSON.stringify({ kind: "live", principal, subscriptions: [{ topic: "sidebar", cursor: "p:1:4" }, { topic: "chat:c1" }] }),
			`live-relay:${id}`,
		);
		await ctx.storage.put(`attach:${id}`, sealed);
		const socket = new FakeWebSocket();
		ctx.acceptWebSocket(socket, [`t-${id}`]);
		const hints: unknown[] = [];
		fakes.pulse.subscribe("owner-1", "sidebar", (hint) => void hints.push(hint));

		// A fresh object over the same context, woken straight by a pulse post (no frame from the socket first).
		const relay = new TestLiveRelayDO(ctx, {}, fakes);
		const accepted = await relay.fetch(
			new Request("http://relay/internal/pulse", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ topic: "sidebar", hint: { ownerId: "owner-1", cursor: "p:1:5" } }) }),
		);
		expect(accepted.status).toBe(200);
		// The subscriptions were replayed onto the restored connection before the hint was published.
		expect(fakes.liveFrames).toEqual([
			JSON.stringify({ type: "subscribe", topic: "sidebar", cursor: "p:1:4" }),
			JSON.stringify({ type: "subscribe", topic: "chat:c1" }),
		]);
		expect(hints).toEqual([{ ownerId: "owner-1", cursor: "p:1:5" }]);
	});

	it("persists a fresh socket's subscriptions at connect, so they survive its first hibernation", async () => {
		const ctx = new FakeDOContext();
		const fakes = fakesOf();
		const pair = { 0: new FakeWebSocket(), 1: new FakeWebSocket() };
		vi.stubGlobal("WebSocketPair", class {
			0 = pair[0];
			1 = pair[1];
		});
		try {
			const relay = new TestLiveRelayDO(ctx, {}, fakes);
			// Node's Response refuses the 101 workerd accepts; the attach has happened by the time it is built.
			try {
				await relay.fetch(new Request("http://relay/live", { headers: { upgrade: "websocket", "x-test-user": "ada" } }));
			} catch (error) {
				if (!(error instanceof RangeError)) throw error;
			}
			const server = pair[1];

			// The browser subscribes on its fresh socket, as a client would right after connecting.
			await relay.webSocketMessage(server, JSON.stringify({ type: "subscribe", topic: "sidebar", cursor: "p:1:4" }));
			// The subscription has been re-sealed into storage by the time the socket could sleep.
			await vi.waitFor(async () => {
				const stored = await ctx.storage.list({ prefix: "attach:" });
				const [sealed] = [...stored.values()] as string[];
				const opened = sealed ? JSON.parse(await openString(cryptoKey, sealed, `live-relay:${[...stored.keys()][0]!.slice("attach:".length)}`)) : null;
				expect(opened?.subscriptions).toEqual([{ topic: "sidebar", cursor: "p:1:4" }]);
			});

			// Hibernation: a fresh object over the same storage and socket, woken by a pulse post.
			const woken = new TestLiveRelayDO(ctx, {}, fakes);
			const accepted = await woken.fetch(
				new Request("http://relay/internal/pulse", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ topic: "sidebar", hint: { ownerId: "owner-1", cursor: "p:1:5" } }) }),
			);
			expect(accepted.status).toBe(200);
			// The restored (second) connection heard the hint on its restored subscription; the first connection's hearing would not prove restore.
			expect(fakes.liveHints.filter((h) => h.conn === 2)).toEqual([{ conn: 2, topic: "sidebar", hint: { ownerId: "owner-1", cursor: "p:1:5" } }]);
			expect(fakes.liveFrames).toContain(JSON.stringify({ type: "subscribe", topic: "sidebar", cursor: "p:1:4" }));
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("refuses a v1 socket upgrade instead of accepting it as a Live connection", async () => {
		const ctx = new FakeDOContext();
		const fakes = fakesOf();
		const relay = new TestLiveRelayDO(ctx, {}, fakes);
		const refused = await relay.fetch(new Request("http://relay/api/ws?session=s1", { headers: { upgrade: "websocket" } }));
		expect(refused.status).toBe(400);
		expect(fakes.liveFrames).toEqual([]);
	});

	it("is bound to the owner in its shard name, reports it in /internal/status, and forwards published frames to that owner's Runner shard", async () => {
		const ctx = new FakeDOContext();
		ctx.id = { name: "live:owner-1" };
		const fakes = fakesOf();
		const runnerStub = new RecordingStub();
		const runnerNs = new RecordingNamespace(runnerStub);
		const relay = new TestLiveRelayDO(ctx, { RUNNER: runnerNs }, fakes);
		expect(relay.shardOwner()).toBe("owner-1");

		const status = await relay.fetch(new Request("http://relay/internal/status"));
		expect(await status.json()).toMatchObject({ live: 0, outpost: 0, ownerId: "owner-1" });

		// A frame published for owner-1 goes to runner:owner-1, never the legacy singleton; another owner's frame goes to its own shard.
		relay.publishRelay("owner-1", { type: "reply", id: "r1" } as never);
		relay.publishRelay("owner-2", { type: "reply", id: "r2" } as never);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(runnerNs.names).toEqual(["runner:owner-1", "runner:owner-2"]);
		expect(runnerStub.calls.map((call) => JSON.parse(String(call.init?.body ?? "{}")))).toEqual([
			{ ownerId: "owner-1", message: { type: "reply", id: "r1" } },
			{ ownerId: "owner-2", message: { type: "reply", id: "r2" } },
		]);
	});

	it("seals what it stores so a stored record opens only with the same key and context", async () => {
		const sealed = await sealString(cryptoKey, "secret", "live-relay:x");
		await expect(openString(cryptoKey, sealed, "live-relay:x")).resolves.toBe("secret");
		await expect(openString(cryptoKey, sealed, "live-relay:y")).rejects.toThrow();
	});
});
