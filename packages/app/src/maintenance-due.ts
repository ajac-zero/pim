import type { Pool } from "pg";
import type { TriggerSpec } from "@pim/triggers/spec";
import { selectDueFiring } from "@pim/triggers/time";

/**
 * The earliest moment pending time-based work is due, as an epoch ms, or null when nothing
 * is scheduled: the next schedule per owner, each enabled time trigger's next firing
 * (computed from its spec and watermark), a codemode trigger's next wake, a process trigger's expiry, the next held retry,
 * the next pending approval's expiry, the next watch grant's renewal deadline, an erasure
 * to retry, the next queued device alert to send, and a reply still to be seen committed.
 *
 * One computation serves every host that must sleep until work is due and then wake exactly
 * once: the maintenance role's exact-deadline timer on Node, and the Worker package's
 * `MaintenanceDO` alarm in workerd. The caller adds any deadline of its own through
 * `extra` (the Node role's multi-hour update check) and takes the earliest.
 */
export async function nextMaintenanceDueAt(
	pool: Pool,
	options: { now?: number; lookbackMs?: number; renewMarginMs?: number; extra?: readonly (number | null | undefined)[] } = {},
): Promise<number | null> {
	const now = options.now ?? Date.now();
	const due: number[] = [];
	for (const candidate of options.extra ?? []) if (candidate !== null && candidate !== undefined && Number.isFinite(candidate)) due.push(candidate);
	const client = await pool.connect();
	try {
		await client.query("BEGIN");
		await client.query("SELECT set_config('pim.scope', 'all', true)");
		const scalars = (
			await client.query(
				`SELECT
					(SELECT min(next_at) FROM pim_app.schedule_wakeups) AS schedule_at,
					(SELECT min(resume_at) FROM pim_app.held_retries WHERE done_at IS NULL) AS retry_at,
					(SELECT min(expires_at) FROM pim_app.approvals WHERE state = 'waiting' AND expires_at IS NOT NULL) AS approval_at,
					(SELECT min(renew_before) FROM pim_app.watch_subscriptions WHERE status = 'active' AND renew_before IS NOT NULL) AS renew_at,
					(SELECT min((spec->'source'->>'expiresAt')::bigint) FROM pim_app.triggers WHERE lifecycle = 'enabled' AND source = 'process' AND spec->'source'->>'expiresAt' IS NOT NULL) AS process_at,
					(SELECT min(status_changed_at) + interval '60 seconds' FROM pim_app.accounts WHERE status = 'deleting') AS erasure_at,
					(SELECT min(send_after) FROM pim_app.push_queue WHERE state = 'pending') AS push_at,
					(SELECT min(wake_at) FROM pim_app.trigger_codemode_state WHERE status IN ('ready', 'sleeping')) AS codemode_at,
					(SELECT min(response_at) + interval '2 minutes' FROM pim_app.conversations WHERE response_at > now() - ($1 || ' milliseconds')::interval AND (notified_response_at IS NULL OR notified_response_at < response_at) AND deleted_at IS NULL AND kind NOT IN ('task', 'review') AND archived_at IS NULL) AS reply_at`,
				[String(options.lookbackMs ?? 60 * 60 * 1000)],
			)
		).rows[0] as Record<string, unknown>;
		const at = (v: unknown) => {
			const ms = v instanceof Date ? v.getTime() : typeof v === "string" || typeof v === "number" ? Number(v) : NaN;
			if (Number.isFinite(ms)) due.push(ms);
		};
		at(scalars.schedule_at);
		at(scalars.retry_at);
		at(scalars.approval_at);
		if (scalars.renew_at instanceof Date) due.push(scalars.renew_at.getTime() - (options.renewMarginMs ?? 10 * 60_000));
		at(scalars.process_at);
		at(scalars.erasure_at);
		// A queued device alert is due at its `send_after` (a reply's delay, a retry's backoff); a reply whose
		// committed text the pass has not seen yet is looked for again two minutes after it responded.
		at(scalars.push_at);
		at(scalars.codemode_at);
		at(scalars.reply_at);
		const timed = (await client.query("SELECT spec, watermark, enabled_at FROM pim_app.triggers WHERE lifecycle = 'enabled' AND source = 'time'")).rows as { spec: TriggerSpec; watermark: number | null; enabled_at: Date | null }[];
		for (const t of timed) {
			try {
				if (t.spec.source.kind !== "time") continue;
				const pick = selectDueFiring(t.spec.source, { now, after: Number(t.watermark ?? t.enabled_at?.getTime() ?? now) });
				if (pick.next !== null) due.push(pick.next);
			} catch {
				// A spec the scheduler cannot read is the tick's problem at its next pass, not a deadline's.
			}
		}
		await client.query("COMMIT");
	} finally {
		client.release();
	}
	return due.length ? Math.min(...due) : null;
}
