// The deploy path's one server. A space's machine sends its app directory here; the broker asks Pim who the machine is, checks the request against the quotas and the fleet's holder,
// writes an audit record, and runs `celld deploy` itself. Nothing a caller sends reaches celld except the files, after they have been checked; the caller never holds a bucket credential.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile, rm, stat } from 'node:fs/promises'
import { Refusal, checkConfig, unpack, writeFiles } from './bundle.js'

const BASE = '/api/deploy'

const same = (a, b) => {
	const x = Buffer.from(a ?? '')
	const y = Buffer.from(b)
	return x.length === y.length && timingSafeEqual(x, y)
}

/** The request body, at most `max` bytes, and in `ms` at most: a slow client does not hold the fleet's one deploy at a time. */
async function readBody(req, max, ms) {
	if (Number(req.headers['content-length'] ?? 0) > max) throw new Refusal(413, 'too_big', `The bundle is more than ${max} bytes`)
	const chunks = []
	let size = 0
	const timer = setTimeout(() => req.destroy(), ms)
	try {
		for await (const chunk of req) {
			size += chunk.length
			if (size > max) throw new Refusal(413, 'too_big', `The bundle is more than ${max} bytes`)
			chunks.push(chunk)
		}
	} catch (e) {
		if (e instanceof Refusal) throw e
		throw new Refusal(408, 'timeout', 'The bundle did not arrive in time')
	} finally {
		clearTimeout(timer)
	}
	return Buffer.concat(chunks)
}

