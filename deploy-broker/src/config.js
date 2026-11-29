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

/** The public address of the deployed app: the deploy domain as Caddy serves it (https unless the variable names a scheme). Null when the deployment has none, which is `deploy.invalid`. */
export function publicUrlOf(domain) {
	if (!domain || /(^|\/\/)deploy\.invalid(:|\/|$)/.test(domain)) return null
	return `${/^https?:\/\//.test(domain) ? domain : `https://${domain}`}`.replace(/\/+$/, '') + '/'
}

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
			endpoint: need(env, 'DEPLOY_S3_ENDPOINT'),
			region: env.AWS_REGION || 'us-east-1',
			accessKey: need(env, 'AWS_ACCESS_KEY_ID'),
			secretKey: need(env, 'AWS_SECRET_ACCESS_KEY'),
			timeoutMs: number(env, 'DEPLOY_TIMEOUT_S', 120) * 1000,
		},
		publicUrl: publicUrlOf(env.DEPLOY_DOMAIN),
		dataDir: env.DATA_DIR || '/data',
		limits: {
			// What may arrive (compressed), what it may unpack to, and how many files.
			maxBundleBytes: number(env, 'DEPLOY_MAX_BUNDLE_BYTES', 8 * MIB),
			maxUnpackedBytes: number(env, 'DEPLOY_MAX_UNPACKED_BYTES', 32 * MIB),
			maxFiles: number(env, 'DEPLOY_MAX_FILES', 1000),
			// A space may deploy again this long after its last attempt, and at most this many times in an hour. A rollback counts.
			minIntervalMs: number(env, 'DEPLOY_MIN_INTERVAL_S', 30) * 1000,
			maxPerHour: number(env, 'DEPLOY_MAX_PER_HOUR', 20),
			// Earlier deploys kept so a rollback has something to go back to.
			keep: number(env, 'DEPLOY_KEEP', 5),
		},
	}
}
