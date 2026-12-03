// Amp's INTERNAL HTTPS API (POST /api/internal?<method>), the one the Amp CLI
// itself uses, is the only transport here. The documented /api/v2 rejects the
// sgamp_ access token with 401, so it is not used. No CLI, workspace or socket
// is involved, including while a turn is running.
//
// Verified live: resolveProjectByRepositoryURLs, createRemoteExecutorThread,
// getThreadTail, sendMessageToThread, archiveThread. There is no HTTP cancel:
// `stop` is archiveThread, which hides the thread but may NOT halt a running
// agent. `cancel` is the real Stop: a short-lived WebSocket to Amp's rivet
// gateway sending the JSON-RPC `client_cancel`. Only Authorization and content-type headers are sent;
// the CLI's x-amp-* headers were not needed.
import WebSocket from "ws";
import { OrbAuthError, OrbError, OrbLostError, OrbUnreachableError, OrbUnsupportedError, type OrbClient, type OrbMessage, type OrbMessageUsage, type OrbPart, type OrbStart, type OrbStatus, type OrbThread, type OrbUsage } from "./types";

export const AMP_HTTP_UNSUPPORTED = "not supported by Amp: archiving may not halt a running agent";
/**
 * Amp's rivet gateway public key. Not a secret: the same constant is embedded
 * for every user in the Amp CLI binary. When Amp rotates it the gateway closes
 * the socket 1008 `auth.invalid_token`; re-extract it with:
 *   strings $(readlink -f $(which amp)) | grep -oE 'pk_[A-Za-z0-9_]{60,}' | head -1
 */
export const AMP_RIVET_PUBLIC_KEY = "pk_9tm4qz3zrMerdZXTlBRLRsmJIzSQIPH24meKBqiL6vVpscTvc4w1YPiBgymXf9Az";
/** The Amp CLI version the cancel socket says it is. */
export const AMP_CLI_VERSION_LABEL = "0.0.1794600035-g3776ae";
const CANCEL_TIMEOUT_MS = 10_000;
const AMP_RIVET_KEY_REJECTED = "Amp rejected the rivet key (it may have rotated; see AMP_RIVET_PUBLIC_KEY)";

/** The part of a WebSocket that cancel uses; `ws`'s own WebSocket satisfies it. */
export interface AmpSocket {
	/** Only Workers sockets need it (before the first send); `ws` sockets are already open. */
	accept?(): void;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: "message" | "close" | "error", listener: (event: any) => void): void;
}
/**
 * Opens the outbound upgrade and answers once it has an outcome: status 101 with the socket, or the status of an HTTP refusal.
 * The default is `connectWebSocket`, which works on Node; a Workers-style `fetch` Upgrade can be injected instead.
 */
export type AmpConnect = (url: string, init: { headers: Record<string, string>; timeoutMs?: number }) => Promise<{ status: number; webSocket?: AmpSocket | null }>;
/** The states Amp's `getThreadTail` reports while a turn is active: the coarse `working` and the finer steps of a turn. */
const WORKING_STATES = ["working", "streaming", "tool_use", "running_tools"];
const KNOWN_STATES = [...WORKING_STATES, "idle", "awaiting_approval", "error"];

/** The default `AmpConnect`: Node's `fetch` refuses an Upgrade, so this opens a real WebSocket (`https:` becomes `wss:`) and answers when it is open or refused. */
export const connectWebSocket: AmpConnect = (url, init) => new Promise((resolve, reject) => {
	const protocols = (init.headers["Sec-WebSocket-Protocol"] ?? "").split(",").map((each) => each.trim()).filter(Boolean);
	const socket = new WebSocket(url.replace(/^http/, "ws"), protocols, { handshakeTimeout: init.timeoutMs, followRedirects: false });
	// The first outcome settles the promise; later errors only need a listener so they are not thrown.
	socket.on("error", reject);
	socket.on("open", () => resolve({ status: 101, webSocket: socket }));
	socket.on("unexpected-response", (request, response) => {
		response.resume();
		request.destroy();
		resolve({ status: response.statusCode ?? 0 });
	});
});
const DEFAULT_BASE = "https://ampcode.com";
/** Upper bound on a response body read, and on one transcript message's text. */
export const AMP_MAX_RESPONSE_BYTES = 2_000_000;
export const AMP_MAX_MESSAGE_CHARS = 64_000;
export const AMP_MAX_TOOL_VALUE_CHARS = 500;
export const AMP_MAX_TOOL_OUTPUT_CHARS = 32_000;
/** The windows of a thread's tail tried in turn, while a response is over the size cap. */
const TAIL_WINDOWS = [200, 80, 30, 10];

