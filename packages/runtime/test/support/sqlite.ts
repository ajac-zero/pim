/**
 * A Durable Object's storage on a real SQLite file through `node:sqlite`, and an owner's id sequence in memory.
 * `sqlite-workerd.test.ts` runs the same adapter on workerd's own.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { IdSource } from "../../src/id-allocator.ts";
import type { DurableSqliteStorage } from "../../src/sqlite-db.ts";
import { SqlitePiStorage, type SqlitePiStorageOptions } from "../../src/sqlite-storage.ts";

export type NodeSqlite = DurableSqliteStorage & { db: DatabaseSync; statements: number; failSync: boolean; close(): void };

export function nodeSqlite(path: string): NodeSqlite {
	const db = new DatabaseSync(path);
	const prepared = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
	const storage: NodeSqlite = {
		db,
		statements: 0,
		failSync: false,
		sql: {
			exec(query, ...bindings) {
				storage.statements++;
				let statement = prepared.get(query);
				if (statement === undefined) prepared.set(query, (statement = db.prepare(query)));
				const result = statement.all(...bindings);
				return { toArray: () => result };
			},
		},
		transactionSync(closure) {
			db.exec("BEGIN IMMEDIATE");
			try {
				const result = closure();
				db.exec("COMMIT");
				return result;
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		},
		async sync() {
			if (storage.failSync) throw new Error("the disk did not answer");
		},
		close() {
			db.close();
		},
	};
	return storage;
}

export function memoryIds(): IdSource & { high: number } {
	const source = {
		high: 1,
		async lease(size: number) {
			const first = source.high + 1;
			source.high = Math.min(Number.MAX_SAFE_INTEGER, source.high + size);
			if (first > source.high) throw new Error("ID space is exhausted");
			return { first, last: source.high };
		},
		async seed(max: number) {
			source.high = Math.max(source.high, max);
		},
	};
	return source;
}

/** A directory for database files, removed by `remove`. */
export function sqliteDir(): { path: () => string; remove: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "pim-sqlite-"));
	return { path: () => join(dir, `${randomUUID()}.sqlite`), remove: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function openSqlite(path: string, options: Partial<SqlitePiStorageOptions> = {}): Promise<{ database: NodeSqlite; storage: SqlitePiStorage }> {
	const database = nodeSqlite(path);
	const storage = await SqlitePiStorage.open({ storage: database, ownerId: "owner", partitionId: "home", kind: "home", ids: memoryIds(), ...options });
	return { database, storage };
}
