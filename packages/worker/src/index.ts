import "./workerd-globals.ts";
import { workerFetch } from "./fetch.ts";
import type { WorkerEnv } from "./env.ts";
import { familyOf } from "./family/changes.ts";
import { consumeSearchQueue, type SearchQueueDelivery } from "./sink/transport.ts";
import type { UserIndexNamespace } from "./do/user-index.ts";

export { ConversationFamilyDO } from "./do/family.ts";
export { LiveRelayDO } from "./do/live-relay.ts";
export { MaintenanceDO } from "./do/maintenance.ts";
export { RunnerDO } from "./do/runner.ts";
export { SandboxdContainerDO } from "./do/sandboxd-container.ts";
export { UserIndexDO } from "./do/user-index.ts";
export { R2ObjectStore } from "./r2-objects.ts";
export { createWorkerCodemodeSandbox } from "./codemode.ts";
export { workerFetch } from "./fetch.ts";
export type { WorkerEnv } from "./env.ts";

/** The Worker entry: the Gate, the probes, and the socket upgrades, in `fetch.ts`, and the search queue's consumer. */
export default {
	fetch(request: Request, env: WorkerEnv, ctx: WorkerExecutionContext): Promise<Response> {
		return workerFetch(request, env, ctx);
	},
	async queue(batch: { readonly messages: readonly SearchQueueDelivery[] }, env: WorkerEnv): Promise<void> {
		// Without them the messages are retried: the families keep every batch until it is applied.
		if (!env.USER_INDEX || !env.FAMILY) throw new Error("The search queue needs the USER_INDEX and FAMILY bindings");
		await consumeSearchQueue(batch, { index: env.USER_INDEX as unknown as UserIndexNamespace, family: (ownerId, familyId) => familyOf(env, { ownerId, partitionId: familyId }) });
	},
};
