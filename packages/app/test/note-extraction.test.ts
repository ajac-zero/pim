import * as Y from "yjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NoteExtraction } from "../src/note-extraction.ts";
import { fixture } from "./support/fixture.ts";

let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => { f = await fixture(); });
afterAll(async () => { await f?.close(); });

describe("Notes file cutover", () => {
	it("exports uncompacted typing and restore provenance, fences old writers, verifies import, and resolves old ids", async () => {
		const p = f.admin.principal;
		const note = await f.app.canvas.create(p, "Retained title", "first");
		await f.app.canvas.change(p, note, { append: "second" });
		await f.app.canvas.restore(p, note, 1);
		const live = new Y.Doc();
		Y.applyUpdate(live, (await f.app.canvas.state(p.ownerId, note)).update);
		let update: Uint8Array | undefined;
		live.on("update", (u: Uint8Array) => { update = u; });
		live.getText("markdown").insert(live.getText("markdown").length, " still typing");
		await f.app.canvas.applyLive(p.ownerId, note, "editor", update!);
		const extraction = new NoteExtraction(f.db, f.store);
		const path = await extraction.freeze(p.ownerId, note);
		await expect(f.app.canvas.applyLive(p.ownerId, note, "editor", update!)).rejects.toThrow(/frozen/);
		await expect(f.db.owner(p.ownerId, (tx) => tx.query("UPDATE pim_app.notes SET title = 'lost' WHERE note_id = $1", [note]))).rejects.toThrow(/frozen/);
		const archive = await extraction.archive(p.ownerId, note);
		expect(archive.text).toBe("first still typing");
		expect(archive.title).toBe("Retained title");
		expect(archive.history.at(-1)).toMatchObject({ text: "first", source: "restore", restoredFrom: 1 });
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
		expect(await extraction.destination(p.ownerId, note)).toEqual({ documentPath: path, appId: "notes-v2" });
		await extraction.importAndActivate(p.ownerId, note, "notes-v2", files);
		await expect(extraction.abort(p.ownerId, note)).rejects.toMatchObject({ code: "cutover_active" });
		live.destroy(); recovered.destroy();
	});

	it("leaves a recoverable frozen source after a bad import and allows explicit abort", async () => {
		const p = f.admin.principal;
		const note = await f.app.canvas.create(p, "Recover", "safe");
		const extraction = new NoteExtraction(f.db, f.store);
		await expect(extraction.importAndActivate(p.ownerId, note, "notes-v2", { writeAbsent: async () => {}, read: async () => new Uint8Array() })).rejects.toMatchObject({ code: "import_verification_failed" });
		expect(await extraction.destination(p.ownerId, note)).toBeNull();
		expect((await extraction.archive(p.ownerId, note)).text).toBe("safe");
		await extraction.abort(p.ownerId, note);
		await f.app.canvas.change(p, note, { append: "resumed" });
		expect((await f.app.canvas.read(p.ownerId, note)).text).toBe("safe\nresumed");
	});

	it("rejects an import from an aborted generation even when the note was frozen again", async () => {
		const p = f.admin.principal;
		const note = await f.app.canvas.create(p, "Race", "before");
		const extraction = new NoteExtraction(f.db, f.store);
		let interrupted = false;
		const staged = new Map<string, Uint8Array>();
		await expect(extraction.importAndActivate(p.ownerId, note, "notes-v2", {
			writeAbsent: async (path, body) => {
				if (!interrupted) {
					interrupted = true;
					await extraction.abort(p.ownerId, note);
					await f.app.canvas.change(p, note, { append: "after" });
					await extraction.freeze(p.ownerId, note);
				}
				staged.set(path, body);
			},
			read: async (path) => staged.get(path)!,
		})).rejects.toMatchObject({ code: "cutover_conflict" });
		expect(await extraction.destination(p.ownerId, note)).toBeNull();
		expect((await extraction.archive(p.ownerId, note)).text).toBe("before\nafter");
	});

	it("retains attachment bytes and original references while making the document use local assets", async () => {
		const p = f.admin.principal;
		const attachmentBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
		const attachment = await f.app.objects.put(p, { bytes: attachmentBytes, contentType: "image/png", purpose: "image" });
		const text = `![attachment](/api/images/${attachment.key})`;
		const note = await f.app.canvas.create(p, "Attachment", text);
		const extraction = new NoteExtraction(f.db, f.store);
		const staged = new Map<string, Uint8Array>();
		const { documentPath } = await extraction.importAndActivate(p.ownerId, note, "notes-v2", {
			writeAbsent: async (path, body) => { staged.set(path, body); }, read: async (path) => staged.get(path)!,
		});
		const archive = await extraction.archive(p.ownerId, note);
		const asset = archive.assets.find((a) => a.key === attachment.key)!;
		expect(new TextDecoder().decode(staged.get(documentPath))).toBe(`![attachment](data:${asset.contentType};base64,${asset.base64})`);
		expect(archive.text).toBe(text);
		expect([...staged.get(documentPath.replace("document.md", `assets/${asset.sha256}`))!]).toEqual([...attachmentBytes]);
	});

	it("refuses to export an incomplete update log", async () => {
		const p = f.admin.principal;
		const note = await f.app.canvas.create(p, "Damaged log", "never silently lose this");
		const extraction = new NoteExtraction(f.db, f.store);
		await extraction.freeze(p.ownerId, note);
		await f.db.owner(p.ownerId, (tx) => tx.query("DELETE FROM pim_app.note_updates WHERE note_id = $1", [note]));
		await expect(extraction.archive(p.ownerId, note)).rejects.toThrow(/incomplete/);
		expect(await extraction.destination(p.ownerId, note)).toBeNull();
	});
});
