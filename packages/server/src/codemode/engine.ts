/**
 * Pim's durable codemode engine: runs model-written JavaScript in the codemode sandbox (sandboxd,
 * the Rust psychoscript sidecar reached through `./sandboxd-client.ts`) with deterministic journal replay,
 * server-enforced compute/fanout/journal/output/image budgets, scoped Outpost binding (`withOutpostContext`),
 * and explicit opt-in image emission (`image()` accepting data URLs, image blocks, and authorized Pim image
 * artifact handles). The sandbox itself is injected (`PimCodemodeExtensionOptions.sandbox`); this module
 * owns only what runs around it.
 */
import type { Context } from "@earendil-works/chord/context";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import { toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations";
import type { CodemodeHostCall, CodemodeOutcome, CodemodeResult, CodemodeRun, CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import { CODEMODE_SOURCE_GRAMMAR, parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import { defineDoc, defineExtension, defineTool, type Extension, type JsonObject, LiveDoc, NestedCallDoc, section, type TaskId, type ToolExecutionApi, type ToolExecutionResult, type ToolPark, type ToolRegistration } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME, CodemodeStoreDoc } from "@earendil-works/pi-durable/codemode";
import { Type } from "typebox";
import type { App } from "@pim/app/app";
import type { RelayBus } from "@pim/app/relay";
import type { Principal } from "@pim/contracts/identity";
import { normalizeImagePart } from "@pim/shared/image";
import { isOutpostToolName, OUTPOST_METHOD_TO_TOOL, OUTPOST_TARGET_KEY } from "../computer-tools.ts";
import { type ImageArtifactRef, isImageArtifactRef, resolveAuthorizedImageArtifact } from "../image-artifacts.ts";
import { fitImage } from "../message-images.ts";
import { declaredNamespaces, DEFAULT_PIM_CODEMODE_INLINE_BUDGET, namespacesOf, pimCodemodeDescription, pimCodemodeSection, pimToolSample } from "./describe.ts";
import { INTERNAL_EMIT_IMAGE, INTERNAL_OUTPOST_CALL, INTERNAL_RESOLVE_OUTPOST, PUBLIC_LIST_OUTPOSTS, wrapCodemodeScript, WRAPPER_HASH } from "./wrapper.ts";
import { type CodemodeDeclaredTool as DeclaredTool, PimCodemodeRunDoc, type CodemodeStart as Start } from "./run-doc.ts";

export { PimCodemodeRunDoc } from "./run-doc.ts";

/** Bumped whenever start data, wrapper, or result mapping changes so pre-upgrade in-flight runs never diverge silently. */
export const PIM_CODEMODE_VERSION = 4;

export const DEFAULT_CODEMODE_MEMORY_BYTES = 128 * 1024 * 1024;
export const DEFAULT_MAX_ACTIVE_CPU_MS = 30_000;
export const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_MAX_TOOL_CALLS = 100;
export const DEFAULT_MAX_CONCURRENT_TOOL_CALLS = 16;
export const DEFAULT_MAX_JOURNAL_ENTRIES = 250;
export const DEFAULT_MAX_JOURNAL_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_OUTPUT_TOKENS = 10_000;
export const DEFAULT_MAX_OUTPUT_TOKENS_CEILING = 20_000;
export const DEFAULT_MAX_IMAGES = 8;

export type PimCodemodeLimits = {
	readonly maxActiveCpuMs?: number;
	readonly startupTimeoutMs?: number;
	readonly maxTimeoutMs?: number;
	readonly maxToolCalls?: number;
	readonly maxConcurrentToolCalls?: number;
	readonly maxJournalEntries?: number;
	readonly maxJournalBytes?: number;
	readonly maxOutputTokens?: number;
	readonly maxOutputTokensCeiling?: number;
	readonly maxImages?: number;
};

type ResolvedLimits = Required<PimCodemodeLimits>;

function resolveLimits(limits?: PimCodemodeLimits): ResolvedLimits {
	return {
		maxActiveCpuMs: limits?.maxActiveCpuMs ?? DEFAULT_MAX_ACTIVE_CPU_MS,
		startupTimeoutMs: limits?.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
		maxTimeoutMs: limits?.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS,
		maxToolCalls: limits?.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS,
		maxConcurrentToolCalls: limits?.maxConcurrentToolCalls ?? DEFAULT_MAX_CONCURRENT_TOOL_CALLS,
		maxJournalEntries: limits?.maxJournalEntries ?? DEFAULT_MAX_JOURNAL_ENTRIES,
		maxJournalBytes: limits?.maxJournalBytes ?? DEFAULT_MAX_JOURNAL_BYTES,
		maxOutputTokens: limits?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
		maxOutputTokensCeiling: limits?.maxOutputTokensCeiling ?? DEFAULT_MAX_OUTPUT_TOKENS_CEILING,
		maxImages: limits?.maxImages ?? DEFAULT_MAX_IMAGES,
	};
}

type JournalEntry = {
	id: number;
	at: number;
	issuedAfter?: number;
	global?: { name: string; args?: JsonValue; outcome: JsonObject };
};

type JournalState = {
	entries: JournalEntry[];
	firstIssued?: number;
};

export const PimCodemodeJournalDoc = defineDoc<JournalState>({
	kind: "pi.codemode.journal",
	version: 1,
	scope: "task",
	initial: () => ({ entries: [] }),
	checkpointWhen: () => false,
});

export type PimCodemodeNestedCall = {
	id: number;
	name: string;
	args: string;
	status: "running" | "ok" | "error" | "cancelled";
	durationMs?: number;
	error?: string;
	outpost?: { id: string; label: string };
};

export type PimCodemodeToolDetails = {
	calls: PimCodemodeNestedCall[];
	fullOutputPath?: string;
};

export type PimCodemodeExtensionOptions = {
	readonly sandbox: CodemodeSandboxBase;
	readonly inlineBudget?: number;
	readonly limits?: PimCodemodeLimits;
	readonly app?: App | undefined;
	readonly relay?: (() => Promise<RelayBus>) | undefined;
	readonly ownerId: string;
	readonly chatOf: (conversationId: number | string) => Promise<string | null>;
	readonly principalOf: (app: App, chat: string | null) => Promise<Principal>;
};

const ARGS_PREVIEW_CHARS = 200;
const ERROR_PREVIEW_CHARS = 500;
const MAX_TRUNCATION_EXAMPLES = 5;
const MAX_TRUNCATION_MESSAGE_CHARS = 2048;
const OUTPUT_LIMITS = { maxBytes: 4 * 1024 * 1024, maxLines: 100_000 };
const LINE_MARGIN = 100;
const CHARS_PER_TOKEN = 4;
const DISCOVERY_GLOBALS = ["searchTools", "describeTool", "describeNamespace"];
const DEFAULT_SEARCH_LIMIT = 8;
const IMAGE_EXTENSIONS: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
};
const BASE64_DATA_URL_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{512,}/gi;

const codemodeSchema = Type.Object(
	{
		code: Type.String({ description: "Raw JavaScript source." }),
	},
	{ additionalProperties: true },
);

function cut(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function errorResult(message: string): ToolExecutionResult {
	return { output: [{ type: "text", text: message }], isError: true };
}

/** Prevents top-level return / text() from dumping giant base64 strings into model context unexpectedly. */
function sanitizeInlineBase64Text(value: string): string {
	return value.replace(BASE64_DATA_URL_RE, (match) => `[base64 image data (${match.length} chars) omitted — pass to image() to inspect]`);
}

function sanitizeReturnValue(value: unknown, depth = 0): unknown {
	if (depth > 10 || value === null || value === undefined) return value;
	if (typeof value === "string") return sanitizeInlineBase64Text(value);
	if (Array.isArray(value)) return value.map((item) => sanitizeReturnValue(item, depth + 1));
	if (typeof value === "object") {
		const rec = value as Record<string, unknown>;
		if (rec.type === "image" && typeof rec.data === "string" && rec.data.length >= 256) {
			return { type: "image", mimeType: rec.mimeType, omitted: true, note: "Raw image pixels omitted from return value; call image(block) to display." };
		}
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(rec)) out[k] = sanitizeReturnValue(v, depth + 1);
		return out;
	}
	return value;
}

function valueText(value: unknown): string {
	const safe = sanitizeReturnValue(value);
	if (typeof safe === "string") return safe;
	return JSON.stringify(safe) ?? String(safe);
}

/** Deterministic token-overlap scorer for `searchTools()`. */
function rankTools(query: string, docs: readonly { name: string; text: string; namespaceText: string }[], limit: number): string[] {
	const terms = query
		.toLowerCase()
		.split(/[^a-z0-9_]+/)
		.filter((t) => t.length > 0);
	if (terms.length === 0) return docs.slice(0, limit).map((d) => d.name);
	const scored = docs
		.map((doc) => {
			const nameLower = doc.name.toLowerCase();
			const bodyLower = `${nameLower} ${doc.namespaceText.toLowerCase()} ${doc.text.toLowerCase()}`;
			let score = 0;
			for (const term of terms) {
				if (nameLower === term) score += 20;
				else if (nameLower.includes(term)) score += 8;
				if (doc.namespaceText.toLowerCase().includes(term)) score += 4;
				if (bodyLower.includes(term)) score += 2;
			}
			return { name: doc.name, score };
		})
		.filter((item) => item.score > 0)
		.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.name.localeCompare(b.name)));
	return scored.slice(0, limit).map((item) => item.name);
}

