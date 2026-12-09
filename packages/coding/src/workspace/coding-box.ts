// Coding workspaces on pim-coding-box: one persistent container (services/workspace-agentd, the `coding-box` image) that runs every coding thread of a deployment. A workspace is a session of it: a directory of its own,
// `<sessions root>/<id>`, with its own home and temporary directory, over the dependency caches and git mirrors every session shares. Commands and files go to agentd over HTTP with a bearer token, so there is no per-command
// gateway call and no sandbox to build: a new thread starts in milliseconds, and its package installs come from the shared caches.
//
// What this does not do, on purpose: it confines no network (the container reaches the internet, so `spec.egress` is not enforced), runs no commands as different users (every session runs as one, and one session's commands
// can read another's directory), and keeps no environment snapshots. Every path a caller passes is confined to the session's directory by agentd (`path_escape` is `WorkspacePathError`); `/workspace` names that directory, so paths
// written for the single-workspace layout still mean the same.
import { createHash } from "node:crypto";
import {
	type ExecEvent,
	type ExecOptions,
	type FileStat,
	type Workspace,
	WorkspaceBusyError,
	WorkspaceFileError,
	type WorkspaceFilter,
	type WorkspaceInfo,
	WorkspaceLimitError,
	WorkspaceLostError,
	WorkspaceNotFoundError,
	WorkspacePathError,
	type WorkspaceProvider,
	type WorkspaceQuiesceHandle,
	type WorkspaceRef,
	type WorkspaceSpec,
} from "./types";

export type CodingBoxOptions = {
	/** agentd's address, such as `http://pim-coding-box:8787`. */
	url: string;
	/** The bearer token agentd was started with (`AGENTD_TOKEN`). */
	token: string;
};

const PROVIDER_ID = "coding-box";
/** What agentd accepts as a session id (services/workspace-agentd/server.mjs). */
const SESSION_ID = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** The agentd session that holds a coding session's workspace: its own id when that is one agentd accepts, else a name made from its hash. */
const boxSession = (sessionId: string): string => (SESSION_ID.test(sessionId) ? sessionId : `s${createHash("sha256").update(sessionId).digest("hex").slice(0, 40)}`);

type Session = { sessionId: string; root: string; createdAt: number };
type AgentdError = { error?: string; message?: string };

/** Turns a failed agentd answer into the error callers of a workspace handle. */
function failure(status: number, body: AgentdError, path: string): Error {
	const message = body.message ?? `agentd answered ${status}`;
	switch (body.error) {
		case "path_escape":
			return new WorkspacePathError(path);
		case "session_not_found":
			return new WorkspaceNotFoundError(message);
		case "not_found":
		case "is_directory":
		case "not_a_directory":
		case "not_empty":
		case "bad_path":
			return new WorkspaceFileError(message);
		case "disk_full":
		case "body_too_large":
			return new WorkspaceLimitError(message);
		case "session_busy":
		case "session_frozen":
		case "session_not_frozen":
		case "session_instance_mismatch":
		case "session_freeze_mismatch":
		case "quiesce_unverifiable":
			return new WorkspaceBusyError(body.error, message);
		case "unauthorized":
			return new Error("pim-coding-box refused the token: PIM_CODING_BOX_TOKEN is not the one it was started with");
		default:
			return new Error(`pim-coding-box: ${body.error ?? status}: ${message}`);
	}
}

/** What `failure` says of a 400 `spawn_failed`. */
const SPAWN_FAILED = "pim-coding-box: spawn_failed: ";

const lost = (cause: unknown) => new WorkspaceLostError(`The coding box stopped answering (${cause instanceof Error ? cause.message : String(cause)}), so what ran in it was lost. The workspace's files are kept if the box's volume is.`);

class CodingBox {
	constructor(private readonly options: CodingBoxOptions) {}

	url(path: string, query: Record<string, string> = {}): string {
		const url = new URL(path, this.options.url.endsWith("/") ? this.options.url : `${this.options.url}/`);
		for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
		return url.toString();
	}

