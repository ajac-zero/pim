// Untargeted `/api/files` over both stores (`filesOverBoth`): a Pim-managed folder a connected computer has not got
// must still list and read — the live bug was `GET /api/files?path=/workspace/Websrc/_raptor6_latest` answering the
// computer's ENOENT (404) while `file_list`/`file_read` saw the PNGs. Explicit `?outpost=` stays device-bound.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "@pim/app/app";
import { ConflictError } from "@pim/app/errors";
import { CapabilityUnavailableError } from "@pim/contracts/authz";
import { connect } from "@pim/app/db";
import { createGate } from "@pim/app/gate";
import { MemoryObjectStore } from "@pim/app/objects";
import { ComputerError, type Computer } from "@pim/app/relay";
import { computerRoutes } from "../src/routes/computer.ts";
import { fileRoutes } from "../src/routes/chat-files.ts";
import { filesOverBoth } from "../src/routes/index.ts";
import { managedComputerRoutes } from "../src/hostops/routes.ts";
import { createStack, type Stack } from "./support/stack.ts";

let stack: Stack;
let app: App;
let server: Server;
let base: string;
let ada: string;
let bob: string;

const call = async (method: string, path: string, body?: string | Buffer, headers: Record<string, string> = {}, token = ada) => {
	const response = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, ...headers }, ...(body === undefined ? {} : { body }) });
	const text = await response.text();
	return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text, headers: response.headers };
};
const raw = (path: string, init: RequestInit = {}, token = ada) => fetch(base + path, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers as Record<string, string> | undefined) } });

const enoent = (path: string) => new ComputerError(502, `ENOENT: no such file or directory, scandir '${path}'`, { code: "ENOENT" });
/** A connected computer that has not got the folder (or anything else asked of it here). */
const missingFolder = () => ({
	info: null,
	protocol: 2,
	call: async (_op: string, args: Record<string, any>) => {
		throw enoent(String(args.path ?? "/workspace"));
	},
}) as unknown as Computer;
/** A connected computer holding one text file of its own at the root. */
const withHello = () => {
	const bytes = Buffer.from("hello\n");
	return {
		info: null,
		protocol: 2,
		call: async (op: string, args: Record<string, any>) => {
			if (op === "readdir" && args.path === "/workspace") return [{ name: "hello.txt", size: bytes.length, mtime: 1, isFile: true, isDirectory: false }];
			if (op === "stat" && args.path === "/workspace/hello.txt") return { size: bytes.length, isDirectory: false, sha256: null, mtime: 1 };
			if (op === "read" && args.path === "/workspace/hello.txt") return { data: bytes.subarray(args.offset ?? 0, (args.offset ?? 0) + (args.length ?? bytes.length)).toString("base64") };
			throw enoent(String(args.path ?? "/workspace"));
		},
	} as unknown as Computer;
};
/** A bound Outpost holding its own bytes at the managed PNG's path. */
const boundWith = (content: Buffer) => ({
	info: null,
	protocol: 2,
	call: async (op: string, args: Record<string, any>) => {
		if (op === "readdir") return [{ name: "v6_tex_compare.png", size: content.length, mtime: 1, isFile: true, isDirectory: false }];
		if (op === "stat") return { size: content.length, isDirectory: false, sha256: null, mtime: 1 };
		if (op === "read") return { data: content.subarray(args.offset ?? 0, (args.offset ?? 0) + (args.length ?? content.length)).toString("base64") };
		throw enoent(String(args.path ?? "/workspace"));
	},
}) as unknown as Computer;

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("managed-png-payload")]);
const pngSha = createHash("sha256").update(png).digest("hex");
const texDir = "/workspace/Websrc/_raptor6_latest";
const texPath = `${texDir}/v6_tex_compare.png`;

beforeAll(async () => {
	stack = await createStack();
	app = new App(connect(stack.url("gate"), 4), new MemoryObjectStore(), { appKey: "test" });
	server = createGate(app, { first: filesOverBoth(managedComputerRoutes(computerRoutes()), fileRoutes()) });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const claim = await app.identity.issueClaim("bootstrap", null, 3_600_000);
	const a = await app.identity.register({ username: "ada", bootstrap: claim });
	ada = await app.identity.createSession(a.ownerId);
	await app.identity.setRegistrationOpen((await app.identity.authenticate(ada)) as never, true);
	const b = await app.identity.register({ username: "bob" });
	bob = await app.identity.createSession(b.ownerId);
});
afterAll(async () => {
	vi.restoreAllMocks();
	server?.close();
	await app?.db.end();
	await stack?.drop();
});

