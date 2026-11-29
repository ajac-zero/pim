// The OpenSandbox backend: a WorkspaceProvider that lets an OpenSandbox lifecycle server (https://github.com/opensandbox-group/OpenSandbox, Apache-2.0, pinned in deploy/compose/compose.yaml)
// make and delete the gVisor container of each workspace, and talks to the workspace-agentd that runs in it, the same daemon and protocol as the sandbox manager's and Cloudflare's.
//
// What OpenSandbox does here and what it does not:
// - It makes, lists, pauses, expires and deletes the containers, and checks that the OCI runtime it is configured with (`runsc`) exists. Pim is the only client of the server and holds its one API key, which
//   is never given to a workspace or logged; the server has no tenants on Docker, so every request this file makes is the owner check: a `WorkspaceRef` opens only a sandbox made for its own session.
// - Commands and files go to workspace-agentd, not to OpenSandbox's execd. execd has no stdin, reports a timeout as a plain kill, does not tell a signal's name, keeps a foreground command running when its client
//   goes, merges a background command's stdout and stderr, and does not confine paths to /workspace; agentd keeps the contract the harnesses, the git broker and the tools were written to. agentd is reached
//   through execd's own `/proxy/<port>` tunnel, through the server's data-path proxy (the only route to a sandbox that has no published port), which is why agentd also takes its token in `X-Agentd-Token`: the
//   server's proxy drops `Authorization`.
// - Two secrets protect every sandbox, both derived from the API key and the session id, so a restarted Pim finds them again without keeping them: execd's access token (without it, OpenSandbox's Docker
//   backend leaves execd open to every other sandbox on the network) and agentd's.
// - The egress allowlist is not OpenSandbox's: its egress sidecar cannot run under gVisor (the server refuses `networkPolicy` there). Sandboxes are put on an internal Docker network, which has no route out,
//   and reach the egress proxy of sandbox-manager/src/proxy.js at a fixed address, with their allowlist signed into their proxy credentials (`signAllowlist` in that file; the format is checked against its fixed vector).
// - Not supported, and said so: environment snapshots and caches; `keepVolume` and suspend (a Docker `pause` keeps memory, so it is `stop`/`start` here, not hibernation); a per-sandbox process limit (the server's
//   `pids_limit` is global: a create that asks for fewer is refused); a disk quota where Docker's storage has no project quotas (a create is refused, unless the operator chose `disk: "none"`); changing a sandbox's egress after it was made.

import { createHmac } from "node:crypto";
import { egressPolicy, resumeOrCreate, unsupportedEgress, unsupportedSuspend } from "./egress";
import { ComposeWorkspace, ComposeWorkspaceProvider } from "./compose";
import {
	type EnvironmentOwner,
	type EnvironmentSnapshot,
	type ExecEvent,
	type ExecOptions,
	type SnapshotRef,
	type Workspace,
	WorkspaceCapacityError,
	type WorkspaceFilter,
	type WorkspaceInfo,
	WorkspaceNotFoundError,
	type WorkspaceProvider,
	type WorkspaceRef,
	type WorkspaceSpec,
	type WorkspaceState,
	WorkspaceUnsupportedError,
} from "./types";

export type OpenSandboxOptions = {
	/** The lifecycle server's base URL, such as `http://opensandbox-server:8090`: https, or http only to a loopback or private address. */
	serverUrl: string;
	/** The server's API key (`OPEN-SANDBOX-API-KEY`), at least 16 characters. Only this process holds it, and it is also what each sandbox's tokens are derived from (HMAC, one way): changing it makes the sandboxes that exist unreachable until they are replaced. */
	apiKey: string;
	/** Where sandboxes reach the egress proxy, such as `http://172.29.250.250:3128` (a name does not resolve under gVisor), and the key it verifies allowlists with (`EGRESS_SIGNING_KEY`). */
	proxy: { url: string; signingKey: string };
	/** The images a workspace may be made from, exactly as named; each must run workspace-agentd (`/opt/agentd/server.mjs`) and have `tini`. The first is the default. */
	images: string[];
	/** The longest a sandbox lives, in minutes, when the spec sets none: the server deletes it then. Default 24 hours. */
	maxLifetimeMin?: number;
	/** The most workspaces the deployment runs at once. The gate in front of the server enforces it (it answers 429); this only says so, for the scheduler. */
	maxConcurrent?: number;
	/** The process limit the server gives every workspace (`pids_limit`). A thread that asks for fewer is refused, not given more: the limit is not per workspace. Default 1024, which the Compose file sets. */
	pidsLimit?: number;
	/** `enforce` (the default) asks the server to bound each workspace's disk, which it can do only where Docker's storage has project quotas, and a create is refused where it cannot. `none` runs without a disk limit: the operator says so. */
	disk?: "enforce" | "none";
	/** How long a create waits for the sandbox's agentd to answer, in ms. Default 60 000. */
	readyMs?: number;
	/** The waits that decide a workspace is not answering; for tests. */
	timing?: OpenSandboxTiming;
	fetch?: typeof fetch;
	/** Stands in for the wait between attempts and polls, for tests. */
	sleep?: (ms: number) => Promise<void>;
};

