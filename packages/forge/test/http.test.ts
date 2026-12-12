import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { museAuth } from "@pim/coding/support/muse";
import type { HarnessQuotaSnapshot } from "@pim/shared/quota";
import { FakeWorkspaceProvider } from "@pim/coding/workspace/fake";
import { GiteaConnection } from "../src/gitea";
import { HarnessQuotaRefresh } from "../src/quota-refresh";
import { clearHarnessQuota, loadHarnessQuota, loadHarnessQuotas, upsertHarnessQuota } from "../src/quotas";
import { type Authenticate, codingGitea, codingRest, codingVault, compose } from "../src/http";
import { ForgeVault, LocalEnvelopeCrypto } from "../src/vault";
import { ScriptedPort, ada, startReq, stack } from "./stack";

const people: Record<string, any> = {
	ada: { actor: { ownerId: "ada", role: "member" }, via: "session" },
	adaToken: { actor: { ownerId: "ada", role: "member" }, via: "token" },
	eve: { actor: { ownerId: "eve", role: "member" }, via: "session" },
	bob: { actor: { ownerId: "bob", role: "member" }, via: "session" },
	zed: { actor: { ownerId: "zed", role: "member" }, via: "session" },
	guest: { actor: { ownerId: "gus", role: "guest" }, via: "session" },
	root: { actor: { ownerId: "root", role: "admin" }, via: "session" },
	rootToken: { actor: { ownerId: "root", role: "admin" }, via: "token" },
};
/** The model every start names; a CLI harness's is its own. */
const cli = { providerId: "claude-code", model: "default" };
const authenticate: Authenticate = async (req) => people[req.headers.get("x-user") ?? ""] ?? null;

