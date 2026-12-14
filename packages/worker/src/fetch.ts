import { createFetchGate } from "@pim/app/gate";
import { liveFetchSnapshot } from "@pim/live/server/ws-server";
import { workerCompatRoutes } from "./routes.ts";
import { gateBefore } from "@pim/server/limits";
import { databaseUrlOf, envRecordOf, ingressTrusted, publicUrlOf, workerPool, type WorkerEnv } from "./env.ts";
import { LIVE_PATHS, OUTPOST_PATHS } from "./do/live-relay.ts";
import { runtimeOf, wakeObject } from "./runtime.ts";

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const gates = new WeakMap<WorkerEnv, ReturnType<typeof createFetchGate>>();

/** The Gate's fetch handler over this environment, built once per isolate: the web app's compat routes first, then the built-in routes and the snapshot reads, under the same before-rules as Node. */
function gateOf(env: WorkerEnv): ReturnType<typeof createFetchGate> {
	let gate = gates.get(env);
	if (!gate) {
		const { app } = runtimeOf(env);
		gate = createFetchGate(app, {
			publicUrl: publicUrlOf(env),
			first: workerCompatRoutes(envRecordOf(env)),
			before: gateBefore(app, envRecordOf(env)),
		});
		gates.set(env, gate);
	}
	return gate;
}

/**
 * The Worker's fetch entry. Probes answer before anything else, as the Node host's do;
 * then the ingress secret the proxy sets is required of everything that remains. Live
 * and Outpost WebSocket upgrades go straight to the `LiveRelayDO` that holds them;
 * `/snapshot/...` reads answer from the hub; everything else is the Gate. A mutating
 * request that succeeded wakes the Runner and Maintenance objects after its writes
 * committed — `waitUntil`, so the answer never waits on the wake.
 */
export async function workerFetch(request: Request, env: WorkerEnv, ctx?: WorkerExecutionContext): Promise<Response> {
	const url = new URL(request.url);
	if (request.method === "GET" && url.pathname === "/healthz") return new Response("ok", { headers: { "content-type": "text/plain" } });
	if (request.method === "GET" && url.pathname === "/readyz") {
		try {
			databaseUrlOf(env);
			await workerPool(env).query("SELECT 1");
			return new Response("ready", { headers: { "content-type": "text/plain" } });
		} catch {
			return new Response("not ready", { status: 503, headers: { "content-type": "text/plain" } });
		}
	}
	if (!ingressTrusted(env, request)) return json({ error: "forbidden" }, 403);

	const upgrade = request.headers.get("upgrade")?.toLowerCase();
	// A v1 socket (`/api/ws?session=...`) is refused before it reaches the Live object, which would
	// accept it as a Live connection and never send its snapshot: the client fails fast and falls back.
	if (upgrade === "websocket" && url.pathname === "/api/ws" && url.searchParams.has("session")) return json({ error: "v1 sockets are not served here; use the Live service" }, 400);
	if (upgrade === "websocket" && ([...LIVE_PATHS, ...OUTPOST_PATHS] as readonly string[]).includes(url.pathname)) {
		const stub = env.LIVE_RELAY?.getByName("live");
		if (!stub) return json({ error: "Live sockets are not bound in this deployment" }, 501);
		return stub.fetch(request);
	}

	if (url.pathname === "/internal/runner-status" && typeof env.PIM_DEBUG_TOKEN === "string" && env.PIM_DEBUG_TOKEN.length >= 16 && request.headers.get("x-pim-debug") === env.PIM_DEBUG_TOKEN) {
		const stub = env.RUNNER?.getByName("runner");
		return stub ? stub.fetch("http://pim/status") : json({ error: "no runner" }, 501);
	}

	let response: Response;
	if (url.pathname === "/internal/say" && request.method === "POST") {
		const body = (await request.json().catch(() => ({}))) as { ownerId?: string; said?: never };
		if (typeof body.ownerId === "string" && body.said) runtimeOf(env).pulse.hearSay(body.ownerId, body.said);
		response = json({ ok: true });
	} else if (url.pathname.startsWith("/snapshot/") || url.pathname.startsWith("/api/snapshot/")) {
		// The web app reads `/api/snapshot/...`; the Node deployments' ingress strips the `/api`, which a Worker has no ingress to do.
		const snapshotRequest = url.pathname.startsWith("/api/") ? new Request(new URL(url.pathname.slice(4) + url.search, url), request) : request;
		response = await liveFetchSnapshot(runtimeOf(env).hub, runtimeOf(env).pool, snapshotRequest);
	} else {
		response = await gateOf(env)(request);
	}

	const mutating = !["GET", "HEAD", "OPTIONS"].includes(request.method);
	if (mutating && response.status < 400) {
		const wake = Promise.all([
			wakeObject(env, env.RUNNER, "runner", "/wake"),
			wakeObject(env, env.MAINTENANCE, "maintenance", "/wake"),
		]).catch(() => undefined);
		if (ctx) ctx.waitUntil(wake);
		else void wake;
	}
	return response;
}
