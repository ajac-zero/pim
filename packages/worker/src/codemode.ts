import { createInlineCodemodeSandbox } from "@earendil-works/pi-codemode/cloudflare";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";

/**
 * Pim's codemode sandbox as it runs in workerd: QuickJS compiled ahead of time by
 * Wrangler's `CompiledWasm` rule (Workers cannot compile WebAssembly from bytes at
 * runtime, and there are no worker threads to lend), executing inline on the caller's
 * thread under an interrupt budget. The Node engine accepts the same compiled module
 * through its `wasm` option (`createPimCodemodeSandbox` in `@pim/server`); there is no
 * worker pool to bound here, as an isolate runs scripts one at a time on its thread.
 */
export function createWorkerCodemodeSandbox(
	options: { memoryLimitBytes?: number; interruptBudget?: number } = {},
): CodemodeSandboxBase {
	return createInlineCodemodeSandbox({
		...(options.memoryLimitBytes !== undefined ? { memoryLimitBytes: options.memoryLimitBytes } : {}),
		...(options.interruptBudget !== undefined ? { interruptBudget: options.interruptBudget } : {}),
	});
}
