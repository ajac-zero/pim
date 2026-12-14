import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CommandSubmission } from "@pim/contracts/runtime-seam";
import { OwnerId, type Principal } from "@pim/contracts/identity";
import { FIRE_GRACE_MS, nextCron } from "../src/schedules.ts";
import { fixture, member } from "./support/fixture.ts";

let f: Awaited<ReturnType<typeof fixture>>;
let u: Awaited<ReturnType<typeof member>>;
beforeAll(async () => {
	f = await fixture();
	u = await member(f.app, f.admin.principal, "ada");
});
afterAll(() => f.close());

const owner = () => u.account.ownerId;
const rowsOf = (sql: string, ...params: unknown[]) => f.db.owner(owner(), async (tx) => (await tx.query(sql, params)).rows);

describe("command admission", () => {
	it("commits a duplicate commandId once, and refuses the id for a different command", async () => {
		const chat = await f.app.conversations.create(u.principal, { title: "hello" });
		const first = await f.app.conversations.admit(u.principal, { commandId: "c1", kind: "user_message", chatId: chat, payload: { text: "hi" } });
		const again = await f.app.conversations.admit(u.principal, { commandId: "c1", kind: "user_message", chatId: chat, payload: { text: "hi" } });
		expect(first).toMatchObject({ duplicate: false, state: "inbox_accepted" });
		expect(again).toMatchObject({ duplicate: true, piRequestId: first.piRequestId });
		await expect(f.app.conversations.admit(u.principal, { commandId: "c1", kind: "user_message", chatId: chat, payload: { text: "other" } })).rejects.toMatchObject({ code: "command_id_reused" });
		const rows = await f.db.owner(owner(), (tx) => tx.query("SELECT (SELECT count(*)::int FROM pim_app.accepted_commands WHERE command_id = 'c1') AS a, (SELECT count(*)::int FROM pim_app.command_inbox WHERE command_id = 'c1') AS i"));
		expect(rows.rows[0]).toEqual({ a: 1, i: 1 });
	});

	it("answers without a Runner, and shows accepted and runtime-committed commands apart", async () => {
		const chat = await f.app.conversations.create(u.principal, {});
		await f.app.conversations.markCommitted(owner(), "c1"); // the earlier test's command is done
		await f.app.conversations.admit(u.principal, { commandId: "m1", kind: "user_message", chatId: chat, payload: { text: "one" } });
		await f.app.conversations.admit(u.principal, { commandId: "m2", kind: "user_message", chatId: chat, payload: { text: "two" } });
		expect((await f.app.conversations.pending(owner(), chat)).map((c) => [c.commandId, c.inboxAccepted, c.runtimeCommitted])).toEqual([["m1", true, false], ["m2", true, false]]);
		const claimed = await f.app.conversations.claim(owner(), "runner-a", 1);
		expect(claimed.map((c) => c.commandId)).toEqual(["m1"]);
		// What the Runner receives is the runtime's CommandSubmission, with the stable piRequestId and the numeric pi conversation id.
		expect(CommandSubmission.parse(claimed[0])).toMatchObject({ kind: "user_message", ownerId: owner(), publicChatId: chat, payload: { text: "one" }, piRequestId: (await f.app.conversations.pending(owner(), chat))[0]!.piRequestId });
		expect(claimed[0]!.conversationId).toBeGreaterThan(1); // 1 is the home partition's root
		expect((await f.app.conversations.claim(owner(), "runner-b", 5)).map((c) => c.commandId)).toEqual(["m2"]); // m1 is leased, not handed out twice
		await f.app.conversations.markCommitted(owner(), "m1");
		expect((await f.app.conversations.pending(owner(), chat)).map((c) => [c.commandId, c.state])).toEqual([["m1", "runtime_committed"], ["m2", "inbox_accepted"]]);
	});

	it("forks into the parent's family with stable ids, and keeps public ids apart from pi ids", async () => {
		const chat = await f.app.conversations.create(u.principal, { title: "parent" });
		await expect(f.app.conversations.admit(u.principal, { commandId: "f0", kind: "fork", chatId: chat })).rejects.toThrow("names the entry");
		const fork = await f.app.conversations.admit(u.principal, { commandId: "f1", kind: "fork", chatId: chat, payload: { at: "12" } });
		const dup = await f.app.conversations.admit(u.principal, { commandId: "f1", kind: "fork", chatId: chat, payload: { at: "12" } });
		expect(dup.result).toEqual(fork.result);
		const parent = await f.app.conversations.get(owner(), chat);
		const child = await f.app.conversations.get(owner(), fork.chatId!);
		expect(child).toMatchObject({ forkedFrom: chat, partitionId: parent.partitionId });
		expect(child.conversationId).not.toBe(parent.conversationId);
		// A new chat starts a new family.
		const other = await f.app.conversations.get(owner(), await f.app.conversations.create(u.principal, {}));
		expect(other.partitionId).not.toBe(parent.partitionId);
		expect(new Set([parent.conversationId, child.conversationId, other.conversationId]).size).toBe(3);
	});

	it("detaches a post-idle continuation when the Done chat is reopened or messaged", async () => {
		for (const kind of ["unarchive", "user_message"] as const) {
			const old = await f.app.conversations.create(u.principal, { title: `old-${kind}` });
			const next = await f.app.conversations.handoff(u.principal, old, "## Goal\nsummary");
			expect(await f.app.conversations.handoff(u.principal, old, "again")).toBe(next); // one continuation
			expect(await f.app.conversations.get(owner(), old)).toMatchObject({ continuedTo: next, done: true });
			expect(await f.app.conversations.get(owner(), next)).toMatchObject({ continuedFrom: old });
			await f.app.conversations.admit(u.principal, { commandId: `r-${kind}`, kind, chatId: old, payload: { text: "back" } });
			expect(await f.app.conversations.get(owner(), old)).toMatchObject({ continuedTo: null, done: false });
			expect(await f.app.conversations.get(owner(), next)).toMatchObject({ continuedFrom: null });
		}
	});

	it("moves delegated tasks through their states and tells the requester what came of them once, in one update, when none is still working", async () => {
		const chat = await f.app.conversations.create(u.principal, {});
		const hand = { commandId: "d1", kind: "delegate" as const, chatId: chat, payload: { tasks: [{ text: "go" }, { text: "also" }], fromName: "Pim" } };
		const d = await f.app.conversations.admit(u.principal, hand);
		expect((await f.app.conversations.admit(u.principal, hand)).result).toEqual(d.result);
		const [one, two] = d.result!.tasks as { taskId: string; chatId: string }[];
		// Each task starts in a chat of its own, with its words from the agent that handed it out.
		const first = (await rowsOf("SELECT payload->>'text' AS text FROM pim_app.accepted_commands WHERE public_chat_id = $1 AND kind = 'user_message'", one!.chatId)).map((r) => r.text);
		expect(first).toEqual(["[From Pim]\ngo"]);
		const updates = async () => (await rowsOf("SELECT payload->>'text' AS text FROM pim_app.accepted_commands WHERE public_chat_id = $1 AND command_id LIKE 'task-update:%'", chat)).map((r) => r.text as string);
		expect(await f.app.conversations.updateTask(u.principal, one!.taskId, "auth-required")).toEqual({ delivered: false });
		// One of them is done, the other still at work: nothing is told yet.
		expect(await f.app.conversations.updateTask(u.principal, one!.taskId, "completed", "did one")).toEqual({ delivered: false });
		expect(await updates()).toEqual([]);
		expect(await f.app.conversations.updateTask(u.principal, two!.taskId, "completed", "did two")).toEqual({ delivered: true });
		const [update, ...more] = await updates();
		expect(more).toEqual([]);
		expect(update).toContain("[Task update] ");
		expect(update).toContain("did one");
		expect(update).toContain("did two");
		// Told once: the same state again says nothing more, and a finished task does not go back to work.
		expect(await f.app.conversations.updateTask(u.principal, two!.taskId, "completed")).toEqual({ delivered: false });
		await expect(f.app.conversations.updateTask(u.principal, two!.taskId, "working")).rejects.toMatchObject({ code: "bad_task_transition" });
		expect(await updates()).toHaveLength(1);
		expect(await f.app.conversations.markTaskChatsDone(u.principal)).toBeGreaterThanOrEqual(1);
		expect((await f.app.conversations.get(owner(), d.chatId!)).done).toBe(true);
	});

	it("answers a task with its agent's final answer (or what an older agent sent), fails it with why when its run did not end in one, and wakes a call that waits once all its tasks are done", async () => {
		const chat = await f.app.conversations.create(u.principal, {});
		const d = await f.app.conversations.admit(u.principal, { commandId: "d2", kind: "delegate", chatId: chat, payload: { tasks: [{ text: "a" }, { text: "b" }], waits: true, waiterTask: 42 } });
		const [one, two] = d.result!.tasks as { taskId: string; chatId: string }[];
		// The task's answer is the agent's final answer in the task's chat, which the caller reads and words; a task whose agent sent its messages the older way (kept in `said`) is told those.
		await f.db.owner(owner(), (tx) => tx.query("UPDATE pim_app.tasks SET said = $2::jsonb WHERE task_id = $1", [one!.taskId, JSON.stringify([{ key: "call-1", text: "first part" }, { key: "call-2", text: "second part" }])]));
		await f.app.conversations.settleTask(owner(), one!.taskId);
		expect((await f.app.conversations.batch(owner(), d.result!.batch as string)).map((t) => [t.status, t.result])).toEqual([["completed", "first part\n\nsecond part"], ["working", null]]);
		// Nothing is told, and nothing woken, while one is at work; a call that waits is woken, once, when the last is done, and no update is sent in its place.
		const wakes = async () => (await rowsOf("SELECT payload FROM pim_app.accepted_commands WHERE public_chat_id = $1 AND kind = 'task_wake'", chat)).map((r) => r.payload.taskId);
		expect(await wakes()).toEqual([]);
		await f.app.conversations.settleTask(owner(), two!.taskId, "boom");
		expect(await wakes()).toEqual([42]);
		expect((await f.app.conversations.batch(owner(), d.result!.batch as string))[1]).toMatchObject({ status: "failed", result: "It didn't finish: boom." });
		expect(await rowsOf("SELECT 1 FROM pim_app.accepted_commands WHERE public_chat_id = $1 AND command_id LIKE 'task-update:%'", chat)).toEqual([]);
		// A task already over is not ended again.
		await f.app.conversations.settleTask(owner(), two!.taskId);
		expect((await f.app.conversations.batch(owner(), d.result!.batch as string))[1]!.status).toBe("failed");
	});
});

