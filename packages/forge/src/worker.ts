// The Forge worker: steps threads one at a time under their lease, for all three execution families.
// Family A and B (sandbox pi and vendor CLIs) run a turn per inbox item; family C (Amp) is a remote thread Forge adopts, polls and mirrors, and never restarts.
import { randomUUID } from "node:crypto";
import { OrbAuthError, OrbLostError, OrbUnreachableError, OrbUnsupportedError, OrbError, type OrbClient, type OrbMessage } from "@pim/coding/orb/types";
import { ampAttachments, replaceAmpAttachments } from "@pim/coding/orb/amp-attachments";
import { createHash } from "node:crypto";
import { type Row, type Queryable } from "./db";
import { CapabilityUnavailableError, ForgeError, LeaseLostError } from "./errors";
import { capabilitiesOf, LEGACY_AMP_WORKSPACE_MESSAGE, MAX_RESUMES, MAX_SESSION_RESTARTS, type Harness } from "./harnesses";
import { type AttachmentFetcher, type GitHost, type Objects, type OrbClients, type TurnPort, type TurnRequest, type TurnResult } from "./ports";
import { WorkspaceBusyError } from "@pim/coding/workspace/types";
import { computeTag, Provisioner, resolveComputeForHandle, type ComputeHandle, type ComputeProvider, type ComputeSpec, type QuiesceHandle } from "./compute";
import { EnvironmentStopped, prepareEnvironment } from "./environment";
import { WAITING_SLOT_GRACE_MS, type ForgeScheduler } from "./scheduler";
import { diagnosticFromError, formatDiagnostic } from "./checkout-diagnostics";
import { DUE, destinationOf, rootOperation, type DestroyIntent, type ForgeStore, type ThreadRow } from "./store";
import { type CheckpointDeps, AutosaveError, RestoreError, autosaveWorkspace, checkpointWorkspace, ensureBase, gitIn, inspectWorkspaceState } from "./checkpoint";
import { repoDirOf } from "./git-checkout";
import { retryPlan } from "./retry";
import { orbMessageText, pushedByAgent, refuseOrbBranch } from "./orb-branch";
import { repoName } from "./authz";
import { NO_ENVIRONMENT, SETUP_ENV, SETUP_TIMEOUT_MS, type CodingEnvironment } from "@pim/coding/environment-cache";
import { quotaDelta } from "@pim/shared/quota";
import { upsertHarnessQuota } from "./quotas";

export type WorkerDeps = {
	store: ForgeStore;
	scheduler: ForgeScheduler;
	/** Sandbox harnesses: one port each for pi, claude-code, codex, antigravity, muse, mistral-vibe. */
	turns: Partial<Record<Harness, TurnPort>>;
	compute: ComputeProvider | null;
	/** The provider a thread is provisioned on, from its persisted placement: a thread pinned to an outpost is made there or not at all. Defaults to `compute`. */
	computeForThread?: (thread: ThreadRow) => ComputeProvider;
	/** The provider that owns an existing handle, where `compute` routes by handle itself this only resolves lookups like `find`. */
	computeForHandle?: (handle: ComputeHandle) => ComputeProvider | null;
	/** What a thread's sandbox is made from: its repository (through the git broker) and egress. */
	computeSpec?: (thread: ThreadRow) => ComputeSpec;
	/** Makes the checkout in a new sandbox (see git-checkout.ts); idempotent, and run again for a retained workspace whose first preparation never completed. */
	prepareWorkspace?: (thread: ThreadRow, handle: ComputeHandle) => Promise<void>;
	/** The workspace image as the manager names it: part of an environment's key. */
	image?: string;
	orbs: OrbClients;
	/** The git host, which an Amp thread's pushed branch is looked for on. */
	git?: GitHost;
	objects: Objects;
	attachments?: AttachmentFetcher;
	/** Brings the git grant in a sandbox that already exists up to date (see `refreshGitCredentials`): before turns, periodically during long turns, and before autopush. */
	refreshCredentials?: (thread: ThreadRow, handle: ComputeHandle) => Promise<void>;
	/** How often a long-running turn renews its sandbox's short-lived git grant on the host side, in ms; 30 minutes (half the 1-hour default TTL) unless given. */
	credentialRefreshMs?: number;
	/** Base backoff delay in ms after a failed autosave before reap retries it (exponentially doubled up to 15 minutes); 15 seconds unless given. */
	backupBackoffMs?: number;
	/** Where the checkout is in a sandbox. */
	repoDir?: string;
	/** Pushes a thread's own branch from its sandbox when a turn ends (through the git broker, never forced), so its commits outlive the sandbox. Off unless asked for. */
	autopush?: boolean;
	/** How often a running turn is checked for an abort, an interrupting steer and (for pi) a steer to join, in ms. */
	watchMs?: number;
	/** How long a failed turn waits before its retry, in ms; 30 to 60 seconds (a rate limit waits longer) unless given. */
	retryDelayMs?: number;
	/** How often a remote orb's running thread is looked at (an idle one, ten times less often), in ms. */
	orbPollMs?: number;
	/** Amp's origin, which attachment links are recognized by; https://ampcode.com when absent. */
	ampBaseUrl?: string;
	/** The pool a thread of a harness is placed on when it names none. */
	defaultPool?: string;
	holder?: string;
	leaseMs?: number;
	clock?: () => number;
};

export { rootOperation };

/** How long a host that has no room (a full manager, a low disk) is left alone before it is asked again. */
const WAIT_FOR_ROOM_MS = 30_000;
/** Base and maximum backoff delays after a failed autosave so reap never busy-loops on a persistent backup failure. */
const DEFAULT_BACKUP_BACKOFF_MS = 15_000;
const MAX_BACKUP_BACKOFF_MS = 15 * 60_000;
/** How often a long-running turn receives a fresh host-authorized git grant (half the 1-hour default token TTL). */
const DEFAULT_CREDENTIAL_REFRESH_MS = 30 * 60_000;

const redactError = (error: unknown): string =>
	String(error instanceof Error ? error.message : error)
		.replace(/pimgit_[\w.~+/=-]+/g, "[redacted]")
		.replace(/pimgw_[\w.~+/=-]+/g, "[redacted]")
		.replace(/(Bearer\s+)\S+/gi, "$1[redacted]")
		.slice(0, 300);

export type StepResult = "busy" | "done" | "queued" | "retry" | "skipped";

/** Strips a `<suggested-replies>` block off an assistant message and returns its lines (PR #25). */
export function splitSuggestedReplies(text: string): { text: string; replies: string[] } {
	const m = /<suggested-replies>([\s\S]*?)(?:<\/suggested-replies>|$)/.exec(text);
	if (!m) return { text, replies: [] };
	const replies = m[1]!.split("\n").map((l) => l.trim().replace(/^[-*]\s*/, "")).filter(Boolean).slice(0, 4);
	return { text: text.replace(/<suggested-replies>[\s\S]*?(?:<\/suggested-replies>|$)/g, "").trim(), replies };
}

export class ForgeWorker {
	readonly holder: string;
	private readonly provisioner: Provisioner | null;
	private readonly clock: () => number;
	private readonly refreshInFlight = new Map<string, Promise<void>>();

	constructor(private readonly d: WorkerDeps) {
		this.holder = d.holder ?? `worker-${randomUUID()}`;
		this.clock = d.clock ?? Date.now;
		this.provisioner = d.compute
			? new Provisioner(d.store, (t) => d.computeForThread?.(t) ?? this.threadCompute(t), this.clock, undefined, (t) => {
					const base = d.computeSpec?.(t) ?? {};
					return {
						...(base.repo ? {} : t.repo ? { repo: { url: t.repo, ref: t.ref ?? "HEAD", branch: t.branch ?? "" } } : {}),
						...base,
						...(this.wallClock.has(t.threadId) ? { wallClockMin: this.wallClock.get(t.threadId)! } : {}),
					};
				})
			: null;
	}

	/** How long the sandbox of a thread being provisioned may run, as its admission gave it (the session limit, or the month's minutes left); the sandbox host stops it then. */
	private readonly wallClock = new Map<string, number | null>();

	/** A thread's provider without an assembly resolver: its pinned outpost refuses rather than silently running on the default backend. */
	private threadCompute(thread: ThreadRow): ComputeProvider {
		if (thread.placement?.computerId) throw new ForgeError("invalid", "This thread is pinned to an outpost this process cannot reach; refusing to run it elsewhere");
		return this.d.compute!;
	}

	/** The provider that owns `handle`: the assembly's resolver, a routing compute's own destination for it, else the one compute. */
	private handleCompute(handle: ComputeHandle): ComputeProvider | null {
		if (!this.d.compute) return null;
		return this.d.computeForHandle?.(handle) ?? resolveComputeForHandle(this.d.compute, handle);
	}

	/** Whether this thread's placement is the owner's paired outpost, judged on the persisted pool row. Only outpost workspaces get the permanent retained policy; hosted threads keep the original failure-and-backoff semantics. */
	private async threadIsOutpost(t: { ownerId: string; placement?: { pool?: string; computerId?: string } | null }): Promise<boolean> {
		return !!t.placement?.pool && (await this.d.scheduler.isOutpostPool(t.placement.pool, t.ownerId, t.placement.computerId));
	}

	/** The retained-workspace record on a thread, when it names the workspace it still holds. */
	private retainedOf(t: { provisioning?: { retainedWorkspace?: { workspaceId?: unknown; reason?: unknown } | null } | null; workspaceRef?: { id?: unknown } | null }): { reason: string } | null {
		const retained = t.provisioning?.retainedWorkspace;
		if (!retained || t.workspaceRef?.id === undefined || String(retained.workspaceId ?? "") !== String(t.workspaceRef.id)) return null;
		return { reason: typeof retained.reason === "string" ? retained.reason : "quiesce_unverifiable" };
	}

	/** Records that this workspace is retained rather than destroyed: its provider cannot prove it idle, so no slot is freed and no further teardown is attempted until the thread runs again or the person discards it. */
	private async recordRetained(threadId: string, epoch: number, reason: string, message: string): Promise<void> {
		try {
			await this.d.store.fenced(
				threadId,
				epoch,
				async (q, cur) => {
					if (!cur.workspaceRef) return;
					const { autosaveFailure: _cleared, ...rest } = (cur.provisioning ?? {}) as Record<string, unknown>;
					await this.d.store.patch(q, threadId, { provisioning: { ...rest, retainedWorkspace: { workspaceId: String(cur.workspaceRef.id), reason, at: this.clock() } } });
					await this.d.store.setState(q, threadId, cur.state, "workspace_retained", message);
					await this.d.store.appendEvent(q, threadId, { kind: "workspace.retained", data: { reason, error: message, workspacePreserved: true } });
				},
				this.holder,
			);
		} catch (error) {
			if (!(error instanceof LeaseLostError)) console.error(JSON.stringify({ event: "pim.forge.retained_failed", thread: threadId, reason, error: redactError(error) }));
		}
	}

	/** Threads that need a step: provisioning, queued and promoted, running (after a crash), with pending input, or with an orb to poll. */
	async sweep(): Promise<StepResult[]> {
		const ids = (
			await this.d.store.db.query<Row>(
				`select thread_id from pim_forge.forge_threads t where state in ('provisioning', 'running')
				 or (state in ('idle', 'queued', 'waiting_input') and exists (select 1 from pim_forge.forge_inbox i where i.thread_id = t.thread_id and i.status = 'pending' and ${DUE}))
				 or (state = 'failed' and exists (select 1 from pim_forge.forge_inbox i where i.thread_id = t.thread_id and i.status = 'pending' and i.kind = 'revive'))
				 order by created_at`,
			)
		).rows.map((r) => r.thread_id as string);
		const out: StepResult[] = [];
		for (const id of ids) out.push(await this.step(id));
		return out;
	}

	/**
	 * Gives back the sandboxes of threads that have been idle past the grace (or past their session cap): fail-closed durability requires a verified backup covering the exact workspace state before any destruction.
	 * On any backup, verification, DB, object, transport, or concurrent-edit race failure, the workspace, its handle, and its slot are preserved with a visible error event and exponential backoff.
	 */
	async reap(autosave?: (threadId: string) => Promise<void>): Promise<string[]> {
		const { scheduler } = this.d;
		const reaped: string[] = [];
		// Storage reclaim only: retained workspaces past their grace (and legacy slot-idle rows) are torn down
		// here. None of them holds execution admission, so a failure below delays reclaim, never a start.
		const candidates = [...new Set([...(await scheduler.retainedCandidates()), ...(await scheduler.idleCandidates())])];
		for (const id of candidates) {
			if (await this.reapOne(id, "idle", autosave)) reaped.push(id);
		}
		// A workspace past the end its quota gave it (the session limit, or the month's minutes left) is still backed up fail-closed before destruction once no turn of this worker is in it.
		for (const id of await scheduler.overCap()) {
			if (await this.reapOne(id, "session_limit", autosave)) reaped.push(id);
		}
		return reaped;
	}

	private startLeaseRenewal(threadId: string, epoch: number, ttl: number): { assertLease: () => void; stop: () => void } {
		let alive = true;
		let lostError: Error | null = null;
		let inflight = false;
		const timer = setInterval(() => {
			if (!alive || inflight) return;
			inflight = true;
			void this.d.store
				.renewLease(threadId, this.holder, epoch, ttl)
				.then(
					(ok) => {
						if (!ok) {
							alive = false;
							lostError = new LeaseLostError(threadId);
						}
					},
					(error) => {
						alive = false;
						lostError = error instanceof Error ? error : new LeaseLostError(threadId);
					},
				)
				.finally(() => {
					inflight = false;
				});
		}, Math.max(250, Math.floor(ttl / 3)));
		timer.unref?.();
		return {
			assertLease: () => {
				if (!alive) throw lostError ?? new LeaseLostError(threadId);
			},
			stop: () => clearInterval(timer),
		};
	}

