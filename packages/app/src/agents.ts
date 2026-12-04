import type { Principal } from "@pim/contracts/identity";
import { Authorizer } from "./authz.ts";
import type { Db, Tx } from "./db.ts";
import { BadRequestError, ConflictError, NotFoundError } from "./errors.ts";
import { newId } from "./ids.ts";
import type { Bundle, Bundles } from "./bundles.ts";

export type Agent = {
	id: string;
	name: string;
	/** What it is for, such as Researcher; the name when it was given none. */
	role: string;
	/** One line about it, shown under its name and to the agents that may hand it work. */
	description: string;
	instructions: string;
	emoji: string | null;
	color: string | null;
	icon: string | null;
	model: { provider: string; id: string } | null;
	fallbacks: { provider: string; id: string }[];
	/** The skills in `/workspace/skills` it is told of, when this lists some; with none, it is told of all of them. */
	skills: string[];
	apps: string[];
	/** The agents that come with it when it is published as a template (`./bundles.ts`); no agent hands tasks by them, since every agent may hand a task to any other. */
	contacts: string[];
	delegates: string[];
	/** The scope it writes its memories to and reads: `agent-<id>` unless its config names another (the first agent of a migrated space writes to `private`). */
	memoryScope: string;
	/** The named scopes (`pim_app.memory_scopes`) it also reads. */
	memoryScopes: string[];
	adoptedFrom: string | null;
	createdAt: Date;
};

export type AgentInput = Partial<Pick<Agent, "name" | "role" | "description" | "instructions" | "emoji" | "color" | "icon" | "model" | "fallbacks" | "skills" | "apps" | "contacts" | "delegates" | "memoryScopes">>;

/** Every scope an agent reads: its own, the named ones it was given, and everyone's. */
export const readScopes = (a: Pick<Agent, "memoryScope" | "memoryScopes">): string[] => [...new Set([a.memoryScope, ...a.memoryScopes, "everyone"])];

/** The colors behind an agent's icon, as v1 had them. */
export const AGENT_COLORS = ["gray", "red", "orange", "amber", "green", "teal", "blue", "indigo", "violet", "pink"];
/** An agent's icon: the name of one the app draws (`rocket`), or one emoji (a sequence the Unicode set of recommended emoji lists, so `🏃🏽‍♀️` is one and `🏃🏃` is two). */
const ICON_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const ONE_EMOJI = new RegExp("^\\p{RGI_Emoji}$", "v");
const strings = (v: unknown, what: string): string[] => {
	if (v === undefined) return [];
	if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new BadRequestError(`${what} must be a list of names`);
	return [...new Set(v as string[])];
};
const modelRef = (v: unknown, what: string) => {
	if (v === null || v === undefined) return null;
	const m = v as { provider?: unknown; id?: unknown };
	if (typeof m.provider !== "string" || typeof m.id !== "string") throw new BadRequestError(`${what} is { provider, id }`);
	return { provider: m.provider, id: m.id };
};

/** The web app's form calls an agent's emoji its `symbol`. */
const withSymbol = <T extends AgentInput>(input: T): T => {
	const { symbol, ...rest } = input as T & { symbol?: string | null };
	return symbol === undefined || "emoji" in rest ? rest as T : ({ ...rest, emoji: symbol } as T);
};

const rowToAgent = (r: any): Agent => ({
	id: r.id, name: r.name, role: (r.role ?? r.config.legacy?.role ?? r.name) as string, description: (r.description || r.config.legacy?.description || "") as string, instructions: r.instructions, emoji: r.emoji, color: r.color, icon: r.icon_key,
	model: r.config.model ?? null, fallbacks: r.config.fallbacks ?? [], skills: r.config.skills ?? [], apps: r.config.apps ?? [],
	contacts: r.config.contacts ?? [], delegates: r.config.delegates ?? [],
	memoryScope: r.config.memoryScope ?? `agent-${r.id}`, memoryScopes: r.config.memoryScopes ?? [], adoptedFrom: r.adopted_from, createdAt: r.created_at,
});

/**
 * Permanent agents, the agents a person has: full peers, any of which may be renamed or deleted except the last. An agent's model, fallbacks, skills and connectors live in its config; what people
 * see (name, emoji, color, icon) are columns. One of them is the person's default agent (`owner_settings.default_agent`), which answers a chat started without choosing an agent and has no other privilege.
 * An agent's contacts (kept for the agents that come with a template) and delegates (from when an agent could hand tasks only to those) are dropped from the others' when it is deleted.
 */
export class Agents {
	constructor(private readonly db: Db, private readonly authz = new Authorizer(db)) {}

