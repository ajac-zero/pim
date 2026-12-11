// The real ComputeProvider: a `@pim/coding` WorkspaceProvider (OpenShell's, whose sandboxes run commands through its gateway) behind Forge's tag-based contract.
// The tag is the workspace's session id, and creating is idempotent per session, so `find` by tag is how an ambiguous create is settled.
import { WorkspaceCapacityError, type Workspace, type WorkspaceProvider, type WorkspaceRef, type WorkspaceSpec } from "@pim/coding/workspace/types";
import { AmbiguousCreateError, isAmbiguousCreateError, type ComputeHandle, type ComputeProvider, type ComputeSpec, type ExecOptions, type ExecResult, type QuiesceHandle } from "./compute";
import { ForgeError } from "./errors";

const DEFAULT_LIMITS = { cpu: 2, memMiB: 4096, diskMiB: 10_240, pids: 1024, wallClockMin: null };

export type WorkspaceAgentOptions = {
	/** The image sandboxes start from. */
	image?: string;
	/** Hosts every sandbox may reach besides the git broker (the vendor CLIs' own, package registries), each `host`, `*.suffix` or `host:port`. */
	egressAllow?: string[];
};

export class WorkspaceAgentComputeProvider implements ComputeProvider {
	readonly id: string;
	readonly quiesce?: (handle: ComputeHandle) => Promise<QuiesceHandle>;
	readonly unfreeze?: (handle: ComputeHandle, quiesce: QuiesceHandle) => Promise<void>;
	readonly destroySafe?: (handle: ComputeHandle, quiesce: QuiesceHandle) => Promise<void>;

	constructor(
		private readonly provider: WorkspaceProvider,
		private readonly options: WorkspaceAgentOptions = {},
	) {
		this.id = provider.id;
		if (provider.quiesce && provider.unfreeze && provider.destroySafe) {
			this.quiesce = (handle) => provider.quiesce!(this.ref(handle));
			this.unfreeze = (handle, q) => provider.unfreeze!(this.ref(handle), q);
			this.destroySafe = (handle, q) => provider.destroySafe!(this.ref(handle), q);
		}
	}

	private ref = (h: ComputeHandle): WorkspaceRef => ({ id: h.id, providerId: h.provider, sessionId: h.tag });

	async find(tag: string): Promise<ComputeHandle | null> {
		const found = (await this.provider.list({ sessionId: tag })).find((w) => w.state !== "gone");
		return found ? { id: found.ref.id, provider: this.id, tag } : null;
	}

	async create(tag: string, spec: ComputeSpec): Promise<ComputeHandle> {
		const ws: WorkspaceSpec = {
			sessionId: tag,
			image: spec.image ?? this.options.image ?? "pim-workspace:local",
			repo: spec.repo ?? { url: "", ref: "HEAD", branch: "" },
			limits: spec.wallClockMin === undefined ? (spec.limits ?? DEFAULT_LIMITS) : { ...(spec.limits ?? DEFAULT_LIMITS), wallClockMin: spec.wallClockMin },
			egress: { allow: [...(this.options.egressAllow ?? []), ...(spec.egressAllow ?? [])] },
			gitAuth: { mode: spec.repo ? "broker" : "none" },
		};
		try {
			const ref = await this.provider.create(ws);
			return { id: ref.id, provider: this.id, tag };
		} catch (error) {
			if (error instanceof WorkspaceCapacityError) throw new ForgeError("conflict", "The sandbox host is at capacity");
			// A gateway that went quiet after receiving the request may have made the sandbox, and an outpost that is only unreachable may have made it too: the caller reconciles by tag.
			if (isAmbiguousCreateError(error)) throw new AmbiguousCreateError(error instanceof Error ? error.message : String(error));
			throw error;
		}
	}

	async workspace(handle: ComputeHandle, options?: { quiesceToken?: string }): Promise<Workspace> {
		const ws = await this.provider.get(this.ref(handle), options);
		if (!ws) throw new ForgeError("workspace_not_running", `Sandbox ${handle.id} no longer exists`);
		return ws;
	}

	async exec(handle: ComputeHandle, command: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
		const ws = await this.workspace(handle, options.quiesceToken ? { quiesceToken: options.quiesceToken } : undefined);
		let stdout = "";
		let stderr = "";
		for await (const e of ws.exec([...command], { cwd: options.cwd, env: options.env, timeoutMs: options.timeoutMs ?? 120_000, stdin: options.stdin, signal: options.signal })) {
			if (e.type === "stdout") stdout += e.data;
			else if (e.type === "stderr") stderr += e.data;
			else if (e.type === "exit") return { code: e.code, stdout, stderr, ...(e.timedOut ? { timedOut: true } : {}) };
		}
		return { code: null, stdout, stderr };
	}

	async destroy(handle: ComputeHandle): Promise<void> {
		await this.provider.destroy(this.ref(handle));
	}
}
