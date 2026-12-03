/**
 * PimOS hooks: how a terminal or a desktop on the computer talks back to the person's web chats. A small daemon listens on a Unix socket (`$PIM_OS_SOCK`, mode 0600,
 * `/tmp/pimos-hooks.sock` unless set), and the `pim` command (`bin/pim-cli.ts`) and the shell hook (`pimos-shell-hook.sh`) write to it, one JSON object a line, and read
 * one JSON line back: `{ "id": …, "ok": true, "result": … }` or `{ "id": …, "ok": false, "error": … }`. The daemon checks what it was given, fills in what only the computer
 * knows (a file's size and, for a small text file, its contents), and forwards it to Pim over the computer's own connection (`PimOsHookRelay`); the space's side is
 * `packages/app/src/pimos-hooks.ts`. It also watches the listening ports, so a server a person starts in a terminal is an event the agents can react to.
 *
 * This module runs under Node's strip-only TypeScript, as the rest of the computer does, so it has no enums and no parameter properties, and it depends on Node alone.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import * as net from "node:net";
import * as path from "node:path";

/** What the person's workspace is called in Pim: files are named `/workspace/…` wherever the computer keeps them. */
export const VIRTUAL_WORKSPACE = "/workspace";
export const DEFAULT_SOCKET = "/tmp/pimos-hooks.sock";
/** The events a terminal or a desktop may put on Pim's triggers. */
export const EVENT_KINDS = ["pimos.cmd.done", "pimos.port.opened", "pimos.pane.bell"] as const;
export type PimOsEventKind = (typeof EVENT_KINDS)[number];
export const LEVELS = ["info", "success", "warn", "error"] as const;

export type PimOsTarget =
	| { kind: "file"; path: string }
	| { kind: "app"; url: string }
	| { kind: "terminal"; session: string; pane?: string }
	| { kind: "desktop"; workspace?: string };

/**
 * What a hook asks of Pim. `chatId` is the web chat it is linked to (`PIM_CHAT_ID`); the space's side decides what a hook with neither a chat nor an agent means.
 * `attach` is sent with the file's `size` and, for a small text file, its `text`, which the daemon reads: the person's Pim has no other way to the file.
 */
export type PimOsHook =
	| { action: "send"; chatId?: string; agentId?: string; message: string; level?: (typeof LEVELS)[number] }
	| { action: "attach"; chatId?: string; agentId?: string; path: string; caption?: string; size?: number; text?: string }
	| { action: "ask"; chatId?: string; agentId?: string; targetAgent?: string; prompt: string; cwd: string; exitCode?: number; scrollback?: string }
	| { action: "done"; chatId: string }
	| { action: "open"; chatId?: string; target: PimOsTarget }
	| { action: "approve"; chatId?: string; title: string; detail: string; timeoutMs?: number }
	| { action: "event"; kind: PimOsEventKind; payload: Record<string, unknown> };

export type PimOsApproval = { decision: "approved" | "denied" | "timeout" };

/** The computer's way to Pim: sends a hook and resolves with what Pim answered (an `approve` with its decision), or rejects with why it could not. */
export interface PimOsHookRelay {
	send(hook: PimOsHook): Promise<unknown>;
}

const MAX_LINE = 1_048_576;
const MAX_MESSAGE = 8_000;
const MAX_PROMPT = 16_000;
const MAX_SCROLLBACK = 24_000;
const MAX_ATTACH_TEXT = 20_000;
const MAX_CONNECTIONS = 64;
const APPROVE_DEFAULT_MS = 10 * 60_000;
const APPROVE_MAX_MS = 60 * 60_000;
const RELAY_TIMEOUT_MS = 30_000;
const EVENT_BURST = 30;
const EVENT_WINDOW_MS = 10_000;

export const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const PANE = /^%?\d{1,6}$/;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

class HookError extends Error {}

