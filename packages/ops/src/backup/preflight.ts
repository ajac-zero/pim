import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import type { ListedObject } from "./objects.ts";

export type PreflightIssue = {
	readonly severity: "blocker" | "warning" | "info";
	readonly code: string;
	readonly message: string;
	/** How many rows, objects or files the issue covers, when that is the useful form. Never a key, a name or a value. */
	readonly count?: number;
};

export type TableInventory = {
	readonly schema: string;
	readonly table: string;
	/** Bytes on disk including indexes and toast, from the catalog. */
	readonly bytes: number;
	/** Live rows as the planner estimates them (`reltuples`): cheap on a big database, and labelled an estimate because it can lag. */
	readonly estimatedRows: number;
};

export type ObjectListing = {
	readonly name: string;
	/** This listing is the bucket the database's object rows describe, so the two are checked against each other. */
	readonly databaseObjects?: boolean;
	readonly entries: readonly ListedObject[];
};

export type PreflightReport = {
	readonly format: 1;
	readonly generatedAt: string;
	/**
	 * What the numbers are a snapshot of. The database half is read in one read-only repeatable-read transaction, so its counts agree
	 * with each other; they are still a moving deployment's counts unless the operator stopped the writers (`quiesced`), which this
	 * tool cannot do and never claims: a backup taken from a running stack (the Compose `pg_dump` and the bucket copy are not one
	 * instant) can disagree with itself, and that disagreement is reported, not hidden.
	 */
	readonly consistency: { readonly mode: "read_only_snapshot"; readonly quiesced: boolean; readonly otherBackends: number | null };
	/**
	 * `ready` is actionable: every check below was actually performed (a quiesced copy, a visible database, a listing for its
	 * object rows with hashes verified, the target key ring checked, the migration ledger compared) and none of them blocked.
	 * `incomplete` means the inventory ran but a check was not performed, so "no blockers found" would be a claim nobody made:
	 * the codes name each missing check. `blocked` means a performed check found a blocker. Only `ready` may be acted on.
	 */
	readonly verdict: "ready" | "blocked" | "incomplete";
	/** Codes of the checks that were not performed, empty exactly when the verdict is not `incomplete` for a missing check. */
	readonly incomplete: readonly string[];
	readonly database?: {
		readonly sizeBytes: number;
		readonly serverVersion: string;
		readonly settings: { readonly fsync: string; readonly fullPageWrites: string; readonly synchronousCommit: string };
		readonly tables: readonly TableInventory[];
		readonly totalTableBytes: number;
		/** Exact counts for the tables the migration's correctness rests on, each present only when the table is. */
		readonly counts: Readonly<Record<string, number>>;
		readonly accountsByStatus: Readonly<Record<string, number>>;
		readonly objectsByPurpose: Readonly<Record<string, { readonly objects: number; readonly bytes: number }>>;
		readonly approvalsByState: Readonly<Record<string, number>>;
		readonly operationsByStatus: Readonly<Record<string, number>>;
		readonly schedules: { readonly enabled: number; readonly overdue: number; readonly dueWorkArmedOverdue: number };
		readonly providersByKind: Readonly<Record<string, number>>;
		readonly connectorsByKind: Readonly<Record<string, number>>;
		/** Sealed secrets by the key that wrapped them: counts and key ids only, never a value or a ciphertext. */
		readonly sealed: {
			readonly byKeyId: Readonly<Record<string, number>>;
			readonly legacyAppCredentials: number;
			readonly unknownFormat: number;
		};
		readonly migrations: { readonly applied: readonly number[]; readonly highest: number | null };
		/** Who the inventory connected as, and whether that login can actually see tenant rows (row-level security hides them from any other login). */
		readonly visibility: { readonly currentUser: string; readonly superuser: boolean; readonly bypassRls: boolean };
		/** How many live object rows the database names. The rows themselves stay out of the report: a key names its owner. */
		readonly objectRows: number;
	};
	readonly objectListings: readonly {
		readonly name: string;
		readonly objects: number;
		readonly bytes: number;
		/** Objects grouped by a fingerprint of the key's first segment (the owner), so per-owner totals are visible without naming anyone. */
		readonly byOwnerFingerprint: Readonly<Record<string, { readonly objects: number; readonly bytes: number }>>;
	}[];
	/** The key-encryption key ids the sealed secrets need on the target, named so the operator can tell a missing one from a present one. */
	readonly requiredKeyIds: readonly string[];
	readonly issues: readonly PreflightIssue[];
};

