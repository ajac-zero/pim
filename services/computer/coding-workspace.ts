// The device side of a coding workspace on a paired Outpost (`coding_ws_*` calls and streamed exec frames over the Relay; `packages/coding/src/workspace/outpost.ts` is the Pim side).
// One directory per coding session under a base the person owns: `work/` is the workspace root the commands run in, `home/` and `tmp/` are its HOME and TMPDIR. That is hygiene, not security
// isolation: every session runs as this machine's user, who owns the machine. Exec runs an argv with no shell, in its own process group, so abort, timeout and the Outpost's local Stop kill
// the whole command and nothing else. Quiesce freezes a session only while it is idle, and a safe destroy needs that exact freeze from this engine boot: a stale token or a previous boot's
// instance refuses, so work that cannot be proven backed up is retained instead of deleted.
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs/promises";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { buildDarwinChildEnv, OUTPOST_INTERNAL_ENV_KEYS } from "./outpost-control.ts";

/** A failure with the code the Pim side turns into its workspace errors. */
export class CodingWorkspaceError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "CodingWorkspaceError";
		this.code = code;
	}
}

export type CodingExecEvent = { type: "stdout" | "stderr"; data: string } | { type: "exit"; code: number | null; signal?: string; timedOut?: boolean };

export type CodingExecInput = {
	readonly sessionId: string;
	readonly cmd: readonly string[];
	readonly cwd?: string;
	readonly env?: Record<string, string>;
	readonly stdin?: string;
	readonly timeoutMs: number;
	readonly quiesceToken?: string;
};

export interface CodingExecHandle {
	write(data: string): void;
	endStdin(): void;
	abort(): void;
	setPaused(paused: boolean): void;
}

export type CodingSessionInfo = { sessionId: string; createdAt: number };
export type CodingDeviceStat = { name: string; type: "file" | "dir" | "symlink"; size: number; mode: number; mtimeMs: number };

type Frozen = { token: string; instanceId: string; at: number };
type Meta = { createdAt: number; frozen: Frozen | null };

const SESSION_ID = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const KILL_GRACE_MS = 300;

function fail(code: string, message: string): never {
	throw new CodingWorkspaceError(code, message);
}

const codeOf = (error: unknown): string => (error as { code?: string })?.code ?? "EIO";

type RunningExec = {
	child: ChildProcess;
	sessionId: string;
	paused: boolean;
	pending: { type: "stdout" | "stderr"; data: string }[];
	finished: boolean;
	timedOut: boolean;
	timer: ReturnType<typeof setTimeout> | undefined;
	killTimer: ReturnType<typeof setTimeout> | undefined;
};

export class CodingWorkspaceEngine {
	/** This boot's identity: a freeze taken by an earlier boot can never destroy here. */
	readonly instanceId = randomUUID();
	readonly #baseDir: string;
	readonly #sessions = new Map<string, { meta: Meta; execs: Set<RunningExec>; writes: number }>();

	constructor(options: { baseDir: string }) {
		this.#baseDir = path.resolve(options.baseDir);
	}

	#dir(sessionId: string): string {
		if (!SESSION_ID.test(sessionId)) fail("EINVAL", `session id ${sessionId} is not a name a coding session may have`);
		return path.join(this.#baseDir, sessionId);
	}

	#work(sessionId: string): string {
		return path.join(this.#dir(sessionId), "work");
	}

	async #load(sessionId: string): Promise<{ meta: Meta; execs: Set<RunningExec>; writes: number }> {
		this.#dir(sessionId);
		const cached = this.#sessions.get(sessionId);
		if (cached) return cached;
		const metaFile = path.join(this.#dir(sessionId), "meta.json");
		if (!existsSync(metaFile)) fail("session_not_found", `no such coding session ${sessionId}`);
		const meta = JSON.parse(await fs.readFile(metaFile, "utf8")) as Meta;
		const fresh = { meta, execs: new Set<RunningExec>(), writes: 0 };
		this.#sessions.set(sessionId, fresh);
		return fresh;
	}

