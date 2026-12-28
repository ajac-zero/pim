import { createHash } from "node:crypto";
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Conversation, ConversationBusy, type ConversationId, type DocumentId, type EntryId, Harness, LiveDoc, type SubmissionDraft, type TaskId } from "@earendil-works/pi-durable";
import { BadRequestError, ConflictError, httpStatus, NotFoundError, PimError, RefusedError, UnauthorizedError } from "@pim/app/errors";
import { type Principal, PublicChatId } from "@pim/contracts/identity";
import { LiveHub } from "@pim/live/server/hub";
import { type AttachedLiveConnection, attachLiveConnection } from "@pim/live/server/ws-server";
import { Db as RuntimeDb } from "@pim/runtime/db";
import { FAMILY_HOLDER, PartitionDirectory } from "@pim/runtime/directory";
import { entryMedia, mediaKey } from "@pim/runtime/entry-media";
import { ExternalOperations } from "@pim/runtime/external";
import { pgIdSource } from "@pim/runtime/ids";
import { assessInspection, liveDueTimes } from "@pim/runtime/quiescence";
import { type DurableSqliteStorage, partitionRow } from "@pim/runtime/sqlite-db";
import { readSourcePage, type SourceCommit, type SourcePage, type SourceProgress, type SourceTrim, trimSourceOutbox } from "@pim/runtime/sqlite-outbox";
import { reconcileSqliteCommit, SqlitePiStorage, sqliteMediaRefs } from "@pim/runtime/sqlite-storage";
import { createAgentHost } from "@pim/server/agent-host";
import { LiveAuthorizer } from "@pim/server/identity";
import { createWorkerCodemodeSandbox } from "../codemode.ts";
import { envRecordOf, workerPool, type WorkerEnv } from "../env.ts";
import { FamilySearch } from "../family/search.ts";
import { type FamilyScope, type FamilySnapshot, FamilyStore } from "../family/store.ts";
import { LocalPulse } from "../pulse.ts";
import { keyringOfEnv, liveRelayBusOf, runtimeOf } from "../runtime.ts";
import { ARM_AHEAD_MS, armAlarm } from "../sink/alarm.ts";
import type { MessageRef } from "../sink/family-truth.ts";
import type { DeliveryReport, SearchQueueMessage } from "../sink/transport.ts";
import { LIVE_PATHS } from "./live-relay.ts";

export type { FamilyScope, FamilySnapshot };

/** The object that serves a scope. */
export const familyNameFor = (scope: Pick<FamilyScope, "ownerId" | "partitionId">): string => `family:${scope.ownerId}:${scope.partitionId}`;

/** Who asks: the person's session or token, as the gateway authenticated it. The object checks that it still stands. */
export type FamilyCaller = Extract<Principal, { kind: "user" | "token" }>;

export type FamilyReply<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

/** What became of a command. `accepted` is stored durably here and will be applied by the object's alarm, without its caller. */
export type FamilyAdmission = { readonly commandId: string; readonly state: "done" | "accepted"; readonly duplicate: boolean };

type Input = Extract<SubmissionDraft, { type: "input" }>["content"];
export type FamilyMessage = { readonly commandId: string; readonly publicChatId: string; readonly content: Input; readonly whenBusy?: "steer" | "followUp" | "reject" };

type Command =
	| { type: "create"; commandId: string; publicChatId: string }
	| ({ type: "message" } & FamilyMessage)
	| { type: "interrupt"; commandId: string; publicChatId: string }
	| { type: "decision"; commandId: string; approvalId: string }
	| { type: "fork"; commandId: string; publicChatId: string; from: string; at: number };

type Held = {
	scope: FamilyScope;
	db: RuntimeDb;
	host: ReturnType<typeof createAgentHost>;
	storage: SqlitePiStorage;
	harness: Harness;
};

const FOREVER = "9999-01-01T00:00:00Z";
/** A streaming answer and tool output are committed, and so shown, a few times a second rather than at every token. */
const PROGRESS = { partialIntervalMs: 250, outputIntervalMs: 250, persistWithinMs: 0 };
/** The alarm kept armed while a run is driven, so an object that dies in it is woken again. */
const RECOVERY_MS = 10_000;
/** The longest one alarm drives before it hands over to the next. */
const DRIVE_MS = 20_000;
/** A sleep at least this far away is left to an alarm; a nearer one is driven through. */
const LONG_WAIT_MS = 15_000;
const ABORT_GRACE_MS = 10_000;
const REVALIDATE_MS = 5_000;

