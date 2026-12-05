// `/api/coding/mcp/:connectorId`: an MCP server (streamable HTTP, JSON replies, no sessions) in front of one of a person's connectors, for the CLI of a coding thread in a sandbox.
// The sandbox holds a `pimmcp_` token and never the connector's credential, which the broker's `McpConnectors` opens on the thread's behalf. On every `tools/list` and `tools/call` the broker reads the
// thread from PostgreSQL (live, and granted this connector, `Credentials.verifyMcp`), looks at the connector and its tools as they are now, and lets through only a tool that
//   1. belongs to a connector that is still connected,
//   2. is in the grant's own list of tools, when the agent that started the thread narrowed it, and
//   3. is On for the agent that started the thread. Off and Ask are both refused: nobody is there to approve a call, and a coding thread never widens what its agent may do.
import { httpStatus } from "../errors";
import { MCP_BROKER_PATH } from "../mcp";
import { type Credentials } from "../tokens";
import { type Handler, match } from "./common";
import { tokenOf } from "./git-broker";

export type McpPermission = "off" | "ask" | "on";
/** A tool as its connector describes it, with the permission the agent that started the thread has for it. */
export type McpLiveTool = { name: string; description?: string; inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown>; permission: McpPermission };
/** What a tool answered, as MCP's `tools/call` result. A failure of the call itself is a result with `isError`, as MCP has it. */
export type McpCallResult = { content: unknown[]; isError?: boolean; structuredContent?: unknown };

/** The connector is gone, is not connected, or cannot be reached; the message is for the coding agent and holds nothing of the credential. */
export class McpUnavailable extends Error {}

/** What the broker needs of the person's connectors; the Gate implements it with their credentials and permissions (`packages/server/src/coding-mcp.ts`). */
export interface McpConnectors {
	/** The connector's tools now, each with `agentId`'s permission for it. Throws `McpUnavailable` for a connector that is gone or not connected. */
	tools(ownerId: string, agentId: string, connectorId: string): Promise<McpLiveTool[]>;
	/** Calls a tool of the connector with its credential, renewed if need be. The broker has decided it may. */
	call(ownerId: string, connectorId: string, tool: string, args: Record<string, unknown>): Promise<McpCallResult>;
}

export type McpBrokerDeps = { credentials: Credentials; connectors: McpConnectors; maxBodyBytes?: number };

const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY = 1024 * 1024;

type Id = string | number | null;
const reply = (status: number, id: Id, body: { result: unknown } | { error: { code: number; message: string } }, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify({ jsonrpc: "2.0", id, ...body }), { status, headers: { "content-type": "application/json", ...headers } });
const failed = (id: Id, code: number, message: string) => reply(200, id, { error: { code, message } });

/** The tools of `live` this thread may use: the connector's own, in its grant's list when it has one, that are On for its agent. */
export function permittedTools(grant: { tools?: readonly string[] }, live: readonly McpLiveTool[]): McpLiveTool[] {
	return live.filter((t) => (!grant.tools || grant.tools.includes(t.name)) && t.permission === "on");
}

export function mcpBroker(d: McpBrokerDeps): Handler {
	return async (req) => {
		const m = match(`${MCP_BROKER_PATH}/:connector`, new URL(req.url).pathname);
		if (!m) return null;
		if (req.method !== "POST") return reply(405, null, { error: { code: -32000, message: "This MCP server takes POST requests only" } }, { allow: "POST" });
		const token = tokenOf(req);
		if (!token) return reply(401, null, { error: { code: -32001, message: "Authentication required" } }, { "www-authenticate": 'Bearer realm="Pim"' });
		let who: Awaited<ReturnType<Credentials["verifyMcp"]>>;
		try {
			who = await d.credentials.verifyMcp(token, String(m.connector));
		} catch (error) {
			// An invalid, expired or revoked token, another thread's, and a connector the thread has no grant for all read alike: the broker says nothing of which connectors exist.
			const status = httpStatus(error);
			if (status === 500) console.warn(JSON.stringify({ event: "pim.forge.mcp_broker_error", error: String(error).slice(0, 300) }));
			return reply(status, null, { error: { code: -32001, message: status === 500 ? "Something went wrong" : (error as Error).message } });
		}
		const raw = await req.text();
		if (raw.length > (d.maxBodyBytes ?? MAX_BODY)) return reply(413, null, { error: { code: -32600, message: "The request is too big" } });
		let rpc: { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: any };
		try {
			rpc = JSON.parse(raw);
		} catch {
			return failed(null, -32700, "The body is not JSON");
		}
		if (!rpc || typeof rpc !== "object" || Array.isArray(rpc) || rpc.jsonrpc !== "2.0") return failed(null, -32600, "A request is one JSON-RPC 2.0 message; batches are not supported");
		const id = (typeof rpc.id === "string" || typeof rpc.id === "number" ? rpc.id : null) as Id;
		// A notification, or a response to a request this server never makes, is taken and answers nothing.
		if (typeof rpc.method !== "string" || rpc.id === undefined) return new Response(null, { status: 202 });
		const params = rpc.params && typeof rpc.params === "object" ? rpc.params : {};
		try {
			switch (rpc.method) {
				case "initialize":
					return reply(200, id, { result: { protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: `pim-${who.grant.slug}`, title: who.grant.name, version: "1" } } });
				case "ping":
					return reply(200, id, { result: {} });
				case "tools/list": {
					const tools = permittedTools(who.grant, await d.connectors.tools(who.ownerId, who.agentId, who.grant.connectorId));
					return reply(200, id, { result: { tools: tools.map(({ name, description, inputSchema, annotations }) => ({ name, ...(description ? { description } : {}), inputSchema: inputSchema ?? { type: "object", properties: {} }, ...(annotations ? { annotations } : {}) })) } });
				}
				case "tools/call": {
					if (typeof params.name !== "string" || params.name === "") return failed(id, -32602, "tools/call needs the tool's name");
					if (params.arguments !== undefined && (params.arguments === null || typeof params.arguments !== "object" || Array.isArray(params.arguments))) return failed(id, -32602, "The tool's arguments must be an object");
					// What the connector has now, not what it had when the thread started: a tool turned Off, or changed since it was turned On, is refused here.
					const live = await d.connectors.tools(who.ownerId, who.agentId, who.grant.connectorId);
					const tool = live.find((t) => t.name === params.name);
					if (!tool || !permittedTools(who.grant, [tool]).length) return failed(id, -32602, `The tool ${params.name} is not available to this thread: only tools the person has switched On for its agent, and that were attached to the thread, can be called here`);
					return reply(200, id, { result: await d.connectors.call(who.ownerId, who.grant.connectorId, tool.name, params.arguments ?? {}) });
				}
				default:
					return failed(id, -32601, `This MCP server has no ${rpc.method}`);
			}
		} catch (error) {
			if (error instanceof McpUnavailable) return failed(id, -32002, error.message);
			console.warn(JSON.stringify({ event: "pim.forge.mcp_broker_error", error: String(error).slice(0, 300) }));
			return failed(id, -32603, "The connector could not be reached");
		}
	};
}
