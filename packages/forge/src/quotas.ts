// The cached subscription quota of each harness, per person (`forge_harness_quotas`, migration 0418): the
// latest reading a harness's probe produced around a turn or on demand, so the vault and a thread page can
// say what is left without asking the CLI again. A disconnect deletes the row: the allowance it described
// no longer belongs to Pim to report.
import { isHarness } from "@pim/shared/harnesses";
import type { HarnessQuotaSnapshot } from "@pim/shared/quota";
import { type Queryable, type Row } from "./db";

/** What a queryable can run: the pool, a scoped connection or a transaction. */
type Q = Pick<Queryable, "query">;

/** A stored snapshot as a snapshot, or null when what is stored isn't one for this harness (damaged, or written by a shape Pim no longer reads). */
export function quotaSnapshotOf(row: Row | undefined, harness: string): HarnessQuotaSnapshot | null {
	const snapshot = row?.snapshot as HarnessQuotaSnapshot | undefined;
	if (!snapshot || snapshot.harness !== harness || !Array.isArray(snapshot.buckets)) return null;
	return snapshot;
}

/** Keeps `snapshot` as the person's latest reading for its harness, replacing any older one. */
export async function upsertHarnessQuota(q: Q, ownerId: string, snapshot: HarnessQuotaSnapshot): Promise<void> {
	await q.query(
		"insert into pim_forge.forge_harness_quotas (owner_id, harness, snapshot, updated_at) values ($1,$2,$3,now()) on conflict (owner_id, harness) do update set snapshot = $3, updated_at = now()",
		[ownerId, snapshot.harness, JSON.stringify(snapshot)],
	);
}

/** The person's latest reading for `harness`, or null when none was kept. */
export async function loadHarnessQuota(q: Q, ownerId: string, harness: string): Promise<HarnessQuotaSnapshot | null> {
	if (!isHarness(harness)) return null;
	const row = (await q.query<Row>("select snapshot from pim_forge.forge_harness_quotas where owner_id = $1 and harness = $2", [ownerId, harness])).rows[0];
	return quotaSnapshotOf(row, harness);
}

/** The person's latest reading for every harness that has one, by harness id. */
export async function loadHarnessQuotas(q: Q, ownerId: string): Promise<Record<string, HarnessQuotaSnapshot>> {
	const rows = (await q.query<Row>("select harness, snapshot from pim_forge.forge_harness_quotas where owner_id = $1", [ownerId])).rows;
	const quotas: Record<string, HarnessQuotaSnapshot> = {};
	for (const row of rows) {
		const snapshot = quotaSnapshotOf(row, String(row.harness));
		if (snapshot) quotas[snapshot.harness] = snapshot;
	}
	return quotas;
}

/** Forgets the person's reading for `harness`, as a disconnect does: nothing about that sign-in is reported any more. */
export async function clearHarnessQuota(q: Q, ownerId: string, harness: string): Promise<void> {
	await q.query("delete from pim_forge.forge_harness_quotas where owner_id = $1 and harness = $2", [ownerId, harness]);
}
