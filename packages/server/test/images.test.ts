// Pictures as Pim reads them: what it sends a model, refuses, or fits down. Real encoded pictures stand in for
// what a person attaches and what a script emits, so a header-only check cannot pass for a whole picture.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { normalizeOutputImages } from "../src/codemode/engine.ts";
import { fitImage, messageParts } from "../src/message-images.ts";

describe("a picture that cannot be sent as it is", () => {
	// Real encoded pictures, generated here so their bytes are whole: noise, which no header-only check
	// can tell from a picture cut short part-way once the end is removed.
	const noise = (width: number, height: number) => sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } });
	const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
	const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="red"/></svg>`);

	it("is refused by fitting, however well its header reads", async () => {
		const png = await noise(64, 64).png().toBuffer();
		const jpeg = await noise(64, 64).jpeg({ quality: 90 }).toBuffer();
		// Cut short part-way: the header and size still read, and the sandbox's own image() gate (strict
		// base64 plus a signature) still passes these, but the pixels are not whole.
		expect(await fitImage(png.subarray(0, 100))).toBeNull();
		expect(await fitImage(jpeg.subarray(0, 500))).toBeNull();
		expect(await fitImage(svg)).toBeNull();
		expect(await fitImage(png)).toMatchObject({ type: "image", mimeType: "image/png", data: b64(png) });
		// A person's attachment cut short is refused outright, so it never enters the history.
		await expect(messageParts([{ type: "image", data: b64(png.subarray(0, 100)), mimeType: "image/png" }])).rejects.toThrowError(/must be a PNG, JPEG, WebP or GIF/);
	});

	it("is fitted down when it is whole but oversize", async () => {
		const big = await noise(1200, 1200).png().toBuffer();
		expect(big.length).toBeGreaterThan(700_000);
		const fitted = await fitImage(big);
		expect(fitted?.mimeType).toBe("image/jpeg");
		expect(Buffer.from(fitted!.data, "base64").length).toBeLessThanOrEqual(700_000);
	});

	it("leaves the codemode engine's output as placeholders or fitted pictures, never as the bytes a script emitted", async () => {
		const png = await noise(64, 64).png().toBuffer();
		const jpeg = await noise(64, 64).jpeg({ quality: 90 }).toBuffer();
		const big = await noise(1200, 1200).png().toBuffer();
		const items = await normalizeOutputImages([
			{ type: "text", text: "shot" },
			{ type: "image", data: b64(svg), mimeType: "image/png" },
			{ type: "image", data: b64(png.subarray(0, 100)), mimeType: "image/png" },
			{ type: "image", data: b64(jpeg), mimeType: "image/png" },
			{ type: "image", data: b64(big), mimeType: "image/png" },
		]);
		expect(items[0]).toEqual({ type: "text", text: "shot" });
		expect(items[1]).toMatchObject({ type: "text", text: expect.stringContaining("not a PNG, JPEG, GIF or WebP") });
		expect(items[2]).toMatchObject({ type: "text", text: expect.stringContaining("not a readable PNG, JPEG, GIF or WebP") });
		// The wrong declared type is corrected from the bytes, the oversize picture fitted under the limit.
		expect(items[3]).toEqual({ type: "image", data: b64(jpeg), mimeType: "image/jpeg" });
		expect(items[4]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
		expect(Buffer.from((items[4] as { data: string }).data, "base64").length).toBeLessThanOrEqual(700_000);
	});
});
