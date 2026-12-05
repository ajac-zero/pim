// MCP connectors for coding threads: the grants a start records, the broker that reaches the connectors for a thread with a `pimmcp_` token and lets through only what the thread's agent has On,
// and the two ways a harness reaches it (Pi's tools in Forge, a vendor CLI's own MCP client in the sandbox).
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { codex } from "@pim/coding/harness/codex";
import { codexFixture } from "@pim/coding/support/codex";
import { FakeWorkspaceProvider } from "@pim/coding/workspace/fake";
import { CliTurnPort } from "../src/cli-port";
import { type McpCallResult, type McpConnectors, mcpBroker, McpUnavailable, type McpLiveTool, type McpPermission } from "../src/http/mcp-broker";
import { codingRest } from "../src/http/rest";
import { type McpGrants, mcpBrief, mcpEndpoint, mcpServers, mcpSlug, parseMcpGrants } from "../src/mcp";
import { PiTurnPort } from "../src/pi-port";
import { ForgeVault, LocalEnvelopeCrypto } from "../src/vault";
import { Seeded } from "./seeded";
import { ada, startReq, stack } from "./stack";

const GRANTS: McpGrants = {
	agentId: "agent_1",
	connectors: [
		{ connectorId: "c_gh", slug: "github", name: "GitHub" },
		{ connectorId: "c_jira", slug: "jira", name: "Jira", tools: ["get_issue", "delete_issue"] },
	],
};

/** The person's connectors as the Gate would see them, for the broker: each connector's tools with the permission of each agent, and a record of what was called. */
function fakeConnectors() {
	const tools: Record<string, { name: string; description?: string }[]> = {
		c_gh: [{ name: "list_issues", description: "List issues" }, { name: "create_issue" }, { name: "delete_repo" }],
		c_jira: [{ name: "get_issue", description: "Read one issue" }, { name: "delete_issue" }, { name: "search" }],
		c_other: [{ name: "peek" }],
	};
	const permissions: Record<string, Record<string, McpPermission>> = {
		agent_1: { "c_gh/list_issues": "on", "c_gh/create_issue": "ask", "c_gh/delete_repo": "off", "c_jira/get_issue": "on", "c_jira/delete_issue": "ask", "c_jira/search": "on", "c_other/peek": "on" },
		agent_2: { "c_gh/delete_repo": "on" },
	};
	const asked: { agent: string; connector: string }[] = [];
	const calls: { owner: string; connector: string; tool: string; args: unknown }[] = [];
	const gone = new Set<string>();
	const connectors: McpConnectors = {
		async tools(owner, agent, connector): Promise<McpLiveTool[]> {
			asked.push({ agent, connector });
			if (gone.has(connector) || !tools[connector]) throw new McpUnavailable("That connector is gone.");
			return tools[connector]!.map((t) => ({ ...t, inputSchema: { type: "object", properties: { q: { type: "string" } } }, permission: permissions[agent]?.[`${connector}/${t.name}`] ?? "off" }));
		},
		async call(owner, connector, tool, args): Promise<McpCallResult> {
			calls.push({ owner, connector, tool, args });
			return { content: [{ type: "text", text: `${connector}.${tool} ran` }] };
		},
	};
	return { connectors, permissions, calls, asked, gone };
}

