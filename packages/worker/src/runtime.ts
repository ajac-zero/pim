import type { Pool } from "pg";
import { App } from "@pim/app/app";
import { Db } from "@pim/app/db";
import { KeyringCrypto, sealString, openString } from "@pim/app/crypto";
import type { EnvelopeCrypto } from "@pim/contracts/platform";
import { LiveHub } from "@pim/live/server/hub";
import { LogStore } from "@pim/live/server/log-store";
import type { Pulse } from "@pim/live/server/pulse";
import { AppLiveIdentity, LiveAuthorizer, publishRevocations } from "@pim/server/identity";
import { serveSays } from "@pim/server/live-says";
import { envRecordOf, objectStoreOfEnv, publicUrlOf, workerPool, type WorkerEnv } from "./env.ts";
import { LiveRelayPulse, LocalPulse } from "./pulse.ts";

/**
 * How one isolate's parts reach the `LiveRelayDO`: a POST to its internal endpoints, with
 * the ingress secret when one is configured. A missing binding means the sockets are not
 * held anywhere, and publishing is a no-op the hub's heartbeat later repairs.
 */
export function liveRelayPost(env: WorkerEnv): (path: string, body: unknown) => Promise<void> {
	return async (path, body) => {
		const stub = env.LIVE_RELAY?.getByName("live");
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
	const app = new App(new Db(pool), objectStoreOfEnv(env), {
		env: record,
		...(crypto ? { crypto } : {}),
		...(typeof env.PIM_APP_SECRET_KEY === "string" ? { appKey: env.PIM_APP_SECRET_KEY } : {}),
	}).limitSpaces();
	const pulse = new LiveRelayPulse(liveRelayPost(env));
	publishRevocations(app, pulse);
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

/** The Live hub over a pool and a pulse: what the snapshot reads authenticate against, and what the relay object serves sockets from. */
export function hubOf(env: WorkerEnv, pool: Pool, pulse: Pulse): LiveHub {
	const secure = publicUrlOf(env).startsWith("https:");
	return new LiveHub(new LogStore(pool), pulse, new AppLiveIdentity(pool, secure), new LiveAuthorizer());
}

/** The `LiveRelayDO`'s pulse: subscribers in the object hear publishes made to its internal endpoints and in the object itself. */
export function localPulseOf(): LocalPulse {
	return new LocalPulse();
}

export { sealString, openString };
export type { EnvelopeCrypto };
