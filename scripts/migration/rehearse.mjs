#!/usr/bin/env node
// Isolated local recovery rehearsal for leaving a Compose deployment for the Quickstart (docs/operations.md, "Leaving the Compose
// stack for the Quickstart"). It proves the move on synthetic data only, on one machine, with nothing live connected:
//
//   pnpm --filter @pim/server exec node --import tsx ../../scripts/migration/rehearse.mjs [--work-dir DIR] [--keep]
//     (the tsx loader is the server package's, as the preview's: plain node cannot load the app package's TypeScript)
//
// It starts two throwaway PostgreSQL clusters from the embedded binaries the ops tests use (loopback only), builds the source the
// way `deploy/compose` does (its own logins, every migration band applied as `pim_migrator`), seeds two owners' representative
// state (accounts, a chat, an agent, a memory, a note, files, a sealed provider credential under a dummy key, a waiting approval,
// an overdue schedule, pending and in-flight external operations, a paired computer), then moves it the way an operator would:
//
//   1. preflight over the source database and its bucket mirror (must report no blockers),
//   2. a physical base backup + archived WAL (`backupPhysical`), restored into the second cluster (`restorePhysical`, immediate),
//   3. the bucket mirror transferred into a Quickstart file object store (`transferObjects`, checked against the database rows),
//   4. migrations re-run on the target (must apply nothing), the restore fence and post-restore safety pass,
//   5. verification: counts, object hashes, the credential under the right and the wrong dummy key, owner isolation under row-level
//      security, the approval still waiting, the schedule retained but recomputed, and no operation left runnable.
//
// The database carrier is the physical path because the embedded binaries ship no `pg_dump`/`pg_restore`; an operator's logical
// path (compose-backup.sh's dump into the Quickstart's PostgreSQL) carries the same schema, roles and rows, and `pg_restore`
// there is PostgreSQL's own tested tool. The rehearsal prints one JSON report and exits non-zero on any failed check. It refuses
// a work directory that already holds anything, and removes its work directory afterwards unless --keep is given (a failed run
// keeps it, and says where). Set REHEARSE_CORRUPT_OBJECT=1 to flip one byte in a seeded object first: the run must then fail.
//
// What it does not prove is listed in its report (`notCovered`) and in docs/operations.md: no live stack, no S3 server, no HTTP
// or authorization layer, no celld/apps, no coding workspaces, no computers' files, and no consistency claim about a running
// source — the seed is written, then the source goes quiet, exactly the quiescence an operator must create by stopping writers.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Db } from "../../packages/app/src/db.ts";
import { KeyringCrypto, openString, sealString } from "../../packages/app/src/crypto.ts";
import { FileObjectStore } from "../../packages/app/src/objects.ts";
import { backupPhysical, restorePhysical } from "../../packages/ops/src/backup/backup.ts";
import { MirrorObjectStore } from "../../packages/ops/src/backup/objects.ts";
import { buildPreflightReport, inventoryDatabase } from "../../packages/ops/src/backup/preflight.ts";
import { markRestored, postRestoreSafetyPass, runnerMayStart } from "../../packages/ops/src/backup/reconcile.ts";
import { transferObjects } from "../../packages/ops/src/backup/transfer.ts";
import { startEmbeddedPostgres } from "../../packages/ops/src/pg/embedded.ts";
import { migrateAll } from "../../packages/server/src/migrate.ts";

