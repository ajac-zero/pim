import { describe, expect, it } from "vitest";
import { GitHubApp, GitHubAppError, TOKEN_MARGIN_MS, type Fetch } from "../src/git-broker/github-app";
import { githubAppStatus } from "../src/git-broker/config";
import { GitHubProvider } from "../src/git-broker/github-provider";
import { ProviderGitError } from "../src/git-broker/provider";
import { GiteaProvider, giteaInstance } from "../src/git-broker/gitea-provider";
import type { GiteaConnection } from "../src/git-broker/gitea-connection";

const NOW = Date.parse("2026-01-01T00:00:00Z");
const base64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

async function privateKey(): Promise<string> {
	const { privateKey } = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
	return `-----BEGIN PRIVATE KEY-----\n${base64((await crypto.subtle.exportKey("pkcs8", privateKey)) as ArrayBuffer)}\n-----END PRIVATE KEY-----`;
}

type Call = { method: string; path: string; authorization: string; body: unknown };
type Options = {
	installation?: (call: Call) => Response;
	mint?: () => Response;
	installationId?: string | null;
	now?: () => number;
};

/** A GitHub that mints a distinct token for each request, and records every call. */
function fakeGitHub(pulls: (call: Call) => Response = () => Response.json({ html_url: "https://github.com/acme/demo/pull/7", number: 7 }, { status: 201 }), options: Options = {}) {
	const calls: Call[] = [];
	let minted = 0;
	const fetch: Fetch = async (input, init) => {
		const url = new URL(String(input));
		const call: Call = { method: init?.method ?? "GET", path: url.pathname + url.search, authorization: new Headers(init?.headers).get("authorization") ?? "", body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined };
		calls.push(call);
		if (call.path.endsWith("/access_tokens")) return options.mint?.() ?? Response.json({ token: `ghs_${++minted}`, expires_at: new Date(NOW + 60 * 60_000).toISOString() }, { status: 201 });
		if (call.path.endsWith("/installation") || /^\/app\/installations\/[^/]+$/.test(call.path)) return options.installation?.(call) ?? Response.json({ id: 99, permissions: { contents: "write" } });
		return pulls(call);
	};
	return { calls, fetch, tokenRequests: () => calls.filter((call) => call.path.endsWith("/access_tokens")).map((call) => call.body) };
}

async function setup(pulls?: (call: Call) => Response, options: Options = {}) {
	const github = fakeGitHub(pulls, options);
	const app = new GitHubApp({ appId: "1", privateKey: await privateKey(), installationId: options.installationId === undefined ? "99" : options.installationId, webhookSecret: null }, { fetch: github.fetch, now: options.now ?? (() => NOW) });
	const provider = new GitHubProvider(app, { fetch: github.fetch });
	return { github, app, provider, repo: provider.parseRepoUrl("https://github.com/acme/demo") };
}

it("validates an existing PR head and updates only its title and body with the separate PR credential", async () => {
	const { github, provider, repo } = await setup((call) => {
		if (call.path === "/repos/acme/demo") return Response.json({ default_branch: "trunk" });
		if (call.path === "/repos/acme/demo/branches/feature%2Flayout") return Response.json({ name: "feature/layout", protected: false });
		return Response.json({ number: 57, state: "open", merged: false, html_url: "https://github.com/acme/demo/pull/57", head: { ref: "feature/layout", repo: { full_name: "acme/demo" } }, base: { ref: "trunk", repo: { full_name: "acme/demo" } } });
	});
	expect(await provider.pullRequestHead(repo, 57)).toEqual({ branch: "feature/layout", base: "trunk", url: "https://github.com/acme/demo/pull/57", number: 57 });
	await provider.updatePullRequest(repo, 57, { title: "Refreshed", body: "Tested", base: "evil", state: "closed" } as never);
	const patch = github.calls.find((c) => c.method === "PATCH")!;
	expect(patch).toMatchObject({ path: "/repos/acme/demo/pulls/57", body: { title: "Refreshed", body: "Tested" } });
	expect(patch.authorization).toBe(github.calls.find((c) => c.path === "/repos/acme/demo/pulls/57")!.authorization);
	expect(github.tokenRequests()).toContainEqual({ repositories: ["demo"], permissions: { pull_requests: "write", contents: "read" } });
});

