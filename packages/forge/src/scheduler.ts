// ForgeScheduler: the pool and slot scheduler CodingSchedulerDO ran as one DO per space, as transaction- and advisory-locked PostgreSQL scheduling, deployment-wide.
import { randomUUID } from "node:crypto";
import { POOL_COOLDOWN_MS, type PoolBreaker, closedPool, poolAvailable, poolResult, reservePool } from "@pim/coding/pool-breaker";
import { type Db, type Queryable, type Row, tx } from "./db";
import { ForgeError } from "./errors";
import { type ForgeStore } from "./store";

/** A queued thread waits this long for a slot, is requeued once, and then fails. */
export const QUEUE_DEADLINE_MS = 30 * 60_000;
/**
 * How long a retained workspace with nothing to do is kept before its storage is reclaimed, unless the scheduler
 * is given another grace (`PIM_CODING_IDLE_GRACE_MS`). This grace governs storage only: a slot is execution
 * admission, released as soon as a turn ends, and a retained idle workspace holds none of it.
 */
export const IDLE_GRACE_MS = 2 * 60_000;
/** @deprecated The grace is storage retention now, not slot holding; the name stays for callers that import it. */
export const IDLE_SLOT_GRACE_MS = IDLE_GRACE_MS;
/** A thread waiting for the person (a login) keeps its retained workspace this long before storage reclaim. */
export const WAITING_GRACE_MS = 5 * 60_000;
export const WAITING_SLOT_GRACE_MS = WAITING_GRACE_MS;
export { POOL_COOLDOWN_MS };

/** How long past its limit a workspace may run before Forge itself stops it, which leaves the sandbox host's own wall clock the first chance. */
export const SESSION_CAP_GRACE_MS = 60_000;
const MINUTE_MS = 60_000;

/** Where a sandbox that belongs to no thread (a harness sign-in's) is counted: a name no thread has. */
export const loginKey = (ownerId: string, harness: string) => `login:${ownerId}:${harness}`;

export type Admission = { kind: "slot"; poolId: string; probe: boolean; /** The longest this workspace may run from its start, in minutes; null for no limit. */ wallClockMin: number | null; /** The durable execution operation this admission recorded (null on an outpost, which takes no slot); released when the executing turn ends. */ operationId: string | null } | { kind: "queued"; poolId: string; position: number } | { kind: "unhealthy"; poolId: string };

const lockPool = (q: Queryable, poolId: string) => q.query("select pg_advisory_xact_lock(hashtext($1))", [`forge_pool:${poolId}`]);

export class ForgeScheduler {
	constructor(
		private readonly db: Db,
		private readonly store: ForgeStore,
		readonly clock: () => number = Date.now,
		/** How long a held workspace with nothing to do keeps its slot. */
		readonly idleGraceMs: number = IDLE_SLOT_GRACE_MS,
	) {}

	private at = (ms: number) => new Date(ms);

	async upsertPool(p: { poolId: string; provider: string; size: number; priority?: number; enabled?: boolean; ownerId?: string | null; computerId?: string | null }): Promise<void> {
		await this.db.query(
			`insert into pim_forge.forge_pools (pool_id, provider, size, priority, enabled, owner_id, computer_id) values ($1,$2,$3,$4,$5,$6,$7)
			 on conflict (pool_id) do update set provider = $2, size = $3, priority = $4, enabled = $5,
			   owner_id = coalesce($6, pim_forge.forge_pools.owner_id), computer_id = coalesce($7, pim_forge.forge_pools.computer_id)`,
			[p.poolId, p.provider, p.size, p.priority ?? 0, p.enabled ?? true, p.ownerId ?? null, p.computerId ?? null],
		);
		await this.db.query("insert into pim_forge.forge_pool_breakers (pool_id) values ($1) on conflict do nothing", [p.poolId]);
	}

	/** A pool's persisted destination: who it belongs to and, for an outpost pool, which paired computer it runs on. Null owner means a deployment pool. */
	async poolDestination(poolId: string): Promise<{ poolId: string; provider: string; ownerId: string | null; computerId: string | null; enabled: boolean } | null> {
		const row = (await this.db.query<Row>("select pool_id, provider, owner_id, computer_id, enabled from pim_forge.forge_pools where pool_id = $1", [poolId])).rows[0];
		return row ? { poolId: row.pool_id, provider: row.provider, ownerId: row.owner_id ?? null, computerId: row.computer_id ?? null, enabled: row.enabled } : null;
	}

	/**
	 * Whether `poolId` is this owner's paired outpost, judged on the persisted pool row alone (never on a caller-supplied provider string):
	 * provider `outpost`, a paired computer, enabled, and owned by `ownerId`. When `claimedComputerId` is given (a placement's claim) it must
	 * name that same computer, so a spoofed placement on a hosted pool cannot borrow the outpost bypass.
	 */
	async isOutpostPool(poolId: string | null | undefined, ownerId: string, claimedComputerId?: string | null): Promise<boolean> {
		if (!poolId) return false;
		const d = await this.poolDestination(poolId);
		return !!d?.enabled && d.provider === "outpost" && d.computerId !== null && d.ownerId === ownerId && (claimedComputerId == null || claimedComputerId === d.computerId);
	}

