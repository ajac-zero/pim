import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const web = fileURLToPath(new URL("../..", import.meta.url));

/** Runs one fixture as `pnpm test` runs a test file. */
function run(fixture: string) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      `${web}node_modules/vitest/vitest.mjs`,
      "run",
      "--root",
      web,
      "--config",
      "src/test/leftovers/vitest.config.ts",
      "--reporter=default",
      fixture,
    ],
    { cwd: web, encoding: "utf8", timeout: 30_000 },
  );
  return { status, output: stdout + stderr };
}

it("waits for a test's imports before its environment is torn down", () => {
  const { status, output } = run("pending-import");
  expect(output).toContain("loaded after the test ended");
  expect(status).toBe(0);
}, 40_000);

it("fails a test file that reaches the network", () => {
  const { status, output } = run("network");
  expect(output).toContain("tests must stub what they fetch");
  expect(output).toContain("fetches without a stub: port 3000 /api/themes");
  expect(status).toBe(1);
}, 40_000);
