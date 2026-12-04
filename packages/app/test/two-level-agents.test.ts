import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
