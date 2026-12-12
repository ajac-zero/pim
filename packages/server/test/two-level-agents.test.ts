// Permanent agents are peers and a temporary agent is a chat's own: what the database tells the Runner of each (its context, its roster, its connectors, its memory), what the sidebar's feed
// says of it, which chats the memory nap reads, which tools its chat has, and what migration 0726 made of the majordomo and Pimbot that an earlier release left. Over a real PostgreSQL with every migration.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { App } from "@pim/app/app";
import { connect } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import { OwnerId } from "@pim/contracts/identity";
import { THINKING_LEVELS } from "@pim/shared/thinking";
import { ADMIN_TOOL_NAMES, operatorRefusal } from "../src/admin-tools.ts";
import { chatToolLimits, TEMPORARY_HIDDEN, WORKER_HIDDEN } from "../src/agent-tools.ts";
import { HOSTOPS_TOOL_NAMES } from "../src/hostops/tools.ts";
import { createStack, type Stack } from "./support/stack.ts";

let stack: Stack;
let app: App;
let admin: { ownerId: string; principal: ReturnType<typeof principalOf> };
let n = 0;

const principalOf = (ownerId: string, role: "admin" | "member" = "member") => ({ kind: "user" as const, ownerId: OwnerId.parse(ownerId), role, sessionId: "s" });
const agentPrincipal = (ownerId: string, agentId: string) => ({ kind: "agent" as const, ownerId: OwnerId.parse(ownerId), agentId });

beforeAll(async () => {
	stack = await createStack();
	app = new App(connect(stack.url("gate"), 4), new MemoryObjectStore());
	const account = await app.identity.register({ username: "boss", bootstrap: await app.identity.issueClaim("bootstrap", null, 3_600_000) });
	admin = { ownerId: account.ownerId, principal: principalOf(account.ownerId, "admin") };
	await app.identity.setRegistrationOpen(admin.principal, true);
});
afterAll(async () => {
	await app?.db.end();
	await stack?.drop();
});

/** A member of their own, so that one test's agents and chats do not show in another's. */
async function person() {
	const account = await app.identity.register({ username: `person${++n}` });
	const owner = account.ownerId;
	const principal = principalOf(owner);
	const rows = (sql: string, ...params: unknown[]) => app.db.owner(owner, async (tx) => (await tx.query(sql, params)).rows);
	/** A function the Runner calls, as the Runner does: under row-level security, which the default agent's lookup relies on. */
	const rpc = async (fn: string, ...params: unknown[]) => (await stack.runtime.read<{ r: any }>(owner, `SELECT pim_app.${fn} AS r`, params)).rows[0]!.r;
	const hand = async (chat: string, commandId: string, tasks: Record<string, unknown>[]) =>
		((await app.conversations.admit(principal, { commandId, kind: "delegate", chatId: chat, payload: { tasks, fromName: "Pim" } })).result!.tasks as { taskId: string; chatId: string }[]);
	return { owner, principal, rows, rpc, hand };
}
type Person = Awaited<ReturnType<typeof person>>;
const context = (u: Person, chat: string | null) => u.rpc("runner_context($1, $2)", u.owner, chat);
const roster = (u: Person, chat: string | null) => u.rpc("runner_agents($1, $2, 3)", u.owner, chat);

