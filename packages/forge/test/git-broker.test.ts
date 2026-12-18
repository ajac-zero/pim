// The git broker, end to end: the real git client in a "sandbox" directory talks to the broker, which talks to `git http-backend` standing in for the git host.
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { BUILD_EGRESS } from "@pim/coding/workspace/egress";
import { OpenShellWorkspaceProvider } from "@pim/coding/workspace/openshell";
import { GitHubApp } from "@pim/coding/git-broker/github-app";
import { GitHubProvider } from "@pim/coding/git-broker/github-provider";
import { ProviderRegistry, providerGitError } from "@pim/coding/git-broker/provider";
import { workspaceCredentialHelper } from "@pim/coding/git-broker/workspace-credential";
import { gitBroker, pushCommands } from "../src/http/git-broker";
import { codingRest } from "../src/http/rest";
import { GitHubAppError } from "@pim/coding/git-broker/github-app";
import { GitBrokerNotConfiguredError } from "@pim/coding/git-broker/config";
import { ProviderGitHost, providerUpstream } from "../src/provider-git";
import { FORGE_INSTRUCTIONS } from "../src/cli-port";
import { PI_CODING_PROMPT, PiTurnPort } from "../src/pi-port";
import { prepareCheckout, REPO_DIR } from "../src/git-checkout";
import { WorkspaceAgentComputeProvider } from "../src/workspace-agent";
import { ScriptedPort, startReq, ada, stack } from "./stack";
import { GitHttpHost } from "./git-http-backend";
import { serve } from "./serve";

