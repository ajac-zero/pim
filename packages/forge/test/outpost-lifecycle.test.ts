import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OutpostWorkspaceProvider, type OutpostTransport } from "@pim/coding/workspace/outpost";
import { CodingWorkspaceEngine, CodingWorkspaceError, Link, type Machine } from "../../../services/computer/pim-computer.ts";
import { restoreHarnessCredentials } from "@pim/coding/vault/inject";
import { WorkspaceFileError, WorkspacePathError } from "@pim/coding/workspace/types";
import { RoutingComputeProvider, type ComputeProvider } from "../src/compute";
import { AutosaveError, inspectWorkspaceState } from "../src/checkpoint";
import { CHECKOUT_READY_FILE, prepareCheckout, unverifiedLinkedWorktrees, verifiedSiblingWorktreeBranches } from "../src/git-checkout";
import { WorkspaceAgentComputeProvider } from "../src/workspace-agent";
import type { TurnPort } from "../src/ports";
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
				case "coding_ws_create": {
					const repo =
						args.repo && typeof args.repo === "object" && !Array.isArray(args.repo)
							? (args.repo as { url?: string; ref?: string; branch?: string })
							: undefined;
					return engine.create(sessionId, {
						...(repo ? { repo } : {}),
						...(args.ephemeral === true ? { ephemeral: true } : {}),
					});
				}
				case "coding_ws_list_sessions":
					return engine.listSessions();
				case "coding_ws_verified_siblings":
					return engine.verifiedSiblingWorktrees(sessionId, token);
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
				const r = await routing.exec(handle, ["git", "clone", "-q", bareRepo, "/workspace/repo"], { cwd: "/workspace", timeoutMs: 60_000 });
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

	it("prepares a retained workspace whose checkout never landed before its retry turn runs", async () => {
		let prepares = 0;
		const port = new ScriptedPort([
			{ outcome: "completed", text: "retried after preparation" },
			{ outcome: "completed", text: "resumed with edits" },
		]);
		const w = s.worker({
			repoDir: undefined,
			turns: { "claude-code": port },
			prepareWorkspace: async (_thread, handle) => {
				prepares += 1;
				if (prepares === 1) {
					// A command ran before the failure, so the workspace cannot be proven quiescent and is retained, as a failed clone leaves it.
					await routing.exec(handle, ["true"], { cwd: "/workspace", timeoutMs: 60_000 });
					throw new Error("clone failed (simulated)");
				}
				const r = await routing.exec(handle, ["git", "clone", "-q", bareRepo, "/workspace/repo"], { cwd: "/workspace", timeoutMs: 60_000 });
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
		const f = forge();
		const { threadId } = await f.start(ada, startReq("oop-retained-retry", { harness: "claude-code", pool: "outpost-ada-pc" }));
		await w.step(threadId);
		const failed = (await s.store.get(threadId))!;
		expect(failed.state, failed.stateDetail ?? "").toBe("failed");
		expect(failed.stateReason).toBe("checkout_failed");
		expect(failed.workspaceRef?.provider).toBe("outpost:ada:pc1");
		expect(prepares).toBe(1);
		const sessionId = failed.workspaceRef!.id;
		await expect(engine.stat(sessionId, "repo/.git")).rejects.toThrow();
		// The person's retry: preparation runs again here, before the turn, because the retained workspace has no checkout.
		await f.steer(ada, threadId, "try again", "oop-retained-retry-1");
		await w.step(threadId);
		const retried = (await s.store.get(threadId))!;
		expect(retried.state, retried.stateDetail ?? "").toBe("idle");
		expect(prepares).toBe(2);
		expect(Buffer.from((await engine.read(sessionId, "repo/README.md", 0, 16)).data, "base64").toString()).toBe("hello\n");
		// The first preparation never completed, so base and environment are initialized on this retry, not skipped.
		expect(retried.baseSha).toBeTruthy();
		expect(retried.provisioning?.environment).toBeTruthy();
		expect(retried.provisioning?.checkoutReady).toBe(true);
		// Work made in the prepared checkout survives the next resume untouched, and preparation does not run again.
		await engine.write(sessionId, "repo/edit.txt", 0, Buffer.from("keep").toString("base64"), { truncate: true });
		await f.steer(ada, threadId, "again", "oop-retained-retry-2");
		await w.step(threadId);
		const resumed = (await s.store.get(threadId))!;
		expect(resumed.state, resumed.stateDetail ?? "").toBe("idle");
		expect(prepares).toBe(2);
		expect(Buffer.from((await engine.read(sessionId, "repo/edit.txt", 0, 4)).data, "base64").toString()).toBe("keep");
	});

	it("does not run a turn on a retained workspace whose repository dir is a partial checkout with no valid HEAD", async () => {
		let prepares = 0;
		const port = new ScriptedPort([{ outcome: "completed", text: "must not run" }]);
		const w = s.worker({
			repoDir: undefined,
			turns: { "claude-code": port },
			prepareWorkspace: async (_thread, handle) => {
				prepares += 1;
				if (prepares === 1) {
					// A command ran and a partial `.git` was left, so the workspace is retained with neither HEAD nor a ready marker.
					await routing.exec(handle, ["sh", "-c", "mkdir -p .git"], { cwd: "/workspace/repo", timeoutMs: 60_000 });
					throw new Error("clone failed (simulated)");
				}
				// What the canonical preparation proves here: `.git` present, no valid HEAD, no ready marker — an incomplete checkout it must refuse, not a repository to run in.
				throw new Error("backup_inconsistent: existing checkout is incomplete");
			},
			compute: routing,
			computeForThread: (t) => {
				const placed = t.placement?.computerId ? routing.resolve(`outpost:${t.ownerId}:${String(t.placement.computerId)}`) : null;
				if (t.placement?.computerId && !placed) throw new Error("no outpost compute for this thread");
				return placed ?? (s.sandboxes as unknown as ComputeProvider);
			},
			computeForHandle: (h) => routing.resolve(h.provider),
		});
		const f = forge();
		const { threadId } = await f.start(ada, startReq("oop-retained-partial", { harness: "claude-code", pool: "outpost-ada-pc" }));
		await w.step(threadId);
		const failed = (await s.store.get(threadId))!;
		expect(failed.stateReason).toBe("checkout_failed");
		expect(failed.workspaceRef?.provider).toBe("outpost:ada:pc1");
		await f.steer(ada, threadId, "try again", "oop-retained-partial-1");
		await w.step(threadId);
		const retried = (await s.store.get(threadId))!;
		expect(retried.state, retried.stateDetail ?? "").toBe("failed");
		expect(retried.stateReason).toBe("checkout_failed");
		expect(retried.stateDetail ?? "").toContain("backup_inconsistent");
		expect(prepares).toBe(2);
	});

	it("treats a missing harness auth file as absence through the real wire, provider and vault, on first use and on retry, and refuses an escaping symlink", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pim-outpost-auth-"));
		try {
			const localEngine = new CodingWorkspaceEngine({ baseDir: dir });
			const sent: string[] = [];
			const machine: Machine = {
				root: dir,
				codingWorkspaces: localEngine,
				exec: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false }),
			};
			const link = new Link(machine, (m) => sent.push(String(m)));
			try {
				let nextId = 0;
				// The transport a server process actually gets: the device's reply frame, reshaped as the Relay reshapes it (a ComputerError whose own code is generic and whose `remote` carries the device's code).
				const call = async <T>(op: string, args: Record<string, unknown>): Promise<T> => {
					const id = `vault-${++nextId}`;
					link.receive(JSON.stringify({ type: "call", id, op, args }));
					const deadline = Date.now() + 10_000;
					for (;;) {
						const frame = sent.map((s) => {
							try {
								return JSON.parse(s) as { type?: string; id?: string; error?: { message?: unknown; code?: unknown }; result?: unknown };
							} catch {
								return null;
							}
						}).find((m) => m?.type === "reply" && m.id === id);
						if (frame) {
							if (frame.error) throw Object.assign(new Error(String(frame.error.message ?? "The computer failed")), { code: "computer_error", remote: { code: frame.error.code } });
							return frame.result as T;
						}
						if (Date.now() > deadline) throw new Error(`no reply for ${op}`);
						await new Promise((r) => setTimeout(r, 5));
					}
				};
				const transport: OutpostTransport = { call, openExec: (input, onEvent) => localEngine.openExec(input, onEvent) };
				const provider = new OutpostWorkspaceProvider({ transport, id: "outpost:ada:pc1" });
				const ref = await provider.create({ sessionId: "thread-auth", image: "unused", repo: { url: "https://example.invalid/repo.git", ref: "HEAD", branch: "main" }, limits: { cpu: 1, memMiB: 512, diskMiB: 512, pids: 64, wallClockMin: null }, egress: { allow: [] }, gitAuth: { mode: "none" } });
				const ws = await provider.get(ref);
				expect(ws).not.toBeNull();
				// The git helper's directory, as a first provisioning leaves it: `.config` exists, the harness's auth file does not.
				await ws!.writeFile("/workspace/.config/other.txt", new TextEncoder().encode("x"));
				const vault = { load: async () => ({ version: 0, files: null }) } as never;
				const owns = async () => true;
				const target = { userId: "ada", ref: { id: ref.id, providerId: ref.providerId, sessionId: ref.sessionId }, workspace: ws! };
				// First use and retry alike: clearing the absent auth file is absence, not a failure, and no auth file is invented.
				expect(await restoreHarnessCredentials(vault, owns, target, "muse")).toMatchObject({ connected: false });
				expect(await restoreHarnessCredentials(vault, owns, target, "muse")).toMatchObject({ connected: false });
				await expect(ws!.stat("/workspace/.config/muse/auth.json")).rejects.toBeInstanceOf(WorkspaceFileError);
				await expect(ws!.remove("/workspace/.config/muse/auth.json")).rejects.toBeInstanceOf(WorkspaceFileError);
				// A symlink out of the workspace is a path violation: it fails closed and the outside file is untouched.
				const outside = path.join(dir, "outside");
				await fs.mkdir(outside);
				await fs.writeFile(path.join(outside, "auth.json"), "secret");
				await fs.symlink(outside, path.join(dir, "thread-auth", "auth", ".config", "muse"));
				await expect(restoreHarnessCredentials(vault, owns, target, "muse")).rejects.toBeInstanceOf(WorkspacePathError);
				expect(await fs.readFile(path.join(outside, "auth.json"), "utf8")).toBe("secret");
			} finally {
				link.close();
			}
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("runs concurrent threads as independent Git worktrees from one Pim bare mirror in a visible project root, passes checkpoint inspection/autosave, preserves ~/.gitconfig, and discards safely", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pim-outpost-wt-"));
		const homeDir = path.join(root, "home");
		const stateDir = path.join(root, "state");
		const projectsRoot = path.join(homeDir, "Developer", "Pim");
		await fs.mkdir(homeDir, { recursive: true });
		const brokerUrl = "https://pim.example.test/api/coding/git/acme/app.git";
		const userGitConfig = `[user]\n\tname = Ada Real\n\temail = ada.real@example.test\n[url "${bareRepo}"]\n\tinsteadOf = ${brokerUrl}\n`;
		const userGitConfigPath = path.join(homeDir, ".gitconfig");
		await fs.writeFile(userGitConfigPath, userGitConfig, "utf8");

		const wtEngine = new CodingWorkspaceEngine({ homeDir, stateDir, projectsRoot });
		const wtRouting = new RoutingComputeProvider([], (providerId) => {
			if (!providerId.startsWith("outpost:")) return null;
			return new WorkspaceAgentComputeProvider(new OutpostWorkspaceProvider({ transport: engineTransport(wtEngine), id: providerId }));
		});
		try {
			const f = s.forgeWith({ compute: wtRouting, repoDir: undefined });
			const a = await f.start(ada, startReq("wt-thread-a", { harness: "claude-code", pool: "outpost-ada-pc" }));
			const b = await f.start(ada, startReq("wt-thread-b", { harness: "claude-code", pool: "outpost-ada-pc" }));
			const labels = new Map([
				[a.threadId, "a"],
				[b.threadId, "b"],
			]);
			// Dispatch by threadId rather than FIFO order because a and b step concurrently via Promise.all.
			const port: TurnPort = {
				run: async (turn) => {
					const tag = labels.get(turn.threadId);
					if (!tag) throw new Error(`unexpected threadId: ${turn.threadId}`);
					const r = await wtRouting.exec(
						turn.workspace!,
						["sh", "-c", `printf 'from-${tag}\\n' > ${tag}.txt && git add ${tag}.txt && git commit -qm 'commit ${tag}' && printf 'dirty-${tag}' > scratch-${tag}.txt`],
						{ cwd: "/workspace/repo" },
					);
					if (r.code !== 0) throw new Error(`turn ${tag.toUpperCase()} failed: ${r.stderr}`);
					return { outcome: "completed", text: `thread ${tag.toUpperCase()} done` };
				},
			};
			const w = s.worker({
				repoDir: undefined,
				turns: { "claude-code": port },
				prepareWorkspace: async (thread, handle) => {
					await prepareCheckout({ compute: wtRouting, credentials: s.credentials, publicUrl: "https://pim.example.test" }, thread, handle);
				},
				compute: wtRouting,
				computeForThread: (t) => wtRouting.resolve(`outpost:${t.ownerId}:${String(t.placement!.computerId)}`)!,
				computeForHandle: (h) => wtRouting.resolve(h.provider),
			});

			await Promise.all([w.step(a.threadId), w.step(b.threadId)]);

			const rowA = (await s.store.get(a.threadId))!;
			const rowB = (await s.store.get(b.threadId))!;
			expect(rowA.state, rowA.stateDetail ?? "").toBe("idle");
			expect(rowB.state, rowB.stateDetail ?? "").toBe("idle");
			expect(rowA.branch).toBeTruthy();
			expect(rowB.branch).toBeTruthy();
			expect(rowA.branch).not.toBe(rowB.branch);
			expect(await autosaves(a.threadId)).toBeGreaterThan(0);
			expect(await autosaves(b.threadId)).toBeGreaterThan(0);

			const sessions = await wtEngine.listSessions();
			const infoA = sessions.find((x) => x.sessionId === rowA.workspaceRef!.id)!;
			const infoB = sessions.find((x) => x.sessionId === rowB.workspaceRef!.id)!;
			const projectsReal = await fs.realpath(projectsRoot);
			expect(infoA.sourcePath?.startsWith(`${projectsReal}${path.sep}`)).toBe(true);
			expect(infoB.sourcePath?.startsWith(`${projectsReal}${path.sep}`)).toBe(true);
			expect(infoA.sourcePath).not.toBe(infoB.sourcePath);
			expect(infoA.sourceOwnership).toBe("pim_owned_worktree");
			expect(infoB.sourceOwnership).toBe("pim_owned_worktree");

			// Both checkouts are linked worktrees (`.git` is a regular file) sharing one Pim-owned bare mirror.
			const dotGitA = path.join(infoA.sourcePath!, ".git");
			const dotGitB = path.join(infoB.sourcePath!, ".git");
			expect((await fs.lstat(dotGitA)).isFile()).toBe(true);
			expect((await fs.lstat(dotGitB)).isFile()).toBe(true);
			const gitdirA = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(dotGitA, "utf8"))?.[1]?.trim()!;
			const gitdirB = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(dotGitB, "utf8"))?.[1]?.trim()!;
			expect(path.dirname(path.dirname(gitdirA))).toBe(path.dirname(path.dirname(gitdirB)));
			const sharedMirror = path.dirname(path.dirname(gitdirA));
			expect(sharedMirror.startsWith(path.join(await fs.realpath(stateDir), "mirrors") + path.sep)).toBe(true);

			// Ready markers were written safely through `/workspace/.pim-gitdir`.
			expect(JSON.parse(await fs.readFile(path.join(gitdirA, CHECKOUT_READY_FILE), "utf8")).completed).toBe(true);
			expect(JSON.parse(await fs.readFile(path.join(gitdirB, CHECKOUT_READY_FILE), "utf8")).completed).toBe(true);

			// User's ~/.gitconfig was preserved untouched and user's real git identity authored both turn commits.
			expect(await fs.readFile(userGitConfigPath, "utf8")).toBe(userGitConfig);
			expect(execFileSync("git", ["-C", infoA.sourcePath!, "log", "--grep=commit a", "-1", "--format=%an <%ae>"], { encoding: "utf8" }).trim()).toBe("Ada Real <ada.real@example.test>");
			expect(execFileSync("git", ["-C", infoB.sourcePath!, "log", "--grep=commit b", "-1", "--format=%an <%ae>"], { encoding: "utf8" }).trim()).toBe("Ada Real <ada.real@example.test>");
			expect(execFileSync("git", ["-C", infoA.sourcePath!, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim()).toBe(rowA.branch);
			expect(execFileSync("git", ["-C", infoB.sourcePath!, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim()).toBe(rowB.branch);

			// Checkpoint inspection succeeds on both linked worktrees (including new uncommitted local files) without treating sibling branches as unbacked side branches.
			await fs.writeFile(path.join(infoA.sourcePath!, "local-a.txt"), "local-dirty-a");
			await fs.writeFile(path.join(infoB.sourcePath!, "local-b.txt"), "local-dirty-b");
			const inspectA = await inspectWorkspaceState({ db: s.pool, compute: wtRouting }, rowA.workspaceRef!, rowA);
			const inspectB = await inspectWorkspaceState({ db: s.pool, compute: wtRouting }, rowB.workspaceRef!, rowB);
			expect(inspectA.kind).toBe("git");
			expect(inspectB.kind).toBe("git");
			if (inspectA.kind !== "git" || inspectB.kind !== "git") throw new Error("expected git inspections");
			expect(inspectA.gitDir).toBe("/workspace/.pim-gitdir");
			expect(inspectB.gitDir).toBe("/workspace/.pim-gitdir");
			expect(inspectA.branch).toBe(rowA.branch);
			expect(inspectB.branch).toBe(rowB.branch);
			expect(inspectA.safeUntracked).toContain("local-a.txt");
			expect(inspectB.safeUntracked).toContain("local-b.txt");
			expect(inspectA.unbackedLocalRefs).toEqual([]);
			expect(inspectB.unbackedLocalRefs).toEqual([]);

			// Verified sibling check excludes ONLY legitimate Pim-owned sibling sessions; when verified is null (any arbitrary bare-primary repo), nothing is excluded.
			const porcelainBoth = execFileSync("git", ["-C", infoB.sourcePath!, "worktree", "list", "--porcelain"], { encoding: "utf8" });
			const verifiedForB = await wtEngine.verifiedSiblingWorktrees(rowB.workspaceRef!.id);
			expect(verifiedForB?.siblings.map((x) => x.sourcePath)).toEqual([infoA.sourcePath]);
			expect([...verifiedSiblingWorktreeBranches(porcelainBoth, verifiedForB)]).toEqual([rowA.branch]);
			expect(unverifiedLinkedWorktrees(porcelainBoth, verifiedForB)).toEqual([]);
			expect([...verifiedSiblingWorktreeBranches(porcelainBoth, null)]).toEqual([]);
			expect(unverifiedLinkedWorktrees(porcelainBoth, null).length).toBeGreaterThan(0);

			// User-created external worktree on the shared mirror with unique commits MUST fail closed (`linked_worktrees_present`) and NEVER have its branch excluded!
			const userExternalWt = path.join(root, "user-external-wt");
			execFileSync("git", ["-C", sharedMirror, "worktree", "add", "-q", "-B", "user-external-branch", userExternalWt, "refs/remotes/origin/main"], { encoding: "utf8" });
			await fs.writeFile(path.join(userExternalWt, "unique-user-work.txt"), "do-not-drop\n");
			execFileSync("git", ["-C", userExternalWt, "-c", "user.name=Ada", "-c", "user.email=ada@example.test", "add", "unique-user-work.txt"], { encoding: "utf8" });
			execFileSync("git", ["-C", userExternalWt, "-c", "user.name=Ada", "-c", "user.email=ada@example.test", "commit", "-qm", "unique user commit"], { encoding: "utf8" });

			const verifiedWithExternal = await wtEngine.verifiedSiblingWorktrees(rowB.workspaceRef!.id);
			expect(verifiedWithExternal?.siblings.map((x) => x.sourcePath)).toEqual([infoA.sourcePath]);
			const porcelainWithExternal = execFileSync("git", ["-C", infoB.sourcePath!, "worktree", "list", "--porcelain"], { encoding: "utf8" });
			expect(verifiedSiblingWorktreeBranches(porcelainWithExternal, verifiedWithExternal).has("user-external-branch")).toBe(false);
			expect(verifiedSiblingWorktreeBranches(porcelainWithExternal, verifiedWithExternal).has(rowA.branch!)).toBe(true);
			expect(unverifiedLinkedWorktrees(porcelainWithExternal, verifiedWithExternal).map((e) => e.branch)).toEqual(["user-external-branch"]);
			await expect(inspectWorkspaceState({ db: s.pool, compute: wtRouting }, rowB.workspaceRef!, rowB)).rejects.toSatisfy(
				(err: unknown) => err instanceof AutosaveError && err.reason === "linked_worktrees_present",
			);

			// Removing the user-created external worktree (and its branch) restores clean inspection on B, while still leaving A untouched.
			execFileSync("git", ["-C", sharedMirror, "worktree", "remove", "--force", userExternalWt], { encoding: "utf8" });
			execFileSync("git", ["-C", sharedMirror, "branch", "-D", "user-external-branch"], { encoding: "utf8" });

			// Archive retains A's worktree; discard removes ONLY A's worktree + state while B and the shared mirror stay intact.
			await f.archive(ada, a.threadId);
			expect(await fs.readFile(path.join(infoA.sourcePath!, "a.txt"), "utf8")).toBe("from-a\n");
			await f.archive(ada, a.threadId, { discardUnsaved: true });
			await expect(fs.stat(infoA.sourcePath!)).rejects.toThrow();
			expect(await fs.readFile(path.join(infoB.sourcePath!, "b.txt"), "utf8")).toBe("from-b\n");
			expect(await fs.readFile(path.join(infoB.sourcePath!, "local-b.txt"), "utf8")).toBe("local-dirty-b");
			const inspectBAfter = await inspectWorkspaceState({ db: s.pool, compute: wtRouting }, rowB.workspaceRef!, rowB);
			expect(inspectBAfter.kind).toBe("git");
			if (inspectBAfter.kind !== "git") throw new Error("expected git inspection for B");
			expect(inspectBAfter.branch).toBe(rowB.branch);
		} finally {
			wtEngine.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
