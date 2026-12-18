// Runs in Node, reading the repository: that its layout is the one the code, the images and CI say it is. A moved directory or a renamed package leaves old paths
// behind in imports, Dockerfiles, Compose files, workflows and docs; these tests fail on each of them, so a rename is finished when they pass.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error: plain JavaScript modules
import { copySources } from "./ci-scope.mjs";

const root = path.resolve(__dirname, "..");

/** The old paths kept for hosts installed before services/ existed (docs/operations.md, "Transitional paths"): the only files at the old places. */
const TRANSITIONAL = ["sandbox-manager/hostopsd/hostopsd.js", "sandbox-manager/hostopsd/install.sh", "displayd/install.sh", "displayd/src/main.js", "deploy/Dockerfile.v2"];
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 }).split("\0").filter(Boolean);
const exists = (file: string) => fs.existsSync(path.join(root, file));
const directories = (dir: string): string[] => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);

/** The tracked text files (not the lockfile or binary files) and their contents. */
const texts = tracked
	.filter((file) => file !== "pnpm-lock.yaml" && !/\.(png|jpe?g|gif|ico|webp|woff2?|ttf|otf|pdf|gz|zip|tar|wasm)$/i.test(file) && exists(file))
	.map((file) => ({ file, text: fs.readFileSync(path.join(root, file), "utf8") }))
	.filter(({ text }) => !text.includes("\0"));

