// Forge's thread store: fenced PostgreSQL rows in place of CodingThreadDO's SQLite.
// Every write that steps a thread goes through `fenced`, which names the lease epoch it was granted, so two workers never step one thread.
import { randomUUID } from "node:crypto";
import { redact } from "@pim/shared/redact";
import { type Db, type Queryable, type Row, tx } from "./db";
import { ForgeError, LeaseLostError } from "./errors";
import { codingThreadId, threadRef } from "./identity";
import { type Harness } from "./harnesses";
import { completionWake } from "./wakes";

export type ThreadState = "provisioning" | "queued" | "idle" | "running" | "waiting_input" | "failed" | "archived";

export type StartInput = {
	ownerId: string;
	operationId: string;
	harness: Harness;
	task: string;
	repo: string;
	ref?: string | null;
	chatId?: string | null;
	createdBy: string;
	budgetUsd?: number | null;
	limits?: object | null;
	profile?: object | null;
};

/** Immutable two-phase destroy intent recorded atomically when transitioning `quiescing -> destroying`, tying idempotent deletion strictly to one exact workspace handle, provider instance, freeze token, and generation. */
export type DestroyIntent = {
	workspaceId: string;
	tag: string;
	instanceId: string | null;
	quiesceToken: string;
	generation: number;
	reason: string;
	headSha?: string | null;
	objectKey?: string | null;
	sha256?: string | null;
	clean?: string | null;
};

/** Operation-lifetime pin preventing any reaper or teardown from quiescing or deleting a workspace while an active non-harness command (`runTests`, `push`, `merge`, `diff`) or turn holds it. */
export type WorkspacePin = {
	pinId: string;
	threadId: string;
	workspaceId: string;
	release: () => Promise<void>;
};

export type ThreadRow = {
	threadId: string;
	ownerId: string;
	startOperation: string;
	harness: Harness;
	state: ThreadState;
	stateReason: string | null;
	stateDetail: string | null;
	task: string;
	repo: string;
	ref: string | null;
	branch: string | null;
	baseSha: string | null;
	lastPushedSha: string | null;
	pullRequest: { url: string; number: number } | null;
	/** Authority for one existing PR head in this exact repository, separate from the generated branch. */
	pullRequestGrant: { repo: string; number: number; branch: string; grantedBy: string } | null;
	chatId: string | null;
	createdBy: string;
	workspaceRef: any;
	placement: any;
	orb: { threadId: string; url: string; client?: string; /** The operation whose turn is running on the remote thread. */ turn?: string; /** The total dollars the orb has reported so far, so each sync records only the difference. */ reportedUsd?: number; /** The branch Amp pushed its work to, once known. */ branch?: string; /** The names of the branches the git host had before the thread began, which are not the thread's to follow (`refuseOrbBranch`); absent when the host could not be read. */ baseline?: string[] } | null;
	provisioning: any;
	budgetUsd: number | null;
	spentUsd: number;
	consecutiveInterrupts: number;
	profile: any;
	/** The model the thread ran on last and whether it was asked for (`explicit`) or the default's, as the page shows it. */
	resolvedProfile: { provider: string; model: string; source: "explicit" | "default" } | null;
	/** The thread this one continues from, if any. */
	parentId: string | null;
	gatewayNonce: string;
	leaseHolder: string | null;
	leaseEpoch: number;
	cancelState: "none" | "requested" | "cancelled" | "uncertain";
	/** Monotonically bumped on every workspace-touching operation (steer, continue, turn start, quiesce) to coordinate teardown atomicity. */
	workspaceGeneration: number;
	/** Coordinated teardown barrier: `quiescing` during final pre-destroy backup, `destroying` once committed to irreversible deletion with a verified backup. */
	teardownState: "none" | "quiescing" | "destroying";
	/** Immutable committed destroy intent owned across crash/lease retries when `teardownState === "destroying"`. */
	destroyIntent: DestroyIntent | null;
	archivedAt: Date | null;
	computeTornDownAt: Date | null;
	/** Epoch milliseconds. */
	createdAt: number;
	updatedAt: number;
	lastSeenAt: number | null;
};

