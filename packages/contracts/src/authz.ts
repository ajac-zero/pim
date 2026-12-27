import type { OwnerId, Principal } from "./identity.ts";

/** The coding actions an admin grants explicitly. None is implied by a role. */
export const CODING_PERMISSIONS = ["coding:start", "coding:steer", "coding:push", "coding:pr", "coding:merge"] as const;
export type CodingPermission = (typeof CODING_PERMISSIONS)[number];

/** A grant an admin manages. Absence of a grant is a refusal. */
export interface CodingGrant {
	readonly grantId: string;
	readonly ownerId: OwnerId;
	readonly permissions: readonly CodingPermission[];
	/** Compute pools the owner may run on; empty means none. */
	readonly pools: readonly string[];
	/** Repositories as `host/owner/name`, or `host/owner/*`; empty means none. */
	readonly repositories: readonly string[];
	readonly quota: ResourceQuota;
	readonly grantedBy: OwnerId;
	readonly grantedAt: string;
	readonly revokedAt?: string;
}

/** Per-owner or per-tenant limits; an absent field is unlimited only when an admin left it out on purpose. */
export interface ResourceQuota {
	readonly maxConcurrentThreads?: number;
	readonly maxCpuSecondsPerDay?: number;
	readonly maxStorageBytes?: number;
	/** Spend in micro-dollars per UTC day. */
	readonly maxSpendMicrosPerDay?: number;
}

/**
 * A standing approval: a recorded decision that a kind of gated action may go ahead without asking again.
 * It is an auditable record with an author and an optional expiry, never a bypass in code.
 */
export interface StandingApproval {
	readonly approvalId: string;
	readonly ownerId: OwnerId;
	readonly action: string;
	/** What the approval is limited to, such as `{ repository: "github.com/org/repo", branch: "main" }`; every key must match. */
	readonly scope: Readonly<Record<string, string>>;
	readonly grantedBy: OwnerId;
	readonly grantedAt: string;
	readonly expiresAt?: string;
	readonly revokedAt?: string;
}

/** What a caller wants to do. */
export interface AuthzRequest {
	readonly principal: Principal;
	/** The owner whose resources are touched. */
	readonly ownerId: OwnerId;
	readonly action: string;
	readonly resource?: Readonly<Record<string, string>>;
}

/** Permission and approval are separate answers: `allow` may still need a person. */
export type AuthzDecision =
	| { readonly outcome: "allow"; readonly viaStandingApproval?: string }
	| { readonly outcome: "approval_required"; readonly approvalKey: string };

/**
 * The one authorizer every workstream calls. It throws `ForbiddenError` when the principal lacks permission,
 * `CapabilityUnavailableError` when the capability is absent, and returns `approval_required` when a person
 * must still decide. It decides on `effectivePrincipal(request.principal)`.
 */
export interface Authorizer {
	authorize(request: AuthzRequest): Promise<AuthzDecision>;
}

export type AuthzErrorCode = "forbidden" | "capability_unavailable" | "approval_required";

/** The principal may not do this, whatever a person says. */
export class ForbiddenError extends Error {
	readonly code = "forbidden" as const;
	constructor(
		readonly action: string,
		readonly reason: string,
	) {
		super(`Not permitted: ${action} (${reason})`);
		this.name = "ForbiddenError";
	}
}

/** The principal may, but nothing exists to do it with, such as no personal computer or no coding pool. */
export class CapabilityUnavailableError extends Error {
	readonly code = "capability_unavailable" as const;
	constructor(
		readonly capability: string,
		readonly reason: string,
	) {
		super(`Unavailable: ${capability} (${reason})`);
		this.name = "CapabilityUnavailableError";
	}
}

/** Permitted, but a person must approve first. */
export class ApprovalRequiredError extends Error {
	readonly code = "approval_required" as const;
	constructor(
		readonly action: string,
		readonly approvalKey: string,
	) {
		super(`Approval required: ${action}`);
		this.name = "ApprovalRequiredError";
	}
}

export type AuthzError = ForbiddenError | CapabilityUnavailableError | ApprovalRequiredError;

/** The host a repository with none named is on: where Forge reads a bare `owner/name`. */
export const DEFAULT_GIT_HOST = "github.com";

/** The host Amp serves the repositories it hosts on, as `https://ampcode.com/@owner/project`. Only there is an owner spelled with `@`. */
const AMP_PROJECT_HOST = "ampcode.com";

/** What a person is told when what they named is no repository at all, which no grant would change. */
export const UNSUPPORTED_REPOSITORY = "Not a supported repository address. Use https://github.com/<owner>/<name>, the same on the deployment's Gitea, or an Amp project's https://ampcode.com/@<owner>/<project>.";

