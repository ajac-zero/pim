import { DurableObject } from "cloudflare:workers";
import { App } from "@pim/app/app";
import { Db } from "@pim/app/db";
import { openString, sealString } from "@pim/app/crypto";
import { type ComputerSession, RelayNobody, SILENCE_LIMIT_MS, SILENT, type RelayBus, type RelayReply, type RelayRequest, type RelayStreamMessage } from "@pim/app/relay";
import { attachOutpostConnection, type OutpostSocket } from "@pim/app/sockets";
import type { Principal } from "@pim/contracts/identity";
import { parseCursor, type PulseHint } from "@pim/contracts/live-seam";
import { LiveHub } from "@pim/live/server/hub";
import { attachLiveConnection, type LiveSocketLike } from "@pim/live/server/ws-server";
import { ComputerTriggers } from "@pim/server/computer-triggers";
import { publishRevocations, AppLiveIdentity, LiveAuthorizer } from "@pim/server/identity";
import { serveSays } from "@pim/server/live-says";
import { servePimOsHooks } from "@pim/server/pimos-hooks";
import { MemoryEventLog } from "@pim/live/server/log-store";
import { envRecordOf, objectStoreOfEnv, publicUrlOf, workerPool, type WorkerEnv } from "../env.ts";
import { chatOfTopic, FamilyEventLog } from "../family/live-log.ts";
import { forgetFamilies } from "../family/routing.ts";
import { LocalPulse } from "../pulse.ts";
import { keepNewChatsInFamilies, keyringOfEnv, ownerIdOfShardName, runnerNameFor, wakeObject, wakeRunner } from "../runtime.ts";

/** The paths whose WebSocket upgrades this object holds: Live for browsers, the computer connect for Outposts. */
export const LIVE_PATHS = ["/live", "/api/ws"] as const;
export const OUTPOST_PATHS = ["/api/computer/connect", "/api/outpost/connect"] as const;

interface Attachment {
	readonly id: string;
	readonly kind: "live" | "outpost";
	principal?: Principal;
	connection?: { receive(frame: string): Promise<void>; subscriptions?: () => { topic: string; cursor?: string }[] };
	message?: (data: string | Uint8Array) => void;
	close?: () => void;
	error?: () => void;
	/** Set once the socket is done with: nothing writes an Outpost's record after that. */
	retired?: boolean;
	/** The last write of an Outpost's record, which the next one waits for. */
	written?: Promise<void>;
}

/** One followed topic as persisted across hibernation: where the client resumes from. */
export interface StoredSubscription {
	readonly topic: string;
	readonly cursor?: string;
}

/** What a hibernated Live socket's sealed record carries: who it is, and what it follows. */
export interface StoredLiveAttachment {
	readonly kind: "live";
	readonly principal: Principal;
	readonly subscriptions?: readonly StoredSubscription[];
}

/** What a hibernated computer's sealed record carries: its token, when it was accepted, and the session its connection was. */
interface StoredOutpostAttachment {
	readonly kind: "outpost";
	readonly token: string;
	readonly acceptedAt?: number;
	readonly session?: ComputerSession;
}

interface RelayRuntime {
	readonly app: App;
	readonly hub: LiveHub;
	readonly pulse: LocalPulse;
	readonly bus: RelayBus;
	/** The log the hub replays from, when it reads conversation families. */
	readonly families?: FamilyEventLog;
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * Every Live and Outpost socket of one owner in one hibernating Durable Object shard
 * (`live:<ownerId>`; the legacy `live` name is unscoped). Browsers and computers
 * connect to the Worker, which forwards the upgrade here; the sockets are accepted with
 * `ctx.acceptWebSocket`, so the object sleeps at no compute cost while they stay open and
 * workerd wakes it only for a frame. What a wake must rebuild — the Live principal, the
 * Outpost's token — is sealed in the object's storage under the socket's tag, so a socket
 * that survives hibernation reattaches when its next frame arrives; a seal a restarted
 * ephemeral key cannot open ends the socket and the client reconnects, as it would after
 * any restart. A computer's `ping` is answered by the runtime without waking the object; an
 * alarm set while one is connected drops it once it has been silent too long. The hub, the
 * Relay and what apps say over their sockets all live here, on one in-isolate pulse; the
 * Gate and the Runner publish into it through `/internal/*`.
 */
export class LiveRelayDO extends DurableObject<WorkerEnv> {
	#runtime: RelayRuntime | undefined;
	#restoring: Promise<void> | undefined;
	/** Set when a restore found a computer gone silent while this object slept, for its owner to be told. */
	#droppedSilent = false;
	readonly #attachments = new Map<WorkerWebSocket, Attachment>();
	readonly #relayServed = new Map<string, Set<Parameters<RelayBus["serve"]>[1]>>();
	readonly #relayListening = new Map<string, Set<(message: RelayStreamMessage) => void>>();

