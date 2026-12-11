import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OutpostWorkspaceProvider, type OutpostTransport } from "@pim/coding/workspace/outpost";
import { CodingWorkspaceEngine, CodingWorkspaceError } from "../../../services/computer/pim-computer.ts";
import { RoutingComputeProvider, type ComputeProvider } from "../src/compute";
import { WorkspaceAgentComputeProvider } from "../src/workspace-agent";
import { execFileSync } from "node:child_process";
import { ada, ScriptedPort, stack, startReq } from "./stack";

/** The engine behind the provider's transport, in-process: the same calls the device's Link answers. */
const engineTransport = (engine: CodingWorkspaceEngine): OutpostTransport => ({
	call: async <T>(op: string, args: Record<string, unknown>): Promise<T> => {
		const result = (await (async (): Promise<unknown> => {
			const sessionId = String(args.sessionId ?? "");
			const rel = String(args.path ?? "");
			const token = typeof args.quiesceToken === "string" ? args.quiesceToken : undefined;
			const instanceId = typeof args.instanceId === "string" ? args.instanceId : undefined;
			switch (op) {
				case "coding_ws_create":
					return engine.create(sessionId);
				case "coding_ws_list_sessions":
					return engine.listSessions();
				case "coding_ws_stat":
					return engine.stat(sessionId, rel, token);
				case "coding_ws_list":
					return engine.list(sessionId, rel, token);
				case "coding_ws_read":
					return engine.read(sessionId, rel, Number(args.offset ?? 0), Number(args.length ?? 0), token);
				case "coding_ws_write":
					return engine.write(sessionId, rel, Number(args.offset ?? 0), String(args.data ?? ""), { truncate: args.truncate === true, ...(typeof args.mode === "number" ? { mode: args.mode } : {}), token });
				case "coding_ws_remove":
					return engine.remove(sessionId, rel, token);
				case "coding_ws_quiesce":
					return engine.quiesce(sessionId);
				case "coding_ws_unfreeze":
					return engine.unfreeze(sessionId, String(args.quiesceToken ?? ""), instanceId);
				case "coding_ws_destroy":
					return engine.destroy(sessionId, { force: args.force === true, safe: args.safe === true, token, instanceId });
				default:
					throw new CodingWorkspaceError("ENOSYS", "Update pim-computer");
			}
		})()) as T;
		return result;
	},
	openExec: (input, onEvent) => engine.openExec(input, onEvent),
});

