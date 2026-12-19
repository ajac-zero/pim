// A reply's ```cards and ```gallery blocks under `rewriteImages` (`../src/reply-blocks.ts`), the pass the reply hook runs on every answer: an image by a web address is put at its copy or left
// out, an image in the person's files stays by its `/workspace/...` path however the block stands, and a workspace address that isn't a canonical image file is left out like any other address that
// isn't Pim's own. No stack: the pass is pure, and what serves a kept path is the files route, scoped to the person.
import { describe, expect, it } from "vitest";
import { blocksAsMarkdown, imagesIn, isWorkspaceImage, replyBlocks, rewriteImages } from "../src/reply-blocks.ts";

const compare = "/workspace/Websrc/_raptor6_latest/v6_tex_compare.png";
const closeups = "/workspace/Websrc/_raptor6_latest/v6_tex_closeups.png";
const kept = "/api/images/img-0123456789abcdef0123456789abcdef";
const resolve = (address: string) => (address === "https://x.example/cat.png" ? kept : null);

describe("a reply's workspace images", () => {
	it("keeps a gallery and cards image in the person's files by its path, and puts no copy in its place", () => {
		const asked: string[] = [];
		const message =
			"Here:\n\n" +
			"```gallery\n" +
			JSON.stringify([
				{ image: compare, caption: "Compare" },
				{ image: closeups, caption: "Closeups" },
				{ image: "https://x.example/cat.png", caption: "Cat" },
			]) +
			"\n```\n\n" +
			"```cards\n" +
			JSON.stringify([{ title: "Compare", image: compare }]) +
			"\n```\n\n" +
			`![sheet](${compare}) ![cat](https://x.example/cat.png)`;
		const rewritten = rewriteImages(message, (address) => {
			asked.push(address);
			return resolve(address);
		});
		expect(rewritten).toContain(`"image":"${compare}"`);
		expect(rewritten).toContain(`"image":"${closeups}"`);
		expect(rewritten).toContain(`"image":"${kept}","caption":"Cat"`);
		expect(rewritten).toContain(`![sheet](${compare})`);
		expect(rewritten).toContain(`![cat](${kept})`);
		// Only web addresses are ever copied: a workspace path needs none, so none is asked for.
		expect(asked).toEqual(["https://x.example/cat.png", "https://x.example/cat.png"]);
		expect(imagesIn(message)).toEqual(["https://x.example/cat.png"]);
	});

	it("leaves out a workspace address that isn't a canonical image file, as it leaves out any other image that isn't Pim's own", () => {
		const bad = [
			"/workspace/notes.md",
			"/workspace/drawing.svg",
			"/workspace/%2e%2e/secret.png",
			"/workspace/../secret.png",
			"/workspace/a.png?x=1",
			"/workspace//a.png",
			"https://x.example/made-up.png",
		];
		for (const image of bad) expect(isWorkspaceImage(image)).toBe(false);
		expect(isWorkspaceImage(compare)).toBe(true);
		expect(isWorkspaceImage("/workspace/birds/sheet%20one.png")).toBe(true);
		const message =
			"```gallery\n" +
			JSON.stringify([...bad.map((image, index) => ({ image, caption: `Bad ${index}` })), { image: compare, caption: "Compare" }]) +
			"\n```\n\n" +
			"```cards\n" +
			JSON.stringify(bad.map((image, index) => ({ title: `Bad ${index}`, image }))) +
			"\n```";
		const rewritten = rewriteImages(message, resolve);
		expect(rewritten).toContain(`"image":"${compare}"`);
		expect(rewritten).not.toContain("secret.png");
		expect(rewritten).not.toContain("notes.md");
		expect(rewritten).not.toContain("made-up.png");
		expect(rewritten).not.toContain('"image":"/workspace/drawing.svg"');
		// A card keeps its place without a picture; a gallery keeps only the item Pim can show.
		expect(rewritten).toContain('"title":"Bad 0"');
		expect(rewritten).not.toContain('"caption":"Bad 0"');
	});

	it("takes a workspace image in a block replyBlocks reads, and draws it as a list of links where blocks can't be drawn", () => {
		const message = "```gallery\n" + JSON.stringify([{ image: compare, caption: "Compare" }]) + "\n```";
		expect(replyBlocks(message)).toEqual([{ kind: "gallery", items: [{ image: compare, caption: "Compare" }] }]);
		expect(blocksAsMarkdown(message)).toBe(`- [Compare](${compare})`);
		expect(replyBlocks("```gallery\n" + JSON.stringify([{ image: "/workspace/notes.md" }]) + "\n```")).toMatchObject({
			error: expect.stringContaining("/workspace/picture.png"),
		});
	});
});
