import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FsObjectStore, MirrorObjectStore } from "../src/backup/objects.ts";
import { transferObjects, type ListableObjectStore } from "../src/backup/transfer.ts";
import { backupPhysical, restorePhysical } from "../src/backup/backup.ts";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A listable store in memory, standing in for either layout so the transfer's refusal rules are tested without a filesystem. */
class FakeStore implements ListableObjectStore {
	readonly blobs = new Map<string, { body: Uint8Array; contentType: string }>();
	async put(key: string, body: Uint8Array, options: { contentType: string }) {
		this.blobs.set(key, { body: Uint8Array.from(body), contentType: options.contentType });
		return { key, size: body.length, contentType: options.contentType, etag: "" };
	}
	async get(key: string) {
		const found = this.blobs.get(key);
		return found ? { body: found.body, metadata: { key, size: found.body.length, contentType: found.contentType, etag: "" } } : null;
	}
	async head(key: string) {
		const found = this.blobs.get(key);
		return found ? { key, size: found.body.length, contentType: found.contentType, etag: "" } : null;
	}
	async delete(key: string) {
		this.blobs.delete(key);
	}
	async presign(): Promise<string> {
		throw new Error("no presign in the fake");
	}
	async list() {
		return [...this.blobs.entries()].map(([key, b]) => ({ key, size: b.body.length, contentType: b.contentType })).sort((a, b) => (a.key < b.key ? -1 : 1));
	}
}

const dirs: string[] = [];
const freshDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pim-transfer-"));
	dirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("transferObjects between layouts", () => {
	it("copies and verifies, then skips identical objects on a second run", async () => {
		const from = new FakeStore();
		const to = new FakeStore();
		await from.put("o_ada/a.txt", Buffer.from("alpha"), { contentType: "text/plain" });
		await from.put("o_bob/b.bin", new Uint8Array([1, 2]), { contentType: "application/octet-stream" });
		const expected = [
			{ key: "o_ada/a.txt", size: 5, sha256: sha256(Buffer.from("alpha")), ownerId: "o_ada", contentType: "text/plain" },
			{ key: "o_bob/b.bin", size: 2, sha256: sha256(new Uint8Array([1, 2])), ownerId: "o_bob" },
		];
		const first = await transferObjects({ from, to, expected });
		expect(first.copied).toEqual(["o_ada/a.txt", "o_bob/b.bin"]);
		expect(first.bytes).toBe(7);
		expect((await to.get("o_ada/a.txt"))?.metadata.contentType).toBe("text/plain");
		const second = await transferObjects({ from, to, expected });
		expect(second.copied).toEqual([]);
		expect(second.skippedIdentical).toEqual(["o_ada/a.txt", "o_bob/b.bin"]);
	});

	it("refuses corrupt source bytes before writing anything", async () => {
		const from = new FakeStore();
		const to = new FakeStore();
		await from.put("o_ada/a.txt", Buffer.from("alpha"), { contentType: "text/plain" });
		await from.put("o_ada/b.txt", Buffer.from("bravo"), { contentType: "text/plain" });
		// The database recorded the hash of "bravo" before a byte flipped on its way to the copy.
		const expected = [
			{ key: "o_ada/a.txt", size: 5, sha256: sha256(Buffer.from("alpha")), ownerId: "o_ada" },
			{ key: "o_ada/b.txt", size: 5, sha256: sha256(Buffer.from("bravX")), ownerId: "o_ada" },
		];
		await expect(transferObjects({ from, to, expected })).rejects.toThrow(/does not match the database/);
		expect(await to.list()).toEqual([]);
	});

	it("refuses to overwrite different bytes already at the destination", async () => {
		const from = new FakeStore();
		const to = new FakeStore();
		await from.put("o_ada/a.txt", Buffer.from("alpha"), { contentType: "text/plain" });
		await to.put("o_ada/a.txt", Buffer.from("other"), { contentType: "text/plain" });
		await expect(transferObjects({ from, to })).rejects.toThrow(/refusing to overwrite/);
		expect(Buffer.from((await to.get("o_ada/a.txt"))!.body).toString()).toBe("other");
	});

	it("refuses missing bytes, extra bytes and mixed ownership against the database's rows", async () => {
		const from = new FakeStore();
		const to = new FakeStore();
		await from.put("o_ada/a.txt", Buffer.from("alpha"), { contentType: "text/plain" });
		const row = { key: "o_ada/a.txt", size: 5, sha256: sha256(Buffer.from("alpha")) };
		await expect(transferObjects({ from, to, expected: [row, { key: "o_ada/gone.txt", size: 1, sha256: sha256(Buffer.from("x")) }] })).rejects.toThrow(/does not hold it/);
		await from.put("o_ada/extra.txt", Buffer.from("x"), { contentType: "text/plain" });
		await expect(transferObjects({ from, to, expected: [row] })).rejects.toThrow(/does not name as an object/);
		await expect(transferObjects({ from: new FakeStore(), to, expected: [row] })).rejects.toThrow(/does not hold it/);
		const mixed = new FakeStore();
		await mixed.put("o_bob/a.txt", Buffer.from("alpha"), { contentType: "text/plain" });
		await expect(transferObjects({ from: mixed, to, expected: [{ ...row, key: "o_bob/a.txt", ownerId: "o_ada" }] })).rejects.toThrow(/mixed ownership/);
		expect(await to.list()).toEqual([]);
	});
});

