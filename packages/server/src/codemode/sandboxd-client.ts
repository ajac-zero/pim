/**
 * TypeScript client for the sandboxd sidecar (`services/sandboxd`), the codemode sandbox
 * adapter that routes Pim's existing codemode engine to it, and the persistent-REPL manager
 * that keeps per-conversation REPL sessions alive across sandboxd evictions by persisting
 * snapshot bytes (plus the turn history needed to rebuild around them) in the ObjectStore.
 *
 * The wire protocol is JSON frames over one multiplexed WebSocket: requests carry an `id`,
 * host-tool calls made by the script arrive as `tool_call` frames correlated by that id, and
 * the client answers them with `tool_result` / `tool_error` frames so the VM can resume.
 */
import { createHash } from "node:crypto";
import type {
	CodemodeExecuteOptions,
	CodemodeOutputItem,
	CodemodeResult,
	CodemodeRun,
	CodemodeRunOptions,
	CodemodeSandboxBaseOptions,
} from "@earendil-works/pi-codemode/portable";
import { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import type {
	CodemodeError,
	HostToWorkerMessage,
	VmStartData,
	WorkerToHostMessage,
} from "@earendil-works/pi-codemode/portable";
import type { ObjectStore } from "@pim/contracts/platform";

/** Resource limits a client may ask sandboxd for; unset fields take the server defaults. */
export type SandboxdLimits = {
	readonly maxHeapBytes?: number;
	readonly sliceMs?: number;
	readonly timeoutMs?: number;
	readonly maxOutputBytes?: number;
	readonly maxSourceBytes?: number;
};

/** A tool the script reaches as `tools.<jsName>(args)`; `jsName` defaults to `name`. */
export type SandboxdToolDecl = {
	readonly name: string;
	readonly jsName?: string;
	readonly description?: string;
};

/** A host global the script calls by bare name; `spread` passes every argument as an array. */
export type SandboxdGlobalDecl = {
	readonly name: string;
	readonly spread?: boolean;
};

/** One piece of script output, in the order the script produced it. */
export type SandboxdOutputItem =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "console"; readonly text: string }
	| { readonly kind: "image"; readonly data: string; readonly mimeType: string };

export type SandboxdDiag = {
	readonly kind: string;
	readonly message: string;
	readonly location?: readonly [number, number];
};

/** The outcome of one execution or REPL turn, as sandboxd reports it. */
export type SandboxdExecResult = {
	readonly ok: boolean;
	readonly value?: unknown;
	readonly output: SandboxdOutputItem[];
	readonly logs: string[];
	readonly warnings: SandboxdDiag[];
	readonly error?: SandboxdDiag;
	readonly stats: { readonly durationMs: number; readonly heapBytes?: number };
	readonly storeWrites: { readonly set: Record<string, unknown>; readonly delete: string[] };
	readonly limits: Required<SandboxdLimits>;
};

/** A host call the script made, handed to the client's dispatcher while it runs. */
export type SandboxdHostCall = {
	readonly requestId: string;
	readonly toolCallId: string;
	readonly target: "tool" | "global";
	readonly name: string;
	readonly args: unknown;
};

/**
 * Answers one host call. Returning a value completes the call in the script; throwing an
 * `Error` fails it with that message (extra own properties on the error, and a non-`Error`
 * name, cross to the script's error object).
 */
export type SandboxdToolHandler = (call: SandboxdHostCall) => Promise<unknown> | unknown;

/**
 * A VM-quiescence report from sandboxd: the script has made `issued` host calls in total and
 * consumed `settled` of the replies sent to it, and it can make no more progress until another
 * reply arrives. Emitted whenever the VM stalls on its outstanding calls.
 */
export type SandboxdIdle = {
	readonly issued: number;
	readonly settled: number;
};

/** The subset of the WebSocket API the client needs, so tests can inject a fake transport. */
export interface SandboxdWebSocketLike {
	send(data: string): void;
	close(): void;
	addEventListener(type: "open" | "close" | "error", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

export type SandboxdSocketFactory = (url: string) => SandboxdWebSocketLike;

/** The HTTP fetch `healthz()`/`status()` use, so a Durable Object binding can serve them too. */
export type SandboxdHttpFetch = (input: string, init?: RequestInit) => Promise<Response>;

function defaultSocketFactory(url: string): SandboxdWebSocketLike {
	const ctor = (globalThis as { WebSocket?: new (url: string) => SandboxdWebSocketLike }).WebSocket;
	if (!ctor) throw new Error("No global WebSocket available; pass a socketFactory to SandboxdClient.");
	return new ctor(url);
}

/** A protocol-level failure reported by sandboxd (`ok: false`), or a transport failure. */
export class SandboxdError extends Error {
	readonly kind: string;
	readonly code?: string;

	constructor(kind: string, message: string, code?: string) {
		super(message);
		this.name = "SandboxdError";
		this.kind = kind;
		if (code !== undefined) this.code = code;
	}
}

export type SandboxdClientOptions = {
	/** Base URL or full `/v1/ws` URL, e.g. `ws://sandboxd:8080`. */
	readonly url: string;
	/** Shared secret (`PIM_SANDBOXD_SECRET`); sent as a query parameter on upgrade. */
	readonly secret?: string;
	readonly socketFactory?: SandboxdSocketFactory;
	readonly httpFetch?: SandboxdHttpFetch;
	/** Total budget for one `connect()`, spent retrying transient pre-open failures (default 10s). */
	readonly connectTimeoutMs?: number;
	/** First delay between connect attempts; doubles each retry (default 100ms). */
	readonly connectRetryBaseMs?: number;
	/** Cap on the delay between connect attempts (default 2s). */
	readonly connectRetryMaxMs?: number;
};

type PendingRequest = {
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: unknown) => void;
	readonly onToolCall?: SandboxdToolHandler;
	readonly onIdle?: (idle: SandboxdIdle) => void;
	cancelled: boolean;
};

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_CONNECT_RETRY_BASE_MS = 100;
const DEFAULT_CONNECT_RETRY_MAX_MS = 2_000;

/**
 * A multiplexed sandboxd client: one WebSocket carries any number of concurrent requests,
 * each answering the script's host calls through its own handler. A dropped socket fails
 * the in-flight requests and the next request reconnects.
 */
export class SandboxdClient {
	readonly #url: string;
	readonly #secret: string | undefined;
	readonly #factory: SandboxdSocketFactory;
	readonly #httpFetch: SandboxdHttpFetch | undefined;
	readonly #connectTimeoutMs: number;
	readonly #connectRetryBaseMs: number;
	readonly #connectRetryMaxMs: number;
	#socket: SandboxdWebSocketLike | undefined;
	#connecting: Promise<void> | undefined;
	/** Aborts the shared connect loop (and its backoff sleep) when `close()` is called. */
	#connectAbort: AbortController | undefined;
	#nextId = 0;
	readonly #pending = new Map<string, PendingRequest>();
	#closed = false;

