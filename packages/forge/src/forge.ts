// The Forge facade: one authorized surface for REST (`/api/coding/**`) and agent tools (`coding_*`). Both call these methods with an Actor, so a route and a tool can't disagree about who may do what.
import { redact } from "@pim/shared/redact";
import { createHash, randomUUID } from "node:crypto";
import { NO_ENVIRONMENT } from "@pim/coding/environment-cache";
import { type OrbClient } from "@pim/coding/orb/types";
import { pageTranscript, transcriptOutput } from "@pim/coding/transcript";
import type { TranscriptMessage } from "@pim/shared/transcript";
import { museModelProblem } from "@pim/shared/harnesses";
import type { HarnessQuotaDelta, HarnessQuotaSnapshot } from "@pim/shared/quota";
import { AMP_PROJECT_HARNESS, ampProjectUrl, isAmpProject, isRepository, UNSUPPORTED_REPOSITORY } from "@pim/shared/repository";
import { type Actor, Authz, assertCapability, assertPushBranch, repoName, type Permission } from "./authz";
import { resolveComputeForHandle, type ComputeHandle, type ComputeProvider, type QuiesceHandle } from "./compute";
import { WorkspaceBusyError } from "@pim/coding/workspace/types";
import { type Db, type Queryable, type Row, scopedDb, tx } from "./db";
import { ForbiddenError, ForgeError, LeaseLostError } from "./errors";
import { HARNESSES, capabilitiesOf, type Harness } from "./harnesses";
import { type GitHost, type Objects, type OrbClients } from "./ports";
import { ForgeScheduler } from "./scheduler";
import { type DestroyIntent, ForgeStore, type OutboxTopic, ownBranch, type ThreadRow, type WorkspacePin } from "./store";
import { type Credentials } from "./tokens";
import { threadRef } from "./identity";
import { codingProfile } from "./profile";
import { refuseFollowedBranch, refuseOrbBranch } from "./orb-branch";
import { StallSupervisor } from "./stall";
import { eventMessages } from "./event-messages";
import { AutosaveError, MAX_DIFF_CHARS, autosaveWorkspace, checkpointWorkspace, ensureBase, gitIn, inspectWorkspaceState, keepDiff, latestCheckpoint, makeDiff } from "./checkpoint";
import { repoDirOf } from "./git-checkout";
import { type TestSummary, parseTestSummary } from "@pim/coding/tools/test-results";
import { grantedPullRequest } from "./pull-request-grant";
import { loadHarnessQuota } from "./quotas";

export type ForgeConfig = {
	db: Db;
	store: ForgeStore;
	authz: Authz;
	scheduler: ForgeScheduler;
	credentials: Credentials;
	git: GitHost;
	objects: Objects;
	orbs: OrbClients;
	compute: ComputeProvider | null;
	/** Whether this deployment holds an Amp credential at all. */
	ampConfigured: boolean;
	/** The actor's paired outposts with live coding readiness, from the process that holds their connections (the Gate, or the Runner over its bus); absent where this process cannot list them, in which case an already-registered destination pool row is the authority. */
	outposts?: (actor: { ownerId: string; role: string }) => Promise<OutpostDestinationInfo[]>;
	/** Whether freeing a slot also admits the next waiters. False for a Forge scoped to one owner (the Gate's), which can't see theirs; the worker's sweep does it. */
	promoteOnRelease?: boolean;
	/** Where the checkout is in a sandbox; `repo` under the workspace's root (`/workspace/repo`), where `prepareCheckout` makes it, unless given. */
	repoDir?: string;
	/** How long a push or a merge waits for the worker to make a given-back sandbox again, in ms; three minutes unless given. */
	reviveWaitMs?: number;
	/**
	 * True for a process that holds no credentials for the compute backend (the Runner, which archives a thread for an agent's `coding_stop` but is never given the OpenShell gateway's client
	 * certificate): `archive` then only records the archive, and the forge role's sweep (`ForgeWorker.reapArchived`) deletes the sandbox.
	 */
	deferTeardown?: boolean;
	/**
	 * Called with the thread id wherever a `pim_forge_cancel` notification is sent (a steer that interrupts, a
	 * cancel, an archive): in a process that also runs the forge worker (`all-in-one`), it stops the running turn
	 * at once without a `LISTEN` connection. Absent where the notification alone carries it.
	 */
	onCancel?: (threadId: string) => void;
};

/** One paired outpost as destinations read it: live state and why it cannot run a thread yet, when it cannot. */
export type OutpostDestinationInfo = { computerId: string; name: string; online: boolean; platform: string; supportsCoding: boolean; blockedReason: string | null; codingProjectsDir?: string | null };

/** The pool id an outpost registers under: deterministic, so registering the same computer twice is the same pool. */
export const outpostPoolId = (computerId: string): string => `outpost-${createHash("sha256").update(computerId).digest("hex").slice(0, 16)}`;

/** What a thread is waiting on, as far as anyone honestly knows: capacity (its pool is full), provisioning (its workspace is being made), model or command (a turn is under way; which of the two a harness that does not say leaves `unknown`, never a guess), input (it waits for the person, a login included), or none. */
export type ThreadWaiting = { kind: "capacity" | "provisioning" | "model" | "command" | "input" | "unknown" | "none" };

/** When a steer reaches the agent: during the turn under way (pi), only as the next turn (a vendor CLI), queued at Amp's remote, starting a new turn now (the thread is between turns), or stopping the turn under way to start now. */
export type SteerDelivery = "mid-turn" | "next-turn" | "queued-at-remote" | "immediate-new-turn" | "interrupting";
/** What `steer` queued: whether this call added it, how it will be delivered, and how many steers were already waiting before it. */
export type SteerResult = { queued: boolean; delivery: SteerDelivery; pendingBefore: number };

/** A thread as a person or an agent reads it: the row without what signs its credentials or says who steps it. `quota` is the harness's latest subscription reading for the person and `lastQuotaDelta` what its last turn consumed of it, both null for a harness with no quota to ask about. */
export type ThreadView = Omit<ThreadRow, "gatewayNonce" | "leaseHolder"> & { capabilities: ReturnType<typeof capabilitiesOf>; waiting: ThreadWaiting; quota: HarnessQuotaSnapshot | null; lastQuotaDelta: HarnessQuotaDelta | null };

export type StartRequest = { operationId: string; harness?: Harness; task: string; repo: string; ref?: string; chatId?: string; budgetUsd?: number | null; pool?: string; /** Pins to this sandbox provider's first usable pool instead of naming one. */ provider?: string; /** The model it runs on; required, as { providerId, model } (`provider` is accepted for `providerId`). */ profile?: object; /** A thread of the same person that this one continues from. */ parent?: string; /** Runs on this paired outpost of the actor's (by computer id): the destination is registered idempotently and the placement persisted, so the thread stays on that machine. Never falls back to a hosted pool. */ computerId?: string; /** The outpost connection incarnation captured when the caller scoped to the device; persisted with the placement for the record. Liveness is revalidated by the caller before execution. */ outpostIncarnation?: string };
const AMP_PROJECT_UNREACHABLE = "Pim has no access to a repository Amp hosts, so it can't diff it, open a pull request or merge: do that in the Amp thread";

export type ThreadDiff = { source: "workspace" | "orb"; diff: string; unpushedOrb: boolean; since: string | null; head: string | null; truncated: boolean; /** Set when the live checkout lacked the requested commit and a capped DB diff fallback was returned instead (partial forensic record, not full recovery). */ fallback?: "stored_diff" };
export type Gated<T> = ({ status: "done" } & T) | { status: "approval_required"; approvalId: string };

/**
 * Opens the pull request for the thread's own pushed branch, into the branch the thread started from (or the default branch when it started from a commit or from main), and records it on the thread.
 * The one place this is decided, for the REST route and for the sandbox's own request through the git broker. It never merges; the target is the thread's generated branch or its authorized existing PR, never a caller's ref.
 */
export async function openThreadPullRequest(c: { git: GitHost; store: ForgeStore; db?: Db }, t: ThreadRow, title?: string, body?: string): Promise<{ url: string; number: number; title: string; base: string; head: string }> {
	if (t.pullRequestGrant) {
		const pr = await grantedPullRequest(c.git, t);
		if (title !== undefined || body !== undefined) {
			if (!c.git.updatePullRequest) throw new ForgeError("unsupported", "This git host can't update a pull request");
			await c.git.updatePullRequest(t.repo, pr.number, { ...(title === undefined ? {} : { title }), ...(body === undefined ? {} : { body }) });
		}
		await c.store.locked(t.threadId, (q) => c.store.patch(q, t.threadId, { pull_request: { url: pr.url, number: pr.number } }));
		return { url: pr.url, number: pr.number, title: title ?? "", base: pr.base, head: pr.branch };
	}
	const branch = (t.branch ?? (t.orb?.branch as string | undefined)) ?? null;
	if (!branch || !(await c.git.hasBranch(t.repo, branch))) throw new ForgeError("not_pushed", "The thread's branch isn't on the git host yet");
	assertPushBranch(branch, await c.git.defaultBranch(t.repo), t.branch ? ownBranch(t) : branch);
	if (!t.branch) {
		if (!c.db) throw new ForgeError("push_refused", "An Amp thread's branch can't be checked here");
		const refused = await refuseFollowedBranch({ db: c.db, git: c.git }, t, branch);
		if (refused !== null) throw new ForgeError("push_refused", refused);
	}
	const base = !t.ref || t.ref === "main" || /^[0-9a-f]{40}$/i.test(t.ref) ? await c.git.defaultBranch(t.repo) : t.ref;
	const first = t.task.split("\n")[0]!.trim().slice(0, 100) || branch;
	const named = title?.trim() || first;
	const pr = await c.git.openPullRequest(t.repo, branch, base, named, body ?? `${t.task.length > 2000 ? `${t.task.slice(0, 2000)}…` : t.task}\n\n---\nOpened by Pim from a coding thread.`);
	await c.store.locked(t.threadId, (q) => c.store.patch(q, t.threadId, { pull_request: pr }));
	return { ...pr, title: named, base, head: branch };
}

export class Forge {
	/** Bounded operations (checks) this process is running, by execution operation id: an abort signals theirs, stopping the command process group in this process; the durable poll in runCheck covers another process. */
	readonly boundedAborts = new Map<string, { threadId: string; controller: AbortController; done: Promise<void> }>();

	/** Stamps a fresh durable cancel generation on the thread: what a bounded operation in any process polls to learn it must stop. One stamp, used by abort, archive and discard alike. */
	private async stampCancel(q: { query(text: string, params?: unknown[]): Promise<unknown> }, threadId: string): Promise<void> {
		await q.query("update pim_forge.forge_threads set provisioning = coalesce(provisioning, '{}'::jsonb) || jsonb_build_object('cancelRequestedAt', $2::text) where thread_id = $1", [threadId, `${this.c.scheduler.clock()}:${randomUUID()}`]);
	}

	/** Signals and stamps cancellation for a thread's bounded operations: in-process ones stop at once, others see the stamp. */
	private signalCancel(threadId: string): void {
		for (const op of this.boundedAborts.values()) if (op.threadId === threadId) op.controller.abort();
	}

	/**
	 * Waits (bounded) until no bounded operation of the thread still owns execution: this process's checks via
	 * their done promises, other processes' via their durable operation rows disappearing as they release. On
	 * timeout the operations keep their ownership and the slot — releasing underneath a live command is never
	 * the fallback; the sweep reconciles what is genuinely dead.
	 */
	private async drainBoundedOps(threadId: string): Promise<void> {
		const local = [...this.boundedAborts.values()].filter((op) => op.threadId === threadId).map((op) => op.done);
		if (local.length) await Promise.race([Promise.allSettled(local), new Promise((r) => setTimeout(r, 30_000))]);
		const deadline = Date.now() + 30_000;
		for (;;) {
			const remaining = Number((await this.c.db.query<Row>("select count(*) c from pim_forge.forge_execution_ops where thread_id = $1 and kind <> 'admit'", [threadId])).rows[0]!.c);
			if (remaining === 0 || Date.now() >= deadline) return;
			await new Promise((r) => setTimeout(r, 100));
		}
	}

