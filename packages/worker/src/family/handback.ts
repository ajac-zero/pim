/**
 * The way back from conversation families, for rolling back to a Worker that keeps every chat on PostgreSQL. An admin hands an owner's families over one request at a time
 * (`ConversationFamilyDO.evacuate`), after setting `PIM_FAMILY_CHATS=off` so no new chat is placed in one:
 *
 * - `GET /api/admin/families` lists the owners whose chats objects still hold, and how many families each.
 * - `POST /api/admin/families/evacuate` with `{ ownerId, partitionId?, stop?, drainSeconds? }` hands that owner's families back, at most `MOST` a request, and says what became
 *   of each and how many remain. It may be asked again: a family handed back answers `already`, one that failed is still its object's, untouched, and one with tasks still
 *   running answers `draining` and holds new work until it is asked again, for `drainSeconds` (ten minutes by default). `stop` ends those runs instead.
 *
 * Only an admin's browser session may ask. Nothing of a chat is in the answers.
 */
import { ok, route, type Route } from "@pim/app/http";
import { BadRequestError, httpStatus, NotFoundError } from "@pim/app/errors";
import { Projector } from "@pim/live/projections/projector";
import { MemoryEventLog } from "@pim/live/server/log-store";
import { FAMILY_HOLDER } from "@pim/runtime/directory";
import { runtimeOutboxSource } from "@pim/server/runtime-source";
import { workerPool, type WorkerEnv } from "../env.ts";
import { liveRelayPost } from "../runtime.ts";
import { familiesOf, familyOf, handedBackFamilies } from "./changes.ts";
import { forgetFamilies } from "./routing.ts";
import type { FamilyScope } from "./store.ts";
import type { HandbackOptions } from "../do/family.ts";

/** Families handed back in one request. */
const MOST = 20;

type Result = { partitionId: string; state: "handed_back" | "already"; copied?: unknown } | { partitionId: string; state: "draining"; running: number } | { partitionId: string; state: "failed"; error: string };

/** Hand one family back, then build the transcript PostgreSQL serves. */
async function evacuate(env: WorkerEnv, scope: FamilyScope, options: HandbackOptions): Promise<Result> {
	const { partitionId } = scope;
	try {
		const reply = await familyOf(env, scope).evacuate(scope, options);
		if (!reply.ok) return { partitionId, state: "failed", error: reply.code };
		if (reply.value.state === "draining") return { partitionId, ...reply.value };
		const pool = workerPool(env, { name: "handback" });
		// The Runner projects what is left should this fail.
		await new Projector(pool, { source: runtimeOutboxSource(pool), log: new MemoryEventLog({ pool, maxEventsPerTopic: 1 }), ownerId: scope.ownerId })
			.drain(scope.ownerId, partitionId)
			.catch((error: unknown) => console.error("handback", "projection", (error as Error)?.name));
		return { partitionId, ...reply.value };
	} catch (error) {
		console.error("handback", partitionId, error);
		return { partitionId, state: "failed", error: httpStatus(error)?.code ?? "unavailable" };
	}
}

export async function handBackFamilies(env: WorkerEnv, ownerId: string, partitionId?: string, options: HandbackOptions = {}): Promise<{ results: Result[]; remaining: number }> {
	const held = await familiesOf(env, ownerId);
	// A family named but no longer held was handed back already: its object says so, and settles what a lost answer left.
	const wanted = partitionId === undefined ? held.slice(0, MOST) : held.filter((scope) => scope.partitionId === partitionId);
	if (partitionId !== undefined && wanted.length === 0) {
		const before = (await handedBackFamilies(env, ownerId)).find((scope) => scope.partitionId === partitionId);
		if (!before) throw new NotFoundError("No such conversation family");
		wanted.push(before);
	}
	const results: Result[] = [];
	for (const scope of wanted) results.push(await evacuate(env, scope, options));
	if (results.some((result) => result.state === "handed_back" || result.state === "already")) {
		// The owner's open apps reconnect, and load their chats from PostgreSQL.
		forgetFamilies(env, ownerId);
		await liveRelayPost(env)("/internal/moved", { ownerId });
	}
	return { results, remaining: (await familiesOf(env, ownerId)).length };
}

/** Owners whose chats objects hold, with how many families: read across owners, and nothing but that. */
async function ownersWithFamilies(env: WorkerEnv): Promise<{ ownerId: string; families: number }[]> {
	const client = await workerPool(env, { name: "handback" }).connect();
	try {
		await client.query("BEGIN");
		await client.query("SELECT set_config('pim.scope', 'all', true)");
		const { rows } = await client.query<{ owner_id: string; n: string }>("SELECT owner_id, count(*) AS n FROM pim_runtime.partitions WHERE holder_id = $1 GROUP BY owner_id ORDER BY owner_id LIMIT 500", [FAMILY_HOLDER]);
		await client.query("COMMIT");
		return rows.map((row) => ({ ownerId: row.owner_id, families: Number(row.n) }));
	} catch (error) {
		await client.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

export function handbackRoutes(env: WorkerEnv): Route[] {
	if (!env.FAMILY) return [];
	return [
		route("GET", "/api/admin/families", async ({ app, principal }) => {
			await app.identity.authz.enforce(await principal(), "admin:families");
			return ok({ owners: await ownersWithFamilies(env) });
		}),
		route("POST", "/api/admin/families/evacuate", async ({ app, principal, json }) => {
			await app.identity.authz.enforce(await principal(), "admin:families");
			const { ownerId, partitionId, stop, drainSeconds } = (await json()) as { ownerId?: unknown; partitionId?: unknown; stop?: unknown; drainSeconds?: unknown };
			if (typeof ownerId !== "string" || !/^o_[A-Za-z0-9_-]+$/.test(ownerId)) throw new BadRequestError("Name the owner: ownerId");
			if (partitionId !== undefined && typeof partitionId !== "string") throw new BadRequestError("partitionId is a string");
			if (stop !== undefined && typeof stop !== "boolean") throw new BadRequestError("stop is true or false");
			if (drainSeconds !== undefined && !(typeof drainSeconds === "number" && Number.isInteger(drainSeconds) && drainSeconds >= 1 && drainSeconds <= 3600)) throw new BadRequestError("drainSeconds is from 1 to 3600");
			return ok(await handBackFamilies(env, ownerId, partitionId, { ...(stop ? { stop } : {}), ...(drainSeconds === undefined ? {} : { drainMs: drainSeconds * 1000 }) }));
		}),
	];
}
