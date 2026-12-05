// MCP connectors for coding threads: what an agent may attach when it starts one, how the thread reaches them, and what its coding agent is told.
// The thread never holds a connector's credential. It holds a `pimmcp_` token (`./tokens.ts`) that the MCP broker (`./http/mcp-broker.ts`) checks on every call against the grants below, which are read from the thread's row, never from the token.
import type { McpServer } from "@pim/coding/harness/types";
import { MCP_BROKER_PATH } from "@pim/coding/workspace/egress";
import { ForgeError } from "./errors";
import { capabilitiesOf, type Harness } from "./harnesses";

/** One connector a thread may use: the connector's id, the name its coding agent knows it by (`slug`), what the person calls it, and, when the agent narrowed it, the only tools of it the thread may call. */
export type McpGrant = { connectorId: string; slug: string; name: string; tools?: string[] };
/** The connectors an agent attached, and the agent whose tool permissions count for them: a tool is usable only while that agent has it On. */
export type McpGrants = { agentId: string; connectors: McpGrant[] };

export const MAX_MCP_CONNECTORS = 10;
/** Where the MCP broker is served, under the public address; the connector's id follows. */
export { MCP_BROKER_PATH };

/** Why a thread on Amp can't have connectors, for the agent that asked and for Forge's own refusal: Amp's orb API (`OrbStart`) takes no MCP servers for a thread, so there is nothing to attach them to. */
export const AMP_MCP_UNSUPPORTED = "Dynamic MCP connectors are supported on sandboxed harnesses (pi, claude-code, codex, mistral-vibe) and not yet on Amp orbs, whose API takes no MCP servers for a thread. Start the thread on one of those harnesses, or without connectors.";

const SLUG = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** A name a coding agent's CLI can use for a server, from a connector's name; `taken` are the names already given, so two connectors never share one. */
export function mcpSlug(name: string, taken: ReadonlySet<string>): string {
	const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "") || "connector";
	let slug = base;
	for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
	return slug;
}

const text = (v: unknown, what: string, max: number) => {
	if (typeof v !== "string" || v.trim() === "" || v.length > max) throw new ForgeError("invalid", `${what} must be 1 to ${max} characters`);
	return v;
};

/**
 * The grants a start asked for, checked and cut to their fields; null for none. A harness that can't have connectors refuses them (`unsupported`), never ignores them.
 * Where a connector, a tool or an agent really is as named is not checked here: that is the caller's, which knows the person's connectors, and the broker's, which looks again on every call.
 */
export function parseMcpGrants(value: unknown, harness: Harness): McpGrants | null {
	if (value === undefined || value === null) return null;
	const v = value as { agentId?: unknown; connectors?: unknown };
	if (typeof v !== "object" || !Array.isArray(v.connectors)) throw new ForgeError("invalid", "mcpGrants must be { agentId, connectors: [...] }");
	if (v.connectors.length === 0) return null;
	if (!capabilitiesOf(harness).mcpConnectors) throw new ForgeError("unsupported", AMP_MCP_UNSUPPORTED);
	if (v.connectors.length > MAX_MCP_CONNECTORS) throw new ForgeError("invalid", `A thread may have at most ${MAX_MCP_CONNECTORS} connectors`);
	const agentId = text(v.agentId, "The agent of the connectors", 200);
	const slugs = new Set<string>();
	const ids = new Set<string>();
	const connectors = v.connectors.map((c: Partial<McpGrant>): McpGrant => {
		const connectorId = text(c?.connectorId, "A connector's id", 200);
		const slug = text(c.slug, "A connector's slug", 32);
		if (!SLUG.test(slug)) throw new ForgeError("invalid", `${slug} is not a name a connector can have: lowercase letters, digits, - and _, starting with a letter or digit`);
		if (slugs.has(slug) || ids.has(connectorId)) throw new ForgeError("invalid", "A connector can be attached once");
		slugs.add(slug);
		ids.add(connectorId);
		if (c.tools !== undefined && (!Array.isArray(c.tools) || c.tools.length > 500)) throw new ForgeError("invalid", "tools must be a list of at most 500 tool names");
		const tools = c.tools === undefined ? undefined : [...new Set(c.tools.map((t) => text(t, "A tool's name", 200)))];
		return { connectorId, slug, name: text(c.name, "A connector's name", 200), ...(tools ? { tools } : {}) };
	});
	return { agentId, connectors };
}

/** The address of one granted connector on the broker, under `baseUrl` (where the thread, or Forge, reaches Pim). */
export const mcpEndpoint = (baseUrl: string, connectorId: string): string => `${baseUrl.replace(/\/$/, "")}${MCP_BROKER_PATH}/${encodeURIComponent(connectorId)}`;

/** The servers a harness is given: one for each granted connector, all with the thread's token. None for a thread without grants. */
export function mcpServers(grants: McpGrants | null | undefined, token: string, baseUrl: string): McpServer[] {
	return (grants?.connectors ?? []).map((c) => ({ name: c.slug, url: mcpEndpoint(baseUrl, c.connectorId), bearerToken: token }));
}

/** What the coding agent is told of the connectors, in its instructions: which are attached and how to reach them; nothing for a thread with none. */
export function mcpBrief(grants: McpGrants | null | undefined, how: "mcp-servers" | "pi-tools"): string | null {
	const list = (grants?.connectors ?? []).map((c) => `${c.slug} (${c.name}${c.tools ? `, only ${c.tools.join(", ")}` : ""})`);
	if (list.length === 0) return null;
	const reach = how === "pi-tools" ? "Use mcp_tools to list their tools and mcp_call to call one, naming the connector as shown." : "They are MCP servers of your own, named as shown; their tools are called as MCP tools.";
	return `Pim attached these connectors to this thread: ${list.join("; ")}. Use them when the task needs that service. ${reach} They work through Pim, which holds the credentials: you have none, and only tools the person has switched on for the agent that started you are available, so a tool that isn't listed can't be called.`;
}

/** Sends one JSON-RPC request to a granted connector's endpoint on the broker, with the thread's token, and gives its result; a refusal or error is thrown with the broker's words. */
export type McpDispatch = (connectorId: string, token: string, method: string, params?: unknown) => Promise<unknown>;

/** The dispatch for a process that is not the broker's own, which reaches the Gate over HTTP like a workspace does, from outside the sandbox. */
export function httpMcpDispatch(baseUrl: string, fetcher: typeof fetch = fetch): McpDispatch {
	return async (connectorId, token, method, params) => {
		const res = await fetcher(mcpEndpoint(baseUrl, connectorId), {
			method: "POST",
			redirect: "manual",
			signal: AbortSignal.timeout(120_000),
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }),
		});
		const body = (await res.json().catch(() => null)) as { result?: unknown; error?: { message?: string } } | null;
		if (body?.error) throw new Error(String(body.error.message ?? "The MCP broker refused the call"));
		if (!res.ok || !body) throw new Error(`The MCP broker answered ${res.status}`);
		return body.result;
	};
}
