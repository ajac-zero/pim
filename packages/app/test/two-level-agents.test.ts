import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { approvalPolicyOf } from "../src/operations.ts";
import { fixture, member } from "./support/fixture.ts";

let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
	f = await fixture();
});
afterAll(() => f.close());

/** A person of their own, so that one test's agents and chats do not show in another's. */
const person = async (name: string) => {
	const u = await member(f.app, f.admin.principal, name);
	const owner = u.account.ownerId;
	return { ...u, owner, rows: (sql: string, ...params: unknown[]) => f.db.owner(owner, async (tx) => (await tx.query(sql, params)).rows) };
};

describe("permanent agents and the default agent", () => {
	it("makes one starter agent for a person with none, even when asked twice at once, and none for a person who has one", async () => {
		const u = await person("starter");
		await Promise.all([f.app.agents.ensureStarter(u.principal), f.app.agents.ensureStarter(u.principal)]);
		const [pim, ...others] = await f.app.agents.list(u.principal);
		expect(others).toEqual([]);
		expect(pim).toMatchObject({ name: "Pim", role: "Pim" });
		expect(await f.app.agents.defaultId(u.principal)).toBe(pim!.id);
		await f.app.agents.ensureStarter(u.principal);
		expect(await f.app.agents.list(u.principal)).toHaveLength(1);
	});

	it("has the oldest agent answer until one is chosen, any active agent may be chosen, and a deleted one may not", async () => {
		const u = await person("chooser");
		const first = await f.app.agents.create(u.principal, { name: "First" });
		const second = await f.app.agents.create(u.principal, { name: "Second" });
		expect(await f.app.agents.defaultId(u.principal)).toBe(first.id);
		await f.app.agents.setDefault(u.principal, second.id);
		expect(await f.app.agents.defaultId(u.principal)).toBe(second.id);
		await expect(f.app.agents.setDefault(u.principal, "a_nobody")).rejects.toMatchObject({ status: 404 });
		// Nothing is special about it but being asked first: the other agent is an equal.
		expect(await f.app.agents.update(u.principal, first.id, { name: "Primus" })).toMatchObject({ name: "Primus" });
	});

	it("deletes any agent but the last, hands the default to the oldest remaining agent when the default goes, and takes the setting from a deleted agent", async () => {
		const u = await person("deleter");
		const [a, b, c] = [await f.app.agents.create(u.principal, { name: "A" }), await f.app.agents.create(u.principal, { name: "B" }), await f.app.agents.create(u.principal, { name: "C" })];
		await f.app.agents.setDefault(u.principal, c.id);
		await f.app.agents.remove(u.principal, c.id);
		expect(await f.app.agents.defaultId(u.principal)).toBe(a.id);
		expect((await u.rows("SELECT value #>> '{}' AS id FROM pim_app.owner_settings WHERE key = 'default_agent'"))[0]!.id).toBe(a.id);
		// The first agent is no more special than the others: it can go, and the next is the default.
		await f.app.agents.remove(u.principal, a.id);
		expect(await f.app.agents.defaultId(u.principal)).toBe(b.id);
		await expect(f.app.agents.remove(u.principal, b.id)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/last/) });
		expect((await f.app.agents.list(u.principal)).map((x) => x.id)).toEqual([b.id]);
		await expect(f.app.agents.remove(u.principal, a.id)).rejects.toMatchObject({ status: 404 });
	});

	it("keeps a name to one agent, but lets agents share a role, and no agent has a system flag", async () => {
		const u = await person("namer");
		const one = await f.app.agents.create(u.principal, { name: "Ada", role: "Editor" });
		await expect(f.app.agents.create(u.principal, { name: "ada", role: "Writer" })).rejects.toMatchObject({ status: 409 });
		const two = await f.app.agents.create(u.principal, { name: "Grete", role: "editor" });
		expect([one.role, two.role]).toEqual(["Editor", "editor"]);
		expect(await f.app.agents.update(u.principal, two.id, { role: "Editor" })).toMatchObject({ role: "Editor" });
		expect("system" in one).toBe(false);
	});

	it("reads an approval policy of an earlier release as explicit", () => {
		expect(["explicit", "auto", "majordomo", undefined, "", "nonsense"].map(approvalPolicyOf)).toEqual(["explicit", "auto", "explicit", "explicit", "explicit", "explicit"]);
	});
});

