import type { PulseHint } from "@pim/contracts/live-seam";
import type { Pulse, Notice, Said } from "@pim/live/server/pulse";

/**
 * The Pulse of one isolate: hints, notices, revocations and sayings handed straight to
 * whoever subscribed in this isolate, losing nothing and reaching nobody else. The
 * `LiveRelayDO`'s hub subscribes here, and its `/internal/*` endpoints are how the other
 * isolates (the Worker's Gate, the `RunnerDO`'s projector) publish into it.
 */
export class LocalPulse implements Pulse {
	readonly #hints = new Map<string, Set<(hint: PulseHint) => void>>();
	readonly #notices = new Map<string, Set<(notice: Notice) => void>>();
	readonly #revocations = new Set<(revocation: { ownerId: string; sessionId?: string }) => void>();
	readonly #sayings = new Set<(ownerId: string, said: Said) => void>();

	static #key(ownerId: string, topic: string): string {
		return `${ownerId}\0${topic}`;
	}

	async publish(topic: string, hint: PulseHint): Promise<void> {
		for (const handler of this.#hints.get(LocalPulse.#key(hint.ownerId, topic)) ?? []) handler(hint);
	}
	subscribe(ownerId: string, topic: string, handler: (hint: PulseHint) => void): () => void {
		const key = LocalPulse.#key(ownerId, topic);
		const set = this.#hints.get(key) ?? new Set();
		this.#hints.set(key, set);
		set.add(handler);
		return () => void set.delete(handler);
	}
	async publishRevocation(ownerId: string, sessionId?: string): Promise<void> {
		for (const handler of this.#revocations) handler({ ownerId, ...(sessionId === undefined ? {} : { sessionId }) });
	}
	onRevocation(handler: (revocation: { ownerId: string; sessionId?: string }) => void): () => void {
		this.#revocations.add(handler);
		return () => void this.#revocations.delete(handler);
	}
	async publishNotice(ownerId: string, notice: Notice): Promise<void> {
		for (const handler of this.#notices.get(ownerId) ?? []) handler(notice);
	}
	subscribeNotices(ownerId: string, handler: (notice: Notice) => void): () => void {
		const set = this.#notices.get(ownerId) ?? new Set();
		this.#notices.set(ownerId, set);
		set.add(handler);
		return () => void set.delete(handler);
	}
	async publishSay(ownerId: string, said: Said): Promise<void> {
		for (const handler of this.#sayings) handler(ownerId, said);
	}
	onSay(handler: (ownerId: string, said: Said) => void): () => void {
		this.#sayings.add(handler);
		return () => void this.#sayings.delete(handler);
	}
	/** Delivers a saying an app made over its socket in the relay object, to this isolate's listeners. */
	hearSay(ownerId: string, said: Said): void {
		for (const handler of this.#sayings) handler(ownerId, said);
	}
	async close(): Promise<void> {
		this.#hints.clear();
		this.#notices.clear();
		this.#revocations.clear();
		this.#sayings.clear();
	}
}

/** Posts one internal message to the `LiveRelayDO`: the path under `/internal/` and its JSON body. */
export type LiveRelayPost = (path: string, body: unknown) => Promise<void>;

/**
 * A Pulse that publishes across isolates: every publish is a fetch to the `LiveRelayDO`'s
 * internal endpoint, where the hub that holds the sockets hears it. Subscriptions stay in
 * this isolate (a projector publishes and never subscribes; a hub that subscribes lives in
 * the relay object itself, on a `LocalPulse`).
 */
export class LiveRelayPulse implements Pulse {
	readonly #local = new LocalPulse();
	constructor(private readonly post: LiveRelayPost) {}
	async publish(topic: string, hint: PulseHint): Promise<void> {
		await this.post("/internal/pulse", { topic, hint });
	}
	subscribe(ownerId: string, topic: string, handler: (hint: PulseHint) => void): () => void {
		return this.#local.subscribe(ownerId, topic, handler);
	}
	async publishRevocation(ownerId: string, sessionId?: string): Promise<void> {
		await this.post("/internal/revoke", { ownerId, ...(sessionId === undefined ? {} : { sessionId }) });
	}
	onRevocation(handler: (revocation: { ownerId: string; sessionId?: string }) => void): () => void {
		return this.#local.onRevocation(handler);
	}
	async publishNotice(ownerId: string, notice: Notice): Promise<void> {
		await this.post("/internal/notice", { ownerId, notice });
	}
	subscribeNotices(ownerId: string, handler: (notice: Notice) => void): () => void {
		return this.#local.subscribeNotices(ownerId, handler);
	}
	async publishSay(ownerId: string, said: Said): Promise<void> {
		await this.post("/internal/say", { ownerId, said });
	}
	onSay(handler: (ownerId: string, said: Said) => void): () => void {
		return this.#local.onSay(handler);
	}
	/** Delivers a saying that arrived from the relay object, to this isolate's listeners. */
	hearSay(ownerId: string, said: Said): void {
		this.#local.hearSay(ownerId, said);
	}
	async close(): Promise<void> {
		await this.#local.close();
	}
}