function isTextBlock(item: unknown): item is { type: "text"; text: string } {
	return typeof item === "object" && item !== null && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string";
}

function textOf(value: unknown): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	return value.flatMap((item) => (isTextBlock(item) ? [item.text] : [])).join("\n");
}

function outcomeOf(name: string, structured: boolean, result: { structuredOutput?: unknown; isError: boolean; diagnostics: readonly { severity: string; message: string }[] }): CodemodeOutcome {
	const value = structured ? result.structuredOutput : textOf(result.structuredOutput);
	if (!result.isError || (structured && value !== undefined)) return { ok: true, value };
	const message = structured ? "" : (typeof value === "string" ? value : "");
	const diagnostics = result.diagnostics
		.filter((d) => d.severity === "error")
		.map((d) => d.message)
		.join("\n");
	return {
		ok: false,
		message: message || diagnostics || `Tool ${name} failed`,
		...(value === undefined ? {} : { properties: { structuredOutput: value } }),
	};
}

function sameJson(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
	}
	const keys = Object.keys(a as Record<string, unknown>);
	return keys.length === Object.keys(b as Record<string, unknown>).length && keys.every((key) => Object.hasOwn(b, key) && sameJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

function describeCall(call: { target: string; name: string; args?: unknown }): string {
	return `${call.target === "tool" ? "tools." : ""}${call.name}(${JSON.stringify(call.args) ?? ""})`;
}

/** `mac.coding.<method>` host methods and the `coding_*` tools they become, with the scope's captured device identity attached like any outpost call. */
const CODING_HOST_METHOD_TO_TOOL: Readonly<Record<string, string>> = {
	codingStart: "coding_start",
	codingSteer: "coding_steer",
	codingInterrupt: "coding_interrupt",
	codingRunCheck: "coding_run_check",
	codingCommands: "coding_commands",
	codingStatus: "coding_inspect",
	codingStop: "coding_stop",
	codingDiscardWorkspace: "coding_discard_workspace",
};

/** Translates `__pim_outpost_call(method, target, args)` into a real durable nested tool call with captured target: an `outpost_*` tool for device methods, a `coding_*` tool for `mac.coding.*`. */
function normalizeHostCall(made: CodemodeHostCall): CodemodeHostCall {
	if (made.target !== "global" || made.name !== INTERNAL_OUTPOST_CALL) return made;
	const [method, target, rawArgs] = Array.isArray(made.args) ? made.args : [];
	const toolName = typeof method === "string" ? (OUTPOST_METHOD_TO_TOOL[method] ?? CODING_HOST_METHOD_TO_TOOL[method]) : undefined;
	if (!toolName) return made; // Let callGlobal reject cleanly with an error.
	const argsObj = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
	return {
		id: made.id,
		target: "tool",
		name: toolName,
		args: { ...argsObj, [OUTPOST_TARGET_KEY]: target ?? null },
	};
}

function extractOutpostLabel(args: unknown): { id: string; label: string } | undefined {
	if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
	const target = (args as Record<string, unknown>)[OUTPOST_TARGET_KEY];
	if (!target || typeof target !== "object" || Array.isArray(target)) return undefined;
	const rec = target as Record<string, unknown>;
	if (typeof rec.outpostId === "string" && typeof rec.label === "string") return { id: rec.outpostId, label: rec.label };
	return undefined;
}

function previewArgs(args: unknown): string {
	if (args === undefined) return "";
	if (args && typeof args === "object" && !Array.isArray(args) && OUTPOST_TARGET_KEY in (args as Record<string, unknown>)) {
		const { [OUTPOST_TARGET_KEY]: _o, ...rest } = args as Record<string, unknown>;
		return cut(JSON.stringify(rest) ?? "", ARGS_PREVIEW_CHARS);
	}
	return cut(JSON.stringify(args) ?? "", ARGS_PREVIEW_CHARS);
}

type FormattedItem = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type OutputWriter = (name: string, data: string | Uint8Array) => Promise<{ kind: "saved"; path: string } | { kind: "failed"; error: string }>;

function formatOutputItems(output: readonly { type: string; text?: string; console?: boolean; data?: string; mimeType?: string }[]): FormattedItem[] {
	const total = output.filter((item) => item.type === "text" && !item.console).length;
	const items: FormattedItem[] = [];
	const consoleLines: string[] = [];
	let index = 0;
	for (const item of output) {
		if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") {
			items.push({ type: "image", data: item.data, mimeType: item.mimeType });
		} else if (item.console && typeof item.text === "string") {
			consoleLines.push(sanitizeInlineBase64Text(item.text));
		} else if (typeof item.text === "string") {
			index++;
			const clean = sanitizeInlineBase64Text(item.text);
			items.push({ type: "text", text: total > 1 ? `==> text ${index}/${total} <==\n${clean}` : clean });
		}
	}
	if (consoleLines.length > 0) {
		items.push({ type: "text", text: `<console_output>\n${consoleLines.join("\n")}\n</console_output>` });
	}
	return items;
}

/**
 * Every picture a script emitted, fitted as a model may be sent it. The sandbox's own `image()` checks the
 * base64 text and the picture's signature, but a picture cut short part-way passes both, and one emitted
 * oversize passes both too; the provider would reject the whole request over either, and the persisted
 * tool result would then fail every later request in the chat. So each picture is decoded strictly, its
 * type read from its bytes, and its pixels fully read and fitted here, where an unreadable one costs only
 * itself: it becomes a text placeholder naming what was dropped.
 */
export async function normalizeOutputImages(items: readonly FormattedItem[]): Promise<FormattedItem[]> {
	const out: FormattedItem[] = [];
	for (const item of items) {
		if (item.type !== "image") {
			out.push(item);
			continue;
		}
		const normalized = normalizeImagePart(item);
		if (normalized.type !== "image") {
			out.push(normalized);
			continue;
		}
		const fitted = await fitImage(Buffer.from(normalized.data, "base64"));
		out.push(fitted ?? { type: "text", text: `[Image omitted: its bytes are not a readable PNG, JPEG, GIF or WebP image (declared ${item.mimeType})]` });
	}
	return out;
}

function joinAdjacentText(items: readonly FormattedItem[]): FormattedItem[] {
	const joined: FormattedItem[] = [];
	let parts: string[] = [];
	let lastPart = "";
	const flush = () => {
		if (parts.length > 0) joined.push({ type: "text", text: parts.join("") });
		parts = [];
		lastPart = "";
	};
	for (const item of items) {
		if (item.type !== "text") {
			flush();
			joined.push(item);
			continue;
		}
		if (lastPart !== "" && !lastPart.endsWith("\n")) {
			parts.push("\n");
			lastPart = "\n";
		}
		parts.push(item.text);
		if (item.text !== "") lastPart = item.text;
	}
	flush();
	return joined;
}

async function truncateItems(items: readonly FormattedItem[], maxTokens: number, write: OutputWriter): Promise<{ items: FormattedItem[]; fullOutputPath?: string }> {
	const texts = items.filter((item): item is Extract<FormattedItem, { type: "text" }> => item.type === "text").map((item) => item.text);
	const combined = texts.join("\n");
	const budget = Math.min(maxTokens * CHARS_PER_TOKEN, Math.floor(OUTPUT_LIMITS.maxBytes / 4));
	const lineBudget = Math.floor((OUTPUT_LIMITS.maxLines - LINE_MARGIN) / 2);
	const lines = combined.split("\n").length;
	if (texts.length === 0 || (combined.length <= budget && lines <= 2 * lineBudget)) return { items: [...items] };
	const headChars = Math.floor(budget / 2);
	const tailChars = budget - headChars;
	const head = combined.slice(0, headChars).split("\n").slice(0, lineBudget).join("\n");
	const tail = tailChars > 0 ? combined.slice(-tailChars).split("\n").slice(-lineBudget).join("\n") : "";
	const removed = combined.length - head.length - tail.length;
	let text = `Warning: truncated output (original token count: ${Math.ceil(combined.length / CHARS_PER_TOKEN)})\nTotal output lines: ${lines}\n\n${head}…${Math.ceil(removed / CHARS_PER_TOKEN)} tokens truncated…${tail}`;
	const spilled = await write("output.txt", combined);
	text += spilled.kind === "saved" ? `\n\n[Full output: ${spilled.path} (read with file_read offset/limit)]` : `\n\n[Could not save the full output: ${spilled.error}]`;
	return {
		items: [{ type: "text", text }, ...items.filter((item) => item.type === "image")],
		...(spilled.kind === "saved" ? { fullOutputPath: spilled.path } : {}),
	};
}

