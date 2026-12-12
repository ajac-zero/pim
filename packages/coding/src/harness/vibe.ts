import type { AssistantMessage, JsonObject, TextContent, ThinkingContent, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { type HarnessQuotaBucket, type HarnessQuotaSnapshot, quotaPercents } from "@pim/shared/quota";
import { HARNESS_HOME } from "../vault/inject";
import type { CliHarness, HarnessEvent, HarnessFiles, HarnessParser, HarnessTurn, HarnessUsage } from "./types";

/**
 * Mistral Vibe (`mistral-vibe`): Mistral's `vibe` CLI, unmodified, run
 * headless with `--output streaming`, which prints each entry of the
 * session's history as it is completed, one JSON object a line. It signs in
 * as the person, in either of two ways: with their Mistral account, which a
 * Vibe subscription belongs to (OIDC, through the RFC 8628 device flow the
 * CLI has had since 3.2: `login` below), or with their own Mistral API key,
 * which the runner puts in `MISTRAL_API_KEY` (./auth.ts); a login wins when
 * they have both, since the key draws on the smaller API allowance and the
 * account on the Vibe subscription's. What a run cost, and its tokens, Vibe
 * writes only to `export.json` in its `--output-dir`, which the parser reads
 * once the CLI has exited (`finish`).
 *
 * The repository is untrusted. Vibe loads a project's `.vibe/` config (its
 * MCP servers, hooks, agents, skills and prompts), its `.agents/` skills and
 * its AGENTS.md only for a trusted folder, and a headless run trusts none it
 * isn't told to (`--trust`), so the checkout is never trusted. What the
 * agent could leave outside the checkout for a later turn is kept out too:
 * every run gets a new `VIBE_HOME`, holding only Pim's instructions, and
 * MCP servers, Mistral's connectors, subagents and skills of the person's
 * own are off, by environment variables that override any config file.
 * Sessions are kept apart from that home (`session_logging.save_dir`), so
 * a later turn resumes them.
 *
 * Permissions: the workspace is a gVisor sandbox of the thread's own, with
 * an egress allowlist and no credential but the API key, and the work is
 * reviewed as a diff before anything is pushed. So every tool call is
 * approved (`--auto-approve`), as Claude Code's and Codex's are; without
 * it, a headless run denies every call that would ask, since nobody can.
 *
 * The account's tokens are files under `VIBE_HOME` (`VIBE_TOKEN_STORE=file`:
 * never the OS keychain), which the vault keeps (HARNESS_FILES). The
 * restored login sits in `$VIBE_HOME` (`/workspace/.vibe`) and START makes
 * a run's home from it: everything but those two files is removed first, so
 * what an agent left there for a later turn is never read, and Vibe's
 * refreshes of its tokens land where the vault's write-back finds them.
 *
 * Checked against Vibe 3.2.3 (../../../docs/coding-vibe.md); the exports and
 * streamed entries of the fixtures are of 3.1.0.
 */

/** Where the repository is checked out, which Vibe works in. */

/** Where Vibe keeps its sessions across turns: its home is new each run. */
export const VIBE_SESSIONS = `${HARNESS_HOME}/.vibe-sessions`;

/**
 * A turn's own directory: Vibe's home for the run (`home/`), the prompt, and
 * the output directory (`out/`). Named by the turn's session, so the
 * turn's process is found by it (`signalCommand`).
 */
export const vibeRunDir = (sessionId: string, home = HARNESS_HOME) => `${home}/.pim-vibe/${sessionId.replace(/[^\w-]/g, "_")}`;

/**
 * Makes the run's directory anew and starts Vibe in it: `$1` is the
 * directory, `$2` Pim's instructions, which go in the run's home's AGENTS.md
 * (Vibe's "user-level instructions", added to its own system prompt), and
 * `$3` the prompt, read from a file so no prompt is ever read as a flag.
 * The run's home is a new directory `home/` or, when the person signed in
 * with their account (the restored `$VIBE_HOME` holds `auth_mechanism.json`),
 * that directory emptied of everything but the sign-in's two files.
 * `exec`, so the process signalled is Vibe's own.
 */
const START =
	'd=$1 && rm -rf "$d" && mkdir -p "$d" && h="$d/home" && if [ -n "$VIBE_HOME" ] && [ -s "$VIBE_HOME/auth_mechanism.json" ]; then h=$VIBE_HOME; for f in "$h"/* "$h"/.[!.]*; do case "${f##*/}" in auth_mechanism.json|oidc_tokens.json) ;; *) rm -rf "$f";; esac; done; else mkdir -p "$h"; fi && printf \'%s\\n\' "$2" > "$h/AGENTS.md" && printf \'%s\' "$3" > "$d/prompt.md" && shift 3 && VIBE_HOME="$h" exec "$@"';

/** What Vibe is told besides Pim's instructions: the checkout isn't trusted, so it hasn't read the repository's AGENTS.md itself. */
const UNTRUSTED =
	"The repository's own AGENTS.md files and .vibe/ configuration aren't loaded for you, since the checkout isn't trusted. Read the AGENTS.md files that apply to your work before you change anything.";

/** The CLI's flags that are the same every turn: streaming JSON, and every tool call approved. */
export const VIBE_FLAGS: readonly string[] = ["--output", "streaming", "--auto-approve"];

/** The host Vibe's device-code page is on (https://auth.mistral.ai/oauth2/device/verify). */
const LOGIN_HOSTS = ["auth.mistral.ai"];

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const plain = (output: string) => output.replace(ANSI, "");

/** Finds the Python `vibe` is a script of (its first line), and runs `$1` in it with the device flow chosen and the tokens kept in files. */
const LOGIN_SH = 'py=$(sed -n "1s/^#!//p" "$(command -v vibe)") && [ -x "$py" ] && mkdir -p "$VIBE_HOME" && VIBE_CLI_OIDC_FLOW=device VIBE_TOKEN_STORE=file exec "$py" -c "$1"';

const LOGIN_PY = [
	"import asyncio, sys",
	"from vibe.setup.auth._oidc_service import OidcService",
	"async def main():",
	"    service = OidcService.from_env()",
	'    attempt = await service.start(flow="device")',
	"    shown = False",
	'    while attempt.status in ("waiting", "exchanging"):',
	"        if not shown and attempt.user_code:",
	'            print("Open: " + (attempt.verification_uri_complete or attempt.verification_uri), flush=True)',
	'            print("Code: " + attempt.user_code, flush=True)',
	"            shown = True",
	"        await asyncio.sleep(0.5)",
	'    if attempt.status != "completed":',
	'        print("Sign-in failed: " + str(attempt.error_reason or attempt.detail or attempt.status), file=sys.stderr, flush=True)',
	"        sys.exit(1)",
	"asyncio.run(main())",
].join("\n");

/**
 * What the account's budget and plan are, as the public billing API says. With an API key (`MISTRAL_API_KEY`), `node` asks the two endpoints; with the account's
 * sign-in, Vibe's own client does, from its Python, which resolves and refreshes the tokens and sends the headers the platform wants. One JSON object either way:
 * `{"budget": …, "subscription": …}`, a part null when its endpoint refused or didn't answer.
 */
const BUDGET_SH = 'if [ -n "$MISTRAL_API_KEY" ]; then exec node -e "$1"; fi; py=$(sed -n "1s/^#!//p" "$(command -v vibe)") && [ -x "$py" ] && exec "$py" -c "$2"';

const BUDGET_JS = [
	'const base = "https://api.mistral.ai/v1/billing/";',
	"const get = async (path) => { try { const r = await fetch(base + path, { headers: { authorization: `Bearer ${process.env.MISTRAL_API_KEY}` }, signal: AbortSignal.timeout(4000) }); return r.ok ? await r.json() : null; } catch { return null; } };",
	'Promise.all([get("budget"), get("subscription")]).then(([budget, subscription]) => console.log(JSON.stringify({ budget, subscription })));',
].join("\n");

const BUDGET_PY = [
	"import asyncio, json",
	"async def main():",
	"    from vibe.core.platform_auth import MistralPlatformHTTPClient",
	"    from vibe.core.platform_auth._mistral import default_platform_credentials",
	'    creds = default_platform_credentials("MISTRAL_API_KEY")',
	'    async with MistralPlatformHTTPClient(base_url="https://api.mistral.ai/v1", credentials=creds, timeout=4.0) as client:',
	"        async def get(path):",
	"            try:",
	"                r = await client.get(path)",
	"                return r.json() if r.is_success else None",
	"            except Exception:",
	"                return None",
	'        budget, sub = await asyncio.gather(get("billing/budget"), get("billing/subscription"))',
	'    print(json.dumps({"budget": budget, "subscription": sub}))',
	"asyncio.run(main())",
].join("\n");

export const mistralVibe: CliHarness = {
	id: "mistral-vibe",
	name: "Mistral Vibe",
	buildCommand(turn: HarnessTurn): string[] {
		const home = turn.home ?? HARNESS_HOME;
		const dir = vibeRunDir(turn.sessionId, home);
		return [
			"/bin/sh",
			"-c",
			START,
			"vibe",
			dir,
			`${turn.instructions}\n\n${UNTRUSTED}`,
			turn.prompt,
			"vibe",
			...VIBE_FLAGS,
			"--workdir",
			`${home}/repo`,
			"--output-dir",
			`${dir}/out`,
			// Vibe refuses `--model` on a resumed session, which keeps the model it started with.
			...(turn.resume ? ["--resume", turn.sessionId] : turn.model ? ["--model", turn.model] : []),
			...(turn.maxBudgetUsd === null ? [] : ["--max-price", (Math.floor(Math.max(0, turn.maxBudgetUsd) * 100) / 100).toFixed(2)]),
			"--prompt-file",
			`${dir}/prompt.md`,
		];
	},
	parser: (turn) => new VibeStreamParser(turn),
	reportsCost: true,
	shellTool: "file_system.bash",
	// Only what a run needs: the model's API. These override any config file, the person's or one the agent wrote.
	env: {
		// The account's OIDC tokens as 0600 JSON files under VIBE_HOME, which the vault keeps, and never the OS keychain: a workspace has none, and a person's own machine would ask about it.
		VIBE_TOKEN_STORE: "file",
		VIBE_SESSION_LOGGING__SAVE_DIR: VIBE_SESSIONS,
		VIBE_ENABLE_MCP: "false",
		VIBE_ENABLE_CONNECTORS: "false",
		VIBE_ENABLE_SUBAGENTS: "false",
		VIBE_DISABLED_SKILLS: '["*"]',
		VIBE_ENABLE_TELEMETRY: "false",
		VIBE_EXPERIMENTS__ENABLE: "false",
		VIBE_ENABLE_UPDATE_CHECKS: "false",
		VIBE_ENABLE_AUTO_UPDATE: "false",
		VIBE_SHOW_GREETING: "false",
		VIBE_ENABLE_NOTIFICATIONS: "false",
	},
	homeEnv: (home) => ({ VIBE_SESSION_LOGGING__SAVE_DIR: `${home}/.vibe-sessions` }),
	// The model's API, and the account's sign-in (the device flow and the refresh of its tokens). Vibe also asks chat.mistral.ai for an organization's managed config, which the allowlist refuses; it goes on without.
	egress: ["api.mistral.ai", "auth.mistral.ai"],
	// Each run's output directory is on Vibe's command line, named by the session the turn started with.
	signalCommand: (sessionId, signal, home) => ["pkill", `-${signal}`, "-f", `${vibeRunDir(sessionId, home)}/out`],
	apiKeyEnv: "MISTRAL_API_KEY",
	login: {
		mode: "device_code",
		// Vibe's own sign-in needs a terminal, so this runs its device flow (the CLI's `OidcService`) from the Python the `vibe` command is a script of: it prints the page and the code, waits for the person to approve, and exits 0 once the tokens are saved.
		command: ["sh", "-c", LOGIN_SH, "pim-vibe-login", LOGIN_PY],
		authorizationUrl(output: string): string | null {
			for (const [url] of plain(output).matchAll(/https:\/\/[^\s"'<>]+/g)) {
				try {
					if (LOGIN_HOSTS.includes(new URL(url).hostname)) return url;
				} catch {}
			}
			return null;
		},
		userCode(output: string): string | null {
			return /^Code:\s*([A-Za-z0-9-]{4,32})\s*$/m.exec(plain(output))?.[1] ?? null;
		},
	},
	quota: {
		timeoutMs: 8000,
		command: () => ["sh", "-c", BUDGET_SH, "pim-vibe-quota", BUDGET_JS, BUDGET_PY],
		parse: (output, now) => parseVibeBudget(output, now),
	},
};

/** Mistral's two budgets: `vibe_budget` is the Vibe subscription's monthly allowance, `api_budget` the API's. */
const BUDGETS = [
	{ key: "vibe_budget", label: "Vibe" },
	{ key: "api_budget", label: "API" },
] as const;

/**
 * Reads what `BUDGET_SH` printed: each budget as a monthly bucket (the share used, the amount that is of `initial_budget`, its currency and when it resets) and the plan's name.
 * Null when it holds no budget, as for an account that may not read them.
 */
export function parseVibeBudget(output: string, now: Date = new Date()): HarnessQuotaSnapshot | null {
	const value = json(output.trim().split("\n").findLast((line) => line.trim().startsWith("{")) ?? "");
	if (!isObject(value)) return null;
	const budget = isObject(value.budget) ? value.budget : null;
	const buckets: HarnessQuotaBucket[] = [];
	for (const { key, label } of BUDGETS) {
		const detail = budget && isObject(budget[key]) ? budget[key] : null;
		if (!detail || typeof detail.usage_percentage !== "number" || !Number.isFinite(detail.usage_percentage)) continue;
		const initial = typeof detail.initial_budget === "number" && Number.isFinite(detail.initial_budget) ? detail.initial_budget : null;
		buckets.push({
			id: key,
			group: null,
			label,
			window: "monthly",
			...quotaPercents(detail.usage_percentage),
			resetsAt: str(detail.reset_at),
			used: initial === null ? null : Math.round(initial * detail.usage_percentage) / 100,
			limit: initial,
			currency: str(detail.currency),
		});
	}
	if (buckets.length === 0) return null;
	const plan = isObject(value.subscription) ? str(value.subscription.plan_name) : null;
	return { harness: "mistral-vibe", plan, capturedAt: now.toISOString(), buckets };
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const str = (value: unknown) => (typeof value === "string" ? value : null);

/** The effect states a tool call ends in; its call and result are written once it is in one. */
const SETTLED = ["completed", "failed", "cancelled", "skipped"];

/** Approval answers that refused a tool call. */
const REFUSED = ["deny", "cancel_turn"];

/** What a run that couldn't reach the model for its key says, with `config_error`: a key Mistral refused, or none. */
const KEY_FAILURE = /invalid api key|missing mistral_api_key/i;

/**
 * Reads Vibe's `--output streaming`, one history entry a line: `message`
 * (the person's and the assistant's), `reasoning`, `effect` (a tool call,
 * printed once it settled, with its result), `callback` (an approval Vibe
 * asked for, which a headless run answers itself) and `notice`. Each entry
 * carries the session's id. Vibe prints entries whole, not as they are
 * written, so there are no deltas. Entries of any other type are skipped;
 * a line that isn't JSON is `unparsed`.
 *
 * The run's end, its cost and its tokens come from `export.json`
 * (`finish`): they count that run only, so they are added to what the
 * session cost and used before (`sessionBefore`).
 */
export class VibeStreamParser implements HarnessParser {
	readonly #turn: Pick<HarnessTurn, "sessionId" | "model" | "sessionBefore" | "home">;
	readonly #model: string;
	#sessionId: string | null = null;
	/** Effects already written, so one printed again isn't written twice. */
	readonly #settled = new Set<string>();

	/** Reads the output of `turn`: the model it asked for, the run's directory, and the session's totals before it. */
	constructor(turn: Pick<HarnessTurn, "sessionId" | "model" | "sessionBefore" | "home">) {
		this.#turn = turn;
		this.#model = turn.model ?? "mistral-vibe";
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
		if (!isObject(value) || typeof value.type !== "string") return [{ type: "unparsed", line: text.slice(0, 500) }];
		const events: HarnessEvent[] = [];
		const sessionId = str(value.sessionId);
		if (sessionId && sessionId !== this.#sessionId) {
			this.#sessionId = sessionId;
			events.push({ type: "session", sessionId, model: null });
		}
		// An entry still being written is printed again once it is complete.
		if (value.generationStatus === "in_progress") return events;
		const id = str(value.id) ?? "";
		switch (value.type) {
			case "message": {
				const discarded = isObject(value.outcome) && value.outcome.type === "discarded";
				if (value.role !== "assistant" || discarded) return events;
				const said = (Array.isArray(value.content) ? value.content : []).flatMap((block) => (isObject(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [])).join("\n\n");
				return said ? [...events, this.#assistant(id, [{ type: "text", text: said }])] : events;
			}
			case "reasoning": {
				const thinking = str(value.text);
				return thinking ? [...events, this.#assistant(id, [{ type: "thinking", thinking }])] : events;
			}
			case "effect":
				return [...events, ...this.#effect(id, value)];
			case "callback":
				return [...events, ...this.#callback(value)];
			case "notice": {
				const message = str(value.message);
				return message ? [...events, { type: "notice", message }] : events;
			}
			default:
				return events;
		}
	}

	/** A tool call and its result, once it settled: completed, failed (as when refused), cancelled (as when the run stopped) or skipped. */
	#effect(id: string, value: Json): HarnessEvent[] {
		const detail = isObject(value.detail) ? value.detail : {};
		const state = isObject(value.state) ? value.state : {};
		const status = str(state.status);
		if (!status || !SETTLED.includes(status) || this.#settled.has(id)) return [];
		this.#settled.add(id);
		const name = str(detail.toolName) ?? str(value.title) ?? "tool";
		const input = detail.input === undefined || detail.input === null ? {} : detail.input;
		const call: ToolCall = { type: "toolCall", id, name, arguments: (isObject(input) ? input : { input }) as JsonObject };
		const display = isObject(state.display) ? state.display : {};
		const error = isObject(state.error) ? str(state.error.message) : null;
		const output = str(state.outputText) ?? "";
		// A tool that prints nothing, such as a file written, says what it did.
		const done = [str(display.verb), str(display.message)].filter(Boolean).join(" ");
		const said = status === "completed" ? output || done : status === "failed" ? [output, error].filter(Boolean).join("\n") || done : str(state.reason) || status;
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			content: [{ type: "text", text: said }],
			isError: status !== "completed" || display.success === false,
			timestamp: Date.now(),
		};
		// Vibe says whether a command succeeded, not its exit code.
		return [this.#assistant(id, [call]), { type: "tool_result", message: result }];
	}

	/** An approval Vibe answered with a refusal; a question it asked, which nobody answers. */
	#callback(value: Json): HarnessEvent[] {
		const detail = isObject(value.detail) ? value.detail : {};
		const state = isObject(value.state) ? value.state : {};
		if (detail.kind !== "approval") return detail.kind === "user_input" ? [{ type: "notice", message: str(value.title) ?? "Vibe asked a question" }] : [];
		const output = isObject(state.output) ? state.output : {};
		const decision = isObject(output.decision) ? str(output.decision.type) : null;
		if (state.status !== "answered" || !decision || !REFUSED.includes(decision)) return [];
		const effect = isObject(detail.effect) ? detail.effect : {};
		const display = isObject(effect.display) ? effect.display : {};
		return [{ type: "permission_denied", tool: str(effect.toolName) ?? "tool", message: str(display.summary) ?? str(value.title) ?? "" }];
	}

	#assistant(id: string, content: (TextContent | ThinkingContent | ToolCall)[]): HarnessEvent {
		const message: AssistantMessage = {
			role: "assistant",
			content,
			api: "mistral-conversations",
			provider: "mistral-vibe",
			model: this.#model,
			// Vibe reports tokens only for the whole run, in export.json (`finish`).
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
			timestamp: Date.now(),
		};
		return { type: "assistant", message, messageId: id };
	}

	/**
	 * Reads the run's `export.json`, which Vibe writes on every exit but a
	 * kill, then removes the run's directory: the model it ran, its tokens,
	 * a lost key, the warnings it went on despite, and how it ended. Without
	 * an export there is no result, and the turn ends as the runner sees it.
	 */
	async finish(files: HarnessFiles): Promise<HarnessEvent[]> {
		const dir = vibeRunDir(this.#turn.sessionId, this.#turn.home);
		try {
			const text = await files.read(`${dir}/out/export.json`);
			if (text === null) return [];
			const value = json(text);
			if (!isObject(value)) return [{ type: "unparsed", line: text.slice(0, 500) }];
			// The model the session runs, which the export leaves unresolved while the config names none, is in the copy of its journal.
			const journal = str(value.journal_dir);
			const meta = journal && !journal.includes("..") ? json((await files.read(`${dir}/out/${journal}/meta.json`)) ?? "") : null;
			const model = (isObject(meta) && isObject(meta.config) ? str(meta.config.model_name) : null) || modelOf(value.config);
			return this.#export(value, model);
		} finally {
			await files.remove(dir);
		}
	}

	#export(value: Json, model: string | null): HarnessEvent[] {
		const events: HarnessEvent[] = [];
		const sessionId = str(value.session_id) ?? this.#sessionId;
		if (sessionId) events.push({ type: "session", sessionId, model });
		const before = this.#turn.sessionBefore;
		if (isObject(value.usage)) events.push({ type: "usage", usage: add(before.usage, usageOf(value.usage)) });
		for (const warning of Array.isArray(value.warnings) ? value.warnings : []) {
			const message = isObject(warning) ? str(warning.message) : null;
			if (message) events.push({ type: "notice", message });
		}
		const outcome = str(value.outcome) ?? "unknown";
		const error = isObject(value.error) ? value.error : null;
		const message = error ? str(error.message) : null;
		if (outcome === "config_error" && (error?.code === "invalid_api_key" || KEY_FAILURE.test(message ?? ""))) events.push({ type: "auth_failed", message: message ?? "Invalid API key" });
		const ok = outcome === "finished";
		events.push({
			type: "result",
			ok,
			reason: ok ? null : outcome === "price_limit" ? "budget" : outcome === "turn_limit" ? "max_turns" : "error",
			sessionId,
			// What this run cost, on top of the session's earlier turns.
			sessionCostUsd: typeof value.cost_usd === "number" ? before.costUsd + value.cost_usd : null,
			text: null,
			errors: ok ? [] : [message ?? `Mistral Vibe stopped: ${outcome.replaceAll("_", " ")}`],
		});
		return events;
	}
}

function json(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/** The provider's name of the model the export's config pinned: the configured model its `active_model` alias names. */
function modelOf(config: unknown): string | null {
	if (!isObject(config)) return null;
	const alias = str(config.active_model);
	if (!alias) return null;
	const model = isObject(config.models) ? config.models[alias] : null;
	return (isObject(model) ? str(model.name) : null) ?? alias;
}

/** A run's tokens as Pim counts them: Vibe's `input_tokens` include the cached ones, which Pim counts apart. */
function usageOf(usage: Json): HarnessUsage {
	const cacheRead = num(usage.cached_input_tokens);
	return { input: Math.max(0, num(usage.input_tokens) - cacheRead), output: num(usage.output_tokens), cacheRead, cacheWrite: 0 };
}

function add(before: HarnessUsage | null, run: HarnessUsage): HarnessUsage {
	if (!before) return run;
	return { input: before.input + run.input, output: before.output + run.output, cacheRead: before.cacheRead + run.cacheRead, cacheWrite: before.cacheWrite + run.cacheWrite };
}
