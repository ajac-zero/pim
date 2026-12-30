import { OwnerId, PartitionId } from "@pim/contracts/identity";
import type { PartitionLease } from "@pim/contracts/runtime-seam";
import { type Db, SCHEMA } from "./db.ts";
import type { OwnerFence } from "./storage.ts";

const S = SCHEMA;

export type StewardOptions = {
	readonly db: Db;
	/** Names this Runner process; two Runners must not share one. */
	readonly holderId: string;
	/** How long a lease lasts without renewal; default 15 s. */
	readonly leaseTtlMs?: number;
	/** How often a held lease is renewed; default a third of the TTL. */
	readonly renewEveryMs?: number;
	/** A lease is treated as lost this long before its database expiry, so work stops before another owner can start. Default a fifth of the TTL. */
	readonly safetyMarginMs?: number;
};

/**
 * A held lease on one partition. The database row is the authority: `epoch` is the fence token every commit carries.
 * Locally the lease keeps a deadline measured on this process's monotonic clock from the database's own remaining time,
 * so clock skew between hosts never extends it. When renewal fails or the deadline passes, `signal` aborts and the
 * `onLost` listeners run once: the Runner closes the Harness and aborts model and tool dispatch.
 */
export class Lease implements OwnerFence, PartitionLease {
	readonly ownerId: OwnerId;
	readonly partitionId: PartitionId;
	readonly holderId: string;
	readonly epoch: bigint;
	readonly kind: "home" | "family";
	/** The commit-sequencing row's activation sequence when the lease was taken. */
	readonly activationSeq: bigint;
	/** When the partition next needs a Runner, as recorded when the lease was taken. */
	readonly dueAt: string | null;
	#expiresAt: number;
	readonly #abort = new AbortController();
	readonly #listeners = new Set<(reason: string) => void>();
	readonly #steward: Steward;
	#deadline: number;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	#lostReason: string | undefined;
	#renewing: Promise<void> | undefined;

	constructor(steward: Steward, row: { ownerId: string; partitionId: string; epoch: bigint; kind: "home" | "family"; remainingMs: number; sentAt: number; activationSeq?: bigint; dueAt?: string | null }) {
		this.#steward = steward;
		this.ownerId = OwnerId.parse(row.ownerId);
		this.partitionId = PartitionId.parse(row.partitionId);
		this.holderId = steward.holderId;
		this.epoch = row.epoch;
		this.kind = row.kind;
		this.activationSeq = row.activationSeq ?? 0n;
		this.dueAt = row.dueAt ?? null;
		this.#expiresAt = Date.now() + row.remainingMs;
		this.#deadline = row.sentAt + row.remainingMs - steward.safetyMarginMs;
		this.#armDeadline();
	}

	/** A lease nobody renews is lost at its local deadline even when no heartbeat tick runs (a stalled event loop or database). */
	#armDeadline(): void {
		if (this.#deadlineTimer !== undefined) clearTimeout(this.#deadlineTimer);
		this.#deadlineTimer = setTimeout(() => this.lose("the lease ran past its local deadline"), Math.max(0, this.#deadline - performance.now()));
		this.#deadlineTimer.unref?.();
	}

