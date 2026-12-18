// Bounded, sanitized diagnostics for a failed workspace checkout: which stage failed, for which
// repository and device, why, and whether trying again can help. A diagnostic never carries a
// credential, an upstream body or arbitrary exception text; unknown upstream text is dropped, not
// redacted-and-kept, because no denylist can prove freeform text secret-free.
import { randomUUID } from "node:crypto";
import { ProviderGitError } from "@pim/coding/git-broker/provider";
import { redactSecrets } from "@pim/shared/redact";
import { ForgeError } from "./errors";

/** The stage of a checkout that failed, in the words a person reads them. */
export type CheckoutStage = "credentials" | "advertisement" | "pack" | "broker" | "local_write" | "local_checkout" | "restore" | "unknown";

const STAGE_LABEL: Record<CheckoutStage, string> = {
	credentials: "credential acquisition",
	advertisement: "upstream advertisement",
	pack: "upstream pack transfer",
	broker: "the git broker",
	local_write: "writing the checkout to disk",
	local_checkout: "checking out the branch",
	restore: "restoring the autosave",
	unknown: "checkout",
};

export const stageLabel = (stage: CheckoutStage): string => STAGE_LABEL[stage];

/** What failed, bounded and safe to persist on a thread and show its owner. */
export type CheckoutDiagnostic = {
	readonly stage: CheckoutStage;
	/** A short snake-case code such as `disk_full` or `upstream_unavailable`. */
	readonly code: string;
	/** Our wording, or sanitized git wording bounded to one line; never a credential or upstream body. */
	readonly message: string;
	readonly repo?: string;
	readonly threadId?: string;
	/** Where the workspace runs: its placement (provider, pool and paired computer when it has one). */
	readonly device?: string;
	/** Whether repeating the same attempt can succeed as-is; null when that was not established. */
	readonly retryable: boolean | null;
	readonly upstreamStatus?: number;
	readonly provider?: string;
	readonly category?: string;
	/** Correlates this failure with the broker's and Forge's logs; safe to quote when reporting it. */
	readonly correlationId?: string;
	readonly requestId?: string;
	/** When the broker recorded this failure (epoch ms); a probe only accepts one from its own attempt. */
	readonly at?: number;
};

const MAX_MESSAGE = 240;