describe("the repository's layout", () => {
	it("names each package for its directory, with no version in it", () => {
		for (const dir of directories("packages")) {
			const manifest = path.join(root, "packages", dir, "package.json");
			expect(dir).not.toMatch(/^v\d/);
			if (fs.existsSync(manifest)) expect(JSON.parse(fs.readFileSync(manifest, "utf8")).name, dir).toBe(`@pim/${dir}`);
		}
	});

	it("keeps the daemons under services/, and none of them at the root", () => {
		for (const dir of ["computer", "deploy-broker", "displayd", "hostopsd", "workspace-agentd", "web-host"]) {
			expect(exists(`services/${dir}`), `services/${dir}`).toBe(true);
		}
		for (const dir of ["computer", "deploy-broker", "displayd", "hostopsd", "sandbox-manager", "workspace-agentd", "web-host"]) {
			// Only the transitional launchers may remain at an old place.
			expect(tracked.filter((file) => file.startsWith(`${dir}/`) && !TRANSITIONAL.includes(file)), `${dir} at the root`).toEqual([]);
		}
		expect(exists("services/sandbox-manager")).toBe(false);
		expect(exists("workerd-runtime.d.ts")).toBe(false);
	});

	it("leaves no reference to a path that was renamed or moved", () => {
		const stale: [string, RegExp][] = [
			["a v2 package", /@pim\/v2-|packages\/v2-/],
			["the old server Dockerfile", /Dockerfile\.v2\b/],
			["a script directory named for v2", /scripts\/v2-/],
			["the old operations guide", /docs\/v2-operations|\]\(v2-operations\.md/],
			["the retired architecture notes", /docs\/architecture\//],
			["the removed sandbox-manager service directory", /services\/sandbox-manager\b/],
			// A path that starts at the repository (or `./<daemon>/...`), not one inside a container image (`/app/computer`) or after another directory.
			["a daemon at the root", /(?<![\w./${}@:-])(?:\.\/)?(computer|deploy-broker|displayd|hostopsd|sandbox-manager|workspace-agentd|web-host)\/[A-Za-z_.][\w.-]*\.(?:[cm]?[jt]sx?|sh|py|service|ya?ml|md)\b/],
		];
		const found: string[] = [];
		for (const { file, text } of texts) {
			if (TRANSITIONAL.includes(file)) continue;
			// The comments of the migrations are history: they name the files of the day, and a migration is never rewritten (checksums are verified against public.pim_schema_migrations).
			if (file === "scripts/layout.test.ts" || /^packages\/[^/]+\/(?:migrations|sql)\//.test(file)) continue;
			// The docs' section on transitional paths, and a line that says it is about one, may name the old paths.
			const body = text.replace(/^## Transitional paths\n[\s\S]*?(?=^## )/m, "").split("\n").filter((line) => !/transitional/i.test(line)).join("\n");
			for (const [what, pattern] of stale) if (pattern.test(body)) found.push(`${file}: ${what}`);
		}
		expect(found).toEqual([]);
	});

	it("resolves every relative path a source file writes into another component to a file that exists", () => {
		const missing: string[] = [];
		const own = (file: string) => file.split("/").slice(0, file.startsWith("packages/") || file.startsWith("services/") ? 2 : 1).join("/");
		for (const { file, text } of texts) {
			if (!/\.(?:[cm]?[jt]sx?|sh)$/.test(file) || file.startsWith("web/src/")) continue;
			// An assertion about the text of another file (`toContain("../x.js")`) names a path relative to that file.
			const code = text.split("\n").filter((line) => !/\.(toContain|toMatch)\(/.test(line)).join("\n");
			for (const [, literal] of code.matchAll(/["'`](\.\.\/[^"'`\s$*]*\.(?:[cm]?[jt]sx?|json|sql|sh|md|ya?ml|py))["'`]/g)) {
				const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), literal!));
				// A path that stays inside its own package or service is checked by the module system; one that leaves it is a layout fact.
				const leaves = !target.startsWith(`${own(file)}/`) && /^(packages|services|deploy|scripts|docs|web|config|patches|computer|deploy-broker|displayd|hostopsd|sandbox-manager|workspace-agentd|web-host)\//.test(target);
				if (leaves && !exists(target)) missing.push(`${file}: ${literal}`);
			}
		}
		expect(missing).toEqual([]);
	});

	it("keeps the transitional launchers working: each names the new path it forwards to, and the Dockerfile at its old name is the new one", () => {
		expect(fs.readlinkSync(path.join(root, "deploy/Dockerfile.v2"))).toBe("Dockerfile.server");
		for (const file of TRANSITIONAL.filter((f) => !f.startsWith("deploy/"))) {
			expect(exists(file), file).toBe(true);
			const text = fs.readFileSync(path.join(root, file), "utf8");
			expect(text, file).toMatch(/[Tt]ransitional/);
			const forwarded = /services\/[\w./-]+/.exec(text)?.[0];
			expect(forwarded && exists(forwarded.replace(/[`.]+$/, "")), `${file} forwards to ${forwarded}`).toBe(true);
		}
	});

	it("builds each image and Compose service from paths that exist", () => {
		const missing: string[] = [];
		for (const dockerfile of ["deploy/Dockerfile.server", "deploy/Dockerfile.web", "deploy/Dockerfile.computer", "deploy/Dockerfile.sandboxd", "deploy/Dockerfile.pimos", "services/deploy-broker/Dockerfile"]) {
			expect(exists(dockerfile), dockerfile).toBe(true);
			for (const source of copySources(dockerfile, root)) if (source !== "." && !exists(source)) missing.push(`${dockerfile}: COPY ${source}`);
		}
		for (const file of tracked.filter((f) => /^(deploy|services)\/.*compose[^/]*\.ya?ml$/.test(f))) {
			const dir = path.dirname(file);
			const text = fs.readFileSync(path.join(root, file), "utf8");
			const contexts = [...text.matchAll(/context:\s*([^\s,}]+)/g), ...text.matchAll(/^\s*build:\s*([./][^\s{]+)\s*$/gm)].map((m) => m[1]!);
			for (const context of contexts) if (!fs.existsSync(path.join(root, dir, context))) missing.push(`${file}: context ${context}`);
			for (const [, dockerfile] of text.matchAll(/dockerfile:\s*([^\s,}]+)/g)) if (!exists(dockerfile!) && !fs.existsSync(path.join(root, dir, dockerfile!))) missing.push(`${file}: dockerfile ${dockerfile}`);
		}
		expect(missing).toEqual([]);
	});

	it("runs in CI only paths that exist", () => {
		const missing: string[] = [];
		for (const file of tracked.filter((f) => /^\.github\/workflows\/.*\.ya?ml$/.test(f))) {
			const text = fs.readFileSync(path.join(root, file), "utf8");
			for (const [, token] of text.matchAll(/(?<![\w./-])((?:services|packages|scripts|deploy|web|docs)\/[\w./*@-]+)/g)) {
				const literal = token!.split("*")[0]!.replace(/[.,;:)]+$/, "");
				const target = token!.includes("*") ? literal.replace(/\/[^/]*$/, "") : literal;
				if (target && !exists(target)) missing.push(`${file}: ${token}`);
			}
		}
		expect(missing).toEqual([]);
	});

	it("runs every service's tests: the computer's in the root's Vitest project, the others' in test:daemons", () => {
		const script: string = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts["test:daemons"];
		for (const dir of directories("services")) {
			if (dir === "computer") expect(fs.readFileSync(path.join(root, "vitest.config.ts"), "utf8")).toContain("services/computer/test/");
			// sandboxd's tests are Rust (`cargo test` in services/sandboxd), not node --test.
			else if (dir === "sandboxd") expect(fs.existsSync(path.join(root, "services/sandboxd/Cargo.toml"))).toBe(true);
			else expect(script, dir).toContain(`services/${dir}/test/`);
		}
	});
});
