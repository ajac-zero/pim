import { createHash } from "node:crypto";
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Conversation, type ConversationId, type DocumentId, type EntryId, Harness, LiveDoc, type TaskId } from "@earendil-works/pi-durable";
import { BadRequestError, ConflictError, httpStatus, NotFoundError, PimError, RefusedError, UnauthorizedError } from "@pim/app/errors";
import { type Principal, PublicChatId } from "@pim/contracts/identity";
import { serializeCursor } from "@pim/contracts/live-seam";
import { LiveHub } from "@pim/live/server/hub";
import { type AttachedLiveConnection, attachLiveConnection } from "@pim/live/server/ws-server";
import { BUILTIN_COMMANDS, type Command as RuntimeCommand, type CommandHost, CommandRejected, type Input, removing } from "@pim/runtime/commands";
import { Db as RuntimeDb } from "@pim/runtime/db";
import { FAMILY_HOLDER, PartitionDirectory } from "@pim/runtime/directory";
import { entryMedia, mediaKey } from "@pim/runtime/entry-media";
import { ExternalOperations } from "@pim/runtime/external";
import { pgIdSource } from "@pim/runtime/ids";
import { ident } from "@pim/runtime/records";
import { assessInspection, liveDueTimes } from "@pim/runtime/quiescence";
import { abortWithin, DEFAULT_ABORT_GRACE_MS, DEFAULT_STALL_MS, RunWatch, settledWithin, stallNote } from "@pim/runtime/watchdog";
import { type DurableSqliteStorage, partitionRow, rows } from "@pim/runtime/sqlite-db";
import { readSourcePage, type SourceCommit, type SourcePage, type SourceProgress, type SourceTrim, trimSourceOutbox } from "@pim/runtime/sqlite-outbox";
import { fenceHandback, handBackPartition, type HandbackCounts } from "@pim/runtime/sqlite-handback";
import { reconcileSqliteCommit, SqlitePiStorage, sqliteMediaRefs } from "@pim/runtime/sqlite-storage";
import { createAgentHost } from "@pim/server/agent-host";
import { LiveAuthorizer } from "@pim/server/identity";
import { contextOf } from "@pim/server/runtime-source";
import { createWorkerCodemodeSandbox } from "../codemode.ts";
import { envRecordOf, workerPool, type WorkerEnv } from "../env.ts";
import { FOREVER } from "../family/routing.ts";
import { FamilySearch } from "../family/search.ts";
import { reportStatus } from "../family/status.ts";
import { type ChatStatus, type FamilyScope, type FamilySnapshot, FamilyStore } from "../family/store.ts";
import { LocalPulse } from "../pulse.ts";
import { keyringOfEnv, liveRelayBusOf, liveRelayNameFor, runtimeOf, wakeRunner } from "../runtime.ts";
import { ARM_AHEAD_MS, armAlarm } from "../sink/alarm.ts";
import type { MessageRef } from "../sink/family-truth.ts";
import type { DeliveryReport, SearchQueueMessage } from "../sink/transport.ts";
import { chatTopic, type LiveEvent, type ProjectionCursor } from "@pim/live/contracts";
import type { Resolved } from "@pim/live/server/log-store";
import { LIVE_PATHS } from "./live-relay.ts";

export type { FamilyScope, FamilySnapshot };

/** The object that serves a scope. */
export const familyNameFor = (scope: Pick<FamilyScope, "ownerId" | "partitionId">): string => `family:${scope.ownerId}:${scope.partitionId}`;

/** Who asks: the person's session or token, as the gateway authenticated it. The object checks that it still stands. */
export type FamilyCaller = Extract<Principal, { kind: "user" | "token" }>;

export type FamilyReply<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

/** What became of a command. `accepted` is stored durably here and will be applied by the object's alarm, without its caller. */
export type FamilyAdmission = { readonly commandId: string; readonly state: "done" | "accepted"; readonly duplicate: boolean };

/**
 * What became of handing a family back to PostgreSQL. `already` was handed back before, and nothing was copied now. `draining` means tasks are still running, so nothing was
 * handed over: new work is held while they end, and the family is asked again.
 */
export type FamilyHandback = { readonly state: "handed_back"; readonly copied: HandbackCounts } | { readonly state: "already" } | { readonly state: "draining"; readonly running: number };

/** `stop` ends the runs that are at work instead of waiting for them. `drainMs` is how long new work is held unless the family is asked again. */
export type HandbackOptions = { readonly stop?: boolean; readonly drainMs?: number };

/** A command for a family that PostgreSQL holds now. It is thrown, not answered, so the relay keeps it and hands it to PostgreSQL. */
class HandedBack extends Error {
	override readonly name = "HandedBack";
	constructor() {
		super("This conversation family was handed back to PostgreSQL");
	}
}

export type FamilyMessage = { readonly commandId: string; readonly publicChatId: string; readonly content: Input; readonly whenBusy?: "steer" | "followUp" | "reject" };

/** A command of a chat as the application admitted it, handed over by the Worker's relay (`../family/deliver.ts`). */
export type DeliveredCommand = { readonly commandId: string; readonly kind: string; readonly publicChatId: string; readonly piRequestId: string; readonly payload: Record<string, unknown> };

type Command = { type: "create"; commandId: string; publicChatId: string } | ({ type: "command" } & DeliveredCommand);

type Held = {
	scope: FamilyScope;
	db: RuntimeDb;
	host: ReturnType<typeof createAgentHost>;
	storage: SqlitePiStorage;
	harness: Harness;
	/** What this Harness has seen of its running work: a new one starts over, as a new owner of a PostgreSQL partition does. */
	watch: RunWatch;
};

/** A streaming answer and tool output are committed, and so shown, a few times a second rather than at every token. */
const PROGRESS = { partialIntervalMs: 250, outputIntervalMs: 250, persistWithinMs: 0 };
/** The alarm kept armed while a run is driven, so an object that dies in it is woken again. */
const RECOVERY_MS = 10_000;
/** The longest one alarm drives before it hands over to the next. */
const DRIVE_MS = 20_000;
/** How long a family that is draining holds new work unless asked again: long enough for a run to end, and a rollback that was abandoned heals itself. */
const DRAIN_MS = 10 * 60_000;
/** Commands that start a run or a chat, held while a family drains. The rest settle what is already under way. */
const STARTS_WORK: ReadonlySet<string> = new Set(["user_message", "trigger_fire", "coding_wake", "compact", "compaction_handoff", "retry_from", "fork"]);
/** A sleep at least this far away is left to an alarm; a nearer one is driven through. */
const LONG_WAIT_MS = 15_000;
const REVALIDATE_MS = 5_000;
/** How long after a sidebar line or a socket could not be told it is tried again. */
const RETELL_MS = 5_000;
const RETELL_MAX_MS = 300_000;
/** Events read at a time for the owner's sockets, and the largest sent with its hint rather than read back. */
const RELAY_PAGE = 100;
const RELAY_INLINE = 65_536;

/** Whether pi has made its tables here. */
const entriesExist = (storage: DurableSqliteStorage): boolean => storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pim_rt_entries'").toArray().length > 0;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const json = (body: unknown, status: number): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const report = (error: unknown) => console.error("family", error);

/**
 * One conversation family (or an owner's home) as one Durable Object: pi-durable's Harness over `SqlitePiStorage` on the object's own SQLite, run with the production
 * agent host (`createAgentHost`). The object is the only writer of its partition. PostgreSQL stays the authority for who may ask, the agent and its models, approvals,
 * the owner's one id sequence and the directory of chats.
 *
 * A command is stored here before it is applied: at once when it can be, else by the object's alarm, which also drives the run, so a caller that goes away changes
 * nothing. Live sockets are served from the object's own log (`../family/store.ts`), by the same `LiveHub` and frames as the Live service.
 *
 * What search holds of the family is exported from here too (`../family/search.ts`), in the same alarm and never in the chat's way.
 *
 * The methods are for this Worker's own code, through the `FAMILY` binding. A new chat of this Worker is kept here (`../family/routing.ts`): the Gate admits its
 * commands into the application's ledger as for any chat, the Runner's relay hands them over (`deliver`), and the object applies each as the PostgreSQL Runner
 * would (`@pim/runtime/commands`), and stops a run that makes no progress as the Runner does (`@pim/runtime/watchdog`, `PIM_RUN_STALL_MS`). What it streams goes to the owner's sockets through `LiveRelayDO` with no PostgreSQL in between, and each chat's sidebar line
 * is told at the start and end of a run (`../family/status.ts`).
 */
export class ConversationFamilyDO extends DurableObject<WorkerEnv> {
	readonly #sql: DurableSqliteStorage;
	#store: FamilyStore;
	#search: FamilySearch;
	readonly #pulse = new LocalPulse();
	readonly #sockets = new Map<WorkerWebSocket, { attached: AttachedLiveConnection; checkedAt: number }>();
	/** Topics with events no socket has been told of, with the newest commit of each. */
	readonly #dirty = new Map<string, number>();
	/** Live documents that streamed more since their value was last read, by document. Only invalidations: they die with the isolate. */
	readonly #streamed = new Map<number, { marker: SourceProgress; storage: SqlitePiStorage }>();
	/** Decisions whose call had not parked when they were applied: pi remembers them in memory only, so they stay unsettled. */
	readonly #requested = new Set<string>();
	#hub: LiveHub | undefined;
	#held: Held | undefined;
	#tail: Promise<unknown> = Promise.resolve();
	#announcing: Promise<void> = Promise.resolve();
	/** As the PostgreSQL Runner reads them: how long a run may make no progress (0 turns the watchdog off), and how long a stop waits for a run to end. */
	readonly #stallMs: number;
	readonly #graceMs: number;
	#failures = 0;
	#reporting: Promise<void> = Promise.resolve();
	/** Something PostgreSQL's side has to hear of: a chat finished, waits, or queued work for others. */
	#wakeOwed = false;
	/** Reports that failed in a row, which space out the next tries. */
	#untold = 0;
	/** Topics whose events have not reached the owner's sockets, and how far each has. */
	readonly #unsent = new Set<string>();
	readonly #sent = new Map<string, number>();

