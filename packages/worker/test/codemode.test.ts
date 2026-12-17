import { afterEach, describe, expect, it } from "vitest";
import { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import { SandboxdCodemodeSandbox } from "@pim/server/codemode/sandboxd-client";
import { createWorkerCodemodeSandbox } from "../src/codemode.ts";
import type { WorkerEnv } from "../src/env.ts";

describe("worker codemode sandbox", () => {
	const saved = process.env.PIM_SANDBOXD_URL;
	afterEach(() => {
		if (saved === undefined) delete process.env.PIM_SANDBOXD_URL;
		else process.env.PIM_SANDBOXD_URL = saved;
	});

	it("runs on the sandboxd sidecar the env names, the one codemode sandbox everywhere", async () => {
		delete process.env.PIM_SANDBOXD_URL;
		for (const env of [
			{ PIM_SANDBOXD_URL: "ws://sandboxd.test:8080" },
			{ PIM_SANDBOXD_URL: "ws://sandboxd.test:8080", PIM_SANDBOXD_SECRET: "s3cret" },
		] as WorkerEnv[]) {
			const sandbox = createWorkerCodemodeSandbox({ env });
			expect(sandbox).toBeInstanceOf(SandboxdCodemodeSandbox);
			expect(sandbox).toBeInstanceOf(CodemodeSandboxBase);
			await sandbox.close();
		}
		const bounded = createWorkerCodemodeSandbox({ env: { PIM_SANDBOXD_URL: "ws://sandboxd.test:8080" }, memoryLimitBytes: 64 * 1024 * 1024 });
		expect(bounded).toBeInstanceOf(SandboxdCodemodeSandbox);
		await bounded.close();
	});

	it("fails with a clear configuration error when no sidecar is configured", () => {
		delete process.env.PIM_SANDBOXD_URL;
		expect(() => createWorkerCodemodeSandbox({ env: {} })).toThrow(/sandboxd url.*PIM_SANDBOXD_URL/);
		expect(() => createWorkerCodemodeSandbox()).toThrow(/PIM_SANDBOXD_URL/);
	});

	it("exports no Durable Object sandbox: there is no in-Worker codemode path", async () => {
		const mod = await import("../src/codemode.ts");
		expect(Object.keys(mod)).toEqual(["createWorkerCodemodeSandbox"]);
	});
});
