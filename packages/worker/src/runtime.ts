import type { Pool } from "pg";
import { App } from "@pim/app/app";
import { Db } from "@pim/app/db";
import { KeyringCrypto, sealString, openString } from "@pim/app/crypto";
import type { EnvelopeCrypto } from "@pim/contracts/platform";
import { LiveHub } from "@pim/live/server/hub";
import { MemoryEventLog } from "@pim/live/server/log-store";
import type { Pulse } from "@pim/live/server/pulse";
import { RelayNobody, type RelayBus, type RelayRequest, type RelayStreamMessage } from "@pim/app/relay";
import { AppLiveIdentity, deliverApprovalDecisions, LiveAuthorizer, publishRevocations } from "@pim/server/identity";
import { serveSays } from "@pim/server/live-says";
import { chatPage } from "@pim/server/chat-pages";
import { projectedTranscripts } from "@pim/server/gate-extras";
import { PimError } from "@pim/app/errors";
import { familyOf } from "./family/changes.ts";
import { familyOfChat, placeInFamily } from "./family/routing.ts";
import { envRecordOf, objectStoreOfEnv, publicUrlOf, workerPool, type WorkerEnv } from "./env.ts";
import { LiveRelayPulse, LocalPulse } from "./pulse.ts";

/** The RunnerDO shard's name for one owner (`runner:<ownerId>`); the legacy unscoped object is `runner`. */
export const runnerNameFor = (ownerId?: string): string => (ownerId ? `runner:${ownerId}` : "runner");

/** The LiveRelayDO shard's name for one owner (`live:<ownerId>`); the legacy unscoped object is `live`. */
export const liveRelayNameFor = (ownerId?: string): string => (ownerId ? `live:${ownerId}` : "live");

/** The owner a shard name (`runner:<ownerId>`, `live:<ownerId>`) belongs to, or undefined for the legacy unscoped name. */
export const ownerIdOfShardName = (name: string | undefined, prefix: "runner" | "live"): string | undefined => {
	if (!name?.startsWith(`${prefix}:`)) return undefined;
	const ownerId = name.slice(prefix.length + 1);
	return ownerId.length > 0 ? ownerId : undefined;
};

/** The owner a pulse or relay body is for: its `ownerId`, or a hint's. */
const ownerIdOfBody = (body: unknown): string | undefined => {
	if (typeof body !== "object" || body === null) return undefined;
	const record = body as { ownerId?: unknown; hint?: { ownerId?: unknown } };
	if (typeof record.ownerId === "string" && record.ownerId) return record.ownerId;
	return typeof record.hint?.ownerId === "string" && record.hint.ownerId ? record.hint.ownerId : undefined;
};

/** Wakes one owner's RunnerDO shard (the legacy `runner` when no owner is named), telling it its owner so a first wake binds the shard. */
export async function wakeRunner(env: WorkerEnv, ownerId?: string): Promise<void> {
	if (!env.RUNNER) return;
	await env.RUNNER.getByName(runnerNameFor(ownerId)).fetch("http://pim/wake", {
		method: "POST",
		headers: { "content-type": "application/json", ...(env.PIM_INGRESS_SECRET ? { "x-pim-ingress-secret": env.PIM_INGRESS_SECRET } : {}) },
		body: JSON.stringify(ownerId ? { ownerId } : {}),
	}).catch(() => undefined);
}

/**
 * How one isolate's parts reach the `LiveRelayDO`: a POST to its internal endpoints, with
 * the ingress secret when one is configured. Every pulse body names its owner (a hint
 * carries it), so the post goes to that owner's `live:<ownerId>` shard. A missing binding
 * means the sockets are not held anywhere, and publishing is a no-op the hub's heartbeat
 * later repairs.
 */
export function liveRelayPost(env: WorkerEnv): (path: string, body: unknown) => Promise<void> {
	return async (path, body) => {
		const stub = env.LIVE_RELAY?.getByName(liveRelayNameFor(ownerIdOfBody(body)));
		if (!stub) return;
		await stub.fetch(`http://live-relay${path}`, {
			method: "POST",
			headers: { "content-type": "application/json", ...(env.PIM_INGRESS_SECRET ? { "x-pim-ingress-secret": env.PIM_INGRESS_SECRET } : {}) },
			body: JSON.stringify(body),
		});
	};
}

/** A fetch to a Durable Object of this Worker (`/wake`, `/drain`), with the ingress secret when configured. */
export async function wakeObject(env: WorkerEnv, binding: WorkerDONamespace | undefined, name: string, path: string): Promise<void> {
	if (!binding) return;
	await binding.getByName(name).fetch(`http://pim${path}`, {
		method: "POST",
		headers: { ...(env.PIM_INGRESS_SECRET ? { "x-pim-ingress-secret": env.PIM_INGRESS_SECRET } : {}) },
	}).catch(() => undefined);
}