	get isHome(): boolean {
		return this.kind === "home";
	}
	/** The database lease expiry as this process last learned it (wall clock, for display; validity uses the monotonic deadline). */
	get leaseExpiresAt(): string {
		return new Date(this.#expiresAt).toISOString();
	}

	get signal(): AbortSignal {
		return this.#abort.signal;
	}
	get lostReason(): string | undefined {
		return this.#lostReason;
	}
	isLocallyValid(): boolean {
		return this.#lostReason === undefined && performance.now() < this.#deadline;
	}

	/** Run `listener` once when the lease is lost (immediately when it already is). */
	onLost(listener: (reason: string) => void): () => void {
		if (this.#lostReason !== undefined) {
			listener(this.#lostReason);
			return () => {};
		}
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Start the renewal heartbeat. */
	startHeartbeat(): void {
		if (this.#timer !== undefined || this.#lostReason !== undefined) return;
		const tick = (): void => {
			this.#timer = undefined;
			if (this.#lostReason !== undefined) return;
			if (performance.now() >= this.#deadline) {
				this.lose("the lease ran past its local deadline");
				return;
			}
			this.#renewing = this.#steward
				.renew(this)
				.catch((error: unknown) => {
					// A transient database error is retried until the local deadline; a rejection is final.
					if (error instanceof LeaseRejected) this.lose(error.message);
				})
				.finally(() => {
					this.#renewing = undefined;
					if (this.#lostReason === undefined) this.#timer = setTimeout(tick, this.#steward.renewEveryMs);
				});
		};
		this.#timer = setTimeout(tick, this.#steward.renewEveryMs);
	}

	/** @internal */
	extend(remainingMs: number, sentAt: number): void {
		if (this.#lostReason !== undefined) return;
		this.#deadline = Math.max(this.#deadline, sentAt + remainingMs - this.#steward.safetyMarginMs);
		this.#expiresAt = Date.now() + remainingMs;
		this.#armDeadline();
	}

	/** Give the lease up locally: stop renewing, abort the signal, notify listeners. Does not touch the database. */
	lose(reason: string): void {
		if (this.#lostReason !== undefined) return;
		this.#lostReason = reason;
		if (this.#timer !== undefined) clearTimeout(this.#timer);
		this.#timer = undefined;
		if (this.#deadlineTimer !== undefined) clearTimeout(this.#deadlineTimer);
		this.#deadlineTimer = undefined;
		this.#abort.abort(new Error(`Lost partition ${this.partitionId} at epoch ${this.epoch}: ${reason}`));
		for (const listener of [...this.#listeners]) {
			try {
				listener(reason);
			} catch {}
		}
		this.#listeners.clear();
	}

	async stopHeartbeat(): Promise<void> {
		if (this.#timer !== undefined) clearTimeout(this.#timer);
		this.#timer = undefined;
		await this.#renewing;
	}
}

/** A renewal the database refused: another owner holds a higher epoch, or the row is gone. */
export class LeaseRejected extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LeaseRejected";
	}
}

export type ReleaseResult = { released: true } | { released: false; reason: "new_work" | "lost" };

/** Takes, renews and releases partition leases for one Runner. */
export class Steward {
	readonly db: Db;
	readonly holderId: string;
	readonly leaseTtlMs: number;
	readonly renewEveryMs: number;
	readonly safetyMarginMs: number;
	readonly #held = new Set<Lease>();
	#draining = false;

	constructor(options: StewardOptions) {
		this.db = options.db;
		this.holderId = options.holderId;
		this.leaseTtlMs = options.leaseTtlMs ?? 15_000;
		this.renewEveryMs = options.renewEveryMs ?? Math.floor(this.leaseTtlMs / 3);
		this.safetyMarginMs = options.safetyMarginMs ?? Math.floor(this.leaseTtlMs / 5);
	}

	get draining(): boolean {
		return this.#draining;
	}
	get held(): readonly Lease[] {
		return [...this.#held];
	}

	/**
	 * Take the lease on one partition when it is free or expired, with the next epoch. The epoch only ever grows, so a
	 * previous owner that is still running is fenced the moment this statement commits.
	 */
	async acquire(ownerId: string, partitionId: string): Promise<Lease | undefined> {
		if (this.#draining) return undefined;
		const sentAt = performance.now();
		const result = await this.db.read<{ epoch: string; kind: "home" | "family"; remaining_ms: number; activation_seq: string | null; due_at: Date | null }>(
			ownerId,
			`UPDATE ${S}.partitions SET holder_id = $3, epoch = epoch + 1, lease_expires_at = clock_timestamp() + ($4::int * interval '1 millisecond')
			 WHERE owner_id = $1 AND partition_id = $2 AND (holder_id IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
			 RETURNING epoch AS epoch, kind, ($4::int)::float8 AS remaining_ms,
			   (SELECT activation_seq FROM ${S}.due_work d WHERE d.owner_id = $1 AND d.partition_id = $2) AS activation_seq,
			   (SELECT next_due_at FROM ${S}.due_work d WHERE d.owner_id = $1 AND d.partition_id = $2) AS due_at`,
			[ownerId, partitionId, this.holderId, this.leaseTtlMs],
		);
		const row = result.rows[0];
		if (row === undefined) return undefined;
		const lease = new Lease(this, { ownerId, partitionId, epoch: BigInt(row.epoch), kind: row.kind, remainingMs: row.remaining_ms, sentAt, activationSeq: BigInt(row.activation_seq ?? 0), dueAt: row.due_at?.toISOString() ?? null });
		this.#held.add(lease);
		lease.onLost(() => this.#held.delete(lease));
		return lease;
	}

	/**
	 * Claim the next partition that needs an owner: one whose due-work row says so (or whose due time has come) and whose
	 * lease is free or expired. Candidates are locked with SKIP LOCKED so Runners claiming together take different ones.
	 */
	async claimNext(options: { ownerId?: string } = {}): Promise<Lease | undefined> {
		if (this.#draining) return undefined;
		const sentAt = performance.now();
		const result = await this.db.transaction(
			options.ownerId ?? "",
			async (client) => {
				const picked = await client.query<{ owner_id: string; partition_id: string }>(
					`SELECT d.owner_id, d.partition_id FROM ${S}.due_work d JOIN ${S}.partitions p USING (owner_id, partition_id)
					 WHERE (d.state = 'needs_owner' OR d.next_due_at <= clock_timestamp())
					   AND (p.holder_id IS NULL OR p.lease_expires_at <= clock_timestamp())
					   AND ($1::text IS NULL OR d.owner_id = $1)
					 ORDER BY coalesce(d.next_due_at, d.updated_at) LIMIT 1 FOR UPDATE OF p SKIP LOCKED`,
					[options.ownerId ?? null],
				);
				const row = picked.rows[0];
				if (row === undefined) return undefined;
				const taken = await client.query<{ epoch: string; kind: "home" | "family" }>(
					`UPDATE ${S}.partitions SET holder_id = $3, epoch = epoch + 1, lease_expires_at = clock_timestamp() + ($4::int * interval '1 millisecond')
					 WHERE owner_id = $1 AND partition_id = $2 RETURNING epoch AS epoch, kind`,
					[row.owner_id, row.partition_id, this.holderId, this.leaseTtlMs],
				);
				const t = taken.rows[0];
				if (t === undefined) return undefined;
				return { ownerId: row.owner_id, partitionId: row.partition_id, epoch: BigInt(t.epoch), kind: t.kind };
			},
			{ scope: "all" },
		);
		if (result === undefined) return undefined;
		const lease = new Lease(this, { ...result, remainingMs: this.leaseTtlMs, sentAt });
		this.#held.add(lease);
		lease.onLost(() => this.#held.delete(lease));
		return lease;
	}

	/** Extend a lease. Throws `LeaseRejected` when the row now belongs to another epoch. */
	async renew(lease: Lease): Promise<void> {
		const sentAt = performance.now();
		const result = await this.db.read<{ remaining_ms: number }>(
			lease.ownerId,
			`UPDATE ${S}.partitions SET lease_expires_at = clock_timestamp() + ($5::int * interval '1 millisecond')
			 WHERE owner_id = $1 AND partition_id = $2 AND holder_id = $3 AND epoch = $4
			 RETURNING ($5::int)::float8 AS remaining_ms`,
			[lease.ownerId, lease.partitionId, lease.holderId, lease.epoch, this.leaseTtlMs],
		);
		if (result.rows[0] === undefined) throw new LeaseRejected(`partition ${lease.partitionId} is owned by a higher epoch`);
		lease.extend(this.leaseTtlMs, sentAt);
	}

	/**
	 * Release a lease only if nothing arrived for the partition since the owner last looked. `seenActivation` is the
	 * due-work activation_seq the owner read before its final inspection. One statement checks that value, the command
	 * inbox, the durable signals and the outbox, records the next due time, and clears the owner; any new work makes it
	 * release nothing, and the owner carries on.
	 */
	async release(lease: Lease, options: { seenActivation: number; nextDueAt?: Date | undefined; reason?: string }): Promise<ReleaseResult> {
		await lease.stopHeartbeat();
		const result = await this.db.read<{ released: boolean }>(
			lease.ownerId,
			`WITH quiet AS (
				UPDATE ${S}.due_work SET state = 'quiescent', next_due_at = $5, reason = $6, updated_at = clock_timestamp()
				WHERE owner_id = $1 AND partition_id = $2 AND activation_seq = $7
				  AND NOT EXISTS (SELECT 1 FROM ${S}.command_inbox c WHERE c.owner_id = $1 AND c.partition_id = $2 AND c.done_at IS NULL)
				  AND NOT EXISTS (SELECT 1 FROM ${S}.durable_signals s WHERE s.owner_id = $1 AND s.partition_id = $2 AND s.settled_at IS NULL)
				  AND NOT EXISTS (SELECT 1 FROM ${S}.signal_outbox o WHERE o.owner_id = $1 AND o.source_partition_id = $2 AND o.delivered_at IS NULL)
				RETURNING 1
			), freed AS (
				UPDATE ${S}.partitions SET holder_id = NULL, lease_expires_at = NULL
				WHERE owner_id = $1 AND partition_id = $2 AND holder_id = $3 AND epoch = $4 AND EXISTS (SELECT 1 FROM quiet)
				RETURNING 1
			)
			SELECT EXISTS (SELECT 1 FROM freed) AS released`,
			[lease.ownerId, lease.partitionId, lease.holderId, lease.epoch, options.nextDueAt ?? null, options.reason ?? null, options.seenActivation],
		);
		if (result.rows[0]?.released === true) {
			lease.lose("released");
			return { released: true };
		}
		const holder = await this.db.read<{ epoch: string; holder_id: string | null }>(lease.ownerId, `SELECT epoch, holder_id FROM ${S}.partitions WHERE owner_id = $1 AND partition_id = $2`, [
			lease.ownerId,
			lease.partitionId,
		]);
		const stillMine = holder.rows[0]?.holder_id === lease.holderId && BigInt(holder.rows[0]?.epoch ?? -1) === lease.epoch;
		if (stillMine) lease.startHeartbeat();
		return { released: false, reason: stillMine ? "new_work" : "lost" };
	}

	/**
	 * Give a partition up while it still has work: the next Runner claims it at once. Used when this Runner drains or
	 * cannot keep running a partition it holds (the wake intent is persisted before the lease is cleared). With `retryInMs`,
	 * for a partition that just failed here, it is claimed only after that long unless new work arrives for it.
	 */
	async handOff(lease: Lease, reason: string, options: { retryInMs?: number } = {}): Promise<void> {
		await lease.stopHeartbeat();
		await this.db.transaction(lease.ownerId, async (client) => {
			const held = await client.query(
				`UPDATE ${S}.partitions SET holder_id = NULL, lease_expires_at = NULL WHERE owner_id = $1 AND partition_id = $2 AND holder_id = $3 AND epoch = $4 RETURNING 1`,
				[lease.ownerId, lease.partitionId, lease.holderId, lease.epoch],
			);
			if (held.rowCount === 0) return;
			await client.query(
				`INSERT INTO ${S}.due_work (owner_id, partition_id, state, next_due_at, activation_seq, reason)
				 VALUES ($1, $2, CASE WHEN $4::int IS NULL THEN 'needs_owner' ELSE 'quiescent' END, clock_timestamp() + ($4::int * interval '1 millisecond'), 1, $3)
				 ON CONFLICT (owner_id, partition_id) DO UPDATE SET state = excluded.state, next_due_at = excluded.next_due_at, activation_seq = ${S}.due_work.activation_seq + 1, reason = $3, updated_at = clock_timestamp()`,
				[lease.ownerId, lease.partitionId, reason, options.retryInMs ?? null],
			);
		});
		lease.lose("handed off");
	}

	/** Stop claiming partitions; the Runner finishes or checkpoints its active turns, then releases what it holds. */
	beginDrain(): void {
		this.#draining = true;
	}
}