async function saveRawImages(items: readonly FormattedItem[], write: OutputWriter): Promise<FormattedItem[]> {
	const labels = new Map<string, Promise<string>>();
	const label = async (img: Extract<FormattedItem, { type: "image" }>, index: number) => {
		const bytes = Buffer.from(img.data, "base64");
		const kind = `${img.mimeType}, ${bytes.length} bytes`;
		const saved = await write(`image-${index}${IMAGE_EXTENSIONS[img.mimeType] ?? ".bin"}`, bytes);
		return saved.kind === "saved" ? `[Image saved to ${saved.path} (${kind})]` : `[Image (${kind}) could not be saved: ${saved.error}]`;
	};
	const result = await Promise.all(
		items.map(async (item): Promise<FormattedItem[]> => {
			if (item.type !== "image") return [item];
			let pending = labels.get(item.data);
			if (!pending) {
				pending = label(item, labels.size + 1);
				labels.set(item.data, pending);
			}
			return [{ type: "text", text: await pending }, item];
		}),
	);
	return result.flat();
}

function formatScriptError(result: Extract<CodemodeResult, { ok: false }>, calls: readonly PimCodemodeNestedCall[]): string {
	const { error } = result;
	const head =
		error.kind === "script"
			? (error.stack ?? `${error.name ?? "Error"}: ${error.message}`)
			: error.kind === "timeout"
				? `Script timed out: ${error.message}`
				: error.kind === "aborted"
					? `Script aborted: ${error.message}`
					: `Script sandbox failed: ${error.message}`;
	const summary =
		calls.length === 0
			? "No tool calls were made."
			: `Tool calls made before the failure (they are not undone): ${calls.map((c) => `${c.name}${c.outpost ? ` [${c.outpost.label}]` : ""} (${c.status})`).join(", ")}`;
	return `${head}\n\n${summary}`;
}

/** One durable execution of Pim's `codemode` tool. */
class PimCodemodeCall {
	private readonly limits: ResolvedLimits;
	private readonly controller = new AbortController();
	private run!: CodemodeRun;
	private start!: Start;
	private replayed: JournalEntry[] = [];
	private journalLength = 0;
	private nextReplayed = 0;
	private replaying = false;
	private rerun = false;
	private released = false;
	private firstIssued: number | undefined;
	private durableIssued = 0;
	private waiting: CodemodeHostCall[] = [];
	private replayIndex = new Map<number, number>();
	private issued = 0;
	private toolCallsIssued = 0;
	private activeToolCalls = 0;
	private toolCallWaiters: (() => void)[] = [];
	private journalBytes = 0;
	private ready = new Map<number, CodemodeOutcome>();
	private held: CodemodeHostCall[] = [];
	private queue: { id: number; at: number; outcome: CodemodeOutcome; global?: { name: string; args?: JsonValue; outcome: JsonObject } }[] = [];
	private acks = new Map<number, number>();
	private committing = false;
	private ended: ToolExecutionResult | undefined;
	private failure: unknown;
	private rows = new Map<number, PimCodemodeNestedCall>();
	private truncations: { id: number; message: string }[] = [];
	private truncatedCalls = 0;
	private emittedArtifacts: ImageArtifactRef[] = [];
	private gate: Promise<void>;
	private openGate!: () => void;
	// Durable sleep at the approval frontier: launched calls not yet settled in this incarnation,
	// those a nested tool parked on a human approval, and the park itself once decided. Parking
	// aborts the VM (releasing its sandboxd execution permit) and parks this call on the nested
	// tasks; the wake replays deterministically from the journal and reattaches the same calls.
	private inflight = new Map<number, CodemodeHostCall>();
	private parkedNested = new Set<number>();
	private parkTimer: ReturnType<typeof setTimeout> | undefined;
	private parkAttempts = 0;
	private liveWatch: { stop(): Promise<unknown> } | undefined;
	private parking = false;
	/** True only across the awaited park commit, before `parking` is declared; closes re-entry without declaring a park that has not landed. */
	private parkCommitting = false;
	private parkTaskIds: TaskId[] = [];

	// Active QuickJS compute budget: ticks ONLY while the VM is actively running JS (`inFlightDeliveries > 0`),
	// paused completely while waiting on nested tool calls or human approvals!
	private remainingCpuMs: number;
	private inFlightDeliveries = 1; // 1 for the initial script turn (seq 0)
	private lastIdleSeq = -1; // The highest seq an idle has accounted for; sandboxd may report several consumed results in one idle.
	private activeSliceStart: number | undefined;
	private activeCpuTimer: ReturnType<typeof setTimeout> | undefined;
	private startupTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(
		private readonly options: PimCodemodeExtensionOptions,
		private readonly api: ToolExecutionApi,
		private readonly context: Context,
	) {
		this.limits = resolveLimits(options.limits);
		this.remainingCpuMs = this.limits.maxActiveCpuMs;
		this.gate = new Promise((resolve) => {
			this.openGate = resolve;
		});
	}

	private clearTimers(): void {
		if (this.startupTimer !== undefined) {
			clearTimeout(this.startupTimer);
			this.startupTimer = undefined;
		}
		if (this.activeCpuTimer !== undefined) {
			clearTimeout(this.activeCpuTimer);
			this.activeCpuTimer = undefined;
		}
		if (this.parkTimer !== undefined) {
			clearTimeout(this.parkTimer);
			this.parkTimer = undefined;
		}
		if (this.liveWatch !== undefined) {
			const watch = this.liveWatch;
			this.liveWatch = undefined;
			void watch.stop().catch(() => undefined);
		}
	}

	private startCpuSlice(): void {
		if (this.stopped || this.activeSliceStart !== undefined) return;
		if (this.remainingCpuMs <= 0) {
			this.abortLimit(`Script exceeded the active compute limit (${this.limits.maxActiveCpuMs} ms).`);
			return;
		}
		this.activeSliceStart = performance.now();
		this.activeCpuTimer = setTimeout(() => {
			this.activeCpuTimer = undefined;
			this.remainingCpuMs = 0;
			this.abortLimit(`Script exceeded the active compute limit (${this.limits.maxActiveCpuMs} ms).`);
		}, Math.max(1, Math.ceil(this.remainingCpuMs)));
	}

	private pauseCpuSlice(): void {
		if (this.activeCpuTimer !== undefined) {
			clearTimeout(this.activeCpuTimer);
			this.activeCpuTimer = undefined;
		}
		if (this.activeSliceStart !== undefined) {
			const elapsed = Math.max(0, performance.now() - this.activeSliceStart);
			this.remainingCpuMs = Math.max(0, this.remainingCpuMs - elapsed);
			this.activeSliceStart = undefined;
		}
	}

	private abortLimit(message: string): void {
		if (this.ended !== undefined || this.failure !== undefined) return;
		this.clearTimers();
		const calls = this.details().calls;
		const summary =
			calls.length === 0
				? "No tool calls were made."
				: `Tool calls made before the limit was reached (they are not undone): ${calls.map((c) => `${c.name}${c.outpost ? ` [${c.outpost.label}]` : ""} (${c.status})`).join(", ")}`;
		const result = errorResult(`${message}\n\n${summary}`);
		this.ended = result;
		void this.decide(result).then(() => this.controller.abort(new Error(message)), (err) => this.fail(err));
	}

	private async resolvePrincipal(): Promise<{ app: App; chat: string | null; p: Principal }> {
		const app = this.options.app;
		if (!app) throw new Error("This Runner has no application database (PIM_APP_DATABASE_URL).");
		const chat = await this.options.chatOf(this.api.conversationId);
		const p = await this.options.principalOf(app, chat);
		return { app, chat, p };
	}

