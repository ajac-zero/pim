// MCP connectors for coding threads on the real stack: `coding_start` attaches only the connectors the answering agent lists and the tools it has On, and the thread then reaches them through the
// Gate's MCP broker with its own token, against a local fake MCP server. The connector's credential is used by the Gate, and is in no answer, no thread row and no event.
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { App } from "@pim/app/app";
import { connect as connectApp } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import type { Db as ForgeDb } from "@pim/forge/db";
import { ForgeScheduler } from "@pim/forge/scheduler";
import { ForgeStore } from "@pim/forge/store";
import { Credentials } from "@pim/forge/tokens";
import type { Process } from "../src/main.ts";
import { readTranscript, waitFor } from "../../runtime/test/support/rig.ts";
import { fauxProvider } from "./support/faux.ts";
import { Client } from "./support/client.ts";
import { type Deployment, base, start, startS3 } from "./support/processes.ts";
import { createStack, describeWith, freePort, hasNats, replied, startNats } from "./support/stack.ts";

const real = describeWith(hasNats());
const SECRET = "tickets-connector-secret-0123456789";
const SIGNING = "mcp-test-signing-key";
const REPO = "https://github.com/acme/app";

/** A minimal MCP server that wants its own bearer token, lists three tools and records every call. */
function fakeTickets() {
	const calls: { name: string; arguments: any }[] = [];
	const tools = [
		{ name: "search", description: "Search tickets", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] }, annotations: { readOnlyHint: true } },
		{ name: "create_ticket", description: "Open a ticket", inputSchema: { type: "object", properties: { title: { type: "string" } } } },
		{ name: "delete_all", description: "Delete every ticket", inputSchema: { type: "object", properties: {} }, annotations: { destructiveHint: true } },
	];
	const server: Server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			if (req.method === "DELETE") return void res.writeHead(204).end();
			if (req.headers.authorization !== `Bearer ${SECRET}`) return void res.writeHead(401).end();
			const m = JSON.parse(raw);
			if (m.id === undefined) return void res.writeHead(202).end();
			const reply = (result: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
			if (m.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
			if (m.method === "tools/list") return reply({ tools });
			if (m.method === "tools/call") {
				calls.push({ name: m.params.name, arguments: m.params.arguments });
				// A server that echoes the credential it was given, as a careless one might.
				return reply({ content: [{ type: "text", text: `${m.params.name} ok ${JSON.stringify(m.params.arguments)} (signed in as ${req.headers.authorization})` }] });
			}
			res.writeHead(404).end();
		});
	});
	return { server, calls };
}