	private async reapOne(id: string, kind: "idle" | "session_limit", autosave?: (threadId: string) => Promise<void>): Promise<boolean> {
		const { store, scheduler, compute } = this.d;
		if (!compute || this.stepping.has(id) || this.turns.has(id)) return false;
		const ttl = this.d.leaseMs ?? 60_000;
		const epoch = await store.acquireLease(id, this.holder, ttl);
		if (epoch === null) return false;
		const lease = this.startLeaseRenewal(id, epoch, ttl);
		let quiesceGen: number | null = null;
		let quiesce: QuiesceHandle | null = null;
		let quiesceHandle: ComputeHandle | null = null;
		let exactCompute: ComputeProvider | null = null;
		let committedDestroy = false;
		try {
			const t = await store.get(id);
			if (!t) return false;
			// An outpost workspace is never reaped for hosted capacity: it holds no slot, so the only candidates reaching here are legacy rows, which reconcile away.
			if (t.placement?.pool && (await scheduler.isOutpostPool(t.placement.pool, t.ownerId, t.placement.computerId))) {
				await scheduler.reconcileOutpost(id, t.placement.pool, t.ownerId);
				return false;
			}
			// Retained: this workspace already proved unquiesceable once. Do not loop autosave attempts against it; it stays until the thread runs again (which re-evaluates it once) or the person discards it.
			if (this.retainedOf(t) && (await this.threadIsOutpost(t))) return false;

			// If a prior teardown already committed an immutable `destroying` intent (backup verified, workspace frozen under exact instanceId/token) and only `destroySafe` failed transiently, finish deleting that exact instance idempotently.
			if (t.teardownState === "destroying" && t.workspaceRef && t.destroyIntent && t.workspaceRef.id === t.destroyIntent.workspaceId) {
				const intent = t.destroyIntent;
				committedDestroy = true;
				lease.assertLease();
				const outcome = await this.destroyWithIntent(id, t.workspaceRef, intent, false);
				if (outcome === "not_frozen") {
					// Provider restarted and lost freeze state: clear stale destroying intent so next sweep re-quiesces and re-verifies before deleting.
					await store.locked(id, async (q, cur) => {
						if (cur.teardownState === "destroying" && cur.workspaceGeneration === intent.generation && cur.destroyIntent?.quiesceToken === intent.quiesceToken) {
							await store.patch(q, id, { teardown_state: "none", destroy_intent: null });
						}
					});
					return false;
				}
				if (outcome !== "ok") return false;
				const finalized = await this.finalizeReapedIntent(id, intent);
				if (finalized) await scheduler.release(id, kind === "session_limit" ? "session_limit" : "idle");
				return finalized;
			}

			if (kind === "idle") {
				const pending = (await store.db.query<Row>("select 1 from pim_forge.forge_inbox where thread_id = $1 and status in ('pending', 'sending')", [id])).rows.length > 0;
				if (!["idle", "failed", "waiting_input"].includes(t.state) || pending || !t.workspaceRef) {
					await scheduler.markBusy(id);
					return false;
				}
			} else {
				if (!t.workspaceRef) {
					await scheduler.release(id, "session_limit");
					return true;
				}
				if (t.state === "running") return false;
			}
			const backoff = t.provisioning?.autosaveFailure as { nextRetryAt?: number } | undefined;
			if (backoff && Number(backoff.nextRetryAt ?? 0) > this.clock()) return false;

			// Phase 1: Atomically enter `quiescing` with a bumped generation under the strict fenced lease (holder + epoch + unexpired DB time), rejecting if any active harness run, active workspace pin, or pending input exists.
			let keepIdleSlot = false;
			quiesceGen = await store.fenced(
				id,
				epoch,
				async (q, cur) => {
					if (!cur.workspaceRef || cur.workspaceRef.id !== t.workspaceRef.id) return null;
					if (cur.teardownState === "destroying") {
						keepIdleSlot = true;
						return null;
					}
					const activeRun = (await q.query<Row>("select 1 from pim_forge.forge_harness_runs where thread_id = $1 and status = 'running'", [id])).rows.length > 0;
					if (activeRun) {
						keepIdleSlot = true;
						return null;
					}
					if (await store.hasActiveWorkspacePin(q, id)) {
						keepIdleSlot = true;
						return null;
					}
					if (kind === "idle") {
						const pendingNow = (await q.query<Row>("select 1 from pim_forge.forge_inbox where thread_id = $1 and status in ('pending', 'sending')", [id])).rows.length > 0;
						// Storage reclaim is due when execution was released at least a grace ago (the retained
						// marker), or on a legacy slot-idle row from before admission was decoupled from retention.
						const retainedSince = Number((cur.provisioning as { retainedSince?: unknown } | null)?.retainedSince ?? NaN);
						const grace = cur.state === "waiting_input" ? WAITING_SLOT_GRACE_MS : scheduler.idleGraceMs;
						const retainedDue = Number.isFinite(retainedSince) && retainedSince <= this.clock() - grace;
						const slotIdle = (await q.query<Row>("select idle_since from pim_forge.forge_slots where thread_id = $1", [id])).rows[0]?.idle_since != null;
						if (!["idle", "failed", "waiting_input"].includes(cur.state) || pendingNow || !(retainedDue || slotIdle)) return null;
					} else if (cur.state === "running") {
						return null;
					}
					const nextGen = cur.workspaceGeneration + 1;
					await store.patch(q, id, { workspace_generation: nextGen, teardown_state: "quiescing" });
					return nextGen;
				},
				this.holder,
			);
			if (quiesceGen === null) {
				if (kind === "idle" && !keepIdleSlot) await scheduler.markBusy(id);
				return false;
			}

			// Optional caller pre-autosave hook runs before provider freeze (e.g. `s.forge.autosave`).
			if (autosave) {
				try {
					lease.assertLease();
					await autosave(id);
				} catch (error) {
					if (error instanceof LeaseLostError) return false;
					await this.recordAutosaveFailure(id, epoch, kind, error);
					return false;
				}
			}

			// Phase 2: Provider-boundary freeze! Refuses immediately if the provider cannot guarantee safe quiescence, or if any OS command, file write, or background process is active.
			try {
				lease.assertLease();
				// Support is judged on this workspace's own provider, never on an unrelated backend sharing the routed compute.
				exactCompute = this.handleCompute(t.workspaceRef);
				if (!exactCompute?.quiesce || !exactCompute.destroySafe) {
					if (await this.threadIsOutpost(t)) await this.recordRetained(id, epoch, "quiesce_unsupported", "This workspace's provider cannot prove it idle before deletion, so Pim keeps it instead of destroying it");
					else await this.recordAutosaveFailure(id, epoch, kind, new AutosaveError("quiesce_unsupported", "Compute provider does not support safe workspace quiescence/freeze; retaining workspace", false));
					return false;
				}
				const preFreeze = (await store.get(id)) ?? t;
				if (!preFreeze.workspaceRef || preFreeze.workspaceRef.id !== t.workspaceRef.id || preFreeze.teardownState !== "quiescing" || preFreeze.workspaceGeneration !== quiesceGen) return false;
				quiesce = await exactCompute.quiesce(t.workspaceRef);
				quiesceHandle = t.workspaceRef;
			} catch (error) {
				if (error instanceof LeaseLostError) return false;
				if (error instanceof WorkspaceBusyError) {
					if (error.code === "quiesce_unverifiable") {
						if (await this.threadIsOutpost(t)) await this.recordRetained(id, epoch, "quiesce_unverifiable", error.message);
						else await this.recordAutosaveFailure(id, epoch, kind, new AutosaveError("quiesce_unsupported", error.message, false));
						return false;
					}
					await this.recordAutosaveFailure(id, epoch, kind, new AutosaveError("workspace_busy", error.message, true));
					return false;
				}
				await this.recordAutosaveFailure(id, epoch, kind, error);
				return false;
			}

			// Phase 3: Fail-closed self-contained durable backup and full content fingerprint verification UNDER THE PROVIDER FREEZE (`quiesce.token`).
			let outcome;
			try {
				lease.assertLease();
				const current = (await store.get(id)) ?? t;
				if (!current.workspaceRef || current.teardownState !== "quiescing" || current.workspaceGeneration !== quiesceGen) return false;
				const frozenDep: CheckpointDeps = { ...this.dep, quiesceToken: quiesce.token };
				outcome = await autosaveWorkspace({ ...frozenDep, objects: this.d.objects, clock: this.clock }, current, {
					forDestroy: true,
					persist: (write) =>
						store.fenced(
							id,
							epoch,
							async (q, cur) => {
								if (cur.teardownState !== "quiescing" || cur.workspaceGeneration !== quiesceGen) {
									throw new AutosaveError("teardown_aborted", "Concurrent activity superseded quiesced teardown", true);
								}
								await write(q);
							},
							this.holder,
						),
				});
				lease.assertLease();
				const live = await inspectWorkspaceState(frozenDep, t.workspaceRef, (await store.get(id)) ?? current);
				if (live.fingerprint !== outcome.fingerprint) {
					throw new AutosaveError("workspace_mutated", "Workspace changed after autosave completed and before destruction; retaining workspace", true);
				}
			} catch (error) {
				if (error instanceof LeaseLostError) return false;
				if (error instanceof AutosaveError && error.reason === "teardown_aborted") return false;
				await this.recordAutosaveFailure(id, epoch, kind, error);
				return false;
			}

			// Phase 4: Atomic fenced transition `quiescing -> destroying` recording immutable `destroy_intent` tied to exact workspace handle, provider instanceId, freeze token, and generation.
			const intent: DestroyIntent = {
				workspaceId: String(t.workspaceRef.id),
				tag: String(t.workspaceRef.tag),
				instanceId: quiesce.instanceId ?? null,
				quiesceToken: quiesce.token,
				generation: quiesceGen,
				reason: kind === "session_limit" ? "session_limit" : t.state === "idle" ? "idle" : t.state,
				...(outcome.status === "saved" || outcome.status === "already_saved" ? { headSha: outcome.headSha, objectKey: outcome.objectKey, sha256: outcome.sha256 } : { clean: outcome.status }),
			};
			let canDestroy = false;
			try {
				lease.assertLease();
				canDestroy = await store.fenced(
					id,
					epoch,
					async (q, cur) => {
						if (cur.teardownState !== "quiescing" || cur.workspaceGeneration !== quiesceGen) return false;
						if (!cur.workspaceRef || cur.workspaceRef.id !== t.workspaceRef.id) return false;
						if (this.stepping.has(id) || this.turns.has(id)) return false;
						const activeRun = (await q.query<Row>("select 1 from pim_forge.forge_harness_runs where thread_id = $1 and status = 'running'", [id])).rows.length > 0;
						if (activeRun) return false;
						if (await store.hasActiveWorkspacePin(q, id)) return false;
						if (kind === "idle") {
							const pendingNow = (await q.query<Row>("select 1 from pim_forge.forge_inbox where thread_id = $1 and status in ('pending', 'sending')", [id])).rows.length > 0;
							const retainedSince = Number((cur.provisioning as { retainedSince?: unknown } | null)?.retainedSince ?? NaN);
							const grace = cur.state === "waiting_input" ? WAITING_SLOT_GRACE_MS : scheduler.idleGraceMs;
							const retainedDue = Number.isFinite(retainedSince) && retainedSince <= this.clock() - grace;
							const slotIdle = (await q.query<Row>("select idle_since from pim_forge.forge_slots where thread_id = $1", [id])).rows[0]?.idle_since != null;
							if (!["idle", "failed", "waiting_input"].includes(cur.state) || pendingNow || !(retainedDue || slotIdle)) return false;
						} else if (cur.state === "running") {
							return false;
						}
						await q.query(
							"update pim_forge.forge_threads set teardown_state = 'destroying', destroy_intent = $2, lease_expires_at = now() + ($3 || ' milliseconds')::interval, updated_at = now() where thread_id = $1",
							[id, JSON.stringify(intent), String(ttl)],
						);
						return true;
					},
					this.holder,
				);
			} catch (error) {
				if (error instanceof LeaseLostError) return false;
				throw error;
			}
			if (!canDestroy) {
				await this.clearAutosaveFailure(id, epoch).catch(() => {});
				return false;
			}
			committedDestroy = true;

			// Phase 5: Irreversible safe deletion pinned to `quiesce.token` + `quiesce.instanceId`, then finalize DB strictly matching the committed `destroy_intent`.
			const destroyOutcome = await this.destroyWithIntent(id, t.workspaceRef, intent, false);
			if (destroyOutcome !== "ok") return false;
			const finalized = await this.finalizeReapedIntent(id, intent);
			if (finalized) await scheduler.release(id, kind === "session_limit" ? "session_limit" : "idle");
			return finalized;
		} catch (error) {
			if (error instanceof LeaseLostError) return false;
			throw error;
		} finally {
			if (quiesce && quiesceHandle && !committedDestroy) {
				await exactCompute?.unfreeze?.(quiesceHandle, quiesce).catch(() => {});
			}
			if (quiesceGen !== null && !committedDestroy) {
				await store
					.fenced(
						id,
						epoch,
						async (q, cur) => {
							if (cur.teardownState === "quiescing" && cur.workspaceGeneration === quiesceGen) {
								await store.patch(q, id, { teardown_state: "none" });
							}
						},
						this.holder,
					)
					.catch(() => {});
			}
			lease.stop();
			await store.releaseLease(id, this.holder, epoch);
		}
	}

	/** Finalizes a committed `destroying` intent idempotently ONLY if the thread still holds that exact workspace handle, provider instanceId, and unique quiesce token (never clobbering a newer workspace, while allowing steers queued during `destroying` to bump `workspace_generation`). */
	private async finalizeReapedIntent(id: string, intent: DestroyIntent): Promise<boolean> {
		const { store } = this.d;
		return store.locked(id, async (q, cur) => {
			if (
				cur.teardownState !== "destroying" ||
				!cur.workspaceRef ||
				String(cur.workspaceRef.id) !== intent.workspaceId ||
				cur.destroyIntent?.quiesceToken !== intent.quiesceToken ||
				(cur.destroyIntent?.instanceId ?? null) !== (intent.instanceId ?? null)
			) {
				return false;
			}
			await store.patch(q, id, { workspace_ref: null, provisioning: null, teardown_state: "none", destroy_intent: null });
			await q.query("delete from pim_forge.forge_harness_sessions where thread_id = $1", [id]);
			await store.appendEvent(q, id, {
				kind: "workspace.released",
				data: {
					reason: intent.reason,
					...(intent.headSha ? { headSha: intent.headSha, objectKey: intent.objectKey, sha256: intent.sha256 } : { clean: intent.clean ?? "empty" }),
				},
			});
			return true;
		});
	}

