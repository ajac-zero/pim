/**
 * Forge assembled from the process configuration, as far as the deployment configures it:
 *
 * - an OpenShell gateway (`PIM_OPENSHELL_GATEWAY`, see `./openshell.ts`; or pim-coding-box, `PIM_CODING_BOX_URL`, see `./coding-provider.ts`) gives it a `ComputeProvider`, which runs the `pi` and vendor-CLI turns; without one a sandbox harness answers 503 and `amp` orbs still run;
 * - the person's harness logins and Amp key live in the vault, sealed under the deployment's keys (`PIM_KEK_*`), so Amp and the vendor CLIs need them;
 * - a git host: the GitHub App (`PIM_GITHUB_APP_ID`, `PIM_GITHUB_APP_PRIVATE_KEY` or `PIM_GITHUB_PRIVATE_KEY`) and/or Gitea (`PIM_GITEA_BASE_URL`, `PIM_GITEA_CLIENT_ID`, `PIM_GITEA_CLIENT_SECRET`), reached through `ProviderGitHost`; without one a thread can't be pushed or merged;
 * - Amp's origin is `PIM_AMP_BASE_URL` (https://ampcode.com).
 *
 * `startForgeLoops` runs what keeps threads moving. `forgeHttp` is Forge's HTTP surface for the Gate.
 */
import { type CatalogDb, ownerCatalog } from "./agent-host.ts";
import type { ChatGPTRunnerOptions } from "./chatgpt-auth.ts";
import type { KeyringCrypto } from "@pim/app/crypto";
import { type PageApproval, webCodingShapes } from "./routes/coding.ts";
import { randomBytes } from "node:crypto";
import { GiteaNotConnectedError } from "@pim/coding/git-broker/gitea-connection";
import { githubAppConfig, githubAppStatus, giteaConfig, GITEA_INSTANCE_ID } from "@pim/coding/git-broker/config";
import { GitHubApp } from "@pim/coding/git-broker/github-app";
import { GitHubProvider } from "@pim/coding/git-broker/github-provider";
import { GiteaProvider } from "@pim/coding/git-broker/gitea-provider";
import { ProviderRegistry, type GitProvider } from "@pim/coding/git-broker/provider";
import { antigravity } from "@pim/coding/harness/antigravity";
import { claudeCode } from "@pim/coding/harness/claude-code";
import { codex } from "@pim/coding/harness/codex";
import { muse } from "@pim/coding/harness/muse";
import { mistralVibe } from "@pim/coding/harness/vibe";
import { OutpostWorkspaceProvider, type OutpostTransport } from "@pim/coding/workspace/outpost";
import type { WorkspaceProvider } from "@pim/coding/workspace/types";
import { ForgeError } from "@pim/forge/errors";
import { outpostProviderId, parseOutpostProviderId } from "./outpost-coding.ts";
import type { EnvelopeCrypto, ObjectStore } from "@pim/contracts/platform";
import { type ApprovalFiled, Authz } from "@pim/forge/authz";
import { ampAttachmentFetcher, ampOrbClients } from "@pim/forge/amp-adapter";
import { CliTurnPort } from "@pim/forge/cli-port";
import { RoutingComputeProvider, type ComputeProvider } from "@pim/forge/compute";
import { type Db as ForgeDb, type Queryable, scopedDb, tx } from "@pim/forge/db";
import { CapabilityUnavailableError } from "@pim/forge/errors";
import { Forge } from "@pim/forge/forge";
import { GiteaConnection } from "@pim/forge/gitea";
import { resolveAutosaveRestore } from "@pim/forge/checkpoint";
import { prepareCheckout, refreshGitCredentials } from "@pim/forge/git-checkout";
import type { Authenticate, Handler } from "@pim/forge/http/common";
import { gitBroker, type GitUpstream } from "@pim/forge/http/git-broker";
import { modelGateway } from "@pim/forge/http/gateway";
import { compose } from "@pim/forge/http/index";
import { codingRest } from "@pim/forge/http/rest";
import { codingGitea, codingVault } from "@pim/forge/http/vault";
import { HarnessLogins } from "@pim/forge/login-flows";
import { clearHarnessQuota, loadHarnessQuotas } from "@pim/forge/quotas";
import { HarnessQuotaRefresh } from "@pim/forge/quota-refresh";
import { PiTurnPort, type PiPortDeps } from "@pim/forge/pi-port";
import type { GitHost, TurnPort } from "@pim/forge/ports";
import { ProviderGitHost, providerUpstream } from "@pim/forge/provider-git";
import { ForgeScheduler, loginKey } from "@pim/forge/scheduler";
import { StallSupervisor } from "@pim/forge/stall";
import { ForgeStore } from "@pim/forge/store";
import { Credentials } from "@pim/forge/tokens";
import { ForgeVault } from "@pim/forge/vault";
import { WorkspaceAgentComputeProvider } from "@pim/forge/workspace-agent";
import { ForgeWorker } from "@pim/forge/worker";
import type { Harness } from "@pim/forge/harnesses";
import type { WakeBus } from "./wake-bus.ts";
import { codingIdleGraceMs, codingWorkspaceProvider } from "./coding-provider.ts";
import { harnessEgress, workspaceEgress } from "./openshell.ts";
import pg from "pg";

