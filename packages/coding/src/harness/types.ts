import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { Harness } from "@pim/shared/harnesses";
import type { HarnessQuotaSnapshot } from "@pim/shared/quota";

export type { HarnessQuotaBucket, HarnessQuotaBucketDelta, HarnessQuotaDelta, HarnessQuotaSnapshot, HarnessResetCredit } from "@pim/shared/quota";

/**
 * The contract between a coding thread and a vendor's coding agent CLI that
 * runs inside the thread's workspace (a "CLI harness"), such as Claude Code.
 * The CLI is the vendor's own, unmodified: Pim only builds its command line,
 * reads what it prints, line by line, and maps that into the thread's
 * transcript, log and test runs (./runner.ts, ../thread-do.ts).
 */

/** What one turn asks of the CLI. */
export type HarnessTurn = {
	/** What the person (or the thread's start) said: the turn's prompt. */
	readonly prompt: string;
	/** The CLI's session to go on with (`--resume`), or the new one this turn starts (`resume: false`). */
	readonly sessionId: string;
	readonly resume: boolean;
	/** The most the turn may spend, in dollars, as the CLI estimates it: the thread's budget left. Null when the thread has no budget, and for a CLI that estimates no cost, which can't be held to one. */
	readonly maxBudgetUsd: number | null;
	/** The model to ask for, or null for the CLI's own default. */
	readonly model: string | null;
	/** The reasoning effort to ask for (`low` to `max`), or null for the model's own. Only a CLI that takes one as a flag (Antigravity) reads it. */
	readonly effort?: string | null;
	/** Text appended to the CLI's own system prompt: what Pim tells every coding agent. */
	readonly instructions: string;
	/**
	 * What the session cost, and the tokens it used, before this turn, as the
	 * thread recorded them; nothing for a new session. A CLI that reports only
	 * what one run cost and used (Mistral Vibe) adds its run's to these, so its
	 * `result` and `usage` count the whole session, as the other CLIs' do.
	 */
	readonly sessionBefore: { readonly costUsd: number; readonly usage: HarnessUsage | null };
	/** The home the CLI runs with, which is the workspace's root (`workspaceRoot`); the checkout is `${home}/repo`. `/workspace` when absent. */
	readonly home?: string;
};

/** How a CLI's usage is counted: tokens of one model response. */
export type HarnessUsage = { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };

/**
 * What a CLI's output means to Pim, whatever the CLI: one or more of these
 * per line it prints. Messages are pi-ai's, so they go into the thread's
 * transcript as the Pi harness's do.
 */
export type HarnessEvent =
	/** The CLI started (or resumed) a session. */
	| { readonly type: "session"; readonly sessionId: string; readonly model: string | null }
	/** Text or thinking being written, before the message it belongs to is complete. */
	| { readonly type: "delta"; readonly kind: "text" | "thinking"; readonly text: string }
	/** A complete assistant message, with its usage when the CLI reports one; `messageId` names the model response it is part of. */
	| { readonly type: "assistant"; readonly message: AssistantMessage; readonly messageId: string | null }
	/**
	 * Results of tool calls the assistant made; `exitCode` when the CLI reports a shell command's own.
	 * `command` and `cwd` are the shell command's, when the CLI's result says them. `startedAt`, `endedAt` and
	 * `durationMs` are the CLI's own event timestamps and their difference, when it emits them (Muse Code's
	 * session log does); a harness that doesn't leaves them null — unknown, never a guessed zero.
	 */
	| { readonly type: "tool_result"; readonly message: ToolResultMessage; readonly exitCode?: number | null; readonly command?: string | null; readonly cwd?: string | null; readonly startedAt?: number | null; readonly endedAt?: number | null; readonly durationMs?: number | null }
	/**
	 * A tool call started, before its result exists: `at` is the harness log's own time for the start event
	 * when it carries one (Muse Code does), else null. Carries the call id so durable command telemetry can
	 * open the command's record at its true start and an interrupt can finalize it while it runs.
	 */
	| { readonly type: "tool_started"; readonly callId: string; readonly at: number | null }
	/**
	 * The tokens of the CLI's whole session so far, from a CLI that doesn't
	 * report each model response's: Codex reports the session's, Mistral Vibe
	 * the run's, which its parser adds to `sessionBefore`. A turn's usage is
	 * how much it grew.
	 */
	| { readonly type: "usage"; readonly usage: HarnessUsage }
	/** Something the CLI warned of that didn't stop the turn, such as a configuration it ignored. */
	| { readonly type: "notice"; readonly message: string }
	/** The CLI is retrying a failed model request. */
	| { readonly type: "retry"; readonly attempt: number; readonly maxRetries: number; readonly delayMs: number; readonly error: string; readonly status: number | null }
	/** The CLI refused a tool call no rule allowed. */
	| { readonly type: "permission_denied"; readonly tool: string; readonly message: string }
	/** The CLI can't reach the model because its login is missing or expired. */
	| { readonly type: "auth_failed"; readonly message: string }
	/**
	 * The turn's end, as the CLI reports it: whether it succeeded, why not
	 * (`budget`, `max_turns`, `error`), and the session's cost so far as the
	 * CLI estimates it. `sessionCostUsd` counts every turn of the session;
	 * null from a CLI that doesn't estimate one.
	 */
	| {
			readonly type: "result";
			readonly ok: boolean;
			readonly reason: "budget" | "max_turns" | "error" | null;
			readonly sessionId: string | null;
			readonly sessionCostUsd: number | null;
			readonly text: string | null;
			readonly errors: readonly string[];
	  }
	/** A line Pim couldn't read; kept for the operator, never shown as the agent's words. */
	| { readonly type: "unparsed"; readonly line: string };

