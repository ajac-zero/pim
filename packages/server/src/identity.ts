/**
 * Who a Live connection is, and what the Gate tells Live when that changes. The Live process is the `pim_live` role and reads no application
 * table: it asks two SECURITY DEFINER functions (migration 0602) that return a credential's owner and whether it is still valid.
 */
import { createHash } from "node:crypto";
import { type AuthzRequest, type Authorizer, ForbiddenError } from "@pim/contracts/authz";
import { OwnerId, type Principal } from "@pim/contracts/identity";
import { normalizeRepository } from "@pim/shared/repository";
import type { App } from "@pim/app/app";
import { newId } from "@pim/app/ids";
import { type ApprovalFiled, repoName } from "@pim/forge/authz";
import type { Forge } from "@pim/forge/forge";
import { bearerOfPortable, fromAnotherSitePortable } from "@pim/app/http";
import { liveHeaderOf, liveMethodOf, liveUrlOf, type LiveIdentity, type LiveRequest } from "@pim/live/server/identity";
import type { Pulse } from "@pim/live/server/pulse";
import type { Pool } from "pg";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export class AppLiveIdentity implements LiveIdentity {
	constructor(
		private readonly pool: Pool,
		private readonly secure: boolean,
	) {}

	async authenticate(request: LiveRequest): Promise<Principal | null> {
		const source = { header: (name: string) => liveHeaderOf(request, name), method: liveMethodOf(request) };
		const url = liveUrlOf(request);
		const { bearer, viaCookie } = bearerOfPortable(source, url, this.secure);
		if (!bearer) return null;
		// A page of another site (a hosted app is one) must not ride the visitor's cookie into their sidebar and chats; a `?token=` or bearer is its own credential.
		if (viaCookie && fromAnotherSitePortable({ ...source, host: url.host })) return null;
		const kind = bearer.startsWith("pims_") ? "session" : bearer.startsWith("pim_") ? "token" : "consumer";
		const { rows } = await this.pool.query<{ kind: string; owner_id: string; id: string; scopes: string[]; role: "admin" | "member" | "guest"; status: string }>("SELECT * FROM pim_app.live_authenticate($1, $2)", [sha256(bearer), kind]);
		const row = rows[0];
		if (!row || row.status !== "active") return null;
		const ownerId = OwnerId.parse(row.owner_id);
		return row.kind === "session" ? { kind: "user", ownerId, role: row.role, sessionId: row.id } : { kind: "token", ownerId, role: row.role, tokenId: row.id, scopes: row.scopes };
	}

	async stillValid(principal: Principal): Promise<boolean> {
		if (principal.kind !== "user" && principal.kind !== "token") return false;
		const id = principal.kind === "user" ? principal.sessionId : principal.tokenId;
		const { rows } = await this.pool.query<{ ok: boolean }>("SELECT pim_app.live_valid($1, $2, $3) AS ok", [principal.kind, principal.ownerId, id]);
		return rows[0]?.ok === true;
	}
}

/**
 * What a principal may follow on Live. Every topic is read as the principal's own owner and row-level security shows nothing else, so the question
 * left is whether this credential may read at all: a session always, a token only with a scope that reads.
 */
export class LiveAuthorizer implements Authorizer {
	async authorize(request: AuthzRequest) {
		const p = request.principal;
		// What a token may follow is what it may read; what an app asks of the server over the socket (a watched file, a canvas answer) takes more than that.
		const reads = request.action === "live:say" ? ["*", "api:*", "live:*"] : ["*", "api:*", "api:read", "live:*", "live:subscribe"];
		if (p.kind === "token" && !p.scopes.some((s) => reads.includes(s))) throw new ForbiddenError(request.action, "the token's scopes do not read");
		return { outcome: "allow" as const };
	}
}

/**
 * Tells Live the moment access ends, instead of leaving it to the next periodic check: suspending, deleting or revoking publishes a Pulse
 * revocation after the Gate's own change committed. Wraps the identity service in place; a failed publish never fails the change.
 */
export function publishRevocations(app: App, pulse: Pulse): void {
	const identity = app.identity;
	const tell = (ownerId: string, sessionId?: string) => void pulse.publishRevocation(ownerId, sessionId).catch(() => undefined);
	const setStatus = identity.setStatus.bind(identity);
	identity.setStatus = async (admin, ownerId, status, reason) => {
		await setStatus(admin, ownerId, status, reason);
		if (status !== "active") tell(ownerId);
	};
	const revokeSession = identity.revokeSession.bind(identity);
	identity.revokeSession = async (ownerId, id) => {
		await revokeSession(ownerId, id);
		tell(ownerId, id);
	};
	const revokeToken = identity.revokeToken.bind(identity);
	identity.revokeToken = async (session, id) => {
		await revokeToken(session, id);
		tell(session.ownerId, id);
	};
	const deleteSelf = identity.deleteSelf.bind(identity);
	identity.deleteSelf = async (session) => {
		await deleteSelf(session);
		tell(session.ownerId);
	};
}

