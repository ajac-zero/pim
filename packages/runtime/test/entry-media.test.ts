import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, type EntryId } from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import type { ObjectStore } from "@pim/contracts/platform";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { entryMedia, mediaKey } from "../src/entry-media.ts";
import { PgPiStorage } from "../src/storage.ts";
import { openTestPartition } from "./support/partition.ts";
import { createTestDatabase, type TestDatabase } from "./support/pg.ts";

const ctx = BACKGROUND_CONTEXT;
let database: TestDatabase;
beforeAll(async () => {
	database = await createTestDatabase();
});
afterAll(async () => {
	await database.drop();
});

/** An object store in memory that counts what is written to it. */
function memoryStore() {
	const blobs = new Map<string, Uint8Array>();
	const puts: string[] = [];
	const store: ObjectStore = {
		async put(key, body, options) {
			puts.push(key);
			blobs.set(key, Uint8Array.from(body));
			return { key, size: body.length, contentType: options.contentType, etag: "" };
		},
		async get(key) {
			const body = blobs.get(key);
			return body ? { body, metadata: { key, size: body.length, contentType: "image/png", etag: "" } } : null;
		},
		async head(key) {
			const body = blobs.get(key);
			return body ? { key, size: body.length, contentType: "image/png", etag: "" } : null;
		},
		async delete(key) {
			blobs.delete(key);
		},
		async presign() {
			return "";
		},
	};
	return { store, blobs, puts };
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("not really pixels but bytes the store must give back exactly")]);
const DATA = PNG.toString("base64");
const SHA = createHash("sha256").update(PNG).digest("hex");

const conversation = (id: number) => ({ type: "conversation" as const, value: { id: id as ConversationId } });
const message = (id: number, conversationId: number, model: object[]) => ({ type: "entry" as const, value: { id: id as EntryId, conversationId: conversationId as ConversationId, kind: "pi.message", model } as never });
const user = { role: "user", content: [{ type: "text", text: "look" }, { type: "image", data: DATA, mimeType: "image/png" }], timestamp: 1 };
const toolResult = { role: "toolResult", toolCallId: "c", toolName: "codemode", content: [{ type: "image", data: DATA, mimeType: "image/png" }], isError: false, timestamp: 2 };

describe("entry media", () => {
	it("stores a picture once, by its hash, and keeps no base64 in the entry row", async () => {
		const { store, blobs, puts } = memoryStore();
		const part = await openTestPartition(database.db, { storage: { media: entryMedia(store) } });
		await commitWrites(part.storage, [conversation(2), message(3, 2, [user]), message(4, 2, [toolResult])], ctx);
		expect([...blobs.keys()]).toEqual([mediaKey(part.ownerId, SHA)]);
		expect(puts).toHaveLength(1);
		expect(Buffer.from(blobs.get(mediaKey(part.ownerId, SHA))!).equals(PNG)).toBe(true);
		const rows = (await database.db.read<{ record: string }>(part.ownerId, "SELECT record FROM pim_runtime.entries ORDER BY id")).rows;
		for (const row of rows) {
			expect(row.record).not.toContain(DATA);
			expect(row.record).not.toContain('"data"');
			expect(row.record).toContain(`"mediaRef":{"sha256":"${SHA}","bytes":${PNG.length}}`);
		}
	});

	it("gives a model the exact bytes back, and leaves the stored row as a reference", async () => {
		const { store } = memoryStore();
		const part = await openTestPartition(database.db, { storage: { media: entryMedia(store) } });
		await commitWrites(part.storage, [conversation(2), message(3, 2, [user])], ctx);
		const read = (await part.storage.entry(3 as EntryId, ctx))!.entry as unknown as { model: { content: Record<string, unknown>[] }[] };
		expect(read.model[0]!.content[1]).toEqual({ type: "image", data: DATA, mimeType: "image/png" });
		const scanned = (await part.storage.scanEntries({ conversationId: 2 as ConversationId, order: "ascending" }, 10, undefined, ctx)).items[0] as unknown as typeof read;
		expect(scanned.model[0]!.content[1]!.data).toBe(DATA);
		// A storage that only reads for a projection sees the reference, never the bytes.
		const projecting = PgPiStorage.forReading(database.db, part.ownerId, part.partitionId);
		const seen = (await projecting.entry(3 as EntryId, ctx))!.entry as unknown as typeof read;
		expect(seen.model[0]!.content[1]).toEqual({ type: "image", mimeType: "image/png", mediaRef: { sha256: SHA, bytes: PNG.length } });
		expect((await database.db.read<{ record: string }>(part.ownerId, "SELECT record FROM pim_runtime.entries WHERE id = 3")).rows[0]!.record).not.toContain(DATA);
	});

	it("replaces a picture whose object is gone with a note, and keeps the turn going", async () => {
		const { store, blobs } = memoryStore();
		const part = await openTestPartition(database.db, { storage: { media: entryMedia(store) } });
		await commitWrites(part.storage, [conversation(2), message(3, 2, [user])], ctx);
		blobs.clear();
		const read = (await part.storage.entry(3 as EntryId, ctx))!.entry as unknown as { model: { content: Record<string, unknown>[] }[] };
		expect(read.model[0]!.content[1]).toEqual({ type: "text", text: expect.stringContaining("no longer available") });
		expect(read.model[0]!.content[0]).toEqual({ type: "text", text: "look" });
	});

	it("reads an entry written before pictures moved out as it is", async () => {
		const { store } = memoryStore();
		const legacy = await openTestPartition(database.db);
		await commitWrites(legacy.storage, [conversation(2), message(3, 2, [user])], ctx);
		const reopened = await PgPiStorage.openForOwner({ db: database.db, fence: legacy.lease, media: entryMedia(store) });
		const read = (await reopened.entry(3 as EntryId, ctx))!.entry as unknown as { model: { content: Record<string, unknown>[] }[] };
		expect(read.model[0]!.content[1]).toEqual({ type: "image", data: DATA, mimeType: "image/png" });
	});

	it("keeps one owner's pictures apart from another's", async () => {
		const { store, blobs } = memoryStore();
		const a = await openTestPartition(database.db, { storage: { media: entryMedia(store) } });
		const b = await openTestPartition(database.db, { storage: { media: entryMedia(store) } });
		await commitWrites(a.storage, [conversation(2), message(3, 2, [user])], ctx);
		await commitWrites(b.storage, [conversation(2), message(3, 2, [user])], ctx);
		expect([...blobs.keys()].sort()).toEqual([mediaKey(a.ownerId, SHA), mediaKey(b.ownerId, SHA)].sort());
	});
});
