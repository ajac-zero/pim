/** A batch refused by the storage's record or document checks, with no durable effect. */
export class StorageRejected extends Error {}

/**
 * This owner no longer holds the partition: another Runner took a higher epoch, or the lease ran out. Unlike a
 * refused batch, this fails the Session, so nothing continues to run under the lost fence.
 */
export class OwnershipLost extends Error {
	readonly partitionId: string;
	readonly epoch: bigint;
	constructor(partitionId: string, epoch: bigint, message: string, options?: { cause?: unknown }) {
		super(`Ownership of partition ${partitionId} at epoch ${epoch} was lost: ${message}`, options);
		this.name = "OwnershipLost";
		this.partitionId = partitionId;
		this.epoch = epoch;
	}
}

/**
 * COMMIT was sent and its outcome is unknown: the connection failed before the acknowledgement. pi poisons the
 * Session; `reconcileAmbiguousCommit` says afterwards whether the batch landed.
 */
export class AmbiguousCommit extends Error {
	readonly batchId: string;
	readonly backendPid: number | undefined;
	constructor(batchId: string, backendPid: number | undefined, options?: { cause?: unknown }) {
		super(`The outcome of commit batch ${batchId} is unknown: the connection failed while COMMIT was in flight`, options);
		this.name = "AmbiguousCommit";
		this.batchId = batchId;
		this.backendPid = backendPid;
	}
}

/** A batch that was written and never confirmed durable, with the Seq it was given. */
export type UnconfirmedBatch = { readonly batchId: string; readonly seq: number };

/**
 * One storage call wrote several batches and could not confirm them: any first part of `batches` may have landed, not
 * only all of them or none. `batchId` is the last one's.
 */
export class UnconfirmedCommit extends AmbiguousCommit {
	readonly batches: readonly UnconfirmedBatch[];
	constructor(batches: readonly UnconfirmedBatch[], options?: { cause?: unknown }) {
		super(batches.at(-1)!.batchId, undefined, options);
		this.batches = batches;
	}
}
