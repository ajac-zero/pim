#!/usr/bin/env node
// Moving a deployment between layouts (docs/operations.md, "Leaving the Compose stack for the Quickstart"):
//   pnpm --filter @pim/server exec node --import tsx ../../scripts/backup/migrate.mjs preflight [options]
//   pnpm --filter @pim/server exec node --import tsx ../../scripts/backup/migrate.mjs transfer-objects --from mirror:<dir>|file:<dir> --to mirror:<dir>|file:<dir> [db options]
//
// `preflight` is read-only and prints one JSON report (aggregate counts and sizes, the persistence a move must carry, key-material
// dependencies by id, local-only and external state, unknowns and blockers, and a verdict of ready, blocked or incomplete —
// incomplete means a check was not performed, so the report must not be acted on: exit 0 ready, 1 blocked, 2 incomplete). It
// prints no key, name, secret or object key. A Compose backup directory (`compose-backup.sh`: pim.pgdump, objects/<bucket>/,
// SHA256SUMS) can be inventoried without a database, but that alone is never `ready`: the authoritative inventory is a database
// (live or restored), supplied as below.
//
// `transfer-objects` copies every object between a bucket mirror directory (the shape `aws s3 sync` leaves, `compose-backup.sh`)
// and a Quickstart file object store (`PIM_OBJECT_STORE_DIR`), in either direction, verifying hashes and refusing to overwrite
// different bytes. It requires the database inventory (--database-url-env or --database-from-env): without the rows that name
// the objects, unaccounted bytes cannot be told from owned ones, so there is no mode that copies blind.
//
// Credentials never travel in argv (visible in the process list): supply the database connection through the environment, either
// `--database-url-env NAME` (the full URL in environment variable NAME) or `--database-from-env` (PIM_MIGRATION_DB_PASSWORD,
// with PIM_MIGRATION_DB_HOST defaulting to `postgres`, PIM_MIGRATION_DB_PORT 5432, PIM_MIGRATION_DB_NAME pim and
// PIM_MIGRATION_DB_USER postgres), or `--database-env-file PATH` (the superuser password read from PATH, for a one-off
// container with the deployment's .env mounted read-only — the form the runbook uses). Failures print only a stable code, never the underlying error: exception text carries object
// keys and connection details that do not belong in a log.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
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
		"database-url-env": { type: "string" },
		"database-from-env": { type: "boolean", default: false },
		"database-env-file": { type: "string" },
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

/** A failure carrying only its stable code: the CLI prints the code, never the message it was built from. */
class CodedError extends Error {
	constructor(code) {
		super(code);
		this.code = code;
	}
}

/** Maps an arbitrary failure to a stable code without leaking its text (which names object keys or carries connection details). */
function classify(error) {
	if (error instanceof CodedError) return error.code;
	const message = String(error?.message ?? error);
	if (/does not match the database|changed size while it was listed|did not scrape|does not hold the object/.test(message)) return "object_mismatch";
	if (/no longer holds it|does not hold it/.test(message)) return "object_missing";
	if (/refusing to overwrite/.test(message)) return "destination_conflict";
	if (/mixed ownership/.test(message)) return "mixed_ownership";
	if (/does not name as an object|lists .* twice|name .* twice/.test(message)) return "unaccounted_objects";
	if (/Unsafe object key|resolves outside|leaves the mirror|leaves the store/.test(message) || /Invalid object key/.test(message)) return "unsafe_path";
	if (/overlapping|same store/.test(message)) return "overlapping_paths";
	if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|28P01|28000|password authentication/.test(message) || ["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT"].includes(error?.code)) return "connection_failed";
	if (/SHA256SUMS|backup/i.test(message)) return "backup_unreadable";
	return "operation_failed";
}

/** The database URL from an env file (mounted read-only into a one-off container): the superuser password is read here, never passed in argv. */
async function databaseUrlFromEnvFile(path) {
	const text = await readFile(path, "utf8").catch(() => { throw new CodedError("database_env_missing"); });
	const valuesFile = Object.fromEntries(text.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#") && line.includes("=")).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
	const password = valuesFile.PIM_MIGRATION_DB_PASSWORD || valuesFile.POSTGRES_SUPERUSER_PASSWORD;
	if (!password) throw new CodedError("database_env_missing");
	const user = process.env.PIM_MIGRATION_DB_USER || "postgres";
	const host = process.env.PIM_MIGRATION_DB_HOST || "postgres";
	const port = process.env.PIM_MIGRATION_DB_PORT || "5432";
	const name = process.env.PIM_MIGRATION_DB_NAME || "pim";
	return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(name)}`;
}

async function resolvedDatabaseUrl() {
	if (values["database-env-file"]) return databaseUrlFromEnvFile(values["database-env-file"]);
	return databaseUrl();
}

function databaseUrl() {
	if (values["database-url-env"]) {
		const url = process.env[values["database-url-env"]];
		if (!url) throw new CodedError("database_env_missing");
		return url;
	}
	if (values["database-from-env"]) {
		const password = process.env.PIM_MIGRATION_DB_PASSWORD;
		if (!password) throw new CodedError("database_env_missing");
		const user = process.env.PIM_MIGRATION_DB_USER || "postgres";
		const host = process.env.PIM_MIGRATION_DB_HOST || "postgres";
		const port = process.env.PIM_MIGRATION_DB_PORT || "5432";
		const name = process.env.PIM_MIGRATION_DB_NAME || "pim";
		return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(name)}`;
	}
	return undefined;
}

