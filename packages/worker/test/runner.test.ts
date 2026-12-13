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

	it("answers /wake with the drain summary", async () => {
		const ctx = new FakeDOContext();
		const runner = new TestRunnerDO(ctx as never, {});
		const res = await runner.fetch(new Request("http://runner/wake", { method: "POST" }));
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ ok: true, projected: 0, handed: 0, moreWork: false });
	});
});