/** The command a sandbox runs as its entrypoint: OpenSandbox's bootstrap starts execd beside it. */
export const AGENTD_ENTRYPOINT = ["tini", "--", "node", "/opt/agentd/server.mjs"];
const EXECD_PORT = 44772;
const AGENTD_PORT = 8787;
const SESSION_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HOST = /^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
/** What every sandbox is labelled with; `pimSession` is the session it was made for, and what a `WorkspaceRef` is checked against. */
const SESSION_KEY = "pimSession";
const MANAGED_KEY = "pimManaged";
const DEFAULT_LIFETIME_MIN = 24 * 60;
const ATTEMPTS = 4;
const BACKOFF_MS = 1_000;
const MiB = 1024 * 1024;
/** How many tries in a row to read on a broken command stream, which the server answered about the sandbox and its agent did not, before the sandbox is given up for lost. */
const UNANSWERED_RESUMES = 3;
/** agentd caps stdout and stderr together; the sandbox manager gives it the same. */
const MAX_OUTPUT_BYTES = 2 * 10 * MiB;

/** The server refused or failed in a way with no workspace error of its own. `code` is OpenSandbox's, such as `DOCKER::SANDBOX_NOT_FOUND`. */
export class OpenSandboxError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code?: string,
	) {
		super(message);
		this.name = "OpenSandboxError";
	}
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const refused = (error: unknown): boolean => {
	const e = error as { code?: string; cause?: unknown; message?: string } | undefined;
	return e?.code === "ECONNREFUSED" || /ECONNREFUSED|connection refused/i.test(e?.message ?? "") || (e?.cause !== undefined && refused(e.cause));
};

/** Whether a host is one where plain http is acceptable: a loopback or private address, or a name with no dot (a Compose service). */
function isLocalHost(host: string): boolean {
	const h = host.replace(/^\[|\]$/g, "").toLowerCase();
	if (h === "localhost" || h.endsWith(".localhost") || h === "::1") return true;
	if (/^[a-z0-9-]+$/.test(h) && !/^\d+$/.test(h)) return true;
	const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
	if (v4) {
		const [a, b] = [Number(v4[1]), Number(v4[2])];
		return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
	}
	return /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h);
}

function checkUrl(raw: string, what: string): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`The ${what} URL is not a valid URL`);
	}
	if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalHost(url.hostname))) throw new Error(`The ${what} URL must be https, or http only to a loopback or private address`);
	if (url.username || url.password) throw new Error(`The ${what} URL must not contain a username or password`);
	return url;
}

/** `signAllowlist` of sandbox-manager/src/proxy.js, which verifies it: the token that carries a sandbox's allowlist in its proxy credentials. */
export function signAllowlist(key: string, sid: string, hosts: string[]): string {
	const payload = Buffer.from(JSON.stringify({ sid, hosts })).toString("base64url");
	return `${payload}.${createHmac("sha256", key).update(payload).digest("base64url")}`;
}

type SandboxView = { id: string; status?: { state?: string }; metadata?: Record<string, string>; createdAt?: string };

const stateOf = (view: SandboxView): WorkspaceState => {
	switch (view.status?.state) {
		case "Pending":
			return "creating";
		case "Running":
		case "Resuming":
			return "running";
		case "Paused":
		case "Pausing":
			return "stopped";
		default:
			// Stopping, Terminated, Failed, or a state a later version adds: not a workspace anyone can use.
			return "gone";
	}
};

