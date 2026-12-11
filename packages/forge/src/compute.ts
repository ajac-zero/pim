// Compute isolation: a provider of per-thread sandboxes, and the reconciliation that keeps an ambiguous creation from ever launching a second paid sandbox.
import { WorkspaceBusyError, type Workspace } from "@pim/coding/workspace/types";
import { type ForgeStore, type ThreadRow } from "./store";
import { ForgeError } from "./errors";

export type ComputeHandle = { readonly id: string; readonly provider: string; readonly tag: string };

/** What a new sandbox is made from: the thread's repository, and what it may reach. A provider fills in what is absent. */
export type ComputeSpec = { image?: string; repo?: { url: string; ref: string; branch: string }; egressAllow?: string[]; limits?: { cpu: number; memMiB: number; diskMiB: number; pids: number; wallClockMin: number | null };
	/** How long the sandbox may run from its creation, in minutes, which the host enforces: the person's session limit, or the minutes the month has left. It replaces the limits' own. */
	wallClockMin?: number | null };
export type ExecResult = { code: number | null; stdout: string; stderr: string; timedOut?: boolean };
export type ExecOptions = { cwd?: string; env?: Record<string, string>; timeoutMs?: number; stdin?: string; /** Authorizes inspection/backup commands while the workspace is frozen by `quiesce`. */ quiesceToken?: string; /** Aborting this kills the command and its whole process tree, promptly; the exec then settles with what it printed. */ signal?: AbortSignal };

/** Provider-side freeze handle tying safe teardown strictly to one idle workspace instance. */
export type QuiesceHandle = { readonly token: string; readonly instanceId?: string };

/** Thrown by a provider whose create call may or may not have taken effect (a timeout after the request left). */
export class AmbiguousCreateError extends Error {
	constructor(message = "The compute provider didn't answer; the sandbox may exist") {
		super(message);
		this.name = "AmbiguousCreateError";
	}
}

/** What Forge needs of a sandbox host (sandbox-manager, a runner fleet, a local process sandbox). `tag` is the idempotency key: `find` by it is how an ambiguous create is settled. */
export interface ComputeProvider {
	readonly id: string;
	find(tag: string): Promise<ComputeHandle | null>;
	create(tag: string, spec: ComputeSpec): Promise<ComputeHandle>;
	/** The sandbox as a `@pim/coding` Workspace (streaming exec, files), for the vendor CLI runner and the pi coding tools. */
	workspace?(handle: ComputeHandle, options?: { quiesceToken?: string }): Promise<import("@pim/coding/workspace/types").Workspace>;
	exec(handle: ComputeHandle, command: readonly string[], options?: ExecOptions): Promise<ExecResult>;
	/** Atomically freezes writers on an idle workspace and rejects if any command, write, or background process is active. */
	quiesce?(handle: ComputeHandle): Promise<QuiesceHandle>;
	/** Releases a freeze obtained from `quiesce` when teardown is aborted or backup fails. */
	unfreeze?(handle: ComputeHandle, quiesce: QuiesceHandle): Promise<void>;
	/** Deletes a workspace ONLY when frozen under `quiesce` with zero active writers and matching instance identity. */
	destroySafe?(handle: ComputeHandle, quiesce: QuiesceHandle): Promise<void>;
	destroy(handle: ComputeHandle): Promise<void>;
}

/** Whether a provider failure may mean the create took effect anyway, or the destination is only unreachable: either way Forge reconciles by tag instead of creating again or failing the thread where it stands. */
export const isAmbiguousCreateError = (error: unknown): boolean =>
	error instanceof AmbiguousCreateError || (error instanceof Error && /fetch failed|timed out|timeout|ETIMEDOUT|ECONNRESET|socket hang up|502|503|504|offline|not connected|No process holds|computer is gone|does not offer/i.test(error.message));

/**
 * Several compute providers behind one handle-keyed surface: every operation goes to the provider the
 * handle names, and an unknown provider refuses instead of falling back to another backend. Creation
 * is not routed here (a tag alone does not say where a thread belongs); the Provisioner resolves the
 * thread's own provider instead.
 */
export class RoutingComputeProvider implements ComputeProvider {
	readonly id: string;
	readonly #providers = new Map<string, ComputeProvider>();
	readonly #factory?: (providerId: string) => ComputeProvider | null;

	constructor(providers: readonly ComputeProvider[] = [], factory?: (providerId: string) => ComputeProvider | null) {
		for (const provider of providers) this.#providers.set(provider.id, provider);
		this.#factory = factory;
		this.id = providers[0]?.id ?? "routing";
	}

	/** The provider for `providerId`, made by the factory on first use; null when this deployment has none for it. */
	resolve(providerId: string): ComputeProvider | null {
		const known = this.#providers.get(providerId);
		if (known) return known;
		const made = this.#factory?.(providerId) ?? null;
		if (made) this.#providers.set(providerId, made);
		return made;
	}

	private providerFor(handle: ComputeHandle): ComputeProvider {
		const provider = this.resolve(handle.provider);
		if (!provider) throw new ForgeError("workspace_not_running", `No compute provider ${handle.provider} is configured here; its workspace is not run elsewhere`);
		return provider;
	}

	async find(tag: string): Promise<ComputeHandle | null> {
		for (const provider of this.#providers.values()) {
			const found = await provider.find(tag);
			if (found) return found;
		}
		return null;
	}

	async create(tag: string, spec: ComputeSpec): Promise<ComputeHandle> {
		throw new ForgeError("invalid", "A routed thread is created by its own provider, never by routing a tag to whichever provider answers");
	}

	async exec(handle: ComputeHandle, command: readonly string[], options?: ExecOptions): Promise<ExecResult> {
		return this.providerFor(handle).exec(handle, command, options);
	}

