/**
 * Regression tests for the deterministic deadlock between `PimCodemodeCall`
 * (`src/codemode/engine.ts`, which only launches a host call once the VM's idle report has been
 * journaled) and `SandboxdCodemodeSandbox` (which used to send that idle report only after a
 * result it was waiting for): every script making a host call stalled until the active-CPU
 * limit killed it. These run the real engine and the real sandboxd launcher end-to-end over
 * the mock sandboxd (which mirrors sandboxd's idle frames), with a fake durable
 * `ToolExecutionApi` keeping the run/journal docs in memory.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-durable";
import { MockSandboxd } from "./support/mock-sandboxd.ts";
import { createPimCodemodeTool, type PimCodemodeToolDetails } from "../src/codemode/engine.ts";
import { SandboxdClient, SandboxdCodemodeSandbox } from "../src/codemode/sandboxd-client.ts";
import { OUTPOST_TARGET_KEY } from "../src/computer-tools.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup().catch(() => undefined);
});

type ToolResult = { output: { type: "text"; text: string }[]; structuredOutput?: unknown; isError?: boolean };
type ToolImpl = (args: Record<string, unknown>) => Promise<ToolResult>;

const textResult = (text: string): ToolResult => ({
	output: [{ type: "text", text }],
	structuredOutput: [{ type: "text", text }],
});
const numberResult = (value: number): ToolResult => ({ output: [{ type: "text", text: String(value) }], structuredOutput: value });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function declaredTool(name: string, props: Record<string, unknown>, structured = false) {
	const registration = defineTool({
		name,
		description: `${name} test tool`,
		parameters: Type.Object(props as never),
		replay: "safe",
		execute: (async () => textResult("unused")) as never,
	});
	return structured ? { ...registration, structuredOutputSchema: { type: "number" } } : registration;
}

/** The durable surface `PimCodemodeCall` needs, keeping run/journal docs and nested-call dedup in memory. */
class FakeRuntime {
	readonly docs = new Map<string, Record<string, unknown>>();
	readonly dedup = new Map<string, ToolResult>();
	readonly runs: string[] = [];
	/** When set, the park budget-retention commit (the one writing `remainingCpuMs`) rejects atomically. */
	failParkCommits = false;
	#startedAt = Date.now();

	constructor(
		readonly impls: Record<string, ToolImpl>,
		shared?: { docs: Map<string, Record<string, unknown>>; dedup: Map<string, ToolResult>; runs: string[] },
		readonly extraCallables: ReturnType<typeof declaredTool>[] = [],
	) {
		if (shared) {
			// A resumed execution shares the previous one's docs and nested-call outcomes.
			for (const [key, value] of shared.docs) this.docs.set(key, value);
			for (const [key, value] of shared.dedup) this.dedup.set(key, value);
			this.runs.push(...shared.runs);
		}
	}

	share() {
		return { docs: this.docs, dedup: this.dedup, runs: this.runs };
	}

	doc(token: unknown, id: unknown) {
		const definition = ((token as { definition?: Record<string, unknown> }).definition ?? token) as {
			kind: string;
			initial: () => Record<string, unknown>;
		};
		const key = `${definition.kind}:${String(id)}`;
		if (!this.docs.has(key)) this.docs.set(key, definition.initial());
		return this.docs.get(key)!;
	}

	/** Simulates a restart before the run's result was decided: the journal stays, the result goes. */
	forgetResult(): void {
		for (const [key, doc] of this.docs) {
			if (key.startsWith("pi.codemode.run:")) delete doc.result;
		}
	}