	/** Records a visible structured autosave failure with exponential backoff while preserving the workspace and its bookkeeping. */
	private async recordAutosaveFailure(threadId: string, epoch: number, phase: string, error: unknown): Promise<void> {
		const code = error instanceof AutosaveError ? error.reason : "autosave_failed";
		const message = redactError(error);
		const now = this.clock();
		const baseDelay = this.d.backupBackoffMs ?? DEFAULT_BACKUP_BACKOFF_MS;
		try {
			const recorded = await this.d.store.fenced(
				threadId,
				epoch,
				async (q, cur) => {
					const prev = cur.provisioning?.autosaveFailure as { attempts?: number; firstFailedAt?: number } | undefined;
					const attempts = Number(prev?.attempts ?? 0) + 1;
					const delay = Math.min(baseDelay * 2 ** Math.min(attempts - 1, 10), MAX_BACKUP_BACKOFF_MS);
					const nextRetryAt = now + delay;
					const failure = { attempts, firstFailedAt: Number(prev?.firstFailedAt ?? now), lastFailedAt: now, nextRetryAt, code, error: message };
					await this.d.store.patch(q, threadId, { provisioning: { ...(cur.provisioning ?? {}), autosaveFailure: failure } });
					await this.d.store.appendEvent(q, threadId, { kind: "workspace.autosave_failed", data: { phase, code, error: message, attempts, nextRetryAt, workspacePreserved: true } });
					return failure;
				},
				this.holder,
			);
			console.error(JSON.stringify({ event: "pim.forge.autosave_failed", thread: threadId, phase, code, attempts: recorded.attempts, nextRetryAt: recorded.nextRetryAt, error: message }));
		} catch (recordError) {
			if (recordError instanceof LeaseLostError) return;
			console.error(JSON.stringify({ event: "pim.forge.autosave_failed", thread: threadId, phase, code, error: message, recordError: redactError(recordError) }));
		}
	}

	private async clearAutosaveFailure(threadId: string, epoch: number): Promise<void> {
		await this.d.store.fenced(
			threadId,
			epoch,
			async (q, cur) => {
				if (!cur.provisioning?.autosaveFailure && !cur.provisioning?.retainedWorkspace) return;
				const { autosaveFailure: _cleared, retainedWorkspace: _retained, ...rest } = cur.provisioning as Record<string, unknown>;
				await this.d.store.patch(q, threadId, { provisioning: Object.keys(rest).length ? rest : null });
			},
			this.holder,
		);
	}

	/** Executes provider destruction bound to `intent` (using `destroySafe` with exact `quiesceToken` and `instanceId` unless explicit `discard` was requested). */
	private async destroyWithIntent(threadId: string, handle: ComputeHandle, intent: DestroyIntent, discard: boolean): Promise<"ok" | "retry" | "stale" | "not_frozen"> {
		try {
			const exact = this.handleCompute(handle);
			if (discard) {
				await (exact ?? this.d.compute)?.destroy(handle);
			} else {
				if (!exact?.destroySafe) return "retry";
				await exact.destroySafe(handle, { token: intent.quiesceToken, ...(intent.instanceId ? { instanceId: intent.instanceId } : {}) });
			}
			return "ok";
		} catch (error) {
			if (error instanceof WorkspaceBusyError) {
				console.error(JSON.stringify({ event: "pim.forge.destroy_refused", thread: threadId, code: error.code, error: redactError(error) }));
				if (error.code === "session_instance_mismatch") return "stale";
				if (error.code === "session_not_frozen") return "not_frozen";
				return "retry";
			}
			console.error(JSON.stringify({ event: "pim.forge.destroy_failed", thread: threadId, error: redactError(error) }));
			return "retry";
		}
	}

	/**
	 * Deletes the sandboxes of archived threads that still have one, backing up any unsaved work fail-closed under the provider-frozen `quiescing -> destroying` gate first unless the archive explicitly requested `discardUnsaved`.
	 * Run by the process that holds the backend's credentials (the forge role), on every sweep.
	 */
	async reapArchived(): Promise<string[]> {
		const { store, compute } = this.d;
		if (!compute) return [];
		// Archived workspaces are retained (files and session) until an explicit discard: only a flagged discard,
		// or an already-committed destroy from one, is swept here. Archiving alone never deletes anything.
		const rows = (await store.db.query<Row>("select thread_id from pim_forge.forge_threads t where state = 'archived' and workspace_ref is not null and compute_torn_down_at is null and (t.provisioning ->> 'discardUnsaved' = 'true' or (t.teardown_state = 'destroying' and t.destroy_intent is not null)) order by archived_at limit 50")).rows;
		const gone: string[] = [];
		const ttl = this.d.leaseMs ?? 60_000;
		for (const { thread_id: id } of rows) {
			if (this.stepping.has(id) || this.turns.has(id)) continue;
			const epoch = await store.acquireLease(id, this.holder, ttl);
			if (epoch === null) continue;
			const lease = this.startLeaseRenewal(id, epoch, ttl);
			let quiesceGen: number | null = null;
			let quiesce: QuiesceHandle | null = null;
			let quiesceHandle: ComputeHandle | null = null;
			let exactCompute: ComputeProvider | null = null;
			let committedDestroy = false;
			try {
				const t = await store.get(id);
				if (!t?.workspaceRef || t.state !== "archived" || t.computeTornDownAt) continue;
				const discard = t.provisioning?.discardUnsaved === true;
				const committedIntent = t.teardownState === "destroying" && t.destroyIntent !== null && t.workspaceRef.id === t.destroyIntent.workspaceId;
				if (!discard && !committedIntent) continue;
				const outpostThread = await this.threadIsOutpost(t);
				// Archived outpost files stay until an explicit discard; there is no teardown loop for them.
				if (!discard && outpostThread) continue;
				// Retained archived outpost workspaces wait for the person's discard; they are not re-attempted every sweep. Hosted workspaces retry through the normal failure backoff below.
				if (!discard && outpostThread && this.retainedOf(t) && t.teardownState !== "destroying") continue;
				const backoff = t.provisioning?.autosaveFailure as { nextRetryAt?: number } | undefined;
				if (backoff && Number(backoff.nextRetryAt ?? 0) > this.clock()) continue;

				let intent: DestroyIntent;
				if (t.teardownState === "destroying" && t.destroyIntent && t.workspaceRef.id === t.destroyIntent.workspaceId) {
					intent = t.destroyIntent;
					committedDestroy = true;
				} else {
					quiesceGen = await store.fenced(
						id,
						epoch,
						async (q, cur) => {
							if (!cur.workspaceRef || cur.state !== "archived" || cur.computeTornDownAt) return null;
							const activeRun = (await q.query<Row>("select 1 from pim_forge.forge_harness_runs where thread_id = $1 and status = 'running'", [id])).rows.length > 0;
							if (activeRun) return null;
							if (await store.hasActiveWorkspacePin(q, id)) return null;
							const nextGen = cur.workspaceGeneration + 1;
							await store.patch(q, id, { workspace_generation: nextGen, teardown_state: "quiescing" });
							return nextGen;
						},
						this.holder,
					);
					if (quiesceGen === null) continue;

					if (!discard) {
						try {
							lease.assertLease();
							exactCompute = this.handleCompute(t.workspaceRef);
							if (!exactCompute?.quiesce || !exactCompute.destroySafe) {
								if (outpostThread) await this.recordRetained(id, epoch, "quiesce_unsupported", "This workspace's provider cannot prove it idle before deletion, so Pim keeps it instead of destroying it");
								else await this.recordAutosaveFailure(id, epoch, "archive", new AutosaveError("quiesce_unsupported", "Compute provider does not support safe workspace quiescence/freeze; retaining archived workspace", false));
								continue;
							}
							quiesce = await exactCompute.quiesce(t.workspaceRef);
							quiesceHandle = t.workspaceRef;
							const frozenDep: CheckpointDeps = { ...this.dep, quiesceToken: quiesce.token };
							lease.assertLease();
							const outcome = await autosaveWorkspace({ ...frozenDep, objects: this.d.objects, clock: this.clock }, t, {
								forDestroy: true,
								persist: (write) =>
									store.fenced(
										id,
										epoch,
										async (q, cur) => {
											if (cur.teardownState !== "quiescing" || cur.workspaceGeneration !== quiesceGen) {
												throw new AutosaveError("teardown_aborted", "Thread changed during archive backup", true);
											}
											await write(q);
										},
										this.holder,
									),
							});
							lease.assertLease();
							const live = await inspectWorkspaceState(frozenDep, t.workspaceRef, (await store.get(id)) ?? t);
							if (live.fingerprint !== outcome.fingerprint) {
								throw new AutosaveError("workspace_mutated", "Workspace mutated during archived teardown backup; retaining workspace", true);
							}
						} catch (error) {
							if (error instanceof LeaseLostError) continue;
							if (error instanceof AutosaveError && error.reason === "teardown_aborted") continue;
							if (error instanceof WorkspaceBusyError && error.code === "quiesce_unverifiable") {
								if (outpostThread) await this.recordRetained(id, epoch, "quiesce_unverifiable", error.message);
								else await this.recordAutosaveFailure(id, epoch, "archive", new AutosaveError("quiesce_unsupported", error.message, false));
								continue;
							}
							const wrapped = error instanceof WorkspaceBusyError ? new AutosaveError("workspace_busy", error.message, true) : error;
							await this.recordAutosaveFailure(id, epoch, "archive", wrapped);
							continue;
						}
					}

					intent = {
						workspaceId: String(t.workspaceRef.id),
						tag: String(t.workspaceRef.tag),
						instanceId: quiesce?.instanceId ?? null,
						quiesceToken: quiesce?.token ?? `discard-${randomUUID()}`,
						generation: quiesceGen,
						reason: "archived",
					};
					lease.assertLease();
					const ok = await store.fenced(
						id,
						epoch,
						async (q, cur) => {
							if (cur.state !== "archived" || cur.computeTornDownAt || cur.workspaceRef?.id !== t.workspaceRef.id) return false;
							if (cur.teardownState !== "quiescing" || cur.workspaceGeneration !== quiesceGen) return false;
							const activeRun = (await q.query<Row>("select 1 from pim_forge.forge_harness_runs where thread_id = $1 and status = 'running'", [id])).rows.length > 0;
							if (activeRun) return false;
							if (await store.hasActiveWorkspacePin(q, id)) return false;
							await q.query(
								"update pim_forge.forge_threads set teardown_state = 'destroying', destroy_intent = $2, lease_expires_at = now() + ($3 || ' milliseconds')::interval, updated_at = now() where thread_id = $1",
								[id, JSON.stringify(intent), String(ttl)],
							);
							return true;
						},
						this.holder,
					);
					if (!ok) continue;
					committedDestroy = true;
				}

				const destroyOutcome = await this.destroyWithIntent(id, t.workspaceRef, intent, discard);
				if (destroyOutcome === "not_frozen") {
					await store.locked(id, async (q, cur) => {
						if (cur.teardownState === "destroying" && cur.workspaceGeneration === intent.generation && cur.destroyIntent?.quiesceToken === intent.quiesceToken) {
							await store.patch(q, id, { teardown_state: "none", destroy_intent: null });
						}
					});
					continue;
				}
				if (destroyOutcome !== "ok") continue;
				const finalized = await store.locked(id, async (q, cur) => {
					if (
						cur.teardownState !== "destroying" ||
						!cur.workspaceRef ||
						String(cur.workspaceRef.id) !== intent.workspaceId ||
						cur.destroyIntent?.quiesceToken !== intent.quiesceToken ||
						(cur.destroyIntent?.instanceId ?? null) !== (intent.instanceId ?? null)
					) {
						return false;
					}
					const { autosaveFailure: _cleared, ...rest } = (cur.provisioning ?? {}) as Record<string, unknown>;
					await store.patch(q, id, { compute_torn_down_at: new Date(), teardown_state: "none", destroy_intent: null, provisioning: Object.keys(rest).length ? rest : null });
					return true;
				});
				if (finalized) gone.push(id);
			} catch (error) {
				if (error instanceof LeaseLostError) continue;
				throw error;
			} finally {
				if (quiesce && quiesceHandle && !committedDestroy) {
					await exactCompute?.unfreeze?.(quiesceHandle, quiesce).catch(() => {});
				}
				if (quiesceGen !== null && !committedDestroy) {
					await store
						.fenced(
							id,
							epoch,
							async (q, cur) => {
								if (cur.teardownState === "quiescing" && cur.workspaceGeneration === quiesceGen) {
									await store.patch(q, id, { teardown_state: "none" });
								}
							},
							this.holder,
						)
						.catch(() => {});
				}
				lease.stop();
				await store.releaseLease(id, this.holder, epoch);
			}
		}
		return gone;
	}

	/** The turns this worker is running, by thread: what `cancel` stops. */
	private readonly turns = new Map<string, { controller: AbortController; interrupted: boolean }>();

	/** Looks at the thread now if this worker is running a turn of it, instead of at the next tick: a person aborted or archived it, or sent a steer that interrupts. */
	cancel(threadId: string): void {
		const live = this.turns.get(threadId);
		if (live) void this.watch(threadId, live).catch(() => {});
	}

	private get dep(): CheckpointDeps {
		return { db: this.d.store.db, compute: this.d.compute!, repoDir: this.d.repoDir };
	}

	/** Threads this worker is stepping now: `dispatch` never starts a second step of one. */
	private readonly stepping = new Map<string, Promise<StepResult>>();

	/**
	 * Starts a step of every thread that needs one and isn't being stepped, up to `max` at once, and returns without waiting: a turn takes minutes and must not hold up the others.
	 * Returns how many it started; `drain` waits for those to end.
	 */
	async dispatch(max = 8): Promise<number> {
		const ids = (
			await this.d.store.db.query<Row>(
				`select thread_id from pim_forge.forge_threads t where state in ('provisioning', 'running')
				 or (state in ('idle', 'queued', 'waiting_input') and exists (select 1 from pim_forge.forge_inbox i where i.thread_id = t.thread_id and i.status in ('pending', 'sending', 'uncertain') and ${DUE}))
				 or (state = 'failed' and exists (select 1 from pim_forge.forge_inbox i where i.thread_id = t.thread_id and i.status = 'pending' and i.kind = 'revive'))
				 or (harness = 'amp' and orb is not null and state in ('running', 'waiting_input', 'idle') and (last_seen_at is null or last_seen_at < now() - (case when state = 'running' then $1 else $2 end)::interval))
				 order by updated_at`,
				[`${this.d.orbPollMs ?? 3000} milliseconds`, `${(this.d.orbPollMs ?? 3000) * 10} milliseconds`],
			)
		).rows.map((r) => r.thread_id as string);
		let started = 0;
		for (const id of ids) {
			if (this.stepping.size >= max) break;
			if (this.stepping.has(id)) continue;
			const run = this.step(id).catch((error) => {
				console.error(JSON.stringify({ event: "pim.forge.step_failed", thread: id, error: String(error?.message ?? error).slice(0, 300) }));
				return "skipped" as StepResult;
			});
			this.stepping.set(id, run);
			void run.finally(() => this.stepping.delete(id));
			started++;
		}
		return started;
	}

