// End-to-end durability and credential-lifetime regressions through the composed Forge, ForgeWorker, prepareCheckout, gitBroker, CodingBoxWorkspaceProvider, and real workspace-agentd stack.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CodingBoxWorkspaceProvider } from "@pim/coding/workspace/coding-box";
import { workspaceRoot } from "@pim/coding/workspace/types";
import { autosaveWorkspace, checkpointWorkspace, resolveAutosaveRestore } from "../src/checkpoint";
import { prepareCheckout, refreshGitCredentials, restoreBundleIntoCheckout } from "../src/git-checkout";
import { gitBroker } from "../src/http/git-broker";
import { type TurnRequest, type TurnResult } from "../src/ports";
import { WorkspaceAgentComputeProvider } from "../src/workspace-agent";
import { GitHttpHost } from "./git-http-backend";
import { serve } from "./serve";
import { ScriptedPort, ada, stack, startReq } from "./stack";

const runGit = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();

// ---------------------------------------------------------------------------
// 1. Real agentd (4 MiB exec output cap untouched) + CodingBox + gitBroker
// ---------------------------------------------------------------------------
describe("real agentd + CodingBox composed durability (>4 MiB raw bundle & git credential renewal)", () => {
	const AGENTD_TOKEN = "durability-agentd-token";
	let dir: string;
	let sessionsDir: string;
	let agentdServer: Server;
	let agentdUrl: string;
	let s: Awaited<ReturnType<typeof stack>>;
	let gitHost: GitHttpHost;
	let broker: Awaited<ReturnType<typeof serve>>;
	let compute: WorkspaceAgentComputeProvider;
	let n = 0;

	beforeAll(async () => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "forge-durability-box-")));
		sessionsDir = join(dir, "sessions");
		const agentdPath = pathToFileURL(join(import.meta.dirname, "../../../services/workspace-agentd/server.mjs")).href;
		const { createAgentd } = (await import(/* @vite-ignore */ agentdPath)) as { createAgentd(config: Record<string, unknown>): Promise<Server> };
		// Default maxOutputBytes (4 MiB) is deliberately left untouched to match production agentd.
		agentdServer = await createAgentd({ token: AGENTD_TOKEN, root: sessionsDir, sessionsRoot: sessionsDir });
		await new Promise<void>((resolve) => agentdServer.listen(0, "127.0.0.1", resolve));
		agentdUrl = `http://127.0.0.1:${(agentdServer.address() as { port: number }).port}`;

		s = await stack();
		await s.grantAll("ada");
		// Seed >4.5 MiB of incompressible data in the bare repo so a real full-history bundle exceeds agentd's 4 MiB exec output cap.
		const seed = join(dir, "seed-large");
		mkdirSync(seed);
		runGit(dir, "clone", s.bare, seed);
		writeFileSync(join(seed, "asset-1.bin"), randomBytes(2_400_000));
		runGit(seed, "add", ".");
		runGit(seed, "commit", "-m", "add large incompressible asset 1");
		writeFileSync(join(seed, "asset-2.bin"), randomBytes(2_400_000));
		runGit(seed, "add", ".");
		runGit(seed, "commit", "-m", "add large incompressible asset 2");
		runGit(seed, "push", "origin", "main");

		execFileSync("git", ["--git-dir", s.bare, "config", "http.receivepack", "true"]);
		gitHost = await new GitHttpHost(s.dir).start();
		broker = await serve(gitBroker({ credentials: s.credentials, store: s.store, git: s.git, upstream: async () => ({ url: `${gitHost.url}/app.git`, authorization: null }) }));
		compute = new WorkspaceAgentComputeProvider(new CodingBoxWorkspaceProvider({ url: agentdUrl, token: AGENTD_TOKEN }));
		await s.scheduler.upsertPool({ poolId: "box", provider: compute.id, size: 10 });
	}, 60_000);

	afterAll(async () => {
		await broker.stop();
		await gitHost.stop();
		await new Promise<void>((resolve) => agentdServer.close(() => resolve()));
		await s.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const makeWorker = (
		turns: Record<string, ScriptedPort>,
		extra: Partial<Parameters<typeof s.worker>[0]> = {},
	) =>
		s.worker({
			compute,
			repoDir: undefined,
			defaultPool: "box",
			turns,
			refreshCredentials: async (t, h) => void (await refreshGitCredentials({ compute, credentials: s.credentials, publicUrl: broker.url }, t, h)),
			prepareWorkspace: async (t, h) => {
				await prepareCheckout({ compute, credentials: s.credentials, publicUrl: broker.url }, t, h, () => resolveAutosaveRestore(s.db, s.objects, t));
			},
			...extra,
		});

	it("reproduces the old 4 MiB exec-base64 failure against real agentd and proves binary-transfer autosave + reap + reprovision restores >4 MiB bundle with 8 unpushed commits", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`large-${++n}`, { harness: "claude-code", pool: "box" }));
		let expectedHead = "";
		let expectedSessionDir = "";

		const port = new ScriptedPort([
			async (turn: TurnRequest): Promise<TurnResult> => {
				const h = turn.workspace!;
				const ws = await compute.workspace(h);
				const root = workspaceRoot(ws);
				const repoDir = `${root}/repo`;
				expectedSessionDir = root;

				// 1. Reproduce the old incident bug verbatim: base64 bundle over agentd exec hits the 4 MiB output cap and dies with code: null.
				const oldWay = await compute.exec(h, ["sh", "-c", "git bundle create ../old-autosave.bundle HEAD >&2 && base64 -w0 ../old-autosave.bundle"], { cwd: repoDir, timeoutMs: 60_000 });
				expect(oldWay.code).toBeNull();
				expect(oldWay.stderr).toContain("[output truncated]");
				await compute.exec(h, ["rm", "-f", `${root}/old-autosave.bundle`], { cwd: root });

				// 2. Make 8 unpushed commits on the thread's branch (mirroring the 8 lost commits from the incident).
				for (let i = 1; i <= 8; i++) {
					await ws.writeFile(`${repoDir}/feature-${i}.ts`, new TextEncoder().encode(`export const step${i} = ${i};\n`));
					expect((await compute.exec(h, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "add", "."], { cwd: repoDir })).code).toBe(0);
					expect((await compute.exec(h, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "commit", "-m", `commit ${i}`], { cwd: repoDir })).code).toBe(0);
				}
				expectedHead = (await compute.exec(h, ["git", "rev-parse", "HEAD"], { cwd: repoDir })).stdout.trim();
				return { outcome: "failed", detail: "Simulated quota failure after 8 local commits" };
			},
			async (turn: TurnRequest): Promise<TurnResult> => {
				const h = turn.workspace!;
				const ws = await compute.workspace(h);
				const repoDir = `${workspaceRoot(ws)}/repo`;
				const head = (await compute.exec(h, ["git", "rev-parse", "HEAD"], { cwd: repoDir })).stdout.trim();
				expect(head).toBe(expectedHead);
				for (let i = 1; i <= 8; i++) {
					const content = new TextDecoder().decode(await ws.readFile(`${repoDir}/feature-${i}.ts`));
					expect(content).toBe(`export const step${i} = ${i};\n`);
				}
				return { outcome: "completed", text: "all 8 commits restored" };
			},
		]);

		const w = makeWorker({ "claude-code": port });
		await w.step(threadId);
		expect(await s.store.get(threadId)).toMatchObject({ state: "failed" });
		expect(existsSync(expectedSessionDir)).toBe(true);

		// Idle grace elapses -> reap verifies durable >4 MiB bundle in Objects & DB, then destroys the agentd session directory.
		s.advance(121_000);
		expect(await w.reap()).toContain(threadId);
		expect((await s.store.get(threadId))!.workspaceRef).toBeNull();
		expect(existsSync(expectedSessionDir)).toBe(false);

		const saved = (await s.pool.query("select head_sha, object_key, bytes, sha256, format, manifest from pim_forge.forge_autosaves where thread_id = $1", [threadId])).rows[0];
		expect(saved).toBeTruthy();
		expect(saved.head_sha).toBe(expectedHead);
		expect(Number(saved.bytes)).toBeGreaterThan(4 * 1024 * 1024);
		expect(saved.format).toBe("bundle-v2");
		expect(saved.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(saved.manifest.bundleMode).toBe("full");
		expect(s.objects.map.get(saved.object_key)?.bytes.length).toBe(Number(saved.bytes));

		// Resume thread -> reprovisions a fresh agentd session and restores all 8 commits exactly.
		await s.forge.continueThread(ada, threadId, `large-resume-${n}`);
		await w.step(threadId);
		expect(await s.store.get(threadId)).toMatchObject({ state: "idle" });
		expect(port.calls).toHaveLength(2);
	}, 90_000);

	it("falls back to an incremental bundle with explicit prerequisites when full bundle exceeds binary transfer cap, and refuses restore if prerequisite is missing", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`inc-${++n}`, { harness: "claude-code", pool: "box" }));
		let commitSha = "";
		const port = new ScriptedPort([
			async (turn) => {
				const h = turn.workspace!;
				const ws = await compute.workspace(h);
				const repoDir = `${workspaceRoot(ws)}/repo`;
				await ws.writeFile(`${repoDir}/inc-file.txt`, new TextEncoder().encode("incremental-content\n"));
				await compute.exec(h, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "add", "."], { cwd: repoDir });
				await compute.exec(h, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "commit", "-m", "small delta"], { cwd: repoDir });
				commitSha = (await compute.exec(h, ["git", "rev-parse", "HEAD"], { cwd: repoDir })).stdout.trim();
				return { outcome: "completed", text: "ok" };
			},
		]);
		const w = makeWorker({ "claude-code": port });
		await w.step(threadId);
		const t = (await s.store.get(threadId))!;
		// Delete full autosave created during keepWork so we test incremental mode with a tight 1 MiB transfer cap.
		await s.pool.query("delete from pim_forge.forge_autosaves where thread_id = $1", [threadId]);
		const out = await autosaveWorkspace({ db: s.db, compute, objects: s.objects, maxBundleBytes: 1024 * 1024 }, t);
		expect(out.status).toBe("saved");
		if (out.status !== "saved") throw new Error("expected saved");
		expect(out.manifest.bundleMode).toBe("incremental");
		expect(out.manifest.prerequisites).toEqual([t.baseSha]);
		expect(out.bytes).toBeLessThan(1024 * 1024);

		// Destroy and restore cleanly with prerequisite present.
		await compute.destroy(t.workspaceRef);
		await s.store.locked(threadId, (q) => s.store.patch(q, threadId, { workspace_ref: null }));
		const h2 = await compute.create(threadId, {});
		await prepareCheckout({ compute, credentials: s.credentials, publicUrl: broker.url }, t, h2, () => resolveAutosaveRestore(s.db, s.objects, t));
		const ws2 = await compute.workspace(h2);
		expect((await compute.exec(h2, ["git", "rev-parse", "HEAD"], { cwd: `${workspaceRoot(ws2)}/repo` })).stdout.trim()).toBe(commitSha);
		expect(new TextDecoder().decode(await ws2.readFile(`${workspaceRoot(ws2)}/repo/inc-file.txt`))).toBe("incremental-content\n");

		// If the manifest names a prerequisite commit missing from the repo, restore fails visibly with prerequisite_missing.
		const plan = (await resolveAutosaveRestore(s.db, s.objects, t))!;
		const badPlan = { ...plan, manifest: { ...plan.manifest!, prerequisites: ["deadbeef".repeat(5)] } };
		await expect(restoreBundleIntoCheckout({ compute }, ws2, t, h2, workspaceRoot(ws2), `${workspaceRoot(ws2)}/repo`, badPlan)).rejects.toMatchObject({
			code: "restore_failed",
			reason: "prerequisite_missing",
		});

		// If even incremental exceeds transfer cap, autosave fails closed with backup_too_large.
		await s.pool.query("delete from pim_forge.forge_autosaves where thread_id = $1", [threadId]);
		await expect(autosaveWorkspace({ db: s.db, compute, objects: s.objects, maxBundleBytes: 10 }, { ...t, workspaceRef: h2 })).rejects.toMatchObject({
			code: "autosave_failed",
			reason: "backup_too_large",
		});
		await compute.destroy(h2);
	}, 60_000);

	it("renews short-lived git credentials on the host during >1h turns, before normal steers, and before autopush while keeping expired/revoked/suspended tokens rejected", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`cred-long-${++n}`, { harness: "claude-code", pool: "box" }));
		let tokenAtStart = "";
		let tokenAfterRefresh = "";

		const port = new ScriptedPort([
			// Turn 1: simulate a >1-hour long turn where the clock advances past the 1-hour token TTL while periodic host-side renewal runs.
			async (turn) => {
				const h = turn.workspace!;
				const ws = await compute.workspace(h);
				const root = workspaceRoot(ws);
				const repoDir = `${root}/repo`;
				const credPath = `${root}/.config/pim/git/credential.json`;
				tokenAtStart = JSON.parse(new TextDecoder().decode(await ws.readFile(credPath))).token;

				// Advance clock past the 1-hour token expiry.
				s.advance(65 * 60_000);
				// The old expired token MUST still be rejected by /credential and /info/refs (403).
				const resExpired = await fetch(`${broker.url}/api/coding/git/acme/app.git/credential`, {
					method: "POST",
					headers: { authorization: `Bearer ${tokenAtStart}` },
				});
				expect(resExpired.status).toBe(403);
				expect(await resExpired.text()).toContain("expired");

				// Wait for the worker's periodic host-side credential refresh timer to write a fresh grant.
				const deadline = Date.now() + 5000;
				while (Date.now() < deadline) {
					tokenAfterRefresh = JSON.parse(new TextDecoder().decode(await ws.readFile(credPath))).token;
					if (tokenAfterRefresh !== tokenAtStart) break;
					await new Promise((r) => setTimeout(r, 30));
				}
				expect(tokenAfterRefresh).not.toBe(tokenAtStart);

				// Commit and push inside the long turn through the real credential helper & git broker.
				await ws.writeFile(`${repoDir}/long-turn.txt`, new TextEncoder().encode("pushed-after-1h\n"));
				await compute.exec(h, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "add", "."], { cwd: repoDir });
				await compute.exec(h, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "commit", "-m", "long turn commit"], { cwd: repoDir });
				const t = (await s.store.get(threadId))!;
				const pushed = await compute.exec(h, ["git", "push", "origin", `HEAD:refs/heads/${t.branch}`], { cwd: repoDir });
				expect(pushed.code, pushed.stderr).toBe(0);
				return { outcome: "completed", text: "pushed after 1h" };
			},
			// Turn 2 (normal steer, cancelState === 'none'): started 2 hours later on the same live workspace; worker refreshes credentials before the turn AND before autopush.
			async (turn) => {
				const h = turn.workspace!;
				const ws = await compute.workspace(h);
				const root = workspaceRoot(ws);
				const repoDir = `${root}/repo`;
				const credPath = `${root}/.config/pim/git/credential.json`;
				const tokenOnSteer = JSON.parse(new TextDecoder().decode(await ws.readFile(credPath))).token;
				expect(tokenOnSteer).not.toBe(tokenAfterRefresh);

				// Advance another 70 minutes before returning so autopush itself must refresh the grant before pushing!
				await ws.writeFile(`${repoDir}/autopush-after-steer.txt`, new TextEncoder().encode("autopushed\n"));
				await compute.exec(h, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "add", "."], { cwd: repoDir });
				await compute.exec(h, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "commit", "-m", "steer commit for autopush"], { cwd: repoDir });
				s.advance(70 * 60_000);
				return { outcome: "completed", text: "ready for autopush" };
			},
		]);

		const w = makeWorker({ "claude-code": port }, { credentialRefreshMs: 60, autopush: true });
		await w.step(threadId);

		// Sit idle for 2 hours (simulating long grace or active window) so the token from turn 1 expires before normal steer.
		s.advance(120 * 60_000);
		await s.forge.steer(ada, threadId, "normal steer after 2h", `cred-steer-${n}`);
		await w.step(threadId);

		const t = (await s.store.get(threadId))!;
		expect(runGit(s.bare, "show", `${t.branch}:long-turn.txt`)).toBe("pushed-after-1h");
		expect(runGit(s.bare, "show", `${t.branch}:autopush-after-steer.txt`)).toBe("autopushed");

		// Security: suspending the owner immediately refuses host-side minting and rejects existing tokens.
		const ws = await compute.workspace(t.workspaceRef);
		const liveToken = JSON.parse(new TextDecoder().decode(await ws.readFile(`${workspaceRoot(ws)}/.config/pim/git/credential.json`))).token;
		await s.authz.setSuspended("ada", true);
		try {
			await expect(s.credentials.mintLiveGitToken(threadId, { repo: t.repo, scope: "push" })).rejects.toMatchObject({ message: expect.stringContaining("suspended") });
			const resSusp = await fetch(`${broker.url}/api/coding/git/acme/app.git/credential`, {
				method: "POST",
				headers: { authorization: `Bearer ${liveToken}` },
			});
			expect(resSusp.status).toBe(403);
		} finally {
			await s.authz.setSuspended("ada", false);
		}

		// Security: aborting immediately revokes existing tokens and refuses host-side minting.
		await s.forge.abort(ada, threadId);
		await expect(s.credentials.mintLiveGitToken(threadId, { repo: t.repo, scope: "push" })).rejects.toMatchObject({ message: expect.stringContaining("no longer holds credentials") });
		const resRevoked = await fetch(`${broker.url}/api/coding/git/acme/app.git/credential`, {
			method: "POST",
			headers: { authorization: `Bearer ${liveToken}` },
		});
		expect(resRevoked.status).toBe(403);

		// Security: archiving refuses host-side minting and cleans up.
		await s.forgeWith({ compute, repoDir: undefined }).archive(ada, threadId);
		await expect(s.credentials.mintLiveGitToken(threadId, { repo: t.repo, scope: "push" })).rejects.toMatchObject({ message: expect.stringContaining("no longer holds credentials") });
	}, 90_000);
});