export const toThread = (r: Row): ThreadRow => ({
	threadId: r.thread_id,
	ownerId: r.owner_id,
	startOperation: r.start_operation,
	harness: r.harness,
	state: r.state,
	stateReason: r.state_reason,
	stateDetail: r.state_detail,
	task: r.task,
	repo: r.repo,
	ref: r.ref,
	branch: r.branch,
	baseSha: r.base_sha,
	lastPushedSha: r.last_pushed_sha,
	pullRequest: r.pull_request,
	pullRequestGrant: r.pull_request_grant ?? null,
	chatId: r.chat_id,
	createdBy: r.created_by,
	workspaceRef: r.workspace_ref,
	placement: r.placement,
	orb: r.orb,
	provisioning: r.provisioning,
	budgetUsd: r.budget_usd === null ? null : Number(r.budget_usd),
	spentUsd: Number(r.spent_usd),
	consecutiveInterrupts: r.consecutive_interrupts,
	profile: r.profile,
	resolvedProfile: r.resolved_profile ?? null,
	parentId: r.limits?.parent ?? null,
	gatewayNonce: r.gateway_nonce,
	leaseHolder: r.lease_holder,
	leaseEpoch: Number(r.lease_epoch),
	cancelState: r.cancel_state,
	workspaceGeneration: Number(r.workspace_generation ?? 0),
	teardownState: (r.teardown_state as "none" | "quiescing" | "destroying") ?? "none",
	destroyIntent: (r.destroy_intent as DestroyIntent | null) ?? null,
	archivedAt: r.archived_at,
	computeTornDownAt: r.compute_torn_down_at,
	createdAt: new Date(r.created_at).getTime(),
	updatedAt: new Date(r.updated_at).getTime(),
	lastSeenAt: r.last_seen_at ? new Date(r.last_seen_at).getTime() : null,
});

/** What a model_call event says about the call, for the ledger: the model and the cache tiers of its tokens, when the harness reported them. */
function ledgerDetail(data: object | undefined): { model?: string; cacheReadTokens?: number; cacheWriteTokens?: number } {
	const d = (data ?? {}) as Record<string, unknown>;
	return { ...(typeof d.model === "string" ? { model: d.model } : {}), ...(typeof d.cacheReadTokens === "number" ? { cacheReadTokens: d.cacheReadTokens } : {}), ...(typeof d.cacheWriteTokens === "number" ? { cacheWriteTokens: d.cacheWriteTokens } : {}) };
}

export type EventInput = { kind: string; role?: string | null; data?: object; costUsd?: number; tokensIn?: number; tokensOut?: number; sourceCursor?: string | null };

/** One command a thread ran, as durable telemetry reads it back: unknown timings, costs and working directories stay null, never zero. */
export type CommandRow = {
	commandId: string;
	threadId: string;
	turnOperation: string | null;
	kind: string;
	command: string;
	cwd: string | null;
	destination: string;
	workspaceId: string | null;
	status: "running" | "completed" | "failed" | "cancelled" | "timed_out";
	exitCode: number | null;
	startedAt: number | null;
	endedAt: number | null;
	durationMs: number | null;
	outputRef: string | null;
	output: string;
	meta: Record<string, unknown>;
	seq: number;
};

/** Where a thread's commands run, as telemetry names it: its placement's provider and pool, and its outpost when it has one. Empty before placement is persisted. */
export const destinationOf = (t: Pick<ThreadRow, "placement">): string => [t.placement?.provider, t.placement?.pool, t.placement?.computerId ? `computer:${t.placement.computerId}` : null].filter(Boolean).join("/");