async function expectedObjects(pool) {
	const { rows } = await pool.query("SELECT key, owner_id, size, sha256, content_type FROM pim_app.objects WHERE deleted_at IS NULL ORDER BY key");
	return rows.map((r) => ({ key: r.key, ownerId: r.owner_id, size: Number(r.size), sha256: r.sha256, contentType: r.content_type }));
}

function parseStoreSpec(spec, flag) {
	const at = spec?.indexOf(":");
	const kind = at > 0 ? spec.slice(0, at) : "";
	const dir = at > 0 ? spec.slice(at + 1) : "";
	if ((kind !== "mirror" && kind !== "file") || !dir) throw new CodedError("bad_store_spec");
	return { kind, dir, store: kind === "mirror" ? new MirrorObjectStore(dir) : new FileObjectStore(dir) };
}

/** The canonical directory a spec names, with symlinks resolved on the longest existing prefix, for overlap checks. */
async function canonicalDir(dir) {
	let current = resolve(dir);
	const rest = [];
	for (;;) {
		const real = await realpath(current).catch(() => undefined);
		if (real !== undefined) return rest.length ? join(real, ...rest.reverse()) : real;
		const parent = dirname(current);
		if (parent === current) return resolve(dir);
		rest.push(basename(current));
		current = parent;
	}
}

const inside = (root, path) => path === root || path.startsWith(root + sep);

async function transfer() {
	if (!values.from || !values.to) throw new CodedError("bad_store_spec");
	const from = parseStoreSpec(values.from, "--from");
	const to = parseStoreSpec(values.to, "--to");
	const [fromDir, toDir] = await Promise.all([canonicalDir(from.dir), canonicalDir(to.dir)]);
	if (inside(fromDir, toDir) || inside(toDir, fromDir)) throw new CodedError("overlapping_paths");
	const url = await resolvedDatabaseUrl();
	if (!url) throw new CodedError("database_required");
	const pool = new pg.Pool({ connectionString: url, max: 1 });
	try {
		const expected = await expectedObjects(pool);
		const summary = await transferObjects({ from: from.store, to: to.store, expected });
		console.log(JSON.stringify({ copied: summary.copied.length, skippedIdentical: summary.skippedIdentical.length, bytes: summary.bytes }));
		return 0;
	} finally {
		await pool.end().catch(() => undefined);
	}
}

async function preflight() {
	const listings = [];
	const storesByLabel = new Map();
	for (const dir of values["objects-mirror"]) {
		const label = `mirror:${basename(resolve(dir))}`;
		const store = new MirrorObjectStore(dir);
		storesByLabel.set(label, store);
		listings.push({ name: label, databaseObjects: true, entries: await store.list() });
	}
	if (values["file-objects"]) {
		const label = `file:${basename(resolve(values["file-objects"]))}`;
		const store = new FileObjectStore(values["file-objects"]);
		storesByLabel.set(label, store);
		listings.push({ name: label, databaseObjects: true, entries: await store.list() });
	}

	const extraIssues = [];
	if (values["backup-dir"]) {
		const dir = values["backup-dir"];
		for (const problem of await verifySha256Sums(dir)) extraIssues.push({ severity: "blocker", code: "backup_checksum", message: `Backup file ${basename(problem.file)} is ${problem.problem}: the copy is not the copy that was checksummed, so nothing in it can be trusted until the cause is known`, count: 1 });
		const dump = await stat(join(dir, "pim.pgdump")).catch(() => null);
		if (!dump?.isFile()) extraIssues.push({ severity: "blocker", code: "backup_dump_missing", message: "No pim.pgdump in the backup directory: this is not a compose-backup.sh backup, or the dump was lost" });
		else extraIssues.push({ severity: "info", code: "backup_dump_present", message: `Database dump pim.pgdump present (${dump.size} bytes); restore it with pg_restore into the target PostgreSQL` });
		const objectsDir = join(dir, "objects");
		for (const entry of await readdir(objectsDir, { withFileTypes: true }).catch(() => [])) {
			if (!entry.isDirectory()) continue;
			if (listings.some((l) => l.name === `mirror:${entry.name}`)) continue;
			const label = `backup-bucket:${entry.name}`;
			const store = new MirrorObjectStore(join(objectsDir, entry.name));
			storesByLabel.set(label, store);
			listings.push({ name: label, databaseObjects: entry.name !== "celld-fleet", entries: await store.list() });
			if (entry.name === "celld-fleet") extraIssues.push({ severity: "warning", code: "celld_bucket_present", message: "The celld-fleet bucket is in this backup: deployed apps are not migrated by this tooling (see apps_not_migrated when the database is inventoried)" });
		}
	}

	const url = await resolvedDatabaseUrl();
	const pool = url ? new pg.Pool({ connectionString: url, max: 1 }) : undefined;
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
							const store = storesByLabel.get(listingName);
							const got = store ? await store.get(key) : null;
							return got ? sha256(got.body) : null;
						},
					}
				: {}),
		});
		report.issues.push(...extraIssues);
		if (extraIssues.some((i) => i.severity === "blocker")) report.verdict = "blocked";
		console.log(JSON.stringify(report, null, 2));
		return report.verdict === "ready" ? 0 : report.verdict === "blocked" ? 1 : 2;
	} finally {
		await pool?.end().catch(() => undefined);
	}
}

async function main() {
	if (command === "transfer-objects") return transfer();
	if (command === "preflight") return preflight();
	throw new CodedError("usage");
}

process.exit(await main().catch((error) => {
	console.error(JSON.stringify({ event: "pim.migrate_failed", code: classify(error) }));
	return 1;
}));
