// The machine coding workspaces run on, as a deployment's environment names it: pim-coding-box when `PIM_CODING_BOX_URL` is set (with `PIM_CODING_BOX_TOKEN`, the bearer token agentd was started with), else the OpenShell gateway
// (`./openshell.ts`), else none. pim-coding-box wins when both are set.
import { IDLE_SLOT_GRACE_MS } from "@pim/forge/scheduler";
import { CodingBoxWorkspaceProvider } from "@pim/coding/workspace/coding-box";
import type { WorkspaceProvider } from "@pim/coding/workspace/types";
import { openShellProvider } from "./openshell.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** How long a held workspace with nothing to do keeps its slot with pim-coding-box: a thread's follow-up turns find its worktree warm. */
const CODING_BOX_IDLE_GRACE_MS = 15 * 60_000;

/** The deployment's workspace provider, or null when it names no pim-coding-box and no gateway. Throws when one is named but is missing what it needs. */
export function codingWorkspaceProvider(env: Env): WorkspaceProvider | null {
	if (env.PIM_CODING_BOX_URL) {
		if (!env.PIM_CODING_BOX_TOKEN) throw new Error("PIM_CODING_BOX_TOKEN is not set: pim-coding-box is reached with the bearer token it was started with");
		return new CodingBoxWorkspaceProvider({ url: env.PIM_CODING_BOX_URL, token: env.PIM_CODING_BOX_TOKEN });
	}
	return openShellProvider(env);
}

/** How long a held workspace with nothing to do keeps its slot: `PIM_CODING_IDLE_GRACE_MS` in milliseconds, else 15 minutes on pim-coding-box and 2 minutes elsewhere. */
export function codingIdleGraceMs(env: Env, provider: Pick<WorkspaceProvider, "id"> | null): number {
	const given = env.PIM_CODING_IDLE_GRACE_MS?.trim();
	if (given) {
		const ms = Number(given);
		if (!Number.isFinite(ms) || ms < 0) throw new Error(`PIM_CODING_IDLE_GRACE_MS must be a number of milliseconds, not ${given}`);
		return ms;
	}
	return provider?.id === "coding-box" ? CODING_BOX_IDLE_GRACE_MS : IDLE_SLOT_GRACE_MS;
}
