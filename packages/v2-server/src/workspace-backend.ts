// Which sandbox host a deployment's coding workspaces run on, read from its environment: an OpenSandbox server (`PIM_CODING_OPENSANDBOX_URL`, docs/v2-operations.md "Coding workspaces on OpenSandbox") or the
// sandbox manager (`PIM_CODING_MANAGER_URL`). The OpenSandbox server wins where both are set, so a deployment moves over by adding its variables, and back by removing them.
import { ComposeWorkspaceProvider } from "@pim/coding/workspace/compose";
import { OpenSandboxWorkspaceProvider } from "@pim/coding/workspace/opensandbox";
import type { WorkspaceProvider } from "@pim/coding/workspace/types";

type Env = Readonly<Record<string, string | undefined>>;

/** Where workspaces reach the egress proxy unless `PIM_CODING_OPENSANDBOX_PROXY_URL` says: its address in deploy/compose/compose.yaml. */
export const DEFAULT_WORKSPACE_PROXY_URL = "http://172.29.250.1:3128";

export type WorkspaceBackend = {
	provider: WorkspaceProvider;
	/** One cheap read of the host: whether it answers, and how many workspaces run. */
	check(): Promise<{ running: number; maxConcurrent?: number }>;
};

/** The deployment's workspace backend, or null when it names none. A half-configured OpenSandbox backend throws, so a role says what is missing instead of running without sandboxes. */
export function workspaceBackend(env: Env, o: { fetch?: typeof fetch } = {}): WorkspaceBackend | null {
	if (env.PIM_CODING_OPENSANDBOX_URL) {
		const missing = ["PIM_CODING_OPENSANDBOX_KEY", "PIM_CODING_EGRESS_KEY"].filter((name) => !env[name]);
		if (missing.length) throw new Error(`PIM_CODING_OPENSANDBOX_URL is set, so ${missing.join(" and ")} must be too`);
		const images = (env.PIM_ALLOWED_SANDBOX_IMAGES ?? "").split(",").map((i) => i.trim()).filter(Boolean);
		const provider = new OpenSandboxWorkspaceProvider({
			serverUrl: env.PIM_CODING_OPENSANDBOX_URL,
			apiKey: env.PIM_CODING_OPENSANDBOX_KEY!,
			proxy: { url: env.PIM_CODING_OPENSANDBOX_PROXY_URL || DEFAULT_WORKSPACE_PROXY_URL, signingKey: env.PIM_CODING_EGRESS_KEY! },
			images: images.length ? images : [env.PIM_CODING_IMAGE || "pim-workspace:local"],
			...(env.PIM_CODING_MAX_WORKSPACES ? { maxConcurrent: Number(env.PIM_CODING_MAX_WORKSPACES) } : { maxConcurrent: 4 }),
			...(env.PIM_CODING_OPENSANDBOX_PIDS_LIMIT ? { pidsLimit: Number(env.PIM_CODING_OPENSANDBOX_PIDS_LIMIT) } : {}),
			...(env.PIM_CODING_OPENSANDBOX_DISK === "none" ? { disk: "none" as const } : {}),
			...(o.fetch ? { fetch: o.fetch } : {}),
		});
		return { provider, check: () => provider.health() };
	}
	if (env.PIM_CODING_MANAGER_URL && env.PIM_CODING_MANAGER_TOKEN) {
		const provider = new ComposeWorkspaceProvider({ managerUrl: env.PIM_CODING_MANAGER_URL, token: env.PIM_CODING_MANAGER_TOKEN, ...(o.fetch ? { fetch: o.fetch } : {}) });
		return { provider, check: async () => (({ running, maxConcurrent }) => ({ running, maxConcurrent }))(await provider.managerHealth()) };
	}
	return null;
}
