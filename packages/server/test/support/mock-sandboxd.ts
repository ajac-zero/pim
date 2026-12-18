/**
 * A mock sandboxd WebSocket server speaking the real framing, for the sandboxd client and
 * chat REPL route tests: sessions are kept in a map until `dropSessions` simulates sandboxd
 * forgetting them, and a changed `build` refuses old snapshots as the real one does.
 */
import { once } from "node:events";
import { WebSocketServer, type WebSocket } from "ws";

type MockFrame = Record<string, unknown>;

type MockSession = {
	turns: string[];
	tools?: { name: string; jsName?: string }[];
	globals?: { name: string; spread?: boolean }[];
};

export class MockSandboxd {
	build = "mock-build-1";
	sessions = new Map<string, MockSession>();
	cancelled: string[] = [];
	restoreCalls: string[] = [];
	closeCalls: string[] = [];
	toolCalls: { target: string; name: string; args: unknown }[] = [];
	#server: WebSocketServer | undefined;
	port = 0;

	async start(): Promise<string> {
		const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
		this.#server = server;
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("mock server has no port");
		this.port = address.port;
		server.on("connection", (socket: WebSocket) => this.#onConnection(socket));
		return `ws://127.0.0.1:${address.port}`;
	}

	async stop(): Promise<void> {
		for (const client of this.#server?.clients ?? []) client.terminate();
		this.#server?.close();
		this.#server = undefined;
	}

	/** Simulates sandboxd restarting with nothing retained. */
	dropSessions(): void {
		this.sessions.clear();
	}

	#onConnection(socket: WebSocket): void {
		const pendingTools = new Map<string, { resolve: (value: unknown) => void; reject: (error: unknown) => void; requestId: string }>();
		const settledByRequest = new Map<string, number>();
		socket.on("message", (raw: Buffer) => {
			let frame: MockFrame;
			try {
				frame = JSON.parse(String(raw)) as MockFrame;
			} catch {
				return;
			}
			if (frame.type === "tool_result" || frame.type === "tool_error") {
				const toolCallId = String(frame.toolCallId ?? "");
				const pending = pendingTools.get(toolCallId);
				if (!pending) return;
				pendingTools.delete(toolCallId);
				settledByRequest.set(pending.requestId, (settledByRequest.get(pending.requestId) ?? 0) + 1);
				if (frame.type === "tool_result") {
					pending.resolve(frame.value ?? null);
				} else {
					const error = new Error(typeof frame.message === "string" ? frame.message : "host tool failed") as Error & Record<string, unknown>;
					if (typeof frame.name === "string") error.name = frame.name;
					if (frame.properties && typeof frame.properties === "object") Object.assign(error, frame.properties);
					pending.reject(error);
				}
				return;
			}
			if (frame.type === "cancel") {
				const requestId = String(frame.requestId ?? "");
				this.cancelled.push(requestId);
				for (const [toolCallId, pending] of pendingTools) {
					if (pending.requestId === requestId) {
						pending.reject(new Error("execution cancelled by client"));
						pendingTools.delete(toolCallId);
					}
				}
				return;
			}
			if (frame.type === "request") void this.#handleRequest(socket, frame, pendingTools, settledByRequest);
		});
	}

	async #handleRequest(
		socket: WebSocket,
		frame: MockFrame,
		pendingTools: Map<string, { resolve: (value: unknown) => void; reject: (error: unknown) => void; requestId: string }>,
		settledByRequest: Map<string, number>,
	): Promise<void> {
		const id = String(frame.id ?? "");
		const send = (payload: MockFrame) => socket.send(JSON.stringify({ type: "response", id, ...payload }));
		try {
			switch (frame.op) {
				case "execute": {
					const result = await this.#runScript(String(frame.code ?? ""), frame, socket, pendingTools, settledByRequest);
					send({ ok: true, result });
					return;
				}
				case "session_create": {
					const sessionId = typeof frame.sessionId === "string" ? frame.sessionId : `sess-${this.sessions.size + 1}`;
					if (!this.sessions.has(sessionId)) {
						this.sessions.set(sessionId, {
							turns: [],
							...((frame.tools as MockSession["tools"]) ? { tools: frame.tools as MockSession["tools"] } : {}),
							...((frame.globals as MockSession["globals"]) ? { globals: frame.globals as MockSession["globals"] } : {}),
						});
					}
					send({ ok: true, result: { sessionId, created: true, buildHash: this.build, limits: {} } });
					return;
				}
				case "session_eval": {
					const sessionId = String(frame.sessionId ?? "");
					const session = this.sessions.get(sessionId);
					if (!session) throw Object.assign(new Error(`unknown session ${sessionId}`), { kind: "NotFound" });
					const code = String(frame.code ?? "");
					const last = code.trim();
					const needsReturn =
						last.length > 0 &&
						!/^(let|const|var|function|class|return|throw|if|for|while)\b/.test(last) &&
						!last.includes("return");
					const source = [...session.turns, needsReturn ? `return (${last});` : code].join("\n");
					const result = await this.#runScript(source, { ...frame, tools: frame.tools ?? session.tools, globals: frame.globals ?? session.globals }, socket, pendingTools, settledByRequest);
					if (result.ok) session.turns.push(code);
					send({ ok: true, result: { ...result, sessionId, turns: session.turns.length, live: true } });
					return;
				}
				case "session_save": {
					const sessionId = String(frame.sessionId ?? "");
					const session = this.sessions.get(sessionId);
					if (!session) throw Object.assign(new Error(`unknown session ${sessionId}`), { kind: "NotFound" });
					const snapshot = { build: this.build, turns: session.turns };
					const snapshotBase64 = Buffer.from(JSON.stringify(snapshot)).toString("base64");
					send({ ok: true, result: { sessionId, snapshotBase64, buildHash: this.build, bytes: snapshotBase64.length } });
					return;
				}
				case "session_restore": {
					const sessionId = typeof frame.sessionId === "string" ? frame.sessionId : `sess-restored`;
					let snapshot: { build?: string; turns?: string[] } = {};
					try {
						snapshot = JSON.parse(Buffer.from(String(frame.snapshotBase64 ?? ""), "base64").toString()) as { build?: string; turns?: string[] };
					} catch {
						throw Object.assign(new Error("Invalid snapshot: not a snapshot."), { kind: "SnapshotError", code: "snapshot_mismatch" });
					}
					if (snapshot.build !== this.build) {
						throw Object.assign(new Error(`Snapshot build ${snapshot.build ?? "?"} does not match this build ${this.build}.`), {
							kind: "SnapshotError",
							code: "snapshot_mismatch",
						});
					}
					this.restoreCalls.push(sessionId);
					const turns = Array.isArray(frame.turns) && frame.turns.length > 0 ? (frame.turns as string[]) : (snapshot.turns ?? []);
					this.sessions.set(sessionId, {
						turns: [...turns],
						...((frame.tools as MockSession["tools"]) ? { tools: frame.tools as MockSession["tools"] } : {}),
						...((frame.globals as MockSession["globals"]) ? { globals: frame.globals as MockSession["globals"] } : {}),
					});
					send({ ok: true, result: { sessionId, restored: true, turns: turns.length, buildHash: this.build } });
					return;
				}
				case "session_close": {
					const sessionId = String(frame.sessionId ?? "");
					this.closeCalls.push(sessionId);
					this.sessions.delete(sessionId);
					send({ ok: true, result: { sessionId, closed: true } });
					return;
				}
				case "session_info": {
					const sessionId = String(frame.sessionId ?? "");
					const session = this.sessions.get(sessionId);
					if (!session) throw Object.assign(new Error(`unknown session ${sessionId}`), { kind: "NotFound" });
					send({
						ok: true,
						result: { sessionId, heapBytes: 4096, turns: session.turns.length, live: true, idleMs: 0, buildHash: this.build, limits: {} },
					});
					return;
				}
				default:
					throw Object.assign(new Error(`unknown op ${String(frame.op)}`), { kind: "InvalidRequest" });
			}
		} catch (error) {
			const kind = (error as { kind?: unknown }).kind;
			const code = (error as { code?: unknown }).code;
			send({
				ok: false,
				error: {
					kind: typeof kind === "string" ? kind : "ExecutionFailure",
					message: error instanceof Error ? error.message : String(error),
					...(typeof code === "string" ? { code } : {}),
				},
			});
		}
	}

