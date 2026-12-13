import { DurableObject } from "cloudflare:workers";
import { Projector } from "@pim/live/projections/projector";
import { PartitionDirectory } from "@pim/runtime/directory";
import { Db as RuntimeDb } from "@pim/runtime/db";
import { PartitionInbox } from "@pim/runtime/signals";
import { CommandRelay } from "@pim/server/command-relay";
import { settleTasks } from "@pim/server/task-settler";
import { chatFeedSource } from "@pim/server/chat-feed-source";
import { combineSources, forgeOutboxSource } from "@pim/server/forge-source";
import { runtimeOutboxSource } from "@pim/server/runtime-source";
import { closeWorkerPools, workerPool, type WorkerEnv } from "../env.ts";
import { LiveRelayPulse } from "../pulse.ts";
import { liveRelayPost, runtimeOf, wakeObject } from "../runtime.ts";

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** What one drain reports: what each step moved, and whether anything remains for a near-term retry. */
export interface DrainSummary {
	readonly projected: number;
	readonly handed: number;
	readonly settledTasks: boolean;
	readonly runnerWorked: boolean;
	readonly moreWork: boolean;
}

/** The least of a runtime Runner a drain needs: wake it, and know when its residents have drained. */
export interface DrainableRunner {
	wake(): void;
	readonly residents: readonly unknown[];
}

/**
 * The Runner role as a woken object. A command admission (the Worker's mutating routes),
 * a maintenance pass that admitted work, or an alarm wakes it; it drains in order —
 * the projector over the runtime, Forge and chat sources (its pulse bridged to the
 * `LiveRelayDO`, so open sockets hear of the commits), the command relay into the
 * runtime's inboxes, the runtime Runner itself when a harness is supplied, and the task
 * settler — repeating while a step still finds work, then closing its database
 * connections so Neon can suspend. An alarm is armed only when work remains for a retry;
 * idle is no alarm, no timer and no connection.
 *
 * The agent harness (the model providers, tools and coding assembly) is not yet wired in
 * workerd: `createRunner` is where it plugs in, and until it does the drain moves every
 * command to the runtime's inbox and reports `runnerWorked: false`.
 */
export class RunnerDO extends DurableObject<WorkerEnv> {
	#draining: Promise<DrainSummary> | undefined;

	/** The runtime Runner to wake, when this deployment supplies a harness. */
	protected createRunner(): DrainableRunner | undefined {
		return undefined;
	}

	/** Projects every committed outbox row, announcing each commit to the relay object. */
	protected async project(): Promise<number> {
		const pool = workerPool(this.env);
		const pulse = new LiveRelayPulse(liveRelayPost(this.env));
		const projector = new Projector(pool, { pulse, source: combineSources(runtimeOutboxSource(pool), forgeOutboxSource(pool), chatFeedSource(pool)) });
		return projector.drainAll();
	}

	/** Hands admitted commands to the runtime inboxes until none hand over. Returns how many were handed. */
	protected async relayCommands(): Promise<number> {
		const pool = workerPool(this.env);
		const db = new RuntimeDb(pool);
		const inbox = new PartitionInbox(db);
		const relay = new CommandRelay({ pool, db, inbox, directory: new PartitionDirectory(db), holder: "worker-runner", onError: (e) => console.error("relay", e) });
		let handed = 0;
		for (let pass = 0; pass < 100; pass++) {
			const moved = await relay.tick();
			handed += moved;
			if (moved === 0) break;
		}
		return handed;
	}

	/** Wakes the runtime Runner and waits, bounded, for its residents to drain. False when no harness is supplied. */
	protected async runRunner(): Promise<boolean> {
		const runner = this.createRunner();
		if (!runner) return false;
		runner.wake();
		const deadline = Date.now() + 25_000;
		while (runner.residents.length > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
		return true;
	}

	/** Ends the tasks whose runs have settled, until none are open. */
	protected async settle(): Promise<boolean> {
		const pool = workerPool(this.env);
		const { app } = runtimeOf(this.env);
		const options = { pool, db: new RuntimeDb(pool), app, onError: (e: unknown) => console.error("task settler", e) };
		let more = false;
		for (let pass = 0; pass < 100; pass++) {
			more = await settleTasks(options);
			if (!more) break;
		}
		return more;
	}

	/** One drain to idle. Steps fail apart: a projector failure does not stop commands moving. */
	async drain(): Promise<DrainSummary> {
		if (this.#draining) return this.#draining;
		this.#draining = (async (): Promise<DrainSummary> => {
			let projected = 0;
			let handed = 0;
			let settledTasks = false;
			let runnerWorked = false;
			let moreWork = false;
			for (let round = 0; round < 10; round++) {
				const projectedNow = await this.project().catch((error) => {
					console.error("projector", error);
					return 0;
				});
				const handedNow = await this.relayCommands().catch((error) => {
					console.error("relay", error);
					return 0;
				});
				const worked = await this.runRunner().catch(() => false);
				const settled = await this.settle().catch((error) => {
					console.error("task settler", error);
					return true;
				});
				projected += projectedNow;
				handed += handedNow;
				runnerWorked = runnerWorked || worked;
				settledTasks = settledTasks || settled;
				moreWork = settled || projectedNow > 0 || handedNow > 0;
				if (!moreWork) break;
			}
			const summary: DrainSummary = { projected, handed, settledTasks, runnerWorked, moreWork };
			await this.ctx.storage.put("lastDrain", { at: Date.now(), ...summary }).catch(() => undefined);
			if (summary.moreWork) await this.ctx.storage.setAlarm(Date.now() + 5_000).catch(() => undefined);
			else await this.ctx.storage.deleteAlarm().catch(() => undefined);
			await wakeObject(this.env, this.env.MAINTENANCE, "maintenance", "/wake");
			await closeWorkerPools().catch(() => undefined);
			return summary;
		})().finally(() => {
			this.#draining = undefined;
		});
		return this.#draining;
	}

	async alarm(): Promise<void> {
		await this.drain().catch((error) => console.error("runner drain", error));
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (this.env.PIM_INGRESS_SECRET && request.headers.get("x-pim-ingress-secret") !== this.env.PIM_INGRESS_SECRET) return json({ error: "forbidden" }, 403);
		if (url.pathname === "/wake" && request.method === "POST") {
			const summary = await this.drain();
			return json({ ok: true, ...summary });
		}
		if (url.pathname === "/status") {
			return json({ draining: this.#draining !== undefined, lastDrain: (await this.ctx.storage.get("lastDrain")) ?? null, nextAlarm: await this.ctx.storage.getAlarm() });
		}
		return json({ error: "not found" }, 404);
	}
}
