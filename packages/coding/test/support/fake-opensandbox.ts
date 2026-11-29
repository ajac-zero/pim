import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** The lifecycle server's API key and address in tests. */
export const API_KEY = "test-opensandbox-api-key-0123456789";
export const SERVER_URL = "http://10.0.0.2:8090";
export const PROXY_URL = "http://172.29.250.1:3128";
export const EGRESS_KEY = "test-egress-signing-key-0123456789";

const AGENTD = resolve(import.meta.dirname, "../../../../workspace-agentd/server.mjs");

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Sandbox = {
	id: string;
	state: "Running" | "Paused" | "Terminated";
	metadata: Record<string, string>;
	env: Record<string, string>;
	createdAt: string;
	expiresAt: string;
	root: string;
	port: number;
	process: ChildProcess;
};

const freePort = () =>
	new Promise<number>((resolvePort, reject) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolvePort(port));
		});
		server.on("error", reject);
	});

/**
 * A fetch stub that speaks the OpenSandbox lifecycle server's API as 1.2.1's Docker backend answers it (the routes, the `OPEN-SANDBOX-API-KEY` header, the 404 and 401 bodies), and fronts a REAL workspace-agentd per sandbox, a local process whose root stands in for /workspace. This is a stand-in for the
 * server, not the server and not a container: nothing here proves gVisor, the network or the egress proxy (packages/coding/test/live/ does, against the real ones). What it keeps from the real stack, because the provider depends on it: the
 * data-path proxy drops `Authorization`, execd answers 401 without its access token, and a paused sandbox does not answer.
 *
 * A test can make things go wrong as they do for real: `outage.down` is a lifecycle server that cannot be reached (as while it restarts), `outage.status` makes it answer that status, `outage.agentd` makes the sandboxes' agents answer it, `outage.deleteFails` makes the next deletes answer 500, `kill` ends a sandbox's agentd and `die` ends the sandbox, which the server goes on listing as terminated until it is deleted.
 */