	async execute(source: string): Promise<ToolExecutionResult | ToolPark> {
		const { code, options: sourceOptions } = parseCodemodeSource(source);
		const { api, context } = this;
		const agent = await api.agent(context);
		const callable = agent.callable;
		const hasOutpost = callable.some((t) => isOutpostToolName(t.name));

		const tools: DeclaredTool[] = callable.map((tool) => ({
			name: tool.name,
			jsName: toCodemodeIdentifier(tool.name),
			description: pimToolSample(tool),
			...((tool as unknown as { structuredOutputSchema?: unknown }).structuredOutputSchema === undefined ? {} : { structured: true as const }),
			...(isOutpostToolName(tool.name) ? { scopedOnly: true as const } : {}),
		}));

		const globals: { name: string; spread: boolean }[] = [
			...DISCOVERY_GLOBALS.map((name) => ({ name, spread: true })),
			{ name: INTERNAL_EMIT_IMAGE, spread: false },
			...(hasOutpost
				? [
						{ name: PUBLIC_LIST_OUTPOSTS, spread: true },
						{ name: INTERNAL_RESOLVE_OUTPOST, spread: false },
						{ name: INTERNAL_OUTPOST_CALL, spread: true },
					]
				: []),
		];

		const toolNamespaces = namespacesOf(agent.extensions);
		const namespaces = declaredNamespaces(agent.extensions).map((ns) => ({
			name: ns.name,
			...(ns.description === undefined ? {} : { description: ns.description }),
			...(ns.instructions === undefined ? {} : { instructions: ns.instructions }),
			tools: callable.filter((t) => toolNamespaces.get(t.name)?.name === ns.name).map((t) => t.name),
		}));

		const now = api.now();
		const seed = crypto.getRandomValues(new Uint32Array(1))[0]!;
		const clampedOutputTokens = Math.max(256, Math.min(sourceOptions.maxOutputTokens ?? this.limits.maxOutputTokens, this.limits.maxOutputTokensCeiling));
		const clampedTimeout = sourceOptions.timeoutMs === undefined ? undefined : Math.max(1_000, Math.min(sourceOptions.timeoutMs, this.limits.maxTimeoutMs));

		const found = await api.commit(async (tx) => {
			const run = await tx.doc(PimCodemodeRunDoc, api.taskId);
			if (run.result !== undefined) return { kind: "done" as const, done: copyJson(run.result) as unknown as ToolExecutionResult };
			if (run.cancelled === true) {
				// Aborted while parked (the tool's `cancel()` hook): a late wake must not resurrect the run.
				run.result = copyJson(errorResult("Script cancelled while it was waiting for a host call.") as unknown as JsonObject, {
					omitUndefinedProperties: true,
				}) as JsonObject;
				return { kind: "done" as const, done: copyJson(run.result) as unknown as ToolExecutionResult };
			}
			const rerun = run.start !== undefined;
			if (run.start === undefined) {
				const store = await tx.doc(CodemodeStoreDoc, api.conversationId);
				run.start = {
					version: PIM_CODEMODE_VERSION,
					wrapperHash: WRAPPER_HASH,
					startedAt: now,
					seed,
					...(clampedTimeout === undefined ? {} : { deadline: now + clampedTimeout }),
					tools,
					namespaces,
					globals,
					maxOutputTokens: clampedOutputTokens,
					store: copyJson(store.values) as Record<string, JsonValue>,
				};
			}
			const journal = await tx.doc(PimCodemodeJournalDoc, api.taskId);
			return {
				kind: "started" as const,
				start: copyJson(run.start),
				journal: copyJson(journal.entries),
				firstIssued: journal.firstIssued,
				rerun,
				remainingCpuMs: run.remainingCpuMs,
			};
		}, context);

		if (found.kind === "done") return found.done;

		this.start = found.start as unknown as Start;
		this.replayed = found.journal as unknown as JournalEntry[];
		this.journalBytes = JSON.stringify(this.replayed).length;
		this.replayIndex = new Map(this.replayed.map((entry, index) => [entry.id, index]));
		this.journalLength = this.replayed.length;
		this.replaying = this.replayed.length > 0;
		this.rerun = found.rerun;
		this.firstIssued = found.firstIssued;
		this.durableIssued = this.replayed.reduce((max, entry) => Math.max(max, entry.issuedAfter ?? 0), found.firstIssued ?? 0);

		if (this.start.version !== PIM_CODEMODE_VERSION || this.start.wrapperHash !== WRAPPER_HASH) {
			return this.decide(errorResult(`The script cannot resume after an upgrade (started under codemode v${this.start.version}/${this.start.wrapperHash ?? "legacy"}, current v${PIM_CODEMODE_VERSION}/${WRAPPER_HASH}).`));
		}
		const remaining = this.start.deadline === undefined ? undefined : this.start.deadline - this.api.now();
		if (remaining !== undefined && remaining <= 0) {
			return this.decide(errorResult("Script timed out: its deadline passed while it was interrupted."));
		}
		// A park retained the active-CPU budget left when it slept; resume with it, not a fresh one.
		if (found.remainingCpuMs !== undefined) {
			this.remainingCpuMs = Math.min(this.limits.maxActiveCpuMs, Math.max(0, found.remainingCpuMs));
		}

		const onAbort = () => {
			this.clearTimers();
			this.controller.abort(context.abortSignal?.reason);
		};
		context.abortSignal?.addEventListener("abort", onAbort, { once: true });
		if (context.abortSignal?.aborted) onAbort();

		try {
			this.startupTimer = setTimeout(() => {
				this.startupTimer = undefined;
				this.abortLimit(`Codemode sandbox did not start within ${this.limits.startupTimeoutMs} ms.`);
			}, this.limits.startupTimeoutMs);

			this.run = this.options.sandbox.start(wrapCodemodeScript(code), {
				startedAt: this.start.startedAt,
				seed: this.start.seed,
				// Outpost tools are scoped-only: reachable exclusively through `withOutpostContext`, never bare `tools.outpost_*`.
				tools: this.start.tools.filter((t) => t.scopedOnly !== true),
				globals: this.start.globals,
				store: this.start.store,
				signal: this.controller.signal,
				...(remaining === undefined ? {} : { timeoutMs: remaining }),
				onStarted: (fingerprint) => {
					if (this.startupTimer !== undefined) {
						clearTimeout(this.startupTimer);
						this.startupTimer = undefined;
					}
					this.startCpuSlice();
					void this.checkFingerprint(fingerprint);
				},
				onCall: (call) => this.onCall(call),
				onIdle: (seq, issued) => this.onIdle(seq, issued),
			});

			const result = await this.run.result;
			this.clearTimers();

			// Failure and cancellation take precedence over parking: a run that failed (including
			// a failed park commit) must never report a wait park as if the park had landed.
			if (this.failure !== undefined) throw this.failure;
			context.abortSignal?.throwIfAborted();
			if (this.parking) {
				// The VM was aborted at the durable approval frontier; the nested tasks keep their
				// pending approvals independently. Park on them (cancellation wins over parking).
				return { kind: "wait", on: this.parkTaskIds, policy: "allSettled", checkpoint: { calls: [...this.parkedNested].sort((a, b) => a - b) } };
			}
			if (this.ended !== undefined) return this.ended;
			context.abortSignal?.throwIfAborted();

			if (!result.ok && result.error.kind === "aborted" && !this.controller.signal.aborted) {
				await new Promise<void>((resolve) => {
					if (context.abortSignal === undefined || context.abortSignal.aborted) resolve();
					else context.abortSignal.addEventListener("abort", () => resolve(), { once: true });
				});
				context.abortSignal?.throwIfAborted();
				throw new Error("The code mode sandbox was closed while the script ran");
			}

			const during = result.during;
			if (this.rerun && during !== undefined && during.seq <= this.replayed.length) {
				// "Went on before" means the first run had issued more calls by the time it stalled
				// after this result (or in its journal after it) than this run had when it ended:
				// an issuedAfter merely equalling `during.issued` is this run's own ending retold.
				const issuedAfter = during.seq === 0 ? this.firstIssued : this.replayed[during.seq - 1]?.issuedAfter;
				const continued =
					(during.seq === 0 ? this.replayed.length > 0 || this.firstIssued !== undefined : issuedAfter !== undefined && issuedAfter > during.issued) ||
					this.replayed.slice(during.seq).some((entry) => entry.id > during.issued);
				if (continued) {
					return this.decide(errorResult(`The script took a different path when resumed after a restart: it ended after result ${during.seq}, where it went on before.`));
				}
			}

			return this.complete(result);
		} finally {
			this.clearTimers();
			context.abortSignal?.removeEventListener("abort", onAbort);
		}
	}

