/**
 * What the web app asks for as it starts and as a chat runs, in the v1 API's shapes: settings, the color themes, the installed extensions,
 * notifications and approvals; and the agents list in the shape its pages draw.
 *
 * The default agent is the agent chats started without choosing one answer as: any permanent agent, with no privilege of its own. `owner_settings.default_agent`
 * names it, and `pim_app.default_agent_id()` falls back to the person's oldest agent. The first time the agents are listed for a person with none, a starter agent is made.
 */
import { createHash } from "node:crypto";
import type { Principal } from "@pim/contracts/identity";
import type { App } from "@pim/app/app";
import type { Agent as V2Agent } from "@pim/app/agents";
import { approvalPolicyOf } from "@pim/app/operations";
import { BadRequestError, ForbiddenError, NotFoundError, PimError } from "@pim/app/errors";
import { usageReport, computeReport } from "./usage.ts";
import { customApps } from "./admin-gallery.ts";
import { requireChoices } from "./model.ts";
import { ConnectorService } from "../connector-service.ts";
import { RETIRED_NATIVE_APPS } from "../native/native.ts";
import { MAX_APPS } from "../connector-admin-tools.ts";
import { fromAnotherSite, ok, route, sessionCookieName, setCookie, type Route } from "@pim/app/http";
import { LOCALES } from "@pim/shared/locales";
import { clientAddress } from "../limits.ts";
import { installedExtensions } from "../agent-widgets.ts";
import { PimThemes } from "@pim/shared/themes";
import { pimThemes } from "@pim/shared/theme-data/index";

const DEFAULT_THEME = "tokyo-night";
const themes = new PimThemes([{ id: "pim.themes", themes: pimThemes }], DEFAULT_THEME);
const themeIds = themes.list().themes.map((t: { id: string }) => t.id);

const ms = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : null);

/** A v2 agent in the shape the web app's agent pages draw (`Agent` in web/src/lib/pim-api.ts). */
export function webAgent(a: V2Agent & { updatedAt?: Date }, defaultId: string | null) {
	return {
		id: a.id,
		name: a.name,
		role: a.role,
		description: a.description,
		instructions: a.instructions,
		apps: a.apps,
		skills: a.skills,
		model: a.model,
		fallbacks: a.fallbacks,
		source: a.adoptedFrom ? { template: a.adoptedFrom, author: "" } : null,
		published: null,
		icon: a.icon ? (ms(a.updatedAt ?? a.createdAt) ?? 1) : null,
		symbol: a.emoji,
		color: a.color,
		memoryScope: a.memoryScope,
		memoryScopes: a.memoryScopes,
		default: a.id === defaultId,
		createdAt: ms(a.createdAt) ?? 0,
		updatedAt: ms(a.updatedAt ?? a.createdAt) ?? 0,
	};
}

const putSetting = (app: App, ownerId: string, key: string, value: unknown) =>
	app.db.owner(ownerId, (tx) => tx.query("INSERT INTO pim_app.owner_settings (owner_id, key, value) VALUES ($1,$2,$3) ON CONFLICT (owner_id, key) DO UPDATE SET value = $3", [ownerId, key, JSON.stringify(value)]));
const dropSetting = (app: App, ownerId: string, key: string) => app.db.owner(ownerId, (tx) => tx.query("DELETE FROM pim_app.owner_settings WHERE key = $1", [key]));

/**
 * What a person may give an agent through the app that must be real, as v1 checked it: its connectors are ones this Pim offers (a directory entry, or one of the person's own connections
 * by its id or name; a native connector Pim retired still counts, so an agent that lists one can be saved), at most as many as an agent may list, and its fallback models are ones the person can choose.
 */
async function checkAgentInput(app: App, p: Principal, body: Record<string, unknown>): Promise<void> {
	if (body.apps !== undefined) {
		if (!Array.isArray(body.apps) || body.apps.some((x) => typeof x !== "string")) throw new BadRequestError("Each connector must be a connector's id, such as custom/notes");
		if (new Set(body.apps).size > MAX_APPS) throw new BadRequestError(`An agent works with up to ${MAX_APPS} connectors`);
		const known = new Set([...RETIRED_NATIVE_APPS.keys(), ...new ConnectorService(app, process.env, { fetch, allowPrivate: false, check: async (u) => new URL(u) }).directory(await customApps(app)).map((d) => d.ref), ...(await app.connectors.list(p)).flatMap((c) => [c.id, c.name])]);
		const unknown = (body.apps as string[]).find((ref) => !known.has(ref));
		if (unknown !== undefined) throw new BadRequestError(`This Pim offers no connector ${unknown}`);
	}
	if (body.fallbacks !== undefined) body.fallbacks = await requireChoices(process.env, app, p, body.fallbacks);
}

