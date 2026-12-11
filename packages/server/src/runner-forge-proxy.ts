// A split-role runner has no route to the coding sandbox: `coding_inspect`'s diff and live tests are asked of Forge, over PIM_FORGE_URL behind the ingress secret.
import type { Actor } from "@pim/forge/authz";
import type { ThreadDiff } from "@pim/forge/forge";

type Env = Readonly<Record<string, string | undefined>>;

const DIFF_MS = 60_000;
/** `Forge.runTests` allows a command 15 minutes. */
const RUN_TESTS_MS = 15 * 60_000 + 30_000;

/** Whether this process must ask Forge for what needs the sandbox. */
export const viaForge = (env: Env): boolean => env.PIM_ROLE === "runner" && !!env.PIM_FORGE_URL;

async function ask<T>(env: Env, path: string, body: unknown, timeoutMs: number): Promise<T> {
	const response = await fetch(`${env.PIM_FORGE_URL!.replace(/\/$/, "")}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", ...(env.PIM_INGRESS_SECRET ? { "x-pim-ingress-secret": env.PIM_INGRESS_SECRET } : {}) },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(timeoutMs),
	});
	const text = await response.text();
	let parsed: any;
	try { parsed = JSON.parse(text); } catch { parsed = undefined; }
	if (!response.ok) throw new Error(typeof parsed?.message === "string" ? parsed.message : `Forge answered ${response.status}`);
	if (!parsed || typeof parsed !== "object") throw new Error("Forge's answer was not JSON");
	return parsed as T;
}

export async function diffViaForge(env: Env, actor: Actor, ref: string, o: { since?: string | undefined; head?: string | undefined }): Promise<ThreadDiff> {
	const { diff } = await ask<{ diff?: ThreadDiff }>(env, "/internal/coding/diff", { actor, ref, since: o.since, head: o.head }, DIFF_MS);
	if (!diff) throw new Error("Forge's answer holds no diff");
	return diff;
}

export type TestRunResult = { exitCode: number | null; timedOut: boolean; summary: { passed: number; failed: number; skipped: number } | null; output: string; commandId?: string; status?: string; durationMs?: number | null; startedAt?: number; endedAt?: number; cwd?: string | null; destination?: string; outputRef?: string };

export async function runTestsViaForge(env: Env, actor: Actor, ref: string, command: string[], expectedComputerId?: string): Promise<TestRunResult> {
	const { run } = await ask<{ run?: TestRunResult }>(env, "/internal/coding/run-tests", { actor, ref, command, ...(expectedComputerId ? { expectedComputerId } : {}) }, RUN_TESTS_MS);
	if (!run) throw new Error("Forge's answer holds no test run");
	return run;
}
