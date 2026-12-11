// `/api/coding/threads*`, `/api/coding/destinations`, `/api/coding/repos/:owner/:name/settings` and `/api/admin/coding/pools`, as a portable Fetch handler over the Forge facade.
import { randomUUID } from "node:crypto";
import { ForbiddenError, ForgeError } from "../errors";
import { type Forge, type OutpostDestinationInfo, outpostPoolId } from "../forge";
import { type ForgeScheduler } from "../scheduler";
import { type Db, type Row } from "../db";
import { type ForgeStore } from "../store";
import { type Authenticate, type Handler, guarded, json, match, notGuest, readJson } from "./common";

export type { OutpostDestinationInfo };
export { outpostPoolId };

export type RestDeps = {
	forge: Forge;
	scheduler: ForgeScheduler;
	store: ForgeStore;
	db: Db;
	authenticate: Authenticate;
	/** The actor's paired outposts, live from the Relay holder (the Gate); absent where this process cannot list them. */
	outposts?: (actor: { ownerId: string; role: string }) => Promise<OutpostDestinationInfo[]>;
	/** Run each person's requests under their own row-level security scope, as the Gate's database role requires; pool changes then leave promotion to the worker. */
	scoped?: boolean;
};

const num = (v: string | null) => (v === null || v === "" ? undefined : Number(v));
const str = (v: unknown, what: string) => {
	if (typeof v !== "string" || v === "") throw new ForgeError("invalid", `${what} is required`);
	return v;
};

