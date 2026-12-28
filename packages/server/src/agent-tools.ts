/**
 * The tools of a Pim agent on the portable stack, as one extension (`pim`) built for one partition's owner: the owner is fixed by the partition, so a tool can only
 * act for the person whose space it runs in. What a tool writes goes through the application's services (`@pim/app`), whose Authorizer decides each call for the agent
 * principal (or, in a delegated task's chat, for the principal that started the chain). Coding goes through Forge. A tool whose service this Runner was not given answers
 * with what is missing instead of failing the turn.
 */
import { Type } from "typebox";
import { defineExtension, defineTool, type PromptSection, type ToolRegistration } from "@earendil-works/pi-durable";
import { QUOTA_MESSAGE } from "@pim/app/quota";
import type { App } from "@pim/app/app";
import { OwnerId, PartitionId, type Principal } from "@pim/contracts/identity";
import { isAmpProject } from "@pim/shared/repository";
import { ExternalOperations } from "@pim/runtime/external";
import type { Db as RuntimeDb } from "@pim/runtime/db";
import type { Actor } from "@pim/forge/authz";
import { BRANCH_OR_COMMIT, COMMIT, MAX_DIFF_CHARS, MAX_TEST_RUNS, brief, diffText, latestTests, listing, testRun, threadArg } from "./coding-tools.ts";
import type { RelayBus } from "@pim/app/relay";
import { computerTools, isOutpostToolName, OUTPOST_TARGET_KEY, OutpostTargetSchema, parseOutpostTarget, type OutpostTargetArg } from "./computer-tools.ts";
import { diffViaForge, runTestsViaForge, viaForge } from "./runner-forge-proxy.ts";
import type { ForgeParts } from "./forge-assembly.ts";
import type { EnvelopeCrypto } from "@pim/contracts/platform";
import { loadWidgets, widgetRefs } from "./agent-widgets.ts";
import { chatApps, connectorToolset, type Transport } from "./connector-tools.ts";
import { watchOps } from "./watch-tools.ts";
import { canvasTools } from "./canvas-tools.ts";
import { connectorAdminTools } from "./connector-admin-tools.ts";
import { ADMIN_TOOL_NAMES, adminTools, operatorRefusal } from "./admin-tools.ts";
import { HOSTOPS_EXTENSION, HOSTOPS_TOOL_NAMES } from "./hostops/tools.ts";
import { teamTools } from "./agent-team-tools.ts";
import { chatTools } from "./chat-tools.ts";
import { triggerTools } from "./trigger-tools.ts";
import { memoryTools } from "./memory-tools.ts";
import { clipText, webTools } from "./web-tools.ts";
import { MAX_WIDGETS, widgetNamesIn, WIDGET_FENCE } from "@pim/shared/widgets";
import { plainReply, widgetMarkdown } from "./shared-chat.ts";
import { blocksAsMarkdown, MAX_UI_STATE_CHARS, uiBlockLabel, uiProgramsOf } from "./reply-blocks.ts";
import { guestToolset } from "./guest-tools.ts";
import { replyHook } from "./reply-hooks.ts";

export type ToolDeps = {
	ownerId: string;
	partitionId: string;
	runtime: RuntimeDb;
	app: App | undefined;
	forge: ForgeParts | undefined;
	/** The Relay's bus, made when first needed: how the computer, browser and desktop tools reach the owner's paired computer. */
	relay?: (() => Promise<RelayBus>) | undefined;
	fetch: typeof fetch;
	now: () => number;
	/** The deployment's keys, which open a connector's sealed credential; and whether a connector may live at a private address. */
	crypto?: EnvelopeCrypto | undefined;
	allowPrivateConnectors?: boolean | undefined;
	/** The longest a tool may run before its call ends with an error instead of holding the chat; default 10 minutes. */
	toolTimeoutMs?: number | undefined;
	/** The public id of the chat that a pi conversation is. */
	chatOf(conversationId: number | string): Promise<string | null>;
	/** The stored records of a conversation's tool results, when they are not in `pim_runtime` (`AgentHostOptions.records`). */
	toolResultsOf?: ((conversationId: number | string) => Promise<string>) | undefined;
};

type Result = { output: { type: "text"; text: string }[]; isError?: boolean };
const text = (s: string, isError = false): Result => ({ output: [{ type: "text", text: s }], ...(isError ? { isError } : {}) });
const json = (v: unknown): Result => text(JSON.stringify(v, null, 1));