it.each(["fork", "closed", "merged", "default", "main", "protected", "unknown-protection", "missing-branch", "injected-ref", "redirect"])("refuses unsafe existing PR heads: %s", async (kind) => {
	const branch = kind === "default" ? "trunk" : kind === "main" ? "main" : kind === "injected-ref" ? "layout\nrefs/heads/other" : "layout";
	const { provider, repo } = await setup((call) => {
		if (call.path === "/repos/acme/demo") return Response.json({ default_branch: "trunk" });
		if (call.path.includes("/branches/")) return kind === "missing-branch" ? new Response(null, { status: 404 }) : Response.json({ name: branch, protected: kind === "unknown-protection" ? undefined : kind === "protected" });
		if (kind === "redirect") return new Response(null, { status: 302, headers: { location: "https://evil.invalid" } });
		return Response.json({ number: 57, state: kind === "closed" ? "closed" : "open", merged: kind === "merged", html_url: "https://github.com/acme/demo/pull/57", head: { ref: branch, repo: { full_name: kind === "fork" ? "other/demo" : "acme/demo" } }, base: { ref: "trunk", repo: { full_name: "acme/demo" } } });
	});
	await expect(provider.pullRequestHead(repo, 57)).rejects.toThrow();
});

it.each(["ahead", "identical", "behind", "diverged"])("checks fast-forward ancestry in the correct direction (%s)", async (status) => {
	const { github, provider, repo } = await setup(() => Response.json({ status }));
	expect(await provider.isAncestor(repo, "a".repeat(40), "b".repeat(40))).toBe(status === "ahead" || status === "identical");
	expect(github.calls.at(-1)!.path).toBe(`/repos/acme/demo/compare/${"a".repeat(40)}...${"b".repeat(40)}`);
	expect(github.tokenRequests()).toEqual([{ repositories: ["demo"], permissions: { contents: "read" } }]);
});

it("asks for the least each kind of token needs, and keeps the three apart", async () => {
	const { github, app, repo } = await setup();
	const read = await app.installationToken(repo, "read");
	const write = await app.installationToken(repo, "write");
	const pullRequest = await app.installationToken(repo, "pull_request");
	expect(github.tokenRequests()).toEqual([
		{ repositories: ["demo"], permissions: { contents: "read" } },
		{ repositories: ["demo"], permissions: { contents: "write" } },
		{ repositories: ["demo"], permissions: { pull_requests: "write", contents: "read" } },
	]);
	expect(new Set([read.token, write.token, pullRequest.token]).size).toBe(3);
	// Each is cached under its own key: asking again mints nothing.
	expect(await app.installationToken(repo, "pull_request")).toBe(pullRequest);
	expect(await app.installationToken(repo, "write")).toBe(write);
	expect(await app.installationToken(repo, "read")).toBe(read);
	expect(github.tokenRequests()).toHaveLength(3);
});

it.each(["99", null])("requests workflow writes only for pushes, using installation grants (configured ID %s)", async (installationId) => {
	const { github, app, repo } = await setup(undefined, {
		installationId,
		installation: () => Response.json({ id: 99, permissions: { contents: "write", workflows: "write", actions: "write", issues: "write" } }),
	});
	await app.installationToken(repo, "read");
	await app.installationToken(repo, "pull_request");
	const write = await app.installationToken(repo, "write");
	expect(await app.installationToken(repo, "write")).toBe(write);
	expect(github.tokenRequests()).toEqual([
		{ repositories: ["demo"], permissions: { contents: "read" } },
		{ repositories: ["demo"], permissions: { pull_requests: "write", contents: "read" } },
		{ repositories: ["demo"], permissions: { contents: "write", workflows: "write" } },
	]);
	const lookups = github.calls.filter((call) => call.path === "/app/installations/99");
	expect(lookups).toHaveLength(2);
	expect(lookups.every((call) => call.method === "GET" && call.authorization.startsWith("Bearer ey"))).toBe(true);
	if (installationId !== null) expect(github.calls.some((call) => call.path.endsWith("/installation"))).toBe(false);
});

