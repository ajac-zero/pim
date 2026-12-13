import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, "../..");

/** Builds the Worker exactly as a deploy would, without deploying: `wrangler deploy --dry-run` into a fresh directory. */
export async function buildWorker(): Promise<{ dir: string; output: string }> {
	const dir = await mkdtemp(join(tmpdir(), "pim-worker-bundle-"));
	const wrangler = join(packageRoot, "node_modules/.bin/wrangler");
	const { stdout, stderr } = await run(wrangler, ["deploy", "--dry-run", "--outdir", dir], { cwd: packageRoot, timeout: 280_000, maxBuffer: 16 * 1024 * 1024 });
	return { dir, output: `${stdout}\n${stderr}` };
}
