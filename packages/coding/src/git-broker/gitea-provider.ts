import { type RepoRef, GitBrokerError, listBranchesOverGit, readCapped } from "./broker";
import { GiteaConnection, GiteaNotConnectedError } from "./gitea-connection";
import type { Fetch } from "./github-app";
import { MAX_COMPARE_CHARS, type GitAccess, type GitCredential, type GitProvider, type ProviderInstance, providerGitError, type PullRequestInput } from "./provider";

/**
 * A Gitea instance, through the one account Pim is connected as
 * (./gitea-connection.ts): every credential is that account's OAuth access
 * token, refreshed first when it is near its end. Gitea takes an OAuth
 * token as the password of git's HTTP basic auth, so the same credential
 * clones, fetches and pushes, and calls the API as a bearer token. The
 * account's own permissions decide which repositories that reaches.
 */

const OWNER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** The instance at `baseUrl` (its origin), as `id` names it. */
export const giteaInstance = (id: string, baseUrl: string): ProviderInstance => ({ id, kind: "gitea", baseUrl, label: "Gitea" });

export class GiteaProvider implements GitProvider {
	readonly instance: ProviderInstance;
	readonly connection: GiteaConnection;
	readonly #fetch: Fetch;

	constructor(instance: ProviderInstance, connection: GiteaConnection, options: { fetch?: Fetch } = {}) {
		this.instance = instance;
		this.connection = connection;
		this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
	}

	/** A repository by its URL on this instance: `<base>/<owner>/<name>`, `.git` and a trailing slash optional, and nothing else. */
	parseRepoUrl(input: string): RepoRef {
		const refuse = () => new GitBrokerError(400, `A repository must be ${this.instance.baseUrl}/<owner>/<name>`);
		if (typeof input !== "string" || input.length > 300 || !/^[A-Za-z0-9:/._-]+$/.test(input)) throw refuse();
		const url = URL.parse(input);
		const base = URL.parse(this.instance.baseUrl);
		if (!url || !base || url.protocol !== "https:" || url.host !== base.host || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") throw refuse();
		const parts = url.pathname.replace(/^\//, "").replace(/\/$/, "").split("/");
		if (parts.length !== 2) throw refuse();
		const [owner, given] = [parts[0]!, parts[1]!];
		const name = given.endsWith(".git") ? given.slice(0, -4) : given;
		if (!OWNER.test(owner) || !NAME.test(name) || name === "." || name === "..") throw refuse();
		const repo = { owner, name, fullName: `${owner}/${name}` };
		return repo;
	}

	repoUrl(repo: RepoRef): string {
		return `${this.instance.baseUrl}/${repo.fullName}`;
	}

	gitUrl(repo: RepoRef): string {
		return `${this.instance.baseUrl}/${repo.owner}/${repo.name}.git`;
	}

	/** The connected account's token, as the basic-auth password; throws `GiteaNotConnectedError` when there is none, for reading too: Gitea repositories are never cloned anonymously. */
	async credential(_repo: RepoRef, _access: GitAccess): Promise<GitCredential | null> {
		return { username: "oauth2", token: await this.connection.accessToken() };
	}

	async #api(repo: RepoRef, path: string, init: RequestInit = {}): Promise<Response> {
		const { token } = (await this.credential(repo, "read"))!;
		try {
			return await this.#fetch(`${this.instance.baseUrl}/api/v1/repos/${repo.owner}/${repo.name}${path}`, {
				...init,
				headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}) },
				redirect: "manual",
				signal: AbortSignal.timeout(30_000),
			});
		} catch {
			throw new GitBrokerError(502, "Gitea couldn't be reached");
		}
	}

	async defaultBranch(repo: RepoRef): Promise<string> {
		const response = await this.#api(repo, "");
		if (!response.ok) throw new GitBrokerError(502, `Gitea answered HTTP ${response.status} when asked about ${repo.fullName}`);
		const { default_branch: name } = (await response.json()) as { default_branch?: unknown };
		if (typeof name !== "string" || name === "") throw new GitBrokerError(502, `Gitea didn't say ${repo.fullName}'s default branch`);
		return name;
	}

	async listBranches(repo: RepoRef): Promise<ReadonlyMap<string, string>> {
		return listBranchesOverGit(this.#fetch, this.gitUrl(repo), await this.credential(repo, "read"));
	}

	async resolveCommit(repo: RepoRef, ref: string): Promise<string | null> {
		const response = await this.#api(repo, `/commits/${encodeURIComponent(ref)}?stat=false&verification=false&files=false`);
		if (response.status === 404 || response.status === 422) {
			await response.body?.cancel().catch(() => {});
			return null;
		}
		if (!response.ok) throw new GitBrokerError(502, `Gitea answered HTTP ${response.status} when looking up ${ref} on ${repo.fullName}`);
		const { sha } = (await response.json()) as { sha?: unknown };
		return typeof sha === "string" && /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : null;
	}

	/** The diff comes from Gitea's own page for a comparison, which has a raw form, as the API's comparison is only JSON. */
	async compareDiff(repo: RepoRef, base: string, head: string): Promise<{ baseSha: string; headSha: string; diff: string } | null> {
		const [baseSha, headSha] = [await this.resolveCommit(repo, base), await this.resolveCommit(repo, head)];
		if (!baseSha || !headSha) return null;
		const { token } = (await this.credential(repo, "read"))!;
		let response: Response;
		try {
			response = await this.#fetch(`${this.instance.baseUrl}/${repo.owner}/${repo.name}/compare/${baseSha}...${headSha}.diff`, { headers: { Authorization: `Bearer ${token}` }, redirect: "manual", signal: AbortSignal.timeout(30_000) });
		} catch {
			throw new GitBrokerError(502, "Gitea couldn't be reached");
		}
		if (response.status === 404) {
			await response.body?.cancel().catch(() => {});
			return null;
		}
		if (!response.ok) throw new GitBrokerError(502, `Gitea answered HTTP ${response.status} when comparing commits of ${repo.fullName}`);
		return { baseSha, headSha, diff: await readCapped(response, MAX_COMPARE_CHARS) };
	}

	/**
	 * Whether `ancestor` is reachable from `descendant`, which the instance
	 * must already have (a push moves a branch forward only if so): comparing
	 * `descendant...ancestor` lists the commits `ancestor` has that
	 * `descendant` lacks, and there are none exactly when it is.
	 */
	async isAncestor(repo: RepoRef, ancestor: string, descendant: string): Promise<boolean> {
		const response = await this.#api(repo, `/compare/${descendant}...${ancestor}`);
		if (!response.ok) throw new GitBrokerError(502, `Gitea answered HTTP ${response.status} when comparing commits of ${repo.fullName}`);
		const { total_commits: total } = (await response.json()) as { total_commits?: unknown };
		if (typeof total !== "number") throw new GitBrokerError(502, "Gitea's comparison answer was malformed");
		return total === 0;
	}

	/**
	 * Opens a pull request, or finds the open one from `head` into `base` when
	 * Gitea says there is one already (409, or 422 for some versions), so asking
	 * again for the same branch answers with the same pull request.
	 */
	async createPullRequest({ repo, head, base, title, body }: PullRequestInput): Promise<{ url: string; number: number }> {
		const operation = `opening a pull request on ${repo.fullName}`;
		let response: Response;
		try {
			response = await this.#api(repo, "/pulls", { method: "POST", body: JSON.stringify({ head, base, title, body }) });
		} catch (error) {
			if (error instanceof GiteaNotConnectedError) throw error;
			throw providerGitError({ operation, provider: this.instance.label, status: null });
		}
		if (response.ok) return pullRequestOf(await response.json());
		// Read the refusal once, capped, and classify it before any recovery: if no verified
		// duplicate is found, this refusal is what the caller sees, whatever recovery does.
		const refusal = providerGitError({ operation, provider: this.instance.label, status: response.status, bodyText: await readCapped(response, 16_384).catch(() => null), headers: response.headers });
		if (response.status === 409 || response.status === 422) {
			try {
				const listed = await this.#api(repo, "/pulls?state=open&limit=50");
				if (listed.ok) {
					const open = (await listed.json()) as unknown;
					// Adopt only an open pull request verified as this repository's own, from this head into this base, at its own URL.
					const existing = Array.isArray(open) ? open.find((pull) => isVerifiedGiteaPull(pull, repo, head, base, this.repoUrl(repo))) : undefined;
					if (existing) return pullRequestOf(existing);
				}
			} catch {
				// Recovery is best-effort: a failed lookup never replaces the original refusal.
			}
		}
		throw refusal;
	}
}

