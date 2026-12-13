import { apiHeaders, GITHUB_API, type Fetch, type GitHubApp, RepoNotInstalledError } from "./github-app";
import { checkBranch, GitBrokerError, listBranchesOverGit, readCapped, type RepoRef, parseRepoUrl, repoDefaultBranch } from "./broker";
import { GitBrokerNotConfiguredError } from "./config";
import { type GitAccess, type GitCredential, type GitProvider, GITHUB_INSTANCE, MAX_COMPARE_CHARS, type ProviderInstance, providerGitError, type PullRequestInput } from "./provider";

/**
 * github.com, through the deployment's GitHub App (./github-app.ts): every
 * credential is an installation token for one repository, at the least
 * access asked for. The behavior is the broker's own; this wraps it.
 */
export class GitHubProvider implements GitProvider {
	readonly instance: ProviderInstance = GITHUB_INSTANCE;
	readonly #app: GitHubApp | null;
	readonly #fetch: Fetch;

	/** `app` is null when the deployment hasn't set the App up: public repositories are still read anonymously. */
	constructor(app: GitHubApp | null, options: { fetch?: Fetch } = {}) {
		this.#app = app;
		this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
	}

	parseRepoUrl(input: string): RepoRef {
		return parseRepoUrl(input);
	}

	repoUrl(repo: RepoRef): string {
		return `${this.instance.baseUrl}/${repo.fullName}`;
	}

	gitUrl(repo: RepoRef): string {
		return `${this.instance.baseUrl}/${repo.owner}/${repo.name}.git`;
	}

	async credential(repo: RepoRef, access: GitAccess): Promise<GitCredential | null> {
		if (!this.#app) {
			if (access === "read") return null;
			throw new GitBrokerNotConfiguredError();
		}
		try {
			return { username: "x-access-token", token: (await this.#app.installationToken(repo, access)).token };
		} catch (error) {
			if (access === "read" && error instanceof RepoNotInstalledError) return null;
			throw error;
		}
	}

	defaultBranch(repo: RepoRef): Promise<string> {
		return repoDefaultBranch({ app: this.#app, fetch: this.#fetch }, this.repoUrl(repo));
	}

	async listBranches(repo: RepoRef): Promise<ReadonlyMap<string, string>> {
		return listBranchesOverGit(this.#fetch, this.gitUrl(repo), await this.credential(repo, "read"));
	}

	/** A read of GitHub's API, with the repository's read token when there is one, and anonymously when there isn't. */
	async #read(repo: RepoRef, path: string, accept?: string): Promise<Response> {
		const credential = await this.credential(repo, "read");
		try {
			return await this.#fetch(`${GITHUB_API}/repos/${repo.owner}/${repo.name}${path}`, {
				headers: credential ? { ...apiHeaders(`Bearer ${credential.token}`), ...(accept ? { Accept: accept } : {}) } : { Accept: accept ?? "application/vnd.github+json", "User-Agent": "pim-git-broker", "X-GitHub-Api-Version": "2022-11-28" },
				redirect: "manual",
				signal: AbortSignal.timeout(30_000),
			});
		} catch {
			throw new GitBrokerError(502, "GitHub couldn't be reached");
		}
	}

	async resolveCommit(repo: RepoRef, ref: string): Promise<string | null> {
		const response = await this.#read(repo, `/commits/${ref.split("/").map(encodeURIComponent).join("/")}`);
		if (response.status === 404 || response.status === 422) {
			await response.body?.cancel().catch(() => {});
			return null;
		}
		if (!response.ok) throw new GitBrokerError(502, `GitHub answered HTTP ${response.status} when looking up ${ref} on ${repo.fullName}`);
		const { sha } = (await response.json()) as { sha?: unknown };
		return typeof sha === "string" && /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : null;
	}

	async compareDiff(repo: RepoRef, base: string, head: string): Promise<{ baseSha: string; headSha: string; diff: string } | null> {
		const [baseSha, headSha] = [/^[0-9a-f]{40}$/i.test(base) ? base.toLowerCase() : await this.resolveCommit(repo, base), /^[0-9a-f]{40}$/i.test(head) ? head.toLowerCase() : await this.resolveCommit(repo, head)];
		if (!baseSha || !headSha) return null;
		const response = await this.#read(repo, `/compare/${baseSha}...${headSha}`, "application/vnd.github.v3.diff");
		if (response.status === 404 || response.status === 422) {
			await response.body?.cancel().catch(() => {});
			return null;
		}
		if (!response.ok) throw new GitBrokerError(502, `GitHub answered HTTP ${response.status} when comparing commits of ${repo.fullName}`);
		return { baseSha, headSha, diff: await readCapped(response, MAX_COMPARE_CHARS) };
	}

	async isAncestor(repo: RepoRef, ancestor: string, descendant: string): Promise<boolean> {
		if (![ancestor, descendant].every((sha) => /^[0-9a-f]{40}$/.test(sha))) throw new GitBrokerError(400, "Expected full commit IDs");
		const response = await this.#read(repo, `/compare/${ancestor}...${descendant}`);
		if (!response.ok) throw new GitBrokerError(502, `GitHub answered HTTP ${response.status} when checking a fast-forward`);
		const body = await response.json() as { status?: unknown };
		return body.status === "ahead" || body.status === "identical";
	}

	/** PR reads use the separate PR credential; contents-read tokens never gain PR permissions. */
	async #pull(repo: RepoRef, number: number, changes?: { title?: string; body?: string }): Promise<Response> {
		if (!Number.isSafeInteger(number) || number < 1) throw new GitBrokerError(400, "Expected a pull request number");
		if (!this.#app) throw new GitBrokerNotConfiguredError();
		const credential = await this.#app.installationToken(repo, "pull_request");
		try {
			return await this.#fetch(`${GITHUB_API}/repos/${repo.owner}/${repo.name}/pulls/${number}`, {
				method: changes === undefined ? "GET" : "PATCH",
				headers: { ...apiHeaders(`Bearer ${credential.token}`), ...(changes === undefined ? {} : { "Content-Type": "application/json" }) },
				...(changes === undefined ? {} : { body: JSON.stringify(changes) }),
				redirect: "manual",
				signal: AbortSignal.timeout(30_000),
			});
		} catch {
			throw new GitBrokerError(502, "GitHub couldn't be reached");
		}
	}

