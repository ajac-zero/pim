/**
 * `SqlitePiStorage` in real workerd (Miniflare), on a SQLite-backed Durable Object's own storage: pi's Harness, the
 * row limit, rollback through `transactionSync`, fencing, and a restart of the whole runtime over the same files.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";

let dir: string;
let script: string;
let running: Miniflare | undefined;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "pim-sqlite-workerd-"));
	const built = await build({
		entryPoints: [join(import.meta.dirname, "support/sqlite-worker.ts")],
		bundle: true,
		write: false,
		format: "esm",
		platform: "neutral",
		conditions: ["workerd", "worker", "browser"],
		mainFields: ["module", "main"],
		external: ["node:*"],
		logLevel: "silent",
	});
	script = built.outputFiles[0]!.text;
}, 120_000);

afterAll(async () => {
	await running?.dispose();
	await rm(dir, { recursive: true, force: true });
});

/** A fresh workerd over the same Durable Object files. */
async function start(): Promise<(step: string) => Promise<any>> {
	await running?.dispose();
	const miniflare = new Miniflare({
		// Listed by hand: the bundle has dynamic imports Miniflare cannot follow from the script.
		modules: [{ type: "ESModule", path: "index.js", contents: script }],
		// pi uses FinalizationRegistry as it loads, which workerd has from this date.
		compatibilityDate: "2025-05-05",
		compatibilityFlags: ["nodejs_compat"],
		durableObjects: { FAMILY: { className: "Family", useSQLite: true } },
		durableObjectsPersist: dir,
	});
	running = miniflare;
	return async (step) => {
		const response = await miniflare.dispatchFetch(`http://family/${step}`);
		const body = (await response.json()) as { error?: string };
		if (response.status !== 200) throw new Error(body.error);
		return body;
	};
}

it("runs pi on a Durable Object's SQLite, within its limits, and finds it all again after a restart", { timeout: 120_000 }, async () => {
	const first = await start();
	const turn = await first("turn");
	const asked = ["user: which tea?", "system: ", "assistant: toolCall", "toolResult: found", "assistant: black tea"];
	expect(turn.root).toEqual(asked);
	expect(turn.forkTexts).toEqual([...asked, "user: and another?", "assistant: green, on the fork"]);
	expect(turn.commits).toBeGreaterThan(5);
	expect(turn.work).toBe(turn.commits); // one enqueued row per commit, in the commit's transaction

	const limits = await first("limits");
	expect(limits.rowLimit).toMatch(/too ?big/i);
	expect(limits.read).toBe(true);
	expect(limits.hook).toEqual({ kind: "refused", stored: 0, rolledBack: true });
	expect(limits.unknown).toEqual({ kind: "refused", stored: 1 });
	expect(limits.fenced).toBe("OwnershipLost");

	const second = await start();
	const after = await second("reread");
	expect(after.epoch).toBe(limits.epoch + 1);
	expect(after.conversations).toEqual(expect.arrayContaining([1, turn.fork]));
	expect(after.commits).toBeGreaterThan(turn.commits);
	expect(after.rootTexts).toEqual(["user", "system", "assistant", "toolResult", "assistant"]);
	expect(after.big).toBe(true);
	expect(after.trims).toBeGreaterThan(1);
	expect(after.left).toBe(after.commits - after.through);
	expect(after.nextId).toBeGreaterThan(limits.big);
});