	constructor(ctx: WorkerDOState, env: WorkerEnv) {
		super(ctx, env);
		// Every computer and client says `ping` as text; the runtime answers and notes when it did (`#heardAt`).
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		ctx.blockConcurrencyWhile(() => this.#restore()).catch(() => undefined);
	}

	/** The owner this shard serves, from its name (`live:<ownerId>`); undefined on the legacy unscoped `live` object, which holds any owner's sockets. */
	protected ownerId(): string | undefined {
		return ownerIdOfShardName(this.ctx.id?.name, "live");
	}

	/** The services this object holds its sockets over. Tests substitute their own. */
	protected createRuntime(): RelayRuntime {
		const pool = workerPool(this.env, { name: "live-relay" });
		const pulse = new LocalPulse();
		const secure = publicUrlOf(this.env).startsWith("https:");
		// Push-only: no heartbeat or revalidation polling, so an idle browser tab runs no interval
		// here, wakes nothing, and makes zero PostgreSQL queries — Neon can scale to zero and this
		// object can hibernate. Hints still arrive on the pulse; a lost hint is repaired when any
		// later hint for the topic lands (the bridge re-reads from its last delivered row).
		const families = new FamilyEventLog(this.env, new MemoryEventLog({ pool }));
		const hub = new LiveHub(families, pulse, new AppLiveIdentity(pool, secure), new LiveAuthorizer(), { heartbeatMs: 0, revalidateMs: 0 });
		const crypto = keyringOfEnv(this.env);
		const app = new App(new Db(pool), objectStoreOfEnv(this.env), {
			env: envRecordOf(this.env),
			...(crypto ? { crypto } : {}),
			...(typeof this.env.PIM_APP_SECRET_KEY === "string" ? { appKey: this.env.PIM_APP_SECRET_KEY } : {}),
		}).limitSpaces();
		keepNewChatsInFamilies(this.env, app);
		publishRevocations(app, pulse);
		app.relay.changed = (owner) => void pulse.publishNotice(owner, { kind: "computer" }).catch(() => undefined);
		app.notices.connect(
			(owner, notice) => void pulse.publishNotice(owner, notice).catch(() => undefined),
			(heard) => pulse.onSay(heard),
		);
		serveSays(app, pulse);
		const wake = () => {
			void wakeRunner(this.env, this.ownerId());
			void wakeObject(this.env, this.env.MAINTENANCE, "maintenance", "/wake");
		};
		app.relay.computerTriggers = new ComputerTriggers(app, wake);
		servePimOsHooks(app, wake);
		const bus = this.relayBus();
		app.relay.useBus(bus);
		return { app, hub, pulse, bus, families };
	}

	/** The relay bus this object serves Outposts on: the Relay registers each held socket here, the Runner isolate's calls arrive at `/internal/relay`, and every frame the object publishes is forwarded to the owner's Runner shard, whose subscribers are waiting on it. */
	protected relayBus(): RelayBus {
		const keyOf = (ownerId: string, target?: string) => (target ? `${ownerId}\0${target}` : ownerId);
		const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
		const add = <T>(map: Map<string, Set<T>>, key: string, entry: T): (() => void) => {
			const entries = map.get(key) ?? new Set<T>();
			map.set(key, entries);
			entries.add(entry);
			return () => {
				entries.delete(entry);
				if (entries.size === 0) map.delete(key);
			};
		};
		const hearLocal = (ownerId: string, target: string | undefined, message: RelayStreamMessage): void => this.#hearRelayLocal(ownerId, target, message);
		const rpc = async (ownerId: string, request: RelayRequest, timeoutMs: number, target?: string): Promise<RelayReply> => {
			const handler = [...(this.#relayServed.get(keyOf(ownerId, target)) ?? [])][0];
			if (!handler) throw new RelayNobody();
			let timer: ReturnType<typeof setTimeout> | undefined;
			const answered = Promise.resolve()
				.then(() => handler.rpc(copy(request)))
				.then(
					(reply) => copy(reply),
					(failed: Error) => ({ ok: false, status: 500, message: failed.message }) satisfies RelayReply,
				);
			const late = new Promise<never>((_resolve, reject) => (timer = setTimeout(() => reject(new Error("TIMEOUT")), timeoutMs)));
			try {
				return await Promise.race([answered, late]);
			} finally {
				clearTimeout(timer);
			}
		};
		return {
			serve: (ownerId, handlers, target) => add(this.#relayServed, keyOf(ownerId, target), handlers),
			request: rpc,
			publish: (ownerId, message, target) => {
				hearLocal(ownerId, target, message);
				const runner = this.env.RUNNER?.getByName(runnerNameFor(ownerId));
				if (runner) {
					void runner
						.fetch("http://runner/internal/relay-stream", {
							method: "POST",
							headers: { "content-type": "application/json", ...(this.env.PIM_INGRESS_SECRET ? { "x-pim-ingress-secret": this.env.PIM_INGRESS_SECRET } : {}) },
							body: JSON.stringify({ ownerId, target, message }),
						})
						.catch(() => undefined);
				}
			},
			subscribe: (ownerId, handler, target) => add(this.#relayListening, keyOf(ownerId, target), handler),
		};
	}

	runtime(): RelayRuntime {
		return (this.#runtime ??= this.createRuntime());
	}

	/** A stream frame handed to this object's served handlers and local subscribers, without forwarding it on: what the Runner published, for the computer. */
	#hearRelayLocal(ownerId: string, target: string | undefined, message: RelayStreamMessage): void {
		const key = target ? `${ownerId}\0${target}` : ownerId;
		const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
		for (const handler of this.#relayServed.get(key) ?? []) queueMicrotask(() => handler.stream(copy(message)));
		for (const hearer of this.#relayListening.get(key) ?? []) queueMicrotask(() => hearer(copy(message)));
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
			const owner = this.ownerId();
			if (this.#droppedSilent && owner) this.runtime().app.relay.changed?.(owner);
			this.#droppedSilent = false;
			// An alarm that failed for good is not set again, so every wake that holds a computer makes sure of one.
			if ([...this.#attachments.values()].some((record) => record.kind === "outpost")) await this.#watchSilence();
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

	async #attachLive(socket: WorkerWebSocket, id: string, principal: Principal, options: { restoring?: boolean } = {}): Promise<void> {
		const record: Attachment = { id, kind: "live", principal };
		this.#attachments.set(socket, record);
		const attached = attachLiveConnection(this.runtime().hub, principal, this.#adapter(socket, record));
		record.connection = attached.connection;
		if (!options.restoring) this.#wireLivePersistence(record);
	}

	/**
	 * Every subscription change re-seals the record, so the topics and cursors a wake must restore are in
	 * storage before this object sleeps again. Wired only once a socket is live: while stored subscriptions
	 * are being replayed onto a restored connection, re-sealing on each one would rewrite the record that
	 * was just read, to no purpose.
	 */
	#wireLivePersistence(record: Attachment): void {
		const connection = record.connection as (typeof record.connection & { onSubscriptionsChanged?: (() => void) | undefined }) | undefined;
		if (!connection) return;
		connection.onSubscriptionsChanged = () => {
			void this.#persistLive(record).catch(() => undefined);
		};
	}

	/** Re-seals one Live socket's record with its current subscriptions. */
	async #persistLive(record: Attachment): Promise<void> {
		if (!record.principal) return;
		const subscriptions = record.connection?.subscriptions?.() ?? [];
		const stored: StoredLiveAttachment = { kind: "live", principal: record.principal, subscriptions };
		await this.ctx.storage.put(`attach:${record.id}`, await this.#seal(record.id, JSON.stringify(stored)));
	}

	/** When a computer's socket was last heard from: its last `ping` the runtime answered, or else when it was accepted. */
	#heardAt(socket: WorkerWebSocket, acceptedAt: number): number {
		return Math.max(acceptedAt, this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0);
	}

	/**
	 * Writes a computer's record again, after any write of it still under way, so that the latest is the one kept. Sealing takes a
	 * while, and the socket may be closed or replaced meanwhile: a record deleted by then stays deleted.
	 */
	#rewrite(record: Attachment, attachment: StoredOutpostAttachment): void {
		record.written = (record.written ?? Promise.resolve())
			.then(async () => {
				const sealed = await this.#seal(record.id, JSON.stringify(attachment));
				// Nothing is awaited between this check and the put, so a delete asked for later also lands later.
				if (!record.retired) await this.ctx.storage.put(`attach:${record.id}`, sealed);
			})
			.catch(() => undefined);
	}

	/** Deletes a socket's record for good. */
	async #retire(record: Attachment): Promise<void> {
		record.retired = true;
		await this.ctx.storage.delete(`attach:${record.id}`).catch(() => undefined);
	}

	async #attachOutpost(socket: WorkerWebSocket, id: string, stored: StoredOutpostAttachment): Promise<void> {
		const { token, session } = stored;
		const acceptedAt = stored.acceptedAt ?? 0;
		const record: Attachment = { id, kind: "outpost" };
		this.#attachments.set(socket, record);
		const adapter = this.#adapter(socket, record);
		const close = adapter.close;
		adapter.heardAt = () => this.#heardAt(socket, acceptedAt);
		if (session) Object.assign(adapter, { session });
		adapter.keep = (said) => this.#rewrite(record, { ...stored, session: said });
		// A dead computer never finishes the close, so its record goes now: a later wake must not restore it over its replacement.
		adapter.close = (code, reason) => {
			void this.#retire(record);
			close(code, reason);
		};
		await attachOutpostConnection(this.runtime().app, token, adapter);
	}

	/** Sets the alarm for `when`, unless an earlier one is set. */
	async #alarmBy(when: number): Promise<void> {
		const set = await this.ctx.storage.getAlarm();
		if (set === null || set > when) await this.ctx.storage.setAlarm(when);
	}

	/** Drops every computer gone silent, and sets the alarm for when the next one would be. */
	async #watchSilence(): Promise<void> {
		const next = this.runtime().app.relay.expireSilent();
		if (next !== null) await this.#alarmBy(next);
	}

	/** Runs while a computer is connected: drops one gone silent, so its owner's open apps hear of it, and sleeps until the next could be. */
	async alarm(): Promise<void> {
		await this.#restore();
		await this.#watchSilence();
	}

	async #attachStored(socket: WorkerWebSocket, id: string, sealed: string): Promise<void> {
		const plaintext = await this.#open(id, sealed).catch(() => null);
		if (plaintext === null) {
			socket.close(1011, "The connection could not be restored");
			await this.ctx.storage.delete(`attach:${id}`).catch(() => undefined);
			return;
		}
		const parsed = JSON.parse(plaintext) as StoredLiveAttachment | StoredOutpostAttachment;
		if (parsed.kind === "live") {
			await this.#attachLive(socket, id, parsed.principal, { restoring: true });
			// Restore what the socket followed before hibernation, from where it left off, so the
			// next pulse hint reaches it instead of an empty hub connection. Persistence is wired
			// only after the replay, so restoring does not re-seal the record it just read.
			const record = this.#attachments.get(socket);
			for (const sub of parsed.subscriptions ?? []) {
				await record?.connection?.receive(JSON.stringify({ type: "subscribe", topic: sub.topic, ...(sub.cursor === undefined ? {} : { cursor: sub.cursor }) })).catch(() => undefined);
			}
			if (record) this.#wireLivePersistence(record);
		} else if (Date.now() - this.#heardAt(socket, parsed.acceptedAt ?? 0) > SILENCE_LIMIT_MS) {
			// Connecting it again would show a computer that is gone as online.
			socket.close(SILENT, "The computer went silent");
			await this.ctx.storage.delete(`attach:${id}`).catch(() => undefined);
			this.#droppedSilent = true;
		} else await this.#attachOutpost(socket, id, parsed);
	}

	async #internal(request: Request, pathname: string): Promise<Response> {
		if (this.env.PIM_INGRESS_SECRET && request.headers.get("x-pim-ingress-secret") !== this.env.PIM_INGRESS_SECRET) return json({ error: "forbidden" }, 403);
		// A wake from hibernation must reattach every socket (and its subscriptions) before a hint
		// is published, or the hint lands on an empty hub and the socket hears nothing until it speaks.
		await this.#restore();
		const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
		const { pulse, hub } = this.runtime();
		/** The log keeps each event this object is told of, followed or not, so a socket that comes back from its cursor is replayed all that came after. */
		const keep = async (topic: string, hint: PulseHint | undefined) => {
			if (hint?.row) await hub.log.append(hint.ownerId, { topic, seq: hint.row.seq, cursor: parseCursor(hint.cursor), kind: hint.row.kind, replaceableKey: hint.row.replaceableKey ?? null, data: hint.row.data as never });
		};
		if (pathname === "/internal/pulse") {
			// A family's chat is told of by the family alone: PostgreSQL's projector numbers that topic apart, and its hints would be taken for the family's.
			const topic = String(body.topic);
			const ownerId = (body.hint as { ownerId?: string } | undefined)?.ownerId;
			const families = this.runtime().families;
			if (body.family !== undefined || chatOfTopic(topic) === undefined || !ownerId || !families || !(await families.keptByFamily(ownerId, topic))) {
				await keep(topic, body.hint as PulseHint | undefined);
				await pulse.publish(topic, body.hint as never);
			}
		}
		else if (pathname === "/internal/notice") await pulse.publishNotice(String(body.ownerId), body.notice as never);
		else if (pathname === "/internal/revoke") await pulse.publishRevocation(String(body.ownerId), typeof body.sessionId === "string" ? body.sessionId : undefined);
		else if (pathname === "/internal/say") await pulse.publishSay(String(body.ownerId), body.said as never);
		else if (pathname === "/internal/moved") {
			// Chats of this owner were handed back to PostgreSQL, which numbers their events anew: their sockets reconnect and load them again.
			forgetFamilies(this.env, String(body.ownerId));
			for (const [socket, record] of this.#attachments) if (record.kind === "live" && record.principal?.ownerId === body.ownerId) socket.close(1012, "chats moved");
		}
		else if (pathname === "/internal/relay") {
			try {
				const reply = await this.runtime().bus.request(String(body.ownerId), body.request as RelayRequest, typeof body.timeoutMs === "number" ? body.timeoutMs : 30_000, typeof body.target === "string" ? body.target : undefined);
				return json({ reply });
			} catch (error) {
				if (error instanceof RelayNobody) return json({ error: "nobody" }, 404);
				throw error;
			}
		} else if (pathname === "/internal/relay-stream") this.#hearRelayLocal(String(body.ownerId), typeof body.target === "string" ? body.target : undefined, body.message as RelayStreamMessage);
		else if (pathname === "/internal/status") {
			let live = 0;
			let outpost = 0;
			for (const record of this.#attachments.values()) (record.kind === "live" ? (live += 1) : (outpost += 1));
			return json({ live, outpost, queuedBytes: hub.queuedBytes, ...(this.ownerId() ? { ownerId: this.ownerId() } : {}) });
		} else return json({ error: "not found" }, 404);
		return json({ ok: true });
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.startsWith("/internal/")) return this.#internal(request, url.pathname);

		if ((LIVE_PATHS as readonly string[]).includes(url.pathname)) {
			// A v1 socket (`/api/ws?session=...`) is not a Live connection: accepting it as one
			// would leave the client waiting for a snapshot this protocol never sends. Refuse the
			// upgrade at once so it falls back instead of timing out and reconnecting.
			if (url.pathname === "/api/ws" && url.searchParams.has("session")) return json({ error: "v1 sockets are not served here; use the Live service" }, 400);
			const id = crypto.randomUUID();
			const pair = new WebSocketPair();
			const server = pair[1];
			const client = pair[0];
			this.ctx.acceptWebSocket(server, [`t-${id}`]);
			const principal = await this.runtime().hub.identity.authenticate(request).catch(() => null);
			if (!principal) {
				server.close(4003, "unauthorized");
				return new Response(null, { status: 101, webSocket: client } as never);
			}
			await this.ctx.storage.put(`attach:${id}`, await this.#seal(id, JSON.stringify({ kind: "live", principal })));
			// Through #attachLive, as a restored socket goes: the record carries the principal, the
			// hub connection, and the persistence wiring, or this socket's subscriptions would never
			// reach storage before its first hibernation.
			await this.#attachLive(server, id, principal);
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
			const acceptedAt = Date.now();
			const stored: StoredOutpostAttachment = { kind: "outpost", token, acceptedAt };
			await this.ctx.storage.put(`attach:${id}`, await this.#seal(id, JSON.stringify(stored)));
			await this.#attachOutpost(server, id, stored);
			await this.#alarmBy(acceptedAt + SILENCE_LIMIT_MS + 1);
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
		const retired = record ? this.#retire(record) : undefined;
		record?.close?.();
		await retired;
	}

	async webSocketError(socket: WorkerWebSocket): Promise<void> {
		this.#attachments.get(socket)?.error?.();
	}
}
