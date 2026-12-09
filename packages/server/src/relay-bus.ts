/**
 * The NATS side of the Relay bridge: how a Gate or Runner reaches a personal computer / Outpost whose `pimc_` socket another process holds (the `relay` container,
 * or another Gate replica). `@pim/app`'s `Relay` speaks `RelayBus`; this is its implementation over the connection Pulse already has.
 *
 *   pim.v2.relay.<ownerId>.<computerId>.rpc     target-bound request/reply for one Outpost
 *   pim.v2.relay.<ownerId>.<computerId>.stream  target-bound frames and "connected" notice (replaces only that same computerId)
 *   pim.v2.relay.<ownerId>.rpc                  legacy single-device subject (only served by a legacy/managed default)
 *   pim.v2.relay.<ownerId>.stream               legacy single-device stream subject
 *
 * A process subscribes to a subject only while it holds the live socket, so a request with no subscriber fails at once
 * with NATS's "no responders": that is "offline", not a timeout. Like Pulse, the bus is trusted: its callers have authorized the
 * owner already, and a deployment keeps NATS inside its own network.
 */
import { OwnerId } from "@pim/contracts/identity";
import { RelayNobody, type RelayBus, type RelayReply, type RelayRequest, type RelayStreamMessage } from "@pim/app/relay";
import type { NatsPulse } from "@pim/live/server/pulse";

export { acquireRemote, RelayNobody, type RelayBus } from "@pim/app/relay";

const ROOT = "pim.v2.relay";
const SAFE_TARGET = /^[A-Za-z0-9_-]{1,128}$/;

function parseTarget(target?: string): string | undefined {
	if (!target) return undefined;
	if (!SAFE_TARGET.test(target)) throw new Error(`Invalid relay target: ${target}`);
	return target;
}

function prefix(ownerId: string, target?: string): string {
	const owner = OwnerId.parse(ownerId);
	const t = parseTarget(target);
	return t ? `${ROOT}.${owner}.${t}` : `${ROOT}.${owner}`;
}

export const relaySubjects = {
	rpc: (ownerId: string, target?: string) => `${prefix(ownerId, target)}.rpc`,
	stream: (ownerId: string, target?: string) => `${prefix(ownerId, target)}.stream`,
	all: (ownerId: string, target?: string) => `${prefix(ownerId, target)}.*`,
} as const;

export function natsRelayBus(pulse: NatsPulse): RelayBus {
	const nc = pulse.connection;
	const encoder = new TextEncoder();
	const subscriptions = new Set<{ unsubscribe(): void }>();
	/**
	 * An answer the server would refuse (NATS's `max_payload`) is never sent, so the caller would wait out its timeout. It gets an error that names the size at once instead.
	 */
	const fitted = (encoded: Uint8Array): Uint8Array => {
		const max = nc.info?.max_payload ?? 1_048_576;
		if (encoded.length <= max) return encoded;
		const message = `The computer's answer is ${encoded.length} bytes, more than the ${max} bytes the message bus carries (max_payload in the NATS configuration). Ask for less at a time.`;
		return encoder.encode(JSON.stringify({ ok: false, status: 413, message } satisfies RelayReply));
	};
	return {
		serve(ownerId, handlers, target) {
			const sub = nc.subscribe(relaySubjects.all(ownerId, target), {
				callback: (error, message) => {
					if (error) return;
					const kind = message.subject.slice(message.subject.lastIndexOf(".") + 1);
					try {
						if (kind === "rpc") {
							handlers.rpc(message.json<RelayRequest>()).then(
								(reply) => message.respond(fitted(encoder.encode(JSON.stringify(reply)))),
								(failed: Error) => message.respond(encoder.encode(JSON.stringify({ ok: false, status: 500, message: failed.message } satisfies RelayReply))),
							);
						} else if (kind === "stream") handlers.stream(message.json<RelayStreamMessage>());
					} catch {
						// A malformed message is a lost one.
					}
				},
			});
			subscriptions.add(sub);
			return () => {
				subscriptions.delete(sub);
				sub.unsubscribe();
			};
		},
		async request(ownerId, request, timeoutMs, target) {
			try {
				const encoded = encoder.encode(JSON.stringify(request));
				const max = nc.info?.max_payload ?? 1_048_576;
				if (encoded.length > max) return { ok: false, status: 413, message: `The request is ${encoded.length} bytes, more than the ${max} bytes the message bus carries (max_payload in the NATS configuration). Send less at a time.` };
				const reply = await nc.request(relaySubjects.rpc(ownerId, target), encoded, { timeout: timeoutMs });
				return reply.json<RelayReply>();
			} catch (error) {
				// Nobody subscribes to the subject: no process holds a live socket for this target.
				const cause = (error as { cause?: { name?: string } }).cause;
				if ((error as Error).name === "NoRespondersError" || cause?.name === "NoResponders" || cause?.name === "NoRespondersError") throw new RelayNobody();
				throw error;
			}
		},
		publish(ownerId, message, target) {
			nc.publish(relaySubjects.stream(ownerId, target), encoder.encode(JSON.stringify(message)));
		},
		subscribe(ownerId, handler, target) {
			const sub = nc.subscribe(relaySubjects.stream(ownerId, target), {
				callback: (error, message) => {
					if (error) return;
					try {
						handler(message.json<RelayStreamMessage>());
					} catch {
						// Ignored.
					}
				},
			});
			return () => sub.unsubscribe();
		},
	};
}

/**
 * The bus inside one process, for an `all-in-one` Pim that runs without NATS: the Gate that holds a computer's socket and the Runner that calls it are in the same process, so a request is a call to the
 * handlers `serve` registered. It behaves as `natsRelayBus` does: no handler for the key is `RelayNobody` at once, a request that is not answered in time rejects, a handler that fails answers `500`, and
 * every message and answer is copied through JSON, so what reaches the other side is what would have crossed the wire. It has no size limit, as there is no server to set one.
 */
export function localRelayBus(): RelayBus {
	type Handlers = Parameters<RelayBus["serve"]>[1];
	const served = new Map<string, Set<Handlers>>();
	const listening = new Map<string, Set<(message: RelayStreamMessage) => void>>();
	const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
	const keyOf = (ownerId: string, target?: string) => {
		const owner = OwnerId.parse(ownerId);
		const t = parseTarget(target);
		return t ? `${owner}\0${t}` : owner;
	};
	const add = <T>(map: Map<string, Set<T>>, key: string, entry: T) => {
		const entries = map.get(key) ?? new Set<T>();
		map.set(key, entries);
		entries.add(entry);
		return () => {
			entries.delete(entry);
			if (entries.size === 0 && map.get(key) === entries) map.delete(key);
		};
	};
	return {
		serve(ownerId, handlers, target) {
			return add(served, keyOf(ownerId, target), handlers);
		},
		async request(ownerId, request, timeoutMs, target) {
			const handler = [...(served.get(keyOf(ownerId, target)) ?? [])][0];
			if (!handler) throw new RelayNobody();
			let timer: NodeJS.Timeout | undefined;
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
		},
		publish(ownerId, message, target) {
			const key = keyOf(ownerId, target);
			const hearers = [...(served.get(key) ?? [])].map((h) => h.stream).concat([...(listening.get(key) ?? [])]);
			for (const hear of hearers)
				queueMicrotask(() => {
					try {
						hear(copy(message));
					} catch {
						// A hearer that fails has lost the message, as one over NATS does.
					}
				});
		},
		subscribe(ownerId, handler, target) {
			return add(listening, keyOf(ownerId, target), handler);
		},
	};
}
