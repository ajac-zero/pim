import { type Db, SCHEMA } from "./db.ts";
import type { IdBlock, IdSource } from "./id-allocator.ts";

const S = SCHEMA;
export const MAX_SAFE_ID = Number.MAX_SAFE_INTEGER;

/** Lease `size` ids from the owner's sequence. Ids a holder does not use are gaps; they are never reissued. */
export async function leaseIdBlock(db: Db, ownerId: string, size: number, holder?: { partitionId: string; epoch: bigint }): Promise<IdBlock> {
	if (!Number.isSafeInteger(size) || size < 1) throw new RangeError("An id block needs a positive size");
	return db.transaction(ownerId, async (client) => {
		await client.query(`INSERT INTO ${S}.owner_id_allocators (owner_id) VALUES ($1) ON CONFLICT DO NOTHING`, [ownerId]);
		const row = (
			await client.query<{ first: string; last: string }>(
				`WITH old AS (SELECT high_water FROM ${S}.owner_id_allocators WHERE owner_id = $1 FOR UPDATE)
				 UPDATE ${S}.owner_id_allocators a SET high_water = a.high_water + least($2::bigint, ${MAX_SAFE_ID} - a.high_water)
				 FROM old WHERE a.owner_id = $1 RETURNING old.high_water + 1 AS first, a.high_water AS last`,
				[ownerId, size],
			)
		).rows[0];
		const block = { first: Number(row?.first), last: Number(row?.last) };
		if (!Number.isSafeInteger(block.first) || !Number.isSafeInteger(block.last) || block.first > block.last) throw new Error("ID space is exhausted");
		await client.query(`INSERT INTO ${S}.id_blocks (owner_id, first_id, last_id, partition_id, epoch) VALUES ($1, $2, $3, $4, $5)`, [
			ownerId,
			block.first,
			block.last,
			holder?.partitionId ?? null,
			holder?.epoch ?? null,
		]);
		return block;
	});
}

/** Raise the owner's high-water mark to at least `max`, as an import does so later ids never collide with imported ones. */
export async function seedIdHighWater(db: Db, ownerId: string, max: number): Promise<void> {
	if (!Number.isSafeInteger(max) || max < 1) throw new RangeError("The high-water mark must be a safe positive integer");
	await db.transaction(ownerId, async (client) => {
		await client.query(
			`INSERT INTO ${SCHEMA}.owner_id_allocators AS a (owner_id, high_water) VALUES ($1, $2)
			 ON CONFLICT (owner_id) DO UPDATE SET high_water = greatest(a.high_water, $2)`,
			[ownerId, max],
		);
	});
}

/** The owner's sequence in PostgreSQL, as the allocator and the adapters outside PostgreSQL take it. `holder` is recorded beside each block. */
export function pgIdSource(db: Db, ownerId: string, holder: () => { partitionId: string; epoch: bigint } | undefined = () => undefined): IdSource {
	return {
		lease: (size) => leaseIdBlock(db, ownerId, size, holder()),
		seed: (max) => seedIdHighWater(db, ownerId, max),
	};
}
