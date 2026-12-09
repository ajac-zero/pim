import { SdkError, type ExecStreamEvent, type SandboxRef, type SandboxSpec } from "@ai-openshell/sdk";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, lstatSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { claudeCode } from "../src/harness/claude-code";
import { BUILD_EGRESS } from "../src/workspace/egress";
import { OpenShellWorkspaceProvider, type OpenShellSandboxes, sandboxName, WorkspaceUnboundedError } from "../src/workspace/openshell";
import { type ExecEvent, type Workspace, WorkspaceFileError, WorkspaceLostError, type WorkspaceSpec } from "../src/workspace/types";

// The provider against a stand-in for the gateway: sandboxes are records, and a command runs as a real local process (sh, cat, find, rm, mv), so the file operations' scripts are really executed. What the real gateway does with them is tested live (test/live/openshell.live.ts).

type Fake = { sandboxes: Map<string, SandboxRef>; created: SandboxSpec[]; deleted: string[]; workspaceBytes: number; verifyExit: number; dropStream: boolean; restarts: string[]; commands: { argv: string[]; environment: Record<string, string> | undefined }[] } & OpenShellSandboxes;

function fakeGateway(): Fake {
	const sandboxes = new Map<string, SandboxRef>();
	const ref = (name: string, spec: Partial<SandboxSpec>, phase: SandboxRef["phase"]): SandboxRef => ({ id: `id-${name}-${sandboxes.size}`, name, workspace: "default", phase, labels: spec.labels ?? {}, resourceVersion: "1", serviceUrls: {}, restartCount: 0, createdAtMs: 1 });
	const fake: Fake = {
		sandboxes,
		created: [],
		deleted: [],
		workspaceBytes: 512 * 1024 * 1024,
		verifyExit: 0,
		dropStream: false,
		restarts: [],
		commands: [],
		async stop(name) {
			fake.restarts.push(name);
			fake.sandboxes.get(name)!.phase = "stopped";
		},
		async start(name) {
			fake.sandboxes.get(name)!.phase = "ready";
		},
		async create(spec) {
			fake.created.push(spec);
			const r = ref(spec.name!, spec, "ready");
			sandboxes.set(spec.name!, r);
			return r;
		},
		async get(name) {
			const r = sandboxes.get(name);
			if (!r) throw new SdkError("not_found", `sandbox ${name}`);
			return r;
		},
		async listAll() {
			return [...sandboxes.values()];
		},
		async delete(name) {
			fake.deleted.push(name);
			const had = sandboxes.delete(name);
			return { outcome: had ? "completed" : "already_absent" };
		},
		async waitReady(name) {
			return fake.get(name);
		},
		async waitDeleted() {},
		async *execStream(name, command, options) {
			await fake.get(name);
			if (fake.dropStream) throw new Error("fetch failed");
			fake.commands.push({ argv: command, environment: options?.environment });
			if (command[3] === "pim-verify") {
				if (fake.verifyExit !== 0) yield { stream: "stderr", data: Buffer.from("/tmp\n") } as ExecStreamEvent;
				else yield { stream: "stdout", data: Buffer.from(`4096 ${fake.workspaceBytes / 4096}\n`) } as ExecStreamEvent;
				yield { type: "exit", exitCode: fake.verifyExit };
				return;
			}
			const child = spawn(command[0]!, command.slice(1), { cwd: options?.workdir && existsDir(options.workdir) ? options.workdir : tmpdir(), env: { PATH: process.env.PATH, ...(options?.environment ?? {}) } });
			const queue: ExecStreamEvent[] = [];
			let wake: (() => void) | undefined;
			const push = (e: ExecStreamEvent) => (queue.push(e), wake?.());
			let timedOut = false;
			const timer = options?.timeoutSecs ? setTimeout(() => ((timedOut = true), child.kill("SIGKILL")), options.timeoutSecs * 1000) : undefined;
			options?.signal?.addEventListener("abort", () => child.kill("SIGKILL"));
			child.stdout.on("data", (data: Buffer) => push({ stream: "stdout", data }));
			child.stderr.on("data", (data: Buffer) => push({ stream: "stderr", data }));
			child.stdin.on("error", () => {});
			child.stdin.end(options?.stdin);
			child.on("close", (code) => {
				clearTimeout(timer);
				push({ type: "exit", exitCode: timedOut ? 124 : (code ?? 137) });
			});
			for (;;) {
				while (queue.length) {
					const e = queue.shift()!;
					yield e;
					if ("type" in e) {
						if (options?.signal?.aborted) throw new SdkError("canceled", "aborted");
						return;
					}
				}
				await new Promise<void>((r) => (wake = r));
			}
		},
	};
	return fake;
}