	async #config(tx: Tx, ownerId: string, input: AgentInput, base: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
		const config = { ...base };
		if (input.model !== undefined) config.model = modelRef(input.model, "model");
		if (input.fallbacks !== undefined) config.fallbacks = (input.fallbacks as unknown[]).map((m) => modelRef(m, "fallbacks")!);
		if (input.apps !== undefined) config.apps = strings(input.apps, "apps");
		// Skills are folders on the person's computer (`/workspace/skills`), so a name here is not checked against anything: the list only narrows which of them the agent is told of.
		if (input.skills !== undefined) config.skills = strings(input.skills, "skills");
		if (input.memoryScopes !== undefined) {
			const keys = strings(input.memoryScopes, "memoryScopes");
			const have = new Set((await tx.query("SELECT key FROM pim_app.memory_scopes WHERE key = ANY($1)", [keys])).rows.map((r) => r.key));
			const missing = keys.filter((k) => !have.has(k));
			if (missing.length) throw new BadRequestError(`No such memory scope: ${missing.join(", ")}`);
			config.memoryScopes = keys;
		}
		for (const key of ["contacts", "delegates"] as const) {
			if (input[key] === undefined) continue;
			const ids = strings(input[key], key);
			const have = new Set((await tx.query("SELECT id FROM pim_app.agents WHERE id = ANY($1) AND deleted_at IS NULL", [ids])).rows.map((r) => r.id));
			const missing = ids.filter((i) => !have.has(i));
			if (missing.length) throw new BadRequestError(`${key} must be your own agents: ${missing.join(", ")}`);
			config[key] = ids;
		}
		return config;
	}

	#check(input: AgentInput) {
		if (input.name !== undefined && (typeof input.name !== "string" || !input.name.trim() || input.name.length > 60)) throw new BadRequestError("An agent needs a name of up to 60 characters");
		if (input.role != null && (typeof input.role !== "string" || !input.role.trim() || input.role.length > 60)) throw new BadRequestError("A role is up to 60 characters");
		if (input.description != null && (typeof input.description !== "string" || input.description.length > 280)) throw new BadRequestError("A description is up to 280 characters");
		if (input.instructions !== undefined && (typeof input.instructions !== "string" || input.instructions.length > 20_000)) throw new BadRequestError("Instructions are up to 20,000 characters");
		if (input.color != null && !AGENT_COLORS.includes(input.color)) throw new BadRequestError(`color must be one of ${AGENT_COLORS.join(", ")}, or null`);
		if (input.emoji != null && !(typeof input.emoji === "string" && (ICON_NAME.test(input.emoji) || ONE_EMOJI.test(input.emoji)))) throw new BadRequestError("symbol must be an icon's name, such as rocket, or one emoji, or null");
	}

	/** Each of the person's agents has a name of its own, whatever the case, so neither they nor the app mistake one for another. `self` is the agent being changed. */
	async #unique(tx: Tx, name: string | undefined, self: string | null): Promise<void> {
		if (name === undefined) return;
		const taken = (await tx.query("SELECT coalesce(role, config->'legacy'->>'role', name) AS role FROM pim_app.agents WHERE deleted_at IS NULL AND lower(btrim(name)) = lower($1) AND id IS DISTINCT FROM $2", [name, self])).rows[0];
		if (taken) throw new ConflictError(`You already have an agent named ${name}: ${taken.role}. Each agent has a name of its own.`, "agent_name_taken");
	}

	async create(p: Principal, input: AgentInput & { name: string }): Promise<Agent> {
		await this.authz.enforce(p, "api:write");
		input = withSymbol(input);
		this.#check(input);
		const id = newId("a");
		return this.db.owner(p.ownerId, async (tx) => {
			await this.#unique(tx, input.name.trim(), null);
			const config = await this.#config(tx, p.ownerId, input);
			await tx.query("INSERT INTO pim_app.agents (id, owner_id, name, instructions, config, emoji, color, icon_key, role, description) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [id, p.ownerId, input.name.trim(), input.instructions ?? "", JSON.stringify(config), input.emoji ?? null, input.color ?? null, input.icon ?? null, (input.role ?? input.name).trim(), input.description ?? ""]);
			return rowToAgent((await tx.query("SELECT * FROM pim_app.agents WHERE id = $1", [id])).rows[0]);
		});
	}

	async list(p: Principal): Promise<Agent[]> {
		await this.authz.enforce(p, "api:read");
		return this.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT * FROM pim_app.agents WHERE deleted_at IS NULL ORDER BY created_at")).rows.map(rowToAgent));
	}

	/** Makes sure the person has an agent, the starter Pim, which is how a new account has one to talk with; it does nothing for an account that has any. Two callers at once make one. */
	async ensureStarter(p: Principal): Promise<void> {
		await this.db.owner(p.ownerId, async (tx) => {
			await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`starter-agent:${p.ownerId}`]);
			if ((await tx.query("SELECT 1 FROM pim_app.agents WHERE deleted_at IS NULL LIMIT 1")).rowCount) return;
			await tx.query("INSERT INTO pim_app.agents (id, owner_id, name, instructions, config, role, description) VALUES ($1,$2,'Pim','','{}','Pim','')", [newId("a"), p.ownerId]);
		});
	}

	/** The id of the person's default agent (`pim_app.default_agent_id()`), or null when they have no agent. */
	async defaultId(p: Principal): Promise<string | null> {
		await this.authz.enforce(p, "api:read");
		return this.db.owner(p.ownerId, async (tx) => ((await tx.query("SELECT pim_app.default_agent_id() AS id")).rows[0]?.id as string | null) ?? null);
	}

	/** Makes `id` the default agent: any active agent may be. The default agent answers chats started without choosing one and has no other privilege. */
	async setDefault(p: Principal, id: string): Promise<void> {
		await this.authz.enforce(p, "api:write");
		await this.db.owner(p.ownerId, async (tx) => {
			if (!(await tx.query("SELECT 1 FROM pim_app.agents WHERE id = $1 AND deleted_at IS NULL", [id])).rowCount) throw new NotFoundError("No such agent");
			await tx.query("INSERT INTO pim_app.owner_settings (owner_id, key, value) VALUES ($1,'default_agent',$2) ON CONFLICT (owner_id, key) DO UPDATE SET value = $2", [p.ownerId, JSON.stringify(id)]);
		});
	}

	/**
	 * Where an agent writes its memories and what it reads: its own scope (`private` for an agent migrated from v1 that wrote there), the named scopes it was given, and `everyone`. A chat with no agent
	 * is answered by the person's default agent (`pim_app.default_agent_id()`); with none, only `everyone` is shared. No agent reads another's own scope.
	 */
	async memoryOf(p: Principal, agentId: string | null): Promise<{ own: string; reads: string[] }> {
		await this.authz.enforce(p, "api:read");
		return this.db.owner(p.ownerId, async (tx) => {
			const row = (await tx.query("SELECT * FROM pim_app.agents WHERE deleted_at IS NULL AND id = coalesce($1, pim_app.default_agent_id())", [agentId])).rows[0];
			if (!row) return { own: "everyone", reads: ["everyone"] };
			const agent = rowToAgent(row);
			return { own: agent.memoryScope, reads: readScopes(agent) };
		});
	}

	async get(p: Principal, id: string): Promise<Agent> {
		await this.authz.enforce(p, "api:read");
		return this.db.owner(p.ownerId, async (tx) => {
			const r = (await tx.query("SELECT * FROM pim_app.agents WHERE id = $1 AND deleted_at IS NULL", [id])).rows[0];
			if (!r) throw new NotFoundError("No such agent");
			return rowToAgent(r);
		});
	}

	async update(p: Principal, id: string, input: AgentInput): Promise<Agent> {
		await this.authz.enforce(p, "api:write");
		input = withSymbol(input);
		this.#check(input);
		return this.db.owner(p.ownerId, async (tx) => {
			const cur = (await tx.query("SELECT config FROM pim_app.agents WHERE id = $1 AND deleted_at IS NULL FOR UPDATE", [id])).rows[0];
			if (!cur) throw new NotFoundError("No such agent");
			if (input.contacts?.includes(id) || input.delegates?.includes(id)) throw new BadRequestError("An agent cannot be its own contact or delegate");
			await this.#unique(tx, input.name?.trim(), id);
			const config = await this.#config(tx, p.ownerId, input, cur.config);
			await tx.query(
				"UPDATE pim_app.agents SET name = coalesce($2, name), instructions = coalesce($3, instructions), config = $4, emoji = CASE WHEN $5 THEN $6 ELSE emoji END, color = CASE WHEN $7 THEN $8 ELSE color END, icon_key = CASE WHEN $9 THEN $10 ELSE icon_key END, role = coalesce($11, role), description = coalesce($12, description), updated_at = now() WHERE id = $1",
				[id, input.name?.trim() ?? null, input.instructions ?? null, JSON.stringify(config), "emoji" in input, input.emoji ?? null, "color" in input, input.color ?? null, "icon" in input, input.icon ?? null, input.role?.trim() ?? null, input.description ?? null],
			);
			return rowToAgent((await tx.query("SELECT * FROM pim_app.agents WHERE id = $1", [id])).rows[0]);
		});
	}

	/**
	 * Deletes an agent, any but the last one, and takes down what was published of it. When it was the default agent, the person's oldest remaining agent is the default from now on.
	 */
	async remove(p: Principal, id: string): Promise<void> {
		await this.authz.enforce(p, "api:write");
		await this.db.owner(p.ownerId, async (tx) => {
			// Held while the count is read, so two deletes at once do not take the last two agents.
			const active = (await tx.query("SELECT id FROM pim_app.agents WHERE deleted_at IS NULL ORDER BY created_at FOR UPDATE")).rows.map((r) => r.id as string);
			if (!active.includes(id)) throw new NotFoundError("No such agent");
			if (active.length === 1) throw new BadRequestError("You need at least one agent: this is your last, so it can't be deleted. Make another first.");
			const wasDefault = (await tx.query("SELECT pim_app.default_agent_id() AS id")).rows[0]?.id === id;
			await tx.query("UPDATE pim_app.agents SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL", [id]);
			if (wasDefault) {
				await tx.query("INSERT INTO pim_app.owner_settings (owner_id, key, value) VALUES ($1,'default_agent',$2) ON CONFLICT (owner_id, key) DO UPDATE SET value = $2", [p.ownerId, JSON.stringify(active.find((other) => other !== id))]);
			}
			// What was published of it is taken down with it: its template leaves the gallery and its bot's link is off.
			await tx.query("DELETE FROM pim_app.templates WHERE owner_id = $1 AND agent_id = $2", [p.ownerId, id]);
			await tx.query("DELETE FROM pim_app.bots WHERE owner_id = $1 AND agent_id = $2", [p.ownerId, id]);
			for (const key of ["contacts", "delegates"]) {
				await tx.query(`UPDATE pim_app.agents SET config = jsonb_set(config, '{${key}}', coalesce((SELECT jsonb_agg(v) FROM jsonb_array_elements(config->'${key}') v WHERE v <> to_jsonb($1::text)), '[]'::jsonb)) WHERE config ? '${key}'`, [id]);
			}
			// Its triggers have nothing to run as now: they say so, instead of looking well until they fire.
			await tx.query("UPDATE pim_app.triggers SET health = 'configuration_error', health_detail = 'The trigger''s agent was deleted' WHERE agent_id = $1 AND lifecycle IN ('draft', 'enabled', 'paused')", [id]);
		});
	}

	/** An admin marks a published template as the one everyone may adopt. */
	async setDefaultTemplate(admin: Principal, templateId: string | null): Promise<void> {
		await this.authz.enforce(admin, "admin:templates");
		await this.db.owner(admin.ownerId, async (tx) => {
			await tx.query("UPDATE pim_app.templates SET default_for_everyone = false WHERE default_for_everyone");
			if (templateId && !(await tx.query("UPDATE pim_app.templates SET default_for_everyone = true WHERE id = $1 AND owner_id = $2", [templateId, admin.ownerId])).rowCount) throw new NotFoundError("Publish the template first; only your own can be the default");
		});
	}

	/** Copies what a template carries into a space: set by the application, which has the objects the icons are copied through. */
	bundles?: Bundles;

	/**
	 * The default-for-everyone agent, adopted into the person's space once: a copy that remembers where it came from, with the role, description, look, icon,
	 * connectors and the agents that come with it. Registration calls it for an account that cannot act yet, so it checks no permission: it only ever gives.
	 */
	async adoptDefault(p: Principal): Promise<Agent | null> {
		const template = await this.db.anonymous(async (tx) => (await tx.query("SELECT id, title, bundle FROM pim_app.templates WHERE default_for_everyone LIMIT 1")).rows[0]);
		if (!template || !this.bundles) return null;
		const existing = await this.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT * FROM pim_app.agents WHERE adopted_from = $1 AND deleted_at IS NULL", [template.id])).rows[0]);
		if (existing) return rowToAgent(existing);
		const b = template.bundle as Bundle;
		const id = await this.bundles.adopt(p.ownerId, { ...b, agent: { ...b.agent, name: b.agent?.name ?? template.title, instructions: b.agent?.instructions ?? "" } }, { adoptedFrom: template.id });
		return this.db.owner(p.ownerId, async (tx) => rowToAgent((await tx.query("SELECT * FROM pim_app.agents WHERE id = $1", [id])).rows[0]));
	}
}
