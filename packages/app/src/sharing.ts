import { OwnerId, type Principal } from "@pim/contracts/identity";
import { Authorizer } from "./authz.ts";
import type { Db } from "./db.ts";
import { BadRequestError, ConflictError, GoneError, NotFoundError, PimError, RefusedError } from "./errors.ts";
import { newId, secret } from "./ids.ts";
import type { Agents } from "./agents.ts";
import type { Bundle, Bundles } from "./bundles.ts";
import type { Conversations } from "./conversations.ts";

/** Where a chat's messages are read from: the runtime's projection. Absent, a shared chat shows its metadata alone. */
export interface TranscriptSource {
	read(ownerId: string, chatId: string, limit: number): Promise<unknown[]>;
	/** Every message of the chat, oldest first, for an export. */
	readAll?(ownerId: string, chatId: string): Promise<unknown[]>;
	/** What the chat's public copy holds: the messages the person read, from the projected transcript. Absent, a public copy has no messages. */
	shared?(ownerId: string, chatId: string): Promise<SharedMessage[]>;
	/** The reply a projected message of the transcript is: the text of a final answer of an agent, not a progress note. Undefined for any other message. */
	reply?(message: unknown): string | undefined;
}

/** One message in a chat's public copy: what the person said (images only counted) or what their agent replied. Nothing else of the chat is in it. */
export type SharedMessage =
	| { role: "user"; text: string; images: number; at: number }
	| { role: "agent"; text: string; widgets: unknown[]; at: number; from?: string };

/** A chat's public copy, as the shared page reads it. */
export type SharedChat = { title: string | null; agent: { name: string; symbol: string | null; color: string | null }; sharedAt: number; messages: SharedMessage[] };

/** A chat's link as its owner sees it: `messages` counts what the copy holds, as of `sharedAt`. The address is the route's to add. */
export type ChatLink = { id: string; sharedAt: number; messages: number };

/** How a shared `.openui` link treats its viewers: `view` (the default) is read-only; `interactive` allows local state but never a turn or a write. */
export type OpenUiShareMode = "view" | "interactive";

/** What a `.openui` file's public link holds: the file, its mode, and the only roots its viewers may read under. */
export type SharedOpenUi = { path: string; mode: OpenUiShareMode; roots: string[]; sharedAt: number };

/** A `.openui` file's link as its owner sees it. The address is the route's to add. */
export type OpenUiLink = { id: string; sharedAt: number; path: string; mode: OpenUiShareMode; roots: string[] };

/** A canonical workspace `.openui` path under `/workspace`, or null when `value` is not one: absolute, with no way out of the root. */
function openUiPath(value: unknown): string | null {
	if (typeof value !== "string" || !value.startsWith("/workspace/") || value.includes("\\") || value.includes("\0") || !value.endsWith(".openui")) return null;
	const segments = value.slice("/workspace/".length).split("/");
	if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
	return value;
}

/** A canonical workspace folder under `/workspace` (or the root itself), or null when `value` is not one. */
function workspaceFolder(value: unknown): string | null {
	if (value === "/workspace") return value;
	if (typeof value !== "string" || !value.startsWith("/workspace/") || value.includes("\\") || value.includes("\0")) return null;
	const segments = value.slice("/workspace/".length).split("/");
	if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
	return value;
}

/** What a person may publish of each: templates, published apps and bots. */
export const MAX_PUBLISHED = 20;

/** At most this much JSON in one copy. */
export const MAX_SHARED_BYTES = 1_000_000;

/**
 * Circles, shared chats, people and profiles, visits, bots, templates and the account export: how a person's space meets other people's.
 * What is shared is shared on purpose and read-only: row-level security lets a circle's members read the circle and what is shared with it,
 * never write it, and never see anything else of the owner's.
 */
export class Sharing {
	constructor(
		private readonly db: Db,
		private readonly conversations: Conversations,
		private readonly agents: Agents,
		private readonly transcripts?: TranscriptSource,
		private readonly authz = new Authorizer(db),
	) {}

	// ---- circles ----

	async createCircle(p: Principal, name: string) {
		await this.authz.enforce(p, "api:write");
		if (!name?.trim() || name.length > 60) throw new BadRequestError("A circle needs a name of up to 60 characters");
		const id = newId("ci");
		await this.db.owner(p.ownerId, (tx) => tx.query("INSERT INTO pim_app.circles (id, owner_id, name) VALUES ($1,$2,$3)", [id, p.ownerId, name.trim()]));
		return { id, name: name.trim(), members: [] as string[] };
	}

