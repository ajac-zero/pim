/**
 * `GET /api/deploy-identity`: which space a machine is, for the deploy broker (`services/deploy-broker/`). The broker forwards the bearer a space's machine sent it; the Gate answers with the owner of that
 * `pimc_` token, so the broker needs no list of machines of its own, and a machine that is unpaired, a space that is suspended or deleted, and a guest are refused here as they are everywhere else.
 */
import { NotFoundError } from "@pim/app/errors";
import { ok, type Route, route } from "@pim/app/http";

export function deployRoutes(): Route[] {
	return [
		route("GET", "/api/deploy-identity", async (ctx) => {
			const p = await ctx.principal();
			// Only a computer's token is a machine's identity: a person's session or API token is not what a deploy is signed in with.
			if (p.kind !== "token" || !p.scopes.includes("computer:connect")) throw new NotFoundError("Not a computer token");
			await ctx.app.identity.authz.enforce(p, "computer:connect");
			const account = await ctx.app.identity.authz.account(p.ownerId);
			return ok({ ownerId: p.ownerId, username: account?.username ?? null }, 200, { "cache-control": "no-store" });
		}),
	];
}
