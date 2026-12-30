import { createHash } from "node:crypto";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { ObjectStore } from "@pim/contracts/platform";

/**
 * Pictures a conversation carries (a person's upload, a connector's answer, codemode's `image(...)`) are kept in the object store, not in the
 * entry that mentions them. An entry stores `{ type: "image", mimeType, mediaRef: { sha256, bytes } }` where the model was given
 * `{ type: "image", data, mimeType }`; the bytes live at `owners/<ownerId>/media/<sha256>`, named by their own hash, so one picture sent
 * twice, forked into another chat or returned by two tools is stored once. A model's request is built from the hydrated entry
 * (`PgPiStorage`, for the Runner); a projection for the person never is, and shows the picture by `/api/media/<sha256>` instead.
 */
export type MediaRef = { readonly sha256: string; readonly bytes: number };

/** What `PgPiStorage` asks of the pictures' store: offload before an entry is written, hydrate after one is read for a model. */
export interface EntryMedia {
	/** The entry with every inline picture moved to the object store and replaced by its reference. Idempotent; an entry without inline pictures is returned as it is. */
	offload(ownerId: string, entry: EntryRecord): Promise<EntryRecord>;
	/** The entry with every referenced picture put back inline, for a model. A picture whose object is gone becomes a short text part, so one lost object costs a picture and not the chat. */
	hydrate(ownerId: string, entry: EntryRecord): Promise<EntryRecord>;
}

/** Where an owner's picture is kept; the owner is in the key so no request can name another's. */
export const mediaKey = (ownerId: string, sha256: string): string => `owners/${ownerId}/media/${sha256}`;

/** The prefix every picture of one owner is kept under. */
export const mediaPrefix = (ownerId: string): string => `owners/${ownerId}/media/`;

export const SHA256 = /^[0-9a-f]{64}$/;

/** The pictures a stored entry record names, by their hashes, as `offload` writes them. */
export const mediaRefsIn = (record: string): string[] => [...record.matchAll(/"mediaRef":\{"sha256":"([0-9a-f]{64})"/g)].map((match) => match[1]!);

type Part = Record<string, unknown>;
const isImage = (part: unknown): part is Part => typeof part === "object" && part !== null && (part as Part).type === "image";
const hasInline = (part: Part): boolean => typeof part.data === "string" && part.data !== "";
const refOf = (part: Part): MediaRef | undefined => {
	const ref = part.mediaRef as Partial<MediaRef> | undefined;
	return typeof ref?.sha256 === "string" && SHA256.test(ref.sha256) && typeof ref.bytes === "number" ? { sha256: ref.sha256, bytes: ref.bytes } : undefined;
};

/** The content arrays of an entry's messages: the places a picture can be. */
function contentsOf(entry: EntryRecord): Part[][] {
	const messages = (entry as { model?: unknown }).model;
	if (!Array.isArray(messages)) return [];
	return messages.flatMap((message) => {
		const content = (message as { content?: unknown } | null)?.content;
		return Array.isArray(content) ? [content as Part[]] : [];
	});
}

/** Whether an entry carries a picture inline: the cheap test that lets an ordinary entry through untouched. */
export function hasInlineMedia(entry: EntryRecord): boolean {
	return contentsOf(entry).some((content) => content.some((part) => isImage(part) && hasInline(part)));
}

/** Decodes base64 as providers do, forgiving wrapped lines. Null when the text is not base64. */
export function decodeImage(data: string): Uint8Array | null {
	const clean = data.replace(/\s+/g, "");
	if (clean === "" || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(clean)) return null;
	return Buffer.from(clean, "base64");
}

export const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** An entry with `change` applied to each content array, copying only what changed. */
async function mapContent(entry: EntryRecord, change: (part: Part) => Promise<Part>): Promise<EntryRecord> {
	const messages = (entry as { model?: unknown }).model;
	if (!Array.isArray(messages)) return entry;
	let touched = false;
	const model = await Promise.all(
		messages.map(async (message) => {
			const content = (message as { content?: unknown } | null)?.content;
			if (!Array.isArray(content) || !content.some((part) => isImage(part))) return message;
			const next = await Promise.all((content as Part[]).map(async (part) => (isImage(part) ? await change(part) : part)));
			if (next.every((part, index) => part === content[index])) return message;
			touched = true;
			return { ...(message as object), content: next };
		}),
	);
	return touched ? ({ ...entry, model } as EntryRecord) : entry;
}

/** The image content the entry had, as a model is given it: `data` base64 and no reference. */
const inline = (part: Part, data: string): Part => {
	const { mediaRef: _ref, ...rest } = part;
	return { ...rest, data };
};

export function entryMedia(objects: ObjectStore): EntryMedia {
	// A picture two entries of one commit share is written once: the second waits for the first's write instead of racing it.
	const writing = new Map<string, Promise<void>>();
	const store = (key: string, bytes: Uint8Array, contentType: string): Promise<void> => {
		const pending = writing.get(key) ?? objects.head(key).then(async (found) => void (found === null && (await objects.put(key, bytes, { contentType }))));
		writing.set(key, pending);
		return pending.finally(() => writing.delete(key));
	};
	return {
		async offload(ownerId, entry) {
			if (!hasInlineMedia(entry)) return entry;
			return mapContent(entry, async (part) => {
				if (!hasInline(part)) return part;
				const bytes = decodeImage(part.data as string);
				// Not base64: left as it was, for whatever reads it to refuse, rather than lost here.
				if (bytes === null || bytes.length === 0) return part;
				const sha256 = sha256Of(bytes);
				const key = mediaKey(ownerId, sha256);
				await store(key, bytes, typeof part.mimeType === "string" ? part.mimeType : "application/octet-stream");
				const { data: _data, ...rest } = part;
				return { ...rest, mediaRef: { sha256, bytes: bytes.length } };
			});
		},
		async hydrate(ownerId, entry) {
			return mapContent(entry, async (part) => {
				const ref = refOf(part);
				if (ref === undefined || hasInline(part)) return part;
				let got: Awaited<ReturnType<ObjectStore["get"]>> = null;
				try {
					got = await objects.get(mediaKey(ownerId, ref.sha256));
				} catch {
					got = null;
				}
				if (got === null) return { type: "text", text: "[An image that was here is no longer available]" };
				return inline(part, Buffer.from(got.body).toString("base64"));
			});
		},
	};
}