	constructor(private readonly c: ForgeConfig) {}

	/** A scoped call bound to one outpost may only touch a thread placed on that very computer. A cloud-placed thread mismatches any outpost scope, and an outpost thread mismatches any other computer. Checked before any effect. */
	private assertPlacement(t: Pick<ThreadRow, "placement">, expectedComputerId?: string): void {
		if (!expectedComputerId) return;
		const actual = t.placement?.computerId;
		if (actual === expectedComputerId) return;
		throw new ForgeError("invalid", actual ? `This thread is placed on a different outpost (${actual}), not the one this scope is bound to; nothing was done` : "This thread is placed in the cloud, not on the outpost this scope is bound to; nothing was done");
	}

	/** This Forge with a live outpost listing for destination registration, for a surface (the REST handler) that holds the listing itself rather than the assembly. */
	withOutposts(outposts: NonNullable<ForgeConfig["outposts"]>): Forge {
		return new Forge({ ...this.c, outposts });
	}

	/** This Forge as one owner's requests see it: every query runs under that owner's row-level security scope (see `scopedDb`). */
	scopedTo(ownerId: string): Forge {
		const db = scopedDb(this.c.db, ownerId);
		const store = new ForgeStore(db, this.c.store.now);
		const authz = new Authz(db, this.c.authz.onFiled);
		return new Forge({ ...this.c, db, store, authz, scheduler: new ForgeScheduler(db, store, this.c.scheduler.clock, this.c.scheduler.idleGraceMs), promoteOnRelease: false });
	}


	/** A person's answer to an approval Forge filed (a push, pull request or merge): the thread's next try goes ahead or is refused. */
	decideApproval(actor: Actor, approvalId: string, approve: boolean): Promise<{ threadId: string; action: string }> {
		return this.c.authz.decide(approvalId, actor, approve);
	}

	/** What a running thread has been doing lately, as the page's activity strip reads it: when it last did anything, and the quiet spells that would stall it. Undefined while it isn't running. */
	async activity(actor: Actor, ref: string) {
		const t = await this.own(actor, ref);
		const a = await new StallSupervisor(this.c.db, this.c.store, this.c.scheduler.clock).activity(t.threadId);
		return a ? { running: true as const, lastActivityAt: a.lastActivityAt, current: [] as never[], steps: [] as never[], stalls: a.stalls } : undefined;
	}

	/** The thread's newest checkpoint: the commit its latest turn ended on. Null before its first. */
	async checkpoint(actor: Actor, ref: string): Promise<{ sha: string; message: string } | null> {
		const c = await latestCheckpoint(this.c.db, (await this.own(actor, ref)).threadId);
		return c && { sha: c.sha, message: c.message };
	}

	/** When the thread's latest turn ended (null before its first), and its place in its pool's line while it waits for a workspace (1 is next; null when it isn't waiting). */
	async progress(actor: Actor, ref: string): Promise<{ lastTurnEndedAt: number | null; queuePosition: number | null }> {
		const t = await this.own(actor, ref);
		const r = (await this.c.db.query<Row>(
			`select (select extract(epoch from max(e.at)) * 1000 from pim_forge.forge_events e where e.thread_id = $1 and e.kind = 'thread.turn_ended') as ended,
			        (select count(*) from pim_forge.forge_queue q2 where q2.pool_id = q.pool_id and q2.seq <= q.seq) as place
			   from (select 1) x left join pim_forge.forge_queue q on q.thread_id = $1`,
			[t.threadId],
		)).rows[0]!;
		return { lastTurnEndedAt: r.ended === null ? null : Math.round(Number(r.ended)), queuePosition: r.place === null || Number(r.place) === 0 ? null : Number(r.place) };
	}

	/**
	 * What a thread's workspace holds that the git host doesn't: how many commits are on no remote branch, and the newest one. Null when there is no running workspace to ask,
	 * the harness doesn't push from one, the thread is between states (provisioning, or a turn is running, when the workspace is being changed), or everything is pushed. Only what is
	 * committed counts; uncommitted edits are not on a push's way.
	 */
	async unpushed(actor: Actor, ref: string): Promise<{ commits: number; sha: string; message: string; at: number } | null> {
		const t = await this.own(actor, ref);
		if ((t.state !== "idle" && t.state !== "waiting_input") || !capabilitiesOf(t.harness).forgePush || !t.workspaceRef || !this.c.compute || t.computeTornDownAt) return null;
		const git = async (...args: string[]) => this.c.compute!.exec(t.workspaceRef!, ["git", ...args], { cwd: await repoDirOf(this.c.compute!, t.workspaceRef!, this.c.repoDir), timeoutMs: 10_000 });
		try {
			const ahead = await git("rev-list", "--count", "HEAD", "--not", "--remotes");
			const commits = Number(ahead.stdout.trim());
			if (ahead.code !== 0 || !(commits > 0)) return null;
			const [sha, message, seconds] = (await git("log", "-1", "--format=%H%x1f%s%x1f%ct")).stdout.trim().split("\x1f");
			return sha ? { commits, sha, message: message ?? "", at: Number(seconds) * 1000 } : null;
		} catch {
			return null;
		}
	}

	private async own(actor: Actor, ref: string): Promise<ThreadRow> {
		if (actor.role === "guest") throw new ForbiddenError("coding", "guests can't use coding threads");
		return this.c.store.find(actor.ownerId, ref);
	}

	/** Re-verifies the actor's grant against the thread's repository: called before every privileged action, never cached. */
	private async allow(actor: Actor, permission: Permission, t: ThreadRow) {
		return this.c.authz.check(actor, permission, { repo: t.repo, pool: t.placement?.pool ?? null });
	}

	/**
	 * Registers one of the actor's paired outposts as a coding destination, idempotently: the same computer always
	 * lands on the same pool row, owned by them. This is the one registration path the web picker and an agent's
	 * scoped start share. Validated here, every time: the outpost is theirs, online, and offers coding workspaces
	 * now. Where this process cannot list outposts, an already-registered pool row owned by the actor is the
	 * authority, and anything else is refused rather than trusted.
	 */
	async registerDestination(actor: Actor, computerId: string): Promise<{ poolId: string; computerId: string; name: string }> {
		if (actor.role === "guest") throw new ForbiddenError("coding", "guests can't use coding threads");
		const poolId = outpostPoolId(computerId);
		if (this.c.outposts) {
			const found = (await this.c.outposts({ ownerId: actor.ownerId, role: actor.role })).find((o) => o.computerId === computerId);
			if (!found) throw new ForgeError("not_found", "No paired outpost of yours has that id");
			if (!found.online) throw new ForgeError("invalid", `${found.name} is offline, so no coding thread can start there now`);
			if (!found.supportsCoding) throw new ForgeError("invalid", found.blockedReason ?? `${found.name} cannot run coding threads yet`);
			await this.c.scheduler.upsertPool({ poolId, provider: "outpost", size: 4, priority: 100, enabled: true, ownerId: actor.ownerId, computerId });
			return { poolId, computerId, name: found.name };
		}
		const dest = await this.c.scheduler.poolDestination(poolId);
		if (!dest || dest.ownerId !== actor.ownerId || dest.computerId !== computerId || dest.provider !== "outpost" || !dest.enabled) {
			throw new ForgeError("not_found", "No paired outpost of yours has that id");
		}
		return { poolId, computerId, name: computerId };
	}

	async start(actor: Actor, req: StartRequest): Promise<{ threadId: string; created: boolean; harness: Harness }> {
		const harness = req.harness ?? "pi";
		if (!(HARNESSES as readonly string[]).includes(harness)) throw new ForgeError("invalid", `Unknown harness ${harness}`);
		if (typeof req.task !== "string" || !req.task.trim()) throw new ForgeError("invalid", "A coding thread needs a task");
		if (typeof req.operationId !== "string" || !req.operationId || req.operationId.length > 200) throw new ForgeError("invalid", "A coding thread needs an operationId");
		if (!repoName(req.repo) || !isRepository(req.repo)) throw new ForgeError("invalid", UNSUPPORTED_REPOSITORY);
		const ampProject = ampProjectUrl(req.repo);
		if (isAmpProject(req.repo) && !ampProject) throw new ForgeError("invalid", UNSUPPORTED_REPOSITORY);
		if (ampProject && harness !== "amp") throw new ForgeError("invalid", AMP_PROJECT_HARNESS);
		if (harness === "amp" && ((req.pool && req.pool !== "orbs") || (req.provider && !["orbs", "amp-http"].includes(req.provider)))) throw new ForgeError("invalid", "Amp threads run in orbs, not in a pool");
		// A scoped start on the person's own outpost: validated and registered here, never falling back to a hosted
		// pool. Vendor-cloud harnesses (Amp Orbs) have no workspace of their own to run in, so they are refused with
		// the way out named instead of silently landing in the cloud.
		if (req.computerId) {
			if (req.pool || req.provider) throw new ForgeError("invalid", "A thread started on your outpost cannot also name a pool or provider");
			if (!capabilitiesOf(harness).needsWorkspace) throw new ForgeError("invalid", `${harness} runs in its vendor's cloud (Amp Orbs) and cannot run on your outpost; start it explicitly in the cloud, or choose a harness that runs in a workspace (pi, claude-code, codex, antigravity, muse, mistral-vibe)`);
			await this.registerDestination(actor, req.computerId);
			req = { ...req, pool: outpostPoolId(req.computerId) };
		}
		// Pinned to a pool by id, or to a provider's first usable pool. An outpost pool belongs to its owner: another person's pool is refused here, before any placement is persisted.
		const pool = harness === "amp" ? undefined : (req.pool ?? (req.provider ? ((await this.c.scheduler.choosePool({ provider: req.provider, ownerId: actor.ownerId, allowOutpost: req.provider === "outpost" })) ?? undefined) : undefined));
		if (harness !== "amp" && !req.pool && req.provider && !pool) throw new ForgeError("invalid", `No usable sandbox pool of provider ${req.provider}`);
		const destination = pool ? await this.c.scheduler.poolDestination(pool) : null;
		if (destination?.ownerId && destination.ownerId !== actor.ownerId) throw new ForgeError("invalid", `Pool ${pool} is another person's outpost and cannot run your thread`);
		// Permission first (a person without a grant learns that, not what the deployment lacks), then whether the deployment can run it at all.
		await this.c.authz.check(actor, "coding:start", { repo: req.repo, pool: harness === "amp" ? null : (pool ?? null) });
		// The model is always named: a thread never starts on whatever its harness or the deployment would pick.
		const profile = codingProfile(req.profile);
		// Muse Code is asked for its model by name, and a Contributor model (which Meta may train on) is never one.
		const museProblem = harness === "muse" ? museModelProblem(profile.model) : null;
		if (museProblem) throw new ForgeError("invalid", museProblem);
		await assertCapability(this.c.db, harness, this.c.ampConfigured, pool);
		// Hosted compute-time quotas do not apply on the person's own outpost (its pool row is the authority); spend limits still do.
		const onOutpost = !!destination?.enabled && destination.provider === "outpost" && destination.computerId !== null && destination.ownerId === actor.ownerId;
		await tx(this.c.db, (q) => this.c.scheduler.checkQuota(q, actor.ownerId, actor.tenantId ?? null, { startingWorkspaceThread: false, compute: !onOutpost }));
		const parent = req.parent ? (await this.own(actor, req.parent)).threadId : null;
		// A bare `owner/name` is stored in its canonical URL spelling (on the default git host),
		// so every later reader, the broker's included, sees one form; a URL keeps its own host.
		// An Amp project is stored in the one spelling Amp is asked about it by.
		const storedRepo = ampProject ?? (req.repo.trim().includes("://") ? req.repo.trim() : `https://github.com/${repoName(req.repo)}`);
		const { thread, created } = await this.c.store.start({ ownerId: actor.ownerId, operationId: req.operationId, harness, task: req.task, repo: storedRepo, ref: req.ref, chatId: req.chatId, createdBy: actor.agent ? `agent:${actor.agent}` : actor.ownerId, budgetUsd: req.budgetUsd, profile, limits: parent ? { parent } : null });
		if (created) {
			await this.c.store.locked(thread.threadId, async (q) => {
				// The destination (pool, provider and, on an outpost, which paired computer) is persisted before the start input is queued, so every later step runs where the thread was placed.
				if (pool) await this.c.store.patch(q, thread.threadId, { placement: { pool, provider: destination?.provider ?? req.provider ?? "", ...(destination?.computerId ? { computerId: destination.computerId } : {}), ...(req.computerId && req.outpostIncarnation ? { incarnation: req.outpostIncarnation } : {}) } });
				if (harness !== "amp") await this.c.store.enqueueInbox(q, thread.threadId, req.operationId, "start", { prompt: req.task });
				await this.c.store.emit(q, "projection", `created:${thread.threadId}`, thread.threadId, { type: "coding.created", threadId: thread.threadId, harness });
			});
		}
		return { threadId: thread.threadId, created, harness };
	}

