import { createHmac } from "node:crypto";
import { ApprovalRequiredError, CapabilityUnavailableError } from "@pim/contracts/authz";
import type { Principal } from "@pim/contracts/identity";
import { Authorizer } from "./authz.ts";
import type { Db } from "./db.ts";
import { BadRequestError, ConflictError, httpStatus, NotFoundError, PimError } from "./errors.ts";
import { Identity } from "./identity.ts";
import { computerAppId, runBackend } from "./hosted-run.ts";
import { newId, secret } from "./ids.ts";

/** What the Relay needs of a computer's socket: `ws`'s WebSocket satisfies it, and so does a fake. */
export interface ComputerSocket {
	send(data: string | Uint8Array): void;
	close(code?: number, reason?: string): void;
	/** For a host that answers `ping` itself without handing it on (a hibernating Durable Object): when it last heard the computer, in ms since the epoch. */
	heardAt?(): number;
	/** For a host that rebuilds the connection of a socket it kept open: what that connection was, so that it stays the same session. */
	readonly session?: ComputerSession;
	/** Told what the session is whenever the computer says, for such a host to rebuild it with. */
	keep?(session: ComputerSession): void;
}

/** What makes a connection the session it is: the incarnation work is pinned to, and what the computer said it is. */
export type ComputerSession = { readonly incarnation: string; readonly info: ComputerInfo | null };

/**
 * How long a computer may say nothing before it is offline. Each one says `ping` every 30 s and is answered `pong`, and Native Pim's Outpost gives up on a
 * server quiet for this long (`QUIET_LIMIT` in pim-outpost). A computer that loses power or sleeps, or a network that drops packets, closes nothing.
 */
export const SILENCE_LIMIT_MS = 100_000;
/** The close code of a connection that went silent; the computer, if it is still there, connects again. */
export const SILENT = 4408;
/** The close code an old connection gets when another one replaces it (pim-computer's `REPLACED`). */
export const REPLACED = 4409;
/** The close code that asks a computer running an older protocol to update itself (pim-computer's `OUTDATED`). */
export const OUTDATED = 4410;
/** The protocol revision of the Relay's calls (pim-computer's `PROTOCOL_VERSION`); a computer that says less is older. */
export const PROTOCOL_VERSION = 2;
const FILE_CALL_MS = 30_000;
/** How every message of the triggers runtime on a computer begins, both ways (services/computer/triggers-host.ts): the Relay hands them to the space's side of it, not to its own reading of the connection. */
export const TRIGGERS_ENVELOPE = '{"type":"triggers","frame":';
/** The space's side of the triggers runtime a computer carries (the Gate gives the Relay one): started on each connection a computer makes. */
export interface ComputerTriggersHost {
	open(connection: { readonly ownerId: string; readonly computerId: string; sendRaw(text: string): void }, token: string): { receive(raw: string): void; close(): void };
}
/** What the space does with a PimOS hook a terminal on the computer sent (`packages/app/src/pimos-hooks.ts`): the owner it came from, the hook as sent, and a signal that the connection it came on closed. */
export type PimOsHookHandler = (ownerId: string, hook: unknown, signal: AbortSignal) => Promise<unknown>;
const OUTDATED_RETRY_MS = 10 * 60_000;
const MAX_WATCHED_PATHS = 200;

/** A failure of a call on a computer: 503 when it is gone or hung up, 504 when it did not answer, else what it said. */
export class ComputerError extends PimError {
	constructor(status: number, message: string, readonly remote?: { code?: string; [key: string]: unknown }) {
		super(status, status === 503 ? "computer_offline" : status === 504 ? "computer_timeout" : "computer_error", message);
	}
}

export type ComputerCapabilityEntry = { status: string; reason?: string };
export type ComputerInfo = {
	agent: string;
	hostname: string;
	platform: string;
	arch: string;
	user: string;
	root: string;
	browser: string | null;
	screen: boolean;
	desktop: boolean;
	protocol: number;
	connectedAt: number;
	headless?: boolean;
	availability?: string;
	codingProjectsDir?: string;
	capabilities?: Record<string, ComputerCapabilityEntry>;
};
export type BrowserLink = { channel?: number; send(data: string): void; close(): void; context?: string; note?: string };
export type FileEvent = { event: "file_changed"; path: string; [key: string]: unknown } | { event: "watch_error"; path: string; code: string | null };

/** One event of a coding exec stream on an outpost: output as it arrives, then exactly one exit. */
export type CodingExecEvent = { type: "stdout" | "stderr"; data: string } | { type: "exit"; code: number | null; signal?: string; timedOut?: boolean };
/** A coding exec to open on an outpost, inside one of its coding sessions. */
export type CodingExecInput = {
	readonly sessionId: string;
	readonly cmd: readonly string[];
	readonly cwd?: string;
	readonly env?: Record<string, string>;
	readonly stdin?: string;
	readonly timeoutMs: number;
	readonly quiesceToken?: string;
};
/** The live side of an open coding exec: stdin frames up, pause for backpressure, abort kills the process group. */
export interface CodingExecHandle {
	write(data: string): void;
	endStdin(): void;
	abort(): void;
	setPaused?(paused: boolean): void;
}

/** What a caller needs of a paired computer/outpost, wherever its socket is held: in this process (`ComputerConnection`) or in another one, over the bus (`RemoteComputer`). */
export interface Computer {
	readonly computerId?: string;
	readonly incarnation?: string;
	readonly info: ComputerInfo | null;
	readonly protocol: number;
	call<T = unknown>(op: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
	watch(path: string): Promise<unknown>;
	unwatch(path: string): Promise<boolean>;
	onFileEvent(listener: (event: FileEvent) => void): () => void;
	openScreen(channel: number, handler: (data: string | Uint8Array | null) => void, display?: string): Promise<void>;
	screenInput(channel: number, data: string): void;
	closeScreen(channel: number): void;
	/** A DevTools connection to the browser of the agent (`agent`) browsing in the thread, or, naming no agent, to that thread's as a viewer; `context` is the agent's browser context, where the computer has one. */
	openBrowser(handler: (data: string | null) => void, thread?: string, agent?: string): Promise<BrowserLink>;
	openAppSocket(appId: string, path: string, headers: Record<string, string>, handler: (data: Uint8Array | string | null) => void): Promise<{ send(data: Uint8Array | string): void; close(): void }>;
	/** Opens a streamed coding exec in a coding session on this computer; an older computer without coding workspaces has no such method's support and refuses the open. */
	openExec?(input: CodingExecInput, onEvent: (event: CodingExecEvent) => void): Promise<CodingExecHandle>;
	ping(): Promise<number | null>;
}

/** Optional device identity and session incarnation pinning a Relay lookup or call to one exact outpost session. */
export type OutpostTarget = { readonly computerId?: string; readonly incarnation?: string };

/** One paired outpost of an owner, with its live connection state and current incarnation when online. */
export type OutpostRecord = {
	readonly id: string;
	readonly name: string;
	readonly protocol: number;
	readonly machine: string | null;
	readonly lastSeenAt: number | null;
	readonly createdAt: number | null;
	readonly online: boolean;
	readonly incarnation: string | null;
	readonly info: ComputerInfo | null;
};

/**
 * The calls one process makes of another that holds a computer's socket. `pim.v2.relay.<owner>.<computerId>.rpc` is request/reply for one outpost (and the legacy
 * `pim.v2.relay.<owner>.rpc` serves single-device callers). Only a process that holds the target's live socket answers, so no answer is "no computer is connected".
 */
export type RelayRequest = (
	| { op: "info" }
	| { op: "call"; name: string; args: Record<string, unknown>; timeoutMs?: number }
	| { op: "watch" | "unwatch"; path: string }
	| { op: "screen_open"; id: string; channel: number; display?: string }
	| { op: "browser_open"; id: string; thread?: string; agent?: string }
	| { op: "appws_open"; id: string; appId: string; path: string; headers: Record<string, string> }
	| { op: "exec_open"; id: string; args: CodingExecInput }
) & { incarnation?: string };
export type RelayReply = { ok: true; result?: unknown } | { ok: false; unavailable?: boolean; staleIncarnation?: boolean; status?: number; message: string; remote?: { code?: string; [key: string]: unknown } };
export type RelayStreamMessage =
	/** A replica accepted the outpost's socket: any older connection held elsewhere for the same computerId is closed (REPLACED). */
	| { k: "connected"; holder: string; at: number; computerId?: string }
	| { k: "file_event"; event: FileEvent }
	/** A frame of stream `id`: `down` from the computer to the viewer, `up` the other way. Binary frames are base64. */
	| { k: "data"; id: string; dir: "up" | "down"; binary: boolean; data: string }
	| { k: "end"; id: string; dir: "up" | "down" };

/** The bus between processes. `@pim/server`'s `relay-bus.ts` is the NATS implementation; this package knows nothing of NATS. */
export interface RelayBus {
	/** Answers the owner's (or specific outpost's) rpc and hears its stream, for as long as the caller holds its live computer socket. */
	serve(ownerId: string, handlers: { rpc(request: RelayRequest): Promise<RelayReply>; stream(message: RelayStreamMessage): void }, target?: string): () => void;
	/** Asks whichever process serves the owner (or specific outpost). Rejects with `RelayNobody` when none does. */
	request(ownerId: string, request: RelayRequest, timeoutMs: number, target?: string): Promise<RelayReply>;
	publish(ownerId: string, message: RelayStreamMessage, target?: string): void;
	subscribe(ownerId: string, handler: (message: RelayStreamMessage) => void, target?: string): () => void;
}

/** No process holds a live computer socket for the owner. */
export class RelayNobody extends Error {
	constructor() {
		super("No process holds the computer's connection");
	}
}

/**
 * One connected `pim-computer`. It speaks the `pim-computer` wire protocol: JSON text frames `hello` (what it is, and which protocol revision),
 * `call`/`reply` (the Relay's calls and its answers), `event` (file changes and watcher failures), `screen` and `cdp` streams on numbered
 * channels, and binary frames whose first four bytes are a screen channel. Protocol 1 (a computer that does not say its version) and 2 both connect.
 */
export class ComputerConnection implements Computer {
	info: ComputerInfo | null = null;
	readonly connectedAt = Date.now();
	/** Unique identifier of this live connection session; changes on every reconnect so stale actions never replay. */
	readonly incarnation: string;
	readonly #pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
	readonly #screens = new Map<number, (data: string | Uint8Array | null) => void>();
	readonly #browserOwners = new Map<string, number>();
	readonly #browserScopes = new Map<number, string>();
	readonly #cdp = new Map<number, (data: string | null) => void>();
	readonly #appSockets = new Map<number, (data: Uint8Array | string | null) => void>();
	readonly #execs = new Map<number, (event: CodingExecEvent) => void>();
	#execChannel = 0xc000_0000;
	#serial: Promise<unknown> = Promise.resolve();
	#closed = false;
	#heardAt: number;
	/** The space's side of the triggers runtime on this computer (`ComputerTriggers`), once the Relay is given one. */
	triggers: { receive(raw: string): void; close(): void } | null = null;
	/** Answers the PimOS hooks this computer sends (`{"type":"pimos"}`), once the Relay is given a handler. */
	pimos: ((hook: unknown, signal: AbortSignal) => Promise<unknown>) | null = null;
	readonly #gone = new AbortController();

