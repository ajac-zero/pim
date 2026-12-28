// What a thread's checkout holds that nothing else does: its commits, its staged index, and the work its agent left uncommitted.
// Checkpoints commit finished work on the thread's branch and keep its diff from the base; durable autosaves capture commits, staged index state, and eligible dirty tracked/untracked source work using binary file transfer, full read-back cryptographic verification, and fail-closed retention of unbacked local files.
import { createHash, randomBytes } from "node:crypto";
import { workspaceRoot } from "@pim/coding/workspace/types";
import { resolveComputeForHandle, type ComputeHandle, type ComputeProvider } from "./compute";
import { type Queryable, type Row } from "./db";
import { type ForgeStore, type ThreadRow } from "./store";
import { parseWorktreeListPorcelain, repoDirOf, resolveWorkspaceGitDir, siblingBareWorktreeBranches } from "./git-checkout";
import {
	AutosaveError,
	type AutosaveBundleRefs,
	type AutosaveErrorCode,
	type AutosaveManifest,
	type AutosaveRestorePlan,
	DEFAULT_MAX_BUNDLE_BYTES,
	MAX_SNAPSHOT_FILE_BYTES,
	MAX_SNAPSHOT_UNTRACKED_BYTES,
	OPENSHELL_MAX_BUNDLE_BYTES,
	PIM_TOKEN_PATTERN,
	RestoreError,
	type RestoreErrorCode,
	type RestoreForensics,
	classifyIgnoredPath,
	classifyUntrackedPath,
	isGitBundleBytes,
	normalizeRepoPath,
	verifyGitBundleBytes,
} from "./autosave-policy";

export { AutosaveError, RestoreError };
export type { AutosaveBundleRefs, AutosaveErrorCode, AutosaveManifest, AutosaveRestorePlan, RestoreErrorCode, RestoreForensics };

/** The most of a diff that is kept and shown: 256 KiB, as v1 kept. */
export const MAX_DIFF_CHARS = 256 * 1024;

export type CheckpointDeps = {
	db: Queryable;
	compute: ComputeProvider;
	/** Where the checkout is in the sandbox; `repo` under the workspace's root (`/workspace/repo` unless a provider gives it another root) unless given. */
	repoDir?: string;
	/** Authorizes inspection and backup operations on a workspace frozen via `compute.quiesce`. */
	quiesceToken?: string;
};
export type Checkpoint = { seq: number; sha: string; message: string };

export type AutosaveObjects = {
	put(key: string, body: Uint8Array, o: { contentType: string }): Promise<unknown>;
	head?(key: string): Promise<{ size: number; etag?: string } | null>;
	get?(key: string): Promise<{ body: Uint8Array; metadata?: { size?: number } } | null>;
};

export type AutosaveDeps = CheckpointDeps & {
	objects: AutosaveObjects;
	/** Override the maximum binary bundle transfer size in bytes (primarily for tests). */
	maxBundleBytes?: number;
	/** Override the single untracked file size limit in bytes (primarily for tests). */
	maxSnapshotFileBytes?: number;
	/** Override the total untracked size limit in bytes (primarily for tests). */
	maxSnapshotUntrackedBytes?: number;
	/** Optional clock for deterministic manifest timestamps. */
	clock?: () => number;
};

export type AutosaveOptions = {
	/** When true (pre-destroy gates such as reap/archive/teardown), fails closed if any non-regenerable local file is excluded/ignored and not durably covered. */
	forDestroy?: boolean;
	/** Run the final DB metadata upsert inside the caller's fenced transaction (so a worker that lost its lease cannot persist stale metadata). */
	persist?: (write: (q: Queryable) => Promise<void>) => Promise<void>;
	/** Optional hook invoked after staging/uploading and before the final fingerprint check (used in tests to inject concurrent mutation races). */
	beforeFinalize?: () => Promise<void>;
};

export type AutosaveOutcome =
	| { status: "empty" | "clean_at_base"; fingerprint: string; retainedLocalPaths: string[] }
	| {
			status: "saved" | "already_saved";
			objectKey: string;
			headSha: string;
			worktreeSha: string | null;
			worktreeTree: string | null;
			indexSha: string | null;
			indexTree: string | null;
			bytes: number;
			sha256: string;
			fingerprint: string;
			manifest: AutosaveManifest;
			retainedLocalPaths: string[];
	  };

const IDENTITY = ["-c", "user.name=Pim", "-c", "user.email=coding@pim.invalid"];
const SHA40 = /^[0-9a-f]{40}$/i;
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Directory guaranteed to exist inside the workspace even before `repoDir` is created. */
const parentCwd = (repoDir: string) => (repoDir === "." || !repoDir.includes("/") ? "." : repoDir.slice(0, repoDir.lastIndexOf("/")) || "/");

export const gitIn = async (d: CheckpointDeps, handle: ComputeHandle, args: readonly string[], timeoutMs = 120_000, extra?: { env?: Record<string, string>; stdin?: string }) =>
	d.compute.exec(handle, ["git", ...IDENTITY, ...args], {
		cwd: await repoDirOf(d.compute, handle, d.repoDir),
		timeoutMs,
		...(extra?.env ? { env: extra.env } : {}),
		...(extra?.stdin !== undefined ? { stdin: extra.stdin } : {}),
		...(d.quiesceToken ? { quiesceToken: d.quiesceToken } : {}),
	});

/** The diff of `from` to `to` (or to the work tree when `to` is null), cut at the limit. */
export async function makeDiff(d: CheckpointDeps, handle: ComputeHandle, from: string, to: string | null): Promise<{ diff: string; truncated: boolean } | null> {
	const r = await gitIn(d, handle, ["diff", from, ...(to ? [to] : [])]);
	if (r.code !== 0) return null;
	return { diff: r.stdout.slice(0, MAX_DIFF_CHARS), truncated: r.stdout.length > MAX_DIFF_CHARS };
}

/** Keeps a diff of the thread's work from `since` to `head`: what `Forge.diff` answers once the sandbox is gone. */
export async function keepDiff(db: Queryable, threadId: string, d: { since: string | null; head: string | null; diff: string; truncated: boolean; source?: "workspace" | "orb"; unpushedOrb?: boolean }): Promise<void> {
	await db.query("insert into pim_forge.forge_diffs (thread_id, seq, source, unpushed_orb, diff, files) select $1, coalesce(max(seq), 0) + 1, $2, $3, $4, $5 from pim_forge.forge_diffs where thread_id = $1", [
		threadId,
		d.source ?? "workspace",
		d.unpushedOrb ?? false,
		d.diff,
		JSON.stringify({ since: d.since, head: d.head, truncated: d.truncated }),
	]);
}

/**
 * The commit the thread started from, found when it wasn't recorded (the clone's branch point on the host's default branch) and kept. Null when the checkout can't say.
 */
export async function ensureBase(d: CheckpointDeps, store: ForgeStore, t: ThreadRow): Promise<ThreadRow> {
	if (t.baseSha || !t.workspaceRef) return t;
	const r = await gitIn(d, t.workspaceRef, ["merge-base", "HEAD", "origin/HEAD"]);
	const sha = r.code === 0 ? r.stdout.trim() : "";
	if (!sha || !SHA40.test(sha)) return t;
	await store.locked(t.threadId, (q) => store.patch(q, t.threadId, { base_sha: sha }));
	return { ...t, baseSha: sha };
}

/** The newest checkpoint of a thread. */
export async function latestCheckpoint(db: Queryable, threadId: string): Promise<Checkpoint | null> {
	const r = (await db.query<Row>("select seq, sha, label from pim_forge.forge_checkpoints where thread_id = $1 order by seq desc limit 1", [threadId])).rows[0];
	return r ? { seq: Number(r.seq), sha: r.sha, message: r.label ?? "" } : null;
}

type ParsedStatus = {
	stagedPaths: string[];
	unstagedTrackedPaths: string[];
	untrackedIncluded: string[];
	excludedSensitivePaths: string[];
	regenerableCachePaths: string[];
	retainedIgnoredPaths: string[];
	unmergedPaths: string[];
};

