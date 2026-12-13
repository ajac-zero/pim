#!/usr/bin/env node
// Moving a deployment between layouts (docs/operations.md, "Leaving the Compose stack for the Quickstart"):
//   pnpm --filter @pim/server exec node --import tsx ../../scripts/backup/migrate.mjs preflight [--database-url URL] [--backup-dir DIR] [--objects-mirror DIR] [--file-objects DIR]
//       [--migration-dir owner=path ...] [--quiesced] [--target-key-ids k1,k2] [--source-public-url URL] [--target-public-url URL] [--verify-hashes]
//   pnpm --filter @pim/server exec node --import tsx ../../scripts/backup/migrate.mjs transfer-objects --from mirror:<dir>|file:<dir> --to mirror:<dir>|file:<dir> [--database-url URL]
//
// `preflight` is read-only and prints one JSON report (aggregate counts and sizes, the persistence a move must carry, key-material
// dependencies by id, local-only and external state, unknowns and blockers, and a verdict). It prints no key, name, secret or
// object key. Exit status is 1 when the verdict is blocked. Connect as a superuser (as `pg_dump` does): the row-level policies
// would otherwise hide every tenant's rows from the counts. A Compose backup directory (`compose-backup.sh`: pim.pgdump,
// objects/<bucket>/, SHA256SUMS) can be inventoried without a database; pass --database-url as well (live or restored) to check
// the object rows against the bytes.
//
// `transfer-objects` copies every object between a bucket mirror directory (the shape `aws s3 sync` leaves, `compose-backup.sh`)
// and a Quickstart file object store (`PIM_OBJECT_STORE_DIR`), in either direction, verifying hashes and refusing to overwrite
// different bytes. With --database-url it also checks each object against its database row (size, SHA-256, owner) before writing.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { FileObjectStore } from "../../packages/app/src/objects.ts";
import { MirrorObjectStore } from "../../packages/ops/src/backup/objects.ts";
import { buildPreflightReport, inventoryDatabase, verifySha256Sums } from "../../packages/ops/src/backup/preflight.ts";
import { transferObjects } from "../../packages/ops/src/backup/transfer.ts";
import { loadAllMigrations } from "../../packages/ops/src/pg/migrate.ts";

const pg = createRequire(new URL("../../packages/ops/package.json", import.meta.url))("pg");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const { values, positionals } = parseArgs({
	options: {
		"database-url": { type: "string" },
		"backup-dir": { type: "string" },
		"objects-mirror": { type: "string", multiple: true, default: [] },
		"file-objects": { type: "string" },
		"migration-dir": { type: "string", multiple: true, default: [] },
		quiesced: { type: "boolean", default: false },
		"target-key-ids": { type: "string" },
		"source-public-url": { type: "string" },
		"target-public-url": { type: "string" },
		"verify-hashes": { type: "boolean", default: false },
		from: { type: "string" },
		to: { type: "string" },
	},
	allowPositionals: true,
});
const [command] = positionals;

async function expectedObjects(pool) {
	const { rows } = await pool.query("SELECT key, owner_id, size, sha256, content_type FROM pim_app.objects WHERE deleted_at IS NULL ORDER BY key");
	return rows.map((r) => ({ key: r.key, ownerId: r.owner_id, size: Number(r.size), sha256: r.sha256, contentType: r.content_type }));
}

function storeOf(spec) {
	const [kind, dir] = [spec.slice(0, spec.indexOf(":")), spec.slice(spec.indexOf(":") + 1)];
	if (!dir || (kind !== "mirror" && kind !== "file")) throw new Error(`--from/--to name a store as mirror:<dir> or file:<dir>, got ${spec}`);
	return kind === "mirror" ? new MirrorObjectStore(dir) : new FileObjectStore(dir);
}

