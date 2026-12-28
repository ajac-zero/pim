// Makes the sandbox's checkout through the git broker: the workspace holds a bounded `pimgit_` grant and a credential helper that trades it for fresh ones, never a git host credential.
// Writes durable completion/in-progress markers under `.git/` so an interrupted or partial restore can never be bypassed on retry while completed workspaces with new edits are never destructively overwritten.
import { workspaceCredentialHelper, workspaceGitAuthDir } from "@pim/coding/git-broker/workspace-credential";
import { type VerifiedSiblingWorktrees, WORKSPACE_ROOT, workspaceRoot } from "@pim/coding/workspace/types";
import { createHash, randomBytes } from "node:crypto";
import {
	type AutosaveRestorePlan,
	RestoreError,
	type RestoreErrorCode,
	type RestoreForensics,
	classifyIgnoredPath,
	classifyUntrackedPath,
	normalizeRepoPath,
	verifyGitBundleBytes,
} from "./autosave-policy";
import { CheckoutError, classifyGitFailure, diagnosticFromError, preferDiagnostic, sanitizeDiagnosticText, validateDiagnostic, type CheckoutDiagnostic } from "./checkout-diagnostics";
import { resolveComputeForHandle, type ComputeProvider, type ComputeHandle } from "./compute";
import { repoName } from "./authz";
import { destinationOf, type ThreadRow } from "./store";
import { type Credentials } from "./tokens";

/** Where the checkout is in a sandbox whose root is `/workspace`. */
export const REPO_DIR = `${WORKSPACE_ROOT}/repo`;

/** Durable marker written inside `.git/` only after a checkout and any required autosave restore have been fully verified. */
export const CHECKOUT_READY_FILE = "pim-checkout-ready.json";
/** Marker written inside `.git/` while `restoreBundleIntoCheckout` is actively mutating the checkout; removed only on verified completion. */
export const RESTORE_IN_PROGRESS_FILE = "pim-restore-in-progress.json";

export type CheckoutReadyMarker = {
	version: 1;
	threadId: string;
	completed: true;
	restoredFromKey: string | null;
	restoredHead: string;
	restoredWorktreeTree: string | null;
	restoredIndexTree: string | null;
	completedAt: number;
};

/**
 * A `rev-parse --git-dir` answer as a workspace path. Relative answers resolve under `repoDir`;
 * absolute answers are kept only when they already live under it (the cloud backends, whose paths
 * are the workspace's own). An outpost answers with its host's absolute path, which no workspace
 * API may use, so a plain clone's `<repoDir>/.git` stands in unless a linked worktree maps its
 * verified admin dir at `<root>/.pim-gitdir` (`resolveWorkspaceGitDir`).
 */
export const workspaceGitDir = (repoDir: string, out: string): string => {
	const trimmed = out.trim();
	if (!trimmed) return "";
	if (!trimmed.startsWith("/")) return `${repoDir.replace(/\/$/, "")}/${trimmed.replace(/^\.\//, "")}`;
	return trimmed.startsWith(`${repoDir.replace(/\/$/, "")}/`) ? trimmed : `${repoDir.replace(/\/$/, "")}/.git`;
};

/**
 * Resolves the workspace-accessible git admin directory for `repoDir`, supporting both regular
 * `.git/` clones and personal Outpost linked Git worktrees whose `.git` is a file pointing to a
 * Pim-owned bare mirror (exposed safely by the Outpost engine at `<root>/.pim-gitdir`).
 */
export async function resolveWorkspaceGitDir(
	ws: { stat?(p: string): Promise<{ type: string }> } | null | undefined,
	root: string,
	repoDir: string,
	gitDirOut: string,
): Promise<string> {
	const trimmed = gitDirOut.trim();
	if (!trimmed) return "";
	const cleanRepo = repoDir.replace(/\/$/, "");
	if (!trimmed.startsWith("/")) return `${cleanRepo}/${trimmed.replace(/^\.\//, "")}`;
	if (trimmed.startsWith(`${cleanRepo}/`)) return trimmed;
	if (ws?.stat) {
		const worktreeDir = `${root.replace(/\/$/, "")}/.pim-gitdir`;
		const st = await ws.stat(worktreeDir).catch(() => null);
		if (st?.type === "dir") return worktreeDir;
	}
	return `${cleanRepo}/.git`;
}

/**
 * Parses `git worktree list --porcelain` into entries. When the primary worktree is bare (a
 * Pim-owned shared mirror on a personal Outpost), returns the branch names checked out in OTHER
 * sibling worktrees so concurrent threads sharing one mirror do not misclassify each other's
 * branches as unbacked local side branches.
 */
export function parseWorktreeListPorcelain(stdout: string): { isBarePrimary: boolean; entries: { path: string; bare: boolean; branch: string | null }[] } {
	const entries: { path: string; bare: boolean; branch: string | null }[] = [];
	let current: { path: string; bare: boolean; branch: string | null } | null = null;
	for (const line of stdout.split("\n")) {
		if (line.startsWith("worktree ")) {
			if (current) entries.push(current);
			current = { path: line.slice("worktree ".length).trim(), bare: false, branch: null };
		} else if (current && line.trim() === "bare") {
			current.bare = true;
		} else if (current && line.startsWith("branch ")) {
			const ref = line.slice("branch ".length).trim();
			current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
		}
	}
	if (current) entries.push(current);
	return { isBarePrimary: entries[0]?.bare === true, entries };
}

const normalizeWorktreePath = (p: string): string => (p === "/" ? "/" : p.replace(/\/+$/, ""));

/**
 * Returns any linked worktree entries that are NOT verified Pim-owned independent sessions sharing
 * `verified.mirrorPath` (or all secondary worktrees when `verified` is null, preserving the original
 * strict invariant for cloud sandboxes, non-mirror clones, and attached user repositories).
 */
export function unverifiedLinkedWorktrees(
	porcelain: string,
	verified: VerifiedSiblingWorktrees | null,
): { path: string; bare: boolean; branch: string | null }[] {
	const { isBarePrimary, entries } = parseWorktreeListPorcelain(porcelain);
	if (!verified) {
		return entries.length > 1 ? entries.slice(1) : [];
	}
	const mirrorNorm = normalizeWorktreePath(verified.mirrorPath);
	if (!isBarePrimary || !entries[0] || normalizeWorktreePath(entries[0].path) !== mirrorNorm) {
		return entries;
	}
	const allowed = new Set<string>([
		normalizeWorktreePath(verified.selfSourcePath),
		...verified.siblings.map((s) => normalizeWorktreePath(s.sourcePath)),
	]);
	const unverified: { path: string; bare: boolean; branch: string | null }[] = [];
	for (let i = 1; i < entries.length; i++) {
		const entry = entries[i]!;
		if (entry.bare || !allowed.has(normalizeWorktreePath(entry.path))) {
			unverified.push(entry);
		}
	}
	return unverified;
}

/**
 * Branches checked out ONLY in verified Pim-owned sibling worktrees of the verified Pim bare mirror.
 * Returns an empty set when `verified` is null or when the bare primary does not match `verified.mirrorPath`,
 * and NEVER excludes branches belonging to unverified/external user worktrees.
 */
export function verifiedSiblingWorktreeBranches(porcelain: string, verified: VerifiedSiblingWorktrees | null): Set<string> {
	const branches = new Set<string>();
	if (!verified) return branches;
	const { isBarePrimary, entries } = parseWorktreeListPorcelain(porcelain);
	const mirrorNorm = normalizeWorktreePath(verified.mirrorPath);
	if (!isBarePrimary || !entries[0] || normalizeWorktreePath(entries[0].path) !== mirrorNorm) return branches;
	const verifiedSiblingPaths = new Set<string>(verified.siblings.map((s) => normalizeWorktreePath(s.sourcePath)));
	for (let i = 1; i < entries.length; i++) {
		const entry = entries[i]!;
		if (entry.bare || !entry.branch) continue;
		if (verifiedSiblingPaths.has(normalizeWorktreePath(entry.path))) {
			branches.add(entry.branch);
		}
	}
	return branches;
}

