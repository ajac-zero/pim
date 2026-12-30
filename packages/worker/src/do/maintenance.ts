import { DurableObject } from "cloudflare:workers";
import { nextMaintenanceDueAt } from "@pim/app/maintenance-due";
import { codemodeRunnerFromEnv } from "@pim/server/codemode-triggers";
import { sweepApprovals, sweepErasures, sweepHeldRetries, tickCodemodeTriggers, tickTriggers, trimForgeOutbox } from "@pim/server/sweeps";
import { notifyPass, LOOKBACK_MS } from "@pim/server/notifier";
import { vapidFromEnv } from "@pim/server/push";
import { RENEW_MARGIN_MS } from "@pim/server/watches";
import { closeWorkerPools, envRecordOf, objectStoreOfEnv, publicUrlOf, workerPool, type WorkerEnv } from "../env.ts";
import { eraseFamilies, ownersBehind, relayChatChanges } from "../family/changes.ts";
import { runtimeOf, wakeRunner } from "../runtime.ts";

/** How long after a hand-over of chat changes, or a Runner's wake, is missed maintenance makes it. */
const RELAY_RETRY_MS = 30_000;
/** Owners one pass wakes for commands still waiting; the next pass goes on from there. */
const WAKE_LIMIT = 500;

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** What one maintenance pass reports: how much it admitted for the Runner, and whether it did anything at all. */
export interface MaintenancePassResult {
	readonly admitted: number;
	readonly didWork: boolean;
}

/**
 * The maintenance role as one exact-deadline alarm. The object sleeps until the earliest
 * moment pending time-based work is due — `@pim/app`'s `nextMaintenanceDueAt`, the same
 * computation the Node role's timer uses — then runs one pass (approval timeouts, held
 * retries, time triggers, erasures, outbox trim, notifications), wakes the
 * Runner when the pass admitted work, and arms the next alarm. A write that changes a
 * trigger posts `/wake`, which recomputes the deadline at once. Nothing polls:
 * a quiet deployment holds no alarm and no database connection.
 *
 * Forge's wakes and costs and the update check stay with the Node maintenance role; they
 * need the Forge assembly, which does not run in workerd yet.
 */
export class MaintenanceDO extends DurableObject<WorkerEnv> {
	/** One pass over what maintenance owes, each sweep failing apart from the others. Returns what it admitted. */
	protected async pass(): Promise<MaintenancePassResult> {
		const { app } = runtimeOf(this.env);
		const pool = workerPool(this.env, { name: "maintenance" });
		const record = envRecordOf(this.env);
		let admitted = 0;
		let didWork = false;
		const step = async (work: () => Promise<number>): Promise<number> => {
			try {
				const made = await work();
				if (made > 0) didWork = true;
				return made;
			} catch (error) {
				console.error("maintenance", error);
				return 0;
			}
		};
		admitted += await step(() => sweepApprovals(app, pool));
		admitted += await step(() => sweepHeldRetries(app, pool));
		admitted += await step(() => tickTriggers(app, pool));
		// Durable codemode triggers due on sandboxd (`PIM_SANDBOXD_URL` in this Worker's env); unset, the tick claims nothing.
		admitted += await step(async () => {
			const codemode = codemodeRunnerFromEnv(record);
			if (!codemode) return 0;
			try {
				return await tickCodemodeTriggers(app, pool, { runner: codemode.runner });
			} finally {
				await codemode.client.close().catch(() => undefined);
			}
		});
		if ((await step(async () => (await sweepErasures(app, pool, objectStoreOfEnv(this.env), 5, undefined, (owner) => eraseFamilies(this.env, owner))).length)) > 0) didWork = true;
		// Chat changes a conversation family's object was not told of when they were made.
		if (this.env.FAMILY) {
			await step(async () => {
				const owners = await ownersBehind(pool);
				for (const owner of owners) await relayChatChanges(this.env, owner).catch((error: unknown) => console.error("maintenance", "chat changes", (error as Error)?.name));
				return owners.length;
			});
		}
		// A command still waiting: its Runner's wake may never have reached it.
		await step(async () => {
			const owners = await this.waitingOwnerIds();
			await this.#wakeShards(owners);
			return owners.length;
		});
		await step(() => trimForgeOutbox(pool));
		const notified = await step(() =>
			notifyPass(app, pool, { vapid: vapidFromEnv(record), subject: record.PIM_VAPID_SUBJECT || publicUrlOf(this.env), allowPrivate: record.PIM_PUSH_ALLOW_PRIVATE === "1" }),
		);
		return { admitted, didWork: didWork || notified > 0 };
	}

	/** The next moment time-based work is due, or null when nothing is scheduled. */
	protected async nextDueAt(): Promise<number | null> {
		const pool = workerPool(this.env, { name: "maintenance" });
		const due = await nextMaintenanceDueAt(pool, { lookbackMs: LOOKBACK_MS, renewMarginMs: RENEW_MARGIN_MS });
		const waiting = await this.waitingDueAt();
		const behind = this.env.FAMILY && (await ownersBehind(pool)).length > 0;
		const retry = Date.now() + RELAY_RETRY_MS;
		const times = [due, behind ? retry : null, waiting === null ? null : Math.max(waiting, retry)].filter((time) => time !== null);
		return times.length === 0 ? null : Math.min(...times);
	}

