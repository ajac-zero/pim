import { NotFoundError, PimError } from "../errors.ts";
import { ok, type Route, route } from "../http.ts";

/** Health, account, tokens, admin, chats, approvals, memories, schedules, notes and images. */
export const coreRoutes: Route[] = [
	route("GET", "/health", async () => ok({ ok: true })),
	route("GET", "/health/ready", async ({ app }) => {
		await app.db.anonymous((tx) => tx.query("SELECT 1"));
		return ok({ ok: true });
	}),
	route("GET", "/api/account", async ({ app, principal }) => {
		const p = await principal();
		await app.identity.authz.enforce(p, "api:read");
		return ok({ account: await app.identity.authz.account(p.ownerId), principal: { kind: p.kind, scopes: p.kind === "token" ? p.scopes : ["*"] } });
	}),
	route("POST", "/api/tokens", async ({ app, principal, json }) => {
		const b = await json();
		return ok(await app.identity.createToken(await principal(), { name: String(b.name ?? "token"), scopes: Array.isArray(b.scopes) ? b.scopes.map(String) : ["api:read"] }), 201);
	}),
	route("DELETE", "/api/tokens/:id", async ({ app, principal, params }) => {
		await app.identity.revokeToken(await principal(), params[0]!);
		return ok({ ok: true });
	}),
	route("POST", "/api/admin/invites", async ({ app, principal, json }) => ok({ invite: await app.identity.createInvite(await principal(), String((await json()).note ?? "")) }, 201)),
	route("POST", "/api/admin/accounts/:owner/status", async ({ app, principal, json, params }) => {
		const b = await json();
		await app.identity.setStatus(await principal(), params[0]!, b.status, String(b.reason ?? ""));
		return ok({ ok: true });
	}),
	route("POST", "/api/admin/registration", async ({ app, principal, json }) => {
		await app.identity.setRegistrationOpen(await principal(), (await json()).open === true);
		return ok({ ok: true });
	}),
	// ---- chats ("sessions" in the API) ----
	route("POST", "/api/sessions", async ({ app, principal, json }) => {
		const b = await json();
		const id = typeof b.id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(b.id) ? b.id : undefined;
		return ok({ id: await app.conversations.create(await principal(), { ...(id ? { id } : {}), agentId: b.agentId ?? b.agent, title: b.title, projectId: b.projectId }) }, 201);
	}),
	route("GET", "/api/sessions/:id", async ({ app, principal, params }) => ok(await app.conversations.get((await principal()).ownerId, params[0]!))),
	route("GET", "/api/sessions/:id/pending", async ({ app, principal, params }) => ok({ commands: await app.conversations.pending((await principal()).ownerId, params[0]!) })),
	route("POST", "/api/sessions/:id/:command", async ({ app, principal, json, params }) => {
		const kinds = { messages: "user_message", abort: "abort", reset: "compaction_handoff", fork: "fork", reopen: "unarchive", unarchive: "unarchive", delegate: "delegate" } as const;
		const kind = (kinds as Record<string, (typeof kinds)[keyof typeof kinds]>)[params[1]!];
		if (!kind) throw new NotFoundError();
		const b = await json();
		const admission = await app.conversations.admit(await principal(), { commandId: String(b.commandId ?? ""), kind, chatId: params[0]!, payload: b.payload ?? (kind === "compaction_handoff" ? { handoff: b.handoff } : { text: b.text }) });
		return ok(admission, admission.duplicate ? 200 : 202);
	}),
	route("POST", "/api/approvals/:id/decision", async ({ app, principal, json, params }) => {
		await app.approvals.decide(await principal(), params[0]!, (await json()).approve === true);
		return ok({ ok: true });
	}),
	// Legacy notes remain readable for migration, but never accept new writes or live editors.
	route("POST", "/api/notes", async ({ app, principal }) => {
		await app.identity.authz.enforce(await principal(), "api:write");
		throw new PimError(410, "migration_needed", "Create Markdown documents on the computer with the shared-documents skill. Built-in Notes is read-only.");
	}),
	route("GET", "/api/notes/live", async ({ app, principal }) => {
		await app.identity.authz.enforce(await principal(), "api:read");
		throw new PimError(410, "migration_needed", "Live Notes editing has retired. Open the retained note read-only and migrate it to computer files.");
	}),
	route("GET", "/api/notes/:id", async ({ app, principal, params }) => {
		const p = await principal();
		await app.identity.authz.enforce(p, "api:read");
		return ok(await app.noteExtraction.readLegacy(p.ownerId, params[0]!));
	}),
	route("POST", "/api/notes/:id/edit", async ({ app, principal }) => {
		await app.identity.authz.enforce(await principal(), "api:write");
		throw new PimError(410, "migration_needed", "This retained note is read-only. Migrate it to computer files before editing.");
	}),
	// ---- objects ----
	route("POST", "/api/images", async ({ app, principal, bytes, header }) => ok(await app.objects.put(await principal(), { bytes: await bytes(), contentType: String(header("content-type") ?? ""), purpose: "image" }), 201)),
	route("GET", "/api/images/*", async ({ app, header, params, maybePrincipal }) => {
		const p = await maybePrincipal();
		// A message imported from the legacy Worker names its image by a bare id (`/api/images/<uuid>`); the object lives under its owner, who is the one asking.
		const key = params[0]!.includes("/") || !p ? params[0]! : `${p.ownerId}/${params[0]}`;
		const served = await app.objects.serve(p, key, header("range"));
		return { status: served.status, headers: served.headers, raw: served.body };
	}),
];

