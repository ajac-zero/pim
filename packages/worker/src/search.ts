/**
 * `GET /api/search?q=&limit=&cursor=`: a person's search over their chats' titles and messages, from their `UserIndexDO`.
 *
 * The index is never taken at its word. It asks back, through the guard, what each candidate is now: the chat from the
 * application, as the signed-in person, and a message from the family that stores it. What was deleted, changed or taken
 * back since it was indexed is left out.
 *
 * Beside the hits, `index` says how much of the person's history they can be from: `complete` is false while a family's
 * export is behind, waiting or blocked, while chats are kept where nothing exports them, or while a family could not be
 * asked. A search never fails for any of that, and nothing about it can hold up a chat.
 */
import { ok, route, type Route } from "@pim/app/http";
import { PublicChatId } from "@pim/contracts/identity";
import { FAMILY_HOLDER } from "@pim/runtime/directory";
import { type UserIndexOwnerStub, userIndexName } from "./do/user-index.ts";
import type { WorkerEnv } from "./env.ts";
import { familiesOf, familyOf, relayChatChanges } from "./family/changes.ts";
import type { FamilyScope } from "./family/store.ts";
import { searchGuard, type SearchTruth } from "./sink/guard.ts";

/** Families one search asks to start reporting. */
const WAKES = 20;

type ChatRecord = { chat_id: string; partition_id: string; title: string | null; agent_id: string | null; temporary: boolean; archived: boolean };

export function searchRoutes(env: WorkerEnv): Route[] {
	return [
		route("GET", "/api/search", async ({ app, principal, url }) => {
			const person = await principal();
			await app.identity.authz.enforce(person, "api:read");
			if (!env.USER_INDEX || !env.FAMILY || !env.SEARCH_QUEUE) return ok({ error: "search_unavailable", message: "Search is not set up in this Pim" }, 501);
			const { ownerId } = person;
			const limit = url.searchParams.get("limit");
			const request = { query: url.searchParams.get("q") ?? "", cursor: url.searchParams.get("cursor"), ...(limit === null ? {} : { limit: Number(limit) }) };

			// Only families that hold a conversation have anything to search, or to report: a chat nobody has written in has neither.
			const families = await familiesOf(env, ownerId, { holding: "conversations" });
			const byPartition = new Map(families.map((scope) => [scope.partitionId, scope]));
			let degraded = false;
			const partitionOf = new Map<string, string>();
			const truth: SearchTruth = {
				chats: async (chatIds) => {
					const ids = chatIds.filter((id) => PublicChatId.safeParse(id).success);
					const rows = await app.db.owner(ownerId, async (tx) =>
						(
							await tx.query<ChatRecord>(
								`SELECT public_chat_id::text AS chat_id, partition_id, title, agent_id, ephemeral_agent IS NOT NULL AS temporary, archived_at IS NOT NULL AS archived
								 FROM pim_app.conversations WHERE owner_id = $1 AND public_chat_id = ANY($2::uuid[]) AND deleted_at IS NULL`,
								[ownerId, ids],
							)
						).rows,
					);
					for (const row of rows) partitionOf.set(row.chat_id, row.partition_id);
					return rows.map((row) => ({ chatId: row.chat_id, title: row.title, agentId: row.agent_id, temporaryAgent: row.temporary, archived: row.archived }));
				},
				messages: async (refs) => {
					const wanted = new Map<FamilyScope, typeof refs[number][]>();
					for (const ref of refs) {
						const scope = byPartition.get(partitionOf.get(ref.chatId)!);
						if (scope) wanted.set(scope, [...(wanted.get(scope) ?? []), ref]);
					}
					const found = await Promise.all(
						[...wanted].map(async ([scope, asked]) => {
							try {
								const reply = await familyOf(env, scope).visibleMessages(scope, asked);
								if (reply.ok) return reply.value;
							} catch (error) {
								console.error("search", "family", (error as Error)?.name);
							}
							// Nothing can vouch for these messages now, so they are not shown.
							degraded = true;
							return [];
						}),
					);
					return found.flat();
				},
			};

			const index = env.USER_INDEX.getByName(userIndexName(ownerId)) as unknown as UserIndexOwnerStub;
			let result: Awaited<ReturnType<UserIndexOwnerStub["search"]>>;
			let statuses: Map<string, string>;
			try {
				result = await index.search(ownerId, request, searchGuard(truth));
				statuses = new Map((await index.familyStatuses(ownerId)).map((family) => [family.familyId, family.status]));
			} catch (error) {
				console.error("search", "index", (error as Error)?.name);
				return ok({ error: "search_unavailable", message: "Search is not answering. Your chats are not affected." }, 503);
			}
			if (result.status === "rejected") return ok({ error: "invalid_search", message: result.detail }, 400);

			const behind: Record<string, number> = {};
			const unreported: FamilyScope[] = [];
			for (const scope of families) {
				const status = statuses.get(scope.partitionId) ?? "unreported";
				if (status === "unreported") unreported.push(scope);
				if (status !== "ok") behind[status] = (behind[status] ?? 0) + 1;
			}
			// A family that has not reported may never have run its export: waking it starts it.
			await Promise.allSettled(unreported.slice(0, WAKES).map((scope) => familyOf(env, scope).searchWake(scope)));
			const { unindexedChats, changesPending } = await app.db.owner(ownerId, async (tx) => {
				const counted = await tx.query<{ n: string; pending: boolean }>(
					`SELECT (SELECT count(*) FROM pim_app.conversations c WHERE c.owner_id = $1 AND c.deleted_at IS NULL
						AND NOT EXISTS (SELECT 1 FROM pim_runtime.partitions p WHERE p.owner_id = c.owner_id AND p.partition_id = c.partition_id AND p.holder_id = $2)) AS n,
						EXISTS (SELECT 1 FROM pim_app.chat_feed f JOIN pim_app.conversations c ON c.owner_id = f.owner_id AND c.public_chat_id = f.chat_id
							JOIN pim_runtime.partitions p ON p.owner_id = c.owner_id AND p.partition_id = c.partition_id AND p.holder_id = $2
							WHERE f.owner_id = $1 AND f.owner_seq > coalesce((SELECT delivered_seq FROM pim_runtime.chat_feed_cursors WHERE owner_id = $1), 0)) AS pending`,
					[ownerId, FAMILY_HOLDER],
				);
				return { unindexedChats: Number(counted.rows[0]!.n), changesPending: counted.rows[0]!.pending };
			});
			// A hand-over that was missed is made now. This answer still says it was pending.
			if (changesPending) await relayChatChanges(env, ownerId).catch((error: unknown) => console.error("search", "changes", (error as Error)?.name));
			return ok({
				hits: result.hits,
				nextCursor: result.nextCursor,
				index: { complete: !degraded && !changesPending && unindexedChats === 0 && Object.keys(behind).length === 0, families: families.length, behind, unindexedChats, changesPending, degraded },
			});
		}),
	];
}
