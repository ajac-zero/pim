import { BadRequestError, NotFoundError } from "@pim/app/errors";
import { ok, route, type Route } from "@pim/app/http";

const uuid = (value: unknown): string => {
	if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new NotFoundError("No such chat");
	return value;
};

export function tagRoutes(): Route[] {
	return [
		route("GET", "/api/tags", async ({ app, principal }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:read");
			const rows = await app.db.owner(p.ownerId, async (tx) =>
				(await tx.query(
					`SELECT tag, count(*)::int AS count
					 FROM pim_app.conversations, unnest(tags) AS tag
					 WHERE deleted_at IS NULL AND archived_at IS NULL
					 GROUP BY tag
					 ORDER BY lower(tag), tag`,
				)).rows,
			);
			return ok({ tags: rows.map((r) => ({ tag: r.tag as string, count: Number(r.count) })) });
		}),
		route("PUT", "/api/sessions/:id/tags", async ({ app, principal, params, json }) => {
			const p = await principal();
			const chat = uuid(params[0]);
			const body = await json();
			if (!Array.isArray(body.tags)) throw new BadRequestError("tags must be an array of strings");
			const tags = await app.conversations.setTags(p, chat, body.tags);
			return ok({ id: chat, tags });
		}),
	];
}