/** An email's subject when the model gives none: the message's first line. */
function headline(message: string): string {
	const line = message.trim().split(/\r?\n/)[0]!.replace(/^[#>*\-\s]+/, "").trim();
	return line.length > 120 ? `${line.slice(0, 119)}…` : line || "Pim";
}

const MAX_BODY = 100_000;
const MAX_REQUEST_MS = 20_000;
/** How much of an HTTP response the agent is shown, as in v1. */
const MAX_RESPONSE_CHARS = 8000;

/** Whether `host` is written as an IP address rather than a name: dotted quads, and anything with a colon (an IPv6 literal, brackets already shed by the URL parser). */
function isIpLiteral(host: string): boolean {
	return host.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/** Every address a host name resolves to, by Node's DNS. Loaded on use, so a runtime without `node:dns/promises` (workerd) never pays for — or fails on — the import; the caller then fails closed (see `publicUrl`). */
export type HostLookup = (host: string) => Promise<string[]>;
const nodeLookup: HostLookup = async (host) => {
	let lookup: (host: string, options: { all: true }) => Promise<{ address: string }[]>;
	try {
		lookup = (await import("node:dns/promises")).lookup;
	} catch {
		throw new Error("DNS is not available here to check that address");
	}
	return (await lookup(host, { all: true })).map((a) => a.address);
};

/** Whether an address is one an agent may not reach: loopback, private, link-local and the like. */
function privateAddress(address: string): boolean {
	if (address.includes(":")) {
		const a = address.toLowerCase();
		return a === "::1" || a === "::" || a.startsWith("fc") || a.startsWith("fd") || a.startsWith("fe80") || (a.startsWith("::ffff:") && privateAddress(a.slice(7)));
	}
	const [a = 0, b = 0] = address.split(".").map(Number);
	return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** Wrap `fetch` so calling it as a property on a `deps`/`transport` object never passes that object as `this` (Cloudflare Workers throws `Illegal invocation` on unbound `globalThis.fetch`). */
export const bindFetch = (fn: typeof fetch = globalThis.fetch): typeof fetch => ((input, init) => fn(input, init)) as typeof fetch;

/** Whether a host name is reserved for loopback or local/internal networks. */
function isPrivateHostname(host: string): boolean {
	const h = host.toLowerCase().replace(/\.+$/, "");
	return h === "" || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".localdomain") || h.endsWith(".internal") || h.endsWith(".home.arpa");
}

/** Whether we are running on Cloudflare Workers (workerd), where node:dns is unavailable and the edge fetch runtime enforces public egress. */
function isCloudflareWorkers(): boolean {
	return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

/**
 * The URL, if it is one an agent may fetch: http(s), no credentials, and every address it names on the
 * public internet. IP literals and reserved local hostnames are checked directly on every runtime. On
 * Node.js, hostnames are also resolved through DNS and checked against private ranges. On Cloudflare
 * Workers (workerd), userland DNS is unavailable and outbound fetch cannot reach loopback, link-local,
 * or private networks, so public hostnames pass directly unless a custom `lookupHost` is provided.
 */
export async function publicUrl(raw: string, lookupHost?: HostLookup): Promise<URL> {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error("That is not a web address");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Only http and https addresses can be fetched");
	if (url.username || url.password) throw new Error("An address with credentials in it is refused");
	const host = url.hostname.replace(/^\[|\]$/g, "");
	if (isIpLiteral(host)) {
		if (privateAddress(host)) throw new Error("That address is not on the public internet");
		return url;
	}
	if (isPrivateHostname(host)) throw new Error("That address is not on the public internet");
	if (!lookupHost && isCloudflareWorkers()) return url;
	const addresses = await (lookupHost ?? nodeLookup)(host);
	if (addresses.length === 0 || addresses.some(privateAddress)) throw new Error("That address is not on the public internet");
	return url;
}

async function readBody(response: Response): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	while (size < MAX_BODY) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		size += value.length;
	}
	await reader.cancel().catch(() => {});
	return Buffer.concat(chunks).subarray(0, MAX_BODY).toString("utf8");
}

const REDACT = /^(authorization|cookie|x-api-key|proxy-authorization)$/i;
const redactHeaders = (headers: Record<string, string> | undefined) => Object.fromEntries(Object.entries(headers ?? {}).map(([k, v]) => [k, REDACT.test(k) ? "[redacted]" : v]));

/** The person's time zone (Settings), else the deployment's `PIM_TIME_ZONE`, else UTC. */
export async function timeZoneOf(runtime: RuntimeDb, ownerId: string): Promise<string> {
	const chosen = await runtime.read<{ z: string | null }>(ownerId, "SELECT pim_app.runner_time_zone($1) AS z", [ownerId]).then((r) => r.rows[0]?.z ?? null, () => null);
	return chosen ?? (process.env.PIM_TIME_ZONE || "UTC");
}

/**
 * Makes a tool stoppable: its call ends when the chat is stopped (the abort signal) even if the tool's own work ignores it, and with an error after `timeoutMs` instead of
 * never, so a hung connection or process cannot leave a chat busy for ever. The work itself is not cancelled, only abandoned; a tool that can cancel it still should.
 */
export function stoppable(tool: ToolRegistration, timeoutMs = 600_000): ToolRegistration {
	const execute = (tool as any).execute as (args: any, api: any, context: any) => Promise<Result>;
	return {
		...(tool as object),
		execute: (args: any, api: any, context: any) =>
			new Promise<Result>((resolve, reject) => {
				const signal: AbortSignal | undefined = context?.abortSignal;
				const stop = () => reject(signal?.reason ?? new Error("The call was stopped"));
				if (signal?.aborted) return stop();
				const timer = setTimeout(() => resolve(text(`${(tool as any).name} did not finish within ${Math.round(timeoutMs / 60_000)} minutes and was stopped.`, true)), timeoutMs);
				signal?.addEventListener("abort", stop, { once: true });
				execute(args, api, context).then(resolve, reject).finally(() => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", stop);
				});
			}),
	} as ToolRegistration;
}

/** What a guest's agent, and a bot's visitor's chat in the host's space, may use: its own memory and the clock, and a guest's calls to the host's shared tools. */
const GUEST_TOOLS = new Set(["current_time", "note", "recall", "zoom", "forget", "move_memory", "guest_tools", "guest_call"]);
const VISIT_TOOLS = new Set(["current_time"]);
/** What a guest's agent uses to reach the host's shared tools; no other agent has them. */
const GUEST_CALL_TOOLS = ["guest_tools", "guest_call"];
/**
 * What an agent that was handed a task (a chat of kind `task`) never has: it does the work it was given with the person's tools, and does not set up triggers or schedules of its own, hand
 * its work on, or make and change agents. The model is not offered these (`chatToolLimits` reaches the Runner through `chatAgent`), and a call that gets here anyway is refused.
 */
export const WORKER_HIDDEN: readonly string[] = ["trigger", "trigger_computer_grant", "delegate", "mark_task_chats_done", "create_agent", "update_agent"];
/**
 * What a temporary agent never has besides that: it has no memory to read or write, and does not change which connectors anyone works with. It is left out of what the model is offered, of what `tool_search`
 * finds and of what `codemode` scripts call, and a call that gets here anyway is refused. The tools of the deployment (`admin_*`, `ui_*`, `hostops_*` and the others of `ADMIN_TOOL_NAMES`) are left out for it as for every task chat.
 */
export const TEMPORARY_HIDDEN: readonly string[] = ["note", "recall", "zoom", "forget", "move_memory", "create_memory_scope", "share_memory_scope", "manage_connectors", "add_custom_connector"];

/** The extension that holds the deployment's tools (`admin_*` and the others of `ADMIN_TOOL_NAMES`), which only the permanent agents of an admin have. */
export const ADMIN_EXTENSION = "pim-admin";

/**
 * @deprecated Kept for backwards compatibility with callers that check which tools were historically specialized.
 * All Pim agent tools now run behind the `codemode` gateway (`callers: ["tools"]`) rather than direct model schemas.
 */
const DEFERRED_PREFIXES = ["hostops_", "admin_", "ui_", "coding_", "desktop_", "browser_", "outpost_", "canvas_", "app_"];
const DEFERRED_TOOLS = new Set(["pim_diagnostics", "pim_health", "trigger", "trigger_computer_grant", "create_agent", "update_agent", "read_chat", "move_memory", "create_memory_scope", "share_memory_scope", "find_connector", "list_connectors", "connect_connector", "manage_connectors", "add_custom_connector", "http_request"]);
export const isDeferred = (tool: string): boolean => DEFERRED_TOOLS.has(tool) || DEFERRED_PREFIXES.some((prefix) => tool.startsWith(prefix));

/** A namespace of `codemode` (the tools an extension brings), and which tools are in it. The description is what the model reads of it in the prompt. */
type ToolGroup = { name: string; description: string; owns: (tool: string) => boolean };
const exactly = (...names: string[]) => (tool: string) => names.includes(tool);
const prefixed = (...prefixes: string[]) => (tool: string) => prefixes.some((prefix) => tool.startsWith(prefix));
export const TOOL_GROUPS: readonly ToolGroup[] = [
	{ name: "files", description: "Pim-managed files under /workspace: read, list, find, search, write, edit and delete files (always available in Pim, never silently routed to an Outpost).", owns: prefixed("file_") },
	{ name: "outpost", description: "Paired Outpost devices (accessed exclusively via withOutpostContext(name, async (outpost) => ...) and listOutposts()): device-bound files, shell, desktop, browser, and backend apps. Fails offline with no cloud fallback.", owns: isOutpostToolName },
	{ name: "memory", description: "Long-term memory: keep, recall, open, forget and move memories, and make or share the scopes they are kept in.", owns: exactly("note", "recall", "zoom", "forget", "move_memory", "create_memory_scope", "share_memory_scope") },
	{ name: "skills", description: "Skills a connector publishes: read one and its files. The person's own skills are files in /workspace/skills.", owns: exactly("read_skill", "read_skill_file") },
	{ name: "connectors", description: "The person's connectors: see the tools of the ones they have and call them, find, connect, add and manage connectors.", owns: exactly("connector_tools", "connector_call", "find_connector", "list_connectors", "connect_connector", "manage_connectors", "add_custom_connector") },
	{ name: "web", description: "The web: fetch a page as text, and make HTTP requests that change something (asked first).", owns: exactly("fetch_url", "http_request") },
	{ name: "coding", description: "Coding threads: start a coding agent on a Git repository, read what it did, steer it and stop it.", owns: prefixed("coding_") },
	{ name: "apps", description: "Apps the person uses and the canvas beside the chat: list backend apps; open Pim files and static apps in the canvas and read what is selected.", owns: (tool) => tool === "app_backends" || tool.startsWith("canvas_") },
	{ name: "triggers", description: "Triggers: run an agent on a schedule, when a connector reports something, or when something happens on an Outpost.", owns: exactly("trigger", "trigger_computer_grant") },
	{ name: "agents", description: "The person's other agents: hand one a task, make an agent, change an agent.", owns: exactly("delegate", "create_agent", "update_agent") },
	{ name: "chat", description: "This chat and others: read another chat, mark this one Done, read what the person set in a ui block of your reply, email the person.", owns: exactly("read_chat", "mark_done", "mark_task_chats_done", "ui_state", "email_me") },
	{ name: "admin", description: "Running this Pim (the admin's agents only): its admin API, its app's own routes, diagnostics and health.", owns: (tool) => (ADMIN_TOOL_NAMES as readonly string[]).includes(tool) },
];
const groupOf = (tool: string) => TOOL_GROUPS.find((group) => group.owns(tool));
const nameOf = (tool: ToolRegistration) => (tool as unknown as { name: string }).name;
const ALL_GROUP_EXTENSIONS = TOOL_GROUPS.map((g) => `pim-${g.name}`);

const kinds = new Map<string, { at: number; limits: ToolLimits }>();
type ToolLimits = { /** The only tools the chat has, or null when it has all of its owner's. */ allowed: Set<string> | null; /** Tools this chat does not have: they are left out of `codemode` discovery and execution, and a call that gets here anyway is refused. */ hidden: readonly string[]; /** Extensions the chat does not have at all, so their namespaces are not listed to the model either. */ hiddenExtensions: readonly string[] };

/** The tools a chat is limited to, or has none of. Read fresh each half minute, so a role change or a deleted chat takes effect soon. */
export async function chatToolLimits(app: App, ownerId: string, chat: string | null): Promise<ToolLimits> {
	const key = `${ownerId}\u0000${chat ?? ""}`;
	const held = kinds.get(key);
	if (held && Date.now() - held.at < 30_000) return held.limits;
	const row = await app.db.owner(ownerId, async (tx) => ({
		role: (await tx.query("SELECT role FROM pim_app.accounts WHERE owner_id = $1", [ownerId])).rows[0]?.role as string | undefined,
		chat: chat ? (await tx.query("SELECT kind, agent_id, ephemeral_agent IS NOT NULL AS temporary, EXISTS (SELECT 1 FROM pim_app.tasks WHERE task_chat = $1) AS task, EXISTS (SELECT 1 FROM pim_app.visit_links WHERE chat = $1) AS visiting FROM pim_app.conversations WHERE public_chat_id = $1", [chat])).rows[0] as { kind: string; agent_id: string | null; temporary: boolean; task: boolean; visiting: boolean } | undefined : undefined,
	}));
	const kind = row.chat?.kind;
	const isGuest = row.role === "guest";
	const isVisit = kind === "visit";
	// The deployment's tools are offered to the agents of an admin alone, in chats of their own (`operatorRefusal`, which also refuses the calls of anyone else), and the guest's tools to a guest and to a chat that is a visit to someone's space.
	const operator = !isGuest && !isVisit && !row.chat?.task && (await operatorRefusal(app, ownerId, { kind: "agent", ownerId: OwnerId.parse(ownerId), agentId: row.chat?.agent_id ?? "pim" })) === null;
	const hiddenSet = new Set<string>([
		...(kind === "task" ? WORKER_HIDDEN : []),
		...(row.chat?.temporary ? TEMPORARY_HIDDEN : []),
		...(operator ? [] : [...ADMIN_TOOL_NAMES, ...HOSTOPS_TOOL_NAMES]),
		...(isGuest || isVisit || row.chat?.visiting ? [] : GUEST_CALL_TOOLS),
	]);
	const hiddenExtSet = new Set<string>(operator ? [] : [ADMIN_EXTENSION, HOSTOPS_EXTENSION]);
	if (isGuest) {
		// Guests only have memory + clock + guest_tools/guest_call: hide every other namespace and non-allowed memory scope tools.
		for (const ext of ALL_GROUP_EXTENSIONS) if (ext !== "pim-memory") hiddenExtSet.add(ext);
		hiddenSet.add("create_memory_scope");
		hiddenSet.add("share_memory_scope");
	} else if (isVisit) {
		// Visits only have current_time: hide every tool namespace and guest_tools/guest_call.
		for (const ext of ALL_GROUP_EXTENSIONS) hiddenExtSet.add(ext);
		for (const t of GUEST_CALL_TOOLS) hiddenSet.add(t);
	}
	const limits: ToolLimits = { allowed: isGuest ? GUEST_TOOLS : isVisit ? VISIT_TOOLS : null, hidden: [...hiddenSet], hiddenExtensions: [...hiddenExtSet] };
	if (kinds.size > 5000) kinds.clear();
	kinds.set(key, { at: Date.now(), limits });
	return limits;
}

/** Resolves the effective principal of a chat (the agent answering in it, or the delegated task principal). */
export async function chatPrincipal(app: App, ownerId: string, chat: string | null): Promise<Principal> {
	const owner = OwnerId.parse(ownerId);
	if (!chat) return { kind: "agent", ownerId: owner, agentId: "pim" };
	const row = await app.db.owner(ownerId, async (tx) => ({
		task: (await tx.query("SELECT task_id FROM pim_app.tasks WHERE task_chat = $1", [chat])).rows[0]?.task_id as string | undefined,
		agent: (await tx.query("SELECT agent_id FROM pim_app.conversations WHERE public_chat_id = $1", [chat])).rows[0]?.agent_id as string | null | undefined,
	}));
	return row.task ? app.conversations.taskPrincipal(ownerId, row.task) : { kind: "agent", ownerId: owner, agentId: row.agent ?? "pim" };
}

const toolsAllowed = async (app: App, ownerId: string, chat: string | null) => (await chatToolLimits(app, ownerId, chat)).allowed;

/** The note the person left with their decision on an approval, as a sentence for the agent that waited on it; empty when there is none (v1 passed it on with the decision). */
async function noteOn(app: App, ownerId: string, payload: object): Promise<string> {
	const approvalId = (payload as { approvalId?: unknown }).approvalId;
	if (typeof approvalId !== "string") return "";
	const note = await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT args->>'note' AS note FROM pim_app.approvals WHERE id = $1", [approvalId])).rows[0]?.note as string | undefined).catch(() => undefined);
	return note ? ` Their note: ${note}` : "";
}

export function pimExtensions(deps: ToolDeps, sections: PromptSection[]) {
	const { ownerId, partitionId, runtime } = deps;
	const owner = OwnerId.parse(ownerId);
	const fetcher = bindFetch(deps.fetch);
	const ops = new ExternalOperations(runtime);
	const principals = new Map<string, Promise<Principal>>();
	const noApp = () => text("This Runner has no application database (PIM_APP_DATABASE_URL), so it cannot do that.", true);
	const noForge = () => text("Coding is not available here: this Runner has no coding database (PIM_FORGE_DATABASE_URL).", true);

	/** The agent that is answering in a chat, as the Authorizer knows it; in a delegated task's chat, the principal that started the chain. */
	const principalOf = (app: App, chat: string | null): Promise<Principal> => {
		const key = chat ?? "";
		let held = principals.get(key);
		if (!held) {
			held = (async (): Promise<Principal> => {
				if (!chat) return { kind: "agent", ownerId: owner, agentId: "pim" };
				const row = await app.db.owner(ownerId, async (tx) => ({
					task: (await tx.query("SELECT task_id FROM pim_app.tasks WHERE task_chat = $1", [chat])).rows[0]?.task_id as string | undefined,
					agent: (await tx.query("SELECT agent_id FROM pim_app.conversations WHERE public_chat_id = $1", [chat])).rows[0]?.agent_id as string | null | undefined,
				}));
				return row.task ? app.conversations.taskPrincipal(ownerId, row.task) : { kind: "agent", ownerId: owner, agentId: row.agent ?? "pim" };
			})();
			principals.set(key, held);
			held.catch(() => principals.delete(key));
		}
		return held;
	};

	type Call = { chat: string | null; p: Principal; api: any; agentId: string | null; context: any };
	/** The agent answering in a chat, whether the chat is a task's or not: what a tool acts as (whose memory it keeps, whose widgets it draws), as distinct from the principal, which in a task chat stays the delegated one that bounds it. */
	const chatAgentOf = async (app: App, chat: string | null): Promise<string | null> =>
		chat ? ((await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT agent_id FROM pim_app.conversations WHERE public_chat_id = $1", [chat])).rows[0]?.agent_id as string | null | undefined)) ?? null) : null;

	/** A tool that needs the application: it gets the services and the principal of the chat it runs in. */
	const withApp = (run: (app: App, call: Call, args: any) => Promise<Result>) =>
		async (args: any, api: any, context: any): Promise<Result> => {
			const app = deps.app;
			if (!app) return noApp();
			try {
				const chat = await deps.chatOf(api.conversationId);
				const p = await principalOf(app, chat);
				const agentId = p.kind === "agent" ? (p.agentId === "pim" ? null : p.agentId) : await chatAgentOf(app, chat);
				return await run(app, { chat, p, api, agentId, context }, args);
			} catch (error) {
				return text(error instanceof Error ? error.message : String(error), true);
			}
		};
	const tool = (name: string, description: string, parameters: any, execute: (args: any, api: any, context: any) => Promise<Result>, replay: "safe" | "unsafe" = "unsafe") =>
		defineTool({ name, description, parameters, replay, execute } as never) as ToolRegistration;
	const read = (name: string, description: string, parameters: any, run: (app: App, call: Call, args: any) => Promise<Result>) => tool(name, description, parameters, withApp(run), "safe");
	const write = (name: string, description: string, parameters: any, run: (app: App, call: Call, args: any) => Promise<Result>) => tool(name, description, parameters, withApp(run), "unsafe");

	const S = Type.String;
	const O = Type.Optional;
	const strings = Type.Array(Type.String());
	const anyObject = Type.Record(Type.String(), Type.Any());

	const tools: ToolRegistration[] = [
		// Mail goes to the person's own inbox, and only there: not from a chat with someone else's agent. The chat shows the call as an email sent.
		...(deps.app?.mail.available
			? [
					tool("email_me", "Email the person a message, at their own address and nowhere else, when they ask for email or for something they will want to keep, such as a report. Write it as you would a reply: Markdown, with the same blocks; widgets and ui blocks are sent as text. Your reply in the chat still says what you did; the conversation shows that it was emailed.", Type.Object({ message: S({ minLength: 1, maxLength: 20_000 }), title: O(S({ maxLength: 120, description: "The email's subject; else the message's first line." })) }), withApp(async (app, call, a) => {
						const { chat, p } = call;
						const message = String(a.message);
						if (!chat) return text("Not sent: this Pim can't send email.", true);
						const kind = (await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT kind FROM pim_app.conversations WHERE public_chat_id = $1", [chat])).rows[0]?.kind)) as string | undefined;
						if (kind === "visit") return text("Not sent: there is no email to send from a chat with someone else's agent.", true);
						// An inbox can't draw widgets: they go as text.
						const names = [...message.matchAll(WIDGET_FENCE)].flatMap((fence) => widgetNamesIn(fence[1]!)).filter((name) => widgetRefs().includes(name)).slice(0, MAX_WIDGETS);
						const shown = names.length > 0 ? await loadWidgets(app, p, call.agentId, names) : [];
						const origin = process.env.PIM_PUBLIC_URL;
						const link = origin ? `\n\n—\nFrom your Pim: ${new URL(`/chat/${chat}`, origin)}` : "";
						const body = [plainReply(blocksAsMarkdown(message.replace(WIDGET_FENCE, ""))), ...shown.map((widget) => widgetMarkdown(widget))].join("\n\n");
						const emailed = await app.mail.send(ownerId, { id: `${call.api.taskId}:${call.api.callId}`, chat, subject: String(a.title ?? "").trim() || headline(message), text: `${body}${link}` });
						if ("error" in emailed) return text(`Not sent: ${emailed.error}`, true);
						return text(`Emailed it to ${emailed.to}.`);
					}), "safe"),
				]
			: []),
		read("ui_state", "Read what the person has set in the ```ui blocks of your latest reply that has any, without waiting for a submit: sliders, checkboxes, drafts and submitted forms, with when each block last changed. Each block's id and label are in the result.", Type.Object({ block: O(S({ maxLength: 40, description: "Only this block, by the id a result gave, wherever in this chat it is." })) }), async (app, call, a) => {
			const wanted = a.block === undefined ? undefined : String(a.block).trim();
			// The newest message that holds ui blocks, or, for one block, the newest that holds that one.
			const elsewhere = call.chat ? await app.keptChats?.(ownerId, call.chat) : undefined;
			const candidates = elsewhere
				? (await elsewhere.page({ limit: 200 })).messages.filter((m) => !m.partial && m.role === "assistant").reverse().map((m) => ({ entry_id: m.id, message: { parts: m.parts as Parameters<typeof uiProgramsOf>[0] } }))
				: ((await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT entry_id, message FROM pim_projection.chat_transcript_resolved($1, $2) WHERE NOT partial AND message->>'role' = 'assistant' AND message::text LIKE '%```ui%' ORDER BY position DESC LIMIT 50", [ownerId, call.chat])).rows)) as { entry_id: string; message: { parts?: Parameters<typeof uiProgramsOf>[0] } }[]);
			const found = candidates.map((row) => ({ message: row.entry_id, blocks: uiProgramsOf(row.message?.parts ?? []) })).find((row) => row.blocks.size > 0 && (wanted === undefined || row.blocks.has(wanted)));
			if (!found) return text(wanted === undefined ? "No reply of yours in this chat has ui blocks." : `No ui block ${wanted} in this chat.`, true);
			const { message, blocks } = found;
			const kept = new Map((await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT block, state, submitted, updated_at FROM pim_app.ui_states WHERE message_id = $1", [message])).rows)).map((r) => [r.block as string, r]));
			const entries = [...blocks].filter(([id]) => wanted === undefined || id === wanted).map(([id, program]) => {
				const record = kept.get(id);
				const state = (record?.state ?? {}) as { values?: Record<string, unknown>; submitted?: Record<string, unknown> };
				return { block: id, label: uiBlockLabel(program), values: state.values ?? {}, submitted: record?.submitted ?? false, submittedForms: Object.keys(state.submitted ?? {}), updatedAt: record === undefined ? null : new Date(record.updated_at).toISOString() };
			});
			const render = (shown: typeof entries) => ({
				message,
				summary: shown.map((entry) => {
					const values = Object.entries(entry.values).map(([key, value]) => `${key} = ${JSON.stringify(value)}`);
					return `- ${entry.label} [${entry.block}], ${entry.updatedAt === null ? "not changed yet" : `changed ${entry.updatedAt}`}${entry.submitted ? ", submitted" : ""}: ${values.length > 0 ? values.join(", ") : "no values"}`;
				}).join("\n"),
				blocks: shown,
			});
			// A large result is cut to fit: whole blocks from the end first, then half of the last block's values at a time.
			let shown = entries;
			let result = render(shown);
			let cut = "";
			while (JSON.stringify(result).length > MAX_UI_STATE_CHARS) {
				const last = shown[shown.length - 1]!;
				const keys = Object.keys(last.values);
				if (shown.length === 1 && keys.length === 0) break;
				cut = "Cut to fit: ask for one block by its id to read more.";
				shown = shown.length > 1 ? shown.slice(0, -1) : [{ ...last, values: Object.fromEntries(Object.entries(last.values).slice(0, Math.floor(keys.length / 2))) }];
				result = render(shown);
			}
			return json({ ...result, ...(cut ? { note: cut } : {}) });
		}),
		tool("current_time", "The current date and time, in UTC and in the user's time zone.", Type.Object({}), async () => {
			const now = new Date(deps.now());
			const zone = await timeZoneOf(runtime, ownerId);
			return json({ utc: now.toISOString(), timeZone: zone, local: now.toLocaleString("en-US", { timeZone: zone, dateStyle: "full", timeStyle: "long" }) });
		}, "safe"),

		// Skills a connector publishes. The person's own, and Pim's, are folders in /workspace/skills that an agent reads with `file_read`.
		read("read_skill", "Read the instructions of a skill a connected connector publishes (listed under the connector in your prompt), by its name and the connector's, with the names of its files. Skills in /workspace/skills are read with file_read.", Type.Object({ name: S(), connector: S({ description: "The connector that publishes the skill." }) }), async (app, call, a) => {
			// A guest's chat, or a visit, works with none of the owner's connectors.
			if ((await toolsAllowed(app, ownerId, call.chat)) !== null) return text("This chat works with none of its owner's connectors.", true);
			return connectors.skills.read((await chatApps(runtime, ownerId, call.chat)).apps, a.connector, a.name);
		}),
		read("read_skill_file", "Read one of the supporting files of a skill a connected connector publishes, by its path relative to the skill, such as references/guide.md, with the skill's name and the connector's.", Type.Object({ name: S(), path: S(), connector: S({ description: "The connector that publishes the skill." }) }), async (app, call, a) => {
			if ((await toolsAllowed(app, ownerId, call.chat)) !== null) return text("This chat works with none of its owner's connectors.", true);
			return connectors.skills.readFile((await chatApps(runtime, ownerId, call.chat)).apps, a.connector, a.name, a.path);
		}),
		// The web.
		tool("http_request", "Make an HTTP request that may change something elsewhere (POST, PUT, PATCH, DELETE). It is sent once: if its outcome cannot be known, it is not sent again.", Type.Object({ method: Type.Union(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].map((m) => Type.Literal(m))), url: S(), headers: O(Type.Record(Type.String(), Type.String())), body: O(S()) }),
			async (args, api) => {
				const app = deps.app;
				if (!app) return noApp();
				const taskId = String(api.taskId);
				try {
					const url = await publicUrl(args.url);
					const chat = await deps.chatOf(api.conversationId);
					const p = await principalOf(app, chat);
					// The decision: a person's, delivered as a signal that wakes this task; or a standing approval, which stands in for it.
					const signal = (await runtime.read<{ payload: { approved?: boolean } }>(ownerId, "SELECT payload FROM pim_runtime.durable_signals WHERE owner_id = $1 AND task_id = $2 AND kind = 'approval' ORDER BY signal_id DESC LIMIT 1", [ownerId, taskId])).rows[0];
					if (signal && signal.payload.approved !== true) return text(`A person did not approve this request, so it was not sent.${await noteOn(app, ownerId, signal.payload)}`, true);
					if (!signal) {
						const filed = await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT id FROM pim_app.approvals WHERE tool = 'http:request' AND args->>'taskId' = $1 LIMIT 1", [taskId])).rows[0]?.id as string | undefined);
						if (filed) return { output: [{ type: "text", text: "Waiting for a person's approval." }], control: { suspend: true } } as never;
						const gate = await app.approvals.gate(p, { action: "http:request", tool: "http_request", resource: { host: url.host, method: args.method }, ...(chat ? { chatId: chat } : {}), args: { taskId, callId: api.callId, method: args.method, url: url.href, headers: redactHeaders(args.headers), body: typeof args.body === "string" ? args.body.slice(0, 2000) : undefined }, timeoutMs: 24 * 3600_000, onTimeout: "deny" });
						if (gate.outcome === "waiting") return { output: [{ type: "text", text: "Waiting for a person's approval." }], control: { suspend: true } } as never;
					}
					// The request itself, once: its outcome is on the operation, so a replay or a new owner finds it there, and one that was in flight is reconciled, not sent again.
					const operationId = `http:${partitionId}:${taskId}`;
					const op = await ops.begin({ operationId, ownerId: owner, partitionId: PartitionId.parse(partitionId), taskId, toolName: "http_request", capability: "http", idempotencyKey: `pim-${ownerId}-${partitionId}-${taskId}` });
					if (op.state === "completed") return text(String((op.receipt as any)?.summary ?? "Done."));
					if (op.state === "failed" || op.state === "cancelled") return text(`The request did not go through: ${String((op.receipt as any)?.error ?? op.state)}`, true);
					if (op.state !== "pending") return text(`The request was started, but what became of it is not known (${op.state}). It was not sent again; check with the other service before asking again.`, true);
					await ops.transition(ownerId, operationId, "running");
					const idempotent = args.method === "GET" || args.method === "HEAD";
					try {
						const response = await fetcher(url, { method: args.method, headers: { ...(args.headers ?? {}), ...(idempotent ? {} : { "idempotency-key": op.idempotencyKey }) }, ...(args.body !== undefined && !idempotent ? { body: args.body } : {}), signal: AbortSignal.timeout(MAX_REQUEST_MS), redirect: "manual" });
						const body = clipText(await readBody(response), MAX_RESPONSE_CHARS);
						const summary = `${response.status} ${response.headers.get("content-type") ?? ""}\n${body}`;
						await ops.transition(ownerId, operationId, "completed", { status: response.status, summary });
						// What came back is on the approval card too, as in v1.
						await app.db.owner(ownerId, (tx) => tx.query("UPDATE pim_app.approvals SET args = args || $2::jsonb WHERE tool = 'http:request' AND args->>'taskId' = $1", [taskId, JSON.stringify({ result: summary.slice(0, 4000) })])).catch(() => undefined);
						return text(summary, response.status >= 400);
					} catch (error) {
						// It may have reached the other side. A read is just asked again later; anything else waits for a person to check.
						await ops.transition(ownerId, operationId, idempotent ? "failed" : "needs_reconciliation", { error: error instanceof Error ? error.message : String(error) });
						return text(idempotent ? `The request failed: ${error instanceof Error ? error.message : String(error)}` : `The request may or may not have reached the other service (${error instanceof Error ? error.message : String(error)}). It was not sent again; check with that service before asking again.`, true);
					}
				} catch (error) {
					return text(error instanceof Error ? error.message : String(error), true);
				}
			}, "safe"),

		// Delegation and agents.
		write("mark_task_chats_done", "Mark the chats of tasks you handed out that are finished Done, so they leave the list: only this chat's finished tasks, and never a chat still at work on a follow-up.", Type.Object({}), async (app, call) => {
			if (!call.chat) return text("There is no chat whose task chats to mark Done here.", true);
			return text(`Marked ${await app.conversations.markTaskChatsDone(call.p, call.chat)} task chats done.`);
		}),
		// The chat the agent runs in, for a run with nothing worth the person's attention (a scheduled task, a connector's event): `pim done` does the same from a terminal. A chat with someone else's agent (a visit) has no such tool: `chatToolLimits` leaves it out.
		write("mark_done", "Mark this chat Done when there is nothing in it for the person: it leaves their list, and neither it nor this turn's reply marks it unread or notifies them. Do it when a background run found nothing worth their attention; when it did, reply as usual and leave it. A message from the person, or anything that wakes this chat later, brings it back.", Type.Object({}), async (app, call) => {
			if (!call.chat) return text("There is no chat to mark Done here.", true);
			await app.conversations.markDone(call.p, call.chat);
			return text("This chat is Done. Your reply this turn is kept, and marks nothing unread and notifies no one: keep it to a line.");
		}),
	];
	// Delegation and agents (`./agent-team-tools.ts`).
	tools.push(...teamTools({ ownerId, runtime, fetch: fetcher, publicUrl, read, write }));
	// Reading another chat (`./chat-tools.ts`).
	tools.push(...chatTools({ ownerId, read }));
	// Triggers, typed, with the person's grant for a computer source (`./trigger-tools.ts`).
	tools.push(...triggerTools({ ownerId, runtime, read, write, now: deps.now, watch: watchOps({ ownerId, runtime, watch: () => (deps.app && deps.crypto ? { app: deps.app, crypto: deps.crypto, transport, publicUrl: process.env.PIM_PUBLIC_URL, now: deps.now } : undefined) }) }));
	// Memory. Documents, static apps and skills use the computer shell and file tools.
	tools.push(...webTools({ tool, fetch: fetcher, publicUrl }));
	tools.push(...memoryTools({ ownerId, runtime, read, write }));

	// Coding: Forge, with the Authorizer deciding first whether this agent may.
	/** `pi`, which runs in a sandbox pool, unless this deployment has no pool to run it in and can run Amp, whose orbs need none. */
	const defaultHarness = async (forge: ForgeParts) => {
		const pooled = (await forge.db.query("select 1 from pim_forge.forge_pools where enabled limit 1")).rows.length > 0;
		return !pooled && forge.ampConfigured ? "amp" : "pi";
	};
	const coding = (name: string, description: string, parameters: any, action: string, run: (forge: ForgeParts, actor: Actor, call: Call, args: any) => Promise<unknown>) =>
		tool(name, description, parameters, async (args, api, context) => {
			const app = deps.app;
			if (!app) return noApp();
			const forge = deps.forge;
			if (!forge) return noForge();
			try {
				const chat = await deps.chatOf(api.conversationId);
				const p = await principalOf(app, chat);
				// A call scoped to an outpost (`mac.coding.*` in codemode) carries the device identity captured when
				// the scope opened. Execution calls revalidate it against the live connection before anything runs:
				// a device that reconnected (a new incarnation) or went offline fails closed here, never falling
				// back to the cloud or another device. Reads (inspect, commands) skip this: saved work reads offline.
				const scopedTarget: OutpostTargetArg | null = args?.[OUTPOST_TARGET_KEY] !== undefined ? parseOutpostTarget(args[OUTPOST_TARGET_KEY]) : null;
				if (scopedTarget) {
					args = { ...args };
					delete args[OUTPOST_TARGET_KEY];
					args.__outpostTarget = scopedTarget;
					if (["coding_start", "coding_steer", "coding_stop", "coding_interrupt", "coding_run_check", "coding_discard_workspace"].includes(name)) {
						const bus = deps.relay ? await deps.relay().catch(() => null) : null;
						if (bus) app.relay.useBus(bus);
						const live = await app.relay.resolveOutpost(p, scopedTarget.label, "outpost", bus).catch(() => null);
						if (!live || live.outpostId !== scopedTarget.outpostId || live.incarnation !== scopedTarget.incarnation) {
							return text(`${scopedTarget.label} is no longer connected as it was when this was asked (${scopedTarget.outpostId}, incarnation ${scopedTarget.incarnation}), so nothing was done. Open a fresh scope to that outpost and try again; a coding thread already running there keeps its saved work and resumes on it.`, true);
						}
					}
				}
				const onOutpost = scopedTarget !== null || typeof args.outpost === "string";
				// Whether the agent may at all: its owner's grant, and the repository and pool it covers. What a person must approve (push, pull request, merge) Forge files itself.
				if (action === "coding:start" && !args.harness) args = { ...args, harness: onOutpost ? "pi" : typeof args.repo === "string" && isAmpProject(args.repo) ? "amp" : await defaultHarness(forge) };
				const repo = typeof args.repo === "string" ? { repository: args.repo.replace(/^https?:\/\//, "").replace(/\.git$/, ""), ...(typeof args.pool === "string" && !onOutpost ? { pool: args.pool } : {}), ...(action === "coding:start" && typeof args.harness === "string" ? { harness: args.harness } : {}) } : undefined;
				await app.identity.authz.authorize({ principal: p, ownerId: owner, action, ...(repo ? { resource: repo } : {}) });
				const role = (await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT role FROM pim_app.accounts WHERE owner_id = $1", [ownerId])).rows[0]?.role)) ?? "member";
				const actor: Actor = { ownerId: owner, role, ...(p.kind === "agent" && p.agentId !== "pim" ? { agent: p.agentId } : {}) };
				// A scope bound to one outpost may only touch threads placed on that computer: a cloud thread or
				// another device's thread is refused here, before the tool runs anything. Global (unscoped)
				// thread tools stay placement-bound by Forge's own persisted placement.
				if (scopedTarget && name !== "coding_start") {
					// The canonical ref (threadArg: thread_id preferred, conflicting spellings refused) is what
					// every handler acts on, so it is what placement is checked against — before any mutation,
					// including a steer that only grants a pull request or rebuilds the environment.
					const namedRef = (typeof args.thread_id === "string" && args.thread_id) || (typeof args.thread === "string" && args.thread) ? args.thread_id ?? args.thread : null;
					if (namedRef) {
						try {
							const ref = threadArg(args);
							await forge.forge.status(actor, ref, { expectedComputerId: scopedTarget.outpostId });
						} catch (error) {
							return text(error instanceof Error ? error.message : String(error), true);
						}
					}
				}
				const result: any = await run(forge, actor, { chat, p, api, agentId: null, context }, args);
				if (result?.status === "approval_required") return text(`This needs a person's approval (${result.approvalId}). It is waiting in their approvals; ask again once they have said yes.`);
				return typeof result === "string" ? text(result) : json(result ?? { ok: true });
			} catch (error) {
				return text(error instanceof Error ? error.message : String(error), true);
			}
		}, action === "coding:start" || action === "coding:steer" ? "unsafe" : "safe");
	// v1's tool surface (src/extensions/coding.ts): the same names, parameters and answers, with the new spelling `thread` and `budget_usd` accepted beside `thread_id` and `budget`.
	const ThreadId = Type.String({ description: "The thread's ID, as coding_start or coding_inspect gave it; also its /coding/<id> page, an Amp thread's ID (T-…) or an https://ampcode.com/threads/T-… URL." });
	const thread = O(ThreadId);
	const named = { thread_id: thread, thread };
	const link = (id: string) => `${(process.env.PIM_PUBLIC_URL ?? "").replace(/\/$/, "")}/coding/${id}`;
	const about = async (f: ForgeParts, actor: Actor, ref: string) => brief(await f.forge.status(actor, ref), { link, queue: { position: (await f.forge.progress(actor, ref)).queuePosition }, checkpoint: await f.forge.checkpoint(actor, ref) });
	tools.push(
		coding("coding_start", "Start a coding thread: a coding agent that works on a Git repository (GitHub or Gitea, or an Amp project, with amp) in a workspace of its own, on a new branch of its own, on the task you give it. Use it for changes to a codebase: fixing a bug, adding a feature, writing tests. Write the task as you would for a capable engineer who knows nothing of this conversation: what to change, why, and how to check it. It returns at once, often queued while a workspace is made ready; don't wait for it. You are told in this chat when each of its turns ends. Then read what it did with coding_inspect (its transcript, diff and recorded checks) and tell it more with coding_steer; never steer it just to ask what it did. When its work is ready it pushes its own branch and opens its own pull request. You may push or merge only when authorized by the user, subject to applicable approvals and repository branch protection. profile is required: name the model it runs on. harness picks what runs it: pi (the default) in a sandbox, or amp in an Amp orb, which needs no sandbox; on a deployment with no sandbox pool where Amp is set up, the default is amp. To run it on the person's own paired computer, prefer codemode's scoped form `await withOutpostContext(name, async (mac) => mac.coding.start({ repo, task, harness, profile }))`, or give outpost: that computer's name here: the destination is registered for them and the thread stays on that machine, with the person's central harness login restored from the vault and never a new sign-in on the device. A scoped start never falls back to the cloud: an offline outpost, or a vendor-cloud harness such as amp, is refused with why. Cloud starts stay explicit: leave outpost out. A thread that fails keeps its workspace, branch, transcript and harness session: once the blocker is cleared, continue the same thread with coding_steer rather than starting a new one. Start a fresh thread with the same task only if coding_steer reports workspace_not_running; if that fails too, stop and tell the person what happened.", Type.Object({
			repo: S({ minLength: 1, description: "The repository's address, such as https://github.com/<owner>/<name>, the same on the deployment's Gitea, or an Amp project's https://ampcode.com/@<owner>/<project>, which only amp works on and whose diff, pull request and merge are done in Amp." }),
			ref: O(S({ description: "The branch, tag or commit to start from; main by default." })),
			task: S({ minLength: 1 }),
			profile: Type.Object({ provider: S({ minLength: 1, description: "The model's provider: for pi, one of the user's model providers (such as openai, or own:<id> for one they added); for another harness, its vendor (such as anthropic, openai, google, meta, mistral)." }), model: S({ minLength: 1, description: "The model's id. For pi, a model of that provider the user has; for claude-code, codex, antigravity, muse and mistral-vibe, the model the CLI is asked for (default is the CLI's own; for antigravity, one of gemini-4-neon, gemini-4-hydrogen, gemini-4-carbon or gemini-pro-orchestrator-neon; for muse, a Standard-mode Muse model such as muse-spark-1.2 or muse-ember-1.1, never a Contributor one); for amp, an Amp model such as gpt-6.1-sol." }), effort: O(S({ description: "Optional reasoning effort supported by the model, such as low, medium, high or xhigh (antigravity and muse also take max; antigravity not for an Orchestrator model or one whose id ends in an effort). Pi reasons at low effort when it is left out." })) }, { description: "Required: the model it runs on, by provider and model id. A coding thread always runs on a model you name; there is no default, so ask the user which one if you don't know." }),
			harness: O(S({ description: "The coding agent that runs it: pi, claude-code, codex, antigravity, muse (Meta's Muse Code), mistral-vibe or amp; pi by default. The others run the vendor's own CLI signed in as the person, who connects it on the coding page first." })),
			budget: O(Type.Number({ exclusiveMinimum: 0, description: "The most it may spend on its model, in US dollars. None by default: a thread runs until it finishes. Only Pi, Claude Code and Mistral Vibe report what they spend; for Codex, Antigravity, Muse Code and Amp the budget is ignored." })),
			budget_usd: O(Type.Number({ exclusiveMinimum: 0, description: "Same as budget." })),
			parent: O(S({ description: "The thread this one continues from, if any." })),
			pool: O(S({ description: "Pin the thread to one sandbox pool by id: it is placed only there and queues if that pool is full. An unknown or disabled pool is refused. Leave it out to take the first pool with room. A pool whose id starts outpost- is the person's own paired Outpost (see coding destinations on the coding page); only its owner can pin to it." })),
			provider: O(S({ description: "Same as pool." })),
			rebuildEnvironment: O(Type.Boolean({ description: "Accepted and ignored: this deployment keeps no environment snapshots, so every workspace is set up fresh." })),
			outpost: O(S({ description: "Run the thread on the person's paired Outpost with this name (or id), such as \"M1 Mac\": its destination is registered for them and the thread stays on that machine. In codemode, prefer the scoped mac.coding.start form, which binds the device identity. Never combined with pool or provider, and never a fallback: an offline outpost is refused." })),
			[OUTPOST_TARGET_KEY]: O(OutpostTargetSchema),
		}), "coding:start", async (f, actor, c, a) => {
			const budget = a.budget ?? a.budget_usd;
			// Never a thread on whatever model a harness or the deployment would pick: the model is named, with a provider and an id.
			if (typeof a.profile?.provider !== "string" || !a.profile.provider.trim() || typeof a.profile?.model !== "string" || !a.profile.model.trim()) throw new Error("coding_start needs a profile: the model the thread runs on, as { provider, model } (effort is optional). There is no default model; choose one, or ask the user.");
			// A pi thread runs on a model the person has: one they don't have is refused here, with nothing started, instead of failing its first turn.
			if ((a.harness ?? "pi") === "pi") {
				const available = await (await f.models({ ownerId: actor.ownerId } as never)).getAvailable().catch(() => null);
				const provider = String(a.profile.provider).replace(/^own:/, "");
				if (available && !available.some((m) => m.provider === provider)) throw new Error(`This Pim has no model provider ${a.profile.provider} for you`);
				if (available && !available.some((m) => m.provider === provider && m.id === a.profile.model)) throw new Error(`${a.profile.provider} has no model ${a.profile.model}`);
			}
			// On the person's own outpost, by codemode scope or by name: resolve the device here (ownership and
			// liveness), then let Forge register the destination and persist the placement. No cloud fallback.
			let computerId: string | undefined;
			let outpostIncarnation: string | undefined;
			if (a.__outpostTarget) {
				computerId = a.__outpostTarget.outpostId;
				outpostIncarnation = a.__outpostTarget.incarnation;
			} else if (typeof a.outpost === "string" && a.outpost.trim()) {
				const bus = deps.relay ? await deps.relay().catch(() => null) : null;
				if (bus) deps.app!.relay.useBus(bus);
				const list = await deps.app!.relay.listOutposts(c.p);
				const found = list.find((o) => o.id === a.outpost || o.name === a.outpost) ?? list.find((o) => o.name.toLowerCase() === a.outpost.trim().toLowerCase());
				if (!found) throw new Error(`No paired outpost of yours is named ${a.outpost}. Call listOutposts() in codemode to see them. Nothing was started.`);
				if (!found.online) throw new Error(`${found.name} is offline, so no coding thread can start there now. Nothing was started, and nothing fell back to the cloud.`);
				computerId = found.id;
				outpostIncarnation = found.incarnation ?? undefined;
			}
			if (computerId && (a.pool || a.provider)) throw new Error("A thread on your outpost cannot also name a pool or provider. Leave pool and provider out, or start it in the cloud without outpost.");
			const started = await f.forge.start(actor, { operationId: `coding:${ownerId}:${c.api.taskId}:${c.api.callId}`, task: a.task, repo: a.repo, ref: a.ref, harness: a.harness, ...(computerId ? { computerId, outpostIncarnation } : { pool: a.pool, provider: a.provider }), ...(c.chat ? { chatId: c.chat } : {}), ...(budget !== undefined ? { budgetUsd: budget } : {}), profile: { providerId: a.profile.provider.trim(), model: a.profile.model.trim(), ...(a.profile.effort !== undefined ? { effort: a.profile.effort } : {}) }, ...(a.parent ? { parent: a.parent } : {}) });
			const t = await about(f, actor, started.threadId);
			return { thread_id: t.thread_id, url: t.url, status: t.status, ...(t.position ? { position: t.position, waiting_for: t.waiting_for } : {}), branch: t.branch, ...(computerId ? { outpost: computerId, destination: "outpost" } : { provider: t.provider, pool: t.pool }) };
		}),
		coding(
			"coding_inspect",
			`Read a coding thread without changing or running anything, so never steer a thread just to ask what it did or to print its diff, and never use this to run a command: inspection never executes. view picks what: status (the default: its state, what it waits on, harness, Amp orb thread, latest checkpoint, what its setup script did and what it has spent; with no thread, your coding threads, newest first; also an Amp thread you didn't start, by its T-… ID or ampcode.com URL), transcript (the task, what its agent answered, the commands it ran and what they printed, and its notices, oldest first, limit from offset; tail=true reads the latest limit instead, where the final answers are; role user, assistant, tool or notice; summary for a line each; long messages are cut), transcript_output (one message whole, by the id transcript gave it, paged by lines with offset and limit), diff (a git diff from where it started, or from since, a commit, to its latest checkpoint, at most ${MAX_DIFF_CHARS} characters; an Amp orb thread's is read from its pushed branch, or the head you give), tests (its latest ${MAX_TEST_RUNS} recorded check runs, newest first; reading them runs nothing — to run a check, use coding_run_check). Saved status, transcript, diff and recorded checks read fine while the thread's outpost is offline.`,
			Type.Object({
				...named,
				view: O(Type.Union(["status", "transcript", "transcript_output", "diff", "tests"].map((v) => Type.Literal(v)))),
				offset: O(Type.Integer({ minimum: 0, description: "transcript: the first message, counting from 0. transcript_output: the first line." })),
				limit: O(Type.Integer({ minimum: 1, description: "transcript: at most 100 messages. transcript_output: lines." })),
				tail: O(Type.Boolean({ description: "transcript: the latest limit messages instead of starting at 0; ignored with offset." })),
				role: O(S({ description: "transcript: only messages of this kind: user, assistant, tool or notice." })),
				summary: O(Type.Boolean({ description: "transcript: one line of each message." })),
				id: O(S({ description: "transcript_output: the message's id, as transcript gave it; the last assistant message by default." })),
				since: O(S({ description: "diff: a commit to diff from, an earlier checkpoint's sha." })),
				head: O(S({ description: "diff, Amp orb thread: the branch or commit on the git host to diff to, when it pushed under another name." })),
				command: O(strings),
				[OUTPOST_TARGET_KEY]: O(OutpostTargetSchema),
			}),
			"coding:read",
			async (f, actor, c, a) => {
				if (a.command) throw new Error("coding_inspect never runs commands. To run that check in the thread's workspace, use coding_run_check with the thread and command; to read the checks already run, use coding_inspect with view tests and no command.");
				const view = a.view ?? "status";
				if (view === "status") {
					const given = a.thread_id ?? a.thread;
					if (!given) return listing(await f.forge.list(actor));
					const outside = await f.forge.external(actor, given);
					if (outside) return { thread_id: outside.threadId, orb: { thread_id: outside.threadId, url: outside.url }, harness: "amp", provider: "amp-orbs", status: outside.state, external_amp_thread: true };
					return about(f, actor, given);
				}
				const ref = threadArg(a);
				if (view === "transcript") return f.forge.transcriptPage(actor, ref, { offset: a.offset, limit: a.limit, role: a.role, summary: a.summary, tail: a.tail, external: true });
				if (view === "transcript_output") return f.forge.transcriptOutput(actor, ref, { id: a.id, offset: a.offset, limit: a.limit, external: true });
				if (view === "diff") {
					if (a.since !== undefined && !COMMIT.test(a.since)) throw new Error("since must be a commit's sha");
					if (a.head !== undefined && !BRANCH_OR_COMMIT.test(a.head)) throw new Error("head must be a branch or a commit");
					const t = await f.forge.status(actor, ref);
					return diffText(await (viaForge(process.env) ? diffViaForge(process.env, actor, ref, { since: a.since, head: a.head }) : f.forge.diff(actor, ref, { since: a.since, head: a.head })), t.branch, link(t.threadId));
				}
				// Inspection never executes: a command here is a leftover from when the tests view ran it, and the
				// explicit check tool is where it belongs now.
				if (a.command) throw new Error("coding_inspect never runs commands. To run that check in the thread's workspace, use coding_run_check with the thread and command; to read the checks already run, use coding_inspect with view tests and no command.");
				return latestTests(await f.forge.tests(actor, ref));
			},
		),
		coding("coding_steer", "Tell a coding thread something: more to do, a correction, an answer to its question. How soon it reads it depends on its harness, and the result says which: pi reads it during its turn, after its current step; the vendor CLIs (claude-code, codex, antigravity, muse, mistral-vibe) cannot be steered mid-turn, so during a turn it only runs as their next turn, after the current turn ends (which can be a long time) unless interrupt is set, which stops the turn under way and starts on it at once; an amp thread's steer is queued at the remote orb. Between turns it starts a new turn at once; a thread that failed keeps its workspace, branch and session and resumes in place with it (a fresh thread is needed only if this reports workspace_not_running). The thread stays where it was placed: steering never moves it to another machine or the cloud.", Type.Object({ ...named, text: O(S({ minLength: 1 })), interrupt: O(Type.Boolean({ description: "Stop the turn under way and start on this text at once, instead of waiting for the turn to end (a vendor CLI reads a plain steer only as its next turn). An amp thread cannot be interrupted this way." })), update_pull_request: O(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()], { description: "Authorize this existing sandbox thread to update one open PR's exact unprotected head in its own repository, subject to coding push permission and approval. Give its PR number, or null to revoke. No text is needed; this keeps its workspace and original branch. Then steer it to push HEAD to that PR head; unrelated branches, force pushes and deletes remain forbidden." })), retry_environment: O(Type.Boolean({ description: "Set the thread's environment up again (its setup script runs once more) between turns; no text is needed." })), [OUTPOST_TARGET_KEY]: O(OutpostTargetSchema) }), "coding:steer", async (f, actor, c, a) => {
			const ref = threadArg(a);
			if (a.update_pull_request !== undefined) {
				const grant = await f.forge.authorizePullRequest(actor, ref, a.update_pull_request, { expectedComputerId: a.__outpostTarget?.outpostId });
				if (grant.status === "approval_required" || !a.text) return grant;
			}
			if (a.retry_environment === true) {
				await f.forge.rebuildEnvironment(actor, ref, { expectedComputerId: a.__outpostTarget?.outpostId });
				if (!a.text) return { thread_id: (await f.forge.status(actor, ref)).threadId, environment: "rebuilding" };
			}
			if (!a.text) throw new Error("Say something to the thread: text is required");
			const steered = await f.forge.steer(actor, ref, a.text, `steer:${ownerId}:${c.api.taskId}:${c.api.callId}`, { interrupt: a.interrupt === true, expectedComputerId: a.__outpostTarget?.outpostId });
			const t = await f.forge.status(actor, ref);
			const running = t.state === "running";
			return { thread_id: t.threadId, status: t.state, turn_under_way: running, queued: steered.queued, delivery: steered.delivery, pending_before: steered.pendingBefore, ...(steered.delivery === "next-turn" && running ? { message: "Queued only: this harness reads the steer as its next turn, when the current turn ends, so the agent has not seen it yet and will not act on it until then. To deliver it now, send the steer again with interrupt: true, which stops the current turn and starts on the text at once." } : {}) };
		}),
		coding("coding_stop", "Stop a coding thread: its turn and every command it runs, and what was waiting for it. It keeps its work — workspace, branch and files — and can be steered again on the same machine. With archive, end the thread for good instead: it can no longer be steered, but its source is retained where it is — on the person's outpost the files stay on that machine, in the cloud the workspace stays with its thread — and its transcript, diff and recorded checks stay readable. Archiving never deletes the workspace files; coding_discard_workspace is the separate, explicit way to delete them.", Type.Object({ ...named, archive: O(Type.Boolean()), [OUTPOST_TARGET_KEY]: O(OutpostTargetSchema) }), "coding:steer", async (f, actor, _c, a) => {
			const ref = threadArg(a);
			if (a.archive === true) {
				await f.forge.archive(actor, ref, { expectedComputerId: a.__outpostTarget?.outpostId });
				return { thread_id: (await f.forge.status(actor, ref)).threadId, status: "archived", workspace_retained: true };
			}
			await f.forge.abort(actor, ref, { expectedComputerId: a.__outpostTarget?.outpostId });
			return about(f, actor, ref);
		}),
		coding("coding_run_check", "Run a check explicitly in a coding thread's workspace (its tests, say): the command runs there, under the same permission as steering it, and its result — exit code, real duration, and the tail of its output — is recorded as one of the thread's commands and recorded checks. This is the only way to run a command in a thread through these tools; coding_inspect never runs anything. A thread on the person's outpost runs its check on that outpost or not at all.", Type.Object({ ...named, command: strings, [OUTPOST_TARGET_KEY]: O(OutpostTargetSchema) }), "coding:steer", async (f, actor, _c, a) => {
			const ref = threadArg(a);
			if (!Array.isArray(a.command) || !a.command.length) throw new Error("coding_run_check needs a command: an array of strings, such as [\"pnpm\", \"test\"]");
			const run = viaForge(process.env) ? await runTestsViaForge(process.env, actor, ref, a.command, a.__outpostTarget?.outpostId) : await f.forge.runCheck(actor, ref, a.command, { expectedComputerId: a.__outpostTarget?.outpostId });
			return { thread_id: ref, ...testRun({ command: a.command.join(" "), ...run }), status: (run as { status?: string }).status ?? null, duration_ms: (run as { durationMs?: number | null }).durationMs ?? null, command_id: (run as { commandId?: string }).commandId ?? null, output_ref: (run as { outputRef?: string }).outputRef ?? null, cwd: (run as { cwd?: string | null }).cwd ?? null, destination: (run as { destination?: string }).destination ?? null };
		}),
		coding("coding_commands", "Read a coding thread's recorded commands, structured and paged: each command the thread ran (its harness's shell tools and explicit checks) with its turn, command and working directory where reported, destination, status (running, completed, failed, cancelled, timed out), exit code, real start, end and duration in ms, and where its output is read. Values nobody reported are null, never zero. Oldest first; page with after (the last seq read) and limit, or filter by status. Reading never runs anything, and works while the thread's outpost is offline.", Type.Object({ ...named, after: O(Type.Integer({ minimum: 0 })), limit: O(Type.Integer({ minimum: 1, maximum: 200 })), status: O(S({ description: "Only commands of this status: running, completed, failed, cancelled or timed_out." })), [OUTPOST_TARGET_KEY]: O(OutpostTargetSchema) }), "coding:read", async (f, actor, _c, a) => {
			const ref = threadArg(a);
			return f.forge.commands(actor, ref, { after: a.after, limit: a.limit, status: a.status, expectedComputerId: a.__outpostTarget?.outpostId });
		}),
		coding("coding_interrupt", "Interrupt a coding thread now: stop the turn under way and every command it runs (descendants included), and drop what was waiting to run next. The thread keeps its workspace, branch, files and session on the machine it was placed on, so coding_steer resumes it right there. This is not archive and not deletion. With text, the new instruction is queued for it at once.", Type.Object({ ...named, text: O(S({ minLength: 1 })), [OUTPOST_TARGET_KEY]: O(OutpostTargetSchema) }), "coding:steer", async (f, actor, c, a) => {
			const ref = threadArg(a);
			const r = await f.forge.interrupt(actor, ref, a.text ? { text: a.text, operationId: `interrupt:${ownerId}:${c.api.taskId}:${c.api.callId}`, expectedComputerId: a.__outpostTarget?.outpostId } : { expectedComputerId: a.__outpostTarget?.outpostId });
			return { thread_id: (await f.forge.status(actor, ref)).threadId, interrupted: true, cancel_state: r.cancelState, ...(a.text ? { queued: r.queued, delivery: r.delivery, pending_before: r.pendingBefore } : {}) };
		}),
		coding("coding_discard_workspace", "Explicitly discard a coding thread's workspace files: archive the thread, then delete its workspace. Its transcript, diff and recorded checks stay readable. This is separate from archiving (coding_stop with archive), which retains the source, and it is the only way these tools delete workspace files. On the person's outpost it deletes their files on that machine. The result says the workspace's actual state: discarded once gone, pending while a deferred discard is still to run, retained if deletion was refused.", Type.Object({ ...named, [OUTPOST_TARGET_KEY]: O(OutpostTargetSchema) }), "coding:steer", async (f, actor, _c, a) => {
			const ref = threadArg(a);
			const discarded = await f.forge.discardWorkspace(actor, ref, { expectedComputerId: a.__outpostTarget?.outpostId });
			return { thread_id: discarded.threadId, status: discarded.status, workspace: discarded.workspace };
		}),
	);

	// The person's computer: files, shell, browser, desktop (`./computer-tools.ts`).
	tools.push(...computerTools({ ownerId, partitionId, runtime, app: deps.app, relay: deps.relay, chatOf: deps.chatOf }, { ops, principalOf }));

	// The owner's connected MCP servers: their tools, with each one's Off, Ask or On.
	const transport: Transport = { fetch: fetcher, allowPrivate: deps.allowPrivateConnectors === true, check: publicUrl };
	const connectors = connectorToolset({ ownerId, partitionId, runtime, app: deps.app, crypto: deps.crypto, transport, ops, owner, now: deps.now, chatOf: deps.chatOf, principalOf });
	tools.push(...connectors.tools);
	// The canvas beside the chat (`./canvas-tools.ts`).
	tools.push(...canvasTools({ ownerId, read, relay: deps.relay }));
	// Finding, connecting and managing connectors (`./connector-admin-tools.ts`).
	tools.push(...connectorAdminTools({ ownerId, runtime, read, write, env: process.env, transport, now: deps.now }));
	// An admin's agents run the deployment (`./admin-tools.ts`); everyone else is refused there.
	tools.push(...adminTools({ ownerId, app: deps.app, forge: deps.forge, env: process.env, principalOf, chatOf: deps.chatOf, relay: deps.relay, runtime: runtime as never }));
	// A guest's agent, and a chat that is someone's visit to a bot, work with a short list of tools: nothing of the owner's computer, files, coding or other connectors.
	tools.push(...guestToolset({ ownerId, partitionId, runtime, app: deps.app, crypto: deps.crypto, transport, ops, owner, now: deps.now, chatOf: deps.chatOf }));
	// Every tool call that gets this far counts against the owner's day (migration 0621); once the day's allowance is used the call is refused with the space's usual message.
	const defaultToolCalls = /^\d+$/.test(process.env.PIM_LIMIT_DAILY_TOOL_CALLS?.trim() ?? "") ? Number(process.env.PIM_LIMIT_DAILY_TOOL_CALLS) : null;
	const withinToolCalls = () => runtime.read<{ ok: boolean }>(ownerId, "SELECT pim_app.runner_count_tool_call($1, $2) AS ok", [ownerId, defaultToolCalls]).then((r) => r.rows[0]?.ok !== false, () => true);
	const guarded = tools.map((t) => {
		const name = (t as unknown as { name: string }).name;
		const run = (t as unknown as { execute: (...a: any[]) => Promise<Result> }).execute;
		return { ...t, execute: async (args: any, api: any, context: any): Promise<Result> => {
			const app = deps.app;
			const limits = app ? await chatToolLimits(app, ownerId, await deps.chatOf(api.conversationId)) : undefined;
			if (limits?.allowed && !limits.allowed.has(name)) return text(`${name} isn't available here: this chat only has ${[...limits.allowed].join(", ")}.`, true);
			// What the model is not offered is not callable either, by another tool (`codemode` scripts reach every tool of the chat that the harness lists as callable) or by a stale list.
			if (limits?.hidden.includes(name)) return text(TEMPORARY_HIDDEN.includes(name) ? `${name} isn't available to a temporary agent: it has no memory and changes no agents or connectors.` : WORKER_HIDDEN.includes(name) ? `${name} isn't available in a chat made for a task you were handed.` : `${name} isn't available in this chat.`, true);
			if (!(await withinToolCalls())) return text(`${QUOTA_MESSAGE} too many tool calls today. It resets at midnight UTC.`, true);
			return run(args, api, context);
		} };
	}) as unknown as ToolRegistration[];
	const registered = guarded.map((t) => stoppable(t, deps.toolTimeoutMs));
	// One extension for each group of tools, so `codemode` lists them by namespace; the first holds the tools of no group, the prompt's sections and the reply hook.
	return [
		defineExtension({ name: "pim", tools: registered.filter((t) => !groupOf(nameOf(t))), sections: [...sections, ...connectors.sections], hooks: [replyHook({ ownerId, runtime, app: deps.app, fetch: fetcher, publicUrl, chatOf: deps.chatOf, principalOf, toolResultsOf: deps.toolResultsOf })] }),
		...TOOL_GROUPS.map((group) => defineExtension({ name: `pim-${group.name}`, namespace: { name: group.name, description: group.description }, tools: registered.filter((t) => groupOf(nameOf(t)) === group) })),
	];
}