/**
 * On a personal Outpost (`PIM_OUTPOST_MIRRORS_DIR` set by `CodingWorkspaceEngine`), keeps one shared
 * Pim-owned bare mirror per repository and attaches an independent per-thread Git worktree at `$repoDir`
 * on the thread's branch. Remote branches are fetched into `refs/remotes/origin/*` (never `refs/heads/*`)
 * so concurrent threads on independent branches never collide. Prints `worktree` on stdout when used,
 * or nothing when `PIM_OUTPOST_MIRRORS_DIR` is absent (falling back to standard `git clone`).
 */
const OUTPOST_WORKTREE_SCRIPT = `d=\${PIM_OUTPOST_MIRRORS_DIR:-}
{ [ -n "$d" ] && [ -d "$d" ] && [ -w "$d" ]; } || exit 0
mirror="$d/$1.git"; lock="$d/$1.lock"; url="$2"; repoDir="$3"; ref="$4"; branch="$5"
exec 9>"$lock" || exit 1
if command -v flock >/dev/null 2>&1; then
  flock -w 600 9 || exit 1
else
  n=0
  until mkdir "$lock.d" 2>/dev/null; do
    [ -n "$(find "$lock.d" -maxdepth 0 -mmin +10 2>/dev/null)" ] && rmdir "$lock.d" 2>/dev/null
    n=$((n + 1)); [ "$n" -gt 120 ] && exit 1
    sleep 1
  done
  trap 'rmdir "$lock.d" 2>/dev/null' EXIT
fi
{ [ -d "$mirror" ] || git init --quiet --bare "$mirror"; } >&2 || exit 1
git -C "$mirror" config gc.auto 0 >&2 || exit 1
git -C "$mirror" config remote.origin.url "$url" >&2 || exit 1
git -C "$mirror" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*' >&2 || exit 1
git -C "$mirror" fetch --quiet --prune "$url" '+refs/heads/*:refs/remotes/origin/*' >&2 || exit 1
def=$(git -C "$mirror" ls-remote --symref "$url" HEAD 2>/dev/null | awk '$1=="ref:" && $3=="HEAD" { sub("^refs/heads/", "", $2); print $2; exit }')
if [ -n "$def" ] && git -C "$mirror" show-ref --verify --quiet "refs/remotes/origin/$def"; then
  git -C "$mirror" symbolic-ref refs/remotes/origin/HEAD "refs/remotes/origin/$def" >&2 || true
fi
start=""
if [ -n "$ref" ] && [ "$ref" != "HEAD" ]; then
  if git -C "$mirror" rev-parse --verify --quiet "refs/remotes/origin/$ref^{commit}" >/dev/null; then
    start=$(git -C "$mirror" rev-parse "refs/remotes/origin/$ref^{commit}")
  elif git -C "$mirror" rev-parse --verify --quiet "$ref^{commit}" >/dev/null; then
    start=$(git -C "$mirror" rev-parse "$ref^{commit}")
  elif git -C "$mirror" fetch --quiet "$url" "$ref" >&2 2>/dev/null && git -C "$mirror" rev-parse --verify --quiet "FETCH_HEAD^{commit}" >/dev/null; then
    start=$(git -C "$mirror" rev-parse "FETCH_HEAD^{commit}")
  else
    printf 'could not resolve ref %s\\n' "$ref" >&2
    exit 1
  fi
else
  for candidate in refs/remotes/origin/HEAD refs/remotes/origin/main refs/remotes/origin/master; do
    if git -C "$mirror" rev-parse --verify --quiet "$candidate^{commit}" >/dev/null; then
      start=$(git -C "$mirror" rev-parse "$candidate^{commit}")
      break
    fi
  done
  if [ -z "$start" ]; then
    firstRef=$(git -C "$mirror" for-each-ref --format='%(refname)' --count=1 refs/remotes/origin)
    [ -n "$firstRef" ] && start=$(git -C "$mirror" rev-parse "$firstRef^{commit}")
  fi
fi
[ -n "$start" ] || { printf 'repository has no resolvable HEAD commit\\n' >&2; exit 1; }
git -C "$mirror" worktree prune >&2 || true
if [ -n "$branch" ]; then
  git -C "$mirror" worktree add --quiet -B "$branch" "$repoDir" "$start" >&2 || exit 1
else
  git -C "$mirror" worktree add --quiet --detach "$repoDir" "$start" >&2 || exit 1
fi
printf 'worktree'
`;

/** Where the checkout is in the sandbox of `handle`: `repoDir` when one is given, else `repo` under the workspace's own root (`workspaceRoot`). */
export async function repoDirOf(compute: ComputeProvider, handle: ComputeHandle, repoDir?: string): Promise<string> {
	if (repoDir) return repoDir;
	// The handle's own provider names the root; a provider without a workspace keeps the default root.
	const exact = resolveComputeForHandle(compute, handle);
	return `${workspaceRoot(exact?.workspace ? await exact.workspace(handle) : undefined)}/repo`;
}

/**
 * Brings the shared bare mirror of a repository up to date and prints its path, when the workspace's machine keeps mirrors (`PIM_GIT_MIRRORS_DIR` names a directory its user can write); prints nothing otherwise,
 * and exits non-zero when the mirror could not be updated. `$1` names the mirror (a hash of the repository), `$2` is the broker's URL, which the session's own credential helper answers for. Sessions
 * update one mirror one at a time under `flock`, or under a lock directory where there is none. A mirror never runs `gc`, so the objects a checkout borrows from it stay.
 */
const MIRROR_SCRIPT = `d=\${PIM_GIT_MIRRORS_DIR:-}
{ [ -n "$d" ] && [ -d "$d" ] && [ -w "$d" ]; } || exit 0
mirror="$d/$1.git"; lock="$d/$1.lock"
exec 9>"$lock" || exit 1
if command -v flock >/dev/null 2>&1; then
  flock -w 600 9 || exit 1
else
  n=0
  until mkdir "$lock.d" 2>/dev/null; do
    [ -n "$(find "$lock.d" -maxdepth 0 -mmin +10 2>/dev/null)" ] && rmdir "$lock.d" 2>/dev/null
    n=$((n + 1)); [ "$n" -gt 120 ] && exit 1
    sleep 1
  done
  trap 'rmdir "$lock.d" 2>/dev/null' EXIT
fi
{ [ -d "$mirror" ] || git init --quiet --bare "$mirror"; } >&2 || exit 1
git -C "$mirror" config gc.auto 0 >&2 || exit 1
git -C "$mirror" fetch --quiet "$2" '+refs/heads/*:refs/heads/*' '+refs/tags/*:refs/tags/*' >&2 || exit 1
printf '%s' "$mirror"
`;

export type CheckoutDeps = {
	compute: ComputeProvider;
	credentials: Credentials;
	/** Pim's public origin, such as https://pim.example.test: what the sandbox's `origin` points at. */
	publicUrl: string;
	ttlMs?: number;
	/** The pauses before the retries of a clone or fetch the git host rate limited or briefly refused, one entry per retry; 5 s, 15 s and 45 s unless given. */
	retryDelaysMs?: readonly number[];
};

/** The pauses before the retries of a clone or fetch the host rate limited or briefly refused, as v1 paced them. */
export const GIT_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 45_000];

/** Whether what git printed says the attempt is worth repeating as-is: a rate limit or a briefly down host is; a full disk, a refused login and a missing repository are not, whatever status rode along with them. */
export const gitRateLimited = (message: string): boolean => classifyGitFailure(message).retryable === true;

/** Where a thread's workspace runs, for a diagnostic: its placement, else the handle's provider. */
const deviceOf = (thread: ThreadRow, handle?: ComputeHandle): string | undefined => destinationOf(thread) || handle?.provider || undefined;