const text = (value: unknown, name: string, max: number, required = true): string | undefined => {
	if (value === undefined || value === null) {
		if (required) throw new HookError(`${name} is required`);
		return undefined;
	}
	if (typeof value !== "string") throw new HookError(`${name} must be text`);
	if (required && value.trim() === "") throw new HookError(`${name} is required`);
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};
const id = (value: unknown, name: string): string | undefined => {
	if (value === undefined || value === null || value === "") return undefined;
	if (typeof value !== "string" || !ID.test(value)) throw new HookError(`${name} is not an id`);
	return value;
};

/**
 * Where a path is on this machine and what Pim calls it. `/workspace/…` is the person's workspace wherever it is kept; any other path is read as it is, and must be inside the
 * workspace once symbolic links are followed (the file's own, or for a file that is not there yet, its folder's).
 */
export async function placeInWorkspace(workspace: string, given: string): Promise<{ real: string; virtual: string }> {
	if (given.includes("\0")) throw new HookError("That path is not valid");
	const root = await fs.realpath(workspace).catch(() => path.resolve(workspace));
	const inside = (candidate: string) => candidate === root || candidate.startsWith(root.endsWith("/") ? root : `${root}/`);
	let wanted = path.resolve(given);
	if (workspace !== VIRTUAL_WORKSPACE && (wanted === VIRTUAL_WORKSPACE || wanted.startsWith(`${VIRTUAL_WORKSPACE}/`))) wanted = path.join(workspace, wanted.slice(VIRTUAL_WORKSPACE.length));
	// A file that is not there yet is held to its folder; a link is followed to where it really goes.
	let real = wanted;
	try {
		real = await fs.realpath(wanted);
	} catch {
		real = path.join(await fs.realpath(path.dirname(wanted)).catch(() => path.dirname(wanted)), path.basename(wanted));
	}
	if (!inside(real)) throw new HookError(`${given} is not in the workspace (${VIRTUAL_WORKSPACE})`);
	const relative = path.relative(root, real);
	return { real, virtual: relative === "" ? VIRTUAL_WORKSPACE : `${VIRTUAL_WORKSPACE}/${relative.split(path.sep).join("/")}` };
}

const asObject = (value: unknown): Record<string, unknown> => {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HookError("A hook is a JSON object");
	return value as Record<string, unknown>;
};

/**
 * Checks a hook a program wrote, and makes the one to send: only the fields each action has, with texts cut to what Pim takes, files named as Pim names them, and a small
 * text file's contents added to an `attach`. Anything wrong is a `HookError`, which the program is told.
 */
