/**
 * Prompt section, tool description, and discovery formatting for Pim's codemode-first gateway.
 *
 * Because `codemode` is the only model-facing tool, the prompt section gives a compact, reliable core reference
 * of everyday Pim tools (strictly filtered to what the chat is allowed to call), the scoped `withOutpostContext`
 * API when outposts are available, and all available namespaces so `searchTools()`, `describeTool()`, and
 * `describeNamespace()` can inspect every tools-only capability on demand.
 */
import { renderToolSample, toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations";
import type { Extension, ToolNamespace, ToolRegistration } from "@earendil-works/pi-durable";
import { isOutpostToolName, OUTPOST_METHOD_TO_TOOL, OUTPOST_TARGET_KEY } from "../computer-tools.ts";

/** Default inline token budget for core tool declarations in the `codemode` prompt section. */
export const DEFAULT_PIM_CODEMODE_INLINE_BUDGET = 2_400;
const CHARS_PER_TOKEN = 4;
const TEXT_OUTPUT_SCHEMA = { type: "string" };

/** Everyday tools prioritized in the compact core reference when present in `agent.callable`. */
const CORE_TOOL_ORDER: readonly string[] = [
	"current_time",
	"note",
	"recall",
	"zoom",
	"file_read",
	"file_list",
	"file_write",
	"file_edit",
	"file_find",
	"file_search",
	"fetch_url",
	"connector_tools",
	"connector_call",
	"delegate",
	"mark_done",
	"guest_tools",
	"guest_call",
];

const TOOL_TO_OUTPOST_METHOD = new Map<string, string>(
	Object.entries(OUTPOST_METHOD_TO_TOOL).map(([method, tool]) => [tool, method]),
);

const DESCRIPTION_INTRO = `Run JavaScript in a QuickJS sandbox to call Pim tools. This is the only tool you call directly; single-operation scripts (e.g. \`return await tools.current_time({});\`) and multi-step workflows are both valid. The input is raw JavaScript (no code fence), run as an async function body: top-level \`await\` and \`return\` work. No Node, direct filesystem, network, or timers.
- \`await tools.<name>({ ...args })\` calls Pim tools (files, memory, web, connectors, agents, coding, triggers, admin, etc.) and resolves to a string or structured object, rejecting with an Error on failure.
- Outpost devices (paired computers): call \`await listOutposts()\` to see paired outposts, then \`await withOutpostContext(name, async (outpost) => { ... })\` to run device-bound operations (\`outpost.shell\`, \`outpost.fileRead\`, \`outpost.fileWrite\`, \`outpost.fileTransfer\` to copy a binary file between Pim files and the Outpost, \`outpost.desktopLook\`, \`outpost.desktopAct\`, \`outpost.browserOpen\`, etc.). Device identity is captured once per scope; independent scopes can run concurrently via \`Promise.all\`.
- Coding threads on an outpost: inside the same scope, \`await outpost.coding.start({ repo, task, harness, profile })\` starts a coding thread on that machine (its destination is registered for the person; no browser, sign-in or pool to touch, and no fallback to the cloud). \`outpost.coding.steer({ thread, text })\`, \`outpost.coding.interrupt({ thread })\`, \`outpost.coding.runCheck({ thread, command })\`, \`outpost.coding.commands({ thread })\`, \`outpost.coding.status({ thread })\`, \`outpost.coding.stop({ thread, archive })\` and \`outpost.coding.discardWorkspace({ thread })\` follow the same thread, which stays on that machine; reads work while it is offline. Stop is not archive and archive is not deletion: archiving retains the workspace files, only discardWorkspace deletes them. Inspect any of these with \`describeTool("coding_start")\` and friends.
- Images are explicitly opt-in via \`image(value)\`. Capture/image tools return compact metadata and an image artifact handle without putting pixels in your context. Call \`image(result.image)\` (or \`image(result.artifact)\`, a base64 \`data:\` URL, or \`{ type: "image", data, mimeType }\`) only for the specific images you want to inspect.
- Globals: \`text(value)\`, \`image(value)\`, \`console.log(...)\`, top-level \`return\`, \`exit()\`, \`store(key, value)\`, \`load(key)\`.
- Discovery inside code: \`ALL_TOOLS\`, \`await searchTools(query, { limit?, namespace? })\`, \`await describeTool(name)\`, \`await describeNamespace(name)\`.
- Scripts survive restarts without repeating finished calls. Human approvals wait inside the script without consuming active compute budget.
- Optional first line: \`// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}\``;

export function pimCodemodeDescription(): string {
	return DESCRIPTION_INTRO;
}

/** Removes internal `__outpost` target parameter from schema shown to the model / discovery helpers. */
function cleanInputSchema(tool: ToolRegistration): Record<string, unknown> {
	const raw = (tool as unknown as { parameters?: Record<string, unknown> }).parameters;
	if (!raw || typeof raw !== "object" || !((raw.properties as Record<string, unknown> | undefined)?.[OUTPOST_TARGET_KEY])) return (raw ?? { type: "object", properties: {} }) as Record<string, unknown>;
	const properties = { ...((raw.properties as Record<string, unknown> | undefined) ?? {}) };
	delete properties[OUTPOST_TARGET_KEY];
	const required = Array.isArray(raw.required) ? raw.required.filter((k) => k !== OUTPOST_TARGET_KEY) : undefined;
	return { ...raw, properties, ...(required && required.length > 0 ? { required } : { required: undefined }) };
}

/** Tool declaration rendered for discovery (`describeTool`, `searchTools`, `ALL_TOOLS`, prompt core reference). */
export function pimToolSample(tool: ToolRegistration): string {
	const method = TOOL_TO_OUTPOST_METHOD.get(tool.name);
	const outputSchema = (tool as unknown as { structuredOutputSchema?: Record<string, unknown> }).structuredOutputSchema ?? TEXT_OUTPUT_SCHEMA;
	const rendered = renderToolSample({
		name: method ?? tool.name,
		description: tool.description,
		inputSchema: cleanInputSchema(tool) as never,
		outputSchema: outputSchema as never,
	});
	if (!method) return rendered;
	return `// Outpost method: inside withOutpostContext(name, async (outpost) => { await outpost.${method}(args); })\n${rendered}`;
}

export function namespacesOf(extensions: readonly Extension[]): Map<string, ToolNamespace> {
	const namespaces = new Map<string, ToolNamespace>();
	const seen = new Set<string>();
	for (const extension of extensions) {
		for (const tool of extension.tools ?? []) {
			if (seen.has(tool.name)) continue;
			seen.add(tool.name);
			if (extension.namespace !== undefined) namespaces.set(tool.name, extension.namespace);
		}
	}
	return namespaces;
}

export function declaredNamespaces(extensions: readonly Extension[]): ToolNamespace[] {
	const byName = new Map<string, ToolNamespace>();
	for (const { namespace } of extensions) {
		if (namespace !== undefined && !byName.has(namespace.name)) byName.set(namespace.name, namespace);
	}
	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function renderCoreSection(tool: ToolRegistration): string {
	const id = toCodemodeIdentifier(tool.name);
	const heading = id === tool.name ? `### \`${id}\`` : `### \`${id}\` (\`${tool.name}\`)`;
	return `${heading}\n${pimToolSample(tool).trim()}`;
}

/**
 * Renders the `codemode` system prompt section:
 * 1. Compact core reference of everyday tools (strictly filtered to `callable`).
 * 2. Outpost scoped API reference (only when outpost tools are present in `callable`).
 * 3. Every available namespace (so hidden extensions like admin/hostops never leak to non-admin chats).
 */
export function pimCodemodeSection(callable: readonly ToolRegistration[], extensions: readonly Extension[], inlineBudget = DEFAULT_PIM_CODEMODE_INLINE_BUDGET): string | undefined {
	const namespaces = declaredNamespaces(extensions);
	if (callable.length === 0 && namespaces.length === 0) return undefined;

	const directTools = callable.filter((t) => !isOutpostToolName(t.name));
	const hasOutpost = callable.some((t) => isOutpostToolName(t.name));

	const parts: string[] = [
		"All tool calls run through `codemode` JavaScript (`await tools.<name>(args)`). Use `searchTools(query)`, `describeTool(name)`, and `describeNamespace(name)` inside a script for tools not detailed below.",
	];

	// 1. Compact core reference within inlineBudget, prioritizing CORE_TOOL_ORDER first.
	if (inlineBudget > 0 && directTools.length > 0) {
		const byName = new Map(directTools.map((t) => [t.name, t]));
		const prioritized: ToolRegistration[] = [];
		const added = new Set<string>();
		for (const name of CORE_TOOL_ORDER) {
			const t = byName.get(name);
			if (t) {
				prioritized.push(t);
				added.add(name);
			}
		}
		for (const t of directTools) {
			if (!added.has(t.name)) prioritized.push(t);
		}
		const coreBlocks: string[] = [];
		let remaining = inlineBudget;
		for (const tool of prioritized) {
			const rendered = renderCoreSection(tool);
			const cost = Math.ceil(rendered.length / CHARS_PER_TOKEN);
			if (cost > remaining) {
				if (CORE_TOOL_ORDER.includes(tool.name)) continue;
				break;
			}
			remaining -= cost;
			coreBlocks.push(rendered);
		}
		if (coreBlocks.length > 0) {
			parts.push("## Core tools\n" + coreBlocks.join("\n\n"));
		}
	}

	// 2. Scoped Outpost reference (only when outpost tools are callable in this chat).
	if (hasOutpost) {
		parts.push(
			[
				"## Outpost context (`withOutpostContext`)",
				"Paired devices (Outposts) are never accessed via Pim's `file_*` tools. Discover outposts with `await listOutposts()`, then open a bound scope:",
				"```js",
				"await withOutpostContext(\"MacBook\", async (outpost) => {",
				"  const out = await outpost.shell({ command: \"uname -a\" });",
				"  const snap = await outpost.desktopLook();",
				"  image(snap.image); // opt-in pixel emission",
				"  text(out);",
				"});",
				"```",
				"Bound `outpost` methods: `shell`, `fileRead`, `fileList`, `fileFind`, `fileSearch`, `fileWrite`, `fileEdit`, `fileDelete`, `fileTransfer`, `desktopLook`, `desktopRead`, `desktopAct`, `browserOpen`, `browserRead`, `browserHover`, `browserDialog`, `browserScreenshot`, `browserClose`, `browserClick`, `browserType`, `browserUpload`, `appDeploy`, `appLogs`, `appStop`. `outpost.fileTransfer({ direction, sourcePath, destinationPath, expectedHash? })` copies one binary file between Pim-managed files and this Outpost (direction `to_outpost` or `from_outpost`; bytes never enter the conversation). Inspect any method's schema with `describeTool(\"outpost_shell\")` or `describeNamespace(\"outpost\")`.",
				"",
				"Coding threads on this machine:",
				"```js",
				"await withOutpostContext(\"M1 Mac\", async (mac) => {",
				"  const t = await mac.coding.start({ repo, task, harness: \"claude-code\", profile });",
				"  await mac.coding.steer({ thread: t.thread_id, text: \"also fix the docs\" });",
				"  const cmds = await mac.coding.commands({ thread: t.thread_id, limit: 20 });",
				"});",
				"```",
				"`mac.coding.start` registers this outpost as the person's coding destination and starts the thread there — no browser visit, sign-in (the person's central harness login is restored from the vault) or pool choice, and never a fallback to the cloud. `coding` methods: `start`, `steer`, `interrupt`, `runCheck`, `commands`, `status`, `stop`, `discardWorkspace`; each is the matching `coding_*` tool with this device bound, so its schema is `describeTool(\"coding_start\")` and friends. The thread stays on this machine for every later call; saved reads work offline. Archiving retains the workspace files; only discardWorkspace deletes them.",
			].join("\n"),
		);
	}

	// 3. Available namespaces (sorted, without counts so prompt prefix remains cache-stable).
	if (namespaces.length > 0) {
		const nsBlocks = namespaces.map((ns) => `## ${ns.name}\n${(ns.description ?? "").trim()}`);
		parts.push(nsBlocks.join("\n\n"));
	}

	return parts.join("\n\n");
}
