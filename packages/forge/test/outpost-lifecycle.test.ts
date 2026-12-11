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

	it("keeps its slot and quota, stays backed up and resumable, stops trying to destroy, and frees everything only on discard", async () => {
		const port = new ScriptedPort([
			async (turn) => {
				await routing.exec(turn.workspace!, ["sh", "-c", "printf work > work.txt"], { cwd: "/workspace/repo" });
				return { outcome: "completed", text: "did work" };
			},
			{ outcome: "completed", text: "again" },
			{ outcome: "completed", text: "second thread" },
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

		// Idle reap: phase 2 refuses before any backup-under-freeze or destroy. The workspace, slot and quota stretch are all retained, with the reason on the thread.
		s.advance(121_000);
		expect(await w.reap((id) => f.autosave(id))).not.toContain(threadId);
		const retained = (await s.store.get(threadId))!;
		expect(retained.workspaceRef).toEqual(afterTurn.workspaceRef);
		expect(retained.stateReason).toBe("workspace_retained");
		expect(retained.provisioning?.retainedWorkspace).toMatchObject({ workspaceId: String(afterTurn.workspaceRef!.id), reason: "quiesce_unverifiable" });
		expect(retained.provisioning?.autosaveFailure).toBeUndefined();
		expect(await s.scheduler.slots("outpost-ada-pc")).toContain(threadId);
		expect(await openStretch(threadId)).toBe(1);
		expect(await engine.listSessions()).toHaveLength(1);

		// No backoff loop: reaping again attempts nothing, so the record does not move.
		const retainedAt = (retained.provisioning!.retainedWorkspace as { at: number }).at;
		s.advance(3_600_000);
		expect(await w.reap()).not.toContain(threadId);
		expect(((await s.store.get(threadId))!.provisioning!.retainedWorkspace as { at: number }).at).toBe(retainedAt);

		// The retained slot is real capacity: a second thread on this one-person pool cannot start.
		const second = await f.start(ada, startReq("oop-2", { harness: "claude-code", pool: "outpost-ada-pc" }));
		await w.step(second.threadId);
		const queued = (await s.store.get(second.threadId))!;
		expect(queued.workspaceRef).toBeNull();
		expect(queued.state).toBe("queued");

		// Resumable on the same retained workspace: the turn runs there again, the retained record clears, and the next reap records it afresh, once.
		await f.steer(ada, threadId, "again", "oop-1-resume");
		await w.step(threadId);
		const resumed = (await s.store.get(threadId))!;
		expect(resumed.workspaceRef).toEqual(afterTurn.workspaceRef);
		expect(resumed.provisioning?.retainedWorkspace).toBeUndefined();
		expect(await autosaves(threadId)).toBeGreaterThan(0);
		s.advance(121_000);
		expect(await w.reap()).not.toContain(threadId);
		expect((await s.store.get(threadId))!.provisioning?.retainedWorkspace).toMatchObject({ reason: "quiesce_unverifiable" });

		// The safe cleanup is the person's explicit discard: archive frees the slot at once and destroys the retained files now (the archived sweep is the fallback if that destroy fails).
		await f.archive(ada, threadId, { discardUnsaved: true });
		expect(await s.scheduler.slots("outpost-ada-pc")).not.toContain(threadId);
		expect(await openStretch(threadId)).toBe(0);
		expect(await engine.listSessions()).toHaveLength(0);
		await w.reapArchived();
		expect(await engine.listSessions()).toHaveLength(0);

		// Capacity is genuinely free again: the queued second thread now provisions and runs.
		await w.step(second.threadId);
		const admitted = (await s.store.get(second.threadId))!;
		expect(admitted.workspaceRef?.provider).toBe("outpost:ada:pc1");
		expect(admitted.state).toBe("idle");
	});
});