	/**
	 * BEST-EFFORT end-of-run cleanup for nested calls still outstanding. This is an acceleration,
	 * not a correctness dependency: correctness rests on (a) the runtime's documented behavior of
	 * aborting nested calls left running when this call settles, (b) the approval gate refusing
	 * decisions on a cancelled/decided owner run, and (c) the fail-closed dispatch guard in
	 * computer-tools (`ownerRunEnded`) checked at the moment of external dispatch. If the abort
	 * hooks are absent or fail, those guards still prevent resurrection; an action already
	 * dispatched externally is not recalled (the same limit any cancellation has).
	 */
	private async abortPendingNested(): Promise<void> {
		// `abortOwned`/`ownedTasks` are declared on pi-durable's `TaskRuntime` but not on
		// `ToolExecutionApi`, the surface this call receives; they exist on the runtime reader
		// the attempt api is built from. Accessed defensively: absence is a no-op here.
		const owned = this.api as unknown as {
			abortOwned?: (id: TaskId, context: Context) => Promise<void>;
			ownedTasks?: (context: Context) => Promise<{ id: TaskId; input?: unknown }[]>;
		};
		if (typeof owned.abortOwned !== "function") return;
		const ids = new Set<TaskId>();
		for (const call of this.inflight.values()) {
			if (call.target !== "tool") continue;
			const taskId = (await this.api.snapshot(NestedCallDoc, this.api.taskId, `c${call.id}`, this.context).catch(() => undefined))?.taskId;
			if (taskId !== undefined) ids.add(taskId);
		}
		if (typeof owned.ownedTasks === "function") {
			for (const record of await owned.ownedTasks(this.context).catch(() => [])) {
				if ((record.input as { kind?: string } | undefined)?.kind === "nested") ids.add(record.id);
			}
		}
		for (const id of ids) {
			try {
				await owned.abortOwned(id, this.context);
			} catch (error) {
				this.api.diagnostic({ severity: "warn", code: "nested_abort_failed", message: `Could not abort pending nested call task ${String(id)}: ${errorMessage(error)}` });
			}
		}
	}

	private async decide(decided: ToolExecutionResult): Promise<ToolExecutionResult> {
		// Best-effort only (see abortPendingNested): never let it block the decision commit.
		await this.abortPendingNested().catch((error) =>
			this.api.diagnostic({ severity: "warn", code: "nested_abort_failed", message: `Could not abort pending nested calls before deciding: ${errorMessage(error)}` }),
		);
		const result: ToolExecutionResult = { ...decided, details: this.details() };
		await this.api.commit(async (tx) => {
			const run = await tx.doc(PimCodemodeRunDoc, this.api.taskId);
			run.result ??= copyJson(result as unknown as JsonObject, { omitUndefinedProperties: true }) as JsonObject;
		}, this.context);
		return result;
	}

	private diverge(message: string): void {
		if (this.ended !== undefined || this.failure !== undefined) return;
		this.clearTimers();
		const result = errorResult(`The script took a different path when resumed after a restart: ${message}`);
		this.ended = result;
		void this.decide(result).then(() => this.controller.abort(new Error(message)), (err) => this.fail(err));
	}

	private get stopped(): boolean {
		return this.ended !== undefined || this.failure !== undefined || this.parking || this.run?.finished === true;
	}

	private fail(error: unknown): void {
		if (this.failure !== undefined) return;
		this.clearTimers();
		this.failure = error;
		this.controller.abort(error);
		void this.abortPendingNested().catch(() => undefined);
	}

	private async complete(result: CodemodeResult): Promise<ToolExecutionResult> {
		const details = this.details();
		const diagnostics = this.truncations.map(({ message }) => ({
			severity: "warn" as const,
			code: "nested_output_truncated",
			message,
		}));
		const omitted = this.truncatedCalls - diagnostics.length;
		if (omitted > 0) {
			diagnostics.push({
				severity: "warn" as const,
				code: "nested_output_truncated",
				message: `Additional nested calls with truncated output: ${omitted}.`,
			});
		}

		// Build formatted output items: script text/console/raw-images + top-level return (sanitized).
		const rawOutput = [...result.output];
		if (result.ok && result.value !== undefined) rawOutput.push({ type: "text", text: valueText(result.value) });

		// Enforce server-side image limit across both raw `image(dataUrl)` and authorized `image(artifactRef)` calls.
		const keptRawOutput: typeof rawOutput = [];
		let imageCount = 0;
		let droppedImages = 0;
		for (const item of rawOutput) {
			if (item.type === "image") {
				if (imageCount < this.limits.maxImages) {
					imageCount++;
					keptRawOutput.push(item);
				} else {
					droppedImages++;
				}
			} else {
				keptRawOutput.push(item);
			}
		}

		const items = await normalizeOutputImages(formatOutputItems(keptRawOutput));
		if (!result.ok) items.push({ type: "text", text: `Script error:\n${formatScriptError(result, details.calls)}` });
		if (droppedImages > 0) {
			items.push({ type: "text", text: `Note: ${droppedImages} additional image(s) exceeded the per-script limit of ${this.limits.maxImages} and were omitted.` });
		}

		const write = this.outputFiles();
		const truncated = await truncateItems(joinAdjacentText(items), this.start.maxOutputTokens, write);
		const content: FormattedItem[] = await saveRawImages(truncated.items, write);

		// Resolve explicitly emitted authorized `ImageArtifactRef` handles (pixels enter model context ONLY here!).
		if (this.emittedArtifacts.length > 0 && this.options.app) {
			const { app, p } = await this.resolvePrincipal();
			for (const ref of this.emittedArtifacts) {
				if (imageCount >= this.limits.maxImages) {
					content.push({ type: "text", text: `[Image ${ref.path} omitted: per-script limit of ${this.limits.maxImages} images reached]` });
					continue;
				}
				try {
					const resolved = await resolveAuthorizedImageArtifact(app, p, ref);
					imageCount++;
					const from = resolved.outpost ? `${resolved.sourceTool} on ${resolved.outpost.label}` : resolved.sourceTool;
					content.push({ type: "text", text: `[Image from ${from}: ${resolved.path} (${resolved.mimeType}, ${resolved.bytes} bytes)]` });
					content.push({ type: "image", data: resolved.data, mimeType: resolved.mimeType });
				} catch (error) {
					content.push({ type: "text", text: `[Image ${ref.path} could not be loaded: ${errorMessage(error)}]` });
				}
			}
		}

		const finalContent = joinAdjacentText(content);
		const wallMs = Math.max(0, this.api.now() - this.start.startedAt);
		const header = `${result.ok ? "Script completed" : "Script failed"}\nWall time ${(wallMs / 1000).toFixed(1)} seconds\nOutput:\n`;
		const toolResult: ToolExecutionResult = {
			output: [{ type: "text", text: header }, ...finalContent],
			isError: !result.ok,
			...(diagnostics.length > 0 ? { diagnostics } : {}),
			details: {
				...details,
				...(truncated.fullOutputPath === undefined ? {} : { fullOutputPath: truncated.fullOutputPath }),
			},
		};

		const writes = result.ok ? result.storeWrites : undefined;
		return this.api.commit(async (tx) => {
			const run = await tx.doc(PimCodemodeRunDoc, this.api.taskId);
			if (run.result !== undefined) return run.result as unknown as ToolExecutionResult;
			run.result = copyJson(toolResult as unknown as JsonObject, { omitUndefinedProperties: true }) as JsonObject;
			if (writes !== undefined && (Object.keys(writes.set).length > 0 || writes.delete.length > 0)) {
				const store = await tx.doc(CodemodeStoreDoc, this.api.conversationId);
				for (const key of writes.delete) delete store.values[key];
				for (const [key, value] of Object.entries(writes.set)) store.values[key] = value as JsonValue;
			}
			return toolResult;
		}, this.context);
	}

	private outputFiles(): OutputWriter {
		const env = this.api.env;
		let directory: Promise<string> | undefined;
		return async (name, data) => {
			if (env === undefined) return { kind: "failed", error: "no execution environment" };
			try {
				directory ??= this.outputDir(env);
				const path = `${await directory}/${name}`;
				const written = await env.writeFile(path, data, this.context);
				return written.ok ? { kind: "saved", path } : { kind: "failed", error: written.error.message };
			} catch (error) {
				return { kind: "failed", error: errorMessage(error) };
			}
		};
	}

	private async outputDir(env: NonNullable<ToolExecutionApi["env"]>): Promise<string> {
		const recorded = await this.api.commit(async (tx) => (await tx.doc(PimCodemodeRunDoc, this.api.taskId)).outputDir, this.context);
		if (recorded !== undefined) return recorded;
		const created = await env.createTempDir("pi-codemode-", this.context);
		if (!created.ok) throw new Error(created.error.message);
		return this.api.commit(async (tx) => {
			const run = await tx.doc(PimCodemodeRunDoc, this.api.taskId);
			run.outputDir ??= created.value;
			return run.outputDir;
		}, this.context);
	}

	private async checkFingerprint(fingerprint: string): Promise<void> {
		const recorded = this.start.fingerprint;
		if (recorded !== undefined) {
			if (recorded !== fingerprint) {
				this.ended = errorResult(`The script cannot resume: the sandbox changed since it started (${recorded} -> ${fingerprint}).`);
				await this.decide(this.ended).catch((err) => this.fail(err));
				this.controller.abort(new Error("Sandbox fingerprint changed"));
				return;
			}
		} else {
			try {
				await this.api.commit(async (tx) => {
					const run = await tx.doc(PimCodemodeRunDoc, this.api.taskId);
					if (run.start !== undefined) run.start.fingerprint = fingerprint;
				}, this.context);
			} catch (error) {
				this.fail(error);
				return;
			}
		}
		this.openGate();
		if (this.replaying) this.deliverReplayed();
		else if (!this.rerun) void this.release();
	}

