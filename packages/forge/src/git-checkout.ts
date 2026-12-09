// Makes the sandbox's checkout through the git broker: the workspace holds a bounded `pimgit_` grant and a credential helper that trades it for fresh ones, never a git host credential.
// When restoring a reprovisioned sandbox from a durable autosave bundle, proves bundle integrity, prerequisites, requested HEAD, checkpoint coverage, and dirty/untracked worktree fidelity before reporting success.
import { workspaceCredentialHelper, workspaceGitAuthDir } from "@pim/coding/git-broker/workspace-credential";
import { WORKSPACE_ROOT, workspaceRoot } from "@pim/coding/workspace/types";
import { createHash, randomBytes } from "node:crypto";
import {
	type AutosaveRestorePlan,
	RestoreError,
	type RestoreErrorCode,
	type RestoreForensics,
	classifyUntrackedPath,
	isGitBundleBytes,
} from "./autosave-policy";
import { type ComputeProvider, type ComputeHandle } from "./compute";
import { repoName } from "./authz";
import { ForgeError } from "./errors";
import { type ThreadRow } from "./store";
import { type Credentials } from "./tokens";

/** Where the checkout is in a sandbox whose root is `/workspace`. */
export const REPO_DIR = `${WORKSPACE_ROOT}/repo`;

