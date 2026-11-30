import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { boot } from '../src/boot.js'
import { Refusal, appNameProblem, checkConfig, parseConfig, parseJsonc, unpack } from '../src/bundle.js'
import { createBroker } from '../src/broker.js'
import { createCelld } from '../src/celld.js'
import { baseOf } from '../src/config.js'
import { gateIdentity } from '../src/gate.js'
import { migrateLegacy, planLegacy } from '../src/migrate.js'
import { openStore } from '../src/store.js'

const SECRET = 'ingress-secret'
const WHO = { ada: { ownerId: 'o_ada', username: 'ada' }, bob: { ownerId: 'o_bob', username: 'bob' }, eve: { ownerId: 'o_eve', username: 'eve' } }
const TOKENS = Object.fromEntries(Object.keys(WHO).map((n) => [`Bearer pimc_${n}`, WHO[n]]))

const bundle = (files) => gzipSync(JSON.stringify({ files: Object.entries(files).map(([path, text]) => ({ path, data: Buffer.from(text).toString('base64') })) }))
/** An app: a config naming it and a main that says which version it is. */
const app = (name, version = 'v1', extra = {}) => bundle({ 'wrangler.jsonc': JSON.stringify({ name, main: 'index.js', ...extra }), 'index.js': `export default { fetch() { return new Response("${name} ${version}") } }` })

let dir, server, base, clock, store, fake, config, readiness

/** artifacts, in memory: what the broker asks of the bucket, recorded, with a way to hold a build and to make a step fail. */
const memoryArtifacts = () => {
	const objects = new Map()
	const pointers = new Map()
	const calls = []
	const self = {
		objects, pointers, calls, hold: null, failActivate: null, failBuild: null,
		async build(files, parsed) {
			calls.push(['build', parsed.name])
			if (self.hold) await self.hold
			if (self.failBuild) throw new Refusal(422, 'deploy_failed', self.failBuild)
			const bytes = files.reduce((n, f) => n + f.bytes.length, 0)
			return { dir: '/nowhere', bytes, version: `ver${bytes}`, parsed, cleanup: async () => {} }
		},
		async publish(name, id, built) {
			calls.push(['publish', name, id])
			objects.set(`${name}/${id}`, built.parsed)
		},
		async activate(name, id) {
			calls.push(['activate', name, id])
			if (self.failActivate) throw new Refusal(502, 'celld_failed', 'the bucket said no')
			pointers.set(name, id)
		},
		async current(name) {
			return pointers.get(name) ?? null
		},
		async exists(name, id) {
			return objects.has(`${name}/${id}`)
		},
		async remove(name, id) {
			calls.push(['remove', name, id])
			objects.delete(`${name}/${id}`)
		},
	}
	return self
}

const baseConfig = () => ({
	ingressSecret: SECRET,
	base: baseOf('http://deploy.test:8088'),
	limits: { maxBundleBytes: 4096, maxUnpackedBytes: 20_000, maxFiles: 10, minIntervalMs: 30_000, maxPerHour: 6, keep: 3, maxAppsPerSpace: 3, maxApps: 5, maxBytesPerSpace: 100_000, maxBytes: 200_000, maxPerHourTotal: 12, maxBuilds: 2, cpuMs: 1000, subRequests: 10, maxAssets: 10 },
})

const start = async ({ ready = { ready: true } } = {}) => {
	await new Promise((r) => (server ? server.close(r) : r()))
	dir = mkdtempSync(join(tmpdir(), 'broker-'))
	clock = 1_000_000
	config = baseConfig()
	readiness = ready
	store = openStore(dir, () => {})
	fake = memoryArtifacts()
	const identify = async (authorization) => {
		const who = TOKENS[authorization]
		if (!who) throw new Refusal(401, 'unauthorized', 'not a paired machine')
		return who
	}
	const cli = join(dir, 'pim-deploy.ts')
	writeFileSync(cli, '// the cli\n')
	let n = 0
	const broker = createBroker({ config, identify, store, artifacts: fake, cli, readiness, now: () => clock, newId: () => `d_${++n}` })
	server = createServer((req, res) => void broker(req, res))
	await new Promise((r) => server.listen(0, '127.0.0.1', r))
	base = `http://127.0.0.1:${server.address().port}`
}
beforeEach(() => start())
afterEach(() => server?.close())

const ask = (path, { method = 'GET', who = 'ada', secret = SECRET, body } = {}) =>
	fetch(`${base}${path}`, { method, headers: { ...(secret ? { 'x-pim-ingress-secret': secret } : {}), ...(who ? { authorization: `Bearer pimc_${who}` } : {}) }, body }).then(async (r) => ({ status: r.status, json: await r.clone().json().catch(() => null), text: await r.text() }))
