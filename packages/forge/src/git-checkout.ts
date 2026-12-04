// Makes the sandbox's checkout through the git broker: the workspace holds a bounded `pimgit_` grant and a credential helper that trades it for fresh ones, never a git host credential.
import { workspaceCredentialHelper, workspaceGitAuthDir } from "@pim/coding/git-broker/workspace-credential";
import { WORKSPACE_ROOT, workspaceRoot } from "@pim/coding/workspace/types";
import { createHash } from "node:crypto";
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

export type CheckoutDeps = { compute: ComputeProvider; credentials: Credentials; /** Pim's public origin, such as https://pim.example.test: what the sandbox's `origin` points at. */ publicUrl: string; ttlMs?: number; /** The pauses before the retries of a clone or fetch the git host rate limited or briefly refused, one entry per retry; 5 s, 15 s and 45 s unless given. */ retryDelaysMs?: readonly number[] };

/** The pauses before the retries of a clone or fetch the host rate limited or briefly refused, as v1 paced them. */
export const GIT_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 45_000];

/** Whether what git printed says the host rate limited the request or was briefly down: worth trying again. A missing repository or a refused login is not. */
export const gitRateLimited = (message: string): boolean => /error: (429|502|503|504)\b|HTTP (429|502|503|504)\b|RPC failed|rate limit|Too Many Requests|\b(502|503|504)\b.*(Bad Gateway|Unavailable|Timeout)/i.test(message);

/** Writes the credential helper and a push-scoped grant into the workspace. Idempotent; run again it brings the grant up to date (a thread that was aborted, or sat for longer than a grant lasts, holds a dead one). */
export async function refreshGitCredentials(d: CheckoutDeps, thread: ThreadRow, handle: ComputeHandle): Promise<string> {
	const name = repoName(thread.repo);
	if (!name || !d.compute.workspace) throw new ForgeError("invalid", `Not a repository: ${thread.repo}`);
	const ws = await d.compute.workspace(handle);
	const url = `${d.publicUrl.replace(/\/$/, "")}/api/coding/git/${name}.git`;
	const token = d.credentials.gitToken(thread, { repo: name, scope: "push", ttlMs: d.ttlMs });
	const enc = (s: string) => new TextEncoder().encode(s);
	const authDir = workspaceGitAuthDir(workspaceRoot(ws));
	await ws.writeFile(`${authDir}/helper.mjs`, enc(workspaceCredentialHelper), 0o700);
	await ws.writeFile(`${authDir}/credential.json`, enc(JSON.stringify({ url, token })), 0o600);
	return url;
}

/** Writes the credential helper and a push-scoped grant, clones the repository through the broker at the thread's ref, and checks out its own branch. Idempotent: an existing checkout is left alone. */
/** `restore` is the thread's last autosave bundle (a sandbox given back when idle): the work the clone doesn't have is brought back from it. */
export async function prepareCheckout(d: CheckoutDeps, thread: ThreadRow, handle: ComputeHandle, restore?: { bundle: Uint8Array; head: string } | null): Promise<void> {
	const url = await refreshGitCredentials(d, thread, handle);
	const ws = await d.compute.workspace!(handle);
	const root = workspaceRoot(ws);
	const repoDir = `${root}/repo`;
	const delays = d.retryDelaysMs ?? GIT_RETRY_DELAYS_MS;
	const run = async (cmd: string[]) => {
		// A clone or fetch is asked again, after a pause, while the host is rate limiting or briefly down.
		const talks = cmd.includes("clone") || cmd.includes("fetch");
		for (let attempt = 0; ; attempt++) {
			const r = await d.compute.exec(handle, cmd, { cwd: root, timeoutMs: 10 * 60_000 });
			if (r.code === 0) return r;
			const said = (r.stderr || r.stdout).replace(/pimgit_[\w.-]+/g, "[redacted]");
			if (!talks || attempt >= delays.length || !gitRateLimited(said)) throw new ForgeError("conflict", `${cmd.slice(0, 2).join(" ")} failed: ${said.slice(-300)}`);
			await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
		}
	};
	const present = (await d.compute.exec(handle, ["test", "-d", `${repoDir}/.git`], { cwd: root })).code === 0;
	if (present) return;
	await run(["git", "config", "--global", `credential.${url}.helper`, `!node ${workspaceGitAuthDir(root)}/helper.mjs`]);
	// Without this git doesn't tell the helper which repository it is asked for, and the helper then hands out nothing.
	await run(["git", "config", "--global", `credential.${url}.useHttpPath`, "true"]);
	// A clone borrows the objects of the machine's shared mirror when it keeps one; origin is still the broker's URL, whose credentials are this session's own.
	const mirror = (await d.compute.exec(handle, ["sh", "-c", MIRROR_SCRIPT, "pim-mirror", createHash("sha256").update(repoName(thread.repo)!).digest("hex"), url], { cwd: root, timeoutMs: 10 * 60_000 }).catch(() => null)) ?? null;
	const mirrorPath = mirror?.code === 0 ? mirror.stdout.trim() : "";
	await run(["git", "clone", "--quiet", ...(mirrorPath ? ["--reference-if-able", mirrorPath] : []), url, repoDir]);
	if (thread.ref) await run(["git", "-C", repoDir, "checkout", "--quiet", thread.ref]);
	if (thread.branch) await run(["git", "-C", repoDir, "checkout", "--quiet", "-B", thread.branch]);
	if (restore) {
		const bundle = `${root}/.pim-restore.bundle`;
		await ws.writeFile(bundle, restore.bundle, 0o600);
		await run(["git", "-C", repoDir, "fetch", "--quiet", bundle, "HEAD"]);
		await run(["git", "-C", repoDir, "checkout", "--quiet", "-B", thread.branch ?? "restored", restore.head]);
		await d.compute.exec(handle, ["rm", "-f", bundle], { cwd: root }).catch(() => {});
	}
}
