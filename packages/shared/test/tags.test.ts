import { describe, expect, it } from "vitest";
import { MAX_TAG_DEPTH, MAX_TAGS_PER_CHAT, normalizeTag, normalizeTags, tagAncestors, tagSegments } from "../src/tags.ts";

describe("chat tags", () => {
	it("normalizes slash-delimited nested tags and trims empty segments", () => {
		expect(normalizeTag("  MS / AI  ")).toBe("MS/AI");
		expect(normalizeTag("/Studio Peach//AHOF/")).toBe("Studio Peach/AHOF");
		expect(tagSegments("MS/AI/HW")).toEqual(["MS", "AI", "HW"]);
		expect(tagAncestors("MS/AI/HW")).toEqual(["MS", "MS/AI", "MS/AI/HW"]);
	});

	it("deduplicates case-insensitively and sorts canonically", () => {
		expect(normalizeTags(["Pim", "ms/ai", "MS/AI", "Amber"])).toEqual(["Amber", "ms/ai", "Pim"]);
		expect(normalizeTags([])).toEqual([]);
	});

	it("rejects empty, overly deep, overly long, or excessive tags", () => {
		expect(() => normalizeTag("   ")).toThrow(/empty/i);
		expect(() => normalizeTag("///")).toThrow(/empty/i);
		expect(() => normalizeTag("a/".repeat(MAX_TAG_DEPTH + 1))).toThrow(/levels deep/i);
		expect(() => normalizeTag("x".repeat(101))).toThrow(/100 characters/i);
		expect(() => normalizeTag("bad\u0007tag")).toThrow(/control/i);
		expect(() => normalizeTags(Array.from({ length: MAX_TAGS_PER_CHAT + 1 }, (_, i) => `tag-${i}`))).toThrow(/at most/i);
	});
});
