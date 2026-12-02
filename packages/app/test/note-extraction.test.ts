import * as Y from "yjs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NoteExtraction } from "../src/migration/legacy-notes.ts";
import { LegacyNoteFixture } from "./support/legacy-notes.ts";
import { fixture } from "./support/fixture.ts";

let legacy: LegacyNoteFixture;
let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => { f = await fixture();
	legacy = new LegacyNoteFixture(f.db, f.store);
});
afterAll(async () => { await f?.close(); });

describe("Notes file cutover", () => {
	it("reads snapshots plus uncompacted updates without writing versions, and exports history as ordinary files", async () => {
		const p = f.admin.principal;
		const id = await legacy.create(p, "Snapshot", "before");
		const key = `${p.ownerId}/notes/${id}/1.snapshot`;
		await f.store.put(key, (await legacy.state(p.ownerId, id)).update, {
			contentType: "application/octet-stream",
		});
		await f.db.owner(p.ownerId, async (tx) => {
			await tx.query(
				"UPDATE pim_app.notes SET snapshot_key=$2,snapshot_seq=1 WHERE note_id=$1",
				[id, key],
			);
			await tx.query("DELETE FROM pim_app.note_updates WHERE note_id=$1", [id]);
		});
		const doc = new Y.Doc();
		Y.applyUpdate(doc, (await legacy.state(p.ownerId, id)).update);
		let update: Uint8Array | undefined;
		doc.on("update", (u) => {
			update = u;
		});
		doc.getText("markdown").insert(6, " latest");
		await legacy.applyLive(p.ownerId, id, "uncompacted", update!);
		doc.destroy();
		const extraction = new NoteExtraction(f.db, f.store);
		expect(await extraction.readLegacy(p.ownerId, id)).toMatchObject({
			text: "before latest",
			version: 2,
			readOnly: true,
		});
		expect(await extraction.readLegacy(p.ownerId, id, 1)).toMatchObject({
			text: "before",
			version: 1,
		});
		expect((await extraction.exportLegacy(p.ownerId, id)).text).toBe(
			"before latest",
		);
		expect(
			(
				await f.db.owner(p.ownerId, (tx) =>
					tx.query("SELECT kept_version FROM pim_app.notes WHERE note_id=$1", [
						id,
					]),
				)
			).rows[0].kept_version,
		).toBe(1);
		const staged = new Map<string, Uint8Array>();
		await extraction.importAndActivate(p.ownerId, id, "notes-v2", {
			writeAbsent: async (path, body) => {
				staged.set(path, body);
			},
			read: async (path) => staged.get(path)!,
		});
		expect(
			new TextDecoder().decode(
				staged.get(`/workspace/notes/${id}/history/version-1.md`),
			),
		).toBe("before");
		expect((await extraction.readLegacy(p.ownerId, id, 1)).text).toBe("before");
	});
	it("exports uncompacted typing and restore provenance, fences old writers, verifies import, and resolves old ids", async () => {
		const p = f.admin.principal;
		const note = await legacy.create(p, "Retained title", "first");
		await legacy.change(p, note, { append: "second" });
		await legacy.restore(p, note, 1);
		const live = new Y.Doc();
		Y.applyUpdate(live, (await legacy.state(p.ownerId, note)).update);
		let update: Uint8Array | undefined;
		live.on("update", (u: Uint8Array) => { update = u; });
		live.getText("markdown").insert(live.getText("markdown").length, " still typing");
		await legacy.applyLive(p.ownerId, note, "editor", update!);
		const extraction = new NoteExtraction(f.db, f.store);
		const path = await extraction.freeze(p.ownerId, note);
		await expect(
			legacy.applyLive(p.ownerId, note, "editor", update!),
		).rejects.toThrow(/frozen/);
		await expect(f.db.owner(p.ownerId, (tx) => tx.query("UPDATE pim_app.notes SET title = 'lost' WHERE note_id = $1", [note,
				]),
			),
		).rejects.toThrow(/frozen/);
		const archive = await extraction.archive(p.ownerId, note);
		expect(archive.text).toBe("first still typing");
		expect(archive.title).toBe("Retained title");
		expect(archive.history.at(-1)).toMatchObject({ text: "first", source: "restore", restoredFrom: 1,
		});
		const recovered = new Y.Doc();
		Y.applyUpdate(recovered, Buffer.from(archive.yjsBase64, "base64"));
		expect(recovered.getText("markdown").toString()).toBe(archive.text);
		const staged = new Map<string, Uint8Array>();
		const files = {
			writeAbsent: async (name: string, body: Uint8Array) => { if (staged.has(name)) throw new Error("exists"); staged.set(name, body); },
			read: async (name: string) => { const body = staged.get(name); if (!body) throw new Error("missing"); return body; },
		};
		await extraction.importAndActivate(p.ownerId, note, "notes-v2", files);
		expect(new TextDecoder().decode(staged.get(path))).toBe(archive.text);
		expect(await extraction.destination(p.ownerId, note)).toEqual({ documentPath: path, appId: "notes-v2",
		});
		await extraction.importAndActivate(p.ownerId, note, "notes-v2", files);
		await expect(extraction.abort(p.ownerId, note)).rejects.toMatchObject({ code: "cutover_active",
		});
		live.destroy(); recovered.destroy();
	});

	it("leaves a recoverable frozen source after a bad import and allows explicit abort", async () => {
		const p = f.admin.principal;
		const note = await legacy.create(p, "Recover", "safe");
		const extraction = new NoteExtraction(f.db, f.store);
		await expect(extraction.importAndActivate(p.ownerId, note, "notes-v2", { writeAbsent: async () => {}, read: async () => new Uint8Array(),
			}),
		).rejects.toMatchObject({ code: "import_verification_failed" });
		expect(await extraction.destination(p.ownerId, note)).toBeNull();
		expect((await extraction.archive(p.ownerId, note)).text).toBe("safe");
		await extraction.abort(p.ownerId, note);
		await legacy.change(p, note, { append: "resumed" });
		expect((await legacy.read(p.ownerId, note)).text).toBe("safe\nresumed");
	});

	it("rejects an import from an aborted generation even when the note was frozen again", async () => {
		const p = f.admin.principal;
		const note = await legacy.create(p, "Race", "before");
		const extraction = new NoteExtraction(f.db, f.store);
		let interrupted = false;
		const staged = new Map<string, Uint8Array>();
		await expect(extraction.importAndActivate(p.ownerId, note, "notes-v2", {
			writeAbsent: async (path, body) => {
				if (!interrupted) {
					interrupted = true;
					await extraction.abort(p.ownerId, note);
					await legacy.change(p, note, { append: "after" });
					await extraction.freeze(p.ownerId, note);
				}
				staged.set(path, body);
			},
			read: async (path) => staged.get(path)!,
		}),
		).rejects.toMatchObject({ code: "cutover_conflict" });
		expect(await extraction.destination(p.ownerId, note)).toBeNull();
		expect((await extraction.archive(p.ownerId, note)).text).toBe("before\nafter",
		);
	});

	it("omits referenced attachments from cutover while preserving original URLs and recovery export", async () => {
		const p = f.admin.principal;
		const attachmentBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
		]);
		const attachment = await f.app.objects.put(p, { bytes: attachmentBytes, contentType: "image/png", purpose: "image",
		});
		const text = `![attachment](/api/images/${attachment.key})`;
		const note = await legacy.create(p, "Attachment", text);
		const extraction = new NoteExtraction(f.db, f.store);
		const staged = new Map<string, Uint8Array>();
		const result = await extraction.importAndActivate(p.ownerId, note, "notes-v2", {
			writeAbsent: async (path, body) => { staged.set(path, body); }, read: async (path) => staged.get(path)!,
		},
		);
		const { documentPath } = result;
		expect(result).toMatchObject({ attachments: { status: "omitted", originals: "preserved", references: "unchanged" }, warning: expect.stringContaining("not migrated") });
		const backup = JSON.parse(new TextDecoder().decode(staged.get(documentPath.replace("document.md", "backup.json"))));
		expect(backup).toMatchObject({ text, assets: [], attachments: result.attachments, warning: result.warning });
		expect([...staged.keys()].some((name) => name.includes("/assets/"))).toBe(false);
		const archive = await extraction.exportLegacy(p.ownerId, note);
		const asset = archive.assets.find((a) => a.key === attachment.key)!;
		expect(new TextDecoder().decode(staged.get(documentPath))).toBe(text);
		expect(archive.text).toBe(text);
		expect([...Buffer.from(asset.base64, "base64")]).toEqual([...attachmentBytes]);
		expect([...(await f.store.get(attachment.key))!.body]).toEqual([...attachmentBytes]);
		expect((await f.db.owner(p.ownerId, (tx) => tx.query("SELECT key FROM pim_app.objects WHERE key=$1", [attachment.key]))).rows).toHaveLength(1);
	});

	it("refuses to export an incomplete update log", async () => {
		const p = f.admin.principal;
		const note = await legacy.create(
			p,
			"Damaged log",
			"never silently lose this",
		);
		const extraction = new NoteExtraction(f.db, f.store);
		await extraction.freeze(p.ownerId, note);
		await f.db.owner(p.ownerId, (tx) => tx.query("DELETE FROM pim_app.note_updates WHERE note_id = $1", [note]),
		);
		await expect(extraction.archive(p.ownerId, note)).rejects.toThrow(/incomplete/,
		);
		expect(await extraction.destination(p.ownerId, note)).toBeNull();
	});
});

