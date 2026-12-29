import pg from "pg";
import type { ObjectStore } from "@pim/contracts/platform";
import { S3ObjectStore } from "@pim/app/objects";
import { R2ObjectStore } from "./r2-objects.ts";

/**
 * The Worker's environment: the Durable Object, R2 and Hyperdrive bindings `wrangler.jsonc`
 * declares, and Pim's own `PIM_*` variables as secrets or vars. `PIM_OBJECT_STORE_DIR` has
 * no meaning here (workerd has no filesystem) and is ignored.
 */
export interface WorkerEnv {
	/** The conversation families (`family:<ownerId>:<partitionId>` objects of `ConversationFamilyDO`); nothing routes chats to them yet. */
	readonly FAMILY?: WorkerDONamespace;
	/** Each owner's search index (`search:<ownerId>` objects of `UserIndexDO`). */
	readonly USER_INDEX?: WorkerDONamespace;
	/** The queue between a family's export and its owner's index; the Worker's `queue` handler consumes it. */
	readonly SEARCH_QUEUE?: { send(message: unknown): Promise<unknown> };
	readonly LIVE_RELAY?: WorkerDONamespace;
	readonly MAINTENANCE?: WorkerDONamespace;
	readonly RUNNER?: WorkerDONamespace;
	/** The per-owner sandboxd containers (`sandboxd:<ownerId>` shards of `SandboxdContainerDO`); the self-contained codemode path when `PIM_SANDBOXD_URL` is unset. */
	readonly SANDBOXD?: WorkerDONamespace;
	readonly OBJECTS?: R2BucketLike;
	readonly DB?: HyperdriveLike;
	/** This Worker itself, as a service binding: how a Durable Object reaches the Gate isolate's sayings endpoint. */
	readonly SELF?: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
	readonly PIM_PUBLIC_URL?: string;
	/** `off` keeps new chats on PostgreSQL; chats already in conversation families stay there until handed back (`./family/handback.ts`). */
	readonly PIM_FAMILY_CHATS?: string;
	readonly PIM_DATABASE_URL?: string;
	/** The sandboxd sidecar codemode scripts run on (`services/sandboxd`); unset, codemode cannot run. */
	readonly PIM_SANDBOXD_URL?: string;
	/** The shared secret for that sidecar, when it requires one. */
	readonly PIM_SANDBOXD_SECRET?: string;
	readonly PIM_INGRESS_SECRET?: string;
	readonly PIM_S3_ENDPOINT?: string;
	readonly PIM_S3_BUCKET?: string;
	readonly PIM_S3_REGION?: string;
	readonly PIM_S3_ACCESS_KEY?: string;
	readonly PIM_S3_SECRET_KEY?: string;
	readonly PIM_APP_SECRET_KEY?: string;
	readonly PIM_KEK_CURRENT?: string;
	/** When set, `GET /internal/runner-status` with this value in `x-pim-debug` returns the Runner object's status and step trace. */
	readonly PIM_DEBUG_TOKEN?: string;
	[key: string]: unknown;
}

/** The public origin requests are answered under: the configured one, else the request's own. */
export const publicUrlOf = (env: WorkerEnv, request?: Request): string => (env.PIM_PUBLIC_URL ?? request?.url ?? "http://localhost").replace(/\/$/, "").split("?")[0]!;

/** Whether a request carries the ingress secret the proxy sets: with none configured, every request is trusted. */
export const ingressTrusted = (env: WorkerEnv, request: Request): boolean => !env.PIM_INGRESS_SECRET || request.headers.get("x-pim-ingress-secret") === env.PIM_INGRESS_SECRET;

/** The Postgres connection string: Hyperdrive's when bound, else `PIM_DATABASE_URL` (the Neon `-pooler` endpoint). */
export const databaseUrlOf = (env: WorkerEnv): string => {
	const url = env.DB?.connectionString ?? env.PIM_DATABASE_URL;
	if (!url) throw new Error("No database is configured: bind Hyperdrive as DB, or set PIM_DATABASE_URL (the Neon -pooler URL)");
	return url;
};

/**
 * A pool that pools nothing: every checkout is a fresh `pg` client, ended on
 * release, with one retry when the connection itself fails. Reuse is not an option
 * in workerd — a client used for a second transaction never answers its next
 * `BEGIN` (its reply is never read), however it is handed back, and `pg`'s own pool
 * additionally queues checkouts behind a pulse that never comes; both proven
 * against a real PostgreSQL by `test/workerd-e2e.test.ts`. The Neon pooler or
 * Hyperdrive in front of PostgreSQL absorbs a connection per checkout, and a quiet
 * isolate holds none at all. The retry covers a connection refused or stalled while
 * a neighbouring Durable Object is starting its own drain beside this checkout.
 *
 * Hyperdrive MUST be configured with `--caching-disabled true` for Pim: the Worker
 * runs tenant transactions that set transaction-local config (`pim.owner_id`,
 * `pim.lookup`) and read their own writes; Hyperdrive query caching could serve a
 * cached result from another tenant's transaction or one that predates a commit in
 * the same request. The pooler absorbs the per-checkout connect cost, so caching
 * buys nothing here.
 */