describe("a managed PNG folder a connected computer has not got", () => {
	it("lists, reads, heads and ranges the managed PNGs (the raptor6 bug)", async () => {
		// Seeded as the `file_*` tools seed them: in Pim's objects, with no computer connected at write time.
		vi.spyOn(app.relay, "acquire").mockRejectedValue(new CapabilityUnavailableError("files", "none is connected"));
		expect((await call("PUT", `/api/files/content?path=${encodeURIComponent(texPath)}`, png)).status).toBe(200);
		expect((await call("PUT", `/api/files/content?path=${encodeURIComponent(`${texDir}/v6_tex_closeups.png`)}`, png)).status).toBe(200);

		// Now a computer is connected, and it has not got the folder: its scandir ENOENT used to answer the listing.
		vi.spyOn(app.relay, "acquire").mockResolvedValue(missingFolder());
		const listing = await call("GET", `/api/files?path=${encodeURIComponent(texDir)}`);
		expect(listing.status).toBe(200);
		expect(listing.body.entries).toMatchObject([
			{ name: "v6_tex_closeups.png", path: `${texDir}/v6_tex_closeups.png`, type: "file", size: png.length },
			{ name: "v6_tex_compare.png", path: texPath, type: "file", size: png.length },
		]);

		const read = await raw(`/api/files/content?path=${encodeURIComponent(texPath)}`);
		expect(read.status).toBe(200);
		expect(read.headers.get("content-type")).toBe("image/png");
		expect(read.headers.get("etag")).toBe(`"${pngSha}"`);
		expect(read.headers.get("x-file-sha256")).toBe(pngSha);
		expect(Buffer.from(await read.arrayBuffer()).equals(png)).toBe(true);

		const head = await raw(`/api/files/content?path=${encodeURIComponent(texPath)}`, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.headers.get("etag")).toBe(`"${pngSha}"`);
		expect(head.headers.get("x-file-size")).toBe(String(png.length));
		expect(await head.text()).toBe("");

		const ranged = await raw(`/api/files/content?path=${encodeURIComponent(texPath)}`, { headers: { range: "bytes=8-15" } });
		expect(ranged.status).toBe(206);
		expect(ranged.headers.get("content-range")).toBe(`bytes 8-15/${png.length}`);
		expect(Buffer.from(await ranged.arrayBuffer()).equals(png.subarray(8, 16))).toBe(true);

		const cached = await raw(`/api/files/content?path=${encodeURIComponent(texPath)}`, { headers: { "if-none-match": `"${pngSha}"` } });
		expect(cached.status).toBe(304);
	});

	it("still answers a folder nowhere to be found with the computer's 404, and keeps owners apart", async () => {
		vi.spyOn(app.relay, "acquire").mockResolvedValue(missingFolder());
		expect((await call("GET", "/api/files?path=/workspace/never/written")).status).toBe(404);
		expect((await raw(`/api/files/content?path=${encodeURIComponent(texPath)}`, {}, bob)).status).toBe(404);
		const bobs = await call("GET", `/api/files?path=${encodeURIComponent(texDir)}`, undefined, {}, bob);
		expect(bobs.status).toBe(404);
	});

	it("keeps the merged listing and computer fallback for files only the computer holds", async () => {
		vi.spyOn(app.relay, "acquire").mockResolvedValue(withHello());
		const listing = await call("GET", "/api/files?path=/workspace");
		expect(listing.status).toBe(200);
		expect(listing.body.entries).toMatchObject([
			{ name: "Websrc", type: "directory" },
			{ name: "hello.txt", type: "file" },
		]);
		const read = await raw("/api/files/content?path=/workspace/hello.txt");
		expect(read.status).toBe(200);
		expect(await read.text()).toBe("hello\n");
	});

	it("answers managed reads untargeted even when several Outposts make the computer ambiguous", async () => {
		vi.spyOn(app.relay, "acquire").mockRejectedValue(new ConflictError("Multiple outposts are paired (A, B); specify which outpost to target.", "ambiguous_outpost"));
		const listing = await call("GET", `/api/files?path=${encodeURIComponent(texDir)}`);
		expect(listing.status).toBe(200);
		expect(listing.body.entries).toHaveLength(2);
		const read = await raw(`/api/files/content?path=${encodeURIComponent(texPath)}`);
		expect(read.status).toBe(200);
		expect(Buffer.from(await read.arrayBuffer()).equals(png)).toBe(true);
	});
});

describe("explicit ?outpost= stays bound to that Outpost", () => {
	it("reads and lists the named Outpost's bytes at a path Pim also holds", async () => {
		const device = Buffer.from("device-png-bytes");
		vi.spyOn(app.relay, "resolveOutpost").mockResolvedValue({ outpostId: "beta", name: "Beta", incarnation: "i1", computer: boundWith(device) });
		const read = await raw(`/api/files/content?path=${encodeURIComponent(texPath)}&outpost=Beta`);
		expect(read.status).toBe(200);
		expect(read.headers.get("content-type")).toBe("image/png");
		expect(Buffer.from(await read.arrayBuffer()).equals(device)).toBe(true);
		const listing = await call("GET", `/api/files?path=${encodeURIComponent(texDir)}&outpost=Beta`);
		expect(listing.status).toBe(200);
		expect(listing.body.entries).toMatchObject([{ name: "v6_tex_compare.png", type: "file", size: device.length }]);
		// And the untargeted path still means Pim's copy afterwards.
		vi.spyOn(app.relay, "acquire").mockResolvedValue(missingFolder());
		const pimRead = await raw(`/api/files/content?path=${encodeURIComponent(texPath)}`);
		expect(Buffer.from(await pimRead.arrayBuffer()).equals(png)).toBe(true);
	});

	it("fails closed offline: no Pim fallback, even where Pim holds the file", async () => {
		vi.spyOn(app.relay, "resolveOutpost").mockRejectedValue(new CapabilityUnavailableError("files", 'outpost "Beta" is offline'));
		const read = await raw(`/api/files/content?path=${encodeURIComponent(texPath)}&outpost=Beta`);
		expect(read.status).toBe(501);
		expect((await call("GET", `/api/files?path=${encodeURIComponent(texDir)}&outpost=Beta`)).status).toBe(501);
		expect((await call("HEAD", `/api/files/content?path=${encodeURIComponent(texPath)}&outpost=Beta`)).status).toBe(501);
	});
});