/** Parses `git status --porcelain=v1 -z --untracked-files=all --ignored=matching` into tracked, staged, untracked, ignored, unmerged, and excluded lists. */
export function parsePorcelainZ(stdout: string): ParsedStatus {
	const staged = new Set<string>();
	const unstaged = new Set<string>();
	const untrackedIncluded: string[] = [];
	const excludedSensitivePaths: string[] = [];
	const regenerableCachePaths: string[] = [];
	const retainedIgnoredPaths: string[] = [];
	const unmergedPaths: string[] = [];
	const tokens = stdout.split("\0");
	for (let i = 0; i < tokens.length; i++) {
		const entry = tokens[i]!;
		if (entry.length < 4) continue;
		const x = entry[0]!;
		const y = entry[1]!;
		const path = entry.slice(3);
		// Porcelain v1 -z emits a second NUL-delimited path (the source path) for renames and copies.
		if (x === "R" || x === "C" || y === "R" || y === "C") {
			const orig = tokens[++i];
			if (orig) staged.add(orig);
		}
		if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) {
			unmergedPaths.push(path);
			continue;
		}
		if (x === "?" && y === "?") {
			const kind = classifyUntrackedPath(path);
			if (kind === "include") untrackedIncluded.push(path);
			else if (kind === "exclude_sensitive") excludedSensitivePaths.push(normalizeRepoPath(path));
			else if (kind === "exclude_cache") regenerableCachePaths.push(normalizeRepoPath(path));
			continue;
		}
		if (x === "!" && y === "!") {
			const norm = normalizeRepoPath(path);
			if (!norm || norm === ".git" || norm.startsWith(".git/")) continue;
			if (classifyIgnoredPath(norm) === "regenerable_cache") regenerableCachePaths.push(norm);
			else retainedIgnoredPaths.push(norm);
			continue;
		}
		if (x !== " ") staged.add(path);
		if (y !== " ") unstaged.add(path);
	}
	return {
		stagedPaths: [...staged].sort(),
		unstagedTrackedPaths: [...unstaged].sort(),
		untrackedIncluded: untrackedIncluded.sort(),
		excludedSensitivePaths: [...new Set(excludedSensitivePaths)].sort(),
		regenerableCachePaths: [...new Set(regenerableCachePaths)].sort(),
		retainedIgnoredPaths: [...new Set(retainedIgnoredPaths)].sort(),
		unmergedPaths: [...new Set(unmergedPaths)].sort(),
	};
}

/**
 * Node helper run inside the repository to compute full-content SHA-256 hashes (immune to mtime preservation or stat-cache staleness) and full-file streaming Pim-token scans (no 1 MiB truncation) across tracked, staged, and untracked files.
 * Reads JSON from stdin and writes compact metadata JSON to stdout.
 */
const INSPECT_FILES_NODE = `
const fs = require("node:fs");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  const input = JSON.parse(raw || "{}");
  const tracked = Array.isArray(input.tracked) ? input.tracked : [];
  const staged = Array.isArray(input.staged) ? input.staged : [];
  const untracked = Array.isArray(input.untracked) ? input.untracked : [];
  const maxFile = Number(input.maxFileBytes || 20 * 1024 * 1024);
  const maxTotal = Number(input.maxTotalBytes || 40 * 1024 * 1024);
  const tokenRe = new RegExp(input.tokenPattern || "\\\\b(pimgit|pimgw)_[A-Za-z0-9_.-]{16,}");
  const h = crypto.createHash("sha256");
  const safeUntracked = [];
  const tokenSensitive = [];
  const trackedTokenSensitive = [];
  let totalBytes = 0;
  const finish = (problem) => {
    process.stdout.write(JSON.stringify({ fingerprint: h.digest("hex"), safeUntracked, tokenSensitive, trackedTokenSensitive, totalBytes, problem: problem || null }));
    process.exit(0);
  };
  const hashAndScanFile = (p) => {
    const fh = crypto.createHash("sha256");
    const fd = fs.openSync(p, "r");
    let hasToken = false;
    let tail = "";
    const buf = Buffer.allocUnsafe(256 * 1024);
    try {
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, null);
        if (n <= 0) break;
        const slice = buf.subarray(0, n);
        fh.update(slice);
        if (!hasToken) {
          const text = tail + slice.toString("latin1");
          if (tokenRe.test(text)) hasToken = true;
          else tail = text.length > 256 ? text.slice(-256) : text;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    return { sha256: fh.digest("hex"), hasToken };
  };
  for (const p of tracked) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) {
      if (e && e.code === "ENOENT") { h.update("T:" + p + ":deleted\\0"); continue; }
      return finish({ kind: "unreadable", path: p, detail: String(e.message || e) });
    }
    if (st.isFIFO() || st.isSocket() || st.isBlockDevice() || st.isCharacterDevice()) {
      return finish({ kind: "unsafe_file_type", path: p, detail: "special file in tracked path" });
    }
    if (st.isSymbolicLink()) {
      h.update("T:" + p + ":link:" + fs.readlinkSync(p) + "\\0");
    } else if (st.isFile()) {
      let info;
      try { info = hashAndScanFile(p); } catch (e) {
        return finish({ kind: "unreadable", path: p, detail: String(e.message || e) });
      }
      if (info.hasToken) trackedTokenSensitive.push(p);
      h.update("T:" + p + ":file:" + st.size + ":" + (st.mode & 0o7777) + ":" + info.sha256 + "\\0");
    } else if (st.isDirectory()) {
      h.update("T:" + p + ":dir\\0");
    }
  }
  // Also scan staged blobs in the index (catches a live Pim token staged in the index even if edited out of the working tree).
  for (const p of staged) {
    try {
      const blob = execFileSync("git", ["cat-file", "blob", ":" + p], { maxBuffer: 50 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
      const blobHash = crypto.createHash("sha256").update(blob).digest("hex");
      h.update("S:" + p + ":" + blob.length + ":" + blobHash + "\\0");
      if (tokenRe.test(blob.toString("latin1"))) trackedTokenSensitive.push(p);
    } catch {
      h.update("S:" + p + ":absent\\0");
    }
  }
  for (const p of untracked) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) {
      if (e && e.code === "ENOENT") continue;
      return finish({ kind: "unreadable", path: p, detail: String(e.message || e) });
    }
    if (st.isDirectory()) {
      return finish({ kind: "nested_git_repo", path: p, detail: "untracked directory (nested git repository)" });
    }
    if (st.isFIFO() || st.isSocket() || st.isBlockDevice() || st.isCharacterDevice()) {
      return finish({ kind: "unsafe_file_type", path: p, detail: "special file cannot be snapshotted" });
    }
    if (st.isSymbolicLink()) {
      h.update("U:" + p + ":link:" + fs.readlinkSync(p) + "\\0");
      safeUntracked.push(p);
      continue;
    }
    if (!st.isFile()) {
      return finish({ kind: "unsafe_file_type", path: p, detail: "unsupported file type" });
    }
    if (st.size > maxFile) {
      return finish({ kind: "untracked_too_large", path: p, detail: "untracked file is " + st.size + " bytes (limit " + maxFile + ")" });
    }
    let info;
    try { info = hashAndScanFile(p); } catch (e) {
      return finish({ kind: "unreadable", path: p, detail: String(e.message || e) });
    }
    if (info.hasToken) {
      tokenSensitive.push(p);
      continue;
    }
    totalBytes += st.size;
    if (totalBytes > maxTotal) {
      return finish({ kind: "untracked_too_large", path: p, detail: "total untracked size " + totalBytes + " bytes exceeds limit " + maxTotal });
    }
    h.update("U:" + p + ":file:" + st.size + ":" + (st.mode & 0o7777) + ":" + info.sha256 + "\\0");
    safeUntracked.push(p);
  }
  finish(null);
});
`;