	/**
	 * Drops any hosted-style slot, queue entry and open compute stretch a thread on an outpost pool still carries from before outposts bypassed
	 * hosted admission. Scoped to that one thread and verified against the pool row inside the transaction; hosted records are never touched.
	 * Idempotent: a thread that never held one reconciles to nothing. Returns whether the thread's pool is the owner's outpost.
	 */
	async reconcileOutpost(threadId: string, poolId: string, ownerId: string): Promise<boolean> {
		return tx(this.db, async (q) => {
			const pool = (await q.query<Row>("select provider, owner_id, computer_id from pim_forge.forge_pools where pool_id = $1", [poolId])).rows[0];
			if (!pool || pool.provider !== "outpost" || !pool.computer_id || pool.owner_id !== ownerId) return false;
			await lockPool(q, poolId);
			await q.query("delete from pim_forge.forge_slots where thread_id = $1 and pool_id = $2", [threadId, poolId]);
			await q.query("delete from pim_forge.forge_queue where thread_id = $1 and pool_id = $2", [threadId, poolId]);
			await q.query("update pim_forge.forge_compute_usage set ended_at = $2, reason = 'outpost' where thread_id = $1 and ended_at is null and provider = 'outpost'", [threadId, this.at(this.clock())]);
			return true;
		});
	}

	private async breaker(q: Queryable, poolId: string): Promise<PoolBreaker> {
		const r = (await q.query<Row>("select * from pim_forge.forge_pool_breakers where pool_id = $1 for update", [poolId])).rows[0];
		return r ? { failures: r.failures, retryAt: r.retry_at ? new Date(r.retry_at).getTime() : null, probe: r.probe } : closedPool();
	}

	private async saveBreaker(q: Queryable, poolId: string, b: PoolBreaker): Promise<void> {
		await q.query("update pim_forge.forge_pool_breakers set failures = $2, retry_at = $3, probe = $4 where pool_id = $1", [poolId, b.failures, b.retryAt === null ? null : this.at(b.retryAt), b.probe]);
	}

	/** The minutes of a person's stretches that fall inside [from, until): each is clipped to the window and, while it runs, to now, so one that crosses midnight on the 1st counts toward each month by when it ran. */
	private async minutesIn(q: Queryable, ownerId: string, from: Date, until: Date): Promise<number> {
		const row = (await q.query<Row>(`select coalesce(sum(greatest(0, extract(epoch from (least(coalesce(ended_at, $4), $3) - greatest(began_at, $2))))), 0) / 60 as m from pim_forge.forge_compute_usage where owner_id = $1 and began_at < $3 and coalesce(ended_at, $4) > $2`, [ownerId, from, until, this.at(this.clock())])).rows[0]!;
		return Number(row.m);
	}

