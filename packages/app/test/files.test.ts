import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import S3rver from "s3rver";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Authorizer } from "../src/authz.ts";
import { createGate } from "../src/gate.ts";
import { LegacyNoteFixture } from "./support/legacy-notes.ts";
import { FileObjectStore, InvalidObjectKey, MemoryObjectStore, objectStoreOf, Objects, parseRange, S3ObjectStore } from "../src/objects.ts";
import type { ObjectStore } from "@pim/contracts/platform";
import { fixture, member } from "./support/fixture.ts";
import type { Server } from "node:http";

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 100 }, (_, i) => i)]);
const mp4 = new Uint8Array(1000).map((_, i) => i % 251);

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = createServer();
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as { port: number };
			probe.close(() => resolve(port));
		});
		probe.on("error", reject);
	});
}

let f: Awaited<ReturnType<typeof fixture>>;
let u: Awaited<ReturnType<typeof member>>;
let s3: S3rver;
let s3Dir: string;
let s3Port: number;
let s3Store: S3ObjectStore;
let fileDir: string;
let fileStore: FileObjectStore;
beforeAll(async () => {
	fileDir = mkdtempSync(join(tmpdir(), "pim-objects-"));
	fileStore = new FileObjectStore(fileDir);
	f = await fixture();
	u = await member(f.app, f.admin.principal, "mia");
	s3Dir = mkdtempSync(join(tmpdir(), "pim-s3-"));
	s3Port = await freePort();
	s3 = new S3rver({ port: s3Port, address: "127.0.0.1", silent: true, directory: s3Dir, configureBuckets: [{ name: "pim", configs: [] }] });
	await s3.run();
	s3Store = new S3ObjectStore("pim", { endpoint: `http://127.0.0.1:${s3Port}`, region: "us-east-1", credentials: { accessKeyId: "S3RVER", secretAccessKey: "S3RVER" } });
});
afterAll(async () => {
	await s3.close();
	rmSync(s3Dir, { recursive: true, force: true });
	rmSync(fileDir, { recursive: true, force: true });
	await f.close();
});

describe("S3ObjectStore against an S3 service", () => {
	it("presigns a PUT without the CRC32 checksum parameters Cloudflare R2 rejects", async () => {
		const url = await s3Store.presign("o_r2/upload.txt", { method: "PUT", expiresInSeconds: 600, contentType: "text/plain" });
		expect(url).not.toContain("x-amz-checksum-crc32");
		expect(url).not.toContain("x-amz-sdk-checksum-algorithm");
	});

	it("works with region \"auto\", as Cloudflare R2 requires", async () => {
		const auto = new S3ObjectStore("pim", { endpoint: `http://127.0.0.1:${s3Port}`, region: "auto", credentials: { accessKeyId: "S3RVER", secretAccessKey: "S3RVER" } });
		await auto.put("o_r2/auto.txt", new TextEncoder().encode("r2-bytes"), { contentType: "text/plain" });
		expect((await auto.head("o_r2/auto.txt"))?.size).toBe(8);
		expect(new TextDecoder().decode((await auto.get("o_r2/auto.txt"))!.body)).toBe("r2-bytes");
	});

	it("answers null for an absent object, from head and get alike", async () => {
		expect(await s3Store.head("o_r2/never-written.txt")).toBeNull();
		expect(await s3Store.get("o_r2/never-written.txt")).toBeNull();
	});

	it("rethrows a failure that is not an absence instead of reporting the object missing", async () => {
		const closedPort = await freePort();
		const unreachable = new S3ObjectStore("pim", { endpoint: `http://127.0.0.1:${closedPort}`, region: "auto", credentials: { accessKeyId: "S3RVER", secretAccessKey: "S3RVER" } });
		await expect(unreachable.head("o_r2/auto.txt")).rejects.toThrow();
		await expect(unreachable.get("o_r2/auto.txt")).rejects.toThrow();
	});
});