it.each([undefined, "read"])("keeps ordinary pushes contents-only without a workflows write grant (%s)", async (workflows) => {
	const { github, app, repo } = await setup(undefined, { installation: () => Response.json({ permissions: { contents: "write", actions: "write", workflows } }) });
	await app.installationToken(repo, "write");
	expect(github.tokenRequests()).toEqual([{ repositories: ["demo"], permissions: { contents: "write" } }]);
});

it("refreshes grants before cached writes and replaces tokens on grant, removal and installation changes", async () => {
	let workflows = false;
	let id = 99;
	const { github, app, repo } = await setup(undefined, {
		installationId: null,
		installation: () => Response.json({ id, permissions: { contents: "write", ...(workflows ? { workflows: "write" } : {}) } }),
	});
	const ordinary = await app.installationToken(repo, "write");
	workflows = true;
	const elevated = await app.installationToken(repo, "write");
	expect(elevated).not.toBe(ordinary);
	expect(await app.installationToken(repo, "write")).toBe(elevated);
	workflows = false;
	const downgraded = await app.installationToken(repo, "write");
	expect(downgraded).not.toBe(ordinary);
	id = 100;
	expect(await app.installationToken(repo, "write")).not.toBe(downgraded);
	expect(github.tokenRequests()).toEqual([
		{ repositories: ["demo"], permissions: { contents: "write" } },
		{ repositories: ["demo"], permissions: { contents: "write", workflows: "write" } },
		{ repositories: ["demo"], permissions: { contents: "write" } },
		{ repositories: ["demo"], permissions: { contents: "write" } },
	]);
	expect(github.calls.at(-1)?.path).toBe("/app/installations/100/access_tokens");
});

it("refreshes configured installation grants even with a cached contents-only token", async () => {
	let workflows = false;
	const { github, app, repo } = await setup(undefined, { installation: () => Response.json({ permissions: workflows ? { workflows: "write" } : {} }) });
	const ordinary = await app.installationToken(repo, "write");
	workflows = true;
	expect(await app.installationToken(repo, "write")).not.toBe(ordinary);
	expect(github.tokenRequests().at(-1)).toEqual({ repositories: ["demo"], permissions: { contents: "write", workflows: "write" } });
});

it.each(["read", "write", "pull_request"] as const)("reuses %s tokens only until the expiry margin", async (access) => {
	let now = NOW;
	const { github, app, repo } = await setup(undefined, { now: () => now });
	const first = await app.installationToken(repo, access);
	now = first.expiresAt - TOKEN_MARGIN_MS - 1;
	expect(await app.installationToken(repo, access)).toBe(first);
	now++;
	expect(await app.installationToken(repo, access)).not.toBe(first);
	expect(github.tokenRequests()).toHaveLength(2);
});

it.each([401, 403, 404, 422, 500])("does not downgrade or reuse an old token after a denied elevated mint (HTTP %s)", async (status) => {
	let workflows = false;
	const { github, app, repo } = await setup(undefined, {
		installation: () => Response.json({ permissions: workflows ? { workflows: "write" } : {} }),
		mint: () => workflows ? new Response("ghs_secret_must_not_escape", { status }) : Response.json({ token: "ghs_old_secret", expires_at: new Date(NOW + 60 * 60_000).toISOString() }),
	});
	await app.installationToken(repo, "write");
	workflows = true;
	const error = await app.installationToken(repo, "write").catch((error: unknown) => error);
	expect(error).toBeInstanceOf(GitHubAppError);
	expect(error).toMatchObject({ status });
	expect(String(error)).not.toContain("ghs_");
	expect(github.tokenRequests()).toHaveLength(2);
	expect(github.tokenRequests().at(-1)).toEqual({ repositories: ["demo"], permissions: { contents: "write", workflows: "write" } });
});

it.each(["http", "network", "json", "permissions"])("fails closed when grant lookup fails (%s), even with a cached token", async (failure) => {
	let fail = false;
	const { github, app, repo } = await setup(undefined, {
		installation: () => {
			if (!fail) return Response.json({ permissions: { workflows: "write" } });
			if (failure === "http") return new Response("ghs_secret", { status: 403 });
			if (failure === "network") throw new Error("ghs_secret");
			if (failure === "json") return new Response("ghs_secret");
			return Response.json({ permissions: null, token: "ghs_secret" });
		},
	});
	await app.installationToken(repo, "write");
	fail = true;
	const error = await app.installationToken(repo, "write").catch((error: unknown) => error);
	expect(error).toBeInstanceOf(GitHubAppError);
	expect(String(error)).not.toContain("ghs_");
	expect(github.tokenRequests()).toHaveLength(1);
	fail = false;
	await app.installationToken(repo, "write");
});

