import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import {
	type Conversation,
	type ConversationId,
	type EntryId,
	type Cursor,
	type EntryRecord,
	ConversationBusy,
	defineEntry,
	Harness,
	type HarnessOptions,
	InboxDoc,
	LiveDoc,
	type SubmissionDraft,
	type TaskId,
} from "@earendil-works/pi-durable";
import pg from "pg";
import { ModelAdmission, admitModels, type AdmissionOptions } from "./admission.ts";
import { type Db } from "./db.ts";
import { PartitionDirectory } from "./directory.ts";
import { ExternalOperations } from "./external.ts";
import { assertDurability, type DurabilityProfile } from "./durability.ts";
import { type AmbiguousCommit, OwnershipLost } from "./errors.ts";
import { type Lease, Steward, type StewardOptions } from "./ownership.ts";
import { assessInspection, liveDueTimes, sleepUntil } from "./quiescence.ts";
import { type Command, type DurableSignal, PartitionInbox } from "./signals.ts";
import type { EntryMedia } from "./entry-media.ts";
import { PgPiStorage, reconcileAmbiguousCommit, type AmbiguousOutcome } from "./storage.ts";

export type PartitionContext = {
	readonly ownerId: string;
	readonly partitionId: string;
	/** True only for the owner's home partition, the one that holds conversation 1. */
	readonly home: boolean;
	readonly lease: Lease;
};

export type CommandHandler = (resident: ResidentPartition, command: Command, context: Context) => Promise<void>;

/** Observability: what the Runner did with a partition. */
export type RunnerEvent =
	| { type: "activated"; ownerId: string; partitionId: string; epoch: bigint }
	| { type: "released"; ownerId: string; partitionId: string; nextDueAt: number | undefined }
	| { type: "evicted"; ownerId: string; partitionId: string; reason: "idle" | "capacity" }
	| { type: "fenced"; ownerId: string; partitionId: string; epoch: bigint; reason: string }
	| { type: "ambiguous"; ownerId: string; partitionId: string; batchId: string }
	| { type: "reconciled"; ownerId: string; partitionId: string; batchId: string; outcome: AmbiguousOutcome }
	| { type: "signal"; ownerId: string; partitionId: string; key: string; result: "resumed" | "requested" | "terminal" | "settled" }
	| { type: "operation"; ownerId: string; partitionId: string; operationId: string; state: string }
	| { type: "command"; ownerId: string; partitionId: string; commandId: string; kind: string }
	| { type: "drained"; ownerId: string; partitionId: string; handedOff: boolean }
	/** The run watchdog stopped a chat whose run made no progress, or a stop that did not end the run recycled the partition (`recycled`). */
	| { type: "stalled"; ownerId: string; partitionId: string; conversationId: number; recycled: boolean };

export type ChatAgent = NonNullable<Parameters<Harness["createConversation"]>[0]["agent"]> & {
	readonly explicit?: boolean;
	/** Tools the chat does not have, by name: a chat's kind decides, and the tools stay registered for the chats that have them. The model is not offered them, `tool_search` does not find them and a `codemode` script cannot call them. */
	readonly hideTools?: readonly string[];
	/** Extensions the chat does not have, by name: their tools and the namespaces they declare are left out as with `hideTools`. */
	readonly hideExtensions?: readonly string[];
};
const removing = (names: readonly string[]) => ({ remove: names.map((name) => ({ name }) as never) });
const withoutExplicit = ({ explicit: _explicit, hideTools, hideExtensions, ...agent }: ChatAgent) => ({
	...agent,
	...(hideTools && hideTools.length > 0 ? { tools: removing(hideTools) } : {}),
	...(hideExtensions && hideExtensions.length > 0 ? { extensions: removing(hideExtensions) } : {}),
});

export type RunnerOptions = {
	readonly db: Db;
	readonly steward?: Partial<Omit<StewardOptions, "db">> & { holderId: string };
	/** pi-durable options for one partition. `models` is wrapped by the Runner's admission; the registry must be the same for every partition. */
	readonly harnessOptions: (partition: PartitionContext) => HarnessOptions | Promise<HarnessOptions>;
	/** The agent and init for the home partition's root conversation; called only for the home partition. */
	readonly homeRoot?: (ownerId: string) => Parameters<Harness["root"]>[1] | Promise<Parameters<Harness["root"]>[1]>;
	/** The agent a conversation made by the built-in `create_conversation` command starts with; `publicChatId` names the chat when the command carries one. */
	/** A chat's agent. `explicit: false` says its model is only the deployment's default standing in, so it starts a new chat but never replaces the model an existing chat already runs on. */
	readonly chatAgent?: (ownerId: string, publicChatId?: string) => ChatAgent | Promise<ChatAgent>;
	/**
	 * What goes before a person's message, as a part of their own: asked as the message is about to be given to its chat, and the parts it returns come first. `taken` runs once the
	 * conversation has taken the message, so what the parts told is told once. A failure here never keeps the message from the chat.
	 */
	readonly beforeUserMessage?: (ownerId: string, publicChatId: string) => Promise<{ readonly before: readonly { readonly type: "text"; readonly text: string }[]; readonly taken?: () => Promise<void> } | undefined>;
	/** Handlers that replace or add to the built-in ones for the contract's command kinds. */
	readonly commands?: Readonly<Record<string, CommandHandler>>;
	readonly admission?: AdmissionOptions;
	/** The most Harnesses resident in this process; default 64. Quiet ones are evicted least-recently-used first. */
	readonly maxResident?: number;
	/** How long a partition that needs no owner stays resident before it is released; default 30 s. */
	readonly idleUnloadMs?: number;
	/** A sleep, retry or poll at least this far away does not hold a partition; default 60 s. */
	readonly longWaitMs?: number;
	/**
	 * How long a run may go without any visible progress (no task changing state, no live-document change) before the run watchdog stops it; 0 turns the watchdog off.
	 * A run parked for an approval, a retry or a sleep is not stalled. Default 10 minutes.
	 */
	readonly stallMs?: number;
	/** How long a stop (the person's, or the watchdog's) waits for the run to end before the partition is recycled: closed and handed to the next claim, whose recovery finishes the abort. Default 10 s. */
	readonly abortGraceMs?: number;
	/** The commit durability the deployment promises; checked against the server when the Runner starts. Default `strict`. */
	readonly durability?: DurabilityProfile;
	/** Claim only this owner's partitions; unset claims any (a shared Runner pool). */
	readonly ownerFilter?: string;
	/** Claim only this owner's partitions, as `ownerFilter` does; the name a per-owner shard (such as a Worker `RunnerDO`) passes. When both are set, `ownerId` wins. Unset claims any owner, as a shared Runner pool does. */
	readonly ownerId?: string;
	/** The claim and pump interval; default 500 ms. */
	readonly pollMs?: number;
	/** Listen for wake notifications besides polling. Polling alone is always enough; default true. */
	readonly listen?: boolean;
	/**
	 * Sleep completely when idle: once a round claims no partition and no partition is resident, no timer is
	 * scheduled and no claim is made until `wake()` is called. For a Runner that shares its process with whatever
	 * writes work (an `all-in-one`), where the writer calls `wake()` — with `listen: false`, no `LISTEN` connection
	 * is held either. Default false: the claim poll always runs.
	 */
	readonly idleSleep?: boolean;
	/** Called whenever a resident partition commits, so what committed can be projected without waiting for a poll. */
	readonly onCommit?: (commit: { readonly ownerId: string; readonly partitionId: string }) => void;
	readonly onEvent?: (event: RunnerEvent) => void;
	/** Where entries' pictures are kept (`./entry-media.ts`); unset, they stay inline in the entry. */
	readonly entryMedia?: EntryMedia;
	readonly onReport?: (error: unknown) => void;
	readonly now?: () => number;
};

