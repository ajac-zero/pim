import { describe, expect, it } from "vitest";
import pg from "pg";
import { Db, connect } from "../src/db.ts";

/** A pool stand-in that records the statements a transaction runs, in order, without a server. */
function fakePool(queryTimeout?: number) {
	const queries: { text: string; values?: unknown[] }[] = [];
	const client = {
		query: async (text: string, values?: unknown[]) => {
			queries.push({ text, values });
			return { rows: [], rowCount: 1 };
		},
		release: () => undefined,
	};
	const pool = {
		options: queryTimeout === undefined ? {} : { query_timeout: queryTimeout },
		on: () => undefined,
		connect: async () => client,
		end: async () => undefined,
	};
	return { pool: pool as unknown as pg.Pool, queries };
}

describe("Db statement timeout", () => {
	it("connect does not send statement_timeout as a startup parameter, and carries the timeout client-side instead", async () => {
		const db = connect("postgres://pim_gate:secret@127.0.0.1:1/pim", 3, 7_500);
		try {
			const options = db.pool.options as unknown as Record<string, unknown>;
			expect(options.statement_timeout).toBeUndefined();
			expect(options.query_timeout).toBe(7_500);
			expect(options.max).toBe(3);
		} finally {
			await db.end();
		}
	});

	it("sets the timeout transaction-locally, before the work, so PgBouncer transaction pooling never rejects it at startup", async () => {
		const { pool, queries } = fakePool();
		const db = new Db(pool, 7_500);
		await db.owner("o_ada", async (tx) => {
			await tx.query("SELECT 1");
		});
		expect(queries[0]?.text).toBe("BEGIN");
		expect(queries[1]).toEqual({ text: "SELECT set_config('statement_timeout', $1, true)", values: ["7500ms"] });
		expect(queries.at(-1)?.text).toBe("COMMIT");
	});

	it("takes the timeout from the pool's client-side query_timeout when none is given, and sets none when it is zero", async () => {
		const timed = fakePool(2_500);
		await new Db(timed.pool).anonymous(async () => undefined);
		expect(timed.queries[1]).toEqual({ text: "SELECT set_config('statement_timeout', $1, true)", values: ["2500ms"] });

		const untimed = fakePool();
		await new Db(untimed.pool).anonymous(async () => undefined);
		expect(untimed.queries.map((q) => q.text)).not.toContain("SELECT set_config('statement_timeout', $1, true)");
	});
});