	async pullRequestHead(repo: RepoRef, number: number) {
		const response = await this.#pull(repo, number);
		if (!response.ok) throw new GitBrokerError(502, `GitHub answered HTTP ${response.status} when reading pull request ${number}`);
		const pr = await response.json() as { number?: unknown; state?: unknown; merged?: unknown; html_url?: unknown; head?: { ref?: unknown; repo?: { full_name?: unknown } }; base?: { ref?: unknown; repo?: { full_name?: unknown } } };
		const sameRepo = (name: unknown) => typeof name === "string" && name.toLowerCase() === repo.fullName.toLowerCase();
		if (pr.number !== number || pr.state !== "open" || pr.merged !== false || !sameRepo(pr.head?.repo?.full_name) || !sameRepo(pr.base?.repo?.full_name) || typeof pr.head?.ref !== "string" || typeof pr.base?.ref !== "string" || pr.html_url !== `${this.repoUrl(repo)}/pull/${number}`) {
			throw new GitBrokerError(403, "Only an open pull request with its head in this same repository can be authorized");
		}
		const branch = checkBranch(pr.head.ref, await this.defaultBranch(repo));
		const answer = await this.#read(repo, `/branches/${encodeURIComponent(branch)}`);
		if (!answer.ok) throw new GitBrokerError(502, `GitHub answered HTTP ${answer.status} when checking the PR head's protection`);
		const head = await answer.json() as { name?: unknown; protected?: unknown };
		if (head.name !== branch || head.protected !== false) throw new GitBrokerError(403, "A protected or missing PR head cannot be authorized");
		return { branch, base: pr.base.ref, url: pr.html_url, number };
	}

