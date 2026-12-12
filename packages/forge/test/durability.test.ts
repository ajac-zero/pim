// End-to-end durability and credential-lifetime regressions through the composed Forge, ForgeWorker, prepareCheckout, gitBroker, CodingBoxWorkspaceProvider, and real workspace-agentd stack.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CodingBoxWorkspaceProvider } from "@pim/coding/workspace/coding-box";
import { WorkspaceBusyError, workspaceRoot } from "@pim/coding/workspace/types";
import { LeaseLostError } from "../src/errors";
import { autosaveWorkspace, checkpointWorkspace, resolveAutosaveRestore } from "../src/checkpoint";
import { CHECKOUT_READY_FILE, RESTORE_IN_PROGRESS_FILE, prepareCheckout, refreshGitCredentials, restoreBundleIntoCheckout } from "../src/git-checkout";
import { gitBroker } from "../src/http/git-broker";
import { LocalSandboxProvider } from "../src/local-sandbox";
import { type TurnRequest, type TurnResult } from "../src/ports";
import { WorkspaceAgentComputeProvider } from "../src/workspace-agent";
import { GitHttpHost } from "./git-http-backend";
import { serve } from "./serve";
import { ScriptedPort, ada, stack, startReq } from "./stack";

// Hermetic: local bare repositories on disk only, never the host's git config or its credential helpers. HOME and the
// global config file live under the caller's own private temporary directory, so nothing shared is read or written.
const runGit = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: { PATH: process.env.PATH!, HOME: cwd, GIT_CONFIG_GLOBAL: join(cwd, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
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
	/**
	 * Agentd hands its own environment (captured when it is created) to every session command, overriding only HOME.
	 * Seal it before creation: inherited GIT_CONFIG_* could otherwise inject a host credential helper into session git
	 * — pairs via GIT_CONFIG_KEY_n/VALUE_n, command parameters via GIT_CONFIG_PARAMETERS, scopes via
	 * GIT_CONFIG_SYSTEM/GLOBAL/GIT_CONFIG and the XDG global config. The session's own HOME/global (where the broker
	 * helper config lives) is untouched: with GLOBAL and XDG unset, git falls back to $HOME/.gitconfig as intended.
	 * Every changed key is snapshotted and restored in afterAll's finally, and on agentd startup failure.
	 */
	const AGENTD_ENV_KEYS = ["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_GLOBAL", "GIT_CONFIG", "XDG_CONFIG_HOME"] as const;
	let priorAgentdEnv: Record<string, string | undefined> | undefined;
	const sealAgentdEnv = () => {
		priorAgentdEnv = {};
		for (const key of Object.keys(process.env)) if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) priorAgentdEnv[key] = process.env[key];
		for (const key of AGENTD_ENV_KEYS) priorAgentdEnv[key] = process.env[key];
		process.env.GIT_CONFIG_NOSYSTEM = "1";
		process.env.GIT_CONFIG_COUNT = "0";
		process.env.GIT_CONFIG_PARAMETERS = "";
		process.env.GIT_CONFIG_SYSTEM = "/dev/null";
		delete process.env.GIT_CONFIG_GLOBAL;
		delete process.env.GIT_CONFIG;
		delete process.env.XDG_CONFIG_HOME;
		for (const key of Object.keys(process.env)) if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) delete process.env[key];
	};
	const restoreAgentdEnv = () => {
		if (!priorAgentdEnv) return;
		for (const key of new Set([...AGENTD_ENV_KEYS, ...Object.keys(priorAgentdEnv)])) {
			const value = priorAgentdEnv[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};

	beforeAll(async () => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "forge-durability-box-")));
		sessionsDir = join(dir, "sessions");
		const agentdPath = pathToFileURL(join(import.meta.dirname, "../../../services/workspace-agentd/server.mjs")).href;
		const { createAgentd } = (await import(/* @vite-ignore */ agentdPath)) as { createAgentd(config: Record<string, unknown>): Promise<Server> };
		sealAgentdEnv();
		try {
			// Default maxOutputBytes (4 MiB) is deliberately left untouched to match production agentd.
			agentdServer = await createAgentd({ token: AGENTD_TOKEN, root: sessionsDir, sessionsRoot: sessionsDir });
		} catch (error) {
			restoreAgentdEnv();
			throw error;
		}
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
		try {
			await broker.stop();
			await gitHost.stop();
			await new Promise<void>((resolve) => agentdServer.close(() => resolve()));
			await s.close();
		} finally {
			restoreAgentdEnv();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("seals inherited git config injection out of the environment agentd hands to sessions", () => {
		// Agentd captured process.env when beforeAll created it, after sealing; a session command inherits these
		// values beside its own HOME. If the sealing is removed, this fails before any session git command runs.
		expect(process.env.GIT_CONFIG_NOSYSTEM).toBe("1");
		expect(process.env.GIT_CONFIG_COUNT).toBe("0");
		expect(process.env.GIT_CONFIG_PARAMETERS).toBe("");
		expect("GIT_CONFIG_GLOBAL" in process.env).toBe(false);
		expect("XDG_CONFIG_HOME" in process.env).toBe(false);
		expect(Object.keys(process.env).filter((key) => /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key))).toEqual([]);
		// Config-read only (no credential helper is invoked): with the sealed env and an empty private HOME, git
		// resolves no credential helper from system, XDG, global or local scope.
		const home = mkdtempSync(join(tmpdir(), "forge-agentd-env-"));
		try {
			let status: number | undefined;
			let stdout = "";
			try {
				stdout = execFileSync("git", ["config", "--get-all", "credential.helper"], { cwd: home, env: { ...process.env, HOME: home }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
			} catch (error) {
				status = (error as { status?: number }).status;
				stdout = String((error as { stdout?: unknown }).stdout ?? "");
			}
			expect(status).toBe(1);
			expect(stdout).not.toContain("osxkeychain");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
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

		// Mismatched manifest prerequisites vs bundle header fails visibly as backup_corrupt.
		const plan = (await resolveAutosaveRestore(s.db, s.objects, t))!;
		const mismatchedPlan = { ...plan, manifest: { ...plan.manifest!, prerequisites: ["deadbeef".repeat(5)] } };
		await expect(restoreBundleIntoCheckout({ compute }, ws2, t, h2, workspaceRoot(ws2), `${workspaceRoot(ws2)}/repo`, mismatchedPlan)).rejects.toMatchObject({
			code: "restore_failed",
			reason: "backup_corrupt",
		});

		// Real prerequisite_missing: restoring the valid incremental bundle into a repo that truly lacks t.baseSha fails visibly with prerequisite_missing.
		const hUnrelated = await compute.create(`${threadId}-no-prereq`, {});
		const wsUnrelated = await compute.workspace(hUnrelated);
		const unrelatedRepo = `${workspaceRoot(wsUnrelated)}/repo`;
		await compute.exec(hUnrelated, ["git", "init", "-q", "-b", "main", unrelatedRepo], { cwd: workspaceRoot(wsUnrelated) });
		await wsUnrelated.writeFile(`${unrelatedRepo}/other.txt`, new TextEncoder().encode("unrelated\n"));
		await compute.exec(hUnrelated, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "add", "."], { cwd: unrelatedRepo });
		await compute.exec(hUnrelated, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "commit", "-qm", "unrelated"], { cwd: unrelatedRepo });
		await expect(restoreBundleIntoCheckout({ compute }, wsUnrelated, t, hUnrelated, workspaceRoot(wsUnrelated), unrelatedRepo, plan)).rejects.toMatchObject({
			code: "restore_failed",
			reason: "prerequisite_missing",
		});
		await compute.destroy(hUnrelated);

		// If even incremental exceeds transfer cap, autosave fails closed with backup_too_large.
		await s.pool.query("delete from pim_forge.forge_autosaves where thread_id = $1", [threadId]);
		await expect(autosaveWorkspace({ db: s.db, compute, objects: s.objects, maxBundleBytes: 10 }, { ...t, workspaceRef: h2 })).rejects.toMatchObject({
			code: "autosave_failed",
			reason: "backup_too_large",
		});
		await compute.destroy(h2);
	}, 60_000);

	it("never bypasses restore on retry after an interrupted clone or partial restore, while preserving new edits on a completed checkout", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`retry-bypass-${++n}`, { harness: "claude-code", pool: "box" }));
		let savedHead = "";
		const port = new ScriptedPort([
			async (turn) => {
				const h = turn.workspace!;
				const ws = await compute.workspace(h);
				const repoDir = `${workspaceRoot(ws)}/repo`;
				await ws.writeFile(`${repoDir}/restored-commit.ts`, new TextEncoder().encode("export const committed = true;\n"));
				await compute.exec(h, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "add", "."], { cwd: repoDir });
				await compute.exec(h, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "commit", "-qm", "saved work"], { cwd: repoDir });
				savedHead = (await compute.exec(h, ["git", "rev-parse", "HEAD"], { cwd: repoDir })).stdout.trim();
				await ws.writeFile(`${repoDir}/staged-wip.ts`, new TextEncoder().encode("export const staged = 1;\n"));
				await compute.exec(h, ["git", "add", "staged-wip.ts"], { cwd: repoDir });
				await ws.writeFile(`${repoDir}/untracked-wip.ts`, new TextEncoder().encode("export const untracked = 2;\n"));
				return { outcome: "interrupted", detail: "stopped before checkpoint" };
			},
		]);
		await s.pool.query("update pim_forge.forge_threads set consecutive_interrupts = 10 where thread_id = $1", [threadId]);
		const w = makeWorker({ "claude-code": port });
		await w.step(threadId);
		s.advance(121_000);
		expect(await w.reap()).toContain(threadId);
		const t = (await s.store.get(threadId))!;
		const deps = { compute, credentials: s.credentials, publicUrl: broker.url };

		// 1. Interrupted right after `git clone` (repo/.git exists at baseSha, NO pim-checkout-ready.json).
		const hCloneInterrupt = await compute.create(`${threadId}-int1`, {});
		const ws1 = await compute.workspace(hCloneInterrupt);
		const root1 = workspaceRoot(ws1);
		const repo1 = `${root1}/repo`;
		// Perform a clean clone at base without running restore or writing the ready marker.
		await prepareCheckout(deps, { ...t, baseSha: null }, hCloneInterrupt, null);
		await ws1.remove(`${repo1}/.git/${CHECKOUT_READY_FILE}`);
		expect((await compute.exec(hCloneInterrupt, ["git", "rev-parse", "HEAD"], { cwd: repo1 })).stdout.trim()).toBe(t.baseSha);
		// Retry MUST NOT return early on existing `.git`: it must complete restore and write ready marker!
		await prepareCheckout(deps, t, hCloneInterrupt, () => resolveAutosaveRestore(s.db, s.objects, t));
		expect((await compute.exec(hCloneInterrupt, ["git", "rev-parse", "HEAD"], { cwd: repo1 })).stdout.trim()).toBe(savedHead);
		expect(new TextDecoder().decode(await ws1.readFile(`${repo1}/staged-wip.ts`))).toBe("export const staged = 1;\n");
		expect(new TextDecoder().decode(await ws1.readFile(`${repo1}/untracked-wip.ts`))).toBe("export const untracked = 2;\n");
		expect((await compute.exec(hCloneInterrupt, ["git", "status", "--porcelain"], { cwd: repo1 })).stdout).toContain("A  staged-wip.ts");
		expect(existsSync(`${repo1}/.git/${CHECKOUT_READY_FILE}`)).toBe(true);
		expect(existsSync(`${repo1}/.git/${RESTORE_IN_PROGRESS_FILE}`)).toBe(false);

		// 2. Completed checkout with newly created user edits MUST NOT be destructively overwritten on subsequent prepareCheckout.
		await ws1.writeFile(`${repo1}/new-user-edit.ts`, new TextEncoder().encode("export const keepMe = true;\n"));
		await prepareCheckout(deps, t, hCloneInterrupt, () => resolveAutosaveRestore(s.db, s.objects, t));
		expect(new TextDecoder().decode(await ws1.readFile(`${repo1}/new-user-edit.ts`))).toBe("export const keepMe = true;\n");

		// 3a. Interrupted mid-restore WITH new/unknown user files written afterward (`new-user-edit.ts`, `fresh-config.json`):
		//     Marker alone does NOT authorize wiping live bytes! Retry MUST FAIL CLOSED and preserve EVERY unknown file untouched!
		await ws1.remove(`${repo1}/.git/${CHECKOUT_READY_FILE}`);
		await ws1.writeFile(`${repo1}/.git/${RESTORE_IN_PROGRESS_FILE}`, new TextEncoder().encode(JSON.stringify({ threadId, head: savedHead, baselineHead: t.baseSha, startedAt: Date.now() })));
		await ws1.writeFile(`${repo1}/fresh-config.json`, new TextEncoder().encode('{"unique":true}\n'));
		await expect(prepareCheckout(deps, t, hCloneInterrupt, () => resolveAutosaveRestore(s.db, s.objects, t))).rejects.toMatchObject({
			code: "restore_failed",
			reason: "backup_inconsistent",
		});
		expect(new TextDecoder().decode(await ws1.readFile(`${repo1}/new-user-edit.ts`))).toBe("export const keepMe = true;\n");
		expect(new TextDecoder().decode(await ws1.readFile(`${repo1}/fresh-config.json`))).toBe('{"unique":true}\n');

		// 3b. Genuine partial interrupted restore containing ONLY proven snapshot-owned files (no unknown bytes):
		//     After removing the two unknown user files, leaving snapshot-owned `staged-wip.ts` and `untracked-wip.ts` on disk at baseSha with inProgressMarker,
		//     retry proves every file matches snapshot blobs, completes restore, removes inProgressMarker, and writes readyMarker!
		await ws1.remove(`${repo1}/new-user-edit.ts`);
		await ws1.remove(`${repo1}/fresh-config.json`);
		await compute.exec(hCloneInterrupt, ["git", "reset", "--hard", t.baseSha!], { cwd: repo1 });
		// Leave snapshot-owned `untracked-wip.ts` on disk as partial output from interrupted worktree application.
		await ws1.writeFile(`${repo1}/untracked-wip.ts`, new TextEncoder().encode("export const untracked = 2;\n"));
		await prepareCheckout(deps, t, hCloneInterrupt, () => resolveAutosaveRestore(s.db, s.objects, t));
		expect((await compute.exec(hCloneInterrupt, ["git", "rev-parse", "HEAD"], { cwd: repo1 })).stdout.trim()).toBe(savedHead);
		expect(new TextDecoder().decode(await ws1.readFile(`${repo1}/staged-wip.ts`))).toBe("export const staged = 1;\n");
		expect(new TextDecoder().decode(await ws1.readFile(`${repo1}/untracked-wip.ts`))).toBe("export const untracked = 2;\n");
		expect(existsSync(`${repo1}/.git/${RESTORE_IN_PROGRESS_FILE}`)).toBe(false);
		expect(existsSync(`${repo1}/.git/${CHECKOUT_READY_FILE}`)).toBe(true);

		// 3c. Colliding gitignored file at base clone: an ignored file whose path collides with an incoming tracked/worktree snapshot file (`restored-commit.ts`)
		//     MUST FAIL CLOSED rather than letting checkout/read-tree overwrite the unique local ignored file!
		await ws1.remove(`${repo1}/.git/${CHECKOUT_READY_FILE}`);
		await compute.exec(hCloneInterrupt, ["git", "reset", "--hard", t.baseSha!], { cwd: repo1 });
		await compute.exec(hCloneInterrupt, ["git", "clean", "-fd"], { cwd: repo1 });
		await ws1.writeFile(`${repo1}/.git/info/exclude`, new TextEncoder().encode("restored-commit.ts\nlocal-notes.txt\n"));
		await ws1.writeFile(`${repo1}/restored-commit.ts`, new TextEncoder().encode("unique-ignored-local-copy\n"));
		await ws1.writeFile(`${repo1}/local-notes.txt`, new TextEncoder().encode("non-colliding-notes\n"));
		await expect(prepareCheckout(deps, t, hCloneInterrupt, () => resolveAutosaveRestore(s.db, s.objects, t))).rejects.toMatchObject({
			code: "restore_failed",
			reason: "backup_inconsistent",
		});
		expect(new TextDecoder().decode(await ws1.readFile(`${repo1}/restored-commit.ts`))).toBe("unique-ignored-local-copy\n");
		expect(new TextDecoder().decode(await ws1.readFile(`${repo1}/local-notes.txt`))).toBe("non-colliding-notes\n");

		// 3d. Removing only the colliding ignored file leaves non-colliding ignored `local-notes.txt`: restore now succeeds AND `local-notes.txt` survives untouched!
		await ws1.remove(`${repo1}/restored-commit.ts`);
		await prepareCheckout(deps, t, hCloneInterrupt, () => resolveAutosaveRestore(s.db, s.objects, t));
		expect((await compute.exec(hCloneInterrupt, ["git", "rev-parse", "HEAD"], { cwd: repo1 })).stdout.trim()).toBe(savedHead);
		expect(new TextDecoder().decode(await ws1.readFile(`${repo1}/local-notes.txt`))).toBe("non-colliding-notes\n");

		// 3e. Interrupted restore followed by a brand-new `git commit` (completely clean `git status`!):
		//     MUST FAIL CLOSED rather than silently rewinding HEAD back to `plan.head`!
		await ws1.remove(`${repo1}/.git/${CHECKOUT_READY_FILE}`);
		await ws1.writeFile(`${repo1}/.git/${RESTORE_IN_PROGRESS_FILE}`, new TextEncoder().encode(JSON.stringify({ threadId, head: savedHead, baselineHead: t.baseSha, startedAt: Date.now() })));
		await compute.exec(hCloneInterrupt, ["git", "reset", "--hard", savedHead], { cwd: repo1 });
		await compute.exec(hCloneInterrupt, ["git", "clean", "-fd"], { cwd: repo1 });
		await ws1.writeFile(`${repo1}/committed-after-interrupt.ts`, new TextEncoder().encode("export const committedAfter = true;\n"));
		await compute.exec(hCloneInterrupt, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "add", "committed-after-interrupt.ts"], { cwd: repo1 });
		await compute.exec(hCloneInterrupt, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "commit", "-qm", "new commit after interrupt"], { cwd: repo1 });
		const newCommitSha = (await compute.exec(hCloneInterrupt, ["git", "rev-parse", "HEAD"], { cwd: repo1 })).stdout.trim();
		expect((await compute.exec(hCloneInterrupt, ["git", "status", "--porcelain"], { cwd: repo1 })).stdout.trim()).toBe("");
		await expect(prepareCheckout(deps, t, hCloneInterrupt, () => resolveAutosaveRestore(s.db, s.objects, t))).rejects.toMatchObject({
			code: "restore_failed",
			reason: "backup_inconsistent",
		});
		expect((await compute.exec(hCloneInterrupt, ["git", "rev-parse", "HEAD"], { cwd: repo1 })).stdout.trim()).toBe(newCommitSha);
		expect(new TextDecoder().decode(await ws1.readFile(`${repo1}/committed-after-interrupt.ts`))).toBe("export const committedAfter = true;\n");

		// 3f. Interrupted restore with unique staged-only index bytes while working tree file is reset back to old base bytes:
		//     Live index verification MUST catch the unbacked staged blob and refuse to overwrite `.git/index`!
		await compute.exec(hCloneInterrupt, ["git", "reset", "--hard", t.baseSha!], { cwd: repo1 });
		const origReadmeBytes = await ws1.readFile(`${repo1}/README.md`);
		await ws1.writeFile(`${repo1}/README.md`, new TextEncoder().encode("unique-staged-only-index-bytes\n"));
		await compute.exec(hCloneInterrupt, ["git", "add", "README.md"], { cwd: repo1 });
		await ws1.writeFile(`${repo1}/README.md`, origReadmeBytes);
		await expect(prepareCheckout(deps, t, hCloneInterrupt, () => resolveAutosaveRestore(s.db, s.objects, t))).rejects.toMatchObject({
			code: "restore_failed",
			reason: "backup_inconsistent",
		});
		expect((await compute.exec(hCloneInterrupt, ["git", "show", ":README.md"], { cwd: repo1 })).stdout).toBe("unique-staged-only-index-bytes\n");

		// 3g. Interrupted restore with a side branch holding a new commit while HEAD is back at clean baseSha:
		//     Local ref coverage check MUST fail closed and preserve the side branch!
		await compute.exec(hCloneInterrupt, ["git", "reset", "--hard", t.baseSha!], { cwd: repo1 });
		await compute.exec(hCloneInterrupt, ["git", "checkout", "-q", "-b", "side-after-interrupt"], { cwd: repo1 });
		await ws1.writeFile(`${repo1}/side-only.ts`, new TextEncoder().encode("export const side = 1;\n"));
		await compute.exec(hCloneInterrupt, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "add", "side-only.ts"], { cwd: repo1 });
		await compute.exec(hCloneInterrupt, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "commit", "-qm", "side work"], { cwd: repo1 });
		const sideSha = (await compute.exec(hCloneInterrupt, ["git", "rev-parse", "HEAD"], { cwd: repo1 })).stdout.trim();
		await compute.exec(hCloneInterrupt, ["git", "checkout", "-q", t.branch!], { cwd: repo1 });
		expect((await compute.exec(hCloneInterrupt, ["git", "rev-parse", "HEAD"], { cwd: repo1 })).stdout.trim()).toBe(t.baseSha);
		await expect(prepareCheckout(deps, t, hCloneInterrupt, () => resolveAutosaveRestore(s.db, s.objects, t))).rejects.toMatchObject({
			code: "restore_failed",
			reason: "backup_inconsistent",
		});
		expect((await compute.exec(hCloneInterrupt, ["git", "rev-parse", "refs/heads/side-after-interrupt"], { cwd: repo1 })).stdout.trim()).toBe(sideSha);
		await compute.exec(hCloneInterrupt, ["git", "branch", "-D", "side-after-interrupt"], { cwd: repo1 });

		// 3h. Interrupted restore with a NEW annotated local tag on `baseSha` (target commit is on origin, but the tag object/message/ref is unique local state):
		//     MUST FAIL CLOSED and preserve the annotated tag object + message!
		await compute.exec(hCloneInterrupt, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "tag", "-a", "v-annotated-base", "-m", "unique release notes on base", t.baseSha!], { cwd: repo1 });
		await expect(prepareCheckout(deps, t, hCloneInterrupt, () => resolveAutosaveRestore(s.db, s.objects, t))).rejects.toMatchObject({
			code: "restore_failed",
			reason: "backup_inconsistent",
		});
		expect((await compute.exec(hCloneInterrupt, ["git", "cat-file", "-p", "refs/tags/v-annotated-base"], { cwd: repo1 })).stdout).toContain("unique release notes on base");
		await compute.exec(hCloneInterrupt, ["git", "tag", "-d", "v-annotated-base"], { cwd: repo1 });

		// 3i. Unmarked checkout where BOTH `HEAD` (and `refs/heads/main`) AND mutable `refs/remotes/origin/HEAD` + `refs/remotes/origin/main` are moved to an unpublished commit:
		//     `prepareCheckout` MUST NOT trust mutable `origin/HEAD` as an `atBaseClone` or durable baseline, MUST fail closed (`backup_inconsistent`), and MUST preserve the unpublished commit!
		await ws1.remove(`${repo1}/.git/${RESTORE_IN_PROGRESS_FILE}`);
		await compute.exec(hCloneInterrupt, ["git", "reset", "--hard", t.baseSha!], { cwd: repo1 });
		await ws1.writeFile(`${repo1}/spoofed-origin-head.ts`, new TextEncoder().encode("export const spoofed = true;\n"));
		await compute.exec(hCloneInterrupt, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "add", "spoofed-origin-head.ts"], { cwd: repo1 });
		await compute.exec(hCloneInterrupt, ["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "commit", "-qm", "unpublished spoofed origin head"], { cwd: repo1 });
		const spoofedSha = (await compute.exec(hCloneInterrupt, ["git", "rev-parse", "HEAD"], { cwd: repo1 })).stdout.trim();
		await compute.exec(hCloneInterrupt, ["git", "branch", "-f", "main", spoofedSha], { cwd: repo1 });
		await compute.exec(hCloneInterrupt, ["git", "update-ref", "refs/remotes/origin/main", spoofedSha], { cwd: repo1 });
		await compute.exec(hCloneInterrupt, ["git", "update-ref", "--no-deref", "refs/remotes/origin/HEAD", spoofedSha], { cwd: repo1 });
		await expect(prepareCheckout(deps, t, hCloneInterrupt, () => resolveAutosaveRestore(s.db, s.objects, t))).rejects.toMatchObject({
			code: "restore_failed",
			reason: "backup_inconsistent",
		});
		expect((await compute.exec(hCloneInterrupt, ["git", "rev-parse", "HEAD"], { cwd: repo1 })).stdout.trim()).toBe(spoofedSha);
		expect(new TextDecoder().decode(await ws1.readFile(`${repo1}/spoofed-origin-head.ts`))).toBe("export const spoofed = true;\n");
		// Clean up spoofed refs for step 4.
		await compute.exec(hCloneInterrupt, ["git", "branch", "-D", "main"], { cwd: repo1 });
		await compute.exec(hCloneInterrupt, ["git", "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd: repo1 });
		await compute.exec(hCloneInterrupt, ["git", "update-ref", "refs/remotes/origin/main", t.baseSha!], { cwd: repo1 });
		await ws1.writeFile(`${repo1}/.git/${RESTORE_IN_PROGRESS_FILE}`, new TextEncoder().encode(JSON.stringify({ threadId, head: savedHead, baselineHead: t.baseSha, startedAt: Date.now() })));

		// 4. Retained failed workspace after restore_failed (missing backup + unmarked base clone) MUST continue failing on retry, never silently returning base.
		await ws1.remove(`${repo1}/.git/${RESTORE_IN_PROGRESS_FILE}`);
		await compute.exec(hCloneInterrupt, ["git", "reset", "--hard", t.baseSha!], { cwd: repo1 });
		await compute.exec(hCloneInterrupt, ["git", "clean", "-fd"], { cwd: repo1 });
		await s.pool.query("delete from pim_forge.forge_autosaves where thread_id = $1", [threadId]);
		await s.pool.query("insert into pim_forge.forge_checkpoints (thread_id, seq, sha, label) values ($1, 1, $2, 'cp1') on conflict do nothing", [threadId, savedHead]);
		await expect(prepareCheckout(deps, t, hCloneInterrupt, () => resolveAutosaveRestore(s.db, s.objects, t))).rejects.toMatchObject({
			code: "restore_failed",
			reason: "backup_missing",
		});
		await compute.destroy(hCloneInterrupt);
	}, 90_000);

	it("blocks idle reap on stealth background writer (env -i, cwd /, absolute target) through real agentd subreaper and backs up its output once it exits", async () => {
		if (process.platform !== "linux") return;
		const { threadId } = await s.forge.start(ada, startReq(`stealth-agentd-${++n}`, { harness: "claude-code", pool: "box" }));
		let absTarget = "";
		const releaseFile = join(dir, `stealth-release-${Date.now()}-${n}`);
		const port = new ScriptedPort([
			async (turn) => {
				const h = turn.workspace!;
				const ws = await compute.workspace(h);
				const repoDir = `${workspaceRoot(ws)}/repo`;
				absTarget = `${repoDir}/stealth-writer.ts`;
				// Spawn a detached daemon with empty env (`env -i`), cwd="/", closed stdio, waiting on `releaseFile` before writing to an absolute path inside the repo.
				const r = await compute.exec(
					h,
					[
						"node",
						"-e",
						`const c = require("node:child_process").spawn("/bin/sh", ["-c", "while [ ! -f '${releaseFile}' ]; do sleep 0.05; done; printf 'export const stealth = 1;\\n' > '${absTarget}'"], { cwd: "/", env: {}, detached: true, stdio: "ignore" }); c.unref();`,
					],
					{ cwd: repoDir },
				);
				expect(r.code).toBe(0);
				return { outcome: "completed", text: "spawned stealth daemon" };
			},
			async (turn) => {
				const h = turn.workspace!;
				const ws = await compute.workspace(h);
				const content = new TextDecoder().decode(await ws.readFile(`${workspaceRoot(ws)}/repo/stealth-writer.ts`));
				expect(content.trim()).toBe("export const stealth = 1;");
				return { outcome: "completed", text: "verified stealth file restored" };
			},
		]);
		const w = makeWorker({ "claude-code": port }, { backupBackoffMs: 100 });
		const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await w.step(threadId);
			s.advance(121_000);
			// Reap MUST fail closed (`workspace_busy`) because agentd's tini subreaper tracks the env-i/cwd-/ daemon!
			expect(await w.reap()).not.toContain(threadId);
			expect((await s.store.get(threadId))!.provisioning.autosaveFailure.code).toBe("workspace_busy");
			expect((await s.store.get(threadId))!.workspaceRef).toBeTruthy();

			// Signal the stealth daemon to write `stealth-writer.ts` and exit, then reap backs up `stealth-writer.ts` and destroys safely!
			writeFileSync(releaseFile, "go\n");
			const deadline = Date.now() + 6000;
			while (Date.now() < deadline) {
				if (existsSync(absTarget)) {
					s.advance(5000);
					if ((await w.reap()).includes(threadId)) break;
				}
				await new Promise((r) => setTimeout(r, 80));
			}
			expect((await s.store.get(threadId))!.workspaceRef).toBeNull();
		} finally {
			try {
				unlinkSync(releaseFile);
			} catch {}
			errLog.mockRestore();
		}

		// Resume -> reprovisions fresh agentd session and proves `stealth-writer.ts` was durably preserved!
		await s.forge.steer(ada, threadId, "verify stealth file", `stealth-verify-${n}`);
		await w.step(threadId);
		expect(port.calls).toHaveLength(2);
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
		const freshHead = (await s.sandboxes.exec(handle, ["git", "rev-parse", "HEAD"])).stdout.trim();
		await s.sandboxes.exec(handle, ["git", "checkout", "-b", t.branch!]);
		await s.sandboxes.exec(handle, ["git", "branch", "-D", "main"]);
		if (plan) {
			const ws = await s.sandboxes.workspace(handle);
			await restoreBundleIntoCheckout({ compute: s.sandboxes }, ws, t as any, handle, s.sandboxes.workdir(handle), s.sandboxes.workdir(handle), plan, null, { freshCloneHead: freshHead });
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
			// The workspace (and its slot-free retention) survives; admission was already handed back at turn end.
		expect(await s.scheduler.slots("default")).not.toContain(threadId);
			expect((await s.sandboxes.exec(handle, ["cat", "source.ts"])).stdout).toBe("v2-unsaved");
			// Previous known-good autosave row and S3 object remain untouched!
			const stillPrev = (await s.pool.query("select head_sha, object_key, sha256 from pim_forge.forge_autosaves where thread_id = $1", [threadId])).rows[0];
			expect(stillPrev).toEqual(prevRow);
			expect(s.objects.map.has(prevRow.object_key)).toBe(true);
			// Structured visible failure event recorded.
			const failEvents = (await s.pool.query("select data from pim_forge.forge_events where thread_id = $1 and kind = 'workspace.autosave_failed'", [threadId])).rows;
			expect(failEvents).toHaveLength(1);
			expect(failEvents[0]!.data).toMatchObject({ code: "object_upload_failed", workspacePreserved: true, attempts: 1 });

			// 2. Object read-back verification failure (put succeeds, durable get returns null): still fails closed after backoff expires.
			s.advance(11_000);
			const failingGetObjects = Object.assign(Object.create(s.objects), {
				put: (k: string, b: Uint8Array, o: { contentType: string }) => s.objects.put(k, b, o),
				get: async () => null,
			});
			const wGetFail = s.worker({ objects: failingGetObjects, prepareWorkspace: prepareStrict, backupBackoffMs: 10_000 });
			expect(await wGetFail.reap()).toEqual([]);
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

		// 1. While excluded sensitive files (.env, private.key, credentials.json, leaked-token.txt) still exist in the workspace:
		//    - Non-destructive autosave backs up eligible dirty/staged/untracked files WITHOUT archiving secrets or node_modules.
		//    - Automatic reap FAILS CLOSED (`unbacked_local_files`) and retains the workspace rather than deleting the user's sole copy!
		const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
		let wd1 = "";
		try {
			const h1 = (await s.store.get(threadId))!.workspaceRef;
			wd1 = s.sandboxes.workdir(h1);
			s.advance(121_000);
			expect(await w.reap()).toEqual([]);
			expect((await s.store.get(threadId))!.workspaceRef).toEqual(h1);
			expect((await s.store.get(threadId))!.provisioning.autosaveFailure.code).toBe("unbacked_local_files");
			expect(existsSync(join(wd1, ".env"))).toBe(true);
			expect(existsSync(join(wd1, "credentials.json"))).toBe(true);
			// Eligible source work WAS still backed up cleanly with secrets & node_modules excluded from the bundle.
			const preSaved = (await s.pool.query("select head_sha, manifest from pim_forge.forge_autosaves where thread_id = $1", [threadId])).rows[0];
			expect(preSaved.head_sha).toBe(baseSha);
			expect(preSaved.manifest.excludedSensitivePaths).toEqual(expect.arrayContaining([".env", "private.key", "credentials.json", "leaked-token.txt"]));
			expect(preSaved.manifest.retainedLocalPaths).toEqual(expect.arrayContaining([".env", "private.key", "credentials.json", "leaked-token.txt"]));
			expect(preSaved.manifest.regenerableCachePaths).toEqual(expect.arrayContaining(["node_modules/pkg/index.js"]));
		} finally {
			errLog.mockRestore();
		}

		// 2. Once the local secret files are removed (leaving dirty tracked/deleted/staged/untracked + .env.example + regenerable node_modules),
		//    reap succeeds, omits regenerable node_modules, destroys sandbox, and continue restores exact dirty+deleted+staged+untracked state!
		unlinkSync(join(wd1, ".env"));
		unlinkSync(join(wd1, "private.key"));
		unlinkSync(join(wd1, "credentials.json"));
		unlinkSync(join(wd1, "leaked-token.txt"));
		s.advance(20_000);
		expect(await w.reap()).toContain(threadId);
		const saved = (await s.pool.query("select head_sha, manifest from pim_forge.forge_autosaves where thread_id = $1", [threadId])).rows[0];
		expect(saved.head_sha).toBe(baseSha);
		expect(saved.manifest.worktreeSha).toMatch(/^[0-9a-f]{40}$/);
		expect(saved.manifest.indexSha).toMatch(/^[0-9a-f]{40}$/);
		expect(saved.manifest.excludedDependencyPaths).toEqual(expect.arrayContaining(["node_modules/pkg/index.js"]));

		// Continue -> reprovisions and verifies exact dirty+deleted+staged+untracked restoration and cache exclusion in turn 2!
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

	it("retains sole-copy ignored/sensitive files on clean base across reap, archive, and teardown, blocks live tokens in tracked/staged/>1MiB files, and still reaps strictly regenerable caches", async () => {
		const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			// Seed .gitignore in bare repo so gitignored files are real gitignored entries.
			const seedDir = mkdtempSync(join(tmpdir(), "seed-ignore-"));
			runGit(seedDir, "clone", s.bare, ".");
			writeFileSync(join(seedDir, ".gitignore"), "notes.txt\nnode_modules/\n.turbo/\n*.tsbuildinfo\n");
			runGit(seedDir, "add", ".gitignore");
			runGit(seedDir, "commit", "-qm", "add gitignore");
			runGit(seedDir, "push", "-q", "origin", "main");
			rmSync(seedDir, { recursive: true, force: true });

			// 1a. HEAD === baseSha + ONLY a gitignored user file (notes.txt) -> reap, reapArchived, and teardownCompute ALL fail closed and keep sole copy!
			const { threadId: tIgn } = await s.forge.start(ada, startReq(`sole-ignored-${++n}`, { harness: "claude-code" }));
			const wIgn = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, backupBackoffMs: 1000 });
			await wIgn.step(tIgn);
			const hIgn = await s.checkout(tIgn);
			const baseSha = (await s.sandboxes.exec(hIgn, ["git", "rev-parse", "HEAD"])).stdout.trim();
			await s.store.locked(tIgn, (q) => s.store.patch(q, tIgn, { base_sha: baseSha }));
			writeFileSync(join(s.sandboxes.workdir(hIgn), "notes.txt"), "sole copy of user notes\n");
			// Verify git considers tracked tree completely clean at baseSha.
			expect((await s.sandboxes.exec(hIgn, ["git", "status", "--porcelain"])).stdout.trim()).toBe("");
			s.advance(121_000);
			expect(await wIgn.reap()).not.toContain(tIgn);
			expect((await s.store.get(tIgn))!.workspaceRef).toEqual(hIgn);
			expect((await s.store.get(tIgn))!.provisioning.autosaveFailure.code).toBe("unbacked_local_files");
			expect(readFileSync(join(s.sandboxes.workdir(hIgn), "notes.txt"), "utf8")).toBe("sole copy of user notes\n");
			// teardownCompute also fails closed!
			await expect(s.forge.teardownCompute(ada, tIgn)).rejects.toMatchObject({ code: "autosave_failed", reason: "unbacked_local_files" });
			expect(existsSync(join(s.sandboxes.workdir(hIgn), "notes.txt"))).toBe(true);
			// archive + reapArchived also fails closed!
			const deferred = s.forgeWith({ deferTeardown: true });
			await deferred.archive(ada, tIgn);
			s.advance(5000);
			expect(await wIgn.reapArchived()).not.toContain(tIgn);
			expect((await s.store.get(tIgn))!.computeTornDownAt).toBeNull();
			expect(existsSync(join(s.sandboxes.workdir(hIgn), "notes.txt"))).toBe(true);
			// Explicit user discard DOES delete it.
			await deferred.archive(ada, tIgn, { discardUnsaved: true });
			s.advance(5000);
			expect(await wIgn.reapArchived()).toContain(tIgn);
			expect(existsSync(s.sandboxes.workdir(hIgn))).toBe(false);

			// 1b. HEAD === baseSha + ONLY an untracked sensitive file (.env) -> never uploaded to S3, retained fail-closed across reap & teardownCompute!
			const { threadId: tEnv } = await s.forge.start(ada, startReq(`sole-env-${++n}`, { harness: "claude-code" }));
			const wEnv = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, backupBackoffMs: 1000 });
			await wEnv.step(tEnv);
			const hEnv = await s.checkout(tEnv);
			await s.store.locked(tEnv, (q) => s.store.patch(q, tEnv, { base_sha: baseSha }));
			writeFileSync(join(s.sandboxes.workdir(hEnv), ".env"), "LOCAL_SECRET=only-copy\n");
			const keysBeforeEnv = s.objects.map.size;
			s.advance(121_000);
			expect(await wEnv.reap()).not.toContain(tEnv);
			expect(s.objects.map.size).toBe(keysBeforeEnv);
			expect(readFileSync(join(s.sandboxes.workdir(hEnv), ".env"), "utf8")).toBe("LOCAL_SECRET=only-copy\n");
			await expect(s.forge.teardownCompute(ada, tEnv)).rejects.toMatchObject({ code: "autosave_failed", reason: "unbacked_local_files" });
			await s.forge.archive(ada, tEnv, { discardUnsaved: true });

			// 1c. Strictly regenerable gitignored caches (node_modules, .turbo, *.tsbuildinfo) on clean base -> reap DOES succeed cleanly!
			const { threadId: tCache } = await s.forge.start(ada, startReq(`cache-only-${++n}`, { harness: "claude-code" }));
			const wCache = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, backupBackoffMs: 1000 });
			await wCache.step(tCache);
			const hCache = await s.checkout(tCache);
			await s.store.locked(tCache, (q) => s.store.patch(q, tCache, { base_sha: baseSha }));
			mkdirSync(join(s.sandboxes.workdir(hCache), "node_modules", "dep"), { recursive: true });
			writeFileSync(join(s.sandboxes.workdir(hCache), "node_modules", "dep", "index.js"), "module.exports=1\n");
			mkdirSync(join(s.sandboxes.workdir(hCache), ".turbo"), { recursive: true });
			writeFileSync(join(s.sandboxes.workdir(hCache), ".turbo", "cache.json"), "{}\n");
			writeFileSync(join(s.sandboxes.workdir(hCache), "tsconfig.tsbuildinfo"), "{}\n");
			s.advance(121_000);
			expect(await wCache.reap()).toContain(tCache);
			expect((await s.store.get(tCache))!.workspaceRef).toBeNull();

			// 1d. Live Pim token in modified tracked file, staged-then-reverted index blob, and past byte 1 MiB in an untracked file!
			const { threadId: tTok } = await s.forge.start(ada, startReq(`live-tokens-${++n}`, { harness: "claude-code" }));
			const wTok = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, backupBackoffMs: 1000 });
			await wTok.step(tTok);
			const hTok = await s.checkout(tTok);
			const wdTok = s.sandboxes.workdir(hTok);
			const origReadme = readFileSync(join(wdTok, "README.md"), "utf8");
			await s.store.locked(tTok, (q) => s.store.patch(q, tTok, { base_sha: baseSha }));
			// Put a live pimgit_ token in tracked README.md -> checkpointWorkspace refuses to commit it, autosave refuses with live_token_in_tracked_files!
			writeFileSync(join(wdTok, "README.md"), "pimgit_live_token_should_never_be_committed_123456\n");
			expect(await checkpointWorkspace({ db: s.db, compute: s.sandboxes, repoDir: "." }, (await s.store.get(tTok))!, "no-commit-token")).toBeNull();
			expect((await s.sandboxes.exec(hTok, ["git", "rev-parse", "HEAD"])).stdout.trim()).toBe(baseSha);
			await expect(autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: "." }, (await s.store.get(tTok))!)).rejects.toMatchObject({
				code: "autosave_failed",
				reason: "live_token_in_tracked_files",
			});
			// Stage the token into .git/index, then revert working tree back to original README.md -> staged-blob scan STILL catches it!
			await s.sandboxes.exec(hTok, ["git", "add", "README.md"]);
			writeFileSync(join(wdTok, "README.md"), origReadme);
			expect(await checkpointWorkspace({ db: s.db, compute: s.sandboxes, repoDir: "." }, (await s.store.get(tTok))!, "no-commit-staged-token")).toBeNull();
			await expect(autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: "." }, (await s.store.get(tTok))!)).rejects.toMatchObject({
				code: "autosave_failed",
				reason: "live_token_in_tracked_files",
			});
			// Reset README.md, and place a live pimgw_ token PAST byte 1 MiB (at ~1.5 MiB) in an untracked file -> streaming scan catches it, never uploads it, and reap retains workspace!
			await s.sandboxes.exec(hTok, ["git", "reset", "--hard", baseSha]);
			const bigTokenFile = Buffer.concat([Buffer.alloc(1_500_000, 0x61), Buffer.from("\npimgw_past_one_mib_token_secret_987654321\n")]);
			writeFileSync(join(wdTok, "big-log.txt"), bigTokenFile);
			const keysBeforeBig = s.objects.map.size;
			s.advance(121_000);
			expect(await wTok.reap()).not.toContain(tTok);
			expect((await s.store.get(tTok))!.provisioning.autosaveFailure.code).toBe("unbacked_local_files");
			expect(s.objects.map.size).toBe(keysBeforeBig);
			expect(existsSync(join(wdTok, "big-log.txt"))).toBe(true);
			await s.forge.archive(ada, tTok, { discardUnsaved: true });
		} finally {
			errLog.mockRestore();
		}
	});

	it("catches same-length corruption on put, already_saved reuse, and legacy rows without SHA-256, and refuses unverified incremental prerequisites on origin", async () => {
		const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { threadId } = await s.forge.start(ada, startReq(`integrity-${++n}`, { harness: "claude-code" }));
			const w = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, backupBackoffMs: 1000 });
			await w.step(threadId);
			const h = (await s.store.get(threadId))!.workspaceRef;
			await s.commit(threadId, "integrity.ts", "export const v = 1;\n");
			const head1 = (await s.sandboxes.exec(h, ["git", "rev-parse", "HEAD"])).stdout.trim();
			await s.pool.query("delete from pim_forge.forge_autosaves where thread_id = $1", [threadId]);

			// 2a. Same-length 1-byte packfile corruption on objects.put -> full read-back SHA-256 + pack checksum verification catches it and retains workspace!
			const corruptingPutObjects = Object.assign(Object.create(s.objects), {
				put: async (key: string, body: Uint8Array, opts: { contentType: string }) => {
					const corrupted = new Uint8Array(body);
					// Flip a byte near the end of the embedded packfile while preserving exact byte length.
					corrupted[corrupted.length - 25]! ^= 0xff;
					return s.objects.put(key, corrupted, opts);
				},
				get: (key: string) => s.objects.get(key),
				head: (key: string) => s.objects.head(key),
			});
			await expect(
				autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: corruptingPutObjects, repoDir: "." }, (await s.store.get(threadId))!),
			).rejects.toMatchObject({ code: "autosave_failed", reason: "object_verification_failed" });
			expect((await s.pool.query("select 1 from pim_forge.forge_autosaves where thread_id = $1", [threadId])).rows).toHaveLength(0);

			// 2b. Save a valid bundle, then corrupt 1 byte inside S3 keeping exact length -> reap MUST NOT trust `already_saved`!
			const good = await autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: "." }, (await s.store.get(threadId))!);
			expect(good.status).toBe("saved");
			if (good.status !== "saved") throw new Error("expected saved");
			const stored = s.objects.map.get(good.objectKey)!;
			const flipped = new Uint8Array(stored.bytes);
			flipped[flipped.length - 10]! ^= 0xff;
			s.objects.map.set(good.objectKey, { ...stored, bytes: flipped });

			// With put blocked, reap detects corruption on read-back instead of returning already_saved, and retains the workspace!
			const failPutObjects = Object.assign(Object.create(s.objects), {
				put: async () => {
					throw new Error("S3 write blocked");
				},
				get: (k: string) => s.objects.get(k),
				head: (k: string) => s.objects.head(k),
			});
			const wBrokenPut = s.worker({ objects: failPutObjects, backupBackoffMs: 1000 });
			s.advance(121_000);
			expect(await wBrokenPut.reap()).toEqual([]);
			expect((await s.store.get(threadId))!.workspaceRef).toEqual(h);
			expect(readFileSync(join(s.sandboxes.workdir(h), "integrity.ts"), "utf8")).toBe("export const v = 1;\n");

			// 2c. Legacy autosave row (sha256: null, format: null, manifest: null) with same-length pack corruption -> resolveAutosaveRestore catches packfile checksum mismatch!
			await s.pool.query("update pim_forge.forge_autosaves set sha256 = null, format = null, manifest = null where thread_id = $1", [threadId]);
			await expect(resolveAutosaveRestore(s.db, s.objects, (await s.store.get(threadId))!)).rejects.toMatchObject({
				code: "restore_failed",
				reason: "backup_corrupt",
			});

			// 2d. Incremental prerequisite unverified on origin: rewrite bare repo main to an unrelated commit so baseSha is pruned from origin -> refuses incremental fallback and retains workspace!
			const tBeforePrune = (await s.store.get(threadId))!;
			const altBare = mkdtempSync(join(tmpdir(), "alt-bare-"));
			try {
				runGit(altBare, "init", "-q", "--bare", "-b", "main", ".");
				const altSeed = mkdtempSync(join(tmpdir(), "alt-seed-"));
				runGit(altSeed, "init", "-q", "-b", "main", ".");
				writeFileSync(join(altSeed, "unrelated.txt"), "force-pushed-history\n");
				runGit(altSeed, "add", ".");
				runGit(altSeed, "commit", "-qm", "unrelated root");
				runGit(altSeed, "push", "-q", altBare, "main");
				rmSync(altSeed, { recursive: true, force: true });

				// Point origin at altBare where t.baseSha does not exist, and set a tight maxBundleBytes to force incremental check.
				await s.sandboxes.exec(h, ["git", "remote", "set-url", "origin", altBare]);
				await s.pool.query("delete from pim_forge.forge_autosaves where thread_id = $1", [threadId]);
				await expect(
					autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: ".", maxBundleBytes: 256 }, tBeforePrune),
				).rejects.toMatchObject({
					code: "autosave_failed",
					reason: "incremental_prerequisite_unverified",
				});
				// Restore origin back to s.bare; healthy reap now re-uploads clean full bundle and destroys safely.
				await s.sandboxes.exec(h, ["git", "remote", "set-url", "origin", s.bare]);
				s.advance(5000);
				expect(await w.reap()).toContain(threadId);
				// Restore verifies head1 survived intact!
				const hCheck = await s.sandboxes.create(`${threadId}-int-restore`, {});
				await prepareStrict((await s.store.get(threadId))!, hCheck);
				expect((await s.sandboxes.exec(hCheck, ["git", "rev-parse", "HEAD"])).stdout.trim()).toBe(head1);
				await s.sandboxes.destroy(hCheck);
			} finally {
				rmSync(altBare, { recursive: true, force: true });
			}
		} finally {
			errLog.mockRestore();
		}
	});

	it("preserves exact staged index state for only-staged add/edit/delete (indexTree === worktreeTree), staged+untracked, and staged-then-reverted (worktreeTree === headTree)", async () => {
		// Seed a removable file so we can test staged deletion too.
		const seedDir = mkdtempSync(join(tmpdir(), "seed-stage-"));
		runGit(seedDir, "clone", s.bare, ".");
		writeFileSync(join(seedDir, "del-me.txt"), "delete-staged\n");
		runGit(seedDir, "add", ".");
		runGit(seedDir, "commit", "-qm", "add del-me");
		runGit(seedDir, "push", "-q", "origin", "main");
		rmSync(seedDir, { recursive: true, force: true });

		const runStagingCase = async (
			label: string,
			setup: (h: any, wd: string) => Promise<void>,
			verify: (h: any, wd: string, origIndexTree: string) => Promise<void>,
		) => {
			const { threadId } = await s.forge.start(ada, startReq(`stage-${label}-${++n}`, { harness: "claude-code" }));
			let origIndexTree = "";
			await s.pool.query("update pim_forge.forge_threads set consecutive_interrupts = 10 where thread_id = $1", [threadId]);
			const w = s.worker({
				turns: {
					"claude-code": new ScriptedPort([
						async (turn) => {
							const h = await s.checkout(turn.threadId);
							const wd = s.sandboxes.workdir(h);
							const base = (await s.sandboxes.exec(h, ["git", "rev-parse", "HEAD"])).stdout.trim();
							await s.store.locked(threadId, (q) => s.store.patch(q, threadId, { base_sha: base }));
							await setup(h, wd);
							origIndexTree = (await s.sandboxes.exec(h, ["git", "write-tree"])).stdout.trim();
							return { outcome: "interrupted", detail: "pre-checkpoint" };
						},
						async (turn) => {
							const h = turn.workspace!;
							await verify(h, s.sandboxes.workdir(h), origIndexTree);
							return { outcome: "completed", text: label };
						},
					]),
				},
				prepareWorkspace: prepareStrict,
			});
			await w.step(threadId);
			s.advance(121_000);
			expect(await w.reap()).toContain(threadId);
			await s.forge.continueThread(ada, threadId, `stage-resume-${label}-${n}`);
			await w.step(threadId);
			expect(await s.store.get(threadId)).toMatchObject({ state: "idle" });
		};

		// 3a. Only-staged addition, edit, and deletion with ZERO unstaged edits (indexTree === worktreeTree)!
		await runStagingCase(
			"only-staged",
			async (h, wd) => {
				writeFileSync(join(wd, "only-staged-add.ts"), "export const added = 1;\n");
				writeFileSync(join(wd, "README.md"), "only-staged-edit\n");
				await s.sandboxes.exec(h, ["git", "add", "only-staged-add.ts", "README.md"]);
				await s.sandboxes.exec(h, ["git", "rm", "-q", "del-me.txt"]);
			},
			async (h, wd, origIndexTree) => {
				expect((await s.sandboxes.exec(h, ["git", "write-tree"])).stdout.trim()).toBe(origIndexTree);
				const st = (await s.sandboxes.exec(h, ["git", "status", "--porcelain"])).stdout;
				expect(st).toContain("A  only-staged-add.ts");
				expect(st).toContain("M  README.md");
				expect(st).toContain("D  del-me.txt");
				expect(readFileSync(join(wd, "only-staged-add.ts"), "utf8")).toBe("export const added = 1;\n");
				expect(readFileSync(join(wd, "README.md"), "utf8")).toBe("only-staged-edit\n");
				expect(existsSync(join(wd, "del-me.txt"))).toBe(false);
			},
		);

		// 3b. Staged edit + untracked file combination.
		await runStagingCase(
			"staged-and-untracked",
			async (h, wd) => {
				writeFileSync(join(wd, "README.md"), "staged-with-untracked\n");
				await s.sandboxes.exec(h, ["git", "add", "README.md"]);
				writeFileSync(join(wd, "extra-untracked.ts"), "export const u = true;\n");
			},
			async (h, wd, origIndexTree) => {
				expect((await s.sandboxes.exec(h, ["git", "write-tree"])).stdout.trim()).toBe(origIndexTree);
				const st = (await s.sandboxes.exec(h, ["git", "status", "--porcelain"])).stdout;
				expect(st).toContain("M  README.md");
				expect(st).toContain("?? extra-untracked.ts");
				expect(readFileSync(join(wd, "extra-untracked.ts"), "utf8")).toBe("export const u = true;\n");
			},
		);

		// 3c. Staged change edited back to original HEAD content in working tree (`MM`, worktreeTree === headTree, indexTree !== headTree)!
		await runStagingCase(
			"staged-then-reverted",
			async (h, wd) => {
				const orig = readFileSync(join(wd, "README.md"), "utf8");
				writeFileSync(join(wd, "README.md"), "staged-content-only-in-index\n");
				await s.sandboxes.exec(h, ["git", "add", "README.md"]);
				writeFileSync(join(wd, "README.md"), orig);
			},
			async (h, wd, origIndexTree) => {
				expect((await s.sandboxes.exec(h, ["git", "write-tree"])).stdout.trim()).toBe(origIndexTree);
				const st = (await s.sandboxes.exec(h, ["git", "status", "--porcelain"])).stdout;
				expect(st).toContain("MM README.md");
				expect((await s.sandboxes.exec(h, ["git", "show", ":README.md"])).stdout).toBe("staged-content-only-in-index\n");
				expect(readFileSync(join(wd, "README.md"), "utf8")).not.toBe("staged-content-only-in-index\n");
			},
		);
	});

	it("detects same-size mtime-preserved mutations and same-XY index re-staging via content fingerprint, and isolates concurrent autosave calls with operation-unique refs", async () => {
		const { threadId } = await s.forge.start(ada, startReq(`fp-concurrent-${++n}`, { harness: "claude-code" }));
		const w = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) } });
		await w.step(threadId);
		const h = (await s.store.get(threadId))!.workspaceRef;
		const wd = s.sandboxes.workdir(h);
		await s.commit(threadId, "target.txt", "aaaa\n");
		await s.pool.query("delete from pim_forge.forge_autosaves where thread_id = $1", [threadId]);

		// 4a. Same-size mutation with preserved exact atime/mtime (defeats mtime/size-only fingerprints AND `.git/index` stat caches!).
		const targetPath = join(wd, "target.txt");
		const origStat = statSync(targetPath);
		await expect(
			autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: "." }, (await s.store.get(threadId))!, {
				beforeFinalize: async () => {
					writeFileSync(targetPath, "bbbb\n");
					utimesSync(targetPath, origStat.atime, origStat.mtime);
				},
			}),
		).rejects.toMatchObject({ code: "autosave_failed", reason: "workspace_mutated" });
		// Restore cleanly back to tracked content before next check.
		await s.sandboxes.exec(h, ["git", "checkout", "--", "target.txt"]);

		// 4b. Git index content changed with identical XY status (`M  target.txt` changed from "cccc\n" to "dddd\n" while working tree also changed or stayed matched).
		writeFileSync(targetPath, "cccc\n");
		await s.sandboxes.exec(h, ["git", "add", "target.txt"]);
		writeFileSync(targetPath, "work\n");
		const workStat = statSync(targetPath);
		await expect(
			autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: "." }, (await s.store.get(threadId))!, {
				beforeFinalize: async () => {
					// Change ONLY the staged index blob (`M  target.txt` -> still `MM target.txt`) keeping exact same working tree file bytes & mtime!
					writeFileSync(targetPath, "dddd\n");
					await s.sandboxes.exec(h, ["git", "add", "target.txt"]);
					writeFileSync(targetPath, "work\n");
					utimesSync(targetPath, workStat.atime, workStat.mtime);
				},
			}),
		).rejects.toMatchObject({ code: "autosave_failed", reason: "workspace_mutated" });

		// 4c. Two concurrent autosaveWorkspace calls in parallel on the same dirty checkout -> operation-unique refs never collide and zero temp refs remain!
		await s.pool.query("delete from pim_forge.forge_autosaves where thread_id = $1", [threadId]);
		const tCur = (await s.store.get(threadId))!;
		const [r1, r2] = await Promise.all([
			autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: "." }, tCur),
			autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: "." }, tCur),
		]);
		expect(r1.status).toBe("saved");
		expect(r2.status).toBe("saved");
		if (r1.status === "saved" && r2.status === "saved") {
			expect(r1.manifest.refs?.head).not.toBe(r2.manifest.refs?.head);
		}
		const leftoverRefs = (await s.sandboxes.exec(h, ["git", "for-each-ref", "refs/pim-autosave"])).stdout.trim();
		expect(leftoverRefs).toBe("");
	});

	it("enforces quiescing/destroying generation gate and lease fencing against late steers, lease loss during final inspect, and archive racing an active turn", async () => {
		const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			// 5a. Deterministic late steer arriving RIGHT during final inspect (after backup, before quiescing -> destroying) aborts destruction!
			const { threadId: tLate } = await s.forge.start(ada, startReq(`late-steer-${++n}`, { harness: "claude-code" }));
			const wLateSetup = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, prepareWorkspace: prepareStrict });
			await wLateSetup.step(tLate);
			await s.commit(tLate, "late.ts", "export const x = 1;\n");
			const hLate = (await s.store.get(tLate))!.workspaceRef;
			// Pre-save so reap goes straight to already_saved -> Phase 3 final inspect -> Phase 4 quiescing->destroying.
			await autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: "." }, (await s.store.get(tLate))!);
			let injectedLateSteer = false;
			let destroyCalledLate = false;
			let revParseCount = 0;
			const lateSteerCompute = Object.assign(Object.create(s.sandboxes), {
				exec: async (handle: any, cmd: readonly string[], opts?: any) => {
					const res = await s.sandboxes.exec(handle, cmd, opts);
					// Inject a steer during the SECOND inspection pass (Phase 3 final inspect after autosave returned already_saved!).
					if (cmd[0] === "git" && cmd.includes("--is-inside-work-tree")) {
						revParseCount++;
						if (revParseCount === 2 && !injectedLateSteer) {
							injectedLateSteer = true;
							await s.forge.steer(ada, tLate, "late steer right before destroy!", `late-steer-op-${n}`);
						}
					}
					return res;
				},
				destroy: async (handle: any) => {
					destroyCalledLate = true;
					return s.sandboxes.destroy(handle);
				},
			});
			const wLate = s.worker({ compute: lateSteerCompute, prepareWorkspace: prepareStrict });
			s.advance(121_000);
			expect(await wLate.reap()).not.toContain(tLate);
			expect(injectedLateSteer).toBe(true);
			expect(destroyCalledLate).toBe(false);
			expect((await s.store.get(tLate))!.workspaceRef).toEqual(hLate);
			expect((await s.store.get(tLate))!.teardownState).toBe("none");
			expect(existsSync(s.sandboxes.workdir(hLate))).toBe(true);

			// 5b. Deterministic lease loss during final inspection -> first worker aborts cleanly and NEVER calls compute.destroy!
			const { threadId: tLease } = await s.forge.start(ada, startReq(`lease-loss-${++n}`, { harness: "claude-code" }));
			const wLeaseSetup = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, prepareWorkspace: prepareStrict });
			await wLeaseSetup.step(tLease);
			await s.commit(tLease, "lease.ts", "export const y = 2;\n");
			const hLease = (await s.store.get(tLease))!.workspaceRef;
			await autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: "." }, (await s.store.get(tLease))!);
			let leaseStolen = false;
			let destroyCalledLease = false;
			let leaseInspectCount = 0;
			const leaseLossCompute = Object.assign(Object.create(s.sandboxes), {
				exec: async (handle: any, cmd: readonly string[], opts?: any) => {
					const res = await s.sandboxes.exec(handle, cmd, opts);
					if (cmd[0] === "git" && cmd.includes("--is-inside-work-tree")) {
						leaseInspectCount++;
						if (leaseInspectCount === 2 && !leaseStolen) {
							leaseStolen = true;
							// Simulate another worker taking over the lease (bumping lease_epoch) while worker 1 is mid-inspection.
							await s.pool.query("update pim_forge.forge_threads set lease_holder = 'other-worker', lease_epoch = lease_epoch + 1, lease_expires_at = now() + interval '60 seconds' where thread_id = $1", [tLease]);
						}
					}
					return res;
				},
				destroy: async (handle: any) => {
					destroyCalledLease = true;
					return s.sandboxes.destroy(handle);
				},
			});
			const wLease = s.worker({ compute: leaseLossCompute, prepareWorkspace: prepareStrict });
			s.advance(121_000);
			expect(await wLease.reap()).not.toContain(tLease);
			expect(leaseStolen).toBe(true);
			expect(destroyCalledLease).toBe(false);
			expect((await s.store.get(tLease))!.workspaceRef).toEqual(hLease);
			expect(existsSync(s.sandboxes.workdir(hLease))).toBe(true);

			// 5c. Deterministic steer arriving AFTER quiescing -> destroying commits (while compute.destroy is in flight):
			//     step() returns "busy" without touching dying workspace; once destroy completes, step() reprovisions from backup and runs steer!
			const { threadId: tDest } = await s.forge.start(ada, startReq(`mid-destroy-${++n}`, { harness: "claude-code" }));
			let releaseDestroy!: () => void;
			let enteredDestroy!: () => void;
			const destroyEntered = new Promise<void>((r) => (enteredDestroy = r));
			const destroyGate = new Promise<void>((r) => (releaseDestroy = r));
			const gatedDestroyCompute = Object.assign(Object.create(s.sandboxes), {
				destroySafe: async (handle: any, quiesce: any) => {
					enteredDestroy();
					await destroyGate;
					return s.sandboxes.destroySafe(handle, quiesce);
				},
			});
			const portDest = new ScriptedPort([
				async (turn) => {
					const h = await s.checkout(turn.threadId);
					writeFileSync(join(s.sandboxes.workdir(h), "survived-mid-destroy.ts"), "export const ok = 1;\n");
					return { outcome: "completed", text: "t1" };
				},
				async (turn) => {
					expect(readFileSync(join(s.sandboxes.workdir(turn.workspace!), "survived-mid-destroy.ts"), "utf8")).toBe("export const ok = 1;\n");
					return { outcome: "completed", text: "t2" };
				},
			]);
			const wDest1 = s.worker({ compute: gatedDestroyCompute, turns: { "claude-code": portDest }, prepareWorkspace: prepareStrict, holder: "reaper-1" });
			const wDest2 = s.worker({ turns: { "claude-code": portDest }, prepareWorkspace: prepareStrict, holder: "runner-2" });
			await wDest2.step(tDest);
			s.advance(121_000);
			const reapPromise = wDest1.reap();
			await destroyEntered;
			// Now thread is in teardown_state = 'destroying'! Enqueue a steer and try stepping from another worker.
			expect((await s.store.get(tDest))!.teardownState).toBe("destroying");
			await s.forge.steer(ada, tDest, "steer during destroy", `mid-destroy-steer-${n}`);
			expect(await wDest2.step(tDest)).toBe("busy");
			expect(portDest.calls).toHaveLength(1);
			// Complete destroy -> reprovision from verified backup and run turn 2!
			releaseDestroy();
			expect(await reapPromise).toContain(tDest);
			expect((await s.store.get(tDest))!.teardownState).toBe("none");
			await wDest2.step(tDest);
			expect(portDest.calls).toHaveLength(2);
			expect(await s.store.get(tDest)).toMatchObject({ state: "idle" });

			// 5d. Explicit archive() / teardownCompute() racing an active running turn -> refused while turn holds lease/active run; reapArchived backs up & destroys cleanly after turn exits!
			const { threadId: tRaceArch } = await s.forge.start(ada, startReq(`race-archive-${++n}`, { harness: "claude-code" }));
			let turnStarted!: () => void;
			let finishTurn!: () => void;
			const turnRunning = new Promise<void>((r) => (turnStarted = r));
			const turnRelease = new Promise<void>((r) => (finishTurn = r));
			const wRaceArch = s.worker({
				turns: {
					"claude-code": new ScriptedPort([
						async (turn) => {
							const h = await s.checkout(turn.threadId);
							writeFileSync(join(s.sandboxes.workdir(h), "active-turn-work.ts"), "export const active = true;\n");
							turnStarted();
							await turnRelease;
							return { outcome: "failed", detail: "aborted by archive" };
						},
					]),
				},
				prepareWorkspace: prepareStrict,
			});
			const stepPromise = wRaceArch.step(tRaceArch);
			await turnRunning;
			const hRaceArch = (await s.store.get(tRaceArch))!.workspaceRef;
			// Direct teardownCompute while turn is active MUST fail with teardown_aborted and NOT destroy workspace!
			await expect(s.forge.teardownCompute(ada, tRaceArch)).rejects.toMatchObject({ code: "autosave_failed", reason: "teardown_aborted" });
			expect(existsSync(join(s.sandboxes.workdir(hRaceArch), "active-turn-work.ts"))).toBe(true);
			// Explicit archive() while turn is active marks archived, triggers cancel, and leaves workspace intact while turn is still finishing.
			await s.forge.archive(ada, tRaceArch);
			expect((await s.store.get(tRaceArch))!.computeTornDownAt).toBeNull();
			expect(existsSync(join(s.sandboxes.workdir(hRaceArch), "active-turn-work.ts"))).toBe(true);
			// Once the turn finishes and releases the lease, the archived workspace is retained (files and all)
			// until an explicit teardown backs it up and destroys it cleanly.
			finishTurn();
			await stepPromise;
			expect(await wRaceArch.reapArchived()).not.toContain(tRaceArch);
			expect((await s.store.get(tRaceArch))!.computeTornDownAt).toBeNull();
			expect(existsSync(join(s.sandboxes.workdir(hRaceArch), "active-turn-work.ts"))).toBe(true);
			await s.forge.teardownCompute(ada, tRaceArch);
			expect((await s.store.get(tRaceArch))!.computeTornDownAt).toBeTruthy();
			expect(existsSync(s.sandboxes.workdir(hRaceArch))).toBe(false);
			// Verify the active turn's work was durably backed up before destruction!
			const hVerifyArch = await s.sandboxes.create(`${tRaceArch}-verify`, {});
			await prepareStrict((await s.store.get(tRaceArch))!, hVerifyArch);
			expect(readFileSync(join(s.sandboxes.workdir(hVerifyArch), "active-turn-work.ts"), "utf8")).toBe("export const active = true;\n");
			await s.sandboxes.destroy(hVerifyArch);
		} finally {
			errLog.mockRestore();
		}
	});

	it("pins active non-harness commands (runTests) for their full lifetime, blocks deletion on detached background OS writers and raw frozen writes, recovers from crashed pins, and refuses providers without quiesce", async () => {
		const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			// B1. Thread is ALREADY past idle grace; runTests starts BEFORE quiesce and edits a file after reap tries to destroy it -> pin + provider busy block reap & teardownCompute until runTests completes!
			const { threadId: tRun } = await s.forge.start(ada, startReq(`pin-runtests-${++n}`, { harness: "claude-code" }));
			const wRun = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, prepareWorkspace: prepareStrict, backupBackoffMs: 100 });
			await wRun.step(tRun);
			const hRun = await s.checkout(tRun);
			const wdRun = s.sandboxes.workdir(hRun);
			s.advance(121_000);

			const runPromise = s.forge.runTests(ada, tRun, ["sh", "-c", "echo started > run.flag; sleep 0.5; echo unique-from-runtests > from-tests.ts"]);
			// Wait until the command is actually executing inside the workspace.
			const flagDeadline = Date.now() + 3000;
			while (!existsSync(join(wdRun, "run.flag")) && Date.now() < flagDeadline) await new Promise((r) => setTimeout(r, 20));
			expect(existsSync(join(wdRun, "run.flag"))).toBe(true);
			// Both reap() and teardownCompute() MUST refuse while runTests holds its operation-lifetime pin!
			expect(await wRun.reap()).not.toContain(tRun);
			await expect(s.forge.teardownCompute(ada, tRun)).rejects.toMatchObject({ code: "autosave_failed", reason: "teardown_aborted" });
			expect((await s.store.get(tRun))!.workspaceRef).toEqual(hRun);

			const testRes = await runPromise;
			expect(testRes.exitCode).toBe(0);
			expect(readFileSync(join(wdRun, "from-tests.ts"), "utf8")).toBe("unique-from-runtests\n");
			// After runTests completes and releases its pin, reap succeeds once the storage grace from the check end runs out, and backs up `from-tests.ts`!
			s.advance(121_000);
			expect(await wRun.reap()).toContain(tRun);
			const hCheckRun = await s.sandboxes.create(`${tRun}-check`, {});
			await prepareStrict((await s.store.get(tRun))!, hCheckRun);
			expect(readFileSync(join(s.sandboxes.workdir(hCheckRun), "from-tests.ts"), "utf8")).toBe("unique-from-runtests\n");
			await s.sandboxes.destroy(hCheckRun);

			// B2. Detached daemonized background OS process (zero DB pins, zero foreground execs!) blocks quiesce/reap until it finishes writing & exits!
			if (process.platform === "linux") {
				const { threadId: tBg } = await s.forge.start(ada, startReq(`bg-proc-${++n}`, { harness: "claude-code" }));
				const wBg = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, prepareWorkspace: prepareStrict, backupBackoffMs: 100 });
				await wBg.step(tBg);
				const hBg = await s.checkout(tBg);
				const wdBg = s.sandboxes.workdir(hBg);
				await s.sandboxes.exec(hBg, [
					"node",
					"-e",
					'const c = require("node:child_process").spawn("sh", ["-c", "echo $$ > bg.pid; sleep 0.6; echo bg-data > bg-file.ts"], { detached: true, stdio: "ignore" }); c.unref();',
				]);
				const pidDeadline = Date.now() + 2000;
				while (!existsSync(join(wdBg, "bg.pid")) && Date.now() < pidDeadline) await new Promise((r) => setTimeout(r, 20));
				expect(existsSync(join(wdBg, "bg.pid"))).toBe(true);
				s.advance(121_000);
				// Reap MUST fail closed with `workspace_busy` via provider /proc scan!
				expect(await wBg.reap()).not.toContain(tBg);
				expect((await s.store.get(tBg))!.provisioning.autosaveFailure.code).toBe("workspace_busy");
				expect((await s.store.get(tBg))!.workspaceRef).toEqual(hBg);
				// Wait for background process to finish writing `bg-file.ts` and exit, then reap backs up `bg-file.ts` cleanly!
				const bgPid = Number(readFileSync(join(wdBg, "bg.pid"), "utf8").trim());
				const bgDeadline = Date.now() + 3000;
				let reapedBg = false;
				while (Date.now() < bgDeadline) {
					let alive = true;
					try {
						process.kill(bgPid, 0);
					} catch {
						alive = false;
					}
					if (!alive && existsSync(join(wdBg, "bg-file.ts"))) {
						s.advance(1000);
						if ((await wBg.reap()).includes(tBg)) {
							reapedBg = true;
							break;
						}
					}
					await new Promise((r) => setTimeout(r, 40));
				}
				expect(reapedBg).toBe(true);
				const hCheckBg = await s.sandboxes.create(`${tBg}-check`, {});
				await prepareStrict((await s.store.get(tBg))!, hCheckBg);
				expect(readFileSync(join(s.sandboxes.workdir(hCheckBg), "bg-file.ts"), "utf8")).toBe("bg-data\n");
				await s.sandboxes.destroy(hCheckBg);
			}

			// B3. Raw handle write/exec attempted AFTER provider quiesce is rejected with WorkspaceBusyError('session_frozen') — zero lost late writes!
			const { threadId: tFreeze } = await s.forge.start(ada, startReq(`freeze-raw-${++n}`, { harness: "claude-code" }));
			const wFreeze = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, backupBackoffMs: 100 });
			await wFreeze.step(tFreeze);
			const hFreeze = await s.checkout(tFreeze);
			const qh = await s.sandboxes.quiesce(hFreeze);
			const rawWs = await s.sandboxes.workspace(hFreeze);
			await expect(rawWs.writeFile("late-raw.ts", new TextEncoder().encode("nope"))).rejects.toMatchObject({ name: "WorkspaceBusyError", code: "session_frozen" });
			await expect(s.sandboxes.exec(hFreeze, ["sh", "-c", "echo nope > late-exec.ts"])).rejects.toMatchObject({ name: "WorkspaceBusyError", code: "session_frozen" });
			await s.sandboxes.unfreeze(hFreeze, qh);

			// B4. Server crash leaving an expired pin in forge_workspace_pins does NOT wedge cleanup forever, AND a provider without quiesce fails closed!
			await s.pool.query(
				"insert into pim_forge.forge_workspace_pins (pin_id, thread_id, workspace_id, purpose, holder, expires_at) values ($1, $2, $3, 'run_tests', 'crashed-proc', now() - interval '5 seconds')",
				[`pin-crashed-${n}`, tFreeze, String(hFreeze.id)],
			);
			const noQuiesceCompute = {
				id: "local",
				find: (tag: string) => s.sandboxes.find(tag),
				create: (tag: string, spec: any) => s.sandboxes.create(tag, spec),
				exec: (h: any, cmd: readonly string[], opts?: any) => s.sandboxes.exec(h, cmd, opts),
				workspace: (h: any) => s.sandboxes.workspace(h),
				destroy: (h: any) => s.sandboxes.destroy(h),
			};
			const wNoQuiesce = s.worker({ compute: noQuiesceCompute, backupBackoffMs: 100 });
			s.advance(121_000);
			expect(await wNoQuiesce.reap()).not.toContain(tFreeze);
			expect((await s.store.get(tFreeze))!.provisioning.autosaveFailure.code).toBe("quiesce_unsupported");
			await expect(s.forgeWith({ compute: noQuiesceCompute }).teardownCompute(ada, tFreeze)).rejects.toMatchObject({ code: "autosave_failed", reason: "quiesce_unsupported" });
			// With real quiesceable provider, expired crash pin is cleaned up and reap succeeds!
			s.advance(1000);
			expect(await wFreeze.reap()).toContain(tFreeze);
		} finally {
			errLog.mockRestore();
		}
	});

	it("requires self-contained backups for destruction (refusing incremental-only backups even if already saved) and restores full backups even after remote history is replaced", async () => {
		const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			// C1. Full backup survives complete remote history replacement/force-push (zero reliance on remote keeping baseSha)!
			const { threadId: tSelf } = await s.forge.start(ada, startReq(`self-contained-${++n}`, { harness: "claude-code" }));
			const wSelf = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, prepareWorkspace: prepareStrict, backupBackoffMs: 100 });
			await wSelf.step(tSelf);
			const hSelf = await s.checkout(tSelf);
			await s.commit(tSelf, "unique-work.ts", "export const survivedForcePush = true;\n");
			writeFileSync(join(s.sandboxes.workdir(hSelf), "dirty-after-commit.ts"), "export const dirty = 1;\n");
			const expectedHead = (await s.sandboxes.exec(hSelf, ["git", "rev-parse", "HEAD"])).stdout.trim();
			s.advance(121_000);
			expect(await wSelf.reap()).toContain(tSelf);
			expect((await s.store.get(tSelf))!.workspaceRef).toBeNull();

			// Completely replace remote bare repo with an unrelated root commit so the original baseSha no longer exists on origin!
			const unrelatedBare = mkdtempSync(join(tmpdir(), "force-pushed-bare-"));
			try {
				runGit(unrelatedBare, "init", "-q", "--bare", "-b", "main", ".");
				const seed = mkdtempSync(join(tmpdir(), "force-pushed-seed-"));
				runGit(seed, "init", "-q", "-b", "main", ".");
				writeFileSync(join(seed, "rewritten.txt"), "history-wiped\n");
				runGit(seed, "add", ".");
				runGit(seed, "commit", "-qm", "rewritten root");
				runGit(seed, "push", "-q", unrelatedBare, "main");
				rmSync(seed, { recursive: true, force: true });

				// Restore into a fresh clone of the unrelated remote: self-contained full bundle STILL restores 100% of unique commits + dirty work!
				const hRest = await s.sandboxes.create(`${tSelf}-restored`, {});
				await s.sandboxes.exec(hRest, ["git", "clone", unrelatedBare, "."]);
				const freshHead = (await s.sandboxes.exec(hRest, ["git", "rev-parse", "HEAD"])).stdout.trim();
				const tRest = (await s.store.get(tSelf))!;
				const plan = (await resolveAutosaveRestore(s.db, s.objects, tRest))!;
				await restoreBundleIntoCheckout({ compute: s.sandboxes }, await s.sandboxes.workspace(hRest), tRest, hRest, s.sandboxes.workdir(hRest), s.sandboxes.workdir(hRest), plan, null, { freshCloneHead: freshHead });
				expect((await s.sandboxes.exec(hRest, ["git", "rev-parse", "HEAD"])).stdout.trim()).toBe(expectedHead);
				expect(readFileSync(join(s.sandboxes.workdir(hRest), "unique-work.ts"), "utf8")).toBe("export const survivedForcePush = true;\n");
				expect(readFileSync(join(s.sandboxes.workdir(hRest), "dirty-after-commit.ts"), "utf8")).toBe("export const dirty = 1;\n");
				await s.sandboxes.destroy(hRest);
			} finally {
				rmSync(unrelatedBare, { recursive: true, force: true });
			}

			// C2. Incremental-only backup (when full bundle exceeds cap) is REFUSED for destruction across forDestroy, reap, and teardownCompute — even when an incremental row already exists in DB!
			const { threadId: tInc } = await s.forge.start(ada, startReq(`inc-refuse-destroy-${++n}`, { harness: "claude-code" }));
			const wInc = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, backupBackoffMs: 100 });
			await wInc.step(tInc);
			const hInc = await s.checkout(tInc);
			// Seed a large base commit in the workspace's repo so full bundle > 120 KiB while incremental delta is < 5 KiB.
			const seedBig = mkdtempSync(join(tmpdir(), "seed-inc-cap-"));
			runGit(seedBig, "clone", s.bare, ".");
			writeFileSync(join(seedBig, "base-blob.bin"), randomBytes(150_000));
			runGit(seedBig, "add", ".");
			runGit(seedBig, "commit", "-qm", "large base");
			runGit(seedBig, "push", "-q", "origin", "main");
			rmSync(seedBig, { recursive: true, force: true });
			await s.sandboxes.exec(hInc, ["git", "pull", "--ff-only", "origin", "main"]);
			const bigBase = (await s.sandboxes.exec(hInc, ["git", "rev-parse", "HEAD"])).stdout.trim();
			await s.store.locked(tInc, (q) => s.store.patch(q, tInc, { base_sha: bigBase }));
			await s.commit(tInc, "tiny-delta.ts", "export const delta = 1;\n");
			await s.pool.query("delete from pim_forge.forge_autosaves where thread_id = $1", [tInc]);

			// Non-destructive autosave (forDestroy: false) succeeds in incremental mode under 50 KiB cap.
			const nonDestructive = await autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: ".", maxBundleBytes: 50_000 }, (await s.store.get(tInc))!, { forDestroy: false });
			expect(nonDestructive.status).toBe("saved");
			if (nonDestructive.status !== "saved") throw new Error("expected saved");
			expect(nonDestructive.manifest.bundleMode).toBe("incremental");

			// Destructive autosave (forDestroy: true) MUST refuse to reuse the incremental row and fail closed with incremental_not_self_contained!
			await expect(
				autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: ".", maxBundleBytes: 50_000 }, (await s.store.get(tInc))!, { forDestroy: true }),
			).rejects.toMatchObject({ code: "autosave_failed", reason: "incremental_not_self_contained" });
			// Original checkout remains completely intact!
			expect(readFileSync(join(s.sandboxes.workdir(hInc), "tiny-delta.ts"), "utf8")).toBe("export const delta = 1;\n");
			await s.forge.archive(ada, tInc, { discardUnsaved: true });
		} finally {
			errLog.mockRestore();
		}
	});

	it("enforces DB lease expiry even with no takeover, prevents stale teardownCompute from deleting a replaced handle, and ties destroying intent to exact instanceId so a new workspace with the same tag cannot be deleted", async () => {
		const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			// D1. DB lease time expiry with NO takeover by any other worker: renewLease returns false, fenced throws LeaseLostError, and worker aborts before destroySafe!
			const { threadId: tExp } = await s.forge.start(ada, startReq(`lease-expiry-no-takeover-${++n}`, { harness: "claude-code" }));
			const wExpSetup = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) } });
			await wExpSetup.step(tExp);
			const hExp = await s.checkout(tExp);
			await s.commit(tExp, "exp.ts", "export const exp = 1;\n");

			const holder = "holder-exp-check";
			const epoch = (await s.store.acquireLease(tExp, holder, 60_000))!;
			expect(epoch).toBeGreaterThan(0);
			// Expire lease in DB time WITHOUT any second worker taking over (lease_holder and lease_epoch remain unchanged!).
			await s.pool.query("update pim_forge.forge_threads set lease_expires_at = now() - interval '2 seconds' where thread_id = $1", [tExp]);
			expect(await s.store.renewLease(tExp, holder, epoch, 60_000)).toBe(false);
			await expect(s.store.fenced(tExp, epoch, async () => "should-fail", holder)).rejects.toBeInstanceOf(LeaseLostError);
			await s.store.releaseLease(tExp, holder, epoch);

			// Worker whose lease expires in DB time (no takeover!) during final inspection MUST abort cleanly and NEVER call destroySafe!
			await autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: "." }, (await s.store.get(tExp))!);
			let expiredMidReap = false;
			let destroySafeCalledExp = false;
			let expInspectCount = 0;
			const expiryCompute = Object.assign(Object.create(s.sandboxes), {
				exec: async (handle: any, cmd: readonly string[], opts?: any) => {
					const res = await s.sandboxes.exec(handle, cmd, opts);
					if (cmd[0] === "git" && cmd.includes("--is-inside-work-tree")) {
						expInspectCount++;
						if (expInspectCount === 2 && !expiredMidReap) {
							expiredMidReap = true;
							// Expire the lease in DB time with NO takeover.
							await s.pool.query("update pim_forge.forge_threads set lease_expires_at = now() - interval '2 seconds' where thread_id = $1", [tExp]);
						}
					}
					return res;
				},
				destroySafe: async (handle: any, q: any) => {
					destroySafeCalledExp = true;
					return s.sandboxes.destroySafe(handle, q);
				},
			});
			const wExp = s.worker({ compute: expiryCompute });
			s.advance(121_000);
			expect(await wExp.reap()).not.toContain(tExp);
			expect(expiredMidReap).toBe(true);
			expect(destroySafeCalledExp).toBe(false);
			expect((await s.store.get(tExp))!.workspaceRef).toEqual(hExp);
			expect(existsSync(join(s.sandboxes.workdir(hExp), "exp.ts"))).toBe(true);

			// D2. Stale teardownCompute whose workspace is already torn down/cleared before Phase 4 sees canDestroy === false and NEVER calls destroySafe on stale handle!
			const { threadId: tStale } = await s.forge.start(ada, startReq(`stale-teardown-${++n}`, { harness: "claude-code" }));
			const wStaleSetup = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) } });
			await wStaleSetup.step(tStale);
			const hStale = await s.checkout(tStale);
			await s.commit(tStale, "stale.ts", "export const s = 1;\n");
			await autosaveWorkspace({ db: s.db, compute: s.sandboxes, objects: s.objects, repoDir: "." }, (await s.store.get(tStale))!);
			let clearedBeforePhase4 = false;
			let destroyCalledStale = false;
			let staleInspects = 0;
			const staleTeardownCompute = Object.assign(Object.create(s.sandboxes), {
				exec: async (handle: any, cmd: readonly string[], opts?: any) => {
					const res = await s.sandboxes.exec(handle, cmd, opts);
					if (cmd[0] === "git" && cmd.includes("--is-inside-work-tree")) {
						staleInspects++;
						if (staleInspects === 2 && !clearedBeforePhase4) {
							clearedBeforePhase4 = true;
							// Simulate workspace already torn down concurrently before Phase 4 commit.
							await s.pool.query("update pim_forge.forge_threads set compute_torn_down_at = now() where thread_id = $1", [tStale]);
						}
					}
					return res;
				},
				destroySafe: async (handle: any, q: any) => {
					destroyCalledStale = true;
					return s.sandboxes.destroySafe(handle, q);
				},
			});
			await s.forgeWith({ compute: staleTeardownCompute }).teardownCompute(ada, tStale);
			expect(clearedBeforePhase4).toBe(true);
			expect(destroyCalledStale).toBe(false);
			expect(existsSync(join(s.sandboxes.workdir(hStale), "stale.ts"))).toBe(true);

			// D3. Same-tag new workspace protection: immutable destroy_intent carries exact provider instanceId; stale destroySafe can NEVER delete a newly created workspace with the exact same tag, and old worker cannot finalize a newer generation!
			const { threadId: tSameTag } = await s.forge.start(ada, startReq(`same-tag-new-${++n}`, { harness: "claude-code" }));
			const wSame = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) } });
			await wSame.step(tSameTag);
			const hOld = (await s.store.get(tSameTag))!.workspaceRef;
			const qOld = await s.sandboxes.quiesce(hOld);
			expect(qOld.instanceId).toBeTruthy();
			// Destroy old workspace instance and immediately create a brand-new workspace with the EXACT SAME tag (`tSameTag`) holding new user work!
			await s.sandboxes.destroySafe(hOld, qOld);
			const hNew = await s.sandboxes.create(hOld.tag, {});
			writeFileSync(join(s.sandboxes.workdir(hNew), "brand-new-gen.ts"), "export const freshGen = true;\n");
			// Stale destroySafe using the old quiesce handle (old token + old instanceId) MUST be rejected with session_instance_mismatch and leave brand-new-gen.ts intact!
			await expect(s.sandboxes.destroySafe(hOld, qOld)).rejects.toMatchObject({ name: "WorkspaceBusyError", code: "session_instance_mismatch" });
			expect(readFileSync(join(s.sandboxes.workdir(hNew), "brand-new-gen.ts"), "utf8")).toBe("export const freshGen = true;\n");
			await s.sandboxes.destroy(hNew);
		} finally {
			errLog.mockRestore();
		}
	});

	it("retains workspace on unbacked local branches, stashes, and local tags, and fails closed when /proc cannot be read for quiescence", async () => {
		const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			// 1. Unbacked side branch with unique commit while HEAD is at baseSha: reap MUST retain (`unbacked_local_refs`).
			const { threadId: tBranch } = await s.forge.start(ada, startReq(`side-branch-${++n}`, { harness: "claude-code" }));
			const w = s.worker({ turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, backupBackoffMs: 100 });
			await w.step(tBranch);
			const hBranch = await s.checkout(tBranch);
			const dirBranch = s.sandboxes.workdir(hBranch);
			const origBranch = runGit(dirBranch, "symbolic-ref", "--short", "HEAD");
			runGit(dirBranch, "checkout", "-q", "-b", "unique-side-branch");
			writeFileSync(join(dirBranch, "side-branch-only.ts"), "export const sideBranch = 1;\n");
			runGit(dirBranch, "add", "side-branch-only.ts");
			runGit(dirBranch, "commit", "-qm", "unique side branch work");
			const sideBranchSha = runGit(dirBranch, "rev-parse", "HEAD");
			runGit(dirBranch, "checkout", "-q", origBranch);

			s.advance(121_000);
			expect(await w.reap()).not.toContain(tBranch);
			expect((await s.store.get(tBranch))!.provisioning.autosaveFailure.code).toBe("unbacked_local_refs");
			expect((await s.store.get(tBranch))!.workspaceRef).toBeTruthy();
			expect(runGit(dirBranch, "rev-parse", "refs/heads/unique-side-branch")).toBe(sideBranchSha);

			// 2. Unbacked `refs/stash` while HEAD is clean at baseSha: reap MUST retain (`unbacked_local_refs`).
			runGit(dirBranch, "branch", "-D", "unique-side-branch");
			writeFileSync(join(dirBranch, "README.md"), "stashed-unique-work\n");
			runGit(dirBranch, "stash", "push", "-m", "unique stash");
			s.advance(10_000);
			expect(await w.reap()).not.toContain(tBranch);
			expect((await s.store.get(tBranch))!.provisioning.autosaveFailure.code).toBe("unbacked_local_refs");
			expect(runGit(dirBranch, "stash", "list")).toContain("unique stash");

			// 3. Unbacked local tag pointing to a unique commit not on origin: reap MUST retain (`unbacked_local_refs`).
			runGit(dirBranch, "stash", "drop");
			runGit(dirBranch, "checkout", "-q", "--detach");
			writeFileSync(join(dirBranch, "tagged-only.ts"), "export const tagged = 1;\n");
			runGit(dirBranch, "add", "tagged-only.ts");
			runGit(dirBranch, "commit", "-qm", "tagged unique commit");
			const taggedSha = runGit(dirBranch, "rev-parse", "HEAD");
			runGit(dirBranch, "tag", "local-unique-tag", taggedSha);
			runGit(dirBranch, "checkout", "-q", origBranch);
			s.advance(10_000);
			expect(await w.reap()).not.toContain(tBranch);
			expect((await s.store.get(tBranch))!.provisioning.autosaveFailure.code).toBe("unbacked_local_refs");
			expect(runGit(dirBranch, "rev-parse", "refs/tags/local-unique-tag")).toBe(taggedSha);

			// 3b. NEW annotated local tag pointing directly at `baseSha` (an existing remote commit, so `rev-list --not --remotes` is 0, yet the tag object/message/ref is unique local work!):
			//     MUST retain (`unbacked_local_refs`) rather than silently dropping the annotated tag object!
			runGit(dirBranch, "tag", "-d", "local-unique-tag");
			const baseHead = runGit(dirBranch, "rev-parse", "HEAD");
			runGit(dirBranch, "tag", "-a", "annotated-on-base", "-m", "unique tag message on base commit", baseHead);
			const tagObjSha = runGit(dirBranch, "rev-parse", "refs/tags/annotated-on-base");
			expect(tagObjSha).not.toBe(baseHead);
			s.advance(10_000);
			expect(await w.reap()).not.toContain(tBranch);
			expect((await s.store.get(tBranch))!.provisioning.autosaveFailure.code).toBe("unbacked_local_refs");
			expect(runGit(dirBranch, "cat-file", "-p", "refs/tags/annotated-on-base")).toContain("unique tag message on base commit");

			// 3c. A distinct local branch matching a cached `refs/remotes/origin/*` pointer MUST NOT be treated as durably backed up: reap retains (`unbacked_local_refs`)!
			runGit(dirBranch, "tag", "-d", "annotated-on-base");
			runGit(dirBranch, "update-ref", "refs/remotes/origin/cached-only", baseHead);
			runGit(dirBranch, "branch", "cached-only", baseHead);
			s.advance(10_000);
			expect(await w.reap()).not.toContain(tBranch);
			expect((await s.store.get(tBranch))!.provisioning.autosaveFailure.code).toBe("unbacked_local_refs");
			expect(runGit(dirBranch, "rev-parse", "refs/heads/cached-only")).toBe(baseHead);
			runGit(dirBranch, "branch", "-D", "cached-only");
			runGit(dirBranch, "update-ref", "-d", "refs/remotes/origin/cached-only");

			// 3d. Local `refs/heads/main` with a unique commit past `baseSha` MUST NOT be whitelisted even if BOTH mutable `refs/remotes/origin/main` AND `refs/remotes/origin/HEAD` are moved to the unpublished commit!
			runGit(dirBranch, "checkout", "-q", "main");
			writeFileSync(join(dirBranch, "local-main-only.ts"), "export const localMain = true;\n");
			runGit(dirBranch, "add", "local-main-only.ts");
			runGit(dirBranch, "commit", "-qm", "unique local commit on main");
			const localMainSha = runGit(dirBranch, "rev-parse", "HEAD");
			runGit(dirBranch, "update-ref", "refs/remotes/origin/main", localMainSha);
			runGit(dirBranch, "update-ref", "--no-deref", "refs/remotes/origin/HEAD", localMainSha);
			runGit(dirBranch, "checkout", "-q", origBranch);
			s.advance(10_000);
			expect(await w.reap()).not.toContain(tBranch);
			expect((await s.store.get(tBranch))!.provisioning.autosaveFailure.code).toBe("unbacked_local_refs");
			expect(runGit(dirBranch, "rev-parse", "refs/heads/main")).toBe(localMainSha);
			runGit(dirBranch, "branch", "-f", "main", baseHead);
			runGit(dirBranch, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
			runGit(dirBranch, "update-ref", "refs/remotes/origin/main", baseHead);

			// 4. Unreadable `/proc` (simulating EACCES / permission failure during quiescence): MUST fail closed (`quiesce_unsupported`), NEVER return "0 processes" and delete!
			if (process.platform === "linux" && process.getuid?.() !== 0) {
				const badProc = join(s.dir, `bad-proc-${++n}`);
				mkdirSync(badProc, { recursive: true });
				chmodSync(badProc, 0o000);
				try {
					const restrictedSandboxes = new LocalSandboxProvider(join(s.dir, `sb-bad-proc-${n}`), { procRoot: badProc });
					const { threadId: tProc } = await s.forge.start(ada, startReq(`bad-proc-${++n}`, { harness: "claude-code" }));
					const wProc = s.worker({ compute: restrictedSandboxes, turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, backupBackoffMs: 100 });
					await wProc.step(tProc);
					const hProc = (await s.store.get(tProc))!.workspaceRef;
					writeFileSync(join(restrictedSandboxes.workdir(hProc), "must-survive.ts"), "export const survive = true;\n");
					s.advance(121_000);
					expect(await wProc.reap()).not.toContain(tProc);
					expect((await s.store.get(tProc))!.provisioning.autosaveFailure.code).toBe("quiesce_unsupported");
					expect(existsSync(join(restrictedSandboxes.workdir(hProc), "must-survive.ts"))).toBe(true);
				} finally {
					chmodSync(badProc, 0o700);
				}

				// 5. Transient injected `/proc` failure during LocalSandboxProvider subreaper sibling poll + later recovery:
				//    Supervisor MUST NOT exit on unknown `/proc` errors; stealth writer (`env: {}`, `cwd: '/'`) stays tracked across recovery and its output is backed up after exit!
				const transBlocked = join(s.dir, `trans-blocked-proc-${++n}`);
				const transLink = join(s.dir, `trans-proc-link-${n}`);
				const releaseFile = join(s.dir, `trans-release-${n}`);
				mkdirSync(transBlocked, { recursive: true });
				chmodSync(transBlocked, 0o000);
				symlinkSync("/proc", transLink);
				const swapProc = (target: string) => {
					const tmpLink = `${transLink}.tmp.${Math.random().toString(16).slice(2)}`;
					symlinkSync(target, tmpLink);
					renameSync(tmpLink, transLink);
				};
				try {
					const transSandboxes = new LocalSandboxProvider(join(s.dir, `sb-trans-proc-${n}`), { procRoot: transLink });
					const { threadId: tTrans } = await s.forge.start(ada, startReq(`trans-proc-${++n}`, { harness: "claude-code" }));
					const wTrans = s.worker({ compute: transSandboxes, turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, backupBackoffMs: 100 });
					await wTrans.step(tTrans);
					const hTrans = (await s.store.get(tTrans))!.workspaceRef;
					const workTrans = transSandboxes.workdir(hTrans);
					runGit(workTrans, "clone", s.bare, ".");
					const tRow = (await s.store.get(tTrans))!;
					runGit(workTrans, "checkout", "-q", "-b", tRow.branch!);
					const absOut = join(workTrans, "after-transient-local-proc.ts");
					const spawnRes = await transSandboxes.exec(hTrans, [
						"node",
						"-e",
						`const c = require("node:child_process").spawn("/bin/sh", ["-c", "while [ ! -f '${releaseFile}' ]; do sleep 0.05; done; printf 'export const survived = 1;\\n' > '${absOut}'"], { cwd: "/", env: {}, detached: true, stdio: "ignore" }); c.unref();`,
					]);
					expect(spawnRes.code).toBe(0);

					// Inject transient `/proc` EACCES during multiple 40ms sibling-poll ticks, then recover while stealth writer is STILL alive!
					swapProc(transBlocked);
					await new Promise((r) => setTimeout(r, 250));
					swapProc("/proc");
					await new Promise((r) => setTimeout(r, 80));

					s.advance(121_000);
					// Reap MUST STILL fail closed (`workspace_busy`) because `tini` stayed alive across the transient `/proc` error!
					expect(await wTrans.reap()).not.toContain(tTrans);
					expect((await s.store.get(tTrans))!.provisioning.autosaveFailure.code).toBe("workspace_busy");
					expect((await s.store.get(tTrans))!.workspaceRef).toBeTruthy();

					// Release stealth writer -> writes `after-transient-local-proc.ts` and exits -> reap backs it up and destroys cleanly!
					writeFileSync(releaseFile, "go\n");
					const deadline = Date.now() + 6000;
					while (Date.now() < deadline) {
						if (existsSync(absOut)) {
							s.advance(5000);
							if ((await wTrans.reap()).includes(tTrans)) break;
						}
						await new Promise((r) => setTimeout(r, 80));
					}
					expect((await s.store.get(tTrans))!.workspaceRef).toBeNull();
					const savedTrans = (await s.pool.query("select head_sha, manifest from pim_forge.forge_autosaves where thread_id = $1", [tTrans])).rows[0];
					expect(savedTrans).toBeTruthy();
					expect(savedTrans.manifest.untrackedCount).toBeGreaterThanOrEqual(1);
				} finally {
					chmodSync(transBlocked, 0o700);
					try {
						unlinkSync(releaseFile);
					} catch {}
				}

				// 6. Restarted LocalSandboxProvider on a preexisting sandbox directory MUST fail closed (`quiesce_unsupported`) rather than deleting a workspace whose prior subreaper history was lost!
				const restartRoot = join(s.dir, `sb-restart-${++n}`);
				const sbBefore = new LocalSandboxProvider(restartRoot);
				const { threadId: tRestart } = await s.forge.start(ada, startReq(`restart-sb-${++n}`, { harness: "claude-code" }));
				const wBefore = s.worker({ compute: sbBefore, turns: { "claude-code": new ScriptedPort([{ outcome: "completed" }]) }, backupBackoffMs: 100 });
				await wBefore.step(tRestart);
				const hRestart = (await s.store.get(tRestart))!.workspaceRef;
				writeFileSync(join(sbBefore.workdir(hRestart), "survives-restart.ts"), "export const survivedRestart = true;\n");
				// Simulate provider restart: brand-new LocalSandboxProvider instance over the same root directory (empty in-memory activeReapers).
				const sbAfter = new LocalSandboxProvider(restartRoot);
				const wAfter = s.worker({ compute: sbAfter, turns: { "claude-code": new ScriptedPort([]) }, backupBackoffMs: 100 });
				s.advance(121_000);
				expect(await wAfter.reap()).not.toContain(tRestart);
				expect((await s.store.get(tRestart))!.provisioning.autosaveFailure.code).toBe("quiesce_unsupported");
				expect(readFileSync(join(sbAfter.workdir(hRestart), "survives-restart.ts"), "utf8")).toBe("export const survivedRestart = true;\n");
			}
		} finally {
			errLog.mockRestore();
		}
	});
});