/** The diagnostic for one failed sandbox command: git's sanitized tail, classified, for this repository on this device. */
const commandDiagnostic = (thread: ThreadRow, handle: ComputeHandle, said: string, stageHint?: CheckoutDiagnostic["stage"]): CheckoutDiagnostic => {
	const classified = classifyGitFailure(said, stageHint);
	const full = sanitizeDiagnosticText(said, 2000);
	return { stage: classified.stage, code: classified.code, message: full.slice(-240) || "git failed", repo: repoName(thread.repo) ?? undefined, threadId: thread.threadId, device: deviceOf(thread, handle), retryable: classified.retryable, upstreamStatus: classified.upstreamStatus };
};

const SHA40 = /^[0-9a-f]{40}$/i;

/**
 * Points this workspace's gitconfig at the session's own credential helper for the broker URL, and only there. Helpers accumulate across config scopes, so a helper set in a lower-priority file (the system gitconfig's osxkeychain on macOS, reached under the workspace's isolated HOME) would be tried for the broker URL too and offered the session's grant. The empty value resets the list for this URL only, then ours is added; --replace-all keeps repeated preparations and refreshes from accumulating either. Other remotes keep whatever helpers the host configuration gives them, and nothing outside this workspace's own gitconfig is touched.
 */
async function writeCredentialConfig(d: CheckoutDeps, handle: ComputeHandle, root: string, url: string, thread: ThreadRow): Promise<void> {
	for (const cmd of [
		["git", "config", "--global", "--replace-all", `credential.${url}.helper`, ""],
		["git", "config", "--global", "--add", `credential.${url}.helper`, `!node ${workspaceGitAuthDir(root)}/helper.mjs`],
		["git", "config", "--global", `credential.${url}.useHttpPath`, "true"],
	]) {
		const r = await d.compute.exec(handle, cmd, { cwd: root, timeoutMs: 10 * 60_000 });
		if (r.code !== 0) throw new CheckoutError({ ...commandDiagnostic(thread, handle, r.stderr || r.stdout, "local_write"), message: `git config failed: ${sanitizeDiagnosticText(r.stderr || r.stdout, 2000).slice(-200)}` });
	}
}

/**
 * Writes the credential helper and a fresh host-authorized push-scoped grant into the workspace.
 * Verifies the thread is still live (not archived, aborted, or owned by a suspended user) before minting a new grant, so revoked threads never receive fresh credentials.
 */
export async function refreshGitCredentials(d: CheckoutDeps, thread: ThreadRow, handle: ComputeHandle): Promise<string> {
	const name = repoName(thread.repo);
	const exact = resolveComputeForHandle(d.compute, handle);
	if (!name || !exact?.workspace) throw new CheckoutError({ stage: "broker", code: "invalid_repository", message: `Not a repository: ${sanitizeDiagnosticText(thread.repo, 120)}`, threadId: thread.threadId, device: deviceOf(thread, handle), retryable: false });
	const ws = await exact.workspace(handle);
	const url = `${d.publicUrl.replace(/\/$/, "")}/api/coding/git/${name}.git`;
	const ctx = { repo: name, threadId: thread.threadId, device: deviceOf(thread, handle) };
	let token: string;
	try {
		token =
			typeof d.credentials.mintLiveGitToken === "function"
				? await d.credentials.mintLiveGitToken(thread.threadId, { repo: name, scope: "push", ttlMs: d.ttlMs, ownerId: thread.ownerId })
				: d.credentials.gitToken(thread, { repo: name, scope: "push", ttlMs: d.ttlMs });
	} catch (e) {
		throw e instanceof CheckoutError ? e : new CheckoutError(diagnosticFromError(e, { ...ctx, stage: "credentials" }));
	}
	const enc = (s: string) => new TextEncoder().encode(s);
	const authDir = workspaceGitAuthDir(workspaceRoot(ws));
	try {
		await ws.writeFile(`${authDir}/helper.mjs`, enc(workspaceCredentialHelper), 0o700);
		await ws.writeFile(`${authDir}/credential.json`, enc(JSON.stringify({ url, token })), 0o600);
	} catch (e) {
		throw new CheckoutError(diagnosticFromError(e, { ...ctx, stage: "local_write" }));
	}
	// Refresh heals the config too: a workspace stamped ready before the reset existed skips preparation on resume, but every turn after a revive refreshes first.
	await writeCredentialConfig(d, handle, workspaceRoot(ws), url, thread);
	return url;
}

const restoreForensic = (thread: ThreadRow, plan: AutosaveRestorePlan | null, reason: RestoreErrorCode): RestoreForensics => ({
	threadId: thread.threadId,
	reason,
	expectedHead: plan?.expectedCheckpointSha ?? plan?.head ?? null,
	autosaveHead: plan?.head ?? null,
	autosaveKey: plan?.objectKey ?? null,
	latestCheckpointSha: plan?.expectedCheckpointSha ?? null,
	lastPushedSha: thread.lastPushedSha ?? null,
	baseSha: thread.baseSha ?? null,
	hasStoredDiffs: false,
});

const parseUntrackedIncluded = (porcelainZ: string): string[] => {
	const out: string[] = [];
	const tokens = porcelainZ.split("\0");
	for (let i = 0; i < tokens.length; i++) {
		const entry = tokens[i]!;
		if (entry.length < 4) continue;
		const x = entry[0]!;
		const y = entry[1]!;
		const p = entry.slice(3);
		if (x === "R" || x === "C" || y === "R" || y === "C") {
			i++;
			continue;
		}
		if (x === "?" && y === "?" && classifyUntrackedPath(p) === "include") out.push(p);
	}
	return out.sort();
};

export type RestoreInProgressMarker = {
	threadId: string;
	head: string;
	baselineHead?: string | null;
	objectKey?: string | null;
	startedAt: number;
};

const parseRestoreStatus = (porcelainZ: string) => {
	const dirtyTracked: string[] = [];
	const untracked: string[] = [];
	const ignoredNonCache: string[] = [];
	const tokens = porcelainZ.split("\0");
	for (let i = 0; i < tokens.length; i++) {
		const entry = tokens[i]!;
		if (entry.length < 4) continue;
		const x = entry[0]!;
		const y = entry[1]!;
		const rawPath = entry.slice(3);
		const norm = normalizeRepoPath(rawPath);
		if (x === "R" || x === "C" || y === "R" || y === "C") {
			const orig = tokens[++i];
			if (orig) dirtyTracked.push(normalizeRepoPath(orig));
		}
		if (!norm || norm === ".git" || norm.startsWith(".git/")) continue;
		if (x === "?" && y === "?") {
			untracked.push(norm);
		} else if (x === "!" && y === "!") {
			if (classifyIgnoredPath(norm) !== "regenerable_cache") ignoredNonCache.push(norm);
		} else {
			dirtyTracked.push(norm);
		}
	}
	return {
		dirtyTracked: [...new Set(dirtyTracked)].sort(),
		untracked: [...new Set(untracked)].sort(),
		ignoredNonCache: [...new Set(ignoredNonCache)].sort(),
	};
};

const pathsCollide = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** Computes git blob SHA-1 for each path on disk without following symlinks (so symlinks hash their target link text just like git). */
const HASH_DISK_PATHS_NODE = `
const fs = require("node:fs");
const crypto = require("node:crypto");
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  const paths = JSON.parse(raw || "[]");
  const out = {};
  const gitBlob = (buf) => crypto.createHash("sha1").update("blob " + buf.length + "\\0").update(buf).digest("hex");
  for (const p of paths) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) {
      if (e && e.code === "ENOENT") { out[p] = { kind: "missing" }; continue; }
      out[p] = { kind: "error", detail: String(e.message || e) };
      continue;
    }
    if (st.isSymbolicLink()) {
      out[p] = { kind: "blob", sha: gitBlob(Buffer.from(fs.readlinkSync(p), "utf8")) };
    } else if (st.isFile()) {
      out[p] = { kind: "blob", sha: gitBlob(fs.readFileSync(p)) };
    } else if (st.isDirectory()) {
      out[p] = { kind: "dir" };
    } else {
      out[p] = { kind: "special" };
    }
  }
  process.stdout.write(JSON.stringify(out));
});
`;

