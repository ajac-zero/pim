import { createHash, randomBytes } from "node:crypto";
/**
 * The filesystem modules, loaded on first use: a bundle that never constructs a `FileObjectStore` (S3 or R2
 * on a Worker) never imports `node:fs` or `node:path` at runtime, so the store interfaces above stay portable.
 */
type FsPromises = typeof import("node:fs/promises");
type PathModule = typeof import("node:path");
type LoadedFileStore = { fs: FsPromises; path: PathModule; root: string };
let filesystem: Promise<{ fsp: FsPromises; path: PathModule }> | undefined;
const loadFilesystem = () => (filesystem ??= Promise.all([import("node:fs/promises"), import("node:path")]).then(([fsp, path]) => ({ fsp, path })));
import type { ObjectMetadata, ObjectRange, ObjectStore, ProcessConfig } from "@pim/contracts/platform";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { GetObjectCommand, HeadBucketCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, DeleteObjectCommand, S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";
import { Authorizer } from "./authz.ts";
import type { Db, Tx } from "./db.ts";
import { BadRequestError, GoneError, NotFoundError, PimError } from "./errors.ts";
import type { Principal } from "@pim/contracts/identity";
import { sniffImage } from "@pim/shared/image";

export { sniffImage } from "@pim/shared/image";

/** One object as a listing reports it: enough to inventory a store and to check a transfer against, without reading any bytes. */
export interface ListedObject {
	readonly key: string;
	readonly size: number;
	readonly contentType?: string;
	/** The quoted SHA-256 of the bytes, where the store keeps one (`FileObjectStore`); an S3 etag may be an MD5 or a multipart value instead. */
	readonly etag?: string;
}

export class MemoryObjectStore implements ObjectStore {
	readonly blobs = new Map<string, { body: Uint8Array; contentType: string }>();
	#meta(key: string, size: number, contentType: string, body: Uint8Array): ObjectMetadata {
		return { key, size, contentType, etag: `"${createHash("md5").update(body).digest("hex")}"` };
	}
	async put(key: string, body: Uint8Array, options: { contentType: string }) {
		this.blobs.set(key, { body, contentType: options.contentType });
		return this.#meta(key, body.length, options.contentType, body);
	}
	async get(key: string, range?: ObjectRange) {
		const b = this.blobs.get(key);
		if (!b) return null;
		return { body: range ? b.body.slice(range.start, range.end + 1) : b.body, metadata: this.#meta(key, b.body.length, b.contentType, b.body) };
	}
	async head(key: string) {
		const b = this.blobs.get(key);
		return b ? this.#meta(key, b.body.length, b.contentType, b.body) : null;
	}
	async delete(key: string) {
		this.blobs.delete(key);
	}
	async presign(key: string, options: { method: "GET" | "PUT"; expiresInSeconds: number }) {
		return `memory://${key}?method=${options.method}&expires=${options.expiresInSeconds}`;
	}
	/** Stores the object only where none is held: true when stored, false when the key was already taken (and left untouched). */
	async putExclusive(key: string, body: Uint8Array, options: { contentType: string }): Promise<boolean> {
		if (this.blobs.has(key)) return false;
		this.blobs.set(key, { body: Uint8Array.from(body), contentType: options.contentType });
		return true;
	}
	async list(): Promise<ListedObject[]> {
		return [...this.blobs.entries()].map(([key, b]) => ({ key, size: b.body.length, contentType: b.contentType, etag: this.#meta(key, b.body.length, b.contentType, b.body).etag })).sort((a, b) => (a.key < b.key ? -1 : 1));
	}
}

/** Whether an S3 error means the object (or bucket) is not there, as opposed to an auth, network or server failure worth surfacing. */
function isNotFound(error: unknown): boolean {
	const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
	return e?.name === "NoSuchKey" || e?.name === "NotFound" || e?.$metadata?.httpStatusCode === 404;
}

/**
 * Any S3-compatible service: SeaweedFS, MinIO, R2 or S3. Path-style addressing, so a bare endpoint works.
 * Checksums default to `WHEN_REQUIRED`: the SDK's `WHEN_SUPPORTED` default injects CRC32 checksum headers and signed
 * query parameters that Cloudflare R2 rejects on `PutObject` and presigned `PUT` URLs. A caller may override either.
 */
export class S3ObjectStore implements ObjectStore {
	readonly #s3: S3Client;
	constructor(private readonly bucket: string, config: S3ClientConfig) {
		this.#s3 = new S3Client({ forcePathStyle: true, requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED", ...config });
	}
	async put(key: string, body: Uint8Array, options: { contentType: string }) {
		const out = await this.#s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: options.contentType }));
		return { key, size: body.length, contentType: options.contentType, etag: out.ETag ?? "" };
	}
	async get(key: string, range?: ObjectRange) {
		try {
			const out = await this.#s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}) }));
			const body = await out.Body!.transformToByteArray();
			const total = out.ContentRange ? Number(out.ContentRange.split("/")[1]) : (out.ContentLength ?? body.length);
			return { body, metadata: { key, size: total, contentType: out.ContentType ?? "application/octet-stream", etag: out.ETag ?? "" } };
		} catch (error) {
			if (isNotFound(error)) return null;
			throw error;
		}
	}
	/** Whether the bucket answers to these credentials: throws what the service said when it does not. */
	async check(): Promise<void> {
		await this.#s3.send(new HeadBucketCommand({ Bucket: this.bucket }));
	}
	async head(key: string) {
		try {
			const out = await this.#s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
			return { key, size: out.ContentLength ?? 0, contentType: out.ContentType ?? "application/octet-stream", etag: out.ETag ?? "" };
		} catch (error) {
			// An absent object is null; an auth, network or server failure is the caller's to see, not an absence.
			if (isNotFound(error)) return null;
			throw error;
		}
	}
	async delete(key: string) {
		await this.#s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
	}
	presign(key: string, options: { method: "GET" | "PUT"; expiresInSeconds: number; contentType?: string }) {
		const command = options.method === "GET" ? new GetObjectCommand({ Bucket: this.bucket, Key: key }) : new PutObjectCommand({ Bucket: this.bucket, Key: key, ...(options.contentType ? { ContentType: options.contentType } : {}) });
		return getSignedUrl(this.#s3, command, { expiresIn: options.expiresInSeconds });
	}
	/** Every key in the bucket, page by page. The content type is not listed by S3, so it is left to each object's `head`. */
	async list(): Promise<ListedObject[]> {
		const out: ListedObject[] = [];
		let token: string | undefined;
		do {
			const page = await this.#s3.send(new ListObjectsV2Command({ Bucket: this.bucket, ...(token ? { ContinuationToken: token } : {}) }));
			for (const entry of page.Contents ?? []) out.push({ key: entry.Key!, size: entry.Size ?? 0, ...(entry.ETag ? { etag: entry.ETag } : {}) });
			token = page.IsTruncated ? page.NextContinuationToken : undefined;
		} while (token);
		return out.sort((a, b) => (a.key < b.key ? -1 : 1));
	}
}

/** A key the file store will not turn into a path: one that could leave its directory, or that no filesystem could keep. */
export class InvalidObjectKey extends Error {
	constructor(key: string, why: string) {
		super(`Invalid object key ${JSON.stringify(key.length > 80 ? `${key.slice(0, 80)}…` : key)}: ${why}`);
	}
}

const FILE_SUFFIX = ".o";
/** The largest header a well-formed object can carry: a key is at most 1024 bytes and the rest is two short strings, so anything larger is corruption, not a big allocation. */
const MAX_HEADER_BYTES = 64 * 1024;

/** The header length a file declares, bounded before anything is allocated from it. */
function headerLengthOf(lengthBytes: Uint8Array): number {
	const declared = Buffer.from(lengthBytes).readUInt32BE(0);
	if (declared > MAX_HEADER_BYTES) throw new Error(`Object header declares ${declared} bytes, more than the ${MAX_HEADER_BYTES} a well-formed object carries: refusing to allocate it`);
	return declared;
}
/** The longest a path segment may be on disk (most filesystems allow 255 bytes; the temporary name and suffix need room). */
const MAX_SEGMENT = 200;

/**
 * Where a key lives under the store's directory. Every segment is written with everything but `A-Z a-z 0-9 _ -` percent-encoded (so a segment holds no `.`, `/`, NUL or `~`), and the last gets a
 * `.o` suffix: an object `a/b` and an object `a/b/c` are the file `a/b.o` and the file `a/b/c.o`, which never collide, and nothing a key says can name a place outside the directory. A segment that is
 * longer than a filesystem allows is replaced by `~` and the SHA-256 of its text, which no encoded segment can equal. A key that is empty, starts with `/`, has an empty, `.` or `..` segment, or has a NUL is refused.
 */
function pathOf(root: string, key: string, pm: PathModule): string {
	if (typeof key !== "string" || key === "") throw new InvalidObjectKey(String(key), "it is empty");
	if (key.includes("\0")) throw new InvalidObjectKey(key, "it has a NUL");
	if (key.startsWith("/")) throw new InvalidObjectKey(key, "it starts with /");
	if (Buffer.byteLength(key) > 1024) throw new InvalidObjectKey(key, "it is longer than 1024 bytes");
	const segments = key.split("/");
	for (const segment of segments) if (segment === "" || segment === "." || segment === "..") throw new InvalidObjectKey(key, "it has an empty, . or .. segment");
	const encoded = segments.map((segment) => {
		const text = segment.replace(/[^A-Za-z0-9_-]/g, (c) => [...Buffer.from(c)].map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join(""));
		return text.length > MAX_SEGMENT ? `~${createHash("sha256").update(segment).digest("hex")}` : text;
	});
	const path = pm.join(root, ...encoded.slice(0, -1), `${encoded.at(-1)}${FILE_SUFFIX}`);
	if (!path.startsWith(root + pm.sep)) throw new InvalidObjectKey(key, "it leaves the store's directory");
	return path;
}

/**
 * Objects as files in a directory, for a Pim that runs on one machine without an S3 service (`PIM_OBJECT_STORE_DIR`). Each object is one file: a 4-byte length, a JSON header
 * (`contentType`, `size`, `etag`, and `key` since the migration tooling needed to list a store whose longest segments the path has replaced by a hash) and then the bytes, so the bytes and what describes them are replaced together. A write goes to a temporary file in the same directory, is synced, and is renamed
 * over the object, so a crash leaves the old object or the new one and never half of one. The `etag` is the quoted SHA-256 of the bytes.
 * Presigned URLs are not supported: Pim hands objects out through the Gate, which checks who may read them, and never gives out a storage address.
 */
export class FileObjectStore implements ObjectStore {
	readonly #dir: string;
	#resolved: Promise<LoadedFileStore> | undefined;
	constructor(dir: string) {
		this.#dir = dir;
	}

	/** The filesystem modules and the resolved root, loaded once: nothing here touches `node:fs` until a store is actually used. */
	#ready(): Promise<LoadedFileStore> {
		return (this.#resolved ??= (async () => {
			const { fsp, path } = await loadFilesystem();
			return { fs: fsp, path, root: path.resolve(this.#dir) };
		})());
	}

	async put(key: string, body: Uint8Array, options: { contentType: string }): Promise<ObjectMetadata> {
		const written = await this.#write(key, body, options, false);
		if (!written) throw new Error(`Writing object ${key} was refused`);
		return written;
	}

	/**
	 * Stores the object only where none is held, atomically: a hard link from the synced temporary file either creates the object or
	 * fails with EEXIST, so two writers racing one key cannot clobber each other between a check and a write. Returns whether this
	 * call stored it; an existing object is left byte-for-byte untouched.
	 */
	async putExclusive(key: string, body: Uint8Array, options: { contentType: string }): Promise<boolean> {
		return (await this.#write(key, body, options, true)) !== null;
	}

	/** The directory a key's file lives in must really be inside the store's directory, symlinks resolved: a planted link that points outside refuses the write. */
	async #assertInside(key: string, dir: string, fs: FsPromises, pm: PathModule, root: string): Promise<void> {
		const [realDir, realRoot] = await Promise.all([fs.realpath(dir), fs.realpath(root)]);
		if (realDir !== realRoot && !realDir.startsWith(realRoot + pm.sep)) throw new InvalidObjectKey(key, "its directory resolves outside the object store (a symlink leaves the store)");
	}

	async #write(key: string, body: Uint8Array, options: { contentType: string }, exclusive: boolean): Promise<ObjectMetadata | null> {
		const { fs, path: pm, root } = await this.#ready();
		const path = pathOf(root, key, pm);
		const metadata = { key, size: body.length, contentType: options.contentType, etag: `"${createHash("sha256").update(body).digest("hex")}"` };
		const header = Buffer.from(JSON.stringify({ contentType: metadata.contentType, size: metadata.size, etag: metadata.etag, key }));
		const length = Buffer.alloc(4);
		length.writeUInt32BE(header.length);
		// A delete removes the folders it empties, which can be this one between making it and writing in it; making it again settles that.
		for (let attempt = 0; ; attempt++) {
			const temporary = pm.join(pm.dirname(path), `${randomBytes(8).toString("hex")}.tmp`);
			try {
				await fs.mkdir(pm.dirname(path), { recursive: true });
				await this.#assertInside(key, pm.dirname(path), fs, pm, root);
				const file = await fs.open(temporary, "wx", 0o600);
				try {
					await file.writeFile(length);
					await file.writeFile(header);
					await file.writeFile(body);
					await file.sync();
				} catch (error) {
					await file.close();
					await fs.unlink(temporary).catch(() => undefined);
					throw error;
				}
				await file.close();
				if (exclusive) {
					try {
						await fs.link(temporary, path);
					} catch (error) {
						await fs.unlink(temporary).catch(() => undefined);
						if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
						throw error;
					}
					await fs.unlink(temporary);
				} else {
					try {
						await fs.rename(temporary, path);
					} catch (error) {
						await fs.unlink(temporary).catch(() => undefined);
						throw error;
					}
				}
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT" && attempt < 3) continue;
				throw error;
			}
		}
		// Makes the rename itself durable; a filesystem that cannot sync a folder keeps its guarantee without it.
		const folder = await fs.open(pm.dirname(path), "r").catch(() => undefined);
		await folder?.sync().catch(() => undefined);
		await folder?.close().catch(() => undefined);
		return metadata;
	}

	async #read(key: string, range?: ObjectRange): Promise<{ metadata: ObjectMetadata; body?: Uint8Array } | null> {
		const { fs, path: pm, root } = await this.#ready();
		const path = pathOf(root, key, pm);
		let file;
		try {
			file = await fs.open(path, "r");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
			throw error;
		}
		try {
			const length = Buffer.alloc(4);
			await file.read(length, 0, 4, 0);
			const header = Buffer.alloc(headerLengthOf(length));
			await file.read(header, 0, header.length, 4);
			const parsed = JSON.parse(header.toString("utf8")) as { contentType: string; size: number; etag: string };
			const metadata = { key, size: parsed.size, contentType: parsed.contentType, etag: parsed.etag };
			if (range === undefined) return { metadata };
			const start = 4 + header.length;
			const first = Math.max(range.start, 0);
			const last = Math.min(range.end, parsed.size - 1);
			const body = Buffer.alloc(Math.max(last - first + 1, 0));
			if (body.length) await file.read(body, 0, body.length, start + first);
			return { metadata, body };
		} finally {
			await file.close();
		}
	}

	/** The whole object, or the inclusive byte range, which is cut to the object's end (a range that starts past it is empty) as `MemoryObjectStore` does. */
	async get(key: string, range?: ObjectRange): Promise<{ body: Uint8Array; metadata: ObjectMetadata } | null> {
		const found = await this.#read(key, range ?? { start: 0, end: Number.MAX_SAFE_INTEGER });
		return found ? { body: found.body!, metadata: found.metadata } : null;
	}

	async head(key: string): Promise<ObjectMetadata | null> {
		return (await this.#read(key))?.metadata ?? null;
	}

	/** Removes the object, and the folders that are left empty; an object that is not there is already deleted. */
	async delete(key: string): Promise<void> {
		const { fs, path: pm, root } = await this.#ready();
		const path = pathOf(root, key, pm);
		try {
			await fs.unlink(path);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
			return;
		}
		for (let folder = pm.dirname(path); folder !== root && folder.startsWith(root + pm.sep); folder = pm.dirname(folder)) {
			try {
				if ((await fs.readdir(folder)).length > 0) break;
				await fs.rmdir(folder);
			} catch {
				break;
			}
		}
	}

	async presign(): Promise<string> {
		throw new Error("A file object store cannot presign: objects are served through the Gate, which checks who may read them. Use an S3 object store (PIM_S3_ENDPOINT) for presigned URLs.");
	}

	/**
	 * Every object in the directory, as S3 would list it. A file written before headers carried the key is read back from its path, which reverses the encoding `pathOf` wrote; a hashed
	 * long segment cannot be reversed, so such a file refuses the listing rather than report a wrong key. Temporary files of interrupted writes are not objects and are skipped. Each key is
	 * checked to name the file it was found in, so a renamed or planted file fails the listing instead of being inventoried under a key it does not hold.
	 */
	async list(): Promise<ListedObject[]> {
		const { fs, path: pm, root } = await this.#ready();
		const out: ListedObject[] = [];
		const walk = async (dir: string): Promise<void> => {
			let entries;
			try {
				entries = await fs.readdir(dir, { withFileTypes: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
				throw error;
			}
			for (const entry of entries) {
				const full = pm.join(dir, entry.name);
				if (entry.isDirectory()) await walk(full);
				else if (entry.isFile() && entry.name.endsWith(FILE_SUFFIX)) out.push(await this.#listed(full));
			}
		};
		await walk(root);
		return out.sort((a, b) => (a.key < b.key ? -1 : 1));
	}

	async #listed(path: string): Promise<ListedObject> {
		const { fs, path: pm, root } = await this.#ready();
		const file = await fs.open(path, "r");
		try {
			const length = Buffer.alloc(4);
			if ((await file.read(length, 0, 4, 0)).bytesRead !== 4) throw new Error(`Object file ${path} is too short to hold a header`);
			const header = Buffer.alloc(headerLengthOf(length));
			if ((await file.read(header, 0, header.length, 4)).bytesRead !== header.length) throw new Error(`Object file ${path} has a truncated header`);
			const parsed = JSON.parse(header.toString("utf8")) as { contentType: string; size: number; etag: string; key?: string };
			const key = parsed.key ?? this.#keyOfPath(root, pm, path);
			if (pathOf(root, key, pm) !== path) throw new Error(`Object file ${path} does not hold the object its header names (${key})`);
			return { key, size: parsed.size, contentType: parsed.contentType, etag: parsed.etag };
		} finally {
			await file.close();
		}
	}

	/** The key a path encodes, by undoing `pathOf`'s percent-encoding. A `~<sha256>` hashed segment has no original to undo to. */
	#keyOfPath(root: string, pm: PathModule, path: string): string {
		const rel = path.slice(root.length + 1);
		const segments = rel.split(pm.sep);
		segments[segments.length - 1] = segments.at(-1)!.slice(0, -FILE_SUFFIX.length);
		const decoded = segments.map((segment) => {
			if (segment.startsWith("~")) throw new Error(`Object file ${path} has a hashed long segment and its header predates listing support, so its key cannot be recovered; rewrite the object through Pim first`);
			return Buffer.from(segment.replace(/%([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), "latin1").toString("utf8");
		});
		return decoded.join("/");
	}
}

/** The store a process is configured with: files in `PIM_OBJECT_STORE_DIR`, else the S3 service. `credentials` are the S3 ones; the AWS defaults apply without them. */
export function objectStoreOf(config: Pick<ProcessConfig, "objectStoreDir" | "s3">, credentials?: S3ClientConfig["credentials"]): ObjectStore {
	if (config.objectStoreDir) return new FileObjectStore(config.objectStoreDir);
	if (!config.s3) throw new Error("No object store is configured: set PIM_OBJECT_STORE_DIR, or PIM_S3_ENDPOINT and PIM_S3_BUCKET");
	return new S3ObjectStore(config.s3.bucket, { endpoint: config.s3.endpoint, region: config.s3.region, ...(credentials ? { credentials } : {}) });
}

/** A conditional write (`put` with `expect`) that found something else there: what the object is now, or null where there is none. */
export class ObjectConflict extends PimError {
	constructor(readonly expected: string, readonly current: { sha256: string; size: number; at: Date } | null) {
		super(412, "precondition_failed", "The file changed since it was read");
	}
}

export type Served = { status: 200 | 206 | 416; headers: Record<string, string>; body: Uint8Array };

/** Parses one `Range: bytes=a-b | a- | -n` against a size; null means unsatisfiable. Multiple ranges are not supported and answer with the whole object. */
export function parseRange(header: string, size: number): { start: number; end: number } | null | "whole" {
	const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!m) return "whole";
	const [, a = "", b = ""] = m;
	if (a === "" && b === "") return "whole";
	let start: number;
	let end: number;
	if (a === "") {
		const n = Number(b);
		if (n === 0) return null;
		start = Math.max(size - n, 0);
		end = size - 1;
	} else {
		start = Number(a);
		end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
	}
	return start >= size || start > end ? null : { start, end };
}

/** Object metadata and access control in PostgreSQL, bytes in a ObjectStore. The ACL row decides who reads; the store holds no permissions. */
export class Objects {
	constructor(private readonly db: Db, private readonly store: ObjectStore, private readonly opts: { hideSuspended?: boolean } = {}, private readonly authz = new Authorizer(db)) {}

	/** The object store behind this service, for the process wiring that keeps its own objects in it (such as a chat's REPL snapshots). */
	get objectStore(): ObjectStore {
		return this.store;
	}

	/**
	 * Stores an object. With `expect`, only over the object that has that hash (`"absent"`: only where there is none), checked under a lock on the key in the same transaction as the write,
	 * so two writers holding the same hash cannot both win; the loser gets an `ObjectConflict` saying what is there.
	 */
	async put(p: Principal, input: { bytes: Uint8Array; contentType: string; purpose: "image" | "media" | "artifact_file" | "file"; acl?: "private" | "public"; key?: string; expect?: string }): Promise<{ key: string; contentType: string }> {
		await this.authz.enforce(p, "api:write");
		let contentType = input.contentType;
		if (input.purpose === "image") {
			const sniffed = sniffImage(input.bytes);
			if (!sniffed) throw new BadRequestError("That file is not a PNG, JPEG, GIF or WebP image");
			contentType = sniffed;
		}
		const key = input.key ?? `${p.ownerId}/${randomBytes(12).toString("hex")}`;
		if (!key.startsWith(`${p.ownerId}/`)) throw new BadRequestError("An object lives under its owner");
		const record = (tx: Tx) =>
			tx.query(
				"INSERT INTO pim_app.objects (key, owner_id, purpose, content_type, size, sha256, acl) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (key) DO UPDATE SET content_type = $4, size = $5, sha256 = $6, acl = $7, deleted_at = NULL",
				[key, p.ownerId, input.purpose, contentType, input.bytes.length, createHash("sha256").update(input.bytes).digest("hex"), input.acl ?? "private"],
			);
		if (input.expect === undefined) {
			await this.store.put(key, input.bytes, { contentType });
			await this.db.owner(p.ownerId, record);
		} else {
			const expect = input.expect;
			await this.db.owner(p.ownerId, async (tx) => {
				await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
				const current = (await tx.query("SELECT size, sha256, created_at FROM pim_app.objects WHERE key = $1 AND deleted_at IS NULL", [key])).rows[0] as { size: string; sha256: string; created_at: Date } | undefined;
				if (expect === "absent" ? current : current?.sha256 !== expect) throw new ObjectConflict(expect, current ? { sha256: current.sha256, size: Number(current.size), at: current.created_at } : null);
				await this.store.put(key, input.bytes, { contentType });
				await record(tx);
			});
		}
		return { key, contentType };
	}

	/**
	 * Copies a public object, such as the icon a gallery agent has, into another owner's space. Registration and adoption do it before the account can act,
	 * so it checks no one's permission: the caller has decided to give the copy. The source must be public; null when it is gone.
	 */
	async copyPublic(toOwner: string, key: string): Promise<string | null> {
		const meta = await this.db.lookup(key, async (tx) => (await tx.query("SELECT content_type FROM pim_app.objects WHERE key = $1 AND acl = 'public' AND deleted_at IS NULL", [key])).rows[0]);
		const got = meta ? await this.store.get(key) : null;
		if (!got) return null;
		const copy = `${toOwner}/${randomBytes(12).toString("hex")}`;
		await this.store.put(copy, got.body, { contentType: meta.content_type });
		await this.db.owner(toOwner, (tx) => tx.query("INSERT INTO pim_app.objects (key, owner_id, purpose, content_type, size, sha256, acl) VALUES ($1,$2,'image',$3,$4,$5,'public')", [copy, toOwner, meta.content_type, got.body.length, createHash("sha256").update(got.body).digest("hex")]));
		return copy;
	}

	/**
	 * Serves an object. A public object is served to anyone while its owner's account is not deleted; a private one only to its owner (live).
	 * `Range` gives 206 with Content-Range, so video and audio seek; a range past the end gives 416.
	 */
	async serve(p: Principal | null, key: string, rangeHeader?: string, options: { trusted?: boolean } = {}): Promise<Served> {
		const ownerId = key.split("/")[0] ?? "";
		const meta = await this.db.lookup(key, async (tx) => (await tx.query("SELECT owner_id, content_type, size, acl, sha256 FROM pim_app.objects WHERE key = $1 AND deleted_at IS NULL", [key])).rows[0]);
		if (!meta) throw new NotFoundError();
		const mine = p && p.ownerId === meta.owner_id;
		if (meta.acl !== "public" && !mine) throw new NotFoundError();
		// `trusted`: the caller is the host reading its own owner's file for the agent's prompt, which is no act of the principal and leaves no audit row.
		if (mine) {
			if (!options.trusted) await this.authz.enforce(p!, "api:read");
		} else {
			// Serving rules for someone else's public object: a deleted author's is gone (410); a suspended author's stays served unless the instance hides it (audit U3).
			const author = await this.authz.account(ownerId);
			if (!author || author.status === "deleting" || author.status === "deleted") throw new GoneError("The author of this has deleted their account");
			if (author.status === "suspended" && this.opts.hideSuspended) throw new NotFoundError();
		}
		const size = Number(meta.size);
		const base = { "content-type": meta.content_type, "accept-ranges": "bytes", etag: `"${meta.sha256}"`, "x-content-type-options": "nosniff" };
		const range = rangeHeader ? parseRange(rangeHeader, size) : "whole";
		if (range === null) return { status: 416, headers: { ...base, "content-range": `bytes */${size}` }, body: new Uint8Array() };
		if (range === "whole") return { status: 200, headers: { ...base, "content-length": String(size) }, body: await this.#bytes(key) };
		return { status: 206, headers: { ...base, "content-range": `bytes ${range.start}-${range.end}/${size}`, "content-length": String(range.end - range.start + 1) }, body: await this.#bytes(key, range) };
	}

	async #bytes(key: string, range?: { start: number; end: number }): Promise<Uint8Array> {
		const got = await this.store.get(key, range);
		if (!got) throw new NotFoundError("No such object");
		return got.body;
	}

	async delete(p: Principal, key: string): Promise<void> {
		await this.authz.enforce(p, "api:write");
		const n = await this.db.owner(p.ownerId, async (tx) => (await tx.query("UPDATE pim_app.objects SET deleted_at = now() WHERE key = $1 AND deleted_at IS NULL", [key])).rowCount);
		if (!n) throw new NotFoundError();
		await this.store.delete(key);
	}
}
