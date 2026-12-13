import { DurableObject } from "cloudflare:workers";
import { nextMaintenanceDueAt } from "@pim/app/maintenance-due";
import { sweepApprovals, sweepErasures, sweepHeldRetries, tickSchedules, tickTriggers, trimForgeOutbox } from "@pim/server/sweeps";
import { notifyPass, LOOKBACK_MS } from "@pim/server/notifier";
import { vapidFromEnv } from "@pim/server/push";
import { RENEW_MARGIN_MS } from "@pim/server/watches";
import { closeWorkerPools, envRecordOf, objectStoreOfEnv, publicUrlOf, workerPool, type WorkerEnv } from "../env.ts";
import { runtimeOf, wakeObject } from "../runtime.ts";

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
 * retries, schedules, time triggers, erasures, outbox trim, notifications), wakes the
 * Runner when the pass admitted work, and arms the next alarm. A write that changes a
 * schedule or trigger posts `/wake`, which recomputes the deadline at once. Nothing polls:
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
		admitted += await step(() => tickSchedules(app));
		admitted += await step(() => tickTriggers(app, pool));
		if ((await step(async () => (await sweepErasures(app, pool, objectStoreOfEnv(this.env), 5)).length)) > 0) didWork = true;
		await step(() => trimForgeOutbox(pool));
		const notified = await step(() =>
			notifyPass(app, pool, { vapid: vapidFromEnv(record), subject: record.PIM_VAPID_SUBJECT || publicUrlOf(this.env), allowPrivate: record.PIM_PUSH_ALLOW_PRIVATE === "1" }),
		);
		return { admitted, didWork: didWork || notified > 0 };
	}

	/** The next moment time-based work is due, or null when nothing is scheduled. */
	protected nextDueAt(): Promise<number | null> {
		return nextMaintenanceDueAt(workerPool(this.env, { name: "maintenance" }), { lookbackMs: LOOKBACK_MS, renewMarginMs: RENEW_MARGIN_MS });
	}

	/** Wakes the Runner object when a pass admitted work for it. */
	protected async wakeRunner(): Promise<void> {
		await wakeObject(this.env, this.env.RUNNER, "runner", "/wake");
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