	api() {
		const tx = { doc: async (token: unknown, id: unknown) => this.doc(token, id) };
		const callable = [
			declaredTool("echo", { text: Type.String() }),
			declaredTool("add", { a: Type.Number(), b: Type.Number() }, true),
			declaredTool("slow", { ms: Type.Number() }),
			declaredTool("connector_tools", { limit: Type.Number() }),
			...this.extraCallables,
		];
		return {
			taskId: "task-1",
			conversationId: 1,
			callId: "call-1",
			now: () => this.#startedAt + (Date.now() - this.#startedAt),
			agent: async () => ({ callable, extensions: [] }),
			commit: async (change: (tx: { doc: (token: unknown, id: unknown) => Promise<unknown> }) => unknown) => {
				if (!this.failParkCommits) return change(tx);
				// Run the change; if it is the park budget write, roll it back and reject like a lost commit.
				const runKey = [...this.docs.keys()].find((key) => key.startsWith("pi.codemode.run:"));
				const before = runKey === undefined ? undefined : (this.docs.get(runKey) as { remainingCpuMs?: number }).remainingCpuMs;
				const result = await change(tx);
				const after = runKey === undefined ? undefined : (this.docs.get(runKey) as { remainingCpuMs?: number }).remainingCpuMs;
				if (runKey !== undefined && after !== before) {
					(this.docs.get(runKey) as { remainingCpuMs?: number }).remainingCpuMs = before;
					throw new Error("injected park commit failure");
				}
				return result;
			},
			// Nested-call docs carry the nested task id the engine reads for park/divergence checks.
			snapshot: async (_token: unknown, _id: unknown, key?: unknown) => (typeof key === "string" && /^c\d+$/.test(key) ? { taskId: 1 } : undefined),
			getTask: async () => undefined,
			env: undefined,
			executeTool: async (name: string, args: Record<string, unknown>, _context: unknown, options?: { key?: string }) => {
				const key = options?.key;
				if (key !== undefined && this.dedup.has(key)) return structuredClone(this.dedup.get(key)!);
				this.runs.push(name);
				const impl = this.impls[name];
				if (!impl) throw new Error(`no fake tool ${name}`);
				const result = await impl(args);
				// A result parked on an approval stores nothing: the wake re-executes the nested call.
				if (key !== undefined && (result as { control?: { suspend?: unknown } }).control?.suspend !== true) this.dedup.set(key, structuredClone(result));
				return result;
			},
		};
	}
}

async function runCodemode(
	runtime: FakeRuntime,
	code: string,
	limits?: { maxActiveCpuMs?: number },
	sharedClient?: SandboxdClient,
	engineOptions?: { app?: unknown; abortSignal?: AbortSignal },
): Promise<{ text: string; details: PimCodemodeToolDetails | undefined; isError: boolean; parked: boolean }> {
	const mock = sharedClient ? undefined : new MockSandboxd();
	const client = sharedClient ?? new SandboxdClient({ url: await mock!.start() });
	const sandbox = new SandboxdCodemodeSandbox({ client });
	cleanups.push(async () => {
		await sandbox.close().catch(() => undefined);
		if (!sharedClient) await client.close().catch(() => undefined);
		await mock?.stop();
	});
	const tool = createPimCodemodeTool({
		sandbox,
		ownerId: "o_ada",
		chatOf: async () => null,
		principalOf: async () => {
			throw new Error("principal not needed in these tests");
		},
		...(limits ? { limits } : {}),
		// The outpost-scope live test supplies a stub app (its relay resolves devices) and principal.
		...(engineOptions?.app !== undefined
			? {
					app: engineOptions.app as never,
					principalOf: async () => ({}) as never,
				}
			: {}),
	});
	const result = (await (tool.execute as (...args: unknown[]) => Promise<never>)({ code }, runtime.api(), { abortSignal: engineOptions?.abortSignal })) as {
		kind?: string;
		output: { type: string; text?: string }[];
		isError?: boolean;
		details?: PimCodemodeToolDetails;
	};
	if (result.kind === "wait" || result.kind === "sleep") return { text: "", details: undefined, isError: false, parked: true };
	return {
		text: result.output.filter((item) => item.type === "text").map((item) => item.text ?? "").join("\n"),
		details: result.details,
		isError: result.isError === true,
		parked: false,
	};
}

function defaultImpls(overrides: Partial<Record<string, ToolImpl>> = {}): Record<string, ToolImpl> {
	return {
		echo: async (args) => textResult(`echo:${String(args.text)}`),
		add: async (args) => numberResult(Number(args.a) + Number(args.b)),
		slow: async (args) => {
			await sleep(Number(args.ms));
			return textResult("slow-done");
		},
		connector_tools: async () => textResult("connectors"),
		...overrides,
	};
}

