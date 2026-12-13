import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildPreflightReport, inventoryDatabase, verifySha256Sums } from "../src/backup/preflight.ts";
import { loadAllMigrations } from "../src/pg/migrate.ts";
import { usePostgres } from "./support/pg.ts";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const { freshDatabase } = usePostgres();

/** A sealed value in shape only: the preflight counts key ids from the stored string and must never need the real key. */
const sealedAs = (keyId: string) => `pimenc1.${Buffer.from(keyId).toString("base64url")}.bm9uY2U.Y2lwaGVy`;

async function seeded() {
	const pool = await freshDatabase();
	// The application tables a real deployment has (the ops test database migrates only foundation + operations).
	await pool.query(`
		CREATE TABLE pim_app.accounts (owner_id text PRIMARY KEY, status text NOT NULL);
		CREATE TABLE pim_app.objects (key text PRIMARY KEY, owner_id text NOT NULL, purpose text NOT NULL, content_type text NOT NULL, size bigint NOT NULL, sha256 text NOT NULL, deleted_at timestamptz);
		CREATE TABLE pim_app.providers (id text PRIMARY KEY, owner_id text NOT NULL, kind text NOT NULL, secret text);
		CREATE TABLE pim_app.connectors (id text PRIMARY KEY, owner_id text NOT NULL, kind text NOT NULL, credential text, event_secret text);
		CREATE TABLE pim_app.approvals (id text PRIMARY KEY, owner_id text NOT NULL, state text NOT NULL);
		CREATE TABLE pim_app.schedules (id text PRIMARY KEY, owner_id text NOT NULL, enabled boolean NOT NULL, next_run_at timestamptz);
		CREATE TABLE pim_app.computers (id text PRIMARY KEY, owner_id text NOT NULL, revoked_at timestamptz);
		CREATE TABLE pim_app.published_artifacts (public_id text PRIMARY KEY, owner_id text NOT NULL);
		INSERT INTO pim_app.accounts VALUES ('o_ada','active'),('o_bob','active'),('o_old','deleted');
		INSERT INTO pim_app.objects VALUES
			('o_ada/a.txt','o_ada','file','text/plain',5,'${sha256(Buffer.from("alpha"))}',NULL),
			('o_bob/b.txt','o_bob','file','text/plain',5,'${sha256(Buffer.from("bravo"))}',NULL),
			('o_ada/gone.txt','o_ada','file','text/plain',3,'${sha256(Buffer.from("old"))}','2024-01-01');
		INSERT INTO pim_app.providers VALUES ('p1','o_ada','gateway','${sealedAs("k1")}'),('p2','o_bob','gateway','${sealedAs("k2")}'),('p3','o_ada','gateway','sealed:v1:abc.def');
		INSERT INTO pim_app.approvals VALUES ('a1','o_ada','waiting');
		INSERT INTO pim_app.schedules VALUES ('s1','o_ada',true,now() - interval '1 hour');
		INSERT INTO pim_app.computers VALUES ('c1','o_ada',NULL);
		INSERT INTO pim_app.published_artifacts VALUES ('pa_1','o_ada');
		INSERT INTO pim_ops.external_operations (id, owner_id, kind, idempotency_key, status, origin) VALUES ('op1','o_ada','http_request','k:1','pending','runner');
		INSERT INTO pim_ops.due_work (owner_id, kind, key, state, next_due_at_ms, skip_before_ms) VALUES ('o_ada','schedule','s1','armed',1,0);`);
	return pool;
}

