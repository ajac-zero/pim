// A thread's environment through a fake workspace: the person's setup script runs in each thread's own sandbox, nothing is kept between threads (no snapshots, no caches),
// a rebuild sets it up once more in the same sandbox, and a changed setup is another environment.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ExecEvent, FileStat, Workspace } from "@pim/coding/workspace/types";
import { WorkspaceFileError } from "@pim/coding/workspace/types";
import { ENVIRONMENT_BUDGET_MS, prepareEnvironment } from "../src/environment";
import type { ThreadRow } from "../src/store";
import { FakeWorkspaceProvider } from "@pim/coding/workspace/fake";
import type { ComputeHandle, ComputeSpec } from "../src/compute";
import { ForgeError } from "../src/errors";
import { Seeded } from "./seeded";
import { ada, ScriptedPort, startReq, stack } from "./stack";

/** A sandbox with a git checkout in it, as a harness's own clone leaves one. */
class Cloned extends Seeded {
	override async create(tag: string, spec: ComputeSpec): Promise<ComputeHandle> {
		const h = await super.create(tag, spec);
		await (await this.workspace(h)).writeFile("/workspace/repo/.git/HEAD", new TextEncoder().encode("ref: refs/heads/main\n"));
		return h;
	}
}

describe("a thread's environment", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let agent: Cloned;
	let setups = 0;

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		const backing = new FakeWorkspaceProvider({ maxConcurrent: 10 });
		backing.register("bash", async ({ workspace }) => {
			setups++;
			await workspace.writeFile("/workspace/repo/setup-ran.txt", new TextEncoder().encode(`run ${setups}`));
			return { code: 0, stdout: "" };
		});
		backing.register("test", async ({ workspace }) => ((await workspace.stat("/workspace/repo/.git").then(() => true, () => false)) ? { code: 0 } : { code: 1 }));
		agent = new Cloned(backing);
	});
	afterAll(async () => s.close());

	const step = (threadId: string) => s.worker({ compute: agent, turns: { "claude-code": new ScriptedPort([{ outcome: "completed", text: "ok" }, { outcome: "completed", text: "ok" }]) }, repoDir: "/workspace/repo", prepareWorkspace: async () => {} }).step(threadId);
	const environmentOf = async (id: string) => (await s.store.get(id))!.provisioning.environment;
	const fileOf = async (id: string) => new TextDecoder().decode(await (await agent.workspace((await s.store.get(id))!.workspaceRef)).readFile("/workspace/repo/setup-ran.txt"));

	it("runs the person's setup in every thread's own sandbox and keeps nothing for the next thread", async () => {
		await s.forge.repoSettings(ada, "acme/app", { setupScript: "pnpm install" });
		const first = await s.forge.start(ada, startReq("env-1", { harness: "claude-code" }));
		await step(first.threadId);
		expect(setups).toBe(1);
		expect(await environmentOf(first.threadId)).toMatchObject({ state: "cached", readyFrom: "setup", source: "settings", snapshotKept: false });

		const second = await s.forge.start(ada, startReq("env-2", { harness: "claude-code" }));
		await step(second.threadId);
		expect(setups).toBe(2);
		expect(await environmentOf(second.threadId)).toMatchObject({ state: "cached", readyFrom: "setup", key: (await environmentOf(first.threadId)).key });
		expect(await fileOf(second.threadId)).toBe("run 2");
		const events = (await s.pool.query("select kind from pim_forge.forge_events where thread_id = $1 and kind like 'environment.%' order by seq", [second.threadId])).rows.map((r) => r.kind);
		expect(events).toEqual(expect.arrayContaining(["environment.started", "environment.built"]));
		expect(events).not.toContain("environment.restored");
	});

	it("rebuilds an environment on request, between turns: the setup runs again in the thread's own sandbox", async () => {
		const { threadId } = (await s.pool.query("select thread_id as \"threadId\" from pim_forge.forge_threads where start_operation = 'env-1'")).rows[0];
		const key = (await environmentOf(threadId)).key;
		expect(await s.forge.rebuildEnvironment(ada, threadId)).toEqual({ queued: true });
		expect(await environmentOf(threadId)).toMatchObject({ state: "building", rebuildRequested: true });
		await step(threadId);
		expect(setups).toBe(3);
		expect(await environmentOf(threadId)).toMatchObject({ state: "cached", readyFrom: "setup", rebuildRequested: false, key });
		expect(await fileOf(threadId)).toBe("run 3");
	});

	it("is another environment when the setup changes, and an Amp thread has none to rebuild", async () => {
		const before = (await environmentOf((await s.pool.query("select thread_id as \"threadId\" from pim_forge.forge_threads where start_operation = 'env-1'")).rows[0].threadId)).key;
		await s.forge.repoSettings(ada, "acme/app", { setupScript: "pnpm install --frozen-lockfile" });
		const next = await s.forge.start(ada, startReq("env-4", { harness: "claude-code" }));
		await step(next.threadId);
		expect(setups).toBe(4);
		expect((await environmentOf(next.threadId)).key).not.toBe(before);
		const amp = await s.forge.start(ada, startReq("env-amp", { harness: "amp" }));
		await expect(s.forge.rebuildEnvironment(ada, amp.threadId)).rejects.toBeInstanceOf(ForgeError);
	});
});