describe("codemode over sandboxd: engine + SandboxdCodemodeSandbox", () => {
	it("runs sequential calls including searchTools followed by tools.*", async () => {
		const runtime = new FakeRuntime(defaultImpls());
		const result = await runCodemode(
			runtime,
			`await searchTools("search web", { limit: 15 });
			await tools.connector_tools({ limit: 50 });
			return await tools.echo({ text: "done" });`,
			{ maxActiveCpuMs: 2_000 },
		);
		expect(result.isError).toBe(false);
		expect(result.text).toContain("echo:done");
		expect(result.details?.calls.map((call) => [call.name, call.status])).toEqual([
			["connector_tools", "ok"],
			["echo", "ok"],
		]);
	});

	it("runs Promise.all parallel calls whose results complete out of order", async () => {
		const runtime = new FakeRuntime(
			defaultImpls({
				add: async (args) => {
					if (args.a === 1) await sleep(60);
					return numberResult(Number(args.a) + Number(args.b));
				},
			}),
		);
		const result = await runCodemode(
			runtime,
			`const [a, b] = await Promise.all([tools.add({ a: 1, b: 1 }), tools.add({ a: 2, b: 2 })]);
			return a + b;`,
			{ maxActiveCpuMs: 2_000 },
		);
		expect(result.isError).toBe(false);
		expect(result.text).toContain("6");
		expect(result.details?.calls).toHaveLength(2);
		expect(result.details?.calls.every((call) => call.status === "ok")).toBe(true);
	});

	it("runs staggered parallel calls awaited one at a time", async () => {
		const runtime = new FakeRuntime(defaultImpls());
		const result = await runCodemode(
			runtime,
			`const p1 = tools.add({ a: 1, b: 1 });
			const p2 = tools.add({ a: 2, b: 2 });
			const x = await p1;
			const y = await p2;
			return x + y;`,
			{ maxActiveCpuMs: 2_000 },
		);
		expect(result.isError).toBe(false);
		expect(result.text).toContain("6");
		expect(result.details?.calls).toHaveLength(2);
	});

	it("runs a zero-call script", async () => {
		const runtime = new FakeRuntime(defaultImpls());
		const result = await runCodemode(runtime, "return 1 + 1;", { maxActiveCpuMs: 2_000 });
		expect(result.isError).toBe(false);
		expect(result.text).toContain("2");
		expect(result.details?.calls).toEqual([]);
	});

	it("pauses the active CPU budget while a slow tool call runs", async () => {
		const runtime = new FakeRuntime(defaultImpls());
		const started = Date.now();
		const result = await runCodemode(runtime, "return await tools.slow({ ms: 800 });", { maxActiveCpuMs: 400 });
		expect(Date.now() - started).toBeGreaterThanOrEqual(800);
		expect(result.isError).toBe(false);
		expect(result.text).toContain("slow-done");
	});

	it("replays a sequential script after a restart without repeating tool calls or diverging", async () => {
		const first = new FakeRuntime(defaultImpls());
		const code = 'const a = await tools.add({ a: 1, b: 1 }); return await tools.echo({ text: "sum=" + a });';
		const completed = await runCodemode(first, code, { maxActiveCpuMs: 2_000 });
		expect(completed.isError).toBe(false);
		expect(completed.text).toContain("echo:sum=2");
		expect(first.runs).toEqual(["add", "echo"]);

		await sleep(50);
		first.forgetResult();
		const resumed = new FakeRuntime(defaultImpls(), first.share());
		const replayed = await runCodemode(resumed, code, { maxActiveCpuMs: 2_000 });
		expect(replayed.isError, replayed.text).toBe(false);
		expect(replayed.text).not.toContain("different path");
		expect(replayed.text).toContain("echo:sum=2");
		expect(resumed.runs).toEqual(["add", "echo"]);
	});

	it("replays a parallel script after a restart without repeating tool calls or diverging", async () => {
		const first = new FakeRuntime(
			defaultImpls({
				add: async (args) => {
					if (args.a === 1) await sleep(40);
					return numberResult(Number(args.a) + Number(args.b));
				},
			}),
		);
		const code = `const [a, b] = await Promise.all([tools.add({ a: 1, b: 1 }), tools.add({ a: 2, b: 2 })]); return a + b;`;
		const completed = await runCodemode(first, code, { maxActiveCpuMs: 2_000 });
		expect(completed.isError).toBe(false);
		expect(completed.text).toContain("6");

		await sleep(50);
		first.forgetResult();
		const resumed = new FakeRuntime(defaultImpls(), first.share());
		const replayed = await runCodemode(resumed, code, { maxActiveCpuMs: 2_000 });
		expect(replayed.isError, replayed.text).toBe(false);
		expect(replayed.text).not.toContain("different path");
		expect(replayed.text).toContain("6");
		expect(resumed.runs.filter((name) => name === "add")).toHaveLength(2);
	});
});