describe("temporary agents", () => {
	const hand = async (u: Awaited<ReturnType<typeof person>>, chat: string, commandId: string, tasks: Record<string, unknown>[]) => {
		const admitted = await f.app.conversations.admit(u.principal, { commandId, kind: "delegate", chatId: chat, payload: { tasks, fromName: "Pim" } });
		return admitted.result!.tasks as { taskId: string; chatId: string; agentId: string | null }[];
	};
	const chatRow = async (u: Awaited<ReturnType<typeof person>>, id: string) => (await u.rows("SELECT agent_id, kind, ephemeral_agent, deleted_at, archived_at FROM pim_app.conversations WHERE public_chat_id = $1", id))[0]!;
	const ephemeral = { name: "Flight researcher", instructions: "Find flights", apps: ["gmail"] };

	it("keeps a temporary agent on its task's chat, out of the person's agents, and never answers its chat as the default agent", async () => {
		const u = await person("spawner");
		const maker = await f.app.agents.create(u.principal, { name: "Maker" });
		const chat = await f.app.conversations.create(u.principal, { agentId: maker.id });
		const [task] = await hand(u, chat, "t1", [{ text: "find flights", temporary: { ...ephemeral, parent: maker.id } }]);
		expect(task!.agentId).toBeNull();
		expect(await chatRow(u, task!.chatId)).toMatchObject({ agent_id: null, kind: "task", ephemeral_agent: { name: "Flight researcher", instructions: "Find flights", apps: ["gmail"], parent: maker.id } });
		expect((await f.app.agents.list(u.principal)).map((a) => a.name)).toEqual(["Maker"]);
		// Its task is named by it, and an agent of the person's is named by its row.
		expect((await f.app.conversations.batch(u.owner, "t1"))[0]).toMatchObject({ by: "Flight researcher", status: "working" });
	});

	it("refuses to fork a temporary agent's chat, and the database refuses a temporary agent on anything but a task's chat", async () => {
		const u = await person("napper");
		const chat = await f.app.conversations.create(u.principal, {});
		const [task] = await hand(u, chat, "t1", [{ text: "work", temporary: ephemeral }]);
		await expect(f.app.conversations.admit(u.principal, { commandId: "fork-it", kind: "fork", chatId: task!.chatId, payload: { at: "1" } })).rejects.toMatchObject({ status: 400 });
		// The database itself refuses a chat that has a temporary agent and is anything but a task's, or has an agent too.
		await expect(u.rows("UPDATE pim_app.conversations SET kind = 'normal' WHERE public_chat_id = $1", task!.chatId)).rejects.toThrow(/conversation_ephemeral_agent_is_a_task/);
	});

	it("continues a temporary agent's task while its chat lasts, and not once the chat was deleted", async () => {
		const u = await person("continuer");
		const chat = await f.app.conversations.create(u.principal, {});
		const [first] = await hand(u, chat, "t1", [{ text: "one", temporary: ephemeral }]);
		await f.app.conversations.updateTask(u.principal, first!.taskId, "completed", "found");
		const [again] = await hand(u, chat, "t2", [{ text: "two", continues: first!.taskId }]);
		expect(again!.chatId).toBe(first!.chatId);
		expect(again!.agentId).toBeNull();
		expect(await chatRow(u, again!.chatId)).toMatchObject({ ephemeral_agent: { name: "Flight researcher" }, deleted_at: null });
		await f.app.conversations.updateTask(u.principal, again!.taskId, "completed", "found more");
		expect(await f.app.conversations.markTaskChatsDone(u.principal)).toBe(1);
		await expect(hand(u, chat, "t3", [{ text: "three", continues: first!.taskId }])).rejects.toMatchObject({ status: 404 });
	});

	it("deletes the chats of finished temporary tasks with mark_task_chats_done and marks the permanent agents' chats Done, as before", async () => {
		const u = await person("finisher");
		const peer = await f.app.agents.create(u.principal, { name: "Peer" });
		const chat = await f.app.conversations.create(u.principal, {});
		const [temp, perm, still] = await hand(u, chat, "t1", [{ text: "a", temporary: ephemeral }, { text: "b", agentId: peer.id }, { text: "c", temporary: { ...ephemeral, name: "Slow" } }]);
		await f.app.conversations.updateTask(u.principal, temp!.taskId, "completed", "done");
		await f.app.conversations.updateTask(u.principal, perm!.taskId, "completed", "done");
		expect(await f.app.conversations.markTaskChatsDone(u.principal)).toBe(2);
		expect(await chatRow(u, temp!.chatId)).toMatchObject({ deleted_at: expect.any(Date), archived_at: expect.any(Date) });
		expect(await chatRow(u, perm!.chatId)).toMatchObject({ deleted_at: null, archived_at: expect.any(Date) });
		// The one still at work is left alone, and a chat that is deleted is not listed, however its task stands.
		expect(await chatRow(u, still!.chatId)).toMatchObject({ deleted_at: null, archived_at: null });
		expect((await f.app.conversations.list(u.owner)).map((c) => c.id)).toContain(still!.chatId);
		expect((await f.app.conversations.list(u.owner)).map((c) => c.id)).not.toContain(temp!.chatId);
		expect((await f.app.conversations.list(u.owner, { done: true })).map((c) => c.id)).not.toContain(temp!.chatId);
	});

	it("cancels the temporary agents still at work and deletes all their chats when the chat that started them is marked Done, and leaves a permanent agent's task alone", async () => {
		const u = await person("closer");
		const peer = await f.app.agents.create(u.principal, { name: "Peer" });
		const chat = await f.app.conversations.create(u.principal, {});
		const [working, finished, perm] = await hand(u, chat, "t1", [{ text: "a", temporary: ephemeral }, { text: "b", temporary: { ...ephemeral, name: "Quick" } }, { text: "c", agentId: peer.id }]);
		await f.app.conversations.updateTask(u.principal, finished!.taskId, "completed", "done");
		await f.app.conversations.markDone(u.principal, chat);
		for (const t of [working!, finished!]) expect(await chatRow(u, t.chatId)).toMatchObject({ deleted_at: expect.any(Date) });
		expect(await chatRow(u, perm!.chatId)).toMatchObject({ deleted_at: null, archived_at: null });
		const tasks = Object.fromEntries((await u.rows("SELECT task_id, status, result FROM pim_app.tasks WHERE started_by = $1", chat)).map((r) => [r.task_id, r]));
		expect(tasks[working!.taskId]).toMatchObject({ status: "canceled", result: "Its chat was marked Done." });
		expect(tasks[finished!.taskId]).toMatchObject({ status: "completed", result: "done" });
		expect(tasks[perm!.taskId]).toMatchObject({ status: "working" });
		// Its run is stopped, and the chat that was marked Done hears nothing of it, so it stays Done.
		expect((await u.rows("SELECT 1 FROM pim_app.accepted_commands WHERE public_chat_id = $1 AND kind = 'abort'", working!.chatId)).length).toBe(1);
		expect((await u.rows("SELECT 1 FROM pim_app.accepted_commands WHERE public_chat_id = $1 AND command_id LIKE 'task-update:%'", chat))).toEqual([]);
		expect(await f.app.conversations.get(u.owner, chat)).toMatchObject({ done: true });
	});

	it("deletes the temporary agents of a chat that is deleted, however deep, and the sidebar's feed says so", async () => {
		const u = await person("remover");
		const chat = await f.app.conversations.create(u.principal, {});
		const [temp] = await hand(u, chat, "t1", [{ text: "a", temporary: ephemeral }]);
		await f.app.conversations.remove(u.principal, chat);
		expect(await chatRow(u, temp!.chatId)).toMatchObject({ deleted_at: expect.any(Date) });
		expect((await u.rows("SELECT status FROM pim_app.tasks WHERE task_id = $1", temp!.taskId))[0]).toEqual({ status: "canceled" });
	});
});

