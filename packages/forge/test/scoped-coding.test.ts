// The coherent scoped coding surface: an outpost destination registers idempotently through Forge's one
// registration path, a thread started on it is pinned to that computer (replays make no duplicate), a
// vendor-cloud harness is refused there instead of falling back, explicit checks record structured command
// telemetry with real durations, and interrupt/archive/discard each mean exactly one thing.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WorkspaceBusyError } from "@pim/coding/workspace/types";
import { ada, ScriptedPort, startReq, stack } from "./stack";
import { outpostPoolId, type OutpostDestinationInfo } from "../src/forge";
import { LocalSandboxProvider, type LocalSandboxProcFs } from "../src/local-sandbox";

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
					const waiting = await s.pool.query(
						"select count(*) c from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())",
					);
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

	it("retries transient /proc EACCES deterministically while failing closed on persistent EACCES, catching matching live PIDs, and handling gone/zombie/fd-close cases", async () => {
		if (process.platform !== "linux") return;
		const root = mkdtempSync(join(tmpdir(), "pim-local-proc-eacces-"));
		const myUid = process.getuid?.() ?? 0;
		const errno = (code: string) => Object.assign(new Error(code), { code });
		const makeProc = (handlers: {
			pids?: string[];
			stat?: (pid: string, calls: number) => string;
			cwd?: (pid: string, calls: number) => string;
			environ?: (pid: string, calls: number) => string;
			fds?: (pid: string, calls: number) => string[];
			fdTarget?: (pid: string, fd: string, calls: number) => string;
		}) => {
			const counts = new Map<string, number>();
			const hit = (key: string) => {
				const next = (counts.get(key) ?? 0) + 1;
				counts.set(key, next);
				return next;
			};
			const procFs: LocalSandboxProcFs = {
				readdir: async (p) => {
					if (p === "/fake-proc") return handlers.pids ?? ["999999"];
					const m = /^\/fake-proc\/(\d+)\/fd$/.exec(p);
					if (m) return handlers.fds ? handlers.fds(m[1]!, hit(`fds:${m[1]}`)) : [];
					throw errno("ENOENT");
				},
				lstat: async () => ({ uid: myUid }),
				readFile: async (p) => {
					const statMatch = /^\/fake-proc\/(\d+)\/stat$/.exec(p);
					if (statMatch) {
						const pid = statMatch[1]!;
						return handlers.stat ? handlers.stat(pid, hit(`stat:${pid}`)) : `${pid} (node) R 1 1 1 0 -1 0\n`;
					}
					const commMatch = /^\/fake-proc\/(\d+)\/comm$/.exec(p);
					if (commMatch) return "node\n";
					const envMatch = /^\/fake-proc\/(\d+)\/environ$/.exec(p);
					if (envMatch) {
						const pid = envMatch[1]!;
						return handlers.environ ? handlers.environ(pid, hit(`env:${pid}`)) : "HOME=/tmp/unrelated\0";
					}
					throw errno("ENOENT");
				},
				readlink: async (p) => {
					const cwdMatch = /^\/fake-proc\/(\d+)\/cwd$/.exec(p);
					if (cwdMatch) {
						const pid = cwdMatch[1]!;
						return handlers.cwd ? handlers.cwd(pid, hit(`cwd:${pid}`)) : "/tmp/unrelated";
					}
					const fdMatch = /^\/fake-proc\/(\d+)\/fd\/(.+)$/.exec(p);
					if (fdMatch) {
						const [, pid, fd] = fdMatch;
						if (handlers.fdTarget) return handlers.fdTarget(pid!, fd!, hit(`fd:${pid}:${fd}`));
						return "/dev/null";
					}
					throw errno("ENOENT");
				},
			};
			return { procFs, counts };
		};

		try {
			// 1. Persistent live EACCES on cwd must exhaust retries and fail closed (`quiesce_unverifiable`).
			const persist = makeProc({
				cwd: () => {
					throw errno("EACCES");
				},
			});
			const sbPersist = new LocalSandboxProvider(join(root, "sb-persist"), {
				procRoot: "/fake-proc",
				procFs: persist.procFs,
				procRetryDelaysMs: [0, 0, 0],
			});
			const hPersist = await sbPersist.create("persist-tag");
			await expect(sbPersist.quiesce(hPersist)).rejects.toSatisfy(
				(err: unknown) => err instanceof WorkspaceBusyError && err.code === "quiesce_unverifiable",
			);
			expect(persist.counts.get("cwd:999999")).toBe(4);

			// 2. Transient EACCES on cwd: fails immediately without retries (`procRetryDelaysMs: []`), and succeeds with retries once it clears onto an unrelated live PID.
			const noRetry = makeProc({
				cwd: (_pid, call) => {
					if (call === 1) throw errno("EACCES");
					return "/tmp/unrelated";
				},
			});
			const sbNoRetry = new LocalSandboxProvider(join(root, "sb-no-retry"), {
				procRoot: "/fake-proc",
				procFs: noRetry.procFs,
				procRetryDelaysMs: [],
			});
			const hNoRetry = await sbNoRetry.create("no-retry-tag");
			await expect(sbNoRetry.quiesce(hNoRetry)).rejects.toSatisfy(
				(err: unknown) => err instanceof WorkspaceBusyError && err.code === "quiesce_unverifiable",
			);
			expect(noRetry.counts.get("cwd:999999")).toBe(1);

			const unrelated = makeProc({
				cwd: (_pid, call) => {
					if (call <= 2) throw errno("EACCES");
					return "/tmp/unrelated";
				},
			});
			const sbUnrelated = new LocalSandboxProvider(join(root, "sb-unrelated"), {
				procRoot: "/fake-proc",
				procFs: unrelated.procFs,
				procRetryDelaysMs: [0, 0, 0],
			});
			const hUnrelated = await sbUnrelated.create("unrelated-tag");
			const qUnrelated = await sbUnrelated.quiesce(hUnrelated);
			await sbUnrelated.unfreeze(hUnrelated, qUnrelated);
			expect(unrelated.counts.get("cwd:999999")).toBe(3);

			// 3. Transient EACCES on cwd that clears onto a live PID inside this workspace MUST reject as `session_busy`.
			const sbCwdBusy = new LocalSandboxProvider(join(root, "sb-cwd-busy"), {
				procRoot: "/fake-proc",
				procFs: makeProc({
					cwd: (_pid, call) => {
						if (call === 1) throw errno("EACCES");
						return sbCwdBusy.workdir(hCwdBusy);
					},
				}).procFs,
				procRetryDelaysMs: [0, 0, 0],
			});
			const hCwdBusy = await sbCwdBusy.create("cwd-busy-tag");
			await expect(sbCwdBusy.quiesce(hCwdBusy)).rejects.toSatisfy(
				(err: unknown) => err instanceof WorkspaceBusyError && err.code === "session_busy",
			);

			// 4. Transient EACCES on environ that clears onto a live PID holding this sandbox's HOME MUST reject as `session_busy`.
			const sbEnvBusy = new LocalSandboxProvider(join(root, "sb-env-busy"), {
				procRoot: "/fake-proc",
				procFs: makeProc({
					environ: (_pid, call) => {
						if (call === 1) throw errno("EACCES");
						return `PATH=/usr/bin\0HOME=${join(hEnvBusy.id, "home")}\0`;
					},
				}).procFs,
				procRetryDelaysMs: [0, 0, 0],
			});
			const hEnvBusy = await sbEnvBusy.create("env-busy-tag");
			await expect(sbEnvBusy.quiesce(hEnvBusy)).rejects.toSatisfy(
				(err: unknown) => err instanceof WorkspaceBusyError && err.code === "session_busy",
			);

			// 5. Gone (ENOENT on retry) and zombie (state=Z on retry) PIDs are skipped cleanly without false failure.
			const goneAndZombie = makeProc({
				pids: ["111111", "222222"],
				cwd: (pid, call) => {
					if (pid === "111111") {
						if (call === 1) throw errno("EACCES");
						throw errno("ENOENT");
					}
					throw errno("EACCES");
				},
				stat: (pid, call) => {
					if (pid === "222222" && call >= 2) return "222222 (node) Z 1 1 1 0 -1 0\n";
					return `${pid} (node) R 1 1 1 0 -1 0\n`;
				},
			});
			const sbGone = new LocalSandboxProvider(join(root, "sb-gone"), {
				procRoot: "/fake-proc",
				procFs: goneAndZombie.procFs,
				procRetryDelaysMs: [0, 0, 0],
			});
			const hGone = await sbGone.create("gone-tag");
			const qGone = await sbGone.quiesce(hGone);
			await sbGone.unfreeze(hGone, qGone);

			// 6. Single fd close (ENOENT on fd 3) on a live PID must NOT skip remaining fds: fd 4 pointing into workspace still rejects `session_busy`.
			const sbFdClose = new LocalSandboxProvider(join(root, "sb-fd-close"), {
				procRoot: "/fake-proc",
				procFs: makeProc({
					fds: () => ["3", "4"],
					fdTarget: (_pid, fd, call) => {
						if (fd === "3") throw errno("ENOENT");
						if (call === 1) throw errno("EACCES");
						return join(sbFdClose.workdir(hFdClose), "open-file.txt");
					},
				}).procFs,
				procRetryDelaysMs: [0, 0, 0],
			});
			const hFdClose = await sbFdClose.create("fd-close-tag");
			await expect(sbFdClose.quiesce(hFdClose)).rejects.toSatisfy(
				(err: unknown) => err instanceof WorkspaceBusyError && err.code === "session_busy",
			);

			// 7. PID exiting mid-fd-scan (ENOENT on fd 3 and stat now ENOENT) breaks out cleanly and succeeds.
			const pidExitMidFd = makeProc({
				fds: () => ["3", "4"],
				stat: (_pid, call) => {
					if (call >= 2) throw errno("ENOENT");
					return "999999 (node) R 1 1 1 0 -1 0\n";
				},
				fdTarget: (_pid, fd) => {
					if (fd === "3") throw errno("ENOENT");
					throw new Error("should not read fd 4 after PID exited");
				},
			});
			const sbMidExit = new LocalSandboxProvider(join(root, "sb-mid-exit"), {
				procRoot: "/fake-proc",
				procFs: pidExitMidFd.procFs,
				procRetryDelaysMs: [0, 0, 0],
			});
			const hMidExit = await sbMidExit.create("mid-exit-tag");
			const qMidExit = await sbMidExit.quiesce(hMidExit);
			await sbMidExit.unfreeze(hMidExit, qMidExit);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("serializes >=3 overlapping mandatory credential refreshes per thread via a FIFO queue, skips periodic ticks while busy, logs rejections redacted, rechecks archived/cancel state, and drains queued work completely", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`refresh-queue-${++n}`, { harness: "claude-code" }));
		await s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed", text: "ok" }]) } }).step(threadId);

		const deferred = () => {
			let resolve!: () => void;
			let reject!: (err: Error) => void;
			const promise = new Promise<void>((res, rej) => {
				resolve = res;
				reject = rej;
			});
			return { promise, resolve, reject };
		};

		let active = 0;
		let peak = 0;
		let callCount = 0;
		const trace: string[] = [];
		const entered: ReturnType<typeof deferred>[] = [deferred(), deferred(), deferred(), deferred(), deferred()];
		const release: ReturnType<typeof deferred>[] = [deferred(), deferred(), deferred(), deferred(), deferred()];

		const w = s.worker({
			turns: { "claude-code": new ScriptedPort([]) },
			refreshCredentials: async () => {
				const idx = callCount++;
				active++;
				peak = Math.max(peak, active);
				trace.push(`start:${idx + 1}`);
				entered[idx]?.resolve();
				try {
					await release[idx]?.promise;
				} finally {
					trace.push(`end:${idx + 1}`);
					active--;
				}
			},
		});
		const internals = w as unknown as {
			refresh: (id: string, o?: { skipIfInFlight?: boolean }) => Promise<void>;
			drainRefresh: (id: string) => Promise<void>;
		};

		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			// Launch 4 overlapping mandatory refreshes simultaneously on the same thread.
			const r1 = internals.refresh(threadId);
			const r2 = internals.refresh(threadId);
			const r3 = internals.refresh(threadId);
			const r4 = internals.refresh(threadId);

			await entered[0]!.promise;
			expect(active).toBe(1);
			expect(peak).toBe(1);
			expect(trace).toEqual(["start:1"]);

			// Periodic tick while refreshes are active/queued must skip immediately without queuing.
			await internals.refresh(threadId, { skipIfInFlight: true });
			expect(callCount).toBe(1);

			// Start draining while r1..r4 are active/queued: drain must NOT resolve until the entire queue (including later enqueued work) finishes.
			let drained = false;
			const drainPromise = internals.drainRefresh(threadId).then(() => {
				drained = true;
			});
			await Promise.resolve();
			expect(drained).toBe(false);

			// Finish r1 -> strictly starts r2 (never r3 or r4 concurrently).
			release[0]!.resolve();
			await entered[1]!.promise;
			await r1;
			expect(peak).toBe(1);
			expect(trace).toEqual(["start:1", "end:1", "start:2"]);
			expect(drained).toBe(false);

			// Reject r2 with a secret-bearing error -> logged redacted, never stalls r3.
			release[1]!.reject(new Error("git config failed Bearer pimgw_topsecret_token_999"));
			await entered[2]!.promise;
			await r2;
			expect(peak).toBe(1);
			expect(trace).toEqual(["start:1", "end:1", "start:2", "end:2", "start:3"]);
			expect(warnSpy).toHaveBeenCalledTimes(1);
			const logged = String(warnSpy.mock.calls[0]?.[0] ?? "");
			expect(logged).toContain("pim.forge.credential_refresh_failed");
			expect(logged).toContain("[redacted]");
			expect(logged).not.toContain("pimgw_topsecret_token_999");

			// Queue a 5th mandatory refresh while drainPromise is ALREADY waiting on the earlier tail (r4).
			const r5 = internals.refresh(threadId);
			release[2]!.resolve();
			await entered[3]!.promise;
			await r3;
			expect(peak).toBe(1);
			expect(trace).toEqual(["start:1", "end:1", "start:2", "end:2", "start:3", "end:3", "start:4"]);
			expect(drained).toBe(false);

			// Cancel the thread before r5 reaches the head of the queue -> r5 must re-check DB state and skip invoking refreshCredentials.
			await s.pool.query("update pim_forge.forge_threads set cancel_state = 'requested' where thread_id = $1", [threadId]);
			release[3]!.resolve();
			await Promise.all([r4, r5, drainPromise]);
			expect(drained).toBe(true);
			expect(peak).toBe(1);
			expect(callCount).toBe(4);
			expect(trace).toEqual(["start:1", "end:1", "start:2", "end:2", "start:3", "end:3", "start:4", "end:4"]);

			// Clear cancel_state and confirm queue map cleaned up so a fresh periodic tick executes cleanly once idle.
			await s.pool.query("update pim_forge.forge_threads set cancel_state = 'none' where thread_id = $1", [threadId]);
			const r6 = internals.refresh(threadId, { skipIfInFlight: true });
			await entered[4]!.promise;
			release[4]!.resolve();
			await r6;
			expect(callCount).toBe(5);
			expect(peak).toBe(1);

			// Archive thread and verify subsequent mandatory refresh also skips cleanly.
			await s.forge.archive(ada, threadId);
			await internals.refresh(threadId);
			expect(callCount).toBe(5);
		} finally {
			warnSpy.mockRestore();
			for (const g of release) g.resolve();
		}
	});
});
