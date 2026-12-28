// Family A: a real pi-durable Harness per `pi` coding thread, on PgPiStorage, with the coding tools (read, write, edit, bash, test, git…) executing inside the sandbox through its Workspace.
// Every tool call is journaled in `forge_tool_journal` before it acts, so a call interrupted by a crash is never run twice; a resumed turn re-opens the log, `resume()`s the unfinished run, and finds its submission again by request id.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { AssistantEntry, createRegistry, defineExtension, Harness, section, ToolResultEntry } from "@earendil-works/pi-durable";
import { describeModelFailure } from "@pim/coding/model-error";
import { createCodingTools, type JournalEntry, type ToolJournal } from "@pim/coding/tools/index";
import { type Db } from "./db";
import { resolveComputeForHandle, type ComputeProvider } from "./compute";
import { PgPiStorage } from "./pi-storage";
import type { TurnPort, TurnRequest, TurnResult } from "./ports";
import { destinationOf, type ForgeStore, type ThreadRow } from "./store";
import { environmentBrief } from "@pim/coding/repo-environment";
import { NO_ENVIRONMENT, type CodingEnvironment } from "@pim/coding/environment-cache";
import { thinkingLevelOf } from "./profile";
import { rootOperation } from "./worker";

// On cloud/sandbox backends the helper sits beside the checkout (`<root>/.config/pim/git/`). On a personal Outpost, Pim separates auth/helper state from the visible project folder and exposes the helper path in `$PIM_GIT_HELPER`.
export const piCodingPrompt = (helperCommand = "node ../.config/pim/git/helper.mjs"): string => `You are a coding agent working in a checkout of the repository. Make the change the task asks for, run its tests, and commit your work on the branch you are on. When the work is ready and the tests pass, push that branch with \`git push origin HEAD:refs/heads/<branch>\` from bash (fast-forward only: never force; never push or merge main or the default branch, the broker refuses it), then, from the checkout root, open the pull request with \`${helperCommand} pull-request --title "<title>" --body "<what changed and how you checked it>"\`. The coordinating assistant may push or merge only when authorized by the user, subject to applicable approvals and repository branch protection.`;
export const PI_CODING_PROMPT = piCodingPrompt();

/** The tool journal on `forge_tool_journal`: durable by the time `put` returns, since a command starts right after. */
export class PgToolJournal implements ToolJournal {
	constructor(
		private readonly db: Db,
		private readonly threadId: string,
	) {}
	async get(key: string): Promise<JournalEntry | undefined> {
		const r = (await this.db.query("select result from pim_forge.forge_tool_journal where thread_id = $1 and call_id = $2", [this.threadId, key])).rows[0];
		return (r?.result as JournalEntry | null) ?? undefined;
	}
	async put(key: string, entry: JournalEntry): Promise<void> {
		await this.db.query(
			"insert into pim_forge.forge_tool_journal (thread_id, call_id, tool, result) values ($1,$2,$3,$4) on conflict (thread_id, call_id) do update set result = $4, tool = $3",
			[this.threadId, key, entry.tool, JSON.stringify(entry)],
		);
	}
}

export type PiPortDeps = {
	store: ForgeStore;
	compute: ComputeProvider;
	/** The models this thread may use (the person's providers, the deployment's default); the port asks once per turn. */
	models: (thread: ThreadRow) => Promise<Models>;
	/** What a thread saved before every start named a model runs on when the person chose none and nothing below is theirs to use: the deployment's coding default (`PIM_CODING_DEFAULT_MODEL`, then `PIM_DEFAULT_MODEL`). */
	defaultModel: { provider: string; modelId: string };
	/** The models the person chose for their agents (Settings, Models), best first, tried before the deployment's. */
	preferred?: (thread: ThreadRow) => Promise<{ provider: string; modelId: string }[]>;
	/** How often a running turn is looked at for its spend and for steers, in ms. */
	lookMs?: number;
};