describe("migration preflight", () => {
	it("reports a database with no application schema as blocked, naming what is missing", async () => {
		const pool = await freshDatabase();
		const report = await buildPreflightReport({ inventory: await inventoryDatabase(pool) });
		expect(report.verdict).toBe("blocked");
		expect(report.issues.filter((i) => i.severity === "blocker").map((i) => i.code)).toContain("table_missing");
		expect(report.consistency).toMatchObject({ mode: "read_only_snapshot", quiesced: false });
		// Nothing sensitive in the report: no owner id, no key, no sealed value.
		const text = JSON.stringify(report);
		expect(text).not.toContain("sealed:v1");
		expect(text).not.toContain("pimenc1");
	});

	it("counts accounts, objects, sealed key ids, approvals and schedules, and joins a listing against the object rows", async () => {
		const pool = await seeded();
		const inventory = await inventoryDatabase(pool);
		// The bravo row's bytes are present but corrupt, and bob's file is missing from the listing entirely.
		const listing = {
			name: "mirror:test",
			databaseObjects: true,
			entries: [
				{ key: "o_ada/a.txt", size: 5 },
				{ key: "o_bob/b.txt", size: 5 },
				{ key: "o_carol/orphan.txt", size: 4 },
			],
		};
		const hashOf = async (_name: string, key: string) => (key === "o_bob/b.txt" ? sha256(Buffer.from("bravX")) : key === "o_ada/a.txt" ? sha256(Buffer.from("alpha")) : null);
		const report = await buildPreflightReport({ inventory, listings: [listing], hashOf, targetKeyIds: ["k1"], quiesced: true, sourcePublicUrl: "https://pim.example.test", targetPublicUrl: "https://pim.example.test" });
		expect(report.database?.accountsByStatus).toEqual({ active: 2, deleted: 1 });
		expect(report.database?.sealed.byKeyId).toEqual({ k1: 1, k2: 1 });
		expect(report.database?.sealed.legacyAppCredentials).toBe(1);
		expect(report.database?.approvalsByState).toEqual({ waiting: 1 });
		expect(report.database?.schedules.overdue).toBe(1);
		expect(report.database?.operationsByStatus["ops:pending"]).toBe(1);
		expect(report.requiredKeyIds).toEqual(["k1", "k2", "legacy-app-credentials"]);
		const codes = report.issues.map((i) => i.code);
		// k2 is not in the target ring and the legacy key was not offered either: blocked on key material.
		expect(report.issues.filter((i) => i.code === "key_material_missing").map((i) => i.count)).toEqual([2]);
		expect(codes).toContain("objects_corrupt");
		expect(codes).toContain("objects_orphaned_bytes");
		expect(codes).toContain("paired_computers");
		expect(codes).toContain("apps_not_migrated");
		expect(codes).toContain("sealed_legacy");
		expect(report.verdict).toBe("blocked");
		const text = JSON.stringify(report);
		expect(text).not.toContain("o_ada");
		expect(text).not.toContain("o_bob");
		expect(text).not.toContain("orphan.txt");
		expect(report.objectListings[0]).toMatchObject({ name: "mirror:test", objects: 3, bytes: 14 });
	});

	it("is ready when nothing blocks it, and blocks when the public host name would change", async () => {
		const pool = await seeded();
		await pool.query("UPDATE pim_app.objects SET sha256 = $1 WHERE key = 'o_bob/b.txt'", [sha256(Buffer.from("bravo"))]);
		const all = ["k1", "k2", "legacy-app-credentials"];
		// Remove the orphan and the corrupt bytes by listing exactly the live rows with their real hashes.
		const inventory = await inventoryDatabase(pool);
		const listing = { name: "mirror:ok", databaseObjects: true, entries: inventory.objectRows.map((r) => ({ key: r.key, size: r.size })) };
		const hashOf = async () => null;
		const ready = await buildPreflightReport({ inventory, listings: [listing], hashOf, targetKeyIds: all, sourcePublicUrl: "https://pim.example.test", targetPublicUrl: "https://pim.example.test" });
		expect(ready.verdict).toBe("ready");
		const moved = await buildPreflightReport({ inventory: await inventoryDatabase(pool), listings: [listing], targetKeyIds: all, sourcePublicUrl: "https://pim.example.test", targetPublicUrl: "https://pm.example.test" });
		expect(moved.verdict).toBe("blocked");
		expect(moved.issues.map((i) => i.code)).toContain("public_host_changes");
	});

	it("compares the migration ledger with the migrations this code ships", async () => {
		const pool = await freshDatabase();
		const expected = await loadAllMigrations();
		const report = await buildPreflightReport({ inventory: await inventoryDatabase(pool), expectedMigrations: expected });
		expect(report.database?.migrations.applied).toEqual(expected.map((m) => m.number));
		expect(report.issues.map((i) => i.code)).not.toContain("migrations_ahead_of_code");
		const short = await buildPreflightReport({ inventory: await inventoryDatabase(pool), expectedMigrations: [...expected, { number: 9999, checksum: "x" }] });
		expect(short.issues.map((i) => i.code)).toContain("migrations_ahead_of_code");
	});
});

describe("verifySha256Sums", () => {
	it("accepts a checksummed backup and names a corrupt and a missing file", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pim-sums-"));
		try {
			writeFileSync(join(dir, "pim.pgdump"), "dump-bytes");
			writeFileSync(join(dir, "objects.bin"), "object-bytes");
			const good = `${sha256(Buffer.from("dump-bytes"))}  pim.pgdump\n${sha256(Buffer.from("object-bytes"))}  objects.bin\n${sha256(Buffer.from("ghost"))}  ghost.bin\n`;
			writeFileSync(join(dir, "SHA256SUMS"), good);
			expect(await verifySha256Sums(dir)).toEqual([{ file: "ghost.bin", problem: "missing" }]);
			writeFileSync(join(dir, "objects.bin"), "tampered");
			expect(await verifySha256Sums(dir)).toEqual([
				{ file: "objects.bin", problem: "corrupt" },
				{ file: "ghost.bin", problem: "missing" },
			]);
			rmSync(join(dir, "SHA256SUMS"));
			expect(await verifySha256Sums(dir)).toEqual([{ file: "SHA256SUMS", problem: "absent" }]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
