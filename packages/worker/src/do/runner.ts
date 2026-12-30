import { DurableObject } from "cloudflare:workers";
import { Projector } from "@pim/live/projections/projector";
import { FAMILY_HOLDER, PartitionDirectory } from "@pim/runtime/directory";
import { Db as RuntimeDb } from "@pim/runtime/db";
import { entryMedia } from "@pim/runtime/entry-media";
import { Runner } from "@pim/runtime/runner";
import { PartitionInbox } from "@pim/runtime/signals";
import { createAgentHost } from "@pim/server/agent-host";
import { CommandRelay } from "@pim/server/command-relay";
import { settleTasks } from "@pim/server/task-settler";
import { chatFeedSource } from "@pim/server/chat-feed-source";
import { combineSources, forgeOutboxSource } from "@pim/server/forge-source";
import { runtimeOutboxSource } from "@pim/server/runtime-source";
import { createWorkerCodemodeSandbox } from "../codemode.ts";
import { deliverRuntimeInbox, deliverToFamily } from "../family/deliver.ts";
import { closeWorkerPools, envRecordOf, workerPool, type WorkerEnv } from "../env.ts";
import { MemoryEventLog } from "@pim/live/server/log-store";
import type { Pool } from "pg";
import { LiveRelayPulse } from "../pulse.ts";
import { keyringOfEnv, liveRelayBusOf, liveRelayPost, ownerIdOfShardName, runtimeOf, wakeObject } from "../runtime.ts";
import { ARM_AHEAD_MS, armAlarm } from "../sink/alarm.ts";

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
	tick(): Promise<void>;
	wake(): void;
	readonly residents: readonly unknown[];
}

/**
 * The Runner role as a woken object, one shard per owner (`runner:<ownerId>`; the legacy
 * `runner` name is unscoped and drains any owner's work): the Runner, relay, projector and
 * task settler it builds are scoped to its owner, with a per-owner steward holder. A command
 * admission (the Worker's mutating routes), a maintenance pass that admitted work, or an
 * alarm records that there is work; the drain itself runs in the object's alarm, an
 * invocation of its own, so no caller that gives up takes it along. It drains in order —
 * the projector over the runtime, Forge and chat sources (its pulse bridged to the
 * `LiveRelayDO`, so open sockets hear of the commits), the command relay into the
 * runtime's inboxes, the runtime Runner itself, and the task settler — repeating while
 * a step still finds work, then stopping the Runner and closing its database
 * connections so Neon can suspend.
 *
 * An alarm is armed before anything runs, so a drain that dies with the object is taken up
 * again, and a drain that stops making progress resets the object. Afterwards it is armed
 * only for what PostgreSQL still owes this shard, further apart each time nothing moved;
 * idle is no alarm, no timer and no connection.
 *
 * The Runner it wakes is the real one: `@pim/server`'s agent host (the model catalog from
 * this deployment's environment and each owner's providers, the prompt sections and the
 * tool registry) over `@pim/runtime`'s durable Runner, with codemode on the sandboxd
 * sidecar (`../codemode.ts`), the application's services for the tools that
 * write, and the Outpost relay bus to the `LiveRelayDO` that holds the computers'
 * sockets. What workerd has not got is left out rather than faked: Forge's coding
 * assembly (no Docker, no host filesystem — the coding tools answer that they cannot
 * run) and the host-operations tools (no host daemon to ask). The Runner is built for a
 * drain and stopped at its end, so a sleeping object holds no lease, timer or
 * connection; the next wake builds it again over the same databases.
 */
/** The Runner isolate only projects: the relay object, which serves the sockets, learns its replay window from the hints this isolate sends it, so this log holds next to nothing. */
const runnerLog = (pool: Pool) => new MemoryEventLog({ pool, maxEventsPerTopic: 1, maxBytes: 1_048_576 });

/** The alarm kept armed while a drain runs, and the first wait after one that moved nothing of what is owed. */
const RETRY_MS = 5_000;
/** The longest such wait: work that cannot move is tried this often, never in a loop. */
const MAX_RETRY_MS = 300_000;
/** A drain that starts and ends no step, hands nothing over and commits nothing for this long is stuck. */
const STALL_MS = 120_000;

