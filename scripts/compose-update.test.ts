// `deploy/compose/pim.sh update` against a fake `docker`: the runner is stopped before the
// stack is recreated (so its turns drain against the still-running sandboxd), a runner that is
// not running does not fail the update, and a failed switch rolls the whole stack — sandboxd
// and runner included — back up on the previous images.
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const tmpdirs: string[] = [];

afterEach(() => {
	for (const dir of tmpdirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const FAKE_DOCKER = `#!/bin/sh
printf 'docker %s\\n' "$*" >> "$FAKE_LOG"
case "$1" in
pull) exit 0 ;;
image)
	for last; do :; done
	case "$last" in
	*pim-sandboxd:*) echo "ghcr.io/ajac-zero/pim-sandboxd@sha256:sandboxnew" ;;
	*pim-web:*) echo "ghcr.io/ajac-zero/pim-web@sha256:webnew" ;;
	*) echo "ghcr.io/ajac-zero/pim@sha256:backendnew" ;;
	esac
	;;
compose)
	isup=0
	for arg in "$@"; do [ "$arg" = up ] && isup=1; [ "$arg" = stop ] && isstop=1; done
	if [ "$isstop" = 1 ] && [ -f "$FAKE_STATE/fail-stop" ]; then exit 1; fi
	if [ "$isup" = 1 ] && [ -f "$FAKE_STATE/fail-up" ]; then rm -f "$FAKE_STATE/fail-up"; exit 1; fi
	exit 0
	;;
*) exit 0 ;;
esac
`;

type UpdateRun = { code: number; log: string[]; env: string; lastLine: Record<string, unknown> };

async function runUpdate(options: { failUp?: boolean; failStop?: boolean } = {}): Promise<UpdateRun> {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pim-compose-update-"));
	tmpdirs.push(tmp);
	const composeDir = path.join(tmp, "deploy", "compose");
	const binDir = path.join(tmp, "bin");
	const stateDir = path.join(tmp, "state");
	const backupsDir = path.join(tmp, "backups");
	for (const dir of [composeDir, binDir, stateDir, backupsDir, path.join(tmp, "scripts", "backup")]) {
		fs.mkdirSync(dir, { recursive: true });
	}
	const pimSh = path.join(composeDir, "pim.sh");
	fs.copyFileSync(path.join(root, "deploy", "compose", "pim.sh"), pimSh);
	fs.chmodSync(pimSh, 0o755);
	const backup = path.join(tmp, "scripts", "backup", "compose-backup.sh");
	fs.writeFileSync(backup, "#!/bin/sh\nexit 0\n");
	fs.chmodSync(backup, 0o755);
	const docker = path.join(binDir, "docker");
	fs.writeFileSync(docker, FAKE_DOCKER);
	fs.chmodSync(docker, 0o755);
	if (options.failUp) fs.writeFileSync(path.join(stateDir, "fail-up"), "");
	if (options.failStop) fs.writeFileSync(path.join(stateDir, "fail-stop"), "");
	const envFile = path.join(composeDir, ".env");
	fs.writeFileSync(
		envFile,
		[
			"PIM_IMAGE=ghcr.io/ajac-zero/pim:stable@sha256:backendold",
			"PIM_WEB_IMAGE=ghcr.io/ajac-zero/pim-web:stable@sha256:webold",
			"PIM_SANDBOXD_IMAGE=ghcr.io/ajac-zero/pim-sandboxd:stable@sha256:sandboxold",
			"PIM_REPOSITORY=ghcr.io/ajac-zero/pim",
			"PIM_PUBLIC_URL=https://example.test",
			`PIM_BACKUP_DIR=${backupsDir}`,
			"CELLD_S3_ACCESS_KEY=x",
			"CELLD_S3_SECRET_KEY=x",
			"PIM_CODING_BOX_TOKEN=x",
			"PIM_SANDBOXD_SECRET=x",
			"",
		].join("\n"),
	);
	const logFile = path.join(tmp, "docker.log");
	const { code, stdout } = await new Promise<{ code: number; stdout: string }>((resolve) => {
		execFile(
			pimSh,
			["update", "stable"],
			{
				cwd: composeDir,
				timeout: 30_000,
				env: {
					...process.env,
					PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
					FAKE_LOG: logFile,
					FAKE_STATE: stateDir,
				},
			},
			(error, stdout) => resolve({ code: error && typeof error.code === "number" ? error.code : error ? 1 : 0, stdout }),
		);
	});
	const lastLine = JSON.parse(stdout.trim().split("\n").pop() ?? "{}") as Record<string, unknown>;
	return {
		code,
		log: fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n") : [],
		env: fs.readFileSync(envFile, "utf8"),
		lastLine,
	};
}

const indexOf = (log: string[], needle: string) => log.findIndex((line) => line.includes(needle));

describe("pim.sh update rollout order", () => {
	it("stops the runner before recreating the stack, and tolerates a runner that is not running", async () => {
		const run = await runUpdate({ failStop: true });
		expect(run.code, run.log.join("\n")).toBe(0);
		expect(run.lastLine).toMatchObject({ event: "pim.update", result: "updated" });
		const stop = indexOf(run.log, "stop runner");
		const up = indexOf(run.log, " up ");
		expect(stop).toBeGreaterThanOrEqual(0);
		expect(up).toBeGreaterThan(stop);
		expect(run.env).toContain("PIM_IMAGE=ghcr.io/ajac-zero/pim:stable@sha256:backendnew");
		expect(run.env).toContain("PIM_SANDBOXD_IMAGE=ghcr.io/ajac-zero/pim-sandboxd:stable@sha256:sandboxnew");
	});

	it("rolls the whole stack back up on the previous images when the switch fails", async () => {
		const run = await runUpdate({ failUp: true });
		expect(run.code).toBe(1);
		expect(run.lastLine).toMatchObject({ event: "pim.update", result: "rolled_back" });
		const stop = indexOf(run.log, "stop runner");
		const ups = run.log.map((line, i) => (line.includes(" up ") ? i : -1)).filter((i) => i >= 0);
		expect(stop).toBeGreaterThanOrEqual(0);
		expect(ups).toHaveLength(2);
		expect(ups[0]).toBeGreaterThan(stop);
		// The second `up` is the rollback: with no service list it brings sandboxd and the
		// stopped runner back together, on the previous images the pins were restored to.
		expect(run.log[ups[1]!]).not.toContain("sandboxd");
		expect(run.env).toContain("PIM_IMAGE=ghcr.io/ajac-zero/pim:stable@sha256:backendold");
		expect(run.env).toContain("PIM_SANDBOXD_IMAGE=ghcr.io/ajac-zero/pim-sandboxd:stable@sha256:sandboxold");
	});
});
