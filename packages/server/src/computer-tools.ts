/**
 * Distinct Pim-managed filesystem tools (`file_*`) and scoped Outpost tools (`outpost_*`).
 *
 * - Pim-managed files (`file_read`, `file_list`, `file_find`, `file_search`, `file_write`, `file_edit`, `file_delete`)
 *   operate exclusively on Pim's `ObjectWorkspace` under `/workspace`. They never silently divert to a paired Outpost or
 *   use `HybridWorkspace`, and they keep working identically when no Outpost is paired or online.
 * - Outpost tools (`outpost_file_*`, `outpost_shell`, `outpost_desktop_*`, `outpost_browser_*`, `outpost_app_*`) are
 *   explicitly bound to a resolved `{ outpostId, incarnation, label }` captured by `withOutpostContext(name, fn)` before
 *   durable nested call admission. Every call authorization-checks `computer:use` and the owner's active (non-revoked)
 *   `pim_app.computers` row, verifies the live `incarnation` on the target-addressed Relay, and fails offline with no
 *   cloud or other-device fallback.
 * - Image-producing tools store captured pixels in Pim-managed object storage and return compact metadata plus an
 *   authorized `ImageArtifactRef` handle; pixels enter the model context only when the script explicitly passes the handle
 *   to `image()`.
 */
import { createHash, randomBytes } from "node:crypto";
import { computerCliRequest, PIM_CLI_SHELL } from "@pim/shared/computer-cli";
import { normalizeImagePart } from "@pim/shared/image";
import { posix } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { App } from "@pim/app/app";
import { PIMOS_OPEN } from "@pim/app/pimos-hooks";
import { sniffImage } from "@pim/app/objects";
import { PimError } from "@pim/app/errors";
import { type Computer, ComputerError, type RelayBus } from "@pim/app/relay";
import { CapabilityUnavailableError } from "@pim/contracts/authz";
import { ComputerWorkspace, MAX_FILE_BYTES, MAX_READ, type SpaceWorkspace, WorkspaceConflict } from "@pim/app/workspace";
import { OwnerId, PartitionId, type Principal } from "@pim/contracts/identity";
import type { ExternalOperations } from "@pim/runtime/external";
import type { Db as RuntimeDb } from "@pim/runtime/db";
import { PimCodemodeRunDoc } from "./codemode/run-doc.ts";
import { hostedTools } from "./hosted-tools.ts";
import { recordResult } from "./tool-approval.ts";
import { sawFile } from "./file-changes.ts";
import { type BrowserTransport, type Computer as BrowserComputer, describePage, PimBrowser } from "./computer-browser.ts";
import { rosterOf } from "./agent-team-tools.ts";
import { pimWorkspace } from "./space-workspace.ts";
import { artifactFromWorkspaceFile, type ImageArtifactOutpost, type ImageArtifactRef, ImageArtifactOutpostSchema, ImageArtifactRefSchema, storeImageArtifact } from "./image-artifacts.ts";

type Part = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type Result = { output: Part[]; structuredOutput?: unknown; isError?: boolean };
const text = (s: string, isError = false): Result => ({ output: [{ type: "text", text: s }], ...(isError ? { isError } : {}) });
const textStructured = (s: string): Result => ({ output: [{ type: "text", text: s }], structuredOutput: s });

export const FILES_ROOT = "/workspace";
const DEFAULT_COMMAND_MS = 120_000;
const MAX_COMMAND_MS = 600_000;
const COMMAND_OUTPUT_BYTES = 64_000;
const DRIVER_CALL_MS = 120_000;
const SKILLS_CALL_MS = 60_000;
const MAX_TEXT_READ = 524_288;
const MAX_IMAGE_FILE = MAX_FILE_BYTES;
/** The largest file a transfer copies: the workspace's own file bound, for every file type. */
const MAX_TRANSFER_BYTES = MAX_FILE_BYTES;
const MAX_WRITE = 1_000_000;
const MAX_RESULT_CHARS = 60_000;

/** Internal argument key carrying the resolved immutable Outpost target captured before nested call admission. */
export const OUTPOST_TARGET_KEY = "__outpost";

export type OutpostTargetArg = {
	readonly outpostId: string;
	readonly incarnation: string;
	readonly label: string;
};

export const OutpostTargetSchema = Type.Object({
	outpostId: Type.String({ minLength: 1 }),
	incarnation: Type.String({ minLength: 1 }),
	label: Type.String({ minLength: 1 }),
});

/** Mapping from `withOutpostContext` callback methods (`outpost.<method>(args)`) to registered `outpost_*` tool names. */
export const OUTPOST_METHOD_TO_TOOL: Readonly<Record<string, string>> = {
	shell: "outpost_shell",
	fileRead: "outpost_file_read",
	fileList: "outpost_file_list",
	fileFind: "outpost_file_find",
	fileSearch: "outpost_file_search",
	fileWrite: "outpost_file_write",
	fileTransfer: "outpost_file_transfer",
	fileEdit: "outpost_file_edit",
	fileDelete: "outpost_file_delete",
	desktopLook: "outpost_desktop_look",
	desktopRead: "outpost_desktop_read",
	desktopAct: "outpost_desktop_act",
	browserOpen: "outpost_browser_open",
	browserRead: "outpost_browser_read",
	browserHover: "outpost_browser_hover",
	browserDialog: "outpost_browser_dialog",
	browserScreenshot: "outpost_browser_screenshot",
	browserClose: "outpost_browser_close",
	browserClick: "outpost_browser_click",
	browserType: "outpost_browser_type",
	browserUpload: "outpost_browser_upload",
	appDeploy: "outpost_app_deploy",
	appLogs: "outpost_app_logs",
	appStop: "outpost_app_stop",
};

export const OUTPOST_TOOL_NAMES: readonly string[] = Object.values(OUTPOST_METHOD_TO_TOOL);

export function isOutpostToolName(name: string): boolean {
	return name.startsWith("outpost_");
}

export function parseOutpostTarget(raw: unknown): OutpostTargetArg {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new Error("Outpost tools must be called inside withOutpostContext(name, async (outpost) => ...).");
	}
	const r = raw as Record<string, unknown>;
	if (typeof r.outpostId !== "string" || !r.outpostId || typeof r.incarnation !== "string" || !r.incarnation || typeof r.label !== "string" || !r.label) {
		throw new Error("Invalid outpost target binding; use withOutpostContext(name, async (outpost) => ...).");
	}
	return { outpostId: r.outpostId, incarnation: r.incarnation, label: r.label };
}

/** What the tools need of the Runner. */
export type ComputerToolDeps = {
	ownerId: string;
	partitionId: string;
	runtime: RuntimeDb;
	app: App | undefined;
	/** The Relay's bus, made when first needed; a Runner without one cannot reach an Outpost. */
	relay: (() => Promise<RelayBus>) | undefined;
	chatOf(conversationId: number | string): Promise<string | null>;
};

/** What `agent-tools.ts` gives these tools in common with the rest of the agent's tools. */
export type ComputerToolKit = {
	ops: ExternalOperations;
	principalOf(app: App, chat: string | null): Promise<Principal>;
};

/** `path` as a normalized absolute path inside `/workspace`, or null when it is outside or malformed. */
export function filesPath(path: unknown): string | null {
	if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0")) return null;
	const resolved = posix.normalize(path).replace(/\/+$/, "") || "/";
	return resolved === FILES_ROOT || resolved.startsWith(`${FILES_ROOT}/`) ? resolved : null;
}

const PIM_WHERE = `Pim-managed files under ${FILES_ROOT} (durable in Pim, always available with or without an Outpost). Paths outside ${FILES_ROOT} are refused.`;
const OUTPOST_WHERE = `Files on the bound Outpost under ${FILES_ROOT} (device-bound; fails if the Outpost is offline and never falls back to Pim cloud files).`;
const clip = (s: string, n = MAX_RESULT_CHARS) => (s.length > n ? `${s.slice(0, n)}\n[… cut; ${s.length - n} more characters]` : s);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const Ref = Type.Integer({ minimum: 1, description: "The element's number, from the page as browserRead/browserOpen last showed it: 12 for [12 button “Search”]." });
const ClickArgs = Type.Object({ __outpost: OutpostTargetSchema, ref: Ref });
const TypeArgs = Type.Object({ __outpost: OutpostTargetSchema, ref: Ref, text: Type.String({ maxLength: 2_000, description: "What to type. It replaces what the field held. In a list, the option to choose, by its text." }), submit: Type.Optional(Type.Boolean({ description: "Press Enter after typing, which usually sends the form." })) });
const UploadArgs = Type.Object({ __outpost: OutpostTargetSchema, ref: Ref, paths: Type.Array(Type.String({ pattern: "^/workspace/" }), { minItems: 1, maxItems: 10, description: "Files on the Outpost under /workspace, as /workspace/report.pdf." }) });

const DESKTOP_ABOUT = "The bound Outpost's desktop. Use desktopLook() to capture state and screenshot metadata (call image(res.image) to inspect the screenshot), desktopRead() for a window's accessibility tree, and desktopAct() to act in its apps. For web pages use browser methods.";
const NO_DISPLAYD = /no display allocated|displayd is not reachable/;
const sessionOf = (chat: string) => `pim-${chat.replace(/[^\w-]/g, "").slice(0, 24)}`;
const Pid = Type.Integer({ description: "The app's process, as desktopLook or desktopRead shows it." });
const DesktopAct = Type.Object({
	__outpost: OutpostTargetSchema,
	action: Type.Union(["launch_app", "click", "double_click", "right_click", "type_text", "press_key", "hotkey", "scroll", "set_value", "kill_app"].map((a) => Type.Literal(a)), { description: "launch_app: open an app by `name` (or `urls`). click, double_click, right_click: an element, or a point. type_text: type `text`. press_key: one `key`. hotkey: `keys`. scroll: `direction`, `amount`. set_value: `value` into an element. kill_app: force-quit `pid`." }),
	pid: Type.Optional(Pid),
	window_id: Type.Optional(Type.Integer()),
	element_token: Type.Optional(Type.String({ description: "An element from desktopRead: `<snapshot id>:N`." })),
	x: Type.Optional(Type.Number()),
	y: Type.Optional(Type.Number()),
	text: Type.Optional(Type.String({ maxLength: 5_000 })),
	value: Type.Optional(Type.String({ maxLength: 5_000 })),
	key: Type.Optional(Type.String({ maxLength: 50 })),
	keys: Type.Optional(Type.Array(Type.String({ maxLength: 50 }), { minItems: 1, maxItems: 5 })),
	direction: Type.Optional(Type.Union(["up", "down", "left", "right"].map((d) => Type.Literal(d)))),
	amount: Type.Optional(Type.Number()),
	name: Type.Optional(Type.String({ maxLength: 200 })),
	urls: Type.Optional(Type.Array(Type.String({ maxLength: 2_000 }), { maxItems: 10 })),
	foreground: Type.Optional(Type.Boolean()),
});

