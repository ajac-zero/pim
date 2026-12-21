// Pictures that conversations carry live in the object store, named by hash: the route that serves them to their owner, the backfill that moves older ones out of
// PostgreSQL, and the erasure that removes them with their owner.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { App } from "@pim/app/app";
import { connect } from "@pim/app/db";
import { createGate } from "@pim/app/gate";
import { MemoryObjectStore } from "@pim/app/objects";
import { mediaKey } from "@pim/runtime/entry-media";
import { backfillEntryMedia } from "../src/entry-media-backfill.ts";
import { mediaRoutes } from "../src/routes/media.ts";
import { sweepErasures } from "../src/sweeps.ts";
import { createStack, type Stack } from "./support/stack.ts";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("picture-bytes")]);
const DATA = PNG.toString("base64");
const SHA = createHash("sha256").update(PNG).digest("hex");
// What the backfill moves: a picture of its own, so what the route test stored does not stand in for it.
const OLD = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from("older-picture")]);
const OLD_DATA = OLD.toString("base64");
const OLD_SHA = createHash("sha256").update(OLD).digest("hex");

let stack: Stack;
let app: App;
let objects: MemoryObjectStore;
let server: Server;
let base: string;
let ada: { owner: string; token: string };
let bob: { owner: string; token: string };

const get = (path: string, token = ada.token) => fetch(base + path, { headers: { authorization: `Bearer ${token}` } });

beforeAll(async () => {
	stack = await createStack();
	objects = new MemoryObjectStore();
	app = new App(connect(stack.url("gate"), 4), objects, { appKey: "test" });
	server = createGate(app, { first: mediaRoutes() });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const a = await app.identity.register({ username: "ada", bootstrap: await app.identity.issueClaim("bootstrap", null, 3_600_000) });
	ada = { owner: a.ownerId, token: await app.identity.createSession(a.ownerId) };
	await app.identity.setRegistrationOpen((await app.identity.authenticate(ada.token)) as never, true);
	const b = await app.identity.register({ username: "bob" });
	bob = { owner: b.ownerId, token: await app.identity.createSession(b.ownerId) };
}, 120_000);
afterAll(async () => {
	server?.close();
	await app?.db.end();
	await stack?.drop();
});

describe("GET /api/media/:sha256", () => {
	it("serves an owner's picture with the headers a stored, immutable picture gets", async () => {
		await objects.put(mediaKey(ada.owner, SHA), PNG, { contentType: "application/octet-stream" });
		const response = await get(`/api/media/${SHA}`);
		expect(response.status).toBe(200);
		// The type is read from the bytes, not from what the object was stored as.
		expect(response.headers.get("content-type")).toBe("image/png");
		expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		expect(Buffer.from(await response.arrayBuffer()).equals(PNG)).toBe(true);
	});

	it("answers another owner's request for the same hash, and a hash nobody stored, with 404", async () => {
		expect((await get(`/api/media/${SHA}`, bob.token)).status).toBe(404);
		expect((await get(`/api/media/${"0".repeat(64)}`)).status).toBe(404);
	});

	it("refuses a name that is not a SHA-256, and a request with no one signed in", async () => {
		for (const bad of ["abc", SHA.toUpperCase(), `${SHA}0`, "..%2F..%2Fx"]) expect((await get(`/api/media/${bad}`)).status).toBe(400);
		expect((await fetch(`${base}/api/media/${SHA}`)).status).toBe(401);
	});
});

