import { DurableObject } from "cloudflare:workers";
import { App } from "@pim/app/app";
import { Db } from "@pim/app/db";
import { openString, sealString } from "@pim/app/crypto";
import { attachOutpostConnection, type OutpostSocket } from "@pim/app/sockets";
import type { Principal } from "@pim/contracts/identity";
import { LiveHub } from "@pim/live/server/hub";
import { attachLiveConnection, type LiveSocketLike } from "@pim/live/server/ws-server";
import { ComputerTriggers } from "@pim/server/computer-triggers";
import { publishRevocations, AppLiveIdentity, LiveAuthorizer } from "@pim/server/identity";
import { serveSays } from "@pim/server/live-says";
import { servePimOsHooks } from "@pim/server/pimos-hooks";
import { LogStore } from "@pim/live/server/log-store";
import { envRecordOf, objectStoreOfEnv, publicUrlOf, workerPool, type WorkerEnv } from "../env.ts";
import { LocalPulse } from "../pulse.ts";
import { keyringOfEnv, wakeObject } from "../runtime.ts";

/** The paths whose WebSocket upgrades this object holds: Live for browsers, the computer connect for Outposts. */
export const LIVE_PATHS = ["/live", "/api/ws"] as const;
export const OUTPOST_PATHS = ["/api/computer/connect", "/api/outpost/connect"] as const;

interface Attachment {
	readonly id: string;
	readonly kind: "live" | "outpost";
	message?: (data: string | Uint8Array) => void;
	close?: () => void;
	error?: () => void;
}

interface RelayRuntime {
	readonly app: App;
	readonly hub: LiveHub;
	readonly pulse: LocalPulse;
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * Every Live and Outpost socket in one hibernating Durable Object. Browsers and computers
 * connect to the Worker, which forwards the upgrade here; the sockets are accepted with
 * `ctx.acceptWebSocket`, so the object sleeps at no compute cost while they stay open and
 * workerd wakes it only for a frame. What a wake must rebuild — the Live principal, the
 * Outpost's token — is sealed in the object's storage under the socket's tag, so a socket
 * that survives hibernation reattaches when its next frame arrives; a seal a restarted
 * ephemeral key cannot open ends the socket and the client reconnects, as it would after
 * any restart. The hub, the Relay and what apps say over their sockets all live here, on
 * one in-isolate pulse; the Gate and the Runner publish into it through `/internal/*`.
 */
export class LiveRelayDO extends DurableObject<WorkerEnv> {
	#runtime: RelayRuntime | undefined;
	#restoring: Promise<void> | undefined;
	readonly #attachments = new Map<WorkerWebSocket, Attachment>();

	constructor(ctx: WorkerDOState, env: WorkerEnv) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(() => this.#restore()).catch(() => undefined);
	}

	/** The services this object holds its sockets over. Tests substitute their own. */
	protected createRuntime(): RelayRuntime {
		const pool = workerPool(this.env);
		const pulse = new LocalPulse();
		const secure = publicUrlOf(this.env).startsWith("https:");
		const hub = new LiveHub(new LogStore(pool), pulse, new AppLiveIdentity(pool, secure), new LiveAuthorizer());
		const crypto = keyringOfEnv(this.env);
		const app = new App(new Db(pool), objectStoreOfEnv(this.env), {
			env: envRecordOf(this.env),
			...(crypto ? { crypto } : {}),
			...(typeof this.env.PIM_APP_SECRET_KEY === "string" ? { appKey: this.env.PIM_APP_SECRET_KEY } : {}),
		}).limitSpaces();
		publishRevocations(app, pulse);
		app.relay.changed = (owner) => void pulse.publishNotice(owner, { kind: "computer" }).catch(() => undefined);
		app.notices.connect(
			(owner, notice) => void pulse.publishNotice(owner, notice).catch(() => undefined),
			(heard) => pulse.onSay(heard),
		);
		serveSays(app, pulse);
		const wake = () => {
			void wakeObject(this.env, this.env.RUNNER, "runner", "/wake");
			void wakeObject(this.env, this.env.MAINTENANCE, "maintenance", "/wake");
		};
		app.relay.computerTriggers = new ComputerTriggers(app, wake);
		servePimOsHooks(app, wake);
		return { app, hub, pulse };
	}

	runtime(): RelayRuntime {
		return (this.#runtime ??= this.createRuntime());
	}

	#seal(id: string, plaintext: string): Promise<string> {
		return sealString(this.runtime().app.crypto, plaintext, `live-relay:${id}`);
	}
	#open(id: string, sealed: string): Promise<string> {
		return openString(this.runtime().app.crypto, sealed, `live-relay:${id}`);
	}

