// Makes the sandbox's checkout through the git broker: the workspace holds a bounded `pimgit_` grant and a credential helper that trades it for fresh ones, never a git host credential.
// Writes durable completion/in-progress markers under `.git/` so an interrupted or partial restore can never be bypassed on retry while completed workspaces with new edits are never destructively overwritten.
import { workspaceCredentialHelper, workspaceGitAuthDir } from "@pim/coding/git-broker/workspace-credential";
import { WORKSPACE_ROOT, workspaceRoot } from "@pim/coding/workspace/types";
import { createHash, randomBytes } from "node:crypto";
import {
	type AutosaveRestorePlan,
	RestoreError,
	type RestoreErrorCode,
	type RestoreForensics,
	classifyUntrackedPath,
	verifyGitBundleBytes,
} from "./autosave-policy";
import { type ComputeProvider, type ComputeHandle } from "./compute";
import { repoName } from "./authz";
import { ForgeError } from "./errors";
import { type ThreadRow } from "./store";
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

const SHA40 = /^[0-9a-f]{40}$/i;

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
	const url = await refreshGitCredentials(d, thread, handle);
	const ws = await d.compute.workspace!(handle);
	const root = workspaceRoot(ws);
	const repoDir = `${root}/repo`;
	const delays = d.retryDelaysMs ?? GIT_RETRY_DELAYS_MS;
	const run = async (cmd: string[], opts: { env?: Record<string, string>; stdin?: string } = {}) => {
		const talks = cmd.includes("clone") || cmd.includes("fetch");
		for (let attempt = 0; ; attempt++) {
			const r = await d.compute.exec(handle, cmd, { cwd: root, timeoutMs: 10 * 60_000, ...(opts.env ? { env: opts.env } : {}), ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}) });
			if (r.code === 0) return r;
			const said = (r.stderr || r.stdout).replace(/pimgit_[\w.-]+/g, "[redacted]");
			if (!talks || attempt >= delays.length || !gitRateLimited(said)) throw new ForgeError("conflict", `${cmd.slice(0, 2).join(" ")} failed: ${said.slice(-300)}`);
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

	const present = (await d.compute.exec(handle, ["test", "-d", `${repoDir}/.git`], { cwd: root })).code === 0;
	if (present) {
		const gitDirRes = await d.compute.exec(handle, ["git", "-C", repoDir, "rev-parse", "--absolute-git-dir"], { cwd: root });
		const gitDir = gitDirRes.code === 0 && gitDirRes.stdout.trim() ? gitDirRes.stdout.trim() : `${repoDir}/.git`;
		const readyMarker = await readMarkerJson<CheckoutReadyMarker>(ws, `${gitDir}/${CHECKOUT_READY_FILE}`);
		const inProgressMarker = await readMarkerJson<{ threadId?: string }>(ws, `${gitDir}/${RESTORE_IN_PROGRESS_FILE}`);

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
			// A previous `restoreBundleIntoCheckout` was interrupted mid-flight: finish restoring from the verified plan.
			if (!plan) {
				throw new RestoreError("backup_missing", "Interrupted restore marker is present but no valid autosave plan exists; refusing to continue on partial state", restoreForensic(thread, null, "backup_missing"));
			}
			await restoreBundleIntoCheckout(d, ws, thread, handle, root, repoDir, plan);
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
		const originHeadRes = await d.compute.exec(handle, ["git", "-C", repoDir, "rev-parse", "--verify", "origin/HEAD"], { cwd: root });
		const originHead = originHeadRes.code === 0 ? originHeadRes.stdout.trim() : "";

		// If the existing checkout already matches or advances past the expected restore head (e.g., pre-upgrade live workspace with ongoing work), preserve it without overwriting!
		if (currentHead === plan.head && !plan.manifest?.worktreeSha && !plan.manifest?.indexSha) {
			await writeReadyMarker(gitDir, plan);
			return;
		}
		if (currentHead !== thread.baseSha && currentHead !== originHead) {
			const isDescendant = (await d.compute.exec(handle, ["git", "-C", repoDir, "merge-base", "--is-ancestor", plan.head, currentHead], { cwd: root })).code === 0;
			if (isDescendant && !plan.manifest?.worktreeSha && !plan.manifest?.indexSha) {
				await writeReadyMarker(gitDir, plan);
				return;
			}
		}

		// If the partial checkout is a clean clone sitting at base/origin/HEAD (interrupted right after `git clone` before restore ran), complete the restore now!
		const atBaseClone = isClean && (currentHead === thread.baseSha || (originHead !== "" && currentHead === originHead));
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

	const gitDirRes = await d.compute.exec(handle, ["git", "-C", repoDir, "rev-parse", "--absolute-git-dir"], { cwd: root });
	const gitDir = gitDirRes.code === 0 && gitDirRes.stdout.trim() ? gitDirRes.stdout.trim() : `${repoDir}/.git`;
	await writeReadyMarker(gitDir, plan);
}