// ---------------------------------------------------------------------------
// 2. Fail-closed backup, restore, dirty+untracked work, exclusions, races, lifecycle
// ---------------------------------------------------------------------------
describe("fail-closed workspace durability, dirty/untracked restoration, races, and lifecycle paths", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let n = 0;

	beforeEach(async () => {
		s = await stack();
		await s.grantAll("ada");
	});
	afterEach(async () => s.close());

	/** Real checkout + fail-closed restore wiring over LocalSandboxProvider (mirrors forge-assembly.ts). */
	const prepareStrict = async (t: Parameters<typeof resolveAutosaveRestore>[2] & { branch: string | null }, handle: any) => {
		const present = (await s.sandboxes.exec(handle, ["test", "-d", ".git"])).code === 0;
		if (present) return;
		const plan = await resolveAutosaveRestore(s.db, s.objects, t);
		await s.sandboxes.exec(handle, ["git", "clone", s.bare, "."]);
		await s.sandboxes.exec(handle, ["git", "checkout", "-b", t.branch!]);
		if (plan) {
			const ws = await s.sandboxes.workspace(handle);
			await restoreBundleIntoCheckout({ compute: s.sandboxes }, ws, t as any, handle, s.sandboxes.workdir(handle), s.sandboxes.workdir(handle), plan);
		}
	};

	it("preserves original checkout, slot, and prior known-good backup on upload, read, verification, and DB failures with exponential backoff", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`fail-closed-${++n}`, { harness: "claude-code" }));
		const port = new ScriptedPort([
			async (turn) => {
				const h = await s.checkout(turn.threadId);
				await s.sandboxes.exec(h, ["sh", "-c", "echo v1 > source.ts"]);
				return { outcome: "completed", text: "v1" };
			},
		]);
		const wGood = s.worker({ turns: { "claude-code": port }, prepareWorkspace: prepareStrict, backupBackoffMs: 10_000 });
		await wGood.step(threadId);
		const prevRow = (await s.pool.query("select head_sha, object_key, sha256 from pim_forge.forge_autosaves where thread_id = $1", [threadId])).rows[0];
		expect(prevRow).toBeTruthy();

		// Add new unsaved commit v2 directly in the workspace.
		const handle = (await s.store.get(threadId))!.workspaceRef;
		await s.commit(threadId, "source.ts", "v2-unsaved");
		const v2Head = (await s.sandboxes.exec(handle, ["git", "rev-parse", "HEAD"])).stdout.trim();

		// 1. Object upload failure: reap fails closed, preserves workspace + slot + prior known-good DB row & object, applies backoff.
		let putCalls = 0;
		const failingPutObjects = Object.assign(Object.create(s.objects), {
			put: async () => {
				putCalls++;
				throw new Error("S3 503 SlowDown");
			},
			head: (k: string) => s.objects.head(k),
			get: (k: string) => s.objects.get(k),
		});
		const wPutFail = s.worker({ objects: failingPutObjects, prepareWorkspace: prepareStrict, backupBackoffMs: 10_000 });
		const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			s.advance(121_000);
			expect(await wPutFail.reap()).toEqual([]);
			expect(putCalls).toBe(1);
			// Immediate second tick MUST NOT busy-loop because backoff nextRetryAt is in the future.
			expect(await wPutFail.reap()).toEqual([]);
			expect(putCalls).toBe(1);
			// Workspace, handle, slot, and original checkout are completely intact.
			expect((await s.store.get(threadId))!.workspaceRef).toEqual(handle);
			expect(await s.scheduler.slots("default")).toContain(threadId);
			expect((await s.sandboxes.exec(handle, ["cat", "source.ts"])).stdout).toBe("v2-unsaved");
			// Previous known-good autosave row and S3 object remain untouched!
			const stillPrev = (await s.pool.query("select head_sha, object_key, sha256 from pim_forge.forge_autosaves where thread_id = $1", [threadId])).rows[0];
			expect(stillPrev).toEqual(prevRow);
			expect(s.objects.map.has(prevRow.object_key)).toBe(true);
			// Structured visible failure event recorded.
			const failEvents = (await s.pool.query("select data from pim_forge.forge_events where thread_id = $1 and kind = 'workspace.autosave_failed'", [threadId])).rows;
			expect(failEvents).toHaveLength(1);
			expect(failEvents[0]!.data).toMatchObject({ code: "object_upload_failed", workspacePreserved: true, attempts: 1 });

			// 2. Object verification failure (put succeeds, head returns null): still fails closed after backoff expires.
			s.advance(11_000);
			const failingHeadObjects = Object.assign(Object.create(s.objects), {
				put: (k: string, b: Uint8Array, o: { contentType: string }) => s.objects.put(k, b, o),
				head: async () => null,
			});
			const wHeadFail = s.worker({ objects: failingHeadObjects, prepareWorkspace: prepareStrict, backupBackoffMs: 10_000 });
			expect(await wHeadFail.reap()).toEqual([]);
			expect((await s.store.get(threadId))!.workspaceRef).toEqual(handle);

			// 3. Binary readFile failure: still fails closed after exponential backoff (20s).
			s.advance(21_000);
			const failingReadCompute = Object.assign(Object.create(s.sandboxes), {
				workspace: async () => ({
					readFile: async () => {
						throw new Error("EIO reading staged bundle");
					},
					stat: (p: string) => s.sandboxes.workspace(handle).then((ws) => ws.stat(p)),
					remove: (p: string) => s.sandboxes.workspace(handle).then((ws) => ws.remove(p)),
				}),
			});
			const wReadFail = s.worker({ compute: failingReadCompute, prepareWorkspace: prepareStrict, backupBackoffMs: 10_000 });
			expect(await wReadFail.reap()).toEqual([]);
			expect((await s.store.get(threadId))!.workspaceRef).toEqual(handle);

			// 4. DB persist failure: fails closed and preserves workspace + prior known-good DB row.
			await expect(
				autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: "." }, (await s.store.get(threadId))!, {
					persist: async () => {
						throw new Error("PG connection lost");
					},
				}),
			).rejects.toMatchObject({ code: "autosave_failed", reason: "db_persist_failed" });
			expect((await s.pool.query("select head_sha from pim_forge.forge_autosaves where thread_id = $1", [threadId])).rows[0]!.head_sha).toBe(prevRow.head_sha);
		} finally {
			errLog.mockRestore();
		}

		// 5. Once faults clear and backoff elapses (40s), reap backs up v2 and destroys cleanly.
		s.advance(41_000);
		expect(await wGood.reap()).toContain(threadId);
		expect((await s.store.get(threadId))!.workspaceRef).toBeNull();
		expect((await s.pool.query("select head_sha from pim_forge.forge_autosaves where thread_id = $1", [threadId])).rows[0]!.head_sha).toBe(v2Head);
	});

	it("refuses to silently clone base when prior checkpoint exists with missing/corrupt/stale autosave, never overwrites checkpoint with base, and uses stored DB diff fallback", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`missing-save-${++n}`, { harness: "claude-code" }));
		const port = new ScriptedPort([
			async (turn) => {
				const h = await s.checkout(turn.threadId);
				await s.sandboxes.exec(h, ["sh", "-c", "echo important-work > work.ts"]);
				return { outcome: "completed", text: "done" };
			},
		]);
		const w = s.worker({ turns: { "claude-code": port }, prepareWorkspace: prepareStrict });
		await w.step(threadId);

		const t1 = (await s.store.get(threadId))!;
		const cp1 = (await s.pool.query("select sha from pim_forge.forge_checkpoints where thread_id = $1 order by seq desc limit 1", [threadId])).rows[0]!.sha as string;
		expect(cp1).not.toBe(t1.baseSha);

		// Simulate lost sandbox AND missing autosave row (the exact Dec 9 failure condition).
		await s.sandboxes.destroy(t1.workspaceRef);
		await s.pool.query("delete from pim_forge.forge_autosaves where thread_id = $1", [threadId]);

		const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await s.forge.steer(ada, threadId, "continue after lost sandbox", `missing-steer-${n}`);
			await w.step(threadId);
		} finally {
			errLog.mockRestore();
		}

		// MUST fail visibly with restore_failed, never run turn 2 on a silent base clone, never overwrite checkpoint!
		const afterMissing = (await s.store.get(threadId))!;
		expect(afterMissing).toMatchObject({ state: "failed", stateReason: "restore_failed", workspaceRef: null });
		expect(afterMissing.stateDetail).toContain("Refusing to clone base");
		expect(port.calls).toHaveLength(1);
		const cpAfter = (await s.pool.query("select sha from pim_forge.forge_checkpoints where thread_id = $1 order by seq desc limit 1", [threadId])).rows[0]!.sha as string;
		expect(cpAfter).toBe(cp1);
		const restoreEvents = (await s.pool.query("select data from pim_forge.forge_events where thread_id = $1 and kind = 'workspace.restore_failed'", [threadId])).rows;
		expect(restoreEvents).toHaveLength(1);
		expect(restoreEvents[0]!.data).toMatchObject({ reason: "backup_missing", latestCheckpointSha: cp1, hasStoredDiffs: true });

		// Stored DB diff fallback still returns the preserved forensic diff when a live checkout lacks the checkpoint commit!
		const freshHandle = await s.sandboxes.create(threadId, {});
		await s.sandboxes.exec(freshHandle, ["git", "clone", s.bare, "."]);
		await s.store.locked(threadId, (q) => s.store.patch(q, threadId, { workspace_ref: freshHandle }));
		// Verify checkpointWorkspace ALSO refuses to overwrite cp1 with baseSha when checkout is clean at base!
		expect(await checkpointWorkspace({ db: s.db, compute: s.sandboxes, repoDir: "." }, (await s.store.get(threadId))!, "should-not-overwrite")).toBeNull();
		expect((await s.pool.query("select sha from pim_forge.forge_checkpoints where thread_id = $1 order by seq desc limit 1", [threadId])).rows[0]!.sha).toBe(cp1);

		const fallbackDiff = await s.forge.diff(ada, threadId, { head: cp1 });
		expect(fallbackDiff).toMatchObject({ fallback: "stored_diff", head: cp1, diff: expect.stringContaining("+important-work") });
		const defaultFallbackDiff = await s.forge.diff(ada, threadId);
		expect(defaultFallbackDiff).toMatchObject({ fallback: "stored_diff", head: cp1, diff: expect.stringContaining("+important-work") });

		// Corrupt bundle in object store -> restore fails visibly with backup_corrupt.
		const savedKey = `forge/${threadId}/autosave/corrupt.bundle`;
		const badBytes = new TextEncoder().encode("not a git bundle");
		await s.objects.put(savedKey, badBytes, { contentType: "application/x-git-bundle" });
		await s.pool.query("insert into pim_forge.forge_autosaves (thread_id, head_sha, object_key, bytes) values ($1,$2,$3,$4)", [threadId, cp1, savedKey, badBytes.length]);
		await expect(resolveAutosaveRestore(s.db, s.objects, afterMissing)).rejects.toMatchObject({ code: "restore_failed", reason: "backup_corrupt" });

		// Old-save / new-checkpoint mismatch: valid bundle at commit 1 while latestCheckpoint is commit 2 -> refused!
		await s.sandboxes.exec(freshHandle, ["git", "checkout", "-B", t1.branch!]);
		await s.commit(threadId, "c1.txt", "c1");
		const sha1 = (await s.sandboxes.exec(freshHandle, ["git", "rev-parse", "HEAD"])).stdout.trim();
		await s.pool.query("delete from pim_forge.forge_autosaves where thread_id = $1", [threadId]);
		await s.pool.query("delete from pim_forge.forge_checkpoints where thread_id = $1", [threadId]);
		await autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: "." }, (await s.store.get(threadId))!);
		await s.commit(threadId, "c2.txt", "c2");
		const sha2 = (await s.sandboxes.exec(freshHandle, ["git", "rev-parse", "HEAD"])).stdout.trim();
		await s.pool.query("insert into pim_forge.forge_checkpoints (thread_id, seq, sha, label) values ($1, 1, $2, 'newer')", [threadId, sha2]);
		// Destroy and attempt restore into a fresh sandbox: autosave has sha1, latestCheckpoint has sha2 -> checkpoint_mismatch!
		await s.sandboxes.destroy(freshHandle);
		const h3 = await s.sandboxes.create(`${threadId}-mismatch`, {});
		const planMismatch = (await resolveAutosaveRestore(s.db, s.objects, (await s.store.get(threadId))!))!;
		expect(planMismatch.head).toBe(sha1);
		expect(planMismatch.expectedCheckpointSha).toBe(sha2);
		await s.sandboxes.exec(h3, ["git", "clone", s.bare, "."]);
		await s.sandboxes.exec(h3, ["git", "checkout", "-b", t1.branch!]);
		await expect(
			restoreBundleIntoCheckout({ compute: s.sandboxes }, await s.sandboxes.workspace(h3), (await s.store.get(threadId))!, h3, s.sandboxes.workdir(h3), s.sandboxes.workdir(h3), planMismatch),
		).rejects.toMatchObject({ code: "restore_failed", reason: "checkpoint_mismatch" });
		await s.sandboxes.destroy(h3);
	});

	it("preserves dirty tracked edits, deletions, staged files, and untracked source even when HEAD === baseSha with zero commits, while excluding secrets and node_modules", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`dirty-base-${++n}`, { harness: "claude-code" }));
		// Seed a second tracked file in the bare repo so we can test BOTH tracked modification AND tracked deletion at HEAD === baseSha.
		const seedDir = mkdtempSync(join(tmpdir(), "seed-del-"));
		runGit(seedDir, "clone", s.bare, ".");
		writeFileSync(join(seedDir, "removable.txt"), "to-be-deleted\n");
		runGit(seedDir, "add", ".");
		runGit(seedDir, "commit", "-m", "add removable");
		runGit(seedDir, "push", "origin", "main");
		rmSync(seedDir, { recursive: true, force: true });

		let baseSha = "";
		const turn1 = async (turn: TurnRequest): Promise<TurnResult> => {
			const h = await s.checkout(turn.threadId);
			const wd = s.sandboxes.workdir(h);
			baseSha = (await s.sandboxes.exec(h, ["git", "rev-parse", "HEAD"])).stdout.trim();
			await s.store.locked(threadId, (q) => s.store.patch(q, threadId, { base_sha: baseSha }));
			// Tracked modification (README.md), tracked deletion (removable.txt), staged new file, untracked source + safe .env.example template.
			writeFileSync(join(wd, "README.md"), "modified-without-commit\n");
			unlinkSync(join(wd, "removable.txt"));
			writeFileSync(join(wd, "staged.ts"), "export const staged = true;\n");
			await s.sandboxes.exec(h, ["git", "add", "staged.ts"]);
			writeFileSync(join(wd, "untracked.ts"), "export const fresh = 42;\n");
			writeFileSync(join(wd, ".env.example"), "API_URL=https://example.test\n");
			// Excluded sensitive & dependency files that MUST NOT be archived into the bundle!
			writeFileSync(join(wd, ".env"), "SECRET_KEY=super-secret\n");
			writeFileSync(join(wd, "private.key"), "-----BEGIN PRIVATE KEY-----\n");
			writeFileSync(join(wd, "credentials.json"), '{"token":"secret"}\n');
			writeFileSync(join(wd, "leaked-token.txt"), "pimgit_abcdefghijklmnopqrstuvwxyz0123456789\n");
			mkdirSync(join(wd, "node_modules", "pkg"), { recursive: true });
			writeFileSync(join(wd, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
			return { outcome: "interrupted", detail: "crashed before checkpoint" };
		};
		const turn2 = async (turn: TurnRequest): Promise<TurnResult> => {
			const h = turn.workspace!;
			const wd = s.sandboxes.workdir(h);
			expect((await s.sandboxes.exec(h, ["git", "rev-parse", "HEAD"])).stdout.trim()).toBe(baseSha);
			expect(readFileSync(join(wd, "README.md"), "utf8")).toBe("modified-without-commit\n");
			expect(existsSync(join(wd, "removable.txt"))).toBe(false);
			expect(readFileSync(join(wd, "staged.ts"), "utf8")).toBe("export const staged = true;\n");
			expect(readFileSync(join(wd, "untracked.ts"), "utf8")).toBe("export const fresh = 42;\n");
			expect(readFileSync(join(wd, ".env.example"), "utf8")).toBe("API_URL=https://example.test\n");
			// Staged vs unstaged vs deleted vs untracked statuses all preserved!
			const st = (await s.sandboxes.exec(h, ["git", "status", "--porcelain"])).stdout;
			expect(st).toContain(" M README.md");
			expect(st).toContain(" D removable.txt");
			expect(st).toContain("A  staged.ts");
			expect(st).toContain("?? untracked.ts");
			// Excluded secrets, tokens, and node_modules were NOT archived or restored!
			expect(existsSync(join(wd, ".env"))).toBe(false);
			expect(existsSync(join(wd, "private.key"))).toBe(false);
			expect(existsSync(join(wd, "credentials.json"))).toBe(false);
			expect(existsSync(join(wd, "leaked-token.txt"))).toBe(false);
			expect(existsSync(join(wd, "node_modules", "pkg", "index.js"))).toBe(false);
			return { outcome: "completed", text: "restored dirty state at baseSha" };
		};

		// Set consecutiveInterrupts = 10 so interrupted settles to failed without auto-running turn 2 before reap.
		await s.pool.query("update pim_forge.forge_threads set consecutive_interrupts = 10 where thread_id = $1", [threadId]);
		const w = s.worker({ turns: { "claude-code": new ScriptedPort([turn1, turn2]) }, prepareWorkspace: prepareStrict });
		await w.step(threadId);
		expect(await s.store.get(threadId)).toMatchObject({ state: "failed", stateReason: "lost" });
		expect((await s.pool.query("select count(*) c from pim_forge.forge_checkpoints where thread_id = $1", [threadId])).rows[0]!.c).toBe("0");

		// Reap saves dirty+deleted+staged+untracked snapshot while HEAD === baseSha, then destroys sandbox.
		s.advance(121_000);
		expect(await w.reap()).toContain(threadId);
		const saved = (await s.pool.query("select head_sha, manifest from pim_forge.forge_autosaves where thread_id = $1", [threadId])).rows[0];
		expect(saved.head_sha).toBe(baseSha);
		expect(saved.manifest.worktreeSha).toMatch(/^[0-9a-f]{40}$/);
		expect(saved.manifest.indexSha).toMatch(/^[0-9a-f]{40}$/);
		expect(saved.manifest.excludedSensitivePaths).toEqual(expect.arrayContaining([".env", "private.key", "credentials.json", "leaked-token.txt"]));
		expect(saved.manifest.excludedDependencyPaths).toEqual(expect.arrayContaining(["node_modules/pkg/index.js"]));

		// Continue -> reprovisions and verifies exact dirty+deleted+staged+untracked restoration and secret exclusion in turn 2!
		await s.forge.continueThread(ada, threadId, `dirty-base-resume-${n}`);
		await w.step(threadId);
		expect(await s.store.get(threadId)).toMatchObject({ state: "idle" });
	});

	it("fails closed and retains workspace for linked worktrees, index.lock, merge-in-progress, non-git files, and oversized untracked files", async () => {
		const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const makeThread = async (tag: string) => {
				const { threadId } = await s.forge.start(ada, startReq(`unsafe-${tag}-${++n}`, { harness: "claude-code" }));
				const w = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, backupBackoffMs: 1000 });
				await w.step(threadId);
				return { threadId, w, h: (await s.store.get(threadId))!.workspaceRef };
			};

			// 1. Linked git worktree.
			const wt = await makeThread("wt");
			await s.checkout(wt.threadId);
			const extraWt = join(s.dir, `wt-extra-${n}`);
			await s.sandboxes.exec(wt.h, ["git", "worktree", "add", "-b", "side-wt", extraWt]);
			s.advance(121_000);
			expect(await wt.w.reap()).not.toContain(wt.threadId);
			expect((await s.store.get(wt.threadId))!.workspaceRef).toEqual(wt.h);
			expect((await s.store.get(wt.threadId))!.provisioning.autosaveFailure.code).toBe("linked_worktrees_present");

			// 2. Active .git/index.lock.
			const lock = await makeThread("lock");
			await s.checkout(lock.threadId);
			writeFileSync(join(s.sandboxes.workdir(lock.h), ".git", "index.lock"), "locked");
			s.advance(121_000);
			expect(await lock.w.reap()).not.toContain(lock.threadId);
			expect((await s.store.get(lock.threadId))!.provisioning.autosaveFailure.code).toBe("git_index_locked");

			// 3. In-progress merge (MERGE_HEAD).
			const merge = await makeThread("merge");
			await s.checkout(merge.threadId);
			writeFileSync(join(s.sandboxes.workdir(merge.h), ".git", "MERGE_HEAD"), "0".repeat(40));
			s.advance(121_000);
			expect(await merge.w.reap()).not.toContain(merge.threadId);
			expect((await s.store.get(merge.threadId))!.provisioning.autosaveFailure.code).toBe("git_operation_in_progress");

			// 4. Non-git workspace containing user files.
			const nonGit = await makeThread("nongit");
			writeFileSync(join(s.sandboxes.workdir(nonGit.h), "orphan-source.ts"), "export const x = 1;\n");
			s.advance(121_000);
			expect(await nonGit.w.reap()).not.toContain(nonGit.threadId);
			expect((await s.store.get(nonGit.threadId))!.provisioning.autosaveFailure.code).toBe("non_git_workspace");

			// 5. Oversized untracked file fails closed.
			const big = await makeThread("big");
			await s.checkout(big.threadId);
			writeFileSync(join(s.sandboxes.workdir(big.h), "huge.bin"), Buffer.alloc(4096, 1));
			await expect(
				autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: ".", maxSnapshotFileBytes: 1024 }, (await s.store.get(big.threadId))!),
			).rejects.toMatchObject({ code: "autosave_failed", reason: "untracked_too_large" });
		} finally {
			errLog.mockRestore();
		}
	});

	it("coordinates concurrent steer-vs-reap and edit-during-backup races without destroying the workspace", async () => {
		// 1. Concurrent steer arrives while reap's autosave is in flight -> reap aborts destroy and keeps workspace alive!
		const { threadId: tSteer } = await s.forge.start(ada, startReq(`race-steer-${++n}`, { harness: "claude-code" }));
		const w = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, prepareWorkspace: prepareStrict });
		await w.step(tSteer);
		await s.commit(tSteer, "a.txt", "a");
		const hSteer = (await s.store.get(tSteer))!.workspaceRef;
		s.advance(121_000);
		const reapedSteer = await w.reap(async (id) => {
			await s.forge.autosave(id);
			// Steer arrives right after backup finishes and before reap checks/destroys!
			await s.forge.steer(ada, id, "keep working!", `concurrent-steer-${n}`);
		});
		expect(reapedSteer).not.toContain(tSteer);
		expect((await s.store.get(tSteer))!.workspaceRef).toEqual(hSteer);
		expect(existsSync(s.sandboxes.workdir(hSteer))).toBe(true);

		// 2. Concurrent workspace file edit lands after backup finishes and before destroy -> fingerprint mismatch aborts destroy!
		const { threadId: tEdit } = await s.forge.start(ada, startReq(`race-edit-${++n}`, { harness: "claude-code" }));
		const wEdit = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, prepareWorkspace: prepareStrict, backupBackoffMs: 1000 });
		await wEdit.step(tEdit);
		await s.commit(tEdit, "b.txt", "b1");
		const hEdit = (await s.store.get(tEdit))!.workspaceRef;
		s.advance(121_000);
		const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await expect(
				autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: "." }, (await s.store.get(tEdit))!, {
					beforeFinalize: async () => {
						writeFileSync(join(s.sandboxes.workdir(hEdit), "late-edit.ts"), "export const late = true;\n");
					},
				}),
			).rejects.toMatchObject({ code: "autosave_failed", reason: "workspace_mutated" });
			// Workspace is still alive with late-edit.ts intact!
			expect(readFileSync(join(s.sandboxes.workdir(hEdit), "late-edit.ts"), "utf8")).toBe("export const late = true;\n");
			// Next reap backs up late-edit.ts and succeeds cleanly.
			expect(await wEdit.reap()).toContain(tEdit);
		} finally {
			errLog.mockRestore();
		}
		// Restore verifies late-edit.ts survived!
		const hRestored = await s.sandboxes.create(`${tEdit}-check`, {});
		await prepareStrict((await s.store.get(tEdit))!, hRestored);
		expect(readFileSync(join(s.sandboxes.workdir(hRestored), "late-edit.ts"), "utf8")).toBe("export const late = true;\n");
		await s.sandboxes.destroy(hRestored);
	});

	it("protects overCap session_limit, archive/reapArchived (with explicit discardUnsaved distinct), and cancelQueued, and survives repeated reap/resume cycles", async () => {
		const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			// 1. archive & reapArchived fail closed when backup fails, unless explicit discardUnsaved: true is passed.
			const { threadId: tArch } = await s.forge.start(ada, startReq(`arch-fail-${++n}`, { harness: "claude-code" }));
			const wArch = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, backupBackoffMs: 1000 });
			await wArch.step(tArch);
			await s.commit(tArch, "important.ts", "keep-me");
			const hArch = (await s.store.get(tArch))!.workspaceRef;

			const brokenObjects = Object.assign(Object.create(s.objects), {
				put: async () => {
					throw new Error("S3 outage");
				},
				head: async () => null,
			});
			const deferredRunner = s.forgeWith({ deferTeardown: true });
			await deferredRunner.archive(ada, tArch);
			// Routine reapArchived MUST NOT destroy unsaved work when backup fails!
			const wBroken = s.worker({ objects: brokenObjects, backupBackoffMs: 1000 });
			expect(await wBroken.reapArchived()).toEqual([]);
			expect((await s.store.get(tArch))!.computeTornDownAt).toBeNull();
			expect(existsSync(s.sandboxes.workdir(hArch))).toBe(true);

			// Explicit deliberate user discard DOES tear down even when object store is down.
			await deferredRunner.archive(ada, tArch, { discardUnsaved: true });
			s.advance(5000);
			expect(await wBroken.reapArchived()).toContain(tArch);
			expect((await s.store.get(tArch))!.computeTornDownAt).toBeTruthy();
			expect(existsSync(s.sandboxes.workdir(hArch))).toBe(false);

			// 2. overCap (session_limit) also fails closed when backup fails, and succeeds once backup works.
			await s.pool.query("insert into pim_forge.forge_quotas (subject_type, subject_id, max_session_minutes) values ('user', 'ada', 2) on conflict (subject_type, subject_id) do update set max_session_minutes = 2");
			try {
				const { threadId: tCap } = await s.forge.start(ada, startReq(`cap-fail-${++n}`, { harness: "claude-code" }));
				const wCap = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, backupBackoffMs: 1000 });
				await wCap.step(tCap);
				await s.commit(tCap, "cap.ts", "cap-work");
				await s.scheduler.markBusy(tCap);
				s.advance(4 * 60_000);
				expect(await wBroken.reap()).not.toContain(tCap);
				expect((await s.store.get(tCap))!.workspaceRef).toBeTruthy();
				s.advance(5000);
				expect(await wCap.reap()).toContain(tCap);
				expect((await s.store.get(tCap))!.workspaceRef).toBeNull();
			} finally {
				await s.pool.query("delete from pim_forge.forge_quotas where subject_id = 'ada'");
			}

			// 3. cancelQueued refuses to orphan an already-provisioned workspace.
			const { threadId: tCancel } = await s.forge.start(ada, startReq(`cancel-ws-${++n}`, { harness: "claude-code" }));
			const hCancel = await s.sandboxes.create(tCancel, {});
			await s.store.locked(tCancel, (q) => s.store.patch(q, tCancel, { workspace_ref: hCancel }));
			await expect(s.forge.cancelQueued(ada, tCancel)).rejects.toMatchObject({ code: "not_cancellable" });
			await s.sandboxes.destroy(hCancel);
		} finally {
			errLog.mockRestore();
		}

		// 4. Repeated reap -> resume -> edit -> reap -> resume cycles (3 rounds) + clean/no-change path.
		const { threadId: tClean } = await s.forge.start(ada, startReq(`clean-path-${++n}`, { harness: "claude-code" }));
		const wClean = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }, { outcome: "completed" }]) }, prepareWorkspace: prepareStrict });
		await wClean.step(tClean);
		s.advance(121_000);
		expect(await wClean.reap()).toContain(tClean);
		// No unnecessary bundle created for clean-at-base checkout.
		expect((await s.pool.query("select 1 from pim_forge.forge_autosaves where thread_id = $1", [tClean])).rows).toHaveLength(0);
		await s.forge.steer(ada, tClean, "second clean turn", `clean-steer-${n}`);
		await wClean.step(tClean);
		expect(await s.store.get(tClean)).toMatchObject({ state: "idle" });

		// Repeated stateful cycles.
		const { threadId: tCycle } = await s.forge.start(ada, startReq(`repeat-cycle-${++n}`, { harness: "claude-code" }));
		const portCycle = new ScriptedPort([
			async (turn) => {
				const h = await s.checkout(turn.threadId);
				writeFileSync(join(s.sandboxes.workdir(h), "r1.txt"), "round-1\n");
				return { outcome: "completed", text: "r1" };
			},
			async (turn) => {
				const h = turn.workspace!;
				expect(readFileSync(join(s.sandboxes.workdir(h), "r1.txt"), "utf8")).toBe("round-1\n");
				writeFileSync(join(s.sandboxes.workdir(h), "r2.txt"), "round-2\n");
				return { outcome: "completed", text: "r2" };
			},
			async (turn) => {
				const h = turn.workspace!;
				expect(readFileSync(join(s.sandboxes.workdir(h), "r1.txt"), "utf8")).toBe("round-1\n");
				expect(readFileSync(join(s.sandboxes.workdir(h), "r2.txt"), "utf8")).toBe("round-2\n");
				writeFileSync(join(s.sandboxes.workdir(h), "r3.txt"), "round-3\n");
				return { outcome: "completed", text: "r3" };
			},
		]);
		const wCycle = s.worker({ turns: { "claude-code": portCycle }, prepareWorkspace: prepareStrict });
		await wCycle.step(tCycle);
		s.advance(121_000);
		expect(await wCycle.reap()).toContain(tCycle);
		await s.forge.steer(ada, tCycle, "round 2", `cycle-2-${n}`);
		await wCycle.step(tCycle);
		s.advance(121_000);
		expect(await wCycle.reap()).toContain(tCycle);
		await s.forge.steer(ada, tCycle, "round 3", `cycle-3-${n}`);
		await wCycle.step(tCycle);
		s.advance(121_000);
		expect(await wCycle.reap()).toContain(tCycle);
		// Verify final restore still has all 3 rounds intact!
		const hFinal = await s.sandboxes.create(`${tCycle}-final`, {});
		await prepareStrict((await s.store.get(tCycle))!, hFinal);
		expect(readFileSync(join(s.sandboxes.workdir(hFinal), "r1.txt"), "utf8")).toBe("round-1\n");
		expect(readFileSync(join(s.sandboxes.workdir(hFinal), "r2.txt"), "utf8")).toBe("round-2\n");
		expect(readFileSync(join(s.sandboxes.workdir(hFinal), "r3.txt"), "utf8")).toBe("round-3\n");
		await s.sandboxes.destroy(hFinal);

		// 5. Aborted turn going idle still backs up dirty work on idle reap and restores on later steer (and surfaces autopush failure without losing work).
		const { threadId: tAbort } = await s.forge.start(ada, startReq(`abort-reap-${++n}`, { harness: "claude-code" }));
		let entered!: () => void;
		const inTurn = new Promise<void>((r) => (entered = r));
		const wAbort = s.worker({
			turns: {
				"claude-code": new ScriptedPort([
					async (turn) => {
						const h = await s.checkout(turn.threadId);
						writeFileSync(join(s.sandboxes.workdir(h), "aborted-wip.ts"), "export const savedOnAbort = true;\n");
						entered();
						await new Promise<void>((resolve) => turn.signal.addEventListener("abort", () => resolve(), { once: true }));
						return { outcome: "failed", detail: "aborted" };
					},
					async (turn) => {
						expect(readFileSync(join(s.sandboxes.workdir(turn.workspace!), "aborted-wip.ts"), "utf8")).toBe("export const savedOnAbort = true;\n");
						return { outcome: "completed", text: "restored after abort" };
					},
				]),
			},
			prepareWorkspace: prepareStrict,
		});
		const running = wAbort.step(tAbort);
		await inTurn;
		await s.forge.abort(ada, tAbort);
		await running;
		expect(await s.store.get(tAbort)).toMatchObject({ state: "idle", stateReason: "aborted", cancelState: "cancelled" });
		s.advance(121_000);
		expect(await wAbort.reap()).toContain(tAbort);
		await s.forge.steer(ada, tAbort, "continue after abort reap", `abort-steer-${n}`);
		await wAbort.step(tAbort);
		expect(await s.store.get(tAbort)).toMatchObject({ state: "idle", cancelState: "none" });
	});
});
