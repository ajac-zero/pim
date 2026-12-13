/** What each process role runs. One process may run several (`all-in-one` runs every one): each role adds its handlers and checks to the shared host. */
import { readdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, type HarnessOptions } from "@earendil-works/pi-durable";
import type { ProcessConfig } from "@pim/contracts/platform";
import { App } from "@pim/app/app";
import { startMemoryNap } from "./memory-nap.ts";
import { OPENAI_ENDPOINTS } from "@pim/app/chatgpt";
import { KeyringCrypto } from "@pim/app/crypto";
import { connect as connectApp } from "@pim/app/db";
import { createGate } from "@pim/app/gate";
import { objectStoreOf } from "@pim/app/objects";
import { acquireRemote, type RelayBus } from "@pim/app/relay";
import { outpostDestinationInfo, relayOutpostTransport, type OutpostComputerResolver } from "./outpost-coding.ts";
import { ComputerTriggers } from "./computer-triggers.ts";
import { servePimOsHooks } from "./pimos-hooks.ts";
import { attachSockets, BROWSER_LIVE, COMPUTER_CONNECT, COMPUTER_SCREEN, NOTES_LIVE } from "@pim/app/sockets";
import { runnerMayStart } from "@pim/ops/backup/reconcile";
import { createPimMetrics, instrumentPool, monitorEventLoop } from "@pim/ops/observability/signals";
import { Projector } from "@pim/live/projections/projector";
import { LiveHub } from "@pim/live/server/hub";
import { LogStore } from "@pim/live/server/log-store";
import { NatsPulse, type Pulse } from "@pim/live/server/pulse";
import { liveEndpoint } from "@pim/live/server/ws-server";
import { runtimePoolConfig, Db as RuntimeDb } from "@pim/runtime/db";
import { Runner, type RunnerOptions } from "@pim/runtime/runner";
import type { ServerResponse } from "node:http";
import { ForgeError, httpStatus } from "@pim/forge/errors";
import pg from "pg";
import { createAgentHost, type AgentHostOptions } from "./agent-host.ts";
import { CommandRelay } from "./command-relay.ts";
import { deliverCosts } from "./deliveries.ts";
import { assembleForge, type ForgeParts, forgeHttp, startForgeLoops } from "./forge-assembly.ts";
import { chatFeedSource } from "./chat-feed-source.ts";
import { combineSources, forgeOutboxSource } from "./forge-source.ts";
import { deliverForgeWakes } from "./forge-wakes.ts";
import { deployRoutes } from "./deploy-routes.ts";
import { codingAdminRoutes, forgeAuthenticator, forgeRoutes, projectedTranscripts, snapshotRoutes } from "./gate-extras.ts";
import { mcpFetchTools } from "./connector-tools.ts";
import { publicUrl } from "./agent-tools.ts";
import { ConnectorService } from "./connector-service.ts";
import { reconcileWatches, renewDue } from "./watches.ts";
import type { Host } from "./host.ts";
import { serveSays } from "./live-says.ts";
import { startNoticeBridge } from "./notice-bridge.ts";
import { AppLiveIdentity, deliverApprovalDecisions, deliverForgeDecisions, LiveAuthorizer, mirrorCodingGrants, pageApproval, publishRevocations, surfaceForgeApprovals } from "./identity.ts";
import { runtimeOutboxSource } from "./runtime-source.ts";
import { natsRelayBus } from "./relay-bus.ts";
import { notifyPass } from "./notifier.ts";
import { vapidFromEnv } from "./push.ts";
import { startTaskSettler } from "./task-settler.ts";
import { sweepApprovals, sweepErasures, sweepHeldRetries, tickSchedules, tickTriggers, trimForgeOutbox } from "./sweeps.ts";
import { poolRoutes } from "./compat/admin.ts";
import { probeSandbox } from "./compat/diagnostics.ts";
import { webCompatRoutes } from "./compat/index.ts";
import { gateBefore, limitGuestMessages } from "./limits.ts";
import { nameChatsFromFirstMessage } from "./compat/utility.ts";
import { checkForUpdate } from "./update-check.ts";
import { mailerFrom } from "./smtp.ts";