export async function prepareHook(workspace: string, raw: unknown): Promise<PimOsHook> {
	const h = asObject(raw);
	const chatId = id(h.chatId, "chatId");
	const agentId = id(h.agentId, "agentId");
	const link = { ...(chatId ? { chatId } : {}), ...(agentId ? { agentId } : {}) };
	switch (h.action) {
		case "send": {
			const level = h.level === undefined ? undefined : LEVELS.find((one) => one === h.level);
			if (h.level !== undefined && !level) throw new HookError(`level is one of ${LEVELS.join(", ")}`);
			return { action: "send", ...link, message: text(h.message, "message", MAX_MESSAGE)!, ...(level ? { level } : {}) };
		}
		case "attach": {
			const place = await placeInWorkspace(workspace, text(h.path, "path", 4096)!);
			const stat = await fs.stat(place.real).catch(() => null);
			if (!stat?.isFile()) throw new HookError(`${place.virtual} is not a file`);
			const caption = text(h.caption, "caption", 1000, false);
			let body: string | undefined;
			if (stat.size <= MAX_ATTACH_TEXT * 4) {
				const bytes = await fs.readFile(place.real);
				// A file with a zero byte, or that is not text, is named but not read into the chat.
				if (!bytes.subarray(0, 8192).includes(0)) body = bytes.toString("utf8").slice(0, MAX_ATTACH_TEXT);
			}
			return { action: "attach", ...link, path: place.virtual, ...(caption ? { caption } : {}), size: stat.size, ...(body !== undefined ? { text: body } : {}) };
		}
		case "ask": {
			const cwd = text(h.cwd, "cwd", 4096)!;
			const place = await placeInWorkspace(workspace, cwd).catch(() => null);
			const targetAgent = text(h.targetAgent, "targetAgent", 200, false);
			if (h.exitCode !== undefined && !Number.isInteger(h.exitCode)) throw new HookError("exitCode must be a whole number");
			const scrollback = text(h.scrollback, "scrollback", MAX_SCROLLBACK, false);
			return { action: "ask", ...link, ...(targetAgent ? { targetAgent } : {}), prompt: text(h.prompt, "prompt", MAX_PROMPT)!, cwd: place?.virtual ?? cwd, ...(h.exitCode !== undefined ? { exitCode: h.exitCode as number } : {}), ...(scrollback ? { scrollback } : {}) };
		}
		case "done":
			if (!chatId) throw new HookError("done is for a chat: run it from a terminal that has PIM_CHAT_ID, or name one with chatId");
			return { action: "done", chatId };
		case "open": {
			const t = asObject(h.target);
			const to = chatId ? { chatId } : {};
			if (t.kind === "file") return { action: "open", ...to, target: { kind: "file", path: (await placeInWorkspace(workspace, text(t.path, "target.path", 4096)!)).virtual } };
			if (t.kind === "app") {
				let parsed: URL;
				try {
					parsed = new URL(text(t.url, "target.url", 2048)!);
				} catch {
					throw new HookError("target.url is not a web address");
				}
				if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new HookError("target.url must be http or https");
				return { action: "open", ...to, target: { kind: "app", url: parsed.href } };
			}
			if (t.kind === "terminal") {
				const session = text(t.session, "target.session", 64)!;
				if (!SESSION_NAME.test(session)) throw new HookError("target.session is not a tmux session name");
				const pane = text(t.pane, "target.pane", 16, false);
				if (pane && !PANE.test(pane)) throw new HookError("target.pane is not a tmux pane");
				return { action: "open", ...to, target: { kind: "terminal", session, ...(pane ? { pane } : {}) } };
			}
			if (t.kind === "desktop") {
				const name = text(t.workspace, "target.workspace", 64, false);
				return { action: "open", ...to, target: { kind: "desktop", ...(name ? { workspace: name } : {}) } };
			}
			throw new HookError("target.kind is file, app, terminal or desktop");
		}
		case "approve": {
			const timeoutMs = h.timeoutMs === undefined ? APPROVE_DEFAULT_MS : h.timeoutMs;
			if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 1000) throw new HookError("timeoutMs is at least 1000");
			return { action: "approve", ...(chatId ? { chatId } : {}), title: text(h.title, "title", 200)!, detail: text(h.detail, "detail", 4000, false) ?? "", timeoutMs: Math.min(Math.floor(timeoutMs), APPROVE_MAX_MS) };
		}
		case "event": {
			const kind = EVENT_KINDS.find((one) => one === h.kind);
			if (!kind) throw new HookError(`kind is one of ${EVENT_KINDS.join(", ")}`);
			const payload = h.payload === undefined ? {} : asObject(h.payload);
			if (JSON.stringify(payload).length > 8_000) throw new HookError("payload is at most 8000 characters");
			return { action: "event", kind, payload };
		}
		default:
			throw new HookError("action is send, attach, ask, done, open, approve or event");
	}
}

export type PimOsHooksOptions = {
	/** Where the daemon listens; `$PIM_OS_SOCK`, else `/tmp/pimos-hooks.sock`. */
	socketPath?: string | undefined;
	/** The folder `/workspace` is on this machine. */
	workspace: string;
	relay: PimOsHookRelay;
	log?: (line: string) => void;
	/** The listening-port watcher: on by default, off with `false`, or given its own settings. */
	ports?: false | Omit<PortWatcherOptions, "onOpened" | "log">;
};

export type PimOsHooks = { readonly socketPath: string; close(): Promise<void> };