export const toCommand = (r: Row): CommandRow => ({
	commandId: r.command_id,
	threadId: r.thread_id,
	turnOperation: r.turn_operation ?? null,
	kind: r.kind,
	command: r.command,
	cwd: r.cwd ?? null,
	destination: r.destination ?? "",
	workspaceId: r.workspace_id ?? null,
	status: r.status,
	exitCode: r.exit_code === null || r.exit_code === undefined ? null : Number(r.exit_code),
	startedAt: r.started_at ? new Date(r.started_at).getTime() : null,
	endedAt: r.ended_at ? new Date(r.ended_at).getTime() : null,
	durationMs: r.duration_ms === null || r.duration_ms === undefined ? null : Number(r.duration_ms),
	outputRef: r.output_ref ?? null,
	output: r.output ?? "",
	meta: (r.meta ?? {}) as Record<string, unknown>,
	seq: Number(r.seq),
});

/**
 * An inbox row is due unless it asks to wait (a turn's retry names the time, in ms since the epoch, in `notBefore`).
 * Accepts integer and legacy fractional numeric timestamps without crashing on `::bigint`; malformed, negative, scientific-notation, extreme, or non-finite values fail closed (`false`, quarantined rather than crashing global dispatch or triggering early).
 */
export const DUE = `(case
	when (payload -> 'notBefore') is null or jsonb_typeof(payload -> 'notBefore') = 'null' then true
	when jsonb_typeof(payload -> 'notBefore') in ('number', 'string') and (payload ->> 'notBefore') ~ '^[0-9]{1,18}(\\.[0-9]+)?$'
		then (payload ->> 'notBefore')::numeric <= (extract(epoch from now()) * 1000)
	else false
end)`;

export type OutboxTopic = "projection" | "wake" | "cost_ledger";

/** `resume-<root>-<n>` and `retry-<root>-<n>` belong to the turn `root`; its wake is keyed by the root so a resumed turn ends once. */
export const rootOperation = (op: string) => op.replace(/^(?:resume|retry)-(.*)-\d+$/, "$1");

/** The thread's own branch: an ordinary name, the task as a short slug and the start of the thread's id (`<slug>-<id>`), so no two threads share one. */
export function branchFor(task: string, threadId: string): string {
	const slug = task.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "") || "task";
	return `${slug}-${threadId.slice(0, 8)}`;
}

/** What every branch Pim made for a thread began with before branches were ordinary names: threads made then (and imported ones) still hold such a branch in their row. */
const LEGACY_BRANCH_PREFIX = "pim/";

/**
 * The one branch a sandbox thread may write: the name `branchFor` makes of its task and id, and only if its row still says so. A thread's branch is not something a request or an agent names:
 * a row that says anything else (damaged, or edited) leaves the thread with no branch to push, rather than with whatever the row says. The one allowance is a thread made before branches were
 * ordinary names, whose row holds the `pim/…` branch Pim made for it then and keeps it. An Amp thread has none (it follows a recorded orb branch).
 */
export function ownBranch(t: { harness: string; task: string; threadId: string; branch: string | null }): string | null {
	if (t.harness === "amp" || t.branch === null) return null;
	return t.branch === branchFor(t.task, t.threadId) || t.branch.startsWith(LEGACY_BRANCH_PREFIX) ? t.branch : null;
}

export class ForgeStore {
	constructor(
		readonly db: Db,
		readonly now: () => Date = () => new Date(),
	) {}

	/** Starts a thread, or finds the one this (owner, operation) already made: the same start is always the same thread. */
	async start(input: StartInput): Promise<{ thread: ThreadRow; created: boolean }> {
		const threadId = codingThreadId(input.ownerId, input.operationId);
		const r = await this.db.query<Row>(
			`insert into pim_forge.forge_threads (thread_id, owner_id, start_operation, harness, state, task, repo, ref, branch, chat_id, created_by, budget_usd, limits, profile, gateway_nonce)
			 values ($1,$2,$3,$4,'provisioning',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
			 on conflict (owner_id, start_operation) do nothing returning *`,
			[threadId, input.ownerId, input.operationId, input.harness, input.task, input.repo, input.ref ?? null, input.harness === "amp" ? null : branchFor(input.task, threadId), input.chatId ?? null, input.createdBy, input.budgetUsd ?? null, input.limits ?? null, input.profile ?? null, randomUUID()],
		);
		if (r.rows[0]) return { thread: toThread(r.rows[0]), created: true };
		return { thread: (await this.get(threadId))!, created: false };
	}