describe("what the Runner reads of a chat", () => {
	it("answers a chat with no agent as the default agent, and a chat of an agent as that agent, with no agent special in what either reads", async () => {
		const u = await person();
		const first = await app.agents.create(u.principal, { name: "First" });
		const second = await app.agents.create(u.principal, { name: "Second" });
		const bare = await app.conversations.create(u.principal, {});
		expect((await context(u, bare)).agent).toMatchObject({ id: first.id });
		await app.agents.setDefault(u.principal, second.id);
		const c = await context(u, bare);
		expect(c.agent).toMatchObject({ id: second.id, name: "Second" });
		expect("majordomo" in c.agent).toBe(false);
		expect((await context(u, await app.conversations.create(u.principal, { agentId: first.id }))).agent).toMatchObject({ id: first.id });
		// With no agent at all the chat is nobody's, and still has its context.
		const nobody = await person();
		expect((await context(nobody, await app.conversations.create(nobody.principal, {}))).agent).toBeNull();
	});

	it("gives an agent its own scope, the named scopes it was given and everyone's, and never another agent's own, a migrated agent's private scope included", async () => {
		const u = await person();
		const one = await app.agents.create(u.principal, { name: "One" });
		const two = await app.agents.create(u.principal, { name: "Two" });
		const work = await app.memories.createScope(u.principal, "Work");
		await app.agents.update(u.principal, two.id, { memoryScopes: [work] });
		await u.rows("UPDATE pim_app.agents SET config = config || '{\"memoryScope\":\"private\"}'::jsonb WHERE id = $1", one.id);
		expect(await app.agents.memoryOf(u.principal, one.id)).toEqual({ own: "private", reads: ["private", "everyone"] });
		expect(await app.agents.memoryOf(u.principal, two.id)).toEqual({ own: `agent-${two.id}`, reads: [`agent-${two.id}`, work, "everyone"] });
		expect((await app.agents.memoryOf(u.principal, null)).reads).toEqual(["private", "everyone"]);
		for (const scope of ["private", `agent-${two.id}`, `agent-${one.id}`, work, "everyone", "former"]) await app.memories.remember(u.principal, scope, `in ${scope}`, "x");
		const scopesIn = async (agent: string) => (await context(u, await app.conversations.create(u.principal, { agentId: agent }))).memories.map((m: { scope: string }) => m.scope).sort();
		// What each chat's prompt shows is what `memoryOf` says it reads: not `agent-<one>`, which One never wrote to, and nobody's `former`.
		expect(await scopesIn(one.id)).toEqual(["everyone", "private"]);
		expect(await scopesIn(two.id)).toEqual([work, `agent-${two.id}`, "everyone"].sort());
	});

	it("keeps a temporary agent's chat out of the default agent: no agent, no memory, no roster, the connectors it was given under its maker's permissions", async () => {
		const u = await person();
		const maker = await app.agents.create(u.principal, { name: "Maker", apps: ["calendar"] });
		await app.memories.remember(u.principal, "everyone", "Tea", "black");
		await app.memories.remember(u.principal, `agent-${maker.id}`, "Secret", "x");
		const chat = await app.conversations.create(u.principal, { agentId: maker.id });
		const [task] = await u.hand(chat, "t1", [{ text: "find flights", temporary: { name: "Flight researcher", instructions: "Find flights", apps: ["gmail"], parent: maker.id } }]);
		expect(await context(u, task!.chatId)).toMatchObject({ agent: null, ephemeral: { name: "Flight researcher", instructions: "Find flights" }, memories: [] });
		expect(await roster(u, task!.chatId)).toEqual({ self: null, temporary: true, delegating: false, agents: [], delegates: [], startedBy: "Maker" });
		expect(await u.rpc("runner_chat_apps($1, $2)", u.owner, task!.chatId)).toEqual({ agent: maker.id, apps: ["gmail"] });
		// The default agent's own chat, beside it, reads the memories and has its own connectors.
		expect((await context(u, chat)).memories.map((m: { title: string }) => m.title).sort()).toEqual(["Secret", "Tea"]);
		expect(await u.rpc("runner_chat_apps($1, $2)", u.owner, chat)).toEqual({ agent: maker.id, apps: ["calendar"] });
	});

	it("lists every other agent as one to hand a task to, but those the chain of tasks already went through, and a visit's, a temporary agent's and a chain's end hand none", async () => {
		const u = await person();
		const [a, b, c] = [await app.agents.create(u.principal, { name: "A" }), await app.agents.create(u.principal, { name: "B" }), await app.agents.create(u.principal, { name: "C" })];
		const chatOfA = await app.conversations.create(u.principal, { agentId: a.id });
		const names = (r: { delegates: { name: string }[] }) => r.delegates.map((d) => d.name);
		// No contacts or delegates are needed: the agents are peers, and the roster says so for each, the default agent too.
		expect(names(await roster(u, chatOfA))).toEqual(["B", "C"]);
		expect(await roster(u, chatOfA)).toMatchObject({ self: a.id, temporary: false, delegating: true });
		expect(names(await roster(u, await app.conversations.create(u.principal, { agentId: c.id })))).toEqual(["A", "B"]);
		expect(names(await roster(u, await app.conversations.create(u.principal, {})))).toEqual(["B", "C"]);
		// The agent that handed a chat its task is on the chain, so work does not go round in a circle: B handing to A, whose chat is a task, may hand to C only.
		const [task] = await u.hand(chatOfA, "t1", [{ text: "go", agentId: b.id }]);
		expect(names(await roster(u, task!.chatId))).toEqual(["C"]);
		expect((await roster(u, task!.chatId)).startedBy).toBe("A");
		// A visit hands no task; nor does the end of a chain.
		const visit = await app.conversations.create(u.principal, { agentId: a.id, kind: "visit" });
		expect(await roster(u, visit)).toMatchObject({ delegating: false, delegates: [] });
		// Another agent of a person with only one: nothing to hand to, but a temporary agent may still be started.
		const solo = await person();
		const only = await app.agents.create(solo.principal, { name: "Only" });
		expect(await roster(solo, await app.conversations.create(solo.principal, { agentId: only.id }))).toMatchObject({ delegating: true, delegates: [] });
	});
});

