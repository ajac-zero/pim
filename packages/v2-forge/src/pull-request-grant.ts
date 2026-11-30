// An existing PR is an additional, exact push target, never a replacement for the thread's generated branch.
import { assertPushBranch } from "./authz";
import { ForgeError } from "./errors";
import type { GitHost } from "./ports";
import type { ThreadRow } from "./store";

/** Revalidate on use: a closed, retargeted, forked or newly protected PR confers no authority. */
export async function grantedPullRequest(git: GitHost, t: ThreadRow) {
	const grant = t.pullRequestGrant;
	if (!grant || grant.repo !== t.repo || !Number.isSafeInteger(grant.number) || grant.number < 1) throw new ForgeError("push_refused", "This thread has no existing pull request authorization for this repository");
	if (!git.pullRequestHead) throw new ForgeError("unsupported", "This git host can't authorize an existing pull request");
	const pr = await git.pullRequestHead(t.repo, grant.number);
	assertPushBranch(pr.branch, await git.defaultBranch(t.repo), grant.branch);
	return pr;
}
