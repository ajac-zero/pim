/**
 * Chat tags: multi-tag labels with simulated nesting via "/" (for example "MS/AI" or
 * "Studio Peach/AHOF"). Shared between the server, app domain and web sidebar so every
 * layer normalizes, validates and splits paths identically.
 */

export const MAX_TAG_LENGTH = 100;
export const MAX_TAG_DEPTH = 8;
export const MAX_TAGS_PER_CHAT = 20;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Normalizes a single tag string (trimming around "/" and dropping empty segments).
 * Throws an Error describing why a tag is invalid when it violates length, depth or character limits.
 */
export function normalizeTag(raw: string): string {
	if (typeof raw !== "string") throw new Error("Each tag must be a string");
	if (CONTROL_CHARS.test(raw)) throw new Error("Tags cannot contain control characters");
	const segments = raw
		.split("/")
		.map((segment) => segment.trim())
		.filter((segment) => segment.length > 0);
	if (segments.length === 0) throw new Error("A tag cannot be empty");
	if (segments.length > MAX_TAG_DEPTH) throw new Error(`Tags go up to ${MAX_TAG_DEPTH} levels deep`);
	const joined = segments.join("/");
	if (joined.length > MAX_TAG_LENGTH) throw new Error(`A tag is at most ${MAX_TAG_LENGTH} characters`);
	return joined;
}

/**
 * Normalizes a list of tags for one chat: trims segments, drops case-insensitive duplicates
 * (preserving first-seen casing), enforces MAX_TAGS_PER_CHAT, and returns canonical alphabetical order.
 */
export function normalizeTags(values: unknown): string[] {
	if (!Array.isArray(values)) throw new Error("tags must be an array of strings");
	const seen = new Map<string, string>();
	for (const value of values) {
		if (typeof value !== "string") throw new Error("Each tag must be a string");
		const tag = normalizeTag(value);
		const key = tag.toLowerCase();
		if (!seen.has(key)) seen.set(key, tag);
	}
	if (seen.size > MAX_TAGS_PER_CHAT) throw new Error(`A chat holds at most ${MAX_TAGS_PER_CHAT} tags`);
	return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

/** Path segments of a normalized tag, e.g. "MS/AI" -> ["MS", "AI"]. */
export function tagSegments(tag: string): string[] {
	return tag.split("/").filter(Boolean);
}

/** Every prefix of a tag from top-level to itself, e.g. "a/b/c" -> ["a", "a/b", "a/b/c"]. */
export function tagAncestors(tag: string): string[] {
	const parts = tagSegments(tag);
	return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}
