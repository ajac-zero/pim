// The person's files under /workspace as the objects `<owner>/files/workspace/...`, with no computer; and the same operations on the real pim-computer file handlers, so what the two
// answer is compared, not assumed. The hybrid of the two is tried with a computer that has some files and the objects others.
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Principal } from "@pim/contracts/identity";
import { handle, type Machine } from "../../../services/computer/pim-computer.ts";
import { App } from "../src/app.ts";
import { connect } from "../src/db.ts";
import { FileObjectStore, MemoryObjectStore } from "../src/objects.ts";
import { ComputerError, type Computer } from "../src/relay.ts";
import { ComputerWorkspace, globPattern, ObjectWorkspace, type SpaceWorkspace, WorkspaceConflict, workspaceOf, workspacePath } from "../src/workspace.ts";
import { bootstrap, freshDatabase, member } from "./support/fixture.ts";

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const utf8 = (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64");
const skill = (name: string, description: string) => {
	const content = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\nHow to ${name}.\n`;
	return { name, description, content, sha256: sha(content) };
};
const BUILTINS = [skill("computer-apps", "Build apps"), skill("shared-documents", "Edit shared files")];

let app: App;
/** The same database and owners with objects kept as files: what `objectsFor` uses while the tests of `files with no computer` run a second time over it. */
let fileApp: App;
let fileDir: string;
let using: App;
let ada: Principal;
let owner: pg.Pool;
let n = 0;
beforeAll(async () => {
	const urls = await freshDatabase();
	app = using = new App(connect(urls.appUrl, 8), new MemoryObjectStore(), { appKey: "test" });
	fileDir = await fs.mkdtemp(path.join(os.tmpdir(), "pim-ws-objects-"));
	fileApp = new App(connect(urls.appUrl, 4), new FileObjectStore(fileDir), { appKey: "test" });
	owner = new pg.Pool({ connectionString: urls.ownerUrl, max: 2 });
	ada = (await bootstrap(app, "ada")).principal;
});
afterAll(async () => {
	await owner.end();
	await app.db.end();
	await fileApp.db.end();
	await fs.rm(fileDir, { recursive: true, force: true });
});

/** A workspace of its own for each test: an owner's files are all the same space, so tests keep to a folder of their own. */
const objectsFor = (p: Principal = ada, builtins = BUILTINS) => new ObjectWorkspace({ db: using.db, objects: using.objects, authz: using.identity.authz }, p, { builtins });
const dir = () => `/workspace/t${++n}`;
const put = (ws: SpaceWorkspace, file: string, text: string | Uint8Array) => ws.write(file, typeof text === "string" ? Buffer.from(text) : text);
const failure = (work: Promise<unknown>) => work.then(() => null, (e: Error & { code?: string; status?: number }) => e);

describe("paths and globs", () => {
	it("resolves a path under /workspace and refuses anything else", () => {
		expect(workspacePath("/workspace/a/../b//c/")).toBe("/workspace/b/c");
		expect(workspacePath("/workspace")).toBe("/workspace");
		for (const bad of ["/etc/passwd", "workspace/a", "/workspace/../etc", "/workspaces/a", "/workspace/a\0", 5]) expect(() => workspacePath(bad), String(bad)).toThrow();
	});
	it("matches * within a segment, ** across them, ? one character and {a,b} either", () => {
		const m = (glob: string, path: string) => globPattern(glob).test(path);
		expect(m("*.md", "a.md")).toBe(true);
		expect(m("*.md", "d/a.md")).toBe(false);
		expect(m("**/*.md", "a.md")).toBe(true);
		expect(m("**/*.md", "d/e/a.md")).toBe(true);
		expect(m("a?.txt", "ab.txt")).toBe(true);
		expect(m("a?.txt", "a/.txt")).toBe(false);
		expect(m("*.{ts,tsx}", "a.tsx")).toBe(true);
		expect(m("*.{ts,tsx}", "a.js")).toBe(false);
		expect(m("{src,test}/**", "test/a/b.ts")).toBe(true);
		// A brace that is not closed is a character, and a dot is not a wildcard.
		expect(m("a{b", "a{b")).toBe(true);
		expect(m("a.md", "aXmd")).toBe(false);
	});
});

for (const [label, store] of [["objects in memory", () => app], ["objects as files", () => fileApp]] as const)
describe(`files with no computer, ${label}`, () => {
	beforeAll(() => void (using = store()));
	afterAll(() => void (using = app));

	it("stats files, folders made by the paths under them, the root, and what is not there", async () => {
		const ws = objectsFor();
		const base = dir();
		const written = await put(ws, `${base}/notes/a.md`, "hello");
		expect(written).toMatchObject({ path: `${base}/notes/a.md`, sha256: sha("hello"), size: 5 });
		expect(await ws.stat(`${base}/notes/a.md`)).toMatchObject({ isDirectory: false, size: 5, sha256: sha("hello") });
		expect((await ws.stat(`${base}/notes/a.md`)).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
		expect(await ws.stat(`${base}/notes`)).toMatchObject({ isDirectory: true, sha256: null });
		expect(await ws.stat("/workspace")).toMatchObject({ isDirectory: true });
		const missing = await failure(ws.stat(`${base}/nothing`));
		expect(missing).toMatchObject({ status: 404 });
		expect(missing!.message).toContain("ENOENT");
		// A sibling whose name merely starts the same is not a folder.
		expect(await failure(ws.stat(`${base}/note`))).toMatchObject({ status: 404 });
		expect(await failure(ws.stat("/etc/passwd"))).toMatchObject({ status: 400 });
	});

	it("reads all of a file, a part of it with the hash of the whole, and a picture's bytes unchanged", async () => {
		const ws = objectsFor();
		const base = dir();
		await put(ws, `${base}/a.txt`, "hello world");
		expect(await ws.read(`${base}/a.txt`).then((r) => ({ text: utf8(r.bytes), size: r.size, sha256: r.sha256 }))).toEqual({ text: "hello world", size: 11, sha256: sha("hello world") });
		expect(await ws.read(`${base}/a.txt`, 6, 3).then((r) => ({ text: utf8(r.bytes), size: r.size, sha256: r.sha256 }))).toEqual({ text: "wor", size: 11, sha256: sha("hello world") });
		expect(await ws.read(`${base}/a.txt`, 50, 3).then((r) => ({ n: r.bytes.length, size: r.size }))).toEqual({ n: 0, size: 11 });
		expect(await ws.read(`${base}/a.txt`, 0, 0).then((r) => ({ n: r.bytes.length, size: r.size, sha256: r.sha256 }))).toEqual({ n: 0, size: 11, sha256: sha("hello world") });
		await put(ws, `${base}/empty.txt`, "");
		expect(await ws.read(`${base}/empty.txt`).then((r) => ({ n: r.bytes.length, size: r.size, sha256: r.sha256 }))).toEqual({ n: 0, size: 0, sha256: sha("") });
		await put(ws, `${base}/pixel.png`, PNG);
		const image = await ws.read(`${base}/pixel.png`);
		expect(Buffer.from(image.bytes).equals(PNG)).toBe(true);
		expect(await failure(ws.read(`${base}/absent.txt`))).toMatchObject({ status: 404 });
		expect(await failure(ws.read(base))).toMatchObject({ code: "is_directory" });
	});

	it("writes only over what the caller last saw: absent creates, a hash replaces that file, and anything else is a conflict that says what is there", async () => {
		const ws = objectsFor();
		const file = `${dir()}/a.txt`;
		const conflict = async (work: Promise<unknown>) => ((await failure(work)) as WorkspaceConflict).conflict;
		expect(await conflict(ws.write(file, Buffer.from("x"), sha("x")))).toMatchObject({ error: "conflict", code: "missing", path: file, currentHash: null });
		await ws.write(file, Buffer.from("one"), "absent");
		expect(await conflict(ws.write(file, Buffer.from("again"), "absent"))).toMatchObject({ code: "exists", currentHash: sha("one"), currentSize: 3 });
		expect(await conflict(ws.write(file, Buffer.from("two"), sha("something else")))).toMatchObject({ code: "hash_mismatch", expectedHash: sha("something else"), currentHash: sha("one") });
		expect(utf8((await ws.read(file)).bytes)).toBe("one");
		await ws.write(file, Buffer.from("two"), sha("one"));
		expect(utf8((await ws.read(file)).bytes)).toBe("two");
		// No condition writes over anything.
		await ws.write(file, Buffer.from("three"));
		expect((await ws.stat(file)).sha256).toBe(sha("three"));
		expect(await failure(ws.write(file, Buffer.from("x"), "absent"))).toBeInstanceOf(WorkspaceConflict);
	});

	it("lets exactly one of several writers that read the same hash win", async () => {
		const ws = objectsFor();
		const file = `${dir()}/race.txt`;
		await ws.write(file, Buffer.from("base"));
		const results = await Promise.all(Array.from({ length: 6 }, (_, i) => failure(ws.write(file, Buffer.from(`writer ${i}`), sha("base")))));
		expect(results.filter((r) => r === null)).toHaveLength(1);
		expect(results.filter((r) => r instanceof WorkspaceConflict)).toHaveLength(5);
		const winner = utf8((await ws.read(file)).bytes);
		expect(winner).toMatch(/^writer \d$/);
		const created = await Promise.all(Array.from({ length: 4 }, (_, i) => failure(ws.write(`${file}.new`, Buffer.from(`w${i}`), "absent"))));
		expect(created.filter((r) => r === null)).toHaveLength(1);
	});

	it("refuses a file where a folder is, and a folder where a file is", async () => {
		const ws = objectsFor();
		const base = dir();
		await put(ws, `${base}/a/b.txt`, "x");
		expect(await failure(put(ws, `${base}/a`, "x"))).toMatchObject({ code: "is_directory" });
		expect(await failure(put(ws, `${base}/a/b.txt/c`, "x"))).toMatchObject({ code: "not_directory" });
		expect(await failure(put(ws, "/workspace", "x"))).toMatchObject({ code: "is_directory" });
	});

	it("deletes a file, a folder only when asked to take what is in it, and never the root", async () => {
		const ws = objectsFor();
		const base = dir();
		await put(ws, `${base}/keep/a.txt`, "a");
		await put(ws, `${base}/x/b.txt`, "b");
		await put(ws, `${base}/x/deep/c.txt`, "c");
		await put(ws, `${base}/x-not/d.txt`, "d");
		await ws.delete(`${base}/keep/a.txt`);
		expect(await failure(ws.stat(`${base}/keep/a.txt`))).toMatchObject({ status: 404 });
		// Its folder goes with its last file.
		expect(await failure(ws.stat(`${base}/keep`))).toMatchObject({ status: 404 });
		expect(await failure(ws.delete(`${base}/x`))).toMatchObject({ code: "is_directory", message: expect.stringContaining("recursive") });
		expect((await ws.stat(`${base}/x/b.txt`)).size).toBe(1);
		await ws.delete(`${base}/x`, true);
		expect(await failure(ws.stat(`${base}/x/deep/c.txt`))).toMatchObject({ status: 404 });
		// What shares a name's start is not in it.
		expect((await ws.stat(`${base}/x-not/d.txt`)).size).toBe(1);
		expect(await failure(ws.delete(`${base}/nothing`))).toMatchObject({ status: 404 });
		expect(await failure(ws.delete("/workspace", true))).toMatchObject({ status: 403, message: expect.stringContaining("itself") });
		expect((await ws.stat("/workspace")).isDirectory).toBe(true);
	});

	it("lists a folder's files and the folders under it, folders first, each once", async () => {
		const ws = objectsFor();
		const base = dir();
		for (const f of ["b.txt", "a.txt", "z/1.txt", "z/2.txt", "m/deep/3.txt", "B.md"]) await put(ws, `${base}/${f}`, f);
		const entries = await ws.readdir(base);
		expect(entries.map((e) => `${e.isDirectory ? "dir" : "file"} ${e.name}`)).toEqual(["dir m", "dir z", "file a.txt", "file B.md", "file b.txt"]);
		expect(entries.find((e) => e.name === "a.txt")).toMatchObject({ size: 5, isDirectory: false });
		expect(await ws.readdir(base, 2)).toHaveLength(2);
		expect((await ws.readdir(`${base}/m`)).map((e) => e.name)).toEqual(["deep"]);
		expect(await failure(ws.readdir(`${base}/a.txt`))).toMatchObject({ code: "not_directory" });
		expect(await failure(ws.readdir(`${base}/none`))).toMatchObject({ status: 404 });
		expect(await ws.readdir("/workspace")).toEqual(expect.arrayContaining([expect.objectContaining({ name: base.slice(1 + "workspace/".length), isDirectory: true })]));
	});

	it("finds files and folders by glob, depth first, under a base path, up to a limit", async () => {
		const ws = objectsFor();
		const base = dir();
		for (const f of ["a.md", "docs/b.md", "docs/c.txt", "docs/deep/d.md", "src/e.ts", "src/f.tsx", "a-b.md"]) await put(ws, `${base}/${f}`, f);
		const at = (pattern: string, where = base, limit?: number) => ws.find(pattern, where, limit).then((found) => found.map((f) => `${f.type} ${f.path.slice(base.length + 1)}`));
		expect(await at("**/*.md")).toEqual(["file a-b.md", "file a.md", "file docs/b.md", "file docs/deep/d.md"]);
		expect(await at("*.md")).toEqual(["file a-b.md", "file a.md"]);
		expect(await at("docs")).toEqual(["dir docs"]);
		expect(await at("*", base)).toEqual(["file a-b.md", "file a.md", "dir docs", "dir src"]);
		expect(await at("**/*.{ts,tsx}")).toEqual(["file src/e.ts", "file src/f.tsx"]);
		expect(await at("?.md")).toEqual(["file a.md"]);
		expect(await at("**", base, 3)).toEqual(["file a-b.md", "file a.md", "dir docs"]);
		expect(await at("*.md", `${base}/docs`)).toEqual(["file docs/b.md"]);
		expect(await at("nothing")).toEqual([]);
		expect(await failure(ws.find("*", `${base}/none`))).toMatchObject({ status: 404 });
	});

	it("searches the text of files: a substring, a regular expression, either case, only some files, no binary or large files, up to a limit", async () => {
		const ws = objectsFor();
		const base = dir();
		await put(ws, `${base}/a.md`, "Tea is nice\nno match\nhot tea\n");
		await put(ws, `${base}/docs/b.txt`, "TEA time\r\nteacup\r\n");
		await put(ws, `${base}/docs/c.md`, "a.b\naxb\n");
		await put(ws, `${base}/bin.dat`, Buffer.concat([Buffer.from("tea "), Buffer.from([0]), Buffer.from(" tea")]));
		await put(ws, `${base}/big.txt`, `tea${"x".repeat(524_300)}`);
		const search = (query: string, options: object = {}) => ws.grep(query, { path: base, ...options }).then((found) => found.map((m) => `${m.path.slice(base.length + 1)}:${m.line}:${m.text}`));
		expect(await search("tea")).toEqual(["a.md:3:hot tea", "docs/b.txt:2:teacup"]);
		expect(await search("tea", { ignoreCase: true })).toEqual(["a.md:1:Tea is nice", "a.md:3:hot tea", "docs/b.txt:1:TEA time", "docs/b.txt:2:teacup"]);
		// A pattern is read as text unless regex says it is one.
		expect(await search("a.b")).toEqual(["docs/c.md:1:a.b"]);
		expect(await search("a.b", { regex: true })).toEqual(["docs/c.md:1:a.b", "docs/c.md:2:axb"]);
		expect(await search("^hot", { regex: true })).toEqual(["a.md:3:hot tea"]);
		expect(await search("tea", { ignoreCase: true, include: ["**/*.md"] })).toEqual(["a.md:1:Tea is nice", "a.md:3:hot tea"]);
		expect(await search("tea", { ignoreCase: true, limit: 2 })).toHaveLength(2);
		expect(await ws.grep("TEA", { path: `${base}/docs/b.txt` }).then((m) => m.map((x) => x.line))).toEqual([1]);
		expect(await search("nothing here")).toEqual([]);
	});

	it("serves a static app's files only through its root, with a revision to write against", async () => {
		const ws = objectsFor();
		const root = `${dir()}/app`;
		await put(ws, `${root}/index.html`, "<h1>hi</h1>");
		await put(ws, `${root}/js/main.js`, "1");
		await put(ws, `${root}-other/secret.txt`, "no");
		expect(await ws.staticList(root, "")).toEqual({ entries: [{ name: "index.html", type: "file", path: "index.html" }, { name: "js", type: "directory", path: "js" }] });
		expect(await ws.staticList(root, "js")).toEqual({ entries: [{ name: "main.js", type: "file", path: "js/main.js" }] });
		const read = await ws.staticRead(root, "index.html");
		expect(read).toEqual({ data: Buffer.from("<h1>hi</h1>").toString("base64"), size: 11, sha256: sha("<h1>hi</h1>"), revision: sha("<h1>hi</h1>") });
		for (const bad of ["../app-other/secret.txt", "/etc/passwd", "a/../../x", "js/./main.js", "a\\b"]) expect(await failure(ws.staticRead(root, bad)), bad).toMatchObject({ status: 400 });
		expect(await failure(ws.staticList("/workspace", ""))).toMatchObject({ status: 400 });
		expect(await failure(ws.staticRead(root, "js"))).toMatchObject({ status: 400 });
		expect(await failure(ws.staticRead(root, "nothing.html"))).toMatchObject({ status: 404 });
		// A write names the revision it read, or says it creates; nothing else is taken.
		const written = await ws.staticWrite(root, "index.html", "<h1>ho</h1>", read.revision);
		expect(written.revision).toBe(sha("<h1>ho</h1>"));
		expect(await failure(ws.staticWrite(root, "index.html", "late", read.revision))).toMatchObject({ conflict: { code: "hash_mismatch", currentHash: sha("<h1>ho</h1>") } });
		for (const unconditional of ["", "latest", "ABC", undefined as never]) expect(await failure(ws.staticWrite(root, "index.html", "x", unconditional)), String(unconditional)).toMatchObject({ status: 400 });
		await ws.staticWrite(root, "new/doc.md", "# New", "absent");
		expect(await failure(ws.staticWrite(root, "new/doc.md", "again", "absent"))).toMatchObject({ conflict: { code: "exists" } });
		expect(await failure(ws.staticWrite(root, "big.txt", "x".repeat(524_289), "absent"))).toMatchObject({ status: 413 });
		expect(utf8((await ws.read(`${root}/new/doc.md`)).bytes)).toBe("# New");
	});

	it("gives a static app a code identity that is the same until a file or a folder changes", async () => {
		const ws = objectsFor();
		const root = `${dir()}/app`;
		await put(ws, `${root}/index.html`, "a");
		await put(ws, `${root}/js/main.js`, "b");
		const first = await ws.staticIdentity(root);
		// The hash of the root, each folder and each file in walk order, which is how pim-computer makes it.
		const expected = createHash("sha256");
		for (const part of [["", "directory"], ["index.html", "file", sha("a")], ["js", "directory"], ["js/main.js", "file", sha("b")]]) expected.update(JSON.stringify(part));
		expect(first).toEqual({ identity: expected.digest("hex"), files: { "index.html": sha("a"), "js/main.js": sha("b") } });
		expect(await ws.staticIdentity(root)).toEqual(first);
		await put(ws, `${root}/js/main.js`, "c");
		expect((await ws.staticIdentity(root)).identity).not.toBe(first.identity);
		await put(ws, `${root}/js/main.js`, "b");
		expect(await ws.staticIdentity(root)).toEqual(first);
		await put(ws, `${root}/extra.txt`, "x");
		expect((await ws.staticIdentity(root)).identity).not.toBe(first.identity);
		expect(await failure(ws.staticIdentity(`${dir()}/none`))).toMatchObject({ status: 404 });
	});
});

describe("skills with no computer", () => {
	it("reads a built-in skill as a file until the person writes their own, and lists theirs with the built-in ones left", async () => {
		const ws = objectsFor();
		const builtin = "/workspace/skills/computer-apps/SKILL.md";
		expect(await ws.stat(builtin)).toMatchObject({ isDirectory: false, sha256: BUILTINS[0]!.sha256 });
		const read = await ws.read(builtin);
		expect(utf8(read.bytes)).toBe(BUILTINS[0]!.content);
		expect(read.sha256).toBe(BUILTINS[0]!.sha256);
		expect((await ws.stat("/workspace/skills")).isDirectory).toBe(true);
		expect((await ws.readdir("/workspace/skills")).map((e) => e.name)).toEqual(expect.arrayContaining(["computer-apps", "shared-documents"]));
		expect(await ws.find("**/SKILL.md", "/workspace/skills")).toEqual(expect.arrayContaining([{ path: builtin, type: "file" }]));
		// A skill of their own, in any of the ways YAML writes a description.
		await put(ws, "/workspace/skills/weekly-report/SKILL.md", "---\nname: weekly-report\ndescription: >-\n  Write the report\n  every Friday\n---\n\nSteps.\n");
		await put(ws, "/workspace/skills/no-name/SKILL.md", "---\ndescription: 'It''s plain'\n---\n");
		await put(ws, "/workspace/skills/.hidden/SKILL.md", "---\nname: hidden\n---\n");
		await put(ws, "/workspace/skills/loose.md", "---\nname: loose\n---\n");
		await put(ws, "/workspace/skills/deep/er/SKILL.md", "---\nname: deeper\n---\n");
		const list = await ws.skillsList();
		expect(list).toEqual([
			{ name: "computer-apps", description: "Build apps", path: builtin },
			{ name: "no-name", description: "It's plain", path: "/workspace/skills/no-name/SKILL.md" },
			{ name: "shared-documents", description: "Edit shared files", path: "/workspace/skills/shared-documents/SKILL.md" },
			{ name: "weekly-report", description: "Write the report every Friday", path: "/workspace/skills/weekly-report/SKILL.md" },
		]);
		// Their own version of a built-in one replaces it: in the list, and when it is read; deleting it brings the built-in one back.
		await ws.write(builtin, Buffer.from("---\nname: computer-apps\ndescription: Mine\n---\nMine\n"));
		expect((await ws.skillsList()).find((s) => s.path === builtin)).toEqual({ name: "computer-apps", description: "Mine", path: builtin });
		expect(utf8((await ws.read(builtin)).bytes)).toContain("Mine");
		await ws.delete(builtin);
		expect(utf8((await ws.read(builtin)).bytes)).toBe(BUILTINS[0]!.content);
		expect((await ws.skillsList()).find((s) => s.path === builtin)!.description).toBe("Build apps");
		await ws.delete("/workspace/skills", true);
		expect((await ws.skillsList()).map((s) => s.name)).toEqual(["computer-apps", "shared-documents"]);
		expect((await objectsFor(ada, []).skillsList())).toEqual([]);
	});
});

describe("who may use the files", () => {
	it("keeps each owner's files apart and checks what the caller may do", async () => {
		const grace = (await member(app, ada, "grace")).principal;
		const file = `${dir()}/mine.txt`;
		await put(objectsFor(), file, "ada's");
		expect(await failure(objectsFor(grace).stat(file))).toMatchObject({ status: 404 });
		// A token that may only read can read, and cannot write or delete.
		const reader = { kind: "token", ownerId: ada.ownerId, role: "member", tokenId: "t1", scopes: ["api:read"] } as unknown as Principal;
		expect(utf8((await objectsFor(reader).read(file)).bytes)).toBe("ada's");
		expect(await failure(put(objectsFor(reader), file, "x"))).toMatchObject({ reason: "scope" });
		expect(await failure(objectsFor(reader).delete(file))).toMatchObject({ reason: "scope" });
		const nothing = { kind: "token", ownerId: ada.ownerId, role: "member", tokenId: "t2", scopes: [] } as unknown as Principal;
		expect(await failure(objectsFor(nothing).readdir("/workspace"))).toMatchObject({ reason: "scope" });
	});
});

describe("the host's own reads", () => {
	it("list the skills for a prompt without asking the principal, and leave no audit row, which a caller's own reads do", async () => {
		const audited = async () => Number((await owner.query("SELECT count(*) AS n FROM pim_app.audit_log WHERE action LIKE 'api:%'")).rows[0].n);
		await put(objectsFor(), "/workspace/skills/audited/SKILL.md", "---\nname: audited\ndescription: Seen\n---\n");
		const nothing = { kind: "token", ownerId: ada.ownerId, role: "member", tokenId: "t3", scopes: [] } as unknown as Principal;
		const host = new ObjectWorkspace({ db: app.db, objects: app.objects, authz: app.identity.authz }, nothing, { builtins: BUILTINS, trusted: true });
		const before = await audited();
		expect((await host.skillsList()).map((s) => s.name)).toEqual(["audited", "computer-apps", "shared-documents"]);
		expect(utf8((await host.read("/workspace/skills/audited/SKILL.md")).bytes)).toContain("Seen");
		expect(await audited()).toBe(before);
		await objectsFor(ada).readdir("/workspace");
		expect(await audited()).toBeGreaterThan(before);
		// What it may do is read: a write asks, as ever.
		expect(await failure(put(host, "/workspace/x.txt", "x"))).toMatchObject({ reason: "scope" });
		await objectsFor().delete("/workspace/skills/audited", true);
	});
});

// ---- the same operations on a real computer's file handlers ----

let machine: Machine;
let root: string;
/** What the Relay's computer is to the space: calls on pim-computer's own handlers, and failures that carry its codes. */
const computer: Computer = {
	info: null,
	protocol: 2,
	call: async (op: string, args: Record<string, unknown> = {}) => {
		try {
			return (await handle(machine, op, args)) as never;
		} catch (error) {
			const e = error as { message: string; code?: string; conflict?: unknown };
			throw new ComputerError(502, e.message, { ...(e.code ? { code: e.code } : {}), ...(e.conflict ? { conflict: e.conflict } : {}) });
		}
	},
} as unknown as Computer;
beforeEach(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pim-space-")));
	machine = { root, exec: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false }) } as unknown as Machine;
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

describe("the objects answer as the computer does", () => {
	/** The same steps on both, whose answers must be the same. */
	const both = async (steps: (ws: SpaceWorkspace, base: string) => Promise<unknown>) => {
		const base = dir();
		const onObjects = await steps(objectsFor(), base);
		const onComputer = await steps(new ComputerWorkspace(computer), base);
		expect(onObjects).toEqual(onComputer);
		return onObjects;
	};
	const seed = async (ws: SpaceWorkspace, base: string) => {
		for (const [f, text] of [["a.md", "Tea\nb"], ["notes/b.md", "tea"], ["notes/deep/c.txt", "x"], ["src/d.ts", "const tea = 1"], ["z.bin", "q"]] as const) await put(ws, `${base}/${f}`, text);
	};
	const rel = (base: string, items: { path: string }[]) => items.map((i) => ({ ...i, path: i.path.slice(base.length) }));

	it("find and grep list the same paths in the same order", async () => {
		await both(async (ws, base) => {
			await seed(ws, base);
			return {
				all: rel(base, await ws.find("**", base)),
				md: rel(base, await ws.find("**/*.md", base)),
				top: rel(base, await ws.find("*", base)),
				limited: rel(base, await ws.find("**", base, 4)),
				grep: rel(base, await ws.grep("tea", { path: base, ignoreCase: true })),
				regex: rel(base, await ws.grep("^t", { path: base, regex: true, include: ["**/*.md"] })),
			};
		});
	});

	it("static files, their revisions and the identity of a folder are the same", async () => {
		await both(async (ws, base) => {
			await seed(ws, `${base}/app`);
			const read = await ws.staticRead(`${base}/app`, "notes/b.md");
			await ws.staticWrite(`${base}/app`, "notes/b.md", "tea two", read.revision);
			return { list: await ws.staticList(`${base}/app`, "notes"), read, after: await ws.staticRead(`${base}/app`, "notes/b.md"), files: (await ws.staticIdentity(`${base}/app`)).files, conflict: ((await failure(ws.staticWrite(`${base}/app`, "notes/b.md", "x", read.revision))) as WorkspaceConflict).conflict.code, missing: (await failure(ws.staticRead(`${base}/app`, "nope")))?.message.includes("ENOENT") };
		});
	});

	it("a conflict, a missing file and a folder in the way answer alike", async () => {
		await both(async (ws, base) => {
			await put(ws, `${base}/a.txt`, "one");
			const conflict = (error: unknown) => (error as WorkspaceConflict).conflict && { ...(error as WorkspaceConflict).conflict, path: (error as WorkspaceConflict).conflict.path.slice(base.length), currentMtime: typeof (error as WorkspaceConflict).conflict.currentMtime };
			return {
				mismatch: conflict(await failure(ws.write(`${base}/a.txt`, Buffer.from("x"), "f".repeat(64)))),
				exists: conflict(await failure(ws.write(`${base}/a.txt`, Buffer.from("x"), "absent"))),
				missing: conflict(await failure(ws.write(`${base}/b.txt`, Buffer.from("x"), "f".repeat(64)))),
				noFile: (await failure(ws.read(`${base}/zzz`)))?.status,
				noDir: (await failure(ws.readdir(`${base}/zzz`)))?.status,
				stat: await ws.stat(`${base}/a.txt`).then((s) => ({ isDirectory: s.isDirectory, size: s.size, sha256: s.sha256 })),
				dir: await ws.stat(base).then((s) => ({ isDirectory: s.isDirectory })),
			};
		});
	});
});

describe("a computer with the objects behind it", () => {
	const hybrid = () => workspaceOf(objectsFor(), computer);
	/** A file that only the computer has, and one that only the objects have (a picture drawn while it was offline). */
	const onComputer = (file: string, text: string) => new ComputerWorkspace(computer).write(file, Buffer.from(text));

	it("reads, stats, lists, finds and searches what only the objects have, and prefers the computer's own", async () => {
		const base = dir();
		const ws = hybrid();
		await onComputer(`${base}/both.txt`, "computer tea");
		await onComputer(`${base}/only-computer.txt`, "tea");
		await put(objectsFor(), `${base}/both.txt`, "stale tea");
		await put(objectsFor(), `${base}/images/drawn.png`, PNG);
		await put(objectsFor(), `${base}/notes/only-objects.txt`, "tea too");
		expect(utf8((await ws.read(`${base}/both.txt`)).bytes)).toBe("computer tea");
		expect(Buffer.from((await ws.read(`${base}/images/drawn.png`)).bytes).equals(PNG)).toBe(true);
		expect((await ws.stat(`${base}/images/drawn.png`)).size).toBe(PNG.length);
		expect((await ws.stat(`${base}/images`)).isDirectory).toBe(true);
		expect(await failure(ws.read(`${base}/nothing.txt`))).toMatchObject({ status: 404 });
		expect((await ws.readdir(base)).map((e) => `${e.isDirectory ? "dir" : "file"} ${e.name}`)).toEqual(["dir images", "dir notes", "file both.txt", "file only-computer.txt"]);
		expect((await ws.find("**", base)).map((f) => f.path.slice(base.length))).toEqual(["/both.txt", "/images", "/images/drawn.png", "/notes", "/notes/only-objects.txt", "/only-computer.txt"]);
		// The copy the computer holds is the one that is searched.
		expect((await ws.grep("tea", { path: base })).map((m) => `${m.path.slice(base.length)}:${m.text}`)).toEqual(["/both.txt:computer tea", "/notes/only-objects.txt:tea too", "/only-computer.txt:tea"]);
		expect(await failure(ws.readdir(`${base}/none`))).toMatchObject({ status: 404 });
	});

	it("edits a file that only the objects have there, with the hash it was read at, and creates new files on the computer", async () => {
		const base = dir();
		const ws = hybrid();
		await put(objectsFor(), `${base}/drawn.txt`, "v1");
		expect(await failure(ws.write(`${base}/drawn.txt`, Buffer.from("x"), "absent"))).toMatchObject({ conflict: { code: "exists", currentHash: sha("v1") } });
		expect(await failure(ws.write(`${base}/drawn.txt`, Buffer.from("x"), sha("stale")))).toMatchObject({ conflict: { code: "hash_mismatch" } });
		await ws.write(`${base}/drawn.txt`, Buffer.from("v2"), sha("v1"));
		expect(utf8((await objectsFor().read(`${base}/drawn.txt`)).bytes)).toBe("v2");
		await expect(fs.stat(path.join(root, base.slice("/workspace".length), "drawn.txt"))).rejects.toThrow();
		await ws.write(`${base}/fresh/new.txt`, Buffer.from("new"), "absent");
		expect(await fs.readFile(path.join(root, base.slice("/workspace".length), "fresh/new.txt"), "utf8")).toBe("new");
		await expect(objectsFor().stat(`${base}/fresh/new.txt`)).rejects.toThrow();
	});

	it("deletes from both, so a file does not come back from the one that is left", async () => {
		const base = dir();
		const ws = hybrid();
		await onComputer(`${base}/both.txt`, "c");
		await put(objectsFor(), `${base}/both.txt`, "o");
		await put(objectsFor(), `${base}/only/o.txt`, "o");
		await onComputer(`${base}/dir/c.txt`, "c");
		await ws.delete(`${base}/both.txt`);
		await ws.delete(`${base}/only`, true);
		await ws.delete(`${base}/dir`, true);
		for (const gone of ["both.txt", "only/o.txt", "dir/c.txt"]) expect(await failure(ws.stat(`${base}/${gone}`)), gone).toMatchObject({ status: 404 });
		expect(await failure(ws.delete(`${base}/both.txt`))).toMatchObject({ status: 404 });
		expect(await failure(ws.delete("/workspace", true))).not.toBeNull();
	});

	it("opens a static app that is in the objects, and one on the computer, and writes each where it is", async () => {
		const base = dir();
		const ws = hybrid();
		await put(objectsFor(), `${base}/offline/index.html`, "offline");
		await onComputer(`${base}/online/index.html`, "online");
		expect(utf8(Buffer.from((await ws.staticRead(`${base}/offline`, "index.html")).data, "base64"))).toBe("offline");
		expect(utf8(Buffer.from((await ws.staticRead(`${base}/online`, "index.html")).data, "base64"))).toBe("online");
		expect((await ws.staticIdentity(`${base}/offline`)).files).toEqual({ "index.html": sha("offline") });
		expect((await ws.staticList(`${base}/offline`, "")).entries.map((e) => e.name)).toEqual(["index.html"]);
		await ws.staticWrite(`${base}/offline`, "index.html", "offline 2", sha("offline"));
		await ws.staticWrite(`${base}/online`, "index.html", "online 2", sha("online"));
		expect(utf8((await objectsFor().read(`${base}/offline/index.html`)).bytes)).toBe("offline 2");
		expect(await fs.readFile(path.join(root, base.slice("/workspace".length), "online/index.html"), "utf8")).toBe("online 2");
		expect(await failure(ws.staticRead(`${base}/nowhere`, "index.html"))).toMatchObject({ status: 404 });
		expect(await failure(ws.staticWrite(`${base}/nowhere`, "a.html", "x", "absent"))).toMatchObject({ status: 404 });
	});

	it("lists the computer's skills with the ones written here that it lacks, and the objects alone when the computer cannot list them", async () => {
		const ws = hybrid();
		await new ComputerWorkspace(computer).write("/workspace/skills/on-computer/SKILL.md", Buffer.from("---\nname: on-computer\ndescription: Here\n---\n"));
		await put(objectsFor(), "/workspace/skills/in-objects/SKILL.md", "---\nname: in-objects\ndescription: There\n---\n");
		await put(objectsFor(), "/workspace/skills/on-computer/SKILL.md", "---\nname: on-computer\ndescription: Stale\n---\n");
		const machineWithSkills = { ...machine, skills: { list: async () => [{ name: "on-computer", description: "Here", path: "/workspace/skills/on-computer/SKILL.md" }] } };
		const before = machine;
		machine = machineWithSkills as unknown as Machine;
		try {
			expect((await ws.skillsList()).map((s) => `${s.name}: ${s.description}`)).toEqual(["in-objects: There", "on-computer: Here"]);
		} finally {
			machine = before;
		}
		// A computer too old to keep skills: the objects' own list, with the built-in skills.
		expect((await ws.skillsList()).map((s) => s.name)).toEqual(expect.arrayContaining(["computer-apps", "in-objects", "shared-documents"]));
	});

	it("falls back to the objects when the computer goes away between the check and the call", async () => {
		const base = dir();
		const gone = { ...computer, call: async () => { throw new ComputerError(503, "The computer is offline."); } } as unknown as Computer;
		const ws = workspaceOf(objectsFor(), gone);
		await ws.write(`${base}/a.txt`, Buffer.from("kept"));
		expect(utf8((await ws.read(`${base}/a.txt`)).bytes)).toBe("kept");
		expect((await ws.readdir(base)).map((e) => e.name)).toEqual(["a.txt"]);
		await ws.delete(`${base}/a.txt`);
		expect(await failure(ws.stat(`${base}/a.txt`))).toMatchObject({ status: 404 });
		// A computer that answers with an error is not gone: its error is the answer.
		const broken = { ...computer, call: async () => { throw new ComputerError(502, "disk full", { code: "ENOSPC" }); } } as unknown as Computer;
		expect(await failure(workspaceOf(objectsFor(), broken).write(`${base}/b.txt`, Buffer.from("x")))).toMatchObject({ message: "disk full" });
	});
});
