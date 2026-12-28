import type { AssistantMessage, JsonObject, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { HARNESS_HOME } from "../vault/inject";
import { isQuotaObject, quotaJson, quotaNum, quotaStr, quotaTime } from "./quota";
import type { CliHarness, HarnessEvent, HarnessParser, HarnessQuotaSnapshot, HarnessTurn, HarnessUsage } from "./types";

/**
 * Antigravity (`antigravity`): Google's `agy` CLI, unmodified, run headless
 * with `-p` and read as stream-json
 * (https://antigravity.google/docs/cli/headless). It signs in with the
 * person's own Google AI plan through its own login (`agy acp --login`),
 * which on a machine with no desktop keyring keeps its OAuth token in
 * `$HOME/.gemini/antigravity-cli/antigravity-oauth-token`. Google's terms
 * allow exactly this: the unmodified CLI in headless mode, called from
 * another harness, for one person's own login
 * (https://antigravity.google/docs/faq).
 *
 * Permissions: the workspace is a gVisor sandbox of the thread's own, with an
 * egress allowlist and no credential but the CLI's login, and the work is
 * reviewed as a diff before anything is pushed. So every tool call is
 * approved (`--dangerously-skip-permissions`), since a headless run denies
 * what would ask and nobody is there to answer.
 *
 * What it doesn't do: `-p` loads the `.agents/` hooks and MCP servers of the
 * checked-out repository, and no flag turns that off (checked with 1.5.26),
 * so the disclosure tells people to use it only on repositories they trust
 * (@pim/shared/harnesses).
 *
 * Checked against `agy` 1.5.26.
 */

/** Where a turn's CLI log goes: named by the turn's session, so the turn's process is found by it (`signalCommand`) even before the CLI says its conversation id. */
export const antigravityLogFile = (sessionId: string) => `/tmp/pim-agy-${sessionId}.log`;

/**
 * Points `agy` at the login the vault restored, where the run's `HOME` is
 * not the workspace's root: on a legacy v1 Outpost `HOME` is the session's own
 * `home/` while the vault restores under `work/`; on a v2 personal Outpost,
 * `antigravity` uses the narrow `requiresIsolatedHome` exception so `HOME` is
 * already the session's Pim-owned `authDir` (where `$target` equals `$src`,
 * leaving the user's real `~/.gemini/antigravity-cli` completely untouched).
 * `agy` has no config-directory variable and reads strictly under
 * `$HOME/.gemini/antigravity-cli/`, so only when `$target` and `$src` differ
 * (and never on a real user home) does it link `$target` to `$src`.
 * `exec`, so the process `signalCommand` finds by its log file is `agy`'s own,
 * with no wrapper left in front of it.
 */
const START =
	'src=$1; home=${HOME%/}; target="$home/.gemini/antigravity-cli"; if [ -n "$home" ] && [ "$target" != "$src" ] && [ ! "$target" -ef "$src" ]; then mkdir -p "$home/.gemini" "$src" && rm -rf "$target" && ln -s "$src" "$target"; fi; shift; exec "$@"';

/** The reasoning efforts the CLI takes (`--effort`). */
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** A model slug that already says its effort (`gemini-4-neon-high`): `--effort` on it would contradict itself. */
const MODEL_EFFORT = /-(?:low|medium|high|xhigh|max)$/i;

/** The value of `--effort` for the turn, or null for none: the model's own, one an Orchestrator model has no choice of (the CLI refuses `--effort` with it), or a level the CLI doesn't know. */
function effortFlag(turn: Pick<HarnessTurn, "model" | "effort">): string | null {
	const asked = turn.effort?.trim().toLowerCase();
	if (!asked) return null;
	// Pi's lowest level is `minimal`; the CLI's is `low`.
	const level = asked === "minimal" ? "low" : asked;
	if (!EFFORTS.includes(level)) return null;
	const model = turn.model?.trim() ?? "";
	return MODEL_EFFORT.test(model) || /orchestrator/i.test(model) ? null : level;
}

export const antigravity: CliHarness = {
	id: "antigravity",
	name: "Antigravity",
	buildCommand(turn: HarnessTurn): string[] {
		const effort = effortFlag(turn);
		// Through `sh` (START above): $1 is where the vault restored the login, then `agy`'s own command line.
		const src = `${turn.home ?? HARNESS_HOME}/.gemini/antigravity-cli`;
		return [
			"/bin/sh",
			"-c",
			START,
			"agy",
			src,
			"agy",
			"-p",
			// A resumed conversation already holds Pim's instructions, from its first turn.
			turn.resume ? turn.prompt : `${turn.instructions}\n\n${turn.prompt}`,
			"--output-format",
			"stream-json",
			"--dangerously-skip-permissions",
			// Puts the id Pim gave the turn on the command line, so `signalCommand` finds a first turn's process too.
			"--log-file",
			antigravityLogFile(turn.sessionId),
			...(turn.resume ? ["--conversation", turn.sessionId] : []),
			...(turn.model ? ["--model", turn.model] : []),
			...(effort ? ["--effort", effort] : []),
		];
	},
	parser: (turn) => new AntigravityStreamParser(turn),
	// It reports tokens, not what they cost.
	reportsCost: false,
	// What the plan has left, per model group, asked of the CLI itself (`agy usage --json`): no model turn. Through the same `sh` wrapper as a turn (START above), so a reading taken before any turn on a native Outpost still finds the restored login.
	quota: { command: (home) => ["/bin/sh", "-c", START, "agy", `${home}/.gemini/antigravity-cli`, "agy", "usage", "--json"], parse: parseAntigravityQuota },
	shellTool: "run_command",
	// No self-update. `SSH_CONNECTION` makes it keep its login in the file under its home even where a desktop keyring exists, as in the workspace.
	// A person's runs share the login without a lock, each on a copy of its own that the vault keeps in step (docs/coding-antigravity.md, "Several threads at once"). `agy` rewrites its token file in place and
	// two processes refreshing together can leave it null or cut off (antigravity-cli#2098, #2111), so no two processes ever share a file, and a copy that is no token is never kept (`loginProblem`).
	// A refresh the vendor refuses makes `agy` offer a browser sign-in and, in a headless run, fail after a minute with the message below: the vault's newest login is then tried (`refreshFailure`).
	concurrentLogin: true,
	refreshFailure: /authentication (?:failed|required)|URL to log in/i,
	// Narrow explicit isolated-HOME exception on personal Outpost: `agy` has no config-dir override and reads strictly under `$HOME/.gemini/antigravity-cli/`.
	// Running `agy` with the user's real `HOME` would risk overwriting their personal Antigravity login, so Outpost runs `agy` with a Pim-owned isolated `HOME` (`authDir`) instead of claiming full real-HOME support.
	requiresIsolatedHome: true,
	env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true", SSH_CONNECTION: "1" },
	// Google's sign-in and token endpoints, the Cloud Code backends the models are served from, and the Gemini and Vertex APIs.
	egress: [
		"accounts.google.com",
		"oauth2.googleapis.com",
		"cloudcode-pa.googleapis.com",
		"daily-cloudcode-pa.sandbox.googleapis.com",
		"generativelanguage.googleapis.com",
		"businessaicode.googleapis.com",
		"aiplatform.googleapis.com",
		"antigravity.google",
	],
	// `agy -p` can leave a command it started running on SIGINT (antigravity-cli#1458), so the signal goes to the CLI's children too, found by the turn's log file on the command line.
	signalCommand: (sessionId, signal) => [
		"sh",
		"-c",
		'for p in $(pgrep -f -- "$1" 2>/dev/null); do [ "$p" = "$$" ] && continue; pkill -"$2" -P "$p" 2>/dev/null || true; kill -"$2" "$p" 2>/dev/null || true; done; true',
		"pim-signal",
		antigravityLogFile(sessionId),
		signal,
	],
	// What a run with no login prints: "Authentication required. Please visit the URL to log in" on its error output, and a result whose error is "authentication failed or timed out".
	loginFailure: /authentication (?:required|failed)|please sign in|unknown auth method|not authenticated|re-authenticate/i,
	login: {
		mode: "paste_code",
		// Prints the sign-in URL, then reads the authorization code (or the whole URL of the page the person lands on) from standard input, saves the login and exits 0.
		command: ["agy", "acp", "--login", "--disable-telemetry"],
		authorizationUrl(output: string): string | null {
			const match = /https:\/\/accounts\.google\.com\/\S+/.exec(output.replace(ANSI, ""));
			return match ? match[0].replace(/[.,;:)\]}>"']+$/, "") : null;
		},
	},
};

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const str = (value: unknown) => (typeof value === "string" ? value : null);

