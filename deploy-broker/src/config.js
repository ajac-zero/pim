// What the broker is told, from its environment. Everything has a default except what only the deployment can say.
const MIB = 1024 * 1024

const need = (env, name) => {
	if (!env[name]) throw new Error(`${name} is required`)
	return env[name]
}
const number = (env, name, fallback) => {
	const raw = env[name]
	if (raw === undefined || raw === '') return fallback
	const n = Number(raw)
	if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a number, not ${raw}`)
	return n
}

/** The deploy domain as Caddy serves it (https unless the variable names a scheme, and a port if it does): `{ scheme, host, hostname }`. Null when the deployment has none, which is `deploy.invalid`. */
export function baseOf(domain) {
	if (!domain || /(^|\/\/)deploy\.invalid(:|\/|$)/.test(domain)) return null
	const url = new URL(/^https?:\/\//.test(domain) ? domain : `https://${domain}`)
	return { scheme: url.protocol.slice(0, -1), host: url.host, hostname: url.hostname }
}

/** An app's address: its name as one more label in front of the deploy domain. */
export const appUrl = (base, name) => `${base.scheme}://${name}.${base.host}/`

export function loadConfig(env = process.env) {
	return {
		port: number(env, 'PORT', 8080),
		// The proxy sets it on every request it forwards; a request without it did not come through Caddy.
		ingressSecret: need(env, 'PIM_INGRESS_SECRET'),
		gateUrl: (env.DEPLOY_GATE_URL || 'http://gate:8080').replace(/\/+$/, ''),
		celld: {
			bin: env.DEPLOY_CELLD_BIN || 'celld',
			esbuild: env.CELLD_ESBUILD || undefined,
			// The esbuild package the confined build step (bundle-child.js) loads, and how long it may take.
			esbuildModule: env.ESBUILD_MODULE || '/opt/esbuild/node_modules/esbuild/lib/main.js',
			bundleTimeoutMs: number(env, 'DEPLOY_BUNDLE_TIMEOUT_S', 60) * 1000,
			bucket: need(env, 'DEPLOY_BUCKET'),
			// The R2 bucket of the host Worker's `APPS` binding: where an app's bundle and files are kept, inside the fleet bucket.
			appsBucket: 'apps',
			endpoint: need(env, 'DEPLOY_S3_ENDPOINT'),
			region: env.AWS_REGION || 'us-east-1',
			accessKey: need(env, 'AWS_ACCESS_KEY_ID'),
			secretKey: need(env, 'AWS_SECRET_ACCESS_KEY'),
			timeoutMs: number(env, 'DEPLOY_TIMEOUT_S', 120) * 1000,
		},
		base: baseOf(env.DEPLOY_DOMAIN),
		dataDir: env.DATA_DIR || '/data',
		limits: {
			// What may arrive (compressed), what it may unpack to, and how many files.
			maxBundleBytes: number(env, 'DEPLOY_MAX_BUNDLE_BYTES', 8 * MIB),
			maxUnpackedBytes: number(env, 'DEPLOY_MAX_UNPACKED_BYTES', 32 * MIB),
			maxFiles: number(env, 'DEPLOY_MAX_FILES', 1000),
			// A space may deploy an app again this long after its last attempt at that app, and at most this many times in an hour over all its apps. A rollback counts.
			minIntervalMs: number(env, 'DEPLOY_MIN_INTERVAL_S', 30) * 1000,
			maxPerHour: number(env, 'DEPLOY_MAX_PER_HOUR', 20),
			// Earlier deploys kept for each app, so a rollback has something to go back to.
			keep: number(env, 'DEPLOY_KEEP', 5),
			// How many apps a space may have and the whole fleet may hold (the runtime keeps at most 256 loaded at once), and the bytes of what is stored for them, deploys kept for a rollback included.
			maxAppsPerSpace: number(env, 'DEPLOY_MAX_APPS_PER_SPACE', 10),
			maxApps: number(env, 'DEPLOY_MAX_APPS', 50),
			maxBytesPerSpace: number(env, 'DEPLOY_MAX_BYTES_PER_SPACE', 128 * MIB),
			maxBytes: number(env, 'DEPLOY_MAX_BYTES', 1024 * MIB),
			// Attempts in an hour over every space, and builds at once: a build is the one costly thing the broker does.
			maxPerHourTotal: number(env, 'DEPLOY_MAX_PER_HOUR_TOTAL', 200),
			maxBuilds: number(env, 'DEPLOY_MAX_BUILDS', 2),
			// How much of the app's code a request may run for (milliseconds of CPU) and how many subrequests it may make, as the host Worker passes them to the runtime.
			cpuMs: number(env, 'DEPLOY_APP_CPU_MS', 10_000),
			subRequests: number(env, 'DEPLOY_APP_SUBREQUESTS', 100),
			maxAssets: number(env, 'DEPLOY_MAX_ASSETS', 500),
		},
	}
}
