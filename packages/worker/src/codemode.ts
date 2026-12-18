import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import { createSandboxdCodemodeSandbox, sandboxdDoHttpFetch, sandboxdDoSocketFactory, sandboxdShardName } from "@pim/server/codemode/sandboxd-client";
import type { WorkerEnv } from "./env.ts";

/**
 * Pim's codemode sandbox as it runs in workerd: every script runs on the sandboxd sidecar
 * (`services/sandboxd`, the Rust psychoscript sandbox), while tools keep running here. There
 * is no in-Worker fallback: workerd cannot compile WebAssembly from bytes at runtime, and
 * sandboxd is the one codemode sandbox everywhere.
 *
 * Two transports reach it, by precedence: `PIM_SANDBOXD_URL` (with `PIM_SANDBOXD_SECRET`)
 * dials an external sidecar over the global WebSocket, as on Node; otherwise the `SANDBOXD`
 * binding routes through the caller's owner's `SandboxdContainerDO` shard
 * (`sandboxd:<ownerId>`, the unscoped `sandboxd` without one) — the self-contained Cloudflare
 * path, no external container host required. Building the handle never fails for a missing
 * sidecar (the Runner builds one at startup, for turns that may never run a script); only
 * executing a script surfaces that configuration error.
 */
export function createWorkerCodemodeSandbox(
	options: { memoryLimitBytes?: number; env?: WorkerEnv; ownerId?: string } = {},
): CodemodeSandboxBase {
	const env = options.env ?? {};
	const memory = options.memoryLimitBytes !== undefined ? { memoryLimitBytes: options.memoryLimitBytes } : {};
	const secret = env.PIM_SANDBOXD_SECRET ? { secret: env.PIM_SANDBOXD_SECRET } : {};
	if (env.PIM_SANDBOXD_URL) {
		return createSandboxdCodemodeSandbox({ url: env.PIM_SANDBOXD_URL, ...secret, ...memory });
	}
	if (env.SANDBOXD) {
		const shardName = sandboxdShardName(options.ownerId);
		return createSandboxdCodemodeSandbox({
			url: "http://sandboxd",
			...secret,
			socketFactory: sandboxdDoSocketFactory(env.SANDBOXD, shardName),
			httpFetch: sandboxdDoHttpFetch(env.SANDBOXD, shardName),
			...memory,
		});
	}
	return createSandboxdCodemodeSandbox({ url: "", ...secret, ...memory });
}
