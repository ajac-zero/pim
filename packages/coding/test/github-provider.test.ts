import { expect, it } from "vitest";
import { GitHubApp, type Fetch } from "../src/git-broker/github-app";
import { GitHubProvider } from "../src/git-broker/github-provider";

const NOW = Date.parse("2026-01-01T00:00:00Z");
const base64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

async function privateKey(): Promise<string> {
	const { privateKey } = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
	return `-----BEGIN PRIVATE KEY-----\n${base64((await crypto.subtle.exportKey("pkcs8", privateKey)) as ArrayBuffer)}\n-----END PRIVATE KEY-----`;
}

type Call = { method: string; path: string; authorization: string; body: unknown };

/** A GitHub that mints a distinct token for each request, and records every call. */
function fakeGitHub(pulls: (call: Call) => Response = () => Response.json({ html_url: "https://github.com/acme/demo/pull/7", number: 7 }, { status: 201 })) {
	const calls: Call[] = [];
	let minted = 0;
	const fetch: Fetch = async (input, init) => {
		const url = new URL(String(input));
		const call: Call = { method: init?.method ?? "GET", path: url.pathname + url.search, authorization: new Headers(init?.headers).get("authorization") ?? "", body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined };
		calls.push(call);
		if (call.path.endsWith("/access_tokens")) return Response.json({ token: `ghs_${++minted}`, expires_at: new Date(NOW + 60 * 60_000).toISOString() }, { status: 201 });
		return pulls(call);
	};
	return { calls, fetch, tokenRequests: () => calls.filter((call) => call.path.endsWith("/access_tokens")).map((call) => call.body) };
}

async function setup(pulls?: (call: Call) => Response) {
	const github = fakeGitHub(pulls);
	const app = new GitHubApp({ appId: "1", privateKey: await privateKey(), installationId: "99", webhookSecret: null }, { fetch: github.fetch, now: () => NOW });
	const provider = new GitHubProvider(app, { fetch: github.fetch });
	return { github, app, provider, repo: provider.parseRepoUrl("https://github.com/acme/demo") };
}

it("asks for the least each kind of token needs, and keeps the three apart", async () => {
	const { github, app, repo } = await setup();
	const read = await app.installationToken(repo, "read");
	const write = await app.installationToken(repo, "write");
	const pullRequest = await app.installationToken(repo, "pull_request");
	expect(github.tokenRequests()).toEqual([
		{ repositories: ["demo"], permissions: { contents: "read" } },
		{ repositories: ["demo"], permissions: { contents: "write" } },
		{ repositories: ["demo"], permissions: { pull_requests: "write" } },
	]);
	expect(new Set([read.token, write.token, pullRequest.token]).size).toBe(3);
	// Each is cached under its own key: asking again mints nothing.
	expect(await app.installationToken(repo, "pull_request")).toBe(pullRequest);
	expect(await app.installationToken(repo, "write")).toBe(write);
	expect(await app.installationToken(repo, "read")).toBe(read);
	expect(github.tokenRequests()).toHaveLength(3);
});

it("opens a pull request with a pull-request token, not the push token", async () => {
	const { github, app, repo, provider } = await setup();
	const push = await provider.credential(repo, "write");
	expect(await provider.createPullRequest({ repo, head: "feature", base: "main", title: "T", body: "B" })).toEqual({ url: "https://github.com/acme/demo/pull/7", number: 7 });
	const pull = github.calls.find((call) => call.path === "/repos/acme/demo/pulls")!;
	expect(pull.body).toEqual({ head: "feature", base: "main", title: "T", body: "B" });
	expect(pull.authorization).toBe(`Bearer ${(await app.installationToken(repo, "pull_request")).token}`);
	expect(pull.authorization).not.toBe(`Bearer ${push!.token}`);
	expect(github.tokenRequests()).toContainEqual({ repositories: ["demo"], permissions: { pull_requests: "write" } });
});

it("finds the open pull request with the pull-request token when GitHub answers 422", async () => {
	const { github, app, repo, provider } = await setup((call) =>
		call.method === "POST" ? new Response("{}", { status: 422 }) : Response.json([{ html_url: "https://github.com/acme/demo/pull/3", number: 3 }]),
	);
	expect(await provider.createPullRequest({ repo, head: "feature", base: "main", title: "T", body: "B" })).toEqual({ url: "https://github.com/acme/demo/pull/3", number: 3 });
	const authorization = `Bearer ${(await app.installationToken(repo, "pull_request")).token}`;
	const lookup = github.calls.find((call) => call.method === "GET" && call.path.startsWith("/repos/acme/demo/pulls?"))!;
	expect(lookup.path).toBe("/repos/acme/demo/pulls?state=open&head=acme%3Afeature&base=main");
	expect(lookup.authorization).toBe(authorization);
	expect(github.calls.find((call) => call.method === "POST" && call.path === "/repos/acme/demo/pulls")!.authorization).toBe(authorization);
});
