// Explicit coverage, exclusion, retention, and bundle-integrity verification policy for workspace autosaves and checkpoints.
//
// Scope & honesty about secrets:
// - Everything outside `repoDir` (workspace git auth stores, harness auth stores, host files) is never inspected or archived.
// - Sensitive filename exclusions apply to untracked files; live Pim tokens (`pimgit_` / `pimgw_`) are scanned across full file contents on untracked, modified tracked, and staged files.
// - Already-committed repository history (git objects reachable from HEAD) is bundled as part of the repository.
// - Excluding a sensitive or gitignored file from S3 upload is NOT consent to delete the user's sole copy: any non-regenerable unbacked local file blocks automatic destruction unless the user explicitly chooses `discardUnsaved: true`.
import { createHash, timingSafeEqual } from "node:crypto";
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
	| "incremental_prerequisite_unverified"
	| "incremental_not_self_contained"
	| "unbacked_local_files"
	| "unbacked_local_refs"
	| "live_token_in_tracked_files"
	| "workspace_busy"
	| "quiesce_unsupported"
	| "git_failed"
	| "bundle_invalid"
	| "transfer_failed"
	| "object_upload_failed"
	| "object_verification_failed"
	| "db_persist_failed"
	| "workspace_mutated"
	| "missing_expected_backup"
	| "teardown_aborted";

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
	| "worktree_mismatch"
	| "index_mismatch";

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

export type AutosaveBundleRefs = {
	head: string;
	worktree: string | null;
	index: string | null;
};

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
	refs?: AutosaveBundleRefs;
	bundleMode: "full" | "incremental";
	prerequisites: string[];
	sha256: string;
	bytes: number;
	dirtyTrackedCount: number;
	stagedCount: number;
	untrackedCount: number;
	excludedSensitivePaths: string[];
	excludedDependencyPaths: string[];
	/** Unbacked local-only paths (excluded sensitive files and non-regenerable gitignored files) that must NOT be silently deleted on cleanup. */
	retainedLocalPaths?: string[];
	/** Strictly tool-regenerable cache/dependency paths omitted from bundles. */
	regenerableCachePaths?: string[];
	ignoredPolicy: "retain_non_regenerable_exclude_caches" | "excluded_by_gitignore";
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

/**
 * Strictly tool-regenerable dependency and build-cache directory/file names that can be recreated by package managers or build tools.
 * Arbitrary `.gitignore` patterns (such as `notes.txt`, `.env`, `local.json`, `scratch/`) are intentionally NOT in this list and are retained fail-closed.
 */
const REGENERABLE_CACHE_SEGMENTS = new Set([
	"node_modules",
	".pnpm-store",
	".venv",
	"venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
	".turbo",
	".parcel-cache",
	".nuxt",
	".vite",
	".gradle",
	".m2",
]);

const REGENERABLE_CACHE_PATTERNS: readonly RegExp[] = [
	/(?:^|\/)\.yarn\/cache(?:\/|$)/,
	/(?:^|\/)\.next\/cache(?:\/|$)/,
	/(?:^|\/)\.eslintcache$/,
	/(?:^|\/)\.DS_Store$/,
	/\.tsbuildinfo$/,
];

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

/** Patterns for Pim's own short-lived sandbox tokens that must never be uploaded to object storage or committed by automated checkpoints. */
export const PIM_TOKEN_PATTERN = /\b(pimgit|pimgw)_[A-Za-z0-9_.-]{16,}/;

export type PathClassification = "include" | "exclude_cache" | "exclude_sensitive" | "exclude_git";