const keyOf = (ownerId: string, partitionId: string): string => `${ownerId}\u0000${partitionId}`;

/**
 * One partition loaded in this process: its fenced storage, its Harness, and the host work around them (the durable
 * inbox, the signals, and the decision whether the partition still needs a process).
 */
export class ResidentPartition {
	readonly runner: Runner;
	readonly lease: Lease;
	readonly home: boolean;
	#harness!: Harness;
	#storage!: PgPiStorage;
	#unsubscribe: (() => void)[] = [];
	#pumping: Promise<void> | undefined;
	#dirty = true;
	#lastAssessAt = 0;
	#quietSince: number | undefined;
	#touched: number;
	#disposed = false;
	#ready = false;
	#faulted: AmbiguousCommit | undefined;
	/** A signal whose task was not yet suspended when `resumeTask` ran: settled once the task has been seen to wait and wake, or to end. */
	readonly #awaiting = new Map<number, { signal: DurableSignal; seenWaiting: boolean }>();
	#seq = 0;
	#watch: { fingerprint: string; since: number } | undefined;
	#watchedAt = 0;
	/** Tracks queued submissions with no open tasks across quiet assessments so orphaned historical rows cannot pin a partition awake forever. */
	#orphanQueued: { key: string; since: number } | undefined;
	/** Whether the partition may hold notes a previous owner left for its conversations (`pending_notes`); looked at when it opens, and until each is written. */
	#notes = true;

	constructor(runner: Runner, lease: Lease) {
		this.runner = runner;
		this.lease = lease;
		this.home = lease.kind === "home";
		this.#touched = runner.clock();
	}

	get ownerId(): string {
		return this.lease.ownerId;
	}
	get partitionId(): string {
		return this.lease.partitionId;
	}
	/** The Harness. On a non-home partition `root()` throws: only the home partition may create conversation 1. */
	get harness(): Harness {
		return this.#harness;
	}
	get storage(): PgPiStorage {
		return this.#storage;
	}
	get disposed(): boolean {
		return this.#disposed;
	}
	/** True once the Harness is open and its durable work has been applied. */
	get ready(): boolean {
		return this.#ready && !this.#disposed;
	}
	get touchedAt(): number {
		return this.#touched;
	}
	get context(): Context {
		return withAbortSignal(this.lease.signal, BACKGROUND_CONTEXT);
	}

	/** Open the storage under the fence, then the Harness; the root exists only on the home partition. */
	async open(): Promise<void> {
		const { runner, lease } = this;
		const partition: PartitionContext = { ownerId: lease.ownerId, partitionId: lease.partitionId, home: this.home, lease };
		// The fence is checked in PostgreSQL before Harness.open reads live tasks, because open rewrites running tasks to pending.
		this.#storage = await PgPiStorage.openForOwner({ db: runner.db, fence: lease, ...(runner.entryMedia ? { media: runner.entryMedia } : {}), onFault: (error) => this.#fault(error) });
		const options = await runner.harnessOptions(partition);
		const models = () => {
			const source = typeof options.models === "function" ? options.models() : options.models;
			return runner.admission === undefined ? source : admitModels(source, { admission: runner.admission, ownerId: lease.ownerId, signal: lease.signal });
		};
		const raw = await Harness.open(this.#storage, { ...options, models }, this.context);
		this.#harness = this.home ? raw : forbidRoot(raw, lease.partitionId);
		if (this.home) await raw.root(this.context, await runner.homeRoot?.(lease.ownerId));
		this.#unsubscribe.push(
			raw.observeCommits({ advance: (publication) => {
				this.#dirty = true;
				this.#orphanQueued = undefined;
				runner.onCommit?.({ ownerId: lease.ownerId, partitionId: lease.partitionId });
				for (const change of publication.changes) {
					if (change.type === "task") this.#observeTask(change.value.id, change.value.state.status, change.value.state.status === "waiting" ? change.value.state.on.length : -1);
				}
			}, end: () => {
				this.#dirty = false;
			} }).detach,
			lease.onLost((reason) => void this.dispose(reason)),
		);
		// Whatever the previous owner left in flight outside the database is reconciled, never repeated.
		for (const operation of await runner.operations.markInterrupted(lease.ownerId, lease.partitionId)) runner.emit({ type: "operation", ownerId: lease.ownerId, partitionId: lease.partitionId, operationId: operation.operationId, state: operation.state });
		await this.applySignals();
		this.#harness.resume();
		this.#ready = true;
	}

