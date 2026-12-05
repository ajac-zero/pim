/**
 * The Gate's side of the MCP broker for coding threads (`@pim/forge/http/mcp-broker`): what the broker asks of a person's connectors. It reads the connector and the tool permissions as the owner, opens the
 * sealed credential with the deployment's keys (renewing an OAuth sign-in as every other caller does, `connector-credential.ts`), lists the server's tools and calls one, as `connector_tools` and
 * `connector_call` do for the agent itself. It decides nothing about what a thread may do: it says each tool's permission for the agent, and the broker lets through only those that are On and attached.
 * What it returns never holds the credential: a failure is a sentence, and the bearer is taken out of whatever the server answered.
 */
import type { App } from "@pim/app/app";
import { McpUnavailable, type McpCallResult, type McpConnectors, type McpLiveTool } from "@pim/forge/http/mcp-broker";
import { appStore, SignInLost } from "./connector-credential.ts";
import { checkArguments, type ConnectorRow, connectorRenewals, listTools, type McpTool, McpAuthError, type PermissionRow, resolvePermission, type Transport, usable, withRenewedCredential, withSession } from "./connector-tools.ts";
import { ELICITATION_META, inputRequired } from "./connector-elicitation.ts";
import { AuthRefused } from "./native/http.ts";
import { endpointsOf, type Env, nativeApp } from "./native/native.ts";

/** How long a connector's tool list is kept: a tool turned Off, or changed, takes effect within this, and a thread's `tools/list` need not ask the server every time. */
const LISTED_FOR_MS = 30_000;
const MAX_TEXT = 100_000;

/** A native connector's tools, which are Pim's own: nothing to ask a server. */
const nativeTools = (c: ConnectorRow): McpTool[] | undefined => {
	const native = c.kind === "native" ? nativeApp(c.appRef ?? "") : undefined;
	return native?.tools.map((t): McpTool => ({ name: t.name, description: t.description, inputSchema: t.parameters as unknown as Record<string, unknown>, ...(t.readOnly || t.destructive ? { annotations: { ...(t.readOnly ? { readOnlyHint: true } : {}), ...(t.destructive ? { destructiveHint: true } : {}) } } : {}) }));
};

const scrub = (text: string, secrets: readonly string[]) => secrets.reduce((out, secret) => (secret.length >= 8 ? out.replaceAll(secret, "[redacted]") : out), text);

/** `result` with every secret taken out, wherever the server put it, and its text cut to what a model reads. */
function clean(result: any, secrets: readonly string[]): McpCallResult {
	// Through JSON, so a secret is found wherever it sits in the result, and a result that is not plain data is refused.
	const out = JSON.parse(scrub(JSON.stringify({ content: Array.isArray(result?.content) ? result.content : [], ...(result?.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}), ...(result?.isError === true ? { isError: true } : {}) }), secrets.map((secret) => JSON.stringify(secret).slice(1, -1)))) as McpCallResult;
	out.content = out.content.map((c: any) => (c?.type === "text" && typeof c.text === "string" && c.text.length > MAX_TEXT ? { ...c, text: `${c.text.slice(0, MAX_TEXT)}\n[... ${c.text.length - MAX_TEXT} more characters]` } : c));
	return out;
}

const failure = (message: string): McpCallResult => ({ content: [{ type: "text", text: message }], isError: true });

