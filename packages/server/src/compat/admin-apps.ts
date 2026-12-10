/**
 * The web app's `/api/artifacts*`, `/api/shared-artifacts*` and `/api/published-artifacts*`, over the application's apps (`pim_app.artifacts`,
 * `artifact_versions`, `published_artifacts`). What the web app calls an artifact V2 calls an app, and its `hosted` kind is V2's `backend`.
 * Reads go through row-level security as the caller; every write goes through the `Apps` service, so its checks stay the only ones.
 */
import { bytesOf, isBinary, sizeOfFile } from "@pim/app/app-files";
import type { App } from "@pim/app/app";
import type { Tx } from "@pim/app/db";
import { BadRequestError, ConflictError, GoneError, NotFoundError, RefusedError, PimError } from "@pim/app/errors";
import { route, type Reply, type Route } from "@pim/app/http";
import type { Principal } from "@pim/contracts/identity";
import { framePage } from "./app-frame.ts";
import { deleted, digestOf, textDigest, type Files, ms, ok, sizeOf, typeOf } from "./admin-util.ts";

const MAIN: Record<string, string[]> = { html: ["index.html"], jsx: ["App.jsx", "App.tsx"], svg: ["image.svg"], mermaid: ["diagram.mmd"], backend: ["pim.app.json"] };
const mainOf = (kind: string, files: Files) => (MAIN[kind] ?? []).find((m) => m in files) ?? Object.keys(files).sort()[0]!;
const kindOut = (kind: string) => (kind === "backend" ? "hosted" : kind);

const sourceOf = (message: string): { source: "agent" | "person" | "restore"; restoredFrom: number | null } => {
	const restored = /^Restored version (\d+)/.exec(message);
	return restored ? { source: "restore", restoredFrom: Number(restored[1]) } : { source: message === "person" ? "person" : "agent", restoredFrom: null };
};

type Latest = { id: string; owner_id: string; title: string; kind: string; latest_version: number; created_at: Date; updated_at: Date; access: string; circles: string[]; versions: number; files: Files };
const LATEST =
	"SELECT a.id, a.owner_id, a.title, a.kind, a.latest_version, a.created_at, a.updated_at, a.access, a.circles, (SELECT count(*)::int FROM pim_app.artifact_versions c WHERE c.owner_id = a.owner_id AND c.artifact_id = a.id) AS versions, v.files FROM pim_app.artifacts a JOIN pim_app.artifact_versions v ON v.owner_id = a.owner_id AND v.artifact_id = a.id AND v.version = a.latest_version";

/** An app as its latest version (`Artifact`). */
const artifactOf = (r: Latest) => ({ id: r.id, title: r.title, kind: kindOut(r.kind), session: null, version: r.latest_version, versions: r.versions, size: sizeOf(r.files), files: Object.keys(r.files).length, sha256: digestOf(r.files), createdAt: ms(r.created_at), updatedAt: ms(r.updated_at) });

/** Read-only old-card compatibility. Legacy Yjs decoding lives only in the migration reader. */
const NOTE = "SELECT n.note_id, n.title, n.created_at, COALESCE((SELECT max(u.at) FROM pim_app.note_updates u WHERE u.owner_id = n.owner_id AND u.note_id = n.note_id), n.created_at) AS updated_at, (SELECT count(*)::int FROM pim_app.note_versions v WHERE v.owner_id = n.owner_id AND v.note_id = n.note_id) AS versions FROM pim_app.notes n WHERE n.owner_id = $1 AND n.deleted_at IS NULL";

type NoteRow = { note_id: string; title: string; created_at: Date; updated_at: Date; versions: number };

async function noteAs(app: App, p: Principal, row: NoteRow) {
	const computerApp = await app.noteExtraction.destination(p.ownerId, row.note_id);
	const { text, version } = await app.noteExtraction.readLegacy(p.ownerId, row.note_id);
	const size = Buffer.byteLength(text);
	const sha256 = textDigest(text);
	return { text, size, sha256, artifact: { id: row.note_id, title: row.title, kind: "markdown", readOnly: true, migrationNeeded: !computerApp, session: null, version, versions: Math.max(1, row.versions), size, files: 1, sha256, createdAt: ms(row.created_at), updatedAt: ms(row.updated_at), ...(computerApp ? { computerApp: { ...computerApp, link: `/computer-apps/${computerApp.appId}?document=${encodeURIComponent(computerApp.documentPath)}` } } : {}) } };
}