const parseLsTreeZ = (out: string): Map<string, string> => {
	const blobs = new Map<string, string>();
	for (const rec of out.split("\0")) {
		if (!rec) continue;
		const tab = rec.indexOf("\t");
		if (tab < 0) continue;
		const meta = rec.slice(0, tab).split(" ");
		const sha = meta[2]?.toLowerCase();
		const p = normalizeRepoPath(rec.slice(tab + 1));
		if (sha && p) blobs.set(p, sha);
	}
	return blobs;
};

type WorkspaceHandle = Awaited<ReturnType<NonNullable<ComputeProvider["workspace"]>>>;

async function readMarkerJson<T>(ws: WorkspaceHandle, path: string): Promise<T | null> {
	if (typeof ws.readFile !== "function") return null;
	try {
		const bytes = await ws.readFile(path);
		return JSON.parse(new TextDecoder().decode(bytes)) as T;
	} catch {
		return null;
	}
}

async function writeMarkerJson(ws: WorkspaceHandle, path: string, value: object): Promise<void> {
	await ws.writeFile(path, new TextEncoder().encode(JSON.stringify(value)), 0o600);
}

/**
 * Writes the credential helper and a push-scoped grant, clones the repository through the broker at the thread's ref, and checks out its own branch.
 * Uses durable `.git/pim-checkout-ready.json` and `.git/pim-restore-in-progress.json` markers so:
 * - A completed checkout (including any new edits made after restore) is never destructively overwritten.
 * - An interrupted/partial clone or restore left with `.git/` present is NEVER silently accepted as complete; it either safely completes the required restore or fails closed with `RestoreError`.
 */
