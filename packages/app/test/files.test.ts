import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import S3rver from "s3rver";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGate } from "../src/gate.ts";
import { LegacyNoteFixture } from "./support/legacy-notes.ts";
import { MemoryObjectStore, Objects, parseRange, S3ObjectStore } from "../src/objects.ts";
import type { ObjectStore } from "@pim/contracts/platform";
import { fixture, member } from "./support/fixture.ts";
import type { Server } from "node:http";

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 100 }, (_, i) => i)]);
const mp4 = new Uint8Array(1000).map((_, i) => i % 251);

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = createServer();
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as { port: number };
			probe.close(() => resolve(port));
		});
		probe.on("error", reject);
	});
}

let f: Awaited<ReturnType<typeof fixture>>;
let u: Awaited<ReturnType<typeof member>>;
let s3: S3rver;
let s3Dir: string;
let s3Store: S3ObjectStore;
beforeAll(async () => {
	f = await fixture();
	u = await member(f.app, f.admin.principal, "mia");
	s3Dir = mkdtempSync(join(tmpdir(), "pim-s3-"));
	const port = await freePort();
	s3 = new S3rver({ port, address: "127.0.0.1", silent: true, directory: s3Dir, configureBuckets: [{ name: "pim", configs: [] }] });
	await s3.run();
	s3Store = new S3ObjectStore("pim", { endpoint: `http://127.0.0.1:${port}`, region: "us-east-1", credentials: { accessKeyId: "S3RVER", secretAccessKey: "S3RVER" } });
});
afterAll(async () => {
	await s3.close();
	rmSync(s3Dir, { recursive: true, force: true });
	await f.close();
});