const deploy = (who, name, version = 'v1', { named = false, extra } = {}) => ask(named ? `/api/deploy/apps/${name}/deploys` : '/api/deploy/deploys', { method: 'POST', who, body: app(name, version, extra) })
const rollback = (who, name) => ask(`/api/deploy/apps/${name}/rollback`, { method: 'POST', who })
const later = (ms = 31_000) => (clock += ms)
const auditLines = () => readFileSync(join(dir, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))

describe('who may call', () => {
	test('a request that did not come through the proxy is not answered, and a caller nobody knows is refused', async () => {
		assert.equal((await ask('/api/deploy/apps', { secret: null })).status, 401)
		assert.equal((await ask('/api/deploy/apps', { secret: 'guess' })).status, 401)
		assert.equal((await ask('/api/deploy/apps', { who: null })).status, 401)
		assert.equal((await deploy('nobody', 'dash')).status, 401)
		assert.deepEqual(fake.calls, [])
		assert.ok(auditLines().some((l) => l.result === 'refused' && l.code === 'unauthorized'), 'the refusal is audited')
	})

	test('the CLI is served to anyone the proxy sends, without a token', async () => {
		const r = await ask('/api/deploy/pim-deploy.ts', { who: null })
		assert.equal(r.status, 200)
		assert.equal(r.text, '// the cli\n')
	})
})

describe('app names', () => {
	test('only a label this broker would hand out is an app, however it is given', async () => {
		for (const bad of ['Dash', 'a.b', 'a_b', 'a--b', 'xn--abc', '-a', 'a-', 'www', 'deploy', 'a'.repeat(33), '', 'a b', 'ä']) assert.ok(appNameProblem(bad), bad)
		for (const good of ['a', 'sales-dashboard', 'a1', 'x'.repeat(32)]) assert.equal(appNameProblem(good), null, good)
		// By the config, and by the selector in the path or the query: a path, a host, a query or a dot never reaches the registry or the bucket.
		for (const bad of ['..%2Fetc', 'a%2Fb', 'a.b.c', 'a%00b', 'a%3Fb%3D1', 'A']) {
			const r = await ask(`/api/deploy/apps/${bad}/deploys`, { method: 'POST', body: app('fine') })
			assert.equal(r.status, 400, bad)
			assert.equal(r.json.code, 'bad_name', bad)
		}
		assert.equal((await ask('/api/deploy/deploys?app=a.b', { method: 'POST', body: app('fine') })).json.code, 'bad_name')
		assert.equal((await ask('/api/deploy/deploys', { method: 'POST', body: bundle({ 'wrangler.jsonc': '{ "name": "A.B", "main": "i.js" }', 'i.js': 'x' }) })).status, 400)
		assert.deepEqual(fake.calls, [])
		assert.deepEqual(store.state.apps, {})
	})

	test('the selector wins over the config, so a name is chosen, never guessed', async () => {
		const r = await ask('/api/deploy/apps/second/deploys', { method: 'POST', body: app('first') })
		assert.equal(r.status, 201)
		assert.equal(r.json.app, 'second')
		assert.equal(r.json.url, 'http://second.deploy.test:8088/')
		assert.deepEqual(Object.keys(store.state.apps), ['second'])
	})
})

