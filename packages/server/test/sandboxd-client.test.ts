/**
 * sandboxd client, codemode adapter, and PersistentReplManager tests against a mock
 * sandboxd WebSocket server that speaks the real framing (plus an optional live run
 * against the built Rust binary when `SANDBOXD_BIN` or the debug build is present).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockSandboxd } from "./support/mock-sandboxd.ts";
import { MemoryObjectStore } from "@pim/app/objects";
import {
	PersistentReplManager,
	SandboxdClient,
	SandboxdError,
	createSandboxdCodemodeSandbox,
	replStoreKey,
	type SandboxdToolHandler,
	type SandboxdWebSocketLike,
} from "../src/codemode/sandboxd-client.ts";

const cleanups: (() => Promise<void>)[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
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

	it("start() reports idle(seq 0) before any result when parallel calls are outstanding", async () => {
		const { client } = await mockClient();
		const sandbox = createSandboxdCodemodeSandbox({ client });
		cleanups.push(async () => {
			await sandbox.close().catch(() => undefined);
		});
		const calls: { id: number; args: { a: number; b: number } }[] = [];
		const idles: [number, number][] = [];
		// Answer a call only once an idle report covers its id, from either callback: frame
		// bursts can interleave calls and idle in any relative order these callbacks observe.
		let durableIssued = 0;
		let nextSeq = 0;
		const answerCovered = () => {
			while (calls.length > 0 && calls[0]!.id <= durableIssued) {
				const call = calls.shift()!;
				run.deliver(++nextSeq, 1_700_000_000_000 + nextSeq, call.id, { ok: true, value: call.args.a + call.args.b });
			}
		};
		const run = sandbox.start("const [a, b] = await Promise.all([tools.add({ a: 1, b: 1 }), tools.add({ a: 2, b: 2 })]); return a + b;", {
			startedAt: 1_700_000_000_000,
			seed: 42,
			tools: [{ name: "add" }],
			onCall: (call) => {
				calls.push({ id: call.id, args: call.args as { a: number; b: number } });
				answerCovered();
			},
			// This is the engine's contract, and the regression this guards deadlocked exactly
			// here (no idle, no answer).
			onIdle: (seq, issued) => {
				idles.push([seq, issued]);
				durableIssued = Math.max(durableIssued, issued);
				answerCovered();
			},
		});
		const result = await run.result;
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.value).toBe(6);
		expect(idles[0]).toEqual([0, 2]);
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

/** One scripted socket for the connect-retry tests: fails, hangs, or opens, and answers requests once open. */
class FakeSocket implements SandboxdWebSocketLike {
	readonly #listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();
	#closed = false;

