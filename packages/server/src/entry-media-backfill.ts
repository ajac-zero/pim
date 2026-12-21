/**
 * Moves the pictures that entries and projections still hold inline (everything written before `@pim/runtime/entry-media`) into the object store, one owner at a time,
 * in batches, each in its own transaction. Safe to stop and to run again: a row that is rewritten no longer matches what the scan looks for, an object already stored is
 * not stored again, and a dry run changes nothing. The pictures are named by their hash, so a picture that appears in many rows is stored once.
 */
import { objectStoreOf } from "@pim/app/objects";
import { loadProcessConfig, type ObjectStore } from "@pim/contracts/platform";
import { decodeImage, entryMedia, hasInlineMedia, mediaKey, sha256Of } from "@pim/runtime/entry-media";
import { mediaUrl } from "@pim/shared/transcript";
import type { EntryRecord } from "@earendil-works/pi-durable";
import pg, { type Pool, type PoolClient } from "pg";

export type BackfillTotals = { rows: number; pictures: number; bytesFreed: number };
export type BackfillOptions = {
	readonly pool: Pool;
	readonly objects: ObjectStore;
	/** The owners to work on. */
	readonly owners: readonly string[];
	/** Rows per transaction; default 50. */
	readonly batchSize?: number;
	/** Report what would change, and change nothing. */
	readonly dryRun?: boolean;
	readonly log?: (line: string) => void;
};

const zero = (): BackfillTotals => ({ rows: 0, pictures: 0, bytesFreed: 0 });

const inlinePictures = (entry: EntryRecord): number =>
	(((entry as { model?: { content?: unknown }[] }).model ?? []) as { content?: unknown }[]).reduce((n, message) => n + (Array.isArray(message.content) ? message.content.filter((part) => part?.type === "image" && typeof part.data === "string").length : 0), 0);

/** `value` with each inline picture stored and shown by its address; the same value when it holds none. */
async function rewriteProjected(value: unknown, store: (bytes: Uint8Array, mimeType: string) => Promise<string>, totals: BackfillTotals): Promise<unknown> {
	if (Array.isArray(value)) {
		const next = await Promise.all(value.map((item) => rewriteProjected(item, store, totals)));
		return next.every((item, index) => item === value[index]) ? value : next;
	}
	if (typeof value !== "object" || value === null) return value;
	const object = value as Record<string, unknown>;
	if (object.type === "image" && typeof object.data === "string") {
		const bytes = decodeImage(object.data);
		if (bytes !== null && bytes.length > 0) {
			const sha256 = await store(bytes, typeof object.mimeType === "string" ? object.mimeType : "application/octet-stream");
			totals.pictures++;
			totals.bytesFreed += object.data.length;
			const { data: _data, ...rest } = object;
			return { ...rest, url: mediaUrl(sha256), sha256, bytes: bytes.length };
		}
		return value;
	}
	const entries = await Promise.all(Object.entries(object).map(async ([key, item]) => [key, await rewriteProjected(item, store, totals)] as const));
	return entries.every(([key, item]) => item === object[key]) ? value : Object.fromEntries(entries);
}