export function createBroker({ config, identify, deploy, store, cli, now = Date.now, newId = () => `d_${randomBytes(5).toString('hex')}` }) {
	const { limits } = config
	let busy = false

	const view = (d) => ({ id: d.id, version: d.version, worker: d.worker, at: d.at, files: d.files, bytes: d.bytes })
	const answer = (d) => ({ ...view(d), url: config.publicUrl })

	/** The holder rule: the fleet is one application's, so the first space to deploy holds it and nobody else may touch it. */
	const requireHolder = (who) => {
		const { holder } = store.state
		if (holder && holder !== who.ownerId) throw new Refusal(403, 'fleet_held', 'The deploy slot is held by another space, so this one may not deploy to it')
	}
	/** The rate rule: one attempt per interval and so many an hour, for a space. */
	const requireRate = (who) => {
		const t = now()
		const recent = store.attempts(who.ownerId, t)
		const last = recent.at(-1)
		if (last !== undefined && t - last < limits.minIntervalMs) throw new Refusal(429, 'too_fast', `Deploying again so soon is not allowed; try again in ${Math.ceil((limits.minIntervalMs - (t - last)) / 1000)} seconds`)
		if (recent.length >= limits.maxPerHour) throw new Refusal(429, 'too_many', `This space has deployed ${recent.length} times in the last hour; the most is ${limits.maxPerHour}`)
	}

	/** Publishes `dir` with celld; the attempt counts against the space's rate, and a failure is recorded. */
	async function publish(who, dir, what) {
		store.attempt(who.ownerId, now())
		try {
			return await deploy(dir)
		} catch (e) {
			store.audit({ ...what, owner: who.ownerId, username: who.username, result: 'failed', code: e.code, reason: e.message })
			throw e
		}
	}

	async function deployRoute(req, who, ip) {
		if (!config.publicUrl) throw new Refusal(503, 'no_domain', 'This Pim has no deploy domain (PIM_DEPLOY_DOMAIN), so there is no address for an app')
		requireHolder(who)
		requireRate(who)
		const body = await readBody(req, limits.maxBundleBytes, 60_000)
		const files = unpack(body, limits)
		const worker = checkConfig(files)
		const bytes = files.reduce((n, f) => n + f.bytes.length, 0)
		const id = newId()
		const dir = store.bundleDir(id)
		const what = { action: 'deploy', deploy: id, worker, files: files.length, bytes, ip }
		// The record that it was asked for comes first; if it cannot be written, nothing runs.
		store.audit({ ...what, owner: who.ownerId, username: who.username, result: 'started' })
		try {
			await writeFiles(dir, files)
			const done = await publish(who, dir, what)
			const deployed = { id, version: done.version, worker: done.worker, at: new Date(now()).toISOString(), files: files.length, bytes, by: who.ownerId }
			await store.live(who.ownerId, deployed, limits.keep)
			store.audit({ ...what, owner: who.ownerId, username: who.username, result: 'ok', version: done.version })
			return { status: 201, body: answer(deployed) }
		} catch (e) {
			await rm(dir, { recursive: true, force: true })
			throw e
		}
	}

	async function rollbackRoute(who, ip) {
		if (!config.publicUrl) throw new Refusal(503, 'no_domain', 'This Pim has no deploy domain (PIM_DEPLOY_DOMAIN), so there is no address for an app')
		requireHolder(who)
		const { deploys } = store.state
		if (deploys.length < 2) throw new Refusal(409, 'nothing_to_roll_back', 'There is no earlier deploy to go back to')
		requireRate(who)
		const [target, current] = [deploys.at(-2), deploys.at(-1)]
		const what = { action: 'rollback', deploy: target.id, from: current.id, worker: target.worker, ip }
		store.audit({ ...what, owner: who.ownerId, username: who.username, result: 'started' })
		// The earlier deploy's own files are published again; if they are gone, or celld refuses them, the current one keeps serving.
		const dir = store.bundleDir(target.id)
		if (!(await stat(dir).then(() => true, () => false))) {
			store.audit({ ...what, owner: who.ownerId, username: who.username, result: 'failed', code: 'bundle_missing' })
			throw new Refusal(409, 'bundle_missing', "The earlier deploy's files are no longer kept")
		}
		const done = await publish(who, dir, what)
		await store.back()
		const restored = { ...target, version: done.version }
		store.audit({ ...what, owner: who.ownerId, username: who.username, result: 'ok', version: done.version })
		return { status: 200, body: { ...answer(restored), rolledBackFrom: current.id } }
	}

	function listRoute(who) {
		const { holder, deploys } = store.state
		const mine = !holder || holder === who.ownerId
		return { status: 200, body: { url: mine && deploys.length ? config.publicUrl : null, holder: !holder ? 'none' : mine ? 'you' : 'another space', current: mine && deploys.length ? view(deploys.at(-1)) : null, deploys: mine ? deploys.map(view).reverse() : [] } }
	}

	return async (req, res) => {
		const send = (status, body, headers = {}) => {
			const text = typeof body === 'string' ? body : JSON.stringify(body)
			res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json', 'cache-control': 'no-store', ...headers })
			res.end(text)
		}
		const url = new URL(req.url ?? '/', 'http://broker')
		const ip = req.headers['x-pim-client-ip']
		let who = null
		let held = false
		try {
			if (url.pathname === '/healthz') return send(200, { ok: true })
			// Whatever did not come through the proxy is not answered, whoever it claims to be.
			if (!same(req.headers['x-pim-ingress-secret'], config.ingressSecret)) throw new Refusal(401, 'unauthorized', 'Not through the proxy')
			if (req.method === 'GET' && url.pathname === `${BASE}/pim-deploy.ts`) return send(200, await readFile(cli, 'utf8'), { 'content-type': 'text/plain; charset=utf-8' })
			const known = (req.method === 'GET' && url.pathname === `${BASE}/deploys`) || (req.method === 'POST' && (url.pathname === `${BASE}/deploys` || url.pathname === `${BASE}/rollback`))
			if (!known) throw new Refusal(404, 'not_found', 'No such route')
			who = await identify(req.headers.authorization, ip)
			let out
			if (req.method === 'GET') out = listRoute(who)
			else {
				if (busy) throw new Refusal(409, 'busy', 'A deploy is running; try again when it is done')
				busy = held = true
				out = url.pathname.endsWith('/rollback') ? await rollbackRoute(who, ip) : await deployRoute(req, who, ip)
			}
			return send(out.status, out.body)
		} catch (e) {
			if (!(e instanceof Refusal)) {
				console.error('broker', e)
				try {
					store.audit({ owner: who?.ownerId ?? null, action: `${req.method} ${url.pathname}`, result: 'error', ip })
				} catch {}
				return send(500, { error: 'The broker failed', code: 'internal' })
			}
			// A refusal before the work began is recorded here; one from the work was recorded where it happened.
			if (!['deploy_failed', 'celld_failed', 'celld_missing', 'bundle_missing'].includes(e.code)) {
				try {
					store.audit({ owner: who?.ownerId ?? null, username: who?.username ?? null, action: `${req.method} ${url.pathname}`, result: 'refused', code: e.code, reason: e.message, ip })
				} catch {}
			}
			return send(e.status, { error: e.message, code: e.code }, e.status === 429 ? { 'retry-after': String(Math.ceil(limits.minIntervalMs / 1000)) } : {})
		} finally {
			if (held) busy = false
		}
	}
}
