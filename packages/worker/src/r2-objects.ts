import type { ObjectMetadata, ObjectRange, ObjectStore } from "@pim/contracts/platform";
import type { ListedObject } from "@pim/app/objects";

/** R2 reports its etag as bare hex; S3 and the other stores report it quoted. Quote it here so an etag means the same thing on every store. */
const quoted = (etag: string) => (etag.startsWith('"') ? etag : `"${etag}"`);

const metadataOf = (object: R2ObjectLike, contentType: string): ObjectMetadata => ({
	key: object.key,
	size: object.size,
	contentType: object.httpMetadata?.contentType ?? contentType,
	etag: quoted(object.etag),
});

/**
 * `ObjectStore` over a Cloudflare `R2Bucket` binding: the bytes and their content type go
 * through the binding, and a range read is cut to the object's end first (past it, the body
 * is empty and the metadata still describes the whole object, as the file store answers).
 * A missing object is `null`, never an error. Presigning is refused, as the file store
 * refuses it: Pim serves objects through the Gate, which checks who may read them, and
 * never hands out a storage address; a deployment that needs presigned URLs sets `PIM_S3_*`
 * and gets `S3ObjectStore` instead.
 */
export class R2ObjectStore implements ObjectStore {
	constructor(private readonly bucket: R2BucketLike) {}

	async put(key: string, body: Uint8Array, options: { contentType: string }): Promise<ObjectMetadata> {
		const out = await this.bucket.put(key, body, { httpMetadata: { contentType: options.contentType } });
		return metadataOf(out, options.contentType);
	}

	async get(key: string, range?: ObjectRange): Promise<{ body: Uint8Array; metadata: ObjectMetadata } | null> {
		if (!range) {
			const object = await this.bucket.get(key);
			if (!object) return null;
			return { body: new Uint8Array(await object.arrayBuffer()), metadata: metadataOf(object, "application/octet-stream") };
		}
		const head = await this.bucket.head(key);
		if (!head) return null;
		const metadata = metadataOf(head, "application/octet-stream");
		const start = Math.max(range.start, 0);
		const end = Math.min(range.end, head.size - 1);
		if (start > end) return { body: new Uint8Array(), metadata };
		const object = await this.bucket.get(key, { range: { offset: start, length: end - start + 1 } });
		if (!object) return null;
		return { body: new Uint8Array(await object.arrayBuffer()), metadata };
	}

	async head(key: string): Promise<ObjectMetadata | null> {
		const object = await this.bucket.head(key);
		return object ? metadataOf(object, "application/octet-stream") : null;
	}

	async delete(key: string): Promise<void> {
		await this.bucket.delete(key);
	}

	async presign(_key: string, _options: { method: "GET" | "PUT"; expiresInSeconds: number; contentType?: string }): Promise<string> {
		throw new Error("An R2 binding cannot presign: objects are served through the Gate, which checks who may read them. Use an S3 object store (PIM_S3_ENDPOINT) for presigned URLs.");
	}

	/** Every key in the bucket, page by page, as S3 lists them. */
	async list(): Promise<ListedObject[]> {
		const out: ListedObject[] = [];
		let cursor: string | undefined;
		do {
			const page = await this.bucket.list(cursor ? { cursor } : {});
			for (const object of page.objects) out.push({ key: object.key, size: object.size, etag: quoted(object.etag) });
			cursor = page.truncated && page.cursor ? page.cursor : undefined;
		} while (cursor);
		return out.sort((a, b) => (a.key < b.key ? -1 : 1));
	}
}
