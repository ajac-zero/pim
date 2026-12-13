import { describe, expect, it } from "vitest";
import { openString, sealString, KeyringCrypto } from "@pim/app/crypto";
import { LiveRelayDO } from "../src/do/live-relay.ts";
import type { WorkerEnv } from "../src/env.ts";
import { LocalPulse } from "../src/pulse.ts";
import { FakeDOContext, FakeWebSocket } from "./support/fakes.ts";

const cryptoKey = new KeyringCrypto("test", { test: new Uint8Array(32).fill(7) });
const principal = { kind: "user", ownerId: "owner-1", role: "member", sessionId: "s1" } as never;

interface Fakes {
	readonly liveFrames: string[];
	readonly liveCloses: [number, string][];
	readonly outpostFrames: (string | Uint8Array)[];
	readonly disconnected: unknown[];
	readonly connectedTokens: string[];
	readonly pulse: LocalPulse;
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
			connect: (_principal: unknown, transport: { send(data: string): void; close(code: number, reason: string): void }) => ({
				receive: async (data: string) => void fakes.liveFrames.push(data),
				close: (code: number, reason: string) => {
					fakes.liveCloses.push([code, reason]);
					transport.close(code, reason);
				},
			}),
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
		const sealed = await sealString(cryptoKey, JSON.stringify({ kind: "outpost", token: "pimc_good" }), `live-relay:${id}`);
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

	it("refuses a v1 socket upgrade instead of accepting it as a Live connection", async () => {
		const ctx = new FakeDOContext();
		const fakes = fakesOf();
		const relay = new TestLiveRelayDO(ctx, {}, fakes);
		const refused = await relay.fetch(new Request("http://relay/api/ws?session=s1", { headers: { upgrade: "websocket" } }));
		expect(refused.status).toBe(400);
		expect(fakes.liveFrames).toEqual([]);
	});

	it("seals what it stores so a stored record opens only with the same key and context", async () => {
		const sealed = await sealString(cryptoKey, "secret", "live-relay:x");
		await expect(openString(cryptoKey, sealed, "live-relay:x")).resolves.toBe("secret");
		await expect(openString(cryptoKey, sealed, "live-relay:y")).rejects.toThrow();
	});
});