	/** Serialised: apply durable signals, deliver commands, then see whether the partition can be released. */
	pump(): Promise<void> {
		if (this.#pumping === undefined) {
			this.#pumping = this.#pump().finally(() => {
				this.#pumping = undefined;
			});
		}
		return this.#pumping;
	}

	async #pump(): Promise<void> {
		if (this.#disposed || this.#faulted !== undefined) return;
		try {
			const worked = await this.#deliver();
			if (!this.#disposed) await this.#guard();
			if (!this.#disposed && this.#notes) await this.#writeNotes();
			if (worked || this.#disposed) return;
			await this.#considerRelease();
		} catch (error) {
			if (error instanceof OwnershipLost || this.#disposed || this.#faulted !== undefined) return;
			this.runner.report(error);
		}
	}

	/**
	 * Abort a conversation's run and wait for it to end, but not forever: a run that ignores its abort signal (a tool that never returns, a stream that stalled) would hold
	 * the partition's commands behind it. The abort mark is durable, so when the run has not ended within the grace the partition is recycled: its Harness is closed, the lease
	 * handed off, and the next claim's recovery runs the abort handlers of what was marked.
	 */
	async stopRun(conversation: Conversation, context: Context, note?: { key: string; entry: unknown }): Promise<void> {
		const aborted = conversation.abort(context).then(() => true);
		aborted.catch(() => {});
		const grace = this.runner.abortGraceMs;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const ended = await Promise.race([aborted, new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), grace)))]);
		clearTimeout(timer);
		if (!ended) await this.recycle(Number(conversation.id), note);
	}

	/**
	 * Writes the notes a previous owner left for conversations of this partition (see `recycle`), each once the conversation's run has ended: while it is at work, a note would wait in
	 * its inbox until the person's next message, and they would not read it when it matters.
	 */
	async #writeNotes(): Promise<void> {
		const notes = await this.runner.inbox.pendingNotes(this.ownerId, this.partitionId);
		if (notes.length === 0) {
			this.#notes = false;
			return;
		}
		for (const note of notes) {
			if (this.#disposed) return;
			const conversation = await this.#harness.conversation(note.conversationId as ConversationId, this.context);
			if (conversation !== undefined) {
				const live = await this.#harness.snapshot(LiveDoc, conversation.id, this.context);
				if (live?.run !== undefined) continue;
				await conversation.submit({ type: "write", requestId: `note:${note.key}`, entry: note.entry } as never, this.context);
			}
			await this.runner.inbox.settleNote(this.ownerId, this.partitionId, note.key);
		}
	}

	/** Give the partition up while a run is stuck in it: nothing waits for the stuck work, and its writes are fenced once the next owner takes the partition. */
	async recycle(conversationId: number, note?: { key: string; entry: unknown }): Promise<void> {
		if (this.#disposed) return;
		// What the person should read about why the run stopped is kept for the next owner, which writes it once the conversation is idle: this partition can write nothing more.
		if (note !== undefined) await this.runner.inbox.addNote(this.ownerId, this.partitionId, { ...note, conversationId });
		this.runner.emit({ type: "stalled", ownerId: this.ownerId, partitionId: this.partitionId, conversationId, recycled: true });
		void this.dispose("recycled").catch(() => {});
		await this.runner.steward.handOff(this.lease, "a stopped run did not end");
	}

	/** The run watchdog: a run whose tasks and live document have not changed for `stallMs` is stopped. */
	async #guard(): Promise<void> {
		const stallMs = this.runner.stallMs;
		const now = this.runner.clock();
		if (stallMs <= 0 || now - this.#watchedAt < Math.min(stallMs / 4, 5_000)) return;
		this.#watchedAt = now;
		const inspection = await this.#harness.inspect(this.context);
		const running = inspection.tasks.filter((t) => ["running", "pending", "completing"].includes(t.state.kind) && !((sleepUntil(t.record.state.checkpoint) ?? 0) > now));
		if (running.length === 0) {
			this.#watch = undefined;
			return;
		}
		const conversations = [...new Set(running.map((t) => t.record.conversationId as number))].sort((a, b) => a - b);
		const parts: unknown[] = running.map((t) => [t.record.id, t.state.kind]);
		for (const id of conversations) parts.push(await this.#harness.snapshot(LiveDoc, id as ConversationId, this.context));
		const fingerprint = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
		if (this.#watch?.fingerprint !== fingerprint) {
			this.#watch = { fingerprint, since: now };
			return;
		}
		if (now - this.#watch.since < stallMs) return;
		const stuckSince = this.#watch.since;
		this.#watch = undefined;
		for (const id of conversations) {
			if (this.#disposed) return;
			this.runner.emit({ type: "stalled", ownerId: this.ownerId, partitionId: this.partitionId, conversationId: id, recycled: false });
			const conversation = await this.#harness.conversation(id as ConversationId, this.context);
			if (!conversation) continue;
			// The person finds out why the chat stopped: an error answer, which the model's context leaves out as it does any failed request. A stop that recycles the partition leaves it
			// to the partition's next owner, who writes it under the same key: the note is written once, whoever writes it.
			const note = { key: `stalled:${id}:${stuckSince}`, entry: { kind: "pi.assistant", model: [stalledNote(stallMs, this.runner.clock())] } };
			await this.stopRun(conversation, this.context, note);
			if (!this.#disposed) await conversation.submit({ type: "write", requestId: `note:${note.key}`, entry: note.entry } as never, this.context);
		}
	}

	/** Re-apply every unsettled decision, then run pending commands. Returns whether anything was pending. */
	async #deliver(): Promise<boolean> {
		const signals = await this.runner.inbox.pendingSignals(this.ownerId, this.partitionId);
		const commands = await this.runner.inbox.pendingCommands(this.ownerId, this.partitionId);
		if (signals.length === 0 && commands.length === 0) return false;
		this.#touched = this.runner.clock();
		this.#quietSince = undefined;
		await this.applySignals(signals);
		for (const command of commands) {
			await this.#runCommand(command);
			if (this.#disposed) break;
		}
		return true;
	}

	async #runCommand(command: Command): Promise<void> {
		const handler = command.kind === "create_conversation" ? createConversationCommand : (this.runner.commands[command.kind] ?? BUILTIN_COMMANDS[command.kind]);
		try {
			if (handler === undefined) throw new CommandRejected(`No handler for command kind ${command.kind}`);
			await handler(this, command, this.context);
		} catch (error) {
			if (!(error instanceof CommandRejected)) throw error;
			this.runner.report(error);
		}
		// Done only after pi has durably admitted it; a crash before this redelivers it, and its requestId deduplicates.
		await this.runner.inbox.completeCommand(this.ownerId, this.partitionId, command.seq);
		this.runner.emit({ type: "command", ownerId: this.ownerId, partitionId: this.partitionId, commandId: command.commandId, kind: command.kind });
	}

	/**
	 * Apply the durable signals (approval decisions, tool completions). Patched pi-durable remembers a `resumeTask`
	 * for a task that has not suspended yet only in memory, so a decision lives in PostgreSQL and is applied again at
	 * every open until its task has been seen to leave the waiting state.
	 */
	async applySignals(pending?: DurableSignal[]): Promise<void> {
		const signals = pending ?? (await this.runner.inbox.pendingSignals(this.ownerId, this.partitionId));
		for (const signal of signals) {
			if (this.#awaiting.has(signal.taskId)) continue;
			const result = await this.#harness.resumeTask(signal.taskId as TaskId, this.context);
			this.runner.emit({ type: "signal", ownerId: this.ownerId, partitionId: this.partitionId, key: signal.key, result });
			if (result === "requested") {
				this.#awaiting.set(signal.taskId, { signal, seenWaiting: false });
			} else {
				await this.runner.inbox.settleSignal(this.ownerId, this.partitionId, signal.signalId);
			}
		}
	}

	/** The run of `conversation` held after a model request failed for good: its live state says so (a read of one document, as every message needs), and its run's task waits on nothing but `resumeTask`. */
	async heldGeneration(conversation: Conversation, context: Context): Promise<TaskId | undefined> {
		const live = await this.#harness.snapshot(LiveDoc, conversation.id, context);
		return live?.generation?.retry?.at === 0 ? live.run?.taskId : undefined;
	}

	/** Asks the model again in a held run, as a durable signal like a decision, so a restart before it is applied does not lose it. */
	async resumeHeld(command: Command, taskId: TaskId): Promise<void> {
		await this.runner.inbox.recordSignal(this.ownerId, this.partitionId, { key: `resume:${command.commandId}`, kind: "resume", taskId: Number(taskId), payload: command.payload });
		await this.applySignals();
	}

	#observeTask(taskId: number, status: string, waitingOn: number): void {
		const awaiting = this.#awaiting.get(taskId);
		if (awaiting === undefined) return;
		if (status === "waiting" && waitingOn === 0) awaiting.seenWaiting = true;
		const done = status === "terminal" || (awaiting.seenWaiting && status !== "waiting");
		if (!done) return;
		this.#awaiting.delete(taskId);
		void this.runner.inbox
			.settleSignal(this.ownerId, this.partitionId, awaiting.signal.signalId)
			.then(() => this.runner.emit({ type: "signal", ownerId: this.ownerId, partitionId: this.partitionId, key: awaiting.signal.key, result: "settled" }))
			.catch((error: unknown) => this.runner.report(error));
	}

	/** What pi says this partition needs, from `inspect()` and the due times `pi.live` publishes. */
	async assess(): Promise<ReturnType<typeof assessInspection>> {
		const inspection = await this.#harness.inspect(this.context);
		const liveDue: number[] = [];
		const conversations = new Set(inspection.tasks.map((t) => t.record.conversationId));
		for (const id of conversations) {
			liveDue.push(...liveDueTimes(await this.#harness.snapshot(LiveDoc, id as ConversationId, this.context)));
		}
		return assessInspection(inspection, this.runner.clock(), { longWaitMs: this.runner.longWaitMs, liveDue });
	}

	async #considerRelease(): Promise<void> {
		const now = this.runner.clock();
		if (!this.#dirty && now - this.#lastAssessAt < this.runner.assessEveryMs) return;
		this.#dirty = false;
		this.#lastAssessAt = now;
		const seen = await this.runner.inbox.activationSeq(this.ownerId, this.partitionId);
		const assessment = await this.assess();
		if (assessment.needsOwner) {
			const orphanedIds = !assessment.tasksNeedOwner ? (assessment.queuedWithoutTask ?? []) : [];
			if (orphanedIds.length > 0) {
				const key = orphanedIds.join(",");
				if (this.#orphanQueued?.key !== key) {
					this.#orphanQueued = { key, since: now };
					this.#quietSince = undefined;
					return;
				}
				if (now - this.#orphanQueued.since < this.runner.idleUnloadMs && !this.runner.steward.draining) {
					this.#quietSince = undefined;
					return;
				}
				// Same queued submission(s), zero open tasks, and zero commits for idleUnloadMs: orphaned row.
				await this.release(seen, assessment.nextDueAt, "idle");
				return;
			}
			this.#orphanQueued = undefined;
			this.#quietSince = undefined;
			return;
		}
		this.#orphanQueued = undefined;
		this.#quietSince ??= now;
		const idle = now - this.#quietSince >= this.runner.idleUnloadMs;
		const overCapacity = this.runner.overCapacity();
		if (!idle && !overCapacity && !this.runner.steward.draining) return;
		await this.release(seen, assessment.nextDueAt, overCapacity && !idle ? "capacity" : "idle");
	}

	/** Release the lease if no work arrived since `seen`; on success the Harness is closed and the partition is gone from this Runner. */
	async release(seen: number, nextDueAt: number | undefined, reason: "idle" | "capacity" = "idle"): Promise<boolean> {
		const result = await this.runner.steward.release(this.lease, { seenActivation: seen, nextDueAt: nextDueAt === undefined ? undefined : new Date(nextDueAt), reason });
		if (!result.released) {
			this.#dirty = true;
			return false;
		}
		this.runner.emit({ type: "released", ownerId: this.ownerId, partitionId: this.partitionId, nextDueAt });
		this.runner.emit({ type: "evicted", ownerId: this.ownerId, partitionId: this.partitionId, reason });
		await this.dispose("released");
		return true;
	}

	/** An ambiguous commit: close the Session, find out whether the batch landed, then reopen on the same lease before any new work runs. */
	#fault(error: OwnershipLost | AmbiguousCommit): void {
		if (error instanceof OwnershipLost) {
			this.lease.lose(error.message);
			return;
		}
		if (this.#faulted !== undefined) return;
		this.#faulted = error;
		this.runner.emit({ type: "ambiguous", ownerId: this.ownerId, partitionId: this.partitionId, batchId: error.batchId });
		void this.runner.recover(this, error).catch((cause: unknown) => this.runner.report(cause));
	}

	get faulted(): AmbiguousCommit | undefined {
		return this.#faulted;
	}

	/** Close the Harness and stop everything this resident started. Idempotent. */
	async dispose(reason: string): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		for (const stop of this.#unsubscribe.splice(0)) stop();
		if (reason !== "released" && reason !== "recovered" && reason !== "stopped" && reason !== "drain deadline") {
			this.runner.emit({ type: "fenced", ownerId: this.ownerId, partitionId: this.partitionId, epoch: this.lease.epoch, reason });
		}
		this.runner.forget(this);
		try {
			// Closing signals the invocations, which cuts model streams through the lease signal and the Harness's own.
			await this.#harness?.close(BACKGROUND_CONTEXT);
		} catch (error) {
			if (this.#faulted === undefined && !(error instanceof OwnershipLost)) this.runner.report(error);
		}
	}

	nextSeq(): number {
		return ++this.#seq;
	}
}

/** The answer that tells a person the watchdog stopped their chat's run. */
const stalledNote = (stallMs: number, at: number) => ({
	role: "assistant",
	content: [],
	api: "pim",
	provider: "pim",
	model: "watchdog",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	stopReason: "error",
	errorMessage: `Pim stopped this turn: nothing had happened in it for ${stallMs >= 60_000 ? `${Math.round(stallMs / 60_000)} minutes` : `${Math.round(stallMs / 1000)} seconds`}, so a tool or the model was stuck. Send your message again to retry.`,
	timestamp: at,
});

/** A command the partition cannot ever run: it is completed, not retried. */
export class CommandRejected extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CommandRejected";
	}
}

/** The entry that takes a conversation back to a person's message (`retryFromCommand`): what it omits is the retried turn and what came after it. */
const RETRY_KIND = "pim.retry"; // also named in `projectEntries` (@pim/shared), which hides it
const RetryEntry = defineEntry<{ from: number; request: string }>(RETRY_KIND);

type Input = Extract<SubmissionDraft, { type: "input" }>["content"];

const conversationOf = async (resident: ResidentPartition, command: Command, context: Context): Promise<Conversation> => {
	if (command.conversationId === undefined) throw new CommandRejected(`Command ${command.commandId} names no conversation`);
	const conversation = await resident.harness.conversation(command.conversationId as ConversationId, context);
	if (conversation === undefined) throw new CommandRejected(`Conversation ${command.conversationId} is not in partition ${resident.partitionId}`);
	return conversation;
};

/**
 * The chat's model is read again before each message, so a model chosen for this chat alone (or the agent's, or Settings') is the next turn's, and so is the reasoning effort the
 * application chose, for a chat that was made before it chose one as for a new one.
 */
const refreshAgent = async (resident: ResidentPartition, conversation: Conversation, command: Command, context: Context): Promise<void> => {
	if (command.publicChatId === undefined || resident.runner.chatAgent === undefined) return;
	try {
		const chosen = await resident.runner.chatAgent(resident.ownerId, command.publicChatId);
		const wanted = chosen.explicit === false ? undefined : chosen.model;
		const current = await conversation.agent(context);
		// The tools and extensions its kind of chat does not have are left out, also for a chat made before they were; a chat that has them again (a chat that became an agent's again) gets them back.
		const change = {
			...(chosen.hideTools !== undefined ? { tools: chosen.hideTools.length > 0 ? removing(chosen.hideTools) : null } : {}),
			...(chosen.hideExtensions !== undefined ? { extensions: chosen.hideExtensions.length > 0 ? removing(chosen.hideExtensions) : null } : {}),
			...(wanted != null && (wanted.provider !== current.model?.provider || wanted.modelId !== current.model?.modelId) ? { model: wanted } : {}),
			...(chosen.thinkingLevel !== undefined && chosen.thinkingLevel !== current.thinkingLevel ? { thinkingLevel: chosen.thinkingLevel } : {}),
		};
		if (Object.keys(change).length > 0) await conversation.configure(change, context);
	} catch (error) {
		resident.runner.report(error);
	}
};

/** user_message, trigger_fire and coding_wake each put input in front of a conversation; the contract's `piRequestId` deduplicates a redelivery. */
const inputCommand: CommandHandler = async (resident, command, context) => {
	const conversation = await conversationOf(resident, command, context);
	let content = (command.payload.content ?? command.payload.text) as Input | undefined;
	if (content === undefined) throw new CommandRejected(`Command ${command.commandId} has no content`);
	// A message written with `write` goes into the conversation without waking its agent (a hook's words): it is in its context from its next request.
	if (command.payload.write === true) {
		await conversation.submit({ type: "write", requestId: command.piRequestId, entry: { kind: "pim.write", model: [{ role: "user", content, timestamp: Date.now() }] } }, context);
		return;
	}
	// A run held after its model request failed for good waits for a person: a retry asks the model again without saying the message twice, and a new message goes on with it.
	const held = command.kind === "user_message" ? await resident.heldGeneration(conversation, context) : undefined;
	// A retry the system asks for (a usage limit that reset) changes nothing for a chat that is no longer held: the person went on, or tried again, in the meantime.
	if (held === undefined && command.payload.retry === true && command.payload.onlyIfHeld === true) return;
	if (command.kind === "user_message") await refreshAgent(resident, conversation, command, context);
	if (held !== undefined && command.payload.retry === true) return resident.resumeHeld(command, held);
	const whenBusy = command.payload.whenBusy as "steer" | "followUp" | "reject" | undefined;
	// What the host wants the agent to know before the person's words (the files that changed since it last saw them) goes first, in the same message.
	let told: (() => Promise<void>) | undefined;
	if (command.kind === "user_message" && command.publicChatId !== undefined && resident.runner.beforeUserMessage !== undefined) {
		try {
			const extra = await resident.runner.beforeUserMessage(resident.ownerId, command.publicChatId);
			if (extra !== undefined && extra.before.length > 0) {
				content = [...extra.before, ...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content)] as Input;
				told = extra.taken;
			}
		} catch (error) {
			resident.runner.report(error);
		}
	}
	try {
		await conversation.submit({ type: "input", content, requestId: command.piRequestId, ...(whenBusy === undefined ? {} : { whenBusy }) }, context);
	} catch (error) {
		// A message sent to be refused while the agent is at work was not taken, and never will be.
		if (error instanceof ConversationBusy) throw new CommandRejected(`Conversation ${command.conversationId} is at work`);
		throw error;
	}
	if (told !== undefined) await told().catch((error) => resident.runner.report(error));
	if (held !== undefined) await resident.resumeHeld(command, held);
};

/**
 * Takes the conversation back to just after the person's message in entry `from` and asks the model again, in place: every later entry is left out of what the model reads
 * (pi's `omit` edit, so the entries stay and the prompt up to the message is exactly what it was, which keeps the provider's cache), and the Live projection hides them. A compaction
 * or a new context after the message is undone with it: the head marker in effect at the message is written again, so the context is what it was then, not what the
 * compaction made of it. A run at work is not cut off; one held after its request failed is the person's to end, which withdraws the messages queued behind it.
 * Redelivered, it does nothing the first time did not: the entry it wrote says which command wrote it.
 */
const retryFromCommand: CommandHandler = async (resident, command, context) => {
	const conversation = await conversationOf(resident, command, context);
	const from = Number(command.payload.entry);
	if (!Number.isSafeInteger(from)) throw new CommandRejected(`Command ${command.commandId} names no message to retry from`);
	const live = await resident.harness.snapshot(LiveDoc, conversation.id, context);
	if (live?.run !== undefined) {
		if ((await resident.heldGeneration(conversation, context)) === undefined) throw new CommandRejected(`Conversation ${command.conversationId} is at work`);
		await resident.stopRun(conversation, context);
	}
	await refreshAgent(resident, conversation, command, context);
	await conversation.commit(async (tx) => {
		const message = await tx.entry(from as EntryId);
		if (message?.conversationId !== conversation.id || message.kind !== "pi.user") throw new CommandRejected(`Entry ${from} is not a message of conversation ${command.conversationId}`);
		const later: EntryRecord[] = [];
		for (let cursor: Cursor | undefined; ; ) {
			const page = await tx.scanEntries({ conversationId: conversation.id, minEntryId: (from + 1) as EntryId, order: "ascending" }, 500, cursor);
			later.push(...page.items);
			if (page.next === undefined) break;
			cursor = page.next;
		}
		if (later.some((entry) => entry.kind === RETRY_KIND && (entry.data as { request?: string } | undefined)?.request === command.piRequestId)) return;
		// What a compaction or a reset after the message did to the context is undone by the marker that was in effect at it, or by the start of the conversation.
		let restore: { head: EntryId; model?: EntryRecord["model"] } | undefined;
		if (later.some((entry) => entry.head !== undefined)) {
			let found: EntryRecord | undefined;
			for (let cursor: Cursor | undefined; found === undefined; ) {
				const page = await tx.scanEntries({ conversationId: conversation.id, maxEntryId: from as EntryId, order: "descending" }, 200, cursor);
				found = page.items.find((entry) => entry.head !== undefined);
				if (page.next === undefined) break;
				cursor = page.next;
			}
			const first = found === undefined ? (await tx.scanEntries({ conversationId: conversation.id, order: "ascending" }, 1)).items[0] : undefined;
			restore = found !== undefined ? { head: found.head!, ...(found.model === undefined ? {} : { model: found.model }) } : { head: first!.id };
		}
		if (later.length === 0 && restore === undefined) return;
		await tx.appendEntry(RetryEntry, conversation.id, { edits: later.map((entry) => ({ target: entry.id, action: "omit" as const })), data: { from, request: command.piRequestId }, ...restore });
	}, context);
	await conversation.submit({ type: "continue", requestId: command.piRequestId }, context);
};

/**
 * Summarizes the older part of the conversation now, in place: pi-durable's own compaction (`Conversation.compact`), the one it runs by itself near the end of the model's context
 * window. The entries all stay; the summary entry names the first one the model still reads, so it is sent the summary and what came after. The conversation is not at work
 * meanwhile (a run, or a compaction already under way, is refused: the person asks again), and one with too little to summarize is left as it was. The summary is written once the
 * model has answered, which is after this command is done; a failed one is in the conversation's live document (`compactionFailure`).
 */
const compactCommand: CommandHandler = async (resident, command, context) => {
	const conversation = await conversationOf(resident, command, context);
	const live = await resident.harness.snapshot(LiveDoc, conversation.id, context);
	if (live?.run !== undefined || (live?.compactions?.length ?? 0) > 0) throw new CommandRejected(`Conversation ${command.conversationId} is at work`);
	await refreshAgent(resident, conversation, command, context);
	await conversation.compact(undefined, context);
};

/** approval_decision and task_wake become durable signals: the decision is in PostgreSQL before anything acts on it, and is applied now and at every later activation. */
const signalCommand: CommandHandler = async (resident, command, context) => {
	const taskId = Number(command.payload.taskId);
	if (!Number.isSafeInteger(taskId)) throw new CommandRejected(`Command ${command.commandId} names no task`);
	await resident.runner.inbox.recordSignal(resident.ownerId, resident.partitionId, {
		key: `${command.kind}:${command.commandId}`,
		kind: command.kind === "approval_decision" ? "approval" : "resume",
		taskId,
		...(typeof command.payload.callId === "string" ? { callId: command.payload.callId } : {}),
		payload: command.payload,
	});
	await resident.applySignals();
	void context;
};

const abortCommand: CommandHandler = async (resident, command, context) => {
	await resident.stopRun(await conversationOf(resident, command, context), context);
};

const handoffCommand: CommandHandler = async (resident, command, context) => {
	// The application names the summary it carries `summary` (`Conversations.handoff`); `handoff` is the runtime's own word for it.
	const handoff = command.payload.handoff ?? command.payload.summary;
	await (await conversationOf(resident, command, context)).reset(typeof handoff === "string" ? handoff : undefined, context);
};

/**
 * Forks the conversation the command is addressed to at the entry `at`, under the new chat's public id. The commit that creates the fork writes its
 * directory row, so a redelivered command finds the chat routed and does nothing.
 */
const forkCommand: CommandHandler = async (resident, command, context) => {
	const parent = await conversationOf(resident, command, context);
	if (command.publicChatId === undefined) throw new CommandRejected(`Command ${command.commandId} names no chat for the fork`);
	if (await resident.runner.directory.routeChat(resident.ownerId, command.publicChatId)) return;
	resident.storage.reservePublicChatId(command.publicChatId);
	await parent.fork(Number(command.payload.at) as EntryId, { ownership: { kind: "ownerless" } }, context);
};

/**
 * Changes a message queued behind the conversation's running turn, before the agent reads it: `steer` has it join the running work after the agent's
 * current step, `edit` replaces its content, `cancel` takes it back. A message the agent has read already, or that was taken back, is no longer there:
 * nothing changes, and nothing is retried. Only inputs are changed, never the entries Pim queued for itself.
 */
const queueChangeCommand: CommandHandler = async (resident, command, context) => {
	const conversation = await conversationOf(resident, command, context);
	const id = Number(command.payload.id);
	const change = command.payload.change;
	if (!Number.isSafeInteger(id) || (change !== "steer" && change !== "cancel" && change !== "edit")) throw new CommandRejected(`Command ${command.commandId} names no change of a queued message`);
	if (change === "edit" && command.payload.content === undefined) throw new CommandRejected(`Command ${command.commandId} edits a queued message to nothing`);
	await conversation.commit(async (tx) => {
		const items = (await tx.doc(InboxDoc, conversation.id)).items;
		const index = items.findIndex((item) => item.id === id);
		const item = items[index];
		if (!item || item.mode === "write") return;
		if (change === "steer") item.mode = "steer";
		else if (change === "cancel") {
			tx.settleSubmission(item.id, { status: "unanswered", reason: "aborted" });
			items.splice(index, 1);
		} else item.content = command.payload.content as typeof item.content;
	}, context);
};

/** What each contract command kind does in the owning partition. */
const BUILTIN_COMMANDS: Readonly<Record<string, CommandHandler>> = {
	user_message: inputCommand,
	trigger_fire: inputCommand,
	coding_wake: inputCommand,
	approval_decision: signalCommand,
	task_wake: signalCommand,
	abort: abortCommand,
	compaction_handoff: handoffCommand,
	fork: forkCommand,
	queue_change: queueChangeCommand,
	retry_from: retryFromCommand,
	compact: compactCommand,
};

/**
 * Creates the first conversation of a new family partition. The commit that creates it also writes its directory row, so
 * routing and the conversation appear together; a redelivered command finds the conversation already there.
 */
const createConversationCommand: CommandHandler = async (resident, command, context) => {
	if (command.publicChatId !== undefined) resident.storage.reservePublicChatId(command.publicChatId);
	const existing = await resident.storage.scanConversations({}, 1, undefined, context);
	const conversation =
		existing.items[0] !== undefined
			? await resident.harness.conversation(existing.items[0].id, context)
			: await resident.harness.createConversation({ ownership: { kind: "ownerless" }, ...(resident.runner.chatAgent === undefined ? {} : { agent: withoutExplicit(await resident.runner.chatAgent(resident.ownerId, command.publicChatId)) }) }, context);
	if (conversation === undefined) throw new CommandRejected("The new conversation cannot be found");
	const first = command.payload.firstInput as Input | null | undefined;
	if (first !== undefined && first !== null) await conversation.submit({ type: "input", content: first, requestId: `${command.commandId}:first` }, context);
};

/** The Harness for a non-home partition, with `root()` removed: calling it would create a second conversation 1. */
function forbidRoot(harness: Harness, partitionId: string): Harness {
	return new Proxy(harness, {
		get(target, property, receiver) {
			if (property === "root") {
				return () => {
					throw new Error(`Harness.root() is never called on partition ${partitionId}: only the home partition holds conversation 1`);
				};
			}
			const value = Reflect.get(target, property, receiver) as unknown;
			return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
		},
	});
}

/**
 * Hosts partitions in this process: claims the partitions that need an owner, keeps each one's Harness running under
 * a fenced lease, applies durable commands and signals, releases partitions that no longer need a process, bounds how
 * many stay resident, and drains for a rolling upgrade.
 */
export class Runner {
	readonly db: Db;
	readonly steward: Steward;
	readonly inbox: PartitionInbox;
	readonly directory: PartitionDirectory;
	readonly operations: ExternalOperations;
	readonly admission: ModelAdmission | undefined;
	readonly commands: Readonly<Record<string, CommandHandler>>;
	readonly longWaitMs: number;
	readonly stallMs: number;
	readonly abortGraceMs: number;
	readonly idleUnloadMs: number;
	readonly assessEveryMs: number;
	readonly maxResident: number;
	/** The one owner this Runner claims partitions for, when it is a per-owner shard; undefined claims any owner. */
	readonly ownerId: string | undefined;
	readonly onCommit: RunnerOptions["onCommit"];
	readonly harnessOptions: RunnerOptions["harnessOptions"];
	readonly homeRoot: RunnerOptions["homeRoot"];
	readonly chatAgent: RunnerOptions["chatAgent"];
	readonly beforeUserMessage: RunnerOptions["beforeUserMessage"];
	readonly entryMedia: RunnerOptions["entryMedia"];
	readonly #resident = new Map<string, ResidentPartition>();
	readonly #options: RunnerOptions;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#listener: pg.Client | undefined;
	#running = false;
	#ticking: Promise<void> | undefined;
	/** Whether the last round claimed a partition, and whether `wake()` arrived while a round was in flight. */
	#claimed = false;
	#wakeRequested = false;
	/** Idle-sleeping (`idleSleep`): no timer is pending; only `wake()` starts another round. */
	#sleeping = false;

	constructor(options: RunnerOptions) {
		this.#options = options;
		this.db = options.db;
		this.steward = new Steward({ holderId: options.steward?.holderId ?? `runner-${process.pid}-${Math.random().toString(36).slice(2, 8)}`, ...options.steward, db: options.db });
		this.inbox = new PartitionInbox(options.db);
		this.directory = new PartitionDirectory(options.db);
		this.operations = new ExternalOperations(options.db);
		this.chatAgent = options.chatAgent;
		this.beforeUserMessage = options.beforeUserMessage;
		this.admission = options.admission === undefined ? undefined : new ModelAdmission(options.admission);
		this.commands = options.commands ?? {};
		this.longWaitMs = options.longWaitMs ?? 60_000;
		this.stallMs = options.stallMs ?? 600_000;
		this.abortGraceMs = options.abortGraceMs ?? 10_000;
		this.idleUnloadMs = options.idleUnloadMs ?? 30_000;
		this.assessEveryMs = Math.max(50, Math.floor((options.pollMs ?? 500) * 2));
		this.maxResident = options.maxResident ?? 64;
		this.ownerId = options.ownerId ?? options.ownerFilter;
		this.onCommit = options.onCommit;
		this.harnessOptions = options.harnessOptions;
		this.homeRoot = options.homeRoot;
		this.entryMedia = options.entryMedia;
	}

	clock(): number {
		return (this.#options.now ?? Date.now)();
	}
	emit(event: RunnerEvent): void {
		this.#options.onEvent?.(event);
	}
	report(error: unknown): void {
		(this.#options.onReport ?? (() => {}))(error);
	}

	get residents(): readonly ResidentPartition[] {
		return [...this.#resident.values()];
	}
	/**
	 * Puts `model` (and `thinkingLevel`, when given) on a resident conversation's agent at once, in its own commit, so the next request of a run already under way reads
	 * them: a fallback that answered is promoted to the chat's model mid-turn (see `refreshAgent`, which does the same before a message). False when no resident of
	 * this Runner holds the conversation, or it already runs on that model and level; a failure to configure is the caller's to absorb, since the chat's saved choice
	 * still takes hold at its next message.
	 */
	async configureAgentModel(ownerId: string, conversationId: number, model: { provider: string; modelId: string }, thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"): Promise<boolean> {
		for (const resident of this.#resident.values()) {
			if (resident.ownerId !== ownerId || !resident.ready) continue;
			const conversation = await resident.harness.conversation(conversationId as ConversationId, resident.context).catch(() => undefined);
			if (conversation === undefined) continue;
			const current = await conversation.agent(resident.context);
			const change = {
				...(current.model?.provider !== model.provider || current.model?.modelId !== model.modelId ? { model } : {}),
				...(thinkingLevel !== undefined && thinkingLevel !== current.thinkingLevel ? { thinkingLevel } : {}),
			};
			if (Object.keys(change).length === 0) return false;
			await conversation.configure(change, resident.context);
			return true;
		}
		return false;
	}

	/** The loaded partition, once it is open; one still opening is not returned. */
	resident(ownerId: string, partitionId: string): ResidentPartition | undefined {
		const resident = this.#resident.get(keyOf(ownerId, partitionId));
		return resident?.ready === true ? resident : undefined;
	}
	/** At the bound, a resident that needs no owner is released at once instead of waiting out `idleUnloadMs`, so waiting partitions get its place. */
	overCapacity(): boolean {
		return this.#resident.size >= this.maxResident;
	}
	forget(resident: ResidentPartition): void {
		if (this.#resident.get(keyOf(resident.ownerId, resident.partitionId)) === resident) this.#resident.delete(keyOf(resident.ownerId, resident.partitionId));
	}

	/** Take a specific partition now (when it is free) and load it. A per-owner Runner never takes another owner's partition. */
	async activate(ownerId: string, partitionId: string): Promise<ResidentPartition | undefined> {
		if (this.ownerId !== undefined && this.ownerId !== ownerId) return undefined;
		const lease = await this.steward.acquire(ownerId, partitionId);
		return lease === undefined ? undefined : this.#load(lease);
	}

	async #load(lease: Lease): Promise<ResidentPartition> {
		const resident = new ResidentPartition(this, lease);
		this.#resident.set(keyOf(lease.ownerId, lease.partitionId), resident);
		try {
			await resident.open();
		} catch (error) {
			this.forget(resident);
			// The lease goes back with its work intact; the next claim retries.
			await this.steward.handOff(lease, "open failed").catch(() => {});
			throw error;
		}
		lease.startHeartbeat();
		this.emit({ type: "activated", ownerId: lease.ownerId, partitionId: lease.partitionId, epoch: lease.epoch });
		return resident;
	}

	/**
	 * Recover from a commit whose outcome is unknown: close the poisoned Session, ask PostgreSQL whether the batch
	 * landed (waiting out or ending the old backend), and reopen on the same lease. Nothing new runs in between.
	 */
	async recover(resident: ResidentPartition, error: AmbiguousCommit): Promise<void> {
		const { lease } = resident;
		await resident.dispose("recovered");
		let outcome: AmbiguousOutcome | undefined;
		while (outcome === undefined && lease.isLocallyValid()) {
			try {
				outcome = await reconcileAmbiguousCommit(this.db, { batchId: error.batchId, backendPid: error.backendPid, ownerId: lease.ownerId, partitionId: lease.partitionId });
			} catch (cause) {
				this.report(cause);
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
		}
		if (outcome === undefined) return;
		this.emit({ type: "reconciled", ownerId: lease.ownerId, partitionId: lease.partitionId, batchId: error.batchId, outcome });
		if (lease.isLocallyValid()) await this.#load(lease);
	}

	/** Start claiming work. */
	async start(): Promise<void> {
		if (this.#running) return;
		await assertDurability(this.db, this.#options.durability ?? "strict");
		this.#running = true;
		if (this.#options.listen !== false) await this.#listen();
		// The first round runs at once even when idle-sleeping, so work persisted before a restart is claimed without waiting for a wake.
		this.#wakeRequested = true;
		this.#schedule();
	}

	/**
	 * Work may be waiting: run a round now. With `idleSleep`, this is what ends the sleep — a sleeping Runner holds
	 * no timer and makes no claim until it is woken. A wake during a round is remembered, so the next round follows
	 * at once instead of sleeping on work that arrived mid-round.
	 */
	wake(): void {
		if (!this.#running) return;
		this.#wakeRequested = true;
		if (this.#ticking) return;
		if (this.#timer) clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#sleeping = false;
		this.#timer = setTimeout(() => void this.tick().finally(() => this.#schedule()), 0);
	}

	/** Whether the Runner is idle-sleeping: no round is in flight and no timer is pending (`idleSleep` only). */
	get sleeping(): boolean {
		return this.#sleeping;
	}

	async #listen(): Promise<void> {
		const client = new pg.Client(this.db.pool.options);
		client.on("error", () => {
			this.#listener = undefined;
		});
		try {
			await client.connect();
			await client.query("LISTEN pim_runtime_wake");
			client.on("notification", () => void this.tick());
			this.#listener = client;
		} catch (error) {
			this.report(error);
			await client.end().catch(() => {});
		}
	}

	#schedule(): void {
		if (!this.#running) return;
		const woken = this.#wakeRequested;
		this.#wakeRequested = false;
		// Idle-sleeping: with nobody resident and nothing claimed, the next round waits for `wake()` — no timer, so
		// no claim query runs while the Runner is quiet. A wake that arrived during the round just finished keeps it
		// going at once, so work written mid-round is not slept on.
		if (this.#options.idleSleep && this.#resident.size === 0 && !this.#claimed && !woken) {
			this.#sleeping = true;
			return;
		}
		this.#claimed = false;
		this.#sleeping = false;
		this.#timer = setTimeout(() => void this.tick().finally(() => this.#schedule()), woken ? 0 : (this.#options.pollMs ?? 500));
	}

	/** One round: claim partitions while there is room, then pump every resident. Rounds never overlap. */
	tick(): Promise<void> {
		this.#ticking ??= this.#tick().finally(() => {
			this.#ticking = undefined;
		});
		return this.#ticking;
	}

	async #tick(): Promise<void> {
		try {
			while (this.#running && !this.steward.draining && this.#resident.size < this.maxResident) {
				const lease = await this.steward.claimNext(this.ownerId === undefined ? {} : { ownerId: this.ownerId });
				if (lease === undefined) break;
				this.#claimed = true;
				try {
					await this.#load(lease);
				} catch (error) {
					this.report(error);
				}
			}
			// Over capacity, quiet residents are released least-recently-used first by their own pump.
			const residents = [...this.#resident.values()].sort((a, b) => a.touchedAt - b.touchedAt);
			await Promise.all(residents.map((resident) => resident.pump()));
		} catch (error) {
			this.report(error);
		}
	}

	/**
	 * Rolling-upgrade drain: stop claiming, let each partition finish or reach a point where it needs no process (within
	 * `deadlineMs`), then release it atomically with a check for newly arrived work. A partition still busy at the
	 * deadline is closed and handed off with its wake intent, so the next Runner takes it at once.
	 */
	async drain(deadlineMs: number): Promise<void> {
		this.steward.beginDrain();
		const deadline = this.clock() + deadlineMs;
		await Promise.all(
			[...this.#resident.values()].map(async (resident) => {
				while (!resident.disposed && this.clock() < deadline) {
					await resident.pump();
					if (!resident.disposed) await new Promise((resolve) => setTimeout(resolve, 20));
				}
				if (resident.disposed) {
					this.emit({ type: "drained", ownerId: resident.ownerId, partitionId: resident.partitionId, handedOff: false });
					return;
				}
				await resident.dispose("drain deadline");
				await this.steward.handOff(resident.lease, "drain");
				this.emit({ type: "drained", ownerId: resident.ownerId, partitionId: resident.partitionId, handedOff: true });
			}),
		);
		await this.stop();
	}

	/** Stop the loops and close every resident Harness without releasing leases (they expire, or a drain already released them). */
	async stop(): Promise<void> {
		this.#running = false;
		this.#sleeping = false;
		if (this.#timer !== undefined) clearTimeout(this.#timer);
		await this.#ticking;
		const listener = this.#listener;
		this.#listener = undefined;
		await listener?.end().catch(() => {});
		await Promise.all([...this.#resident.values()].map(async (resident) => {
			await resident.lease.stopHeartbeat();
			await resident.dispose("stopped");
		}));
	}
}
