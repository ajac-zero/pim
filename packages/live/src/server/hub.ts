/**
 * Live's core, independent of any socket library: the bridge from Pulse hints to gap-free, replayable
 * delivery from the event log (and PostgreSQL snapshots when a cursor has left it), one authenticated connection at a time.
 *
 * Nothing here is owned by a Harness and nothing is sticky: a connection's whole state is its cursors, so any
 * replica can serve a reconnect. Clients speak the canonical frames and cursors of @pim/contracts; a cursor
 * (`partition:projectionVersion:commitSeq`) names one row of a topic's log, whose private dense `stream_seq` is
 * how this service tells a hole from a quiet topic.
 *
 * The bridge for one subscription (cursor C):
 *   1. subscribe to Pulse and note its hints,
 *   2. resolve C to its row and replay everything after it from PostgreSQL,
 *   3. every later hint, once replay has finished, reads the rows after the last delivered one: a hint at or
 *      below what was delivered is a duplicate and costs nothing, a hint beyond it (including one that follows a
 *      lost hint) is repaired by the read, in order,
 *   4. every heartbeat, compare the topic's head with the last delivered row and read if behind, so even with
 *      Pulse down Live catches up within one heartbeat and never leaves a client stale.
 */
import { randomUUID } from "node:crypto";
import { ForbiddenError } from "@pim/contracts/authz";
import { type PulseHint, ClientFrame, parseCursor } from "@pim/contracts/live-seam";
import { type Authorizer, CLOSE_SLOW, CLOSE_UNAUTHORIZED, type LiveEvent, type Principal, type ServerFrame, parseTopic, serializeCursor } from "../contracts.ts";
import { type LiveIdentity, sessionKey } from "./identity.ts";
import type { EventLog } from "./log-store.ts";
import { OutboundQueue } from "./outbound-queue.ts";
import type { Pulse } from "./pulse.ts";

/** What a connection writes to: a WebSocket, or a fake in tests. */
export interface Transport {
	send(data: string): void;
	/** Bytes accepted by `send` but not yet written to the network. */
	buffered(): number;
	close(code: number, reason: string): void;
}

export type HubOptions = {
	/** How often each connection compares its topics' heads with what it delivered: the bound on staleness when Pulse is down. 0 disables heartbeat polling entirely (push-only delivery; a hibernating Durable Object host sets this so idle sockets make no database queries). */
	heartbeatMs?: number;
	/** How often each connection's principal is checked again; revocations announced on Pulse do not wait for it. 0 disables revalidation polling entirely. */
	revalidateMs?: number;
	/** The most events a cursor may lag by and still be replayed; beyond it the client takes a snapshot. */
	maxReplay?: number;
	replayPage?: number;
	/** How many topics one connection may follow: what is on screen, not every running agent. */
	maxTopics?: number;
	maxQueueBytes?: number;
	/** The socket's own buffer above which nothing more is written to it. */
	highWaterBytes?: number;
	pumpMs?: number;
	/** A connection that has had queued events but moved none for this long is closed. */
	stallCloseMs?: number;
	/** Called with the count whenever a connection opens or closes: an `all-in-one` process opens its notice bridge only while someone is listening. */
	onConnectionsChange?: (connections: number) => void;
};

const DEFAULTS = { heartbeatMs: 1_000, revalidateMs: 5_000, maxReplay: 5_000, replayPage: 500, maxTopics: 8, maxQueueBytes: 1_048_576, highWaterBytes: 65_536, pumpMs: 5, stallCloseMs: 30_000, onConnectionsChange: () => {} };

export class LiveHub {
	readonly options: Required<HubOptions>;
	readonly log: EventLog;
	readonly pulse: Pulse;
	readonly identity: LiveIdentity;
	readonly authorizer: Authorizer;
	readonly #connections = new Set<LiveConnection>();
	readonly #stopRevocations: () => void;