	private onCall(made: CodemodeHostCall): void {
		if (this.stopped) return;
		const call = normalizeHostCall(made);
		if (call.target === "tool") this.startedRow(call);
		this.issued = Math.max(this.issued, call.id);
		const index = this.replaying ? (this.replayIndex.get(call.id) ?? -1) : -1;
		if (index === -1) {
			if (this.released) {
				this.waiting.push(call);
				this.launchCovered();
			} else {
				this.held.push(call);
			}
			return;
		}
		const entry = this.replayed[index]!;
		if (entry.global !== undefined) {
			if (call.target !== "global" || call.name !== entry.global.name || !sameJson(call.args, entry.global.args)) {
				this.diverge(`call ${call.id} is ${describeCall(call)}, but was a call to ${entry.global.name}`);
				return;
			}
			// Reconstruct emitted authorized image artifact handles deterministically during replay!
			if (entry.global.name === INTERNAL_EMIT_IMAGE && (entry.global.outcome as { ok?: unknown }).ok === true && isImageArtifactRef(entry.global.args)) {
				this.emittedArtifacts.push(entry.global.args);
			}
			this.ready.set(call.id, entry.global.outcome as unknown as CodemodeOutcome);
			void this.gate.then(() => this.deliverReplayed());
			return;
		}
		if (call.target !== "tool") {
			this.diverge(`call ${call.id} is ${describeCall(call)}, but was a tool call`);
			return;
		}
		this.inflight.set(call.id, call);
		void this.gate
			.then(() => this.callTool(call, true))
			.then(
				(outcome) => {
					this.inflight.delete(call.id);
					this.ready.set(call.id, outcome);
					this.deliverReplayed();
				},
				(error) => {
					this.inflight.delete(call.id);
					if (this.stopped) return;
					if (this.context.abortSignal?.aborted) this.fail(error);
					else this.diverge(`call ${call.id} is ${describeCall(call)}: ${errorMessage(error)}`);
				},
			);
	}

	private deliverToVm(seq: number, at: number, id: number, outcome: CodemodeOutcome): void {
		if (this.run.finished) return;
		if (this.inFlightDeliveries === 0) this.startCpuSlice();
		this.inFlightDeliveries++;
		this.run.deliver(seq, at, id, outcome);
	}

	private deliverReplayed(): void {
		while (this.nextReplayed < this.replayed.length && !this.stopped) {
			const entry = this.replayed[this.nextReplayed]!;
			const outcome = this.ready.get(entry.id);
			if (entry.id > this.issued || outcome === undefined) return;
			this.ready.delete(entry.id);
			this.nextReplayed++;
			this.deliverToVm(this.nextReplayed, entry.at, entry.id, outcome);
		}
	}

	private onIdle(seq: number, issued: number): void {
		// One idle can account for several deliveries at once (sandboxd reports every reply the
		// VM consumed in the stretch that stalled, not one idle per result like the QuickJS VM).
		const accounted = seq - this.lastIdleSeq;
		if (accounted > 0) {
			this.lastIdleSeq = seq;
			this.inFlightDeliveries = Math.max(0, this.inFlightDeliveries - accounted);
		}
		if (this.inFlightDeliveries === 0) this.pauseCpuSlice();
		if (this.stopped) return;
		if (this.rerun && seq <= this.replayed.length) {
			const recorded = seq === 0 ? this.firstIssued : this.replayed[seq - 1]!.issuedAfter;
			if (recorded !== undefined && recorded !== issued) {
				this.diverge(seq === 0 ? `its first run made ${issued} calls, where it had made ${recorded}` : `after result ${seq} it had made ${issued} calls, where it had made ${recorded}`);
				return;
			}
		}
		this.acks.set(seq, issued);
		if (!this.replaying) {
			// The first idle of a rerun may jump straight past seq 0 (several results consumed
			// in one VM stretch), so release on any idle, not only seq 0; release() is idempotent.
			if (this.rerun && !this.released) void this.release();
			if (seq === this.journalLength) {
				void this.pump();
				this.parkAttempts = 0;
				this.scheduleParkCheck();
			}
			return;
		}
		if (seq !== this.nextReplayed) return;
		const next = this.replayed[seq];
		if (next !== undefined) {
			if (next.id > issued) this.diverge(`it waits without making call ${next.id}, which it made before`);
			return;
		}
		this.replaying = false;
		void this.pump();
		void this.release();
	}

	/**
	 * Sleep at the approval frontier: when the VM is quiescent, every issued call is durable in
	 * the journal, and every still-outstanding call is a nested task parked on a human approval,
	 * abort the VM instead of holding its sandboxd execution (and permit) open across the wait.
	 * The nested tasks keep their approvals; `execute()` returns a `wait` park on them, and the
	 * wake replays deterministically to the same frontier and reattaches the same calls by key.
	 * Checked by polling only while idle at a durable frontier with calls outstanding — the rare
	 * state this exists for — and re-verified synchronously before the abort, so a call settling
	 * in the meantime (approval racing the park) simply continues live instead.
	 */
	private scheduleParkCheck(): void {
		if (this.parking || this.parkCommitting || this.stopped || this.replaying || !this.released) return;
		void this.ensureLiveWatch();
		if (this.parkTimer !== undefined) return;
		if (this.inflight.size === 0 || this.inFlightDeliveries > 0) return;
		const delay = Math.min(5_000, 200 * 2 ** this.parkAttempts);
		this.parkTimer = setTimeout(() => {
			this.parkTimer = undefined;
			this.parkAttempts++;
			void this.maybePark().then(() => {
				if (!this.parking && !this.stopped && this.inflight.size > 0 && this.inFlightDeliveries === 0) this.scheduleParkCheck();
			});
		}, delay);
	}

	/**
	 * The nested slots in `LiveDoc` flip to `waiting` in the commit that parks a nested call, so
	 * watching it triggers the park check on the event itself. The timer above is only a fallback
	 * for takes where the watch could not be acquired (its document did not exist yet); its delay
	 * backs off to 5s, so a multi-hour approval costs a handful of reads, not a 200ms poll.
	 */
	private async ensureLiveWatch(): Promise<void> {
		if (this.liveWatch !== undefined || typeof this.api.watchDoc !== "function") return;
		try {
			const watch = await this.api.watchDoc(LiveDoc, this.api.conversationId, this.context);
			if (watch === undefined || this.stopped || this.parking) return;
			this.liveWatch = watch;
			watch.start(async (call) => {
				if (call.kind !== "value") return;
				this.parkAttempts = 0;
				await this.maybePark();
			});
		} catch (error) {
			// A failure while a park is committing (or just committed) still takes precedence:
			// execute() checks failure before parking, so the run errors instead of waiting.
			if (this.ended === undefined && this.failure === undefined) this.fail(error);
		}
	}

	private async maybePark(): Promise<void> {
		try {
			if (this.parking || this.parkCommitting || this.stopped || this.replaying || !this.released) return;
			if (this.committing || this.queue.length > 0 || this.acks.size > 0 || this.inFlightDeliveries > 0) return;
			const pending = [...this.inflight.values()];
			if (pending.length === 0 || pending.some((call) => call.target !== "tool")) return;
			const taskIds: TaskId[] = [];
			for (const call of pending) {
				const taskId = (await this.api.snapshot(NestedCallDoc, this.api.taskId, `c${call.id}`, this.context))?.taskId;
				if (taskId === undefined) return;
				if (!this.parkedNested.has(call.id)) {
					const state = ((await this.api.getTask(taskId, this.context))?.state as { status?: string } | undefined)?.status;
					if (state !== "waiting" && state !== "sleeping") return;
				}
				taskIds.push(taskId);
			}
			// Re-verify synchronously: nothing settled, queued, or was cancelled across the reads above.
			if (
				this.parking ||
				this.parkCommitting ||
				this.stopped ||
				this.committing ||
				this.queue.length > 0 ||
				this.inFlightDeliveries > 0 ||
				this.context.abortSignal?.aborted ||
				this.inflight.size !== pending.length ||
				pending.some((call) => !this.inflight.has(call.id))
			) {
				return;
			}
			// Commit the retained budget BEFORE declaring the park. `parking` is set only once
			// the commit has landed, so a failed commit cannot leave execute() returning a wait
			// park for a park that was never persisted; the catch below fails the run instead.
			// `parkCommitting` closes the re-entry gap across the await and clears either way.
			// Retaining the budget: the wake resumes with what is left, not a fresh budget per wake.
			this.parkCommitting = true;
			try {
				await this.api.commit(async (tx) => {
					const run = await tx.doc(PimCodemodeRunDoc, this.api.taskId);
					run.remainingCpuMs = this.remainingCpuMs;
				}, this.context);
			} finally {
				this.parkCommitting = false;
			}
			// A failure or cancellation that landed while the commit was in flight wins over parking.
			if (this.stopped || this.context.abortSignal?.aborted) return;
			this.parking = true;
			this.parkTaskIds = taskIds;
			for (const call of pending) this.parkedNested.add(call.id);
			this.controller.abort(new Error("Codemode script parked while waiting for host calls."));
		} catch (error) {
			// Read/commit failures here are execution failures, never unhandled rejections —
			// unless the run already ended or failed on its own.
			if (this.ended === undefined) this.fail(error);
		}
	}

