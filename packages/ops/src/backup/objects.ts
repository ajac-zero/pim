import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";
import type { ObjectMetadata, ObjectRange, ObjectStore as ContractsObjectStore } from "@pim/contracts/platform";

/** What the backup tool needs from an S3-compatible store. */
export interface ObjectStore {
	put(bucket: string, key: string, bytes: Uint8Array, contentType: string | null): Promise<void>;
	get(bucket: string, key: string): Promise<Buffer | null>;
	list(bucket: string, prefix?: string): Promise<{ key: string; size: number }[]>;
	delete(bucket: string, key: string): Promise<void>;
}

const enc = (key: string) => key.split("/").map(encodeURIComponent).join("/");

/** A directory standing in for a bucket: for rehearsals and tests where no S3 server runs. */
export class FsObjectStore implements ObjectStore {
	readonly root: string;
	constructor(root: string) {
		this.root = root;
	}
	#path(bucket: string, key: string) {
		return join(this.root, bucket, enc(key));
	}
	async put(bucket: string, key: string, bytes: Uint8Array, _contentType?: string | null) {
		const path = this.#path(bucket, key);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, bytes);
	}
	async get(bucket: string, key: string) {
		return readFile(this.#path(bucket, key)).catch(() => null);
	}
	async list(bucket: string, prefix = "") {
		const out: { key: string; size: number }[] = [];
		const walk = async (dir: string, rel: string) => {
			let names: string[];
			try {
				names = await readdir(dir);
			} catch {
				return;
			}
			for (const name of names) {
				const full = join(dir, name);
				if ((await stat(full)).isDirectory()) await walk(full, `${rel}${name}/`);
				else {
					const key = decodeURIComponent(`${rel}${name}`);
					if (key.startsWith(prefix)) out.push({ key, size: (await stat(full)).size });
				}
			}
		};
		await walk(join(this.root, bucket), "");
		return out.sort((a, b) => (a.key < b.key ? -1 : 1));
	}
	async delete(bucket: string, key: string) {
		await rm(this.#path(bucket, key), { force: true });
	}
}

/** One object as a listing reports it, without reading its bytes. Mirrors `@pim/app`'s `ListedObject` structurally so this package need not import it. */
export interface ListedObject {
	readonly key: string;
	readonly size: number;
	readonly contentType?: string;
	readonly etag?: string;
}

/** The path a mirror key lives at, or a refusal: a key that is empty, absolute or carries an empty, `.` or `..` segment or a NUL names no file inside the mirror. */
function mirrorPath(root: string, key: string): string {
	if (!key || key.includes("\0") || key.startsWith("/") || key.split("/").some((s) => s === "" || s === "." || s === "..")) throw new Error(`Unsafe object key for a directory mirror: ${JSON.stringify(key)}`);
	const path = join(root, ...key.split("/"));
	if (!path.startsWith(root + sep)) throw new Error(`Object key ${JSON.stringify(key)} leaves the mirror directory`);
	return path;
}

/**
 * One bucket as the files `aws s3 sync` leaves behind (and `scripts/backup/compose-backup.sh` keeps): the key is the path, the bytes are the file, and nothing else is kept, so no content
 * type survives the trip. It reads such a directory as the contracts' object store (for a transfer into a `FileObjectStore`) and writes one back the same way. Writes go through a temporary
 * file and a rename, so a crash never leaves half an object at the key.
 */
export class MirrorObjectStore implements ContractsObjectStore {
	readonly #root: string;
	constructor(dir: string) {
		this.#root = resolve(dir);
	}

	async put(key: string, body: Uint8Array, _options: { contentType: string }): Promise<ObjectMetadata> {
		const path = mirrorPath(this.#root, key);
		await mkdir(dirname(path), { recursive: true });
		const temporary = join(dirname(path), `${randomBytes(8).toString("hex")}.tmp`);
		await writeFile(temporary, body);
		await rename(temporary, path).catch(async (error) => {
			await rm(temporary, { force: true }).catch(() => undefined);
			throw error;
		});
		return { key, size: body.length, contentType: "application/octet-stream", etag: "" };
	}

	async get(key: string, range?: ObjectRange): Promise<{ body: Uint8Array; metadata: ObjectMetadata } | null> {
		const path = mirrorPath(this.#root, key);
		const bytes = await readFile(path).catch((error) => {
			if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
			throw error;
		});
		if (bytes === null) return null;
		const body = range ? bytes.subarray(Math.max(range.start, 0), Math.min(range.end + 1, bytes.length)) : bytes;
		return { body: new Uint8Array(body), metadata: { key, size: bytes.length, contentType: "application/octet-stream", etag: "" } };
	}

	async head(key: string): Promise<ObjectMetadata | null> {
		const path = mirrorPath(this.#root, key);
		const info = await stat(path).catch(() => null);
		return info?.isFile() ? { key, size: info.size, contentType: "application/octet-stream", etag: "" } : null;
	}

	async delete(key: string): Promise<void> {
		const path = mirrorPath(this.#root, key);
		await rm(path, { force: true });
		for (let folder = dirname(path); folder !== this.#root && folder.startsWith(this.#root + sep); folder = dirname(folder)) {
			try {
				if ((await readdir(folder)).length > 0) break;
				await rmdir(folder);
			} catch {
				break;
			}
		}
	}

	presign(): Promise<string> {
		return Promise.reject(new Error("A directory mirror cannot presign: it is a copy of a bucket for backup and migration, not a store Pim serves from"));
	}

	/** Every file under the directory as an object. Temporary files of interrupted writes are not objects and are skipped. */
	async list(): Promise<ListedObject[]> {
		const out: ListedObject[] = [];
		const walk = async (dir: string, rel: string): Promise<void> => {
			let entries;
			try {
				entries = await readdir(dir, { withFileTypes: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
				throw error;
			}
			for (const entry of entries) {
				if (entry.isDirectory()) await walk(join(dir, entry.name), `${rel}${entry.name}/`);
				else if (entry.isFile() && !entry.name.endsWith(".tmp")) out.push({ key: `${rel}${entry.name}`, size: (await stat(join(dir, entry.name))).size });
			}
		};
		await walk(this.#root, "");
		return out.sort((a, b) => (a.key < b.key ? -1 : 1));
	}
}