/**
 * A person's decision on a parked call reaches the runtime. The Gate records the decision; the chat's task is parked in the runtime, and
 * only an `approval_decision` command wakes it. The approval names its task and chat in the arguments the tool filed it with; the command id is
 * the approval's, so deciding twice is one command.
 */
export function deliverApprovalDecisions(app: App): void {
	const decide = app.approvals.decide.bind(app.approvals);
	app.approvals.decide = async (p, approvalId, approve, note, choice) => {
		await decide(p, approvalId, approve, note, choice);
		const row = await app.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT public_chat_id, args FROM pim_app.approvals WHERE id = $1", [approvalId])).rows[0]);
		const taskId = row?.args?.taskId;
		// A guest's call that asked the host: the parked task is in the guest's own chat, so the decision is admitted there, as the guest's.
		if (row?.args?.guestOwner && row.args.guestChat && taskId !== undefined) {
			await app.conversations.admit({ kind: "user", ownerId: row.args.guestOwner, role: "guest", sessionId: "guest-approval" }, { commandId: `approval:${approvalId}`, kind: "approval_decision", chatId: row.args.guestChat, payload: { taskId, approved: approve, approvalId } });
		} else if (row?.public_chat_id && taskId !== undefined) {
			await app.conversations.admit(p, { commandId: `approval:${approvalId}`, kind: "approval_decision", chatId: row.public_chat_id, payload: { taskId, approved: approve, approvalId } });
		}
	};
}

const FORGE_ACTIONS: Record<string, string> = { push: "Push", pr: "Open a pull request on", merge: "Merge into" };
const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * What Forge needs a person to approve (a push, a pull request or a merge) is filed in their approvals list, where they answer it, as one that waits a day and that neither
 * the auto policy answers for them (`explicit`). Forge's own row is the one its next try reads, so the answer is carried back to it (`deliverForgeDecisions`).
 * Asking again while one waits files nothing more.
 */
export function surfaceForgeApprovals(app: App): (filed: ApprovalFiled) => Promise<void> {
	return async ({ approvalId, ownerId, chatId, action, repo }) => {
		await app.db.owner(ownerId, async (tx) => {
			// Two asks at once (an agent's tool calls run side by side) take turns, so the second finds the first's.
			await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [approvalId]);
			if ((await tx.query("SELECT 1 FROM pim_app.approvals WHERE state = 'waiting' AND args->>'forgeApproval' = $1", [approvalId])).rowCount) return;
			const args = { forgeApproval: approvalId, explicit: true, resource: { repository: repo }, summary: `${FORGE_ACTIONS[action] ?? action} ${repoName(repo) ?? repo}` };
			await tx.query("INSERT INTO pim_app.approvals (id, owner_id, public_chat_id, tool, args, timeout_policy, expires_at) VALUES ($1,$2,$3,$4,$5,'deny', now() + interval '24 hours')", [newId("ap"), ownerId, chatId && CHAT_ID.test(chatId) ? chatId : null, `coding:${action}`, JSON.stringify(args)]);
		});
	};
}

/**
 * A person's answer to an approval that stands for one of Forge's reaches Forge, which only the thread's owner may give. A push the person asked for from the page (`pageApproval`)
 * is made once they say yes, as v1 did; one an agent asked for is left to the agent's next try.
 */
