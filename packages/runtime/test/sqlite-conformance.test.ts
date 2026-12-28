import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { registerStorageConformance, seedStorageBenchmark, seedStorageWriteBenchmark, STORAGE_READ_BENCHMARKS, STORAGE_WRITE_BENCHMARKS } from "@earendil-works/pi-durable/testing";
import { afterAll, describe, expect, it } from "vitest";
import { openSqlite, sqliteDir } from "./support/sqlite.ts";

const files = sqliteDir();
afterAll(() => files.remove());

// The upstream suite, as `conformance.test.ts` runs it against PostgreSQL.
registerStorageConformance({ describe, expect, it }, "SqlitePiStorage", async (use) => {
	const { database, storage } = await openSqlite(files.path());
	try {
		await use(storage);
	} finally {
		await storage.close(BACKGROUND_CONTEXT);
		database.close();
	}
});

describe("upstream storage benchmark seeds", () => {
	it("seeds the shared dataset and answers every read benchmark as expected", async () => {
		const { storage } = await openSqlite(files.path());
		const dataset = await seedStorageBenchmark(storage);
		for (const benchmark of STORAGE_READ_BENCHMARKS) {
			expect(await benchmark.run(storage, dataset), benchmark.name).toBe(benchmark.expected(dataset));
		}
	});

	it("runs every write benchmark against the seeded state", async () => {
		const { storage } = await openSqlite(files.path());
		await seedStorageWriteBenchmark(storage);
		for (const benchmark of STORAGE_WRITE_BENCHMARKS) {
			expect(await benchmark.run(storage), benchmark.name).toBe(benchmark.expected);
		}
	});
});
