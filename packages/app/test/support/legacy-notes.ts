/** Test-only historical database fixtures. No legacy writer is shipped in the application. */
import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import type { Db } from "../../src/db.ts";
import type { Principal } from "@pim/contracts/identity";
import type { ObjectStore } from "@pim/contracts/platform";
import { NoteExtraction } from "../../src/migration/legacy-notes.ts";

export class LegacyNoteFixture {
	constructor(
		private db: Db,
		private store: ObjectStore,
	) {}
	async create(p: Principal, title: string, text: string) {
		const id = randomUUID();
		const doc = new Y.Doc();
		doc.getText("markdown").insert(0, text);
		try {
			await this.db.owner(p.ownerId, async (tx) => {
				await tx.query(
					"INSERT INTO pim_app.notes(owner_id,note_id,title,version,kept_version) VALUES($1,$2,$3,1,1)",
					[p.ownerId, id, title],
				);
				await tx.query(
					"INSERT INTO pim_app.note_updates(owner_id,note_id,seq,data,origin,fence) VALUES($1,$2,1,$3,'historical-fixture',1)",
					[p.ownerId, id, Buffer.from(Y.encodeStateAsUpdate(doc))],
				);
				await tx.query(
					"INSERT INTO pim_app.note_versions(owner_id,note_id,version,text,source) VALUES($1,$2,1,$3,'person')",
					[p.ownerId, id, text],
				);
			});
			return id;
		} finally {
			doc.destroy();
		}
	}
	async state(ownerId: string, id: string) {
		return {
			update: Buffer.from(
				(await new NoteExtraction(this.db, this.store).readLegacy(ownerId, id))
					.yjsBase64,
				"base64",
			),
		};
	}
	read(ownerId: string, id: string) {
		return new NoteExtraction(this.db, this.store).readLegacy(ownerId, id);
	}
	async type(ownerId: string, id: string, text: string) {
		const doc = new Y.Doc();
		try {
			Y.applyUpdate(doc, (await this.state(ownerId, id)).update);
			let update: Uint8Array | undefined;
			doc.on("update", u => { update = u; });
			doc.getText("markdown").insert(doc.getText("markdown").length, text);
			await this.applyLive(ownerId, id, "uncompacted-fixture", update!);
		} finally { doc.destroy(); }
	}
	async applyLive(
		ownerId: string,
		id: string,
		origin: string,
		update: Uint8Array,
	) {
		await this.db.owner(ownerId, async (tx) => {
			const n = (
				await tx.query(
					"SELECT version FROM pim_app.notes WHERE note_id=$1 FOR UPDATE",
					[id],
				)
			).rows[0];
			await tx.query(
				"INSERT INTO pim_app.note_updates(owner_id,note_id,seq,data,origin,fence) VALUES($1,$2,$3,$4,$5,1)",
				[ownerId, id, Number(n.version) + 1, Buffer.from(update), origin],
			);
			await tx.query(
				"UPDATE pim_app.notes SET version=version+1 WHERE note_id=$1",
				[id],
			);
		});
	}
	async change(
		p: Principal,
		id: string,
		args: { append?: string; content?: string },
		source = "agent",
		restoredFrom: number | null = null,
	) {
		const doc = new Y.Doc();
		Y.applyUpdate(doc, (await this.state(p.ownerId, id)).update);
		try {
			let update: Uint8Array | undefined;
			doc.on("update", (u) => {
				update = u;
			});
			doc.transact(() => {
				const text = doc.getText("markdown");
				if (args.content !== undefined) {
					text.delete(0, text.length);
					text.insert(0, args.content);
				} else if (args.append) text.insert(text.length, `\n${args.append}`);
			});
			if (update)
				await this.applyLive(p.ownerId, id, "historical-fixture", update);
			await this.db.owner(p.ownerId, async (tx) => {
				const n = (
					await tx.query(
						"SELECT kept_version FROM pim_app.notes WHERE note_id=$1 FOR UPDATE",
						[id],
					)
				).rows[0];
				const next = Number(n.kept_version) + 1;
				await tx.query(
					"INSERT INTO pim_app.note_versions(owner_id,note_id,version,text,source,restored_from) VALUES($1,$2,$3,$4,$5,$6)",
					[
						p.ownerId,
						id,
						next,
						doc.getText("markdown").toString(),
						source,
						restoredFrom,
					],
				);
				await tx.query(
					"UPDATE pim_app.notes SET kept_version=$2 WHERE note_id=$1",
					[id, next],
				);
			});
		} finally {
			doc.destroy();
		}
	}
	async restore(p: Principal, id: string, version: number) {
		const n = await this.read(p.ownerId, id);
		const old = n.history.find((v) => v.version === version);
		if (!old) throw new Error("No fixture version");
		await this.change(p, id, { content: old.text }, "restore", version);
	}
}
