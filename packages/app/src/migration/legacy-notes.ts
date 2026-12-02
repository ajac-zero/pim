import { createHash } from "node:crypto";
import * as Y from "yjs";
import type { ObjectStore } from "@pim/contracts/platform";
import type { Db } from "../db.ts";
import { ConflictError, NotFoundError } from "../errors.ts";

/** The operator supplies computer-only file access, never an object-store fallback. */
export interface NoteExtractionFiles {
	writeAbsent(path: string, bytes: Uint8Array): Promise<void>;
	read(path: string): Promise<Uint8Array>;
}

export type ExtractedNote = {
	format: 1;
	noteId: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	deletedAt: string | null;
	text: string;
	updateSequence: number;
	history: {
		version: number;
		text: string;
		source: string;
		restoredFrom: number | null;
		createdAt: string;
	}[];
	/** A complete merged Yjs state permits recovery even if no kept version contains the latest typing. */
	yjsBase64: string;
	/** Conservatively retain all the owner's attachments: arbitrary Markdown URLs cannot be safely inferred as complete references. */
	assets: {
		key: string;
		contentType: string;
		sha256: string;
		base64: string;
	}[];
};

const bytes = (text: string) => new TextEncoder().encode(text);
const hash = (body: Uint8Array) =>
	createHash("sha256").update(body).digest("hex");
const date = (value: Date | string) => new Date(value).toISOString();

/** Explicit operator cutover. It never drops source data, fetches external URLs, or resumes legacy writes after activation. */
export class NoteExtraction {
	constructor(
		private readonly db: Db,
		private readonly store: ObjectStore,
	) {}

	/** Read-only compatibility for old cards. Never compacts or creates a kept version. */
	async readLegacy(ownerId: string, noteId: string, version?: number) {
		return this.db.owner(ownerId, async (tx) => {
			const n = (
				await tx.query(
					"SELECT * FROM pim_app.notes WHERE note_id=$1 AND deleted_at IS NULL FOR UPDATE",
					[noteId],
				)
			).rows[0];
			if (!n) throw new NotFoundError("No such legacy note");
			const { text, yjsBase64 } = await this.loadDocument(tx, n);
			const history = (
				await tx.query(
					"SELECT version,text,source,restored_from,created_at FROM pim_app.note_versions WHERE note_id=$1 ORDER BY version DESC",
					[noteId],
				)
			).rows.map((r) => ({
				version: Number(r.version),
				text: r.text as string,
				source: r.source as string,
				restoredFrom: r.restored_from === null ? null : Number(r.restored_from),
				createdAt: r.created_at as Date,
			}));
			// A virtual read-only head exposes uncompacted typing without rewriting retained versions.
			const latest =
				history[0]?.text === text
					? history[0].version
					: Number(n.kept_version) + 1;
			if (history[0]?.version !== latest)
				history.unshift({
					version: latest,
					text,
					source: "person",
					restoredFrom: null,
					createdAt: n.created_at,
				});
			const selected =
				version === undefined
					? history[0]
					: history.find((v) => v.version === version);
			if (!selected) throw new NotFoundError("No such retained note version");
			return {
				...selected,
				title: n.title as string,
				latest,
				history,
				yjsBase64,
				readOnly: true,
				migrationNeeded: true,
			};
		});
	}

	/** The complete merged state is shared by read-only compatibility and verified export. */
	private async loadDocument(
		tx: import("../db.ts").Tx,
		n: Record<string, any>,
	) {
		const doc = new Y.Doc();
		try {
			if (Number(n.snapshot_seq) > 0 && !n.snapshot_key)
				throw new ConflictError(
					"Legacy note snapshot metadata is incomplete; recover the source before migration",
					"legacy_recovery_needed",
				);
			if (n.snapshot_key) {
				const snapshot = await this.store.get(n.snapshot_key);
				if (!snapshot)
					throw new ConflictError(
						`Missing retained note snapshot: ${n.snapshot_key}; recover the source before migration`,
						"legacy_recovery_needed",
					);
				Y.applyUpdate(doc, snapshot.body);
			}
			let expectedSequence = Number(n.snapshot_seq) + 1;
			for (const row of (
				await tx.query(
					"SELECT seq,data FROM pim_app.note_updates WHERE note_id=$1 AND seq>$2 ORDER BY seq",
					[n.note_id, n.snapshot_seq],
				)
			).rows) {
				if (Number(row.seq) !== expectedSequence++)
					throw new ConflictError(
						"Legacy note update log has a gap; recover the source before migration",
						"legacy_recovery_needed",
					);
				Y.applyUpdate(doc, row.data);
			}
			if (expectedSequence !== Number(n.version) + 1)
				throw new ConflictError(
					"Legacy note update log is incomplete; recover the source before migration",
					"legacy_recovery_needed",
				);
			return {
				text: doc.getText("markdown").toString(),
				yjsBase64: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"),
			};
		} finally {
			doc.destroy();
		}
	}