/**
 * The envelope keys from environment variables alone: `PIM_KEK_<id>` values and
 * `PIM_KEK_CURRENT`, as the Node role reads them — minus key files, which workerd has
 * nowhere to read. Undefined when no key is set, and the application then seals with a
 * key of its own that a restart forgets, as in Node.
 */
export function keyringOfEnv(env: WorkerEnv): KeyringCrypto | undefined {
	const keys: Record<string, Uint8Array> = {};
	for (const [name, value] of Object.entries(env)) {
		const id = /^PIM_KEK_(?!CURRENT$|DIR$)(.+)$/.exec(name)?.[1];
		if (id && typeof value === "string") keys[id.toLowerCase()] = new Uint8Array(Buffer.from(value, "base64"));
	}
	if (Object.keys(keys).length === 0) return undefined;
	return new KeyringCrypto((typeof env.PIM_KEK_CURRENT === "string" ? env.PIM_KEK_CURRENT : Object.keys(keys).at(-1)!).toLowerCase(), keys);
}

interface IsolateRuntime {
	readonly app: App;
	readonly pool: Pool;
	readonly pulse: LiveRelayPulse;
	readonly hub: LiveHub;
}

const runtimes = new WeakMap<WorkerEnv, IsolateRuntime>();

/**
 * The Gate isolate's runtime over this environment, built once per isolate: the
 * application over a small `pg` pool, its notices and revocations bridged to the
 * `LiveRelayDO`, and the sayings its apps make over Live sockets answered here.
 */
export function runtimeOf(env: WorkerEnv): IsolateRuntime {
	let runtime = runtimes.get(env);
	if (runtime) return runtime;
	const pool = workerPool(env);
	const record = envRecordOf(env);
	const crypto = keyringOfEnv(env);
	// Public links and the account export read each chat from wherever it is kept, a family's from its object.
	const transcripts = projectedTranscripts(pool, (ownerId, chatId, options) => chatPage(app, ownerId, chatId, options));
	const app: App = new App(new Db(pool), objectStoreOfEnv(env), {
		env: record,
		transcripts,
		...(crypto ? { crypto } : {}),
		...(typeof env.PIM_APP_SECRET_KEY === "string" ? { appKey: env.PIM_APP_SECRET_KEY } : {}),
	}).limitSpaces();
	keepNewChatsInFamilies(env, app);
	app.keptChats = keptInFamilies(env);
	const pulse = new LiveRelayPulse(liveRelayPost(env));
	// The computers' sockets live in the relay object; this isolate reaches them over the bus, as a Runner process reaches a relay process over NATS.
	app.relay.useBus(liveRelayBusOf(env));
	publishRevocations(app, pulse);
	// A decision wakes the call parked on it, as under the Node Gate.
	deliverApprovalDecisions(app);
	app.relay.changed = (owner) => void pulse.publishNotice(owner, { kind: "computer" }).catch(() => undefined);
	app.notices.connect(
		(owner, notice) => void pulse.publishNotice(owner, notice).catch(() => undefined),
		(heard) => pulse.onSay(heard),
	);
	serveSays(app, pulse);
	runtime = { app, pool, pulse, hub: hubOf(env, pool, pulse) };
	runtimes.set(env, runtime);
	return runtime;
}

/** The application's reads of a chat a conversation family keeps (`App.keptChats`). */
function keptInFamilies(env: WorkerEnv): App["keptChats"] {
	if (!env.FAMILY) return undefined;
	return async (ownerId, publicChatId) => {
		// A page or a status read asks who holds the chat now: a family handed back moments ago must not answer for it.
		const scope = await familyOfChat(env, ownerId, publicChatId, { fresh: true });
		if (!scope) return undefined;
		const family = familyOf(env, scope);
		return {
			page: async (options = {}) => {
				const answer = await family.page(scope, publicChatId, { ...(options.before == null ? {} : { before: options.before }), ...(options.limit === undefined ? {} : { limit: options.limit }) });
				if (!answer.ok) throw new PimError(answer.status, answer.code, answer.message);
				const { busy: _busy, ...page } = answer.value;
				return page;
			},
			entries: (limit) => family.entries(scope, publicChatId, limit),
			submission: (requestId) => family.submission(scope, publicChatId, requestId),
			taskStatus: (taskId) => family.taskStatus(scope, publicChatId, taskId),
		};
	};
}