	/** Reattaches every hibernated socket whose sealed record is still in storage. Concurrent calls share one pass. */
	async #restore(): Promise<void> {
		if (this.#restoring) return this.#restoring;
		this.#restoring = (async (): Promise<void> => {
			const stored = await this.ctx.storage.list({ prefix: "attach:" }).catch(() => new Map<string, unknown>());
			for (const [key, sealed] of stored) {
				const id = key.slice("attach:".length);
				for (const socket of this.ctx.getWebSockets(`t-${id}`)) {
					if (!this.#attachments.has(socket)) await this.#attachStored(socket, id, String(sealed)).catch(() => undefined);
				}
			}
		})().finally(() => {
			this.#restoring = undefined;
		});
		return this.#restoring;
	}

	/** One socket adapter over a hibernating WebSocket: frames the object receives are handed to the record's callbacks. */
	#adapter(socket: WorkerWebSocket, record: Attachment): LiveSocketLike & OutpostSocket {
		return {
			send: (data) => socket.send(data as string),
			close: (code, reason) => socket.close(code, reason),
			get readyState() {
				return socket.readyState;
			},
			get bufferedAmount() {
				return socket.bufferedAmount ?? 0;
			},
			onMessage: (callback) => {
				record.message = callback;
			},
			onClose: (callback) => {
				record.close = callback;
			},
			onError: (callback) => {
				record.error = callback;
			},
		};
	}

	async #attachLive(socket: WorkerWebSocket, id: string, principal: Principal): Promise<void> {
		const record: Attachment = { id, kind: "live" };
		this.#attachments.set(socket, record);
		attachLiveConnection(this.runtime().hub, principal, this.#adapter(socket, record));
	}

	async #attachOutpost(socket: WorkerWebSocket, id: string, token: string): Promise<void> {
		const record: Attachment = { id, kind: "outpost" };
		this.#attachments.set(socket, record);
		await attachOutpostConnection(this.runtime().app, token, this.#adapter(socket, record));
	}

	async #attachStored(socket: WorkerWebSocket, id: string, sealed: string): Promise<void> {
		const plaintext = await this.#open(id, sealed).catch(() => null);
		if (plaintext === null) {
			socket.close(1011, "The connection could not be restored");
			await this.ctx.storage.delete(`attach:${id}`).catch(() => undefined);
			return;
		}
		const parsed = JSON.parse(plaintext) as { kind: "live"; principal: Principal } | { kind: "outpost"; token: string };
		if (parsed.kind === "live") await this.#attachLive(socket, id, parsed.principal);
		else await this.#attachOutpost(socket, id, parsed.token);
	}

	async #internal(request: Request, pathname: string): Promise<Response> {
		if (this.env.PIM_INGRESS_SECRET && request.headers.get("x-pim-ingress-secret") !== this.env.PIM_INGRESS_SECRET) return json({ error: "forbidden" }, 403);
		const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
		const { pulse, hub } = this.runtime();
		if (pathname === "/internal/pulse") await pulse.publish(String(body.topic), body.hint as never);
		else if (pathname === "/internal/notice") await pulse.publishNotice(String(body.ownerId), body.notice as never);
		else if (pathname === "/internal/revoke") await pulse.publishRevocation(String(body.ownerId), typeof body.sessionId === "string" ? body.sessionId : undefined);
		else if (pathname === "/internal/say") await pulse.publishSay(String(body.ownerId), body.said as never);
		else if (pathname === "/internal/status") {
			let live = 0;
			let outpost = 0;
			for (const record of this.#attachments.values()) (record.kind === "live" ? (live += 1) : (outpost += 1));
			return json({ live, outpost, queuedBytes: hub.queuedBytes });
		} else return json({ error: "not found" }, 404);
		return json({ ok: true });
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.startsWith("/internal/")) return this.#internal(request, url.pathname);

		if ((LIVE_PATHS as readonly string[]).includes(url.pathname)) {
			const id = crypto.randomUUID();
			const pair = new WebSocketPair();
			const server = pair[1];
			const client = pair[0];
			this.ctx.acceptWebSocket(server, [`t-${id}`]);
			const record: Attachment = { id, kind: "live" };
			this.#attachments.set(server, record);
			const principal = await this.runtime().hub.identity.authenticate(request).catch(() => null);
			if (!principal) {
				this.#attachments.delete(server);
				server.close(4003, "unauthorized");
				return new Response(null, { status: 101, webSocket: client } as never);
			}
			await this.ctx.storage.put(`attach:${id}`, await this.#seal(id, JSON.stringify({ kind: "live", principal })));
			attachLiveConnection(this.runtime().hub, principal, this.#adapter(server, record));
			return new Response(null, { status: 101, webSocket: client } as never);
		}

		if ((OUTPOST_PATHS as readonly string[]).includes(url.pathname)) {
			const token = request.headers.get("authorization")?.startsWith("Bearer ") ? request.headers.get("authorization")!.slice(7) : undefined;
			if (!token?.startsWith("pimc_")) return json({ error: "unauthorized" }, 401);
			try {
				await this.runtime().app.identity.authenticate(token);
			} catch {
				return json({ error: "unauthorized" }, 401);
			}
			const id = crypto.randomUUID();
			const pair = new WebSocketPair();
			const server = pair[1];
			const client = pair[0];
			this.ctx.acceptWebSocket(server, [`t-${id}`]);
			await this.ctx.storage.put(`attach:${id}`, await this.#seal(id, JSON.stringify({ kind: "outpost", token })));
			await this.#attachOutpost(server, id, token);
			return new Response(null, { status: 101, webSocket: client } as never);
		}

		return json({ error: "not found" }, 404);
	}

	async webSocketMessage(socket: WorkerWebSocket, message: string | ArrayBuffer): Promise<void> {
		let record = this.#attachments.get(socket);
		if (!record) {
			await this.#restore();
			record = this.#attachments.get(socket);
			if (!record) return;
		}
		record.message?.(typeof message === "string" ? message : new Uint8Array(message));
	}

	async webSocketClose(socket: WorkerWebSocket): Promise<void> {
		const record = this.#attachments.get(socket);
		this.#attachments.delete(socket);
		record?.close?.();
		if (record) await this.ctx.storage.delete(`attach:${record.id}`).catch(() => undefined);
	}

	async webSocketError(socket: WorkerWebSocket): Promise<void> {
		this.#attachments.get(socket)?.error?.();
	}
}