/**
 * Verifies and applies an autosave bundle into a repository at `repoDir`, proving prerequisites, exact requested HEAD, checkpoint coverage, exact staged index tree, and exact working tree fidelity before returning.
 * Writes `.git/pim-restore-in-progress.json` before mutating the checkout and removes it only after all proofs pass.
 */
export async function restoreBundleIntoCheckout(
	d: Pick<CheckoutDeps, "compute">,
	ws: WorkspaceHandle,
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

	// Stage restore bundle and verification index inside `.git/` so they never appear as untracked files in the working tree (even when `stageRoot === repoDir`).
	const gitDirRes = await exec(["git", "-C", repoDir, "rev-parse", "--absolute-git-dir"]);
	const gitDir = gitDirRes.code === 0 ? gitDirRes.stdout.trim() : "";
	const restoreOpId = randomBytes(6).toString("hex");
	const restoreStageDir = gitDir ? `${gitDir}/pim-restore-${restoreOpId}` : stageRoot;
	const bundle = `${restoreStageDir}/.pim-restore.bundle`;
	const verifyIndex = `${restoreStageDir}/.pim-restore-verify.index`;
	const inProgressPath = gitDir ? `${gitDir}/${RESTORE_IN_PROGRESS_FILE}` : null;
	if (gitDir) await exec(["mkdir", "-p", restoreStageDir]);

	// Mark restore in progress BEFORE mutating refs or working tree so an interrupted restore is unambiguously detected on retry.
	if (inProgressPath) {
		await writeMarkerJson(ws, inProgressPath, { threadId: thread.threadId, head: plan.head, objectKey: plan.objectKey ?? null, startedAt: Date.now() });
	}

	const localFetchedRefs: string[] = [];
	let completed = false;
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

		const fetched = await exec(["git", "-C", repoDir, "fetch", "--quiet", bundle, ...fetchSpecs]);
		if (fetched.code !== 0) {
			fail("backup_corrupt", `Failed to fetch autosave bundle: ${(fetched.stderr || fetched.stdout).trim().slice(0, 300)}`);
		}

		// Force checkout (`-f`) and clean non-ignored untracked files safely reset any partial interrupted restore state while placing HEAD on the exact restored commit.
		const checkedOut = await exec(["git", "-C", repoDir, "checkout", "--quiet", "-f", "-B", thread.branch ?? "restored", plan.head]);
		if (checkedOut.code !== 0) {
			fail("head_mismatch", `Failed to check out restored commit ${plan.head}: ${(checkedOut.stderr || checkedOut.stdout).trim().slice(0, 300)}`);
		}
		await exec(["git", "-C", repoDir, "clean", "-fd", "-q"]);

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
		const worktreeSha = plan.manifest?.worktreeSha ?? null;
		const indexSha = plan.manifest?.indexSha ?? null;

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

		completed = true;
	} finally {
		for (const ref of localFetchedRefs) {
			await exec(["git", "-C", repoDir, "update-ref", "-d", ref]).catch(() => {});
		}
		if (completed && inProgressPath) {
			if (typeof ws.remove === "function") await ws.remove(inProgressPath).catch(() => {});
			else await exec(["rm", "-f", inProgressPath]).catch(() => {});
		}
		if (gitDir) await exec(["rm", "-rf", restoreStageDir]).catch(() => {});
		else await exec(["rm", "-f", bundle, verifyIndex]).catch(() => {});
	}
}