export async function prepareCheckout(
	d: CheckoutDeps,
	thread: ThreadRow,
	handle: ComputeHandle,
	restore?: AutosaveRestorePlan | (() => Promise<AutosaveRestorePlan | null>) | null,
): Promise<void> {
	const attemptStartedAt = Date.now();
	const url = await refreshGitCredentials(d, thread, handle);
	const ws = await resolveComputeForHandle(d.compute, handle)!.workspace!(handle);
	const root = workspaceRoot(ws);
	const repoDir = `${root}/repo`;
	const delays = d.retryDelaysMs ?? GIT_RETRY_DELAYS_MS;
	// Only after a clone or fetch has failed for good: asking the broker, through the workspace's
	// own helper and grant, what it last recorded for this thread. Git prints only the HTTP
	// status, so this recovers the broker's bounded stage and correlation reference; a probe
	// that itself fails changes nothing, and no successful clone pays for one.
	const probeBroker = async (): Promise<CheckoutDiagnostic | null> => {
		try {
			const r = await d.compute.exec(handle, ["node", `${workspaceGitAuthDir(root)}/helper.mjs`, "diagnostic", String(attemptStartedAt)], { cwd: root, timeoutMs: 30_000 });
			if (r.code !== 0) return null;
			return validateDiagnostic(JSON.parse(r.stdout.trim()));
		} catch {
			return null;
		}
	};
	const run = async (cmd: string[], opts: { env?: Record<string, string>; stdin?: string } = {}) => {
		const talks = cmd.includes("clone") || cmd.includes("fetch") || cmd.includes("pim-outpost-worktree");
		const isCheckout = cmd.includes("checkout");
		for (let attempt = 0; ; attempt++) {
			const r = await d.compute.exec(handle, cmd, { cwd: root, timeoutMs: 10 * 60_000, ...(opts.env ? { env: opts.env } : {}), ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}) });
			if (r.code === 0) return r;
			const said = r.stderr || r.stdout;
			const local = commandDiagnostic(thread, handle, said, isCheckout ? "local_checkout" : undefined);
			if (!talks || attempt >= delays.length || local.retryable !== true) {
				const diagnostic = talks ? preferDiagnostic(local, await probeBroker()) : local;
				throw new CheckoutError({ ...diagnostic, repo: diagnostic.repo ?? repoName(thread.repo) ?? undefined, threadId: thread.threadId, device: diagnostic.device ?? deviceOf(thread, handle) });
			}
			await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
		}
	};
	const resolvePlan = async (): Promise<AutosaveRestorePlan | null> => {
		const plan = typeof restore === "function" ? await restore() : (restore ?? null);
		if (plan) {
			if (plan.sha256) {
				const actual = createHash("sha256").update(plan.bundle).digest("hex");
				if (actual !== plan.sha256) {
					throw new RestoreError("backup_corrupt", "Autosave bundle checksum mismatch; refusing to clone base", restoreForensic(thread, plan, "backup_corrupt"));
				}
			}
			const check = verifyGitBundleBytes(plan.bundle, {
				headSha: plan.head,
				worktreeSha: plan.manifest?.worktreeSha ?? null,
				indexSha: plan.manifest?.indexSha ?? null,
				headRef: plan.manifest?.refs?.head ?? "HEAD",
				worktreeRef: plan.manifest?.refs?.worktree ?? "refs/pim-autosave/worktree",
				indexRef: plan.manifest?.refs?.index ?? "refs/pim-autosave/index",
				prerequisites: plan.manifest?.prerequisites,
			});
			if (!check.ok) {
				throw new RestoreError("backup_corrupt", `Autosave bundle failed integrity check: ${check.error}`, restoreForensic(thread, plan, "backup_corrupt"));
			}
		}
		return plan;
	};
	const writeReadyMarker = async (gitDir: string, plan: AutosaveRestorePlan | null) => {
		const head = (await d.compute.exec(handle, ["git", "-C", repoDir, "rev-parse", "HEAD"], { cwd: root })).stdout.trim();
		const marker: CheckoutReadyMarker = {
			version: 1,
			threadId: thread.threadId,
			completed: true,
			restoredFromKey: plan?.objectKey ?? null,
			restoredHead: head,
			restoredWorktreeTree: plan?.manifest?.worktreeTree ?? null,
			restoredIndexTree: plan?.manifest?.indexTree ?? null,
			completedAt: Date.now(),
		};
		await writeMarkerJson(ws, `${gitDir}/${CHECKOUT_READY_FILE}`, marker);
	};

	// The credential config is rewritten on every preparation, not only before a fresh clone: a resumed workspace may carry a global config written before its backend could resolve the helper path, and refreshGitCredentials has just written a fresh grant beside the helper. Without useHttpPath git doesn't tell the helper which repository it is asked for, and the helper then hands out nothing.
	await writeCredentialConfig(d, handle, root, url, thread);

	const present = (await d.compute.exec(handle, ["test", "-e", `${repoDir}/.git`], { cwd: root })).code === 0;
	if (present) {
		const gitDirRes = await d.compute.exec(handle, ["git", "-C", repoDir, "rev-parse", "--git-dir"], { cwd: root });
		const gitDir = gitDirRes.code === 0 && gitDirRes.stdout.trim() ? await resolveWorkspaceGitDir(ws, root, repoDir, gitDirRes.stdout) : `${repoDir}/.git`;
		const readyMarker = await readMarkerJson<CheckoutReadyMarker>(ws, `${gitDir}/${CHECKOUT_READY_FILE}`);
		const inProgressMarker = await readMarkerJson<RestoreInProgressMarker>(ws, `${gitDir}/${RESTORE_IN_PROGRESS_FILE}`);

		// 1. A completed checkout marker proves this checkout finished clone+restore previously; never overwrite new user edits.
		if (readyMarker?.completed === true && readyMarker.threadId === thread.threadId && !inProgressMarker) {
			const headRes = await d.compute.exec(handle, ["git", "-C", repoDir, "rev-parse", "--verify", "HEAD"], { cwd: root });
			if (headRes.code !== 0 || !SHA40.test(headRes.stdout.trim())) {
				throw new RestoreError("backup_inconsistent", "Existing checkout has a completion marker but HEAD is unreadable", restoreForensic(thread, null, "backup_inconsistent"));
			}
			// Guard against a stale pristine marker when prior saved work actually exists and checkout is still clean at base.
			if (readyMarker.restoredFromKey === null && thread.baseSha && headRes.stdout.trim() === thread.baseSha) {
				const st = await d.compute.exec(handle, ["git", "-C", repoDir, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root });
				if (st.code === 0 && st.stdout === "") {
					const expected = await resolvePlan();
					if (expected && (expected.head !== thread.baseSha || expected.manifest?.worktreeSha || expected.manifest?.indexSha)) {
						await restoreBundleIntoCheckout(d, ws, thread, handle, root, repoDir, expected);
						await writeReadyMarker(gitDir, expected);
					}
				}
			}
			return;
		}

		// 2. Existing `.git` WITHOUT a valid completion marker (or WITH an interrupted restore-in-progress marker): never bypass restore!
		const plan = await resolvePlan();
		const headRes = await d.compute.exec(handle, ["git", "-C", repoDir, "rev-parse", "--verify", "HEAD"], { cwd: root });
		const currentHead = headRes.code === 0 ? headRes.stdout.trim() : "";
		if (headRes.code !== 0 || (!SHA40.test(currentHead) && (plan !== null || inProgressMarker !== null || currentHead !== "" || typeof ws.readFile === "function"))) {
			throw new RestoreError("backup_inconsistent", "Existing checkout directory is incomplete (no valid HEAD commit); refusing to continue on partial clone", restoreForensic(thread, plan, "backup_inconsistent"));
		}

		if (inProgressMarker) {
			// A previous `restoreBundleIntoCheckout` was interrupted mid-flight: verify every current file on disk is snapshot-owned (failing closed on ANY unknown/new local edit or colliding ignored file) before completing restore!
			if (!plan) {
				throw new RestoreError("backup_missing", "Interrupted restore marker is present but no valid autosave plan exists; refusing to continue on partial state", restoreForensic(thread, null, "backup_missing"));
			}
			await restoreBundleIntoCheckout(d, ws, thread, handle, root, repoDir, plan, inProgressMarker);
			await writeReadyMarker(gitDir, plan);
			return;
		}

		if (!plan) {
			// Truly pristine thread with valid existing clone (e.g. pre-marker checkout): mark ready and keep as-is.
			await writeReadyMarker(gitDir, null);
			return;
		}

		// Existing `.git` with NO marker while an autosave plan is expected:
		const stRes = await d.compute.exec(handle, ["git", "-C", repoDir, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root });
		const isClean = stRes.code === 0 && stRes.stdout === "";

		// If the existing checkout already matches or advances past the expected restore head (e.g., pre-upgrade live workspace with ongoing work), preserve it without overwriting!
		if (currentHead === plan.head && !plan.manifest?.worktreeSha && !plan.manifest?.indexSha) {
			await writeReadyMarker(gitDir, plan);
			return;
		}
		if (currentHead !== thread.baseSha) {
			const isDescendant = (await d.compute.exec(handle, ["git", "-C", repoDir, "merge-base", "--is-ancestor", plan.head, currentHead], { cwd: root })).code === 0;
			if (isDescendant && !plan.manifest?.worktreeSha && !plan.manifest?.indexSha) {
				await writeReadyMarker(gitDir, plan);
				return;
			}
		}

		// Only an unmarked clean checkout sitting at the immutable recorded `thread.baseSha` (never trusting mutable `refs/remotes/origin/HEAD`) may complete a pending restore directly.
		const atBaseClone = isClean && Boolean(thread.baseSha && currentHead === thread.baseSha);
		if (atBaseClone) {
			await restoreBundleIntoCheckout(d, ws, thread, handle, root, repoDir, plan);
			await writeReadyMarker(gitDir, plan);
			return;
		}

		// Unknown unmarked dirty/divergent state: fail closed rather than silently accepting base or overwriting unknown work.
		throw new RestoreError(
			"backup_inconsistent",
			`Existing checkout at ${currentHead.slice(0, 12)} lacks a completion marker and does not match expected restored commit ${plan.head.slice(0, 12)}; refusing to overwrite or continue`,
			restoreForensic(thread, plan, "backup_inconsistent"),
		);
	}

	// Fresh sandbox: resolve and validate expected autosave BEFORE cloning base so missing/corrupt backups fail immediately.
	const plan = await resolvePlan();

	// On a personal Outpost, reuse a Pim-owned bare mirror and attach a per-thread Git worktree so concurrent threads work on independent branches without cloning the full object store each time.
	const repoHash = createHash("sha256").update(repoName(thread.repo)!).digest("hex");
	const outpostWorktree = await run(["sh", "-c", OUTPOST_WORKTREE_SCRIPT, "pim-outpost-worktree", repoHash, url, repoDir, thread.ref ?? "", thread.branch ?? ""]);
	if (outpostWorktree.stdout.trim() !== "worktree") {
		// Cloud/legacy fallback: borrow objects from the machine's shared mirror when it keeps one; origin is still the broker's URL, whose credentials are this session's own.
		const mirror = (await d.compute.exec(handle, ["sh", "-c", MIRROR_SCRIPT, "pim-mirror", repoHash, url], { cwd: root, timeoutMs: 10 * 60_000 }).catch(() => null)) ?? null;
		const mirrorPath = mirror?.code === 0 ? mirror.stdout.trim() : "";
		await run(["git", "clone", "--quiet", ...(mirrorPath ? ["--reference-if-able", mirrorPath] : []), url, repoDir]);
		const clonedDefaultRes = await d.compute.exec(handle, ["git", "-C", repoDir, "symbolic-ref", "--short", "-q", "HEAD"], { cwd: root });
		const clonedDefaultBranch = clonedDefaultRes.code === 0 ? clonedDefaultRes.stdout.trim() || null : null;
		if (thread.ref) await run(["git", "-C", repoDir, "checkout", "--quiet", thread.ref]);
		if (thread.branch) {
			await run(["git", "-C", repoDir, "checkout", "--quiet", "-B", thread.branch]);
			// Remove unused clone-created local branches (e.g. `main`) while keeping `refs/remotes/origin/*` intact, so a fresh clone after remote `main` advances never leaves a stray local `main` that looks like unbacked local user work — while any local `main` explicitly created later by the user is still retained fail-closed.
			for (const staleLocal of new Set([clonedDefaultBranch, thread.ref].filter((b): b is string => Boolean(b && b !== thread.branch)))) {
				const exists = await d.compute.exec(handle, ["git", "-C", repoDir, "show-ref", "--verify", "--quiet", `refs/heads/${staleLocal}`], { cwd: root });
				if (exists.code === 0) {
					await d.compute.exec(handle, ["git", "-C", repoDir, "branch", "-D", staleLocal], { cwd: root });
				}
			}
		}
	}

	const freshHeadRes = await d.compute.exec(handle, ["git", "-C", repoDir, "rev-parse", "--verify", "HEAD"], { cwd: root });
	const freshCloneHead = freshHeadRes.code === 0 && SHA40.test(freshHeadRes.stdout.trim()) ? freshHeadRes.stdout.trim() : null;
	if (plan) {
		await restoreBundleIntoCheckout(d, ws, thread, handle, root, repoDir, plan, null, { freshCloneHead });
	}

	const gitDirRes = await d.compute.exec(handle, ["git", "-C", repoDir, "rev-parse", "--git-dir"], { cwd: root });
	const gitDir = gitDirRes.code === 0 && gitDirRes.stdout.trim() ? await resolveWorkspaceGitDir(ws, root, repoDir, gitDirRes.stdout) : `${repoDir}/.git`;
	await writeReadyMarker(gitDir, plan);
}

/**
 * Verifies and applies an autosave bundle into a repository at `repoDir`, proving prerequisites, exact requested HEAD, checkpoint coverage, exact staged index tree, and exact working tree fidelity before returning.
 *
 * Fail-closed preservation guarantees (even when retrying after an interrupted restore):
 * - Fetches bundle objects read-only into temporary refs BEFORE mutating HEAD, index, or any working-tree file.
 * - Refuses to overwrite ANY non-regenerable gitignored file whose path collides with an incoming restored path.
 * - Never runs blanket `git clean -fd` or destructive `git checkout -f` over unknown bytes: every modified or untracked file currently on disk (and the full live `.git/index`) must be cryptographically proven (`blob sha1`) to match durably backed `{ baselineHead, plan.head, worktreeSha, indexSha }` trees, otherwise fails closed leaving all live bytes untouched.
 * - Writes `.git/pim-restore-in-progress.json` before mutating the checkout and removes it only after all proofs pass.
 */
