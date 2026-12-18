// `/api/files` names one store per request: Pim's objects by default, one explicitly named Outpost with `?outpost=`.
// The production bug this guards: an agent's Pim file in a folder a paired computer did not have answered the canvas's
// listing with the computer's ENOENT, and the file looked gone where it was intact.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "@pim/app/app";
import { CapabilityUnavailableError } from "@pim/contracts/authz";
import { connect } from "@pim/app/db";
import { createGate } from "@pim/app/gate";
import { MemoryObjectStore } from "@pim/app/objects";
import { ComputerError, type Computer } from "@pim/app/relay";
import { computerRoutes } from "../src/routes/computer.ts";
import { fileRoutes } from "../src/routes/chat-files.ts";
import { filesByStore } from "../src/routes/index.ts";
import { managedComputerRoutes } from "../src/hostops/routes.ts";
import { createStack, type Stack } from "./support/stack.ts";

let stack: Stack;
let app: App;
let server: Server;
let base: string;
let ada: string;

const call = async (method: string, path: string, body?: string, headers: Record<string, string> = {}) => {
	const response = await fetch(base + path, { method, headers: { authorization: `Bearer ${ada}`, ...headers }, ...(body === undefined ? {} : { body }) });
	const text = await response.text();
	return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text, headers: response.headers };
};
const enoent = () => new ComputerError(502, "ENOENT: no such file or directory, scandir '/workspace/demos'", { code: "ENOENT" });
/** A connected computer that has no `demos` folder — and would fail every default files call if anything asked it. */
const missingDemos = () => ({
	info: null,
	protocol: 2,
	call: async (op: string, args: Record<string, any>) => {
		if (String(args.path ?? "").startsWith("/workspace/demos")) throw enoent();
		throw enoent();
	},
}) as unknown as Computer;
/** A bound Outpost holding its own bytes at the Pim file's path. */
const boundWith = (content: string) => {
	const bytes = Buffer.from(content);
	return {
		info: null,
		protocol: 2,
		call: async (op: string, args: Record<string, any>) => {
			if (op === "readdir") return [{ name: "openui-demo.openui", size: bytes.length, mtime: 1, isFile: true, isDirectory: false }];
			if (op === "stat") return { size: bytes.length, isDirectory: false, sha256: null, mtime: 1 };
			if (op === "read") return { data: bytes.subarray(args.offset ?? 0, (args.offset ?? 0) + (args.length ?? bytes.length)).toString("base64") };
			throw enoent();
		},
	} as unknown as Computer;
};

beforeAll(async () => {
	stack = await createStack();
	app = new App(connect(stack.url("gate"), 4), new MemoryObjectStore(), { appKey: "test" });
	server = createGate(app, { first: filesByStore(managedComputerRoutes(computerRoutes()), fileRoutes()) });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const claim = await app.identity.issueClaim("bootstrap", null, 3_600_000);
	const a = await app.identity.register({ username: "ada", bootstrap: claim });
	ada = await app.identity.createSession(a.ownerId);
});
afterAll(async () => {
	vi.restoreAllMocks();
	server?.close();
	await app?.db.end();
	await stack?.drop();
});

