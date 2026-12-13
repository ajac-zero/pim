import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The unit tests run on Node with fakes for the bindings and Durable Object storage;
// `cloudflare:workers` resolves to a shim holding the context and env. The local
// workerd proof is `test/workerd.test.ts`, which drives the wrangler-built bundle
// through Miniflare, and `test/bundle.test.ts`, which runs the dry-run build itself.
export default defineConfig({
	resolve: { alias: { "cloudflare:workers": fileURLToPath(new URL("./test/support/cloudflare-workers.ts", import.meta.url)) } },
	test: { include: ["test/**/*.test.ts"], testTimeout: 120_000, hookTimeout: 180_000, fileParallelism: false },
});
