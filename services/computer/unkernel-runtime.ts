import type { GuestPty } from "./guest-terminal.ts";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { checkName, type HostCommand, hostCommandHandler, HostCommandError, type HostCommandEntry, type HostCommandRequest, HostCommandStore, installExecutable, MAX_COMMANDS, parseEntry, removeInstalled } from "./host-commands.ts";
import type { ExecArgs, ExecResult } from "./pim-computer.ts";

export const UNKERNEL_REVISION = "280ebb7254fa8518b51223426cf6474b73910574";

type Guest = {
	spawn?(file: string, args: string[], options: { cwd: string; env: Record<string, string>; cols: number; rows: number }): Promise<GuestPty>;
	exec(file: string, args: string[], options: { cwd: string; env: Record<string, string>; signal: AbortSignal; maxBuffer: number; user?: string }): Promise<{ stdout: string; stderr: string; exitCode: number | null; signal: number | null }>;
	snapshot(options: { commit(snapshot: unknown, signal: AbortSignal): Promise<void> }): Promise<unknown>;
	stop(): Promise<unknown>;
	/** The guest's vsock host, where WASI programs are served; absent in a guest without the device. */
	readonly vsock?: unknown;
	addCommand?(name: string, handler: HostCommand): Promise<void>;
	removeCommand?(name: string): Promise<void>;
};
export type KernelSdk = {
	createKernel(options: Record<string, unknown>): Promise<Guest>;
	nodeFs(root: string): unknown;
	encodeSnapshot(snapshot: unknown): Uint8Array;
	decodeSnapshot(bytes: Uint8Array): unknown;
	/** Runs the guest's WASI programs on the host; an SDK from before it has none. */
	serveWasiPrograms?(vsock: unknown, options?: { log?: (message: string) => void }): { close(): void };
};
/** How long a managed guest waits for a command before it is put to sleep as a snapshot. */
export const DEFAULT_IDLE_MS = 300_000;
export type RuntimeOptions = {
	root: string;
	image?: string;
	snapshots: string;
	guard: string;
	activeGuests?: number;
	memoryMiB?: number;
	idleMs?: number;
	connections?: number;
	bytesPerSecond?: number;
	/** Where host commands are kept (`PIM_UNKERNEL_TOOLS_DIR`); without it the guest has none. */
	toolsDir?: string;
	/** The public-only egress proxy host commands are told to use. */
	proxyUrl?: string;
	load?: () => Promise<KernelSdk>;
	log?: (message: string) => void;
};
export function positiveSetting(value: string | undefined, fallback: number): number {
	const number = value === undefined ? fallback : Number(value);
	if (!Number.isSafeInteger(number) || number < 1) throw new Error(`Expected a positive integer, received ${value}`);
	return number;
}

/** flock locks the inherited open file description; the parent retains it until close, even if a process crashes. */
export async function acquireGuestLock(file: string): Promise<fs.FileHandle | undefined> {
	const handle = await fs.open(file, "a", 0o600);
	const result = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "pipe", handle.fd] });
	if (result.status === 0) return handle;
	await handle.close();
	if (result.status === 1) return undefined;
	throw new Error(`Cannot acquire managed guest lock: ${result.error?.message ?? result.stderr?.toString()}`);
}

/** Host commands are links in `/run/kw/bin`. The guest's login profile can put `~/.local/bin` (slower copies of the same tools) before it, so a shell puts it back first. */
export const KW_BIN_FIRST = 'case ":$PATH:" in ":/run/kw/bin:"*) ;; *) PATH="/run/kw/bin:$PATH"; export PATH ;; esac';