export async function restoreBundleIntoCheckout(
	d: Pick<CheckoutDeps, "compute">,
	ws: WorkspaceHandle,
	thread: ThreadRow,
	handle: ComputeHandle,
	stageRoot: string,
	repoDir: string,
	plan: AutosaveRestorePlan,
	priorInProgress?: RestoreInProgressMarker | null,
	opts?: { freshCloneHead?: string | null },
): Promise<void> {
	const exec = (cmd: string[], opts: { cwd?: string; env?: Record<string, string>; stdin?: string } = {}) =>
		d.compute.exec(handle, cmd, { cwd: opts.cwd ?? stageRoot, timeoutMs: 10 * 60_000, ...(opts.env ? { env: opts.env } : {}), ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}) });
	const fail = (reason: RestoreErrorCode, message: string): never => {
		throw new RestoreError(reason, message, restoreForensic(thread, plan, reason));
	};

	if (plan.sha256) {
		const actual = createHash("sha256").update(plan.bundle).digest("hex");
		if (actual !== plan.sha256) fail("backup_corrupt", "Autosave bundle SHA-256 mismatch");
	}
	const headerCheck = verifyGitBundleBytes(plan.bundle, {
		headSha: plan.head,
		worktreeSha: plan.manifest?.worktreeSha ?? null,
		indexSha: plan.manifest?.indexSha ?? null,
		headRef: plan.manifest?.refs?.head ?? "HEAD",
		worktreeRef: plan.manifest?.refs?.worktree ?? "refs/pim-autosave/worktree",
		indexRef: plan.manifest?.refs?.index ?? "refs/pim-autosave/index",
		prerequisites: plan.manifest?.prerequisites,
	});
	if (!headerCheck.ok) {
		throw new RestoreError("backup_corrupt", headerCheck.error, restoreForensic(thread, plan, "backup_corrupt"));
	}

	const prereqs = plan.manifest?.prerequisites ?? headerCheck.prerequisites;
	for (const prereq of prereqs) {
		const has = await exec(["git", "-C", repoDir, "cat-file", "-e", `${prereq}^{commit}`]);
		if (has.code !== 0) {
			fail("prerequisite_missing", `Incremental autosave prerequisite commit ${prereq} is missing from cloned repository`);
		}
	}

	// Stage restore bundle and verification index inside `.git/` (or `/workspace/.pim-gitdir` for linked worktrees) so they never appear as untracked files in the working tree (even when `stageRoot === repoDir`).
	const gitDirRes = await exec(["git", "-C", repoDir, "rev-parse", "--git-dir"]);
	const gitDir = gitDirRes.code === 0 ? await resolveWorkspaceGitDir(ws, stageRoot, repoDir, gitDirRes.stdout) : "";
	const restoreOpId = randomBytes(6).toString("hex");
	const restoreStageDir = gitDir ? `${gitDir}/pim-restore-${restoreOpId}` : stageRoot;
	const bundle = `${restoreStageDir}/.pim-restore.bundle`;
	const verifyIndex = `${restoreStageDir}/.pim-restore-verify.index`;
	const inProgressPath = gitDir ? `${gitDir}/${RESTORE_IN_PROGRESS_FILE}` : null;
	if (gitDir) await exec(["mkdir", "-p", restoreStageDir]);

	const localFetchedRefs: string[] = [];
	let completed = false;
	let wroteInProgress = false;
	await ws.writeFile(bundle, plan.bundle, 0o600);
	try {
		const verified = await exec(["git", "-C", repoDir, "bundle", "verify", bundle]);
		if (verified.code !== 0) {
			fail("backup_corrupt", `Autosave bundle verification failed: ${(verified.stderr || verified.stdout).trim().slice(0, 300)}`);
		}

		const listed = await exec(["git", "-C", repoDir, "bundle", "list-heads", bundle]);
		if (listed.code !== 0) {
			fail("backup_corrupt", `Couldn't read autosave bundle refs: ${(listed.stderr || listed.stdout).trim().slice(0, 300)}`);
		}
		const refs = new Set(
			listed.stdout
				.split("\n")
				.map((l) => l.trim().split(/\s+/)[1])
				.filter((r): r is string => Boolean(r)),
		);
		const candidateRefs = new Set<string>(["refs/pim-autosave/head", "refs/pim-autosave/worktree", "refs/pim-autosave/index"]);
		if (plan.manifest?.refs?.head) candidateRefs.add(plan.manifest.refs.head);
		if (plan.manifest?.refs?.worktree) candidateRefs.add(plan.manifest.refs.worktree);
		if (plan.manifest?.refs?.index) candidateRefs.add(plan.manifest.refs.index);

		const fetchSpecs: string[] = [];
		if (refs.has("HEAD")) fetchSpecs.push("HEAD");
		for (const ref of candidateRefs) {
			if (refs.has(ref)) {
				const localRef = `refs/pim-restore/${restoreOpId}/${localFetchedRefs.length}`;
				fetchSpecs.push(`${ref}:${localRef}`);
				localFetchedRefs.push(localRef);
			}
		}
		if (fetchSpecs.length === 0) fail("backup_corrupt", "Autosave bundle contains no restorable refs");

		// Fetch bundle objects into `.git/objects` FIRST (strictly read-only wrt HEAD, index, and working tree) so we can cryptographically verify every existing file on disk before mutating anything!
		const fetched = await exec(["git", "-C", repoDir, "fetch", "--quiet", bundle, ...fetchSpecs]);
		if (fetched.code !== 0) {
			fail("backup_corrupt", `Failed to fetch autosave bundle: ${(fetched.stderr || fetched.stdout).trim().slice(0, 300)}`);
		}

		const curHeadRes = await exec(["git", "-C", repoDir, "rev-parse", "--verify", "HEAD"]);
		const currentHead = curHeadRes.code === 0 ? curHeadRes.stdout.trim() : "";
		const freshCloneHead = opts?.freshCloneHead && SHA40.test(opts.freshCloneHead) ? opts.freshCloneHead : null;
		const worktreeSha = plan.manifest?.worktreeSha ?? null;
		const indexSha = plan.manifest?.indexSha ?? null;

		// Helper: proves whether a commit SHA is durably covered by the backup plan (`plan.head` or its ancestry), immutable recorded `baseSha`, or an explicit `freshCloneHead` passed directly from a fresh `git clone` — NEVER trusting mutable cached `refs/remotes/origin/*` pointers!
		const isCommitDurablyCovered = async (sha: string): Promise<boolean> => {
			if (!SHA40.test(sha)) return false;
			if (sha === plan.head || (thread.baseSha && sha === thread.baseSha) || (freshCloneHead && sha === freshCloneHead)) return true;
			const anc = await exec(["git", "-C", repoDir, "merge-base", "--is-ancestor", sha, plan.head]);
			if (anc.code === 0) return true;
			return false;
		};

		// 0a. Refuse to rewind a checkout whose HEAD is a new commit not durably covered by the restore snapshot or recorded base!
		if (currentHead && !(await isCommitDurablyCovered(currentHead))) {
			throw new RestoreError(
				"backup_inconsistent",
				`Existing checkout HEAD ${currentHead.slice(0, 12)} is a new commit not covered by restore snapshot ${plan.head.slice(0, 12)} or base; refusing to rewind live work`,
				restoreForensic(thread, plan, "backup_inconsistent"),
			);
		}

		// 0b. Refuse to restore over a checkout containing unbacked side branches, any local tags (including annotated tags on baseSha), or git stashes!
		const activeBranchRes = await exec(["git", "-C", repoDir, "symbolic-ref", "--short", "-q", "HEAD"]);
		const activeBranch = activeBranchRes.code === 0 ? activeBranchRes.stdout.trim() || null : null;
		const originHeadSym = await exec(["git", "-C", repoDir, "symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]);
		const originDefaultBranch = originHeadSym.code === 0 && originHeadSym.stdout.trim().startsWith("origin/") ? originHeadSym.stdout.trim().slice("origin/".length) : null;
		const wtListRes = await exec(["git", "-C", repoDir, "worktree", "list", "--porcelain"]);
		const verifiedSiblings = typeof ws.verifiedSiblingWorktrees === "function" ? await ws.verifiedSiblingWorktrees().catch(() => null) : null;
		if (wtListRes.code === 0 && unverifiedLinkedWorktrees(wtListRes.stdout, verifiedSiblings).length > 0) {
			throw new RestoreError(
				"backup_inconsistent",
				"Existing checkout has unverified linked git worktrees; refusing to overwrite workspace",
				restoreForensic(thread, plan, "backup_inconsistent"),
			);
		}
		const siblingBranches = wtListRes.code === 0 ? verifiedSiblingWorktreeBranches(wtListRes.stdout, verifiedSiblings) : new Set<string>();
		const allLocalRefs = await exec(["git", "-C", repoDir, "for-each-ref", "--format=%(objectname)\t%(refname)", "refs/heads", "refs/tags", "refs/stash"]);
		if (allLocalRefs.code === 0) {
			for (const line of allLocalRefs.stdout.split("\n")) {
				if (!line.trim()) continue;
				const [sha, ref] = line.split("\t");
				if (!sha || !ref) continue;
				if (ref === "refs/stash") {
					throw new RestoreError("backup_inconsistent", "Existing checkout contains local git stash (refs/stash); refusing to overwrite workspace", restoreForensic(thread, plan, "backup_inconsistent"));
				}
				if (ref.startsWith("refs/tags/")) {
					throw new RestoreError(
						"backup_inconsistent",
						`Existing checkout contains local tag ${ref} (${sha.slice(0, 12)}) not covered by HEAD restore snapshot; refusing to overwrite workspace`,
						restoreForensic(thread, plan, "backup_inconsistent"),
					);
				}
				if (ref.startsWith("refs/heads/")) {
					const name = ref.slice("refs/heads/".length);
					if (name === activeBranch && (await isCommitDurablyCovered(sha))) continue;
					if (siblingBranches.has(name)) continue;
					const matchesBaseline = (thread.baseSha && sha === thread.baseSha) || (freshCloneHead && sha === freshCloneHead);
					if (matchesBaseline && ((originDefaultBranch !== null && name === originDefaultBranch) || (thread.ref && name === thread.ref))) continue;
					throw new RestoreError(
						"backup_inconsistent",
						`Existing checkout has unbacked local branch ${ref} (${sha.slice(0, 12)}) not covered by restore snapshot; refusing to overwrite workspace`,
						restoreForensic(thread, plan, "backup_inconsistent"),
					);
				}
			}
		}

		// Only include a baseline tree if that baseline commit is ITSELF durably covered (never include an ephemeral uncovered `currentHead`!).
		const rawBaseline = priorInProgress?.baselineHead && SHA40.test(priorInProgress.baselineHead) ? priorInProgress.baselineHead : currentHead;
		const durableBaselineHead = rawBaseline && (await isCommitDurablyCovered(rawBaseline)) ? rawBaseline : null;

		// Build exact path & blob sets for incoming target trees and all DURABLY proven snapshot/baseline trees.
		const listBlobs = async (commitSha: string | null | undefined): Promise<Map<string, string>> => {
			if (!commitSha || !SHA40.test(commitSha)) return new Map();
			const r = await exec(["git", "-C", repoDir, "ls-tree", "-r", "-z", commitSha]);
			return r.code === 0 ? parseLsTreeZ(r.stdout) : new Map();
		};
		const [headBlobs, wtBlobs, idxBlobs, baseBlobs, freshBlobs] = await Promise.all([
			listBlobs(plan.head),
			listBlobs(worktreeSha),
			listBlobs(indexSha),
			listBlobs(durableBaselineHead),
			freshCloneHead && freshCloneHead !== durableBaselineHead ? listBlobs(freshCloneHead) : Promise.resolve(new Map<string, string>()),
		]);
		const finalWorktreePaths = new Set<string>(worktreeSha ? wtBlobs.keys() : headBlobs.keys());
		const incomingPaths = new Set<string>([...headBlobs.keys(), ...wtBlobs.keys()]);
		const knownBlobs = new Map<string, Set<string>>();
		const durableTrees: Map<string, string>[] = [];
		const addKnown = (m: Map<string, string>) => {
			if (m.size === 0) return;
			durableTrees.push(m);
			for (const [p, sha] of m) {
				let s = knownBlobs.get(p);
				if (!s) {
					s = new Set();
					knownBlobs.set(p, s);
				}
				s.add(sha);
			}
		};
		addKnown(headBlobs);
		addKnown(wtBlobs);
		addKnown(idxBlobs);
		addKnown(baseBlobs);
		addKnown(freshBlobs);

		// Inspect current working tree BEFORE mutating a single file.
		const stBefore = await exec(["git", "-C", repoDir, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"]);
		if (stBefore.code !== 0) {
			fail("backup_inconsistent", `Couldn't inspect existing checkout before restore: ${(stBefore.stderr || stBefore.stdout).trim().slice(0, 200)}`);
		}
		const { dirtyTracked, untracked, ignoredNonCache } = parseRestoreStatus(stBefore.stdout);

		// 1. Refuse to overwrite ANY non-regenerable gitignored path that collides with an incoming restored file/directory!
		for (const ignPath of ignoredNonCache) {
			for (const targetPath of incomingPaths) {
				if (pathsCollide(ignPath, targetPath)) {
					fail("backup_inconsistent", `Existing gitignored path "${ignPath}" collides with incoming restored snapshot path "${targetPath}"; refusing to overwrite local file`);
				}
			}
		}

		// 2a. Verify ENTIRE live `.git/index` against durable snapshot/baseline blobs (catches staged-only unique bytes even when working-tree files match HEAD!).
		const liveIndexTreeRes = await exec(["git", "-C", repoDir, "write-tree"]);
		if (liveIndexTreeRes.code !== 0 || !SHA40.test(liveIndexTreeRes.stdout.trim())) {
			fail("backup_inconsistent", `Couldn't verify live git index before restore: ${(liveIndexTreeRes.stderr || liveIndexTreeRes.stdout).trim().slice(0, 200)}`);
		}
		const liveIndexBlobs = await listBlobs(liveIndexTreeRes.stdout.trim());
		for (const [p, blobSha] of liveIndexBlobs) {
			if (!knownBlobs.get(p)?.has(blobSha)) {
				throw new RestoreError(
					"backup_inconsistent",
					`Existing checkout staged index contains unbacked bytes for "${p}" not covered by restore snapshot; refusing to overwrite live index`,
					restoreForensic(thread, plan, "backup_inconsistent"),
				);
			}
		}
		// Also refuse if an unbacked staged deletion removed a file present in every durable tree.
		for (const p of knownBlobs.keys()) {
			if (!liveIndexBlobs.has(p) && durableTrees.length > 0 && durableTrees.every((m) => m.has(p))) {
				throw new RestoreError(
					"backup_inconsistent",
					`Existing checkout staged index has unbacked deletion of "${p}"; refusing to overwrite live index`,
					restoreForensic(thread, plan, "backup_inconsistent"),
				);
			}
		}

		// 2b. Prove EVERY dirty tracked or untracked file currently on disk is cryptographically covered by durable snapshot/baseline trees (ZERO unknown/new bytes!).
		const candidatePaths = [...new Set([...dirtyTracked, ...untracked])];
		const provenStrayUntracked: string[] = [];
		if (candidatePaths.length > 0) {
			const hashed = await exec(["node", "-e", HASH_DISK_PATHS_NODE], { cwd: repoDir, stdin: JSON.stringify(candidatePaths) });
			if (hashed.code !== 0) {
				fail("backup_inconsistent", `Couldn't verify existing checkout files before restore: ${(hashed.stderr || hashed.stdout).trim().slice(0, 200)}`);
			}
			let diskMap: Record<string, { kind: string; sha?: string; detail?: string }>;
			try {
				diskMap = JSON.parse(hashed.stdout);
			} catch {
				throw new RestoreError("backup_inconsistent", "Malformed disk verification output during restore", restoreForensic(thread, plan, "backup_inconsistent"));
			}
			for (const p of candidatePaths) {
				const info = diskMap[p];
				if (!info) throw new RestoreError("backup_inconsistent", `Unverified local path "${p}" present during restore; refusing to overwrite`, restoreForensic(thread, plan, "backup_inconsistent"));
				if (info.kind === "missing") {
					// A deletion is only snapshot-owned if at least one durable tree also omits this path.
					const absentInDurable = durableTrees.some((m) => !m.has(p));
					if (!absentInDurable) {
						fail("backup_inconsistent", `Existing checkout has unbacked local deletion of "${p}"; refusing to overwrite live state`);
					}
					continue;
				}
				if (info.kind !== "blob" || !info.sha || !knownBlobs.get(p)?.has(info.sha)) {
					fail("backup_inconsistent", `Existing checkout contains unbacked/unknown local file or edit "${p}" not covered by restore snapshot; refusing to overwrite or delete live bytes`);
				}
			}
			for (const u of untracked) {
				if (!finalWorktreePaths.has(u)) provenStrayUntracked.push(u);
			}
		}

		// Mark restore in progress right before mutating refs or working tree (recording durableBaselineHead so retries keep the exact provenance set).
		if (inProgressPath) {
			await writeMarkerJson(ws, inProgressPath, {
				threadId: thread.threadId,
				head: plan.head,
				baselineHead: durableBaselineHead,
				objectKey: plan.objectKey ?? null,
				startedAt: priorInProgress?.startedAt ?? Date.now(),
			} satisfies RestoreInProgressMarker);
			wroteInProgress = true;
		}

		// Remove ONLY proven snapshot-owned stray untracked files (never blanket `git clean -fd`).
		for (const stray of provenStrayUntracked) {
			await exec(["rm", "-f", "--", stray], { cwd: repoDir });
		}

		// Safe to check out plan.head now: Check 1 proved zero colliding ignored files and Check 2 proved zero unknown/unbacked bytes.
		const checkedOut = await exec(["git", "-C", repoDir, "checkout", "--quiet", ...(candidatePaths.length > 0 ? ["-f"] : []), "-B", thread.branch ?? "restored", plan.head]);
		if (checkedOut.code !== 0) {
			fail("head_mismatch", `Failed to check out restored commit ${plan.head}: ${(checkedOut.stderr || checkedOut.stdout).trim().slice(0, 300)}`);
		}

		const headRes = await exec(["git", "-C", repoDir, "rev-parse", "HEAD"]);
		const actualHead = headRes.code === 0 ? headRes.stdout.trim() : "";
		if (actualHead !== plan.head) {
			fail("head_mismatch", `Restored HEAD ${actualHead || "(empty)"} does not match expected autosave head ${plan.head}`);
		}

		// Refuse a stale autosave that is behind the thread's latest recorded checkpoint.
		if (plan.expectedCheckpointSha && plan.expectedCheckpointSha !== plan.head) {
			const covered = await exec(["git", "-C", repoDir, "merge-base", "--is-ancestor", plan.expectedCheckpointSha, plan.head]);
			if (covered.code !== 0) {
				fail("checkpoint_mismatch", `Autosave head ${plan.head.slice(0, 12)} does not include latest checkpoint ${plan.expectedCheckpointSha.slice(0, 12)}; refusing stale rollback`);
			}
		}

		const headTree = (await exec(["git", "-C", repoDir, "rev-parse", "HEAD^{tree}"])).stdout.trim();

		if (worktreeSha || indexSha) {
			// 1. Restore working tree (tracked edits, deletions, staged files, and untracked source files).
			if (worktreeSha) {
				const wtCheck = await exec(["git", "-C", repoDir, "rev-parse", "--verify", `${worktreeSha}^{commit}`]);
				if (wtCheck.code !== 0) fail("worktree_mismatch", `Autosave bundle is missing worktree snapshot commit ${worktreeSha}`);
				const applyWt = await exec(["git", "-C", repoDir, "read-tree", "--reset", "-u", worktreeSha]);
				if (applyWt.code !== 0) fail("worktree_mismatch", `Failed to apply worktree snapshot: ${(applyWt.stderr || applyWt.stdout).trim().slice(0, 300)}`);
			}

			// 2. Restore exact staged index state (WITHOUT `-u` so the restored working tree stays untouched!).
			const indexTarget = indexSha ?? plan.head;
			if (indexSha) {
				const idxCheck = await exec(["git", "-C", repoDir, "rev-parse", "--verify", `${indexSha}^{commit}`]);
				if (idxCheck.code !== 0) fail("index_mismatch", `Autosave bundle is missing index snapshot commit ${indexSha}`);
			}
			const applyIdx = await exec(["git", "-C", repoDir, "read-tree", "--reset", indexTarget]);
			if (applyIdx.code !== 0) fail("index_mismatch", `Failed to restore index state: ${(applyIdx.stderr || applyIdx.stdout).trim().slice(0, 300)}`);

			// 3. Prove HEAD is unchanged.
			const headAfter = (await exec(["git", "-C", repoDir, "rev-parse", "HEAD"])).stdout.trim();
			if (headAfter !== plan.head) fail("head_mismatch", `HEAD changed during worktree restore (${headAfter} !== ${plan.head})`);

			// 4. Independently prove the restored staged index tree matches `manifest.indexTree` (or `HEAD^{tree}` when nothing was staged).
			const expectedIndexTree = plan.manifest?.indexTree ?? headTree;
			const actualIndexTree = (await exec(["git", "-C", repoDir, "write-tree"])).stdout.trim();
			if (actualIndexTree !== expectedIndexTree) {
				fail("index_mismatch", `Restored index tree ${actualIndexTree} does not match expected staged index tree ${expectedIndexTree}`);
			}

			// 5. Independently prove the restored working tree matches `manifest.worktreeTree`.
			if (plan.manifest?.worktreeTree) {
				const env = { GIT_INDEX_FILE: verifyIndex };
				const seed = await exec(["git", "-C", repoDir, "read-tree", indexTarget], { env });
				if (seed.code !== 0) fail("worktree_mismatch", "Couldn't verify restored worktree (read-tree failed)");
				const addTracked = await exec(["git", "-C", repoDir, "add", "-u"], { env });
				if (addTracked.code !== 0) fail("worktree_mismatch", "Couldn't verify restored worktree (add -u failed)");
				const st = await exec(["git", "-C", repoDir, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { env });
				if (st.code !== 0) fail("worktree_mismatch", "Couldn't verify restored worktree (git status failed)");
				const untrackedNow = parseUntrackedIncluded(st.stdout);
				if (untrackedNow.length > 0) {
					const addUntracked = await exec(["git", "-C", repoDir, "add", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, stdin: `${untrackedNow.join("\0")}\0` });
					if (addUntracked.code !== 0) fail("worktree_mismatch", "Couldn't verify restored worktree (add untracked failed)");
				}
				const actualTree = (await exec(["git", "-C", repoDir, "write-tree"], { env })).stdout.trim();
				if (actualTree !== plan.manifest.worktreeTree) {
					fail("worktree_mismatch", `Restored working tree ${actualTree} does not match expected snapshot tree ${plan.manifest.worktreeTree}`);
				}
			}
		}

		completed = true;
	} finally {
		for (const ref of localFetchedRefs) {
			await exec(["git", "-C", repoDir, "update-ref", "-d", ref]).catch(() => {});
		}
		if (completed && inProgressPath && (wroteInProgress || priorInProgress)) {
			if (typeof ws.remove === "function") await ws.remove(inProgressPath).catch(() => {});
			else await exec(["rm", "-f", inProgressPath]).catch(() => {});
		}
		if (gitDir) await exec(["rm", "-rf", restoreStageDir]).catch(() => {});
		else await exec(["rm", "-f", bundle, verifyIndex]).catch(() => {});
	}
}