const LIVE_BIN =
	process.env.SANDBOXD_BIN ??
	join(process.cwd(), "..", "..", "services", "sandboxd", "target", "debug", "sandboxd");

describe.skipIf(!existsSync(LIVE_BIN))("live sandboxd binary", () => {
	/** Spawns a real sandboxd on a free port and registers cleanup; each call is a fresh VM host. */
	async function spawnSandboxd(env: Record<string, string> = {}): Promise<SandboxdClient> {
		const server = createServer();
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		const port = address && typeof address === "object" ? address.port : 0;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		const child = spawn(LIVE_BIN, [], { env: { ...process.env, PIM_SANDBOXD_BIND: `127.0.0.1:${port}`, ...env }, stdio: "ignore" });
		const client = new SandboxdClient({ url: `ws://127.0.0.1:${port}` });
		cleanups.push(async () => {
			await client.close().catch(() => undefined);
			child.kill("SIGTERM");
		});
		for (let attempt = 0; attempt < 50 && !(await client.healthz()); attempt++) await sleep(100);
		expect(await client.healthz()).toBe(true);
		return client;
	}

	/** A tool gated on a human approval: parks (suspend result) until `gate.approved`, then acts once. */
	function gatedImpl(gate: { approved: boolean; denied?: boolean; actions: number }): ToolImpl {
		return async () => {
			if (!gate.approved) {
				if (gate.denied) return { output: [{ type: "text", text: "Approval denied by the user." }], isError: true };
				return { output: [{ type: "text", text: "Waiting for a person's approval." }], control: { suspend: true } } as never;
			}
			gate.actions++;
			return textResult("gated-done");
		};
	}

	it("runs sequential, parallel and replayed scripts through the real VM", async () => {
		const server = createServer();
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		const port = address && typeof address === "object" ? address.port : 0;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		const child = spawn(LIVE_BIN, [], { env: { ...process.env, PIM_SANDBOXD_BIND: `127.0.0.1:${port}` }, stdio: "ignore" });
		const client = new SandboxdClient({ url: `ws://127.0.0.1:${port}` });
		cleanups.push(async () => {
			await client.close().catch(() => undefined);
			child.kill("SIGTERM");
		});
		for (let attempt = 0; attempt < 50 && !(await client.healthz()); attempt++) await sleep(100);
		expect(await client.healthz()).toBe(true);

		const sequential = await runCodemode(
			new FakeRuntime(defaultImpls()),
			`await searchTools("echo", { limit: 15 }); const a = await tools.add({ a: 1, b: 1 }); return await tools.echo({ text: "sum=" + a });`,
			{ maxActiveCpuMs: 5_000 },
			client,
		);
		expect(sequential.isError, sequential.text).toBe(false);
		expect(sequential.text).toContain("echo:sum=2");

		const first = new FakeRuntime(
			defaultImpls({
				add: async (args) => {
					if (args.a === 1) await sleep(40);
					return numberResult(Number(args.a) + Number(args.b));
				},
			}),
		);
		const code = `const [a, b] = await Promise.all([tools.add({ a: 1, b: 1 }), tools.add({ a: 2, b: 2 })]); return a + b;`;
		const parallel = await runCodemode(first, code, { maxActiveCpuMs: 5_000 }, client);
		expect(parallel.isError, parallel.text).toBe(false);
		expect(parallel.text).toContain("6");

		await sleep(50);
		first.forgetResult();
		const resumed = new FakeRuntime(defaultImpls(), first.share());
		const replayed = await runCodemode(resumed, code, { maxActiveCpuMs: 5_000 }, client);
		expect(replayed.isError, replayed.text).toBe(false);
		expect(replayed.text).toContain("6");
		expect(resumed.runs.filter((name) => name === "add")).toHaveLength(2);
	});

	// The psychoscript VM has no `Proxy`/`Reflect`; `withOutpostContext` must work there end to end:
	// resolution by name and by id, device and coding dispatch with the captured target attached,
	// the fileTransfer alias, a frozen handle, and an honest failure for an unknown method.
	it("runs withOutpostContext in the real psychoscript VM", async () => {
		const server = createServer();
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		const port = address && typeof address === "object" ? address.port : 0;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		const child = spawn(LIVE_BIN, [], { env: { ...process.env, PIM_SANDBOXD_BIND: `127.0.0.1:${port}` }, stdio: "ignore" });
		const client = new SandboxdClient({ url: `ws://127.0.0.1:${port}` });
		cleanups.push(async () => {
			await client.close().catch(() => undefined);
			child.kill("SIGTERM");
		});
		for (let attempt = 0; attempt < 50 && !(await client.healthz()); attempt++) await sleep(100);
		expect(await client.healthz()).toBe(true);

		const devices = [
			{ label: "Alpha", outpostId: "id-Alpha" },
			{ label: "Beta", outpostId: "id-Beta" },
		];
		const fakeApp = {
			relay: {
				resolveOutpost: async (_p: unknown, nameOrId: string) => {
					const device = devices.find((d) => d.label === nameOrId || d.outpostId === nameOrId);
					if (!device) throw new Error(`no outpost ${nameOrId}`);
					return {
						outpostId: device.outpostId,
						incarnation: `inc-${device.label}`,
						name: device.label,
						computer: { info: { hostname: "h", platform: "linux", arch: "x64", browser: null, desktop: true } },
					};
				},
			},
		};
		const labelOf = (args: Record<string, unknown>) => (args[OUTPOST_TARGET_KEY] as { label: string }).label;
		const runtime = new FakeRuntime(
			defaultImpls({
				outpost_shell: async (args) => textResult(`shell:${String(args.command)}@${labelOf(args)}`),
				outpost_file_transfer: async (args) => textResult(`transfer:${String(args.direction)}@${labelOf(args)}`),
				coding_inspect: async (args) => textResult(JSON.stringify({ status: "ok", label: labelOf(args) })),
			}),
			undefined,
			[
				declaredTool("outpost_shell", { command: Type.String() }),
				declaredTool("outpost_file_transfer", { direction: Type.String() }),
				declaredTool("coding_inspect", { thread: Type.String() }),
			],
		);
		const code = `
			const a = await withOutpostContext("Alpha", async (o) => {
				const sh = await o.shell({ command: "hostname" });
				const ft = await o.fileTransfer({ direction: "pull", path: "/workspace/a.bin" });
				const st = await o.coding.status({ thread: "t1" });
				return { sh, ft, st, id: o.id, frozen: Object.isFrozen(o), codingFrozen: Object.isFrozen(o.coding) };
			});
			const b = await withOutpostContext("id-Beta", async (o) => o.shell({ command: "b" }));
			let unknownErr = "";
			try { await withOutpostContext("Alpha", async (o) => o.nope({})); } catch (e) { unknownErr = String(e.message ?? e); }
			return { a, b, unknownErr };`;
		const result = await runCodemode(runtime, code, { maxActiveCpuMs: 5_000 }, client, { app: fakeApp });
		expect(result.isError, result.text).toBe(false);
		const out = JSON.parse(result.text.slice(result.text.indexOf("{"))) as Record<string, unknown>;
		expect(out.a).toMatchObject({
			sh: "shell:hostname@Alpha",
			ft: "transfer:pull@Alpha",
			st: { status: "ok", label: "Alpha" },
			id: "id-Alpha",
			frozen: true,
			codingFrozen: true,
		});
		expect(out.b).toBe("shell:b@Beta");
		expect(String(out.unknownErr)).toMatch(/not a function|undefined|does not exist/i);
		expect(runtime.runs).toEqual(["outpost_shell", "outpost_file_transfer", "coding_inspect", "outpost_shell"]);
	});

	// The sandboxd execution timeout budgets active execution (thread CPU), not time spent waiting
	// on host calls: with a 1s configured timeout, a host reply landing after 2.5s of waiting (the
	// human-approval shape) still resumes the run, concurrent waits included — while runaway
	// synchronous code still stops at the budget and explicit cancellation during a wait cleans up.
	it("does not let host waits consume the execution timeout, but still stops runaway code", async () => {
		const server = createServer();
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		const port = address && typeof address === "object" ? address.port : 0;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		const child = spawn(LIVE_BIN, [], {
			env: { ...process.env, PIM_SANDBOXD_BIND: `127.0.0.1:${port}`, PIM_SANDBOXD_TIMEOUT_MS: "1000", PIM_SANDBOXD_SLICE_MS: "60000" },
			stdio: "ignore",
		});
		const client = new SandboxdClient({ url: `ws://127.0.0.1:${port}` });
		cleanups.push(async () => {
			await client.close().catch(() => undefined);
			child.kill("SIGTERM");
		});
		for (let attempt = 0; attempt < 50 && !(await client.healthz()); attempt++) await sleep(100);
		expect(await client.healthz()).toBe(true);

		// Host waits longer than the 1s execution timeout (sequential and concurrent) still deliver.
		const slow = await runCodemode(
			new FakeRuntime(defaultImpls()),
			`const [a, b] = await Promise.all([tools.slow({ ms: 2000 }), tools.slow({ ms: 2500 })]);
			return a + "|" + b;`,
			{ maxActiveCpuMs: 5_000 },
			client,
		);
		expect(slow.isError, slow.text).toBe(false);
		expect(slow.text).toContain("slow-done|slow-done");

		// Runaway synchronous code still stops at the active-execution budget.
		const startedAt = Date.now();
		const runaway = await runCodemode(new FakeRuntime(defaultImpls()), "while (true) {}", { maxActiveCpuMs: 5_000 }, client);
		expect(runaway.isError, runaway.text).toBe(true);
		expect(runaway.text).toMatch(/timed out|exceeded/i);
		expect(Date.now() - startedAt).toBeLessThan(15_000);

		// Explicit cancellation during a host wait aborts the run, and the sandbox stays usable.
		const controller = new AbortController();
		const cancelling = runCodemode(new FakeRuntime(defaultImpls()), "return await tools.slow({ ms: 5000 });", { maxActiveCpuMs: 5_000 }, client, {
			abortSignal: controller.signal,
		});
		await sleep(400);
		const abortAt = Date.now();
		controller.abort();
		// Cancellation may surface as an error result or as the execution promise rejecting with
		// the abort reason; either way it must name the cancellation and stop the wait promptly —
		// long before the slow tool's own 5s would have completed it.
		let cancelledText = "";
		try {
			const cancelled = await cancelling;
			expect(cancelled.isError, cancelled.text).toBe(true);
			cancelledText = cancelled.text;
		} catch (error) {
			cancelledText = String((error as Error)?.message ?? error);
		}
		expect(cancelledText).toMatch(/abort|cancel/i);
		expect(Date.now() - abortAt).toBeLessThan(2_000);

		const after = await runCodemode(new FakeRuntime(defaultImpls()), "return 1 + 1;", { maxActiveCpuMs: 5_000 }, client);
		expect(after.isError, after.text).toBe(false);
		expect(after.text).toContain("2");
	});

	// Durable sleep at the approval frontier: once every issued call is journaled and the VM is
	// quiescent on calls parked on approvals, the VM is terminated (its sandboxd permit released)
	// and the outer call parks on the nested tasks. The approval wakes the same outer execution,
	// which replays deterministically and reattaches the same nested call — no second approval,
	// no second action. A fresh sandboxd on the resume leg proves no VM state survives the park.
	it("parks at the approval frontier, releases the VM, and resumes on approval after a restart", async () => {
		const clientA = await spawnSandboxd();
		const gate = { approved: false, actions: 0 };
		const gated = [declaredTool("gated", {})];
		const impls = () => defaultImpls({ gated: gatedImpl(gate) });
		const code = `const [a, b] = await Promise.all([tools.echo({ text: "x" }), tools.gated({})]); return a + "|" + b;`;

		const runtime1 = new FakeRuntime(impls(), undefined, gated);
		const parked = await runCodemode(runtime1, code, { maxActiveCpuMs: 5_000 }, clientA);
		expect(parked.parked, parked.text).toBe(true);
		expect(gate.actions).toBe(0);
		// The VM is gone: sandboxd holds no execution (or permit) for the parked run. Its abort
		// cleanup lands asynchronously, so poll briefly — still with the approval outstanding.
		for (let attempt = 0; attempt < 30 && (await clientA.status()).activeExecutions > 0; attempt++) await sleep(100);
		expect((await clientA.status()).activeExecutions).toBe(0);

		// Approval lands; the wake runs on a brand-new sandboxd host (restart while parked).
		gate.approved = true;
		const clientB = await spawnSandboxd();
		const runtime2 = new FakeRuntime(impls(), runtime1.share(), gated);
		const resumed = await runCodemode(runtime2, code, { maxActiveCpuMs: 5_000 }, clientB);
		expect(resumed.isError, resumed.text).toBe(false);
		expect(resumed.text).toContain("echo:x|gated-done");
		expect(gate.actions).toBe(1);
		// Attempts across both legs (runs are shared): the settled concurrent echo ran once in
		// leg 1 and was journaled, not re-executed on replay; the gated call was attempted in
		// leg 1 (parked, no action) and once more on the wake, where it acted exactly once.
		expect(runtime2.runs.filter((name) => name === "echo")).toHaveLength(1);
		expect(runtime2.runs.filter((name) => name === "gated")).toHaveLength(2);
	});

	// A failed park commit must fail the run, never report a wait park for a park that was
	// never persisted: `parking` is declared only after the budget commit lands, and
	// execute() checks failure before parking.
	it("fails the run instead of parking when the park budget commit fails", async () => {
		const client = await spawnSandboxd();
		const gate = { approved: false, actions: 0 };
		const runtime = new FakeRuntime(defaultImpls({ gated: gatedImpl(gate) }), undefined, [declaredTool("gated", {})]);
		runtime.failParkCommits = true;
		await expect(runCodemode(runtime, "return await tools.gated({});", { maxActiveCpuMs: 5_000 }, client)).rejects.toThrow("injected park commit failure");
		expect(gate.actions).toBe(0);
	});

	it("does not park or duplicate the action when approval is already granted", async () => {
		const client = await spawnSandboxd();
		const gate = { approved: true, actions: 0 };
		const runtime = new FakeRuntime(defaultImpls({ gated: gatedImpl(gate) }), undefined, [declaredTool("gated", {})]);
		const result = await runCodemode(runtime, "return await tools.gated({});", { maxActiveCpuMs: 5_000 }, client);
		expect(result.parked).toBe(false);
		expect(result.isError, result.text).toBe(false);
		expect(result.text).toContain("gated-done");
		expect(gate.actions).toBe(1);
	});

	it("does not resurrect a parked run cancelled while it waited", async () => {
		const client = await spawnSandboxd();
		const gate = { approved: false, actions: 0 };
		const runtime = new FakeRuntime(defaultImpls({ gated: gatedImpl(gate) }), undefined, [declaredTool("gated", {})]);
		const sandbox = new SandboxdCodemodeSandbox({ client });
		cleanups.push(async () => sandbox.close().catch(() => undefined));
		const tool = createPimCodemodeTool({
			sandbox,
			ownerId: "o_ada",
			chatOf: async () => null,
			principalOf: async () => {
				throw new Error("principal not needed in these tests");
			},
			limits: { maxActiveCpuMs: 5_000 },
		});
		const code = "return await tools.gated({});";
		const first = (await (tool.execute as (...args: unknown[]) => Promise<never>)({ code }, runtime.api(), {})) as { kind?: string };
		expect(first.kind).toBe("wait");

		const cancel = (tool as unknown as { cancel?: (args: unknown, api: unknown, ctx: unknown) => Promise<void> }).cancel;
		expect(cancel).toBeDefined();
		const controller = new AbortController();
		controller.abort(new Error("cancelled by user"));
		await cancel!({ code }, runtime.api(), { abortSignal: controller.signal });

		// A late approval must not resurrect the cancelled run or perform its action.
		gate.approved = true;
		const after = await runCodemode(runtime, code, { maxActiveCpuMs: 5_000 }, client);
		expect(after.parked).toBe(false);
		expect(after.isError, after.text).toBe(true);
		expect(after.text).toMatch(/cancelled/i);
		expect(gate.actions).toBe(0);
	});

	// Denial while parked: the wake resumes the same await with the denial as a tool error,
	// and the gated action never executes.
	it("resumes a parked run with the denial outcome and no gated action", async () => {
		const client = await spawnSandboxd();
		const gate = { approved: false, denied: false, actions: 0 };
		const gated = [declaredTool("gated", {})];
		const impls = () => defaultImpls({ gated: gatedImpl(gate) });
		const code = `try { return await tools.gated({}); } catch (e) { return "caught-denial:" + String(e.message ?? e); }`;

		const runtime1 = new FakeRuntime(impls(), undefined, gated);
		const parked = await runCodemode(runtime1, code, { maxActiveCpuMs: 5_000 }, client);
		expect(parked.parked, parked.text).toBe(true);
		expect(gate.actions).toBe(0);

		gate.denied = true;
		const runtime2 = new FakeRuntime(impls(), runtime1.share(), gated);
		const resumed = await runCodemode(runtime2, code, { maxActiveCpuMs: 5_000 }, client);
		expect(resumed.parked).toBe(false);
		expect(resumed.isError, resumed.text).toBe(false);
		// The await resumed on the script's catch branch with the tool error, not a success value.
		expect(resumed.text).toMatch(/caught-denial:/);
		expect(resumed.text).not.toContain("gated-done");
		expect(gate.actions).toBe(0);
	});

	// Approval racing the park check: flip the approval while the first leg is between filing
	// and the park poll. Either branch — continued live, or parked then woken — must converge
	// on the correct result with exactly one gated action.
	it("converges to exactly one action when approval races the park check", async () => {
		const client = await spawnSandboxd();
		for (const flipDelayMs of [0, 50, 150]) {
			const gate = { approved: false, actions: 0 };
			const gated = [declaredTool("gated", {})];
			const impls = () => defaultImpls({ gated: gatedImpl(gate) });
			const code = "return await tools.gated({});";
			let runtime = new FakeRuntime(impls(), undefined, gated);
			const first = runCodemode(runtime, code, { maxActiveCpuMs: 5_000 }, client);
			await sleep(flipDelayMs);
			gate.approved = true;
			let result = await first;
			// If the race parked the run, wake it with the approval in place and finish the leg.
			for (let leg = 0; leg < 3 && result.parked; leg++) {
				const next = new FakeRuntime(impls(), runtime.share(), gated);
				runtime = next;
				result = await runCodemode(runtime, code, { maxActiveCpuMs: 5_000 }, client);
			}
			expect(result.parked, `flipDelay ${flipDelayMs}`).toBe(false);
			expect(result.isError, result.text).toBe(false);
			expect(result.text).toContain("gated-done");
			expect(gate.actions, `flipDelay ${flipDelayMs}`).toBe(1);
		}
	});

	// The active-CPU budget is retained across a park, not reset on wake: leg 1 burns ~800ms of
	// a 1200ms budget before parking at the first gate; the wake replays that loop (800ms of the
	// retained 400ms) and stops at the limit before the gated call is ever re-executed — so its
	// action count stays 0. With a fresh budget per wake it would act once before stopping.
	it("retains the active CPU budget across a park instead of resetting it on wake", async () => {
		const client = await spawnSandboxd({ PIM_SANDBOXD_SLICE_MS: "60000" });
		const gate = { approved: false, actions: 0 };
		const gated = [declaredTool("gated", {})];
		const impls = () => defaultImpls({ gated: gatedImpl(gate) });
		const code = `const t = Date.now(); while (Date.now() - t < 800) {}
			const a = await tools.gated({});
			const u = Date.now(); while (Date.now() - u < 500) {}
			return a;`;

		const runtime1 = new FakeRuntime(impls(), undefined, gated);
		const parked = await runCodemode(runtime1, code, { maxActiveCpuMs: 1_200 }, client);
		expect(parked.parked, parked.text).toBe(true);
		expect(gate.actions).toBe(0);

		gate.approved = true;
		const runtime2 = new FakeRuntime(impls(), runtime1.share(), gated);
		const resumed = await runCodemode(runtime2, code, { maxActiveCpuMs: 1_200 }, client);
		expect(resumed.parked).toBe(false);
		expect(resumed.isError, resumed.text).toBe(true);
		expect(resumed.text).toMatch(/active compute limit/i);
		expect(gate.actions).toBe(0);
	});
});
