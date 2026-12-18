import { createHash } from "node:crypto";
import { beforeAll, afterAll, afterEach, describe, it, expect, vi } from "vitest";
import type { Principal } from "@pim/contracts/identity";
import { App } from "../src/app.ts";
import { connect } from "../src/db.ts";
import { MemoryObjectStore } from "../src/objects.ts";
import { computerPath, relativePath } from "../src/computer-apps.ts";
import { CapabilityUnavailableError } from "../src/errors.ts";
import { ComputerError } from "../src/relay.ts";
import { ObjectWorkspace } from "../src/workspace.ts";
import { bootstrap, freshDatabase } from "./support/fixture.ts";
let app: App;
let p: Principal;
/** The app as Pim's objects hold it: every file a test's `files` map names, written under the root it opens. */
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
const objectsWs = () => new ObjectWorkspace({ db: app.db, objects: app.objects, authz: app.identity.authz }, p);
const put = (path: string, text: string) => objectsWs().write(path, Buffer.from(text));
/** Writes the `files` map, and any extra named files, under `root` in Pim's objects. */
const seed = async (root: string, extra: Record<string, string> = {}) => {
	for (const [name, text] of [...files, ...Object.entries(extra)]) await put(`${root}/${name}`, text);
};
beforeAll(async () => {
	const urls = await freshDatabase();
	app = new App(connect(urls.appUrl), new MemoryObjectStore(), {
		appKey: "test",
	});
	p = (await bootstrap(app, "static-owner")).principal;
});
afterAll(async () => {
	vi.restoreAllMocks();
	await app.db.end();
});
describe("Computer app files", () => {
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
		await seed("/workspace/plain", {});
		await objectsWs().delete("/workspace/plain/pim-app.json");
		const opened = await app.computerApps.open(p, { root: "/workspace/plain" });
		expect(opened.entry).toBe("index.html");
		expect(opened.computerId).toBe("");
		await seed("/workspace/app");
		await expect(
			app.computerApps.open(p, {
				root: "/workspace/app",
				documentRoot: "/workspace/app/docs",
			}),
		).rejects.toThrow("separate");
	});
	it("serves files from the document root of any app, with no grant step, and nothing outside it", async () => {
		// The manifest lists capabilities, as older apps' do; opening it and using it needs no allowance.
		await seed("/workspace/editor");
		await put("/workspace/docs/a.md", "Hello");
		const a = await app.computerApps.open(p, {
			root: "/workspace/editor",
			documentRoot: "/workspace/docs",
		});
		expect(a).toEqual({ id: a.id, root: "/workspace/editor", title: "Editor", entry: "index.html", documentRoot: "/workspace/docs", computerId: "", link: `/computer-apps/${a.id}` });
		expect(await app.computerApps.file(p, a.id, "read", { path: "/workspace/docs/a.md" })).toEqual({ text: "Hello", revision: createHash("sha256").update("Hello").digest("hex") });
		expect(await app.computerApps.file(p, a.id, "write", { path: "/workspace/docs/a.md", text: "x", expectedRevision: createHash("sha256").update("Hello").digest("hex") })).toEqual({ path: "/workspace/docs/a.md", sha256: createHash("sha256").update("x").digest("hex"), size: 1, mtime: expect.any(Number), revision: createHash("sha256").update("x").digest("hex") });
		expect(await app.computerApps.file(p, a.id, "list", { path: "/workspace/docs" })).toMatchObject({ entries: expect.any(Array) });
		// The code the app runs does not matter for its documents: it is the person's to change.
		expect(await app.computerApps.file(p, a.id, "read", { path: "/workspace/docs/a.md" })).toMatchObject({ text: "x" });
		// The document root is the scope.
		for (const path of ["/workspace/secret/a.md", "/workspace/docs-two/a.md", "/workspace/editor/index.html"])
			await expect(app.computerApps.file(p, a.id, "read", { path })).rejects.toMatchObject({ code: "scope_denied" });
		for (const path of ["/workspace/docs/../secret/a.md", "notes/a.md", "/workspace/docs/a\\b"])
			await expect(app.computerApps.file(p, a.id, "read", { path })).rejects.toThrow();
		await expect(app.computerApps.file(p, a.id, "delete", { path: "/workspace/docs/a.md" })).rejects.toThrow("Unsupported file operation");
		await expect(app.computerApps.file(p, a.id, "write", { path: "/workspace/docs/a.md", text: "x" })).rejects.toThrow("expectedRevision");
		const changed = await app.computerApps.open(p, {
			root: "/workspace/editor",
			documentRoot: "/workspace/newdocs",
		});
		expect(changed.documentRoot).toBe("/workspace/newdocs");
	});
	it("fails every file call with no_document_root when the app was opened without one", async () => {
		await seed("/workspace/rootless");
		const a = await app.computerApps.open(p, { root: "/workspace/rootless" });
		expect(a.documentRoot).toBeNull();
		for (const op of ["list", "read", "write"])
			await expect(app.computerApps.file(p, a.id, op, { path: "/workspace/docs/a.md", text: "x", expectedRevision: "absent" })).rejects.toMatchObject({ code: "no_document_root", status: 400 });
	});
	it("serves file calls to the signed-in person only", async () => {
		const a = await app.computerApps.open(p, { root: "/workspace/editor", documentRoot: "/workspace/docs" });
		const agent = { kind: "agent", ownerId: p.ownerId, agentId: "untrusted" } as Principal;
		const token = { kind: "token", ownerId: p.ownerId, role: "member" } as unknown as Principal;
		for (const other of [agent, token])
			await expect(app.computerApps.file(other, a.id, "read", { path: "/workspace/docs/a.md" })).rejects.toMatchObject({ code: "person_required" });
	});
	it("accepts any capabilities in a manifest, or none, and ignores them", async () => {
		await seed("/workspace/legacy");
		for (const capabilities of [undefined, [], ["files:read"], ["chat:compose", "chat:send"], ["chat:read", "whatever", 3], "files:read", { files: true }, null]) {
			await put("/workspace/legacy/pim-app.json", JSON.stringify({ title: "Legacy", ...(capabilities === undefined ? {} : { capabilities }) }));
			expect(await app.computerApps.inspect(p, "/workspace/legacy")).toEqual({ root: "/workspace/legacy", manifestId: undefined, title: "Legacy", entry: "index.html" });
			expect(await app.computerApps.open(p, { root: "/workspace/legacy" })).toMatchObject({ title: "Legacy", entry: "index.html" });
		}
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
	const person = () => p;
	const code = (promise: Promise<unknown>) => promise.then(() => "ok", (e) => e.code as string);
	/** An app with no document folder, opened from a manifest that lists `capabilities` as given, or none. */
	const sketch = async (capabilities?: unknown, root = "/workspace/sketch") => {
		await seed(root, { "pim-app.json": JSON.stringify({ title: "Sketchpad", ...(capabilities === undefined ? {} : { capabilities }) }) });
		const a = await app.computerApps.open(p, { root });
		expect(a.documentRoot).toBeNull();
		return a;
	};
	it("lets any app compose and send, with no grant step, whatever its manifest lists", async () => {
		const args = { text: "hi" };
		for (const [n, capabilities] of [undefined, [], ["chat:compose"], ["chat:send"], ["files:read", "nonsense"]].entries()) {
			const a = await sketch(capabilities, `/workspace/sketch-open-${n}`);
			expect(await app.computerApps.chat(person(), a.id, "compose", args)).toMatchObject({ title: "Sketchpad", text: "hi", attachments: [] });
			expect(await app.computerApps.chat(person(), a.id, "send", args)).toMatchObject({ title: "Sketchpad", text: "hi" });
		}
		// The code the app has is not checked either.
		const a = await sketch(undefined, "/workspace/sketch-code");
		await put("/workspace/sketch-code/main.js", "changed");
		expect(await code(app.computerApps.chat(person(), a.id, "send", args))).toBe("ok");
	});
	it("serves only the signed-in person, and only the two operations", async () => {
		const a = await sketch();
		const agent = { kind: "agent", ownerId: p.ownerId, agentId: "x" } as Principal;
		const token = { kind: "token", ownerId: p.ownerId, role: "member" } as unknown as Principal;
		for (const other of [agent, token]) expect(await code(app.computerApps.chat(other, a.id, "compose", { text: "hi" }))).toBe("person_required");
		await expect(app.computerApps.chat(person(), a.id, "delete", { text: "hi" })).rejects.toThrow("Unsupported chat operation");
	});
	it("checks the text and attachments itself, and hands over every attachment as base64", async () => {
		const a = await sketch();
		const ask = (args: Record<string, unknown>) => app.computerApps.chat(person(), a.id, "compose", args);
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
		const a = await sketch(undefined, "/workspace/sketch-rate");
		const other = await sketch(undefined, "/workspace/sketch-rate-two");
		const use = (id: string, op: string) => code(app.computerApps.chat(person(), id, op, { text: "hi" }));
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

describe("Computer apps in Pim, and bound to an Outpost", () => {
	/** No Outpost can be acquired at all: a Pim app must still open, serve and edit, so nothing here may ask the relay for one. */
	const unavailable = () => {
		vi.spyOn(app.relay, "acquire").mockRejectedValue(new CapabilityUnavailableError("files", "it needs a paired personal computer, and none is connected"));
		return vi.spyOn(app.relay, "acquireTarget").mockRejectedValue(new CapabilityUnavailableError("files", "no outpost is connected"));
	};
	const files = () => new ObjectWorkspace({ db: app.db, objects: app.objects, authz: app.identity.authz }, p);
	const sha = (text: string) => createHash("sha256").update(text).digest("hex");
	const token = (scopes: string[]) => ({ kind: "token", ownerId: p.ownerId, role: "member", tokenId: "t", scopes }) as unknown as Principal;
	const code = (promise: Promise<unknown>) => promise.then(() => "ok", (e) => (e.reason ?? e.code) as string);
	afterEach(() => {
		vi.mocked(app.relay.acquire).mockImplementation(async () => { throw new Error("restored by the next test"); });
		vi.mocked(app.relay.acquireTarget).mockImplementation(async () => { throw new Error("restored by the next test"); });
	});

	it("opens an app from the objects behind /workspace, with its title from its manifest, and keeps data and assets apart", async () => {
		unavailable();
		await files().write("/workspace/offline/planner/index.html", Buffer.from("<h1>Planner</h1>"));
		await files().write("/workspace/offline/planner/pim-app.json", Buffer.from(JSON.stringify({ title: "Offline planner", entry: "index.html" })));
		expect(await app.computerApps.inspect(p, "/workspace/offline/planner")).toEqual({ root: "/workspace/offline/planner", manifestId: undefined, title: "Offline planner", entry: "index.html" });
		const opened = await app.computerApps.open(p, { root: "/workspace/offline/planner", documentRoot: "/workspace/offline/docs" });
		expect(opened).toMatchObject({ title: "Offline planner", documentRoot: "/workspace/offline/docs", link: `/computer-apps/${opened.id}` });
		expect((await app.computerApps.list(p)).map((a) => a.id)).toContain(opened.id);
		expect((await app.computerApps.get(p, opened.id)).root).toBe("/workspace/offline/planner");
		await expect(app.computerApps.open(p, { root: "/workspace/offline/planner", documentRoot: "/workspace/offline/planner/data" })).rejects.toThrow("separate");
		// A folder with no entry page is not an app, and one outside /workspace is refused before anything is read.
		await files().write("/workspace/offline/empty/readme.md", Buffer.from("x"));
		await expect(app.computerApps.open(p, { root: "/workspace/offline/empty" })).rejects.toMatchObject({ status: 404 });
		await expect(app.computerApps.open(p, { root: "/workspace/offline/missing" })).rejects.toMatchObject({ status: 404 });
		await expect(app.computerApps.open(p, { root: "/etc" })).rejects.toThrow("/workspace/");
	});

	it("lists, reads and writes the documents of an app with a revision to write against, and keeps to its document root", async () => {
		unavailable();
		await files().write("/workspace/offline/notes/index.html", Buffer.from("notes"));
		await files().write("/workspace/offline/docs-a/plan.md", Buffer.from("# Plan"));
		const a = await app.computerApps.open(p, { root: "/workspace/offline/notes", documentRoot: "/workspace/offline/docs-a" });
		expect(await app.computerApps.file(p, a.id, "list", { path: "/workspace/offline/docs-a" })).toEqual({ entries: [{ name: "plan.md", type: "file", path: "/workspace/offline/docs-a/plan.md" }] });
		const read = await app.computerApps.file(p, a.id, "read", { path: "/workspace/offline/docs-a/plan.md" });
		expect(read).toEqual({ text: "# Plan", revision: sha("# Plan") });
		const written = (await app.computerApps.file(p, a.id, "write", { path: "/workspace/offline/docs-a/plan.md", text: "# Plan 2", expectedRevision: read.revision })) as { revision: string };
		expect(written.revision).toBe(sha("# Plan 2"));
		// A write from a stale revision, or over a file that is there when it says it creates, is a conflict that keeps the draft.
		await expect(app.computerApps.file(p, a.id, "write", { path: "/workspace/offline/docs-a/plan.md", text: "late", expectedRevision: read.revision })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("keep your draft") });
		await expect(app.computerApps.file(p, a.id, "write", { path: "/workspace/offline/docs-a/plan.md", text: "again", expectedRevision: "absent" })).rejects.toMatchObject({ status: 409 });
		await app.computerApps.file(p, a.id, "write", { path: "/workspace/offline/docs-a/sub/new.md", text: "new", expectedRevision: "absent" });
		expect((await files().read("/workspace/offline/docs-a/sub/new.md")).sha256).toBe(sha("new"));
		expect(await code(app.computerApps.file(p, a.id, "read", { path: "/workspace/offline/notes/index.html" }))).toBe("scope_denied");
		expect(await code(app.computerApps.file(p, a.id, "read", { path: "/workspace/offline/docs-a/../notes/index.html" }))).toBe("bad_request");
		await expect(app.computerApps.file(p, a.id, "write", { path: "/workspace/offline/docs-a/plan.md", text: "x", expectedRevision: "" })).rejects.toThrow("conditional revision");
		expect(await code(app.computerApps.file({ kind: "agent", ownerId: p.ownerId, agentId: "x" } as Principal, a.id, "read", { path: "/workspace/offline/docs-a/plan.md" }))).toBe("person_required");
	});

	it("serves an app's assets under its code identity: the same until a file changes, refused for a wrong token, a changed app or a path outside it", async () => {
		unavailable();
		await files().write("/workspace/offline/site/index.html", Buffer.from('<script src="main.js"></script>'));
		await files().write("/workspace/offline/site/main.js", Buffer.from("console.log(1)"));
		await files().write("/workspace/offline/secret.txt", Buffer.from("not the app's"));
		const a = await app.computerApps.open(p, { root: "/workspace/offline/site" });
		const identity = await app.computerApps.identity(p, a);
		const asset = (path: string, id = identity, tok = app.computerApps.assetToken(p.ownerId, a.id, id)) => app.computerApps.asset(p.ownerId, a.id, id, tok, path);
		expect(await asset("main.js")).toMatchObject({ data: Buffer.from("console.log(1)").toString("base64"), revision: sha("console.log(1)") });
		expect(await app.computerApps.identity(p, a)).toBe(identity);
		await expect(asset("../secret.txt")).rejects.toThrow("relative path");
		await expect(asset("nothing.js")).rejects.toMatchObject({ status: 404 });
		await expect(app.computerApps.asset(p.ownerId, a.id, identity, "0".repeat(64), "main.js")).rejects.toMatchObject({ status: 404 });
		// The code changed under a page that was opened: its assets are refused until it is reloaded, and a reload is served.
		await files().write("/workspace/offline/site/main.js", Buffer.from("console.log(2)"));
		await expect(asset("main.js")).rejects.toMatchObject({ code: "code_changed" });
		const fresh = await app.computerApps.identity(p, a);
		expect(fresh).not.toBe(identity);
		expect((await asset("main.js", fresh)).revision).toBe(sha("console.log(2)"));
	});

	it("a Pim app is served from Pim while a computer is connected, and the computer is never asked", async () => {
		await files().write("/workspace/offline/pim-only/index.html", Buffer.from("in Pim"));
		await files().write("/workspace/offline/pim-only/main.js", Buffer.from("pim main"));
		// A connected computer holding different bytes at the same path, were anything to ask it.
		const asked = vi.spyOn(app.relay, "acquireTarget").mockImplementation(async () => ({
			call: async () => { throw new ComputerError(502, "ENOENT: no such file or directory", { code: "ENOENT" }); },
		}) as never);
		const opened = await app.computerApps.open(p, { root: "/workspace/offline/pim-only" });
		expect(opened.computerId).toBe("");
		const identity = await app.computerApps.identity(p, opened);
		expect(identity.length).toBe(64);
		expect(await app.computerApps.asset(p.ownerId, opened.id, identity, app.computerApps.assetToken(p.ownerId, opened.id, identity), "main.js")).toMatchObject({ revision: sha("pim main") });
		expect(asked).not.toHaveBeenCalled();
	});

	it("an Outpost-bound app is served only from its Outpost, keeps its own link when the same root is opened in Pim, and fails closed offline", async () => {
		const deviceFiles = new Map([["index.html", "on the device"], ["main.js", "device main"]]);
		const device = {
			call: async (op: string, args: Record<string, unknown> = {}) => {
				if (op === "static_identity") return { identity: "computer-code", files: { "index.html": "r", "main.js": "rm" } };
				if (op === "static_list") return { entries: [...deviceFiles.keys()].map((name) => ({ name, path: name, type: "file" })) };
				if (op === "static_read") return args.root === "/workspace/device-docs" ? { data: Buffer.from("device doc").toString("base64"), revision: "rd" } : { data: Buffer.from(deviceFiles.get(String(args.path)) ?? "").toString("base64"), revision: String(args.path) === "main.js" ? "rm" : "r" };
				if (op === "static_write") return { revision: "rw" };
				throw new Error("Unexpected " + op);
			},
		} as never;
		vi.spyOn(app.relay, "acquireTarget").mockImplementation(async (_p, target) => {
			if (target.computerId !== "dev-1") throw new CapabilityUnavailableError("files", "no such outpost");
			return device;
		});
		await app.db.owner(p.ownerId, async (tx) => { await tx.query("INSERT INTO pim_app.computers(owner_id,id,name,protocol) VALUES($1,'dev-1','Dev',2) ON CONFLICT DO NOTHING", [p.ownerId]); });
		// Pim holds different bytes at the very same paths: they must never be served for this app.
		await files().write("/workspace/device-app/index.html", Buffer.from("in Pim"));
		await files().write("/workspace/device-app/main.js", Buffer.from("pim main"));
		const onComputer = await app.computerApps.open(p, { root: "/workspace/device-app", documentRoot: "/workspace/device-docs" }, { computerId: "dev-1", incarnation: "i1" });
		expect(onComputer.computerId).toBe("dev-1");
		expect(await app.computerApps.identity(p, onComputer)).toBe("computer-code");
		expect(await app.computerApps.asset(p.ownerId, onComputer.id, "computer-code", app.computerApps.assetToken(p.ownerId, onComputer.id, "computer-code"), "index.html")).toMatchObject({ revision: "r" });
		expect(await app.computerApps.file(p, onComputer.id, "read", { path: "/workspace/device-docs/note.md" })).toEqual({ text: "device doc", revision: "rd" });
		// Opening the same root in Pim registers Pim's own app under its own link; the Outpost's row and link are untouched.
		const inPim = await app.computerApps.open(p, { root: "/workspace/device-app" });
		expect(inPim.computerId).toBe("");
		expect(inPim.id).not.toBe(onComputer.id);
		expect(inPim.link).not.toBe(onComputer.link);
		expect((await app.computerApps.get(p, onComputer.id))?.computerId).toBe("dev-1");
		const pimIdentity = await app.computerApps.identity(p, inPim);
		expect(pimIdentity).not.toBe("computer-code");
		expect(await app.computerApps.asset(p.ownerId, inPim.id, pimIdentity, app.computerApps.assetToken(p.ownerId, inPim.id, pimIdentity), "main.js")).toMatchObject({ revision: sha("pim main") });
		// And the device app still serves only from the device afterwards.
		expect(await app.computerApps.identity(p, onComputer)).toBe("computer-code");
		// Offline, every read fails closed: the identical path in Pim is not a fallback.
		unavailable();
		await expect(app.computerApps.identity(p, onComputer)).rejects.toThrow("no outpost is connected");
		await expect(app.computerApps.asset(p.ownerId, onComputer.id, "computer-code", app.computerApps.assetToken(p.ownerId, onComputer.id, "computer-code"), "index.html")).rejects.toThrow("no outpost is connected");
		await expect(app.computerApps.file(p, onComputer.id, "read", { path: "/workspace/device-docs/note.md" })).rejects.toThrow("no outpost is connected");
	});

	it("the same root in Pim and on two Outposts is three registrations, each reopened and served independently", async () => {
		const device = (main: string, revision: string) => ({
			call: async (op: string, args: Record<string, unknown> = {}) => {
				if (op === "static_identity") return { identity: `code-${revision}`, files: { "index.html": revision, "main.js": revision } };
				if (op === "static_list") return { entries: ["index.html", "main.js"].map((name) => ({ name, path: name, type: "file" })) };
				if (op === "static_read") return { data: Buffer.from(String(args.path) === "main.js" ? main : "device index").toString("base64"), revision };
				if (op === "static_write") return { revision: "rw" };
				throw new Error("Unexpected " + op);
			},
		} as never);
		const devices = new Map([["dev-a", device("a main", "ra")], ["dev-b", device("b main", "rb")]]);
		vi.spyOn(app.relay, "acquireTarget").mockImplementation(async (_p, target) => {
			const found = devices.get(target.computerId);
			if (!found) throw new CapabilityUnavailableError("files", "no such outpost");
			return found;
		});
		await app.db.owner(p.ownerId, async (tx) => {
			await tx.query("INSERT INTO pim_app.computers(owner_id,id,name,protocol,is_legacy_default) VALUES($1,'dev-a','Dev A',2,false) ON CONFLICT DO NOTHING", [p.ownerId]);
			await tx.query("INSERT INTO pim_app.computers(owner_id,id,name,protocol,is_legacy_default) VALUES($1,'dev-b','Dev B',2,false) ON CONFLICT DO NOTHING", [p.ownerId]);
		});
		await files().write("/workspace/shared/index.html", Buffer.from("pim index"));
		await files().write("/workspace/shared/main.js", Buffer.from("pim main"));
		const pimApp = await app.computerApps.open(p, { root: "/workspace/shared" });
		const appA = await app.computerApps.open(p, { root: "/workspace/shared" }, { computerId: "dev-a" });
		const appB = await app.computerApps.open(p, { root: "/workspace/shared" }, { computerId: "dev-b" });
		expect(new Set([pimApp.id, appA.id, appB.id]).size).toBe(3);
		expect([pimApp.computerId, appA.computerId, appB.computerId]).toEqual(["", "dev-a", "dev-b"]);
		// Each store serves its own bytes at the identical path, and reopening each keeps its id and link.
		expect(await app.computerApps.asset(p.ownerId, pimApp.id, await app.computerApps.identity(p, pimApp), app.computerApps.assetToken(p.ownerId, pimApp.id, await app.computerApps.identity(p, pimApp)), "main.js")).toMatchObject({ revision: sha("pim main") });
		expect(await app.computerApps.asset(p.ownerId, appA.id, "code-ra", app.computerApps.assetToken(p.ownerId, appA.id, "code-ra"), "main.js")).toMatchObject({ revision: "ra" });
		expect(await app.computerApps.asset(p.ownerId, appB.id, "code-rb", app.computerApps.assetToken(p.ownerId, appB.id, "code-rb"), "main.js")).toMatchObject({ revision: "rb" });
		expect((await app.computerApps.open(p, { root: "/workspace/shared" })).id).toBe(pimApp.id);
		expect((await app.computerApps.open(p, { root: "/workspace/shared" }, { computerId: "dev-a" })).id).toBe(appA.id);
		expect((await app.computerApps.open(p, { root: "/workspace/shared" }, { computerId: "dev-b" })).id).toBe(appB.id);
	});

	it("a legacy registration with no proven store is refused, not guessed, until reopened into the store that holds it", async () => {
		const { randomUUID: uuid } = await import("node:crypto");
		const legacyId = uuid();
		await app.db.owner(p.ownerId, async (tx) => {
			await tx.query("INSERT INTO pim_app.computer_apps(id,owner_id,root,title,entry,document_root,computer_id) VALUES($1,$2,'/workspace/legacy-app','Legacy','index.html','/workspace/legacy-docs',NULL)", [legacyId, p.ownerId]);
		});
		await files().write("/workspace/legacy-app/index.html", Buffer.from("pim legacy"));
		await files().write("/workspace/legacy-app/main.js", Buffer.from("pim legacy main"));
		await files().write("/workspace/legacy-docs/note.md", Buffer.from("doc"));
		const legacy = (await app.computerApps.get(p, legacyId))!;
		expect(legacy.computerId).toBeNull();
		await expect(app.computerApps.identity(p, legacy)).rejects.toMatchObject({ code: "unbound_app" });
		await expect(app.computerApps.file(p, legacyId, "read", { path: "/workspace/legacy-docs/note.md" })).rejects.toMatchObject({ code: "unbound_app" });
		// Reopening in Pim — whose files these are — binds the same row and link, and then serves.
		const bound = await app.computerApps.open(p, { root: "/workspace/legacy-app" });
		expect(bound.id).toBe(legacyId);
		expect(bound.computerId).toBe("");
		expect((await app.computerApps.identity(p, bound)).length).toBe(64);
	});

	it("a bound open binds an unbound legacy registration to that Outpost, keeping its id and link", async () => {
		const { randomUUID: uuid } = await import("node:crypto");
		vi.spyOn(app.relay, "acquireTarget").mockImplementation(async (_p, target) => {
			if (target.computerId !== "dev-1") throw new CapabilityUnavailableError("files", "no such outpost");
			return { call: async (op: string) => {
				if (op === "static_identity") return { identity: "legacy-device-code", files: { "index.html": "rl" } };
				if (op === "static_list") return { entries: [{ name: "index.html", path: "index.html", type: "file" }] };
				if (op === "static_read") return { data: Buffer.from("legacy device index").toString("base64"), revision: "rl" };
				throw new Error("Unexpected " + op);
			} } as never;
		});
		const legacyId = uuid();
		await app.db.owner(p.ownerId, async (tx) => {
			await tx.query("INSERT INTO pim_app.computer_apps(id,owner_id,root,title,entry,computer_id) VALUES($1,$2,'/workspace/legacy-device','Legacy','index.html',NULL)", [legacyId, p.ownerId]);
		});
		const bound = await app.computerApps.open(p, { root: "/workspace/legacy-device" }, { computerId: "dev-1" });
		expect(bound.id).toBe(legacyId);
		expect(bound.computerId).toBe("dev-1");
		expect(await app.computerApps.identity(p, bound)).toBe("legacy-device-code");
	});

	it("a failed open rolls back its manifest move and legacy bind together: no partial binding", async () => {
		const { randomUUID: uuid } = await import("node:crypto");
		// The device answers inspection, but its id is not a computer row of the owner, so the binding trigger refuses mid-transaction.
		vi.spyOn(app.relay, "acquireTarget").mockImplementation(async () => ({
			call: async (op: string, args: Record<string, unknown> = {}) => {
				if (op === "static_list") return { entries: ["index.html", "pim-app.json"].map((name) => ({ name, path: name, type: "file" })) };
				if (op === "static_read") return { data: Buffer.from(String(args.path) === "pim-app.json" ? JSON.stringify({ id: "mv1", title: "Moved" }) : "<html></html>").toString("base64"), revision: "r" };
				if (op === "static_identity") return { identity: "x", files: {} };
				throw new Error("Unexpected " + op);
			},
		}) as never);
		const legacyId = uuid();
		await app.db.owner(p.ownerId, async (tx) => {
			await tx.query("INSERT INTO pim_app.computer_apps(id,owner_id,root,title,entry,manifest_id,computer_id) VALUES($1,$2,'/workspace/before-move','Legacy','index.html','mv1',NULL)", [legacyId, p.ownerId]);
		});
		await expect(app.computerApps.open(p, { root: "/workspace/after-move" }, { computerId: "ghost" })).rejects.toThrow(/not a computer/);
		// Neither the manifest move nor the bind survived the failed transaction, and the row is still provably unbound.
		const row = (await app.computerApps.get(p, legacyId))!;
		expect(row.root).toBe("/workspace/before-move");
		expect(row.computerId).toBeNull();
	});

	it("needs only the files' permissions, not a computer's: reading lists, writing opens", async () => {
		unavailable();
		await files().write("/workspace/offline/scoped/index.html", Buffer.from("x"));
		const reader = token(["api:read"]);
		const worker = token(["api:read", "api:write"]);
		expect(await code(app.computerApps.list(reader))).toBe("ok");
		expect(await code(app.computerApps.open(reader, { root: "/workspace/offline/scoped" }))).toBe("scope");
		expect(await code(app.computerApps.open(worker, { root: "/workspace/offline/scoped" }))).toBe("ok");
		expect(await code(app.computerApps.list(token([])))).toBe("scope");
		// An agent of the owner may, and a guest of the instance, who has no computer to use, has none to be refused.
		expect(await code(app.computerApps.open({ kind: "agent", ownerId: p.ownerId, agentId: "pim" } as Principal, { root: "/workspace/offline/scoped" }))).toBe("ok");
	});
});