describe("Done by age", () => {
	it("lists a chat idle for two weeks as Done unless it is at work or has a reply not read, and lists it again once it is used", async () => {
		const old = (title: string) => f.app.conversations.create(u.principal, { title });
		const [idle, unread, working] = [await old("idle-14"), await old("unread-14"), await old("working-14")];
		await f.app.conversations.markResponse(owner(), unread, new Date(Date.now() - 20 * 86_400_000));
		await f.app.conversations.admit(u.principal, { commandId: "busy-14", kind: "user_message", chatId: working, payload: { text: "hi" } });
		await f.db.owner(owner(), (tx) => tx.query("UPDATE pim_app.conversations SET updated_at = now() - interval '15 days' WHERE public_chat_id = ANY($1)", [[idle, unread, working]]));
		const titles = async (done: boolean) => (await f.app.conversations.list(owner(), { done, limit: 200 })).filter((s) => s.title?.endsWith("-14")).map((s) => [s.title, s.done]).sort();
		expect(await titles(true)).toEqual([["idle-14", true]]);
		expect(await titles(false)).toEqual([["unread-14", false], ["working-14", false]]);
		// Reopening it by hand lists it again, and it is not Done again by age.
		await f.app.conversations.admit(u.principal, { commandId: "back-14", kind: "unarchive", chatId: idle });
		expect(await titles(true)).toEqual([]);
		expect(await titles(false)).toEqual([["idle-14", false], ["unread-14", false], ["working-14", false]]);
	});
});

