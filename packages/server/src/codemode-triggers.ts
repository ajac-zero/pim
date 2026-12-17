/**
 * Durable codemode triggers: a trigger whose source is a script (`kind: "codemode"`) that the
 * server runs in the sandboxd sidecar (`services/sandboxd`, Psychoscript Rust) and replays from
 * a journal in PostgreSQL (`pim_app.trigger_codemode_state`, migration 0732), so the script is
 * an ordinary imperative program — no `jsonState` boilerplate — that can sleep, wake its agent,
 * call connectors and loop for ever:
 *
 * ```js
 * let count = arg?.count ?? 0;
 * await sleepUntil("2026-01-01T09:00:00Z");
 * await wakeAgent({ count });
 * await continueAsNew({ count: count + 1 });
 * ```
 *
 * Every host call the script makes (`sleep`, `sleepUntil`, `nextCron`, `wakeAgent`,
 * `continueAsNew`, and `tools.connector_call` / `tools.current_time` / `tools.fetch_url`) is
 * journaled by sequence number before its outcome is handed back, and the journal is persisted
 * after each call. A later tick replays the script from the top: journaled calls return their
 * recorded outcomes without repeating their effects (a `wakeAgent` replay never wakes twice,
 * because its firing carries the deterministic key `codemode:<trigger>:<generation>:<seq>`),
 * a sleep whose wake has come returns at once, and a sleep still ahead suspends the tick
 * cleanly until then. `continueAsNew(nextArg)` ends the tick, bumps the generation, clears the
 * journal and hands `nextArg` to the next generation as `arg`, so an endless loop keeps an
 * O(1) journal. The journal is capped (200 entries, 1 MiB per generation); hitting the cap is a
 * script error telling the script to call `continueAsNew`.
 *
 * Safety: scripts run only through an injected `CodemodeScriptRunner` (the sandboxd client by
 * default, with a bounded heap and the source's `timeoutMs`); without `PIM_SANDBOXD_URL` (or an
 * injected runner) the tick is a no-op, preserving the pre-codemode default. A row is claimed
 * under a two-minute lease so concurrent ticks never run the same trigger twice; a transport
 * failure reschedules the tick instead of failing it, while a script failure parks the row as
 * `failed` with `last_error` and the trigger's health as `configuration_error`.
 */
import type { Pool } from "pg";
import type { App } from "@pim/app/app";
import type { CodemodeSource, TimeSource, TriggerSpec } from "@pim/triggers/spec";
import { previewFirings } from "@pim/triggers/time";
import { TriggerValidationError } from "@pim/triggers/validate";
import {
	SandboxdClient,
	SandboxdError,
	type SandboxdGlobalDecl,
	type SandboxdHostCall,
	type SandboxdToolDecl,
} from "./codemode/sandboxd-client.ts";

/** The heap one codemode tick asks sandboxd for (its hard ceiling is 128 MiB). */
export const CODEMODE_TRIGGER_HEAP_BYTES = 64 * 1024 * 1024;
export const CODEMODE_TRIGGER_MAX_HEAP_BYTES = 128 * 1024 * 1024;
export const CODEMODE_TRIGGER_DEFAULT_TIMEOUT_MS = 30_000;
/** The shortest durable sleep a production tick accepts; tests inject a smaller floor. */
export const CODEMODE_TRIGGER_MIN_SLEEP_MS = 10_000;
export const CODEMODE_TRIGGER_MAX_SLEEP_MS = 30 * 24 * 60 * 60 * 1000;
export const CODEMODE_TRIGGER_MAX_JOURNAL_ENTRIES = 200;
export const CODEMODE_TRIGGER_MAX_JOURNAL_BYTES = 1024 * 1024;
export const CODEMODE_TRIGGER_MAX_SEED_BYTES = 64 * 1024;
export const CODEMODE_TRIGGER_MAX_WAKE_PAYLOAD_BYTES = 64 * 1024;
export const CODEMODE_TRIGGER_LEASE_MS = 2 * 60_000;
export const CODEMODE_TRIGGER_FETCH_TIMEOUT_MS = 10_000;
export const CODEMODE_TRIGGER_FETCH_MAX_CHARS = 256 * 1024;
const TRANSPORT_RESCHEDULE_MS = 30_000;

