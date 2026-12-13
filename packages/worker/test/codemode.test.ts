import { describe, expect, it } from "vitest";
import { loadQuickJSWasm } from "@earendil-works/pi-codemode";
import { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import { createPimCodemodeSandbox } from "@pim/server/codemode/engine";

describe("codemode QuickJS WASM injection", () => {
	it("runs a script on an injected compiled WASM module, with no runtime compile of bytes", async () => {
		const sandbox = createPimCodemodeSandbox({ wasm: await loadQuickJSWasm() });
		expect(sandbox).toBeInstanceOf(CodemodeSandboxBase);
		try {
			const result = await sandbox.execute(`text("sum=" + (20 + 22));`);
			expect(result.ok).toBe(true);
			expect(JSON.stringify(result)).toContain("sum=42");
		} finally {
			await sandbox.close();
		}
	});

	it("keeps the default worker-thread sandbox when no module is injected", async () => {
		const sandbox = createPimCodemodeSandbox();
		expect(sandbox).toBeInstanceOf(CodemodeSandboxBase);
		try {
			const result = await sandbox.execute(`text("default-path");`);
			expect(result.ok).toBe(true);
			expect(JSON.stringify(result)).toContain("default-path");
		} finally {
			await sandbox.close();
		}
	});
});