	/** The person's threads, newest first; archived ones only when asked for. */
	async list(actor: Actor, o: { archived?: boolean } = {}) {
		if (actor.role === "guest") throw new ForbiddenError("coding", "guests can't use coding threads");
		const rows = (await this.c.db.query<Row>("select * from pim_forge.forge_threads where owner_id = $1 and ($2 or state <> 'archived') order by created_at desc limit 200", [actor.ownerId, o.archived ?? false])).rows;
		return rows.map((r) => ({ threadId: r.thread_id, url: `/coding/${r.thread_id}`, task: r.task, harness: r.harness, status: r.state, stateReason: r.state_reason, repo: r.repo, branch: r.branch, spentUsd: Number(r.spent_usd), createdBy: r.created_by, createdAt: r.created_at, orb: r.orb ?? null, unread: !r.last_seen_at || new Date(r.updated_at) > new Date(r.last_seen_at) }));
	}

	async markSeen(actor: Actor, ref: string): Promise<void> {
		const t = await this.own(actor, ref);
		await this.c.db.query("update pim_forge.forge_threads set last_seen_at = now() where thread_id = $1", [t.threadId]);
	}

	/** The thread's events after a cursor (their sequence number), oldest first. */
	async eventsAfter(actor: Actor, ref: string, after = 0, limit = 200) {
		const t = await this.own(actor, ref);
		return (await this.c.db.query<Row>("select seq, kind, role, data, cost_usd, at from pim_forge.forge_events where thread_id = $1 and seq > $2 order by seq limit $3", [t.threadId, after, Math.min(limit, 500)])).rows;
	}

	/** Signals active intent to use the workspace: bumps `workspace_generation` and cancels any in-flight `quiescing` teardown (leaving `destroying` intact so an irreversible destroy finishes first). */
	private async markWorkspaceActive(q: Queryable, threadId: string): Promise<void> {
		await q.query(
			`update pim_forge.forge_threads
			 set workspace_generation = workspace_generation + 1,
			     teardown_state = case when teardown_state = 'quiescing' then 'none' else teardown_state end,
			     updated_at = now()
			 where thread_id = $1`,
			[threadId],
		);
	}

	/** Goes on after a stop (a failure, a budget raised): a steer that carries no new words. */
	async continueThread(actor: Actor, ref: string, operationId: string, budgetUsd?: number): Promise<{ queued: boolean }> {
		const t = await this.own(actor, ref);
		await this.allow(actor, "coding:steer", t);
		if (t.state === "archived") throw new ForgeError("archived", "This thread is archived");
		if (t.budgetUsd !== null && t.spentUsd >= t.budgetUsd && !(budgetUsd !== undefined && budgetUsd > t.spentUsd)) throw new ForgeError("budget_spent", "The thread's budget is spent; give it a bigger one to continue");
		return this.c.store.locked(t.threadId, async (q) => {
			if (budgetUsd !== undefined) await q.query("update pim_forge.forge_threads set budget_usd = $2 where thread_id = $1", [t.threadId, budgetUsd]);
			if (t.state === "failed" || t.state === "waiting_input") await this.c.store.setState(q, t.threadId, "idle");
			const queued = await this.c.store.enqueueInbox(q, t.threadId, operationId, "continue", { prompt: "Continue." });
			await this.markWorkspaceActive(q, t.threadId);
			return { queued };
		});
	}

	/**
	 * Readies the thread's environment again in its own sandbox, between turns: the repository's setup runs once more (the page's Retry, `coding_steer` with `retry_environment`). A thread on Amp has no sandbox of
	 * Pim's, so no environment.
	 */
	async rebuildEnvironment(actor: Actor, ref: string, o: { expectedComputerId?: string } = {}): Promise<{ queued: boolean }> {
		const t = await this.own(actor, ref);
		this.assertPlacement(t, o.expectedComputerId);
		await this.allow(actor, "coding:steer", t);
		if (t.state === "archived") throw new ForgeError("archived", "This thread is archived");
		if (capabilitiesOf(t.harness).family === "remote-orb") throw new ForgeError("conflict", "This thread runs on Amp, which keeps no environment of Pim's to rebuild");
		if (t.state === "running") throw new ForgeError("conflict", "This coding thread's turn is under way: rebuild its environment between turns");
		return this.c.store.locked(t.threadId, async (q, cur) => {
			const queued = await this.c.store.enqueueInbox(q, t.threadId, `environment-${randomUUID()}`, "environment");
			await this.c.store.patch(q, t.threadId, { provisioning: { ...(cur.provisioning ?? {}), environment: { ...NO_ENVIRONMENT, ...(cur.provisioning?.environment ?? {}), state: "building", rebuildRequested: true, error: undefined } } });
			if (cur.state === "failed" && cur.stateReason !== "budget") await this.c.store.setState(q, t.threadId, "idle");
			await this.markWorkspaceActive(q, t.threadId);
			return { queued };
		});
	}

	/** A person connected `harness`: their threads that stopped for want of that login go on, as if they had continued them. */
	async resumeAfterLogin(ownerId: string, harness: string): Promise<number> {
		const waiting = (await this.c.db.query<Row>("select thread_id from pim_forge.forge_threads where owner_id = $1 and harness = $2 and state = 'waiting_input' and state_reason = 'login_required'", [ownerId, harness])).rows;
		let resumed = 0;
		for (const { thread_id } of waiting) {
			await this.c.store.locked(thread_id, async (q, t) => {
				if (t.state !== "waiting_input" || t.stateReason !== "login_required") return;
				await this.c.store.setState(q, thread_id, "idle");
				if (await this.c.store.enqueueInbox(q, thread_id, `login-${harness}-${Date.now()}`, "continue", { prompt: "Continue." })) {
					await this.markWorkspaceActive(q, thread_id);
					resumed++;
				}
			});
		}
		return resumed;
	}

	/** Cancels a thread that hasn't started: queued or provisioning without a live workspace. A running turn or a thread that already holds a workspace is stopped with `abort`. */
	async cancelQueued(actor: Actor, ref: string): Promise<void> {
		const t = await this.own(actor, ref);
		await this.allow(actor, "coding:abort", t);
		if (t.state !== "queued" && t.state !== "provisioning") throw new ForgeError("not_cancellable", "Only a thread that hasn't started can be cancelled; abort stops a running one");
		await this.c.store.locked(t.threadId, async (q, cur) => {
			if (cur.workspaceRef && !cur.computeTornDownAt) throw new ForgeError("not_cancellable", "This thread already has a provisioned workspace; use abort or archive instead of cancel");
			await this.c.store.revokeCredentials(q, t.threadId);
			await q.query("delete from pim_forge.forge_inbox where thread_id = $1 and status = 'pending'", [t.threadId]);
			await this.c.store.patch(q, t.threadId, { cancel_state: "cancelled" });
			await this.c.store.setState(q, t.threadId, "idle", "cancelled");
		});
		await this.c.scheduler.release(t.threadId, "cancelled", { promote: this.c.promoteOnRelease !== false });
	}

	/** A person's setup script for a repository (at most 64 KiB), run in their workspaces for it. Needs the start grant on that repository. */
	async repoSettings(actor: Actor, repo: string, put?: { setupScript: string }) {
		await this.c.authz.check(actor, "coding:start", { repo });
		const name = repoName(repo)!;
		if (put) {
			if (typeof put.setupScript !== "string" || put.setupScript.length > 65536) throw new ForgeError("invalid", "The setup script must be text of at most 64 KiB");
			await this.c.db.query("insert into pim_forge.forge_repo_settings (owner_id, repo, setup_script) values ($1,$2,$3) on conflict (owner_id, repo) do update set setup_script = $3, updated_at = now()", [actor.ownerId, name, put.setupScript]);
		}
		const r = (await this.c.db.query<Row>("select setup_script, updated_at from pim_forge.forge_repo_settings where owner_id = $1 and repo = $2", [actor.ownerId, name])).rows[0];
		return { repo: name, setupScript: r?.setup_script ?? "", updatedAt: r ? new Date(r.updated_at).getTime() : null };
	}

	async status(actor: Actor, ref: string, o: { expectedComputerId?: string } = {}): Promise<ThreadView> {
		const { gatewayNonce: _nonce, leaseHolder: _holder, ...t } = await this.own(actor, ref);
		this.assertPlacement(t, o.expectedComputerId);
		// What it waits on, only as far as its state honestly says: a running turn may be waiting on its model or on
		// a command, and a harness that does not say which leaves it `unknown` rather than guessing.
		const waiting: ThreadWaiting = {
			kind: t.state === "queued" ? "capacity" : t.state === "provisioning" ? "provisioning" : t.state === "waiting_input" ? "input" : t.state === "running" ? "unknown" : "none",
		};
		// The harness's subscription as last read for the person, and what this thread's last turn consumed of it.
		const [quota, last] = await Promise.all([
			loadHarnessQuota(this.c.db, actor.ownerId, t.harness),
			this.c.db.query<Row>("select data -> 'quotaDelta' as delta from pim_forge.forge_events where thread_id = $1 and kind = 'model_call' and data -> 'quotaDelta' is not null order by seq desc limit 1", [t.threadId]),
		]);
		const lastQuotaDelta = (last.rows[0]?.delta as HarnessQuotaDelta | null | undefined) ?? null;
		return { ...t, capabilities: capabilitiesOf(t.harness), waiting, quota, lastQuotaDelta: lastQuotaDelta && Array.isArray(lastQuotaDelta.buckets) ? lastQuotaDelta : null };
	}

	/**
	 * Sends the thread something to do. A thread between turns starts a new turn with it at once; one that failed, or waits for the person, goes on with it. During a turn, pi reads it after its current step (`mid-turn`), a vendor CLI reads it only as its next turn, after the current turn ends (`next-turn` — a turn can run for hours, so the caller is told plainly rather than left to claim it was read), and `interrupt` stops the turn under way and starts on the steer at once (`interrupting`). An Amp thread can't be cut short: its steer is queued at the remote (`queued-at-remote`).
	 */
	async steer(actor: Actor, ref: string, text: string, operationId: string, o: { interrupt?: boolean; expectedComputerId?: string } = {}): Promise<SteerResult> {
		const t = await this.own(actor, ref);
		this.assertPlacement(t, o.expectedComputerId);
		await this.allow(actor, "coding:steer", t);
		if (t.state === "archived") throw new ForgeError("archived", "This thread is archived");
		if (t.state === "failed" && t.stateReason === "budget" ) throw new ForgeError("budget_spent", "The thread's budget is spent");
		const cap = capabilitiesOf(t.harness);
		const interrupt = o.interrupt === true && cap.family !== "remote-orb";
		const out = await this.c.store.locked(t.threadId, async (q, cur) => {
			const pendingBefore = Number((await q.query<Row>("select count(*)::int as n from pim_forge.forge_inbox where thread_id = $1 and status = 'pending' and kind = 'steer'", [t.threadId])).rows[0]!.n);
			const running = cur.state === "running";
			const delivery: SteerDelivery = cap.steer === "queued-at-remote" ? "queued-at-remote" : interrupt && running ? "interrupting" : !running ? "immediate-new-turn" : cap.steer === "mid-turn" ? "mid-turn" : "next-turn";
			const queued = await this.c.store.enqueueInbox(q, t.threadId, operationId, "steer", { prompt: text, ...(interrupt && running ? { interrupt: true } : {}) });
			if (queued) {
				if (cur.state === "failed") await this.c.store.setState(q, t.threadId, "idle");
				// Visible from the moment it is queued, so the transcript and the page show the person's words (marked queued) instead of nothing until the turn that reads them starts.
				await this.c.store.appendEvent(q, t.threadId, { kind: "steer.queued", sourceCursor: `steer-queued:${operationId}`, data: { text, operationId, delivery, ...(interrupt && running ? { interrupt: true } : {}) } });
			}
			await this.markWorkspaceActive(q, t.threadId);
			return { queued, delivery, pendingBefore };
		});
		if (interrupt) {
			await this.c.db.query("select pg_notify('pim_forge_cancel', $1)", [t.threadId]);
			this.c.onCancel?.(t.threadId);
		}
		return out;
	}