describe("coding REST routes", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let api: ReturnType<typeof codingRest>;
	const call = async (who: string | null, method: string, path: string, body?: object) => {
		const res = await api(new Request(`https://pim.example.test${path}`, { method, headers: { ...(who ? { "x-user": who } : {}), "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }));
		return { status: res!.status, body: (await res!.json()) as any };
	};
	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		api = codingRest({ forge: s.forge, scheduler: s.scheduler, store: s.store, db: s.db, authenticate });
	});
	afterAll(async () => s.close());

	it("answers 403 to no sign-in, a guest and a person with no coding grant, and falls through for other paths", async () => {
		expect((await call(null, "GET", "/api/coding/threads")).status).toBe(403);
		expect((await call("guest", "GET", "/api/coding/threads")).status).toBe(403);
		const denied = await call("eve", "POST", "/api/coding/threads", { repo: "https://github.com/acme/app", task: "x" });
		expect(denied).toMatchObject({ status: 403, body: { code: "forbidden" } });
		expect(await api(new Request("https://pim.example.test/api/chats"))).toBeNull();
	});

	it("serves a mirrored Amp attachment to its owner only, refuses a start v1 would have refused, and never sends what signs a thread's grants", async () => {
		const first = await call("ada", "POST", "/api/coding/threads", { repo: "https://github.com/acme/app", task: "Look at this", harness: "claude-code", profile: cli, operationId: "rest-att" });
		const id = first.body.threadId as string;
		const hash = "a".repeat(32);
		await s.objects.put(`forge/${id}/attachments/${hash}`, new TextEncoder().encode("png-bytes"), { contentType: "image/png" });
		await s.objects.put(`forge/${id}/attachments/${"b".repeat(32)}`, new TextEncoder().encode("<svg onload=alert(1)>"), { contentType: "image/svg+xml" });
		const fetchAs = async (who: string, path: string) => (await api(new Request(`https://pim.example.test${path}`, { headers: { "x-user": who } })))!;
		const shown = await fetchAs("ada", `/api/coding/${id}/attachments/${hash}`);
		expect(shown.status).toBe(200);
		expect(shown.headers.get("content-type")).toBe("image/png");
		expect(shown.headers.get("x-content-type-options")).toBe("nosniff");
		expect(await shown.text()).toBe("png-bytes");
		// Anything that isn't an image or a video is a download, not a page.
		const svg = await fetchAs("ada", `/api/coding/${id}/attachments/${"b".repeat(32)}`);
		expect(svg.headers.get("content-type")).toBe("application/octet-stream");
		expect(svg.headers.get("content-disposition")).toBe("attachment");
		expect((await fetchAs("eve", `/api/coding/${id}/attachments/${hash}`)).status).toBe(404);
		expect((await fetchAs("ada", `/api/coding/${id}/attachments/${"c".repeat(32)}`)).status).toBe(404);
		expect((await fetchAs("ada", `/api/coding/${id}/attachments/..%2F..%2Fsecret`)).status).toBe(404);

		const refused = (body: object) => call("ada", "POST", "/api/coding/threads", { repo: "https://github.com/acme/app", task: "x", harness: "claude-code", profile: cli, ...body });
		for (const bad of [{ budgetUsd: 0 }, { budgetUsd: -1 }, { ref: "r".repeat(201) }, { pool: "p".repeat(101) }, { provider: "p".repeat(101) }]) expect(await refused({ operationId: `bad-${JSON.stringify(bad).length}`, ...bad }), JSON.stringify(bad)).toMatchObject({ status: 400, body: { code: "invalid" } });
		expect((await call("ada", "POST", `/api/coding/threads/${id}/steer`, { text: "x", interrupt: "yes" })).status).toBe(400);
		const read = (await call("ada", "GET", `/api/coding/threads/${id}`)).body;
		expect(read).not.toHaveProperty("gatewayNonce");
		expect(read).not.toHaveProperty("leaseHolder");
	});

	it("preserves an Amp model profile and its effort through REST and Forge, as a provider and a model", async () => {
		const profile = { provider: "openai", model: "gpt-6.1-sol", effort: "high" };
		const started = await call("ada", "POST", "/api/coding/threads", { repo: "https://github.com/acme/app", task: "Use this Amp model", harness: "amp", operationId: "rest-amp-model", profile });
		expect(started.status).toBe(201);
		const saved = { providerId: "openai", model: "gpt-6.1-sol", effort: "high" };
		expect((await s.store.get(started.body.threadId))!.profile).toEqual(saved);
		expect((await call("ada", "GET", `/api/coding/threads/${started.body.threadId}`)).body.profile).toEqual(saved);
	});

	it("never starts a thread without the model it runs on: 400 for a missing or half-named profile, for every harness, and nothing is made", async () => {
		const before = (await call("ada", "GET", "/api/coding/threads")).body.threads.length;
		const bare = (harness: string | undefined, over: object = {}) => call("ada", "POST", "/api/coding/threads", { repo: "https://github.com/acme/app", task: "Fix it", ...(harness ? { harness } : {}), operationId: `bare-${Math.random()}`, ...over });
		for (const harness of [undefined, "pi", "claude-code", "codex", "antigravity", "muse", "mistral-vibe", "amp"]) {
			const missing = await bare(harness);
			expect(missing, String(harness)).toMatchObject({ status: 400, body: { code: "invalid" } });
			expect(missing.body.error).toMatch(/needs a model: profile is required/);
		}
		for (const [profile, said] of [
			[null, /profile is required/],
			["gpt-5", /must be an object/],
			[{}, /providerId is required/],
			[{ model: "gpt-5" }, /providerId is required/],
			[{ providerId: "openai" }, /model is required/],
			[{ providerId: "openai", model: "  " }, /model is required/],
			[{ providerId: 4, model: "gpt-5" }, /providerId is required/],
			[{ providerId: "openai", model: "gpt-5", effort: 3 }, /effort must be a short word/],
			[{ providerId: "x".repeat(201), model: "gpt-5" }, /at most 200/],
		] as const) {
			expect(await bare("pi", { profile }), JSON.stringify(profile)).toMatchObject({ status: 400, body: { code: "invalid", error: expect.stringMatching(said) } });
		}
		expect((await call("ada", "GET", "/api/coding/threads")).body.threads).toHaveLength(before);
		// Someone with no grant is told that first, not what their request lacks.
		expect(await call("eve", "POST", "/api/coding/threads", { repo: "https://github.com/acme/app", task: "x" })).toMatchObject({ status: 403 });
		// A complete one is accepted, with the thinking it asks for kept.
		const ok = await bare("pi", { profile: { providerId: "own:pv_1", model: "local", thinking: "high" } });
		expect(ok.status).toBe(201);
		expect((await s.store.get(ok.body.threadId))!.profile).toEqual({ providerId: "own:pv_1", model: "local", thinking: "high" });
	});

	it("starts a Muse Code thread only on a Muse model of Standard mode: a Contributor model, another maker's and one shaped like a flag are refused, and nothing is made", async () => {
		const before = (await call("ada", "GET", "/api/coding/threads")).body.threads.length;
		const start = (model: string, id: string | number = Math.random()) => call("ada", "POST", "/api/coding/threads", { repo: "https://github.com/acme/app", task: "Fix it", harness: "muse", profile: { providerId: "meta", model }, operationId: `muse-model-${id}` });
		for (const [model, said] of [
			["muse-spark-1.2Contributor", /Contributor model/],
			["muse-ember-1.1-contributor", /Contributor model/],
			["MUSE-SPARK-1.2-CONTRIBUTOR", /Contributor model/],
			["llama-4-maverick", /Muse models/],
			["--yolo", /Muse models/],
			["muse-spark-1.2 --yolo", /Muse models/],
		] as const) {
			expect(await start(model), model).toMatchObject({ status: 400, body: { code: "invalid", error: expect.stringMatching(said) } });
		}
		expect((await call("ada", "GET", "/api/coding/threads")).body.threads).toHaveLength(before);
		// The CLI's own default is `default`, and a Muse model Meta released after the list is taken too.
		for (const model of ["muse-ember-1.1", "muse-spark-1.2", "default", "muse-spark-2.0"]) expect((await start(model)).status, model).toBe(201);
		expect((await start("muse-ember-1.1", "again")).body.harness).toBe("muse");
		// Another harness's model is its own business: the check is Muse Code's.
		expect((await call("ada", "POST", "/api/coding/threads", { repo: "https://github.com/acme/app", task: "Fix it", harness: "codex", profile: { providerId: "openai", model: "llama-4-maverick" }, operationId: "not-muse" })).status).toBe(201);
	});

	it("starts a thread (201), the same operation again is the same thread (200), and lists, reads, steers and archives it", async () => {
		const first = await call("ada", "POST", "/api/coding/threads", { repo: "https://github.com/acme/app", task: "Fix it", harness: "claude-code", profile: cli, operationId: "rest-1" });
		expect(first.status).toBe(201);
		const again = await call("ada", "POST", "/api/coding/threads", { repo: "https://github.com/acme/app", task: "Fix it", harness: "claude-code", profile: cli, operationId: "rest-1" });
		expect(again).toMatchObject({ status: 200, body: { threadId: first.body.threadId, created: false } });
		const id = first.body.threadId;
		await s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed", text: "Done. Branch ready." }, { outcome: "completed", text: "More." }]) } }).step(id);
		expect((await call("ada", "GET", "/api/coding/threads")).body.threads.map((t: any) => t.threadId)).toContain(id);
		expect((await call("ada", "GET", `/api/coding/threads/${id}`)).body).toMatchObject({ threadId: id, state: "idle", capabilities: { family: "sandbox-cli" } });
		expect((await call("eve", "GET", `/api/coding/threads/${id}`)).status).toBe(404);
		const t = await call("ada", "GET", `/api/coding/threads/${id}/transcript?tail=1&limit=1&role=assistant`);
		expect(t.body).toMatchObject({ total: 1, messages: [{ role: "assistant", text: "Done. Branch ready." }] });
		const out = await call("ada", "GET", `/api/coding/threads/${id}/output?id=${t.body.messages[0].id}`);
		expect(out.body.text).toBe("Done. Branch ready.");
		expect((await call("ada", "POST", `/api/coding/threads/${id}/steer`, { text: "more", operationId: "s1" })).status).toBe(202);
		expect((await call("ada", "GET", `/api/coding/threads/${id}/tests`)).body).toEqual({ runs: [] });
		expect((await call("ada", "GET", `/api/coding/threads/${id}/events?after=0`)).body.events.length).toBeGreaterThan(0);
		expect((await call("ada", "POST", `/api/coding/threads/${id}/seen`)).status).toBe(200);
		expect((await call("ada", "POST", `/api/coding/threads/${id}/cancel`)).body).toMatchObject({ code: "not_cancellable" });
		expect((await call("ada", "POST", `/api/coding/threads/${id}/pull-request`, {})).body).toMatchObject({ code: "not_pushed" });
		expect((await call("ada", "POST", `/api/coding/threads/${id}/archive`)).status).toBe(200);
		expect((await call("ada", "GET", "/api/coding/threads")).body.threads.map((t: any) => t.threadId)).not.toContain(id);
		expect((await call("ada", "GET", "/api/coding/threads?archived=1")).body.threads.map((t: any) => t.threadId)).toContain(id);
		expect((await call("ada", "POST", `/api/coding/threads/${id}/steer`, { text: "again" })).body.code).toBe("archived");
		expect((await call("ada", "GET", "/api/coding/threads/nope")).status).toBe(404);
	});

	it("files an approval for a push that needs one (202), and a deployment with no pool answers 503 while reads still work", async () => {
		await s.grantAll("bo", { requiresApproval: true });
		const bo = { actor: { ownerId: "bo", role: "member" }, via: "session" };
		people.bo = bo;
		const start = await call("bo", "POST", "/api/coding/threads", { repo: "https://github.com/acme/app", task: "t", harness: "claude-code", profile: cli, operationId: "bo-1" });
		await s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) } }).step(start.body.threadId);
		await s.commit(start.body.threadId, "x.txt", "x");
		const push = await call("bo", "POST", `/api/coding/threads/${start.body.threadId}/push`);
		expect(push).toMatchObject({ status: 202, body: { status: "approval_required" } });
		await s.pool.query("update pim_forge.forge_pools set enabled = false");
		const none = await call("ada", "POST", "/api/coding/threads", { repo: "https://github.com/acme/app", task: "t", profile: { providerId: "faux", model: "faux-model" }, operationId: "nopool-1" });
		expect(none).toMatchObject({ status: 503, body: { code: "unavailable" } });
		expect((await call("ada", "GET", "/api/coding/threads")).status).toBe(200);
		await s.pool.query("update pim_forge.forge_pools set enabled = true");
	});

	it("keeps a person's setup script per repository and refuses an oversized one", async () => {
		expect((await call("ada", "GET", "/api/coding/repos/acme/app/settings")).body).toMatchObject({ repo: "acme/app", setupScript: "" });
		expect((await call("ada", "PUT", "/api/coding/repos/acme/app/settings", { setupScript: "pnpm i" })).body.setupScript).toBe("pnpm i");
		expect((await call("ada", "GET", "/api/coding/repos/acme/app/settings")).body.setupScript).toBe("pnpm i");
		expect((await call("eve", "GET", "/api/coding/repos/acme/app/settings")).status).toBe(403);
		expect((await call("ada", "PUT", "/api/coding/repos/acme/app/settings", { setupScript: "x".repeat(70_000) })).status).toBe(400);
	});

	it("manages pools for an admin's browser session only, and records who changed them", async () => {
		expect((await call("ada", "GET", "/api/admin/coding/pools")).status).toBe(403);
		expect((await call("rootToken", "GET", "/api/admin/coding/pools")).status).toBe(403);
		expect((await call("root", "PUT", "/api/admin/coding/pools/gpu", { provider: "compose", size: 2, priority: 5 })).status).toBe(200);
		expect((await call("root", "PUT", "/api/admin/coding/pools/Bad_Id", { provider: "compose", size: 2 })).status).toBe(400);
		expect((await call("root", "PUT", "/api/admin/coding/pools/gpu", { provider: "compose", size: 5000 })).status).toBe(400);
		const list = (await call("root", "GET", "/api/admin/coding/pools")).body.pools;
		expect(list.find((p: any) => p.id === "gpu")).toMatchObject({ size: 2, priority: 5, enabled: true, held: 0 });
		await call("root", "PUT", "/api/admin/coding/pools/gpu", { provider: "compose", size: 3 });
		expect((await call("root", "DELETE", "/api/admin/coding/pools/gpu")).status).toBe(200);
		const audit = await s.pool.query("select payload ->> 'type' t from pim_forge.forge_outbox where payload ->> 'poolId' = 'gpu' order by id");
		expect(audit.rows.map((r) => r.t)).toEqual(["pim.sandbox_pool_added", "pim.sandbox_pool_changed", "pim.sandbox_pool_removed"]);
		expect((await call("root", "DELETE", "/api/admin/coding/pools/gpu")).status).toBe(404);
	});
});