export class OpenSandboxWorkspaceProvider implements WorkspaceProvider {
	readonly id = "opensandbox";
	readonly capabilities: WorkspaceProvider["capabilities"];
	readonly #base: string;
	readonly #fetch: typeof fetch;
	readonly #sleep: (ms: number) => Promise<void>;
	readonly #creating = new Map<string, Promise<WorkspaceRef>>();

	constructor(private readonly opts: OpenSandboxOptions) {
		this.#base = checkUrl(opts.serverUrl, "OpenSandbox server").href.replace(/\/+$/, "");
		if (opts.apiKey.length < 16) throw new Error("The OpenSandbox API key must be at least 16 characters");
		if (!opts.proxy.signingKey) throw new Error("The egress proxy's signing key is required: without it a sandbox has no way to reach anything");
		const proxy = checkUrl(opts.proxy.url, "egress proxy");
		// A name does not resolve inside a gVisor sandbox on a user-defined network, so the proxy is reached by address.
		if (!/^[\d.]+$/.test(proxy.hostname) && !/^\[[\da-f:]+\]$/i.test(proxy.hostname)) throw new Error("The egress proxy URL must name an IP address: names do not resolve inside a sandbox");
		if (!opts.images.length) throw new Error("At least one workspace image is required");
		this.#fetch = opts.fetch ?? ((input, init) => fetch(input, init));
		this.#sleep = opts.sleep ?? wait;
		this.capabilities = {
			snapshot: false,
			environmentSnapshots: false,
			egressAllowlist: true,
			sessionMaxMin: opts.maxLifetimeMin ?? DEFAULT_LIFETIME_MIN,
			keepAlive: true,
			suspendResume: false,
			egressInjection: false,
			keepVolume: false,
			...(opts.maxConcurrent !== undefined ? { maxConcurrent: opts.maxConcurrent } : {}),
		};
	}

