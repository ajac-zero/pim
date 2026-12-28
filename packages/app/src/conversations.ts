import { createHash, randomUUID } from "node:crypto";
import { Authorizer } from "./authz.ts";
import type { Db, Tx } from "./db.ts";
import { normalizeTags } from "@pim/shared/tags";
import { BadRequestError, ConflictError, NotFoundError } from "./errors.ts";
import { CommandSubmission, type CommandKind } from "@pim/contracts/runtime-seam";
import type { Quota } from "./quota.ts";
import { effectivePrincipal, OwnerId, type Principal } from "@pim/contracts/identity";
import { isThinkingLevel, THINKING_LEVELS } from "@pim/shared/thinking";

/**
 * What a client can submit: the runtime's commands, and two application operations that only change metadata here: `unarchive`, which takes a chat out of Done (the ledger's name for it
 * is older than Done, and the previous release writes it), and `delegate`.
 */
export type AdmitKind = CommandKind | "unarchive" | "delegate";
/** Records where a new family is kept, in the transaction that makes its first chat. */
export type PlaceChat = (tx: Tx, ownerId: string, partitionId: string) => Promise<void>;
const RUNTIME_KINDS = new Set<string>(["user_message", "approval_decision", "task_wake", "trigger_fire", "coding_wake", "compaction_handoff", "abort", "fork", "queue_change", "retry_from", "compact"]);
export type Admission = { commandId: string; piRequestId: string; duplicate: boolean; state: "inbox_accepted" | "runtime_committed" | "rejected"; chatId: string | null; result?: Record<string, unknown> };

