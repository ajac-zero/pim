// A thread's environment, as v1's coding thread readied it (docs/coding-environment.md): the repository's files say which toolchains and dependencies it needs and what it checks itself with,
// the steps run in the sandbox and the setup script runs last. Each thread builds its own: nothing is kept between threads. A step that fails is recorded and the thread goes on.
import { environmentError, environmentKey, lockfileHashes, cacheKeyHashes, NO_ENVIRONMENT, repositorySetupScript, runSetup, SETUP_ENV, SETUP_TIMEOUT_MS, type CodingEnvironment } from "@pim/coding/environment-cache";
import { type ChosenSetup, chooseSetup, readEnvConfig } from "@pim/coding/env-config";
import { detectConfiguredSetup, detectRepository, PROVISION_STEP_TIMEOUT_MS, type ProvisionStep, pendingItems, provisionPlan, runProvisionStep, stepOf, unpinnedKeyParts, workspaceFiles } from "@pim/coding/repo-environment";
import { redact } from "@pim/shared/redact";
import { type ComputeHandle, type ComputeProvider } from "./compute";
import { repoName } from "./authz";
import { type ThreadRow } from "./store";

export const STEP_OUTPUT_CHARS = 2048;

/** The most readying a thread's environment takes in all. Its steps and its setup script share it, each limited to what is left, so toolchains that cannot be fetched do not keep a thread in `building` for ten minutes a step and fifteen more for the script. */
export const ENVIRONMENT_BUDGET_MS = 20 * 60_000;

/** What the log keeps of one step: flat, so it is an event's data. The output is cleaned of control characters, redacted and cut to its last 2 KiB. */
export function stepRecord(input: { step: "restore" | "provision" | "setup"; command: string; outcome: "ok" | "failed" | "skipped"; exitCode: number | null; ms: number; output: string; outputChars?: number }) {
	const clean = redact(input.output.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/\r/g, "")).trim();
	const total = Math.max(input.outputChars ?? 0, clean.length);
	return { step: input.step, command: redact(input.command).slice(0, 240), outcome: input.outcome, exitCode: input.exitCode, ms: Math.max(0, Math.round(input.ms)), output: clean.slice(-STEP_OUTPUT_CHARS), outputChars: total, truncated: total > STEP_OUTPUT_CHARS };
}

export type EnvironmentIo = {
	compute: ComputeProvider;
	repoDir: string;
	clock: () => number;
	/** The person's saved setup script for this repository; null without one. */
	setting: string | null;
	/** The thread's pool: part of an environment's key, as a snapshot made on one pool is not another's. */
	pool: string;
	image?: string | undefined;
	/** Appends an event to the thread's log. */
	event(kind: string, data: Record<string, unknown>): Promise<void>;
	/** Keeps the environment as it is now, so the page follows it. */
	save(env: CodingEnvironment): Promise<void>;
	/** The thread's sandbox. */
	handle(): ComputeHandle;
	signal?: AbortSignal | undefined;
};

export class EnvironmentStopped extends Error {}

