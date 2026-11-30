// The git broker, end to end: the real git client in a "sandbox" directory talks to the broker, which talks to `git http-backend` standing in for the git host.
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { BUILD_EGRESS } from "@pim/coding/workspace/egress";
import { OpenShellWorkspaceProvider } from "@pim/coding/workspace/openshell";
import { gitBroker, pushCommands } from "../src/http/git-broker";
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
		return new Promise<{ status: number; stdout: string; stderr: string }>((done) =>
			execFile("git", [...header, "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", env: { PATH: process.env.PATH!, HOME: cwd, GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) => done({ status: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr })),
		);
	};
	const url = () => `${broker.url}/api/coding/git/acme/app.git`;
	const hostRef = (ref: string) => execFileSync("git", ["--git-dir", s.bare, "rev-parse", ref], { encoding: "utf8" }).trim();
	const sandbox = () => mkdtempSync(join(tmpdir(), "sbx-"));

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
		const { threadId } = await s.forge.start(ada, startReq("openshell-pi-flow", { harness: "pi" }));
		const branch = (await s.store.get(threadId))!.branch!;
		const main = hostRef("main");
		const prs = s.git.pullRequests.length;
		const upstreamStart = host.requests.length;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path: "sum.cjs", content: "module.exports = (a, b) => a + b;\n" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("test", { command: "node -e 'const a=require(\"node:assert/strict\");a.match(process.version,/^v26\\./);a.equal(require(\"./sum.cjs\")(7, -3), 4)' && test \"$(pnpm --version)\" = 12.0.0" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("bash", { command: `git add sum.cjs && git -c user.name=Pim -c user.email=coding@pim.invalid commit -m 'Add sum' && git push origin HEAD:refs/heads/${branch} && node /workspace/.config/pim/git/helper.mjs pull-request --title 'Add sum' --body 'Tested 7 plus -3'` }), { stopReason: "toolUse" }),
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

	it("reads a push's commands from its pkt-lines", () => {
		const line = (text: string) => new TextEncoder().encode((text.length + 4).toString(16).padStart(4, "0") + text);
		const a = "a".repeat(40);
		const b = "b".repeat(40);
		const body = new Uint8Array([...line(`${a} ${b} refs/heads/x\0report-status`), ...new TextEncoder().encode("0000"), 1, 2, 3]);
		expect(pushCommands(body)).toEqual([{ old: a, next: b, ref: "refs/heads/x" }]);
		expect(() => pushCommands(new TextEncoder().encode("zzzz"))).toThrow();
	});
});