const uuidFrom = (seed: string): string => {
	const h = createHash("sha256").update(seed).digest("hex");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
export const requestId = (ownerId: string, commandId: string) => `pimreq_${createHash("sha256").update(`${ownerId}\n${commandId}`).digest("hex").slice(0, 32)}`;

/** How long a chat can be idle before it is listed under Done by age. */
const DONE_AFTER_MS = 14 * 86_400_000;
/** The commands that wake a chat's agent without being the person's message: a Done chat they reach is reopened. */
const WAKES = new Set<string>(["trigger_fire", "task_wake", "approval_decision", "coding_wake"]);

const TASK_NEXT: Record<string, string[]> = {
	working: ["auth-required", "completed", "failed", "canceled"],
	"auth-required": ["working", "completed", "failed", "canceled"],
	completed: [],
	failed: [],
	canceled: [],
};

/**
 * Conversations and the command ledger. Everything here is a short PostgreSQL transaction: accepting a command never waits on the Runner,
 * a model, a harness, a computer or NATS. The Runner works the inbox later and calls `markCommitted`.
 */
export class Conversations {
	readonly authz: Authorizer;
	/** Per-space limits, when the deployment's application has them: a refused chat or run is not made. */
	quota: Quota | undefined;
	/**
	 * Where a new chat's family is kept, decided in the transaction that makes the chat, so the two exist together. Unset, the runtime's
	 * PostgreSQL partition is made at the chat's first command. A fork stays where its parent is.
	 */
	place: PlaceChat | undefined;
	constructor(private readonly db: Db) {
		this.authz = new Authorizer(db);
	}

	/** A new chat starts a new family (partition) with the next id of the tenant-wide sequence. */
	async create(p: Principal, input: { tags?: unknown; agentId?: string; title?: string; kind?: "normal" | "task" | "trigger" | "review" | "visit"; id?: string }): Promise<string> {
		await this.authz.enforce(p, "api:write");
		let tags: string[] | undefined;
		if (input.tags !== undefined) {
			try {
				tags = normalizeTags(input.tags);
			} catch (err) {
				throw new BadRequestError((err as Error).message);
			}
		}
		return this.db.owner(p.ownerId, async (tx) => {
			if (!input.kind || input.kind === "normal") await this.quota?.admitNew(tx, p.ownerId, "sessions");
			const id = await createChat(tx, p.ownerId, input, undefined, this.place);
			if (tags && tags.length > 0) await tx.query("UPDATE pim_app.conversations SET tags = $2::text[] WHERE public_chat_id = $1", [id, tags]);
			return id;
		});
	}

	/** Sets the full list of normalized tags on a chat. */
	async setTags(p: Principal, chatId: string, rawTags: unknown): Promise<string[]> {
		await this.authz.enforce(p, "api:write");
		let tags: string[];
		try {
			tags = normalizeTags(rawTags);
		} catch (err) {
			throw new BadRequestError((err as Error).message);
		}
		await this.db.owner(p.ownerId, async (tx) => {
			const updated = await tx.query(
				`UPDATE pim_app.conversations
				 SET tags = $2::text[],
				     updated_at = CASE WHEN cardinality($2::text[]) = 0 AND cardinality(tags) > 0 AND archived_at IS NULL THEN now() ELSE updated_at END
				 WHERE public_chat_id = $1 AND deleted_at IS NULL
				 RETURNING public_chat_id`,
				[chatId, tags],
			);
			if (!updated.rows[0]) throw new NotFoundError("No such chat");
		});
		return tags;
	}

	/**
	 * Accepts a command. A duplicate commandId commits once and answers with the first acceptance (a changed payload under the same id is a conflict).
	 * Cheap metadata the command implies (fork, reopening a Done chat, delegation) is applied in the same transaction.
	 */
	async admit(p: Principal, input: { commandId: string; kind: AdmitKind; chatId?: string; payload?: Record<string, unknown> }): Promise<Admission> {
		await this.authz.enforce(p, input.kind === "approval_decision" ? "approval:decide" : "api:write");
		if (!input.commandId || input.commandId.length > 128) throw new BadRequestError("commandId is required");
		// A fork is made by the runtime, from the entry `at` of the chat it leaves, so the relay needs to know which chat that is.
		if (input.kind === "fork" && !/^\d+$/.test(String(input.payload?.at))) throw new BadRequestError("A fork names the entry of the chat it leaves at");
		const payload = input.kind === "fork" ? { ...input.payload, parent: input.chatId } : (input.payload ?? {});
		return this.db.owner(p.ownerId, async (tx) => {
			const piRequestId = requestId(p.ownerId, input.commandId);
			const fingerprint = createHash("sha256").update(JSON.stringify([input.kind, input.chatId ?? null, payload])).digest("hex");
			const inserted = await tx.query(
				`INSERT INTO pim_app.accepted_commands (owner_id, command_id, kind, public_chat_id, pi_request_id, payload)
				 VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (owner_id, command_id) DO NOTHING RETURNING command_id`,
				[p.ownerId, input.commandId, input.kind, null, piRequestId, JSON.stringify({ ...payload, _fingerprint: fingerprint })],
			);
			if (!inserted.rowCount) {
				const { rows } = await tx.query("SELECT state, public_chat_id, payload FROM pim_app.accepted_commands WHERE command_id = $1", [input.commandId]);
				if (rows[0].payload._fingerprint !== fingerprint) throw new ConflictError("That commandId was already used for a different command", "command_id_reused");
				return { commandId: input.commandId, piRequestId, duplicate: true, state: rows[0].state, chatId: rows[0].public_chat_id, result: rows[0].payload._result };
			}
			// A message or a firing trigger starts a run: it counts against the day, and a space that has used its day's allowance is refused.
			if (input.kind === "user_message" || input.kind === "trigger_fire" || input.kind === "retry_from") await this.quota?.admitRun(tx, p.ownerId);
			let chatId = input.chatId ?? null;
			let result: Record<string, unknown> | undefined;
			if (chatId) await requireChat(tx, chatId);
			// Whatever wakes a Done chat brings it back to the list, as the person's own message does (`resume`), in the same transaction that accepts the command.
			if (chatId && WAKES.has(input.kind)) await reopen(tx, chatId);
			if (input.kind === "fork") {
				chatId = await createFork(tx, p.ownerId, chatId!, uuidFrom(`${p.ownerId}\nfork\n${input.commandId}`), payload.title as string | undefined);
				result = { forkedChatId: chatId };
			} else if (input.kind === "abort") {
				// What the agent waited on from the person is withdrawn with the run: no request is left that nothing can wake.
				await denyWaiting(tx, p.ownerId, chatId!, "Its chat was stopped.");
			} else if (input.kind === "unarchive") {
				await resume(tx, chatId!);
				// Listed again by hand: it is not listed under Done again by age for two weeks.
				await tx.query("UPDATE pim_app.conversations SET updated_at = now() WHERE public_chat_id = $1", [chatId]);
			} else if ((input.kind === "user_message" || input.kind === "retry_from") && chatId) {
				await resume(tx, chatId);
			} else if (input.kind === "trigger_fire" && chatId) {
				// A trigger waking the chat of a finished task puts the task back to work, so that its answer reaches the agent that asked, as v1's did.
				await tx.query(
					`UPDATE pim_app.tasks SET status = 'working', result = NULL, wake_request = $2, said = '[]', delivered = 0, waits = false, updated_at = now()
					 WHERE task_id = (SELECT task_id FROM pim_app.tasks WHERE task_chat = $1 AND status IN ('completed', 'failed', 'canceled') ORDER BY created_at DESC LIMIT 1)
					   AND NOT EXISTS (SELECT 1 FROM pim_app.tasks WHERE task_chat = $1 AND status IN ('working', 'auth-required'))`,
					[chatId, piRequestId],
				);
			} else if (input.kind === "delegate") {
				result = await delegateTasks(tx, p, chatId!, input.commandId, payload, this.place);
				chatId = result.taskChatId as string;
			}
			await tx.query("UPDATE pim_app.accepted_commands SET public_chat_id = $2, payload = payload || $3::jsonb WHERE command_id = $1", [input.commandId, chatId, JSON.stringify(result ? { _result: result } : {})]);
			if (RUNTIME_KINDS.has(input.kind)) {
				if (!chatId) throw new BadRequestError(`A ${input.kind} command needs a chat`);
				await tx.query("INSERT INTO pim_app.command_inbox (owner_id, command_id, partition_id) VALUES ($1, $2, (SELECT partition_id FROM pim_app.conversations WHERE public_chat_id = $3))", [p.ownerId, input.commandId, chatId]);
			}
			return { commandId: input.commandId, piRequestId, duplicate: false, state: "inbox_accepted", chatId, result };
		});
	}

	/** Commands for a chat, newest last, with what the runtime has committed told apart from what is only accepted into the inbox. Bounded. */
	async pending(ownerId: string, chatId: string, limit = 50): Promise<{ commandId: string; kind: string; state: string; inboxAccepted: boolean; runtimeCommitted: boolean; piRequestId: string }[]> {
		return this.db.owner(ownerId, async (tx) => {
			const { rows } = await tx.query("SELECT command_id, kind, state, pi_request_id FROM pim_app.accepted_commands WHERE public_chat_id = $1 ORDER BY accepted_at DESC, command_id LIMIT $2", [chatId, Math.min(limit, 200)]);
			return rows.reverse().map((r) => ({ commandId: r.command_id, kind: r.kind, state: r.state, piRequestId: r.pi_request_id, inboxAccepted: r.state === "inbox_accepted", runtimeCommitted: r.state === "runtime_committed" }));
		});
	}

	/**
	 * The Runner claims due inbox rows without blocking other claimers; a claim that is not committed returns after `leaseMs`.
	 * Each is the runtime's `CommandSubmission`, with the stable `piRequestId`.
	 */
	async claim(ownerId: string, runner: string, limit = 10, leaseMs = 30_000): Promise<CommandSubmission[]> {
		return this.db.owner(ownerId, async (tx) => {
			const { rows } = await tx.query(
				`WITH picked AS (
				   UPDATE pim_app.command_inbox SET claimed_by = $1, claimed_until = now() + ($3 || ' milliseconds')::interval
				   WHERE seq IN (SELECT seq FROM pim_app.command_inbox WHERE available_at <= now() AND (claimed_until IS NULL OR claimed_until < now()) ORDER BY seq LIMIT $2 FOR UPDATE SKIP LOCKED)
				   RETURNING seq, command_id)
				 SELECT c.command_id, c.kind, c.pi_request_id, c.payload, c.accepted_at, v.partition_id, v.conversation_id, v.public_chat_id, p.seq
				 FROM picked p JOIN pim_app.accepted_commands c ON c.command_id = p.command_id
				 JOIN pim_app.conversations v ON v.public_chat_id = c.public_chat_id ORDER BY p.seq`,
				[runner, limit, String(leaseMs)],
			);
			return rows.map((r) => {
				const { _fingerprint, _result, ...payload } = r.payload;
				return CommandSubmission.parse({
					commandId: r.command_id, ownerId, partitionId: r.partition_id, conversationId: Number(r.conversation_id), publicChatId: r.public_chat_id,
					piRequestId: r.pi_request_id, kind: r.kind, payload, submittedAt: r.accepted_at.toISOString(),
				});
			});
		});
	}

	async markCommitted(ownerId: string, commandId: string): Promise<void> {
		await this.db.owner(ownerId, async (tx) => {
			await tx.query("UPDATE pim_app.accepted_commands SET state = 'runtime_committed', committed_at = now() WHERE command_id = $1 AND state = 'inbox_accepted'", [commandId]);
			await tx.query("DELETE FROM pim_app.command_inbox WHERE command_id = $1", [commandId]);
		});
	}

	/**
	 * `GET /api/sessions`: most recently active first, with what the sidebar shows. `startedBy` names the chat and task that started a chat made for a task. `done` chooses the chats that are Done
	 * (marked so, or idle for two weeks) or those that are not. A chat is Done in `archived_at`, which the previous release reads as archived: the column keeps its name until a later release can drop the old one.
	 */
	async list(ownerId: string, opts: { done?: boolean; limit?: number } = {}) {
		return this.db.owner(ownerId, async (tx) => {
			// A chat that has been idle for two weeks is listed as Done, as it was archived in v1, unless it is at work or has a reply not yet read; its next activity lists it again.
			const { rows } = await tx.query(
				`SELECT * FROM (SELECT l.*, row_number() OVER (PARTITION BY (cardinality(l.tags) = 0) ORDER BY l.updated_at DESC) AS recent_rank FROM (
				   SELECT c.public_chat_id, c.tags, c.title, c.kind, c.created_at, c.updated_at, c.response_at, c.read_at, c.archived_at, c.continued_from, c.agent_id, c.ephemeral_agent->>'name' AS temporary_agent,
				          t.task_id, t.status AS task_status, t.started_by,
				          (SELECT count(*)::int FROM pim_app.command_inbox i JOIN pim_app.accepted_commands a ON a.command_id = i.command_id AND a.owner_id = i.owner_id WHERE a.public_chat_id = c.public_chat_id) AS queued
				   FROM pim_app.conversations c LEFT JOIN pim_app.tasks t ON t.task_chat = c.public_chat_id
				   WHERE c.deleted_at IS NULL) l
				 WHERE (l.archived_at IS NOT NULL OR (cardinality(l.tags) = 0 AND l.queued = 0 AND l.updated_at < now() - interval '14 days' AND NOT (l.response_at IS NOT NULL AND (l.read_at IS NULL OR l.read_at < l.response_at)))) = $1
				  ) ranked WHERE cardinality(ranked.tags) > 0 OR ranked.recent_rank <= $2 ORDER BY ranked.updated_at DESC`,
				[opts.done ?? false, Math.min(opts.limit ?? 100, 200)],
			);
			return rows.map((r) => {
				const tags = (r.tags as string[] | null) ?? [];
				const done = r.archived_at !== null || (tags.length === 0 && r.queued === 0 && r.updated_at < new Date(Date.now() - DONE_AFTER_MS) && !(r.response_at !== null && (r.read_at === null || r.read_at < r.response_at)));
				return {
					id: r.public_chat_id as string, tags, title: r.title as string | null, kind: r.kind as string, createdAt: r.created_at as Date, updatedAt: r.updated_at as Date, responseAt: r.response_at as Date | null,
					unread: r.response_at !== null && (r.read_at === null || r.read_at < r.response_at), done, archived: done, busy: r.queued > 0,
					agent: r.agent_id as string | null, temporaryAgent: r.temporary_agent as string | null, continuedFrom: r.continued_from as string | null,
					startedBy: r.task_id ? { session: r.started_by as string, task: r.task_id as string, state: r.task_status as string } : null,
				};
			});
		});
	}

	/**
	 * The latest delivered reply of a chat, which the Runner reports; it is what "unread" is measured against. A reply to a chat that is Done at that moment is stored and shown as it is, but
	 * marks nothing: the chat counts as read, and the notifier announces nothing for a chat that is Done (`announceReplies`).
	 */
	async markResponse(ownerId: string, chatId: string, at = new Date()): Promise<void> {
		await this.db.owner(ownerId, (tx) =>
			tx.query(
				`UPDATE pim_app.conversations SET response_at = $2, updated_at = greatest(updated_at, $2),
				        read_at = CASE WHEN archived_at IS NULL THEN read_at ELSE greatest(coalesce(read_at, $2), $2) END
				 WHERE public_chat_id = $1`,
				[chatId, at],
			),
		);
	}

	/**
	 * The person has read the chat. With `through`, the reply (its `responseAt`, in ms) they read, only that far is read, so a slow acknowledgement of an earlier reply never hides a newer one
	 * that came meanwhile (v1's `readSession`); without it, everything is.
	 */
	async markRead(p: Principal, chatId: string, at = new Date(), through?: number): Promise<void> {
		await this.authz.enforce(p, "api:write");
		await this.db.owner(p.ownerId, async (tx) => {
			await requireChat(tx, chatId);
			if (through === undefined) await tx.query("UPDATE pim_app.conversations SET read_at = $2 WHERE public_chat_id = $1", [chatId, at]);
			else await tx.query("UPDATE pim_app.conversations SET read_at = greatest(coalesce(read_at, 'epoch'), least(coalesce(response_at, 'epoch'), to_timestamp($2::double precision / 1000))) WHERE public_chat_id = $1", [chatId, through]);
		});
	}

	/**
	 * Marks a chat Done, by the person or by the agent it runs in (`mark_done`, `pim done`): it leaves the list until its next activity, and what it would mark for the person is cleared: an unread reply
	 * is read, and the notifier leaves a Done chat alone, announcing nothing for it and reading what it announced on the bell before. Its text stays as it is, and a person finds it by search and under Done.
	 * The chat is stored Done in `archived_at`, which the previous release reads as archived, so a rollback keeps what is Done as it was. The temporary agents it started leave with it: the ones
	 * still at work are canceled, and all their chats are deleted (`retireTemporaryChats`).
	 */
	async markDone(p: Principal, chatId: string): Promise<void> {
		await this.authz.enforce(p, "api:write");
		await this.db.owner(p.ownerId, async (tx) => {
			await requireChat(tx, chatId);
			await tx.query(
				`UPDATE pim_app.conversations SET archived_at = coalesce(archived_at, now()),
				        read_at = CASE WHEN response_at IS NULL THEN read_at ELSE greatest(coalesce(read_at, response_at), response_at) END
				 WHERE public_chat_id = $1`,
				[chatId],
			);
			await retireTemporaryChats(tx, p.ownerId, chatId, "Its chat was marked Done.");
		});
	}

	/** Takes a chat out of Done because something woke it without going through `admit`, such as a coding thread's wake, which is put in the runtime's inbox directly. */
	async reopen(ownerId: string, chatId: string): Promise<void> {
		await this.db.owner(ownerId, (tx) => reopen(tx, chatId));
	}

	async get(ownerId: string, chatId: string) {
		return this.db.owner(ownerId, async (tx) => {
			const { rows } = await tx.query("SELECT * FROM pim_app.conversations WHERE public_chat_id = $1 AND deleted_at IS NULL", [chatId]);
			if (!rows[0]) throw new NotFoundError("No such chat");
			const r = rows[0];
			return { id: r.public_chat_id as string, partitionId: r.partition_id as string, conversationId: Number(r.conversation_id), kind: r.kind as string, tags: (r.tags as string[] | null) ?? [], forkedFrom: r.forked_from as string | null, continuedFrom: r.continued_from as string | null, continuedTo: r.continued_to as string | null, done: r.archived_at !== null, archived: r.archived_at !== null };
		});
	}

	/**
	 * Post-idle compaction handoff: the summary becomes a new chat in a new family that continues `chatId`, and the old chat is Done.
	 * Resuming the old chat (a message or reopening it) detaches the pair, see `resume`.
	 */
	async handoff(p: Principal, chatId: string, summary: string): Promise<string> {
		await this.authz.enforce(p, "api:write");
		return this.db.owner(p.ownerId, async (tx) => {
			const from = await requireChat(tx, chatId);
			if (from.continued_to) return from.continued_to as string;
			const id = await createChat(tx, p.ownerId, { agentId: from.agent_id, ...(from.ephemeral_agent ? { ephemeralAgent: from.ephemeral_agent, kind: "task" } : {}), title: from.title, summary, summaryOf: chatId, continuedFrom: chatId }, undefined, this.place);
			await tx.query("UPDATE pim_app.conversations SET tags = $2::text[] WHERE public_chat_id = $1", [id, from.tags ?? []]);
			await tx.query("UPDATE pim_app.conversations SET continued_to = $2, archived_at = coalesce(archived_at, now()) WHERE public_chat_id = $1", [chatId, id]);
			// The Runner carries the summary into the new chat's first turn.
			const commandId = `handoff:${chatId}`;
			await tx.query("INSERT INTO pim_app.accepted_commands (owner_id, command_id, kind, public_chat_id, pi_request_id, payload) VALUES ($1,$2,'compaction_handoff',$3,$4,$5) ON CONFLICT DO NOTHING", [p.ownerId, commandId, id, requestId(p.ownerId, commandId), JSON.stringify({ summary, continuedFrom: chatId })]);
			await tx.query("INSERT INTO pim_app.command_inbox (owner_id, command_id, partition_id) VALUES ($1,$2,(SELECT partition_id FROM pim_app.conversations WHERE public_chat_id = $3)) ON CONFLICT DO NOTHING", [p.ownerId, commandId, id]);
			return id;
		});
	}

	// ---- delegation tasks ----

	/**
	 * Moves a task along working | auth-required | completed | failed | canceled and delivers one "[Task update]" per state to the starting chat, however often it is called.
	 * Canceling a task also stops its chat: the turn it is running is aborted and what it waits on from the person is denied.
	 */
	async updateTask(p: Principal, taskId: string, status: string, result?: string): Promise<{ delivered: boolean }> {
		await this.authz.enforce(p, "api:write");
		return this.db.owner(p.ownerId, (tx) => moveTask(tx, p.ownerId, taskId, status, result));
	}

	/**
	 * Deletes a chat and withdraws what hangs on it, so nothing keeps working in a chat the person can no longer see: its turn is aborted and what it waits on from the person is
	 * denied; the tasks it handed out, and the tasks those handed out, are canceled and their chats stopped; if it is a task's chat, that task is canceled
	 * and its requester hears so; messages not yet read are dropped; and the triggers and watches that deliver to it end with it, while those that start new chats go on.
	 */
	async remove(p: Principal, chatId: string): Promise<{ deletedTriggers: string[] }> {
		await this.authz.enforce(p, "api:write");
		return this.db.owner(p.ownerId, async (tx) => {
			await requireChat(tx, chatId);
			await tx.query("DELETE FROM pim_app.command_inbox i USING pim_app.accepted_commands c WHERE c.owner_id = i.owner_id AND c.command_id = i.command_id AND c.public_chat_id = $1 AND c.state = 'inbox_accepted' AND c.kind <> 'abort'", [chatId]);
			await tx.query("UPDATE pim_app.accepted_commands SET state = 'rejected' WHERE public_chat_id = $1 AND state = 'inbox_accepted' AND kind <> 'abort' AND command_id NOT IN (SELECT command_id FROM pim_app.command_inbox)", [chatId]);
			// A task's chat is canceled before its run is stopped, so that the run ending does not fail the task first: its requester hears it was canceled.
			const own = (await tx.query("SELECT task_id FROM pim_app.tasks WHERE task_chat = $1 AND status IN ('working', 'auth-required')", [chatId])).rows[0];
			if (own) await moveTask(tx, p.ownerId, own.task_id, "canceled", "The person deleted its chat.");
			const handed = await tx.query(
				`WITH RECURSIVE handed(task_id, task_chat, status) AS (
				   SELECT task_id, task_chat, status FROM pim_app.tasks WHERE started_by = $1
				   UNION SELECT t.task_id, t.task_chat, t.status FROM pim_app.tasks t JOIN handed h ON t.started_by = h.task_chat)
				 SELECT task_id, task_chat, status FROM handed`,
				[chatId],
			);
			for (const t of handed.rows) {
				if (t.status === "working" || t.status === "auth-required") await tx.query("UPDATE pim_app.tasks SET status = 'canceled', result = 'Its chat was deleted.', updated_at = now() WHERE task_id = $1", [t.task_id]);
				if (t.task_chat && (t.status === "working" || t.status === "auth-required")) await stopChat(tx, p.ownerId, t.task_chat, `abort:task:${t.task_id}`, "Its chat was deleted.");
			}
			if (handed.rows.length > 0) await retireTemporaryChats(tx, p.ownerId, chatId, "Its chat was deleted.");
			await denyWaiting(tx, p.ownerId, chatId, "Its chat was deleted.");
			await enqueue(tx, p.ownerId, `abort:delete:${chatId}`, "abort", chatId, {});
			const gone = (await tx.query("SELECT id FROM pim_app.triggers WHERE lifecycle <> 'deleted' AND spec->'destination'->>'type' = 'existing_chat' AND spec->'destination'->>'chatId' = $1::text", [chatId])).rows.map((r) => r.id as string);
			if (gone.length) {
				await tx.query("DELETE FROM pim_app.trigger_runs WHERE trigger_id = ANY($1::text[])", [gone]);
				await tx.query("DELETE FROM pim_app.trigger_computer_grants WHERE trigger_id = ANY($1::text[])", [gone]);
				await tx.query("UPDATE pim_app.triggers SET lifecycle = 'deleted', enabled = false, updated_at = now() WHERE id = ANY($1::text[])", [gone]);
			}
			await tx.query("UPDATE pim_app.conversations SET deleted_at = now() WHERE public_chat_id = $1 AND deleted_at IS NULL", [chatId]);
			return { deletedTriggers: gone };
		});
	}

	/**
	 * Ends a task whose agent's run has settled, and tells whoever asked: with the agent's `answer` (the text of its final answer in the task's chat; the caller words a run that finished with
	 * nothing to say), or, given a `failure`, why it did not finish. A task from before agents answered in plain text has no answer, and is told what the agent sent while working on it, which
	 * was kept in `said`. Nothing if it was ended already (canceled, say).
	 */
	async settleTask(ownerId: string, taskId: string, failure?: string, answer?: string): Promise<void> {
		await this.db.owner(ownerId, async (tx) => {
			const task = (await tx.query("SELECT status, said FROM pim_app.tasks WHERE task_id = $1 FOR UPDATE", [taskId])).rows[0];
			if (!task || (task.status !== "working" && task.status !== "auth-required")) return;
			const said = (task.said as { text: string }[]).map((s) => s.text.trim()).filter(Boolean).join("\n\n");
			if (failure !== undefined) await moveTask(tx, ownerId, taskId, "failed", `It didn't finish: ${failure}.`.slice(0, 2000));
			else await moveTask(tx, ownerId, taskId, "completed", (answer?.trim() || said || "(It gave no answer.)").slice(0, 20_000));
		});
	}

	/** The tasks one `delegate` call handed out, with who did each: what a call that waits returns once they are all done. */
	async batch(ownerId: string, batch: string): Promise<{ id: string; status: string; result: string | null; by: string }[]> {
		return this.db.owner(ownerId, async (tx) => (await tx.query(
			"SELECT t.task_id, t.status, t.result, coalesce(a.name, c.ephemeral_agent->>'name', 'An agent') AS by FROM pim_app.tasks t LEFT JOIN pim_app.agents a ON a.owner_id = t.owner_id AND a.id = t.agent_id LEFT JOIN pim_app.conversations c ON c.owner_id = t.owner_id AND c.public_chat_id = t.task_chat WHERE t.batch = $1 ORDER BY t.position",
			[batch],
		)).rows.map((r) => ({ id: r.task_id as string, status: r.status as string, result: r.result as string | null, by: r.by as string })));
	}

	/** A call that waited has returned the answers of its tasks: they are told, and it no longer waits. */
	async answered(ownerId: string, batch: string): Promise<void> {
		await this.db.owner(ownerId, (tx) => tx.query("UPDATE pim_app.tasks SET delivered = 1, waits = false WHERE batch = $1 AND status IN ('completed', 'failed', 'canceled')", [batch]));
	}

	/** The call that waited for a batch cannot be woken, as when its chat was stopped: its answers go to its chat as an update instead. */
	async stopWaiting(ownerId: string, batch: string): Promise<void> {
		await this.db.owner(ownerId, async (tx) => {
			await tx.query("UPDATE pim_app.tasks SET waits = false WHERE batch = $1", [batch]);
			await deliverBatch(tx, ownerId, batch);
		});
	}

	/**
	 * mark_task_chats_done: the chats of finished tasks leave the list; returns how many. A permanent agent's chat is marked Done, as a person marks one; a temporary agent's chat is deleted, since
	 * the temporary agent is not kept (its task can no longer be continued).
	 *
	 * Scoped to the requesting chat when one is given (the `mark_task_chats_done` tool passes its own chat): only tasks that chat handed out are cleaned, never another chat's. Without a scope the
	 * historical owner-wide behaviour is kept for existing callers. Either way a chat that has a task still working or waiting for the person is left alone, however many finished tasks it also holds:
	 * a continued chat is active again, and an old finished task in it must not retire it from under the follow-up.
	 */
	async markTaskChatsDone(p: Principal, fromChat?: string): Promise<number> {
		await this.authz.enforce(p, "api:write");
		return this.db.owner(p.ownerId, async (tx) => {
			// Lock the candidate chats first, in a fixed order: a follow-up being admitted to one of them (which locks its chat the same way, in delegateTasks) either commits before this and is seen by the updates below, or waits and then sees the chat as this left it. Unlocked, the updates' snapshot could miss a just-committed follow-up and retire its chat.
			await tx.query(
				`SELECT c.public_chat_id FROM pim_app.conversations c, pim_app.tasks t
				 WHERE t.task_chat = c.public_chat_id AND t.status IN ('completed', 'failed', 'canceled')
				   AND ($1::uuid IS NULL OR t.started_by = $1)
				 ORDER BY c.public_chat_id FOR UPDATE OF c`,
				[fromChat ?? null],
			);
			const temporary = await tx.query(
				`UPDATE pim_app.conversations c SET deleted_at = now(), archived_at = coalesce(c.archived_at, now()) FROM pim_app.tasks t
				 WHERE t.task_chat = c.public_chat_id AND t.status IN ('completed', 'failed', 'canceled') AND c.ephemeral_agent IS NOT NULL AND c.deleted_at IS NULL
				   AND ($1::uuid IS NULL OR t.started_by = $1)
				   AND NOT EXISTS (SELECT 1 FROM pim_app.tasks active WHERE active.task_chat = c.public_chat_id AND active.status IN ('working', 'auth-required'))`,
				[fromChat],
			);
			const permanent = await tx.query(
				`UPDATE pim_app.conversations c SET archived_at = now() FROM pim_app.tasks t
				 WHERE t.task_chat = c.public_chat_id AND t.status IN ('completed', 'failed', 'canceled') AND c.ephemeral_agent IS NULL AND c.archived_at IS NULL
				   AND ($1::uuid IS NULL OR t.started_by = $1)
				   AND NOT EXISTS (SELECT 1 FROM pim_app.tasks active WHERE active.task_chat = c.public_chat_id AND active.status IN ('working', 'auth-required'))`,
				[fromChat],
			);
			return (temporary.rowCount ?? 0) + (permanent.rowCount ?? 0);
		});
	}

	/** The principal a delegated task runs as. The Authorizer decides on its origin, the principal that asked, so delegation never adds privilege. */
	async taskPrincipal(ownerId: string, taskId: string): Promise<Principal> {
		const { origin } = await this.task(ownerId, taskId);
		return { kind: "delegated", ownerId: OwnerId.parse(ownerId), delegateId: taskId, originPrincipal: origin };
	}

	async task(ownerId: string, taskId: string) {
		return this.db.owner(ownerId, async (tx) => {
			const { rows } = await tx.query("SELECT * FROM pim_app.tasks WHERE task_id = $1", [taskId]);
			if (!rows[0]) throw new NotFoundError("No such task");
			return { taskId: rows[0].task_id as string, status: rows[0].status as string, startedBy: rows[0].started_by as string, taskChat: rows[0].task_chat as string, origin: rows[0].origin_principal as Principal };
		});
	}
}

export async function requireChat(tx: Tx, chatId: string) {
	const { rows } = await tx.query("SELECT * FROM pim_app.conversations WHERE public_chat_id = $1 AND deleted_at IS NULL", [chatId]);
	if (!rows[0]) throw new NotFoundError("No such chat");
	return rows[0];
}

type NewChat = { agentId?: string | null; ephemeralAgent?: TemporaryAgent; title?: string | null; kind?: string; summary?: string; summaryOf?: string; continuedFrom?: string; id?: string };

/** The next id of the tenant's sequence, which lives on its home partition so ids never collide across the families they are split into. */
async function nextConversationId(tx: Tx, ownerId: string): Promise<number> {
	const { rows } = await tx.query("UPDATE pim_app.partitions SET next_conversation_id = next_conversation_id + 1 WHERE owner_id = $1 AND home RETURNING next_conversation_id - 1 AS id", [ownerId]);
	if (!rows[0]) throw new NotFoundError("This owner has no home partition");
	return Number(rows[0].id);
}

export async function createChat(tx: Tx, ownerId: string, input: NewChat, partitionId?: string, place?: PlaceChat): Promise<string> {
	const id = input.id ?? randomUUID();
	let partition = partitionId;
	if (!partition) {
		partition = randomUUID();
		await tx.query("INSERT INTO pim_app.partitions (partition_id, owner_id) VALUES ($1, $2)", [partition, ownerId]);
		await place?.(tx, ownerId, partition);
	}
	await tx.query(
		`INSERT INTO pim_app.conversations (public_chat_id, owner_id, partition_id, conversation_id, agent_id, title, kind, summary, summary_of, continued_from, ephemeral_agent)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
		[id, ownerId, partition, await nextConversationId(tx, ownerId), input.agentId ?? null, input.title ?? null, input.kind ?? "normal", input.summary ?? null, input.summaryOf ?? null, input.continuedFrom ?? null, input.ephemeralAgent ? JSON.stringify(input.ephemeralAgent) : null],
	);
	return id;
}

/** A fork stays in its parent's family: pi's fork needs the parent's entries in the same storage. */
export async function createFork(tx: Tx, ownerId: string, parentId: string, id: string, title?: string): Promise<string> {
	const parent = await requireChat(tx, parentId);
	if (parent.ephemeral_agent) throw new BadRequestError("A temporary agent's chat can't be forked: the temporary agent is not kept.");
	const chat = await createChat(tx, ownerId, { id, agentId: parent.agent_id, title: title ?? parent.title, kind: "normal" }, parent.partition_id);
	await tx.query("UPDATE pim_app.conversations SET forked_from = $2 WHERE public_chat_id = $1", [chat, parentId]);
	return chat;
}

/**
 * Takes a chat out of Done because something woke it, and lists it as active today. A chat that was carried on stays as it is: what is addressed to it goes to the chat that carries it on (`resume`
 * is what a message to the old one does).
 */
async function reopen(tx: Tx, chatId: string): Promise<void> {
	await tx.query("UPDATE pim_app.conversations SET archived_at = NULL, updated_at = now() WHERE public_chat_id = $1 AND archived_at IS NOT NULL AND continued_to IS NULL", [chatId]);
}

/**
 * Resuming a Done chat that was continued (post-idle handoff) detaches it from its continuation: the old chat is the live one again,
 * its `continuedTo` is cleared and the continuation no longer points back, so the two are independent chats.
 */
async function resume(tx: Tx, chatId: string): Promise<void> {
	await tx.query("UPDATE pim_app.conversations SET continued_from = NULL WHERE continued_from = $1", [chatId]);
	await tx.query("UPDATE pim_app.conversations SET continued_to = NULL, archived_at = NULL, updated_at = CASE WHEN archived_at IS NOT NULL THEN now() ELSE updated_at END WHERE public_chat_id = $1", [chatId]);
}

/** What a temporary agent is: made by a permanent agent for one task and kept on the task's chat (`conversations.ephemeral_agent`), not among the person's agents; it has no memory. */
export type TemporaryAgent = { name: string; instructions: string; model?: { provider: string; id: string }; apps?: string[]; /** The agent that started it, whose tool permissions it works under. */ parent?: string };

/** The most tasks one `delegate` call hands out, and how deep a chain of tasks goes (v1's limits). */
export const MAX_TASKS = 8;
export const MAX_TASK_DEPTH = 3;

const clipTitle = (text: string) => (text.replace(/\s+/g, " ").trim().slice(0, 60) || "Task");

/**
 * Hands out the tasks of one `delegate` call, each in a chat of its own (or that of the earlier task it `continues`) with the agent doing it, started by a first message from the agent
 * that asked. A task is one `{ agentId, text }`, or the payload is one itself (`title`, `text`, `agentId`). A replay of the call is a replay of the command, which gives none twice.
 */
async function delegateTasks(tx: Tx, p: Principal, fromChat: string, commandId: string, payload: Record<string, unknown>, place: PlaceChat | undefined): Promise<Record<string, unknown>> {
	type Handed = { agentId?: string; temporary?: TemporaryAgent; text?: string; title?: string; continues?: string; thinkingLevel?: unknown; self?: boolean; model?: { provider: string; id: string } };
	const handed: Handed[] = Array.isArray(payload.tasks) ? (payload.tasks as Handed[]) : [{ agentId: payload.agentId as string | undefined, text: String(payload.text ?? payload.prompt ?? payload.title ?? ""), title: payload.title as string | undefined }];
	if (handed.length === 0 || handed.length > MAX_TASKS) throw new BadRequestError(`A call hands out 1 to ${MAX_TASKS} tasks`);
	for (const one of handed) if (one.thinkingLevel !== undefined && !isThinkingLevel(one.thinkingLevel)) throw new BadRequestError(`thinkingLevel is one of ${THINKING_LEVELS.join(", ")}`);
	// A model override is for a task to yourself alone (a temporary agent's model rides on its ephemeral agent, a peer's is its own): it must name one, and it is validated here as an agent's is.
	for (const one of handed) {
		if (one.self && one.temporary !== undefined) throw new BadRequestError(`A task to "self" is your own agent in a fresh chat, not a temporary agent: leave out temporary.`);
		if (one.model !== undefined) {
			if (!one.self) throw new BadRequestError("model is for a task to yourself or a temporary agent: leave it out here.");
			if (!one.model || typeof one.model.provider !== "string" || !one.model.provider || typeof one.model.id !== "string" || !one.model.id) throw new BadRequestError("model is { provider, id }");
		}
	}
	const continued = new Set<string>();
	for (const one of handed) {
		if (!one.continues) continue;
		if (continued.has(one.continues)) throw new BadRequestError(`Task ${one.continues} is already continued in this call: hand out one follow-up at a time.`);
		continued.add(one.continues);
	}
	const from = typeof payload.fromName === "string" && payload.fromName ? payload.fromName : null;
	const seed = (i: number) => (i === 0 ? commandId : `${commandId}\n${i}`);
	const parent = (await tx.query("SELECT task_id FROM pim_app.tasks WHERE task_chat = $1 AND status IN ('working', 'auth-required') ORDER BY created_at DESC LIMIT 1", [fromChat])).rows[0]?.task_id ?? null;
	// The asking chat as it stands, for a task to yourself: the agent that answers it (its own, or the person's default when it has none) and the model and reasoning effort it has chosen for itself.
	// A self child's stable effective configuration is copied from those stored choices, not from the model a turn happens to be served by: with no chat choice of its own the child resolves the same
	// agent, owner and fallback chain the parent does, so the two agree without freezing a failover pick into the child.
	// The model's and thinking level's columns are the server band's (migrations 0670 and 0722), so an application-only database may not have them yet: inherit from them when they are there, and still make the chat when they are not.
	const storedCols = (await tx.query("SELECT a.attname AS column_name FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'pim_app' AND c.relname = 'conversations' AND a.attname IN ('model', 'thinking_level') AND a.attnum > 0 AND NOT a.attisdropped")).rows.map((r) => r.column_name as string);
	const hasModelCol = storedCols.includes("model");
	const hasThinkingCol = storedCols.includes("thinking_level");
	const asking = (await tx.query(`SELECT c.agent_id, c.ephemeral_agent IS NOT NULL AS temporary, ${hasModelCol ? "c.model" : "NULL AS model"}, ${hasThinkingCol ? "c.thinking_level" : "NULL AS thinking_level"} FROM pim_app.conversations c WHERE c.public_chat_id = $1`, [fromChat])).rows[0] as { agent_id: string | null; temporary: boolean; model: unknown; thinking_level: string | null } | undefined;
	const selfId: string | null = asking && !asking.temporary ? (asking.agent_id ?? ((await tx.query("SELECT pim_app.default_agent_id() AS id")).rows[0]?.id as string | null) ?? null) : null;
	const tasks: { taskId: string; chatId: string; agentId: string | null; temporary: boolean }[] = [];
	for (const [i, one] of handed.entries()) {
		const text = String(one.text ?? one.title ?? "");
		const taskId = `task_${createHash("sha256").update(`${p.ownerId}\n${seed(i)}`).digest("hex").slice(0, 16)}`;
		let chat: string;
		let agentId = one.agentId ?? null;
		let temporary = one.temporary !== undefined;
		if (one.self && (!selfId || agentId !== selfId)) throw new BadRequestError(`A task to "self" goes to the agent answering this chat${selfId ? ` (${selfId})` : ""}: this chat has no agent of its own to hand one to.`);
		if (one.continues) {
			// A follow-up goes on in the chat where the earlier task worked, which is brought back if it was Done. A temporary agent's chat is deleted when its work is marked done, and with it the agent.
			// Enforced here, not only in the tool: the earlier task must be one this chat handed out, to the agent (or temporary agent) the follow-up names, finished, in a chat that still exists and has
			// nothing still working in it. The child chat is the lock boundary, taken before the task row and before the check below is re-read in a fresh statement: locking only the earlier task would
			// let two admissions continuing different finished tasks of the same chat, or the same task, both see it idle in their snapshots and both queue a follow-up. With the chat locked, the second
			// admission waits, then re-reads and sees the first's working task (cleanup takes the same chat locks first, in markTaskChatsDone). A duplicate continuation in the same call was refused
			// above; a refusal here rolls the whole call back, tasks handed out earlier in it included.
			const located = (await tx.query("SELECT t.task_chat FROM pim_app.tasks t WHERE t.task_id = $1 AND t.started_by = $2 AND t.task_chat IS NOT NULL", [one.continues, fromChat])).rows[0];
			if (!located) throw new NotFoundError(`No task ${one.continues} you handed out`);
			const lockedChat = (await tx.query("SELECT public_chat_id FROM pim_app.conversations WHERE public_chat_id = $1 FOR UPDATE", [located.task_chat])).rows[0];
			if (!lockedChat) throw new NotFoundError(`No task ${one.continues} you handed out`);
			const earlier = (await tx.query("SELECT t.status, t.task_chat, t.agent_id, c.ephemeral_agent IS NOT NULL AS temporary, c.deleted_at, EXISTS (SELECT 1 FROM pim_app.tasks active WHERE active.task_chat = t.task_chat AND active.status IN ('working', 'auth-required')) AS chat_working FROM pim_app.tasks t LEFT JOIN pim_app.conversations c ON c.public_chat_id = t.task_chat WHERE t.task_id = $1 AND t.started_by = $2 AND t.task_chat IS NOT NULL FOR UPDATE OF t", [one.continues, fromChat])).rows[0];
			if (!earlier || earlier.deleted_at) throw new NotFoundError(`No task ${one.continues} you handed out`);
			if (!["completed", "failed", "canceled"].includes(earlier.status)) throw new BadRequestError(`Task ${one.continues} has not finished yet: follow up once its answer has arrived.`);
			if (earlier.chat_working) throw new BadRequestError(`That chat is still working on a follow-up: wait for its answer before handing out another.`);
			if (earlier.temporary) {
				if (one.agentId !== undefined || one.self) throw new BadRequestError(`Task ${one.continues} was handed to a temporary agent: a follow-up to it takes no agent.`);
			} else {
				if (one.temporary !== undefined) throw new BadRequestError(`Task ${one.continues} was handed to one of your agents: a follow-up to it starts no temporary agent.`);
				if (agentId !== undefined && agentId !== null && agentId !== earlier.agent_id) throw new BadRequestError(`Task ${one.continues} was handed to a different agent: a follow-up to it goes to the same one.`);
				if (one.self && earlier.agent_id !== selfId) throw new BadRequestError(`Task ${one.continues} was not handed to yourself: a task to "self" continues only a task to yourself.`);
			}
			chat = earlier.task_chat as string;
			agentId = agentId ?? earlier.agent_id;
			temporary = earlier.temporary as boolean;
			await resume(tx, chat);
		} else {
			chat = await createChat(tx, p.ownerId, { id: uuidFrom(`${p.ownerId}\ntask\n${seed(i)}`), agentId: temporary ? undefined : (agentId ?? undefined), ...(one.temporary ? { ephemeralAgent: one.temporary } : {}), title: one.title ?? clipTitle(text), kind: "task" }, undefined, place);
			if (one.self) {
				// A fresh chat of your own agent: it inherits this chat's stored model and reasoning level unless the task chose its own, and is never a copy of this chat's transcript.
				if (hasModelCol && one.model === undefined && asking?.model !== null && asking?.model !== undefined) await tx.query("UPDATE pim_app.conversations SET model = $2 WHERE public_chat_id = $1", [chat, JSON.stringify(asking.model)]);
				if (hasThinkingCol && one.thinkingLevel === undefined && asking?.thinking_level) await tx.query("UPDATE pim_app.conversations SET thinking_level = $2 WHERE public_chat_id = $1", [chat, asking.thinking_level]);
			}
		}
		// A level the caller chose is the task chat's own (`conversations.thinking_level`, migration 0722, which the Runner reads before every turn), set before the first message is enqueued and,
		// for a follow-up, replacing what the chat had; a task that names none leaves the chat as it is (a continued chat keeps its own settings), and the agent's own settings are never touched.
		if (hasThinkingCol && one.thinkingLevel !== undefined) await tx.query("UPDATE pim_app.conversations SET thinking_level = $2 WHERE public_chat_id = $1", [chat, one.thinkingLevel]);
		if (hasModelCol && one.model !== undefined) await tx.query("UPDATE pim_app.conversations SET model = $2 WHERE public_chat_id = $1", [chat, JSON.stringify(one.model)]);
		const wakeId = i === 0 ? `${commandId}:wake` : `${commandId}:wake:${i}`;
		// The effective principal that asked is recorded: what runs the task is bounded by it, however many agents delegate onward.
		await tx.query(
			"INSERT INTO pim_app.tasks (task_id, owner_id, started_by, task_chat, origin_principal, title, agent_id, batch, position, waits, waiter_task, parent_task, body, wake_request) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
			[taskId, p.ownerId, fromChat, chat, JSON.stringify(effectivePrincipal(p)), one.title ?? clipTitle(text), temporary ? null : agentId, commandId, i, payload.waits === true, payload.waits === true && payload.waiterTask !== undefined ? Number(payload.waiterTask) : null, parent, text, requestId(p.ownerId, wakeId)],
		);
		// The task chat starts working: its first message, from the agent that handed it out.
		await enqueue(tx, p.ownerId, wakeId, "user_message", chat, { text: from ? `[From ${from}]\n${text}` : text, taskId, whenBusy: "followUp" });
		tasks.push({ taskId, chatId: chat, agentId: temporary ? null : agentId, temporary });
	}
	return { taskId: tasks[0]!.taskId, taskChatId: tasks[0]!.chatId, batch: commandId, tasks };
}

/**
 * The temporary agents that a chat started, however deep (a task's chat can itself have handed tasks out), go with it, as the chat is Done or deleted: those still at work are canceled and
 * their runs stopped, without telling the chat, which is no longer waiting for them, and every one of their chats is deleted, so they are no longer listed anywhere.
 */
async function retireTemporaryChats(tx: Tx, ownerId: string, chatId: string, why: string): Promise<void> {
	const temporary = (await tx.query(
		`WITH RECURSIVE handed(task_id, task_chat, status) AS (
		   SELECT task_id, task_chat, status FROM pim_app.tasks WHERE started_by = $1
		   UNION SELECT t.task_id, t.task_chat, t.status FROM pim_app.tasks t JOIN handed h ON t.started_by = h.task_chat)
		 SELECT h.task_id, h.task_chat, h.status FROM handed h JOIN pim_app.conversations c ON c.public_chat_id = h.task_chat AND c.ephemeral_agent IS NOT NULL AND c.deleted_at IS NULL`,
		[chatId],
	)).rows as { task_id: string; task_chat: string; status: string }[];
	for (const t of temporary) {
		if (t.status !== "working" && t.status !== "auth-required") continue;
		await tx.query("UPDATE pim_app.tasks SET status = 'canceled', result = $2, updated_at = now() WHERE task_id = $1", [t.task_id, why]);
		await stopChat(tx, ownerId, t.task_chat, `abort:task:${t.task_id}`, why);
	}
	if (temporary.length > 0) await tx.query("UPDATE pim_app.conversations SET deleted_at = now(), archived_at = coalesce(archived_at, now()) WHERE public_chat_id = ANY($1::uuid[]) AND deleted_at IS NULL", [temporary.map((t) => t.task_chat)]);
}

/** Accepts a command for a chat into the same transaction, for the Runner to work in its turn. A command id that was accepted already is not accepted again. */
async function enqueue(tx: Tx, ownerId: string, commandId: string, kind: CommandKind, chatId: string, payload: Record<string, unknown>): Promise<void> {
	const first = await tx.query("INSERT INTO pim_app.accepted_commands (owner_id, command_id, kind, public_chat_id, pi_request_id, payload) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (owner_id, command_id) DO NOTHING RETURNING command_id", [ownerId, commandId, kind, chatId, requestId(ownerId, commandId), JSON.stringify(payload)]);
	if (first.rowCount) await tx.query("INSERT INTO pim_app.command_inbox (owner_id, command_id, partition_id) VALUES ($1, $2, (SELECT partition_id FROM pim_app.conversations WHERE public_chat_id = $3))", [ownerId, commandId, chatId]);
}

/**
 * Denies what a chat's agent waits on from the person, with the reason as the person's note, and lets each parked call know, so the call ends and nothing is left that no one can answer.
 * What Forge keeps for a coding thread, and a guest's call that asked the host, are not the chat's to withdraw.
 */
async function denyWaiting(tx: Tx, ownerId: string, chatId: string, why: string): Promise<void> {
	const denied = await tx.query(
		`UPDATE pim_app.approvals SET state = 'denied', decided_by = 'chat', decided_at = now(), args = args || $2::jsonb
		 WHERE public_chat_id = $1 AND state = 'waiting' AND NOT (args ? 'forgeApproval') AND NOT (args ? 'guestOwner') RETURNING id, args`,
		[chatId, JSON.stringify({ note: why })],
	);
	for (const a of denied.rows) if (a.args.taskId !== undefined) await enqueue(tx, ownerId, `approval:${a.id}`, "approval_decision", chatId, { taskId: a.args.taskId, approved: false, approvalId: a.id });
}

/** Stops a chat other than the one a command is for: what it waited on is denied, and its running turn is aborted. */
async function stopChat(tx: Tx, ownerId: string, chatId: string, commandId: string, why: string): Promise<void> {
	await denyWaiting(tx, ownerId, chatId, why);
	await enqueue(tx, ownerId, commandId, "abort", chatId, {});
}

/** The body of `updateTask`, in the caller's transaction. */
async function moveTask(tx: Tx, ownerId: string, taskId: string, status: string, result?: string): Promise<{ delivered: boolean }> {
	const { rows } = await tx.query("SELECT status, started_by, task_chat, batch FROM pim_app.tasks WHERE task_id = $1 FOR UPDATE", [taskId]);
	const task = rows[0];
	if (!task) throw new NotFoundError("No such task");
	if (task.status !== status && !TASK_NEXT[task.status]?.includes(status)) throw new ConflictError(`A ${task.status} task cannot become ${status}`, "bad_task_transition");
	await tx.query("UPDATE pim_app.tasks SET status = $2, result = coalesce($3, result), updated_at = now() WHERE task_id = $1", [taskId, status, result ?? null]);
	if (status === "canceled" && task.status !== "canceled" && task.task_chat) await stopChat(tx, ownerId, task.task_chat, `abort:task:${taskId}`, "Its task was canceled.");
	if (task.status === status) return { delivered: false };
	return deliverBatch(tx, ownerId, task.batch ?? taskId);
}

type TaskRow = { task_id: string; status: string; result: string | null; started_by: string; delivered: number; waits: boolean; waiter_task: string | null; position: number; updated_at: Date; by: string | null };
const TERMINAL = new Set(["completed", "failed", "canceled"]);

/** The message that gives a requester the answers of tasks it handed out together, and says which of them still wait for the person. */
export function taskUpdateText(done: readonly { id: string; status: string; result: string | null; by: string }[], waiting: readonly { id: string; by: string }[]): string {
	const outcome = (t: { id: string; status: string; result: string | null; by: string }) =>
		t.status === "completed" ? `${t.by} finished task ${t.id}:\n${t.result}` : t.status === "canceled" ? `Task ${t.id} for ${t.by} was canceled: ${t.result}` : `${t.by} didn't finish task ${t.id}: ${t.result}`;
	const headline = (t: { status: string; by: string }) => `${t.by} ${t.status === "completed" ? "answered" : t.status === "canceled" ? "was canceled" : "didn't finish"}`;
	return [`[Task update] ${done.map(headline).join("; ")}`, ...done.map(outcome), ...waiting.map((t) => `${t.by} is waiting for the person's approval on task ${t.id}; its answer will come in a later update.`)].join("\n\n");
}

/**
 * Tells a requester what came of the tasks it handed out together, once none of them is working: in one message, which wakes it. Those waiting for the person are named, and
 * answered in a later update of their own. A `delegate` call that waits gets nothing until every one of them is done, those waiting for the person too; then it is woken to return
 * the answers itself (`task_wake`). A chat that was deleted hears of nothing, and is not woken to.
 */
async function deliverBatch(tx: Tx, ownerId: string, batch: string): Promise<{ delivered: boolean }> {
	const tasks = (await tx.query(
		`SELECT t.task_id, t.status, t.result, t.started_by, t.delivered, t.waits, t.waiter_task, t.position, t.updated_at, coalesce(a.name, c.ephemeral_agent->>'name') AS by
		 FROM pim_app.tasks t LEFT JOIN pim_app.agents a ON a.owner_id = t.owner_id AND a.id = t.agent_id LEFT JOIN pim_app.conversations c ON c.owner_id = t.owner_id AND c.public_chat_id = t.task_chat WHERE t.batch = $1 ORDER BY t.position FOR UPDATE OF t`,
		[batch],
	)).rows as TaskRow[];
	if (tasks.length === 0 || tasks.some((t) => t.status === "working")) return { delivered: false };
	const requester = tasks[0]!.started_by;
	const done = tasks.filter((t) => TERMINAL.has(t.status) && t.delivered === 0);
	if (done.length === 0) return { delivered: false };
	if (!(await tx.query("SELECT 1 FROM pim_app.conversations WHERE public_chat_id = $1 AND deleted_at IS NULL", [requester])).rowCount) {
		await tx.query("UPDATE pim_app.tasks SET delivered = 1 WHERE batch = $1 AND status IN ('completed', 'failed', 'canceled')", [batch]);
		return { delivered: false };
	}
	if (tasks[0]!.waits) {
		if (tasks.some((t) => !TERMINAL.has(t.status)) || tasks[0]!.waiter_task === null) return { delivered: false };
		await reopen(tx, requester);
		await enqueue(tx, ownerId, `task-wake:${createHash("sha256").update(batch).digest("hex").slice(0, 40)}`, "task_wake", requester, { taskId: Number(tasks[0]!.waiter_task) });
		return { delivered: true };
	}
	const text = taskUpdateText(
		done.map((t) => ({ id: t.task_id, status: t.status, result: t.result, by: t.by ?? "An agent" })),
		tasks.filter((t) => t.status === "auth-required").map((t) => ({ id: t.task_id, by: t.by ?? "An agent" })),
	);
	const commandId = `task-update:${createHash("sha256").update(done.map((t) => `${t.task_id}@${t.updated_at.toISOString()}`).join(",")).digest("hex").slice(0, 40)}`;
	await tx.query("UPDATE pim_app.tasks SET delivered = 1 WHERE task_id = ANY($1::text[])", [done.map((t) => t.task_id)]);
	await reopen(tx, requester);
	await enqueue(tx, ownerId, commandId, "user_message", requester, { text, whenBusy: "followUp", tasks: done.map((t) => t.task_id) });
	// An agent at work on a task of its own goes on with the answers, and finishes its task once it has them all: its task now waits on that turn, which starts over what it has sent.
	await tx.query("UPDATE pim_app.tasks SET wake_request = $2, said = '[]' WHERE task_chat = $1 AND status IN ('working', 'auth-required')", [requester, requestId(ownerId, commandId)]);
	return { delivered: true };
}
