/**
 * A chat's interactive codemode REPL: the person evaluates JavaScript or TypeScript in a
 * persistent session kept for the chat on the sandboxd sidecar (`PIM_SANDBOXD_URL`), with the
 * session's snapshot in the ObjectStore between turns, so what it defines survives sandboxd
 * forgetting it. Everything is read and written as the signed-in owner of the chat.
 *
 * A manager and its sandboxd WebSocket are built for one request and closed when it ends: on
 * Cloudflare Workers no WebSocket can be shared across requests, and on Node a per-request
 * client keeps the same shape. The session itself is sandboxd's, found again by its
 * deterministic id; the snapshot in the ObjectStore is what restores it after eviction.
 */
import { BadRequestError, CapabilityUnavailableError, NotFoundError } from "@pim/app/errors";
import { ok, type Route, route } from "@pim/app/http";
import {
	PersistentReplManager,
	sandboxdClientOfEnv,
	sandboxdConfigured,
	type SandboxdDONamespaceLike,
	replSessionId,
	replStoreKey,
	type ReplSnapshotEnvelope,
} from "../codemode/sandboxd-client.ts";
import { sessionView } from "./chat-sessions.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const chatId = (id: string) => {
	if (!UUID.test(id)) throw new NotFoundError("No such chat");
	return id;
};

/** Heap and wall-clock a person's REPL turn may use, whatever the sandboxd defaults are. */
const REPL_LIMITS = { maxHeapBytes: 128 * 1024 * 1024, timeoutMs: 30_000 } as const;

/** What the persisted snapshot says of a chat's REPL, or undefined when it has none that reads. */
async function persistedSession(
	store: { get(key: string): Promise<{ body: Uint8Array } | null> },
	ownerId: string,
	id: string,
): Promise<{ turns: number; savedAt?: number } | undefined> {
	const got = await store.get(replStoreKey(ownerId, id)).catch(() => null);
	if (!got) return undefined;
	try {
		const parsed = JSON.parse(new TextDecoder().decode(got.body)) as ReplSnapshotEnvelope;
		if (parsed.version !== 1 || !Array.isArray(parsed.turns)) return undefined;
		return { turns: parsed.turns.length, ...(typeof parsed.savedAt === "number" ? { savedAt: parsed.savedAt } : {}) };
	} catch {
		return undefined;
	}
}

/**
 * The environment the REPL routes read: `PIM_SANDBOXD_*` on Node, plus the Worker's
 * `SANDBOXD` Durable Object binding when the container-backed sidecar serves codemode
 * (the binding is not a string, so it cannot ride in `process.env` or the string record).
 */
export interface ChatReplEnv {
	readonly PIM_SANDBOXD_URL?: string;
	readonly PIM_SANDBOXD_SECRET?: string;
	readonly SANDBOXD?: SandboxdDONamespaceLike;
	[key: string]: unknown;
}

/** One request's sandboxd client for its owner: the external URL when set, else that owner's container shard. */
function sandboxdClientOf(env: ChatReplEnv, ownerId: string) {
	return sandboxdClientOfEnv(env, ownerId);
}

const unavailable = (): never => {
	throw new CapabilityUnavailableError("sandboxd", "sandboxd_not_configured");
};

export function chatReplRoutes(env: ChatReplEnv = process.env): Route[] {
	const configured = () => sandboxdConfigured(env);
	return [
		route("GET", "/api/sessions/:id/repl", async ({ app, principal, params }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:read");
			const id = chatId(params[0]!);
			await sessionView(app, p, id);
			if (!configured()) return ok({ available: false, reason: "sandboxd_not_configured" });
			const saved = await persistedSession(app.objects.objectStore, p.ownerId, id);
			if (!saved) return ok({ available: true });
			const client = sandboxdClientOf(env, p.ownerId);
			try {
				const live = await client
					.sessionInfo(replSessionId(p.ownerId, id))
					.then((info) => info.live, () => false);
				return ok({ available: true, session: { live, turns: saved.turns, ...("savedAt" in saved ? { savedAt: saved.savedAt } : {}) } });
			} finally {
				await client.close();
			}
		}),
		route("POST", "/api/sessions/:id/repl/eval", async ({ app, principal, params, json }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:write");
			const id = chatId(params[0]!);
			await sessionView(app, p, id);
			const body = await json();
			const code = body.code;
			if (typeof code !== "string" || code.trim() === "") throw new BadRequestError("code is required");
			if (!configured()) unavailable();
			const client = sandboxdClientOf(env, p.ownerId);
			try {
				const manager = new PersistentReplManager({ store: app.objects.objectStore, client });
				const result = await manager.eval(p.ownerId, id, code, {
					typescript: body.typescript === true,
					limits: { ...REPL_LIMITS },
				});
				return ok({
					ok: result.ok,
					value: result.value ?? null,
					logs: result.logs,
					outputs: result.output,
					...(result.error ? { error: result.error } : {}),
					durationMs: result.stats.durationMs,
					sessionId: result.sessionId,
					turns: result.turns,
					restored: result.restored,
					...(result.notice ? { notice: result.notice, ...(result.resetReason ? { resetReason: result.resetReason } : {}) } : {}),
				});
			} finally {
				await client.close();
			}
		}),
		route("POST", "/api/sessions/:id/repl/reset", async ({ app, principal, params }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:write");
			const id = chatId(params[0]!);
			await sessionView(app, p, id);
			if (configured()) {
				const client = sandboxdClientOf(env, p.ownerId);
				try {
					await new PersistentReplManager({ store: app.objects.objectStore, client }).reset(p.ownerId, id);
				} finally {
					await client.close();
				}
			} else {
				await app.objects.objectStore.delete(replStoreKey(p.ownerId, id)).catch(() => undefined);
			}
			return ok({ ok: true });
		}),
	];
}
