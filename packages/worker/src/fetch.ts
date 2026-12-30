import { createFetchGate } from "@pim/app/gate";
import { workerCompatRoutes } from "./routes.ts";
import { searchRoutes } from "./search.ts";
import { relayChatChanges } from "./family/changes.ts";
import { handbackRoutes } from "./family/handback.ts";
import { gateBefore } from "@pim/server/limits";
import { snapshotRoutes } from "@pim/server/gate-extras";
import { databaseUrlOf, envRecordOf, ingressTrusted, publicUrlOf, workerPool, type WorkerEnv } from "./env.ts";
import { LIVE_PATHS, OUTPOST_PATHS } from "./do/live-relay.ts";
import { liveRelayNameFor, runnerNameFor, runtimeOf, wakeObject, wakeRunner } from "./runtime.ts";

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const gates = new WeakMap<WorkerEnv, ReturnType<typeof createFetchGate>>();

/** The Gate's fetch handler over this environment, built once per isolate: the web app's compat routes first, then the built-in routes and the snapshot reads, under the same before-rules as Node. */
function gateOf(env: WorkerEnv): ReturnType<typeof createFetchGate> {
	let gate = gates.get(env);
	if (!gate) {
		const { app } = runtimeOf(env);
		gate = createFetchGate(app, {
			publicUrl: publicUrlOf(env),
			first: [...searchRoutes(env), ...handbackRoutes(env), ...snapshotRoutes(runtimeOf(env).pool), ...workerCompatRoutes(envRecordOf(env), env.SANDBOXD)],
			before: gateBefore(app, envRecordOf(env)),
		});
		gates.set(env, gate);
	}
	return gate;
}

/** How this entry resolves a request's owner for shard routing; tests substitute their own. The defaults authenticate as the Gate and Live do. */
export interface WorkerFetchDeps {
	/** The owner a socket upgrade belongs to, by the Live identity or the Outpost token lookup; undefined refuses the upgrade. */
	ownerOfUpgrade?(env: WorkerEnv, request: Request, pathname: string): Promise<string | undefined>;
	/** The owner a mutating request acted for; undefined wakes the legacy unscoped Runner, which drains any owner's work (public auth and webhook routes enqueue work with no authenticated owner). */
	ownerOfMutating?(env: WorkerEnv, request: Request): Promise<string | undefined>;
}

/** The owner of a Live upgrade, by the hub identity Live itself authenticates with; undefined when unauthenticated. */
async function defaultOwnerOfUpgrade(env: WorkerEnv, request: Request, pathname: string): Promise<string | undefined> {
	try {
		if ((OUTPOST_PATHS as readonly string[]).includes(pathname)) {
			const token = request.headers.get("authorization")?.startsWith("Bearer ") ? request.headers.get("authorization")!.slice(7) : undefined;
			if (!token?.startsWith("pimc_")) return undefined;
			return (await runtimeOf(env).app.identity.authenticate(token)).ownerId;
		}
		return (await runtimeOf(env).hub.identity.authenticate(request))?.ownerId;
	} catch {
		return undefined;
	}
}

/** The owner a request authenticated as (session, token or consumer bearer, as Live sees it); undefined when it carried none. */
async function defaultOwnerOfMutating(env: WorkerEnv, request: Request): Promise<string | undefined> {
	try {
		return (await runtimeOf(env).hub.identity.authenticate(request))?.ownerId;
	} catch {
		return undefined;
	}
}

/**
 * The Worker's fetch entry. Probes answer before anything else, as the Node host's do;
 * then the ingress secret the proxy sets is required of everything that remains. Live
 * and Outpost WebSocket upgrades are authenticated here and go straight to the owner's
 * `LiveRelayDO` shard (`live:<ownerId>`); unauthenticated upgrades fail fast instead of
 * hitting a Durable Object. `/snapshot/...` reads answer from the hub; everything else
 * is the Gate. A mutating request that succeeded wakes its owner's RunnerDO shard
 * (`runner:<ownerId>`; the legacy unscoped Runner when the route authenticated nobody)
 * and the Maintenance object after its writes committed — `waitUntil`, so the answer
 * never waits on the wake.
 */
export async function workerFetch(request: Request, env: WorkerEnv, ctx?: WorkerExecutionContext, deps: WorkerFetchDeps = {}): Promise<Response> {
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
		if (!env.LIVE_RELAY) return json({ error: "Live sockets are not bound in this deployment" }, 501);
		const ownerId = await (deps.ownerOfUpgrade ?? defaultOwnerOfUpgrade)(env, request, url.pathname).catch(() => undefined);
		if (!ownerId) return json({ error: "unauthorized" }, 401);
		return env.LIVE_RELAY.getByName(liveRelayNameFor(ownerId)).fetch(request);
	}

	if (url.pathname === "/internal/runner-status" && typeof env.PIM_DEBUG_TOKEN === "string" && env.PIM_DEBUG_TOKEN.length >= 16 && request.headers.get("x-pim-debug") === env.PIM_DEBUG_TOKEN) {
		const ownerId = url.searchParams.get("ownerId") ?? request.headers.get("x-pim-owner-id") ?? undefined;
		const stub = env.RUNNER?.getByName(runnerNameFor(ownerId));
		// The object asks of every request what the proxy was asked for above: this one is the Worker's own.
		return stub ? stub.fetch("http://pim/status", { headers: env.PIM_INGRESS_SECRET ? { "x-pim-ingress-secret": env.PIM_INGRESS_SECRET } : {} }) : json({ error: "no runner" }, 501);
	}

	let response: Response;
	let sayOwnerId: string | undefined;
	if (url.pathname === "/internal/say" && request.method === "POST") {
		const body = (await request.json().catch(() => ({}))) as { ownerId?: string; said?: never };
		if (typeof body.ownerId === "string" && body.said) runtimeOf(env).pulse.hearSay(body.ownerId, body.said);
		if (typeof body.ownerId === "string" && body.ownerId) sayOwnerId = body.ownerId;
		response = json({ ok: true });
	} else if (url.pathname.startsWith("/snapshot/") || url.pathname.startsWith("/api/snapshot/")) {
		// The web app reads `/api/snapshot/...`; the Node deployments' ingress strips the `/api`, which a Worker has no ingress to do.
		const snapshotRequest = url.pathname.startsWith("/api/") ? request : new Request(new URL(`/api${url.pathname}${url.search}`, url), request);
		response = await gateOf(env)(snapshotRequest);
	} else {
		response = await gateOf(env)(request);
	}
	// A body no route read is discarded here, as Node's host does: workerd otherwise may reset the client's next request on the same connection.
	if (request.body && !request.bodyUsed) await request.body.pipeTo(new WritableStream()).catch(() => undefined);

	const mutating = !["GET", "HEAD", "OPTIONS"].includes(request.method);
	if (mutating && response.status < 400) {
		// Resolving the owner authenticates again, so it runs inside the wake: the answer never waits on it.
		const wake = (async () => {
			const ownerId = sayOwnerId ?? (await (deps.ownerOfMutating ?? defaultOwnerOfMutating)(env, request).catch(() => undefined));
			// A title, Done, an agent or a delete this request changed reaches the families that hold those chats; maintenance retries what fails.
			const relay = ownerId ? relayChatChanges(env, ownerId).catch((error: unknown) => console.error("chat changes", (error as Error)?.name)) : undefined;
			await Promise.all([wakeRunner(env, ownerId), wakeObject(env, env.MAINTENANCE, "maintenance", "/wake"), relay]);
		})().catch(() => undefined);
		if (ctx) ctx.waitUntil(wake);
		else void wake;
	}
	return response;
}