	/** A token of this sandbox's session for `purpose`, which only a process with the API key can make. */
	#token(sid: string, purpose: "agentd" | "execd"): string {
		return createHmac("sha256", this.opts.apiKey).update(`pim-opensandbox:${purpose}:${sid}`).digest("base64url");
	}

	#scrub(text: string): string {
		return [this.opts.apiKey, this.opts.proxy.signingKey].reduce((t, s) => (s ? t.split(s).join("[secret]") : t), text);
	}

	/** One request to the lifecycle server. Tried again, with a growing wait, while the server can't be reached or answers 502, 503 or 504, as it does while it restarts; a create is tried again only when the connection was refused, because it may otherwise have been made. */
	async call(method: string, path: string, init: { json?: unknown; body?: Uint8Array | string; headers?: Record<string, string>; signal?: AbortSignal; once?: boolean } = {}): Promise<Response> {
		const attempts = init.once ? 1 : ATTEMPTS;
		for (let attempt = 1; ; attempt++) {
			let retry = false;
			try {
				const res = await this.#fetch(`${this.#base}${path}`, {
					method,
					headers: { "open-sandbox-api-key": this.opts.apiKey, ...(init.json !== undefined ? { "content-type": "application/json" } : {}), ...init.headers },
					body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
					signal: init.signal,
				});
				if (![502, 503, 504].includes(res.status) || attempt >= attempts) return res;
				await res.body?.cancel().catch(() => {});
				retry = true;
			} catch (error) {
				if (init.signal?.aborted) throw error;
				const connectionRefused = refused(error);
				if (attempt >= attempts || (method === "POST" && path === "/v1/sandboxes" && !connectionRefused)) {
					throw Object.assign(new OpenSandboxError(this.#scrub(`Cannot reach the OpenSandbox server: ${error instanceof Error ? error.message : String(error)}`), 503, "unreachable"), { refused: connectionRefused });
				}
				retry = true;
			}
			if (retry) await this.#sleep(BACKOFF_MS * 2 ** (attempt - 1));
		}
	}

	/** Throws what the server's answer means, unless it was a success. */
	async check(res: Response): Promise<void> {
		if (res.ok) return;
		const body = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
		const message = this.#scrub(body.message ?? `The OpenSandbox server answered ${res.status}`);
		if (res.status === 404) throw new WorkspaceNotFoundError(message);
		if (res.status === 429) throw new WorkspaceCapacityError(message);
		throw new OpenSandboxError(message, res.status, body.code);
	}

	async #json<T>(res: Response): Promise<T> {
		await this.check(res);
		return (await res.json()) as T;
	}

	/** The sandboxes made for `sid`, oldest first: those a workspace can be, or with `dead` those that ended too (a container that was killed stays until the server removes it). */
	async #forSession(sid: string, o: { dead?: boolean } = {}): Promise<SandboxView[]> {
		const query = `metadata=${encodeURIComponent(`${SESSION_KEY}=${sid}`)}&pageSize=50`;
		const page = await this.#json<{ items: SandboxView[] }>(await this.call("GET", `/v1/sandboxes?${query}`));
		// The server's filter is the first check, this the one that counts: only a sandbox labelled for this session.
		return page.items.filter((s) => s.metadata?.[SESSION_KEY] === sid && s.metadata?.[MANAGED_KEY] === "1" && (o.dead || stateOf(s) !== "gone")).sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id));
	}

	/** The sandbox `ref` names, if it exists, is a workspace's, and was made for `ref.sessionId`; null otherwise, which is how a ref to someone else's sandbox looks. A sandbox that ended is not a workspace, unless `dead` asks for it to be cleaned up. */
	async #owned(ref: WorkspaceRef, o: { dead?: boolean } = {}): Promise<SandboxView | null> {
		if (ref.providerId !== this.id || !SESSION_ID.test(ref.sessionId)) return null;
		const res = await this.call("GET", `/v1/sandboxes/${encodeURIComponent(ref.id)}`);
		if (res.status === 404) return null;
		const view = await this.#json<SandboxView>(res);
		return view.metadata?.[SESSION_KEY] === ref.sessionId && view.metadata?.[MANAGED_KEY] === "1" && (o.dead || stateOf(view) !== "gone") ? view : null;
	}

	async create(spec: WorkspaceSpec): Promise<WorkspaceRef> {
		const sid = spec.sessionId;
		if (!SESSION_ID.test(sid)) throw new Error("A workspace's session id is 1 to 63 lowercase letters, digits and hyphens");
		if (!this.opts.images.includes(spec.image)) throw new Error("That workspace image is not allowed");
		const pidsLimit = this.opts.pidsLimit ?? 1024;
		if (spec.limits.pids < pidsLimit) throw new WorkspaceUnsupportedError(`This backend gives every workspace ${pidsLimit} processes and cannot give one fewer (${spec.limits.pids} asked for)`);
		const hosts = egressPolicy(spec.egress).allow;
		if (hosts.length > 64 || !hosts.every((h) => HOST.test(h))) throw new Error("A workspace's egress is up to 64 hostnames (optionally *.suffix)");
		const pending = this.#creating.get(sid);
		if (pending) return pending;
		const made = this.#create(spec, hosts).finally(() => this.#creating.delete(sid));
		this.#creating.set(sid, made);
		return made;
	}

	async #create(spec: WorkspaceSpec, hosts: string[]): Promise<WorkspaceRef> {
		const sid = spec.sessionId;
		const ref = (id: string): WorkspaceRef => ({ id, providerId: this.id, sessionId: sid });
		const known = await this.#forSession(sid, { dead: true });
		const existing = known.find((s) => stateOf(s) !== "gone");
		// What died is cleared away before another is made, so a workspace that was killed does not leave its container behind.
		for (const dead of known.filter((s) => stateOf(s) === "gone")) await this.#delete(dead.id).catch(() => {});
		if (existing) {
			if (stateOf(existing) === "stopped") await this.#resume(existing.id);
			return ref(existing.id);
		}
		const proxy = new URL(this.opts.proxy.url);
		proxy.username = "pim";
		proxy.password = signAllowlist(this.opts.proxy.signingKey, sid, hosts);
		const proxyUrl = proxy.href;
		const lifetimeMin = Math.max(1, spec.limits.wallClockMin ?? this.opts.maxLifetimeMin ?? DEFAULT_LIFETIME_MIN);
		const res = await this.call("POST", "/v1/sandboxes", {
			json: {
				image: { uri: spec.image },
				entrypoint: AGENTD_ENTRYPOINT,
				// The server takes cpu as cores or millicores and memory with a unit; its minimum timeout is 60 s.
				resourceLimits: { cpu: String(spec.limits.cpu), memory: `${spec.limits.memMiB}Mi`, ...(this.opts.disk === "none" ? {} : { disk: `${spec.limits.diskMiB}Mi` }) },
				timeout: Math.max(60, Math.round(lifetimeMin * 60)),
				metadata: { [SESSION_KEY]: sid, [MANAGED_KEY]: "1" },
				env: {
					HOME: "/workspace",
					TMPDIR: "/workspace/.pim-tmp",
					GOTMPDIR: "/workspace/.pim-tmp",
					HTTP_PROXY: proxyUrl,
					HTTPS_PROXY: proxyUrl,
					http_proxy: proxyUrl,
					https_proxy: proxyUrl,
					NO_PROXY: "",
					AGENTD_TOKEN: this.#token(sid, "agentd"),
					AGENTD_ROOT: "/workspace",
					AGENTD_PORT: String(AGENTD_PORT),
					AGENTD_MAX_OUTPUT_BYTES: String(MAX_OUTPUT_BYTES),
					EXECD_ACCESS_TOKEN: this.#token(sid, "execd"),
				},
			},
		});
		if (res.status === 400 && this.opts.disk !== "none") {
			const refusal = (await res.clone().json().catch(() => ({}))) as { message?: string };
			if (/disk|storage|quota/i.test(refusal.message ?? "")) throw new WorkspaceUnsupportedError(`The host cannot enforce a workspace's disk limit (${this.#scrub(refusal.message ?? "")}). Docker's storage needs XFS project quotas for that; to run without a disk limit, set PIM_CODING_OPENSANDBOX_DISK=none`);
		}
		const created = await this.#json<SandboxView>(res);
		try {
			await this.#awaitReady(sid, created.id);
			// A concurrent create for the session (another process) leaves two; the older one is the workspace, and this one goes.
			const [oldest] = await this.#forSession(sid);
			if (oldest && oldest.id !== created.id) {
				await this.#delete(created.id);
				return ref(oldest.id);
			}
		} catch (error) {
			await this.#delete(created.id).catch(() => {});
			throw error;
		}
		return ref(created.id);
	}

	/** Waits until the sandbox's agentd answers. */
	async #awaitReady(sid: string, id: string): Promise<void> {
		const deadline = Date.now() + (this.opts.readyMs ?? 60_000);
		for (;;) {
			const res = await this.agentd(sid, id, "GET", "/health", { once: true }).catch(() => null);
			if (res?.ok) return;
			await res?.body?.cancel().catch(() => {});
			if (Date.now() >= deadline) throw new OpenSandboxError("The workspace's agent did not answer in time", 504, "agentd_unreachable");
			await this.#sleep(500);
		}
	}

	/** A request to the sandbox's agentd, through the server's proxy and execd's tunnel, with both tokens. */
	agentd(sid: string, id: string, method: string, route: string, init: { json?: unknown; body?: Uint8Array | string; headers?: Record<string, string>; signal?: AbortSignal; once?: boolean } = {}): Promise<Response> {
		return this.call(method, `/v1/sandboxes/${encodeURIComponent(id)}/proxy/${EXECD_PORT}/proxy/${AGENTD_PORT}${route}`, { ...init, headers: { "x-execd-access-token": this.#token(sid, "execd"), "x-agentd-token": this.#token(sid, "agentd"), ...init.headers } });
	}

	async #resume(id: string): Promise<void> {
		await this.check(await this.call("POST", `/v1/sandboxes/${encodeURIComponent(id)}/resume`));
	}

	/** Deletes a sandbox. Docker sometimes cannot kill a gVisor container that has just died ("is zombie and can not be killed") and the server answers 500 for it; the container is gone a moment later, so it is asked again. */
	async #delete(id: string): Promise<void> {
		for (let attempt = 1; ; attempt++) {
			const res = await this.call("DELETE", `/v1/sandboxes/${encodeURIComponent(id)}`);
			if (res.status === 404 || res.ok) return;
			if (res.status !== 500 || attempt >= 4) return this.check(res);
			await res.body?.cancel().catch(() => {});
			await this.#sleep(1_000 * attempt);
		}
	}

	async get(ref: WorkspaceRef): Promise<Workspace | null> {
		const view = await this.#owned(ref);
		return view ? new OpenSandboxWorkspace(this, ref.sessionId, view.id, this.opts.timing) : null;
	}

	async destroy(ref: WorkspaceRef, o: { keepVolume?: boolean } = {}): Promise<void> {
		if (o.keepVolume) throw new WorkspaceUnsupportedError("The opensandbox workspace backend keeps no volume: a workspace's files go with its container");
		// Deleting a sandbox that is not this session's would be someone else's workspace gone; one that has died is still deleted, for what it leaves behind.
		if (await this.#owned(ref, { dead: true })) await this.#delete(ref.id);
	}

	async list(filter: WorkspaceFilter = {}): Promise<WorkspaceInfo[]> {
		const items: SandboxView[] = [];
		if (filter.sessionId) items.push(...(await this.#forSession(filter.sessionId)));
		else {
			for (let page = 1; page <= 20; page++) {
				const res = await this.#json<{ items: SandboxView[]; pagination?: { hasNextPage?: boolean } }>(await this.call("GET", `/v1/sandboxes?page=${page}&pageSize=100`));
				items.push(...res.items.filter((s) => s.metadata?.[MANAGED_KEY] === "1" && typeof s.metadata?.[SESSION_KEY] === "string" && stateOf(s) !== "gone"));
				if (!res.pagination?.hasNextPage) break;
			}
		}
		return items
			.map((s): WorkspaceInfo => ({ ref: { id: s.id, providerId: this.id, sessionId: s.metadata![SESSION_KEY]! }, state: stateOf(s), createdAt: s.createdAt ? Date.parse(s.createdAt) : 0 }))
			.filter((info) => !filter.state || info.state === filter.state);
	}

	async suspend(): Promise<void> {
		throw unsupportedSuspend(this.id);
	}

	resumeOrCreate(ref: WorkspaceRef, spec: WorkspaceSpec): Promise<{ ref: WorkspaceRef; resumed: boolean }> {
		return resumeOrCreate(this, ref, spec);
	}

	/** Moves the sandbox's expiry to a full lifetime from now. */
	async keepAlive(ref: WorkspaceRef): Promise<void> {
		if (!(await this.#owned(ref))) throw new WorkspaceNotFoundError();
		const expiresAt = new Date(Date.now() + (this.opts.maxLifetimeMin ?? DEFAULT_LIFETIME_MIN) * 60_000).toISOString();
		await this.check(await this.call("POST", `/v1/sandboxes/${encodeURIComponent(ref.id)}/renew-expiration`, { json: { expiresAt } }));
	}

	async setEgress(): Promise<void> {
		throw unsupportedEgress(this.id);
	}

	async snapshotEnvironment(_ref: WorkspaceRef, _o: EnvironmentOwner & { key: string }): Promise<EnvironmentSnapshot> {
		throw new WorkspaceUnsupportedError("The opensandbox workspace backend keeps no environment snapshots");
	}

	async listEnvironments(): Promise<EnvironmentSnapshot[]> {
		throw new WorkspaceUnsupportedError("The opensandbox workspace backend keeps no environment snapshots");
	}

	async deleteEnvironment(): Promise<boolean> {
		throw new WorkspaceUnsupportedError("The opensandbox workspace backend keeps no environment snapshots");
	}

	/** Reads the server's `/health` and counts the workspaces: what the admin's check of the provider shows. */
	async health(): Promise<{ running: number; maxConcurrent?: number }> {
		const res = await this.call("GET", "/health", { once: true });
		await this.check(res);
		const running = (await this.list({ state: "running" })).length;
		return { running, ...(this.opts.maxConcurrent !== undefined ? { maxConcurrent: this.opts.maxConcurrent } : {}) };
	}

	/** Pauses (`stop`) or resumes (`start`) a sandbox: its processes are frozen, not gone, and its memory stays held. Either does nothing to a sandbox that is already so: the server refuses (409) to pause one that is not running. */
	async lifecycle(id: string, action: "pause" | "resume"): Promise<void> {
		const state = await this.state(id);
		if (state === "gone") throw new WorkspaceNotFoundError();
		if (state === (action === "pause" ? "stopped" : "running")) return;
		await this.check(await this.call("POST", `/v1/sandboxes/${encodeURIComponent(id)}/${action}`));
	}

	async state(id: string): Promise<WorkspaceState> {
		const res = await this.call("GET", `/v1/sandboxes/${encodeURIComponent(id)}`);
		if (res.status === 404) return "gone";
		return stateOf(await this.#json<SandboxView>(res));
	}
}

// Turns agentd's refusals into workspace errors the way the sandbox manager's client does: its `check` only reads the status and body it is given, so one instance serves.
const errors = new ComposeWorkspaceProvider({ managerUrl: "https://agentd.example", token: "" });

/** The waits that decide a workspace is not answering, in ms; the defaults are what runs, tests make them short. */
export type OpenSandboxTiming = {
	/** How long the server's proxy may take to begin to answer a request about a file, and a request to read a command on. A paused or dead sandbox does not refuse, it waits. (A command's own request has none: it is answered with its first output.) */
	fileMs?: number;
	resumeMs?: number;
	/** How often a command's workspace is asked whether it is alive while the command runs, how long each ask may take, and how many in a row may fail before the command's stream is given up as lost. */
	heartbeatMs?: number;
	beatTimeoutMs?: number;
	beatMisses?: number;
};
const TIMING = { fileMs: 120_000, resumeMs: 10_000, heartbeatMs: 15_000, beatTimeoutMs: 5_000, beatMisses: 3 } satisfies Required<OpenSandboxTiming>;

/**
 * The routes of the sandbox manager that `ComposeWorkspace` speaks, mapped onto agentd's, through the lifecycle server's proxy and execd's tunnel. What a sandbox's death looks like is mapped too: a container that is
 * killed (out of memory, say) may stay "running" to Docker for a while and never closes the stream of the command that was in it, so a running command's workspace is asked for a sign of life now and then, and a stream that
 * it stops answering on is cut, and read on from, which ends at once for a sandbox that is gone or does not answer. A server that restarts does not answer at all, which is waited for, as before.
 */
function agentBridge(backend: OpenSandboxWorkspaceProvider, sid: string, sandboxId: string, timing: Required<OpenSandboxTiming>): ConstructorParameters<typeof ComposeWorkspace>[0] {
	let unanswered = 0;
	const refuse = (status: number, error: string, code?: string) => Response.json({ ...(code ? { code } : {}), error }, { status });
	return {
		check: (res: Response, what?: Parameters<ComposeWorkspaceProvider["check"]>[1]) => errors.check(res, what),
		call: async (method: string, path: string, init: Parameters<ComposeWorkspaceProvider["call"]>[2] = {}) => {
			const url = new URL(path, "http://agentd");
			let route = url.pathname.slice(`/sessions/${encodeURIComponent(sandboxId)}`.length);
			if (!route) return Response.json({ state: await backend.state(sandboxId) });
			if (route === "/stop" || route === "/start") {
				await backend.lifecycle(sandboxId, route === "/stop" ? "pause" : "resume");
				return Response.json({ ok: true });
			}
			const execId = init.headers?.["x-exec-id"];
			if (route === "/exec/stream") {
				route = "/exec";
				init = { ...init, json: { ...(init.json as object), id: execId } };
			} else route = route.replace(/(\/exec\/[^/]+)\/stream$/, "$1");
			const resuming = method === "GET" && /^\/exec\/[^/]+$/.test(route);
			const starting = method === "POST" && route === "/exec";
			// What the server says of the sandbox: undefined is a server that cannot be reached (it restarts), which is not the sandbox's doing.
			const state = await backend.state(sandboxId).catch(() => undefined);
			if (resuming && state === "gone") return refuse(404, "the sandbox is gone", "exec_not_found");
			// A paused sandbox does not answer, and a request to it waits for good: say so at once, as the manager does for a stopped one.
			if (!resuming && state === "stopped") return refuse(409, "The workspace is stopped; start it first", "session_stopped");
			if (!resuming && state === "gone") return refuse(404, "The workspace is gone");
			// agentd keeps a command whose client disconnects for a while; a cancellation or a timeout must kill it.
			const kill = () => void backend.agentd(sid, sandboxId, "DELETE", `/exec/${execId}`, { once: true }).then((r) => r.body?.cancel().catch(() => {}), () => {});
			if (starting && execId && init.signal) {
				if (init.signal.aborted) kill();
				else init.signal.addEventListener("abort", kill, { once: true });
			}
			// One request, which the proxy must begin to answer in time; a stream that has begun may go on as long as its command does.
			// A command's request is answered when its first output is, which may be a long time: it has no deadline, and is watched instead, from the moment it is asked for.
			const lost = new AbortController();
			const stopWatching = starting ? watch(lost) : () => {};
			const slow = new AbortController();
			const timer = starting ? undefined : setTimeout(() => slow.abort(), resuming ? timing.resumeMs : timing.fileMs);
			const signal = AbortSignal.any([...(init.signal ? [init.signal] : []), slow.signal, lost.signal]);
			let res: Response;
			try {
				res = await backend.agentd(sid, sandboxId, method, `${route}${url.search}`, { ...(init.json !== undefined ? { json: init.json } : { body: init.body }), ...(init.headers ? { headers: init.headers } : {}), signal });
			} catch (error) {
				stopWatching();
				if (!slow.signal.aborted || init.signal?.aborted) throw error;
				res = refuse(504, "The workspace's agent did not answer", "agentd_unreachable");
			} finally {
				clearTimeout(timer);
			}
			if (!(res.ok && starting && res.body)) stopWatching();
			if (resuming) {
				unanswered = res.status >= 500 && state !== undefined ? unanswered + 1 : 0;
				if (unanswered >= UNANSWERED_RESUMES) return refuse(404, "the sandbox's agent does not answer", "exec_not_found");
			}
			if (res.ok && starting && res.body) return new Response(res.body.pipeThrough(new TransformStream({ flush: stopWatching })), { status: res.status, headers: res.headers });
			if (res.ok) return res;
			// agentd names its refusal `error` and says it in `message`; the manager's routes, which ComposeWorkspace was written for, do the opposite.
			const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
			return Response.json({ code: body.error, error: body.message }, { status: res.status });
		},
	};

	/** Watches a command's workspace while it runs: `lost` is aborted when the server says the sandbox is gone, or says it runs and its agent misses several asks in a row. A paused sandbox or an unreachable server is no such thing. Returns what stops the watch. */
	function watch(lost: AbortController): () => void {
		let misses = 0;
		let busy = false;
		const stop = () => clearInterval(beat);
		const beat = setInterval(async () => {
			if (busy) return;
			busy = true;
			try {
				const st = await backend.state(sandboxId).catch(() => undefined);
				if (st === "gone") return void lost.abort();
				if (st !== "running") return void (misses = 0);
				const alive = await backend.agentd(sid, sandboxId, "GET", "/health", { once: true, signal: AbortSignal.timeout(timing.beatTimeoutMs) }).then(
					(r) => (r.body?.cancel().catch(() => {}), r.ok),
					() => false,
				);
				misses = alive ? 0 : misses + 1;
				if (misses >= timing.beatMisses) lost.abort();
			} finally {
				busy = false;
			}
		}, timing.heartbeatMs);
		lost.signal.addEventListener("abort", stop, { once: true });
		return stop;
	}
}

/** The agentd protocol of the sandbox manager's `ComposeWorkspace` for one sandbox (see `agentBridge`). */
class OpenSandboxWorkspace extends ComposeWorkspace {
	constructor(backend: OpenSandboxWorkspaceProvider, sid: string, sandboxId: string, timing: OpenSandboxTiming = {}) {
		super(agentBridge(backend, sid, sandboxId, { ...TIMING, ...timing }), sandboxId);
	}

	/** Also kills the command when the caller stops iterating early, which agentd would not notice: the abort goes to the exec before it is closed, while it still listens. */
	override async *exec(cmd: string[], o: ExecOptions): AsyncGenerator<ExecEvent> {
		const controller = new AbortController();
		const abort = () => controller.abort();
		if (o.signal?.aborted) abort();
		else o.signal?.addEventListener("abort", abort, { once: true });
		const events = super.exec(cmd, { ...o, signal: controller.signal });
		let exited = false;
		try {
			for (let next = await events.next(); !next.done; next = await events.next()) {
				if (next.value.type === "exit") exited = true;
				yield next.value;
			}
		} finally {
			o.signal?.removeEventListener("abort", abort);
			if (!exited) controller.abort();
			await events.return(undefined);
		}
	}

	override async snapshot(): Promise<SnapshotRef> {
		throw new WorkspaceUnsupportedError("The opensandbox backend cannot snapshot");
	}

	override async restore(_snapshot: SnapshotRef): Promise<void> {
		throw new WorkspaceUnsupportedError("The opensandbox backend cannot snapshot");
	}
}
