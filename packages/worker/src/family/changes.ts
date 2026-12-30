/**
 * The Worker's side of the families that live in their own Durable Objects: handing them the application's chat changes
 * (titles, Done, agent, deletes), and erasing them with their owner's account. PostgreSQL says which partitions they are.
 */
import { FAMILY_HOLDER, type PartitionKind } from "@pim/runtime/directory";
import type pg from "pg";
import { familyNameFor, type ConversationFamilyDO } from "../do/family.ts";
import { type UserIndexOwnerStub, userIndexName } from "../do/user-index.ts";
import type { WorkerEnv } from "../env.ts";
import { runtimeOf } from "../runtime.ts";
import type { FamilyScope } from "./store.ts";

/** Feed rows handed over in one pass. */
const PAGE = 500;

/** `ConversationFamilyDO` as this Worker calls it over RPC. */
export type FamilyStub = Pick<ConversationFamilyDO, "deliver" | "page" | "snapshot" | "entries" | "submission" | "taskStatus" | "liveBounds" | "liveRead" | "liveResolve" | "chatsChanged" | "searchWake" | "visibleMessages" | "readSearchBatch" | "searchDelivered" | "erase" | "evacuate">;

export const familyOf = (env: WorkerEnv, scope: Pick<FamilyScope, "ownerId" | "partitionId">): FamilyStub => env.FAMILY!.getByName(familyNameFor(scope)) as unknown as FamilyStub;

/** An owner's partitions that a Durable Object holds; with `holding: "conversations"`, only those that have one, which the object publishes. */
export async function familiesOf(env: WorkerEnv, ownerId: string, options: { holding?: "conversations" } = {}): Promise<FamilyScope[]> {
	const conversations = options.holding ? " AND EXISTS (SELECT 1 FROM pim_runtime.conversation_partitions c WHERE c.owner_id = p.owner_id AND c.partition_id = p.partition_id)" : "";
	const rows = await runtimeOf(env).app.db.owner(ownerId, async (tx) =>
		(await tx.query<{ partition_id: string; kind: PartitionKind }>(`SELECT p.partition_id, p.kind FROM pim_runtime.partitions p WHERE p.owner_id = $1 AND p.holder_id = $2${conversations}`, [ownerId, FAMILY_HOLDER])).rows,
	);
	return rows.map((row) => ({ ownerId, partitionId: row.partition_id, kind: row.kind }));
}

/** An owner's families handed back to PostgreSQL (`./handback.ts`), whose objects still keep their sealed copies. */
export async function handedBackFamilies(env: WorkerEnv, ownerId: string): Promise<FamilyScope[]> {
	const rows = await runtimeOf(env).app.db.owner(ownerId, async (tx) =>
		(await tx.query<{ partition_id: string; kind: PartitionKind }>("SELECT e.partition_id, p.kind FROM pim_runtime.family_evacuations e JOIN pim_runtime.partitions p USING (owner_id, partition_id) WHERE e.owner_id = $1", [ownerId])).rows,
	);
	return rows.map((row) => ({ ownerId, partitionId: row.partition_id, kind: row.kind }));
}

/**
 * Tells each family which of its chats changed since the last time, and then remembers how far that got. A family stores
 * what it is told before it answers, so a failure here only means the same chats are named again.
 */
export async function relayChatChanges(env: WorkerEnv, ownerId: string): Promise<void> {
	if (!env.FAMILY) return;
	const { app } = runtimeOf(env);
	for (;;) {
		const rows = await app.db.owner(ownerId, async (tx) =>
			(
				await tx.query<{ owner_seq: string; chat_id: string; partition_id: string | null; kind: PartitionKind | null }>(
					`SELECT f.owner_seq, f.chat_id::text, p.partition_id, p.kind
					 FROM pim_app.chat_feed f
					 LEFT JOIN pim_app.conversations c ON c.owner_id = f.owner_id AND c.public_chat_id = f.chat_id
					 LEFT JOIN pim_runtime.partitions p ON p.owner_id = c.owner_id AND p.partition_id = c.partition_id AND p.holder_id = $3
					 WHERE f.owner_id = $1 AND f.owner_seq > coalesce((SELECT delivered_seq FROM pim_runtime.chat_feed_cursors WHERE owner_id = $1), 0)
					   AND EXISTS (SELECT 1 FROM pim_runtime.partitions held WHERE held.owner_id = $1 AND held.holder_id = $3)
					 ORDER BY f.owner_seq LIMIT $2`,
					[ownerId, PAGE, FAMILY_HOLDER],
				)
			).rows,
		);
		if (rows.length === 0) return;
		const families = new Map<string, { scope: FamilyScope; chats: Set<string> }>();
		for (const row of rows) {
			if (row.partition_id === null) continue;
			const family = families.get(row.partition_id) ?? { scope: { ownerId, partitionId: row.partition_id, kind: row.kind! }, chats: new Set() };
			families.set(row.partition_id, family);
			family.chats.add(row.chat_id);
		}
		for (const { scope, chats } of families.values()) {
			const told = await familyOf(env, scope).chatsChanged(scope, [...chats]);
			if (!told.ok) throw new Error(`A conversation family refused its chats' changes: ${told.code}`);
		}
		await app.db.owner(ownerId, (tx) =>
			tx.query("INSERT INTO pim_runtime.chat_feed_cursors AS c (owner_id, delivered_seq) VALUES ($1, $2) ON CONFLICT (owner_id) DO UPDATE SET delivered_seq = greatest(c.delivered_seq, $2)", [ownerId, rows.at(-1)!.owner_seq]),
		);
		if (rows.length < PAGE) return;
	}
}

/** Owners with chat changes a family has not been told of: what a hand-over that failed, or a change made outside a request, leaves. */
export async function ownersBehind(pool: pg.Pool): Promise<string[]> {
	const client = await pool.connect();
	try {
		await client.query("BEGIN");
		await client.query("SELECT set_config('pim.scope', 'all', true)");
		const { rows } = await client.query<{ owner_id: string }>(
			`SELECT c.owner_id FROM pim_app.chat_feed_counters c LEFT JOIN pim_runtime.chat_feed_cursors s ON s.owner_id = c.owner_id
			 WHERE c.last_seq > coalesce(s.delivered_seq, 0) AND EXISTS (SELECT 1 FROM pim_runtime.partitions p WHERE p.owner_id = c.owner_id AND p.holder_id = $1)
			 ORDER BY c.owner_id LIMIT 100`,
			[FAMILY_HOLDER],
		);
		await client.query("COMMIT");
		return rows.map((row) => row.owner_id);
	} catch (error) {
		await client.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

/**
 * Part of erasing an account, before its rows go: they are how its families are found. Each family deletes its pictures and
 * storage, then the owner's search index goes. Throws unless all of it is done.
 */
export async function eraseFamilies(env: WorkerEnv, ownerId: string): Promise<void> {
	// A family handed back to PostgreSQL keeps its sealed copy in its object, which goes too.
	const families = [...(await familiesOf(env, ownerId)), ...(await handedBackFamilies(env, ownerId))];
	if (families.length > 0 && !env.FAMILY) throw new Error("Conversation families are stored but FAMILY is not bound");
	for (const scope of families) {
		const erased = await familyOf(env, scope).erase(scope);
		if (!erased.ok) throw new Error(`A conversation family was not erased: ${erased.code}`);
	}
	// After the families: nothing sends to the index any more, and what is still queued it refuses.
	await (env.USER_INDEX?.getByName(userIndexName(ownerId)) as unknown as UserIndexOwnerStub | undefined)?.erase(ownerId);
}
