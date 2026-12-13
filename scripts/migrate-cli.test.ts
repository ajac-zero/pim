// The migration CLI (scripts/backup/migrate.mjs) through its public command line, on a synthetic Compose-shaped backup
// directory. No database is needed for the backup-dir and transfer paths: the object rows are checked in the rehearsal and
// the ops tests instead.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverDir = join(root, "packages", "server");
const cli = join(root, "scripts", "backup", "migrate.mjs");

function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolveRun) => {
		execFile(process.execPath, ["--import", "tsx", cli, ...args], { cwd: serverDir, timeout: 120_000, maxBuffer: 8 << 20 }, (error, stdout, stderr) => {
			resolveRun({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
		});
	});
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

describe("the migration CLI", () => {
	it("transfers a bucket mirror into a file store idempotently, and preflights a checksummed backup", async () => {
		const work = mkdtempSync(join(tmpdir(), "pim-migrate-cli-"));
		try {
			const backup = join(work, "backup");
			const mirror = join(backup, "objects", "pim-objects");
			const fileDir = join(work, "file-objects");
			mkdirSync(join(mirror, "o_ada"), { recursive: true });
			writeFileSync(join(backup, "pim.pgdump"), "dump");
			writeFileSync(join(mirror, "o_ada", "a.txt"), "alpha");
			writeFileSync(join(backup, "SHA256SUMS"), `${sha256(Buffer.from("dump"))}  pim.pgdump\n${sha256(Buffer.from("alpha"))}  objects/pim-objects/o_ada/a.txt\n`);

			const first = await run(["transfer-objects", "--from", `mirror:${mirror}`, "--to", `file:${fileDir}`]);
			expect(first.code, first.stderr).toBe(0);
			expect(JSON.parse(first.stdout)).toEqual({ copied: 1, skippedIdentical: 0, bytes: 5 });
			expect(existsSync(join(fileDir, "o_ada", "a%2Etxt.o"))).toBe(true);

			const second = await run(["transfer-objects", "--from", `mirror:${mirror}`, "--to", `file:${fileDir}`]);
			expect(JSON.parse(second.stdout)).toEqual({ copied: 0, skippedIdentical: 1, bytes: 0 });

			const ready = await run(["preflight", "--backup-dir", backup, "--objects-mirror", mirror]);
			expect(ready.code, ready.stderr).toBe(0);
			const report = JSON.parse(ready.stdout);
			expect(report.verdict).toBe("ready");
			expect(report.objectListings).toMatchObject([{ objects: 1, bytes: 5 }]);
			expect(JSON.stringify(report)).not.toContain("o_ada");

			writeFileSync(join(mirror, "o_ada", "a.txt"), "tampered");
			const blocked = await run(["preflight", "--backup-dir", backup]);
			expect(blocked.code).toBe(1);
			const blockedReport = JSON.parse(blocked.stdout);
			expect(blockedReport.verdict).toBe("blocked");
			expect(blockedReport.issues.map((i: any) => i.code)).toContain("backup_checksum");
			expect(readFileSync(join(backup, "SHA256SUMS"), "utf8")).toContain("pim.pgdump");
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	}, 180_000);
});