/** What `/status` says of a failure: a kind and a code of known shape, never the error's own words, which can quote what a provider, PostgreSQL or the network sent. */
type Failure = { readonly category: "database" | "network" | "timeout" | "limit" | "other"; readonly code?: string };

const NETWORK_CODES: ReadonlySet<string> = new Set(["EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENOTFOUND", "EPIPE"]);

/** The error's words are read only to choose among the categories. */
function failureOf(error: unknown): Failure {
	const { name, code, severity, message } = (error ?? {}) as { name?: unknown; code?: unknown; severity?: unknown; message?: unknown };
	if (typeof code === "string" && NETWORK_CODES.has(code)) return { category: "network", code };
	// `pg` sets `severity` on what PostgreSQL itself refused, and its code is the five-character SQLSTATE.
	if (typeof severity === "string" && typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return { category: "database", code };
	const said = typeof message === "string" ? message : "";
	if (/too many (subrequests|open connections)/i.test(said)) return { category: "limit" };
	if (code === "ETIMEDOUT" || name === "TimeoutError" || /timeout|timed out/i.test(said)) return { category: "timeout" };
	if (/network|connection (terminated|lost|closed)/i.test(said)) return { category: "network" };
	return { category: "other" };
}

export class RunnerDO extends DurableObject<WorkerEnv> {
	/** The owner this shard serves, from its name (`runner:<ownerId>`), storage, or its first wake naming one; undefined is the legacy unscoped object, which drains any owner's work. */
	#ownerId: string | undefined;
	#ownerLoaded: Promise<void> | undefined;
	#draining: Promise<DrainSummary> | undefined;
	#runner: Runner | undefined;
	#host: ReturnType<typeof createAgentHost> | undefined;
	#starting: Promise<DrainableRunner> | undefined;
	#trace: string[] = [];
	/** Mid-turn projection: one coalesced chain at a time, re-run while commits keep arriving. */
	#projectChain: Promise<void> | undefined;
	#projectAllQueued = false;
	readonly #pendingProjectTargets = new Map<string, { ownerId: string; partitionId: string }>();
	/** Commits projected mid-turn since the drain last took the count, for the drain summary. */
	#projectedMidTurn = 0;
	/** When the Runner last committed anything: how runRunner tells an active turn from a parked resident. */
	#lastCommitAt = 0;
	/** Set when /wake arrives mid-drain so runRunner breaks its quiet wait immediately and relays newly admitted commands. */
	#wakeRequested = false;
	#wakeInterrupt: (() => void) | undefined;
	/** When the drain under way last moved. */
	#progressAt = 0;
	/** See `STALL_MS`. */
	protected stallMs = STALL_MS;

	constructor(ctx: WorkerDOState, env: WorkerEnv) {
		super(ctx, env);
		// The shard's owner is its name when addressed as `runner:<ownerId>`; a stored owner (a first wake that
		// named one) binds a legacy-named object to that owner from then on. Loaded before serving, as hibernation requires.
		this.#ownerId = ownerIdOfShardName(ctx.id?.name, "runner");
		this.#ownerLoaded = ctx
			.blockConcurrencyWhile(async () => {
				if (this.#ownerId === undefined) this.#ownerId = (await ctx.storage.get<string>("ownerId").catch(() => undefined)) ?? undefined;
				if (this.#ownerId !== undefined) await ctx.storage.put("ownerId", this.#ownerId).catch(() => undefined);
				// Where an earlier Worker kept errors as they were worded.
				for (const key of ["trace", "lastError", "lastStall"]) await ctx.storage.delete(key).catch(() => undefined);
			})
			.catch(() => undefined);
	}

	/** The owner this shard serves (see `#ownerId`), once a stored binding has loaded. Tests read it to prove the shard's binding. */
	protected ownerId(): string | undefined {
		return this.#ownerId;
	}

	/** Waits for the stored owner binding, then binds the shard to `ownerId` when a wake names one and the shard has none yet. */
	async #bindOwner(ownerId: string | undefined): Promise<void> {
		await this.#ownerLoaded;
		if (this.#ownerId === undefined && ownerId) {
			this.#ownerId = ownerId;
			await this.ctx.storage.put("ownerId", ownerId).catch(() => undefined);
		}
	}

	/** Signals an in-progress drain that new work was just admitted, interrupting runRunner's wait immediately. */
	protected signalWake(): void {
		this.#wakeRequested = true;
		const interrupt = this.#wakeInterrupt;
		this.#wakeInterrupt = undefined;
		interrupt?.();
	}

	#waitInterruptible(ms: number): Promise<void> {
		if (this.#wakeRequested) return Promise.resolve();
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				if (this.#wakeInterrupt === done) this.#wakeInterrupt = undefined;
				resolve();
			}, ms);
			const done = () => {
				clearTimeout(timer);
				resolve();
			};
			this.#wakeInterrupt = done;
		});
	}

	/** A timestamped step mark, kept in memory and in storage so `/status` can say where a drain is, or where it stopped. */
	#mark(step: string): void {
		this.#progressAt = Date.now();
		this.#trace.push(`${new Date().toISOString()} ${step}`);
		if (this.#trace.length > 80) this.#trace.splice(0, this.#trace.length - 80);
		void this.ctx.storage.put("steps", this.#trace).catch(() => undefined);
	}

	/** The latest failure a drain carried on past, kept for `/status`, which would show no other sign of it. The error itself goes to the Worker's log only. */
	#failed(source: "runner" | "relay" | "owed" | "alarm", error: unknown): void {
		console.error(source, error);
		void this.ctx.storage.put("failure", { at: Date.now(), source, ...failureOf(error) }).catch(() => undefined);
	}

	async #timed<T>(name: string, run: () => Promise<T>): Promise<T> {
		const started = Date.now();
		this.#mark(`${name} start`);
		try {
			const result = await run();
			this.#mark(`${name} ok ${Date.now() - started}ms`);
			return result;
		} catch (error) {
			const { category, code } = failureOf(error);
			this.#mark(`${name} FAILED ${Date.now() - started}ms: ${category}${code ? ` ${code}` : ""}`);
			throw error;
		}
	}

	/** The runtime Runner over this deployment's agent host, started idle-sleeping: built once for the drain that creates it, and stopped when the object goes quiet (`#shutdownRunner`). */
	protected createRunner(): Promise<DrainableRunner> {
		if (!this.#starting) {
			this.#starting = (async (): Promise<DrainableRunner> => {
				const pool = workerPool(this.env, { name: "runner" });
				const db = new RuntimeDb(pool);
				const { app } = runtimeOf(this.env);
				const bus = liveRelayBusOf(this.env);
				app.relay.useBus(bus);
				const ownerId = this.#ownerId;
				const runnerRef: { runner?: Runner } = {};
				const host = createAgentHost({
					db,
					env: envRecordOf(this.env),
					crypto: keyringOfEnv(this.env),
					app,
					relay: async () => bus,
					codemodeSandbox: createWorkerCodemodeSandbox({ env: this.env, ...(ownerId ? { ownerId } : {}) }),
					hostops: false,
					applyPromotedModel: (ownerId2, conversationId, model, thinkingLevel) => runnerRef.runner?.configureAgentModel(ownerId2, conversationId, model, thinkingLevel).then(() => {}, () => {}),
				});
				const runner = new Runner({
					db,
					...(ownerId ? { ownerId } : {}),
					entryMedia: entryMedia(app.objects.objectStore),
					harnessOptions: host.harnessOptions,
					homeRoot: host.homeRoot,
					chatAgent: host.chatAgent,
					beforeUserMessage: host.beforeUserMessage,
					steward: { holderId: ownerId ? `worker-runner:${ownerId}` : "worker-runner" },
					listen: false,
					idleSleep: true,
					idleUnloadMs: 1_000,
					// A resident committed (a streaming partial, busy=true, a reply): project it now,
					// mid-turn, instead of waiting for runRunner to return and the next drain round.
					onCommit: (commit) => {
						this.#lastCommitAt = this.#progressAt = Date.now();
						void this.projectSoon(commit).catch(() => undefined);
					},
					onEvent: (event) => {
						if (event.type === "stalled") console.error("runner", `stopped a stalled run in chat ${event.conversationId} of ${event.ownerId}`);
					},
					onReport: (error) => this.#failed("runner", error),
				});
				runnerRef.runner = runner;
				this.#host = host;
				this.#runner = runner;
				await runner.start();
				return runner;
			})();
			// A failed start is not cached: the next drain tries again, as a restart would.
			this.#starting.catch(() => {
				if (this.#starting) this.#starting = undefined;
			});
		}
		return this.#starting;
	}

	/** Stops the Runner this drain built and closes its codemode sandbox, so the pools can close behind it. */
	async #shutdownRunner(): Promise<void> {
		const runner = this.#runner;
		const host = this.#host;
		this.#runner = undefined;
		this.#host = undefined;
		this.#starting = undefined;
		await runner?.stop().catch((error) => console.error("runner stop", error));
		await host?.closeCodemode().catch(() => undefined);
		await host?.shutdownTelemetry().catch(() => undefined);
	}

	/** Projects committed outbox rows, announcing each commit to the relay object. When `target` is given, drains only that runtime partition without scanning all sources. */
	protected async project(target?: { ownerId: string; partitionId: string }): Promise<number> {
		const pool = workerPool(this.env, { name: "runner" });
		const pulse = new LiveRelayPulse(liveRelayPost(this.env));
		if (target) {
			const projector = new Projector(pool, { pulse, log: runnerLog(pool), ownerId: target.ownerId, source: runtimeOutboxSource(pool) });
			return projector.drain(target.ownerId, target.partitionId);
		}
		const projector = new Projector(pool, { pulse, log: runnerLog(pool), ...(this.#ownerId ? { ownerId: this.#ownerId } : {}), source: combineSources(runtimeOutboxSource(pool), forgeOutboxSource(pool), chatFeedSource(pool)) });
		return projector.drainAll();
	}

	/**
	 * Projects what just committed, mid-turn: coalesced so a stream of partials runs one drain at a
	 * time, and again while more commits arrived during it. Never overlaps itself; a failure is the
	 * caller's to log, and the next commit (or drain round) tries again — projection is idempotent.
	 */
	protected projectSoon(target?: { ownerId: string; partitionId: string }): Promise<void> {
		if (target) this.#pendingProjectTargets.set(`${target.ownerId}\0${target.partitionId}`, target);
		else this.#projectAllQueued = true;
		if (this.#projectChain) return this.#projectChain;
		this.#projectChain = (async () => {
			try {
				while (this.#projectAllQueued || this.#pendingProjectTargets.size > 0) {
					if (this.#projectAllQueued) {
						this.#projectAllQueued = false;
						this.#pendingProjectTargets.clear();
						this.#projectedMidTurn += await this.project();
						continue;
					}
					const batch = [...this.#pendingProjectTargets.values()];
					this.#pendingProjectTargets.clear();
					for (const next of batch) this.#projectedMidTurn += await this.project(next);
				}
			} finally {
				this.#projectChain = undefined;
			}
		})();
		return this.#projectChain;
	}

	/** Takes (and zeroes) how many commits mid-turn projection applied since the last take. */
	#takeMidTurnProjected(): number {
		const taken = this.#projectedMidTurn;
		this.#projectedMidTurn = 0;
		return taken;
	}

	#relay: CommandRelay | undefined;
	#relayDb: RuntimeDb | undefined;

	/** Hands admitted commands to the runtime inboxes until none hand over. Returns how many were handed and whether deferred or unconfirmed commands still need another round. */
	protected async relayCommands(): Promise<{ handed: number; pending: boolean; deferred?: boolean }> {
		if (!this.#relay) {
			const pool = workerPool(this.env, { name: "runner" });
			const db = new RuntimeDb(pool);
			this.#relayDb = db;
			const inbox = new PartitionInbox(db);
			this.#relay = new CommandRelay({ pool, db, inbox, directory: new PartitionDirectory(db), holder: this.#ownerId ? `worker-runner:${this.#ownerId}` : "worker-runner", ...(this.#ownerId ? { ownerId: this.#ownerId } : {}), onError: (e) => this.#failed("relay", e), elsewhere: async (command) => {
				await deliverToFamily(this.env, command);
				this.#progressAt = Date.now();
			} });
		}
		let handed = 0;
		let undelivered = false;
		if (this.env.FAMILY && this.#ownerId) {
			// A failure here is tried again, and never holds up the commands the Gate admitted.
			handed = await deliverRuntimeInbox(this.env, this.#relayDb!, this.#ownerId).catch((error: unknown) => {
				console.error("relay", error);
				undelivered = true;
				return 0;
			});
		}
		for (let pass = 0; pass < 100; pass++) {
			const moved = await this.#relay.tick();
			this.#progressAt = Date.now();
			handed += moved;
			if (moved === 0) break;
		}
		return { handed, pending: undelivered || this.#relay.deferred > 0 || this.#relay.waiting > 0 || this.#relay.pendingConfirmations > 0, deferred: this.#relay.deferred > 0 };
	}

	/**
	 * Runs a claim+pump tick on the runtime Runner and waits only while a turn is visibly working.
	 * Commits land through `onCommit` (which projects at once and stamps `#lastCommitAt`): while they
	 * keep arriving the turn is active and worth waiting beside; a resident that is merely idle or long
	 * parked releases the drain instead of holding it for the whole bound. How long without a commit
	 * counts as quiet depends on the relay: while it still has work in hand (`relayBusy`: something
	 * handed or still pending, e.g. a first message waiting for create_conversation to route), the
	 * drain should cycle quickly so the next round hands it over — 1s. With the relay idle, a quiet
	 * resident is most likely an LLM turn still waiting for its first token, which routinely takes
	 * 2–8s; breaking every second would burn a drain's rounds on project/relay/settle passes against
	 * Neon for nothing — 10s. Either way the wait ends at once when no resident remains, and 25s caps
	 * a continuously committing turn; the drain's next round (or its retry alarm, while residents
	 * remain) picks the work up again. `idleUnloadMs` on the Runner stays short (1s) so finished
	 * residents release their partition promptly either way.
	 */
	protected async runRunner(relayBusy = false, relayDeferred = false): Promise<boolean> {
		const runner = await this.#timed("runner.create+start", () => this.createRunner());
		await this.#timed("runner.tick", () => runner.tick());
		runner.wake();
		// When a first message is deferred behind create_conversation, runner.tick() has already started
		// creating the conversation: don't burn a full 1s quiet wait before Round 2 hands the message over.
		const quietMs = relayDeferred ? 150 : relayBusy ? 1_000 : 10_000;
		const started = Date.now();
		this.#lastCommitAt = started;
		while (runner.residents.length > 0) {
			if (this.#wakeRequested) break;
			const now = Date.now();
			if (now - started >= 25_000) break;
			if (now - this.#lastCommitAt > quietMs) break;
			await this.#waitInterruptible(50);
		}
		return true;
	}

	/** Ends the tasks whose runs have settled, until none are open. */
	protected async settle(): Promise<boolean> {
		const pool = workerPool(this.env, { name: "runner" });
		const { app } = runtimeOf(this.env);
		const options = { pool, db: new RuntimeDb(pool), app, ...(this.#ownerId ? { ownerId: this.#ownerId } : {}), onError: (e: unknown) => console.error("task settler", e) };
		let more = false;
		for (let pass = 0; pass < 100; pass++) {
			more = await settleTasks(options);
			this.#progressAt = Date.now();
			if (!more) break;
		}
		return more;
	}

	/** One drain to idle. Steps fail apart: a projector failure does not stop commands moving. */
	async drain(): Promise<DrainSummary> {
		if (this.#draining) return this.#draining;
		this.#draining = (async (): Promise<DrainSummary> => {
			await this.#ownerLoaded;
			// Armed before anything runs: a drain that dies with the object is taken up again by this alarm.
			await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
			this.#mark("drain begin");
			let projected = 0;
			let handed = 0;
			let settledTasks = false;
			let runnerWorked = false;
			let moreWork = false;
			for (let round = 0; round < 10; round++) {
				// Clear before relaying so any /wake arriving during relay or runRunner triggers an immediate next round.
				this.#wakeRequested = false;
				const [projectedNow, relayed] = await Promise.all([
					this.#timed("project", () => this.project()).catch((error) => {
						console.error("projector", error);
						return 0;
					}),
					this.#timed("relay", () => this.relayCommands()).catch((error) => {
						console.error("relay", error);
						return { handed: 0, pending: true, deferred: false };
					}),
				]);
				const relayBusy = relayed.handed > 0 || relayed.pending;
				const worked = await this.#timed("runner", () => this.runRunner(relayBusy, Boolean(relayed.deferred))).catch((error) => {
					console.error("runner", error);
					return false;
				});
				const settled = await this.#timed("settle", () => this.settle()).catch((error) => {
					console.error("task settler", error);
					return true;
				});
				// What the Runner committed mid-turn was already projected (and pulsed) from onCommit.
				const midTurn = this.#takeMidTurnProjected();
				projected += projectedNow + midTurn;
				handed += relayed.handed;
				runnerWorked = runnerWorked || worked;
				settledTasks = settledTasks || settled;
				// The next round re-runs relay at once: a first message deferred behind create_conversation
				// is handed over in this same drain, the round after the Runner routes its chat — no
				// alarm, no new wake, no second ceremony. A resident still running, a deferred/unconfirmed
				// relay command, or a fresh /wake that arrived mid-round is work remaining.
				moreWork = this.#wakeRequested || settled || projectedNow > 0 || midTurn > 0 || relayed.handed > 0 || relayed.pending || (this.#runner?.residents.length ?? 0) > 0;
				if (!moreWork) break;
			}
			// Let the last mid-turn projection finish before the Runner and pools close under it.
			if (this.#projectChain) await Promise.race([this.#projectChain.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5_000))]);
			projected += this.#takeMidTurnProjected();
			const summary: DrainSummary = { projected, handed, settledTasks, runnerWorked, moreWork: moreWork || this.#wakeRequested };
			this.#mark(`drain end ${JSON.stringify(summary)}`);
			await this.ctx.storage.put("lastDrain", { at: Date.now(), ...summary }).catch(() => undefined);
			await this.#rearm(summary).catch((error: unknown) => this.#failed("alarm", error));
			await wakeObject(this.env, this.env.MAINTENANCE, "maintenance", "/wake");
			// Only a drained Runner is stopped: one whose residents are still running (or a fresh /wake arrived during teardown) stays up.
			if ((this.#runner?.residents.length ?? 0) === 0 && !this.#wakeRequested) await this.#shutdownRunner().catch((error) => console.error("runner shutdown", error));
			this.#relay = undefined;
			if (!this.#wakeRequested) await closeWorkerPools("runner").catch(() => undefined);
			return summary;
		})();
		const watch = this.#watch();
		this.#draining = this.#draining.finally(() => {
			clearInterval(watch);
			this.#draining = undefined;
		});
		return this.#draining;
	}

	/**
	 * A step that never ends would hold every later wake behind it. A drain that has not moved for `stallMs` resets the object,
	 * which ends everything it was doing, and the alarm armed when it began starts over.
	 */
	#watch(): ReturnType<typeof setInterval> {
		this.#progressAt = Date.now();
		return setInterval(() => {
			if (Date.now() - this.#progressAt <= this.stallMs) return;
			this.#progressAt = Date.now();
			const step = this.#trace.at(-1);
			console.error("runner drain stalled", step);
			// Synced first: a reset discards what has not reached the disk.
			void this.ctx.storage
				.put("stall", { at: Date.now(), step })
				.then(() => this.ctx.storage.sync())
				.catch(() => undefined)
				.then(() => this.ctx.abort("the drain stopped making progress"));
		}, Math.min(5_000, this.stallMs / 4));
	}

	/** Arms the alarm for what PostgreSQL still owes this shard, or clears it. */
	async #rearm(summary: DrainSummary): Promise<void> {
		const owedAt = await this.owedAt().catch((error: unknown) => {
			this.#failed("owed", error);
			return Date.now();
		});
		const owed = owedAt !== null || summary.moreWork;
		const moved = summary.handed > 0 || summary.projected > 0 || (this.#runner?.residents.length ?? 0) > 0;
		// Drains in a row that left work owed and moved none of it: each waits twice as long as the one before.
		const idle = owed && !moved ? ((await this.ctx.storage.get<number>("idleDrains")) ?? 0) + 1 : 0;
		await this.ctx.storage.put("idleDrains", idle);
		// Decided and set with no await between, so that the alarm of a wake that arrives now is not overwritten.
		if (this.#wakeRequested) await this.ctx.storage.setAlarm(Date.now() + ARM_AHEAD_MS);
		else if (!owed) await this.ctx.storage.deleteAlarm();
		else await this.ctx.storage.setAlarm(Math.max(owedAt ?? 0, Date.now() + Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** Math.max(0, idle - 1))));
	}

	/**
	 * When PostgreSQL next has work for this shard: a command admitted and not taken, or a partition that needs a Runner or
	 * comes due. A conversation family's partition counts only while the runtime's inbox holds something to hand it. Null when
	 * nothing is owed.
	 */
	protected async owedAt(): Promise<number | null> {
		const client = await workerPool(this.env, { name: "runner" }).connect();
		try {
			await client.query("BEGIN");
			await client.query("SELECT set_config('pim.scope', 'all', true)");
			const { rows } = await client.query<{ at: Date | null }>(
				`SELECT min(at) AS at FROM (
					SELECT greatest(available_at, claimed_until) AS at FROM pim_app.command_inbox WHERE $1::text IS NULL OR owner_id = $1
					UNION ALL
					SELECT CASE WHEN d.state = 'needs_owner' THEN coalesce(p.lease_expires_at, now()) ELSE greatest(d.next_due_at, p.lease_expires_at) END
					FROM pim_runtime.due_work d JOIN pim_runtime.partitions p USING (owner_id, partition_id)
					WHERE ($1::text IS NULL OR d.owner_id = $1) AND p.holder_id IS DISTINCT FROM $2 AND (d.state = 'needs_owner' OR d.next_due_at IS NOT NULL)
					UNION ALL
					SELECT now() FROM pim_runtime.command_inbox c JOIN pim_runtime.partitions p USING (owner_id, partition_id)
					WHERE ($1::text IS NULL OR c.owner_id = $1) AND p.holder_id = $2 AND c.done_at IS NULL
				) owed`,
				[this.#ownerId ?? null, FAMILY_HOLDER],
			);
			await client.query("COMMIT");
			return rows[0]?.at?.getTime() ?? null;
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async alarm(): Promise<void> {
		await this.drain().catch((error) => console.error("runner drain", error));
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (this.env.PIM_INGRESS_SECRET && request.headers.get("x-pim-ingress-secret") !== this.env.PIM_INGRESS_SECRET) return json({ error: "forbidden" }, 403);
		if (url.pathname === "/internal/relay-stream" && request.method === "POST") {
			const body = (await request.json().catch(() => ({}))) as { ownerId?: string; target?: string; message?: never };
			if (typeof body.ownerId === "string" && body.message) liveRelayBusOf(this.env).hear(body.ownerId, body.target, body.message);
			return json({ ok: true });
		}
		if (url.pathname === "/wake" && request.method === "POST") {
			// A first wake may name the shard's owner (a legacy-named object bound by its first caller); a named shard keeps its own owner.
			const body = (await request.json().catch(() => ({}))) as { ownerId?: unknown };
			if (typeof body.ownerId === "string" && body.ownerId) await this.#bindOwner(body.ownerId);
			this.signalWake();
			// Answered once the work is recorded. The drain runs in the alarm, so a caller that gives up (a Gate's `waitUntil`
			// ends after 30 seconds) takes nothing with it; one under way hears the wake at once.
			await armAlarm(this.ctx.storage, Date.now());
			return json({ ok: true }, 202);
		}
		if (url.pathname === "/status") {
			await this.#ownerLoaded;
			return json({ draining: this.#draining !== undefined, ...(this.#ownerId ? { ownerId: this.#ownerId } : {}), lastDrain: (await this.ctx.storage.get("lastDrain")) ?? null, lastError: (await this.ctx.storage.get("failure")) ?? null, lastStall: (await this.ctx.storage.get("stall")) ?? null, trace: this.#trace.length > 0 ? this.#trace : ((await this.ctx.storage.get("steps")) ?? []), nextAlarm: await this.ctx.storage.getAlarm() });
		}
		return json({ error: "not found" }, 404);
	}
}