/** A short public fingerprint of an owner id, as the backup manifest fingerprints a key: it groups without naming. */
export const ownerFingerprint = (ownerId: string) => createHash("sha256").update("pim.preflight-owner.v1").update(ownerId).digest("hex").slice(0, 12);

type Client = PoolClient;

async function exists(client: Client, regclass: string): Promise<boolean> {
	return (await client.query("SELECT to_regclass($1) AS t", [regclass])).rows[0].t !== null;
}

async function countBy(client: Client, sql: string): Promise<Record<string, number>> {
	const out: Record<string, number> = {};
	for (const row of (await client.query(sql)).rows) out[String(row.k)] = Number(row.n);
	return out;
}

/** Columns that hold a sealed secret, as written by `@pim/app`'s sealing: the provider, connector and ChatGPT credentials. Key ids are read from the stored string's shape; the values never leave the count. */
const SEALED_COLUMNS: readonly { readonly table: string; readonly column: string }[] = [
	{ table: "pim_app.providers", column: "secret" },
	{ table: "pim_app.connectors", column: "credential" },
	{ table: "pim_app.connectors", column: "event_secret" },
	{ table: "pim_app.chatgpt_credentials", column: "secret" },
	{ table: "pim_app.chatgpt_credentials", column: "pending" },
];

/** Tables whose exact row counts a migration decision rests on. A missing one is reported, never guessed. */
const EXACT_COUNT_TABLES = [
	"pim_app.accounts",
	"pim_app.agents",
	"pim_app.conversations",
	"pim_app.memories",
	"pim_app.notes",
	"pim_app.objects",
	"pim_app.approvals",
	"pim_app.schedules",
	"pim_app.providers",
	"pim_app.connectors",
	"pim_app.computers",
	"pim_app.artifacts",
	"pim_app.published_artifacts",
	"pim_app.external_operations",
	"pim_ops.external_operations",
	"pim_ops.due_work",
	"pim_ops.remote_threads",
	"pim_ops.secret_envelopes",
] as const;

export type DatabaseInventory = {
	readonly database: NonNullable<PreflightReport["database"]>;
	/** The live object rows, for joining against a listing: callers aggregate them, never print them whole. */
	readonly objectRows: readonly { readonly key: string; readonly ownerId: string; readonly size: number; readonly sha256: string; readonly contentType: string }[];
	/** Applied migration checksums by number, for comparison with the shipped files without putting them in the report. */
	readonly appliedChecksums: Readonly<Record<number, string>>;
	readonly otherBackends: number;
	readonly issues: PreflightIssue[];
};

/**
 * Reads everything the database half of a migration needs, in one read-only repeatable-read transaction: the size of every table,
 * exact counts for the tables that matter, the object rows the bytes will be checked against, the sealed secrets by wrapping key,
 * the migration ledger, and whether anything else is connected (so a caller cannot mistake this snapshot for a quiet deployment).
 * It writes nothing and reads no secret value: sealed columns are counted by shape in SQL, separately from being opened.
 */