describe("what the sidebar's feed and the naps make of a temporary agent's chat", () => {
	it("names the temporary agent on its chat's row instead of the default agent, and announces its chat as deleted when it goes", async () => {
		const u = await person();
		const maker = await app.agents.create(u.principal, { name: "Maker" });
		const chat = await app.conversations.create(u.principal, { agentId: maker.id });
		const [task] = await u.hand(chat, "t1", [{ text: "work", temporary: { name: "Scout", instructions: "", parent: maker.id } }]);
		const feed = async (id: string) => (await stack.live.query("SELECT * FROM pim_app.live_chat_feed($1, 0, 1000) WHERE chat_id = $2 ORDER BY owner_seq DESC", [u.owner, id])).rows[0]!;
		expect(await feed(task!.chatId)).toMatchObject({ agent_id: null, agent_name: null, ephemeral_agent: { name: "Scout" }, deleted: false, started_by: { session: chat, agent: { id: maker.id, name: "Maker" } } });
		expect(await feed(chat)).toMatchObject({ agent_id: maker.id, agent_name: "Maker", ephemeral_agent: null });
		await app.conversations.remove(u.principal, chat);
		expect(await feed(task!.chatId)).toMatchObject({ deleted: true });
	});

	it("never offers a temporary agent's chat to the memory nap, however long it was quiet", async () => {
		const u = await person();
		const chat = await app.conversations.create(u.principal, {});
		const [task] = await u.hand(chat, "t1", [{ text: "work", temporary: { name: "Scout", instructions: "" } }]);
		await u.rows("UPDATE pim_app.conversations SET updated_at = now() - interval '1 day' WHERE public_chat_id = ANY($1::uuid[])", [chat, task!.chatId]);
		const candidates = (await stack.admin.query("SELECT public_chat_id FROM pim_app.nap_candidates(60, 1000)")).rows.map((r) => r.public_chat_id);
		expect(candidates).toContain(chat);
		expect(candidates).not.toContain(task!.chatId);
	});
});