describe("parseRange", () => {
	it("handles open, suffix, clamped and unsatisfiable ranges", () => {
		expect(parseRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
		expect(parseRange("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
		expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
		expect(parseRange("bytes=50-500", 100)).toEqual({ start: 50, end: 99 });
		expect(parseRange("bytes=100-", 100)).toBeNull();
		expect(parseRange("bytes=9-5", 100)).toBeNull();
		expect(parseRange("items=1-2", 100)).toBe("whole");
	});
});

for (const [label, make] of [["memory store", () => f.store as ObjectStore], ["S3 protocol (s3rver)", () => s3Store as ObjectStore], ["file store", () => fileStore as ObjectStore]] as const) {
	describe(`Objects over ${label}`, () => {
		it("serves 206 ranges for video, validates images by magic bytes, and enforces ACLs", async () => {
			const objects = new Objects(f.db, make());
			const video = await objects.put(u.principal, { bytes: mp4, contentType: "video/mp4", purpose: "media", acl: "public" });
			const whole = await objects.serve(null, video.key);
			expect([whole.status, whole.headers["accept-ranges"], whole.body.length]).toEqual([200, "bytes", 1000]);
			const part = await objects.serve(null, video.key, "bytes=100-199");
			expect(part).toMatchObject({ status: 206, headers: { "content-range": "bytes 100-199/1000", "content-length": "100", "content-type": "video/mp4" } });
			expect([...part.body]).toEqual([...mp4.slice(100, 200)]);
			expect([...(await objects.serve(null, video.key, "bytes=-5")).body]).toEqual([...mp4.slice(995)]);
			expect((await objects.serve(null, video.key, "bytes=2000-")).status).toBe(416);

			await expect(objects.put(u.principal, { bytes: new TextEncoder().encode("<script>alert(1)</script>"), contentType: "image/png", purpose: "image" })).rejects.toMatchObject({ status: 400 });
			const image = await objects.put(u.principal, { bytes: png, contentType: "text/html", purpose: "image" });
			expect(image.contentType).toBe("image/png"); // the bytes decide, not the claim

			// Private objects answer only to their owner, and look absent to others.
			expect((await objects.serve(u.principal, image.key)).status).toBe(200);
			await expect(objects.serve(null, image.key)).rejects.toMatchObject({ status: 404 });
			const other = await member(f.app, f.admin.principal, `other-${label.length}`);
			await expect(objects.serve(other.principal, image.key)).rejects.toMatchObject({ status: 404 });
			await expect(objects.put(other.principal, { bytes: png, contentType: "image/png", purpose: "image", key: image.key })).rejects.toMatchObject({ status: 400 });
		});

		it("stops serving a deleted author's public object (410), and a suspended author's only when the instance hides it", async () => {
			const author = await member(f.app, f.admin.principal, `auth-${label.length}`);
			const o = new Objects(f.db, make());
			const hiding = new Objects(f.db, make(), { hideSuspended: true });
			const { key } = await o.put(author.principal, { bytes: png, contentType: "image/png", purpose: "image", acl: "public" });
			await f.app.identity.setStatus(f.admin.principal, author.account.ownerId, "suspended");
			expect((await o.serve(null, key)).status).toBe(200);
			await expect(hiding.serve(null, key)).rejects.toMatchObject({ status: 404 });
			await f.app.identity.setStatus(f.admin.principal, author.account.ownerId, "deleted");
			await expect(o.serve(null, key)).rejects.toMatchObject({ status: 410 });
		});
	});
}

describe("Objects.serve for the host's own reads", () => {
	it("lets a trusted read of the owner's own private object through without the public-author check, which a suspended owner would fail", async () => {
		const owner = await member(f.app, f.admin.principal, "trusted-owner");
		const authz = new Authorizer(f.db);
		const account = vi.spyOn(authz, "account");
		const objects = new Objects(f.db, f.store, { hideSuspended: true }, authz);
		const { key } = await objects.put(owner.principal, { bytes: png, contentType: "image/png", purpose: "image" });
		await f.app.identity.setStatus(f.admin.principal, owner.account.ownerId, "suspended");
		account.mockClear();
		const served = await objects.serve(owner.principal, key, undefined, { trusted: true });
		expect(served.status).toBe(200);
		expect([...served.body]).toEqual([...png]);
		expect(account).not.toHaveBeenCalled();
		// Someone else's public object still goes through the author's status.
		const author = await member(f.app, f.admin.principal, "trusted-author");
		const shared = await objects.put(author.principal, { bytes: png, contentType: "image/png", purpose: "image", acl: "public" });
		expect((await objects.serve(owner.principal, shared.key, undefined, { trusted: true })).status).toBe(200);
		expect(account).toHaveBeenCalledWith(author.account.ownerId);
	});
});

describe("FileObjectStore", () => {
	const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
	const tree = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(join(dir, e.name)).map((p) => `${e.name}/${p}`) : [e.name]));
	/** A store in a directory of its own, inside a parent of its own, so anything written outside the store shows in the parent. */
	const fresh = () => {
		const parent = mkdtempSync(join(tmpdir(), "pim-file-store-"));
		const dir = join(parent, "objects");
		mkdirSync(dir);
		return { parent, dir, store: new FileObjectStore(dir) };
	};
	const data = Uint8Array.from({ length: 300 }, (_, i) => (i * 7) % 256);

	it("keeps what it is given, and answers head and get with the metadata S3 would: size, type and the quoted SHA-256", async () => {
		const { parent, store } = fresh();
		const put = await store.put("o_ada/abc", data, { contentType: "video/mp4" });
		const expected = { key: "o_ada/abc", size: 300, contentType: "video/mp4", etag: `"${sha(data)}"` };
		expect(put).toEqual(expected);
		expect(await store.head("o_ada/abc")).toEqual(expected);
		const whole = await store.get("o_ada/abc");
		expect(whole!.metadata).toEqual(expected);
		expect([...whole!.body]).toEqual([...data]);
		expect(await store.head("o_ada/missing")).toBeNull();
		expect(await store.get("o_ada/missing")).toBeNull();
		// An object under another object's name is another object, and an empty one is kept.
		expect(await store.head("o_ada/abc/def")).toBeNull();
		await store.put("o_ada/empty", new Uint8Array(), { contentType: "text/plain" });
		expect((await store.get("o_ada/empty"))!.body.length).toBe(0);
		expect((await store.get("o_ada/empty", { start: 0, end: 9 }))!.body.length).toBe(0);
		rmSync(parent, { recursive: true });
	});

	it("reads inclusive byte ranges, cuts one that runs past the end, and gives nothing for one that starts there", async () => {
		const { parent, store } = fresh();
		await store.put("k/r", data, { contentType: "application/octet-stream" });
		const range = async (start: number, end: number) => (await store.get("k/r", { start, end }))!;
		expect([...(await range(0, 0)).body]).toEqual([data[0]]);
		expect([...(await range(10, 19)).body]).toEqual([...data.slice(10, 20)]);
		expect([...(await range(290, 5000)).body]).toEqual([...data.slice(290)]);
		expect([...(await range(299, 299)).body]).toEqual([data[299]]);
		expect((await range(300, 400)).body.length).toBe(0);
		// The metadata of a range is the object's, not the range's.
		expect((await range(10, 19)).metadata).toMatchObject({ size: 300, etag: `"${sha(data)}"` });
		rmSync(parent, { recursive: true });
	});

	it("replaces an object whole, and deletes it, and what its deletion empties, without complaint when it is already gone", async () => {
		const { parent, dir, store } = fresh();
		await store.put("o/a/b/c", data, { contentType: "text/plain" });
		await store.put("o/a/keep", data, { contentType: "text/plain" });
		const replaced = await store.put("o/a/b/c", new Uint8Array([1, 2, 3]), { contentType: "image/png" });
		expect(replaced).toMatchObject({ size: 3, contentType: "image/png", etag: `"${sha(new Uint8Array([1, 2, 3]))}"` });
		expect([...(await store.get("o/a/b/c"))!.body]).toEqual([1, 2, 3]);
		await store.delete("o/a/b/c");
		expect(await store.head("o/a/b/c")).toBeNull();
		await store.delete("o/a/b/c");
		await store.delete("never/was/here");
		// The folders `b` was alone in are gone; the one holding another object is not.
		expect(tree(dir)).toEqual(["o/a/keep.o"]);
		await store.delete("o/a/keep");
		expect(readdirSync(dir)).toEqual([]);
		rmSync(parent, { recursive: true });
	});

	it("keeps an object and another under its name apart, and every key as the one it is, whatever characters it holds", async () => {
		const { parent, store } = fresh();
		const keys = ["o/a", "o/a/b", "o/a%2Fb", "o/a.o", "o/..hidden", "o/résumé 日本.txt", "o/files/workspace/My Notes (1).md", `o/${"x".repeat(400)}`, `o/${"x".repeat(401)}`, "o/~tilde", "o/back\\slash"];
		for (const [i, key] of keys.entries()) await store.put(key, new Uint8Array([i]), { contentType: "text/plain" });
		for (const [i, key] of keys.entries()) expect([...(await store.get(key))!.body], key).toEqual([i]);
		await store.delete("o/a");
		expect(await store.head("o/a")).toBeNull();
		expect((await store.get("o/a/b"))!.body[0]).toBe(1);
		rmSync(parent, { recursive: true });
	});

	it("refuses a key that could leave its directory, or is not a name, for every operation, and writes nothing outside", async () => {
		const { parent, dir, store } = fresh();
		for (const key of ["../escape", "a/../../escape", "..", ".", "a/./b", "/etc/passwd", "a//b", "a/", "", "a\0b", `a/${"é".repeat(600)}`]) {
			const bad = (work: Promise<unknown>) => expect(work, JSON.stringify(key.slice(0, 20))).rejects.toBeInstanceOf(InvalidObjectKey);
			await bad(store.put(key, data, { contentType: "text/plain" }));
			await bad(store.get(key));
			await bad(store.head(key));
			await bad(store.delete(key));
		}
		expect(readdirSync(dir)).toEqual([]);
		expect(readdirSync(parent)).toEqual(["objects"]);
		rmSync(parent, { recursive: true });
	});

	it("never shows half of a write: readers racing a writer see one whole version or the other, and a failed write leaves no file behind", async () => {
		const { parent, dir, store } = fresh();
		const a = new Uint8Array(1_500_000).fill(0xaa);
		const b = new Uint8Array(1_500_000).fill(0xbb);
		await store.put("o/race", a, { contentType: "text/a" });
		const seen = new Set<string>();
		let done = false;
		const reader = (async () => {
			while (!done) {
				const got = await store.get("o/race");
				const first = got!.body[0]!;
				// Every byte is the first one, and the metadata is the version's own: nothing of the other.
				expect(got!.body.every((byte) => byte === first)).toBe(true);
				expect(got!.metadata).toMatchObject({ contentType: first === 0xaa ? "text/a" : "text/b", etag: `"${first === 0xaa ? sha(a) : sha(b)}"` });
				seen.add(String(first));
			}
		})();
		for (let i = 0; i < 12; i++) await store.put("o/race", i % 2 ? a : b, { contentType: i % 2 ? "text/a" : "text/b" });
		done = true;
		await reader;
		expect(seen.size).toBeGreaterThan(0);
		// A write that cannot be renamed into place (a folder where the object should be) fails, and its temporary file is removed.
		mkdirSync(join(dir, "o", "blocked.o"), { recursive: true });
		await expect(store.put("o/blocked", data, { contentType: "text/plain" })).rejects.toThrow();
		expect(tree(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
		expect(tree(dir).sort()).toEqual(["o/race.o"]);
		rmSync(parent, { recursive: true });
	});

	it("lists every object with its metadata, including keys the path encoding and the long-segment hash would hide", async () => {
		const { parent, dir, store } = fresh();
		const keys = ["o_ada/plain", "o_ada/with space/and-dash.txt", "o_ada/a.o", `o_ada/${"x".repeat(401)}`, "o_bob/created/second"];
		for (const [i, key] of keys.entries()) await store.put(key, new Uint8Array([i, i]), { contentType: "text/plain" });
		// A leftover temporary file of an interrupted write is not an object.
		writeFileSync(join(dir, "o_ada", "dead.tmp"), "partial");
		const listed = await store.list();
		expect(listed.map((o) => o.key)).toEqual([...keys].sort());
		expect(listed.find((o) => o.key.startsWith("o_ada/with"))).toMatchObject({ size: 2, contentType: "text/plain" });
		expect(listed.find((o) => o.key === keys[3])?.etag).toBe(`"${sha(new Uint8Array([3, 3]))}"`);
		// The memory store lists the same way.
		const memory = new MemoryObjectStore();
		await memory.put("o/a", new Uint8Array([9]), { contentType: "text/plain" });
		expect(await memory.list()).toMatchObject([{ key: "o/a", size: 1, contentType: "text/plain" }]);
		rmSync(parent, { recursive: true });
	});

	it("lists an object written before headers carried the key, and refuses one whose hashed segment it cannot recover", async () => {
		const { parent, dir, store } = fresh();
		const rewriteWithoutKey = (key: string) => {
			const path = join(dir, ...key.split("/").slice(0, -1).map((s) => s.replace(/[^A-Za-z0-9_-]/g, (c) => [...Buffer.from(c)].map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join(""))), `${key.split("/").at(-1)!.replace(/[^A-Za-z0-9_-]/g, (c) => [...Buffer.from(c)].map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join(""))}.o`);
			const bytes = readFileSync(path);
			const headerLength = bytes.readUInt32BE(0);
			const header = JSON.parse(bytes.subarray(4, 4 + headerLength).toString("utf8")) as Record<string, unknown>;
			delete header.key;
			const json = Buffer.from(JSON.stringify(header));
			const length = Buffer.alloc(4);
			length.writeUInt32BE(json.length);
			writeFileSync(path, Buffer.concat([length, json, bytes.subarray(4 + headerLength)]));
			return path;
		};
		await store.put("o_ada/legacy.txt", new Uint8Array([1]), { contentType: "text/plain" });
		rewriteWithoutKey("o_ada/legacy.txt");
		expect((await store.list()).map((o) => o.key)).toEqual(["o_ada/legacy.txt"]);
		const longKey = `o_ada/${"y".repeat(401)}`;
		await store.put(longKey, new Uint8Array([2]), { contentType: "text/plain" });
		// The hashed file's exact name is its segment's hash; find it rather than recompute the encoding here.
		const hashed = readdirSync(join(dir, "o_ada")).find((n) => n.startsWith("~"));
		expect(hashed).toBeTruthy();
		const path = join(dir, "o_ada", hashed!);
		const bytes = readFileSync(path);
		const headerLength = bytes.readUInt32BE(0);
		const header = JSON.parse(bytes.subarray(4, 4 + headerLength).toString("utf8")) as Record<string, unknown>;
		delete header.key;
		const json = Buffer.from(JSON.stringify(header));
		const length = Buffer.alloc(4);
		length.writeUInt32BE(json.length);
		writeFileSync(path, Buffer.concat([length, json, bytes.subarray(4 + headerLength)]));
		await expect(store.list()).rejects.toThrow(/hashed long segment/);
		rmSync(parent, { recursive: true });
	});

	it("refuses to list a file planted under an object's name", async () => {
		const { parent, dir, store } = fresh();
		await store.put("o_ada/real", new Uint8Array([1]), { contentType: "text/plain" });
		mkdirSync(join(dir, "o_bob"), { recursive: true });
		// The same bytes under another key's name: the header says o_ada/real, the path says o_bob/planted.
		writeFileSync(join(dir, "o_bob", "planted.o"), readFileSync(join(dir, "o_ada", "real.o")));
		await expect(store.list()).rejects.toThrow(/does not hold the object/);
		rmSync(parent, { recursive: true });
	});

	it("lists an S3 bucket's keys with their sizes", async () => {
		await s3Store.put("o_listtest/a.txt", new Uint8Array([1, 2, 3]), { contentType: "text/plain" });
		await s3Store.put("o_listtest/nested/b.txt", new Uint8Array([4]), { contentType: "text/plain" });
		const mine = (await s3Store.list()).filter((o) => o.key.startsWith("o_listtest/"));
		expect(mine).toMatchObject([
			{ key: "o_listtest/a.txt", size: 3 },
			{ key: "o_listtest/nested/b.txt", size: 1 },
		]);
	});

	it("refuses a header that declares more than a well-formed object can carry, instead of allocating it", async () => {
		const { parent, dir, store } = fresh();
		await store.put("o_ada/a", new Uint8Array([1]), { contentType: "text/plain" });
		const path = join(dir, "o_ada", "a.o");
		const bytes = readFileSync(path);
		bytes.writeUInt32BE(0xffffffff, 0);
		writeFileSync(path, bytes);
		await expect(store.get("o_ada/a")).rejects.toThrow(/refusing to allocate/);
		await expect(store.list()).rejects.toThrow(/refusing to allocate/);
		rmSync(parent, { recursive: true });
	});

	it("remembers an exclusive put: the first writer wins and the second changes nothing", async () => {
		const { parent, store } = fresh();
		expect(await store.putExclusive("o_ada/a", new Uint8Array([1]), { contentType: "text/plain" })).toBe(true);
		expect(await store.putExclusive("o_ada/a", new Uint8Array([2]), { contentType: "text/plain" })).toBe(false);
		expect([...(await store.get("o_ada/a"))!.body]).toEqual([1]);
		const memory = new MemoryObjectStore();
		expect(await memory.putExclusive("o/a", new Uint8Array([1]), { contentType: "text/plain" })).toBe(true);
		expect(await memory.putExclusive("o/a", new Uint8Array([2]), { contentType: "text/plain" })).toBe(false);
		rmSync(parent, { recursive: true });
	});

	it("refuses a write whose directory escapes the store through a symlink", async () => {
		const { parent, dir, store } = fresh();
		const outside = mkdtempSync(join(tmpdir(), "pim-file-outside-"));
		mkdirSync(join(dir, "o_ada"), { recursive: true });
		symlinkSync(outside, join(dir, "o_ada", "link"), "dir");
		await expect(store.put("o_ada/link/evil.txt", new Uint8Array([1]), { contentType: "text/plain" })).rejects.toBeInstanceOf(InvalidObjectKey);
		expect(readdirSync(outside)).toEqual([]);
		rmSync(outside, { recursive: true, force: true });
		rmSync(parent, { recursive: true });
	});

	it("cannot presign, since objects are handed out by the Gate", async () => {
		await expect(fileStore.presign()).rejects.toThrow(/cannot presign/);
	});

	it("is the object store a configuration names: files for PIM_OBJECT_STORE_DIR, S3 for the S3 variables", () => {
		expect(objectStoreOf({ objectStoreDir: fileDir })).toBeInstanceOf(FileObjectStore);
		expect(objectStoreOf({ s3: { endpoint: "http://s3.test", bucket: "b", region: "us-east-1" } })).toBeInstanceOf(S3ObjectStore);
		expect(() => objectStoreOf({})).toThrow(/PIM_OBJECT_STORE_DIR/);
	});
});

describe("Gate over HTTP", () => {
	let server: Server;
	let base: string;
	beforeAll(async () => {
		server = createGate(f.app);
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	});
	afterAll(() => new Promise<void>((r) => server.close(() => r())));

	const call = (path: string, init: RequestInit & { token?: string } = {}) =>
		fetch(base + path, { ...init, headers: { ...(init.token ? { authorization: `Bearer ${init.token}` } : {}), "content-type": "application/json", ...(init.headers as object) } });

	it("answers health without blocking, and rejects unauthenticated and malformed calls with typed errors", async () => {
		expect((await call("/health")).status).toBe(200);
		expect((await call("/health/ready")).status).toBe(200);
		expect((await call("/api/account")).status).toBe(401);
		expect((await call("/api/nope", { token: "x" })).status).toBe(404);
		const bad = await call("/auth/register", { method: "POST", body: "{" });
		expect(bad.status).toBe(400);
	});

	it("registers, admits chat commands idempotently and immediately, serves ranges, and signs out server-side", async () => {
		await f.app.identity.setRegistrationOpen(f.admin.principal, true);
		const reg = await call("/auth/register", { method: "POST", body: JSON.stringify({ username: "gateuser" }) });
		expect(reg.status).toBe(201);
		const cookie = reg.headers.get("set-cookie")!.split(";")[0]!;
		const asCookie = { headers: { cookie } };
		const chat = (await (await call("/api/sessions", { method: "POST", body: JSON.stringify({ title: "t" }), ...asCookie })).json()) as { id: string };
		const t0 = Date.now();
		const body = JSON.stringify({ commandId: "gate-1", text: "hello" });
		const first = await call(`/api/sessions/${chat.id}/messages`, { method: "POST", body, ...asCookie });
		const second = await call(`/api/sessions/${chat.id}/messages`, { method: "POST", body, ...asCookie });
		expect([first.status, second.status]).toEqual([202, 200]);
		expect(Date.now() - t0).toBeLessThan(2000); // no runner, model or bus is running, and none is waited for
		const pending = (await (await call(`/api/sessions/${chat.id}/pending`, asCookie)).json()) as { commands: { commandId: string; inboxAccepted: boolean }[] };
		expect(pending.commands).toMatchObject([{ commandId: "gate-1", inboxAccepted: true }]);

		const upload = await call("/api/images", { method: "POST", body: png, headers: { "content-type": "image/png", cookie } });
		const { key } = (await upload.json()) as { key: string };
		const ranged = await call(`/api/images/${key}`, { headers: { range: "bytes=0-7", cookie } });
		expect(ranged.status).toBe(206);
		expect(ranged.headers.get("content-range")).toBe(`bytes 0-7/${png.length}`);
		expect((await call(`/api/images/${key}`)).status).toBe(404); // private, anonymous

		// A cookie request from another site is refused; the bearer form is not subject to that.
		expect((await call("/api/sessions", { method: "POST", body: "{}", headers: { cookie, origin: "https://evil.example" } })).status).toBe(403);
		expect((await call("/auth/sign-out", { method: "POST", ...asCookie })).status).toBe(200);
		expect((await call("/api/account", asCookie)).status).toBe(401); // the copied cookie is dead
	});

	it("keeps retained notes readable and memories working without enabling legacy writes or needing a computer", async () => {
		const token = await f.app.identity.createSession(u.account.ownerId);
		const note = await new LegacyNoteFixture(f.db, f.store).create(u.principal, "Retained note", "hi");
		const read = await call(`/api/notes/${note}`, { token });
		expect(read.status).toBe(200);
		expect(await read.json()).toMatchObject({ text: "hi" });
		for (const path of ["/api/notes", `/api/notes/${note}/edit`]) {
			const refused = await call(path, { method: "POST", token, body: JSON.stringify({ title: "n", find: "hi", replace: "lost" }) });
			expect(refused.status).toBe(410);
			expect(await refused.json()).toMatchObject({ error: "migration_needed" });
		}
		const live = await call("/api/notes/live", { token });
		expect(live.status).toBe(410);
		expect(await live.json()).toMatchObject({ error: "migration_needed" });
		expect((await f.app.noteExtraction.readLegacy(u.account.ownerId, note)).text).toBe("hi");
		expect((await call("/api/memory/log", { method: "POST", token, body: JSON.stringify({ title: "m", body: "b" }) })).status).toBe(201);
		// Dependent tools say what is missing; nothing else is affected.
		expect(() => f.app.relay.require(u.account.ownerId, "desktop_screenshot")).toThrowError(expect.objectContaining({ name: "CapabilityUnavailableError" }));
		const guest = await member(f.app, f.admin.principal, "guest1");
		await f.app.identity.setRole(f.admin.principal, guest.account.ownerId, "guest");
		await expect(f.app.relay.pair(guest.principal, "x", 2)).rejects.toMatchObject({ reason: "guest" }); // a guest cannot pair a computer
	});
});
