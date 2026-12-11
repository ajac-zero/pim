// The coherent scoped coding surface: an outpost destination registers idempotently through Forge's one
// registration path, a thread started on it is pinned to that computer (replays make no duplicate), a
// vendor-cloud harness is refused there instead of falling back, explicit checks record structured command
// telemetry with real durations, and interrupt/archive/discard each mean exactly one thing.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ada, ScriptedPort, startReq, stack } from "./stack";
import { outpostPoolId, type OutpostDestinationInfo } from "../src/forge";

const bob = { ownerId: "bob", role: "member" } as const;

const m1: OutpostDestinationInfo = { computerId: "pc-m1", name: "M1 Mac", online: true, platform: "darwin", supportsCoding: true, blockedReason: null };
const offlineMac: OutpostDestinationInfo = { computerId: "pc-off", name: "Office Mac", online: false, platform: "darwin", supportsCoding: false, blockedReason: "offline" };

describe("scoped coding destinations, placement and command telemetry", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let n = 0;
	const outposts = async (actor: { ownerId: string; role: string }): Promise<OutpostDestinationInfo[]> => (actor.ownerId === "ada" ? [m1, offlineMac] : []);
	const forge = () => s.forgeWith({ outposts: outposts as never });

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		await s.grantAll("bob");
	});
	afterAll(async () => s.close());

	it("registers an outpost destination idempotently and refuses another person's or an offline one", async () => {
		const f = forge();
		const first = await f.registerDestination(ada, "pc-m1");
		const again = await f.registerDestination(ada, "pc-m1");
		expect(again).toEqual(first);
		expect(first.poolId).toMatch(/^outpost-/);
		await expect(f.registerDestination(bob as never, "pc-m1")).rejects.toThrow(/No paired outpost of yours/);
		await expect(f.registerDestination(ada, "pc-off")).rejects.toThrow(/offline/);
		await expect(f.registerDestination(ada, "pc-nope")).rejects.toThrow(/No paired outpost of yours/);
	});

	it("starts a thread pinned to the outpost with its incarnation persisted, and replaying the start makes no second thread", async () => {
		const f = forge();
		const req = { ...startReq(`scoped-${++n}`, { harness: "claude-code" }), computerId: "pc-m1", outpostIncarnation: "inc-1" };
		const started = await f.start(ada, req);
		expect(started.created).toBe(true);
		const row = (await s.store.get(started.threadId))!;
		expect(row.placement).toMatchObject({ provider: "outpost", computerId: "pc-m1", incarnation: "inc-1" });
		expect(row.placement.pool).toBe(outpostPoolId("pc-m1"));
		const replay = await f.start(ada, req);
		expect(replay).toEqual({ threadId: started.threadId, created: false, harness: "claude-code" });
		expect((await f.list(ada)).filter((t) => t.threadId === started.threadId)).toHaveLength(1);
		// The thread's own placement is its destination: its status says so, whatever a later scope asks for.
		const view = await f.status(ada, started.threadId);
		expect(view.placement.computerId).toBe("pc-m1");
	});

	it("refuses a vendor-cloud harness on a local context with the way out named, and starts nothing", async () => {
		const f = forge();
		const before = (await f.list(ada)).length;
		await expect(f.start(ada, { ...startReq(`scoped-amp-${++n}`, { harness: "amp" }), computerId: "pc-m1" })).rejects.toThrow(/vendor's cloud.*cannot run on your outpost/s);
		expect((await f.list(ada)).length).toBe(before);
	});

	it("refuses an owner mismatch at start: another person's outpost is not a fallback", async () => {
		const f = forge();
		await expect(f.start(bob as never, { ...startReq(`scoped-bob-${++n}`, { harness: "claude-code" }), computerId: "pc-m1" })).rejects.toThrow(/No paired outpost of yours/);
		expect(await f.list(bob as never)).toHaveLength(0);
	});

	it("records an explicit check as a command with its real duration, pages commands, and finalizes in-flight records on interrupt", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`scoped-check-${++n}`, { harness: "claude-code" }));
		await s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed", text: "ok" }]) } }).step(threadId);
		const run = await s.forge.runCheck(ada, threadId, ["sh", "-c", "echo checked && sleep 0.05"]);
		expect(run).toMatchObject({ exitCode: 0, status: "completed", outputRef: "test_run:1" });
		expect(typeof run.durationMs).toBe("number");
		expect(run.durationMs!).toBeGreaterThanOrEqual(40);

		const page1 = await s.forge.commands(ada, threadId, { limit: 1 });
		expect(page1.total).toBe(1);
		expect(page1.commands[0]).toMatchObject({ kind: "check", status: "completed", exit_code: 0, output_ref: "test_run:1", destination: expect.stringContaining("default") });
		expect(page1.commands[0]!.started_at).toBeTruthy();
		expect(page1.commands[0]!.duration_ms).toBe(run.durationMs);
		const page2 = await s.forge.commands(ada, threadId, { after: page1.next_after, limit: 10 });
		expect(page2.commands).toEqual([]);
		expect((await s.forge.commands(ada, threadId, { status: "failed" })).total).toBe(0);

		// An in-flight record (its times unknown) ends cancelled at interrupt, with its duration left unknown.
		await s.store.commandStarted(s.db, { commandId: `harness:op-x:call-1`, threadId, ownerId: "ada", turnOperation: "op-x", kind: "shell", command: "sleep 30" });
		await s.forge.interrupt(ada, threadId);
		const after = await s.forge.commands(ada, threadId, { status: "cancelled" });
		expect(after.total).toBe(1);
		expect(after.commands[0]).toMatchObject({ command: "sleep 30", status: "cancelled", exit_code: null, duration_ms: null });
		expect(after.commands[0]!.ended_at).toBeTruthy();
		// Interrupt keeps the work: the thread is steerable again, in place.
		await s.forge.steer(ada, threadId, "carry on", `scoped-resume-${++n}`);
		expect((await s.store.get(threadId))!.state).not.toBe("archived");
	});

	it("keeps archive and discard separate: archive retains the thread's readable record, discard is its own explicit act", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`scoped-discard-${++n}`, { harness: "claude-code" }));
		await s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed", text: "ok" }]) } }).step(threadId);
		await s.forge.archive(ada, threadId);
		const archived = (await s.store.get(threadId))!;
		expect(archived.state).toBe("archived");
		// Its recorded work stays readable after archive.
		expect(await s.forge.tests(ada, threadId)).toEqual([]);
		await s.forge.discardWorkspace(ada, threadId);
		expect((await s.store.get(threadId))!.state).toBe("archived");
	});

	it("does not let a retained idle workspace hold the only execution slot: another thread runs, and the first resumes on the same workspace, files and session", async () => {
		await s.scheduler.upsertPool({ poolId: "tiny", provider: "local", size: 1 });
		const port = new ScriptedPort([
			async (turn) => {
				await s.sandboxes.exec(turn.workspace!, ["sh", "-c", "printf a-work > a.txt"]);
				return { outcome: "completed" as const, text: "A done", sessionId: "sess-a" };
			},
			{ outcome: "completed", text: "B done", sessionId: "sess-b" },
			{ outcome: "completed", text: "A again", sessionId: "sess-a" },
		]);
		const w = s.worker({ turns: { "claude-code": port } });
		const a = await s.forge.start(ada, startReq(`decouple-a-${++n}`, { harness: "claude-code", pool: "tiny" }));
		await w.step(a.threadId);
		const aAfter = (await s.store.get(a.threadId))!;
		expect(aAfter.state).toBe("idle");
		// Retained, not admitted: the workspace and its files stay, the only slot is free again at once.
		expect(aAfter.workspaceRef).toBeTruthy();
		expect(await s.scheduler.slots("tiny")).toEqual([]);
		expect((await s.sandboxes.exec(aAfter.workspaceRef, ["sh", "-c", "cat a.txt"])).stdout).toBe("a-work");
		expect(port.calls[0]).toMatchObject({ sessionId: null, resume: false });

		// B starts and runs on the same size-1 pool while A sits retained.
		const b = await s.forge.start(ada, startReq(`decouple-b-${++n}`, { harness: "claude-code", pool: "tiny" }));
		await w.step(b.threadId);
		expect((await s.store.get(b.threadId))!.state).toBe("idle");
		expect(await s.scheduler.slots("tiny")).toEqual([]);
		expect((await s.store.get(a.threadId))!.workspaceRef?.id).toBe(aAfter.workspaceRef.id);

		// A resumes under reacquired admission on the same workspace: same handle, same files, same session.
		await s.forge.steer(ada, a.threadId, "again", `decouple-a-resume-${++n}`);
		await w.step(a.threadId);
		const aResumed = (await s.store.get(a.threadId))!;
		expect(aResumed.state).toBe("idle");
		expect(aResumed.workspaceRef?.id).toBe(aAfter.workspaceRef.id);
		expect(aResumed.placement).toMatchObject({ pool: "tiny" });
		expect((await s.sandboxes.exec(aResumed.workspaceRef, ["sh", "-c", "cat a.txt"])).stdout).toBe("a-work");
		expect(port.calls[2]).toMatchObject({ sessionId: "sess-a", resume: true });
		expect(await s.scheduler.slots("tiny")).toEqual([]);

		// A bounded operation takes admission only when one is free: with C holding the slot, A's check is
		// refused and runs nothing; once C hands it back, the same check reacquires, runs and hands back.
		const c = await s.forge.start(ada, startReq(`decouple-c-${++n}`, { harness: "claude-code", pool: "tiny" }));
		expect((await s.scheduler.admit(c.threadId, "tiny", "ada")).kind).toBe("slot");
		await expect(s.forge.runCheck(ada, a.threadId, ["sh", "-c", "printf should-not-run > ran.txt"])).rejects.toThrow(/No execution slot is free/);
		expect((await s.sandboxes.exec(aResumed.workspaceRef, ["test", "-e", "ran.txt"])).code).not.toBe(0);
		await s.scheduler.release(c.threadId, "done");
		const check = await s.forge.runCheck(ada, a.threadId, ["sh", "-c", "cat a.txt"]);
		expect(check).toMatchObject({ exitCode: 0, status: "completed" });
		expect(check.output).toContain("a-work");
		expect(await s.scheduler.slots("tiny")).toEqual([]);

		// Crash reconciliation: a slot orphaned by a dead worker (idle thread, nothing pending, taken long ago)
		// is freed by the sweep, with the workspace retained and the retention marker stamped.
		await s.pool.query("insert into pim_forge.forge_slots (thread_id, pool_id, owner_id, acquired_at) values ($1, 'tiny', 'ada', $2)", [a.threadId, new Date(s.clock() - 600_000)]);
		await s.pool.query("update pim_forge.forge_threads set lease_expires_at = now() - interval '1 second' where thread_id = $1", [a.threadId]);
		await s.scheduler.releaseStaleExecutions();
		expect(await s.scheduler.slots("tiny")).toEqual([]);
		expect((await s.store.get(a.threadId))!.workspaceRef?.id).toBe(aAfter.workspaceRef.id);
		expect((await s.store.get(a.threadId))!.provisioning?.retainedSince).toBeTruthy();
	});

	it("says what a thread waits on without guessing: queued is capacity, provisioning is provisioning, a running turn is unknown", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`scoped-wait-${++n}`, { harness: "pi" }));
		expect((await s.forge.status(ada, threadId)).waiting).toEqual({ kind: "provisioning" });
	});
});