	/** Downloadable recovery archive, available without a computer or freezing the source. */
	async exportLegacy(ownerId: string, noteId: string) {
		return this.archive(ownerId, noteId, false);
	}

	/** Freeze under the very row lock legacy append/rename/delete take. A crash leaves a retryable, recoverable frozen note. */
	async freeze(ownerId: string, noteId: string): Promise<string> {
		const documentPath = `/workspace/notes/${encodeURIComponent(noteId)}/document.md`;
		await this.db.owner(ownerId, async (tx) => {
			if (
				!(
					await tx.query(
						"SELECT 1 FROM pim_app.notes WHERE note_id = $1 FOR UPDATE",
						[noteId],
					)
				).rowCount
			)
				throw new NotFoundError("No such note");
			await tx.query(
				"INSERT INTO pim_app.note_file_cutovers (owner_id, note_id, state, document_path) VALUES ($1, $2, 'frozen', $3) ON CONFLICT DO NOTHING",
				[ownerId, noteId, documentPath],
			);
		});
		return documentPath;
	}

	async archive(
		ownerId: string,
		noteId: string,
		requireFrozen = true,
		prepare?: (archive: ExtractedNote, tx: import("../db.ts").Tx) => Promise<void>,
	): Promise<ExtractedNote> {
		return this.db.owner(ownerId, async (tx) => {
			await tx.query(
				"SELECT 1 FROM pim_app.notes WHERE note_id = $1 FOR UPDATE",
				[noteId],
			);
			const n = (
				await tx.query(
					"SELECT n.* FROM pim_app.notes n WHERE n.note_id=$1 AND ($2::boolean=false OR EXISTS (SELECT 1 FROM pim_app.note_file_cutovers c WHERE c.owner_id=n.owner_id AND c.note_id=n.note_id))",
					[noteId, requireFrozen],
				)
			).rows[0];
			if (!n) {
				if (requireFrozen)
					throw new ConflictError(
						"Freeze the note before exporting",
						"note_not_frozen",
					);
				throw new NotFoundError("No such legacy note");
			}
			const { text, yjsBase64 } = await this.loadDocument(tx, n);
			const history = (
				await tx.query(
					"SELECT * FROM pim_app.note_versions WHERE note_id = $1 ORDER BY version",
					[noteId],
				)
			).rows.map((r) => ({
				version: Number(r.version),
				text: r.text as string,
				source: r.source as string,
				restoredFrom: r.restored_from === null ? null : Number(r.restored_from),
				createdAt: date(r.created_at),
			}));
			const assets: ExtractedNote["assets"] = [];
			for (const row of (
				await tx.query(
					"SELECT key, content_type, sha256 FROM pim_app.objects WHERE purpose IN ('image', 'media', 'file') ORDER BY key",
				)
			).rows) {
				const asset = await this.store.get(row.key);
				if (!asset) throw new Error(`Missing retained attachment: ${row.key}`);
				if (hash(asset.body) !== row.sha256)
					throw new Error(`Attachment checksum mismatch: ${row.key}`);
				assets.push({
					key: row.key,
					contentType: row.content_type,
					sha256: row.sha256,
					base64: Buffer.from(asset.body).toString("base64"),
				});
			}
			const updated = (
				await tx.query(
					"SELECT greatest($2::timestamptz, (SELECT max(at) FROM pim_app.note_updates WHERE note_id = $1), (SELECT max(created_at) FROM pim_app.note_versions WHERE note_id = $1)) AS at",
					[noteId, n.created_at],
				)
			).rows[0].at;
			const archive: ExtractedNote = {
				format: 1,
				noteId,
				title: n.title,
				createdAt: date(n.created_at),
				updatedAt: date(updated),
				deletedAt: n.deleted_at ? date(n.deleted_at) : null,
				text,
				updateSequence: Number(n.version),
				history,
				yjsBase64,
				assets,
			};
			await prepare?.(archive, tx);
			return archive;
		});
	}

