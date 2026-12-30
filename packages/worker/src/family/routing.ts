/**
 * Which chats live in a conversation family's Durable Object. A new chat of this Worker gets one in the transaction that makes it (`placeInFamily`):
 * its partition is registered in PostgreSQL as held by the object, under a lease that never runs out, so no PostgreSQL Runner ever writes it. Every
 * other chat stays where it is. A chat on PostgreSQL never moves into a family; a family's can be handed back to PostgreSQL (`./handback.ts`).
 */
import type { PlaceChat } from "@pim/app/conversations";
import { PublicChatId } from "@pim/contracts/identity";
import { FAMILY_HOLDER } from "@pim/runtime/directory";
import type { WorkerEnv } from "../env.ts";
import { runtimeOf } from "../runtime.ts";
import type { FamilyScope } from "./store.ts";

/** A lease no Runner waits out. */
export const FOREVER = "9999-01-01T00:00:00Z";

export const placeInFamily: PlaceChat = async (tx, ownerId, partitionId) => {
	await tx.query("INSERT INTO pim_runtime.partitions (owner_id, partition_id, kind, holder_id, lease_expires_at) VALUES ($1, $2, 'family', $3, $4)", [ownerId, partitionId, FAMILY_HOLDER, FOREVER]);
};

/** Answers kept for chats looked up, so a token streamed to a socket asks PostgreSQL nothing. */
const KEPT = 10_000;
/** How long an isolate goes on believing a chat is a family's: it may have been handed back meanwhile. */
const FAMILY_FOR_MS = 2_000;
const kept = new WeakMap<WorkerEnv, Map<string, { scope: FamilyScope | null; until: number }>>();

/** Forget what was found of this owner's chats, once a family of theirs was handed back. */
export function forgetFamilies(env: WorkerEnv, ownerId: string): void {
	const cache = kept.get(env);
	for (const key of cache?.keys() ?? []) if (key.startsWith(`${ownerId}\0`)) cache!.delete(key);
}

/** The family that keeps a chat of this owner, deleted ones too; undefined for PostgreSQL's chats and for what is no chat of theirs. With `fresh`, PostgreSQL is asked. */
export async function familyOfChat(env: WorkerEnv, ownerId: string, publicChatId: string, options: { fresh?: boolean } = {}): Promise<FamilyScope | undefined> {
	if (!env.FAMILY || !PublicChatId.safeParse(publicChatId).success) return undefined;
	let cache = kept.get(env);
	if (!cache) kept.set(env, (cache = new Map()));
	const key = `${ownerId}\0${publicChatId}`;
	const found = cache.get(key);
	if (!options.fresh && found !== undefined && found.until > Date.now()) return found.scope ?? undefined;
	const row = await runtimeOf(env).app.db.owner(ownerId, async (tx) =>
		(
			await tx.query<{ partition_id: string; holder_id: string | null }>(
				`SELECT c.partition_id, p.holder_id FROM pim_app.conversations c LEFT JOIN pim_runtime.partitions p ON p.owner_id = c.owner_id AND p.partition_id = c.partition_id
				 WHERE c.owner_id = $1 AND c.public_chat_id = $2`,
				[ownerId, publicChatId],
			)
		).rows[0],
	);
	// A chat not made yet is looked up again.
	if (!row) return undefined;
	const scope: FamilyScope | null = row.holder_id === FAMILY_HOLDER ? { ownerId, partitionId: row.partition_id, kind: "family" } : null;
	if (cache.size >= KEPT) cache.delete(cache.keys().next().value!);
	cache.set(key, { scope, until: scope ? Date.now() + FAMILY_FOR_MS : Number.POSITIVE_INFINITY });
	return scope ?? undefined;
}