async function noteOf(app: App, p: Principal, id: string) {
	const row = (await app.db.owner(p.ownerId, async (tx) => (await tx.query(`${NOTE} AND n.note_id = $2`, [p.ownerId, id])).rows[0])) as NoteRow | undefined;
	return row ? noteAs(app, p, row) : null;
}

/** All the caller's notes, as the markdown apps the web app lists. */
async function notesOf(app: App, p: Principal) {
	const rows = (await app.db.owner(p.ownerId, async (tx) => (await tx.query(`${NOTE} ORDER BY updated_at DESC`, [p.ownerId])).rows)) as NoteRow[];
	return Promise.all(rows.map((row) => noteAs(app, p, row).then((n) => n.artifact, (error: unknown) => ({ id: row.note_id, title: row.title, kind: "markdown", readOnly: true, migrationNeeded: true, migrationError: error instanceof Error ? error.message : "Legacy source recovery required", session: null, version: Math.max(1, row.versions), versions: row.versions, size: 0, files: 1, sha256: textDigest(""), createdAt: ms(row.created_at), updatedAt: ms(row.updated_at) }))));
}

export const readable = (app: App, p: Principal) => app.identity.authz.enforce(p, "api:read");

/** One of the caller's own apps, as its latest version. */
async function ownLatest(tx: Tx, ownerId: string, id: string): Promise<Latest> {
	const r = (await tx.query(`${LATEST} WHERE a.owner_id = $1 AND a.id = $2`, [ownerId, id])).rows[0];
	if (!r) throw new NotFoundError("No such app");
	return r;
}

const latestOf = (app: App, p: Principal, id: string) => app.db.owner(p.ownerId, (tx) => ownLatest(tx, p.ownerId, id));

async function detail(app: App, p: Principal, id: string) {
	await readable(app, p);
	return app.db.owner(p.ownerId, async (tx) => {
		const r = await ownLatest(tx, p.ownerId, id);
		const history = (await tx.query("SELECT version, files, message, created_at FROM pim_app.artifact_versions WHERE owner_id = $1 AND artifact_id = $2 ORDER BY version DESC", [p.ownerId, id])).rows;
		return { ...artifactOf(r), circles: r.circles, history: history.map((h) => ({ version: h.version as number, sha256: digestOf(h.files), size: sizeOf(h.files), ...sourceOf(h.message), createdAt: ms(h.created_at) })) };
	});
}

type Version = { version: number; files: Files; message: string; created_at: Date };

/** One version of an app, with the text of one of its files (`ArtifactVersion`). */
function versionOf(head: { id: string; title: string; kind: string; latest: number }, v: Version, path: string | undefined) {
	const chosen = path ?? mainOf(head.kind, v.files);
	if (!(chosen in v.files)) throw new NotFoundError(`Version ${v.version} has no file ${chosen}`);
	return {
		id: head.id, title: head.title, kind: kindOut(head.kind), latest: head.latest, version: v.version, sha256: digestOf(v.files), size: sizeOf(v.files), ...sourceOf(v.message), createdAt: ms(v.created_at),
		files: Object.entries(v.files).sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, c]) => ({ path: p, sha256: digestOf({ [p]: c }), size: sizeOfFile(c), type: typeOf(p) })),
		// Only text is sent as content: a file that is not text, the file's download has.
		path: chosen, content: isBinary(v.files[chosen]!) ? null : v.files[chosen]!,
	};
}

export async function ownVersion(tx: Tx, ownerId: string, id: string, version: number) {
	const head = (await tx.query("SELECT id, title, kind, latest_version FROM pim_app.artifacts WHERE owner_id = $1 AND id = $2", [ownerId, id])).rows[0];
	if (!head) throw new NotFoundError("No such app");
	const v = (await tx.query("SELECT version, files, message, created_at FROM pim_app.artifact_versions WHERE owner_id = $1 AND artifact_id = $2 AND version = $3", [ownerId, id, version])).rows[0] as Version | undefined;
	if (!v) throw new NotFoundError("No such version");
	return { head: { id: head.id as string, title: head.title as string, kind: head.kind as string, latest: head.latest_version as number }, v };
}