/** Stored in the thread DO. claim must atomically insert only when absent. */
export interface AmpHttpStore {
	get(key: string): Promise<unknown>;
	put(key: string, value: unknown): Promise<void>;
	claim(key: string, value: unknown): Promise<boolean>;
}
export type AmpHttpOptions = {
	store: AmpHttpStore;
	/** The existing coding vault's amp credential, sent as a Bearer token. */
	token: () => Promise<string | null>;
	fetch?: typeof fetch;
	now?: () => number;
	/** Defaults to https://ampcode.com. */
	baseUrl?: string;
	/** Opens the cancel WebSocket. Defaults to a `ws` connection (`connectWebSocket`). */
	connect?: AmpConnect;
	/** How long cancel waits for the answer. Defaults to 10s. */
	cancelTimeoutMs?: number;
};
type Progress = { startedAt: number; working: boolean; errorAt: number | null; lastState?: OrbStatus["state"]; minMessage?: number };
type StartRecord = { pending: true; failure?: string } | { thread: OrbThread };
type Retry = { attempts: number; at: number; failure?: string };
const redact = (text: string): string => text.replace(/sgamp_[A-Za-z0-9_.-]*/g, "[redacted]").replace(/eyJ[A-Za-z0-9_.-]+/g, "[redacted]").replace(/rivet_conn_params\.[^\s,"']*/g, "rivet_conn_params.[redacted]").replace(/Bearer\s+[^\s"',;]+/gi, "Bearer [redacted]");
const snippet = (text: string): string => redact(text).replace(/\s+/g, " ").trim().slice(0, 200);
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const timestamp = (value: unknown): number | null => {
	const n = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
	return Number.isFinite(n) ? n : null;
};
const userState = () => ({ currentlyVisibleFiles: [], timeZone: "UTC" });
const textContent = (text: string) => [{ type: "text", text }];

const cap = (text: string, max: number): string => text.length > max ? `${text.slice(0, max)}… [truncated]` : text;

/** Tool input as Pim stores a call's arguments: an object, with long values cut. */
function toolArguments(input: unknown): Record<string, unknown> {
	const source = input !== null && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : input === undefined || input === null ? {} : { input };
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(source)) {
		if (typeof value === "string") out[key] = cap(value, AMP_MAX_TOOL_VALUE_CHARS);
		else if (value !== null && typeof value === "object") {
			let json = "";
			try { json = JSON.stringify(value) ?? ""; } catch { /* unserializable */ }
			out[key] = json.length > AMP_MAX_TOOL_VALUE_CHARS ? cap(json, AMP_MAX_TOOL_VALUE_CHARS) : value;
		} else out[key] = value;
	}
	return out;
}

/** The text of a tool result's content: a string, or blocks (possibly nested) of text. */
function resultText(content: unknown, depth = 0): string {
	if (typeof content === "string") return content;
	if (depth > 4 || content === null || content === undefined) return "";
	if (Array.isArray(content)) return content.map((each) => resultText(each, depth + 1)).filter(Boolean).join("\n");
	const b = object(content);
	if (typeof b.text === "string") return b.text;
	for (const key of ["content", "output", "result", "message"]) if (b[key] !== undefined) return resultText(b[key], depth + 1);
	return "";
}

/**
 * Amp bills in credits, which its own pricing page equates with US dollars ("$2.50 deducted from your credits"). A message's `usage.credits` is therefore taken as dollars, unconverted and never priced by Pim.
 * Unverified against a live thread: change this one factor if Amp's credits turn out to be another unit.
 */
export const AMP_CREDIT_USD = 1;
const count = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

/** What an assistant message's `usage` block says it cost: dollars only when Amp reports credits, with the tokens it counted. Null when it says nothing usable. */
function messageUsage(value: unknown): OrbMessageUsage | null {
	const u = object(value);
	const credits = typeof u.credits === "number" && Number.isFinite(u.credits) && u.credits >= 0 ? u.credits : undefined;
	const usage: { -readonly [K in keyof OrbMessageUsage]: OrbMessageUsage[K] } = {};
	if (credits !== undefined) usage.usd = credits * AMP_CREDIT_USD;
	if (typeof u.model === "string" && u.model) usage.model = u.model.slice(0, 100);
	for (const [key, field] of [["input", "inputTokens"], ["output", "outputTokens"], ["cacheRead", "cacheReadInputTokens"], ["cacheWrite", "cacheCreationInputTokens"]] as const) {
		const n = count(u[field]);
		if (n !== undefined) usage[key] = n;
	}
	return Object.keys(usage).length ? usage : null;
}

const PENDING = new Set(["in-progress", "in_progress", "running", "queued", "pending"]);
const FAILED = new Set(["error", "failed", "cancelled", "canceled", "rejected", "rejected-by-user"]);
const present = (value: unknown): boolean => value !== undefined && value !== null && value !== false;
const jsonText = (value: unknown): string => { try { return JSON.stringify(value) ?? ""; } catch { return ""; } };

/** What a tool_result block answered, from its `content`, or Amp's `run: {status, result|error}`. */
function toolResultPart(b: Record<string, unknown>, names: Map<string, string>): OrbPart | "pending" | null {
	const id = [b.toolUseID, b.tool_use_id, b.toolUseId].find((each): each is string => typeof each === "string");
	if (id === undefined) return null;
	const run = object(b.run);
	const status = typeof run.status === "string" ? run.status : "";
	// A tool still running has not answered yet: its call shows without a result until it does.
	if (PENDING.has(status)) return "pending";
	const isError = b.is_error === true || b.isError === true || present(b.error) || present(run.error) || FAILED.has(status);
	let text = resultText(b.content) || resultText(run.result) || resultText(run.output);
	if (!text && isError) text = resultText(b.error) || resultText(run.error) || jsonText(b.error ?? run.error);
	if (!text && present(run.result)) text = jsonText(run.result);
	return { type: "toolResult", id, name: names.get(id) ?? "tool", text: cap(text, AMP_MAX_TOOL_OUTPUT_CHARS), isError };
}

/** Message words capped, and the tool steps apart; other block types become a short marker and never throw. */
function messageContent(content: unknown, names: Map<string, string>): { text: string; parts: OrbPart[] } {
	const words: string[] = [];
	const parts: OrbPart[] = [];
	for (const block of Array.isArray(content) ? content : typeof content === "string" ? [{ type: "text", text: content }] : []) {
		const b = object(block);
		if (b.type === "text" && typeof b.text === "string") { words.push(b.text); parts.push({ type: "text", text: b.text }); }
		else if (b.type === "thinking") {
			// Reasoning is shown apart from the message's words, which never carry it.
			if (typeof b.thinking === "string" && b.thinking.trim()) parts.push({ type: "thinking", text: cap(b.thinking, AMP_MAX_MESSAGE_CHARS) });
		} else if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
			const name = b.name.slice(0, 100);
			names.set(b.id, name);
			parts.push({ type: "toolCall", id: b.id, name, arguments: toolArguments(b.input) });
		} else if (b.type === "tool_result") {
			const part = toolResultPart(b, names);
			if (part === null) words.push("[tool_result]");
			else if (part !== "pending") parts.push(part);
		} else if (typeof b.type === "string") words.push(`[${b.type.slice(0, 40)}]`);
	}
	return { text: cap(words.join("\n"), AMP_MAX_MESSAGE_CHARS), parts };
}

