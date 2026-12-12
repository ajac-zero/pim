import type { AssistantMessage, JsonObject, TextContent, ThinkingContent, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { HARNESS_HOME } from "../vault/inject";
import { isQuotaObject, quotaJson, quotaNum, quotaStr, quotaTime } from "./quota";
import type { CliHarness, HarnessEvent, HarnessFiles, HarnessParser, HarnessQuotaSnapshot, HarnessTurn, HarnessUsage } from "./types";

/**
 * Mistral Vibe (`mistral-vibe`): Mistral's `vibe` CLI, unmodified, run
 * headless with `--output streaming`, which prints each entry of the
 * session's history as it is completed, one JSON object a line. It signs in
 * two ways (./auth.ts): with the person's Mistral account subscription,
 * through its own OIDC sign-in (the login below, an RFC 8628 device flow
 * whose tokens the file store keeps under `VIBE_HOME`), drawing on the
 * Vibe plan's allowance; or with their own Mistral API key, which the
 * runner puts in `MISTRAL_API_KEY` and which draws on the API budget
 * instead. A login wins when the person has both, as Muse Code's does.
 * What a run cost, and its tokens, Vibe writes only to `export.json` in
 * its `--output-dir`, which the parser reads once the CLI has exited
 * (`finish`); what the subscription has left, the quota probe reads from
 * Mistral's billing API (./quota.ts).
 *
 * The repository is untrusted. Vibe loads a project's `.vibe/` config (its
 * MCP servers, hooks, agents, skills and prompts), its `.agents/` skills and
 * its AGENTS.md only for a trusted folder, and a headless run trusts none it
 * isn't told to (`--trust`), so the checkout is never trusted. What the
 * agent could leave outside the checkout for a later turn is kept out too:
 * MCP servers, Mistral's connectors, subagents and skills of the person's
 * own are off, by environment variables that override any config file, and
 * the only files of the person's own that a run's home holds are the
 * subscription tokens the vault keeps (and Pim's instructions, rewritten
 * in it each run). Sessions are kept apart from that home
 * (`session_logging.save_dir`), so a later turn resumes them.
 *
 * Permissions: the workspace is a gVisor sandbox of the thread's own, with
 * an egress allowlist and no credential but the sign-in, and the work is
 * reviewed as a diff before anything is pushed. So every tool call is
 * approved (`--auto-approve`), as Claude Code's and Codex's are; without
 * it, a headless run denies every call that would ask, since nobody can.
 *
 * Checked against Vibe 3.2.3 (../../../docs/coding-vibe.md).
 */

/** Where the repository is checked out, which Vibe works in. */

/** Where Vibe keeps its sessions across turns: apart from its home, so a later turn resumes them. */
export const VIBE_SESSIONS = `${HARNESS_HOME}/.vibe-sessions`;

/**
 * A turn's own directory: the prompt file and the output directory (`out/`).
 * Named by the turn's session, so the turn's process is found by it
 * (`signalCommand`). Vibe's home itself is the vault-kept one (`VIBE_HOME`,
 * ../vault/inject): the subscription tokens restored into it are the ones
 * the run signs in with, and what it refreshes there is what is kept.
 */
export const vibeRunDir = (sessionId: string, home = HARNESS_HOME) => `${home}/.pim-vibe/${sessionId.replace(/[^\w-]/g, "_")}`;

/**
 * Makes the run's directory anew and starts Vibe in it: `$1` is the
 * directory, `$2` Pim's instructions, which go in the home's AGENTS.md
 * (Vibe's "user-level instructions", added to its own system prompt; the
 * home is `VIBE_HOME` in the environment, made here for a workspace with
 * no sign-in restored into it yet), and `$3` the prompt, read from a file
 * so no prompt is ever read as a flag. `exec`, so the process signalled
 * is Vibe's own.
 */
const START = 'd=$1 && rm -rf "$d" && mkdir -p "$d" "$VIBE_HOME" && printf \'%s\\n\' "$2" > "$VIBE_HOME/AGENTS.md" && printf \'%s\' "$3" > "$d/prompt.md" && shift 3 && exec "$@"';

/** What Vibe is told besides Pim's instructions: the checkout isn't trusted, so it hasn't read the repository's AGENTS.md itself. */
const UNTRUSTED =
	"The repository's own AGENTS.md files and .vibe/ configuration aren't loaded for you, since the checkout isn't trusted. Read the AGENTS.md files that apply to your work before you change anything.";

/**
 * Runs Mistral Vibe's own OIDC device-code sign-in non-interactively: it
 * drives `vibe-app-server` over stdio JSON-RPC (`initialize`, then
 * `setup/oidc-start` with the device flow — `VIBE_CLI_OIDC_FLOW=device` in
 * the environment — polling `setup/oidc-poll` until the person has signed
 * in), prints the page and code for Pim to relay, and exits 0 once Vibe has
 * saved the sign-in in its file token store (`VIBE_TOKEN_STORE=file`), so
 * no OS keychain is ever asked. The interactive wizard (`vibe --setup`)
 * draws its device screen on a terminal Pim cannot relay; the app-server's
 * setup calls are the same flow without the drawing. Node drives it (Node
 * is in every workspace). It prints no token: only the page and the code.
 */
const VIBE_LOGIN_SCRIPT = [
	"const { spawn } = require('node:child_process');",
	"const child = spawn('vibe-app-server', [], { stdio: ['pipe', 'pipe', 'pipe'] });",
	"child.stdin.on('error', () => {});",
	"let buffer = '', attemptId = null, printed = false, finished = false, deadline = Date.now() + 15 * 60 * 1000;",
	"const finish = (code) => { if (finished) return; finished = true; try { child.kill(); } catch {} process.exit(code); };",
	"const send = (message) => child.stdin.write(JSON.stringify(message) + '\\n');",
	"child.stdout.setEncoding('utf8');",
	"const poll = () => send({ jsonrpc: '2.0', id: 3, method: 'setup/oidc-poll', params: { attemptId } });",
	"child.stdout.on('data', (chunk) => {",
	"  buffer += chunk;",
	"  let at;",
	"  while ((at = buffer.indexOf('\\n')) >= 0) {",
	"    const line = buffer.slice(0, at).trim(); buffer = buffer.slice(at + 1);",
	"    if (!line) continue;",
	"    let message; try { message = JSON.parse(line); } catch { continue; }",
	"    if (message.id === 1) {",
	"      if (message.error || !message.result) { finish(1); return; }",
	"      send({ jsonrpc: '2.0', method: 'initialized', params: {} });",
	"      send({ jsonrpc: '2.0', id: 2, method: 'setup/oidc-start', params: { flow: 'device' } });",
	"    } else if (message.id === 2) {",
	"      if (message.error || !message.result || !message.result.attemptId) { finish(1); return; }",
	"      attemptId = message.result.attemptId;",
	"      poll();",
	"    } else if (message.id === 3) {",
	"      const pollResult = message.result;",
	"      if (message.error || !pollResult) { finish(1); return; }",
	"      if ((pollResult.verificationUri || pollResult.verificationUriComplete) && pollResult.userCode && !printed) {",
	"        printed = true;",
	"        if (pollResult.expiresIn) deadline = Date.now() + Math.min(20 * 60, Math.max(60, pollResult.expiresIn) + 30) * 1000;",
	"        process.stdout.write('Open this page to sign in: ' + (pollResult.verificationUriComplete || pollResult.verificationUri) + '\\n');",
	"        process.stdout.write('Enter this code: ' + pollResult.userCode + '\\n');",
	"      }",
	"      if (pollResult.status === 'completed') { finish(0); return; }",
	"      if (pollResult.status === 'failed') { process.stderr.write(String(pollResult.detail || 'sign-in failed') + '\\n'); finish(1); return; }",
	"      if (Date.now() > deadline) { finish(1); return; }",
	"      setTimeout(poll, 2000);",
	"    }",
	"  }",
	"});",
	"child.on('error', () => finish(1));",
	"child.on('exit', () => finish(1));",
	"send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'pim', version: '1.0.0', entrypoint: 'unknown' } } });",
].join("\n");

/**
 * Reads what a subscription or API key has left from Mistral's billing API
 * (`/v1/billing/budget` and `/v1/billing/subscription`) and prints both
 * answers as one JSON line for the parser. The credential is the person's
 * own, already in the workspace: `MISTRAL_API_KEY` when signed in with a
 * key, else the ID token of the subscription sign-in in the file token
 * store, refreshed once through the issuer when it has expired — and
 * because the issuer may rotate the refresh token, a refreshed sign-in is
 * written back to that store (atomically, at 0600) before it is used, so
 * the vault keeps the rotation rather than a spent token. Nothing but
 * the two billing answers is printed.
 */
const VIBE_QUOTA_SCRIPT = [
	"const fs = require('node:fs');",
	"const path = require('node:path');",
	"async function credential() {",
	"  if (process.env.MISTRAL_API_KEY) return process.env.MISTRAL_API_KEY;",
	"  try {",
	"    const home = process.env.VIBE_HOME || '';",
	"    const raw = JSON.parse(fs.readFileSync(path.join(home, 'oidc_tokens.json'), 'utf8'));",
	"    const entry = raw.entries && raw.entries['cli-oidc:v1:tokens'];",
	"    const tokens = entry ? JSON.parse(entry) : null;",
	"    if (!tokens) return null;",
	"    let token = tokens.id_token || tokens.access_token || null;",
	"    const expired = tokens.id_token_expires_at && tokens.id_token_expires_at * 1000 < Date.now() + 60000;",
	"    if (tokens.refresh_token && (!token || expired)) {",
	"      try {",
	"        const discovery = await (await fetch('https://auth.mistral.ai/.well-known/openid-configuration', { signal: AbortSignal.timeout(4000) })).json();",
	"        const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: tokens.client_id || '829da7e7-628f-4795-829a-8cca609c76d4' });",
	"        const refreshed = await fetch(discovery.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form, signal: AbortSignal.timeout(4000) });",
	"        if (refreshed.ok) {",
	"          const body = await refreshed.json();",
	"          token = body.id_token || body.access_token || token;",
	"          // The issuer may rotate the refresh token: what it issued replaces what was spent (a field it omitted stays), written back atomically at 0600 beside the store it came from, so the vault's write-back keeps the rotated sign-in instead of a burned one.",
	"          tokens.id_token = body.id_token || tokens.id_token;",
	"          tokens.access_token = body.access_token || tokens.access_token;",
	"          tokens.refresh_token = body.refresh_token || tokens.refresh_token;",
	"          if (body.expires_in) tokens.id_token_expires_at = Math.floor(Date.now() / 1000) + body.expires_in;",
	"          try {",
	"            const file = path.join(home, 'oidc_tokens.json');",
	"            raw.entries['cli-oidc:v1:tokens'] = JSON.stringify(tokens);",
	"            const tmp = file + '.tmp-' + process.pid;",
	"            fs.writeFileSync(tmp, JSON.stringify(raw), { mode: 0o600 });",
	"            fs.renameSync(tmp, file);",
	"          } catch {}",
	"        }",
	"      } catch {}",
	"    }",
	"    return token;",
	"  } catch { return null; }",
	"}",
	"(async () => {",
	"  const token = await credential();",
	"  if (!token) process.exit(1);",
	"  const get = async (suffix) => {",
	"    try {",
	"      const response = await fetch('https://api.mistral.ai/v1' + suffix, { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(4000) });",
	"      return response.ok ? await response.json() : null;",
	"    } catch { return null; }",
	"  };",
	"  const [budget, subscription] = await Promise.all([get('/billing/budget'), get('/billing/subscription')]);",
	"  process.stdout.write(JSON.stringify({ budget, subscription }) + '\\n');",
	"})();",
].join("\n");

/** The CLI's flags that are the same every turn: streaming JSON, and every tool call approved. */
export const VIBE_FLAGS: readonly string[] = ["--output", "streaming", "--auto-approve"];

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
	// What the subscription (or the key's API budget) has left, from Mistral's billing API with the sign-in already in the workspace: no model turn.
	quota: { command: ["node", "-e", VIBE_QUOTA_SCRIPT], timeoutMs: 10_000, parse: parseMistralVibeQuota },
	shellTool: "file_system.bash",
	// Only what a run needs: the model's API, and the subscription's file-backed tokens (never an OS keychain, which a headless workspace cannot answer), signed in by device code when asked. These override any config file, the person's or one the agent wrote.
	env: {
		VIBE_SESSION_LOGGING__SAVE_DIR: VIBE_SESSIONS,
		VIBE_TOKEN_STORE: "file",
		VIBE_CLI_OIDC_FLOW: "device",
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
	// The model's API and the subscription sign-in's issuer. Vibe also asks chat.mistral.ai for an organization's managed config, which the allowlist refuses; it goes on without.
	egress: ["api.mistral.ai", "auth.mistral.ai"],
	// The subscription sign-in, through Vibe's own app-server (VIBE_LOGIN_SCRIPT above): it prints the page and the code, polls until the person has signed in, and exits 0 with the tokens saved in the file store.
	login: {
		mode: "device_code",
		command: ["node", "-e", VIBE_LOGIN_SCRIPT],
		authorizationUrl(output: string): string | null {
			const labelled = /Open this page to sign in:\s*(https:\/\/[^\s"'<>]+)/.exec(plain(output));
			if (labelled) return labelled[1]!;
			for (const [url] of plain(output).matchAll(/https:\/\/[^\s"'<>]+/g)) {
				try {
					if (new URL(url).hostname === "auth.mistral.ai") return url;
				} catch {}
			}
			return null;
		},
		userCode(output: string): string | null {
			return /Enter this code:\s*([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)/.exec(plain(output))?.[1] ?? null;
		},
	},
	// Each run's output directory is on Vibe's command line, named by the session the turn started with.
	signalCommand: (sessionId, signal, home) => ["pkill", `-${signal}`, "-f", `${vibeRunDir(sessionId, home)}/out`],
	apiKeyEnv: "MISTRAL_API_KEY",
};

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const str = (value: unknown) => (typeof value === "string" ? value : null);

/** The effect states a tool call ends in; its call and result are written once it is in one. */
const SETTLED = ["completed", "failed", "cancelled", "skipped"];

/** Approval answers that refused a tool call. */
const REFUSED = ["deny", "cancel_turn"];

/** What a run that couldn't reach the model for its sign-in says, with `config_error`: a key Mistral refused, none, or a subscription sign-in Mistral no longer accepts. */
const KEY_FAILURE = /invalid api key|missing mistral_api_key|oidc.*(?:expired|invalid|failed)|sign[ -]?in required|not authenticated/i;

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const plain = (output: string) => output.replace(ANSI, "");

/** One monthly budget as a quota bucket: how much of it is used, its limit and currency, and when it resets. Amounts are rounded to cents, as the API's own floats are not exact. */
function vibeBudgetBucket(id: string, label: string, detail: unknown, currency: string | null): HarnessQuotaSnapshot["buckets"][number] | null {
	if (!isQuotaObject(detail)) return null;
	const usedPercent = quotaNum(detail.usage_percentage ?? detail.usagePercentage ?? detail.used_percent ?? detail.usedPercent);
	if (usedPercent === null) return null;
	const used = Math.max(0, usedPercent);
	const limit = quotaNum(detail.initial_budget ?? detail.initialBudget ?? detail.limit);
	const amount = quotaNum(detail.used) ?? (limit !== null ? Math.round(((limit * used) / 100) * 100) / 100 : null);
	return {
		id,
		label,
		window: "monthly",
		usedPercent: used,
		remainingPercent: Math.max(0, 100 - used),
		resetsAt: quotaTime(detail.reset_at ?? detail.resetAt ?? detail.resets_at),
		used: amount,
		limit,
		currency: quotaStr(detail.currency) ?? currency,
	};
}

/**
 * Reads the billing answers the probe printed: the plan's name and its two
 * monthly budgets — the Vibe subscription's allowance and the API budget a
 * key draws on — each with how much is used and when it resets. A budget
 * Mistral didn't answer (a member without the usage permission, a platform
 * that serves no billing) is simply absent. Null when neither answered.
 */
export function parseMistralVibeQuota(output: string, capturedAt: string): HarnessQuotaSnapshot | null {
	const root = quotaJson(output);
	if (!isQuotaObject(root)) return null;
	const budget = isQuotaObject(root.budget) ? root.budget : root;
	const subscription = isQuotaObject(root.subscription) ? root.subscription : {};
	const currency = quotaStr(budget.currency);
	const buckets = [vibeBudgetBucket("vibe_budget", "Vibe budget", budget.vibe_budget, currency), vibeBudgetBucket("api_budget", "API budget", budget.api_budget, currency)].filter((bucket): bucket is NonNullable<typeof bucket> => bucket !== null);
	if (!buckets.length) return null;
	return { harness: "mistral-vibe", plan: quotaStr(subscription.plan_name) ?? quotaStr(subscription.planName) ?? quotaStr(budget.plan_name), capturedAt, buckets };
}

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
