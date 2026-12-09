// A ComputeProvider that runs each sandbox as a directory and child processes on this machine: for tests and local development, not a security boundary.
// What it does enforce is what Forge promises of every provider: one checkout per thread, a cleared environment (no PostgreSQL or runtime credentials), and paths kept inside the sandbox.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, promises as fsp, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { WorkspaceBusyError } from "@pim/coding/workspace/types";
import { type ComputeHandle, type ComputeProvider, type ExecOptions, type ExecResult, type QuiesceHandle } from "./compute";

export class LocalSandboxProvider implements ComputeProvider {
	readonly id = "local";
	/** Every create call, including ones whose answer a test dropped. */
	created: string[] = [];
	private readonly activeExecs = new Map<string, number>();
	private readonly activeWrites = new Map<string, number>();
	private readonly frozen = new Map<string, { token: string; instanceId: string }>();

	constructor(private readonly root: string) {
		mkdirSync(root, { recursive: true });
	}

	private dir(tag: string) {
		return join(this.root, createHash("sha256").update(tag).digest("hex").slice(0, 24));
	}

	private instanceFile(tag: string) {
		return join(this.dir(tag), "instance-id");
	}

	private readInstanceId(tag: string): string | null {
		try {
			return readFileSync(this.instanceFile(tag), "utf8").trim() || null;
		} catch {
			return null;
		}
	}

	private async findBackgroundProcesses(tag: string): Promise<number> {
		if (process.platform !== "linux") return 0;
		const rootDir = resolve(this.dir(tag));
		const workDir = resolve(this.workdir({ id: rootDir, provider: this.id, tag }));
		const homeDir = resolve(join(rootDir, "home"));
		const prefix = `${workDir}${sep}`;
		const homeMarker = `HOME=${homeDir}\0`;
		let entries: string[];
		try {
			entries = await fsp.readdir("/proc");
		} catch {
			return 0;
		}
		let count = 0;
		for (const name of entries) {
			if (!/^\d+$/.test(name)) continue;
			if (Number(name) === process.pid) continue;
			try {
				const cwd = await fsp.readlink(`/proc/${name}/cwd`);
				if (cwd === workDir || cwd.startsWith(prefix)) {
					count++;
					continue;
				}
			} catch {}
			try {
				const envText = await fsp.readFile(`/proc/${name}/environ`, "utf8");
				if (envText.includes(homeMarker)) count++;
			} catch {}
		}
		return count;
	}

	workdir(handle: ComputeHandle) {
		return join(this.dir(handle.tag), "workspace");
	}

	async find(tag: string): Promise<ComputeHandle | null> {
		return existsSync(join(this.dir(tag), "tag")) ? { id: this.dir(tag), provider: this.id, tag } : null;
	}

	async create(tag: string, _spec: { image?: string } = {}): Promise<ComputeHandle> {
		this.created.push(tag);
		const d = this.dir(tag);
		const existed = existsSync(join(d, "tag"));
		mkdirSync(join(d, "workspace"), { recursive: true });
		mkdirSync(join(d, "home"), { recursive: true });
		writeFileSync(join(d, "tag"), tag);
		if (!existed || !existsSync(this.instanceFile(tag))) {
			writeFileSync(this.instanceFile(tag), randomUUID());
		}
		return { id: d, provider: this.id, tag };
	}

	private assertNotFrozen(tag: string, quiesceToken?: string): void {
		const f = this.frozen.get(tag);
		if (f && f.token !== quiesceToken) {
			throw new WorkspaceBusyError("session_frozen", `Local sandbox ${tag} is frozen for teardown`);
		}
	}

	async quiesce(handle: ComputeHandle): Promise<QuiesceHandle> {
		const tag = handle.tag;
		if (this.frozen.has(tag)) throw new WorkspaceBusyError("session_frozen", `Local sandbox ${tag} is already frozen`);
		if ((this.activeExecs.get(tag) ?? 0) > 0 || (this.activeWrites.get(tag) ?? 0) > 0) {
			throw new WorkspaceBusyError("session_busy", `Local sandbox ${tag} has active commands or file writes`);
		}
		const instanceId = this.readInstanceId(tag) ?? randomUUID();
		const token = randomUUID();
		this.frozen.set(tag, { token, instanceId });
		try {
			const bg = await this.findBackgroundProcesses(tag);
			if (bg > 0 || (this.activeExecs.get(tag) ?? 0) > 0 || (this.activeWrites.get(tag) ?? 0) > 0) {
				this.frozen.delete(tag);
				throw new WorkspaceBusyError("session_busy", `Local sandbox ${tag} has ${bg} active background process(es)`);
			}
		} catch (err) {
			if (this.frozen.get(tag)?.token === token) this.frozen.delete(tag);
			throw err;
		}
		return { token, instanceId };
	}

	async unfreeze(handle: ComputeHandle, quiesce: QuiesceHandle): Promise<void> {
		if (this.frozen.get(handle.tag)?.token === quiesce.token) this.frozen.delete(handle.tag);
	}

