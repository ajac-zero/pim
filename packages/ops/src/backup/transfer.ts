import { createHash } from "node:crypto";
import type { ObjectStore } from "@pim/contracts/platform";
import type { ListedObject } from "./objects.ts";

/** An object store that can list itself: what a transfer between two layouts (an S3 bucket mirror and a file directory) needs beyond the contracts' store. */
export interface ListableObjectStore extends ObjectStore {
	list(): Promise<readonly ListedObject[]>;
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
 * Every source object is read and hashed, and checked against `expected` when given, before anything is written, so a corrupt or
 * mismatched source fails the transfer whole rather than half-way. An object already at the destination with the same bytes is
 * skipped, which makes a failed transfer safe to run again; one with different bytes refuses it. A key whose first segment is not
 * the owner `expected` names for it is mixed ownership and refuses it too. Nothing is ever deleted from either store.
 */
export async function transferObjects(input: {
	readonly from: ListableObjectStore;
	readonly to: ListableObjectStore;
	readonly expected?: readonly ExpectedObject[];
}): Promise<TransferSummary> {
	const expected = new Map<string, ExpectedObject>();
	for (const entry of input.expected ?? []) {
		if (expected.has(entry.key)) throw new Error(`The expected objects name ${entry.key} twice`);
		expected.set(entry.key, entry);
	}
	const sourceList = await input.from.list();
	const sourceKeys = new Set<string>();
	for (const entry of sourceList) {
		if (sourceKeys.has(entry.key)) throw new Error(`The source lists ${entry.key} twice`);
		sourceKeys.add(entry.key);
		if (expected.size > 0 && !expected.has(entry.key)) throw new Error(`The source holds ${entry.key}, which the database does not name as an object: refusing to guess whether it belongs`);
	}
	for (const key of expected.keys()) if (!sourceKeys.has(key)) throw new Error(`The database names ${key} as an object but the source does not hold it: refusing the transfer`);

	const staged: { key: string; body: Uint8Array; sha256: string; contentType: string }[] = [];
	for (const entry of sourceList) {
		const want = expected.get(entry.key);
		if (want?.ownerId && entry.key.split("/")[0] !== want.ownerId) throw new Error(`Object ${entry.key} sits under another owner's name than the database records (${want.ownerId}): mixed ownership, refusing the transfer`);
		const got = await input.from.get(entry.key);
		if (!got) throw new Error(`The source listed ${entry.key} but no longer holds it: refusing the transfer`);
		if (got.body.length !== entry.size) throw new Error(`Object ${entry.key} changed size while it was listed (${entry.size} then ${got.body.length} bytes): refusing the transfer`);
		const digest = sha256(got.body);
		if (want && (want.size !== got.body.length || want.sha256 !== digest)) throw new Error(`Object ${entry.key} does not match the database (size ${want.size}, sha256 ${want.sha256.slice(0, 12)}…): the source bytes are corrupt or the wrong copy, refusing the transfer`);
		staged.push({ key: entry.key, body: got.body, sha256: digest, contentType: want?.contentType ?? (got.metadata.contentType === "application/octet-stream" && entry.contentType ? entry.contentType : got.metadata.contentType) });
	}

	const copied: string[] = [];
	const skippedIdentical: string[] = [];
	let bytes = 0;
	for (const object of staged) {
		const existing = await input.to.get(object.key);
		if (existing) {
			if (sha256(existing.body) === object.sha256) {
				skippedIdentical.push(object.key);
				continue;
			}
			throw new Error(`The destination already holds different bytes at ${object.key}: refusing to overwrite it`);
		}
		await input.to.put(object.key, object.body, { contentType: object.contentType });
		const written = await input.to.get(object.key);
		if (!written || sha256(written.body) !== object.sha256) throw new Error(`Object ${object.key} did not arrive intact at the destination: refusing to call the transfer done`);
		copied.push(object.key);
		bytes += object.body.length;
	}
	return { copied, skippedIdentical, bytes };
}