it.each(["json", "shape", "expiry", "network"])("sanitizes a failed token answer and does not cache it (%s)", async (failure) => {
	const { github, app, repo } = await setup(undefined, {
		mint: () => {
			if (failure === "network") throw new Error("ghs_secret");
			if (failure === "json") return new Response('{"token":"ghs_secret"');
			if (failure === "shape") return Response.json(null);
			return Response.json({ token: "ghs_secret", expires_at: "bad" });
		},
	});
	for (let attempt = 0; attempt < 2; attempt++) {
		const error = await app.installationToken(repo, "write").catch((error: unknown) => error);
		expect(error).toBeInstanceOf(GitHubAppError);
		expect(String(error)).not.toContain("ghs_");
	}
	expect(github.tokenRequests()).toHaveLength(2);
});

it("opens a pull request with a pull-request token, not the push token", async () => {
	const { github, app, repo, provider } = await setup();
	const push = await provider.credential(repo, "write");
	expect(await provider.createPullRequest({ repo, head: "feature", base: "main", title: "T", body: "B" })).toEqual({ url: "https://github.com/acme/demo/pull/7", number: 7 });
	const pull = github.calls.find((call) => call.path === "/repos/acme/demo/pulls")!;
	expect(pull.body).toEqual({ head: "feature", base: "main", title: "T", body: "B" });
	expect(pull.authorization).toBe(`Bearer ${(await app.installationToken(repo, "pull_request")).token}`);
	expect(pull.authorization).not.toBe(`Bearer ${push!.token}`);
	expect(github.tokenRequests()).toContainEqual({ repositories: ["demo"], permissions: { pull_requests: "write", contents: "read" } });
});

it("finds the open pull request with the pull-request token when GitHub answers 422", async () => {
	const { github, app, repo, provider } = await setup((call) =>
		call.method === "POST" ? new Response("{}", { status: 422 }) : Response.json([{ number: 3, state: "open", html_url: "https://github.com/acme/demo/pull/3", head: { ref: "feature", repo: { full_name: "acme/demo" } }, base: { ref: "main", repo: { full_name: "acme/demo" } } }]),
	);
	expect(await provider.createPullRequest({ repo, head: "feature", base: "main", title: "T", body: "B" })).toEqual({ url: "https://github.com/acme/demo/pull/3", number: 3 });
	const authorization = `Bearer ${(await app.installationToken(repo, "pull_request")).token}`;
	const lookup = github.calls.find((call) => call.method === "GET" && call.path.startsWith("/repos/acme/demo/pulls?"))!;
	expect(lookup.path).toBe("/repos/acme/demo/pulls?state=open&head=acme%3Afeature&base=main");
	expect(lookup.authorization).toBe(authorization);
	expect(github.calls.find((call) => call.method === "POST" && call.path === "/repos/acme/demo/pulls")!.authorization).toBe(authorization);
});

it("shows a genuine 422 with no existing pull request as a safe validation error", async () => {
	const { provider, repo } = await setup((call) =>
		call.method === "POST"
			? Response.json({ message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: "No commits between main and feature" }], documentation_url: "https://docs.github.com/x" }, { status: 422, headers: { "x-request-id": "req-422-1" } })
			: Response.json([]),
	);
	const error = await provider.createPullRequest({ repo, head: "feature", base: "main", title: "T", body: "B" }).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(ProviderGitError);
	expect(error).toMatchObject({ status: 422, providerError: { operation: "opening a pull request on acme/demo", provider: "GitHub", upstreamStatus: 422, category: "validation", details: ["Validation Failed", "PullRequest: custom", "No commits between the head and base branches"], retryAfterMs: null, requestId: "req-422-1" } });
	expect((error as Error).message).toContain("Validation Failed");
	// The specific detail follows the generic first one in the message, not only in `details`.
	expect((error as Error).message).toContain("No commits between the head and base branches");
	expect((error as ProviderGitError).providerError.details.join(" ")).toContain("No commits between the head and base branches");
	expect(String(error)).not.toContain("docs.github.com");
});

