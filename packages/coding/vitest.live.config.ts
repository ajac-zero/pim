import { defineConfig } from "vitest/config";

// The tests that need a real OpenSandbox stack (Docker with gVisor), which scripts/opensandbox-live.sh brings up and points them at. Their own config: the default one never picks them up.
export default defineConfig({ test: { include: ["test/live/*.live.ts"], testTimeout: 180_000, hookTimeout: 180_000, fileParallelism: false } });