/** Reads a CLI's output one line at a time. Stateful: it remembers what it needs across lines, such as which tool each call was. */
export interface HarnessParser {
	parseLine(line: string): HarnessEvent[];
	/**
	 * Reads what the CLI left in the workspace once it exited, for what its
	 * output didn't say, such as Mistral Vibe's summary of the run with what
	 * it cost. Its events come after all of the output's, as if it were the
	 * output's end. Without it, the output says everything.
	 */
	finish?(files: HarnessFiles): Promise<HarnessEvent[]>;
}

/** The workspace's files, as a parser's `finish` reads them. */
export type HarnessFiles = {
	/** A file's text, with the run's secrets taken out as from the CLI's output; null when there is no such file. */
	read(path: string): Promise<string | null>;
	/** Removes a file, or a directory with everything in it; nothing when there is no such path. */
	remove(path: string): Promise<void>;
};

/**
 * The CLI's own sign-in, inside a workspace, in one of two ways:
 *
 * - `paste_code`: the command prints a URL for the person to open, then
 *   reads the code the page shows them, which they paste into Pim, on its
 *   standard input (Claude Code).
 * - `device_code`: the command prints a URL and a code the person enters on
 *   that page, then polls the vendor until they have, and exits 0 once
 *   signed in (Codex's device-code login). Nothing is handed back to it.
 */
export type HarnessLoginFlow = {
	readonly mode: "paste_code" | "device_code";
	/** The sign-in command. With `paste_code`, its standard input is the code the person pastes, followed by a newline. */
	readonly command: readonly string[];
	/** The URL to send the person to, once the command has printed it; null until then. */
	authorizationUrl(output: string): string | null;
	/** With `device_code`: the code the person enters on that page, once the command has printed it; null until then. */
	userCode?(output: string): string | null;
};

/**
 * A harness's zero-model-turn quota inspection: the command that reads the
 * allowance (run in the workspace, with the CLI's usual environment and the
 * person's login or key already in place) and how its output becomes a
 * snapshot. `parse` returns null for output that isn't a quota reading, so
 * a CLI that changed its answers degrades to no quota, never to a wrong one.
 */
export type HarnessQuotaProbe = {
	/**
	 * The inspection command, as an argv run at the workspace's root, or a
	 * function of that root for a command that must name a path under it
	 * (Antigravity's login link, which reads the restored directory the
	 * vault put under the root).
	 */
	readonly command: readonly string[] | ((home: string) => readonly string[]);
	/** How long the inspection may take before it is stopped; about five seconds unless the reading takes longer. */
	readonly timeoutMs?: number;
	/** What the command printed, as a snapshot stamped `capturedAt`, or null when it isn't one. */
	parse(output: string, capturedAt: string): HarnessQuotaSnapshot | null;
};