export const num = (s: string | undefined) => (Number.isInteger(Number(s)) ? Number(s) : Number.NaN);

function downloadReply(files: Files, path: string | undefined): Reply {
	const chosen = path ?? "";
	if (!(chosen in files)) throw new NotFoundError(`No file ${chosen}`);
	const name = chosen.split("/").pop()!.replace(/[^\w.-]/g, "_");
	const binary = isBinary(files[chosen]!);
	return { status: 200, headers: { "content-type": binary ? "application/octet-stream" : `${typeOf(chosen)}; charset=utf-8`, "content-disposition": `attachment; filename="${name}"`, "x-content-type-options": "nosniff", "cache-control": "no-store" }, raw: binary ? bytesOf(files[chosen]!) : files[chosen]! };
}

// ---- someone else's: shared with a circle you are in, or published to everyone ----

/** The latest version of an app a circle shares with the caller, by its host's username; row-level security decides whether they may see it. */
export async function sharedLatest(app: App, p: Principal, host: string, id: string) {
	await readable(app, p);
	if ((await app.identity.authz.account(p.ownerId))?.role === "guest") throw new RefusedError("Guests cannot open shared apps.", "guest");
	const owner = (await app.db.anonymous(async (tx) => (await tx.query("SELECT owner_id FROM pim_app.accounts WHERE username = $1 AND status = 'active'", [host.toLowerCase()])).rows[0]))?.owner_id as string | undefined;
	if (!owner) throw new NotFoundError();
	const r = await app.db.owner(p.ownerId, async (tx) => (await tx.query(`${LATEST} WHERE a.owner_id = $1 AND a.id = $2`, [owner, id])).rows[0] as Latest | undefined);
	if (!r) throw new NotFoundError();
	return r;
}

const sharedOf = (host: string, r: Latest) => {
	const { session: _session, ...artifact } = artifactOf(r);
	return { ...artifact, host, address: null };
};

type Published = { public_id: string; owner_id: string; artifact_id: string; version: number; published_at: Date; uses: number; public: boolean; username: string; status: string; display_name: string | null };

/** The pinned copy a published app is: its row, then its author's version of it, read as the author as the published address does. */
export async function publishedCopy(app: App, publicId: string) {
	const pub = (await app.db.lookup(publicId, async (tx) => (await tx.query("SELECT p.public_id, p.owner_id, p.artifact_id, p.version, p.published_at, p.uses, p.public, a.username, a.status, pr.display_name FROM pim_app.published_artifacts p JOIN pim_app.accounts a ON a.owner_id = p.owner_id LEFT JOIN pim_app.profiles pr ON pr.owner_id = p.owner_id AND pr.published WHERE p.public_id = $1 AND p.unpublished_at IS NULL", [publicId])).rows[0])) as Published | undefined;
	if (!pub) throw new NotFoundError();
	if (pub.status === "deleting" || pub.status === "deleted") throw new GoneError("The author of this has deleted their account");
	const found = await app.db.owner(pub.owner_id, async (tx) => {
		const head = (await tx.query("SELECT title, kind FROM pim_app.artifacts WHERE owner_id = $1 AND id = $2", [pub.owner_id, pub.artifact_id])).rows[0];
		const v = (await tx.query("SELECT version, files, message, created_at FROM pim_app.artifact_versions WHERE owner_id = $1 AND artifact_id = $2 AND version = $3", [pub.owner_id, pub.artifact_id, pub.version])).rows[0] as Version | undefined;
		return head && v ? { head, v } : null;
	});
	if (!found) throw new NotFoundError();
	return { pub, title: found.head.title as string, kind: found.head.kind as string, v: found.v };
}

const publishedOf = (c: Awaited<ReturnType<typeof publishedCopy>>) => ({ id: c.pub.public_id, author: c.pub.username, authorName: c.pub.display_name, artifactId: c.pub.artifact_id, version: c.pub.version, title: c.title, kind: kindOut(c.kind), sha256: digestOf(c.v.files), size: sizeOf(c.v.files), publishedAt: ms(c.pub.published_at), uses: c.pub.uses, public: c.pub.public });

