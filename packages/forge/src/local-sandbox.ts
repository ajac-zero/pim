// A ComputeProvider that runs each sandbox as a directory and child processes on this machine: for tests and local development, not a security boundary.
// Enforces the same durability invariants as `agentd`: per-tag lifecycle serialization, exclusive `instanceId` creation, kernel `tini -s` subreaper containment (catching even `env -i` / `cd /` detached daemons), and fail-closed `/proc` verification.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, promises as fsp, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { WorkspaceBusyError } from "@pim/coding/workspace/types";
import { type ComputeHandle, type ComputeProvider, type ExecOptions, type ExecResult, type QuiesceHandle } from "./compute";

const LOCAL_REAPER_SCRIPT = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const raw = fs.readFileSync(3, "utf8");
try { fs.closeSync(3); } catch {}
const spec = JSON.parse(raw);
const ctrlOut = fs.createWriteStream(null, { fd: 4, autoClose: false });
const send = (o) => { if (!ctrlOut.writableEnded && !ctrlOut.destroyed) ctrlOut.write(JSON.stringify(o) + "\\n"); };
const procRoot = spec.procRoot || "/proc";
const tiniPid = process.ppid;
const myPid = process.pid;
const checkSiblings = () => {
  if (tiniPid <= 1) return "unknown";
  let entries;
  try { entries = fs.readdirSync(procRoot); } catch { return "unknown"; }
  let sawUnknown = false;
  for (const name of entries) {
    if (!/^\\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === myPid || pid === tiniPid) continue;
    let stat;
    try {
      stat = fs.readFileSync(procRoot + "/" + name + "/stat", "utf8");
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ESRCH")) continue;
      sawUnknown = true;
      continue;
    }
    const rp = stat.lastIndexOf(")");
    if (rp < 0) { sawUnknown = true; continue; }
    const fields = stat.slice(rp + 2).split(" ");
    const state = fields[0];
    const ppid = Number(fields[1]);
    if (!state || !Number.isFinite(ppid)) { sawUnknown = true; continue; }
    if (ppid === tiniPid && state !== "Z") return "present";
  }
  return sawUnknown ? "unknown" : "none";
};
const child = spawn(spec.cmd[0], spec.cmd.slice(1), { cwd: spec.cwd, env: spec.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
child.once("error", (e) => { send({ type: "error", message: String(e) }); ctrlOut.end(() => process.exit(1)); });
child.once("spawn", () => {
  send({ type: "spawned", pid: child.pid });
  child.stdin.on("error", () => {});
  child.stdin.end(spec.stdin || "");
});
child.stdout.on("data", (d) => send({ type: "stdout", data: d.toString("utf8") }));
child.stderr.on("data", (d) => send({ type: "stderr", data: d.toString("utf8") }));
child.once("close", (code) => {
  const status = checkSiblings();
  const hasBackground = status !== "none";
  send({ type: "close", code: code ?? null, hasBackground });
  ctrlOut.end(() => {
    try { fs.closeSync(4); } catch {}
    if (status === "none") process.exit(0);
    const t = setInterval(() => { if (checkSiblings() === "none") { clearInterval(t); process.exit(0); } }, 40);
  });
});
`;

function detectTini(override?: string | false): string | null {
	if (override === false || process.platform !== "linux") return null;
	if (typeof override === "string") return existsSync(override) ? override : null;
	for (const candidate of ["/usr/bin/tini", "/bin/tini", "/usr/local/bin/tini"]) {
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

export type LocalSandboxOptions = {
	procRoot?: string;
	tiniPath?: string | false;
};

export class LocalSandboxProvider implements ComputeProvider {
	readonly id = "local";
	/** Every create call, including ones whose answer a test dropped. */
	created: string[] = [];
	private readonly activeExecs = new Map<string, number>();
	private readonly activeReapers = new Map<string, Set<{ pid: number; killAll: () => void }>>();
	private readonly activeWrites = new Map<string, number>();
	private readonly frozen = new Map<string, { token: string; instanceId: string }>();
	private readonly locks = new Map<string, Promise<void>>();
	private readonly bootId = randomUUID();
	private readonly procRoot: string;
	private readonly tiniPath: string | null;

	constructor(
		private readonly root: string,
		options: LocalSandboxOptions = {},
	) {
		mkdirSync(root, { recursive: true });
		this.procRoot = options.procRoot ?? "/proc";
		this.tiniPath = detectTini(options.tiniPath);
	}

	private async withTagLock<T>(tag: string, fn: () => Promise<T>): Promise<T> {
		const prev = this.locks.get(tag) ?? Promise.resolve();
		let release!: () => void;
		const next = new Promise<void>((r) => (release = r));
		const tail = prev.then(() => next);
		this.locks.set(tag, tail);
		await prev;
		try {
			return await fn();
		} finally {
			release();
			if (this.locks.get(tag) === tail) this.locks.delete(tag);
		}
	}

	private dir(tag: string) {
		return join(this.root, createHash("sha256").update(tag).digest("hex").slice(0, 24));
	}

	private instanceFile(tag: string) {
		return join(this.dir(tag), "instance-id");
	}

	private readInstanceMeta(tag: string): { instanceId: string; bootId: string | null } | null {
		try {
			const raw = readFileSync(this.instanceFile(tag), "utf8").trim();
			if (!raw) return null;
			if (raw.startsWith("{")) {
				const parsed = JSON.parse(raw) as { instanceId?: unknown; bootId?: unknown };
				if (typeof parsed.instanceId !== "string" || !parsed.instanceId) return null;
				return { instanceId: parsed.instanceId, bootId: typeof parsed.bootId === "string" ? parsed.bootId : null };
			}
			// Legacy plain-UUID file predates bootId tracking.
			return { instanceId: raw, bootId: null };
		} catch {
			return null;
		}
	}

	private readInstanceId(tag: string): string | null {
		return this.readInstanceMeta(tag)?.instanceId ?? null;
	}

	private ensureInstanceId(tag: string, ownedByCurrentBoot = false): string {
		const existing = this.readInstanceMeta(tag);
		if (existing) return existing.instanceId;
		const instanceId = randomUUID();
		try {
			writeFileSync(
				this.instanceFile(tag),
				JSON.stringify({ instanceId, bootId: ownedByCurrentBoot ? this.bootId : null, createdAt: Date.now() }),
				{ flag: "wx", mode: 0o600 },
			);
			return instanceId;
		} catch (err: any) {
			if (err?.code === "EEXIST") {
				const winner = this.readInstanceMeta(tag);
				if (winner) return winner.instanceId;
			}
			throw err;
		}
	}

	private async readProcComm(pidName: string): Promise<string> {
		try {
			return (await fsp.readFile(`${this.procRoot}/${pidName}/comm`, "utf8")).trim().replace(/[^\w.-]/g, "_").slice(0, 32);
		} catch {
			return "";
		}
	}

	private async inspectProcState(pidName: string): Promise<{ gone: boolean; state: string }> {
		try {
			const stat = await fsp.readFile(`${this.procRoot}/${pidName}/stat`, "utf8");
			const rp = stat.lastIndexOf(")");
			if (rp < 0) return { gone: false, state: "?" };
			const state = stat.slice(rp + 2).split(" ")[0] || "?";
			return { gone: state === "Z" || state === "X", state };
		} catch (err: any) {
			if (err?.code === "ENOENT" || err?.code === "ESRCH") return { gone: true, state: "gone" };
			return { gone: false, state: `err:${err?.code ?? "unknown"}` };
		}
	}

	private async isExitingOrZombie(pidName: string): Promise<{ gone: boolean; state: string }> {
		const first = await this.inspectProcState(pidName);
		if (first.gone) return first;
		await new Promise((r) => setTimeout(r, 15));
		return this.inspectProcState(pidName);
	}

	/** Fail-closed process quiescence verification: requires Linux + tini subreaper + current-boot ownership + readable /proc (checking cwd, environ, and open fds). Never returns 0 on platform/restart/live permission failure! */
	private async verifyNoBackgroundProcesses(tag: string): Promise<number> {
		if (process.platform !== "linux" || !this.tiniPath) {
			throw new WorkspaceBusyError("quiesce_unverifiable", "Safe workspace quiescence requires Linux with tini subreaper support");
		}
		const meta = this.readInstanceMeta(tag);
		if (!meta || meta.bootId !== this.bootId) {
			throw new WorkspaceBusyError("quiesce_unverifiable", `Local sandbox ${tag} predates current provider process; cannot prove no untracked background writers survived restart`);
		}
		let entries: string[];
		try {
			entries = await fsp.readdir(this.procRoot);
		} catch (err: any) {
			throw new WorkspaceBusyError("quiesce_unverifiable", `Cannot read ${this.procRoot} to verify quiescence (${err?.code ?? err?.message})`);
		}
		const liveReapers = this.activeReapers.get(tag)?.size ?? 0;
		if (liveReapers > 0) return liveReapers;

		const rootDir = resolve(this.dir(tag));
		const workDir = resolve(this.workdir({ id: rootDir, provider: this.id, tag }));
		const homeDir = resolve(join(rootDir, "home"));
		const prefix = `${workDir}${sep}`;
		const homeMarker = `HOME=${homeDir}\0`;
		const myUid = typeof process.getuid === "function" ? process.getuid() : null;
		const isGone = (err: any) => err?.code === "ENOENT" || err?.code === "ESRCH";
		let count = 0;
		for (const name of entries) {
			if (!/^\d+$/.test(name)) continue;
			if (Number(name) === process.pid) continue;
			let st;
			try {
				st = await fsp.lstat(`${this.procRoot}/${name}`);
			} catch (err: any) {
				if (isGone(err)) continue;
				const comm = await this.readProcComm(name);
				throw new WorkspaceBusyError("quiesce_unverifiable", `Cannot stat ${this.procRoot}/${name}${comm ? ` (${comm})` : ""} (${err?.code ?? err?.message}); refusing to assume quiescence`);
			}
			if (myUid !== null && myUid !== 0 && st.uid !== myUid) continue;
			const initial = await this.inspectProcState(name);
			if (initial.gone) continue;
			let matched = false;
			let skipPid = false;
			try {
				const cwd = await fsp.readlink(`${this.procRoot}/${name}/cwd`);
				if (cwd === workDir || cwd.startsWith(prefix)) matched = true;
			} catch (err: any) {
				if (isGone(err)) continue;
				if (err?.code === "EACCES") {
					const check = await this.isExitingOrZombie(name);
					if (check.gone) continue;
					const comm = await this.readProcComm(name);
					throw new WorkspaceBusyError("quiesce_unverifiable", `Cannot inspect ${this.procRoot}/${name}/cwd${comm ? ` (${comm})` : ""} state=${check.state} (${err.code}); refusing to assume quiescence`);
				}
				const comm = await this.readProcComm(name);
				throw new WorkspaceBusyError("quiesce_unverifiable", `Cannot inspect ${this.procRoot}/${name}/cwd${comm ? ` (${comm})` : ""} (${err?.code ?? err?.message}); refusing to assume quiescence`);
			}
			if (matched) {
				count++;
				continue;
			}
			try {
				const envText = await fsp.readFile(`${this.procRoot}/${name}/environ`, "utf8");
				if (envText.includes(homeMarker)) matched = true;
			} catch (err: any) {
				if (isGone(err)) continue;
				if (err?.code === "EACCES") {
					const check = await this.isExitingOrZombie(name);
					if (check.gone) continue;
					const comm = await this.readProcComm(name);
					throw new WorkspaceBusyError("quiesce_unverifiable", `Cannot inspect ${this.procRoot}/${name}/environ${comm ? ` (${comm})` : ""} state=${check.state} (${err.code}); refusing to assume quiescence`);
				}
				const comm = await this.readProcComm(name);
				throw new WorkspaceBusyError("quiesce_unverifiable", `Cannot inspect ${this.procRoot}/${name}/environ${comm ? ` (${comm})` : ""} (${err?.code ?? err?.message}); refusing to assume quiescence`);
			}
			if (matched) {
				count++;
				continue;
			}
			try {
				const fds = await fsp.readdir(`${this.procRoot}/${name}/fd`);
				for (const fd of fds) {
					try {
						const target = await fsp.readlink(`${this.procRoot}/${name}/fd/${fd}`);
						if (target === workDir || target.startsWith(prefix)) {
							matched = true;
							break;
						}
					} catch (fdErr: any) {
						if (isGone(fdErr)) continue;
						if (fdErr?.code === "EACCES") {
							const check = await this.isExitingOrZombie(name);
							if (check.gone) {
								skipPid = true;
								break;
							}
							const comm = await this.readProcComm(name);
							throw new WorkspaceBusyError("quiesce_unverifiable", `Cannot inspect ${this.procRoot}/${name}/fd/${fd}${comm ? ` (${comm})` : ""} state=${check.state} (${fdErr.code}); refusing to assume quiescence`);
						}
						const comm = await this.readProcComm(name);
						throw new WorkspaceBusyError("quiesce_unverifiable", `Cannot inspect ${this.procRoot}/${name}/fd/${fd}${comm ? ` (${comm})` : ""} (${fdErr?.code ?? fdErr?.message}); refusing to assume quiescence`);
					}
				}
			} catch (err: any) {
				if (err instanceof WorkspaceBusyError) throw err;
				if (isGone(err)) continue;
				if (err?.code === "EACCES") {
					const check = await this.isExitingOrZombie(name);
					if (check.gone) continue;
					const comm = await this.readProcComm(name);
					throw new WorkspaceBusyError("quiesce_unverifiable", `Cannot inspect ${this.procRoot}/${name}/fd${comm ? ` (${comm})` : ""} state=${check.state} (${err.code}); refusing to assume quiescence`);
				}
				const comm = await this.readProcComm(name);
				throw new WorkspaceBusyError("quiesce_unverifiable", `Cannot inspect ${this.procRoot}/${name}/fd${comm ? ` (${comm})` : ""} (${err?.code ?? err?.message}); refusing to assume quiescence`);
			}
			if (skipPid) continue;
			if (matched) count++;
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
		return this.withTagLock(tag, async () => {
			if (this.frozen.has(tag)) throw new WorkspaceBusyError("session_frozen", `Local sandbox ${tag} is frozen for teardown`);
			this.created.push(tag);
			const d = this.dir(tag);
			const existed = existsSync(join(d, "tag"));
			mkdirSync(join(d, "workspace"), { recursive: true });
			mkdirSync(join(d, "home"), { recursive: true });
			writeFileSync(join(d, "tag"), tag);
			if (!existed) rmSync(this.instanceFile(tag), { force: true });
			this.ensureInstanceId(tag, !existed);
			return { id: d, provider: this.id, tag };
		});
	}

	private assertNotFrozen(tag: string, quiesceToken?: string): void {
		const f = this.frozen.get(tag);
		if (f && f.token !== quiesceToken) {
			throw new WorkspaceBusyError("session_frozen", `Local sandbox ${tag} is frozen for teardown`);
		}
	}

	async quiesce(handle: ComputeHandle): Promise<QuiesceHandle> {
		return this.withTagLock(handle.tag, async () => {
			const tag = handle.tag;
			if (this.frozen.has(tag)) throw new WorkspaceBusyError("session_frozen", `Local sandbox ${tag} is already frozen`);
			if (process.platform !== "linux" || !this.tiniPath) {
				throw new WorkspaceBusyError("quiesce_unverifiable", "Safe workspace quiescence requires Linux with tini subreaper support; retaining workspace");
			}
			const meta = this.readInstanceMeta(tag);
			if (!meta || meta.bootId !== this.bootId) {
				throw new WorkspaceBusyError("quiesce_unverifiable", `Local sandbox ${tag} predates current provider process; cannot prove no untracked background writers survived restart`);
			}
			try {
				await fsp.readdir(this.procRoot);
			} catch (err: any) {
				throw new WorkspaceBusyError("quiesce_unverifiable", `Cannot read ${this.procRoot} to verify process quiescence (${err?.code ?? err?.message}); retaining workspace`);
			}
			if ((this.activeExecs.get(tag) ?? 0) > 0 || (this.activeWrites.get(tag) ?? 0) > 0 || (this.activeReapers.get(tag)?.size ?? 0) > 0) {
				throw new WorkspaceBusyError("session_busy", `Local sandbox ${tag} has active commands, file writes, or background processes`);
			}
			const instanceId = meta.instanceId;
			const token = randomUUID();
			this.frozen.set(tag, { token, instanceId });
			try {
				const bg = await this.verifyNoBackgroundProcesses(tag);
				if (bg > 0 || (this.activeExecs.get(tag) ?? 0) > 0 || (this.activeWrites.get(tag) ?? 0) > 0 || (this.activeReapers.get(tag)?.size ?? 0) > 0) {
					this.frozen.delete(tag);
					throw new WorkspaceBusyError("session_busy", `Local sandbox ${tag} has ${bg} active background process(es)`);
				}
			} catch (err) {
				if (this.frozen.get(tag)?.token === token) this.frozen.delete(tag);
				throw err;
			}
			return { token, instanceId };
		});
	}

	async unfreeze(handle: ComputeHandle, quiesce: QuiesceHandle): Promise<void> {
		return this.withTagLock(handle.tag, async () => {
			const f = this.frozen.get(handle.tag);
			if (!f) return;
			if (!quiesce.token || f.token !== quiesce.token) {
				throw new WorkspaceBusyError("session_freeze_mismatch", `Unfreeze token does not match active freeze on ${handle.tag}`);
			}
			if (quiesce.instanceId && f.instanceId !== quiesce.instanceId) {
				throw new WorkspaceBusyError("session_instance_mismatch", `Unfreeze instanceId does not match active freeze on ${handle.tag}`);
			}
			this.frozen.delete(handle.tag);
		});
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

		// On Linux with `tini`, run non-internal commands beneath `tini -s` (PR_SET_CHILD_SUBREAPER) so even `env -i` / `cd /` detached daemons are kernel-tracked!
		if (this.tiniPath && !options.quiesceToken) {
			return new Promise((done) => {
				const tiniProc = spawn(this.tiniPath!, ["-s", "--", process.execPath, "-e", LOCAL_REAPER_SCRIPT], {
					cwd,
					env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
					stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
				});
				const reapers = this.activeReapers.get(handle.tag) ?? this.activeReapers.set(handle.tag, new Set()).get(handle.tag)!;
				let childPid: number | null = null;
				const reaperEntry = {
					pid: tiniProc.pid ?? 0,
					killAll: () => {
						if (childPid) {
							try {
								process.kill(-childPid, "SIGKILL");
							} catch {}
						}
						try {
							tiniProc.kill("SIGKILL");
						} catch {}
					},
				};
				reapers.add(reaperEntry);
				let tiniExited = false;
				const tiniClosed = new Promise<void>((r) =>
					tiniProc.once("close", () => {
						tiniExited = true;
						reapers.delete(reaperEntry);
						if (reapers.size === 0 && this.activeReapers.get(handle.tag) === reapers) this.activeReapers.delete(handle.tag);
						r();
					}),
				);
				const ctrlIn = tiniProc.stdio[3] as NodeJS.WritableStream;
				const ctrlOut = tiniProc.stdio[4] as NodeJS.ReadableStream;
				ctrlIn.on("error", () => {});
				ctrlIn.end(JSON.stringify({ cmd: [...command], cwd, env, stdin: options.stdin ?? "", procRoot: this.procRoot }));

				let stdout = "";
				let stderr = "";
				let timedOut = false;
				let settled = false;
				let buf = "";
				const timer = options.timeoutMs
					? setTimeout(() => {
							timedOut = true;
							reaperEntry.killAll();
						}, options.timeoutMs)
					: null;
				// An abort that lands before the reaper has spawned the command has no child pid to kill yet, and
				// killing tini alone would orphan the reaper (which then spawns the command anyway): wait for the
				// pid, then kill the whole group. The retry stops when the exec settles.
				let abortRetry: NodeJS.Timeout | null = null;
				const onAbort = () => {
					if (childPid) {
						reaperEntry.killAll();
						return;
					}
					abortRetry ??= setInterval(() => {
						if (settled || childPid) {
							if (abortRetry) clearInterval(abortRetry);
							abortRetry = null;
							if (!settled) reaperEntry.killAll();
						}
					}, 10);
					abortRetry.unref?.();
				};
				if (options.signal) {
					if (options.signal.aborted) onAbort();
					else options.signal.addEventListener("abort", onAbort, { once: true });
				}

				const finish = async (code: number | null, hasBackground: boolean) => {
					if (settled) return;
					settled = true;
					if (timer) clearTimeout(timer);
					options.signal?.removeEventListener("abort", onAbort);
					if (abortRetry) clearInterval(abortRetry);
					if (!hasBackground && !tiniExited) await Promise.race([tiniClosed, new Promise((r) => setTimeout(r, 2000))]);
					release();
					done({ code, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
				};

				const onLine = (line: string) => {
					if (!line.trim()) return;
					let ev: any;
					try {
						ev = JSON.parse(line);
					} catch {
						return;
					}
					if (ev.type === "spawned") childPid = ev.pid;
					else if (ev.type === "stdout") stdout += ev.data;
					else if (ev.type === "stderr") stderr += ev.data;
					else if (ev.type === "error") {
						stderr += ev.message;
						void finish(null, false);
					} else if (ev.type === "close") {
						void finish(ev.code ?? null, ev.hasBackground === true);
					}
				};
				ctrlOut.setEncoding("utf8");
				ctrlOut.on("data", (chunk: string) => {
					buf += chunk;
					const lines = buf.split("\n");
					buf = lines.pop() ?? "";
					for (const l of lines) onLine(l);
				});
				ctrlOut.on("end", () => {
					if (buf.trim()) onLine(buf);
					if (!settled) void finish(null, false);
				});
				tiniProc.once("error", (e) => {
					stderr += String(e);
					void finish(null, false);
				});
			});
		}

		return new Promise((done) => {
			const child = spawn(command[0]!, command.slice(1), { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
			let stdout = "";
			let stderr = "";
			let timedOut = false;
			const killTree = () => {
				try {
					if (child.pid) process.kill(-child.pid, "SIGKILL");
					else child.kill("SIGKILL");
				} catch {
					child.kill("SIGKILL");
				}
			};
			const timer = options.timeoutMs ? setTimeout(() => ((timedOut = true), killTree()), options.timeoutMs) : null;
			const onAbort = () => killTree();
			if (options.signal) {
				if (options.signal.aborted) killTree();
				else options.signal.addEventListener("abort", onAbort, { once: true });
			}
			child.stdout.on("data", (d) => (stdout += d));
			child.stderr.on("data", (d) => (stderr += d));
			child.on("error", (e) => {
				if (timer) clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
				release();
				done({ code: null, stdout, stderr: String(e) });
			});
			child.on("close", (code) => {
				if (timer) clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
				release();
				done({ code, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
			});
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
		return this.withTagLock(handle.tag, async () => {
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
			if (quiesce.instanceId && f.instanceId !== quiesce.instanceId) {
				throw new WorkspaceBusyError("session_instance_mismatch", `Freeze instanceId on ${tag} does not match requested instanceId`);
			}
			if ((this.activeExecs.get(tag) ?? 0) > 0 || (this.activeWrites.get(tag) ?? 0) > 0 || (this.activeReapers.get(tag)?.size ?? 0) > 0) {
				throw new WorkspaceBusyError("session_busy", `Local sandbox ${tag} has active commands, writes, or background processes`);
			}
			const bg = await this.verifyNoBackgroundProcesses(tag);
			if (bg > 0 || (this.activeExecs.get(tag) ?? 0) > 0 || (this.activeWrites.get(tag) ?? 0) > 0 || (this.activeReapers.get(tag)?.size ?? 0) > 0 || this.frozen.get(tag)?.token !== quiesce.token) {
				throw new WorkspaceBusyError("session_busy", `Local sandbox ${tag} has ${bg} active background process(es)`);
			}
			rmSync(d, { recursive: true, force: true });
			this.frozen.delete(tag);
		});
	}

	async destroy(handle: ComputeHandle): Promise<void> {
		return this.withTagLock(handle.tag, async () => {
			for (const r of [...(this.activeReapers.get(handle.tag) ?? [])]) r.killAll();
			rmSync(this.dir(handle.tag), { recursive: true, force: true });
			this.frozen.delete(handle.tag);
		});
	}

	/** Tags of the sandboxes that exist. */
	list(): string[] {
		return readdirSync(this.root).flatMap((d) => (existsSync(join(this.root, d, "tag")) ? [readFileSync(join(this.root, d, "tag"), "utf8")] : []));
	}
}