	constructor(
		readonly ownerId: string,
		readonly computerId: string,
		readonly consumerId: string,
		private readonly socket: ComputerSocket,
		/** What outlives a connection: the files the space watches (with counts) and who hears of changes. The Relay keeps one per owner, so a reconnect asks for them again. */
		private readonly state: { watching: Map<string, number>; listeners: Set<(event: FileEvent) => void> },
		private readonly onHello: (connection: ComputerConnection) => void = () => undefined,
	) {
		// A transport that keeps its own time may be handing over a socket restored long after the computer last spoke.
		this.#heardAt = socket.heardAt ? 0 : Date.now();
		this.incarnation = socket.session?.incarnation ?? newId("inc");
		this.info = socket.session?.info ?? null;
	}

	/** Whether nothing has been heard from the computer for longer than a live one can be silent. */
	get silent(): boolean {
		return Date.now() > this.silentAt;
	}

	/** The last moment this connection counts as live, unless the computer is heard from again. */
	get silentAt(): number {
		return Math.max(this.#heardAt, this.socket.heardAt?.() ?? 0) + SILENCE_LIMIT_MS;
	}

	get #watching() {
		return this.state.watching;
	}

	get #fileListeners() {
		return this.state.listeners;
	}

	get protocol(): number {
		return this.info?.protocol ?? PROTOCOL_VERSION;
	}

	get idle(): boolean {
		return this.#pending.size === 0 && this.#screens.size === 0 && this.#cdp.size === 0 && this.#appSockets.size === 0;
	}