/** `text` with credentials out and controls collapsed, bounded to `max` characters on one line. */
export function sanitizeDiagnosticText(text: unknown, max = MAX_MESSAGE): string {
	const raw = typeof text === "string" ? text : text instanceof Error ? text.message : String(text ?? "");
	const cleaned = redactSecrets(raw)
		.replace(/\bpimgit_[\w.~+/=-]+/g, "[redacted]")
		.replace(/\bpimgw_[\w.~+/=-]+/g, "[redacted]")
		.replace(/\b(Basic|Bearer)\s+\S+/gi, "$1 [redacted]")
		.replace(/[^\x20-\x7e]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.slice(0, max);
}

const cleanCode = (value: unknown): string | null => (typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : null);
const cleanId = (value: unknown): string | undefined => (typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined);
const cleanRepo = (value: unknown): string | undefined => {
	if (typeof value !== "string" || value.length > 300) return undefined;
	const cleaned = sanitizeDiagnosticText(value, 200);
	// A repository is shown as owner/name, never as a URL that could carry userinfo.
	const parts = cleaned.replace(/\.git$/, "").split("/").filter(Boolean);
	const named = parts.length >= 2 ? parts.slice(-2).join("/") : cleaned;
	return /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(named) ? named : undefined;
};

/** Whether an HTTP status is worth asking again as-is: rate limits and brief upstream failures are; refusals are not. */
export function retryableForStatus(status: number | null | undefined): boolean | null {
	if (status === null || status === undefined) return null;
	if (status === 408 || status === 429 || status === 502 || status === 503 || status === 504) return true;
	if (status === 400 || status === 401 || status === 403 || status === 404 || status === 409 || status === 413 || status === 422) return false;
	return null;
}

export const codeForStatus = (status: number): string =>
	status === 401
		? "authentication_failed"
		: status === 403
			? "upstream_forbidden"
			: status === 404
				? "repository_not_found"
				: status === 429
					? "rate_limited"
					: status === 502 || status === 503 || status === 504
						? "upstream_unavailable"
						: status === 408
							? "upstream_timed_out"
							: `upstream_http_${status}`;

export type GitFailureClass = { code: string; stage: CheckoutStage; retryable: boolean | null; upstreamStatus?: number };

const httpStatusOf = (text: string): number | undefined => {
	const m = /returned error:\s*(\d{3})\b|HTTP[/ ](\d{3})\b|error:\s*(\d{3})\b/i.exec(text);
	const found = m?.[1] ?? m?.[2] ?? m?.[3];
	const status = found ? Number(found) : undefined;
	return status !== undefined && status >= 100 && status <= 599 ? status : undefined;
};

/** What git's own words say failed, classified once: a full disk or a refused login is never dressed up as a network failure, and neither is retried blindly. */
export function classifyGitFailure(text: string, stageHint?: CheckoutStage): GitFailureClass {
	// Classified from the tail: a clone's progress output can run to thousands of lines before
	// the fatal line, and only the end says what failed. The first (partial) line of the tail is
	// dropped so a token cut by the slice cannot leak a fragment the redactor cannot recognize.
	let tail = text.slice(-4000);
	const firstBreak = tail.indexOf("\n");
	if (firstBreak >= 0) tail = tail.slice(firstBreak + 1);
	const said = sanitizeDiagnosticText(tail, 8000).slice(-2000);
	if (/\bENOSPC\b|no space left on device/i.test(said)) return { code: "disk_full", stage: "local_write", retryable: false };
	if (/\bEDQUOT\b|disk quota exceeded/i.test(said)) return { code: "disk_quota", stage: "local_write", retryable: false };
	if (/\bEACCES\b|\bEPERM\b/i.test(said)) return { code: "permission_denied", stage: stageHint ?? "local_write", retryable: false };
	if (/\bEIO\b|input\/output error/i.test(said)) return { code: "local_io_error", stage: stageHint ?? "local_write", retryable: null };
	const status = httpStatusOf(said);
	if (status !== undefined) return { code: codeForStatus(status), stage: stageHint ?? "broker", retryable: retryableForStatus(status), upstreamStatus: status };
	if (/permission denied/i.test(said)) return { code: "permission_denied", stage: stageHint ?? "local_write", retryable: false };
	if (/authentication failed|credential.*(?:failed|refused|not found)|could not read username/i.test(said)) return { code: "authentication_failed", stage: "credentials", retryable: false };
	if (/could not resolve host|failed to connect|connection (?:refused|timed out|reset)|network (?:unreachable|is unreachable)|name or service not known/i.test(said)) return { code: "network_unreachable", stage: stageHint ?? "advertisement", retryable: true };
	if (/rate limit|too many requests/i.test(said)) return { code: "rate_limited", stage: stageHint ?? "broker", retryable: true };
	if (/RPC failed|early EOF|transfer closed|fetch-pack: unexpected/i.test(said)) return { code: "upstream_transient", stage: stageHint ?? "pack", retryable: true };
	if (/repository .*not found|not found/i.test(said)) return { code: "repository_not_found", stage: stageHint ?? "advertisement", retryable: false };
	return { code: "git_failed", stage: stageHint ?? "unknown", retryable: null };
}

/** The one sentence a thread, its chat wake and the page all show for a failed checkout, bounded to 500 characters. */
export function formatDiagnostic(d: CheckoutDiagnostic): string {
	const where = [d.repo ? ` for ${d.repo}` : "", d.device ? ` on ${d.device}` : ""].join("");
	const retry = d.retryable === true ? ", retryable" : d.retryable === false ? ", not retryable" : "";
	const upstream = d.upstreamStatus !== undefined ? `, upstream HTTP ${d.upstreamStatus}` : "";
	const ref = d.correlationId ? `, reference ${d.correlationId}` : "";
	const text = `Checkout failed during ${STAGE_LABEL[d.stage]}${where}: ${d.message} [${d.code}${upstream}${retry}${ref}]`;
	return text.length <= 500 ? text : text.slice(0, 497) + "...";
}

/** A checkout failure that carries its diagnostic with it, so the boundary that persists it need not re-derive it from a message string. */
export class CheckoutError extends ForgeError {
	constructor(readonly diagnostic: CheckoutDiagnostic) {
		super("conflict", formatDiagnostic(diagnostic));
		this.name = "CheckoutError";
	}
}

export type DiagnosticContext = { stage?: CheckoutStage; repo?: string; threadId?: string; device?: string; correlationId?: string };

/** The bounded errno names that may be shown; anything else in an error's `code` is not echoed. */
const KNOWN_ERRNOS = new Set(["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EIO", "ENOENT", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN"]);
const errnoOf = (error: unknown): string | undefined => {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" && KNOWN_ERRNOS.has(code) ? code : undefined;
};
const causeErrnoOf = (error: unknown): string | undefined => {
	const direct = errnoOf(error);
	if (direct) return direct;
	const cause = (error as { cause?: unknown } | null)?.cause;
	const code = (cause as { code?: unknown } | null)?.code;
	return typeof code === "string" && KNOWN_ERRNOS.has(code) ? code : undefined;
};

/**
 * The diagnostic for anything thrown along a checkout: our own classified errors keep their facts,
 * git's errno names are shown when they are known, and an unknown error becomes a generic internal
 * failure with a correlation reference, its message deliberately not copied anywhere.
 */
export function diagnosticFromError(error: unknown, ctx: DiagnosticContext = {}): CheckoutDiagnostic {
	const base: DiagnosticContext & { correlationId: string } = { ...ctx, correlationId: ctx.correlationId ?? cleanId((error as { correlationId?: unknown })?.correlationId) ?? randomUUID() };
	const repo = cleanRepo(ctx.repo);
	const common = { repo, threadId: ctx.threadId, device: ctx.device ? sanitizeDiagnosticText(ctx.device, 120) : undefined, correlationId: base.correlationId };
	const carried = (error as { diagnostic?: unknown } | null)?.diagnostic;
	if (carried && typeof carried === "object") {
		const checked = validateDiagnostic({ ...(carried as object), repo: (carried as { repo?: unknown }).repo ?? repo, threadId: (carried as { threadId?: unknown }).threadId ?? ctx.threadId, device: (carried as { device?: unknown }).device ?? ctx.device, correlationId: (carried as { correlationId?: unknown }).correlationId ?? base.correlationId });
		if (checked) return checked;
	}
	const errno = causeErrnoOf(error);
	if (errno === "ENOSPC") return { ...common, stage: "local_write", code: "disk_full", message: "No space left on device", retryable: false };
	if (errno === "EDQUOT") return { ...common, stage: "local_write", code: "disk_quota", message: "Disk quota exceeded", retryable: false };
	if (errno === "EACCES" || errno === "EPERM") return { ...common, stage: ctx.stage ?? "local_write", code: "permission_denied", message: "Permission denied", retryable: false };
	// The deployment's GitHub App credential mint, named by its errors: a private repository
	// needs a minted token, so a key the App can't sign with, a refused JWT or an installation
	// that doesn't cover the repository is a credential-acquisition failure at this stage,
	// whatever route surfaced it. Their messages carry no secret or upstream body (the mint
	// never puts either in one), so they are shown after the usual sanitizing; the
	// not-configured problem names variables only.
	const errorName = error instanceof Error ? error.name : "";
	if (errorName === "GitBrokerNotConfiguredError") {
		const problem = sanitizeDiagnosticText((error as { problem?: unknown }).problem, 160);
		return { ...common, stage: "credentials", code: "git_app_not_configured", message: problem ? `GitHub App not configured: ${problem}` : "GitHub App not configured", retryable: false };
	}
	if (errorName === "GitHubAppError" || errorName === "RepoNotInstalledError") {
		const rawStatus = (error as { status?: unknown }).status;
		const status = typeof rawStatus === "number" && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : null;
		const message = sanitizeDiagnosticText((error as Error).message) || "The GitHub App credential couldn't be minted";
		const badKey = /isn't an RSA private key/i.test(message);
		return { ...common, stage: "credentials", code: errorName === "RepoNotInstalledError" ? "app_not_installed" : "credential_mint_failed", message, retryable: badKey ? false : (retryableForStatus(status) ?? (status === null ? true : null)), upstreamStatus: status ?? undefined };
	}
	if (error instanceof ProviderGitError) {
		const p = error.providerError;
		const retryable = p.category === "rate_limit" || p.category === "transient" ? true : p.category === "validation" || p.category === "permission" ? false : retryableForStatus(p.upstreamStatus ?? error.status);
		return { ...common, stage: ctx.stage ?? "broker", code: "provider_error", message: sanitizeDiagnosticText(error.message) || "The git host refused", retryable, upstreamStatus: p.upstreamStatus ?? undefined, provider: sanitizeDiagnosticText(p.provider, 64) || undefined, category: p.category, requestId: p.requestId ?? undefined };
	}
	const forensic = (error as { forensic?: { reason?: unknown } } | null)?.forensic;
	if (error instanceof Error && error.name === "RestoreError" && cleanCode(forensic?.reason)) {
		return { ...common, stage: "restore", code: forensic!.reason as string, message: sanitizeDiagnosticText(error.message) || "The restore failed", retryable: false };
	}
	if (error instanceof ForgeError) {
		const status = error.status;
		return { ...common, stage: ctx.stage ?? "unknown", code: cleanCode(error.code) ?? "internal", message: sanitizeDiagnosticText(error.message) || "Checkout failed", retryable: retryableForStatus(status) };
	}
	const status = (error as { status?: unknown } | null)?.status;
	if (typeof status === "number" && status >= 400 && status <= 599) {
		const message = error instanceof Error ? sanitizeDiagnosticText(error.message) : "";
		return { ...common, stage: ctx.stage ?? "broker", code: codeForStatus(status), message: message || `HTTP ${status}`, retryable: retryableForStatus(status), upstreamStatus: status };
	}
	// A local I/O errno is never a network failure, whatever stage asked: it keeps the caller's
	// stage (a restore's, a local write's) instead of being dressed up as an unreachable host.
	if (errno === "EIO" || errno === "ENOENT") {
		return { ...common, stage: ctx.stage && ctx.stage !== "unknown" ? ctx.stage : "local_write", code: "local_io_error", message: `Local I/O error (${errno})`, retryable: errno === "ENOENT" ? false : null };
	}
	if (errno !== undefined) return { ...common, stage: ctx.stage ?? "unknown", code: "network_unreachable", message: `The git host couldn't be reached (${errno})`, retryable: true };
	if (error instanceof TypeError && /fetch failed/i.test(error.message)) return { ...common, stage: ctx.stage ?? "advertisement", code: "network_unreachable", message: "The git host couldn't be reached", retryable: true };
	// `fetch` called with the wrong receiver (as a method on some other object) throws this in
	// runtimes that brand-check it: a code defect, named canonically so it can be told apart
	// from a mint or signing failure without copying the exception's text.
	if (error instanceof TypeError && /illegal invocation/i.test(error.message)) return { ...common, stage: ctx.stage ?? "unknown", code: "fetch_receiver_error", message: "fetch was called with the wrong receiver", retryable: false };
	// A plain error carrying its own code as a `code: message` prefix (the shape preparation
	// failures have always used) keeps both, sanitized; anything else stays generic, its text
	// never copied.
	if (error instanceof Error) {
		const prefixed = /^([a-z][a-z0-9_]{1,63}):\s+(.+)$/.exec(sanitizeDiagnosticText(error.message));
		if (prefixed) return { ...common, stage: ctx.stage ?? "unknown", code: prefixed[1]!, message: sanitizeDiagnosticText(prefixed[2]), retryable: retryableForStatus((error as { status?: unknown }).status as number | undefined) };
	}
	return { ...common, stage: ctx.stage ?? "unknown", code: "internal", message: "Something went wrong", retryable: null };
}

/** The operator-side fingerprint of an unknown error: exception and cause types, allowlisted errno codes and the first stack frame locations. No messages, arguments or bodies, at any depth. */
export type ErrorFingerprint = { readonly name: string | null; readonly code: string | null; readonly causes: readonly { readonly name: string | null; readonly code: string | null }[]; readonly frames: readonly string[] };

const cleanName = (value: unknown): string | null => (typeof value === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value) ? value : null);

/** `error`'s safe fingerprint for a log line: enough to tell a receiver defect from a signing failure from a network one, nothing that could carry a secret. */
export function errorFingerprint(error: unknown): ErrorFingerprint {
	const causes: { name: string | null; code: string | null }[] = [];
	let cursor = (error as { cause?: unknown } | null)?.cause;
	while (cursor && causes.length < 3) {
		causes.push({ name: cursor instanceof Error ? cleanName(cursor.name) : null, code: errnoOf(cursor) ?? null });
		cursor = (cursor as { cause?: unknown }).cause;
	}
	const frames: string[] = [];
	const stack = error instanceof Error && typeof error.stack === "string" ? error.stack : "";
	for (const line of stack.split("\n")) {
		const m = /^\s*at\s+(?:async\s+)?(?:(.+?)\s+\()?(\S+:\d+:\d+)\)?\s*$/.exec(line);
		if (!m) continue;
		const fn = m[1] && /^[A-Za-z0-9_.$<>[\]-]{1,64}$/.test(m[1]) ? m[1] : "?";
		const loc = m[2]!.length <= 200 && !m[2]!.includes(" ") ? m[2]! : null;
		if (loc) frames.push(`${fn}@${loc}`);
		if (frames.length >= 3) break;
	}
	return { name: error instanceof Error ? cleanName(error.name) : null, code: errnoOf(error) ?? null, causes, frames };
}

const STAGES = new Set<string>(["credentials", "advertisement", "pack", "broker", "local_write", "local_checkout", "restore", "unknown"]);

/** A diagnostic read back from the broker's probe answer, re-validated field by field; anything unrecognized is dropped rather than trusted. */
export function validateDiagnostic(value: unknown): CheckoutDiagnostic | null {
	if (!value || typeof value !== "object") return null;
	const v = value as Record<string, unknown>;
	const code = cleanCode(v.code);
	if (typeof v.stage !== "string" || !STAGES.has(v.stage) || !code || typeof v.message !== "string") return null;
	const message = sanitizeDiagnosticText(v.message);
	if (!message) return null;
	const upstreamStatus = typeof v.upstreamStatus === "number" && Number.isInteger(v.upstreamStatus) && v.upstreamStatus >= 100 && v.upstreamStatus <= 599 ? v.upstreamStatus : undefined;
	return {
		stage: v.stage as CheckoutStage,
		code,
		message,
		repo: cleanRepo(v.repo),
		threadId: typeof v.threadId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v.threadId) ? v.threadId : undefined,
		device: typeof v.device === "string" ? sanitizeDiagnosticText(v.device, 120) || undefined : undefined,
		retryable: v.retryable === true || v.retryable === false ? v.retryable : null,
		upstreamStatus,
		provider: typeof v.provider === "string" ? sanitizeDiagnosticText(v.provider, 64) || undefined : undefined,
		category: typeof v.category === "string" && /^[a-z_]{1,32}$/.test(v.category) ? v.category : undefined,
		correlationId: cleanId(v.correlationId),
		requestId: cleanId(v.requestId),
		at: typeof v.at === "number" && Number.isFinite(v.at) && v.at >= 0 ? v.at : undefined,
	};
}

/** The safer of two accounts of one failure: a locally observed disk failure stands, and a broker account with upstream facts beats a bare guess. */
export function preferDiagnostic(local: CheckoutDiagnostic, probe: CheckoutDiagnostic | null): CheckoutDiagnostic {
	if (!probe) return local;
	if (local.code === "disk_full" || local.code === "disk_quota") return local;
	if (probe.correlationId || probe.upstreamStatus !== undefined || probe.provider) {
		return { ...probe, repo: probe.repo ?? local.repo, threadId: probe.threadId ?? local.threadId, device: probe.device ?? local.device };
	}
	return local;
}
