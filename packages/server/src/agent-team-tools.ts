/**
 * The tools with which an agent works with the person's other agents, ported from v1 (`src/tasks.ts`, `src/extensions/agents.ts`): `delegate` hands tasks to others, `create_agent` makes
 * a new agent and `update_agent` changes one. Every agent is a peer: it may hand a task to any other agent, or start a temporary agent for one task (a chat with no agent of the person's: `conversations.ephemeral_agent`). Whom an agent may hand a task to, and who the person's agents are, is `pim_app.runner_agents` (migration 0726), which the prompt reads too.
 */
import { createHash } from "node:crypto";
import { Type } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { App } from "@pim/app/app";
import { MAX_TASKS, MAX_TASK_DEPTH, TASK_UPDATE, type Roster, type RosterAgent } from "./agent-prompts.ts";
import type { TemporaryAgent } from "@pim/app/conversations";
import { filesPath } from "./computer-tools.ts";
import type { Principal } from "@pim/contracts/identity";
import type { Db as RuntimeDb } from "@pim/runtime/db";
import { THINKING_LEVELS } from "@pim/shared/thinking";

type Result = { output: { type: "text"; text: string }[]; isError?: boolean };
type Call = { chat: string | null; p: Principal; api: any; agentId: string | null; context: any };
type Define = (name: string, description: string, parameters: any, run: (app: App, call: Call, args: any) => Promise<Result>) => ToolRegistration;

export type TeamDeps = {
	ownerId: string;
	runtime: RuntimeDb;
	fetch: typeof fetch;
	/** Refuses an address that is not on the public internet. */
	publicUrl(raw: string): Promise<URL>;
	/** Tools whose rerun after an eviction is safe, and those whose is not. */
	read: Define;
	write: Define;
};

const text = (s: string, isError = false): Result => ({ output: [{ type: "text", text: s }], ...(isError ? { isError } : {}) });
const json = (v: unknown): Result => text(JSON.stringify(v, null, 1));

const COLORS = ["gray", "red", "orange", "amber", "green", "teal", "blue", "indigo", "violet", "pink"];
const MAX_AGENTS = 50;
const MAX_ICON_BYTES = 256 * 1024;
const TERMINAL = new Set(["completed", "failed", "canceled"]);

export const agentLabel = (a: Pick<RosterAgent, "name" | "role">) => (a.role.toLowerCase() === a.name.toLowerCase() ? a.name : `${a.name} (${a.role})`);

/** The agent someone means by `wanted`: its id, the one with that role, or else the only one with that name. */
export function agentCalled<A extends Pick<RosterAgent, "id" | "name" | "role">>(wanted: string, agents: readonly A[]): A | undefined {
	const key = wanted.trim().toLowerCase();
	const named = agents.filter((a) => a.name.toLowerCase() === key);
	return agents.find((a) => a.id === wanted.trim()) ?? agents.find((a) => a.role.toLowerCase() === key) ?? (named.length === 1 ? named[0] : undefined);
}

/** A connector a temporary agent is given: its id alone, or with `tools`, the only ones of that connector it may use. */
type ConnectorGrant = string | { id: string; tools?: string[] };

/**
 * The connectors a temporary agent works with, as `TemporaryAgent` keeps them: `apps` are the connectors' ids and `appTools` the allowlist of each one given with `tools` (a connector without
 * one gets every tool its maker may use). A connector listed twice is one, unless one of its entries narrows it: which entry wins is then not clear, so it is refused.
 */
export function connectorGrants(grants: readonly ConnectorGrant[]): { apps: string[]; appTools: Record<string, string[]> } | { error: string } {
	const apps: string[] = [];
	const appTools: Record<string, string[]> = {};
	const counts = new Map<string, number>();
	for (const grant of grants) {
		const id = (typeof grant === "string" ? grant : grant?.id)?.trim();
		if (!id) return { error: "Each connector needs an id." };
		counts.set(id, (counts.get(id) ?? 0) + 1);
		if (!apps.includes(id)) apps.push(id);
		if (typeof grant === "string" || grant.tools === undefined) continue;
		const tools = grant.tools.map((t) => (typeof t === "string" ? t.trim() : ""));
		if (tools.some((t) => !t)) return { error: `The tools of the connector ${id} are names of its tools, none of them empty.` };
		appTools[id] = [...new Set(tools)];
	}
	const twice = [...counts].find(([id, n]) => n > 1 && id in appTools);
	return twice ? { error: `The connector ${twice[0]} is listed more than once: list it once, with the tools it may use.` } : { apps, appTools };
}

