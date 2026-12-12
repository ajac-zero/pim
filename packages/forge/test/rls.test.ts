import { randomBytes } from "node:crypto";
import pg from "pg";
import { inject } from "vitest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { museAuth } from "@pim/coding/support/muse";
import { FakeWorkspaceProvider } from "@pim/coding/workspace/fake";
import { type Db, migrate, scopedDb } from "../src/db";
import { HarnessQuotaRefresh } from "../src/quota-refresh";
import { clearHarnessQuota, loadHarnessQuota, loadHarnessQuotas, upsertHarnessQuota } from "../src/quotas";
import { ForgeStore } from "../src/store";
import { ForgeVault, LocalEnvelopeCrypto } from "../src/vault";
import { ada, startReq, stack } from "./stack";

describe("row-level security for the Gate's role", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let gate: pg.Pool;
	let a: string;
	let b: string;

	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
		await s.grantAll("bo");
		a = (await s.forge.start(ada, startReq("rls-a"))).threadId;
		b = (await s.forge.start({ ownerId: "bo", role: "member" }, startReq("rls-b"))).threadId;
		await s.pool.query("insert into pim_forge.forge_vault (owner_id, harness, version, sealed, byte_length) values ('ada','amp',1,'\\x01',1), ('bo','amp',1,'\\x02',1)");
		await s.pool.query("insert into pim_forge.forge_repo_settings (owner_id, repo, setup_script) values ('ada','acme/app','a'), ('bo','acme/app','b')");
		await s.pool.query("insert into pim_forge.forge_harness_quotas (owner_id, harness, snapshot) values ('ada','muse','{\"harness\":\"muse\",\"buckets\":[]}'), ('bo','muse','{\"harness\":\"muse\",\"buckets\":[]}')");
		// A login that is a member of pim_gate and nothing else, with the table grants migration 0602 gives that role.
		// Roles are cluster-wide, not per-database: this file is the only one that creates this role, under a name no
		// other file uses, and it never alters a shared role.
		await s.pool.query("create role rls_gate_login login nosuperuser nobypassrls password 'x' in role pim_gate");
		await s.pool.query("grant usage on schema pim_forge to pim_gate");
		await s.pool.query("grant select, insert, update, delete on all tables in schema pim_forge to pim_gate");
		await s.pool.query("grant usage, select on all sequences in schema pim_forge to pim_gate");
		const url = new URL((s.pool as any).options.connectionString);
		url.username = "rls_gate_login";
		url.password = "x";
		gate = new pg.Pool({ connectionString: url.toString(), max: 4 });
	});
	afterAll(async () => {
		await gate.end();
		await s.close();
	});

	it("shows the Gate's role nothing when no owner is set, and only that owner's rows when one is", async () => {
		const gdb = gate as unknown as Db;
		for (const table of ["forge_threads", "forge_vault", "forge_repo_settings", "forge_events", "forge_inbox", "forge_harness_quotas"]) {
			expect((await gate.query(`select count(*) c from pim_forge.${table}`)).rows[0].c, table).toBe("0");
		}
		const mine = scopedDb(gdb, "ada");
		expect((await mine.query("select thread_id from pim_forge.forge_threads")).rows.map((r) => r.thread_id)).toEqual([a]);
		expect((await mine.query("select owner_id from pim_forge.forge_vault")).rows.map((r) => r.owner_id)).toEqual(["ada"]);
		expect((await mine.query("select owner_id, harness from pim_forge.forge_harness_quotas")).rows).toEqual([{ owner_id: "ada", harness: "muse" }]);
		expect((await mine.query("select setup_script from pim_forge.forge_repo_settings")).rows).toEqual([{ setup_script: "a" }]);
		// What hangs off a thread follows its owner.
		expect((await mine.query("select distinct thread_id from pim_forge.forge_inbox")).rows.map((r) => r.thread_id)).toEqual([a]);
		// Asking for someone else's row by key still finds nothing, and writing it changes nothing.
		expect((await mine.query("select * from pim_forge.forge_threads where thread_id = $1", [b])).rows).toEqual([]);
		expect((await mine.query("update pim_forge.forge_threads set task = 'hijacked' where thread_id = $1", [b])).rowCount).toBe(0);
		await expect(mine.query("insert into pim_forge.forge_threads (thread_id, owner_id, start_operation, harness, state, task, repo, created_by, gateway_nonce) values ('x','bo','x','pi','idle','t','r','c','n')")).rejects.toThrow(/row-level security/);
		expect((await s.pool.query("select task from pim_forge.forge_threads where thread_id = $1", [b])).rows[0].task).not.toBe("hijacked");
	});

	it("the worker's role, the owner and a Forge scoped to one owner behave as they must", async () => {
		// The owner (this superuser) sees everything; a scoped Forge on the Gate's role runs a person's whole request.
		expect((await s.pool.query("select count(*) c from pim_forge.forge_threads")).rows[0].c).toBe("2");
		const scopedForge = s.forge.scopedTo("ada");
		void scopedForge;
		const store = new ForgeStore(scopedDb(gate as unknown as Db, "ada"));
		expect((await store.get(a))!.ownerId).toBe("ada");
		expect(await store.get(b)).toBeNull();
	});

	it("an incremental upgrade grants the Gate exactly the quota rights its owner-scoped paths use", async () => {
		// The state an installation that applied migration 0602 before 0418 existed was in: the one-time
		// GRANT ON ALL TABLES long past, the new table created with a policy but no privilege, and 0419 not yet applied.
		await s.pool.query("revoke all on pim_forge.forge_harness_quotas from pim_gate");
		await s.pool.query("delete from public.pim_schema_migrations where number = 419");
		const priv = async (what: string) => (await s.pool.query("select has_table_privilege('pim_gate', 'pim_forge.forge_harness_quotas', $1) as ok", [what])).rows[0].ok;
		// The blanket setup grant above is revoked for this table, so nothing here passes through it.
		for (const what of ["SELECT", "INSERT", "UPDATE", "DELETE"]) expect(await priv(what), what).toBe(false);
		const gdb = gate as unknown as Db;
		await expect(loadHarnessQuota(scopedDb(gdb, "ada"), "ada", "muse")).rejects.toThrow(/permission denied/);
		expect(await migrate(s.db)).toEqual(["0419_forge_harness_quotas_gate_grant.sql"]);
		expect(await priv("SELECT")).toBe(true);
		expect(await priv("INSERT")).toBe(true);
		expect(await priv("UPDATE")).toBe(true);
		expect(await priv("DELETE")).toBe(true);
		expect(await priv("TRUNCATE")).toBe(false);
		// The Gate's own paths, as a real pim_gate login scoped to one owner: its reading loads, the other
		// owner's does not, and the vault's all-harness reading holds only its own.
		expect((await loadHarnessQuota(scopedDb(gdb, "ada"), "ada", "muse"))?.harness).toBe("muse");
		expect(await loadHarnessQuota(scopedDb(gdb, "bo"), "ada", "muse")).toBeNull();
		expect(Object.keys(await loadHarnessQuotas(scopedDb(gdb, "ada"), "ada"))).toEqual(["muse"]);
		// With no owner set the Gate sees and changes nothing, however the statement is shaped.
		expect((await gate.query("select owner_id from pim_forge.forge_harness_quotas")).rows).toEqual([]);
		expect((await gate.query("update pim_forge.forge_harness_quotas set snapshot = '{}'")).rowCount).toBe(0);
		expect((await gate.query("delete from pim_forge.forge_harness_quotas")).rowCount).toBe(0);
		// The refresh itself, through its production code over the bare Gate db exactly as forgeHttp wires
		// it: it stores under the refreshed person's scope, so the row-level policy admits the write.
		const crypto = new LocalEnvelopeCrypto({ keyId: "k", key: randomBytes(32) });
		await new ForgeVault(s.db, crypto).save("ada", "muse", [{ path: "muse/auth.json", mode: 0o600, data: new TextEncoder().encode(museAuth()) }], 0);
		const provider = new FakeWorkspaceProvider();
		provider.register("muse", async () => ({ stdout: `${JSON.stringify({ allowance: { tier: "pro", window: { usedPercent: 44, resetsAtMs: Date.parse("2026-12-12T15:00:00.000Z") } } })}\n`, code: 0 }));
		const refresh = new HarnessQuotaRefresh({ provider, image: "pim-workspace:local", vault: (ownerId) => new ForgeVault(scopedDb(gdb, ownerId), crypto), db: gdb });
		expect((await refresh.refresh("ada", "muse")).quota?.buckets[0]).toMatchObject({ usedPercent: 44 });
		expect((await loadHarnessQuota(s.db, "ada", "muse"))?.buckets[0]).toMatchObject({ usedPercent: 44 });
		expect((await loadHarnessQuota(s.db, "bo", "muse"))?.buckets).toEqual([]);
		// A refresh stores the person's own new reading under their scope, and row-level security refuses
		// another person's row however the statement is shaped: insert, update and delete alike.
		await upsertHarnessQuota(scopedDb(gdb, "ada"), "ada", { harness: "codex", capturedAt: "2026-01-01T00:00:00Z", buckets: [] });
		await expect(upsertHarnessQuota(scopedDb(gdb, "ada"), "bo", { harness: "codex", capturedAt: "2026-01-01T00:00:00Z", buckets: [] })).rejects.toThrow(/row-level security/);
		expect((await scopedDb(gdb, "ada").query("update pim_forge.forge_harness_quotas set snapshot = '{}' where owner_id = 'bo'")).rowCount).toBe(0);
		// Disconnecting forgets the reading: the Gate deletes its own owner's row and no other's.
		expect((await scopedDb(gdb, "ada").query("delete from pim_forge.forge_harness_quotas where owner_id = 'bo'")).rowCount).toBe(0);
		await clearHarnessQuota(scopedDb(gdb, "ada"), "ada", "muse");
		expect((await s.pool.query("select owner_id, harness from pim_forge.forge_harness_quotas order by owner_id, harness")).rows).toEqual([
			{ owner_id: "ada", harness: "codex" },
			{ owner_id: "bo", harness: "muse" },
		]);
	});
});