	constructor(log: EventLog, pulse: Pulse, identity: LiveIdentity, authorizer: Authorizer, options: HubOptions = {}) {
		this.log = log;
		this.pulse = pulse;
		this.identity = identity;
		this.authorizer = authorizer;
		this.options = { ...DEFAULTS, ...options };
		this.#stopRevocations = pulse.onRevocation(({ ownerId, sessionId }) => {
			for (const connection of [...this.#connections]) {
				if (connection.principal.ownerId === ownerId && (sessionId === undefined || sessionKey(connection.principal) === sessionId)) connection.unauthorized("revoked");
			}
		});
	}

	get connections(): number {
		return this.#connections.size;
	}

	/** Bytes waiting in every connection's outbound queue: what a slow reader costs this replica. */
	get queuedBytes(): number {
		let bytes = 0;
		for (const connection of this.#connections) bytes += connection.queue.bytes;
		return bytes;
	}

	#connectionsChanged(): void {
		try {
			this.options.onConnectionsChange(this.#connections.size);
		} catch {
			// Whoever counts watchers does not get to break a connection by miscounting.
		}
	}

	/** Starts serving an authenticated connection. */
	connect(principal: Principal, transport: Transport): LiveConnection {
		const connection = new LiveConnection(this, principal, transport, () => {
			this.#connections.delete(connection);
			this.#connectionsChanged();
		});
		this.#connections.add(connection);
		this.#connectionsChanged();
		return connection;
	}

	async close(): Promise<void> {
		this.#stopRevocations();
		for (const connection of [...this.#connections]) connection.close(1001, "going away");
	}
}

export class LiveConnection {
	readonly id = randomUUID();
	readonly queue: OutboundQueue;
	/** The newest cursor the client acknowledged, per topic: where a reconnect would resume. */
	readonly acked = new Map<string, string>();
	readonly #hub: LiveHub;
	readonly #transport: Transport;
	readonly #control: ServerFrame[] = [];
	readonly #bridges = new Map<string, Bridge>();
	readonly #timers: ReturnType<typeof setInterval>[] = [];
	#pump: ReturnType<typeof setTimeout> | null = null;
	#progress = Date.now();
	#closed = false;
	readonly #done: () => void;
	readonly #stopNotices: () => void;
	#said = false;
	readonly #told = new Set<string>();

	constructor(
		hub: LiveHub,
		readonly principal: Principal,
		transport: Transport,
		done: () => void,
	) {
		this.#hub = hub;
		this.#transport = transport;
		this.#done = done;
		this.queue = new OutboundQueue(hub.options.maxQueueBytes);
		// What happens in the owner's space that an open app should hear of at once, whatever it follows: told as it is, and not replayed.
		this.#stopNotices = hub.pulse.subscribeNotices(principal.ownerId, (notice) => {
			// Every replica that heard of a change says so: it is told once.
			if (notice.key !== undefined) {
				if (this.#told.has(notice.key)) return;
				this.#told.add(notice.key);
				if (this.#told.size > 256) this.#told.delete(this.#told.values().next().value!);
			}
			this.control({ type: "notice", kind: notice.kind, ...(notice.data === undefined ? {} : { data: notice.data }) });
		});
		// 0 disables a polling timer completely: push-only hosts (a hibernating Durable Object) set both to 0
		// so an idle socket runs no interval, wakes no isolate, and queries no database. Node keeps the defaults.
		if (hub.options.heartbeatMs > 0) this.#timers.push(setInterval(() => void this.#heartbeat(), hub.options.heartbeatMs));
		if (hub.options.revalidateMs > 0) this.#timers.push(setInterval(() => void this.#revalidate(), hub.options.revalidateMs));
		for (const timer of this.#timers) timer.unref?.();
	}

	get ownerId(): string {
		return this.principal.ownerId;
	}

	get closed(): boolean {
		return this.#closed;
	}

	get topics(): string[] {
		return [...this.#bridges.keys()];
	}

	/** Set by a host that must survive its own sleep (a hibernating Durable Object): called after subscriptions change, so the host can persist them. */
	onSubscriptionsChanged: (() => void) | undefined;

	/** Each followed topic with the newest cursor delivered on it (or the client's ack), for a host to persist across a sleep. */
	subscriptions(): { topic: string; cursor?: string }[] {
		return [...this.#bridges].map(([topic, bridge]) => {
			const cursor = bridge.latestCursor() ?? this.acked.get(topic);
			return cursor === undefined ? { topic } : { topic, cursor };
		});
	}

	/** One text frame from the client. */
	async receive(raw: string): Promise<void> {
		if (this.#closed) return;
		let json: unknown;
		try {
			json = JSON.parse(raw);
		} catch {
			return this.error("bad_frame", "Malformed JSON");
		}
		const parsed = ClientFrame.safeParse(json);
		if (!parsed.success) return this.error("bad_frame", "Not a Live client frame");
		const frame = parsed.data;
		if (frame.type === "ack") {
			// Where this client would resume, per topic; the topic of a cursor is whichever bridge delivered it.
			for (const [topic, bridge] of this.#bridges) if (bridge.delivered(frame.cursor)) this.acked.set(topic, frame.cursor);
			this.onSubscriptionsChanged?.();
			return;
		}
		if (frame.type === "unsubscribe") {
			this.#drop(frame.topic);
			this.onSubscriptionsChanged?.();
			return;
		}
		if (frame.type === "say") {
			// Asked of the server rather than followed: the process that holds what it is about answers it, by notices. A revoked principal asks nothing.
			try {
				if (!(await this.#hub.identity.stillValid(this.principal))) return this.unauthorized("revoked");
				await this.#hub.authorizer.authorize({ principal: this.principal, ownerId: this.principal.ownerId, action: "live:say", resource: { kind: frame.kind } });
			} catch (error) {
				if (error instanceof ForbiddenError) return this.error("forbidden", "Not allowed");
				return this.error("authorization_unavailable", "Authorization is unavailable");
			}
			this.#said = true;
			await this.#hub.pulse.publishSay(this.ownerId, { kind: frame.kind, ...(frame.data === undefined ? {} : { data: frame.data }), connection: this.id }).catch(() => undefined);
			return;
		}
		await this.#subscribe(frame.topic, frame.cursor);
	}

	async #subscribe(topic: string, cursorText: string | undefined): Promise<void> {
		if (!parseTopic(topic)) return this.error("bad_topic", `Not a topic: ${topic.slice(0, 80)}`);
		let cursor;
		try {
			cursor = cursorText === undefined ? null : parseCursor(cursorText);
		} catch {
			return this.error("bad_cursor", "Not a cursor");
		}
		if (!this.#bridges.has(topic) && this.#bridges.size >= this.#hub.options.maxTopics) return this.error("too_many_topics", `At most ${this.#hub.options.maxTopics} topics per connection`);
		// The principal is checked on every subscription, not only when the socket opened, and what it may follow is the Authorizer's to say.
		try {
			if (!(await this.#hub.identity.stillValid(this.principal))) return this.unauthorized("revoked");
			await this.#hub.authorizer.authorize({ principal: this.principal, ownerId: this.principal.ownerId, action: "live:subscribe", resource: { topic } });
		} catch (error) {
			if (error instanceof ForbiddenError) return this.unauthorized("not allowed");
			return this.error("authorization_unavailable", "Authorization is unavailable");
		}
		if (this.#closed) return;
		this.#drop(topic);
		const bridge = new Bridge(this.#hub, this, topic);
		this.#bridges.set(topic, bridge);
		await bridge.start(cursor);
		this.onSubscriptionsChanged?.();
	}

	#drop(topic: string): void {
		this.#bridges.get(topic)?.dispose();
		this.#bridges.delete(topic);
		this.queue.drop(topic);
	}

	error(code: string, message: string): void {
		this.control({ type: "error", code, message });
	}

	/** A frame that skips the event queue: control traffic is small and goes first. */
	control(frame: ServerFrame): void {
		if (this.#closed) return;
		this.#control.push(frame);
		this.#flush();
	}

	/** Queues a committed event for the client. */
	deliver(event: LiveEvent): void {
		if (this.#closed) return;
		if (!this.queue.push(event)) {
			// The client can't keep up: it takes a snapshot and subscribes again, and nothing is silently missing.
			for (const [topic, bridge] of [...this.#bridges]) {
				bridge.dispose();
				this.#bridges.delete(topic);
				this.control({ type: "snapshot_required", topic, reason: "expired" });
			}
			return;
		}
		this.#flush();
	}

	/** Called by a bridge that cannot serve its cursor from the log. */
	snapshotRequired(topic: string, reason: "gap" | "projection_version" | "expired"): void {
		this.#drop(topic);
		this.control({ type: "snapshot_required", topic, reason });
	}

	#flush(): void {
		if (this.#closed) return;
		const high = this.#hub.options.highWaterBytes;
		for (;;) {
			if (this.#transport.buffered() > high) break;
			const frame = this.#control.shift() ?? this.queue.shift();
			if (!frame) break;
			try {
				this.#transport.send(JSON.stringify(frame));
			} catch {
				this.close(1011, "send failed");
				return;
			}
			this.#progress = Date.now();
		}
		if (this.#control.length === 0 && this.queue.length === 0) {
			this.#progress = Date.now();
			return;
		}
		if (Date.now() - this.#progress > this.#hub.options.stallCloseMs) {
			this.close(CLOSE_SLOW, "slow client");
			return;
		}
		this.#pump ??= setTimeout(() => {
			this.#pump = null;
			this.#flush();
		}, this.#hub.options.pumpMs);
		this.#pump.unref?.();
	}

	async #heartbeat(): Promise<void> {
		if (this.#closed || this.#bridges.size === 0) return;
		try {
			const heads = await this.#hub.log.heads(this.ownerId, [...this.#bridges.keys()]);
			for (const [topic, bridge] of [...this.#bridges]) if ((heads.get(topic) ?? 0) > bridge.lastSeq) void bridge.repair();
		} catch {
			// PostgreSQL is unavailable: the next heartbeat tries again, and nothing is delivered that was not read.
		}
	}

	async #revalidate(): Promise<void> {
		if (this.#closed) return;
		try {
			if (!(await this.#hub.identity.stillValid(this.principal))) this.unauthorized("revoked");
		} catch {
			// An identity service that can't answer is not a revocation; the next check asks again.
		}
	}

	/** The connection's access ended: no event is delivered after this, and it closes with 4003. */
	unauthorized(reason: string): void {
		this.close(CLOSE_UNAUTHORIZED, `unauthorized: ${reason}`);
	}

	close(code: number, reason: string): void {
		if (this.#closed) return;
		this.#closed = true;
		for (const timer of this.#timers) clearInterval(timer);
		this.#stopNotices();
		// What the app asked the server to keep for it (the files it watched) ends with its socket.
		if (this.#said) void this.#hub.pulse.publishSay(this.ownerId, { kind: "closed", connection: this.id }).catch(() => undefined);
		if (this.#pump) clearTimeout(this.#pump);
		for (const bridge of this.#bridges.values()) bridge.dispose();
		this.#bridges.clear();
		this.queue.clear();
		this.#control.length = 0;
		this.#done();
		try {
			this.#transport.close(code, reason.slice(0, 120));
		} catch {
			// Closed already.
		}
	}
}

/** One subscription's bridge from hints to the log. */
class Bridge {
	/** The `stream_seq` of the last row delivered. */
	lastSeq = 0;
	#live = false;
	#disposed = false;
	#unsubscribe: (() => void) | null = null;
	#chain: Promise<void> = Promise.resolve();
	#wanted = false;
	/** The newest commit delivered, per partition: a hint at or below it has nothing new. */
	readonly #seen = new Map<string, bigint>();

	constructor(
		private readonly hub: LiveHub,
		private readonly connection: LiveConnection,
		private readonly topic: string,
	) {}

	#latest: string | undefined;

	/** The newest cursor this bridge delivered (or started from), as a client would resume from it. */
	latestCursor(): string | undefined {
		return this.#latest;
	}

	/** Whether `cursor` is one this bridge delivered or started from. */
	delivered(cursor: string): boolean {
		try {
			const parsed = parseCursor(cursor);
			return (this.#seen.get(parsed.partitionId) ?? -1n) >= parsed.commitSeq;
		} catch {
			return false;
		}
	}

	/** Serializes this bridge's reads and deliveries, so rows go out in order. */
	#run(task: () => Promise<void>): Promise<void> {
		const next = this.#chain.then(task).catch(() => {
			// A failed read (PostgreSQL unavailable) leaves lastSeq where it was; the heartbeat repairs it.
		});
		this.#chain = next;
		return next;
	}

	async start(cursor: { partitionId: string; projectionVersion: number; commitSeq: bigint } | null): Promise<void> {
		const ownerId = this.connection.ownerId;
		// Subscribe before reading: whatever commits after the read is announced, and read again.
		this.#unsubscribe = this.hub.pulse.subscribe(ownerId, this.topic, (hint) => this.#hint(hint));
		await this.#run(async () => {
			if (this.#disposed) return;
			const options = this.hub.options;
			let from = 0;
			if (cursor) {
				const found = await this.hub.log.resolve(ownerId, this.topic, cursor as never);
				if (this.#disposed) return;
				if ("missing" in found) return this.connection.snapshotRequired(this.topic, found.missing);
				from = found.seq;
				this.#seen.set(cursor.partitionId, cursor.commitSeq);
				this.#latest = serializeCursor(cursor as never);
				this.connection.control({ type: "ack", cursor: serializeCursor(cursor as never) });
			}
			const { head, min } = await this.hub.log.bounds(ownerId, this.topic);
			if (this.#disposed) return;
			if (head - from > options.maxReplay) return this.connection.snapshotRequired(this.topic, "expired");
			// The first row to replay must be the next one: rows after the cursor were pruned otherwise.
			if (from < head && (min === null || min > from + 1)) return this.connection.snapshotRequired(this.topic, "gap");
			this.lastSeq = from;
			if (from < head) {
				const [last] = await this.hub.log.read(ownerId, this.topic, head - 1, 1);
				if (this.#disposed) return;
				if (last) this.connection.control({ type: "cursor_replay", topic: this.topic, from: cursor ? serializeCursor(cursor as never) : "start", to: serializeCursor(last.cursor) });
			}
			if (!(await this.#catchUp())) return;
			this.#live = true;
			// Anything announced during the replay is in what the replay read or the read below.
			if (this.#wanted) await this.#catchUp();
		});
	}

	#hint(hint: PulseHint): void {
		if (this.#disposed) return;
		let cursor: ReturnType<typeof parseCursor>;
		try {
			cursor = parseCursor(hint.cursor);
			// Already delivered, from a replay or an earlier repair: a duplicate.
			if (this.#live && (this.#seen.get(cursor.partitionId) ?? -1n) >= cursor.commitSeq) return;
		} catch {
			return;
		}
		if (!this.#live) {
			this.#wanted = true;
			return;
		}
		const inline = hint.row;
		if (inline && Number.isInteger(inline.seq) && inline.seq > 0 && typeof inline.kind === "string") {
			void this.#run(async () => {
				if (this.#disposed || !this.#live) return;
				if (inline.seq <= this.lastSeq) return;
				if (inline.seq === this.lastSeq + 1) {
					this.lastSeq = inline.seq;
					this.#latest = serializeCursor(cursor as never);
					const seen = this.#seen.get(cursor.partitionId) ?? -1n;
					if (cursor.commitSeq > seen) this.#seen.set(cursor.partitionId, cursor.commitSeq);
					const event: LiveEvent = { topic: this.topic, seq: inline.seq, cursor: cursor as never, kind: inline.kind, replaceableKey: inline.replaceableKey ?? null, data: inline.data as never };
					// A host with no shared log (a Durable Object's own memory) learns its replay window from the hints it hears.
					if (this.hub.log.learnsFromHints) void this.hub.log.append(this.connection.ownerId, event).catch(() => undefined);
					this.connection.deliver(event);
					return;
				}
				await this.#catchUp();
			});
			return;
		}
		void this.#run(async () => void (await this.#catchUp()));
	}

	/** Delivers every committed row after `lastSeq`. False when the topic cannot be served (and the client was told). */
	async #catchUp(): Promise<boolean> {
		const ownerId = this.connection.ownerId;
		const page = this.hub.options.replayPage;
		this.#wanted = false;
		for (;;) {
			const rows = await this.hub.log.read(ownerId, this.topic, this.lastSeq, page);
			if (this.#disposed) return false;
			for (const row of rows) {
				if (row.seq !== this.lastSeq + 1) {
					// A hole in the log itself: retention removed rows after this cursor.
					this.connection.snapshotRequired(this.topic, "gap");
					return false;
				}
				this.lastSeq = row.seq;
				this.#latest = serializeCursor(row.cursor);
				const seen = this.#seen.get(row.cursor.partitionId) ?? -1n;
				if (row.cursor.commitSeq > seen) this.#seen.set(row.cursor.partitionId, row.cursor.commitSeq);
				this.connection.deliver(row);
				if (this.#disposed) return false;
			}
			if (rows.length < page) return true;
		}
	}

	/** Reads what Pulse did not announce. */
	repair(): Promise<void> {
		return this.#run(async () => void (await this.#catchUp()));
	}

	dispose(): void {
		this.#disposed = true;
		this.#live = false;
		this.#unsubscribe?.();
		this.#unsubscribe = null;
	}
}