describe('many apps in one space', () => {
	test('each app has its own address, history and current deploy, and a rollback of one leaves the other as it was', async () => {
		config.limits.maxPerHour = 50
		config.limits.maxPerHourTotal = 50
		const a1 = await deploy('ada', 'sales')
		assert.equal(a1.status, 201)
		assert.equal(a1.json.url, 'http://sales.deploy.test:8088/')
		const b1 = await deploy('ada', 'ops')
		assert.equal(b1.status, 201, 'a second app is not throttled by the first')
		assert.equal(b1.json.url, 'http://ops.deploy.test:8088/')
		later()
		await deploy('ada', 'sales', 'v2')
		later()
		await deploy('ada', 'ops', 'v2')
		later()
		await deploy('ada', 'ops', 'v3')
		const list = (await ask('/api/deploy/apps')).json
		assert.deepEqual(list.apps.map((a) => [a.name, a.url, a.deploys]), [['sales', 'http://sales.deploy.test:8088/', 2], ['ops', 'http://ops.deploy.test:8088/', 3]])
		const opsBefore = (await ask('/api/deploy/apps/ops')).json
		later()
		const back = await rollback('ada', 'sales')
		assert.equal(back.status, 200)
		assert.equal(back.json.app, 'sales')
		assert.equal(back.json.id, a1.json.id)
		assert.equal(fake.pointers.get('sales'), a1.json.id)
		assert.deepEqual((await ask('/api/deploy/apps/ops')).json, opsBefore, "the other app's content, address and history did not change")
		assert.equal(fake.pointers.get('ops'), opsBefore.current.id)
		assert.deepEqual((await ask('/api/deploy/apps/sales')).json.deploys.map((d) => d.id), [a1.json.id])
		// And the other way round: ops goes back two, one at a time, and sales stays.
		later()
		assert.equal((await rollback('ada', 'ops')).status, 200)
		later()
		assert.equal((await rollback('ada', 'ops')).status, 200)
		later()
		assert.equal((await rollback('ada', 'ops')).json.code, 'nothing_to_roll_back')
		assert.equal(fake.pointers.get('sales'), a1.json.id)
	})

	test('an app is only ever made by a deploy that worked, and only the oldest deploys beyond the kept few are let go', async () => {
		fake.failBuild = 'esbuild failed'
		assert.equal((await deploy('ada', 'first')).status, 422)
		assert.deepEqual(store.state.apps, {}, 'a failed first deploy makes no app')
		assert.ok(fake.calls.some((c) => c[0] === 'remove'), 'and leaves nothing in the bucket')
		fake.failBuild = null
		for (let i = 1; i <= 5; i++) {
			assert.equal((await deploy('ada', 'busy', `v${i}`)).status, 201)
			later()
		}
		assert.equal(store.app('busy').deploys.length, 3)
		await new Promise((r) => setImmediate(r))
		assert.deepEqual(fake.calls.filter((c) => c[0] === 'remove' && c[1] === 'busy').map((c) => c[2]).sort(), ['d_2', 'd_3'].sort().concat([]).filter((x) => x), 'the first two went')
	})

	test('a deploy that fails leaves the app serving its current one and does not count as a deploy of it', async () => {
		const ok = await deploy('ada', 'dash')
		later()
		fake.failBuild = 'esbuild failed: Expected identifier'
		const bad = await deploy('ada', 'dash', 'v2')
		assert.equal(bad.status, 422)
		assert.match(bad.json.error, /esbuild failed/)
		assert.deepEqual(store.app('dash').deploys.map((d) => d.id), [ok.json.id])
		assert.equal(fake.pointers.get('dash'), ok.json.id)
		assert.ok(auditLines().some((l) => l.result === 'failed' && l.code === 'deploy_failed' && l.app === 'dash'))
		assert.equal((await deploy('ada', 'dash', 'v3')).json.code, 'too_fast', 'a failed attempt counts against the rate')
	})

	test('a deploy that cannot be made current is taken back out, and so is its app if it was new', async () => {
		fake.failActivate = true
		assert.equal((await deploy('ada', 'dash')).status, 502)
		assert.deepEqual(store.state.apps, {})
		fake.failActivate = false
		const ok = await deploy('ada', 'other')
		later()
		fake.failActivate = true
		assert.equal((await deploy('ada', 'other', 'v2')).status, 502)
		assert.deepEqual(store.app('other').deploys.map((d) => d.id), [ok.json.id])
		later()
		fake.failActivate = false
		await deploy('ada', 'other', 'v2')
		later()
		fake.failActivate = true
		assert.equal((await rollback('ada', 'other')).status, 502)
		assert.equal(store.app('other').deploys.length, 2, 'a rollback that failed changed nothing')
	})

	test('a deploy that cannot be made current does not cost the app its oldest kept deploy', async () => {
		const ids = []
		for (const v of ['v1', 'v2', 'v3']) {
			ids.push((await deploy('ada', 'full', v)).json.id)
			later()
		}
		fake.failActivate = true
		assert.equal((await deploy('ada', 'full', 'v4')).status, 502)
		assert.deepEqual(store.app('full').deploys.map((d) => d.id), ids, 'all three are still its deploys, so a rollback has them')
		assert.ok(ids.every((id) => fake.objects.has(`full/${id}`)), 'and their objects are still in the bucket')
	})
})