async function main() {
	if (command === "transfer-objects") {
		if (!values.from || !values.to) throw new Error("transfer-objects needs --from and --to (mirror:<dir> or file:<dir>)");
		const from = storeOf(values.from);
		const to = storeOf(values.to);
		const pool = values["database-url"] ? new pg.Pool({ connectionString: values["database-url"], max: 1 }) : undefined;
		try {
			const expected = pool ? await expectedObjects(pool) : undefined;
			const summary = await transferObjects({ from, to, ...(expected ? { expected } : {}) });
			console.log(JSON.stringify({ copied: summary.copied.length, skippedIdentical: summary.skippedIdentical.length, bytes: summary.bytes }));
			return 0;
		} finally {
			await pool?.end();
		}
	}
	if (command !== "preflight") throw new Error("usage: migrate.mjs preflight|transfer-objects [options]; see docs/operations.md, \"Leaving the Compose stack for the Quickstart\"");

	const listings = [];
	const mirrorStores = new Map();
	for (const dir of values["objects-mirror"]) {
		const store = new MirrorObjectStore(dir);
		mirrorStores.set(dir, store);
		listings.push({ name: `mirror:${dir}`, databaseObjects: true, entries: await store.list() });
	}
	if (values["file-objects"]) {
		const store = new FileObjectStore(values["file-objects"]);
		mirrorStores.set(values["file-objects"], store);
		listings.push({ name: `file:${values["file-objects"]}`, databaseObjects: true, entries: await store.list() });
	}

	const extraIssues = [];
	if (values["backup-dir"]) {
		const dir = values["backup-dir"];
		const problems = await verifySha256Sums(dir);
		for (const p of problems) extraIssues.push({ severity: "blocker", code: "backup_checksum", message: `Backup file ${p.file} is ${p.problem}: the copy at ${dir} is not the copy that was checksummed, so nothing in it can be trusted until the cause is known`, count: 1 });
		const dump = await stat(join(dir, "pim.pgdump")).catch(() => null);
		if (!dump?.isFile()) extraIssues.push({ severity: "blocker", code: "backup_dump_missing", message: `No pim.pgdump in ${dir}: this is not a compose-backup.sh backup, or the dump was lost` });
		else extraIssues.push({ severity: "info", code: "backup_dump_present", message: `Database dump pim.pgdump present (${dump.size} bytes); restore it with pg_restore into the target PostgreSQL` });
		const objectsDir = join(dir, "objects");
		for (const entry of await readdir(objectsDir, { withFileTypes: true }).catch(() => [])) {
			if (!entry.isDirectory()) continue;
			// The same bucket passed as --objects-mirror too is listed once, as the mirror.
			if (listings.some((l) => resolve(l.name.replace(/^(mirror|backup-bucket):/, "")) === resolve(join(objectsDir, entry.name)))) continue;
			const store = new MirrorObjectStore(join(objectsDir, entry.name));
			listings.push({ name: `backup-bucket:${entry.name}`, databaseObjects: entry.name !== "celld-fleet", entries: await store.list() });
			if (entry.name === "celld-fleet") extraIssues.push({ severity: "warning", code: "celld_bucket_present", message: "The celld-fleet bucket is in this backup: deployed apps are not migrated by this tooling (see apps_not_migrated when the database is inventoried)" });
			mirrorStores.set(`backup-bucket:${entry.name}`, store);
		}
	}

	const pool = values["database-url"] ? new pg.Pool({ connectionString: values["database-url"], max: 1 }) : undefined;
	try {
		const inventory = pool ? await inventoryDatabase(pool) : undefined;
		const extra = values["migration-dir"].map((entry) => {
			const [owner, dir] = entry.split("=");
			return { owner, dir: resolve(dir) };
		});
		const expectedMigrations = values["migration-dir"].length ? await loadAllMigrations(extra) : undefined;
		const report = await buildPreflightReport({
			...(inventory ? { inventory } : {}),
			listings,
			...(expectedMigrations ? { expectedMigrations } : {}),
			quiesced: values.quiesced,
			...(values["target-key-ids"] ? { targetKeyIds: values["target-key-ids"].split(",").map((s) => s.trim()).filter(Boolean) } : {}),
			...(values["source-public-url"] ? { sourcePublicUrl: values["source-public-url"] } : {}),
			...(values["target-public-url"] ? { targetPublicUrl: values["target-public-url"] } : {}),
			...(values["verify-hashes"]
				? {
						hashOf: async (listingName, key) => {
							const store = mirrorStores.get(listingName.replace(/^(mirror|file):/, "")) ?? mirrorStores.get(listingName);
							const got = store ? await store.get(key) : null;
							return got ? sha256(got.body) : null;
						},
					}
				: {}),
		});
		report.issues.push(...extraIssues);
		if (extraIssues.some((i) => i.severity === "blocker")) report.verdict = "blocked";
		console.log(JSON.stringify(report, null, 2));
		return report.verdict === "blocked" ? 1 : 0;
	} finally {
		await pool?.end();
	}
}

process.exit(await main().catch((error) => {
	console.error(JSON.stringify({ event: "pim.migrate_failed", error: String(error?.message ?? error) }));
	return 1;
}));