	async get(threadId: string, q: Queryable = this.db): Promise<ThreadRow | null> {
		const r = await q.query<Row>("select * from pim_forge.forge_threads where thread_id = $1", [threadId]);
		return r.rows[0] ? toThread(r.rows[0]) : null;
	}

	/** A thread of this owner by id, page URL, Amp `T-…` id or Amp page URL; not_found for one that is not theirs. */
	async find(ownerId: string, given: string): Promise<ThreadRow> {
		const ref = threadRef(given);
		const r =
			ref.kind === "amp"
				? await this.db.query<Row>("select * from pim_forge.forge_threads where owner_id = $1 and (orb ->> 'threadId' = $2 or orb ->> 'url' like '%/' || $2)", [ownerId, ref.id])
				: ref.id.length <= 128
					? await this.db.query<Row>("select * from pim_forge.forge_threads where owner_id = $1 and thread_id = $2", [ownerId, ref.id])
					: { rows: [] };
		if (!r.rows[0]) throw new ForgeError("not_found", `No coding thread ${given}`);
		return toThread(r.rows[0]);
	}

	/** Takes the thread's lease for `holder`, or null while another holds it unexpired. A takeover bumps the epoch, which fences the old holder out. */
	async acquireLease(threadId: string, holder: string, ttlMs: number): Promise<number | null> {
		const r = await this.db.query<Row>(
			`update pim_forge.forge_threads set
			   lease_epoch = case when lease_holder = $2 then lease_epoch else lease_epoch + 1 end,
			   lease_holder = $2, lease_expires_at = now() + ($3 || ' milliseconds')::interval
			 where thread_id = $1 and (lease_holder is null or lease_holder = $2 or lease_expires_at < now())
			 returning lease_epoch`,
			[threadId, holder, String(ttlMs)],
		);
		return r.rows[0] ? Number(r.rows[0].lease_epoch) : null;
	}

	/** Extends an already-held lease ONLY if `holder` and `epoch` still match AND the lease has not expired in DB time (`lease_expires_at > now()`). Returns false when lost or expired. */
	async renewLease(threadId: string, holder: string, epoch: number, ttlMs: number): Promise<boolean> {
		const r = await this.db.query(
			`update pim_forge.forge_threads set lease_expires_at = now() + ($4 || ' milliseconds')::interval
			 where thread_id = $1 and lease_holder = $2 and lease_epoch = $3 and lease_expires_at > now()`,
			[threadId, holder, epoch, String(ttlMs)],
		);
		return (r.rowCount ?? 0) > 0;
	}

	async releaseLease(threadId: string, holder: string, epoch: number): Promise<void> {
		await this.db.query("update pim_forge.forge_threads set lease_holder = null, lease_expires_at = null where thread_id = $1 and lease_holder = $2 and lease_epoch = $3", [threadId, holder, epoch]);
	}

	/**
	 * Runs `fn` in a transaction holding the thread's row, after checking the epoch matches, the lease has not expired in DB time (`lease_expires_at > now()`), and (when provided) `holder` still owns it.
	 */
	async fenced<T>(threadId: string, epoch: number, fn: (q: Queryable, thread: ThreadRow) => Promise<T>, holder?: string): Promise<T> {
		return tx(this.db, async (q) => {
			const row = (await q.query<Row>("select *, (lease_expires_at is not null and lease_expires_at > now()) as _lease_valid from pim_forge.forge_threads where thread_id = $1 for update", [threadId])).rows[0];
			if (!row || Number(row.lease_epoch) !== epoch || !row.lease_holder || row._lease_valid !== true || (holder !== undefined && row.lease_holder !== holder)) {
				throw new LeaseLostError(threadId);
			}
			return fn(q, toThread(row));
		});
	}