const pg = createRequire(new URL("../../packages/app/package.json", import.meta.url))("pg");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const { values } = parseArgs({ options: { "work-dir": { type: "string" }, keep: { type: "boolean", default: false } } });
const ADA = "o_rehearsal_ada";
const BOB = "o_rehearsal_bob";
const DUMMY_KEK = randomBytes(32);
const DUMMY_SECRET = "sk-dummy-rehearsal-only";
const OBJECTS = [
	{ key: `${ADA}/files/notes.txt`, contentType: "text/plain", bytes: Buffer.from("rehearsal file body\n") },
	{ key: `${ADA}/images/chart.png`, contentType: "image/png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]) },
	{ key: `${BOB}/files/ledger.txt`, contentType: "text/plain", bytes: Buffer.from("bob rehearsal body\n") },
];

function fail(message) {
	throw new Error(message);
}

async function waitReady(pool) {
	for (let i = 0; i < 240; i++) {
		try {
			if (!(await pool.query("SELECT pg_is_in_recovery() AS r")).rows[0].r) return;
		} catch {}
		await new Promise((r) => setTimeout(r, 250));
	}
	fail("the restored server was not accepting queries after 60 seconds");
}

/** The ops backup tool's bucket store over a mirror directory: one bucket, the files `aws s3 sync` would leave. */
function mirrorAsBackupStore(dir) {
	const mirror = new MirrorObjectStore(dir);
	return {
		async put(_bucket, key, bytes) {
			await mirror.put(key, bytes, { contentType: "application/octet-stream" });
		},
		async get(_bucket, key) {
			const got = await mirror.get(key);
			return got ? Buffer.from(got.body) : null;
		},
		async list() {
			return (await mirror.list()).map((e) => ({ key: e.key, size: e.size }));
		},
		async delete(_bucket, key) {
			await mirror.delete(key);
		},
	};
}

async function main() {
	const startedAt = Date.now();
	const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
	let work = values["work-dir"] ? resolve(values["work-dir"]) : await mkdtemp(join(tmpdir(), "pim-rehearse-"));
	if (values["work-dir"]) {
		if (work === "/" || work === repoRoot || work.startsWith(repoRoot + "/")) fail(`refusing work directory ${work}: the rehearsal works outside the checkout, in a directory it creates`);
		const existing = await readdir(work).catch((error) => (error.code === "ENOENT" ? null : Promise.reject(error)));
		if (existing !== null && existing.length > 0) fail(`refusing work directory ${work}: it already holds ${existing.length} entr${existing.length === 1 ? "y" : "ies"}; the rehearsal never writes into a directory it did not create`);
		await mkdir(work, { recursive: true });
	}

	const checks = [];
	const check = (name, pass, detail = "") => {
		checks.push({ name, pass: Boolean(pass), ...(detail ? { detail } : {}) });
		if (!pass) fail(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
	};

	let source;
	let target;
	let pool;
	const pools = [];
	const track = (p) => (pools.push(p), p);
	try {
		// ---- Source: a Compose-shaped cluster (its logins), migrated as pim_migrator, seeded through the gate login under RLS.
		const walDir = join(work, "wal");
		source = await startEmbeddedPostgres({ dataDir: join(work, "source"), archiveDir: walDir });
		await source.createDatabase("pim");
		const admin = track(new pg.Pool({ connectionString: source.url("pim"), max: 2 }));
		admin.on("error", () => undefined);
		// The embedded server gives every login the password `postgres` (see startEmbeddedPostgres), so the rehearsal logins use it;
		// they exist only on loopback inside this run. The role shapes mirror deploy/compose/postgres/init/00-roles.sh.
		await admin.query(`
			DO $$ DECLARE r text; BEGIN FOREACH r IN ARRAY ARRAY['pim_gate','pim_runtime','pim_live','pim_forge','pim_maintenance'] LOOP
				IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', r); END IF; END LOOP; END $$;
			CREATE ROLE pim_migrator LOGIN PASSWORD 'postgres' NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
			CREATE ROLE pim_gate_login LOGIN PASSWORD 'postgres' IN ROLE pim_gate NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
			CREATE ROLE pim_maintenance_login LOGIN PASSWORD 'postgres' IN ROLE pim_maintenance NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
			REVOKE ALL ON DATABASE pim FROM PUBLIC;
			GRANT CONNECT ON DATABASE pim TO pim_migrator, pim_gate_login, pim_maintenance_login;
			GRANT CREATE ON DATABASE pim TO pim_migrator;
			GRANT USAGE, CREATE ON SCHEMA public TO pim_migrator;
			GRANT USAGE ON SCHEMA public TO pim_gate, pim_runtime, pim_live, pim_forge, pim_maintenance;`);
		const migratorPool = track(new pg.Pool({ connectionString: source.url("pim", "pim_migrator"), max: 2 }));
		migratorPool.on("error", () => undefined);
		const applied = await migrateAll(migratorPool);
		check("source_migrated", applied.length > 50, `${applied.length} migrations`);

		const gate = new Db(track(new pg.Pool({ connectionString: source.url("pim", "pim_gate_login"), max: 4 })));
		const mirrorDir = join(work, "source-objects");
		const crypto = new KeyringCrypto("k1", { k1: DUMMY_KEK });
		const partitionId = randomBytes(16).toString("hex").replace(/(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})/, "$1-$2-$3-$4-$5");
		const chatId = randomBytes(16).toString("hex").replace(/(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})/, "$1-$2-$3-$4-$5");
		for (const [owner, username, role] of [[ADA, "rehearsal-ada", "admin"], [BOB, "rehearsal-bob", "member"]]) {
			await gate.owner(owner, async (tx) => {
				await tx.query("INSERT INTO pim_app.accounts (owner_id, username, role, status) VALUES ($1,$2,$3,'active')", [owner, username, role]);
			});
		}
		await gate.owner(ADA, async (tx) => {
			await tx.query("INSERT INTO pim_app.partitions (partition_id, owner_id, home) VALUES ($1,$2,true)", [partitionId, ADA]);
			await tx.query("INSERT INTO pim_app.conversations (public_chat_id, owner_id, partition_id, conversation_id, title) VALUES ($1,$2,$3,1,'Rehearsal chat')", [chatId, ADA, partitionId]);
			await tx.query("INSERT INTO pim_app.agents (id, owner_id, name) VALUES ('agent_main',$1,'Rehearsal agent')", [ADA]);
			await tx.query("INSERT INTO pim_app.memories (id, owner_id, scope, title, body) VALUES ('mem_1',$1,'everyone','Rehearsal memory','synthetic memory body')", [ADA]);
			await tx.query("INSERT INTO pim_app.notes (note_id, owner_id, title, version) VALUES ('note_1',$1,'Rehearsal note',1)", [ADA]);
			await tx.query("INSERT INTO pim_app.note_updates (owner_id, note_id, seq, data, origin, fence) VALUES ($1,'note_1',1,$2,'rehearsal',1)", [ADA, Buffer.from("note update bytes")]);
			const sealed = await sealString(crypto, DUMMY_SECRET, `provider:${ADA}/prov1`);
			await tx.query("INSERT INTO pim_app.providers (id, owner_id, kind, secret) VALUES ('prov1',$1,'gateway',$2)", [ADA, sealed]);
			await tx.query("INSERT INTO pim_app.approvals (id, owner_id, tool, args) VALUES ('appr_1',$1,'http_request',$2::jsonb)", [ADA, JSON.stringify({ url: "https://example.invalid/rehearsal" })]);
			await tx.query("INSERT INTO pim_app.schedules (id, owner_id, kind, spec, prompt, next_run_at) VALUES ('sched_1',$1,'at',$2,'rehearsal schedule',now() - interval '1 hour')", [ADA, new Date(Date.now() - 3_600_000).toISOString()]);
			await tx.query("INSERT INTO pim_app.computers (id, owner_id, name, protocol) VALUES ('comp_1',$1,'rehearsal computer',2)", [ADA]);
			// pim_ops is the runtime's ledger, not the gate's: its rows are seeded by the superuser just below.
		});
		await admin.query("INSERT INTO pim_ops.external_operations (id, owner_id, kind, idempotency_key, status, origin) VALUES ('op_pending',$1,'http_request','rehearsal:pending','pending','runner'),('op_flight',$1,'http_request','rehearsal:in-flight','in_flight','runner')", [ADA]);
		await admin.query("INSERT INTO pim_ops.due_work (owner_id, kind, key, state, next_due_at_ms, skip_before_ms) VALUES ($1,'schedule','sched_1','armed',$2,0)", [ADA, Date.now() - 3_600_000]);

		const mirror = new MirrorObjectStore(mirrorDir);
		for (const object of OBJECTS) {
			await mirror.put(object.key, object.bytes, { contentType: object.contentType });
			const owner = object.key.split("/")[0];
			await gate.owner(owner, async (tx) => {
				await tx.query("INSERT INTO pim_app.objects (key, owner_id, purpose, content_type, size, sha256) VALUES ($1,$2,'file',$3,$4,$5)", [object.key, owner, object.contentType, object.bytes.length, sha256(object.bytes)]);
			});
		}
		if (process.env.REHEARSE_CORRUPT_OBJECT === "1") {
			const victim = join(mirrorDir, ...OBJECTS[0].key.split("/"));
			const bytes = Buffer.from(await readFile(victim));
			bytes[0] ^= 0xff;
			await writeFile(victim, bytes);
		}
		check("source_seeded", true);

		// ---- Preflight over the source (superuser pool, as an operator's pg_dump connection would be).
		const preflight = await buildPreflightReport({
			inventory: await inventoryDatabase(admin),
			listings: [{ name: "mirror:source", databaseObjects: true, entries: await mirror.list() }],
			targetKeyIds: ["k1"],
			sourcePublicUrl: "https://pim.example.invalid",
			targetPublicUrl: "https://pim.example.invalid",
			quiesced: true,
		});
		check("preflight_no_blockers", preflight.verdict === "ready", preflight.issues.filter((i) => i.severity === "blocker").map((i) => i.code).join(","));

		// ---- Move: physical backup, immediate restore, layout transfer, migrate, safety pass.
		const backup = await backupPhysical({ backupId: "rehearsal", adminUrl: source.url("pim"), dataDir: join(source.dataDir, "data"), archiveDir: walDir, outDir: join(work, "backups"), objects: mirrorAsBackupStore(mirrorDir), buckets: ["pim-objects"] });
		check("backup_taken", backup.objects.length === OBJECTS.length, `${backup.objects.length} objects`);

		const targetMirror = join(work, "target-objects-mirror");
		await restorePhysical({ backupDir: join(work, "backups", "rehearsal"), archiveDir: walDir, targetDataDir: join(work, "target", "data"), targetImmediate: true, objects: mirrorAsBackupStore(targetMirror) });
		target = await startEmbeddedPostgres({ dataDir: join(work, "target"), existing: true });
		const targetAdmin = track(new pg.Pool({ connectionString: target.url("pim"), max: 2 }));
		targetAdmin.on("error", () => undefined);
		await waitReady(targetAdmin);
		// The Quickstart's single login (deploy/quickstart/postgres-init.sh), created on the restored cluster as its init script
		// would on a fresh one; the cluster roles themselves arrived with the physical restore.
		await targetAdmin.query(`CREATE ROLE pim_all_login LOGIN PASSWORD 'postgres' IN ROLE pim_gate, pim_runtime, pim_live, pim_forge, pim_maintenance NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB CONNECTION LIMIT 70`);
		await targetAdmin.query("GRANT CONNECT ON DATABASE pim TO pim_all_login").catch(() => undefined);

		const targetMigrator = track(new pg.Pool({ connectionString: target.url("pim", "pim_migrator"), max: 2 }));
		targetMigrator.on("error", () => undefined);
		const targetApplied = await migrateAll(targetMigrator);
		check("target_migrated_noop", targetApplied.length === 0, `${targetApplied.length} applied`);

		const expected = (await targetAdmin.query("SELECT key, owner_id, size, sha256, content_type FROM pim_app.objects WHERE deleted_at IS NULL ORDER BY key")).rows.map((r) => ({ key: r.key, ownerId: r.owner_id, size: Number(r.size), sha256: r.sha256, contentType: r.content_type }));
		const fileDir = join(work, "target-objects-files");
		const transfer = await transferObjects({ from: new MirrorObjectStore(targetMirror), to: new FileObjectStore(fileDir), expected });
		check("objects_transferred", transfer.copied.length === OBJECTS.length, `${transfer.copied.length} copied`);

		await markRestored(targetAdmin, "rehearsal-restore", "rehearsal");
		check("runner_fenced_before_pass", !(await runnerMayStart(targetAdmin)));
		const summary = await postRestoreSafetyPass(targetAdmin, { restoreId: "rehearsal-restore", backupId: "rehearsal", now: Date.now() });
		check("safety_pass_quarantines", summary.inFlightQuarantined === 1 && summary.pendingQuarantined === 1, JSON.stringify(summary));
		check("runner_may_start_after_pass", await runnerMayStart(targetAdmin));

		// ---- Verify the target as the Quickstart's login would see it.
		const all = new Db(track(new pg.Pool({ connectionString: target.url("pim", "pim_all_login"), max: 4 })));
		const countOf = async (sql) => Number((await targetAdmin.query(sql)).rows[0].n);
		check("counts_carried", (await countOf("SELECT count(*) n FROM pim_app.conversations")) === 1 && (await countOf("SELECT count(*) n FROM pim_app.agents")) === 1 && (await countOf("SELECT count(*) n FROM pim_app.memories")) === 1 && (await countOf("SELECT count(*) n FROM pim_app.notes")) === 1 && (await countOf("SELECT count(*) n FROM pim_app.objects WHERE deleted_at IS NULL")) === OBJECTS.length);
		const files = new FileObjectStore(fileDir);
		let filesOk = true;
		for (const row of expected) {
			const got = await files.get(row.key);
			if (!got || sha256(got.body) !== row.sha256) filesOk = false;
		}
		check("object_hashes_match_rows", filesOk);
		const sealedRow = await all.owner(ADA, async (tx) => (await tx.query("SELECT secret FROM pim_app.providers WHERE id = 'prov1'")).rows[0]?.secret);
		check("credential_reads_with_dummy_key", (await openString(crypto, sealedRow, `provider:${ADA}/prov1`)) === DUMMY_SECRET);
		let wrongKeyRefused = false;
		try {
			await openString(new KeyringCrypto("k1", { k1: randomBytes(32) }), sealedRow, `provider:${ADA}/prov1`);
		} catch {
			wrongKeyRefused = true;
		}
		check("credential_refuses_wrong_key", wrongKeyRefused);
		const bobChats = await all.owner(BOB, async (tx) => Number((await tx.query("SELECT count(*) n FROM pim_app.conversations")).rows[0].n));
		const bobMemories = await all.owner(BOB, async (tx) => Number((await tx.query("SELECT count(*) n FROM pim_app.memories")).rows[0].n));
		const adaChats = await all.owner(ADA, async (tx) => Number((await tx.query("SELECT count(*) n FROM pim_app.conversations")).rows[0].n));
		check("owner_isolation", bobChats === 0 && bobMemories === 0 && adaChats === 1);
		const approval = (await targetAdmin.query("SELECT state FROM pim_app.approvals WHERE id = 'appr_1'")).rows[0];
		check("approval_retained_waiting", approval?.state === "waiting");
		const due = (await targetAdmin.query("SELECT state, missed FROM pim_ops.due_work WHERE key = 'sched_1'")).rows[0];
		check("schedule_retained_recomputed", (await countOf("SELECT count(*) n FROM pim_app.schedules WHERE id = 'sched_1' AND enabled")) === 1 && due?.state === "recompute" && Array.isArray(due.missed) && due.missed.length >= 1);
		check("no_live_effects", (await countOf("SELECT count(*) n FROM pim_ops.external_operations WHERE status IN ('pending','in_flight')")) === 0 && (await countOf("SELECT count(*) n FROM pim_ops.external_operations WHERE status = 'needs_reconciliation'")) === 2 && (await countOf("SELECT count(*) n FROM pim_app.schedule_runs")) === 0);
		const ledger = await countOf("SELECT count(*) n FROM public.pim_schema_migrations");
		check("migration_ledger_carried", ledger === applied.length, `${ledger} vs ${applied.length}`);

		pool = undefined;
		const report = {
			result: "pass",
			checks: checks.map((c) => c.name),
			counts: { migrations: applied.length, objects: OBJECTS.length, objectBytes: OBJECTS.reduce((s, o) => s + o.bytes.length, 0) },
			preflight: { verdict: preflight.verdict, blockers: preflight.issues.filter((i) => i.severity === "blocker").length, warnings: preflight.issues.filter((i) => i.severity === "warning").length },
			seconds: Math.round((Date.now() - startedAt) / 1000),
			notCovered: [
				"live deployment consistency (the seed went quiet before its backup; an operator must stop writers for the same guarantee)",
				"pg_dump/pg_restore itself (the embedded binaries ship none; the carrier here is the physical backup path)",
				"a real S3 server, celld/apps, coding workspaces, computers' files, NATS, Caddy/TLS and the web host",
				"the HTTP and authorization layers (verified instead at the PostgreSQL row-security and object-store layers)",
			],
		};
		console.log(JSON.stringify(report));
	} catch (error) {
		console.log(JSON.stringify({ result: "failed", failedCheck: checks.find((c) => !c.pass)?.name ?? null, error: String(error?.message ?? error), keptWorkDir: work }));
		await Promise.allSettled(pools.splice(0).map((p) => p.end().catch(() => undefined)));
		await source?.stop().catch(() => undefined);
		await target?.stop().catch(() => undefined);
		process.exitCode = 1;
		return;
	}
	await Promise.allSettled(pools.splice(0).map((p) => p.end().catch(() => undefined)));
	await source?.stop().catch(() => undefined);
	await target?.stop().catch(() => undefined);
	if (!values.keep) await rm(work, { recursive: true, force: true });
	process.exitCode = 0;
}

try {
	await main();
} catch (error) {
	console.log(JSON.stringify({ result: "failed", error: String(error?.message ?? error) }));
	process.exitCode = 1;
}