/** What a `delegate` call that waited returns for one of its tasks, once it is done. */
function waitedAnswer(t: { id: string; status: string; result: string | null; by: string }): string {
	if (t.status === "completed") return `Task ${t.id}: ${t.by} answered:\n${t.result}`;
	if (t.status === "canceled") return `Task ${t.id}: ${t.by}'s task was canceled: ${t.result}`;
	return `Task ${t.id}: ${t.by} didn't finish: ${t.result}`;
}

/** The agents of the person, and whom the chat's agent may hand a task to (migration 0726). */
export const rosterOf = async (runtime: RuntimeDb, ownerId: string, chat: string | null): Promise<Roster> => (await runtime.read<{ r: Roster }>(ownerId, "SELECT pim_app.runner_agents($1, $2, $3) AS r", [ownerId, chat, MAX_TASK_DEPTH])).rows[0]!.r;

export function teamTools(deps: TeamDeps): ToolRegistration[] {
	const { ownerId, runtime } = deps;
	const S = Type.String;
	const O = Type.Optional;

	const roster_ = (call: Call) => rosterOf(runtime, ownerId, call.chat);
	const delegate = deps.read(
		"delegate",
		`Hand tasks to others: each task to one of the person's other agents, as your prompt lists them, or to a temporary agent you start for it (temporary: true), all working at the same time, each in a chat of its own. A task can also set the reasoning effort its chat thinks at (thinkingLevel). Returns at once with each task's id; the answers arrive later in this conversation, in a message starting with "${TASK_UPDATE}". With wait, returns the answers instead, once the tasks are done.`,
		Type.Object({
			tasks: Type.Array(
				Type.Object({
					to: S({ minLength: 1, maxLength: 60, description: "Whom it is for: another agent's name, as your prompt lists them; or, with temporary, a name of your own for the temporary agent, such as Flight researcher." }),
					task: S({ minLength: 1, maxLength: 20_000, description: "What to do, what you already know that it needs, and what to answer with. A temporary agent remembers nothing, and another agent only what its own memory holds: give it what the task needs about the person, and nothing more." }),
					continues: O(S({ description: "The id of a finished task you handed the same one before, to carry on in its chat, where its earlier work is. For a temporary agent, only while its chat lasts: it is deleted by mark_task_chats_done." })),
					temporary: O(Type.Boolean({ description: "Start a temporary agent for this task, named by `to`, instead of handing it to one of the person's agents: it has no memory, keeps none, and its chat is deleted with this one." })),
					instructions: O(S({ maxLength: 20_000, description: "temporary only: how the temporary agent should work, written as the person would write an agent's instructions." })),
					model: O(Type.Object({ provider: S(), id: S() }, { description: "temporary only: the model it runs on; the person's default otherwise." })),
					thinkingLevel: O(Type.Union(THINKING_LEVELS.map((level) => Type.Literal(level)), { description: "The reasoning effort its chat thinks at, for any agent: a new chat thinks at low, and more effort costs more time and tokens, so raise it only for work that needs it. It applies to this task's chat alone, from its first step, and with continues it changes that chat for the follow-up and later. A level its model does not take is not used: low is. Left out, the chat keeps the effort it has." })),
					connectors: O(Type.Array(Type.Union([S({ description: "A connector's id." }), Type.Object({ id: S({ minLength: 1, description: "A connector's id." }), tools: O(Type.Array(S({ minLength: 1 }), { maxItems: 200, description: "The only tools of this connector it may use, by name (see connector_tools). Never more than you may use yourself: a tool that is off for you stays off, and one that asks first still asks. Empty, none; left out, every tool you may use." })) })]), { maxItems: 10, description: "temporary only: the connectors it works with, each as an id or as { id, tools } to narrow it to some of that connector's tools; yours, all with every tool, when left out." })),
				}),
				{ minItems: 1, maxItems: MAX_TASKS },
			),
			wait: O(Type.Boolean({ description: "Wait for the answers and return them, when you need them to go on. The call returns once every task is done, including any waiting for the person's approval." })),
		}),
		async (app, call, a) => {
			if (!call.chat) return text("There is no chat to delegate from.", true);
			const roster = await roster_(call);
			if (!roster.delegating) return text("You can't hand tasks out here: do the work yourself.", true);
			const problems: string[] = [];
			type Given = { name: string; agentId?: string; temporary?: TemporaryAgent; task: string; continues: string | undefined; thinkingLevel?: string };
			const given: Given[] = [];
			const mine = a.tasks.some((t: { temporary?: boolean; connectors?: ConnectorGrant[] }) => t.temporary === true && t.connectors === undefined) ? (await app.agents.get(call.p, roster.self!).catch(() => undefined))?.apps ?? [] : [];
			for (const { to, task, continues, temporary, instructions, model, connectors, thinkingLevel } of a.tasks as { to: string; task: string; continues?: string; temporary?: boolean; instructions?: string; model?: { provider: string; id: string }; connectors?: ConnectorGrant[]; thinkingLevel?: string }[]) {
				const earlier = continues?.trim();
				if (temporary) {
					const name = to.trim();
					if (!name || name.length > 60) {
						problems.push("A temporary agent's name is 1 to 60 characters.");
						continue;
					}
					if (earlier) {
						const found = (await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT t.status, c.ephemeral_agent->>'name' AS name, c.deleted_at FROM pim_app.tasks t JOIN pim_app.conversations c ON c.public_chat_id = t.task_chat WHERE t.task_id = $1 AND t.started_by = $2", [earlier, call.chat])).rows[0])) as { status: string; name: string | null; deleted_at: Date | null } | undefined;
						if (!found || found.name === null || found.deleted_at !== null || found.name.toLowerCase() !== name.toLowerCase()) {
							problems.push(`No task ${earlier} you handed a temporary agent called ${name}, whose chat is still there: leave out continues to start a new temporary agent.`);
							continue;
						}
						if (!TERMINAL.has(found.status)) {
							problems.push(`${name} is still working on task ${earlier}: its answer will arrive here; follow up once it has.`);
							continue;
						}
						given.push({ name: found.name, task, continues: earlier, ...(thinkingLevel ? { thinkingLevel } : {}) });
						continue;
					}
					const granted = connectors === undefined ? { apps: mine, appTools: {} } : connectorGrants(connectors);
					if ("error" in granted) {
						problems.push(`${name}: ${granted.error}`);
						continue;
					}
					given.push({ name, task, continues: undefined, ...(thinkingLevel ? { thinkingLevel } : {}), temporary: { name, instructions: instructions ?? "", ...(model ? { model } : {}), apps: granted.apps, ...(Object.keys(granted.appTools).length > 0 ? { appTools: granted.appTools } : {}), ...(roster.self ? { parent: roster.self } : {}) } });
					continue;
				}
				if (instructions !== undefined || model !== undefined || connectors !== undefined) {
					problems.push(`instructions, model and connectors are for a temporary agent: set temporary to start one, or leave them out to hand ${to} the task.`);
					continue;
				}
				const agent = agentCalled(to, roster.delegates);
				if (!agent) {
					problems.push(`No one called ${to} to hand tasks to. You can hand them to: ${roster.delegates.map(agentLabel).join(", ") || "no other agent"}, or start a temporary agent with temporary: true.`);
					continue;
				}
				if (earlier) {
					const found = (await app.db.owner(ownerId, async (tx) => (await tx.query("SELECT agent_id, status FROM pim_app.tasks WHERE task_id = $1 AND started_by = $2", [earlier, call.chat])).rows[0])) as { agent_id: string | null; status: string } | undefined;
					if (!found || found.agent_id !== agent.id) {
						problems.push(`No task ${earlier} you handed ${agent.name}: leave out continues to start afresh.`);
						continue;
					}
					if (!TERMINAL.has(found.status)) {
						problems.push(`${agent.name} is still working on task ${earlier}: its answer will arrive here; follow up once it has.`);
						continue;
					}
				}
				given.push({ name: agent.name, agentId: agent.id, task, continues: earlier || undefined, ...(thinkingLevel ? { thinkingLevel } : {}) });
			}
			if (problems.length > 0) return text(problems.join("\n"), true);
			// Hashed, because a model provider's call id can be hundreds of characters (OpenAI's are) and a command id may not be longer than 128.
			const batch = `delegate:${createHash("sha256").update(`${ownerId}\n${call.api.taskId}\n${call.api.callId}`).digest("hex").slice(0, 32)}`;
			const from = roster.agents.find((x) => x.id === roster.self)?.name;
			// The command is the call's: a rerun after an eviction, or the wake of a call that waited, finds the tasks it gave and gives none twice.
			const admission = await app.conversations.admit(call.p, {
				commandId: batch,
				kind: "delegate",
				chatId: call.chat,
				payload: { tasks: given.map((g) => ({ ...(g.agentId ? { agentId: g.agentId } : {}), ...(g.temporary ? { temporary: g.temporary } : {}), text: g.task, ...(g.continues ? { continues: g.continues } : {}), ...(g.thinkingLevel ? { thinkingLevel: g.thinkingLevel } : {}) })), ...(a.wait ? { waits: true, waiterTask: call.api.taskId } : {}), ...(from ? { fromName: from } : {}) },
			});
			if (a.wait) {
				const tasks = await app.conversations.batch(ownerId, batch);
				// Suspended, the call holds nothing: the application wakes it once all its tasks are done, and it runs again to here.
				if (tasks.some((t) => !TERMINAL.has(t.status))) return { output: [{ type: "text", text: "Waiting for the tasks." }], control: { suspend: true } } as never;
				await app.conversations.answered(ownerId, batch);
				return text(tasks.map(waitedAnswer).join("\n\n"));
			}
			const made = (admission.result?.tasks ?? []) as { taskId: string; agentId: string | null }[];
			return text(
				[
					...made.map((t, i) => `Task ${t.taskId}: ${given[i]?.name ?? "An agent"} is on it.`),
					`Their answers will arrive in this conversation in a message starting with "${TASK_UPDATE}". End your turn now unless there is other work to do meanwhile.`,
				].join("\n"),
			);
		},
	);

	/** An image for an agent's icon, from the person's files or the web, checked as an uploaded icon is. */
	const iconKey = async (app: App, p: Principal, source: string): Promise<string> => {
		let bytes: Uint8Array;
		if (filesPath(source) !== null) bytes = (await app.objects.serve(p, `${ownerId}/files${filesPath(source)}`)).body;
		else if (/^https?:\/\//.test(source)) {
			const response = await deps.fetch(await deps.publicUrl(source), { headers: { "user-agent": "pim-agent/0.1" }, redirect: "manual", signal: AbortSignal.timeout(20_000) });
			if (!response.ok) throw new Error(`${source} answered HTTP ${response.status}.`);
			bytes = new Uint8Array(await response.arrayBuffer());
		} else throw new Error("icon must be a path under /workspace, an http(s) URL, or null");
		if (bytes.byteLength === 0) throw new Error("The icon is empty.");
		if (bytes.byteLength > MAX_ICON_BYTES) throw new Error(`An icon must be at most ${MAX_ICON_BYTES / 1024} KB.`);
		return (await app.objects.put(p, { bytes, contentType: "", purpose: "image", acl: "public" })).key;
	};

	const color = Type.Union(COLORS.map((c) => Type.Literal(c)), { description: "The color behind its emoji." });
	const createAgent = deps.read(
		"create_agent",
		"Make a new agent for the person: a named agent with its own instructions and the connectors it works with, with its own chats in the sidebar. Only when none of their agents already does what they want. Write its instructions as the person would: what it's for, what to focus on, how to answer. Give it an emoji and a color that fit what it's for, so the person tells it apart in the sidebar. Connectors are ids of connectors the person has; the person connects each the first time they use it.",
		Type.Object({
			name: S({ minLength: 1, maxLength: 60, description: "What the person calls it: a given name, such as Ada, which the person may change. Each agent has a name of its own." }),
			role: O(S({ minLength: 1, maxLength: 60, description: "What it is for, such as Researcher; left out, it is the name." })),
			description: S({ maxLength: 280, description: "One line, shown under its name." }),
			instructions: O(S({ maxLength: 20_000 })),
			connectors: O(Type.Array(S({ description: "A connector's id." }), { maxItems: 10 })),
			emoji: O(S({ description: "One emoji shown as its icon, such as 🏃 for a running coach." })),
			color: O(color),
			model: O(Type.Object({ provider: S(), id: S() })),
			skills: O(Type.Array(S(), { description: "Names of the skills in /workspace/skills it is told of, and no others. Leave it out, or empty, for every skill there is." })),
		}),
		async (app, call, a) => {
			const all = (await roster_(call)).agents;
			// A rerun, or a second ask for the same thing, finds the agent that has this name and makes no other.
			const existing = all.find((x) => x.name.toLowerCase() === a.name.trim().toLowerCase());
			if (existing) return json({ exists: true, agent: { id: existing.id, name: existing.name, description: existing.description } });
			if (all.length >= MAX_AGENTS) return text(`The person already has ${MAX_AGENTS} agents. Use one of them.`, true);
			const { connectors, ...rest } = a;
			const created = await app.agents.create(call.p, { ...rest, ...(connectors ? { apps: connectors } : {}) });
			return json({ created: true, agent: { id: created.id, name: created.name, description: created.description, connectors: created.apps } });
		},
	);

	const updateAgent = deps.read(
		"update_agent",
		"Change yourself, the agent this chat is with, or another of the person's agents: its name, role, description, instructions, or how it looks in the sidebar: its emoji and color, or an image as its icon, such as one made with generate_image or found on the web. Do it when the person asks. Only the fields you give change, at once.",
		Type.Object({
			id: O(S({ description: "The id of another of the person's agents to change instead of yourself, from your_agents." })),
			name: O(S({ minLength: 1, maxLength: 60 })),
			role: O(S({ minLength: 1, maxLength: 60, description: "What it is for, such as Researcher." })),
			description: O(S({ maxLength: 280 })),
			instructions: O(S({ maxLength: 20_000, description: "The complete new instructions: they replace the old ones." })),
			emoji: O(S({ description: "One emoji shown as the icon." })),
			color: O(color),
			icon: O(Type.Union([S(), Type.Null()], { description: `An image shown as the icon in place of the emoji: a PNG, JPEG, WebP or GIF of at most ${MAX_ICON_BYTES / 1024} KB, as a path in the person's files, such as /workspace/images/coach.png, or the http(s) URL of an image on the web. null removes it, to show the emoji again.` })),
			model: O(Type.Object({ provider: S(), id: S() })),
			skills: O(Type.Array(S(), { description: "Names of the skills in /workspace/skills it is told of, and no others. Leave it out, or empty, for every skill there is." })),
		}),
		async (app, call, a) => {
			const roster = await roster_(call);
			const { id, icon, ...changes } = a;
			const self = roster.self;
			const target = id === undefined ? roster.agents.find((x) => x.id === self) : roster.agents.find((x) => x.id === id);
			if (!target) return text(id === undefined ? "You are not one of the person's agents, so there is nothing of yours to change." : `The person has no agent with the id ${id}. Use an id from your_agents.`, true);
			const current = await app.agents.get(call.p, target.id);
			const input: Record<string, unknown> = { ...changes };
			let iconChanged = false;
			if (icon !== undefined) {
				input.icon = icon === null ? null : await iconKey(app, call.p, icon);
				iconChanged = true;
			}
			if (Object.keys(input).length === 0) return text("That changes nothing.", true);
			const updated = await app.agents.update(call.p, target.id, input);
			// The image an agent had before is not kept once another stands in for it.
			if (iconChanged && current.icon?.startsWith(`${ownerId}/`) && current.icon !== updated.icon) await app.objects.delete(call.p, current.icon).catch(() => undefined);
			return text(`${updated.name} is updated. The change applies from its next step.`);
		},
	);

	return [delegate, createAgent, updateAgent];
}
