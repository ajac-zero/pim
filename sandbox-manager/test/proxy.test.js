import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { after, before, describe, test } from 'node:test'
import { createProxy, isBlockedIp, signAllowlist, verifyAllowlist } from '../src/proxy.js'

describe('isBlockedIp', () => {
	test('blocks loopback, private, link-local, CGNAT and mapped addresses; allows public ones', () => {
		for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) assert.ok(isBlockedIp(ip), ip)
		for (const ip of ['93.184.216.34', '172.32.0.1', '172.15.0.1', '2606:4700::1']) assert.ok(!isBlockedIp(ip), ip)
	})
})

describe('egress proxy to an internal host', () => {
	test('forwards plain HTTP only to listed host:port pairs the session may reach, and refuses the rest', async () => {
		const upstream = http.createServer((req, res) => res.end(`${req.method} ${req.url} host=${req.headers.host}`))
		await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
		const up = upstream.address().port
		const p = createProxy({ adminToken: 'adm', internal: ['front:8088'], forward: (o) => http.request({ ...o, host: '127.0.0.1', port: up }) })
		await new Promise((r) => p.proxy.listen(0, '127.0.0.1', r))
		await new Promise((r) => p.admin.listen(0, '127.0.0.1', r))
		const ask = (url) => new Promise((resolve, reject) => http.request({ host: '127.0.0.1', port: p.proxy.address().port, method: 'GET', path: url, headers: { host: new URL(url).host } }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b })) }).on('error', reject).end())
		// No allowlist for this source yet.
		assert.equal((await ask('http://front:8088/a')).status, 403)
		await fetch(`http://127.0.0.1:${p.admin.address().port}/allow/127.0.0.1`, { method: 'PUT', headers: { authorization: 'Bearer adm' }, body: JSON.stringify({ hosts: ['front'] }) })
		assert.deepEqual(await ask('http://front:8088/a?b=1'), { status: 200, body: 'GET /a?b=1 host=front:8088' })
		// Another port, another host, and an unlisted name are refused as plain HTTP always was.
		for (const u of ['http://front:9999/a', 'http://other:8088/a', 'http://127.0.0.1:8088/a']) assert.equal((await ask(u)).status, 405, u)
		p.proxy.close(); p.admin.close(); upstream.close()
	})
})

describe('egress proxy', () => {
	let p, port, adminPort, echo
	const dns = { 'github.com': '93.184.216.34', 'sneaky.github.com': '10.0.0.5', 'evil.com': '93.184.216.35' }

	before(async () => {
		echo = net.createServer((s) => s.on('data', (d) => s.write(`echo:${d}`)))
		await new Promise((r) => echo.listen(0, '127.0.0.1', r))
		p = createProxy({
			adminToken: 'adm',
			lookup: async (h) => [{ address: dns[h] }],
			dial: () => net.connect(echo.address().port, '127.0.0.1'),
		})
		await new Promise((r) => p.proxy.listen(0, '127.0.0.1', r))
		await new Promise((r) => p.admin.listen(0, '127.0.0.1', r))
		port = p.proxy.address().port
		adminPort = p.admin.address().port
	})
	after(() => {
		p.proxy.close()
		p.admin.close()
		echo.close()
	})

	const admin = (method, body, token = 'adm') => fetch(`http://127.0.0.1:${adminPort}/allow/127.0.0.1`, { method, headers: { authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) })
	const connect = (target) =>
		new Promise((resolve) => {
			const req = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: target })
			req.on('connect', (res, socket) => {
				if (res.statusCode !== 200) return socket.destroy(), resolve({ status: res.statusCode, denied: res.headers['x-pim-egress'] })
				socket.write('ping')
				socket.once('data', (d) => (socket.destroy(), resolve({ status: res.statusCode, data: d.toString() })))
			})
			req.on('response', (res) => resolve({ status: res.statusCode, denied: res.headers['x-pim-egress'] }))
			req.end()
		})

	test('admin endpoint requires the token', async () => {
		assert.equal((await admin('PUT', { hosts: ['github.com'] }, 'wrong')).status, 401)
		assert.equal((await admin('PUT', { hosts: ['github.com', '*.github.com'] })).status, 200)
	})
	test('tunnels to allowlisted hosts on 443 only, and marks each refusal as the proxy\u2019s', async () => {
		assert.deepEqual(await connect('github.com:443'), { status: 200, data: 'echo:ping' })
		assert.deepEqual(await connect('github.com:22'), { status: 403, denied: 'denied' })
	})
	test('denies unlisted hosts, IP literals, localhost, and names that resolve to private addresses', async () => {
		for (const t of ['evil.com:443', '93.184.216.34:443', '127.0.0.1:443', '169.254.169.254:443', 'localhost:443', '[::1]:443', 'sneaky.github.com:443']) {
			assert.deepEqual(await connect(t), { status: 403, denied: 'denied' }, t)
		}
	})
	test('sources without an allowlist are denied, and plain HTTP is refused', async () => {
		await admin('DELETE')
		assert.deepEqual(await connect('github.com:443'), { status: 403, denied: 'denied' })
		const r = await fetch(`http://127.0.0.1:${port}/`)
		assert.equal(r.status, 405)
	})
})