describe("MCP grants on a coding thread", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
	});
	afterAll(async () => s.close());

	it("keeps the grants on the thread, and none on a thread started without", async () => {
		const withGrants = await s.forge.start(ada, startReq("mcp-grants-1", { harness: "pi", mcpGrants: GRANTS }));
		expect((await s.store.get(withGrants.threadId))!.mcpGrants).toEqual(GRANTS);
		const plain = await s.forge.start(ada, startReq("mcp-grants-2", { harness: "pi" }));
		expect((await s.store.get(plain.threadId))!.mcpGrants).toBeNull();
		// An older row, from before the column, reads as none; an empty list is none.
		await s.pool.query("update pim_forge.forge_threads set mcp_grants = null where thread_id = $1", [withGrants.threadId]);
		expect((await s.store.get(withGrants.threadId))!.mcpGrants).toBeNull();
		const empty = await s.forge.start(ada, startReq("mcp-grants-3", { harness: "codex", mcpGrants: { agentId: "agent_1", connectors: [] } }));
		expect((await s.store.get(empty.threadId))!.mcpGrants).toBeNull();
	});

	it("says no to connectors on Amp instead of starting without them, and records nothing", async () => {
		await expect(s.forge.start(ada, startReq("mcp-amp", { harness: "amp", mcpGrants: GRANTS }))).rejects.toMatchObject({ code: "unsupported", message: expect.stringMatching(/sandboxed harnesses \(pi, claude-code, codex, mistral-vibe\).*not yet on Amp orbs/) });
		expect((await s.pool.query("select 1 from pim_forge.forge_threads where start_operation = 'mcp-amp'")).rowCount).toBe(0);
		// Amp without connectors is as it was.
		await expect(s.forge.start(ada, startReq("mcp-amp-plain", { harness: "amp" }))).resolves.toMatchObject({ harness: "amp" });
	});

	it("refuses grants that are not well made, and takes none from the coding API's request", async () => {
		const bad = (over: object) => parseMcpGrants({ agentId: "a", connectors: [{ connectorId: "c", slug: "x", name: "X", ...over }] }, "pi");
		expect(() => bad({ slug: "Not Ok" })).toThrow(/not a name/);
		expect(() => bad({ tools: "all" })).toThrow(/list of at most 500/);
		expect(() => bad({ name: "" })).toThrow(/name must be/);
		expect(() => parseMcpGrants({ agentId: "a", connectors: [{ connectorId: "c", slug: "x", name: "X" }, { connectorId: "d", slug: "x", name: "Y" }] }, "pi")).toThrow(/once/);
		expect(() => parseMcpGrants({ agentId: "a", connectors: Array.from({ length: 11 }, (_, i) => ({ connectorId: `c${i}`, slug: `s${i}`, name: "N" })) }, "pi")).toThrow(/at most 10/);
		expect(() => parseMcpGrants({ agentId: "", connectors: [{ connectorId: "c", slug: "x", name: "X" }] }, "pi")).toThrow(/agent/);
		expect(parseMcpGrants({ agentId: "a", connectors: [{ connectorId: "c", slug: "x", name: "X", tools: ["t", "t"], extra: "dropped" }] } as never, "codex")).toEqual({ agentId: "a", connectors: [{ connectorId: "c", slug: "x", name: "X", tools: ["t"] }] });
		// A person's request to the coding API can't attach connectors: only an agent's tool does, after checking them against its own.
		const rest = codingRest({ forge: s.forge, scheduler: s.scheduler, store: s.store, db: s.db, authenticate: async () => ({ actor: ada, via: "session" }) });
		const made = await rest(new Request("http://x/api/coding/threads", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task: "t", repo: "https://github.com/acme/app", harness: "pi", profile: { providerId: "faux", model: "m" }, mcpGrants: GRANTS }) }));
		expect(made!.status).toBeLessThan(300);
		expect((await s.store.get(((await made!.json()) as { threadId: string }).threadId))!.mcpGrants).toBeNull();
	});

	it("names connectors for a CLI, one slug each, and tells the coding agent which are attached and how", () => {
		expect(mcpSlug("GitHub Enterprise (EU)!", new Set())).toBe("github-enterprise-eu");
		expect(mcpSlug("GitHub", new Set(["github"]))).toBe("github-2");
		expect(mcpSlug("日本語", new Set())).toBe("connector");
		expect(mcpEndpoint("https://pim.example/", "c/1")).toBe("https://pim.example/api/coding/mcp/c%2F1");
		expect(mcpServers(GRANTS, "tok", "https://pim.example")).toEqual([
			{ name: "github", url: "https://pim.example/api/coding/mcp/c_gh", bearerToken: "tok" },
			{ name: "jira", url: "https://pim.example/api/coding/mcp/c_jira", bearerToken: "tok" },
		]);
		expect(mcpServers(null, "tok", "https://pim.example")).toEqual([]);
		expect(mcpBrief(null, "mcp-servers")).toBeNull();
		expect(mcpBrief(GRANTS, "mcp-servers")).toMatch(/github \(GitHub\); jira \(Jira, only get_issue, delete_issue\).*MCP servers of your own.*you have none/s);
		expect(mcpBrief(GRANTS, "pi-tools")).toContain("mcp_tools");
	});
});