async function inOwner<T>(pool: Pool, owner: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
	const client = await pool.connect();
	try {
		await client.query("BEGIN");
		await client.query("SELECT set_config('pim.owner_id', $1, true)", [owner]);
		const result = await fn(client);
		await client.query("COMMIT");
		return result;
	} catch (error) {
		await client.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

/** Runs the backfill over every owner and returns what it did per table. */
export async function backfillEntryMedia(options: BackfillOptions): Promise<{ entries: BackfillTotals; transcripts: BackfillTotals; events: BackfillTotals; /** New objects written (none in a dry run). */ stored: number }> {
	const { pool, owners, dryRun = false } = options;
	const batch = Math.max(1, options.batchSize ?? 50);
	const log = options.log ?? (() => undefined);
	const result = { entries: zero(), transcripts: zero(), events: zero(), stored: 0 };
	// Every write goes through here, so `stored` counts the objects that were new.
	const objects: ObjectStore = {
		put: async (key, body, put) => {
			result.stored++;
			return options.objects.put(key, body, put);
		},
		get: (key, range) => options.objects.get(key, range),
		head: (key) => options.objects.head(key),
		delete: (key) => options.objects.delete(key),
		presign: (key, presign) => options.objects.presign(key, presign),
	};
	const media = entryMedia(objects);
	for (const owner of owners) {
		// A picture's object is written once per run however many rows show it; the object store itself answers for earlier runs.
		const known = new Set<string>();
		const store = async (bytes: Uint8Array, mimeType: string): Promise<string> => {
			const sha256 = sha256Of(bytes);
			if (dryRun || known.has(sha256)) return sha256;
			known.add(sha256);
			if ((await objects.head(mediaKey(owner, sha256))) === null) await objects.put(mediaKey(owner, sha256), bytes, { contentType: mimeType });
			return sha256;
		};

		// Entries: the records pi reads. Keyed by id, so a dry run (which changes nothing) still moves forward.
		for (let after = 0; ; ) {
			const done = await inOwner(pool, owner, async (client) => {
				const rows = (await client.query<{ id: string; record: string }>("SELECT id, record FROM pim_runtime.entries WHERE owner_id = $1 AND id > $2 AND record LIKE '%\"image\"%' AND record LIKE '%\"data\":\"%' ORDER BY id LIMIT $3", [owner, after, batch])).rows;
				for (const row of rows) {
					after = Number(row.id);
					const entry = JSON.parse(row.record) as EntryRecord;
					if (!hasInlineMedia(entry)) continue;
					result.entries.rows++;
					const next = dryRun ? entry : await media.offload(owner, entry);
					const text = JSON.stringify(next);
					result.entries.pictures += inlinePictures(entry);
					result.entries.bytesFreed += row.record.length - text.length;
					if (!dryRun) await client.query("UPDATE pim_runtime.entries SET record = $3 WHERE owner_id = $1 AND id = $2", [owner, row.id, text]);
				}
				return rows.length < batch;
			});
			log(`${owner}: entries up to ${after}: ${result.entries.rows} rows`);
			if (done) break;
		}

		// The projections: what Live and the transcript read. Their messages hold the same pictures, shown by address.
		const projections = [
			{ totals: result.transcripts, select: "SELECT stream_kind, chat_id, entry_id, message AS body FROM pim_projection.chat_transcript_projection WHERE owner_id = $1 AND (stream_kind, chat_id, entry_id) > ($2, $3, $4) AND jsonb_path_exists(message, '$.** ? (@.type == \"image\" && exists(@.data))') ORDER BY stream_kind, chat_id, entry_id LIMIT $5", keys: ["stream_kind", "chat_id", "entry_id"], update: "UPDATE pim_projection.chat_transcript_projection SET message = $5::jsonb WHERE owner_id = $1 AND stream_kind = $2 AND chat_id = $3 AND entry_id = $4" },
			{ totals: result.events, select: "SELECT topic, stream_seq::text AS stream_seq, payload AS body FROM pim_projection.live_event_log WHERE owner_id = $1 AND (topic, stream_seq) > ($2, $3::bigint) AND jsonb_path_exists(payload, '$.** ? (@.type == \"image\" && exists(@.data))') ORDER BY topic, stream_seq LIMIT $4", keys: ["topic", "stream_seq"], update: "UPDATE pim_projection.live_event_log SET payload = $4::jsonb WHERE owner_id = $1 AND topic = $2 AND stream_seq = $3::bigint" },
		];
		for (const projection of projections) {
			let last: string[] = projection.keys.length === 3 ? ["", "", ""] : ["", "0"];
			for (;;) {
				const count = await inOwner(pool, owner, async (client) => {
					const rows = (await client.query(projection.select, [owner, ...last, batch])).rows as Record<string, string>[];
					for (const row of rows) {
						last = projection.keys.map((key) => row[key]!);
						const before = JSON.stringify(row.body);
						const next = await rewriteProjected(row.body, store, projection.totals);
						if (next === row.body) continue;
						projection.totals.rows++;
						projection.totals.bytesFreed += before.length - JSON.stringify(next).length;
						if (!dryRun) await client.query(projection.update, [owner, ...last, JSON.stringify(next)]);
					}
					return rows.length;
				});
				if (count < batch) break;
			}
		}
		log(`${owner}: done`);
	}
	return result;
}

/** The command line of `scripts/backfill-entry-media.ts`: reads the deployment's variables, names the owners, and prints what it did. */
export async function runBackfillCli(args: readonly string[], env: Readonly<Record<string, string | undefined>>): Promise<void> {
	const values = (name: string) => args.flatMap((arg, index) => (arg === name && args[index + 1] ? [args[index + 1]!] : []));
	const batchSize = Number(values("--batch-size")[0] ?? 50);
	if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("--batch-size must be a positive whole number");
	const config = loadProcessConfig(env);
	const objects = objectStoreOf(config, env.PIM_S3_ACCESS_KEY && env.PIM_S3_SECRET_KEY ? { accessKeyId: env.PIM_S3_ACCESS_KEY, secretAccessKey: env.PIM_S3_SECRET_KEY } : undefined);
	const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 2 });
	try {
		const named = values("--owner");
		const owners = named.length > 0 ? named : (await pool.query<{ owner_id: string }>("SELECT DISTINCT owner_id FROM pim_runtime.partitions ORDER BY owner_id")).rows.map((row) => row.owner_id);
		const dryRun = args.includes("--dry-run");
		console.log(`${dryRun ? "Dry run: " : ""}${owners.length} owner(s), batches of ${batchSize}`);
		console.log(JSON.stringify(await backfillEntryMedia({ pool, objects, owners, batchSize, dryRun, log: (line) => console.log(line) }), null, 2));
	} finally {
		await pool.end();
	}
}