	/** Grants or revokes one existing PR head without touching the sandbox, checkout, original branch or credential nonce. */
	async authorizePullRequest(actor: Actor, ref: string, number: number | null, o: { expectedComputerId?: string } = {}): Promise<Gated<{ pullRequestGrant: ThreadRow["pullRequestGrant"] }>> {
		const t = await this.own(actor, ref);
		this.assertPlacement(t, o.expectedComputerId);
		await this.allow(actor, "coding:steer", t);
		if (t.state === "archived") throw new ForgeError("archived", "This thread is archived");
		if (t.harness === "amp") throw new ForgeError("unsupported", "Amp pushes with its own credentials, not this broker");
		if (number === null) {
			await this.c.store.locked(t.threadId, (q) => this.c.store.patch(q, t.threadId, { pull_request_grant: null }));
			return { status: "done", pullRequestGrant: null };
		}
		if (!Number.isSafeInteger(number) || number < 1) throw new ForgeError("invalid", "update_pull_request must be a positive PR number or null to revoke");
		if (!this.c.git.pullRequestHead) throw new ForgeError("unsupported", "This git host can't authorize an existing pull request");
		const pr = await this.c.git.pullRequestHead(t.repo, number);
		assertPushBranch(pr.branch, await this.c.git.defaultBranch(t.repo), pr.branch);
		const d = await this.c.authz.check(actor, "coding:push", { repo: t.repo, branch: pr.branch });
		const action = `update-pr:${number}:${pr.branch}`;
		if (d.requiresApproval && !(await this.c.authz.approved(t.threadId, action))) return { status: "approval_required", approvalId: await this.c.authz.requestApproval(t.threadId, action, { repository: t.repo, number, branch: pr.branch }) };
		const grant = { repo: t.repo, number, branch: pr.branch, grantedBy: actor.agent ?? actor.ownerId };
		await this.c.store.locked(t.threadId, async (q, cur) => {
			if (cur.state === "archived" || cur.repo !== t.repo) throw new ForgeError("conflict", "The thread changed while authorizing its pull request");
			await this.c.store.patch(q, t.threadId, { pull_request_grant: grant });
			await this.c.store.appendEvent(q, t.threadId, { kind: "git.pull_request_authorized", data: grant });
		});
		await this.c.authz.consumeApproval(t.threadId, action);
		return { status: "done", pullRequestGrant: grant };
	}

	/** Sends an uncertain steer again, on the person's word: the old row is closed as superseded and a new operation carries the same text. */
	async retrySteer(actor: Actor, ref: string, operationId: string): Promise<{ operationId: string }> {
		const t = await this.own(actor, ref);
		await this.allow(actor, "coding:steer", t);
		return this.c.store.locked(t.threadId, async (q) => {
			const row = (await q.query<Row>("select payload from pim_forge.forge_inbox where thread_id = $1 and operation_id = $2 and status = 'uncertain' for update", [t.threadId, operationId])).rows[0];
			if (!row) throw new ForgeError("conflict", `Steer ${operationId} isn't uncertain`);
			const next = `retry-${operationId}-1`;
			await q.query("update pim_forge.forge_inbox set status = 'done', payload = payload || '{\"superseded\": true}' where thread_id = $1 and operation_id = $2", [t.threadId, operationId]);
			if (await this.c.store.enqueueInbox(q, t.threadId, next, "steer", { prompt: row.payload.prompt })) await this.c.store.appendEvent(q, t.threadId, { kind: "steer.queued", sourceCursor: `steer-queued:${next}`, data: { text: row.payload.prompt, operationId: next, delivery: capabilitiesOf(t.harness).steer } });
			await this.markWorkspaceActive(q, t.threadId);
			return { operationId: next };
		});
	}

	/** Stops the turn: `requested` at once, `cancelled` once the work has really stopped, `cancel_uncertain` when the remote can't say. Credentials die immediately. */
	async abort(actor: Actor, ref: string, o: { expectedComputerId?: string } = {}): Promise<{ cancelState: ThreadRow["cancelState"] }> {
		const t = await this.own(actor, ref);
		this.assertPlacement(t, o.expectedComputerId);
		await this.allow(actor, "coding:abort", t);
		// Bounded operations this process runs (checks) stop with the thread: their signals kill the command tree.
		this.signalCancel(t.threadId);
		await this.c.store.locked(t.threadId, async (q) => {
			await this.c.store.patch(q, t.threadId, { cancel_state: "requested" });
			await this.stampCancel(q, t.threadId);
			await this.c.store.revokeCredentials(q, t.threadId);
			await q.query("delete from pim_forge.forge_inbox where thread_id = $1 and status = 'pending'", [t.threadId]);
			// In-flight command records end here, cancelled, so the telemetry never leaves a command running forever.
			await this.c.store.cancelRunningCommands(q, t.threadId);
		});
		// A worker stepping the thread stops its turn at once; one that isn't told finds out on its next look at the thread.
		await this.c.db.query("select pg_notify('pim_forge_cancel', $1)", [t.threadId]);
		this.c.onCancel?.(t.threadId);
		let state: ThreadRow["cancelState"] = "requested";
		if (capabilitiesOf(t.harness).family === "remote-orb" && t.orb) {
			const client = await this.c.orbs(t);
			state = await this.cancelOrb(client, t.orb.threadId);
		} else if (t.state !== "running") state = "cancelled";
		await this.c.store.locked(t.threadId, async (q, cur) => {
			if (state !== "requested") await this.c.store.patch(q, t.threadId, { cancel_state: state });
			if (state === "cancelled" && cur.state === "running") await this.c.store.setState(q, t.threadId, "idle", "aborted");
		});
		return { cancelState: state };
	}

	/**
	 * Interrupts the thread: stops the turn under way (and every command it runs, descendants included — the
	 * harness's own signal goes to its whole process tree) and drops what was waiting to run next, keeping the
	 * workspace, branch and session so the thread goes on from exactly where it was placed. This is not archive
	 * and not deletion: `steer` or `continueThread` resumes it on the same device. With `text`, the interruption
	 * and the new instruction land together, as `steer` with `interrupt` does.
	 */
	async interrupt(actor: Actor, ref: string, o: { text?: string; operationId?: string; expectedComputerId?: string } = {}): Promise<{ cancelState: ThreadRow["cancelState"]; queued: boolean; delivery?: SteerDelivery; pendingBefore?: number }> {
		const t = await this.own(actor, ref);
		this.assertPlacement(t, o.expectedComputerId);
		await this.allow(actor, "coding:abort", t);
		if (t.state === "archived") throw new ForgeError("archived", "This thread is archived");
		const { cancelState } = await this.abort(actor, ref, { expectedComputerId: o.expectedComputerId });
		if (!o.text) return { cancelState, queued: false };
		if (!o.operationId) throw new ForgeError("invalid", "Interrupting with text needs an operationId");
		const { queued, delivery, pendingBefore } = await this.steer(actor, ref, o.text, o.operationId, { interrupt: true, expectedComputerId: o.expectedComputerId });
		return { cancelState, queued, delivery, pendingBefore };
	}

	/**
	 * Explicitly discards a thread's workspace files: archive first (transcript, diffs and recorded checks stay
	 * readable), then delete the workspace. Separate from archive, which retains the source, and never implied by
	 * it: on an outpost this deletes the person's own files, so it needs the abort grant like stopping a thread.
	 */
	async discardWorkspace(actor: Actor, ref: string, o: { expectedComputerId?: string } = {}): Promise<{ threadId: string; status: ThreadRow["state"]; workspace: "discarded" | "pending" | "retained" }> {
		const t = await this.own(actor, ref);
		this.assertPlacement(t, o.expectedComputerId);
		await this.allow(actor, "coding:abort", t);
		if (t.state !== "archived") await this.archive(actor, ref, { discardUnsaved: true });
		else if (t.workspaceRef && !t.computeTornDownAt) await this.archive(actor, ref, { discardUnsaved: true });
		const after = await this.c.store.get(t.threadId);
		if (!after) throw new ForgeError("not_found", "This thread is archived");
		// Report the workspace's actual state, never success before deletion happened: discarded only once it is
		// gone, pending while a deferred discard is flagged for the sweep, retained if teardown was refused.
		const workspace = !after.workspaceRef || after.computeTornDownAt ? "discarded" : after.provisioning?.discardUnsaved ? "pending" : "retained";
		return { threadId: after.threadId, status: after.state, workspace };
	}

	/** A thread's recorded commands, one page at a time (oldest first; `after` is the last seq read), newest status filters included. Structured values throughout: unknown timings stay null. */
	async commands(actor: Actor, ref: string, o: { after?: number; limit?: number; status?: string; expectedComputerId?: string } = {}) {
		const t = await this.own(actor, ref);
		this.assertPlacement(t, o.expectedComputerId);
		const page = await this.c.store.commands(t.threadId, o);
		return {
			thread_id: t.threadId,
			commands: page.commands.map((c) => ({
				command_id: c.commandId,
				turn: c.turnOperation,
				kind: c.kind,
				command: c.command || null,
				cwd: c.cwd,
				destination: c.destination,
				workspace_id: c.workspaceId,
				status: c.status,
				exit_code: c.exitCode,
				started_at: c.startedAt ? new Date(c.startedAt).toISOString() : null,
				ended_at: c.endedAt ? new Date(c.endedAt).toISOString() : null,
				duration_ms: c.durationMs,
				output_ref: c.outputRef,
				output: c.output,
				meta: c.meta,
				seq: c.seq,
			})),
			total: page.total,
			next_after: page.commands.length ? page.commands.at(-1)!.seq : (o.after ?? 0),
		};
	}

	private async cancelOrb(client: OrbClient | null, orbId: string): Promise<ThreadRow["cancelState"]> {
		try {
			if (!client) return "uncertain";
			if (client.cancel) await client.cancel(orbId);
			else await client.stop(orbId);
			return "cancelled";
		} catch {
			return "uncertain";
		}
	}