describe("the reasoning effort a task is handed out with", () => {
	const levelOf = async (u: Person, chat: string) => (await u.rows("SELECT thinking_level FROM pim_app.conversations WHERE public_chat_id = $1", chat))[0]!.thinking_level;

	it("sets the level on the chat of a task to a permanent agent and on a temporary agent's, before their first message is read, and touches neither the agent, nor the chat that asked", async () => {
		const u = await person();
		const peer = await app.agents.create(u.principal, { name: "Peer", model: { provider: "faux", id: "m" } });
		const chat = await app.conversations.create(u.principal, {});
		const before = await app.agents.get(u.principal, peer.id);
		const [permanent, temporary, plain, bare] = await u.hand(chat, "levels", [
			{ text: "a", agentId: peer.id, thinkingLevel: "high" },
			{ text: "b", temporary: { name: "Scout", instructions: "" }, thinkingLevel: "max" },
			{ text: "c", agentId: peer.id },
			{ text: "d", temporary: { name: "Scout 2", instructions: "" } },
		]);
		// What the Runner reads before the chat's first turn is the level, and the first message is accepted in the same transaction that set it.
		expect(await context(u, permanent!.chatId)).toMatchObject({ chat_thinking_level: "high", agent: { id: peer.id } });
		expect(await context(u, temporary!.chatId)).toMatchObject({ chat_thinking_level: "max", ephemeral: { name: "Scout" } });
		// A task that names none leaves its chat on the default, which is no choice at all, as every new chat.
		expect(await levelOf(u, plain!.chatId)).toBeNull();
		expect(await levelOf(u, bare!.chatId)).toBeNull();
		expect(await levelOf(u, chat)).toBeNull();
		expect(await app.agents.get(u.principal, peer.id)).toEqual(before);
		expect((await u.rows("SELECT count(*)::int AS n FROM pim_app.command_inbox WHERE command_id LIKE 'levels%'"))[0]!.n).toBe(4);
	});

	it("replaces the level of the chat a follow-up continues when one is given, and leaves it when none is, for a permanent agent and a temporary one", async () => {
		const u = await person();
		const peer = await app.agents.create(u.principal, { name: "Peer" });
		const unchanged = await app.agents.get(u.principal, peer.id);
		const chat = await app.conversations.create(u.principal, {});
		const [permanent, temporary] = await u.hand(chat, "first", [{ text: "a", agentId: peer.id, thinkingLevel: "high" }, { text: "b", temporary: { name: "Scout", instructions: "" }, thinkingLevel: "low" }]);
		const finish = async (...tasks: { taskId: string }[]) => {
			for (const t of tasks) await app.conversations.updateTask(u.principal, t.taskId, "completed", "done");
		};
		const again = async (id: string, extra: Record<string, unknown>) => {
			const made = await u.hand(chat, id, [{ text: "more", continues: permanent!.taskId, ...extra }, { text: "more", continues: temporary!.taskId, ...extra }]);
			await finish(...made);
			return made;
		};
		await finish(permanent!, temporary!);
		await again("second", {});
		expect([await levelOf(u, permanent!.chatId), await levelOf(u, temporary!.chatId)]).toEqual(["high", "low"]);
		const [p2, t2] = await again("third", { thinkingLevel: "minimal" });
		expect([p2!.chatId, t2!.chatId]).toEqual([permanent!.chatId, temporary!.chatId]);
		expect([await levelOf(u, permanent!.chatId), await levelOf(u, temporary!.chatId)]).toEqual(["minimal", "minimal"]);
		// The level the person set in the chat stays through a follow-up that names none, too.
		await u.rows("UPDATE pim_app.conversations SET thinking_level = 'xhigh' WHERE public_chat_id = $1", permanent!.chatId);
		await again("fourth", {});
		expect(await levelOf(u, permanent!.chatId)).toBe("xhigh");
		expect(await app.agents.get(u.principal, peer.id)).toEqual(unchanged);
	});

	it("refuses a level that is not one of pi's, hands out none of the call's tasks, and takes every one pi names", async () => {
		const u = await person();
		const chat = await app.conversations.create(u.principal, {});
		for (const bad of ["turbo", "HIGH", "", null, 3, ["high"]]) await expect(u.hand(chat, `bad-${String(bad)}`, [{ text: "ok", temporary: { name: "Scout", instructions: "" } }, { text: "x", temporary: { name: "Scout 2", instructions: "" }, thinkingLevel: bad }])).rejects.toThrow(/thinkingLevel is one of off, minimal, low, medium, high, xhigh, max/);
		expect((await u.rows("SELECT count(*)::int AS n FROM pim_app.tasks WHERE started_by = $1", chat))[0]!.n).toBe(0);
		const tasks = await u.hand(chat, "all", THINKING_LEVELS.map((level, i) => ({ text: String(i), temporary: { name: `Scout ${i}`, instructions: "" }, thinkingLevel: level })).slice(0, 7));
		expect(await Promise.all(tasks.map((t) => levelOf(u, t.chatId)))).toEqual([...THINKING_LEVELS]);
	});
});