describe("the MCP broker", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let threadId: string;
	let token: string;
	const fake = fakeConnectors();
	let broker: (req: Request) => Promise<Response | null>;
	const url = (connector: string) => `http://pim.test/api/coding/mcp/${connector}`;

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		threadId = (await s.forge.start(ada, startReq("mcp-broker-1", { harness: "claude-code", mcpGrants: GRANTS }))).threadId;
		token = s.credentials.mcpToken((await s.store.get(threadId))!);
		broker = mcpBroker({ credentials: s.credentials, connectors: fake.connectors });
	});
	afterAll(async () => s.close());

	const rpc = async (connector: string, message: unknown, bearer: string | null = token, method = "POST") => {
		const res = (await broker(new Request(url(connector), { method, headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: method === "POST" ? JSON.stringify(message) : undefined })))!;
		const text = await res.text();
		return { status: res.status, body: text ? JSON.parse(text) : null };
	};
	const call = (connector: string, name: string, args: unknown = {}, bearer: string | null = token) => rpc(connector, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }, bearer);
	const list = (connector: string, bearer: string | null = token) => rpc(connector, { jsonrpc: "2.0", id: 1, method: "tools/list" }, bearer);
	const names = (r: { body: any }) => (r.body.result.tools as { name: string }[]).map((t) => t.name);

	it("is not its own route's business for other paths", async () => {
		expect(await broker(new Request("http://pim.test/api/coding/git/acme/app.git/info/refs"))).toBeNull();
		expect(await broker(new Request("http://pim.test/api/coding/mcp"))).toBeNull();
	});

	it("speaks MCP's streamable HTTP: initialize, the initialized notification, ping, and what it doesn't have", async () => {
		const init = await rpc("c_gh", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "claude", version: "1" } } });
		expect(init.status).toBe(200);
		expect(init.body).toMatchObject({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "pim-github" } } });
		expect((await rpc("c_gh", { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } })).body.result.protocolVersion).toBe("2025-06-18");
		const notified = await rpc("c_gh", { jsonrpc: "2.0", method: "notifications/initialized" });
		expect(notified).toEqual({ status: 202, body: null });
		expect((await rpc("c_gh", { jsonrpc: "2.0", id: 3, method: "ping" })).body).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
		expect((await rpc("c_gh", { jsonrpc: "2.0", id: 4, method: "resources/list" })).body.error).toMatchObject({ code: -32601 });
		expect((await rpc("c_gh", [{ jsonrpc: "2.0", id: 5, method: "ping" }])).body.error).toMatchObject({ code: -32600 });
		expect((await rpc("c_gh", { id: 6, method: "ping" })).body.error).toMatchObject({ code: -32600 });
		const garbage = (await broker(new Request(url("c_gh"), { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{nope" })))!;
		expect(((await garbage.json()) as { error: { code: number } }).error.code).toBe(-32700);
		// A stream or a session is not offered: POST only.
		const get = await rpc("c_gh", null, token, "GET");
		expect(get.status).toBe(405);
	});

	it("lists only the tools that are On for the thread's agent, and in the grant's own list when it has one", async () => {
		// GitHub: list_issues is On; create_issue asks first and delete_repo is Off, so neither is offered.
		expect(names(await list("c_gh"))).toEqual(["list_issues"]);
		const listed = (await list("c_gh")).body.result.tools[0];
		expect(listed).toEqual({ name: "list_issues", description: "List issues", inputSchema: { type: "object", properties: { q: { type: "string" } } } });
		expect(listed).not.toHaveProperty("permission");
		// Jira: `search` is On but the agent narrowed the thread to get_issue and delete_issue, and delete_issue asks first.
		expect(names(await list("c_jira"))).toEqual(["get_issue"]);
		// It is the agent that started the thread whose permissions count, whoever asks.
		expect(new Set(fake.asked.map((a) => a.agent))).toEqual(new Set(["agent_1"]));
	});

	it("calls an On tool through the connector and passes its answer on", async () => {
		const done = await call("c_gh", "list_issues", { q: "bug" });
		expect(done.body).toEqual({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "c_gh.list_issues ran" }] } });
		expect(fake.calls.at(-1)).toEqual({ owner: "ada", connector: "c_gh", tool: "list_issues", args: { q: "bug" } });
		expect((await call("c_jira", "get_issue", {})).body.result.content[0].text).toBe("c_jira.get_issue ran");
	});

	it("refuses a tool that asks first or is Off, one outside the grant's list, and one the connector doesn't have, and calls nothing", async () => {
		const before = fake.calls.length;
		for (const [connector, tool] of [["c_gh", "create_issue"], ["c_gh", "delete_repo"], ["c_jira", "delete_issue"], ["c_jira", "search"], ["c_gh", "no_such_tool"], ["c_jira", "list_issues"]] as const) {
			const r = await call(connector, tool);
			expect(r.status, `${connector}/${tool}`).toBe(200);
			expect(r.body.error, `${connector}/${tool}`).toMatchObject({ code: -32602, message: expect.stringContaining(`The tool ${tool} is not available to this thread`) });
			expect(r.body).not.toHaveProperty("result");
		}
		expect(fake.calls.length).toBe(before);
		// A call that is not well formed is refused before it reaches the connector.
		expect((await rpc("c_gh", { jsonrpc: "2.0", id: 1, method: "tools/call", params: {} })).body.error.code).toBe(-32602);
		expect((await call("c_gh", "list_issues", ["not", "an", "object"])).body.error.code).toBe(-32602);
		expect(fake.calls.length).toBe(before);
	});

	it("looks at the connector and its permissions again on every call: a tool turned Off stops at once, and a connector that went says so", async () => {
		expect((await call("c_gh", "list_issues")).body.result).toBeDefined();
		fake.permissions.agent_1!["c_gh/list_issues"] = "off";
		expect(names(await list("c_gh"))).toEqual([]);
		expect((await call("c_gh", "list_issues")).body.error.code).toBe(-32602);
		// Switched On, it is there again with the same token; Ask is no better than Off.
		fake.permissions.agent_1!["c_gh/list_issues"] = "ask";
		expect((await call("c_gh", "list_issues")).body.error.code).toBe(-32602);
		fake.permissions.agent_1!["c_gh/list_issues"] = "on";
		expect((await call("c_gh", "list_issues")).body.result).toBeDefined();
		// A tool of another agent's choosing is no use: it is the thread's agent's.
		expect((await call("c_gh", "delete_repo")).body.error.code).toBe(-32602);
		fake.gone.add("c_gh");
		const away = await list("c_gh");
		expect(away.body.error).toMatchObject({ code: -32002, message: "That connector is gone." });
		expect((await call("c_gh", "list_issues")).body.error.code).toBe(-32002);
		fake.gone.delete("c_gh");
	});

	it("answers 401 with no token, and 403 alike for a bad token, another credential's, another thread's, and a connector the thread has no grant for", async () => {
		expect((await call("c_gh", "list_issues", {}, null)).status).toBe(401);
		const forged = `${token.slice(0, -4)}AAAA`;
		const git = s.credentials.gitToken((await s.store.get(threadId))!, { repo: "acme/app", scope: "read" });
		const gateway = s.credentials.gatewayToken((await s.store.get(threadId))!, { families: ["openai"] });
		for (const bad of ["pimmcp_nope", forged, git, gateway, "Bearer x"]) {
			const r = await list("c_gh", bad);
			expect(r.status, bad.slice(0, 12)).toBe(403);
			expect(r.body.error).toMatchObject({ code: -32001 });
		}
		// A connector this thread was not granted reads like one that is not there.
		const asked = fake.asked.length;
		for (const connector of ["c_other", "c_nothing", "c_GH"]) {
			expect((await list(connector)).status, connector).toBe(403);
			expect((await call(connector, "peek")).status, connector).toBe(403);
		}
		expect(fake.asked.length).toBe(asked);
		// Another thread's token has that thread's grants, not this one's.
		const other = (await s.forge.start(ada, startReq("mcp-broker-2", { harness: "codex", mcpGrants: { agentId: "agent_2", connectors: [{ connectorId: "c_other", slug: "other", name: "Other" }] } }))).threadId;
		const otherToken = s.credentials.mcpToken((await s.store.get(other))!);
		expect((await list("c_gh", otherToken)).status).toBe(403);
		expect((await call("c_other", "peek", {}, token)).status).toBe(403);
		expect(names(await list("c_other", otherToken))).toEqual([]);
		// A thread with no connectors has none to reach, token or not.
		const plain = (await s.forge.start(ada, startReq("mcp-broker-3", { harness: "pi" }))).threadId;
		expect((await list("c_gh", s.credentials.mcpToken((await s.store.get(plain))!))).status).toBe(403);
	});

	it("stops at once when the thread is aborted or archived, its credentials rotated, or the token has run out", async () => {
		const fresh = async (op: string) => {
			const id = (await s.forge.start(ada, startReq(op, { harness: "pi", mcpGrants: GRANTS }))).threadId;
			return { id, token: s.credentials.mcpToken((await s.store.get(id))!) };
		};
		const a = await fresh("mcp-revoke-1");
		expect((await list("c_gh", a.token)).status).toBe(200);
		await s.forge.archive(ada, a.id);
		expect((await list("c_gh", a.token)).status).toBe(403);
		const b = await fresh("mcp-revoke-2");
		await s.store.locked(b.id, (q) => s.store.revokeCredentials(q, b.id));
		expect((await call("c_gh", "list_issues", {}, b.token)).status).toBe(403);
		const c = await fresh("mcp-revoke-3");
		const short = s.credentials.mcpToken((await s.store.get(c.id))!, { ttlMs: 1000 });
		expect((await list("c_gh", short)).status).toBe(200);
		s.advance(2000);
		expect((await list("c_gh", short)).status).toBe(403);
	});
});

