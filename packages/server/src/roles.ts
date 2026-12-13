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
import { reconcileWatches, renewDue, RENEW_MARGIN_MS } from "./watches.ts";
import type { WakeBus } from "./wake-bus.ts";
import { selectDueFiring } from "@pim/triggers/time";
import type { TriggerSpec } from "@pim/triggers/spec";
import type { Host } from "./host.ts";
import { serveSays } from "./live-says.ts";
import { NoticeDemand, startNoticeBridge } from "./notice-bridge.ts";
import { AppLiveIdentity, deliverApprovalDecisions, deliverForgeDecisions, LiveAuthorizer, mirrorCodingGrants, pageApproval, publishRevocations, surfaceForgeApprovals } from "./identity.ts";
import { runtimeOutboxSource } from "./runtime-source.ts";
import { natsRelayBus } from "./relay-bus.ts";
import { LOOKBACK_MS, notifyPass } from "./notifier.ts";
import { vapidFromEnv } from "./push.ts";
import { startTaskSettler } from "./task-settler.ts";
import { sweepApprovals, sweepErasures, sweepHeldRetries, tickSchedules, tickTriggers, trimForgeOutbox } from "./sweeps.ts";
import { poolRoutes } from "./compat/admin.ts";
import { probeSandbox } from "./compat/diagnostics.ts";
import { webCompatRoutes } from "./compat/index.ts";
import { gateBefore, limitGuestMessages } from "./limits.ts";
import { nameChatsFromFirstMessage } from "./compat/utility.ts";
import { checkEnabled, CHECK_EVERY_MS, checkForUpdate, readRecord, RETRY_AFTER_MS, runningRelease } from "./update-check.ts";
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
	/** How long a quiet partition stays resident in a Runner, in ms (tests shorten it to reach idle at once). */
	idleUnloadMs?: number;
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

/**
 * A mutating request finished in an `all-in-one` process: whatever it wrote — a command admitted, a schedule or
 * trigger saved, an approval decided, a coding thread started or steered, a connector delivery fired — the loops
 * that move it are in this process, so wake them all. Each re-reads PostgreSQL idempotently; a wake with nothing
 * behind it costs one empty pass. Waking at response `finish` (not at request start) is what keeps a pass from
 * running ahead of the write it should see.
 */