describe('many spaces', () => {
	test('each space has apps of its own, sees only them, and cannot deploy to, roll back or replace another space\'s', async () => {
		const ada = await deploy('ada', 'sales')
		await deploy('ada', 'ops')
		await deploy('bob', 'hr')
		await deploy('bob', 'wiki')
		assert.deepEqual((await ask('/api/deploy/apps', { who: 'ada' })).json.apps.map((a) => a.name), ['sales', 'ops'])
		assert.deepEqual((await ask('/api/deploy/apps', { who: 'bob' })).json.apps.map((a) => a.name), ['hr', 'wiki'])
		assert.deepEqual((await ask('/api/deploy/apps', { who: 'eve' })).json.apps, [])
		later()
		for (const r of [await deploy('bob', 'sales', 'evil'), await deploy('bob', 'sales', 'evil', { named: true }), await rollback('bob', 'sales')]) {
			assert.equal(r.status, 403)
			assert.equal(r.json.code, 'app_taken')
		}
		assert.equal((await ask('/api/deploy/apps/sales', { who: 'bob' })).status, 404, 'what is not yours is not shown')
		assert.equal((await rollback('bob', 'nothing-here')).status, 404)
		assert.deepEqual(store.app('sales').deploys.map((d) => d.id), [ada.json.id])
		assert.equal(store.app('sales').owner, 'o_ada')
		assert.equal(fake.pointers.get('sales'), ada.json.id)
		assert.ok(auditLines().some((l) => l.result === 'refused' && l.code === 'app_taken' && l.username === 'bob'))
	})

	test('two spaces making the same new name at once: one gets it, the other is told, and nothing is replaced', async () => {
		let release
		fake.hold = new Promise((r) => (release = r))
		const first = deploy('ada', 'race')
		await new Promise((r) => setTimeout(r, 50))
		const second = await deploy('bob', 'race')
		assert.equal(second.status, 409)
		assert.equal(second.json.code, 'busy')
		release()
		assert.equal((await first).status, 201)
		fake.hold = null
		later()
		assert.equal((await deploy('bob', 'race', 'v2')).json.code, 'app_taken')
		assert.equal(store.app('race').owner, 'o_ada')
	})
})

describe('concurrency', () => {
	test('one deploy of an app at a time, and only so many builds at once, over all apps', async () => {
		let release
		fake.hold = new Promise((r) => (release = r))
		const a = deploy('ada', 'one')
		const b = deploy('ada', 'two')
		await new Promise((r) => setTimeout(r, 50))
		assert.equal((await deploy('ada', 'one', 'again')).json.code, 'busy', 'the same app is not changed twice at once')
		assert.equal((await rollback('ada', 'one')).json.code, 'busy', 'nor rolled back while it is built')
		const third = await deploy('bob', 'three')
		assert.equal(third.status, 503, 'the third build waits for a slot')
		assert.equal(third.json.code, 'busy_builds')
		release()
		assert.deepEqual([(await a).status, (await b).status], [201, 201])
		fake.hold = null
		assert.equal((await deploy('bob', 'three')).status, 201, 'and the slot is free again')
	})

	test('many requests at once leave a registry that is whole on disk', async () => {
		config.limits.maxBuilds = 20
		config.limits.maxAppsPerSpace = 20
		config.limits.maxApps = 20
		config.limits.maxPerHour = 50
		config.limits.maxPerHourTotal = 50
		const names = Array.from({ length: 8 }, (_, i) => `app${i}`)
		const done = await Promise.all(names.map((n, i) => deploy(['ada', 'bob', 'eve'][i % 3], n)))
		assert.deepEqual(done.map((r) => r.status), names.map(() => 201))
		const onDisk = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
		assert.deepEqual(Object.keys(onDisk.apps).sort(), names.sort())
		assert.equal(new Set(done.map((r) => r.json.id)).size, 8)
	})
})

describe('quotas', () => {
	test('an app may be deployed again only after the interval, but another app is not held up by it', async () => {
		await deploy('ada', 'one')
		assert.equal((await deploy('ada', 'one', 'v2')).json.code, 'too_fast')
		assert.equal((await deploy('ada', 'two')).status, 201)
		assert.equal((await deploy('bob', 'one', 'v2')).json.code, 'app_taken', 'and another space is judged by its own')
		later()
		assert.equal((await deploy('ada', 'one', 'v2')).status, 201)
	})

	test('a space has at most so many apps, and the broker at most so many in all; a deploy of an app it has is never refused for that', async () => {
		for (const n of ['a1', 'a2', 'a3']) assert.equal((await deploy('ada', n)).status, 201)
		const over = await deploy('ada', 'a4')
		assert.equal(over.status, 403)
		assert.equal(over.json.code, 'quota_apps')
		later()
		assert.equal((await deploy('ada', 'a1', 'v2')).status, 201)
		assert.equal((await deploy('bob', 'b1')).status, 201)
		assert.equal((await deploy('bob', 'b2')).status, 201)
		const total = await deploy('eve', 'e1')
		assert.equal(total.json.code, 'quota_apps_total')
		assert.deepEqual(Object.keys(store.state.apps).length, 5)
	})

	test('a space\'s deploys in an hour are counted over all its apps, and the whole broker\'s over all spaces', async () => {
		config.limits.maxAppsPerSpace = 20
		config.limits.maxApps = 20
		for (let i = 0; i < 6; i++) assert.equal((await deploy('ada', `x${i}`)).status, 201)
		const capped = await deploy('ada', 'x6')
		assert.equal(capped.json.code, 'too_many')
		assert.equal((await deploy('bob', 'y0')).status, 201, 'another space has its own')
		config.limits.maxPerHourTotal = 7
		assert.equal((await deploy('bob', 'y1')).json.code, 'too_many_total')
		later(3_600_000)
		assert.equal((await deploy('bob', 'y1')).status, 201)
	})

	test('what a space stores, and what the broker stores, is bounded, with the deploys kept for a rollback counted', async () => {
		config.limits.maxBytesPerSpace = 600
		config.limits.maxBytes = 900
		const big = (name) => bundle({ 'wrangler.jsonc': JSON.stringify({ name, main: 'index.js' }), 'index.js': 'x'.repeat(300) })
		assert.equal((await ask('/api/deploy/deploys', { method: 'POST', body: big('s1') })).status, 201)
		const over = await ask('/api/deploy/deploys', { method: 'POST', body: big('s2') })
		assert.equal(over.status, 413)
		assert.equal(over.json.code, 'quota_bytes')
		assert.deepEqual(Object.keys(store.state.apps), ['s1'], 'the app that did not fit is not made')
		config.limits.maxBytesPerSpace = 100_000
		assert.equal((await ask('/api/deploy/deploys', { method: 'POST', who: 'bob', body: big('s3') })).status, 201)
		assert.equal((await ask('/api/deploy/deploys', { method: 'POST', who: 'eve', body: big('s4') })).json.code, 'quota_bytes_total')
	})
})