	async circles(p: Principal) {
		await this.authz.enforce(p, "api:read");
		return this.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT id, name, members, owner_id = $1 AS mine FROM pim_app.circles ORDER BY name", [p.ownerId])).rows.map((r) => ({ id: r.id as string, name: r.name as string, members: r.mine ? (r.members as string[]) : undefined, mine: r.mine as boolean })));
	}

	async renameCircle(p: Principal, id: string, name: string) {
		await this.authz.enforce(p, "api:write");
		if (!(await this.db.owner(p.ownerId, async (tx) => (await tx.query("UPDATE pim_app.circles SET name = $2 WHERE id = $1 AND owner_id = $3", [id, name.trim(), p.ownerId])).rowCount))) throw new NotFoundError("No such circle");
	}

	/** Deleting a circle stops everything shared with it, at the next look of anyone in it. */
	async deleteCircle(p: Principal, id: string) {
		await this.authz.enforce(p, "api:write");
		await this.db.owner(p.ownerId, async (tx) => {
			if (!(await tx.query("DELETE FROM pim_app.circles WHERE id = $1 AND owner_id = $2", [id, p.ownerId])).rowCount) throw new NotFoundError("No such circle");
			await tx.query("DELETE FROM pim_app.shares WHERE audience = $1", [`circle:${id}`]);
			await tx.query("UPDATE pim_app.artifacts SET circles = array_remove(circles, $1), access = CASE WHEN cardinality(array_remove(circles, $1)) = 0 AND access = 'shared' THEN 'private' ELSE access END WHERE $1 = ANY(circles)", [id]);
		});
	}

	/** Adds a person by username. Guests, the suspended and the deleted cannot be added. */
	async addMember(p: Principal, circleId: string, username: string) {
		await this.authz.enforce(p, "api:write");
		const target = await this.db.anonymous(async (tx) => (await tx.query("SELECT owner_id, role, status FROM pim_app.accounts WHERE username = $1", [username.trim().toLowerCase().replace(/^@/, "")])).rows[0]);
		if (!target || target.status !== "active") throw new NotFoundError("No one by that name");
		if (target.role === "guest") throw new RefusedError("Guests cannot be in circles.", "guest");
		if (target.owner_id === p.ownerId) throw new BadRequestError("You are in your own circles already");
		await this.db.owner(p.ownerId, async (tx) => {
			if (!(await tx.query("UPDATE pim_app.circles SET members = CASE WHEN $2 = ANY(members) THEN members ELSE members || $2 END WHERE id = $1 AND owner_id = $3", [circleId, target.owner_id, p.ownerId])).rowCount) throw new NotFoundError("No such circle");
		});
		return { ownerId: target.owner_id as string };
	}

	async removeMember(p: Principal, circleId: string, memberOwnerId: string) {
		await this.authz.enforce(p, "api:write");
		if (!(await this.db.owner(p.ownerId, async (tx) => (await tx.query("UPDATE pim_app.circles SET members = array_remove(members, $2) WHERE id = $1 AND owner_id = $3", [circleId, memberOwnerId, p.ownerId])).rowCount))) throw new NotFoundError("No such circle");
	}

	/** What the circles you are in have shared with you: other people's apps and shared chats, newest first. */
	async activity(p: Principal) {
		await this.authz.enforce(p, "api:read");
		return this.db.owner(p.ownerId, async (tx) => {
			const apps = (await tx.query("SELECT a.owner_id, a.id, a.title, a.kind, a.latest_version, a.updated_at, ac.username FROM pim_app.artifacts a JOIN pim_app.accounts ac ON ac.owner_id = a.owner_id WHERE a.owner_id <> $1 ORDER BY a.updated_at DESC LIMIT 50", [p.ownerId])).rows;
			return apps.map((r) => ({ kind: "app" as const, ownerId: r.owner_id as string, from: r.username as string, id: r.id as string, title: r.title as string, appKind: r.kind as string, version: r.latest_version as number, at: r.updated_at as Date }));
		});
	}

	/** One shared app, as its latest version, read only. The viewer must be in a circle it is shared with (row-level security decides). */
	async sharedApp(p: Principal, ownerId: string, id: string) {
		const role = (await this.authz.account(p.ownerId))?.role;
		if (role === "guest") throw new RefusedError("Guests cannot open shared apps.", "guest");
		await this.authz.requireLive(ownerId, "shared:read").catch((e) => { if (e instanceof GoneError) throw new NotFoundError(); throw new NotFoundError(); });
		const row = await this.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT a.title, a.kind, a.latest_version, v.files FROM pim_app.artifacts a JOIN pim_app.artifact_versions v ON v.artifact_id = a.id AND v.owner_id = a.owner_id AND v.version = a.latest_version WHERE a.owner_id = $1 AND a.id = $2", [ownerId, id])).rows[0]);
		if (!row) throw new NotFoundError();
		return { id, ownerId, title: row.title as string, kind: row.kind as string, version: row.latest_version as number, files: row.files as Record<string, string> };
	}