/** Which of a person's chats are working a turn now, as Live's projection of the sidebar has it. */
const chatBusyOf = (app: App) => async (ownerId: string, chatIds: string[]): Promise<Set<string>> =>
	new Set((await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT chat_id FROM pim_projection.sidebar_session_projection WHERE chat_id = ANY($1::text[]) AND busy", [chatIds])).rows)).map((r) => r.chat_id as string));

export type Env = Record<string, string | undefined>;
export type Hooks = {
	/** What a Runner's agents run with: the model providers and the tool registry. The deployment supplies them; none are configured by default. */
	harnessOptions?: RunnerOptions["harnessOptions"];
	homeRoot?: RunnerOptions["homeRoot"];
	chatAgent?: RunnerOptions["chatAgent"];
	/** Model providers added to every owner's catalog by the default agent host, which runs the agents when `harnessOptions` is not given. */
	providers?: AgentHostOptions["providers"];
	fetch?: AgentHostOptions["fetch"];
	/** Server-enforced codemode limits; defaults apply when omitted. */
	codemodeLimits?: AgentHostOptions["codemodeLimits"];
	/** How often the loops that move work between processes look for it, in ms. */
	pollMs?: number;
};
export type Role = { name: string; close(): Promise<void> };

/** The envelope-encryption keys: `PIM_KEK_<id>` variables and files named `<id>` in `PIM_KEK_DIR`, each a base64 32-byte key; `PIM_KEK_CURRENT` names the one that wraps new keys. */
export function keyringFromProcessEnv(env: Env): KeyringCrypto | undefined {
	const keys: Record<string, Uint8Array> = {};
	for (const [name, value] of Object.entries(env)) {
		const id = /^PIM_KEK_(?!CURRENT$|DIR$)(.+)$/.exec(name)?.[1];
		if (id && value) keys[id.toLowerCase()] = new Uint8Array(Buffer.from(value, "base64"));
	}
	if (env.PIM_KEK_DIR) for (const file of readdirSync(env.PIM_KEK_DIR)) if (!file.startsWith(".")) keys[file.toLowerCase()] = new Uint8Array(Buffer.from(readFileSync(join(env.PIM_KEK_DIR, file), "utf8").trim(), "base64"));
	if (Object.keys(keys).length === 0) return undefined;
	return new KeyringCrypto((env.PIM_KEK_CURRENT ?? Object.keys(keys).at(-1)!).toLowerCase(), keys);
}

/** Where Sign in with ChatGPT goes when not to OpenAI's own servers (`PIM_CHATGPT_ISSUER`: a proxy or a test double); unset, OpenAI's. */
const chatgptFromEnv = (env: Env) => (env.PIM_CHATGPT_ISSUER ? { endpoints: { ...OPENAI_ENDPOINTS, issuer: env.PIM_CHATGPT_ISSUER.replace(/\/+$/, "") } } : undefined);

/** One set of metrics per process, whatever roles it runs: the registry refuses a name twice. */
const metricsByHost = new WeakMap<Host, ReturnType<typeof createPimMetrics>>();
const metricsOf = (host: Host) => {
	let m = metricsByHost.get(host);
	if (!m) metricsByHost.set(host, (m = createPimMetrics(host.registry)));
	return m;
};

/** Where objects are kept: files in `PIM_OBJECT_STORE_DIR`, else the S3 service (`PIM_S3_ENDPOINT`, with the credentials in `PIM_S3_ACCESS_KEY` and `PIM_S3_SECRET_KEY`). */
const objectsOf = (config: ProcessConfig, env: Env) => objectStoreOf(config, env.PIM_S3_ACCESS_KEY && env.PIM_S3_SECRET_KEY ? { accessKeyId: env.PIM_S3_ACCESS_KEY, secretAccessKey: env.PIM_S3_SECRET_KEY } : undefined);

const pool = (config: ProcessConfig, name: keyof ProcessConfig["pools"]) => {
	const b = config.pools[name];
	// Client-side `query_timeout`, never the `statement_timeout` startup parameter: PgBouncer in transaction mode (Neon's
	// `-pooler` endpoint) rejects the latter during connection startup.
	return new pg.Pool({ connectionString: config.databaseUrl, max: b.max, idleTimeoutMillis: b.idleTimeoutMs, query_timeout: b.statementTimeoutMs }).on("error", () => {});
};

/**
 * The Gate: the application's HTTP API and sockets, the projections' snapshots, Forge's coding API. It also runs the Relay sockets; `relay` and the legacy `canvas` process alias serve the same code.
 * `pulse` tells Live and the person's open apps what happened, and `bus` reaches a computer another process holds: NATS in a deployment of several processes, in-process ones for an `all-in-one` without NATS.
 */
export async function startGate(config: ProcessConfig, env: Env, host: Host, pulse?: Pulse, bus?: RelayBus): Promise<Role> {
	const metrics = metricsOf(host);
	const db = connectApp(config.databaseUrl, config.pools.foreground.max, config.pools.foreground.statementTimeoutMs);
	db.pool.on("error", () => {});
	instrumentPool(db.pool, metrics, "gate");
	const objects = objectsOf(config, env);
	const crypto = keyringFromProcessEnv(env);
	const app = new App(db, objects, { fetchTools: mcpFetchTools({ fetch, allowPrivate: env.PIM_CONNECTOR_ALLOW_PRIVATE === "1", check: publicUrl }), ...(crypto ? { crypto } : {}), ...(env.PIM_APP_SECRET_KEY ? { appKey: env.PIM_APP_SECRET_KEY } : {}), transcripts: projectedTranscripts(db.pool), ...(chatgptFromEnv(env) ? { chatgpt: chatgptFromEnv(env)! } : {}), allowHttpConnectors: env.PIM_CONNECTOR_ALLOW_PRIVATE === "1", env, ...(mailerFrom(env) ? { mailer: mailerFrom(env)! } : {}) }).limitSpaces();
	// Whether a chat is working a turn is what Live's projection of the sidebar says: it is how a trigger knows its last run is over before it hands on the next.
	app.triggers.chatBusy = chatBusyOf(app);
	if (pulse) publishRevocations(app, pulse);
	// A computer paired to another process (the `relay` container, another Gate, or the Runner that calls it) is reached over the bus.
	if (bus) app.relay.useBus(bus);
	// What happens in a person's space that their open apps should hear of at once reaches them through Pulse and Live: the rows' changes (`notice-bridge.ts`), their computer coming
	// and going, and what the apps ask of the server over their sockets, such as watching a file (`live-says.ts`).
	const stopNotices: (() => void)[] = [];
	if (pulse) {
		app.relay.changed = (owner) => void pulse.publishNotice(owner, { kind: "computer" }).catch(() => undefined);
		app.notices.connect((owner, notice) => void pulse.publishNotice(owner, notice).catch(() => undefined), (heard) => pulse.onSay(heard));
		const stopBridge = startNoticeBridge(app, pulse, config.databaseUrl);
		stopNotices.push(() => void stopBridge(), serveSays(app, pulse), () => app.notices.close());
	}
	deliverApprovalDecisions(app);
	limitGuestMessages(app);
	nameChatsFromFirstMessage(app, env);
	// What the triggers runtime on a person's computer says over its connection is answered here, in the process that holds the socket.
	app.relay.computerTriggers = new ComputerTriggers(app);
	// And what a terminal on it asks of the person's chats (`pim send`, `pim ask`, `pim done`, `pim approve`, the shell hook's events).
	servePimOsHooks(app);
	const secure = config.publicUrl.startsWith("https:");
	const forge = assembleForge(db.pool as never, objects, env, crypto, {
		scoped: true,
		onApprovalFiled: surfaceForgeApprovals(app),
		// The Gate holds (or reaches over its bus) the person's outposts: coding threads pinned to one run there through this Relay.
		outpostTransport: (ownerId, computerId) => relayOutpostTransport((o, c) => app.relay.acquire(o, "coding workspace", { computerId: c }), ownerId, computerId),
		outposts: async (actor) => (await app.relay.listOutposts({ kind: "user", ownerId: actor.ownerId as never, role: actor.role === "admin" ? "admin" : "member", sessionId: "coding-destinations" })).map(outpostDestinationInfo),
	});
	mirrorCodingGrants(app, forge.authz as never);
	deliverForgeDecisions(app, forge.forge);
	const authenticate = forgeAuthenticator(app, secure);
	// Forge's whole HTTP surface (the coding API, harness logins, the git broker, Gitea, the model gateway), each request under its owner's row-level security scope.
	const coding = forgeHttp(forge, { authenticate, crypto: app.crypto, pageApproval: pageApproval(app) });
	const options = { publicUrl: config.publicUrl, ...(env.PIM_APPS_ORIGIN ? { appsOrigin: env.PIM_APPS_ORIGIN } : {}), routes: [...snapshotRoutes(db.pool), ...codingAdminRoutes(forge), ...poolRoutes(coding), ...forgeRoutes(coding), ...deployRoutes()],
		// The web app's v1 API over v2's services (packages/server/src/compat/), tried before the built-in routes so its shapes win.
		first: [...webCompatRoutes], before: gateBefore(app, env) };
	const gate = createGate(app, options);
	const listener = gate.listeners("request")[0] as (req: never, res: never) => void;
	host.handle((req, res) => (listener(req as never, res as never), true));
	// The host owns the server's `upgrade` event and destroys a socket none of its handlers claims, so the Gate's sockets (a computer connecting, the desktop,
	// the browser, notes, a hosted app's own) are claimed by path here rather than listened for on the server.
	const appsHost = env.PIM_APPS_ORIGIN ? new URL(env.PIM_APPS_ORIGIN).hostname : null;
	const gatePath = (req: { url?: string; headers: { host?: string } }) => {
		const path = (req.url ?? "/").split("?")[0] ?? "/";
		return [COMPUTER_CONNECT, COMPUTER_SCREEN, BROWSER_LIVE, NOTES_LIVE].includes(path) || path.startsWith("/hosted/") || (appsHost !== null && (req.headers.host ?? "").split(":")[0]!.endsWith(`.${appsHost}`));
	};
	const gateServer = { on: (_event: "upgrade", listener: (...args: never[]) => void) => host.upgrade((req, socket, head) => (gatePath(req) ? (listener(req as never, socket as never, head as never), true) : false)) };
	const sockets = attachSockets(gateServer as never, app, options);
	host.readiness(async () => (await db.anonymous((tx) => tx.query("SELECT 1")), true));
	const stopLoop = monitorEventLoop(metrics, "gate");
	return {
		name: "gate",
		async close() {
			stopLoop();
			for (const stop of stopNotices) stop();
			sockets.close();
			await db.end();
		},
	};
}

/** The loop that keeps projections current: a wake when the runtime commits (`pg_notify`), and a poll that also catches Forge's feed and anything a lost wake missed. */
function projectorLoop(projector: Projector, listenerUrl: string, pollMs: number): () => Promise<void> {
	let running = true;
	let pending = false;
	let active: Promise<void> | undefined;
	const run = () => {
		if (active) return void (pending = true);
		active = projector
			.drainAll()
			.catch((error) => console.error("projector", error))
			.finally(() => {
				active = undefined;
				if (pending && running) {
					pending = false;
					run();
				}
			}) as Promise<void>;
	};
	const timer = setInterval(run, pollMs);
	const listener = new pg.Client({ connectionString: listenerUrl });
	listener.on("error", () => {});
	void listener.connect().then(() => listener.query("LISTEN pim_runtime_outbox")).catch(() => undefined);
	listener.on("notification", run);
	return async () => {
		running = false;
		clearInterval(timer);
		await listener.end().catch(() => undefined);
		await active;
	};
}

/** Live: the WebSocket at `/api/ws`, the snapshots, and the projector. Stateless: any replica serves any reconnect from a cursor. */
export async function startLive(config: ProcessConfig, env: Env, host: Host, hooks: Hooks, pulse: Pulse): Promise<Role> {
	const metrics = metricsOf(host);
	const live = instrumentPool(pool(config, "foreground"), metrics, "live");
	const secure = config.publicUrl.startsWith("https:");
	const hub = new LiveHub(new LogStore(live), pulse, new AppLiveIdentity(live, secure), new LiveAuthorizer());
	const endpoint = liveEndpoint(hub, live, { paths: ["/api/ws", "/live"] });
	host.handle((req, res) => {
		if (!(req.url ?? "").startsWith("/snapshot/")) return false;
		void endpoint.snapshot(req, res);
		return true;
	});
	host.upgrade((req, socket, head) => endpoint.upgrade(req, socket, head));
	const projector = new Projector(live, { pulse, source: combineSources(runtimeOutboxSource(live), forgeOutboxSource(live), chatFeedSource(live)) });
	const stopLoop = projectorLoop(projector, config.databaseUrl, hooks.pollMs ?? 500);
	metrics.websockets.collect(() => metrics.websockets.set(hub.connections, { service: "live" }));
	metrics.projectionLag.collect(async () => {
		const lags = await projector.lag().catch(() => []);
		metrics.projectionLag.set(Math.max(0, ...lags.map((l) => l.oldestUnprojectedAgeMs / 1000)), { service: "live", projection: "all" });
	});
	host.readiness(async () => (await live.query("SELECT 1"), true));
	return {
		name: "live",
		async close() {
			endpoint.close();
			await hub.close();
			await stopLoop();
			await live.end();
		},
	};
}

/**
 * A Runner may claim work only once any restore has had its safety pass: until then it is alive but not ready. `local` is the Pulse and Relay bus of the process that runs every role without NATS (`all-in-one`);
 * with it the Runner reaches computers and the person's open apps through them, and without it over its own connection to NATS.
 */
export async function startRunner(config: ProcessConfig, env: Env, host: Host, hooks: Hooks, local?: { pulse: Pulse; bus: RelayBus }): Promise<Role> {
	const metrics = metricsOf(host);
	const runtimePool = pool(config, "runtime");
	const db = new RuntimeDb(runtimePool);
	instrumentPool(runtimePool, metrics, "runner", "runtime");
	const holderId = config.runnerHolderId ?? `${hostname()}-${process.pid}`;
	// What runs the agents: the injected options when a test or a deployment supplies them, else the portable agent host with the application's and Forge's services when this
	// Runner was given their databases (`PIM_APP_DATABASE_URL`, `PIM_FORGE_DATABASE_URL`).
	const crypto = keyringFromProcessEnv(env);
	const appDb = !hooks.harnessOptions && env.PIM_APP_DATABASE_URL ? connectApp(env.PIM_APP_DATABASE_URL, 4, config.pools.foreground.statementTimeoutMs) : undefined;
	appDb?.pool.on("error", () => {});
	const forgePool = !hooks.harnessOptions && env.PIM_FORGE_DATABASE_URL ? new pg.Pool({ connectionString: env.PIM_FORGE_DATABASE_URL, max: 4 }).on("error", () => {}) : undefined;
	const objects = appDb || forgePool ? objectsOf(config, env) : undefined;
	const app = appDb && objects ? new App(appDb, objects, { ...(crypto ? { crypto } : {}), ...(env.PIM_APP_SECRET_KEY ? { appKey: env.PIM_APP_SECRET_KEY } : {}), ...(mailerFrom(env) ? { mailer: mailerFrom(env)! } : {}) }) : undefined;
	// The Runner is not given the OpenShell gateway's client certificate (only the gate and forge roles are: deploy/compose/compose.yaml), so an archive from `coding_stop` leaves deleting the sandbox to the forge role's sweep.
	// With the deployment's keys, so the coding tools see the vault: Amp threads start only when Forge can open the person's Amp key.
	// The computer's tools reach a paired computer over the Relay's bus (NATS, or the process's own for an `all-in-one` without it). The connection is made when an agent first uses one, so a Runner that never does needs no NATS.
	let relayPulse: Promise<NatsPulse> | undefined;
	const nats = () => (relayPulse ??= NatsPulse.connect(config.natsUrl!));
	const relayBus = async () => {
		const bus = local?.bus ?? natsRelayBus(await nats());
		app?.relay.useBus(bus);
		return bus;
	};
	const outpostComputer: OutpostComputerResolver = async (ownerId, computerId) => acquireRemote(config.natsUrl || local?.bus ? await relayBus() : null, ownerId, "coding workspace", { computerId });
	const forge = forgePool && objects ? assembleForge(forgePool as never, objects, env, crypto, { deferTeardown: true, ...(config.role === "runner" ? { noCompute: true } : {}), ...(app ? { onApprovalFiled: surfaceForgeApprovals(app) } : {}), outpostTransport: (ownerId, computerId) => relayOutpostTransport(outpostComputer, ownerId, computerId), ...(app ? { outposts: async (actor) => { const bus = await relayBus().catch(() => null); if (bus) app.relay.useBus(bus); return (await app.relay.listOutposts({ kind: "user", ownerId: actor.ownerId as never, role: actor.role === "admin" ? "admin" : "member", sessionId: "coding-destinations" })).map(outpostDestinationInfo); } } : {}) }) : undefined;
	// What an agent's tools tell the person's open apps (open a file in the canvas, ask about it) goes by the same connection, made when it is first needed.
	if (app && local) app.notices.connect((owner, notice) => void local.pulse.publishNotice(owner, notice).catch(() => undefined), (heard) => local.pulse.onSay(heard));
	else if (app) {
		app.notices.connect(
			(owner, notice) => void nats().then((pulse) => pulse.publishNotice(owner, notice)).catch(() => undefined),
			(heard) => {
				let stop: (() => void) | undefined;
				void nats().then((pulse) => (stop = pulse.onSay(heard))).catch(() => undefined);
				return () => stop?.();
			},
		);
	}
	// The Runner is built after the host, but a promoted fallback is applied to a resident conversation only while a run is under way, by which time the Runner exists.
	const runnerRef: { runner?: Runner } = {};
	const host_ = hooks.harnessOptions ? undefined : createAgentHost({ db, env, crypto, app, forge, relay: relayBus, providers: hooks.providers, fetch: hooks.fetch, ...(hooks.codemodeLimits ? { codemodeLimits: hooks.codemodeLimits } : {}), ...(chatgptFromEnv(env) ? { chatgpt: { ...chatgptFromEnv(env), ...(env.PIM_CHATGPT_BASE_URL ? { baseUrl: env.PIM_CHATGPT_BASE_URL } : {}) } } : {}), ...(env.PIM_PROVIDER_COOLDOWN_MS ? { cooldowns: { transientMs: Number(env.PIM_PROVIDER_COOLDOWN_MS) } } : {}), stallMs: { ...(env.PIM_MODEL_STALL_MS ? { stream: Number(env.PIM_MODEL_STALL_MS) } : {}), ...(env.PIM_TOOL_TIMEOUT_MS ? { tool: Number(env.PIM_TOOL_TIMEOUT_MS) } : {}) }, applyPromotedModel: (ownerId, conversationId, model, thinkingLevel) => runnerRef.runner?.configureAgentModel(ownerId, conversationId, model, thinkingLevel).then(() => {}, () => {}) });
	// While nobody is in a chat, what was said in it is kept as a memory (`./memory-nap.ts`); it needs the host's model catalog and the application's services.
	const stopNap = host_ && app ? startMemoryNap({ pool: runtimePool, db, app, complete: host_.complete, env, onError: (error) => console.error("memory nap", error) }) : undefined;
	const runner = new Runner({
		db,
		harnessOptions: hooks.harnessOptions ?? host_!.harnessOptions,
		...(hooks.homeRoot ?? host_?.homeRoot ? { homeRoot: (hooks.homeRoot ?? host_!.homeRoot)! } : {}),
		...(hooks.chatAgent ?? host_?.chatAgent ? { chatAgent: (hooks.chatAgent ?? host_!.chatAgent)! } : {}),
		...(host_ ? { beforeUserMessage: host_.beforeUserMessage } : {}),
		steward: { holderId },
		// The run watchdog and how long a stop waits before recycling the partition (`PIM_RUN_STALL_MS`, 0 turns the watchdog off; `PIM_STOP_GRACE_MS`).
		...(env.PIM_RUN_STALL_MS ? { stallMs: Number(env.PIM_RUN_STALL_MS) } : {}),
		...(env.PIM_STOP_GRACE_MS ? { abortGraceMs: Number(env.PIM_STOP_GRACE_MS) } : {}),
		...(hooks.pollMs ? { pollMs: hooks.pollMs } : {}),
		onEvent: (e) => {
			if (e.type === "stalled") console.error("runner", `stopped a stalled run in chat ${e.conversationId} of ${e.ownerId}${e.recycled ? " and recycled its partition" : ""}`);
			if (e.type === "fenced") metrics.fencingRejects.inc({ service: "runner", kind: "lease" });
			if (e.type === "released" || e.type === "drained") metrics.ownershipTransfers.inc({ service: "runner", reason: e.type === "drained" ? "drained" : "released" });
		},
		onReport: (error) => console.error("runner", error),
	});
	runnerRef.runner = runner;
	const relay = new CommandRelay({ pool: runtimePool, db, inbox: runner.inbox, directory: runner.directory, holder: holderId, onError: (e) => console.error("relay", e) });
	metrics.leasesHeld.collect(() => metrics.leasesHeld.set(runner.residents.length, { service: "runner" }));
	const settler = app ? startTaskSettler({ pool: runtimePool, db, app, onError: (e) => console.error("task settler", e) }) : undefined;
	let started = false;
	let stopped = false;
	const tryStart = async () => {
		if (started || stopped) return;
		if (!(await runnerMayStart(runtimePool))) return;
		started = true;
		await runner.start();
		relay.start(hooks.pollMs ?? 100);
	};
	await tryStart().catch((error) => console.error("runner start", error));
	const retry = setInterval(() => void tryStart().catch((error) => console.error("runner start", error)), 2_000);
	host.readiness(() => started && !stopped);
	const drain = async () => {
		stopped = true;
		relay.stop();
		if (started) await runner.drain(Number(env.PIM_DRAIN_WINDOW_SECONDS ?? 90) * 1000);
	};
	host.onDrain(drain);
	return {
		name: "runner",
		async close() {
			stopped = true;
			clearInterval(retry);
			relay.stop();
			await settler?.stop();
			await stopNap?.();
			await runner.stop();
			await host_?.shutdownTelemetry();
			await host_?.closeCodemode();
			await runtimePool.end();
			await appDb?.end();
			await forgePool?.end();
			await (await relayPulse?.catch(() => undefined))?.close();
		},
	};
}

/** Forge: the coding control plane's worker. It steps threads when a compute provider is configured; without one a coding thread cannot start, and the Gate says so. */
/** `GET /internal/diagnostics/sandbox`: the sandbox's probe, tried from this process. */
export function sandboxDiagnosticsHandler(env: Env): Parameters<Host["handle"]>[0] {
	return async (req, res) => {
		if (req.method !== "GET" || (req.url ?? "").split("?")[0] !== "/internal/diagnostics/sandbox") return false;
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ probe: await probeSandbox(env) }));
		return true;
	};
}