describe('what may be sent', () => {
	test('a body past the limit is refused unread, and one that unpacks past it is refused too', async () => {
		assert.equal((await ask('/api/deploy/deploys', { method: 'POST', body: Buffer.alloc(5000, 1) })).status, 413)
		const bomb = gzipSync(Buffer.alloc(3_000_000))
		assert.ok(bomb.length < config.limits.maxBundleBytes)
		assert.equal((await ask('/api/deploy/deploys', { method: 'POST', body: bomb })).status, 413)
		assert.deepEqual(fake.calls, [])
	})

	test('paths that leave the directory, secrets, and a config that asks for more than an app can have are refused', () => {
		const limits = baseConfig().limits
		const one = (path, extra = {}) => unpack(bundle({ [path]: 'x', ...extra }), limits)
		for (const bad of ['../evil.js', 'a/../../evil.js', '/etc/passwd', 'a//b.js', './a.js', 'a\\b.js', '.env', 'sub/.env.production', '.dev.vars', '.git/config', 'node_modules/x/index.js']) {
			assert.throws(() => one(bad), (e) => e.status === 400 && e.code === 'bad_path', bad)
		}
		assert.throws(() => unpack(bundle({ 'a.js': 'x', 'A.js': 'y' }), limits), /twice/)
		const config = (text) => checkConfig(unpack(bundle({ 'wrangler.jsonc': text }), limits))
		assert.equal(config('{ "name": "ok-1", "main": "src/index.js" }').name, 'ok-1')
		const stores = config('{ "name": "ok", "main": "i.js", "kv_namespaces": [{ "binding": "KV", "id": "main" }], "d1_databases": [{ "binding": "DB", "database_name": "app" }], "vars": { "A": "b", "N": 1 } }')
		assert.deepEqual([stores.kv, stores.d1, stores.vars], [[{ binding: 'KV', namespace: 'main' }], [{ binding: 'DB', database: 'app' }], { A: 'b', N: 1 }])
		for (const text of ['{ "name": "x", "main": "../../proc/self/environ" }', '{ "name": "x", "main": "/proc/self/environ" }', '{ "name": "x", "assets": { "directory": "../.." } }', '{ "name": "Bad_Name", "main": "i.js" }', '{ "main": "i.js" }', '{ "name": "x" }', 'not json',
			'{ "name": "x", "main": "i.js", "no_bundle": true }', '{ "name": "x", "main": "i.js", "rules": [] }', '{ "name": "x", "main": "i.js", "durable_objects": { "bindings": [] } }', '{ "name": "x", "main": "i.js", "r2_buckets": [] }', '{ "name": "x", "main": "i.js", "services": [] }',
			'{ "name": "x", "main": "i.js", "triggers": { "crons": ["* * * * *"] } }', '{ "name": "x", "main": "i.js", "routes": ["a.b/*"] }', '{ "name": "x", "main": "i.js", "kv_namespaces": [{ "binding": "__KV", "id": "a" }] }', '{ "name": "x", "main": "i.js", "kv_namespaces": [{ "binding": "K", "id": "../a" }] }',
			'{ "name": "x", "main": "i.js", "kv_namespaces": [{ "binding": "K", "id": "a" }, { "binding": "K", "id": "b" }] }', '{ "name": "x", "main": "i.js", "kv_namespaces": [{ "binding": "K", "id": "a" }], "d1_databases": [{ "binding": "K" }] }', '{ "name": "x", "main": "i.js", "vars": { "__pim": "1" } }', '{ "name": "x", "main": "i.js", "vars": { "__d1_DB": "1" } }', '{ "name": "x", "main": "i.js", "d1_databases": [{ "binding": "__d1_DB" }] }', '{ "name": "x", "main": "i.js", "vars": { "o": {} } }']) {
			assert.throws(() => config(text), (e) => e.status === 400, text)
		}
		assert.throws(() => unpack(bundle({ 'a.js': 'x' }), { ...limits, maxFiles: 0 }), (e) => e.status === 413)
		assert.throws(() => checkConfig(unpack(bundle({ 'index.js': 'x' }), limits)), (e) => e.code === 'no_config')
	})

	test('jsonc keeps slashes inside strings and drops comments and trailing commas', () => {
		assert.deepEqual(parseJsonc('{ /* a */ "u": "http://x//y,}", // c\n "l": [1, 2,], }'), { u: 'http://x//y,}', l: [1, 2] })
	})
})

