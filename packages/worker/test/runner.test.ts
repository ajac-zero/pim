import { describe, expect, it } from "vitest";
import { RunnerDO } from "../src/do/runner.ts";
import { FakeDOContext, RecordingNamespace, RecordingStub } from "./support/fakes.ts";

class TestRunnerDO extends RunnerDO {
	projected = 0;
	projectCalls = 0;
	handed = 0;
	relayQueue: Array<{ handed: number; pending: boolean }> = [];
	settleQueue: boolean[] = [];
	runnerSteps = 0;
	/** Runs inside runRunner, as a Runner commit arriving mid-turn would (via onCommit). */
	onRunnerStep: (() => Promise<void>) | undefined;
	/** When PostgreSQL next has work, as `owedAt` would read it. */
	owed: number | null = null;

	protected override async owedAt(): Promise<number | null> {
		return this.owed;
	}

	protected override async project(): Promise<number> {
		this.projectCalls++;
		const value = this.projected;
		this.projected = 0;
		return value;
	}
	protected override async relayCommands(): Promise<{ handed: number; pending: boolean }> {
		const queued = this.relayQueue.shift();
		if (queued) return queued;
		const value = this.handed;
		this.handed = 0;
		return { handed: value, pending: false };
	}
	protected override async runRunner(): Promise<boolean> {
		this.runnerSteps++;
		await this.onRunnerStep?.();
		return true;
	}

	/** As the Runner's onCommit would: a commit landed, project it now. */
	commitMidTurn(): Promise<void> {
		return this.projectSoon();
	}
	/** The owner this shard is bound to, as its scoped Runner, relay, projector and settler would read it. */
	shardOwner(): string | undefined {
		return this.ownerId();
	}
	protected override async settle(): Promise<boolean> {
		return this.settleQueue.shift() ?? false;
	}
}

