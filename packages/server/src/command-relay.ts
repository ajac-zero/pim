/**
 * Gate to runtime. The Gate admits a chat command in one short transaction (`pim_app.accepted_commands` and `command_inbox`) and answers at
 * once. This relay, which runs in the Runner, carries each command into the runtime's own inbox, where a Runner holding the chat's partition
 * delivers it to pi, and tells the application's ledger once pi has taken it (`inbox_accepted` to `runtime_committed`).
 *
 * The application chooses a chat's partition and public id; the runtime allocates pi's numeric ids. So the first command of a chat creates its
 * family partition under the application's partition id and a conversation under its public chat id (`create_conversation`), waits for the runtime to
 * route the chat, and only then sends the real command addressed to the conversation pi made. Every step is idempotent by command id, so a
 * relay that crashes anywhere simply repeats it.
 */
import { OwnerId, PartitionId, PublicChatId } from "@pim/contracts/identity";
import { CommandSubmission } from "@pim/contracts/runtime-seam";
import type { Db } from "@pim/runtime/db";
import { FAMILY_HOLDER, type PartitionDirectory } from "@pim/runtime/directory";
import type { PartitionInbox } from "@pim/runtime/signals";
import type { Pool } from "pg";
import { WakeWait, type WakeBus } from "./wake-bus.ts";

/** A chat's command for a partition whose host is not the PostgreSQL Runner. */
export type ElsewhereCommand = { commandId: string; ownerId: string; partitionId: string; publicChatId: string; piRequestId: string; kind: string; payload: Record<string, unknown> };

/** Thrown by `elsewhere` for a command its host takes later: it stays queued, which is no failure, and a stop admitted after it may pass it. */
export class CommandHeld extends Error {
	override readonly name = "CommandHeld";
}

/** Claims one pass may make: a bound on a queue that keeps growing under it. */
const MAX_PAGES = 50;

type Claimed = { owner_id: string; command_id: string; kind: string; public_chat_id: string; pi_request_id: string; payload: Record<string, unknown>; accepted_at: Date; partition_id: string; provisional_conversation_id: string };

export type RelayDeps = {
	/** A connection as `pim_runtime`: it reaches the application only through the relay functions. */
	pool: Pool;
	db: Db;
	inbox: PartitionInbox;
	directory: PartitionDirectory;
	holder: string;
	/** Hand off only this owner's commands; unset hands off any owner's, as a shared Runner does. A per-owner shard sets it so it never claims another owner's rows. */
	ownerId?: string;
	/** How long a claim holds a row before another relay may take it: the time to hand off and confirm one batch. */
	leaseMs?: number;
	batch?: number;
	onError?: (error: unknown) => void;
	/**
	 * The process's wake bus (`all-in-one`): while it is given, handing a command to the runtime wakes the Runner at
	 * once, and the relay itself sleeps without a timer once nothing is handed or deferred, until a wake says a
	 * command was admitted. Without it the relay polls, as a Runner in a deployment of several processes must.
	 */
	wakeBus?: WakeBus;
	/**
	 * Hands a command of a conversation family kept in its own Durable Object (`FAMILY_HOLDER`) to that object, which stores it before this resolves; it throws to have the
	 * command handed again. Without it such a command stays queued: nothing else may run it.
	 */
	elsewhere?: (command: ElsewhereCommand) => Promise<void>;
};

export class CommandRelay {
	/** Commands handed to the runtime and not yet taken by pi, to confirm without waiting for their claim to lapse. */
	readonly #handed = new Map<string, { ownerId: string; partitionId: string; commandId: string }>();
	readonly #deps: RelayDeps;
	#running = false;
	/** Claimed but not handed over last pass (its conversation is not routed yet): the relay looks again shortly. */
	#deferred = 0;
	/** Commands left queued on the last pass because their host asked for them later. */
	#waiting = 0;
	#wait: WakeWait | undefined;
	#sleepTimer: ReturnType<typeof setTimeout> | undefined;
	#sleepResolve: (() => void) | undefined;

	constructor(deps: RelayDeps) {
		this.#deps = deps;
	}

	/** Claimed commands deferred on the last pass (e.g., waiting for create_conversation to route the chat). */
	get deferred(): number {
		return this.#deferred;
	}

	/** Commands left queued because their host takes them later (`CommandHeld`): the relay has to look again. */
	get waiting(): number {
		return this.#waiting;
	}