/**
 * One journaled host call's recorded outcome, in the order the script made it. `seq` is its
 * place in the generation's journal; replays match calls to entries by it, and a mismatch is a
 * diverged journal (the script changed under a live generation, which `update` prevents by
 * resetting the journal) rather than a silent wrong answer.
 */
export type JournalEntry =
	| { readonly seq: number; readonly kind: "sleep"; readonly wakeAt: number }
	| { readonly seq: number; readonly kind: "sleepUntil"; readonly wakeAt: number }
	| { readonly seq: number; readonly kind: "nextCron"; readonly result: number | null }
	| { readonly seq: number; readonly kind: "wakeAgent"; readonly result: string }
	| { readonly seq: number; readonly kind: "connector_call"; readonly connector: string; readonly tool: string; readonly result: unknown }
	| { readonly seq: number; readonly kind: "current_time"; readonly result: { readonly epochMs: number; readonly iso: string } }
	| { readonly seq: number; readonly kind: "fetch_url"; readonly url: string; readonly result: unknown };

export type CodemodeScriptResult = {
	readonly ok: boolean;
	readonly value?: unknown;
	readonly error?: { readonly kind?: string; readonly message: string };
};

/** Runs one wrapped script to completion or suspension, answering its host calls through `onHostCall`. */
export interface CodemodeScriptRunner {
	execute(
		options: {
			readonly code: string;
			readonly tools: readonly SandboxdToolDecl[];
			readonly globals: readonly SandboxdGlobalDecl[];
			readonly timeoutMs: number;
			readonly maxHeapBytes: number;
			readonly startedAt: number;
		},
		onHostCall: (call: SandboxdHostCall) => Promise<unknown> | unknown,
	): Promise<CodemodeScriptResult>;
}

/** The sandboxd-backed runner: tight orchestration defaults, the heap clamped to sandboxd's ceiling. */
export function createSandboxdCodemodeRunner(client: SandboxdClient): CodemodeScriptRunner {
	return {
		async execute(options, onHostCall) {
			const result = await client.execute(
				{
					code: options.code,
					tools: [...options.tools],
					globals: [...options.globals],
					startedAt: options.startedAt,
					limits: { maxHeapBytes: Math.min(options.maxHeapBytes, CODEMODE_TRIGGER_MAX_HEAP_BYTES), timeoutMs: options.timeoutMs },
				},
				onHostCall,
			);
			return {
				ok: result.ok,
				...(result.value !== undefined ? { value: result.value } : {}),
				...(result.error ? { error: result.error } : {}),
			};
		},
	};
}

/**
 * The runner a deployment configures with `PIM_SANDBOXD_URL` (and `PIM_SANDBOXD_SECRET`), or
 * undefined when it does not: codemode triggers then simply never tick, as untouched as they
 * were before the kind existed.
 */
export function codemodeRunnerFromEnv(env: Record<string, string | undefined>): { runner: CodemodeScriptRunner; client: SandboxdClient } | undefined {
	const url = env.PIM_SANDBOXD_URL;
	if (!url) return undefined;
	const client = new SandboxdClient({ url, ...(env.PIM_SANDBOXD_SECRET ? { secret: env.PIM_SANDBOXD_SECRET } : {}) });
	return { runner: createSandboxdCodemodeRunner(client), client };
}

/** A claimed codemode trigger's durable state, as one tick runs it. */
export type CodemodeTriggerRow = {
	readonly ownerId: string;
	readonly triggerId: string;
	readonly generation: number;
	readonly seedArg: unknown;
	readonly journal: readonly JournalEntry[];
	readonly spec: TriggerSpec;
};

/**
 * The durable store one tick claims from and settles into. The PostgreSQL store below is the
 * production one; tests inject an in-memory store and a fake runner, so the replay rules are
 * exercised without a database or a sandbox.
 */
