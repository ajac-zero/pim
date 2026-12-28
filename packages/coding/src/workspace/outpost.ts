// Coding workspaces on a paired Outpost: visible per-thread Git worktrees under the person's configured
// projects folder (default ~/Developer/Pim), separated from Pim app state and harness auth under ~/.pim/coding-workspaces,
// reached over the Relay connection (`coding_ws_*` calls and streamed exec frames; the engine in services/computer/pim-computer.ts
// is the device side). Commands retain the person's real HOME, toolchain PATH, and Git settings (only harnesses that lack
// vendor config-dir overrides, such as Antigravity, use a narrow isolated-HOME exception). Neither a normal folder nor an
// alternate HOME is security isolation: every session runs as the machine's user, who owns the machine. That is the honest
// trusted-owner model, and the UI says so. Files move in 256 KiB chunks (base64), so a file over the bus's 1 MiB message limit
// still fits; exec output streams with pause-based backpressure, stdin frames go up as they are written, and abort kills the
// command's process group on the device. A workspace refuses to be made or run where the device cannot supervise it safely
// (see the device engine), and quiesce fails closed there: Forge then keeps the workspace instead of deleting unproven work.
import { createHash } from "node:crypto";
import {
	type ExecEvent,
	type ExecOptions,
	type FileStat,
	type VerifiedSiblingWorktrees,
	type Workspace,
	WorkspaceBusyError,
	WorkspaceFileError,
	type WorkspaceFilter,
	type WorkspaceInfo,
	WorkspaceLimitError,
	WorkspaceNotFoundError,
	WorkspacePathError,
	WorkspaceUnsupportedError,
	type WorkspaceProvider,
	type WorkspaceQuiesceHandle,
	type WorkspaceRef,
	type WorkspaceSpec,
	WORKSPACE_ROOT,
} from "./types";

/** One coding exec to open on the device, as the Relay carries it. */
export type OutpostExecInput = {
	readonly sessionId: string;
	readonly cmd: readonly string[];
	readonly cwd?: string;
	readonly env?: Record<string, string>;
	readonly stdin?: string;
	readonly timeoutMs: number;
	readonly quiesceToken?: string;
};
/** The live side of an open device exec. */
export interface OutpostExecHandle {
	write(data: string): void;
	endStdin(): void;
	abort(): void;
	setPaused?(paused: boolean): void;
}
/** What the provider needs of the Relay connection to one device: calls for files and lifecycle, a stream for exec. */
export interface OutpostTransport {
	call<T = unknown>(op: string, args: Record<string, unknown>, timeoutMs?: number): Promise<T>;
	openExec(input: OutpostExecInput, onEvent: (event: ExecEvent) => void): Promise<OutpostExecHandle>;
}

export type OutpostProviderOptions = {
	/** The device's transport: one paired outpost, already authorized for its owner. */
	transport: OutpostTransport;
	/** This provider's stable id, encoding its destination (for example `outpost:<ownerId>:<computerId>`), so a stored handle routes back here. */
	id?: string;
};

const CHUNK_BYTES = 256 * 1024;
/** Events buffered for a consumer that has not read yet; past this the device is paused until the consumer catches up. */
const MAX_QUEUED_EVENTS = 256;
/** Bytes buffered for a consumer that has not read yet; past either bound the device is paused. One event can be large, so the count alone is not a bound. */
const MAX_QUEUED_BYTES = 1024 * 1024;
/** Stdin frames are at most this many bytes, code point by code point, so no frame ever nears the bus limit. */
const STDIN_FRAME_BYTES = 16 * 1024;
/** Splits stdin into bounded frames on code-point boundaries (a surrogate pair never straddles two writes). */
const chunkExecStdin = (text: string): string[] => {
	const pieces: string[] = [];
	let current = "";
	let bytes = 0;
	for (const ch of text) {
		const size = Buffer.byteLength(ch);
		if (bytes + size > STDIN_FRAME_BYTES && current !== "") {
			pieces.push(current);
			current = "";
			bytes = 0;
		}
		current += ch;
		bytes += size;
	}
	if (current !== "") pieces.push(current);
	return pieces;
};
/** The session id a thread's workspace carries on the device: its own when the device accepts it (1 to 63 of `[a-z0-9-]`), else a hash of it. */
const SESSION_ID = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const deviceSession = (sessionId: string): string =>
	SESSION_ID.test(sessionId) ? sessionId : `s${createHash("sha256").update(sessionId).digest("hex").slice(0, 40)}`;

type DeviceStat = { name: string; type: "file" | "dir" | "symlink"; size: number; mode: number; mtimeMs: number };
type DeviceErrorShape = { code?: unknown; message?: unknown; remote?: { code?: unknown } };