	// ---- shared chats ----

	/**
	 * Makes a chat's public link, or updates the one it has, which keeps its address: the copy it shows is made now, and stays as it is until the owner updates the link
	 * again. A chat with someone else's agent, an empty chat and one too long for a link are refused.
	 */
	async shareChat(p: Principal, chatId: string): Promise<ChatLink> {
		await this.authz.enforce(p, "api:write");
		await this.conversations.get(p.ownerId, chatId);
		const info = await this.db.owner(p.ownerId, async (tx) => (await tx.query(
			`SELECT c.title, c.kind, coalesce(a.name, c.ephemeral_agent->>'name') AS name, a.emoji, a.color FROM pim_app.conversations c
			 LEFT JOIN pim_app.agents a ON a.id = coalesce(c.agent_id, pim_app.default_agent_id()) AND c.ephemeral_agent IS NULL AND a.deleted_at IS NULL
			 WHERE c.public_chat_id = $1`, [chatId])).rows[0]);
		if (info?.kind === "visit") throw new BadRequestError("A chat with someone else's agent can't have a public link");
		const copy: SharedChat = {
			title: (info?.title as string | null) ?? null,
			agent: { name: (info?.name as string | null) ?? "Pim", symbol: (info?.emoji as string | null) ?? null, color: (info?.color as string | null) ?? null },
			sharedAt: Date.now(),
			messages: (await this.transcripts?.shared?.(p.ownerId, chatId)) ?? [],
		};
		if (copy.messages.length === 0) throw new ConflictError("This chat has nothing to share yet");
		if (Buffer.byteLength(JSON.stringify(copy)) > MAX_SHARED_BYTES) throw new PimError(413, "too_large", "This chat is too long for a public link");
		const id = await this.db.owner(p.ownerId, async (tx) => {
			const cur = (await tx.query("SELECT link FROM pim_app.shares WHERE kind = 'chat' AND resource_id = $1", [chatId])).rows[0];
			if (cur) {
				await tx.query("UPDATE pim_app.shares SET copy = $2, shared_at = to_timestamp($3 / 1000.0) WHERE kind = 'chat' AND resource_id = $1", [chatId, JSON.stringify(copy), copy.sharedAt]);
				return cur.link as string;
			}
			const link = secret(12);
			await tx.query("INSERT INTO pim_app.shares (id, owner_id, kind, resource_id, audience, link, copy, shared_at) VALUES ($1,$2,'chat',$3,'link',$4,$5,to_timestamp($6 / 1000.0))", [newId("sh"), p.ownerId, chatId, link, JSON.stringify(copy), copy.sharedAt]);
			return link;
		});
		return { id, sharedAt: copy.sharedAt, messages: copy.messages.length };
	}

	async unshareChat(p: Principal, chatId: string): Promise<void> {
		await this.authz.enforce(p, "api:write");
		await this.db.owner(p.ownerId, (tx) => tx.query("DELETE FROM pim_app.shares WHERE kind = 'chat' AND resource_id = $1", [chatId]));
	}

	/** The chat's link, or null without one (a link made before copies were kept shows nothing, so it counts as none until it is updated). */
	async sharedChatLink(p: Principal, chatId: string): Promise<{ link: ChatLink | null }> {
		await this.authz.enforce(p, "api:read");
		return this.db.owner(p.ownerId, async (tx) => {
			const r = (await tx.query("SELECT link, (extract(epoch FROM shared_at) * 1000)::float8 AS shared_at, jsonb_array_length(copy -> 'messages') AS messages FROM pim_app.shares WHERE kind = 'chat' AND resource_id = $1 AND copy IS NOT NULL", [chatId])).rows[0];
			return { link: r ? { id: r.link as string, sharedAt: Math.round(r.shared_at as number), messages: Number(r.messages) } : null };
		});
	}

	/** `/api/shared/:owner/:link`: public, the copy made when the link was made or last updated. A deleted author's chat is gone (410); a suspended author's stays up. */
	async readSharedChat(ownerId: string, link: string): Promise<SharedChat> {
		const share = await this.db.lookup(link, async (tx) => (await tx.query("SELECT resource_id, copy FROM pim_app.shares WHERE link = $1 AND owner_id = $2 AND copy IS NOT NULL", [link, ownerId])).rows[0]);
		if (!share) throw new NotFoundError();
		const author = await this.authz.account(ownerId);
		if (!author || author.status === "deleting" || author.status === "deleted") throw new GoneError("The author has deleted their account");
		await this.conversations.get(ownerId, share.resource_id);
		return share.copy as SharedChat;
	}