	/** A frame from the computer. */
	receive(raw: string | Uint8Array): void {
		if (this.#closed) return;
		this.#heardAt = Date.now();
		if (raw === "ping") return this.socket.send("pong");
		if (typeof raw !== "string") {
			// The desktop's video: its channel in the first four bytes.
			if (raw.byteLength > 4) this.#screens.get(new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0))?.(raw.slice(4));
			return;
		}
		// Triggers frames come first, before anything else reads the message: their `hello` is not the computer's own.
		if (raw.startsWith(TRIGGERS_ENVELOPE)) return this.triggers?.receive(raw);
		let m: { type?: unknown; id?: unknown; result?: unknown; error?: { message?: unknown; code?: unknown }; channel?: unknown; data?: unknown; event?: unknown; path?: unknown };
		try {
			m = JSON.parse(raw);
		} catch {
			return;
		}
		if (m.type === "hello") {
			const h = m as Record<string, unknown>;
			const capabilities = parseCapabilities(h.capabilities);
			this.info = {
				agent: String(h.agent ?? ""), hostname: String(h.hostname ?? ""), platform: String(h.platform ?? ""), arch: String(h.arch ?? ""), user: String(h.user ?? ""), root: String(h.root ?? ""),
				browser: typeof h.browser === "string" ? h.browser : null, screen: h.screen === true, desktop: h.desktop === true,
				protocol: typeof h.version === "number" && Number.isInteger(h.version) && h.version > 0 ? h.version : 1, connectedAt: Date.now(),
				...(typeof h.headless === "boolean" ? { headless: h.headless } : {}),
				...(typeof h.availability === "string" ? { availability: h.availability } : {}),
				...(typeof h.codingProjectsDir === "string" && h.codingProjectsDir.trim() ? { codingProjectsDir: h.codingProjectsDir.trim() } : {}),
				...(capabilities ? { capabilities } : {}),
			};
			this.#keep();
			this.onHello(this);
			// The Relay's watches are asked for again; a computer that asks to update reconnects and says hello again.
			void this.#rewatch();
		} else if (m.type === "capabilities_update" && this.info) {
			const u = m as Record<string, unknown>;
			const capabilities = parseCapabilities(u.capabilities);
			this.info = {
				...this.info,
				...(typeof u.availability === "string" ? { availability: u.availability } : {}),
				...(typeof u.codingProjectsDir === "string" && u.codingProjectsDir.trim() ? { codingProjectsDir: u.codingProjectsDir.trim() } : {}),
				...(capabilities ? { capabilities } : {}),
			};
			this.#keep();
		} else if (m.type === "event") {
			if ((m.event !== "file_changed" && m.event !== "watch_error") || typeof m.path !== "string") return; // a newer computer's event
			if (m.event === "watch_error") this.#watching.delete(m.path);
			const { type: _t, ...event } = m as Record<string, unknown>;
			for (const l of [...this.#fileListeners]) l(event as FileEvent);
		} else if (m.type === "screen" || m.type === "screen_closed") {
			if (typeof m.channel !== "number") return;
			const handler = this.#screens.get(m.channel);
			if (m.type === "screen_closed") {
				this.#screens.delete(m.channel);
				handler?.(null);
			} else if (typeof m.data === "string") handler?.(m.data);
		} else if (m.type === "cdp" || m.type === "cdp_closed") {
			if (typeof m.channel !== "number") return;
			const handler = this.#cdp.get(m.channel);
			if (m.type === "cdp_closed") {
				this.#cdp.delete(m.channel);
				this.#releaseBrowser(m.channel);
				handler?.(null);
			} else handler?.(String(m.data));
		} else if (m.type === "app_ws" || m.type === "app_ws_closed") {
			if (typeof m.channel !== "number") return;
			const handler = this.#appSockets.get(m.channel);
			if (m.type === "app_ws_closed") {
				this.#appSockets.delete(m.channel);
				handler?.(null);
			} else if (typeof m.data === "string") handler?.((m as { binary?: unknown }).binary === true ? new Uint8Array(Buffer.from(m.data, "base64")) : m.data);
		} else if (m.type === "ws_exec" && typeof m.channel === "number") {
			const handler = this.#execs.get(m.channel);
			const event = (m as { event?: unknown }).event as CodingExecEvent | undefined;
			if (handler && event && (event.type === "stdout" || event.type === "stderr" || event.type === "exit")) {
				if (event.type === "exit") this.#execs.delete(m.channel);
				handler(event);
			}
		} else if (m.type === "ws_exec_closed" && typeof m.channel === "number") {
			const handler = this.#execs.get(m.channel);
			this.#execs.delete(m.channel);
			handler?.({ type: "exit", code: null, signal: "SIGKILL" });
		} else if (m.type === "pimos" && typeof m.id === "string") {
			void this.#pimosHook(m.id, (m as { hook?: unknown }).hook);
		} else if (m.type === "reply" && typeof m.id === "string") {
			const p = this.#pending.get(m.id);
			if (!p) return;
			this.#pending.delete(m.id);
			clearTimeout(p.timer);
			if (m.error) p.reject(new ComputerError(502, String(m.error.message ?? "The computer failed"), { ...(typeof m.error.code === "string" ? { code: m.error.code } : {}), ...(m.error as object) }));
			else p.resolve(m.result ?? null);
		}
	}

	#keep(): void {
		this.socket.keep?.({ incarnation: this.incarnation, info: this.info });
	}

	/** One hook from a terminal on the computer, answered with `pimos_reply`: what the space returned, or why it refused. */
	async #pimosHook(id: string, hook: unknown): Promise<void> {
		let reply: object;
		try {
			if (!this.pimos) throw new PimError(501, "not_supported", "This Pim does not take PimOS hooks.");
			reply = { ok: true, result: (await this.pimos(hook, this.#gone.signal)) ?? null };
		} catch (error) {
			const known = httpStatus(error);
			reply = { ok: false, error: { status: known?.status ?? 500, message: known ? (error as Error).message : "Something went wrong" } };
		}
		if (!this.#closed) this.socket.send(JSON.stringify({ type: "pimos_reply", id, ...reply }));
	}

	/** Sends a message as it is, for protocols that carry their own framing over this connection. */
	sendRaw(text: string): void {
		this.socket.send(text);
	}

	/** The socket closed: calls waiting on it fail now rather than at their timeouts. */
	closed(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#gone.abort();
		this.triggers?.close();
		for (const [id, p] of this.#pending) {
			clearTimeout(p.timer);
			p.reject(new ComputerError(503, "The computer disconnected before it answered."));
			this.#pending.delete(id);
		}
		for (const [c, h] of this.#screens) h(null), this.#screens.delete(c);
		for (const [c, h] of this.#cdp) h(null), this.#cdp.delete(c);
		this.#browserOwners.clear();
		this.#browserScopes.clear();
		for (const [c, h] of this.#appSockets) h(null), this.#appSockets.delete(c);
		for (const [c, h] of this.#execs) this.#execs.delete(c), h({ type: "exit", code: null, signal: "SIGKILL" });
	}

	/** Opens a streamed coding exec on a channel of its own, registered before the computer can send its first output. */
	async openExec(input: CodingExecInput, onEvent: (event: CodingExecEvent) => void): Promise<CodingExecHandle> {
		if (this.#closed) throw new ComputerError(503, "The computer is offline.");
		const channel = ++this.#execChannel;
		this.#execs.set(channel, onEvent);
		try {
			await this.#request("coding_ws_exec_open", { channel, ...input }, Math.min(Math.max(input.timeoutMs, 30_000), 120_000));
		} catch (error) {
			this.#execs.delete(channel);
			throw error;
		}
		const send = (message: object) => {
			if (!this.#closed && this.#execs.has(channel)) this.socket.send(JSON.stringify(message));
		};
		return {
			write: (data) => send({ type: "ws_exec_in", channel, data }),
			endStdin: () => send({ type: "ws_exec_in", channel, end: true }),
			setPaused: (paused) => send({ type: "ws_exec_pause", channel, paused }),
			abort: () => {
				if (!this.#execs.delete(channel)) return;
				if (!this.#closed) this.socket.send(JSON.stringify({ type: "ws_exec_close", channel }));
			},
		};
	}

	close(code?: number, reason?: string): void {
		this.socket.close(code, reason);
	}

	/** Calls the computer and waits for its answer. */
	async call<T = unknown>(op: string, args: Record<string, unknown> = {}, timeoutMs = FILE_CALL_MS): Promise<T> {
		const scope = String(args.thread ?? "");
		if ((op === "browser_assert_control" || (op === "browser_stop" && args.user !== true)) && (this.#browserOwners.has("") || this.#browserOwners.has(scope))) throw new ComputerError(409, "browser_user_controlled The person is using this browser. Wait until they hand back control.");
		if (op === "browser_assert_control") return null as T;
		if (op !== "browser_control") return this.#request<T>(op, args, timeoutMs);
		const channel = Number(args.channel);
		const target = this.#browserScopes.get(channel);
		if (target === undefined || !this.#cdp.has(channel)) throw new ComputerError(409, "Browser viewer disconnected");
		if (args.mode !== "user" && args.mode !== "agent") throw new ComputerError(400, "Browser control mode must be user or agent");
		const previous = this.#browserOwners.get(target);
		if (previous !== undefined && previous !== channel) throw new ComputerError(409, "browser_user_controlled Another viewer has control");
		if (args.mode === "user") this.#browserOwners.set(target, channel);
		else this.#browserOwners.delete(target);
		try {
			await this.#request(op, args, timeoutMs);
		} catch (error) {
			// Older paired computers keep working; ownership is enforced by their Relay too.
			if (!/ENOSYS|doesn.t know the call/.test(String(error))) {
				if (!this.#cdp.has(channel)) this.#releaseBrowser(channel);
				else if (previous === undefined) this.#browserOwners.delete(target);
				else this.#browserOwners.set(target, previous);
				throw error;
			}
		}
		if (!this.#cdp.has(channel)) this.#releaseBrowser(channel);
		return { userControlled: this.#browserOwners.get(target) === channel } as T;
	}

	#releaseBrowser(channel: number): void {
		this.#browserScopes.delete(channel);
		for (const [scope, owner] of this.#browserOwners) if (owner === channel) this.#browserOwners.delete(scope);
	}

	#request<T = unknown>(op: string, args: Record<string, unknown> = {}, timeoutMs = FILE_CALL_MS): Promise<T> {
		if (this.#closed) return Promise.reject(new ComputerError(503, "The computer is offline."));
		const id = newId("call");
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new ComputerError(504, `The computer didn't answer within ${Math.round(timeoutMs / 1000)} seconds.`));
			}, timeoutMs);
			this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
			this.socket.send(JSON.stringify({ type: "call", id, op, args }));
		});
	}

	// ---- file watches (counted, so each `unwatch` takes one away; asked for again when the computer reconnects) ----

	#run<T>(work: () => Promise<T>): Promise<T> {
		const next = this.#serial.then(work, work);
		this.#serial = next.catch(() => undefined);
		return next;
	}

	watch(path: string): Promise<unknown> {
		return this.#run(async () => {
			if (!this.#watching.has(path) && this.#watching.size >= MAX_WATCHED_PATHS) throw new ComputerError(429, `At most ${MAX_WATCHED_PATHS} files can be watched at once`);
			const state = await this.call("watch", { path });
			this.#watching.set(path, (this.#watching.get(path) ?? 0) + 1);
			return state;
		});
	}

	unwatch(path: string): Promise<boolean> {
		return this.#run(async () => {
			const n = this.#watching.get(path);
			if (n === undefined) return false;
			if (n > 1) this.#watching.set(path, n - 1);
			else this.#watching.delete(path);
			await this.call("unwatch", { path }).catch(() => undefined);
			return this.#watching.has(path);
		});
	}

	onFileEvent(listener: (event: FileEvent) => void): () => void {
		this.#fileListeners.add(listener);
		return () => this.#fileListeners.delete(listener);
	}

	/** The computer connected with none of its watches: the Relay's are the truth, so whatever it holds is let go first, then each is asked for as often as it was counted. */
	#rewatch(): Promise<void> {
		return this.#run(async () => {
			await this.call("unwatch_all", {}).catch(() => undefined); // a computer that doesn't know the op has nothing to let go of
			for (const [path, count] of [...this.#watching]) {
				try {
					for (let i = 0; i < count; i++) await this.call("watch", { path });
				} catch (error) {
					if (error instanceof ComputerError && error.status >= 503) return; // the connection failed; the rest is asked for on the next reconnect
					this.#watching.delete(path);
					for (const l of [...this.#fileListeners]) l({ event: "watch_error", path, code: (error as ComputerError).remote?.code ?? null });
				}
			}
		});
	}

	/** Watched paths with their counts: what a reconnect asks for again. */
	get watched(): ReadonlyMap<string, number> {
		return this.#watching;
	}

	// ---- streams ----

	/** Opens a stream of the desktop on `channel`; frames go to `handler` until it is closed (null). */
	async openScreen(channel: number, handler: (data: string | Uint8Array | null) => void, display?: string): Promise<void> {
		// Registered first: the computer may say hello before it answers screen_open, and that must not be lost.
		this.#screens.set(channel, handler);
		try {
			await this.call("screen_open", { channel, ...(display ? { display } : {}) });
		} catch (error) {
			this.#screens.delete(channel);
			throw error;
		}
	}

	screenInput(channel: number, data: string): void {
		if (!this.#closed) this.socket.send(JSON.stringify({ type: "screen", channel, data }));
	}

	closeScreen(channel: number): void {
		this.#screens.delete(channel);
		if (!this.#closed) void this.call("screen_close", { channel }).catch(() => undefined);
	}

	/** A DevTools connection to the computer's browser: its messages go to `handler`, and `send` writes to it. */
	async openBrowser(handler: (data: string | null) => void, thread?: string, agent?: string): Promise<BrowserLink> {
		const { channel, context, note } = await this.call<{ channel: number; context?: string; note?: string }>("browser_connect", { ...(thread ? { thread } : {}), ...(agent ? { agent } : {}) }, 120_000);
		this.#cdp.set(channel, handler);
		if (!agent) this.#browserScopes.set(channel, context ? (thread ?? "") : "");
		return {
			channel,
			...(context ? { context } : {}),
			...(note ? { note } : {}),
			send: (data) => {
				if (this.#cdp.has(channel) && !this.#closed) this.socket.send(JSON.stringify({ type: "cdp", channel, data }));
			},
			close: () => {
				if (!this.#cdp.delete(channel)) return;
				this.#releaseBrowser(channel);
				void this.call("browser_disconnect", { channel, ...(thread ? { thread } : {}) }).catch(() => undefined);
			},
		};
	}

	/** A WebSocket to an app's backend on the computer's loopback: frames go both ways on one channel. A computer that does not know the op answers an error, and the viewer is closed. */
	async openAppSocket(appId: string, path: string, headers: Record<string, string>, handler: (data: Uint8Array | string | null) => void): Promise<{ send(data: Uint8Array | string): void; close(): void }> {
		const { channel } = await this.call<{ channel: number }>("app_ws_open", { id: appId, path, headers });
		this.#appSockets.set(channel, handler);
		return {
			send: (data) => {
				if (this.#appSockets.has(channel) && !this.#closed) this.socket.send(JSON.stringify({ type: "app_ws", channel, data: typeof data === "string" ? data : Buffer.from(data).toString("base64"), binary: typeof data !== "string" }));
			},
			close: () => {
				if (!this.#appSockets.delete(channel)) return;
				void this.call("app_ws_close", { channel }).catch(() => undefined);
			},
		};
	}

	async ping(): Promise<number | null> {
		const start = Date.now();
		try {
			await this.call("ping", {}, 5_000);
			return Date.now() - start;
		} catch {
			return null;
		}
	}
}

const b64 = (data: Uint8Array) => Buffer.from(data).toString("base64");

function parseCapabilities(raw: unknown): Record<string, ComputerCapabilityEntry> | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const out: Record<string, ComputerCapabilityEntry> = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
		const entry = value as Record<string, unknown>;
		if (typeof entry.status !== "string") continue;
		out[key] = typeof entry.reason === "string" ? { status: entry.status, reason: entry.reason } : { status: entry.status };
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/** A reply that says no: its failure, as the caller of a local connection would have seen it. */
function failure(reply: Extract<RelayReply, { ok: false }>, capability: string): Error {
	if (reply.staleIncarnation) return new ComputerError(reply.status ?? 409, reply.message, { code: "stale_incarnation", ...reply.remote });
	return reply.unavailable ? new CapabilityUnavailableError(capability, "it needs a paired personal computer, and none is connected") : new ComputerError(reply.status ?? 502, reply.message, reply.remote);
}

/**
 * A computer whose socket another process holds: every call is a request on the bus, and every stream is frames on it. It looks like a local
 * connection to its caller. What the owning process cannot do for it (the socket went away between the check and the call) comes back as
 * `CapabilityUnavailableError`, the same as no computer at all. When constructed with a `computerId` and `incarnation`, every operation is
 * pinned strictly to that device and live session.
 */
export class RemoteComputer implements Computer {
	readonly protocol: number;
	readonly #streams = new Map<string, (message: RelayStreamMessage) => void>();
	readonly #channels = new Map<number, string>();
	readonly #files = new Set<(event: FileEvent) => void>();
	#listening: (() => void) | null = null;

	constructor(
		private readonly bus: RelayBus,
		readonly ownerId: string,
		readonly info: ComputerInfo | null,
		private readonly capability: string,
		readonly computerId?: string,
		readonly incarnation?: string,
	) {
		this.protocol = info?.protocol ?? PROTOCOL_VERSION;
	}

	/** One subscription to the target's stream subject serves every stream and file listener this object has. */
	#listen(): void {
		if (this.#listening) return;
		this.#listening = this.bus.subscribe(this.ownerId, (m) => {
			if (m.k === "file_event") for (const l of [...this.#files]) l(m.event);
			else if (m.k === "data" || m.k === "end") if (m.dir === "down") this.#streams.get(m.id)?.(m);
		}, this.computerId);
	}

	#maybeUnlisten(): void {
		if (this.#streams.size === 0 && this.#files.size === 0) {
			this.#listening?.();
			this.#listening = null;
		}
	}

	async #ask(request: RelayRequest, timeoutMs: number): Promise<RelayReply & { ok: true }> {
		let reply: RelayReply;
		const pinned: RelayRequest = this.incarnation ? { ...request, incarnation: this.incarnation } : request;
		try {
			reply = await this.bus.request(this.ownerId, pinned, timeoutMs, this.computerId);
		} catch (error) {
			if (error instanceof RelayNobody) throw new CapabilityUnavailableError(this.capability, this.computerId ? `outpost ${this.computerId} is not connected` : "it needs a paired personal computer, and none is connected");
			throw new ComputerError(504, `The computer didn't answer within ${Math.round(timeoutMs / 1000)} seconds.`);
		}
		if (!reply.ok) throw failure(reply, this.capability);
		return reply;
	}

	async call<T = unknown>(op: string, args: Record<string, unknown> = {}, timeoutMs = FILE_CALL_MS): Promise<T> {
		// The owning process times the call itself; the request outlasts it, so its answer is the computer's timeout rather than ours.
		return (await this.#ask({ op: "call", name: op, args, timeoutMs }, timeoutMs + 3_000)).result as T;
	}

	async watch(path: string): Promise<unknown> {
		return (await this.#ask({ op: "watch", path }, FILE_CALL_MS + 3_000)).result;
	}

	async unwatch(path: string): Promise<boolean> {
		return (await this.#ask({ op: "unwatch", path }, FILE_CALL_MS + 3_000)).result === true;
	}

	onFileEvent(listener: (event: FileEvent) => void): () => void {
		this.#files.add(listener);
		this.#listen();
		return () => {
			this.#files.delete(listener);
			this.#maybeUnlisten();
		};
	}

	/** Registers stream `id` before it is opened, so no frame the computer sends first is lost; undone when the open fails. */
	async #open(id: string, request: RelayRequest, handler: (m: RelayStreamMessage) => void, timeoutMs: number): Promise<unknown> {
		this.#streams.set(id, handler);
		this.#listen();
		try {
			return (await this.#ask(request, timeoutMs)).result;
		} catch (error) {
			this.#streams.delete(id);
			this.#maybeUnlisten();
			throw error;
		}
	}

	#end(id: string): void {
		if (!this.#streams.delete(id)) return;
		this.bus.publish(this.ownerId, { k: "end", id, dir: "up" }, this.computerId);
		this.#maybeUnlisten();
	}

	async openScreen(channel: number, handler: (data: string | Uint8Array | null) => void, display?: string): Promise<void> {
		const id = newId("rs");
		await this.#open(id, { op: "screen_open", id, channel, ...(display ? { display } : {}) }, (m) => this.#down(id, m, handler), 30_000 + 3_000);
		this.#channels.set(channel, id);
	}

	screenInput(channel: number, data: string): void {
		const id = this.#channels.get(channel);
		if (id) this.bus.publish(this.ownerId, { k: "data", id, dir: "up", binary: false, data }, this.computerId);
	}

	closeScreen(channel: number): void {
		const id = this.#channels.get(channel);
		this.#channels.delete(channel);
		if (id) this.#end(id);
	}

	#down(id: string, m: RelayStreamMessage, handler: (data: string | Uint8Array | null) => void): void {
		if (m.k === "end") {
			this.#streams.delete(id);
			this.#maybeUnlisten();
			handler(null);
		} else if (m.k === "data") handler(m.binary ? new Uint8Array(Buffer.from(m.data, "base64")) : m.data);
	}

	async openBrowser(handler: (data: string | null) => void, thread?: string, agent?: string): Promise<BrowserLink> {
		const id = newId("rb");
		const opened = ((await this.#open(id, { op: "browser_open", id, ...(thread ? { thread } : {}), ...(agent ? { agent } : {}) }, (m) => this.#down(id, m, (d) => handler(d === null ? null : String(d))), 120_000 + 3_000)) ?? {}) as { channel?: number; context?: string; note?: string };
		return { ...opened, send: (data) => this.#streams.has(id) && this.bus.publish(this.ownerId, { k: "data", id, dir: "up", binary: false, data }, this.computerId), close: () => this.#end(id) };
	}

	/** Opens a streamed coding exec on the device: events come down as JSON frames, stdin and pause go up as JSON controls. */
	async openExec(input: CodingExecInput, onEvent: (event: CodingExecEvent) => void): Promise<CodingExecHandle> {
		const id = newId("rx");
		let ended = false;
		await this.#open(
			id,
			{ op: "exec_open", id, args: input },
			(m) => {
				if (m.k === "end") {
					this.#streams.delete(id);
					this.#maybeUnlisten();
					if (!ended) onEvent({ type: "exit", code: null, signal: "SIGKILL" });
					return;
				}
				if (m.k !== "data") return;
				try {
					const event = JSON.parse(m.data) as CodingExecEvent;
					if (event.type === "exit") ended = true;
					onEvent(event);
				} catch {
					// A frame that is not an event: the stream stays open for the next one.
				}
			},
			35_000,
		);
		const up = (control: object) => {
			if (this.#streams.has(id)) this.bus.publish(this.ownerId, { k: "data", id, dir: "up", binary: false, data: JSON.stringify(control) }, this.computerId);
		};
		return {
			write: (data) => up({ k: "stdin", data }),
			endStdin: () => up({ k: "stdin_end" }),
			setPaused: (paused) => up({ k: "pause", paused }),
			abort: () => this.#end(id),
		};
	}

	async openAppSocket(appId: string, path: string, headers: Record<string, string>, handler: (data: Uint8Array | string | null) => void): Promise<{ send(data: Uint8Array | string): void; close(): void }> {
		const id = newId("ra");
		await this.#open(id, { op: "appws_open", id, appId, path, headers }, (m) => this.#down(id, m, handler), FILE_CALL_MS + 3_000);
		return {
			send: (data) => this.#streams.has(id) && this.bus.publish(this.ownerId, { k: "data", id, dir: "up", binary: typeof data !== "string", data: typeof data === "string" ? data : b64(data) }, this.computerId),
			close: () => this.#end(id),
		};
	}

	async ping(): Promise<number | null> {
		const start = Date.now();
		try {
			await this.call("ping", {}, 5_000);
			return Date.now() - start;
		} catch {
			return null;
		}
	}
}

type InfoReplyPayload = { info?: ComputerInfo | null; computerId?: string; incarnation?: string } & Partial<ComputerInfo>;

function unpackInfo(result: unknown, fallbackId?: string): { info: ComputerInfo | null; computerId?: string; incarnation?: string } {
	if (result && typeof result === "object" && "info" in (result as Record<string, unknown>)) {
		const r = result as InfoReplyPayload;
		return {
			info: (r.info as ComputerInfo | null) ?? null,
			...(typeof r.computerId === "string" ? { computerId: r.computerId } : fallbackId ? { computerId: fallbackId } : {}),
			...(typeof r.incarnation === "string" ? { incarnation: r.incarnation } : {}),
		};
	}
	return { info: (result as ComputerInfo | null) ?? null, ...(fallbackId ? { computerId: fallbackId } : {}) };
}

/**
 * A computer/outpost as seen from a process that may not hold its socket (a Runner calling outpost tools, a Gate relaying a hosted app): asks
 * the bus who does. When `target.computerId` is given, routes strictly to that device (and checks `target.incarnation` when provided).
 * No process holding a live `pimc_` connection is `CapabilityUnavailableError`, cleanly, as is a bus that is not configured.
 */
export async function acquireRemote(bus: RelayBus | null, ownerId: string, capability: string, target?: OutpostTarget): Promise<RemoteComputer> {
	if (!bus) throw new CapabilityUnavailableError(capability, target?.computerId ? `outpost ${target.computerId} is not connected` : "it needs a paired personal computer, and none is connected");
	let reply: RelayReply;
	try {
		reply = await bus.request(ownerId, { op: "info", ...(target?.incarnation ? { incarnation: target.incarnation } : {}) }, 2_000, target?.computerId);
	} catch {
		throw new CapabilityUnavailableError(capability, target?.computerId ? `outpost ${target.computerId} is not connected` : "it needs a paired personal computer, and none is connected");
	}
	if (!reply.ok) throw failure(reply, capability);
	const unpacked = unpackInfo(reply.result, target?.computerId);
	return new RemoteComputer(bus, ownerId, unpacked.info, capability, unpacked.computerId ?? target?.computerId, target?.incarnation ?? unpacked.incarnation);
}

export type AppHttpRequest = { method: string; path: string; headers: Record<string, string>; body?: Uint8Array };
export type AppHttpResponse = { status: number; headers: Record<string, string | string[]>; body: Uint8Array };

const linkKey = (ownerId: string, computerId: string) => `${ownerId}\u0000${computerId}`;

function normalizeOutpostName(raw: string): string {
	const name = raw.trim().slice(0, 80);
	if (!name) throw new BadRequestError("Outpost name must not be empty");
	return name;
}

function isUniqueViolation(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "23505";
}

type ActiveComputerRow = {
	id: string;
	name: string;
	protocol: number;
	lastSeenAt: Date | null;
	machine: string | null;
	createdAt: Date | null;
	isLegacyDefault: boolean;
};

/**
 * Relay: the personal computers / outposts paired with this Pim, and what runs through them. Pairing issues a `pimc_` token; each outpost connects
 * out with its own token (so it needs no open port), and everything a space does on an outpost — its files, commands, browser, desktop and app
 * backends — is routed by `(ownerId, computerId)` and checked against its live `incarnation`. Screen and media never pass through the Runner or the
 * chat bus. With no outpost connected, `acquire` / `acquireTarget` says so with `CapabilityUnavailableError`, and nothing that does not need one is affected.
 */
export class Relay {
	/** Live sockets keyed by `${ownerId}\0${computerId}`, supporting multiple simultaneous outposts per owner. */
	readonly #links = new Map<string, ComputerConnection>();
	readonly #askedToUpdate = new Map<string, number>();
	readonly #states = new Map<string, { watching: Map<string, number>; listeners: Set<(event: FileEvent) => void> }>();
	#bus: RelayBus | null = null;
	#optionalColumns: Promise<{ machine: boolean; createdAt: boolean; isLegacyDefault: boolean }> | null = null;
	/** Set by the Gate, so a computer's triggers frames have somewhere to go. */
	computerTriggers: ComputerTriggersHost | null = null;
	/** Set by the Gate, so the hooks a terminal on a computer sends have somewhere to go (`servePimOsHooks`). */
	pimosHook: PimOsHookHandler | null = null;
	/** Told when an owner's computer is paired, forgotten, connects or drops, so their open apps show it (set by the Gate; the Live service carries it on). */
	changed: ((ownerId: string) => void) | null = null;
	/** Names this process on the bus, so it hears its own notices as its own. */
	#holder = newId("relay");
	/** Target-scoped bus subscriptions (`${ownerId}\0${computerId}`). */
	readonly #serving = new Map<string, { stop: () => void; unfile: () => void }>();
	/** Legacy owner-scoped bus subscriptions (`ownerId`), served ONLY by a deterministic legacy/managed computer, never by additional outposts. */
	readonly #servingOwner = new Map<string, { computerId: string; stop: () => void; unfile: () => void }>();
	/** The streams other processes opened on computers this process holds: frames from the viewer go to `up`, and `close` ends them. */
	readonly #hosted = new Map<string, { up(data: string | Uint8Array): void; close(): void }>();

	#state(ownerId: string, computerId: string) {
		const key = linkKey(ownerId, computerId);
		let s = this.#states.get(key);
		if (!s) this.#states.set(key, (s = { watching: new Map(), listeners: new Set() }));
		return s;
	}

	/** The connection this process holds for a computer, while it is being heard from: one gone silent is dropped here. */
	#link(ownerId: string, computerId: string): ComputerConnection | undefined {
		const link = this.#links.get(linkKey(ownerId, computerId));
		if (!link?.silent) return link;
		this.#expire(link);
		return undefined;
	}

	#expire(link: ComputerConnection): void {
		this.disconnected(link);
		link.close(SILENT, "The computer went silent");
	}

	/** Drops every computer gone silent, and says when the next one would be if it stays quiet (null: none is held). Run by the process that holds the sockets. */
	expireSilent(): number | null {
		let next: number | null = null;
		for (const link of [...this.#links.values()]) {
			if (link.silent) this.#expire(link);
			else next = Math.min(next ?? Infinity, link.silentAt + 1);
		}
		return next;
	}

	/** All live connections held in this process for `ownerId`, newest first. */
	#ownerLinks(ownerId: string): ComputerConnection[] {
		const out: ComputerConnection[] = [];
		for (const conn of [...this.#links.values()]) if (conn.ownerId === ownerId && this.#link(ownerId, conn.computerId)) out.push(conn);
		return out.sort((a, b) => b.connectedAt - a.connectedAt);
	}

	#columns(): Promise<{ machine: boolean; createdAt: boolean; isLegacyDefault: boolean }> {
		if (!this.#optionalColumns) {
			this.#optionalColumns = this.db
				.anonymous(async (tx) => {
					// `machine` and `created_at` are added by server migrations 0630/0631; tolerate schemas that only ran foundation+app migrations.
					const cols = new Set((await tx.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = 'pim_app' AND table_name = 'computers'")).rows.map((r) => r.column_name));
					return { machine: cols.has("machine"), createdAt: cols.has("created_at"), isLegacyDefault: cols.has("is_legacy_default") };
				})
				.catch((error) => {
					this.#optionalColumns = null;
					throw error;
				});
		}
		return this.#optionalColumns;
	}

	async #activeComputers(ownerId: string): Promise<ActiveComputerRow[]> {
		const cols = await this.#columns();
		return this.db.owner(ownerId, async (tx) => {
			const rows = (
				await tx.query(
					`SELECT id, name, protocol, last_seen_at${cols.machine ? ", machine" : ""}${cols.createdAt ? ", created_at" : ""}${cols.isLegacyDefault ? ", is_legacy_default" : ""} FROM pim_app.computers WHERE revoked_at IS NULL ORDER BY ${cols.createdAt ? "created_at, " : ""}id`,
				)
			).rows as { id: string; name: string; protocol: number; last_seen_at: Date | null; machine?: string | null; created_at?: Date | null; is_legacy_default?: boolean }[];
			return rows.map((row) => {
				const machine = row.machine ?? null;
				return {
					id: row.id,
					name: row.name,
					protocol: row.protocol,
					lastSeenAt: row.last_seen_at,
					machine,
					createdAt: row.created_at ?? null,
					// Managed PimOS rows (`machine IS NOT NULL`) are never legacy single-computer slots, even if backfilled before upgrade.
					isLegacyDefault: Boolean(row.is_legacy_default) && machine === null,
				};
			});
		});
	}

	/**
	 * Resolves the single deterministic computer for an untargeted legacy operation:
	 * - 0 active computers -> `CapabilityUnavailableError`
	 * - 1 active computer -> that exact computer
	 * - >1 active computers -> ONLY if there is a single deterministic managed/legacy-default computer; otherwise refuses with 409 `ambiguous_outpost`.
	 */
	async #resolveDefault(ownerId: string, capability: string): Promise<ActiveComputerRow> {
		const rows = await this.#activeComputers(ownerId);
		if (rows.length === 0) throw new CapabilityUnavailableError(capability, "it needs a paired personal computer, and none is connected");
		if (rows.length === 1) return rows[0]!;
		const defaults = rows.filter((r) => r.isLegacyDefault || r.machine !== null);
		if (defaults.length === 1) return defaults[0]!;
		const names = rows.map((r) => r.name).join(", ");
		throw new ConflictError(`Multiple outposts are paired (${names}); specify which outpost to target.`, "ambiguous_outpost");
	}

	async #revokeOrphanConsumer(ownerId: string, consumerId: string): Promise<void> {
		await this.db.owner(ownerId, async (tx) => {
			await tx.query("UPDATE pim_app.token_consumers SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1", [consumerId]);
		}).catch(() => undefined);
	}

	constructor(
		private readonly db: Db,
		private readonly identity = new Identity(db),
		private readonly authz = new Authorizer(db),
		/** The key app backends' request signatures are made from, as the space's own key is for the Worker; one per process unless configured. */
		private readonly appKey: string = secret(),
	) {}

	/**
	 * Pairs a new outpost for `p` without revoking any other active outposts of the owner. Each outpost gets its own `computerId` and `pimc_`
	 * token, and active outposts of one owner have transaction-safe unique names (case-insensitively) enforced by `computers_active_owner_name_idx`.
	 */
	async pairOutpost(p: Principal, rawName: string, protocol: 1 | 2 = 2): Promise<{ computerId: string; name: string; token: string }> {
		await this.authz.enforce(p, "computer:use");
		const name = normalizeOutpostName(rawName);
		const computerId = newId("pc");
		const cols = await this.#columns();
		const consumer = await this.identity.issueConsumer(p.ownerId, "computer", { label: name, scopes: ["computer:connect"], metadata: { computerId } });
		try {
			await this.db.owner(p.ownerId, async (tx) => {
				if (cols.isLegacyDefault) {
					await tx.query("INSERT INTO pim_app.computers (id, owner_id, name, protocol, consumer_id, is_legacy_default) VALUES ($1,$2,$3,$4,$5,false)", [computerId, p.ownerId, name, protocol, consumer.id]);
				} else {
					await tx.query("INSERT INTO pim_app.computers (id, owner_id, name, protocol, consumer_id) VALUES ($1,$2,$3,$4,$5)", [computerId, p.ownerId, name, protocol, consumer.id]);
				}
			});
		} catch (error) {
			await this.#revokeOrphanConsumer(p.ownerId, consumer.id);
			if (isUniqueViolation(error)) throw new ConflictError(`An outpost named "${name}" is already paired`);
			throw error;
		}
		this.changed?.(p.ownerId);
		return { computerId, name, token: consumer.token };
	}

	/** Renames a paired outpost without changing its stable `computerId` or live `incarnation`; concurrent name collisions fail with 409. */
	async renameOutpost(p: Principal, computerId: string, rawName: string): Promise<{ id: string; name: string }> {
		await this.authz.enforce(p, "computer:use");
		const name = normalizeOutpostName(rawName);
		try {
			const updated = await this.db.owner(p.ownerId, async (tx) =>
				(await tx.query("UPDATE pim_app.computers SET name = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING id", [computerId, name])).rowCount,
			);
			if (!updated) throw new NotFoundError("Outpost not found");
		} catch (error) {
			if (isUniqueViolation(error)) throw new ConflictError(`An outpost named "${name}" is already paired`);
			throw error;
		}
		this.changed?.(p.ownerId);
		return { id: computerId, name };
	}

	/** Revokes one paired outpost: only its token and live socket are ended; other outposts of the owner keep running. */
	async unpairOutpost(p: Principal, computerId: string): Promise<void> {
		await this.authz.enforce(p, "computer:use");
		const revoked = await this.db.owner(p.ownerId, async (tx) => {
			const row = (await tx.query("UPDATE pim_app.computers SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING consumer_id", [computerId])).rows[0] as { consumer_id: string | null } | undefined;
			if (!row) throw new NotFoundError("Outpost not found");
			if (row.consumer_id) await tx.query("UPDATE pim_app.token_consumers SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1", [row.consumer_id]);
			return true;
		});
		if (revoked) {
			this.disconnect(p.ownerId, 1000, "Unpaired", computerId);
			this.changed?.(p.ownerId);
		}
	}

	/** Every active (non-revoked) outpost paired by `p`'s owner, with live online status and current incarnation. */
	async listOutposts(p: Principal): Promise<OutpostRecord[]> {
		await this.authz.enforce(p, "api:read");
		const rows = await this.#activeComputers(p.ownerId);
		return Promise.all(
			rows.map(async (row): Promise<OutpostRecord> => {
				const link = this.#link(p.ownerId, row.id) ?? (await acquireRemote(this.#bus, p.ownerId, "status", { computerId: row.id }).catch(() => null));
				return {
					id: row.id,
					name: row.name,
					protocol: row.protocol,
					machine: row.machine,
					lastSeenAt: row.lastSeenAt ? row.lastSeenAt.getTime() : null,
					createdAt: row.createdAt ? row.createdAt.getTime() : null,
					online: link !== null,
					incarnation: link?.incarnation ?? null,
					info: link?.info ?? null,
				};
			}),
		);
	}

	/**
	 * Legacy single-computer pair (`POST /api/computer`): serializes per owner under a transaction-scoped advisory lock and manages ONLY
	 * the single deterministic legacy default slot (`is_legacy_default = true AND machine IS NULL`), replacing any prior legacy default while
	 * NEVER revoking managed PimOS machines (`machine IS NOT NULL`) or separately paired Outposts (`is_legacy_default = false`).
	 * Name collisions with active Outposts roll back cleanly with 409 without revoking any existing row or leaking an active consumer.
	 */
	async pair(p: Principal, rawName: string, protocol: 1 | 2): Promise<{ computerId: string; token: string }> {
		await this.authz.enforce(p, "computer:use");
		const name = normalizeOutpostName(rawName);
		const computerId = newId("pc");
		const cols = await this.#columns();
		const consumer = await this.identity.issueConsumer(p.ownerId, "computer", { label: name, scopes: ["computer:connect"], metadata: { computerId } });
		let replacedIds: string[] = [];
		try {
			replacedIds = await this.db.owner(p.ownerId, async (tx) => {
				// Serialize legacy slot mutations per owner so concurrent legacy pair()/unpair() never produce duplicate defaults or orphan consumers.
				await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`pim_app.computers.legacy:${p.ownerId}`]);
				if (!cols.isLegacyDefault) {
					const active = (
						await tx.query(`SELECT id, name, consumer_id${cols.machine ? ", machine" : ""} FROM pim_app.computers WHERE revoked_at IS NULL ORDER BY id`)
					).rows as { id: string; name: string; consumer_id: string | null; machine?: string | null }[];
					if (active.length > 1) {
						throw new ConflictError(`Multiple outposts are paired (${active.map((r) => r.name).join(", ")}); use POST /api/outposts to pair an additional outpost.`, "ambiguous_outpost");
					}
					if (active.length === 1 && (active[0]!.machine ?? null) !== null) {
						throw new ConflictError("Managed computer cannot be replaced through legacy pair; use POST /api/outposts instead.", "managed_computer");
					}
					const ids = active.map((r) => r.id);
					const oldConsumers = active.map((r) => r.consumer_id).filter((id): id is string => typeof id === "string" && id !== consumer.id);
					if (ids.length > 0) await tx.query("UPDATE pim_app.computers SET revoked_at = now() WHERE id = ANY($1) AND revoked_at IS NULL", [ids]);
					if (oldConsumers.length > 0) await tx.query("UPDATE pim_app.token_consumers SET revoked_at = coalesce(revoked_at, now()) WHERE id = ANY($1)", [oldConsumers]);
					await tx.query("INSERT INTO pim_app.computers (id, owner_id, name, protocol, consumer_id) VALUES ($1,$2,$3,$4,$5)", [computerId, p.ownerId, name, protocol, consumer.id]);
					return ids;
				}
				const replaced = (
					await tx.query(
						`UPDATE pim_app.computers SET revoked_at = now() WHERE revoked_at IS NULL AND is_legacy_default = true${cols.machine ? " AND machine IS NULL" : ""} RETURNING id, consumer_id`,
					)
				).rows as { id: string; consumer_id: string | null }[];
				const oldConsumers = replaced.map((r) => r.consumer_id).filter((id): id is string => typeof id === "string" && id !== consumer.id);
				if (oldConsumers.length > 0) await tx.query("UPDATE pim_app.token_consumers SET revoked_at = coalesce(revoked_at, now()) WHERE id = ANY($1)", [oldConsumers]);
				await tx.query("INSERT INTO pim_app.computers (id, owner_id, name, protocol, consumer_id, is_legacy_default) VALUES ($1,$2,$3,$4,$5,true)", [computerId, p.ownerId, name, protocol, consumer.id]);
				return replaced.map((r) => r.id);
			});
		} catch (error) {
			await this.#revokeOrphanConsumer(p.ownerId, consumer.id);
			if (isUniqueViolation(error)) throw new ConflictError(`An outpost named "${name}" is already paired`);
			throw error;
		}
		for (const oldId of replacedIds) this.disconnect(p.ownerId, 1000, "Replaced", oldId);
		this.changed?.(p.ownerId);
		return { computerId, token: consumer.token };
	}

	/**
	 * Legacy single-computer unpair (`DELETE /api/computer`): revokes ONLY the legacy default computer (`is_legacy_default = true AND machine IS NULL`),
	 * or the sole unmanaged computer when only one exists. Never revokes managed PimOS machines (`machine IS NOT NULL`) or additional Outposts, and
	 * refuses with 409 when multiple Outposts exist with no legacy default.
	 */
	async unpair(p: Principal): Promise<void> {
		await this.authz.enforce(p, "computer:use");
		const cols = await this.#columns();
		const revokedIds = await this.db.owner(p.ownerId, async (tx) => {
			await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`pim_app.computers.legacy:${p.ownerId}`]);
			const rows = (
				await tx.query(
					`SELECT id, name, consumer_id${cols.isLegacyDefault ? ", is_legacy_default" : ""}${cols.machine ? ", machine" : ""} FROM pim_app.computers WHERE revoked_at IS NULL ORDER BY id`,
				)
			).rows as { id: string; name: string; consumer_id: string | null; is_legacy_default?: boolean; machine?: string | null }[];
			if (rows.length === 0) return [];
			const legacy = cols.isLegacyDefault
				? rows.filter((r) => r.is_legacy_default === true && (r.machine ?? null) === null)
				: rows.length === 1 && (rows[0]!.machine ?? null) === null
					? rows
					: [];
			const target = legacy.length > 0 ? legacy : rows.length === 1 && (rows[0]!.machine ?? null) === null ? rows : null;
			if (!target) {
				if (rows.length === 1 && (rows[0]!.machine ?? null) !== null) {
					throw new ConflictError("Managed computer cannot be removed through legacy unpair.", "managed_computer");
				}
				const names = rows.map((r) => r.name).join(", ");
				throw new ConflictError(`Multiple outposts are paired (${names}); unpair a specific outpost with DELETE /api/outposts/:id.`, "ambiguous_outpost");
			}
			const ids = target.map((r) => r.id);
			const consumers = target.map((r) => r.consumer_id).filter((id): id is string => typeof id === "string");
			await tx.query("UPDATE pim_app.computers SET revoked_at = now() WHERE id = ANY($1) AND revoked_at IS NULL", [ids]);
			if (consumers.length > 0) await tx.query("UPDATE pim_app.token_consumers SET revoked_at = coalesce(revoked_at, now()) WHERE id = ANY($1)", [consumers]);
			return ids;
		});
		for (const id of revokedIds) this.disconnect(p.ownerId, 1000, "Unpaired", id);
		if (revokedIds.length > 0) this.changed?.(p.ownerId);
	}

	async status(p: Principal) {
		await this.authz.enforce(p, "api:read");
		const rows = await this.#activeComputers(p.ownerId);
		if (rows.length === 0) return { state: "none" as const, computer: null, ambiguous: false };
		const defaults = rows.filter((r) => r.isLegacyDefault || r.machine !== null);
		const row = rows.length === 1 ? rows[0]! : defaults.length === 1 ? defaults[0]! : null;
		if (!row) return { state: "none" as const, computer: null, ambiguous: true };
		const link: Computer | null = this.#link(p.ownerId, row.id) ?? (await acquireRemote(this.#bus, p.ownerId, "status", { computerId: row.id }).catch(() => null));
		return {
			state: link ? ("online" as const) : ("offline" as const),
			ambiguous: false,
			computer: { id: row.id, name: row.name, lastSeenAt: row.lastSeenAt, info: link?.info ?? null, incarnation: link?.incarnation ?? null },
		};
	}

	/**
	 * A computer/outpost connects with its `pimc_` token. A revoked token, an owner who is suspended (403) or deleted (410), and a token that is not a computer's
	 * are refused before anything is kept. A second connection with the same `computerId` replaces only the earlier connection of that same outpost (REPLACED);
	 * other paired outposts of the same owner stay connected.
	 */
	async connect(token: string, socket: ComputerSocket): Promise<ComputerConnection> {
		const p = await this.identity.authenticate(token);
		if (p.kind !== "token" || !p.scopes.includes("computer:connect")) throw new NotFoundError("Not a computer token");
		await this.authz.enforce(p, "computer:connect");
		const cols = await this.#columns();
		const { computerId, serveLegacyOwner } = await this.db.owner(p.ownerId, async (tx) => {
			const c = (
				await tx.query(
					`SELECT id${cols.isLegacyDefault ? ", is_legacy_default" : ""}${cols.machine ? ", machine" : ""} FROM pim_app.computers WHERE consumer_id = $1 AND revoked_at IS NULL`,
					[p.tokenId],
				)
			).rows[0] as { id: string; is_legacy_default?: boolean; machine?: string | null } | undefined;
			if (!c) throw new NotFoundError("This computer is no longer paired");
			await tx.query("UPDATE pim_app.computers SET last_seen_at = now() WHERE id = $1", [c.id]);
			return { computerId: c.id, serveLegacyOwner: (c.is_legacy_default ?? false) || (c.machine ?? null) !== null };
		});
		const conn = new ComputerConnection(p.ownerId, computerId, p.tokenId, socket, this.#state(p.ownerId, computerId), (c) => {
			this.#maybeAskUpdate(c);
			void this.db.owner(p.ownerId, (tx) => tx.query("UPDATE pim_app.computers SET protocol = $2, last_seen_at = now() WHERE id = $1", [computerId, Math.min(c.protocol, 2)])).catch(() => undefined);
		});
		conn.triggers = this.computerTriggers?.open(conn, token) ?? null;
		conn.pimos = this.pimosHook ? (hook, signal) => this.pimosHook!(p.ownerId, hook, signal) : null;
		const key = linkKey(p.ownerId, computerId);
		const previous = this.#links.get(key);
		this.#links.set(key, conn);
		previous?.close(REPLACED, "Another computer connected with this token");
		// The old socket may be dead and never report its close: what waited on it ends now.
		previous?.closed();
		this.#serve(p.ownerId, computerId, conn, serveLegacyOwner);
		// A rebuilt connection is news to nobody.
		if (!socket.session) this.changed?.(p.ownerId);
		return conn;
	}

	/** The socket closed. A replaced connection does not remove its successor. */
	disconnected(conn: ComputerConnection): void {
		conn.closed();
		const key = linkKey(conn.ownerId, conn.computerId);
		if (this.#links.get(key) === conn) {
			this.#unlink(conn.ownerId, conn.computerId);
			this.changed?.(conn.ownerId);
		}
	}

	/** Closes one outpost's socket when `computerId` is given, or all sockets of `ownerId` otherwise. */
	disconnect(ownerId: string, code = 1000, reason = "Unpaired", computerId?: string): void {
		if (computerId) {
			const link = this.#links.get(linkKey(ownerId, computerId));
			this.#unlink(ownerId, computerId);
			link?.close(code, reason);
			return;
		}
		for (const link of this.#ownerLinks(ownerId)) {
			this.#unlink(ownerId, link.computerId);
			link.close(code, reason);
		}
	}

	#unlink(ownerId: string, computerId: string): void {
		const key = linkKey(ownerId, computerId);
		this.#links.delete(key);
		const serving = this.#serving.get(key);
		this.#serving.delete(key);
		serving?.stop();
		serving?.unfile();
		const ownerServing = this.#servingOwner.get(ownerId);
		if (ownerServing?.computerId === computerId) {
			this.#servingOwner.delete(ownerId);
			ownerServing.stop();
			ownerServing.unfile();
		}
	}

	// ---- across processes ----

	/**
	 * Lets other processes reach computers this one holds: the Gate serving `/hosted/*` or a Runner calling outpost tools asks on the bus,
	 * and the process holding that outpost's socket answers. Without a bus, an outpost is reachable only from the process that holds it.
	 */
	useBus(bus: RelayBus): void {
		this.#bus = bus;
	}

	/** This process holds `(ownerId, computerId)`: serve its target-scoped subject (and legacy owner subject ONLY for the deterministic legacy/managed computer). */
	#serve(ownerId: string, computerId: string, conn: ComputerConnection, serveLegacyOwner: boolean): void {
		const bus = this.#bus;
		if (!bus) return;
		const key = linkKey(ownerId, computerId);
		if (!this.#serving.has(key)) {
			const forward = (event: FileEvent) => bus.publish(ownerId, { k: "file_event", event }, computerId);
			this.#state(ownerId, computerId).listeners.add(forward);
			const stop = bus.serve(ownerId, { rpc: (request) => this.#answer(ownerId, computerId, request), stream: (message) => this.#heard(ownerId, computerId, message) }, computerId);
			this.#serving.set(key, { stop, unfile: () => this.#state(ownerId, computerId).listeners.delete(forward) });
		}
		bus.publish(ownerId, { k: "connected", holder: this.#holder, at: conn.connectedAt, computerId }, computerId);
		if (serveLegacyOwner) this.#serveOwnerFallback(ownerId, conn);
	}

	#serveOwnerFallback(ownerId: string, conn: ComputerConnection): void {
		const bus = this.#bus;
		if (!bus) return;
		const previous = this.#servingOwner.get(ownerId);
		if (previous) {
			previous.stop();
			previous.unfile();
		}
		const computerId = conn.computerId;
		const forward = (event: FileEvent) => bus.publish(ownerId, { k: "file_event", event });
		this.#state(ownerId, computerId).listeners.add(forward);
		const stop = bus.serve(ownerId, {
			rpc: (request) => this.#answer(ownerId, computerId, request, false),
			stream: (message) => this.#heard(ownerId, computerId, message),
		});
		this.#servingOwner.set(ownerId, { computerId, stop, unfile: () => this.#state(ownerId, computerId).listeners.delete(forward) });
		bus.publish(ownerId, { k: "connected", holder: this.#holder, at: conn.connectedAt, computerId });
	}

	/** Another process accepted the same outpost: the older of the two connections for that `computerId` is the stale one, and closes. */
	#heard(ownerId: string, computerId: string, m: RelayStreamMessage): void {
		if (m.k === "connected") {
			if (m.computerId !== undefined && m.computerId !== computerId) return;
			const link = this.#links.get(linkKey(ownerId, computerId));
			if (m.holder === this.#holder || !link) return;
			if (link.connectedAt < m.at || (link.connectedAt === m.at && this.#holder < m.holder)) {
				this.#unlink(ownerId, computerId);
				link.close(REPLACED, "Another computer connected with this token");
			}
			return;
		}
		if (m.k === "data" && m.dir === "up") this.#hosted.get(m.id)?.up(m.binary ? new Uint8Array(Buffer.from(m.data, "base64")) : m.data);
		else if (m.k === "end" && m.dir === "up") this.#hosted.get(m.id)?.close();
	}

	/** One request from another process, run on the specific outpost `(ownerId, computerId)` this process holds. */
	async #answer(ownerId: string, computerId: string, request: RelayRequest, targetScoped = true): Promise<RelayReply> {
		const link = this.#link(ownerId, computerId);
		if (!link) return { ok: false, unavailable: true, message: "No computer is connected here" };
		if (request.incarnation && link.incarnation !== request.incarnation) {
			return { ok: false, status: 409, staleIncarnation: true, message: `Outpost ${computerId} reconnected with a new session incarnation; stale operation refused.` };
		}
		const bus = this.#bus!;
		const target = targetScoped ? computerId : undefined;
		const down = (id: string, data: string | Uint8Array | null) => {
			if (data === null) {
				this.#hosted.delete(id);
				bus.publish(ownerId, { k: "end", id, dir: "down" }, target);
			} else bus.publish(ownerId, { k: "data", id, dir: "down", binary: typeof data !== "string", data: typeof data === "string" ? data : b64(data) }, target);
		};
		try {
			switch (request.op) {
				case "info":
					return { ok: true, result: { info: link.info, computerId: link.computerId, incarnation: link.incarnation } };
				case "call":
					return { ok: true, result: await link.call(request.name, request.args, request.timeoutMs) };
				case "watch":
					return { ok: true, result: await link.watch(request.path) };
				case "unwatch":
					return { ok: true, result: await link.unwatch(request.path) };
				case "screen_open":
					await link.openScreen(request.channel, (data) => down(request.id, data), request.display);
					this.#hosted.set(request.id, { up: (data) => link.screenInput(request.channel, String(data)), close: () => (this.#hosted.delete(request.id), link.closeScreen(request.channel)) });
					return { ok: true };
				case "browser_open": {
					const transport = await link.openBrowser((data) => down(request.id, data), request.thread, request.agent);
					this.#hosted.set(request.id, { up: (data) => transport.send(String(data)), close: () => (this.#hosted.delete(request.id), transport.close()) });
					return { ok: true, result: { ...(transport.channel !== undefined ? { channel: transport.channel } : {}), ...(transport.context ? { context: transport.context } : {}), ...(transport.note ? { note: transport.note } : {}) } };
				}
				case "appws_open": {
					const transport = await link.openAppSocket(request.appId, request.path, request.headers, (data) => down(request.id, data));
					this.#hosted.set(request.id, { up: (data) => transport.send(data), close: () => (this.#hosted.delete(request.id), transport.close()) });
					return { ok: true };
				}
				case "exec_open": {
					if (!link.openExec) return { ok: false, status: 501, message: "This computer does not offer coding exec streams. Update pim-computer." };
					const transport = await link.openExec(request.args, (event) => {
						down(request.id, JSON.stringify(event));
						if (event.type === "exit") {
							this.#hosted.delete(request.id);
							bus.publish(ownerId, { k: "end", id: request.id, dir: "down" }, target);
						}
					});
					this.#hosted.set(request.id, {
						up: (data) => {
							try {
								const control = JSON.parse(String(data)) as { k?: unknown; data?: unknown; paused?: unknown };
								if (control.k === "stdin" && typeof control.data === "string") transport.write(control.data);
								else if (control.k === "stdin_end") transport.endStdin();
								else if (control.k === "pause") transport.setPaused?.(control.paused === true);
							} catch {
								// A control frame that does not parse ends nothing.
							}
						},
						close: () => (this.#hosted.delete(request.id), transport.abort()),
					});
					return { ok: true };
				}
			}
		} catch (error) {
			if (error instanceof ComputerError) return { ok: false, status: error.status, message: error.message, ...(error.remote ? { remote: error.remote } : {}) };
			return { ok: false, status: 500, message: (error as Error).message };
		}
	}

	/**
	 * Acquires an outpost for `ownerId`. When `target.computerId` is given, routes strictly to that device (and checks `target.incarnation` when provided).
	 * Without `target`, resolves the single deterministic computer (sole paired computer, or single managed/legacy-default computer) and routes strictly to
	 * its `computerId`; refuses with 409 `ambiguous_outpost` when multiple separately paired Outposts exist with no deterministic default.
	 */
	async acquire(ownerId: string, capability: string, target?: OutpostTarget): Promise<Computer> {
		const resolvedTarget: OutpostTarget = target?.computerId
			? target
			: { computerId: (await this.#resolveDefault(ownerId, capability)).id, ...(target?.incarnation ? { incarnation: target.incarnation } : {}) };
		const computerId = resolvedTarget.computerId!;
		const link = this.#link(ownerId, computerId);
		if (link) {
			if (resolvedTarget.incarnation && link.incarnation !== resolvedTarget.incarnation) {
				throw new ComputerError(409, `Outpost ${computerId} reconnected with a new session incarnation; stale operation refused.`, { code: "stale_incarnation" });
			}
			return link;
		}
		return acquireRemote(this.#bus, ownerId, capability, resolvedTarget);
	}

	/**
	 * Authorizes `p` for `computer:use`, verifies `(p.ownerId, target.computerId)` is an active (non-revoked) outpost of that owner,
	 * and acquires its live connection pinned to `target.incarnation` when given. Device IDs are never bearer capabilities.
	 */
	async acquireTarget(p: Principal, target: { computerId: string; incarnation?: string }, capability: string, busOverride?: RelayBus | null): Promise<Computer> {
		await this.authz.enforce(p, "computer:use");
		const row = await this.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT id, name FROM pim_app.computers WHERE id = $1 AND revoked_at IS NULL", [target.computerId])).rows[0] as { id: string; name: string } | undefined);
		if (!row) throw new CapabilityUnavailableError(capability, `outpost ${target.computerId} is not paired or has been revoked`);
		const local = this.#link(p.ownerId, row.id);
		if (local) {
			if (target.incarnation && local.incarnation !== target.incarnation) {
				throw new ComputerError(409, `Outpost "${row.name}" (${row.id}) reconnected with a new session incarnation; stale operation refused.`, { code: "stale_incarnation" });
			}
			return local;
		}
		return acquireRemote(busOverride ?? this.#bus, p.ownerId, capability, { computerId: row.id, ...(target.incarnation ? { incarnation: target.incarnation } : {}) });
	}

	/**
	 * Resolves a human outpost name (or stable ID) for `p` to its active `(outpostId, incarnation, name)` and live connection.
	 * Fails cleanly if unauthorized, not found, ambiguous, or offline — never falls back to cloud or another device.
	 */
	async resolveOutpost(p: Principal, nameOrId: string, capability: string, busOverride?: RelayBus | null): Promise<{ outpostId: string; name: string; incarnation: string; computer: Computer }> {
		await this.authz.enforce(p, "computer:use");
		const wanted = nameOrId.trim();
		if (!wanted) throw new BadRequestError("Outpost name must not be empty");
		const rows = await this.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT id, name FROM pim_app.computers WHERE revoked_at IS NULL ORDER BY id")).rows as { id: string; name: string }[]);
		const byId = rows.find((r) => r.id === wanted);
		const matches = byId ? [byId] : rows.filter((r) => r.name.toLowerCase() === wanted.toLowerCase());
		if (matches.length === 0) {
			const known = rows.map((r) => r.name).join(", ");
			throw new CapabilityUnavailableError(capability, known ? `no paired outpost named "${wanted}" (paired: ${known})` : `no paired outpost named "${wanted}"`);
		}
		if (matches.length > 1) throw new BadRequestError(`Multiple paired outposts match "${wanted}"; specify the outpost ID instead.`);
		const chosen = matches[0]!;
		const computer = await this.acquireTarget(p, { computerId: chosen.id }, capability, busOverride);
		if (!computer.incarnation) throw new CapabilityUnavailableError(capability, `outpost "${chosen.name}" (${chosen.id}) has no active session incarnation`);
		return { outpostId: chosen.id, name: chosen.name, incarnation: computer.incarnation, computer };
	}

	/** A computer that speaks an older protocol is asked to update itself (once in ten minutes), when it is idle; one that cannot stays connected on the older protocol. */
	#maybeAskUpdate(conn: ComputerConnection): void {
		if (conn.protocol >= PROTOCOL_VERSION) return;
		setTimeout(() => {
			const last = this.#askedToUpdate.get(conn.computerId) ?? 0;
			if (!conn.idle || Date.now() - last < OUTDATED_RETRY_MS || this.#links.get(linkKey(conn.ownerId, conn.computerId)) !== conn) return;
			this.#askedToUpdate.set(conn.computerId, Date.now());
			conn.close(OUTDATED, "Update pim-computer");
		}, 1_000).unref();
	}

	/** Closes the sockets of owners who are no longer live (suspended or deleted) or whose token was revoked, so nothing keeps running for them. */
	async sweep(): Promise<number> {
		let closed = 0;
		for (const conn of [...this.#links.values()]) {
			const live = await this.authz.requireLive(conn.ownerId).then(() => true, () => false);
			const paired = live && (await this.db.owner(conn.ownerId, async (tx) => !!(await tx.query("SELECT 1 FROM pim_app.token_consumers WHERE id = $1 AND revoked_at IS NULL", [conn.consumerId])).rowCount));
			if (!paired) {
				this.disconnect(conn.ownerId, 4003, "Not allowed", conn.computerId);
				closed++;
			}
		}
		return closed;
	}

	/** The owner's connected computer for a tool that needs one (or a specific outpost when `computerId` is given). Refuses ambiguous multi-device use. */
	require(ownerId: string, capability: string, computerId?: string): ComputerConnection {
		if (computerId) {
			const link = this.#link(ownerId, computerId);
			if (!link) throw new CapabilityUnavailableError(capability, `outpost ${computerId} is not connected`);
			return link;
		}
		const links = this.#ownerLinks(ownerId);
		if (links.length === 0) throw new CapabilityUnavailableError(capability, "it needs a paired personal computer, and none is connected");
		if (links.length > 1) throw new ConflictError("Multiple outposts are connected; specify computerId.", "ambiguous_outpost");
		return links[0]!;
	}

	/** A call on the computer for `p`, after the owner is checked alive. */
	async call<T = unknown>(p: Principal, capability: string, op: string, args: Record<string, unknown> = {}, timeoutMs?: number, target?: OutpostTarget): Promise<T> {
		await this.authz.enforce(p, "computer:use");
		return (await this.acquire(p.ownerId, capability, target)).call<T>(op, args, timeoutMs);
	}

	/** Scoped computer-source operations; authorization of the root belongs to the caller. */
	async staticRead(ownerId: string, root: string, path: string, target?: OutpostTarget): Promise<{ data: string; revision: string; size: number }> {
		const result = await (await this.acquire(ownerId, "static app files", target)).call<{ data: string; sha256: string; size: number }>("static_read", { root, path });
		return { data: result.data, revision: result.sha256, size: result.size };
	}

	async staticList(ownerId: string, root: string, path: string, target?: OutpostTarget): Promise<{ entries: { path: string; name: string; type: "file" | "directory" }[] }> {
		return (await this.acquire(ownerId, "static app files", target)).call("static_list", { root, path });
	}

	async staticIdentity(ownerId: string, root: string, target?: OutpostTarget): Promise<{ identity: string }> {
		return (await this.acquire(ownerId, "static app identity", target)).call("static_identity", { root });
	}

	async staticWrite(ownerId: string, root: string, path: string, text: string, expectedRevision: string, target?: OutpostTarget): Promise<{ revision: string }> {
		const result = await (await this.acquire(ownerId, "static app files", target)).call<{ sha256: string }>("static_write", { root, path, text, expectedHash: expectedRevision });
		return { revision: result.sha256 };
	}

	// ---- apps with a backend ----

	/** The key a backend checks `x-pim-signature` against: made from the Relay's key, one per app. */
	appSecret(ownerId: string, appId: string): string {
		return createHmac("sha256", this.appKey).update(`${ownerId}\n${appId}`).digest("base64url");
	}

	/**
	 * `app_deploy`: puts a version's files on the computer and runs the backend there. A gated action: a person at their own keyboard is the approval,
	 * anyone else (an agent, a token) needs a standing approval or gets `ApprovalRequiredError`. Without a computer: `CapabilityUnavailableError`.
	 */
	async deployApp(p: Principal, app: { id: string; version: number; files: Record<string, string>; manifest: { backend: { command: string; install?: string }; access: string }; port: number }, target?: OutpostTarget): Promise<unknown> {
		const decision = await this.authz.authorize({ principal: p, ownerId: p.ownerId, action: "app:deploy", resource: { app: app.id, access: app.manifest.access } });
		if (decision.outcome === "approval_required" && p.kind !== "user") throw new ApprovalRequiredError("app:deploy", decision.approvalKey);
		const link = target?.computerId
			? await this.acquireTarget(p, { computerId: target.computerId, ...(target.incarnation ? { incarnation: target.incarnation } : {}) }, "app_deploy")
			: await this.acquire(p.ownerId, "app_deploy");
		return runBackend(link, { id: app.id, version: app.version, files: app.files, backend: app.manifest.backend, port: app.port, secret: this.appSecret(p.ownerId, app.id) });
	}

	/** What the computer says of an app's backend, or null while it cannot say (offline, or never run). */
	async appStatus(ownerId: string, appId: string, target?: OutpostTarget): Promise<{ state: string; restarts: number; since: number | null } | null> {
		try {
			const { apps } = await (await this.acquire(ownerId, "app_status", target)).call<{ apps: { id: string; state: string; restarts: number; since: number }[] }>("app_status", { id: computerAppId(appId) });
			const mine = apps.find((a) => a.id === computerAppId(appId));
			return mine ? { state: mine.state, restarts: mine.restarts, since: mine.since } : { state: "stopped", restarts: 0, since: null };
		} catch {
			return null;
		}
	}

	async appLogs(p: Principal, appId: string, bytes?: number, target?: OutpostTarget): Promise<{ text: string }> {
		return this.call(p, "app_logs", "app_logs", { id: computerAppId(appId), ...(bytes ? { bytes } : {}) }, undefined, target);
	}

	async stopApp(p: Principal, appId: string, target?: OutpostTarget) {
		return this.call(p, "app_stop", "app_stop", { id: computerAppId(appId) }, undefined, target);
	}

	/**
	 * Relays one HTTP request to an app's backend on the computer's loopback (`app_http`), so the computer needs no open port. At most 1 MiB in and
	 * 4 MiB out, within 60 seconds. The owner must be live: a suspended owner's apps do not run (403), a deleted one's are gone (410). Offline: 503.
	 */
	async appHttp(ownerId: string, appId: string, request: AppHttpRequest, target?: OutpostTarget): Promise<AppHttpResponse> {
		await this.authz.requireLive(ownerId, "hosted:run");
		if ((request.body?.length ?? 0) > 1_048_576) throw new PimError(413, "too_large", "A request to an app is at most 1 MiB");
		const link = await this.acquire(ownerId, "hosted app backend", target);
		// The computer takes and gives headers as [name, value] pairs, so a header that repeats (set-cookie) keeps each of its values.
		const r = await link.call<{ status: number; headers: [string, string][] | Record<string, string | string[]>; body: string }>("app_http", { id: computerAppId(appId), method: request.method, path: request.path, headers: Object.entries(request.headers), ...(request.body ? { body: Buffer.from(request.body).toString("base64") } : {}) }, 60_000);
		const body = new Uint8Array(Buffer.from(r.body ?? "", "base64"));
		if (body.length > 4_194_304) throw new PimError(502, "too_large", "The app's response was over 4 MiB");
		const headers: Record<string, string | string[]> = {};
		for (const [name, value] of Array.isArray(r.headers) ? r.headers : Object.entries(r.headers ?? {}).flatMap(([n, v]) => (Array.isArray(v) ? v : [v]).map((x): [string, string] => [n, x]))) {
			const key = name.toLowerCase();
			const held = headers[key];
			headers[key] = held === undefined ? value : Array.isArray(held) ? [...held, value] : [held, value];
		}
		return { status: r.status, headers, body };
	}
}