function pullRequestOf(made: unknown): { url: string; number: number } {
	const { html_url: url, number } = (made ?? {}) as { html_url?: unknown; number?: unknown };
	if (typeof url !== "string" || url === "" || typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) throw new GitBrokerError(502, "Gitea's pull request answer was malformed");
	return { url, number };
}

type GiteaBranchInfo = { name?: unknown; ref?: unknown; repo_id?: unknown; repository?: { id?: unknown; full_name?: unknown }; repo?: { id?: unknown; full_name?: unknown } };

/**
 * Whether `pull` is verifiably this repository's open pull request from
 * `head` into `base`, in Gitea's pull-request shape: an explicitly open
 * state, a positive number at its own URL, and both sides naming this
 * repository (by `full_name`, and by equal repository id when both give
 * one). A fork pull request with the same head branch name fails the
 * repository identity check, as does one missing it.
 */
function isVerifiedGiteaPull(pull: unknown, repo: RepoRef, head: string, base: string, repoUrl: string): boolean {
	const record = pull as { number?: unknown; state?: unknown; html_url?: unknown; head?: GiteaBranchInfo; base?: GiteaBranchInfo } | null;
	if (!record || typeof record !== "object") return false;
	if (typeof record.number !== "number" || !Number.isSafeInteger(record.number) || record.number < 1 || record.state !== "open") return false;
	if (record.html_url !== `${repoUrl}/pull/${record.number}`) return false;
	const side = (info: GiteaBranchInfo | undefined, branch: string): { id: unknown } | null => {
		if (!info || typeof info !== "object") return null;
		const identity = info.repository ?? info.repo;
		if (!identity || typeof identity.full_name !== "string" || identity.full_name.toLowerCase() !== repo.fullName.toLowerCase()) return null;
		if ((info.ref ?? info.name) !== branch) return null;
		return { id: identity.id ?? info.repo_id };
	};
	const headSide = side(record.head, head);
	const baseSide = side(record.base, base);
	if (!headSide || !baseSide) return false;
	const bothIds = typeof headSide.id === "number" && typeof baseSide.id === "number";
	return !bothIds || headSide.id === baseSide.id;
}
