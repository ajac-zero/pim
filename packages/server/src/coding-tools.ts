// What an agent reads of a coding thread, in the words and limits v1's `coding_*` tools had (src/extensions/coding.ts): enough to decide what to do next, never a raw row (no nonce, no lease), and a diff or a test run cut to what fits a model's context.
import type { ThreadDiff, ThreadView } from "@pim/forge/forge";

/** The most of a diff the model reads at once. */
export const MAX_DIFF_CHARS = 30_000;
/** How many test runs, and how much of each one's output, the model reads. */
export const MAX_TEST_RUNS = 5;
export const MAX_TEST_OUTPUT_CHARS = 1_500;
/** How many threads a list shows. */
export const MAX_LISTED = 20;
/** A commit, as git names it; a branch or a commit for the diff's `head`. */
export const COMMIT = /^[0-9a-zA-Z]{4,64}$/;
export const BRANCH_OR_COMMIT = /^[\w./-]{1,200}$/;

/** The thread an agent names, by either spelling of the argument: v1's `thread_id` or the `thread` v2's first tools took. */
export const threadArg = (a: { thread_id?: string; thread?: string }): string => {
	// Both spellings may be given, but they must name the same thread: a scope must never act on one
	// thread while the caller named another.
	if (typeof a.thread_id === "string" && a.thread_id && typeof a.thread === "string" && a.thread && a.thread_id !== a.thread) throw new Error("thread_id and thread name different coding threads; say which one");
	const given = a.thread_id ?? a.thread;
	if (typeof given !== "string" || !given.trim()) throw new Error("Say which coding thread: thread_id is required");
	return given;
};

type Queue = { position: number | null };
type Checkpoint = { sha: string; message: string } | null;

/** How a thread is doing: its state, harness, where its work is, and what it has spent. */
export function brief(t: Omit<ThreadView, "capabilities"> & { capabilities?: ThreadView["capabilities"] }, o: { link: (id: string) => string; queue: Queue; checkpoint: Checkpoint }) {
	const pool = t.placement?.pool ?? "";
	// Null for a harness that reports no cost (Codex, Amp): its spend is unmetered, not $0.
	const unmetered = t.capabilities?.cost === "tokens-only" || (t.harness === "amp" && t.spentUsd === 0);
	// What is left of the subscription (and, for Mistral Vibe, of its budgets), and what the last turn used of it: the meaningful measure for a harness whose dollars are unmetered.
	const quota = t.quota
		? {
				plan: t.quota.plan ?? null,
				captured_at: t.quota.capturedAt,
				buckets: t.quota.buckets.map((b) => ({
					id: b.id,
					...(b.group ? { group: b.group } : {}),
					label: b.label,
					...(b.window ? { window: b.window } : {}),
					used_percent: b.usedPercent,
					remaining_percent: b.remainingPercent,
					...(b.resetsAt ? { resets_at: b.resetsAt } : {}),
					...(b.used != null ? { used: b.used } : {}),
					...(b.limit != null ? { limit: b.limit } : {}),
					...(b.currency ? { currency: b.currency } : {}),
				})),
				...(t.quota.resetCredits?.length ? { reset_credits: t.quota.resetCredits.map((c) => ({ title: c.title, ...(c.expiresAt ? { expires_at: c.expiresAt } : {}) })) } : {}),
			}
		: null;
	const lastTurnQuota = t.lastQuotaDelta
		? {
				shared_overlap: t.lastQuotaDelta.sharedOverlap,
				buckets: t.lastQuotaDelta.buckets.map((b) => ({ id: b.id, used_percent: b.usedPercent, ...(b.used != null ? { used: b.used } : {}), ...(b.reset ? { reset: true } : {}) })),
			}
		: null;
	const environment = (t.provisioning as { environment?: object } | null)?.environment;
	return {
		thread_id: t.threadId,
		url: o.link(t.threadId),
		status: t.state,
		harness: t.harness,
		...(t.orb ? { orb: { ...(t.orb.threadId ? { thread_id: t.orb.threadId } : {}), url: t.orb.url } } : {}),
		waiting: t.waiting?.kind ?? "unknown",
		...(t.stateReason ? { reason: t.stateReason } : {}),
		...(t.stateDetail ? { detail: t.stateDetail } : {}),
		...(o.queue.position !== null ? { position: o.queue.position, waiting_for: "slots_full" } : {}),
		repo: t.repo,
		branch: t.branch ?? "",
		...(t.pullRequestGrant ? { update_pull_request: t.pullRequestGrant } : {}),
		provider: t.workspaceRef?.provider ?? t.placement?.provider ?? "",
		pool,
		...(t.placement?.computerId ? { outpost: t.placement.computerId } : {}),
		task: t.task.length > 300 ? `${t.task.slice(0, 300)}…` : t.task,
		turn_under_way: t.state === "running",
		checkpoint: o.checkpoint,
		...(environment ? { environment } : {}),
		spent_usd: unmetered ? null : Number(t.spentUsd.toFixed(4)),
		budget_usd: t.budgetUsd,
		...(quota ? { quota } : {}),
		...(lastTurnQuota ? { last_turn_quota: lastTurnQuota } : {}),
	};
}

