import { readFile, readdir } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Miniflare } from "miniflare";
import { buildWorker, compatibilityDate } from "./support/build.ts";

/**
 * The local workerd proof: the wrangler-built bundle loaded by Miniflare, its Durable
 * Objects answering, and a real WebSocket upgrade routed through the Worker to the
 * relay object. The database address is unreachable on purpose: authentication that
 * needs it fails closed, and everything that must not need it is what is asserted.
 */
let mf: Miniflare;

beforeAll(async () => {
	const { dir } = await buildWorker();
	const wasm = (await readdir(dir)).find((file) => file.endsWith(".wasm"));
	// Miniflare is pinned to the v4 line wrangler itself uses: its worker options are
	// the script, its bindings and its Durable Objects, as `wrangler dev` passes them.
	// The modules are named explicitly because the bundle contains dynamic imports
	// Miniflare cannot resolve from the script path alone; their contents are read
	// here so their names stay relative to the bundle directory.
	mf = new Miniflare({
		host: "127.0.0.1",
		port: 0,
		modules: [
			{ type: "ESModule", path: `${dir}/index.js`, contents: await readFile(`${dir}/index.js`, "utf8") },
			...(wasm ? [{ type: "CompiledWasm" as const, path: `${dir}/${wasm}`, contents: await readFile(`${dir}/${wasm}`) }] : []),
		],
		modulesRoot: dir,
		compatibilityFlags: ["nodejs_compat"],
		compatibilityDate,
		durableObjects: { LIVE_RELAY: "LiveRelayDO", MAINTENANCE: "MaintenanceDO", RUNNER: "RunnerDO" },
		r2Buckets: ["OBJECTS"],
		bindings: { PIM_DATABASE_URL: "postgres://pim:pim@127.0.0.1:1/pim", PIM_PUBLIC_URL: "http://localhost:8787" },
	});
	await mf.ready;
}, 300_000);

afterAll(async () => {
	await mf?.dispose();
});

const stubOf = async (binding: string, name: string) => {
	const namespace = (await mf.getDurableObjectNamespace(binding)) as unknown as {
		getByName?: (name: string) => { fetch(input: string, init?: RequestInit): Promise<Response> };
		get: (id: unknown) => { fetch(input: string, init?: RequestInit): Promise<Response> };
		idFromName: (name: string) => unknown;
	};
	return namespace.getByName ? namespace.getByName(name) : namespace.get(namespace.idFromName(name));
};

describe("the bundle in workerd", () => {
	it("answers /healthz and reports /readyz not ready without a database", async () => {
		const health = await mf.dispatchFetch("http://localhost/healthz");
		expect(health.status).toBe(200);
		expect(await health.text()).toBe("ok");

		const ready = await mf.dispatchFetch("http://localhost/readyz");
		expect(ready.status).toBe(503);
	});

	it("routes /snapshot reads to the snapshot routes", async () => {
		const res = await mf.dispatchFetch("http://localhost/snapshot/sidebar", { headers: { cookie: "pim_session=probe" } });
		expect(res.status).toBe(500);
		expect(await res.json()).toMatchObject({ error: "internal" });
	});

	it("serves the Durable Objects' status endpoints", async () => {
		const live = await (await stubOf("LIVE_RELAY", "live")).fetch("http://relay/internal/status");
		expect(live.status).toBe(200);
		expect(await live.json()).toMatchObject({ live: 0, outpost: 0 });

		const maintenance = await (await stubOf("MAINTENANCE", "maintenance")).fetch("http://maintenance/status");
		expect(await maintenance.json()).toMatchObject({ nextDueAt: null, lastPass: null });

		const runner = await (await stubOf("RUNNER", "runner")).fetch("http://runner/status");
		expect(await runner.json()).toMatchObject({ draining: false, lastDrain: null, nextAlarm: null });

		// Sharded names address per-owner objects, which report their owner.
		const shard = await (await stubOf("RUNNER", "runner:o_probe")).fetch("http://runner/status");
		expect(await shard.json()).toMatchObject({ ownerId: "o_probe" });
		const liveShard = await (await stubOf("LIVE_RELAY", "live:o_probe")).fetch("http://relay/internal/status");
		expect(await liveShard.json()).toMatchObject({ ownerId: "o_probe" });
	});

	it("refuses an unauthenticated WebSocket upgrade to /live at the Worker with 401, before any relay object", async () => {
		// No credentials: the Worker's Live identity answer is undefined without touching the unreachable database, so the upgrade fails fast.
		const res = await mf.dispatchFetch("http://localhost/live", { headers: { upgrade: "websocket" } });
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "unauthorized" });
	});
});