	/**
	 * An Amp thread Pim didn't start, read through the person's own Amp login: its state and its messages. Null when `given` isn't an Amp thread id or page, or is one of this person's own Forge threads
	 * (and when there is no Amp login to read it with, `orb_auth`). Only agents' read tools use it, as in v1.
	 */
	async external(actor: Actor, given: string): Promise<{ threadId: string; url: string; state: string; messages: TranscriptMessage[] } | null> {
		if (actor.role === "guest") throw new ForbiddenError("coding", "guests can't use coding threads");
		const ref = threadRef(given);
		if (ref.kind !== "amp") return null;
		if (await this.c.store.find(actor.ownerId, given).then(() => true, () => false)) return null;
		const client = await this.c.orbs({ threadId: ref.id, ownerId: actor.ownerId });
		if (!client) throw new ForgeError("unsupported", "No Amp login is set up to read that thread with");
		const status = await client.state(ref.id);
		const messages: TranscriptMessage[] = [];
		let after: string | undefined;
		for (let page = 0; page < 50; page++) {
			const got = await client.messages(ref.id, after ? { after } : {});
			if (!got.length) break;
			for (const m of got) {
				const parts = m.parts ?? [{ type: "text" as const, text: m.text }];
				messages.push({ id: m.id, role: m.role, timestamp: m.at, parts: parts.flatMap((p): TranscriptMessage["parts"][number][] => (p.type === "text" ? [{ type: "text", text: p.text }] : p.type === "thinking" ? [{ type: "thinking", text: p.text }] : p.type === "toolCall" ? [{ type: "tool-call", id: p.id, name: p.name, arguments: p.arguments as never }] : [])) });
				for (const p of parts) if (p.type === "toolResult") messages.push({ id: `${m.id}:${p.id}`, role: "tool", timestamp: m.at, parts: [{ type: "tool-result", id: p.id, name: p.name, content: [{ type: "text", text: p.text }], error: p.isError }] });
			}
			after = got.at(-1)!.id;
		}
		const state = { working: "running", idle: "idle", awaiting_approval: "waiting_input", error: "failed", unknown: "running" }[status.state];
		return { threadId: ref.id, url: `https://ampcode.com/threads/${ref.id}`, state, messages };
	}

	/** The transcript's messages: the newest `tail` when asked, and one role when asked. */
	async transcript(actor: Actor, ref: string, o: { tail?: number; role?: "user" | "assistant" } = {}) {
		const t = await this.own(actor, ref);
		return { events: await this.c.store.events(t.threadId, { role: o.role, kind: "message", tail: o.tail }) };
	}

	/** The transcript as coding_transcript pages it: `offset`/`limit`/`tail`, one `role` (user, assistant, tool or notice), or a one-line `summary` of each message. */
	async transcriptPage(actor: Actor, ref: string, want: { offset?: number; limit?: number; role?: "user" | "assistant" | "tool" | "notice"; summary?: boolean; tail?: boolean; /** Also an Amp thread Pim didn't start. */ external?: boolean } = {}) {
		const outside = want.external ? await this.external(actor, ref) : null;
		if (outside) return pageTranscript(outside.messages, want);
		const t = await this.own(actor, ref);
		return pageTranscript(await this.messages(t.threadId), want);
	}

	/** The thread's whole transcript, for a page that shows it. */
	async transcriptMessages(actor: Actor, ref: string): Promise<TranscriptMessage[]> {
		return this.messages((await this.own(actor, ref)).threadId);
	}

	/**
	 * One message whole, by the id `transcriptPage` gave it, paged by lines (`offset` from 1, `limit` up to 2000) as coding_transcript_output reads it.
	 * Without an id it is the thread's last assistant message.
	 */
	async transcriptOutput(actor: Actor, ref: string, want: { id?: string; offset?: number; limit?: number; external?: boolean } = {}): Promise<{ text: string }> {
		const outside = want.external ? await this.external(actor, ref) : null;
		const messages = outside ? outside.messages : await this.messages((await this.own(actor, ref)).threadId);
		const id = want.id ?? messages.filter((m) => m.role === "assistant").at(-1)?.id;
		if (id === undefined) return { text: "" };
		const out = transcriptOutput(messages, id, want);
		if (out === null) throw new ForgeError("not_found", `No message ${id} in coding thread ${ref}'s transcript`);
		return { text: out };
	}

	/** The thread's messages as the shared transcript shape: its events' ids are their sequence numbers. A steer shows as queued from when it was sent until the turn that reads it records the real user message; from then on that message is the one shown, so the person's words appear once. */
	private async messages(threadId: string): Promise<TranscriptMessage[]> {
		const [messages, queued, delivered] = await Promise.all([
			this.c.store.events(threadId, { kind: "message" }),
			this.c.store.events(threadId, { kind: "steer.queued" }),
			this.c.store.events(threadId, { kind: "steer.delivered" }),
		]);
		const read = new Set(delivered.map((e) => String((e.data as { operationId?: unknown } | undefined)?.operationId ?? "")));
		const rows = [...messages, ...queued.filter((e) => !read.has(String((e.data as { operationId?: unknown } | undefined)?.operationId ?? "")))].sort((a, b) => Number(a.seq) - Number(b.seq));
		return rows.flatMap((e) => eventMessages(e as never));
	}

	/** The checkpoint helpers' view of the config: where the checkout is, and what runs commands in it. */
	private get dep() {
		return { db: this.c.db, compute: this.c.compute!, repoDir: this.c.repoDir };
	}

	/**
	 * What a thread changed: `git diff` from `since` (the commit it started from, by default) to its latest checkpoint (or `head`), at most 256 KiB. While a turn runs the work tree is the end of it. Each checkpoint's diff from the start is kept,
	 * so it is there once the sandbox is gone; another needs the workspace. An Amp thread has no workspace: its diff is read from the git host, of its branch (or `head`), from `since` (the default branch by default).
	 */
	async diff(actor: Actor, ref: string, o: { since?: string; head?: string } = {}): Promise<ThreadDiff> {
		let t = await this.own(actor, ref);
		if (capabilitiesOf(t.harness).diff === "remote-git-host") {
			if (isAmpProject(t.repo)) throw new ForgeError("unsupported", AMP_PROJECT_UNREACHABLE);
			const branch = o.head ?? (t.orb?.branch as string | undefined);
			const raw = branch ? await this.c.git.remoteDiff(t.repo, branch, o.since) : null;
			// The orb's work is only visible once it's on the git host: say so instead of showing an empty diff.
			const out = { source: "orb" as const, diff: (raw ?? "").slice(0, MAX_DIFF_CHARS), unpushedOrb: raw === null, since: o.since ?? null, head: raw === null ? null : (branch ?? null), truncated: (raw ?? "").length > MAX_DIFF_CHARS };
			await keepDiff(this.c.db, t.threadId, { ...out, source: "orb" });
			return out;
		}
		const storedFallback = async (since: string | null, head: string | null): Promise<ThreadDiff | null> => {
			const kept = (await this.c.db.query<Row>("select source, diff, unpushed_orb, files from pim_forge.forge_diffs where thread_id = $1 and ($2::text is null or files ->> 'since' = $2) and ($3::text is null or files ->> 'head' = $3) order by seq desc limit 1", [t.threadId, since, head])).rows[0];
			if (!kept) return null;
			const meta = (kept.files ?? {}) as { since?: string | null; head?: string | null; truncated?: boolean };
			return { source: kept.source ?? "workspace", diff: kept.diff ?? "", unpushedOrb: kept.unpushed_orb ?? false, since: meta.since ?? null, head: meta.head ?? null, truncated: meta.truncated ?? false, fallback: "stored_diff" };
		};
		if (t.workspaceRef && this.c.compute && !t.computeTornDownAt && t.teardownState !== "destroying") {
			let pinned: { pin: WorkspacePin; thread: ThreadRow } | null = null;
			try {
				pinned = await this.c.store.acquireWorkspacePin(t.threadId, "diff", `diff:${actor.ownerId}`);
			} catch {
				pinned = null;
			}
			if (pinned) {
				try {
					t = pinned.thread;
					const running = t.state === "running" || t.state === "provisioning";
					t = await ensureBase(this.dep, this.c.store, t);
					if (!running) await checkpointWorkspace(this.dep, t, null).catch(() => null);
					const handle = t.workspaceRef;
					const from = o.since ?? t.baseSha;
					const sha = async (x: string) => (await gitIn(this.dep, handle, ["rev-parse", "--verify", "--quiet", `${x}^{commit}`])).stdout.trim() || null;
					const head = o.head ? await sha(o.head) : running ? null : await sha("HEAD");
					if (o.head && !head) {
						const fallback = await storedFallback(o.since ?? null, o.head);
						if (fallback) return fallback;
						throw new ForgeError("invalid", `${o.head} isn't a commit of this thread's checkout`);
					}
					// If the live checkout is at base while a newer checkpoint exists with a stored DB diff, prefer the stored forensic diff rather than reporting an empty diff.
					if (!o.since && !o.head && from && head === from) {
						const cp = await latestCheckpoint(this.c.db, t.threadId);
						if (cp && cp.sha !== from) {
							const fallback = await storedFallback(null, cp.sha);
							if (fallback) return fallback;
						}
					}
					// Without a recorded start the diff is of the work tree against HEAD, as it always was.
					const made = from === head ? { diff: "", truncated: false } : await makeDiff(this.dep, handle, from ?? "HEAD", from ? head : null);
					if (!made) {
						const fallback = await storedFallback(o.since ?? null, o.head ?? null);
						if (fallback) return fallback;
						throw new ForgeError("invalid", `${from} isn't a commit of this thread's checkout`);
					}
					return { source: "workspace", diff: made.diff, unpushedOrb: false, since: from, head, truncated: made.truncated };
				} finally {
					await pinned.pin.release();
				}
			}
		}
		const kept = (await this.c.db.query<Row>("select source, diff, unpushed_orb, files from pim_forge.forge_diffs where thread_id = $1 and ($2::text is null or files ->> 'since' = $2) and ($3::text is null or files ->> 'head' = $3) order by seq desc limit 1", [t.threadId, o.since ?? null, o.head ?? null])).rows[0];
		if (!kept && (o.since || o.head)) throw new ForgeError("workspace_not_running", "That diff isn't kept and this thread has no running workspace");
		const meta = (kept?.files ?? {}) as { since?: string | null; head?: string | null; truncated?: boolean };
		return { source: kept?.source ?? "workspace", diff: kept?.diff ?? "", unpushedOrb: kept?.unpushed_orb ?? false, since: meta.since ?? null, head: meta.head ?? null, truncated: meta.truncated ?? false };
	}

	/**
	 * Runs a check explicitly in the thread's checkout (its tests, say) while holding a durable operation-lifetime
	 * workspace pin so no reaper or teardown can quiesce or destroy the workspace mid-command. This is the only
	 * execution a check makes: reading recorded checks never runs anything. The run is recorded as a command with
	 * its real start, end and duration, on the thread's own placement (an outpost thread's check runs on that
	 * outpost or not at all, through the routed compute its workspace handle names).
	 */
	/**
	 * Takes execution admission for one bounded operation (a check, a push or merge) on a retained workspace whose
	 * slot was released when its last turn ended: atomically, on its persisted placement, never by queueing or
	 * moving it. True when this call took the slot (the caller releases it when the operation ends); false when
	 * the slot was already held (a turn is under way) or the pool is the owner's outpost, where no hosted
	 * admission exists. A full pool refuses the operation with its workspace untouched.
	 */
	private async acquireExecution(t: ThreadRow, kind: string, genAtEntry?: string | null): Promise<{ operationId: string | null; cancelGen: string | null }> {
		const poolId = t.placement?.pool as string | undefined;
		if (!poolId) return { operationId: null, cancelGen: genAtEntry ?? null };
		const r = await this.c.scheduler.tryAcquireExecution(t.threadId, poolId, t.ownerId, null, kind);
		if (!r.held) throw new ForgeError("quota", `No execution slot is free on pool ${poolId} right now, so nothing ran; the thread's workspace is retained untouched on it and the operation can be tried again when a slot frees`);
		if (r.operationId) await this.c.store.clearRetainedSince(this.c.db, t.threadId).catch(() => {});
		// A cancel stamped while this operation was being prepared (before admission) must not become its
		// baseline: the generation moved, so nothing runs. The operation hands its ownership straight back.
		if (genAtEntry !== undefined && r.cancelGen !== genAtEntry) {
			if (r.operationId) await this.c.scheduler.releaseOperation(r.operationId, { promote: this.c.promoteOnRelease !== false });
			throw new ForgeError("conflict", "This thread was cancelled while the operation was being prepared; nothing ran");
		}
		return { operationId: r.operationId, cancelGen: r.cancelGen };
	}

