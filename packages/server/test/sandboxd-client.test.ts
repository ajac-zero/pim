/**
 * sandboxd client, codemode adapter, and PersistentReplManager tests against a mock
 * sandboxd WebSocket server that speaks the real framing (plus an optional live run
 * against the built Rust binary when `SANDBOXD_BIN` or the debug build is present).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { once } from "node:events";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryObjectStore } from "@pim/app/objects";
import {
	PersistentReplManager,
	SandboxdClient,
	SandboxdError,
	createSandboxdCodemodeSandbox,
	replStoreKey,
	type SandboxdToolHandler,
} from "../src/codemode/sandboxd-client.ts";

type MockFrame = Record<string, unknown>;

type MockSession = {
	turns: string[];
	tools?: { name: string; jsName?: string }[];
	globals?: { name: string; spread?: boolean }[];
};

class MockSandboxd {
	build = "mock-build-1";
	sessions = new Map<string, MockSession>();
	cancelled: string[] = [];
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
			if (frame.type === "request") void this.#handleRequest(socket, frame, pendingTools);
		});
	}

	async #handleRequest(
		socket: WebSocket,
		frame: MockFrame,
		pendingTools: Map<string, { resolve: (value: unknown) => void; reject: (error: unknown) => void; requestId: string }>,
	): Promise<void> {
		const id = String(frame.id ?? "");
		const send = (payload: MockFrame) => socket.send(JSON.stringify({ type: "response", id, ...payload }));
		try {
			switch (frame.op) {
				case "execute": {
					const result = await this.#runScript(String(frame.code ?? ""), frame, socket, pendingTools);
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
					const result = await this.#runScript(source, { ...frame, tools: frame.tools ?? session.tools, globals: frame.globals ?? session.globals }, socket, pendingTools);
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
	): Promise<Record<string, unknown>> {
		const requestId = String(frame.id ?? "");
		let counter = 0;
		const callHost = (target: "tool" | "global", name: string) => async (args: unknown) => {
			const toolCallId = `c${++counter}`;
			this.toolCalls.push({ target, name, args: args ?? null });
			socket.send(JSON.stringify({ type: "tool_call", requestId, toolCallId, target, name, args: args ?? null }));
			return new Promise<unknown>((resolve, reject) => pendingTools.set(toolCallId, { resolve, reject, requestId }));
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
		const globalFns = globalsDecl.map((global) => callHost("global", global.name));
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

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup().catch(() => undefined);
});

async function mockClient(handler?: SandboxdToolHandler): Promise<{ client: SandboxdClient; mock: MockSandboxd; url: string }> {
	const mock = new MockSandboxd();
	const url = await mock.start();
	const client = new SandboxdClient({ url });
	if (handler) {
		// The handler is bound per-request by execute(); this default echoes tool args.
		void handler;
	}
	cleanups.push(async () => {
		await client.close();
		await mock.stop();
	});
	return { client, mock, url };
}

describe("SandboxdClient", () => {
	it("round-trips a stateless execution with a host tool call", async () => {
		const { client, mock } = await mockClient();
		const seen: { name: string; args: unknown }[] = [];
		const result = await client.execute(
			{ code: "return await tools.add({ a: 2, b: 3 });", tools: [{ name: "add" }] },
			(call) => {
				seen.push({ name: call.name, args: call.args });
				const args = call.args as { a: number; b: number };
				return args.a + args.b;
			},
		);
		expect(result.ok).toBe(true);
		expect(result.value).toBe(5);
		expect(seen).toEqual([{ name: "add", args: { a: 2, b: 3 } }]);
		expect(mock.toolCalls).toHaveLength(1);
	});

	it("propagates a tool error with its name and properties to the script", async () => {
		const { client } = await mockClient();
		const result = await client.execute(
			{
				code: "try { await tools.fail({}); return 'no-throw'; } catch (e) { return { message: e.message, code: e.code }; }",
				tools: [{ name: "fail" }],
			},
			() => {
				const error = new Error("tool exploded") as Error & Record<string, unknown>;
				error.code = "E_TOOL";
				throw error;
			},
		);
		expect(result.ok).toBe(true);
		expect(result.value).toEqual({ message: "tool exploded", code: "E_TOOL" });
	});

	it("cancels an in-flight execution through its AbortSignal", async () => {
		const { client, mock } = await mockClient();
		const abort = new AbortController();
		const promise = client.execute(
			{ code: "return await tools.wait({});", tools: [{ name: "wait" }], signal: abort.signal },
			() => new Promise<unknown>(() => undefined),
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		abort.abort();
		await expect(promise).rejects.toMatchObject({ name: "AbortError" });
		for (let attempt = 0; attempt < 50 && mock.cancelled.length === 0; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(mock.cancelled.length).toBeGreaterThan(0);
	});

	it("surfaces a protocol error as a SandboxdError with kind and code", async () => {
		const { client } = await mockClient();
		await expect(client.sessionInfo("nope")).rejects.toMatchObject({ kind: "NotFound" });
		await expect(client.sessionInfo("nope")).rejects.toBeInstanceOf(SandboxdError);
	});
});

describe("createSandboxdCodemodeSandbox", () => {
	it("builds without a sandboxd url and fails only when a script actually runs", async () => {
		const saved = process.env.PIM_SANDBOXD_URL;
		delete process.env.PIM_SANDBOXD_URL;
		try {
			// Hosts build this handle at turn startup, often for turns that never run codemode: building must not throw or connect.
			const sandbox = createSandboxdCodemodeSandbox({});
			await expect(sandbox.execute("return 1")).rejects.toThrow(/PIM_SANDBOXD_URL/);
			expect(() => sandbox.start("return 1", { startedAt: 1_700_000_000_000, seed: 1, onCall: () => undefined })).toThrow(/PIM_SANDBOXD_URL/);
			await sandbox.close();
		} finally {
			if (saved === undefined) delete process.env.PIM_SANDBOXD_URL;
			else process.env.PIM_SANDBOXD_URL = saved;
		}
	});

	it("execute() dispatches registered tools and returns the script value", async () => {
		const { client } = await mockClient();
		const sandbox = createSandboxdCodemodeSandbox({
			client,
			tools: [
				{
					name: "add_tool",
					execute: async (args) => {
						const { a, b } = args as { a: number; b: number };
						return a + b;
					},
				},
			],
		});
		cleanups.push(async () => {
			await sandbox.close().catch(() => undefined);
		});
		const result = await sandbox.execute("return await tools.add_tool({ a: 20, b: 22 });");
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value).toBe(42);
			expect(result.calls).toEqual([expect.objectContaining({ name: "add_tool", status: "ok" })]);
		}
	});

	it("start() delivers deterministic results through onCall and reports a fingerprint", async () => {
		const { client } = await mockClient();
		const sandbox = createSandboxdCodemodeSandbox({ client });
		cleanups.push(async () => {
			await sandbox.close().catch(() => undefined);
		});
		let fingerprint: string | undefined;
		let idle: [number, number] | undefined;
		const run = sandbox.start("const two = await tools.add({ a: 1, b: 1 }); return two + 40;", {
			startedAt: 1_700_000_000_000,
			seed: 42,
			tools: [{ name: "add" }],
			onStarted: (value) => {
				fingerprint = value;
			},
			onCall: (call) => {
				const args = call.args as { a: number; b: number };
				run.deliver(1, 1_700_000_000_001, call.id, { ok: true, value: args.a + args.b });
			},
			onIdle: (seq, issued) => {
				idle = [seq, issued];
			},
		});
		const result = await run.result;
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.value).toBe(42);
		expect(fingerprint).toContain("psychoscript@48cdcf4");
		expect(idle?.[1]).toBeGreaterThanOrEqual(1);
	});
});

describe("PersistentReplManager", () => {
	it("keeps state across turns and restores it after the session is dropped", async () => {
		const { client, mock } = await mockClient();
		const store = new MemoryObjectStore();
		const manager = new PersistentReplManager({ store, client });

		const first = await manager.eval("owner-1", "conv-1", "let x = 41;");
		expect(first.ok).toBe(true);
		const second = await manager.eval("owner-1", "conv-1", "x + 1");
		expect(second.value).toBe(42);
		expect(second.restored).toBe(false);

		const saved = await store.get(replStoreKey("owner-1", "conv-1"));
		expect(saved).not.toBeNull();

		// Simulate eviction/restart: sandboxd forgets the session and the manager is fresh.
		mock.dropSessions();
		const manager2 = new PersistentReplManager({ store, client });
		const third = await manager2.eval("owner-1", "conv-1", "x + 1");
		expect(third.ok).toBe(true);
		expect(third.restored).toBe(true);
		expect(third.value).toBe(42);
	});

	it("resets with a notice when the saved snapshot's build hash no longer matches", async () => {
		const { client, mock } = await mockClient();
		const store = new MemoryObjectStore();
		const manager = new PersistentReplManager({ store, client });
		await manager.eval("owner-1", "conv-2", "let y = 1;");

		mock.dropSessions();
		mock.build = "mock-build-2";
		const manager2 = new PersistentReplManager({ store, client });
		const result = await manager2.eval("owner-1", "conv-2", "typeof y");
		expect(result.ok).toBe(true);
		expect(result.resetReason).toBe("snapshot_mismatch");
		expect(result.notice).toContain("reset");
		expect(result.value).toBe("undefined");
	});

	it("answers host tool calls during REPL turns", async () => {
		const { client } = await mockClient();
		const store = new MemoryObjectStore();
		const manager = new PersistentReplManager({ store, client });
		const result = await manager.eval(
			"owner-1",
			"conv-3",
			"return await tools.add({ a: 1, b: 2 });",
			{ tools: [{ name: "add" }] },
			(call) => {
				const args = call.args as { a: number; b: number };
				return args.a + args.b;
			},
		);
		expect(result.ok).toBe(true);
		expect(result.value).toBe(3);
	});
});

const LIVE_BIN =
	process.env.SANDBOXD_BIN ??
	join(process.cwd(), "..", "..", "services", "sandboxd", "target", "debug", "sandboxd");

describe.skipIf(!existsSync(LIVE_BIN))("live sandboxd binary", () => {
	it("executes statelessly and keeps REPL state over the real socket", async () => {
		const port = await freePort();
		const child: ChildProcess = spawn(LIVE_BIN, [], {
			env: { ...process.env, PIM_SANDBOXD_BIND: `127.0.0.1:${port}` },
			stdio: "ignore",
		});
		const url = `ws://127.0.0.1:${port}`;
		const client = new SandboxdClient({ url });
		cleanups.push(async () => {
			await client.close();
			child.kill("SIGTERM");
		});
		for (let attempt = 0; attempt < 50 && !(await client.healthz()); attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		expect(await client.healthz()).toBe(true);
		const status = await client.status();
		expect(status.buildHash).toContain("+");

		const exec = await client.execute(
			{ code: "return await tools.add({ a: 2, b: 3 });", tools: [{ name: "add" }] },
			(call) => {
				const args = call.args as { a: number; b: number };
				return args.a + args.b;
			},
		);
		expect(exec.ok).toBe(true);
		expect(exec.value).toBe(5);

		const store = new MemoryObjectStore();
		const manager = new PersistentReplManager({ store, client });
		await manager.eval("live-owner", "live-conv", "let answer = 42;");
		const turn = await manager.eval("live-owner", "live-conv", "answer");
		expect(turn.value).toBe(42);
	});
});

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	const port = address && typeof address === "object" ? address.port : 0;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}