	async updatePullRequest(repo: RepoRef, number: number, changes: { title?: string; body?: string }): Promise<void> {
		// Whitelist fields even for callers that pass an object with extra properties.
		const response = await this.#pull(repo, number, { ...(changes.title === undefined ? {} : { title: changes.title }), ...(changes.body === undefined ? {} : { body: changes.body }) });
		await response.body?.cancel();
		if (!response.ok) throw new GitBrokerError(502, `GitHub answered HTTP ${response.status} when updating pull request ${number}`);
	}

	async createPullRequest({ repo, head, base, title, body }: PullRequestInput): Promise<{ url: string; number: number }> {
		// Opening a pull request needs `pull_requests: write` with `contents: read` (to read the refs on a private repository), which the push token doesn't have.
		// Minting keeps its own sanitized error: it is never folded into the host-refusal contract below.
		if (!this.#app) throw new GitBrokerNotConfiguredError();
		const credential = { token: (await this.#app.installationToken(repo, "pull_request")).token };
		const operation = `opening a pull request on ${repo.fullName}`;
		let response: Response;
		try {
			response = await this.#fetch(`${GITHUB_API}/repos/${repo.owner}/${repo.name}/pulls`, {
				method: "POST",
				headers: { ...apiHeaders(`Bearer ${credential.token}`), "Content-Type": "application/json" },
				body: JSON.stringify({ head, base, title, body }),
				redirect: "manual",
				signal: AbortSignal.timeout(30_000),
			});
		} catch {
			throw providerGitError({ operation, provider: this.instance.label, status: null });
		}
		let made: unknown;
		if (response.ok) made = await response.json();
		else {
			// Read the refusal once, capped, and classify it before any recovery: if no verified
			// duplicate is found, this (sanitized) refusal is what the caller sees.
			const refusal = providerGitError({ operation, provider: this.instance.label, status: response.status, bodyText: await readCapped(response, 16_384).catch(() => null), headers: response.headers });
			// 422 is also GitHub's answer when a pull request from the branch is open already: find it, so asking again is the same pull request.
			if (response.status === 422) {
				try {
					const listed = await this.#fetch(`${GITHUB_API}/repos/${repo.owner}/${repo.name}/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${head}`)}&base=${encodeURIComponent(base)}`, {
						headers: apiHeaders(`Bearer ${credential.token}`),
						redirect: "manual",
						signal: AbortSignal.timeout(30_000),
					});
					if (listed.ok) {
						const open = (await listed.json()) as unknown[];
						// Adopt only a pull request verified to be this repository's open one, from this head into this base.
						made = Array.isArray(open) ? open.find((pull) => isOpenPullRequest(pull, repo, head, base, this.repoUrl(repo))) : undefined;
					}
				} catch {}
			}
			if (!made) throw refusal;
		}
		const { html_url: url, number } = made as { html_url?: unknown; number?: unknown };
		if (typeof url !== "string" || url === "" || typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) throw new GitBrokerError(502, "GitHub's pull request answer was malformed");
		return { url, number };
	}
}

/** Whether `pull` is verifiably `repo`'s open pull request from `head` into `base`: same-repository head and base, open, and its own URL. */
function isOpenPullRequest(pull: unknown, repo: RepoRef, head: string, base: string, repoUrl: string): boolean {
	const record = pull as { number?: unknown; state?: unknown; html_url?: unknown; head?: { ref?: unknown; repo?: { full_name?: unknown } }; base?: { ref?: unknown; repo?: { full_name?: unknown } } } | null;
	if (!record || typeof record.number !== "number" || !Number.isSafeInteger(record.number) || record.number < 1 || record.state !== "open") return false;
	const sameRepo = (name: unknown) => typeof name === "string" && name.toLowerCase() === repo.fullName.toLowerCase();
	return sameRepo(record.head?.repo?.full_name) && sameRepo(record.base?.repo?.full_name) && record.head?.ref === head && record.base?.ref === base && record.html_url === `${repoUrl}/pull/${record.number}`;
}