/** One vendor CLI that can run a coding thread's turns. */
export interface CliHarness {
	/** The harness's id: the thread's `harness` and the vault's entry. */
	readonly id: Harness;
	/** The name people see. */
	readonly name: string;
	/** The command line of one turn, run in the repository's checkout. */
	buildCommand(turn: HarnessTurn): string[];
	/** A parser for one turn's output. */
	parser(turn: HarnessTurn): HarnessParser;
	/**
	 * Whether the CLI estimates what its session cost in dollars
	 * (`sessionCostUsd`). One that doesn't has its spend unmetered: it reads
	 * as not metered, not $0, and a budget isn't enforced against it. Its
	 * tokens are no stand-in: they say too little about what it charges (Amp
	 * counts the whole context again on every response).
	 */
	readonly reportsCost: boolean;
	/** The name of the CLI's shell tool in the transcript, whose commands may be test runs. */
	readonly shellTool: string;
	/** Environment the CLI always runs with, besides its config directory: such as turning its telemetry off. */
	readonly env: Readonly<Record<string, string>>;
	/** What of `env` names a path under the home, for a workspace whose home is not `/workspace`: replaces those entries. */
	homeEnv?(home: string): Record<string, string>;
	/**
	 * Narrow explicit exception for a CLI that reads its login strictly under `$HOME` with no vendor config-directory
	 * env var (Antigravity `agy` hardcodes `$HOME/.gemini/antigravity-cli/`). On a personal Outpost, Pim runs ONLY a
	 * harness with this flag under an isolated Pim-owned `HOME` so restored vault credentials never touch or overwrite
	 * the person's existing personal CLI config.
	 */
	readonly requiresIsolatedHome?: boolean;
	/** The hosts a workspace running it must reach, besides the git broker and package registries. */
	readonly egress: readonly string[];
	/**
	 * The command that sends `signal` to the turn's CLI process, found by its
	 * session id on its command line: SIGINT ends the turn the way a person
	 * pressing Ctrl-C does, so the CLI records it; SIGKILL when it doesn't.
	 */
	signalCommand(sessionId: string, signal: "INT" | "KILL", home?: string): string[];
	/**
	 * For a CLI that keeps its sessions open on the vendor's site (Amp): the
	 * command that closes the session's there, run in the workspace with the
	 * CLI's usual environment when the coding thread ends. Best-effort; a later
	 * turn reopens the session itself.
	 */
	archiveCommand?(sessionId: string): string[];
	/**
	 * Whether the CLI keeps its sessions on its vendor's servers (Amp's
	 * threads) rather than in files under its home in the workspace, which
	 * go with the workspace's volume if that is lost.
	 */
	readonly remoteSessions?: boolean;
	/**
	 * What the CLI prints on its error output when it exits without a result
	 * because its login or key was refused, for a CLI that says so only
	 * there (Amp).
	 */
	readonly loginFailure?: RegExp;
	/**
	 * Whether several runs of one person may use the login at once, which the others may not (the runner then takes the person's lock). Each run
	 * has a copy of the login in its own workspace, and `credentials.sync` keeps every copy in step with the vault: what a run refreshed is saved,
	 * and a login another run refreshed is put into the others, so that none spends a refresh token that was already spent. It is for a CLI whose
	 * copies can't hurt each other: one that reads the login again before it refreshes (Claude Code, Codex), one that never refreshes it (Muse Code), or one
	 * whose refresh doesn't invalidate the other copies' (Antigravity), with a `refreshFailure` for a refresh that is refused all the same.
	 */
	readonly concurrentLogin?: boolean;
	/** What the CLI says when its refresh of the login was refused, as another run may have spent the token first (or the login was replaced by a new sign-in): the turn is then tried once more with the vault's newest login. */
	readonly refreshFailure?: RegExp;
	/**
	 * How much of the person's subscription allowance the CLI knows is left,
	 * read without running a turn: a zero-model-turn inspection the runner
	 * takes before and after a turn (and the vault's refresh takes on
	 * demand), with the CLI's login and environment already in the workspace.
	 * Best-effort by contract: a probe that fails or times out reads as no
	 * snapshot and never fails the turn. Absent for a harness whose allowance
	 * Pim cannot ask about (Claude Code, Amp, Pi).
	 */
	readonly quota?: HarnessQuotaProbe;
	/** The CLI's own sign-in with a subscription, where it has one Pim can relay. */
	readonly login?: HarnessLoginFlow;
	/**
	 * With API-key sign-in, in place of `login`: the environment variable the
	 * CLI reads its key from, such as `MISTRAL_API_KEY`. A run sets it to the
	 * person's key from the vault (./auth.ts), and the runner takes the key
	 * out of everything the CLI prints (./runner.ts).
	 */
	readonly apiKeyEnv?: string;
}
