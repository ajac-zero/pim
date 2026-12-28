/**
 * Ends the tasks agents hand each other, as v1 did when a task's run settled (`#taskSettled` in `src/space/conversations.ts`). A task is one agent working in a chat of its own on the
 * message that handed it out; when the run of that message ends, the task is over: its answer is the text of the agent's final answer in the task's chat (read here from the runtime's entries), or, when the run ended without an answer, the task failed. An agent that handed out tasks of its own while working on one answers its task only after those come back, so a run that
 * ended with some still at work does not end it yet; their update starts the run that does (`Conversations.deliverBatch`).
 *
 * A task is found across owners by the Runner with `pim_app.tasks_open` (migration 0691) and its run's outcome read from the runtime's own table of submissions, so nothing is added to
 * the turn. Every Runner may run this: ending a task twice does nothing.
 *
 * A `delegate` call that waits is woken by the application once its tasks are all done. When that call was stopped meanwhile (its pi task is over), nothing can be woken, and the batch
 * is found here and its answers go to the chat as an update, as v1 did when its call ended without them.
 */
import type pg from "pg";
import type { App } from "@pim/app/app";
import type { Db as RuntimeDb } from "@pim/runtime/db";
import { replyOfMessage } from "@pim/shared/transcript";
import { WakeWait, type WakeBus } from "./wake-bus.ts";

export type SettlerOptions = {
	pool: pg.Pool;
	db: RuntimeDb;
	app: App;
	/** Settle only this owner's tasks; unset settles any owner's, as a shared Runner does. A per-owner shard sets it so it never ends another owner's tasks. */
	ownerId?: string;
	pollMs?: number;
	onError?: (error: unknown) => void;
};

type Open = { owner_id: string; task_id: string; task_chat: string; wake_request: string; waits_on_tasks: boolean };

/** The words a person or an agent reads for why a run ended without an answer: what pi says, kept short. */
const reasonOf = (record: string): string => {
	try {
		const reason = (JSON.parse(record) as { reason?: unknown }).reason;
		return typeof reason === "string" && reason ? reason.slice(0, 200) : "unanswered";
	} catch {
		return "unanswered";
	}
};

/** A chat's newest entries, newest first, from the runtime's tables. */
const entriesOf = async (db: RuntimeDb, ownerId: string, chat: string) =>
	(await db.read<{ record: string }>(ownerId, "SELECT e.record FROM pim_runtime.entries e JOIN pim_runtime.conversation_partitions c ON c.owner_id = e.owner_id AND c.conversation_id = e.conversation_id WHERE e.owner_id = $1 AND c.public_chat_id = $2 ORDER BY e.id DESC LIMIT 10", [ownerId, chat])).rows.map((row) => JSON.parse(row.record) as { model?: object[]; kind?: string });

/** What a finished task's agent answered, in the words the asking agent reads; undefined when its newest message is not a plain-text answer (a task from before agents answered that way). */
function answerOf(entries: readonly { model?: object[]; kind?: string }[]): string | undefined {
	const message = entries.find((entry) => entry.model?.[0] !== undefined && entry.kind !== "pi.system")?.model?.[0] as { role?: string; content?: { type: string; text?: string }[]; directReply?: unknown } | undefined;
	if (message?.role !== "assistant" || message.directReply !== true) return undefined;
	// A final answer with no text is no answer: the task is told so.
	return replyOfMessage(message);
}

/**
 * One pass: the tasks whose run has settled are ended, and the calls waiting for tasks that can no longer be woken are told.
 * Returns whether any open task or wait was found — unsettled ones included — which is whether another pass is due soon.
 */