const errorCode = (error: unknown): string | undefined => {
	if (typeof error !== "object" || error === null) return undefined;
	const e = error as DeviceErrorShape;
	// A Relay failure's own code is generic ("computer_error"); the device's structured code rides in `remote`, so it wins when both are present.
	if (typeof e.remote?.code === "string") return e.remote.code;
	if (typeof e.code === "string") return e.code;
	const message = typeof e.message === "string" ? e.message : "";
	const known = /^(ENOENT|ENOTDIR|EISDIR|EACCES|EPERM|EINVAL|ENOSYS|EPAUSED|EAGAIN|ESTALE|ECANCELED|ownership_mismatch|metadata_invalid|session_busy|session_frozen|session_not_frozen|session_instance_mismatch|session_freeze_mismatch|quiesce_unverifiable)\b/.exec(message);
	return known?.[1];
};

/** Turns a failed device call into the workspace error its caller expects. */
function failure(error: unknown, path: string): Error {
	const code = errorCode(error);
	const message = error instanceof Error ? error.message : String(error);
	switch (code) {
		case "session_busy":
		case "session_frozen":
		case "session_not_frozen":
		case "session_instance_mismatch":
		case "session_freeze_mismatch":
		case "quiesce_unverifiable":
			return new WorkspaceBusyError(code as WorkspaceBusyError["code"], message);
		case "ENOENT":
		case "ENOTDIR":
		case "EISDIR":
			return new WorkspaceFileError(message);
		case "EACCES":
		case "EPERM":
		case "ownership_mismatch":
			return code === "ownership_mismatch" || /outside|escapes|not owned|symlink/i.test(message) ? new WorkspacePathError(path) : new WorkspaceFileError(message);
		case "ENOSPC":
		case "EDQUOT":
			return new WorkspaceLimitError(message);
		case "ENOSYS":
			return new WorkspaceUnsupportedError(message);
		default:
			if (/session_not_found|no such session/i.test(message)) return new WorkspaceNotFoundError(message);
			if (/doesn't know the call|does not offer|not supported|Update pim-computer/i.test(message)) return new WorkspaceUnsupportedError(message);
			return error instanceof Error ? error : new Error(message);
	}
}

/** A caller path as the device names it: under `/workspace`, relative to the session root, with no escape. */
function devicePath(p: string): string {
	if (p === WORKSPACE_ROOT || p === "." || p === "") return "";
	const rel = p.startsWith(`${WORKSPACE_ROOT}/`) ? p.slice(WORKSPACE_ROOT.length + 1) : p.startsWith("/") ? null : p;
	if (rel === null) throw new WorkspacePathError(p);
	const parts: string[] = [];
	for (const part of rel.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (parts.length === 0) throw new WorkspacePathError(p);
			parts.pop();
		} else parts.push(part);
	}
	return parts.join("/");
}

class OutpostWorkspace implements Workspace {
	readonly root = WORKSPACE_ROOT;
	readonly preserveUserHome = true;
	readonly gitHelperCommand = 'node "$PIM_GIT_HELPER"';

	constructor(
		private readonly transport: OutpostTransport,
		private readonly sessionId: string,
		private readonly quiesceToken?: string,
	) {}

	private async call<T = unknown>(op: string, args: Record<string, unknown>): Promise<T> {
		try {
			return await this.transport.call<T>(op, { sessionId: this.sessionId, ...(this.quiesceToken ? { quiesceToken: this.quiesceToken } : {}), ...args });
		} catch (error) {
			throw failure(error, String(args.path ?? ""));
		}
	}