export class UnkernelRuntime {
	readonly options: RuntimeOptions;
	#sdk?: KernelSdk;
	#guest?: Guest;
	#slot?: fs.FileHandle;
	#owner?: fs.FileHandle;
	#timer?: ReturnType<typeof setTimeout>;
	#queue: Promise<unknown> = Promise.resolve();
	#closed = false;
	#ptys = new Set<GuestPty>();
	#wasi?: { close(): void };
	/** The host changed `/workspace` since the guest's last command, so what the guest cached of it may be stale. */
	#dirty = false;
	readonly #store?: HostCommandStore;
	constructor(options: RuntimeOptions) {
		this.options = options;
		if (options.toolsDir) this.#store = new HostCommandStore(options.toolsDir);
	}
	/** Told that a file of `/workspace` was changed from this side: the next command first drops the guest's cached directory entries and inodes. */
	markWorkspaceDirty(): void { this.#dirty = true; }
	#serial<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.#queue.then(fn);
		this.#queue = next.catch(() => {});
		return next;
	}
	async #boot(): Promise<Guest> {
		if (this.#guest) return this.#guest;
		const o = this.options;
		await fs.mkdir(o.snapshots, { recursive: true, mode: 0o700 });
		await fs.mkdir(o.guard, { recursive: true, mode: 0o700 });
		this.#owner ??= await acquireGuestLock(path.join(o.snapshots, "owner.lock"));
		if (!this.#owner) throw new Error("This managed guest's snapshot directory is already owned by another process");
		for (let i = 0; i < (o.activeGuests ?? 1); i++) {
			this.#slot = await acquireGuestLock(path.join(o.guard, `guest-${i}.lock`));
			if (this.#slot) break;
		}
		if (!this.#slot) throw new Error("Managed guest concurrency limit reached; retry after the active guest becomes idle");
		try {
			this.#sdk ??= await (o.load ?? (async () => {
				const entry = process.env.PIM_UNKERNEL_MODULE ?? "/opt/unkernel/js/node.ts";
				return import(pathToFileURL(entry).href) as Promise<KernelSdk>;
			}))();
			const sdk = this.#sdk;
			const commands = await this.#commands();
			const options = {
				...(Object.keys(commands).length ? { commands } : {}),
				...(o.image ? { distro: o.image } : {}),
				worker: true,
				cpus: 1,
				memoryMiB: o.memoryMiB ?? 512,
				transferRestore: true,
				mounts: { "/workspace": sdk.nodeFs(o.root) },
				net: {
					kind: "net",
					backend: {
						kind: "direct",
						egress: "public",
						limits: { connections: o.connections ?? 32, bytes: o.bytesPerSecond ?? 4 * 1024 * 1024, intervalMs: 1000 },
					},
				},
			};
			const snapshot = path.join(o.snapshots, "guest.snapshot");
			let bytes: Uint8Array | undefined;
			try { bytes = await fs.readFile(snapshot); } catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			if (bytes) {
				// Consume durably before resuming; a crash must not replay old guest processes.
				await fs.rm(snapshot);
				const directory = await fs.open(o.snapshots, "r");
				try { await directory.sync(); } finally { await directory.close(); }
				try {
					const payload = bytes.subarray(32);
					if (bytes.length <= 32 || !createHash("sha256").update(payload).digest().equals(bytes.subarray(0, 32))) throw new Error("Snapshot checksum mismatch");
					this.#guest = await sdk.createKernel({ ...options, restore: sdk.decodeSnapshot(payload) });
				} catch (error) {
					o.log?.(`Snapshot restore failed; booting fresh: ${String(error)}`);
					this.#guest = await sdk.createKernel(options);
				}
			} else this.#guest = await sdk.createKernel(options);
			// A fresh or restored guest has cached nothing of the host's files since they last changed.
			this.#dirty = false;
			this.#serveWasi(this.#guest);
			return this.#guest;
		} catch (error) {
			this.#wasi?.close(); this.#wasi = undefined;
			await (this.#guest as Guest | undefined)?.stop();
			this.#guest = undefined;
			await this.#slot.close(); this.#slot = undefined;
			throw error;
		}
	}
	#armIdle(): void {
		if (this.#closed || this.#ptys.size) return;
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => {
			void this.idle().catch((error) => { this.options.log?.(`Idle snapshot failed: ${String(error)}`); this.#armIdle(); });
		}, this.options.idleMs ?? DEFAULT_IDLE_MS);
		this.#timer.unref();
	}
	/** Serves the guest's WASI programs from the host while it runs, where the SDK can. */
	#serveWasi(guest: Guest): void {
		if (!guest.vsock || !this.#sdk?.serveWasiPrograms) return;
		try { this.#wasi = this.#sdk.serveWasiPrograms(guest.vsock, { log: this.options.log }); } catch (error) {
			this.options.log?.(`WASI programs are unavailable: ${String(error)}`);
		}
	}
	/** The host commands the guest starts with: every one in the manifest whose program is still there. */
	async #commands(): Promise<Record<string, HostCommand>> {
		const o = this.options;
		if (!this.#store) return {};
		const commands: Record<string, HostCommand> = {};
		for (const entry of await this.#store.list(o.log)) commands[entry.name] = this.#handler(entry);
		return commands;
	}
	#handler(entry: HostCommandEntry): HostCommand {
		return hostCommandHandler(entry, { root: this.options.root, dir: this.options.toolsDir!, proxyUrl: this.options.proxyUrl ?? "" });
	}
	/** Empties the guest's caches. `3` drops file pages too, so a snapshot is small; `2` drops only directory entries and inodes, which is all the 9p client's one-second metadata cache can hide of a host edit, and leaves the programs' pages cached. */
	async #flush(guest: Guest, what: "2" | "3"): Promise<void> {
		const result = await guest.exec("/bin/sh", ["-c", `sync && echo ${what} > /proc/sys/vm/drop_caches`], { cwd: "/", env: {}, user: "root", signal: AbortSignal.timeout(30_000), maxBuffer: 4096 });
		if (result.exitCode !== 0) throw new Error(`Cannot synchronize guest workspace: ${result.stderr}`);
	}
	openTerminal(cols: number, rows: number): Promise<GuestPty> {
		return this.#serial(async () => {
			if (this.#closed) throw new Error("Managed guest is closed");
			clearTimeout(this.#timer);
			try {
				const guest = await this.#boot();
				if (!guest.spawn) throw new Error("The installed unkernel SDK does not support PTYs");
				// bash, not /bin/sh: the guest's /etc/profile.d/kw-prompt.sh sets a bash-style PS1 (\[ \] \w), which Debian's sh (dash) prints literally.
				const pty = await guest.spawn("/bin/bash", ["-l"], { cwd: "/workspace", env: { PIM_WORKSPACE: "/workspace", TERM: "xterm-256color", PROMPT_COMMAND: KW_BIN_FIRST }, cols, rows });
				this.#ptys.add(pty);
				void pty.ended.catch(() => {}).finally(() => { this.#ptys.delete(pty); this.#armIdle(); });
				return pty;
			} finally { this.#armIdle(); }
		});
	}
	exec(args: ExecArgs, hostCwd: string): Promise<ExecResult> {
		return this.#serial(async () => {
			if (this.#closed) throw new Error("Managed guest is closed");
			clearTimeout(this.#timer);
			const relative = path.relative(this.options.root, hostCwd);
			if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Working directory escapes /workspace");
			try {
				const guest = await this.#boot();
				if (this.#dirty) {
					// Cleared first, so a host edit that lands while this runs is seen by the next command.
					this.#dirty = false;
					await this.#flush(guest, "2").catch((error) => { this.#dirty = true; throw error; });
				}
				const signal = AbortSignal.timeout(args.timeoutMs ?? 120_000);
				const result = await guest.exec("/bin/sh", ["-lc", `${KW_BIN_FIRST}\n${args.command}`], { cwd: path.posix.join("/workspace", relative), env: { ...args.env, PIM_WORKSPACE: "/workspace" }, signal, maxBuffer: args.maxBytes ?? 64_000 });
				args.onOutput?.(result.stdout + result.stderr);
				return { ...result, signal: result.signal === null ? null : String(result.signal), timedOut: false, truncated: false };
			} catch (error) {
				const code = (error as { code?: string }).code;
				if (code === "ABORTED" || code === "ENOBUFS") return { stdout: "", stderr: String(error), exitCode: null, signal: "SIGKILL", timedOut: code === "ABORTED", truncated: code === "ENOBUFS" };
				throw error;
			} finally {
				this.#armIdle();
			}
		});
	}
	// ---- host commands: programs of this machine the guest runs by name (host-commands.ts) ----
	#admin: Promise<unknown> = Promise.resolve();
	/** One change to the set of host commands at a time (an install can take minutes, and must not hold up the guest's commands). */
	#exclusive<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.#admin.then(fn);
		this.#admin = next.catch(() => {});
		return next;
	}
	#hostCommands(): HostCommandStore {
		if (!this.#store) throw new HostCommandError("EUNSUPPORTED", "This computer keeps no host commands: PIM_UNKERNEL_TOOLS_DIR is not set");
		return this.#store;
	}
	async listHostCommands(): Promise<HostCommandEntry[]> { return this.#hostCommands().list(this.options.log); }
	/** Registers a host command: installs or checks its program, records it in `tools.json`, and links it into the running guest (a sleeping guest has it when it wakes). */
	async addHostCommand(request: HostCommandRequest): Promise<HostCommandEntry> {
		const store = this.#hostCommands();
		const checked = parseEntry(request);
		return this.#exclusive(async () => {
			const existing = await store.list(this.options.log);
			if (existing.some((e) => e.name === checked.name)) throw new HostCommandError("EEXIST", `${checked.name} is already a host command: remove it first`);
			if (existing.length >= MAX_COMMANDS) throw new HostCommandError("EINVAL", `At most ${MAX_COMMANDS} host commands can be registered`);
			const o = { root: this.options.root, dir: store.dir, proxyUrl: this.options.proxyUrl ?? "" };
			const executable = await installExecutable(checked, o);
			const entry: HostCommandEntry = { name: checked.name, executable, ...(checked.argsPrefix ? { argsPrefix: checked.argsPrefix } : {}), ...(checked.envAllowlist ? { envAllowlist: checked.envAllowlist } : {}), ...(checked.adminOnly !== undefined ? { adminOnly: checked.adminOnly } : {}), install: checked.install ?? { kind: "path", path: checked.executable! }, addedAt: new Date().toISOString() };
			try {
				await store.update((entries) => ({ entries: [...entries, entry], result: undefined }));
				await this.#serial(async () => {
					const guest = this.#guest;
					if (!guest) return;
					if (!guest.addCommand) throw new HostCommandError("EUNSUPPORTED", "The installed unkernel SDK cannot add host commands to a running guest");
					await guest.addCommand(entry.name, this.#handler(entry));
				});
			} catch (error) {
				await store.update((entries) => ({ entries: entries.filter((e) => e.name !== entry.name), result: undefined })).catch(() => {});
				await removeInstalled(store.dir, entry.name).catch(() => {});
				throw error;
			}
			return entry;
		});
	}
	/** Unregisters a host command: unlinks it from the running guest, updates `tools.json`, and deletes what its install left. False when there was none. */
	async removeHostCommand(name: string): Promise<boolean> {
		const store = this.#hostCommands();
		checkName(name);
		return this.#exclusive(async () => {
			const removed = await store.update((entries) => ({ entries: entries.filter((e) => e.name !== name), result: entries.some((e) => e.name === name) }));
			if (!removed) return false;
			await this.#serial(async () => {
				try { await this.#guest?.removeCommand?.(name); } catch (error) { this.options.log?.(`Cannot unlink host command ${name} from the guest: ${String(error)}`); }
			});
			await removeInstalled(store.dir, name);
			return true;
		});
	}
	idle(): Promise<void> {
		return this.#serial(async () => {
			clearTimeout(this.#timer);
			const guest = this.#guest;
			if (!guest || this.#ptys.size) return;
			const target = path.join(this.options.snapshots, "guest.snapshot");
			const temporary = target + ".tmp";
			try {
				await this.#flush(guest, "3");
				await guest.snapshot({ commit: async (snapshot, signal) => {
					const file = await fs.open(temporary, "w", 0o600);
					try {
						const bytes = this.#sdk!.encodeSnapshot(snapshot);
						await file.writeFile(Buffer.concat([createHash("sha256").update(bytes).digest(), bytes]));
						await file.sync();
					} finally { await file.close(); }
					signal.throwIfAborted();
					await fs.rename(temporary, target);
					const directory = await fs.open(this.options.snapshots, "r");
					try { await directory.sync(); } finally { await directory.close(); }
					if (signal.aborted) { await fs.rm(target, { force: true }); signal.throwIfAborted(); }
				} });
				this.#wasi?.close(); this.#wasi = undefined;
				this.#guest = undefined;
				await this.#slot?.close(); this.#slot = undefined;
			} catch (error) {
				await fs.rm(target, { force: true });
				throw error;
			} finally { await fs.rm(temporary, { force: true }); }
		});
	}
	async close(): Promise<void> {
		this.#closed = true;
		try {
			await Promise.all([...this.#ptys].map((pty) => pty.close()));
			this.#ptys.clear();
			await this.idle();
		} finally {
			await this.#serial(async () => {
				this.#wasi?.close(); this.#wasi = undefined;
				await this.#guest?.stop();
				this.#guest = undefined;
				await this.#slot?.close(); this.#slot = undefined;
				await this.#owner?.close(); this.#owner = undefined;
			});
		}
	}
}