	/** Commands handed to the runtime and not yet confirmed committed back to the application ledger. */
	get pendingConfirmations(): number {
		return this.#handed.size;
	}

	/** One pass: confirm what pi has taken, then claim and hand over what is queued. Returns how many commands it handed over. */
	async tick(): Promise<number> {
		await this.#confirm();
		this.#deferred = 0;
		this.#waiting = 0;
		let handed = 0;
		/** Families elsewhere with a command not delivered this pass: what was admitted after it waits its turn. */
		const held = new Set<string>();
		/** Those of them that asked for the command later: a stop does not wait behind it. */
		const paused = new Set<string>();
		/** Commands left for a later pass. Released only once the queue has been looked at, so that a claim never finds them again and what was admitted after them is reached. */
		const left: Claimed[] = [];
		const batch = this.#deps.batch ?? 20;
		try {
			for (let page = 0; page < MAX_PAGES; page++) {
				// A scoped relay claims through the four-argument overload (migration 0731), which never picks another owner's rows; an unscoped one keeps the original three-argument claim.
				const { rows } = this.#deps.ownerId === undefined
					? await this.#deps.pool.query<Claimed>("SELECT * FROM pim_app.relay_claim($1, $2, $3)", [this.#deps.holder, batch, this.#deps.leaseMs ?? 15_000])
					: await this.#deps.pool.query<Claimed>("SELECT * FROM pim_app.relay_claim($1, $2, $3, $4)", [this.#deps.holder, batch, this.#deps.leaseMs ?? 15_000, this.#deps.ownerId]);
				for (const row of rows) {
					// Defence in depth: a scoped relay hands over none of another owner's commands, whatever the claim returned.
					if (this.#deps.ownerId !== undefined && row.owner_id !== this.#deps.ownerId) {
						left.push(row);
						continue;
					}
					try {
						if (held.has(row.partition_id) && !(paused.has(row.partition_id) && row.kind === "abort")) {
							left.push(row);
							this.#deferred++;
						} else if (await this.#hand(row, held, paused.has(row.partition_id))) handed++;
						else {
							left.push(row);
							this.#deferred++;
						}
					} catch (error) {
						left.push(row);
						if (error instanceof CommandHeld) {
							paused.add(row.partition_id);
							this.#waiting++;
						} else {
							this.#deps.onError?.(error);
							// A failed hand is released for a retry: look again shortly rather than sleeping on it.
							this.#deferred++;
						}
					}
				}
				if (rows.length < batch) break;
			}
		} finally {
			for (const row of left) await this.#deps.pool.query("SELECT pim_app.relay_release($1, $2)", [row.owner_id, row.command_id]).catch(() => undefined);
		}
		return handed;
	}

	async #hand(row: Claimed, held: Set<string>, paused: boolean): Promise<boolean> {
		const owner = OwnerId.parse(row.owner_id);
		const partition = PartitionId.parse(row.partition_id);
		const chat = PublicChatId.parse(row.public_chat_id);
		const { directory, inbox, pool } = this.#deps;
		// A chat's partition is made on its first command, as a family; one that already exists (an imported home partition, which holds a person's first chat) is left as it is.
		const known = await this.#deps.db.read<{ holder_id: string | null }>(owner, "SELECT holder_id FROM pim_runtime.partitions WHERE owner_id = $1 AND partition_id = $2", [owner, partition]);
		if (!known.rowCount) await directory.createPartition(owner, { partitionId: partition, kind: "family" });
		else if (known.rows[0]!.holder_id === FAMILY_HOLDER) {
			// Held until this one is delivered, whether it throws or cannot be handed.
			held.add(row.partition_id);
			const delivered = await this.#handElsewhere(row);
			// A stop that passed a paused command leaves what waits behind it waiting.
			if (delivered && !paused) held.delete(row.partition_id);
			return delivered;
		}
		// A fork is made in its family from its parent's conversation, so that is where its command goes; any other command goes to its own chat.
		const route = await directory.routeChat(owner, row.kind === "fork" ? PublicChatId.parse(row.payload.parent) : chat);
		if (!route) {
			// The conversation does not exist yet: ask for it, and look again at the next pass.
			if (row.kind !== "fork") await inbox.enqueueCreateConversation(owner, partition, { commandId: `create:${chat}`, publicChatId: chat, firstInput: null });
			// The runtime was given a conversation to make: it should claim the partition now, not at its next poll.
			this.#deps.wakeBus?.wake("runtime");
			return false;
		}
		const { _fingerprint: _f, _result: _r, ...payload } = row.payload as Record<string, unknown>;
		await inbox.enqueueCommand(
			CommandSubmission.parse({
				commandId: row.command_id,
				ownerId: owner,
				partitionId: route.partitionId,
				conversationId: route.conversationId,
				publicChatId: chat,
				piRequestId: row.pi_request_id,
				kind: row.kind,
				payload,
				submittedAt: row.accepted_at.toISOString(),
			}),
		);
		this.#handed.set(`${owner}\n${row.command_id}`, { ownerId: owner, partitionId: route.partitionId, commandId: row.command_id });
		// Handed over: the Runner should claim the partition at once.
		this.#deps.wakeBus?.wake("runtime");
		return true;
	}

