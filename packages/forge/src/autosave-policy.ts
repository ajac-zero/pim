// Explicit coverage and exclusion policy for workspace autosave snapshots and checkpoints.
// Secrets, credentials, auth stores, and dependency caches are excluded from archives and commits without silently discarding unique user source files.
// Anything outside a repository's working tree (such as workspace auth stores, `.config/pim/git`, and host files) is never inspected or archived.
import { ForgeError } from "./errors";

export type AutosaveErrorCode =
	| "workspace_unavailable"
	| "workspace_transfer_unavailable"
	| "non_git_workspace"
	| "git_index_locked"
	| "git_operation_in_progress"
	| "linked_worktrees_present"
	| "dirty_submodules_present"
	| "nested_git_repo"
	| "unsafe_file_type"
	| "untracked_too_large"
	| "backup_too_large"
	| "git_failed"
	| "bundle_invalid"
	| "transfer_failed"
	| "object_upload_failed"
	| "object_verification_failed"
	| "db_persist_failed"
	| "workspace_mutated"
	| "missing_expected_backup";

export class AutosaveError extends ForgeError {
	constructor(
		readonly reason: AutosaveErrorCode,
		message: string,
		readonly retryable = true,
	) {
		super("autosave_failed", message);
		this.name = "AutosaveError";
	}
}

export type RestoreErrorCode =
	| "backup_missing"
	| "object_missing"
	| "object_read_failed"
	| "backup_corrupt"
	| "backup_inconsistent"
	| "prerequisite_missing"
	| "head_mismatch"
	| "checkpoint_mismatch"
	| "worktree_mismatch";

export type RestoreForensics = {
	threadId: string;
	reason: RestoreErrorCode;
	expectedHead: string | null;
	autosaveHead: string | null;
	autosaveKey: string | null;
	latestCheckpointSha: string | null;
	lastPushedSha: string | null;
	baseSha: string | null;
	hasStoredDiffs: boolean;
};

export class RestoreError extends ForgeError {
	constructor(
		readonly reason: RestoreErrorCode,
		message: string,
		readonly forensic: RestoreForensics,
	) {
		super("restore_failed", message);
		this.name = "RestoreError";
	}
}

export type AutosaveManifest = {
	version: 2;
	format: "bundle-v2";
	headSha: string;
	baseSha: string | null;
	branch: string | null;
	worktreeSha: string | null;
	worktreeTree: string | null;
	indexSha: string | null;
	indexTree: string | null;
	bundleMode: "full" | "incremental";
	prerequisites: string[];
	sha256: string;
	bytes: number;
	dirtyTrackedCount: number;
	stagedCount: number;
	untrackedCount: number;
	excludedSensitivePaths: string[];
	excludedDependencyPaths: string[];
	ignoredPolicy: "excluded_by_gitignore";
	capturedAt: number;
};

export type AutosaveRestorePlan = {
	bundle: Uint8Array;
	head: string;
	objectKey?: string;
	bytes?: number;
	sha256?: string | null;
	format?: string | null;
	manifest?: AutosaveManifest | null;
	expectedCheckpointSha?: string | null;
};

const BUNDLE_V2_HEADER = "# v2 git bundle\n";
const BUNDLE_V3_HEADER = "# v3 git bundle\n";

/** Checks whether `bytes` begins with a valid git bundle v2 or v3 header. */
export function isGitBundleBytes(bytes: Uint8Array): boolean {
	if (bytes.length < BUNDLE_V2_HEADER.length) return false;
	const head = new TextDecoder("latin1").decode(bytes.subarray(0, 16));
	return head === BUNDLE_V2_HEADER || head === BUNDLE_V3_HEADER;
}

const DEPENDENCY_SEGMENTS = new Set([
	"node_modules",
	".pnpm-store",
	".yarn",
	".venv",
	"venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
	".cache",
	".next",
	".nuxt",
	".turbo",
	".parcel-cache",
	".gradle",
	".m2",
]);

const SENSITIVE_SEGMENTS = new Set([".ssh", ".aws", ".gnupg", ".kube", ".docker"]);

const SAFE_ENV_TEMPLATE = /^\.env\.(example|sample|template|dist|schema)$/i;

const SENSITIVE_BASENAMES = new Set([
	".env",
	".npmrc",
	".netrc",
	".pypirc",
	".dockercfg",
	".htpasswd",
	".pgpass",
	".git-credentials",
	"id_rsa",
	"id_ed25519",
	"id_ecdsa",
	"id_dsa",
	"credentials.json",
	".credentials.json",
	"auth.json",
	"tokens.json",
	"secrets.json",
]);

const SENSITIVE_NAME_PATTERNS: readonly RegExp[] = [
	/^\.env\..+$/i,
	/\.(pem|key|p12|pfx|jks|keystore)$/i,
	/service[-_]?account.*\.json$/i,
	/^client_secret.*\.json$/i,
];

/** Patterns for Pim's own short-lived sandbox tokens that must never be archived into object storage or committed. */
export const PIM_TOKEN_PATTERN = /\b(pimgit|pimgw)_[A-Za-z0-9_.-]{16,}/;

export type PathClassification = "include" | "exclude_dependency" | "exclude_sensitive" | "exclude_git";

/** Normalizes a git-reported relative path to POSIX segments without leading `./`. */
export function normalizeRepoPath(p: string): string {
	return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/**
 * Classifies an untracked repository-relative path for backup and checkpointing.
 * Gitignored files are already omitted by `git status --untracked-files=all`; this policy additionally guards untracked files that are not in `.gitignore`.
 */
export function classifyUntrackedPath(rawPath: string): PathClassification {
	const normalized = normalizeRepoPath(rawPath);
	if (!normalized) return "exclude_git";
	const segments = normalized.split("/");
	if (segments[0] === ".git" || segments.includes(".git")) return "exclude_git";
	if (segments.length >= 2 && segments[0] === ".config" && segments[1] === "pim") return "exclude_sensitive";
	for (const seg of segments) {
		if (DEPENDENCY_SEGMENTS.has(seg)) return "exclude_dependency";
		if (SENSITIVE_SEGMENTS.has(seg)) return "exclude_sensitive";
	}
	const base = segments[segments.length - 1] ?? "";
	const lower = base.toLowerCase();
	if (SAFE_ENV_TEMPLATE.test(base)) return "include";
	if (SENSITIVE_BASENAMES.has(lower)) return "exclude_sensitive";
	for (const pat of SENSITIVE_NAME_PATTERNS) {
		if (pat.test(base)) return "exclude_sensitive";
	}
	return "include";
}

/** Maximum size of a single untracked file snapshotted into an autosave bundle (20 MiB). Larger untracked files fail closed so the workspace is retained rather than silently dropping them. */
export const MAX_SNAPSHOT_FILE_BYTES = 20 * 1024 * 1024;
/** Maximum combined size of untracked files snapshotted into an autosave bundle (40 MiB). */
export const MAX_SNAPSHOT_UNTRACKED_BYTES = 40 * 1024 * 1024;
/** Maximum bundle size transferred via workspace binary file APIs before falling back to incremental or failing closed (48 MiB, safely under agentd's 64 MiB PUT limit). */
export const DEFAULT_MAX_BUNDLE_BYTES = 48 * 1024 * 1024;
/** Lower binary transfer cap for OpenShell workspaces, whose `readFile` caps output at 32 MiB. */
export const OPENSHELL_MAX_BUNDLE_BYTES = 28 * 1024 * 1024;