/** The space's threads, newest first. */
export function listing(rows: { threadId: string; harness: string; status: string; repo: string; branch: string | null; task: string; orb?: { threadId?: string; url?: string } | null }[]) {
	return {
		threads: rows.slice(0, MAX_LISTED).map((t) => ({
			thread_id: t.threadId,
			harness: t.harness,
			...(t.orb?.url ? { orb_url: t.orb.url, ...(t.orb.threadId ? { orb_id: t.orb.threadId } : {}) } : {}),
			status: t.status,
			repo: t.repo,
			branch: t.branch ?? "",
			task: t.task.length > 120 ? `${t.task.slice(0, 120)}…` : t.task,
		})),
		...(rows.length > MAX_LISTED ? { more: rows.length - MAX_LISTED } : {}),
	};
}

/** A thread's diff as the model reads it: cut at what fits, with where the rest is. */
export function diffText(d: ThreadDiff, branch: string | null, page: string): string {
	if (d.unpushedOrb) return `No pushed branch or commit found on the git host yet (checked ${branch ?? "its branch"}). Amp Orb threads run in Amp's cloud without a Pim workspace, so the diff view only sees changes once pushed to GitHub/Gitea (or pass head=<branch-or-sha> if pushed under another name). Read its transcript with coding_inspect for what the agent did so far, or coding_steer it to push a pim/* branch.`;
	if (!d.diff) return d.head ? "No changes." : "Nothing committed yet: each turn's changes are committed when it ends.";
	const clipped = d.diff.length > MAX_DIFF_CHARS;
	const more = clipped ? `\n[… ${d.diff.length - MAX_DIFF_CHARS} more characters: see ${page}]` : d.truncated ? "\n[The diff was too large to keep whole.]" : "";
	return `From ${d.since ?? "the start"} to ${d.head ?? "its latest work"}:\n${clipped ? d.diff.slice(0, MAX_DIFF_CHARS) : d.diff}${more}`;
}

type Run = { command: string; exit_code?: number | null; exitCode?: number | null; timedOut?: boolean; summary?: { passed: number; failed: number; skipped: number } | null; output: string };

/** One test run for the model: the command, how it exited, the counts when the runner said them, and the end of its output. */
export const testRun = (run: Run, o: { output?: boolean } = {}) => ({
	command: run.command,
	exit_code: run.exitCode ?? run.exit_code ?? null,
	...(run.timedOut ? { timed_out: true } : {}),
	...(run.summary ? { passed: run.summary.passed, failed: run.summary.failed, skipped: run.summary.skipped } : {}),
	...(o.output === false ? {} : { output: run.output.length > MAX_TEST_OUTPUT_CHARS ? `…${run.output.slice(-MAX_TEST_OUTPUT_CHARS)}` : run.output }),
});

/** The latest test runs, newest first. */
export const latestTests = (rows: Run[], n = MAX_TEST_RUNS, o: { output?: boolean } = {}) => (rows.length === 0 ? "It hasn't run any tests." : rows.slice(-n).reverse().map((r) => testRun(r, o)));