	/** One request; the answer when it succeeds. A network failure is thrown as it is, for the caller to say what it means. */
	async send(method: string, path: string, o: { query?: Record<string, string>; body?: BodyInit; json?: unknown; headers?: Record<string, string>; signal?: AbortSignal; shown?: string } = {}): Promise<Response> {
		const response = await fetch(this.url(path.replace(/^\//, ""), o.query), {
			method,
			headers: { authorization: `Bearer ${this.options.token}`, ...(o.json === undefined ? {} : { "content-type": "application/json" }), ...(o.headers ?? {}) },
			body: o.json === undefined ? o.body : JSON.stringify(o.json),
			signal: o.signal,
		});
		if (response.ok) return response;
		throw failure(response.status, (await response.json().catch(() => ({}))) as AgentdError, o.shown ?? path);
	}
}

class CodingBoxWorkspace implements Workspace {
	constructor(
		private readonly box: CodingBox,
		private readonly id: string,
		readonly root: string,
		private readonly quiesceToken?: string,
	) {}

	private get authHeaders(): Record<string, string> | undefined {
		return this.quiesceToken ? { "x-pim-quiesce-token": this.quiesceToken } : undefined;
	}

	/** A file operation: network failures mean the box is gone. */
	private async file(method: string, action: "file" | "list" | "stat", path: string, o: { query?: Record<string, string>; body?: BodyInit } = {}): Promise<Response> {
		try {
			return await this.box.send(method, `sessions/${this.id}/${action}`, { query: { path, ...o.query }, body: o.body, headers: this.authHeaders, shown: path });
		} catch (error) {
			if (error instanceof TypeError) throw lost(error);
			throw error;
		}
	}

	async *exec(cmd: string[], o: ExecOptions): AsyncIterable<ExecEvent> {
		const killed: ExecEvent = { type: "exit", code: null, signal: "SIGKILL" };
		if (o.signal?.aborted) return yield killed;
		let exited = false;
		// Closing the request makes agentd end the command's whole process group: when the caller aborts, and when it stops reading before the exit.
		const stop = new AbortController();
		try {
			const response = await this.box.send("POST", `sessions/${this.id}/exec`, {
				json: { cmd, timeoutMs: o.timeoutMs, ...(o.cwd === undefined ? {} : { cwd: o.cwd }), ...(o.env === undefined ? {} : { env: o.env }), ...(o.stdin === undefined ? {} : { stdin: o.stdin }) },
				headers: this.authHeaders,
				signal: o.signal ? AbortSignal.any([o.signal, stop.signal]) : stop.signal,
				shown: o.cwd,
			});
			const reader = response.body!.getReader();
			const decoder = new TextDecoder();
			let pending = "";
			const events = function* (text: string, flush: boolean) {
				pending += text;
				const lines = pending.split("\n");
				pending = flush ? "" : (lines.pop() ?? "");
				for (const line of lines) if (line.trim()) yield JSON.parse(line) as { type: "stdout" | "stderr" | "exit"; data?: string; code?: number | null; signal?: string | null; timedOut?: boolean };
			};
			for (;;) {
				const { done, value } = await reader.read();
				for (const event of events(done ? decoder.decode() : decoder.decode(value, { stream: true }), done)) {
					if (event.type === "exit") {
						exited = true;
						yield { type: "exit", code: event.code ?? null, ...(event.signal ? { signal: event.signal } : {}), ...(event.timedOut ? { timedOut: true } : {}) };
					} else yield { type: event.type, data: event.data ?? "" };
				}
				if (done) break;
			}
		} catch (error) {
			if (o.signal?.aborted) return yield killed;
			// A command that cannot start (not found, say) is a failed command, not a failed workspace.
			if (error instanceof Error && error.message.startsWith(SPAWN_FAILED)) {
				yield { type: "stderr", data: `${error.message.slice(SPAWN_FAILED.length)}\n` };
				return yield { type: "exit", code: 127 };
			}
			throw error instanceof TypeError ? lost(error) : error;
		} finally {
			if (!exited) stop.abort();
		}
		if (!exited) throw lost("the command's stream ended without an exit status");
	}

	async readFile(p: string): Promise<Uint8Array> {
		return new Uint8Array(await (await this.file("GET", "file", p)).arrayBuffer());
	}