	/** Called when sandboxd evicts an idle session, with the snapshot it saved for it. */
	onSessionEvicted: ((event: { sessionId: string; snapshotBase64: string; buildHash: string }) => void) | undefined;

	constructor(options: SandboxdClientOptions) {
		this.#url = options.url;
		this.#secret = options.secret;
		this.#factory = options.socketFactory ?? defaultSocketFactory;
		this.#httpFetch = options.httpFetch;
		this.#connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
		this.#connectRetryBaseMs = options.connectRetryBaseMs ?? DEFAULT_CONNECT_RETRY_BASE_MS;
		this.#connectRetryMaxMs = options.connectRetryMaxMs ?? DEFAULT_CONNECT_RETRY_MAX_MS;
	}

	get #wsUrl(): string {
		const base = this.#url.endsWith("/v1/ws") ? this.#url : `${this.#url.replace(/\/$/, "")}/v1/ws`;
		if (!this.#secret) return base;
		const separator = base.includes("?") ? "&" : "?";
		return `${base}${separator}secret=${encodeURIComponent(this.#secret)}`;
	}

	get #httpBase(): string {
		return this.#wsUrl.replace(/^ws:/, "http:").replace(/^wss:/, "https:").replace(/\/v1\/ws(\?.*)?$/, "");
	}

	/**
	 * Connects if needed, retrying transient pre-open failures (a refused or timed-out socket,
	 * as when sandboxd is briefly restarting) with bounded exponential backoff until the
	 * `connectTimeoutMs` budget is spent. Failures after the socket opens are never retried
	 * here: in-flight requests keep their existing dropped-connection semantics and the next
	 * request reconnects. A caller's `signal` abandons only its own wait: other callers
	 * sharing the same underlying connect are unaffected.
	 */
	async connect(options: { signal?: AbortSignal } = {}): Promise<void> {
		const signal = options.signal;
		if (signal?.aborted) throw abortError(signal);
		if (this.#socket) return;
		if (!this.#connecting) {
			this.#closed = false;
			const abort = new AbortController();
			this.#connectAbort = abort;
			const connecting = this.#connectLoop(abort.signal);
			this.#connecting = connecting;
			void connecting.then(
				() => {
					if (this.#connecting === connecting) this.#connecting = undefined;
				},
				() => {
					if (this.#connecting === connecting) this.#connecting = undefined;
				},
			);
		}
		const connecting = this.#connecting;
		if (!signal) return connecting;
		// Race this caller against its own signal only: abandoning the wait must not cancel
		// the shared loop the other callers are still waiting on.
		return new Promise<void>((resolve, reject) => {
			const onAbort = () => reject(abortError(signal));
			signal.addEventListener("abort", onAbort, { once: true });
			connecting.then(
				() => {
					signal.removeEventListener("abort", onAbort);
					resolve();
				},
				(error: unknown) => {
					signal.removeEventListener("abort", onAbort);
					reject(error);
				},
			);
		});
	}

	/** The shared connect loop: attempts until one opens, the budget is spent, or `close()` aborts it. */
	async #connectLoop(signal: AbortSignal): Promise<void> {
		const deadline = Date.now() + this.#connectTimeoutMs;
		let delay = this.#connectRetryBaseMs;
		try {
			for (;;) {
				if (signal.aborted) throw new SandboxdError("transport", "sandboxd client closed.");
				let socket: SandboxdWebSocketLike;
				try {
					socket = this.#factory(this.#wsUrl);
				} catch {
					// A factory that throws before any socket exists is one more failed attempt.
					await this.#connectBackoff(
						deadline,
						delay,
						signal,
						new SandboxdError("transport", `Failed to connect to sandboxd at ${this.#url}.`),
					);
					delay = Math.min(delay * 2, this.#connectRetryMaxMs);
					continue;
				}
				socket.addEventListener("message", (event) => this.#onMessage(event.data));
				socket.addEventListener("close", () => {
					if (this.#socket === socket) {
						this.#socket = undefined;
						this.#failPending(new SandboxdError("transport", "sandboxd connection closed."));
					}
				});
				try {
					await this.#awaitOpen(socket, Math.max(0, deadline - Date.now()), signal);
				} catch (error) {
					if (signal.aborted) throw new SandboxdError("transport", "sandboxd client closed.");
					await this.#connectBackoff(deadline, delay, signal, error);
					delay = Math.min(delay * 2, this.#connectRetryMaxMs);
					continue;
				}
				// `close()` in the same tick after `open` fired must win over this assignment:
				// the socket is closed and never installed, so no later request uses it.
				if (signal.aborted) {
					try {
						socket.close();
					} catch {
						// The socket is already gone; closing must not throw.
					}
					throw new SandboxdError("transport", "sandboxd client closed.");
				}
				this.#socket = socket;
				return;
			}
		} finally {
			if (this.#connectAbort?.signal === signal) this.#connectAbort = undefined;
		}
	}

	/** Waits out one backoff delay, or throws `failure` once the connect budget is spent. */
	async #connectBackoff(deadline: number, delay: number, signal: AbortSignal, failure: unknown): Promise<void> {
		if (signal.aborted) throw new SandboxdError("transport", "sandboxd client closed.");
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw failure;
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			}, Math.min(delay, remaining));
			const onAbort = () => {
				clearTimeout(timer);
				reject(new SandboxdError("transport", "sandboxd client closed."));
			};
			signal.addEventListener("abort", onAbort, { once: true });
		});
		if (signal.aborted) throw new SandboxdError("transport", "sandboxd client closed.");
		if (Date.now() >= deadline) throw failure;
	}