const existsDir = (p: string) => {
	try {
		return lstatSync(p).isDirectory();
	} catch {
		return false;
	}
};
const spec = (sessionId: string, over: Partial<WorkspaceSpec> = {}): WorkspaceSpec => ({ sessionId, image: "pim-workspace:test", repo: { url: "", ref: "HEAD", branch: "" }, limits: { cpu: 2, memMiB: 3072, diskMiB: 5120, pids: 512, wallClockMin: null }, egress: { allow: [] }, gitAuth: { mode: "none" }, ...over });
const collect = async (events: AsyncIterable<ExecEvent>) => {
	const out: ExecEvent[] = [];
	for await (const e of events) out.push(e);
	return out;
};
const text = (events: ExecEvent[], type: "stdout" | "stderr") => events.flatMap((e) => (e.type === type ? [e.data] : [])).join("");

describe("OpenShellWorkspaceProvider", () => {
	let gateway: Fake;
	let provider: OpenShellWorkspaceProvider;
	beforeEach(() => {
		gateway = fakeGateway();
		provider = new OpenShellWorkspaceProvider(gateway, { diskQuotaMiB: 512 });
	});

	it("refuses to be made without a stated disk cap", () => {
		for (const diskQuotaMiB of [Number.NaN, 0, -1, 1.5]) expect(() => new OpenShellWorkspaceProvider(gateway, { diskQuotaMiB })).toThrow(WorkspaceUnboundedError);
	});

	it("makes one labelled sandbox per session, idempotently, with the policy, limits and environment of the spec", async () => {
		const ref = await provider.create(spec("thread-1", { egress: { allow: ["api.anthropic.com", "*.npmjs.org", "front.pim.internal:8088"] } }));
		expect(ref).toEqual({ id: "thread-1", providerId: "openshell", sessionId: "thread-1" });
		expect(await provider.create(spec("thread-1"))).toEqual(ref);
		expect(gateway.created).toHaveLength(1);
		const made = gateway.created[0] as any;
		expect(made).toMatchObject({ name: sandboxName("thread-1"), image: "pim-workspace:test", labels: { "pim.ai/managed": "true", "pim.ai/session": "thread-1" } });
		expect(made.rawSpec.template).toEqual({ image: "pim-workspace:test", resources: { limits: { cpu: "2", memory: "3072Mi" } } });
		expect(made.environment).toMatchObject({ HOME: "/workspace", PATH: expect.stringContaining("/usr/bin") });
		expect(made.policy.process).toEqual({ runAsUser: "10001", runAsGroup: "10001" });
		expect(made.policy.landlock).toEqual({ compatibility: "best_effort" });
		expect(made.policy.filesystem.readWrite).toEqual(expect.arrayContaining(["/workspace", "/tmp"]));
		expect(made.policy.filesystem.readOnly).not.toContain("/workspace");
		const endpoints = Object.values(made.policy.networkPolicies as Record<string, any>).map((rule) => ({ ...rule.endpoints[0], binaries: rule.binaries }));
		expect(endpoints).toEqual([
			{ host: "api.anthropic.com", port: 443, binaries: [{ path: "/**" }] },
			{ host: "**.npmjs.org", port: 443, binaries: [{ path: "/**" }] },
			{ host: "front.pim.internal", port: 8088, binaries: [{ path: "/**" }] },
		]);
	});

	it("makes one network rule for each host of the build and harness allowlist, which is what a deployment gives every workspace", async () => {
		await provider.create(spec("build", { egress: { allow: ["pim.example.com:8443", ...BUILD_EGRESS, ...claudeCode.egress] } }));
		const endpoints = Object.values((gateway.created[0] as any).policy.networkPolicies as Record<string, any>).map((rule) => rule.endpoints[0]);
		expect(endpoints.map((e) => `${e.host}:${e.port}`)).toEqual(["pim.example.com:8443", ...BUILD_EGRESS.map((h) => `${h}:443`), ...claudeCode.egress.map((h) => `${h}:443`)]);
		// Only the npm registry may carry an encoded slash (a scoped package's address is `/@scope%2fname`); no other host is told to accept one.
		expect(endpoints.filter((e) => e.allowEncodedSlash).map((e) => e.host)).toEqual(["registry.npmjs.org"]);
		// As a REST endpoint with every operation allowed (the proxy ignores the option on one without a protocol), and no other endpoint gets a protocol.
		expect(endpoints.filter((e) => e.protocol).map((e) => ({ host: e.host, protocol: e.protocol, access: e.access }))).toEqual([{ host: "registry.npmjs.org", protocol: "rest", access: 3 }]);
	});

	it("refuses an egress entry that is an address, localhost or malformed, so a workspace reaches hosts by name only", async () => {
		for (const bad of ["10.0.0.5", "169.254.169.254", "127.0.0.1:8080", "[::1]", "::1", "localhost", "db.localhost", "example.com.", ":443", "example.com:0", "example.com:99999", "example.com:http"]) {
			await expect(provider.create(spec("egress-bad", { egress: { allow: [bad] } })), bad).rejects.toThrow(/Not a host/);
			expect(gateway.sandboxes.has(sandboxName("egress-bad"))).toBe(false);
		}
	});

	it("allows nothing outbound without an allowlist", async () => {
		await provider.create(spec("thread-2"));
		expect((gateway.created[0] as any).policy.networkPolicies).toEqual({});
	});

	it("takes only DNS labels as session ids, and never a sandbox it did not make", async () => {
		for (const bad of ["Upper", "has_underscore", "-lead", "trail-", "a".repeat(64), "", "x/../y"]) await expect(provider.create(spec(bad))).rejects.toThrow(/DNS label/);
		gateway.sandboxes.set(sandboxName("theirs"), { id: "t", name: sandboxName("theirs"), workspace: "default", phase: "ready", labels: {}, resourceVersion: "1", serviceUrls: {}, restartCount: 0 });
		await expect(provider.create(spec("theirs"))).rejects.toThrow(/did not make/);
		expect(await provider.get({ id: "theirs", providerId: "openshell", sessionId: "theirs" })).toBeNull();
		await provider.destroy({ id: "theirs", providerId: "openshell", sessionId: "theirs" });
		expect(gateway.deleted).toEqual([]);
		expect(await provider.list()).toEqual([]);
	});

	it("names a sandbox with at most 19 characters, as the gateway requires, for any session id, and never gives two ids one name", () => {
		const uuid = "e27ccb44-41a1-6a49-8d97-c650710c14ff";
		const ids = [uuid, `login-claude-code-${uuid}`, `login-mistral-vibe-${uuid}`, "a", "a".repeat(63)];
		for (const id of ids) expect(sandboxName(id)).toMatch(/^[a-z][a-z0-9]{18}$/);
		expect(sandboxName(uuid)).toBe(sandboxName(uuid));
		const seen = new Set<string>();
		for (let i = 0; i < 20_000; i++) seen.add(sandboxName(`${i.toString(16).padStart(8, "0")}-41a1-6a49-8d97-c650710c14ff`));
		expect(seen.size).toBe(20_000);
	});

	it("keeps the session id as a label, and lists and opens only a sandbox whose name its label derives, so a forged label claims nothing", async () => {
		const uuid = "e27ccb44-41a1-6a49-8d97-c650710c14ff";
		const ref = await provider.create(spec(uuid));
		expect(ref).toEqual({ id: uuid, providerId: "openshell", sessionId: uuid });
		expect((gateway.created[0] as any).labels["pim.ai/session"]).toBe(uuid);
		expect(await provider.get(ref)).not.toBeNull();
		expect((await provider.list()).map((w) => w.ref.sessionId)).toEqual([uuid]);
		// Another session's sandbox carrying this session's label: not its name, so neither listed nor opened nor taken.
		gateway.sandboxes.set("p0000000000000000z", { id: "f", name: "p0000000000000000z", workspace: "default", phase: "ready", labels: { "pim.ai/managed": "true", "pim.ai/session": "forged-session" }, resourceVersion: "1", serviceUrls: {}, restartCount: 0 });
		expect((await provider.list()).map((w) => w.ref.sessionId)).toEqual([uuid]);
		expect(await provider.get({ id: "forged-session", providerId: "openshell", sessionId: "forged-session" })).toBeNull();
		// A sandbox of the right name that is another session's (a collision) is refused, not mixed up.
		gateway.sandboxes.set(sandboxName("collide"), { id: "c", name: sandboxName("collide"), workspace: "default", phase: "ready", labels: { "pim.ai/managed": "true", "pim.ai/session": "someone-else" }, resourceVersion: "1", serviceUrls: {}, restartCount: 0 });
		await expect(provider.create(spec("collide"))).rejects.toThrow(/did not make/);
	});

	it("does not open a sandbox through another session's name or a forged id", async () => {
		await provider.create(spec("mine"));
		await provider.create(spec("yours"));
		expect(await provider.get({ id: "yours", providerId: "openshell", sessionId: "mine" })).toBeNull();
		expect(await provider.get({ id: "mine", providerId: "openshell", sessionId: "yours" })).toBeNull();
		expect(await provider.get({ id: "mine", providerId: "openshell", sessionId: "mine" })).not.toBeNull();
		// Destroying through a mismatched ref touches only the session named, not the id.
		await provider.destroy({ id: "yours", providerId: "openshell", sessionId: "mine" });
		expect(gateway.deleted).toEqual([sandboxName("mine")]);
		expect([...gateway.sandboxes.keys()]).toEqual([sandboxName("yours")]);
	});

	it("replaces a sandbox that failed to start, and lists the states of the ones it made", async () => {
		await provider.create(spec("broken"));
		gateway.sandboxes.get(sandboxName("broken"))!.phase = "error";
		expect((await provider.list({ sessionId: "broken" }))[0]?.state).toBe("gone");
		expect(await provider.get({ id: "broken", providerId: "openshell", sessionId: "broken" })).toBeNull();
		await provider.create(spec("broken"));
		expect(gateway.created).toHaveLength(2);
		expect(gateway.deleted).toEqual([sandboxName("broken")]);
		expect((await provider.list({ state: "running" })).map((w) => w.ref.sessionId)).toEqual(["broken"]);
	});

	it("starts a stopped sandbox again when it is asked to make it, keeping it, and fails closed instead of destroying one that will not start", async () => {
		const ref = await provider.create(spec("halted"));
		gateway.sandboxes.get(sandboxName("halted"))!.phase = "stopped";
		expect(await provider.get(ref)).toBeNull();
		expect(await provider.create(spec("halted"))).toEqual(ref);
		expect(gateway.created).toHaveLength(1);
		expect(gateway.deleted).toEqual([]);
		expect(await provider.get(ref)).not.toBeNull();
		// One that will not start is preserved (fail closed), never silently destroyed and replaced with an empty sandbox.
		gateway.sandboxes.get(sandboxName("halted"))!.phase = "stopped";
		const start = gateway.start.bind(gateway);
		gateway.start = async () => {
			throw new Error("start refused");
		};
		await expect(provider.create(spec("halted"))).rejects.toThrow("start refused");
		gateway.start = start;
		expect(gateway.created).toHaveLength(1);
		expect(gateway.deleted).toEqual([]);
		// Once the gateway recovers, the preserved stopped sandbox starts again intact.
		expect(await provider.create(spec("halted"))).toEqual(ref);
		expect(gateway.created).toHaveLength(1);
		expect(gateway.deleted).toEqual([]);
	});

	it("deletes a sandbox whose disk is not bounded to the stated cap, and fails closed", async () => {
		for (const workspaceBytes of [512 * 1024 * 1024 + 4096 * 300, 40 * 1024 * 1024 * 1024, 0]) {
			gateway.workspaceBytes = workspaceBytes;
			await expect(provider.create(spec("unbounded"))).rejects.toBeInstanceOf(WorkspaceUnboundedError);
			expect(gateway.sandboxes.has(sandboxName("unbounded"))).toBe(false);
		}
		gateway.workspaceBytes = 512 * 1024 * 1024;
		await expect(provider.create(spec("bounded"))).resolves.toMatchObject({ id: "bounded" });
		gateway.workspaceBytes = 100 * 1024 * 1024;
		await expect(provider.create(spec("smaller"))).resolves.toMatchObject({ id: "smaller" });
	});

	it("refuses a sandbox with a writable path on another mount or a mount beneath one, whatever size the root reports", async () => {
		for (const verifyExit of [46, 47]) {
			gateway.verifyExit = verifyExit;
			await expect(provider.create(spec("mounted"))).rejects.toThrow(/mount|device|cap/);
			expect(gateway.sandboxes.has(sandboxName("mounted"))).toBe(false);
		}
	});

	it("runs no command of Pim's in a sandbox before its disk is verified, also when it only opens one that exists", async () => {
		await provider.create(spec("existing"));
		const ref = { id: "existing", providerId: "openshell", sessionId: "existing" };
		// A new provider (another process, a restart) has verified nothing: the first command is the check, and a failed check refuses every operation.
		const fresh = new OpenShellWorkspaceProvider(gateway, { diskQuotaMiB: 512 });
		gateway.commands.length = 0;
		gateway.workspaceBytes = 40 * 1024 * 1024 * 1024;
		const ws = (await fresh.get(ref))!;
		expect(gateway.commands).toEqual([]);
		await expect(ws.readFile("/etc/hostname")).rejects.toBeInstanceOf(WorkspaceUnboundedError);
		await expect(collect(ws.exec(["echo", "hi"], { timeoutMs: 1000 }))).rejects.toBeInstanceOf(WorkspaceUnboundedError);
		await expect(ws.writeFile("/workspace/x", new Uint8Array(1))).rejects.toBeInstanceOf(WorkspaceUnboundedError);
		expect(gateway.commands.map((c) => c.argv[3])).toEqual(["pim-verify", "pim-verify", "pim-verify"]);
		gateway.workspaceBytes = 512 * 1024 * 1024;
		gateway.commands.length = 0;
		expect(text(await collect((await fresh.get(ref))!.exec(["echo", "ok"], { timeoutMs: 5000 })), "stdout")).toBe("ok\n");
		expect(gateway.commands.map((c) => c.argv[0])).toEqual(["sh", "echo"]);
		expect(gateway.commands[0]!.argv[3]).toBe("pim-verify");
	});

	describe("commands", () => {
		let ws: Workspace;
		beforeEach(async () => {
			await provider.create(spec("run"));
			ws = (await provider.get({ id: "run", providerId: "openshell", sessionId: "run" }))!;
		});

		it("streams output and ends with one exit event carrying the code", async () => {
			const events = await collect(ws.exec(["sh", "-c", "echo out; echo err >&2; exit 3"], { timeoutMs: 10_000 }));
			expect(text(events, "stdout")).toBe("out\n");
			expect(text(events, "stderr")).toBe("err\n");
			expect(events.filter((e) => e.type === "exit")).toEqual([{ type: "exit", code: 3 }]);
		});

		it("passes the environment and stdin, and keeps a multi-byte character split across chunks whole", async () => {
			const events = await collect(ws.exec(["sh", "-c", 'printf "%s:" "$GREETING"; cat'], { timeoutMs: 10_000, env: { GREETING: "héllo" }, stdin: "días ✓" }));
			expect(text(events, "stdout")).toBe("héllo:días ✓");
			// The gateway hands over bytes, and a character may be cut between two chunks.
			const original = gateway.execStream.bind(gateway);
			gateway.execStream = async function* (name, command, options) {
				if (command[0] !== "split") return yield* original(name, command, options);
				const bytes = Buffer.from("é");
				yield { stream: "stdout", data: bytes.subarray(0, 1) } as ExecStreamEvent;
				yield { stream: "stdout", data: bytes.subarray(1) } as ExecStreamEvent;
				yield { type: "exit", exitCode: 0 };
			};
			const events2 = await collect(ws.exec(["split"], { timeoutMs: 1000 }));
			expect(text(events2, "stdout")).toBe("é");
		});

		it("runs argv as given, never through a shell the caller did not ask for", async () => {
			const dir = mkdtempSync(join(tmpdir(), "osh-"));
			const events = await collect(ws.exec(["touch", "a b; touch pwned $(touch pwned2)"], { timeoutMs: 10_000, cwd: dir }));
			expect(events.at(-1)).toEqual({ type: "exit", code: 0 });
			expect(readdirSync(dir)).toEqual(["a b; touch pwned $(touch pwned2)"]);
			rmSync(dir, { recursive: true });
		});

		it("rejects a command or environment that could break out of its quoting, before anything runs", async () => {
			await expect(collect(ws.exec([], { timeoutMs: 1000 }))).rejects.toThrow(TypeError);
			await expect(collect(ws.exec(["echo", "a\0b"], { timeoutMs: 1000 }))).rejects.toThrow(TypeError);
			for (const key of ["A B", "A=B", "1A", "", "A;rm -rf /", "A\nB", "A$(x)"]) await expect(collect(ws.exec(["true"], { timeoutMs: 1000, env: { [key]: "x" } }))).rejects.toThrow(/environment variable/);
			await expect(collect(ws.exec(["true"], { timeoutMs: 1000, env: { OK: "a\0b" } }))).rejects.toThrow(/environment variable/);
		});

		it("reports a command that ran out of time as timed out, and one that exits 124 by itself as an ordinary exit", async () => {
			const slow = await collect(ws.exec(["sleep", "30"], { timeoutMs: 1000 }));
			expect(slow.at(-1)).toEqual({ type: "exit", code: null, signal: "SIGKILL", timedOut: true });
			// The gateway leaves what the command started running: the sandbox is restarted, before the exit is reported.
			expect(gateway.restarts).toEqual([sandboxName("run")]);
			const quick = await collect(ws.exec(["sh", "-c", "exit 124"], { timeoutMs: 60_000 }));
			expect(quick.at(-1)).toEqual({ type: "exit", code: 124 });
		}, 20_000);

		it("ends a command on abort with an exit event that is not a timeout", async () => {
			const abort = new AbortController();
			setTimeout(() => abort.abort(), 200);
			const events = await collect(ws.exec(["sleep", "30"], { timeoutMs: 60_000, signal: abort.signal }));
			expect(events).toEqual([{ type: "exit", code: null, signal: "SIGKILL" }]);
			expect(gateway.restarts).toEqual([sandboxName("run")]);
			gateway.sandboxes.get(sandboxName("run"))!.phase = "ready";
			expect(await collect(ws.exec(["echo", "again"], { timeoutMs: 5000 }))).toContainEqual({ type: "stdout", data: "again\n" });
		});

		it("reports a command that exits 143 as exiting 143: that status alone does not say the gateway restarted", async () => {
			expect((await collect(ws.exec(["sh", "-c", "exit 143"], { timeoutMs: 5000 }))).at(-1)).toEqual({ type: "exit", code: 143 });
			expect(gateway.restarts).toEqual([]);
		});

		it("returns from an abort only after the sandbox is stopped and started again, and cancels what else ran in it", async () => {
			const order: string[] = [];
			const stop = gateway.stop.bind(gateway);
			const start = gateway.start.bind(gateway);
			gateway.stop = async (name) => (order.push("stop"), await new Promise((r) => setTimeout(r, 100)), stop(name));
			gateway.start = async (name) => (order.push("start"), start(name));
			const abort = new AbortController();
			const other = collect(ws.exec(["sleep", "30"], { timeoutMs: 60_000 })).then(() => "returned", (e) => e);
			const aborted = collect(ws.exec(["sleep", "30"], { timeoutMs: 60_000, signal: abort.signal })).then((events) => (order.push("returned"), events));
			await new Promise((r) => setTimeout(r, 300));
			abort.abort();
			expect(await aborted).toEqual([{ type: "exit", code: null, signal: "SIGKILL" }]);
			expect(order).toEqual(["stop", "start", "returned"]);
			expect(await other).toBeInstanceOf(WorkspaceLostError);
			expect(gateway.restarts).toEqual([sandboxName("run")]);
		});

		it("waits an operation that starts during a restart until the restart is done, and makes one restart for two timeouts at once", async () => {
			const stop = gateway.stop.bind(gateway);
			gateway.stop = async (name) => (await new Promise((r) => setTimeout(r, 300)), stop(name));
			const a = new AbortController();
			const b = new AbortController();
			const first = collect(ws.exec(["sleep", "30"], { timeoutMs: 60_000, signal: a.signal }));
			const second = collect(ws.exec(["sleep", "30"], { timeoutMs: 60_000, signal: b.signal }));
			await new Promise((r) => setTimeout(r, 200));
			a.abort();
			b.abort();
			await new Promise((r) => setTimeout(r, 50));
			const during = collect(ws.exec(["echo", "x"], { timeoutMs: 5000 }));
			expect(gateway.sandboxes.get(sandboxName("run"))!.phase).toBe("ready");
			await Promise.all([first, second, during]);
			expect(gateway.restarts).toEqual([sandboxName("run")]);
		});

		it("refuses every operation after a restart that failed, until one succeeds", async () => {
			const stop = gateway.stop.bind(gateway);
			gateway.stop = async () => {
				throw new Error("stop refused");
			};
			const abort = new AbortController();
			setTimeout(() => abort.abort(), 100);
			await expect(collect(ws.exec(["sleep", "30"], { timeoutMs: 60_000, signal: abort.signal }))).rejects.toBeInstanceOf(WorkspaceLostError);
			await expect(collect(ws.exec(["echo", "x"], { timeoutMs: 5000 }))).rejects.toBeInstanceOf(WorkspaceLostError);
			gateway.stop = stop;
			expect(await collect(ws.exec(["echo", "x"], { timeoutMs: 5000 }))).toContainEqual({ type: "stdout", data: "x\n" });
		});

		it("gives a command its environment through a file, so no secret is in a request the gateway logs", async () => {
			gateway.commands.length = 0;
			const events = await collect(ws.exec(["sh", "-c", 'printf "%s|%s" "$KEY" "$QUOTED"'], { timeoutMs: 10_000, env: { KEY: "pimgit_SECRET_VALUE", QUOTED: "it's \"q\" $(x)\nline2" } }));
			expect(text(events, "stdout")).toBe("pimgit_SECRET_VALUE|it's \"q\" $(x)\nline2");
			expect(JSON.stringify(gateway.commands)).not.toContain("pimgit_SECRET_VALUE");
			expect(gateway.commands.every((c) => Object.keys(c.environment ?? {}).length === 0)).toBe(true);
			expect(text(await collect(ws.exec(["sh", "-c", "ls -A /tmp | grep -c pim-env; true"], { timeoutMs: 10_000 })), "stdout").trim()).toBe("0");
		});

		it("says the workspace was lost when the gateway stops answering mid-command, and that a deleted sandbox is gone", async () => {
			gateway.dropStream = true;
			await expect(collect(ws.exec(["true"], { timeoutMs: 1000 }))).rejects.toBeInstanceOf(WorkspaceLostError);
			gateway.dropStream = false;
			gateway.sandboxes.delete(sandboxName("run"));
			await expect(collect(ws.exec(["true"], { timeoutMs: 1000 }))).rejects.toThrow(/no longer exists/);
		});
	});

	describe("files", () => {
		let ws: Workspace;
		let dir: string;
		beforeEach(async () => {
			await provider.create(spec("files"));
			ws = (await provider.get({ id: "files", providerId: "openshell", sessionId: "files" }))!;
			dir = mkdtempSync(join(tmpdir(), "osh-files-"));
		});

		it("writes and reads every byte value, making parent directories and setting the mode", async () => {
			const all = Uint8Array.from({ length: 256 }, (_, i) => i);
			await ws.writeFile(`${dir}/a/b/bin`, all, 0o600);
			expect(new Uint8Array(await ws.readFile(`${dir}/a/b/bin`))).toEqual(all);
			expect(lstatSync(`${dir}/a/b/bin`).mode & 0o7777).toBe(0o600);
			await ws.writeFile(`${dir}/a/b/bin`, new TextEncoder().encode("second"));
			expect(readFileSync(`${dir}/a/b/bin`, "utf8")).toBe("second");
			expect(lstatSync(`${dir}/a/b/bin`).mode & 0o7777).toBe(0o644);
			expect(readdirSync(`${dir}/a/b`)).toEqual(["bin"]);
		});

		it("refuses to read more than 32 MiB into memory, with a file error", async () => {
			writeFileSync(`${dir}/big`, Buffer.alloc(33 * 1024 * 1024, 1));
			writeFileSync(`${dir}/ok`, Buffer.alloc(1024 * 1024, 2));
			await expect(ws.readFile(`${dir}/big`)).rejects.toBeInstanceOf(WorkspaceFileError);
			expect((await ws.readFile(`${dir}/ok`)).length).toBe(1024 * 1024);
		});

		it("writes a file larger than one chunk in pieces without losing or reordering a byte", async () => {
			const big = new Uint8Array(7 * 1024 * 1024 + 123);
			for (let i = 0; i < big.length; i++) big[i] = (i * 31 + (i >> 8)) & 255;
			await ws.writeFile(`${dir}/big.bin`, big, 0o640);
			expect(Buffer.compare(readFileSync(`${dir}/big.bin`), Buffer.from(big))).toBe(0);
			expect(lstatSync(`${dir}/big.bin`).mode & 0o7777).toBe(0o640);
			expect(readdirSync(dir)).toEqual(["big.bin"]);
			expect(Buffer.compare(Buffer.from(await ws.readFile(`${dir}/big.bin`)), Buffer.from(big))).toBe(0);
		}, 60_000);

		it("takes names with quotes, spaces, dollars and newlines as plain names", async () => {
			const name = `${dir}/we"ird 'name' $(touch x)\n; \`id\`.txt`;
			await ws.writeFile(name, new TextEncoder().encode("x"));
			expect(readdirSync(dir)).toEqual([`we"ird 'name' $(touch x)\n; \`id\`.txt`]);
			expect((await ws.list(dir)).map((e) => e.name)).toEqual([`we"ird 'name' $(touch x)\n; \`id\`.txt`]);
			expect((await ws.stat(name)).size).toBe(1);
			await ws.remove(name);
			expect(readdirSync(dir)).toEqual([]);
		});

		it("replaces a symlink with a file instead of writing through it", async () => {
			const target = `${dir}/target`;
			writeFileSync(target, "keep");
			symlinkSync(target, `${dir}/link`);
			await ws.writeFile(`${dir}/link`, new TextEncoder().encode("new"));
			expect(readFileSync(target, "utf8")).toBe("keep");
			expect(lstatSync(`${dir}/link`).isSymbolicLink()).toBe(false);
			expect(readFileSync(`${dir}/link`, "utf8")).toBe("new");
		});

		it("lists sorted entries as themselves (a symlink is a symlink), and stats one path", async () => {
			mkdirSync(`${dir}/sub`);
			writeFileSync(`${dir}/z.txt`, "12345");
			writeFileSync(`${dir}/b.sh`, "#!/bin/sh");
			symlinkSync("/etc/passwd", `${dir}/a-link`);
			symlinkSync(`${dir}/missing`, `${dir}/dangling`);
			const entries = await ws.list(dir);
			expect(entries.map((e) => [e.name, e.type])).toEqual([["a-link", "symlink"], ["b.sh", "file"], ["dangling", "symlink"], ["sub", "dir"], ["z.txt", "file"]]);
			expect(entries.find((e) => e.name === "z.txt")).toMatchObject({ size: 5, mode: lstatSync(`${dir}/z.txt`).mode & 0o7777 });
			expect(Math.abs(entries.find((e) => e.name === "z.txt")!.mtimeMs - lstatSync(`${dir}/z.txt`).mtimeMs)).toBeLessThan(1500);
			expect(await ws.stat(`${dir}/a-link`)).toMatchObject({ name: "a-link", type: "symlink" });
			expect(await ws.stat(`${dir}/dangling`)).toMatchObject({ type: "symlink" });
			expect(await ws.stat(`${dir}/sub`)).toMatchObject({ type: "dir" });
		});

		it("removes a symlink without touching what it points to, and a directory with its contents", async () => {
			mkdirSync(`${dir}/real`);
			writeFileSync(`${dir}/real/keep`, "k");
			symlinkSync(`${dir}/real`, `${dir}/lnk`);
			await ws.remove(`${dir}/lnk`);
			expect(readdirSync(`${dir}/real`)).toEqual(["keep"]);
			await ws.remove(`${dir}/real`);
			expect(readdirSync(dir)).toEqual([]);
			expect(() => readlinkSync(`${dir}/lnk`)).toThrow();
		});

		it("answers a missing path, or a directory where a file was expected, with a file error", async () => {
			mkdirSync(`${dir}/d`);
			await expect(ws.readFile(`${dir}/nope`)).rejects.toBeInstanceOf(WorkspaceFileError);
			await expect(ws.readFile(`${dir}/d`)).rejects.toThrow(/Is a directory/);
			await expect(ws.stat(`${dir}/nope`)).rejects.toBeInstanceOf(WorkspaceFileError);
			await expect(ws.list(`${dir}/nope`)).rejects.toBeInstanceOf(WorkspaceFileError);
			await expect(ws.remove(`${dir}/nope`)).rejects.toBeInstanceOf(WorkspaceFileError);
			await expect(ws.writeFile(`${dir}/d`, new Uint8Array(1))).rejects.toBeInstanceOf(WorkspaceFileError);
			expect(readdirSync(dir)).toEqual(["d"]);
		});
	});
});