	async writeFile(p: string, data: Uint8Array, mode = 0o644): Promise<void> {
		await this.file("PUT", "file", p, { query: { mode: (mode & 0o7777).toString(8).padStart(4, "0") }, body: data as BodyInit });
	}

	async list(p: string): Promise<FileStat[]> {
		const entries = (await (await this.file("GET", "list", p)).json()) as FileStat[];
		return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	}

	async stat(p: string): Promise<FileStat> {
		return (await (await this.file("GET", "stat", p)).json()) as FileStat;
	}

	async remove(p: string): Promise<void> {
		await this.file("DELETE", "file", p, { query: { recursive: "1" } });
	}
}

/** The provider for pim-coding-box: a workspace per coding session, in one container. */
export class CodingBoxWorkspaceProvider implements WorkspaceProvider {
	readonly id = PROVIDER_ID;
	readonly #box: CodingBox;

	constructor(options: CodingBoxOptions) {
		this.#box = new CodingBox(options);
	}

	#ref(session: string, sessionId = session): WorkspaceRef {
		return { id: session, providerId: PROVIDER_ID, sessionId };
	}

	async create(spec: WorkspaceSpec): Promise<WorkspaceRef> {
		const session = boxSession(spec.sessionId);
		await this.#box.send("POST", `sessions/${session}`);
		return this.#ref(session, spec.sessionId);
	}

	async get(ref: WorkspaceRef, o?: { quiesceToken?: string }): Promise<Workspace | null> {
		const session = boxSession(ref.sessionId);
		// The id is only a name: it must be the session made for this one.
		if (ref.id !== session) return null;
		try {
			const status = (await (await this.#box.send("GET", `sessions/${session}/status`, { query: { quick: "1" } })).json()) as { root: string };
			return new CodingBoxWorkspace(this.#box, session, status.root, o?.quiesceToken);
		} catch (error) {
			if (error instanceof WorkspaceNotFoundError) return null;
			throw error;
		}
	}

	async quiesce(ref: WorkspaceRef): Promise<WorkspaceQuiesceHandle> {
		const session = boxSession(ref.sessionId);
		if (ref.id !== session) throw new WorkspaceNotFoundError(`No such workspace ${ref.id}`);
		const res = (await (await this.#box.send("POST", `sessions/${session}/quiesce`)).json()) as { token: string; instanceId?: string };
		return { token: res.token, ...(res.instanceId ? { instanceId: res.instanceId } : {}) };
	}

	async unfreeze(ref: WorkspaceRef, quiesce: WorkspaceQuiesceHandle): Promise<void> {
		const session = boxSession(ref.sessionId);
		const query: Record<string, string> = { token: quiesce.token };
		if (quiesce.instanceId) query.instanceId = quiesce.instanceId;
		try {
			await this.#box.send("POST", `sessions/${session}/unfreeze`, { query });
		} catch (error) {
			if (error instanceof WorkspaceNotFoundError) return;
			throw error;
		}
	}

	async destroySafe(ref: WorkspaceRef, quiesce: WorkspaceQuiesceHandle): Promise<void> {
		const session = boxSession(ref.sessionId);
		const query: Record<string, string> = { safe: "1", quiesceToken: quiesce.token };
		if (quiesce.instanceId) query.instanceId = quiesce.instanceId;
		await this.#box.send("DELETE", `sessions/${session}`, { query });
	}

	async destroy(ref: WorkspaceRef): Promise<void> {
		await this.#box.send("DELETE", `sessions/${boxSession(ref.sessionId)}`, { query: { force: "1" } });
	}

	async list(filter: WorkspaceFilter = {}): Promise<WorkspaceInfo[]> {
		if (filter.state !== undefined && filter.state !== "running") return [];
		const wanted = filter.sessionId === undefined ? null : boxSession(filter.sessionId);
		const sessions = (await (await this.#box.send("GET", "sessions")).json()) as Session[];
		return sessions.filter((s) => wanted === null || s.sessionId === wanted).map((s) => ({ ref: this.#ref(s.sessionId, filter.sessionId ?? s.sessionId), state: "running", createdAt: s.createdAt }));
	}
}