	private async release(): Promise<void> {
		await this.gate;
		if (this.stopped || this.released) return;
		const calls = this.held.splice(0);
		if (this.rerun) {
			for (const call of calls) {
				let other: string | undefined;
				try {
					other = await this.earlier(call);
				} catch (error) {
					this.fail(error);
					return;
				}
				if (this.stopped) return;
				if (other !== undefined) {
					this.diverge(`call ${call.id} is ${describeCall(call)}, but was ${other}`);
					return;
				}
			}
		}
		this.released = true;
		this.waiting.push(...calls, ...this.held.splice(0));
		this.launchCovered();
	}

	private launchCovered(): void {
		if (!this.released || this.stopped) return;
		const covered = this.waiting.filter((call) => call.id <= this.durableIssued);
		if (covered.length === 0) return;
		this.waiting = this.waiting.filter((call) => call.id > this.durableIssued);
		for (const call of covered) this.launch(call);
	}

	private async earlier(call: CodemodeHostCall): Promise<string | undefined> {
		const { api, context } = this;
		const taskId = (await api.snapshot(NestedCallDoc, api.taskId, `c${call.id}`, context))?.taskId;
		if (taskId === undefined) return undefined;
		const input = (await api.getTask(taskId, context))?.input as { kind?: string; call?: { name: string; arguments: unknown } } | undefined;
		if (input?.kind !== "nested" || !input.call) return undefined;
		const made = input.call;
		if (call.target === "tool" && made.name === call.name && sameJson(made.arguments, call.args ?? {})) return undefined;
		return `tools.${made.name}(${JSON.stringify(made.arguments)})`;
	}

	private launch(call: CodemodeHostCall): void {
		if (this.stopped) return;
		this.inflight.set(call.id, call);
		// Launching happens after the ack that made the frontier durable, when no further idle
		// may fire until this call settles — re-arm the park check from here as well as from idle.
		this.scheduleParkCheck();
		const running =
			call.target === "tool"
				? this.callTool(call, false).then((outcome) => ({ outcome }))
				: this.callGlobal(call).then((outcome) => ({
						outcome,
						global: {
							name: call.name,
							...(call.args === undefined ? {} : { args: call.args as JsonValue }),
							outcome: outcome as unknown as JsonObject,
						},
					}));
		running.then(
			(done) => {
				// A nested tool that parked on an approval stays outstanding for the park frontier;
				// its outcome is reconstructed by replay reattaching the same nested call.
				if (this.parkedNested.has(call.id)) {
					this.scheduleParkCheck();
					return;
				}
				this.inflight.delete(call.id);
				if (this.stopped) return;
				this.queue.push({ id: call.id, at: this.api.now(), ...done });
				void this.pump();
			},
			(error) => {
				this.inflight.delete(call.id);
				if (this.stopped) return;
				if (this.context.abortSignal?.aborted) this.fail(error);
				else this.diverge(`call ${call.id} is ${describeCall(call)}: ${errorMessage(error)}`);
			},
		);
	}

	private async acquireToolSlot(): Promise<void> {
		if (this.activeToolCalls >= this.limits.maxConcurrentToolCalls) {
			await new Promise<void>((resolve) => this.toolCallWaiters.push(resolve));
		}
		this.activeToolCalls++;
	}

	private releaseToolSlot(): void {
		this.activeToolCalls = Math.max(0, this.activeToolCalls - 1);
		this.toolCallWaiters.shift()?.();
	}

	private async callTool(call: CodemodeHostCall, isReplay: boolean): Promise<CodemodeOutcome> {
		this.toolCallsIssued++;
		if (!isReplay && this.toolCallsIssued > this.limits.maxToolCalls) {
			const msg = `Script exceeded the maximum of ${this.limits.maxToolCalls} tool calls per run.`;
			const row = this.rows.get(call.id);
			if (row) {
				row.status = "error";
				row.error = msg;
			}
			return { ok: false, message: msg };
		}
		await this.acquireToolSlot();
		if (this.stopped) {
			this.releaseToolSlot();
			throw new Error("The script has ended");
		}
		const args = (call.args ?? {}) as JsonObject;
		let result: ToolExecutionResult & { durationMs?: number };
		try {
			result = await this.api.executeTool(call.name, args, this.context, { key: `c${call.id}` });
		} finally {
			this.releaseToolSlot();
		}
		// Defensive: the durable runner normally parks the nested call itself and never returns a
		// suspend result here (this await stays pending until the nested task settles). If one does
		// surface (direct tool harnesses), treat the call as parked on its approval, not settled.
		if ((result as { control?: { suspend?: unknown } }).control?.suspend === true) {
			this.parkedNested.add(call.id);
			return { ok: false, message: "Waiting for a person's approval." };
		}
		const structured = this.start.tools.find((tool) => tool.name === call.name)?.structured === true;
		const diagnostics = result.diagnostics ?? [];
		if (!structured && diagnostics.length > 0 && !this.stopped) this.noteTruncation(call, diagnostics);
		const outcome = outcomeOf(call.name, structured, { ...result, isError: result.isError === true, diagnostics });
		this.finishRow(call.id, outcome, { ...result, isError: result.isError === true, diagnostics });
		return outcome;
	}

	private startedRow(call: CodemodeHostCall): void {
		if (this.rows.has(call.id)) return;
		const outpost = extractOutpostLabel(call.args);
		this.rows.set(call.id, {
			id: call.id,
			name: call.name,
			args: previewArgs(call.args),
			status: "running",
			...(outpost ? { outpost } : {}),
		});
	}

	private finishRow(id: number, outcome: CodemodeOutcome, result: { isError: boolean; durationMs?: number; diagnostics: readonly { severity: string; message: string }[] }): void {
		const row = this.rows.get(id);
		if (!row) return;
		row.status = result.isError ? "error" : "ok";
		if (result.durationMs !== undefined) row.durationMs = result.durationMs;
		const errors = result.diagnostics.filter((d) => d.severity === "error");
		const error = !outcome.ok ? outcome.message : errors.map((d) => d.message).join("\n");
		if (result.isError && error !== "") row.error = cut(error, ERROR_PREVIEW_CHARS);
	}

	private noteTruncation(call: CodemodeHostCall, diagnostics: readonly { code?: string; message: string }[]): void {
		const truncated = diagnostics.find((note) => note.code === "truncated");
		if (!truncated) return;
		this.truncatedCalls++;
		if (this.truncations.length === MAX_TRUNCATION_EXAMPLES) {
			if (call.id > this.truncations[MAX_TRUNCATION_EXAMPLES - 1]!.id) return;
			this.truncations.pop();
		}
		const spill = diagnostics.find((note) => note.code === "full_output");
		let message = cut(`tools.${toCodemodeIdentifier(call.name)}: ${truncated.message}`, MAX_TRUNCATION_MESSAGE_CHARS);
		if (spill !== undefined) message += `\n${cut(spill.message, MAX_TRUNCATION_MESSAGE_CHARS)}`;
		this.truncations.push({ id: call.id, message });
		this.truncations.sort((a, b) => a.id - b.id);
	}

	private details(): PimCodemodeToolDetails {
		const calls = [...this.rows.values()]
			.sort((a, b) => a.id - b.id)
			.map((row) => (row.status === "running" ? { ...row, status: "cancelled" as const } : row));
		return { calls };
	}