const legacyReadOnly = () => new PimError(410, "migration_needed", "This legacy note is read-only. Export or migrate it to computer files to continue editing.");

export function artifactRoutes(): Route[] {
	const publication = async (app: App, p: Principal, origin: string, id: string) => {
		const row = await app.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT public_id FROM pim_app.published_artifacts WHERE owner_id = $1 AND artifact_id = $2 AND unpublished_at IS NULL", [p.ownerId, id])).rows[0]);
		if (!row) return null;
		const copy = await publishedCopy(app, row.public_id);
		return { ...publishedOf(copy), linkable: copy.kind !== "backend", link: copy.pub.public ? `${origin}/p/${row.public_id}` : null };
	};

	return [
		route("GET", "/api/notes/:id/export", async ({ app, principal, params }) => {
			const p = await principal(); await readable(app, p);
			const archive = await app.noteExtraction.exportLegacy(p.ownerId, params[0]!);
			return { status: 200, raw: JSON.stringify(archive), headers: { "content-type": "application/json; charset=utf-8", "content-disposition": "attachment; filename=legacy-note-backup.json", "cache-control": "no-store", "x-content-type-options": "nosniff" } };
		}),
		// Explicit person action: stage and verify files before switching old note links.
		route("POST", "/api/notes/:id/file-cutover", async ({ app, principal, params, json }) => {
			const p = await principal();
			if (p.kind !== "user") throw new RefusedError("Only the signed-in person can migrate their notes", "person_required");
			await app.identity.authz.enforce(p, "api:write");
			const body = await json();
			if (body.confirm !== true || typeof body.appId !== "string") throw new BadRequestError("Send confirm: true and the installed Notes appId to freeze and migrate this note");
			const target = await app.computerApps.get(p, body.appId);
			if (target.documentRoot !== "/workspace/notes") throw new BadRequestError("Open the installed Notes app with document root /workspace/notes first");
			const noteId = params[0]!;
			if (!/^[A-Za-z0-9_-]+$/.test(noteId)) throw new BadRequestError("Invalid legacy note id");
			const root = "/workspace";
			const prefix = `notes/${encodeURIComponent(noteId)}/`;
			const relative = (path: string) => {
				const value = path.slice(root.length + 1);
				if (!path.startsWith(root + "/") || !value.startsWith(prefix) || value.includes("..")) throw new BadRequestError("Migration path escaped its note directory");
				return value;
			};
			const result = await app.noteExtraction.importAndActivate(p.ownerId, noteId, target.id, {
				writeAbsent: async (path, bytes) => {
					const name = relative(path);
					await app.relay.call(p, "files", "static_mkdir", { root, path: name.slice(0, name.lastIndexOf("/")) });
					await app.relay.call(p, "files", "static_write", { root, path: name, data: Buffer.from(bytes).toString("base64"), expectedRevision: "absent" });
				},
				read: async (path) => Buffer.from((await app.relay.call<{ data: string }>(p, "files", "static_read", { root, path: relative(path) })).data, "base64"),
			});
			return ok({ ...result, appId: target.id, link: `${target.link}?document=${encodeURIComponent(result.documentPath)}` });
		}),
		route("POST", "/api/notes/:id/file-cutover/abort", async ({ app, principal, params }) => {
			const p = await principal();
			if (p.kind !== "user") throw new RefusedError("Only the signed-in person can abort a migration", "person_required");
			await app.identity.authz.enforce(p, "api:write");
			await app.noteExtraction.abort(p.ownerId, params[0]!);
			return ok({ aborted: true, stagedFilesRetained: true });
		}),
		// ---- your own ----
		route("GET", "/api/artifacts", async ({ app, principal }) => {
			const p = await principal();
			await readable(app, p);
			return app.db.owner(p.ownerId, async (tx) => {
				const rows = (await tx.query(`${LATEST} WHERE a.owner_id = $1 ORDER BY a.updated_at DESC`, [p.ownerId])).rows as Latest[];
				const stored = (await tx.query("SELECT files FROM pim_app.artifact_versions WHERE owner_id = $1", [p.ownerId])).rows;
				return { rows, stored };
			}).then(async ({ rows, stored }) => {
				const notes = await notesOf(app, p);
				const artifacts = [...rows.map(artifactOf), ...notes].sort((x, y) => (y.updatedAt ?? 0) - (x.updatedAt ?? 0));
				return ok({ artifacts, bytes: stored.reduce((n, r) => n + sizeOf(r.files), 0) + notes.reduce((n, x) => n + x.size, 0) });
			});
		}),
		route("GET", "/api/artifacts/:id", async ({ app, principal, params }) => {
			const p = await principal();
			await readable(app, p);
			const note = await noteOf(app, p, params[0]!);
			if (!note) return ok(await detail(app, p, params[0]!));
			const history = (await app.noteExtraction.readLegacy(p.ownerId, params[0]!)).history.map((v) => ({ version: v.version, sha256: textDigest(v.text), size: Buffer.byteLength(v.text), source: v.source, restoredFrom: v.restoredFrom, createdAt: ms(v.createdAt) }));
			return ok({ ...note.artifact, versions: history.length, circles: [], history });
		}),
		route("PUT", "/api/artifacts/:id", async ({ app, principal, params, json }) => {
			const p = await principal();
			const b = await json();
			if (typeof b.title !== "string") throw new BadRequestError("title is required");
			if (await noteOf(app, p, params[0]!)) {
				throw legacyReadOnly();
			}
			await app.apps.update(p, params[0]!, { baseVersion: (await latestOf(app, p, params[0]!)).latest_version, title: b.title });
			return ok(artifactOf(await latestOf(app, p, params[0]!)));
		}),
		route("DELETE", "/api/artifacts/:id", async ({ app, principal, params }) => {
			const p = await principal();
			if (await noteOf(app, p, params[0]!)) {
				throw legacyReadOnly();
			}
			await app.apps.remove(p, params[0]!);
			return deleted();
		}),
		route("GET", "/api/artifacts/:id/versions/:version", async ({ app, principal, params, url }) => {
			const p = await principal();
			await readable(app, p);
			const note = await noteOf(app, p, params[0]!);
			if (note) {
				const { id, title, version: latest } = note.artifact;
				const kept = await app.noteExtraction.readLegacy(p.ownerId, id, num(params[1]));
				const body = kept.text;
				const sha256 = textDigest(body);
				const size = Buffer.byteLength(body);
				return ok({ id, title, kind: "markdown", readOnly: true, migrationNeeded: !note.artifact.computerApp, latest, version: kept.version, sha256, size, source: kept.source, restoredFrom: kept.restoredFrom, createdAt: ms(kept.createdAt), files: [{ path: "README.md", sha256, size, type: "text/markdown" }], path: "README.md", content: body });
			}
			const { head, v } = await app.db.owner(p.ownerId, (tx) => ownVersion(tx, p.ownerId, params[0]!, num(params[1])));
			return ok(versionOf(head, v, url.searchParams.get("path") ?? undefined));
		}),
		route("GET", "/api/artifacts/:id/versions/:version/frame", async ({ app, principal, params, origin, url }) => {
			const p = await principal();
			await readable(app, p);
			if (await noteOf(app, p, params[0]!)) {
				const version = await app.noteExtraction.readLegacy(p.ownerId, params[0]!, num(params[1]));
				return { status: 200, raw: version.text, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" } };
			}
			const { head, v } = await app.db.owner(p.ownerId, (tx) => ownVersion(tx, p.ownerId, params[0]!, num(params[1])));
			// An app with a backend loads from the address that reaches its backend, whichever version is asked for: the one running.
			if (head.kind === "backend") {
				if ((await app.apps.backendOf(p, head.id)).version === null) throw new ConflictError("This app's backend hasn't been run yet. Deploy it, and it opens here.", "not_running");
				return { status: 302, headers: { location: (await app.apps.openHosted(p, head.id)).path, "cache-control": "no-store, private" } };
			}
			return framePage(head.kind, v.files, origin, { thumbnail: url.searchParams.has("thumbnail") });
		}),
		route("GET", "/api/artifacts/:id/versions/:version/download", async ({ app, principal, params, url }) => {
			const p = await principal();
			await readable(app, p);
			if (await noteOf(app, p, params[0]!)) {
				const version = await app.noteExtraction.readLegacy(p.ownerId, params[0]!, num(params[1]));
				return { status: 200, raw: version.text, headers: { "content-type": "text/markdown; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store", "content-disposition": `attachment; filename="note-version-${version.version}.md"` } };
			}
			const { v } = await app.db.owner(p.ownerId, (tx) => ownVersion(tx, p.ownerId, params[0]!, num(params[1])));
			return downloadReply(v.files, url.searchParams.get("path") ?? undefined);
		}),
		// A person's edit of one file, as a new version over the one they were looking at.
		route("POST", "/api/artifacts/:id/versions", async ({ app, principal, params, json }) => {
			const p = await principal();
			const b = await json();
			if (await noteOf(app, p, params[0]!)) throw legacyReadOnly();
			if (typeof b.content !== "string" || typeof b.baseVersion !== "number") throw new BadRequestError("baseVersion and content are required");
			const cur = await latestOf(app, p, params[0]!);
			const path = typeof b.path === "string" && b.path ? b.path : mainOf(cur.kind, cur.files);
			const saved = await app.apps.update(p, params[0]!, { baseVersion: b.baseVersion, files: { [path]: b.content }, message: "person" });
			return ok({ ...artifactOf(await latestOf(app, p, params[0]!)), saved: saved.version, changed: saved.changed });
		}),
		route("POST", "/api/artifacts/:id/restore", async ({ app, principal, params, json }) => {
			const p = await principal();
			const b = await json();
			const note = await noteOf(app, p, params[0]!);
			if (note) {
				throw legacyReadOnly();
			}
			const latest = (await latestOf(app, p, params[0]!)).latest_version;
			if (typeof b.baseVersion === "number" && b.baseVersion !== latest) throw new ConflictError(`The app is at version ${latest}, you changed version ${b.baseVersion}; read it again`, "version_conflict");
			await app.apps.restore(p, params[0]!, Number(b.version));
			return ok({ ...artifactOf(await latestOf(app, p, params[0]!)), restored: Number(b.version) });
		}),
		route("PUT", "/api/artifacts/:id/circles", async ({ app, principal, params, json }) => {
			const p = await principal();
			const circles = (await json()).circles;
			if (!Array.isArray(circles) || circles.some((c) => typeof c !== "string")) throw new BadRequestError("circles is a list of circle ids");
			await app.apps.setAccess(p, params[0]!, circles.length ? "circles" : "owner", circles);
			return ok(await detail(app, p, params[0]!));
		}),
		// Publishing pins a version in the gallery of everyone signed in; `public: true` also opens it at /p/pa_… to anyone with the link. Publishing again keeps the id.
		route("GET", "/api/artifacts/:id/publish", async ({ app, principal, params, origin }) => {
			const p = await principal();
			await readable(app, p);
			const found = await publication(app, p, origin, params[0]!);
			if (!found) throw new NotFoundError("Not published");
			return ok(found);
		}),
		route("POST", "/api/artifacts/:id/publish", async ({ app, principal, params, origin, json }) => {
			const p = await principal();
			const b = await json();
			if (b.public !== undefined && typeof b.public !== "boolean") throw new BadRequestError("public must be true or false");
			await app.apps.publish(p, params[0]!, b.public === undefined ? {} : { public: b.public });
			return ok(await publication(app, p, origin, params[0]!), 201);
		}),
		route("DELETE", "/api/artifacts/:id/publish", async ({ app, principal, params }) => (await app.apps.unpublish(await principal(), params[0]!), deleted())),

		// The backend of an app that has one: how it is doing on the person's computer (bound to the Outpost where it was deployed), what it printed, and the person's own choice to stop it or run a version.
		route("GET", "/api/artifacts/:id/backend", async ({ app, principal, params, appsOrigin }) => {
			const p = await principal();
			await readable(app, p);
			const info = await app.apps.backendOf(p, params[0]!);
			const base = appsOrigin ? new URL(appsOrigin) : null;
			const target = info.computerId ? { computerId: info.computerId } : undefined;
			const computerState = info.computerId
				? (await app.relay.acquireTarget(p, { computerId: info.computerId }, "app_status").then(() => "online" as const, () => "offline" as const))
				: (await app.relay.status(p)).state;
			return ok({
				version: info.version,
				status: info.version === null ? null : await app.relay.appStatus(p.ownerId, params[0]!, target),
				computer: computerState,
				computerId: info.computerId,
				access: info.access,
				// Where the app is at an address of its own, when this Pim has one for apps.
				address: base && info.label ? `${base.protocol}//${info.label}.${base.host}/` : null,
			});
		}),
		route("GET", "/api/artifacts/:id/backend/logs", async ({ app, principal, params }) => {
			const p = await principal();
			await readable(app, p);
			const info = await app.apps.backendOf(p, params[0]!);
			const target = info.computerId ? { computerId: info.computerId } : undefined;
			// A backend that has never run has printed nothing.
			const { text } = await app.relay.appLogs(p, params[0]!, 16_000, target).catch((error: { remote?: { code?: string } }) => (error.remote?.code === "ENOENT" ? { text: "" } : Promise.reject(error)));
			return ok({ text });
		}),
		route("POST", "/api/artifacts/:id/backend/stop", async ({ app, principal, params }) => {
			const p = await principal();
			const info = await app.apps.backendOf(p, params[0]!);
			const target = info.computerId ? { computerId: info.computerId } : undefined;
			await app.relay.stopApp(p, params[0]!, target);
			return ok({ stopped: true });
		}),
		route("POST", "/api/artifacts/:id/backend/run", async ({ app, principal, params, json }) => {
			const p = await principal();
			// Running a version starts its program on the computer: only the person, in their browser, chooses that without an approval.
			if (p.kind !== "user") throw new RefusedError("Only the person, signed in to Pim in their browser, can run an app's backend", "session-only");
			const body = await json();
			const wanted = Number(body.version);
			if (!Number.isInteger(wanted)) throw new BadRequestError("version must be the version to run");
			const run = await app.apps.backendToRun(p, params[0]!, wanted);
			const existing = await app.apps.backendOf(p, params[0]!);
			const requestedOutpost = typeof body.outpost === "string" && body.outpost.trim() ? body.outpost.trim() : typeof body.computerId === "string" && body.computerId.trim() ? body.computerId.trim() : null;
			const target = requestedOutpost
				? { computerId: (await app.relay.resolveOutpost(p, requestedOutpost, "app_deploy")).outpostId }
				: existing.computerId
					? { computerId: existing.computerId }
					: undefined;
			const link = target ? await app.relay.acquireTarget(p, target, "app_deploy") : await app.relay.acquire(p.ownerId, "app_deploy");
			await app.relay.deployApp(p, run, link.computerId ? { computerId: link.computerId } : target);
			await app.apps.backendRan(p, run.id, run.version, run.manifest.access, link.computerId ?? target?.computerId ?? null);
			return ok({ running: run.version });
		}),

		// ---- shared with you ----
		route("GET", "/api/shared-artifacts", async ({ app, principal }) => {
			const p = await principal();
			await readable(app, p);
			if ((await app.identity.authz.account(p.ownerId))?.role === "guest") return ok({ artifacts: [] });
			return app.db.owner(p.ownerId, async (tx) => {
				const rows = (await tx.query(`SELECT l.*, ac.username FROM (${LATEST} WHERE a.owner_id <> $1) l JOIN pim_app.accounts ac ON ac.owner_id = l.owner_id WHERE ac.status = 'active' ORDER BY l.updated_at DESC LIMIT 200`, [p.ownerId])).rows;
				return ok({ artifacts: rows.map((r) => sharedOf(r.username, r)) });
			});
		}),
		route("GET", "/api/shared-artifacts/:host/:id", async ({ app, principal, params }) => ok(sharedOf(params[0]!, await sharedLatest(app, await principal(), params[0]!, params[1]!)))),
		route("GET", "/api/shared-artifacts/:host/:id/versions/:version", async ({ app, principal, params, url }) => {
			const r = await sharedLatest(app, await principal(), params[0]!, params[1]!);
			if (num(params[2]) !== r.latest_version) throw new NotFoundError("No such version");
			return ok(versionOf({ id: r.id, title: r.title, kind: r.kind, latest: r.latest_version }, { version: r.latest_version, files: r.files, message: "", created_at: r.updated_at }, url.searchParams.get("path") ?? undefined));
		}),
		route("GET", "/api/shared-artifacts/:host/:id/versions/:version/frame", async ({ app, principal, params, origin, url }) => {
			const r = await sharedLatest(app, await principal(), params[0]!, params[1]!);
			if (num(params[2]) !== r.latest_version) throw new NotFoundError("No such version");
			return framePage(r.kind, r.files, origin, { thumbnail: url.searchParams.has("thumbnail") });
		}),
		route("GET", "/api/shared-artifacts/:host/:id/versions/:version/download", async ({ app, principal, params, url }) => {
			const r = await sharedLatest(app, await principal(), params[0]!, params[1]!);
			return downloadReply(r.files, url.searchParams.get("path") ?? undefined);
		}),

		// ---- published for everyone ----
		route("GET", "/api/published-artifacts", async ({ app, principal, url }) => {
			const p = await principal();
			await readable(app, p);
			const q = (url.searchParams.get("q") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
			const rows = await app.db.anonymous(async (tx) => (await tx.query("SELECT p.public_id FROM pim_app.published_artifacts p JOIN pim_app.accounts a ON a.owner_id = p.owner_id WHERE p.unpublished_at IS NULL AND a.status NOT IN ('deleting', 'deleted') ORDER BY p.published_at DESC LIMIT 100")).rows);
			const copies = (await Promise.all(rows.map((r) => publishedCopy(app, r.public_id).catch(() => null)))).filter((c) => c !== null);
			return ok({ artifacts: copies.filter((c) => q.every((w) => `${c.title} ${c.pub.username}`.toLowerCase().includes(w))).map(publishedOf) });
		}),
		route("GET", "/api/published-artifacts/:id", async ({ app, principal, params }) => (await readable(app, await principal()), ok(publishedOf(await publishedCopy(app, params[0]!))))),
		route("GET", "/api/published-artifacts/:id/versions/:version", async ({ app, principal, params, url }) => {
			await readable(app, await principal());
			const c = await publishedCopy(app, params[0]!);
			return ok(versionOf({ id: c.pub.public_id, title: c.title, kind: c.kind, latest: c.v.version }, c.v, url.searchParams.get("path") ?? undefined));
		}),
		route("GET", "/api/published-artifacts/:id/versions/:version/frame", async ({ app, principal, params, origin, url }) => {
			await readable(app, await principal());
			const c = await publishedCopy(app, params[0]!);
			return framePage(c.kind, c.v.files, origin, { thumbnail: url.searchParams.has("thumbnail") });
		}),
		route("GET", "/api/published-artifacts/:id/versions/:version/download", async ({ app, principal, params, url }) => {
			await readable(app, await principal());
			const c = await publishedCopy(app, params[0]!);
			return downloadReply(c.v.files, url.searchParams.get("path") ?? undefined);
		}),
		// Making a published app your own: a copy of that version, yours to change.
		route("POST", "/api/published-artifacts/:id/use", async ({ app, principal, params }) => {
			const p = await principal();
			const c = await publishedCopy(app, params[0]!);
			if (c.kind === "backend") throw new BadRequestError("An app with a backend can't be made your own");
			const made = await app.apps.create(p, { title: c.title, kind: c.kind as "html" | "jsx", files: c.v.files, message: `Made from ${c.pub.username}'s published app` });
			await app.db.lookup(c.pub.public_id, (tx) => tx.query("UPDATE pim_app.published_artifacts SET uses = uses + 1 WHERE public_id = $1", [c.pub.public_id]));
			return ok(artifactOf(await latestOf(app, p, made.id)), 201);
		}),
		// The admin takes a published app down, for everyone.
		route("DELETE", "/api/admin/published-artifacts/:id", async ({ app, principal, params }) => {
			await app.identity.authz.enforce(await principal(), "admin:content");
			const n = await app.db.lookup(params[0]!, async (tx) => (await tx.query("UPDATE pim_app.published_artifacts SET unpublished_at = now() WHERE public_id = $1 AND unpublished_at IS NULL", [params[0]!])).rowCount);
			if (!n) throw new NotFoundError();
			return deleted();
		}),
	];
}