type Env = Record<string, string | undefined>;

const unavailable = (what: string) => new Proxy({}, { get: (_t, name) => () => Promise.reject(new CapabilityUnavailableError("git host", `no git host is configured (${what}: ${String(name)})`)) }) as never;

/** What a test replaces: the parts that reach outside Pim and have no local stand-in over the network. Set before the roles start. */
export type ForgeOverrides = Partial<{
	compute: ComputeProvider | null;
	/** The OpenShell gateway's workspaces, where a harness sign-in runs; null without a gateway. */
	workspaces: WorkspaceProvider | null;
	git: GitHost;
	gitUpstream: GitUpstream;
	models: PiPortDeps["models"];
	/** Where a person's ChatGPT plan is called and refreshed, when not OpenAI's own (a proxy; tests). */
	chatgpt: ChatGPTRunnerOptions;
	fetch: typeof fetch;
	clock: () => number;
}>;
let overrides: ForgeOverrides = {};
/** Installs overrides for the roles started after this call; returns the function that removes them. */
export function useForgeOverrides(o: ForgeOverrides): () => void {
	overrides = o;
	return () => void (overrides = {});
}

export type ForgeParts = {
	forge: Forge;
	store: ForgeStore;
	authz: Authz;
	scheduler: ForgeScheduler;
	credentials: Credentials;
	db: ForgeDb;
	worker: ForgeWorker;
	stalls: StallSupervisor;
	compute: ComputeProvider | null;
	/** The deployment backend's provider id (the routing compute's own id when there is none), for the pool a deployment without pools gets. */
	defaultProvider: string | null;
	/** The workspace provider for one outpost destination, where this process can reach outposts; null everywhere else. */
	outpostWorkspaceFor: ((ownerId: string, computerId: string) => WorkspaceProvider | null) | null;
	/** The actor's paired outposts for the destinations picker, where the Gate supplies them. */
	outposts: ((actor: { ownerId: string; role: string }) => Promise<import("@pim/forge/http/rest").OutpostDestinationInfo[]>) | null;
	/** The pi models a person's coding threads may run on: their own catalog. */
	models: PiPortDeps["models"];
	/** The OpenShell gateway's workspaces, where a harness sign-in runs; null without a gateway. */
	workspaces: WorkspaceProvider | null;
	git: GitHost;
	gitUpstream: GitUpstream;
	gitea: GiteaConnection | null;
	vault: ForgeVault | null;
	/** Whether people can run Amp threads here: the deployment holds the keys that seal a person's Amp key. */
	ampConfigured: boolean;
	env: Env;
};

