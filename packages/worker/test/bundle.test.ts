import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildWorker, compatibilityDate } from "./support/build.ts";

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
		for (const name of ["LiveRelayDO", "MaintenanceDO", "RunnerDO", "SandboxdContainerDO", "ConversationFamilyDO", "UserIndexDO"]) expect(bundle).toContain(name);
		expect(bundle).not.toContain("PimCodemodeSandboxDO");
	});

	it("binds the families, their search index and queue, at a compatibility date pi-durable loads on, as the deploy example does", async () => {
		// `FinalizationRegistry`, which pi-durable's schema package uses as it loads, is workerd's from this date.
		expect(compatibilityDate >= "2025-05-05").toBe(true);
		for (const path of ["../wrangler.jsonc", "../../../deploy/cloudflare/wrangler.example.jsonc"]) {
			const config = await readFile(join(import.meta.dirname, path), "utf8");
			expect(/"compatibility_date": "([^"]+)"/.exec(config)![1]! >= "2025-05-05").toBe(true);
			expect(config).toContain('{ "name": "FAMILY", "class_name": "ConversationFamilyDO" }');
			expect(config).toContain('{ "name": "USER_INDEX", "class_name": "UserIndexDO" }');
			expect(config).toMatch(/"new_sqlite_classes": \["ConversationFamilyDO"\]/);
			expect(config).toMatch(/"new_sqlite_classes": \["UserIndexDO"\]/);
			expect(config).toContain('"producers": [{ "binding": "SEARCH_QUEUE", "queue": "pim-search" }]');
			expect(config).toContain('"consumers": [{ "queue": "pim-search"');
		}
	});

	it("bundles no QuickJS WASM: codemode runs on the sandboxd sidecar, not in the Worker", async () => {
		const files = await readdir(dir);
		expect(files.some((file) => file.endsWith("-quickjs.wasm"))).toBe(false);
	});
});