	/** Import is additive and verified by reading every byte back from the computer. Existing differing files stop the cutover. */
	async importAndActivate(
		ownerId: string,
		noteId: string,
		appId: string,
		files: NoteExtractionFiles,
	): Promise<{ documentPath: string; archiveSha256: string }> {
		if (!appId.trim())
			throw new Error(
				"The Notes static app must be installed before activating a cutover",
			);
		const documentPath = `/workspace/notes/${encodeURIComponent(noteId)}/document.md`;
		let generation: string | undefined;
		let archiveSha256 = "";
		let outputs: [string, Uint8Array][] = [];
		await this.archive(ownerId, noteId, false, async (archive, tx) => {
			// Binary attachments live next to this manifest, avoiding a second base64 copy in one oversized file.
			const archiveBytes = bytes(
				JSON.stringify({
					...archive,
					assets: archive.assets.map(({ base64: _body, ...asset }) => ({
						...asset,
						path: `assets/${asset.sha256}`,
					})),
				}),
			);
			archiveSha256 = hash(archiveBytes);
			const root = documentPath.slice(0, documentPath.lastIndexOf("/"));
			let document = archive.text;
			for (const asset of archive.assets) {
				if (
					![
						"image/png",
						"image/jpeg",
						"image/gif",
						"image/webp",
						"image/avif",
					].includes(asset.contentType)
				)
					continue;
				const references = [`/api/images/${asset.key}`];
				if (asset.key.startsWith(`${ownerId}/`))
					references.push(`/api/images/${asset.key.slice(ownerId.length + 1)}`);
				for (const reference of references) {
					const escaped = reference.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
					// The app's asset root is separate from its document root. Inline images need no privileged document URL.
					document = document.replace(
						new RegExp(escaped + String.raw`(?=[\s)\]"'<>]|$)`, "g"),
						() => `data:${asset.contentType};base64,${asset.base64}`,
					);
				}
			}
			outputs = [
				[documentPath, bytes(document)],
				[`${root}/history.json`, bytes(JSON.stringify(archive.history))],
				[`${root}/backup.json`, archiveBytes],
			] as [string, Uint8Array][];
			for (const version of archive.history)
				outputs.push([
					`${root}/history/version-${version.version}.md`,
					bytes(version.text),
				]);
			for (const asset of archive.assets)
				outputs.push([
					`${root}/assets/${asset.sha256}`,
					Buffer.from(asset.base64, "base64"),
				]);
			for (const [path, body] of outputs) {
				if (body.byteLength > 524_288)
					throw new ConflictError(
						`Migration output ${path} is ${body.byteLength} bytes; the computer transport supports 524288 bytes per file. Download the recovery archive via /api/notes/${noteId}/export for safekeeping; retry cutover only after a transport supporting this output size is available. No files were staged and no new freeze was created.`,
						"migration_transport_limit",
					);
			}
			// The source row stays locked from snapshot through preflight and freeze.
			await tx.query(
				"INSERT INTO pim_app.note_file_cutovers (owner_id, note_id, state, document_path) VALUES ($1, $2, 'frozen', $3) ON CONFLICT DO NOTHING",
				[ownerId, noteId, documentPath],
			);
			generation = (await tx.query("SELECT generation FROM pim_app.note_file_cutovers WHERE note_id=$1", [noteId])).rows[0]?.generation;
		});
		if (!generation) throw new ConflictError("The cutover was aborted", "cutover_conflict");
		for (const [path, body] of outputs) {
			try {
				await files.writeAbsent(path, body);
			} catch (error) {
				// A previous interrupted import may already have written this exact file.
				if (hash(await files.read(path)) !== hash(body)) throw error;
			}
			if (hash(await files.read(path)) !== hash(body))
				throw new ConflictError(
					`Computer verification failed: ${path}`,
					"import_verification_failed",
				);
		}
		await this.db.owner(ownerId, async (tx) => {
			const row = (
				await tx.query(
					"SELECT * FROM pim_app.note_file_cutovers WHERE note_id = $1 FOR UPDATE",
					[noteId],
				)
			).rows[0];
			if (
				!row ||
				row.generation !== generation ||
				(row.state === "active" &&
					(row.app_id !== appId || row.archive_sha256 !== archiveSha256))
			)
				throw new ConflictError(
					"The note already has another cutover or this attempt was aborted",
					"cutover_conflict",
				);
			await tx.query(
				"UPDATE pim_app.note_file_cutovers SET state = 'active', app_id = $2, archive_sha256 = $3, activated_at = coalesce(activated_at, now()) WHERE note_id = $1",
				[noteId, appId, archiveSha256],
			);
		});
		return { documentPath, archiveSha256 };
	}

	async destination(
		ownerId: string,
		noteId: string,
	): Promise<{ documentPath: string; appId: string } | null> {
		return this.db.owner(ownerId, async (tx) => {
			const r = (
				await tx.query(
					"SELECT document_path, app_id FROM pim_app.note_file_cutovers WHERE note_id = $1 AND state = 'active'",
					[noteId],
				)
			).rows[0];
			return r ? { documentPath: r.document_path, appId: r.app_id } : null;
		});
	}

	/** Only a frozen, unactivated export can be abandoned. The operator must remove staged files before retrying another destination. */
	async abort(ownerId: string, noteId: string): Promise<void> {
		await this.db.owner(ownerId, async (tx) => {
			await tx.query(
				"SELECT 1 FROM pim_app.notes WHERE note_id = $1 FOR UPDATE",
				[noteId],
			);
			if (
				!(
					await tx.query(
						"DELETE FROM pim_app.note_file_cutovers WHERE note_id = $1 AND state = 'frozen'",
						[noteId],
					)
				).rowCount
			)
				throw new ConflictError(
					"Only an unactivated cutover can be aborted",
					"cutover_active",
				);
		});
	}
}