const FORGE_BODY_MAX = 256 * 1024;

/** `POST /internal/coding/diff` and `/internal/coding/run-tests`: what a split-role runner, with no route to the sandbox, asks Forge to do for `coding_inspect`. Errors answer `{ error: code, message }` with the code's HTTP status. */
export function internalForgeCodingHandler(parts: Pick<ForgeParts, "forge">): Parameters<Host["handle"]>[0] {
	const send = (res: ServerResponse, status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
	return async (req, res) => {
		const path = (req.url ?? "").split("?")[0];
		if (req.method !== "POST" || (path !== "/internal/coding/diff" && path !== "/internal/coding/run-tests")) return false;
		try {
			let text = "";
			for await (const chunk of req) {
				text += chunk;
				if (text.length > FORGE_BODY_MAX) throw new ForgeError("invalid", "The request body is too big");
			}
			let body: any;
			try { body = JSON.parse(text); } catch { throw new ForgeError("invalid", "The body must be JSON"); }
			if (body === null || typeof body !== "object" || Array.isArray(body)) throw new ForgeError("invalid", "The body must be a JSON object");
			const { actor, ref } = body;
			if (!actor || typeof actor.ownerId !== "string" || !actor.ownerId) throw new ForgeError("invalid", "actor.ownerId is required");
			if (!["admin", "member", "guest"].includes(actor.role)) throw new ForgeError("invalid", "actor.role is required");
			if (typeof ref !== "string" || !ref) throw new ForgeError("invalid", "ref is required");
			const who = { ownerId: actor.ownerId, role: actor.role, ...(typeof actor.agent === "string" ? { agent: actor.agent } : {}) };
			const scoped = parts.forge.scopedTo(who.ownerId);
			if (path === "/internal/coding/diff") {
				for (const k of ["since", "head"]) if (body[k] !== undefined && typeof body[k] !== "string") throw new ForgeError("invalid", `${k} must be a string`);
				send(res, 200, { diff: await scoped.diff(who, ref, { since: body.since, head: body.head }) });
			} else {
				if (!Array.isArray(body.command) || !body.command.length || body.command.some((c: unknown) => typeof c !== "string")) throw new ForgeError("invalid", "command must be a non-empty array of strings");
				if (body.expectedComputerId !== undefined && typeof body.expectedComputerId !== "string") throw new ForgeError("invalid", "expectedComputerId must be a string");
				send(res, 200, { run: await scoped.runTests(who, ref, body.command, body.expectedComputerId ? { expectedComputerId: body.expectedComputerId } : {}) });
			}
		} catch (error) {
			const status = httpStatus(error);
			if (status === 500) {
				console.warn(JSON.stringify({ event: "pim.forge.internal_error", error: String(error).slice(0, 300) }));
				send(res, 500, { error: "internal", message: "Something went wrong" });
			} else send(res, status, { error: (error as { code?: string }).code ?? "error", message: (error as Error).message });
		}
		return true;
	};
}

export async function startForge(config: ProcessConfig, env: Env, host: Host, hooks: Hooks, bus?: RelayBus): Promise<Role> {
	const forgePool = instrumentPool(pool(config, "forge"), metricsOf(host), "forge", "forge");
	monitorEventLoop(metricsOf(host), "forge");
	// Coding threads pinned to an outpost run here, through the Relay bus to whoever holds that computer's socket (made on first use, like the Runner's).
	let relayPulse: Promise<NatsPulse> | undefined;
	const outpostComputer: OutpostComputerResolver = async (ownerId, computerId) => {
		const live = bus ?? (config.natsUrl ? natsRelayBus(await (relayPulse ??= NatsPulse.connect(config.natsUrl))) : null);
		return acquireRemote(live, ownerId, "coding workspace", { computerId });
	};
	const parts = assembleForge(forgePool as never, objectsOf(config, env), env, keyringFromProcessEnv(env), { outpostTransport: (ownerId, computerId) => relayOutpostTransport(outpostComputer, ownerId, computerId) });
	host.readiness(async () => (await forgePool.query("SELECT 1"), true));
	// The runner has no route to the coding sandbox, so `pim_diagnostics` asks Forge (behind the host's ingress secret) how it is.
	host.handle(sandboxDiagnosticsHandler(env));
	host.handle(internalForgeCodingHandler(parts));
	const stop = await startForgeLoops(parts, { databaseUrl: config.databaseUrl, pollMs: hooks.pollMs });
	return {
		name: "forge",
		async close() {
			await stop();
			await forgePool.end();
			await (await relayPulse?.catch(() => undefined))?.close();
		},
	};
}

/** Maintenance: what moves work between schemas that no single service may touch, with the grants only this role holds: Forge's wakes into the chats that started threads, and Forge's costs into the ledger. */
export async function startMaintenance(config: ProcessConfig, env: Env, host: Host, hooks: Hooks): Promise<Role> {
	const maint = instrumentPool(pool(config, "maintenance"), metricsOf(host), "maintenance", "maintenance");
	monitorEventLoop(metricsOf(host), "maintenance");
	const objects = objectsOf(config, env);
	const parts = assembleForge(maint as never, objects, env, keyringFromProcessEnv(env));
	const runtime = new RuntimeDb(maint);
	const { PartitionInbox } = await import("@pim/runtime/signals");
	const inbox = new PartitionInbox(runtime);
	const app = connectApp(config.databaseUrl, config.pools.maintenance.max, config.pools.maintenance.statementTimeoutMs);
	app.pool.on("error", () => {});
	const { Usage } = await import("@pim/app/usage");
	const usage = new Usage(app);
	let lastTrim = 0;
	let lastTriggers = 0;
	const { App } = await import("@pim/app/app");
	const sweeper = new App(app, objects, { env }).limitSpaces();
	sweeper.triggers.chatBusy = chatBusyOf(sweeper);
	const notifier = { vapid: vapidFromEnv(env), subject: env.PIM_VAPID_SUBJECT || config.publicUrl, allowPrivate: env.PIM_PUSH_ALLOW_PRIVATE === "1" };
	const keys = keyringFromProcessEnv(env);
	// An erased account's native connectors' grants are revoked at their providers first, which needs the keys that opened them.
	const grants = keys ? new ConnectorService(new App(app, objects, { crypto: keys, env }), env, { fetch, allowPrivate: env.PIM_CONNECTOR_ALLOW_PRIVATE === "1", check: publicUrl }) : undefined;
	let lastRenewal = 0;
	let lastUpdateCheck = 0;
	const pass = async () => {
		// Whether a newer image is published on this instance's channel: a look at the registry is due a few times a day (`update-check.ts`), and this asks whether one is due every ten minutes.
		if (Date.now() - lastUpdateCheck > 600_000) {
			lastUpdateCheck = Date.now();
			await checkForUpdate(app, env).catch((e) => console.error("update check", e));
		}
		// Watches' subscriptions are matched to the triggers and grants that are running out are asked for again (`watches.ts`), every fifteen seconds.
		if (keys && Date.now() - lastRenewal > 15_000) {
			lastRenewal = Date.now();
			const watching = { app: new App(app, objects, { crypto: keys }), crypto: keys, transport: { fetch, allowPrivate: env.PIM_CONNECTOR_ALLOW_PRIVATE === "1", check: publicUrl }, publicUrl: env.PIM_PUBLIC_URL, now: Date.now };
			// The subscriptions match the triggers first (a deleted or paused watch is unsubscribed, a new one subscribed), then the grants that are running out are renewed.
			await reconcileWatches(watching, maint).catch((e) => console.error("watch reconcile", e));
			await renewDue(watching, maint).catch((e) => console.error("watch renewal", e));
		}
		await sweepApprovals(sweeper, maint).catch((e) => console.error("approval sweep", e));
		// A chat held on a subscription's usage limit tries again when the limit resets.
		await sweepHeldRetries(sweeper, maint).catch((e) => console.error("held retry sweep", e));
		// Schedules and time triggers fire from here: a schedule's due time is looked up every pass, the triggers' every few seconds.
		await tickSchedules(sweeper).catch((e) => console.error("schedule sweep", e));
		if (Date.now() - lastTriggers > 5_000) {
			lastTriggers = Date.now();
			await tickTriggers(sweeper, maint).catch((e) => console.error("trigger sweep", e));
		}
		if (Date.now() - lastTrim > 60_000) {
			lastTrim = Date.now();
			await sweepErasures(sweeper, maint, objects, 5, grants ? (owner) => grants.revokeAll(owner) : undefined).catch((e) => console.error("erasure sweep", e));
			await trimForgeOutbox(maint).catch((e) => console.error("outbox trim", e));
		}
		await deliverForgeWakes({ forge: parts.forge, forgeDb: maint as never, runtime, inbox, reopen: (owner, chat) => sweeper.conversations.reopen(owner, chat), publicUrl: env.PIM_PUBLIC_URL, onUnroutable: (id, why) => console.warn("wake dropped", id, why) });
		await deliverCosts({ forge: parts.forge, forgeDb: maint as never, usage, onUnroutable: (id, why) => console.warn("cost dropped", id, why) });
		await notifyPass(sweeper, maint, notifier).catch((e) => console.error("notifications", e));
	};
	let running = true;
	let active: Promise<void> | undefined;
	const timer = setInterval(() => {
		if (!active) active = pass().catch((e) => console.error("maintenance", e)).finally(() => (active = undefined)) as Promise<void>;
	}, hooks.pollMs ?? 500);
	host.readiness(async () => (await maint.query("SELECT 1"), running));
	return {
		name: "maintenance",
		async close() {
			running = false;
			clearInterval(timer);
			await active;
			await app.end();
			await maint.end();
		},
	};
}

export { NatsPulse };