describe("RunnerDO", () => {
	it("drains projector, relay, runner and settler to idle, wakes Maintenance, and arms no alarm", async () => {
		const ctx = new FakeDOContext();
		const maintenance = new RecordingStub();
		const runner = new TestRunnerDO(ctx as never, { MAINTENANCE: new RecordingNamespace(maintenance) });
		runner.projected = 3;
		runner.handed = 2;
		runner.settleQueue = [true, false];

		const summary = await runner.drain();
		expect(summary).toEqual({ projected: 3, handed: 2, settledTasks: true, runnerWorked: true, moreWork: false });
		expect(runner.runnerSteps).toBeGreaterThan(0);
		expect(ctx.storage.alarm).toBeNull();
		expect(maintenance.calls.map((call) => new URL(call.url).pathname)).toEqual(["/wake"]);

		const status = await (runner.fetch(new Request("http://runner/status")) as Promise<Response>);
		expect(await status.json()).toMatchObject({ draining: false, lastDrain: { projected: 3, handed: 2 } });
	});

	it("arms a near-term retry alarm only while work remains", async () => {
		const ctx = new FakeDOContext();
		const runner = new TestRunnerDO(ctx as never, {});
		runner.settleQueue = Array.from({ length: 20 }, () => true);

		const before = Date.now();
		const summary = await runner.drain();
		expect(summary.moreWork).toBe(true);
		expect(ctx.storage.alarm).not.toBeNull();
		expect(ctx.storage.alarm!).toBeGreaterThanOrEqual(before + 5_000);
	});

	it("keeps draining when the relay defers a first message behind create_conversation", async () => {
		const ctx = new FakeDOContext();
		const runner = new TestRunnerDO(ctx as never, {});
		runner.relayQueue = [
			{ handed: 0, pending: true },
			{ handed: 1, pending: true },
			{ handed: 0, pending: false },
		];

		const summary = await runner.drain();
		expect(summary).toEqual({ projected: 0, handed: 1, settledTasks: false, runnerWorked: true, moreWork: false });
		expect(runner.runnerSteps).toBe(3);
		expect(ctx.storage.alarm).toBeNull();
	});

	it("projects commits mid-turn, coalesced, without waiting for runRunner to exit", async () => {
		const ctx = new FakeDOContext();
		const runner = new TestRunnerDO(ctx as never, {});
		// The Runner commits while its step is still running (a streaming partial): onCommit projects it at once.
		let committed = false;
		runner.onRunnerStep = async () => {
			if (committed) return;
			committed = true;
			runner.projected = 2;
			const before = runner.projectCalls;
			await Promise.all([runner.commitMidTurn(), runner.commitMidTurn(), runner.commitMidTurn()]);
			// Three commits during one projection coalesce into one extra pass at most; the two rows land now, mid-turn.
			expect(runner.projectCalls - before).toBeLessThanOrEqual(2);
			expect(runner.projected).toBe(0);
		};

		const summary = await runner.drain();
		expect(summary.projected).toBe(2);
		expect(summary.moreWork).toBe(false);
		expect(ctx.storage.alarm).toBeNull();
	});

	it("delivers a new chat's first message in one drain: deferred behind create, handed next round, projected mid-turn", async () => {
		const ctx = new FakeDOContext();
		const runner = new TestRunnerDO(ctx as never, {});
		runner.relayQueue = [
			{ handed: 0, pending: true },
			{ handed: 1, pending: false },
		];
		// Round 2's Runner step is the turn starting: its first commits project before the step returns.
		let steps = 0;
		runner.onRunnerStep = async () => {
			if (++steps === 2) {
				runner.projected = 1;
				await runner.commitMidTurn();
			}
		};

		const summary = await runner.drain();
		expect(summary).toEqual({ projected: 1, handed: 1, settledTasks: false, runnerWorked: true, moreWork: false });
		// One drain call, no alarm and no second wake: the passes inside it are immediate, with no resident wait between them.
		expect(runner.runnerSteps).toBeLessThanOrEqual(3);
		expect(ctx.storage.alarm).toBeNull();
	});

	it("is bound to the owner in its shard name, reports it in /status, and a wake naming another owner does not rebind it", async () => {
		const ctx = new FakeDOContext();
		ctx.id = { name: "runner:o_shard" };
		const runner = new TestRunnerDO(ctx as never, {});
		// The name binds synchronously; the stored binding lands with the constructor's load.
		expect(runner.shardOwner()).toBe("o_shard");

		const wake = await runner.fetch(new Request("http://runner/wake", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ownerId: "o_other" }) }));
		expect(wake.status).toBe(202);
		expect(runner.shardOwner()).toBe("o_shard");

		const status = await (runner.fetch(new Request("http://runner/status")) as Promise<Response>);
		expect(await status.json()).toMatchObject({ ownerId: "o_shard" });
		// A fresh object over the same storage (hibernation) is still this owner's shard, from its name and storage.
		const woken = new TestRunnerDO(ctx as never, {});
		const wokenStatus = await (woken.fetch(new Request("http://runner/status")) as Promise<Response>);
		expect(await wokenStatus.json()).toMatchObject({ ownerId: "o_shard" });
	});

	it("binds a legacy-named object to the owner its first wake names, and keeps that binding across hibernation", async () => {
		const ctx = new FakeDOContext();
		const runner = new TestRunnerDO(ctx as never, {});
		expect(runner.shardOwner()).toBeUndefined();

		const wake = await runner.fetch(new Request("http://runner/wake", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ownerId: "o_first" }) }));
		expect(wake.status).toBe(202);
		expect(runner.shardOwner()).toBe("o_first");
		expect(await ctx.storage.get("ownerId")).toBe("o_first");

		const woken = new TestRunnerDO(ctx as never, {});
		const status = await (woken.fetch(new Request("http://runner/status")) as Promise<Response>);
		expect(await status.json()).toMatchObject({ ownerId: "o_first" });
		expect(woken.shardOwner()).toBe("o_first");
	});

	it("answers /wake before anything drains, so no caller has to stay, and drains in the alarm", async () => {
		const ctx = new FakeDOContext();
		const runner = new TestRunnerDO(ctx as never, {});
		runner.handed = 1;
		const res = await runner.fetch(new Request("http://runner/wake", { method: "POST" }));
		expect(res.status).toBe(202);
		expect(runner.handed).toBe(1);
		expect(ctx.storage.alarm!).toBeLessThanOrEqual(Date.now() + 100);
		await runner.alarm();
		expect(runner.handed).toBe(0);
		expect(ctx.storage.alarm).toBeNull();
	});

	it("tries work that does not move further apart each time, at most five minutes, and at once again when something moves", async () => {
		const ctx = new FakeDOContext();
		const runner = new TestRunnerDO(ctx as never, {});
		runner.owed = 0;
		const nextIn = async () => {
			const before = Date.now();
			await runner.drain();
			return Math.round((ctx.storage.alarm! - before) / 1000);
		};
		expect([await nextIn(), await nextIn(), await nextIn()]).toEqual([5, 10, 20]);
		for (let drain = 0; drain < 6; drain++) await nextIn();
		expect(await nextIn()).toBe(300);
		runner.handed = 1;
		expect(await nextIn()).toBe(5);
		// Work that only comes due later is waited for, not polled.
		runner.owed = Date.now() + 3_600_000;
		expect(await nextIn()).toBe(3600);
		runner.owed = null;
		await runner.drain();
		expect(ctx.storage.alarm).toBeNull();
	});

	it("says what kind of failure it was, and never keeps or returns the error's own words", async () => {
		const ctx = new FakeDOContext();
		const words = "SENSITIVE-DETAIL";
		// As a Worker before this one left them.
		await ctx.storage.put("trace", [`relay FAILED 1ms: ${words}`]);
		await ctx.storage.put("lastError", { message: words });
		class FailingRunnerDO extends TestRunnerDO {
			protected override settle(): Promise<boolean> {
				return Promise.reject(Object.assign(new Error(`permission denied for table ${words}`), { code: "42501", severity: "ERROR" }));
			}
			protected override owedAt(): Promise<number | null> {
				// A code of no known kind is not passed on either.
				return Promise.reject(Object.assign(new Error(`Network connection lost: ${words}`), { code: words }));
			}
		}
		const runner = new FailingRunnerDO(ctx as never, {});
		await runner.drain();
		const status = (await (await runner.fetch(new Request("http://runner/status"))).json()) as { lastError: unknown; trace: string[] };
		expect(JSON.stringify(status)).not.toContain(words);
		expect(JSON.stringify([...ctx.storage.entries])).not.toContain(words);
		expect(status.lastError).toEqual({ at: expect.any(Number), source: "owed", category: "network" });
		expect(status.trace).toContainEqual(expect.stringMatching(/settle FAILED \d+ms: database 42501$/));
	});

	it("resets itself when a drain stops moving, with the alarm that takes the work up again already armed", async () => {
		const ctx = new FakeDOContext();
		class StuckRunnerDO extends TestRunnerDO {
			protected override stallMs = 60;
			protected override settle(): Promise<boolean> {
				return new Promise(() => {});
			}
		}
		const runner = new StuckRunnerDO(ctx as never, {});
		void runner.drain();
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(ctx.aborts.length).toBeGreaterThan(0);
		expect(ctx.storage.alarm).not.toBeNull();
		expect(await ctx.storage.get("stall")).toMatchObject({ step: expect.stringContaining("settle start") });
	});

	it("interrupts an active quiet wait immediately when /wake arrives mid-drain", async () => {
		const ctx = new FakeDOContext();
		let residents: unknown[] = [{}];
		let ticks = 0;
		class WaitingRunnerDO extends RunnerDO {
			relays = 0;
			protected override async project() { return 0; }
			protected override async relayCommands() {
				this.relays++;
				// Second relay picks up the message that triggered /wake and clears the resident.
				if (this.relays >= 2) residents = [];
				return { handed: this.relays === 2 ? 1 : 0, pending: false };
			}
			protected override async createRunner() {
				return {
					get residents() { return residents; },
					tick: async () => { ticks++; },
					wake: () => {},
				};
			}
			protected override async settle() { return false; }
			protected override async owedAt() { return null; }
		}
		const runner = new WaitingRunnerDO(ctx as never, {});
		const started = Date.now();
		const draining = runner.drain();
		// Let round 1 enter runRunner's 10s quiet wait, then send /wake.
		await new Promise((r) => setTimeout(r, 30));
		const wakeRes = await runner.fetch(new Request("http://runner/wake", { method: "POST" }));
		const summary = await draining;
		const elapsed = Date.now() - started;
		expect(wakeRes.status).toBe(202);
		expect(summary.handed).toBe(1);
		expect(runner.relays).toBeGreaterThanOrEqual(2);
		expect(ticks).toBeGreaterThanOrEqual(2);
		// Must break out of the 10s quiet wait almost immediately, not after 10 seconds.
		expect(elapsed).toBeLessThan(2_000);
	});

	it("keeps the alarm of a wake that arrives during a drain's teardown", async () => {
		const ctx = new FakeDOContext();
		let releaseMaintenance: (() => void) | undefined;
		const maintenance = {
			fetch: async () => {
				if (!releaseMaintenance) await new Promise<void>((resolve) => { releaseMaintenance = resolve; });
				return new Response("ok");
			},
		};
		const runner = new TestRunnerDO(ctx as never, { MAINTENANCE: new RecordingNamespace(maintenance as never) });
		// The first drain finds nothing and is in its teardown, waiting on Maintenance.
		const draining = runner.drain();
		await new Promise((r) => setTimeout(r, 20));
		expect(releaseMaintenance).toBeDefined();

		runner.handed = 1;
		expect((await runner.fetch(new Request("http://runner/wake", { method: "POST" }))).status).toBe(202);
		releaseMaintenance!();
		await draining;
		expect(ctx.storage.alarm).not.toBeNull();
		await runner.alarm();
		expect(runner.handed).toBe(0);
	});

	it("coalesces targeted mid-turn projectSoon calls per partition", async () => {
		const ctx = new FakeDOContext();
		const seenTargets: Array<{ ownerId: string; partitionId: string } | undefined> = [];
		let releaseFirst: (() => void) | undefined;

		class TargetedRunnerDO extends TestRunnerDO {
			protected override async project(target?: { ownerId: string; partitionId: string }): Promise<number> {
				seenTargets.push(target);
				if (seenTargets.length === 1) {
					await new Promise<void>((resolve) => { releaseFirst = resolve; });
				}
				return 1;
			}
			commitTarget(ownerId: string, partitionId: string): Promise<void> {
				return this.projectSoon({ ownerId, partitionId });
			}
		}

		const runner = new TargetedRunnerDO(ctx as never, {});
		const p1 = runner.commitTarget("u_1", "p_a");
		// While p_a is projecting, two more commits land on p_a and one on p_b.
		await new Promise((r) => setTimeout(r, 10));
		void runner.commitTarget("u_1", "p_a");
		void runner.commitTarget("u_1", "p_a");
		void runner.commitTarget("u_1", "p_b");
		releaseFirst!();
		await p1;

		// First call for p_a, then one coalesced pass for p_a and one for p_b.
		expect(seenTargets).toEqual([
			{ ownerId: "u_1", partitionId: "p_a" },
			{ ownerId: "u_1", partitionId: "p_a" },
			{ ownerId: "u_1", partitionId: "p_b" },
		]);
	});
});