it("shows the specific detail of a 422 beyond its generic validation message, without leaking secrets", async () => {
	const canary = "CANARYrefssecret";
	const { provider, repo } = await setup((call) =>
		call.method === "POST"
			? Response.json({ message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: "not all refs are readable" }, { message: `leaked ghp_${canary}1234567890` }], documentation_url: "https://docs.github.com/x" }, { status: 422, headers: { "x-request-id": "req-422-refs" } })
			: Response.json([]),
	);
	const error = await provider.createPullRequest({ repo, head: "feature", base: "main", title: "T", body: "B" }).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(ProviderGitError);
	expect(error).toMatchObject({ status: 422, providerError: { operation: "opening a pull request on acme/demo", provider: "GitHub", upstreamStatus: 422, category: "validation", details: ["Validation Failed", "PullRequest: custom", "Not all refs are readable"], retryAfterMs: null, requestId: "req-422-refs" } });
	expect((error as Error).message).toContain("Validation Failed");
	expect((error as Error).message).toContain("PullRequest: custom");
	expect((error as Error).message).toContain("Not all refs are readable");
	const shown = JSON.stringify((error as ProviderGitError).providerError) + (error as Error).message;
	expect(shown).not.toContain(canary);
	expect(shown).not.toContain("ghp_");
	expect(shown).not.toContain("docs.github.com");
});

it("does not adopt a listed pull request that is not verified as this repo's open head into base", async () => {
	for (const listed of [
		Response.json([{ number: 9, state: "open", html_url: "https://github.com/acme/demo/pull/9", head: { ref: "other", repo: { full_name: "acme/demo" } }, base: { ref: "main", repo: { full_name: "acme/demo" } } }]),
		Response.json([{ number: 9, state: "closed", html_url: "https://github.com/acme/demo/pull/9", head: { ref: "feature", repo: { full_name: "acme/demo" } }, base: { ref: "main", repo: { full_name: "acme/demo" } } }]),
		Response.json([{ number: 9, state: "open", html_url: "https://github.com/evil/demo/pull/9", head: { ref: "feature", repo: { full_name: "evil/demo" } }, base: { ref: "main", repo: { full_name: "evil/demo" } } }]),
		Response.json([{ html_url: "https://github.com/acme/demo/pull/9", number: 9 }]),
	]) {
		let served = listed;
		const { provider, repo } = await setup((call) => (call.method === "POST" ? Response.json({ message: "A pull request already exists", errors: [{ message: "already exists" }] }, { status: 422 }) : served));
		const error = await provider.createPullRequest({ repo, head: "feature", base: "main", title: "T", body: "B" }).catch((e: unknown) => e);
		expect(error, "the unverified listed pull request must not be adopted").toBeInstanceOf(ProviderGitError);
		expect(error).toMatchObject({ status: 422, providerError: { category: "validation", upstreamStatus: 422 } });
		served = listed;
	}
});

it("omits arbitrary upstream text incl. synthetic credentials, keeping only canonical and structured validation", async () => {
	const canaries = ["CANARYghp", "CANARYgho", "CANARYpimgit", "CANARYbasicsecret", "CANARYurlsecret", "CANARYcontrolsplit", "CANARYbearersplit", "CANARYfieldsecret000"];
	const { provider, repo } = await setup((call) =>
		call.method === "POST"
			? new Response(JSON.stringify({
					message: `failed ghp_${canaries[0]}1234567890 gho_${canaries[1]}1234567890 pimgit_${canaries[2]}.sig`,
					errors: [
						{ message: `Authorization: Basic ${canaries[3]}` },
						{ message: `see https://user:${canaries[4]}@github.com/acme/demo` },
						{ message: `ghp_${canaries[5]}\u0001split` },
						{ message: `Bearer\u0000${canaries[6]}` },
						{ resource: "PullRequest", field: canaries[7], code: "invalid", message: "No commits between main and feature" },
						{ resource: "PullRequest", field: "head", code: "invalid" },
						{ resource: "PullRequest", field: "base", code: "missing_field" },
					],
				}), { status: 422 })
			: Response.json([]),
	);
	const error = await provider.createPullRequest({ repo, head: "feature", base: "main", title: "T", body: "B" }).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(ProviderGitError);
	const info = (error as ProviderGitError).providerError;
	expect(info.details).toContain("No commits between the head and base branches");
	expect(info.details).toContain("PullRequest.head: invalid");
	expect(info.details).toContain("PullRequest.base: missing_field");
	const shown = JSON.stringify(info) + (error as Error).message;
	for (const canary of canaries) expect(shown, canary).not.toContain(canary);
	expect(shown).not.toMatch(/ghp_|gho_|pimgit_|Basic |Bearer |https:\/\/user:/);
});

