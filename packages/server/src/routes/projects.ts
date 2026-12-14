import { randomUUID } from "node:crypto";
import { BadRequestError, NotFoundError } from "@pim/app/errors";
import type { Tx } from "@pim/app/db";
import { ok, route, type Route } from "@pim/app/http";

const uuid = (value: unknown): string => {
	if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new NotFoundError("No such folder or chat");
	return value;
};
const nameOf = (value: unknown): string => {
	if (typeof value !== "string" || !value.trim() || value.trim().length > 100) throw new BadRequestError("A folder name is 1 to 100 characters");
	return value.trim();
};

/** Folders nest this many levels deep, a folder at the top being the first. */
const MAX_DEPTH = 8;

/** Placing folders one at a time per space is what makes the cycle and depth checks below hold when two tabs move folders at once. */
const lockFolders = (tx: Tx, owner: string) => tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`projects:${owner}`]);

/** Refuses to put the folder `id` (a new one when null) in `parent` when that parent is gone, is the folder or one inside it, or would make the tree deeper than `MAX_DEPTH`. */
async function checkPlace(tx: Tx, id: string | null, parent: string | null): Promise<void> {
	if (!parent) return;
	const above = (await tx.query("WITH RECURSIVE up AS (SELECT id, parent_id, 1 AS depth FROM pim_app.projects WHERE id = $1 UNION ALL SELECT p.id, p.parent_id, up.depth + 1 FROM pim_app.projects p JOIN up ON p.id = up.parent_id) SELECT id FROM up", [parent])).rows;
	if (!above.length) throw new NotFoundError("No such folder");
	if (id && above.some((row) => row.id === id)) throw new BadRequestError("A folder can't be moved into itself or a folder inside it");
	const height = id ? Number((await tx.query("WITH RECURSIVE down AS (SELECT id, 1 AS depth FROM pim_app.projects WHERE id = $1 UNION ALL SELECT p.id, down.depth + 1 FROM pim_app.projects p JOIN down ON p.parent_id = down.id) SELECT max(depth) AS depth FROM down", [id])).rows[0].depth) : 1;
	if (above.length + height > MAX_DEPTH) throw new BadRequestError(`Folders go up to ${MAX_DEPTH} levels deep`);
}

/** A body's `parentId`: a folder's id, or null (or absent) for the top level. */
const parentOf = (value: unknown): string | null => (value === undefined || value === null ? null : uuid(value));

export function projectRoutes(): Route[] {
	return [
		route("GET", "/api/projects", async ({ app, principal }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:read");
			return ok({ projects: await app.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT id, name, parent_id AS \"parentId\" FROM pim_app.projects ORDER BY created_at, id")).rows) });
		}),
		route("POST", "/api/projects", async ({ app, principal, json }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:write");
			const body = await json();
			const name = nameOf(body.name);
			const parent = parentOf(body.parentId);
			return ok(await app.db.owner(p.ownerId, async (tx) => {
				await lockFolders(tx, p.ownerId);
				await checkPlace(tx, null, parent);
				return (await tx.query("INSERT INTO pim_app.projects (id, owner_id, name, parent_id) VALUES ($1, $2, $3, $4) RETURNING id, name, parent_id AS \"parentId\"", [randomUUID(), p.ownerId, name, parent])).rows[0];
			}));
		}),
		route("PUT", "/api/projects/:id", async ({ app, principal, params, json }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:write");
			const id = uuid(params[0]);
			const name = nameOf((await json()).name);
			const row = await app.db.owner(p.ownerId, async (tx) => (await tx.query("UPDATE pim_app.projects SET name = $2 WHERE id = $1 RETURNING id, name, parent_id AS \"parentId\"", [id, name])).rows[0]);
			if (!row) throw new NotFoundError("No such folder");
			return ok(row);
		}),
		route("PUT", "/api/projects/:id/parent", async ({ app, principal, params, json }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:write");
			const id = uuid(params[0]);
			const parent = parentOf((await json()).parentId);
			const row = await app.db.owner(p.ownerId, async (tx) => {
				await lockFolders(tx, p.ownerId);
				if (!(await tx.query("SELECT id FROM pim_app.projects WHERE id = $1 FOR UPDATE", [id])).rows[0]) throw new NotFoundError("No such folder");
				await checkPlace(tx, id, parent);
				return (await tx.query("UPDATE pim_app.projects SET parent_id = $2 WHERE id = $1 RETURNING id, name, parent_id AS \"parentId\"", [id, parent])).rows[0];
			});
			return ok(row);
		}),
		// Deleting a folder deletes nothing in it: its folders and chats move up to the folder it was in, or to the top level and the Chats list when it was at the top.
		route("DELETE", "/api/projects/:id", async ({ app, principal, params }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:write");
			await app.db.owner(p.ownerId, async (tx) => {
				const id = uuid(params[0]);
				await lockFolders(tx, p.ownerId);
				const folder = (await tx.query("SELECT parent_id FROM pim_app.projects WHERE id = $1 FOR UPDATE", [id])).rows[0];
				if (!folder) throw new NotFoundError("No such folder");
				await tx.query("UPDATE pim_app.projects SET parent_id = $2 WHERE parent_id = $1", [id, folder.parent_id]);
				await tx.query("UPDATE pim_app.conversations SET project_id = $2, updated_at = CASE WHEN $2::uuid IS NULL AND archived_at IS NULL THEN now() ELSE updated_at END WHERE project_id = $1", [id, folder.parent_id]);
				await tx.query("DELETE FROM pim_app.projects WHERE id = $1", [id]);
			});
			return ok({ ok: true });
		}),
		route("PUT", "/api/sessions/:id/project", async ({ app, principal, params, json }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:write");
			const chat = uuid(params[0]);
			const value = (await json()).projectId;
			const project = value === null ? null : uuid(value);
			await app.db.owner(p.ownerId, async (tx) => {
				if (project && !(await tx.query("SELECT id FROM pim_app.projects WHERE id = $1 FOR KEY SHARE", [project])).rows[0]) throw new NotFoundError("No such folder");
				if (!(await tx.query("UPDATE pim_app.conversations SET updated_at = CASE WHEN $2::uuid IS NULL AND project_id IS NOT NULL AND archived_at IS NULL THEN now() ELSE updated_at END, project_id = $2 WHERE public_chat_id = $1 AND deleted_at IS NULL AND room_of IS NULL RETURNING public_chat_id", [chat, project])).rows[0]) throw new NotFoundError("No such chat");
			});
			return ok({ ok: true });
		}),
	];
}