describe('egress proxy with a signed allowlist', () => {
	const key = 'k'.repeat(32)
	let p, echo
	before(async () => {
		echo = net.createServer((s) => s.on('data', (d) => s.write(`echo:${d}`)))
		await new Promise((r) => echo.listen(0, '127.0.0.1', r))
		p = createProxy({ adminToken: 'adm', signingKey: key, lookup: async () => [{ address: '93.184.216.34' }], dial: () => net.connect(echo.address().port, '127.0.0.1') })
		await new Promise((r) => p.proxy.listen(0, '127.0.0.1', r))
	})
	after(() => (p.proxy.close(), echo.close()))
	const connect = (target, auth) =>
		new Promise((resolve) => {
			const req = http.request({ host: '127.0.0.1', port: p.proxy.address().port, method: 'CONNECT', path: target, headers: auth === undefined ? {} : { 'proxy-authorization': `Basic ${Buffer.from(auth).toString('base64')}` } })
			req.on('connect', (res, socket) => {
				if (res.statusCode !== 200) return socket.destroy(), resolve(res.statusCode)
				socket.write('ping')
				socket.once('data', (d) => (socket.destroy(), resolve(d.toString())))
			})
			req.end()
		})

	test('signs and verifies an allowlist, and a known token verifies the same everywhere', () => {
		const token = signAllowlist(key, 's1', ['github.com'])
		assert.deepEqual(verifyAllowlist(key, token), ['github.com'])
		// A fixed vector, also checked by packages/coding/test/workspace-opensandbox.test.ts so the two signers cannot drift apart.
		assert.equal(signAllowlist('0123456789abcdef0123456789abcdef', 'sess-1', ['github.com', '*.npmjs.org']), 'eyJzaWQiOiJzZXNzLTEiLCJob3N0cyI6WyJnaXRodWIuY29tIiwiKi5ucG1qcy5vcmciXX0.yLw7RaXtiDoqO7DxoFTRwbcK2c5FEFkbybKu72x-uBs')
	})
	test('tunnels to a host the signed token lists, and to no other', async () => {
		const auth = `pim:${signAllowlist(key, 's1', ['github.com'])}`
		assert.equal(await connect('github.com:443', auth), 'echo:ping')
		assert.equal(await connect('evil.com:443', auth), 403)
	})
	test('refuses a token with the wrong key, a tampered list, and another user name', async () => {
		const good = signAllowlist(key, 's1', ['github.com'])
		const other = signAllowlist('x'.repeat(32), 's1', ['github.com', 'evil.com'])
		const [payload] = signAllowlist(key, 's1', ['github.com', 'evil.com']).split('.')
		const forged = `${payload}.${good.split('.')[1]}`
		for (const auth of [`pim:${other}`, `pim:${forged}`, `pim:${good}x`, `root:${good}`, 'pim:', 'pim:a.b.c']) assert.equal(await connect('evil.com:443', auth), 403, auth)
		assert.equal(await connect('github.com:443', `pim:${other}`), 403)
	})
	test('challenges a request with no credentials, as git (libcurl anyauth) sends them only after a 407, and only where signed credentials are expected', async () => {
		const status = (target) => new Promise((resolve) => http.request({ host: '127.0.0.1', port: p.proxy.address().port, method: 'CONNECT', path: target }).on('connect', (res, socket) => (socket.destroy(), resolve([res.statusCode, res.headers['proxy-authenticate'], res.headers['x-pim-egress']]))).end())
		assert.deepEqual(await status('github.com:443'), [407, 'Basic realm="pim-egress"', 'denied'])
		// A proxy without a signing key (the manager's) still refuses with 403.
		const plain = createProxy({ adminToken: 'adm' })
		await new Promise((r) => plain.proxy.listen(0, '127.0.0.1', r))
		const refused = await new Promise((resolve) => http.request({ host: '127.0.0.1', port: plain.proxy.address().port, method: 'CONNECT', path: 'github.com:443' }).on('connect', (res, socket) => (socket.destroy(), resolve(res.statusCode))).end())
		plain.proxy.close()
		assert.equal(refused, 403)
	})
	test('forwards plain HTTP to the stack\u2019s own front door for a signed allowlist that names it, and challenges first', async () => {
		const upstream = http.createServer((req, res) => res.end(`${req.method} ${req.url}`))
		await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
		const gate = createProxy({ adminToken: 'adm', signingKey: key, internal: ['front.pim.internal:8088'], forward: (o) => http.request({ ...o, host: '127.0.0.1', port: upstream.address().port }) })
		await new Promise((r) => gate.proxy.listen(0, '127.0.0.1', r))
		const ask = (auth) => new Promise((resolve, reject) => http.request({ host: '127.0.0.1', port: gate.proxy.address().port, method: 'GET', path: 'http://front.pim.internal:8088/api/coding/git/x', headers: { host: 'front.pim.internal:8088', ...(auth && { 'proxy-authorization': `Basic ${Buffer.from(auth).toString('base64')}` }) } }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve([res.statusCode, b])) }).on('error', reject).end())
		assert.deepEqual((await ask()).at(0), 407)
		assert.deepEqual(await ask(`pim:${signAllowlist(key, 's1', ['front.pim.internal'])}`), [200, 'GET /api/coding/git/x'])
		assert.deepEqual((await ask(`pim:${signAllowlist(key, 's1', ['github.com'])}`)).at(0), 403)
		gate.proxy.close()
		upstream.close()
	})
	test('a proxy with no signing key accepts no signed token', async () => {
		assert.equal(verifyAllowlist('', signAllowlist('', 's', ['github.com'])), null)
	})
})
