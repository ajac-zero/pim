// The deploy path's one server. A space's machine sends an app's directory here; the broker asks Pim who the machine is, checks the request against the quotas and the app's owner, writes an audit record, builds
// the app and puts it in the fleet's bucket, where the host Worker serves it at `<app>.<deploy domain>`. Many apps, each its own name, address, owner and history. Nothing a caller sends reaches celld except the
// files of the app, after they have been checked and built; the caller never holds a bucket credential.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Refusal, appNameProblem, checkConfig, unpack } from './bundle.js'
import { appUrl } from './config.js'

const BASE = '/api/deploy'

const same = (a, b) => {
	const x = Buffer.from(a ?? '')
	const y = Buffer.from(b)
	return x.length === y.length && timingSafeEqual(x, y)
}

/** The request body, at most `max` bytes, and in `ms` at most: a slow client does not hold an app's one deploy at a time. */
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

export function createBroker({ config, identify, store, artifacts, cli, readiness = { ready: true, reason: null }, now = Date.now, newId = () => `d_${randomBytes(5).toString('hex')}` }) {
	const { limits } = config
	// An app is changed by one request at a time (a second is turned away, not queued), and only so many builds run at once.
	const locked = new Set()
	let building = 0

	const view = (d) => ({ id: d.id, version: d.version, at: d.at, files: d.files, bytes: d.bytes })
	const urlOf = (name) => (config.base ? appUrl(config.base, name) : null)
	const summary = (name, app) => ({ name, url: urlOf(name), current: view(app.deploys.at(-1)), deploys: app.deploys.length, bytes: app.deploys.reduce((n, d) => n + d.bytes, 0), createdAt: app.createdAt })

	const requireReady = () => {
		if (!config.base) throw new Refusal(503, 'no_domain', 'This Pim has no deploy domain (PIM_DEPLOY_DOMAIN), so there is no address for an app')
		if (!readiness.ready) throw new Refusal(503, readiness.code ?? 'starting', readiness.reason ?? 'The deploy broker is starting; try again in a moment')
	}
	/** What a space and the whole broker may do in an hour: counted over every app, before the request is read. */
	const requireHourly = (who) => {
		const t = now()
		const own = store.attemptsOf(who.ownerId, t)
		if (own.length >= limits.maxPerHour) throw new Refusal(429, 'too_many', `This space has deployed ${own.length} times in the last hour; the most is ${limits.maxPerHour}`)
		if (store.attemptsTotal(t).length >= limits.maxPerHourTotal) throw new Refusal(429, 'too_many_total', 'This Pim has had as many deploys in the last hour as it allows; try again later')
	}
	/** One attempt at an app per interval, by one space. A rollback counts. */
	const requireInterval = (who, name) => {
		const t = now()
		const last = store.attemptsOf(who.ownerId, t).findLast((a) => a.app === name)
		if (last && t - last.t < limits.minIntervalMs) throw new Refusal(429, 'too_fast', `Deploying ${name} again so soon is not allowed; try again in ${Math.ceil((limits.minIntervalMs - (t - last.t)) / 1000)} seconds`)
	}
	/** The app a space may change: its own. A name another space holds is refused, and never replaced. */
	const ownApp = (who, name) => {
		const app = store.app(name)
		if (app && app.owner !== who.ownerId) throw new Refusal(403, 'app_taken', `The name ${name} belongs to another space`)
		return app
	}
	const lock = (name) => {
		if (locked.has(name)) throw new Refusal(409, 'busy', `${name} is being changed; try again when that is done`)
		locked.add(name)
		return () => locked.delete(name)
	}
	const record = (what, who, extra) => store.audit({ ...what, owner: who.ownerId, username: who.username, ...extra })

	async function deployRoute(req, who, ip, named) {
		requireReady()
		requireHourly(who)
		const body = await readBody(req, limits.maxBundleBytes, 60_000)
		const files = unpack(body, limits)
		const parsed = checkConfig(files)
		const name = named ?? parsed.name
		const problem = appNameProblem(name)
		if (problem) throw new Refusal(400, 'bad_name', problem)
		const release = lock(name)
		const what = { action: 'deploy', app: name, ip }
		let slot = false
		const id = newId()
		let built
		try {
			const existing = ownApp(who, name)
			if (!existing) {
				if (store.appsOf(who.ownerId).length >= limits.maxAppsPerSpace) throw new Refusal(403, 'quota_apps', `This space has ${limits.maxAppsPerSpace} apps, the most it may have`)
				if (store.count() >= limits.maxApps) throw new Refusal(403, 'quota_apps_total', `This Pim holds ${limits.maxApps} apps, the most it may`)
			}
			requireInterval(who, name)
			if (building >= limits.maxBuilds) throw new Refusal(503, 'busy_builds', 'Builds are running for other deploys; try again in a few seconds')
			building++
			slot = true
			// The record that it was asked for comes first; if it cannot be written, nothing runs.
			record(what, who, { deploy: id, files: files.length, result: 'started' })
			store.attempt(who.ownerId, name, now())
			try {
				built = await artifacts.build(files, parsed)
				const own = store.bytesOf(who.ownerId) + built.bytes
				if (own > limits.maxBytesPerSpace) throw new Refusal(413, 'quota_bytes', `This space's apps would hold more than ${limits.maxBytesPerSpace} bytes`)
				if (store.bytesTotal() + built.bytes > limits.maxBytes) throw new Refusal(413, 'quota_bytes_total', `This Pim's apps would hold more than ${limits.maxBytes} bytes`)
				await artifacts.publish(name, id, built)
				const deployed = { id, version: built.version, at: new Date(now()).toISOString(), files: files.length, bytes: built.bytes, by: who.ownerId }
				const dropped = store.live(name, who.ownerId, who.username, deployed, limits.keep, now())
				try {
					await artifacts.activate(name, id)
				} catch (e) {
					store.unlive(name, deployed, !existing, dropped)
					throw e
				}
				record(what, who, { deploy: id, files: files.length, bytes: built.bytes, version: built.version, result: 'ok' })
				for (const d of dropped) void artifacts.remove(name, d.id).catch(() => undefined)
				return { status: 201, body: { app: name, url: urlOf(name), ...view(deployed) } }
			} catch (e) {
				await artifacts.remove(name, id).catch(() => undefined)
				if (e.code === 'deploy_failed' || e.code === 'celld_failed' || e.code === 'bad_asset') record(what, who, { deploy: id, result: 'failed', code: e.code, reason: e.message })
				throw e
			}
		} finally {
			if (slot) building--
			await built?.cleanup()
			release()
		}
	}

	async function rollbackRoute(who, ip, name) {
		requireReady()
		requireHourly(who)
		const release = lock(name)
		try {
			const app = ownApp(who, name)
			if (!app) throw new Refusal(404, 'no_such_app', `There is no app ${name}`)
			if (app.deploys.length < 2) throw new Refusal(409, 'nothing_to_roll_back', `${name} has no earlier deploy to go back to`)
			requireInterval(who, name)
			const [target, current] = [app.deploys.at(-2), app.deploys.at(-1)]
			const what = { action: 'rollback', app: name, deploy: target.id, from: current.id, ip }
			record(what, who, { result: 'started' })
			store.attempt(who.ownerId, name, now())
			// The earlier deploy's own objects are made current again; if they are gone, the current one keeps serving.
			if (!(await artifacts.exists(name, target.id).catch(() => false))) {
				record(what, who, { result: 'failed', code: 'bundle_missing' })
				throw new Refusal(409, 'bundle_missing', `The earlier deploy of ${name} is no longer kept`)
			}
			const gone = store.back(name)
			try {
				await artifacts.activate(name, target.id)
			} catch (e) {
				store.restore(name, gone)
				record(what, who, { result: 'failed', code: e.code ?? 'celld_failed', reason: e.message })
				throw e
			}
			record(what, who, { result: 'ok', version: target.version })
			void artifacts.remove(name, gone.id).catch(() => undefined)
			return { status: 200, body: { app: name, url: urlOf(name), ...view(target), rolledBackFrom: gone.id } }
		} finally {
			release()
		}
	}

	function listRoute(who) {
		const apps = store.appsOf(who.ownerId).map((a) => summary(a.name, a))
		return { status: 200, body: { apps, limits: { appsPerSpace: limits.maxAppsPerSpace, bytesPerSpace: limits.maxBytesPerSpace }, usedBytes: store.bytesOf(who.ownerId) } }
	}

	function showRoute(who, name) {
		const app = store.app(name)
		if (!app || app.owner !== who.ownerId) throw new Refusal(404, 'no_such_app', `You have no app ${name}`)
		return { status: 200, body: { ...summary(name, app), deploys: app.deploys.map(view).reverse() } }
	}

	/** Caddy's question before it gets a certificate for a name: only an app that exists is worth one. No secret, so it is answered on its own path, which Caddy never serves to the public. */
	function ask(domain) {
		const base = config.base?.hostname
		if (!base || typeof domain !== 'string' || !domain.endsWith(`.${base}`)) return false
		const label = domain.slice(0, -(base.length + 1))
		return !appNameProblem(label) && store.app(label) !== null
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
		try {
			if (url.pathname === '/healthz') return send(200, { ok: true, ready: readiness.ready })
			if (url.pathname === '/ask') return send(ask(url.searchParams.get('domain')) ? 200 : 404, { ok: ask(url.searchParams.get('domain')) })
			// Whatever did not come through the proxy is not answered, whoever it claims to be.
			if (!same(req.headers['x-pim-ingress-secret'], config.ingressSecret)) throw new Refusal(401, 'unauthorized', 'Not through the proxy')
			if (req.method === 'GET' && url.pathname === `${BASE}/pim-deploy.ts`) return send(200, await readFile(cli, 'utf8'), { 'content-type': 'text/plain; charset=utf-8' })
			const route = url.pathname.startsWith(`${BASE}/`) ? url.pathname.slice(BASE.length + 1).split('/') : []
			const [a, b, c] = route
			let handler
			if (req.method === 'GET' && a === 'apps' && !b) handler = () => listRoute(who)
			else if (req.method === 'GET' && a === 'apps' && b && !c) handler = () => showRoute(who, b)
			else if (req.method === 'POST' && a === 'deploys' && !b) handler = () => deployRoute(req, who, ip, url.searchParams.get('app'))
			else if (req.method === 'POST' && a === 'apps' && b && c === 'deploys') handler = () => deployRoute(req, who, ip, b)
			else if (req.method === 'POST' && a === 'apps' && b && c === 'rollback') handler = () => rollbackRoute(who, ip, b)
			if (!handler) throw new Refusal(404, 'not_found', 'No such route')
			who = await identify(req.headers.authorization, ip)
			const out = await handler()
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
			if (!['deploy_failed', 'celld_failed', 'bundle_missing', 'bad_asset'].includes(e.code)) {
				try {
					store.audit({ owner: who?.ownerId ?? null, username: who?.username ?? null, action: `${req.method} ${url.pathname}`, result: 'refused', code: e.code, reason: e.message, ip })
				} catch {}
			}
			return send(e.status, { error: e.message, code: e.code }, e.status === 429 || e.code === 'busy_builds' ? { 'retry-after': String(Math.ceil(e.code === 'busy_builds' ? 5 : limits.minIntervalMs / 1000)) } : {})
		}
	}
}
