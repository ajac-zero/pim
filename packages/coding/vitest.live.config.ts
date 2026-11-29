import { defineConfig } from "vitest/config";

// The live checks against a real OpenShell gateway (test/live/*.live.ts): run by the `OpenShell live` workflow, and by hand with the OPENSHELL_LIVE_* variables its script sets.
export default defineConfig({ test: { include: ["test/live/**/*.live.ts"], testTimeout: 300_000, hookTimeout: 300_000, fileParallelism: false } });
