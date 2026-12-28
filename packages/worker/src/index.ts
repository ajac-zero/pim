import "./workerd-globals.ts";
import { workerFetch } from "./fetch.ts";
import type { WorkerEnv } from "./env.ts";

export { ConversationFamilyDO } from "./do/family.ts";
export { LiveRelayDO } from "./do/live-relay.ts";
export { MaintenanceDO } from "./do/maintenance.ts";
export { RunnerDO } from "./do/runner.ts";
export { SandboxdContainerDO } from "./do/sandboxd-container.ts";
export { R2ObjectStore } from "./r2-objects.ts";
export { createWorkerCodemodeSandbox } from "./codemode.ts";
export { workerFetch } from "./fetch.ts";
export type { WorkerEnv } from "./env.ts";

/** The Worker entry: the Gate, the probes, and the socket upgrades, in `fetch.ts`. */
export default {
	fetch(request: Request, env: WorkerEnv, ctx: WorkerExecutionContext): Promise<Response> {
		return workerFetch(request, env, ctx);
	},
};