	/** Waits for the steps `dispatch` started. */
	async drain(): Promise<void> {
		while (this.stepping.size) await Promise.allSettled([...this.stepping.values()]);
	}

	async step(threadId: string): Promise<StepResult> {
		const epoch = await this.d.store.acquireLease(threadId, this.holder, this.d.leaseMs ?? 60_000);
		if (epoch === null) return "busy";
		// A turn outlasts a lease: it is renewed while the step goes on, and a worker that fails to renew (it lost the thread) stops being able to write.
		const ttl = this.d.leaseMs ?? 60_000;
		const renew = setInterval(() => void this.d.store.acquireLease(threadId, this.holder, ttl).catch(() => {}), Math.max(1000, ttl / 3));
		try {
			const thread = await this.d.store.get(threadId);
			if (!thread || thread.state === "archived") return "skipped";
			// A thread that failed is left alone, unless its sandbox is wanted back for a push or a merge.
			if (thread.state === "failed" && !(await this.d.store.db.query("select 1 from pim_forge.forge_inbox where thread_id = $1 and status = 'pending' and kind = 'revive'", [threadId])).rows.length) return "skipped";
			return capabilitiesOf(thread.harness).family === "remote-orb" ? await this.stepOrb(thread, epoch) : await this.stepSandbox(thread, epoch);
		} catch (error) {
			if (error instanceof LeaseLostError) return "busy";
			throw error;
		} finally {
			clearInterval(renew);
			await this.d.store.releaseLease(threadId, this.holder, epoch);
		}
	}

	// ---------------------------------------------------------------- Families A and B

	/**
	 * Execution ended between turns: release the admission slot at once (promoting whoever waits) and stamp the
	 * retained-since marker the storage sweep reads. The workspace, its files and the harness session stay
	 * exactly where they are; the next turn, check or push reacquires admission atomically on the same placement
	 * (see `ready` and Forge's bounded operations). Storage is reclaimed separately, after the grace, by `reap`.
	 */
	private async releaseExecution(threadId: string): Promise<void> {
		const { store, scheduler } = this.d;
		const t = await store.get(threadId);
		if (t?.workspaceRef && !t.computeTornDownAt && !(t.placement?.pool && (await scheduler.isOutpostPool(t.placement.pool, t.ownerId, t.placement.computerId)))) {
			await store.setRetainedSince(store.db, threadId, this.clock()).catch(() => {});
		}
		await scheduler.release(threadId, "idle");
	}

	private async stepSandbox(thread: ThreadRow, epoch: number): Promise<StepResult> {
		const { store, scheduler } = this.d;
		// Never run turns on a workspace that is committed to teardown; wait for teardown to finish clearing `workspace_ref`, then the next step provisions cleanly from the verified backup.
		if (thread.teardownState === "destroying") return "busy";
		if (thread.teardownState === "quiescing") {
			await store.fenced(thread.threadId, epoch, (q, cur) => store.patch(q, thread.threadId, { workspace_generation: cur.workspaceGeneration + 1, teardown_state: "none" }));
		}
		if (!this.d.compute || !this.provisioner) {
			await store.fenced(thread.threadId, epoch, (q) => store.failEarly(q, thread.threadId, "no_backend", "This deployment has no coding sandbox provider"));
			return "done";
		}
		// A host that said it has no room is asked again after a while, not on every sweep.
		if (Number(thread.provisioning?.waitUntil ?? 0) > this.clock()) return "retry";
		// What a run left behind in a sandbox that went away is settled first (a login lock is let go); then the sandbox is made again if it is gone.
		if (thread.workspaceRef) await this.recover(thread.threadId, epoch);
		const early = await this.ready(thread.threadId, epoch);
		if (early) return early;
		const ready = (await store.get(thread.threadId))!;
		if (ready.state === "failed") {
			// Brought back for a push or a merge only: the thread stays as it failed. The push itself reacquires
			// execution admission under its workspace pin; here the revive's admission is handed back at once.
			await store.fenced(thread.threadId, epoch, (q) => q.query("update pim_forge.forge_inbox set status = 'done' where thread_id = $1 and kind = 'revive' and status in ('pending', 'taken')", [thread.threadId]));
			await this.releaseExecution(thread.threadId);
			return "done";
		}
		let checked = true;
		for (;;) {
			// A sandbox that went away while a turn ran (the turn then ended as interrupted) is made again before the thread goes on.
			if (!checked) {
				if (await this.hasDueInput(thread.threadId)) {
					const lost = await this.ready(thread.threadId, epoch);
					if (lost) return lost;
				}
				checked = true;
			}
			let revived = false;
			const next = await store.fenced(thread.threadId, epoch, async (q, t) => {
				if (t.state === "archived") return null;
				const [item] = await store.takeInbox(q, thread.threadId).then(async (items) => {
					// One turn at a time: put the rest back.
					for (const rest of items.slice(1)) await q.query("update pim_forge.forge_inbox set status = 'pending' where thread_id = $1 and operation_id = $2", [thread.threadId, rest.operationId]);
					return items.slice(0, 1);
				});
				if (!item) return null;
				if (t.cancelState === "requested") {
					await q.query("update pim_forge.forge_inbox set status = 'pending' where thread_id = $1 and operation_id = $2", [thread.threadId, item.operationId]);
					return null;
				}
				// An abort clears what waited, so an input that is here after one was sent after it: the thread goes on, with a grant of its own again.
				if (t.cancelState !== "none" && item.kind !== "revive") {
					await store.patch(q, thread.threadId, { cancel_state: "none" });
					revived = true;
				}
				return item;
			});
			if (!next) break;
			if (revived) await this.refresh(thread.threadId);
			// The sandbox is only wanted back (to push or merge what it holds): it is made, and the thread stays as it is.
			if (next.kind === "revive") {
				await store.fenced(thread.threadId, epoch, (q) => q.query("update pim_forge.forge_inbox set status = 'done' where thread_id = $1 and operation_id = $2", [thread.threadId, next.operationId]));
				continue;
			}
			// A rebuild of the environment asked for between turns.
			if (next.kind === "environment") {
				const t = (await store.get(thread.threadId))!;
				const rebuilt = await this.environment(t, epoch, t.placement?.pool ?? this.d.defaultPool ?? "default", true);
				await store.fenced(thread.threadId, epoch, async (q, cur) => {
					if (rebuilt) await store.patch(q, thread.threadId, { provisioning: { ...(cur.provisioning ?? {}), environment: rebuilt } });
					await q.query("update pim_forge.forge_inbox set status = 'done' where thread_id = $1 and operation_id = $2", [thread.threadId, next.operationId]);
					if (rebuilt?.state === "failed") await store.setState(q, thread.threadId, "idle", "environment_failed", rebuilt.error ?? null);
					else if (cur.stateReason === "environment_failed") await store.setState(q, thread.threadId, "idle");
				});
				continue;
			}
			if (!(await this.runTurn(thread.threadId, epoch, next))) return "retry";
			checked = false;
		}
		// Execution is over between turns: release admission now (the next waiter takes it), keep the workspace,
		// files and session retained for the next turn, check or push to reacquire against.
		const after = await store.get(thread.threadId);
		if (after && (after.state === "idle" || after.state === "failed" || after.state === "waiting_input")) await this.releaseExecution(thread.threadId);
		return "done";
	}

	/** Whether the thread has an input to run now. */
	private async hasDueInput(threadId: string): Promise<boolean> {
		return (await this.d.store.db.query(`select 1 from pim_forge.forge_inbox where thread_id = $1 and status = 'pending' and ${DUE} limit 1`, [threadId])).rows.length > 0;
	}

	/**
	 * Makes sure the thread has a sandbox: one that is gone (its host restarted, its volume was lost) is forgotten and made again, restored from the thread's last autosave. A result is returned
	 * when the step must end here (queued, retry, failed); null when the sandbox is there.
	 */
	private async ready(threadId: string, epoch: number): Promise<StepResult | null> {
		const { store, scheduler } = this.d;
		let thread = (await store.get(threadId))!;
		if (thread.workspaceRef && (await this.forgetLostWorkspace(thread, epoch))) thread = (await store.get(threadId))!;
		if (!thread.workspaceRef) return this.provisionWorkspace(thread, epoch);
		// The workspace is retained; execution admission is not. Reacquire it atomically on the persisted
		// placement before anything executes in it: full pool queues the thread (workspace untouched, placement
		// unchanged), and a destination that no longer matches its pool row refuses to run anywhere else.
		const poolId = thread.placement?.pool ?? this.d.defaultPool ?? "default";
		const dest = await scheduler.poolDestination(poolId);
		const claimedComputer = (thread.placement?.computerId as string | undefined) ?? null;
		if (dest?.provider === "outpost" && dest.computerId && (dest.ownerId !== thread.ownerId || (claimedComputer !== null && claimedComputer !== dest.computerId))) {
			await store.fenced(thread.threadId, epoch, (q) => store.failEarly(q, thread.threadId, "provision_failed", `Destination ${poolId} does not match this thread's owner and paired computer; refusing to run anywhere`));
			return "done";
		}
		let admitted;
		try {
			admitted = await scheduler.admit(thread.threadId, poolId, thread.ownerId);
		} catch (error) {
			if (!(error instanceof ForgeError && error.code === "quota")) throw error;
			await store.fenced(thread.threadId, epoch, (q) => store.failEarly(q, thread.threadId, /^\w+/.exec(error.message)?.[0] ?? "compute_quota", error.message));
			return "done";
		}
		if (admitted.kind === "queued") return "queued";
		if (admitted.kind === "unhealthy") {
			await store.fenced(thread.threadId, epoch, (q) => store.setState(q, thread.threadId, "queued", "pool_unhealthy", null));
			return "queued";
		}
		this.wallClock.set(thread.threadId, admitted.wallClockMin);
		await store.clearRetainedSince(store.db, threadId).catch(() => {});
		// A retained workspace whose first preparation never completed (no stamped, validated checkout: an absent, empty or partial repository must not reach a harness) is prepared here through the canonical path, which itself proves readiness from the checkout's marker and HEAD or fails closed. A workspace stamped ready at provisioning resumes exactly as before, edits included.
		if (this.d.prepareWorkspace && thread.workspaceRef && (thread.provisioning as { checkoutReady?: unknown } | null)?.checkoutReady !== true) {
			if (await this.prepareCheckout(thread.threadId, epoch)) return "done";
			const fresh = (await store.get(thread.threadId))!;
			let environment = (fresh.provisioning as { environment?: CodingEnvironment } | null)?.environment;
			if (environment === undefined) {
				const based = await ensureBase(this.dep, store, fresh).catch(() => fresh);
				environment = (await this.environment(based, epoch, thread.placement?.pool ?? this.d.defaultPool ?? "default", false)) ?? undefined;
			}
			await store.fenced(thread.threadId, epoch, async (q, t) => {
				await store.patch(q, thread.threadId, { provisioning: { ...(t.provisioning ?? {}), checkoutReady: true, ...(environment ? { environment } : {}) } });
				if (environment?.state === "failed") await store.setState(q, thread.threadId, "idle", "environment_failed", environment.error ?? null);
			});
		}
		return null;
	}

	/** Makes the checkout in the thread's workspace, tearing it down and failing the thread exactly as a first preparation does when that fails. Null when the checkout is ready. */
	private async prepareCheckout(threadId: string, epoch: number): Promise<StepResult | null> {
		const { store, scheduler } = this.d;
		const fresh = (await store.get(threadId))!;
		try {
			await this.d.prepareWorkspace!(fresh, fresh.workspaceRef);
		} catch (error) {
			const restoreFailed = error instanceof RestoreError;
			// Only tear down the sandbox if the provider supports safe quiescence AND the frozen workspace holds no unsaved user work and no unbacked sensitive/ignored local files.
			let gone = false;
			const exactCompute = fresh.workspaceRef ? this.handleCompute(fresh.workspaceRef) : null;
			if (exactCompute?.quiesce && exactCompute.destroySafe) {
				let quiesce: QuiesceHandle | null = null;
				try {
					quiesce = await exactCompute.quiesce(fresh.workspaceRef);
					const state = await inspectWorkspaceState({ ...this.dep, quiesceToken: quiesce.token }, fresh.workspaceRef, fresh);
					const safeToDestroy =
						state.kind === "empty" ||
						(!state.hasDirtyWork && state.retainedLocalPaths.length === 0 && state.unbackedLocalRefs.length === 0 && state.baseSha !== null && state.headSha === state.baseSha);
					if (safeToDestroy) {
						await exactCompute.destroySafe(fresh.workspaceRef, quiesce);
						gone = true;
						quiesce = null;
					}
				} catch {
					gone = false;
				} finally {
					if (quiesce) await exactCompute.unfreeze?.(fresh.workspaceRef, quiesce).catch(() => {});
				}
			}
			const reason = restoreFailed ? "restore_failed" : "checkout_failed";
			// The detail is the diagnostic's one sentence (stage, repository, device, cause and
			// correlation reference), and the same facts are kept as a thread event below, so
			// they survive the workspace being torn down and can be read after the fact.
			const diagnostic = diagnosticFromError(error, { repo: fresh.repo, threadId, device: destinationOf(fresh) || fresh.workspaceRef?.provider });
			const detail = formatDiagnostic(diagnostic);
			if (restoreFailed) {
				console.error(JSON.stringify({ event: "pim.forge.restore_failed", thread: threadId, reason: error.reason, forensic: error.forensic, error: detail }));
			} else {
				console.error(JSON.stringify({ event: "pim.forge.checkout_failed", thread: threadId, diagnostic }));
			}
			await store.fenced(threadId, epoch, async (q) => {
				await store.patch(q, threadId, gone ? { workspace_ref: null, provisioning: null } : { provisioning: null });
				if (restoreFailed) {
					await store.appendEvent(q, threadId, { kind: "workspace.restore_failed", data: { ...error.forensic, error: detail } });
				} else {
					await store.appendEvent(q, threadId, { kind: "workspace.checkout_failed", data: { ...diagnostic, error: detail } });
				}
				await store.failEarly(q, threadId, reason, detail);
			});
			if (gone) await scheduler.release(threadId, reason);
			else await this.releaseExecution(threadId);
			return "done";
		}
		return null;
	}

