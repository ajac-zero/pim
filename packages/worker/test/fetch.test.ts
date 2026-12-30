import { afterAll, describe, expect, it } from "vitest";
import { closeWorkerPools, type WorkerEnv } from "../src/env.ts";
import { workerFetch } from "../src/fetch.ts";
import { liveRelayBusOf, liveRelayPost, runnerNameFor, liveRelayNameFor, ownerIdOfShardName } from "../src/runtime.ts";
import { FakeExecutionContext, MemoryR2Bucket, RecordingNamespace, RecordingStub } from "./support/fakes.ts";

const DB = "postgres://pim:pim@127.0.0.1:1/pim-worker-test";

afterAll(async () => {
	await closeWorkerPools();
});

const envWith = (over: Partial<WorkerEnv> = {}): WorkerEnv => ({
	OBJECTS: new MemoryR2Bucket(),
	PIM_DATABASE_URL: DB,
	PIM_PUBLIC_URL: "http://localhost:8787",
	...over,
});

describe("workerFetch routing", () => {
	it("answers /healthz without any credential or database", async () => {
		const res = await workerFetch(new Request("http://localhost/healthz"), envWith());
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("ok");
	});

	it("answers /readyz 503 when the database cannot be reached", async () => {
		const res = await workerFetch(new Request("http://localhost/readyz"), envWith());
		expect(res.status).toBe(503);
	});

	it("requires the ingress secret of everything but the probes, when one is configured", async () => {
		const env = envWith({ PIM_INGRESS_SECRET: "s3cr3t" });
		expect((await workerFetch(new Request("http://localhost/healthz"), env)).status).toBe(200);
		const refused = await workerFetch(new Request("http://localhost/api/nope"), env);
		expect(refused.status).toBe(403);
		const allowed = await workerFetch(new Request("http://localhost/api/nope", { headers: { "x-pim-ingress-secret": "s3cr3t" } }), env);
		expect(allowed.status).toBe(404);
	});

	it("forwards authenticated WebSocket upgrades for Live and Outpost paths to the owner's LiveRelayDO shard", async () => {
		const stub = new RecordingStub(() => new Response(null, { status: 200, headers: { "x-relay": "yes" } }));
		const relay = new RecordingNamespace(stub);
		const env = envWith({ LIVE_RELAY: relay });
		const deps = { ownerOfUpgrade: async () => "o_owner1" };
		for (const path of ["/live", "/api/ws", "/api/computer/connect", "/api/outpost/connect"]) {
			const res = await workerFetch(new Request(`http://localhost${path}`, { headers: { upgrade: "websocket" } }), env, undefined, deps);
			expect(res.headers.get("x-relay")).toBe("yes");
		}
		expect(stub.calls.map((call) => new URL(call.url).pathname)).toEqual(["/live", "/api/ws", "/api/computer/connect", "/api/outpost/connect"]);
		expect(relay.names).toEqual(["live:o_owner1", "live:o_owner1", "live:o_owner1", "live:o_owner1"]);
	});

	it("fails unauthenticated WebSocket upgrades fast with 401 instead of hitting a LiveRelayDO", async () => {
		const stub = new RecordingStub();
		const relay = new RecordingNamespace(stub);
		const env = envWith({ LIVE_RELAY: relay });
		// No credentials at all: the default Live identity answer is undefined without touching the database.
		for (const path of ["/live", "/api/computer/connect"]) {
			const res = await workerFetch(new Request(`http://localhost${path}`, { headers: { upgrade: "websocket" } }), env);
			expect(res.status).toBe(401);
		}
		// An identity that refuses also fails fast, for every path.
		const refused = await workerFetch(new Request("http://localhost/live", { headers: { upgrade: "websocket" } }), env, undefined, { ownerOfUpgrade: async () => undefined });
		expect(refused.status).toBe(401);
		expect(stub.calls).toEqual([]);
		expect(relay.names).toEqual([]);
	});

	it("names shards per owner and reads the owner back out of a shard name", () => {
		expect(runnerNameFor("o_a")).toBe("runner:o_a");
		expect(runnerNameFor()).toBe("runner");
		expect(liveRelayNameFor("o_a")).toBe("live:o_a");
		expect(liveRelayNameFor()).toBe("live");
		expect(ownerIdOfShardName("runner:o_a", "runner")).toBe("o_a");
		expect(ownerIdOfShardName("live:o_a", "live")).toBe("o_a");
		expect(ownerIdOfShardName("runner", "runner")).toBeUndefined();
		expect(ownerIdOfShardName("live:", "live")).toBeUndefined();
		expect(ownerIdOfShardName(undefined, "live")).toBeUndefined();
	});

	it("routes liveRelayPost and the relay bus to the owner's LiveRelayDO shard by the owner each body carries", async () => {
		const stub = new RecordingStub(() => new Response(JSON.stringify({ reply: { ok: true, status: 200 } }), { headers: { "content-type": "application/json" } }));
		const relay = new RecordingNamespace(stub);
		const env = envWith({ LIVE_RELAY: relay });
		const post = liveRelayPost(env);
		await post("/internal/pulse", { topic: "sidebar", hint: { ownerId: "o_a", cursor: "p:1" } });
		await post("/internal/notice", { ownerId: "o_b", notice: { kind: "computer" } });
		const bus = liveRelayBusOf(env);
		await bus.request("o_a", { id: "r1" } as never, 1_000);
		bus.publish("o_b", { type: "stream" } as never);
		// The publish posts without awaiting; let it land.
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(relay.names).toEqual(["live:o_a", "live:o_b", "live:o_a", "live:o_b"]);
	});

	it("refuses a WebSocket upgrade when no relay object is bound", async () => {
		const res = await workerFetch(new Request("http://localhost/live", { headers: { upgrade: "websocket" } }), envWith());
		expect(res.status).toBe(501);
	});

	it("answers a CORS preflight and carries CORS through the Gate", async () => {
		const env = envWith();
		const preflight = await workerFetch(new Request("http://localhost/api/anything", { method: "OPTIONS", headers: { origin: "https://elsewhere.example" } }), env);
		expect(preflight.status).toBe(204);
		expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
		const res = await workerFetch(new Request("http://localhost/api/nope", { headers: { origin: "https://elsewhere.example" } }), env);
		expect(res.headers.get("access-control-allow-origin")).toBe("*");
	});

	it("dispatches unknown api paths through the Gate to a 404", async () => {
		const res = await workerFetch(new Request("http://localhost/api/nope"), envWith());
		expect(res.status).toBe(404);
		expect(await res.json()).toMatchObject({ error: "not_found" });
	});

	it("reads a body that no route did, so workerd does not reset the client's next request on the connection", async () => {
		const request = new Request("http://localhost/api/nope", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
		const res = await workerFetch(request, envWith());
		expect(res.status).toBeGreaterThanOrEqual(400);
		expect(request.bodyUsed).toBe(true);
	});

	it("answers snapshot reads, with and without /api, from the Gate's snapshot routes as Node does", async () => {
		// With no reachable database the route answers the Gate's 500; a path no route serves would be a 404.
		for (const path of ["/snapshot/sidebar", "/api/snapshot/sidebar?limit=5", "/api/snapshot/chat/abc"]) {
			const res = await workerFetch(new Request(`http://localhost${path}`, { headers: { cookie: "pim_session=x" } }), envWith());
			expect(res.status, path).toBe(500);
			expect(await res.json()).toMatchObject({ error: "internal" });
		}
	});

	it("wakes the owner's Runner shard and Maintenance after a successful mutating request, through waitUntil", async () => {
		const runner = new RecordingStub();
		const maintenance = new RecordingStub();
		const runnerNs = new RecordingNamespace(runner);
		const ctx = new FakeExecutionContext();
		const env = envWith({ RUNNER: runnerNs, MAINTENANCE: new RecordingNamespace(maintenance) });
		const res = await workerFetch(
			new Request("http://localhost/internal/say", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ownerId: "o1", said: { kind: "watch_file", connection: "c1" } }) }),
			env,
			ctx,
		);
		expect(res.status).toBe(200);
		expect(ctx.waited.length).toBe(1);
		await Promise.all(ctx.waited);
		expect(runner.calls.map((call) => new URL(call.url).pathname)).toEqual(["/wake"]);
		expect(runnerNs.names).toEqual(["runner:o1"]);
		// The wake names its owner, binding the shard on first wake.
		expect(JSON.parse(String((runner.calls[0]!.init?.body as string) ?? "{}"))).toEqual({ ownerId: "o1" });
		expect(maintenance.calls.map((call) => new URL(call.url).pathname)).toEqual(["/wake"]);
	});

	it("wakes the legacy unscoped Runner when a successful mutating route authenticated nobody, and the resolved owner's shard when it did", async () => {
		const runner = new RecordingStub();
		const runnerNs = new RecordingNamespace(runner);
		const ctx = new FakeExecutionContext();
		const env = envWith({ RUNNER: runnerNs });
		// A saying with no ownerId: nothing authenticated the request, so the legacy shard drains it (public routes enqueue work with no owner).
		const anon = await workerFetch(
			new Request("http://localhost/internal/say", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ said: { kind: "watch_file", connection: "c1" } }) }),
			env,
			ctx,
			{ ownerOfMutating: async () => undefined },
		);
		expect(anon.status).toBe(200);
		// A Gate mutating route whose authentication resolves an owner wakes only that owner's shard.
		const owned = await workerFetch(new Request("http://localhost/internal/say", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ said: { kind: "watch_file", connection: "c2" } }) }), env, ctx, { ownerOfMutating: async () => "o_gate" });
		expect(owned.status).toBe(200);
		await Promise.all(ctx.waited);
		expect(runnerNs.names).toEqual(["runner", "runner:o_gate"]);
	});

	it("answers /internal/runner-status from the named owner's shard when one is given, else the legacy Runner", async () => {
		const runner = new RecordingStub(() => new Response(JSON.stringify({ draining: false }), { headers: { "content-type": "application/json" } }));
		const runnerNs = new RecordingNamespace(runner);
		const env = envWith({ RUNNER: runnerNs, PIM_DEBUG_TOKEN: "debug-token-123456" });
		const sharded = await workerFetch(new Request("http://localhost/internal/runner-status?ownerId=o_shard", { headers: { "x-pim-debug": "debug-token-123456" } }), env);
		expect(sharded.status).toBe(200);
		const legacy = await workerFetch(new Request("http://localhost/internal/runner-status", { headers: { "x-pim-debug": "debug-token-123456" } }), env);
		expect(legacy.status).toBe(200);
		expect(runnerNs.names).toEqual(["runner:o_shard", "runner"]);
	});

	it("sends the Runner's status read the ingress secret the object asks for, and only after the caller showed both", async () => {
		const stub = new RecordingStub();
		const env = envWith({ RUNNER: new RecordingNamespace(stub), PIM_DEBUG_TOKEN: "debug-token-123456", PIM_INGRESS_SECRET: "from-the-proxy" });
		const read = (headers: Record<string, string>) => workerFetch(new Request("http://localhost/internal/runner-status?ownerId=o_a", { headers }), env);
		expect((await read({ "x-pim-debug": "debug-token-123456" })).status).toBe(403);
		expect((await read({ "x-pim-ingress-secret": "from-the-proxy" })).status).toBe(404);
		expect(stub.calls).toEqual([]);
		expect((await read({ "x-pim-ingress-secret": "from-the-proxy", "x-pim-debug": "debug-token-123456" })).status).toBe(200);
		expect(new Headers(stub.calls[0]!.init?.headers).get("x-pim-ingress-secret")).toBe("from-the-proxy");
	});

	it("does not wake anything after a failed mutating request", async () => {
		const runner = new RecordingStub();
		const ctx = new FakeExecutionContext();
		const env = envWith({ RUNNER: new RecordingNamespace(runner) });
		const res = await workerFetch(new Request("http://localhost/api/nope", { method: "POST", body: "{}" }), env, ctx);
		expect(res.status).toBe(404);
		expect(ctx.waited).toEqual([]);
		expect(runner.calls).toEqual([]);
	});
});

it("serves the web app color themes through workerCompatRoutes", async () => {
	const listRes = await workerFetch(new Request("https://pim.example/api/themes"), envWith());
	expect(listRes.status).toBe(200);
	const list = (await listRes.json()) as { default: string; themes: { id: string }[] };
	expect(list.themes.length).toBeGreaterThan(0);

	const cssRes = await workerFetch(new Request("https://pim.example/api/themes.css"), envWith());
	expect(cssRes.status).toBe(200);
	expect(cssRes.headers.get("content-type")).toContain("text/css");
	expect((await cssRes.text()).length).toBeGreaterThan(100);
});