	constructor(ctx: WorkerDOState, env: WorkerEnv) {
		super(ctx, env);
		this.#sql = ctx.storage as unknown as DurableSqliteStorage;
		this.#store = new FamilyStore(this.#sql);
		this.#search = this.#familySearch();
		this.#stallMs = env.PIM_RUN_STALL_MS ? Number(env.PIM_RUN_STALL_MS) : DEFAULT_STALL_MS;
		this.#graceMs = env.PIM_STOP_GRACE_MS ? Number(env.PIM_STOP_GRACE_MS) : DEFAULT_ABORT_GRACE_MS;
		// An alarm lost with the isolate that set it is set again by the next wake.
		ctx.blockConcurrencyWhile(async () => {
			const due = this.#search.deadline();
			if (due !== null) await armAlarm(ctx.storage, due);
		}).catch(report);
	}

	#familySearch(): FamilySearch {
		return new FamilySearch(this.env, this.#sql, () => this.#store.scope(), { deleted: (publicChatId) => this.#chatDeleted(publicChatId) });
	}

	// ---- typed entrypoints ----

	/** Start the runtime conversation of a chat the application made in this partition. */
	create(scope: FamilyScope, caller: FamilyCaller, input: { commandId: string; publicChatId: string }): Promise<FamilyReply<FamilyAdmission>> {
		return this.#reply(async () => {
			await this.#authorize(scope, caller, "api:write");
			await this.#appChat(scope, input.publicChatId);
			const { app } = runtimeOf(this.env);
			const home = await app.db.owner(scope.ownerId, async (tx) => (await tx.query("SELECT home FROM pim_app.partitions WHERE owner_id = $1 AND partition_id = $2", [scope.ownerId, scope.partitionId])).rows[0]?.home);
			if (home !== (scope.kind === "home")) throw new BadRequestError(`This partition is not the owner's ${scope.kind}`);
			await this.#bind(scope);
			return this.#admit({ type: "create", commandId: input.commandId, publicChatId: input.publicChatId });
		});
	}

	/**
	 * A command the application admitted for a chat of this family: its ledger is the authority for who asked, so no session is checked again. Refusals are answers,
	 * which end the command; anything else is thrown, and the relay hands it over again.
	 */
	deliver(scope: FamilyScope, command: DeliveredCommand): Promise<FamilyReply<FamilyAdmission>> {
		return this.#reply(async () => {
			this.#matches(scope);
			await this.#appChat(scope, command.publicChatId, { deleted: command.kind === "abort" });
			await this.#bind(scope).catch((error: unknown) => {
				if (this.#store.handback()) throw new HandedBack();
				throw error;
			});
			const { commandId, kind, publicChatId, piRequestId, payload } = command;
			return this.#admit({ type: "command", commandId, kind, publicChatId, piRequestId, payload });
		});
	}

	submit(scope: FamilyScope, caller: FamilyCaller, message: FamilyMessage): Promise<FamilyReply<FamilyAdmission>> {
		return this.#reply(async () => {
			await this.#authorize(scope, caller, "api:write");
			await this.#appChat(scope, message.publicChatId);
			if (message.content === undefined || message.content.length === 0) throw new BadRequestError("A message needs content");
			const { app } = runtimeOf(this.env);
			// A message starts a run, which counts against the owner's day as it does when the Gate admits it.
			const count = () => app.db.owner(scope.ownerId, async (tx) => void (await app.conversations.quota?.admitRun(tx, scope.ownerId)));
			const payload = { content: message.content, ...(message.whenBusy ? { whenBusy: message.whenBusy } : {}) };
			return this.#admit({ type: "command", commandId: message.commandId, kind: "user_message", publicChatId: message.publicChatId, piRequestId: message.commandId, payload }, count);
		});
	}

	/** Stop the chat's run, and withdraw what it waited on from the person. */
	interrupt(scope: FamilyScope, caller: FamilyCaller, input: { commandId: string; publicChatId: string }): Promise<FamilyReply<FamilyAdmission>> {
		return this.#reply(async () => {
			await this.#authorize(scope, caller, "api:write");
			await this.#appChat(scope, input.publicChatId);
			return this.#admit({ type: "command", commandId: input.commandId, kind: "abort", publicChatId: input.publicChatId, piRequestId: input.commandId, payload: {} });
		});
	}

	/**
	 * Start the runtime conversation of a fork the application made of a chat of this family, at one of its entries. The fork shows what the chat said up to there.
	 */
	fork(scope: FamilyScope, caller: FamilyCaller, input: { commandId: string; publicChatId: string; from: string; at: string }): Promise<FamilyReply<FamilyAdmission>> {
		return this.#reply(async () => {
			await this.#authorize(scope, caller, "api:write");
			await this.#appChat(scope, input.publicChatId);
			await this.#appChat(scope, input.from);
			const { app } = runtimeOf(this.env);
			const parent = await app.db.owner(scope.ownerId, async (tx) => (await tx.query("SELECT forked_from::text AS parent FROM pim_app.conversations WHERE owner_id = $1 AND public_chat_id = $2", [scope.ownerId, input.publicChatId])).rows[0]?.parent);
			if (parent !== input.from) throw new BadRequestError("The application did not make that chat as a fork of this one");
			return this.#admit({ type: "command", commandId: input.commandId, kind: "fork", publicChatId: input.publicChatId, piRequestId: input.commandId, payload: { at: input.at, parent: input.from } });
		});
	}

	/** Wake the call parked on an approval that has been decided. The decision is read from the application, never taken from the caller. */
	decide(scope: FamilyScope, caller: FamilyCaller, input: { approvalId: string }): Promise<FamilyReply<FamilyAdmission>> {
		return this.#reply(async () => {
			await this.#authorize(scope, caller, "approval:decide");
			const approval = await this.#approval(scope.ownerId, input.approvalId);
			if (approval.state === "waiting") throw new ConflictError("That approval has not been decided", "approval_waiting");
			const commandId = `approval:${input.approvalId}`;
			const approved = approval.state === "approved" || approval.state === "timed_out_approved";
			return this.#admit({ type: "command", commandId, kind: "approval_decision", publicChatId: approval.publicChatId, piRequestId: commandId, payload: { taskId: approval.taskId, approved, approvalId: input.approvalId } });
		});
	}

	snapshot(scope: FamilyScope, caller: FamilyCaller, publicChatId: string, page: { before?: string; limit?: number } = {}): Promise<FamilyReply<FamilySnapshot>> {
		return this.#reply(async () => {
			await this.#authorize(scope, caller, "api:read");
			await this.#appChat(scope, publicChatId);
			await this.#current();
			return this.#page(publicChatId, page);
		});
	}

	/** A page of a chat for this Worker's own readers (the transcript routes, `read_chat`), who checked whose it is. */
	page(scope: FamilyScope, publicChatId: string, page: { before?: string; limit?: number } = {}): Promise<FamilyReply<FamilySnapshot>> {
		return this.#reply(async () => {
			this.#matches(scope);
			await this.#appChat(scope, publicChatId);
			await this.#current();
			return this.#page(publicChatId, page);
		});
	}

	#page(publicChatId: string, page: { before?: string; limit?: number }): FamilySnapshot {
		// A chat nothing has been said in yet has no conversation here.
		if (this.#store.conversationOf(publicChatId) === undefined) return { messages: [], nextBefore: null, queue: [], busy: false, liveCursor: null };
		return this.#store.page(publicChatId, page);
	}

	// ---- what the application reads of a chat kept here (`App.keptChats`) ----

	/** The newest stored entries of a chat, newest first. */
	entries(scope: FamilyScope, publicChatId: string, limit: number): Promise<{ kind?: string; model?: { role?: string; content?: unknown; directReply?: unknown; stopReason?: string }[] }[]> {
		return this.#stored(scope, publicChatId, [], (conversationId) =>
			rows<{ record: string }>(this.#sql, "SELECT record FROM pim_rt_entries WHERE conversation_id = ? ORDER BY id DESC LIMIT ?", conversationId, Math.max(1, Math.min(200, limit))).map((row) => JSON.parse(row.record) as { kind?: string }),
		);
	}

	submission(scope: FamilyScope, publicChatId: string, requestId: string): Promise<{ status: string; reason?: unknown } | undefined> {
		return this.#stored(scope, publicChatId, undefined, (conversationId) => {
			const row = rows<{ status: string; record: string }>(this.#sql, "SELECT status, record FROM pim_rt_submissions WHERE conversation_id = ? AND request_id = ?", conversationId, ident(requestId))[0];
			return row && { status: row.status, reason: (JSON.parse(row.record) as { reason?: unknown }).reason };
		});
	}

	taskStatus(scope: FamilyScope, publicChatId: string, taskId: number): Promise<string | undefined> {
		return this.#stored(scope, publicChatId, undefined, (conversationId) => rows<{ status: string }>(this.#sql, "SELECT status FROM pim_rt_tasks WHERE id = ? AND conversation_id = ?", taskId, conversationId)[0]?.status);
	}

	async #stored<T>(scope: FamilyScope, publicChatId: string, none: T, read: (conversationId: number) => T): Promise<T> {
		this.#matches(scope);
		await this.#current();
		const conversationId = this.#store.scope() ? this.#store.conversationOf(publicChatId) : undefined;
		return conversationId === undefined ? none : read(conversationId);
	}

	// ---- the owner's sockets read the log from `LiveRelayDO` ----

	liveBounds(scope: FamilyScope, publicChatId: string): Promise<{ head: number; min: number | null }> {
		return this.#livelog(scope, publicChatId, { head: 0, min: null }, (topic) => this.#store.bounds(scope.ownerId, topic));
	}

	liveRead(scope: FamilyScope, publicChatId: string, after: number, limit: number): Promise<LiveEvent[]> {
		return this.#livelog(scope, publicChatId, [], (topic) => this.#store.read(scope.ownerId, topic, after, limit));
	}

	liveResolve(scope: FamilyScope, publicChatId: string, cursor: ProjectionCursor): Promise<Resolved> {
		return this.#livelog(scope, publicChatId, { missing: "expired" }, (topic) => this.#store.resolve(scope.ownerId, topic, cursor));
	}

	async #livelog<T>(scope: FamilyScope, publicChatId: string, none: T, read: (topic: string) => Promise<T>): Promise<T> {
		this.#matches(scope);
		// A deleted chat says nothing more, not even what it said; nor does one PostgreSQL holds now.
		if (this.#store.handback() && (await this.#serial(() => this.#handedBack()))) return none;
		return this.#store.scope() && !this.#search.isDeleted(publicChatId) ? read(chatTopic(publicChatId)) : none;
	}

	/** For operations and the integration: what is still owed. `search` is null where nothing is exported. */
	status(scope: FamilyScope): Promise<FamilyReply<{ open: boolean; pendingCommands: number; unpublishedChats: number; trimPending: boolean; alarm: number | null; search: ReturnType<FamilySearch["health"]> }>> {
		return this.#reply(async () => {
			this.#matches(scope);
			return { open: this.#held !== undefined, pendingCommands: this.#store.pendingCommands().length, unpublishedChats: this.#store.unpublished().length, trimPending: this.#trimPending(), alarm: await this.ctx.storage.getAlarm(), search: this.#search.health() };
		});
	}

	// ---- the way back to PostgreSQL ----

	/**
	 * Hand this family back to PostgreSQL, so that a Runner serves its chats and this object never writes them again: for rolling back to a Worker without conversation families.
	 *
	 * Nothing that is running is handed over, so no model request is paid for twice and no tool call is left to be judged by another process. Commands already stored are
	 * applied; while tasks still run the answer is `draining`, new work is held for later (the relay keeps it for PostgreSQL), and the family is asked again. A call parked on
	 * a person, a retry that is not due soon and input queued behind such a call are handed over as they are. With `stop`, the runs at work are ended as the stop button ends
	 * them, except that what waits behind them stays queued. A task that has not ended and a tool call whose outcome is not known refuse the handover (`effects_uncertain`).
	 *
	 * Every record is then copied, checked and handed over in one PostgreSQL transaction (`@pim/runtime/sqlite-handback`). Until that commits, the family is still this
	 * object's and nothing is lost; asked again after it did, it answers `already`. What the object stored is kept, sealed, until the account is erased.
	 */
	evacuate(scope: FamilyScope, options: HandbackOptions = {}): Promise<FamilyReply<FamilyHandback>> {
		return this.#reply(async () => {
			this.#matches(scope);
			return this.#serial(async (): Promise<FamilyHandback> => {
				const db = this.#db();
				// An attempt that was cut short is settled first.
				if ((await this.#handedBack()) || (await this.#heldByPostgres(db, scope))) {
					this.#store.setHandback("done");
					this.ctx.waitUntil(wakeRunner(this.env, scope.ownerId).catch(report));
					await this.ctx.storage.deleteAlarm();
					return { state: "already" };
				}
				const running = await this.#quiesce(scope, db, options.stop === true);
				if (running > 0) {
					this.#store.drainUntil(Date.now() + (options.drainMs ?? DRAIN_MS));
					await this.#wake();
					return { state: "draining", running };
				}
				this.#store.setHandback("sealing");
				try {
					const copied = await this.#handBack(db, scope);
					this.#store.setHandback("done");
					this.#store.drainUntil(0);
					this.#unsent.clear();
					this.#sent.clear();
					this.#dirty.clear();
					this.#streamed.clear();
					for (const socket of this.ctx.getWebSockets()) socket.close(1012, "this chat moved");
					this.#sockets.clear();
					// The Runner claims what is left to do. It answers once it has drained, which may take turns: never waited for. The alarm armed for this attempt stays,
					// and wakes it again should this be lost.
					this.ctx.waitUntil(wakeRunner(this.env, scope.ownerId).catch(report));
					return { state: "handed_back", copied };
				} catch (error) {
					// The answer to COMMIT may have been lost: PostgreSQL says whether the family is still this object's.
					await this.#settleHandback(db, scope).catch(report);
					throw error;
				}
			});
		});
	}

	/** Bring the family to where none of it is running, as far as asking can; how many tasks still are. */
	async #quiesce(scope: FamilyScope, db: RuntimeDb, stop: boolean): Promise<number> {
		if (!this.#store.scope()) return 0;
		await this.#applyPending();
		if (this.#store.pendingCommands().length > 0) throw new ConflictError("Commands are still to be applied", "commands_pending");
		if (!this.#held && this.#liveTasks().size === 0 && this.#store.unsettledSignals().length === 0 && this.#store.unpublished().length === 0 && this.#store.unconfirmed().length === 0) return 0;
		const held = await this.#open();
		await this.#applySignals(held);
		await this.#publishDirectory(held);
		held.harness.resume();
		let { running = [] } = await this.#assess(held);
		if (stop && running.length > 0) {
			await this.#stopRunning(scope, held, running);
			if (this.#held !== held) return running.length;
			running = (await this.#assess(held)).running ?? [];
		}
		if (running.length > 0) return running.length;
		const live = this.#liveTasks();
		const unknown = live.size === 0 ? [] : (await new ExternalOperations(db).unsettled(scope.ownerId, scope.partitionId)).filter((operation) => operation.state !== "pending" && live.has(Number(operation.taskId)));
		if (unknown.length > 0) throw new ConflictError(`It is not known whether ${unknown.length} tool call(s) reached the other service, and the task that made each has not ended: stop that chat, then ask again`, "effects_uncertain");
		return 0;
	}

	#liveTasks(): Set<number> {
		return new Set(entriesExist(this.#sql) ? rows<{ id: number }>(this.#sql, "SELECT id FROM pim_rt_tasks WHERE status <> 'terminal'").map((row) => row.id) : []);
	}

	/** The way on for a run that does not end by itself: end each run at work. What is queued behind it stays queued, unlike after a person's stop. */
	async #stopRunning(scope: FamilyScope, held: Held, running: readonly number[]): Promise<void> {
		const runs = new Set<TaskId>();
		for (const { record } of (await held.harness.inspect(BACKGROUND_CONTEXT)).tasks) {
			if (!running.includes(record.id)) continue;
			const live = await held.harness.snapshot(LiveDoc, record.conversationId as ConversationId, BACKGROUND_CONTEXT);
			runs.add((live?.run?.taskId ?? record.id) as TaskId);
			const chat = this.#store.chatOf(record.conversationId);
			if (chat) await this.#withdraw(scope, chat);
		}
		const stopped = Promise.all(
			[...runs].map(async (task) => {
				await held.harness.abortTask(task, BACKGROUND_CONTEXT);
				await held.harness.waitForTask(task, BACKGROUND_CONTEXT);
			}),
		);
		if (await settledWithin(stopped.catch(report), this.#graceMs)) return;
		// As for a stop that does not take (`#stopRun`): the abort mark is durable, so the Harness is given up with the run in it and the next open ends it.
		if (this.#held === held) await this.#release(this.#detach()!, false);
	}

	async #handBack(db: RuntimeDb, scope: FamilyScope): Promise<HandbackCounts> {
		await this.#close();
		// Nothing still telling the sidebar or a socket writes after the projections are reset. Announcing may report in turn.
		await this.#announcing;
		await this.#reporting;
		// Armed before the transaction: an object that dies in it, or after it committed, is woken to see which.
		await this.ctx.storage.setAlarm(Date.now() + RECOVERY_MS);
		const fence = Number((await db.read<{ epoch: string }>(scope.ownerId, "SELECT epoch FROM pim_runtime.partitions WHERE owner_id = $1 AND partition_id = $2", [scope.ownerId, scope.partitionId])).rows[0]!.epoch);
		return db.transaction(scope.ownerId, async (client) => {
			// What the family told of its chats is numbered apart from their commits: the projector starts over and builds them from PostgreSQL's records.
			for (const table of ["projection_watermarks", "projection_applied", "chat_transcript_projection", "chat_fork_links"]) await client.query(`DELETE FROM pim_projection.${table} WHERE partition_id = $1`, [scope.partitionId]);
			await client.query("DELETE FROM pim_projection.live_stream_heads WHERE partition_id = $1 AND topic LIKE 'chat:%'", [scope.partitionId]);
			await client.query("UPDATE pim_projection.sidebar_session_projection SET commit_seq = 0 WHERE partition_id = $1", [scope.partitionId]);
			await client.query("INSERT INTO pim_runtime.family_evacuations (owner_id, partition_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [scope.ownerId, scope.partitionId]);
			return handBackPartition(client, entriesExist(this.#sql) ? this.#sql : undefined, { ownerId: scope.ownerId, partitionId: scope.partitionId, fence, settledSignals: this.#store.settledSignals(), notes: this.#store.notes() });
		});
	}

	/** Whether PostgreSQL holds the partition now: it does once it was handed back, and only then, for a partition placed with this object. */
	async #heldByPostgres(db: RuntimeDb, scope: FamilyScope): Promise<boolean> {
		const row = (await db.read<{ holder_id: string | null }>(scope.ownerId, "SELECT holder_id FROM pim_runtime.partitions WHERE owner_id = $1 AND partition_id = $2", [scope.ownerId, scope.partitionId])).rows[0];
		if (!row) throw new NotFoundError("No such conversation family");
		return row.holder_id !== FAMILY_HOLDER;
	}

	/**
	 * Finish or undo a hand-over that was cut short, by what PostgreSQL holds. Not by a read: a COMMIT PostgreSQL has yet to finish is waited for, and an attempt that has not
	 * committed by then never will, so the object and a Runner can never both come to write the family (`fenceHandback`).
	 */
	async #settleHandback(db: RuntimeDb, scope: FamilyScope): Promise<void> {
		const ours = await db.transaction(scope.ownerId, (client) => fenceHandback(client, scope.ownerId, scope.partitionId));
		this.#store.setHandback(ours ? undefined : "done");
		if (!ours) this.ctx.waitUntil(wakeRunner(this.env, scope.ownerId).catch(report));
		else if (this.#store.scope()) await this.#wake();
	}

	/** A read of a family PostgreSQL holds now would answer from the sealed copy, which no longer changes: it is refused, and asked again goes to PostgreSQL. */
	async #current(): Promise<void> {
		if (this.#store.handback() && (await this.#serial(() => this.#handedBack()))) throw new ConflictError("This chat moved; load it again", "chat_moved");
	}

	/** True when the family is PostgreSQL's now. Call it only inside `#serial`, where no hand-over is under way: one left unsettled is settled first. */
	async #handedBack(): Promise<boolean> {
		const scope = this.#store.scope();
		if (this.#store.handback() === "sealing" && scope) await this.#settleHandback(this.#db(), scope);
		return this.#store.handback() !== undefined;
	}

	// ---- search and the application's changes ----

	/** The application changed these chats of the family. Stored before this answers; the alarm reads them from the application. */
	chatsChanged(scope: FamilyScope, publicChatIds: readonly string[]): Promise<FamilyReply<null>> {
		return this.#reply(async () => {
			this.#matches(scope);
			if (this.#store.scope() && !this.#store.handback()) {
				this.#search.changed(publicChatIds);
				await this.#wake();
			}
			return null;
		});
	}

	/** Has the family tell its owner's index how complete it is, which also starts the export of a family that never ran it. */
	searchWake(scope: FamilyScope): Promise<FamilyReply<null>> {
		return this.#reply(async () => {
			this.#matches(scope);
			if (this.#store.scope() && !this.#store.handback()) {
				this.#search.forgetReport();
				await this.#wake();
			}
			return null;
		});
	}

	/** What the family's records say of these messages now, for the search route's guard. */
	visibleMessages(scope: FamilyScope, refs: readonly MessageRef[]): Promise<FamilyReply<ReturnType<FamilySearch["visibleMessages"]>>> {
		return this.#reply(async () => {
			this.#matches(scope);
			return this.#search.visibleMessages(refs);
		});
	}

	/** The search queue's consumer reads a batch too large for a message (`FamilySearchSource`). */
	readSearchBatch(ref: Pick<SearchQueueMessage, "ownerId" | "familyId" | "seq" | "digest">) {
		return this.#search.readBatch(ref);
	}

	/** The search queue's consumer says what became of a batch (`FamilySearchSource`). */
	async searchDelivered(delivery: DeliveryReport): Promise<void> {
		await this.#search.delivered(delivery);
		const due = this.#search.deadline();
		if (due !== null) await armAlarm(this.ctx.storage, due);
	}

	/** Part of erasing an account: the pictures only this family's records name, then everything the object stores. */
	erase(scope: FamilyScope): Promise<FamilyReply<null>> {
		return this.#reply(async () => {
			this.#matches(scope);
			const { app } = runtimeOf(this.env);
			const status = await app.db.owner(scope.ownerId, async (tx) => (await tx.query("SELECT status FROM pim_app.accounts WHERE owner_id = $1", [scope.ownerId])).rows[0]?.status);
			if (status !== "deleting" && status !== "deleted") throw new RefusedError("Only an account being deleted is erased", "not_deleting");
			return this.#serial(async () => {
				await this.#close();
				// Nothing still telling the sidebar or a socket writes after this.
				await Promise.all([this.#announcing, this.#reporting]);
				for (const socket of this.ctx.getWebSockets()) socket.close(1008, "account deleted");
				this.#sockets.clear();
				this.#dirty.clear();
				this.#streamed.clear();
				this.#unsent.clear();
				this.#sent.clear();
				if (entriesExist(this.#sql)) for (const sha256 of sqliteMediaRefs(this.#sql)) await app.objects.objectStore.delete(mediaKey(scope.ownerId, sha256));
				await this.ctx.storage.deleteAlarm();
				await this.ctx.storage.deleteAll();
				this.#hub = undefined;
				this.#store = new FamilyStore(this.#sql);
				this.#search = this.#familySearch();
				return null;
			});
		});
	}

	/**
	 * One page of the commits a downstream consumer has not taken yet (`readSourcePage`), for the indexers and projections that will follow this partition. Go on from the
	 * last commit's Seq while `more`; a short page is not the end. Without `after` it starts at the oldest commit still held.
	 */
	outbox(scope: FamilyScope, options: { after?: number; limit?: number; maxBytes?: number } = {}): Promise<FamilyReply<SourcePage>> {
		return this.#reply(async () => {
			this.#bound(scope);
			const trimmed = partitionRow(this.#sql)?.trimmed_seq ?? 0;
			const after = options.after ?? trimmed;
			if (after < trimmed) throw new ConflictError(`The outbox is trimmed through Seq ${trimmed}`, "outbox_trimmed");
			return readSourcePage(this.#sql, { ...options, after });
		});
	}

	/**
	 * Acknowledge that every commit through `through` is durable downstream; nothing else is ever dropped. One page is trimmed now and, while `done` is false, the alarm
	 * trims one page of `limit` commits per wake: the consumer does not have to call again.
	 */
	trimOutbox(scope: FamilyScope, through: number, page: { limit?: number } = {}): Promise<FamilyReply<SourceTrim>> {
		return this.#reply(async () => {
			this.#bound(scope);
			const latest = this.#latestSeq();
			const limit = page.limit ?? 100;
			if (!Number.isSafeInteger(through) || through < 0 || through > latest) throw new BadRequestError(`Only commits that were written can be acknowledged: 0 to ${latest}`);
			if (!Number.isSafeInteger(limit) || limit < 1) throw new BadRequestError("limit must be a positive integer");
			// Armed before the acknowledgement is stored, so a trim in progress is never left without a wake.
			await this.#wake();
			this.#store.acknowledge(through, limit);
			return this.#trim();
		});
	}

	/** The Seq of the newest commit. */
	#latestSeq(): number {
		return (partitionRow(this.#sql)?.next_seq ?? 1) - 1;
	}

	/** How far the outbox may be trimmed: what the consumer acknowledged, and no further than search has read. */
	#trimmable(): number {
		const { through } = this.#store.acknowledged();
		const read = this.#search.sourceCursor();
		return read === null ? through : Math.min(through, read);
	}

	/** One bounded page of what may be trimmed. */
	#trim(): SourceTrim {
		const through = this.#trimmable();
		// Nothing is acknowledged before there are commits, and so before pi's tables exist.
		return through === 0 ? { trimmedThrough: 0, done: true } : trimSourceOutbox(this.#sql, through, { limit: this.#store.acknowledged().limit });
	}

	#trimPending(): boolean {
		const through = this.#trimmable();
		return through > 0 && through > (partitionRow(this.#sql)?.trimmed_seq ?? 0);
	}

	// ---- scope ----

	async #reply<T>(work: () => Promise<T>): Promise<FamilyReply<T>> {
		try {
			return { ok: true, value: await work() };
		} catch (error) {
			const known = httpStatus(error);
			if (!known) throw error;
			return { ok: false, ...known, message: (error as Error).message };
		}
	}

	/** Refuse a scope other than this object's: the name it was addressed by, and what it was first bound to. */
	#matches(scope: FamilyScope): void {
		const name = this.ctx.id?.name;
		const bound = this.#store.scope();
		if ((name !== undefined && name !== familyNameFor(scope)) || (bound && (bound.ownerId !== scope.ownerId || bound.partitionId !== scope.partitionId || bound.kind !== scope.kind))) {
			throw new RefusedError("This object serves another conversation family", "wrong_scope");
		}
	}

	#bound(scope: FamilyScope): void {
		this.#matches(scope);
		if (!this.#store.scope()) throw new NotFoundError("No chat of this family has been created");
	}

	async #authorize(scope: FamilyScope, caller: FamilyCaller, action: string): Promise<void> {
		this.#matches(scope);
		if (caller.ownerId !== scope.ownerId) throw new RefusedError("This conversation family is another owner's", "wrong_owner");
		const { app, hub } = runtimeOf(this.env);
		if (!(await hub.identity.stillValid(caller))) throw new UnauthorizedError("That sign-in has ended");
		await app.identity.authz.enforce(caller, action);
	}

	/** The chat is the application's, not deleted, and in this partition: the application is the authority for all three. */
	async #appChat(scope: FamilyScope, publicChatId: string, allow: { deleted?: boolean } = {}): Promise<void> {
		if (!PublicChatId.safeParse(publicChatId).success) throw new BadRequestError("A chat is named by its UUID");
		const { app } = runtimeOf(this.env);
		const partition = await app.db.owner(scope.ownerId, async (tx) => (await tx.query("SELECT partition_id FROM pim_app.conversations WHERE owner_id = $1 AND public_chat_id = $2 AND (deleted_at IS NULL OR $3)", [scope.ownerId, publicChatId, allow.deleted === true])).rows[0]?.partition_id as string | undefined);
		if (partition === undefined) throw new NotFoundError("No such chat");
		if (partition !== scope.partitionId) throw new RefusedError("That chat is in another partition", "wrong_partition");
	}

	async #approval(ownerId: string, approvalId: string): Promise<{ state: string; taskId: number; publicChatId: string }> {
		const { app } = runtimeOf(this.env);
		const row = await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT public_chat_id, state, args FROM pim_app.approvals WHERE owner_id = $1 AND id = $2", [ownerId, approvalId])).rows[0] as { public_chat_id: string | null; state: string; args: { taskId?: unknown; guestOwner?: unknown } } | undefined);
		if (!row?.public_chat_id || row.args.guestOwner !== undefined || this.#store.conversationOf(row.public_chat_id) === undefined) throw new NotFoundError("No such approval in this conversation family");
		const taskId = Number(row.args.taskId);
		if (!Number.isSafeInteger(taskId)) throw new BadRequestError("That approval names no parked call");
		return { state: row.state, taskId, publicChatId: row.public_chat_id };
	}

	// ---- commands ----

	/** Bind the object to its scope and register the partition as its own, the first time something is asked of it. */
	async #bind(scope: FamilyScope): Promise<void> {
		if (this.#store.scope()) return;
		await this.#claim(scope);
		this.#store.bind(scope);
	}

	/** One at a time: admitting and applying commands, and opening and closing the Harness. */
	#serial<T>(work: () => Promise<T>): Promise<T> {
		const next = this.#tail.then(work);
		this.#tail = next.catch(() => undefined);
		return next;
	}

	/** Store a command once, then apply what is pending. Asking again with the same id and command answers with what became of it. */
	#admit(command: Command, count?: () => Promise<void>): Promise<FamilyAdmission> {
		const { commandId } = command;
		if (!commandId || commandId.length > 128) throw new BadRequestError("commandId is required");
		if (!this.#store.scope()) throw new NotFoundError("No chat of this family has been created");
		// Who asks is not part of it: the same command may be sent again from another session.
		const fingerprint = createHash("sha256").update(JSON.stringify(command)).digest("hex");
		return this.#serial(async () => {
			if (await this.#handedBack()) throw new HandedBack();
			let stored = this.#store.command(commandId);
			const duplicate = stored !== undefined;
			if (stored && stored.fingerprint !== fingerprint) throw new ConflictError("That commandId was already used for a different command", "command_id_reused");
			if (!stored) {
				if (command.type === "command" && STARTS_WORK.has(command.kind) && this.#store.drainingUntil() > Date.now()) throw new ConflictError("This chat is being moved; ask again shortly", "family_draining");
				await count?.();
				// Armed before the command is stored, so nothing stored is left without a wake.
				await this.#wake();
				this.#store.accept(commandId, fingerprint, JSON.stringify(command));
			} else if (stored.state === "accepted") await this.#wake();
			// What cannot be applied now, such as while PostgreSQL is unreachable, stays accepted for the alarm.
			await this.#applyPending().catch(report);
			stored = this.#store.command(commandId)!;
			if (stored.state === "refused") {
				const refusal = JSON.parse(stored.result!) as { status: number; code: string; message: string };
				throw new PimError(refusal.status, refusal.code, refusal.message);
			}
			return { commandId, state: stored.state, duplicate };
		});
	}

	/** Apply accepted commands in order. A refusal ends a command; any other failure leaves it, and those after it, for later. */
	async #applyPending(): Promise<void> {
		for (const stored of this.#store.pendingCommands()) {
			try {
				await this.#apply(JSON.parse(stored.body) as Command);
				this.#store.finish(stored.seq, "done", null);
			} catch (error) {
				const known = httpStatus(error);
				if (!known) throw error;
				this.#store.finish(stored.seq, "refused", { ...known, message: (error as Error).message });
			}
		}
	}

	/** Each of these may be applied again after a crash: pi deduplicates by request id, and the rest look before they act. */
	async #apply(command: Command): Promise<void> {
		const held = await this.#open();
		if (command.type === "create") return this.#createChat(held, command.publicChatId);
		const { kind, publicChatId, payload } = command;
		// Checked again where it is applied: the chat may have been deleted since the command was accepted. A deleted chat can still be stopped.
		if (kind !== "abort") await this.#appChat(held.scope, publicChatId);
		if (kind === "fork") return this.#fork(held, { publicChatId, from: String(payload.parent), at: Number(payload.at) });
		if (this.#store.conversationOf(publicChatId) === undefined) {
			// Nothing has run in a chat that has no conversation.
			if (kind === "abort") return;
			await this.#createChat(held, publicChatId);
		}
		if (kind === "abort") await this.#withdraw(held.scope, publicChatId);
		const handler = BUILTIN_COMMANDS[kind];
		if (!handler) throw new BadRequestError(`No handler for command kind ${kind}`);
		const runtimeCommand: RuntimeCommand = { seq: 0, commandId: command.commandId, piRequestId: command.piRequestId, kind, conversationId: this.#store.conversationOf(publicChatId)!, publicChatId, payload };
		try {
			await handler(this.#commandHost(held), runtimeCommand, BACKGROUND_CONTEXT);
		} catch (error) {
			if (error instanceof CommandRejected) throw new ConflictError(error.message, error.code);
			throw error;
		}
	}

	/** What the shared command handlers reach, as the Runner gives it (`@pim/runtime/commands`). */
	#commandHost(held: Held): CommandHost {
		const { scope, harness, storage, host } = held;
		return {
			ownerId: scope.ownerId,
			partitionId: scope.partitionId,
			harness,
			storage,
			chatAgent: host.chatAgent,
			beforeUserMessage: host.beforeUserMessage,
			report,
			routed: async (publicChatId) => this.#store.conversationOf(publicChatId),
			heldGeneration: async (conversation, context) => {
				const live = await harness.snapshot(LiveDoc, conversation.id, context);
				return live?.generation?.retry?.at === 0 ? live.run?.taskId : undefined;
			},
			resumeHeld: async (command, taskId) => {
				await this.#recordSignal(held, { key: `resume:${command.commandId}`, kind: "resume", taskId: Number(taskId), payload: command.payload });
				await this.#applySignals(held);
			},
			recordSignal: (signal) => this.#recordSignal(held, signal),
			applySignals: () => this.#applySignals(held),
			stopRun: async (conversation) => void (await this.#stopRun(held, conversation)),
		};
	}

	async #createChat(held: Held, publicChatId: string): Promise<void> {
		const { scope, db, host, storage, harness } = held;
		if (this.#store.conversationOf(publicChatId) === undefined) {
			if (await new PartitionDirectory(db).routeChat(scope.ownerId, publicChatId)) throw new ConflictError("That chat is already kept elsewhere", "chat_elsewhere");
			const { explicit: _explicit, hideTools, hideExtensions, ...agent } = await host.chatAgent(scope.ownerId, publicChatId);
			storage.reservePublicChatId(publicChatId);
			await harness.createConversation(
				{ ownership: { kind: "ownerless" }, agent: { ...agent, ...(hideTools?.length ? { tools: removing(hideTools) } : {}), ...(hideExtensions?.length ? { extensions: removing(hideExtensions) } : {}) } },
				BACKGROUND_CONTEXT,
			);
		}
		await this.#publishDirectory(held);
	}

	async #fork(held: Held, command: { publicChatId: string; from: string; at: number }): Promise<void> {
		const { scope, db, storage, harness } = held;
		if (this.#store.conversationOf(command.publicChatId) === undefined) {
			const parentId = this.#store.conversationOf(command.from) as ConversationId | undefined;
			const parent = parentId === undefined ? undefined : await harness.conversation(parentId, BACKGROUND_CONTEXT);
			if (!parent) throw new NotFoundError("The chat being forked has no conversation here");
			if (!(await storage.entry(parentId!, command.at as EntryId, BACKGROUND_CONTEXT))) throw new BadRequestError("That chat has no such entry");
			if (await new PartitionDirectory(db).routeChat(scope.ownerId, command.publicChatId)) throw new ConflictError("That chat is already kept elsewhere", "chat_elsewhere");
			storage.reservePublicChatId(command.publicChatId);
			await parent.fork(command.at as EntryId, { ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
		}
		await this.#publishDirectory(held);
	}

	/** The application no longer has a chat: whatever it is doing stops. */
	async #chatDeleted(publicChatId: string): Promise<void> {
		if (this.#store.busyChats().some((chat) => chat.publicChatId === publicChatId)) await this.#admit({ type: "command", commandId: `delete:${publicChatId}`, kind: "abort", publicChatId, piRequestId: `delete:${publicChatId}`, payload: {} });
	}

	/** What the agent waits on from the person is withdrawn with the run, as the Gate does for a chat it stops (`denyWaiting` in `@pim/app/conversations`). */
	async #withdraw(scope: FamilyScope, publicChatId: string): Promise<void> {
		const { app } = runtimeOf(this.env);
		await app.db.owner(scope.ownerId, (tx) =>
			tx.query(
				`UPDATE pim_app.approvals SET state = 'denied', decided_by = 'chat', decided_at = now(), args = args || '{"note":"Its chat was stopped."}'::jsonb
				 WHERE owner_id = $1 AND public_chat_id = $2 AND state = 'waiting' AND NOT (args ? 'forgeApproval') AND NOT (args ? 'guestOwner')`,
				[scope.ownerId, publicChatId],
			),
		);
	}

	/**
	 * Abort a conversation's run and wait for it to end, but not forever: one that ignores its abort (a tool that never returns) would hold the family behind it. The Harness
	 * is then given up with the run still in it: the abort mark is durable, and the next open's recovery ends the run. False when that happened.
	 */
	async #stopRun(held: Held, conversation: Conversation, note?: { key: string; entry: unknown }): Promise<boolean> {
		if (await abortWithin(conversation, BACKGROUND_CONTEXT, this.#graceMs)) return true;
		// What the person should read of why the run stopped is kept here: this Harness can write nothing more.
		if (note) this.#store.addNote({ ...note, conversationId: Number(conversation.id) });
		if (this.#held === held) await this.#release(this.#detach()!, false);
		this.#store.setWakeAt(0);
		await this.#wake();
		return false;
	}

	/** The run watchdog (`@pim/runtime/watchdog`), as the PostgreSQL Runner applies it: each stalled run is stopped, and its chat says why. */
	async #stopStalled(held: Held, stalled: { conversationIds: readonly number[]; since: number }): Promise<void> {
		for (const id of stalled.conversationIds) {
			if (this.#held !== held) return;
			const conversation = await held.harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
			if (!conversation) continue;
			const note = stallNote(id, stalled.since, this.#stallMs, Date.now());
			const ended = await this.#stopRun(held, conversation, note);
			console.error("family", `stopped a stalled run in chat ${id} of ${held.scope.ownerId}${ended ? "" : ", giving up its Harness"}`);
			if (ended) await conversation.submit({ type: "write", requestId: `note:${note.key}`, entry: note.entry } as never, BACKGROUND_CONTEXT);
		}
	}

	/** Write what stopped runs left to be said, each once its conversation has recovered and is idle. */
	async #writeNotes({ harness }: Held): Promise<void> {
		for (const note of this.#store.notes()) {
			const conversation = await harness.conversation(note.conversationId as ConversationId, BACKGROUND_CONTEXT);
			if (conversation) {
				const live = await harness.snapshot(LiveDoc, conversation.id, BACKGROUND_CONTEXT);
				if (live?.run !== undefined) continue;
				await conversation.submit({ type: "write", requestId: `note:${note.key}`, entry: note.entry } as never, BACKGROUND_CONTEXT);
			}
			this.#store.settleNote(note.key);
		}
	}

	/** A decision or a wake, stored where the tools read it (`pim_runtime.durable_signals`) and here, until the call it wakes has woken. */
	async #recordSignal({ scope, db }: Held, signal: Parameters<CommandHost["recordSignal"]>[0]): Promise<void> {
		await db.read(scope.ownerId, "INSERT INTO pim_runtime.durable_signals (owner_id, partition_id, signal_key, kind, task_id, call_id, payload) VALUES ($1, $2, $3, $4, $5, $6, $7::json) ON CONFLICT DO NOTHING", [
			scope.ownerId,
			scope.partitionId,
			signal.key,
			signal.kind,
			signal.taskId,
			signal.callId ?? null,
			JSON.stringify(signal.payload ?? null),
		]);
		this.#store.signal(signal.key, signal.taskId);
	}

	async #applySignals({ harness }: Held): Promise<void> {
		for (const { key, taskId } of this.#store.unsettledSignals()) {
			if (this.#requested.has(key)) continue;
			if ((await harness.resumeTask(taskId as TaskId, BACKGROUND_CONTEXT)) === "requested") this.#requested.add(key);
			else this.#store.settle(key);
		}
	}

	/** Put each new chat in PostgreSQL's directory, which is how everything else finds it. */
	async #publishDirectory({ scope, db }: Pick<Held, "scope" | "db">): Promise<void> {
		for (const { conversationId, publicChatId } of this.#store.unpublished()) {
			await db.transaction(scope.ownerId, async (client) => {
				await client.query("INSERT INTO pim_runtime.conversation_partitions (owner_id, conversation_id, partition_id, public_chat_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [scope.ownerId, conversationId, scope.partitionId, publicChatId]);
				const row = (await client.query<{ partition_id: string; public_chat_id: string }>("SELECT partition_id, public_chat_id FROM pim_runtime.conversation_partitions WHERE owner_id = $1 AND conversation_id = $2", [scope.ownerId, conversationId])).rows[0];
				if (row?.partition_id !== scope.partitionId || row.public_chat_id !== publicChatId) throw new ConflictError("The directory already holds this chat or conversation", "directory_conflict");
			});
			this.#store.published(conversationId);
		}
	}

	// ---- the Harness ----

	#db(): RuntimeDb {
		return new RuntimeDb(workerPool(this.env, { name: "family" }));
	}

	/**
	 * Register the partition in PostgreSQL as this object's: held by it, under a lease that does not run out, so no PostgreSQL Runner claims or writes it. A partition
	 * PostgreSQL already holds is never taken over.
	 */
	async #claim(scope: FamilyScope): Promise<void> {
		await this.#db().transaction(scope.ownerId, async (client) => {
			await client.query("INSERT INTO pim_runtime.partitions (owner_id, partition_id, kind, holder_id, lease_expires_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING", [scope.ownerId, scope.partitionId, scope.kind, FAMILY_HOLDER, FOREVER]);
			const row = (await client.query<{ holder_id: string | null; kind: string }>("SELECT holder_id, kind FROM pim_runtime.partitions WHERE owner_id = $1 AND partition_id = $2", [scope.ownerId, scope.partitionId])).rows[0];
			if (row?.holder_id !== FAMILY_HOLDER || row.kind !== scope.kind) throw new ConflictError("PostgreSQL already holds this partition", "partition_in_postgres");
		});
	}

	/** The Harness, opened when there is work and kept until the object is idle. Call it only inside `#serial`. */
	async #open(): Promise<Held> {
		if (this.#held && !this.#held.storage.ambiguousBatches) return this.#held;
		await this.#close();
		this.#store.setWakeAt(0);
		const scope = this.#store.scope()!;
		const { ownerId, partitionId, kind } = scope;
		const db = this.#db();
		const { app } = runtimeOf(this.env);
		const relay = liveRelayBusOf(this.env);
		app.relay.useBus(relay);
		let harness: Harness | undefined;
		const host = createAgentHost({
			db,
			env: envRecordOf(this.env),
			crypto: keyringOfEnv(this.env),
			app,
			relay: async () => relay,
			codemodeSandbox: createWorkerCodemodeSandbox({ env: this.env, ownerId }),
			hostops: false,
			records: {
				chatOf: async (conversationId) => this.#store.chatOf(Number(conversationId)),
				toolResultsOf: async (conversationId) => {
					let results = "";
					let cursor: Parameters<SqlitePiStorage["scanEntries"]>[2];
					do {
						const page = await storage.scanEntries({ conversationId: Number(conversationId) as ConversationId, order: "ascending" }, 200, cursor, BACKGROUND_CONTEXT);
						for (const entry of page.items) {
							const record = JSON.stringify(entry);
							if (record.includes('"role":"toolResult"') && !record.includes('"toolName":"send_to_user"') && !record.includes('"toolName":"ui_state"')) results += `${record}\n`;
						}
						cursor = page.next;
					} while (cursor !== undefined);
					return results;
				},
			},
			applyPromotedModel: async (_owner, conversationId, model, thinkingLevel) => {
				const conversation = await harness?.conversation(conversationId as ConversationId, BACKGROUND_CONTEXT);
				await conversation?.configure({ model, thinkingLevel }, BACKGROUND_CONTEXT).catch(report);
			},
		});
		const storage: SqlitePiStorage = await SqlitePiStorage.open({
			storage: this.#sql,
			ownerId,
			partitionId,
			kind,
			ids: pgIdSource(db, ownerId, () => ({ partitionId, epoch: BigInt(storage.epoch) })),
			media: entryMedia(app.objects.objectStore),
			// A streamed step is not copied into the outbox, which would be the whole answer so far each time.
			sourcePolicy: "progress-markers",
			enqueue: (commit) => this.#committed(commit, storage),
		});
		// The open confirmed durable what the database holds, so each receipt answers for good.
		this.#reconcile();
		const options = await host.harnessOptions({ ownerId, partitionId });
		harness = await Harness.open(
			storage,
			{
				...options,
				settings: { ...options.settings, progress: PROGRESS },
				// The alarm drives and resumes what sleeps (`alarm`), so pi arms no timer that would keep the object in memory.
				onWake: () => {},
				onReport: ({ kind: what, error }) => {
					console.error("family", what, error);
					// A commit failed or its outcome is unknown: only a new open knows what was stored.
					// A Harness given up earlier may still report: only the one in use is closed.
					if (what === "storage_failed") void this.#serial(async () => void (this.#held?.storage === storage && (await this.#close())));
				},
			},
			BACKGROUND_CONTEXT,
		).catch((error: unknown) => {
			this.#keepUnconfirmed(storage);
			throw error;
		});
		const held: Held = { scope, db, host, storage, harness, watch: new RunWatch(this.#stallMs) };
		this.#held = held;
		try {
			if (kind === "home") await harness.root(BACKGROUND_CONTEXT, await host.homeRoot(ownerId));
			// What an earlier instance left in flight outside the databases is reconciled, never repeated.
			await new ExternalOperations(db).markInterrupted(ownerId, partitionId);
			await this.#applySignals(held);
			// Markers died with whatever held them: what a chat at work shows is read again.
			for (const chat of this.#store.busyChats()) await this.#showLive(chat, () => held.harness.snapshot(LiveDoc, chat.conversationId as ConversationId, BACKGROUND_CONTEXT));
			this.#announce();
		} catch (error) {
			await this.#close();
			throw error;
		}
		return held;
	}

	/** Close the Harness, waiting for its running work to stop for no longer than a stop waits. */
	async #close(): Promise<void> {
		const held = this.#detach();
		if (!held) return;
		await this.#release(held, await settledWithin(held.harness.close(BACKGROUND_CONTEXT).catch(report), this.#graceMs));
	}

	/** Stop using the Harness. */
	#detach(): Held | undefined {
		const held = this.#held;
		if (!held) return;
		this.#held = undefined;
		this.#requested.clear();
		return held;
	}

	/** What goes with a Harness. One whose work did not stop (`closed` is false) has its storage refuse whatever that work still does, and is not waited for. */
	async #release(held: Held, closed: boolean): Promise<void> {
		if (!closed) {
			await held.storage.close(BACKGROUND_CONTEXT);
			// Markers of what it streamed can no longer be read; the next open reads each chat at work again.
			this.#streamed.clear();
			void held.harness.close(BACKGROUND_CONTEXT).catch(report);
		}
		const codemode = held.host.closeCodemode().then(() => held.host.shutdownTelemetry()).catch(report);
		if (closed) await codemode;
		// Last: closing stores what was still in memory, and that can fail too.
		this.#keepUnconfirmed(held.storage);
	}

	/** Remember the batches a failed `sync()` left in doubt, for the next open to reconcile. */
	#keepUnconfirmed(storage: SqlitePiStorage): void {
		try {
			this.#store.keepUnconfirmed(storage.ambiguousBatches ?? []);
		} catch (error) {
			// The database no longer takes writes: the object is reset, and what its records then say is the truth.
			report(error);
		}
	}

	/**
	 * Say of each batch in doubt, by its id, whether it landed. Nothing is sent again because of the answer: a command looks at the durable records before it acts.
	 * What a landed batch wrote may never have been announced, so every chat is announced again.
	 */
	#reconcile(): void {
		let landed = false;
		for (const { batchId, seq } of this.#store.unconfirmed()) {
			const { committed } = reconcileSqliteCommit(this.#sql, batchId);
			console.log("family reconciled", JSON.stringify({ batchId, seq, committed }));
			landed ||= committed;
			this.#store.reconciled(batchId);
		}
		if (!landed) return;
		for (const { topic, seq } of this.#store.newest()) this.#dirty.set(topic, seq);
		this.#announce();
	}

	// ---- the alarm ----

	async alarm(): Promise<void> {
		if (!this.#store.scope()) return;
		if (this.#store.handback() && (await this.#serial(() => this.#handedBack()))) {
			this.ctx.waitUntil(wakeRunner(this.env, this.#store.scope()!.ownerId).catch(report));
			return void (await this.ctx.storage.deleteAlarm());
		}
		// One page of what was acknowledged: local, so it needs neither PostgreSQL nor the Harness.
		this.#trim();
		if (this.#unsent.size > 0) this.#announce();
		await this.#report();
		// Search goes beside execution, never before it.
		const search = this.#search.round();
		const wakeAt = this.#store.wakeAt();
		if (!this.#held && (wakeAt === null || wakeAt > Date.now())) {
			await search;
			return this.#sleepUntil(this.#trimPending() ? 0 : wakeAt);
		}
		await this.#wake(Date.now() + RECOVERY_MS);
		let held: Held | undefined;
		try {
			held = await this.#serial(async () => {
				const opened = await this.#open();
				await this.#applyPending();
				await this.#publishDirectory(opened);
				await this.#applySignals(opened);
				return opened;
			});
			const until = Date.now() + DRIVE_MS;
			while (this.#held === held && !this.#store.handback() && Date.now() < until) {
				// Also resumes a sleep that has come due, such as a retry's backoff.
				held.harness.resume();
				if (!(await this.#assess(held)).tasksNeedOwner) break;
				const stalled = await held.watch.check(held.harness, BACKGROUND_CONTEXT, Date.now());
				if (stalled) await this.#serial(() => this.#stopStalled(held!, stalled));
				else if (this.#store.notes().length > 0) await this.#serial(async () => void (this.#held === held && (await this.#writeNotes(held!))));
				if ((this.#search.deadline() ?? Number.MAX_SAFE_INTEGER) <= Date.now()) void this.#search.round();
				await sleep(100);
			}
			this.#failures = 0;
		} catch (error) {
			this.#failures++;
			report(error);
		}
		// What the run just stored goes out now rather than at another wake.
		await search;
		await this.#search.round();
		await this.#serial(() => this.#rearm(held));
	}

	/** Set the next wake, or none: an idle object lets go of its Harness and sleeps until a command or a due time. */
	async #rearm(driven: Held | undefined): Promise<void> {
		if (this.#failures > 0) return this.#wake(Date.now() + Math.min(60_000, 500 * 2 ** this.#failures));
		// The Harness was let go of while it was driven: open it again to recover.
		if (driven && this.#held !== driven) return this.#wake(Date.now() + 500);
		if (this.#held) await this.#writeNotes(this.#held);
		const assessment = this.#held && (await this.#assess(this.#held));
		const owed = this.#store.pendingCommands().length > 0 || this.#store.unsettledSignals().some(({ key }) => !this.#requested.has(key));
		if (assessment?.tasksNeedOwner || owed) return this.#wake();
		// A run parked for an approval or for tasks it handed out: the Runner hears of what it queued.
		if (driven && this.#store.busyChats().length > 0) this.#wakeOwed = true;
		await this.#report();
		await this.#close();
		const dueAt = assessment?.nextDueAt ?? null;
		this.#store.setWakeAt(dueAt);
		await this.#sleepUntil(this.#trimPending() ? 0 : dueAt);
	}

	/**
	 * Arm the one alarm for `at`, as soon as may be by default, or for search's next work when that comes first. It is always strictly after now: rearmed for the
	 * millisecond that is running, an alarm can be left in storage and never fire when workerd restarts.
	 */
	#wake(at = 0): Promise<void> {
		return this.#sleepUntil(at);
	}

	/** `at` is when execution next needs the object, or null when it does not. */
	#sleepUntil(at: number | null): Promise<void> {
		const handback = this.#store.handback();
		// While a hand-over is under way the alarm armed for it is left alone.
		if (handback) return handback === "done" ? this.ctx.storage.deleteAlarm() : Promise.resolve();
		const search = this.#search.deadline();
		// What the sidebar or a socket has not been told is tried again.
		const owed = this.#unsent.size > 0 || this.#store.stale().length > 0 ? Date.now() + Math.min(RETELL_MAX_MS, RETELL_MS * 2 ** this.#untold) : null;
		const times = [at, search, owed].filter((time) => time !== null);
		const due = times.length === 0 ? null : Math.min(...times);
		return due === null ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(Math.max(due, Date.now() + ARM_AHEAD_MS));
	}

	/** What the Harness still needs a process for, as the PostgreSQL Runner judges it: a call parked on a person's approval needs none. */
	async #assess({ harness }: Held): Promise<ReturnType<typeof assessInspection>> {
		const inspection = await harness.inspect(BACKGROUND_CONTEXT);
		const liveDue: number[] = [];
		for (const conversationId of new Set(inspection.tasks.map((task) => task.record.conversationId))) liveDue.push(...liveDueTimes(await harness.snapshot(LiveDoc, conversationId as ConversationId, BACKGROUND_CONTEXT)));
		return assessInspection(inspection, Date.now(), { longWaitMs: LONG_WAIT_MS, liveDue });
	}

	// ---- live delivery ----

	/** Runs inside a commit's transaction: write what clients read, then tell them once it is durable. */
	#committed(commit: SourceCommit, storage: SqlitePiStorage): void {
		for (const topic of this.#store.record(commit)) this.#dirty.set(topic, commit.seq);
		for (const marker of commit.progress ?? []) this.#streamed.set(marker.id, { marker, storage });
		// A tool may have queued work for others, such as a task handed out: the Runner hears of it now.
		if (commit.changes.some((change) => change.type === "entry" && change.record.model?.[0]?.role === "toolResult")) this.#wakeOwed = true;
		queueMicrotask(() => this.#announce());
	}

	/** Tell the sidebar what changed, then wake the Runner when a run ended or queued something: it projects the chat feed, hands over commands and settles tasks. Never in the chat's way. */
	#report(): Promise<void> {
		this.#reporting = this.#reporting
			.then(async () => {
				const scope = this.#store.scope();
				// Once the family is being handed back, PostgreSQL's projector says what its chats are doing.
				if (!scope || this.#store.handback()) return;
				for (const status of this.#store.stale()) {
					if (!this.#search.isDeleted(status.publicChatId)) {
						const { busy, queued, compacting, compactionFailure } = status;
						const context = busy ? undefined : await this.#context(status).catch(() => undefined);
						await reportStatus(this.env, scope, { publicChatId: status.publicChatId, conversationId: status.conversationId, seq: this.#store.nextStatusSeq(), busy, summary: { queued, compacting, compactionFailure, ...context } });
						this.#untold = 0;
						if (!busy) this.#wakeOwed = true;
					}
					this.#store.reported(status.conversationId, status.version);
				}
				if (!this.#wakeOwed) return;
				this.#wakeOwed = false;
				this.ctx.waitUntil(wakeRunner(this.env, scope.ownerId).catch(report));
			})
			.catch((error: unknown) => {
				this.#untold++;
				report(error);
			});
		return this.#reporting;
	}

	/** How full a chat's context is, from its newest entries, while the Harness that stored them is open. */
	async #context({ conversationId }: ChatStatus): Promise<Awaited<ReturnType<typeof contextOf>>> {
		const storage = this.#held?.storage;
		if (!storage) return undefined;
		const newest = await storage.scanEntries({ conversationId: conversationId as ConversationId, order: "descending" }, 50, undefined, BACKGROUND_CONTEXT);
		return contextOf(storage, conversationId, [...newest.items].reverse());
	}

	#announce(): void {
		this.#announcing = this.#announcing
			.then(async () => {
				for (const [id, { marker, storage }] of this.#streamed) {
					this.#streamed.delete(id);
					// One that can no longer be read, its storage closed, is let go: the next open reads the chat again.
					await this.#showLive(marker, async () => (await storage.document(id as DocumentId, "current", BACKGROUND_CONTEXT))?.value).catch(report);
				}
				const due = this.#search.deadline();
				if (due !== null) await armAlarm(this.ctx.storage, due);
				if (this.#dirty.size === 0 && this.#unsent.size === 0) return;
				const topics = [...this.#dirty];
				this.#dirty.clear();
				await this.#sql.sync();
				await this.#restoreSockets();
				await this.#revalidate();
				const { ownerId } = this.#store.scope()!;
				for (const [topic, seq] of topics) {
					// A deleted chat says nothing more, to those already following it either.
					if (this.#search.isDeleted(topic.slice("chat:".length))) continue;
					await this.#pulse.publish(topic, { ownerId: ownerId as never, cursor: this.#store.cursorText(seq) });
					this.#unsent.add(topic);
				}
				await this.#relayLive();
				void this.#report();
			})
			.catch(report);
	}

	/** Hand new events to the object that holds the owner's sockets, in order, with no PostgreSQL in between. */
	async #relayLive(): Promise<void> {
		const relay = this.env.LIVE_RELAY;
		if (!relay) return this.#unsent.clear();
		const { ownerId, partitionId } = this.#store.scope()!;
		const stub = relay.getByName(liveRelayNameFor(ownerId));
		for (const topic of this.#unsent) {
			const { head } = await this.#store.bounds(ownerId, topic);
			// After a restart only the newest is sent: a socket further behind reads the rest back.
			let after = this.#sent.get(topic) ?? head - 1;
			while (after < head) {
				const events = await this.#store.read(ownerId, topic, after, RELAY_PAGE);
				for (const event of events) {
					const inline = JSON.stringify(event.data).length <= RELAY_INLINE ? { row: { seq: event.seq, kind: event.kind, data: event.data, replaceableKey: event.replaceableKey } } : {};
					const response = await stub.fetch("http://live-relay/internal/pulse", {
						method: "POST",
						headers: { "content-type": "application/json", ...(this.env.PIM_INGRESS_SECRET ? { "x-pim-ingress-secret": this.env.PIM_INGRESS_SECRET } : {}) },
						body: JSON.stringify({ topic, family: partitionId, hint: { ownerId, cursor: serializeCursor(event.cursor), ...inline } }),
					});
					if (!response.ok) throw new Error(`The sockets' object answered ${response.status}`);
					after = event.seq;
					this.#sent.set(topic, after);
				}
				if (events.length === 0) break;
			}
			this.#unsent.delete(topic);
		}
	}

	async #showLive(chat: { conversationId: number; publicChatId: string }, read: () => Promise<unknown>): Promise<void> {
		const written = await this.#store.progress(chat, () => this.#latestSeq(), read);
		if (written) this.#dirty.set(written.topic, Math.max(written.seq, this.#dirty.get(written.topic) ?? 0));
	}

	#liveHub(): LiveHub {
		const live = new LiveAuthorizer();
		this.#hub ??= new LiveHub(
			this.#store,
			this.#pulse,
			runtimeOf(this.env).hub.identity,
			{
				authorize: async (request) => {
					const decision = await live.authorize(request);
					if (request.action === "live:subscribe") {
						// Only this family's chats are followed here. An error other than a refusal says so without ending the client's session.
						const chat = /^chat:(.+)$/.exec(request.resource?.topic ?? "")?.[1];
						if (!chat || this.#store.conversationOf(chat) === undefined) throw new Error("Not a chat of this family");
						await this.#appChat(this.#store.scope()!, chat);
					}
					return decision;
				},
			},
			// No polling, so an idle socket lets the object hibernate; delivery checks the sign-in itself (`#revalidate`).
			{ heartbeatMs: 0, revalidateMs: 0 },
		);
		return this.#hub;
	}

	/** Serve a socket, keeping who it is and what it follows on the socket itself, so both survive hibernation. */
	async #attach(socket: WorkerWebSocket, principal: FamilyCaller, follows: { topic: string; cursor?: string }[], checkedAt: number): Promise<void> {
		const attached = attachLiveConnection(this.#liveHub(), principal, { send: (data) => socket.send(data), close: (code, reason) => socket.close(code, reason) }, { wire: false });
		this.#sockets.set(socket, { attached, checkedAt });
		const { connection } = attached;
		const keep = () => socket.serializeAttachment!({ principal, follows: connection.subscriptions() });
		for (const followed of follows) await connection.receive(JSON.stringify({ type: "subscribe", ...followed }));
		keep();
		connection.onSubscriptionsChanged = keep;
	}

	async #restoreSockets(): Promise<void> {
		for (const socket of this.ctx.getWebSockets()) {
			const saved = this.#sockets.has(socket) ? undefined : (socket.deserializeAttachment!() as { principal: FamilyCaller; follows: { topic: string; cursor?: string }[] } | null);
			if (saved) await this.#attach(socket, saved.principal, saved.follows, 0);
		}
	}

	async #revalidate(): Promise<void> {
		const now = Date.now();
		for (const [socket, entry] of this.#sockets) {
			if (now - entry.checkedAt < REVALIDATE_MS) continue;
			const { connection } = entry.attached;
			// A check that cannot be made is not a revocation.
			if (await runtimeOf(this.env).hub.identity.stillValid(connection.principal).catch(() => true)) entry.checkedAt = now;
			else {
				connection.unauthorized("revoked");
				this.#sockets.delete(socket);
			}
		}
	}

	/** A Live WebSocket for this family's chats. The gateway forwards the upgrade with its credential, which the object checks itself. */
	async fetch(request: Request): Promise<Response> {
		if (request.headers.get("upgrade")?.toLowerCase() !== "websocket" || !(LIVE_PATHS as readonly string[]).includes(new URL(request.url).pathname)) return json({ error: "not found" }, 404);
		const scope = this.#store.scope();
		if (!scope || this.#store.handback()) return json({ error: "not found" }, 404);
		const principal = await runtimeOf(this.env).hub.identity.authenticate(request).catch(() => null);
		if (principal?.kind !== "user" && principal?.kind !== "token") return json({ error: "unauthorized" }, 401);
		if (principal.ownerId !== scope.ownerId) return json({ error: "forbidden" }, 403);
		const pair = new WebSocketPair();
		this.ctx.acceptWebSocket(pair[1]);
		await this.#attach(pair[1], principal, [], Date.now());
		return new Response(null, { status: 101, webSocket: pair[0] } as never);
	}

	async webSocketMessage(socket: WorkerWebSocket, message: string | ArrayBuffer): Promise<void> {
		await this.#restoreSockets();
		if (typeof message === "string") await this.#sockets.get(socket)?.attached.receive(message);
	}

	async webSocketClose(socket: WorkerWebSocket): Promise<void> {
		this.#sockets.get(socket)?.attached.close();
		this.#sockets.delete(socket);
	}

	async webSocketError(socket: WorkerWebSocket): Promise<void> {
		await this.webSocketClose(socket);
	}
}
