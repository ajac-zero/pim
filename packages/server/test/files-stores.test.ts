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

describe("legacy static-app provenance backfill (migration 0733)", () => {
	it("binds an app only where durable records prove its device, and leaves the rest to be reopened into a store", async () => {
		const { readFileSync } = await import("node:fs");
		const { randomUUID } = await import("node:crypto");
		const adaOwner = (await app.identity.authenticate(ada)).ownerId;
		await app.identity.setRegistrationOpen((await app.identity.authenticate(ada)) as never, true);
		const bobOwner = (await app.identity.register({ username: "bob" })).ownerId;
		const admin = stack.admin;
		const computer = (ownerId: string, id: string, legacy = true) => admin.query("INSERT INTO pim_app.computers(owner_id,id,name,protocol,is_legacy_default) VALUES($1,$2,$3,2,$4) ON CONFLICT DO NOTHING", [ownerId, id, id, legacy]);
		const legacyApp = async (ownerId: string, root: string) => {
			const id = randomUUID();
			await admin.query("INSERT INTO pim_app.computer_apps(id,owner_id,root,title,entry) VALUES($1,$2,$3,'Legacy','index.html')", [id, ownerId, root]);
			return id;
		};
		const receipt = async (ownerId: string, computerId: string, appId: string, root: string, at: string, variant: "exact" | "echo" | "wrongId" | "error" | "trailing" = "exact") => {
			const partition = randomUUID();
			await admin.query("INSERT INTO pim_runtime.partitions(owner_id,partition_id) VALUES($1,$2)", [ownerId, partition]);
			const result = { id: appId, root, title: "Legacy", entry: "index.html", documentRoot: null, computerId: computerId, link: `/computer-apps/${appId}` };
			const summary =
				variant === "echo"
					? `Exit code 0\nstdout:\nhere is a link someone printed: /computer-apps/${appId}`
					: variant === "wrongId"
						? `stdout:\n${JSON.stringify({ ok: true, exitCode: 0, result: { ...result, id: randomUUID() } })}`
						: `Exit code 0\nDirectory: /workspace\nstdout:\n${JSON.stringify({ ok: true, exitCode: 0, result })}${variant === "trailing" ? "\ntrailing shell chatter after the JSON" : ""}`;
			await admin.query(
				"INSERT INTO pim_runtime.external_operations(owner_id,operation_id,partition_id,task_id,tool_name,capability,idempotency_key,state,receipt,created_at) VALUES($1,$2,$3,$4,'outpost_shell',$5,$6,'completed',$7,$8)",
				[ownerId, `outpost:${computerId}:${partition}:${randomUUID()}`, partition, "t", `outpost:${computerId}`, `k-${randomUUID()}`, JSON.stringify({ summary, isError: variant === "error" }), at],
			);
		};
		// Ada: two devices ever. Bob: exactly one current row.
		await computer(adaOwner, "dev-1");
		await computer(adaOwner, "dev-2", false);
		await computer(bobOwner, "dev-bob");
		const receiptApp = await legacyApp(adaOwner, "/workspace/receipt-app");
		await receipt(adaOwner, "dev-2", receiptApp, "/workspace/receipt-app", "2026-01-01T00:00:00Z");
		await receipt(adaOwner, "dev-1", receiptApp, "/workspace/receipt-app", "2026-02-01T00:00:00Z");
		const echoApp = await legacyApp(adaOwner, "/workspace/echo-app");
		await receipt(adaOwner, "dev-1", echoApp, "/workspace/echo-app", "2026-02-01T00:00:00Z", "echo");
		const wrongIdApp = await legacyApp(adaOwner, "/workspace/wrong-id-app");
		await receipt(adaOwner, "dev-1", wrongIdApp, "/workspace/wrong-id-app", "2026-02-01T00:00:00Z", "wrongId");
		const errorApp = await legacyApp(adaOwner, "/workspace/error-app");
		await receipt(adaOwner, "dev-1", errorApp, "/workspace/error-app", "2026-02-01T00:00:00Z", "error");
		const terminalApp = await legacyApp(adaOwner, "/workspace/terminal-app");
		const onlyDeviceApp = await legacyApp(bobOwner, "/workspace/only-device-app");
		const pimApp = await legacyApp(bobOwner, "/workspace/pim-app");
		await admin.query("INSERT INTO pim_app.objects(key,owner_id,purpose,content_type,size,sha256) VALUES($1,$2,'file','text/html',3,$3)", [`${bobOwner}/files/workspace/pim-app/index.html`, bobOwner, "0".repeat(64)]);
		const trailingApp = await legacyApp(adaOwner, "/workspace/trailing-app");
		await receipt(adaOwner, "dev-1", trailingApp, "/workspace/trailing-app", "2026-02-01T00:00:00Z", "trailing");
		// A legacy device app with a stray/conflicting file now sitting in Pim at the same root: the receipt, not
		// file presence, decides — and it binds to the device the receipt proves.
		const conflictingApp = await legacyApp(adaOwner, "/workspace/conflicting-app");
		await receipt(adaOwner, "dev-2", conflictingApp, "/workspace/conflicting-app", "2026-02-01T00:00:00Z");
		await admin.query("INSERT INTO pim_app.objects(key,owner_id,purpose,content_type,size,sha256) VALUES($1,$2,'file','text/html',3,$3)", [`${adaOwner}/files/workspace/conflicting-app/index.html`, adaOwner, "1".repeat(64)]);
		expect(terminalApp && onlyDeviceApp && pimApp && echoApp && wrongIdApp && errorApp && trailingApp && conflictingApp).toBeTruthy();

		const sql = readFileSync(new URL("../migrations/0733_computer_app_provenance.sql", import.meta.url), "utf8");
		await admin.query(sql);
		const bound = Object.fromEntries(((await admin.query("SELECT root, computer_id FROM pim_app.computer_apps ORDER BY root")).rows as { root: string; computer_id: string | null }[]).map((r) => [r.root, r.computer_id]));
		// The latest validated broker receipt names the device, even with a second device paired and an earlier receipt.
		expect(bound["/workspace/receipt-app"]).toBe("dev-1");
		// An incidental mention of the link, another app's result, and a failed operation prove nothing.
		expect(bound["/workspace/echo-app"]).toBeNull();
		expect(bound["/workspace/wrong-id-app"]).toBeNull();
		expect(bound["/workspace/error-app"]).toBeNull();
		// No receipt and a choice of devices: unproven and explicitly unbound, left for reopening rather than guessed.
		expect(bound["/workspace/terminal-app"]).toBeNull();
		// One current computer row is not proof it is the only device ever: still unbound without a validating receipt.
		expect(bound["/workspace/only-device-app"]).toBeNull();
		// A broker-shaped JSON that is not the whole tail of the receipt proves nothing.
		expect(bound["/workspace/trailing-app"]).toBeNull();
		// Files in Pim's objects prove files, not origin: a root can exist in several stores, so presence there
		// never binds a legacy row to Pim. It stays unbound until reopened from a store.
		expect(bound["/workspace/pim-app"]).toBeNull();
		// The validated receipt wins over a conflicting Pim file at the same root.
		expect(bound["/workspace/conflicting-app"]).toBe("dev-2");
	});
});