describe("withdrawing what hangs on a chat", () => {
	const agent = (): Principal => ({ kind: "agent", ownerId: OwnerId.parse(owner()), agentId: "dev" });
	const waitOn = async (chat: string, taskId: number) => {
		await f.app.identity.authz.grantCoding(f.admin.principal, { ownerId: owner(), permissions: ["coding:push"], repositories: ["github.com/acme/*"] });
		const filed = await f.app.approvals.gate(agent(), { action: "coding:push", resource: { repository: "github.com/acme/app" }, chatId: chat, args: { taskId } });
		if (filed.outcome !== "waiting") throw new Error("expected a waiting approval");
		return filed.approvalId;
	};
	const rows = (sql: string, ...params: unknown[]) => f.db.owner(owner(), async (tx) => (await tx.query(sql, params)).rows);

	it("denies what a stopped chat waits on, and lets the parked call know before the run is aborted", async () => {
		const chat = await f.app.conversations.create(u.principal, {});
		const approval = await waitOn(chat, 7);
		await f.app.conversations.admit(u.principal, { commandId: "stop-1", kind: "abort", chatId: chat });
		expect(await f.app.approvals.state(owner(), approval)).toBe("denied");
		expect((await rows("SELECT args->>'note' AS note FROM pim_app.approvals WHERE id = $1", approval))[0]!.note).toBe("Its chat was stopped.");
		// The denial reaches the parked call under the approval's own command id, ahead of the abort.
		expect((await f.app.conversations.claim(owner(), "r", 500)).filter((c) => c.publicChatId === chat).map((c) => [c.commandId, c.kind, c.payload.approved])).toEqual([[`approval:${approval}`, "approval_decision", false], ["stop-1", "abort", undefined]]);
	});

	it("ends with a deleted chat its run, approvals, tasks, schedules and watches that deliver to it, and keeps the ones that start new chats", async () => {
		const chat = await f.app.conversations.create(u.principal, {});
		await f.app.conversations.admit(u.principal, { commandId: "unread", kind: "user_message", chatId: chat, payload: { text: "hello" } });
		const approval = await waitOn(chat, 9);
		const task = await f.app.conversations.admit(u.principal, { commandId: "del-task", kind: "delegate", chatId: chat, payload: { title: "research" } });
		const taskApproval = await waitOn(task.chatId!, 3);
		const here = await f.app.schedules.create(u.principal, { kind: "cron", spec: "0 * * * *", prompt: "here", target: "same_chat", chatId: chat });
		const elsewhere = await f.app.schedules.create(u.principal, { kind: "cron", spec: "0 * * * *", prompt: "new", target: "new_chat" });
		const spec = (destination: unknown) => ({ version: 1, owningAgentId: "dev", originChatId: chat, label: "On event", instruction: "handle it", source: { kind: "time", schedule: "cron", expression: "0 * * * *", timeZone: "UTC" }, condition: null, destination, delivery: {}, authorizationRef: null });
		const bound = await f.app.triggers.create(u.principal, { spec: spec({ type: "existing_chat", chatId: chat }) });
		const free = await f.app.triggers.create(u.principal, { spec: spec({ type: "new_chat" }) });

		await f.app.conversations.remove(u.principal, chat);

		await expect(f.app.conversations.get(owner(), chat)).rejects.toMatchObject({ status: 404 });
		expect(await f.app.approvals.state(owner(), approval)).toBe("denied");
		expect(await f.app.approvals.state(owner(), taskApproval)).toBe("denied");
		expect((await f.app.conversations.task(owner(), task.result!.taskId as string)).status).toBe("canceled");
		expect((await rows("SELECT id FROM pim_app.schedules")).map((r) => r.id)).toEqual(expect.arrayContaining([elsewhere]));
		expect((await rows("SELECT id FROM pim_app.schedules")).map((r) => r.id)).not.toContain(here);
		expect((await rows("SELECT id, lifecycle FROM pim_app.triggers WHERE id = ANY($1)", [bound.id, free.id])).map((r) => [r.id === bound.id, r.lifecycle]).sort()).toEqual([[false, "draft"], [true, "deleted"]]);
		// Messages not read yet are dropped, and the run in the chat and in its task's chat is aborted.
		const sent = (await f.app.conversations.claim(owner(), "r2", 500)).filter((c) => [chat, task.chatId].includes(c.publicChatId));
		expect(sent.map((c) => c.commandId)).not.toContain("unread");
		expect(sent.filter((c) => c.kind === "abort").map((c) => c.publicChatId).sort()).toEqual([chat, task.chatId].sort());
		expect((await f.app.conversations.pending(owner(), chat)).find((c) => c.commandId === "unread")?.state).toBe("rejected");
	});

	it("puts a finished task back to work when a schedule or an event wakes its chat, so its next answer reaches the agent that asked", async () => {
		const chat = await f.app.conversations.create(u.principal, {});
		const task = await f.app.conversations.admit(u.principal, { commandId: "wake-task", kind: "delegate", chatId: chat, payload: { title: "watch" } });
		const taskId = task.result!.taskId as string;
		await f.app.conversations.settleTask(owner(), taskId, undefined, "It is done: three results.");
		expect(await f.app.conversations.task(owner(), taskId)).toMatchObject({ status: "completed" });
		expect((await rows("SELECT result FROM pim_app.tasks WHERE task_id = $1", taskId))[0].result).toBe("It is done: three results.");
		// An event reaches the task's chat: the task works again, and its run is the one that ends it.
		const woke = await f.app.conversations.admit(u.principal, { commandId: "wake-event", kind: "trigger_fire", chatId: task.chatId!, payload: { text: "[Connector event] new mail" } });
		expect(await f.app.conversations.task(owner(), taskId)).toMatchObject({ status: "working" });
		expect((await rows("SELECT wake_request, delivered, result FROM pim_app.tasks WHERE task_id = $1", taskId))[0]).toEqual({ wake_request: woke.piRequestId, delivered: 0, result: null });
		// A second wake while it works changes nothing, and once it ends again it is over again.
		await f.app.conversations.admit(u.principal, { commandId: "wake-event-2", kind: "trigger_fire", chatId: task.chatId!, payload: { text: "[Connector event] more mail" } });
		expect((await rows("SELECT wake_request FROM pim_app.tasks WHERE task_id = $1", taskId))[0].wake_request).toBe(woke.piRequestId);
		await f.app.conversations.settleTask(owner(), taskId);
		expect(await f.app.conversations.task(owner(), taskId)).toMatchObject({ status: "completed" });
	});

	it("stops a canceled task's chat and tells its requester once", async () => {
		const chat = await f.app.conversations.create(u.principal, {});
		const task = await f.app.conversations.admit(u.principal, { commandId: "cancel-task", kind: "delegate", chatId: chat, payload: { title: "research" } });
		const approval = await waitOn(task.chatId!, 5);
		await f.app.conversations.updateTask(u.principal, task.result!.taskId as string, "canceled");
		expect(await f.app.approvals.state(owner(), approval)).toBe("denied");
		expect((await f.app.conversations.pending(owner(), task.chatId!)).map((c) => c.kind)).toContain("abort");
	});
});