describe("the tools of a temporary agent's chat", () => {
	it("hides the memory tools and what changes agents and connectors, on top of what every task's chat hides, from a temporary agent only", async () => {
		const u = await person();
		const maker = await app.agents.create(u.principal, { name: "Maker" });
		const chat = await app.conversations.create(u.principal, { agentId: maker.id });
		const [temp, peer] = await u.hand(chat, "t1", [{ text: "a", temporary: { name: "Scout", instructions: "" } }, { text: "b", agentId: (await app.agents.create(u.principal, { name: "Peer" })).id }]);
		const hidden = async (id: string) => (await chatToolLimits(app, u.owner, id)).hidden;
		expect(await hidden(temp!.chatId)).toEqual(expect.arrayContaining([...WORKER_HIDDEN, ...TEMPORARY_HIDDEN]));
		for (const tool of ["note", "recall", "zoom", "forget", "move_memory", "create_memory_scope", "share_memory_scope", "manage_connectors", "add_custom_connector", "delegate", "create_agent", "update_agent", "trigger", "mark_task_chats_done"]) expect(await hidden(temp!.chatId)).toContain(tool);
		// What it works with stays: the shell, files, the web, connectors' tools, coding and the clock are not in the list.
		for (const tool of ["shell", "file_read", "fetch_url", "http_request", "connector_tools", "connector_call", "coding_start", "current_time", "read_skill", "generate_image", "ui_state"]) expect(await hidden(temp!.chatId)).not.toContain(tool);
		// A permanent agent's task keeps its memory; only a temporary agent has none.
		const hiddenFromPeer = await hidden(peer!.chatId);
		expect(hiddenFromPeer).toEqual(expect.arrayContaining([...WORKER_HIDDEN]));
		for (const tool of TEMPORARY_HIDDEN) expect(hiddenFromPeer).not.toContain(tool);
	});

	it("offers the deployment's tools to every permanent agent on an admin's account, in a chat of its own, and to no temporary agent, task, other agent or member", async () => {
		const first = await app.agents.create(admin.principal, { name: "Boss agent" });
		const second = await app.agents.create(admin.principal, { name: "Other boss agent" });
		const chatOf = (agentId: string | undefined) => app.conversations.create(admin.principal, agentId ? { agentId } : {});
		const deployment = [...ADMIN_TOOL_NAMES, ...HOSTOPS_TOOL_NAMES];
		const hiddenIn = async (chat: string, owner = admin.ownerId) => (await chatToolLimits(app, owner, chat)).hidden;
		for (const chat of [await chatOf(first.id), await chatOf(second.id), await chatOf(undefined)]) for (const tool of deployment) expect(await hiddenIn(chat)).not.toContain(tool);
		// Any agent may; the account decides, not the agent's name or place among them.
		for (const id of [first.id, second.id, "pim"]) expect(await operatorRefusal(app, admin.ownerId, agentPrincipal(admin.ownerId, id))).toBeNull();
		expect(await operatorRefusal(app, admin.ownerId, agentPrincipal(admin.ownerId, "a_nobody"))).toMatch(/one of your agents/);
		expect(await operatorRefusal(app, admin.ownerId, { kind: "delegated", ownerId: OwnerId.parse(admin.ownerId), delegateId: "t", originPrincipal: admin.principal })).toMatch(/one of your agents/);
		// A task's chat, a temporary agent's among them, never has them.
		const chat = await chatOf(first.id);
		const [temp, peer] = await (async () => {
			const tasks = (await app.conversations.admit(admin.principal, { commandId: "admin-tasks", kind: "delegate", chatId: chat, payload: { tasks: [{ text: "a", temporary: { name: "Scout", instructions: "" } }, { text: "b", agentId: second.id }] } })).result!.tasks as { chatId: string }[];
			return tasks;
		})();
		for (const task of [temp!, peer!]) for (const tool of deployment) expect(await hiddenIn(task.chatId)).toContain(tool);
		// A member's agents never have them, whatever their place.
		const member = await person();
		const theirs = await app.agents.create(member.principal, { name: "Theirs" });
		for (const tool of deployment) expect(await hiddenIn(await app.conversations.create(member.principal, { agentId: theirs.id }), member.owner)).toContain(tool);
		expect(await operatorRefusal(app, member.owner, agentPrincipal(member.owner, theirs.id))).toMatch(/Only the admin/);
	});
});