describe("coding vault and Gitea routes", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let vault: ForgeVault;
	let handler: ReturnType<typeof compose>;
	let giteaServer: ReturnType<typeof createServer>;
	let gitea: GiteaConnection;
	let now = Date.now();
	const grants = { refresh: 0, failRefresh: false };
	const connected: string[] = [];
	let quotaRefresh: { calls: string[]; refresh(o: string, h: string): Promise<{ harness: string; quota: HarnessQuotaSnapshot }> };
	const call = async (who: string | null, method: string, path: string, body?: object) => {
		const res = await handler(new Request(`https://pim.example.test${path}`, { method, headers: { ...(who ? { "x-user": who } : {}), "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }));
		return { status: res!.status, text: await res!.text() };
	};
	const jsonOf = (r: { text: string }) => JSON.parse(r.text);

	beforeAll(async () => {
		s = await stack();
		const crypto = new LocalEnvelopeCrypto({ keyId: "k", key: randomBytes(32) });
		vault = new ForgeVault(s.db, crypto);
		giteaServer = createServer(async (req, res) => {
			let body = "";
			for await (const c of req) body += c;
			if (req.url === "/login/oauth/access_token") {
				const b = JSON.parse(body);
				if (b.grant_type === "refresh_token") {
					grants.refresh++;
					if (grants.failRefresh) return void res.writeHead(400, { "content-type": "application/json" }).end("{}");
					return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: "at-2", refresh_token: "rt-2", expires_in: 3600 }));
				}
				if (!b.code_verifier || b.code !== "good-code") return void res.writeHead(400, { "content-type": "application/json" }).end("{}");
				return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 }));
			}
			if (req.url === "/api/v1/user") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ login: "pim-bot" }));
			res.writeHead(404).end();
		});
		await new Promise<void>((r) => giteaServer.listen(0, "127.0.0.1", r));
		gitea = new GiteaConnection(s.db, crypto, { baseUrl: `http://127.0.0.1:${(giteaServer.address() as AddressInfo).port}`, clientId: "cid", clientSecret: "csecret", redirectUri: "https://pim.example.test/api/coding/gitea/callback" }, fetch, () => now);
		const login = { start: async (o: string, h: string) => ({ started: h, o }), status: async () => ({ state: "waiting" }), cancel: async () => ({}), submitCode: async (_o: string, _h: string, c: string) => ({ got: c }) };
		quotaRefresh = {
			calls: [] as string[],
			async refresh(o: string, h: string) {
				this.calls.push(`${o}:${h}`);
				const quota = { harness: h, plan: "pro", capturedAt: new Date().toISOString(), buckets: [{ id: "5h", label: "5h", window: "5h", usedPercent: 33, remainingPercent: 67 }] };
				await upsertHarnessQuota(s.db, o, quota);
				return { harness: h, quota };
			},
		};
		handler = compose(
			codingVault({
				vault,
				authenticate,
				login,
				quotaRefresh,
				quotas: (o) => loadHarnessQuotas(s.db, o),
				clearQuota: (o, h) => clearHarnessQuota(s.db, o, h),
				connected: async (o, h) => void connected.push(`${o}:${h}`),
			}),
			codingGitea({ gitea, authenticate }),
		);
	});
	afterAll(async () => {
		giteaServer.closeAllConnections();
		giteaServer.close();
		await s.close();
	});

	it("keeps an API key write-only: status says connected, never the key, and a bad key is refused without being quoted", async () => {
		const key = "sgamp_abcdefghijklmnop1234567890";
		const put = await call("ada", "PUT", "/api/coding/vault/amp/api-key", { apiKey: key });
		expect(put.status).toBe(200);
		const status = await call("ada", "GET", "/api/coding/vault");
		expect(jsonOf(status).harnesses.find((h: any) => h.harness === "amp")).toMatchObject({ connected: true });
		expect(status.text + put.text).not.toContain("abcdefghijklmnop");
		expect(await vault.loadApiKey("ada", "amp")).toBe(key);
		// Sealed at rest, bound to the person: not readable as another person's or in the clear.
		const raw = (await s.pool.query("select sealed from pim_forge.forge_vault where owner_id = 'ada' and harness = 'amp'")).rows[0].sealed as Buffer;
		expect(raw.toString()).not.toContain("abcdefghijklmnop");
		await s.pool.query("insert into pim_forge.forge_vault (owner_id, harness, version, sealed, byte_length) values ('eve', 'amp', 1, $1, 1)", [raw]);
		expect(await vault.loadApiKey("eve", "amp")).toBeNull();
		const bad = await call("ada", "PUT", "/api/coding/vault/amp/api-key", { apiKey: "short" });
		expect(bad.status).toBe(400);
		expect(bad.text).not.toContain("short\"");
		expect((await call("ada", "PUT", "/api/coding/vault/claude-code/api-key", { apiKey: key })).status).toBe(404);
		expect((await call("ada", "PUT", "/api/coding/vault/nonsense/api-key", { apiKey: key })).status).toBe(404);
		expect((await call("guest", "GET", "/api/coding/vault")).status).toBe(403);
	});

	it("keeps Muse Code's login and key as two entries of one connection: connected with either, the login first, and disconnecting takes both", async () => {
		const key = "LLM_1607358788850350_abcdefghijklmnop12345";
		const login = [{ path: "muse/auth.json", mode: 0o600, data: new TextEncoder().encode('{"providers":{"meta":{"mechanism":"oauth"}}}') }];
		const statusOf = async () => jsonOf(await call("ada", "GET", "/api/coding/vault/muse"));
		expect(await statusOf()).toMatchObject({ harness: "muse", connected: false });
		// A key: sealed under its own entry, never said back, and Meta's prefix is required.
		const bad = await call("ada", "PUT", "/api/coding/vault/muse/api-key", { apiKey: "sgamp_abcdefghijklmnop1234567890" });
		expect(bad.status).toBe(400);
		expect(bad.text).toContain("LLM_");
		const put = await call("ada", "PUT", "/api/coding/vault/muse/api-key", { apiKey: key });
		expect(put.status).toBe(200);
		expect(put.text).not.toContain("abcdefghij");
		expect(await statusOf()).toMatchObject({ connected: true, method: "api_key", byteLength: null });
		expect(connected).toContain("ada:muse");
		expect(await vault.loadApiKey("ada", "muse")).toBe(key);
		expect((await s.pool.query("select harness from pim_forge.forge_vault where owner_id = 'ada' and harness like 'muse%' order by harness")).rows.map((r) => r.harness)).toEqual(["muse-api-key"]);
		// Neither entry opens as the other, though both are the person's.
		await s.pool.query("insert into pim_forge.forge_vault (owner_id, harness, version, sealed, byte_length) select owner_id, 'muse', 1, sealed, byte_length from pim_forge.forge_vault where harness = 'muse-api-key'");
		vault.cache.clear();
		expect((await vault.load("ada", "muse")).files).toBeNull();
		await s.pool.query("delete from pim_forge.forge_vault where harness = 'muse'");
		vault.cache.clear();
		// A login beside it wins, and the key is still there.
		expect((await vault.save("ada", "muse", login, 0)).ok).toBe(true);
		expect(await statusOf()).toMatchObject({ connected: true, method: "subscription", byteLength: null });
		expect(jsonOf(await call("ada", "GET", "/api/coding/vault")).harnesses.find((h: any) => h.harness === "muse")).toMatchObject({ method: "subscription" });
		expect(await vault.loadApiKey("ada", "muse")).toBe(key);
		expect((await vault.load("ada", "muse")).files!.map((f) => f.path)).toEqual(["muse/auth.json"]);
		// Its sign-in is the CLI's, like the other logins'.
		expect(jsonOf(await call("ada", "POST", "/api/coding/vault/muse/login"))).toMatchObject({ started: "muse" });
		// Disconnecting is for both; the other harnesses' entries stay.
		expect(jsonOf(await call("ada", "DELETE", "/api/coding/vault/muse"))).toMatchObject({ connected: false });
		expect(await vault.loadApiKey("ada", "muse")).toBeNull();
		expect((await vault.load("ada", "muse")).files).toBeNull();
		expect(await statusOf()).toMatchObject({ connected: false });
		expect(await vault.loadApiKey("ada", "amp")).toBeTruthy();
		// Another person's Muse Code is theirs.
		expect(jsonOf(await call("eve", "GET", "/api/coding/vault/muse"))).toMatchObject({ connected: false });
		await s.pool.query("delete from pim_forge.forge_vault where owner_id = 'ada' and harness like 'muse%'");
		vault.cache.clear();
	});

	it("a tampered entry reads as none, and disconnecting takes effect at once despite the read cache", async () => {
		expect(await vault.loadApiKey("ada", "amp")).toBeTruthy();
		await s.pool.query("update pim_forge.forge_vault set sealed = set_byte(sealed, 40, get_byte(sealed, 40) # 1) where owner_id = 'ada' and harness = 'amp'");
		vault.cache.clear();
		expect(await vault.loadApiKey("ada", "amp")).toBeNull();
		await s.pool.query("delete from pim_forge.forge_vault where owner_id = 'ada'");
		await call("ada", "PUT", "/api/coding/vault/amp/api-key", { apiKey: "sgamp_abcdefghijklmnop1234567890" });
		expect(await vault.loadApiKey("ada", "amp")).toBeTruthy();
		expect(jsonOf(await call("ada", "DELETE", "/api/coding/vault/amp")).connected).toBe(false);
		expect(await vault.loadApiKey("ada", "amp")).toBeNull();
	});

	it("keeps a stale login write from overwriting a newer one", async () => {
		const file = (text: string) => [{ path: "auth.json", mode: 0o600, data: new TextEncoder().encode(text) }];
		expect((await vault.save("ada", "codex", file("v1"), 0)).ok).toBe(true);
		expect((await vault.save("ada", "codex", file("v2"), 1)).ok).toBe(true);
		const stale = await vault.save("ada", "codex", file("stale"), 1);
		expect(stale).toMatchObject({ ok: false, version: 2 });
		expect(new TextDecoder().decode((await vault.load("ada", "codex")).files![0]!.data)).toBe("v2");
	});

	it("passes the CLI sign-in routes to the deployment's login workspace, and says 503 when there is none", async () => {
		expect(jsonOf(await call("ada", "POST", "/api/coding/vault/codex/login"))).toMatchObject({ started: "codex" });
		expect(jsonOf(await call("ada", "POST", "/api/coding/vault/claude-code/login/code", { code: "abc" }))).toEqual({ got: "abc" });
		const bare = compose(codingVault({ vault, authenticate }));
		const res = await bare(new Request("https://pim.example.test/api/coding/vault/codex/login", { method: "POST", headers: { "x-user": "ada" } }));
		expect(res!.status).toBe(503);
	});

	it("connects Gitea for the admin only: PKCE state is single-use and the admin's own, tokens are sealed, refresh works and a refused refresh asks for a reconnect", async () => {
		expect(jsonOf(await call("ada", "GET", "/api/coding/gitea/status"))).toMatchObject({ connected: false });
		expect((await call("ada", "POST", "/api/coding/gitea/connect")).status).toBe(403);
		expect((await call("rootToken", "POST", "/api/coding/gitea/connect")).status).toBe(403);
		const url = new URL(jsonOf(await call("root", "POST", "/api/coding/gitea/connect")).url);
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("client_id")).toBe("cid");
		const state = url.searchParams.get("state")!;
		// The browser is sent back to the settings, which say how it went.
		const back = async (q: string) => (await handler(new Request(`https://pim.example.test/api/coding/gitea/callback?${q}`, { headers: { "x-user": "root" }, redirect: "manual" })))!.headers.get("location");
		expect(await back("code=good-code&state=bogus")).toContain("gitea=failed");
		expect(await back(`code=bad-code&state=${state}`)).toContain("gitea=failed");
		// A failed exchange used the state up.
		expect(await back(`code=good-code&state=${state}`)).toContain("gitea=failed");
		expect(await back("error=access_denied")).toContain("gitea=denied");
		expect((await call("ada", "GET", "/api/coding/gitea/authorize")).status).toBe(403);
		const state2 = new URL(jsonOf(await call("root", "POST", "/api/coding/gitea/connect")).url).searchParams.get("state")!;
		expect(await back(`code=good-code&state=${state2}`)).toContain("gitea=connected");
		expect(jsonOf(await call("ada", "GET", "/api/coding/gitea/status"))).toEqual({ configured: true, connected: true, login: "pim-bot", needsReconnect: false });
		const sealed = (await s.pool.query("select sealed from pim_forge.forge_gitea_connection")).rows[0].sealed as Buffer;
		expect(sealed.toString()).not.toContain("at-1");
		expect(await gitea.accessToken()).toBe("at-1");
		now += 3_599_000;
		expect(await gitea.accessToken()).toBe("at-2");
		expect(grants.refresh).toBe(1);
		now += 3_599_000;
		grants.failRefresh = true;
		expect(await gitea.accessToken()).toBeNull();
		expect(jsonOf(await call("ada", "GET", "/api/coding/gitea/status"))).toMatchObject({ connected: false, needsReconnect: true });
		expect((await call("ada", "POST", "/api/coding/gitea/disconnect")).status).toBe(403);
		expect(jsonOf(await call("root", "DELETE", "/api/coding/gitea/connection")).login).toBeNull();
	});

	it("answers the status of a Gitea that isn't configured as off, and refuses the rest", async () => {
		const bare = compose(codingGitea({ gitea: null, authenticate }));
		const ask = async (method: string, path: string) => (await bare(new Request(`https://pim.example.test${path}`, { method, headers: { "x-user": "root" } })))!;
		expect(await (await ask("GET", "/api/coding/gitea/status")).json()).toEqual({ configured: false, connected: false, login: null, needsReconnect: false });
		expect((await ask("GET", "/api/coding/gitea/authorize")).status).toBe(404);
	});

	it("says one harness's status the way the web app reads it, cancels a sign-in without disconnecting, and tells the threads that waited", async () => {
		const key = "sgamp_abcdefghijklmnop1234567890";
		await call("bob", "PUT", "/api/coding/vault/amp/api-key", { apiKey: key });
		expect(connected).toContain("bob:amp");
		const one = jsonOf(await call("bob", "GET", "/api/coding/vault/amp"));
		expect(one).toEqual({ harness: "amp", connected: true, updatedAt: expect.any(Number), byteLength: null });
		// Cancelling a sign-in is not disconnecting.
		await call("bob", "DELETE", "/api/coding/vault/codex/login");
		expect(jsonOf(await call("bob", "GET", "/api/coding/vault/amp")).connected).toBe(true);
		expect((await call("bob", "POST", "/api/coding/vault/codex/login/code", { code: "bad\ncode" })).status).toBe(400);
		expect((await call("bob", "POST", "/api/coding/vault/amp/login")).status).toBe(404);
		expect(jsonOf(await call("bob", "DELETE", "/api/coding/vault/amp")).connected).toBe(false);
		// Another person's own status is their own.
		expect(jsonOf(await call("zed", "GET", "/api/coding/vault/amp")).connected).toBe(false);
	});

	it("reports the cached quota beside the harness, refreshes it on demand, and forgets it on disconnect", async () => {
		const snapshot = { harness: "muse", plan: "pro", capturedAt: "2026-12-12T10:00:00.000Z", buckets: [{ id: "5h", label: "5h", window: "5h", usedPercent: 21, remainingPercent: 79, resetsAt: "2026-12-12T15:00:00.000Z" }] };
		await upsertHarnessQuota(s.db, "bob", snapshot);
		// The list and the single status carry it; another person's does not.
		expect(jsonOf(await call("bob", "GET", "/api/coding/vault")).harnesses.find((h: any) => h.harness === "muse").quota).toEqual(snapshot);
		expect(jsonOf(await call("bob", "GET", "/api/coding/vault/muse")).quota).toEqual(snapshot);
		expect(jsonOf(await call("zed", "GET", "/api/coding/vault/muse")).quota).toBeUndefined();
		// The refresh reads it now, caches the answer, and the vault reports the fresh one.
		const refreshed = await call("bob", "POST", "/api/coding/vault/muse/quota/refresh", {});
		expect(refreshed.status).toBe(200);
		expect(jsonOf(refreshed)).toMatchObject({ harness: "muse", quota: { plan: "pro", buckets: [{ id: "5h", usedPercent: 33 }] } });
		expect(quotaRefresh.calls).toContain("bob:muse");
		expect((await loadHarnessQuota(s.db, "bob", "muse"))?.buckets[0]).toMatchObject({ usedPercent: 33 });
		// Disconnecting forgets both the sign-in and the reading that described it.
		await call("bob", "DELETE", "/api/coding/vault/muse");
		expect(jsonOf(await call("bob", "GET", "/api/coding/vault/muse")).quota).toBeUndefined();
		expect(await loadHarnessQuota(s.db, "bob", "muse")).toBeNull();
	});

	it("reads a harness's quota in a short-lived workspace for that person alone, and refuses a harness with none", async () => {
		const provider = new FakeWorkspaceProvider();
		provider.register("muse", async () => ({ stdout: `${JSON.stringify({ allowance: { tier: "pro", window: { usedPercent: 44, resetsAtMs: Date.parse("2026-12-12T15:00:00.000Z") } } })}\n`, code: 0 }));
		const refresh = new HarnessQuotaRefresh({ provider, image: "pim-workspace:local", vault: () => vault, db: s.db });
		await vault.save("zed", "muse", [{ path: "muse/auth.json", mode: 0o600, data: new TextEncoder().encode(museAuth()) }], 0);
		const read = await refresh.refresh("zed", "muse");
		expect(read.quota?.buckets[0]).toMatchObject({ id: "5h", usedPercent: 44, remainingPercent: 56 });
		expect((await loadHarnessQuota(s.db, "zed", "muse"))?.buckets[0]).toMatchObject({ usedPercent: 44 });
		// The reading's workspace is gone, and a harness with no quota to ask about is refused in the open.
		expect(await provider.list({})).toEqual([]);
		await expect(refresh.refresh("zed", "claude-code")).rejects.toThrow(/no subscription quota/);
		await expect(refresh.refresh("zed", "nonsense")).rejects.toThrow(/No coding harness/);
	});
});
