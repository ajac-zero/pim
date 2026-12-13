// The rehearsal itself, through its public command line: it starts two disposable PostgreSQL clusters with the embedded binaries,
// so each run takes well under a minute and needs nothing installed. The tsx loader is the server package's, as the preview's is.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverDir = join(root, "packages", "server");
const script = join(root, "scripts", "migration", "rehearse.mjs");

function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolveRun) => {
		execFile(process.execPath, ["--import", "tsx", script, ...args], { cwd: serverDir, env: { ...process.env, ...env }, timeout: 280_000, maxBuffer: 8 << 20 }, (error, stdout, stderr) => {
			resolveRun({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
		});
	});
}

const reportOf = (stdout: string) => JSON.parse(stdout.trim().split("\n").at(-1)!) as any;

describe("the migration rehearsal", () => {
	it("moves synthetic Compose-shaped state into a Quickstart-shaped target and verifies it", async () => {
		const run1 = await run([]);
		expect(run1.code, run1.stderr).toBe(0);
		const report = reportOf(run1.stdout);
		expect(report.result).toBe("pass");
		expect(report.checks).toEqual(expect.arrayContaining(["credential_reads_with_dummy_key", "credential_refuses_wrong_key", "owner_isolation", "approval_retained_waiting", "schedule_retained_recomputed", "no_live_effects", "object_hashes_match_rows"]));
		expect(report.preflight).toMatchObject({ verdict: "ready", blockers: 0 });
		expect(report.counts.objects).toBe(3);
	}, 300_000);

	it("fails closed on a corrupt object instead of transferring it", async () => {
		const run1 = await run([], { REHEARSE_CORRUPT_OBJECT: "1" });
		expect(run1.code).not.toBe(0);
		const report = reportOf(run1.stdout);
		expect(report.result).toBe("failed");
		// The corrupt byte is now caught at the rehearsal's own preflight hash check, before any transfer.
		expect(report.failedCheck).toBe("preflight_ready");
		expect(report.error).toMatch(/objects_corrupt/);
		expect(report.keptWorkDir).toBeTruthy();
		rmSync(report.keptWorkDir, { recursive: true, force: true });
	}, 300_000);

	it("fails with a named code where no logical PostgreSQL tools exist, instead of pretending to prove the logical path", async () => {
		const run1 = await run(["--carrier", "logical"], { PIM_PG_BIN_DIR: "/nonexistent-pim-pg-bin" });
		expect(run1.code).not.toBe(0);
		expect(run1.stdout).toMatch(/logical_carrier_unavailable/);
	}, 60_000);

	it("refuses a work directory that already holds anything, and leaves it untouched", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pim-rehearse-used-"));
		try {
			writeFileSync(join(dir, "keep.txt"), "not yours to delete");
			const run1 = await run(["--work-dir", dir]);
			expect(run1.code).not.toBe(0);
			expect(reportOf(run1.stdout).error).toMatch(/refusing work directory/);
			expect(readFileSync(join(dir, "keep.txt"), "utf8")).toBe("not yours to delete");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});
