import { OwnerId } from "@pim/contracts/identity";
import { type SqlClient } from "@pim/contracts/db";
import pg from "pg";

/**
 * The only way application code reaches PostgreSQL. Every call is one transaction that sets the tenant with `set_config(..., true)`
 * (the contracts' `withTenantTransaction`), so the setting dies with the transaction and a pooled connection, including one behind
 * PgBouncer's transaction pooling, never carries one tenant's identity into the next request.
 */
export type Tx = pg.PoolClient;

export class Db {
	readonly #statementTimeoutMs: number;
	constructor(
		readonly pool: pg.Pool,
		statementTimeoutMs?: number,
	) {
		// An idle connection that drops is replaced by the pool; without a listener its error would end the process.
		pool.on("error", () => {});
		this.#statementTimeoutMs = statementTimeoutMs ?? pool.options.query_timeout ?? 0;
	}

	/**
	 * One transaction. `configure` runs right after BEGIN to set the transaction-local settings; the default
	 * sets only the statement timeout. Callers that also set the tenant fold every setting into that one
	 * query (see `owner`), so a remote database (Neon through Hyperdrive) costs BEGIN + one SELECT + the
	 * work + COMMIT, not a round trip per setting.
	 */
	#transaction = async <T>(fn: (client: SqlClient) => Promise<T>, configure?: (client: pg.PoolClient) => Promise<void>): Promise<T> => {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			if (configure) await configure(client);
			// The timeout is set transaction-locally rather than as a connection startup parameter: PgBouncer in transaction
			// mode (Neon's `-pooler` endpoint) rejects `statement_timeout` at startup, while `SET LOCAL` dies with the
			// transaction and is safe there. Code inside may still narrow it further with its own `SET LOCAL`.
			else if (this.#statementTimeoutMs > 0) await client.query("SELECT set_config('statement_timeout', $1, true)", [`${this.#statementTimeoutMs}ms`]);
			const result = await fn(client as unknown as SqlClient);
			await client.query("COMMIT");
			return result;
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	};

	/** The one query that sets a transaction's tenant settings, timeout included when this pool has one. */
	#tenantSettings(ownerId: string, lookup: string): { text: string; values: string[] } {
		return this.#statementTimeoutMs > 0
			? { text: "SELECT set_config('pim.owner_id', $1, true), set_config('pim.lookup', $2, true), set_config('statement_timeout', $3, true)", values: [ownerId, lookup, `${this.#statementTimeoutMs}ms`] }
			: { text: "SELECT set_config('pim.owner_id', $1, true), set_config('pim.lookup', $2, true)", values: [ownerId, lookup] };
	}

	/**
	 * Runs `fn` as `ownerId`: row-level security shows it that owner's rows alone. `lookup` also names one
	 * secret key, for a row another owner holds that this call must reach (an invite being spent). The tenant
	 * settings are the contracts' `withTenantTransaction` ones — `set_config(..., true)`, transaction-local,
	 * so a pooled connection never carries one tenant into the next — folded with the lookup and the timeout
	 * into a single round trip.
	 */
	owner<T>(ownerId: string, fn: (tx: Tx) => Promise<T>, lookup = ""): Promise<T> {
		const owner = OwnerId.parse(ownerId);
		const settings = this.#tenantSettings(owner, lookup);
		return this.#transaction(async (client) => fn(client as unknown as Tx), async (client) => {
			await client.query(settings.text, settings.values);
		});
	}

	/** Runs `fn` with no owner but one secret lookup key (a token hash, a credential id): it can see the single row that key names. */
	lookup<T>(key: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
		if (!key) throw new Error("A lookup key is required");
		return this.#run(key, fn);
	}

	/** Runs `fn` with no tenant at all: only instance-level tables and public rows answer. */
	anonymous<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
		return this.#run("", fn);
	}

	#run<T>(lookup: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
		const settings = this.#tenantSettings("", lookup);
		return this.#transaction(async (client) => fn(client as unknown as Tx), async (client) => {
			await client.query(settings.text, settings.values);
		});
	}

	end(): Promise<void> {
		return this.pool.end();
	}
}

/**
 * A pool for the `pim_gate` login. It must not be a superuser or have BYPASSRLS, which would turn row security off.
 * The timeout rides as node-postgres' client-side `query_timeout` (and transaction-locally in `Db`), never as the
 * PostgreSQL startup parameter `statement_timeout`, which PgBouncer in transaction mode rejects.
 */
export function connect(connectionString: string, max = 10, statementTimeoutMs = 10_000): Db {
	// Idle connections close after ten seconds (`idleTimeoutMillis`): a quiet process holds no connection open
	// against the server, and `pg` sends no keepalive ping of its own.
	return new Db(new pg.Pool({ connectionString, max, idleTimeoutMillis: 10_000, query_timeout: statementTimeoutMs }), statementTimeoutMs);
}
