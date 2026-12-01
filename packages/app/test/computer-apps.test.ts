import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import type { Principal } from "@pim/contracts/identity";
import { App } from "../src/app.ts";
import { connect } from "../src/db.ts";
import { MemoryObjectStore } from "../src/objects.ts";
import { computerPath, relativePath } from "../src/computer-apps.ts";
import { bootstrap, freshDatabase } from "./support/fixture.ts";
let app: App;
let p: Principal;
let identity = "code-a";
const files = new Map([
	["index.html", '<script type="module" src="main.js"></script>'],
	["main.js", "console.log(1)"],
	[
		"pim-app.json",
		JSON.stringify({
			title: "Editor",
			capabilities: ["files:read", "files:write"],
		}),
	],
]);
beforeAll(async () => {
	const urls = await freshDatabase();
	app = new App(connect(urls.appUrl), new MemoryObjectStore(), {
		appKey: "test",
	});
	p = (await bootstrap(app, "static-owner")).principal;
	vi.spyOn(app.relay, "call").mockImplementation(
		async (_p, _cap, op, args = {}) => {
			if (op === "static_identity") return { identity };
			if (op === "static_list")
				return {
					entries: [...files.keys()].map((name) => ({
						name,
						path: name,
						type: "file",
					})),
				};
			if (op === "static_read")
				return {
					data: Buffer.from(
						args.root === "/workspace/docs"
							? "Hello"
							: (files.get(String(args.path)) ?? ""),
					).toString("base64"),
					revision: "revision-1",
				};
			if (op === "static_write") return { revision: "revision-2" };
			throw new Error("Unexpected " + op);
		},
	);
});
afterAll(async () => {
	vi.restoreAllMocks();
	await app.db.end();
});
describe("Computer app grants", () => {
	it("rejects traversal and noncomputer roots", () => {
		for (const path of [
			"/workspace/a/../b",
			"/workspace/a\\b",
			"/shared/foo",
			"https://private/",
			"/workspace/a\0",
		])
			expect(() => computerPath(path)).toThrow();
		for (const path of ["../x", "a/../x", "/x", "a\\x"])
			expect(() => relativePath(path)).toThrow();
	});
	it("opens without manifest, and keeps data separate from assets", async () => {
		const manifest = files.get("pim-app.json")!;
		files.delete("pim-app.json");
		const opened = await app.computerApps.open(p, { root: "/workspace/plain" });
		expect(opened.entry).toBe("index.html");
		expect(opened.requested).toEqual([]);
		files.set("pim-app.json", manifest);
		await expect(
			app.computerApps.open(p, {
				root: "/workspace/app",
				documentRoot: "/workspace/app/docs",
			}),
		).rejects.toThrow("separate");
	});
	it("requires explicit scoped grants bound to the loaded code, and resets them when scope changes", async () => {
		const a = await app.computerApps.open(p, {
			root: "/workspace/editor",
			documentRoot: "/workspace/docs",
		});
		expect(a.link).toBe(`/computer-apps/${a.id}`);
		await expect(
			app.computerApps.file(
				p,
				a.id,
				"read",
				{ path: "/workspace/docs/a.md" },
				identity,
			),
		).rejects.toMatchObject({ code: "capability_absent" });
		const agent = {
			kind: "agent",
			ownerId: p.ownerId,
			agentId: "untrusted",
		} as Principal;
		await expect(
			app.computerApps.grant(agent, a.id, ["files:read"]),
		).rejects.toMatchObject({ code: "approval_required" });
		await app.computerApps.grant(p, a.id, ["files:read", "files:write"],{identity,documentRoot:a.documentRoot});
		await expect(
			app.computerApps.file(
				p,
				a.id,
				"read",
				{ path: "/workspace/secret/a.md" },
				identity,
			),
		).rejects.toMatchObject({ code: "scope_denied" });
		expect(
			await app.computerApps.file(
				p,
				a.id,
				"read",
				{ path: "/workspace/docs/a.md" },
				identity,
			),
		).toEqual({ text: "Hello", revision: "revision-1" });
		identity = "code-b";
		await expect(
			app.computerApps.file(
				p,
				a.id,
				"read",
				{ path: "/workspace/docs/a.md" },
				"code-a",
			),
		).rejects.toMatchObject({ code: "code_changed" });
		await app.computerApps.grant(p, a.id, ["files:read"],{identity,documentRoot:a.documentRoot});
		await expect(
			app.computerApps.file(
				p,
				a.id,
				"read",
				{ path: "/workspace/docs/a.md" },
				"code-a",
			),
		).rejects.toMatchObject({ code: "code_changed" });
		const changed = await app.computerApps.open(p, {
			root: "/workspace/editor",
			documentRoot: "/workspace/newdocs",
		});
		expect(changed.grants).toEqual([]);
		expect(changed.documentRoot).toBe("/workspace/newdocs");
	});
	it("asset tokens cannot authorize another app or code identity", () => {
		const token = app.computerApps.assetToken(p.ownerId, "one", "digest");
		expect(
			app.computerApps.validAssetToken(p.ownerId, "one", "digest", token),
		).toBe(true);
		expect(
			app.computerApps.validAssetToken(p.ownerId, "two", "digest", token),
		).toBe(false);
		expect(
			app.computerApps.validAssetToken(p.ownerId, "one", "changed", token),
		).toBe(false);
	});
});