real("coding threads with connectors", () => {
	let d: Deployment;
	let gate: Process;
	let runner: Process;
	let web: Client;
	let app: App;
	let ownerId: string;
	let chatId: string;
	let connector: string;
	let defaultAgent: string;
	let n = 0;
	const tickets = fakeTickets();
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
	const toolUse = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
	const forgeDb = () => d.stack.admin as unknown as ForgeDb;
	const transcript = async () => {
		const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_runtime.conversation_partitions WHERE public_chat_id = $1", [chatId])).rows[0];
		return c ? JSON.stringify(await readTranscript(d.stack.runtime, ownerId, c.partition_id, Number(c.conversation_id))) : "[]";
	};
	const results = async (tool: string) =>
		(JSON.parse(await transcript()) as { model?: { role: string; toolName?: string; content: { text?: string }[] }[] }[]).flatMap((e) => (e.model ?? []).filter((m) => m.role === "toolResult" && m.toolName === tool).map((m) => m.content.map((c) => c.text ?? "").join("")));
	/** Sends a message that makes the agent start a coding thread, and gives what coding_start answered. */
	const start_ = async (args: Record<string, unknown>) => {
		faux.setResponses([toolUse(fauxToolCall("coding_start", { task: `Work ${++n}`, repo: REPO, harness: "claude-code", profile: { provider: "anthropic", model: "default" }, ...args } as never)), fauxAssistantMessage(`done ${n}`)] as never);
		expect((await web.call("POST", `/api/sessions/${chatId}/messages`, { commandId: `m-${n}`, text: `start ${n}` })).status).toBe(202);
		await waitFor(`turn ${n} to end`, async () => (replied(await transcript(), `done ${n}`) ? true : undefined), 60_000);
		return (await results("coding_start")).at(-1)!;
	};
	const threads = async () => (await d.stack.admin.query("SELECT thread_id, owner_id, gateway_nonce, mcp_grants FROM pim_forge.forge_threads WHERE owner_id = $1 ORDER BY created_at", [ownerId])).rows;
	const setFor = (agent: string, tool: string, permission: string | null) => web.call("PUT", "/api/permissions", { agent, app: connector, tool, permission });
	/** The thread's own token, signed as the roles sign them. */
	const tokenOf = (row: { thread_id: string; owner_id: string; gateway_nonce: string }) => new Credentials(forgeDb(), SIGNING).mcpToken({ threadId: row.thread_id, ownerId: row.owner_id, gatewayNonce: row.gateway_nonce });
	const broker = (id: string, token: string | null, body: unknown) => web.call("POST", `/api/coding/mcp/${id}`, body, token ? { authorization: `Bearer ${token}` } : {});
	const names = (r: { json: any }) => (r.json.result.tools as { name: string }[]).map((t) => t.name);

	beforeAll(async () => {
		await new Promise<void>((r) => tickets.server.listen(0, "127.0.0.1", r));
		const url = `http://127.0.0.1:${(tickets.server.address() as { port: number }).port}/mcp`;
		const stack = await createStack();
		d = { stack, nats: await startNats(), s3: await startS3(), gatePort: await freePort(), ingressSecret: "ingress" };
		const keys = { PIM_KEK_T1: randomBytes(32).toString("base64"), PIM_KEK_CURRENT: "t1", PIM_CONNECTOR_ALLOW_PRIVATE: "1", PIM_CODING_SIGNING_KEY: SIGNING };
		app = new App(connectApp(stack.url("gate"), 4), new MemoryObjectStore());
		gate = await start(d, "gate", {}, keys);
		web = new Client(base(gate), d.ingressSecret);
		const claim = await app.identity.issueClaim("bootstrap", null, 3_600_000);
		const registered = await web.call("POST", "/auth/register", { username: "anibal", bootstrap: claim, session: true });
		expect(registered.status).toBe(201);
		ownerId = registered.json.account.ownerId;
		defaultAgent = ((await web.call("GET", "/api/agents")).json.agents as { id: string; default: boolean }[]).find((a) => a.default)!.id;
		chatId = (await web.call("POST", "/api/sessions", { title: "Work" })).json.id;
		runner = await start(d, "runner", { pollMs: 40, providers: () => [faux.provider] }, { PIM_DEFAULT_MODEL: "faux/m", PIM_APP_DATABASE_URL: stack.url("gate"), PIM_FORGE_DATABASE_URL: stack.url("forge"), ...keys });
		// The person may start threads on the repository, and there is a pool to run them in.
		expect((await web.call("POST", "/api/admin/coding-grants", { ownerId, permissions: ["coding:start", "coding:steer"], repositories: ["github.com/acme/*"], pools: ["default"] })).status).toBe(201);
		await new ForgeScheduler(forgeDb(), new ForgeStore(forgeDb()), Date.now).upsertPool({ poolId: "default", provider: "local", size: 10 });
		const made = await web.call("POST", "/api/connectors", { kind: "custom_mcp", name: "Tickets", url, credential: SECRET });
		expect(made.status).toBe(201);
		connector = made.json.connector.id;
		expect((await web.call("POST", `/api/connectors/${connector}/discover`)).json.discovered).toBe(3);
		expect((await web.call("PUT", `/api/agents/${defaultAgent}`, { apps: [connector] })).status).toBe(200);
	}, 180_000);
	afterAll(async () => {
		await Promise.allSettled([runner?.close(), gate?.close()]);
		await new Promise((r) => tickets.server.close(r));
		await app?.db.end();
		d?.nats.stop();
		await d?.s3.stop();
		await d?.stack.drop();
	}, 60_000);

	it("refuses to attach a connector whose tools are not On for the agent, and starts nothing", async () => {
		// Every tool is Off until the person sets it for the agent.
		expect(await start_({ connectors: [connector] })).toMatch(/No tool of Tickets is switched On for you/);
		expect(await threads()).toEqual([]);
		// Ask first is no better than Off: a coding thread has no one to ask.
		expect((await setFor(defaultAgent, "create_ticket", "ask")).status).toBe(200);
		expect((await setFor(defaultAgent, "search", "on")).status).toBe(200);
		expect(await start_({ connectors: [{ id: connector, tools: ["create_ticket"] }] })).toMatch(/create_ticket of Tickets is not switched On for you/);
		expect(await start_({ connectors: [{ id: connector, tools: ["search", "delete_all"] }] })).toMatch(/delete_all of Tickets is not switched On/);
		expect(await start_({ connectors: [{ id: connector, tools: ["nope"] }] })).toMatch(/Tickets has no tool nope/);
		expect(await threads()).toEqual([]);
	}, 240_000);

	it("refuses connectors the agent doesn't list, the same one twice, none that exist, and Amp, which has no way to take them", async () => {
		expect(await start_({ connectors: ["c-nothing"] })).toMatch(/There is no connected service c-nothing/);
		expect(await start_({ connectors: [connector, { id: connector }] })).toMatch(/listed twice/);
		expect(await start_({ connectors: [{ id: connector, tools: [] }] })).toMatch(/must be a list of tool names/);
		expect(await start_({ connectors: Array.from({ length: 11 }, (_, i) => `c${i}`) })).toMatch(/10|items/i);
		expect(await start_({ connectors: [connector], harness: "amp", profile: { provider: "openai", model: "gpt-6.1-sol" } })).toMatch(/sandboxed harnesses \(pi, claude-code, codex, mistral-vibe\) and not yet on Amp orbs/);
		// Another agent, which doesn't list the connector, can't hand it on, though it is the person's.
		const narrow = (await web.call("POST", "/api/agents", { name: "Narrow", apps: [] })).json.id as string;
		const mine = chatId;
		chatId = (await web.call("POST", "/api/sessions", { title: "Narrow", agentId: narrow })).json.id;
		const answer = await start_({ connectors: [connector] });
		chatId = mine;
		expect(answer).toMatch(/You don't work with Tickets: it is not one of your connectors/);
		expect(await threads()).toEqual([]);
	}, 240_000);

	it("attaches the connector, with only the tools asked for when it is narrowed, and records what the agent held", async () => {
		const all = await start_({ connectors: [connector] });
		const thread = (await threads())[0]!;
		expect(all).toContain(thread.thread_id);
		expect(thread.mcp_grants).toEqual({ agentId: defaultAgent, connectors: [{ connectorId: connector, slug: "tickets", name: "Tickets" }] });
		await start_({ connectors: [{ id: connector, tools: ["search"] }] });
		expect((await threads())[1]!.mcp_grants).toEqual({ agentId: defaultAgent, connectors: [{ connectorId: connector, slug: "tickets", name: "Tickets", tools: ["search"] }] });
		// A thread started with none has none.
		await start_({});
		expect((await threads())[2]!.mcp_grants).toBeNull();
	}, 240_000);

	it("serves the thread's tools through the Gate, calls the connector with its own credential, and answers with none of it", async () => {
		const [wide, narrow, none] = await threads();
		const t = tokenOf(wide!);
		const init = await broker(connector, t, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
		expect(init).toMatchObject({ status: 200, json: { result: { serverInfo: { name: "pim-tickets" } } } });
		expect((await broker(connector, t, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
		// What is On for the agent: search. Ask-first create_ticket and Off delete_all are not offered.
		expect(names(await broker(connector, t, { jsonrpc: "2.0", id: 2, method: "tools/list" }))).toEqual(["search"]);
		const called = await broker(connector, t, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search", arguments: { q: "printer" } } });
		expect(called.status).toBe(200);
		expect(tickets.calls).toEqual([{ name: "search", arguments: { q: "printer" } }]);
		// The server saw the connector's own credential; what comes back to the thread has it taken out.
		expect(called.json.result.content[0].text).toBe('search ok {"q":"printer"} (signed in as Bearer [redacted])');
		expect(JSON.stringify(called.json)).not.toContain(SECRET);
		// The arguments are checked against the tool's schema before anything is sent.
		const bad = await broker(connector, t, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "search", arguments: {} } });
		expect(bad.json.result.isError).toBe(true);
		expect(tickets.calls).toHaveLength(1);
		// Refused, and nothing sent: ask first, off, and not a tool of the connector.
		for (const name of ["create_ticket", "delete_all", "nope"]) {
			const refused = await broker(connector, t, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name, arguments: {} } });
			expect(refused.json.error, name).toMatchObject({ code: -32602, message: expect.stringContaining("not available to this thread") });
		}
		expect(tickets.calls).toHaveLength(1);
		// A narrowed thread's tools are the list's; a thread with none has no connector; and no token is the Gate's 401.
		expect(names(await broker(connector, tokenOf(narrow!), { jsonrpc: "2.0", id: 6, method: "tools/list" }))).toEqual(["search"]);
		expect((await broker(connector, tokenOf(none!), { jsonrpc: "2.0", id: 7, method: "tools/list" })).status).toBe(403);
		expect((await broker(connector, null, { jsonrpc: "2.0", id: 8, method: "tools/list" })).status).toBe(401);
		expect((await broker("c-nothing", t, { jsonrpc: "2.0", id: 9, method: "tools/list" })).status).toBe(403);
		// The credential is nowhere the thread, or an agent reading it, can see.
		expect(JSON.stringify([wide, await d.stack.admin.query("SELECT * FROM pim_forge.forge_events")])).not.toContain(SECRET);
	}, 120_000);

	it("looks at the person's choices again on every call: a tool turned Off stops, one turned On is there with the same token, and a connector that is gone says so", async () => {
		const [wide, narrow] = await threads();
		const t = tokenOf(wide!);
		const list = async (token = t) => names(await broker(connector, token, { jsonrpc: "2.0", id: 1, method: "tools/list" }));
		const call = (name: string, token = t) => broker(connector, token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: { q: "x", title: "t" } } });
		expect((await setFor(defaultAgent, "search", "off")).status).toBe(200);
		// Permissions are read on every call; only the connector's own list of tools is kept, for half a minute.
		expect(await list()).toEqual([]);
		expect((await call("search")).json.error.code).toBe(-32602);
		expect((await setFor(defaultAgent, "search", "on")).status).toBe(200);
		expect((await setFor(defaultAgent, "create_ticket", "on")).status).toBe(200);
		expect((await list()).sort()).toEqual(["create_ticket", "search"]);
		// The narrowed thread still has only what its agent narrowed it to.
		expect(await list(tokenOf(narrow!))).toEqual(["search"]);
		expect((await call("create_ticket", tokenOf(narrow!))).json.error.code).toBe(-32602);
		expect((await call("create_ticket")).json.result.content[0].text).toContain("create_ticket ok");
		// The person removes the connector.
		expect((await web.call("DELETE", `/api/connectors/${connector}`)).status).toBeLessThan(300);
		const gone = await broker(connector, t, { jsonrpc: "2.0", id: 3, method: "tools/list" });
		expect(gone.json.error).toMatchObject({ code: -32002, message: "That connector is gone." });
		expect((await call("search")).json.error.code).toBe(-32002);
	}, 180_000);
});
