// A thread's environment through a fake workspace: the person's setup script runs in each thread's own sandbox, nothing is kept between threads (no snapshots, no caches),
// a rebuild sets it up once more in the same sandbox, and a changed setup is another environment.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
