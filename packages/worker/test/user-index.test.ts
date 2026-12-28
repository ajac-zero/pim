/** `UserIndexDO` in real workerd (Miniflare): SQLite FTS5 in a Durable Object, RPC with a guard callback, and what survives a restart. */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { UserIndexDO } from "../src/do/user-index.ts";
import { FakeDOContext } from "./support/fakes.ts";
import type { Call } from "./support/user-index-entry.ts";

const packageRoot = resolve(import.meta.dirname, "..");
const F1 = "0f0f0f0f-0000-4000-8000-000000000001";
const F2 = "0f0f0f0f-0000-4000-8000-000000000002";

let dir = "";
let mf: Miniflare;

async function start(): Promise<Miniflare> {
	const started = new Miniflare({
		modules: [{ type: "ESModule", path: `${dir}/out/user-index-entry.js`, contents: await readFile(`${dir}/out/user-index-entry.js`, "utf8") }],
		modulesRoot: `${dir}/out`,
		compatibilityFlags: ["nodejs_compat"],
		compatibilityDate: "2025-04-01",
		durableObjects: { USER_INDEX: { className: "UserIndexDO", useSQLite: true } },
		durableObjectsPersist: `${dir}/state`,
	});
	await started.ready;
	return started;
}

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "pim-user-index-"));
	// A configuration of the test's own: the deployment's has no search binding.
	await writeFile(join(dir, "wrangler.json"), JSON.stringify({ name: "pim-user-index-test", main: join(packageRoot, "test/support/user-index-entry.ts"), compatibility_date: "2025-04-01", compatibility_flags: ["nodejs_compat"] }));
	await promisify(execFile)(join(packageRoot, "node_modules/.bin/wrangler"), ["deploy", "--dry-run", "--config", join(dir, "wrangler.json"), "--outdir", join(dir, "out")], { cwd: packageRoot, timeout: 280_000 });
	mf = await start();
}, 300_000);

afterAll(async () => {
	await mf?.dispose();
	if (dir) await rm(dir, { recursive: true, force: true });
});

const call = async (body: Call): Promise<any> => (await mf.dispatchFetch("http://test/", { method: "POST", body: JSON.stringify(body) })).json();
const consume = (seq: number, changes: unknown[], familyId = F1, ownerId = "o_ana") => call({ method: "consume", message: { v: 1, ownerId, familyId, seq, changes } });
const rpc = (method: Call["method"], args: unknown[], name = "search:o_ana") => call({ method, args, name });
const search = (query: string, truth: Call["truth"], name = "search:o_ana", ownerId = "o_ana") => call({ method: "search", name, args: [ownerId, { query }], truth });

const chat = (chatId: string, title: string) => ({ type: "chat.upsert", chatId, agentId: "a_1", title, archived: false, updatedAt: 1 });
const message = (chatId: string, messageId: string, text: string) => ({ type: "message.upsert", chatId, messageId, role: "user", text, updatedAt: 2 });
const truthOf = (messages: Record<string, string>) => ({ c1: { agentId: "a_1", title: "Birds", archived: false, messages: Object.fromEntries(Object.entries(messages).map(([id, text]) => [id, { role: "user" as const, text }])) } });