/** The tokens of a step or a run as Pim counts them: Google's `input_tokens` include the cached ones, which Pim counts apart, and `output_tokens` the thinking ones. */
function usageOf(value: unknown): HarnessUsage {
	const usage = isObject(value) ? value : {};
	const cacheRead = num(usage.cache_read_tokens);
	return { input: Math.max(0, num(usage.input_tokens) - cacheRead), output: num(usage.output_tokens), cacheRead, cacheWrite: 0 };
}

/**
 * Reads `agy -p --output-format stream-json`, one line at a time: `init`
 * (the conversation), `step_update` for each step of the run and `result`
 * (https://antigravity.google/docs/cli/headless).
 *
 * An `agent_response` step is text, which arrives in `text_delta` pieces
 * while the step is `ACTIVE` and is one assistant message once it is `DONE`,
 * with that step's tokens. A `tool` step is a tool call with its result once
 * it is `DONE`; `run_command`'s `CommandLine` is renamed `command`, the name
 * the runner reads test runs from. Other steps (`user_input`, `checkpoint`,
 * subagents) and other events say nothing the transcript needs and are
 * skipped; a line that isn't JSON is `unparsed`.
 *
 * The `result`'s `usage` counts this run's steps only (it is their sum), so
 * it is added to what the conversation used before (`sessionBefore`), as
 * Mistral Vibe's is.
 */
