import { readdir, readFile } from "node:fs/promises";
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
		for (const name of ["LiveRelayDO", "MaintenanceDO", "RunnerDO", "SandboxdContainerDO"]) expect(bundle).toContain(name);
		expect(bundle).not.toContain("PimCodemodeSandboxDO");
	});

	it("bundles no QuickJS WASM: codemode runs on the sandboxd sidecar, not in the Worker", async () => {
		const files = await readdir(dir);
		expect(files.some((file) => file.endsWith("-quickjs.wasm"))).toBe(false);
	});
});