	/** Resolves when `socket` opens; rejects on a pre-open error/close, its attempt timeout, or `close()`. */
	#awaitOpen(socket: SandboxdWebSocketLike, timeoutMs: number, signal: AbortSignal): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			let settled = false;
			const finish = (complete: () => void) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
				complete();
			};
			const timer = setTimeout(() => {
				finish(() => {
					try {
						socket.close();
					} catch {
						// Closing an already-dead socket must not mask the timeout.
					}
					reject(new SandboxdError("transport", `Timed out connecting to sandboxd at ${this.#url}.`));
				});
			}, timeoutMs);
			const onAbort = () => {
				finish(() => {
					try {
						socket.close();
					} catch {
						// The socket is already gone; closing must not throw.
					}
					reject(new SandboxdError("transport", "sandboxd client closed."));
				});
			};
			signal.addEventListener("abort", onAbort, { once: true });
			socket.addEventListener("open", () => finish(resolve));
			socket.addEventListener("error", () =>
				finish(() => reject(new SandboxdError("transport", `Failed to connect to sandboxd at ${this.#url}.`))),
			);
			socket.addEventListener("close", () =>
				finish(() => reject(new SandboxdError("transport", `Failed to connect to sandboxd at ${this.#url}.`))),
			);
		});
	}

	async close(): Promise<void> {
		this.#closed = true;
		// Stop a connecting loop (including its backoff sleep) at once; its waiters reject with
		// the closed error above, and the loop clears `#connecting` itself when it settles.
		this.#connectAbort?.abort();
		const socket = this.#socket;
		this.#socket = undefined;
		this.#failPending(new SandboxdError("transport", "sandboxd client closed."));
		try {
			socket?.close();
		} catch {
			// The socket is already gone; closing must not throw.
		}
	}

	#failPending(error: SandboxdError): void {
		for (const pending of this.#pending.values()) pending.reject(error);
		this.#pending.clear();
	}

	#send(frame: Record<string, unknown>): void {
		this.#socket?.send(JSON.stringify(frame));
	}

	async request<T>(
		op: string,
		payload: Record<string, unknown> = {},
		options: { signal?: AbortSignal; onToolCall?: SandboxdToolHandler; onIdle?: (idle: SandboxdIdle) => void } = {},
	): Promise<T> {
		if (options.signal?.aborted) throw abortError(options.signal);
		await this.connect({ ...(options.signal ? { signal: options.signal } : {}) });
		if (options.signal?.aborted) throw abortError(options.signal);
		const id = `req-${++this.#nextId}`;
		return new Promise<T>((resolvePromise, rejectPromise) => {
			const cleanup = () => options.signal?.removeEventListener("abort", onAbort);
			const pending: PendingRequest = {
				resolve: (value) => {
					cleanup();
					resolvePromise(value as T);
				},
				reject: (error) => {
					cleanup();
					rejectPromise(error);
				},
				...(options.onToolCall ? { onToolCall: options.onToolCall } : {}),
				...(options.onIdle ? { onIdle: options.onIdle } : {}),
				cancelled: false,
			};
			this.#pending.set(id, pending);
			const onAbort = () => {
				pending.cancelled = true;
				this.#send({ type: "cancel", requestId: id });
				rejectPromise(abortError(options.signal));
			};
			options.signal?.addEventListener("abort", onAbort, { once: true });
			this.#send({ type: "request", id, op, ...payload });
		});
	}

	#onMessage(data: unknown): void {
		if (typeof data !== "string") return;
		let frame: Record<string, unknown>;
		try {
			frame = JSON.parse(data) as Record<string, unknown>;
		} catch {
			return;
		}
		switch (frame.type) {
			case "response": {
				const id = String(frame.id ?? "");
				const pending = this.#pending.get(id);
				if (!pending) return;
				this.#pending.delete(id);
				if (frame.ok === true) pending.resolve(frame.result);
				else {
					const error = (frame.error ?? {}) as { kind?: unknown; message?: unknown; code?: unknown };
					pending.reject(
						new SandboxdError(
							typeof error.kind === "string" ? error.kind : "sandboxd",
							typeof error.message === "string" ? error.message : "sandboxd request failed",
							typeof error.code === "string" ? error.code : undefined,
						),
					);
				}
				return;
			}
			case "tool_call": {
				const requestId = String(frame.requestId ?? "");
				const pending = this.#pending.get(requestId);
				const toolCallId = String(frame.toolCallId ?? "");
				const call: SandboxdHostCall = {
					requestId,
					toolCallId,
					target: frame.target === "global" ? "global" : "tool",
					name: String(frame.name ?? ""),
					args: frame.args,
				};
				if (!pending || pending.cancelled || !pending.onToolCall) {
					this.#send({
						type: "tool_error",
						requestId,
						toolCallId,
						message: pending?.cancelled ? "execution cancelled" : "no host tool handler for this request",
					});
					return;
				}
				// Invoke the handler synchronously in frame order: deferring it behind a microtask
				// lets a following idle frame (arriving in the same burst) overtake the calls it
				// describes, so the host would ack calls it has not been handed yet.
				let reply: Promise<unknown>;
				try {
					reply = Promise.resolve(pending.onToolCall!(call));
				} catch (error) {
					reply = Promise.reject(error);
				}
				void reply.then(
					(value) => this.#send({ type: "tool_result", requestId, toolCallId, value: value ?? null }),
					(error: unknown) => {
						const failure = toolFailureFrame(error);
						this.#send({ type: "tool_error", requestId, toolCallId, ...failure });
					},
				);
				return;
			}
			case "idle": {
				const pending = this.#pending.get(String(frame.requestId ?? ""));
				const issued = frame.issued;
				const settled = frame.settled;
				if (pending && !pending.cancelled && pending.onIdle && Number.isInteger(issued) && Number.isInteger(settled)) {
					pending.onIdle({ issued: issued as number, settled: settled as number });
				}
				return;
			}
			case "session_evicted": {
				this.onSessionEvicted?.({
					sessionId: String(frame.sessionId ?? ""),
					snapshotBase64: String(frame.snapshotBase64 ?? ""),
					buildHash: String(frame.buildHash ?? ""),
				});
				return;
			}
			default:
		}
	}

	/** Runs one stateless program; `onToolCall` answers every host call it makes. */
	async execute(
		options: {
			code: string;
			typescript?: boolean;
			tools?: SandboxdToolDecl[];
			globals?: SandboxdGlobalDecl[];
			prelude?: boolean;
			store?: Record<string, unknown>;
			startedAt?: number;
			seed?: number;
			limits?: SandboxdLimits;
			signal?: AbortSignal;
			onIdle?: (idle: SandboxdIdle) => void;
		},
		onToolCall?: SandboxdToolHandler,
	): Promise<SandboxdExecResult> {
		return this.request<SandboxdExecResult>(
			"execute",
			{
				code: options.code,
				...(options.typescript !== undefined ? { typescript: options.typescript } : {}),
				...(options.tools !== undefined ? { tools: options.tools } : {}),
				...(options.globals !== undefined ? { globals: options.globals } : {}),
				...(options.prelude !== undefined ? { prelude: options.prelude } : {}),
				...(options.store !== undefined ? { store: options.store } : {}),
				...(options.startedAt !== undefined ? { startedAt: options.startedAt } : {}),
				...(options.seed !== undefined ? { seed: options.seed } : {}),
				...(options.limits !== undefined ? { limits: options.limits } : {}),
			},
			{
				...(options.signal ? { signal: options.signal } : {}),
				...(onToolCall ? { onToolCall } : {}),
				...(options.onIdle ? { onIdle: options.onIdle } : {}),
			},
		);
	}

	async sessionCreate(options: {
		sessionId?: string;
		tools?: SandboxdToolDecl[];
		globals?: SandboxdGlobalDecl[];
		typescript?: boolean;
		prelude?: boolean;
		store?: Record<string, unknown>;
		startedAt?: number;
		seed?: number;
		limits?: SandboxdLimits;
	}): Promise<{ sessionId: string; created: boolean; buildHash: string; limits: Required<SandboxdLimits> }> {
		return this.request("session_create", { ...options });
	}

	async sessionEval(
		sessionId: string,
		code: string,
		options: { typescript?: boolean; limits?: SandboxdLimits; signal?: AbortSignal; onIdle?: (idle: SandboxdIdle) => void } = {},
		onToolCall?: SandboxdToolHandler,
	): Promise<SandboxdExecResult & { sessionId: string; turns: number; live: boolean }> {
		return this.request(
			"session_eval",
			{
				sessionId,
				code,
				...(options.typescript !== undefined ? { typescript: options.typescript } : {}),
				...(options.limits !== undefined ? { limits: options.limits } : {}),
			},
			{
				...(options.signal ? { signal: options.signal } : {}),
				...(onToolCall ? { onToolCall } : {}),
				...(options.onIdle ? { onIdle: options.onIdle } : {}),
			},
		);
	}

	async sessionSave(sessionId: string): Promise<{ sessionId: string; snapshotBase64: string; buildHash: string; bytes: number }> {
		return this.request("session_save", { sessionId });
	}

	async sessionRestore(options: {
		sessionId?: string;
		snapshotBase64: string;
		turns?: string[];
		tools?: SandboxdToolDecl[];
		globals?: SandboxdGlobalDecl[];
		typescript?: boolean;
		prelude?: boolean;
		store?: Record<string, unknown>;
		startedAt?: number;
		seed?: number;
		limits?: SandboxdLimits;
	}): Promise<{ sessionId: string; restored: boolean; turns: number; buildHash: string }> {
		return this.request("session_restore", { ...options });
	}

	async sessionClose(sessionId: string): Promise<{ sessionId: string; closed: boolean }> {
		return this.request("session_close", { sessionId });
	}

	async sessionInfo(
		sessionId: string,
	): Promise<{ sessionId: string; heapBytes: number; turns: number; live: boolean; idleMs: number; buildHash: string }> {
		return this.request("session_info", { sessionId });
	}

	/** True when sandboxd answers `/healthz` with 200. */
	async healthz(): Promise<boolean> {
		try {
			const response = await this.#fetchHttp(`${this.#httpBase}/healthz`);
			return response.ok;
		} catch {
			return false;
		}
	}

	#fetchHttp(input: string, init?: RequestInit): Promise<Response> {
		return this.#httpFetch ? this.#httpFetch(input, init) : fetch(input, init);
	}

	/** sandboxd's `/status` document, including its psychoscript build hash. */
	async status(): Promise<{
		activeSessions: number;
		liveSessions: number;
		activeExecutions: number;
		totalHeapBytes: number;
		uptimeSecs: number;
		buildHash: string;
		psychoscriptRev: string;
	}> {
		const response = await this.#fetchHttp(`${this.#httpBase}/status`, {
			headers: this.#secret ? { Authorization: `Bearer ${this.#secret}` } : {},
		});
		if (!response.ok) throw new SandboxdError("transport", `sandboxd /status answered ${response.status}.`);
		return (await response.json()) as {
			activeSessions: number;
			liveSessions: number;
			activeExecutions: number;
			totalHeapBytes: number;
			uptimeSecs: number;
			buildHash: string;
			psychoscriptRev: string;
		};
	}

	/** Whether the client has been closed (used by the codemode adapter's stop path). */
	get closed(): boolean {
		return this.#closed;
	}
}

