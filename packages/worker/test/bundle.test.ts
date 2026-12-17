import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildWorker } from "./support/build.ts";

let dir = "";
let output = "";

beforeAll(async () => {
	({ dir, output } = await buildWorker());
}, 300_000);

describe("wrangler deploy --dry-run", () => {
	it("bundles the Worker and its Durable Objects for workerd with no unresolved imports", async () => {
		expect(output).toContain("Total Upload");
		const files = await readdir(dir);
		expect(files).toContain("index.js");
		const bundle = await readFile(join(dir, "index.js"), "utf8");
		for (const name of ["LiveRelayDO", "MaintenanceDO", "RunnerDO", "PimCodemodeSandboxDO"]) expect(bundle).toContain(name);
	});

	it("carries QuickJS as a compiled WASM module, not bytes to compile at runtime", async () => {
		const files = await readdir(dir);
		const wasm = files.find((file) => file.endsWith("-quickjs.wasm"));
		expect(wasm).toBeTruthy();
		expect((await stat(join(dir, wasm!))).size).toBeGreaterThan(100_000);
		const bundle = await readFile(join(dir, "index.js"), "utf8");
		expect(bundle).toContain(wasm!);
	});
});
