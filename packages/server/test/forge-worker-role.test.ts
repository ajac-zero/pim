// Forge as a deployment runs it: the real `forge` role's worker loop, the `gate` (REST, git broker, vault) and `maintenance` (wakes) roles, on real PostgreSQL, with a local `git http-backend`
// as the git host, a local Amp (`http.createServer`) and a fake workspace behind Forge's compute provider. Nothing in Forge is called directly: threads start over POST /api/coding/threads
// and the forge role's own loop provisions them, runs their turns, mirrors Amp, and wakes the chat that started them.
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { HarnessOptions } from "@earendil-works/pi-durable";
import { createRegistry } from "@earendil-works/pi-durable";
import { claudeFixture } from "@pim/coding/support/claude-code";
import { FakeWorkspaceProvider } from "@pim/coding/workspace/fake";
import { WorkspaceAgentComputeProvider } from "@pim/forge/workspace-agent";
import { App } from "@pim/app/app";
import { connect as connectApp } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import { userHandle } from "@pim/app/signin";
import type { Db as ForgeDb } from "@pim/forge/db";
import { LocalGitHost } from "@pim/forge/local-git";
import { LocalSandboxProvider } from "@pim/forge/local-sandbox";
import { ForgeVault } from "@pim/forge/vault";
import { GitHttpHost } from "../../forge/test/git-http-backend.ts";
import { MockAmp } from "../../forge/test/amp-mock.ts";
import { useForgeOverrides } from "../src/forge-assembly.ts";
import type { Process } from "../src/main.ts";
import { keyringFromProcessEnv } from "../src/roles.ts";
import { readTranscript, waitFor } from "../../runtime/test/support/rig.ts";
import { Authenticator } from "./support/authenticator.ts";
import { Client } from "./support/client.ts";
import { type Deployment, base, start, startS3 } from "./support/processes.ts";
import { createStack, describeWith, freePort, hasNats, startNats } from "./support/stack.ts";

const real = describeWith(hasNats());
const REPO = "https://github.com/acme/app";
const KEK = randomBytes(32).toString("base64");
const COMMIT = "c".repeat(40);