/**
 * The pi models a coding thread may use: the person's own, as their chats have them (their providers, their ChatGPT plan for `openai`, what the admin shared, the deployment's
 * gateway), read through the definer functions Forge's role may call (migration 0701); `PIM_CODING_DEFAULT_MODEL` (`provider/model`) is what a thread that names none runs on.
 */
export function ownerModels(db: ForgeDb, crypto: EnvelopeCrypto | undefined, env: Env): PiPortDeps["models"] {
	const transaction = <T>(ownerId: string, body: (client: Queryable) => Promise<T>) => tx(db, async (q) => (await q.query("SELECT set_config('pim.owner_id', $1, true)", [ownerId]), body(q)));
	const catalog = { read: (ownerId: string, text: string, values: unknown[] = []) => transaction(ownerId, (q) => q.query(text, values)), transaction } as CatalogDb;
	return async (thread) => (await ownerCatalog({ db: catalog, crypto: crypto as KeyringCrypto | undefined, env, chatgpt: overrides.chatgpt }, thread.ownerId)).models;
}

/** The model the person chose for their agents in Settings (`pim_app.runner_model`, migration 0719), as a catalog id; none when they chose none. */
export function ownerChosenModel(db: ForgeDb): NonNullable<PiPortDeps["preferred"]> {
	return async (thread) => {
		const chosen = await tx(db, async (q) => (await q.query("SELECT set_config('pim.owner_id', $1, true)", [thread.ownerId]), (await q.query("SELECT pim_app.runner_model($1) AS m", [thread.ownerId])).rows[0]?.m as { provider?: unknown; id?: unknown; modelId?: unknown } | null | undefined));
		const id = chosen?.id ?? chosen?.modelId;
		return typeof chosen?.provider === "string" && typeof id === "string" ? [{ provider: chosen.provider.replace(/^own:/, ""), modelId: id }] : [];
	};
}

