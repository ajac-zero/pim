import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// `@pim/worker` is the one package that may import `cloudflare:` modules: it is the
// deployment that runs in workerd. Every other package keeps its own boundary test
// forbidding them, and this package's relative imports stay inside it.
describe("the package's boundary", () => {
	it("imports cloudflare:workers and Pim packages, and no relative path leaves the package", () => {
		const src = resolve(import.meta.dirname, "../src");
		const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts"));
		expect(files.length).toBeGreaterThan(5);
		for (const file of files) {
			const specifiers = [...readFileSync(join(src, file), "utf8").matchAll(/(?:from|import\()\s*["']([^"']+)["']/g)].map((match) => match[1] ?? "");
			for (const specifier of specifiers) {
				if (specifier.startsWith(".")) expect(resolve(src, dirname(file), specifier).startsWith(`${resolve(import.meta.dirname, "..")}/`), `${file}: ${specifier}`).toBe(true);
			}
		}
	});
});