export function codingRest(d: RestDeps): Handler {
	return async (req) => {
		const url = new URL(req.url);
		const path = url.pathname;
		const attachment = /^\/api\/coding\/([^/]+)\/attachments\/([^/]+)$/.exec(path);
		if (!path.startsWith("/api/coding/threads") && !path.startsWith("/api/coding/destinations") && !path.startsWith("/api/coding/repos/") && !path.startsWith("/api/admin/coding/pools") && !attachment) return null;
		return guarded(async () => {
			const caller = await d.authenticate(req);
			// Admin pools: a browser session of an admin only; an API token is refused.
			let m = match("/api/admin/coding/pools", path) ?? match("/api/admin/coding/pools/:id", path);
			if (m) {
				if (!caller || caller.actor.role !== "admin" || caller.via !== "session") throw new ForbiddenError("admin", "pools are managed by an admin's browser session");
				return pools(d, req, m.id, caller.actor.ownerId);
			}
			const { actor } = notGuest(caller);
			// Destination registration reads the live outposts this handler was given, through Forge's one service.
			const withOutposts = d.outposts ? d.forge.withOutposts(d.outposts) : d.forge;
			const forge = d.scoped ? withOutposts.scopedTo(actor.ownerId) : withOutposts;
			const get = req.method === "GET";
			const post = req.method === "POST";
			if (attachment && get) {
				const found = await forge.attachment(actor, decodeURIComponent(attachment[1]!), attachment[2]!);
				if (!found) throw new ForgeError("not_found", "No such attachment");
				// Only what Amp attachments are mirrored as is shown inline; whatever else is a download, and nothing is sniffed into a page.
				const shown = /^(image\/(png|jpeg|gif|webp)|video\/(mp4|webm))$/.test(found.contentType);
				return new Response(found.bytes as BodyInit, { status: 200, headers: { "content-type": shown ? found.contentType : "application/octet-stream", "content-disposition": shown ? "inline" : "attachment", "x-content-type-options": "nosniff", "cache-control": "private, max-age=3600", "content-security-policy": "sandbox" } });
			}
			if ((m = match("/api/coding/destinations", path))) {
				// Where a thread may run: the deployment's pools, the actor's own outpost pools, and their paired outposts with live reasons. Another person's outpost pool is never listed.
				const rows = (await d.db.query<Row>("select p.*, (select count(*) from pim_forge.forge_slots s where s.pool_id = p.pool_id) held, (select count(*) from pim_forge.forge_queue q where q.pool_id = p.pool_id) waiting from pim_forge.forge_pools p where p.owner_id is null or p.owner_id = $1 order by p.priority desc, p.pool_id", [actor.ownerId])).rows;
				const pools = rows.map((r) => ({ id: r.pool_id as string, provider: r.provider as string, ownerId: (r.owner_id as string | null) ?? null, computerId: (r.computer_id as string | null) ?? null, size: r.size as number, priority: r.priority as number, enabled: r.enabled as boolean, held: Number(r.held), waiting: Number(r.waiting) }));
				const registered = new Set(pools.filter((p) => p.computerId).map((p) => p.computerId as string));
				const outposts = d.outposts ? await d.outposts(actor).catch(() => [] as OutpostDestinationInfo[]) : [];
				if (get) return json(200, { pools, outposts: outposts.map((o) => ({ ...o, poolId: registered.has(o.computerId) ? outpostPoolId(o.computerId) : null })) });
				if (post) {
					// Registration is Forge's shared destination service, the same one an agent's scoped start uses.
					const b = await readJson(req);
					const computerId = str(b.computerId, "computerId");
					const registered = await forge.registerDestination(actor, computerId);
					return json(200, registered);
				}
			}
			if ((m = match("/api/coding/threads", path))) {
				if (get) return json(200, { threads: await forge.list(actor, { archived: url.searchParams.get("archived") === "1" }) });
				if (post) {
					const b = await readJson(req);
					// What v1 refused before it made a thread, so a thread that could never run isn't made.
					if (b.budgetUsd !== undefined && b.budgetUsd !== null && !(typeof b.budgetUsd === "number" && Number.isFinite(b.budgetUsd) && b.budgetUsd > 0)) throw new ForgeError("invalid", "budgetUsd must be a positive number of dollars");
					if (b.ref !== undefined && (typeof b.ref !== "string" || b.ref.length > 200)) throw new ForgeError("invalid", "ref must be at most 200 characters");
					for (const field of ["pool", "provider"]) if (b[field] !== undefined && (typeof b[field] !== "string" || b[field].length > 100)) throw new ForgeError("invalid", `${field} must be at most 100 characters`);
					const r = await forge.start(actor, { operationId: typeof b.operationId === "string" ? b.operationId : randomUUID(), task: str(b.task, "task"), repo: str(b.repo, "repo"), ref: b.ref, harness: b.harness, chatId: b.chat, budgetUsd: b.budgetUsd ?? null, pool: b.pool, provider: b.provider, profile: b.profile, parent: typeof b.parent === "string" ? b.parent : undefined });
					return json(r.created ? 201 : 200, r);
				}
			}
			if ((m = match("/api/coding/repos/:owner/:name/settings", path))) {
				const repo = `${m.owner}/${m.name}`;
				if (get) return json(200, await forge.repoSettings(actor, repo));
				if (req.method === "PUT") return json(200, await forge.repoSettings(actor, repo, { setupScript: (await readJson(req, 80_000)).setupScript }));
			}
			if ((m = match("/api/coding/threads/:id/environment/rebuild", path)) && req.method === "POST") return json(202, await forge.rebuildEnvironment(actor, m.id));
			if ((m = match("/api/coding/threads/:id", path)) && get) return json(200, await forge.status(actor, m.id));
			if ((m = match("/api/coding/threads/:id/:op", path))) {
				const id = m.id;
				switch (`${req.method} ${m.op}`) {
					case "GET transcript": {
						const q = url.searchParams;
						return json(200, await forge.transcriptPage(actor, id, { offset: num(q.get("offset")), limit: num(q.get("limit")), role: (q.get("role") as never) ?? undefined, summary: q.get("summary") === "1", tail: q.get("tail") === "1" }));
					}
					case "GET output": {
						const q = url.searchParams;
						return json(200, await forge.transcriptOutput(actor, id, { id: q.get("id") ?? undefined, offset: num(q.get("offset")), limit: num(q.get("limit")) }));
					}
					case "GET diff": {
						const since = url.searchParams.get("since") ?? undefined;
						if (since !== undefined && !/^[0-9a-zA-Z]{4,64}$/.test(since)) throw new ForgeError("invalid", "since must be a commit");
						const head = url.searchParams.get("head") ?? undefined;
						if (head !== undefined && !/^[\w./-]{1,200}$/.test(head)) throw new ForgeError("invalid", "head must be a branch or a commit");
						return json(200, await forge.diff(actor, id, { since, head }));
					}
					case "GET tests":
						return json(200, { runs: await forge.tests(actor, id) });
					case "GET commands": {
						const q = url.searchParams;
						return json(200, await forge.commands(actor, id, { after: num(q.get("after")), limit: num(q.get("limit")), status: q.get("status") ?? undefined }));
					}
					case "GET log":
					case "GET events":
						return json(200, { events: await forge.eventsAfter(actor, id, num(url.searchParams.get("after")) ?? 0) });
					case "GET environment": {
						const t = await forge.status(actor, id);
						return json(200, { placement: t.placement, provisioning: t.provisioning });
					}
					case "POST seen":
						await forge.markSeen(actor, id);
						return json(200, { ok: true });
					case "POST steer": {
						const b = await readJson(req);
						if (b.interrupt !== undefined && typeof b.interrupt !== "boolean") throw new ForgeError("invalid", "interrupt must be true or false");
						if (b.update_pull_request !== undefined) {
							const grant = await forge.authorizePullRequest(actor, id, b.update_pull_request);
							if (grant.status === "approval_required" || b.text === undefined) return json(grant.status === "approval_required" ? 202 : 200, grant);
						}
						return json(202, await forge.steer(actor, id, str(b.text, "text"), typeof b.operationId === "string" ? b.operationId : randomUUID(), { interrupt: b.interrupt }));
					}
					case "POST continue": {
						const b = await readJson(req);
						return json(202, await forge.continueThread(actor, id, typeof b.operationId === "string" ? b.operationId : randomUUID(), b.budgetUsd));
					}
					case "POST run-check": {
						const b = await readJson(req);
						if (!Array.isArray(b.command) || b.command.some((c: unknown) => typeof c !== "string" || !c)) throw new ForgeError("invalid", "command must be an array of strings");
						return json(200, await forge.runCheck(actor, id, b.command));
					}
					case "POST interrupt": {
						const b = await readJson(req).catch(() => ({} as Record<string, unknown>));
						return json(200, await forge.interrupt(actor, id, { text: typeof b.text === "string" ? b.text : undefined, operationId: typeof b.operationId === "string" ? b.operationId : randomUUID() }));
					}
					case "POST discard-workspace":
						await forge.discardWorkspace(actor, id);
						return json(200, { ok: true });
					case "POST abort":
						return json(200, await forge.abort(actor, id));
					case "POST cancel":
						await forge.cancelQueued(actor, id);
						return json(200, { ok: true });
					case "POST archive": {
						const b = await readJson(req);
						if (b.discardUnsaved !== undefined && typeof b.discardUnsaved !== "boolean") throw new ForgeError("invalid", "discardUnsaved must be true or false");
						await forge.archive(actor, id, { discardUnsaved: b.discardUnsaved === true });
						return json(200, { ok: true });
					}
					case "POST push": {
						const b = await readJson(req);
						const r = await forge.push(actor, id, { branch: typeof b.branch === "string" ? b.branch : undefined });
						return json(r.status === "approval_required" ? 202 : 200, r);
					}
					case "POST pull-request": {
						const b = await readJson(req);
						const r = await forge.openPullRequest(actor, id, typeof b.title === "string" ? b.title : undefined, typeof b.body === "string" ? b.body : undefined);
						return json(r.status === "approval_required" ? 202 : 200, r);
					}
				}
			}
			throw new ForgeError("not_found", "No such coding route");
		});
	};
}