describe('the address, and Caddy asking whether a name is an app', () => {
	test('an app is at its name in front of the deploy domain, and with no deploy domain nothing is deployed', async () => {
		assert.equal((await deploy('ada', 'sales')).json.url, 'http://sales.deploy.test:8088/')
		config.base = baseOf('deploy.example.com')
		assert.equal((await ask('/api/deploy/apps')).json.apps[0].url, 'https://sales.deploy.example.com/')
		config.base = null
		const r = await deploy('ada', 'other')
		assert.equal(r.status, 503)
		assert.equal(r.json.code, 'no_domain')
	})

	test('/ask says yes only for the name of an app that exists, under exactly the deploy domain', async () => {
		await deploy('ada', 'sales')
		const asks = async (domain) => (await fetch(`${base}/ask?domain=${encodeURIComponent(domain)}`)).status
		assert.equal(await asks('sales.deploy.test'), 200)
		for (const no of ['nope.deploy.test', 'deploy.test', 'sales.deploy.test.evil.com', 'evil.sales.deploy.test', 'sales.other.test', '.deploy.test', 'SALES.deploy.test', '']) assert.equal(await asks(no), 404, no)
		assert.equal((await fetch(`${base}/ask`)).status, 404)
	})
})

describe('readiness', () => {
	test('until the host Worker is deployed, a deploy is turned away and says why, while listing still works', async () => {
		await start({ ready: { ready: false, code: 'starting', reason: 'The deploy broker is starting; try again in a moment' } })
		const r = await deploy('ada', 'dash')
		assert.equal(r.status, 503)
		assert.equal(r.json.code, 'starting')
		assert.deepEqual(fake.calls, [])
		assert.equal((await ask('/api/deploy/apps')).status, 200)
	})
})

describe('persistence', () => {
	test('a restarted broker has every app, owner and history it had, and keeps refusing what it refused', async () => {
		const a = await deploy('ada', 'sales')
		await deploy('bob', 'hr')
		later()
		await deploy('ada', 'sales', 'v2')
		const before = JSON.stringify(store.state.apps)
		store = openStore(dir, () => {})
		assert.equal(JSON.stringify(store.state.apps), before)
		const broker = createBroker({ config, identify: async (h) => TOKENS[h], store, artifacts: fake, cli: join(dir, 'pim-deploy.ts'), now: () => clock })
		await new Promise((r) => server.close(r))
		server = createServer((req, res) => void broker(req, res))
		await new Promise((r) => server.listen(0, '127.0.0.1', r))
		base = `http://127.0.0.1:${server.address().port}`
		assert.equal((await deploy('bob', 'sales', 'v3')).json.code, 'app_taken')
		later()
		assert.equal((await rollback('ada', 'sales')).json.id, a.json.id)
		assert.equal((await ask('/api/deploy/apps', { who: 'bob' })).json.apps.length, 1)
	})
})

