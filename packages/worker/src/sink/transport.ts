/**
 * The queue between a family's export log and its owner's index. A message only wakes the consumer and carries a batch:
 * the family keeps every batch until the index has applied it, and publishes it again until then. So a message is
 * acknowledged once the family has recorded what became of it, whatever that was, and the queue's retry limit and dead
 * letters lose nothing.
 *
 * A batch too large for a queue message travels as a reference the consumer reads back from the family over RPC and
 * checks against its digest.
 */
import { type FamilyBatch, sha256 } from "@pim/live/sink/contract";
import type { ApplyResult } from "@pim/live/sink/search-sink";
import { consumeFamilyBatch, type UserIndexNamespace } from "../do/user-index.ts";

export type SearchQueueMessage = {
	readonly v: 1;
	readonly ownerId: string;
	readonly familyId: string;
	readonly seq: number;
	/** SHA-256 of the batch's JSON. */
	readonly digest: string;
	/** The family's acknowledged watermark when this was sent: an index that asks for a batch at or below it has lost data. */
	readonly after: number;
	/** Absent when the batch is read from the family. */
	readonly batch?: FamilyBatch;
};

export type DeliveryReport = Pick<SearchQueueMessage, "ownerId" | "familyId" | "seq" | "digest" | "after"> & { readonly result: ApplyResult };

/** The RPC a family's Durable Object answers for the consumer. */
export interface FamilySearchSource {
	/** The batch, or null when the family no longer holds it: it was applied. */
	readSearchBatch(ref: Pick<SearchQueueMessage, "ownerId" | "familyId" | "seq" | "digest">): Promise<FamilyBatch | null>;
	/** Records what became of a delivered batch. */
	searchDelivered(report: DeliveryReport): Promise<void>;
}

export interface SearchQueueDelivery {
	readonly body: unknown;
	/** Which delivery of this message this is, from 1. */
	readonly attempts?: number;
	ack(): void;
	retry(options?: { delaySeconds?: number }): void;
}

export type SearchConsumerDeps = {
	readonly index: UserIndexNamespace;
	/** The Durable Object that holds the family. */
	readonly family: (ownerId: string, familyId: string) => FamilySearchSource;
};

const isMessage = (value: unknown): value is SearchQueueMessage => {
	const m = value as Partial<SearchQueueMessage> | null;
	return typeof m === "object" && m !== null && m.v === 1 && typeof m.ownerId === "string" && typeof m.familyId === "string" && Number.isSafeInteger(m.seq) && typeof m.digest === "string" && Number.isSafeInteger(m.after);
};

/** One log line with ids and codes only: never a batch, a title or a message. */
const report = (problem: string, fields: Record<string, unknown> = {}) => console.warn(JSON.stringify({ event: "pim.search.queue", problem, ...fields }));

async function deliver(message: SearchQueueMessage, deps: SearchConsumerDeps): Promise<void> {
	const { ownerId, familyId, seq, digest, after } = message;
	const family = deps.family(ownerId, familyId);
	const batch = message.batch ?? (await family.readSearchBatch({ ownerId, familyId, seq, digest }));
	if (batch === null) return;
	// What the queue carried must be the batch it names. If not, say so and leave it: the family publishes it again.
	if (batch.ownerId !== ownerId || batch.familyId !== familyId || batch.seq !== seq || sha256(JSON.stringify(batch)) !== digest) return report("batch_mismatch", { familyId, seq });
	const result = await consumeFamilyBatch(deps.index, batch);
	await family.searchDelivered({ ownerId, familyId, seq, digest, after, result });
}

/** The Worker's `queue` handler for the search queue. */
export async function consumeSearchQueue(batch: { readonly messages: readonly SearchQueueDelivery[] }, deps: SearchConsumerDeps): Promise<void> {
	// In order: a family's batches apply only one after another.
	for (const delivery of batch.messages) {
		if (!isMessage(delivery.body)) {
			report("malformed");
			delivery.ack();
			continue;
		}
		try {
			await deliver(delivery.body, deps);
			delivery.ack();
		} catch (error) {
			// The index or the family could not be reached. The error's message may quote content, so only its name is logged.
			report("failed", { familyId: delivery.body.familyId, seq: delivery.body.seq, error: (error as Error)?.name });
			delivery.retry({ delaySeconds: Math.min(2 ** (delivery.attempts ?? 1), 300) });
		}
	}
}
