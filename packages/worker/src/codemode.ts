import { CodemodeSandboxDurableObject, createInlineCodemodeSandbox, RemoteCodemodeSandbox, type CodemodeRemote } from "@earendil-works/pi-codemode/cloudflare";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import type { WorkerEnv } from "./env.ts";

/**
 * The remote end of codemode on Cloudflare: one Durable Object instance per execution (or
 * per owner, when the caller names one) in a separately deployed Worker, running the
 * QuickJS VM off the Runner's thread. Deploy this class as its own Worker and bind it
 * from this Worker with `script_name` (see `wrangler.jsonc`); a class in the same Worker
 * can share an isolate, and therefore a thread, with the objects that call it.
 */
export class PimCodemodeSandboxDO extends CodemodeSandboxDurableObject<WorkerEnv> {}

/**
 * Pim's codemode sandbox as it runs in workerd. With `CODEMODE_SANDBOX` bound, scripts run
 * remotely on a `PimCodemodeSandboxDO` instance (keyed by `ownerId` when given, else a fresh
 * instance per execution) while tools keep running here; without it, the fallback is QuickJS
 * compiled ahead of time by Wrangler's `CompiledWasm` rule (Workers cannot compile
 * WebAssembly from bytes at runtime, and there are no worker threads to lend), executing
 * inline on the caller's thread under an interrupt budget. The Node engine accepts the same
 * compiled module through its `wasm` option (`createPimCodemodeSandbox` in `@pim/server`);
 * there is no worker pool to bound here, as an isolate runs scripts one at a time on its thread.
 */
export function createWorkerCodemodeSandbox(
	options: { memoryLimitBytes?: number; interruptBudget?: number; env?: WorkerEnv; ownerId?: string } = {},
): CodemodeSandboxBase {
	const sandbox = options.env?.CODEMODE_SANDBOX;
	if (sandbox) {
		return new RemoteCodemodeSandbox({
			remote: (): CodemodeRemote => {
				const name = options.ownerId ? `codemode:${options.ownerId}` : `codemode:${crypto.randomUUID()}`;
				return sandbox.getByName(name) as unknown as CodemodeRemote;
			},
			...(options.memoryLimitBytes !== undefined ? { memoryLimitBytes: options.memoryLimitBytes } : {}),
			...(options.interruptBudget !== undefined ? { interruptBudget: options.interruptBudget } : {}),
		});
	}
	return createInlineCodemodeSandbox({
		...(options.memoryLimitBytes !== undefined ? { memoryLimitBytes: options.memoryLimitBytes } : {}),
		...(options.interruptBudget !== undefined ? { interruptBudget: options.interruptBudget } : {}),
	});
}