const ImageFileOutputSchema = Type.Object({
	kind: Type.Literal("image"),
	path: Type.String(),
	bytes: Type.Integer(),
	mimeType: Type.String(),
	image: ImageArtifactRefSchema,
	outpost: Type.Optional(ImageArtifactOutpostSchema),
	note: Type.String(),
});

const FileReadOutputSchema = Type.Union([Type.String(), ImageFileOutputSchema]);

const DesktopCaptureOutputSchema = Type.Object({
	text: Type.String(),
	images: Type.Array(ImageArtifactRefSchema),
	image: Type.Optional(ImageArtifactRefSchema),
	outpost: ImageArtifactOutpostSchema,
});

const BrowserScreenshotOutputSchema = Type.Object({
	path: Type.String(),
	image: ImageArtifactRefSchema,
	outpost: ImageArtifactOutpostSchema,
	note: Type.String(),
});

const FileTransferOutputSchema = Type.Object({
	direction: Type.Union([Type.Literal("to_outpost"), Type.Literal("from_outpost")]),
	sourcePath: Type.String(),
	destinationPath: Type.String(),
	outpost: ImageArtifactOutpostSchema,
	bytes: Type.Integer({ minimum: 0 }),
	sha256: Type.String(),
});

/** What a desktop action does, as the person reads it to decide. */
function summarizeDesktop(a: any, label: string): string {
	const where = a.element_token ? `element ${a.element_token}` : a.x !== undefined ? `(${a.x}, ${a.y})` : "the window";
	const app = a.pid !== undefined ? ` in app ${a.pid}` : "";
	switch (a.action) {
		case "launch_app": return `Open ${a.name ?? a.urls?.join(", ") ?? "an app"} on ${label}`;
		case "type_text": return `Type “${String(a.text ?? "").slice(0, 300)}” on ${label}${app}`;
		case "press_key": return `Press ${a.key ?? "a key"} on ${label}${app}`;
		case "hotkey": return `Press ${(a.keys ?? []).join("+")} on ${label}${app}`;
		case "scroll": return `Scroll ${a.direction ?? ""} on ${label}${app}`;
		case "set_value": return `Set ${where} to “${String(a.value ?? "").slice(0, 300)}” on ${label}${app}`;
		case "kill_app": return `Force-quit app ${a.pid} on ${label}, losing what isn't saved`;
		default: return `${a.action === "click" ? "Click" : a.action === "double_click" ? "Double-click" : "Right-click"} ${where} on ${label}${app}`;
	}
}

type Mcp = { content?: { type: string; text?: string; data?: string; mimeType?: string }[]; structuredContent?: unknown; isError?: boolean };
function mcpParts(r: Mcp): { textParts: string[]; images: { data: string; mimeType: string }[]; isError: boolean } {
	const textParts: string[] = [];
	const images: { data: string; mimeType: string }[] = [];
	for (const part of r.content ?? []) {
		if (part.type === "text" && typeof part.text === "string") textParts.push(clip(part.text));
		else if (part.type === "image") {
			// Checked here, where the part enters a tool result: a driver that answers with a type its
			// bytes are not, or with bytes cut short, must not hand those bytes on toward a model.
			const normalized = normalizeImagePart(part);
			if (normalized.type === "image") images.push({ data: normalized.data, mimeType: normalized.mimeType });
			else textParts.push(normalized.text);
		} else textParts.push(clip(JSON.stringify(part)));
	}
	if (textParts.length === 0 && images.length === 0) {
		textParts.push(r.structuredContent !== undefined ? clip(JSON.stringify(r.structuredContent)) : "(no content)");
	}
	return { textParts, images, isError: r.isError === true };
}

const reason = (error: unknown) => (error instanceof CapabilityUnavailableError ? `${error.message}. Nothing was done.` : error instanceof Error ? error.message : String(error));