/** Where the checkout is in the sandbox of `handle`: `repoDir` when one is given, else `repo` under the workspace's own root (`workspaceRoot`). */
export async function repoDirOf(compute: ComputeProvider, handle: ComputeHandle, repoDir?: string): Promise<string> {
	return repoDir ?? `${workspaceRoot(await compute.workspace?.(handle))}/repo`;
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

/** Whether what git printed says the host rate limited the request or was briefly down: worth trying again. A missing repository or a refused login is not. */
export const gitRateLimited = (message: string): boolean => /error: (429|502|503|504)\b|HTTP (429|502|503|504)\b|RPC failed|rate limit|Too Many Requests|\b(502|503|504)\b.*(Bad Gateway|Unavailable|Timeout)/i.test(message);

/**
 * Writes the credential helper and a fresh host-authorized push-scoped grant into the workspace.
 * Verifies the thread is still live (not archived, aborted, or owned by a suspended user) before minting a new grant, so revoked threads never receive fresh credentials.
 */
export async function refreshGitCredentials(d: CheckoutDeps, thread: ThreadRow, handle: ComputeHandle): Promise<string> {
	const name = repoName(thread.repo);
	if (!name || !d.compute.workspace) throw new ForgeError("invalid", `Not a repository: ${thread.repo}`);
	const ws = await d.compute.workspace(handle);
	const url = `${d.publicUrl.replace(/\/$/, "")}/api/coding/git/${name}.git`;
	const token =
		typeof d.credentials.mintLiveGitToken === "function"
			? await d.credentials.mintLiveGitToken(thread.threadId, { repo: name, scope: "push", ttlMs: d.ttlMs, ownerId: thread.ownerId })
			: d.credentials.gitToken(thread, { repo: name, scope: "push", ttlMs: d.ttlMs });
	const enc = (s: string) => new TextEncoder().encode(s);
	const authDir = workspaceGitAuthDir(workspaceRoot(ws));
	await ws.writeFile(`${authDir}/helper.mjs`, enc(workspaceCredentialHelper), 0o700);
	await ws.writeFile(`${authDir}/credential.json`, enc(JSON.stringify({ url, token })), 0o600);
	return url;
}

const restoreForensic = (thread: ThreadRow, plan: AutosaveRestorePlan, reason: RestoreErrorCode): RestoreForensics => ({
	threadId: thread.threadId,
	reason,
	expectedHead: plan.expectedCheckpointSha ?? plan.head,
	autosaveHead: plan.head,
	autosaveKey: plan.objectKey ?? null,
	latestCheckpointSha: plan.expectedCheckpointSha ?? null,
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

/**
 * Writes the credential helper and a push-scoped grant, clones the repository through the broker at the thread's ref, and checks out its own branch. Idempotent: an existing checkout is left alone.
 * `restore` is the thread's last durable autosave bundle (or an async resolver that loads it when a fresh checkout is needed): the work the clone doesn't have is verified, restored, and proven before returning.
 */
export async function prepareCheckout(
	d: CheckoutDeps,
	thread: ThreadRow,
	handle: ComputeHandle,
	restore?: AutosaveRestorePlan | (() => Promise<AutosaveRestorePlan | null>) | null,
): Promise<void> {
	const url = await refreshGitCredentials(d, thread, handle);
	const ws = await d.compute.workspace!(handle);
	const root = workspaceRoot(ws);
	const repoDir = `${root}/repo`;
	const delays = d.retryDelaysMs ?? GIT_RETRY_DELAYS_MS;
	const run = async (cmd: string[], opts: { env?: Record<string, string>; stdin?: string } = {}) => {
		// A clone or fetch is asked again, after a pause, while the host is rate limiting or briefly down.
		const talks = cmd.includes("clone") || cmd.includes("fetch");
		for (let attempt = 0; ; attempt++) {
			const r = await d.compute.exec(handle, cmd, { cwd: root, timeoutMs: 10 * 60_000, ...(opts.env ? { env: opts.env } : {}), ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}) });
			if (r.code === 0) return r;
			const said = (r.stderr || r.stdout).replace(/pimgit_[\w.-]+/g, "[redacted]");
			if (!talks || attempt >= delays.length || !gitRateLimited(said)) throw new ForgeError("conflict", `${cmd.slice(0, 2).join(" ")} failed: ${said.slice(-300)}`);
			await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
		}
	};
	const present = (await d.compute.exec(handle, ["test", "-d", `${repoDir}/.git`], { cwd: root })).code === 0;
	if (present) return;

	// Resolve and validate any expected autosave BEFORE cloning base so missing/corrupt backups fail immediately and never leave a silent base clone.
	const plan = typeof restore === "function" ? await restore() : (restore ?? null);
	if (plan) {
		if (!isGitBundleBytes(plan.bundle)) {
			throw new RestoreError("backup_corrupt", "Autosave payload is not a valid git bundle; refusing to clone base", restoreForensic(thread, plan, "backup_corrupt"));
		}
		if (plan.sha256) {
			const actual = createHash("sha256").update(plan.bundle).digest("hex");
			if (actual !== plan.sha256) {
				throw new RestoreError("backup_corrupt", "Autosave bundle checksum mismatch; refusing to clone base", restoreForensic(thread, plan, "backup_corrupt"));
			}
		}
	}

	await run(["git", "config", "--global", `credential.${url}.helper`, `!node ${workspaceGitAuthDir(root)}/helper.mjs`]);
	// Without this git doesn't tell the helper which repository it is asked for, and the helper then hands out nothing.
	await run(["git", "config", "--global", `credential.${url}.useHttpPath`, "true"]);
	// A clone borrows the objects of the machine's shared mirror when it keeps one; origin is still the broker's URL, whose credentials are this session's own.
	const mirror = (await d.compute.exec(handle, ["sh", "-c", MIRROR_SCRIPT, "pim-mirror", createHash("sha256").update(repoName(thread.repo)!).digest("hex"), url], { cwd: root, timeoutMs: 10 * 60_000 }).catch(() => null)) ?? null;
	const mirrorPath = mirror?.code === 0 ? mirror.stdout.trim() : "";
	await run(["git", "clone", "--quiet", ...(mirrorPath ? ["--reference-if-able", mirrorPath] : []), url, repoDir]);
	if (thread.ref) await run(["git", "-C", repoDir, "checkout", "--quiet", thread.ref]);
	if (thread.branch) await run(["git", "-C", repoDir, "checkout", "--quiet", "-B", thread.branch]);

	if (plan) {
		await restoreBundleIntoCheckout(d, ws, thread, handle, root, repoDir, plan);
	}
}

/**
 * Verifies and applies an autosave bundle into a freshly cloned repository at `repoDir`, proving prerequisites, exact requested HEAD, checkpoint coverage, and dirty/untracked worktree integrity before returning.
 */
export async function restoreBundleIntoCheckout(
	d: Pick<CheckoutDeps, "compute">,
	ws: Awaited<ReturnType<NonNullable<ComputeProvider["workspace"]>>>,
	thread: ThreadRow,
	handle: ComputeHandle,
	stageRoot: string,
	repoDir: string,
	plan: AutosaveRestorePlan,
): Promise<void> {
	const exec = (cmd: string[], opts: { env?: Record<string, string>; stdin?: string } = {}) =>
		d.compute.exec(handle, cmd, { cwd: stageRoot, timeoutMs: 10 * 60_000, ...(opts.env ? { env: opts.env } : {}), ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}) });
	const fail = (reason: RestoreErrorCode, message: string): never => {
		throw new RestoreError(reason, message, restoreForensic(thread, plan, reason));
	};

	if (!isGitBundleBytes(plan.bundle)) fail("backup_corrupt", "Autosave payload is not a valid git bundle");
	if (plan.sha256) {
		const actual = createHash("sha256").update(plan.bundle).digest("hex");
		if (actual !== plan.sha256) fail("backup_corrupt", "Autosave bundle SHA-256 mismatch");
	}

	const prereqs = plan.manifest?.prerequisites ?? [];
	for (const prereq of prereqs) {
		const has = await exec(["git", "-C", repoDir, "cat-file", "-e", `${prereq}^{commit}`]);
		if (has.code !== 0) {
			fail("prerequisite_missing", `Incremental autosave prerequisite commit ${prereq} is missing from cloned repository`);
		}
	}

	// Stage restore bundle and verification index inside `.git/` so they never appear as untracked files in the working tree (even when `stageRoot === repoDir`).
	const gitDirRes = await exec(["git", "-C", repoDir, "rev-parse", "--absolute-git-dir"]);
	const gitDir = gitDirRes.code === 0 ? gitDirRes.stdout.trim() : "";
	const restoreStageDir = gitDir ? `${gitDir}/pim-restore-${randomBytes(6).toString("hex")}` : stageRoot;
	const bundle = `${restoreStageDir}/.pim-restore.bundle`;
	const verifyIndex = `${restoreStageDir}/.pim-restore-verify.index`;
	if (gitDir) await exec(["mkdir", "-p", restoreStageDir]);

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
		const fetchSpecs: string[] = [];
		if (refs.has("HEAD")) fetchSpecs.push("HEAD");
		for (const ref of ["refs/pim-autosave/head", "refs/pim-autosave/worktree", "refs/pim-autosave/index"]) {
			if (refs.has(ref)) fetchSpecs.push(`${ref}:${ref}`);
		}
		if (fetchSpecs.length === 0) fail("backup_corrupt", "Autosave bundle contains no restorable refs");

		const fetched = await exec(["git", "-C", repoDir, "fetch", "--quiet", bundle, ...fetchSpecs]);
		if (fetched.code !== 0) {
			fail("backup_corrupt", `Failed to fetch autosave bundle: ${(fetched.stderr || fetched.stdout).trim().slice(0, 300)}`);
		}

		const checkedOut = await exec(["git", "-C", repoDir, "checkout", "--quiet", "-B", thread.branch ?? "restored", plan.head]);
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

		// Restore uncommitted tracked and untracked changes while keeping HEAD and staged index exact.
		const worktreeSha = plan.manifest?.worktreeSha ?? null;
		const indexSha = plan.manifest?.indexSha ?? null;
		if (worktreeSha) {
			const wtCheck = await exec(["git", "-C", repoDir, "rev-parse", "--verify", `${worktreeSha}^{commit}`]);
			if (wtCheck.code !== 0) fail("worktree_mismatch", `Autosave bundle is missing worktree snapshot commit ${worktreeSha}`);
			const applyWt = await exec(["git", "-C", repoDir, "read-tree", "--reset", "-u", worktreeSha]);
			if (applyWt.code !== 0) fail("worktree_mismatch", `Failed to apply worktree snapshot: ${(applyWt.stderr || applyWt.stdout).trim().slice(0, 300)}`);

			const indexTarget = indexSha ?? plan.head;
			if (indexSha) {
				const idxCheck = await exec(["git", "-C", repoDir, "rev-parse", "--verify", `${indexSha}^{commit}`]);
				if (idxCheck.code !== 0) fail("worktree_mismatch", `Autosave bundle is missing index snapshot commit ${indexSha}`);
			}
			const applyIdx = await exec(["git", "-C", repoDir, "read-tree", "--reset", indexTarget]);
			if (applyIdx.code !== 0) fail("worktree_mismatch", `Failed to restore index state: ${(applyIdx.stderr || applyIdx.stdout).trim().slice(0, 300)}`);

			// Prove restored HEAD and bit-for-bit working tree fidelity against the manifest's recorded worktree tree hash.
			const headAfter = (await exec(["git", "-C", repoDir, "rev-parse", "HEAD"])).stdout.trim();
			if (headAfter !== plan.head) fail("head_mismatch", `HEAD changed during worktree restore (${headAfter} !== ${plan.head})`);

			if (plan.manifest?.worktreeTree) {
				const env = { GIT_INDEX_FILE: verifyIndex };
				const seed = await exec(["git", "-C", repoDir, "read-tree", indexSha ?? plan.head], { env });
				if (seed.code !== 0) fail("worktree_mismatch", "Couldn't verify restored worktree (read-tree failed)");
				const addTracked = await exec(["git", "-C", repoDir, "add", "-u"], { env });
				if (addTracked.code !== 0) fail("worktree_mismatch", "Couldn't verify restored worktree (add -u failed)");
				const st = await exec(["git", "-C", repoDir, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { env });
				if (st.code !== 0) fail("worktree_mismatch", "Couldn't verify restored worktree (git status failed)");
				const untracked = parseUntrackedIncluded(st.stdout);
				if (untracked.length > 0) {
					const addUntracked = await exec(["git", "-C", repoDir, "add", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, stdin: `${untracked.join("\0")}\0` });
					if (addUntracked.code !== 0) fail("worktree_mismatch", "Couldn't verify restored worktree (add untracked failed)");
				}
				const actualTree = (await exec(["git", "-C", repoDir, "write-tree"], { env })).stdout.trim();
				if (actualTree !== plan.manifest.worktreeTree) {
					fail("worktree_mismatch", `Restored working tree ${actualTree} does not match expected snapshot tree ${plan.manifest.worktreeTree}`);
				}
			}
		}
	} finally {
		for (const ref of ["refs/pim-autosave/head", "refs/pim-autosave/worktree", "refs/pim-autosave/index"]) {
			await exec(["git", "-C", repoDir, "update-ref", "-d", ref]).catch(() => {});
		}
		if (gitDir) await exec(["rm", "-rf", restoreStageDir]).catch(() => {});
		else await exec(["rm", "-f", bundle, verifyIndex]).catch(() => {});
	}
}