	/**
	 * Owners with a command the Gate admitted, not yet taken, that is due and that no relay has claimed. Those after the ones
	 * named last time come first, so that owners whose commands never move cannot keep the others from their turn.
	 */
	protected async waitingOwnerIds(limit = WAKE_LIMIT): Promise<string[]> {
		const after = (await this.ctx.storage.get<string>("waitingAfter")) ?? "";
		const rows = await this.#acrossOwners<{ owner_id: string }>(
			`SELECT owner_id FROM (
				SELECT DISTINCT owner_id FROM pim_app.command_inbox WHERE available_at <= now() AND (claimed_until IS NULL OR claimed_until < now())
			) waiting ORDER BY owner_id <= $1, owner_id LIMIT $2`,
			[after, limit],
		);
		const owners = rows.map((row) => row.owner_id);
		if (owners.length > 0) await this.ctx.storage.put("waitingAfter", owners.at(-1));
		return owners;
	}

	/** When the earliest command still waiting is due: one that is claimed, or put off, only once that is over. */
	protected async waitingDueAt(): Promise<number | null> {
		const rows = await this.#acrossOwners<{ at: Date | null }>("SELECT min(greatest(available_at, claimed_until)) AS at FROM pim_app.command_inbox");
		return rows[0]?.at?.getTime() ?? null;
	}

	/** A read across owners, under the `pim.scope = 'all'` admission. */
	async #acrossOwners<T extends Record<string, unknown>>(query: string, values: unknown[] = []): Promise<T[]> {
		const client = await workerPool(this.env, { name: "maintenance" }).connect();
		try {
			await client.query("BEGIN");
			await client.query("SELECT set_config('pim.scope', 'all', true)");
			const { rows } = await client.query<T>(query, values);
			await client.query("COMMIT");
			return rows;
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	/**
	 * The owners with work a Runner shard should drain now: partitions due or needing an owner, commands in
	 * either inbox still pending. Read across owners in one transaction under the `pim.scope = 'all'` admission
	 * the relay and claim policies grant (migrations 0602, 0105); bounded so a wake never fans out without limit.
	 */
	protected async pendingOwnerIds(): Promise<string[]> {
		const pool = workerPool(this.env, { name: "maintenance" });
		const client = await pool.connect();
		try {
			await client.query("BEGIN");
			await client.query("SELECT set_config('pim.scope', 'all', true)");
			const { rows } = await client.query<{ owner_id: string }>(
				`SELECT DISTINCT owner_id FROM (
					SELECT owner_id FROM pim_runtime.due_work WHERE state = 'needs_owner' OR next_due_at <= clock_timestamp()
					UNION SELECT owner_id FROM pim_runtime.command_inbox WHERE done_at IS NULL
					UNION SELECT owner_id FROM pim_app.command_inbox WHERE available_at <= now() AND (claimed_until IS NULL OR claimed_until < now())
				) pending ORDER BY owner_id LIMIT 500`,
			);
			await client.query("COMMIT");
			return rows.map((row) => row.owner_id);
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	/** Wakes each owner shard that has pending work, in bounded concurrency; when the owners cannot be read, wakes the legacy unscoped Runner once so admitted work is never stranded. */
	protected async wakeRunner(): Promise<void> {
		let owners: string[] | undefined;
		try {
			owners = await this.pendingOwnerIds();
		} catch (error) {
			console.error("maintenance pending owners", error);
		}
		if (owners === undefined) {
			await wakeRunner(this.env);
			return;
		}
		await this.#wakeShards(owners);
	}

	async #wakeShards(owners: readonly string[]): Promise<void> {
		for (let at = 0; at < owners.length; at += 8) await Promise.all(owners.slice(at, at + 8).map((ownerId) => wakeRunner(this.env, ownerId)));
	}

	/** Arms the alarm for the next deadline, or clears it when nothing is scheduled. Returns the deadline it armed. */
	async reschedule(): Promise<number | null> {
		const due = await this.nextDueAt().catch((error) => {
			console.error("maintenance deadline", error);
			return Date.now() + 60_000;
		});
		if (due === null) {
			await this.ctx.storage.deleteAlarm().catch(() => undefined);
			return null;
		}
		const at = Math.max(due, Date.now() + 1_000);
		await this.ctx.storage.setAlarm(at);
		return at;
	}

	async alarm(): Promise<void> {
		const result = await this.pass().catch((error) => {
			console.error("maintenance", error);
			return { admitted: 0, didWork: false } satisfies MaintenancePassResult;
		});
		await this.ctx.storage.put("lastPass", { at: Date.now(), ...result }).catch(() => undefined);
		if (result.admitted > 0) await this.wakeRunner().catch(() => undefined);
		await this.reschedule();
		await closeWorkerPools("maintenance").catch(() => undefined);
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (this.env.PIM_INGRESS_SECRET && request.headers.get("x-pim-ingress-secret") !== this.env.PIM_INGRESS_SECRET) return json({ error: "forbidden" }, 403);
		if (url.pathname === "/wake" && request.method === "POST") {
			const due = await this.reschedule();
			return json({ ok: true, nextDueAt: due });
		}
		if (url.pathname === "/run" && request.method === "POST") {
			await this.alarm();
			return json({ ok: true, nextDueAt: await this.ctx.storage.getAlarm() });
		}
		if (url.pathname === "/status") {
			return json({ nextDueAt: await this.ctx.storage.getAlarm(), lastPass: (await this.ctx.storage.get("lastPass")) ?? null });
		}
		return json({ error: "not found" }, 404);
	}
}