/** Whether pi has made its tables here. */
const entriesExist = (storage: DurableSqliteStorage): boolean => storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pim_rt_entries'").toArray().length > 0;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const json = (body: unknown, status: number): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const report = (error: unknown) => console.error("family", error);
const removing = (names: readonly string[]) => ({ remove: names.map((name) => ({ name }) as never) });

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
 * The methods are for this Worker's own code, through the `FAMILY` binding. No chat is routed to them yet: the public gateway and the PostgreSQL Runner are as they were.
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
	#failures = 0;

	constructor(ctx: WorkerDOState, env: WorkerEnv) {
		super(ctx, env);
		this.#sql = ctx.storage as unknown as DurableSqliteStorage;
		this.#store = new FamilyStore(this.#sql);
		this.#search = this.#familySearch();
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
			if (!this.#store.scope()) {
				await this.#claim(scope);
				this.#store.bind(scope);
			}
			return this.#admit({ type: "create", commandId: input.commandId, publicChatId: input.publicChatId });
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
			return this.#admit({ type: "message", commandId: message.commandId, publicChatId: message.publicChatId, content: message.content, ...(message.whenBusy ? { whenBusy: message.whenBusy } : {}) }, count);
		});
	}

	/** Stop the chat's run, and withdraw what it waited on from the person. */
	interrupt(scope: FamilyScope, caller: FamilyCaller, input: { commandId: string; publicChatId: string }): Promise<FamilyReply<FamilyAdmission>> {
		return this.#reply(async () => {
			await this.#authorize(scope, caller, "api:write");
			await this.#appChat(scope, input.publicChatId);
			return this.#admit({ type: "interrupt", commandId: input.commandId, publicChatId: input.publicChatId });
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
			const at = Number(input.at);
			if (!Number.isSafeInteger(at) || at < 1) throw new BadRequestError("A fork is made at one of the chat's entries");
			return this.#admit({ type: "fork", commandId: input.commandId, publicChatId: input.publicChatId, from: input.from, at });
		});
	}

	/** Wake the call parked on an approval that has been decided. The decision is read from the application, never taken from the caller. */
	decide(scope: FamilyScope, caller: FamilyCaller, input: { approvalId: string }): Promise<FamilyReply<FamilyAdmission>> {
		return this.#reply(async () => {
			await this.#authorize(scope, caller, "approval:decide");
			const approval = await this.#approval(scope.ownerId, input.approvalId);
			if (approval.state === "waiting") throw new ConflictError("That approval has not been decided", "approval_waiting");
			return this.#admit({ type: "decision", commandId: `approval:${input.approvalId}`, approvalId: input.approvalId });
		});
	}

	snapshot(scope: FamilyScope, caller: FamilyCaller, publicChatId: string, page: { before?: string; limit?: number } = {}): Promise<FamilyReply<FamilySnapshot>> {
		return this.#reply(async () => {
			await this.#authorize(scope, caller, "api:read");
			await this.#appChat(scope, publicChatId);
			if (this.#store.conversationOf(publicChatId) === undefined) throw new NotFoundError("No such chat in this family");
			return this.#store.page(publicChatId, page);
		});
	}

	/** For operations and the integration: what is still owed. `search` is null where nothing is exported. */
	status(scope: FamilyScope): Promise<FamilyReply<{ open: boolean; pendingCommands: number; unpublishedChats: number; trimPending: boolean; alarm: number | null; search: ReturnType<FamilySearch["health"]> }>> {
		return this.#reply(async () => {
			this.#matches(scope);
			return { open: this.#held !== undefined, pendingCommands: this.#store.pendingCommands().length, unpublishedChats: this.#store.unpublished().length, trimPending: this.#trimPending(), alarm: await this.ctx.storage.getAlarm(), search: this.#search.health() };
		});
	}

	// ---- search and the application's changes ----

	/** The application changed these chats of the family. Stored before this answers; the alarm reads them from the application. */
	chatsChanged(scope: FamilyScope, publicChatIds: readonly string[]): Promise<FamilyReply<null>> {
		return this.#reply(async () => {
			this.#matches(scope);
			if (this.#store.scope()) {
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
			if (this.#store.scope()) {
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
				for (const socket of this.ctx.getWebSockets()) socket.close(1008, "account deleted");
				this.#sockets.clear();
				this.#dirty.clear();
				this.#streamed.clear();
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
	async #appChat(scope: FamilyScope, publicChatId: string): Promise<void> {
		if (!PublicChatId.safeParse(publicChatId).success) throw new BadRequestError("A chat is named by its UUID");
		const { app } = runtimeOf(this.env);
		const partition = await app.db.owner(scope.ownerId, async (tx) => (await tx.query("SELECT partition_id FROM pim_app.conversations WHERE owner_id = $1 AND public_chat_id = $2 AND deleted_at IS NULL", [scope.ownerId, publicChatId])).rows[0]?.partition_id as string | undefined);
		if (partition === undefined) throw new NotFoundError("No such chat");
		if (partition !== scope.partitionId) throw new RefusedError("That chat is in another partition", "wrong_partition");
	}

	async #approval(ownerId: string, approvalId: string): Promise<{ state: string; taskId: number }> {
		const { app } = runtimeOf(this.env);
		const row = await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT public_chat_id, state, args FROM pim_app.approvals WHERE owner_id = $1 AND id = $2", [ownerId, approvalId])).rows[0] as { public_chat_id: string | null; state: string; args: { taskId?: unknown; guestOwner?: unknown } } | undefined);
		if (!row?.public_chat_id || row.args.guestOwner !== undefined || this.#store.conversationOf(row.public_chat_id) === undefined) throw new NotFoundError("No such approval in this conversation family");
		const taskId = Number(row.args.taskId);
		if (!Number.isSafeInteger(taskId)) throw new BadRequestError("That approval names no parked call");
		return { state: row.state, taskId };
	}

	// ---- commands ----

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
			let stored = this.#store.command(commandId);
			const duplicate = stored !== undefined;
			if (stored && stored.fingerprint !== fingerprint) throw new ConflictError("That commandId was already used for a different command", "command_id_reused");
			if (!stored) {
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
		if (command.type === "decision") return this.#decide(held, command.approvalId);
		if (command.type === "fork") return this.#fork(held, command);
		const conversationId = this.#store.conversationOf(command.publicChatId);
		const conversation = conversationId === undefined ? undefined : await held.harness.conversation(conversationId as ConversationId, BACKGROUND_CONTEXT);
		if (!conversation) throw new NotFoundError("That chat has no conversation here: create it first");
		if (command.type === "interrupt") return this.#interrupt(held, conversation, command.publicChatId);
		// Checked again where it is applied: the chat may have been deleted since the message was accepted.
		await this.#appChat(held.scope, command.publicChatId);
		return this.#message(held, conversation, command);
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
		if (this.#store.busyChats().some((chat) => chat.publicChatId === publicChatId)) await this.#admit({ type: "interrupt", commandId: `delete:${publicChatId}`, publicChatId });
	}

	/** As the PostgreSQL Runner gives a conversation a person's message (`inputCommand` in `@pim/runtime/runner`). */
	async #message(held: Held, conversation: Conversation, command: FamilyMessage): Promise<void> {
		const { harness } = held;
		const live = await harness.snapshot(LiveDoc, conversation.id, BACKGROUND_CONTEXT);
		// A run held after its model request failed for good goes on with a new message.
		const parked = live?.generation?.retry?.at === 0 ? live.run?.taskId : undefined;
		// A command applied before, whose outcome was never recorded here, is looked up and not submitted again.
		if (!(await held.storage.submissionByRequest(conversation.id, command.commandId, BACKGROUND_CONTEXT))) await this.#submit(held, conversation, command);
		if (parked !== undefined) await harness.resumeTask(parked, BACKGROUND_CONTEXT);
	}

	async #submit(held: Held, conversation: Conversation, command: FamilyMessage): Promise<void> {
		const { scope, host } = held;
		await this.#refreshAgent(held, conversation, command.publicChatId);
		let content = command.content;
		const extra = await host.beforeUserMessage(scope.ownerId, command.publicChatId).catch((error) => void report(error));
		if (extra?.before.length) content = [...extra.before, ...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content)] as Input;
		try {
			await conversation.submit({ type: "input", content, requestId: command.commandId, ...(command.whenBusy ? { whenBusy: command.whenBusy } : {}) }, BACKGROUND_CONTEXT);
		} catch (error) {
			if (error instanceof ConversationBusy) throw new ConflictError("The agent is at work", "busy");
			throw error;
		}
		if (extra?.before.length) await extra.taken?.().catch(report);
	}

	/** The chat's model, effort and tools are read again before each message, as the PostgreSQL Runner does. */
	async #refreshAgent({ scope, host }: Held, conversation: Conversation, publicChatId: string): Promise<void> {
		const chosen = await host.chatAgent(scope.ownerId, publicChatId);
		const wanted = chosen.explicit === false ? undefined : chosen.model;
		const current = await conversation.agent(BACKGROUND_CONTEXT);
		const change = {
			...(chosen.hideTools !== undefined ? { tools: chosen.hideTools.length > 0 ? removing(chosen.hideTools) : null } : {}),
			...(chosen.hideExtensions !== undefined ? { extensions: chosen.hideExtensions.length > 0 ? removing(chosen.hideExtensions) : null } : {}),
			...(wanted != null && (wanted.provider !== current.model?.provider || wanted.modelId !== current.model?.modelId) ? { model: wanted } : {}),
			...(chosen.thinkingLevel !== undefined && chosen.thinkingLevel !== current.thinkingLevel ? { thinkingLevel: chosen.thinkingLevel } : {}),
		};
		if (Object.keys(change).length > 0) await conversation.configure(change, BACKGROUND_CONTEXT);
	}

	async #interrupt({ scope }: Held, conversation: Conversation, publicChatId: string): Promise<void> {
		const { app } = runtimeOf(this.env);
		// What the agent waits on from the person is withdrawn with the run, as the Gate does for a chat it stops (`denyWaiting` in `@pim/app/conversations`).
		await app.db.owner(scope.ownerId, (tx) =>
			tx.query(
				`UPDATE pim_app.approvals SET state = 'denied', decided_by = 'chat', decided_at = now(), args = args || '{"note":"Its chat was stopped."}'::jsonb
				 WHERE owner_id = $1 AND public_chat_id = $2 AND state = 'waiting' AND NOT (args ? 'forgeApproval') AND NOT (args ? 'guestOwner')`,
				[scope.ownerId, publicChatId],
			),
		);
		const stopped = conversation.abort(BACKGROUND_CONTEXT).then(() => true);
		stopped.catch(() => {});
		// A run that ignores its abort is let go of: the abort mark is durable, and the next open's recovery ends it.
		if (!(await Promise.race([stopped, sleep(ABORT_GRACE_MS).then(() => false)]))) await this.#close();
	}

	async #decide(held: Held, approvalId: string): Promise<void> {
		const { scope, db } = held;
		const { state, taskId } = await this.#approval(scope.ownerId, approvalId);
		const approved = state === "approved" || state === "timed_out_approved";
		// The tools read the decision here, as they do under the PostgreSQL Runner.
		await db.read(scope.ownerId, "INSERT INTO pim_runtime.durable_signals (owner_id, partition_id, signal_key, kind, task_id, payload) VALUES ($1, $2, $3, 'approval', $4, $5::json) ON CONFLICT DO NOTHING", [
			scope.ownerId,
			scope.partitionId,
			`approval:${approvalId}`,
			taskId,
			JSON.stringify({ taskId, approved, approvalId }),
		]);
		this.#store.signal(approvalId, taskId);
		await this.#applySignals(held);
	}

	async #applySignals({ harness }: Held): Promise<void> {
		for (const { approvalId, taskId } of this.#store.unsettledSignals()) {
			if (this.#requested.has(approvalId)) continue;
			if ((await harness.resumeTask(taskId as TaskId, BACKGROUND_CONTEXT)) === "requested") this.#requested.add(approvalId);
			else this.#store.settle(approvalId);
		}
	}

	/** Put each new chat in PostgreSQL's directory, which is how everything else finds it. */
	async #publishDirectory({ scope, db }: Held): Promise<void> {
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
					if (what === "storage_failed") void this.#serial(() => this.#close());
				},
			},
			BACKGROUND_CONTEXT,
		).catch((error: unknown) => {
			this.#keepUnconfirmed(storage);
			throw error;
		});
		const held: Held = { scope, db, host, storage, harness };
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

	async #close(): Promise<void> {
		const held = this.#held;
		if (!held) return;
		this.#held = undefined;
		this.#requested.clear();
		await held.harness.close(BACKGROUND_CONTEXT).catch(report);
		await held.host.closeCodemode().catch(report);
		await held.host.shutdownTelemetry().catch(report);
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
		// One page of what was acknowledged: local, so it needs neither PostgreSQL nor the Harness.
		this.#trim();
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
			while (this.#held === held && Date.now() < until) {
				// Also resumes a sleep that has come due, such as a retry's backoff.
				held.harness.resume();
				if (!(await this.#assess(held)).tasksNeedOwner) break;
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
		const assessment = this.#held && (await this.#assess(this.#held));
		const owed = this.#store.pendingCommands().length > 0 || this.#store.unsettledSignals().some(({ approvalId }) => !this.#requested.has(approvalId));
		if (assessment?.tasksNeedOwner || owed) return this.#wake();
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
		const search = this.#search.deadline();
		const due = at === null ? search : search === null ? at : Math.min(at, search);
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
		queueMicrotask(() => this.#announce());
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
				if (this.#dirty.size === 0) return;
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
				}
			})
			.catch(report);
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
		if (!scope) return json({ error: "not found" }, 404);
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
