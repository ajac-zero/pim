import { parseQuotaSnapshot, type HarnessQuotaSnapshot } from "@pim/shared/quota";
import { type Workspace, workspaceRoot } from "../workspace/types";
import { harnessEnv } from "../vault/inject";
import type { CliHarness } from "./types";

/**
 * Asks a harness how much of its subscription allowance is used (`CliHarness.quota`), in a workspace where the person's login is in place: one short command,
 * no model turn. It is best-effort by design: a CLI that isn't signed in, a command that is slow or fails, or output that isn't what was expected gives null,
 * and nothing here ever throws, so that a turn never fails or waits for it.
 */

/** How long a probe may take unless the harness says otherwise. */
export const QUOTA_TIMEOUT_MS = 5000;

/** The most a probe's output is read: a quota is a few kilobytes. */
const MAX_OUTPUT = 256 * 1024;

export type QuotaProbeOptions = {
	/** The environment the harness's turns run with besides `HOME` and its config directory, such as an API key. */
	env?: Readonly<Record<string, string>>;
	now?: () => Date;
	/** Stops the probe early, as a turn's abort does. */
	signal?: AbortSignal;
};

/** The snapshot the harness reports, or null when it has no probe or the probe failed. */
export async function probeQuota(harness: CliHarness, workspace: Workspace, options: QuotaProbeOptions = {}): Promise<HarnessQuotaSnapshot | null> {
	const probe = harness.quota;
	if (!probe) return null;
	const timeoutMs = probe.timeoutMs ?? QUOTA_TIMEOUT_MS;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs + 1000);
	const stop = () => controller.abort();
	options.signal?.addEventListener("abort", stop, { once: true });
	try {
		const home = workspaceRoot(workspace);
		const env = { HOME: home, ...harnessEnv(harness.id, home), ...harness.env, ...harness.homeEnv?.(home), ...options.env };
		let output = "";
		for await (const event of workspace.exec(probe.command(home), { cwd: home, env, timeoutMs, signal: controller.signal })) {
			if (event.type === "stdout" && output.length < MAX_OUTPUT) output += event.data;
		}
		const snapshot = probe.parse(output, (options.now ?? (() => new Date()))());
		// A snapshot that parsed is still only trusted in the shape the API and the web app read.
		return snapshot && snapshot.buckets.length > 0 ? parseQuotaSnapshot(snapshot) : null;
	} catch (error) {
		console.warn(JSON.stringify({ event: "pim.coding.quota_probe_failed", harness: harness.id, error: error instanceof Error ? error.name : "error" }));
		return null;
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", stop);
	}
}

/** Every JSON object a probe printed on a line of its own, in order: a CLI may print notices around the one it was asked for. */
export function jsonObjects(output: string): Record<string, unknown>[] {
	const found: Record<string, unknown>[] = [];
	const whole = parse(output.trim());
	if (whole) return [whole];
	for (const line of output.split("\n")) {
		const text = line.trim();
		if (!text.startsWith("{")) continue;
		const value = parse(text);
		if (value) found.push(value);
	}
	return found;
}

function parse(text: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/** The label of an allowance window by its length, for the windows the subscriptions have. */
export function windowLabel(window: string | null | undefined): string {
	switch (window) {
		case "5h":
			return "5-hour";
		case "weekly":
			return "Weekly";
		case "monthly":
			return "Monthly";
		default:
			return window ? window : "Usage";
	}
}

/** An instant as an ISO time from the epoch's seconds or milliseconds (a number), or an ISO string; null for anything else. */
export function isoTime(value: unknown, unit: "s" | "ms" = "ms"): string | null {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) return new Date(unit === "s" ? value * 1000 : value).toISOString();
	if (typeof value === "string" && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
	return null;
}
