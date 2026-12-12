// Runs in Node, reading the repository: that no test can reach the host's real git credential helpers.
// Apple Git reads the Command Line Tools system gitconfig even when GIT_CONFIG_SYSTEM points elsewhere (verified
// with `git config --show-origin` under `env -i`); only GIT_CONFIG_NOSYSTEM=1 suppresses it. A test git env
// without it can invoke osxkeychain on macOS and pop up login-keychain prompts for fake test credentials.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 }).split("\0").filter(Boolean);
const isTestFile = (file: string) => /(^|\/)tests?\//.test(file) || /\.test\.[tj]sx?$/.test(file);
const texts = tracked
	.filter((file) => file !== "scripts/git-env.test.ts" && isTestFile(file) && /\.[tj]sx?$/.test(file) && fs.existsSync(path.join(root, file)))
	.map((file) => ({ file, text: fs.readFileSync(path.join(root, file), "utf8") }));

describe("test git environments stay hermetic", () => {
	it("sets GIT_CONFIG_NOSYSTEM wherever a test sets GIT_CONFIG_SYSTEM", () => {
		// Per occurrence, not per file: a hermetic helper elsewhere in the file must not licence a bare
		// GIT_CONFIG_SYSTEM env object here (the original checkout.test.ts bug had both in one file).
		const bareSystem = (text: string) =>
			[...text.matchAll(/GIT_CONFIG_SYSTEM/g)].some(({ index }) => !text.slice(Math.max(0, index - 500), index + 500).includes("GIT_CONFIG_NOSYSTEM"));
		const offenders = texts.filter(({ text }) => bareSystem(text)).map(({ file }) => file);
		expect(offenders).toEqual([]);
	});

	it("gives every HTTP git client in a test GIT_CONFIG_NOSYSTEM and a credential helper that answers nothing", () => {
		const offenders = texts
			.filter(({ text }) => text.includes("http.extraHeader") && /execFile\(["']git["']/.test(text))
			.filter(({ text }) => !text.includes("GIT_CONFIG_NOSYSTEM") || !text.includes("credential.helper=!true"))
			.map(({ file }) => file);
		expect(offenders).toEqual([]);
	});

	it("sets GIT_CONFIG_NOSYSTEM wherever a test drives git credential fill, approve or reject", () => {
		const offenders = texts.filter(({ text }) => /"credential",\s*"(fill|approve|reject)"/.test(text) && !text.includes("GIT_CONFIG_NOSYSTEM")).map(({ file }) => file);
		expect(offenders).toEqual([]);
	});
});
