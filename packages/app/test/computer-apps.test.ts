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

describe("Computer app chat access", () => {
	const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
	const manifest = (capabilities: unknown) => files.set("pim-app.json", JSON.stringify({ title: "Sketchpad", capabilities }));
	const person = () => p;
	const code = (promise: Promise<unknown>) => promise.then(() => "ok", (e) => e.code as string);
	/** An app with no document folder, with `granted` allowed to the code it has now. */
	const sketch = async (granted: string[], root = "/workspace/sketch") => {
		identity = "sketch-code";
		manifest(["chat:compose", "chat:send"]);
		const a = await app.computerApps.open(p, { root });
		expect(a).toMatchObject({ documentRoot: null, requested: ["chat:compose", "chat:send"] });
		await app.computerApps.grant(p, a.id, granted, { identity, documentRoot: null });
		return a;
	};
	it("accepts the chat capabilities in a manifest, and no other", async () => {
		manifest(["files:read", "chat:compose", "chat:send"]);
		expect((await app.computerApps.inspect(p, "/workspace/sketch")).requested).toEqual(["files:read", "chat:compose", "chat:send"]);
		for (const bad of ["chat:read", "chat", "chat:send "]) {
			manifest(["chat:compose", bad]);
			await expect(app.computerApps.inspect(p, "/workspace/sketch")).rejects.toThrow("Supported capabilities are files:read, files:write, chat:compose, chat:send");
		}
	});
	it("needs the person's grant for the capability asked, to the code the frame runs", async () => {
		const a = await sketch(["chat:compose"]);
		const args = { text: "hi" };
		// A draft is allowed; a send is not, as it is a capability of its own, and a draft is not allowed by it.
		expect(await app.computerApps.chat(person(), a.id, "compose", args, identity)).toMatchObject({ title: "Sketchpad", text: "hi", attachments: [] });
		expect(await code(app.computerApps.chat(person(), a.id, "send", args, identity))).toBe("not_granted");
		const b = await sketch(["chat:send"]);
		expect(await code(app.computerApps.chat(person(), b.id, "compose", args, identity))).toBe("not_granted");
		expect(await code(app.computerApps.chat(person(), b.id, "send", args, identity))).toBe("ok");
		// A frame that runs other code than the one reviewed, or none, or code changed since.
		expect(await code(app.computerApps.chat(person(), b.id, "send", args, "other"))).toBe("not_granted");
		expect(await code(app.computerApps.chat(person(), b.id, "send", args, undefined))).toBe("not_granted");
		identity = "changed";
		expect(await code(app.computerApps.chat(person(), b.id, "send", args, "sketch-code"))).toBe("not_granted");
		expect(await code(app.computerApps.chat(person(), b.id, "send", args, identity))).toBe("not_granted");
	});
	it("serves only the signed-in person, and only the two operations", async () => {
		const a = await sketch(["chat:compose", "chat:send"]);
		const agent = { kind: "agent", ownerId: p.ownerId, agentId: "x" } as Principal;
		const token = { kind: "token", ownerId: p.ownerId, role: "member" } as unknown as Principal;
		for (const other of [agent, token]) expect(await code(app.computerApps.chat(other, a.id, "compose", { text: "hi" }, identity))).toBe("person_required");
		await expect(app.computerApps.chat(person(), a.id, "delete", { text: "hi" }, identity)).rejects.toThrow("Unsupported chat operation");
	});
	it("checks the text and attachments itself, and hands over every attachment as base64", async () => {
		const a = await sketch(["chat:compose"]);
		const ask = (args: Record<string, unknown>) => app.computerApps.chat(person(), a.id, "compose", args, identity);
		const bytes = (n: number) => "A".repeat(n);
		const result = await ask({ text: "Look", attachments: [{ name: "sky.png", mime: "image/png", data: PNG }, { name: "pick.json", mime: "application/json", data: '{"x":"é"}' }] });
		expect(result.attachments).toEqual([
			{ name: "sky.png", mime: "image/png", data: PNG },
			{ name: "pick.json", mime: "application/json", data: Buffer.from('{"x":"é"}').toString("base64") },
		]);
		const invalid: Record<string, unknown>[] = [
			{},
			{ text: "   " },
			{ text: 5 },
			{ text: "x", attachments: {} },
			{ text: "x", attachments: [{ name: "a.png", mime: "image/png" }] },
			{ text: "x", attachments: [{ name: "../a.txt", mime: "text/plain", data: "x" }] },
			{ text: "x", attachments: [{ name: "a\\b.txt", mime: "text/plain", data: "x" }] },
			{ text: "x", attachments: [{ name: "a\nb.txt", mime: "text/plain", data: "x" }] },
			{ text: "x", attachments: [{ name: "..", mime: "text/plain", data: "x" }] },
			{ text: "x", attachments: [{ name: "a.svg", mime: "image/svg+xml", data: "<svg/>" }] },
			{ text: "x", attachments: [{ name: "a.pdf", mime: "application/pdf", data: "JVBERi0=" }] },
			{ text: "x", attachments: [{ name: "a.txt", mime: "text/plain; charset=utf-8", data: "x" }] },
			// An image's data is base64, and its bytes are the image its type says.
			{ text: "x", attachments: [{ name: "a.png", mime: "image/png", data: "not base64!" }] },
			{ text: "x", attachments: [{ name: "a.jpg", mime: "image/jpeg", data: PNG }] },
			{ text: "x", attachments: [{ name: "a.png", mime: "image/png", data: Buffer.from("<script>").toString("base64") }] },
		];
		for (const args of invalid) expect(await code(ask(args)), JSON.stringify(args).slice(0, 80)).toBe("invalid");
		// Limits: the text, the count, one attachment, and everything together.
		const text = (n: number) => ({ name: `f${n}.txt`, mime: "text/plain", data: "x".repeat(400 * 1024) });
		const tooLarge: Record<string, unknown>[] = [
			{ text: "x".repeat(100_001) },
			{ text: "x", attachments: Array.from({ length: 5 }, (_, n) => ({ ...text(n), data: "x" })) },
			{ text: "x", attachments: [{ ...text(1), data: "x".repeat(512 * 1024 + 1) }] },
			{ text: "x", attachments: [{ ...text(1), mime: "image/png", data: bytes(900_000) }] },
			// Each is within its limit; the three are not within the total.
			{ text: "x", attachments: [text(1), text(2), text(3)] },
		];
		for (const args of tooLarge) expect(await code(ask(args)), JSON.stringify(args).slice(0, 80)).toBe("too_large");
		// The total counts the text too: a byte over is too large, and exactly the total is not.
		const four = (size: number) => ({ text: "x", attachments: Array.from({ length: 4 }, (_, n) => ({ ...text(n), data: "x".repeat(size) })) });
		expect(await code(ask(four(262_144)))).toBe("too_large");
		expect(await code(ask(four(262_143)))).toBe("ok");
		expect(await code(ask({ text: "x", attachments: [{ ...text(1), data: "x".repeat(512 * 1024) }] }))).toBe("ok");
	});
	it("limits sends to five a minute and drafts to thirty, apart, for each app", async () => {
		const a = await sketch(["chat:compose", "chat:send"], "/workspace/sketch-rate");
		const other = await sketch(["chat:compose", "chat:send"], "/workspace/sketch-rate-two");
		const use = (id: string, op: string) => code(app.computerApps.chat(person(), id, op, { text: "hi" }, identity));
		const sent = [];
		for (let n = 0; n < 6; n++) sent.push(await use(a.id, "send"));
		expect(sent).toEqual(["ok", "ok", "ok", "ok", "ok", "rate_limited"]);
		// A draft, another app and a minute later are each a count of their own.
		expect(await use(a.id, "compose")).toBe("ok");
		expect(await use(other.id, "send")).toBe("ok");
		const drafts = [];
		for (let n = 0; n < 31; n++) drafts.push(await use(other.id, "compose"));
		expect(drafts.slice(-2)).toEqual(["ok", "rate_limited"]);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 61_000);
		try {
			expect(await use(a.id, "send")).toBe("ok");
		} finally {
			vi.useRealTimers();
		}
	});
});
