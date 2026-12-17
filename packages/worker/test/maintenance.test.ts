import { describe, expect, it } from "vitest";
import { MaintenanceDO, type MaintenancePassResult } from "../src/do/maintenance.ts";
import { FakeDOContext, RecordingNamespace, RecordingStub } from "./support/fakes.ts";

class TestMaintenanceDO extends MaintenanceDO {
	due: number | null = null;
	admitted = 2;
	passRuns = 0;
	pending: string[] = [];
	pendingFails = false;

	protected override async pass(): Promise<MaintenancePassResult> {
		this.passRuns++;
		return { admitted: this.admitted, didWork: this.admitted > 0 };
	}
	protected override nextDueAt(): Promise<number | null> {
		return Promise.resolve(this.due);
	}
	protected override async pendingOwnerIds(): Promise<string[]> {
		if (this.pendingFails) throw new Error("owners unreadable");
		return this.pending;
	}
}

describe("MaintenanceDO", () => {
	it("arms the alarm for the exact next deadline and wakes the Runner after a pass that admitted work", async () => {
		const ctx = new FakeDOContext();
		const runner = new RecordingStub();
		const runnerNs = new RecordingNamespace(runner);
		const maintenance = new TestMaintenanceDO(ctx as never, { RUNNER: runnerNs });
		const due = Date.now() + 60_000;
		maintenance.due = due;
		maintenance.pending = ["o_a"];

		const res = await maintenance.fetch(new Request("http://maintenance/wake", { method: "POST" }));
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ nextDueAt: due });
		expect(ctx.storage.alarm).toBe(due);

		await maintenance.alarm();
		expect(maintenance.passRuns).toBe(1);
		expect(runner.calls.map((call) => new URL(call.url).pathname)).toEqual(["/wake"]);
		expect(runnerNs.names).toEqual(["runner:o_a"]);
		expect(ctx.storage.alarm).toBe(due);
		const status = await maintenance.fetch(new Request("http://maintenance/status"));
		expect(await status.json()).toMatchObject({ nextDueAt: due, lastPass: { admitted: 2, didWork: true } });
	});

	it("wakes only the shards of owners with pending work after a pass, and the legacy Runner when the owners cannot be read", async () => {
		const ctx = new FakeDOContext();
		const runner = new RecordingStub();
		const runnerNs = new RecordingNamespace(runner);
		const maintenance = new TestMaintenanceDO(ctx as never, { RUNNER: runnerNs });
		maintenance.pending = ["o_a", "o_b", "o_c"];

		await maintenance.alarm();
		expect(runnerNs.names).toEqual(["runner:o_a", "runner:o_b", "runner:o_c"]);
		// Each wake names its owner, binding the shard on first wake.
		expect(runner.calls.map((call) => JSON.parse(String(call.init?.body ?? "{}")))).toEqual([{ ownerId: "o_a" }, { ownerId: "o_b" }, { ownerId: "o_c" }]);

		runner.calls.length = 0;
		runnerNs.names.length = 0;
		maintenance.pendingFails = true;
		await maintenance.alarm();
		expect(runnerNs.names).toEqual(["runner"]);

		// No pending owners: nobody is woken, even though the pass admitted work that another drain already took.
		runner.calls.length = 0;
		runnerNs.names.length = 0;
		maintenance.pendingFails = false;
		maintenance.pending = [];
		await maintenance.alarm();
		expect(runner.calls).toEqual([]);
	});

	it("holds no alarm when nothing is due, and does not wake the Runner for an empty pass", async () => {
		const ctx = new FakeDOContext();
		const runner = new RecordingStub();
		const maintenance = new TestMaintenanceDO(ctx as never, { RUNNER: new RecordingNamespace(runner) });
		maintenance.due = null;
		maintenance.admitted = 0;

		await maintenance.alarm();
		expect(ctx.storage.alarm).toBeNull();
		expect(runner.calls).toEqual([]);
	});

	it("clamps a deadline in the past so the alarm still fires in the future", async () => {
		const ctx = new FakeDOContext();
		const maintenance = new TestMaintenanceDO(ctx as never, {});
		maintenance.due = Date.now() - 60_000;
		const before = Date.now();
		await maintenance.reschedule();
		expect(ctx.storage.alarm).not.toBeNull();
		expect(ctx.storage.alarm!).toBeGreaterThanOrEqual(before + 1_000);
	});
});