describe("parseRange", () => {
	it("handles open, suffix, clamped and unsatisfiable ranges", () => {
		expect(parseRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
		expect(parseRange("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
		expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
		expect(parseRange("bytes=50-500", 100)).toEqual({ start: 50, end: 99 });
		expect(parseRange("bytes=100-", 100)).toBeNull();
		expect(parseRange("bytes=9-5", 100)).toBeNull();
		expect(parseRange("items=1-2", 100)).toBe("whole");
	});
});

for (const [label, make] of [["memory store", () => f.store as ObjectStore], ["S3 protocol (s3rver)", () => s3Store as ObjectStore]] as const) {
	describe(`Objects over ${label}`, () => {
		it("serves 206 ranges for video, validates images by magic bytes, and enforces ACLs", async () => {
			const objects = new Objects(f.db, make());
			const video = await objects.put(u.principal, { bytes: mp4, contentType: "video/mp4", purpose: "media", acl: "public" });
			const whole = await objects.serve(null, video.key);
			expect([whole.status, whole.headers["accept-ranges"], whole.body.length]).toEqual([200, "bytes", 1000]);
			const part = await objects.serve(null, video.key, "bytes=100-199");
			expect(part).toMatchObject({ status: 206, headers: { "content-range": "bytes 100-199/1000", "content-length": "100", "content-type": "video/mp4" } });
			expect([...part.body]).toEqual([...mp4.slice(100, 200)]);
			expect([...(await objects.serve(null, video.key, "bytes=-5")).body]).toEqual([...mp4.slice(995)]);
			expect((await objects.serve(null, video.key, "bytes=2000-")).status).toBe(416);

			await expect(objects.put(u.principal, { bytes: new TextEncoder().encode("<script>alert(1)</script>"), contentType: "image/png", purpose: "image" })).rejects.toMatchObject({ status: 400 });
			const image = await objects.put(u.principal, { bytes: png, contentType: "text/html", purpose: "image" });
			expect(image.contentType).toBe("image/png"); // the bytes decide, not the claim

			// Private objects answer only to their owner, and look absent to others.
			expect((await objects.serve(u.principal, image.key)).status).toBe(200);
			await expect(objects.serve(null, image.key)).rejects.toMatchObject({ status: 404 });
			const other = await member(f.app, f.admin.principal, `other-${label.length}`);
			await expect(objects.serve(other.principal, image.key)).rejects.toMatchObject({ status: 404 });
			await expect(objects.put(other.principal, { bytes: png, contentType: "image/png", purpose: "image", key: image.key })).rejects.toMatchObject({ status: 400 });
		});

		it("stops serving a deleted author's public object (410), and a suspended author's only when the instance hides it", async () => {
			const author = await member(f.app, f.admin.principal, `auth-${label.length}`);
			const o = new Objects(f.db, make());
			const hiding = new Objects(f.db, make(), { hideSuspended: true });
			const { key } = await o.put(author.principal, { bytes: png, contentType: "image/png", purpose: "image", acl: "public" });
			await f.app.identity.setStatus(f.admin.principal, author.account.ownerId, "suspended");
			expect((await o.serve(null, key)).status).toBe(200);
			await expect(hiding.serve(null, key)).rejects.toMatchObject({ status: 404 });
			await f.app.identity.setStatus(f.admin.principal, author.account.ownerId, "deleted");
			await expect(o.serve(null, key)).rejects.toMatchObject({ status: 410 });
		});
	});
}

describe("Gate over HTTP", () => {
	let server: Server;
	let base: string;
	beforeAll(async () => {
		server = createGate(f.app);
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	});
	afterAll(() => new Promise<void>((r) => server.close(() => r())));

	const call = (path: string, init: RequestInit & { token?: string } = {}) =>
		fetch(base + path, { ...init, headers: { ...(init.token ? { authorization: `Bearer ${init.token}` } : {}), "content-type": "application/json", ...(init.headers as object) } });

	it("answers health without blocking, and rejects unauthenticated and malformed calls with typed errors", async () => {
		expect((await call("/health")).status).toBe(200);
		expect((await call("/health/ready")).status).toBe(200);
		expect((await call("/api/account")).status).toBe(401);
		expect((await call("/api/nope", { token: "x" })).status).toBe(404);
		const bad = await call("/auth/register", { method: "POST", body: "{" });
		expect(bad.status).toBe(400);
	});

	it("registers, admits chat commands idempotently and immediately, serves ranges, and signs out server-side", async () => {
		await f.app.identity.setRegistrationOpen(f.admin.principal, true);
		const reg = await call("/auth/register", { method: "POST", body: JSON.stringify({ username: "gateuser" }) });
		expect(reg.status).toBe(201);
		const cookie = reg.headers.get("set-cookie")!.split(";")[0]!;
		const asCookie = { headers: { cookie } };
		const chat = (await (await call("/api/sessions", { method: "POST", body: JSON.stringify({ title: "t" }), ...asCookie })).json()) as { id: string };
		const t0 = Date.now();
		const body = JSON.stringify({ commandId: "gate-1", text: "hello" });
		const first = await call(`/api/sessions/${chat.id}/messages`, { method: "POST", body, ...asCookie });
		const second = await call(`/api/sessions/${chat.id}/messages`, { method: "POST", body, ...asCookie });
		expect([first.status, second.status]).toEqual([202, 200]);
		expect(Date.now() - t0).toBeLessThan(2000); // no runner, model or bus is running, and none is waited for
		const pending = (await (await call(`/api/sessions/${chat.id}/pending`, asCookie)).json()) as { commands: { commandId: string; inboxAccepted: boolean }[] };
		expect(pending.commands).toMatchObject([{ commandId: "gate-1", inboxAccepted: true }]);

		const upload = await call("/api/images", { method: "POST", body: png, headers: { "content-type": "image/png", cookie } });
		const { key } = (await upload.json()) as { key: string };
		const ranged = await call(`/api/images/${key}`, { headers: { range: "bytes=0-7", cookie } });
		expect(ranged.status).toBe(206);
		expect(ranged.headers.get("content-range")).toBe(`bytes 0-7/${png.length}`);
		expect((await call(`/api/images/${key}`)).status).toBe(404); // private, anonymous

		// A cookie request from another site is refused; the bearer form is not subject to that.
		expect((await call("/api/sessions", { method: "POST", body: "{}", headers: { cookie, origin: "https://evil.example" } })).status).toBe(403);
		expect((await call("/auth/sign-out", { method: "POST", ...asCookie })).status).toBe(200);
		expect((await call("/api/account", asCookie)).status).toBe(401); // the copied cookie is dead
	});

	it("keeps retained notes readable and memories working without enabling legacy writes or needing a computer", async () => {
		const token = await f.app.identity.createSession(u.account.ownerId);
		const note = await new LegacyNoteFixture(f.db, f.store).create(u.principal, "Retained note", "hi");
		const read = await call(`/api/notes/${note}`, { token });
		expect(read.status).toBe(200);
		expect(await read.json()).toMatchObject({ text: "hi" });
		for (const path of ["/api/notes", `/api/notes/${note}/edit`]) {
			const refused = await call(path, { method: "POST", token, body: JSON.stringify({ title: "n", find: "hi", replace: "lost" }) });
			expect(refused.status).toBe(410);
			expect(await refused.json()).toMatchObject({ error: "migration_needed" });
		}
		const live = await call("/api/notes/live", { token });
		expect(live.status).toBe(410);
		expect(await live.json()).toMatchObject({ error: "migration_needed" });
		expect((await f.app.noteExtraction.readLegacy(u.account.ownerId, note)).text).toBe("hi");
		expect((await call("/api/memory/log", { method: "POST", token, body: JSON.stringify({ title: "m", body: "b" }) })).status).toBe(201);
		// Dependent tools say what is missing; nothing else is affected.
		expect(() => f.app.relay.require(u.account.ownerId, "desktop_screenshot")).toThrowError(expect.objectContaining({ name: "CapabilityUnavailableError" }));
		const guest = await member(f.app, f.admin.principal, "guest1");
		await f.app.identity.setRole(f.admin.principal, guest.account.ownerId, "guest");
		await expect(f.app.relay.pair(guest.principal, "x", 2)).rejects.toMatchObject({ reason: "guest" }); // a guest cannot pair a computer
	});
});