describe("a task to yourself", () => {
	it("reads as the same agent in a fresh task chat: same instructions, memory scopes and connectors, no temporary agent and no new agent", async () => {
		const u = await person();
		const solo = await app.agents.create(u.principal, { name: "Solo", instructions: "Solo instructions.", apps: ["calendar"] });
		await app.memories.remember(u.principal, `agent-${solo.id}`, "OwnSecret", "x");
		await app.memories.remember(u.principal, "everyone", "Tea", "black");
		const chat = await app.conversations.create(u.principal, { agentId: solo.id });
		const [task] = await u.hand(chat, "self1", [{ text: "do it yourself", agentId: solo.id, self: true }]);
		const child = await context(u, task!.chatId);
		expect(child.agent).toMatchObject({ id: solo.id, name: "Solo", instructions: "Solo instructions." });
		expect(child.ephemeral).toBeNull();
		expect(child.memories.map((m: { title: string }) => m.title).sort()).toEqual(["OwnSecret", "Tea"]);
		expect(await u.rpc("runner_chat_apps($1, $2)", u.owner, task!.chatId)).toEqual({ agent: solo.id, apps: ["calendar"] });
		expect(await context(u, chat)).toMatchObject({ agent: { id: solo.id }, memories: child.memories });
		expect(await roster(u, task!.chatId)).toMatchObject({ self: solo.id, temporary: false, startedBy: "Solo" });
		expect((await roster(u, task!.chatId)).delegates.map((d: { name: string }) => d.name)).not.toContain("Solo");
		expect((await app.agents.list(u.principal)).map((a) => a.id)).toEqual([solo.id]);
		const row = (await u.rows("SELECT kind, agent_id, ephemeral_agent, model, thinking_level FROM pim_app.conversations WHERE public_chat_id = $1", task!.chatId))[0]!;
		expect(row).toMatchObject({ kind: "task", agent_id: solo.id, ephemeral_agent: null, model: null, thinking_level: null });
	});

	it("inherits the asking chat's model and level as runner_context reads them, takes an explicit override, keeps a continued chat's own settings, and a peer task inherits neither", async () => {
		const u = await person();
		const solo = await app.agents.create(u.principal, { name: "Solo" });
		const peer = await app.agents.create(u.principal, { name: "Peer" });
		const chat = await app.conversations.create(u.principal, { agentId: solo.id });
		await u.rows("UPDATE pim_app.conversations SET model = $2, thinking_level = 'high' WHERE public_chat_id = $1", chat, JSON.stringify({ provider: "own:gateway", id: "chosen" }));
		const [selfTask, overridden, peerTask] = await u.hand(chat, "levels", [
			{ text: "a", agentId: solo.id, self: true },
			{ text: "b", agentId: solo.id, self: true, model: { provider: "faux", id: "other" }, thinkingLevel: "minimal" },
			{ text: "c", agentId: peer.id },
		]);
		expect(await context(u, selfTask!.chatId)).toMatchObject({ chat_model: { provider: "gateway", id: "chosen" }, chat_thinking_level: "high", agent: { id: solo.id } });
		expect(await context(u, overridden!.chatId)).toMatchObject({ chat_model: { provider: "faux", id: "other" }, chat_thinking_level: "minimal", agent: { id: solo.id } });
		expect(await context(u, peerTask!.chatId)).toMatchObject({ chat_model: null, chat_thinking_level: null, agent: { id: peer.id } });
		// The asking chat and the agent are untouched, and a continued self chat keeps its own settings when the asking chat has moved on.
		expect(await context(u, chat)).toMatchObject({ chat_model: { provider: "gateway", id: "chosen" }, chat_thinking_level: "high" });
		await app.conversations.updateTask(u.principal, selfTask!.taskId, "completed", "done");
		await u.rows("UPDATE pim_app.conversations SET model = $2, thinking_level = 'low' WHERE public_chat_id = $1", chat, JSON.stringify({ provider: "faux", id: "movedon" }));
		const [again] = await u.hand(chat, "levels2", [{ text: "more", agentId: solo.id, self: true, continues: selfTask!.taskId }]);
		expect(again!.chatId).toBe(selfTask!.chatId);
		expect(await context(u, again!.chatId)).toMatchObject({ chat_model: { provider: "gateway", id: "chosen" }, chat_thinking_level: "high" });
		await app.conversations.updateTask(u.principal, again!.taskId, "completed", "done");
		const [third] = await u.hand(chat, "levels3", [{ text: "more", agentId: solo.id, self: true, continues: again!.taskId, model: { provider: "faux", id: "third" }, thinkingLevel: "max" }]);
		expect(await context(u, third!.chatId)).toMatchObject({ chat_model: { provider: "faux", id: "third" }, chat_thinking_level: "max" });
	});

	it("hides what every task chat hides from a task to yourself, and keeps its memory tools", async () => {
		const u = await person();
		const solo = await app.agents.create(u.principal, { name: "Solo" });
		const chat = await app.conversations.create(u.principal, { agentId: solo.id });
		const [task] = await u.hand(chat, "self1", [{ text: "a", agentId: solo.id, self: true }]);
		const hidden = (await chatToolLimits(app, u.owner, task!.chatId)).hidden;
		expect(hidden).toEqual(expect.arrayContaining([...WORKER_HIDDEN]));
		for (const tool of [...ADMIN_TOOL_NAMES, ...HOSTOPS_TOOL_NAMES]) expect(hidden).toContain(tool);
		for (const tool of TEMPORARY_HIDDEN) expect(hidden).not.toContain(tool);
	});
});