export function assembleForge(db: ForgeDb, objects: ObjectStore, env: Env, crypto?: EnvelopeCrypto, opts: { scoped?: boolean; /** Whether this deployment can run Amp, for a process that holds no vault of its own (the Runner, which only starts threads). Default: this process has a vault. */ ampConfigured?: boolean; /** True for a process that is not given the compute backend's credentials (the Runner): its archives leave the sandbox to the forge role's sweep. */ deferTeardown?: boolean; /** True for the Runner of a split-role deployment, which has no route to the sandbox: it builds no compute client (`workspaces` is null) and reads diffs and runs tests through Forge. A test's `overrides.workspaces` still wins. */ noCompute?: boolean; /** Where a person answers what Forge asks them to approve. */ onApprovalFiled?: (filed: ApprovalFiled) => Promise<void>; /** How this process reaches a paired outpost's coding transport, by its owner and computer id; absent where it has no route (the Runner of a split deployment). */ outpostTransport?: (ownerId: string, computerId: string) => OutpostTransport; /** The actor's paired outposts for the destinations picker, live from the process that holds their sockets (the Gate). */ outposts?: (actor: { ownerId: string; role: string }) => Promise<import("@pim/forge/http/rest").OutpostDestinationInfo[]>; /** The process's wake bus (`all-in-one`): a cancel, archive or interrupting steer made through this Forge wakes the worker running the thread at once, as the `pim_forge_cancel` notification does across processes. */ wakeBus?: WakeBus } = {}): ForgeParts {
	const store = new ForgeStore(db);
	const authz = new Authz(db, opts.onApprovalFiled);
	const clock = overrides.clock ?? Date.now;
	const workspaces: WorkspaceProvider | null = overrides.workspaces !== undefined ? overrides.workspaces : opts.noCompute ? null : codingWorkspaceProvider(env);
	const scheduler = new ForgeScheduler(db, store, clock, codingIdleGraceMs(env, workspaces));
	// Without a configured signing key a process signs with its own, so the broker tokens it issues die with it: fine for a trial, set one in a deployment.
	const credentials = new Credentials(db, env.PIM_CODING_SIGNING_KEY ?? randomBytes(32).toString("base64url"), clock, opts.scoped ?? false);
	const publicUrl = env.PIM_PUBLIC_URL ?? "";
	// Where a workspace reaches the git broker: Pim's public address, or `PIM_CODING_BROKER_URL` where that isn't reachable from a workspace (a Compose stack with no public HTTPS address: `host.openshell.internal:<port>` of the published front door).
	const brokerUrl = env.PIM_CODING_BROKER_URL || publicUrl;

	const defaultCompute: ComputeProvider | null =
		overrides.compute !== undefined
			? overrides.compute
			: workspaces
				? new WorkspaceAgentComputeProvider(workspaces, { ...(env.PIM_CODING_IMAGE ? { image: env.PIM_CODING_IMAGE } : {}), egressAllow: workspaceEgress(brokerUrl, env.PIM_CODING_EGRESS) })
				: null;
	// A thread pinned to an outpost is made on that outpost's provider, whose id carries the destination; every later step routes by the handle that provider made.
	const outpostWorkspaceFor = opts.outpostTransport ? (ownerId: string, computerId: string): WorkspaceProvider | null => new OutpostWorkspaceProvider({ transport: opts.outpostTransport!(ownerId, computerId), id: outpostProviderId(ownerId, computerId) }) : null;
	const outpostFactory = opts.outpostTransport
		? (providerId: string): ComputeProvider | null => {
				const destination = parseOutpostProviderId(providerId);
				return destination ? new WorkspaceAgentComputeProvider(new OutpostWorkspaceProvider({ transport: opts.outpostTransport!(destination.ownerId, destination.computerId), id: providerId })) : null;
			}
		: undefined;
	const routing = overrides.compute !== undefined ? null : new RoutingComputeProvider(defaultCompute ? [defaultCompute] : [], outpostFactory);
	const compute: ComputeProvider | null = overrides.compute !== undefined ? overrides.compute : defaultCompute || outpostFactory ? routing : null;

	const vault = crypto ? new ForgeVault(db, crypto) : null;

	// The git host: the GitHub App (public repositories are read without it) and Gitea once its OAuth application is set up.
	const aliased = { ...env, PIM_GITHUB_APP_PRIVATE_KEY: env.PIM_GITHUB_APP_PRIVATE_KEY ?? env.PIM_GITHUB_PRIVATE_KEY };
	const appStatus = githubAppStatus(aliased);
	// A half-set App (an ID without a usable key, or the reverse) must not fail silently into
	// anonymous-only reads, where every private clone fails at the host instead: say which
	// variable is wrong (never its value) once, at startup.
	if (!appStatus.configured && appStatus.problem) console.warn(JSON.stringify({ event: "pim.forge.github_app_not_configured", problem: appStatus.problem }));
	const providers: GitProvider[] = [new GitHubProvider(appStatus.configured ? new GitHubApp(githubAppConfig(aliased)) : null)];
	const giteaOauth = giteaConfig(env);
	const gitea = crypto && giteaOauth && publicUrl ? new GiteaConnection(db, crypto, { ...giteaOauth, redirectUri: `${publicUrl.replace(/\/$/, "")}/api/coding/gitea/callback` }) : null;
	if (gitea && giteaOauth) {
		const viaForge = { accessToken: async () => (await gitea.accessToken()) ?? Promise.reject(new GiteaNotConnectedError("not_connected")) };
		providers.push(new GiteaProvider({ id: GITEA_INSTANCE_ID, kind: "gitea", baseUrl: giteaOauth.baseUrl, label: "Gitea" }, viaForge as never));
	}
	const registry = new ProviderRegistry(providers);
	const hostConfigured = appStatus.configured || gitea !== null;
	const providerDeps = { registry, ...(compute ? { compute } : {}) };
	const git: GitHost = overrides.git ?? (hostConfigured ? new ProviderGitHost(providerDeps) : unavailable("configure the GitHub App or Gitea"));
	const gitUpstream: GitUpstream = overrides.gitUpstream ?? providerUpstream(providerDeps);

	// Turns: pi on pi-durable and PostgreSQL, and the five vendor CLIs, in the sandbox OpenShell makes. Amp needs no sandbox, only the person's key.
	const turns: Partial<Record<Harness, TurnPort>> = {};
	const models = overrides.models ?? ownerModels(db, crypto, env);
	if (compute) {
		// What a thread that names no model runs on: the person's own choice (Settings), then the deployment's coding default, then its default for every agent, then Claude; and when the person cannot run any of those, the best model they can.
		const [provider, ...rest] = (env.PIM_CODING_DEFAULT_MODEL || env.PIM_DEFAULT_MODEL || "anthropic/claude-sonnet-5").split("/");
		turns.pi = new PiTurnPort({ store, compute, models, preferred: ownerChosenModel(db), defaultModel: { provider: provider!, modelId: rest.join("/") } });
		if (vault) for (const cli of [claudeCode, codex, antigravity, muse, mistralVibe]) turns[cli.id as Harness] = new CliTurnPort({ cli, compute, store, scheduler, vault });
	}
	const wiring = vault ? { db, vault, baseUrl: env.PIM_AMP_BASE_URL ?? "https://ampcode.com", ...(overrides.fetch ? { fetch: overrides.fetch } : {}) } : null;
	const worker = new ForgeWorker({
		store,
		scheduler,
		turns,
		compute,
		// Provisioning follows the thread's persisted placement: its pinned outpost, or the deployment backend, never the other.
		computeForThread: (t) => {
			if (t.placement?.computerId) {
				const pinned = routing?.resolve(outpostProviderId(t.ownerId, String(t.placement.computerId)));
				if (!pinned) throw new ForgeError("invalid", "This thread is pinned to an outpost this process cannot reach; refusing to run it elsewhere");
				return pinned;
			}
			if (!defaultCompute) throw new ForgeError("invalid", "This deployment has no coding backend for this thread");
			return defaultCompute;
		},
		computeForHandle: (h) => routing?.resolve(h.provider) ?? null,
		orbs: wiring ? ampOrbClients(wiring) : () => null,
		git,
		objects: objects as never,
		...(wiring ? { attachments: ampAttachmentFetcher(wiring), ampBaseUrl: wiring.baseUrl } : {}),
		defaultPool: env.PIM_CODING_DEFAULT_POOL ?? "default",
		...(env.PIM_CODING_IMAGE ? { image: env.PIM_CODING_IMAGE } : {}),
		clock,
		...(env.PIM_FORGE_ORB_POLL_MS ? { orbPollMs: Number(env.PIM_FORGE_ORB_POLL_MS) } : {}),
		...(env.PIM_FORGE_LEASE_MS ? { leaseMs: Number(env.PIM_FORGE_LEASE_MS) } : {}),
		computeSpec: (t) => ({ repo: { url: `${brokerUrl.replace(/\/$/, "")}/api/coding/git/${t.repo}.git`, ref: t.ref ?? "HEAD", branch: t.branch ?? "" }, egressAllow: harnessEgress(t.harness) }),
		// A sandbox that exists gets a fresh host-authorized git grant before every turn, periodically during long turns, and before autopush; a pushed branch outlives the sandbox unless `PIM_CODING_AUTOPUSH=0`.
		refreshCredentials: compute ? async (thread, handle) => void (await refreshGitCredentials({ compute, credentials, publicUrl: brokerUrl }, thread, handle)) : undefined,
		autopush: env.PIM_CODING_AUTOPUSH !== "0",
		prepareWorkspace: compute
			? async (thread, handle) => {
					await prepareCheckout({ compute, credentials, publicUrl: brokerUrl }, thread, handle, () => resolveAutosaveRestore(db, objects as never, thread));
				}
			: undefined,
	});
	const ampConfigured = opts.ampConfigured ?? vault !== null;
	const forge = new Forge({ db, store, authz, scheduler, credentials, git, objects: objects as never, orbs: wiring ? ampOrbClients(wiring) : () => null, compute, ampConfigured, promoteOnRelease: !opts.scoped, ...(opts.deferTeardown ? { deferTeardown: true } : {}), ...(opts.outposts ? { outposts: opts.outposts } : {}), ...(opts.wakeBus ? { onCancel: (threadId: string) => opts.wakeBus!.wake("forge_cancel", { threadId }) } : {}) });
	return { forge, store, authz, scheduler, credentials, db, worker, stalls: new StallSupervisor(db, store, clock), compute, defaultProvider: defaultCompute?.id ?? null, outpostWorkspaceFor, outposts: opts.outposts ?? null, models, workspaces, git, gitUpstream, gitea, vault, ampConfigured, env };
}

