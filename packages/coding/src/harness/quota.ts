import { type Workspace, workspaceRoot } from "../workspace/types";
import type { CliHarness, HarnessQuotaSnapshot } from "./types";

/**
 * Runs a harness's quota probe (./types.ts `HarnessQuotaProbe`) in a
 * workspace whose login and environment are already in place, and reads the
 * snapshot from what it prints. Best-effort by contract: no probe, a failed
 * or timed-out command, or output that isn't a quota reading all read as
 * null, so a turn is never failed or delayed for long by asking. The probe
 * is bounded by its own timeout (about five seconds), after which the
 * workspace command is stopped.
 */

/** How long a probe may run when the harness's own asks for less. */
export const QUOTA_PROBE_MS = 5_000;

/** The most of a probe's output Pim reads: a quota reading is small, and a CLI printing more than this has not printed one. */
const MAX_PROBE_OUTPUT = 64 * 1024;

type Json = Record<string, unknown>;

/** Whether `value` is a JSON object. */
export const isQuotaObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** `value` as a finite number, or null. */
export const quotaNum = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** `value` as a string, or null. */
export const quotaStr = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/**
 * A vendor timestamp as an ISO string, or null: epoch seconds or
 * milliseconds (Codex stamps seconds, Muse Code milliseconds), a numeric
 * string, or an ISO string a vendor already formatted.
 */
export function quotaTime(value: unknown): string | null {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		const ms = value > 1e12 ? value : value * 1000;
		const at = new Date(ms);
		return Number.isFinite(at.getTime()) ? at.toISOString() : null;
	}
	if (typeof value === "string" && value.trim() !== "") {
		const numeric = Number(value);
		if (Number.isFinite(numeric) && numeric > 0 && /^[0-9.]+$/.test(value.trim())) return quotaTime(numeric);
		const at = Date.parse(value);
		return Number.isFinite(at) ? new Date(at).toISOString() : null;
	}
	return null;
}

/**
 * The JSON document in a probe's output, or null when there isn't one: the
 * output whole when it is one document, else the last line that is one, else
 * the span from its first `{` to its last `}`. A CLI's preamble ("Checking
 * your usage…") must not cost the reading.
 */
export function quotaJson(output: string): unknown {
	const text = output.trim();
	if (!text) return null;
	const parse = (candidate: string): unknown => {
		try {
			return JSON.parse(candidate);
		} catch {
			return null;
		}
	};
	const whole = parse(text);
	if (whole !== null) return whole;
	const lines = text.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]!.trim();
		if (!line.startsWith("{") && !line.startsWith("[")) continue;
		const parsed = parse(line);
		if (parsed !== null) return parsed;
	}
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start >= 0 && end > start) return parse(text.slice(start, end + 1));
	return null;
}

/** A percent already used, clamped the way a window can honestly show: never below none, and a vendor past its allowance can read over 100, which stays. */
export const usedPercentOf = (value: unknown): number | null => {
	const n = quotaNum(value);
	return n === null ? null : Math.max(0, n);
};

/**
 * Runs `harness`'s quota probe in `workspace` with `env` (the CLI's usual
 * environment, its login already in place, and its key when it signs in with
 * one, whose value is taken out of what the probe prints before anything
 * reads it), or null when the harness has none or the reading failed.
 * `timeoutMs` bounds this one run (the on-demand refresh allows longer than
 * a turn's five seconds); `signal` stops it with the turn.
 */
export async function runHarnessQuotaProbe(
	harness: CliHarness,
	workspace: Workspace,
	env: Readonly<Record<string, string>>,
	options: { timeoutMs?: number; secrets?: readonly string[]; signal?: AbortSignal } = {},
): Promise<HarnessQuotaSnapshot | null> {
	const probe = harness.quota;
	if (!probe) return null;
	const secrets = (options.secrets ?? []).filter((secret) => secret.length > 0);
	const command = typeof probe.command === "function" ? probe.command(workspaceRoot(workspace)) : probe.command;
	let output = "";
	try {
		for await (const event of workspace.exec([...command], {
			cwd: workspaceRoot(workspace),
			env: { ...env },
			timeoutMs: options.timeoutMs ?? probe.timeoutMs ?? QUOTA_PROBE_MS,
			...(options.signal ? { signal: options.signal } : {}),
		})) {
			if (event.type === "stdout") output = (output + event.data).slice(-MAX_PROBE_OUTPUT);
			else if (event.type === "exit" && event.code !== 0 && output.trim() === "") return null;
		}
	} catch {
		return null;
	}
	// A key the CLI was given never goes further than its process: what the probe printed is read without it.
	const clean = secrets.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), output);
	try {
		return probe.parse(clean, new Date().toISOString());
	} catch {
		return null;
	}
}