describe("/api/files without ?outpost= is Pim's, whatever a paired computer has", () => {
	it("lists, reads, saves and deletes a Pim-only folder while a connected computer lacks it (the canvas bug)", async () => {
		const acquire = vi.spyOn(app.relay, "acquire").mockResolvedValue(missingDemos());
		const source = 'data = Query("workspace_read", {path: "/workspace/demos/data.json"})';
		expect((await call("PUT", "/api/files/content?path=/workspace/demos/openui-demo.openui", source)).status).toBe(200);
		const listing = await call("GET", "/api/files?path=/workspace/demos");
		expect(listing.status).toBe(200);
		expect(listing.body.entries).toMatchObject([{ name: "openui-demo.openui", type: "file" }]);
		const read = await call("GET", "/api/files/content?path=/workspace/demos/openui-demo.openui");
		expect(read.status).toBe(200);
		expect(read.body).toBe(source);
		// Saving what the editor held updates the same Pim file, held at the hash it was read at.
		const etag = read.headers.get("etag")!.replace(/"/g, "");
		expect(etag).toBe(createHash("sha256").update(source).digest("hex"));
		expect((await call("PUT", "/api/files/content?path=/workspace/demos/openui-demo.openui", "edited", { "if-match": `"${etag}"` })).status).toBe(200);
		expect((await call("GET", "/api/files/content?path=/workspace/demos/openui-demo.openui")).body).toBe("edited");
		expect((await call("PUT", "/api/files/content?path=/workspace/demos/openui-demo.openui", "stale", { "if-match": `"${etag}"` })).status).toBe(412);
		expect((await call("DELETE", "/api/files?path=/workspace/demos/openui-demo.openui")).status).toBe(200);
		expect((await call("GET", "/api/files/content?path=/workspace/demos/openui-demo.openui")).status).toBe(404);
		// No default files operation consulted the paired computer at all.
		expect(acquire).not.toHaveBeenCalled();
	});

	it("works the same with no Outpost paired or reachable", async () => {
		vi.spyOn(app.relay, "acquire").mockRejectedValue(new CapabilityUnavailableError("files", "none is connected"));
		expect((await call("PUT", "/api/files/content?path=/workspace/note.md", "no computer needed")).status).toBe(200);
		expect((await call("GET", "/api/files/content?path=/workspace/note.md")).body).toBe("no computer needed");
		expect((await call("GET", "/api/files?path=/workspace")).body.entries).toMatchObject([{ name: "note.md", type: "file" }]);
	});

	it("a missing Pim file is a 404 and a missing Pim folder lists empty; binary content and ranges ride Pim's store", async () => {
		expect((await call("GET", "/api/files/content?path=/workspace/never/written.bin")).status).toBe(404);
		const empty = await call("GET", "/api/files?path=/workspace/never");
		expect(empty.status).toBe(200);
		expect(empty.body.entries).toEqual([]);
		const pdf = Buffer.from("%PDF-1.4 binary\u0000\u0001payload");
		expect((await call("PUT", "/api/files/content?path=/workspace/movie.bin", pdf.toString("latin1"), { "content-type": "application/octet-stream" })).status).toBe(200);
		const ranged = await fetch(`${base}/api/files/content?path=/workspace/movie.bin`, { headers: { authorization: `Bearer ${ada}`, range: "bytes=4-9" } });
		expect(ranged.status).toBe(206);
		expect(ranged.headers.get("content-range")).toBe(`bytes 4-9/${pdf.length}`);
		expect(Buffer.from(await ranged.arrayBuffer()).equals(pdf.subarray(4, 10))).toBe(true);
	});
});

describe("/api/files with ?outpost= is that Outpost's, fail-closed", () => {
	it("reads and lists the named Outpost's bytes at a path Pim also holds", async () => {
		expect((await call("PUT", "/api/files/content?path=/workspace/demos/openui-demo.openui", "pim version")).status).toBe(200);
		vi.spyOn(app.relay, "resolveOutpost").mockResolvedValue({ outpostId: "beta", name: "Beta", incarnation: "i1", computer: boundWith("device version") });
		const read = await call("GET", "/api/files/content?path=/workspace/demos/openui-demo.openui&outpost=Beta");
		expect(read.status).toBe(200);
		expect(read.body).toBe("device version");
		const listing = await call("GET", "/api/files?path=/workspace/demos&outpost=Beta");
		expect(listing.body.entries).toMatchObject([{ name: "openui-demo.openui", type: "file", size: 14 }]);
		// And the default path still means Pim's copy afterwards.
		expect((await call("GET", "/api/files/content?path=/workspace/demos/openui-demo.openui")).body).toBe("pim version");
	});

	it("an offline named Outpost fails closed: no Pim fallback, even where Pim holds the file", async () => {
		vi.spyOn(app.relay, "resolveOutpost").mockRejectedValue(new CapabilityUnavailableError("files", 'outpost "Beta" is offline'));
		const read = await call("GET", "/api/files/content?path=/workspace/demos/openui-demo.openui&outpost=Beta");
		// CapabilityUnavailable answers 501 `capability_unavailable` in this API.
		expect(read.status).toBe(501);
		expect(read.body).not.toBe("pim version");
		const listing = await call("GET", "/api/files?path=/workspace/demos&outpost=Beta");
		expect(listing.status).toBe(501);
		expect((await call("DELETE", "/api/files?path=/workspace/demos/openui-demo.openui&outpost=Beta")).status).toBe(501);
		// Pim's file survived the device-bound delete attempt untouched.
		expect((await call("GET", "/api/files/content?path=/workspace/demos/openui-demo.openui")).body).toBe("pim version");
	});
});