export async function settleTasks(o: SettlerOptions): Promise<boolean> {
	// A scoped settler reads through the two-argument overloads (migration 0731), which never return another owner's rows; the filter below keeps that true whatever the query returned.
	const inScope = (ownerId: string) => o.ownerId === undefined || o.ownerId === ownerId;
	const open = (o.ownerId === undefined ? (await o.pool.query<Open>("SELECT * FROM pim_app.tasks_open($1)", [200])).rows : (await o.pool.query<Open>("SELECT * FROM pim_app.tasks_open($1, $2)", [200, o.ownerId])).rows).filter((task) => inScope(task.owner_id));
	for (const task of open) {
		try {
			// A task's chat kept elsewhere, such as in a conversation family, is read from whoever keeps it.
			const kept = await o.app.keptChats?.(task.owner_id, task.task_chat);
			const stored = kept ? undefined : (await o.db.read<{ status: string; record: string }>(task.owner_id, "SELECT s.status, s.record FROM pim_runtime.conversation_partitions c JOIN pim_runtime.submissions s ON s.owner_id = c.owner_id AND s.conversation_id = c.conversation_id WHERE c.owner_id = $1 AND c.public_chat_id = $2 AND s.request_id = $3", [task.owner_id, task.task_chat, `w:${task.wake_request}`])).rows[0];
			const submission = kept ? await kept.submission(task.wake_request) : stored && { status: stored.status, reason: reasonOf(stored.record) };
			if (!submission || (submission.status !== "done" && submission.status !== "unanswered")) continue;
			if (submission.status === "done") {
				if (task.waits_on_tasks) continue;
				await o.app.conversations.settleTask(task.owner_id, task.task_id, undefined, answerOf(kept ? await kept.entries(10) : await entriesOf(o.db, task.owner_id, task.task_chat)));
			} else await o.app.conversations.settleTask(task.owner_id, task.task_id, typeof submission.reason === "string" && submission.reason ? submission.reason.slice(0, 200) : "unanswered");
		} catch (error) {
			o.onError?.(error);
		}
	}
	const waiting = (o.ownerId === undefined ? (await o.pool.query<{ owner_id: string; batch: string; waiter_task: string }>("SELECT * FROM pim_app.task_waits_open($1)", [100])).rows : (await o.pool.query<{ owner_id: string; batch: string; waiter_task: string }>("SELECT * FROM pim_app.task_waits_open($1, $2)", [100, o.ownerId])).rows).filter((call) => inScope(call.owner_id));
	for (const call of waiting) {
		try {
			// The waiting call is a task of the chat that handed the batch out, which may be kept elsewhere.
			const requester = o.app.keptChats ? await o.app.db.owner(call.owner_id, async (tx) => (await tx.query("SELECT started_by::text AS chat FROM pim_app.tasks WHERE batch = $1 LIMIT 1", [call.batch])).rows[0]?.chat as string | undefined) : undefined;
			const kept = requester === undefined ? undefined : await o.app.keptChats!(call.owner_id, requester);
			const status = kept ? await kept.taskStatus(Number(call.waiter_task)) : (await o.db.read<{ status: string }>(call.owner_id, "SELECT status FROM pim_runtime.tasks WHERE owner_id = $1 AND id = $2", [call.owner_id, call.waiter_task])).rows[0]?.status;
			if (status === "terminal") await o.app.conversations.stopWaiting(call.owner_id, call.batch);
		} catch (error) {
			o.onError?.(error);
		}
	}
	return open.length > 0 || waiting.length > 0;
}

export function startTaskSettler(o: SettlerOptions, wakeBus?: WakeBus): { stop(): Promise<void> } {
	let stopped = false;
	let active: Promise<void> | undefined;
	if (!wakeBus) {
		const timer = setInterval(() => {
			if (!active && !stopped) active = settleTasks(o).catch((error) => o.onError?.(error)).finally(() => (active = undefined)) as Promise<void>;
		}, o.pollMs ?? 1_000);
		return {
			async stop() {
				stopped = true;
				clearInterval(timer);
				await active;
			},
		};
	}
	// With a wake bus (`all-in-one`): pass at the usual cadence only while open tasks or waits exist, then hold no
	// timer and query nothing until a wake says a run ended or a task was handed out. The first pass runs at once.
	const wait = new WakeWait(wakeBus, "tasks");
	active = (async () => {
		while (!stopped) {
			let open = false;
			let failed = false;
			try {
				open = await settleTasks(o);
			} catch (error) {
				failed = true;
				o.onError?.(error);
			}
			if (stopped) return;
			// While tasks are open — or the pass failed, so none may have been seen — the cadence holds (a wake
			// shortens it); once none are open, no timer at all until woken.
			await wait.wait(open || failed ? (o.pollMs ?? 1_000) : undefined);
		}
	})().finally(() => (active = undefined)) as Promise<void>;
	return {
		async stop() {
			stopped = true;
			wait.dispose();
			await active;
		},
	};
}