it.each(["document", "history/archive", "backup"])("preflights oversized %s before freezing or staging", async (kind) => {
	const p = f.admin.principal;
	const extraction = new NoteExtraction(f.db, f.store);
	const text = kind === "document" ? "é".repeat(262_145) : "small";
	const note = await legacy.create(p, "Large output", text);
	if (kind === "backup") await legacy.change(p, note, { append: "b".repeat(280_000) });
	if (kind === "history/archive") {
		await legacy.change(p, note, { append: "x".repeat(280_000) });
		await legacy.change(p, note, { append: "y".repeat(100_000) });
	}
	let writes = 0;
	await expect(extraction.importAndActivate(p.ownerId, note, "notes-v2", {
		writeAbsent: async () => { writes++; }, read: async () => new Uint8Array(),
	})).rejects.toMatchObject({ code: "migration_transport_limit", message: expect.stringContaining(kind === "document" ? "document.md" : kind === "backup" ? "backup.json" : "history.json") });
	expect(writes).toBe(0);
	expect((await f.db.owner(p.ownerId, (tx) => tx.query("SELECT state FROM pim_app.note_file_cutovers WHERE note_id=$1", [note]))).rows).toEqual([]);
	await legacy.change(p, note, { append: "still writable" });
	expect((await extraction.exportLegacy(p.ownerId, note)).text).toContain("still writable");
});