/**
 * The repository the Pim project itself is (Node 26 in `.nvmrc`, pnpm 12 in `packageManager`, a lockfile, a setup script) in a workspace whose every command takes as long as it is allowed and times out: what a sandbox with no network does to
 * mise, which retries. The clock is the commands' own: each advances it by the time limit it was given.
 */
describe("the time an environment may take", () => {
	const MIN = 60_000;
	const files: Record<string, string> = {
		"/workspace/repo/.nvmrc": "26\n",
		"/workspace/repo/package.json": JSON.stringify({ name: "app", packageManager: "pnpm@12.0.0" }),
		"/workspace/repo/pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
		"/workspace/repo/.pim/setup.sh": "pnpm install && pnpm build\n",
	};
	const stat = (path: string): FileStat => ({ name: path.split("/").pop()!, type: path in files ? "file" : "dir", size: files[path]?.length ?? 0, mode: 0o644, mtimeMs: 0 });
	/** `takes(script)` is how long the command runs before it ends: past its limit it is killed at the limit, as a timeout does. */
	function scripted(takes: (script: string) => number, clock: { now: number }, calls: { script: string; timeoutMs: number }[]): Workspace {
		return {
			async *exec(cmd, o): AsyncIterable<ExecEvent> {
				const script = cmd[2] ?? "";
				calls.push({ script, timeoutMs: o.timeoutMs });
				const took = takes(script);
				clock.now += Math.min(took, o.timeoutMs);
				yield took >= o.timeoutMs ? { type: "exit", code: null, signal: "SIGKILL", timedOut: true } : { type: "exit", code: 1 };
			},
			async readFile(p) {
				if (!(p in files)) throw new WorkspaceFileError(`No such file: ${p}`);
				return new TextEncoder().encode(files[p]);
			},
			async list(p) {
				const prefix = p.endsWith("/") ? p : `${p}/`;
				const names = new Set(Object.keys(files).filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length).split("/")[0]!));
				return [...names].sort().map((name) => stat(`${prefix}${name}`));
			},
			async stat(p) {
				if (p in files || Object.keys(files).some((f) => f.startsWith(`${p}/`))) return stat(p);
				throw new WorkspaceFileError(`No such file: ${p}`);
			},
			async writeFile() {},
			async remove() {},
		};
	}
	async function build(takes: (script: string) => number) {
		const clock = { now: 1_000_000 };
		const calls: { script: string; timeoutMs: number }[] = [];
		const events: { kind: string; data: Record<string, unknown> }[] = [];
		const workspace = scripted(takes, clock, calls);
		const env = await prepareEnvironment(
			{
				compute: { id: "fake", workspace: async () => workspace } as never,
				repoDir: "/workspace/repo",
				clock: () => clock.now,
				setting: null,
				pool: "default",
				event: async (kind, data) => void events.push({ kind, data }),
				save: async () => {},
				handle: () => ({ id: "h", provider: "fake", tag: "t" }),
			},
			{ ownerId: "o_1", repo: "acme/app" } as ThreadRow,
			{ rebuild: false, current: null },
		);
		return { env, calls, events, spent: clock.now - 1_000_000 };
	}

	it("ends in failure once the steps have used the whole budget, without trying the setup script, instead of waiting out a time limit for each", async () => {
		const { env, calls, events, spent } = await build(() => 60 * MIN);
		expect(spent).toBeLessThanOrEqual(ENVIRONMENT_BUDGET_MS);
		expect(calls.map((c) => c.script.includes("pnpm install"))).not.toContain(true);
		expect(calls.map((c) => c.timeoutMs)).toEqual([10 * MIN, 10 * MIN]);
		expect(env).toMatchObject({ state: "failed" });
		expect(env.error).toMatch(/minutes were used/);
		expect(events.map((e) => e.kind)).toEqual(expect.arrayContaining(["environment.provision_failed", "environment.failed"]));
	});

	it("gives the setup script only what is left of the budget, and a step no more than its own limit", async () => {
		// Node ends after 4 minutes (failing), pnpm after 6; the setup script has 20 - 10 = 10 of its 15 minutes.
		const durations = (script: string) => (script.includes("node@") ? 4 * MIN : script.includes("pnpm@") ? 6 * MIN : 60 * MIN);
		const { calls, env } = await build(durations);
		const setup = calls.find((c) => c.script.includes("pnpm install"));
		expect(setup?.timeoutMs).toBe(10 * MIN);
		expect(calls.find((c) => c.script.includes("node@"))?.timeoutMs).toBe(10 * MIN);
		expect(env).toMatchObject({ state: "failed" });
	});
});
