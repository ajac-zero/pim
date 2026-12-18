// The shared parts of Forge's portable HTTP handlers: each is `(req: Request) => Promise<Response | null>`, `null` meaning "not mine", so a host composes them and falls through to its own routes.
import { randomUUID } from "node:crypto";
import { ProviderGitError } from "@pim/coding/git-broker/provider";
import { type Actor } from "../authz";
import { type CheckoutStage, diagnosticFromError, errorFingerprint } from "../checkout-diagnostics";
import { ForgeError, httpStatus } from "../errors";

/** Who is calling. The host (Gate) owns sessions and tokens; Forge only asks. `via` tells a browser session from an API token: admin routes refuse tokens. */
export type Caller = { actor: Actor; via: "session" | "token" };
export type Authenticate = (req: Request) => Promise<Caller | null>;
export type Handler = (req: Request) => Promise<Response | null>;

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** Where an error happened, when the caller knows it: the stage it failed at and the repository it was for, carried into the error body and the log line. */
export type ErrorContext = { stage?: CheckoutStage; repo?: string; correlationId?: string };

/** The error body the coding API has always had: `{error, code}`. */
export function errorResponse(error: unknown, ctx: ErrorContext = {}): Response {
	const status = httpStatus(error);
	const correlationId = ctx.correlationId ?? randomUUID();
	const extra = { ...(ctx.stage ? { stage: ctx.stage } : {}), ...(ctx.repo ? { repo: ctx.repo } : {}), correlationId };
	if (error instanceof ForgeError) return json(status, { error: error.message, code: error.code, ...extra });
	// A git host's classified refusal (ProviderGitError) is shown deliberately: its status is the
	// category's (422 validation, 403 permission, 429 rate limit, 502 transient/internal), and the
	// body carries only its bounded, sanitized facts. Anything else stays the generic 500 below.
	if (error instanceof ProviderGitError) {
		const p = error.providerError;
		const retry: Record<string, string> = p.category === "rate_limit" && p.retryAfterMs !== null ? { "Retry-After": String(Math.max(1, Math.ceil(p.retryAfterMs / 1000))) } : {};
		return json(error.status, { error: error.message, code: "provider_error", category: p.category, operation: p.operation, provider: p.provider, upstreamStatus: p.upstreamStatus, details: [...p.details], retryAfterMs: p.retryAfterMs, requestId: p.requestId, ...extra }, retry);
	}
	const code = (error as { code?: string } | null)?.code;
	if (code === "forbidden") return json(403, { error: (error as Error).message, code: "forbidden", ...extra });
	if (code === "capability_unavailable") return json(503, { error: (error as Error).message, code: "unavailable", ...extra });
	// An unknown error is never described from its own text, which may carry a credential or a
	// body: the log keeps the diagnostic's safe facts (stage, code, correlation reference) plus
	// an allowlisted fingerprint (exception and cause types, errno codes, stack locations), so
	// one failure can be told from another in the logs, and the caller is told that reference.
	const diagnostic = diagnosticFromError(error, { stage: ctx.stage, repo: ctx.repo, correlationId });
	const fingerprint = errorFingerprint(error);
	console.warn(JSON.stringify({ event: "pim.forge.http_error", correlationId, stage: diagnostic.stage, code: diagnostic.code, repo: diagnostic.repo ?? null, errorName: fingerprint.name, errorCode: fingerprint.code, causes: fingerprint.causes, frames: fingerprint.frames }));
	// A classified diagnostic (a credential mint that was refused, an unconfigured App) keeps
	// its code and true stage in the body; a genuinely unknown error stays the generic internal.
	return json(500, { error: "Something went wrong", code: diagnostic.code, ...extra, stage: diagnostic.stage });
}

/** The JSON body of a request, refused when it is too big or not an object. */
export async function readJson(req: Request, max = 256 * 1024): Promise<Record<string, any>> {
	const text = await req.text();
	if (text.length > max) throw new ForgeError("invalid", "The request body is too big");
	if (text === "") return {};
	try {
		const v = JSON.parse(text);
		if (v === null || typeof v !== "object" || Array.isArray(v)) throw 0;
		return v;
	} catch {
		throw new ForgeError("invalid", "The body must be a JSON object");
	}
}

/** Matches `/a/:b/c` style patterns; `*` as the last segment takes the rest. */
export function match(pattern: string, path: string): Record<string, any> | null {
	const p = pattern.split("/").filter(Boolean);
	const s = path.split("/").filter(Boolean);
	const params: Record<string, any> = {};
	for (let i = 0; i < p.length; i++) {
		if (p[i] === "*") {
			params["*"] = s.slice(i).join("/");
			return params;
		}
		if (s[i] === undefined) return null;
		if (p[i]!.startsWith(":")) params[p[i]!.slice(1)] = decodeURIComponent(s[i]!);
		else if (p[i] !== s[i]) return null;
	}
	return s.length === p.length ? params : null;
}

/** Runs `fn` and turns what it throws into the API's error body. */
export async function guarded(fn: () => Promise<Response>): Promise<Response> {
	try {
		return await fn();
	} catch (e) {
		return errorResponse(e);
	}
}

export const notGuest = (caller: Caller | null): Caller => {
	if (!caller) throw new ForgeError("forbidden", "Sign in first");
	if (caller.actor.role === "guest") throw new ForgeError("forbidden", "Guests can't use coding threads");
	return caller;
};