describe("what migration 0726 makes of an earlier release's majordomo and Pimbot", () => {
	/** The data statements of the migration, which are those before its first function: run again over what an earlier release left. */
	const data = () => {
		const sql = readFileSync(join(import.meta.dirname, "..", "migrations", "0726_two_level_agents.sql"), "utf8");
		return sql.slice(0, sql.indexOf("-- What the Runner reads of a chat"));
	};

	it("keeps the agent that was the majordomo as the default agent, drops the bookkeeping, and makes Pimbot an ordinary agent that can be renamed and deleted", async () => {
		const u = await person();
		const [major, pimbot, third] = [await app.agents.create(u.principal, { name: "Jeeves" }), await app.agents.create(u.principal, { name: "Pimbot" }), await app.agents.create(u.principal, { name: "Third" })];
		await u.rows("UPDATE pim_app.agents SET role = 'Majordomo' WHERE id = $1", major.id);
		await u.rows("UPDATE pim_app.agents SET role = 'Pimbot', config = config || '{\"system\":\"pimbot\"}'::jsonb WHERE id = $1", pimbot.id);
		for (const [key, value] of [["majordomo", third.id], ["pimbot", pimbot.id], ["majordomo_introduced", true], ["majordomo_chat", "00000000-0000-0000-0000-000000000000"]]) {
			await u.rows("INSERT INTO pim_app.owner_settings (owner_id, key, value) VALUES ($1, $2, $3)", u.owner, key, JSON.stringify(value));
		}
		await u.rows("DELETE FROM pim_app.owner_settings WHERE key = 'default_agent'");
		await stack.admin.query(data());
		expect((await u.rows("SELECT key, value #>> '{}' AS value FROM pim_app.owner_settings WHERE key IN ('majordomo', 'pimbot', 'majordomo_introduced', 'majordomo_chat', 'default_agent') ORDER BY key"))).toEqual([{ key: "default_agent", value: third.id }]);
		expect(await app.agents.defaultId(u.principal)).toBe(third.id);
		expect((await u.rows("SELECT role, config FROM pim_app.agents WHERE id = $1", major.id))[0]).toMatchObject({ role: "Jeeves" });
		expect((await u.rows("SELECT config FROM pim_app.agents WHERE id = $1", pimbot.id))[0]!.config).not.toHaveProperty("system");
		expect((await app.agents.get(u.principal, pimbot.id)).role).toBe("Pimbot");
		expect(await app.agents.update(u.principal, pimbot.id, { name: "Helper" })).toMatchObject({ name: "Helper" });
		await app.agents.remove(u.principal, pimbot.id);
		await app.agents.remove(u.principal, major.id);
		expect((await app.agents.list(u.principal)).map((a) => a.name)).toEqual(["Third"]);
	});

	it("makes the agent v1 marked as its default the default agent of a space that never named a majordomo, and leaves one that chose a default agent as it is", async () => {
		const u = await person();
		const [plain, legacy] = [await app.agents.create(u.principal, { name: "Plain" }), await app.agents.create(u.principal, { name: "Legacy" })];
		await u.rows("UPDATE pim_app.agents SET config = config || '{\"legacy\":{\"isDefault\":\"true\"}}'::jsonb WHERE id = $1", legacy.id);
		await u.rows("DELETE FROM pim_app.owner_settings WHERE key IN ('default_agent', 'majordomo')");
		await stack.admin.query(data());
		expect(await app.agents.defaultId(u.principal)).toBe(legacy.id);
		// Run again, it changes nothing: the default is what it was.
		await app.agents.setDefault(u.principal, plain.id);
		await stack.admin.query(data());
		expect(await app.agents.defaultId(u.principal)).toBe(plain.id);
	});
});