it.each([
	{ status: 403, body: { message: "Resource not accessible by integration" }, category: "permission", http: 403 },
	{ status: 404, body: { message: "Not Found" }, category: "permission", http: 403 },
	{ status: 429, body: { message: "API rate limit exceeded" }, category: "rate_limit", http: 429 },
	{ status: 403, body: { message: "You have exceeded a secondary rate limit" }, category: "rate_limit", http: 429 },
	{ status: 503, body: { message: "Service unavailable" }, category: "transient", http: 502 },
])("classifies a $status opening refusal as $category", async ({ status, body, category, http }) => {
	const { provider, repo } = await setup((call) => (call.method === "POST" ? Response.json(body, { status, headers: status === 429 ? { "retry-after": "17" } : {} }) : Response.json([])));
	const error = await provider.createPullRequest({ repo, head: "feature", base: "main", title: "T", body: "B" }).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(ProviderGitError);
	expect(error).toMatchObject({ status: http, providerError: { category, upstreamStatus: status, ...(status === 429 ? { retryAfterMs: 17_000 } : {}) } });
});

it("keeps a token mint failure its own sanitized error, never a provider refusal", async () => {
	const { provider, repo } = await setup(() => new Response("ghs_secret", { status: 403 }), { mint: () => new Response("ghs_secretbody", { status: 403 }) });
	const error = await provider.createPullRequest({ repo, head: "feature", base: "main", title: "T", body: "B" }).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(GitHubAppError);
	expect(error).not.toBeInstanceOf(ProviderGitError);
	expect(String(error)).not.toContain("ghs_secret");
});

it("reads a bare owner/name repository on the default host, and still refuses other shapes", async () => {
	const { provider } = await setup(() => new Response("nope", { status: 404 }));
	expect(provider.parseRepoUrl("acme/demo")).toEqual(provider.parseRepoUrl("https://github.com/acme/demo"));
	expect(provider.parseRepoUrl("acme/demo.git")).toEqual(provider.parseRepoUrl("https://github.com/acme/demo"));
	expect(() => provider.parseRepoUrl("acme")).toThrow();
	expect(() => provider.parseRepoUrl("acme/demo/extra")).toThrow();
	expect(() => provider.parseRepoUrl("https://example.test/acme/demo")).toThrow();
});

it("refuses a truncated or mismatched PEM at configuration time, naming the variable, and takes a whole one", async () => {
	const key = await privateKey();
	const env = (privateKeyValue: string) => ({ PIM_GITHUB_APP_ID: "123", PIM_GITHUB_APP_PRIVATE_KEY: privateKeyValue });
	expect(githubAppStatus(env(key))).toMatchObject({ configured: true, appId: "123" });
	// The shapes an env file actually arrives in when a key is mangled on its way in: the header
	// alone, a literal-\n key whose body was cut, and an RSA begin with a plain end.
	const header = key.split("\n")[0]!;
	const truncated = `${header}\\n${key.split("\n")[1]!.slice(0, 40)}\\n${key.split("\n")[2]}`;
	for (const bad of [header, truncated, key.replace("END PRIVATE KEY", "END RSA PRIVATE KEY"), key.replace(/BEGIN PRIVATE KEY/, "BEGIN RSA PRIVATE KEY")]) {
		const status = githubAppStatus(env(bad));
		expect(status.configured, bad.slice(0, 40)).toBe(false);
		if (!status.configured) expect(status.problem).toContain("PIM_GITHUB_APP_PRIVATE_KEY");
	}
});