	constructor(behavior: "error" | "hang" | "open") {
		if (behavior === "open") queueMicrotask(() => this.#emit("open"));
		else if (behavior === "error")
			queueMicrotask(() => {
				this.#emit("error");
				this.#emit("close");
			});
	}

	addEventListener(type: "open" | "close" | "error", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	addEventListener(type: string, listener: ((event: { data?: unknown }) => void) | (() => void)): void {
		const listeners = this.#listeners.get(type) ?? [];
		listeners.push(listener as (event: { data?: unknown }) => void);
		this.#listeners.set(type, listeners);
	}

	send(data: string): void {
		const frame = JSON.parse(data) as { type?: string; id?: string };
		if (frame.type !== "request") return;
		queueMicrotask(() =>
			this.#emit("message", { data: JSON.stringify({ type: "response", id: frame.id, ok: true, result: { answer: 42 } }) }),
		);
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#emit("close");
	}

	#emit(type: string, event: { data?: unknown } = {}): void {
		for (const listener of this.#listeners.get(type) ?? []) listener(event);
	}
}

describe("SandboxdClient connect retry", () => {
	/** A client whose attempts follow `behaviors` (the last one repeats), with fast deterministic backoff. */
	function fakeClient(behaviors: ("error" | "hang" | "open")[], options: { connectTimeoutMs?: number } = {}) {
		const sockets: FakeSocket[] = [];
		const client = new SandboxdClient({
			url: "ws://sandboxd:8080",
			connectTimeoutMs: options.connectTimeoutMs ?? 5_000,
			connectRetryBaseMs: 5,
			connectRetryMaxMs: 10,
			socketFactory: () => {
				const socket = new FakeSocket(behaviors[Math.min(sockets.length, behaviors.length - 1)]!);
				sockets.push(socket);
				return socket;
			},
		});
		cleanups.push(async () => {
			await client.close().catch(() => undefined);
		});
		return { client, sockets };
	}

	async function until(condition: () => boolean): Promise<void> {
		for (let attempt = 0; attempt < 250 && !condition(); attempt++) await sleep(2);
		expect(condition()).toBe(true);
	}

	it("retries transient pre-open failures and answers the request once a later attempt opens", async () => {
		const { client, sockets } = fakeClient(["error", "error", "error", "open"]);
		await expect(client.request<{ answer: number }>("execute")).resolves.toEqual({ answer: 42 });
		expect(sockets).toHaveLength(4);
	});

	it("rejects with the transport error when the connect budget is exhausted, then can connect again", async () => {
		const behaviors: ("error" | "hang" | "open")[] = ["error"];
		const { client, sockets } = fakeClient(behaviors, { connectTimeoutMs: 120 });
		const started = Date.now();
		const failure = await client.request("execute").then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(Date.now() - started).toBeGreaterThanOrEqual(100);
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(failure).toBeInstanceOf(SandboxdError);
		expect(failure).toMatchObject({ kind: "transport", message: "Failed to connect to sandboxd at ws://sandboxd:8080." });
		expect(sockets.length).toBeGreaterThanOrEqual(3);
		// The exhausted loop leaves no poisoned state: the next attempt connects afresh.
		behaviors.push("open");
		await expect(client.request<{ answer: number }>("execute")).resolves.toEqual({ answer: 42 });
	});

	it("times out a hanging attempt with the transport error when the budget is spent", async () => {
		const { client } = fakeClient(["hang"], { connectTimeoutMs: 80 });
		await expect(client.request("execute")).rejects.toMatchObject({
			kind: "transport",
			message: "Timed out connecting to sandboxd at ws://sandboxd:8080.",
		});
	});

	it("aborts one caller promptly during backoff without poisoning a concurrent caller", async () => {
		const { client, sockets } = fakeClient(["error", "error", "open"]);
		const abort = new AbortController();
		let secondSettled = false;
		const aborted = client.request("execute", {}, { signal: abort.signal }).then(
			() => "resolved",
			(error: unknown) => error,
		);
		const second = client.request<{ answer: number }>("execute").then((value) => {
			secondSettled = true;
			return value;
		});
		await until(() => sockets.length >= 2);
		const abortedAt = Date.now();
		abort.abort();
		const failure = await aborted;
		expect(Date.now() - abortedAt).toBeLessThan(500);
		expect(failure).toMatchObject({ name: "AbortError" });
		expect(secondSettled).toBe(false);
		await expect(second).resolves.toEqual({ answer: 42 });
		expect(sockets).toHaveLength(3);
	});

	it("stops retrying at once when close() is called during backoff", async () => {
		const sockets: FakeSocket[] = [];
		const client = new SandboxdClient({
			url: "ws://sandboxd:8080",
			connectTimeoutMs: 60_000,
			connectRetryBaseMs: 300,
			connectRetryMaxMs: 300,
			socketFactory: () => {
				const socket = new FakeSocket("error");
				sockets.push(socket);
				return socket;
			},
		});
		cleanups.push(async () => {
			await client.close().catch(() => undefined);
		});
		const pending = client.request("execute");
		await until(() => sockets.length >= 1);
		await sleep(20); // The first attempt has failed; the client is in its 300ms backoff.
		const closedAt = Date.now();
		await client.close();
		await expect(pending).rejects.toMatchObject({ kind: "transport", message: "sandboxd client closed." });
		expect(Date.now() - closedAt).toBeLessThan(250);
		await sleep(380); // Past the backoff the loop would have waited out, had close() not stopped it.
		expect(sockets).toHaveLength(1);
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
