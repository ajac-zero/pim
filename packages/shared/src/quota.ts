/**
 * How much of a subscription-backed coding harness's allowance a person has
 * used, normalized across the vendor CLIs (Muse Code, Codex, Antigravity and
 * Mistral Vibe) that know it. A harness that reports no dollar cost still
 * knows its plan's quota windows, so a thread can say what a turn consumed of
 * them and how much is left before the next reset. This file has no imports,
 * so the server, the packages and the web app can all read the same shapes.
 */

/** One quota window of a harness's plan: how much of it is used, and when it resets. `window` names the window when the vendor does (`5h`, `weekly`, `monthly`); percents run 0 to 100, and `used` and `limit` are in `currency` when the vendor bills in money (Mistral Vibe's budgets). */
export type HarnessQuotaBucket = {
	readonly id: string;
	readonly group?: string | null;
	readonly label: string;
	readonly window?: "5h" | "weekly" | "monthly" | (string & {}) | null;
	readonly usedPercent: number;
	readonly remainingPercent: number;
	readonly resetsAt?: string | null;
	readonly used?: number | null;
	readonly limit?: number | null;
	readonly currency?: string | null;
};

/** A reset credit the plan holds (Codex): one the person can spend to start a window again now. */
export type HarnessResetCredit = {
	readonly id?: string;
	readonly title: string;
	readonly expiresAt?: string | null;
};

/** What a harness's quota probe read at one moment: its plan, its windows and any reset credits. */
export type HarnessQuotaSnapshot = {
	readonly harness: string;
	readonly plan?: string | null;
	readonly capturedAt: string;
	readonly buckets: readonly HarnessQuotaBucket[];
	readonly resetCredits?: readonly HarnessResetCredit[];
};

/** What one turn consumed of one window: the growth in its used percent (and amount, where the window has one). `reset` says the window reset between the two snapshots, so the growth counts only what the new window shows. */
export type HarnessQuotaBucketDelta = {
	readonly id: string;
	readonly usedPercent: number;
	readonly used?: number | null;
	readonly reset?: boolean;
};

/**
 * What a turn consumed across its harness's windows, from the snapshots taken
 * around it. `sharedOverlap` says another of the person's turns on the same
 * harness ran during the same window, so the consumption may be theirs too.
 */
export type HarnessQuotaDelta = {
	readonly harness: string;
	readonly capturedAt: string;
	readonly buckets: readonly HarnessQuotaBucketDelta[];
	readonly sharedOverlap: boolean;
};

/** Clamps a percent into the range a window can honestly show. */
const percent = (value: number): number => (Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0);

/**
 * The consumption between two snapshots of one harness's quota, bucket by
 * bucket by id. A bucket that appears only in `after` counts its whole
 * reading; one that reset between them (its `resetsAt` moved) counts only
 * what the new window shows, marked `reset`. Amounts (`used`) are included
 * where both readings have one. Null when either snapshot is missing, so a
 * turn with no quota reading says nothing rather than nothing-ish.
 */
export function quotaDelta(before: HarnessQuotaSnapshot | null | undefined, after: HarnessQuotaSnapshot | null | undefined, sharedOverlap = false): HarnessQuotaDelta | null {
	if (!before || !after || !after.buckets.length) return null;
	const was = new Map(before.buckets.map((bucket) => [bucket.id, bucket]));
	const buckets: HarnessQuotaBucketDelta[] = [];
	for (const now of after.buckets) {
		const then = was.get(now.id);
		if (!then) {
			buckets.push({ id: now.id, usedPercent: percent(now.usedPercent), ...(now.used != null ? { used: now.used } : {}) });
			continue;
		}
		const reset = then.resetsAt != null && now.resetsAt != null && then.resetsAt !== now.resetsAt;
		const used = then.used != null && now.used != null ? (reset ? now.used : round2(now.used - then.used)) : null;
		buckets.push({ id: now.id, usedPercent: reset ? percent(now.usedPercent) : round2(now.usedPercent - then.usedPercent), ...(used !== null ? { used } : {}), ...(reset ? { reset: true } : {}) });
	}
	return { harness: after.harness, capturedAt: after.capturedAt, buckets, sharedOverlap };
}

const round2 = (value: number): number => Math.round(value * 100) / 100;