	/** Forgets the thread's sandbox when the host no longer has it, and what only lived in it (a CLI's session). True when it was gone. */
	private async forgetLostWorkspace(thread: ThreadRow, epoch: number): Promise<boolean> {
		const handle = thread.workspaceRef as ComputeHandle;
		// A host that can't be asked is not a sandbox that is gone: the turn finds out, and is retried.
		const owner = this.handleCompute(handle);
		const found = owner ? await owner.find(handle.tag ?? computeTag(thread)).catch(() => undefined) : undefined;
		if (found !== null) return false;
		const { store } = this.d;
		await store.fenced(thread.threadId, epoch, async (q) => {
			await store.patch(q, thread.threadId, { workspace_ref: null, provisioning: null });
			await q.query("delete from pim_forge.forge_harness_sessions where thread_id = $1", [thread.threadId]);
			await store.appendEvent(q, thread.threadId, { kind: "workspace.lost", data: { provider: handle.provider } });
		});
		return true;
	}

	/** Places the thread, makes its sandbox and its checkout (restored from the last autosave when there is one), and readies the environment. */
	private async provisionWorkspace(thread: ThreadRow, epoch: number): Promise<StepResult | null> {
		const { store, scheduler } = this.d;
		const provisioner = this.provisioner!;
		// A thread that names no pool takes the first with room by priority, as v1 placed it; one pinned at its start stays on that pool.
		const poolId = thread.placement?.pool ?? (await scheduler.choosePool({ ownerId: thread.ownerId })) ?? this.d.defaultPool ?? "default";
		// The destination is rechecked against the persisted pool row and persisted before any provisioning, credential, git or environment effect,
		// so the provisioner (which routes by placement) can only ever run where admission said this thread belongs.
		const dest = await scheduler.poolDestination(poolId);
		const claimedComputer = (thread.placement?.computerId as string | undefined) ?? null;
		if (dest?.provider === "outpost" && dest.computerId && (dest.ownerId !== thread.ownerId || (claimedComputer !== null && claimedComputer !== dest.computerId))) {
			await store.fenced(thread.threadId, epoch, (q) => store.failEarly(q, thread.threadId, "provision_failed", `Destination ${poolId} does not match this thread's owner and paired computer; refusing to provision anywhere`));
			return "done";
		}
		if (dest) {
			await store.fenced(thread.threadId, epoch, (q, t) => store.patch(q, thread.threadId, { placement: { ...(t.placement ?? {}), pool: poolId, provider: dest.provider, computerId: dest.computerId ?? undefined } }));
			thread = (await store.get(thread.threadId))!;
		}
		// On the person's own outpost there is no hosted admission at all: drop any legacy slot/stretch this thread still carries, then admit() returns without taking one.
		const outpost = !!dest?.enabled && dest.provider === "outpost" && dest.computerId !== null && dest.ownerId === thread.ownerId;
		if (outpost) await scheduler.reconcileOutpost(thread.threadId, poolId, thread.ownerId);
		let admitted;
		try {
			admitted = await scheduler.admit(thread.threadId, poolId, thread.ownerId);
		} catch (error) {
			if (!(error instanceof ForgeError && error.code === "quota")) throw error;
			await store.fenced(thread.threadId, epoch, (q) => store.failEarly(q, thread.threadId, /^\w+/.exec(error.message)?.[0] ?? "compute_quota", error.message));
			return "done";
		}
		if (admitted.kind === "slot") this.wallClock.set(thread.threadId, admitted.wallClockMin);
		if (admitted.kind === "queued") {
			// Where it waits is where it will run when promoted.
			if (thread.placement?.pool !== poolId) await store.fenced(thread.threadId, epoch, (q) => store.patch(q, thread.threadId, { placement: { ...(thread.placement ?? {}), pool: poolId } }));
			return "queued";
		}
		if (admitted.kind === "unhealthy") {
			await store.fenced(thread.threadId, epoch, async (q) => {
				await store.patch(q, thread.threadId, { placement: { ...(thread.placement ?? {}), pool: poolId } });
				await store.setState(q, thread.threadId, "queued", "pool_unhealthy", null);
			});
			return "queued";
		}
		try {
			await provisioner.provision(thread.threadId, epoch);
			if (!outpost) await scheduler.report(poolId, thread.threadId, "success");
		} catch (error) {
			if (error instanceof LeaseLostError) throw error;
			const ambiguous = error instanceof Error && error.name === "AmbiguousCreateError";
			if (!outpost) await scheduler.report(poolId, thread.threadId, ambiguous ? "failure" : error instanceof ForgeError ? "ignored" : "failure");
			// An ambiguous create leaves the thread provisioning: the next step reconciles by tag instead of failing it or creating a second sandbox.
			if (ambiguous) return "retry";
			if (error instanceof ForgeError && error.code === "conflict") {
				// A full host, or a disk that is low: the thread waits where it is (the slot it holds keeps its place in the queue) and the host is asked again after a while.
				const lowDisk = /^low_disk/.test(error.message);
				if (lowDisk || /capacity/i.test(error.message)) {
					await store.fenced(thread.threadId, epoch, async (q, t) => {
						await store.patch(q, thread.threadId, { provisioning: { ...(t.provisioning ?? {}), waitUntil: this.clock() + WAIT_FOR_ROOM_MS } });
						if (lowDisk && t.stateReason !== "low_disk") await store.setState(q, thread.threadId, "provisioning", "low_disk", error.message.slice(0, 500));
					});
				}
				return "retry";
			}
			await store.fenced(thread.threadId, epoch, (q) => store.failEarly(q, thread.threadId, "provision_failed", String(error instanceof Error ? error.message : error).slice(0, 500)));
			await scheduler.release(thread.threadId, "provision_failed");
			return "done";
		} finally {
			this.wallClock.delete(thread.threadId);
		}
		let environment: CodingEnvironment | null = null;
		if (this.d.prepareWorkspace) {
			if (await this.prepareCheckout(thread.threadId, epoch)) return "done";
			const fresh = (await store.get(thread.threadId))!;
			// What the thread started from, and the repository's environment, built once per workspace.
			const based = await ensureBase(this.dep, store, fresh).catch(() => fresh);
			environment = await this.environment(based, epoch, poolId, false);
		}
		const destination = await scheduler.poolDestination(poolId);
		await store.fenced(thread.threadId, epoch, async (q, t) => {
			await store.patch(q, thread.threadId, { placement: { ...(t.placement ?? {}), pool: poolId, ...(destination ? { provider: destination.provider, computerId: destination.computerId ?? undefined } : {}) }, provisioning: { ...(t.provisioning ?? {}), waitUntil: undefined, ...(this.d.prepareWorkspace ? { checkoutReady: true } : {}), ...(environment ? { environment } : {}) } });
			// A thread brought back only for a push or a merge goes back to the state it was in, unless the person has sent it something since.
			const back = await q.query<Row>("select payload -> 'restore' as restore from pim_forge.forge_inbox r where thread_id = $1 and kind = 'revive' and status in ('pending', 'taken') and not exists (select 1 from pim_forge.forge_inbox o where o.thread_id = r.thread_id and o.kind <> 'revive' and o.status = 'pending') order by seq limit 1", [thread.threadId]);
			const restore = back.rows[0]?.restore as { state: "failed" | "waiting_input"; reason: string | null; detail: string | null } | null | undefined;
			if (environment?.state === "failed") await store.setState(q, thread.threadId, "idle", "environment_failed", environment.error ?? null);
			else if (restore && (restore.state === "failed" || restore.state === "waiting_input")) await store.setState(q, thread.threadId, restore.state, restore.reason, restore.detail);
			else await store.setState(q, thread.threadId, "idle");
		});
		return null;
	}

	/**
	 * Gives a live sandbox a fresh host-authorized git grant (before turns, periodically during long turns, and before autopush).
	 * Serialized via a per-thread tail-chained promise queue so overlapping mandatory refreshes execute strictly one at a time,
	 * periodic ticks skip while any refresh is active or queued, and callers can drain the full queue cleanly. Re-checks
	 * archived/cancelled state before each run and logs failures redacted without blocking subsequent queued callers.
	 */
	private async refresh(threadId: string, o: { skipIfInFlight?: boolean } = {}): Promise<void> {
		if (!this.d.refreshCredentials) return;
		const prev = this.refreshInFlight.get(threadId);
		if (prev && o.skipIfInFlight) return;
		// Chain synchronously before any await so concurrent mandatory callers form a strict FIFO queue.
		const run = (prev ?? Promise.resolve()).then(async () => {
			try {
				const t = await this.d.store.get(threadId);
				if (!t?.workspaceRef || t.state === "archived" || t.archivedAt || t.cancelState !== "none") return;
				await this.d.refreshCredentials!(t, t.workspaceRef);
			} catch (error) {
				console.warn(JSON.stringify({ event: "pim.forge.credential_refresh_failed", thread: threadId, error: redactError(error) }));
			}
		});
		this.refreshInFlight.set(threadId, run);
		try {
			await run;
		} finally {
			if (this.refreshInFlight.get(threadId) === run) this.refreshInFlight.delete(threadId);
		}
	}

	/** Drains every active and queued refresh for `threadId`, looping if new work queues while waiting. */
	private async drainRefresh(threadId: string): Promise<void> {
		for (;;) {
			const pending = this.refreshInFlight.get(threadId);
			if (!pending) return;
			await pending.catch(() => {});
		}
	}

	/**
	 * Readies the thread's environment (`environment.ts`): the repository's toolchains, dependencies and setup script, built in this thread's sandbox. The record is kept on the thread as it goes, so the page follows it. A step that fails is recorded and the thread goes on, as in v1. Null when the
	 * host gives no workspace to read the repository through.
	 */
	private async environment(t: ThreadRow, epoch: number, poolId: string, rebuild: boolean): Promise<CodingEnvironment | null> {
		const { store } = this.d;
		const compute = this.d.compute!;
		// A host whose workspace is no more than files (a local process sandbox) runs the setup script alone.
		if (typeof (await compute.workspace?.(t.workspaceRef as ComputeHandle).catch(() => undefined))?.exec !== "function") return this.execSetup(t, epoch);
		const handle = t.workspaceRef as ComputeHandle;
		const name = repoName(t.repo);
		const saved = name ? ((await store.db.query<Row>("select setup_script from pim_forge.forge_repo_settings where owner_id = $1 and repo = $2", [t.ownerId, name])).rows[0]?.setup_script as string | undefined) : undefined;
		const save = (env: CodingEnvironment) => store.fenced(t.threadId, epoch, (q, cur) => store.patch(q, t.threadId, { provisioning: { ...(cur.provisioning ?? {}), environment: env } }));
		try {
			return await prepareEnvironment(
				{
					compute,
					repoDir: await repoDirOf(compute, handle, this.d.repoDir),
					clock: this.clock,
					setting: saved?.trim() ? saved : null,
					pool: poolId,
					image: this.d.image,
					event: (kind, data) => store.fenced(t.threadId, epoch, (q) => store.appendEvent(q, t.threadId, { kind, data })).then(() => undefined),
					save,
					handle: () => handle,
				},
				t,
				{ rebuild, current: ((t.provisioning as { environment?: CodingEnvironment } | null)?.environment as CodingEnvironment | undefined) ?? NO_ENVIRONMENT },
			);
		} catch (error) {
			if (error instanceof LeaseLostError || error instanceof EnvironmentStopped) throw error;
			const message = String(error instanceof Error ? error.message : error).slice(0, 500);
			const failed = { ...NO_ENVIRONMENT, state: "failed", error: message, preparedAt: this.clock() } as CodingEnvironment;
			await save(failed).catch(() => {});
			return failed;
		}
	}

	/**
	 * The repository's setup script alone, for a sandbox host that gives no workspace to read the repository through (a local process sandbox): the person's setting for the repository, else the
	 * repository's own `.pim/setup.sh`. A script that fails is recorded and shown, and the thread goes on, as in v1. Null when there is no script to run.
	 */
	private async execSetup(t: ThreadRow, epoch: number): Promise<CodingEnvironment | null> {
		const { store } = this.d;
		const handle = t.workspaceRef as ComputeHandle;
		const name = repoName(t.repo);
		const saved = name ? ((await store.db.query<Row>("select setup_script from pim_forge.forge_repo_settings where owner_id = $1 and repo = $2", [t.ownerId, name])).rows[0]?.setup_script as string | undefined) : undefined;
		let script = saved?.trim() ? saved : null;
		const cwd = await repoDirOf(this.d.compute!, handle, this.d.repoDir);
		if (!script && (await this.d.compute!.exec(handle, ["test", "-f", ".pim/setup.sh"], { cwd }).catch(() => ({ code: 1 }))).code === 0) script = "bash .pim/setup.sh";
		if (!script) return null;
		const started = this.clock();
		const r = await this.d.compute!.exec(handle, ["bash", "-c", script], { cwd, env: { ...SETUP_ENV }, timeoutMs: SETUP_TIMEOUT_MS }).catch((error) => ({ code: null as number | null, stdout: "", stderr: String(error instanceof Error ? error.message : error), timedOut: false }));
		const setupMs = this.clock() - started;
		const ok = r.code === 0 && !r.timedOut;
		const tail = `${r.stdout}${r.stderr}`.replace(/pimgit_[\w.-]+/g, "[redacted]").slice(-600).trim();
		const error = ok ? undefined : `The setup script ${r.timedOut ? `didn't finish in ${Math.round(SETUP_TIMEOUT_MS / 60_000)} minutes` : r.code === null ? "couldn't run" : `exited with code ${r.code}`}${tail ? `: ${tail}` : ""}`.slice(0, 700);
		await store.fenced(t.threadId, epoch, (q) => store.appendEvent(q, t.threadId, { kind: ok ? "environment.ready" : "environment.failed", data: { setupMs, ...(error ? { error } : {}) } }));
		return { ...NO_ENVIRONMENT, state: ok ? "cached" : "failed", readyFrom: ok ? "setup" : null, setupMs, preparedAt: this.clock(), ...(error ? { error } : {}) };
	}