describe('getting ready', () => {
	const harness = (extra = {}) => {
		const calls = []
		const ready = { ready: false, code: 'starting', reason: 'x' }
		const host = { deploy: async () => (calls.push('host'), { version: 'h1' }) }
		const audits = []
		return { calls, ready, host, audits, run: (over = {}) => boot({ store, artifacts: fake, host, config, readiness: ready, audit: (e) => audits.push(e), log: () => {}, retryMs: 20, ...extra, ...over }) }
	}

	test('it publishes the host Worker, and then takes deploys', async () => {
		const h = harness()
		await h.run().start()
		assert.deepEqual(h.calls, ['host'])
		assert.equal(h.ready.ready, true)
		assert.equal(store.state.host.version, 'h1')
	})

	test('the bucket is made to say what the registry says: a pointer that a crash left behind is set right', async () => {
		await deploy('ada', 'sales')
		later()
		const second = await deploy('ada', 'sales', 'v2')
		fake.pointers.set('sales', 'd_1')
		const h = harness()
		await h.run().start()
		assert.equal(fake.pointers.get('sales'), second.json.id)
		assert.ok(h.audits.some((a) => a.action === 'reconcile' && a.app === 'sales'))
	})

	test('storage not being up yet is tried again, not given up on', async () => {
		let fails = 2
		const h = harness({ host: { deploy: async () => { if (fails-- > 0) throw new Error('S3 is not up'); return { version: 'h1' } } } })
		const booting = h.run()
		await booting.start()
		assert.equal(h.ready.ready, false)
		await new Promise((r) => setTimeout(r, 120))
		assert.equal(h.ready.ready, true)
		booting.stop()
	})
})

describe('a single app from before there were many', () => {
	const legacy = (apps) => {
		const d = mkdtempSync(join(tmpdir(), 'legacy-'))
		const deploys = apps.map((config, i) => {
			mkdirSync(join(d, 'bundles', `d_old${i}`), { recursive: true })
			writeFileSync(join(d, 'bundles', `d_old${i}`, 'wrangler.jsonc'), JSON.stringify(config))
			writeFileSync(join(d, 'bundles', `d_old${i}`, 'index.js'), `export default { fetch() { return new Response("old ${i}") } }`)
			return { id: `d_old${i}`, version: `ov${i}`, worker: config.name, at: '2026-11-01T00:00:00.000Z', files: 2, bytes: 100, by: 'o_ada' }
		})
		writeFileSync(join(d, 'state.json'), JSON.stringify({ holder: 'o_ada', deploys, attempts: {} }))
		return openStore(d, () => {})
	}

	test('it is carried over as one named app with its owner and history, and what it kept is there to go back to', async () => {
		const s = legacy([{ name: 'hello', main: 'index.js' }, { name: 'hello', main: 'index.js', vars: { A: 'b' } }])
		assert.equal(s.state.legacy.holder, 'o_ada')
		const plan = await planLegacy(s)
		assert.equal(plan.name, 'hello')
		const a = memoryArtifacts()
		assert.equal(await migrateLegacy({ store: s, artifacts: a, plan }), 'hello')
		assert.equal(s.state.legacy, null)
		assert.equal(s.app('hello').owner, 'o_ada')
		assert.deepEqual(s.app('hello').deploys.map((d) => d.id), ['d_old0', 'd_old1'])
		assert.equal(a.pointers.get('hello'), 'd_old1')
		assert.equal(a.objects.has('hello/d_old0'), true)
		assert.equal(existsSync(s.bundlesDir), false, 'the sources it kept are not needed any more')
		const again = openStore(join(s.bundlesDir, '..'), () => {})
		assert.equal(again.app('hello').owner, 'o_ada', 'and it was saved')
	})

	test('one that kept data in celld\'s own KV or D1, or uses what a shared host cannot give, is left serving and blocks new deploys, saying why', async () => {
		for (const config of [{ name: 'hello', main: 'index.js', kv_namespaces: [{ binding: 'KV', id: 'x' }] }, { name: 'hello', main: 'index.js', durable_objects: { bindings: [] } }, { name: 'a--b', main: 'index.js' }]) {
			const s = legacy([config])
			const plan = await planLegacy(s)
			assert.ok(plan.blocked, JSON.stringify(config))
			const ready = { ready: false }
			const hostCalls = []
			const audits = []
			await boot({ store: s, artifacts: memoryArtifacts(), host: { deploy: async () => hostCalls.push(1) }, config: baseConfig(), readiness: ready, audit: (e) => audits.push(e), log: () => {} }).start()
			assert.deepEqual(hostCalls, [], 'the host Worker is not deployed over it')
			assert.equal(ready.code, 'legacy_state')
			assert.match(ready.reason, /keeps serving as it was/)
			assert.equal(s.state.legacy.holder, 'o_ada', 'and its state is as it was')
			assert.equal(audits[0].result, 'blocked')
		}
	})

	test('a restart in the middle of carrying it over leaves it whole to be carried over again', async () => {
		const s = legacy([{ name: 'hello', main: 'index.js' }])
		const plan = await planLegacy(s)
		const a = memoryArtifacts()
		a.failActivate = true
		await assert.rejects(migrateLegacy({ store: s, artifacts: a, plan }))
		assert.ok(s.state.legacy, 'the legacy state is still there')
		assert.deepEqual(s.state.apps, {})
		a.failActivate = false
		assert.equal(await migrateLegacy({ store: s, artifacts: a, plan }), 'hello')
	})
})