it.each([false, true])("migrates text and recovery state without collecting oversized attachments (referenced: %s)", async (referenced) => {
	const p = f.admin.principal;
	const data = new Uint8Array(524_289);
	data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const attachment = await f.app.objects.put(p, { bytes: data, contentType: "image/png", purpose: "image" });
	const text = referenced ? `![image](/api/images/${attachment.key})` : "No attachment references";
	const note = await legacy.create(p, "Text only", text);
	await legacy.change(p, note, { append: "retained history" });
	await legacy.type(p.ownerId, note, " latest typing");
	const extraction = new NoteExtraction(f.db, f.store);
	const staged = new Map<string, Uint8Array>();
	const originalGet = f.store.get.bind(f.store);
	const get = vi.spyOn(f.store, "get").mockImplementation(async (key) => {
		if (key === attachment.key) throw new Error("Cutover must not read attachment objects");
		return originalGet(key);
	});
	try {
		const result = await extraction.importAndActivate(p.ownerId, note, "notes-v2", {
			writeAbsent: async (path, body) => { staged.set(path, body); }, read: async (path) => staged.get(path)!,
		});
		expect(get).not.toHaveBeenCalledWith(attachment.key);
		expect(result.attachments).toEqual({ status: "omitted", originals: "preserved", references: "unchanged" });
		const migrated = new TextDecoder().decode(staged.get(result.documentPath));
		expect(migrated).toBe(text + "\nretained history latest typing");
		const backup = JSON.parse(new TextDecoder().decode(staged.get(result.documentPath.replace("document.md", "backup.json"))));
		expect(backup).toMatchObject({ text: migrated, assets: [], attachments: result.attachments, warning: result.warning });
		expect(backup.history).toHaveLength(2);
		const doc = new Y.Doc();
		try {
			Y.applyUpdate(doc, Buffer.from(backup.yjsBase64, "base64"));
			expect(doc.getText("markdown").toString()).toBe(migrated);
		} finally { doc.destroy(); }
		expect([...staged.keys()].some((name) => name.includes("/assets/"))).toBe(false);
		expect(await extraction.destination(p.ownerId, note)).toEqual({ documentPath: result.documentPath, appId: "notes-v2" });
	} finally { get.mockRestore(); }
	const recovery = await extraction.exportLegacy(p.ownerId, note);
	expect(recovery.assets.find((asset) => asset.key === attachment.key)?.base64).toBe(Buffer.from(data).toString("base64"));
	expect((await f.store.get(attachment.key))?.body).toEqual(data);
	expect((await f.db.owner(p.ownerId, (tx) => tx.query("SELECT key FROM pim_app.objects WHERE key=$1", [attachment.key]))).rows).toHaveLength(1);
});
