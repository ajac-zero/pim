/**
 * What a subscription-backed coding harness says of how much of its allowance
 * is used: one normalized shape for Muse Code, Codex, Antigravity and Mistral
 * Vibe, however each CLI or API reports it, and the change a turn made to it.
 * It has no imports, so the web app reads the same types.
 */

/** One allowance of a plan, such as the 5-hour window or the weekly one, or one pool of models. */
export type HarnessQuotaBucket = {
	/** Stable within a harness: `5h`, `weekly`, `vibe_budget`, or a pool's own id. */
	id: string;
	/** The pool the bucket belongs to, when a plan has several (Antigravity's "Gemini Models" and "Claude and GPT models"). */
	group?: string | null;
	label: string;
	window?: "5h" | "weekly" | "monthly" | string | null;
	usedPercent: number;
	remainingPercent: number;
	/** When the allowance starts over, as an ISO time. */
	resetsAt?: string | null;
	/** With an amount rather than a share (Mistral's budget): what is used and the most there is, in `currency`. */
	used?: number | null;
	limit?: number | null;
	currency?: string | null;
};

/** A credit that resets a window early, which Codex grants some plans. */
export type HarnessResetCredit = { id?: string; title: string; expiresAt?: string | null };

export type HarnessQuotaSnapshot = {
	harness: string;
	plan?: string | null;
	/** When the snapshot was taken, as an ISO time. */
	capturedAt: string;
	buckets: HarnessQuotaBucket[];
	resetCredits?: HarnessResetCredit[];
};

/** How one bucket moved over a turn. */
export type HarnessQuotaBucketDelta = {
	id: string;
	group?: string | null;
	label: string;
	window?: string | null;
	/** Percentage points of the allowance the turn used; null when the window started over meanwhile and the turn's share can't be told. */
	usedPercent: number | null;
	/** In `currency`, for a bucket that counts an amount. */
	used?: number | null;
	currency?: string | null;
	/** The window started over between the two snapshots. */
	reset?: boolean;
};

export type HarnessQuotaDelta = { buckets: HarnessQuotaBucketDelta[] };

/** What a turn records of the allowance: both snapshots, how they differ, and whether another turn of the same login ran meanwhile, which makes the difference an upper bound. */
export type TurnQuota = {
	quotaBefore: HarnessQuotaSnapshot | null;
	quotaAfter: HarnessQuotaSnapshot | null;
	quotaDelta: HarnessQuotaDelta | null;
	sharedOverlap: boolean;
};

const round = (value: number) => Math.round(value * 100) / 100;

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The share used, clamped to 0–100, and what is left of it. */
export function quotaPercents(usedPercent: number): { usedPercent: number; remainingPercent: number } {
	const used = Math.min(100, Math.max(0, round(usedPercent)));
	return { usedPercent: used, remainingPercent: round(100 - used) };
}

const sameInstant = (a: string | null | undefined, b: string | null | undefined) => {
	if (!a || !b) return a === b || (!a && !b);
	const x = Date.parse(a);
	const y = Date.parse(b);
	// Providers' reset times drift by a second or so between two reads of one window; a minute apart is another window.
	return Number.isFinite(x) && Number.isFinite(y) ? Math.abs(x - y) < 60_000 : a === b;
};

/**
 * What a turn did to each bucket both snapshots have: the growth of the used share (and of the amount used, for a bucket that counts one). When a bucket's window
 * started over between them (its reset time moved on, or its usage went down), the growth can't be read off the two numbers: the bucket says `reset` and its
 * share is null. Null without both snapshots, or when no bucket is in both.
 */
export function quotaDelta(before: HarnessQuotaSnapshot | null | undefined, after: HarnessQuotaSnapshot | null | undefined): HarnessQuotaDelta | null {
	if (!before || !after) return null;
	const buckets: HarnessQuotaBucketDelta[] = [];
	for (const next of after.buckets) {
		const prev = before.buckets.find((bucket) => bucket.id === next.id && (bucket.group ?? null) === (next.group ?? null));
		if (!prev) continue;
		const moved = !sameInstant(prev.resetsAt, next.resetsAt) && Boolean(prev.resetsAt) && Boolean(next.resetsAt) && Date.parse(next.resetsAt!) > Date.parse(prev.resetsAt!);
		const fell = next.usedPercent < prev.usedPercent;
		const entry: HarnessQuotaBucketDelta = { id: next.id, group: next.group ?? null, label: next.label, window: next.window ?? null, usedPercent: null, ...(next.currency ? { currency: next.currency } : {}) };
		if (moved || fell) {
			entry.reset = true;
			entry.usedPercent = null;
		} else {
			entry.usedPercent = round(next.usedPercent - prev.usedPercent);
		}
		if (isNumber(prev.used) && isNumber(next.used) && !entry.reset) entry.used = round(next.used - prev.used);
		buckets.push(entry);
	}
	return buckets.length ? { buckets } : null;
}

/** The bucket a person should see first: the one most used, so the nearest limit shows. */
export function tightestBucket(snapshot: HarnessQuotaSnapshot | null | undefined): HarnessQuotaBucket | null {
	let best: HarnessQuotaBucket | null = null;
	for (const bucket of snapshot?.buckets ?? []) if (!best || bucket.usedPercent > best.usedPercent) best = bucket;
	return best;
}

/** The bucket of a delta that grew most, for a one-line summary of a turn; null when none grew or all reset. */
export function largestDelta(delta: HarnessQuotaDelta | null | undefined): HarnessQuotaBucketDelta | null {
	let best: HarnessQuotaBucketDelta | null = null;
	for (const bucket of delta?.buckets ?? []) if (bucket.usedPercent !== null && (!best || bucket.usedPercent > (best.usedPercent ?? 0))) best = bucket;
	return best;
}

/** Whether a value read back from storage or the API looks like a snapshot; anything else is dropped rather than shown. */
export function parseQuotaSnapshot(value: unknown): HarnessQuotaSnapshot | null {
	if (typeof value !== "object" || value === null) return null;
	const v = value as Record<string, unknown>;
	if (typeof v.harness !== "string" || typeof v.capturedAt !== "string" || !Array.isArray(v.buckets)) return null;
	const buckets = v.buckets.filter((b): b is HarnessQuotaBucket => typeof b === "object" && b !== null && typeof (b as HarnessQuotaBucket).id === "string" && typeof (b as HarnessQuotaBucket).label === "string" && isNumber((b as HarnessQuotaBucket).usedPercent) && isNumber((b as HarnessQuotaBucket).remainingPercent));
	return { ...(v as HarnessQuotaSnapshot), buckets };
}
