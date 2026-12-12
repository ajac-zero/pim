import type { AssistantMessage, JsonObject, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { MUSE_DEFAULT_MODEL } from "@pim/shared/harnesses";
import { isQuotaObject, quotaJson, quotaStr, quotaTime, usedPercentOf } from "./quota";
import type { CliHarness, HarnessEvent, HarnessParser, HarnessQuotaSnapshot, HarnessTurn, HarnessUsage } from "./types";

/**
 * Muse Code (`muse`): Meta's coding agent CLI, unmodified, run headless with
 * `muse exec --json` and read as the JSONL of its session log
 * (https://dev.meta.ai/docs/muse-code/extending). It signs in as the person,
 * with the Meta account a Muse Code subscription belongs to (`muse login`,
 * a device-code sign-in) or with their own Model API key (`META_API_KEY`).
 * Meta's terms allow the subscription only through this CLI, so Pim runs the
 * CLI and never reads or uses the login itself, and a login is one person's.
 *
 * Why `exec` and not `muse serve` and the SDK: the protocol `serve` speaks
 * needs a live, two-way stdio session, and a workspace command gets its
 * standard input only when it starts (`Workspace.exec`). `exec --json` gives
 * what a turn needs: its end (`run.terminal.*`), its text, each tool's
 * result, its tokens and an exit status.
 *
 * Contributor mode: a subscription's default lets Meta train on what the
 * session holds, and a headless run's default depends on whether a settings
 * file exists. So every run says so itself, `--contributor-mode off` and
 * `MUSE_CONTRIBUTOR_MODE=0` (which its subagents inherit), asks for a model
 * by name, and a Contributor model is refused when the thread is made.
 *
 * Permissions: the workspace is an OpenShell sandbox of the thread's own, with
 * an egress allowlist and no credential but the CLI's login or key, and the
 * work is reviewed as a diff before anything is pushed. Muse Code's own
 * sandbox is bubblewrap in a new user namespace, which a container with no
 * capabilities can't make (every shell command would abort as an environment
 * failure), so `--disable-sandbox`, and `--disable-approval` because nobody is
 * there to answer. `--yolo` isn't used: it also trusts the workspace, and an
 * untrusted workspace's hooks, MCP servers, skills and rules are not loaded
 * (so the instructions tell the agent to read the repository's own guidance
 * itself).
 *
 * Checked against `muse` 1.4.28 (1.4.28-R10562.1).
 */

/** The reasoning efforts the CLI takes that the Model API also takes: it refuses `none` for these models, and `ultra` is the CLI's own. */
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** The effort to ask for, or null for the model's own. */
const effortOf = (turn: Pick<HarnessTurn, "effort">): string | null => {
	const asked = turn.effort?.trim().toLowerCase();
	return asked && EFFORTS.includes(asked) ? asked : null;
};

/** What Pim adds to its instructions for this CLI: an untrusted workspace's AGENTS.md is skipped, so the agent reads it. */
const GUIDANCE = "Muse Code does not load this repository's own rules, skills, hooks or MCP servers. Read its AGENTS.md or similar guidance file yourself before you start.";

export const muse: CliHarness = {
	id: "muse",
	name: "Muse Code",
	buildCommand(turn: HarnessTurn): string[] {
		const effort = effortOf(turn);
		return [
			"muse",
			"exec",
			"--json",
			"--contributor-mode",
			"off",
			"--model",
			turn.model ?? MUSE_DEFAULT_MODEL,
			...(effort ? ["--reasoning-effort", effort] : []),
			"--disable-approval",
			"--disable-sandbox",
			"--disable-request-user-input",
			"--no-foreign-personal-context",
			"-c",
			"telemetry.enabled=false",
			// Pim's instructions are added to the CLI's own system prompt on every turn, as the other CLIs' are. The value is JSON, and a `${…}` in it is not read as a secret's reference.
			"-c",
			`run.system_prompt_append=${JSON.stringify(`${turn.instructions}\n\n${GUIDANCE}`)}`,
			// The first turn names the session; later turns find it by the same id, which is also on the command line, where `signalCommand` finds the process.
			"--session-id",
			turn.sessionId,
			// The prompt last, after `--`, so a prompt that starts with a dash is never read as a flag.
			"--",
			turn.prompt,
		];
	},
	parser: (turn) => new MuseExecParser(turn),
	// It reports tokens, not what they cost.
	reportsCost: false,
	// What the subscription has left, asked of the CLI itself (`muse usage --json`): no model turn.
	quota: { command: ["muse", "usage", "--json"], parse: parseMuseQuota },
	shellTool: "bash",
	// Contributor mode off for the subagents too. The login and the sessions are under the home, wherever the backend puts it. Since 1.4.0 the CLI keeps saved credentials in the OS keychain by default, which on macOS prompts in the GUI (or fails headless) for a workspace whose HOME is its own directory; `file` (the env Meta's SDK documents) keeps the plain auth.json store Pim's vault already syncs, on every platform.
	env: { MUSE_CONTRIBUTOR_MODE: "0", TBH_CREDENTIAL_BACKEND: "file", XDG_CONFIG_HOME: "/workspace/.config", XDG_DATA_HOME: "/workspace/.local/share", XDG_STATE_HOME: "/workspace/.local/state" },
	homeEnv: (home) => ({ XDG_CONFIG_HOME: `${home}/.config`, XDG_DATA_HOME: `${home}/.local/share`, XDG_STATE_HOME: `${home}/.local/state` }),
	// The Model API, which also serves a subscription's models, and the sign-in and token endpoints of a Meta account.
	egress: ["api.meta.ai", "auth.meta.com"],
	// SIGINT is a cancel: it ends the run in under a second, with muse killing the commands it started. SIGKILL ends the CLI alone and leaves those running, so it goes to the CLI's whole tree, children first.
	signalCommand: (sessionId, signal) => [
		"sh",
		"-c",
		'tree() { for c in $(pgrep -P "$1" 2>/dev/null); do tree "$c" "$2"; done; kill -"$2" "$1" 2>/dev/null || true; }; for p in $(pgrep -f -- "$1" 2>/dev/null); do [ "$p" = "$$" ] && continue; if [ "$2" = KILL ]; then tree "$p" KILL; else kill -"$2" "$p" 2>/dev/null || true; fi; done; true',
		"pim-signal",
		sessionId,
		signal,
	],
	// What a run with no usable login prints on its error output, and no result: "missing meta credentials: run `muse login` or set META_API_KEY …" and "your saved login is no longer valid. Log in again …".
	loginFailure: /missing meta credentials|saved login is no longer valid|run `muse login`|log in again|credentials (?:are invalid|were not found)/i,
	// A person's runs share the login without a lock, each on a copy of its own that the vault keeps in step (docs/coding-muse.md, "Several threads at once"). `muse` never refreshes its OAuth token: it
	// signs in once, keeps a minted API key beside it in `auth.json`, and when that key is refused mints another from the token, writing the file whole by rename. Copies of one sign-in differ only in the key,
	// so there is nothing to race over. It does not re-read the file while it runs, and a sign-in the account no longer accepts ends the run with the message below, which is recovered from the vault's newest login (`refreshFailure`).
	concurrentLogin: true,
	refreshFailure: /saved login is no longer valid/i,
	login: {
		mode: "device_code",
		// Prints the sign-in page, with the code already in its address, and the code to confirm there; waits for the approval and exits 0 with its login saved.
		command: ["muse", "login"],
		authorizationUrl(output: string): string | null {
			for (const [url] of plain(output).matchAll(/https:\/\/[^\s"'<>]+/g)) {
				try {
					if (LOGIN_HOSTS.includes(new URL(url).hostname)) return url;
				} catch {}
			}
			return null;
		},
		userCode(output: string): string | null {
			// "confirm this code matches:", then the code on a line of its own.
			return /confirm this code matches:\s*\n\s*([A-Z0-9]+(?:-[A-Z0-9]+)+)/i.exec(plain(output))?.[1] ?? null;
		},
	},
	apiKeyEnv: "META_API_KEY",
};

/** The host the device-code page is on (https://auth.meta.com/oauth/device/). */
const LOGIN_HOSTS = ["auth.meta.com"];

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const plain = (output: string) => output.replace(ANSI, "");

/** A failed run's reason that says the login or key was refused: "your API key from META_API_KEY was rejected — update or unset it", and the CLI's own prompts to log in. */
const LOGIN_REASON = /was rejected|run `muse login`|log in again|no longer valid|API error 401/i;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const str = (value: unknown) => (typeof value === "string" ? value : null);

/**
 * Reads `muse exec --json`, one line at a time: each is an envelope of the
 * session's log, `{ stream, sequence, payload_type, payload }`.
 *
 * - `run.model.configured`: the model, and with it the session.
 * - `run.output.delta`: text as it is written. It is kept until a tool call
 *   or the next model response begins, or the run ends, and then is one
 *   assistant message: the log has no event for a finished message.
 * - `tool.result`: a tool call with its result, when the tool is done. The
 *   log carries no tool arguments, so a call has the ones its result says:
 *   a shell command's `command`, an edit's `path`. A tool that failed (its
 *   `outcome` isn't `success`) is an error result.
 * - `run.usage`: the run's tokens by model, which are added to what the
 *   session used before (`sessionBefore`), as Mistral Vibe's and
 *   Antigravity's are.
 * - `task.lifecycle.status` while a model request is being retried: a retry.
 * - `run.terminal.completed`, `.failed` and `.cancelled`: the end.
 *
 * Everything else the log holds (tasks, approvals, reminders) says nothing
 * the transcript needs and is skipped; a line that isn't JSON is `unparsed`.
 * What `exec --json` prints is the session log, whose payloads Meta doesn't
 * promise to keep (`muse serve` is the versioned protocol), so an event this
 * doesn't know is skipped and a run with no terminal event fails as one.
 */
/** An envelope's `recorded_at`, in epoch milliseconds: the log's own time for the event, in microseconds. Null when absent or unreadable. */
const recordedAtMs = (value: Json): number | null => {
	const raw = value.recorded_at;
	const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
	return Number.isFinite(n) && n > 0 ? Math.round(n / 1000) : null;
};

export class MuseExecParser implements HarnessParser {
	readonly #turn: Pick<HarnessTurn, "sessionId" | "model" | "sessionBefore">;
	#model: string | null;
	#runId: string | null = null;
	#started = false;
	/** The model response the next messages are part of, so the blocks of one response share an id. */
	#response = 0;
	#text = "";
	/** The last envelope's recorded time, so messages carry the log's timestamps where it has them. */
	#nowMs: number | null = null;
	/** When each tool call started, by call id: the started task event names it (`background_target.tool_call_id`) with its own recorded time. */
	#toolStarted = new Map<string, number>();

	constructor(turn: Pick<HarnessTurn, "sessionId" | "model" | "sessionBefore">) {
		this.#turn = turn;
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
		if (!isObject(value) || typeof value.payload_type !== "string" || !isObject(value.payload)) return [{ type: "unparsed", line: text.slice(0, 500) }];
		const payload = value.payload;
		// This envelope's own time only: a line without one must not inherit the previous line's, which would
		// fabricate an end time (and duration) for its tool result.
		const at = recordedAtMs(value);
		this.#nowMs = at;
		switch (value.payload_type) {
			case "run.model.configured":
				return this.#configured(payload);
			case "run.lifecycle.started":
				this.#runId ??= isObject(payload.run_stream) ? str(payload.run_stream.id) : null;
				return [];
			case "run.output.delta": {
				const delta = str(payload.text);
				if (!delta) return [];
				this.#text += delta;
				return [{ type: "delta", kind: "text", text: delta }];
			}
			case "task.lifecycle.started": {
				// A tool task's start names its call and carries the log's time for it: the command's real start.
				// Emitted live so telemetry opens the command record now, not when its result lands.
				const event = isObject(payload.event) ? payload.event : {};
				const target = isObject(event.background_target) ? event.background_target : null;
				const callId = target ? str(target.tool_call_id) : null;
				if (!callId) return [];
				if (at !== null) this.#toolStarted.set(callId, at);
				return [{ type: "tool_started", callId, at }];
			}
			case "task.lifecycle.side_effect_intent":
				return this.#intent(payload);
			case "task.lifecycle.status":
				return retryOf(payload);
			case "tool.result":
				return this.#tool(payload);
			case "run.usage":
				return this.#usage(payload);
			case "run.terminal.completed":
			case "run.terminal.failed":
			case "run.terminal.cancelled":
				return this.#terminal(payload);
			default:
				return [];
		}
	}

	#configured(payload: Json): HarnessEvent[] {
		this.#model = str(payload.model_id) ?? this.#model;
		// The session is the one Pim named on the command line.
		if (this.#started) return [];
		this.#started = true;
		return [{ type: "session", sessionId: this.#turn.sessionId, model: this.#model }];
	}

	/** A model response or a tool call is about to begin: the words before it are done. */
	#intent(payload: Json): HarnessEvent[] {
		const event = isObject(payload.event) ? payload.event : {};
		const operation = str(event.operation) ?? "";
		if (operation.startsWith("tool:")) return this.#flush();
		if (!operation.startsWith("model.")) return [];
		const done = this.#flush();
		this.#response++;
		return done;
	}

	/** The words written so far, as one assistant message. */
	#flush(): HarnessEvent[] {
		const written = this.#text.trim();
		this.#text = "";
		return written ? [{ type: "assistant", message: this.#message([{ type: "text", text: written }]), messageId: this.#id() }] : [];
	}

	#id = () => `response-${this.#response}`;

	#message(content: AssistantMessage["content"]): AssistantMessage {
		// The log has no tokens for a response of its own: the run's are in `run.usage`.
		return {
			role: "assistant",
			content,
			api: "muse-code-cli",
			provider: "meta",
			model: this.#model ?? "muse",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
			timestamp: this.#nowMs ?? Date.now(),
		};
	}

	#tool(payload: Json): HarnessEvent[] {
		const facts = isObject(payload.correlation_facts) ? payload.correlation_facts : {};
		const name = str(facts.tool_name) ?? "tool";
		const callId = str(payload.call_id) ?? `call-${this.#response}-${name}`;
		const raw = str(payload.text) ?? "";
		const shell = name === "bash" ? shellResult(raw) : null;
		const edited = isObject(payload.edit_facts) ? str(payload.edit_facts.path) : null;
		const args: JsonObject = shell ? { command: shell.command } : edited ? { path: edited } : {};
		const call: ToolCall = { type: "toolCall", id: callId, name, arguments: args };
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: callId,
			toolName: name,
			content: [{ type: "text", text: shell ? shell.output : raw }],
			isError: facts.outcome !== "success",
			timestamp: this.#nowMs ?? Date.now(),
		};
		// The command's own times, from the log: its task's start and this result's recorded time. Unknown when
		// the log carries neither, and the cwd stays unknown when its result does not say one.
		const startedAt = this.#toolStarted.get(callId) ?? null;
		this.#toolStarted.delete(callId);
		const endedAt = this.#nowMs;
		const timing = { command: shell?.command ?? null, cwd: shell?.cwd ?? null, startedAt, endedAt, durationMs: startedAt !== null && endedAt !== null ? endedAt - startedAt : null };
		return [...this.#flush(), { type: "assistant", message: this.#message([call]), messageId: this.#id() }, { type: "tool_result", message: result, ...(shell?.exitCode === undefined ? {} : { exitCode: shell.exitCode }), ...timing }];
	}

	#usage(payload: Json): HarnessEvent[] {
		const run: { input: number; output: number; cacheRead: number } = { input: 0, output: 0, cacheRead: 0 };
		for (const each of Array.isArray(payload.models) ? payload.models : []) {
			if (!isObject(each)) continue;
			run.input += num(each.input_tokens);
			run.output += num(each.output_tokens);
			run.cacheRead += num(each.cached_tokens);
		}
		// The Model API counts the cached tokens in the input; Pim counts them apart.
		const used: HarnessUsage = { input: Math.max(0, run.input - run.cacheRead), output: run.output, cacheRead: run.cacheRead, cacheWrite: 0 };
		const before = this.#turn.sessionBefore.usage;
		return [{ type: "usage", usage: before ? { input: before.input + used.input, output: before.output + used.output, cacheRead: before.cacheRead + used.cacheRead, cacheWrite: before.cacheWrite + used.cacheWrite } : used }];
	}

	#terminal(payload: Json): HarnessEvent[] {
		// A child run's end (a subagent's) is not the turn's.
		const runId = isObject(payload.run_stream) ? str(payload.run_stream.id) : null;
		if (this.#runId && runId && runId !== this.#runId) return [];
		const events = this.#flush();
		const terminal = str(payload.terminal) ?? "failed";
		const ok = terminal === "completed";
		const reason = str(payload.reason);
		if (!ok && reason && LOGIN_REASON.test(reason)) events.push({ type: "auth_failed", message: reason });
		events.push({
			type: "result",
			ok,
			reason: ok ? null : "error",
			sessionId: this.#turn.sessionId,
			sessionCostUsd: null,
			text: str(payload.text) || null,
			errors: ok ? [] : [reason ?? `Muse Code stopped: ${terminal}`],
		});
		return events;
	}
}

/** A retry of a model request: the log says it as a status with the attempt that failed and why. */
function retryOf(payload: Json): HarnessEvent[] {
	const event = isObject(payload.event) ? payload.event : {};
	const details = isObject(event.details) ? event.details : {};
	if (details.phase !== "retry_scheduled" || !Array.isArray(details.facets)) return [];
	const attempt = details.facets.find((facet): facet is Json => isObject(facet) && facet.kind === "external_attempt");
	if (!attempt) return [];
	return [{ type: "retry", attempt: num(attempt.next_attempt), maxRetries: num(attempt.max_attempts), delayMs: num(attempt.retry_delay_ms), error: str(attempt.error_kind) ?? "retry", status: typeof attempt.http_status === "number" ? attempt.http_status : null }];
}

/** A percent used, under whichever name the usage reading gives it. */
const usedPercent = (window: Json): number | null => usedPercentOf(window.usedPercent ?? window.used_percent ?? window.percentUsed ?? window.percent_used ?? window.usagePercent ?? window.usage_percent);

/**
 * Reads `muse usage --json`: the subscription's allowance, its tier and its
 * five-hour and weekly windows, each with how much is used and when it
 * resets (`resetsAtMs`, epoch milliseconds). Null when the reading names no
 * window Pim can show.
 */
export function parseMuseQuota(output: string, capturedAt: string): HarnessQuotaSnapshot | null {
	const root = quotaJson(output);
	if (!isQuotaObject(root)) return null;
	const allowance = isQuotaObject(root.allowance) ? root.allowance : root;
	const buckets: HarnessQuotaSnapshot["buckets"][number][] = [];
	for (const [id, window, label] of [
		["5h", isQuotaObject(allowance.window) ? allowance.window : null, "5h"],
		["weekly", isQuotaObject(allowance.weekly) ? allowance.weekly : null, "Weekly"],
	] as const) {
		if (!window) continue;
		const used = usedPercent(window);
		if (used === null) continue;
		buckets.push({
			id,
			label,
			window: id,
			usedPercent: used,
			remainingPercent: Math.max(0, 100 - used),
			resetsAt: quotaTime(window.resetsAtMs ?? window.resets_at_ms ?? window.resetsAt ?? window.reset_at),
		});
	}
	if (!buckets.length) return null;
	return { harness: "muse", plan: quotaStr(allowance.tier), capturedAt, buckets };
}

/** What the shell tool's result says: the command, what it printed and its exit code, as the tool prints them as JSON. Null when the text isn't that. */
function shellResult(text: string): { command: string; output: string; exitCode?: number; cwd?: string } | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (!isObject(value) || typeof value.command !== "string") return null;
	const output = typeof value.output === "string" ? value.output : "";
	return { command: value.command, output, ...(typeof value.exit_code === "number" ? { exitCode: value.exit_code } : {}), ...(typeof value.cwd === "string" ? { cwd: value.cwd } : {}) };
}