describe("git broker over smart HTTP", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let host: GitHttpHost;
	let broker: Awaited<ReturnType<typeof serve>>;
	let n = 0;
	const UPSTREAM_AUTH = "Basic dXBzdHJlYW06c2VjcmV0";

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		execFileSync("git", ["--git-dir", s.bare, "config", "http.receivepack", "true"]);
		host = await new GitHttpHost(s.dir).start();
		broker = await serve(gitBroker({ credentials: s.credentials, store: s.store, git: s.git, upstream: async () => ({ url: `${host.url}/app.git`, authorization: UPSTREAM_AUTH }) }));
	});
	afterAll(async () => {
		await broker.stop();
		await host.stop();
		await s.close();
	});

	const thread = async () => {
		const { threadId } = await s.forge.start(ada, startReq(`broker-${++n}`, { harness: "claude-code" }));
		await s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) } }).step(threadId);
		return (await s.store.get(threadId))!;
	};
	/** The git client runs as a child process, asynchronously: the broker is served from this very process. */
	const git = (cwd: string, token: string | null, ...args: string[]) => {
		const header = token ? ["-c", `http.extraHeader=Authorization: Bearer ${token}`] : [];
		// Hermetic git config: no host system or global config, and a credential helper that answers nothing. With no
		// helper configured at all, macOS Git falls back to its osxkeychain default and can prompt for the login
		// keychain; the bearer header above is the only credential these clones and pushes use.
		return new Promise<{ status: number; stdout: string; stderr: string }>((done) =>
			execFile("git", [...header, "-c", "credential.helper=!true", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", env: { PATH: process.env.PATH!, HOME: cwd, GIT_CONFIG_GLOBAL: join(cwd, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) => done({ status: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr })),
		);
	};
	const url = () => `${broker.url}/api/coding/git/acme/app.git`;
	const hostRef = (ref: string) => execFileSync("git", ["--git-dir", s.bare, "rev-parse", ref], { encoding: "utf8" }).trim();
	const sandbox = () => mkdtempSync(join(tmpdir(), "sbx-"));

	it("adopts an existing PR through steer, preserves the workspace and old credentials, and only refreshes that exact head", async () => {
		const t = await thread();
		const other = await thread();
		const { privateKey } = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
		const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey("pkcs8", privateKey) as ArrayBuffer).toString("base64")}\n-----END PRIVATE KEY-----`;
		const prHost = await new GitHttpHost(s.dir).start();
		let workflows = false;
		let protectedHead = false;
		let closed = false;
		let head = "existing-layout";
		let defaultBranch = "main";
		let afterAncestry: (() => Promise<void>) | undefined;
		const mints: Record<string, string>[] = [];
		const metadata: unknown[] = [];
		const api: typeof fetch = async (input, init) => {
			const u = new URL(String(input));
			if (u.hostname === "github.com") {
				if (workflows && init?.method === "POST" && u.pathname.endsWith("/git-receive-pack")) {
					const authorization = new Headers(init.headers).get("authorization")!;
					const index = Number(atob(authorization.slice(6)).split("host-token-")[1]) - 1;
					if (mints[index]?.workflows !== "write") return new Response("Workflow write permission required", { status: 403 });
				}
				return fetch(`${prHost.url}/app.git${u.pathname.slice("/acme/app.git".length)}${u.search}`, init);
			}
			if (u.pathname === "/app/installations/99") return Response.json({ permissions: { contents: "write", ...(workflows ? { workflows: "write" } : {}) } });
			if (u.pathname.endsWith("/access_tokens")) {
				const sent = JSON.parse(init!.body as string);
				expect(sent.repositories).toEqual(["app"]);
				mints.push(sent.permissions);
				return Response.json({ token: `host-token-${mints.length}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
			}
			if (u.pathname === "/repos/acme/app") return Response.json({ default_branch: defaultBranch });
			if (u.pathname.includes("/branches/")) return Response.json({ name: head, protected: protectedHead });
			if (u.pathname.includes("/compare/")) {
				const [a, b] = u.pathname.split("/compare/")[1]!.split("...");
				const ancestor = await s.git.isAncestor(t.repo, a!, b!);
				const change = afterAncestry;
				afterAncestry = undefined;
				await change?.();
				return Response.json({ status: ancestor ? "ahead" : "diverged" });
			}
			if (u.pathname === "/repos/acme/app/pulls/57") {
				if (init?.method === "PATCH") metadata.push(JSON.parse(init.body as string));
				return Response.json({ number: 57, state: closed ? "closed" : "open", merged: false, html_url: "https://github.com/acme/app/pull/57", head: { ref: head, repo: { full_name: "acme/app" } }, base: { ref: "main", repo: { full_name: "acme/app" } } });
			}
			throw new Error(`Unexpected fake GitHub route ${u.pathname}`);
		};
		const app = new GitHubApp({ appId: "1", privateKey: pem, installationId: "99", webhookSecret: null }, { fetch: api });
		const registry = new ProviderRegistry([new GitHubProvider(app, { fetch: api })]);
		const gitHost = new ProviderGitHost({ registry });
		const forge = s.forgeWith({ git: gitHost });
		const rest = codingRest({ forge, store: s.store, scheduler: s.scheduler, db: s.db, authenticate: async () => ({ actor: ada, via: "session" }) });
		const grant = async (value: unknown) => (await rest(new Request("https://pim.test/api/coding/threads/" + t.threadId + "/steer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ update_pull_request: value }) })))!;
		const exposed = await serve(gitBroker({ credentials: s.credentials, store: s.store, git: gitHost, upstream: providerUpstream({ registry }), fetch: api }));
		const token = s.credentials.gitToken(t, { repo: t.repo, scope: "push" });
		const read = s.credentials.gitToken(t, { repo: t.repo, scope: "read" });
		const main = hostRef("main");
		execFileSync("git", ["--git-dir", s.bare, "update-ref", `refs/heads/${head}`, main]);
		const dir = sandbox();
		// Install the unchanged pre-grant helper once, just as an existing workspace already has it.
		writeFileSync(join(dir, "helper.mjs"), workspaceCredentialHelper, { mode: 0o700 });
		writeFileSync(join(dir, "credential.json"), JSON.stringify({ url: `${exposed.url}/api/coding/git/acme/app.git`, token }), { mode: 0o600 });
		const helper = (...args: string[]) => new Promise<{ status: number; stdout: string; stderr: string }>((done) =>
			execFile(process.execPath, [join(dir, "helper.mjs"), "pull-request", ...args], { env: { PATH: process.env.PATH!, NO_PROXY: "*" }, encoding: "utf8" }, (err, stdout, stderr) => done({ status: err ? 1 : 0, stdout, stderr })),
		);
		try {
			expect((await git(dir, token, "clone", `${exposed.url}/api/coding/git/acme/app.git`, "w")).status).toBe(0);
			const w = join(dir, "w");
			writeFileSync(join(w, "refresh.txt"), "saved work\n");
			await git(w, null, "add", ".");
			await git(w, null, "commit", "-m", "Ordinary work");
			// An installation without Workflows still pushes ordinary files to its generated branch.
			expect((await git(w, token, "push", "origin", `HEAD:refs/heads/${t.branch}`)).status).toBe(0);
			mkdirSync(join(w, ".github/workflows"), { recursive: true });
			writeFileSync(join(w, ".github/workflows/check.yml"), "name: Check\non: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo checked\n");
			await git(w, null, "add", ".");
			await git(w, null, "commit", "-m", "Refresh existing PR");
			const saved = (await git(w, null, "rev-parse", "HEAD")).stdout.trim();
			const push = (tok = token, ref = head, flags: string[] = []) => git(w, tok, "push", ...flags, "origin", `HEAD:refs/heads/${ref}`);
			expect((await push()).status).not.toBe(0);
			// A grant still needs coding:push, and an applicable human approval is not replaced by coding:steer.
			await s.db.query("update pim_forge.forge_grants set revoked_at = now() where permission = 'coding:push'");
			expect((await grant(57)).status).toBe(403);
			await s.authz.grant({ subjectType: "user", subjectId: ada.ownerId, permission: "coding:push", grantedBy: "admin", requiresApproval: true });
			const pending = await (await grant(57)).json() as { status: string; approvalId: string };
			expect(pending.status).toBe("approval_required");
			expect((await push()).status).not.toBe(0);
			await forge.decideApproval(ada, pending.approvalId, true);
			expect((await grant(57)).status).toBe(200);
			const adopted = (await s.store.get(t.threadId))!;
			expect(adopted).toMatchObject({ branch: t.branch, workspaceRef: t.workspaceRef, gatewayNonce: t.gatewayNonce, pullRequestGrant: { repo: t.repo, number: 57, branch: head } });
			// Malformed commands and ref injection are refused by the actual broker, not merely by the git client.
			for (const ref of [`refs/heads/${head}\nrefs/heads/main`, `refs/heads/${head}\0hidden`, "refs/heads/main", `refs/heads/${head}:refs/heads/other`]) {
				const line = `${main} ${saved} ${ref}\0report-status`;
				const body = (Buffer.byteLength(line) + 4).toString(16).padStart(4, "0") + line + "0000";
				const response = await fetch(`${exposed.url}/api/coding/git/acme/app.git/git-receive-pack`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/x-git-receive-pack-request" }, body });
				expect([400, 403]).toContain(response.status);
			}
			// A contents-only write token already exists. A newly granted workflows permission must replace it, even before expiry.
			expect(mints).toContainEqual({ contents: "write" });
			workflows = true;
			const renewed = await fetch(`${exposed.url}/api/coding/git/acme/app.git/credential`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
			const fresh = (await renewed.json() as { token: string }).token;
			expect((await push(read)).status).not.toBe(0);
			expect((await push(s.credentials.gitToken(other, { repo: other.repo, scope: "push" }))).status).not.toBe(0);
			expect((await push(token, "unrelated-layout")).status).not.toBe(0);
			expect((await push(s.credentials.gitToken(t, { repo: "acme/elsewhere", scope: "push" }))).status).not.toBe(0);
			const accepted = await push(fresh);
			expect(accepted.status, accepted.stderr).toBe(0);
			expect(hostRef(head)).toBe(saved);
			expect(execFileSync("git", ["--git-dir", s.bare, "show", `${head}:.github/workflows/check.yml`], { encoding: "utf8" })).toContain("name: Check");
			expect(mints).toContainEqual({ contents: "write", workflows: "write" });
			const existing = await helper();
			expect(existing.status, existing.stderr).toBe(0);
			expect(existing.stdout).toBe("https://github.com/acme/app/pull/57\n#57\n");
			expect(metadata).toEqual([]);
			const updated = await helper("--title", "From old helper", "--body", "No workspace rebuild");
			expect(updated.status, updated.stderr).toBe(0);
			expect(updated.stdout).toBe(existing.stdout);
			expect(readFileSync(join(dir, "helper.mjs"), "utf8")).toBe(workspaceCredentialHelper);
			const pr = await fetch(`${exposed.url}/api/coding/git/acme/app.git/pull-request`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ title: "Refreshed", body: "Checked", head: "main", base: "evil" }) });
			expect(await pr.json()).toMatchObject({ number: 57, head, base: "main" });
			expect(metadata).toEqual([{ title: "From old helper", body: "No workspace rebuild" }, { title: "Refreshed", body: "Checked" }]);
			// More saved work: protection and PR changes take effect with the old credential too.
			writeFileSync(join(w, "refresh.txt"), "more saved work\n");
			await git(w, null, "commit", "-am", "More work");
			for (const condition of ["protected", "closed", "retargeted"] as const) {
				protectedHead = condition === "protected";
				closed = condition === "closed";
				head = condition === "retargeted" ? "different-head" : "existing-layout";
				expect((await push(token, "existing-layout")).status, condition).not.toBe(0);
			}
			head = "existing-layout";
			closed = false;
			protectedHead = false;
			const oldCredentialPush = await push(token);
			expect(oldCredentialPush.status, oldCredentialPush.stderr).toBe(0);
			let latestSaved = (await git(w, null, "rev-parse", "HEAD")).stdout.trim();
			expect(hostRef(head)).toBe(latestSaved);
			// A credential and successful advertisement do not freeze permission for a receive-pack already staging a valid fast-forward.
			writeFileSync(join(w, "refresh.txt"), "candidate held during authorization change\n");
			await git(w, null, "commit", "-am", "Race candidate");
			for (const condition of ["revoked", "protected", "default"] as const) {
				afterAncestry = async () => {
					if (condition === "revoked") expect((await grant(null)).status).toBe(200);
					else if (condition === "protected") protectedHead = true;
					else defaultBranch = head;
				};
				const refused = await push(fresh);
				expect(refused.status, condition).not.toBe(0);
				expect(afterAncestry, "the push reached the staging/ancestry boundary").toBeUndefined();
				expect(hostRef(head)).toBe(latestSaved);
				expect(execFileSync("git", ["--git-dir", s.bare, "for-each-ref", "refs/heads/pim-staging"], { encoding: "utf8" }).trim()).toBe("");
				protectedHead = false;
				defaultBranch = "main";
				if (condition === "revoked") {
					const approval = await (await grant(57)).json() as { status: string; approvalId: string };
					expect(approval.status).toBe("approval_required");
					await forge.decideApproval(ada, approval.approvalId, true);
					expect((await grant(57)).status).toBe(200);
				}
			}
			// The very same candidate succeeds once the grant and protection are valid again.
			const resumed = await push(token);
			expect(resumed.status, resumed.stderr).toBe(0);
			latestSaved = (await git(w, null, "rev-parse", "HEAD")).stdout.trim();
			expect(hostRef(head)).toBe(latestSaved);
			expect((await git(w, token, "push", "origin", `:refs/heads/${head}`)).status).not.toBe(0);
			await git(w, null, "reset", "--hard", main);
			writeFileSync(join(w, "fork.txt"), "divergent\n");
			await git(w, null, "add", ".");
			await git(w, null, "commit", "-m", "Divergent");
			expect((await push(token, head, ["--force"])).status).not.toBe(0);
			expect(hostRef(head)).toBe(latestSaved);
			expect(hostRef("main")).toBe(main);
			// Revocation must refuse an otherwise valid fast-forward, with either credential.
			await git(w, null, "reset", "--hard", latestSaved);
			writeFileSync(join(w, "refresh.txt"), "work after revocation\n");
			await git(w, null, "commit", "-am", "Not authorized");
			expect((await grant(null)).status).toBe(200);
			expect((await push(token)).status).not.toBe(0);
			expect((await push(fresh)).status).not.toBe(0);
			expect(hostRef(head)).toBe(latestSaved);
			expect((await s.store.get(t.threadId))!.pullRequestGrant).toBeNull();
			expect(execFileSync("git", ["--git-dir", s.bare, "for-each-ref", "refs/heads/pim-staging"], { encoding: "utf8" }).trim()).toBe("");
		} finally {
			await exposed.stop();
			await prHost.stop();
			await s.db.query("update pim_forge.forge_grants set revoked_at = now() where permission = 'coding:push'");
			await s.authz.grant({ subjectType: "user", subjectId: ada.ownerId, permission: "coding:push", grantedBy: "admin" });
		}
	});

	it.skipIf(!process.env.OPENSHELL_LIVE_GATEWAY)("runs Pi's clone, edit, test, commit, push and PR request through the real OpenShell workspace and git broker", async () => {
		// The model alone is scripted. The worker, database, credential helper, git client, broker, smart-HTTP host and sandbox commands are real. A PR is recorded by the disposable local host, never GitHub.
		const seed = join(s.dir, "seed");
		writeFileSync(join(seed, ".nvmrc"), "26\n");
		writeFileSync(join(seed, "package.json"), JSON.stringify({ name: "coding-live", private: true, packageManager: "pnpm@12.0.0" }));
		for (const args of [["add", "."], ["commit", "-m", "Pin Node and pnpm"], ["push", s.bare, "main"]]) expect((await git(seed, null, ...args)).status).toBe(0);
		const env = process.env;
		const provider = OpenShellWorkspaceProvider.connect({ gateway: env.OPENSHELL_LIVE_GATEWAY!, credentials: () => ({ caCert: readFileSync(env.OPENSHELL_LIVE_CA!), clientCert: readFileSync(env.OPENSHELL_LIVE_CERT!), clientKey: readFileSync(env.OPENSHELL_LIVE_KEY!) }), diskQuotaMiB: Number(env.OPENSHELL_LIVE_QUOTA_MIB), readySeconds: 240 });
		const exposed = await serve(gitBroker({ credentials: s.credentials, store: s.store, git: s.git, upstream: async () => ({ url: `${host.url}/app.git`, authorization: UPSTREAM_AUTH }) }), "0.0.0.0");
		const brokerUrl = exposed.url.replace("127.0.0.1", "host.openshell.internal");
		const compute = new WorkspaceAgentComputeProvider(provider, { image: env.OPENSHELL_LIVE_IMAGE!, egressAllow: [new URL(brokerUrl).host, ...BUILD_EGRESS] });
		const faux = fauxProvider({ provider: "coding-live", models: [{ id: "m" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		const pi = new PiTurnPort({ store: s.store, compute, models: async () => models, defaultModel: { provider: "coding-live", modelId: "m" }, lookMs: 50 });
		const worker = s.worker({ compute, repoDir: REPO_DIR, image: env.OPENSHELL_LIVE_IMAGE!, prepareWorkspace: (t, h) => prepareCheckout({ compute, credentials: s.credentials, publicUrl: brokerUrl }, t, h), turns: { pi } });
		const { threadId } = await s.forge.start(ada, startReq("openshell-pi-flow", { harness: "pi", profile: { providerId: "coding-live", model: "m" } }));
		const branch = (await s.store.get(threadId))!.branch!;
		const main = hostRef("main");
		const prs = s.git.pullRequests.length;
		const upstreamStart = host.requests.length;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path: "sum.cjs", content: "module.exports = (a, b) => a + b;\n" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("test", { command: "node -e 'const a=require(\"node:assert/strict\");a.match(process.version,/^v26\\./);a.equal(require(\"./sum.cjs\")(7, -3), 4)' && test \"$(pnpm --version)\" = 12.0.0" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("bash", { command: `git add sum.cjs && git -c user.name=Pim -c user.email=coding@pim.invalid commit -m 'Add sum' && git push origin HEAD:refs/heads/${branch} && node ../.config/pim/git/helper.mjs pull-request --title 'Add sum' --body 'Tested 7 plus -3'` }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Committed, tested and requested review."),
		]);
		try {
			expect(await worker.step(threadId)).toBe("done");
			const t = (await s.store.get(threadId))!;
			expect(t, t.stateDetail ?? "").toMatchObject({ state: "idle", stateReason: null });
			expect(t.provisioning).toMatchObject({ environment: { toolchains: expect.arrayContaining([expect.objectContaining({ tool: "node", status: "installed" }), expect.objectContaining({ tool: "pnpm", status: "installed" })]) } });
			expect(faux.getPendingResponseCount()).toBe(0);
			const messages = (await s.forge.transcript(ada, threadId)).events;
			expect(messages.filter((e) => e.role === "tool").map((e) => e.data.isError)).toEqual([false, false, false]);
			expect(messages.at(-1)!.data.text).toBe("Committed, tested and requested review.");
			expect(execFileSync("git", ["--git-dir", s.bare, "show", `${branch}:sum.cjs`], { encoding: "utf8" })).toBe("module.exports = (a, b) => a + b;\n");
			expect(t.lastPushedSha).toBe(hostRef(branch));
			expect(hostRef("main")).toBe(main);
			expect(s.git.pullRequests.slice(prs)).toEqual([expect.objectContaining({ branch, base: "main", title: "Add sum", body: "Tested 7 plus -3" })]);
			expect(t.pullRequest).toMatchObject({ number: prs + 1 });
			expect(host.requests.length).toBeGreaterThan(upstreamStart);
			expect(host.requests.slice(upstreamStart).every((r) => r.auth === UPSTREAM_AUTH)).toBe(true);
			// A usable helper must renew the sandbox's bounded grant, not copy the git host's credential into the workspace.
			const ws = await compute.workspace(t.workspaceRef);
			const cred = JSON.parse(new TextDecoder().decode(await ws.readFile("/workspace/.config/pim/git/credential.json")));
			expect(cred.url).toBe(`${brokerUrl}/api/coding/git/acme/app.git`);
			expect(cred.token).toMatch(/^pimgit_/);
			expect(JSON.stringify(cred)).not.toContain(UPSTREAM_AUTH);
			const refused = await compute.exec(t.workspaceRef, ["git", "push", "origin", "HEAD:refs/heads/main"], { cwd: REPO_DIR });
			expect(refused.code).not.toBe(0);
			expect(hostRef("main")).toBe(main);
		} finally {
			const t = await s.store.get(threadId);
			if (t?.workspaceRef) await compute.destroy(t.workspaceRef);
			await exposed.stop();
		}
	}, 300_000);

	it("clones with a token, pushes the thread's own branch, records it, and hides the host's credential", async () => {
		const t = await thread();
		const dir = sandbox();
		const push = s.credentials.gitToken(t, { repo: "acme/app", scope: "push" });
		const clone = await git(dir, push, "clone", url(), "w");
		expect(clone.status, clone.stderr).toBe(0);
		const w = join(dir, "w");
		await git(w, null, "checkout", "-b", t.branch!);
		execFileSync("sh", ["-c", "echo hi > a.txt"], { cwd: w });
		await git(w, null, "add", ".");
		await git(w, null, "commit", "-m", "work");
		const sha = (await git(w, null, "rev-parse", "HEAD")).stdout.trim();
		const pushed = await git(w, push, "push", "origin", `HEAD:refs/heads/${t.branch}`);
		expect(pushed.status, pushed.stderr).toBe(0);
		expect(hostRef(`refs/heads/${t.branch}`)).toBe(sha);
		expect((await s.store.get(t.threadId))!.lastPushedSha).toBe(sha);
		expect((await s.forge.eventsAfter(ada, t.threadId)).some((e) => e.kind === "git.push")).toBe(true);
		// The host only ever saw the broker's own credential, never the sandbox's token.
		expect(host.requests.length).toBeGreaterThan(0);
		expect(host.requests.every((r) => r.auth === UPSTREAM_AUTH)).toBe(true);
	});

	it("refuses a push to main, to another branch, to a branch that isn't the thread's own, a delete, and a push on a read token", async () => {
		const t = await thread();
		const dir = sandbox();
		const push = s.credentials.gitToken(t, { repo: "acme/app", scope: "push" });
		const read = s.credentials.gitToken(t, { repo: "acme/app", scope: "read" });
		expect((await git(dir, read, "clone", url(), "w")).status).toBe(0);
		const w = join(dir, "w");
		execFileSync("sh", ["-c", "echo x > b.txt"], { cwd: w });
		await git(w, null, "add", ".");
		await git(w, null, "commit", "-m", "c");
		const mainBefore = hostRef("main");
		for (const ref of ["refs/heads/main", "refs/heads/feature/x", "refs/heads/someone-elses-1234", "refs/heads/pim-staging/x", `refs/heads/${t.branch}-2`, "refs/tags/v1"]) {
			const r = await git(w, push, "push", "origin", `HEAD:${ref}`);
			expect(r.status, ref).not.toBe(0);
			expect(r.stderr, ref).toMatch(/403|refused|denied/i);
		}
		// A read grant can't even start a push; a delete is refused whoever asks.
		expect((await git(w, read, "push", "origin", `HEAD:refs/heads/${t.branch}`)).status).not.toBe(0);
		expect((await git(w, push, "push", "origin", `HEAD:refs/heads/${t.branch}`)).status).toBe(0);
		expect((await git(w, push, "push", "origin", `:refs/heads/${t.branch}`)).status).not.toBe(0);
		expect(hostRef("main")).toBe(mainBefore);
		expect(hostRef(`refs/heads/${t.branch}`)).toBeTruthy();
	});

	/** The thread's own branch pushed through the broker, as the agent in its workspace does. */
	const pushed = async (t: Awaited<ReturnType<typeof thread>>, push: string) => {
		const dir = sandbox();
		expect((await git(dir, push, "clone", url(), "w")).status).toBe(0);
		const w = join(dir, "w");
		await git(w, null, "checkout", "-b", t.branch!);
		execFileSync("sh", ["-c", "echo pr > pr.txt"], { cwd: w });
		await git(w, null, "add", ".");
		await git(w, null, "commit", "-m", "work");
		expect((await git(w, push, "push", "origin", `HEAD:refs/heads/${t.branch}`)).status).toBe(0);
	};
	const openPr = (token: string, body?: unknown, repo = "acme/app") => fetch(`${broker.url}/api/coding/git/${repo}.git/pull-request`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

	it("opens the pull request of the token's own thread and branch, and nothing the body says changes where it goes", async () => {
		const t = await thread();
		const push = s.credentials.gitToken(t, { repo: "acme/app", scope: "push" });
		const read = s.credentials.gitToken(t, { repo: "acme/app", scope: "read" });
		// Before the branch is on the host there is nothing to open.
		const early = await openPr(push, { title: "Early" });
		expect(early.status).toBe(409);
		expect(((await early.json()) as { code: string }).code).toBe("not_pushed");
		await pushed(t, push);
		const before = s.git.pullRequests.length;
		const res = await openPr(push, { title: "  Add the thing ", body: "Changed a; ran the tests.", head: "main", base: "release", branch: "other-branch", repo: "evil/x" });
		expect(res.status).toBe(200);
		const answer = (await res.json()) as { url: string; number: number; title: string; base: string; head: string };
		expect(answer).toMatchObject({ title: "Add the thing", base: "main", head: t.branch });
		expect(s.git.pullRequests.length).toBe(before + 1);
		expect(s.git.pullRequests.at(-1)).toMatchObject({ repo: t.repo, branch: t.branch, base: "main", title: "Add the thing", body: "Changed a; ran the tests." });
		expect((await s.store.get(t.threadId))!.pullRequest).toMatchObject({ url: answer.url, number: answer.number });
		// Without a body it is the task's, and with no body at all it still works; nothing was merged.
		expect((await openPr(push)).status).toBe(200);
		expect((await openPr(push, { title: 5 })).status).toBe(400);
		// A read-only token, another repository's token and a thread that no longer lives are refused.
		expect((await openPr(read, {})).status).toBe(403);
		expect((await openPr(s.credentials.gitToken(t, { repo: "acme/other", scope: "push" }), {})).status).toBe(403);
		expect((await fetch(`${broker.url}/api/coding/git/acme/app.git/pull-request`, { method: "POST" })).status).toBe(401);
		const count = s.git.pullRequests.length;
		await s.forge.archive(ada, t.threadId);
		expect((await openPr(push, {})).status).toBe(403);
		const gone = await thread();
		const goneToken = s.credentials.gitToken(gone, { repo: "acme/app", scope: "push" });
		await s.forge.abort(ada, gone.threadId);
		expect((await openPr(goneToken, {})).status).toBe(403);
		expect(s.git.pullRequests.length).toBe(count);
		expect(hostRef("main")).toBeTruthy();
	});

	it("keeps the design's guard: a push token never reaches main, another branch or a delete, and the agents are told to push their own branch and open the pull request", async () => {
		const t = await thread();
		const push = s.credentials.gitToken(t, { repo: "acme/app", scope: "push" });
		await pushed(t, push);
		const dir = sandbox();
		expect((await git(dir, push, "clone", url(), "w")).status).toBe(0);
		const w = join(dir, "w");
		execFileSync("sh", ["-c", "echo z > z.txt"], { cwd: w });
		await git(w, null, "add", ".");
		await git(w, null, "commit", "-m", "z");
		const main = hostRef("main");
		const mine = hostRef(`refs/heads/${t.branch}`);
		for (const ref of ["refs/heads/main", "refs/heads/not-mine", "refs/heads/feature"]) expect((await git(w, push, "push", "origin", `HEAD:${ref}`)).status, ref).not.toBe(0);
		expect((await git(w, push, "push", "origin", `:refs/heads/${t.branch}`)).status).not.toBe(0);
		expect(hostRef("main")).toBe(main);
		expect(hostRef(`refs/heads/${t.branch}`)).toBe(mine);
		for (const text of [PI_CODING_PROMPT, FORGE_INSTRUCTIONS]) {
			expect(text).toContain("git push origin HEAD:refs/heads/<branch>");
			expect(text).toContain("helper.mjs pull-request");
			expect(text).toMatch(/never push[^.]*main/i);
			expect(text).toContain("The coordinating assistant may push or merge only when authorized by the user, subject to applicable approvals and repository branch protection.");
			expect(text).not.toContain("A person reviews and merges");
			expect(text).not.toMatch(/Pim pushes|coding_merge|coding_push/);
		}
	});

	it("takes a fast-forward of the thread's branch but refuses a force push, leaving the branch and no staging refs behind", async () => {
		const t = await thread();
		const dir = sandbox();
		const push = s.credentials.gitToken(t, { repo: "acme/app", scope: "push" });
		expect((await git(dir, push, "clone", url(), "w")).status).toBe(0);
		const w = join(dir, "w");
		await git(w, null, "checkout", "-b", t.branch!);
		const commit = async (file: string) => {
			execFileSync("sh", ["-c", `echo ${file} > ${file}`], { cwd: w });
			await git(w, null, "add", ".");
			await git(w, null, "commit", "-m", file);
			return (await git(w, null, "rev-parse", "HEAD")).stdout.trim();
		};
		await commit("one.txt");
		expect((await git(w, push, "push", "origin", `HEAD:refs/heads/${t.branch}`)).status).toBe(0);
		const two = await commit("two.txt");
		const ff = await git(w, push, "push", "origin", `HEAD:refs/heads/${t.branch}`);
		expect(ff.status, ff.stderr).toBe(0);
		expect(hostRef(`refs/heads/${t.branch}`)).toBe(two);
		expect((await s.store.get(t.threadId))!.lastPushedSha).toBe(two);
		// Rewrite history and force it: refused, and the branch stays where it was.
		await git(w, null, "reset", "--hard", "HEAD~2");
		await commit("other.txt");
		const forced = await git(w, push, "push", "--force", "origin", `HEAD:refs/heads/${t.branch}`);
		expect(forced.status).not.toBe(0);
		expect(forced.stderr).toMatch(/fast-forward|403|rejected/i);
		expect(hostRef(`refs/heads/${t.branch}`)).toBe(two);
		expect((await s.store.get(t.threadId))!.lastPushedSha).toBe(two);
		expect(execFileSync("git", ["--git-dir", s.bare, "for-each-ref", "refs/heads/pim-staging"], { encoding: "utf8" }).trim()).toBe("");
	});

	it("checks the thread's state on every request: abort, archive and suspension cut a token off at once", async () => {
		const dir = sandbox();
		const ok = async (tok: string) => (await git(dir, tok, "ls-remote", url())).status === 0;
		const a = await thread();
		const ta = s.credentials.gitToken(a, { repo: "acme/app", scope: "read" });
		expect(await ok(ta)).toBe(true);
		await s.forge.abort(ada, a.threadId);
		expect(await ok(ta)).toBe(false);

		const b = await thread();
		const tb = s.credentials.gitToken(b, { repo: "acme/app", scope: "read" });
		expect(await ok(tb)).toBe(true);
		await s.authz.setSuspended("ada", true);
		expect(await ok(tb)).toBe(false);
		await s.authz.setSuspended("ada", false);
		expect(await ok(tb)).toBe(true);
		await s.forge.archive(ada, b.threadId);
		expect(await ok(tb)).toBe(false);

		const c = await thread();
		expect(await ok("pimgit_forged.token")).toBe(false);
		expect(await ok(s.credentials.gitToken(c, { repo: "acme/other", scope: "read" }))).toBe(false);
	});

	it("trades a grant for a fresh one on the credential endpoint, only while the thread lives", async () => {
		const t = await thread();
		const old = s.credentials.gitToken(t, { repo: "acme/app", scope: "push", ttlMs: 60_000 });
		const res = await fetch(`${url()}/credential`, { method: "POST", headers: { authorization: `Bearer ${old}` } });
		expect(res.status).toBe(200);
		const { token } = (await res.json()) as { token: string };
		expect(token).toMatch(/^pimgit_/);
		expect(token).not.toBe(old);
		expect((await git(sandbox(), token, "ls-remote", url())).status).toBe(0);
		await s.forge.archive(ada, t.threadId);
		expect((await fetch(`${url()}/credential`, { method: "POST", headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
		expect((await fetch(`${url()}/info/refs?service=git-upload-pack`)).status).toBe(401);
	});

	it("asks the host again when it is rate limiting or briefly down, after the pause it asked for, and passes on what it still says after the last try", async () => {
		const t = await thread();
		const read = s.credentials.gitToken(t, { repo: "acme/app", scope: "read" });
		const answers: Response[] = [];
		const waits: number[] = [];
		let asks = 0;
		let outage = false;
		const flaky = await serve(
			gitBroker({
				credentials: s.credentials,
				store: s.store,
				git: s.git,
				upstream: async () => ({ url: `${host.url}/app.git`, authorization: UPSTREAM_AUTH }),
				sleep: async (ms) => void waits.push(ms),
				random: () => 0,
				fetch: async (input, init) => {
					if (String(input).includes("info/refs")) asks++;
					if (answers.length) return answers.shift()!;
					return outage ? new Response("down", { status: 503 }) : fetch(input, init);
				},
			}),
		);
		try {
			const ls = (token: string) => git(sandbox(), token, "ls-remote", `${flaky.url}/api/coding/git/acme/app.git`);
			// Rate limited with a Retry-After, then briefly unavailable, then well.
			answers.push(new Response("slow down", { status: 429, headers: { "retry-after": "2" } }), new Response("bad gateway", { status: 502 }));
			const ok = await ls(read);
			expect(ok.status, ok.stderr).toBe(0);
			expect(ok.stdout).toContain("refs/heads/main");
			expect(asks).toBe(3);
			expect(waits).toEqual([2000, 2000]);
			// A host that stays down is asked a bounded number of times, and its answer is what the sandbox's git sees.
			asks = 0;
			outage = true;
			const down = await ls(read);
			expect(down.status).not.toBe(0);
			expect(down.stderr).toMatch(/503/);
			expect(asks).toBe(4);
		} finally {
			await flaky.stop();
		}
	});

	it("refuses a fetch's negotiation past the limit unread, and cuts off an answer that is too large", async () => {
		const t = await thread();
		const read = s.credentials.gitToken(t, { repo: "acme/app", scope: "read" });
		const small = await serve(gitBroker({ credentials: s.credentials, store: s.store, git: s.git, upstream: async () => ({ url: `${host.url}/app.git`, authorization: UPSTREAM_AUTH }), maxRequestBytes: 64, maxResponseBytes: 50 }));
		try {
			const big = await fetch(`${small.url}/api/coding/git/acme/app.git/git-upload-pack`, { method: "POST", headers: { authorization: `Bearer ${read}`, "content-type": "application/x-git-upload-pack-request" }, body: "x".repeat(65) });
			expect(big.status).toBe(413);
			// The answer is cut off part-way, which the sandbox's git reports as a failed fetch.
			await expect((async () => (await fetch(`${small.url}/api/coding/git/acme/app.git/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${read}` } })).arrayBuffer())()).rejects.toThrow();
		} finally {
			await small.stop();
		}
	});

	it("answers git's exact auth probe empty with 200 after admission, with no mutation or push event, and refuses bad credentials", async () => {
		const t = await thread();
		const push = s.credentials.gitToken(t, { repo: "acme/app", scope: "push" });
		const read = s.credentials.gitToken(t, { repo: "acme/app", scope: "read" });
		const probe = (token: string | null, body: BodyInit = "0000") => fetch(`${url()}/git-receive-pack`, { method: "POST", headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/x-git-receive-pack-request" }, body });
		const before = host.requests.length;
		const events = (await s.forge.eventsAfter(ada, t.threadId)).filter((e) => e.kind === "git.push").length;
		const main = hostRef("main");
		const ok = await probe(push);
		expect(ok.status).toBe(200);
		expect(ok.headers.get("content-type")).toBe("application/x-git-receive-pack-result");
		expect((await ok.arrayBuffer()).byteLength).toBe(0);
		expect(host.requests.length).toBe(before);
		expect(hostRef("main")).toBe(main);
		expect((await s.forge.eventsAfter(ada, t.threadId)).filter((e) => e.kind === "git.push").length).toBe(events);
		// Read-only, wrong-repository, expired and missing credentials are refused, never probed through.
		expect((await probe(read)).status).toBe(403);
		expect((await probe(s.credentials.gitToken(t, { repo: "acme/other", scope: "push" }))).status).toBe(403);
		expect((await probe(s.credentials.gitToken(t, { repo: "acme/app", scope: "push", ttlMs: -1 }))).status).toBe(403);
		expect((await probe(null)).status).toBe(401);
		expect((await probe("pimgit_forged.token"))).toMatchObject({ status: 403 });
		// A flush plus trailing data is malformed, not a probe.
		const trailing = await probe(push, new Uint8Array([...new TextEncoder().encode("0000"), 1, 2, 3]));
		expect([400, 403]).toContain(trailing.status);
		expect(host.requests.length).toBe(before);
		expect(hostRef("main")).toBe(main);
	});

	it("caps an oversized chunked push while reading, without reaching upstream", async () => {
		const t = await thread();
		const push = s.credentials.gitToken(t, { repo: "acme/app", scope: "push" });
		let upstreamCalls = 0;
		const small = await serve(gitBroker({ credentials: s.credentials, store: s.store, git: s.git, maxPushBytes: 1024, upstream: async () => { upstreamCalls++; return { url: `${host.url}/app.git`, authorization: UPSTREAM_AUTH }; } }));
		try {
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					for (let i = 0; i < 8; i++) controller.enqueue(new Uint8Array(512).fill(65));
					controller.close();
				},
			});
			const res = await fetch(`${small.url}/api/coding/git/acme/app.git/git-receive-pack`, { method: "POST", headers: { authorization: `Bearer ${push}`, "content-type": "application/x-git-receive-pack-request" }, body: stream, duplex: "half" } as RequestInit);
			expect(res.status).toBe(413);
			expect(upstreamCalls).toBe(0);
		} finally {
			await small.stop();
		}
	});

	it("pushes an incompressible pack over 1 MiB on the default postBuffer, first and fast-forward, after its probe", async () => {
		const t = await thread();
		const push = s.credentials.gitToken(t, { repo: "acme/app", scope: "push" });
		const lengths: number[] = [];
		const reads: Promise<void>[] = [];
		const inner = gitBroker({ credentials: s.credentials, store: s.store, git: s.git, upstream: async () => ({ url: `${host.url}/app.git`, authorization: UPSTREAM_AUTH }) });
		const exposed = await serve(async (req) => {
			if (req.method === "POST" && new URL(req.url).pathname.endsWith("/git-receive-pack")) reads.push(req.clone().arrayBuffer().then((b) => void lengths.push(b.byteLength)));
			return inner(req);
		});
		try {
			const dir = sandbox();
			const base = `${exposed.url}/api/coding/git/acme/app.git`;
			expect((await git(dir, push, "clone", base, "w")).status).toBe(0);
			const w = join(dir, "w");
			await git(w, null, "checkout", "-b", t.branch!);
			writeFileSync(join(w, "blob.bin"), randomBytes(1_500_000));
			await git(w, null, "add", ".");
			await git(w, null, "commit", "-m", "big one");
			const first = await git(w, push, "push", "origin", `HEAD:refs/heads/${t.branch}`);
			expect(first.status, first.stderr).toBe(0);
			await Promise.all(reads);
			expect(lengths).toContain(4);
			expect(hostRef(`refs/heads/${t.branch}`)).toBe((await git(w, null, "rev-parse", "HEAD")).stdout.trim());
			writeFileSync(join(w, "blob2.bin"), randomBytes(1_500_000));
			await git(w, null, "add", ".");
			await git(w, null, "commit", "-m", "big two");
			const seen = lengths.length;
			const second = await git(w, push, "push", "origin", `HEAD:refs/heads/${t.branch}`);
			expect(second.status, second.stderr).toBe(0);
			await Promise.all(reads);
			expect(lengths.slice(seen)).toContain(4);
			expect(hostRef(`refs/heads/${t.branch}`)).toBe((await git(w, null, "rev-parse", "HEAD")).stdout.trim());
			expect((await s.store.get(t.threadId))!.lastPushedSha).toBe(hostRef(`refs/heads/${t.branch}`));
		} finally {
			await exposed.stop();
		}
	});

	it("answers a host's HTTP 502 with a bounded diagnostic the workspace can probe back, without its body", async () => {
		const t = await thread();
		const push = s.credentials.gitToken(t, { repo: "acme/app", scope: "push" });
		const canary = "CANARY" + "upstreambody";
		const deps = {
			credentials: s.credentials,
			store: s.store,
			git: s.git,
			upstream: async () => ({ url: "https://github.com/acme/app.git", authorization: "Basic dXBzdHJlYW06c2VjcmV0" }),
			fetch: async () => new Response(`${canary} Authorization: Basic ${canary}`, { status: 502, headers: { "content-type": "text/html" } }),
			sleep: async () => {},
			random: () => 0,
		};
		const failing = await serve(gitBroker(deps));
		try {
			const base = `${failing.url}/api/coding/git/acme/app.git`;
			// The real git client fails, as it did before; what it can no longer do is lose why.
			expect((await git(sandbox(), push, "clone", base, "w")).status).not.toBe(0);
			const direct = await fetch(`${base}/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${push}` } });
			expect(direct.status).toBe(502);
			const body = (await direct.json()) as { error: string; code: string; stage: string; upstreamStatus: number; retryable: boolean; correlationId: string };
			expect(body).toMatchObject({ code: "upstream_unavailable", stage: "advertisement", upstreamStatus: 502, retryable: true, repo: "acme/app" });
			expect(JSON.stringify(body)).not.toContain(canary);
			// The authenticated probe returns the last diagnostic recorded for this thread.
			const probe = await fetch(`${base}/diagnostic`, { method: "POST", headers: { authorization: `Bearer ${push}` } });
			expect(probe.status).toBe(200);
			const { diagnostic } = (await probe.json()) as { diagnostic: Record<string, unknown> | null };
			expect(diagnostic).toMatchObject({ stage: "advertisement", code: "upstream_unavailable", upstreamStatus: 502, retryable: true, correlationId: body.correlationId });
			expect(JSON.stringify(diagnostic)).not.toContain(canary);
			// Another thread's token sees no diagnostic of this thread's.
			const other = await thread();
			const theirs = await fetch(`${base}/diagnostic`, { method: "POST", headers: { authorization: `Bearer ${s.credentials.gitToken(other, { repo: "acme/app", scope: "push" })}` } });
			expect(((await theirs.json()) as { diagnostic: unknown }).diagnostic).toBeNull();
			// The diagnostic lives in the thread's store, not the handler: a rebuilt handler
			// over the same store answers the same probe with the same reference.
			await failing.stop();
			const rebuilt = await serve(gitBroker(deps));
			try {
				const again = await fetch(`${rebuilt.url}/api/coding/git/acme/app.git/diagnostic`, { method: "POST", headers: { authorization: `Bearer ${push}`, "content-type": "application/json" }, body: JSON.stringify({ since: 0 }) });
				expect(((await again.json()) as { diagnostic: Record<string, unknown> | null }).diagnostic).toMatchObject({ correlationId: body.correlationId, code: "upstream_unavailable" });
				// A probe from a later attempt does not inherit the earlier attempt's failure.
				const later = await fetch(`${rebuilt.url}/api/coding/git/acme/app.git/diagnostic`, { method: "POST", headers: { authorization: `Bearer ${push}`, "content-type": "application/json" }, body: JSON.stringify({ since: Date.now() + 60_000 }) });
				expect(((await later.json()) as { diagnostic: unknown }).diagnostic).toBeNull();
			} finally {
				await rebuilt.stop();
			}
		} finally {
			await failing.stop().catch(() => {});
		}
	});

	it("names a failed GitHub App token mint as credential acquisition, not a bare 502, for a private repository", async () => {
		const t = await thread();
		const push = s.credentials.gitToken(t, { repo: "acme/app", scope: "push" });
		let mode: "refused" | "unconfigured" | "unreachable" = "refused";
		const failing = await serve(gitBroker({
			credentials: s.credentials,
			store: s.store,
			git: s.git,
			upstream: async () => {
				if (mode === "refused") throw new GitHubAppError("GitHub answered HTTP 401 when asked for a token for acme/app", 401);
				if (mode === "unreachable") throw new TypeError("fetch failed");
				throw new GitBrokerNotConfiguredError("Set PIM_GITHUB_APP_PRIVATE_KEY too.");
			},
		}));
		try {
			const base = `${failing.url}/api/coding/git/acme/app.git`;
			const refused = await fetch(`${base}/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${push}` } });
			expect(refused.status).toBe(502);
			expect(await refused.json()).toMatchObject({ error: "Something went wrong", code: "credential_mint_failed", stage: "credentials", repo: "acme/app" });
			// The recorded diagnostic (which the workspace probe recovers) carries the mint's
			// own safe refusal wording and status; the response body stays generic for git.
			const probe = await fetch(`${base}/diagnostic`, { method: "POST", headers: { authorization: `Bearer ${push}` } });
			const { diagnostic } = (await probe.json()) as { diagnostic: Record<string, unknown> | null };
			expect(diagnostic).toMatchObject({ stage: "credentials", code: "credential_mint_failed", upstreamStatus: 401, retryable: false, repo: "acme/app" });
			expect(String(diagnostic!.message)).toContain("HTTP 401");

			mode = "unconfigured";
			const unconfigured = await fetch(`${base}/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${push}` } });
			expect(unconfigured.status).toBe(502);
			await unconfigured.text();
			const again = await fetch(`${base}/diagnostic`, { method: "POST", headers: { authorization: `Bearer ${push}` } });
			expect(((await again.json()) as { diagnostic: Record<string, unknown> | null }).diagnostic).toMatchObject({ stage: "credentials", code: "git_app_not_configured", retryable: false });
			// A credential failure that is no classified mint error still lands on the
			// credential stage, because resolving the remote is resolving its credential.
			mode = "unreachable";
			const unreachable = await fetch(`${base}/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${push}` } });
			expect(unreachable.status).toBe(502);
			await unreachable.text();
			const third = await fetch(`${base}/diagnostic`, { method: "POST", headers: { authorization: `Bearer ${push}` } });
			expect(((await third.json()) as { diagnostic: Record<string, unknown> | null }).diagnostic).toMatchObject({ stage: "credentials", code: "network_unreachable", retryable: true });
		} finally {
			await failing.stop();
		}
	});

	it("shows a git host's validation refusal through the pull-request endpoint, safely and classified", async () => {
		const t = await thread();
		const push = s.credentials.gitToken(t, { repo: "acme/app", scope: "push" });
		await pushed(t, push);
		const original = s.git.openPullRequest.bind(s.git);
		const refusing = async () => {
			throw providerGitError({ operation: `opening a pull request on ${t.repo}`, provider: "GitHub", status: 422, bodyText: JSON.stringify({ message: "Validation Failed", errors: [{ message: "No commits between main and x" }, { message: "leaked ghs_0123456789secret" }] }), headers: new Headers({ "x-request-id": "req-forge-1" }) });
		};
		s.git.openPullRequest = refusing as typeof s.git.openPullRequest;
		try {
			const res = await openPr(push, { title: "T" });
			expect(res.status).toBe(422);
			const body = (await res.json()) as { error: string; code: string; category: string; upstreamStatus: number; details: string[]; requestId: string };
			expect(body).toMatchObject({ code: "provider_error", category: "validation", upstreamStatus: 422, provider: "GitHub", requestId: "req-forge-1" });
			expect(body.error).toContain("Validation Failed");
			expect(body.details.join(" ")).toContain("No commits between");
			expect(body.details).toEqual(["Validation Failed", "No commits between the head and base branches"]);
			expect(JSON.stringify(body)).not.toContain("ghs_0123");
		} finally {
			s.git.openPullRequest = original;
		}
		// An unknown error stays generic.
		s.git.openPullRequest = (async () => { throw new Error("ghs_hiddensecret boom"); }) as typeof s.git.openPullRequest;
		const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const res = await openPr(push, { title: "T" });
			expect(res.status).toBe(502);
			const body = (await res.json()) as { error: string; code: string; correlationId?: string; stage?: string };
			expect(body).toMatchObject({ error: "Something went wrong", code: "internal" });
			expect(body.correlationId).toEqual(expect.stringMatching(/^[A-Za-z0-9-]{36}$/));
			expect(body.stage).toBe("broker");
			expect(JSON.stringify(body)).not.toContain("hiddensecret");
			const logged = warned.mock.calls.map((c) => String(c[0])).join("\n");
			expect(logged).toContain(body.correlationId!);
			expect(logged).not.toContain("hiddensecret");
		} finally {
			warned.mockRestore();
			s.git.openPullRequest = original;
		}
	});

	it("omits synthetic credentials from a host refusal through Forge HTTP, keeping useful validation", async () => {
		const t = await thread();
		const push = s.credentials.gitToken(t, { repo: "acme/app", scope: "push" });
		await pushed(t, push);
		const canaries = ["CANARYghpFORGE", "CANARYpimgitFORGE", "CANARYbasicFORGE", "CANARYurlFORGE", "CANARYctrlFORGE"];
		const original = s.git.openPullRequest.bind(s.git);
		s.git.openPullRequest = (async () => {
			throw providerGitError({
				operation: `opening a pull request on ${t.repo}`,
				provider: "GitHub",
				status: 422,
				bodyText: JSON.stringify({
					message: "Validation Failed",
					errors: [
						{ message: `ghp_${canaries[0]} pimgit_${canaries[1]}.sig` },
						{ message: `Basic ${canaries[2]}` },
						{ message: `https://user:${canaries[3]}@github.com/acme/app` },
						{ message: `Bearer\u0000${canaries[4]}` },
						{ resource: "PullRequest", field: "head", code: "invalid", message: "No commits between main and feature" },
						{ resource: "PullRequest", field: "base", code: "missing_field" },
						{ message: "A pull request already exists for acme:feature" },
					],
				}),
			});
		}) as typeof s.git.openPullRequest;
		try {
			const res = await openPr(push, { title: "T" });
			expect(res.status).toBe(422);
			const text = await res.text();
			for (const canary of canaries) expect(text, canary).not.toContain(canary);
			expect(text).not.toMatch(/ghp_|pimgit_|Basic |Bearer |https:\/\/user:/);
			const body = JSON.parse(text) as { details: string[]; category: string };
			expect(body.category).toBe("validation");
			expect(body.details).toContain("No commits between the head and base branches");
			expect(body.details).toContain("PullRequest.head: invalid");
			expect(body.details).toContain("PullRequest.base: missing_field");
			expect(body.details).toContain("A pull request already exists for this head and base");
		} finally {
			s.git.openPullRequest = original;
		}
	});

	it("reads a push's commands from its pkt-lines", () => {
		const line = (text: string) => new TextEncoder().encode((text.length + 4).toString(16).padStart(4, "0") + text);
		const a = "a".repeat(40);
		const b = "b".repeat(40);
		const body = new Uint8Array([...line(`${a} ${b} refs/heads/x\0report-status`), ...new TextEncoder().encode("0000"), 1, 2, 3]);
		expect(pushCommands(body)).toEqual([{ old: a, next: b, ref: "refs/heads/x" }]);
		expect(() => pushCommands(new TextEncoder().encode("zzzz"))).toThrow();
	});
});