async function pools(d: RestDeps, req: Request, id: string | undefined, admin: string): Promise<Response> {
	const audit = (type: string, poolId: string) => d.store.emit(d.db as never, "projection", `audit:${type}:${poolId}:${randomUUID()}`, null, { type, poolId, by: admin });
	if (req.method === "GET" && !id) {
		const rows = (await d.db.query<Row>("select p.*, b.failures, b.retry_at, (select count(*) from pim_forge.forge_slots s where s.pool_id = p.pool_id) held, (select count(*) from pim_forge.forge_queue q where q.pool_id = p.pool_id) waiting from pim_forge.forge_pools p left join pim_forge.forge_pool_breakers b using (pool_id) order by priority desc, pool_id")).rows;
		return json(200, { pools: rows.map((r) => ({ id: r.pool_id, provider: r.provider, size: r.size, priority: r.priority, enabled: r.enabled, ownerId: r.owner_id ?? null, computerId: r.computer_id ?? null, held: Number(r.held), waiting: Number(r.waiting), failures: r.failures ?? 0, retryAt: r.retry_at })) });
	}
	if (req.method === "PUT" && id) {
		const b = await readJson(req);
		if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) throw new ForgeError("invalid", "A pool id is a lowercase slug");
		if (!Number.isInteger(b.size) || b.size < 1 || b.size > 1000) throw new ForgeError("invalid", "A pool's size is 1 to 1000");
		const existed = (await d.db.query("select 1 from pim_forge.forge_pools where pool_id = $1", [id])).rows.length > 0;
		await d.scheduler.upsertPool({ poolId: id, provider: str(b.provider, "provider"), size: b.size, priority: Number.isInteger(b.priority) ? b.priority : 0, enabled: b.enabled !== false });
		await audit(existed ? "pim.sandbox_pool_changed" : "pim.sandbox_pool_added", id);
		if (!d.scoped) await d.scheduler.promote(id);
		return json(200, { id });
	}
	if (req.method === "DELETE" && id) {
		const busy = Number((await d.db.query<Row>("select (select count(*) from pim_forge.forge_slots where pool_id = $1) + (select count(*) from pim_forge.forge_queue where pool_id = $1) n", [id])).rows[0]!.n);
		if (busy) throw new ForgeError("conflict", "The pool has threads in it; disable it instead");
		await d.db.query("delete from pim_forge.forge_pool_breakers where pool_id = $1", [id]);
		const r = await d.db.query("delete from pim_forge.forge_pools where pool_id = $1", [id]);
		if (!r.rowCount) throw new ForgeError("not_found", `No pool ${id}`);
		await audit("pim.sandbox_pool_removed", id);
		return json(200, { ok: true });
	}
	throw new ForgeError("not_found", "No such pool route");
}