	/** The thread's current cancel generation, read before preparation begins so a cancel during it is detectable at admission. */
	private async cancelGenOf(threadId: string): Promise<string | null> {
		return ((await this.c.store.get(threadId))?.provisioning?.cancelRequestedAt as string | undefined) ?? null;
	}

	/** Hands back exactly this operation's durable ownership; the slot frees only when its last operation releases. Retention restamps so storage grace runs from the last operation's end. */
	private async releaseExecution(t: ThreadRow, operationId: string | null): Promise<void> {
		if (!operationId) return;
		await this.c.scheduler.releaseOperation(operationId, { promote: this.c.promoteOnRelease !== false });
		await this.c.store.setRetainedSince(this.c.db, t.threadId, this.c.scheduler.clock()).catch(() => {});
	}

	async runCheck(actor: Actor, ref: string, command: string[], o: { expectedComputerId?: string } = {}) {
		const t = await this.own(actor, ref);
		this.assertPlacement(t, o.expectedComputerId);
		await this.allow(actor, "coding:steer", t);
		if (!this.c.compute) throw new ForgeError("workspace_not_running", "This thread has no running workspace");
		if (!command.length || command.some((c) => typeof c !== "string" || !c)) throw new ForgeError("invalid", "A check needs a command");
		const genAtEntry = await this.cancelGenOf(t.threadId);
		const { pin, thread } = await this.c.store.acquireWorkspacePin(t.threadId, "run_check", `runCheck:${actor.ownerId}`);
		// A check is execution: it takes admission on the thread's own placement (or uses the turn's), and hands
		// back only what it took.
		let execution: string | null = null;
		let admissionGen = genAtEntry;
		try {
			const acquired = await this.acquireExecution(thread, "check", genAtEntry);
			execution = acquired.operationId;
			admissionGen = acquired.cancelGen;
		} catch (error) {
			await pin.release();
			throw error;
		}
		// Cancellation: this process aborts the signal (killing the command tree in the compute provider); another
		// process aborting the thread is seen by polling the durable cancel state this check started from.
		const controller = new AbortController();
		const abortKey = randomUUID();
		let settleDone!: () => void;
		const done = new Promise<void>((r) => (settleDone = r));
		this.boundedAborts.set(abortKey, { threadId: t.threadId, controller, done });
		const cancelAtStart = admissionGen;
		const poll = setInterval(() => {
			void this.c.store.get(t.threadId).then((cur) => {
				const mark = cur?.provisioning?.cancelRequestedAt ?? null;
				if (mark !== null && mark !== cancelAtStart) controller.abort();
			}).catch(() => {});
		}, 200);
		poll.unref?.();
		const commandId = `check:${randomUUID()}`;
		const startedAt = Date.now();
		const cwd = await repoDirOf(this.c.compute, thread.workspaceRef as ComputeHandle, this.c.repoDir).catch(() => null);
		const destination = [thread.placement?.provider, thread.placement?.pool, thread.placement?.computerId ? `computer:${thread.placement.computerId}` : null].filter(Boolean).join("/");
		try {
			await this.c.store.locked(t.threadId, (q) => this.c.store.commandStarted(q, { commandId, threadId: t.threadId, ownerId: t.ownerId, kind: "check", command: command.join(" "), cwd, destination, workspaceId: thread.workspaceRef?.id ? String(thread.workspaceRef.id) : null, startedAt, meta: { via: "run_check" } }));
		} catch {}
		try {
			const handle = thread.workspaceRef as ComputeHandle;
			const r = await this.c.compute.exec(handle, command, { cwd: cwd ?? undefined, timeoutMs: 15 * 60_000, signal: controller.signal });
			const endedAt = Date.now();
			const output = redact((r.stdout + r.stderr).slice(-20_000));
			const seq = Number((await this.c.db.query<Row>("insert into pim_forge.forge_test_runs (thread_id, seq, command, exit_code, output) select $1, coalesce(max(seq), 0) + 1, $2, $3, $4 from pim_forge.forge_test_runs where thread_id = $1 returning seq", [t.threadId, command.join(" "), r.code, output])).rows[0]!.seq);
			if (controller.signal.aborted) {
				await this.c.store.commandFinished(this.c.db, commandId, { status: "cancelled", startedAt, endedAt, durationMs: endedAt - startedAt }).catch(() => {});
				return { commandId, exitCode: null, timedOut: false, status: "cancelled", durationMs: endedAt - startedAt, startedAt, endedAt, cwd, destination, outputRef: null, summary: null, output: "" };
			}
			const status = r.timedOut === true ? "timed_out" : r.code === 0 ? "completed" : "failed";
			await this.c.store.commandFinished(this.c.db, commandId, { status: status as never, exitCode: r.code, startedAt, endedAt, durationMs: endedAt - startedAt, outputRef: `test_run:${seq}`, output }).catch(() => {});
			return { commandId, exitCode: r.code, timedOut: r.timedOut === true, status, durationMs: endedAt - startedAt, startedAt, endedAt, cwd, destination, outputRef: `test_run:${seq}`, summary: parseTestSummary(output) ?? null, output };
		} catch (error) {
			const endedAt = Date.now();
			if (controller.signal.aborted) {
				// Terminal cancellation wins: the command row was already finalized cancelled by the abort (and the
				// finish below is fenced to still-running rows), so a late exit can never overwrite it.
				await this.c.store.commandFinished(this.c.db, commandId, { status: "cancelled", startedAt, endedAt, durationMs: endedAt - startedAt }).catch(() => {});
				return { commandId, exitCode: null, timedOut: false, status: "cancelled", durationMs: endedAt - startedAt, startedAt, endedAt, cwd, destination, outputRef: null, summary: null, output: "" };
			}
			await this.c.store.commandFinished(this.c.db, commandId, { status: "failed", startedAt, endedAt, durationMs: endedAt - startedAt, output: error instanceof Error ? error.message : String(error) }).catch(() => {});
			throw error;
		} finally {
			clearInterval(poll);
			this.boundedAborts.delete(abortKey);
			settleDone();
			await this.releaseExecution(thread, execution);
			await pin.release();
		}
	}

	/** The check runner's earlier name, for the internal route a split-role runner asks Forge through. */
	async runTests(actor: Actor, ref: string, command: string[], o: { expectedComputerId?: string } = {}) {
		return this.runCheck(actor, ref, command, o);
	}

	/** The thread's test runs, oldest first, each with the counts its runner printed when they can be read. */
	async tests(actor: Actor, ref: string): Promise<{ seq: number; command: string; exit_code: number | null; output: string; at: string; summary: TestSummary | null }[]> {
		const t = await this.own(actor, ref);
		return (await this.c.db.query<Row>("select seq, command, exit_code, output, at from pim_forge.forge_test_runs where thread_id = $1 order by seq", [t.threadId])).rows.map((r) => ({ seq: Number(r.seq), command: r.command, exit_code: r.exit_code, output: r.output, at: r.at, summary: parseTestSummary(r.output) ?? null }));
	}

	/** What a push takes is HEAD, so the work the agent left uncommitted is committed first (a checkpoint); a thread whose turn is running is left alone, its work isn't finished. */
	private async commitWork(t: ThreadRow): Promise<void> {
		if (t.state === "running" || t.state === "provisioning" || !t.workspaceRef) return;
		try {
			await checkpointWorkspace(this.dep, await ensureBase(this.dep, this.c.store, t), null);
		} catch {
			// A workspace that can't be looked at is pushed as it is.
		}
	}

	/** Permission, then (when the grant says so) a human's yes. A permission is not an approval: both are required where policy says. */
	private async gate(actor: Actor, permission: Permission, action: string, t: ThreadRow): Promise<{ approvalId: string } | null> {
		const d = await this.allow(actor, permission, t);
		// Refused before anyone is asked to approve what Pim has no way to do.
		if (isAmpProject(t.repo)) throw new ForgeError("unsupported", AMP_PROJECT_UNREACHABLE);
		if (d.requiresApproval && !(await this.c.authz.approved(t.threadId, action))) return { approvalId: await this.c.authz.requestApproval(t.threadId, action) };
		return null;
	}

	/** Pim pushes only for a thread with a workspace of its own, and not before it has had one: what waits for its first sandbox has nothing to push, and no approval is asked for it. */
	private assertStarted(t: ThreadRow): void {
		if (!capabilitiesOf(t.harness).forgePush) throw new ForgeError("unsupported", "Pim can't push or merge an Amp thread: Amp pushes with its own credentials");
		if (!this.hasWorkspace(t) && (t.state === "provisioning" || t.state === "queued")) throw new ForgeError("workspace_not_running", "This thread has no running workspace");
	}

	/** Whether the thread's sandbox is there to run commands in. */
	private hasWorkspace(t: ThreadRow): boolean {
		return !!t.workspaceRef && !!this.c.compute && !t.computeTornDownAt && t.teardownState !== "destroying";
	}