export class AntigravityStreamParser implements HarnessParser {
	readonly #turn: Pick<HarnessTurn, "sessionId" | "resume" | "model" | "sessionBefore">;
	#sessionId: string | null;
	#model: string | null;
	/** The text each `agent_response` step has written so far, by step. */
	readonly #texts = new Map<number, string>();
	/** The tool steps already shown, so a step reported done twice is shown once. */
	readonly #tools = new Set<number>();

	constructor(turn: Pick<HarnessTurn, "sessionId" | "resume" | "model" | "sessionBefore">) {
		this.#turn = turn;
		this.#sessionId = turn.resume ? turn.sessionId : null;
		this.#model = turn.model;
	}

	parseLine(line: string): HarnessEvent[] {
		const text = line.trim();
		if (!text) return [];
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			return [{ type: "unparsed", line: text.slice(0, 500) }];
		}
		if (!isObject(value) || typeof value.event !== "string") return [{ type: "unparsed", line: text.slice(0, 500) }];
		switch (value.event) {
			case "init":
				return this.#init(value);
			case "step_update":
				return isObject(value.step_update) ? this.#step(value.step_update) : [];
			case "result":
				return isObject(value.result) ? this.#result(value.result) : [];
			default:
				return [];
		}
	}

	#init(value: Json): HarnessEvent[] {
		const init = isObject(value.init) ? value.init : {};
		this.#sessionId = str(value.conversation_id) || this.#sessionId;
		this.#model = str(init.model) || this.#model;
		return this.#sessionId ? [{ type: "session", sessionId: this.#sessionId, model: str(init.model) || null }] : [];
	}

	#step(step: Json): HarnessEvent[] {
		const index = num(step.step_index);
		const done = step.state === "DONE";
		if (step.step_type === "agent_response") {
			const delta = str(step.text_delta);
			const events: HarnessEvent[] = [];
			if (delta) {
				this.#texts.set(index, (this.#texts.get(index) ?? "") + delta);
				events.push({ type: "delta", kind: "text", text: delta });
			}
			const written = (this.#texts.get(index) ?? "").trim();
			if (done) {
				this.#texts.delete(index);
				// A step that only reasoned has no words to show; its tokens are in the result's.
				if (written) events.push({ type: "assistant", message: this.#message([{ type: "text", text: written }], step.usage), messageId: `step-${index}` });
			}
			return events;
		}
		if (step.step_type === "tool" && done && isObject(step.tool_info) && !this.#tools.has(index)) {
			this.#tools.add(index);
			return this.#tool(index, step, step.tool_info);
		}
		return [];
	}

	#tool(index: number, step: Json, info: Json): HarnessEvent[] {
		const name = str(info.name) || str(step.tool_name) || "tool";
		const id = `tool-${index}`;
		const call: ToolCall = { type: "toolCall", id, name, arguments: toolArguments(name, info.parameters) };
		const error = isObject(info.error) ? (str(info.error.message) ?? str(info.error.type) ?? "The tool failed") : str(info.error);
		const output = typeof info.output === "string" ? info.output : info.output === undefined || info.output === null ? "" : JSON.stringify(info.output);
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			content: [{ type: "text", text: error ? [output, error].filter(Boolean).join("\n") : output }],
			isError: Boolean(error),
			timestamp: Date.now(),
		};
		const exitCode = typeof info.exit_code === "number" ? info.exit_code : typeof info.exitCode === "number" ? info.exitCode : undefined;
		return [{ type: "assistant", message: this.#message([call], step.usage), messageId: `step-${index}` }, exitCode === undefined ? { type: "tool_result", message: result } : { type: "tool_result", message: result, exitCode }];
	}

	#message(content: AssistantMessage["content"], usage: unknown): AssistantMessage {
		const used = usageOf(usage);
		const total = isObject(usage) && typeof usage.total_tokens === "number" ? usage.total_tokens : used.input + used.output + used.cacheRead;
		return {
			role: "assistant",
			content,
			api: "antigravity-cli",
			provider: "antigravity",
			model: this.#model ?? "antigravity",
			usage: { ...used, totalTokens: total, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
			timestamp: Date.now(),
		};
	}

	#result(result: Json): HarnessEvent[] {
		const events: HarnessEvent[] = [];
		const sessionId = str(result.conversation_id) || this.#sessionId;
		const status = str(result.status) ?? "ERROR";
		const error = str(result.error);
		if (isObject(result.usage)) {
			const run = usageOf(result.usage);
			const before = this.#turn.sessionBefore.usage;
			events.push({
				type: "usage",
				usage: before ? { input: before.input + run.input, output: before.output + run.output, cacheRead: before.cacheRead + run.cacheRead, cacheWrite: before.cacheWrite + run.cacheWrite } : run,
			});
		}
		const ok = status === "SUCCESS";
		if (!ok && error && antigravity.loginFailure!.test(error)) events.push({ type: "auth_failed", message: error });
		events.push({
			type: "result",
			ok,
			reason: ok ? null : "error",
			sessionId,
			sessionCostUsd: null,
			text: str(result.response) || null,
			errors: ok ? [] : [error ?? `Antigravity stopped: ${status.toLowerCase()}`],
		});
		return events;
	}
}