// ---- settings ----
const SETTINGS: Record<string, (v: unknown) => boolean> = {
	timeZone: (v) => typeof v === "string" && (() => { try { new Intl.DateTimeFormat("en", { timeZone: v }); return true; } catch { return false; } })(),
	approvalPolicy: (v) => ["auto", "explicit"].includes(v as string),
	deviceAlerts: (v) => ["important", "all"].includes(v as string),
	colorMode: (v) => ["light", "dark", "system"].includes(v as string),
	colorTheme: (v) => themeIds.includes(v as string),
	locale: (v) => (LOCALES as readonly string[]).includes(v as string),
	approvalTimeoutSeconds: (v) => v === null || (typeof v === "number" && v >= 0),
};
/** What the person gave of themselves and their agents besides `settings.*`: the name their agents call them, and which agent answers chats started without choosing one. */
const oneLine = (value: unknown, max: number) => typeof value === "string" && value.trim() !== "" && value.trim().length <= max && !/[\r\n]/.test(value);
async function readSettings(app: App, ownerId: string) {
	const { rows, yourName, defaultAgentId } = await app.db.owner(ownerId, async (tx) => ({
		rows: (await tx.query("SELECT key, value FROM pim_app.owner_settings WHERE key LIKE 'settings.%'")).rows,
		yourName: ((await tx.query("SELECT value FROM pim_app.owner_settings WHERE key = 'your_name'")).rows[0]?.value as string | undefined) ?? null,
		defaultAgentId: ((await tx.query("SELECT pim_app.default_agent_id() AS id")).rows[0]?.id as string | null | undefined) ?? null,
	}));
	const own = Object.fromEntries(rows.map((r) => [r.key.slice("settings.".length), r.value]).filter(([k]) => k in SETTINGS));
	// A policy an older release saved, such as `majordomo`, where an agent reviewed approvals, is `explicit` now.
	const settings = { timeZone: process.env.PIM_TIME_ZONE || "UTC", deviceAlerts: "important", ...own, approvalPolicy: approvalPolicyOf(own.approvalPolicy ?? process.env.PIM_APPROVAL_POLICY) };
	// Only the auto policy times out: what it waits before approving is what the person set, else 30 seconds.
	return { ...settings, approvalTimeoutSeconds: settings.approvalPolicy === "auto" ? (own.approvalTimeoutSeconds as number | null | undefined) || 30 : null, yourName, defaultAgentId };
}

