/**
 * Minting pi ids from blocks of the owner's one sequence. Where the sequence lives is the `IdSource`'s business
 * (`pgIdSource` in `ids.ts`); this imports no database driver, so it also runs inside a Durable Object.
 */
import type { Id } from "@earendil-works/pi-durable";

export const DEFAULT_BLOCK_SIZE = 256;

/** The block of ids a partition's owner holds, [next, last]. */
export type IdBlock = { first: number; last: number };

/**
 * One owner's id sequence. Every partition of an owner must use the same one: pi ids are one owner-wide namespace,
 * and only the sequence keeps two partitions from writing the same id.
 */
export interface IdSource {
	/** Lease `size` ids that no other block holds, above everything leased or seeded before. */
	lease(size: number): Promise<IdBlock>;
	/** Raise the sequence to at least `max`, so later ids never collide with ids written explicitly. */
	seed(max: number): Promise<void>;
}

/**
 * Mints ids from a block, leasing a new one when it runs out. Active token streams in different partitions draw from
 * their own blocks, so minting touches the shared sequence once per `size` ids, not once per id. An allocator is
 * dropped when its storage closes: the next owner leases a fresh, higher block, which keeps ids increasing per partition.
 */
export class IdAllocator {
	readonly #source: IdSource;
	readonly #size: number;
	#block: IdBlock | undefined;
	#next = 0;
	#leasing: Promise<void> | undefined;
	#ceiling = 0;

	constructor(source: IdSource, size = DEFAULT_BLOCK_SIZE) {
		this.#source = source;
		this.#size = size;
	}

	/** Start from the owner's current high-water mark: every id already committed is at or below it. */
	startAt(highWater: number): void {
		this.#ceiling = Math.max(this.#ceiling, highWater);
	}

	/** The largest id this allocator knows the owner sequence has already passed. */
	get ceiling(): number {
		return this.#ceiling;
	}

	/**
	 * Ids at or above the owner's high-water mark were committed from outside this allocator's blocks (an import, or a
	 * caller's explicit id). Raise the mark past them, and drop the local block so the next id is minted above them.
	 */
	async observe(max: number): Promise<void> {
		if (max <= this.#ceiling) return;
		await this.#source.seed(max);
		this.#ceiling = max;
		this.#block = undefined;
	}

	async mint<I extends Id<string>>(): Promise<I> {
		for (;;) {
			const block = this.#block;
			if (block !== undefined && this.#next <= block.last) return this.#next++ as I;
			this.#leasing ??= this.#source
				.lease(this.#size)
				.then((leased) => {
					this.#block = leased;
					this.#next = leased.first;
					this.#ceiling = Math.max(this.#ceiling, leased.last);
				})
				.finally(() => {
					this.#leasing = undefined;
				});
			await this.#leasing;
		}
	}
}