describe("memories", () => {
	it("recalls by regex within scopes, zooms into blocks, forgets and moves", async () => {
		const a = await f.app.memories.remember(u.principal, "agent-1", "Coffee", "likes oat milk\nno sugar\nstrong");
		await f.app.memories.remember(u.principal, "everyone", "Tea", "green tea");
		await f.app.memories.remember(u.principal, "agent-2", "Coffee order", "hidden from agent-1");
		expect((await f.app.memories.recall(u.principal, ["agent-1", "everyone"], "^coffee|green")).map((m) => m.title).sort()).toEqual(["Coffee", "Tea"]);
		expect(await f.app.memories.zoom(u.principal, a, 2, 1)).toEqual({ lines: ["no sugar"], total: 3 });
		await expect(f.app.memories.recall(u.principal, ["everyone"], "(")).rejects.toMatchObject({ status: 400 });
		await f.app.memories.move(u.principal, a, "everyone");
		expect((await f.app.memories.recall(u.principal, ["everyone"], "oat")).map((m) => m.id)).toEqual([a]);
		await f.app.memories.forget(u.principal, a);
		expect(await f.app.memories.recall(u.principal, ["everyone"], "oat")).toEqual([]);
	});
});

describe("schedules", () => {
	it("computes cron occurrences in UTC", () => {
		expect(nextCron("*/15 9 * * 1-5", new Date("2026-11-16T09:50:00Z"))?.toISOString()).toBe("2026-11-17T09:00:00.000Z");
		expect(nextCron("30 2 29 2 *", new Date("2026-03-01T00:00:00Z"))?.toISOString()).toBe("2028-02-29T02:30:00.000Z");
	});

	it("fires only the latest in-grace occurrence after downtime and records the rest as missed, once", async () => {
		const t0 = new Date("2026-11-16T00:00:00Z");
		const id = await f.app.schedules.create(u.principal, { kind: "cron", spec: "0 * * * *", prompt: "hourly check", now: t0, target: "new_chat" });
		// The system was down for ten hours; it comes back two minutes after the 10:00 occurrence.
		const back = new Date("2026-11-16T10:02:00Z");
		expect(await f.app.schedules.dueOwners(back)).toContain(owner());
		const [a, b] = await Promise.all([f.app.schedules.tick(owner(), back), f.app.schedules.tick(owner(), back)]);
		expect(a.fired + b.fired).toBe(1);
		const runs = await f.app.schedules.runs(owner(), id);
		expect(runs.filter((r) => r.outcome === "fired").map((r) => r.occurrence.toISOString())).toEqual(["2026-11-16T10:00:00.000Z"]);
		expect(runs.filter((r) => r.outcome === "missed")).toHaveLength(9); // 01:00 .. 09:00
		const commands = await f.db.owner(owner(), (tx) => tx.query("SELECT command_id FROM pim_app.accepted_commands WHERE command_id LIKE $1", [`sched:${id}:%`]));
		expect(commands.rowCount).toBe(1);
		expect((await f.app.schedules.tick(owner(), back))).toEqual({ fired: 0, missed: 0 });
		// Past the grace window nothing fires at all, and the schedule moves on.
		const late = new Date(new Date("2026-11-16T12:00:00Z").getTime() + FIRE_GRACE_MS + 60_000);
		expect(await f.app.schedules.tick(owner(), late)).toEqual({ fired: 0, missed: 2 });
	});

	it("wakes its agent with the schedule's label and id, makes one schedule for one call, and lists the label", async () => {
		const t0 = new Date("2026-11-16T00:00:00Z");
		const made = { kind: "cron" as const, spec: "0 9 * * *", prompt: "Brief me", label: "Morning brief", now: t0, target: "new_chat" as const, key: "call-1" };
		const id = await f.app.schedules.create(u.principal, made);
		expect(await f.app.schedules.create(u.principal, made)).toBe(id);
		expect((await f.app.schedules.list(u.principal)).filter((s) => s.id === id)).toMatchObject([{ label: "Morning brief", prompt: "Brief me" }]);
		await f.app.schedules.tick(owner(), new Date("2026-11-16T09:01:00Z"));
		const fired = await f.db.owner(owner(), (tx) => tx.query("SELECT payload->>'text' AS text, public_chat_id FROM pim_app.accepted_commands WHERE command_id LIKE $1", [`sched:${id}:%`]));
		expect(fired.rows[0].text).toBe(`[Scheduled task "Morning brief" ${id}] Brief me`);
		// Its chat is titled with the label.
		expect((await f.db.owner(owner(), (tx) => tx.query("SELECT title FROM pim_app.conversations WHERE public_chat_id = $1", [fired.rows[0].public_chat_id]))).rows[0].title).toBe("Morning brief");
	});

	it("records a one-shot that was missed, and stops a suspended owner's schedules", async () => {
		const id = await f.app.schedules.create(u.principal, { kind: "at", spec: "2026-11-01T08:00:00Z", prompt: "once", now: new Date("2026-10-30T00:00:00Z") });
		expect(await f.app.schedules.tick(owner(), new Date("2026-11-16T00:00:00Z"))).toEqual({ fired: 0, missed: 1 });
		expect((await f.app.schedules.runs(owner(), id)).map((r) => r.outcome)).toEqual(["missed"]);
		const v = await member(f.app, f.admin.principal, "vic");
		await f.app.schedules.create(v.principal, { kind: "delay", spec: "1000", prompt: "soon", now: new Date("2026-11-16T00:00:00Z") });
		await f.app.identity.setStatus(f.admin.principal, v.account.ownerId, "suspended");
		expect(await f.app.schedules.tick(v.account.ownerId, new Date("2026-11-16T00:00:02Z"))).toEqual({ fired: 0, missed: 0 });
	});
});