	// ---- shared .openui files ----

	/**
	 * Makes a `.openui` file's public link, or updates the one it has, keeping its address. The link reads the file
	 * live and, through its `Query`s, only what sits under the scoped roots: the file's folder, plus any roots the
	 * owner names here. The mode is the owner's choice: `view` (default) is read-only, `interactive` allows local
	 * state and forms but never a turn to the assistant or a workspace write.
	 */
	async shareOpenUi(p: Principal, path: string, input: { mode?: unknown; roots?: unknown } = {}): Promise<OpenUiLink> {
		await this.authz.enforce(p, "api:write");
		const file = openUiPath(path);
		if (file === null) throw new BadRequestError("A share link is for a .openui file under /workspace");
		const mode: OpenUiShareMode = input.mode === "interactive" ? "interactive" : "view";
		const folder = file.slice(0, file.lastIndexOf("/")) || "/workspace";
		const roots = [folder];
		if (Array.isArray(input.roots)) {
			for (const root of input.roots) {
				const named = workspaceFolder(root);
				if (named === null) throw new BadRequestError("Share roots must be folders under /workspace");
				if (!roots.includes(named)) roots.push(named);
			}
		}
		const copy: SharedOpenUi = { path: file, mode, roots, sharedAt: Date.now() };
		const id = await this.db.owner(p.ownerId, async (tx) => {
			const cur = (await tx.query("SELECT link FROM pim_app.shares WHERE kind = 'openui' AND resource_id = $1", [file])).rows[0];
			if (cur) {
				await tx.query("UPDATE pim_app.shares SET copy = $2, shared_at = to_timestamp($3 / 1000.0) WHERE kind = 'openui' AND resource_id = $1", [file, JSON.stringify(copy), copy.sharedAt]);
				return cur.link as string;
			}
			const link = secret(12);
			await tx.query("INSERT INTO pim_app.shares (id, owner_id, kind, resource_id, audience, link, copy, shared_at) VALUES ($1,$2,'openui',$3,'link',$4,$5,to_timestamp($6 / 1000.0))", [newId("sh"), p.ownerId, file, link, JSON.stringify(copy), copy.sharedAt]);
			return link;
		});
		return { id, sharedAt: copy.sharedAt, path: file, mode, roots };
	}

	async unshareOpenUi(p: Principal, path: string): Promise<void> {
		await this.authz.enforce(p, "api:write");
		const file = openUiPath(path);
		if (file === null) throw new BadRequestError("A share link is for a .openui file under /workspace");
		await this.db.owner(p.ownerId, (tx) => tx.query("DELETE FROM pim_app.shares WHERE kind = 'openui' AND resource_id = $1", [file]));
	}

	/** The `.openui` file's link, or null without one. */
	async openUiLink(p: Principal, path: string): Promise<{ link: OpenUiLink | null }> {
		await this.authz.enforce(p, "api:read");
		const file = openUiPath(path);
		if (file === null) throw new BadRequestError("A share link is for a .openui file under /workspace");
		return this.db.owner(p.ownerId, async (tx) => {
			const r = (await tx.query("SELECT link, copy, (extract(epoch FROM shared_at) * 1000)::float8 AS shared_at FROM pim_app.shares WHERE kind = 'openui' AND resource_id = $1 AND copy IS NOT NULL", [file])).rows[0];
			if (!r) return { link: null };
			const copy = r.copy as SharedOpenUi;
			return { link: { id: r.link as string, sharedAt: Math.round(r.shared_at as number), path: copy.path, mode: copy.mode, roots: copy.roots } };
		});
	}

	/** `/api/shared-openui/:owner/:link`: public, what the link holds. The file's bytes are the caller's to scope and read. */
	async readSharedOpenUi(ownerId: string, link: string): Promise<SharedOpenUi> {
		const share = await this.db.lookup(link, async (tx) => (await tx.query("SELECT copy FROM pim_app.shares WHERE link = $1 AND owner_id = $2 AND kind = 'openui' AND copy IS NOT NULL", [link, ownerId])).rows[0]);
		if (!share) throw new NotFoundError();
		const author = await this.authz.account(ownerId);
		if (!author || author.status === "deleting" || author.status === "deleted") throw new GoneError("The author has deleted their account");
		return share.copy as SharedOpenUi;
	}