	/**
	 * Registers a durable operation-lifetime pin on `threadId`'s live workspace, bumping `workspace_generation` and cancelling any `quiescing` teardown.
	 * Renews its expiry heartbeat automatically while held and expires cleanly if the process crashes. Refuses if the workspace is missing, torn down, or already `destroying`.
	 */
	async acquireWorkspacePin(threadId: string, purpose: string, holder: string, ttlMs = 30_000, expectedWorkspaceId?: string): Promise<{ pin: WorkspacePin; thread: ThreadRow }> {
		const pinId = `pin-${randomUUID()}`;
		const thread = await this.locked(threadId, async (q, cur) => {
			if (!cur.workspaceRef || cur.computeTornDownAt || cur.teardownState === "destroying") {
				throw new ForgeError("workspace_not_running", "This thread has no running workspace");
			}
			if (expectedWorkspaceId && cur.workspaceRef.id !== expectedWorkspaceId) {
				throw new ForgeError("workspace_not_running", "This thread's workspace changed before operation started");
			}
			const nextGen = cur.workspaceGeneration + 1;
			await q.query(
				`update pim_forge.forge_threads
				 set workspace_generation = $2,
				     teardown_state = case when teardown_state = 'quiescing' then 'none' else teardown_state end,
				     updated_at = now()
				 where thread_id = $1`,
				[threadId, nextGen],
			);
			await q.query(
				`insert into pim_forge.forge_workspace_pins (pin_id, thread_id, workspace_id, purpose, holder, expires_at)
				 values ($1, $2, $3, $4, $5, now() + ($6 || ' milliseconds')::interval)`,
				[pinId, threadId, String(cur.workspaceRef.id), purpose, holder, String(ttlMs)],
			);
			return { ...cur, workspaceGeneration: nextGen, teardownState: cur.teardownState === "quiescing" ? ("none" as const) : cur.teardownState };
		});
		let released = false;
		const timer = setInterval(() => {
			if (released) return;
			void this.db
				.query("update pim_forge.forge_workspace_pins set expires_at = now() + ($2 || ' milliseconds')::interval where pin_id = $1", [pinId, String(ttlMs)])
				.catch(() => {});
		}, Math.max(500, Math.floor(ttlMs / 3)));
		timer.unref?.();
		const release = async () => {
			if (released) return;
			released = true;
			clearInterval(timer);
			await this.db.query("delete from pim_forge.forge_workspace_pins where pin_id = $1", [pinId]).catch(() => {});
		};
		return { pin: { pinId, threadId, workspaceId: String(thread.workspaceRef.id), release }, thread };
	}

	/** Whether any unexpired operation-lifetime workspace pin currently protects `threadId`. */
	async hasActiveWorkspacePin(q: Queryable, threadId: string): Promise<boolean> {
		// Clean up expired pins for this thread opportunistically, then check live ones.
		await q.query("delete from pim_forge.forge_workspace_pins where thread_id = $1 and expires_at <= now()", [threadId]);
		return (await q.query<Row>("select 1 from pim_forge.forge_workspace_pins where thread_id = $1 and expires_at > now() limit 1", [threadId])).rows.length > 0;
	}

	/** Runs `fn` with the thread's row locked and no lease check, for API calls (steer, abort, archive) that are not a worker's step. */
	async locked<T>(threadId: string, fn: (q: Queryable, thread: ThreadRow) => Promise<T>): Promise<T> {
		return tx(this.db, async (q) => {
			const row = (await q.query<Row>("select * from pim_forge.forge_threads where thread_id = $1 for update", [threadId])).rows[0];
			if (!row) throw new ForgeError("not_found", `No coding thread ${threadId}`);
			return fn(q, toThread(row));
		});
	}

	async setState(q: Queryable, threadId: string, state: ThreadState, reason: string | null = null, detail: string | null = null): Promise<void> {
		await q.query("update pim_forge.forge_threads set state = $2, state_reason = $3, state_detail = $4, updated_at = now() where thread_id = $1", [threadId, state, reason, detail]);
		await this.emit(q, "projection", `state:${threadId}:${state}:${reason ?? ""}:${Date.now()}:${randomUUID()}`, threadId, { type: "coding.state", threadId, state, reason });
	}

