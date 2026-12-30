/**
 * The search export in real workerd (Miniflare): pi on a Durable Object's own SQLite, its alarm, a real queue, the
 * consumer, `UserIndexDO` and a guarded search, through outages and a restart of the whole runtime.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Call, Command } from "./support/search-export-entry.ts";

const packageRoot = resolve(import.meta.dirname, "..");
const FAMILY = "0f0f0f0f-0000-4000-8000-000000000001";
const OTHER_FAMILY = "0f0f0f0f-0000-4000-8000-000000000002";
const OLD_FAMILY = "0f0f0f0f-0000-4000-8000-000000000003";
const C = "dddddddd-0000-4000-8000-000000000004";
const D = "eeeeeeee-0000-4000-8000-000000000005";
const A = "aaaaaaaa-0000-4000-8000-000000000001";
const FORK = "cccccccc-0000-4000-8000-000000000003";
const B = "bbbbbbbb-0000-4000-8000-000000000002";

let dir = "";
let mf: Miniflare;

async function start(): Promise<Miniflare> {
	const started = new Miniflare({
		modules: [{ type: "ESModule", path: `${dir}/out/search-export-entry.js`, contents: await readFile(`${dir}/out/search-export-entry.js`, "utf8") }],
		modulesRoot: `${dir}/out`,
		compatibilityFlags: ["nodejs_compat"],
		// pi needs FinalizationRegistry, which workerd has from this date.
		compatibilityDate: "2025-05-05",
		durableObjects: { USER_INDEX: { className: "UserIndexDO", useSQLite: true }, FAMILY: { className: "FamilyDO", useSQLite: true } },
		durableObjectsPersist: `${dir}/state`,
		queueProducers: { SEARCH_QUEUE: "search" },
		queueConsumers: { search: { maxBatchSize: 3, maxBatchTimeout: 0.05, maxRetries: 1 } },
	});
	await started.ready;
	return started;
}

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "pim-search-export-"));
	// A configuration of the test's own: the deployment's has no search bindings.
	await writeFile(join(dir, "wrangler.json"), JSON.stringify({ name: "pim-search-export-test", main: join(packageRoot, "test/support/search-export-entry.ts"), compatibility_date: "2025-05-05", compatibility_flags: ["nodejs_compat"] }));
	await promisify(execFile)(join(packageRoot, "node_modules/.bin/wrangler"), ["deploy", "--dry-run", "--config", join(dir, "wrangler.json"), "--outdir", join(dir, "out")], { cwd: packageRoot, timeout: 280_000 });
	mf = await start();
}, 300_000);

afterAll(async () => {
	await mf?.dispose();
	if (dir) await rm(dir, { recursive: true, force: true });
});

const call = async (body: Call): Promise<any> => {
	const response = await mf.dispatchFetch("http://test/", { method: "POST", body: JSON.stringify(body) });
	const answer = (await response.json()) as { thrown?: string };
	if (answer.thrown) throw new Error(answer.thrown);
	return answer;
};

const app: Record<string, { agentId: string | null; title: string; archived: boolean }> = {};
let version = 0;
const change = (chatId: string, title: string, deleted = false) => {
	app[chatId] = { agentId: "a_wren", title, archived: false };
	const result = call({ call: "accept", ownerId: "o_ana", familyId: FAMILY, metadata: { ...app[chatId], ownerId: "o_ana", chatId, version: ++version, deleted, updatedAt: version } });
	if (deleted) delete app[chatId];
	return result;
};
const run = (command: Command, familyId = FAMILY, ownerId = "o_ana") => call({ call: "command", ownerId, familyId, command });
const health = async (familyId = FAMILY, ownerId = "o_ana") => (await call({ call: "now", ownerId, familyId, command: { do: "health" } })).result;
const settled = (familyId = FAMILY) =>
	vi.waitFor(
		async () => {
			const state = await health(familyId);
			expect(state).toMatchObject({ status: "ok", logBytes: 0, sourceLag: 0, rebuild: null, queued: 0 });
			return state;
		},
		{ timeout: 30_000, interval: 100 },
	);
const search = async (query: string, ownerId = "o_ana", familyId = FAMILY) => (await call({ call: "search", ownerId, familyId, query, app })).hits as { chatId: string; role?: string; title: string; snippet?: string }[];
const chatsWith = async (query: string) => (await search(query)).map((hit) => hit.chatId).sort();

describe("the search export in workerd", () => {
	it("carries what pi writes to the owner's index through the alarm and the queue", { timeout: 90_000 }, async () => {
		await run({ do: "newChat", chatId: A });
		await change(A, "Tide tables");
		await run({ do: "say", chatId: A, text: "when is high water at Plover Quay", replies: [{ tool: "toolarg-knot" }, "noon, says the curlew table"] });
		// Too long for a queue message here, so it travels as a reference.
		await run({ do: "say", chatId: A, text: `a very long sanderling ${"reed ".repeat(800)}`, replies: ["noted"] });
		await run({ do: "fork", chatId: FORK, from: A });
		await change(FORK, "Tide tables, again");
		await run({ do: "say", chatId: FORK, text: "on the fork: phalarope", replies: ["fork reply"] });
		await settled();

		expect(await search("curlew")).toMatchObject([{ chatId: A, role: "assistant", title: "Tide tables" }]);
		expect(await chatsWith("plover")).toEqual([A]);
		expect(await chatsWith("sanderling")).toEqual([A]);
		expect(await chatsWith("phalarope")).toEqual([FORK]);
		expect(await search("capercaillie")).toEqual([]);
		expect(await search("knot")).toEqual([]);
		expect(await search("plover", "o_bob")).toEqual([]);
		expect((await call({ call: "counts" })).references).toBeGreaterThan(0);

		await run({ do: "retract", chatId: A, after: "noon, says" });
		await change(A, "Tides");
		await settled();
		expect(await search("sanderling")).toEqual([]);
		expect((await search("curlew")).map((hit) => hit.title)).toEqual(["Tides"]);
	});

	it("loses nothing when the queue, the index or the whole runtime goes away", { timeout: 90_000 }, async () => {
		await call({ call: "faults", set: { indexDown: true } });
		await run({ do: "say", chatId: A, text: "a godwit during the outage", replies: ["noted"] });
		await vi.waitFor(async () => expect((await health()).attempts).toBeGreaterThanOrEqual(3), { timeout: 30_000, interval: 100 });
		expect(await health()).toMatchObject({ status: "lagging" });
		await call({ call: "faults", set: { indexDown: false } });
		await settled();
		expect(await chatsWith("godwit")).toEqual([A]);

		// The queue swallows everything, and one more commit is never even read: then the runtime stops.
		await call({ call: "faults", set: { queueLost: true } });
		await run({ do: "say", chatId: A, text: "a lost ruff", replies: ["noted"] });
		await vi.waitFor(async () => expect((await health()).attempts).toBeGreaterThanOrEqual(1), { timeout: 30_000, interval: 100 });
		await call({ call: "now", ownerId: "o_ana", familyId: FAMILY, command: { do: "say", chatId: A, text: "an unread stint", replies: ["noted"] } });
		await mf.dispose();
		mf = await start();
		await settled();
		expect(await chatsWith("ruff")).toEqual([A]);
		expect(await chatsWith("stint")).toEqual([A]);
	});

	it("recovers a family trimmed before search opened it, across restarts, and publishes nothing before its metadata", { timeout: 90_000 }, async () => {
		const now = async (command: Command) => (await call({ call: "now", ownerId: "o_ana", familyId: OLD_FAMILY, command })).result;
		await now({ do: "newChat", chatId: C });
		await now({ do: "newChat", chatId: D });
		for (const word of ["shoveler", "garganey", "pochard"]) await now({ do: "say", chatId: C, text: `an old ${word}`, replies: [{ tool: `toolarg-${word}` }, `seen ${word}`] });
		await now({ do: "say", chatId: C, text: "a retracted ouzel", replies: ["reply brambling"] });
		await now({ do: "retract", chatId: C, after: "seen pochard" });
		await now({ do: "say", chatId: D, text: "a deleted corncrake", replies: ["noted"] });
		await now({ do: "forgetSearch" });
		await mf.dispose();
		mf = await start();

		await vi.waitFor(async () => expect(await health(OLD_FAMILY)).toMatchObject({ status: "incomplete", awaitingMetadata: 2 }), { timeout: 30_000, interval: 100 });
		expect(await now({ do: "awaiting" })).toEqual([C, D]);
		// Counted since the restart: nothing left the family.
		expect((await call({ call: "counts" })).published).toBe(0);
		const describe = (chatId: string, deleted: boolean) => {
			if (!deleted) app[chatId] = { agentId: null, title: "Old notes", archived: false };
			return call({ call: "accept", ownerId: "o_ana", familyId: OLD_FAMILY, metadata: { ownerId: "o_ana", chatId, version: 1, deleted, agentId: null, title: "Old notes", archived: false, updatedAt: 1 } });
		};
		await describe(D, true);
		await describe(C, false);
		// Stopped with the chat's entries still to read.
		await mf.dispose();
		mf = await start();
		await settled(OLD_FAMILY);

		// The person's message and the reply, each shown only as this family's storage holds it now.
		const found = async (word: string) => (await search(word, "o_ana", OLD_FAMILY)).map((hit) => hit.chatId);
		for (const word of ["shoveler", "garganey", "pochard"]) expect(await found(word), word).toEqual([C, C]);
		for (const word of ["toolarg-shoveler", "ouzel", "brambling", "corncrake", "capercaillie"]) expect(await found(word), word).toEqual([]);
	});

	it("rebuilds from the family and keeps a deleted chat deleted", { timeout: 90_000 }, async () => {
		await change(FORK, "Tide tables, again", true);
		await run({ do: "rebuild" });
		await settled();
		expect(await chatsWith("godwit")).toEqual([A]);
		expect(await search("phalarope")).toEqual([]);

		// A second family of the same owner feeds the same index on its own sequence.
		await run({ do: "newChat", chatId: B }, OTHER_FAMILY);
		app[B] = { agentId: null, title: "Second family", archived: false };
		await call({ call: "accept", ownerId: "o_ana", familyId: OTHER_FAMILY, metadata: { ...app[B], ownerId: "o_ana", chatId: B, version: 1, deleted: false, updatedAt: 1 } });
		await run({ do: "say", chatId: B, text: "a smew elsewhere", replies: ["noted"] }, OTHER_FAMILY);
		await settled(OTHER_FAMILY);
		expect((await call({ call: "search", ownerId: "o_ana", familyId: OTHER_FAMILY, query: "smew", app })).hits).toMatchObject([{ chatId: B, agentId: "_default" }]);
		await expect(call({ call: "accept", ownerId: "o_ana", familyId: FAMILY, metadata: { ownerId: "o_bob", chatId: A, version: 99, deleted: true, agentId: null, title: null, archived: false, updatedAt: 1 } })).rejects.toThrow("another owner");
	});
});