/** Checks if `repoDir` exists and has any user entries (returns `"missing" | "empty" | "non_empty"`). Uses `Workspace.list` when available and falls back to POSIX `sh`. */
async function probeRepoDir(d: CheckpointDeps, handle: ComputeHandle, repoDir: string): Promise<"missing" | "empty" | "non_empty"> {
	const exact = resolveComputeForHandle(d.compute, handle);
	if (exact?.workspace) {
		try {
			const ws = await exact.workspace(handle, d.quiesceToken ? { quiesceToken: d.quiesceToken } : undefined);
			if (typeof ws.list === "function") {
				try {
					const entries = await ws.list(repoDir);
					return entries.length === 0 ? "empty" : "non_empty";
				} catch (error) {
					const msg = String(error instanceof Error ? error.message : error);
					if (/no such file|not_found|not found|ENOENT/i.test(msg)) return "missing";
					if (/not a directory|not_a_directory|ENOTDIR/i.test(msg)) return "non_empty";
				}
			}
		} catch {
			// Fall through to shell probe.
		}
	}
	const r = await d.compute.exec(
		handle,
		["sh", "-c", 'if [ ! -e "$1" ]; then printf missing; elif [ -d "$1" ] && [ -z "$(ls -A "$1" 2>/dev/null)" ]; then printf empty; else printf non_empty; fi', "pim-probe", repoDir],
		{ cwd: parentCwd(repoDir), timeoutMs: 30_000, ...(d.quiesceToken ? { quiesceToken: d.quiesceToken } : {}) },
	);
	if (r.code !== 0) throw new AutosaveError("workspace_unavailable", `Couldn't inspect workspace directory ${repoDir}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
	const state = r.stdout.trim();
	if (state === "missing" || state === "empty" || state === "non_empty") return state;
	throw new AutosaveError("workspace_unavailable", `Unexpected workspace probe output: ${state.slice(0, 100)}`);
}

export type GitWorkspaceInspection =
	| { kind: "empty"; fingerprint: string; retainedLocalPaths: string[]; unbackedLocalRefs: string[] }
	| {
			kind: "git";
			repoDir: string;
			gitDir: string;
			headSha: string;
			headTree: string;
			realIndexTree: string;
			worktreeTree: string | null;
			branch: string | null;
			baseSha: string | null;
			stagedPaths: string[];
			unstagedTrackedPaths: string[];
			safeUntracked: string[];
			excludedSensitivePaths: string[];
			regenerableCachePaths: string[];
			retainedIgnoredPaths: string[];
			retainedLocalPaths: string[];
			unbackedLocalRefs: string[];
			trackedTokenSensitive: string[];
			hasDirtyWork: boolean;
			fingerprint: string;
	  };

/** Checks git internal state for locks, mid-flight merge/rebase/cherry-pick/bisect, linked worktrees, and dirty submodules. */
async function checkGitSafety(d: CheckpointDeps, handle: ComputeHandle, repoDir: string, gitDir: string): Promise<void> {
	const check = await d.compute.exec(
		handle,
		[
			"sh",
			"-c",
			'g="$1"; if [ -e "$g/index.lock" ]; then printf index.lock; exit 0; fi; for f in MERGE_HEAD REBASE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_START rebase-merge rebase-apply; do if [ -e "$g/$f" ]; then printf "%s" "$f"; exit 0; fi; done; printf ok',
			"pim-git-check",
			gitDir,
		],
		{ cwd: repoDir, timeoutMs: 30_000, ...(d.quiesceToken ? { quiesceToken: d.quiesceToken } : {}) },
	);
	if (check.code !== 0) throw new AutosaveError("git_failed", `Couldn't inspect git state: ${(check.stderr || check.stdout).trim().slice(0, 200)}`);
	const marker = check.stdout.trim();
	if (marker === "index.lock") throw new AutosaveError("git_index_locked", "Repository has an active .git/index.lock; retaining workspace to retry backup", true);
	if (marker !== "ok") throw new AutosaveError("git_operation_in_progress", `Repository has an in-progress git operation (${marker}); retaining workspace rather than discarding state`, false);

	const wt = await gitIn(d, handle, ["worktree", "list", "--porcelain"], 30_000);
	if (wt.code !== 0) throw new AutosaveError("git_failed", `Couldn't list git worktrees: ${(wt.stderr || wt.stdout).trim().slice(0, 200)}`);
	const parsedWt = parseWorktreeListPorcelain(wt.stdout);
	if (parsedWt.isBarePrimary && handle.provider.startsWith("outpost:")) {
		// Personal Outpost threads share a Pim-owned bare mirror; sibling worktrees belong to other independent threads,
		// so only a secondary worktree nested inside this thread's own checkout triggers `linked_worktrees_present`.
		const topRes = await gitIn(d, handle, ["rev-parse", "--show-toplevel"], 15_000);
		const topLevel = topRes.code === 0 ? topRes.stdout.trim().replace(/\/+$/, "") : "";
		const nested = topLevel
			? parsedWt.entries.filter((entry) => !entry.bare && entry.path.replace(/\/+$/, "").startsWith(`${topLevel}/`))
			: [];
		if (nested.length > 0) {
			throw new AutosaveError("linked_worktrees_present", `Repository has ${nested.length} nested linked git worktree(s); retaining workspace rather than discarding secondary worktrees`, false);
		}
	} else {
		const worktreeCount = parsedWt.entries.length;
		if (worktreeCount > 1) throw new AutosaveError("linked_worktrees_present", `Repository has ${worktreeCount} linked git worktrees; retaining workspace rather than discarding secondary worktrees`, false);
	}

	const subCheck = await d.compute.exec(handle, ["test", "-f", ".gitmodules"], { cwd: repoDir, timeoutMs: 15_000, ...(d.quiesceToken ? { quiesceToken: d.quiesceToken } : {}) });
	if (subCheck.code === 0) {
		const sub = await gitIn(d, handle, ["submodule", "status", "--recursive"], 60_000);
		if (sub.code !== 0) throw new AutosaveError("dirty_submodules_present", `Couldn't verify git submodules: ${(sub.stderr || sub.stdout).trim().slice(0, 200)}`);
		const dirtySub = sub.stdout
			.split("\n")
			.map((l) => l.trimEnd())
			.find((l) => l.startsWith("+") || l.startsWith("U"));
		if (dirtySub) throw new AutosaveError("dirty_submodules_present", `Repository has modified or conflicted submodule (${dirtySub.slice(0, 120)}); retaining workspace`, false);
	}
}

/**
 * Computes the exact working-tree git tree hash using a fresh temporary `GIT_INDEX_FILE` inside `stageDir`.
 * Because a fresh index has zero stat-cache entries, `git add -u` hashes actual file bytes from disk (catching same-size / preserved-mtime edits that `.git/index` stat caches could hide).
 */
async function computeFreshWorktreeTree(
	d: CheckpointDeps,
	handle: ComputeHandle,
	baseTree: string,
	safeUntracked: readonly string[],
	tmpIndexPath: string,
): Promise<string> {
	const env = { GIT_INDEX_FILE: tmpIndexPath };
	const readBase = await gitIn(d, handle, ["read-tree", baseTree], 60_000, { env });
	if (readBase.code !== 0) throw new AutosaveError("git_failed", `Couldn't seed temporary snapshot index: ${(readBase.stderr || readBase.stdout).trim().slice(0, 200)}`);
	const addTracked = await gitIn(d, handle, ["add", "-u"], 120_000, { env });
	if (addTracked.code !== 0) throw new AutosaveError("git_failed", `Couldn't stage tracked edits into snapshot index: ${(addTracked.stderr || addTracked.stdout).trim().slice(0, 200)}`);
	if (safeUntracked.length > 0) {
		const addUntracked = await gitIn(d, handle, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], 120_000, { env, stdin: `${safeUntracked.join("\0")}\0` });
		if (addUntracked.code !== 0) throw new AutosaveError("git_failed", `Couldn't stage untracked files into snapshot index: ${(addUntracked.stderr || addUntracked.stdout).trim().slice(0, 200)}`);
	}
	const wt = await gitIn(d, handle, ["write-tree"], 60_000, { env });
	const tree = wt.code === 0 ? wt.stdout.trim() : "";
	if (!SHA40.test(tree)) throw new AutosaveError("git_failed", `Couldn't write snapshot tree: ${(wt.stderr || wt.stdout).trim().slice(0, 200)}`);
	return tree;
}

/**
 * Inspects a workspace checkout thoroughly without mutating git history, `.git/index`, or working tree.
 * Hashes actual file contents, exact index tree, and fresh content-derived working tree (immune to mtime preservation or stat-cache staleness), and discovers both untracked sensitive files and non-regenerable gitignored files.
 */