describe("durable tool operations and approvals", () => {
	const partitionId = "7d444840-9dc0-41b4-8b2c-3b0f0c4b8a11";
	const op = (idempotent: boolean, now?: Date) => f.app.operations.create(u.principal, { partitionId, taskId: "task_1", toolName: idempotent ? "web_fetch" : "http_request", capability: "http", idempotent, deadlineMs: 1000, ...(now ? { now } : {}) });

	it("sends a timed-out call the provider cannot de-duplicate to reconciliation and never retries it blind", async () => {
		const now = new Date("2026-11-16T00:00:00Z");
		const post = await op(false, now);
		const get = await op(true, now);
		expect(post).toMatchObject({ state: "pending", idempotencyKey: `pim-${post.operationId}`, receipt: null, earlySignal: null });
		await f.app.operations.start(owner(), post.operationId);
		await f.app.operations.start(owner(), get.operationId);
		expect(await f.app.operations.sweep(owner(), new Date(now.getTime() + 2000))).toEqual({ requeued: 1, needsReconciliation: 1 });
		expect((await f.app.operations.get(owner(), post.operationId))?.state).toBe("needs_reconciliation");
		await expect(f.app.operations.retry(owner(), post.operationId)).rejects.toMatchObject({ code: "retry_unsafe" });
		await expect(f.app.operations.start(owner(), post.operationId)).rejects.toMatchObject({ code: "bad_operation_state" });
		// The one whose provider honours the key retries under the same key.
		expect(await f.app.operations.retry(owner(), get.operationId)).toEqual({ idempotencyKey: get.idempotencyKey });
		// A person reconciles the other with what actually happened.
		await f.app.operations.complete(owner(), post.operationId, { status: 201 });
		expect(await f.app.operations.get(owner(), post.operationId)).toMatchObject({ state: "completed", receipt: { status: 201 } });
	});

	it("records cancellation as requested, confirmed or uncertain, and keeps an early signal for the parked task", async () => {
		const a = await op(false);
		await f.app.operations.start(owner(), a.operationId);
		await f.app.operations.cancel(owner(), a.operationId, "requested");
		expect((await f.app.operations.get(owner(), a.operationId))?.state).toBe("cancel_requested");
		await f.app.operations.recordEarlySignal(owner(), a.operationId, { decision: "deny" });
		await f.app.operations.cancel(owner(), a.operationId, "uncertain");
		expect(await f.app.operations.get(owner(), a.operationId)).toMatchObject({ state: "cancel_uncertain", earlySignal: { decision: "deny" } });
		const b = await op(false);
		await f.app.operations.cancel(owner(), b.operationId, "confirmed");
		expect((await f.app.operations.get(owner(), b.operationId))?.state).toBe("cancelled");
		await expect(f.app.operations.cancel(owner(), b.operationId, "requested")).rejects.toMatchObject({ code: "bad_operation_state" });
	});

	it("keeps the note a person gives with their decision", async () => {
		const agent: Principal = { kind: "agent", ownerId: OwnerId.parse(owner()), agentId: "dev" };
		await f.app.identity.authz.grantCoding(f.admin.principal, { ownerId: owner(), permissions: ["coding:push"], repositories: ["github.com/acme/*"] });
		const filed = await f.app.approvals.gate(agent, { action: "coding:push", resource: { repository: "github.com/acme/app" }, args: { summary: "Push" } });
		if (filed.outcome !== "waiting") throw new Error("expected a waiting approval");
		await f.app.approvals.decide(u.principal, filed.approvalId, false, "  Not this week.  ");
		expect((await f.db.owner(owner(), (tx) => tx.query("SELECT args FROM pim_app.approvals WHERE id = $1", [filed.approvalId]))).rows[0].args).toMatchObject({ summary: "Push", note: "Not this week." });
	});

	it("approves after 30 seconds what a person on the auto policy never answers, and leaves explicit ones waiting", async () => {
		const agent: Principal = { kind: "agent", ownerId: OwnerId.parse(owner()), agentId: "dev" };
		await f.app.identity.authz.grantCoding(f.admin.principal, { ownerId: owner(), permissions: ["coding:push"], repositories: ["github.com/acme/*"] });
		const resource = { repository: "github.com/acme/app" };
		const now = new Date("2026-11-17T00:00:00Z");
		const setPolicy = (value: string) => f.db.owner(owner(), (tx) => tx.query("INSERT INTO pim_app.owner_settings (owner_id, key, value) VALUES ($1, 'settings.approvalPolicy', $2) ON CONFLICT (owner_id, key) DO UPDATE SET value = $2", [owner(), JSON.stringify(value)]));
		await setPolicy("explicit");
		const waits = await f.app.approvals.gate(agent, { action: "coding:push", resource, now });
		await setPolicy("auto");
		const auto = await f.app.approvals.gate(agent, { action: "coding:push", resource, now });
		// Under auto, even a caller that would have waited ten minutes, and would have denied, gets the policy: approved after 30 seconds.
		const own = await f.app.approvals.gate(agent, { action: "coding:push", resource, timeoutMs: 600_000, onTimeout: "deny", now });
		if (waits.outcome !== "waiting" || auto.outcome !== "waiting" || own.outcome !== "waiting") throw new Error("expected waiting approvals");
		expect(await f.app.approvals.sweep(owner(), new Date(now.getTime() + 29_000))).toEqual({ denied: 0, approved: 0 });
		expect(await f.app.approvals.sweep(owner(), new Date(now.getTime() + 31_000))).toEqual({ denied: 0, approved: 2 });
		expect(await f.app.approvals.state(owner(), auto.approvalId)).toBe("timed_out_approved");
		expect(await f.app.approvals.state(owner(), own.approvalId)).toBe("timed_out_approved");
		expect(await f.app.approvals.state(owner(), waits.approvalId)).toBe("waiting"); // filed before the person chose auto
		await setPolicy("explicit");
	});

	it("applies approval timeouts: deny by default, approve only a call still waiting", async () => {
		const agent: Principal = { kind: "agent", ownerId: OwnerId.parse(owner()), agentId: "dev" };
		await f.app.identity.authz.grantCoding(f.admin.principal, { ownerId: owner(), permissions: ["coding:push"], repositories: ["github.com/acme/*"] });
		const resource = { repository: "github.com/acme/app" };
		const now = new Date("2026-11-16T00:00:00Z");
		const w1 = await f.app.approvals.gate(agent, { action: "coding:push", resource, timeoutMs: 1000, now });
		const w2 = await f.app.approvals.gate(agent, { action: "coding:push", resource, timeoutMs: 1000, onTimeout: "approve", now });
		const w3 = await f.app.approvals.gate(agent, { action: "coding:push", resource, timeoutMs: 1000, onTimeout: "approve", now });
		if (w1.outcome !== "waiting" || w2.outcome !== "waiting" || w3.outcome !== "waiting") throw new Error("expected waiting approvals");
		await f.app.approvals.decide(u.principal, w3.approvalId, false); // a person said no before the timeout
		expect(await f.app.approvals.sweep(owner(), new Date(now.getTime() + 5000))).toEqual({ denied: 1, approved: 1 });
		expect(await f.app.approvals.state(owner(), w1.approvalId)).toBe("timed_out_denied");
		expect(await f.app.approvals.state(owner(), w2.approvalId)).toBe("timed_out_approved");
		expect(await f.app.approvals.state(owner(), w3.approvalId)).toBe("denied"); // not flipped to approved by its policy
		await expect(f.app.approvals.decide(u.principal, w1.approvalId, true)).rejects.toMatchObject({ code: "approval_closed" });
		// An agent cannot approve its own request.
		await expect(f.app.approvals.decide(agent, w1.approvalId, true)).rejects.toMatchObject({ reason: "agent-scope" });
		// A standing approval lets the call through with no approval filed, and says which one.
		const standing = await f.app.identity.authz.grantStanding(f.admin.principal, { ownerId: owner(), action: "coding:push", scope: resource });
		expect(await f.app.approvals.gate(agent, { action: "coding:push", resource })).toEqual({ outcome: "allowed", viaStandingApproval: standing });
	});
});