/** What a person is told when they name another harness for a repository Amp hosts. */
export const AMP_PROJECT_HARNESS = "An Amp project's repository is one only the amp harness can work on";

type RepositoryRef = { readonly host: string | null; readonly owner: string; readonly name: string };

/** `owner/name`, `owner/*`, `host/owner/name`, `host/owner/*` or a repository URL (`.git` and a trailing slash dropped), in lower case; null when it is none of them. `*` alone is `{ owner: "*", name: "*" }`. On Amp's host it is `ampcode.com/@owner/project` or `ampcode.com/@owner/*` and nothing else. */
function parseRepository(text: string): RepositoryRef | null {
	// Every name is ASCII; lower-casing a look-alike such as U+212A (the Kelvin sign) would turn it into one.
	if (!/^[\x20-\x7e]*$/.test(text.trim())) return null;
	const trimmed = text.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/, "");
	if (trimmed === "*") return { host: null, owner: "*", name: "*" };
	const parts = trimmed.split("/");
	if (parts[0] === AMP_PROJECT_HOST) {
		const [host, owner = "", name = ""] = parts;
		const project = name === "*" || (/^[a-z0-9_.-]+$/.test(name) && !/^\.{1,2}$|\.git$/.test(name));
		return parts.length === 3 && !/[?#]/.test(text) && /^@[a-z0-9][a-z0-9_.-]*$/.test(owner) && project ? { host, owner, name } : null;
	}
	if (parts.length < 2 || parts.length > 3 || !parts.every((part) => /^[a-z0-9_.:-]+$/.test(part) || part === "*")) return null;
	const [name, owner, host] = [parts.at(-1)!, parts.at(-2)!, parts.length === 3 ? parts[0]! : null];
	return owner === "*" || host === "*" ? null : { host, owner, name };
}

/** One spelling for a repository or pattern, whichever way it was written: `host/owner/name` or `owner/name` (a trailing `/*` and a lone `*` kept); null when it is neither. */
export function normalizeRepository(text: string): string | null {
	const ref = parseRepository(text);
	return ref ? (ref.owner === "*" ? "*" : `${ref.host ? `${ref.host}/` : ""}${ref.owner}/${ref.name}`) : null;
}

/** Whether `text` names one repository, rather than a pattern or nothing at all. */
export function isRepository(text: string): boolean {
	const ref = parseRepository(text);
	return ref !== null && ref.owner !== "*" && ref.name !== "*";
}

/** Whether `text` names a repository Amp hosts, which only Amp can reach. */
export function isAmpProject(text: string): boolean {
	return isRepository(text) && parseRepository(text)!.host === AMP_PROJECT_HOST;
}

/** The one spelling Amp is asked about a project by, `https://ampcode.com/@owner/project`, from a URL of it with or without `.git` and a trailing slash; null when `text` is anything else. */
export function ampProjectUrl(text: string): string | null {
	const url = /^https:\/\/ampcode\.com\/(@[^/?#]+\/[^/?#]+?)(?:\.git)?\/*$/i.exec(text.trim());
	return url && isRepository(text) ? `https://${AMP_PROJECT_HOST}/${url[1]}` : null;
}

/**
 * Whether a repository is covered by an allowlist whose entries are `*`, `owner/name`, `owner/*`, or those with a host in front. However either side is spelled
 * (a URL, with or without `.git`, with or without the host), the same repository matches the same patterns: an entry without a host covers any host, an entry with
 * one covers that host alone, and a repository named without a host is on `DEFAULT_GIT_HOST`.
 */
export function repositoryAllowed(allowlist: readonly string[], repository: string): boolean {
	const repo = parseRepository(repository);
	if (!repo || repo.owner === "*" || repo.name === "*") return false;
	return allowlist.some((entry) => {
		const pattern = parseRepository(entry);
		if (!pattern) return false;
		if (pattern.owner === "*") return true;
		return pattern.owner === repo.owner && (pattern.name === "*" || pattern.name === repo.name) && (pattern.host === null || pattern.host === (repo.host ?? DEFAULT_GIT_HOST));
	});
}

/** Whether a standing approval covers an action at a time: not revoked, not expired, and every scope key matching. */
export function standingApprovalCovers(approval: StandingApproval, action: string, resource: Readonly<Record<string, string>>, now: Date): boolean {
	if (approval.revokedAt || approval.action !== action) return false;
	if (approval.expiresAt && Date.parse(approval.expiresAt) <= now.getTime()) return false;
	return Object.entries(approval.scope).every(([key, value]) => resource[key] === value);
}