export async function inspectWorkspaceState(
	d: CheckpointDeps & { maxSnapshotFileBytes?: number; maxSnapshotUntrackedBytes?: number },
	handle: ComputeHandle,
	t: Pick<ThreadRow, "threadId" | "baseSha"> & { ref?: string | null },
): Promise<GitWorkspaceInspection> {
	const repoDir = await repoDirOf(d.compute, handle, d.repoDir);
	const dirState = await probeRepoDir(d, handle, repoDir);
	if (dirState === "missing" || dirState === "empty") {
		return { kind: "empty", fingerprint: `empty:${dirState}`, retainedLocalPaths: [], unbackedLocalRefs: [] };
	}
	const inside = await gitIn(d, handle, ["rev-parse", "--is-inside-work-tree"], 30_000);
	if (inside.code !== 0 || inside.stdout.trim() !== "true") {
		throw new AutosaveError("non_git_workspace", `Workspace directory ${repoDir} has files without a valid git repository; retaining workspace rather than deleting unsnapshottable files`, false);
	}
	const gitDirRes = await gitIn(d, handle, ["rev-parse", "--git-dir"], 30_000);
	const exact = resolveComputeForHandle(d.compute, handle);
	const ws = exact?.workspace ? await exact.workspace(handle, d.quiesceToken ? { quiesceToken: d.quiesceToken } : undefined).catch(() => null) : null;
	const gitDir = gitDirRes.code === 0 ? await resolveWorkspaceGitDir(ws, workspaceRoot(ws), repoDir, gitDirRes.stdout) : "";
	if (!gitDir) throw new AutosaveError("git_failed", `Couldn't locate git directory: ${(gitDirRes.stderr || gitDirRes.stdout).trim().slice(0, 200)}`);

	await checkGitSafety(d, handle, repoDir, gitDir);

	const headRes = await gitIn(d, handle, ["rev-parse", "--verify", "HEAD"], 30_000);
	const headSha = headRes.code === 0 ? headRes.stdout.trim() : "";
	if (!SHA40.test(headSha)) throw new AutosaveError("git_failed", `Couldn't resolve HEAD commit: ${(headRes.stderr || headRes.stdout).trim().slice(0, 200)}`);

	const headTreeRes = await gitIn(d, handle, ["rev-parse", "--verify", "HEAD^{tree}"], 30_000);
	const headTree = headTreeRes.code === 0 ? headTreeRes.stdout.trim() : "";
	if (!SHA40.test(headTree)) throw new AutosaveError("git_failed", `Couldn't resolve HEAD tree: ${(headTreeRes.stderr || headTreeRes.stdout).trim().slice(0, 200)}`);

	const branchRes = await gitIn(d, handle, ["symbolic-ref", "--short", "-q", "HEAD"], 30_000);
	const branch = branchRes.code === 0 ? branchRes.stdout.trim() || null : null;

	// Read exact cryptographic tree of the real `.git/index` (catches staged content changes even with identical XY status letters).
	const realIndexRes = await gitIn(d, handle, ["write-tree"], 60_000);
	const realIndexTree = realIndexRes.code === 0 ? realIndexRes.stdout.trim() : "";
	if (!SHA40.test(realIndexTree)) throw new AutosaveError("git_failed", `Couldn't read git index tree: ${(realIndexRes.stderr || realIndexRes.stdout).trim().slice(0, 200)}`);

	const statusRes = await gitIn(d, handle, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"], 60_000);
	if (statusRes.code !== 0) throw new AutosaveError("git_failed", `git status failed: ${(statusRes.stderr || statusRes.stdout).trim().slice(0, 200)}`);
	const parsed = parsePorcelainZ(statusRes.stdout);
	if (parsed.unmergedPaths.length > 0) {
		throw new AutosaveError("git_operation_in_progress", `Repository has unmerged conflict paths (${parsed.unmergedPaths.slice(0, 3).join(", ")}); retaining workspace`, false);
	}

	const trackedDirty = [...new Set([...parsed.stagedPaths, ...parsed.unstagedTrackedPaths])].sort();
	let safeUntracked: string[] = [];
	const excludedSensitivePaths = [...parsed.excludedSensitivePaths];
	let trackedTokenSensitive: string[] = [];
	let filesFingerprint = "clean";
	if (trackedDirty.length > 0 || parsed.untrackedIncluded.length > 0) {
		const payload = JSON.stringify({
			tracked: trackedDirty,
			staged: parsed.stagedPaths,
			untracked: parsed.untrackedIncluded,
			maxFileBytes: d.maxSnapshotFileBytes ?? MAX_SNAPSHOT_FILE_BYTES,
			maxTotalBytes: d.maxSnapshotUntrackedBytes ?? MAX_SNAPSHOT_UNTRACKED_BYTES,
			tokenPattern: PIM_TOKEN_PATTERN.source,
		});
		const inspected = await d.compute.exec(handle, ["node", "-e", INSPECT_FILES_NODE], { cwd: repoDir, timeoutMs: 120_000, stdin: payload, ...(d.quiesceToken ? { quiesceToken: d.quiesceToken } : {}) });
		if (inspected.code !== 0) throw new AutosaveError("git_failed", `Couldn't inspect workspace files: ${(inspected.stderr || inspected.stdout).trim().slice(0, 200)}`);
		let result: { fingerprint: string; safeUntracked: string[]; tokenSensitive: string[]; trackedTokenSensitive: string[]; totalBytes: number; problem: { kind: string; path: string; detail: string } | null };
		try {
			result = JSON.parse(inspected.stdout);
		} catch {
			throw new AutosaveError("git_failed", "Malformed file inspection output from workspace");
		}
		if (result.problem) {
			const code: AutosaveErrorCode =
				result.problem.kind === "nested_git_repo"
					? "nested_git_repo"
					: result.problem.kind === "unsafe_file_type"
						? "unsafe_file_type"
						: result.problem.kind === "untracked_too_large"
							? "untracked_too_large"
							: "git_failed";
			throw new AutosaveError(code, `Cannot safely snapshot ${result.problem.path}: ${result.problem.detail}`, code === "git_failed");
		}
		safeUntracked = result.safeUntracked;
		for (const p of result.tokenSensitive) excludedSensitivePaths.push(normalizeRepoPath(p));
		trackedTokenSensitive = [...new Set(result.trackedTokenSensitive.map(normalizeRepoPath))].sort();
		filesFingerprint = result.fingerprint;
	}

	// Compute a fresh content-hashed working tree via a temp index (immune to `.git/index` stat-cache blindness for same-size/same-mtime edits).
	const fpStageDir = `${gitDir}/pim-fp-${randomBytes(6).toString("hex")}`;
	let freshWorktreeTree: string;
	const mkFp = await d.compute.exec(handle, ["mkdir", "-p", fpStageDir], { cwd: repoDir, timeoutMs: 30_000, ...(d.quiesceToken ? { quiesceToken: d.quiesceToken } : {}) });
	if (mkFp.code !== 0) throw new AutosaveError("git_failed", `Couldn't create fingerprint staging dir: ${(mkFp.stderr || mkFp.stdout).trim().slice(0, 200)}`);
	try {
		freshWorktreeTree = await computeFreshWorktreeTree(d, handle, realIndexTree, safeUntracked, `${fpStageDir}/fp.index`);
	} finally {
		await d.compute.exec(handle, ["rm", "-rf", fpStageDir], { cwd: repoDir, timeoutMs: 30_000, ...(d.quiesceToken ? { quiesceToken: d.quiesceToken } : {}) }).catch(() => {});
	}

	// If freshWorktreeTree differs from headTree even though `git status` thought the tree was clean (stat-cache hidden same-size/same-mtime edit!), detect those hidden dirty files too.
	const hiddenDirty = freshWorktreeTree !== headTree && trackedDirty.length === 0 && safeUntracked.length === 0;
	if (hiddenDirty) {
		// Re-run token scan on tracked files differing from HEAD^{tree}.
		const diffNames = await gitIn(d, handle, ["diff-tree", "-r", "--name-only", "-z", headTree, freshWorktreeTree], 30_000);
		const changedTracked = diffNames.code === 0 ? diffNames.stdout.split("\0").filter(Boolean) : [];
		if (changedTracked.length > 0) {
			const rescan = await d.compute.exec(handle, ["node", "-e", INSPECT_FILES_NODE], {
				cwd: repoDir,
				timeoutMs: 120_000,
				stdin: JSON.stringify({ tracked: changedTracked, staged: [], untracked: [], maxFileBytes: MAX_SNAPSHOT_FILE_BYTES, maxTotalBytes: MAX_SNAPSHOT_UNTRACKED_BYTES, tokenPattern: PIM_TOKEN_PATTERN.source }),
				...(d.quiesceToken ? { quiesceToken: d.quiesceToken } : {}),
			});
			if (rescan.code === 0) {
				const parsedRescan = JSON.parse(rescan.stdout) as { fingerprint: string; trackedTokenSensitive: string[] };
				filesFingerprint = parsedRescan.fingerprint;
				trackedTokenSensitive = [...new Set([...trackedTokenSensitive, ...parsedRescan.trackedTokenSensitive.map(normalizeRepoPath)])].sort();
			}
		}
	}

	let baseSha = t.baseSha;
	if (!baseSha) {
		const mb = await gitIn(d, handle, ["merge-base", "HEAD", "origin/HEAD"], 30_000);
		if (mb.code === 0 && SHA40.test(mb.stdout.trim())) baseSha = mb.stdout.trim();
	}

	// Inspect ALL local branches, tags, and stash entries so named local work (including annotated or lightweight tags on baseSha and non-baseline side branches) is never silently dropped by a HEAD-only backup.
	// Never equate arbitrary cached `refs/remotes/*` pointers with durable backup of distinct local objects/refs.
	const originHeadSym = await gitIn(d, handle, ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"], 15_000);
	const originDefaultBranch = originHeadSym.code === 0 && originHeadSym.stdout.trim().startsWith("origin/") ? originHeadSym.stdout.trim().slice("origin/".length) : null;
	const wtListRes = await gitIn(d, handle, ["worktree", "list", "--porcelain"], 15_000);
	const topLevelRes = await gitIn(d, handle, ["rev-parse", "--show-toplevel"], 15_000);
	const siblingBranches = wtListRes.code === 0 && topLevelRes.code === 0 ? siblingBareWorktreeBranches(wtListRes.stdout, topLevelRes.stdout.trim()) : new Set<string>();
	const refsRes = await gitIn(d, handle, ["for-each-ref", "--format=%(objecttype)\t%(objectname)\t%(refname)", "refs/heads", "refs/tags", "refs/stash"], 30_000);
	if (refsRes.code !== 0) throw new AutosaveError("git_failed", `Couldn't inspect repository refs: ${(refsRes.stderr || refsRes.stdout).trim().slice(0, 200)}`);
	const localRefEntries: { type: string; ref: string; sha: string }[] = [];
	for (const line of refsRes.stdout.split("\n")) {
		if (!line.trim()) continue;
		const [type, sha, ref] = line.split("\t");
		if (!type || !sha || !ref) continue;
		localRefEntries.push({ type, ref, sha });
	}
	const unbackedLocalRefs: string[] = [];
	const localRefsSnapshot: string[] = [];
	for (const { type, ref, sha } of localRefEntries.sort((a, b) => a.ref.localeCompare(b.ref))) {
		localRefsSnapshot.push(`${ref}=${type}:${sha}`);
		if (ref === "refs/stash") {
			unbackedLocalRefs.push(ref);
			continue;
		}
		if (ref.startsWith("refs/tags/")) {
			// HEAD-only bundles do not archive or restore local tag refs or annotated tag objects (tagger/message/signature), even when pointing at baseSha; conservatively retain all unsupported tags.
			unbackedLocalRefs.push(ref);
			continue;
		}
		if (ref.startsWith("refs/heads/")) {
			const name = ref.slice("refs/heads/".length);
			// The active branch at HEAD is backed up by HEAD + manifest.branch.
			if (name === branch && sha === headSha) continue;
			// Branches checked out in sibling worktrees of a shared bare mirror belong to other independent threads.
			if (siblingBranches.has(name)) continue;
			// The unmodified clone default branch (or thread starting ref) still sitting at the recorded baseSha carries no distinct local user state.
			if (baseSha !== null && sha === baseSha && ((originDefaultBranch !== null && name === originDefaultBranch) || (t.ref && name === t.ref))) continue;
			unbackedLocalRefs.push(ref);
			continue;
		}
	}

	const uniqueSensitive = [...new Set(excludedSensitivePaths)].sort();
	const retainedLocalPaths = [...new Set([...uniqueSensitive, ...parsed.retainedIgnoredPaths])].sort();
	const hasDirtyWork = realIndexTree !== headTree || freshWorktreeTree !== headTree || parsed.stagedPaths.length > 0 || parsed.unstagedTrackedPaths.length > 0 || safeUntracked.length > 0;
	const worktreeTree = hasDirtyWork ? freshWorktreeTree : null;

	const fingerprint = createHash("sha256")
		.update(`${headSha}\0${branch ?? ""}\0${realIndexTree}\0${freshWorktreeTree}\0${filesFingerprint}\0${retainedLocalPaths.join("\0")}\0${localRefsSnapshot.join("\0")}`)
		.digest("hex");

	return {
		kind: "git",
		repoDir,
		gitDir,
		headSha,
		headTree,
		realIndexTree,
		worktreeTree,
		branch,
		baseSha,
		stagedPaths: parsed.stagedPaths,
		unstagedTrackedPaths: parsed.unstagedTrackedPaths,
		safeUntracked,
		excludedSensitivePaths: uniqueSensitive,
		regenerableCachePaths: parsed.regenerableCachePaths,
		retainedIgnoredPaths: parsed.retainedIgnoredPaths,
		retainedLocalPaths,
		unbackedLocalRefs,
		trackedTokenSensitive,
		hasDirtyWork,
		fingerprint,
	};
}

/**
 * Commits whatever changed in the thread's workspace as a checkpoint and keeps its diff from the base.
 * Null when nothing changed, there is no repository to look at, or a modified/staged file contains a live Pim token (refuses to commit live sandbox tokens into git history).
 * Excludes sensitive untracked filenames and regenerable caches when staging untracked files, and refuses to overwrite a newer checkpoint pointer with `baseSha` when the tree is clean at base.
 */
export async function checkpointWorkspace(d: CheckpointDeps, t: ThreadRow, operation: string | null): Promise<Checkpoint | null> {
	const handle = t.workspaceRef as ComputeHandle | null;
	if (!handle) return null;
	const status = await gitIn(d, handle, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
	if (status.code !== 0) return null;
	const parsed = parsePorcelainZ(status.stdout);
	if (parsed.unmergedPaths.length > 0) return null;
	const headResult = await gitIn(d, handle, ["rev-parse", "HEAD"]);
	const head = headResult.stdout.trim();
	if (headResult.code !== 0 || !SHA40.test(head)) return null;

	// Scan tracked dirty, staged, and untracked files so live `pimgit_`/`pimgw_` tokens are never accidentally committed by `git add -u` / checkpoint.
	const trackedDirty = [...new Set([...parsed.stagedPaths, ...parsed.unstagedTrackedPaths])].sort();
	let safeUntracked: string[] = [];
	if (trackedDirty.length > 0 || parsed.untrackedIncluded.length > 0) {
		const repoDir = await repoDirOf(d.compute, handle, d.repoDir);
		const inspected = await d.compute.exec(handle, ["node", "-e", INSPECT_FILES_NODE], {
			cwd: repoDir,
			timeoutMs: 120_000,
			stdin: JSON.stringify({
				tracked: trackedDirty,
				staged: parsed.stagedPaths,
				untracked: parsed.untrackedIncluded,
				maxFileBytes: MAX_SNAPSHOT_FILE_BYTES,
				maxTotalBytes: MAX_SNAPSHOT_UNTRACKED_BYTES,
				tokenPattern: PIM_TOKEN_PATTERN.source,
			}),
		});
		if (inspected.code !== 0) return null;
		const res = JSON.parse(inspected.stdout) as { safeUntracked: string[]; trackedTokenSensitive: string[]; problem: unknown };
		if (res.problem) return null;
		if (res.trackedTokenSensitive.length > 0) return null;
		safeUntracked = res.safeUntracked;
	}

	const dirty = parsed.stagedPaths.length > 0 || parsed.unstagedTrackedPaths.length > 0 || safeUntracked.length > 0;
	const lastCp = await latestCheckpoint(d.db, t.threadId);
	const last = lastCp?.sha ?? t.baseSha;

	// Never overwrite a newer checkpoint pointer with the base commit (e.g. from a fresh base checkout).
	if (!dirty && t.baseSha && head === t.baseSha) return null;
	if (!dirty && (head === last || last === null)) return null;

	const count = Number((await d.db.query<Row>("select count(*) as n from pim_forge.forge_checkpoints where thread_id = $1", [t.threadId])).rows[0]!.n);
	const message = `Checkpoint ${count + 1}${operation ? ` (${operation})` : ""}`;
	if (dirty) {
		const addTracked = await gitIn(d, handle, ["add", "-u"]);
		if (addTracked.code !== 0) return null;
		if (safeUntracked.length > 0) {
			const addUntracked = await gitIn(d, handle, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], 120_000, { stdin: `${safeUntracked.join("\0")}\0` });
			if (addUntracked.code !== 0) return null;
		}
		// Only commit if something was actually staged after exclusions.
		const cached = await gitIn(d, handle, ["diff", "--cached", "--quiet"]);
		if (cached.code === 0) {
			if (head === last || last === null || (t.baseSha && head === t.baseSha)) return null;
		} else {
			const committed = await gitIn(d, handle, ["commit", "--no-verify", "-m", message]);
			if (committed.code !== 0) return null;
		}
	}
	const sha = (await gitIn(d, handle, ["rev-parse", "HEAD"])).stdout.trim();
	if (!SHA40.test(sha)) return null;
	const seq = Number((await d.db.query<Row>("insert into pim_forge.forge_checkpoints (thread_id, seq, sha, label) select $1, coalesce(max(seq), 0) + 1, $2, $3 from pim_forge.forge_checkpoints where thread_id = $1 returning seq", [t.threadId, sha, message])).rows[0]!.seq);
	if (t.baseSha) {
		const made = await makeDiff(d, handle, t.baseSha, sha);
		if (made) await keepDiff(d.db, t.threadId, { since: t.baseSha, head: sha, ...made });
	}
	return { seq, sha, message };
}

/**
 * Full durable read-back verification of a stored autosave object: reads the actual bytes back from object storage, verifies exact byte length, verifies SHA-256 (when recorded), and verifies the git bundle header, packfile SHA-1/SHA-256 checksum, required snapshot refs, and prerequisites.
 * Never trusts `head().size` alone, catching same-length corruption on both fresh uploads and reused/legacy objects.
 */
async function verifyStoredBundleReadBack(
	objects: AutosaveObjects,
	key: string,
	expectedBytes: number,
	expectedSha256: string | null,
	bundleExpect?: Parameters<typeof verifyGitBundleBytes>[1],
): Promise<{ ok: true; bytes: Uint8Array; sha256: string } | { ok: false; error: string }> {
	if (typeof objects.get !== "function") {
		return { ok: false, error: "Object store does not support durable read-back (get) verification" };
	}
	let got: { body: Uint8Array } | null;
	try {
		got = await objects.get(key);
	} catch (error) {
		return { ok: false, error: `Failed to read back stored object ${key}: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (!got) return { ok: false, error: `Stored object ${key} is missing on read-back` };
	if (expectedBytes > 0 && got.body.length !== expectedBytes) {
		return { ok: false, error: `Stored object ${key} size mismatch: expected ${expectedBytes}, got ${got.body.length}` };
	}
	const actualSha256 = createHash("sha256").update(got.body).digest("hex");
	if (expectedSha256 && actualSha256 !== expectedSha256) {
		return { ok: false, error: `Stored object ${key} SHA-256 mismatch: expected ${expectedSha256.slice(0, 16)}, got ${actualSha256.slice(0, 16)}` };
	}
	const bundleCheck = verifyGitBundleBytes(got.body, bundleExpect);
	if (!bundleCheck.ok) {
		return { ok: false, error: `Stored bundle ${key} integrity check failed: ${bundleCheck.error}` };
	}
	return { ok: true, bytes: got.body, sha256: actualSha256 };
}

/**
 * Proves that `baseSha` is currently reachable from an advertised ref on `origin` before allowing an incremental bundle (`^baseSha`) to be trusted for workspace destruction.
 * Prevents deleting a workspace when `baseSha` was only local or was force-pushed/pruned on the remote.
 */
async function verifyRemoteHasPrerequisite(d: CheckpointDeps, handle: ComputeHandle, baseSha: string): Promise<boolean> {
	const remote = await gitIn(d, handle, ["ls-remote", "--heads", "--tags", "origin"], 60_000);
	if (remote.code !== 0) return false;
	const tips = remote.stdout
		.split("\n")
		.map((l) => l.trim().split(/\s+/)[0] ?? "")
		.filter((sha) => SHA40.test(sha));
	if (tips.length === 0) return false;
	if (tips.includes(baseSha)) return true;
	// Check whether any currently advertised remote tip is a known descendant of `baseSha` locally.
	for (const tip of tips) {
		const isAnc = await gitIn(d, handle, ["merge-base", "--is-ancestor", baseSha, tip], 15_000);
		if (isAnc.code === 0) return true;
	}
	return false;
}

/**
 * Creates a verified, binary-transferred git bundle covering commits (`HEAD`), exact staged index state (even when equal to the working tree), and dirty tracked/untracked user source work, uploads it to Objects under a content-addressed key, performs full read-back SHA-256 + bundle header + packfile checksum verification, re-checks content fingerprint against concurrent mutations, and only then persists metadata to PostgreSQL.
 *
 * When `opts.forDestroy` is true, fails closed (`unbacked_local_files`) if any non-regenerable excluded sensitive or gitignored local file exists in the repository, retaining the workspace rather than silently deleting the user's sole copy (while still saving eligible source work).
 */
export async function autosaveWorkspace(d: AutosaveDeps, t: ThreadRow, opts: AutosaveOptions = {}): Promise<AutosaveOutcome> {
	const handle = t.workspaceRef as ComputeHandle | null;
	if (!handle) throw new AutosaveError("workspace_unavailable", "Thread has no workspace handle to back up", false);

	const inspected = await inspectWorkspaceState(d, handle, t);
	const lastCp = await latestCheckpoint(d.db, t.threadId);
	const expectedCheckpointPastBase = lastCp && lastCp.sha !== (inspected.kind === "git" ? inspected.baseSha : t.baseSha) ? lastCp : null;

	if (inspected.kind === "empty") {
		if (expectedCheckpointPastBase) {
			const existing = (await d.db.query<Row>("select head_sha, object_key, bytes, sha256, manifest from pim_forge.forge_autosaves where thread_id = $1", [t.threadId])).rows[0];
			const prevManifest = (existing?.manifest ?? null) as AutosaveManifest | null;
			const check = existing
				? await verifyStoredBundleReadBack(d.objects, existing.object_key as string, Number(existing.bytes), (existing.sha256 as string | null) ?? null, {
						headSha: expectedCheckpointPastBase.sha,
						headRef: prevManifest?.refs?.head ?? "HEAD",
						prerequisites: prevManifest?.prerequisites,
					})
				: { ok: false as const, error: "no autosave row" };
			if (!existing || existing.head_sha !== expectedCheckpointPastBase.sha || !check.ok) {
				throw new AutosaveError("missing_expected_backup", `Workspace directory is empty while prior checkpoint ${expectedCheckpointPastBase.sha.slice(0, 12)} has no verified backup`, false);
			}
		}
		return { status: "empty", fingerprint: inspected.fingerprint, retainedLocalPaths: [] };
	}

	const { headSha, headTree, realIndexTree, worktreeTree, baseSha, branch, hasDirtyWork, gitDir, retainedLocalPaths, unbackedLocalRefs, trackedTokenSensitive } = inspected;

	// Never upload live Pim tokens present in tracked/staged files, and never delete the user's file either.
	if (trackedTokenSensitive.length > 0) {
		throw new AutosaveError(
			"live_token_in_tracked_files",
			`Refusing to archive or discard workspace containing live Pim token in tracked/staged path(s): ${trackedTokenSensitive.slice(0, 5).join(", ")}`,
			false,
		);
	}

	const assertNoUnbackedLocalForDestroy = () => {
		if (opts.forDestroy && unbackedLocalRefs.length > 0) {
			throw new AutosaveError(
				"unbacked_local_refs",
				`Retaining workspace: ${unbackedLocalRefs.length} local branch/tag/stash ref(s) are not covered by HEAD backup (${unbackedLocalRefs.slice(0, 5).join(", ")}); pass explicit discardUnsaved to delete`,
				false,
			);
		}
		if (opts.forDestroy && retainedLocalPaths.length > 0) {
			throw new AutosaveError(
				"unbacked_local_files",
				`Retaining workspace: ${retainedLocalPaths.length} non-regenerable local/sensitive/ignored path(s) cannot be archived to object storage (${retainedLocalPaths.slice(0, 5).join(", ")}); pass explicit discardUnsaved to delete`,
				false,
			);
		}
	};

	// Clean at baseSha with no prior checkpoint past base: only safe to destroy if there are NO unbacked sensitive/ignored local files!
	if (!hasDirtyWork && baseSha !== null && headSha === baseSha) {
		if (expectedCheckpointPastBase) {
			const existing = (await d.db.query<Row>("select head_sha, object_key, bytes, sha256, manifest from pim_forge.forge_autosaves where thread_id = $1", [t.threadId])).rows[0];
			const prevManifest = (existing?.manifest ?? null) as AutosaveManifest | null;
			const check = existing
				? await verifyStoredBundleReadBack(d.objects, existing.object_key as string, Number(existing.bytes), (existing.sha256 as string | null) ?? null, {
						headSha: expectedCheckpointPastBase.sha,
						headRef: prevManifest?.refs?.head ?? "HEAD",
						prerequisites: prevManifest?.prerequisites,
					})
				: { ok: false as const, error: "no autosave row" };
			if (!existing || existing.head_sha !== expectedCheckpointPastBase.sha || !check.ok) {
				throw new AutosaveError("missing_expected_backup", `Checkout is at base ${baseSha.slice(0, 12)} while checkpoint ${expectedCheckpointPastBase.sha.slice(0, 12)} has no verified backup`, false);
			}
		}
		assertNoUnbackedLocalForDestroy();
		return { status: "clean_at_base", fingerprint: inspected.fingerprint, retainedLocalPaths };
	}

	// Judged on this workspace's own provider: an unrelated backend sharing the routed compute must not disable transfer here.
	const exact = resolveComputeForHandle(d.compute, handle);
	if (!exact?.workspace) {
		throw new AutosaveError("workspace_transfer_unavailable", "Compute provider does not expose binary workspace file transfer APIs", false);
	}

	// Preserve exact staged index tree whenever it differs from HEAD^{tree} — INCLUDING when indexTree === worktreeTree (only-staged changes) or worktreeTree === headTree (staged-then-reverted)!
	const indexTree = realIndexTree !== headTree ? realIndexTree : null;

	// If an existing bundle-v2 autosave ALREADY covers exact (headSha, worktreeTree, indexTree), verify full read-back SHA-256 + bundle header/pack checksum before reusing.
	// For destructive paths (`forDestroy: true`), NEVER reuse an incremental bundle that depends on external remote history: a self-contained full bundle is required before deletion.
	const existing = (await d.db.query<Row>("select head_sha, object_key, bytes, sha256, format, manifest from pim_forge.forge_autosaves where thread_id = $1", [t.threadId])).rows[0];
	if (existing && existing.head_sha === headSha && existing.format === "bundle-v2" && typeof existing.sha256 === "string" && existing.sha256 && existing.manifest) {
		const prev = existing.manifest as AutosaveManifest;
		const sameState = prev.headSha === headSha && (prev.worktreeTree ?? null) === worktreeTree && (prev.indexTree ?? null) === indexTree;
		const selfContainedOk = !opts.forDestroy || (prev.bundleMode === "full" && (prev.prerequisites?.length ?? 0) === 0);
		if (sameState && selfContainedOk) {
			const prereqOk = prev.bundleMode !== "incremental" || (prev.prerequisites.length > 0 && (await Promise.all(prev.prerequisites.map((p) => verifyRemoteHasPrerequisite(d, handle, p)))).every(Boolean));
			if (prereqOk) {
				const check = await verifyStoredBundleReadBack(d.objects, existing.object_key as string, Number(existing.bytes), existing.sha256, {
					headSha,
					worktreeSha: prev.worktreeSha ?? null,
					indexSha: prev.indexSha ?? null,
					headRef: prev.refs?.head ?? "HEAD",
					worktreeRef: prev.refs?.worktree ?? "refs/pim-autosave/worktree",
					indexRef: prev.refs?.index ?? "refs/pim-autosave/index",
					prerequisites: prev.prerequisites,
				});
				if (check.ok) {
					assertNoUnbackedLocalForDestroy();
					return {
						status: "already_saved",
						objectKey: existing.object_key as string,
						headSha,
						worktreeSha: prev.worktreeSha ?? null,
						worktreeTree,
						indexSha: prev.indexSha ?? null,
						indexTree,
						bytes: Number(existing.bytes),
						sha256: existing.sha256,
						fingerprint: inspected.fingerprint,
						manifest: prev,
						retainedLocalPaths,
					};
				}
			}
		}
	}

	const ws = await exact.workspace(handle, d.quiesceToken ? { quiesceToken: d.quiesceToken } : undefined);
	const opId = randomBytes(8).toString("hex");
	const headRef = `refs/pim-autosave/${opId}/head`;
	const worktreeRef = `refs/pim-autosave/${opId}/worktree`;
	const indexRef = `refs/pim-autosave/${opId}/index`;
	const stageDir = `${gitDir}/pim-autosave-${opId}`;

	const cleanupStage = async () => {
		for (const ref of [headRef, worktreeRef, indexRef]) {
			await gitIn(d, handle, ["update-ref", "-d", ref], 15_000).catch(() => {});
		}
		if (typeof ws.remove === "function") await ws.remove(stageDir).catch(() => {});
		else await d.compute.exec(handle, ["rm", "-rf", stageDir], { cwd: inspected.repoDir, timeoutMs: 30_000, ...(d.quiesceToken ? { quiesceToken: d.quiesceToken } : {}) }).catch(() => {});
	};

	const mkStage = await d.compute.exec(handle, ["mkdir", "-p", stageDir], { cwd: inspected.repoDir, timeoutMs: 30_000, ...(d.quiesceToken ? { quiesceToken: d.quiesceToken } : {}) });
	if (mkStage.code !== 0) throw new AutosaveError("git_failed", `Couldn't create autosave staging directory: ${(mkStage.stderr || mkStage.stdout).trim().slice(0, 200)}`);

	try {
		// Create synthetic snapshot commits on operation-unique refs without touching HEAD, user branches, or `.git/index`.
		let worktreeSha: string | null = null;
		let indexSha: string | null = null;
		const bundleRefs: string[] = [];

		const setHeadRef = await gitIn(d, handle, ["update-ref", headRef, headSha], 30_000);
		if (setHeadRef.code !== 0) throw new AutosaveError("git_failed", `Couldn't set autosave HEAD ref: ${(setHeadRef.stderr || setHeadRef.stdout).trim().slice(0, 200)}`);

		if (worktreeTree) {
			const wtCommit = await gitIn(d, handle, ["commit-tree", worktreeTree, "-p", headSha, "-m", "pim-autosave-worktree"], 30_000);
			worktreeSha = wtCommit.code === 0 ? wtCommit.stdout.trim() : "";
			if (!SHA40.test(worktreeSha)) throw new AutosaveError("git_failed", `Couldn't create worktree snapshot commit: ${(wtCommit.stderr || wtCommit.stdout).trim().slice(0, 200)}`);
			const r = await gitIn(d, handle, ["update-ref", worktreeRef, worktreeSha], 30_000);
			if (r.code !== 0) throw new AutosaveError("git_failed", `Couldn't set worktree snapshot ref: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
			bundleRefs.push(worktreeRef);
		}
		if (indexTree) {
			const idxCommit = await gitIn(d, handle, ["commit-tree", indexTree, "-p", headSha, "-m", "pim-autosave-index"], 30_000);
			indexSha = idxCommit.code === 0 ? idxCommit.stdout.trim() : "";
			if (!SHA40.test(indexSha)) throw new AutosaveError("git_failed", `Couldn't create index snapshot commit: ${(idxCommit.stderr || idxCommit.stdout).trim().slice(0, 200)}`);
			const r = await gitIn(d, handle, ["update-ref", indexRef, indexSha], 30_000);
			if (r.code !== 0) throw new AutosaveError("git_failed", `Couldn't set index snapshot ref: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
			bundleRefs.push(indexRef);
		}

		const bundlePath = `${stageDir}/autosave.bundle`;
		const maxBundleBytes = d.maxBundleBytes ?? (handle.provider === "openshell" ? OPENSHELL_MAX_BUNDLE_BYTES : DEFAULT_MAX_BUNDLE_BYTES);

		const statBundle = async (): Promise<number> => {
			if (typeof ws.stat === "function") return (await ws.stat(bundlePath)).size;
			const st = await d.compute.exec(handle, ["node", "-e", 'process.stdout.write(String(require("node:fs").statSync(process.argv[1]).size))', bundlePath], { cwd: inspected.repoDir, timeoutMs: 15_000, ...(d.quiesceToken ? { quiesceToken: d.quiesceToken } : {}) });
			if (st.code !== 0) throw new AutosaveError("transfer_failed", `Couldn't stat staged bundle: ${(st.stderr || st.stdout).trim().slice(0, 200)}`);
			return Number(st.stdout.trim());
		};

		// Prefer a self-contained full bundle. For destructive paths (`forDestroy: true`), a self-contained bundle is REQUIRED — an incremental bundle depending on external remote history (which could be force-pushed or pruned after workspace deletion) is never accepted for destruction.
		let bundleMode: "full" | "incremental" = "full";
		let prerequisites: string[] = [];
		const makeFull = await gitIn(d, handle, ["bundle", "create", bundlePath, "HEAD", headRef, ...bundleRefs], 5 * 60_000);
		if (makeFull.code !== 0) throw new AutosaveError("git_failed", `git bundle create failed: ${(makeFull.stderr || makeFull.stdout).trim().slice(0, 300)}`);
		let bundleSize = await statBundle();

		if (bundleSize > maxBundleBytes) {
			if (opts.forDestroy) {
				throw new AutosaveError(
					"incremental_not_self_contained",
					`Self-contained full bundle (${bundleSize} bytes) exceeds ${maxBundleBytes}-byte binary transfer limit; refusing incremental backup that depends on external remote history and retaining workspace`,
					false,
				);
			}
			if (baseSha && SHA40.test(baseSha)) {
				const isAnc = await gitIn(d, handle, ["merge-base", "--is-ancestor", baseSha, headSha], 30_000);
				if (isAnc.code === 0) {
					const remoteHasBase = await verifyRemoteHasPrerequisite(d, handle, baseSha);
					if (!remoteHasBase) {
						throw new AutosaveError(
							"incremental_prerequisite_unverified",
							`Full bundle (${bundleSize} bytes) exceeds ${maxBundleBytes}-byte transfer limit and base prerequisite ${baseSha.slice(0, 12)} cannot be verified on origin; retaining workspace`,
							false,
						);
					}
					const incTargets = headSha === baseSha ? [...bundleRefs] : ["HEAD", headRef, ...bundleRefs];
					if (incTargets.length > 0) {
						const makeInc = await gitIn(d, handle, ["bundle", "create", bundlePath, `^${baseSha}`, ...incTargets], 5 * 60_000);
						if (makeInc.code === 0) {
							bundleMode = "incremental";
							prerequisites = [baseSha];
							bundleSize = await statBundle();
						}
					}
				}
			}
		}

		if (bundleSize <= 0) throw new AutosaveError("bundle_invalid", "Created git bundle is empty");
		if (bundleSize > maxBundleBytes) {
			throw new AutosaveError("backup_too_large", `Autosave bundle is ${bundleSize} bytes, exceeding the ${maxBundleBytes}-byte binary transfer limit; retaining workspace`, false);
		}

		const verified = await gitIn(d, handle, ["bundle", "verify", bundlePath], 120_000);
		if (verified.code !== 0) throw new AutosaveError("bundle_invalid", `git bundle verify failed: ${(verified.stderr || verified.stdout).trim().slice(0, 300)}`);

		// Binary file transfer — never base64 over bounded exec stdout.
		let bytes: Uint8Array;
		try {
			bytes = await ws.readFile(bundlePath);
		} catch (error) {
			throw new AutosaveError("transfer_failed", `Binary bundle transfer failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (bytes.length !== bundleSize) {
			throw new AutosaveError("transfer_failed", `Transferred bundle size ${bytes.length} does not match staged file size ${bundleSize}`);
		}
		const refsSpec: AutosaveBundleRefs = { head: headRef, worktree: worktreeSha ? worktreeRef : null, index: indexSha ? indexRef : null };
		const localBundleCheck = verifyGitBundleBytes(bytes, {
			headSha,
			worktreeSha,
			indexSha,
			headRef: refsSpec.head,
			worktreeRef: refsSpec.worktree,
			indexRef: refsSpec.index,
			prerequisites,
		});
		if (!localBundleCheck.ok) {
			throw new AutosaveError("bundle_invalid", `Transferred bundle failed integrity check: ${localBundleCheck.error}`);
		}

		const sha256 = createHash("sha256").update(bytes).digest("hex");
		// Content-addressed key preserves any prior known-good object if upload, verification, or DB persistence fails.
		const objectKey = `forge/${t.threadId}/autosave/${headSha}-${sha256.slice(0, 16)}.bundle`;

		try {
			await d.objects.put(objectKey, bytes, { contentType: "application/x-git-bundle" });
		} catch (error) {
			throw new AutosaveError("object_upload_failed", `Object store upload failed: ${error instanceof Error ? error.message : String(error)}`);
		}

		// Full durable read-back verification (SHA-256 + bundle header + embedded packfile checksum + required refs/prerequisites).
		const readBack = await verifyStoredBundleReadBack(d.objects, objectKey, bytes.length, sha256, {
			headSha,
			worktreeSha,
			indexSha,
			headRef: refsSpec.head,
			worktreeRef: refsSpec.worktree,
			indexRef: refsSpec.index,
			prerequisites,
		});
		if (!readBack.ok) {
			throw new AutosaveError("object_verification_failed", readBack.error);
		}

		if (opts.beforeFinalize) await opts.beforeFinalize();

		// Re-check full content fingerprint after upload so concurrent edits (including same-size/same-mtime edits or index changes) are never silently lost.
		const after = await inspectWorkspaceState(d, handle, t);
		if (after.fingerprint !== inspected.fingerprint) {
			throw new AutosaveError("workspace_mutated", "Workspace changed while autosave backup was in progress; retaining workspace so final state can be backed up", true);
		}

		const manifest: AutosaveManifest = {
			version: 2,
			format: "bundle-v2",
			headSha,
			baseSha,
			branch,
			worktreeSha,
			worktreeTree,
			indexSha,
			indexTree,
			refs: refsSpec,
			bundleMode,
			prerequisites,
			sha256,
			bytes: bytes.length,
			dirtyTrackedCount: inspected.unstagedTrackedPaths.length,
			stagedCount: inspected.stagedPaths.length,
			untrackedCount: inspected.safeUntracked.length,
			excludedSensitivePaths: inspected.excludedSensitivePaths.slice(0, 100),
			excludedDependencyPaths: inspected.regenerableCachePaths.slice(0, 100),
			retainedLocalPaths: retainedLocalPaths.slice(0, 100),
			regenerableCachePaths: inspected.regenerableCachePaths.slice(0, 100),
			ignoredPolicy: "retain_non_regenerable_exclude_caches",
			capturedAt: (d.clock ?? Date.now)(),
		};

		const writeRow = async (q: Queryable) => {
			await q.query(
				`insert into pim_forge.forge_autosaves (thread_id, head_sha, object_key, bytes, sha256, format, manifest)
				 values ($1,$2,$3,$4,$5,$6,$7)
				 on conflict (thread_id) do update set
				   head_sha = excluded.head_sha,
				   object_key = excluded.object_key,
				   bytes = excluded.bytes,
				   sha256 = excluded.sha256,
				   format = excluded.format,
				   manifest = excluded.manifest,
				   at = now()`,
				[t.threadId, headSha, objectKey, bytes.length, sha256, manifest.format, JSON.stringify(manifest)],
			);
		};
		try {
			if (opts.persist) await opts.persist(writeRow);
			else await writeRow(d.db);
		} catch (error) {
			throw new AutosaveError("db_persist_failed", `Failed to persist autosave metadata: ${error instanceof Error ? error.message : String(error)}`);
		}

		// Eligible source work is now safely persisted in Objects + PostgreSQL; if this call is a pre-destroy gate and unbacked local files remain, STILL refuse destruction!
		assertNoUnbackedLocalForDestroy();

		return {
			status: "saved",
			objectKey,
			headSha,
			worktreeSha,
			worktreeTree,
			indexSha,
			indexTree,
			bytes: bytes.length,
			sha256,
			fingerprint: inspected.fingerprint,
			manifest,
			retainedLocalPaths,
		};
	} finally {
		await cleanupStage();
	}
}

/**
 * Resolves the required restore plan for a freshly provisioned or incomplete workspace.
 * Returns `null` ONLY for a truly pristine thread with no recorded prior saved work, checkpoints past base, pushes, or non-empty diffs.
 * Throws `RestoreError` with preserved forensic details whenever expected saved work exists but its backup is missing, unreadable, corrupt (including same-length pack corruption on legacy rows), or inconsistent — never silently falling back to base.
 */
export async function resolveAutosaveRestore(
	db: Queryable,
	objects: { get(key: string): Promise<{ body: Uint8Array } | null> },
	thread: Pick<ThreadRow, "threadId" | "baseSha" | "lastPushedSha">,
): Promise<AutosaveRestorePlan | null> {
	const [saveRow, cp, diffRow] = await Promise.all([
		db.query<Row>("select head_sha, object_key, bytes, sha256, format, manifest from pim_forge.forge_autosaves where thread_id = $1", [thread.threadId]).then((r) => r.rows[0] ?? null),
		latestCheckpoint(db, thread.threadId),
		db.query<Row>("select seq, files, length(diff) as diff_len from pim_forge.forge_diffs where thread_id = $1 and (length(diff) > 0 or (files ->> 'head' is not null and files ->> 'head' <> coalesce(files ->> 'since', ''))) order by seq desc limit 1", [thread.threadId]).then((r) => r.rows[0] ?? null),
	]);

	const checkpointPastBase = cp && cp.sha !== thread.baseSha ? cp : null;
	const pushedPastBase = thread.lastPushedSha && thread.lastPushedSha !== thread.baseSha ? thread.lastPushedSha : null;
	const hasStoredDiffs = diffRow !== null;
	const expectedHead = checkpointPastBase?.sha ?? (saveRow?.head_sha as string | undefined) ?? pushedPastBase ?? (diffRow?.files?.head as string | undefined) ?? null;

	const forensic = (reason: RestoreErrorCode): RestoreForensics => ({
		threadId: thread.threadId,
		reason,
		expectedHead,
		autosaveHead: (saveRow?.head_sha as string | undefined) ?? null,
		autosaveKey: (saveRow?.object_key as string | undefined) ?? null,
		latestCheckpointSha: cp?.sha ?? null,
		lastPushedSha: thread.lastPushedSha ?? null,
		baseSha: thread.baseSha ?? null,
		hasStoredDiffs,
	});

	const expectsPriorWork = Boolean(saveRow || checkpointPastBase || pushedPastBase || hasStoredDiffs);
	if (!expectsPriorWork) return null;

	if (!saveRow) {
		const diffNote = hasStoredDiffs ? " Capped forensic diffs remain readable in the database, but they are partial patches and not a full workspace backup." : "";
		throw new RestoreError(
			"backup_missing",
			`Refusing to clone base: thread has prior recorded work (${expectedHead ? `expected ${expectedHead.slice(0, 12)}` : "stored diffs"}) but no autosave backup exists.${diffNote}`,
			forensic("backup_missing"),
		);
	}

	const key = String(saveRow.object_key ?? "");
	const head = String(saveRow.head_sha ?? "");
	if (!key || !SHA40.test(head)) {
		throw new RestoreError("backup_inconsistent", "Autosave metadata row has invalid object key or head SHA; refusing to fall back to base", forensic("backup_inconsistent"));
	}

	let got: { body: Uint8Array } | null;
	try {
		got = await objects.get(key);
	} catch (error) {
		throw new RestoreError(
			"object_read_failed",
			`Refusing to clone base: failed to read autosave object ${key}: ${error instanceof Error ? error.message : String(error)}`,
			forensic("object_read_failed"),
		);
	}

	if (!got) {
		const diffNote = hasStoredDiffs ? " Capped forensic diffs remain readable in the database, but they are not a full recovery." : "";
		throw new RestoreError(
			"object_missing",
			`Refusing to clone base: autosave object ${key} for commit ${head.slice(0, 12)} is missing from object storage.${diffNote}`,
			forensic("object_missing"),
		);
	}

	const expectedBytes = Number(saveRow.bytes ?? 0);
	if (expectedBytes > 0 && got.body.length !== expectedBytes) {
		throw new RestoreError(
			"backup_corrupt",
			`Autosave object ${key} size mismatch: expected ${expectedBytes} bytes, got ${got.body.length} bytes`,
			forensic("backup_corrupt"),
		);
	}

	const recordedSha256 = typeof saveRow.sha256 === "string" && saveRow.sha256 ? saveRow.sha256 : null;
	if (recordedSha256) {
		const actualSha256 = createHash("sha256").update(got.body).digest("hex");
		if (actualSha256 !== recordedSha256) {
			throw new RestoreError("backup_corrupt", `Autosave object ${key} SHA-256 mismatch; refusing to restore corrupt backup`, forensic("backup_corrupt"));
		}
	}

	const manifest = (saveRow.manifest ?? null) as AutosaveManifest | null;
	if (manifest) {
		if (manifest.headSha !== head) {
			throw new RestoreError("backup_inconsistent", `Autosave manifest head (${manifest.headSha}) does not match row head (${head})`, forensic("backup_inconsistent"));
		}
		if (recordedSha256 && manifest.sha256 && manifest.sha256 !== recordedSha256) {
			throw new RestoreError("backup_inconsistent", "Autosave manifest checksum does not match row checksum", forensic("backup_inconsistent"));
		}
	}

	// Verify git bundle header, packfile checksum, required refs, and prerequisites (catches same-length corruption even on legacy rows without a DB SHA-256).
	const bundleCheck = verifyGitBundleBytes(got.body, {
		headSha: head,
		worktreeSha: manifest?.worktreeSha ?? null,
		indexSha: manifest?.indexSha ?? null,
		headRef: manifest?.refs?.head ?? "HEAD",
		worktreeRef: manifest?.refs?.worktree ?? "refs/pim-autosave/worktree",
		indexRef: manifest?.refs?.index ?? "refs/pim-autosave/index",
		prerequisites: manifest?.prerequisites,
	});
	if (!bundleCheck.ok) {
		throw new RestoreError("backup_corrupt", `Autosave object ${key} failed bundle verification: ${bundleCheck.error}`, forensic("backup_corrupt"));
	}

	return {
		bundle: got.body,
		head,
		objectKey: key,
		bytes: got.body.length,
		sha256: recordedSha256,
		format: (saveRow.format as string | null) ?? "legacy",
		manifest,
		expectedCheckpointSha: checkpointPastBase?.sha ?? null,
	};
}

export { EMPTY_TREE_SHA, isGitBundleBytes };