describe("a chat that is Done", () => {
	const state = async (chat: string) =>
		(await rowsOf("SELECT archived_at IS NOT NULL AS done, response_at IS NOT NULL AND (read_at IS NULL OR read_at < response_at) AS unread FROM pim_app.conversations WHERE public_chat_id = $1", chat))[0];
	const done = async (title: string) => {
		const chat = await f.app.conversations.create(u.principal, { title });
		await f.app.conversations.markDone(u.principal, chat);
		await f.db.owner(owner(), (tx) => tx.query("UPDATE pim_app.conversations SET updated_at = now() - interval '3 days' WHERE public_chat_id = $1", [chat]));
		return chat;
	};

	it("clears the unread mark it had, and a reply that ends a turn afterwards marks nothing", async () => {
		const chat = await f.app.conversations.create(u.principal, { title: "scout" });
		await f.app.conversations.markResponse(owner(), chat, new Date(Date.now() - 5_000));
		expect(await state(chat)).toMatchObject({ done: false, unread: true });
		await f.app.conversations.markDone(u.principal, chat);
		expect(await state(chat)).toMatchObject({ done: true, unread: false });
		// The turn's reply is stored (`response_at` moves), and still marks nothing.
		await f.app.conversations.markResponse(owner(), chat);
		expect(await state(chat)).toMatchObject({ done: true, unread: false });
		expect((await rowsOf("SELECT response_at > now() - interval '1 minute' AS fresh FROM pim_app.conversations WHERE public_chat_id = $1", chat))[0]!.fresh).toBe(true);
		// A chat that is not Done is marked as before.
		const open = await f.app.conversations.create(u.principal, { title: "finding" });
		await f.app.conversations.markResponse(owner(), open);
		expect(await state(open)).toMatchObject({ done: false, unread: true });
	});

	it("is listed under Done and found by its id, and marking it Done twice changes nothing", async () => {
		const chat = await done("quiet");
		const first = (await rowsOf("SELECT archived_at FROM pim_app.conversations WHERE public_chat_id = $1", chat))[0]!.archived_at;
		await f.app.conversations.markDone(u.principal, chat);
		expect((await rowsOf("SELECT archived_at FROM pim_app.conversations WHERE public_chat_id = $1", chat))[0]!.archived_at).toEqual(first);
		expect((await f.app.conversations.list(owner(), { done: true, limit: 200 })).find((s) => s.id === chat)).toMatchObject({ done: true, archived: true });
		expect((await f.app.conversations.list(owner(), { done: false, limit: 200 })).some((s) => s.id === chat)).toBe(false);
	});

	it("is reopened by the person's message and by everything that wakes it: a retry, a schedule or trigger, a task's wake, an approval's decision", async () => {
		for (const kind of ["user_message", "retry_from", "trigger_fire", "task_wake", "approval_decision", "coding_wake"] as const) {
			const chat = await done(`wake-${kind}`);
			await f.app.conversations.admit(u.principal, { commandId: `wake-${kind}`, kind, chatId: chat, payload: { text: "hi" } });
			expect(await state(chat), kind).toMatchObject({ done: false });
			// It is listed again as active today, not Done again by age.
			expect((await rowsOf("SELECT updated_at > now() - interval '1 minute' AS fresh FROM pim_app.conversations WHERE public_chat_id = $1", chat))[0]!.fresh, kind).toBe(true);
		}
		// Stopping it, or changing its queue, is not waking it.
		const chat = await done("stopped");
		await f.app.conversations.admit(u.principal, { commandId: "stop-done", kind: "abort", chatId: chat });
		expect(await state(chat)).toMatchObject({ done: true });
	});

	it("does not bump updated_at when sending or retrying in an already-open chat until a final reply is delivered", async () => {
		const chat = await f.app.conversations.create(u.principal, { title: "steady" });
		const earlier = new Date(Date.now() - 600_000);
		await f.db.owner(owner(), (tx) => tx.query("UPDATE pim_app.conversations SET updated_at = $2 WHERE public_chat_id = $1", [chat, earlier]));
		await f.app.conversations.admit(u.principal, { commandId: "steady-msg", kind: "user_message", chatId: chat, payload: { text: "keep working" } });
		const afterMsg = (await rowsOf("SELECT updated_at FROM pim_app.conversations WHERE public_chat_id = $1", chat))[0]!.updated_at as Date;
		expect(afterMsg.getTime()).toBe(earlier.getTime());
		const replied = new Date();
		await f.app.conversations.markResponse(owner(), chat, replied);
		const afterReply = (await rowsOf("SELECT updated_at FROM pim_app.conversations WHERE public_chat_id = $1", chat))[0]!.updated_at as Date;
		expect(afterReply.getTime()).toBeGreaterThanOrEqual(replied.getTime() - 1);
	});

	it("is reopened when a task it handed out answers", async () => {
		const requester = await done("requester");
		await f.app.conversations.admit(u.principal, { commandId: "d-done", kind: "delegate", chatId: requester, payload: { tasks: [{ text: "look" }], fromName: "Pim" } });
		// Handing a task out is the agent's own doing in the chat; it marks itself Done afterwards, as a background run does.
		await f.app.conversations.markDone(u.principal, requester);
		expect(await state(requester)).toMatchObject({ done: true });
		const taskId = (await rowsOf("SELECT task_id FROM pim_app.tasks WHERE started_by = $1", requester))[0]!.task_id as string;
		await f.app.conversations.updateTask(u.principal, taskId, "completed", "found it");
		expect(await state(requester)).toMatchObject({ done: false });
	});

	it("is reopened by a wake made outside the command ledger (`Conversations.reopen`), and not when it was carried on", async () => {
		const chat = await done("coding");
		await f.app.conversations.reopen(owner(), chat);
		expect(await state(chat)).toMatchObject({ done: false });
		const old = await f.app.conversations.create(u.principal, { title: "old" });
		await f.app.conversations.handoff(u.principal, old, "summary");
		await f.app.conversations.reopen(owner(), old);
		expect(await state(old)).toMatchObject({ done: true });
	});
});