describe("the backfill", () => {
	const legacy = (extra: object = {}) => JSON.stringify({ id: 0, conversationId: 2, kind: "pi.message", model: [{ role: "toolResult", toolCallId: "c", toolName: "codemode", content: [{ type: "text", text: "shot" }, { type: "image", data: OLD_DATA, mimeType: "image/jpeg" }], isError: false, timestamp: 1 }], ...extra });

	it("moves legacy inline pictures out of entries and projections, once, and does nothing when run again", async () => {
		const owner = ada.owner;
		const partition = (await stack.admin.query("SELECT gen_random_uuid() AS id")).rows[0].id as string;
		await stack.admin.query("INSERT INTO pim_runtime.partitions (owner_id, partition_id, kind) VALUES ($1, $2, 'home')", [owner, partition]);
		await stack.admin.query("INSERT INTO pim_runtime.conversations (owner_id, partition_id, id, record) VALUES ($1, $2, 2, '{\"id\":2}')", [owner, partition]);
		for (const id of [3, 4]) await stack.admin.query("INSERT INTO pim_runtime.entries (owner_id, partition_id, id, conversation_id, commit_seq, record) VALUES ($1, $2, $3, 2, 1, $4)", [owner, partition, id, legacy({ id })]);
		await stack.admin.query("INSERT INTO pim_runtime.entries (owner_id, partition_id, id, conversation_id, commit_seq, record) VALUES ($1, $2, 5, 2, 1, $3)", [owner, partition, JSON.stringify({ id: 5, conversationId: 2, kind: "pi.message", model: [{ role: "user", content: "plain", timestamp: 1 }] })]);
		const message = { id: "3", role: "tool", parts: [{ type: "tool-result", id: "c", name: "codemode", error: false, content: [{ type: "image", data: OLD_DATA, mimeType: "image/jpeg" }] }], timestamp: 1 };
		await stack.admin.query("INSERT INTO pim_projection.chat_transcript_projection (owner_id, stream_kind, chat_id, entry_id, position, message, partition_id, commit_seq, projection_version) VALUES ($1,'chat','c1','3',1,$2,$3,1,1)", [owner, JSON.stringify(message), partition]);

		const pool = new pg.Pool({ connectionString: stack.url("super"), max: 2 });
		try {
			const dry = await backfillEntryMedia({ pool, objects, owners: [owner], batchSize: 1, dryRun: true });
			expect(dry).toMatchObject({ entries: { rows: 2, pictures: 2 }, transcripts: { rows: 1 }, stored: 0 });
			expect(objects.blobs.has(mediaKey(owner, OLD_SHA))).toBe(false);
			expect((await stack.admin.query("SELECT record FROM pim_runtime.entries WHERE id = 3")).rows[0].record).toContain(OLD_DATA);

			const first = await backfillEntryMedia({ pool, objects, owners: [owner], batchSize: 1 });
			expect(first).toMatchObject({ entries: { rows: 2, pictures: 2 }, transcripts: { rows: 1 }, stored: 1 });
			expect(Buffer.from(objects.blobs.get(mediaKey(owner, OLD_SHA))!.body).equals(OLD)).toBe(true);
			const rows = (await stack.admin.query("SELECT id, record FROM pim_runtime.entries ORDER BY id")).rows;
			for (const row of rows.filter((r) => [3, 4].includes(Number(r.id)))) {
				expect(row.record).not.toContain(OLD_DATA);
				expect(JSON.parse(row.record).model[0].content[1]).toEqual({ type: "image", mimeType: "image/jpeg", mediaRef: { sha256: OLD_SHA, bytes: OLD.length } });
			}
			expect(rows.find((r) => Number(r.id) === 5)!.record).toContain("plain");
			const projected = (await stack.admin.query("SELECT message FROM pim_projection.chat_transcript_projection")).rows[0].message;
			expect(projected.parts[0].content[0]).toEqual({ type: "image", mimeType: "image/jpeg", url: `/api/media/${OLD_SHA}`, sha256: OLD_SHA, bytes: OLD.length });
			expect(JSON.stringify(projected)).not.toContain(OLD_DATA);

			const again = await backfillEntryMedia({ pool, objects, owners: [owner] });
			expect(again).toMatchObject({ entries: { rows: 0 }, transcripts: { rows: 0 }, events: { rows: 0 }, stored: 0 });
		} finally {
			await pool.end();
		}
	});
});

describe("erasing an owner", () => {
	it("removes the pictures its entries name from the object store", async () => {
		// Bob has an entry that names a picture and a deleting account.
		const partition = (await stack.admin.query("SELECT gen_random_uuid() AS id")).rows[0].id as string;
		await stack.admin.query("INSERT INTO pim_runtime.partitions (owner_id, partition_id, kind) VALUES ($1, $2, 'home')", [bob.owner, partition]);
		await stack.admin.query("INSERT INTO pim_runtime.conversations (owner_id, partition_id, id, record) VALUES ($1, $2, 2, '{\"id\":2}')", [bob.owner, partition]);
		const record = JSON.stringify({ id: 3, conversationId: 2, kind: "pi.message", model: [{ role: "user", content: [{ type: "image", mimeType: "image/png", mediaRef: { sha256: SHA, bytes: PNG.length } }], timestamp: 1 }] });
		await stack.admin.query("INSERT INTO pim_runtime.entries (owner_id, partition_id, id, conversation_id, commit_seq, record) VALUES ($1, $2, 3, 2, 1, $3)", [bob.owner, partition, record]);
		await objects.put(mediaKey(bob.owner, SHA), PNG, { contentType: "image/png" });
		await stack.admin.query("UPDATE pim_app.accounts SET status = 'deleting' WHERE owner_id = $1", [bob.owner]);
		const maintenance = new pg.Pool({ connectionString: stack.url("maintenance"), max: 2 }).on("error", () => {});
		const sweeper = new App(connect(stack.url("maintenance"), 2), objects);
		try {
			expect(await sweepErasures(sweeper, maintenance, objects)).toContain(bob.owner);
			expect(await objects.head(mediaKey(bob.owner, SHA))).toBeNull();
			// Ada's identical picture is her own object and is still there.
			expect(await objects.head(mediaKey(ada.owner, SHA))).not.toBeNull();
		} finally {
			await maintenance.end();
			await sweeper.db.end();
		}
	});
});