/** One Durable Object stub as the sandboxd transport calls it: a fetch to the object. */
export interface SandboxdDOStubLike {
	fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

/** A Durable Object namespace binding (`SANDBOXD`), addressed by shard name. */
export interface SandboxdDONamespaceLike {
	getByName(name: string): SandboxdDOStubLike;
}

/** The slice of a WebSocket server end a Durable Object fetch hands back (`response.webSocket`). */
type SandboxdDoSocketLike = {
	accept(): void;
	send(data: string | ArrayBuffer | Uint8Array): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
};

/**
 * A `SandboxdWebSocketLike` over a Durable Object's container WebSocket: the upgrade fetch
 * runs at construction, the accepted socket's events are re-emitted to the client's
 * listeners, and sends queue until the socket opens. A non-101 answer (or a failed fetch)
 * emits `error`, exactly as a refused TCP connection would, so `SandboxdClient.connect`
 * rejects the same way in both modes.
 */
class SandboxdDoSocket implements SandboxdWebSocketLike {
	readonly #open: (() => void)[] = [];
	readonly #close: (() => void)[] = [];
	readonly #error: (() => void)[] = [];
	readonly #message: ((event: { data: unknown }) => void)[] = [];
	#socket: SandboxdDoSocketLike | undefined;
	#state: "connecting" | "open" | "failed" | "closed" = "connecting";
	#closeEmitted = false;
	readonly #queue: string[] = [];