	// Optional operations delegate to the handle's own provider and fail closed there when it
	// cannot do them. Presence checks on a routed compute are therefore meaningless: callers that
	// branch on support resolve the exact provider with `resolveComputeForHandle` instead, which
	// keeps an unrelated backend's limits from disabling an outpost destination (and vice versa).
	async workspace(handle: ComputeHandle, options?: { quiesceToken?: string }): Promise<Workspace> {
		const provider = this.providerFor(handle);
		if (!provider.workspace) throw new ForgeError("workspace_not_running", `Provider ${handle.provider} offers no workspace`);
		return provider.workspace(handle, options);
	}

	async quiesce(handle: ComputeHandle): Promise<QuiesceHandle> {
		const provider = this.providerFor(handle);
		if (!provider.quiesce) throw new WorkspaceBusyError("quiesce_unverifiable", `Provider ${handle.provider} cannot prove this workspace is idle`);
		return provider.quiesce(handle);
	}

	async unfreeze(handle: ComputeHandle, quiesce: QuiesceHandle): Promise<void> {
		const provider = this.resolve(handle.provider);
		if (!provider?.unfreeze) throw new WorkspaceBusyError("quiesce_unverifiable", `Provider ${handle.provider} cannot release a freeze`);
		await provider.unfreeze(handle, quiesce);
	}

	async destroySafe(handle: ComputeHandle, quiesce: QuiesceHandle): Promise<void> {
		const provider = this.resolve(handle.provider);
		if (!provider?.destroySafe) throw new WorkspaceBusyError("quiesce_unverifiable", `Provider ${handle.provider} cannot prove this workspace is safe to delete`);
		await provider.destroySafe(handle, quiesce);
	}

	async destroy(handle: ComputeHandle): Promise<void> {
		await this.providerFor(handle).destroy(handle);
	}
}

/** The exact provider that owns `handle`: a routing compute's own destination for it, else the compute itself. Null where a routed handle's provider is not configured here. */
export const resolveComputeForHandle = (compute: ComputeProvider | null | undefined, handle: ComputeHandle): ComputeProvider | null => {
	if (!compute) return null;
	const routing = compute as { resolve?: (providerId: string) => ComputeProvider | null };
	return typeof routing.resolve === "function" ? routing.resolve(handle.provider) : compute;
};

/** How long after an ambiguous create Forge waits before trusting that "not found" means "not created". */
export const SETTLE_MS = 30_000;

/** The sandbox's idempotency tag is the thread's id: the manager's session id (`[a-z0-9-]{1,63}`), as the legacy workspaces were named, so existing sandboxes are found by it. */
export const computeTag = (thread: { threadId: string }) => thread.threadId;

export class Provisioner {
	constructor(
		private readonly store: ForgeStore,
		/** The one provider every thread uses, or the resolver that reads a thread's persisted destination (its placement) and answers its own provider. */
		private readonly provider: ComputeProvider | ((thread: ThreadRow) => ComputeProvider),
		private readonly clock: () => number = Date.now,
		private readonly settleMs = SETTLE_MS,
		private readonly specFor: (thread: ThreadRow) => ComputeSpec = () => ({}),
	) {}

	private resolveProvider(thread: ThreadRow): ComputeProvider {
		return typeof this.provider === "function" ? this.provider(thread) : this.provider;
	}

	/**
	 * Provisions the thread's sandbox. The intent (tag, provider) is committed before the provider is called; an ambiguous failure is recorded as uncertain, and the
	 * next attempt looks up the tag first and creates only when nothing exists and the settle window has passed.
	 */
	async provision(threadId: string, epoch: number): Promise<ComputeHandle> {
		let resolved: ComputeProvider | null = null;
		const tag = await this.store.fenced(threadId, epoch, async (q, t) => {
			if (t.workspaceRef) return null;
			resolved = this.resolveProvider(t);
			const tag = computeTag(t);
			if (!t.provisioning || t.provisioning.tag !== tag || t.provisioning.provider !== resolved.id) await this.store.patch(q, threadId, { provisioning: { kind: "workspace", provider: resolved.id, tag, phase: "intent", at: this.clock() } });
			return tag;
		});
		if (tag === null) return (await this.store.get(threadId))!.workspaceRef as ComputeHandle;
		const provider = resolved!;
		let found: ComputeHandle | null;
		try {
			found = await provider.find(tag);
		} catch (error) {
			// An unreachable destination is not an absent sandbox: reconcile again on the next step, never create elsewhere.
			if (isAmbiguousCreateError(error)) throw new AmbiguousCreateError(error instanceof Error ? error.message : String(error));
			throw error;
		}
		if (found) return this.record(threadId, epoch, found);
		const prior = (await this.store.get(threadId))!.provisioning;
		if (prior?.phase === "uncertain" && this.clock() - prior.at < this.settleMs) throw new ForgeError("conflict", "A sandbox creation for this thread is still unsettled; not creating another");
		try {
			return await this.record(threadId, epoch, await provider.create(tag, this.specFor((await this.store.get(threadId))!)));
		} catch (error) {
			if (error instanceof AmbiguousCreateError) {
				await this.store.fenced(threadId, epoch, (q) => this.store.patch(q, threadId, { provisioning: { kind: "workspace", provider: provider.id, tag, phase: "uncertain", at: this.clock() } }));
			}
			throw error;
		}
	}

	private async record(threadId: string, epoch: number, handle: ComputeHandle): Promise<ComputeHandle> {
		await this.store.fenced(threadId, epoch, async (q, t) => {
			await this.store.patch(q, threadId, { workspace_ref: handle, provisioning: { ...(t.provisioning ?? {}), phase: "ready", at: this.clock() } });
		});
		return handle;
	}
}