/** A bucket id from its group and window, stable across readings so a turn's delta matches its windows up. */
const quotaBucketId = (group: string, window: string) =>
	`${group.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "group"}:${window.toLowerCase()}`;

/**
 * Reads `agy usage --json`: the plan's model groups ("Gemini Models", "Claude
 * and GPT models", …), each with its five-hour and weekly windows and how
 * much of each is left (`remaining_fraction`, with when it resets). The
 * groups are separate allowances, so each bucket keeps its group and a
 * snapshot never merges them. Null when the reading names no group.
 */
export function parseAntigravityQuota(output: string, capturedAt: string): HarnessQuotaSnapshot | null {
	const root = quotaJson(output);
	if (!isQuotaObject(root)) return null;
	const command = isQuotaObject(root.command) ? root.command : root;
	const data = isQuotaObject(command.data) ? command.data : command;
	const groups = (Array.isArray(data.groups) ? data.groups : []).filter(isQuotaObject);
	const buckets: HarnessQuotaSnapshot["buckets"][number][] = [];
	for (const group of groups) {
		const groupLabel = quotaStr(group.label) ?? quotaStr(group.name) ?? quotaStr(group.title) ?? "Models";
		for (const each of Array.isArray(group.buckets) ? group.buckets : []) {
			if (!isQuotaObject(each)) continue;
			const window = quotaStr(each.window) ?? quotaStr(each.period) ?? quotaStr(each.duration) ?? "5h";
			const remainingFraction = quotaNum(each.remaining_fraction ?? each.remainingFraction);
			const usedFraction = quotaNum(each.used_fraction ?? each.usedFraction);
			const remainingPercent = remainingFraction !== null ? Math.min(100, Math.max(0, remainingFraction * 100)) : null;
			const usedPercent = usedFraction !== null ? Math.max(0, usedFraction * 100) : remainingPercent !== null ? Math.max(0, 100 - remainingPercent) : null;
			if (usedPercent === null || remainingPercent === null) continue;
			buckets.push({
				id: quotaBucketId(groupLabel, window),
				group: groupLabel,
				label: quotaStr(each.label) ?? `${groupLabel} ${window}`,
				window,
				usedPercent,
				remainingPercent,
				resetsAt: quotaTime(each.reset_time ?? each.resetTime ?? each.resetsAt ?? each.reset_at),
			});
		}
	}
	if (!buckets.length) return null;
	return { harness: "antigravity", plan: quotaStr(data.plan) ?? quotaStr(data.planName) ?? quotaStr(data.plan_name) ?? quotaStr(root.plan), capturedAt, buckets };
}

/** A tool call's arguments as pi's transcript has them: the parameters, with `run_command`'s `CommandLine` named `command`, which is where the runner reads a test command from. */
function toolArguments(name: string, parameters: unknown): JsonObject {
	const given = isObject(parameters) ? (parameters as JsonObject) : {};
	if (name !== "run_command") return given;
	const { CommandLine, ...rest } = given;
	const command = typeof CommandLine === "string" ? CommandLine : typeof given.command === "string" ? given.command : null;
	return command === null ? given : { ...rest, command };
}