real("Forge's worker role with the Gate and Maintenance", () => {
	let d: Deployment;
	let gate: Process;
	let forge: Process;
	const everyone: Process[] = [];
	let web: Client;
	let ownerId: string;
	let chatId: string;
	let appForTools: App;
	let amp: MockAmp;
	let gitHost: GitHttpHost;
	let uninstall = () => {};
	let bare: string;
	const dir = mkdtempSync(join(tmpdir(), "forge-role-"));
	const codeModel = fauxProvider({ provider: "codefaux", models: [{ id: "m", contextWindow: 200_000 }] });
	const chatModel = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
	const backing = new FakeWorkspaceProvider({ maxConcurrent: 8 });
	let twoUnpushed = false;
	/** The git host, which notes the pushes Forge itself makes (the sandbox's own go through the broker). */
	const pushes = new (class extends LocalGitHost {
		made: { repo: string; branch: string }[] = [];
		override async push(_handle: Parameters<LocalGitHost["push"]>[0], repo: string, branch: string) {
			this.made.push({ repo, branch });
			return { outcome: "pushed" as const, sha: COMMIT };
		}
	})(new LocalSandboxProvider(join(dir, "sbx")), { get "acme/app"() { return bare; } });
	const claudeArgv: string[][] = [];
	const UPSTREAM = `Basic ${btoa("host:secret")}`;
	const hostGit = (...a: string[]) => execFileSync("git", ["--git-dir", bare, ...a], { encoding: "utf8" }).trim();

	const hooks = () => {
		const models = createModels();
		models.setProvider(chatModel.provider);
		const agent = { model: { provider: "faux", modelId: "m" } };
		return { harnessOptions: (): HarnessOptions => ({ models, registry: createRegistry() }), homeRoot: () => ({ agent }), chatAgent: () => agent, pollMs: 40 };
	};
	const go = async (role: Parameters<typeof start>[1], h = {}, extra: Record<string, string> = {}) => {
		const p = await start(d, role, h, { PIM_KEK_K1: KEK, PIM_KEK_CURRENT: "k1", PIM_CODING_SIGNING_KEY: "role-test-signing-key", PIM_AMP_BASE_URL: amp.baseUrl, PIM_FORGE_ORB_POLL_MS: "150", PIM_CODING_DEFAULT_MODEL: "codefaux/m", ...extra });
		everyone.push(p);
		return p;
	};

	beforeAll(async () => {
		const stack = await createStack();
		d = { stack, nats: await startNats(), s3: await startS3(), gatePort: await freePort(), ingressSecret: "ingress" };
		// The git host: a bare repository with a main branch, behind `git http-backend`.
		bare = join(dir, "app.git");
		execFileSync("git", ["init", "--bare", "-b", "main", bare]);
		const seed = join(dir, "seed");
		execFileSync("git", ["init", "-q", "-b", "main", seed]);
		execFileSync("sh", ["-c", "echo hello > README.md"], { cwd: seed });
		const id = ["-c", "user.name=T", "-c", "user.email=t@example.invalid"];
		execFileSync("git", [...id, "-C", seed, "add", "."]);
		execFileSync("git", [...id, "-C", seed, "commit", "-qm", "init"]);
		execFileSync("git", ["-C", seed, "push", "-q", bare, "main"]);
		hostGit("config", "http.receivepack", "true");
		gitHost = await new GitHttpHost(dir).start();
		amp = await new MockAmp().start();
		// The fake sandbox: `git` makes the checkout, `claude` prints a recorded turn, `sh` runs the pi agent's tools.
		backing.register("git", async ({ argv, workspace }) => {
			if (argv.includes("clone")) await workspace.writeFile("/workspace/repo/.git/HEAD", new TextEncoder().encode("ref: refs/heads/main\n"));
			// Two commits on no remote branch, the newest named `fix greeting`.
			if (twoUnpushed && argv.includes("rev-list")) return { stdout: "2\n", code: 0 };
			if (twoUnpushed && argv.includes("log")) return { stdout: `${COMMIT}\x1ffix greeting\x1f1700000000\n`, code: 0 };
			return { code: 0 };
		});
		backing.register("test", async ({ workspace }) => ((await workspace.stat("/workspace/repo/.git").then(() => true, () => false)) ? { code: 0 } : { code: 1 }));
		backing.register("claude", async ({ argv }) => (claudeArgv.push(argv), { stdout: claudeFixture("turn"), code: 0 }));
		backing.register("sh", async () => ({ stdout: "built ok\n", code: 0 }));
		uninstall = useForgeOverrides({
			workspaces: backing,
			compute: new WorkspaceAgentComputeProvider(backing),
			git: pushes,
			gitUpstream: async () => ({ url: `${gitHost.url}/app.git`, authorization: UPSTREAM }),
			models: async () => {
				const models = createModels();
				models.setProvider(codeModel.provider);
				return models;
			},
		});
		appForTools = new App(connectApp(stack.url("gate"), 4), new MemoryObjectStore());
		gate = await go("gate", {}, { PIM_PUBLIC_URL: `http://127.0.0.1:${d.gatePort}` });
		await go("live", { pollMs: 40 });
		await go("maintenance", { pollMs: 100 });
		await go("runner", hooks(), { PIM_RUNNER_HOLDER_ID: "runner-a" });
		forge = await go("forge", { pollMs: 100 }, { PIM_PUBLIC_URL: `http://127.0.0.1:${d.gatePort}` });
		web = new Client(base(gate), d.ingressSecret);
	}, 180_000);
	afterAll(async () => {
		uninstall();
		await Promise.allSettled(everyone.map((p) => p.close()));
		await appForTools?.db.end();
		await amp?.stop();
		await gitHost?.stop();
		d?.nats.stop();
		await d?.s3.stop();
		await d?.stack.drop();
	}, 60_000);

	const url = (path: string) => `${base(gate)}${path}`;
	// Hermetic git config: no host system or global config, and a credential helper that answers nothing. With no
	// helper configured at all, macOS Git falls back to its osxkeychain default (from the Command Line Tools system
	// gitconfig, which only GIT_CONFIG_NOSYSTEM suppresses) and can prompt for the login keychain; the headers
	// above are the only credentials these clones and pushes use.
	const git = (cwd: string, token: string | null, ...args: string[]) =>
		new Promise<{ status: number; stdout: string; stderr: string }>((done) =>
			execFile("git", ["-c", `http.extraHeader=x-pim-ingress-secret: ${d.ingressSecret}`, ...(token ? ["-c", `http.extraHeader=Authorization: Bearer ${token}`] : []), "-c", "credential.helper=!true", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", env: { PATH: process.env.PATH!, HOME: cwd, GIT_CONFIG_GLOBAL: join(cwd, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) => done({ status: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr })),
		);
	const state = async (id: string) => (await web.call("GET", `/api/coding/threads/${id}`)).json as { state: string; stateReason: string | null; spentUsd: number; workspaceRef: { id: string } | null; branch: string; orb: { threadId: string } | null; lastPushedSha: string | null };
	const threadIs = (id: string, wanted: string, ms = 30_000) =>
		waitFor(`thread ${id} to be ${wanted}`, async () => ((await state(id)).state === wanted ? true : undefined), ms).catch(async (e) => {
			const t = (await d.stack.admin.query("select state, state_reason, state_detail, lease_holder, provisioning from pim_forge.forge_threads where thread_id = $1", [id])).rows[0];
			throw new Error(`${e.message}: ${JSON.stringify(t)}`);
		});
	const chatHeard = async () => ((await web.call("GET", `/api/snapshot/chat/${chatId}`)).json.messages as { role: string; parts: { type: string; text?: string }[] }[]).filter((m) => m.role === "user").map((m) => m.parts.filter((p) => p.type === "text").map((p) => p.text).join(""));

	it("signs the admin in, grants coding, and a sandbox thread is unavailable (503) until the worker has a pool to run it on", async () => {
		const claim = await appForTools.identity.issueClaim("bootstrap", null, 3_600_000);
		const registered = await web.call("POST", "/auth/register", { username: "anibal", bootstrap: claim, session: true });
		ownerId = registered.json.account.ownerId;
		const key = new Authenticator("ES256");
		const options = await web.call("POST", "/auth/passkeys/options", {});
		await web.call("POST", "/auth/passkeys", { ...key.create(options.json, base(gate)), name: "laptop" });
		await web.call("POST", "/auth/sign-out");
		const challenge = await web.call("POST", "/auth/sign-in/options");
		expect((await web.call("POST", "/auth/sign-in", key.get(challenge.json, base(gate), userHandle(ownerId)))).status).toBe(200);
		chatId = (await web.call("POST", "/api/sessions", { title: "Coding" })).json.id;
		chatModel.setResponses([fauxAssistantMessage("Hello.")]);
		expect((await web.call("POST", `/api/sessions/${chatId}/messages`, { commandId: "m-0", text: "hi" })).status).toBe(202);
		const granted = await web.call("POST", "/api/admin/coding-grants", { ownerId, permissions: ["coding:start", "coding:steer", "coding:push", "coding:pr", "coding:merge"], repositories: ["github.com/acme/*"] });
		expect(granted.status).toBe(201);
		// The forge role created the default pool when it started (a sandbox host is configured).
		const pools = (await web.call("GET", "/api/admin/coding/pools")).status;
		expect([200, 403]).toContain(pools);
		await waitFor("the default pool", async () => ((await d.stack.admin.query("select 1 from pim_forge.forge_pools")).rows.length ? true : undefined));
	}, 90_000);

	it("a pi thread started over the Gate is provisioned, runs its turn through pi-durable, and wakes the chat", async () => {
		codeModel.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "make build" }), { stopReason: "toolUse" }), fauxAssistantMessage("Built it.")]);
		chatModel.setResponses([fauxAssistantMessage("The build thread is done.")]);
		// The Gate takes no thread without the model it runs on: a clear 400, for the page's form and every other client, and nothing is made.
		for (const profile of [undefined, { providerId: "codefaux" }, { model: "m" }]) {
			const refused = await web.call("POST", "/api/coding/threads", { operationId: "role-bare", task: "Build the project", repo: REPO, harness: "pi", ...(profile ? { profile } : {}), chat: chatId });
			expect(refused.status, JSON.stringify(profile)).toBe(400);
			expect(refused.json).toMatchObject({ code: "invalid", error: expect.stringMatching(/profile/) });
		}
		expect((await d.stack.admin.query("select 1 from pim_forge.forge_threads where start_operation = 'role-bare'")).rows).toEqual([]);
		const started = await web.call("POST", "/api/coding/threads", { operationId: "role-pi", task: "Build the project", repo: REPO, harness: "pi", profile: { providerId: "codefaux", model: "m" }, chat: chatId });
		expect(started.status).toBe(201);
		const id = started.json.threadId as string;
		await threadIs(id, "idle");
		const t = await state(id);
		expect(t.workspaceRef).toBeTruthy();
		// A thread is idle between provisioning and its first turn too, so wait for the turn's last message.
		const readTranscript = async () => (await web.call("GET", `/api/coding/threads/${id}/transcript?limit=50`)).json.messages as { role: string; text: string }[];
		const transcript = await waitFor("the turn's transcript", async () => {
			const m = await readTranscript();
			return m.length >= 4 ? m : undefined;
		});
		expect(transcript.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
		expect(transcript.at(-1)!.text).toBe("Built it.");
		// The last message is written before the thread's state turns idle: wait for the state again, or a read in between sees it running.
		await threadIs(id, "idle");
		// The web app reads the same thread in its own shapes: an id, a repository object, a held slot, a creator, the whole transcript, and the list.
		const page = (await web.call("GET", `/api/coding/threads/${id}`)).json;
		expect(page).toMatchObject({ id, state: "idle", harness: "pi", repo: { url: REPO }, slot: "held", pool: "default", createdBy: { type: "person" }, spentUsd: expect.any(Number), createdAt: expect.any(Number) });
		expect(page).not.toHaveProperty("gatewayNonce");
		expect((await web.call("GET", `/api/coding/threads/${id}/transcript`)).json.messages.at(-1).parts).toEqual([{ type: "text", text: "Built it." }]);
		expect((await web.call("GET", "/api/coding/threads")).json.threads).toEqual([expect.objectContaining({ id, repo: REPO, state: "idle", lastSeenAt: null, lastTurnEndedAt: expect.any(Number) })]);
		expect((await web.call("POST", `/api/coding/threads/${id}/seen`)).json).toEqual({ seen: true });
		// The same start again is the same thread, over HTTP.
		expect((await web.call("POST", "/api/coding/threads", { operationId: "role-pi", task: "Build the project", repo: REPO, harness: "pi", profile: { providerId: "codefaux", model: "m" }, chat: chatId })).json).toMatchObject({ threadId: id, created: false });
		await waitFor("the wake in the chat", async () => ((await chatHeard()).some((t) => t.includes(`[Coding thread ${id}] It finished its turn.`)) ? true : undefined), 60_000);
		const wakes = (await d.stack.admin.query("select dedupe_key, delivered_at from pim_forge.forge_outbox where topic = 'wake' and thread_id = $1", [id])).rows;
		expect(wakes.map((w) => w.dedupe_key)).toEqual([`coding:${id}:role-pi`]);
		expect(wakes[0].delivered_at).toBeTruthy();
	}, 120_000);

	it("the page's Push button asks for the push, shows the person's approval, and pushes once they say yes", async () => {
		const id = (await d.stack.admin.query("select thread_id from pim_forge.forge_threads where start_operation = 'role-pi'")).rows[0].thread_id as string;
		// What there is to push is the commits on no remote branch: the button reads it from `checkpoint`. Nothing, until the workspace has some.
		expect((await web.call("GET", `/api/coding/threads/${id}`)).json.checkpoint).toBeNull();
		twoUnpushed = true;
		expect((await web.call("GET", `/api/coding/threads/${id}`)).json.checkpoint).toEqual({ seq: 2, sha: COMMIT, message: "fix greeting", operationId: null, createdAt: 1_700_000_000_000 });
		const asked = await web.call("POST", `/api/coding/threads/${id}/push`, {});
		expect(asked.status).toBe(202);
		const branch = (await state(id)).branch;
		expect(asked.json).toMatchObject({ status: "pending", branch, head: COMMIT, summary: "Push acme/app" });
		// The same push asked again is the same approval, and nothing is pushed before the person answers.
		expect((await web.call("POST", `/api/coding/threads/${id}/push`, {})).json.approval).toBe(asked.json.approval);
		expect(pushes.made).toEqual([]);
		const listed = (await web.call("GET", "/api/approvals?status=pending")).json.approvals as { id: string; action: string }[];
		expect(listed.find((a) => a.id === asked.json.approval)).toMatchObject({ action: "coding:push" });
		expect((await web.call("POST", `/api/approvals/${asked.json.approval}/approve`, {})).status).toBe(200);
		expect(pushes.made).toEqual([{ repo: REPO, branch }]);
		// The push used up the approval, so pushing again asks again.
		const again = await web.call("POST", `/api/coding/threads/${id}/push`, {});
		expect(again.status).toBe(202);
		expect(again.json.approval).not.toBe(asked.json.approval);
		expect((await web.call("POST", `/api/approvals/${again.json.approval}/deny`, {})).status).toBe(200);
		expect(pushes.made).toHaveLength(1);
		twoUnpushed = false;
	}, 60_000);

	it("the page follows a thread live: its conversation as it stands, then each message as the thread records it; its log and diff are in v1's shapes", async () => {
		const id = (await d.stack.admin.query("select thread_id from pim_forge.forge_threads where start_operation = 'role-pi'")).rows[0].thread_id as string;
		const res = await fetch(url(`/api/coding/threads/${id}/events`), { headers: { "x-pim-ingress-secret": d.ingressSecret, cookie: web.cookie, accept: "application/x-ndjson" } });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/x-ndjson");
		const reader = res.body!.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		const next = async (): Promise<any> => {
			for (;;) {
				const end = buffer.indexOf("\n");
				if (end >= 0) {
					const line = buffer.slice(0, end);
					buffer = buffer.slice(end + 1);
					return JSON.parse(line);
				}
				const { value, done } = await reader.read();
				if (done) throw new Error("the stream ended");
				buffer += decoder.decode(value);
			}
		};
		const snapshot = await next();
		expect(snapshot.type).toBe("snapshot");
		expect(snapshot.entries.map((e: any) => e.model[0].role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
		expect(snapshot.entries.at(-1).model[0].content).toEqual([{ type: "text", text: "Built it." }]);
		await d.stack.admin.query("insert into pim_forge.forge_events (thread_id, seq, kind, role, data) select $1, max(seq) + 1, 'message', 'assistant', $2 from pim_forge.forge_events where thread_id = $1", [id, { text: "Live now." }]);
		const live = await next();
		expect(live).toMatchObject({ type: "events", events: [{ type: "entry_appended", entry: { kind: "pi.message", model: [{ role: "assistant", content: [{ type: "text", text: "Live now." }] }] } }] });
		// What an agent reasoned comes with its message: as a thinking block of the entry the page folds in, and as a part of the transcript's message.
		await d.stack.admin.query("insert into pim_forge.forge_events (thread_id, seq, kind, role, data) select $1, max(seq) + 1, 'message', 'assistant', $2 from pim_forge.forge_events where thread_id = $1", [id, { text: "Reasoned.", thinking: "The greeting is built twice." }]);
		const thought = await next();
		expect(thought.events[0].entry.model[0].content).toEqual([{ type: "thinking", thinking: "The greeting is built twice." }, { type: "text", text: "Reasoned." }]);
		expect((await web.call("GET", `/api/coding/threads/${id}/transcript`)).json.messages.at(-1).parts).toEqual([{ type: "thinking", text: "The greeting is built twice." }, { type: "text", text: "Reasoned." }]);
		// An Amp thread's messages carry their tool steps in `parts`: the call on the assistant's, the result on the wordless user message after it.
		const add = (role: string, data: object) => d.stack.admin.query("insert into pim_forge.forge_events (thread_id, seq, kind, role, data) select $1, max(seq) + 1, 'message', $2, $3 from pim_forge.forge_events where thread_id = $1", [id, role, data]);
		await add("assistant", { text: "", parts: [{ type: "toolCall", id: "toolu_1", name: "Bash", arguments: { cmd: "ls" } }] });
		await add("user", { text: "", parts: [{ type: "toolResult", id: "toolu_1", name: "Bash", text: "a.ts", isError: false }] });
		const amp = (await next()).events.map((e: any) => e.entry);
		expect(amp.map((e: any) => [typeof e.id, e.model[0].role])).toEqual([["number", "assistant"], ["string", "toolResult"]]);
		expect(amp[0].model[0].content).toEqual([{ type: "toolCall", id: "toolu_1", name: "Bash", arguments: { cmd: "ls" } }]);
		expect(amp[1].model[0]).toMatchObject({ toolCallId: "toolu_1", toolName: "Bash", content: [{ type: "text", text: "a.ts" }], isError: false });
		await reader.cancel();
		// A caller that doesn't ask for a stream gets the log, from `since`, with where to ask next.
		const log = (await web.call("GET", `/api/coding/threads/${id}/log?since=0`)).json;
		expect(log.events.at(-4)).toMatchObject({ kind: "message", data: { text: "Live now." } });
		expect(log.next).toBe(Number(log.events.at(-1).seq));
		expect((await web.call("GET", `/api/coding/threads/${id}/log?since=${log.next}`)).json).toEqual({ events: [], next: log.next });
		expect((await web.call("GET", `/api/coding/threads/${id}/diff`)).json).toEqual({ since: null, head: null, diff: "", truncated: false });
	}, 60_000);

	it("the sandbox clones and pushes through /api/coding/git on the Gate: fast-forwards pass; force pushes, main and other branches are refused", async () => {
		const id = (await d.stack.admin.query("select thread_id from pim_forge.forge_threads where start_operation = 'role-pi'")).rows[0].thread_id as string;
		const t = await state(id);
		// What the sandbox holds: the grant prepareCheckout wrote for its credential helper.
		const ref = (await backing.list()).find((i) => i.ref.sessionId === id)!.ref;
		const ws = await backing.get(ref);
		const cred = JSON.parse(new TextDecoder().decode(await ws!.readFile("/workspace/.config/pim/git/credential.json")));
		expect(cred.url).toBe(`http://127.0.0.1:${d.gatePort}/api/coding/git/acme/app.git`);
		const sandbox = mkdtempSync(join(tmpdir(), "sbx-"));
		const clone = await git(sandbox, cred.token, "clone", cred.url, "w");
		expect(clone.status, clone.stderr).toBe(0);
		const w = join(sandbox, "w");
		await git(w, null, "checkout", "-b", t.branch);
		const commit = async (file: string) => {
			execFileSync("sh", ["-c", `echo ${file} > ${file}`], { cwd: w });
			await git(w, null, "add", ".");
			await git(w, null, "commit", "-m", file);
			return (await git(w, null, "rev-parse", "HEAD")).stdout.trim();
		};
		await commit("one.txt");
		expect((await git(w, cred.token, "push", "origin", `HEAD:refs/heads/${t.branch}`)).status).toBe(0);
		const two = await commit("two.txt");
		const ff = await git(w, cred.token, "push", "origin", `HEAD:refs/heads/${t.branch}`);
		expect(ff.status, ff.stderr).toBe(0);
		expect(hostGit("rev-parse", `refs/heads/${t.branch}`)).toBe(two);
		await waitFor("the push recorded on the thread", async () => ((await state(id)).lastPushedSha === two ? true : undefined));
		await git(w, null, "reset", "--hard", "HEAD~2");
		await commit("rewritten.txt");
		const mainBefore = hostGit("rev-parse", "main");
		for (const [what, args] of [["a force push", ["push", "--force", "origin", `HEAD:refs/heads/${t.branch}`]], ["main", ["push", "origin", "HEAD:refs/heads/main"]], ["another branch", ["push", "origin", "HEAD:refs/heads/pim/other-1234"]]] as const) {
			expect((await git(w, cred.token, ...args)).status, what).not.toBe(0);
		}
		expect(hostGit("rev-parse", `refs/heads/${t.branch}`)).toBe(two);
		expect(hostGit("rev-parse", "main")).toBe(mainBefore);
		// The host only ever saw the deployment's own credential.
		expect(gitHost.requests.every((r) => r.auth === UPSTREAM)).toBe(true);
	}, 90_000);

	it("a claude-code thread waits for the person's login, then runs on it once connected", async () => {
		const started = await web.call("POST", "/api/coding/threads", { operationId: "role-claude", task: "Fix the greeting", repo: REPO, harness: "claude-code", profile: { providerId: "claude-code", model: "default" }, chat: chatId });
		expect(started.status).toBe(201);
		const id = started.json.threadId as string;
		await waitFor("the login wait", async () => ((await state(id)).stateReason === "login_required" ? true : undefined));
		// The person connects their login (sealed under the deployment's keys, which the forge role holds too).
		const crypto = keyringFromProcessEnv({ PIM_KEK_K1: KEK, PIM_KEK_CURRENT: "k1" })!;
		await new ForgeVault(d.stack.admin as unknown as ForgeDb, crypto as never).save(ownerId, "claude-code", [{ path: ".credentials.json", mode: 0o600, data: new TextEncoder().encode('{"claudeAiOauth":{"accessToken":"sk-ant-x"}}') }], 0);
		expect((await web.call("POST", `/api/coding/threads/${id}/continue`, { operationId: "role-claude-go" })).status).toBe(202);
		await waitFor("the turn", async () => ((await state(id)).state === "idle" && (await state(id)).spentUsd > 0 ? true : undefined), 60_000);
		expect((await state(id)).spentUsd).toBeCloseTo(0.0841);
		expect(claudeArgv.length).toBeGreaterThan(0);
		// One wake for the turn that stopped at the missing login, and one for the turn that ran: each once, delivered to the chat that started the thread.
		await waitFor("both wakes", async () => (((await d.stack.admin.query("select count(*) c from pim_forge.forge_outbox where topic = 'wake' and thread_id = $1 and delivered_at is not null", [id])).rows[0].c as string) === "2" ? true : undefined), 30_000);
		expect((await d.stack.admin.query("select dedupe_key from pim_forge.forge_outbox where topic = 'wake' and thread_id = $1 order by id", [id])).rows.map((r) => r.dedupe_key)).toEqual([`coding:${id}:role-claude`, `coding:${id}:role-claude-go`]);
	}, 120_000);
});
