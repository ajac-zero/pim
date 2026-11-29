import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, describe, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { Refusal, checkConfig, parseJsonc, unpack } from '../src/bundle.js'
import { createBroker } from '../src/broker.js'
import { createDeployer } from '../src/celld.js'
import { gateIdentity } from '../src/gate.js'
import { openStore } from '../src/store.js'

const SECRET = 'ingress-secret'
const ADA = { ownerId: 'o_ada', username: 'ada' }
const BOB = { ownerId: 'o_bob', username: 'bob' }
const TOKENS = { 'Bearer pimc_ada': ADA, 'Bearer pimc_bob': BOB }

const bundle = (files) => gzipSync(JSON.stringify({ files: Object.entries(files).map(([path, text]) => ({ path, data: Buffer.from(text).toString('base64') })) }))
const hello = (name = 'hello', body = 'v1') => bundle({ 'wrangler.jsonc': `{ // the app\n "name": "${name}", "main": "index.js", }`, 'index.js': `export default { fetch() { return new Response("${body}") } }` })

let dir, server, base, clock, store, deployed, failNext, config

const config0 = () => ({
	ingressSecret: SECRET,
	publicUrl: 'https://deploy.example.test/',
	limits: { maxBundleBytes: 4096, maxUnpackedBytes: 20_000, maxFiles: 10, minIntervalMs: 30_000, maxPerHour: 3, keep: 3 },
})

before(() => {
	dir = mkdtempSync(join(tmpdir(), 'broker-'))
})

beforeEach(async () => {
	await new Promise((r) => (server ? server.close(r) : r()))
	dir = mkdtempSync(join(tmpdir(), 'broker-'))
	clock = 1_000_000
	deployed = []
	failNext = null
	config = config0()
	store = openStore(dir, () => {})
	const identify = async (authorization) => {
		const who = TOKENS[authorization]
		if (!who) throw new Refusal(401, 'unauthorized', 'not a paired machine')
		return who
	}
	// Stands in for celld: records what it was asked to publish (the files it saw), and fails when told to.
	const deploy = async (at) => {
		if (failNext) throw new Refusal(422, 'deploy_failed', failNext)
		const files = readdirSync(at).sort()
		deployed.push({ at, files, main: readFileSync(join(at, 'index.js'), 'utf8') })
		return { worker: 'hello', version: `v${deployed.length}` }
	}
	const cli = join(dir, 'pim-deploy.ts')
	writeFileSync(cli, '// the cli\n')
	let n = 0
	const broker = createBroker({ config, identify, deploy, store, cli, now: () => clock, newId: () => `d_${++n}` })
	server = createServer((req, res) => void broker(req, res))
	await new Promise((r) => server.listen(0, '127.0.0.1', r))
	base = `http://127.0.0.1:${server.address().port}/api/deploy`
})

after(() => server?.close())