	/**
	 * Whether a link may read `requested`: the shared `.openui` file itself, or a file under its scoped roots, and
	 * nothing else — a viewer naming any other workspace file is answered as if it were not there.
	 */
	async sharedOpenUiScope(ownerId: string, link: string, requested: unknown): Promise<{ shared: SharedOpenUi; path: string }> {
		const shared = await this.readSharedOpenUi(ownerId, link);
		const path = typeof requested === "string" && (requested === "/workspace" || (requested.startsWith("/workspace/") && !requested.includes("\\") && !requested.includes("\0")))
			? requested
			: null;
		if (path === null) throw new NotFoundError();
		const segments = path.slice("/workspace/".length).split("/");
		if (path !== shared.path && !shared.roots.some((root) => path === root || path.startsWith(`${root}/`))) throw new NotFoundError();
		if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) throw new NotFoundError();
		return { shared, path };
	}

	// ---- profiles and people ----

	async profile(p: Principal) {
		await this.authz.enforce(p, "api:read");
		return this.db.owner(p.ownerId, async (tx) => {
			const r = (await tx.query("SELECT display_name, bio, published FROM pim_app.profiles WHERE owner_id = $1", [p.ownerId])).rows[0];
			// An unset name or bio is null, as in v1: the web app then shows the username's initial instead of an empty avatar.
			return { displayName: (r?.display_name || null) as string | null, bio: (r?.bio || null) as string | null, published: (r?.published ?? false) as boolean };
		});
	}

	async setProfile(p: Principal, input: { displayName?: string; bio?: string; published?: boolean }) {
		await this.authz.enforce(p, "api:write");
		if ((input.displayName?.length ?? 0) > 80 || (input.bio?.length ?? 0) > 1000) throw new BadRequestError("A display name is up to 80 characters and a bio up to 1000");
		await this.db.owner(p.ownerId, (tx) => tx.query("INSERT INTO pim_app.profiles (owner_id, display_name, bio, published) VALUES ($1, coalesce($2, ''), coalesce($3, ''), coalesce($4, false)) ON CONFLICT (owner_id) DO UPDATE SET display_name = coalesce($2, profiles.display_name), bio = coalesce($3, profiles.bio), published = coalesce($4, profiles.published), updated_at = now()", [p.ownerId, input.displayName ?? null, input.bio ?? null, input.published ?? null]));
		return this.profile(p);
	}

	/** `/api/people/:username`: a published profile with the person's published templates and bots. Unpublished, deleted and unknown are all 404. */
	async person(username: string) {
		const acct = await this.db.anonymous(async (tx) => (await tx.query("SELECT a.owner_id, a.username, a.status, p.display_name, p.bio FROM pim_app.accounts a JOIN pim_app.profiles p ON p.owner_id = a.owner_id WHERE a.username = $1 AND p.published", [username.toLowerCase()])).rows[0]);
		if (!acct || acct.status === "deleted" || acct.status === "deleting") throw new NotFoundError();
		return this.db.anonymous(async (tx) => ({
			username: acct.username as string, displayName: acct.display_name as string, bio: acct.bio as string,
			templates: (await tx.query("SELECT id, title FROM pim_app.templates WHERE owner_id = $1 ORDER BY published_at DESC", [acct.owner_id])).rows.map((r) => ({ id: r.id as string, title: r.title as string })),
			bots: (await tx.query("SELECT id, name FROM pim_app.bots WHERE owner_id = $1 ORDER BY created_at", [acct.owner_id])).rows.map((r) => ({ id: r.id as string, name: r.name as string })),
		}));
	}

	// ---- bots, visits ----

	/** Shares one of your agents as a bot anyone signed in may visit. */
	async createBot(p: Principal, agentId: string, name?: string) {
		const { id } = await this.shareBot(p, agentId, name);
		return { id };
	}

	/**
	 * Shares one of your agents as a bot, or shares it again: a bot is the agent, and the agents that come with it, as they are when it is shared, under the same
	 * link, so a later edit of the agent reaches guests only when it is shared again (their copies follow at their next request). Its name is the agent's name then.
	 */
	async shareBot(p: Principal, agentId: string, name?: string): Promise<{ id: string; created: boolean }> {
		await this.authz.enforce(p, "api:write");
		const agent = await this.agents.get(p, agentId);
		return this.db.owner(p.ownerId, async (tx) => {
			const snapshot = (await this.bundles?.of(tx, p.ownerId, agentId)) ?? null;
			const known = (await tx.query("SELECT id FROM pim_app.bots WHERE owner_id = $1 AND agent_id = $2 FOR UPDATE", [p.ownerId, agentId])).rows[0];
			if (known) {
				await tx.query("UPDATE pim_app.bots SET name = $3, snapshot = $4, shared_at = now() WHERE id = $1 AND owner_id = $2", [known.id, p.ownerId, name?.trim() || agent.name, JSON.stringify(snapshot)]);
				return { id: known.id as string, created: false };
			}
			if ((await tx.query("SELECT count(*)::int AS n FROM pim_app.bots WHERE owner_id = $1", [p.ownerId])).rows[0].n >= MAX_PUBLISHED) throw new PimError(409, "limit", `You can share ${MAX_PUBLISHED} agents as bots. Stop sharing one first.`);
			const id = `bot_${secret(9)}`;
			await tx.query("INSERT INTO pim_app.bots (id, owner_id, name, agent_id, snapshot) VALUES ($1,$2,$3,$4,$5)", [id, p.ownerId, name?.trim() || agent.name, agentId, JSON.stringify(snapshot)]);
			return { id, created: true };
		});
	}

	async bots(p: Principal) {
		await this.authz.enforce(p, "api:read");
		return this.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT id, name, agent_id FROM pim_app.bots WHERE owner_id = $1 ORDER BY created_at", [p.ownerId])).rows.map((r) => ({ id: r.id as string, name: r.name as string, agentId: r.agent_id as string })));
	}

	async removeBot(p: Principal, id: string) {
		await this.authz.enforce(p, "api:write");
		if (!(await this.db.owner(p.ownerId, async (tx) => (await tx.query("DELETE FROM pim_app.bots WHERE id = $1 AND owner_id = $2", [id, p.ownerId])).rowCount))) throw new NotFoundError("No such bot");
	}

	async bot(id: string) {
		const r = await this.db.anonymous(async (tx) => (await tx.query("SELECT b.id, b.name, a.username, a.status FROM pim_app.bots b JOIN pim_app.accounts a ON a.owner_id = b.owner_id WHERE b.id = $1", [id])).rows[0]);
		if (!r || r.status === "deleted" || r.status === "deleting") throw new NotFoundError();
		return { id: r.id as string, name: r.name as string, owner: r.username as string };
	}

	/**
	 * Visits someone's bot: a chat in the host's space with the visitor as its guest. Both must be live; a guest account may visit (that is what guests
	 * are for), but only the host's bot, and the host's other agents are not reachable. The visit is recorded in the host's space.
	 */
	async visit(p: Principal, username: string, botId: string) {
		await this.authz.enforce(p, "api:write");
		const host = await this.db.anonymous(async (tx) => (await tx.query("SELECT owner_id FROM pim_app.accounts WHERE username = $1", [username.toLowerCase()])).rows[0]);
		if (!host) throw new NotFoundError("No one by that name");
		await this.authz.requireLive(host.owner_id, "visit");
		const bot = await this.db.owner(host.owner_id, async (tx) => (await tx.query("SELECT agent_id FROM pim_app.bots WHERE id = $1 AND owner_id = $2", [botId, host.owner_id])).rows[0]);
		if (!bot) throw new NotFoundError("That bot isn't offered");
		const hostPrincipal: Principal = { kind: "agent", ownerId: OwnerId.parse(host.owner_id), agentId: `visit:${p.ownerId}` };
		const chatId = await this.conversations.create(hostPrincipal, { agentId: bot.agent_id, kind: "visit", title: "Visit" });
		const visitId = newId("vi");
		await this.db.owner(host.owner_id, (tx) => tx.query("INSERT INTO pim_app.visits (id, owner_id, visitor, bot_id, public_chat_id) VALUES ($1,$2,$3,$4,$5)", [visitId, host.owner_id, p.ownerId, botId, chatId]));
		return { visitId, chatId, host: host.owner_id as string };
	}

	async visits(p: Principal) {
		await this.authz.enforce(p, "api:read");
		return this.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT id, visitor, bot_id, public_chat_id, created_at FROM pim_app.visits ORDER BY created_at DESC LIMIT 100")).rows.map((r) => ({ id: r.id as string, visitor: r.visitor as string, botId: r.bot_id as string, chatId: r.public_chat_id as string, at: r.created_at as Date })));
	}

	// ---- templates and the gallery ----

	/** Copies what a template carries into a space: set by the application, which has the objects the icons are copied through. */
	bundles?: Bundles;

	/**
	 * Publishes an agent as a template: its name, role, description, look and connectors, and the agents that come with it (its contacts, and theirs), nothing of
	 * their memory. At most `MAX_PUBLISHED` a person; publishing an agent again replaces its template.
	 */
	async publishTemplate(p: Principal, agentId: string, title?: string) {
		await this.authz.enforce(p, "api:write");
		const agent = await this.agents.get(p, agentId);
		let id = `tpl_${secret(9)}`;
		await this.db.owner(p.ownerId, async (tx) => {
			const bundle = (await this.bundles?.of(tx, p.ownerId, agentId)) ?? { agent: { name: agent.name, instructions: agent.instructions, emoji: agent.emoji, color: agent.color } };
			// Publishing again replaces what was published, under the same id: its links, its default-for-everyone mark and the count of its uses stay.
			const current = (await tx.query("SELECT id FROM pim_app.templates WHERE owner_id = $1 AND agent_id = $2", [p.ownerId, agentId])).rows[0];
			if (current) {
				id = current.id as string;
				await tx.query("UPDATE pim_app.templates SET title = $3, bundle = $4, published_at = now() WHERE id = $1 AND owner_id = $2", [id, p.ownerId, title?.trim() || agent.name, JSON.stringify(bundle)]);
				return;
			}
			if ((await tx.query("SELECT count(*)::int AS n FROM pim_app.templates WHERE owner_id = $1", [p.ownerId])).rows[0].n >= MAX_PUBLISHED) throw new PimError(409, "limit", `You can publish ${MAX_PUBLISHED} agents. Unpublish one first.`);
			await tx.query("INSERT INTO pim_app.templates (id, owner_id, agent_id, title, bundle) VALUES ($1,$2,$3,$4,$5)", [id, p.ownerId, agentId, title?.trim() || agent.name, JSON.stringify(bundle)]);
		});
		return { id };
	}

	async unpublishTemplate(p: Principal, agentId: string) {
		await this.authz.enforce(p, "api:write");
		await this.db.owner(p.ownerId, (tx) => tx.query("DELETE FROM pim_app.templates WHERE owner_id = $1 AND agent_id = $2", [p.ownerId, agentId]));
	}

	/** An operator takes a published template down, whoever published it. */
	async removeTemplate(admin: Principal, id: string): Promise<void> {
		await this.authz.enforce(admin, "admin:templates");
		const found = await this.db.owner(admin.ownerId, async (tx) => (await tx.query("SELECT owner_id FROM pim_app.templates WHERE id = $1", [id])).rows[0]);
		if (!found) throw new NotFoundError("No such template");
		await this.db.owner(found.owner_id, (tx) => tx.query("DELETE FROM pim_app.templates WHERE id = $1 AND owner_id = $2", [id, found.owner_id]));
	}

	/** The gallery: every published template, except those whose author was deleted. */
	async templates(p: Principal) {
		await this.authz.enforce(p, "api:read");
		return this.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT t.id, t.title, a.username, t.published_at FROM pim_app.templates t JOIN pim_app.accounts a ON a.owner_id = t.owner_id WHERE a.status NOT IN ('deleting', 'deleted') ORDER BY t.published_at DESC LIMIT 100")).rows.map((r) => ({ id: r.id as string, title: r.title as string, author: r.username as string, publishedAt: r.published_at as Date })));
	}

	async template(p: Principal, id: string) {
		await this.authz.enforce(p, "api:read");
		const r = await this.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT t.id, t.title, t.bundle, a.username FROM pim_app.templates t JOIN pim_app.accounts a ON a.owner_id = t.owner_id WHERE t.id = $1 AND a.status NOT IN ('deleting', 'deleted')", [id])).rows[0]);
		if (!r) throw new NotFoundError("No such template");
		return { id: r.id as string, title: r.title as string, author: r.username as string, bundle: r.bundle as Bundle };
	}

	/** Uses a template: copies of its agent and of the agents that come with it in your space, each remembering where it came from. */
	async useTemplate(p: Principal, id: string) {
		await this.authz.enforce(p, "api:write");
		const t = await this.template(p, id);
		const agentId = await this.bundles!.adopt(p.ownerId, t.bundle, { adoptedFrom: id });
		return this.agents.get(p, agentId);
	}

	// ---- export ----

	/** Everything of the account that is the person's own, as JSON. Secrets (credentials, sessions, tokens, keys, sealed values) are never in it. */
	async export(p: Principal): Promise<Record<string, unknown>> {
		await this.authz.enforce(p, "api:read");
		const take = async (sql: string, params: unknown[] = []) => this.db.owner(p.ownerId, async (tx) => (await tx.query(sql, params)).rows);
		const account = await this.authz.account(p.ownerId);
		// A few chats at a time: a chat may be read over a connection, or a call, of its own.
		const chats = await take("SELECT public_chat_id AS id, title, kind, created_at, archived_at FROM pim_app.conversations WHERE deleted_at IS NULL");
		const read: Record<string, unknown>[] = [];
		for (let start = 0; start < chats.length; start += 4) read.push(...(await Promise.all(chats.slice(start, start + 4).map(async (chat) => ({ ...chat, messages: (await this.transcripts?.readAll?.(p.ownerId, chat.id as string)) ?? [] })))));
		return {
			exportedAt: new Date().toISOString(),
			account: { username: account!.username, role: account!.role },
			profile: await this.profile(p),
			agents: await take("SELECT id, name, instructions, emoji, color, config, created_at FROM pim_app.agents WHERE deleted_at IS NULL"),
			memories: await take("SELECT id, scope, title, body, created_at FROM pim_app.memories WHERE deleted_at IS NULL"),
			goals: await take("SELECT g.id, g.title, g.status, (SELECT coalesce(jsonb_agg(jsonb_build_object('title', s.title, 'done', s.done) ORDER BY s.position), '[]') FROM pim_app.goal_steps s WHERE s.goal_id = g.id) AS steps FROM pim_app.goals g"),
			triggers: await take("SELECT id, lifecycle, spec FROM pim_app.triggers WHERE lifecycle <> 'deleted'"),
			chats: read,
			settings: Object.fromEntries((await take("SELECT key, value FROM pim_app.owner_settings WHERE key LIKE 'settings.%' OR key IN ('model', 'your_name')")).map((r) => [(r.key as string).replace(/^settings\./, ""), r.value])),
			approvals: await take("SELECT id, public_chat_id AS chat, tool, state, created_at, decided_at FROM pim_app.approvals ORDER BY created_at"),
			permissions: await take("SELECT audience, app, tool, permission FROM pim_app.tool_permissions").catch(() => []), // the server's migrations make this table; the application alone has none
			usage: await take("SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*)::int AS requests, sum(input_tokens)::bigint AS input, sum(output_tokens)::bigint AS output FROM pim_app.model_calls WHERE at >= now() - interval '90 days' GROUP BY 1 ORDER BY 1"),
			apps: await take("SELECT a.id, a.title, a.kind, a.latest_version, (SELECT jsonb_agg(jsonb_build_object('version', v.version, 'files', v.files) ORDER BY v.version) FROM pim_app.artifact_versions v WHERE v.artifact_id = a.id) AS versions FROM pim_app.artifacts a WHERE a.owner_id = $1", [p.ownerId]),
			circles: await take("SELECT id, name, members FROM pim_app.circles WHERE owner_id = $1", [p.ownerId]),
			// What the server's own tables hold (their migrations make them; the application alone has none), and what other people's spaces and the account's sign-ins say of this one.
			notes: await take("SELECT note_id AS id, title, version, created_at FROM pim_app.notes WHERE deleted_at IS NULL ORDER BY created_at"),
			appData: await take("SELECT app_key AS app, scope, key, value, updated_at FROM pim_app.app_data ORDER BY app_key, scope, key").catch(() => []),
			files: await take("SELECT key, content_type, size, created_at FROM pim_app.objects WHERE purpose = 'file' AND deleted_at IS NULL ORDER BY created_at"),
			notifications: await take("SELECT id, kind, public_chat_id AS chat, title, body, created_at, read_at FROM pim_app.notifications ORDER BY created_at").catch(() => []),
			guestActivity: await take("SELECT at, username, audience, tool, outcome, summary FROM pim_app.guest_activity ORDER BY id DESC LIMIT 500").catch(() => []),
			sharedWithMe: await take("SELECT c.owner_id AS owner, a.username, c.name AS circle FROM pim_app.circles c JOIN pim_app.accounts a ON a.owner_id = c.owner_id WHERE $1 = ANY (c.members) AND c.owner_id <> $1", [p.ownerId]),
			passkeys: await take("SELECT name, created_at, last_used_at FROM pim_app.passkeys ORDER BY created_at"),
			identities: await take("SELECT provider, label, created_at, last_used_at FROM pim_app.oidc_identities ORDER BY created_at"),
			tokens: await take("SELECT name, scopes, created_at, last_used_at FROM pim_app.api_tokens WHERE revoked_at IS NULL ORDER BY created_at"),
			connectors: await take("SELECT id, kind, name, url, enabled_tools FROM pim_app.connectors"),
			providers: await take("SELECT id, kind, config FROM pim_app.providers"),
		};
	}
}
