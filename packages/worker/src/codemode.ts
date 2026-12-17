import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import { createSandboxdCodemodeSandbox } from "@pim/server/codemode/sandboxd-client";
import type { WorkerEnv } from "./env.ts";

/**
 * Pim's codemode sandbox as it runs in workerd: every script runs on the sandboxd sidecar
 * (`services/sandboxd`, the Rust psychoscript sandbox) this Worker points at with
 * `PIM_SANDBOXD_URL` (and `PIM_SANDBOXD_SECRET`), while tools keep running here. There is no
 * in-Worker fallback: workerd cannot compile WebAssembly from bytes at runtime, and sandboxd
 * is the one codemode sandbox everywhere. Building the handle never fails for a missing
 * sidecar (the Runner builds one at startup, for turns that may never run a script); only
 * executing a script surfaces that configuration error.
 */
export function createWorkerCodemodeSandbox(
	options: { memoryLimitBytes?: number; env?: WorkerEnv } = {},
): CodemodeSandboxBase {
	const env = options.env ?? {};
	return createSandboxdCodemodeSandbox({
		url: env.PIM_SANDBOXD_URL ?? "",
		...(env.PIM_SANDBOXD_SECRET ? { secret: env.PIM_SANDBOXD_SECRET } : {}),
		...(options.memoryLimitBytes !== undefined ? { memoryLimitBytes: options.memoryLimitBytes } : {}),
	});
}
