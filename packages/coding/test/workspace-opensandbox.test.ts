// The OpenSandbox backend against a stand-in for the lifecycle server (test/support/fake-opensandbox.ts) in front of REAL workspace-agentd processes. This proves the provider's own logic: what it asks the server for, the owner
// checks, the tokens, the failures and the cleanup. It does not prove gVisor, the network or the egress proxy: test/live/opensandbox.live.test.ts does, against the real ones.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runConformanceSuite } from "../src/workspace/conformance";
import { AGENTD_ENTRYPOINT, OpenSandboxError, OpenSandboxWorkspaceProvider, signAllowlist } from "../src/workspace/opensandbox";
import { type ExecEvent, WorkspaceCapacityError, WorkspaceNotFoundError, type WorkspaceSpec, WorkspaceUnsupportedError } from "../src/workspace/types";
import { API_KEY, EGRESS_KEY, fakeOpenSandbox, PROXY_URL, SERVER_URL } from "./support/fake-opensandbox";

const IMAGE = "pim-workspace:local";
const fakes: ReturnType<typeof fakeOpenSandbox>[] = [];
const fake = () => {
	const f = fakeOpenSandbox();
	fakes.push(f);
	return f;
};
afterAll(async () => {
	for (const f of fakes) await f.close();
});

const provider = (f = fake(), o: Partial<ConstructorParameters<typeof OpenSandboxWorkspaceProvider>[0]> = {}) =>
	new OpenSandboxWorkspaceProvider({ serverUrl: SERVER_URL, maxConcurrent: 3, apiKey: API_KEY, proxy: { url: PROXY_URL, signingKey: EGRESS_KEY }, images: [IMAGE], fetch: f.fetch, sleep: async () => {}, ...o });

const spec = (sessionId: string, o: Partial<WorkspaceSpec> = {}): WorkspaceSpec => ({
	sessionId,
	image: IMAGE,
	repo: { url: "https://example.test/repo.git", ref: "main", branch: "work" },
	limits: { cpu: 1, memMiB: 256, diskMiB: 64, pids: 1024, wallClockMin: 5 },
	egress: { allow: ["github.com", "front.pim.internal"] },
	gitAuth: { mode: "none" },
	...o,
});

const run = async (ws: { exec(cmd: string[], o: { timeoutMs: number }): AsyncIterable<ExecEvent> }, cmd: string[]) => {
	let stdout = "";
	let exit: ExecEvent | undefined;
	for await (const e of ws.exec(cmd, { timeoutMs: 10_000 })) {
		if (e.type === "stdout") stdout += e.data;
		if (e.type === "exit") exit = e;
	}
	return { stdout, exit: exit as Extract<ExecEvent, { type: "exit" }> };
};

// The conformance suite every backend passes. Its egress case needs a network to enforce a policy on, which only the live suite has.
runConformanceSuite("opensandbox (stand-in server, real agentd)", () => { const f = fake(); f.policy.limit = 3; return provider(f); }, { spec: { image: IMAGE, limits: { cpu: 1, memMiB: 256, diskMiB: 64, pids: 1024, wallClockMin: 5 } }, egress: null });

