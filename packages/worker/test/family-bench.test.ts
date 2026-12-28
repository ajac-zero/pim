/**
 * A matched local benchmark of one streamed chat turn on the Worker's two paths, both driven as the web app drives them:
 * a signed-in `POST /api/sessions/:id/messages` to the Gate and a `chat:` topic followed on `/api/ws`, in the same
 * workerd, against the same PostgreSQL, stand-in model and WebSocket client, with the same pacing of streamed commits.
 * One chat is PostgreSQL's (made without placement, so `RunnerDO` runs it and the projector feeds `LiveRelayDO`), the
 * other was made through the Gate and so is kept in a conversation family (`RunnerDO` hands each command to its
 * `ConversationFamilyDO`, whose events reach the socket through `LiveRelayDO`). The turns alternate, so both see the same
 * machine and the same length of history. All data is made up.
 *
 * It asserts nothing about speed and is skipped unless `PIM_BENCH=1`: `pnpm --filter @pim/worker bench` with
 * `PIM_WORKERD_E2E_DATABASE_URL`. `PIM_BENCH_TURNS` (30), `PIM_BENCH_PG_DELAY_MS` (0, one way, to stand for a database a
 * network away) and `PIM_BENCH_SEARCH=1` (the family exports to search as it goes) change the run.
 *
 * What it cannot say: local SQLite's `sync()` is a disk write, where Cloudflare also waits for replicas, so the family's
 * commit times are optimistic; PostgreSQL is on the same machine and has no synchronous standby, so the baseline's are
 * too; nothing is evicted, placed or cold-started as on Cloudflare; Durable Object calls stay in one process, with no
 * network between objects; and the model is a stand-in that answers as the test writes.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "@pim/app/app";
import { Db } from "@pim/app/db";
import { S3ObjectStore } from "@pim/app/objects";
import { migrateAll } from "@pim/server/migrate";
import { Miniflare, Response } from "miniflare";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorker, compatibilityDate } from "./support/build.ts";
import { PostgresProxy, StandInModel, type Turn } from "./support/family.ts";

const adminUrl = process.env.PIM_WORKERD_E2E_DATABASE_URL ?? process.env.PIM_V2_PG_URL;
const TURNS = Number(process.env.PIM_BENCH_TURNS ?? 30);
const WARMUP = 3;
const SEARCH = process.env.PIM_BENCH_SEARCH === "1";
/** A streamed answer of this many pieces, this far apart: about a second of streaming. */
const PIECES = 40;
const PACE_MS = 25;

/** Counts what the family object does to its own SQLite, and times each runtime commit until `sync()` has confirmed it. */
const ENTRY = `
import * as built from "./index.js";
export * from "./index.js";
export default built.default;
export class ConversationFamilyDO extends built.ConversationFamilyDO {
	constructor(ctx, env) {
		super(ctx, env);
		const storage = ctx.storage;
		const exec = storage.sql.exec.bind(storage.sql);
		const transaction = storage.transactionSync.bind(storage);
		const sync = storage.sync.bind(storage);
		this.clear();
		this.commitMs = [];
		let depth = 0, receipt = false, started = 0, unsynced = [];
		storage.sql.exec = (query, ...bindings) => {
			const cursor = exec(query, ...bindings);
			if (/^\\s*(insert|update|delete)\\b/i.test(query)) this.cursors.push(cursor);
			if (query.includes("INSERT INTO pim_rt_receipts")) receipt = true;
			return cursor;
		};
		storage.transactionSync = (work) => {
			if (depth === 0) { receipt = false; started = performance.now(); }
			depth++;
			try { return transaction(work); }
			finally {
				if (--depth === 0) { this.transactions++; if (receipt) unsynced.push(performance.now() - started); }
			}
		};
		storage.sync = async () => {
			const waiting = unsynced.splice(0);
			const from = performance.now();
			await sync();
			const took = performance.now() - from;
			for (const ms of waiting) this.commitMs.push(ms + took);
		};
	}
	clear() { this.cursors = []; this.transactions = 0; }
	counted() {
		const out = { rows: this.cursors.reduce((n, cursor) => n + cursor.rowsWritten, 0), transactions: this.transactions, commitMs: this.commitMs.splice(0) };
		this.clear();
		return out;
	}
}
`;