	async *exec(cmd: string[], o: ExecOptions): AsyncIterable<ExecEvent> {
		const killed: ExecEvent = { type: "exit", code: null, signal: "SIGKILL" };
		if (o.signal?.aborted) return yield killed;
		const queue: ExecEvent[] = [];
		let queuedBytes = 0;
		let notify: (() => void) | undefined;
		let failure_: Error | undefined;
		let handle: OutpostExecHandle | undefined;
		let exited = false;
		const wake = () => {
			notify?.();
			notify = undefined;
		};
		// Abort always ends the stream itself, exactly once: transports delete their registration on abort without an exit frame, so waiting for one would hang.
		const finishKilled = () => {
			if (exited) return;
			exited = true;
			queue.push(killed);
			wake();
		};
		let abortResolve!: () => void;
		const abortedWhileOpening = new Promise<"aborted">((resolve) => (abortResolve = () => resolve("aborted")));
		const onAbort = () => {
			handle?.abort();
			finishKilled();
			abortResolve();
		};
		o.signal?.addEventListener("abort", onAbort, { once: true });
		// Stdin never rides in the open request (it would cross the bus whole); it follows in bounded frames once the exec is open.
		const input: OutpostExecInput = {
			sessionId: this.sessionId,
			cmd,
			timeoutMs: o.timeoutMs,
			...(o.cwd === undefined ? {} : { cwd: o.cwd }),
			...(o.env === undefined ? {} : { env: o.env }),
			...(this.quiesceToken ? { quiesceToken: this.quiesceToken } : {}),
		};
		try {
			const opening = this.transport.openExec(input, (event) => {
				if (exited) return;
				if (event.type === "exit") exited = true;
				queue.push(event);
				queuedBytes += event.type === "exit" ? 0 : Buffer.byteLength(event.data);
				if (event.type !== "exit" && (queue.length >= MAX_QUEUED_EVENTS || queuedBytes >= MAX_QUEUED_BYTES)) handle?.setPaused?.(true);
				wake();
			});
			const opened = await Promise.race([opening, abortedWhileOpening]);
			if (opened === "aborted") {
				// The open may still land; abort its handle whenever it does so nothing runs unowned.
				void opening
					.then((late) => late.abort())
					.catch(() => {});
				return yield killed;
			}
			handle = opened;
			if (o.stdin !== undefined) {
				for (const piece of chunkExecStdin(o.stdin)) handle.write(piece);
				handle.endStdin();
			}
			if (o.signal?.aborted) handle.abort();
			for (;;) {
				while (queue.length > 0) {
					const event = queue.shift()!;
					queuedBytes -= event.type === "exit" ? 0 : Buffer.byteLength(event.data);
					if (queue.length < MAX_QUEUED_EVENTS / 2 && queuedBytes < MAX_QUEUED_BYTES / 2) handle?.setPaused?.(false);
					yield event;
					if (event.type === "exit") return;
				}
				if (failure_) throw failure_;
				if (exited) return;
				await new Promise<void>((resolve) => (notify = resolve));
			}
		} catch (error) {
			if (o.signal?.aborted) return yield killed;
			throw failure(error, o.cwd ?? "");
		} finally {
			o.signal?.removeEventListener("abort", onAbort);
			if (!exited) handle?.abort();
			handle?.setPaused?.(false);
		}
	}

	async readFile(p: string): Promise<Uint8Array> {
		const rel = devicePath(p);
		const stat = await this.call<DeviceStat>("coding_ws_stat", { path: rel });
		if (stat.type !== "file") throw new WorkspaceFileError(`${p} is not a file`);
		const chunks: Uint8Array[] = [];
		for (let offset = 0; offset < stat.size; offset += CHUNK_BYTES) {
			const page = await this.call<{ data: string }>("coding_ws_read", { path: rel, offset, length: Math.min(CHUNK_BYTES, stat.size - offset) });
			chunks.push(new Uint8Array(Buffer.from(page.data, "base64")));
		}
		const out = new Uint8Array(stat.size);
		let at = 0;
		for (const chunk of chunks) (out.set(chunk, at), (at += chunk.byteLength));
		return out;
	}

	async writeFile(p: string, data: Uint8Array, mode?: number): Promise<void> {
		const rel = devicePath(p);
		if (rel === "") throw new WorkspaceFileError(`${p} is a directory`);
		if (data.byteLength === 0) {
			await this.call("coding_ws_write", { path: rel, offset: 0, data: "", truncate: true, ...(mode === undefined ? {} : { mode }) });
			return;
		}
		for (let offset = 0; offset < data.byteLength; offset += CHUNK_BYTES) {
			const chunk = data.subarray(offset, Math.min(offset + CHUNK_BYTES, data.byteLength));
			await this.call("coding_ws_write", {
				path: rel,
				offset,
				data: Buffer.from(chunk).toString("base64"),
				...(offset === 0 ? { truncate: true } : {}),
				...(mode === undefined ? {} : { mode }),
			});
		}
	}

	async list(p: string): Promise<FileStat[]> {
		const entries = await this.call<DeviceStat[]>("coding_ws_list", { path: devicePath(p) });
		return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	}

	async stat(p: string): Promise<FileStat> {
		return this.call<DeviceStat>("coding_ws_stat", { path: devicePath(p) });
	}

	async remove(p: string): Promise<void> {
		const rel = devicePath(p);
		if (rel === "") throw new WorkspaceFileError("The workspace root itself cannot be removed");
		await this.call("coding_ws_remove", { path: rel });
	}