/** Forge's HTTP surface for the Gate, whose database role is subject to row-level security: each request runs under its owner's scope. The git broker and the Gitea connection are mounted when there is a git host for them. */
export function forgeHttp(parts: ForgeParts, o: { authenticate: Authenticate; crypto: EnvelopeCrypto; pageApproval: PageApproval }): Handler {
	const { db } = parts;
	const scope = (owner: string) => new ForgeStore(scopedDb(db, owner));
	const gatewayKeys: Record<string, string | undefined> = { anthropic: parts.env.PIM_CODING_ANTHROPIC_API_KEY, openai: parts.env.PIM_CODING_OPENAI_API_KEY };
	const vault = (owner: string) => new ForgeVault(scopedDb(db, owner), o.crypto);
	// A sign-in or a key makes the person's threads that waited for it go on, under their own scope.
	const resume = async (owner: string, harness: string) => void (await parts.forge.scopedTo(owner).resumeAfterLogin(owner, harness));
	// Harness sign-ins run in a short-lived sandbox, so they are offered where there is a gateway.
	const login = new HarnessLogins({
		provider: parts.workspaces,
		...(parts.outpostWorkspaceFor ? { providerFor: (ownerId: string, computerId: string) => parts.outpostWorkspaceFor!(ownerId, computerId) } : {}),
		image: parts.env.PIM_CODING_IMAGE ?? "pim-workspace:local",
		vault,
		onConnected: resume,
		// The sign-in's sandbox counts against the person's compute quota like a thread's workspace.
		compute: { begin: async (owner, harness, provider) => (await parts.scheduler.beginSandbox(owner, loginKey(owner, harness), provider, { maxMinutes: 20 })).wallClockMin, end: (owner, harness) => parts.scheduler.endSandbox(loginKey(owner, harness)) },
	});
	// A quota reading runs in a short-lived sandbox like a sign-in, and replaces the cached one the vault reports.
	const quotaRefresh = new HarnessQuotaRefresh({
		provider: parts.workspaces,
		...(parts.outpostWorkspaceFor ? { providerFor: (ownerId: string, computerId: string) => parts.outpostWorkspaceFor!(ownerId, computerId) } : {}),
		image: parts.env.PIM_CODING_IMAGE ?? "pim-workspace:local",
		vault,
		db,
	});
	const inner = compose(
		codingRest({ forge: parts.forge, scheduler: parts.scheduler, store: parts.store, db, authenticate: o.authenticate, scoped: true, ...(parts.outposts ? { outposts: parts.outposts } : {}) }),
		codingVault({
			vault,
			authenticate: o.authenticate,
			login,
			quotaRefresh,
			quotas: (ownerId) => loadHarnessQuotas(scopedDb(db, ownerId), ownerId),
			clearQuota: (ownerId, harness) => clearHarnessQuota(scopedDb(db, ownerId), ownerId, harness),
			connected: resume,
		}),
		gitBroker({ credentials: parts.credentials, store: parts.store, scope, git: parts.git, upstream: parts.gitUpstream }),
		codingGitea({ gitea: parts.gitea, authenticate: o.authenticate }),
		gatewayKeys.anthropic || gatewayKeys.openai ? modelGateway({ credentials: parts.credentials, store: parts.store, scope, key: async (_thread, family) => (gatewayKeys[family] ? { apiKey: gatewayKeys[family]! } : null) }) : null,
	);
	// The web app reads threads in v1's shapes.
	return webCodingShapes({ forge: parts.forge, authenticate: o.authenticate, inner, pageApproval: o.pageApproval });
}