describe("an executed Outpost thread's retained workspace", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let engine: CodingWorkspaceEngine;
	let baseDir: string;
	let routing: RoutingComputeProvider;
	let bareRepo: string;

	beforeAll(async () => {
		s = await stack();
		await s.grantAll();
		baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "pim-outpost-lifecycle-"));
		engine = new CodingWorkspaceEngine({ baseDir });
		routing = new RoutingComputeProvider([], (providerId) => {
			if (!providerId.startsWith("outpost:")) return null;
			const rest = providerId.slice("outpost:".length);
			const at = rest.indexOf(":");
			if (at <= 0) return null;
			return new WorkspaceAgentComputeProvider(new OutpostWorkspaceProvider({ transport: engineTransport(engine), id: providerId }));
		});
		await s.scheduler.upsertPool({ poolId: "outpost-ada-pc", provider: "outpost", size: 1, ownerId: "ada", computerId: "pc1" });
		// A local bare repository for the checkout to clone from, as the stack's own git host serves.
		const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });
		bareRepo = path.join(baseDir, "app.git");
		git(baseDir, "init", "--bare", "-b", "main", bareRepo);
		const seed = path.join(baseDir, "seed");
		await fs.mkdir(seed);
		git(seed, "init", "-b", "main");
		await fs.writeFile(path.join(seed, "README.md"), "hello\n");
		git(seed, "add", ".");
		git(seed, "commit", "-m", "init");
		git(seed, "push", bareRepo, "main");
	});
	afterAll(async () => {
		engine.close();
		await s.close();
		await fs.rm(baseDir, { recursive: true, force: true });
	});

	const workerWith = (port: ScriptedPort) =>
		s.worker({
			// No fixed repo directory: the outpost workspace names its own (the stack's "." is the local sandbox's checkout root).
			repoDir: undefined,
			turns: { "claude-code": port },
			// The assembly's checkout step, against the routed compute: clone into the workspace's repo directory through the device.
			prepareWorkspace: async (_thread, handle) => {
				const r = await routing.exec(handle, ["git", "clone", "-q", bareRepo, "repo"], { cwd: "/workspace", timeoutMs: 60_000 });
				if (r.code !== 0) throw new Error(`clone failed: ${r.stderr.slice(-300)}`);
			},
			compute: routing,
			computeForThread: (t) => {
				const placed = t.placement?.computerId ? routing.resolve(`outpost:${t.ownerId}:${String(t.placement.computerId)}`) : null;
				if (t.placement?.computerId && !placed) throw new Error("no outpost compute for this thread");
				return placed ?? (s.sandboxes as unknown as ComputeProvider);
			},
			computeForHandle: (h) => routing.resolve(h.provider),
		});
	// As in production assembly: no fixed repo directory, so each workspace names its own.
	const forge = () => s.forgeWith({ compute: routing, repoDir: undefined });
	const autosaves = async (threadId: string) => Number((await s.pool.query("select count(*) c from pim_forge.forge_autosaves where thread_id = $1", [threadId])).rows[0]!.c);
	const openStretch = async (threadId: string) => Number((await s.pool.query("select count(*) c from pim_forge.forge_compute_usage where thread_id = $1 and ended_at is null", [threadId])).rows[0]!.c);
	const usageRows = async (threadId: string) => (await s.pool.query("select reason, ended_at is not null as ended from pim_forge.forge_compute_usage where thread_id = $1 order by id", [threadId])).rows;
	const sessionIds = async () => (await engine.listSessions()).map((x) => x.sessionId);

	it("runs on the person's outpost with no hosted slot or compute quota, stays backed up and resumable, and deletes files only on discard", async () => {
		const port = new ScriptedPort([
			async (turn) => {
				await routing.exec(turn.workspace!, ["sh", "-c", "printf work > work.txt"], { cwd: "/workspace/repo" });
				return { outcome: "completed", text: "did work" };
			},
			{ outcome: "completed", text: "spoof thread" },
			{ outcome: "completed", text: "second thread" },
			{ outcome: "completed", text: "again" },
		]);
		const w = workerWith(port);
		const f = forge();

		// An ordinary completed thread on the person's outpost pool: placement pinned at start, checkout and turn execs ran there.
		const { threadId } = await f.start(ada, startReq("oop-1", { harness: "claude-code", pool: "outpost-ada-pc" }));
		expect((await s.store.get(threadId))!.placement).toMatchObject({ pool: "outpost-ada-pc", provider: "outpost", computerId: "pc1" });
		await w.step(threadId);
		const afterTurn = (await s.store.get(threadId))!;
		expect(afterTurn.state, afterTurn.stateDetail ?? "").toBe("idle");
		expect(afterTurn.workspaceRef?.provider).toBe(`outpost:ada:${"pc1"}`);
		// Periodic keepWork backup at turn end is the guarantee that covers this case: durable before any teardown is attempted.
		expect(await autosaves(threadId)).toBeGreaterThan(0);
		expect(await engine.listSessions()).toHaveLength(1);
		const sessionId = (await engine.listSessions())[0]!.sessionId;
		expect(Buffer.from((await engine.read(sessionId, "repo/work.txt", 0, 4)).data, "base64").toString()).toBe("work");

		// No hosted capacity was ever taken: the outpost pool row in forge_slots and forge_compute_usage stays empty for this thread.
		expect(await s.scheduler.slots("outpost-ada-pc")).not.toContain(threadId);
		expect(await usageRows(threadId)).toEqual([]);

		// Idle reap never touches it: there is no slot to give back and no teardown is attempted against the person's files.
		s.advance(121_000);
		expect(await w.reap((id) => f.autosave(id))).not.toContain(threadId);
		const afterReap = (await s.store.get(threadId))!;
		expect(afterReap.workspaceRef).toEqual(afterTurn.workspaceRef);
		expect(afterReap.stateReason).toBeNull();
		expect(afterReap.provisioning?.retainedWorkspace).toBeUndefined();
		expect(afterReap.provisioning?.autosaveFailure).toBeUndefined();
		expect(await engine.listSessions()).toHaveLength(1);
		s.advance(3_600_000);
		expect(await w.reap()).not.toContain(threadId);
		expect(await engine.listSessions()).toHaveLength(1);

		// An unpinned default start never lands on the person's outpost, however high its priority: it takes the hosted pool, with the validated destination persisted before provisioning.
		await s.scheduler.upsertPool({ poolId: "outpost-ada-pc", provider: "outpost", size: 1, priority: 100, ownerId: "ada", computerId: "pc1" });
		const unpinned = await f.start(ada, startReq("oop-unpinned", { harness: "claude-code" }));
		expect((await s.store.get(unpinned.threadId))!.placement).toBeFalsy();
		const sessionsBeforeUnpinned = (await engine.listSessions()).length;
		await w.step(unpinned.threadId);
		const unpinnedRow = (await s.store.get(unpinned.threadId))!;
		expect(unpinnedRow.placement, unpinnedRow.stateDetail ?? "").toMatchObject({ pool: "default", provider: "local" });
		expect(unpinnedRow.placement.computerId).toBeUndefined();
		expect(String(unpinnedRow.workspaceRef?.provider ?? "")).not.toMatch(/^outpost:/);
		// Admission ended with its turn; the hosted workspace is retained, the slot is free.
		expect(await s.scheduler.slots("default")).not.toContain(unpinned.threadId);
		expect(await engine.listSessions()).toHaveLength(sessionsBeforeUnpinned);
		await f.archive(ada, unpinned.threadId);
		expect(await s.scheduler.slots("default")).not.toContain(unpinned.threadId);

		// A spoofed placement cannot borrow the bypass or route execution: on a hosted pool the forged computer claim is cleared by the validated destination before provisioning, and hosted admission applies.
		const spoof = await f.start(ada, startReq("oop-spoof", { harness: "claude-code", pool: "default" }));
		await s.store.locked(spoof.threadId, (q) => s.store.patch(q, spoof.threadId, { placement: { pool: "default", provider: "outpost", computerId: "pc1" } }));
		await w.step(spoof.threadId);
		const spoofRow = (await s.store.get(spoof.threadId))!;
		expect(spoofRow.placement).toMatchObject({ pool: "default", provider: "local" });
		expect(spoofRow.placement.computerId).toBeUndefined();
		expect(await s.scheduler.slots("default")).not.toContain(spoof.threadId);
		// Hosted admission applied during execution and handed back at turn end: no stretch stays open.
		expect(await openStretch(spoof.threadId)).toBe(0);
		await f.archive(ada, spoof.threadId);
		expect(await s.scheduler.slots("default")).not.toContain(spoof.threadId);

		// A forged computer claim on a real outpost pool is refused before anything provisions: no slotless admission, no workspace anywhere.
		const forged = await f.start(ada, startReq("oop-forged", { harness: "claude-code", pool: "outpost-ada-pc" }));
		await s.store.locked(forged.threadId, (q) => s.store.patch(q, forged.threadId, { placement: { pool: "outpost-ada-pc", provider: "outpost", computerId: "pc-other" } }));
		const sessionsBeforeForged = (await engine.listSessions()).length;
		await w.step(forged.threadId);
		const forgedRow = (await s.store.get(forged.threadId))!;
		expect(forgedRow.state).toBe("failed");
		expect(forgedRow.stateReason).toBe("provision_failed");
		expect(forgedRow.workspaceRef).toBeFalsy();
		expect(await s.scheduler.slots("outpost-ada-pc")).toEqual([]);
		expect(await usageRows(forged.threadId)).toEqual([]);
		expect(await engine.listSessions()).toHaveLength(sessionsBeforeForged);

		// Hosted quotas now exhausted: a hosted thread cannot start, an outpost thread still can.
		await s.pool.query("insert into pim_forge.forge_quotas (subject_type, subject_id, compute_minutes, max_concurrent, max_session_minutes) values ('user', 'ada', 0, 0, 0) on conflict (subject_type, subject_id) do update set compute_minutes = 0, max_concurrent = 0, max_session_minutes = 0");
		await expect(f.start(ada, startReq("oop-hosted-blocked", { harness: "claude-code", pool: "default" }))).rejects.toThrow(/compute_quota/);

		// A second independent outpost thread runs at once, beside the first thread's persisted workspace, with the hosted quota still exhausted.
		const second = await f.start(ada, startReq("oop-2", { harness: "claude-code", pool: "outpost-ada-pc" }));
		await w.step(second.threadId);
		await s.pool.query("delete from pim_forge.forge_quotas where subject_type = 'user' and subject_id = 'ada'");
		const secondRow = (await s.store.get(second.threadId))!;
		expect(secondRow.state, secondRow.stateDetail ?? "").toBe("idle");
		expect(secondRow.workspaceRef?.provider).toBe("outpost:ada:pc1");
		expect(await s.scheduler.slots("outpost-ada-pc")).toEqual([]);
		expect(await usageRows(second.threadId)).toEqual([]);
		expect(await sessionIds()).toContain(sessionId);
		expect(await engine.listSessions()).toHaveLength(2);

		// Legacy reconciliation: a slot and open stretch recorded before the bypass are ended idempotently, files untouched, hosted rows elsewhere untouched.
		const legacyAt = new Date(s.clock() - 600_000);
		await s.pool.query("insert into pim_forge.forge_slots (thread_id, pool_id, owner_id, acquired_at, idle_since) values ($1, 'outpost-ada-pc', 'ada', $2, $3)", [second.threadId, new Date(s.clock() - 3_600_000), legacyAt]);
		await s.pool.query("insert into pim_forge.forge_compute_usage (owner_id, thread_id, provider, began_at, reason) values ('ada', $1, 'outpost', $2, 'slot')", [second.threadId, new Date(s.clock() - 3_600_000)]);
		s.advance(121_000);
		expect(await w.reap()).not.toContain(second.threadId);
		expect(await s.scheduler.slots("outpost-ada-pc")).toEqual([]);
		expect(await usageRows(second.threadId)).toEqual([{ reason: "outpost", ended: true }]);
		expect((await s.store.get(second.threadId))!.state).toBe("idle");
		expect(await sessionIds()).toContain(sessionId);
		// Reaping again is a no-op.
		expect(await w.reap()).not.toContain(second.threadId);
		expect(await usageRows(second.threadId)).toEqual([{ reason: "outpost", ended: true }]);

		// Resumable on the same persisted workspace, still with no hosted accounting rows.
		await f.steer(ada, threadId, "again", "oop-1-resume");
		await w.step(threadId);
		const resumed = (await s.store.get(threadId))!;
		expect(resumed.workspaceRef).toEqual(afterTurn.workspaceRef);
		expect(resumed.state).toBe("idle");
		expect(await autosaves(threadId)).toBeGreaterThan(0);
		expect(await usageRows(threadId)).toEqual([]);
		expect(Buffer.from((await engine.read(sessionId, "repo/work.txt", 0, 4)).data, "base64").toString()).toBe("work");

		// Archiving is logical only: files stay, no slot or stretch exists to free, and the archived sweep leaves them alone.
		await f.archive(ada, threadId);
		expect((await s.store.get(threadId))!.state).toBe("archived");
		expect(await usageRows(threadId)).toEqual([]);
		expect(await sessionIds()).toContain(sessionId);
		await w.reapArchived();
		expect(await sessionIds()).toContain(sessionId);
		expect(Buffer.from((await engine.read(sessionId, "repo/work.txt", 0, 4)).data, "base64").toString()).toBe("work");

		// Explicit discard is the only deletion: it removes this thread's files and nothing else.
		await f.archive(ada, threadId, { discardUnsaved: true });
		expect(await sessionIds()).not.toContain(sessionId);
		expect((await engine.listSessions()).length).toBeGreaterThan(0);
		expect(await usageRows(threadId)).toEqual([]);
	});
});