	/** A run left `running` by a worker that died: it settles as interrupted, and resumes (bounded) without a turn_ended. */
	private async recover(threadId: string, epoch: number): Promise<void> {
		const t0 = (await this.d.store.get(threadId))!;
		// Outside the transaction: stopping a CLI writes its run's record, which a held row lock would block.
		const lost = (await this.d.store.db.query<Row>("select operation_id, record from pim_forge.forge_harness_runs where thread_id = $1 and status = 'running'", [threadId])).rows;
		for (const run of lost) await this.d.turns[t0.harness]?.recover?.({ threadId, operationId: run.operation_id, record: run.record, workspace: t0.workspaceRef }).catch(() => {});
		await this.d.store.fenced(threadId, epoch, async (q, t) => {
			for (const run of lost) await this.settle(q, t, run.operation_id, { outcome: "interrupted", detail: "interrupted_by_restart" });
		});
	}

	/** Runs one input as a turn; false when the turn couldn't start (the person's login is busy) and the input waits. */
	private async runTurn(threadId: string, epoch: number, item: { operationId: string; kind: string; payload: any }): Promise<boolean> {
		const { store } = this.d;
		const prep = await store.fenced(threadId, epoch, async (q, t) => {
			const done = (await q.query<Row>("select status from pim_forge.forge_harness_runs where thread_id = $1 and operation_id = $2", [threadId, item.operationId])).rows[0];
			if (done && done.status !== "interrupted") return null;
			if (t.budgetUsd !== null && t.spentUsd >= t.budgetUsd) {
				await store.failEarly(q, threadId, "budget", `Spent $${t.spentUsd} of $${t.budgetUsd}`, item.operationId);
				await store.appendEvent(q, threadId, { kind: "app.budget_stop", data: { spentUsd: t.spentUsd, budgetUsd: t.budgetUsd } });
				return null;
			}
			await q.query("insert into pim_forge.forge_harness_runs (thread_id, operation_id, harness, status) values ($1,$2,$3,'running') on conflict (thread_id, operation_id) do update set status = 'running', ended_at = null", [threadId, item.operationId, t.harness]);
			const session = (await q.query<Row>("select session_id from pim_forge.forge_harness_sessions where thread_id = $1 and harness = $2", [threadId, t.harness])).rows[0];
			await store.setState(q, threadId, "running");
			await store.appendEvent(q, threadId, { kind: "thread.turn_started", data: { operationId: item.operationId, harness: t.harness } });
			// An input that is tried again (the harness was busy, or the thread failed before its turn and was continued) reaches here once for each try; its message is written once, under a cursor of its own.
			if (item.payload?.prompt && !item.operationId.startsWith("resume-") && !item.operationId.startsWith("retry-")) await store.appendEvent(q, threadId, { kind: "message", role: "user", sourceCursor: `user:${item.operationId}`, data: { text: item.payload.prompt, operationId: item.operationId } });
			// The turn has the steer's words now: its queued row in the transcript gives way to the user message above (or, for a retried steer, to this record alone).
			if (item.kind === "steer" && item.payload?.prompt) await store.appendEvent(q, threadId, { kind: "steer.delivered", sourceCursor: `steer-delivered:${item.operationId}`, data: { operationId: item.operationId, text: item.payload.prompt } });
			return { thread: t, sessionId: (session?.session_id as string | undefined) ?? null };
		});
		if (!prep) return true;
		await this.d.scheduler.markBusy(threadId);
		// Refresh the sandbox's short-lived git grant before every normal turn (not only post-abort), so a workspace reused past the 1-hour token TTL starts with a valid grant.
		await this.refresh(threadId);
		const port = this.d.turns[prep.thread.harness];
		const abort = new AbortController();
		const live = { controller: abort, interrupted: false };
		this.turns.set(threadId, live);
		// A person's abort or archive, and a steer that interrupts, are written by another process: they are looked for while the turn runs (and `cancel` is told at once when it is this worker's).
		const watch = setInterval(() => void this.watch(threadId, live).catch(() => {}), this.d.watchMs ?? 1000);
		// Periodically renew the sandbox's short-lived git grant on the host side during long-running turns so pushes past 1 hour stay authorized while keeping short expiry and immediate revocation intact.
		const refreshMs = this.d.credentialRefreshMs ?? DEFAULT_CREDENTIAL_REFRESH_MS;
		const credRefresh =
			this.d.refreshCredentials && refreshMs > 0
				? setInterval(() => {
						if (!abort.signal.aborted) void this.refresh(threadId, { skipIfInFlight: true });
					}, refreshMs)
				: null;
		let result: TurnResult;
		try {
			if (!port) throw new CapabilityUnavailableError("coding:runner", `no turn runner for ${prep.thread.harness}`);
			const prompt = item.payload?.prompt ?? "Continue.";
			const continuation = item.kind === "resume" || item.kind === "retry";
			result = await port.run({ threadId, operationId: item.operationId, prompt: prep.sessionId === null ? await this.recap(prep.thread, prompt) : continuation ? await this.continuation(prep.thread, prompt) : prompt, sessionId: prep.sessionId, resume: prep.sessionId !== null, maxBudgetUsd: prep.thread.budgetUsd === null ? null : Math.max(0, prep.thread.budgetUsd - prep.thread.spentUsd), workspace: prep.thread.workspaceRef, epoch, signal: abort.signal, emit: (e) => store.fenced(threadId, epoch, (q) => store.appendEvent(q, threadId, e)), recordTest: (r) => store.fenced(threadId, epoch, async (q) => void (await q.query("insert into pim_forge.forge_test_runs (thread_id, seq, command, exit_code, output) select $1, coalesce(max(seq), 0) + 1, $2, $3, $4 from pim_forge.forge_test_runs where thread_id = $1", [threadId, r.command, r.exitCode, r.output.slice(-20_000)]))), steers: this.steers(threadId, epoch) });
		} catch (error) {
			result = { outcome: "failed", detail: String(error instanceof Error ? error.message : error).slice(0, 500) };
		} finally {
			clearInterval(watch);
			if (credRefresh) clearInterval(credRefresh);
			this.turns.delete(threadId);
			await this.drainRefresh(threadId);
		}
		if (result.outcome === "busy") {
			await store.fenced(threadId, epoch, async (q, t) => {
				await q.query("delete from pim_forge.forge_harness_runs where thread_id = $1 and operation_id = $2", [threadId, item.operationId]);
				await q.query("update pim_forge.forge_inbox set status = 'pending' where thread_id = $1 and operation_id = $2", [threadId, item.operationId]);
				await store.setState(q, threadId, "idle", "harness_busy", result.detail ?? null);
				void t;
			});
			return false;
		}
		// The work the turn left is committed as a checkpoint, saved, and pushed to the thread's own branch, whatever the turn's end (the person's abort too).
		await this.keepWork(threadId, epoch, item.operationId, result);
		await store.fenced(threadId, epoch, (q, t) => this.settle(q, t, item.operationId, result, { steered: live.interrupted }));
		return true;
	}

	/** Looks at the thread while its turn runs: an abort stops the turn, and so does a steer that asks to interrupt it (the steer then starts the next turn). */
	private async watch(threadId: string, live: { controller: AbortController; interrupted: boolean }): Promise<void> {
		const r = (await this.d.store.db.query<Row>("select t.cancel_state, (select count(*) from pim_forge.forge_inbox i where i.thread_id = t.thread_id and i.status = 'pending' and i.payload ->> 'interrupt' = 'true') as interrupts from pim_forge.forge_threads t where t.thread_id = $1", [threadId])).rows[0];
		if (!r || live.controller.signal.aborted) return;
		if (r.cancel_state !== "none") live.controller.abort();
		else if (Number(r.interrupts) > 0) {
			live.interrupted = true;
			live.controller.abort();
		}
	}

	/** The steers that join a running turn instead of waiting for the next one (for a harness that takes them mid-turn): each is read, and marked sent once the turn has it. */
	private steers(threadId: string, epoch: number): NonNullable<TurnRequest["steers"]> {
		const { store } = this.d;
		return {
			next: async () => (await store.db.query<Row>(`select operation_id, payload from pim_forge.forge_inbox where thread_id = $1 and status = 'pending' and kind = 'steer' and coalesce(payload ->> 'interrupt', '') <> 'true' and ${DUE} order by seq`, [threadId])).rows.map((r) => ({ operationId: r.operation_id as string, text: String(r.payload?.prompt ?? "") })),
			sent: (operationId, text) =>
				store.fenced(threadId, epoch, async (q) => {
					await q.query("update pim_forge.forge_inbox set status = 'done' where thread_id = $1 and operation_id = $2", [threadId, operationId]);
					await store.appendEvent(q, threadId, { kind: "message", role: "user", data: { text, operationId, steeredMidTurn: true } });
					await store.appendEvent(q, threadId, { kind: "steer.delivered", sourceCursor: `steer-delivered:${operationId}`, data: { operationId, text, via: "mid-turn" } });
				}),
		};
	}

	/**
	 * The prompt a continuation turn is told, so the original request and its restrictions survive a retry, a resumed session that turns out to be new, or a lost session: the task, earlier instructions from the person and what the harness last said come first as history, and the current prompt comes last, where it wins over every earlier instruction it conflicts with (a generic "continue" is no request and carries no precedence of its own). Pending steers are not here: still in the inbox, they run as their own turns. A thread's first turn gets its prompt untouched. Every query is bounded in SQL, however long the thread's transcript is.
	 */
	private async continuationContext(t: ThreadRow, prompt: string, lostSession: boolean): Promise<string> {
		const clip = (text: string, head: number, tail: number) => (text.length > head + tail ? `${text.slice(0, head)}\n…\n${text.slice(-tail)}` : text);
		const db = this.d.store.db;
		const recent = ((await db.query<Row>("select data ->> 'text' as text from pim_forge.forge_events where thread_id = $1 and kind = 'message' and role = 'user' and coalesce(data ->> 'text', '') <> '' order by seq desc limit 6", [t.threadId])).rows as { text: string }[])
			.map((r) => r.text.trim())
			.reverse()
			.filter((text) => text !== "" && text !== t.task.trim() && text !== prompt.trim());
		const saidText = (((await db.query<Row>("select data ->> 'text' as text from pim_forge.forge_events where thread_id = $1 and kind = 'message' and role = 'assistant' and coalesce(data ->> 'text', '') <> '' order by seq desc limit 1", [t.threadId])).rows[0] as { text?: string } | undefined)?.text ?? "").trim();
		// A first turn has said nothing, has no instruction beyond the task itself, and is the only turn started so far.
		const starts = Number(((await db.query<Row>("select count(*)::int as n from pim_forge.forge_events where thread_id = $1 and kind = 'thread.turn_started'", [t.threadId])).rows[0] as { n: number }).n);
		if (!saidText && recent.length === 0 && starts < 2) return prompt;
		const generic = prompt === "Continue where you left off." || prompt === "Continue.";
		return [
			...(lostSession ? ["Your earlier session was lost with the workspace, so this is a new one; the repository holds your work as it was last saved."] : []),
			"The task you were given:",
			clip(t.task, 2400, 1200),
			...(recent.length ? ["Earlier instructions from the person, before the current one below, newest last; the current instruction at the end wins where it conflicts with the task or these:", ...recent.map((text) => `- ${clip(text, 900, 500)}`)] : []),
			...(saidText ? ["What you last said:", clip(saidText, 1200, 700)] : []),
			"Continue from the repository state as it stands; do not redo work it already reflects.",
			...(generic ? [prompt] : ["The person's current instruction:", prompt]),
		].join("\n\n");
	}

	/**
	 * What a CLI that starts a session anew is told, when its earlier session went with its sandbox (a thread's sandbox is given back when it has been idle): the task, earlier instructions and what it last said, as v1 told a lost session — including when it never got to say anything, where the bare prompt alone would lose the task — with the current instruction last.
	 * The first turn of a thread, and a harness that holds its own state (pi), get the prompt as it is.
	 */
	private async recap(t: ThreadRow, prompt: string): Promise<string> {
		if (capabilitiesOf(t.harness).family !== "sandbox-cli") return prompt;
		return this.continuationContext(t, prompt, true);
	}

	/** What a resumed or retried turn is told when a session is stored for it: the generic continuation on its own loses every restriction that lived only in the original prompt if the resumed session turns out to be new, so the same context travels with it, current prompt last. Pi holds its own state and needs none of this. */
	private async continuation(t: ThreadRow, prompt: string): Promise<string> {
		if (capabilitiesOf(t.harness).family !== "sandbox-cli") return prompt;
		return this.continuationContext(t, prompt, false);
	}

	/** Commits finished turn work as a checkpoint, durably backs up the checkout (including dirty/untracked work even when a turn fails or is interrupted), and pushes the thread's branch. Backup failures are recorded visibly (never silently swallowed) so reap will refuse to destroy the workspace. */
	private async keepWork(threadId: string, epoch: number, operationId: string, result: TurnResult): Promise<void> {
		const { store } = this.d;
		if (!this.d.compute) return;
		const t = await store.get(threadId);
		if (!t?.workspaceRef) return;
		let now = t;
		if (result.outcome !== "interrupted") {
			try {
				const made = await checkpointWorkspace(this.dep, await ensureBase(this.dep, store, t), operationId);
				if (made) await store.fenced(threadId, epoch, (q) => store.appendEvent(q, threadId, { kind: "thread.checkpoint", data: { operationId, seq: made.seq, sha: made.sha, message: made.message } }));
				now = (await store.get(threadId)) ?? t;
			} catch (error) {
				if (error instanceof LeaseLostError) return;
				console.warn(JSON.stringify({ event: "pim.forge.checkpoint_failed", thread: threadId, error: redactError(error) }));
			}
		}
		try {
			await autosaveWorkspace({ ...this.dep, objects: this.d.objects, clock: this.clock }, now, {
				persist: (write) => store.fenced(threadId, epoch, async (q) => write(q)),
			});
			await this.clearAutosaveFailure(threadId, epoch).catch(() => {});
		} catch (error) {
			if (error instanceof LeaseLostError) return;
			await this.recordAutosaveFailure(threadId, epoch, "turn_end", error);
		}
		if (this.d.autopush && result.outcome !== "interrupted" && result.outcome !== "login_required" && now.cancelState === "none") {
			try {
				await this.autopush(now, epoch);
			} catch (error) {
				if (error instanceof LeaseLostError) return;
				console.warn(JSON.stringify({ event: "pim.forge.autopush_error", thread: threadId, error: redactError(error) }));
			}
		}
	}