export class AmpHttpOrbClient implements OrbClient {
	readonly id = "amp-http";
	readonly #fetch: typeof fetch;
	readonly #now: () => number;
	readonly #base: string;
	readonly #projects = new Map<string, string>();
	#lastStatus = 0;
	/** Whether the call in progress got as far as sending its request: before that, nothing can have been created. */
	#sent = false;
	#failure: string | undefined;
	constructor(readonly options: AmpHttpOptions) {
		this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
		this.#now = options.now ?? Date.now;
		this.#base = (options.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, "");
	}
	// `stop` is archiveThread (it may not halt a running agent); `cancel` is the real Stop, over a WebSocket.
	capabilities() { return { steer: true, stop: true, cancel: true, usage: false }; }
	async usage(_id: string): Promise<OrbUsage | null> { throw new OrbUnsupportedError("Amp's internal API reports no usage"); }

	async start(start: OrbStart): Promise<OrbThread> {
		const repositoryURL = repositoryUrl(start.project);
		const key = `amp:start:${start.idempotencyKey}`;
		const previous = await this.options.store.get(key) as StartRecord | null;
		if (previous && "thread" in previous) return previous.thread;
		// Resolving creates nothing, so a failure here never reserves the start.
		const projectID = await this.#project(repositoryURL);
		let agentMode = typeof start.mode === "string" ? start.mode.trim() : "";
		if (!agentMode) {
			const result = await this.#call("listAgentModes", { client: "model-picker" });
			const modes = (Array.isArray(result) ? result : []).map(object).filter((mode) => typeof mode.key === "string" && mode.key.trim());
			const selected = modes.find((mode) => object(mode.pickerModel).startsNewThreads === true) ?? modes[0];
			if (typeof selected?.key !== "string") throw new AmpRejectedError("Amp returned no model for new threads; choose a model in Amp or specify one in the coding profile");
			agentMode = selected.key;
		}
		if (previous || !await this.options.store.claim(key, { pending: true })) {
			const saved = await this.options.store.get(key) as StartRecord;
			if (saved && "thread" in saved) return saved.thread;
			// Amp has no idempotency key or lookup by caller key. A lost
			// response cannot safely be retried, even after a DO restart.
			const failure = saved && "pending" in saved ? saved.failure : undefined;
			throw new OrbError(`Amp start outcome is uncertain${failure ? ` (first attempt: ${failure})` : ""}; check Amp before starting another thread`, "orb_start_uncertain");
		}
		this.#failure = undefined;
		this.#sent = false;
		try {
			const result = object(await this.#call("createRemoteExecutorThread", {
				agentMode,
				...(typeof start.effort === "string" && start.effort.trim() ? { reasoningEffort: start.effort.trim() } : {}),
				content: textContent(start.prompt),
				features: [],
				userState: userState(),
				projectID,
				executeMode: true,
				threadMeta: { visibility: "private", sharedGroupIDs: [] },
			}));
			if (typeof result.threadID !== "string" || !result.threadID) {
				const failure = `invalid thread handle (status ${this.#lastStatus}): ${snippet(JSON.stringify(result))}`;
				this.#log("POST createRemoteExecutorThread", { status: this.#lastStatus, errMessage: "invalid thread handle" }, 0, 1);
				this.#failure = failure;
				throw new OrbError(`Amp returned an ${failure}; check Amp before starting another thread`, "orb_start_uncertain");
			}
			const handle = { threadId: result.threadID, url: typeof result.url === "string" ? result.url : `${this.#base}/threads/${result.threadID}` };
			// The handle is durable before the first poll.
			await this.options.store.put(key, { thread: handle });
			await this.options.store.put(`amp:progress:${handle.threadId}`, { startedAt: this.#now(), working: false, errorAt: null });
			return handle;
		} catch (error) {
			// Only a definitive rejection permits another create, or a failure before the request was sent (the token couldn't be read, the API is backing off): nothing was created then. Network failures,
			// malformed success responses and 5xx after the send leave the reservation intact.
			if (!this.#sent || error instanceof OrbAuthError || error instanceof AmpRateLimitError || error instanceof AmpBeforeSendError || error instanceof AmpRedirectError || error instanceof AmpRejectedError) await this.options.store.put(key, null);
			else await this.options.store.put(key, this.#failure ? { pending: true, failure: this.#failure } : { pending: true });
			throw error;
		}
	}

	async steer(id: string, message: string): Promise<void> {
		const result = object(await this.#call("sendMessageToThread", { threadID: id, content: textContent(message), userState: userState() }, id));
		const key = `amp:progress:${id}`;
		const progress = (await this.options.store.get(key)) as Progress | null;
		// A steer after the thread went idle starts a turn: an idle that Amp still reports from before it picked the message up isn't the turn's end.
		// A steer mid-turn leaves `working` as it is.
		if (progress?.lastState !== "idle") return;
		const cursor = Number.parseInt(String(result.latestCursor), 10);
		await this.options.store.put(key, { startedAt: this.#now(), working: false, errorAt: null, ...(Number.isFinite(cursor) ? { minMessage: cursor } : {}) } satisfies Progress);
	}

	/** Archives the thread. It may not halt a running agent (unverified). */
	async stop(id: string): Promise<void> {
		await this.#call("archiveThread", { thread: id, archived: true }, id);
	}

	/** Cancels the running turn without archiving: one attempt, never retried here. */
	async cancel(id: string): Promise<void> {
		const token = await this.options.token();
		if (token === null) throw new OrbAuthError("Connect Amp using the existing Amp Connect field on the coding page");
		let wsToken = "";
		const clean = (text: string): string => {
			let out = redact(text);
			for (const secret of [token, wsToken]) if (secret) out = out.split(secret).join("[redacted]");
			return out.replace(/\s+/g, " ").trim().slice(0, 200);
		};
		const fail = (error: unknown, what: string): never => {
			if (error instanceof OrbError) throw error;
			const message = clean(error instanceof Error ? error.message : String(error));
			console.warn(JSON.stringify({ event: "pim.coding.amp_cancel_failed", what, errMessage: message }));
			throw new OrbUnreachableError(`Amp cancel failed (${what}): ${message}`);
		};
		let response: Response;
		try {
			response = await this.#fetch(`${this.#base}/api/thread-actors`, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ threadId: id, usesThreadActors: true }) });
		} catch (error) { return fail(error, "thread-actors"); }
		let text = "";
		try { text = await readBounded(response); } catch { /* the status says enough */ }
		if (response.status === 401 || response.status === 403) throw new OrbAuthError(`Amp rejected the saved token (HTTP ${response.status})`);
		if (response.status === 404) throw new OrbLostError();
		if (!response.ok) {
			console.warn(JSON.stringify({ event: "pim.coding.amp_cancel_failed", what: "thread-actors", status: response.status }));
			throw new AmpCancelError(`Amp thread-actors failed (HTTP ${response.status}): ${clean(text).slice(0, 120)}`);
		}
		try { wsToken = String(object(JSON.parse(text)).wsToken ?? ""); } catch { /* handled below */ }
		if (!wsToken) throw new AmpCancelError("Amp thread-actors returned no wsToken");

		const params = encodeURIComponent(JSON.stringify({ wsToken, clientApplication: { type: "cli", name: "CLI", version: AMP_CLI_VERSION_LABEL }, interactiveClient: true, transport: "json-rpc" }));
		const protocols = ["rivet", "rivet_encoding.bare", "rivet_skip_ready_wait", `rivet_conn_params.${params}`];
		const query = `rvt-namespace=default&rvt-method=get&rvt-key=${encodeURIComponent(id)}&rvt-token=${AMP_RIVET_PUBLIC_KEY}&rvt-skip-ready-wait=true`;
		const url = `${this.#base}/actors/gateway/threadActor/websocket/?${query}`;
		const connect = this.options.connect ?? connectWebSocket;
		const timeoutMs = this.options.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS;
		let upgrade: Awaited<ReturnType<AmpConnect>>;
		try { upgrade = await connect(url, { headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": protocols.join(", ") }, timeoutMs }); } catch (error) { return fail(error, "upgrade"); }
		if (upgrade.status === 401 || upgrade.status === 403) throw new OrbAuthError(`Amp rejected the cancel connection (HTTP ${upgrade.status})`);
		const socket = upgrade.webSocket;
		if (upgrade.status !== 101 || !socket) throw new AmpCancelError(`Amp did not upgrade the cancel connection (HTTP ${upgrade.status}${socket ? "" : ", no webSocket"})`);

		const requestId = `pim-cancel-${crypto.randomUUID()}`;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await new Promise<void>((resolve, reject) => {
				timer = setTimeout(() => reject(new OrbUnreachableError(`Amp did not answer the cancel within ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
				socket.addEventListener("message", (event) => {
					const data = typeof event?.data === "string" ? event.data : null;
					let frame: Record<string, unknown>;
					try { frame = object(JSON.parse(data ?? "")); } catch { return; }
					if (frame.id !== requestId) return;
					const error = frame.error;
					if (error !== undefined && error !== null) {
						const message = clean(String(object(error).message ?? "error"));
						return reject(new AmpCancelError(`Amp refused the cancel: ${message}`));
					}
					if (object(frame.result).ok === true) resolve();
					else reject(new AmpCancelError("Amp answered the cancel without ok"));
				});
				socket.addEventListener("close", (event) => {
					const reason = clean(String(event?.reason ?? ""));
					if (event?.code === 1008 && /auth\.invalid_token/.test(reason)) reject(new AmpCancelError(AMP_RIVET_KEY_REJECTED));
					else reject(new OrbUnreachableError(`Amp closed the cancel connection (${event?.code ?? "?"}${reason ? `: ${reason}` : ""})`));
				});
				socket.addEventListener("error", () => reject(new OrbUnreachableError("Amp cancel connection failed")));
				try {
					socket.accept?.();
					socket.send(JSON.stringify({ jsonrpc: "2.0", id: requestId, method: "client_cancel", params: {} }));
				} catch (error) { reject(error); }
			});
		} catch (error) {
			return fail(error, "socket");
		} finally {
			clearTimeout(timer);
			try { socket.close(1000, "done"); } catch { /* already closed */ }
		}
	}

	async state(id: string): Promise<OrbStatus> {
		const { thread } = await this.#tail(id, 1);
		const agent = object(object(object(thread.data).meta).lastKnownAgentState);
		const key = `amp:progress:${id}`;
		const stored = (await this.options.store.get(key)) as Progress | null;
		const progress: Progress = stored ?? { startedAt: this.#now(), working: false, errorAt: null };
		const messageId = typeof agent.messageID === "number" ? agent.messageID : Number.parseInt(String(agent.messageID), 10);
		// Amp may have taken the steered message and finished before the first look: a newer message id says so.
		const advanced = progress.minMessage !== undefined && Number.isFinite(messageId) && messageId > progress.minMessage;
		let state: OrbStatus["state"] = "working";
		if (WORKING_STATES.includes(String(agent.state))) progress.working = true;
		if (agent.state === "idle" && (stored === null || progress.working || advanced || this.#now() - progress.startedAt >= 60_000)) state = "idle";
		if (agent.state === "awaiting_approval") state = "awaiting_approval";
		if (agent.state !== undefined && !KNOWN_STATES.includes(String(agent.state))) {
			// Unknown states are treated as still working, never as finished.
			console.warn(JSON.stringify({ event: "pim.coding.amp_http_unknown_state", state: snippet(String(agent.state)).slice(0, 60) }));
		}
		if (agent.state === "error") {
			progress.errorAt ??= this.#now();
			if (this.#now() - progress.errorAt >= 120_000) state = "error";
		} else progress.errorAt = null;
		if (state === "idle") delete progress.minMessage;
		progress.lastState = state;
		await this.options.store.put(key, progress);
		return { state, lastEventAt: timestamp(agent.updatedAt) };
	}

	async messages(id: string, o: { after?: string } = {}): Promise<readonly OrbMessage[]> {
		// The caller's cursor is a message id.
		const all = (await this.#read(id)).messages;
		const index = o.after ? all.findIndex((m) => m.id === o.after) : -1;
		return all.slice(index + 1);
	}

	/** A thread's latest messages and state read in one call, whoever started it: for reading an Amp thread that Pim holds no record of. */
	async readThread(id: string): Promise<{ threadId: string; url: string; title: string | null; state: OrbStatus["state"]; updatedAt: number | null; messages: readonly OrbMessage[] }> {
		const { thread, messages } = await this.#read(id);
		const agent = object(object(object(thread.data).meta).lastKnownAgentState);
		const state: OrbStatus["state"] = agent.state === "idle" ? "idle" : agent.state === "awaiting_approval" ? "awaiting_approval" : agent.state === "error" ? "error" : "working";
		const title = [thread.title, object(thread.data).title].find((each): each is string => typeof each === "string" && each !== "");
		return { threadId: id, url: `${this.#base}/threads/${id}`, title: title ?? null, state, updatedAt: timestamp(agent.updatedAt), messages };
	}

	/** The tail of the transcript as messages; a smaller window is tried when the response is over the size cap. */
	async #read(id: string): Promise<{ thread: Record<string, unknown>; messages: OrbMessage[] }> {
		let tail: { thread: Record<string, unknown>; messages: unknown[] } | undefined;
		for (const [index, limit] of TAIL_WINDOWS.entries()) {
			try { tail = await this.#tail(id, limit); break; } catch (error) {
				if (!(error instanceof AmpTooLargeError) || index === TAIL_WINDOWS.length - 1) throw error;
			}
		}
		const all: OrbMessage[] = [];
		const seen = new Set<string>();
		const names = new Map<string, string>();
		for (const value of tail!.messages) {
			const message = object(value);
			const messageId = typeof message.messageId === "string" ? message.messageId : typeof message.messageId === "number" ? String(message.messageId) : null;
			if (messageId === null || seen.has(messageId)) continue;
			seen.add(messageId);
			const { text, parts } = messageContent(message.content, names);
			const usage = message.role === "user" ? null : messageUsage(message.usage);
			all.push({ id: messageId, role: message.role === "user" ? "user" : "assistant", at: timestamp(message.createdAt) ?? 0, text, ...(parts.some((part) => part.type !== "text") ? { parts } : {}), ...(usage ? { usage } : {}) });
		}
		return { thread: tail!.thread, messages: all };
	}

	async #tail(id: string, limit: number): Promise<{ thread: Record<string, unknown>; messages: unknown[] }> {
		const result = object(await this.#call("getThreadTail", { thread: id, limit }, id));
		return { thread: object(result.thread), messages: Array.isArray(result.messages) ? result.messages : [] };
	}

	async #project(repositoryURL: string): Promise<string> {
		const cached = this.#projects.get(repositoryURL);
		if (cached) return cached;
		const key = `amp:project:${repositoryURL}`;
		const saved = await this.options.store.get(key);
		if (typeof saved === "string" && saved) { this.#projects.set(repositoryURL, saved); return saved; }
		const result = object(await this.#call("resolveProjectByRepositoryURLs", { repositoryURLs: [repositoryURL] }));
		if (typeof result.projectID !== "string" || !result.projectID) throw new AmpRejectedError("Amp has no project for this repository; connect it in Amp first");
		this.#projects.set(repositoryURL, result.projectID);
		await this.options.store.put(key, result.projectID);
		return result.projectID;
	}

	/** One internal API call. Returns the `result` of an `{"ok":true}` answer. `scope` is the thread the call is about, if any. */
	async #call(method: string, params: Record<string, unknown>, scope = ""): Promise<unknown> {
		const token = await this.options.token();
		if (token === null) throw new OrbAuthError("Connect Amp using the existing Amp Connect field on the coding page");
		const clean = (text: string): string => {
			let out = redact(text);
			if (token) out = out.split(token).join("[redacted]");
			return out.replace(/\s+/g, " ").trim();
		};
		const key = `amp:retry:${method}:${scope}`;
		const retry = await this.options.store.get(key) as Retry | null;
		if (retry && retry.attempts > 6) throw new OrbError("Amp API retry limit reached", "orb_retry_exhausted");
		if (retry && retry.at > this.#now()) throw new AmpBeforeSendError("Amp API is backing off", retry.at - this.#now());
		let response: Response;
		const began = this.#now();
		const op = `POST ${method}`;
		const attempt = (retry?.attempts ?? 0) + 1;
		try {
			this.#sent = true;
			response = await this.#fetch(`${this.#base}/api/internal?${method}`, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ method, params }) });
		} catch (error) {
			const elapsedMs = this.#now() - began;
			const errName = error instanceof Error ? error.name : "Error";
			const errMessage = clean(error instanceof Error ? error.message : String(error)).slice(0, 200);
			this.#log(op, { errName, errMessage }, elapsedMs, attempt);
			return this.#retry(key, retry, null, `${errMessage} after ${elapsedMs}ms`);
		}
		this.#lastStatus = response.status;
		const elapsedMs = this.#now() - began;
		// Never follow redirects (the bearer token must not reach another host).
		// Workers rejects redirect:"error", so detect them after the fact.
		if ((response.type as string) === "opaqueredirect" || (response.status >= 300 && response.status <= 399)) {
			this.#log(op, { status: response.status, errMessage: "redirected" }, elapsedMs, attempt);
			await response.body?.cancel().catch(() => {});
			throw new AmpRedirectError(`Amp API redirected (status ${response.status}); refusing to follow`);
		}
		let text: string;
		try { text = await readBounded(response); } catch (error) {
			if (error instanceof AmpTooLargeError) { this.#log(op, { status: response.status, errMessage: "response too large" }, elapsedMs, attempt); throw error; }
			text = "";
		}
		if (response.status === 401 || response.status === 403) {
			const body = clean(text).slice(0, 500);
			const headers: Record<string, string> = {};
			for (const name of ["www-authenticate", "x-request-id", "cf-ray"]) {
				const value = response.headers.get(name);
				if (value) headers[name] = clean(value).slice(0, 200);
			}
			this.#log(op, { status: response.status, ...(body ? { errMessage: body } : {}), ...(Object.keys(headers).length ? { headers } : {}) }, elapsedMs, attempt);
			throw new OrbAuthError(`Amp rejected the saved token (HTTP ${response.status})${body ? `: ${body}` : ""}`);
		}
		if (response.status === 404) throw new OrbLostError();
		if (!response.ok) {
			const body = clean(text).slice(0, 200);
			this.#log(op, { status: response.status, ...(body ? { errMessage: body } : {}) }, elapsedMs, attempt);
			const failure = `HTTP ${response.status}${body ? `: ${body}` : ""} after ${elapsedMs}ms`;
			if (response.status === 429 || response.status >= 500) return this.#retry(key, retry, response, failure);
			this.#failure = failure;
			throw new AmpRejectedError(`Amp API rejected the request (${response.status}${body ? `: ${body}` : ""})`);
		}
		await this.options.store.put(key, null);
		let answer: Record<string, unknown>;
		try { answer = object(JSON.parse(text)); } catch {
			const body = clean(text).slice(0, 200);
			const detail = `invalid JSON (status ${response.status}${body ? `: ${body}` : ""})`;
			this.#log(op, { status: response.status, errMessage: "invalid JSON" }, elapsedMs, attempt);
			this.#failure = `${detail} after ${elapsedMs}ms`;
			throw new OrbError(`Amp API returned ${detail}`, "orb_request");
		}
		if (answer.ok === false) {
			const error = object(answer.error);
			const code = typeof error.code === "string" ? clean(error.code).slice(0, 60) : "error";
			const message = typeof error.message === "string" ? clean(error.message).slice(0, 200) : "";
			this.#log(op, { status: response.status, errMessage: `${code}${message ? `: ${message}` : ""}` }, elapsedMs, attempt);
			if (/unauthori[sz]ed|forbidden/i.test(code)) throw new OrbAuthError(`Amp rejected the saved token (${code})${message ? `: ${message}` : ""}`);
			if (scope && /not[-_ ]?found/i.test(code)) throw new OrbLostError();
			this.#failure = `${code}${message ? `: ${message}` : ""}`;
			throw new AmpRejectedError(`Amp API rejected the request (${code}${message ? `: ${message}` : ""})`);
		}
		if (answer.ok !== true) {
			this.#log(op, { status: response.status, errMessage: "unexpected response shape" }, elapsedMs, attempt);
			this.#failure = `unexpected response shape (status ${response.status})`;
			throw new OrbError(`Amp API returned an unexpected response (status ${response.status})`, "orb_request");
		}
		return answer.result;
	}

	#log(op: string, detail: { status?: number; errName?: string; errMessage?: string; headers?: Record<string, string> }, elapsedMs: number, attempt: number): void {
		console.warn(JSON.stringify({ event: "pim.coding.amp_http_failed", op, ...detail, elapsedMs, attempt }));
	}

	async #retry(key: string, retry: Retry | null, response: Response | null, failure: string): Promise<never> {
		this.#failure = failure;
		const attempts = (retry?.attempts ?? 0) + 1;
		if (attempts > 6) {
			await this.options.store.put(key, { attempts, at: 0, failure });
			throw new OrbError("Amp API retry limit reached", "orb_retry_exhausted");
		}
		const header = response?.headers.get("Retry-After");
		const seconds = header ? Number(header) : NaN;
		const requested = header ? (Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - this.#now()) : 0;
		const delay = Math.max(15_000 * 2 ** (attempts - 1), Number.isFinite(requested) ? requested : 0);
		await this.options.store.put(key, { attempts, at: this.#now() + delay, failure });
		throw response?.status === 429 ? new AmpRateLimitError("Amp API is rate limited", delay) : new OrbUnreachableError(`Amp API is temporarily unavailable (${failure})`, delay);
	}
}
/** A cancel Amp refused or could not carry out; the message is already redacted. */
export class AmpCancelError extends OrbError { constructor(message: string) { super(message, "orb_request"); this.name = "AmpCancelError"; } }
class AmpRateLimitError extends OrbUnreachableError {}
class AmpBeforeSendError extends OrbUnreachableError {}
class AmpRedirectError extends OrbError { constructor(message: string) { super(message, "orb_request"); } }
/** A definitive refusal (4xx or ok:false): nothing was created. */
class AmpRejectedError extends OrbError { constructor(message: string) { super(message, "orb_request"); } }
class AmpTooLargeError extends OrbError { constructor() { super("Amp API response exceeded the size cap", "orb_request"); } }

/** Reads a body up to the cap, so a huge transcript cannot exhaust memory. */
async function readBounded(response: Response): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return "";
	const decoder = new TextDecoder();
	let size = 0;
	let out = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > AMP_MAX_RESPONSE_BYTES) { await reader.cancel().catch(() => {}); throw new AmpTooLargeError(); }
		out += decoder.decode(value, { stream: true });
	}
	return out + decoder.decode();
}

/** Amp resolves a project from a repository URL; `namespace/name` is taken as a GitHub repository. */
export function repositoryUrl(project: string): string {
	if (/^[^/:\s]+\/[^/\s]+$/.test(project)) return `https://github.com/${project.replace(/\.git$/, "")}`;
	try {
		const url = new URL(project);
		const name = url.pathname.replace(/^\//, "").replace(/\.git$/, "");
		if (url.protocol === "https:" && /^[^/]+\/[^/]+$/.test(name)) return `https://${url.host}/${name}`;
	} catch { /* Report a safe validation error, never the caller's URL. */ }
	throw new OrbError("Amp requires a project named namespace/name or an https repository URL", "orb_request");
}
