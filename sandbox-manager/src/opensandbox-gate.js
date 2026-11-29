// The one door to the OpenSandbox lifecycle server (docs/v2-operations.md, "Coding workspaces on OpenSandbox"). The server makes whatever sandbox its API key asks for: any image, entrypoint, environment, mount,
// extension (one of them grants CAP_SYS_ADMIN and drops seccomp inside gVisor) and as many as the host can hold. The roles that start workspaces would hold that key, so they hold the gate's instead, and the gate
// holds the server's: it passes only the requests the coding backend makes, with the one body it makes a workspace with, and counts the workspaces before it lets another be made. A request it does not know is refused.
//
// What it allows, and nothing else:
//   GET  /health                                         (no key)
//   GET  /v1/sandboxes, GET|DELETE /v1/sandboxes/:id     list and read, delete
//   POST /v1/sandboxes                                   a body of exactly the allowed shape; 429 `capacity` at the limit
//   POST /v1/sandboxes/:id/pause|resume|renew-expiration
//   ANY  /v1/sandboxes/:id/proxy/44772/proxy/8787/...    agentd's port through execd's tunnel, streamed both ways
import http from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'

export const AGENTD_ENTRYPOINT = ['tini', '--', 'node', '/opt/agentd/server.mjs']
const SESSION_ID = /^[a-z0-9][a-z0-9-]{0,62}$/
const ID = /^[0-9a-f-]{36}$/
const ENV_KEYS = ['HOME', 'TMPDIR', 'GOTMPDIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'AGENTD_TOKEN', 'AGENTD_ROOT', 'AGENTD_PORT', 'AGENTD_MAX_OUTPUT_BYTES', 'EXECD_ACCESS_TOKEN']
const sha = (s) => createHash('sha256').update(s).digest()
const tokenOk = (given, expected) => timingSafeEqual(sha(given ?? ''), sha(expected))

class Refusal extends Error {
	constructor(status, message, code) {
		super(message)
		this.status = status
		this.code = code
	}
}

/** Throws a 400 unless `body` is exactly what the backend sends to make a workspace. `o`: { images, proxyOrigin, maxMemMiB, maxCpu, maxDiskMiB }. */
export function checkCreate(body, o) {
	const bad = (why) => new Refusal(400, `refused: ${why}`, 'GATE::REFUSED')
	const only = (obj, keys, what) => {
		if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw bad(`${what} must be an object`)
		for (const k of Object.keys(obj)) if (!keys.includes(k)) throw bad(`${what} may not have ${k}`)
	}
	only(body, ['image', 'entrypoint', 'resourceLimits', 'timeout', 'metadata', 'env'], 'the body')
	only(body.image, ['uri'], 'image')
	if (!o.images.includes(body.image.uri)) throw bad('that image is not allowed')
	if (JSON.stringify(body.entrypoint) !== JSON.stringify(AGENTD_ENTRYPOINT)) throw bad('the entrypoint is agentd')
	only(body.resourceLimits, ['cpu', 'memory', 'disk'], 'resourceLimits')
	const cpu = Number(body.resourceLimits.cpu)
	if (!(cpu >= 0.1 && cpu <= o.maxCpu)) throw bad(`cpu must be 0.1 to ${o.maxCpu}`)
	const mem = /^(\d{1,6})Mi$/.exec(body.resourceLimits.memory ?? '')
	if (!mem || Number(mem[1]) < 64 || Number(mem[1]) > o.maxMemMiB) throw bad(`memory must be 64Mi to ${o.maxMemMiB}Mi`)
	if (body.resourceLimits.disk !== undefined) {
		const disk = /^(\d{1,7})Mi$/.exec(body.resourceLimits.disk)
		if (!disk || Number(disk[1]) < 64 || Number(disk[1]) > o.maxDiskMiB) throw bad(`disk must be 64Mi to ${o.maxDiskMiB}Mi`)
	}
	if (!Number.isInteger(body.timeout) || body.timeout < 60 || body.timeout > 7 * 24 * 3600) throw bad('timeout must be 60 seconds to a week')
	only(body.metadata, ['pimSession', 'pimManaged'], 'metadata')
	if (!SESSION_ID.test(body.metadata.pimSession ?? '') || body.metadata.pimManaged !== '1') throw bad('metadata names the session and marks it managed')
	only(body.env, ENV_KEYS, 'env')
	for (const [k, v] of Object.entries(body.env)) {
		if (typeof v !== 'string' || v.length > 8192) throw bad(`env ${k} must be a string of at most 8 KiB`)
		// A workspace's traffic goes to the egress proxy and nowhere else.
		if (/^(https?_proxy)$/i.test(k) && !v.startsWith(`${o.proxyOrigin.protocol}//pim:`)) throw bad(`${k} must be the egress proxy with signed credentials`)
		if (/^(https?_proxy)$/i.test(k) && new URL(v).host !== o.proxyOrigin.host) throw bad(`${k} must be the egress proxy`)
	}
}

/**
 * `upstream` is the server's base URL; `serverKey` its API key; `gateKey` the key the roles send. `limit` is the most workspaces alive at once. Creates are made one at a time, so the count they are admitted by
 * cannot be raced by another create. `fetch` is injectable for tests.
 */
export function createGate({ upstream, serverKey, gateKey, limit, images, proxyUrl, maxMemMiB = 8192, maxCpu = 8, maxDiskMiB = 102400, fetchImpl = fetch }) {
	if (!serverKey || !gateKey || gateKey === serverKey) throw new Error('the gate needs its own key and the server\u2019s, and they must differ')
	const proxyOrigin = new URL(proxyUrl)
	let queue = Promise.resolve()
	const serialized = (job) => {
		const run = queue.then(job, job)
		queue = run.catch(() => {})
		return run
	}
	const toServer = (path, init = {}) => fetchImpl(`${upstream}${path}`, { ...init, headers: { ...init.headers, 'open-sandbox-api-key': serverKey } })
	const json = (res, status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
	const readBody = async (req, max = 64 * 1024) => {
		const chunks = []
		let size = 0
		for await (const c of req) {
			size += c.length
			if (size > max) throw new Refusal(413, 'body too large', 'GATE::REFUSED')
			chunks.push(c)
		}
		return Buffer.concat(chunks).toString()
	}
	const alive = async () => {
		const res = await toServer('/v1/sandboxes?metadata=pimManaged%3D1&pageSize=200')
		if (!res.ok) throw new Refusal(502, 'the server did not list its sandboxes', 'GATE::UPSTREAM')
		return (await res.json()).items.filter((s) => ['Pending', 'Running', 'Paused', 'Pausing', 'Resuming'].includes(s.status?.state)).length
	}

	async function create(req, res) {
		let body
		try {
			body = JSON.parse(await readBody(req))
		} catch (e) {
			if (e instanceof Refusal) throw e
			throw new Refusal(400, 'refused: the body is not JSON', 'GATE::REFUSED')
		}
		checkCreate(body, { images, proxyOrigin, maxMemMiB, maxCpu, maxDiskMiB })
		return serialized(async () => {
			if ((await alive()) >= limit) throw new Refusal(429, `the host runs its limit of ${limit} workspaces`, 'capacity')
			const up = await toServer('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
			res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' }).end(Buffer.from(await up.arrayBuffer()))
		})
	}

	/** Streams a request to the server and its answer back, which a command's output and a file's bytes need. */
	function pipe(req, res, path) {
		const target = new URL(path, upstream)
		const headers = { ...req.headers, host: target.host, 'open-sandbox-api-key': serverKey }
		const out = http.request(target, { method: req.method, headers }, (up) => {
			res.writeHead(up.statusCode ?? 502, up.headers)
			up.pipe(res)
			// A server that goes away mid-answer (a restart) must break the stream the client reads, not leave it open for good: the client then reads on through the restarted server.
			up.on('error', () => res.destroy())
			up.on('close', () => up.complete || res.destroy())
		})
		out.on('error', () => (res.headersSent ? res.destroy() : json(res, 502, { code: 'GATE::UPSTREAM', message: 'the server did not answer' })))
		res.on('close', () => out.destroy())
		req.pipe(out)
	}

	const server = http.createServer(async (req, res) => {
		try {
			const url = new URL(req.url ?? '/', 'http://gate')
			const path = url.pathname
			if (req.method === 'GET' && path === '/health') return pipe(req, res, '/health')
			if (!tokenOk(req.headers['open-sandbox-api-key'], gateKey)) return json(res, 401, { code: 'INVALID_API_KEY', message: 'Authentication credentials are missing or invalid.' })
			// Nothing encoded, and no dot segments: what the server and execd would read a path as must be what is checked here.
			if (/%|\/\.\.?(\/|$)|\/\//.test((req.url ?? '').split('?')[0])) throw new Refusal(403, 'the gate does not pass that', 'GATE::REFUSED')
			const route = /^\/v1\/sandboxes(?:\/([^/]+)(?:\/(.*))?)?$/.exec(path)
			if (!route) throw new Refusal(404, 'no such route', 'GATE::NOT_FOUND')
			const [, id, rest] = route
			if (!id) {
				if (req.method === 'POST') return await create(req, res)
				if (req.method === 'GET') return pipe(req, res, `${path}${url.search}`)
			} else if (ID.test(id)) {
				if (!rest && (req.method === 'GET' || req.method === 'DELETE')) return pipe(req, res, path)
				if (req.method === 'POST' && (rest === 'pause' || rest === 'resume')) return pipe(req, res, path)
				if (req.method === 'POST' && rest === 'renew-expiration') {
					const raw = await readBody(req, 1024)
					const at = Date.parse(JSON.parse(raw).expiresAt)
					if (!(at > Date.now() && at < Date.now() + 8 * 24 * 3600_000)) throw new Refusal(400, 'refused: expiresAt must be within a week', 'GATE::REFUSED')
					const up = await toServer(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw })
					return res.writeHead(up.status, { 'content-type': 'application/json' }).end(Buffer.from(await up.arrayBuffer()))
				}
				// Only agentd's port, through execd's tunnel: execd's own routes (commands, files) are not the backend's way in.
				if (rest?.startsWith('proxy/44772/proxy/8787/')) return pipe(req, res, `${path}${url.search}`)
			}
			throw new Refusal(403, 'the gate does not pass that', 'GATE::REFUSED')
		} catch (e) {
			if (e instanceof Refusal) return json(res, e.status, { code: e.code, message: e.message })
			if (!res.headersSent) json(res, 502, { code: 'GATE::UPSTREAM', message: 'the server did not answer' })
		}
	})
	return { server }
}
