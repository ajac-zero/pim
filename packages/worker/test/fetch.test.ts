import { afterAll, describe, expect, it } from "vitest";
import { closeWorkerPools, type WorkerEnv } from "../src/env.ts";
import { workerFetch } from "../src/fetch.ts";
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

	it("forwards WebSocket upgrades for Live and Outpost paths to the LiveRelayDO", async () => {
		const stub = new RecordingStub(() => new Response(null, { status: 200, headers: { "x-relay": "yes" } }));
		const env = envWith({ LIVE_RELAY: new RecordingNamespace(stub) });
		for (const path of ["/live", "/api/ws", "/api/computer/connect", "/api/outpost/connect"]) {
			const res = await workerFetch(new Request(`http://localhost${path}`, { headers: { upgrade: "websocket" } }), env);
			expect(res.headers.get("x-relay")).toBe("yes");
		}
		expect(stub.calls.map((call) => new URL(call.url).pathname)).toEqual(["/live", "/api/ws", "/api/computer/connect", "/api/outpost/connect"]);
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

	it("routes /snapshot reads to the live snapshot handler, not the Gate", async () => {
		// With no reachable database the snapshot handler answers its own 500; the Gate would 404.
		const res = await workerFetch(new Request("http://localhost/snapshot/sidebar", { headers: { cookie: "pim_session=x" } }), envWith());
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: "Unavailable" });
	});

	it("routes /api/snapshot reads, as the web app calls them, to the live snapshot handler too", async () => {
		for (const path of ["/api/snapshot/sidebar?limit=5", "/api/snapshot/chat/abc"]) {
			const res = await workerFetch(new Request(`http://localhost${path}`, { headers: { cookie: "pim_session=x" } }), envWith());
			expect(res.status, path).toBe(500);
			expect(await res.json()).toEqual({ error: "Unavailable" });
		}
	});

	it("wakes the Runner and Maintenance objects after a successful mutating request, through waitUntil", async () => {
		const runner = new RecordingStub();
		const maintenance = new RecordingStub();
		const ctx = new FakeExecutionContext();
		const env = envWith({ RUNNER: new RecordingNamespace(runner), MAINTENANCE: new RecordingNamespace(maintenance) });
		const res = await workerFetch(
			new Request("http://localhost/internal/say", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ownerId: "o1", said: { kind: "watch_file", connection: "c1" } }) }),
			env,
			ctx,
		);
		expect(res.status).toBe(200);
		expect(ctx.waited.length).toBe(1);
		await Promise.all(ctx.waited);
		expect(runner.calls.map((call) => new URL(call.url).pathname)).toEqual(["/wake"]);
		expect(maintenance.calls.map((call) => new URL(call.url).pathname)).toEqual(["/wake"]);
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