/** A new chat of this Worker is kept in a conversation family, where the objects are bound (`./family/routing.ts`) and `PIM_FAMILY_CHATS` is not `off`. */
export function keepNewChatsInFamilies(env: WorkerEnv, app: App): void {
	if (env.FAMILY && env.PIM_FAMILY_CHATS !== "off") app.conversations.place = placeInFamily;
}

/** The Live hub over a pool and a pulse: what the snapshot reads authenticate against, and what the relay object serves sockets from. */
export function hubOf(env: WorkerEnv, pool: Pool, pulse: Pulse): LiveHub {
	const secure = publicUrlOf(env).startsWith("https:");
	return new LiveHub(new MemoryEventLog({ pool }), pulse, new AppLiveIdentity(pool, secure), new LiveAuthorizer());
}

/** The `LiveRelayDO`'s pulse: subscribers in the object hear publishes made to its internal endpoints and in the object itself. */
export function localPulseOf(): LocalPulse {
	return new LocalPulse();
}

/** A POST to a Durable Object's internal endpoint, with the ingress secret when one is configured; the parsed reply, or undefined when the object is not bound. */
async function postToObject(env: WorkerEnv, binding: WorkerDONamespace | undefined, name: string, path: string, body: unknown): Promise<Response | undefined> {
	if (!binding) return undefined;
	return binding.getByName(name).fetch(`http://pim${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", ...(env.PIM_INGRESS_SECRET ? { "x-pim-ingress-secret": env.PIM_INGRESS_SECRET } : {}) },
		body: JSON.stringify(body),
	});
}

/** The relay bus as the Runner isolate uses it: requests go to the `LiveRelayDO` that holds the Outpost sockets, and stream frames the object publishes come back to `hear`. */
export interface WorkerRelayBus extends RelayBus {
	/** A stream frame the relay object forwarded here: to this isolate's served handlers and subscribers alike. */
	hear(ownerId: string, target: string | undefined, message: RelayStreamMessage): void;
}

const relayBuses = new WeakMap<WorkerEnv, WorkerRelayBus>();

/**
 * The Outpost relay bus between this isolate (the Runner, the Gate) and the `LiveRelayDO`.
 * The object holds every Outpost socket and serves their calls (`/internal/relay`); a call
 * nobody there can answer is `RelayNobody`, as on the NATS and local buses. Frames this
 * isolate publishes go to the object, which hands them to the computer; frames the computer
 * sends are forwarded by the object to the Runner object's `/internal/relay-stream`, where
 * `hear` delivers them to whoever subscribed here.
 */
export function liveRelayBusOf(env: WorkerEnv): WorkerRelayBus {
	let bus = relayBuses.get(env);
	if (bus) return bus;
	type Handlers = Parameters<RelayBus["serve"]>[1];
	const served = new Map<string, Set<Handlers>>();
	const listening = new Map<string, Set<(message: RelayStreamMessage) => void>>();
	const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
	const keyOf = (ownerId: string, target?: string) => (target ? `${ownerId}\0${target}` : ownerId);
	const add = <T>(map: Map<string, Set<T>>, key: string, entry: T): (() => void) => {
		const entries = map.get(key) ?? new Set<T>();
		map.set(key, entries);
		entries.add(entry);
		return () => {
			entries.delete(entry);
			if (entries.size === 0) map.delete(key);
		};
	};
	const hear = (ownerId: string, target: string | undefined, message: RelayStreamMessage): void => {
		const key = keyOf(ownerId, target);
		for (const handler of served.get(key) ?? []) queueMicrotask(() => handler.stream(copy(message)));
		for (const hearer of listening.get(key) ?? []) queueMicrotask(() => hearer(copy(message)));
	};
	bus = {
		hear,
		serve: (ownerId, handlers, target) => add(served, keyOf(ownerId, target), handlers),
		async request(ownerId: string, request: RelayRequest, _timeoutMs: number, target?: string) {
			const response = await postToObject(env, env.LIVE_RELAY, liveRelayNameFor(ownerId), "/internal/relay", { ownerId, target, request, timeoutMs: _timeoutMs }).catch(() => undefined);
			if (!response || response.status === 404) throw new RelayNobody();
			const body = (await response.json().catch(() => undefined)) as { reply?: Awaited<ReturnType<RelayBus["request"]>> } | undefined;
			if (!body?.reply) throw new RelayNobody();
			return body.reply;
		},
		publish(ownerId, message, target) {
			void postToObject(env, env.LIVE_RELAY, liveRelayNameFor(ownerId), "/internal/relay-stream", { ownerId, target, message }).catch(() => undefined);
		},
		subscribe: (ownerId, handler, target) => add(listening, keyOf(ownerId, target), handler),
	};
	relayBuses.set(env, bus);
	return bus;
}

export { sealString, openString };
export type { EnvelopeCrypto };