/** Starts the daemon. Rejects when another daemon already listens on the socket; a socket file nothing listens on is stale, and replaced. */
export async function startPimOsHooks(options: PimOsHooksOptions): Promise<PimOsHooks> {
	const socketPath = options.socketPath ?? process.env.PIM_OS_SOCK ?? DEFAULT_SOCKET;
	const log = options.log ?? (() => {});
	if (existsSync(socketPath)) {
		const alive = await new Promise<boolean>((resolve) => {
			const probe = net.connect(socketPath);
			probe.once("connect", () => (probe.destroy(), resolve(true)));
			probe.once("error", () => resolve(false));
		});
		if (alive) throw new Error(`Another PimOS hook daemon is listening on ${socketPath}`);
		unlinkSync(socketPath);
	}
	const connections = new Set<net.Socket>();
	const recent: number[] = [];
	const handle = async (line: string): Promise<Record<string, unknown>> => {
		let request: Record<string, unknown>;
		try {
			request = asObject(JSON.parse(line));
		} catch {
			return { ok: false, error: "That is not a JSON object" };
		}
		const reply: Record<string, unknown> = typeof request.id === "string" || typeof request.id === "number" ? { id: request.id } : {};
		try {
			const hook = await prepareHook(options.workspace, request);
			if (hook.action === "event") {
				const now = Date.now();
				while (recent.length > 0 && now - recent[0]! > EVENT_WINDOW_MS) recent.shift();
				if (recent.length >= EVENT_BURST) throw new HookError("Too many events; try again in a few seconds");
				recent.push(now);
			}
			return { ...reply, ok: true, result: (await options.relay.send(hook)) ?? null };
		} catch (error) {
			return { ...reply, ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	};
	const server = net.createServer((socket) => {
		if (connections.size >= MAX_CONNECTIONS) return void socket.destroy();
		connections.add(socket);
		let buffered = "";
		let ended = false;
		let working = 0;
		let queue: Promise<unknown> = Promise.resolve();
		const finish = () => {
			if (ended && working === 0 && socket.writable) socket.end();
		};
		// The lines of one connection are answered in the order they came, so a program that sends several can match the replies without ids.
		const run = (line: string) => {
			working++;
			queue = queue.then(() => handle(line)).then((reply) => {
				working--;
				// A program that wrote its hook and left (the shell hook) is not an error.
				if (socket.writable) socket.write(`${JSON.stringify(reply)}\n`, finish);
				else finish();
			});
		};
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			buffered += chunk;
			if (buffered.length > MAX_LINE) return void socket.destroy();
			let newline: number;
			while ((newline = buffered.indexOf("\n")) >= 0) {
				const line = buffered.slice(0, newline).trim();
				buffered = buffered.slice(newline + 1);
				if (line) run(line);
			}
		});
		socket.on("end", () => {
			if (buffered.trim()) run(buffered.trim());
			buffered = "";
			ended = true;
			finish();
		});
		socket.on("error", () => {});
		socket.on("close", () => connections.delete(socket));
	});
	server.maxConnections = MAX_CONNECTIONS;
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => {
			server.off("error", reject);
			resolve();
		});
	});
	chmodSync(socketPath, 0o600);
	log(`PimOS hooks are listening on ${socketPath}.`);
	const watcher =
		options.ports === false
			? null
			: startPortWatcher({
					...options.ports,
					log,
					onOpened: (port) => {
						void options.relay.send({ action: "event", kind: "pimos.port.opened", payload: { ...port } }).catch((error) => log(`A port event could not be sent: ${error instanceof Error ? error.message : error}`));
					},
				});
	return {
		socketPath,
		close: async () => {
			watcher?.stop();
			for (const socket of connections) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			if (existsSync(socketPath)) unlinkSync(socketPath);
		},
	};
}

// ---- the relay: a hook on the computer's connection to Pim ----

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

/**
 * A `PimOsHookRelay` over the computer's WebSocket. A hook goes as `{"type":"pimos","id":…,"hook":…}` and its answer comes back as `{"type":"pimos_reply","id":…,…}`, which the
 * connection's message handler gives to `receive`. `attach` names the way to write while the connection is open, and `detach` fails what was waiting when it closes.
 */
