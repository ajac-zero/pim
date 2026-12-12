import { defineConfig } from "vitest/config";

// Its own config, so the root's Worker projects aren't picked up. Test files run side by side, each stack in its own
// database copied from the migrated template the global setup builds (test/global-setup.ts, test/stack.ts), so no file
// shares tables or advisory locks with another (both are database-scoped; roles are cluster-wide, created once when the
// template is built and never mutated by a test file). Closing a stack drops its database. Two workers on a 2-CPU orb
// (the default), four where PIM_FORGE_TEST_WORKERS says so, as CI does.
export default defineConfig({
	test: {
		globalSetup: ["test/global-setup.ts"],
		include: ["test/**/*.test.ts"],
		testTimeout: 60_000,
		hookTimeout: 120_000,
		maxWorkers: Number(process.env.PIM_FORGE_TEST_WORKERS ?? 2),
	},
});