	/** `git push origin HEAD:refs/heads/<branch>` in the sandbox, through the git broker (which allows only the thread's own branch and never a force), when HEAD is on that branch past its base and not yet pushed. Refreshes the host-authorized git grant first; a failure is surfaced and never substitutes for durable backup. */
	private async autopush(t: ThreadRow, epoch: number): Promise<void> {
		const { store } = this.d;
		if (!t.workspaceRef || !t.branch || !capabilitiesOf(t.harness).forgePush) return;
		const handle = t.workspaceRef as ComputeHandle;
		const branch = (await gitIn(this.dep, handle, ["symbolic-ref", "--short", "-q", "HEAD"])).stdout.trim();
		if (branch !== t.branch) return;
		const head = (await gitIn(this.dep, handle, ["rev-parse", "HEAD"])).stdout.trim();
		if (!head || head === t.lastPushedSha || head === t.baseSha) return;
		// Ensure a fresh short-lived git token before autopush, even after a >1-hour turn.
		await this.refresh(t.threadId);
		const pushed = await gitIn(this.dep, handle, ["push", "origin", `HEAD:refs/heads/${t.branch}`], 5 * 60_000);
		await store.fenced(t.threadId, epoch, async (q) => {
			if (pushed.code === 0) {
				await store.patch(q, t.threadId, { last_pushed_sha: head });
				await store.appendEvent(q, t.threadId, { kind: "thread.pushed", data: { branch: t.branch, sha: head, automatic: true } });
			} else {
				const error = redactError(`${pushed.stderr}${pushed.stdout}`).trim();
				await store.appendEvent(q, t.threadId, { kind: "thread.autopush_failed", data: { branch: t.branch, sha: head, error } });
			}
		});
	}

	/** Settles a run and moves the thread, in the caller's fenced transaction. An interrupted run never ends the turn: it queues a bounded resume. */
	private async settle(q: Queryable, t: ThreadRow, operationId: string, r: TurnResult, o: { steered?: boolean } = {}): Promise<void> {
		const { store } = this.d;
		const root = rootOperation(operationId);
		const cancelled = t.cancelState !== "none";
		// A steer that asked to interrupt stopped the turn: it ends here without a word to the chat, and the steer's own turn is next.
		const steered = o.steered === true && !cancelled;
		const status = cancelled || steered ? "cancelled" : r.outcome === "completed" ? "completed" : r.outcome === "interrupted" || r.outcome === "session_limit" ? "interrupted" : "failed";
		await q.query("update pim_forge.forge_harness_runs set status = $3, ended_at = now() where thread_id = $1 and operation_id = $2", [t.threadId, operationId, status]);
		if (r.sessionId) await q.query("insert into pim_forge.forge_harness_sessions (thread_id, harness, session_id, cost_usd, usage) values ($1,$2,$3,coalesce($4::numeric, 0),$5) on conflict (thread_id, harness) do update set session_id = $3, cost_usd = case when $4::numeric is null then pim_forge.forge_harness_sessions.cost_usd else $4 end, usage = coalesce($5, pim_forge.forge_harness_sessions.usage), updated_at = now()", [t.threadId, t.harness, r.sessionId, r.sessionCostUsd ?? null, r.sessionUsage ?? null]);
		// What the turn consumed of the subscription, from the readings around it: another of the person's turns on the same harness whose run overlapped this one's window makes the growth shared, never wholly this turn's. The later reading becomes the person's cached one for the harness.
		const quotaBefore = r.quotaBefore ?? null;
		const quotaAfter = r.quotaAfter ?? null;
		let delta = null as ReturnType<typeof quotaDelta>;
		if (quotaAfter) {
			const mine = (await q.query<Row>("select started_at, ended_at from pim_forge.forge_harness_runs where thread_id = $1 and operation_id = $2", [t.threadId, operationId])).rows[0];
			const overlap = mine
				? (
						await q.query<Row>(
							"select 1 from pim_forge.forge_harness_runs r join pim_forge.forge_threads th on th.thread_id = r.thread_id where th.owner_id = $1 and r.harness = $2 and r.operation_id <> $3 and r.thread_id <> $4 and r.started_at < $5 and (r.ended_at is null or r.ended_at > $6) limit 1",
							[t.ownerId, t.harness, operationId, t.threadId, mine.ended_at ?? new Date(), mine.started_at],
						)
					).rows.length > 0
				: false;
			delta = quotaDelta(quotaBefore, quotaAfter, overlap);
			await upsertHarnessQuota(q, t.ownerId, quotaAfter);
		}
		if (r.costUsd || r.tokensIn || r.tokensOut || quotaAfter)
			await store.appendEvent(q, t.threadId, {
				kind: "model_call",
				costUsd: r.costUsd,
				tokensIn: r.tokensIn,
				tokensOut: r.tokensOut,
				data: { operationId, via: "harness", harness: t.harness, ...(quotaBefore ? { quotaBefore } : {}), ...(quotaAfter ? { quotaAfter } : {}), ...(delta ? { quotaDelta: delta, sharedOverlap: delta.sharedOverlap } : {}) },
			});
		if (r.text) {
			const { text, replies } = splitSuggestedReplies(r.text);
			await store.appendEvent(q, t.threadId, { kind: "message", role: "assistant", data: { text, operationId, ...(replies.length ? { suggestedReplies: replies } : {}) } });
		}
		await q.query("delete from pim_forge.forge_stall_episodes where source = $1", [t.threadId]);
		// If the thread was archived while the turn was finishing, never un-archive it back to idle/failed; leave it archived for `reapArchived` to back up and tear down cleanly.
		if (t.state === "archived") {
			if (cancelled) await store.patch(q, t.threadId, { cancel_state: "cancelled" });
			return;
		}
		const wake = (outcome: "completed" | "failed", summary?: string | null) => store.emitCompletionWake(q, t, root, outcome, summary);
		if (steered) {
			await store.appendEvent(q, t.threadId, { kind: "thread.turn_ended", data: { operationId: root, outcome: "cancelled", reason: "steered" } });
			await store.setState(q, t.threadId, "idle");
			return;
		}
		if (cancelled) {
			await store.setState(q, t.threadId, "idle", "aborted");
			await store.patch(q, t.threadId, { cancel_state: "cancelled" });
			return;
		}
		if (r.outcome === "interrupted" || r.outcome === "session_limit") {
			const session = r.outcome === "session_limit";
			const interrupts = t.consecutiveInterrupts + 1;
			let restarts = 0;
			if (session) {
				restarts = Number((await q.query<Row>("update pim_forge.forge_harness_sessions set restarts = case when $3 then 0 else restarts + 1 end where thread_id = $1 and harness = $2 returning restarts", [t.threadId, t.harness, r.progress === true])).rows[0]?.restarts ?? 0);
			}
			const loop = session && restarts > MAX_SESSION_RESTARTS;
			if (interrupts > MAX_RESUMES || loop) {
				await store.patch(q, t.threadId, { consecutive_interrupts: interrupts });
				await store.setState(q, t.threadId, "failed", loop ? "session_limit" : "lost", loop ? `The sandbox's session reached its time limit ${MAX_SESSION_RESTARTS + 1} times in a row without the thread committing anything new` : `The sandbox was lost ${MAX_RESUMES} times in a row. Last: ${r.detail ?? "interrupted"}`.slice(0, 500));
				await wake("failed", loop ? "session_limit" : "lost");
				return;
			}
			await store.patch(q, t.threadId, { consecutive_interrupts: interrupts });
			await store.enqueueInbox(q, t.threadId, `resume-${root}-${interrupts}`, "resume", { prompt: "Continue where you left off.", reason: r.detail ?? "interrupted" });
			await store.setState(q, t.threadId, "running", "resuming", r.detail ?? "interrupted");
			return;
		}
		await store.patch(q, t.threadId, { consecutive_interrupts: 0 });
		if (r.outcome === "completed") {
			await store.appendEvent(q, t.threadId, { kind: "thread.turn_ended", data: { operationId: root, outcome: "completed" } });
			const spent = t.spentUsd + (r.costUsd ?? 0);
			if (t.budgetUsd !== null && spent >= t.budgetUsd) await store.setState(q, t.threadId, "failed", "budget", `Spent $${spent} of $${t.budgetUsd}`);
			else await store.setState(q, t.threadId, "idle");
			await wake("completed");
		} else if (r.outcome === "login_required") {
			await store.setState(q, t.threadId, "waiting_input", "login_required", r.detail ?? null);
			await wake("failed", "login_required");
		} else {
			// Provider trouble, a rate limit, a dropped connection: the turn is tried again after a wait (once; a rate limit more often) before it counts as failed.
			const plan = r.outcome === "failed" && !(t.budgetUsd !== null && t.spentUsd + (r.costUsd ?? 0) >= t.budgetUsd) ? retryPlan(operationId, r.detail, this.d.retryDelayMs) : null;
			if (plan) {
				const retryAt = Math.ceil(Date.now() + Math.max(0, Math.trunc(plan.delayMs)));
				await store.enqueueInbox(q, t.threadId, `retry-${root}-${plan.attempt}`, "retry", { prompt: "Continue where you left off.", notBefore: retryAt });
				await store.appendEvent(q, t.threadId, { kind: "thread.retrying", data: { operationId, error: (r.detail ?? "error").slice(0, 500), retryAt, attempt: plan.attempt } });
				await store.setState(q, t.threadId, "idle", "retrying", (r.detail ?? "error").slice(0, 500));
				return;
			}
			await store.appendEvent(q, t.threadId, { kind: "thread.turn_ended", data: { operationId: root, outcome: r.outcome } });
			await store.setState(q, t.threadId, "failed", r.outcome === "budget" ? "budget" : "error", r.detail ?? null);
			await wake("failed", r.outcome === "budget" ? "budget" : (r.detail ?? "error"));
		}
	}

	// ---------------------------------------------------------------- Family C: Amp

	private async stepOrb(thread: ThreadRow, epoch: number): Promise<StepResult> {
		const { store } = this.d;
		// A retired workspace-Amp row stays readable and is never stepped again.
		if (thread.workspaceRef && !thread.orb) {
			await store.fenced(thread.threadId, epoch, (q) => store.setState(q, thread.threadId, "failed", "legacy_amp_workspace", LEGACY_AMP_WORKSPACE_MESSAGE));
			return "done";
		}
		const client = await this.d.orbs(thread);
		if (!client) {
			await store.fenced(thread.threadId, epoch, (q) => store.failEarly(q, thread.threadId, "no_backend", "No Amp credential is configured"));
			return "done";
		}
		if (!thread.orb) return this.startOrb(thread, epoch, client);
		return this.syncOrb(thread, epoch, client);
	}

	/** Records the provisioning intent first, then starts through the client's idempotency key, then persists the orb handle before doing anything else. */
	private async startOrb(thread: ThreadRow, epoch: number, client: OrbClient): Promise<StepResult> {
		const { store } = this.d;
		const key = `forge:${thread.threadId}:${thread.startOperation}`;
		// The branches the git host has before the thread starts, taken once, before the intent is recorded: they are not the thread's to follow (`refuseOrbBranch`). Null when the host can't be read.
		const prior = thread.provisioning as { key?: string; baseline?: string[] | null } | null;
		const baseline = prior?.key === key && prior.baseline !== undefined ? prior.baseline : await this.branchesNow(thread);
		await store.fenced(thread.threadId, epoch, async (q, t) => {
			if (!t.provisioning || t.provisioning.key !== key) await store.patch(q, thread.threadId, { provisioning: { kind: "orb", client: client.id, key, phase: "intent", at: this.clock(), baseline } });
		});
		let handle;
		try {
			const profile = thread.profile;
			const model = typeof profile?.model === "string" ? profile.model.trim() : "";
			const provider = [profile?.providerId, profile?.provider].find((value) => typeof value === "string" && value.trim())?.trim();
			const mode = model && provider && !model.includes("/") ? `${provider}/${model}` : model || null;
			const effort = typeof profile?.effort === "string" ? profile.effort.trim() || null : null;
			handle = await client.start({ project: thread.repo, prompt: thread.task, mode, effort, title: null, idempotencyKey: key });
		} catch (error) {
			if (error instanceof OrbError && error.code === "orb_start_uncertain") {
				// The cloud may have created a thread and Amp can't be asked by key: a person checks Amp, and Forge never starts a second.
				await store.fenced(thread.threadId, epoch, async (q) => {
					await store.patch(q, thread.threadId, { provisioning: { kind: "orb", client: client.id, key, phase: "uncertain", at: this.clock() } });
					await store.setState(q, thread.threadId, "waiting_input", "orb_start_uncertain", "Pim can't tell whether Amp started this thread; check Amp's thread list before starting another");
				});
				return "done";
			}
			if (error instanceof OrbUnreachableError) {
				// The start may have happened: stay provisioning and retry with the same key, which the client answers with the same thread.
				await store.fenced(thread.threadId, epoch, (q) => store.patch(q, thread.threadId, { provisioning: { kind: "orb", client: client.id, key, phase: "uncertain", at: this.clock() } }));
				return "retry";
			}
			await store.fenced(thread.threadId, epoch, (q) => store.failEarly(q, thread.threadId, error instanceof OrbError ? error.code : "error", String(error instanceof Error ? error.message : error).slice(0, 500)));
			return "done";
		}
		await store.fenced(thread.threadId, epoch, async (q) => {
			await store.patch(q, thread.threadId, { orb: { threadId: handle.threadId, url: handle.url, client: client.id, turn: thread.startOperation, ...(baseline ? { baseline } : {}) }, provisioning: { kind: "orb", client: client.id, key, phase: "ready", at: this.clock() } });
			await store.setState(q, thread.threadId, "running");
			await store.appendEvent(q, thread.threadId, { kind: "thread.turn_started", data: { operationId: thread.startOperation, provider: client.id, orb: handle.threadId } });
			await q.query("insert into pim_forge.forge_inbox (thread_id, operation_id, kind, payload, status) values ($1,$2,'start','{}','done') on conflict do nothing", [thread.threadId, thread.startOperation]);
		});
		return "done";
	}

