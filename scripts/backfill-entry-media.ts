/**
 * Moves the pictures that entries and projections still hold inline into the object store (`packages/server/src/entry-media-backfill.ts`).
 *
 *   node scripts/backfill-entry-media.ts [--dry-run] [--batch-size N] [--owner ID]...
 *
 * It reads the deployment's own variables (`PIM_DATABASE_URL`, `PIM_PUBLIC_URL`, `PIM_S3_*` or `PIM_OBJECT_STORE_DIR`, `PIM_S3_ACCESS_KEY` and `PIM_S3_SECRET_KEY`).
 * Owners are named with `--owner`, or else every owner the runtime holds a partition for, which needs a database role that sees every owner's rows (the one that migrates).
 * Safe to stop and to run again: finished rows no longer match, and objects are named by their hash.
 */
import { runBackfillCli } from "../packages/server/src/entry-media-backfill.ts";

await runBackfillCli(process.argv.slice(2), process.env);