	async #runScript(
		code: string,
		frame: MockFrame,
		socket: WebSocket,
		pendingTools: Map<string, { resolve: (value: unknown) => void; reject: (error: unknown) => void; requestId: string }>,
		settledByRequest: Map<string, number>,
	): Promise<Record<string, unknown>> {
		const requestId = String(frame.id ?? "");
		let counter = 0;
		// Mirror sandboxd's idle frames: when the script's microtasks have drained and it is
		// blocked only on outstanding host calls, report how many it has made and consumed.
		let idleScheduled = false;
		const scheduleIdle = () => {
			if (idleScheduled) return;
			idleScheduled = true;
			setImmediate(() => {
				idleScheduled = false;
				let outstanding = 0;
				for (const pending of pendingTools.values()) if (pending.requestId === requestId) outstanding++;
				if (outstanding === 0) return;
				socket.send(
					JSON.stringify({ type: "idle", requestId, issued: counter, settled: settledByRequest.get(requestId) ?? 0 }),
				);
			});
		};
		const callHost = (target: "tool" | "global", name: string, spread = false) => async (...all: unknown[]) => {
			const args = spread ? all : all[0];
			const toolCallId = `c${++counter}`;
			this.toolCalls.push({ target, name, args: args ?? null });
			socket.send(JSON.stringify({ type: "tool_call", requestId, toolCallId, target, name, args: args ?? null }));
			const reply = new Promise<unknown>((resolve, reject) => pendingTools.set(toolCallId, { resolve, reject, requestId }));
			scheduleIdle();
			return reply;
		};
		const toolsDecl = (Array.isArray(frame.tools) ? frame.tools : []) as { name: string; jsName?: string }[];
		const tools: Record<string, unknown> = {};
		for (const tool of toolsDecl) tools[tool.jsName ?? tool.name] = callHost("tool", tool.jsName ?? tool.name);
		const globalsDecl = (Array.isArray(frame.globals) ? frame.globals : []) as { name: string; spread?: boolean }[];
		const output: { kind: string; text?: string; data?: string; mimeType?: string }[] = [];
		const logs: string[] = [];
		const storeMap = new Map<string, unknown>(Object.entries((frame.store as Record<string, unknown> | undefined) ?? {}));
		const storeSet: Record<string, unknown> = {};
		const storeDelete: string[] = [];
		const text = (value: unknown) => output.push({ kind: "text", text: value === undefined ? "" : String(value) });
		const image = (value: unknown) => {
			if (typeof value === "string") {
				const match = /^data:([^;]+);base64,(.*)$/s.exec(value);
				output.push({ kind: "image", data: match?.[2] ?? value, mimeType: match?.[1] ?? "application/octet-stream" });
			} else if (value && typeof value === "object") {
				const block = value as { data?: unknown; mimeType?: unknown };
				output.push({ kind: "image", data: String(block.data ?? ""), mimeType: String(block.mimeType ?? "application/octet-stream") });
			}
		};
		const store = (key: string, value: unknown) => {
			if (value === undefined) {
				storeMap.delete(key);
				delete storeSet[key];
				if (!storeDelete.includes(key)) storeDelete.push(key);
			} else {
				storeMap.set(key, value);
				storeSet[key] = value;
			}
		};
		const load = (key: string) => storeMap.get(key);
		const writeLine = (...args: unknown[]) => {
			const line = args.map(String).join(" ");
			logs.push(line);
			output.push({ kind: "console", text: line });
		};
		const consoleShim = { log: writeLine, error: writeLine, warn: writeLine, info: writeLine };
		const globalFns = globalsDecl.map((global) => callHost("global", global.name, global.spread === true));
		try {
			const fn = new Function(
				"tools",
				...globalsDecl.map((global) => global.name),
				"text",
				"image",
				"store",
				"load",
				"console",
				`"use strict"; return (async () => { ${code}\n })();`,
			) as (...args: unknown[]) => Promise<unknown>;
			const value = await fn(tools, ...globalFns, text, image, store, load, consoleShim);
			return {
				ok: true,
				value: value === undefined ? null : value,
				output,
				logs,
				warnings: [],
				stats: { durationMs: 1, heapBytes: 1024 },
				storeWrites: { set: storeSet, delete: storeDelete },
				limits: {},
			};
		} catch (error) {
			const err = error as Error & Record<string, unknown>;
			return {
				ok: false,
				value: null,
				output,
				logs,
				warnings: [],
				error: { kind: "ExecutionFailure", message: `${err.name ?? "Error"}: ${err.message ?? String(error)}` },
				stats: { durationMs: 1, heapBytes: 1024 },
				storeWrites: { set: storeSet, delete: storeDelete },
				limits: {},
			};
		}
	}
}
