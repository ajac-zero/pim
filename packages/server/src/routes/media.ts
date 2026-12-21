/**
 * `GET /api/media/:sha256` (the route's pattern calls it `:hash`: a parameter name takes letters only): a picture a conversation carries, which its entries keep in the object store (`@pim/runtime/entry-media`) and a transcript names by this address.
 * The key is built from the signed-in owner and the hash, so what a hash names is that owner's own picture or nothing: another owner's identical picture is a different object, and no
 * request can reach it. The bytes never change under their hash, so a browser may keep them for good.
 */
import { BadRequestError, NotFoundError } from "@pim/app/errors";
import { type Route, route } from "@pim/app/http";
import { mediaKey, SHA256 } from "@pim/runtime/entry-media";
import { sniffImage } from "@pim/shared/image";

export function mediaRoutes(): Route[] {
	return [
		route("GET", "/api/media/:hash", async ({ app, principal, params }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:read");
			const sha256 = params[0]!;
			if (!SHA256.test(sha256)) throw new BadRequestError("A picture is named by its SHA-256, 64 lowercase hex digits");
			const got = await app.objects.objectStore.get(mediaKey(p.ownerId, sha256));
			if (got === null) throw new NotFoundError("No such picture");
			// The type is read from the bytes, never taken from what was stored, so a stored object is only ever served as a picture.
			const type = sniffImage(got.body);
			if (type === null) throw new NotFoundError("No such picture");
			return {
				status: 200,
				headers: { "content-type": type, "content-length": String(got.body.length), "cache-control": "private, max-age=31536000, immutable", "x-content-type-options": "nosniff", etag: `"${sha256}"` },
				raw: got.body,
			};
		}),
	];
}