	async #save(sessionId: string, meta: Meta): Promise<void> {
		const dir = this.#dir(sessionId);
		const tmp = path.join(dir, `meta-${randomUUID()}.tmp`);
		await fs.writeFile(tmp, JSON.stringify(meta));
		await fs.rename(tmp, path.join(dir, "meta.json"));
	}

	#checkFrozen(session: { meta: Meta }, token?: string, writable = false): void {
		const frozen = session.meta.frozen;
		if (!frozen) return;
		if (writable) fail("session_frozen", "the coding session is frozen for verified teardown");
		if (!token || token !== frozen.token) fail("session_frozen", "the coding session is frozen for verified teardown");
	}

	async create(sessionId: string): Promise<CodingSessionInfo> {
		const dir = this.#dir(sessionId);
		await fs.mkdir(path.join(dir, "work"), { recursive: true });
		await fs.mkdir(path.join(dir, "home"), { recursive: true });
		await fs.mkdir(path.join(dir, "tmp"), { recursive: true });
		const metaFile = path.join(dir, "meta.json");
		let meta: Meta;
		if (existsSync(metaFile)) {
			meta = JSON.parse(await fs.readFile(metaFile, "utf8")) as Meta;
		} else {
			meta = { createdAt: Date.now(), frozen: null };
			await this.#save(sessionId, meta);
		}
		this.#sessions.set(sessionId, { meta, execs: new Set<RunningExec>(), writes: 0 });
		return { sessionId, createdAt: meta.createdAt };
	}

	async listSessions(): Promise<CodingSessionInfo[]> {
		await fs.mkdir(this.#baseDir, { recursive: true, mode: 0o700 });
		const out: CodingSessionInfo[] = [];
		for (const name of (await fs.readdir(this.#baseDir)).sort()) {
			if (!SESSION_ID.test(name)) continue;
			try {
				const session = await this.#load(name);
				out.push({ sessionId: name, createdAt: session.meta.createdAt });
			} catch {
				// A half-made session directory is not a session.
			}
		}
		return out;
	}

	/** The real folder a relative path names, refusing anything that leaves the session through a symlink. */
	async #resolve(sessionId: string, rel: string, followFinal: boolean): Promise<string> {
		if (typeof rel !== "string" || rel.includes("\0")) fail("EINVAL", "invalid path");
		let r = rel;
		if (r === "/workspace") r = "";
		else if (r.startsWith("/workspace/")) r = r.slice("/workspace/".length);
		else if (r.startsWith("/")) fail("EACCES", `${rel} is outside the coding workspace`);
		const parts = r.split("/").filter((p) => p !== "" && p !== ".");
		// A `..` that stays inside is resolved by path.resolve below; one that escapes is refused there.
		const work = this.#work(sessionId);
		const candidate = path.resolve(work, ...parts);
		if (candidate !== work && !candidate.startsWith(`${work}${path.sep}`)) fail("EACCES", `${rel} is outside the coding workspace`);
		const workReal = await fs.realpath(work).catch(() => work);
		// The deepest part that exists must really be inside, so a symlinked folder cannot carry the path out.
		let existing = candidate;
		for (;;) {
			try {
				const real = followFinal || existing !== candidate ? await fs.realpath(existing) : await fs.realpath(path.dirname(existing));
				if (real !== workReal && !real.startsWith(`${workReal}${path.sep}`)) fail("EACCES", `${rel} escapes the coding workspace through a symlink`);
				return candidate;
			} catch (error) {
				if (error instanceof CodingWorkspaceError) throw error;
				if (codeOf(error) !== "ENOENT") throw error;
				const parent = path.dirname(existing);
				if (parent === existing) return candidate;
				existing = parent;
			}
		}
	}

	private async statOf(file: string): Promise<CodingDeviceStat> {
		const link = await fs.lstat(file);
		return {
			name: path.basename(file),
			type: link.isSymbolicLink() ? "symlink" : link.isDirectory() ? "dir" : "file",
			size: link.size,
			mode: link.mode,
			mtimeMs: link.mtimeMs,
		};
	}

	async stat(sessionId: string, rel: string, token?: string): Promise<CodingDeviceStat> {
		const session = await this.#load(sessionId);
		this.#checkFrozen(session, token);
		return this.statOf(await this.#resolve(sessionId, rel, false));
	}

	async list(sessionId: string, rel: string, token?: string): Promise<CodingDeviceStat[]> {
		const session = await this.#load(sessionId);
		this.#checkFrozen(session, token);
		const dir = await this.#resolve(sessionId, rel, true);
		if (!(await fs.stat(dir)).isDirectory()) fail("ENOTDIR", `${rel} is not a directory`);
		const names = (await fs.readdir(dir)).sort();
		const out: CodingDeviceStat[] = [];
		for (const name of names) out.push(await this.statOf(path.join(dir, name)));
		return out;
	}

	async read(sessionId: string, rel: string, offset: number, length: number, token?: string): Promise<{ data: string }> {
		const session = await this.#load(sessionId);
		this.#checkFrozen(session, token);
		const file = await this.#resolve(sessionId, rel, true);
		const handle = await fs.open(file, "r");
		try {
			if (!(await handle.stat()).isFile()) fail("EISDIR", `${rel} is not a file`);
			const at = Math.max(0, Math.floor(offset) || 0);
			const want = Math.max(0, Math.min(Math.floor(length) || 0, 1024 * 1024));
			const buffer = Buffer.alloc(want);
			const { bytesRead } = want === 0 ? { bytesRead: 0 } : await handle.read(buffer, 0, want, at);
			return { data: buffer.subarray(0, bytesRead).toString("base64") };
		} finally {
			await handle.close();
		}
	}

	async write(sessionId: string, rel: string, offset: number, dataB64: string, options: { truncate?: boolean; mode?: number; token?: string }): Promise<void> {
		const session = await this.#load(sessionId);
		this.#checkFrozen(session, options.token, true);
		if (rel === "" || rel === "/workspace") fail("EISDIR", `${rel} is the workspace directory`);
		const file = await this.#resolve(sessionId, rel, true);
		const data = Buffer.from(dataB64, "base64");
		session.writes += 1;
		try {
			await fs.mkdir(path.dirname(file), { recursive: true });
			const mode = options.mode === undefined ? undefined : options.mode & 0o777;
			const handle = await fs.open(file, "r+", 0o644).catch(async (error) => {
				if (codeOf(error) !== "ENOENT") throw error;
				return fs.open(file, "w", mode ?? 0o644);
			});
			try {
				if (options.truncate === true) await handle.truncate(0);
				const at = Math.max(0, Math.floor(offset) || 0);
				if (data.length > 0) await handle.write(data, 0, data.length, at);
				if (mode !== undefined) await handle.chmod(mode);
			} finally {
				await handle.close();
			}
		} finally {
			session.writes -= 1;
		}
	}

	async remove(sessionId: string, rel: string, token?: string): Promise<void> {
		const session = await this.#load(sessionId);
		this.#checkFrozen(session, token, true);
		if (rel === "" || rel === "/workspace") fail("EPERM", "the workspace root itself cannot be removed");
		const file = await this.#resolve(sessionId, rel, false);
		await fs.rm(file, { recursive: true });
	}

	async quiesce(sessionId: string): Promise<{ token: string; instanceId: string }> {
		const session = await this.#load(sessionId);
		if (session.meta.frozen) {
			if (session.meta.frozen.instanceId === this.instanceId) return { token: session.meta.frozen.token, instanceId: this.instanceId };
			fail("session_freeze_mismatch", "the coding session was frozen by another engine instance");
		}
		if (session.execs.size > 0 || session.writes > 0) fail("session_busy", "the coding session still has running commands or writes");
		const frozen: Frozen = { token: randomUUID(), instanceId: this.instanceId, at: Date.now() };
		session.meta = { ...session.meta, frozen };
		await this.#save(sessionId, session.meta);
		return { token: frozen.token, instanceId: frozen.instanceId };
	}

	async unfreeze(sessionId: string, token: string, instanceId?: string): Promise<void> {
		const session = await this.#load(sessionId).catch((error) => {
			if (codeOf(error) === "session_not_found" || (error as CodingWorkspaceError)?.code === "session_not_found") return null;
			throw error;
		});
		if (!session) return;
		const frozen = session.meta.frozen;
		if (!frozen) fail("session_not_frozen", "the coding session is not frozen");
		if (frozen.token !== token) fail("session_freeze_mismatch", "the freeze token does not match this coding session");
		if (instanceId !== undefined && instanceId !== frozen.instanceId) fail("session_instance_mismatch", "the coding session belongs to another engine instance");
		session.meta = { ...session.meta, frozen: null };
		await this.#save(sessionId, session.meta);
	}

	async destroy(sessionId: string, options: { force?: boolean; safe?: boolean; token?: string; instanceId?: string } = {}): Promise<void> {
		this.#dir(sessionId);
		const dir = path.join(this.#dir(sessionId));
		if (!existsSync(path.join(dir, "meta.json"))) return;
		const session = await this.#load(sessionId);
		if (options.safe === true) {
			const frozen = session.meta.frozen;
			if (!frozen) fail("session_not_frozen", "a safe destroy needs a freeze first");
			if (!options.token || options.token !== frozen.token) fail("session_freeze_mismatch", "the freeze token does not match this coding session");
			if (options.instanceId !== undefined && options.instanceId !== frozen.instanceId) fail("session_instance_mismatch", "the coding session belongs to another engine instance");
			if (frozen.instanceId !== this.instanceId) fail("session_instance_mismatch", "the coding session was frozen by another engine instance; refusing to delete it");
			if (session.execs.size > 0 || session.writes > 0) fail("session_busy", "the coding session still has running commands or writes");
		} else {
			for (const exec of [...session.execs]) this.#kill(exec, "SIGTERM");
		}
		await fs.rm(dir, { recursive: true, force: true });
		this.#sessions.delete(sessionId);
	}

	#kill(exec: RunningExec, signal: string): void {
		const pid = exec.child.pid;
		if (pid === undefined) return;
		try {
			process.kill(-pid, signal as NodeJS.Signals);
		} catch {
			try {
				exec.child.kill(signal as NodeJS.Signals);
			} catch {}
		}
	}

	#childEnv(sessionId: string, extra?: Record<string, string>): Record<string, string> {
		const dir = this.#dir(sessionId);
		const base = process.platform === "darwin" ? buildDarwinChildEnv(process.env) : Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !OUTPOST_INTERNAL_ENV_KEYS.has(k)));
		const clean: Record<string, string> = {};
		for (const [key, value] of Object.entries(extra ?? {})) if (typeof value === "string" && !OUTPOST_INTERNAL_ENV_KEYS.has(key)) clean[key] = value;
		return { ...base, ...clean, HOME: path.join(dir, "home"), TMPDIR: path.join(dir, "tmp") };
	}

	openExec(input: CodingExecInput, onEvent: (event: CodingExecEvent) => void): CodingExecHandle {
		const sessionId = input.sessionId;
		// Validated synchronously in shape; existence and freeze are checked by the async open below through the returned handle's first error event path.
		if (!SESSION_ID.test(sessionId)) fail("EINVAL", `session id ${sessionId} is not a name a coding session may have`);
		if (!Array.isArray(input.cmd) || input.cmd.length === 0 || input.cmd.some((c) => typeof c !== "string" || c === "")) fail("EINVAL", "cmd must be a non-empty argv");
		if (process.platform === "win32") fail("ENOSYS", "coding exec needs a POSIX host");
		let started: RunningExec | null = null;
		let failed: CodingWorkspaceError | null = null;
		let aborted = false;
		const queuedStdin: string[] = [];
		let stdinEnded = false;
		let wantedPaused = false;
		const finish = (exec: RunningExec, code: number | null, signal?: string) => {
			if (exec.finished) return;
			exec.finished = true;
			if (exec.timer) clearTimeout(exec.timer);
			if (exec.killTimer) clearTimeout(exec.killTimer);
			for (const pending of exec.pending.splice(0)) onEvent(pending);
			this.#sessions.get(sessionId)?.execs.delete(exec);
			onEvent({ type: "exit", code, ...(signal ? { signal } : {}), ...(exec.timedOut ? { timedOut: true } : {}) });
		};
		void (async () => {
			try {
				const session = await this.#load(sessionId);
				this.#checkFrozen(session, input.quiesceToken);
				const cwd = await this.#resolve(sessionId, input.cwd ?? "", true);
				if (!(await fs.stat(cwd)).isDirectory()) fail("ENOTDIR", "cwd is not a directory");
				const child = spawn(input.cmd[0]!, input.cmd.slice(1), { cwd, env: this.#childEnv(sessionId, input.env), detached: true, stdio: ["pipe", "pipe", "pipe"] });
				const exec: RunningExec = { child, sessionId, paused: wantedPaused, pending: [], finished: false, timedOut: false, timer: undefined, killTimer: undefined };
				started = exec;
				if (wantedPaused) {
					child.stdout?.pause();
					child.stderr?.pause();
				}
				session.execs.add(exec);
				const offer = (type: "stdout" | "stderr", chunk: Buffer) => {
					const event = { type, data: chunk.toString("utf8") };
					if (exec.paused || exec.pending.length > 0) exec.pending.push(event);
					else onEvent(event);
				};
				child.stdout?.on("data", (chunk: Buffer) => offer("stdout", chunk));
				child.stderr?.on("data", (chunk: Buffer) => offer("stderr", chunk));
				child.on("error", (error) => {
					onEvent({ type: "stderr", data: `failed to start ${input.cmd[0]}: ${error.message}\n` });
					finish(exec, null, codeOf(error) === "ENOENT" ? "ENOENT" : "SIGKILL");
				});
				child.on("close", (code, signal) => finish(exec, code, signal ?? undefined));
				if (aborted) this.#kill(exec, "SIGTERM");
				const timeoutMs = Math.max(1, Math.floor(input.timeoutMs) || 120_000);
				exec.timer = setTimeout(() => {
					exec.timedOut = true;
					this.#kill(exec, "SIGTERM");
					exec.killTimer = setTimeout(() => this.#kill(exec, "SIGKILL"), KILL_GRACE_MS);
					exec.killTimer.unref?.();
				}, timeoutMs);
				exec.timer.unref?.();
				child.stdin?.on("error", () => {});
				for (const data of queuedStdin.splice(0)) child.stdin?.write(data);
				if (input.stdin !== undefined) child.stdin?.write(input.stdin);
				if (stdinEnded || input.stdin !== undefined || aborted) child.stdin?.end();
				if (aborted) this.#kill(exec, "SIGTERM");
			} catch (error) {
				failed = error instanceof CodingWorkspaceError ? error : new CodingWorkspaceError(codeOf(error), error instanceof Error ? error.message : String(error));
				onEvent({ type: "exit", code: null, signal: failed.code });
			}
		})();
		return {
			write: (data) => {
				if (!started) {
					queuedStdin.push(data);
					return;
				}
				try {
					started.child.stdin?.write(data);
				} catch {}
			},
			endStdin: () => {
				stdinEnded = true;
				if (!started) return;
				try {
					started.child.stdin?.end();
				} catch {}
			},
			setPaused: (paused) => {
				wantedPaused = paused;
				const exec = started;
				if (!exec || exec.finished) return;
				exec.paused = paused;
				if (paused) {
					exec.child.stdout?.pause();
					exec.child.stderr?.pause();
				} else {
					for (const pending of exec.pending.splice(0)) onEvent(pending);
					exec.child.stdout?.resume();
					exec.child.stderr?.resume();
				}
			},
			abort: () => {
				aborted = true;
				const exec = started;
				if (!exec || exec.finished) return;
				this.#kill(exec, "SIGTERM");
				if (!exec.killTimer) {
					exec.killTimer = setTimeout(() => this.#kill(exec, "SIGKILL"), KILL_GRACE_MS);
					exec.killTimer.unref?.();
				}
				try {
					exec.child.stdin?.end();
				} catch {}
			},
		};
	}

	/** Kills every running coding exec (the connection or the engine is going away); sessions and their files stay. */
	close(): void {
		for (const session of this.#sessions.values()) for (const exec of [...session.execs]) this.#kill(exec, "SIGTERM");
	}
}