class WorkerPgPool extends pg.Pool {
	readonly #live = new Set<pg.Client>();

	override connect(): Promise<pg.PoolClient>;
	override connect(callback: (error: Error | undefined, client?: pg.PoolClient, release?: (error?: Error | boolean) => void) => void): void;
	override connect(callback?: (error: Error | undefined, client?: pg.PoolClient, release?: (error?: Error | boolean) => void) => void): Promise<pg.PoolClient> | void {
		const promise = (async (): Promise<pg.PoolClient> => {
			let lastError: Error | undefined;
			for (let attempt = 0; attempt < 2; attempt++) {
				const client = new pg.Client(this.options);
				client.on("error", () => {});
				try {
					await client.connect();
					this.#live.add(client);
					let released = false;
					const pooled = client as unknown as pg.PoolClient;
					pooled.release = () => {
						if (released) return;
						released = true;
						this.#live.delete(client);
						void client.end().catch(() => undefined);
					};
					return pooled;
				} catch (error) {
					lastError = error as Error;
					void client.end().catch(() => undefined);
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
			}
			throw lastError ?? new Error("could not connect to PostgreSQL");
		})();
		// `pg`'s own query() checks a client out with a callback, not the returned promise; serve both forms.
		if (typeof callback === "function") void promise.then((client) => callback(undefined, client, client.release), (error: Error) => callback(error, undefined, undefined));
		else return promise;
	}

	override async end(): Promise<void> {
		// Ends nothing checked out: a live client may belong to a Gate request
		// another object in this isolate is mid-transaction on, and ending it under
		// that transaction would fail the request. Checked-out clients end on
		// release anyway (see `connect`), and `closeWorkerPools` has already
		// dropped this pool from the isolate's map, so nothing new checks out here.
		this.#live.clear();
	}
}

/**
 * Isolate-wide pools, by purpose and connection string: the Gate's (`gate`, the
 * default) and one per Durable Object role. A Worker isolate is short-lived and its
 * connections must not outlive it — Neon suspends a compute that sees no connections
 * — so a Durable Object that has drained its work closes only its own purpose's
 * pools (`closeWorkerPools(name)`) before it sleeps, never the Gate's: closing those
 * under a request the Gate is mid-transaction on would fail the request.
 */
const pools = new Map<string, WorkerPgPool>();

export function workerPool(env: WorkerEnv, options: { max?: number; statementTimeoutMs?: number; name?: string } = {}): pg.Pool {
	const connectionString = databaseUrlOf(env);
	const key = `${options.name ?? "gate"}\0${connectionString}\0${options.statementTimeoutMs ?? 30_000}`;
	let pool = pools.get(key);
	if (!pool) {
		pool = new WorkerPgPool({ connectionString, max: options.max ?? 4, idleTimeoutMillis: 5_000, query_timeout: options.statementTimeoutMs ?? 30_000, connectionTimeoutMillis: 10_000 });
		pool.on("error", () => {});
		pools.set(key, pool);
	}
	return pool;
}

/** Closes this isolate's pools for one purpose (or every pool when no name is given), so the database sees no connections from a sleeping object — without ending a client another object in the isolate is mid-transaction on (see `WorkerPgPool.end`). */
export async function closeWorkerPools(name?: string): Promise<void> {
	const open: WorkerPgPool[] = [];
	for (const [key, pool] of pools) {
		if (name === undefined || key.startsWith(`${name}\0`)) {
			open.push(pool);
			pools.delete(key);
		}
	}
	await Promise.allSettled(open.map((pool) => pool.end()));
}

/** The object store for this environment: R2 when bound, else the S3 service `PIM_S3_*` names (self-hosted workerd against MinIO or SeaweedFS). */
export function objectStoreOfEnv(env: WorkerEnv): ObjectStore {
	if (env.OBJECTS) return new R2ObjectStore(env.OBJECTS);
	if (env.PIM_S3_ENDPOINT && env.PIM_S3_BUCKET) {
		return new S3ObjectStore(env.PIM_S3_BUCKET, {
			endpoint: env.PIM_S3_ENDPOINT,
			region: env.PIM_S3_REGION ?? "us-east-1",
			...(env.PIM_S3_ACCESS_KEY && env.PIM_S3_SECRET_KEY ? { credentials: { accessKeyId: env.PIM_S3_ACCESS_KEY, secretAccessKey: env.PIM_S3_SECRET_KEY } } : {}),
		});
	}
	throw new Error("No object store is configured: bind R2 as OBJECTS, or set PIM_S3_ENDPOINT and PIM_S3_BUCKET");
}

/** The `PIM_*` variables as the plain record the server's env readers take, values only where set. */
export const envRecordOf = (env: WorkerEnv): Record<string, string | undefined> =>
	Object.fromEntries(Object.entries(env).filter(([, value]) => typeof value === "string")) as Record<string, string | undefined>;
