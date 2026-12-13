// The migration CLI (scripts/backup/migrate.mjs) through its public command line, on a synthetic Compose-shaped backup
// directory. Credentials travel only in the environment, failures print only a code, and a transfer without the database
// inventory refuses. The database-backed paths are covered by the rehearsal and the ops tests.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverDir = join(root, "packages", "server");
const cli = join(root, "scripts", "backup", "migrate.mjs");

function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolveRun) => {
		execFile(process.execPath, ["--import", "tsx", cli, ...args], { cwd: serverDir, env: { ...process.env, ...env }, timeout: 120_000, maxBuffer: 8 << 20 }, (error, stdout, stderr) => {
			resolveRun({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
		});
	});
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function backupFixture(work: string) {
	const backup = join(work, "backup");
	const mirror = join(backup, "objects", "pim-objects");
	mkdirSync(join(mirror, "o_ada"), { recursive: true });
	writeFileSync(join(backup, "pim.pgdump"), "dump");
	writeFileSync(join(mirror, "o_ada", "a.txt"), "alpha");
	writeFileSync(join(backup, "SHA256SUMS"), `${sha256(Buffer.from("dump"))}  pim.pgdump\n${sha256(Buffer.from("alpha"))}  objects/pim-objects/o_ada/a.txt\n`);
	return { backup, mirror };
}

describe("the migration CLI", () => {
	it("reports a zero-argument preflight as incomplete (exit 2), never ready", async () => {
		const run1 = await run(["preflight"]);
		expect(run1.code).toBe(2);
		const report = JSON.parse(run1.stdout);
		expect(report.verdict).toBe("incomplete");
		expect(report.incomplete).toEqual(expect.arrayContaining(["missing_database_inventory", "not_quiesced"]));
	}, 120_000);

	it("preflights a checksummed backup as incomplete without a database, and blocked when a file is tampered", async () => {
		const work = mkdtempSync(join(tmpdir(), "pim-migrate-cli-"));
		try {
			const { backup } = backupFixture(work);
			const good = await run(["preflight", "--backup-dir", backup]);
			expect(good.code).toBe(2);
			const goodReport = JSON.parse(good.stdout);
			expect(goodReport.verdict).toBe("incomplete");
			expect(goodReport.incomplete).toContain("missing_database_inventory");
			expect(JSON.stringify(goodReport)).not.toContain("o_ada");

			writeFileSync(join(backup, "objects", "pim-objects", "o_ada", "a.txt"), "tampered");
			const blocked = await run(["preflight", "--backup-dir", backup]);
			expect(blocked.code).toBe(1);
			const blockedReport = JSON.parse(blocked.stdout);
			expect(blockedReport.verdict).toBe("blocked");
			expect(blockedReport.issues.map((i: any) => i.code)).toContain("backup_checksum");
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	}, 180_000);

	it("refuses a transfer without the database inventory, and overlapping source and destination", async () => {
		const work = mkdtempSync(join(tmpdir(), "pim-migrate-cli-"));
		try {
			const { mirror } = backupFixture(work);
			const fileDir = join(work, "file-objects");
			const noDb = await run(["transfer-objects", "--from", `mirror:${mirror}`, "--to", `file:${fileDir}`]);
			expect(noDb.code).not.toBe(0);
			expect(JSON.parse(noDb.stderr)).toEqual({ event: "pim.migrate_failed", code: "database_required" });

			const overlap = await run(["transfer-objects", "--database-from-env", "--from", `mirror:${mirror}`, "--to", `mirror:${join(mirror, "nested")}`], { PIM_MIGRATION_DB_PASSWORD: "dummy", PIM_MIGRATION_DB_HOST: "127.0.0.1", PIM_MIGRATION_DB_PORT: "1" });
			expect(JSON.parse(overlap.stderr)).toEqual({ event: "pim.migrate_failed", code: "overlapping_paths" });
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	}, 180_000);

	it("prints only a stable code on failure: no object key and no connection string", async () => {
		const work = mkdtempSync(join(tmpdir(), "pim-migrate-cli-"));
		try {
			const { mirror } = backupFixture(work);
			const failed = await run(["transfer-objects", "--database-from-env", "--from", `mirror:${mirror}`, "--to", `file:${join(work, "out")}`], { PIM_MIGRATION_DB_PASSWORD: "dummy-secret", PIM_MIGRATION_DB_HOST: "127.0.0.1", PIM_MIGRATION_DB_PORT: "1" });
			expect(failed.code).not.toBe(0);
			expect(JSON.parse(failed.stderr).code).toBe("connection_failed");
			const everything = failed.stdout + failed.stderr;
			expect(everything).not.toContain("o_ada");
			expect(everything).not.toContain("dummy-secret");
			expect(everything).not.toContain("postgres://");
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	}, 180_000);
});