	private async callGlobal(call: CodemodeHostCall): Promise<CodemodeOutcome> {
		try {
			if (DISCOVERY_GLOBALS.includes(call.name)) {
				return { ok: true, value: this.discover(call) };
			}
			if (call.name === INTERNAL_EMIT_IMAGE) {
				if (!isImageArtifactRef(call.args)) {
					return { ok: false, message: "image() artifact reference is invalid: expected an image artifact handle returned by a Pim tool." };
				}
				if (this.emittedArtifacts.length >= this.limits.maxImages) {
					return { ok: false, message: `Script exceeded the maximum of ${this.limits.maxImages} images emitted via image().` };
				}
				const { app, p } = await this.resolvePrincipal();
				// Authorize and verify SHA-256 + image signature eagerly so forged/unauthorized refs fail immediately in the script!
				const resolved = await resolveAuthorizedImageArtifact(app, p, call.args);
				this.emittedArtifacts.push(call.args);
				return {
					ok: true,
					value: {
						ok: true,
						artifactId: call.args.artifactId,
						path: resolved.path,
						mimeType: resolved.mimeType,
						bytes: resolved.bytes,
						sourceTool: resolved.sourceTool,
						...(resolved.outpost ? { outpost: resolved.outpost } : {}),
					},
				};
			}
			if (call.name === PUBLIC_LIST_OUTPOSTS) {
				const { app, p } = await this.resolvePrincipal();
				await app.identity.authz.enforce(p, "computer:use");
				const bus = this.options.relay ? await this.options.relay().catch(() => null) : null;
				if (bus) app.relay.useBus(bus);
				const outposts = await app.relay.listOutposts(p);
				return {
					ok: true,
					value: outposts.map((o) => ({
						id: o.id,
						name: o.name,
						online: o.online,
						incarnation: o.incarnation,
						platform: o.info?.platform ?? null,
						hostname: o.info?.hostname ?? null,
						browser: o.info?.browser != null,
						desktop: o.info?.desktop === true,
					})),
				};
			}
			if (call.name === INTERNAL_RESOLVE_OUTPOST) {
				const rawName = (call.args as { name?: unknown } | undefined)?.name;
				if (typeof rawName !== "string" || !rawName.trim()) {
					return { ok: false, message: "withOutpostContext(name, fn) requires a non-empty outpost name." };
				}
				const { app, p } = await this.resolvePrincipal();
				const bus = this.options.relay ? await this.options.relay().catch(() => null) : null;
				const resolved = await app.relay.resolveOutpost(p, rawName, "outpost", bus);
				return {
					ok: true,
					value: {
						outpostId: resolved.outpostId,
						incarnation: resolved.incarnation,
						label: resolved.name,
						info: resolved.computer.info
							? {
									hostname: resolved.computer.info.hostname,
									platform: resolved.computer.info.platform,
									arch: resolved.computer.info.arch,
									browser: resolved.computer.info.browser != null,
									desktop: resolved.computer.info.desktop,
								}
							: null,
					},
				};
			}
			if (call.name === INTERNAL_OUTPOST_CALL) {
				const method = Array.isArray(call.args) ? call.args[0] : undefined;
				return { ok: false, message: `Unknown outpost method ${JSON.stringify(method)}.` };
			}
			return { ok: false, message: `Unknown global ${call.name}` };
		} catch (error) {
			if (this.context.abortSignal?.aborted) throw error;
			return { ok: false, message: errorMessage(error) };
		}
	}

	private discover(call: CodemodeHostCall): unknown {
		const args = Array.isArray(call.args) ? call.args : [];
		const { namespaces, tools } = this.start;
		const namespaceOfTool = (name: string) => namespaces.find((ns) => ns.tools.includes(name));
		const matchesNamespace = (ns: { name: string }, query: string) => ns.name === query || toCodemodeIdentifier(ns.name) === toCodemodeIdentifier(query);

		if (call.name === "describeTool") {
			const [raw] = args;
			if (typeof raw !== "string") throw new Error("describeTool() expects a tool name");
			const stripped = raw.startsWith("outpost.") ? raw.slice("outpost.".length) : raw;
			const codingMethod = stripped.startsWith("coding.") ? stripped.slice("coding.".length) : null;
			const mapped = OUTPOST_METHOD_TO_TOOL[stripped] ?? (codingMethod ? CODING_HOST_METHOD_TO_TOOL[`coding${codingMethod[0]?.toUpperCase() ?? ""}${codingMethod.slice(1)}`] : undefined) ?? raw;
			return tools.find((tool) => tool.name === mapped || tool.jsName === mapped || tool.name === raw || tool.jsName === raw)?.description;
		}
		if (call.name === "describeNamespace") {
			const [name] = args;
			if (typeof name !== "string") throw new Error("describeNamespace() expects a namespace name");
			const ns = namespaces.find((candidate) => matchesNamespace(candidate, name));
			if (!ns) return undefined;
			return {
				name: ns.name,
				...(ns.description === undefined ? {} : { description: ns.description }),
				...(ns.instructions === undefined ? {} : { instructions: ns.instructions }),
				tools: ns.tools.map((tool) => toCodemodeIdentifier(tool)),
			};
		}
		const [query, options] = args as [unknown, { limit?: unknown; namespace?: unknown } | undefined];
		if (typeof query !== "string") throw new Error("searchTools() expects a query string");
		const limit = options?.limit ?? DEFAULT_SEARCH_LIMIT;
		if (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0) throw new Error("searchTools() limit must be a positive integer");
		const namespace = options?.namespace;
		if (namespace !== undefined && namespace !== null && typeof namespace !== "string") throw new Error("searchTools() namespace must be a string");
		const documents = tools.flatMap((tool) => {
			const own = namespaceOfTool(tool.name);
			if (typeof namespace === "string" && (own === undefined || !matchesNamespace(own, namespace))) return [];
			const namespaceText = own === undefined ? "" : [own.name, own.description ?? "", own.instructions ?? ""].join(" ");
			return [{ name: tool.name, text: tool.description, namespaceText }];
		});
		return rankTools(query, documents, limit).map((name) => {
			const tool = tools.find((candidate) => candidate.name === name)!;
			return { name: tool.jsName, description: tool.description };
		});
	}

	private async pump(): Promise<void> {
		if (this.committing || this.stopped) return;
		if (this.queue.length === 0 && this.acks.size === 0) return;
		this.committing = true;
		const batch = this.queue.splice(0);
		const acks = [...this.acks];
		this.acks.clear();

		// Enforce server-side journal entry & byte limits before committing.
		if (this.journalLength + batch.length > this.limits.maxJournalEntries) {
			this.committing = false;
			this.abortLimit(`Script exceeded the journal entry limit (${this.limits.maxJournalEntries} entries).`);
			return;
		}
		const batchBytes = batch.length > 0 ? JSON.stringify(batch).length : 0;
		if (this.journalBytes + batchBytes > this.limits.maxJournalBytes) {
			this.committing = false;
			this.abortLimit(`Script exceeded the journal size limit (${this.limits.maxJournalBytes} bytes).`);
			return;
		}

		try {
			await this.api.commit(async (tx) => {
				const journal = await tx.doc(PimCodemodeJournalDoc, this.api.taskId);
				for (const [seq, issued] of acks) {
					if (seq === 0) journal.firstIssued ??= issued;
					else {
						const entry = journal.entries[seq - 1];
						if (entry !== undefined && entry.issuedAfter === undefined) entry.issuedAfter = issued;
					}
				}
				for (const item of batch) {
					const entry: JournalEntry = {
						id: item.id,
						at: item.at,
						...(item.global === undefined ? {} : { global: item.global }),
					};
					journal.entries.push(copyJson(entry as unknown as JsonObject, { omitUndefinedProperties: true }) as unknown as JournalEntry);
				}
			}, this.context);
		} catch (error) {
			this.fail(error);
			return;
		}

		this.journalBytes += batchBytes;
		for (const [, issued] of acks) this.durableIssued = Math.max(this.durableIssued, issued);
		for (const item of batch) {
			this.journalLength++;
			if (!this.run.finished) this.deliverToVm(this.journalLength, item.at, item.id, item.outcome);
		}
		this.launchCovered();
		this.committing = false;
		void this.pump();
	}
}

export function createPimCodemodeTool(options: PimCodemodeExtensionOptions): ToolRegistration<typeof codemodeSchema> {
	return defineTool({
		name: CODEMODE_TOOL_NAME,
		description: pimCodemodeDescription(),
		parameters: codemodeSchema,
		outputLimits: OUTPUT_LIMITS,
		constrainedSampling: { type: "grammar", variants: { openai_lark: CODEMODE_SOURCE_GRAMMAR } },
		callers: ["model"],
		replay: "safe",
		execute: (args, api, context) => new PimCodemodeCall(options, api, context).execute(args.code),
		// Aborted while parked at the approval frontier: record the cancellation durably so a
		// late approval wake cannot resurrect the run. The nested approvals keep their own
		// lifecycle; nothing here completes or reissues them.
		cancel: async (_args, api, context) => {
			await api.commit(async (tx) => {
				const run = await tx.doc(PimCodemodeRunDoc, api.taskId);
				run.cancelled = true;
				run.result ??= copyJson(errorResult("Script cancelled while it was waiting for a host call.") as unknown as JsonObject, {
					omitUndefinedProperties: true,
				}) as JsonObject;
			}, context);
		},
	});
}

export function createPimCodemodeExtension(options: PimCodemodeExtensionOptions): Extension {
	return defineExtension({
		name: "codemode",
		tools: [createPimCodemodeTool(options)],
		sections: [
			section("codemode", (input) => pimCodemodeSection(input.agent.callable, input.agent.extensions, options.inlineBudget ?? DEFAULT_PIM_CODEMODE_INLINE_BUDGET)),
		],
	});
}