const wakeWrites = (bus: WakeBus) => {
	bus.wake("commands");
	bus.wake("forge");
	bus.wake("maintenance");
	bus.wake("projector");
	bus.wake("tasks");
};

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
export async function startGate(config: ProcessConfig, env: Env, host: Host, pulse?: Pulse, bus?: RelayBus, wakeBus?: WakeBus, noticeDemand?: NoticeDemand): Promise<Role> {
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
		// The bridge listens even in an `all-in-one`: the notices it carries are raised by database triggers on rows
		// (an approval filed, a notification made), whichever process wrote them, and a trigger's payload has no
		// in-process sender to ride the wake bus. There it listens only while a Live socket is open in this process
		// (the demand the hub counts), so a quiet `all-in-one` holds no database connection at all; a Gate of its own
		// has no local hub to count and listens always.
		const stopBridge = startNoticeBridge(app, pulse, config.databaseUrl, wakeBus ? noticeDemand : undefined);
		stopNotices.push(() => void stopBridge(), serveSays(app, pulse), () => app.notices.close());
	}
	deliverApprovalDecisions(app);
	limitGuestMessages(app);
	nameChatsFromFirstMessage(app, env);
	// What the triggers runtime on a person's computer says over its connection is answered here, in the process that holds the socket.
	// In an `all-in-one` a handled observation wakes the loops a firing may have given work, as an HTTP write does.
	app.relay.computerTriggers = new ComputerTriggers(app, wakeBus ? () => wakeWrites(wakeBus) : undefined);
	// And what a terminal on it asks of the person's chats (`pim send`, `pim ask`, `pim done`, `pim approve`, the shell hook's events).
	servePimOsHooks(app, wakeBus ? () => wakeWrites(wakeBus) : undefined);
	const secure = config.publicUrl.startsWith("https:");
	const forge = assembleForge(db.pool as never, objects, env, crypto, {
		scoped: true,
		...(wakeBus ? { wakeBus } : {}),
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
	host.handle((req, res) => {
		// In an `all-in-one`, a request that changed something wakes the loops it may have given work when it
		// finishes — after its writes committed — so they run at once instead of at their next poll.
		if (wakeBus && req.method && req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") res.on("finish", () => wakeWrites(wakeBus));
		listener(req as never, res as never);
		return true;
	});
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

/**
 * The loop that keeps projections current: a wake when the runtime commits (`pg_notify`), and a poll that also catches Forge's feed and anything a lost wake missed.
 * With a wake bus (`all-in-one`) there is neither poll nor `LISTEN`: the commits are made in this process (the Runner
 * wakes on each commit, Forge and the Gate on theirs), so it drains once at startup and whenever woken, and holds no
 * timer and no connection while quiet.
 */
function projectorLoop(projector: Projector, listenerUrl: string, pollMs: number, wakeBus?: WakeBus): () => Promise<void> {
	let running = true;
	let pending = false;
	let active: Promise<void> | undefined;
	const run = () => {
		if (active) return void (pending = true);
		active = projector
			.drainAll()
			.then((applied) => {
				// What was projected may unblock what waited on it — a trigger occurrence queued behind a turn that
				// has now ended is maintenance's to hand on, with no poll left to notice.
				if (wakeBus && applied > 0) wakeBus.wake("maintenance");
			})
			.catch((error) => console.error("projector", error))
			.finally(() => {
				active = undefined;
				if (pending && running) {
					pending = false;
					run();
				}
			}) as Promise<void>;
	};
	if (wakeBus) {
		const off = wakeBus.on("projector", run);
		run();
		return async () => {
			running = false;
			off();
			await active;
		};
	}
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
export async function startLive(config: ProcessConfig, env: Env, host: Host, hooks: Hooks, pulse: Pulse, wakeBus?: WakeBus, noticeDemand?: NoticeDemand): Promise<Role> {
	const metrics = metricsOf(host);
	const live = instrumentPool(pool(config, "foreground"), metrics, "live");
	const secure = config.publicUrl.startsWith("https:");
	const hub = new LiveHub(new LogStore(live), pulse, new AppLiveIdentity(live, secure), new LiveAuthorizer(), noticeDemand ? { onConnectionsChange: (connections) => noticeDemand.set(connections > 0) } : {});
	const endpoint = liveEndpoint(hub, live, { paths: ["/api/ws", "/live"] });
	host.handle((req, res) => {
		if (!(req.url ?? "").startsWith("/snapshot/")) return false;
		void endpoint.snapshot(req, res);
		return true;
	});
	host.upgrade((req, socket, head) => endpoint.upgrade(req, socket, head));
	const projector = new Projector(live, { pulse, source: combineSources(runtimeOutboxSource(live), forgeOutboxSource(live), chatFeedSource(live)) });
	const stopLoop = projectorLoop(projector, config.databaseUrl, hooks.pollMs ?? 500, wakeBus);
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
export async function startRunner(config: ProcessConfig, env: Env, host: Host, hooks: Hooks, local?: { pulse: Pulse; bus: RelayBus }, wakeBus?: WakeBus): Promise<Role> {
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
	const forgePool = !hooks.harnessOptions && env.PIM_FORGE_DATABASE_URL ? new pg.Pool({ connectionString: env.PIM_FORGE_DATABASE_URL, max: 4, idleTimeoutMillis: config.pools.forge.idleTimeoutMs }).on("error", () => {}) : undefined;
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
	const forge = forgePool && objects ? assembleForge(forgePool as never, objects, env, crypto, { deferTeardown: true, ...(wakeBus ? { wakeBus } : {}), ...(config.role === "runner" ? { noCompute: true } : {}), ...(app ? { onApprovalFiled: surfaceForgeApprovals(app) } : {}), outpostTransport: (ownerId, computerId) => relayOutpostTransport(outpostComputer, ownerId, computerId), ...(app ? { outposts: async (actor) => { const bus = await relayBus().catch(() => null); if (bus) app.relay.useBus(bus); return (await app.relay.listOutposts({ kind: "user", ownerId: actor.ownerId as never, role: actor.role === "admin" ? "admin" : "member", sessionId: "coding-destinations" })).map(outpostDestinationInfo); } } : {}) }) : undefined;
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
	const stopNap = host_ && app ? startMemoryNap({ pool: runtimePool, db, app, complete: host_.complete, env, onError: (error) => console.error("memory nap", error) }, wakeBus) : undefined;
	// Commits during a turn also wake the other loops an agent's tool may have given work mid-turn (a delegated
	// task's command, a coding thread started, an approval filed), but at most once a second: a turn commits far
	// oftener than a pass should run.
	let lastCommitWake = 0;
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
		...(hooks.idleUnloadMs !== undefined ? { idleUnloadMs: hooks.idleUnloadMs } : {}),
		// In an `all-in-one` the Runner holds no `LISTEN` connection and claims nothing while idle: work written in
		// this process wakes it, and each commit wakes the projector, as the notifications did across processes.
		...(wakeBus
			? {
					listen: false,
					idleSleep: true,
					onCommit: () => {
						wakeBus.wake("projector");
						const now = Date.now();
						if (now - lastCommitWake >= 1_000) {
							lastCommitWake = now;
							wakeBus.wake("maintenance");
							wakeBus.wake("commands");
							wakeBus.wake("tasks");
							wakeBus.wake("forge");
						}
					},
				}
			: {}),
		onEvent: (e) => {
			if (e.type === "stalled") console.error("runner", `stopped a stalled run in chat ${e.conversationId} of ${e.ownerId}${e.recycled ? " and recycled its partition" : ""}`);
			if (e.type === "fenced") metrics.fencingRejects.inc({ service: "runner", kind: "lease" });
			if (e.type === "released" || e.type === "drained") metrics.ownershipTransfers.inc({ service: "runner", reason: e.type === "drained" ? "drained" : "released" });
			if (wakeBus) {
				// A command taken is the relay's cue to confirm it and sleep; a turn ending is when its tasks settle,
				// its chat is napped, and what waited behind it (a held retry's chat going quiet) is maintenance's.
				if (e.type === "command") {
					wakeBus.wake("commands");
					wakeBus.wake("tasks");
					wakeBus.wake("maintenance");
					wakeBus.wake("nap");
					wakeBus.wake("forge");
					wakeBus.wake("projector");
				}
				if (e.type === "signal") wakeBus.wake("tasks");
				if (e.type === "released" || e.type === "drained") {
					wakeBus.wake("maintenance");
					wakeBus.wake("nap");
				}
			}
		},
		onReport: (error) => console.error("runner", error),
	});
	runnerRef.runner = runner;
	const relay = new CommandRelay({ pool: runtimePool, db, inbox: runner.inbox, directory: runner.directory, holder: holderId, onError: (e) => console.error("relay", e), ...(wakeBus ? { wakeBus } : {}) });
	metrics.leasesHeld.collect(() => metrics.leasesHeld.set(runner.residents.length, { service: "runner" }));
	const settler = app ? startTaskSettler({ pool: runtimePool, db, app, onError: (e) => console.error("task settler", e) }, wakeBus) : undefined;
	// In an `all-in-one`, work handed to the runtime's inbox in this process (by the relay, or by maintenance
	// delivering a forge wake) wakes the Runner instead of its claim poll.
	const offRuntimeWake = wakeBus?.on("runtime", () => runner.wake());
	let started = false;
	let stopped = false;
	let retry: ReturnType<typeof setInterval> | undefined;
	const tryStart = async () => {
		if (started || stopped) return;
		if (!(await runnerMayStart(runtimePool))) return;
		started = true;
		// Started: the retry timer has done its job and goes away at once, in every mode.
		if (retry) clearInterval(retry);
		retry = undefined;
		await runner.start();
		relay.start(hooks.pollMs ?? 100);
	};
	await tryStart().catch((error) => console.error("runner start", error));
	if (!started) retry = setInterval(() => void tryStart().catch((error) => console.error("runner start", error)), 2_000);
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
			if (retry) clearInterval(retry);
			offRuntimeWake?.();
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

export async function startForge(config: ProcessConfig, env: Env, host: Host, hooks: Hooks, bus?: RelayBus, wakeBus?: WakeBus): Promise<Role> {
	const forgePool = instrumentPool(pool(config, "forge"), metricsOf(host), "forge", "forge");
	monitorEventLoop(metricsOf(host), "forge");
	// Coding threads pinned to an outpost run here, through the Relay bus to whoever holds that computer's socket (made on first use, like the Runner's).
	let relayPulse: Promise<NatsPulse> | undefined;
	const outpostComputer: OutpostComputerResolver = async (ownerId, computerId) => {
		const live = bus ?? (config.natsUrl ? natsRelayBus(await (relayPulse ??= NatsPulse.connect(config.natsUrl))) : null);
		return acquireRemote(live, ownerId, "coding workspace", { computerId });
	};
	const parts = assembleForge(forgePool as never, objectsOf(config, env), env, keyringFromProcessEnv(env), { outpostTransport: (ownerId, computerId) => relayOutpostTransport(outpostComputer, ownerId, computerId), ...(wakeBus ? { wakeBus } : {}) });
	host.readiness(async () => (await forgePool.query("SELECT 1"), true));
	// The runner has no route to the coding sandbox, so `pim_diagnostics` asks Forge (behind the host's ingress secret) how it is.
	host.handle(sandboxDiagnosticsHandler(env));
	const internalForge = internalForgeCodingHandler(parts);
	host.handle(async (req, res) => {
		// In an `all-in-one`, a mutating internal request (diffs and test runs a split Runner asks Forge for) wakes
		// the loops whose threads it may have moved, when it finishes.
		if (wakeBus && req.method && req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") res.on("finish", () => wakeWrites(wakeBus));
		return internalForge(req, res);
	});
	const stop = await startForgeLoops(parts, { databaseUrl: config.databaseUrl, pollMs: hooks.pollMs, ...(wakeBus ? { wakeBus } : {}) });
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
export async function startMaintenance(config: ProcessConfig, env: Env, host: Host, hooks: Hooks, wakeBus?: WakeBus): Promise<Role> {
	const maint = instrumentPool(pool(config, "maintenance"), metricsOf(host), "maintenance", "maintenance");
	monitorEventLoop(metricsOf(host), "maintenance");
	const objects = objectsOf(config, env);
	const parts = assembleForge(maint as never, objects, env, keyringFromProcessEnv(env), { ...(wakeBus ? { wakeBus } : {}) });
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
	// With a wake bus every pass is an event (a wake, or the deadline it armed), so the throttles that spread work
	// across polls fall away: each block runs in the pass, and the next deadline is computed from what is due.
	const everyPass = wakeBus !== undefined;
	/** One pass over everything maintenance owes, in the same order as the poll had it. Returns whether it did any work. */
	const pass = async (): Promise<boolean> => {
		let did = false;
		let admitted = 0;
		// Whether a newer image is published on this instance's channel: a look at the registry is due a few times a day (`update-check.ts`), and this asks whether one is due every ten minutes.
		if (everyPass || Date.now() - lastUpdateCheck > 600_000) {
			lastUpdateCheck = Date.now();
			if (await checkForUpdate(app, env).catch((e) => (console.error("update check", e), null))) did = true;
		}
		// Watches' subscriptions are matched to the triggers and grants that are running out are asked for again (`watches.ts`), every fifteen seconds.
		if (keys && (everyPass || Date.now() - lastRenewal > 15_000)) {
			lastRenewal = Date.now();
			const watching = { app: new App(app, objects, { crypto: keys }), crypto: keys, transport: { fetch, allowPrivate: env.PIM_CONNECTOR_ALLOW_PRIVATE === "1", check: publicUrl }, publicUrl: env.PIM_PUBLIC_URL, now: Date.now };
			// The subscriptions match the triggers first (a deleted or paused watch is unsubscribed, a new one subscribed), then the grants that are running out are renewed.
			if ((await reconcileWatches(watching, maint).catch((e) => (console.error("watch reconcile", e), 0))) > 0) did = true;
			if ((await renewDue(watching, maint).catch((e) => (console.error("watch renewal", e), 0))) > 0) did = true;
		}
		admitted += await sweepApprovals(sweeper, maint).catch((e) => (console.error("approval sweep", e), 0));
		// A chat held on a subscription's usage limit tries again when the limit resets.
		admitted += await sweepHeldRetries(sweeper, maint).catch((e) => (console.error("held retry sweep", e), 0));
		// Schedules and time triggers fire from here: a schedule's due time is looked up every pass, the triggers' every few seconds.
		admitted += await tickSchedules(sweeper).catch((e) => (console.error("schedule sweep", e), 0));
		if (everyPass || Date.now() - lastTriggers > 5_000) {
			lastTriggers = Date.now();
			admitted += await tickTriggers(sweeper, maint).catch((e) => (console.error("trigger sweep", e), 0));
		}
		if (everyPass || Date.now() - lastTrim > 60_000) {
			lastTrim = Date.now();
			if ((await sweepErasures(sweeper, maint, objects, 5, grants ? (owner) => grants.revokeAll(owner) : undefined).catch((e) => (console.error("erasure sweep", e), []))).length > 0) did = true;
			if ((await trimForgeOutbox(maint).catch((e) => (console.error("outbox trim", e), 0))) > 0) did = true;
		}
		const wakes = await deliverForgeWakes({ forge: parts.forge, forgeDb: maint as never, runtime, inbox, reopen: (owner, chat) => sweeper.conversations.reopen(owner, chat), publicUrl: env.PIM_PUBLIC_URL, onUnroutable: (id, why) => console.warn("wake dropped", id, why) });
		const costs = await deliverCosts({ forge: parts.forge, forgeDb: maint as never, usage, onUnroutable: (id, why) => console.warn("cost dropped", id, why) });
		const notified = await notifyPass(sweeper, maint, notifier).catch((e) => (console.error("notifications", e), 0));
		did = did || admitted > 0 || wakes > 0 || costs > 0 || notified > 0;
		if (wakeBus) {
			// What the pass admitted goes through the relay in this process; a forge wake is already in the
			// runtime's inbox, so the Runner is woken directly.
			if (admitted > 0) wakeBus.wake("commands");
			if (wakes > 0) wakeBus.wake("runtime");
			if (did) wakeBus.wake("projector");
		}
		return did;
	};
	/**
	 * The earliest moment pending time-based work is due, as an epoch ms, or null when nothing is scheduled: the next
	 * schedule per owner, each enabled time trigger's next firing (computed from its spec and watermark), a process
	 * trigger's expiry, the next held retry, the next pending approval's expiry, the next watch grant's renewal
	 * deadline, an erasure to retry, the next queued device alert to send, a reply still to be seen committed, and
	 * the next update check at its own multi-hour due time — never a ten-minute ask, which would keep a quiet
	 * deployment's database awake for nothing.
	 */
	const nextDueAt = async (): Promise<number | null> => {
		const now = Date.now();
		const due: number[] = [];
		if (checkEnabled(env)) {
			const release = runningRelease(env);
			if (release.revision !== "unknown" || /^v?\d+\.\d+\.\d+$/.test(release.version)) {
				const record = await readRecord(app).catch(() => null);
				due.push(record ? record.checkedAt + (record.error ? RETRY_AFTER_MS : CHECK_EVERY_MS) : now);
			}
		}
		const client = await maint.connect();
		try {
			await client.query("BEGIN");
			await client.query("SELECT set_config('pim.scope', 'all', true)");
			const scalars = (
				await client.query(
					`SELECT
						(SELECT min(next_at) FROM pim_app.schedule_wakeups) AS schedule_at,
						(SELECT min(resume_at) FROM pim_app.held_retries WHERE done_at IS NULL) AS retry_at,
						(SELECT min(expires_at) FROM pim_app.approvals WHERE state = 'waiting' AND expires_at IS NOT NULL) AS approval_at,
						(SELECT min(renew_before) FROM pim_app.watch_subscriptions WHERE status = 'active' AND renew_before IS NOT NULL) AS renew_at,
						(SELECT min((spec->'source'->>'expiresAt')::bigint) FROM pim_app.triggers WHERE lifecycle = 'enabled' AND source = 'process' AND spec->'source'->>'expiresAt' IS NOT NULL) AS process_at,
						(SELECT min(status_changed_at) + interval '60 seconds' FROM pim_app.accounts WHERE status = 'deleting') AS erasure_at,
						(SELECT min(send_after) FROM pim_app.push_queue WHERE state = 'pending') AS push_at,
						(SELECT min(response_at) + interval '2 minutes' FROM pim_app.conversations WHERE response_at > now() - ($1 || ' milliseconds')::interval AND (notified_response_at IS NULL OR notified_response_at < response_at) AND deleted_at IS NULL AND kind NOT IN ('task', 'review') AND archived_at IS NULL) AS reply_at`,
					[String(LOOKBACK_MS)],
				)
			).rows[0] as Record<string, unknown>;
			const at = (v: unknown) => {
				const ms = v instanceof Date ? v.getTime() : typeof v === "string" || typeof v === "number" ? Number(v) : NaN;
				if (Number.isFinite(ms)) due.push(ms);
			};
			at(scalars.schedule_at);
			at(scalars.retry_at);
			at(scalars.approval_at);
			if (scalars.renew_at instanceof Date) due.push(scalars.renew_at.getTime() - RENEW_MARGIN_MS);
			at(scalars.process_at);
			at(scalars.erasure_at);
			// A queued device alert is due at its `send_after` (a reply's delay, a retry's backoff); a reply whose
			// committed text the pass has not seen yet is looked for again two minutes after it responded.
			at(scalars.push_at);
			at(scalars.reply_at);
			const timed = (await client.query("SELECT spec, watermark, enabled_at FROM pim_app.triggers WHERE lifecycle = 'enabled' AND source = 'time'")).rows as { spec: TriggerSpec; watermark: number | null; enabled_at: Date | null }[];
			for (const t of timed) {
				try {
					if (t.spec.source.kind !== "time") continue;
					const pick = selectDueFiring(t.spec.source, { now, after: Number(t.watermark ?? t.enabled_at?.getTime() ?? now) });
					if (pick.next !== null) due.push(pick.next);
				} catch {
					// A spec the scheduler cannot read is the tick's problem at its next pass, not a deadline's.
				}
			}
			await client.query("COMMIT");
		} finally {
			client.release();
		}
		return due.length ? Math.min(...due) : null;
	};
	let running = true;
	let active: Promise<void> | undefined;
	if (!wakeBus) {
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
	// Exact-deadline scheduling: one pass at startup, passes while a pass still finds work, then a single timer for
	// the earliest due moment — or no timer at all when nothing is scheduled, until a wake says a write landed.
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let again = false;
	const loop = (): Promise<void> => {
		if (active) {
			again = true;
			return active;
		}
		active = (async () => {
			try {
				let did = false;
				let iterations = 0;
				do {
					again = false;
					did = await pass().catch((e) => (console.error("maintenance", e), false));
					iterations++;
				} while ((did || again) && running && iterations < 100);
				if (!running) return;
				const due = await nextDueAt().catch((e) => (console.error("maintenance deadline", e), Date.now()));
				if (!running || due === null) return;
				const delay = Math.min(2_147_483_647, Math.max(due - Date.now(), 1_000));
				deadline = setTimeout(() => void loop(), delay);
				deadline.unref?.();
			} finally {
				active = undefined;
				if (again && running) {
					if (deadline) clearTimeout(deadline);
					deadline = undefined;
					void loop();
				}
			}
		})();
		return active;
	};
	const offWake = wakeBus.on("maintenance", () => {
		if (deadline) clearTimeout(deadline);
		deadline = undefined;
		void loop();
	});
	void loop();
	host.readiness(async () => (await maint.query("SELECT 1"), running));
	return {
		name: "maintenance",
		async close() {
			running = false;
			offWake();
			if (deadline) clearTimeout(deadline);
			await active;
			await app.end();
			await maint.end();
		},
	};
}

export { NatsPulse };
