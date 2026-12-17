import { describe, expect, it } from "vitest";
import { loadQuickJSWasm } from "@earendil-works/pi-codemode";
import { CodemodeSandboxDurableObject, InlineCodemodeSandbox, RemoteCodemodeSandbox } from "@earendil-works/pi-codemode/cloudflare";
import { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import { createPimCodemodeSandbox } from "@pim/server/codemode/engine";
import { createWorkerCodemodeSandbox, PimCodemodeSandboxDO } from "../src/codemode.ts";
import type { WorkerEnv } from "../src/env.ts";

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

	it("selects the inline sandbox when CODEMODE_SANDBOX is unbound, as a same-Worker deployment falls back", async () => {
		for (const env of [undefined, {}] as (WorkerEnv | undefined)[]) {
			const sandbox = createWorkerCodemodeSandbox(env === undefined ? {} : { env });
			expect(sandbox).toBeInstanceOf(InlineCodemodeSandbox);
			expect(sandbox).toBeInstanceOf(CodemodeSandboxBase);
			await sandbox.close();
		}
	});

	it("selects the remote sandbox keyed per owner when CODEMODE_SANDBOX is bound, resolving a stub per execution", async () => {
		const names: string[] = [];
		const executions: unknown[] = [];
		const env: WorkerEnv = {
			CODEMODE_SANDBOX: {
				getByName(name: string) {
					names.push(name);
					// The stub RemoteCodemodeSandbox calls over RPC: record the request and settle without a terminal message, which fails the execution (caught below) at once.
					return {
						execute: async (request: unknown) => {
							executions.push(request);
						},
					} as never;
				},
				get: () => never(),
			},
		};
		function never(): never {
			throw new Error("get is not used");
		}

		const sandbox = createWorkerCodemodeSandbox({ env, ownerId: "o_owner1" });
		expect(sandbox).toBeInstanceOf(RemoteCodemodeSandbox);
		// The remote is resolved per execution (the factory runs then, not at construction).
		expect(names).toEqual([]);
		await sandbox.execute(`text("remote");`).catch(() => undefined);
		expect(names).toEqual(["codemode:o_owner1"]);
		expect(executions).toHaveLength(1);
		await sandbox.close();

		// Without an owner, each execution gets its own instance name.
		const unkeyed = createWorkerCodemodeSandbox({ env });
		await unkeyed.execute(`text("remote");`).catch(() => undefined);
		expect(names[1]).toMatch(/^codemode:[0-9a-f-]{36}$/);
		await unkeyed.close();
	});

	it("exports PimCodemodeSandboxDO as a CodemodeSandboxDurableObject for the separate codemode Worker", () => {
		expect(PimCodemodeSandboxDO.prototype).toBeInstanceOf(CodemodeSandboxDurableObject);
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