	/**
	 * Quotas: the most specific of user, tenant, deployment that sets a number applies to that number. Thrown as `quota` so a second thread fails with compute_quota.
	 * Answers how long the workspace may then run (v1's `capAt`): the session limit, or the month's minutes that are left, whichever is less, and null for no limit.
	 */
	async checkQuota(q: Queryable, ownerId: string, tenantId: string | null, opts: { startingWorkspaceThread: boolean; /** False for a thread on the person's own outpost: hosted compute-time limits do not apply to their machine. Spend (usd) still applies. */ compute?: boolean }): Promise<{ wallClockMin: number | null }> {
		const compute = opts.compute !== false;
		const rows = (
			await q.query<Row>("select * from pim_forge.forge_quotas where (subject_type, subject_id) in (('user', $1), ('tenant', $2), ('deployment', '*'))", [ownerId, tenantId ?? ""])
		).rows;
		const pick = (col: string): number | null => {
			for (const type of ["user", "tenant", "deployment"]) {
				const v = rows.find((r) => r.subject_type === type)?.[col];
				if (v !== null && v !== undefined) return Number(v);
			}
			return null;
		};
		const maxConcurrent = pick("max_concurrent");
		if (compute && opts.startingWorkspaceThread && maxConcurrent !== null) {
			// What counts is the stretches running, which a sign-in's workspace has as a thread's slot does.
			const held = Number((await q.query<Row>("select count(*) c from pim_forge.forge_compute_usage where owner_id = $1 and ended_at is null", [ownerId])).rows[0]!.c);
			if (held >= maxConcurrent) throw new ForgeError("quota", `compute_quota: ${maxConcurrent} concurrent coding workspaces are allowed`);
		}
		const session = compute ? pick("max_session_minutes") : null;
		if (session !== null && session <= 0) throw new ForgeError("quota", "compute_quota: your session length limit is 0 minutes, so no sandbox workspaces run");
		let remaining: number | null = null;
		const minutes = compute ? pick("compute_minutes") : null;
		if (minutes !== null) {
			const now = new Date(this.clock());
			const used = await this.minutesIn(q, ownerId, new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)));
			if (used >= minutes) throw new ForgeError("quota", `compute_quota: ${minutes} compute minutes this month are spent`);
			remaining = Math.max(1, Math.ceil(minutes - used));
		}
		const usd = pick("usd");
		if (usd !== null) {
			const spent = Number((await q.query<Row>(`select coalesce(sum(spent_usd), 0) s from pim_forge.forge_threads where owner_id = $1 and created_at >= date_trunc('month', $2::timestamptz)`, [ownerId, this.at(this.clock())])).rows[0]!.s);
			if (spent >= usd) throw new ForgeError("quota", `usd_quota: $${usd} of coding spend this month is used`);
		}
		return { wallClockMin: session === null ? remaining : remaining === null ? session : Math.min(session, remaining) };
	}

	/**
	 * The pool a thread that names none is placed on: the first by priority that is enabled, healthy and has room, else the first healthy one (where it waits its turn). Null when no pool is usable, and the caller names its default.
	 * With `provider`, only that provider's pools count. With `ownerId`, another person's outpost pool never counts: auto-placement has no fallback onto a private machine.
	 */
	async choosePool(o: { provider?: string; ownerId?: string; /** Personal outpost pools join automatic choice only when the caller explicitly asked for the outpost provider; a default hosted start never lands on someone's own machine by surprise. */ allowOutpost?: boolean } = {}): Promise<string | null> {
		const pools = (await this.db.query<Row>("select p.pool_id, p.size, (select count(*) from pim_forge.forge_slots s where s.pool_id = p.pool_id) as held, (select count(*) from pim_forge.forge_queue w where w.pool_id = p.pool_id) as waiting from pim_forge.forge_pools p where p.enabled and ($1::text is null or p.provider = $1) and ($2::text is null or p.owner_id is null or p.owner_id = $2) and ($3::boolean or p.computer_id is null) order by p.priority desc, p.pool_id", [o.provider ?? null, o.ownerId ?? null, o.allowOutpost === true])).rows;
		const now = this.clock();
		const healthy: Row[] = [];
		for (const p of pools) if (poolAvailable(await this.breaker(this.db, p.pool_id), now)) healthy.push(p);
		return (healthy.find((p) => Number(p.held) < Number(p.size) && Number(p.waiting) === 0) ?? healthy[0])?.pool_id ?? null;
	}

	/** Records one durable execution operation on a thread's placement. The slot it rides on is freed only when the last operation releases. */
	private async insertOp(q: Queryable, operationId: string, threadId: string, poolId: string, ownerId: string, kind: string): Promise<void> {
		await q.query("insert into pim_forge.forge_execution_ops (operation_id, thread_id, pool_id, owner_id, kind, created_ms) values ($1,$2,$3,$4,$5,$6) on conflict (operation_id) do nothing", [operationId, threadId, poolId, ownerId, kind, this.clock()]);
	}

	/** Gives the thread a slot in the pool, or queues it behind those already waiting (FIFO). Amp threads never come here. */
	async admit(threadId: string, poolId: string, ownerId: string, tenantId: string | null = null): Promise<Admission> {
		return tx(this.db, async (q) => {
			await lockPool(q, poolId);
			const pool = (await q.query<Row>("select * from pim_forge.forge_pools where pool_id = $1", [poolId])).rows[0];
			if (!pool || !pool.enabled) return { kind: "unhealthy", poolId } as Admission;
			// Admission re-checks the destination binding: a slot in another person's outpost pool is never given, whatever placed the thread here.
			if (pool.owner_id && pool.owner_id !== ownerId) return { kind: "unhealthy", poolId } as Admission;
			// A thread on the person's own outpost runs on their machine: no hosted slot, queue, breaker or compute stretch is ever taken for it.
			// Exact owner equality is required: an outpost row with no owner, or another person's, never bypasses hosted admission.
			if (pool.provider === "outpost" && pool.computer_id) {
				if (pool.owner_id !== ownerId) return { kind: "unhealthy", poolId } as Admission;
				await q.query("delete from pim_forge.forge_queue where thread_id = $1 and pool_id = $2", [threadId, poolId]);
				return { kind: "slot", poolId, probe: false, wallClockMin: null, operationId: null } as Admission;
			}
			const existing = (await q.query("select 1 from pim_forge.forge_slots where thread_id = $1", [threadId])).rows.length;
			if (existing) {
				// A slot already held keeps the end its stretch was given.
				await this.insertOp(q, `admit:${threadId}`, threadId, poolId, ownerId, "admit");
				const cap = (await q.query<Row>("select cap_at from pim_forge.forge_compute_usage where thread_id = $1 and ended_at is null order by id desc limit 1", [threadId])).rows[0]?.cap_at;
				return { kind: "slot", poolId, probe: false, wallClockMin: cap ? Math.max(1, Math.ceil((new Date(cap).getTime() - this.clock()) / MINUTE_MS)) : null, operationId: `admit:${threadId}` } as Admission;
			}
			const { wallClockMin } = await this.checkQuota(q, ownerId, tenantId, { startingWorkspaceThread: true });
			const now = this.clock();
			const b = await this.breaker(q, poolId);
			if (!poolAvailable(b, now)) return { kind: "unhealthy", poolId } as Admission;
			const held = Number((await q.query<Row>("select count(*) c from pim_forge.forge_slots where pool_id = $1", [poolId])).rows[0]!.c);
			const waiting = Number((await q.query<Row>("select count(*) c from pim_forge.forge_queue where pool_id = $1 and thread_id <> $2", [poolId, threadId])).rows[0]!.c);
			if (held < pool.size && waiting === 0) {
				await this.takeSlot(q, threadId, poolId, ownerId, wallClockMin);
				await this.insertOp(q, `admit:${threadId}`, threadId, poolId, ownerId, "admit");
				const reserved = reservePool(b, threadId);
				await this.saveBreaker(q, poolId, reserved);
				return { kind: "slot", poolId, probe: b.retryAt !== null, wallClockMin, operationId: `admit:${threadId}` } as Admission;
			}
			await q.query(
				"insert into pim_forge.forge_queue (thread_id, pool_id, owner_id, deadline_at) values ($1,$2,$3,$4) on conflict (thread_id) do nothing",
				[threadId, poolId, ownerId, this.at(now + QUEUE_DEADLINE_MS)],
			);
			const position = Number((await q.query<Row>("select count(*) c from pim_forge.forge_queue where pool_id = $1 and seq <= (select seq from pim_forge.forge_queue where thread_id = $2)", [poolId, threadId])).rows[0]!.c);
			await this.store.setState(q, threadId, "queued", "pool_full", null);
			return { kind: "queued", poolId, position } as Admission;
		});
	}

	private async takeSlot(q: Queryable, threadId: string, poolId: string, ownerId: string, wallClockMin: number | null) {
		const at = this.at(this.clock());
		await q.query("delete from pim_forge.forge_queue where thread_id = $1", [threadId]);
		await q.query("insert into pim_forge.forge_slots (thread_id, pool_id, owner_id, acquired_at) values ($1,$2,$3,$4)", [threadId, poolId, ownerId, at]);
		const provider = (await q.query<Row>("select provider from pim_forge.forge_pools where pool_id = $1", [poolId])).rows[0]!.provider;
		await q.query("insert into pim_forge.forge_compute_usage (owner_id, thread_id, provider, began_at, reason, cap_at) values ($1,$2,$3,$4,'slot',$5)", [ownerId, threadId, provider, at, wallClockMin === null ? null : this.at(at.getTime() + wallClockMin * MINUTE_MS)]);
	}

	/**
	 * Takes execution admission for one bounded operation (a check, a push) on a retained workspace, without
	 * queueing: atomic under the pool lock, so two operations racing one free slot cannot both take it. Answers
	 * whether this call took the slot (`acquired`, to be released when the operation ends), already held it, or
	 * the pool is an outpost (no hosted admission exists there). A full or unhealthy pool takes nothing and
	 * queues nothing: the caller refuses the operation instead of running it unadmitted.
	 */
	async tryAcquireExecution(threadId: string, poolId: string, ownerId: string, tenantId: string | null = null, kind = "bounded"): Promise<{ operationId: string | null; acquiredSlot: boolean; held: boolean; outpost: boolean; cancelGen: string | null }> {
		const operationId = randomUUID();
		return tx(this.db, async (q) => {
			await lockPool(q, poolId);
			const cancelGen = ((await q.query<Row>("select provisioning ->> 'cancelRequestedAt' as gen from pim_forge.forge_threads where thread_id = $1", [threadId])).rows[0]?.gen as string | undefined) ?? null;
			const pool = (await q.query<Row>("select * from pim_forge.forge_pools where pool_id = $1", [poolId])).rows[0];
			if (!pool || !pool.enabled || (pool.owner_id && pool.owner_id !== ownerId)) return { operationId: null, acquiredSlot: false, held: false, outpost: false, cancelGen };
			if (pool.provider === "outpost" && pool.computer_id) {
				if (pool.owner_id !== ownerId) return { operationId: null, acquiredSlot: false, held: false, outpost: false, cancelGen };
				await this.insertOp(q, operationId, threadId, poolId, ownerId, kind);
				return { operationId, acquiredSlot: false, held: true, outpost: true, cancelGen };
			}
			if ((await q.query("select 1 from pim_forge.forge_slots where thread_id = $1", [threadId])).rows.length) {
				// The slot is already held by another operation of this thread (a turn, an earlier check): this
				// operation records its own durable ownership, so the first finisher cannot free the slot under it.
				await this.insertOp(q, operationId, threadId, poolId, ownerId, kind);
				return { operationId, acquiredSlot: false, held: true, outpost: false, cancelGen };
			}
			const { wallClockMin } = await this.checkQuota(q, ownerId, tenantId, { startingWorkspaceThread: true });
			const b = await this.breaker(q, poolId);
			if (!poolAvailable(b, this.clock())) return { operationId: null, acquiredSlot: false, held: false, outpost: false, cancelGen };
			const held = Number((await q.query<Row>("select count(*) c from pim_forge.forge_slots where pool_id = $1", [poolId])).rows[0]!.c);
			const waiting = Number((await q.query<Row>("select count(*) c from pim_forge.forge_queue where pool_id = $1", [poolId])).rows[0]!.c);
			if (held >= pool.size || waiting > 0) return { operationId: null, acquiredSlot: false, held: false, outpost: false, cancelGen };
			await this.takeSlot(q, threadId, poolId, ownerId, wallClockMin);
			await this.insertOp(q, operationId, threadId, poolId, ownerId, kind);
			await this.saveBreaker(q, poolId, reservePool(b, threadId));
			return { operationId, acquiredSlot: true, held: true, outpost: false, cancelGen };
		});
	}

	/**
	 * Releases one durable execution operation. The thread's slot (and its compute stretch) is freed only when
	 * the last operation releases, so overlapping operations on one thread each keep admission until they all
	 * finish; promotion then admits the next waiter. Answers whether this release freed the slot.
	 */
	async releaseOperation(operationId: string | null, o: { promote?: boolean } = {}): Promise<boolean> {
		if (!operationId) return false;
		// Lock order, everywhere admission changes: the pool's advisory lock first, then ops/slot rows. The op's
		// pool is read before locking only to name the lock; everything that decides is re-read under it, so a
		// racing acquire either lands its operation first (this release then sees it and keeps the slot) or waits
		// and re-evaluates against the freed slot — never an active operation left slotless.
		const named = (await this.db.query<Row>("select thread_id, pool_id from pim_forge.forge_execution_ops where operation_id = $1", [operationId])).rows[0];
		if (!named) return false;
		const freed = await tx(this.db, async (q) => {
			await lockPool(q, named.pool_id);
			const op = (await q.query<Row>("delete from pim_forge.forge_execution_ops where operation_id = $1 returning thread_id, pool_id", [operationId])).rows[0];
			if (!op) return null;
			const remaining = Number((await q.query<Row>("select count(*) c from pim_forge.forge_execution_ops where thread_id = $1", [op.thread_id])).rows[0]!.c);
			if (remaining > 0) return null;
			const slot = (await q.query<Row>("delete from pim_forge.forge_slots where thread_id = $1 returning pool_id", [op.thread_id])).rows[0];
			if (!slot) return null;
			await q.query("delete from pim_forge.forge_queue where thread_id = $1", [op.thread_id]);
			await q.query("update pim_forge.forge_compute_usage set ended_at = $2, reason = 'idle' where thread_id = $1 and ended_at is null", [op.thread_id, this.at(this.clock())]);
			return slot.pool_id as string;
		});
		if (freed && o.promote !== false) await this.promote(freed);
		return freed !== null;
	}

	/**
	 * Crash reconciliation for execution admission: a slot whose thread is between turns (idle, failed, or waiting
	 * for the person), has nothing pending, is under no worker's live lease and no running harness turn, and took
	 * its slot no later than the grace ago is an orphan — its execution ended but the release never landed. Frees
	 * it (ending its stretch) and stamps the retained-since marker the storage sweep reads, so the workspace
	 * itself is retained untouched. Returns the pools freed, for promotion.
	 */
	async releaseStaleExecutions(): Promise<string[]> {
		const now = this.clock();
		const pools = (await this.db.query<Row>("select pool_id from pim_forge.forge_pools")).rows.map((r) => r.pool_id as string);
		const freed: string[] = [];
		for (const poolId of pools) {
			await tx(this.db, async (q) => {
				await lockPool(q, poolId);
				// A live bounded operation (a long check or push) holds an unexpired workspace pin for its whole
				// lifetime, so a pin excludes the thread outright however old its operations are; a genuinely
				// dead operation's pin has expired and its operation row is past the grace.
				const stale = (
					await q.query<Row>(
						`select s.thread_id from pim_forge.forge_slots s join pim_forge.forge_threads t on t.thread_id = s.thread_id
						 where s.pool_id = $1 and t.state in ('idle', 'failed', 'waiting_input')
						   and extract(epoch from s.acquired_at) * 1000 <= $2
						   and (t.lease_expires_at is null or t.lease_expires_at <= now())
						   and not exists (select 1 from pim_forge.forge_inbox i where i.thread_id = s.thread_id and i.status in ('pending', 'sending'))
						   and not exists (select 1 from pim_forge.forge_harness_runs r where r.thread_id = s.thread_id and r.status = 'running')
						   and not exists (select 1 from pim_forge.forge_workspace_pins p where p.thread_id = s.thread_id and p.expires_at > now())
						 for update of s`,
						[poolId, now - this.idleGraceMs],
					)
				).rows;
				for (const row of stale) {
					await q.query("delete from pim_forge.forge_execution_ops where thread_id = $1 and created_ms <= $2", [row.thread_id, now - this.idleGraceMs]);
					const remaining = Number((await q.query<Row>("select count(*) c from pim_forge.forge_execution_ops where thread_id = $1", [row.thread_id])).rows[0]!.c);
					if (remaining > 0) continue;
					await q.query("delete from pim_forge.forge_slots where thread_id = $1", [row.thread_id]);
					await q.query("update pim_forge.forge_compute_usage set ended_at = $2, reason = 'idle' where thread_id = $1 and ended_at is null", [row.thread_id, this.at(now)]);
					await q.query("update pim_forge.forge_threads set provisioning = coalesce(provisioning, '{}'::jsonb) || jsonb_build_object('retainedSince', $2::bigint) where thread_id = $1", [row.thread_id, now]);
				}
				if (stale.length) freed.push(poolId);
			});
		}
		return freed;
	}

	/**
	 * Retained workspaces whose storage grace has run out: a workspace exists, execution admission was released
	 * (the retained-since marker), the thread is between turns with nothing pending, and no teardown is in flight.
	 * The worker's storage sweep reclaims these; a failure there delays only the reclaim, never admission.
	 */
	async retainedCandidates(): Promise<string[]> {
		const now = this.clock();
		return (
			await this.db.query<Row>(
				`select t.thread_id from pim_forge.forge_threads t
				 where t.workspace_ref is not null and t.compute_torn_down_at is null and (t.teardown_state = 'none' or (t.teardown_state = 'destroying' and t.destroy_intent is not null))
				   and t.state in ('idle', 'failed', 'waiting_input')
				   and (t.provisioning ->> 'retainedSince') is not null
				   and (t.provisioning ->> 'retainedSince')::bigint <= $1::bigint - case when t.state = 'waiting_input' then $2::bigint else $3::bigint end
				   and not exists (select 1 from pim_forge.forge_inbox i where i.thread_id = t.thread_id and i.status in ('pending', 'sending'))
				 order by (t.provisioning ->> 'retainedSince')::bigint`,
				[now, WAITING_GRACE_MS, this.idleGraceMs],
			)
		).rows.map((r) => r.thread_id as string);
	}

	/** Promotes in every pool: fills slots freed by a caller that couldn't, and expires overdue waiters (the 30-minute deadline). */
	async sweep(): Promise<string[]> {
		// Orphaned execution admission (a worker that died between a turn's end and its slot release) is freed
		// first, so retained idle workspaces never hold a pool hostage; promotion below fills what freed.
		await this.releaseStaleExecutions();
		const pools = (await this.db.query<Row>("select pool_id from pim_forge.forge_pools")).rows.map((r) => r.pool_id as string);
		const out: string[] = [];
		for (const p of pools) out.push(...(await this.promote(p)));
		return out;
	}

	/**
	 * Frees the thread's slot, ends its compute stretch and admits the next waiting threads. By default this
	 * releases the thread's admission operation (its turn's), never another operation's: while a check or push
	 * of the same thread still runs, the slot stays. `all` (an archive, whose operations are cancelled first)
	 * releases every operation; `operationId` releases exactly that one, through `releaseOperation`'s rule.
	 */
	async release(threadId: string, reason = "released", o: { promote?: boolean; all?: boolean; operationId?: string } = {}): Promise<string[]> {
		// Same lock order as every admission change (pool lock, then ops/slot rows): name the pool from the slot,
		// queue or ops first, then re-read and decide under the lock.
		const namedPool = (
			await this.db.query<Row>(
				"select pool_id from pim_forge.forge_slots where thread_id = $1 union all select pool_id from pim_forge.forge_queue where thread_id = $1 union all select pool_id from pim_forge.forge_execution_ops where thread_id = $1 limit 1",
				[threadId],
			)
		).rows[0]?.pool_id as string | undefined;
		const poolId = await tx(this.db, async (q) => {
			if (namedPool) await lockPool(q, namedPool);
			if (o.operationId) await q.query("delete from pim_forge.forge_execution_ops where operation_id = $1", [o.operationId]);
			else if (o.all) await q.query("delete from pim_forge.forge_execution_ops where thread_id = $1", [threadId]);
			else await q.query("delete from pim_forge.forge_execution_ops where thread_id = $1 and kind = 'admit'", [threadId]);
			const remaining = Number((await q.query<Row>("select count(*) c from pim_forge.forge_execution_ops where thread_id = $1", [threadId])).rows[0]!.c);
			if (remaining > 0) return undefined;
			const slot = (await q.query<Row>("delete from pim_forge.forge_slots where thread_id = $1 returning pool_id", [threadId])).rows[0];
			await q.query("delete from pim_forge.forge_queue where thread_id = $1", [threadId]);
			await q.query("update pim_forge.forge_compute_usage set ended_at = $2, reason = $3 where thread_id = $1 and ended_at is null", [threadId, this.at(this.clock()), reason]);
			return slot?.pool_id as string | undefined;
		});
		// A caller that sees only one owner's rows (the Gate) leaves promotion to the worker's sweep, which sees them all.
		return poolId && o.promote !== false ? this.promote(poolId) : [];
	}

	/** Expires overdue queue entries (requeue once, then fail), then fills free slots in FIFO order. Returns the threads that got a slot. */
	async promote(poolId: string): Promise<string[]> {
		return tx(this.db, async (q) => {
			await lockPool(q, poolId);
			const now = this.clock();
			// An outpost pool has no hosted queue: any entries a thread still carries there from before the bypass are legacy, and go straight to provisioning.
			const outpostPool = (await q.query<Row>("select provider, computer_id, owner_id from pim_forge.forge_pools where pool_id = $1", [poolId])).rows[0];
			if (outpostPool?.provider === "outpost" && outpostPool.computer_id) {
				const waiting = (await q.query<Row>("select thread_id, owner_id from pim_forge.forge_queue where pool_id = $1 order by seq for update", [poolId])).rows;
				const converted: string[] = [];
				for (const e of waiting) {
					// Only the pool owner's own legacy entries convert; anything else stays queued rather than provisioning anywhere.
					if (!outpostPool.owner_id || e.owner_id !== outpostPool.owner_id) continue;
					await q.query("delete from pim_forge.forge_queue where thread_id = $1", [e.thread_id]);
					await this.store.setState(q, e.thread_id, "provisioning", null, null);
					converted.push(e.thread_id as string);
				}
				return converted;
			}
			const overdue = (await q.query<Row>("select * from pim_forge.forge_queue where pool_id = $1 and deadline_at <= $2 order by seq for update", [poolId, this.at(now)])).rows;
			for (const e of overdue) {
				if (!e.requeued) {
					await q.query("delete from pim_forge.forge_queue where thread_id = $1", [e.thread_id]);
					await q.query("insert into pim_forge.forge_queue (thread_id, pool_id, owner_id, deadline_at, requeued) values ($1,$2,$3,$4,true)", [e.thread_id, poolId, e.owner_id, this.at(now + QUEUE_DEADLINE_MS)]);
				} else {
					await q.query("delete from pim_forge.forge_queue where thread_id = $1", [e.thread_id]);
					await this.store.failEarly(q, e.thread_id, "queue_timeout", "No workspace slot became free in time, even after one requeue");
				}
			}
			const pool = (await q.query<Row>("select * from pim_forge.forge_pools where pool_id = $1", [poolId])).rows[0];
			if (!pool?.enabled) return [];
			const promoted: string[] = [];
			let b = await this.breaker(q, poolId);
			for (;;) {
				const held = Number((await q.query<Row>("select count(*) c from pim_forge.forge_slots where pool_id = $1", [poolId])).rows[0]!.c);
				if (held >= pool.size || !poolAvailable(b, now)) break;
				const next = (await q.query<Row>("select * from pim_forge.forge_queue where pool_id = $1 order by seq limit 1 for update", [poolId])).rows[0];
				if (!next) break;
				let wallClockMin: number | null;
				try {
					({ wallClockMin } = await this.checkQuota(q, next.owner_id, null, { startingWorkspaceThread: true }));
				} catch (error) {
					// Over quota now: the thread fails the way a direct admission would, and the ones behind it go on.
					await q.query("delete from pim_forge.forge_queue where thread_id = $1", [next.thread_id]);
					await this.store.failEarly(q, next.thread_id, "compute_quota", error instanceof Error ? error.message : null);
					continue;
				}
				await this.takeSlot(q, next.thread_id, poolId, next.owner_id, wallClockMin);
				await this.insertOp(q, `admit:${next.thread_id}`, next.thread_id, poolId, next.owner_id, "admit");
				b = reservePool(b, next.thread_id);
				// A promoted thread that already has its retained workspace goes back to idle to execute in it;
				// only a thread with none is provisioning.
				const hasWorkspace = (await q.query<Row>("select workspace_ref is not null as has from pim_forge.forge_threads where thread_id = $1", [next.thread_id])).rows[0]?.has === true;
				await this.store.setState(q, next.thread_id, hasWorkspace ? "idle" : "provisioning", null, null);
				promoted.push(next.thread_id);
			}
			await this.saveBreaker(q, poolId, b);
			return promoted;
		});
	}

	/**
	 * A sandbox that is no thread's, such as a harness sign-in's, is about to run: checks the person's quota as a thread's is, and counts its minutes from now under `key` until `endSandbox`.
	 * A stretch begun again under the same key ends the one before. Throws as `quota` when the person may not; answers how long it may run, in minutes, or null for no limit.
	 */
	async beginSandbox(ownerId: string, key: string, provider: string, o: { maxMinutes?: number } = {}): Promise<{ wallClockMin: number | null }> {
		return tx(this.db, async (q) => {
			await q.query("select pg_advisory_xact_lock(hashtext($1))", [`forge_owner:${ownerId}`]);
			await this.endStretch(q, key, "restart");
			const { wallClockMin } = await this.checkQuota(q, ownerId, null, { startingWorkspaceThread: true });
			const limit = wallClockMin === null ? (o.maxMinutes ?? null) : Math.min(wallClockMin, o.maxMinutes ?? wallClockMin);
			const at = this.at(this.clock());
			await q.query("insert into pim_forge.forge_compute_usage (owner_id, thread_id, provider, began_at, reason, cap_at) values ($1,$2,$3,$4,'sandbox',$5)", [ownerId, key, provider, at, limit === null ? null : this.at(at.getTime() + limit * MINUTE_MS)]);
			return { wallClockMin: limit };
		});
	}

	/** The sandbox counted under `key` stopped running. */
	async endSandbox(key: string, reason = "stop"): Promise<void> {
		await tx(this.db, (q) => this.endStretch(q, key, reason));
	}

	private async endStretch(q: Queryable, key: string, reason: string): Promise<void> {
		await q.query("update pim_forge.forge_compute_usage set ended_at = $2, reason = $3 where thread_id = $1 and ended_at is null", [key, this.at(this.clock()), reason]);
	}

	/**
	 * The threads whose workspace has run past the end its quota gave it (the session limit, or the minutes the month had left), beyond a grace in which the sandbox host's own wall clock stops it first;
	 * the worker gives their sandboxes back. A sign-in's sandbox is deleted by the host at its limit, so its stretch is ended here at the end it was given.
	 */
	async overCap(): Promise<string[]> {
		const now = this.clock();
		await this.db.query("update pim_forge.forge_compute_usage set ended_at = cap_at, reason = 'session_limit' where ended_at is null and cap_at is not null and cap_at <= $1 and thread_id like 'login:%'", [this.at(now)]);
		return (await this.db.query<Row>("select u.thread_id from pim_forge.forge_compute_usage u join pim_forge.forge_slots s on s.thread_id = u.thread_id where u.ended_at is null and u.cap_at is not null and u.cap_at <= $1 order by u.cap_at", [this.at(now - SESSION_CAP_GRACE_MS)])).rows.map((r) => r.thread_id as string);
	}

	/** The held workspace has nothing to do: its slot is released after the idle grace (`graceMs`, longer for a thread that waits for the person) unless work arrives. */
	async markIdle(threadId: string, graceMs = this.idleGraceMs): Promise<void> {
		await this.db.query("update pim_forge.forge_slots set idle_since = coalesce(idle_since, $2) where thread_id = $1", [threadId, this.at(this.clock() + graceMs - this.idleGraceMs)]);
	}

	async markBusy(threadId: string): Promise<void> {
		await this.db.query("update pim_forge.forge_slots set idle_since = null where thread_id = $1", [threadId]);
	}

	/** Threads whose slot has been idle for the grace period, oldest first; the worker gives their sandboxes back (`ForgeWorker.reap`), which frees the slots. */
	async idleCandidates(): Promise<string[]> {
		return (await this.db.query<Row>("select thread_id from pim_forge.forge_slots where idle_since is not null and idle_since <= $1 order by idle_since", [this.at(this.clock() - this.idleGraceMs)])).rows.map((r) => r.thread_id as string);
	}

	/** Releases every slot idle for the grace period; the caller also tears down those workspaces. */
	async releaseIdle(): Promise<string[]> {
		const due = (await this.db.query<Row>("select thread_id from pim_forge.forge_slots where idle_since is not null and idle_since <= $1", [this.at(this.clock() - this.idleGraceMs)])).rows.map((r) => r.thread_id as string);
		for (const id of due) await this.release(id, "idle");
		return due;
	}

	/** A provision's result for the pool: three failures in a row open it for five minutes, then one probe is let through. Capacity, cancellation and quota are `ignored`. */
	async report(poolId: string, threadId: string, result: "success" | "failure" | "ignored"): Promise<PoolBreaker> {
		return tx(this.db, async (q) => {
			await lockPool(q, poolId);
			const next = poolResult(await this.breaker(q, poolId), threadId, result, this.clock());
			await this.saveBreaker(q, poolId, next);
			return next;
		}).then(async (b) => {
			if (b.retryAt === null) await this.promote(poolId);
			return b;
		});
	}

	async slots(poolId: string): Promise<string[]> {
		return (await this.db.query<Row>("select thread_id from pim_forge.forge_slots where pool_id = $1 order by acquired_at", [poolId])).rows.map((r) => r.thread_id);
	}

	async queue(poolId: string): Promise<string[]> {
		return (await this.db.query<Row>("select thread_id from pim_forge.forge_queue where pool_id = $1 order by seq", [poolId])).rows.map((r) => r.thread_id);
	}

	/** A person's login for a harness is refreshed by one holder at a time, so a rotating token (Codex) is never clobbered by a concurrent refresh. */
	async acquireLogin(ownerId: string, harness: string, holder: string, ttlMs = 60_000): Promise<boolean> {
		const r = await this.db.query(
			`insert into pim_forge.forge_login_locks (owner_id, harness, holder, expires_at) values ($1,$2,$3,$4)
			 on conflict (owner_id, harness) do update set holder = $3, expires_at = $4
			 where pim_forge.forge_login_locks.expires_at <= $5 or pim_forge.forge_login_locks.holder = $3`,
			[ownerId, harness, holder, this.at(this.clock() + ttlMs), this.at(this.clock())],
		);
		return (r.rowCount ?? 0) > 0;
	}

	async releaseLogin(ownerId: string, harness: string, holder: string): Promise<void> {
		await this.db.query("delete from pim_forge.forge_login_locks where owner_id = $1 and harness = $2 and holder = $3", [ownerId, harness, holder]);
	}

	/** Environment builds are deduplicated by key: one thread builds, the rest wait for its snapshot. */
	async acquireEnvBuild(envKey: string, holder: string, ttlMs = 15 * 60_000): Promise<"build" | "wait"> {
		const r = await this.db.query(
			`insert into pim_forge.forge_env_builds (env_key, holder, expires_at) values ($1,$2,$3)
			 on conflict (env_key) do update set holder = $2, expires_at = $3
			 where pim_forge.forge_env_builds.expires_at <= $4 or pim_forge.forge_env_builds.holder = $2`,
			[envKey, holder, this.at(this.clock() + ttlMs), this.at(this.clock())],
		);
		return (r.rowCount ?? 0) > 0 ? "build" : "wait";
	}

	async finishEnvBuild(envKey: string, holder: string): Promise<void> {
		await this.db.query("delete from pim_forge.forge_env_builds where env_key = $1 and holder = $2", [envKey, holder]);
	}
}