	async exec(handle: ComputeHandle, command: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
		this.assertNotFrozen(handle.tag, options.quiesceToken);
		const base = resolve(this.workdir(handle));
		const cwd = resolve(base, options.cwd ?? ".");
		if (cwd !== base && !cwd.startsWith(base + sep)) throw new Error(`Path escapes the sandbox: ${options.cwd}`);
		const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(this.dir(handle.tag), "home"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", ...options.env };
		this.activeExecs.set(handle.tag, (this.activeExecs.get(handle.tag) ?? 0) + 1);
		let finished = false;
		const release = () => {
			if (finished) return;
			finished = true;
			const next = (this.activeExecs.get(handle.tag) ?? 1) - 1;
			if (next <= 0) this.activeExecs.delete(handle.tag);
			else this.activeExecs.set(handle.tag, next);
		};
		return new Promise((done) => {
			const child = spawn(command[0]!, command.slice(1), { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
			let stdout = "";
			let stderr = "";
			let timedOut = false;
			const timer = options.timeoutMs ? setTimeout(() => ((timedOut = true), child.kill("SIGKILL")), options.timeoutMs) : null;
			child.stdout.on("data", (d) => (stdout += d));
			child.stderr.on("data", (d) => (stderr += d));
			child.on("error", (e) => {
				if (timer) clearTimeout(timer);
				release();
				done({ code: null, stdout, stderr: String(e) });
			});
			child.on("close", (code) => {
				if (timer) clearTimeout(timer);
				release();
				done({ code, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
			});
			// A command that exits without reading its input is not an error of ours.
			child.stdin.on("error", () => {});
			child.stdin.end(options.stdin ?? "");
		});
	}

	/** Workspace file access for local sandboxes: relative paths resolve under `workdir`; absolute paths work directly (matching `ProviderGitHost`'s `scratchDir`). */
	async workspace(handle: ComputeHandle, options?: { quiesceToken?: string }): Promise<import("@pim/coding/workspace/types").Workspace> {
		const workdir = resolve(this.workdir(handle));
		const target = (p: string) => (isAbsolute(p) ? resolve(p) : resolve(workdir, p));
		const tag = handle.tag;
		const token = options?.quiesceToken;
		return {
			readFile: async (p: string) => new Uint8Array(readFileSync(target(p))),
			writeFile: async (p: string, d: Uint8Array) => {
				this.assertNotFrozen(tag, token);
				this.activeWrites.set(tag, (this.activeWrites.get(tag) ?? 0) + 1);
				try {
					const full = target(p);
					mkdirSync(dirname(full), { recursive: true });
					writeFileSync(full, d);
				} finally {
					const next = (this.activeWrites.get(tag) ?? 1) - 1;
					if (next <= 0) this.activeWrites.delete(tag);
					else this.activeWrites.set(tag, next);
				}
			},
			stat: async (p: string) => {
				const full = target(p);
				const st = lstatSync(full);
				return { name: full.split(sep).pop() ?? "", type: st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "dir" : "file", size: st.size, mode: st.mode & 0o7777, mtimeMs: st.mtimeMs };
			},
			remove: async (p: string) => {
				this.assertNotFrozen(tag, token);
				this.activeWrites.set(tag, (this.activeWrites.get(tag) ?? 0) + 1);
				try {
					rmSync(target(p), { recursive: true, force: true });
				} finally {
					const next = (this.activeWrites.get(tag) ?? 1) - 1;
					if (next <= 0) this.activeWrites.delete(tag);
					else this.activeWrites.set(tag, next);
				}
			},
		} as never;
	}

	async destroySafe(handle: ComputeHandle, quiesce: QuiesceHandle): Promise<void> {
		const tag = handle.tag;
		const d = this.dir(tag);
		if (!existsSync(d)) {
			this.frozen.delete(tag);
			return;
		}
		const currentInstance = this.readInstanceId(tag);
		if (quiesce.instanceId && currentInstance && currentInstance !== quiesce.instanceId) {
			throw new WorkspaceBusyError("session_instance_mismatch", `Local sandbox ${tag} belongs to a newer workspace instance`);
		}
		const f = this.frozen.get(tag);
		if (!f || f.token !== quiesce.token) {
			throw new WorkspaceBusyError("session_not_frozen", `Safe deletion of local sandbox ${tag} requires an active matching quiesce token`);
		}
		if ((this.activeExecs.get(tag) ?? 0) > 0 || (this.activeWrites.get(tag) ?? 0) > 0) {
			throw new WorkspaceBusyError("session_busy", `Local sandbox ${tag} has active commands or file writes`);
		}
		const bg = await this.findBackgroundProcesses(tag);
		if (bg > 0 || (this.activeExecs.get(tag) ?? 0) > 0 || (this.activeWrites.get(tag) ?? 0) > 0 || this.frozen.get(tag)?.token !== quiesce.token) {
			throw new WorkspaceBusyError("session_busy", `Local sandbox ${tag} has ${bg} active background process(es)`);
		}
		rmSync(d, { recursive: true, force: true });
		this.frozen.delete(tag);
	}

	async destroy(handle: ComputeHandle): Promise<void> {
		rmSync(this.dir(handle.tag), { recursive: true, force: true });
		this.frozen.delete(handle.tag);
	}

	/** Tags of the sandboxes that exist. */
	list(): string[] {
		return readdirSync(this.root).flatMap((d) => (existsSync(join(this.root, d, "tag")) ? [readFileSync(join(this.root, d, "tag"), "utf8")] : []));
	}
}
