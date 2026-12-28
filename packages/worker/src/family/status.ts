/**
 * The sidebar's line of a chat a conversation family keeps: whether its agent is at work, what waits behind that and how full its context is. A family
 * tells it at the start and end of a run and when its queue changes, as Live's projector tells it for PostgreSQL's chats. No message text goes with it:
 * the transcript is kept in the family alone, and the chat's title, unread mark and Done come from the application's chat feed.
 */
import { OwnerId, type PartitionId, type PublicChatId } from "@pim/contracts/identity";
import { Projector } from "@pim/live/projections/projector";
import { MemoryEventLog } from "@pim/live/server/log-store";
import { workerPool, type WorkerEnv } from "../env.ts";
import { LiveRelayPulse } from "../pulse.ts";
import { liveRelayPost, runtimeOf } from "../runtime.ts";
import type { FamilyScope } from "./store.ts";

export type StatusLine = {
	readonly publicChatId: string;
	readonly conversationId: number;
	/** Higher than every line this partition told before. */
	readonly seq: number;
	readonly busy: boolean;
	readonly summary: Record<string, unknown>;
};

export async function reportStatus(env: WorkerEnv, scope: FamilyScope, line: StatusLine): Promise<void> {
	const { app } = runtimeOf(env);
	// A deleted chat has no line, and telling one would bring it back.
	const listed = await app.db.owner(scope.ownerId, async (tx) => (await tx.query("SELECT 1 FROM pim_app.conversations WHERE owner_id = $1 AND public_chat_id = $2 AND deleted_at IS NULL", [scope.ownerId, line.publicChatId])).rowCount);
	if (!listed) return;
	const pool = workerPool(env, { name: "family-status" });
	const projector = new Projector(pool, { pulse: new LiveRelayPulse(liveRelayPost(env)), log: new MemoryEventLog({ pool, maxEventsPerTopic: 1 }), ownerId: scope.ownerId });
	await projector.apply({
		partitionId: scope.partitionId as PartitionId,
		commitSeq: BigInt(line.seq),
		projectionVersion: projector.version,
		ownerId: OwnerId.parse(scope.ownerId),
		publicChatId: line.publicChatId as PublicChatId,
		conversationId: line.conversationId,
		eventKind: "chat.meta",
		payload: { busy: line.busy, summary: line.summary },
		committedAt: new Date().toISOString(),
	});
}