export function connectorMcp(app: App, env: Env, transport: Transport, now: () => number = Date.now): McpConnectors {
	const renewals = connectorRenewals({ crypto: app.crypto, store: appStore(app), transport, now });
	const listed = new Map<string, { at: number; tools: Promise<McpTool[]> }>();

	/** The connector as the owner has it now, which must be connected; its permissions are what each agent has chosen for its tools. */
	async function connector(ownerId: string, connectorId: string): Promise<{ c: ConnectorRow; permissions: PermissionRow[] }> {
		const read = await app.db.owner(ownerId, async (tx) => ({
			row: (await tx.query("SELECT id, kind, name, url, status, credential, app_ref FROM pim_app.connectors WHERE id = $1 AND (url IS NOT NULL OR kind = 'native')", [connectorId])).rows[0],
			permissions: (await tx.query("SELECT audience, app, tool, permission, definition FROM pim_app.tool_permissions WHERE app = $1", [connectorId])).rows as PermissionRow[],
		}));
		const r = read.row;
		const c: ConnectorRow | undefined = r ? { id: r.id, kind: r.kind, name: r.name, url: r.url, status: r.status, credential: r.credential, appRef: r.app_ref } : undefined;
		if (!c || !usable(c)) throw new McpUnavailable(c ? `${c.name} is not connected right now.` : "That connector is gone.");
		return { c, permissions: read.permissions };
	}

	const toolsOf = (ownerId: string, c: ConnectorRow): Promise<McpTool[]> => {
		const native = nativeTools(c);
		if (native) return Promise.resolve(native);
		const key = `${ownerId}\u0000${c.id}\u0000${c.url}`;
		const held = listed.get(key);
		if (held && now() - held.at < LISTED_FOR_MS) return held.tools;
		// Asked as the Runner asks, so the definitions a permission was tied to are the ones read here.
		const tools = withRenewedCredential(renewals, ownerId, c, (credential) => listTools(transport, c.url ?? "", credential.bearer, ELICITATION_META));
		listed.set(key, { at: now(), tools });
		tools.catch(() => listed.delete(key));
		return tools;
	};

	/** What a connector's failure says to the coding agent: never more than a sentence, and never its credential. */
	const sorry = (c: ConnectorRow, error: unknown): string => {
		if (error instanceof SignInLost || error instanceof McpAuthError || error instanceof AuthRefused) return `${c.name} refused the connection's credential. The person must connect it again from the Connectors page.`;
		return "The connector could not be reached.";
	};

	return {
		async tools(ownerId, agentId, connectorId): Promise<McpLiveTool[]> {
			const { c, permissions } = await connector(ownerId, connectorId);
			const tools = await toolsOf(ownerId, c).catch((error) => {
				throw new McpUnavailable(sorry(c, error));
			});
			return tools.map((tool) => ({ name: tool.name, ...(tool.description ? { description: tool.description } : {}), ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}), ...(tool.annotations ? { annotations: tool.annotations } : {}), permission: resolvePermission(c.id, tool, permissions, agentId).permission }));
		},

		async call(ownerId, connectorId, name, args): Promise<McpCallResult> {
			const { c } = await connector(ownerId, connectorId);
			const secrets: string[] = [];
			try {
				const tool = (await toolsOf(ownerId, c)).find((t) => t.name === name);
				if (!tool) return failure(`${c.name} has no tool ${name}.`);
				// The same check of the arguments the agent's own `connector_call` makes, before anything is sent.
				const checked = checkArguments(tool, `${connectorId}:${name}`, args);
				if ("error" in checked) return failure(checked.error);
				const native = nativeApp(c.appRef ?? "");
				const nativeTool = c.kind === "native" ? native?.tools.find((t) => t.name === name) : undefined;
				const result: any = await withRenewedCredential(renewals, ownerId, c, async (credential) => {
					if (credential.bearer) secrets.push(credential.bearer);
					if (credential.bundle?.refresh_token) secrets.push(credential.bundle.refresh_token);
					if (nativeTool) return { content: [{ type: "text", text: await nativeTool.execute(checked.args, { bearer: credential.bearer ?? "", endpoints: endpointsOf(env), fetch: transport.fetch }) }] };
					// No `_meta`: nobody here can be asked what a server wants to ask.
					return withSession(transport, c.url ?? "", credential.bearer, (rpc) => rpc("tools/call", { name, arguments: checked.args }), 30_000);
				});
				if (inputRequired(result)) return failure(`${c.name} asked for a person's approval of this call, which a coding thread can't give, so it was not made.`);
				return clean(result, secrets);
			} catch (error) {
				if (error instanceof SignInLost || error instanceof AuthRefused) return failure(sorry(c, error));
				// What the service or Pim said, with the credential taken out.
				return failure(`The call failed: ${scrub(error instanceof Error ? error.message : String(error), secrets).slice(0, 500)}`);
			}
		},
	};
}