const costOf = (usage: { models: Record<string, any> }) => Object.values(usage.models).reduce((sum: number, u: any) => sum + Number(u?.cost?.total ?? 0), 0);
const textOf = (content: readonly any[] | undefined) => (content ?? []).flatMap((c) => (c?.type === "text" ? [c.text as string] : [])).join("\n");
/** What the model reasoned before it answered: its thinking blocks, in order, apart from its words. A block a provider redacted holds none to show. */
export const thinkingOf = (content: readonly any[] | undefined) =>
	(content ?? [])
		.flatMap((c) => (c?.type === "thinking" && !c.redacted && typeof c.thinking === "string" && c.thinking.trim() ? [c.thinking.trim()] : []))
		.join("\n\n");

/** How hard a thread reasons when its profile says nothing: a little, as every chat does (pi-durable's own default is not to think at all, which leaves a thread with no reasoning to show). */
export const DEFAULT_THINKING = "low";

/** What the thread's record says of its environment, for the agent to be told (what is installed, what failed, the checks to run). */
const environmentOf = (t: ThreadRow): CodingEnvironment => {
	const e = (t.provisioning as { environment?: CodingEnvironment } | null)?.environment;
	return e && Array.isArray(e.toolchains) ? e : NO_ENVIRONMENT;
};

/**
 * What to tell of a run that ended unanswered. For a failed model request pi-durable's `reason` is only `model_error`; the provider's own words (or the transport's, such as `fetch failed`) are in `detail`, so they are
 * kept, with credentials taken out and cut short, and the model that was asked is named, since pi-durable's own text for a failure that said nothing (`Model response ended with stop reason error`) does not. The thread's retry rules read this text to tell a provider's trouble from a refusal.
 */
export function unansweredDetail(settled: { reason?: string; detail?: unknown }, model: { provider: string; modelId: string }): string {
	const said = typeof settled.detail === "string" ? settled.detail : settled.detail === undefined || settled.detail === null ? "" : JSON.stringify(settled.detail);
	if (settled.reason === "model_error") return `The model request failed on ${model.provider}/${model.modelId}: ${describeModelFailure(said, "the provider gave no error message")}`;
	return `The run ended unanswered${settled.reason ? `: ${settled.reason}` : ""}${said ? ` (${describeModelFailure(said)})` : ""}`;
}

/** Models of a provider's catalog that its own plan or API will not serve to an agent: ChatGPT's "chat" models are refused with a ChatGPT account (`The 'chat-latest' model is not supported when using Codex with a ChatGPT account`), and are not for coding anyway. */
const NOT_FOR_CODING = /(^|-)chat-latest$/;
/** What to run on when nothing the person or the deployment named can run, newest first: a catalog lists models alphabetically, which put `chat-latest` ahead of every coding model. */
const FALLBACK_ORDER = ["gpt-5.5", "gpt-5.4", "gpt-5.3-codex", "gpt-5.2", "gpt-5.1", "gpt-5"];

/**
 * The model a `pi` thread with no model of its own runs on: the first of the person's chosen models, then the deployment's default, that the person's catalog can run; and when none can, the best the catalog has
 * (the first provider's, with the likes of `chat-latest` left out and `FALLBACK_ORDER` first), never just its first entry. Null when the catalog has no model at all, which fails the turn with what is missing.
 */
export function chooseModel(wanted: readonly { provider: string; modelId: string }[], available: readonly { provider: string; id: string }[]): { provider: string; modelId: string } | null {
	for (const w of wanted) if (available.some((m) => m.provider === w.provider && m.id === w.modelId)) return { provider: w.provider, modelId: w.modelId };
	const usable = available.filter((m) => !NOT_FOR_CODING.test(m.id));
	const pool = usable.length > 0 ? usable : available;
	const provider = pool[0]?.provider;
	const mine = pool.filter((m) => m.provider === provider);
	const rank = (id: string) => (FALLBACK_ORDER.includes(id) ? FALLBACK_ORDER.indexOf(id) : FALLBACK_ORDER.length);
	const best = [...mine].sort((a, b) => rank(a.id) - rank(b.id))[0];
	return best ? { provider: best.provider, modelId: best.id } : null;
}

