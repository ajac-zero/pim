import { defineConfig } from "vitest/config";

// Run from the repository root after installing both the platform and Notes.
export default defineConfig({
  test: {
    environment: "node",
    include: ["apps/notes-v2/integration/*.test.ts"],
  },
});