export function createPimOsRelay(): PimOsHookRelay & { attach(send: (message: string) => void): void; detach(): void; receive(raw: string): boolean } {
	const pending = new Map<string, Pending>();
	let write: ((message: string) => void) | null = null;
	return {
		attach(send) {
			write = send;
		},
		detach() {
			write = null;
			for (const [key, one] of pending) {
				clearTimeout(one.timer);
				one.reject(new Error("The computer is not connected to Pim."));
				pending.delete(key);
			}
		},
		send(hook) {
			if (!write) return Promise.reject(new Error("The computer is not connected to Pim."));
			const key = randomUUID();
			// An approval waits for a person, so its answer is waited for as long as the approval lasts, and a little more.
			const wait = hook.action === "approve" ? (hook.timeoutMs ?? APPROVE_DEFAULT_MS) + 15_000 : RELAY_TIMEOUT_MS;
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => (pending.delete(key), reject(new Error("Pim did not answer in time."))), wait);
				timer.unref();
				pending.set(key, { resolve, reject, timer });
				write!(JSON.stringify({ type: "pimos", id: key, hook }));
			});
		},
		receive(raw) {
			if (!raw.startsWith('{"type":"pimos_reply"')) return false;
			let reply: { id?: unknown; ok?: unknown; result?: unknown; error?: { message?: unknown } | string };
			try {
				reply = JSON.parse(raw);
			} catch {
				return true;
			}
			const one = typeof reply.id === "string" ? pending.get(reply.id) : undefined;
			if (!one || typeof reply.id !== "string") return true;
			pending.delete(reply.id);
			clearTimeout(one.timer);
			if (reply.ok === true) one.resolve(reply.result);
			else one.reject(new Error(typeof reply.error === "string" ? reply.error : String(reply.error?.message ?? "Pim refused the hook.")));
			return true;
		},
	};
}

// ---- listening ports ----

export type Listener = { port: number; address: string; process?: string; pid?: number };
export type OpenedPort = { port: number; address: string; host: string; url: string; process?: string; pid?: number };

/** Ports of Pim's own parts that listen on the computer's loopback: displayd, cua-spacesd and the browser's DevTools. They are not what a person started. */
export const INTERNAL_PORTS: readonly number[] = [3211, 9222, 9900];
const LOOPBACK_OR_ANY = new Set(["127.0.0.1", "0.0.0.0", "*", "::", "[::]", "::1", "[::1]"]);

/** The listeners of `ss -tlnH` (with `-p`, the program too): one line each, `LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=12,fd=19))`. */
export function parseSs(output: string): Listener[] {
	const found: Listener[] = [];
	for (const line of output.split("\n")) {
		const fields = line.trim().split(/\s+/);
		if (fields.length < 5 || fields[0] !== "LISTEN") continue;
		const local = fields[3]!;
		const colon = local.lastIndexOf(":");
		const port = Number(local.slice(colon + 1));
		if (colon < 0 || !Number.isInteger(port)) continue;
		const user = /\(\("([^"]*)",pid=(\d+)/.exec(line);
		found.push({ port, address: local.slice(0, colon), ...(user ? { process: user[1]!, pid: Number(user[2]) } : {}) });
	}
	return found;
}

/** The listeners of `/proc/net/tcp` or `/proc/net/tcp6`: state `0A` is LISTEN, and an address is hexadecimal in the machine's byte order. */
export function parseProcNetTcp(content: string, v6: boolean): Listener[] {
	const found: Listener[] = [];
	for (const line of content.split("\n").slice(1)) {
		const fields = line.trim().split(/\s+/);
		if (fields.length < 4 || fields[3] !== "0A") continue;
		const [hex, portHex] = fields[1]!.split(":");
		const port = parseInt(portHex ?? "", 16);
		if (!hex || !Number.isInteger(port)) continue;
		let address: string;
		if (!v6) address = hex.match(/../g)!.map((byte) => parseInt(byte, 16)).reverse().join(".");
		else if (/^0+$/.test(hex)) address = "::";
		else if (hex === "00000000000000000000000001000000") address = "::1";
		else continue;
		found.push({ port, address });
	}
	return found;
}