/** A call with a `name` goes to that family object; anything else goes to the Worker as a browser would send it. */
const DRIVER = `export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const name = url.searchParams.get("name");
		if (!name) {
			const forwarded = new Request(request);
			forwarded.headers.set("host", url.host);
			return env.PIM.fetch(forwarded);
		}
		const stub = env.FAMILY.getByName(name);
		if (request.headers.get("upgrade") === "websocket") return stub.fetch(request);
		const { method, args } = await request.json();
		return Response.json((await Reflect.apply(stub[method], stub, args)) ?? null);
	},
};`;

type Counted = { rows: number; transactions: number; commitMs: number[] };
type Sample = Record<string, number>;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 60_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await wait(2);
	}
}

const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil((p / 100) * values.length) - 1)] ?? Number.NaN;
const spread = (values: number[]) => `${percentile(values, 50).toFixed(0)} / ${percentile(values, 95).toFixed(0)}`;
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

describe.skipIf(!process.env.PIM_BENCH || !adminUrl)("a chat turn: PostgreSQL against a family's SQLite", () => {
	const database = `pim_bench_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const model = new StandInModel();
	let proxy: PostgresProxy;
	let pool: pg.Pool;
	let app: App;
	let mf: Miniflare;
	let persist = "";

	const administer = async (...statements: string[]) => {
		const client = new pg.Client({ connectionString: adminUrl });
		await client.connect();
		for (const statement of statements) await client.query(statement);
		await client.end();
	};

	beforeAll(async () => {
		await administer(`CREATE DATABASE ${database}`);
		const url = new URL(adminUrl!);
		url.pathname = `/${database}`;
		pool = new pg.Pool({ connectionString: url.toString(), max: 2 }).on("error", () => {});
		await migrateAll(pool);
		app = new App(new Db(pool), new S3ObjectStore("unused", { endpoint: "http://127.0.0.1:1", region: "us-east-1", credentials: { accessKeyId: "unused", secretAccessKey: "unused" } }));
		await administer(`CREATE ROLE ${database}_login LOGIN PASSWORD 'pim' NOSUPERUSER NOBYPASSRLS IN ROLE pim_gate, pim_runtime, pim_live, pim_forge, pim_maintenance`);
		url.username = `${database}_login`;
		url.password = "pim";
		proxy = new PostgresProxy(url.toString());
		const databaseUrl = await proxy.start();
		proxy.delayMs = Number(process.env.PIM_BENCH_PG_DELAY_MS ?? 0);
		const { dir } = await buildWorker();
		const built = await readFile(`${dir}/index.js`, "utf8");
		// The family writes a streaming answer every 250 ms and the Runner every 100 ms: both at 100 here.
		const bundle = built.replace(/partialIntervalMs: 250,(\s*)outputIntervalMs: 250/, "partialIntervalMs: 100,$1outputIntervalMs: 100");
		expect(bundle).not.toBe(built);
		persist = await mkdtemp(join(tmpdir(), "pim-bench-"));
		mf = new Miniflare({
			durableObjectsPersist: persist,
			workers: [
				{ name: "driver", modules: true, script: DRIVER, compatibilityDate, serviceBindings: { PIM: "pim" }, durableObjects: { FAMILY: { className: "ConversationFamilyDO", scriptName: "pim" } } },
				{
					name: "pim",
					modules: [
						{ type: "ESModule", path: `${dir}/entry.js`, contents: ENTRY },
						{ type: "ESModule", path: `${dir}/index.js`, contents: bundle },
					],
					modulesRoot: dir,
					compatibilityDate,
					compatibilityFlags: ["nodejs_compat"],
					durableObjects: {
						FAMILY: { className: "ConversationFamilyDO", useSQLite: true },
						LIVE_RELAY: { className: "LiveRelayDO", useSQLite: true },
						MAINTENANCE: { className: "MaintenanceDO", useSQLite: true },
						RUNNER: { className: "RunnerDO", useSQLite: true },
						...(SEARCH ? { USER_INDEX: { className: "UserIndexDO", useSQLite: true } } : {}),
					},
					...(SEARCH ? { queueProducers: { SEARCH_QUEUE: "pim-search" }, queueConsumers: { "pim-search": { maxBatchSize: 10, maxBatchTimeout: 0.05, maxRetries: 5 } } } : {}),
					serviceBindings: { SELF: "pim" },
					r2Buckets: ["OBJECTS"],
					bindings: {
						PIM_DATABASE_URL: databaseUrl,
						PIM_PUBLIC_URL: "http://localhost",
						PIM_AI_GATEWAY_URL: "http://model.example.com/v1",
						PIM_AI_GATEWAY_KEY: "stand-in",
						PIM_AI_GATEWAY_MODELS: "stand-in",
						PIM_DEFAULT_MODEL: "gateway/stand-in",
					},
					outboundService: async (request: Request) => {
						if (new URL(request.url).hostname === "model.example.com") return model.handle(request);
						return new Response("", { status: 404 });
					},
				},
			],
		});
		await mf.ready;
	}, 300_000);

	afterAll(async () => {
		await mf?.dispose();
		await proxy?.stop();
		await pool?.end();
		await administer(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`, `DROP ROLE IF EXISTS ${database}_login`);
		if (persist) await rm(persist, { recursive: true, force: true });
	});

	it("measures both", { timeout: 900_000 }, async () => {
		const account = await app.identity.register({ username: "bench", trusted: true });
		await app.agents.adoptDefault({ kind: "user", ownerId: account.ownerId, role: account.role, sessionId: "setup" } as never);
		const token = await app.identity.createSession(account.ownerId);
		const caller = await app.identity.authenticate(token);
		const cookie = `pim_session=${token}`;
		const gate = async <T>(path: string, body: unknown): Promise<{ status: number; body: T }> => {
			const response = await mf.dispatchFetch(`http://localhost${path}`, { method: "POST", headers: { cookie, origin: "http://localhost", "content-type": "application/json" }, body: JSON.stringify(body) });
			return { status: response.status, body: (await response.json()) as T };
		};
		// PostgreSQL's chat is made as before families; the family's is made through the Gate, which places it.
		const pgChat = await app.conversations.create(caller as never, { title: "Tide tables" });
		const familyChat = (await gate<{ id: string }>("/api/sessions", { title: "Tide tables" })).body.id;
		const partitionId = (await pool.query("SELECT partition_id FROM pim_app.conversations WHERE public_chat_id = $1", [familyChat])).rows[0].partition_id as string;
		const holder = async (id: string) => (await pool.query("SELECT p.holder_id FROM pim_app.conversations c LEFT JOIN pim_runtime.partitions p ON p.owner_id = c.owner_id AND p.partition_id = c.partition_id WHERE c.public_chat_id = $1", [id])).rows[0].holder_id as string | null;
		expect([await holder(pgChat), await holder(familyChat)]).toEqual([null, "do:family"]);
		const familyName = `family:${account.ownerId}:${partitionId}`;
		const rpc = async <T>(method: string, ...args: unknown[]): Promise<T> => (await (await mf.dispatchFetch(`http://localhost/?name=${familyName}`, { method: "POST", body: JSON.stringify({ method, args }) })).json()) as T;
		const counted = () => rpc<Counted>("counted");

		const path = async (chatId: string) => {
			const response = await mf.dispatchFetch("http://localhost/api/ws", { headers: { upgrade: "websocket", cookie, origin: "http://localhost" } });
			const socket = response.webSocket!;
			const frames: { at: number; data: string }[] = [];
			socket.accept();
			socket.addEventListener("message", (event) => void frames.push({ at: performance.now(), data: String(event.data) }));
			socket.send(JSON.stringify({ type: "subscribe", topic: `chat:${chatId}` }));
			await wait(500);
			return {
				socket,
				frames,
				send: async (text: string) => expect((await gate(`/api/sessions/${chatId}/messages`, { commandId: randomUUID(), text })).status).toBe(202),
			};
		};
		const paths = { postgres: await path(pgChat), family: await path(familyChat) };

		const samples: Record<keyof typeof paths, Sample[]> = { postgres: [], family: [] };
		const commits: Record<keyof typeof paths, number[]> = { postgres: [], family: [] };
		for (let turn = 0; turn < WARMUP + TURNS; turn++) {
			for (const [name, path] of Object.entries(paths) as [keyof typeof paths, (typeof paths)["family"]][]) {
				const marker = `${name}${turn}x`;
				const times = { sent: 0, asked: 0, first: 0, last: 0, finished: 0 };
				const before = { commits: 0, writes: 0, statements: 0 };
				const stream = { commits: 0, writes: 0, rows: 0, transactions: 0 };
				const rest = { rows: 0, transactions: 0 };
				let streamed: Promise<void> | undefined;
				const answer = async (request: Turn) => {
					times.asked = performance.now();
					if (name === "family") {
						const admitted = await counted();
						rest.rows += admitted.rows;
						rest.transactions += admitted.transactions;
						commits.family.push(...(turn < WARMUP ? [] : admitted.commitMs));
					}
					const from = { commits: proxy.commits, writes: proxy.writes };
					times.first = performance.now();
					request.write(`first-${marker} `);
					for (let piece = 2; piece < PIECES; piece++) {
						await wait(PACE_MS);
						request.write(`w${piece} `);
					}
					await wait(PACE_MS);
					times.last = performance.now();
					request.write(`last-${marker}`);
					await until("the last words", () => path.frames.some((frame) => frame.data.includes(`last-${marker}`)));
					stream.commits = proxy.commits - from.commits;
					stream.writes = proxy.writes - from.writes;
					if (name === "family") {
						const during = await counted();
						stream.rows = during.rows;
						stream.transactions = during.transactions;
						commits.family.push(...(turn < WARMUP ? [] : during.commitMs));
					}
					times.finished = performance.now();
					request.finish();
				};
				model.onTurn = (request) => void (streamed ??= answer(request));
				if (name === "family") await counted();
				proxy.runtimeCommitMs = [];
				Object.assign(before, { commits: proxy.commits, writes: proxy.writes, statements: proxy.statements });
				path.frames.length = 0;
				times.sent = performance.now();
				await path.send(`what does the harbour chart say, turn ${turn}`);
				await until("the model to be asked", () => streamed);
				await streamed;
				const shown = (text: string, whole = false) => until(text, () => path.frames.find((frame) => frame.data.includes(text) && (!whole || frame.data.includes('"partial":false')))).then((frame) => frame.at);
				const first = await shown(`first-${marker}`);
				const last = await shown(`last-${marker}`);
				const done = await shown(`last-${marker}`, true);
				// Past the Runner's idle unload, so what follows the answer is counted too.
				await wait(1_600);
				if (name === "family") {
					const after = await counted();
					rest.rows += after.rows;
					rest.transactions += after.transactions;
					commits.family.push(...(turn < WARMUP ? [] : after.commitMs));
				}
				if (turn < WARMUP) continue;
				if (name === "postgres") commits.postgres.push(...proxy.runtimeCommitMs);
				samples[name].push({
					ttft: first - times.sent,
					admission: times.asked - times.sent,
					firstToken: first - times.first,
					lastToken: last - times.last,
					settle: done - times.finished,
					pgStreamCommits: stream.commits,
					pgStreamWrites: stream.writes,
					pgCommits: proxy.commits - before.commits,
					pgWrites: proxy.writes - before.writes,
					pgStatements: proxy.statements - before.statements,
					doStreamTransactions: stream.transactions,
					doStreamRows: stream.rows,
					doTransactions: stream.transactions + rest.transactions,
					doRows: stream.rows + rest.rows,
				});
			}
		}
		for (const path of Object.values(paths)) path.socket.close(1000);

		const column = (name: keyof typeof paths, key: string) => samples[name].map((sample) => sample[key]!);
		const row = (label: string, format: (name: keyof typeof paths) => string) => `| ${label} | ${format("postgres")} | ${format("family")} |`;
		const times = (label: string, key: string) => row(label, (name) => spread(column(name, key)));
		const counts = (label: string, key: string) => row(label, (name) => mean(column(name, key)).toFixed(1));
		console.log(
			[
				`turns=${TURNS} pieces=${PIECES} pace=${PACE_MS}ms pgDelay=${proxy.delayMs}ms familySearchExport=${SEARCH}`,
				"| ms, p50 / p95 | PostgreSQL | family SQLite |",
				"|---|---|---|",
				times("send to first token on the socket", "ttft"),
				times("send to the model being asked", "admission"),
				times("first piece written to on the socket", "firstToken"),
				times("last piece written to on the socket", "lastToken"),
				times("answer finished to settled on the socket", "settle"),
				row("one runtime commit", (name) => `${percentile(commits[name], 50).toFixed(1)} / ${percentile(commits[name], 95).toFixed(1)} (n=${commits[name].length})`),
				"",
				"| mean per turn | PostgreSQL | family |",
				"|---|---|---|",
				counts("PostgreSQL commits while streaming", "pgStreamCommits"),
				counts("PostgreSQL write statements while streaming", "pgStreamWrites"),
				counts("SQLite transactions while streaming", "doStreamTransactions"),
				counts("SQLite rows written while streaming", "doStreamRows"),
				counts("PostgreSQL commits, whole turn", "pgCommits"),
				counts("PostgreSQL write statements, whole turn", "pgWrites"),
				counts("PostgreSQL statements, whole turn", "pgStatements"),
				counts("SQLite transactions, whole turn", "doTransactions"),
				counts("SQLite rows written, whole turn", "doRows"),
			].join("\n"),
		);
	});
});