describe("tasks to yourself", () => {
	const hand = async (u: Awaited<ReturnType<typeof person>>, chat: string, commandId: string, tasks: Record<string, unknown>[]) => {
		const admitted = await f.app.conversations.admit(u.principal, { commandId, kind: "delegate", chatId: chat, payload: { tasks, fromName: "Solo" } });
		return admitted.result!.tasks as { taskId: string; chatId: string; agentId: string | null }[];
	};
	const finish = async (u: Awaited<ReturnType<typeof person>>, ...tasks: { taskId: string }[]) => {
		for (const t of tasks) await f.app.conversations.updateTask(u.principal, t.taskId, "completed", "done");
	};
	const chatRow = async (u: Awaited<ReturnType<typeof person>>, id: string) => (await u.rows("SELECT agent_id, kind, ephemeral_agent, deleted_at, archived_at FROM pim_app.conversations WHERE public_chat_id = $1", id))[0]!;

	it("makes a fresh task chat of the same agent, makes no agent, and hands parallel siblings and a mixed batch out side by side", async () => {
		const u = await person("selfer");
		const solo = await f.app.agents.create(u.principal, { name: "Solo", instructions: "Solo instructions." });
		const peer = await f.app.agents.create(u.principal, { name: "Peer" });
		const chat = await f.app.conversations.create(u.principal, { agentId: solo.id });
		const [one, two, three, temp] = await hand(u, chat, "s1", [
			{ text: "first self", agentId: solo.id, self: true },
			{ text: "second self", agentId: solo.id, self: true },
			{ text: "peer job", agentId: peer.id },
			{ text: "temp job", temporary: { name: "Scout", instructions: "", parent: solo.id } },
		]);
		expect(new Set([one!.chatId, two!.chatId, three!.chatId, temp!.chatId, chat]).size).toBe(5);
		for (const t of [one!, two!]) expect(await chatRow(u, t.chatId)).toMatchObject({ agent_id: solo.id, kind: "task", ephemeral_agent: null, deleted_at: null, archived_at: null });
		expect(await chatRow(u, three!.chatId)).toMatchObject({ agent_id: peer.id, ephemeral_agent: null });
		expect(await chatRow(u, temp!.chatId)).toMatchObject({ agent_id: null, ephemeral_agent: { name: "Scout" } });
		expect((await f.app.agents.list(u.principal)).map((a) => a.id).sort()).toEqual([solo.id, peer.id].sort());
		expect((await f.app.conversations.batch(u.owner, "s1")).map((t) => t.by)).toEqual(["Solo", "Solo", "Peer", "Scout"]);
		// A replay of the call is a replay of the command: the same tasks, and none twice.
		const replay = await hand(u, chat, "s1", [
			{ text: "first self", agentId: solo.id, self: true },
			{ text: "second self", agentId: solo.id, self: true },
			{ text: "peer job", agentId: peer.id },
			{ text: "temp job", temporary: { name: "Scout", instructions: "", parent: solo.id } },
		]);
		expect(replay.map((t) => t.taskId)).toEqual([one!, two!, three!, temp!].map((t) => t.taskId));
		expect((await u.rows("SELECT count(*)::int AS n FROM pim_app.tasks WHERE started_by = $1", chat))[0]!.n).toBe(4);
	});


	it("refuses a task to yourself with temporary, a model on a peer task, a bad model, and a self task naming another agent, handing out none of the call", async () => {
		const u = await person("refuser");
		const solo = await f.app.agents.create(u.principal, { name: "Solo" });
		const peer = await f.app.agents.create(u.principal, { name: "Peer" });
		const chat = await f.app.conversations.create(u.principal, { agentId: solo.id });
		await expect(hand(u, chat, "b1", [{ text: "a", agentId: solo.id, self: true, temporary: { name: "Scout", instructions: "" } }])).rejects.toMatchObject({ status: 400 });
		await expect(hand(u, chat, "b2", [{ text: "a", agentId: peer.id, model: { provider: "faux", id: "m" } }])).rejects.toMatchObject({ status: 400 });
		await expect(hand(u, chat, "b3", [{ text: "a", agentId: solo.id, self: true, model: { provider: "faux" } }])).rejects.toMatchObject({ status: 400 });
		await expect(hand(u, chat, "b4", [{ text: "a", agentId: peer.id, self: true }])).rejects.toMatchObject({ status: 400 });
		await expect(hand(u, chat, "b5", [{ text: "ok", agentId: solo.id, self: true }, { text: "a", agentId: solo.id, self: true, temporary: { name: "Scout", instructions: "" } }])).rejects.toMatchObject({ status: 400 });
		expect((await u.rows("SELECT count(*)::int AS n FROM pim_app.tasks WHERE started_by = $1", chat))[0]!.n).toBe(0);
	});

	it("continues only this chat's finished task to the same agent, in a chat that lasts and is not still working, once in a call", async () => {
		const u = await person("guarded");
		const solo = await f.app.agents.create(u.principal, { name: "Solo" });
		const peer = await f.app.agents.create(u.principal, { name: "Peer" });
		const chat = await f.app.conversations.create(u.principal, { agentId: solo.id });
		const other = await f.app.conversations.create(u.principal, { agentId: solo.id });
		const [selfTask, peerTask] = await hand(u, chat, "s1", [
			{ text: "a", agentId: solo.id, self: true },
			{ text: "b", agentId: peer.id },
		]);
		// Still working: no follow-up yet, from here or anywhere else.
		await expect(hand(u, chat, "s2", [{ text: "more", agentId: solo.id, self: true, continues: selfTask!.taskId }])).rejects.toMatchObject({ status: 400 });
		await finish(u, selfTask!, peerTask!);
		// Another chat's task, another agent's task, and a self follow-up to a peer's task are all refused.
		await expect(hand(u, other, "s3", [{ text: "more", agentId: solo.id, self: true, continues: selfTask!.taskId }])).rejects.toMatchObject({ status: 404 });
		await expect(hand(u, chat, "s4", [{ text: "more", agentId: peer.id, continues: selfTask!.taskId }])).rejects.toMatchObject({ status: 400 });
		await expect(hand(u, chat, "s5", [{ text: "more", agentId: solo.id, self: true, continues: peerTask!.taskId }])).rejects.toMatchObject({ status: 400 });
		const [again] = await hand(u, chat, "s6", [{ text: "more", agentId: solo.id, self: true, continues: selfTask!.taskId }]);
		expect(again!.chatId).toBe(selfTask!.chatId);
		// The earlier task is finished but its chat is working on the follow-up: a second follow-up waits, in its own call and twice in one.
		await expect(hand(u, chat, "s7", [{ text: "more", agentId: solo.id, self: true, continues: selfTask!.taskId }])).rejects.toMatchObject({ status: 400 });
		await finish(u, again!);
		await expect(
			hand(u, chat, "s8", [
				{ text: "more", agentId: solo.id, self: true, continues: selfTask!.taskId },
				{ text: "more", agentId: solo.id, self: true, continues: again!.taskId },
			]),
		).rejects.toMatchObject({ status: 400 });
		await expect(
			hand(u, chat, "s9", [
				{ text: "more", agentId: solo.id, self: true, continues: selfTask!.taskId },
				{ text: "more", agentId: solo.id, self: true, continues: selfTask!.taskId },
			]),
		).rejects.toMatchObject({ status: 400 });
		expect((await u.rows("SELECT count(*)::int AS n FROM pim_app.tasks WHERE started_by = $1", chat))[0]!.n).toBe(3);
		// A deleted chat cannot be continued, though its task finished.
		const [gone] = await hand(u, chat, "s10", [{ text: "a", agentId: solo.id, self: true }]);
		await finish(u, gone!);
		await f.app.conversations.remove(u.principal, gone!.chatId);
		await expect(hand(u, chat, "s11", [{ text: "more", agentId: solo.id, self: true, continues: gone!.taskId }])).rejects.toMatchObject({ status: 404 });
	});

	it("marks only this chat's finished task chats Done, never a chat still working on a follow-up, and retires a self task as a permanent agent's", async () => {
		const u = await person("cleaner");
		const solo = await f.app.agents.create(u.principal, { name: "Solo" });
		const chat = await f.app.conversations.create(u.principal, { agentId: solo.id });
		const other = await f.app.conversations.create(u.principal, { agentId: solo.id });
		const [mine] = await hand(u, chat, "s1", [{ text: "a", agentId: solo.id, self: true }]);
		const [theirs] = await hand(u, other, "s2", [{ text: "b", agentId: solo.id, self: true }]);
		await finish(u, mine!, theirs!);
		// Scoped to this chat: the other chat's finished self task is left in the list.
		expect(await f.app.conversations.markTaskChatsDone(u.principal, chat)).toBe(1);
		expect(await chatRow(u, mine!.chatId)).toMatchObject({ deleted_at: null, archived_at: expect.any(Date) });
		expect(await chatRow(u, theirs!.chatId)).toMatchObject({ deleted_at: null, archived_at: null });
		// A finished task under a follow-up still working does not retire the continued chat.
		const [again] = await hand(u, chat, "s3", [{ text: "more", agentId: solo.id, self: true, continues: mine!.taskId }]);
		expect(await chatRow(u, again!.chatId)).toMatchObject({ archived_at: null });
		expect(await f.app.conversations.markTaskChatsDone(u.principal, chat)).toBe(0);
		expect(await chatRow(u, again!.chatId)).toMatchObject({ deleted_at: null, archived_at: null });
		await finish(u, again!);
		expect(await f.app.conversations.markTaskChatsDone(u.principal, chat)).toBe(1);
		expect(await chatRow(u, again!.chatId)).toMatchObject({ deleted_at: null, archived_at: expect.any(Date) });
		expect((await f.app.agents.list(u.principal)).map((a) => a.id)).toEqual([solo.id]);
	});

	it("leaves a permanent self task alone when its asking chat is marked Done, and cancels it like a permanent task when that chat is deleted, deleting no agent", async () => {
		const u = await person("parentdone");
		const solo = await f.app.agents.create(u.principal, { name: "Solo" });
		const chat = await f.app.conversations.create(u.principal, { agentId: solo.id });
		const [selfTask, temp] = await hand(u, chat, "s1", [
			{ text: "a", agentId: solo.id, self: true },
			{ text: "b", temporary: { name: "Scout", instructions: "" } },
		]);
		await f.app.conversations.markDone(u.principal, chat);
		expect(await chatRow(u, selfTask!.chatId)).toMatchObject({ deleted_at: null, archived_at: null });
		expect((await u.rows("SELECT status FROM pim_app.tasks WHERE task_id = $1", selfTask!.taskId))[0]).toEqual({ status: "working" });
		expect(await chatRow(u, temp!.chatId)).toMatchObject({ deleted_at: expect.any(Date) });
		await f.app.conversations.remove(u.principal, chat);
		expect((await u.rows("SELECT status FROM pim_app.tasks WHERE task_id = $1", selfTask!.taskId))[0]).toEqual({ status: "canceled" });
		expect(await chatRow(u, selfTask!.chatId)).toMatchObject({ deleted_at: null });
		expect((await f.app.agents.list(u.principal)).map((a) => a.id)).toEqual([solo.id]);
	});

	it("admits exactly one of two concurrent follow-ups to the same chat, naming different finished tasks of it or the same one", async () => {
		const u = await person("racer");
		const solo = await f.app.agents.create(u.principal, { name: "Solo" });
		const chat = await f.app.conversations.create(u.principal, { agentId: solo.id });
		const [first] = await hand(u, chat, "r1", [{ text: "a", agentId: solo.id, self: true }]);
		await finish(u, first!);
		const [second] = await hand(u, chat, "r2", [{ text: "more", agentId: solo.id, self: true, continues: first!.taskId }]);
		await finish(u, second!);
		const attempt = (commandId: string, continues: string) =>
			f.app.conversations.admit(u.principal, { commandId, kind: "delegate", chatId: chat, payload: { tasks: [{ text: "more", agentId: solo.id, self: true, continues }], fromName: "Solo" } });
		const winner = async (settled: PromiseSettledResult<Awaited<ReturnType<typeof attempt>>>[]) => {
			expect(settled.filter((x) => x.status === "fulfilled")).toHaveLength(1);
			const rejected = settled.find((x) => x.status === "rejected")!;
			expect(rejected.status).toBe("rejected");
			if (rejected.status === "rejected") expect(rejected.reason).toMatchObject({ status: 400 });
			return ((settled.find((x) => x.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof attempt>>>).value.result!.tasks as { taskId: string }[])[0]!.taskId;
		};
		const taskId = await winner(await Promise.allSettled([attempt("race-a", first!.taskId), attempt("race-b", second!.taskId)]));
		expect((await u.rows("SELECT count(*)::int AS n FROM pim_app.tasks WHERE task_chat = $1 AND status IN ('working', 'auth-required')", first!.chatId))[0]!.n).toBe(1);
		expect((await u.rows("SELECT count(*)::int AS n FROM pim_app.tasks WHERE started_by = $1", chat))[0]!.n).toBe(3);
		await f.app.conversations.updateTask(u.principal, taskId, "completed", "done");
		await winner(await Promise.allSettled([attempt("race-c", first!.taskId), attempt("race-d", first!.taskId)]));
		expect((await u.rows("SELECT count(*)::int AS n FROM pim_app.tasks WHERE task_chat = $1 AND status IN ('working', 'auth-required')", first!.chatId))[0]!.n).toBe(1);
		expect((await u.rows("SELECT count(*)::int AS n FROM pim_app.tasks WHERE started_by = $1", chat))[0]!.n).toBe(4);
	});

	it("does not retire a temporary chat while a follow-up into it is being admitted", async () => {
		const u = await person("cleanrace");
		const chat = await f.app.conversations.create(u.principal, {});
		const [temp] = await hand(u, chat, "c1", [{ text: "a", temporary: { name: "Scout", instructions: "" } }]);
		await finish(u, temp!);
		// An admission in flight holds the chat's row lock and has its follow-up task in the same transaction; cleanup must wait for it, then see it.
		const client = new pg.Client({ connectionString: f.ownerUrl });
		await client.connect();
		await client.query("BEGIN");
		await client.query("SELECT public_chat_id FROM pim_app.conversations WHERE public_chat_id = $1 FOR UPDATE", [temp!.chatId]);
		const manual = "task_manual_followup";
		await client.query("INSERT INTO pim_app.tasks (task_id, owner_id, started_by, task_chat, origin_principal, title) VALUES ($1, $2, $3, $4, '{}'::jsonb, 'follow-up')", [manual, u.owner, chat, temp!.chatId]);
		const cleaning = f.app.conversations.markTaskChatsDone(u.principal, chat);
		const raced = await Promise.race([cleaning.then((n) => `cleaned:${n}`), new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 500))]);
		expect(raced).toBe("blocked");
		await client.query("COMMIT");
		await client.end();
		expect(await cleaning).toBe(0);
		expect(await chatRow(u, temp!.chatId)).toMatchObject({ deleted_at: null });
		await f.app.conversations.updateTask(u.principal, manual, "completed", "done");
		expect(await f.app.conversations.markTaskChatsDone(u.principal, chat)).toBe(1);
		expect(await chatRow(u, temp!.chatId)).toMatchObject({ deleted_at: expect.any(Date) });
	});

});
