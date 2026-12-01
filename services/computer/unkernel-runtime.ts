import type { GuestPty } from "./guest-terminal.ts";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { ExecArgs, ExecResult } from "./pim-computer.ts";

export const UNKERNEL_REVISION = "280ebb7254fa8518b51223426cf6474b73910574";

type Guest = {
	spawn?(file: string, args: string[], options: { cwd: string; env: Record<string, string>; cols: number; rows: number }): Promise<GuestPty>;
	exec(file: string, args: string[], options: { cwd: string; env: Record<string, string>; signal: AbortSignal; maxBuffer: number; user?: string }): Promise<{ stdout: string; stderr: string; exitCode: number | null; signal: number | null }>;
	snapshot(options: { commit(snapshot: unknown, signal: AbortSignal): Promise<void> }): Promise<unknown>;
	stop(): Promise<unknown>;
};
export type KernelSdk = {
	createKernel(options: Record<string, unknown>): Promise<Guest>;
	nodeFs(root: string): unknown;
	encodeSnapshot(snapshot: unknown): Uint8Array;
	decodeSnapshot(bytes: Uint8Array): unknown;
};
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
	constructor(options: RuntimeOptions) { this.options = options; }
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
			const options = {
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
			return this.#guest;
		} catch (error) {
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
		}, this.options.idleMs ?? 60_000);
		this.#timer.unref();
	}
	async #flush(guest: Guest): Promise<void> {
		// The pinned 9p client caches metadata for one second. Drop clean caches at tool
		// boundaries so host edits are visible immediately and cached file pages do not bloat snapshots.
		const result = await guest.exec("/bin/sh", ["-c", "sync && echo 3 > /proc/sys/vm/drop_caches"], { cwd: "/", env: {}, user: "root", signal: AbortSignal.timeout(30_000), maxBuffer: 4096 });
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
				const pty = await guest.spawn("/bin/bash", ["-l"], { cwd: "/workspace", env: { PIM_WORKSPACE: "/workspace", TERM: "xterm-256color" }, cols, rows });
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
				await this.#flush(guest);
				const signal = AbortSignal.timeout(args.timeoutMs ?? 120_000);
				const result = await guest.exec("/bin/sh", ["-lc", args.command], { cwd: path.posix.join("/workspace", relative), env: { ...args.env, PIM_WORKSPACE: "/workspace" }, signal, maxBuffer: args.maxBytes ?? 64_000 });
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
	idle(): Promise<void> {
		return this.#serial(async () => {
			clearTimeout(this.#timer);
			const guest = this.#guest;
			if (!guest || this.#ptys.size) return;
			const target = path.join(this.options.snapshots, "guest.snapshot");
			const temporary = target + ".tmp";
			try {
				await this.#flush(guest);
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
				await this.#guest?.stop();
				this.#guest = undefined;
				await this.#slot?.close(); this.#slot = undefined;
				await this.#owner?.close(); this.#owner = undefined;
			});
		}
	}
}