export interface CodemodeTriggerStore {
	/** Claims the next due trigger under a lease, or null when none is due. `exclude` holds `<owner>/<trigger>` keys already run in this tick, so a generation a script continued as new runs on the next tick, not again in this one. */
	claim(now: Date, exclude: ReadonlySet<string>): Promise<CodemodeTriggerRow | null>;
	/** Persists the generation's journal after a journaled call. */
	saveJournal(ownerId: string, triggerId: string, generation: number, journal: readonly JournalEntry[]): Promise<void>;
	/** `continueAsNew`: the next generation, an empty journal, `nextArg` as its seed, due at once. */
	continueAsNew(ownerId: string, triggerId: string, generation: number, nextArg: unknown, now: Date): Promise<void>;
	settleSleeping(ownerId: string, triggerId: string, generation: number, wakeAt: Date): Promise<void>;
	settleCompleted(ownerId: string, triggerId: string, generation: number): Promise<void>;
	settleFailed(ownerId: string, triggerId: string, generation: number, error: string): Promise<void>;
	/** A tick that never ran (the sandbox was unreachable): due again at `wakeAt`, error kept. */
	reschedule(ownerId: string, triggerId: string, generation: number, wakeAt: Date, error: string): Promise<void>;
}

export type TickCodemodeTriggersOptions = {
	/** The clock ticks read; tests move it by hand. Defaults to the wall clock. */
	readonly now?: () => number;
	/** What runs the scripts. Without one (and without `PIM_SANDBOXD_URL` wired by the caller) the tick does nothing. */
	readonly runner?: CodemodeScriptRunner;
	readonly store?: CodemodeTriggerStore;
	/** Calls a connector tool for `tools.connector_call`, after the source's allow-list has passed. */
	readonly callConnector?: (ownerId: string, connector: string, tool: string, args: unknown) => Promise<unknown>;
	readonly fetchFn?: typeof fetch;
	/** The shortest durable sleep; production keeps 10 seconds, tests may lower it to run at once. */
	readonly minSleepMs?: number;
	/** How many due triggers one tick runs. */
	readonly maxTriggers?: number;
	readonly heapBytes?: number;
};

const TOOLS: readonly SandboxdToolDecl[] = [
	{ name: "connector_call", description: "Call one tool of an allow-listed connector: {connector, tool, arguments}." },
	{ name: "current_time", description: "The current time as journaled by the host ({epochMs, iso}); replay-stable." },
	{ name: "fetch_url", description: "Fetch an http(s) URL: {url} → {status, ok, contentType, text, truncated}." },
];
const GLOBALS: readonly SandboxdGlobalDecl[] = [
	{ name: "__cmSleep", spread: true },
	{ name: "__cmSleepUntil", spread: true },
	{ name: "__cmNextCron", spread: true },
	{ name: "__cmWakeAgent", spread: true },
	{ name: "__cmContinueAsNew", spread: true },
];

/**
 * Wraps a codemode script with its durable host surface. `arg` is the generation's seed (null on
 * generation 1), embedded as JSON. The public helpers call the journaled internal globals; a
 * sleep that is not yet due throws a sentinel only this wrapper's catch recognizes, ending the
 * tick, and `continueAsNew` does the same after the host has stored the next generation. A
 * script that catches every error around a sleep can swallow the sentinel and run on — as with
 * codemode's `exit()`, the helpers are a programming model, not a cage.
 */
export function wrapCodemodeTriggerScript(script: string, arg: unknown): string {
	const argJson = (JSON.stringify(arg ?? null) ?? "null").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
	return [
		`const arg = ${argJson};`,
		`const __cmSuspendToken = Object.freeze({});`,
		`const __cmContinueToken = Object.freeze({});`,
		`async function sleep(ms) { const r = await __cmSleep(ms); if (r && r.due) return r.wakeAt; throw __cmSuspendToken; }`,
		`async function sleepUntil(when) { const r = await __cmSleepUntil(when); if (r && r.due) return r.wakeAt; throw __cmSuspendToken; }`,
		`async function nextCron(expression, timeZone) { return __cmNextCron(expression, timeZone); }`,
		`async function wakeAgent(payload) { return __cmWakeAgent(payload); }`,
		`async function continueAsNew(nextArg) { await __cmContinueAsNew(nextArg); throw __cmContinueToken; }`,
		`try {`,
		script,
		`} catch (__cmError) { if (__cmError === __cmSuspendToken || __cmError === __cmContinueToken) { return { __codemodeSuspended: true }; } throw __cmError; }`,
	].join("\n");
}

