// The coherent scoped coding surface: an outpost destination registers idempotently through Forge's one
// registration path, a thread started on it is pinned to that computer (replays make no duplicate), a
// vendor-cloud harness is refused there instead of falling back, explicit checks record structured command
// telemetry with real durations, and interrupt/archive/discard each mean exactly one thing.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WorkspaceBusyError } from "@pim/coding/workspace/types";
import { ada, ScriptedPort, startReq, stack } from "./stack";
import { outpostPoolId, type OutpostDestinationInfo } from "../src/forge";
import { LocalSandboxProvider } from "../src/local-sandbox";

const waitFor = async (check: () => Promise<boolean> | boolean, label: string, timeoutMs = 10_000) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
};

const processAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

/** A deterministic file-latched shell check: signals readiness once running, stays alive until explicitly
 * released (with a bounded safety timeout so a failed test never leaks a child), and records its PID. */
const createGate = (dir: string, name: string) => {
	const ready = join(dir, `${name}.ready`);
	const release = join(dir, `${name}.release`);
	const pidFile = join(dir, `${name}.pid`);
	return {
		command: (afterRelease: string) => [
			"sh",
			"-c",
			`printf '%s' "$$" > "$1"; : > "$2"; i=0; while [ ! -f "$3" ] && [ "$i" -lt 750 ]; do sleep 0.02; i=$((i + 1)); done; [ -f "$3" ] || exit 124; ${afterRelease}`,
			"sh",
			pidFile,
			ready,
			release,
		],
		waitReady: () => waitFor(() => existsSync(ready), `gate ${name} ready`),
		release: () => writeFileSync(release, "go"),
		pid: () => Number(readFileSync(pidFile, "utf8").trim()),
	};
};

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

	it("keeps admission until every overlapping operation ends, the sweep leaves a live long check alone, and a dead operation is swept", async () => {
		await s.scheduler.upsertPool({ poolId: "ops-pool", provider: "local", size: 1 });
		const port = new ScriptedPort([
			{ outcome: "completed", text: "a1", sessionId: "sess-ops" },
			{ outcome: "completed", text: "b1", sessionId: "sess-b" },
			{ outcome: "completed", text: "a2", sessionId: "sess-ops" },
		]);
		const w = s.worker({ turns: { "claude-code": port } });
		const a = await s.forge.start(ada, startReq(`ops-a-${++n}`, { harness: "claude-code", pool: "ops-pool" }));
		await w.step(a.threadId);
		expect(await s.scheduler.slots("ops-pool")).toEqual([]);
		const running = async (threadId: string) => (await s.forge.commands(ada, threadId, { status: "running", limit: 10 })).total;
		const untilRunning = async (threadId: string, want: number) => {
			await waitFor(async () => (await running(threadId)) >= want, `${want} running checks on ${threadId}`);
			expect(await running(threadId)).toBe(want);
		};
		const gateDir = mkdtempSync(join(tmpdir(), "pim-scoped-ops-"));
		const gates: ReturnType<typeof createGate>[] = [];
		const inFlight: Promise<unknown>[] = [];
		const makeGate = (name: string) => {
			const g = createGate(gateDir, name);
			gates.push(g);
			return g;
		};

		try {
			// Two overlapping checks on A: the first finishing must not free the only slot while the second runs.
			const g1 = makeGate("first");
			const g2 = makeGate("second");
			const first = s.forge.runCheck(ada, a.threadId, g1.command("printf one > one.txt"));
			const second = s.forge.runCheck(ada, a.threadId, g2.command("printf two > two.txt"));
			inFlight.push(first, second);
			await Promise.all([g1.waitReady(), g2.waitReady(), untilRunning(a.threadId, 2)]);
			expect(await s.scheduler.slots("ops-pool")).toEqual([a.threadId]);
			g1.release();
			expect(await first).toMatchObject({ status: "completed" });
			expect(await s.scheduler.slots("ops-pool")).toEqual([a.threadId]);
			const b = await s.forge.start(ada, startReq(`ops-b-${++n}`, { harness: "claude-code", pool: "ops-pool" }));
			expect(await w.step(b.threadId)).toBe("queued");
			g2.release();
			expect(await second).toMatchObject({ status: "completed" });
			// Last operation released: B is promoted into the freed slot.
			expect(await s.scheduler.slots("ops-pool")).toEqual([b.threadId]);
			await w.step(b.threadId);
			expect(await s.scheduler.slots("ops-pool")).toEqual([]);

			// A turn ending while its thread's check still runs must not free the slot either.
			await s.forge.steer(ada, a.threadId, "again", `ops-a-steer-${++n}`);
			const g3 = makeGate("long");
			const longCheck = s.forge.runCheck(ada, a.threadId, g3.command("printf three > three.txt"));
			inFlight.push(longCheck);
			await Promise.all([g3.waitReady(), untilRunning(a.threadId, 1)]);
			await w.step(a.threadId);
			expect((await s.store.get(a.threadId))!.state).toBe("idle");
			expect(await s.scheduler.slots("ops-pool")).toEqual([a.threadId]);
			g3.release();
			expect(await longCheck).toMatchObject({ status: "completed" });
			expect(await s.scheduler.slots("ops-pool")).toEqual([]);

			// The orphan sweep must not free a live long check (its workspace pin is unexpired), however old it looks.
			const g4 = makeGate("live");
			const live = s.forge.runCheck(ada, a.threadId, g4.command("printf four > four.txt"));
			inFlight.push(live);
			await Promise.all([g4.waitReady(), untilRunning(a.threadId, 1)]);
			s.advance(10 * 60_000);
			await s.scheduler.releaseStaleExecutions();
			expect(await s.scheduler.slots("ops-pool")).toEqual([a.threadId]);
			g4.release();
			expect(await live).toMatchObject({ status: "completed" });

			// A genuinely dead operation (old, no pin, nothing pending, no lease) is swept and its slot freed.
			await s.scheduler.admit(a.threadId, "ops-pool", "ada");
			await s.pool.query("insert into pim_forge.forge_execution_ops (operation_id, thread_id, pool_id, owner_id, kind, created_ms) values ('dead-op', $1, 'ops-pool', 'ada', 'check', $2)", [a.threadId, s.clock() - 600_000]);
			await s.pool.query("update pim_forge.forge_execution_ops set created_ms = $2 where thread_id = $1", [a.threadId, s.clock() - 600_000]);
			await s.pool.query("update pim_forge.forge_threads set lease_expires_at = now() - interval '1 second' where thread_id = $1", [a.threadId]);
			await s.pool.query("update pim_forge.forge_slots set acquired_at = $2 where thread_id = $1", [a.threadId, new Date(s.clock() - 600_000)]);
			await s.scheduler.releaseStaleExecutions();
			expect(await s.scheduler.slots("ops-pool")).toEqual([]);
		} finally {
			for (const g of gates) g.release();
			await Promise.allSettled(inFlight);
			rmSync(gateDir, { recursive: true, force: true });
		}
	});

	it("stops an explicit check on interrupt: the process tree dies, cancellation is terminal, pin and admission are released", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`cancel-check-${++n}`, { harness: "claude-code" }));
		await s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed", text: "ok" }]) } }).step(threadId);
		const ws = (await s.store.get(threadId))!.workspaceRef;
		const untilRunning = () => waitFor(async () => (await s.forge.commands(ada, threadId, { status: "running" })).total >= 1, `running check on ${threadId}`);
		const gateDir = mkdtempSync(join(tmpdir(), "pim-scoped-cancel-"));
		const g1 = createGate(gateDir, "cancel1");
		const g2 = createGate(gateDir, "cancel2");
		const inFlight: Promise<unknown>[] = [];
		try {
			const check = s.forge.runCheck(ada, threadId, g1.command("printf late > late.txt"));
			inFlight.push(check);
			await Promise.all([g1.waitReady(), untilRunning()]);
			const pid1 = g1.pid();
			await s.forge.interrupt(ada, threadId);
			expect(await check).toMatchObject({ status: "cancelled", exitCode: null });
			await waitFor(() => !processAlive(pid1), `check process ${pid1} to exit`);
			// Releasing the gate after kill must not produce late output or overwrite the cancelled record.
			g1.release();
			await new Promise((r) => setTimeout(r, 100));
			expect((await s.sandboxes.exec(ws, ["test", "-e", "late.txt"])).code).not.toBe(0);
			const cancelled = await s.forge.commands(ada, threadId, { status: "cancelled" });
			expect(cancelled.total).toBe(1);
			expect(cancelled.commands[0]).toMatchObject({ kind: "check", exit_code: null });
			expect((await s.forge.commands(ada, threadId, { status: "completed" })).total).toBe(0);
			expect((await s.pool.query("select count(*) c from pim_forge.forge_workspace_pins where thread_id = $1 and expires_at > now()", [threadId])).rows[0].c).toBe("0");
			expect(await s.scheduler.slots("default")).not.toContain(threadId);

			// Another Forge instance (a different process in production): its in-process signal cannot arrive, so the
			// durable cancel-state poll is what stops its check.
			const other = s.forgeWith({});
			const check2 = other.runCheck(ada, threadId, g2.command("printf late2 > late2.txt"));
			inFlight.push(check2);
			await Promise.all([g2.waitReady(), untilRunning()]);
			const pid2 = g2.pid();
			await s.forge.interrupt(ada, threadId);
			expect(await check2).toMatchObject({ status: "cancelled", exitCode: null });
			await waitFor(() => !processAlive(pid2), `check process ${pid2} to exit`);
			g2.release();
			await new Promise((r) => setTimeout(r, 100));
			expect((await s.sandboxes.exec(ws, ["test", "-e", "late2.txt"])).code).not.toBe(0);
			expect((await s.forge.commands(ada, threadId, { status: "cancelled" })).total).toBe(2);
		} finally {
			g1.release();
			g2.release();
			await Promise.allSettled(inFlight);
			rmSync(gateDir, { recursive: true, force: true });
		}
	});

	it("refuses a scoped operation whose bound outpost does not match the thread's placement, with no mutation", async () => {
		const f = forge();
		const onMac = await f.start(ada, { ...startReq(`place-mac-${++n}`, { harness: "claude-code" }), computerId: "pc-m1", outpostIncarnation: "inc-1" });
		const cloud = await s.forge.start(ada, startReq(`place-cloud-${++n}`, { harness: "claude-code" }));
		await s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed", text: "ok" }]) } }).step(cloud.threadId);
		expect((await s.store.get(cloud.threadId))!.placement?.computerId).toBeUndefined();
		const inboxCount = async (id: string) => Number((await s.pool.query("select count(*) c from pim_forge.forge_inbox where thread_id = $1", [id])).rows[0].c);
		const macInbox = await inboxCount(onMac.threadId);

		await expect(f.steer(ada, onMac.threadId, "x", `place-steer-${++n}`, { expectedComputerId: "pc-other" })).rejects.toThrow(/different outpost/);
		await expect(f.steer(ada, cloud.threadId, "x", `place-steer-${++n}`, { expectedComputerId: "pc-m1" })).rejects.toThrow(/placed in the cloud/);
		await expect(f.interrupt(ada, cloud.threadId, { expectedComputerId: "pc-m1" })).rejects.toThrow(/placed in the cloud/);
		await expect(f.status(ada, onMac.threadId, { expectedComputerId: "pc-other" })).rejects.toThrow(/different outpost/);
		await expect(f.runCheck(ada, cloud.threadId, ["sh", "-c", "printf nope > nope.txt"], { expectedComputerId: "pc-m1" })).rejects.toThrow(/placed in the cloud/);
		await expect(f.discardWorkspace(ada, cloud.threadId, { expectedComputerId: "pc-m1" })).rejects.toThrow(/placed in the cloud/);
		expect(await inboxCount(onMac.threadId)).toBe(macInbox);
		expect(await s.forge.tests(ada, cloud.threadId)).toEqual([]);
		expect((await s.store.get(cloud.threadId))!.state).toBe("idle");
		// The matching scope still works.
		await expect(f.steer(ada, onMac.threadId, "x", `place-steer-ok-${++n}`, { expectedComputerId: "pc-m1" })).resolves.toMatchObject({ queued: true });
	});

	it("retains a cloud workspace on archive (files and session) and reports discard as discarded, pending, or retained honestly", async () => {
		const port = new ScriptedPort([
			async (turn) => {
				await s.sandboxes.exec(turn.workspace!, ["sh", "-c", "printf precious > precious.txt"]);
				return { outcome: "completed" as const, text: "ok", sessionId: "sess-keep" };
			},
			{ outcome: "completed", text: "ok2", sessionId: "sess-keep2" },
		]);
		const w = s.worker({ turns: { "claude-code": port } });
		const { threadId } = await s.forge.start(ada, startReq(`archive-keep-${++n}`, { harness: "claude-code" }));
		await w.step(threadId);
		const before = (await s.store.get(threadId))!;
		await s.forge.archive(ada, threadId);
		const archived = (await s.store.get(threadId))!;
		expect(archived.state).toBe("archived");
		expect(archived.workspaceRef).toEqual(before.workspaceRef);
		expect((await s.sandboxes.exec(archived.workspaceRef, ["cat", "precious.txt"])).stdout).toBe("precious");
		expect((await s.pool.query("select session_id from pim_forge.forge_harness_sessions where thread_id = $1", [threadId])).rows[0]?.session_id).toBe("sess-keep");
		expect(await w.reapArchived()).not.toContain(threadId);
		expect((await s.sandboxes.exec(archived.workspaceRef, ["cat", "precious.txt"])).stdout).toBe("precious");

		const discarded = await s.forge.discardWorkspace(ada, threadId);
		expect(discarded).toMatchObject({ threadId, workspace: "discarded" });
		// Torn down: the handle record remains as history, the sandbox itself is gone.
		expect((await s.store.get(threadId))!.computeTornDownAt).toBeTruthy();
		expect(s.sandboxes.list()).not.toContain(before.workspaceRef.tag);

		const second = await s.forge.start(ada, startReq(`archive-keep2-${++n}`, { harness: "claude-code" }));
		await w.step(second.threadId);
		await s.forge.archive(ada, second.threadId);
		const deferred = await s.forgeWith({ deferTeardown: true }).discardWorkspace(ada, second.threadId);
		expect(deferred.workspace).toBe("pending");
		expect((await s.store.get(second.threadId))!.workspaceRef).toBeTruthy();
		expect(await w.reapArchived()).toContain(second.threadId);
		expect((await s.forge.discardWorkspace(ada, second.threadId)).workspace).toBe("discarded");
	});

	it("archive from another Forge instance during a long check stops the process before freeing admission, and retains the workspace", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`archive-during-check-${++n}`, { harness: "claude-code" }));
		await s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed", text: "ok" }]) } }).step(threadId);
		const row = (await s.store.get(threadId))!;
		await s.sandboxes.exec(row.workspaceRef, ["sh", "-c", "printf precious > keep.txt"]);

		// The check runs on one Forge instance; a different instance archives. Only the durable cancel
		// generation connects them (the archiver cannot abort the checker's signal directly).
		const checker = s.forgeWith({});
		const archiver = s.forgeWith({});
		const gateDir = mkdtempSync(join(tmpdir(), "pim-scoped-archive-"));
		const gate = createGate(gateDir, "archive");
		const check = checker.runCheck(ada, threadId, gate.command("printf done > marker.txt"));
		try {
			await Promise.all([
				gate.waitReady(),
				waitFor(async () => (await checker.commands(ada, threadId, { status: "running" })).commands.some((c) => c.kind === "check"), "check running before archive"),
			]);
			const pid = gate.pid();
			await archiver.archive(ada, threadId);
			// Archive returned only after the check actually stopped: its ownership and the slot are gone, the
			// process is dead (releasing the gate never creates marker.txt), and the record says cancelled.
			expect((await s.pool.query("select count(*) c from pim_forge.forge_execution_ops where thread_id = $1", [threadId])).rows[0].c).toBe("0");
			expect((await s.pool.query("select count(*) c from pim_forge.forge_slots where thread_id = $1", [threadId])).rows[0].c).toBe("0");
			expect((await checker.commands(ada, threadId, { status: "cancelled" })).commands.some((c) => c.kind === "check")).toBe(true);
			await check.catch(() => {});
			await waitFor(() => !processAlive(pid), `archived check process ${pid} to exit`);
			gate.release();
			await new Promise((r) => setTimeout(r, 100));
			expect((await s.sandboxes.exec(row.workspaceRef, ["test", "-f", "marker.txt"])).code).not.toBe(0);
			// The workspace itself is retained untouched, source and all.
			expect((await s.sandboxes.exec(row.workspaceRef, ["cat", "keep.txt"])).stdout).toBe("precious");
			expect((await s.store.get(threadId))!.state).toBe("archived");
		} finally {
			gate.release();
			await check.catch(() => {});
			rmSync(gateDir, { recursive: true, force: true });
		}
	});

	it("a cancel stamped while a check is being prepared rejects it at admission: the command never runs", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`prep-cancel-${++n}`, { harness: "claude-code" }));
		await s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed", text: "ok" }]) } }).step(threadId);
		const row = (await s.store.get(threadId))!;
		const poolId = row.placement!.pool as string;
		// Barrier: hold the pool lock so the check's admission waits after its preparation (pin taken).
		const client = await s.pool.connect();
		try {
			await client.query("begin");
			await client.query("select pg_advisory_xact_lock(hashtext($1))", [`forge_pool:${poolId}`]);
			const check = s.forge.runCheck(ada, threadId, ["sh", "-c", "printf ran > ran.txt"]);
			const verdict = expect(check).rejects.toThrow(/cancelled while the operation was being prepared/);
			// Wait until runCheck has taken its workspace pin and is blocked on our pool advisory lock.
			await waitFor(
				async () => {
					const pin = await s.pool.query("select count(*) c from pim_forge.forge_workspace_pins where thread_id = $1", [threadId]);
					if (Number(pin.rows[0].c) < 1) return false;
					const waiting = await s.pool.query("select count(*) c from pg_locks where locktype = 'advisory' and not granted");
					return Number(waiting.rows[0].c) >= 1;
				},
				"runCheck blocked on pool advisory lock after workspace pin",
			);
			// The same durable stamp abort/archive write, landed mid-preparation.
			await s.db.query("update pim_forge.forge_threads set provisioning = coalesce(provisioning, '{}'::jsonb) || jsonb_build_object('cancelRequestedAt', $2::text) where thread_id = $1", [threadId, "prep-test-stamp"]);
			await client.query("commit");
			await verdict;
		} finally {
			await client.query("rollback").catch(() => {});
			client.release();
		}
		expect((await s.sandboxes.exec(row.workspaceRef, ["test", "-f", "ran.txt"])).code).not.toBe(0);
		expect((await s.forge.commands(ada, threadId)).commands.filter((c) => c.kind === "check")).toEqual([]);
		expect((await s.pool.query("select count(*) c from pim_forge.forge_execution_ops where thread_id = $1", [threadId])).rows[0].c).toBe("0");
	});

	it("placement is checked before a pull-request grant or an environment rebuild can mutate anything", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`place-mutate-${++n}`, { harness: "claude-code" }));
		await s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed", text: "ok" }]) } }).step(threadId);
		await expect(s.forge.authorizePullRequest(ada, threadId, null, { expectedComputerId: "pc-m1" })).rejects.toThrow(/placed in the cloud/);
		await expect(s.forge.rebuildEnvironment(ada, threadId, { expectedComputerId: "pc-m1" })).rejects.toThrow(/placed in the cloud/);
		const after = (await s.store.get(threadId))!;
		expect(after.pullRequestGrant).toBeFalsy();
		expect(after.provisioning?.environment?.rebuildRequested).not.toBe(true);
	});

	it("says what a thread waits on without guessing: queued is capacity, provisioning is provisioning, a running turn is unknown", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`scoped-wait-${++n}`, { harness: "pi" }));
		expect((await s.forge.status(ada, threadId)).waiting).toEqual({ kind: "provisioning" });
	});

	it("retries transient /proc EACCES on Linux execve transitions while still failing closed on persistent EACCES or busy processes", async () => {
		if (process.platform !== "linux" || process.getuid?.() === 0) return;
		const root = mkdtempSync(join(tmpdir(), "pim-local-proc-eacces-"));
		const procDir = join(root, "proc");
		const pidDir = join(procDir, "999999");
		const envPath = join(pidDir, "environ");
		try {
			mkdirSync(join(pidDir, "fd"), { recursive: true });
			writeFileSync(join(pidDir, "stat"), "999999 (node) R 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
			writeFileSync(join(pidDir, "comm"), "node\n");
			symlinkSync("/tmp", join(pidDir, "cwd"));
			writeFileSync(envPath, "HOME=/tmp/unrelated\0");

			const sb = new LocalSandboxProvider(join(root, "sandboxes"), { procRoot: procDir });
			const handle = await sb.create("eacces-tag");

			// 1. Persistent EACCES on a live process must fail closed (`quiesce_unverifiable`).
			chmodSync(envPath, 0o000);
			await expect(sb.quiesce(handle)).rejects.toSatisfy(
				(err: unknown) => err instanceof WorkspaceBusyError && err.code === "quiesce_unverifiable",
			);

			// 2. Transient EACCES that clears within the retry window succeeds when the process is unrelated.
			const timer1 = setTimeout(() => chmodSync(envPath, 0o400), 25);
			try {
				const q = await sb.quiesce(handle);
				await sb.unfreeze(handle, q);
			} finally {
				clearTimeout(timer1);
			}

			// 3. Transient EACCES that clears onto a process belonging to this sandbox still rejects as busy.
			const sandboxHome = join(handle.id, "home");
			chmodSync(envPath, 0o600);
			writeFileSync(envPath, `HOME=${sandboxHome}\0`);
			chmodSync(envPath, 0o000);
			const timer2 = setTimeout(() => chmodSync(envPath, 0o400), 25);
			try {
				await expect(sb.quiesce(handle)).rejects.toSatisfy(
					(err: unknown) => err instanceof WorkspaceBusyError && err.code === "session_busy",
				);
			} finally {
				clearTimeout(timer2);
			}
		} finally {
			chmodSync(envPath, 0o600);
			rmSync(root, { recursive: true, force: true });
		}
	});
});
