import { createHash } from "node:crypto";
import type { ObjectStore } from "@pim/contracts/platform";
import type { ListedObject } from "./objects.ts";

/** An object store that can list itself: what a transfer between two layouts (an S3 bucket mirror and a file directory) needs beyond the contracts' store. */
export interface ListableObjectStore extends ObjectStore {
	list(): Promise<readonly ListedObject[]>;
	/**
	 * Stores an object only where none is held, atomically, returning whether this call stored it. Stores that can promise this
	 * (the file and mirror stores) make a transfer safe against a writer racing it; without it the transfer falls back to
	 * check-then-write, which a race can still defeat.
	 */
	putExclusive?(key: string, body: Uint8Array, options: { contentType: string }): Promise<boolean>;
}

/** What the database says an object is, when the caller has it: the transfer refuses anything that disagrees, and takes the content type from here when the source kept none. */
export type ExpectedObject = {
	readonly key: string;
	readonly size: number;
	readonly sha256: string;
	readonly ownerId?: string;
	readonly contentType?: string;
};

export type TransferSummary = {
	readonly copied: readonly string[];
	readonly skippedIdentical: readonly string[];
	readonly bytes: number;
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Copies every object from one store to another, verifying as it goes, and never overwriting what is already there with something else.
 * The first pass reads only listings and checks the whole set against `expected` when given — including an empty expected set, which
 * means the database names no objects and every source byte is unaccounted for — so a mismatched copy fails before anything is written.
 * The second pass then handles one object at a time (memory stays at one object, however large the bucket): it re-reads and re-hashes
 * the source object and checks it against its listing and expected row again, in case the source moved under the listing, writes it
 * with the destination's atomic no-clobber where the store offers one, and verifies what landed. An object already at the destination
 * with the same bytes is skipped, which makes a failed transfer safe to run again; one with different bytes refuses it. A key whose
 * first segment is not the owner `expected` names for it is mixed ownership and refuses it too. Nothing is ever deleted from either store.
 */
export async function transferObjects(input: {
	readonly from: ListableObjectStore;
	readonly to: ListableObjectStore;
	readonly expected?: readonly ExpectedObject[];
}): Promise<TransferSummary> {
	if (input.from === input.to) throw new Error("Source and destination are the same store: refusing to transfer an object onto itself");
	const expected = input.expected ? new Map<string, ExpectedObject>() : undefined;
	for (const entry of input.expected ?? []) {
		if (expected!.has(entry.key)) throw new Error(`The expected objects name ${entry.key} twice`);
		expected!.set(entry.key, entry);
	}

	// Pass one: listings only. No object bodies are read, so a bucket of any size is validated against the database in listing memory.
	const sourceList = await input.from.list();
	const sourceKeys = new Set<string>();
	for (const entry of sourceList) {
		if (sourceKeys.has(entry.key)) throw new Error(`The source lists ${entry.key} twice`);
		sourceKeys.add(entry.key);
		const want = expected?.get(entry.key);
		if (expected && !want) throw new Error(`The source holds ${entry.key}, which the database does not name as an object: refusing to guess whether it belongs`);
		if (want?.ownerId && entry.key.split("/")[0] !== want.ownerId) throw new Error(`Object ${entry.key} sits under another owner's name than the database records (${want.ownerId}): mixed ownership, refusing the transfer`);
		if (want && want.size !== entry.size) throw new Error(`Object ${entry.key} does not match the database (size ${want.size}, listed ${entry.size}): the source bytes are corrupt or the wrong copy, refusing the transfer`);
	}
	for (const key of expected?.keys() ?? []) if (!sourceKeys.has(key)) throw new Error(`The database names ${key} as an object but the source does not hold it: refusing the transfer`);

	// Pass two: one object at a time, revalidated against the listing it was checked under.
	const copied: string[] = [];
	const skippedIdentical: string[] = [];
	let bytes = 0;
	for (const entry of sourceList) {
		const want = expected?.get(entry.key);
		const got = await input.from.get(entry.key);
		if (!got) throw new Error(`The source listed ${entry.key} but no longer holds it: refusing the transfer`);
		if (got.body.length !== entry.size) throw new Error(`Object ${entry.key} changed size while it was listed (${entry.size} then ${got.body.length} bytes): refusing the transfer`);
		const digest = sha256(got.body);
		if (want && (want.size !== got.body.length || want.sha256 !== digest)) throw new Error(`Object ${entry.key} does not match the database (size ${want.size}, sha256 ${want.sha256.slice(0, 12)}…): the source bytes are corrupt or the wrong copy, refusing the transfer`);
		const contentType = want?.contentType ?? (got.metadata.contentType === "application/octet-stream" && entry.contentType ? entry.contentType : got.metadata.contentType);

		if (input.to.putExclusive) {
			const created = await input.to.putExclusive(entry.key, got.body, { contentType });
			if (created) {
				copied.push(entry.key);
				bytes += got.body.length;
				continue;
			}
			const existing = await input.to.get(entry.key);
			if (existing && sha256(existing.body) === digest) {
				skippedIdentical.push(entry.key);
				continue;
			}
			throw new Error(`The destination already holds different bytes at ${entry.key}: refusing to overwrite it`);
		}

		const existing = await input.to.get(entry.key);
		if (existing) {
			if (sha256(existing.body) === digest) {
				skippedIdentical.push(entry.key);
				continue;
			}
			throw new Error(`The destination already holds different bytes at ${entry.key}: refusing to overwrite it`);
		}
		await input.to.put(entry.key, got.body, { contentType });
		const written = await input.to.get(entry.key);
		if (!written || sha256(written.body) !== digest) throw new Error(`Object ${entry.key} did not arrive intact at the destination: refusing to call the transfer done`);
		copied.push(entry.key);
		bytes += got.body.length;
	}
	return { copied, skippedIdentical, bytes };
}