describe("Gitea pull-request duplicate recovery", () => {
	const instance = giteaInstance("gitea-test", "https://gitea.example.test");
	const side = (ref: string, fullName: string, id = 7) => ({ ref, repository: { id, full_name: fullName } });
	const giteaPull = (over: Record<string, unknown> = {}) => ({
		number: 4,
		state: "open",
		html_url: "https://gitea.example.test/acme/demo/pull/4",
		head: side("feature", "acme/demo"),
		base: side("main", "acme/demo"),
		...over,
	});
	const setupGitea = (listed: () => Response) => {
		const fetchIt: Fetch = async (input, init) => {
			const url = new URL(String(input));
			if ((init?.method ?? "GET") === "POST") return Response.json({ message: "already exists" }, { status: 409 });
			expect(url.search).toContain("state=open");
			return listed();
		};
		const provider = new GiteaProvider(instance, { accessToken: async () => "tok" } as unknown as GiteaConnection, { fetch: fetchIt });
		return { provider, repo: provider.parseRepoUrl("https://gitea.example.test/acme/demo") };
	};
	const attempt = async (listed: () => Response) => {
		const { provider, repo } = setupGitea(listed);
		return provider.createPullRequest({ repo, head: "feature", base: "main", title: "T", body: "B" }).catch((e: unknown) => e);
	};

	it("adopts only a verified same-repository open pull request", async () => {
		expect(await attempt(() => Response.json([giteaPull()]))).toEqual({ url: "https://gitea.example.test/acme/demo/pull/4", number: 4 });
	});

	it.each([
		["fork head with the same branch name", () => Response.json([giteaPull({ head: side("feature", "evil/demo") })])],
		["missing head repository identity", () => Response.json([giteaPull({ head: { ref: "feature" } })])],
		["missing base repository identity", () => Response.json([giteaPull({ base: { ref: "main" } })])],
		["closed pull request", () => Response.json([giteaPull({ state: "closed" })])],
		["missing state", () => Response.json([giteaPull({ state: undefined })])],
		["wrong base", () => Response.json([giteaPull({ base: side("release", "acme/demo") })])],
		["wrong head", () => Response.json([giteaPull({ head: side("other", "acme/demo") })])],
		["different repository ids", () => Response.json([giteaPull({ head: side("feature", "acme/demo", 8) })])],
		["zero number", () => Response.json([giteaPull({ number: 0, html_url: "https://gitea.example.test/acme/demo/pull/0" })])],
	])("keeps the original refusal for %s", async (_name, listed) => {
		const error = await attempt(listed);
		expect(error).toBeInstanceOf(ProviderGitError);
		expect(error).toMatchObject({ providerError: { upstreamStatus: 409, category: "validation" } });
	});

	it("keeps the original refusal when recovery is malformed or the host is down", async () => {
		for (const listed of [
			() => new Response("not json", { status: 200 }),
			() => Response.json({ nope: true }),
			() => new Response("down", { status: 503 }),
			() => { throw new Error("network down"); },
		]) {
			const error = await attempt(listed);
			expect(error).toBeInstanceOf(ProviderGitError);
			expect(error).toMatchObject({ providerError: { upstreamStatus: 409, category: "validation" } });
		}
	});
});

it("refuses a GitHub pull-request answer whose number is not a positive safe integer", async () => {
	for (const number of [0, -1, 1.5]) {
		const { provider, repo } = await setup(() => Response.json({ html_url: "https://github.com/acme/demo/pull/0", number }, { status: 201 }));
		await expect(provider.createPullRequest({ repo, head: "feature", base: "main", title: "T", body: "B" })).rejects.toThrow("malformed");
	}
	const unverified = await setup((call) => (call.method === "POST" ? Response.json({ message: "Validation Failed" }, { status: 422 }) : Response.json([{ number: 0, state: "open", html_url: "https://github.com/acme/demo/pull/0", head: { ref: "feature", repo: { full_name: "acme/demo" } }, base: { ref: "main", repo: { full_name: "acme/demo" } } }])));
	const error = await unverified.provider.createPullRequest({ repo: unverified.repo, head: "feature", base: "main", title: "T", body: "B" }).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(ProviderGitError);
});
