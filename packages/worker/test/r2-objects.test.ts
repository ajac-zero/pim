import { describe, expect, it } from "vitest";
import { S3ObjectStore } from "@pim/app/objects";
import { objectStoreOfEnv, type WorkerEnv } from "../src/env.ts";
import { R2ObjectStore } from "../src/r2-objects.ts";
import { MemoryR2Bucket } from "./support/fakes.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("R2ObjectStore conformance", () => {
	it("puts, gets, heads and deletes with quoted etags and the content type kept", async () => {
		const store = new R2ObjectStore(new MemoryR2Bucket());
		const meta = await store.put("owner-1/img.png", bytes("png-bytes"), { contentType: "image/png" });
		expect(meta.key).toBe("owner-1/img.png");
		expect(meta.size).toBe(9);
		expect(meta.contentType).toBe("image/png");
		expect(meta.etag).toMatch(/^"[0-9a-f]{32}"$/);

		const got = await store.get("owner-1/img.png");
		expect(got?.metadata).toEqual(meta);
		expect(new TextDecoder().decode(got!.body)).toBe("png-bytes");

		expect(await store.head("owner-1/img.png")).toEqual(meta);

		await store.delete("owner-1/img.png");
		expect(await store.head("owner-1/img.png")).toBeNull();
		expect(await store.get("owner-1/img.png")).toBeNull();
	});

	it("reads an inclusive range, clamped to the object's end, with the whole object's metadata", async () => {
		const store = new R2ObjectStore(new MemoryR2Bucket());
		await store.put("k", bytes("0123456789"), { contentType: "text/plain" });
		const ranged = await store.get("k", { start: 2, end: 5 });
		expect(new TextDecoder().decode(ranged!.body)).toBe("2345");
		expect(ranged!.metadata.size).toBe(10);
		const clamped = await store.get("k", { start: 8, end: 99 });
		expect(new TextDecoder().decode(clamped!.body)).toBe("89");
		const pastEnd = await store.get("k", { start: 10, end: 12 });
		expect(pastEnd!.body.length).toBe(0);
		expect(pastEnd!.metadata.size).toBe(10);
	});

	it("answers null for a missing object, lists what it holds, and refuses to presign", async () => {
		const store = new R2ObjectStore(new MemoryR2Bucket());
		expect(await store.get("missing")).toBeNull();
		expect(await store.head("missing")).toBeNull();
		await store.put("b/2", bytes("two"), { contentType: "text/plain" });
		await store.put("a/1", bytes("one!"), { contentType: "text/plain" });
		const listed = await store.list();
		expect(listed.map((entry) => entry.key)).toEqual(["a/1", "b/2"]);
		expect(listed[0]).toMatchObject({ size: 4 });
		expect(listed[0]!.etag).toMatch(/^"/);
		await expect(store.presign("a/1", { method: "GET", expiresInSeconds: 60 })).rejects.toThrow("cannot presign");
		await store.delete("missing");
	});
});

describe("objectStoreOfEnv", () => {
	it("selects R2 when bound, S3 when PIM_S3_* is set, and throws when neither is", () => {
		const r2 = objectStoreOfEnv({ OBJECTS: new MemoryR2Bucket() } satisfies WorkerEnv);
		expect(r2).toBeInstanceOf(R2ObjectStore);
		const s3 = objectStoreOfEnv({ PIM_S3_ENDPOINT: "http://127.0.0.1:9000", PIM_S3_BUCKET: "pim", PIM_S3_ACCESS_KEY: "k", PIM_S3_SECRET_KEY: "s" } satisfies WorkerEnv);
		expect(s3).toBeInstanceOf(S3ObjectStore);
		expect(() => objectStoreOfEnv({})).toThrow("No object store is configured");
	});
});
