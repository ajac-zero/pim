import { describe, expect, it } from "vitest";
import { RunnerDO } from "../src/do/runner.ts";
import { FakeDOContext, RecordingNamespace, RecordingStub } from "./support/fakes.ts";

class TestRunnerDO extends RunnerDO {
	projected = 0;
	handed = 0;
	relayQueue: Array<{ handed: number; pending: boolean }> = [];
	settleQueue: boolean[] = [];
	runnerSteps = 0;

	protected override async project(): Promise<number> {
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
		return true;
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

	it("answers /wake with the drain summary", async () => {
		const ctx = new FakeDOContext();
		const runner = new TestRunnerDO(ctx as never, {});
		const res = await runner.fetch(new Request("http://runner/wake", { method: "POST" }));
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ ok: true, projected: 0, handed: 0, moreWork: false });
	});
});