	/** The other host stores the command before it answers, so the ledger is told at once. */
	async #handElsewhere(row: Claimed): Promise<boolean> {
		const { pool, elsewhere } = this.#deps;
		if (!elsewhere) return false;
		const { _fingerprint: _f, _result: _r, ...payload } = row.payload;
		await elsewhere({ commandId: row.command_id, ownerId: row.owner_id, partitionId: row.partition_id, publicChatId: row.public_chat_id, piRequestId: row.pi_request_id, kind: row.kind, payload });
		await pool.query("SELECT pim_app.relay_committed($1, $2)", [row.owner_id, row.command_id]);
		return true;
	}

	/** A command is committed once the runtime's inbox row is done, which a Runner marks only after pi durably admitted it. */
	async #confirm(): Promise<void> {
		for (const [key, h] of [...this.#handed]) {
			const done = await this.#deps.db.read<{ done_at: Date | null }>(h.ownerId, "SELECT done_at FROM pim_runtime.command_inbox WHERE owner_id = $1 AND partition_id = $2 AND command_id = $3", [h.ownerId, h.partitionId, h.commandId]);
			if (done.rows[0]?.done_at) {
				await this.#deps.pool.query("SELECT pim_app.relay_committed($1, $2)", [h.ownerId, h.commandId]);
				this.#handed.delete(key);
			}
		}
	}

	start(pollMs = 100): void {
		if (this.#running) return;
		this.#running = true;
		if (this.#deps.wakeBus) this.#wait = new WakeWait(this.#deps.wakeBus, "commands");
		void this.#loop(pollMs);
	}

	/**
	 * The relay loop. Without a wake bus it polls as before. With one, it keeps its cadence only while handed work
	 * is unconfirmed or a claimed command waits for its conversation to be routed; once neither is true it holds no
	 * timer and claims nothing until a wake says a command was admitted — the first pass runs at once, so commands
	 * queued before a restart are handed over without waiting.
	 */
	async #loop(pollMs: number): Promise<void> {
		while (this.#running) {
			let busy = 0;
			try {
				busy = await this.tick();
			} catch (error) {
				this.#deps.onError?.(error);
				// A failed pass is retried at the cadence, not slept on: nothing was learned about the queue.
				this.#deferred++;
			}
			if (!this.#running) return;
			if (!this.#wait) {
				await this.#sleep(busy > 0 ? 0 : pollMs);
				continue;
			}
			if (busy > 0) {
				await this.#sleep(0);
				continue;
			}
			if (this.#handed.size > 0 || this.#deferred > 0 || this.#waiting > 0) {
				await this.#sleep(pollMs);
				continue;
			}
			await this.#wait.wait();
		}
	}

	#sleep(ms: number): Promise<void> {
		return new Promise<void>((resolve) => {
			this.#sleepResolve = () => {
				this.#sleepResolve = undefined;
				resolve();
			};
			this.#sleepTimer = setTimeout(() => {
				this.#sleepTimer = undefined;
				this.#sleepResolve?.();
			}, ms);
			this.#sleepTimer.unref?.();
		});
	}

	stop(): void {
		this.#running = false;
		if (this.#sleepTimer) clearTimeout(this.#sleepTimer);
		this.#sleepTimer = undefined;
		this.#sleepResolve?.();
		this.#wait?.dispose();
		this.#wait = undefined;
	}
}