export type CodemodeTriggerOutcome = "continued" | "sleeping" | "completed" | "failed" | "rescheduled" | "skipped";

type ExecutionDeps = {
	readonly app: App;
	readonly store: CodemodeTriggerStore;
	readonly runner: CodemodeScriptRunner;
	readonly now: () => number;
	readonly minSleepMs: number;
	readonly heapBytes: number;
	readonly callConnector?: TickCodemodeTriggersOptions["callConnector"];
	readonly fetchFn: typeof fetch;
};

/**
 * Runs one claimed trigger once: replays its journal through the script, performs only the host
 * calls the journal has not recorded, and settles the row where the script suspended, continued
 * as new, completed, or failed. Exported for tests; maintenance goes through `tickCodemodeTriggers`.
 */
export async function runCodemodeTriggerOnce(deps: ExecutionDeps, row: CodemodeTriggerRow): Promise<CodemodeTriggerOutcome> {
	const source = row.spec.source;
	if (source.kind !== "codemode") return "skipped";
	const { ownerId, triggerId, generation } = row;
	const journal: JournalEntry[] = [...row.journal];
	let seq = 0;
	let suspendedWakeAt: number | null = null;
	let continued = false;
	const now = deps.now;

	const take = (kind: JournalEntry["kind"]): { entry: JournalEntry | undefined; at: number } => {
		const at = seq++;
		const entry = journal[at];
		if (entry !== undefined && entry.kind !== kind) {
			throw new Error(
				`Codemode journal diverged at step ${at}: the script called ${kind} where ${entry.kind} was recorded. The journal was reset by continueAsNew or a script change; a generation's script must make the same calls in the same order.`,
			);
		}
		return { entry, at };
	};
	const append = async (entry: JournalEntry): Promise<void> => {
		if (journal.length + 1 > CODEMODE_TRIGGER_MAX_JOURNAL_ENTRIES) {
			throw new Error(
				`Codemode journal is full (${CODEMODE_TRIGGER_MAX_JOURNAL_ENTRIES} entries in one generation). Call continueAsNew(nextArg) to start a new generation with a fresh journal instead of looping in one generation.`,
			);
		}
		const next = [...journal, entry];
		if (new TextEncoder().encode(JSON.stringify(next)).byteLength > CODEMODE_TRIGGER_MAX_JOURNAL_BYTES) {
			throw new Error(
				"Codemode journal is full (1 MiB in one generation). Call continueAsNew(nextArg) to start a new generation with a fresh journal instead of looping in one generation.",
			);
		}
		journal.push(entry);
		await deps.store.saveJournal(ownerId, triggerId, generation, journal);
	};
	const jsonSize = (value: unknown, what: string): number => {
		let text: string | undefined;
		try {
			text = JSON.stringify(value);
		} catch {
			throw new Error(`${what} must be JSON values (no cycles, functions or symbols)`);
		}
		if (text === undefined) throw new Error(`${what} must be JSON values (no cycles, functions or symbols)`);
		return new TextEncoder().encode(text).byteLength;
	};
	const diverge = (at: number, what: string): Error => new Error(`Codemode journal diverged at step ${at}: ${what}. A generation's script must make the same calls in the same order on every replay.`);

	const sleepOutcome = async (ms: number): Promise<{ due: boolean; wakeAt: number }> => {
		const { entry, at } = take("sleep");
		if (entry !== undefined) {
			const wakeAt = (entry as Extract<JournalEntry, { kind: "sleep" }>).wakeAt;
			if (now() < wakeAt) suspendedWakeAt = wakeAt;
			return { due: now() >= wakeAt, wakeAt };
		}
		if (!Number.isSafeInteger(ms)) throw new Error("sleep(ms) expects a whole number of milliseconds");
		if (ms < deps.minSleepMs) throw new Error(`sleep(ms) must be at least ${deps.minSleepMs} ms on this server; sleep longer, or sleep until an absolute time with sleepUntil`);
		if (ms > CODEMODE_TRIGGER_MAX_SLEEP_MS) throw new Error(`sleep(ms) may be at most ${CODEMODE_TRIGGER_MAX_SLEEP_MS} ms (30 days); sleep until an absolute time with sleepUntil`);
		const wakeAt = now() + ms;
		await append({ seq: at, kind: "sleep", wakeAt });
		suspendedWakeAt = wakeAt;
		return { due: false, wakeAt };
	};
	const sleepUntilOutcome = async (when: unknown): Promise<{ due: boolean; wakeAt: number }> => {
		const { entry, at } = take("sleepUntil");
		if (entry !== undefined) {
			const wakeAt = (entry as Extract<JournalEntry, { kind: "sleepUntil" }>).wakeAt;
			if (now() < wakeAt) suspendedWakeAt = wakeAt;
			return { due: now() >= wakeAt, wakeAt };
		}
		const wakeAt = epochOf(when);
		if (wakeAt - now() > CODEMODE_TRIGGER_MAX_SLEEP_MS) throw new Error("sleepUntil(when) may sleep at most 30 days ahead; sleep in steps, or continueAsNew and sleep again");
		await append({ seq: at, kind: "sleepUntil", wakeAt });
		if (now() < wakeAt) suspendedWakeAt = wakeAt;
		return { due: now() >= wakeAt, wakeAt };
	};

	const onHostCall = async (call: SandboxdHostCall): Promise<unknown> => {
		const args = call.args;
		switch (call.name) {
			case "__cmSleep":
				return sleepOutcome((args as unknown[])[0] as number);
			case "__cmSleepUntil":
				return sleepUntilOutcome((args as unknown[])[0]);
			case "__cmNextCron": {
				const [expression, timeZone] = args as unknown[];
				const { entry, at } = take("nextCron");
				if (entry !== undefined) return (entry as Extract<JournalEntry, { kind: "nextCron" }>).result;
				const result = nextCronAt(expression, timeZone, now());
				await append({ seq: at, kind: "nextCron", result });
				return result;
			}
			case "__cmWakeAgent": {
				const payload = (args as unknown[])[0] ?? null;
				const { entry, at } = take("wakeAgent");
				if (entry !== undefined) return (entry as Extract<JournalEntry, { kind: "wakeAgent" }>).result;
				if (jsonSize(payload, "wakeAgent(payload)") > CODEMODE_TRIGGER_MAX_WAKE_PAYLOAD_BYTES) {
					throw new Error(`wakeAgent(payload) must be at most ${CODEMODE_TRIGGER_MAX_WAKE_PAYLOAD_BYTES} bytes as JSON`);
				}
				const fired = await deps.app.triggers.fireCodemodeOccurrence(ownerId, triggerId, `codemode:${triggerId}:${generation}:${at}`, payload);
				await append({ seq: at, kind: "wakeAgent", result: fired });
				return fired;
			}
			case "__cmContinueAsNew": {
				const nextArg = (args as unknown[])[0] ?? null;
				if (jsonSize(nextArg, "continueAsNew(nextArg)") > CODEMODE_TRIGGER_MAX_SEED_BYTES) {
					throw new Error(`continueAsNew(nextArg) must be at most ${CODEMODE_TRIGGER_MAX_SEED_BYTES} bytes as JSON`);
				}
				await deps.store.continueAsNew(ownerId, triggerId, generation, nextArg, new Date(now()));
				continued = true;
				return null;
			}
			case "connector_call": {
				const given = (args ?? {}) as { connector?: unknown; tool?: unknown; arguments?: unknown };
				const connector = given.connector;
				const tool = given.tool;
				if (typeof connector !== "string" || connector.length === 0 || typeof tool !== "string" || tool.length === 0) {
					throw new Error("tools.connector_call expects { connector, tool, arguments } with non-empty connector and tool names");
				}
				const { entry, at } = take("connector_call");
				if (entry !== undefined) {
					const recorded = entry as Extract<JournalEntry, { kind: "connector_call" }>;
					if (recorded.connector !== connector || recorded.tool !== tool) throw diverge(at, `the script calls ${connector}/${tool} where ${recorded.connector}/${recorded.tool} was recorded`);
					return recorded.result;
				}
				const allowed = source.connectors ?? [];
				if (!allowed.includes(connector)) {
					throw new Error(
						`Connector "${connector}" is not in this trigger's connectors allow-list (${allowed.length > 0 ? allowed.join(", ") : "none"}). Add it to the trigger's connectors to call it.`,
					);
				}
				if (!deps.callConnector) throw new Error("Connector calls are not configured on this server.");
				const result = (await deps.callConnector(ownerId, connector, tool, given.arguments ?? {})) ?? null;
				await append({ seq: at, kind: "connector_call", connector, tool, result });
				return result;
			}
			case "current_time": {
				const { entry, at } = take("current_time");
				if (entry !== undefined) return (entry as Extract<JournalEntry, { kind: "current_time" }>).result;
				const t = now();
				const result = { epochMs: t, iso: new Date(t).toISOString() };
				await append({ seq: at, kind: "current_time", result });
				return result;
			}
			case "fetch_url": {
				const given = (args ?? {}) as { url?: unknown };
				if (typeof given.url !== "string" || given.url.length === 0) throw new Error("tools.fetch_url expects { url } with an http(s) URL");
				const { entry, at } = take("fetch_url");
				if (entry !== undefined) {
					const recorded = entry as Extract<JournalEntry, { kind: "fetch_url" }>;
					if (recorded.url !== given.url) throw diverge(at, `the script fetches ${given.url} where ${recorded.url} was recorded`);
					return recorded.result;
				}
				const result = await fetchCodemodeUrl(deps.fetchFn, given.url);
				await append({ seq: at, kind: "fetch_url", url: given.url, result });
				return result;
			}
			default:
				throw new Error(`Unknown codemode host call ${call.name}`);
		}
	};

	const fail = async (message: string): Promise<CodemodeTriggerOutcome> => {
		await deps.store.settleFailed(ownerId, triggerId, generation, message.slice(0, 1_000));
		await deps.app.triggers.setHealth(ownerId, triggerId, "configuration_error", message.slice(0, 200));
		return "failed";
	};

	let result: CodemodeScriptResult;
	try {
		result = await deps.runner.execute(
			{
				code: wrapCodemodeTriggerScript(source.script, row.seedArg),
				tools: TOOLS,
				globals: GLOBALS,
				timeoutMs: source.timeoutMs ?? CODEMODE_TRIGGER_DEFAULT_TIMEOUT_MS,
				maxHeapBytes: deps.heapBytes,
				startedAt: now(),
			},
			onHostCall,
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof SandboxdError && error.kind === "transport") {
			await deps.store.reschedule(ownerId, triggerId, generation, new Date(now() + TRANSPORT_RESCHEDULE_MS), message.slice(0, 1_000));
			await deps.app.triggers.setHealth(ownerId, triggerId, "reconnecting", message.slice(0, 200));
			return "rescheduled";
		}
		return fail(message);
	}
	if (continued) {
		await deps.app.triggers.setHealth(ownerId, triggerId, "healthy", null);
		return "continued";
	}
	if (suspendedWakeAt !== null) {
		await deps.store.settleSleeping(ownerId, triggerId, generation, new Date(suspendedWakeAt));
		await deps.app.triggers.setHealth(ownerId, triggerId, "healthy", null);
		return "sleeping";
	}
	if (result.ok) {
		await deps.store.settleCompleted(ownerId, triggerId, generation);
		await deps.app.triggers.setHealth(ownerId, triggerId, "healthy", null);
		return "completed";
	}
	return fail(result.error?.message ?? "The codemode script failed without a message");
}