	async patch(q: Queryable, threadId: string, fields: Record<string, unknown>): Promise<void> {
		const keys = Object.keys(fields);
		if (!keys.length) return;
		const cols = new Set(["workspace_ref", "placement", "orb", "provisioning", "branch", "base_sha", "last_pushed_sha", "pull_request", "pull_request_grant", "consecutive_interrupts", "last_seen_at", "resolved_profile", "cancel_state", "compute_torn_down_at", "gateway_nonce", "workspace_generation", "teardown_state", "destroy_intent"]);
		for (const k of keys) if (!cols.has(k)) throw new Error(`patch: unsupported column ${k}`);
		await q.query(`update pim_forge.forge_threads set ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")}, updated_at = now() where thread_id = $1`, [threadId, ...keys.map((k) => (fields[k] !== null && typeof fields[k] === "object" ? JSON.stringify(fields[k]) : fields[k]))]);
	}

	/** Appends an event; a replayed source cursor is dropped and returns null. Cost lands on the thread's spend and the cost ledger once. */
	async appendEvent(q: Queryable, threadId: string, e: EventInput): Promise<number | null> {
		const seq = Number((await q.query<Row>("select coalesce(max(seq), 0) + 1 as n from pim_forge.forge_events where thread_id = $1", [threadId])).rows[0]!.n);
		const r = await q.query(
			`insert into pim_forge.forge_events (thread_id, seq, kind, role, data, cost_usd, tokens_in, tokens_out, source_cursor) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict do nothing`,
			[threadId, seq, e.kind, e.role ?? null, e.data ?? {}, e.costUsd ?? 0, e.tokensIn ?? 0, e.tokensOut ?? 0, e.sourceCursor ?? null],
		);
		if (!r.rowCount) return null;
		if (e.costUsd) {
			await q.query("update pim_forge.forge_threads set spent_usd = spent_usd + $2 where thread_id = $1", [threadId, e.costUsd]);
			await this.emit(q, "cost_ledger", `cost:${threadId}:${seq}`, threadId, { run_kind: "coding_thread", threadId, costUsd: e.costUsd, tokensIn: e.tokensIn ?? 0, tokensOut: e.tokensOut ?? 0, ...ledgerDetail(e.data) });
		}
		return seq;
	}

	/** Wakes the chat that started the thread, once per (thread, operation). Returns false when it was already sent or the thread has no chat. */
	async emitCompletionWake(q: Queryable, t: Pick<ThreadRow, "threadId" | "chatId">, operationId: string, outcome: "completed" | "failed" | "cancelled", summary?: string | null): Promise<boolean> {
		if (!t.chatId) return false;
		const wake = completionWake(t.threadId, operationId, outcome, summary);
		return this.emit(q, "wake", wake.wakeId, t.threadId, { chatId: t.chatId, ...wake });
	}

	/**
	 * Fails a thread before its turn could begin (no slot in time, over quota, no sandbox, a checkout that failed) and tells the chat that started it, as the end of any other turn does:
	 * the wake is for the input the thread was about to run (`operationId`, else the oldest still waiting), or for its start. Told once per input.
	 */
	async failEarly(q: Queryable, threadId: string, reason: string, detail: string | null, operationId?: string): Promise<void> {
		await this.setState(q, threadId, "failed", reason, detail);
		const t = await this.get(threadId, q);
		if (!t) return;
		const waiting = operationId ?? ((await q.query<Row>("select operation_id from pim_forge.forge_inbox where thread_id = $1 and status = 'pending' and kind <> 'revive' order by seq limit 1", [threadId])).rows[0]?.operation_id as string | undefined);
		await this.emitCompletionWake(q, t, rootOperation(waiting ?? t.startOperation), "failed", detail ? `${reason}: ${detail}` : reason);
	}