describe("UserIndexDO in workerd", () => {
	it("indexes what the transport delivers and searches it through the guard", async () => {
		expect(await consume(1, [chat("c1", "Birds"), message("c1", "1", "A grey heron at the Reunión pond")])).toEqual({ status: "applied", delivery: "ack", seq: 1 });
		expect(await search("heron reunion", truthOf({ "1": "A grey heron at the Reunión pond" }))).toEqual({
			status: "ok",
			hits: [{ chatId: "c1", messageId: "1", agentId: "a_1", title: "Birds", archived: false, role: "user", snippet: "A grey heron at the Reunión pond", updatedAt: 2, href: "/chat/c1#message-1" }],
			nextCursor: null,
		});
		expect(await search("heron", truthOf({ "1": "edited since" }))).toMatchObject({ status: "ok", hits: [] });
		expect(await search("heron", {})).toMatchObject({ status: "ok", hits: [] });
	});

	it("takes a batch at the contract's text limits", async () => {
		// Eight texts of one MiB: the longest a row holds, and the most a batch carries over RPC.
		const large = (i: number) => message("big", String(i), `gannet${i} ${"x ".repeat(512 * 1024 - 8)}`);
		expect(await consume(1, [chat("big", "Big"), ...Array.from({ length: 7 }, (_, i) => large(i)), message("big", "7", "gannet7")], F2, "o_cy")).toEqual({ status: "applied", delivery: "ack", seq: 1 });
		expect(await consume(2, [message("big", "3", "replaced"), { type: "message.delete", chatId: "big", messageId: "4" }], F2, "o_cy")).toEqual({ status: "applied", delivery: "ack", seq: 2 });
	});

	it("takes a deleted message's words out of the index's pages as it is delivered", async () => {
		const pagesWith = async () => (await call({ method: "stored", name: "search:o_el", args: ["zzwimbrel"] })).pagesWithWord;
		await consume(1, [chat("c1", "Birds"), message("c1", "1", "zzwimbrel")], F1, "o_el");
		expect(await pagesWith()).toBeGreaterThan(0);
		await consume(2, [{ type: "message.delete", chatId: "c1", messageId: "1" }], F1, "o_el");
		expect(await pagesWith()).toBe(0);
	});

	it("is reached by RPC only", async () => {
		const answer = await rpc("fetch", []);
		expect(answer.thrown).toMatch(/fetch/i);
		expect(JSON.stringify(answer)).not.toMatch(/heron/);
	});

	it("answers gaps and duplicates, and rolls a refused batch back", async () => {
		expect(await consume(3, [])).toEqual({ status: "gap", delivery: "retry", seq: 1, replayFrom: 2 });
		expect(await consume(1, [chat("c1", "Birds"), message("c1", "1", "A grey heron at the Reunión pond")])).toEqual({ status: "duplicate", delivery: "ack", seq: 1 });
		expect(await consume(1, [message("c2", "1", "smuggled ibis"), message("c1", "9", "intruding ibis")], F2)).toMatchObject({ status: "rejected", reason: "chat_family_conflict" });
		// Had the first change stayed, this would be another family's chat.
		expect(await consume(2, [message("c2", "1", "stork")])).toEqual({ status: "applied", delivery: "ack", seq: 2 });
		expect(await consume(3, [{ type: "message.upsert" }])).toMatchObject({ status: "rejected", reason: "invalid", delivery: "set_aside" });
	});

	it("belongs to the owner it is named for", async () => {
		expect(await rpc("apply", [{ v: 1, ownerId: "o_bo", familyId: F1, seq: 3, changes: [] }])).toMatchObject({ status: "rejected", reason: "owner_mismatch" });
		expect(await search("heron", truthOf({}), "search:o_ana", "o_bo")).toMatchObject({ status: "rejected", reason: "owner_mismatch" });
		expect(await rpc("apply", [{ v: 1, ownerId: "o_ana", familyId: F1, seq: 1, changes: [] }], "runner:o_ana")).toMatchObject({ status: "rejected", reason: "owner_mismatch" });
		// Another owner's object is another index.
		expect(await search("heron", truthOf({ "1": "A grey heron at the Reunión pond" }), "search:o_bo", "o_bo")).toEqual({ status: "ok", hits: [], nextCursor: null });
	});

	it("rebuilds, and keeps index, watermark and owner across a restart", async () => {
		const { rebuildId } = await rpc("beginRebuild", ["o_ana", F1, 2]);
		expect(await rpc("stageSnapshot", ["o_ana", F1, rebuildId, [chat("c1", "Birds"), message("c1", "2", "an egret")]])).toEqual({ status: "ok" });
		expect(await rpc("sealRebuild", ["o_ana", F1, rebuildId])).toEqual({ status: "ok", replayFrom: 3, through: 2 });
		expect(await consume(3, [message("c1", "3", "a bittern")])).toEqual({ status: "applied", delivery: "ack", seq: 3 });
		expect(await rpc("commitRebuild", ["o_ana", F1, rebuildId])).toEqual({ status: "committed", seq: 3 });

		await mf.dispose();
		mf = await start();

		const truth = truthOf({ "1": "A grey heron at the Reunión pond", "2": "an egret", "3": "a bittern" });
		expect((await search("egret", truth)).hits).toMatchObject([{ messageId: "2" }]);
		expect((await search("bittern", truth)).hits).toMatchObject([{ messageId: "3" }]);
		expect((await search("heron", truth)).hits).toEqual([]);
		expect(await consume(5, [])).toEqual({ status: "gap", delivery: "retry", seq: 3, replayFrom: 4 });
		expect(await consume(4, [], F1, "o_ana")).toEqual({ status: "applied", delivery: "ack", seq: 4 });
	});

	it("never acknowledges what only a rebuild holds, across restarts and a replaced rebuild", async () => {
		const name = "search:o_di";
		const sixth = () => consume(6, [message("c1", "6", "a sixth curlew")], F1, "o_di");
		const staged = { status: "staged", delivery: "retry", seq: 1 };
		const rebuild = async (): Promise<string> => {
			const { rebuildId } = await rpc("beginRebuild", ["o_di", F1, 5], name);
			await rpc("stageSnapshot", ["o_di", F1, rebuildId, [chat("c1", "Birds")]], name);
			return rebuildId;
		};
		expect(await consume(1, [chat("c1", "Birds")], F1, "o_di")).toEqual({ status: "applied", delivery: "ack", seq: 1 });
		await rpc("sealRebuild", ["o_di", F1, await rebuild()], name);
		expect(await sixth()).toEqual(staged);
		await mf.dispose();
		mf = await start();
		expect(await sixth()).toEqual(staged);
		const replacement = await rebuild();
		expect(await sixth()).toEqual({ status: "gap", delivery: "retry", seq: 1, replayFrom: 2 });
		await rpc("sealRebuild", ["o_di", F1, replacement], name);
		expect(await sixth()).toEqual(staged);
		expect(await rpc("commitRebuild", ["o_di", F1, replacement], name)).toEqual({ status: "committed", seq: 6 });
		expect(await sixth()).toEqual({ status: "duplicate", delivery: "ack", seq: 6 });
		expect((await search("curlew", truthOf({ "6": "a sixth curlew" }), name, "o_di")).hits).toMatchObject([{ messageId: "6" }]);
	});

	it("reclaims a large family, then a large deleted chat, by alarm, picking up after being killed part way", { timeout: 240_000 }, async () => {
		const name = "search:o_big";
		const stored = (word = "") => call({ method: "stored", name, args: [word] }) as Promise<{ docs: number; remnants: number; pending: number; pagesWithWord: number }>;
		const pages = 30;
		const page = (n: number, word: string) => Array.from({ length: 999 }, (_, i) => message("big", String(n * 999 + i), `${word} ${n * 999 + i}`));
		for (let n = 0; n < pages; n++) expect(await consume(n + 1, [chat("big", "Big"), ...page(n, "plover")], F1, "o_big")).toMatchObject({ status: "applied" });
		const { rebuildId } = await rpc("beginRebuild", ["o_big", F1, pages], name);
		for (let n = 0; n < pages; n++) expect(await rpc("stageSnapshot", ["o_big", F1, rebuildId, [chat("big", "Big"), ...page(n, "dunlin")]], name)).toEqual({ status: "ok" });
		await rpc("sealRebuild", ["o_big", F1, rebuildId], name);
		const rows = pages * 999 + 1;
		expect(await stored()).toMatchObject({ docs: 2 * rows, remnants: 0, pending: 0 });
		expect(await rpc("commitRebuild", ["o_big", F1, rebuildId], name)).toEqual({ status: "committed", seq: pages });

		// Kill the runtime whenever the alarms have made some progress, and count on the next one to carry on.
		let kills = 0;
		let left = (await stored()).remnants;
		expect(left).toBeGreaterThan(rows / 2);
		const deadline = Date.now() + 200_000;
		while (left > 0 && Date.now() < deadline) {
			const now = (await stored()).remnants;
			expect(now).toBeLessThanOrEqual(left);
			if (kills < 3 && now < left && now > 0) {
				// A live write and a search are served between chunks.
				expect(await consume(pages + 1 + kills, [message("big", `during${kills}`, "sanderling")], F1, "o_big")).toMatchObject({ status: "applied" });
				expect((await search("sanderling", { big: { agentId: "a_1", title: "Big", archived: false, messages: { [`during${kills}`]: { role: "user", text: "sanderling" } } } }, name, "o_big")).hits).toHaveLength(1);
				await mf.dispose();
				mf = await start();
				kills++;
				const after = (await stored()).remnants;
				expect(after).toBeLessThanOrEqual(now);
				expect(after, "work was left to resume").toBeGreaterThan(0);
				left = after;
			} else left = now;
		}
		expect(kills).toBe(3);
		const settled = async () => {
			while ((await stored()).pending > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
		};
		await settled();
		expect(await stored()).toMatchObject({ docs: rows + 3, remnants: 0, pending: 0 });

		// Deleting the chat hides all of it in that delivery, and the alarms remove the rows afterwards.
		const said = { big: { agentId: "a_1", title: "Big", archived: false, messages: { needle: { role: "user" as const, text: "zzphalarope" } } } };
		expect(await consume(pages + 4, [message("big", "needle", "zzphalarope")], F1, "o_big")).toMatchObject({ status: "applied" });
		expect((await search("zzphalarope", said, name, "o_big")).hits).toHaveLength(1);
		expect((await stored("zzphalarope")).pagesWithWord).toBeGreaterThan(0);
		expect(await consume(pages + 5, [{ type: "chat.delete", chatId: "big" }], F1, "o_big")).toMatchObject({ status: "applied", delivery: "ack" });
		expect((await search("zzphalarope", said, name, "o_big")).hits).toEqual([]);
		const hidden = await stored();
		expect(hidden.docs).toBeGreaterThan(rows / 2);
		await mf.dispose();
		mf = await start();
		expect((await stored()).docs, "work was left to resume").toBeGreaterThan(1);
		await settled();
		// The chat's tombstone, and not a trace of its words.
		expect(await stored("zzphalarope")).toEqual({ docs: 1, remnants: 0, pending: 0, pagesWithWord: 0 });
	});

	it("finishes a many-step cleanup with no further requests, and takes up one whose alarm was lost", { timeout: 60_000 }, async () => {
		const stored = (name: string) => call({ method: "stored", name, args: [] });
		const quiet = () => new Promise((resolve) => setTimeout(resolve, 3_000));
		// 1,000 rows: twenty steps.
		const load = (owner: string) => consume(1, [chat("c1", "Birds"), ...Array.from({ length: 999 }, (_, i) => message("c1", String(i), `knot ${i}`))], F1, owner);
		const drop = { v: 1, familyId: F1, seq: 2, changes: [{ type: "chat.delete", chatId: "c1" }] };

		await load("o_fay");
		await consume(2, drop.changes, F1, "o_fay");
		// Nothing asks the object anything until it should be done.
		await quiet();
		expect(await stored("search:o_fay")).toMatchObject({ docs: 1, pending: 0 });

		await load("o_gil");
		expect(await call({ method: "applyThenLoseAlarm", name: "search:o_gil", args: [{ ...drop, ownerId: "o_gil" }] })).toMatchObject({ status: "applied" });
		await quiet();
		// The alarm is reported, its time has passed, and the cleanup has stopped.
		const lost = await call({ method: "armed", name: "search:o_gil", args: [] });
		expect(lost.at).not.toBeNull();
		expect(lost.at).toBeLessThan(lost.now);
		expect(await stored("search:o_gil")).toMatchObject({ pending: 1 });
		// One delivery arms another, and that is enough.
		await consume(3, [], F1, "o_gil");
		await quiet();
		expect(await stored("search:o_gil")).toMatchObject({ docs: 1, pending: 0 });
	});
});

describe("UserIndexDO's cleanup alarm", () => {
	afterAll(() => vi.useRealTimers());

	it("is set ahead of the clock, is left alone while still ahead, and is replaced once its time has come", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: 1_000 });
		const db = new DatabaseSync(":memory:");
		const ctx = new FakeDOContext();
		ctx.id = { name: "search:o_ana" };
		Object.assign(ctx.storage, {
			sql: {
				exec(query: string, ...bindings: (string | number | null)[]) {
					const rows = db.prepare(query).all(...bindings);
					return { toArray: () => rows };
				},
			},
			transactionSync<T>(run: () => T): T {
				db.exec("BEGIN");
				const result = run();
				db.exec("COMMIT");
				return result;
			},
		});
		const open = () => new UserIndexDO(ctx as never, {});
		const object = open();
		const { storage } = ctx;
		const send = (seq: number, changes: unknown[]) => object.apply({ v: 1, ownerId: "o_ana", familyId: F1, seq, changes: changes as never });

		await send(1, [chat("c1", "Birds"), ...Array.from({ length: 120 }, (_, i) => message("c1", String(i), `knot ${i}`))]);
		expect(storage.alarmCalls).toEqual([]);
		await send(2, [{ type: "chat.delete", chatId: "c1" }]);
		expect(storage.alarmCalls).toEqual([1_010]);
		vi.setSystemTime(1_009);
		await send(3, []);
		expect(storage.alarmCalls).toEqual([1_010]);
		// Due, and still reported: what a lost alarm looks like.
		vi.setSystemTime(1_010);
		await send(4, []);
		expect(storage.alarmCalls).toEqual([1_010, 1_020]);
		// An object waking to a lost one arms another too.
		vi.setSystemTime(5_000);
		open();
		await new Promise(setImmediate);
		expect(storage.alarm).toBe(5_010);

		// Each run of the handler, at the very time it was set for, arms a later one until nothing is left.
		const ran: number[] = [];
		while (storage.alarm !== null) {
			vi.setSystemTime(storage.alarm);
			ran.push(storage.alarm);
			storage.alarm = null; // as workerd reports it while the handler runs
			await object.alarm();
			expect(ran.length).toBeLessThan(10);
		}
		// Three chunks of 50 rows at most, and one step that finds none left.
		expect(ran).toEqual([5_010, 5_020, 5_030, 5_040]);
		expect(db.prepare("SELECT count(*) AS rows FROM sink_doc").get()).toEqual({ rows: 1 });
	});
});