/** What the faux model was shown: the names of the tools it was offered, and the coding agent's prompt. */
const offered = (context: any): string[] => context.messages.flatMap((m: any) => (m.toolsAdded ?? []).map((t: { name: string }) => t.name));
const promptOf = (context: any): string => String(context.messages.find((m: any) => m.role === "system")?.sections?.coding_agent ?? "");

describe("a Pi thread's connectors", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	const fake = fakeConnectors();
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-model", contextWindow: 200_000 }] });

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
	});
	afterAll(async () => s.close());

	const port = (agent: Seeded) => {
		const models = createModels();
		models.setProvider(faux.provider);
		const broker = mcpBroker({ credentials: s.credentials, connectors: fake.connectors });
		// Forge calls the broker as any client would, with the thread's token, here without a network.
		const dispatch = async (connectorId: string, tok: string, method: string, params?: unknown) => {
			const res = (await broker(new Request(`http://pim.test/api/coding/mcp/${connectorId}`, { method: "POST", headers: { authorization: `Bearer ${tok}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }) })))!;
			const body = (await res.json()) as { result?: unknown; error?: { message: string } };
			if (body.error) throw new Error(body.error.message);
			return body.result;
		};
		return new PiTurnPort({ store: s.store, compute: agent, models: async () => models, defaultModel: { provider: "faux", modelId: "faux-model" }, lookMs: 50, mcp: { credentials: s.credentials, dispatch } });
	};

	it("discovers and calls the granted tools through the same broker, the tools that are On and no others, and journals each call", async () => {
		const agent = new Seeded(new FakeWorkspaceProvider({ maxConcurrent: 5 }));
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("mcp_tools", {}), fauxToolCall("mcp_call", { connector: "github", tool: "list_issues", arguments: { q: "x" } }), fauxToolCall("mcp_call", { connector: "github", tool: "create_issue" }), fauxToolCall("mcp_call", { connector: "jira", tool: "search" }), fauxToolCall("mcp_call", { connector: "nope", tool: "t" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done."),
		]);
		const { threadId } = await s.forge.start(ada, startReq("pi-mcp-1", { harness: "pi", mcpGrants: GRANTS }));
		const w = s.worker({ compute: agent, turns: { pi: port(agent) } });
		expect(await w.step(threadId)).toBe("done");
		const results = (await s.forge.transcript(ada, threadId)).events.filter((e) => e.role === "tool").map((e) => ({ name: e.data.name, text: e.data.text as string, isError: e.data.isError as boolean }));
		const tools = JSON.parse(results.find((r) => r.name === "mcp_tools")!.text) as { connector: string; tool: string }[];
		expect(tools.map((t) => `${t.connector}/${t.tool}`)).toEqual(["github/list_issues", "jira/get_issue"]);
		const calls = results.filter((r) => r.name === "mcp_call");
		expect(calls.find((r) => r.text === "c_gh.list_issues ran")).toMatchObject({ isError: false });
		expect(fake.calls.map((c) => `${c.connector}/${c.tool}`)).toEqual(["c_gh/list_issues"]);
		// Ask-first and outside-the-list tools are refused, with the broker's words; an unknown connector is refused here.
		expect(calls.filter((r) => r.isError && r.text.includes("not available to this thread"))).toHaveLength(2);
		expect(calls.find((r) => r.text.includes("no connector nope"))).toMatchObject({ isError: true, text: "This thread has no connector nope; it has github, jira." });
		const journal = (await s.pool.query("select tool from pim_forge.forge_tool_journal where thread_id = $1 order by tool", [threadId])).rows.map((r) => r.tool);
		expect(journal.filter((t) => t === "mcp_call")).toHaveLength(4);
	});

	it("has no connector tools for a thread without connectors, and says when the deployment can't reach the broker", async () => {
		const agent = new Seeded(new FakeWorkspaceProvider({ maxConcurrent: 5 }));
		let seen: string[] = [];
		faux.setResponses([(context: any) => ((seen = offered(context)), fauxAssistantMessage("ok"))]);
		const { threadId } = await s.forge.start(ada, startReq("pi-mcp-2", { harness: "pi" }));
		await s.worker({ compute: agent, turns: { pi: port(agent) } }).step(threadId);
		expect(seen).toContain("bash");
		expect(seen).not.toContain("mcp_call");
		// With grants but nothing to reach the broker with, the tools are not offered and the prompt says why.
		let system = "";
		faux.setResponses([(context: any) => ((seen = offered(context)), (system = promptOf(context)), fauxAssistantMessage("ok"))]);
		const other = (await s.forge.start(ada, startReq("pi-mcp-3", { harness: "pi", mcpGrants: GRANTS }))).threadId;
		const models = createModels();
		models.setProvider(faux.provider);
		const bare = new PiTurnPort({ store: s.store, compute: agent, models: async () => models, defaultModel: { provider: "faux", modelId: "faux-model" }, lookMs: 50 });
		await s.worker({ compute: agent, turns: { pi: bare } }).step(other);
		expect(seen).not.toContain("mcp_call");
		expect(system).toContain("no public address for Pim's MCP broker");
	});
});

describe("a vendor CLI's connectors", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let agent: Seeded;
	let vault: ForgeVault;
	const runs: { argv: string[]; env: Record<string, string> }[] = [];

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		const backing = new FakeWorkspaceProvider({ maxConcurrent: 5 });
		backing.register("codex", async (ctx) => {
			runs.push({ argv: ctx.argv, env: ctx.env });
			return { stdout: codexFixture("turn"), code: 0 };
		});
		agent = new Seeded(backing);
		vault = new ForgeVault(s.db, new LocalEnvelopeCrypto({ keyId: "k", key: randomBytes(32) }));
		await vault.save("ada", "codex", [{ path: "auth.json", mode: 0o600, data: new TextEncoder().encode('{"tokens":{"access_token":"secret-codex"}}') }], 0);
	});
	afterAll(async () => s.close());

	const turn = (mcp: boolean) => s.worker({ compute: agent, turns: { codex: new CliTurnPort({ cli: codex, compute: agent, store: s.store, scheduler: s.scheduler, vault, ...(mcp ? { mcp: { credentials: s.credentials, baseUrl: "https://pim.example" } } : {}) }) } });

	it("gives the CLI the broker's servers with the thread's own token, and the coding agent a note naming them", async () => {
		const { threadId } = await s.forge.start(ada, startReq("cli-mcp-1", { harness: "codex", mcpGrants: GRANTS }));
		await turn(true).step(threadId);
		expect(await s.store.get(threadId)).toMatchObject({ state: "idle" });
		const { argv, env } = runs.at(-1)!;
		expect(argv).toEqual(expect.arrayContaining(['mcp_servers.github.url="https://pim.example/api/coding/mcp/c_gh"', 'mcp_servers.jira.bearer_token_env_var="PIM_MCP_TOKEN_JIRA"']));
		const token = env.PIM_MCP_TOKEN_GITHUB!;
		expect(token).toMatch(/^pimmcp_/);
		// The token is the thread's: the broker accepts it for each granted connector, and the argv carries none.
		await expect(s.credentials.verifyMcp(token, "c_jira")).resolves.toMatchObject({ threadId, agentId: "agent_1", grant: { slug: "jira", tools: ["get_issue", "delete_issue"] } });
		expect(argv.join("\n")).not.toContain(token);
		const instructions = argv[argv.indexOf("--") - 1]!;
		expect(instructions).toContain("Pim attached these connectors to this thread: github (GitHub); jira (Jira, only get_issue, delete_issue)");
		// The note and the token reach neither the transcript nor the thread's record.
		expect(JSON.stringify([...(await s.store.events(threadId)), await s.store.get(threadId)])).not.toContain(token);
	});

	it("runs a thread without connectors with none, and fails a thread with connectors on a deployment that can't reach its broker", async () => {
		const plain = await s.forge.start(ada, startReq("cli-mcp-2", { harness: "codex" }));
		await turn(true).step(plain.threadId);
		expect(runs.at(-1)!.argv.some((a) => a.includes("mcp_servers"))).toBe(false);
		expect(Object.keys(runs.at(-1)!.env).filter((k) => k.startsWith("PIM_MCP"))).toEqual([]);
		expect(runs.at(-1)!.argv.at(-3)).not.toContain("Pim attached");
		const before = runs.length;
		const stuck = await s.forge.start(ada, startReq("cli-mcp-3", { harness: "codex", mcpGrants: GRANTS }));
		await turn(false).step(stuck.threadId);
		expect(runs.length).toBe(before);
		expect(await s.store.get(stuck.threadId)).toMatchObject({ state: "failed", stateDetail: expect.stringContaining("no public address for Pim's MCP broker") });
	});
});
