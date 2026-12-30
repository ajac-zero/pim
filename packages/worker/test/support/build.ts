import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, "../..");

/** The date the Worker deploys with, so the tests run it as it deploys. */
export const compatibilityDate = /"compatibility_date": "([^"]+)"/.exec(readFileSync(join(packageRoot, "wrangler.jsonc"), "utf8"))![1]!;

/**
 * Builds the Worker exactly as a deploy would, without deploying: `wrangler deploy --dry-run`
 * into a fresh directory. `--containers-rollout none` keeps the proof bundle-only: Wrangler
 * 4.173.1 otherwise builds the sandboxd container image (needs a Docker daemon) even for a
 * dry run, and the image build is a deploy-time step, not part of proving this bundle.
 */
export async function buildWorker(): Promise<{ dir: string; output: string }> {
	const dir = await mkdtemp(join(tmpdir(), "pim-worker-bundle-"));
	const wrangler = join(packageRoot, "node_modules/.bin/wrangler");
	const { stdout, stderr } = await run(wrangler, ["deploy", "--dry-run", "--containers-rollout", "none", "--outdir", dir], { cwd: packageRoot, timeout: 280_000, maxBuffer: 16 * 1024 * 1024 });
	return { dir, output: `${stdout}\n${stderr}` };
}