export function computerTools(deps: ComputerToolDeps, kit: ComputerToolKit): ToolRegistration[] {
	const { ownerId, partitionId } = deps;
	const owner = OwnerId.parse(ownerId);
	const { ops, principalOf } = kit;
	const tool = (name: string, description: string, parameters: any, execute: (args: any, api: any, context: any) => Promise<Result>, replay: "safe" | "unsafe" = "safe", structuredOutputSchema?: any) =>
		defineTool({
			name,
			description,
			parameters,
			...(structuredOutputSchema ? { structuredOutputSchema } : {}),
			replay,
			execute: async (args: any, api: any, context: any) => {
				try {
					return await execute(args, api, context);
				} catch (error) {
					return text(reason(error), true);
				}
			},
		} as never) as ToolRegistration;

	/** The chat that is asking, and the principal the Authorizer knows it as. */
	const caller = async (api: any) => {
		const app = deps.app;
		if (!app) throw new Error("This Runner has no application database (PIM_APP_DATABASE_URL), so it cannot access files or outposts.");
		const chat = await deps.chatOf(api.conversationId);
		const p = await principalOf(app, chat);
		return { app, chat, p, thread: chat ?? String(api.conversationId) };
	};

	/** Authorizes `p` and acquires the exact bound Outpost pinned to `(outpostId, incarnation)` — fails offline or on stale incarnation, never falls back. */
	const useOutpost = async (api: any, rawTarget: unknown, capability: string) => {
		const target = parseOutpostTarget(rawTarget);
		const c = await caller(api);
		const bus = deps.relay ? await deps.relay().catch(() => null) : null;
		const computer = await c.app.relay.acquireTarget(c.p, { computerId: target.outpostId, incarnation: target.incarnation }, capability, bus);
		const outpost: ImageArtifactOutpost = { id: target.outpostId, label: target.label, incarnation: target.incarnation };
		return { ...c, computer, target, outpost };
	};

	/** The chat's agent has seen (or just written) a Pim file: remembered for `file_changes`. */
	const remember = async (c: { app: App; chat: string | null; space: SpaceWorkspace }, path: string, hash?: string) => {
		if (c.chat) await sawFile(c.app, ownerId, c.chat, c.space, path, hash);
	};
	const forget = async (api: any, path: string) => {
		const { app, chat } = await caller(api);
		if (chat) await app.db.owner(ownerId, (tx) => tx.query("DELETE FROM pim_app.file_seen WHERE chat_id = $1 AND (path = $2 OR path LIKE $3)", [chat, path, `${path.replace(/[%_\\]/g, "\\$&")}/%`])).catch(() => undefined);
	};

	// ---- approvals and once-only effects ----

	type Prepared = { result: Result } | { summary: string };
	type GatedPim = { context?: any; action: string; tool: string; resource?: Record<string, string>; args: Record<string, unknown>; run: () => Promise<{ text: string; isError?: boolean; structuredOutput?: unknown }> };
	type GatedOutpost = { context?: any; action: string; tool: string; resource?: Record<string, string>; args: Record<string, unknown>; prepare?: () => Promise<Prepared>; run: (computer: Computer, outpost: ImageArtifactOutpost) => Promise<{ text: string; isError?: boolean; structuredOutput?: unknown }> };
	const waiting = { output: [{ type: "text", text: "Waiting for a person's approval." }], control: { suspend: true } } as never;

	const gatedPim = async (api: any, g: GatedPim): Promise<Result> => {
		const { app, chat, p } = await caller(api);
		const taskId = String(api.taskId);
		const signal = (await deps.runtime.read<{ payload: { approved?: boolean } }>(ownerId, "SELECT payload FROM pim_runtime.durable_signals WHERE owner_id = $1 AND task_id = $2 AND kind = 'approval' ORDER BY signal_id DESC LIMIT 1", [ownerId, taskId])).rows[0];
		if (signal && signal.payload.approved !== true) return text("A person did not approve this, so it was not done.", true);
		if (!signal) {
			const filed = await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT id FROM pim_app.approvals WHERE tool = $1 AND args->>'taskId' = $2 LIMIT 1", [g.action, taskId])).rows[0]?.id as string | undefined);
			if (filed) return waiting;
			const summary = String(g.args.summary ?? g.tool);
			const gate = await app.approvals.gate(p, { action: g.action, tool: g.tool, resource: g.resource ?? {}, ...(chat ? { chatId: chat } : {}), args: { taskId, callId: api.callId, tool: g.tool, ...g.args, summary }, timeoutMs: 24 * 3600_000, onTimeout: "deny" });
			if (gate.outcome === "waiting") return waiting;
		}
		// Same fail-closed owner guard as gatedOutpost: a codemode-owned nested call whose run
		// ended (or whose state cannot be established) must not act on a late approval.
		if (await ownerRunEnded(api, g.context)) return text("The script that asked for this already ended, so it was not done.", true);
		const operationId = `pimfile:${partitionId}:${taskId}`;
		const op = await ops.begin({ operationId, ownerId: owner, partitionId: PartitionId.parse(partitionId), taskId, toolName: g.tool, capability: "files", idempotencyKey: `pim-${ownerId}-${partitionId}-${taskId}` });
		if (op.state === "completed") {
			const summary = String((op.receipt as any)?.summary ?? "Done.");
			const structuredOutput = (op.receipt as any)?.structuredOutput;
			return { output: [{ type: "text", text: summary }], ...(structuredOutput !== undefined ? { structuredOutput } : {}), ...((op.receipt as any)?.isError === true ? { isError: true } : {}) };
		}
		if (op.state === "failed" || op.state === "cancelled") return text(`It was not done: ${String((op.receipt as any)?.error ?? op.state)}`, true);
		if (op.state !== "pending") return text(`It was started, but what became of it is not known (${op.state}). It was not run again.`, true);
		await ops.transition(ownerId, operationId, "running");
		try {
			const done = await g.run();
			await ops.transition(ownerId, operationId, "completed", { summary: done.text, isError: done.isError === true, ...(done.structuredOutput !== undefined ? { structuredOutput: done.structuredOutput } : {}) });
			await recordResult(app, ownerId, g.action, taskId, done.text);
			return { output: [{ type: "text", text: done.text }], ...(done.structuredOutput !== undefined ? { structuredOutput: done.structuredOutput } : {}), ...(done.isError ? { isError: true } : {}) };
		} catch (error) {
			const message = reason(error);
			await ops.transition(ownerId, operationId, "failed", { error: message });
			await recordResult(app, ownerId, g.action, taskId, message);
			return text(`It failed: ${message}`, true);
		}
	};

	/**
	 * Whether the codemode run that owns this nested call has already ended (decided result,
	 * parked-cancel marker, terminal owner task) or its wall deadline has passed. An approval
	 * granted after that point must not resurrect the action: the nested task resumes on its own
	 * schedule, independent of the outer run's wake, so this is checked at dispatch, last moment.
	 *
	 * Fail-closed for known nested calls: once this call is established as nested with a parent,
	 * any failure to establish the owner's state — a read error, a missing owner task, or a
	 * missing run doc — refuses dispatch (throws, which the tool wrapper surfaces as an error
	 * result before any external operation begins). It never fails open. Genuine standalone
	 * invocations (no durable reader on the api, or no context) have no owner to establish and
	 * proceed; a self read that resolves but is not a nested call likewise proceeds.
	 */
	const ownerRunEnded = async (api: any, context: any): Promise<boolean> => {
		if (context === undefined || typeof api?.getTask !== "function" || typeof api?.snapshot !== "function") return false;
		const read = async (what: string, fn: () => Promise<any>): Promise<any> => {
			try {
				return await fn();
			} catch (error) {
				throw new Error(`Could not verify whether the script that asked for this has ended, so it was not done (${what}: ${reason(error)}).`, { cause: error });
			}
		};
		const self = await read("owning task lookup", () => api.getTask(api.taskId, context));
		const input = self?.input as { kind?: string; parent?: unknown } | undefined;
		if (input?.kind !== "nested" || input.parent === undefined) return false;
		const owner = input.parent;
		const ownerTask = await read("owner task lookup", () => api.getTask(owner, context));
		if ((ownerTask?.state as { status?: string } | undefined)?.status === "terminal") return true;
		const run = await read("owner run lookup", () => api.snapshot(PimCodemodeRunDoc, owner, context));
		// A known nested owner with no codemode run doc: its cancellation/deadline state cannot
		// be established, so dispatch is refused rather than allowed on assumption.
		if (run === undefined) return true;
		if (run.result !== undefined || run.cancelled === true) return true;
		return run.start?.deadline !== undefined && typeof api.now === "function" && api.now() > run.start.deadline;
	};

	const gatedOutpost = async (api: any, rawTarget: unknown, g: GatedOutpost): Promise<Result> => {
		const target = parseOutpostTarget(rawTarget);
		const { app, chat, p } = await caller(api);
		const taskId = String(api.taskId);
		// Verify authorization, live connection, and exact incarnation BEFORE asking a person for approval.
		await useOutpost(api, target, g.tool);
		const signal = (await deps.runtime.read<{ payload: { approved?: boolean } }>(ownerId, "SELECT payload FROM pim_runtime.durable_signals WHERE owner_id = $1 AND task_id = $2 AND kind = 'approval' ORDER BY signal_id DESC LIMIT 1", [ownerId, taskId])).rows[0];
		if (signal && signal.payload.approved !== true) return text("A person did not approve this, so it was not done.", true);
		if (!signal) {
			const filed = await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT id FROM pim_app.approvals WHERE tool = $1 AND args->>'taskId' = $2 LIMIT 1", [g.action, taskId])).rows[0]?.id as string | undefined);
			if (filed) return waiting;
			let summary: string;
			if (g.prepare) {
				const prepared = await g.prepare();
				if ("result" in prepared) return prepared.result;
				summary = prepared.summary;
			} else summary = String(g.args.summary ?? g.tool);
			const gate = await app.approvals.gate(p, {
				action: g.action,
				tool: g.tool,
				resource: { ...(g.resource ?? {}), outpost: target.outpostId },
				...(chat ? { chatId: chat } : {}),
				args: {
					taskId,
					callId: api.callId,
					tool: g.tool,
					outpost: target.label,
					outpostId: target.outpostId,
					outpostIncarnation: target.incarnation,
					...g.args,
					summary,
				},
				timeoutMs: 24 * 3600_000,
				onTimeout: "deny",
			});
			if (gate.outcome === "waiting") return waiting;
		}
		if (await ownerRunEnded(api, g.context)) return text("The script that asked for this already ended, so it was not done.", true);
		// Once-only external operation pinned to this task and immutable Outpost target.
		const operationId = `outpost:${target.outpostId}:${partitionId}:${taskId}`;
		const op = await ops.begin({
			operationId,
			ownerId: owner,
			partitionId: PartitionId.parse(partitionId),
			taskId,
			toolName: g.tool,
			capability: `outpost:${target.outpostId}`,
			idempotencyKey: `pim-${ownerId}-${target.outpostId}-${partitionId}-${taskId}`,
		});
		if (op.state === "completed") {
			const summary = String((op.receipt as any)?.summary ?? "Done.");
			const structuredOutput = (op.receipt as any)?.structuredOutput;
			return { output: [{ type: "text", text: summary }], ...(structuredOutput !== undefined ? { structuredOutput } : {}), ...((op.receipt as any)?.isError === true ? { isError: true } : {}) };
		}
		if (op.state === "failed" || op.state === "cancelled") return text(`It was not done: ${String((op.receipt as any)?.error ?? op.state)}`, true);
		if (op.state !== "pending") return text(`It was started on ${target.label}, but what became of it is not known (${op.state}). It was not run again; check ${target.label} before asking again.`, true);
		await ops.transition(ownerId, operationId, "running");
		let computer: Computer;
		let outpost: ImageArtifactOutpost;
		try {
			const bound = await useOutpost(api, target, g.tool);
			computer = bound.computer;
			outpost = bound.outpost;
		} catch (error) {
			const message = reason(error);
			await ops.transition(ownerId, operationId, "failed", { error: message });
			await recordResult(app, ownerId, g.action, taskId, message);
			return text(message, true);
		}
		try {
			const done = await g.run(computer, outpost);
			await ops.transition(ownerId, operationId, "completed", { summary: done.text, isError: done.isError === true, ...(done.structuredOutput !== undefined ? { structuredOutput: done.structuredOutput } : {}) });
			await recordResult(app, ownerId, g.action, taskId, done.text);
			return { output: [{ type: "text", text: done.text }], ...(done.structuredOutput !== undefined ? { structuredOutput: done.structuredOutput } : {}), ...(done.isError ? { isError: true } : {}) };
		} catch (error) {
			const message = reason(error);
			const status = (error as { status?: number }).status;
			const unsent = error instanceof CapabilityUnavailableError || status === 502 || status === 409 || (error instanceof PimError && !(error instanceof ComputerError));
			await ops.transition(ownerId, operationId, unsent ? "failed" : "needs_reconciliation", { error: message });
			await recordResult(app, ownerId, g.action, taskId, message);
			return text(unsent ? `It failed: ${message}` : `It may or may not have run on ${target.label} (${message}). It was not run again; check ${target.label} before asking again.`, true);
		}
	};

	// ---- shared file helpers ----

	const confined = (...paths: unknown[]) => {
		for (const path of paths) if (path !== undefined && filesPath(path) === null) return text(`${String(path)} is not under ${FILES_ROOT}. Use an absolute path under ${FILES_ROOT}.`, true);
		return null;
	};
	const whereIs = (c: Computer, path: string) => {
		const root = c.info?.root;
		return root ? `${path} is ${posix.join(root, path.slice(FILES_ROOT.length))} on the Outpost, which is $PIM_WORKSPACE${path.slice(FILES_ROOT.length)}.` : `${path} is under $PIM_WORKSPACE${path.slice(FILES_ROOT.length)}.`;
	};
	const conflictOf = (error: unknown): Result | null => (error instanceof WorkspaceConflict ? text(JSON.stringify(error.conflict), true) : null);
	const pimFiles = async (api: any) => {
		const c = await caller(api);
		return { ...c, space: pimWorkspace({ app: c.app }, c.p) };
	};
	const writeFile = async (c: Computer, path: string, data: Uint8Array) => {
		await c.call("mkdir", { path: posix.dirname(path), recursive: true });
		return c.call("write", { path, data: Buffer.from(data).toString("base64") });
	};
	const EXPECTED_HASH = Type.Optional(Type.String({ description: `The sha256 of the file as you last read it, or "absent" to only create a new file. If the file changed since, nothing is written and the result is a conflict.` }));

	async function readFileFromSpace(
		space: SpaceWorkspace,
		path: string,
		offset: number | undefined,
		limit: number | undefined,
		opts: {
			app: App;
			p: Principal;
			sourceTool: string;
			outpost?: ImageArtifactOutpost;
			computer?: Computer;
			onTextRead?: (sha?: string) => Promise<void>;
		},
	): Promise<Result> {
		const stat = await space.stat(path);
		if (stat.isDirectory) return text(`${path} is a folder: list it instead.`, true);
		const { bytes, size } = await space.read(path, 0, MAX_TEXT_READ);
		if (sniffImage(bytes)) {
			if (size > MAX_IMAGE_FILE) {
				return text(
					`${path} is an image of ${size} bytes, more than the ${MAX_IMAGE_FILE} bytes read limit.${opts.computer ? ` To resize it, use outpost.shell: ${whereIs(opts.computer, path)}` : ""}`,
					true,
				);
			}
			const pieces = [Buffer.from(bytes)];
			for (let have = bytes.length; have < size; ) {
				const next = await space.read(path, have, MAX_TEXT_READ);
				if (next.bytes.length === 0) break;
				pieces.push(Buffer.from(next.bytes));
				have += next.bytes.length;
			}
			const whole = Buffer.concat(pieces);
			const artifact = opts.outpost
				? await storeImageArtifact(opts.app, opts.p, { bytes: whole, sourceTool: opts.sourceTool, outpost: opts.outpost })
				: await artifactFromWorkspaceFile(opts.p, { path, bytes: whole, sourceTool: opts.sourceTool });
			const structuredOutput = {
				kind: "image" as const,
				path,
				bytes: whole.length,
				mimeType: artifact.mimeType,
				image: artifact,
				...(opts.outpost ? { outpost: opts.outpost } : {}),
				note: "Image captured as an authorized artifact handle; call image(res.image) to inspect pixels.",
			};
			const summary = `${path} (${whole.length} bytes, ${artifact.mimeType}${opts.outpost ? `, from ${opts.outpost.label}` : ""}). Call image(res.image) to inspect pixels.`;
			return { output: [{ type: "text", text: summary }], structuredOutput };
		}
		if (bytes.subarray(0, 8192).includes(0)) {
			const hint = opts.computer ? `To open it with a program, use outpost.shell: ${whereIs(opts.computer, path)}` : "This is a binary file in Pim-managed files.";
			return text(`${path} is a binary file (${size} bytes), not text. ${hint}`, true);
		}
		const lines = Buffer.from(bytes).toString("utf8").split("\n");
		const from = (offset ?? 1) - 1;
		const shown = lines.slice(from, from + (limit ?? 2000));
		const more = from + shown.length < lines.length ? `\n[${lines.length - from - shown.length} more lines: read on with offset ${from + shown.length + 1}]` : "";
		const cut = size > bytes.length ? `\n[The file is ${size} bytes; only the first ${bytes.length} were read.]` : "";
		await opts.onTextRead?.(stat.sha256 ?? undefined);
		return textStructured(`${clip(shown.join("\n"))}${more}${cut}${stat.sha256 ? `\nsha256 of the whole file: ${stat.sha256}` : ""}`);
	}

	// ---- bidirectional binary transfer helpers (outpost_file_transfer) ----
	//
	// The whole source (at most MAX_TRANSFER_BYTES) is buffered in the Runner and read in bounded
	// chunks through the existing workspace APIs; that buffering is the v1 transport limit. Chunks are
	// MAX_TEXT_READ, as the image read above: a chunk's base64 reply then fits the message bus's
	// default 1 MiB payload as well as a deployment's raised one.
	// No bytes ever enter model-visible args, results or transcripts: the receipt carries only the
	// size and sha256. The source is read as one coherent snapshot — a size change reported by any
	// chunk, a short read, or a before/after stat mismatch (its sha256 where the store reports one,
	// else size and mtime) refuses the transfer before the destination is touched.

	/** A transfer refusal found before anything was written on the destination: the gated call fails without claiming the copy may have run. */
	const refused = (message: string) => new PimError(400, "transfer_refused", message);
	const isAbsent = (error: unknown): boolean => error instanceof Error && /ENOENT|no such file/i.test(error.message);

	/** The file at `path` in `space`, or a refusal: missing, a folder, or over the transfer bound. */
	const statTransferSource = async (space: SpaceWorkspace, path: string) => {
		const stat = await space.stat(path).catch((error: unknown) => {
			if (isAbsent(error)) throw refused(`${path} does not exist there, so nothing was transferred.`);
			throw error;
		});
		if (stat.isDirectory) throw refused(`${path} is a folder, not a file, so nothing was transferred.`);
		if (stat.size > MAX_TRANSFER_BYTES) throw refused(`${path} is ${stat.size} bytes, more than the ${MAX_TRANSFER_BYTES}-byte transfer limit, so nothing was transferred.`);
		return stat;
	};

	/** The whole file at `path` as one coherent snapshot, with its sha256. Anything changing under it refuses the read. */
	const readTransferSource = async (space: SpaceWorkspace, path: string): Promise<{ bytes: Buffer; sha256: string }> => {
		const before = await statTransferSource(space, path);
		const pieces: Buffer[] = [];
		const hash = createHash("sha256");
		for (let offset = 0; offset < before.size;) {
			const chunk = await space.read(path, offset, MAX_TEXT_READ);
			if (chunk.size !== before.size) throw refused(`${path} changed size while it was being read, so nothing was transferred. Read it again.`);
			if (chunk.bytes.length === 0) throw refused(`${path} ended early while it was being read, so nothing was transferred.`);
			pieces.push(Buffer.from(chunk.bytes));
			hash.update(chunk.bytes);
			offset += chunk.bytes.length;
		}
		const bytes = Buffer.concat(pieces);
		const digest = hash.digest("hex");
		const after = await space.stat(path).catch(() => null);
		if (!after || after.isDirectory || after.size !== before.size) throw refused(`${path} changed while it was being read, so nothing was transferred.`);
		if (before.sha256 && digest !== before.sha256) throw refused(`${path} changed while it was being read, so nothing was transferred.`);
		if (after.sha256 && digest !== after.sha256) throw refused(`${path} changed while it was being read, so nothing was transferred.`);
		if (!before.sha256 && !after.sha256 && after.mtimeMs !== before.mtimeMs) throw refused(`${path} changed while it was being read, so nothing was transferred.`);
		return { bytes, sha256: digest };
	};

	type DestState = { exists: boolean; sha256: string | null };
	const statTransferDest = async (space: SpaceWorkspace, path: string): Promise<DestState> => {
		const stat = await space.stat(path).catch((error: unknown) => {
			if (isAbsent(error)) return null;
			throw error;
		});
		if (stat?.isDirectory) throw refused(`${path} is a folder, so nothing was transferred there.`);
		return { exists: stat !== null, sha256: stat?.sha256 ?? null };
	};

	/** Why `expected` will not write at `path` as it now stands, or null when it may. The conditional write itself rechecks under its lock. */
	const destPrecondition = (dest: DestState, path: string, expected: string): string | null => {
		if (expected === "absent") return dest.exists ? `${path} already exists there. Nothing was transferred; pass that file's sha256 as expectedHash to replace exactly that version.` : null;
		if (!dest.exists) return `${path} does not exist there, so there is no version matching expectedHash to replace. Nothing was transferred.`;
		if (dest.sha256 && dest.sha256 !== expected) return `${path} is no longer the version expectedHash names. Nothing was transferred; read it again for its current sha256.`;
		return null;
	};

	/**
	 * Writes `bytes` to the Outpost at `destPath` whole or not at all: chunks are appended to a staging
	 * file beside the destination (each call a bounded frame), then the device's conditional rename
	 * puts it in place only over the version `expected` names. The staging file is removed on refusal.
	 */
	const writeTransferToOutpost = async (computer: Computer, destPath: string, bytes: Buffer, expected: string): Promise<void> => {
		await computer.call("mkdir", { path: posix.dirname(destPath), recursive: true });
		const temp = posix.join(posix.dirname(destPath), `.${posix.basename(destPath)}.pim-transfer-${randomBytes(8).toString("hex")}.tmp`);
		try {
			if (bytes.length === 0) await computer.call("write", { path: temp, data: "", append: true }, DRIVER_CALL_MS);
			for (let offset = 0; offset < bytes.length; offset += MAX_TEXT_READ) await computer.call("write", { path: temp, data: bytes.subarray(offset, offset + MAX_TEXT_READ).toString("base64"), append: true }, DRIVER_CALL_MS);
			await computer.call("write", { path: destPath, from: temp, expectedHash: expected }, DRIVER_CALL_MS);
		} catch (error) {
			await computer.call("rm", { path: temp, force: true }).catch(() => undefined);
			const conflict = (error as { remote?: { conflict?: unknown } })?.remote?.conflict;
			if (conflict) throw new WorkspaceConflict(conflict as never);
			throw error;
		}
	};

	/** After a committed write, the destination must read back as exactly what was sent. A failure here is a plain error: the copy may be in place, unverified. */
	const verifyTransferDest = async (space: SpaceWorkspace, path: string, sha256Expected: string, size: number): Promise<void> => {
		const check = async (): Promise<void> => {
			const stat = await space.stat(path);
			if (stat.isDirectory || stat.size !== size) throw new Error(`it is ${stat.size} bytes, not ${size}`);
			if (stat.sha256) {
				if (stat.sha256 !== sha256Expected) throw new Error("its sha256 does not match the source");
				return;
			}
			// The Outpost reports no hash for a file over 5 MiB: read the copy back and hash it here.
			const back = await readTransferSource(space, path);
			if (back.sha256 !== sha256Expected) throw new Error("its sha256 does not match the source");
		};
		await check().catch((error: unknown) => {
			throw new Error(`The copy reached ${path}, but verifying it failed (${error instanceof Error ? error.message : String(error)}). Check ${path} before relying on it.` );
		});
	};

	// ---- Pim-managed filesystem tools (strictly ObjectWorkspace, zero Outpost fallback) ----

	const tools: ToolRegistration[] = [
		tool(
			"file_read",
			`Read a Pim-managed text file (returns a string) or image file (returns { kind: "image", image: ImageArtifactRef, ... }; pass res.image to image() to inspect pixels). ${PIM_WHERE}`,
			Type.Object({ path: Type.String(), offset: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })) }),
			async (a, api) => {
				const bad = confined(a.path);
				if (bad) return bad;
				const used = await pimFiles(api);
				return readFileFromSpace(used.space, a.path, a.offset, a.limit, {
					app: used.app,
					p: used.p,
					sourceTool: "file_read",
					onTextRead: (hash) => remember(used, a.path, hash),
				});
			},
			"safe",
			FileReadOutputSchema,
		),
		tool("file_list", `List a Pim-managed folder. ${PIM_WHERE}`, Type.Object({ path: Type.Optional(Type.String({ description: `Defaults to ${FILES_ROOT}.` })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })) }), async (a, api) => {
			const path = a.path ?? FILES_ROOT;
			const bad = confined(path);
			if (bad) return bad;
			const { space } = await pimFiles(api);
			const entries = await space.readdir(path, a.limit ?? 500);
			return text(entries.length ? entries.map((e) => `${e.isDirectory ? "dir " : "file"} ${e.name}${e.isDirectory ? "/" : ` (${e.size} bytes)`}`).join("\n") : "(empty)");
		}),
		tool("file_find", `Find Pim-managed files and folders by a glob pattern such as **/*.md. ${PIM_WHERE}`, Type.Object({ pattern: Type.String(), path: Type.Optional(Type.String()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })) }), async (a, api) => {
			const bad = confined(a.path);
			if (bad) return bad;
			const { space } = await pimFiles(api);
			const found = await space.find(a.pattern, a.path ?? FILES_ROOT, a.limit ?? 200);
			return text(found.length ? found.map((f) => f.path + (f.type === "dir" ? "/" : "")).join("\n") : "Nothing matches.");
		}),
		tool("file_search", `Search Pim-managed files for a string or regex. ${PIM_WHERE}`, Type.Object({ query: Type.String({ minLength: 1 }), path: Type.Optional(Type.String()), regex: Type.Optional(Type.Boolean()), ignoreCase: Type.Optional(Type.Boolean()), include: Type.Optional(Type.Array(Type.String())), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })) }), async (a, api) => {
			const bad = confined(a.path);
			if (bad) return bad;
			const { space } = await pimFiles(api);
			const found = await space.grep(a.query, { path: a.path ?? FILES_ROOT, regex: a.regex === true, ignoreCase: a.ignoreCase === true, ...(a.include ? { include: a.include } : {}), limit: a.limit ?? 100 });
			return text(found.length ? clip(found.map((m) => `${m.path}:${m.line}: ${m.text}`).join("\n")) : "Nothing matches.");
		}),
		tool("file_write", `Write a Pim-managed text file, creating its folders and replacing what was there. ${PIM_WHERE}`, Type.Object({ path: Type.String(), content: Type.String({ maxLength: MAX_WRITE }), expectedHash: EXPECTED_HASH }), async (a, api) => {
			const bad = confined(a.path);
			if (bad) return bad;
			if (a.path === FILES_ROOT) return text(`${FILES_ROOT} is a folder.`, true);
			const used = await pimFiles(api);
			try {
				await used.space.write(a.path, Buffer.from(a.content, "utf8"), a.expectedHash || undefined);
			} catch (error) {
				const conflict = conflictOf(error);
				if (conflict) return conflict;
				throw error;
			}
			await remember(used, a.path);
			return text(`Wrote ${a.path} (${Buffer.byteLength(a.content)} bytes).`);
		}),
		tool("file_edit", `Edit a Pim-managed text file: each of \`edits\` replaces text that occurs exactly once. ${PIM_WHERE}`, Type.Object({ path: Type.String(), edits: Type.Array(Type.Object({ oldText: Type.String({ minLength: 1 }), newText: Type.String() }), { minItems: 1 }), expectedHash: EXPECTED_HASH }), async (a, api) => {
			const bad = confined(a.path);
			if (bad) return bad;
			const used = await pimFiles(api);
			const { space } = used;
			const { bytes: read, size } = await space.read(a.path, 0, MAX_READ);
			const bytes = Buffer.from(read);
			if (size > bytes.length) return text(`${a.path} is too large to edit (${size} bytes).`, true);
			let body = bytes.toString("utf8");
			for (const [i, e] of (a.edits as { oldText: string; newText: string }[]).entries()) {
				const at = body.indexOf(e.oldText);
				if (at < 0) return text(`Edit ${i + 1}: the text to replace was not found. Read the file again.`, true);
				if (body.indexOf(e.oldText, at + 1) >= 0) return text(`Edit ${i + 1}: the text to replace occurs more than once; include more around it.`, true);
				body = body.slice(0, at) + e.newText + body.slice(at + e.oldText.length);
			}
			try {
				await space.write(a.path, Buffer.from(body, "utf8"), a.expectedHash || sha256(bytes));
			} catch (error) {
				const conflict = conflictOf(error);
				if (conflict) return conflict;
				throw error;
			}
			await remember(used, a.path);
			return text(`Edited ${a.path}.`);
		}, "unsafe"),
		tool("file_delete", `Delete a Pim-managed file or folder. ${PIM_WHERE}`, Type.Object({ path: Type.String(), recursive: Type.Optional(Type.Boolean()) }), async (a, api, context) => {
			const bad = confined(a.path);
			if (bad) return bad;
			if (a.path === FILES_ROOT) return text(`${FILES_ROOT} itself can't be deleted.`, true);
			return gatedPim(api, {
				context,
				action: "computer:file_delete",
				tool: "file_delete",
				resource: { path: a.path },
				args: { path: a.path, recursive: a.recursive === true, summary: `Delete ${a.path}${a.recursive === true ? " and everything in it" : ""} in Pim files` },
				run: async () => {
					await (await pimFiles(api)).space.delete(a.path, a.recursive === true);
					await forget(api, a.path);
					return { text: `Deleted ${a.path}.` };
				},
			});
		}),
	];

	// ---- Outpost filesystem tools (strictly ComputerWorkspace, zero cloud fallback) ----

	tools.push(
		tool(
			"outpost_file_read",
			`Read a text or image file on the bound Outpost. Image files are stored as authorized artifact handles in Pim storage; pass res.image to image() to inspect pixels. ${OUTPOST_WHERE}`,
			Type.Object({ __outpost: OutpostTargetSchema, path: Type.String(), offset: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })) }),
			async (a, api) => {
				const bad = confined(a.path);
				if (bad) return bad;
				const used = await useOutpost(api, a.__outpost, "outpost_file_read");
				return readFileFromSpace(new ComputerWorkspace(used.computer), a.path, a.offset, a.limit, {
					app: used.app,
					p: used.p,
					sourceTool: "outpost_file_read",
					outpost: used.outpost,
					computer: used.computer,
				});
			},
			"safe",
			FileReadOutputSchema,
		),
		tool("outpost_file_list", `List a folder on the bound Outpost. ${OUTPOST_WHERE}`, Type.Object({ __outpost: OutpostTargetSchema, path: Type.Optional(Type.String({ description: `Defaults to ${FILES_ROOT}.` })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })) }), async (a, api) => {
			const path = a.path ?? FILES_ROOT;
			const bad = confined(path);
			if (bad) return bad;
			const { computer } = await useOutpost(api, a.__outpost, "outpost_file_list");
			const entries = await new ComputerWorkspace(computer).readdir(path, a.limit ?? 500);
			return text(entries.length ? entries.map((e) => `${e.isDirectory ? "dir " : "file"} ${e.name}${e.isDirectory ? "/" : ` (${e.size} bytes)`}`).join("\n") : "(empty)");
		}),
		tool("outpost_file_find", `Find files and folders on the bound Outpost by glob pattern. ${OUTPOST_WHERE}`, Type.Object({ __outpost: OutpostTargetSchema, pattern: Type.String(), path: Type.Optional(Type.String()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })) }), async (a, api) => {
			const bad = confined(a.path);
			if (bad) return bad;
			const { computer } = await useOutpost(api, a.__outpost, "outpost_file_find");
			const found = await new ComputerWorkspace(computer).find(a.pattern, a.path ?? FILES_ROOT, a.limit ?? 200);
			return text(found.length ? found.map((f) => f.path + (f.type === "dir" ? "/" : "")).join("\n") : "Nothing matches.");
		}),
		tool("outpost_file_search", `Search files on the bound Outpost for a string or regex. ${OUTPOST_WHERE}`, Type.Object({ __outpost: OutpostTargetSchema, query: Type.String({ minLength: 1 }), path: Type.Optional(Type.String()), regex: Type.Optional(Type.Boolean()), ignoreCase: Type.Optional(Type.Boolean()), include: Type.Optional(Type.Array(Type.String())), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })) }), async (a, api) => {
			const bad = confined(a.path);
			if (bad) return bad;
			const { computer } = await useOutpost(api, a.__outpost, "outpost_file_search");
			const found = await new ComputerWorkspace(computer).grep(a.query, { path: a.path ?? FILES_ROOT, regex: a.regex === true, ignoreCase: a.ignoreCase === true, ...(a.include ? { include: a.include } : {}), limit: a.limit ?? 100 });
			return text(found.length ? clip(found.map((m) => `${m.path}:${m.line}: ${m.text}`).join("\n")) : "Nothing matches.");
		}),
		tool("outpost_file_write", `Write a text file on the bound Outpost, creating its folders and replacing what was there. ${OUTPOST_WHERE}`, Type.Object({ __outpost: OutpostTargetSchema, path: Type.String(), content: Type.String({ maxLength: MAX_WRITE }), expectedHash: EXPECTED_HASH }), async (a, api) => {
			const bad = confined(a.path);
			if (bad) return bad;
			if (a.path === FILES_ROOT) return text(`${FILES_ROOT} is a folder.`, true);
			const { computer, outpost } = await useOutpost(api, a.__outpost, "outpost_file_write");
			try {
				await new ComputerWorkspace(computer).write(a.path, Buffer.from(a.content, "utf8"), a.expectedHash || undefined);
			} catch (error) {
				const conflict = conflictOf(error);
				if (conflict) return conflict;
				throw error;
			}
			return text(`Wrote ${a.path} on ${outpost.label} (${Buffer.byteLength(a.content)} bytes).`);
		}),
		tool("outpost_file_edit", `Edit a text file on the bound Outpost: each of \`edits\` replaces text that occurs exactly once. ${OUTPOST_WHERE}`, Type.Object({ __outpost: OutpostTargetSchema, path: Type.String(), edits: Type.Array(Type.Object({ oldText: Type.String({ minLength: 1 }), newText: Type.String() }), { minItems: 1 }), expectedHash: EXPECTED_HASH }), async (a, api) => {
			const bad = confined(a.path);
			if (bad) return bad;
			const { computer, outpost } = await useOutpost(api, a.__outpost, "outpost_file_edit");
			const space = new ComputerWorkspace(computer);
			const { bytes: read, size } = await space.read(a.path, 0, MAX_READ);
			const bytes = Buffer.from(read);
			if (size > bytes.length) return text(`${a.path} is too large to edit (${size} bytes).`, true);
			let body = bytes.toString("utf8");
			for (const [i, e] of (a.edits as { oldText: string; newText: string }[]).entries()) {
				const at = body.indexOf(e.oldText);
				if (at < 0) return text(`Edit ${i + 1}: the text to replace was not found. Read the file again.`, true);
				if (body.indexOf(e.oldText, at + 1) >= 0) return text(`Edit ${i + 1}: the text to replace occurs more than once; include more around it.`, true);
				body = body.slice(0, at) + e.newText + body.slice(at + e.oldText.length);
			}
			try {
				await space.write(a.path, Buffer.from(body, "utf8"), a.expectedHash || sha256(bytes));
			} catch (error) {
				const conflict = conflictOf(error);
				if (conflict) return conflict;
				throw error;
			}
			return text(`Edited ${a.path} on ${outpost.label}.`);
		}, "unsafe"),
		tool("outpost_file_delete", `Delete a file or folder on the bound Outpost. ${OUTPOST_WHERE}`, Type.Object({ __outpost: OutpostTargetSchema, path: Type.String(), recursive: Type.Optional(Type.Boolean()) }), async (a, api, context) => {
			const bad = confined(a.path);
			if (bad) return bad;
			if (a.path === FILES_ROOT) return text(`${FILES_ROOT} itself can't be deleted.`, true);
			const target = parseOutpostTarget(a.__outpost);
			return gatedOutpost(api, target, {
				context,
				action: "computer:file_delete",
				tool: "outpost_file_delete",
				resource: { path: a.path },
				args: { path: a.path, recursive: a.recursive === true, summary: `Delete ${a.path}${a.recursive === true ? " and everything in it" : ""} on ${target.label}` },
				run: async (computer, outpost) => {
					await new ComputerWorkspace(computer).delete(a.path, a.recursive === true);
					return { text: `Deleted ${a.path} on ${outpost.label}.` };
				},
			});
		}),
	);

	// ---- Outpost file transfer (binary copy between the two workspaces, either direction) ----

	tools.push(
		tool(
			"outpost_file_transfer",
			`Copy one file, byte for byte, between Pim-managed files and the bound Outpost. direction "to_outpost": sourcePath is the Pim-managed file under ${FILES_ROOT} to copy from, and destinationPath is where the copy goes on the bound Outpost under ${FILES_ROOT}. direction "from_outpost": sourcePath is the file on the bound Outpost to copy from, and destinationPath is where the copy goes in Pim-managed files under ${FILES_ROOT}. Any file type works, including images and other binary files; the bytes themselves never enter the conversation. Files up to ${MAX_TRANSFER_BYTES} bytes. The destination is written only where no file exists (the default), or over exactly the version whose sha256 is given as expectedHash; there is no blind overwrite. ${OUTPOST_WHERE} Asks for approval before copying.`,
			Type.Object({
				__outpost: OutpostTargetSchema,
				direction: Type.Union([Type.Literal("to_outpost"), Type.Literal("from_outpost")], { description: "to_outpost copies from Pim-managed files to the bound Outpost. from_outpost copies from the bound Outpost to Pim-managed files." }),
				sourcePath: Type.String({ pattern: "^/workspace/", description: "Where the copy comes from: with to_outpost, a Pim-managed file under /workspace; with from_outpost, a file on the bound Outpost under /workspace." }),
				destinationPath: Type.String({ pattern: "^/workspace/", description: "Where the copy goes: with to_outpost, a path on the bound Outpost under /workspace; with from_outpost, a Pim-managed path under /workspace." }),
				expectedHash: Type.Optional(Type.String({ description: `The destination precondition: "absent" (the default) writes only where no file exists; or the sha256 of the destination file as last read, to replace exactly that version. Anything else there refuses the copy.` })),
			}),
			async (a, api, context) => {
				const bad = confined(a.sourcePath) ?? confined(a.destinationPath);
				if (bad) return bad;
				if (a.sourcePath === FILES_ROOT || a.destinationPath === FILES_ROOT) return text(`${FILES_ROOT} is a folder. Transfer one file, not the folder.`, true);
				const expected = a.expectedHash ?? "absent";
				if (expected !== "absent" && !/^[a-f0-9]{64}$/.test(expected)) return text(`expectedHash must be "absent" or a sha256 hex digest.`, true);
				const target = parseOutpostTarget(a.__outpost);
				const spaces = async (computer: Computer) => {
					const pim = await pimFiles(api);
					const outSpace = new ComputerWorkspace(computer);
					return a.direction === "to_outpost" ? { pim, srcSpace: pim.space, dstSpace: outSpace } : { pim, srcSpace: outSpace, dstSpace: pim.space };
				};
				return gatedOutpost(api, target, {
					context,
					action: "computer:file_transfer",
					tool: "outpost_file_transfer",
					resource: { path: a.destinationPath },
					args: {
						direction: a.direction,
						sourcePath: a.sourcePath,
						destinationPath: a.destinationPath,
						expectedHash: expected,
						summary: a.direction === "to_outpost" ? `Copy ${a.sourcePath} from Pim files to ${target.label} at ${a.destinationPath}` : `Copy ${a.sourcePath} from ${target.label} to Pim files at ${a.destinationPath}`,
					},
					prepare: async () => {
						try {
							const used = await useOutpost(api, target, "outpost_file_transfer");
							const { srcSpace, dstSpace } = await spaces(used.computer);
							const source = await statTransferSource(srcSpace, a.sourcePath);
							const dest = await statTransferDest(dstSpace, a.destinationPath);
							const blocked = destPrecondition(dest, a.destinationPath, expected);
							if (blocked) return { result: text(blocked, true) };
							const from = a.direction === "to_outpost" ? "Pim files" : target.label;
							const to = a.direction === "to_outpost" ? target.label : "Pim files";
							return { summary: `Copy ${a.sourcePath} (${source.size} bytes) from ${from} to ${to} at ${a.destinationPath}${expected === "absent" ? ", where no file exists yet" : ", replacing the version with the expected sha256"}` };
						} catch (error) {
							return { result: text(reason(error), true) };
						}
					},
					run: async (computer, outpost) => {
						const { pim, srcSpace, dstSpace } = await spaces(computer);
						const { bytes, sha256: digest } = await readTransferSource(srcSpace, a.sourcePath);
						const dest = await statTransferDest(dstSpace, a.destinationPath);
						const blocked = destPrecondition(dest, a.destinationPath, expected);
						if (blocked) return { text: blocked, isError: true };
						try {
							if (a.direction === "to_outpost") await writeTransferToOutpost(computer, a.destinationPath, bytes, expected);
							else await dstSpace.write(a.destinationPath, bytes, expected);
						} catch (error) {
							const conflict = conflictOf(error as Error);
							if (conflict) return { text: String((conflict.output[0] as { text?: string })?.text ?? "conflict"), isError: true };
							throw error;
						}
						await verifyTransferDest(dstSpace, a.destinationPath, digest, bytes.length);
						if (a.direction === "from_outpost") await remember(pim, a.destinationPath, digest);
						const receipt = {
							direction: a.direction,
							sourcePath: a.sourcePath,
							destinationPath: a.destinationPath,
							outpost,
							bytes: bytes.length,
							sha256: digest,
						};
						const from = a.direction === "to_outpost" ? "Pim files" : outpost.label;
						const to = a.direction === "to_outpost" ? outpost.label : "Pim files";
						return { text: `Copied ${a.sourcePath} from ${from} to ${to} at ${a.destinationPath} (${bytes.length} bytes, sha256 ${digest}).`, structuredOutput: receipt };
					},
				});
			},
			"safe",
			FileTransferOutputSchema,
		),
	);

	// ---- Outpost shell ----

	tools.push(
		tool(
			"outpost_shell",
			`Run a command on the bound Outpost, in a bash login shell, as the user pim-computer runs as there. ${FILES_ROOT} exists only for the file tools: in the shell it is a real folder elsewhere, $PIM_WORKSPACE, where the shell starts. The pim command opens static computer apps and documents; run pim --help.`,
			Type.Object({ __outpost: OutpostTargetSchema, command: Type.String({ minLength: 1 }), cwd: Type.Optional(Type.String({ description: `A folder under ${FILES_ROOT}.` })), timeout_seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_COMMAND_MS / 1000 })) }),
			async (a, api, context) => {
				const bad = confined(a.cwd);
				if (bad) return bad;
				const target = parseOutpostTarget(a.__outpost);
				const timeoutMs = Math.min((a.timeout_seconds ?? DEFAULT_COMMAND_MS / 1000) * 1000, MAX_COMMAND_MS);
				const thread = (await deps.chatOf(api.conversationId)) ?? String(api.conversationId);
				return gatedOutpost(api, target, {
					context,
					action: "computer:shell",
					tool: "outpost_shell",
					args: { command: String(a.command).slice(0, 4000), ...(a.cwd ? { cwd: a.cwd } : {}), summary: `Run a command on ${target.label}` },
					run: async (c, outpost) => {
						const r = await c.call<{ exitCode: number | null; signal: string | null; stdout: string; stderr: string; timedOut?: boolean; cwd?: string }>(
							"exec",
							{ command: a.command, callId: String(api.callId), controlPrelude: PIM_CLI_SHELL, timeoutMs, maxBytes: COMMAND_OUTPUT_BYTES, thread, ...(a.cwd ? { cwd: a.cwd } : {}) },
							timeoutMs + 15_000,
						);
						const request = computerCliRequest(r.stdout, r.exitCode);
						if (request) {
							// The control request carries no identity. Its authority is the original shell invocation on this exact Outpost.
							const { app, p, chat } = await caller(api);
							const pinned = { computerId: outpost.id, ...(outpost.incarnation ? { incarnation: outpost.incarnation } : {}) };
							try {
								let result: unknown;
								if (request.operation === "file-list") {
									result = await app.relay.call(p, "files", "static_list", { root: request.path, path: "" }, undefined, pinned);
								} else if (request.operation === "file-read") {
									const file = await app.relay.call<{ data: string; revision: string }>(p, "files", "static_read", { root: posix.dirname(request.path), path: posix.basename(request.path) }, undefined, pinned);
									result = { text: Buffer.from(file.data, "base64").toString("utf8"), revision: file.revision };
								} else if (request.operation === "file-write") {
									result = await app.relay.call(p, "files", "static_write", { root: posix.dirname(request.path), path: posix.basename(request.path), text: request.text, expectedRevision: request.expectedRevision }, undefined, pinned);
								} else if (request.operation === "skills-list") {
									result = await app.relay.call(p, "files", "skills_status", {}, SKILLS_CALL_MS, pinned);
								} else if (request.operation === "skills-sync") {
									result = await app.relay.call(p, "files", "skills_sync", {}, SKILLS_CALL_MS, pinned);
								} else if (request.operation === "skills-reset") {
									result = await app.relay.call(p, "files", "skills_reset", { name: request.name }, SKILLS_CALL_MS, pinned);
								} else if (request.operation === "list") result = { apps: await app.computerApps.list(p) };
								else if (request.operation === "inspect") result = await app.computerApps.inspect(p, request.root);
								else {
									const existing = request.document ? (await app.computerApps.list(p)).find((item) => item.root === request.root) : undefined;
									if (request.document && !existing?.documentRoot) throw new Error("Configure the app's document root first: pim app open PATH --data-root DOCUMENT_DIRECTORY");
									const opened = await app.computerApps.open(p, {
										root: request.root,
										...(request.documentRoot ? { documentRoot: request.documentRoot } : existing?.documentRoot ? { documentRoot: existing.documentRoot } : {}),
										...(request.document ? { document: request.document } : {}),
									});
									result = opened;
									app.notices.publish(p.ownerId, PIMOS_OPEN, { ...(chat ? { chatId: chat } : {}), target: { kind: "computer-app", appId: opened.id, ...(request.document ? { document: request.document } : {}) } });
								}
								return { text: JSON.stringify({ ok: true, exitCode: 0, result }) };
							} catch (error) {
								const code = (error as { remote?: { code?: string } }).remote?.code ?? (error as { code?: string }).code ?? "request_failed";
								return { text: JSON.stringify({ ok: false, exitCode: code === "approval_required" ? 75 : 1, code, error: reason(error), ...(code === "approval_required" ? { pending: true } : {}) }), isError: true };
							}
						}
						const status = r.timedOut ? `Stopped after ${timeoutMs / 1000} seconds` : r.exitCode === null ? `Ended by ${r.signal ?? "a signal"}` : `Exit code ${r.exitCode}`;
						const parts = [status, `Directory: ${r.cwd ?? a.cwd ?? c.info?.root ?? "$PIM_WORKSPACE"}`];
						if (r.stdout) parts.push(`stdout:\n${r.stdout}`);
						if (r.stderr) parts.push(`stderr:\n${r.stderr}`);
						if (!r.stdout && !r.stderr) parts.push("(no output)");
						if (r.exitCode !== 0 && String(a.command).includes(FILES_ROOT)) parts.push(`Note: ${FILES_ROOT} is not a folder in the shell. The files' folder is ${c.info?.root ?? "$PIM_WORKSPACE"} here: use it, or relative paths.`);
						return { text: parts.join("\n") };
					},
				});
			},
		),
	);

	// ---- Outpost desktop ----

	const callDriver = async (c: Computer, toolName: string, args: Record<string, unknown>, thread: string): Promise<Mcp> => {
		const arguments_ = { ...args, session: sessionOf(thread) };
		try {
			return await c.call<Mcp>("driver", { tool: toolName, arguments: arguments_, thread }, DRIVER_CALL_MS);
		} catch (error) {
			if (!NO_DISPLAYD.test(error instanceof Error ? error.message : String(error))) throw error;
			return c.call<Mcp>("driver", { tool: toolName, arguments: arguments_ }, DRIVER_CALL_MS);
		}
	};

	const toDesktopResult = async (app: App, p: Principal, outpost: ImageArtifactOutpost, sourceTool: string, raw: Mcp): Promise<Result> => {
		const parsed = mcpParts(raw);
		const refs: ImageArtifactRef[] = [];
		for (const img of parsed.images) {
			try {
				const bytes = new Uint8Array(Buffer.from(img.data, "base64"));
				refs.push(await storeImageArtifact(app, p, { bytes, sourceTool, outpost }));
			} catch {
				// Skip invalid image bytes while keeping text metadata.
			}
		}
		const textOut = parsed.textParts.join("\n");
		const structuredOutput = {
			text: textOut,
			images: refs,
			...(refs[0] ? { image: refs[0] } : {}),
			outpost,
		};
		const note = refs.length > 0 ? `${textOut ? `${textOut}\n` : ""}[${refs.length} screenshot artifact${refs.length === 1 ? "" : "s"} captured from ${outpost.label}; call image(res.image) to inspect pixels]` : textOut || "(no content)";
		return { output: [{ type: "text", text: note }], structuredOutput, ...(parsed.isError ? { isError: true } : {}) };
	};

	tools.push(
		tool(
			"outpost_desktop_look",
			`Capture the bound Outpost's desktop state and screenshot metadata (call image(res.image) to inspect the screenshot pixels). ${DESKTOP_ABOUT}`,
			Type.Object({ __outpost: OutpostTargetSchema }),
			async (a, api) => {
				const { app, p, computer, thread, outpost } = await useOutpost(api, a.__outpost, "desktop");
				const raw = await callDriver(computer, "get_desktop_state", {}, thread);
				return toDesktopResult(app, p, outpost, "outpost_desktop_look", raw);
			},
			"safe",
			DesktopCaptureOutputSchema,
		),
		tool(
			"outpost_desktop_read",
			"Read a window of an app on the bound Outpost: its elements from the accessibility tree, each numbered [N], with the snapshot id their element_token starts with. Give a `query` to list only matching elements. Without a pid, lists the running apps.",
			Type.Object({ __outpost: OutpostTargetSchema, pid: Type.Optional(Pid), window_id: Type.Optional(Type.Integer()), query: Type.Optional(Type.String()) }),
			async (a, api) => {
				const { computer, thread } = await useOutpost(api, a.__outpost, "desktop");
				const { __outpost: _o, ...rest } = a;
				const raw = await callDriver(computer, rest.pid === undefined ? "list_apps" : "get_window_state", rest.pid === undefined ? {} : rest, thread);
				const parsed = mcpParts(raw);
				return text(parsed.textParts.join("\n") || "(no content)", parsed.isError);
			},
		),
		tool(
			"outpost_desktop_act",
			`Act in an app on the bound Outpost's desktop: open apps, click, type, press keys, scroll. ${DESKTOP_ABOUT}`,
			DesktopAct,
			async (a, api, context) => {
				const target = parseOutpostTarget(a.__outpost);
				const { __outpost: _o, action, foreground, ...rest } = a;
				const { app, p, thread } = await caller(api);
				return gatedOutpost(api, target, {
					context,
					action: "computer:desktop",
					tool: "outpost_desktop_act",
					args: { action, summary: summarizeDesktop(a, target.label) },
					run: async (c, outpost) => {
						const raw = await callDriver(c, action, { ...rest, ...(foreground !== undefined ? { delivery_mode: foreground ? "foreground" : "background" } : {}) }, thread);
						const done = await toDesktopResult(app, p, outpost, "outpost_desktop_act", raw);
						const summary = done.output.map((part) => (part.type === "text" ? part.text : "")).join("\n");
						return { text: summary, isError: done.isError === true, structuredOutput: done.structuredOutput };
					},
				});
			},
			"safe",
			DesktopCaptureOutputSchema,
		),
	);

	// ---- Outpost browser (isolated per (outpostId, incarnation), evicting stale incarnations) ----

	type BrowserSession = {
		readonly outpostId: string;
		readonly incarnation: string;
		computer: Computer;
		root: string;
		sharedBrowser: boolean;
		readonly meta: Map<string, string>;
		readonly agents: Map<string, string>;
		readonly asBrowser: BrowserComputer;
		readonly browser: PimBrowser;
	};
	const browserSessions = new Map<string, BrowserSession>();

	const getBrowserSession = (computer: Computer, outpost: ImageArtifactOutpost): BrowserSession => {
		const inc = outpost.incarnation ?? computer.incarnation ?? "live";
		const key = `${outpost.id}\0${inc}`;
		const existing = browserSessions.get(key);
		if (existing) {
			existing.computer = computer;
			if (computer.info?.root) existing.root = computer.info.root;
			return existing;
		}
		// Evict any prior-incarnation browser session for the same Outpost so reconnect/reopen never reuses stale state.
		for (const [k, prev] of [...browserSessions.entries()]) {
			if (prev.outpostId === outpost.id && k !== key) browserSessions.delete(k);
		}
		const meta = new Map<string, string>([["browser_next_ref", String(Math.floor(Date.now() / 1000))]]);
		const agents = new Map<string, string>();
		const session: BrowserSession = {
			outpostId: outpost.id,
			incarnation: inc,
			computer,
			root: computer.info?.root ?? "",
			sharedBrowser: false,
			meta,
			agents,
			asBrowser: null as never,
			browser: null as never,
		};
		const scoped = (thread: string) => ({ thread, agent: agents.get(thread) ?? thread });
		const perThread = async <T>(thread: string | undefined, run: (thread: string | undefined) => Promise<T>): Promise<T> => {
			if (!thread || session.sharedBrowser) return run(undefined);
			try {
				return await run(thread);
			} catch (error) {
				if (!NO_DISPLAYD.test(error instanceof Error ? error.message : String(error))) throw error;
				session.sharedBrowser = true;
				return run(undefined);
			}
		};
		const asBrowser: BrowserComputer = {
			assertControl: async (thread) => {
				await perThread(thread, (t) =>
					session.computer.call("browser_assert_control", t ? scoped(t) : {}).catch((error) => {
						if (!/ENOSYS|doesn.t know the call/.test(String(error))) throw error;
					}),
				);
			},
			paired: () => true,
			status: () => ({ state: "online" }),
			browserStatus: (thread) => perThread(thread, (t) => session.computer.call("browser_status", t ? scoped(t) : {})),
			stopBrowser: async (thread) => void (await session.computer.call("browser_stop", thread ? scoped(thread) : {}).catch(() => undefined)),
			fs: { mkdir: async (path, options) => void (await session.computer.call("mkdir", { path, recursive: options.recursive })) },
			localPath: async (path, directory = false) => {
				const resolved = await session.computer.call<{ path: string }>("browser_path", { path, directory }).catch((error) => {
					if (!/ENOSYS|doesn.t know the call/.test(String(error))) throw error;
					return null;
				});
				if (resolved) return resolved.path;
				const stat = await session.computer.call<{ isFile: boolean; isDirectory: boolean }>("stat", { path });
				if (directory ? !stat.isDirectory : !stat.isFile) throw new Error("The browser bridge requires a regular file for uploads or a directory for downloads");
				const rest = posix.relative(FILES_ROOT, posix.resolve(path));
				if (rest === "") return session.root;
				const sep = session.root.includes("\\") ? "\\" : "/";
				return `${session.root.replace(/[\\/]$/, "")}${sep}${rest.split("/").join(sep)}`;
			},
			connectBrowser: async (thread) => {
				const comp = session.computer;
				const transport: BrowserTransport = { send: () => {}, close: () => {} };
				const link = await perThread(thread, (t) => comp.openBrowser((data) => (data === null ? transport.onclose?.() : transport.onmessage?.(data)), t, t ? (agents.get(t) ?? t) : undefined));
				if (link.context) transport.context = link.context;
				if (link.note) transport.note = link.note;
				transport.send = (message) => link.send(message);
				transport.close = () => link.close();
				return transport;
			},
		};
		(session as { asBrowser: BrowserComputer }).asBrowser = asBrowser;
		(session as { browser: PimBrowser }).browser = new PimBrowser(asBrowser, {
			get: (k) => meta.get(k) ?? null,
			set: (k, value) => void (value === null ? meta.delete(k) : meta.set(k, value)),
		});
		browserSessions.set(key, session);
		return session;
	};

	const browse = async <T>(api: any, rawTarget: unknown, run: (ctx: { app: App; p: Principal; chat: string; computer: Computer; outpost: ImageArtifactOutpost; session: BrowserSession }) => Promise<T>): Promise<T> => {
		const { app, p, computer, thread, outpost } = await useOutpost(api, rawTarget, "browser");
		if (!computer.info?.browser) throw new Error(`Outpost ${outpost.label} has no Chrome or Chromium, so there is no browser.`);
		const session = getBrowserSession(computer, outpost);
		if (!session.agents.has(thread)) {
			const self = (await rosterOf(deps.runtime, ownerId, thread).catch(() => null))?.self ?? thread;
			session.agents.set(thread, self);
		}
		return run({ app, p, chat: thread, computer, outpost, session });
	};
	const NOT_FOUND = (ref: number) => text(`There is no [${ref}] on the page now. Read the page again with browserRead and use a number it shows.`, true);
	const submitting = (
		api: any,
		rawTarget: unknown,
		action: string,
		args: Record<string, unknown>,
		prepare: (ctx: { chat: string; session: BrowserSession; outpost: ImageArtifactOutpost }) => Promise<Prepared>,
		run: (ctx: { chat: string; session: BrowserSession; outpost: ImageArtifactOutpost }) => Promise<string>,
		context?: any,
	) =>
		gatedOutpost(api, rawTarget, {
			context,
			action: "computer:browser_submit",
			tool: action,
			resource: { tool: action },
			args,
			prepare: () =>
				browse(api, rawTarget, async ({ chat, session, outpost }) => {
					await session.asBrowser.assertControl?.(chat);
					return prepare({ chat, session, outpost });
				}),
			run: async () => browse(api, rawTarget, async ({ chat, session, outpost }) => ({ text: await run({ chat, session, outpost }) })),
		});

	tools.push(
		tool(
			"outpost_browser_open",
			"Open a web page in the bound Outpost's browser and read it: its text, with clickable/editable elements numbered like [12 link “Prices”].",
			Type.Object({ __outpost: OutpostTargetSchema, url: Type.String({ pattern: "^(https?://|data:text/html)" }) }),
			async (a, api) => text(describePage(await browse(api, a.__outpost, ({ chat, session }) => session.browser.visit(chat, a.url)))),
		),
		tool("outpost_browser_read", "Read the page your browser window on the bound Outpost shows now.", Type.Object({ __outpost: OutpostTargetSchema }), async (a, api) => {
			const view = await browse(api, a.__outpost, ({ chat, session }) => session.browser.read(chat));
			return view ? text(describePage(view)) : text("Your window is closed. Open a page with browserOpen.", true);
		}),
		tool("outpost_browser_hover", "Point at an element on the bound Outpost browser page by its number, then read the page.", Type.Object({ __outpost: OutpostTargetSchema, ref: Ref }), async (a, api) =>
			text(describePage(await browse(api, a.__outpost, ({ chat, session }) => session.browser.hover(chat, a.ref)))),
		),
		tool(
			"outpost_browser_dialog",
			"Answer an alert/confirm/prompt dialog on the bound Outpost browser page, then read the page.",
			Type.Object({ __outpost: OutpostTargetSchema, accept: Type.Boolean(), text: Type.Optional(Type.String({ maxLength: 2_000 })) }),
			async (a, api) => text(describePage(await browse(api, a.__outpost, ({ chat, session }) => session.browser.answerDialog(chat, a.accept, a.text)))),
		),
		tool(
			"outpost_browser_screenshot",
			"Capture a PNG screenshot of the bound Outpost browser page, save it on the Outpost, and return an authorized image artifact handle (call image(res.image) to inspect pixels).",
			Type.Object({ __outpost: OutpostTargetSchema, path: Type.Optional(Type.String({ description: `Where to save the PNG on the Outpost, under ${FILES_ROOT}. Defaults to ${FILES_ROOT}/screenshots/, named by the time.` })) }),
			async (a, api) => {
				const bad = confined(a.path);
				if (bad) return bad;
				return browse(api, a.__outpost, async ({ app, p, chat, computer, outpost, session }) => {
					const png = await session.browser.screenshot(chat);
					if (!png) return text("Your window is closed. Open a page with browserOpen.", true);
					const path = a.path ?? `${FILES_ROOT}/screenshots/${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
					await writeFile(computer, path, png);
					const artifact = await storeImageArtifact(app, p, { bytes: png, sourceTool: "outpost_browser_screenshot", outpost });
					const structuredOutput = {
						path,
						image: artifact,
						outpost,
						note: `Saved to ${path} on ${outpost.label}. Call image(res.image) to inspect pixels.`,
					};
					return { output: [{ type: "text", text: structuredOutput.note }], structuredOutput };
				});
			},
			"safe",
			BrowserScreenshotOutputSchema,
		),
		tool("outpost_browser_close", "Close your browser window on the bound Outpost.", Type.Object({ __outpost: OutpostTargetSchema }), async (a, api) => (await browse(api, a.__outpost, ({ chat, session }) => session.browser.close(chat)), text("Your window is closed."))),
		tool("outpost_browser_click", "Click a link, button or other element on the bound Outpost browser page by its number, and read the page.", ClickArgs, (a, api, context) =>
			submitting(
				api,
				a.__outpost,
				"outpost_browser_click",
				{ ref: a.ref },
				async ({ chat, session, outpost }) => {
					const element = await session.browser.describe(chat, a.ref);
					if (!element) return { result: NOT_FOUND(a.ref) };
					if (!element.submits) return { result: text(describePage(await session.browser.click(chat, a.ref))) };
					return { summary: `On ${element.host} (${outpost.label}), click ${element.label}` };
				},
				async ({ chat, session }) => describePage(await session.browser.click(chat, a.ref)),
				context,
			),
		),
		tool("outpost_browser_type", "Type into a field on the bound Outpost browser page by its number, and press Enter if `submit`.", TypeArgs, (a, api, context) =>
			submitting(
				api,
				a.__outpost,
				"outpost_browser_type",
				{ ref: a.ref, text: a.text, submit: a.submit === true },
				async ({ chat, session, outpost }) => {
					const element = await session.browser.describe(chat, a.ref);
					if (!element) return { result: NOT_FOUND(a.ref) };
					if (!a.submit || element.enterLoads) return { result: text(describePage(await session.browser.type(chat, a.ref, a.text, a.submit === true))) };
					return { summary: element.role === "list" ? `On ${element.host} (${outpost.label}), choose “${a.text}” in ${element.label} and press Enter` : `On ${element.host} (${outpost.label}), type “${a.text}” into ${element.label} and press Enter` };
				},
				async ({ chat, session }) => describePage(await session.browser.type(chat, a.ref, a.text, a.submit === true)),
				context,
			),
		),
		tool("outpost_browser_upload", "Upload files from the bound Outpost under /workspace to a file field on the page by its number.", UploadArgs, async (a, api, context) => {
			const bad = confined(...a.paths);
			if (bad) return bad;
			return submitting(
				api,
				a.__outpost,
				"outpost_browser_upload",
				{ ref: a.ref, paths: a.paths },
				async ({ chat, session, outpost }) => {
					const element = await session.browser.describe(chat, a.ref);
					if (!element) return { result: NOT_FOUND(a.ref) };
					return { summary: `On ${element.host} (${outpost.label}), upload ${a.paths.map((item: string) => item.slice(item.lastIndexOf("/") + 1)).join(", ")} with ${element.label}` };
				},
				async ({ chat, session }) => {
					const files = await Promise.all((a.paths as string[]).map((item) => session.asBrowser.localPath(item)));
					return describePage(await session.browser.upload(chat, a.ref, files));
				},
				context,
			);
		}),
	);

	// Apps with a backend (`./hosted-tools.ts`).
	tools.push(...(hostedTools({ root: FILES_ROOT, outpostTargetSchema: OutpostTargetSchema, tool, useOutpost, gatedOutpost, caller, confined } as never) as ToolRegistration[]));
	return tools;
}