export type ForgeLoopOptions = {
	databaseUrl: string;
	pollMs?: number;
	stallMs?: number;
	onError?: (what: string, error: unknown) => void;
	/**
	 * The process's wake bus (`all-in-one`): while it is given, no `LISTEN` connection is held — wakes on the bus
	 * replace the notifications — and the poll and stall timers run only while threads are active, queued, running
	 * or unreaped; once none are, both stop until a wake. Without it the loops poll and listen as before.
	 */
	wakeBus?: WakeBus;
};

/**
 * What keeps coding threads moving: the worker's sweep (a poll, and a wake the moment `pg_notify('pim_forge_work')` says there is input), the scheduler's queue deadlines and promotions,
 * the idle-slot release (a sandbox idle for two minutes is bundled, deleted and its slot freed) and the two-stage stall supervision. Returns the function that stops them.
 */
export async function startForgeLoops(parts: ForgeParts, o: ForgeLoopOptions): Promise<() => Promise<void>> {
	const fail = o.onError ?? ((what, error) => console.error(JSON.stringify({ event: "pim.forge.loop_failed", what, error: String((error as Error)?.message ?? error).slice(0, 300) })));
	// A deployment with a gateway and no pool yet gets one, so a first thread can start.
	if (parts.defaultProvider && !(await parts.db.query("select 1 from pim_forge.forge_pools limit 1")).rows.length) await parts.scheduler.upsertPool({ poolId: parts.env.PIM_CODING_DEFAULT_POOL ?? "default", provider: parts.defaultProvider, size: Number(parts.env.PIM_CODING_POOL_SIZE ?? 10) });
	let stopped = false;
	let pending = false;
	let active: Promise<void> | undefined;
	// With a wake bus, whether any thread still needs a step, a reap or a stall check: active, queued and running
	// threads, threads with input waiting (due now or held for a retry), orb threads still being polled, workspaces
	// retained or slots idle past their grace that the reap has not finished, and archived threads awaiting teardown.
	// A failure to ask counts as busy, so the loops fall back to their cadence rather than sleeping on a lost read.
	const forgeBusy = async (): Promise<boolean> =>
		o.wakeBus === undefined ||
		(await parts.db
			.query<{ busy: boolean }>(
				`select exists (
					select 1 from pim_forge.forge_threads t where
						t.state in ('provisioning', 'queued', 'running', 'waiting_input')
						or (t.state in ('idle', 'queued', 'waiting_input', 'failed') and exists (select 1 from pim_forge.forge_inbox i where i.thread_id = t.thread_id and i.status in ('pending', 'sending', 'uncertain')))
						or (t.state = 'archived' and t.workspace_ref is not null and t.compute_torn_down_at is null and (t.provisioning ->> 'discardUnsaved' = 'true' or (t.teardown_state = 'destroying' and t.destroy_intent is not null)))
						or t.teardown_state in ('destroying', 'quiescing')
						or (t.workspace_ref is not null and t.compute_torn_down_at is null and (t.provisioning ->> 'retainedSince') is not null and t.state in ('idle', 'failed', 'waiting_input'))
						or (t.harness = 'amp' and t.orb is not null and t.state in ('running', 'waiting_input', 'idle'))
				) or exists (select 1 from pim_forge.forge_slots where idle_since is not null)
				or exists (select 1 from pim_forge.forge_compute_usage u join pim_forge.forge_slots s on s.thread_id = u.thread_id where u.ended_at is null and u.cap_at is not null and u.cap_at <= now()) as busy`,
			)
			.then((r) => r.rows[0]?.busy ?? true)
			.catch((e) => (fail("busy", e), true)));
	let poll: ReturnType<typeof setInterval> | undefined;
	let stalls: ReturnType<typeof setInterval> | undefined;
	const clearTimers = () => {
		if (poll) clearInterval(poll);
		if (stalls) clearInterval(stalls);
		poll = undefined;
		stalls = undefined;
	};
	const armTimers = () => {
		if (poll || stalls || stopped) return;
		poll = setInterval(tick, o.pollMs ?? 1000);
		stalls = setInterval(async () => {
			const ids = (await parts.db.query<{ thread_id: string }>("select thread_id from pim_forge.forge_threads where state = 'running'").catch(() => ({ rows: [] }))).rows;
			for (const { thread_id } of ids) await parts.stalls.check(thread_id).catch((e) => fail("stall", e));
		}, o.stallMs ?? 15_000);
	};
	const tick = () => {
		if (stopped) return;
		if (active) return void (pending = true);
		active = (async () => {
			let worked = 0;
			do {
				pending = false;
				worked += (await parts.scheduler.sweep().catch((e) => (fail("scheduler", e), []))).length;
				worked += (await parts.worker.reap((id) => parts.forge.autosave(id)).catch((e) => (fail("reap", e), []))).length;
				worked += (await parts.worker.reapArchived().catch((e) => (fail("reap_archived", e), []))).length;
				worked += await parts.worker.dispatch().catch((e) => (fail("worker", e), 0));
			} while (pending && !stopped);
			if (stopped) return;
			if (o.wakeBus) {
				// What the tick stepped is projected, and its wakes and costs are maintenance's to deliver.
				if (worked > 0) {
					o.wakeBus.wake("projector");
					o.wakeBus.wake("maintenance");
				}
				// Idle-quiet: with nothing the loops still owe a step, both timers stop and only a wake restarts them.
				if (await forgeBusy()) armTimers();
				else clearTimers();
			}
		})().finally(() => (active = undefined));
	};
	if (!o.wakeBus) {
		const listener = new pg.Client({ connectionString: o.databaseUrl });
		listener.on("error", (e) => fail("listen", e));
		// An abort, an archive or an interrupting steer is made in another process: a worker running that thread's turn looks at it at once.
		listener.on("notification", (m) => (m.channel === "pim_forge_cancel" ? parts.worker.cancel(m.payload ?? "") : tick()));
		await listener.connect();
		await listener.query("LISTEN pim_forge_work");
		await listener.query("LISTEN pim_forge_cancel");
		poll = setInterval(tick, o.pollMs ?? 1000);
		stalls = setInterval(async () => {
			const ids = (await parts.db.query<{ thread_id: string }>("select thread_id from pim_forge.forge_threads where state = 'running'").catch(() => ({ rows: [] }))).rows;
			for (const { thread_id } of ids) await parts.stalls.check(thread_id).catch((e) => fail("stall", e));
		}, o.stallMs ?? 15_000);
		tick();
		return async () => {
			stopped = true;
			clearTimers();
			await listener.end().catch(() => {});
			await active;
			await parts.worker.drain();
		};
	}
	const offForge = o.wakeBus.on("forge", () => tick());
	const offCancel = o.wakeBus.on("forge_cancel", ({ threadId }) => {
		parts.worker.cancel(threadId);
		tick();
	});
	tick();
	return async () => {
		stopped = true;
		offForge();
		offCancel();
		clearTimers();
		await active;
		await parts.worker.drain();
	};
}