	constructor(connect: () => Promise<Response>) {
		void (async () => {
			try {
				const response = await connect();
				const socket = (response as Response & { webSocket?: SandboxdDoSocketLike }).webSocket;
				if (response.status !== 101 || !socket) return this.#fail();
				if (this.#state === "closed") {
					try {
						socket.close();
					} catch {
						// Already gone; closing must not throw.
					}
					return;
				}
				socket.accept();
				this.#socket = socket;
				socket.addEventListener("message", (event) => {
					for (const listener of this.#message) listener({ data: event.data });
				});
				socket.addEventListener("close", () => this.#emitClose());
				socket.addEventListener("error", () => this.#fail());
				this.#state = "open";
				for (const data of this.#queue.splice(0)) socket.send(data);
				queueMicrotask(() => {
					for (const listener of this.#open) listener();
				});
			} catch {
				this.#fail();
			}
		})();
	}

	send(data: string): void {
		if (this.#socket) this.#socket.send(data);
		else if (this.#state === "connecting") this.#queue.push(data);
	}

	close(): void {
		if (this.#state === "closed") return;
		this.#state = "closed";
		const socket = this.#socket;
		this.#socket = undefined;
		try {
			socket?.close();
		} catch {
			// The socket is already gone; closing must not throw.
		}
		this.#emitClose();
	}

	addEventListener(type: "open" | "close" | "error", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	addEventListener(type: string, listener: (() => void) | ((event: { data: unknown }) => void)): void {
		if (type === "message") {
			this.#message.push(listener as (event: { data: unknown }) => void);
		} else if (type === "open") {
			if (this.#state === "open") queueMicrotask(() => (listener as () => void)());
			else this.#open.push(listener as () => void);
		} else if (type === "error") {
			if (this.#state === "failed") queueMicrotask(() => (listener as () => void)());
			else this.#error.push(listener as () => void);
		} else if (type === "close") {
			if (this.#closeEmitted) queueMicrotask(() => (listener as () => void)());
			else this.#close.push(listener as () => void);
		}
	}

	#fail(): void {
		if (this.#state === "failed" || this.#state === "closed") return;
		this.#state = "failed";
		for (const listener of this.#error) listener();
	}

	#emitClose(): void {
		if (this.#closeEmitted) return;
		this.#closeEmitted = true;
		for (const listener of this.#close) listener();
	}
}

/** The Durable Object shard name for one owner's sandboxd container (`sandboxd:<ownerId>`; `sandboxd` unscoped). */
export function sandboxdShardName(ownerId?: string): string {
	return ownerId ? `sandboxd:${ownerId}` : "sandboxd";
}

function sandboxdDoUrl(url: string): string {
	try {
		const parsed = new URL(url);
		return `http://sandboxd${parsed.pathname}${parsed.search}`;
	} catch {
		return "http://sandboxd/v1/ws";
	}
}

/**
 * A socket factory that upgrades a WebSocket against one owner's `SandboxdContainerDO`
 * shard instead of dialing a URL: the client's `/v1/ws` path (and secret, when configured)
 * ride along on the stub fetch, and the accepted socket is adapted to `SandboxdWebSocketLike`.
 */
export function sandboxdDoSocketFactory(namespace: SandboxdDONamespaceLike, shardName: string): SandboxdSocketFactory {
	return (url) => new SandboxdDoSocket(() => namespace.getByName(shardName).fetch(sandboxdDoUrl(url), { headers: { Upgrade: "websocket" } }));
}

/** The `httpFetch` that serves `healthz()`/`status()` through the same shard's stub fetch. */
export function sandboxdDoHttpFetch(namespace: SandboxdDONamespaceLike, shardName: string): SandboxdHttpFetch {
	return (input, init) => namespace.getByName(shardName).fetch(sandboxdDoUrl(input), init);
}

/** The environment a sandboxd client is built from: an external URL, a `SANDBOXD` binding, or neither. */
export type SandboxdEnvLike = {
	readonly PIM_SANDBOXD_URL?: string;
	readonly PIM_SANDBOXD_SECRET?: string;
	readonly SANDBOXD?: SandboxdDONamespaceLike;
};

/** Whether either sandboxd path is configured: the external `PIM_SANDBOXD_URL`, or the `SANDBOXD` Durable Object binding. */
export function sandboxdConfigured(env: SandboxdEnvLike): boolean {
	return !!env.PIM_SANDBOXD_URL || !!env.SANDBOXD;
}

/**
 * A client for this environment, sharded per owner: `PIM_SANDBOXD_URL` wins (the external
 * sidecar over the global WebSocket, as on Node and in self-hosted workerd), else the
 * `SANDBOXD` binding routes through that owner's container shard. Throws when neither is
 * configured; callers that must answer "not configured" check `sandboxdConfigured` first.
 */
export function sandboxdClientOfEnv(env: SandboxdEnvLike, ownerId?: string): SandboxdClient {
	const secret = env.PIM_SANDBOXD_SECRET ? { secret: env.PIM_SANDBOXD_SECRET } : {};
	if (env.PIM_SANDBOXD_URL) return new SandboxdClient({ url: env.PIM_SANDBOXD_URL, ...secret });
	if (env.SANDBOXD) {
		const shardName = sandboxdShardName(ownerId);
		return new SandboxdClient({
			url: "http://sandboxd",
			...secret,
			socketFactory: sandboxdDoSocketFactory(env.SANDBOXD, shardName),
			httpFetch: sandboxdDoHttpFetch(env.SANDBOXD, shardName),
		});
	}
	throw new Error("sandboxd is not configured: set PIM_SANDBOXD_URL (and PIM_SANDBOXD_SECRET), or bind the SANDBOXD Durable Object namespace.");
}

function abortError(signal?: AbortSignal): Error {
	const reason = signal?.reason;
	if (reason instanceof Error) return reason;
	const error = new Error("The operation was aborted.");
	error.name = "AbortError";
	return error;
}

/** The wire shape of a failed host call: message, plus name/properties when the error carries them. */
function toolFailureFrame(error: unknown): Record<string, unknown> {
	if (error instanceof Error) {
		const frame: Record<string, unknown> = { message: error.message };
		if (error.name && error.name !== "Error") frame.name = error.name;
		const properties: Record<string, unknown> = {};
		for (const key of Object.keys(error)) {
			if (key !== "message" && key !== "name" && key !== "stack") properties[key] = (error as unknown as Record<string, unknown>)[key];
		}
		if (Object.keys(properties).length > 0) frame.properties = properties;
		return frame;
	}
	return { message: String(error) };
}

export type SandboxdCodemodeSandboxOptions = CodemodeSandboxBaseOptions & {
	/** sandboxd base URL (or full `/v1/ws` URL); falls back to `PIM_SANDBOXD_URL`. */
	readonly url?: string;
	readonly secret?: string;
	/** A shared client, for hosts that manage one connection themselves. */
	readonly client?: SandboxdClient;
	readonly socketFactory?: SandboxdSocketFactory;
	/** The HTTP fetch for `healthz()`/`status()` (the Durable Object transport). */
	readonly httpFetch?: SandboxdHttpFetch;
	/** Extra sandboxd limits for every execution (the heap cap comes from `memoryLimitBytes`). */
	readonly limits?: SandboxdLimits;
};

const FALLBACK_BUILD_HASH = "psychoscript@48cdcf4";

/**
 * A `CodemodeSandboxBase` whose VM is a sandboxd execution: the base class keeps its
 * deterministic start/deliver/journal semantics, and this launcher translates its worker
 * channel onto sandboxd host-call frames. `close()` also closes a client the sandbox owns.
 *
 * Constructing the sandbox never connects and never fails for a missing sidecar: hosts build
 * a handle at turn/Runner startup, often for turns that never run a script. Only actually
 * executing one (`start`/`execute`) surfaces the configuration error when no url was given.
 */
export class SandboxdCodemodeSandbox extends CodemodeSandboxBase {
	readonly #client: SandboxdClient;
	readonly #ownsClient: boolean;
	readonly #configurationError: string | undefined;

	constructor(options: SandboxdCodemodeSandboxOptions = {}) {
		const client =
			options.client ??
			new SandboxdClient({
				url: options.url ?? process.env.PIM_SANDBOXD_URL ?? (options.socketFactory ? "http://sandboxd" : ""),
				...(options.secret ?? process.env.PIM_SANDBOXD_SECRET
					? { secret: options.secret ?? process.env.PIM_SANDBOXD_SECRET }
					: {}),
				...(options.socketFactory ? { socketFactory: options.socketFactory } : {}),
				...(options.httpFetch ? { httpFetch: options.httpFetch } : {}),
			});
		super(
			{
				...(options.tools ? { tools: options.tools } : {}),
				...(options.globals ? { globals: options.globals } : {}),
				...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
				...(options.memoryLimitBytes !== undefined ? { memoryLimitBytes: options.memoryLimitBytes } : {}),
			},
			createSandboxdLauncher(client, options.limits),
		);
		this.#client = client;
		this.#ownsClient = options.client === undefined;
		this.#configurationError =
			options.client === undefined && !options.url && !process.env.PIM_SANDBOXD_URL && !options.socketFactory
				? "Codemode is not configured: no sandboxd url (option `url` or PIM_SANDBOXD_URL) and no Durable Object socket factory (the SANDBOXD binding). Set PIM_SANDBOXD_URL (and PIM_SANDBOXD_SECRET) to the sandboxd sidecar, or bind SANDBOXD for the container-backed sidecar."
				: undefined;
	}

	override start(code: string, options: CodemodeRunOptions): CodemodeRun {
		if (this.#configurationError) throw new Error(this.#configurationError);
		return super.start(code, options);
	}

	override async execute(code: string, options?: CodemodeExecuteOptions): Promise<CodemodeResult> {
		if (this.#configurationError) throw new Error(this.#configurationError);
		return super.execute(code, options);
	}

	/** The client this sandbox runs on (shared when one was passed in). */
	get client(): SandboxdClient {
		return this.#client;
	}

	override async close(): Promise<void> {
		await super.close();
		if (this.#ownsClient) await this.#client.close();
	}
}

/** Creates a codemode sandbox backed by sandboxd; see {@link SandboxdCodemodeSandbox}. */
export function createSandboxdCodemodeSandbox(options: SandboxdCodemodeSandboxOptions = {}): CodemodeSandboxBase {
	return new SandboxdCodemodeSandbox(options);
}

/** The launcher channel the base sandbox drives, spelled out structurally. */
type VmEventsShape = {
	message(message: WorkerToHostMessage): void;
	failure(error: CodemodeError): void;
};

type VmChannelShape = {
	post(message: HostToWorkerMessage): void;
	stop(): Promise<void>;
};

type VmLauncherShape = (data: VmStartData, events: VmEventsShape) => VmChannelShape;

function createSandboxdLauncher(client: SandboxdClient, extraLimits?: SandboxdLimits): VmLauncherShape {
	let buildHashPromise: Promise<string> | undefined;
	const buildHash = () => {
		buildHashPromise ??= client
			.status()
			.then((status) => status.buildHash)
			.catch(() => FALLBACK_BUILD_HASH);
		return buildHashPromise;
	};

	return (data: VmStartData, events: VmEventsShape) => {
		const deterministic = data.deterministic !== undefined;
		let stopped = false;
		let nextCallId = 0;
		let issued = 0;
		let lastSeq = 0;
		let idleSeqSent = -1;
		const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
		const abort = new AbortController();
		const realNameByJsName = new Map(data.tools.map((tool) => [tool.jsName, tool.name] as const));

		// Engine idle is driven by sandboxd's own quiescence reports: `settled` replies consumed
		// is the result number the VM has processed up to, and `issued` the calls it had made by
		// then. The settled count can jump by more than one when several replies were consumed
		// in one VM stretch; the engine accounts for the jump.
		const sendIdle = (seq: number, issuedCount: number) => {
			if (!deterministic || seq <= idleSeqSent) return;
			idleSeqSent = seq;
			events.message({ type: "idle", seq, issued: issuedCount });
		};

		const handler: SandboxdToolHandler = (call) => {
			if (stopped) return Promise.reject(new Error("sandbox stopped"));
			const id = ++nextCallId;
			issued++;
			const name = call.target === "tool" ? (realNameByJsName.get(call.name) ?? call.name) : call.name;
			const message: WorkerToHostMessage = {
				type: "call",
				id,
				target: call.target,
				name,
				args: JSON.stringify(call.args ?? null),
			};
			// Register the pending promise before forwarding the call: a host that
			// answers synchronously from its onCall (deliver inside the callback)
			// must already find this call waiting.
			const reply = new Promise<unknown>((resolve, reject) => {
				pending.set(id, { resolve, reject });
			});
			events.message(message);
			return reply;
		};

		const channel: VmChannelShape = {
			post(message) {
				if (message.type !== "result") return;
				const entry = pending.get(message.id);
				if (!entry) return;
				pending.delete(message.id);
				if (message.seq !== undefined) lastSeq = Math.max(lastSeq, message.seq);
				if (message.ok) {
					entry.resolve(message.payload === undefined ? undefined : (JSON.parse(message.payload) as unknown));
				} else {
					const error = new Error(message.payload ?? "host call failed");
					if (message.properties !== undefined) {
						try {
							Object.assign(error, JSON.parse(message.properties) as Record<string, unknown>);
						} catch {
							// Properties that do not parse are dropped; the message still crosses.
						}
					}
					entry.reject(error);
				}
			},
			async stop() {
				stopped = true;
				abort.abort(new Error("sandbox stopped"));
				for (const entry of pending.values()) entry.reject(new Error("sandbox stopped"));
				pending.clear();
			},
		};

		void run();
		return channel;

		async function run(): Promise<void> {
			try {
				if (deterministic) {
					const fingerprint = `${await buildHash()}:${createHash("sha256")
						.update(JSON.stringify({ tools: data.tools, globals: data.globals, version: 1 }))
						.digest("hex")
						.slice(0, 16)}`;
					if (stopped) return;
					events.message({ type: "started", fingerprint });
				}
				const result = await client.execute(
					{
						code: data.code,
						tools: data.tools.map((tool) => ({
							name: tool.name,
							jsName: tool.jsName,
							...(tool.description ? { description: tool.description } : {}),
						})),
						globals: data.globals,
						prelude: true,
						store: parseStoreData(data.store),
						...(data.deterministic
							? { startedAt: data.deterministic.startedAt, seed: data.deterministic.seed }
							: {}),
						limits: {
							...extraLimits,
							...(data.memoryLimitBytes !== undefined ? { maxHeapBytes: data.memoryLimitBytes } : {}),
						},
						signal: abort.signal,
						onIdle: (idle) => {
							if (!stopped) sendIdle(idle.settled, idle.issued);
						},
					},
					handler,
				);
				if (stopped) return;
				if (deterministic && idleSeqSent < 0) {
					// No stall ever reported: a script that made no host call never stalls the VM,
					// so report its end after seq 0. (When stalls were reported, the script ended
					// in the stretch after the last one; like the reference VM, that final stretch
					// gets no idle — `done` below carries the position instead.)
					sendIdle(lastSeq, issued);
				}
				for (const item of toOutputItems(result)) events.message({ type: "output", item });
				const during = deterministic ? { during: { seq: lastSeq, issued } } : {};
				if (result.ok) {
					const writes: (string | string[])[] = [
						...Object.entries(result.storeWrites.set).map(([key, value]) => [key, JSON.stringify(value)] as string[]),
						...result.storeWrites.delete.map((key) => [key] as string[]),
					];
					events.message({
						type: "done",
						ok: true,
						value: result.value === undefined ? undefined : JSON.stringify(result.value),
						writes: JSON.stringify(writes),
						...during,
					});
					return;
				}
				const failure = result.error ?? { kind: "ExecutionFailure", message: "sandboxd execution failed" };
				if (failure.kind === "TimeoutExceeded" || failure.kind === "SliceExceeded") {
					events.failure({ kind: "timeout", message: failure.message });
				} else if (
					failure.kind === "MemoryLimitExceeded" ||
					failure.kind === "ObjectLimitExceeded" ||
					failure.kind === "StringLimitExceeded" ||
					failure.kind === "ResultLimitExceeded"
				) {
					events.failure({ kind: "sandbox", message: failure.message });
				} else {
					events.message({ type: "done", ok: false, error: JSON.stringify(scriptError(failure)), ...during });
				}
			} catch (error) {
				if (stopped) return;
				if (abort.signal.aborted) {
					events.failure({ kind: "aborted", message: error instanceof Error ? error.message : "Execution aborted" });
				} else {
					events.message({ type: "crash", message: error instanceof Error ? error.message : String(error) });
				}
			}
		}
	};
}

function parseStoreData(store: Record<string, string>): Record<string, unknown> {
	const parsed: Record<string, unknown> = {};
	for (const [key, json] of Object.entries(store)) {
		try {
			parsed[key] = JSON.parse(json) as unknown;
		} catch {
			parsed[key] = json;
		}
	}
	return parsed;
}

function toOutputItems(result: SandboxdExecResult): CodemodeOutputItem[] {
	const items: CodemodeOutputItem[] = [];
	let sawConsole = false;
	for (const item of result.output) {
		if (item.kind === "console") {
			sawConsole = true;
			items.push({ type: "text", text: item.text, console: true });
		} else if (item.kind === "image") {
			items.push({ type: "image", data: item.data, mimeType: item.mimeType });
		} else {
			items.push({ type: "text", text: item.text });
		}
	}
	if (!sawConsole) {
		for (const line of result.logs) items.push({ type: "text", text: line, console: true });
	}
	return items;
}

function scriptError(failure: SandboxdDiag): { name?: string; message: string; stack?: string } {
	const match = /^([A-Za-z][A-Za-z0-9_]*Error|[A-Za-z][A-Za-z0-9_]*Exceeded): ([\s\S]*)$/.exec(failure.message);
	if (match) return { name: match[1], message: match[2]!, stack: failure.message };
	return { message: failure.message, stack: failure.message };
}

export type ReplEvalOptions = {
	readonly tools?: SandboxdToolDecl[];
	readonly globals?: SandboxdGlobalDecl[];
	readonly typescript?: boolean;
	readonly prelude?: boolean;
	readonly store?: Record<string, unknown>;
	readonly startedAt?: number;
	readonly seed?: number;
	readonly limits?: SandboxdLimits;
	readonly signal?: AbortSignal;
	/** Set false to run without persisting the snapshot after this turn. */
	readonly persist?: boolean;
};

export type ReplEvalResult = SandboxdExecResult & {
	readonly sessionId: string;
	readonly turns: number;
	/** True when this eval transparently restored a persisted snapshot. */
	readonly restored: boolean;
	/** Set when a persisted session was reset instead of restored (see `resetReason`). */
	readonly notice?: string;
	readonly resetReason?: "snapshot_mismatch" | "decls_changed" | "corrupt_snapshot";
};

/** The persisted form of one REPL session: snapshot bytes plus the turns to rebuild around. */
export type ReplSnapshotEnvelope = {
	readonly version: 1;
	readonly buildHash: string;
	readonly snapshotBase64: string;
	readonly turns: string[];
	readonly decls: {
		readonly tools?: SandboxdToolDecl[];
		readonly globals?: SandboxdGlobalDecl[];
		readonly typescript?: boolean;
		readonly prelude?: boolean;
		readonly store?: Record<string, unknown>;
		readonly startedAt?: number;
		readonly seed?: number;
	};
	readonly limits?: SandboxdLimits;
	readonly savedAt: number;
};

/** The ObjectStore key one owner's REPL snapshot for one conversation lives under. */
export function replStoreKey(ownerId: string, conversationId: string): string {
	return `sandboxd-repl/${encodeURIComponent(ownerId)}/${encodeURIComponent(conversationId)}.json`;
}

/** The deterministic sandboxd session id for one owner's conversation's REPL, so any process can find its live session or close it without tracking it in memory. */
export function replSessionId(ownerId: string, conversationId: string): string {
	return `repl-${createHash("sha256").update(`${ownerId}\0${conversationId}`).digest("hex").slice(0, 32)}`;
}

type LiveRepl = {
	readonly sessionId: string;
	readonly key: string;
	readonly ownerId: string;
	readonly conversationId: string;
	readonly declsKey: string;
	readonly decls: ReplSnapshotEnvelope["decls"];
	readonly limits?: SandboxdLimits;
	turns: string[];
};

/**
 * Keeps one persistent REPL session per (owner, conversation) on sandboxd, persisting a
 * snapshot after every turn so an idle session can be evicted from sandboxd's memory and
 * transparently restored on the next turn. A snapshot saved by an incompatible sandboxd
 * build (or a changed tool set) resets the session with a notice instead of failing.
 */
export class PersistentReplManager {
	readonly #store: ObjectStore;
	readonly #clientFactory: () => SandboxdClient;
	readonly #now: () => number;
	readonly #live = new Map<string, LiveRepl>();
	readonly #bySessionId = new Map<string, LiveRepl>();

	constructor(deps: { store: ObjectStore; client: SandboxdClient | (() => SandboxdClient); now?: () => number }) {
		this.#store = deps.store;
		this.#clientFactory = () =>
			deps.client instanceof SandboxdClient ? deps.client : (deps.client as () => SandboxdClient)();
		this.#now = deps.now ?? Date.now;
		const client = this.#clientFactory();
		const previous = client.onSessionEvicted;
		client.onSessionEvicted = (event) => {
			previous?.(event);
			void this.#persistEvicted(event).catch(() => undefined);
		};
	}

	/** Evaluates one REPL turn, restoring the persisted session first when it is not live. */
	async eval(
		ownerId: string,
		conversationId: string,
		code: string,
		options: ReplEvalOptions = {},
		onToolCall?: SandboxdToolHandler,
	): Promise<ReplEvalResult> {
		const client = this.#clientFactory();
		const key = `${ownerId}\0${conversationId}`;
		const decls: ReplSnapshotEnvelope["decls"] = {
			...(options.tools ? { tools: options.tools } : {}),
			...(options.globals ? { globals: options.globals } : {}),
			...(options.typescript !== undefined ? { typescript: options.typescript } : {}),
			...(options.prelude !== undefined ? { prelude: options.prelude } : {}),
			...(options.store ? { store: options.store } : {}),
			...(options.startedAt !== undefined ? { startedAt: options.startedAt } : {}),
			...(options.seed !== undefined ? { seed: options.seed } : {}),
		};
		const declsKey = declsFingerprint(decls);
		const ensured = await this.#ensure(client, key, ownerId, conversationId, decls, declsKey, options.limits);
		const result = await client.sessionEval(ensured.entry.sessionId, code, {
			...(options.typescript !== undefined ? { typescript: options.typescript } : {}),
			...(options.limits ? { limits: options.limits } : {}),
			...(options.signal ? { signal: options.signal } : {}),
		}, onToolCall);
		if (result.ok) {
			ensured.entry.turns.push(code);
			if (options.persist !== false) await this.#persist(ensured.entry).catch(() => undefined);
		}
		return {
			...result,
			sessionId: ensured.entry.sessionId,
			restored: ensured.restored,
			...(ensured.notice ? { notice: ensured.notice, resetReason: ensured.resetReason } : {}),
		};
	}

	/**
	 * Closes the session on sandboxd and deletes its persisted snapshot. The session is closed
	 * by its deterministic id even when this manager tracks nothing live, so a manager built for
	 * one request (as on a Worker, where no WebSocket outlives the request) still ends the
	 * session an earlier request left running.
	 */
	async reset(ownerId: string, conversationId: string): Promise<void> {
		const key = `${ownerId}\0${conversationId}`;
		const entry = this.#live.get(key);
		this.#live.delete(key);
		if (entry) this.#bySessionId.delete(entry.sessionId);
		await this.#clientFactory()
			.sessionClose(replSessionId(ownerId, conversationId))
			.catch(() => undefined);
		await this.#store.delete(replStoreKey(ownerId, conversationId)).catch(() => undefined);
	}

	/** sandboxd's view of one conversation's session, when the manager tracks one. */
	async info(ownerId: string, conversationId: string): Promise<Awaited<ReturnType<SandboxdClient["sessionInfo"]>> | undefined> {
		const entry = this.#live.get(`${ownerId}\0${conversationId}`);
		if (!entry) return undefined;
		return this.#clientFactory().sessionInfo(entry.sessionId);
	}

	async #ensure(
		client: SandboxdClient,
		key: string,
		ownerId: string,
		conversationId: string,
		decls: ReplSnapshotEnvelope["decls"],
		declsKey: string,
		limits?: SandboxdLimits,
	): Promise<{ entry: LiveRepl; restored: boolean; notice?: string; resetReason?: ReplEvalResult["resetReason"] }> {
		const sessionId = replSessionId(ownerId, conversationId);
		const existing = this.#live.get(key);
		if (existing && existing.declsKey === declsKey) {
			const stillLive = await client.sessionInfo(sessionId).then(
				(info) => info.live,
				() => false,
			);
			if (stillLive) return { entry: existing, restored: false };
			// Evicted (or closed): fall through to the persisted snapshot restore below.
		}

		const storeKey = replStoreKey(ownerId, conversationId);
		const envelope = await this.#loadEnvelope(storeKey);
		let notice: string | undefined;
		let resetReason: ReplEvalResult["resetReason"];
		if (envelope && envelope.state === "ok" && declsFingerprint(envelope.decls) === declsKey) {
			// A manager built for this request tracks nothing live, but sandboxd may still hold
			// the session from an earlier request: attach to it rather than restoring over it.
			const live = await client
				.sessionInfo(sessionId)
				.then((info) => info.live, () => false);
			if (live) {
				const entry: LiveRepl = {
					sessionId,
					key,
					ownerId,
					conversationId,
					declsKey,
					decls,
					...(limits ? { limits } : {}),
					turns: [...envelope.turns],
				};
				this.#register(entry);
				return { entry, restored: false };
			}
			try {
				await client.sessionRestore({
					sessionId,
					snapshotBase64: envelope.snapshotBase64,
					turns: envelope.turns,
					...decls,
					...(limits ?? envelope.limits ? { limits: limits ?? envelope.limits } : {}),
				});
				const entry: LiveRepl = {
					sessionId,
					key,
					ownerId,
					conversationId,
					declsKey,
					decls,
					...(limits ? { limits } : {}),
					turns: [...envelope.turns],
				};
				this.#register(entry);
				return { entry, restored: true };
			} catch (error) {
				if (error instanceof SandboxdError && error.kind === "SnapshotError") {
					notice = `Your previous REPL session was reset because its saved snapshot came from an incompatible sandboxd build (${envelope.buildHash}). Variables and functions it defined are gone; redefine what you need.`;
					resetReason = "snapshot_mismatch";
					await this.#store.delete(storeKey).catch(() => undefined);
				} else {
					throw error;
				}
			}
		} else if (envelope && envelope.state === "ok") {
			notice = "Your previous REPL session was reset because the available tools changed. Variables and functions it defined are gone; redefine what you need.";
			resetReason = "decls_changed";
			await this.#store.delete(storeKey).catch(() => undefined);
		} else if (envelope && envelope.state === "corrupt") {
			notice = "Your previous REPL session was reset because its saved snapshot could not be read. Variables and functions it defined are gone; redefine what you need.";
			resetReason = "corrupt_snapshot";
			await this.#store.delete(storeKey).catch(() => undefined);
		}

		await client.sessionCreate({ sessionId, ...decls, ...(limits ? { limits } : {}) });
		const entry: LiveRepl = {
			sessionId,
			key,
			ownerId,
			conversationId,
			declsKey,
			decls,
			...(limits ? { limits } : {}),
			turns: [],
		};
		this.#register(entry);
		return {
			entry,
			restored: false,
			...(notice ? { notice, resetReason } : {}),
		};
	}

	#register(entry: LiveRepl): void {
		this.#live.set(entry.key, entry);
		this.#bySessionId.set(entry.sessionId, entry);
	}

	async #loadEnvelope(
		storeKey: string,
	): Promise<{ state: "ok"; buildHash: string; snapshotBase64: string; turns: string[]; decls: ReplSnapshotEnvelope["decls"]; limits?: SandboxdLimits } | { state: "corrupt" } | undefined> {
		const got = await this.#store.get(storeKey).catch(() => null);
		if (!got) return undefined;
		try {
			const parsed = JSON.parse(new TextDecoder().decode(got.body)) as ReplSnapshotEnvelope;
			if (
				parsed.version !== 1 ||
				typeof parsed.snapshotBase64 !== "string" ||
				!Array.isArray(parsed.turns) ||
				typeof parsed.decls !== "object" ||
				parsed.decls === null
			) {
				return { state: "corrupt" };
			}
			return {
				state: "ok",
				buildHash: parsed.buildHash,
				snapshotBase64: parsed.snapshotBase64,
				turns: parsed.turns,
				decls: parsed.decls,
				...(parsed.limits ? { limits: parsed.limits } : {}),
			};
		} catch {
			return { state: "corrupt" };
		}
	}

	async #persist(entry: LiveRepl): Promise<void> {
		const saved = await this.#clientFactory().sessionSave(entry.sessionId);
		await this.#putEnvelope(entry, saved.snapshotBase64, saved.buildHash);
	}

	async #persistEvicted(event: { sessionId: string; snapshotBase64: string; buildHash: string }): Promise<void> {
		const entry = this.#bySessionId.get(event.sessionId);
		if (!entry) return;
		await this.#putEnvelope(entry, event.snapshotBase64, event.buildHash);
	}

	async #putEnvelope(entry: LiveRepl, snapshotBase64: string, buildHash: string): Promise<void> {
		const envelope: ReplSnapshotEnvelope = {
			version: 1,
			buildHash,
			snapshotBase64,
			turns: [...entry.turns],
			decls: entry.decls,
			...(entry.limits ? { limits: entry.limits } : {}),
			savedAt: this.#now(),
		};
		await this.#store.put(replStoreKey(entry.ownerId, entry.conversationId), new TextEncoder().encode(JSON.stringify(envelope)), {
			contentType: "application/json",
		});
	}
}

function declsFingerprint(decls: ReplSnapshotEnvelope["decls"]): string {
	return createHash("sha256").update(JSON.stringify(decls)).digest("hex");
}