export async function inventoryDatabase(pool: Pool): Promise<DatabaseInventory> {
	const issues: PreflightIssue[] = [];
	const client = await pool.connect();
	try {
		await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
		const sizeBytes = Number((await client.query("SELECT pg_database_size(current_database()) AS n")).rows[0].n);
		const serverVersion = String((await client.query("SHOW server_version")).rows[0].server_version);
		const setting = async (name: string) => String((await client.query(`SHOW ${name}`)).rows[0][name]);
		const settings = { fsync: await setting("fsync"), fullPageWrites: await setting("full_page_writes"), synchronousCommit: await setting("synchronous_commit") };
		for (const [label, value] of [["fsync", settings.fsync], ["full_page_writes", settings.fullPageWrites], ["synchronous_commit", settings.synchronousCommit]] as const) {
			if (value !== "on") issues.push({ severity: "blocker", code: "durability_off", message: `${label} is ${value} on the source: a backup from it cannot be trusted to survive a crash, and the target must not copy the setting` });
		}
		const otherBackends = Number((await client.query("SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'")).rows[0].n);
		const visibilityRow = (await client.query("SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser, (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass")).rows[0];
		const visibility = { currentUser: String(visibilityRow.u), superuser: visibilityRow.superuser === true, bypassRls: visibilityRow.bypass === true };

		const tables: TableInventory[] = (await client.query(
			`SELECT n.nspname AS schema, c.relname AS table, pg_total_relation_size(c.oid) AS bytes, GREATEST(c.reltuples, 0)::bigint AS estimated_rows
			 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			 WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('pim_app', 'pim_runtime', 'pim_forge', 'pim_projection', 'pim_ops', 'public')
			 ORDER BY n.nspname, c.relname`,
		)).rows.map((r) => ({ schema: r.schema, table: r.table, bytes: Number(r.bytes), estimatedRows: Number(r.estimated_rows) }));

		const counts: Record<string, number> = {};
		for (const table of EXACT_COUNT_TABLES) {
			if (await exists(client, table)) counts[table] = Number((await client.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
			else issues.push({ severity: table === "pim_app.accounts" || table === "pim_app.objects" ? "blocker" : "warning", code: "table_missing", message: `${table} is not in this database, so its rows cannot be counted or migrated` });
		}

		// Row-level security can make a login count zero rows in a populated table. The catalog estimate cannot be hidden the
		// same way, so a table the planner believes is populated while the count sees none is a visibility failure, not an empty table.
		for (const table of ["pim_app.accounts", "pim_app.objects"] as const) {
			const estimated = tables.find((row) => `${row.schema}.${row.table}` === table)?.estimatedRows ?? 0;
			if (estimated > 0 && counts[table] === 0) issues.push({ severity: "blocker", code: "db_visibility_counts_disagree", message: `${table} appears populated in the catalog (about ${estimated} rows) but counts as empty through this login: row-level security is hiding tenant rows from the inventory, so its counts cannot be trusted. Connect as the superuser, as pg_dump does`, count: estimated });
		}

		const accountsByStatus: Record<string, number> = {};
		if (counts["pim_app.accounts"] !== undefined) Object.assign(accountsByStatus, await countBy(client, "SELECT status AS k, count(*) AS n FROM pim_app.accounts GROUP BY status"));

		const objectsByPurpose: Record<string, { objects: number; bytes: number }> = {};
		const objects: DatabaseInventory["objectRows"][number][] = [];
		if (counts["pim_app.objects"] !== undefined) {
			for (const row of (await client.query("SELECT purpose AS k, count(*) AS n, sum(size) AS bytes FROM pim_app.objects WHERE deleted_at IS NULL GROUP BY purpose")).rows) objectsByPurpose[String(row.k)] = { objects: Number(row.n), bytes: Number(row.bytes ?? 0) };
			objects.push(...(await client.query("SELECT key, owner_id, size, sha256, content_type FROM pim_app.objects WHERE deleted_at IS NULL ORDER BY key")).rows.map((r) => ({ key: r.key, ownerId: r.owner_id, size: Number(r.size), sha256: r.sha256, contentType: r.content_type })));
		}

		const approvalsByState = counts["pim_app.approvals"] !== undefined ? await countBy(client, "SELECT state AS k, count(*) AS n FROM pim_app.approvals GROUP BY state") : {};
		const operationsByStatus: Record<string, number> = {};
		if (counts["pim_ops.external_operations"] !== undefined) for (const [k, n] of Object.entries(await countBy(client, "SELECT status AS k, count(*) AS n FROM pim_ops.external_operations GROUP BY status"))) operationsByStatus[`ops:${k}`] = n;
		if (counts["pim_app.external_operations"] !== undefined) for (const [k, n] of Object.entries(await countBy(client, "SELECT state AS k, count(*) AS n FROM pim_app.external_operations GROUP BY state"))) operationsByStatus[`app:${k}`] = n;

		const schedules = {
			enabled: counts["pim_app.schedules"] !== undefined ? Number((await client.query("SELECT count(*) AS n FROM pim_app.schedules WHERE enabled")).rows[0].n) : 0,
			overdue: counts["pim_app.schedules"] !== undefined ? Number((await client.query("SELECT count(*) AS n FROM pim_app.schedules WHERE enabled AND next_run_at IS NOT NULL AND next_run_at <= now()")).rows[0].n) : 0,
			dueWorkArmedOverdue: counts["pim_ops.due_work"] !== undefined ? Number((await client.query("SELECT count(*) AS n FROM pim_ops.due_work WHERE state = 'armed' AND next_due_at_ms <= $1", [Date.now()])).rows[0].n) : 0,
		};
		const providersByKind = counts["pim_app.providers"] !== undefined ? await countBy(client, "SELECT kind AS k, count(*) AS n FROM pim_app.providers GROUP BY kind") : {};
		const connectorsByKind = counts["pim_app.connectors"] !== undefined ? await countBy(client, "SELECT kind AS k, count(*) AS n FROM pim_app.connectors GROUP BY kind") : {};

		const byKeyId: Record<string, number> = {};
		let legacyAppCredentials = 0;
		let unknownFormat = 0;
		for (const { table, column } of SEALED_COLUMNS) {
			if (!(await exists(client, table))) continue;
			const columnExists = (await client.query("SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3", [table.split(".")[0], table.split(".")[1], column])).rows.length > 0;
			if (!columnExists) continue;
			for (const row of (await client.query(`SELECT CASE WHEN ${column} LIKE 'pimenc%' THEN 'pimenc' WHEN ${column} LIKE 'sealed:v1:%' THEN 'legacy' ELSE 'unknown' END AS k, count(*) AS n FROM ${table} WHERE ${column} IS NOT NULL GROUP BY 1`)).rows) {
				if (row.k === "legacy") legacyAppCredentials += Number(row.n);
				else if (row.k === "unknown") unknownFormat += Number(row.n);
				else {
					for (const kid of (await client.query(`SELECT split_part(${column}, '.', 2) AS encoded, count(*) AS n FROM ${table} WHERE ${column} LIKE 'pimenc%' GROUP BY 1`)).rows) {
						let keyId = "?";
						try {
							keyId = Buffer.from(String(kid.encoded), "base64url").toString("utf8");
						} catch {
							keyId = "?";
						}
						byKeyId[keyId] = (byKeyId[keyId] ?? 0) + Number(kid.n);
					}
				}
			}
		}
		if (unknownFormat > 0) issues.push({ severity: "blocker", code: "sealed_unknown_format", message: `${unknownFormat} sealed values are in neither the current envelope format nor the legacy one; they cannot be read after a move and their format must be understood first`, count: unknownFormat });
		if (legacyAppCredentials > 0) issues.push({ severity: "warning", code: "sealed_legacy", message: `${legacyAppCredentials} sealed values use the legacy Cloudflare-era key (APP_CREDENTIALS_KEY): the target needs that key as well, or they stay unreadable`, count: legacyAppCredentials });
		if (counts["pim_ops.secret_envelopes"]) issues.push({ severity: "warning", code: "legacy_envelopes_present", message: `${counts["pim_ops.secret_envelopes"]} rows sit in the import-landing secret_envelopes table, which no current release reads: confirm nothing still needs them before leaving them behind`, count: counts["pim_ops.secret_envelopes"] });

		const appliedRows = (await exists(client, "public.pim_schema_migrations")) ? (await client.query("SELECT number, checksum FROM public.pim_schema_migrations ORDER BY number")).rows : [];
		const applied = appliedRows.map((r) => Number(r.number)) as number[];
		const appliedChecksums: Record<number, string> = Object.fromEntries(appliedRows.map((r) => [Number(r.number), String(r.checksum)]));
		if (applied.length === 0) issues.push({ severity: "blocker", code: "no_migrations", message: "The migration ledger is empty or absent: this is not a migrated Pim database, and there is nothing to move" });

		return {
			issues,
			database: {
				sizeBytes,
				serverVersion,
				settings,
				tables,
				totalTableBytes: tables.reduce((sum, t) => sum + t.bytes, 0),
				counts,
				accountsByStatus,
				objectsByPurpose,
				approvalsByState,
				operationsByStatus,
				schedules,
				providersByKind,
				connectorsByKind,
				sealed: { byKeyId, legacyAppCredentials, unknownFormat },
				migrations: { applied, highest: applied.length ? applied.at(-1)! : null },
				visibility,
				objectRows: objects.length,
			},
			objectRows: objects,
			appliedChecksums,
			otherBackends,
		};
	} finally {
		await client.query("ROLLBACK").catch(() => undefined);
		client.release();
	}
}

/**
 * What a move to the Quickstart must carry, must re-create, and leaves behind. This is the checklist the Compose stack's own files
 * imply (its volumes, profiles and environment), stated once so a preflight can point at it instead of each operator rediscovering
 * a volume after the move. Entries are added as issues: blockers must be settled before the move, warnings and unknowns are the
 * things to confirm, and `info` entries are the parts that are fine precisely because they are re-created rather than carried.
 */
function staticCatalogIssues(input: {
	readonly counts: Readonly<Record<string, number>>;
	readonly computers: number;
	readonly publishedArtifacts: number;
}): PreflightIssue[] {
	const issues: PreflightIssue[] = [
		{ severity: "info", code: "carries_postgres", message: "Carries: the PostgreSQL database (accounts, chats, agents, memory, approvals, schedules, object rows and sealed credentials), as one logical dump or one physical backup" },
		{ severity: "info", code: "carries_objects", message: "Carries: every object in the pim-objects bucket (images, files, app files and note snapshots), re-laid-out into the Quickstart's file object store by the transfer command" },
		{ severity: "info", code: "recreated_tls", message: "Re-created, not carried: TLS certificates and Caddy's data (the Quickstart's Caddy obtains its own for the target name); point DNS at the target only when it is verified" },
		{ severity: "info", code: "recreated_web_releases", message: "Re-created, not carried: the web app's releases in the pim-web volume (the target's web image publishes its own; an open page on the old release needs one reload)" },
		{ severity: "info", code: "nats_stateless", message: "Not carried, by design: NATS holds no durable state in either stack (core NATS, no JetStream; missed hints are recovered from PostgreSQL by cursor), so the Quickstart's in-process bus loses nothing" },
		{ severity: "warning", code: "local_only_unknown", message: "Unknown from the database alone: host-local state the database never sees — the OpenShell gateway's directory on the Docker host (/var/lib/pim-openshell), NATS and Caddy data beyond certificates, and Prometheus/Grafana data. If any profile beyond the core ran (coding, coding-box, computer, observability), inventory its volume by hand; none of it is in a Compose backup today" },
		{ severity: "warning", code: "public_url_bound", message: "Bound to the public address: passkey credentials (the WebAuthn relying-party id is the host name), OAuth connector redirect URIs, and Web Push subscriptions (bound to the VAPID key pair in the environment, which must be carried unchanged or every device must re-subscribe). Keep the same host name, or re-register passkeys and reconnect providers after the move" },
	];
	if (input.computers > 0) issues.push({ severity: "warning", code: "paired_computers", message: `${input.computers} paired computer(s): their files live on the computers themselves (or in the pim-files / pim-computer-home volumes for a same-host computer), not in the database or the bucket, so none of it moves. Re-pair each computer to the target after the cutover`, count: input.computers });
	if (input.publishedArtifacts > 0) issues.push({ severity: "warning", code: "apps_not_migrated", message: `${input.publishedArtifacts} published app(s): deployed apps (the celld bucket, the deploy broker's state volume and its audit log) are not part of this migration, so a moved space's apps stop answering until they are redeployed to the target by a later step`, count: input.publishedArtifacts });
	const remoteThreads = input.counts["pim_ops.remote_threads"] ?? 0;
	if (remoteThreads > 0) issues.push({ severity: "warning", code: "remote_coding_threads", message: `${remoteThreads} adopted remote coding thread(s): their sandboxes live on the coding gateway, not in the database, and are adopted by remote id only. Coding workspaces do not move with this migration`, count: remoteThreads });
	return issues;
}

export type PreflightInput = {
	readonly inventory?: DatabaseInventory;
	readonly listings?: readonly ObjectListing[];
	readonly expectedMigrations?: readonly { readonly number: number; readonly checksum: string }[];
	/** The operator stopped every writer (all roles, celld, the deploy broker, computers) before taking the copy the inventory reads. */
	readonly quiesced?: boolean;
	/** The key ids the target's key ring holds (`PIM_KEK_<id>` names), checked against what the sealed secrets require. */
	readonly targetKeyIds?: readonly string[];
	/** The source and target public URLs, when known: passkeys and OAuth callbacks are bound to the host name. */
	readonly sourcePublicUrl?: string;
	readonly targetPublicUrl?: string;
	/** Reads an object's bytes to hash them, for a listing whose bytes are at hand: turns a size check into a corruption check. */
	readonly hashOf?: (listingName: string, key: string) => Promise<string | null>;
};

const INCOMPLETE_MESSAGES: Readonly<Record<string, string>> = {
	missing_database_inventory: "No database was inventoried: an object listing or a backup directory alone cannot judge a move, because the rows that name the objects, accounts and sealed credentials are the authoritative inventory. Pass a database connection (live or restored)",
	not_quiesced: "The copy was not taken from a quiet source (writers stopped, or a restored database nothing writes to): its database and object halves may disagree in ways no check can prove away. Retake it quiesced before acting on a ready verdict",
	insufficient_db_visibility: "The inventory login is neither a superuser nor BYPASSRLS, so row-level security may be hiding tenant rows from every count: the numbers are a lower bound, not an inventory. Connect as the superuser, as pg_dump does",
	listing_missing: "No listing of the objects the database names was supplied, so missing, extra or corrupt bytes cannot be told apart. List the bucket (or file store) the rows describe",
	hashes_not_verified: "Object sizes were compared but bytes were not hashed, so corruption that keeps the size is invisible. Verify hashes for the listing the database names",
	keyring_not_checked: "The target key ring was not named, so whether its PIM_KEK_<id> values can open the sealed credentials is unchecked. Name the target key ids",
	ledger_not_checked: "The migration ledger was not compared with this code's migrations, so an unknown or edited history would pass unnoticed. Supply the expected migrations",
};

/**
 * Joins a database inventory and any object listings into one report with a verdict. `ready` means every check was performed and
 * none blocked (see the verdict field); it is still not a promise that the target's environment is complete, or that anything
 * outside the database and the listed buckets was accounted for — those stay listed as warnings and unknowns.
 */
export async function buildPreflightReport(input: PreflightInput): Promise<PreflightReport> {
	const issues: PreflightIssue[] = [];
	const inventory = input.inventory;
	if (inventory) issues.push(...inventory.issues);
	const db = inventory?.database;

	const objectListings: PreflightReport["objectListings"][number][] = [];
	for (const listing of input.listings ?? []) {
		const byOwnerFingerprint: Record<string, { objects: number; bytes: number }> = {};
		let bytes = 0;
		for (const entry of listing.entries) {
			bytes += entry.size;
			const fp = ownerFingerprint(entry.key.split("/")[0] ?? "");
			const group = (byOwnerFingerprint[fp] ??= { objects: 0, bytes: 0 });
			group.objects += 1;
			group.bytes += entry.size;
		}
		objectListings.push({ name: listing.name, objects: listing.entries.length, bytes, byOwnerFingerprint });
	}

	if (input.listings?.length && !db) issues.push({ severity: "warning", code: "no_database_inventory", message: "Object listings were checked only against themselves: without a database inventory, objects whose rows are missing and rows whose bytes are missing cannot be told apart. Inventory the restored or live database as well" });

	if (db) {
		for (const listing of input.listings ?? []) {
			if (!listing.databaseObjects) continue;
			const byKey = new Map(listing.entries.map((e) => [e.key, e]));
			const missing: string[] = [];
			const wrongSize: string[] = [];
			const wrongOwner: string[] = [];
			for (const row of inventory.objectRows) {
				const found = byKey.get(row.key);
				if (!found) missing.push(row.key);
				else if (found.size !== row.size) wrongSize.push(row.key);
				else if (row.key.split("/")[0] !== row.ownerId) wrongOwner.push(row.key);
			}
			const named = new Set(inventory.objectRows.map((o) => o.key));
			const orphans = listing.entries.filter((e) => !named.has(e.key));
			if (missing.length > 0) issues.push({ severity: "blocker", code: "objects_missing_bytes", message: `${missing.length} object(s) the database names have no bytes in ${listing.name}: the move would strand their rows. The copy is torn or incomplete; stop the writers and take it again`, count: missing.length });
			if (wrongSize.length > 0) issues.push({ severity: "blocker", code: "objects_size_mismatch", message: `${wrongSize.length} object(s) in ${listing.name} differ in size from their database row: the copy mixes moments or a file is corrupt`, count: wrongSize.length });
			if (wrongOwner.length > 0) issues.push({ severity: "blocker", code: "objects_mixed_ownership", message: `${wrongOwner.length} object key(s) sit under a different owner than their database row records: refusing to treat the copy as one space's objects`, count: wrongOwner.length });
			if (orphans.length > 0) issues.push({ severity: "blocker", code: "objects_orphaned_bytes", message: `${orphans.length} unaccounted object(s) in ${listing.name} have no database row (a torn copy taken while writes were in flight, or another bucket's files): the transfer refuses them too, so the copy and the database disagree about what a space owns and the move stops until the copy is retaken from a quiet source`, count: orphans.length });
			if (input.hashOf) {
				let corrupt = 0;
				for (const row of inventory.objectRows) {
					if (!byKey.has(row.key)) continue;
					const digest = await input.hashOf(listing.name, row.key);
					if (digest !== null && digest !== row.sha256) corrupt += 1;
				}
				if (corrupt > 0) issues.push({ severity: "blocker", code: "objects_corrupt", message: `${corrupt} object(s) in ${listing.name} hash differently from their database row: the bytes are corrupt`, count: corrupt });
			}
		}
		if (input.expectedMigrations) {
			const applied = new Map(db.migrations.applied.map((n) => [n, n]));
			const expected = new Map(input.expectedMigrations.map((m) => [m.number, m.checksum]));
			const notApplied = [...expected.keys()].filter((n) => !applied.has(n));
			const unknown = db.migrations.applied.filter((n) => !expected.has(n));
			if (notApplied.length > 0) issues.push({ severity: "blocker", code: "migrations_ahead_of_code", message: `The database is missing ${notApplied.length} migration(s) this code expects (highest missing ${Math.max(...notApplied)}): restore into a database at least this new, or migrate the target before use`, count: notApplied.length });
			if (unknown.length > 0) issues.push({ severity: "blocker", code: "migration_history_unrecognized", message: `${unknown.length} applied migration(s) are not in this code's history (highest ${Math.max(...unknown)}): the database was migrated by something else or something newer, and a move to this code cannot be judged safe from its ledger. Use target code at least as new as the source`, count: unknown.length });
			const mismatched = input.expectedMigrations.filter((m) => applied.has(m.number) && inventory.appliedChecksums[m.number] !== undefined && inventory.appliedChecksums[m.number] !== m.checksum);
			if (mismatched.length > 0) issues.push({ severity: "blocker", code: "migration_checksum_mismatch", message: `${mismatched.length} applied migration(s) have different checksums in this database than in this code's files (first ${mismatched[0]!.number}): history was edited after applying, which the migrator also refuses. Restore from a backup taken by unedited code`, count: mismatched.length });
		}
		issues.push(...staticCatalogIssues({ counts: db.counts, computers: db.counts["pim_app.computers"] ?? 0, publishedArtifacts: db.counts["pim_app.published_artifacts"] ?? 0 }));
		if (schedulesOverdue(db)) issues.push({ severity: "info", code: "schedules_overdue", message: `${db.schedules.overdue + db.schedules.dueWorkArmedOverdue} schedule(s) are due or overdue: the post-restore safety pass records them as missed and recomputes the next time, so nothing fires as a catch-up on the target` });
	} else {
		issues.push(...staticCatalogIssues({ counts: {}, computers: 0, publishedArtifacts: 0 }));
	}

	const requiredKeyIds = db ? [...new Set([...Object.keys(db.sealed.byKeyId), ...(db.sealed.legacyAppCredentials > 0 ? ["legacy-app-credentials"] : [])])].sort() : [];
	if (db && requiredKeyIds.length > 0) {
		if (input.targetKeyIds) {
			const held = new Set(input.targetKeyIds);
			const missing = requiredKeyIds.filter((id) => !held.has(id));
			if (missing.length > 0) issues.push({ severity: "blocker", code: "key_material_missing", message: `Sealed secrets need key id(s) ${missing.join(", ")} that the target key ring does not hold: carry PIM_KEK_${missing[0]} (names only) from the source environment, or those credentials stay unreadable`, count: missing.length });
		}
		// Without target key ids the check is incomplete (below), not passed: requiredKeyIds still names what the target must hold.
	}

	if (input.targetPublicUrl) {
		let targetHost: string | null = null;
		try {
			targetHost = new URL(input.targetPublicUrl).host;
		} catch {
			issues.push({ severity: "blocker", code: "target_url_invalid", message: "The target public URL does not parse: fix it before comparing hosts" });
		}
		if (targetHost) {
			if (input.sourcePublicUrl) {
				let sourceHost: string | null = null;
				try {
					sourceHost = new URL(input.sourcePublicUrl).host;
				} catch {
					issues.push({ severity: "blocker", code: "source_url_invalid", message: "The source public URL does not parse: fix it before comparing hosts" });
				}
				if (sourceHost && sourceHost !== targetHost) issues.push({ severity: "blocker", code: "public_host_changes", message: `The host name changes (${sourceHost} to ${targetHost}): every passkey stops working (the relying-party id is the host name) and every OAuth connector's redirect URI must be re-registered. Keep the name, or plan to re-register sign-ins` });
			} else {
				issues.push({ severity: "warning", code: "public_host_unchecked", message: "The target host name was given without the source's: confirm it is the same host name, or passkeys break and OAuth redirects must be re-registered (see the public-address warning)" });
			}
		}
	}

	// Actionable readiness: every check that could block was actually performed. A check that was not performed is an
	// incomplete code, never a pass — an empty or partial report must not read as ready.
	const incomplete: string[] = [];
	if (!inventory) incomplete.push("missing_database_inventory");
	else {
		if (!input.quiesced) incomplete.push("not_quiesced");
		if (!db!.visibility.superuser && !db!.visibility.bypassRls) incomplete.push("insufficient_db_visibility");
		if (!(input.listings ?? []).some((l) => l.databaseObjects)) incomplete.push("listing_missing");
		if (inventory.objectRows.length > 0 && !input.hashOf) incomplete.push("hashes_not_verified");
		if (requiredKeyIds.length > 0 && !input.targetKeyIds) incomplete.push("keyring_not_checked");
		if (!input.expectedMigrations) incomplete.push("ledger_not_checked");
	}
	if (!inventory && !input.quiesced) incomplete.push("not_quiesced");
	for (const code of incomplete) {
		if (!issues.some((i) => i.code === code)) issues.push({ severity: "warning", code, message: INCOMPLETE_MESSAGES[code] ?? code });
	}

	return {
		format: 1,
		generatedAt: new Date().toISOString(),
		consistency: { mode: "read_only_snapshot", quiesced: input.quiesced ?? false, otherBackends: inventory?.otherBackends ?? null },
		verdict: issues.some((i) => i.severity === "blocker") ? "blocked" : incomplete.length > 0 ? "incomplete" : "ready",
		incomplete,
		...(db ? { database: db } : {}),
		objectListings,
		requiredKeyIds,
		issues,
	};
}

const sha256File = (path: string) => new Promise<string>((resolve, reject) => {
	const hash = createHash("sha256");
	const stream = createReadStream(path);
	stream.on("data", (chunk) => hash.update(chunk as Buffer));
	stream.on("error", reject);
	stream.on("end", () => resolve(hash.digest("hex")));
});

/**
 * Verifies a `SHA256SUMS` file as `scripts/backup/compose-backup.sh` writes it (sha256sum format, paths relative to the backup
 * directory), streaming each file. Returns one entry per problem: a file that is missing or hashes differently. A backup directory
 * without the file reports that as its single problem, so an unverifiable copy is never reported as a verified one.
 */
export async function verifySha256Sums(dir: string): Promise<{ readonly file: string; readonly problem: string }[]> {
	let text: string;
	try {
		text = await readFile(join(dir, "SHA256SUMS"), "utf8");
	} catch {
		return [{ file: "SHA256SUMS", problem: "absent" }];
	}
	const problems: { file: string; problem: string }[] = [];
	for (const line of text.split("\n")) {
		const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
		if (!match) continue;
		const [, want, file] = match;
		if (!want || !file) continue;
		try {
			await stat(join(dir, file));
		} catch {
			problems.push({ file: file!, problem: "missing" });
			continue;
		}
		if ((await sha256File(join(dir, file!))) !== want) problems.push({ file: file!, problem: "corrupt" });
	}
	return problems;
}

const schedulesOverdue = (db: NonNullable<PreflightReport["database"]>) => db.schedules.overdue + db.schedules.dueWorkArmedOverdue > 0;

