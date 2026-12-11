/**
 * The message that tells an agent a coding thread it started ended a turn or stalled, in the form the chat view
 * recognises (`codingNoticeOf` in the web app, `CODING_EVENT` in ./transcript.ts). v1 writes the same text from
 * `turnEndedMessage` in src/coding/supervisor.ts; v2 writes it from Forge's wakes.
 */
export type CodingWakeFacts = {
	threadId: string;
	outcome: "completed" | "failed" | "cancelled";
	/** The thread's state in Forge, such as "idle" or "failed". */
	state: string;
	spentUsd: number;
	budgetUsd: number | null;
	/** The public URL of the deployment, or null when it has none, which leaves the link a path. */
	origin: string | null;
	/** Why it ended, when that adds to the outcome. */
	detail?: string | null;
	/** The short commit its changes are committed as. */
	checkpoint?: string | null;
	/** The thread's last message. */
	said?: string | null;
};

const OUTCOMES: Record<CodingWakeFacts["outcome"], string> = {
	completed: "finished its turn",
	failed: "stopped with an error",
	cancelled: "was cancelled",
};

/** Where a person opens a coding thread in the web app. */
export const codingThreadPath = (threadId: string) => `/coding/${threadId}`;

export function codingWakeText(f: CodingWakeFacts): string {
	const lines = [
		`[Coding thread ${f.threadId}] It ${OUTCOMES[f.outcome]}.`,
		`State: ${f.state}. Spent $${f.spentUsd.toFixed(2)}${f.budgetUsd === null ? "" : ` of its $${f.budgetUsd} budget`}.`,
		`Link: ${f.origin?.replace(/\/$/, "") ?? ""}${codingThreadPath(f.threadId)}`,
	];
	if (f.detail) lines.push(`Detail: ${f.detail}`);
	if (f.outcome === "failed") lines.push("This looks like a failure. The thread keeps its workspace, branch, transcript and saved harness session, so once the blocker is cleared continue the same thread with coding_steer; it resumes in place. Start a fresh thread with the same task only if coding_steer reports workspace_not_running (the workspace cannot be made again); if that fails too, tell the person.");
	if (f.checkpoint) lines.push(`Its changes are committed as ${f.checkpoint.slice(0, 12)}.`);
	if (f.said) lines.push("It last said:", f.said);
	lines.push(
		'Look with coding_inspect (view transcript with tail=true or role="assistant", then transcript_output for full messages; or status, diff or tests for its recorded checks; coding_commands for its structured command timings); tell it more with coding_steer, run a check explicitly with coding_run_check, and stop its current work with coding_interrupt. It pushes its own branch and opens its own pull request when its work is ready. You may push or merge only when authorized by the user, subject to applicable approvals and repository branch protection. Never steer a thread just to ask for a summary or diff printout. Tell the person what matters.',
	);
	return lines.join("\n");
}

/** What the agent reads when a thread it started has made no progress, as v1's `Stalled:` message did. */
export function codingStallText(threadId: string, stage: string, reasons: readonly string[]): string {
	return `[Coding thread ${threadId}] Stalled: ${stage === "2" ? "escalated — " : ""}${reasons.length ? [...new Set(reasons)].join("; ") : "no progress"}. Supervision notice ${stage}/2: inspect once if needed; Pim won't wake again for this quiet spell unless it escalates or the turn ends.`;
}