	/**
	 * Acquires and pins the thread's sandbox for the full lifetime of a `push` or `merge` operation, returning `{ handle, pin }` so callers release the pin in `finally`.
	 * One given back (idle past the grace, or the thread failed or waited for a login) or lost is asked for again: the worker makes it and restores the checkout from the thread's last autosave, without a turn.
	 */
	private async workspaceOf(t: ThreadRow, purpose: "push" | "merge"): Promise<{ handle: ComputeHandle; pin: WorkspacePin; execution: string | null }> {
		const genAtEntry = await this.cancelGenOf(t.threadId);
		if (!capabilitiesOf(t.harness).forgePush) throw new ForgeError("unsupported", "Pim can't push or merge an Amp thread: Amp pushes with its own credentials");
		if (!this.c.compute || t.state === "archived") throw new ForgeError("workspace_not_running", "This thread has no running workspace");
		if (this.hasWorkspace(t)) {
			try {
				const pinned = await this.c.store.acquireWorkspacePin(t.threadId, purpose, `${purpose}:${t.ownerId}`);
				const exists = await this.c.compute.find(pinned.thread.workspaceRef.tag ?? t.threadId).then((h) => h !== null, () => true);
				if (exists) {
					// Execution admission for the push or merge, taken under the pin on the thread's placement.
					try {
						return { handle: pinned.thread.workspaceRef as ComputeHandle, pin: pinned.pin, execution: (await this.acquireExecution(pinned.thread, purpose, genAtEntry)).operationId };
					} catch (error) {
						await pinned.pin.release();
						throw error;
					}
				}
				await pinned.pin.release();
			} catch (error) {
				if (error instanceof ForgeError && error.code === "quota") throw error;
				// Workspace disappeared or entered destroying; fall through to revive.
			}
		}
		const operationId = `revive-${randomUUID()}`;
		await this.c.store.locked(t.threadId, async (q, cur) => {
			const restore = cur.state === "failed" || cur.state === "waiting_input" ? { state: cur.state, reason: cur.stateReason, detail: cur.stateDetail } : null;
			await this.c.store.enqueueInbox(q, t.threadId, operationId, "revive", { restore });
			await this.markWorkspaceActive(q, t.threadId);
		});
		const until = Date.now() + (this.c.reviveWaitMs ?? 3 * 60_000);
		for (;;) {
			const r = (await this.c.db.query<Row>("select t.workspace_ref, t.state, t.state_reason, t.state_detail, i.status from pim_forge.forge_threads t join pim_forge.forge_inbox i on i.thread_id = t.thread_id and i.operation_id = $2 where t.thread_id = $1", [t.threadId, operationId])).rows[0];
			if (r?.status === "done" && r.workspace_ref) {
				const pinned = await this.c.store.acquireWorkspacePin(t.threadId, purpose, `${purpose}:${t.ownerId}`, 30_000, String(r.workspace_ref.id));
				try {
					return { handle: pinned.thread.workspaceRef as ComputeHandle, pin: pinned.pin, execution: (await this.acquireExecution(pinned.thread, purpose, genAtEntry)).operationId };
				} catch (error) {
					await pinned.pin.release();
					throw error;
				}
			}
			if (r?.state === "failed" && r.state_reason && ["provision_failed", "checkout_failed", "restore_failed", "compute_quota", "queue_timeout", "no_backend"].includes(r.state_reason) && r.status !== "done") throw new ForgeError("workspace_not_running", `This thread's workspace couldn't be made again: ${r.state_reason}${r.state_detail ? ` (${String(r.state_detail).slice(0, 300)})` : ""}`);
			if (Date.now() > until) throw new ForgeError("workspace_not_running", "This thread's workspace is being made again; try again in a moment");
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
	}

	/** The commit the thread's work is at that isn't in a sandbox: its newest checkpoint, else what its autosave bundled. */
	private async savedHead(t: ThreadRow): Promise<string | null> {
		const a = (await this.c.db.query<Row>("select head_sha from pim_forge.forge_autosaves where thread_id = $1", [t.threadId])).rows[0];
		return (await latestCheckpoint(this.c.db, t.threadId))?.sha ?? (a?.head_sha as string | undefined) ?? null;
	}

	/** Whether the branch the thread pushed already holds all its work, so a push or a merge needs no sandbox: the host has it (and the autosave holds no uncommitted worktree edits). */
	private async onHost(t: ThreadRow): Promise<boolean> {
		if (!t.lastPushedSha || !t.branch) return false;
		const a = (await this.c.db.query<Row>("select head_sha, manifest from pim_forge.forge_autosaves where thread_id = $1", [t.threadId])).rows[0];
		if (a?.manifest?.worktreeSha) return false;
		const saved = await this.savedHead(t);
		return (saved === null || saved === t.lastPushedSha) && (await this.c.git.hasBranch(t.repo, t.branch));
	}

	/** Pushes the thread's work to its own branch. `branch`, when given, must be that branch: a thread writes no other, and never the default. */
	async push(actor: Actor, ref: string, o: { branch?: string } = {}): Promise<Gated<{ outcome: "pushed" | "unchanged"; sha: string; branch: string }>> {
		const t = await this.own(actor, ref);
		this.assertStarted(t);
		const pending = await this.gate(actor, "coding:push", "push", t);
		if (pending) return { status: "approval_required", ...pending };
		const branch = o.branch ?? t.branch ?? "";
		assertPushBranch(branch, await this.c.git.defaultBranch(t.repo), ownBranch(t));
		// The work is already on the host (the thread's branch was pushed at its last turn's end): nothing is brought back to push it again.
		if (branch === t.branch && !this.hasWorkspace(t) && (await this.onHost(t))) {
			await this.c.authz.consumeApproval(t.threadId, "push");
			return { status: "done", outcome: "unchanged", sha: t.lastPushedSha!, branch };
		}
		const { handle: ws, pin, execution } = await this.workspaceOf(t, "push");
		try {
			await this.commitWork((await this.c.store.get(t.threadId)) ?? t);
			const r = await this.c.git.push(ws, t.repo, branch);
			if (branch === t.branch) await this.c.store.locked(t.threadId, (q) => this.c.store.patch(q, t.threadId, { last_pushed_sha: r.sha }));
			await this.c.authz.consumeApproval(t.threadId, "push");
			return { status: "done", ...r, branch };
		} finally {
			await this.releaseExecution(t, execution);
			await pin.release();
		}
	}

	async openPullRequest(actor: Actor, ref: string, title?: string, body?: string): Promise<Gated<{ url: string; number: number; title: string; base: string; head: string }>> {
		const t = await this.own(actor, ref);
		const pending = await this.gate(actor, "coding:pr", "pr", t);
		if (pending) return { status: "approval_required", ...pending };
		const pr = await openThreadPullRequest(this.c, t, title, body);
		await this.c.authz.consumeApproval(t.threadId, "pr");
		return { status: "done", ...pr };
	}

	/**
	 * The only way onto the default branch: fast-forward, else rebase, never force; a conflict aborts and changes nothing.
	 * A sandbox thread's branch is pushed first if its own push didn't leave it on the host; an Amp thread's work is already on the host, pushed by Amp, so it is merged from there. The agents themselves push their own branch and open a pull request; merging requires user authorization, applicable approvals and repository branch protection.
	 */
	async merge(actor: Actor, ref: string): Promise<Gated<{ outcome: "merged" | "conflict"; method?: string; detail?: string; sha?: string; base: string }>> {
		const t = await this.own(actor, ref);
		const remote = capabilitiesOf(t.harness).family === "remote-orb";
		const branch = remote ? ((t.orb?.branch as string | undefined) ?? null) : t.branch;
		if (!remote) this.assertStarted(t);
		const pending = await this.gate(actor, "coding:merge", "merge", t);
		if (pending) return { status: "approval_required", ...pending };
		const base = await this.c.git.defaultBranch(t.repo);
		// A sandbox thread whose branch already holds all its work is merged from the host; otherwise its sandbox is brought back and pinned to push it first.
		const pinned = remote || (!this.hasWorkspace(t) && (await this.onHost(t))) ? null : await this.workspaceOf(t, "merge");
		try {
			const ws = pinned?.handle ?? null;
			if (!ws && (!branch || !(await this.c.git.hasBranch(t.repo, branch)))) throw new ForgeError("not_pushed", remote ? "The Amp thread's branch isn't on the git host yet" : "The thread's branch isn't on the git host yet");
			if (branch === base) throw new ForgeError("push_refused", `${base} is the default branch`);
			assertPushBranch(branch!, base, remote ? branch : ownBranch(t));
			// A branch an Amp thread follows was chosen by the agent and recorded earlier: it is checked again, not trusted from the row.
			if (remote) {
				const refused = await refuseFollowedBranch({ db: this.c.db, git: this.c.git }, t, branch!);
				if (refused !== null) throw new ForgeError("push_refused", refused);
			}
			if (ws) {
				await this.commitWork((await this.c.store.get(t.threadId)) ?? t);
				const pushed = await this.c.git.push(ws, t.repo, branch!);
				await this.c.store.locked(t.threadId, (q) => this.c.store.patch(q, t.threadId, { last_pushed_sha: pushed.sha }));
			}
			const r = await this.c.git.mergeBranch(t.repo, branch!);
			if (r.outcome === "merged") await this.c.authz.consumeApproval(t.threadId, "merge");
			return { status: "done", ...r, base };
		} finally {
			if (pinned) await this.releaseExecution(t, pinned.execution);
			await pinned?.pin.release();
		}
	}

	/**
	 * Archive stops the turn, cuts credentials and frees execution admission, and retains the workspace exactly
	 * as it is — files and harness session included, on an outpost and in the cloud alike — with transcript,
	 * diffs, tests and checkpoints readable. Archiving never deletes workspace files; a capped backup is not a
	 * retained workspace, so nothing is torn down here. Deletion is the separate explicit discard
	 * (`discardUnsaved: true`, via `discardWorkspace`), which backs up fail-closed first unless discarding.
	 */
	async archive(actor: Actor, ref: string, o: { discardUnsaved?: boolean; expectedComputerId?: string } = {}): Promise<void> {
		const t = await this.own(actor, ref);
		this.assertPlacement(t, o.expectedComputerId);
		const discardUnsaved = o.discardUnsaved === true;
		// Bounded operations stop first and are acknowledged: signal this process's checks, stamp the shared
		// cancel generation for every other process's poll. Admission is released only after they settle (or the
		// bounded wait expires, leaving their ownership — and the slot — intact until they do).
		this.signalCancel(t.threadId);
		await this.c.store.locked(t.threadId, async (q, cur) => {
			await this.stampCancel(q, t.threadId);
			if (cur.state === "archived") {
				if (discardUnsaved && !cur.provisioning?.discardUnsaved) {
					await q.query("update pim_forge.forge_threads set provisioning = coalesce(provisioning, '{}'::jsonb) || jsonb_build_object('discardUnsaved', true) where thread_id = $1", [t.threadId]);
				}
				return;
			}
			if (cur.state === "running") await this.c.store.patch(q, t.threadId, { cancel_state: "requested" });
			await this.c.store.revokeCredentials(q, t.threadId);
			await q.query("delete from pim_forge.forge_inbox where thread_id = $1 and status = 'pending'", [t.threadId]);
			await this.c.store.cancelRunningCommands(q, t.threadId);
			if (discardUnsaved) await q.query("update pim_forge.forge_threads set provisioning = coalesce(provisioning, '{}'::jsonb) || jsonb_build_object('discardUnsaved', true) where thread_id = $1", [t.threadId]);
			await q.query("update pim_forge.forge_threads set state = 'archived', archived_at = now(), updated_at = now() where thread_id = $1", [t.threadId]);
			await this.c.store.emit(q, "projection", `archived:${t.threadId}`, t.threadId, { type: "coding.archived", threadId: t.threadId });
		});
		await this.c.db.query("select pg_notify('pim_forge_cancel', $1)", [t.threadId]);
		this.c.onCancel?.(t.threadId);
		await this.drainBoundedOps(t.threadId);
		await this.c.scheduler.release(t.threadId, "archived", { promote: this.c.promoteOnRelease !== false });
		// Retain the workspace: no teardown, no backup-as-substitute. Only an explicit discard deletes files.
		if (!discardUnsaved) return;
		// A deferred discard is flagged above (provisioning.discardUnsaved) for the forge role's sweep to
		// execute; it is reported pending by discardWorkspace until the workspace is actually gone.
		if (this.c.deferTeardown) return;
		await this.teardownCompute(actor, ref, { discardUnsaved }).catch((error) => console.error(JSON.stringify({ event: "pim.forge.teardown_failed", thread: t.threadId, error: String(error?.message ?? error).slice(0, 300) })));
	}

	/**
	 * Records the branch the remote orb pushed to, so its diff, pull request and merge can follow it, if it is this thread's to follow (`refuseOrbBranch`): a name the orb made since the thread began and that no other thread
	 * follows, never the default branch. Returns whether it was recorded.
	 */
	async recordOrbBranch(threadId: string, branch: string): Promise<boolean> {
		const t = await this.c.store.get(threadId);
		if (!t?.orb || (await refuseOrbBranch(this.c, t, branch)) !== null) return false;
		await this.c.store.locked(threadId, async (q, cur) => {
			if (cur.orb) await this.c.store.patch(q, threadId, { orb: { ...cur.orb, branch } });
		});
		return true;
	}

	/**
	 * Deletes the workspace compute under a strict DB-expiry fenced thread lease, operation-pin check, provider freeze (`quiesce`), and immutable two-phase `destroy_intent`, verifying or creating a self-contained durable backup fail-closed unless `discardUnsaved` is explicitly true.
	 * Refuses destruction if a turn, worker, active workspace pin, or live OS writer holds the workspace, if the provider cannot safely quiesce, if lease expires or is taken over, or if non-regenerable local files remain unbacked.
	 */
	async teardownCompute(actor: Actor, ref: string, o: { discardUnsaved?: boolean } = {}): Promise<void> {
		const initial = await this.own(actor, ref);
		if (!initial.workspaceRef || !this.c.compute || initial.computeTornDownAt) return;
		// An outpost workspace is the person's own persistent files: without an explicit discard, teardown leaves them exactly where they are.
		const discardWanted = o.discardUnsaved === true || initial.provisioning?.discardUnsaved === true;
		if (!discardWanted && initial.placement?.pool && (await this.c.scheduler.isOutpostPool(initial.placement.pool, initial.ownerId, initial.placement.computerId))) return;
		const compute = this.c.compute;

		const holder = `teardown-${randomUUID()}`;
		const epoch = await this.c.store.acquireLease(initial.threadId, holder, 60_000);
		if (epoch === null) {
			throw new AutosaveError("teardown_aborted", "Thread lease is held by an active turn or worker; retaining workspace", true);
		}
		let leaseAlive = true;
		let leaseError: string | null = null;
		const renewTimer = setInterval(() => {
			void this.c.store
				.renewLease(initial.threadId, holder, epoch, 60_000)
				.then((ok: boolean) => {
					if (!ok) {
						leaseAlive = false;
						leaseError = "teardown lease lost or expired";
					}
				})
				.catch((error: unknown) => {
					leaseAlive = false;
					leaseError = `teardown lease renewal failed: ${error instanceof Error ? error.message : String(error)}`;
				});
		}, 15_000);
		renewTimer.unref?.();
		const assertLease = () => {
			if (!leaseAlive) throw new LeaseLostError(leaseError ?? "teardown lease lost");
		};

		let enteredQuiescing = false;
		let quiesceGen: number | null = null;
		let quiesce: QuiesceHandle | null = null;
		let quiesceHandle: ComputeHandle | null = null;
		let committedDestroy = false;
		try {
			const gate = await this.c.store.fenced(
				initial.threadId,
				epoch,
				async (q, cur) => {
					if (!cur.workspaceRef || cur.computeTornDownAt) return { skip: true as const };
					if (cur.state === "running") {
						throw new AutosaveError("teardown_aborted", "Thread is actively running; refusing to destroy workspace", true);
					}
					const activeRuns = Number((await q.query<Row>("select count(*) as n from pim_forge.forge_harness_runs where thread_id = $1 and status = 'running'", [cur.threadId])).rows[0]!.n);
					if (activeRuns > 0) {
						throw new AutosaveError("teardown_aborted", "A harness turn is still running; refusing to destroy workspace", true);
					}
					if (await this.c.store.hasActiveWorkspacePin(q, cur.threadId)) {
						throw new AutosaveError("teardown_aborted", "An active workspace operation pin is held; refusing to destroy workspace", true);
					}
					const discard = o.discardUnsaved === true || cur.provisioning?.discardUnsaved === true;
					if (cur.teardownState === "destroying" && cur.destroyIntent && cur.workspaceRef.id === cur.destroyIntent.workspaceId) {
						return { skip: false as const, alreadyDestroying: true as const, thread: cur, discard, quiesceGen: cur.destroyIntent.generation, intent: cur.destroyIntent };
					}
					const nextGen = cur.workspaceGeneration + 1;
					await q.query("update pim_forge.forge_threads set teardown_state = 'quiescing', workspace_generation = $2, updated_at = now() where thread_id = $1", [cur.threadId, nextGen]);
					enteredQuiescing = true;
					quiesceGen = nextGen;
					return { skip: false as const, alreadyDestroying: false as const, thread: { ...cur, workspaceGeneration: nextGen, teardownState: "quiescing" as const }, discard, quiesceGen: nextGen, intent: null as DestroyIntent | null };
				},
				holder,
			);
			if (gate.skip) return;

			const handle = gate.thread.workspaceRef as ComputeHandle;
			let intent: DestroyIntent;
			if (gate.alreadyDestroying && gate.intent) {
				intent = gate.intent;
				committedDestroy = true;
			} else {
				if (!gate.discard) {
					assertLease();
					// Judged on this workspace's own provider, not on an unrelated backend sharing the routed compute.
					const exact = resolveComputeForHandle(compute, handle);
					if (!exact?.quiesce || !exact.destroySafe) {
						throw new AutosaveError("quiesce_unsupported", "Compute provider does not support safe workspace quiescence/freeze; retaining workspace", false);
					}
					try {
						quiesce = await exact.quiesce(handle);
						quiesceHandle = handle;
					} catch (error) {
						if (error instanceof WorkspaceBusyError) {
							const reason = error.code === "quiesce_unverifiable" ? "quiesce_unsupported" : "workspace_busy";
							throw new AutosaveError(reason, error.message, reason === "workspace_busy");
						}
						throw error;
					}
					const frozenDep = { ...this.dep, quiesceToken: quiesce.token };
					assertLease();
					const outcome = await autosaveWorkspace({ ...frozenDep, objects: this.c.objects }, gate.thread, { forDestroy: true });
					assertLease();
					const after = await inspectWorkspaceState(frozenDep, handle, gate.thread);
					if (after.fingerprint !== outcome.fingerprint) {
						throw new AutosaveError("workspace_mutated", "Workspace changed between backup and teardown; retaining workspace", true);
					}
					if (after.unbackedLocalRefs.length > 0) {
						throw new AutosaveError("unbacked_local_refs", `Retaining workspace: ${after.unbackedLocalRefs.length} unbacked local ref(s) remain`, false);
					}
					if (after.retainedLocalPaths.length > 0) {
						throw new AutosaveError("unbacked_local_files", `Retaining workspace: ${after.retainedLocalPaths.length} unbacked local path(s) remain`, false);
					}
				}

				intent = {
					workspaceId: String(handle.id),
					tag: String(handle.tag),
					instanceId: quiesce?.instanceId ?? null,
					quiesceToken: quiesce?.token ?? `discard-${randomUUID()}`,
					generation: gate.quiesceGen,
					reason: gate.thread.state === "archived" ? "archived" : "teardown",
				};

				assertLease();
				const canDestroy = await this.c.store.fenced(
					initial.threadId,
					epoch,
					async (q, cur) => {
						if (!cur.workspaceRef || cur.computeTornDownAt || String(cur.workspaceRef.id) !== intent.workspaceId) return false;
						if (cur.teardownState !== "quiescing" || cur.workspaceGeneration !== gate.quiesceGen) {
							throw new AutosaveError("teardown_aborted", "Workspace received concurrent activity before teardown; aborting destruction", true);
						}
						if (cur.state === "running") {
							throw new AutosaveError("teardown_aborted", "Thread started running before teardown; aborting destruction", true);
						}
						const activeRuns = Number((await q.query<Row>("select count(*) as n from pim_forge.forge_harness_runs where thread_id = $1 and status = 'running'", [cur.threadId])).rows[0]!.n);
						if (activeRuns > 0) {
							throw new AutosaveError("teardown_aborted", "A harness run became active before teardown; aborting destruction", true);
						}
						if (await this.c.store.hasActiveWorkspacePin(q, cur.threadId)) {
							throw new AutosaveError("teardown_aborted", "An active workspace pin was acquired before teardown; aborting destruction", true);
						}
						if (cur.state !== "archived") {
							const pendingInbox = Number((await q.query<Row>("select count(*) as n from pim_forge.forge_inbox where thread_id = $1 and status in ('pending', 'sending')", [cur.threadId])).rows[0]!.n);
							if (pendingInbox > 0) {
								throw new AutosaveError("teardown_aborted", "Thread received new input before teardown; aborting destruction", true);
							}
						}
						await q.query(
							"update pim_forge.forge_threads set teardown_state = 'destroying', destroy_intent = $2, lease_expires_at = now() + interval '120 seconds', updated_at = now() where thread_id = $1",
							[cur.threadId, JSON.stringify(intent)],
						);
						return true;
					},
					holder,
				);
				if (!canDestroy) return;
				enteredQuiescing = false;
				committedDestroy = true;
			}

			if (gate.discard) {
				await compute.destroy(handle);
			} else {
				try {
					const exact = resolveComputeForHandle(compute, handle);
					if (!exact?.destroySafe) throw new AutosaveError("quiesce_unsupported", "Compute provider does not support safe workspace destruction; retaining workspace", false);
					await exact.destroySafe(handle, { token: intent.quiesceToken, ...(intent.instanceId ? { instanceId: intent.instanceId } : {}) });
				} catch (error) {
					if (error instanceof WorkspaceBusyError && error.code === "session_not_frozen") {
						await this.c.store.locked(initial.threadId, async (q, cur) => {
							if (cur.teardownState === "destroying" && cur.workspaceGeneration === intent.generation && cur.destroyIntent?.quiesceToken === intent.quiesceToken) {
								await this.c.store.patch(q, cur.threadId, { teardown_state: "none", destroy_intent: null });
							}
						});
					}
					throw error;
				}
			}
			// Finalize strictly matching the exact committed destroy intent (unique quiesceToken + workspaceId + instanceId; never clobbering another workspace).
			await this.c.store.locked(initial.threadId, async (q, cur) => {
				if (
					cur.teardownState !== "destroying" ||
					!cur.workspaceRef ||
					String(cur.workspaceRef.id) !== intent.workspaceId ||
					cur.destroyIntent?.quiesceToken !== intent.quiesceToken ||
					(cur.destroyIntent?.instanceId ?? null) !== (intent.instanceId ?? null)
				) {
					return;
				}
				await q.query("update pim_forge.forge_threads set compute_torn_down_at = now(), teardown_state = 'none', destroy_intent = null, updated_at = now() where thread_id = $1", [initial.threadId]);
			});
		} finally {
			clearInterval(renewTimer);
			if (quiesce && quiesceHandle && !committedDestroy) {
				await resolveComputeForHandle(compute, quiesceHandle)?.unfreeze?.(quiesceHandle, quiesce).catch(() => {});
			}
			if (enteredQuiescing && quiesceGen !== null) {
				await this.c.store
					.fenced(
						initial.threadId,
						epoch,
						async (q, cur) => {
							if (cur.teardownState === "quiescing" && cur.workspaceGeneration === quiesceGen) {
								await q.query("update pim_forge.forge_threads set teardown_state = 'none', updated_at = now() where thread_id = $1", [initial.threadId]);
							}
						},
						holder,
					)
					.catch(() => {});
			}
			await this.c.store.releaseLease(initial.threadId, holder, epoch).catch(() => {});
		}
	}

	/** An Amp attachment the worker mirrored into Objects (an image or a video the remote agent made), for the person who owns the thread. Null when there is none by that name. */
	async attachment(actor: Actor, ref: string, hash: string): Promise<{ bytes: Uint8Array; contentType: string } | null> {
		const t = await this.own(actor, ref);
		if (!/^[0-9a-f]{32}$/.test(hash)) return null;
		const got = await this.c.objects.get(`forge/${t.threadId}/attachments/${hash}`);
		return got ? { bytes: got.body, contentType: got.metadata.contentType } : null;
	}

	/** Deletes stored artifacts (autosave bundle) only; the transcript stays. */
	async deleteArtifacts(actor: Actor, ref: string): Promise<void> {
		const t = await this.own(actor, ref);
		const a = (await this.c.db.query<Row>("delete from pim_forge.forge_autosaves where thread_id = $1 returning object_key", [t.threadId])).rows[0];
		if (a) await this.c.objects.delete(a.object_key);
	}

	/** Deletes the branch on the git host: its own operation, needing the push grant. */
	async deleteRemoteBranch(actor: Actor, ref: string): Promise<void> {
		const t = await this.own(actor, ref);
		await this.allow(actor, "coding:push", t);
		if (!t.branch) throw new ForgeError("not_pushed", "This thread has no branch of its own");
		assertPushBranch(t.branch, await this.c.git.defaultBranch(t.repo), ownBranch(t));
		await this.c.git.deleteBranch(t.repo, t.branch);
	}

	/** The checkout's work is checkpointed (when clean to commit) and durably backed up to Objects via binary transfer with integrity verification; throws on any failure. */
	async autosave(threadId: string): Promise<void> {
		const t = await this.c.store.get(threadId);
		if (!t?.workspaceRef || !this.c.compute || t.computeTornDownAt) return;
		await this.commitWork(t);
		const latest = (await this.c.store.get(threadId)) ?? t;
		await autosaveWorkspace({ ...this.dep, objects: this.c.objects }, latest);
	}

	/** Hands undelivered outbox rows to `deliver` (the originating chat's inbox, the cost ledger), exactly one consumer per row. A consumer names the `topics` it handles; Live reads projections from the outbox without consuming them (see `@pim/server`). */
	async deliverOutbox(deliver: (row: { id: number; topic: string; dedupeKey: string; payload: any }) => Promise<void>, limit = 100, topics?: readonly OutboxTopic[]): Promise<number> {
		return tx(this.c.db, async (q) => {
			const rows = (await q.query<Row>("select * from pim_forge.forge_outbox where delivered_at is null and ($2::text[] is null or topic = any($2)) order by id limit $1 for update skip locked", [limit, topics ?? null])).rows;
			for (const r of rows) {
				await deliver({ id: Number(r.id), topic: r.topic, dedupeKey: r.dedupe_key, payload: r.payload });
				await q.query("update pim_forge.forge_outbox set delivered_at = now() where id = $1", [r.id]);
			}
			return rows.length;
		});
	}
}