	async emit(q: Queryable, topic: OutboxTopic, dedupeKey: string, threadId: string | null, payload: object): Promise<boolean> {
		const r = await q.query("insert into pim_forge.forge_outbox (topic, dedupe_key, thread_id, payload) values ($1,$2,$3,$4) on conflict (dedupe_key) do nothing", [topic, dedupeKey, threadId, payload]);
		return (r.rowCount ?? 0) > 0;
	}

	/** Queues an input for the thread; the same operation id again is the same input. Normalizes finite numeric `notBefore` delays to integer ms so fractional timestamps are never newly written. */
	async enqueueInbox(q: Queryable, threadId: string, operationId: string, kind: string, payload: object = {}): Promise<boolean> {
		let stored: object = payload;
		if (payload && typeof payload === "object" && Object.prototype.hasOwnProperty.call(payload, "notBefore")) {
			const raw = (payload as Record<string, unknown>).notBefore;
			if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= Number.MAX_SAFE_INTEGER) {
				stored = { ...(payload as Record<string, unknown>), notBefore: Math.ceil(raw) };
			}
		}
		const r = await q.query("insert into pim_forge.forge_inbox (thread_id, operation_id, kind, payload) values ($1,$2,$3,$4) on conflict (thread_id, operation_id) do nothing", [threadId, operationId, kind, stored]);
		return (r.rowCount ?? 0) > 0;
	}

	async takeInbox(q: Queryable, threadId: string): Promise<{ seq: number; operationId: string; kind: string; payload: any }[]> {
		const r = await q.query<Row>(`update pim_forge.forge_inbox set status = 'taken' where thread_id = $1 and status = 'pending' and ${DUE} returning seq, operation_id, kind, payload`, [threadId]);
		return r.rows.map((x) => ({ seq: Number(x.seq), operationId: x.operation_id, kind: x.kind, payload: x.payload })).sort((a, b) => a.seq - b.seq);
	}

	async events(threadId: string, o: { role?: string; kind?: string; tail?: number } = {}): Promise<Row[]> {
		const rows = (await this.db.query<Row>("select * from pim_forge.forge_events where thread_id = $1 and ($2::text is null or role = $2) and ($3::text is null or kind = $3) order by seq", [threadId, o.role ?? null, o.kind ?? null])).rows;
		return o.tail ? rows.slice(-o.tail) : rows;
	}

	/** Records a command starting, or refreshes a running row of the same id with what the harness has since said (its command, its working directory). */
	async commandStarted(q: Queryable, c: { commandId: string; threadId: string; ownerId: string; turnOperation?: string | null; kind?: string; command: string; cwd?: string | null; destination?: string; workspaceId?: string | null; startedAt?: number | null; meta?: Record<string, unknown> }): Promise<void> {
		await q.query(
			`insert into pim_forge.forge_commands (command_id, thread_id, owner_id, turn_operation, kind, command, cwd, destination, workspace_id, status, started_at, meta)
			 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'running',$10,$11)
			 on conflict (command_id) do update set
			   command = case when excluded.command <> '' then excluded.command else forge_commands.command end,
			   cwd = coalesce(excluded.cwd, forge_commands.cwd),
			   started_at = coalesce(forge_commands.started_at, excluded.started_at),
			   meta = forge_commands.meta || excluded.meta`,
			[c.commandId, c.threadId, c.ownerId, c.turnOperation ?? null, c.kind ?? "shell", redact(c.command), c.cwd ?? null, c.destination ?? "", c.workspaceId ?? null, c.startedAt ? new Date(c.startedAt) : null, JSON.stringify(c.meta ?? {})],
		);
	}

	/** Finalizes a command: its status, exit code, real start and end (null stays unknown; a duration is computed only when both real timestamps exist), and where its output is read. */
	async commandFinished(q: Queryable, commandId: string, f: { status: CommandRow["status"]; exitCode?: number | null; startedAt?: number | null; endedAt?: number | null; durationMs?: number | null; outputRef?: string | null; output?: string; cwd?: string | null; command?: string; kind?: string; meta?: Record<string, unknown> }): Promise<void> {
		await q.query(
			`update pim_forge.forge_commands set
			   status = $2,
			   exit_code = coalesce($3, exit_code),
			   cwd = coalesce($9, cwd),
			   kind = case when $12 <> '' then $12 else kind end,
			   command = case when $10 <> '' then $10 else command end,
			   started_at = coalesce($4, started_at),
			   ended_at = coalesce($5, ended_at),
			   duration_ms = coalesce($6, case when coalesce($4, started_at) is not null and coalesce($5, ended_at) is not null then floor(extract(epoch from (coalesce($5, ended_at) - coalesce($4, started_at))) * 1000)::bigint end, duration_ms),
			   output_ref = coalesce($7, output_ref),
			   output = case when $8 <> '' then $8 else output end,
			   meta = meta || $11
			 where command_id = $1 and status = 'running'`,
			[commandId, f.status, f.exitCode ?? null, f.startedAt ? new Date(f.startedAt) : null, f.endedAt ? new Date(f.endedAt) : null, f.durationMs ?? null, f.outputRef ?? null, redact(f.output ?? ""), f.cwd ?? null, f.command ? redact(f.command) : "", JSON.stringify(f.meta ?? {}), f.kind ?? ""],
		);
	}

	/** Finalizes every still-running command of a thread as cancelled (an interrupt or abort): the record ends, with the time it was ended known and its duration only when its start was. */
	async cancelRunningCommands(q: Queryable, threadId: string): Promise<void> {
		await q.query(
			`update pim_forge.forge_commands set status = 'cancelled', ended_at = coalesce(ended_at, now()),
			   duration_ms = case when started_at is not null then coalesce(duration_ms, floor(extract(epoch from (coalesce(ended_at, now()) - started_at)) * 1000)::bigint) end
			 where thread_id = $1 and status = 'running'`,
			[threadId],
		);
	}

	/** A thread's commands, oldest first, one page of them: `seq` is the cursor (rows after it), so pages stitch without gaps or repeats. */
	async commands(threadId: string, o: { after?: number; limit?: number; status?: string } = {}): Promise<{ commands: CommandRow[]; total: number }> {
		const limit = Math.min(Math.max(o.limit ?? 50, 1), 200);
		const rows = (await this.db.query<Row>(
			"select * from pim_forge.forge_commands where thread_id = $1 and seq > $2 and ($3::text is null or status = $3) order by seq limit $4",
			[threadId, o.after ?? 0, o.status ?? null, limit],
		)).rows;
		const total = Number((await this.db.query<Row>("select count(*) c from pim_forge.forge_commands where thread_id = $1 and ($2::text is null or status = $2)", [threadId, o.status ?? null])).rows[0]!.c);
		return { commands: rows.map(toCommand), total };
	}

	/** Stamps when execution admission was released with the workspace retained: the storage sweep's grace runs from here, and only from here. */
	async setRetainedSince(q: Queryable, threadId: string, atMs: number): Promise<void> {
		await q.query("update pim_forge.forge_threads set provisioning = coalesce(provisioning, '{}'::jsonb) || jsonb_build_object('retainedSince', $2::bigint) where thread_id = $1", [threadId, atMs]);
	}

	/** Clears the retained-since marker when execution is admitted again: the workspace is in use, not retained-idle. */
	async clearRetainedSince(q: Queryable, threadId: string): Promise<void> {
		await q.query("update pim_forge.forge_threads set provisioning = coalesce(provisioning, '{}'::jsonb) - 'retainedSince' where thread_id = $1", [threadId]);
	}

	/** Rotates the nonce, which invalidates every pimgit_ and pimgw_ token issued for the thread at once. */
	async revokeCredentials(q: Queryable, threadId: string): Promise<void> {
		await q.query("update pim_forge.forge_threads set gateway_nonce = $2 where thread_id = $1", [threadId, randomUUID()]);
	}
}