export function fakeOpenSandbox() {
	const sandboxes = new Map<string, Sandbox>();
	const requests: { method: string; path: string; headers: Headers; body?: unknown }[] = [];
	/** What the gate in front of the real server does, here in the stand-in: the most sandboxes alive at once (429 `capacity`), and whether the storage can bound a sandbox's disk (400 when not). */
	const policy: { limit: number; diskQuota: boolean } = { limit: Infinity, diskQuota: true };
	const outage: { down: boolean; status?: number; agentd?: number; /** How many deletes answer 500 before one works, as when Docker cannot kill a container that just died. */ deleteFails?: number } = { down: false };
	let pending = 0;

	async function start(body: { env?: Record<string, string>; metadata?: Record<string, string>; timeout?: number }): Promise<Sandbox> {
		const root = mkdtempSync(join(tmpdir(), "fake-opensandbox-"));
		const port = await freePort();
		const env = body.env ?? {};
		const child = spawn("node", [AGENTD], { env: { PATH: process.env.PATH ?? "", AGENTD_TOKEN: env.AGENTD_TOKEN ?? "", AGENTD_ROOT: root, AGENTD_PORT: String(port), ...(env.EXECD_ACCESS_TOKEN ? { EXECD_ACCESS_TOKEN: env.EXECD_ACCESS_TOKEN } : {}) }, stdio: "ignore" });
		const now = Date.now();
		const sandbox: Sandbox = { id: randomUUID(), state: "Running", metadata: body.metadata ?? {}, env, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + (body.timeout ?? 3600) * 1000).toISOString(), root, port, process: child };
		sandboxes.set(sandbox.id, sandbox);
		return sandbox;
	}

	function end(sandbox: Sandbox) {
		sandbox.process.kill("SIGKILL");
		rmSync(sandbox.root, { recursive: true, force: true });
		sandboxes.delete(sandbox.id);
	}

	const view = (s: Sandbox) => ({ id: s.id, image: { uri: "pim-workspace:local" }, status: { state: s.state }, metadata: s.metadata, expiresAt: s.expiresAt, createdAt: s.createdAt });
	const notFound = (id: string) => json(404, { code: "DOCKER::SANDBOX_NOT_FOUND", message: `Sandbox ${id} not found.` });

	/** What the sandbox's /workspace is, for agentd, whose root is the sandbox's directory: the same path without the prefix. */
	const inside = (path: string) => (path === "/workspace" ? "." : path.startsWith("/workspace/") ? path.slice("/workspace/".length) : path);

	async function proxy(sandbox: Sandbox, rest: string, search: string, init: RequestInit & { headers: Headers }): Promise<Response> {
		// OpenSandbox's proxy forwards to execd on :44772, which proxies /proxy/<port> to the sandbox's localhost; execd's own check is its access token.
		const given = init.headers.get("x-execd-access-token");
		if (sandbox.env.EXECD_ACCESS_TOKEN && given !== sandbox.env.EXECD_ACCESS_TOKEN) return json(401, { code: "UNAUTHORIZED", message: "missing or invalid access token" });
		if (outage.agentd) return json(outage.agentd, { code: "DOCKER::PROXY_UNREACHABLE", message: "the sandbox does not answer" });
		if (sandbox.state === "Paused") return json(502, { code: "DOCKER::PROXY_UNREACHABLE", message: "the sandbox does not answer" });
		const headers = new Headers(init.headers);
		for (const name of ["authorization", "open-sandbox-api-key", "x-execd-access-token"]) headers.delete(name);
		const query = new URLSearchParams(search);
		const path = query.get("path");
		if (path !== null) query.set("path", inside(path));
		let body = init.body as BodyInit | null | undefined;
		if (typeof body === "string" && headers.get("content-type")?.includes("json")) {
			const parsed = JSON.parse(body) as { cwd?: string };
			if (parsed.cwd) parsed.cwd = inside(parsed.cwd);
			body = JSON.stringify(parsed);
		}
		// A sandbox whose agent is not listening (yet, or any more) is a 502 from the server's proxy, not a lifecycle server that cannot be reached.
		return fetch(`http://127.0.0.1:${sandbox.port}${rest}${query.size ? `?${query}` : ""}`, { method: init.method, headers, body, signal: init.signal, ...(body && typeof body !== "string" ? { duplex: "half" } : {}) } as RequestInit).catch((error) => {
			if (init.signal?.aborted) throw error;
			return json(502, { code: "DOCKER::PROXY_UNREACHABLE", message: "the sandbox does not answer" });
		});
	}

	const fetchStub = (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
		const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
		if (outage.down) throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 10.0.0.2:8090"), { code: "ECONNREFUSED" }) });
		const headers = new Headers(init.headers);
		const method = init.method ?? "GET";
		requests.push({ method, path: `${url.pathname}${url.search}`, headers, ...(typeof init.body === "string" ? { body: safeJson(init.body) } : {}) });
		if (outage.status) return json(outage.status, { code: "UNAVAILABLE", message: "try again" });
		if (url.pathname === "/health") return json(200, { status: "healthy" });
		if (headers.get("open-sandbox-api-key") !== API_KEY) return json(401, { code: headers.has("open-sandbox-api-key") ? "INVALID_API_KEY" : "MISSING_API_KEY", message: "Authentication credentials are missing or invalid." });
		const route = /^\/v1\/sandboxes(?:\/([^/]+)(?:\/(.*))?)?$/.exec(url.pathname);
		if (!route) return json(404, { code: "NOT_FOUND", message: "no such route" });
		const [, id, rest] = route;
		if (!id) {
			if (method === "POST") {
				const body = JSON.parse(String(init.body)) as Parameters<typeof start>[0] & { image?: { uri: string }; entrypoint?: string[]; resourceLimits?: unknown; networkPolicy?: unknown };
				if ([...sandboxes.values()].filter((s) => s.state !== "Terminated").length >= policy.limit) return json(429, { code: "capacity", message: `the host runs its limit of ${policy.limit} workspaces` });
				if ((body.resourceLimits as { disk?: string } | undefined)?.disk && !policy.diskQuota) return json(400, { code: "SANDBOX::INVALID_PARAMETER", message: "resourceLimits.disk is not supported: the storage driver cannot enforce a disk quota" });
				if (body.networkPolicy) return json(400, { code: "SANDBOX::INVALID_PARAMETER", message: "networkPolicy is not compatible with runtime 'gvisor'" });
				pending++;
				try {
					return json(202, view(await start(body)));
				} finally {
					pending--;
				}
			}
			if (method === "GET") {
				const filter = new URLSearchParams(url.searchParams.get("metadata") ?? "");
				const items = [...sandboxes.values()].filter((s) => [...filter].every(([k, v]) => s.metadata[k] === v)).map(view);
				return json(200, { items, pagination: { page: 1, pageSize: items.length, totalItems: items.length, totalPages: 1, hasNextPage: false } });
			}
			return json(405, { code: "METHOD_NOT_ALLOWED", message: "" });
		}
		const sandbox = sandboxes.get(id);
		if (!sandbox) return notFound(id);
		if (!rest) {
			if (method === "DELETE") {
				if (outage.deleteFails) return outage.deleteFails--, json(500, { code: "DOCKER::SANDBOX_DELETE_FAILED", message: "Failed to delete sandbox container: cannot kill container: PID is zombie and can not be killed" });
				return end(sandbox), new Response(null, { status: 204 });
			}
			return json(200, view(sandbox));
		}
		// As the real server: pausing needs a running sandbox, resuming a paused one (409 otherwise).
		if (method === "POST" && rest === "pause") return sandbox.state === "Running" ? ((sandbox.state = "Paused"), new Response(null, { status: 202 })) : json(409, { code: "DOCKER::SANDBOX_NOT_RUNNING", message: "Sandbox is not in a running state." });
		if (method === "POST" && rest === "resume") return sandbox.state === "Paused" ? ((sandbox.state = "Running"), new Response(null, { status: 202 })) : json(409, { code: "DOCKER::SANDBOX_NOT_PAUSED", message: "Sandbox is not in a paused state." });
		if (method === "POST" && rest === "renew-expiration") return (sandbox.expiresAt = (JSON.parse(String(init.body)) as { expiresAt: string }).expiresAt), json(200, { expiresAt: sandbox.expiresAt });
		const tunnel = /^proxy\/44772\/proxy\/8787(\/.*)$/.exec(rest);
		if (tunnel) return proxy(sandbox, tunnel[1]!, url.search, { ...init, headers });
		return json(404, { code: "NOT_FOUND", message: "no such route" });
	}) as typeof fetch;

	return {
		fetch: fetchStub,
		requests,
		sandboxes,
		outage,
		policy,
		get creating() {
			return pending;
		},
		/** Ends a sandbox's agentd, as when its container dies, leaving the server listing it. */
		kill: (id: string) => void sandboxes.get(id)?.process.kill("SIGKILL"),
		/** The sandbox's container dies, as when it is OOM-killed: its agent is gone, and the server lists it as terminated until it is deleted. */
		die(id: string) {
			const sandbox = sandboxes.get(id);
			if (!sandbox) return;
			sandbox.process.kill("SIGKILL");
			sandbox.state = "Terminated";
		},
		/** Stops every agentd and removes the directories. */
		async close() {
			for (const sandbox of [...sandboxes.values()]) end(sandbox);
		},
	};
}

const safeJson = (text: string) => {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return text;
	}
};