/** Whether a listener is one a person's program made: on this machine's loopback or all interfaces, and not a system port or one of Pim's own. */
export function isUserListener(listener: Listener, ignore: ReadonlySet<number>): boolean {
	return LOOPBACK_OR_ANY.has(listener.address) && listener.port >= 1024 && !ignore.has(listener.port);
}

/**
 * What a poll found that the one before did not. A port that stays open is not new again, one that closed and opens again is, and the same port on two addresses is one port.
 * Returns the ports now open (`open`), to pass to the next call, and the listeners that opened (`opened`).
 */
export function diffListeners(previous: ReadonlySet<number>, found: readonly Listener[], ignore: ReadonlySet<number>): { open: Set<number>; opened: Listener[] } {
	const open = new Set<number>();
	const opened: Listener[] = [];
	for (const listener of found) {
		if (!isUserListener(listener, ignore) || open.has(listener.port)) continue;
		open.add(listener.port);
		if (!previous.has(listener.port)) opened.push(listener);
	}
	return { open, opened };
}

/** What listens now: `/proc/net/tcp` where there is one, which costs no process, and else `ss -tlnHp`. */
export async function readListeners(): Promise<Listener[]> {
	try {
		const [v4, v6] = await Promise.all([fs.readFile("/proc/net/tcp", "utf8"), fs.readFile("/proc/net/tcp6", "utf8").catch(() => "")]);
		return [...parseProcNetTcp(v4, false), ...parseProcNetTcp(v6, true)];
	} catch {
		return new Promise((resolve, reject) => execFile("ss", ["-tlnHp"], { timeout: 3000 }, (error, stdout) => (error ? reject(error) : resolve(parseSs(stdout)))));
	}
}

export type PortWatcherOptions = {
	onOpened(port: OpenedPort): void;
	intervalMs?: number;
	/** More ports to leave out besides Pim's own and those of `PIM_OS_IGNORE_PORTS` (comma separated). */
	ignorePorts?: readonly number[];
	read?: () => Promise<Listener[]>;
	log?: (line: string) => void;
};

/**
 * Tells of each new listening port a person's program opened, every five seconds. It reads what listens, compares with the last poll and speaks only when something is new, so
 * a computer where nothing changes costs one read of a file every interval. The ports open when it starts are the baseline (`ready` is when it is taken): they are not events. `poll` is for tests.
 */
export function startPortWatcher(options: PortWatcherOptions): { stop(): void; poll(): Promise<OpenedPort[]>; ready: Promise<void> } {
	const read = options.read ?? readListeners;
	const fromEnv = (process.env.PIM_OS_IGNORE_PORTS ?? "").split(",").map((one) => Number(one.trim())).filter((one) => Number.isInteger(one) && one > 0);
	const ignore = new Set<number>([...INTERNAL_PORTS, ...(options.ignorePorts ?? []), ...fromEnv]);
	let known: Set<number> | null = null;
	let busy = false;
	const poll = async (): Promise<OpenedPort[]> => {
		if (busy) return [];
		busy = true;
		try {
			const { open, opened } = diffListeners(known ?? new Set(), await read(), ignore);
			const first = known === null;
			known = open;
			if (first) return [];
			const announced = opened.map((one): OpenedPort => {
				const host = one.address === "::1" || one.address === "[::1]" ? "[::1]" : "127.0.0.1";
				return { port: one.port, address: one.address, host, url: `http://${host}:${one.port}`, ...(one.process ? { process: one.process } : {}), ...(one.pid ? { pid: one.pid } : {}) };
			});
			for (const port of announced) options.onOpened(port);
			return announced;
		} catch (error) {
			options.log?.(`The port watcher could not read the listeners: ${error instanceof Error ? error.message : error}`);
			return [];
		} finally {
			busy = false;
		}
	};
	const ready = poll().then(() => undefined);
	const timer = setInterval(() => void poll(), options.intervalMs ?? 5000);
	timer.unref();
	return { stop: () => clearInterval(timer), poll, ready };
}