describe('celld, as the broker runs it', () => {
	const fake = (script) => {
		const bin = join(mkdtempSync(join(tmpdir(), 'fake-celld-')), 'celld')
		writeFileSync(bin, `#!/bin/sh\n${script}\n`)
		chmodSync(bin, 0o755)
		return bin
	}
	const celldOf = (bin, extra = {}) => createCelld({ bin, bucket: 'fleet', appsBucket: 'apps', endpoint: 'http://s3:8333', region: 'us-east-1', accessKey: 'AKIAEXAMPLE', secretKey: 'sEcReTsEcReT', timeoutMs: 5000, ...extra })

	test('it gets the bucket credentials and nothing else of the broker\'s environment, and the fleet it is told', async () => {
		process.env.PIM_INGRESS_SECRET = 'must-not-reach-celld'
		const bin = fake('[ -z "$PIM_INGRESS_SECRET" ] && [ "$AWS_ACCESS_KEY_ID" = AKIAEXAMPLE ] && echo "$@" >&2 && echo \'{"worker":"w","version":"abc","location":""}\'')
		assert.deepEqual(await celldOf(bin).deploy('/some/dir'), { worker: 'w', version: 'abc' })
		delete process.env.PIM_INGRESS_SECRET
	})

	test('objects are written, read, listed and deleted in the apps\' bucket, and a missing object is null', async () => {
		const log = join(mkdtempSync(join(tmpdir(), 'log-')), 'log')
		const bin = fake(`echo "$*" >> ${log}\ncase "$2" in get) [ "$4" = gone ] && { echo "Error: not found" >&2; exit 1; }; printf '{"id":"d_1"}' ;; list) printf 'a/d_1/manifest.json\\na/d_1/bundle.js\\n' ;; esac`)
		const celld = celldOf(bin)
		await celld.put('a/d_1/bundle.js', '/tmp/x', 'text/javascript')
		assert.equal((await celld.get('a/current.json')).toString(), '{"id":"d_1"}')
		assert.equal(await celld.get('gone'), null)
		assert.deepEqual(await celld.list('a/d_1/'), ['a/d_1/manifest.json', 'a/d_1/bundle.js'])
		await celld.delete(['a/d_1/manifest.json'])
		const said = readFileSync(log, 'utf8')
		assert.match(said, /r2 put apps a\/d_1\/bundle\.js --path \/tmp\/x --content-type text\/javascript --bucket s3:\/\/fleet --endpoint http:\/\/s3:8333/)
		assert.match(said, /r2 delete apps a\/d_1\/manifest\.json/)
	})

	test('a failure shows the tool\'s own words with the credentials taken out, and a hang is stopped', async () => {
		const bin = fake('echo "bad config, key $AWS_ACCESS_KEY_ID secret $AWS_SECRET_ACCESS_KEY" >&2; exit 1')
		await assert.rejects(celldOf(bin).deploy('/d'), (e) => e.code === 'deploy_failed' && /bad config, key \[redacted\] secret \[redacted\]/.test(e.message) && !/AKIA|sEcReT/.test(e.message))
		await assert.rejects(celldOf(bin).put('k', '/f'), (e) => e.code === 'celld_failed' && /\[redacted\]/.test(e.message) && !/AKIA|sEcReT/.test(e.message))
		const slow = fake('sleep 30')
		await assert.rejects(celldOf(slow, { timeoutMs: 200 }).deploy('/d'), (e) => /stopped after/.test(e.message))
	})
})

describe('who the Gate says a caller is', () => {
	const gate = (status, body) => gateIdentity({ gateUrl: 'http://gate', ingressSecret: SECRET }, async (url, init) => {
		assert.equal(url, 'http://gate/api/deploy-identity')
		assert.equal(init.headers.authorization, 'Bearer pimc_x', 'the caller\'s own bearer is what is asked about')
		assert.equal(init.headers['x-pim-ingress-secret'], SECRET)
		if (status === 0) throw new Error('down')
		return new Response(JSON.stringify(body), { status })
	})
	test('a 200 names the space; a revoked or unknown token, a suspended space, and an unreachable Pim each refuse', async () => {
		assert.deepEqual(await gate(200, { ownerId: 'o_1', username: 'u' })('Bearer pimc_x'), { ownerId: 'o_1', username: 'u' })
		const refusal = async (status) => gate(status, {})('Bearer pimc_x').then(() => null, (e) => e.status)
		assert.equal(await refusal(401), 401)
		assert.equal(await refusal(404), 401)
		assert.equal(await refusal(403), 403)
		assert.equal(await refusal(410), 403)
		assert.equal(await refusal(500), 502)
		assert.equal(await refusal(0), 502)
		await assert.rejects(gate(200, {})(undefined), (e) => e.status === 401)
	})
})