export function deliverForgeDecisions(app: App, forge: Forge): void {
	const decide = app.approvals.decide.bind(app.approvals);
	app.approvals.decide = async (p, approvalId, approve, note, choice) => {
		await decide(p, approvalId, approve, note, choice);
		const row = (await app.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT args->>'forgeApproval' AS forge, args->>'pushOnApproval' AS push FROM pim_app.approvals WHERE id = $1", [approvalId])).rows[0])) as { forge: string | null; push: string | null } | undefined;
		if (typeof row?.forge !== "string") return;
		const actor = { ownerId: p.ownerId, role: "member" } as const;
		const scoped = forge.scopedTo(p.ownerId);
		const decided = await scoped.decideApproval(actor, row.forge, approve);
		if (approve && row.push === "true" && decided.action === "push") await scoped.push(actor, decided.threadId).catch((error) => console.warn("the approved push failed", error instanceof Error ? error.message : error));
	};
}

/** The approvals-list entry that stands for one of Forge's, marked as one the person asked for by pushing from the page, so that their yes also pushes. */
export function pageApproval(app: App): (ownerId: string, forgeApproval: string) => Promise<{ id: string; summary: string } | null> {
	return (ownerId, forgeApproval) =>
		app.db.owner(ownerId, async (tx) => {
			const row = (await tx.query("UPDATE pim_app.approvals SET args = args || '{\"pushOnApproval\": true}' WHERE state = 'waiting' AND args->>'forgeApproval' = $1 RETURNING id, args->>'summary' AS summary", [forgeApproval])).rows[0];
			return row ? { id: row.id as string, summary: row.summary as string } : null;
		});
}

/** `host/owner/name` as Forge names a repository: `owner/name`; a wildcard keeps its star. An Amp entry keeps `ampcode.com`, the one host where `@owner` names anything. */
const forgeRepo = (repository: string) => {
	const named = normalizeRepository(repository);
	if (named?.startsWith("ampcode.com/")) return named;
	return repository.split("/").length >= 3 ? repository.split("/").slice(1).join("/") : repository;
};
/** The permissions a Forge grant stands for: steering a thread includes aborting it, as Forge names the two. */
const forgePermissions = (permission: string) => (permission === "coding:steer" ? ["coding:steer", "coding:abort"] : [permission]);

/**
 * One source of coding authority. An admin manages grants and standing approvals through the application's `Authorizer` (the Gate's admin routes); Forge enforces its own
 * tables, so each change the application records is written to Forge in the same call, and a failure in either leaves the admin an error, never a half grant that
 * silently permits. Permission and approval stay apart: push, pr and merge need a person's yes unless a standing approval covers them (`requires_approval`).
 */
export function mirrorCodingGrants(app: App, forge: { grant(g: { subjectType: "user"; subjectId: string; permission: never; repos?: string[] | null; pools?: string[] | null; requiresApproval?: boolean; grantedBy: string; sourceGrantId?: string }): Promise<number>; revokeSource(sourceGrantId: string, legacy: { ownerId: string; permissions: string[]; repos: string[] | null; pools: string[] | null }): Promise<void>; grantStanding(a: { approvalId: string; ownerId: string; action: never; scope: Record<string, string>; grantedBy: string; expiresAt?: Date }): Promise<void>; revokeStanding(id: string): Promise<void> }): void {
	const authz = app.identity.authz;
	const grantCoding = authz.grantCoding.bind(authz);
	authz.grantCoding = async (admin, input) => {
		const id = await grantCoding(admin, input);
		for (const permission of input.permissions) {
			for (const mapped of forgePermissions(permission)) {
				await forge.grant({ subjectType: "user", subjectId: input.ownerId, permission: mapped as never, repos: input.repositories?.length ? input.repositories.map(forgeRepo) : null, pools: input.pools?.length ? input.pools : null, requiresApproval: ["coding:push", "coding:pr", "coding:merge"].includes(permission), grantedBy: admin.ownerId, sourceGrantId: id });
			}
		}
		return id;
	};
	// Revoking takes Forge's rows back first: were the Gate's row revoked and Forge's failure left standing, the coding API would keep permitting what the admin took away.
	const revokeCoding = authz.revokeCoding.bind(authz);
	authz.revokeCoding = async (admin, ownerId, grantId) => {
		await authz.enforce(admin, "admin:grants");
		const grant = (await authz.codingGrants(ownerId)).find((g) => g.grantId === grantId);
		if (!grant) return revokeCoding(admin, ownerId, grantId);
		await forge.revokeSource(grantId, { ownerId, permissions: grant.permissions.flatMap(forgePermissions), repos: grant.repositories.length ? grant.repositories.map(forgeRepo) : null, pools: grant.pools.length ? [...grant.pools] : null });
		return revokeCoding(admin, ownerId, grantId);
	};
	const grantStanding = authz.grantStanding.bind(authz);
	authz.grantStanding = async (admin, input) => {
		const id = await grantStanding(admin, input);
		await forge.grantStanding({ approvalId: id, ownerId: input.ownerId, action: input.action as never, scope: input.scope, grantedBy: admin.ownerId, ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}) });
		return id;
	};
	const revokeStanding = authz.revokeStanding.bind(authz);
	authz.revokeStanding = async (admin, ownerId, approvalId) => {
		await revokeStanding(admin, ownerId, approvalId);
		await forge.revokeStanding(approvalId);
	};
}