describe("MirrorObjectStore (a bucket as files, the compose-backup layout)", () => {
	it("round-trips objects as key paths and refuses keys that would leave the directory", async () => {
		const dir = freshDir();
		const store = new MirrorObjectStore(dir);
		await store.put("o_ada/files/a.txt", Buffer.from("alpha"), { contentType: "text/plain" });
		await store.put("o_ada/top.txt", Buffer.from("top"), { contentType: "text/plain" });
		expect(readFileSync(join(dir, "o_ada", "files", "a.txt"), "utf8")).toBe("alpha");
		expect(await store.list()).toEqual([
			{ key: "o_ada/files/a.txt", size: 5 },
			{ key: "o_ada/top.txt", size: 3 },
		]);
		expect(Buffer.from((await store.get("o_ada/files/a.txt"))!.body).toString()).toBe("alpha");
		expect(Buffer.from((await store.get("o_ada/files/a.txt", { start: 1, end: 3 }))!.body).toString()).toBe("lph");
		for (const bad of ["../escape", "a/../../escape", "/etc/passwd", "a//b", ""]) await expect(store.put(bad, Buffer.from("x"), { contentType: "text/plain" })).rejects.toThrow(/Unsafe object key/);
		await store.delete("o_ada/files/a.txt");
		expect(existsSync(join(dir, "o_ada", "files"))).toBe(false);
		expect((await store.list()).map((o) => o.key)).toEqual(["o_ada/top.txt"]);
	});

	it("transfers mirror to mirror identical bytes, and a second run copies nothing", async () => {
		const fromDir = freshDir();
		const toDir = freshDir();
		const from = new MirrorObjectStore(fromDir);
		await from.put("o_ada/a.txt", Buffer.from("alpha"), { contentType: "text/plain" });
		const to = new MirrorObjectStore(toDir);
		const expected = [{ key: "o_ada/a.txt", size: 5, sha256: sha256(Buffer.from("alpha")), ownerId: "o_ada", contentType: "text/plain" }];
		expect((await transferObjects({ from, to, expected })).copied).toEqual(["o_ada/a.txt"]);
		expect((await transferObjects({ from, to, expected })).skippedIdentical).toEqual(["o_ada/a.txt"]);
	});
});

describe("physical backup and restore refuse to replace", () => {
	it("backupPhysical refuses an output directory that already exists, before connecting anywhere", async () => {
		const outDir = freshDir();
		mkdirSync(join(outDir, "taken"));
		await expect(backupPhysical({ backupId: "taken", adminUrl: "postgres://unused:unused@127.0.0.1:1/unused", dataDir: "/nonexistent", archiveDir: "/nonexistent", outDir, objects: new FakeStore() as never, buckets: [] })).rejects.toThrow(/already exists: refusing to replace/);
	});

	it("restorePhysical refuses a non-empty target instead of emptying it", async () => {
		const root = freshDir();
		const backupDir = join(root, "backup");
		mkdirSync(join(backupDir, "pgdata"), { recursive: true });
		writeFileSync(join(backupDir, "manifest.json"), JSON.stringify({ format: 1, backupId: "b", takenAt: new Date().toISOString(), stopLsn: "0/0", objects: [], keyMaterial: [] }));
		const target = join(root, "target");
		mkdirSync(target, { recursive: true });
		writeFileSync(join(target, "PG_VERSION"), "17\ncluster\n");
		await expect(restorePhysical({ backupDir, archiveDir: root, targetDataDir: target, objects: new FsObjectStore(join(root, "objects")) })).rejects.toThrow(/not empty/);
		expect(readFileSync(join(target, "PG_VERSION"), "utf8")).toContain("cluster");
	});
});