	/** The names of the repository's branches on the git host now, or null when it can't be read (capped, so a repository with thousands of branches costs the row little). */
	private async branchesNow(thread: ThreadRow): Promise<string[] | null> {
		try {
			const branches = await this.d.git?.branches?.(thread.repo);
			return branches ? [...branches.keys()].slice(0, 5000) : null;
		} catch {
			return null;
		}
	}

	/** Adoption and polling: reads the remote thread as it is. Nothing here starts, or re-sends the prompt of, a session. */
	private async syncOrb(thread: ThreadRow, epoch: number, client: OrbClient): Promise<StepResult> {
		const { store } = this.d;
		const orb = thread.orb!;
		const delivered = await this.deliverSteers(thread, epoch, client);
		if (delivered) return delivered;
		let status;
		let messages: readonly OrbMessage[] = [];
		try {
			status = await client.state(orb.threadId);
			const last = (await store.db.query<Row>("select source_cursor from pim_forge.forge_events where thread_id = $1 and source_cursor like 'orb:%' order by seq desc limit 1", [thread.threadId])).rows[0]?.source_cursor as string | undefined;
			let after = last?.slice(4);
			for (;;) {
				const page = await client.messages(orb.threadId, after ? { after } : {});
				if (!page.length) break;
				messages = [...messages, ...page];
				after = page.at(-1)!.id;
			}
		} catch (error) {
			if (error instanceof OrbLostError) {
				await store.fenced(thread.threadId, epoch, async (q) => {
					await store.setState(q, thread.threadId, "failed", "orb_lost", "The Amp thread no longer exists");
					await store.emitCompletionWake(q, thread, orb.turn ?? thread.startOperation, "failed", "orb_lost");
				});
				return "done";
			}
			if (error instanceof OrbUnreachableError) return "retry";
			throw error;
		}
		// Cost where the orb exposes it (dollars only; Amp may report nothing, which is unmetered, not free).
		let usd: number | null = null;
		if (client.capabilities().usage) usd = (await client.usage(orb.threadId).catch(() => null))?.usd ?? null;
		// One at a time, so the same attachment in two messages is fetched once.
		const mirrored: { m: OrbMessage; text: string }[] = [];
		try {
			for (const m of messages) mirrored.push({ m, text: await this.mirrorAttachments(thread, m.text) });
		} catch (error) {
			if (error instanceof OrbUnreachableError) return "retry";
			throw error;
		}
		const branch = await this.orbBranch(thread, messages);
		await store.fenced(thread.threadId, epoch, async (q, t) => {
			let turn = (t.orb?.turn as string | undefined) ?? thread.startOperation;
			for (const { m, text } of mirrored) {
				const split = m.role === "assistant" ? splitSuggestedReplies(text) : { text, replies: [] as string[] };
				// A message of the person's that Pim sent is recorded when it is sent; Amp then reports that same message, which is that record's, not a second one: the record takes Amp's cursor and stays where it is.
				const cursor = `orb:${m.id}`;
				// Read again with a later page (the cursor to read on from is the newest event's): recorded already.
				if ((await q.query<Row>("select 1 from pim_forge.forge_events where thread_id = $1 and source_cursor = $2", [t.threadId, cursor])).rows.length > 0) continue;
				let sent: Row | undefined;
				if (m.role === "user" && m.text !== "") {
					sent = (await q.query<Row>("select seq from pim_forge.forge_events where thread_id = $1 and kind = 'message' and role = 'user' and source_cursor is null and btrim(data ->> 'text') = btrim($2) order by seq limit 1", [t.threadId, m.text])).rows[0];
				}
				if (sent) {
					await q.query("update pim_forge.forge_events set source_cursor = $3 where thread_id = $1 and seq = $2", [t.threadId, sent.seq, cursor]);
					continue;
				}
				// A user message with no words is Amp handing tool results back to the agent, not a person steering it.
				const external = m.role === "user" && m.text !== "" && m.text !== t.task;
				if (external) {
					turn = `external-${m.id}`;
					await store.appendEvent(q, t.threadId, { kind: "thread.turn_started", data: { operationId: turn, provider: client.id, orb: orb.threadId, external: true } });
				}
				await store.appendEvent(q, t.threadId, { kind: "message", role: m.role, sourceCursor: cursor, data: { text: split.text, at: m.at, ...(split.replies.length ? { suggestedReplies: split.replies } : {}), ...(m.parts ? { parts: m.parts } : {}), ...(external ? { external: true } : {}) } });
				// What the cloud says this message cost, once per message: the cursor makes a message seen again, or its usage read again, count nothing more. A message that reports no dollars adds no cost row.
				const spend = m.usage;
				if (spend?.usd !== undefined && spend.usd > 0) await store.appendEvent(q, t.threadId, { kind: "model_call", costUsd: spend.usd, tokensIn: spend.input ?? 0, tokensOut: spend.output ?? 0, sourceCursor: `usage:msg:${m.id}`, data: { via: "orb", harness: t.harness, ...(spend.model ? { model: spend.model } : {}), ...(spend.cacheRead ? { cacheReadTokens: spend.cacheRead } : {}), ...(spend.cacheWrite ? { cacheWriteTokens: spend.cacheWrite } : {}) } });
			}
			const reported = (t.orb as { reportedUsd?: number } | null)?.reportedUsd ?? 0;
			if (usd !== null && usd > reported) await store.appendEvent(q, t.threadId, { kind: "model_call", costUsd: usd - reported, sourceCursor: `usage:${usd}`, data: { via: "orb", harness: "amp", reportedTotalUsd: usd } });
			await store.patch(q, t.threadId, { last_seen_at: new Date(this.clock()), orb: { ...t.orb, turn, ...(branch ? { branch } : {}), ...(usd !== null && usd > reported ? { reportedUsd: usd } : {}) } });
			if (status.state === "working") {
				if (t.state !== "running") await store.setState(q, t.threadId, "running");
			} else if (status.state === "awaiting_approval") {
				if (t.state !== "waiting_input") await store.setState(q, t.threadId, "waiting_input", "awaiting_approval");
			} else if (status.state === "error") {
				await store.setState(q, t.threadId, "failed", "orb_error", "The Amp thread reported an error");
				await store.emitCompletionWake(q, t, turn, "failed", "orb_error");
			} else if (status.state === "idle" && t.state === "running") {
				await store.appendEvent(q, t.threadId, { kind: "thread.turn_ended", data: { operationId: turn, outcome: "completed" } });
				await store.setState(q, t.threadId, "idle");
				await store.emitCompletionWake(q, t, turn, "completed");
			}
		});
		return "done";
	}

	/**
	 * The branch or commit the agent said it pushed in `messages` (what is new since the last look), when the git host has it: the Amp thread's diff, pull request and merge follow it. Null when nothing new says so,
	 * the host can't be read, or the branch is the one already recorded.
	 */
	private async orbBranch(thread: ThreadRow, messages: readonly OrbMessage[]): Promise<string | null> {
		const git = this.d.git;
		const texts = messages.filter((m) => m.role === "assistant").map(orbMessageText).reverse();
		if (!git?.branches || !texts.some((t) => /push|origin|HEAD|->/i.test(t))) return null;
		try {
			const [branches, defaultBranch] = await Promise.all([git.branches(thread.repo), git.defaultBranch(thread.repo)]);
			const baseRef = thread.ref ?? null;
			const from = branches.get(baseRef ?? defaultBranch) ?? branches.get(defaultBranch) ?? null;
			const found = await pushedByAgent({ texts, branches, from, defaultBranch, baseRef, resolveCommit: git.resolveCommit ? (ref) => git.resolveCommit!(thread.repo, ref) : undefined });
			// Only a branch this thread may follow is recorded: what the agent says is not enough to make another thread's branch this one's.
			return found && found !== thread.orb?.branch && (await refuseOrbBranch({ db: this.d.store.db, git }, thread, found)) === null ? found : null;
		} catch {
			// A host that can't be read leaves the branch unknown for now: what the agent said is read again with the next messages.
			return null;
		}
	}

	/**
	 * Gives the remote orb the thread's pending steers without ever sending one twice or silently dropping one.
	 * Amp has no idempotency key for a steer, so before each send the row goes `sending` with the last remote message it saw; a send whose outcome is unknown
	 * (a crash, an unreachable cloud after the request left) is settled by looking for the message among the remote user messages after that one:
	 * found means sent, not found means `uncertain`, which is recorded, never resent by itself, and rechecked on every sync (Amp may take a queued steer later).
	 * A person resends an uncertain steer explicitly (`Forge.retrySteer`).
	 */
	private async deliverSteers(thread: ThreadRow, epoch: number, client: OrbClient): Promise<StepResult | null> {
		const { store } = this.d;
		const orb = thread.orb!;
		const rows = (await store.db.query<Row>("select operation_id, kind, payload, status from pim_forge.forge_inbox where thread_id = $1 and status in ('pending', 'sending', 'uncertain') and kind <> 'start' order by seq", [thread.threadId])).rows;
		if (!rows.length) return null;
		const remote = async () => {
			try {
				return await client.messages(orb.threadId);
			} catch (error) {
				if (error instanceof OrbUnreachableError) return null;
				throw error;
			}
		};
		const landed = (all: readonly OrbMessage[], baseline: string | null, prompt: string) => {
			const from = baseline ? all.findIndex((m) => m.id === baseline) + 1 : 0;
			return all.slice(from).some((m) => m.role === "user" && m.text.trim() === String(prompt).trim());
		};
		const markSent = (item: Row) =>
			store.fenced(thread.threadId, epoch, async (q) => {
				await q.query("update pim_forge.forge_inbox set status = 'done' where thread_id = $1 and operation_id = $2", [thread.threadId, item.operation_id]);
				// Amp's own copy of the message may have been mirrored already (a steer settled by the remote's transcript): it is the record, and Pim's own would show the message twice.
				const mirrored = (await q.query<Row>("select 1 from pim_forge.forge_events e where e.thread_id = $1 and e.kind = 'message' and e.role = 'user' and e.source_cursor like 'orb:%' and btrim(e.data ->> 'text') = btrim($2) and e.at >= (select i.created_at from pim_forge.forge_inbox i where i.thread_id = $1 and i.operation_id = $3) limit 1", [thread.threadId, String(item.payload.prompt), item.operation_id])).rows.length > 0;
				if (!mirrored) await store.appendEvent(q, thread.threadId, { kind: "message", role: "user", data: { text: item.payload.prompt, operationId: item.operation_id, sentByPim: true } });
				if (item.kind === "steer") await store.appendEvent(q, thread.threadId, { kind: "steer.delivered", sourceCursor: `steer-delivered:${item.operation_id}`, data: { operationId: item.operation_id, text: item.payload.prompt, via: "remote" } });
				await store.patch(q, thread.threadId, { orb: { ...(thread.orb as object), turn: item.operation_id } as never });
			});
		const markUncertain = (item: Row, why: string) =>
			store.fenced(thread.threadId, epoch, async (q) => {
				await q.query("update pim_forge.forge_inbox set status = 'uncertain' where thread_id = $1 and operation_id = $2", [thread.threadId, item.operation_id]);
				await store.appendEvent(q, thread.threadId, { kind: "steer.uncertain", sourceCursor: `uncertain:${item.operation_id}`, data: { operationId: item.operation_id, text: item.payload.prompt, why } });
			});
		for (const item of rows) {
			if (item.kind === "abort") continue;
			const all = await remote();
			if (item.status !== "pending") {
				// Settled by the remote's own transcript.
				if (all === null) return "retry";
				if (landed(all, item.payload.baseline ?? null, item.payload.prompt)) await markSent(item);
				else if (item.status === "sending") await markUncertain(item, "the worker stopped while sending");
				continue;
			}
			if (all === null) return "retry";
			const baseline = all.at(-1)?.id ?? null;
			await store.fenced(thread.threadId, epoch, (q) => q.query("update pim_forge.forge_inbox set status = 'sending', payload = payload || $3 where thread_id = $1 and operation_id = $2", [thread.threadId, item.operation_id, JSON.stringify({ baseline })]));
			try {
				await client.steer(orb.threadId, item.payload.prompt);
				await markSent(item);
			} catch (error) {
				const definitive = error instanceof OrbAuthError || error instanceof OrbUnsupportedError;
				if (definitive) {
					await store.fenced(thread.threadId, epoch, (q) => q.query("update pim_forge.forge_inbox set status = 'pending' where thread_id = $1 and operation_id = $2", [thread.threadId, item.operation_id]));
					throw error;
				}
				if (error instanceof OrbLostError) throw error;
				// Unreachable or an error after the request left: it may have landed.
				const after = await remote().catch(() => null);
				if (after && landed(after, baseline, item.payload.prompt)) await markSent({ ...item, payload: item.payload });
				else await markUncertain(item, String(error instanceof Error ? error.message : error).slice(0, 200));
				return "retry";
			}
		}
		return null;
	}

	/** Copies each Amp attachment (images, MP4/WebM) into Objects once, and rewrites the message to point at the copy. */
	private async mirrorAttachments(thread: ThreadRow, text: string): Promise<string> {
		if (!this.d.attachments) return text;
		const copies = new Map<string, string>();
		for (const a of ampAttachments(text, this.d.ampBaseUrl)) {
			const key = `forge/${thread.threadId}/attachments/${createHash("sha256").update(a.canonical).digest("hex").slice(0, 32)}`;
			if (!(await this.d.objects.get(key))) {
				const got = await this.d.attachments(a.canonical, thread);
				// A fetch that may succeed later holds the whole sync back, so the message is mirrored once the copy exists.
				if (got === "retry") throw new OrbUnreachableError("An Amp attachment isn't available yet");
				if (!got) continue;
				await this.d.objects.put(key, got.bytes, { contentType: got.type });
			}
			copies.set(a.url, `/api/coding/${thread.threadId}/attachments/${key.split("/").pop()}`);
		}
		return copies.size ? replaceAmpAttachments(text, copies) : text;
	}
}

export { LEGACY_AMP_WORKSPACE_MESSAGE };