describe("what the provider asks the server for", () => {
	it("asks for a sandbox that runs agentd, is labelled for its session, has no network policy of the server's and holds no secret of the stack", async () => {
		const f = fake();
		const p = provider(f);
		await p.create(spec("create-1", { limits: { cpu: 1.5, memMiB: 512, diskMiB: 64, pids: 1024, wallClockMin: 10 } }));
		const post = f.requests.find((r) => r.method === "POST" && r.path === "/v1/sandboxes")!;
		const body = post.body as { image: { uri: string }; entrypoint: string[]; resourceLimits: Record<string, string>; timeout: number; metadata: Record<string, string>; env: Record<string, string>; networkPolicy?: unknown };
		expect(body).toMatchObject({ image: { uri: IMAGE }, entrypoint: AGENTD_ENTRYPOINT, resourceLimits: { cpu: "1.5", memory: "512Mi" }, timeout: 600, metadata: { pimSession: "create-1", pimManaged: "1" } });
		// gVisor cannot run OpenSandbox's egress sidecar: the request carries no network policy, and the allowlist is the proxy credentials'.
		expect(body.networkPolicy).toBeUndefined();
		expect(Object.keys(body)).not.toContain("volumes");
		// The key of the server and the egress signing key never reach a sandbox, in its environment or in its proxy credentials.
		const text = JSON.stringify(body);
		expect(text).not.toContain(API_KEY);
		expect(text).not.toContain(EGRESS_KEY);
		expect(post.headers.get("open-sandbox-api-key")).toBe(API_KEY);
		expect(body.env).toMatchObject({ HOME: "/workspace", AGENTD_ROOT: "/workspace", AGENTD_PORT: "8787", NO_PROXY: "" });
		expect(body.env.AGENTD_TOKEN).toMatch(/^[\w-]{43}$/);
		expect(body.env.EXECD_ACCESS_TOKEN).toMatch(/^[\w-]{43}$/);
		expect(body.env.AGENTD_TOKEN).not.toBe(body.env.EXECD_ACCESS_TOKEN);
	});

	it("carries the allowlist in the sandbox's proxy credentials, signed so that it cannot be widened", async () => {
		const f = fake();
		await provider(f).create(spec("proxy-1", { egress: { allow: ["GitHub.com", "*.npmjs.org"] } }));
		const env = (f.requests.find((r) => r.method === "POST" && r.path === "/v1/sandboxes")!.body as { env: Record<string, string> }).env;
		const url = new URL(env.HTTPS_PROXY!);
		expect([url.protocol, url.host, url.username]).toEqual(["http:", "172.29.250.1:3128", "pim"]);
		expect(env.HTTP_PROXY).toBe(env.HTTPS_PROXY);
		expect(env.https_proxy).toBe(env.HTTPS_PROXY);
		// Hostnames are lowercased and listed once; the token is the proxy's own format, which it verifies (sandbox-manager/test/proxy.test.js).
		expect(url.password).toBe(signAllowlist(EGRESS_KEY, "proxy-1", ["github.com", "*.npmjs.org"]));
		expect(url.password).not.toBe(signAllowlist("another-key-another-key-another-key", "proxy-1", ["github.com", "*.npmjs.org"]));
	});

	it("signs allowlists the way sandbox-manager's proxy does: one fixed vector, computed independently with openssl", () => {
		expect(signAllowlist("0123456789abcdef0123456789abcdef", "sess-1", ["github.com", "*.npmjs.org"])).toBe("eyJzaWQiOiJzZXNzLTEiLCJob3N0cyI6WyJnaXRodWIuY29tIiwiKi5ucG1qcy5vcmciXX0.yLw7RaXtiDoqO7DxoFTRwbcK2c5FEFkbybKu72x-uBs");
	});

	it("derives the same tokens for a session from the key, so a restarted Pim reaches the sandboxes it made, and different ones for different sessions", async () => {
		const f = fake();
		await provider(f).create(spec("tokens-a"));
		await provider(f).create(spec("tokens-b"));
		const envs = f.requests.filter((r) => r.method === "POST" && r.path === "/v1/sandboxes").map((r) => (r.body as { env: Record<string, string> }).env);
		expect(new Set(envs.flatMap((e) => [e.AGENTD_TOKEN, e.EXECD_ACCESS_TOKEN])).size).toBe(4);
		// A second provider, as after a restart, opens the first's sandbox with no state of its own: the fake's agentd and execd check the tokens.
		const ref = (await provider(f).list({ sessionId: "tokens-a" }))[0]!.ref;
		expect(await run((await provider(f).get(ref))!, ["echo", "reopened"])).toMatchObject({ stdout: "reopened\n" });
		// Another key derives other tokens, which the sandbox refuses.
		const stranger = provider(f, { apiKey: "a-different-api-key-0123456789", fetch: ((u: string, i: RequestInit) => f.fetch(u, { ...i, headers: { ...(i.headers as object), "open-sandbox-api-key": API_KEY } })) as typeof fetch });
		await expect(run((await stranger.get(ref))!, ["echo", "no"])).rejects.toThrow(/invalid access token/);
	});

	it("uses the session's lifetime as the sandbox's timeout, and a day when it has none", async () => {
		const f = fake();
		await provider(f).create(spec("life-1", { limits: { cpu: 1, memMiB: 256, diskMiB: 64, pids: 1024, wallClockMin: null } }));
		await provider(f, { maxLifetimeMin: 90 }).create(spec("life-2", { limits: { cpu: 1, memMiB: 256, diskMiB: 64, pids: 1024, wallClockMin: null } }));
		await provider(f).create(spec("life-3", { limits: { cpu: 1, memMiB: 256, diskMiB: 64, pids: 1024, wallClockMin: 0.5 } }));
		const timeouts = f.requests.filter((r) => r.method === "POST").map((r) => (r.body as { timeout: number }).timeout);
		// The server's own minimum is 60 seconds.
		expect(timeouts).toEqual([86_400, 5_400, 60]);
		expect(provider(f).capabilities).toMatchObject({ sessionMaxMin: 1440, keepAlive: true, suspendResume: false, snapshot: false, environmentSnapshots: false, egressInjection: false, keepVolume: false });
	});

	it("states every limit it gives, and refuses, with the reason, one it cannot: fewer processes than the server gives all, and a disk limit the storage cannot hold", async () => {
		const f = fake();
		const p = provider(f);
		await expect(p.create(spec("limits-1", { limits: { cpu: 1, memMiB: 256, diskMiB: 64, pids: 64, wallClockMin: 5 } }))).rejects.toMatchObject({ name: "WorkspaceUnsupportedError", message: expect.stringMatching(/1024 processes.*64 asked for/) });
		expect(f.requests.filter((r) => r.method === "POST")).toEqual([]);
		await p.create(spec("limits-2", { limits: { cpu: 1, memMiB: 256, diskMiB: 2048, pids: 4096, wallClockMin: 5 } }));
		expect((f.requests.find((r) => r.method === "POST")!.body as { resourceLimits: object }).resourceLimits).toEqual({ cpu: "1", memory: "256Mi", disk: "2048Mi" });
		// Where the storage cannot bound a disk the create is refused and says what to do, not made without the limit.
		f.policy.diskQuota = false;
		await expect(p.create(spec("limits-3"))).rejects.toMatchObject({ name: "WorkspaceUnsupportedError", message: expect.stringMatching(/cannot enforce a workspace's disk limit.*XFS.*PIM_CODING_OPENSANDBOX_DISK=none/) });
		expect([...f.sandboxes.values()].map((s) => s.metadata.pimSession)).toEqual(["limits-2"]);
		// An operator who chose to run without one gets a sandbox with none, and the request says none.
		await provider(f, { disk: "none" }).create(spec("limits-4"));
		expect((f.requests.filter((r) => r.method === "POST").at(-1)!.body as { resourceLimits: object }).resourceLimits).toEqual({ cpu: "1", memory: "256Mi" });
		expect(provider(f, { pidsLimit: 256 }).capabilities.maxConcurrent).toBe(3);
	});

	it("is told by the gate that the host is full, and queues the thread rather than failing it", async () => {
		const f = fake();
		f.policy.limit = 1;
		const p = provider(f);
		await p.create(spec("full-1"));
		await expect(p.create(spec("full-2"))).rejects.toBeInstanceOf(WorkspaceCapacityError);
		expect(await p.create(spec("full-1"))).toMatchObject({ sessionId: "full-1" });
	});

	it("refuses what the deployment did not allow before asking the server", async () => {
		const f = fake();
		const p = provider(f);
		await expect(p.create(spec("image-1", { image: "evil:latest" }))).rejects.toThrow(/image is not allowed/);
		await expect(p.create(spec("Bad_Session"))).rejects.toThrow(/session id/);
		await expect(p.create(spec("hosts-1", { egress: { allow: ["not a host"] } }))).rejects.toThrow(/hostnames/);
		await expect(p.create(spec("hosts-2", { egress: { allow: ["127.0.0.1"] } }))).rejects.toThrow(/hostnames/);
		await expect(p.create(spec("hosts-3", { egress: { allow: Array.from({ length: 65 }, (_, i) => `h${i}.example.com`) } }))).rejects.toThrow(/64 hostnames/);
		expect(f.requests.filter((r) => r.method === "POST")).toEqual([]);
	});
});

describe("owner checks: a ref opens only the sandbox made for its own session", () => {
	it("returns nothing for a ref whose session is not the sandbox's, or another provider's, and never deletes through one", async () => {
		const f = fake();
		const p = provider(f);
		const a = await p.create(spec("owner-a"));
		const b = await p.create(spec("owner-b"));
		await (await p.get(a))!.writeFile("secret.txt", new TextEncoder().encode("a's"));
		// B's session with A's sandbox id: not found, though the sandbox exists.
		const forged = { ...a, sessionId: "owner-b" };
		expect(await p.get(forged)).toBeNull();
		expect(await p.get({ ...a, providerId: "compose" })).toBeNull();
		await p.destroy(forged);
		await expect(p.keepAlive(forged)).rejects.toBeInstanceOf(WorkspaceNotFoundError);
		expect(f.sandboxes.has(a.id)).toBe(true);
		expect(new TextDecoder().decode(await (await p.get(a))!.readFile("secret.txt"))).toBe("a's");
		expect(await p.get(b)).not.toBeNull();
	});

	it("never lists, opens or deletes a sandbox that Pim did not make", async () => {
		const f = fake();
		const p = provider(f);
		const res = await f.fetch(`${SERVER_URL}/v1/sandboxes`, { method: "POST", headers: { "open-sandbox-api-key": API_KEY, "content-type": "application/json" }, body: JSON.stringify({ metadata: { project: "other" }, env: { AGENTD_TOKEN: "x" } }) });
		const stranger = (await res.json()) as { id: string };
		// Even one labelled with a session of Pim's but not its marker.
		const labelled = (await (await f.fetch(`${SERVER_URL}/v1/sandboxes`, { method: "POST", headers: { "open-sandbox-api-key": API_KEY, "content-type": "application/json" }, body: JSON.stringify({ metadata: { pimSession: "owner-c" }, env: { AGENTD_TOKEN: "x" } }) })).json()) as { id: string };
		expect(await p.list()).toEqual([]);
		expect(await p.list({ sessionId: "owner-c" })).toEqual([]);
		for (const id of [stranger.id, labelled.id]) {
			expect(await p.get({ id, providerId: "opensandbox", sessionId: "owner-c" })).toBeNull();
			await p.destroy({ id, providerId: "opensandbox", sessionId: "owner-c" });
			expect(f.sandboxes.has(id)).toBe(true);
		}
	});

	it("does not take a workspace created for another session as its own on create", async () => {
		const f = fake();
		const p = provider(f);
		const a = await p.create(spec("same-a"));
		const b = await p.create(spec("same-b"));
		expect(a.id).not.toBe(b.id);
		expect((await p.list()).map((w) => w.ref.sessionId).sort()).toEqual(["same-a", "same-b"]);
	});
});

describe("auth", () => {
	it("says nothing of its key when the server refuses it", async () => {
		const f = fake();
		const p = provider(f, { apiKey: "wrong-api-key-0123456789-abcdef" });
		const error = await p.list().catch((e) => e);
		expect(error).toBeInstanceOf(OpenSandboxError);
		expect(error).toMatchObject({ status: 401, code: "INVALID_API_KEY" });
		expect(String(error.message)).not.toContain("wrong-api-key");
	});

	it("scrubs the keys from the text of a network error", async () => {
		const leaky = provider(fake(), { fetch: (async () => { throw new Error(`connect failed with ${API_KEY} and ${EGRESS_KEY}`); }) as unknown as typeof fetch });
		const error = await leaky.list().catch((e) => e);
		expect(error.message).toContain("Cannot reach the OpenSandbox server");
		expect(error.message).not.toContain(API_KEY);
		expect(error.message).not.toContain(EGRESS_KEY);
	});

	it("refuses a sandbox's agentd and execd tokens that are not its own", async () => {
		const f = fake();
		const p = provider(f);
		const a = await p.create(spec("auth-a"));
		const b = await p.create(spec("auth-b"));
		// The fake's execd checks the access token as the real one does: B's id with A's tokens is a 401 at the proxy.
		const view = await f.fetch(`${SERVER_URL}/v1/sandboxes/${b.id}/proxy/44772/proxy/8787/health`, { headers: { "open-sandbox-api-key": API_KEY, "x-execd-access-token": f.sandboxes.get(a.id)!.env.EXECD_ACCESS_TOKEN!, "x-agentd-token": f.sandboxes.get(a.id)!.env.AGENTD_TOKEN! } });
		expect(view.status).toBe(401);
		// With B's execd token but A's agentd token, execd lets it through and agentd refuses.
		const half = await f.fetch(`${SERVER_URL}/v1/sandboxes/${b.id}/proxy/44772/proxy/8787/health`, { headers: { "open-sandbox-api-key": API_KEY, "x-execd-access-token": f.sandboxes.get(b.id)!.env.EXECD_ACCESS_TOKEN!, "x-agentd-token": f.sandboxes.get(a.id)!.env.AGENTD_TOKEN! } });
		expect(half.status).toBe(401);
		// The server's proxy drops Authorization, so a bearer token alone does not get in either.
		const bearer = await f.fetch(`${SERVER_URL}/v1/sandboxes/${b.id}/proxy/44772/proxy/8787/health`, { headers: { "open-sandbox-api-key": API_KEY, "x-execd-access-token": f.sandboxes.get(b.id)!.env.EXECD_ACCESS_TOKEN!, authorization: `Bearer ${f.sandboxes.get(b.id)!.env.AGENTD_TOKEN}` } });
		expect(bearer.status).toBe(401);
	});
});

describe("failures", () => {
	it("tries a request again while the server restarts, and gives up with an error that names no key", async () => {
		const f = fake();
		const waits: number[] = [];
		let attempts = 0;
		const flaky = provider(f, {
			sleep: async (ms) => {
				// (The 500 ms polls while a new sandbox's agent starts are not backoffs.)
				if (ms < 1_000) return;
				waits.push(ms);
				if (++attempts === 2) f.outage.down = false;
			},
		});
		const ref = await flaky.create(spec("retry-1"));
		f.outage.down = true;
		expect(await flaky.get(ref)).not.toBeNull();
		expect(waits).toEqual([1_000, 2_000]);
		f.outage.down = true;
		attempts = -100;
		const error = await flaky.get(ref).catch((e) => e);
		expect(error).toBeInstanceOf(OpenSandboxError);
		expect(error.message).toMatch(/Cannot reach the OpenSandbox server/);
		expect(error.message).toMatch(/fetch failed/);
		f.outage.down = false;
	});

	it("answers a create the server cannot be asked as an unsettled one (Forge then looks the sandbox up by its tag), without making a second", async () => {
		const f = fake();
		f.outage.down = false;
		let calls = 0;
		const timedOut = provider(f, { fetch: (async (u: string, i: RequestInit) => (i.method === "POST" && ++calls ? Promise.reject(new TypeError("fetch failed")) : f.fetch(u, i))) as typeof fetch });
		await expect(timedOut.create(spec("ambiguous-1"))).rejects.toThrow(/fetch failed/);
		// A refused connection never reached the server, so it is tried again; any other failure may have made the sandbox, so it is not.
		expect(calls).toBe(1);
	});

	it("deletes a sandbox whose agent never answers, and leaves nothing behind", async () => {
		const f = fake();
		f.outage.agentd = 502;
		const p = provider(f, { readyMs: 1 });
		await expect(p.create(spec("never-ready"))).rejects.toThrow(/did not answer in time/);
		expect(f.sandboxes.size).toBe(0);
		f.outage.agentd = undefined;
		expect(await p.list()).toEqual([]);
	});

	it("maps the server's refusals: a missing sandbox, a full host, and the rest", async () => {
		const stub = (status: number, body: unknown) => provider(fake(), { fetch: (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch });
		await expect(stub(429, { message: "no capacity" }).list()).rejects.toBeInstanceOf(WorkspaceCapacityError);
		await expect(stub(500, { code: "DOCKER::BOOM", message: "docker said no" }).list()).rejects.toMatchObject({ name: "OpenSandboxError", status: 500, code: "DOCKER::BOOM" });
		await expect(stub(400, { code: "SANDBOX::INVALID_PARAMETER", message: "networkPolicy is not compatible with runtime 'gvisor'" }).create(spec("refused-1"))).rejects.toMatchObject({ status: 400 });
	});

	it("clears away a sandbox that died (OOM-killed, say) when its session makes another or destroys it, and is not fooled by a Docker that cannot kill it at first", async () => {
		const f = fake();
		const waits: number[] = [];
		const p = provider(f, { sleep: async (ms) => void (ms >= 1_000 && waits.push(ms)) });
		const first = await p.create(spec("dead-1"));
		f.die(first.id);
		// It is not a workspace any more, though the server lists it.
		expect(await p.get(first)).toBeNull();
		expect(await p.list({ sessionId: "dead-1" })).toEqual([]);
		expect(f.sandboxes.has(first.id)).toBe(true);
		// A new workspace for the session tries to remove it first, and comes even when Docker will not let it go.
		f.outage.deleteFails = 99;
		const second = await p.create(spec("dead-1"));
		expect(second.id).not.toBe(first.id);
		expect(f.sandboxes.has(first.id)).toBe(true);
		expect((await p.list({ sessionId: "dead-1" })).map((w) => w.ref.id)).toEqual([second.id]);
		// Destroying the dead workspace's ref deletes it, asking again while Docker answers that it cannot kill it.
		f.outage.deleteFails = 2;
		waits.length = 0;
		await p.destroy(first);
		expect(f.sandboxes.has(first.id)).toBe(false);
		expect(waits).toEqual([1_000, 2_000]);
		// And one that stays undeletable is an error, not a silent leak.
		f.outage.deleteFails = 99;
		await expect(p.destroy(second)).rejects.toMatchObject({ name: "OpenSandboxError", status: 500 });
		f.outage.deleteFails = 0;
	});

	it("gives up at once on a command whose sandbox died, instead of waiting out the window for reading on", async () => {
		const f = fake();
		const p = provider(f);
		const ref = await p.create(spec("died-mid-command"));
		const ws = (await p.get(ref))!;
		const events: ExecEvent[] = [];
		const started = Date.now();
		const result = (async () => {
			for await (const e of ws.exec(["sh", "-c", "echo before; sleep 30"], { timeoutMs: 120_000 })) events.push(e);
		})();
		await new Promise((r) => setTimeout(r, 700));
		f.die(ref.id);
		await expect(result).rejects.toThrow();
		expect(events.map((e) => e.type)).toEqual(["stdout"]);
		expect(Date.now() - started).toBeLessThan(10_000);
	});

	it("cuts the stream of a command whose sandbox stopped answering without dying, as an out-of-memory kill leaves Docker, instead of waiting out the command's timeout", async () => {
		const f = fake();
		const p = provider(f, { timing: { heartbeatMs: 100, beatTimeoutMs: 150, beatMisses: 2, resumeMs: 300, fileMs: 3_000 } });
		const ref = await p.create(spec("frozen-1"));
		const ws = (await p.get(ref))!;
		const events: ExecEvent[] = [];
		const started = Date.now();
		const result = (async () => {
			for await (const e of ws.exec(["sh", "-c", "echo before; sleep 60"], { timeoutMs: 120_000 })) events.push(e);
		})();
		await new Promise((r) => setTimeout(r, 600));
		// The server still lists it as running, its agent is there and answers nothing: what a container Docker has not noticed the death of looks like.
		const pid = f.sandboxes.get(ref.id)!.process.pid!;
		process.kill(pid, "SIGSTOP");
		try {
			await expect(result).rejects.toThrow();
			expect(events.map((e) => e.type)).toEqual(["stdout"]);
			expect(Date.now() - started).toBeLessThan(20_000);
		} finally {
			process.kill(pid, "SIGCONT");
		}
		// While the sandbox is only paused, the same silence is not a death: its commands are waited for.
		const p2 = provider(f, { timing: { heartbeatMs: 100, beatTimeoutMs: 150, beatMisses: 2 } });
		const ws2 = (await p2.get(ref))!;
		const out: string[] = [];
		const waiting = (async () => {
			for await (const e of ws2.exec(["sh", "-c", "sleep 1; echo after-pause"], { timeoutMs: 60_000 })) if (e.type === "stdout") out.push(e.data);
		})();
		await new Promise((r) => setTimeout(r, 200));
		f.sandboxes.get(ref.id)!.state = "Paused";
		await new Promise((r) => setTimeout(r, 800));
		f.sandboxes.get(ref.id)!.state = "Running";
		await waiting;
		expect(out.join("")).toBe("after-pause\n");
	});

	it("reports a sandbox whose agentd died as lost, not as running", async () => {
		const f = fake();
		const p = provider(f);
		const ref = await p.create(spec("died-1"));
		const ws = (await p.get(ref))!;
		f.kill(ref.id);
		await new Promise((r) => setTimeout(r, 100));
		await expect(run(ws, ["echo", "x"])).rejects.toThrow();
	});
});

describe("lifecycle", () => {
	it("creates once per session, also when two processes ask at the same time", async () => {
		const f = fake();
		const [x, y, z] = await Promise.all([provider(f).create(spec("race-1")), provider(f).create(spec("race-1")), provider(f).create(spec("race-1"))]);
		expect(x).toEqual(y);
		expect(y).toEqual(z);
		expect([...f.sandboxes.values()].filter((s) => s.metadata.pimSession === "race-1")).toHaveLength(1);
		// One provider asked twice at once makes one request.
		const p = provider(f);
		const [m, n] = await Promise.all([p.create(spec("race-2")), p.create(spec("race-2"))]);
		expect(m).toEqual(n);
		expect(f.requests.filter((r) => r.method === "POST" && (r.body as { metadata?: { pimSession: string } }).metadata?.pimSession === "race-2")).toHaveLength(1);
	});

	it("finds its workspace again from nothing but the session, and reads the files an earlier process wrote", async () => {
		const f = fake();
		const ref = await provider(f).create(spec("reconnect-1"));
		await (await provider(f).get(ref))!.writeFile("work/notes.txt", new TextEncoder().encode("before the restart"));
		// A new provider has no memory of the first: Forge asks by the thread's tag.
		const after = provider(f);
		const [found] = await after.list({ sessionId: "reconnect-1" });
		expect(found).toMatchObject({ ref, state: "running" });
		expect(new TextDecoder().decode(await (await after.get(found!.ref))!.readFile("work/notes.txt"))).toBe("before the restart");
		expect(await after.create(spec("reconnect-1"))).toEqual(ref);
	});

	it("stops a workspace by pausing it and starts it by resuming, which keeps its files and its processes", async () => {
		const f = fake();
		const p = provider(f);
		const ref = await p.create(spec("pause-1"));
		const ws = (await p.get(ref))!;
		await ws.writeFile("kept.txt", new TextEncoder().encode("kept"));
		await ws.stop();
		// The server answers 409 to pausing a sandbox that is not running, so stopping a stopped workspace must not ask it.
		await ws.stop();
		expect(f.sandboxes.get(ref.id)!.state).toBe("Paused");
		expect(await p.list({ sessionId: "pause-1" })).toMatchObject([{ state: "stopped" }]);
		expect(await p.list({ state: "running" })).toEqual([]);
		// A paused sandbox does not answer, so commands and files are refused at once, not waited on.
		await expect(run(ws, ["echo", "paused"])).rejects.toThrow(/stopped/);
		await expect(ws.readFile("kept.txt")).rejects.toThrow(/stopped/);
		await expect(ws.writeFile("x", new Uint8Array())).rejects.toThrow(/stopped/);
		// create and resumeOrCreate on a paused workspace bring it back rather than make another.
		expect(await p.resumeOrCreate(ref, spec("pause-1"))).toEqual({ ref, resumed: true });
		expect(f.sandboxes.get(ref.id)!.state).toBe("Running");
		await ws.start();
		expect(new TextDecoder().decode(await ws.readFile("kept.txt"))).toBe("kept");
		await ws.stop();
		expect(await p.create(spec("pause-1"))).toEqual(ref);
		expect(f.sandboxes.get(ref.id)!.state).toBe("Running");
		expect([...f.sandboxes.values()]).toHaveLength(1);
	});

	it("says what it cannot do: no volume, no suspend, no snapshot, no egress change", async () => {
		const f = fake();
		const p = provider(f);
		const ref = await p.create(spec("unsupported-1"));
		const ws = (await p.get(ref))!;
		await expect(p.destroy(ref, { keepVolume: true })).rejects.toBeInstanceOf(WorkspaceUnsupportedError);
		// The refusal destroys nothing.
		expect(f.sandboxes.has(ref.id)).toBe(true);
		for (const attempt of [() => p.suspend(), () => p.setEgress(), () => p.snapshotEnvironment(ref, { userId: "u", repo: "r", key: "k" }), () => p.listEnvironments(), () => p.deleteEnvironment(), () => ws.snapshot(), () => ws.restore({ id: "x", providerId: "opensandbox" })]) {
			await expect(attempt()).rejects.toBeInstanceOf(WorkspaceUnsupportedError);
		}
	});

	it("renews a sandbox's expiry on a keepalive, to a full lifetime from now", async () => {
		const f = fake();
		const p = provider(f, { maxLifetimeMin: 30 });
		const ref = await p.create(spec("alive-1", { limits: { cpu: 1, memMiB: 256, diskMiB: 64, pids: 1024, wallClockMin: 1 } }));
		const before = Date.parse(f.sandboxes.get(ref.id)!.expiresAt);
		await p.keepAlive(ref);
		const renewed = Date.parse(f.sandboxes.get(ref.id)!.expiresAt);
		expect(renewed - before).toBeGreaterThan(28 * 60_000);
		expect(renewed - Date.now()).toBeLessThanOrEqual(30 * 60_000);
	});

	it("takes a sandbox away with its agent and its files, and answers a second destroy quietly", async () => {
		const f = fake();
		const p = provider(f);
		const ref = await p.create(spec("destroy-1"));
		const { process: child, root } = f.sandboxes.get(ref.id)!;
		await p.destroy(ref);
		await p.destroy(ref);
		expect(f.sandboxes.size).toBe(0);
		await new Promise((r) => setTimeout(r, 100));
		expect(child.killed || child.exitCode !== null || child.signalCode !== null).toBe(true);
		expect(() => readFileSync(join(root, "x"))).toThrow();
		expect(await p.get(ref)).toBeNull();
		// A new workspace for the session starts empty: nothing outlives its sandbox.
		const again = await p.create(spec("destroy-1"));
		expect(again.id).not.toBe(ref.id);
		expect((await (await p.get(again))!.list("."))).toEqual([]);
	});
});

describe("a command's process", () => {
	const alive = (pid: number) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};
	const pidOf = async (ws: NonNullable<Awaited<ReturnType<OpenSandboxWorkspaceProvider["get"]>>>) => {
		for (let i = 0; i < 50; i++) {
			try {
				return Number(new TextDecoder().decode(await ws.readFile("pid")));
			} catch {
				await new Promise((r) => setTimeout(r, 50));
			}
		}
		throw new Error("the command never wrote its pid");
	};
	const gone = async (pid: number) => {
		for (let i = 0; i < 60 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
		return !alive(pid);
	};

	it("is killed, not left running, when its caller aborts, when it times out, and when its caller stops reading", async () => {
		const f = fake();
		const p = provider(f);
		const ws = (await p.get(await p.create(spec("kill-1"))))!;
		const script = "echo $$ > pid; exec sleep 60";

		const controller = new AbortController();
		const aborted = (async () => {
			for await (const _ of ws.exec(["sh", "-c", script], { timeoutMs: 120_000, signal: controller.signal }));
		})();
		const first = await pidOf(ws);
		controller.abort();
		await aborted;
		expect(await gone(first)).toBe(true);

		await ws.remove("pid");
		const timed: ExecEvent[] = [];
		const started = Date.now();
		for await (const e of ws.exec(["sh", "-c", script], { timeoutMs: 600 })) timed.push(e);
		expect(timed.at(-1)).toMatchObject({ type: "exit", timedOut: true });
		expect(Date.now() - started).toBeLessThan(8_000);
		expect(await gone(await pidOf(ws))).toBe(true);

		await ws.remove("pid");
		const early = ws.exec(["sh", "-c", `${script} & echo started; wait`], { timeoutMs: 120_000 })[Symbol.asyncIterator]();
		expect((await early.next()).value).toMatchObject({ type: "stdout", data: "started\n" });
		const third = await pidOf(ws);
		await early.return?.();
		expect(await gone(third)).toBe(true);
	});

	it("streams output as it is printed, not when the command ends", async () => {
		const f = fake();
		const p = provider(f);
		const ws = (await p.get(await p.create(spec("stream-1"))))!;
		const seen: { at: number; data: string }[] = [];
		const started = Date.now();
		for await (const e of ws.exec(["sh", "-c", "echo first; sleep 1; echo second"], { timeoutMs: 20_000 })) if (e.type === "stdout") seen.push({ at: Date.now() - started, data: e.data });
		expect(seen.map((s) => s.data).join("")).toBe("first\nsecond\n");
		expect(seen[0]!.at).toBeLessThan(800);
		expect(seen.at(-1)!.at).toBeGreaterThanOrEqual(900);
	});

	it("takes stdin, an environment and a directory, which execd alone would not", async () => {
		const f = fake();
		const p = provider(f);
		const ws = (await p.get(await p.create(spec("exec-1"))))!;
		await ws.writeFile("sub/x.txt", new TextEncoder().encode("x"));
		const out: string[] = [];
		for await (const e of ws.exec(["sh", "-c", "cat; pwd; echo $GREETING"], { timeoutMs: 10_000, stdin: "from stdin\n", cwd: "/workspace/sub", env: { GREETING: "hello" } })) if (e.type === "stdout") out.push(e.data);
		expect(out.join("")).toMatch(/^from stdin\n.*\/sub\nhello\n$/);
	});
});

describe("configuration", () => {
	it("refuses what would leave the key or the proxy unsafe or unreachable", () => {
		const o = { serverUrl: SERVER_URL, apiKey: API_KEY, proxy: { url: PROXY_URL, signingKey: EGRESS_KEY }, images: [IMAGE] };
		expect(() => new OpenSandboxWorkspaceProvider(o)).not.toThrow();
		expect(() => new OpenSandboxWorkspaceProvider({ ...o, serverUrl: "http://opensandbox.example.com:8090" })).toThrow(/https, or http only to a loopback or private/);
		expect(() => new OpenSandboxWorkspaceProvider({ ...o, serverUrl: "http://user:pw@10.0.0.2:8090" })).toThrow(/username or password/);
		expect(() => new OpenSandboxWorkspaceProvider({ ...o, serverUrl: "nonsense" })).toThrow(/not a valid URL/);
		expect(() => new OpenSandboxWorkspaceProvider({ ...o, apiKey: "short" })).toThrow(/at least 16/);
		expect(() => new OpenSandboxWorkspaceProvider({ ...o, proxy: { url: PROXY_URL, signingKey: "" } })).toThrow(/signing key/);
		expect(() => new OpenSandboxWorkspaceProvider({ ...o, proxy: { url: "http://egress-proxy:3128", signingKey: EGRESS_KEY } })).toThrow(/IP address/);
		expect(() => new OpenSandboxWorkspaceProvider({ ...o, proxy: { url: "http://pim:token@172.29.250.1:3128", signingKey: EGRESS_KEY } })).toThrow(/username or password/);
		expect(() => new OpenSandboxWorkspaceProvider({ ...o, images: [] })).toThrow(/image/);
	});
});