	async verifiedSiblingWorktrees(): Promise<VerifiedSiblingWorktrees | null> {
		try {
			return await this.call<VerifiedSiblingWorktrees | null>("coding_ws_verified_siblings", {});
		} catch (error) {
			if (error instanceof WorkspaceUnsupportedError) return null;
			throw error;
		}
	}
}

/** The provider for a paired Outpost: one session directory per coding session on the device, made only where the device can supervise it. */
export class OutpostWorkspaceProvider implements WorkspaceProvider {
	readonly id: string;
	readonly #transport: OutpostTransport;

	constructor(options: OutpostProviderOptions) {
		this.#transport = options.transport;
		this.id = options.id ?? "outpost";
	}

	#ref(sessionId: string): WorkspaceRef {
		return { id: deviceSession(sessionId), providerId: this.id, sessionId };
	}

	private async call<T = unknown>(op: string, args: Record<string, unknown> = {}): Promise<T> {
		try {
			return await this.#transport.call<T>(op, args);
		} catch (error) {
			throw failure(error, "");
		}
	}

	async create(spec: WorkspaceSpec): Promise<WorkspaceRef> {
		const sessionId = deviceSession(spec.sessionId);
		const hasRepo = Boolean(spec.repo?.url);
		const ephemeral = !hasRepo && (spec.sessionId.startsWith("login-") || spec.sessionId.startsWith("quota-"));
		await this.call("coding_ws_create", {
			sessionId,
			...(hasRepo ? { repo: { url: spec.repo.url, ref: spec.repo.ref, branch: spec.repo.branch } } : {}),
			...(ephemeral ? { ephemeral: true } : {}),
		});
		return this.#ref(spec.sessionId);
	}

	async get(ref: WorkspaceRef, o?: { quiesceToken?: string }): Promise<Workspace | null> {
		const sessionId = deviceSession(ref.sessionId);
		if (ref.id !== sessionId) return null;
		try {
			await this.call("coding_ws_stat", { sessionId, path: "", ...(o?.quiesceToken ? { quiesceToken: o.quiesceToken } : {}) });
		} catch (error) {
			if (error instanceof WorkspaceNotFoundError) return null;
			throw error;
		}
		return new OutpostWorkspace(this.#transport, sessionId, o?.quiesceToken);
	}

	async list(filter: WorkspaceFilter = {}): Promise<WorkspaceInfo[]> {
		if (filter.state !== undefined && filter.state !== "running") return [];
		const sessions = await this.call<{ sessionId: string; createdAt: number }[]>("coding_ws_list_sessions", {});
		const wanted = filter.sessionId === undefined ? null : deviceSession(filter.sessionId);
		return sessions
			.filter((s) => wanted === null || s.sessionId === wanted)
			.map((s) => ({
				ref: { id: s.sessionId, providerId: this.id, sessionId: filter.sessionId ?? s.sessionId },
				state: "running" as const,
				createdAt: s.createdAt,
			}));
	}

	async quiesce(ref: WorkspaceRef): Promise<WorkspaceQuiesceHandle> {
		const sessionId = deviceSession(ref.sessionId);
		if (ref.id !== sessionId) throw new WorkspaceNotFoundError(`No such workspace ${ref.id}`);
		const res = await this.call<{ token: string; instanceId?: string }>("coding_ws_quiesce", { sessionId });
		return { token: res.token, ...(res.instanceId ? { instanceId: res.instanceId } : {}) };
	}

	async unfreeze(ref: WorkspaceRef, quiesce: WorkspaceQuiesceHandle): Promise<void> {
		try {
			await this.call("coding_ws_unfreeze", {
				sessionId: deviceSession(ref.sessionId),
				quiesceToken: quiesce.token,
				...(quiesce.instanceId ? { instanceId: quiesce.instanceId } : {}),
			});
		} catch (error) {
			if (error instanceof WorkspaceNotFoundError) return;
			throw error;
		}
	}

	async destroySafe(ref: WorkspaceRef, quiesce: WorkspaceQuiesceHandle): Promise<void> {
		await this.call("coding_ws_destroy", {
			sessionId: deviceSession(ref.sessionId),
			safe: true,
			quiesceToken: quiesce.token,
			...(quiesce.instanceId ? { instanceId: quiesce.instanceId } : {}),
		});
	}

	async destroy(ref: WorkspaceRef): Promise<void> {
		await this.call("coding_ws_destroy", { sessionId: deviceSession(ref.sessionId), force: true });
	}
}

export { CHUNK_BYTES as OUTPOST_CHUNK_BYTES, MAX_QUEUED_BYTES as OUTPOST_MAX_QUEUED_BYTES, MAX_QUEUED_EVENTS as OUTPOST_MAX_QUEUED_EVENTS };