// ---- approvals ----
const STATUS: Record<string, "pending" | "approved" | "denied"> = { waiting: "pending", approved: "approved", timed_out_approved: "approved", denied: "denied", timed_out_denied: "denied" };
const isElicitation = (e: unknown): e is { message: string; choices: { value: string; label: string }[] } => typeof e === "object" && e !== null && typeof (e as any).message === "string" && Array.isArray((e as any).choices);
export const webApproval = (r: any) => {
	// The runtime's bookkeeping (task, call, policy resource) is not what the person reads.
	const { taskId: _task, agentId: _agent, callId, resource: _resource, review, explicit, definition: _definition, changed, reason, requestedBy, guestOwner: _g, guestChat: _c, note, result, round: _round, elicitation, choice, ...args } = (r.args ?? {}) as Record<string, unknown>;
	// An approval that an older release's majordomo reviewed keeps what it said and who decided.
	const reviewed = review as { note?: string } | undefined;
	const brief = typeof args.summary === "string" ? args.summary : Object.entries(args).slice(0, 3).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`.slice(0, 120)).join(", ");
	return {
		id: r.id,
		session: r.public_chat_id ?? null,
		action: r.tool,
		// No tool name for an approval every call of which needs a person's own decision: the card offers no "always approve" for it.
		// A tool its connector changed since it was turned On still offers it: the person re-trusts it in one step.
		tool: explicit === true && changed !== true ? null : r.tool,
		reason: typeof reason === "string" ? reason : null,
		args,
		summary: brief ? `${r.tool} — ${brief}` : r.tool,
		status: STATUS[r.state] ?? "pending",
		// What the person said with their decision, and what the action returned once it ran.
		note: typeof note === "string" ? note : r.decided_by === "majordomo" && reviewed?.note ? reviewed.note : null,
		result: typeof result === "string" ? result : null,
		createdAt: ms(r.created_at),
		decidedAt: ms(r.decided_at),
		callId: typeof callId === "string" ? callId : null,
		expiresAt: ms(r.expires_at),
		onTimeout: r.timeout_policy,
		decidedBy: r.state.startsWith("timed_out") ? "timeout" : r.decided_by === null ? null : r.decided_by === "majordomo" ? "majordomo" : r.via_standing_grant ? "always" : "user",
		requestedBy: requestedBy ?? null,
		// A connector server's own approval (MCP form elicitation): what it says and the choices it offers, and the one the person took. Its opaque state is for Pim.
		elicitation: isElicitation(elicitation) ? { message: elicitation.message, choices: elicitation.choices } : null,
		choice: typeof choice === "string" ? choice : null,
	};
};
export const approvalsOf = (app: App, ownerId: string, where = "", params: unknown[] = []) =>
	app.db.owner(ownerId, async (tx) => (await tx.query(`SELECT * FROM pim_app.approvals ${where} ORDER BY created_at DESC LIMIT 200`, params)).rows.map(webApproval));

export const bootRoutes: Route[] = [
	// Registration as the app expects it (v1's `Registered`): the account and its session, and with them the recovery codes it shows once and the
	// setup code its first passkey is made with. Without them the app would go straight in, and the account would have no way back in.
	route("POST", "/auth/register", async (ctx) => {
		const { app, json, secure, header } = ctx;
		if (fromAnotherSite(ctx)) throw new ForbiddenError("register", "csrf");
		const b = await json();
		// Through a bot's link anyone may join as its guest (the bot must still be live); the address is the proxy's header when the deployment trusts one.
		const bot = typeof b.bot === "string" && b.bot ? await app.guests.liveBot(b.bot) : null;
		// Without a browser (`session: true`) there is no passkey to make, so the account starts active; otherwise it is pending until its first
		// passkey, and lapses after a day without one.
		const account = await app.identity.register({ username: String(b.username ?? ""), invite: b.invite, bootstrap: b.bootstrap ?? b.claim, address: clientAddress(ctx, process.env), pending: b.session !== true, ...(bot ? { guestOf: { botId: bot.id, host: bot.host } } : {}) });
		let recoveryCodes: string[];
		let setup: { code: string; expiresAt: Date };
		try {
			if (bot) await app.guests.enroll(account.ownerId, bot.id);
			// Everyone else gets a copy of the agent the admin chose, if they chose one.
			else await app.agents.adoptDefault({ kind: "user", ownerId: account.ownerId, role: account.role, sessionId: "registration" });
			recoveryCodes = await app.signin.newRecoveryCodes(account.ownerId);
			setup = await app.signin.issueSetupCode(account.ownerId, new Date(), "registration");
			if (b.session === true) await app.identity.activate(account.ownerId);
		} catch (error) {
			// Half a registration helps nobody: give the username and invite back now, not in a day.
			await app.identity.releaseRegistration(account.ownerId).catch(() => undefined);
			console.error(JSON.stringify({ event: "pim.registration_failed", owner: account.ownerId, username: account.username, error: String(error) }));
			throw new PimError(500, "registration_failed", "Your account couldn't be set up. Try again in a moment.");
		}
		const session = () => app.identity.createSession(account.ownerId, { userAgent: header("user-agent") });
		const name = typeof b.name === "string" && b.name.trim() && !/[\r\n]/.test(b.name) ? b.name.trim().slice(0, 80) : null;
		if (name) await putSetting(app, account.ownerId, "your_name", name);
		if (typeof b.timeZone === "string" && SETTINGS.timeZone!(b.timeZone)) await putSetting(app, account.ownerId, "settings.timeZone", b.timeZone);
		// The app signs in with the passkey it makes next (or a recovery code); a session now would take it past the screen that shows the codes.
		// A client without a browser (scripts, the Compose smoke test) asks for the session with `session: true`.
		const body = { account, username: account.username, role: account.role, setup: setup.code, setupExpiresAt: setup.expiresAt.toISOString(), recoveryCodes };
		return b.session === true ? ok(body, 201, { "set-cookie": setCookie(sessionCookieName(secure), await session(), 30 * 24 * 3600, secure) }) : ok(body, 201);
	}),
	// The development sign-in, as v1's preview had it (`/__dev/sign-in/<username>?returnTo=/path&bot=<id>`): makes the account when it is new (the first is the admin; `bot` makes a new account a
	// guest of that shared bot) and sets the session cookie. Only where `PIM_DEV_SIGN_IN=1` (`scripts/dev/preview.mjs`); anywhere else the path does not exist.
	route("GET", "/__dev/sign-in/:username", async ({ app, params, url, secure }) => {
		if (process.env.PIM_DEV_SIGN_IN !== "1") throw new NotFoundError();
		const username = decodeURIComponent(params[0]!).toLowerCase();
		let ownerId = (await app.db.anonymous(async (tx) => (await tx.query("SELECT owner_id FROM pim_app.accounts WHERE username = $1 AND status = 'active'", [username])).rows[0]))?.owner_id as string | undefined;
		if (!ownerId) {
			const botId = url.searchParams.get("bot");
			const bot = botId ? await app.guests.liveBot(botId) : null;
			const account = await app.identity.register({ username, trusted: true, ...(bot ? { guestOf: { botId: bot.id, host: bot.host } } : {}) });
			ownerId = account.ownerId;
			if (bot) await app.guests.enroll(ownerId, bot.id);
			else await app.agents.adoptDefault({ kind: "user", ownerId: account.ownerId, role: account.role, sessionId: "dev" });
		}
		const returnTo = url.searchParams.get("returnTo") ?? "/";
		return { status: 302, headers: { location: returnTo.startsWith("/") && !returnTo.startsWith("//") ? returnTo : "/", "set-cookie": setCookie(sessionCookieName(secure), await app.identity.createSession(ownerId), 30 * 24 * 3600, secure) } };
	}),
	// The account in v1's shape: usage today and for the last 30 days, from the cost ledger; v2 sets no per-person limits and meters no sandbox minutes here.
	route("GET", "/api/account", async ({ app, principal }) => {
		const p = await principal();
		await app.identity.authz.enforce(p, "api:read");
		const account = (await app.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT owner_id, username, role, status, created_at FROM pim_app.accounts WHERE owner_id = $1", [p.ownerId])).rows[0])) as any;
		const usage = await usageReport(app, p.ownerId);
		const codesLeft = await app.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT count(*)::int AS n FROM pim_app.recovery_codes WHERE owner_id = $1 AND used_at IS NULL", [p.ownerId])).rows[0].n as number).catch(() => 10);
		const others = await app.db.anonymous(async (tx) => (await tx.query("SELECT count(*)::int AS n FROM pim_app.accounts WHERE status = 'active' AND NOT bot AND owner_id <> $1", [p.ownerId])).rows[0].n as number).catch(() => 1);
		return ok({
			username: account.username,
			ownerId: account.owner_id,
			role: account.role,
			status: account.status,
			createdAt: ms(account.created_at),
			usage,
			compute: await computeReport(app, p.ownerId),
			recoveryCodesLeft: codesLeft,
			alone: others === 0,
		});
	}),
	route("GET", "/api/themes", async () => ok(themes.list(), 200, { "cache-control": "no-cache" })),
	// The page waits on this stylesheet before it draws, on every load: the browser asks again each time (no-cache) and a repeat gets 304 rather than the whole sheet.
	route("GET", "/api/themes.css", async ({ header }) => {
		const css = themes.stylesheet();
		const etag = `"${createHash("sha256").update(css).digest("base64url").slice(0, 22)}"`;
		const headers = { "content-type": "text/css; charset=utf-8", "cache-control": "no-cache", etag };
		if ((header("if-none-match") ?? "").split(",").some((tag) => tag.trim() === etag)) return { status: 304, raw: "", headers };
		return { status: 200, raw: css, headers };
	}),
	// Pim's own extensions with their widgets, and the deployment's logo (`PIM_LOGO`, an https or data: image address, where v1 had `logo` in pim.config.ts).
	route("GET", "/api/extensions", async ({ principal }) => {
		await principal();
		const logo = process.env.PIM_LOGO?.trim();
		return ok({ extensions: installedExtensions(), logo: logo && /^(https:\/\/|data:image\/)/.test(logo) ? logo : null });
	}),
	// The agents in the shape the app's pages draw; the default agent first. A person with none is given a starter agent.
	route("GET", "/api/agents", async ({ app, principal }) => {
		const p = await principal();
		await app.identity.authz.enforce(p, "api:read");
		await app.agents.ensureStarter(p);
		const [agents, defaultId] = await Promise.all([app.agents.list(p), app.agents.defaultId(p)]);
		return ok({ agents: [...agents].sort((a, b) => Number(b.id === defaultId) - Number(a.id === defaultId)).map((a) => webAgent(a, defaultId)) });
	}),

	// An agent made or edited in the app's form: it names an agent's emoji `symbol`, and wants the answer in the shape its pages draw.
	route("POST", "/api/agents", async ({ app, principal, json }) => {
		const p = await principal();
		const body = await json();
		await checkAgentInput(app, p, body);
		const created = await app.agents.create(p, body as never);
		return ok(webAgent(created, await app.agents.defaultId(p)), 201);
	}),
	route("PUT", "/api/agents/:id", async ({ app, principal, params, json }) => {
		const p = await principal();
		const body = await json();
		await checkAgentInput(app, p, body);
		// `default: true` makes it the person's default agent; there is always one, so it is changed by choosing another.
		const { default: makeDefault, ...fields } = body;
		if (makeDefault !== undefined && makeDefault !== true) throw new BadRequestError("default can only be true: choose another agent as the default instead");
		const updated = await app.agents.update(p, params[0]!, fields as never);
		if (makeDefault === true) await app.agents.setDefault(p, updated.id);
		return ok(webAgent(updated, await app.agents.defaultId(p)));
	}),
	route("PUT", "/api/agents/:id/fallbacks", async ({ app, principal, params, json }) => {
		const p = await principal();
		const updated = await app.agents.update(p, params[0]!, { fallbacks: await requireChoices(process.env, app, p, (await json()).models ?? []) });
		return ok(webAgent(updated, await app.agents.defaultId(p)));
	}),

	route("GET", "/api/settings", async ({ app, principal }) => ok(await readSettings(app, (await principal()).ownerId))),
	route("PUT", "/api/settings", async ({ app, principal, json }) => {
		const p = await principal();
		const update = await json();
		// Beside the `settings.*` ones: the name agents call the person, and their default agent (any agent of theirs; null leaves it to the oldest).
		const { yourName, defaultAgentId, ...general } = update;
		for (const [key, value] of Object.entries(general)) {
			if (!(key in SETTINGS)) throw new BadRequestError(`Unknown setting ${key}`);
			if (value !== null && !SETTINGS[key]!(value)) throw new BadRequestError(`${key} is not a valid value`);
		}
		if (yourName !== undefined && yourName !== null && !oneLine(yourName, 80)) throw new BadRequestError("yourName must be one line of at most 80 characters");
		if (defaultAgentId !== undefined && defaultAgentId !== null && typeof defaultAgentId !== "string") throw new BadRequestError("defaultAgentId must be an agent's id");
		for (const [key, value] of Object.entries(general)) {
			if (value === null) await dropSetting(app, p.ownerId, `settings.${key}`);
			else await putSetting(app, p.ownerId, `settings.${key}`, value);
		}
		if (yourName !== undefined) {
			if (yourName === null) await dropSetting(app, p.ownerId, "your_name");
			else await putSetting(app, p.ownerId, "your_name", (yourName as string).trim());
		}
		if (typeof defaultAgentId === "string") await app.agents.setDefault(p, defaultAgentId);
		else if (defaultAgentId === null) await dropSetting(app, p.ownerId, "default_agent");
		return ok(await readSettings(app, p.ownerId));
	}),

	route("GET", "/api/approvals", async ({ app, principal, url }) => {
		const p = await principal();
		const status = url.searchParams.get("status");
		const states = status ? Object.keys(STATUS).filter((s) => STATUS[s] === status) : null;
		return ok({ approvals: await approvalsOf(app, p.ownerId, states ? "WHERE state = ANY($1)" : "", states ? [states] : []) });
	}),
	route("GET", "/api/approvals/:id", async ({ app, principal, params }) => {
		const [found] = await approvalsOf(app, (await principal()).ownerId, "WHERE id = $1", [params[0]]);
		if (!found) throw new NotFoundError("No such approval");
		return ok(found);
	}),
	...(["approve", "deny"] as const).map((decision) =>
		route("POST", `/api/approvals/:id/${decision}`, async ({ app, principal, params, json }) => {
			// `{ always: true }` (remember the tool) is the tool-permissions work's; a plain decision is the approval's own, with the note the person gave it.
			const p = await principal();
			const note = ((await json().catch(() => ({}))) as { note?: unknown }).note;
			await app.approvals.decide(p, params[0]!, decision === "approve", typeof note === "string" ? note : undefined);
			const [found] = await approvalsOf(app, p.ownerId, "WHERE id = $1", [params[0]]);
			return ok(found);
		}),
	),
];