/** Normalizes a git-reported relative path to POSIX segments without leading `./` or trailing `/`. */
export function normalizeRepoPath(p: string): string {
	return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** Whether `rawPath` is strictly a tool-regenerable cache/dependency directory or file (safe to omit without retaining the workspace). */
export function isRegenerableCachePath(rawPath: string): boolean {
	const normalized = normalizeRepoPath(rawPath);
	if (!normalized) return false;
	const segments = normalized.split("/");
	for (const seg of segments) {
		if (REGENERABLE_CACHE_SEGMENTS.has(seg)) return true;
	}
	for (const pat of REGENERABLE_CACHE_PATTERNS) {
		if (pat.test(normalized)) return true;
	}
	return false;
}

/**
 * Classifies an untracked repository-relative path for backup and checkpointing.
 * Sensitive files are never uploaded to S3; they are tracked as retained local paths so automatic destruction fails closed instead of deleting the user's sole copy.
 */
export function classifyUntrackedPath(rawPath: string): PathClassification {
	const normalized = normalizeRepoPath(rawPath);
	if (!normalized) return "exclude_git";
	const segments = normalized.split("/");
	if (segments[0] === ".git" || segments.includes(".git")) return "exclude_git";
	if (segments.length >= 2 && segments[0] === ".config" && segments[1] === "pim") return "exclude_sensitive";
	if (isRegenerableCachePath(normalized)) return "exclude_cache";
	for (const seg of segments) {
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

/** Classifies a gitignored path reported by `git status --ignored=matching`: only strictly regenerable caches are safe to omit on destruction; everything else is retained fail-closed. */
export function classifyIgnoredPath(rawPath: string): "regenerable_cache" | "retain_local" {
	return isRegenerableCachePath(rawPath) ? "regenerable_cache" : "retain_local";
}

const BUNDLE_V2_HEADER = "# v2 git bundle\n";
const BUNDLE_V3_HEADER = "# v3 git bundle\n";
const SHA40 = /^[0-9a-f]{40}$/i;

/** Checks whether `bytes` begins with a valid git bundle v2 or v3 header. */
export function isGitBundleBytes(bytes: Uint8Array): boolean {
	if (bytes.length < BUNDLE_V2_HEADER.length) return false;
	const head = new TextDecoder("latin1").decode(bytes.subarray(0, 16));
	return head === BUNDLE_V2_HEADER || head === BUNDLE_V3_HEADER;
}

export type VerifiedBundleHeader = {
	ok: true;
	version: 2 | 3;
	objectFormat: "sha1" | "sha256";
	refs: Map<string, string>;
	prerequisites: string[];
	packOffset: number;
};

/**
 * Parses and cryptographically verifies a raw git bundle's header, embedded packfile magic/trailer checksum, refs, and prerequisites directly from stored bytes.
 * Catches same-length corruption even on legacy bundles without a DB SHA-256 column, and proves all required snapshot refs and prerequisites are present.
 */
export function verifyGitBundleBytes(
	bytes: Uint8Array,
	expected?: {
		headSha?: string | null;
		worktreeSha?: string | null;
		indexSha?: string | null;
		headRef?: string | null;
		worktreeRef?: string | null;
		indexRef?: string | null;
		prerequisites?: readonly string[];
	},
): VerifiedBundleHeader | { ok: false; error: string } {
	if (!isGitBundleBytes(bytes)) return { ok: false, error: "Payload does not begin with a valid git bundle header" };
	const version: 2 | 3 = bytes[3] === 0x33 ? 3 : 2;
	// Find the blank line (`\n\n`) terminating the plaintext bundle header.
	let sep = -1;
	const limit = Math.min(bytes.length - 1, 256 * 1024);
	for (let i = 15; i < limit; i++) {
		if (bytes[i] === 0x0a && bytes[i + 1] === 0x0a) {
			sep = i;
			break;
		}
	}
	if (sep < 0) return { ok: false, error: "Git bundle header terminator not found" };
	const packOffset = sep + 2;
	const headerLines = new TextDecoder("latin1").decode(bytes.subarray(0, sep)).split("\n");
	let objectFormat: "sha1" | "sha256" = "sha1";
	const prerequisites: string[] = [];
	const refs = new Map<string, string>();
	for (const line of headerLines.slice(1)) {
		if (!line) continue;
		if (line.startsWith("@")) {
			if (line === "@object-format=sha256") objectFormat = "sha256";
			continue;
		}
		if (line.startsWith("-")) {
			const prereq = line.slice(1).split(/\s+/)[0] ?? "";
			if (!SHA40.test(prereq) && !(objectFormat === "sha256" && /^[0-9a-f]{64}$/i.test(prereq))) {
				return { ok: false, error: `Malformed prerequisite in bundle header: ${line.slice(0, 60)}` };
			}
			prerequisites.push(prereq.toLowerCase());
			continue;
		}
		const sp = line.indexOf(" ");
		if (sp <= 0) return { ok: false, error: `Malformed ref line in bundle header: ${line.slice(0, 60)}` };
		const sha = line.slice(0, sp).toLowerCase();
		const ref = line.slice(sp + 1);
		if (!SHA40.test(sha) && !(objectFormat === "sha256" && /^[0-9a-f]{64}$/i.test(sha))) {
			return { ok: false, error: `Malformed object id in bundle header: ${sha.slice(0, 60)}` };
		}
		refs.set(ref, sha);
	}
	if (refs.size === 0) return { ok: false, error: "Git bundle header contains no refs" };

	// Verify embedded packfile magic ("PACK", version 2 or 3) and trailing pack checksum over the full pack payload.
	const pack = bytes.subarray(packOffset);
	const hashLen = objectFormat === "sha256" ? 32 : 20;
	if (pack.length < 12 + hashLen) return { ok: false, error: "Git bundle packfile is truncated" };
	if (pack[0] !== 0x50 || pack[1] !== 0x41 || pack[2] !== 0x43 || pack[3] !== 0x4b) {
		return { ok: false, error: "Git bundle packfile magic header is invalid" };
	}
	const packVersion = (pack[4]! << 24) | (pack[5]! << 16) | (pack[6]! << 8) | pack[7]!;
	if (packVersion !== 2 && packVersion !== 3) {
		return { ok: false, error: `Unsupported git packfile version ${packVersion}` };
	}
	const packBody = pack.subarray(0, pack.length - hashLen);
	const trailer = pack.subarray(pack.length - hashLen);
	const computed = createHash(objectFormat).update(packBody).digest();
	if (computed.length !== trailer.length || !timingSafeEqual(computed, trailer)) {
		return { ok: false, error: "Git bundle packfile checksum mismatch (corrupted pack bytes)" };
	}

	// Verify expected snapshot refs, SHAs, and prerequisites if requested.
	if (expected) {
		const checkRef = (wantSha: string | null | undefined, wantRef: string | null | undefined, fallbackRef?: string) => {
			if (!wantSha) return null;
			const target = wantSha.toLowerCase();
			if (wantRef && refs.get(wantRef) === target) return null;
			if (fallbackRef && refs.get(fallbackRef) === target) return null;
			if (!wantRef && [...refs.values()].includes(target)) return null;
			return `Bundle missing expected ${wantRef ?? fallbackRef ?? "ref"} for ${target.slice(0, 12)}`;
		};
		if (expected.worktreeSha) {
			const err = checkRef(expected.worktreeSha, expected.worktreeRef ?? "refs/pim-autosave/worktree");
			if (err) return { ok: false, error: err };
		}
		if (expected.indexSha) {
			const err = checkRef(expected.indexSha, expected.indexRef ?? "refs/pim-autosave/index");
			if (err) return { ok: false, error: err };
		}
		// For incremental bundles where HEAD === baseSha and only dirty worktree/index changed, HEAD is a prerequisite rather than a bundle head ref.
		if (expected.headSha) {
			const target = expected.headSha.toLowerCase();
			const headAsPrereq = prerequisites.includes(target) && Boolean(expected.worktreeSha || expected.indexSha);
			if (!headAsPrereq) {
				const err = checkRef(target, expected.headRef ?? "HEAD", "HEAD");
				if (err) return { ok: false, error: err };
			}
		}
		if (expected.prerequisites) {
			const wantPrereqs = [...expected.prerequisites].map((p) => p.toLowerCase()).sort();
			const gotPrereqs = [...prerequisites].sort();
			if (wantPrereqs.length !== gotPrereqs.length || wantPrereqs.some((p, i) => p !== gotPrereqs[i])) {
				return { ok: false, error: `Bundle prerequisites [${gotPrereqs.join(",")}] do not match expected [${wantPrereqs.join(",")}]` };
			}
		}
	}

	return { ok: true, version, objectFormat, refs, prerequisites, packOffset };
}

/** Maximum size of a single untracked file snapshotted into an autosave bundle (20 MiB). Larger untracked files fail closed so the workspace is retained rather than silently dropping them. */
export const MAX_SNAPSHOT_FILE_BYTES = 20 * 1024 * 1024;
/** Maximum combined size of untracked files snapshotted into an autosave bundle (40 MiB). */
export const MAX_SNAPSHOT_UNTRACKED_BYTES = 40 * 1024 * 1024;
/** Maximum bundle size transferred via workspace binary file APIs before falling back to incremental or failing closed (48 MiB, safely under agentd's 64 MiB PUT limit). */
export const DEFAULT_MAX_BUNDLE_BYTES = 48 * 1024 * 1024;
/** Lower binary transfer cap for OpenShell workspaces, whose `readFile` caps output at 32 MiB. */
export const OPENSHELL_MAX_BUNDLE_BYTES = 28 * 1024 * 1024;
