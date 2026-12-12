/**
 * The one check every picture bound for a model goes through, wherever it came from: a tool result, a
 * connector's answer, a coding harness's transcript, or a chat's own history being sent again. A provider
 * rejects the whole request over one picture it cannot decode (Gemini says the file is malformed or
 * corrupted), and because the history is resent on every later request, one bad picture would fail every
 * later call in the chat as well. So a picture's bytes are decoded strictly, its type is read from the
 * bytes themselves rather than from what the sender declared, and anything unreadable becomes a text
 * placeholder that says what was dropped instead of an image part.
 */

export type SniffedImageType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

const starts = (b: Uint8Array, ...sig: number[]) => sig.every((v, i) => b[i] === v);

/** The image type a file's own bytes show, whatever its name or declared type says. */
export function sniffImage(b: Uint8Array): SniffedImageType | null {
	if (starts(b, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
	if (starts(b, 0xff, 0xd8, 0xff)) return "image/jpeg";
	if (starts(b, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
	if (starts(b, 0x52, 0x49, 0x46, 0x46) && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
	return null;
}

export type NormalizedImagePart = { type: "image"; data: string; mimeType: SniffedImageType } | { type: "text"; text: string };

const text = (text: string): NormalizedImagePart => ({ type: "text", text });

/** A part's declared type as a short word for the placeholder, or undefined where there is none worth naming. */
const declaredOf = (part: { mimeType?: unknown }): string | undefined =>
	typeof part.mimeType === "string" && part.mimeType !== "" && part.mimeType.length <= 80 ? part.mimeType : undefined;

/** Decodes base64 the strict way providers do: wrapped lines and missing padding are forgiven, anything else is not. Null where the text is not base64 at all. */
function decodeBase64(payload: string): Uint8Array | null {
	const standard = payload.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
	if (standard === "" || !/^[A-Za-z0-9+/]*={0,2}$/.test(standard)) return null;
	const core = standard.replace(/=+$/, "");
	// A length of one more than a multiple of four can never be the end of a base64 text: the last
	// character would carry bits no byte can hold, which is how a truncated text shows itself.
	if (core.length % 4 === 1) return null;
	const padded = core + "=".repeat((4 - (core.length % 4)) % 4);
	try {
		return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
	} catch {
		return null;
	}
}

/** Canonical base64 for `bytes`, as a provider expects it: standard alphabet, padded, on one line. */
export function encodeBase64(bytes: Uint8Array): string {
	// Encoded in pieces so a whole picture is never one long string built byte by byte; each piece but
	// the last holds a whole number of base64 groups (its length is a multiple of three), so no padding
	// falls in the middle of the text.
	const piece = 0x8000 - (0x8000 % 3);
	const chunks: string[] = [];
	for (let i = 0; i < bytes.length; i += piece) {
		let binary = "";
		for (const byte of bytes.subarray(i, i + piece)) binary += String.fromCharCode(byte);
		chunks.push(btoa(binary));
	}
	return chunks.join("");
}

/**
 * One image part as a model may safely be sent it: the same picture with its type read from its bytes and
 * its data in canonical base64, or a text placeholder naming what was dropped. A part given only as a URL
 * becomes a placeholder, because the providers behind the gateway fetch some URLs and refuse others, and
 * the Google converter sends no bytes for one at all. `maxBytes` bounds the decoded picture where a caller
 * already has such a limit of its own.
 */
export function normalizeImagePart(part: { data?: unknown; mimeType?: unknown; url?: unknown }, options: { maxBytes?: number } = {}): NormalizedImagePart {
	let data = part.data;
	let declared = declaredOf(part);
	if (typeof data === "string" && /^data:/i.test(data)) {
		const comma = data.indexOf(",");
		const header = comma === -1 ? [] : data.slice(5, comma).split(";");
		if (!header.some((piece) => piece.toLowerCase() === "base64")) return text("[Image omitted: its data URL is not base64]");
		declared ??= header[0] ? header[0] : undefined;
		data = data.slice(comma + 1);
	}
	if (typeof data !== "string" || data === "") {
		return text(typeof part.url === "string" && part.url !== "" ? "[Image omitted: it was given as a URL, and URL images are not sent to the model]" : "[Image omitted: it carried no image data]");
	}
	const bytes = decodeBase64(data);
	if (!bytes) return text("[Image omitted: its data is not valid base64]");
	if (options.maxBytes !== undefined && bytes.length > options.maxBytes) {
		return text(`[Image omitted: it is ${bytes.length} bytes, over the ${options.maxBytes} byte limit]`);
	}
	const mimeType = sniffImage(bytes);
	if (!mimeType) return text(`[Image omitted: its bytes are not a PNG, JPEG, GIF or WebP image${declared ? ` (declared ${declared})` : ""}]`);
	return { type: "image", data: encodeBase64(bytes), mimeType };
}