function epochOf(when: unknown): number {
	if (typeof when === "number" && Number.isFinite(when)) return Math.round(when);
	if (typeof when === "string") {
		const at = Date.parse(when);
		if (!Number.isNaN(at)) return at;
	}
	throw new Error("sleepUntil(when) expects epoch milliseconds or an ISO 8601 time");
}

/** The next firing of a cron expression, computed here and journaled by the caller so replays agree. */
function nextCronAt(expression: unknown, timeZone: unknown, now: number): number | null {
	if (typeof expression !== "string" || expression.length === 0) throw new Error("nextCron(expression, timeZone?) expects a five-field cron expression");
	const zone = timeZone === undefined || timeZone === null ? "UTC" : timeZone;
	if (typeof zone !== "string" || zone.length === 0) throw new Error("nextCron(expression, timeZone?) expects an IANA time zone such as Europe/Lisbon, or UTC");
	try {
		const source: TimeSource = { kind: "time", schedule: "cron", expression, timeZone: zone, catchUpMs: 3_600_000 };
		return previewFirings(source, { now, count: 1 }).firings[0]?.at ?? null;
	} catch (error) {
		if (error instanceof TriggerValidationError) throw new Error(error.message);
		throw error;
	}
}

async function fetchCodemodeUrl(fetchFn: typeof fetch, url: string): Promise<{ status: number; ok: boolean; contentType: string | null; text: string; truncated: boolean }> {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error(`tools.fetch_url cannot read ${JSON.stringify(url)} as a URL`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("tools.fetch_url only fetches http(s) URLs");
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), CODEMODE_TRIGGER_FETCH_TIMEOUT_MS);
	try {
		const response = await fetchFn(parsed, { signal: controller.signal, headers: { accept: "text/plain, application/json, */*" } });
		const raw = await response.text();
		const truncated = raw.length > CODEMODE_TRIGGER_FETCH_MAX_CHARS;
		return {
			status: response.status,
			ok: response.ok,
			contentType: response.headers.get("content-type"),
			text: truncated ? raw.slice(0, CODEMODE_TRIGGER_FETCH_MAX_CHARS) : raw,
			truncated,
		};
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Runs every due codemode trigger once, claiming each under a lease. Without a runner nothing
 * runs and nothing is claimed, so a deployment with no sandboxd keeps its previous defaults.
 * Returns how many triggers ran.
 */
export async function tickCodemodeTriggers(app: App, pool: Pool, options: TickCodemodeTriggersOptions = {}): Promise<number> {
	if (!options.runner) return 0;
	const now = options.now ?? Date.now;
	const store = options.store ?? createPostgresCodemodeTriggerStore(app, pool);
	const deps: ExecutionDeps = {
		app,
		store,
		runner: options.runner,
		now,
		minSleepMs: options.minSleepMs ?? CODEMODE_TRIGGER_MIN_SLEEP_MS,
		heapBytes: options.heapBytes ?? CODEMODE_TRIGGER_HEAP_BYTES,
		...(options.callConnector ? { callConnector: options.callConnector } : {}),
		fetchFn: options.fetchFn ?? fetch,
	};
	let ran = 0;
	const seen = new Set<string>();
	for (let i = 0; i < (options.maxTriggers ?? 20); i++) {
		const row = await store.claim(new Date(now()), seen);
		if (row === null) break;
		seen.add(`${row.ownerId}/${row.triggerId}`);
		try {
			if ((await runCodemodeTriggerOnce(deps, row)) !== "skipped") ran++;
		} catch (error) {
			// A store failure while settling must not stop the other due triggers; the lease expiry
			// makes the row claimable again and the journal replays without repeating effects.
			console.error("codemode trigger tick", row.triggerId, error);
		}
	}
	return ran;
}

/**
 * The PostgreSQL store: candidates are read across owners under `pim.scope = 'all'` (the
 * `sweep_scope` policy, migration 0732), then claimed and written one owner at a time under that
 * owner's own scope, as the other sweeps do.
 */
export function createPostgresCodemodeTriggerStore(app: App, pool: Pool): CodemodeTriggerStore {
	const claim = async (now: Date, exclude: ReadonlySet<string>): Promise<CodemodeTriggerRow | null> => {
		const client = await pool.connect();
		let candidates: { owner_id: string; trigger_id: string }[];
		try {
			await client.query("BEGIN");
			await client.query("SELECT set_config('pim.scope', 'all', true)");
			candidates = (
				await client.query(
					`SELECT s.owner_id, s.trigger_id FROM pim_app.trigger_codemode_state s
					 JOIN pim_app.triggers t ON t.owner_id = s.owner_id AND t.id = s.trigger_id
					 WHERE t.lifecycle = 'enabled' AND s.status IN ('ready', 'sleeping')
					   AND (s.wake_at IS NULL OR s.wake_at <= $1)
					   AND (s.lease_until IS NULL OR s.lease_until <= $1)
					 ORDER BY s.wake_at NULLS FIRST, s.updated_at LIMIT 50`,
					[now],
				)
			).rows;
			await client.query("COMMIT");
		} finally {
			client.release();
		}
		const leaseUntil = new Date(now.getTime() + CODEMODE_TRIGGER_LEASE_MS);
		for (const candidate of candidates) {
			if (exclude.has(`${candidate.owner_id}/${candidate.trigger_id}`)) continue;
			const claimed = await app.db.owner(candidate.owner_id, async (tx) => {
				const updated = (
					await tx.query(
						`UPDATE pim_app.trigger_codemode_state SET status = 'running', lease_until = $3, updated_at = now()
						 WHERE owner_id = $1 AND trigger_id = $2 AND status IN ('ready', 'sleeping')
						   AND (wake_at IS NULL OR wake_at <= $4) AND (lease_until IS NULL OR lease_until <= $4)
						 RETURNING generation, seed_arg, journal`,
						[candidate.owner_id, candidate.trigger_id, leaseUntil, now],
					)
				).rows[0] as { generation: number; seed_arg: unknown; journal: JournalEntry[] } | undefined;
				if (!updated) return null;
				const spec = (await tx.query("SELECT spec FROM pim_app.triggers WHERE id = $1", [candidate.trigger_id])).rows[0]?.spec as TriggerSpec | undefined;
				if (!spec) return null;
				return { generation: updated.generation, seedArg: updated.seed_arg ?? null, journal: updated.journal ?? [], spec };
			});
			if (claimed) return { ownerId: candidate.owner_id, triggerId: candidate.trigger_id, ...claimed };
		}
		return null;
	};
	const update = (ownerId: string, triggerId: string, generation: number, sql: string, params: unknown[]): Promise<void> =>
		app.db.owner(ownerId, (tx) => tx.query(sql, [ownerId, triggerId, generation, ...params])).then(() => undefined);
	return {
		claim,
		async saveJournal(ownerId, triggerId, generation, journal) {
			const bytes = new TextEncoder().encode(JSON.stringify(journal)).byteLength;
			await update(ownerId, triggerId, generation, "UPDATE pim_app.trigger_codemode_state SET journal = $4::jsonb, journal_bytes = $5, updated_at = now() WHERE owner_id = $1 AND trigger_id = $2 AND generation = $3", [
				JSON.stringify(journal),
				bytes,
			]);
		},
		async continueAsNew(ownerId, triggerId, generation, nextArg, now) {
			await update(
				ownerId,
				triggerId,
				generation,
				"UPDATE pim_app.trigger_codemode_state SET generation = $3 + 1, status = 'ready', wake_at = $4, lease_until = NULL, seed_arg = $5::jsonb, journal = '[]'::jsonb, journal_bytes = 0, last_error = NULL, updated_at = now() WHERE owner_id = $1 AND trigger_id = $2 AND generation = $3",
				[now, JSON.stringify(nextArg ?? null)],
			);
		},
		settleSleeping: (ownerId, triggerId, generation, wakeAt) =>
			update(ownerId, triggerId, generation, "UPDATE pim_app.trigger_codemode_state SET status = 'sleeping', wake_at = $4, lease_until = NULL, last_error = NULL, updated_at = now() WHERE owner_id = $1 AND trigger_id = $2 AND generation = $3", [wakeAt]),
		settleCompleted: (ownerId, triggerId, generation) =>
			update(ownerId, triggerId, generation, "UPDATE pim_app.trigger_codemode_state SET status = 'completed', wake_at = NULL, lease_until = NULL, last_error = NULL, updated_at = now() WHERE owner_id = $1 AND trigger_id = $2 AND generation = $3", []),
		settleFailed: (ownerId, triggerId, generation, error) =>
			update(ownerId, triggerId, generation, "UPDATE pim_app.trigger_codemode_state SET status = 'failed', wake_at = NULL, lease_until = NULL, last_error = $4, updated_at = now() WHERE owner_id = $1 AND trigger_id = $2 AND generation = $3", [error]),
		reschedule: (ownerId, triggerId, generation, wakeAt, error) =>
			update(ownerId, triggerId, generation, "UPDATE pim_app.trigger_codemode_state SET status = 'ready', wake_at = $4, lease_until = NULL, last_error = $5, updated_at = now() WHERE owner_id = $1 AND trigger_id = $2 AND generation = $3", [wakeAt, error]),
	};
}