const ask = (path, { method = 'GET', token = 'pimc_ada', secret = SECRET, body } = {}) =>
	fetch(`${base}${path}`, { method, headers: { ...(secret ? { 'x-pim-ingress-secret': secret } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body }).then(async (r) => ({ status: r.status, json: await r.clone().json().catch(() => null), text: await r.text() }))
const deployAs = (token, body = hello()) => ask('/deploys', { method: 'POST', token, body })
const auditLines = () => readFileSync(join(dir, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))

describe('who may call', () => {
	test('a request that did not come through the proxy is not answered, and a caller nobody knows is refused', async () => {
		assert.equal((await ask('/deploys', { secret: null })).status, 401)
		assert.equal((await ask('/deploys', { secret: 'guess' })).status, 401)
		assert.equal((await ask('/deploys', { token: null })).status, 401)
		const stranger = await deployAs('pimc_nobody')
		assert.equal(stranger.status, 401)
		assert.deepEqual(deployed, [])
		assert.ok(auditLines().some((l) => l.result === 'refused' && l.code === 'unauthorized'), 'the refusal is audited')
	})

	test('the CLI is served to anyone the proxy sends, without a token', async () => {
		const r = await ask('/pim-deploy.ts', { token: null })
		assert.equal(r.status, 200)
		assert.equal(r.text, '// the cli\n')
	})

	test('the fleet is one space\'s: another space can neither deploy to it, roll it back, nor see what is on it', async () => {
		assert.equal((await deployAs('pimc_ada')).status, 201)
		clock += 60_000
		assert.equal((await deployAs('pimc_ada', hello('hello', 'v2'))).status, 201)
		for (const attempt of [deployAs('pimc_bob'), ask('/rollback', { method: 'POST', token: 'pimc_bob' })]) {
			const r = await attempt
			assert.equal(r.status, 403)
			assert.equal(r.json.code, 'fleet_held')
		}
		const seen = (await ask('/deploys', { token: 'pimc_bob' })).json
		assert.deepEqual({ holder: seen.holder, url: seen.url, deploys: seen.deploys }, { holder: 'another space', url: null, deploys: [] })
		assert.equal(deployed.length, 2, 'celld was run for ada only')
	})
})

describe('what may be sent', () => {
	test('a body past the limit is refused unread, and one that unpacks past it is refused too', async () => {
		const big = await ask('/deploys', { method: 'POST', body: Buffer.alloc(5000, 1) })
		assert.equal(big.status, 413)
		// Small on the wire, large unpacked: the zip bomb.
		const bomb = gzipSync(Buffer.alloc(3_000_000))
		assert.ok(bomb.length < config.limits.maxBundleBytes)
		assert.equal((await ask('/deploys', { method: 'POST', body: bomb })).status, 413)
		assert.deepEqual(deployed, [])
	})

	test('paths that leave the directory, secrets and a config that points out of it are refused', () => {
		const limits = config0().limits
		const one = (path, extra = {}) => unpack(bundle({ [path]: 'x', ...extra }), limits)
		for (const bad of ['../evil.js', 'a/../../evil.js', '/etc/passwd', 'a//b.js', './a.js', 'a\\b.js', '.env', 'sub/.env.production', '.dev.vars', '.git/config', 'node_modules/x/index.js']) {
			assert.throws(() => one(bad), (e) => e.status === 400 && e.code === 'bad_path', bad)
		}
		assert.throws(() => unpack(bundle({ 'a.js': 'x', 'A.js': 'y' }), limits), /twice/)
		const config = (text) => checkConfig(unpack(bundle({ 'wrangler.jsonc': text }), limits))
		assert.equal(config('{ "name": "ok-1", "main": "src/index.js" }'), 'ok-1')
		for (const text of ['{ "name": "x", "main": "../../proc/self/environ" }', '{ "name": "x", "main": "/proc/self/environ" }', '{ "name": "x", "assets": { "directory": "../.." } }', '{ "name": "Bad_Name", "main": "i.js" }', '{ "main": "i.js" }', '{ "name": "x" }', 'not json']) {
			assert.throws(() => config(text), (e) => e.status === 400, text)
		}
		assert.throws(() => unpack(bundle({ 'a.js': 'x' }), { ...limits, maxFiles: 0 }), (e) => e.status === 413)
		assert.throws(() => checkConfig(unpack(bundle({ 'index.js': 'x' }), limits)), (e) => e.code === 'no_config')
	})

	test('jsonc keeps slashes inside strings and drops comments and trailing commas', () => {
		assert.deepEqual(parseJsonc('{ /* a */ "u": "http://x//y,}", // c\n "l": [1, 2,], }'), { u: 'http://x//y,}', l: [1, 2] })
	})
})

describe('deploying', () => {
	test('a deploy publishes the files, answers with the address and id, and is listed', async () => {
		const r = await deployAs('pimc_ada')
		assert.equal(r.status, 201)
		assert.deepEqual({ id: r.json.id, url: r.json.url, version: r.json.version, worker: r.json.worker }, { id: 'd_1', url: 'https://deploy.example.test/', version: 'v1', worker: 'hello' })
		assert.deepEqual(deployed[0].files, ['index.js', 'wrangler.jsonc'])
		const list = (await ask('/deploys')).json
		assert.equal(list.holder, 'you')
		assert.deepEqual(list.deploys.map((d) => d.id), ['d_1'])
		const lines = auditLines().filter((l) => l.action === 'deploy')
		assert.deepEqual(lines.map((l) => [l.result, l.owner, l.deploy]), [['started', 'o_ada', 'd_1'], ['ok', 'o_ada', 'd_1']])
	})

	test('deploying again straight away is refused, a rollback counts as a deploy, and the hourly cap holds', async () => {
		assert.equal((await deployAs('pimc_ada')).status, 201)
		const again = await deployAs('pimc_ada')
		assert.equal(again.status, 429)
		assert.equal(again.json.code, 'too_fast')
		assert.equal(deployed.length, 1)
		clock += 31_000
		assert.equal((await deployAs('pimc_ada')).status, 201)
		clock += 31_000
		assert.equal((await ask('/rollback', { method: 'POST' })).status, 200)
		clock += 31_000
		const capped = await deployAs('pimc_ada')
		assert.equal(capped.json.code, 'too_many')
		clock += 3_600_000
		assert.equal((await deployAs('pimc_ada')).status, 201)
	})

	test('a deploy that fails leaves the one before it current, keeps nothing of its files, and says why', async () => {
		await deployAs('pimc_ada')
		clock += 31_000
		failNext = 'esbuild failed: Expected identifier but found "}"'
		const bad = await deployAs('pimc_ada', hello('hello', 'broken'))
		assert.equal(bad.status, 422)
		assert.match(bad.json.error, /esbuild failed/)
		const list = (await ask('/deploys')).json
		assert.deepEqual(list.deploys.map((d) => d.id), ['d_1'])
		assert.deepEqual(readdirSync(join(dir, 'bundles')), ['d_1'])
		assert.ok(auditLines().some((l) => l.result === 'failed' && l.code === 'deploy_failed'))
		// A failed attempt counts against the rate.
		assert.equal((await deployAs('pimc_ada')).status, 429)
	})

	test('only the last few deploys are kept', async () => {
		for (let i = 0; i < 5; i++) {
			if (i >= 3) {
				clock += 3_600_000
			}
			clock += 31_000
			assert.equal((await deployAs('pimc_ada', hello('hello', `v${i}`))).status, 201)
		}
		assert.deepEqual(readdirSync(join(dir, 'bundles')).sort(), ['d_3', 'd_4', 'd_5'])
	})
})

describe('rolling back', () => {
	test('publishes the earlier deploy\'s own files again and makes it current', async () => {
		await deployAs('pimc_ada', hello('hello', 'first'))
		clock += 31_000
		await deployAs('pimc_ada', hello('hello', 'second'))
		clock += 31_000
		const r = await ask('/rollback', { method: 'POST' })
		assert.equal(r.status, 200)
		assert.equal(r.json.id, 'd_1')
		assert.equal(r.json.rolledBackFrom, 'd_2')
		assert.match(deployed.at(-1).main, /first/)
		const list = (await ask('/deploys')).json
		assert.deepEqual(list.deploys.map((d) => d.id), ['d_1'])
		assert.deepEqual(readdirSync(join(dir, 'bundles')), ['d_1'])
		clock += 31_000
		const none = await ask('/rollback', { method: 'POST' })
		assert.equal(none.json.code, 'nothing_to_roll_back')
	})

	test('a rollback celld refuses leaves the current deploy as it was', async () => {
		await deployAs('pimc_ada')
		clock += 31_000
		await deployAs('pimc_ada', hello('hello', 'second'))
		clock += 31_000
		failNext = 'celld says no'
		assert.equal((await ask('/rollback', { method: 'POST' })).status, 422)
		assert.deepEqual((await ask('/deploys')).json.deploys.map((d) => d.id), ['d_2', 'd_1'])
	})
})

test('with no deploy domain there is no address to give, so nothing is deployed', async () => {
	config.publicUrl = null
	const r = await deployAs('pimc_ada')
	assert.equal(r.status, 503)
	assert.deepEqual(deployed, [])
})

describe('celld, as the broker runs it', () => {
	const fake = (script) => {
		const bin = join(mkdtempSync(join(tmpdir(), 'fake-celld-')), 'celld')
		writeFileSync(bin, `#!/bin/sh\n${script}\n`)
		chmodSync(bin, 0o755)
		return bin
	}
	const celld = (bin) => ({ bin, bucket: 'fleet', endpoint: 'http://s3:8333', region: 'us-east-1', accessKey: 'AKIAEXAMPLE', secretKey: 'sEcReTsEcReT', timeoutMs: 5000 })

	const appDir = () => {
		const dir = mkdtempSync(join(tmpdir(), 'app-'))
		writeFileSync(join(dir, 'wrangler.jsonc'), '{ "name": "w", "assets": { "directory": "public" } }')
		return dir
	}

	test('it gets the bucket credentials and nothing else of the broker\'s environment, and prints back the version', async () => {
		process.env.PIM_INGRESS_SECRET = 'must-not-reach-celld'
		const bin = fake('[ -z "$PIM_INGRESS_SECRET" ] && [ "$AWS_ACCESS_KEY_ID" = AKIAEXAMPLE ] && echo "$@" >&2 && echo \'{"worker":"w","version":"abc","location":""}\'')
		assert.deepEqual(await createDeployer(celld(bin))(appDir()), { worker: 'w', version: 'abc' })
	})

	test('a failure shows the tool\'s own words with the credentials taken out, and a hang is stopped', async () => {
		const bin = fake('echo "bad config, key $AWS_ACCESS_KEY_ID secret $AWS_SECRET_ACCESS_KEY" >&2; exit 1')
		await assert.rejects(createDeployer(celld(bin))(appDir()), (e) => e.code === 'deploy_failed' && /bad config, key \[redacted\] secret \[redacted\]/.test(e.message) && !/AKIA|sEcReT/.test(e.message))
		const slow = fake('sleep 30')
		await assert.rejects(createDeployer({ ...celld(slow), timeoutMs: 200 })(appDir()), (e) => e.code === 'deploy_failed' && /stopped after/.test(e.message))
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
