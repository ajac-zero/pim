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
	readonly LIVE_RELAY?: WorkerDONamespace;
	readonly MAINTENANCE?: WorkerDONamespace;
	readonly RUNNER?: WorkerDONamespace;
	readonly OBJECTS?: R2BucketLike;
	readonly DB?: HyperdriveLike;
	/** This Worker itself, as a service binding: how a Durable Object reaches the Gate isolate's sayings endpoint. */
	readonly SELF?: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
	readonly PIM_PUBLIC_URL?: string;
	readonly PIM_DATABASE_URL?: string;
	readonly PIM_INGRESS_SECRET?: string;
	readonly PIM_S3_ENDPOINT?: string;
	readonly PIM_S3_BUCKET?: string;
	readonly PIM_S3_REGION?: string;
	readonly PIM_S3_ACCESS_KEY?: string;
	readonly PIM_S3_SECRET_KEY?: string;
	readonly PIM_APP_SECRET_KEY?: string;
	readonly PIM_KEK_CURRENT?: string;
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
 * Isolate-wide pools, by connection string. A Worker isolate is short-lived and its
 * connections must not outlive it — Neon suspends a compute that sees no connections — so
 * the pools are small (`max: 4`), idle connections close after five seconds, and a Durable
 * Object that has drained its work closes them (`closeWorkerPools`) before it sleeps.
 */
const pools = new Map<string, pg.Pool>();

export function workerPool(env: WorkerEnv, options: { max?: number; statementTimeoutMs?: number } = {}): pg.Pool {
	const connectionString = databaseUrlOf(env);
	const key = `${connectionString}\0${options.max ?? 4}\0${options.statementTimeoutMs ?? 10_000}`;
	let pool = pools.get(key);
	if (!pool) {
		pool = new pg.Pool({ connectionString, max: options.max ?? 4, idleTimeoutMillis: 5_000, query_timeout: options.statementTimeoutMs ?? 10_000 });
		pool.on("error", () => {});
		pools.set(key, pool);
	}
	return pool;
}

/** Closes every pool this isolate opened, so the database sees no connections from a sleeping object. */
export async function closeWorkerPools(): Promise<void> {
	const open = [...pools.values()];
	pools.clear();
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