/** Readies the thread's environment in its sandbox, as a new thread or, with `rebuild`, as the person asked again. Returns the environment to keep; throws only `EnvironmentStopped`. */
export async function prepareEnvironment(io: EnvironmentIo, thread: ThreadRow, o: { rebuild: boolean; current: CodingEnvironment | null }): Promise<CodingEnvironment> {
	const stop = () => {
		if (io.signal?.aborted) throw new EnvironmentStopped("Readying the environment was stopped: the thread was aborted");
	};
	const now = io.clock;
	let env: CodingEnvironment = { ...NO_ENVIRONMENT, ...(o.current ?? {}), pool: io.pool, rebuildRequested: false };
	const keep = async (change: Partial<CodingEnvironment>) => void (await io.save((env = { ...env, ...change })));
	const failed = async (key: string | null, error: string) => {
		await keep({ state: "failed", key, error, rebuildRequested: false, preparedAt: now() });
		await io.event("environment.failed", { key, error });
		return env;
	};
	const workspace = await io.compute.workspace!(io.handle());
	let setup: ChosenSetup | null;
	let plan: ProvisionStep[];
	let key: string;
	try {
		const profile = await detectRepository(workspaceFiles(workspace, io.repoDir));
		stop();
		plan = provisionPlan(profile);
		const envConfig = await readEnvConfig(workspace, io.repoDir);
		const config = envConfig.config;
		const notes = [...profile.notes, ...envConfig.notes];
		const cacheKeys = await cacheKeyHashes(workspace, io.repoDir, config?.cacheKeys ?? []);
		for (const pattern of cacheKeys.missing) notes.push(`.pim/env.json: the cache key ${JSON.stringify(pattern)} matches no file and is left out`);
		if (config === null && envConfig.error === undefined && (profile.toolchains.length > 0 || profile.dependencies.length > 0)) {
			const toolchains = profile.toolchains.map((each) => (each.version === null ? each.tool : `${each.tool} ${each.version}`)).join(", ") || "no toolchains";
			const installs = profile.dependencies.map((each) => each.command).join(", ");
			notes.push(`detected: ${toolchains}${installs ? `, installing with ${installs}` : ""}`);
			await io.event("environment.detected", { toolchains: profile.toolchains.map((each) => each.tool).join(","), dependencies: profile.dependencies.map((each) => each.tool).join(",") });
		}
		const check = config?.check ?? [];
		await keep({ ...pendingItems(profile), testCommands: check.length > 0 ? check.map((command) => ({ command, source: "pim" as const, from: ".pim/env.json" })) : profile.testCommands, services: config?.services ?? [], cachePaths: config?.cachePaths ?? [], notes });
		setup = await chooseSetup({ setting: io.setting, config, repository: () => repositorySetupScript(workspace, io.repoDir), configured: () => detectConfiguredSetup(workspaceFiles(workspace, io.repoDir)) });
		if (setup === null && plan.length === 0) {
			await keep({ state: "none", key: null, source: null, rebuildRequested: false, preparedAt: now(), error: undefined as never });
			return env;
		}
		key = await environmentKey({ userId: thread.ownerId, repo: (repoName(thread.repo) ?? thread.repo).toLowerCase(), provision: plan.map((step) => step.script), setupScript: setup?.content ?? null, setupSource: setup?.source ?? null, unpinned: await unpinnedKeyParts(workspace, profile.toolchains, now(), io.repoDir), lockfiles: { ...(await lockfileHashes(workspace, io.repoDir)), ...cacheKeys.hashes }, image: io.image ?? "", pool: io.pool });
	} catch (error) {
		stop();
		return failed(null, environmentError("The environment's setup script couldn't be read", String(error instanceof Error ? error.message : error)));
	}
	const source = setup?.source ?? null;
	await io.event("environment.started", { pool: io.pool, provider: io.compute.id, key, source });
	await keep({ state: "building", key, source, error: undefined as never });
	const started = now();
	const deadline = started + ENVIRONMENT_BUDGET_MS;
	const provisionFailures = await provision(io, workspace, plan, env, keep, stop, deadline);
	const left = deadline - now();
	if (setup && left <= 0) return failed(key, environmentError("The setup script wasn't run", `the environment's ${ENVIRONMENT_BUDGET_MS / 60_000} minutes were used by the steps before it`));
	const result = setup ? await runSetup(workspace, setup.script, { cwd: io.repoDir, timeoutMs: Math.min(SETUP_TIMEOUT_MS, left), ...(io.signal ? { signal: io.signal } : {}) }) : null;
	if (setup && result && result.outcome !== "stopped") await io.event("environment.step", stepRecord({ step: "setup", command: setup.script.trim(), outcome: result.outcome, exitCode: result.exitCode, ms: result.ms, output: result.output, outputChars: result.outputChars }));
	const setupMs = now() - started;
	if (result?.outcome === "stopped") throw new EnvironmentStopped("Readying the environment was stopped: the thread was aborted");
	if (result?.outcome === "failed") {
		await keep({ setupMs });
		return failed(key, result.error);
	}
	await keep({ state: "cached", pool: io.pool, key, setupMs, readyFrom: "setup", rebuildRequested: false, error: undefined as never, builtAt: null, snapshotMs: null, snapshotBytes: null, snapshotKept: false, preparedAt: now() });
	await io.event("environment.built", { key, setupMs, snapshotKept: false, ...(provisionFailures > 0 ? { provisionFailures } : {}) });
	return env;
}

/** Runs the provisioning steps one after another, recording how each went on the items it installs. A step that fails doesn't stop the others, but the dependencies that need a toolchain it was to install are skipped. Returns how many failed or were skipped. */
async function provision(io: EnvironmentIo, workspace: Awaited<ReturnType<NonNullable<ComputeProvider["workspace"]>>>, plan: readonly ProvisionStep[], start: CodingEnvironment, keep: (change: Partial<CodingEnvironment>) => Promise<void>, stop: () => void, deadline: number): Promise<number> {
	let env = start;
	const set = async (id: string, change: { status: "installed" | "failed" | "skipped"; error?: string }) => {
		const apply = <T extends { tool: string; status: string }>(item: T): T => (stepOf(item as never) === id ? { ...item, ...change } : item);
		env = { ...env, toolchains: env.toolchains.map(apply) as never, dependencies: env.dependencies.map(apply) as never };
		await keep({ toolchains: env.toolchains, dependencies: env.dependencies });
	};
	let failures = 0;
	const missing = new Set<string>();
	for (const step of plan) {
		if (step.needs.some((tool) => missing.has(tool))) {
			failures++;
			await set(step.id, { status: "skipped" });
			await io.event("environment.step", stepRecord({ step: "provision", command: step.script, outcome: "skipped", exitCode: null, ms: 0, output: "" }));
			continue;
		}
		const left = deadline - io.clock();
		if (left <= 0) {
			// Out of the environment's time: the step is not tried, and what needs its toolchain is skipped as after any failed step.
			failures++;
			const error = environmentError(`\`${step.script}\` wasn't run`, `the environment's ${ENVIRONMENT_BUDGET_MS / 60_000} minutes were used by the steps before it`);
			for (const each of env.toolchains) if (stepOf(each as never) === step.id) missing.add(each.tool);
			await set(step.id, { status: "failed", error });
			await io.event("environment.provision_failed", { step: step.id, error });
			continue;
		}
		const result = await runProvisionStep(workspace, step, { cwd: io.repoDir, env: SETUP_ENV, timeoutMs: Math.min(PROVISION_STEP_TIMEOUT_MS, left), ...(io.signal ? { signal: io.signal } : {}) });
		if (result.outcome === "stopped") throw new EnvironmentStopped("Readying the environment was stopped: the thread was aborted");
		stop();
		await io.event("environment.step", stepRecord({ step: "provision", command: step.script, outcome: result.outcome, exitCode: result.exitCode, ms: result.ms, output: result.output, outputChars: result.outputChars }));
		if (result.outcome === "ok") {
			await set(step.id, { status: "installed" });
			continue;
		}
		failures++;
		const error = environmentError(`\`${step.script}\` ${result.how}`, result.output);
		for (const each of env.toolchains) if (stepOf(each as never) === step.id) missing.add(each.tool);
		await set(step.id, { status: "failed", error });
		await io.event("environment.provision_failed", { step: step.id, error });
	}
	return failures;
}