export class PiTurnPort implements TurnPort {
	constructor(private readonly d: PiPortDeps) {}

	async run(turn: TurnRequest): Promise<TurnResult> {
		const { store } = this.d;
		const thread = (await store.get(turn.threadId))!;
		const exact = turn.workspace ? resolveComputeForHandle(this.d.compute, turn.workspace) : null;
		if (!turn.workspace || !exact?.workspace) return { outcome: "failed", detail: "The thread has no workspace" };
		const handle = turn.workspace;
		const initialWorkspace = await exact.workspace(handle).catch(() => null);
		const prompt = piCodingPrompt(initialWorkspace?.gitHelperCommand);
		const storage = await PgPiStorage.open(store, turn.threadId, turn.epoch);
		const registry = createRegistry();
		registry.install(
			defineExtension({
				name: "coding",
				sections: [section("coding_agent", () => [prompt, environmentBrief(environmentOf(thread))].filter(Boolean).join("\n\n"), { tag: false })],
				tools: createCodingTools({
					workspace: () => exact.workspace!(handle),
					journal: new PgToolJournal(store.db, turn.threadId),
					onTestRun: (r) => void turn.recordTest({ command: r.command, exitCode: r.exitCode, output: r.output }).catch(() => {}),
				}),
			}),
		);
		const models = await this.d.models(thread);
		const harness = await Harness.open(storage, { models, registry }, BACKGROUND_CONTEXT);
		try {
			// The model the thread asked for, as the person's catalog has it; a thread saved without one runs on the model the person chose in Settings, else the deployment's default, and where neither is theirs to use, on the best model the person can run.
			const asked = thread.profile?.providerId ? { provider: String(thread.profile.providerId).replace(/^own:/, ""), modelId: thread.profile.model as string } : null;
			const available = asked ? [] : await models.getAvailable().catch(() => []);
			const chosen = asked ? [] : ((await this.d.preferred?.(thread).catch(() => [])) ?? []);
			const picked = asked ? null : chooseModel([...chosen, this.d.defaultModel], available);
			const model = asked ?? (picked ? { provider: picked.provider, modelId: picked.modelId } : this.d.defaultModel);
			await store.patch(store.db, thread.threadId, { resolved_profile: { provider: model.provider, model: model.modelId, source: asked ? "explicit" : "default" } }).catch(() => {});
			const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model, thinkingLevel: thinkingLevelOf(thread.profile) ?? DEFAULT_THINKING } });
			harness.resume();
			const before = costOf(await harness.usage(BACKGROUND_CONTEXT));
			// The request id is the turn's root operation: a resumed turn finds the submission the dead worker made instead of submitting twice. A retry after a failure is a new submission.
			const submission = await root.submit({ type: "input", content: turn.prompt, requestId: turn.operationId.startsWith("retry-") ? turn.operationId : rootOperation(turn.operationId), whenBusy: "steer" }, BACKGROUND_CONTEXT);
			const onAbort = () => void root.abort(BACKGROUND_CONTEXT);
			turn.signal.addEventListener("abort", onAbort);
			// The transcript: every message of the log not yet recorded (a replayed cursor is dropped), written as the turn goes so the page follows it.
			// Command telemetry: a call's start is the assistant entry's time and its end the result entry's, when
			// the log carries them; the command text comes from the call's own arguments (bash's `command`).
			const callTimes = new Map<string, { name: string; command: string; at: number | null }>();
			const flush = async () => {
				const page = await root.entries({ order: "ascending" }, 1000, undefined, BACKGROUND_CONTEXT);
				for (const e of page.items) {
					const m = (e.model?.[0] ?? null) as any;
					if (AssistantEntry.is(e) && m) {
						const calls = (m.content as any[]).filter((c) => c.type === "toolCall").map((c) => ({ id: c.id, name: c.name, arguments: c.arguments }));
						const thought = thinkingOf(m.content);
						for (const call of calls) {
							const commandId = `harness:${turn.operationId}:${call.id}`;
							const command = typeof call.arguments?.command === "string" ? call.arguments.command : call.name;
							const at = typeof m.timestamp === "number" ? m.timestamp : null;
							callTimes.set(call.id, { name: call.name, command, at });
							await store.commandStarted(store.db, { commandId, threadId: turn.threadId, ownerId: thread.ownerId, turnOperation: turn.operationId, kind: call.name === "bash" ? "shell" : "tool", command, cwd: typeof call.arguments?.cwd === "string" ? call.arguments.cwd : null, destination: destinationOf(thread), workspaceId: thread.workspaceRef?.id ? String(thread.workspaceRef.id) : null, startedAt: at, meta: { tool: call.name, harness: "pi" } }).catch(() => {});
						}
						await turn.emit({ kind: "message", role: "assistant", sourceCursor: `pi:${e.id}`, data: { text: textOf(m.content), ...(thought ? { thinking: thought } : {}), operationId: turn.operationId, ...(calls.length ? { toolCalls: calls } : {}) } });
					} else if (ToolResultEntry.is(e) && m) {
						const started = callTimes.get(m.toolCallId);
						const endedAt = typeof m.timestamp === "number" ? m.timestamp : null;
						const seq = await turn.emit({ kind: "message", role: "tool", sourceCursor: `pi:${e.id}`, data: { toolCallId: m.toolCallId, name: m.toolName, text: textOf(m.content), isError: !!m.isError, operationId: turn.operationId } });
						await store.commandFinished(store.db, `harness:${turn.operationId}:${m.toolCallId}`, { status: m.isError ? "failed" : "completed", startedAt: started?.at ?? null, endedAt, durationMs: started?.at != null && endedAt !== null ? endedAt - started.at : null, output: textOf(m.content).slice(-20_000), outputRef: `event:${seq}` }).catch(() => {});
					}
				}
			};
			// While the turn runs: what it has spent is held to the budget (a call that crosses it is the last), and the steers that arrive join the turn after its current step.
			let overBudget = false;
			let looking: Promise<void> | null = null;
			const joined: (typeof submission)[] = [];
			const lookOnce = async () => {
				try {
					if (turn.maxBudgetUsd !== null && costOf(await harness.usage(BACKGROUND_CONTEXT)) - before >= turn.maxBudgetUsd) {
						overBudget = true;
						await root.abort(BACKGROUND_CONTEXT);
						return;
					}
					for (const steer of (await turn.steers?.next()) ?? []) {
						joined.push(await root.submit({ type: "input", content: steer.text, requestId: steer.operationId, whenBusy: "steer" }, BACKGROUND_CONTEXT));
						await turn.steers!.sent(steer.operationId, steer.text);
					}
					await flush();
				} catch {
					// Looked at again at the next tick.
				}
			};
			const look = () => {
				if (!looking && !overBudget) looking = lookOnce().finally(() => (looking = null));
			};
			const ticker = setInterval(look, this.d.lookMs ?? 1000);
			let settled;
			try {
				settled = await submission.wait(BACKGROUND_CONTEXT);
				// A steer that came as the turn ended is part of it: it is waited for, not cut off.
				while (joined.length) await joined.shift()!.wait(BACKGROUND_CONTEXT);
			} finally {
				clearInterval(ticker);
				turn.signal.removeEventListener("abort", onAbort);
				await looking;
			}
			await flush();
			const costUsd = Math.max(0, costOf(await harness.usage(BACKGROUND_CONTEXT)) - before);
			if (overBudget) return { outcome: "budget", costUsd, detail: `Spent $${costUsd.toFixed(4)} of the turn's $${turn.maxBudgetUsd?.toFixed(4)}` };
			if (settled.status === "done") return { outcome: "completed", costUsd, text: null, detail: null, progress: true };
			return { outcome: "failed", costUsd, detail: unansweredDetail(settled, model) };
		} finally {
			await harness.close(BACKGROUND_CONTEXT).catch(() => {});
		}
	}
}
