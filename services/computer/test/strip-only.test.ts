import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

// pim-computer runs as `node pim-computer.ts` on a person's machine, where Node only strips types:
// syntax that needs a transpiler (parameter properties, enums, namespaces) crashes it at startup.
const computer = (file: string) => fileURLToPath(new URL(`../${file}`, import.meta.url));

describe("Node's strip-only TypeScript mode", () => {
	test.each(["host-commands.ts", "unkernel-runtime.ts", "managed-computer.ts", "pimos-runtime.ts", "guest-terminal.ts", "wayland-media.ts", "desktop-driver.ts", "pimos-hooks.ts", "macos-outpost.ts", "outpost-control.ts", "coding-workspace.ts", "pim-computer.ts", "bin/pim-cli.ts"])("imports %s", (file) => {
		const result = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(computer(file))})`], {
			encoding: "utf8",
			timeout: 20_000,
		});
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
	});
});
