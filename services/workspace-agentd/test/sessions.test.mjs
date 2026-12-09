import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { createAgentd } from '../server.mjs'

const TOKEN = 'session-token-456'
let server, base, tmp, sessions

before(async () => {
	tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentd-sessions-')))
	sessions = path.join(tmp, 'workspaces')
	// What the container sets for every session: shared caches, and a token no command may see.
	process.env.PNPM_STORE_DIR = '/data/cache/pnpm-store'
	process.env.AGENTD_TOKEN = 'must-not-leak'
	server = await createAgentd({ token: TOKEN, root: sessions, sessionsRoot: sessions })
	await new Promise((r) => server.listen(0, '127.0.0.1', r))
	base = `http://127.0.0.1:${server.address().port}`
})
after(() => {
	delete process.env.PNPM_STORE_DIR
	delete process.env.AGENTD_TOKEN
	server.close()
})

const api = (p, init = {}) => fetch(base + p, { ...init, headers: { authorization: `Bearer ${TOKEN}`, ...init.headers } })
const json = async (pending, status = 200) => {
	const res = await pending
	assert.equal(res.status, status, await res.clone().text())
	return res.json()
}
const create = (id) => json(api(`/sessions/${id}`, { method: 'POST' }))
const exec = (id, body) => api(`/sessions/${id}/exec`, { method: 'POST', body: JSON.stringify({ timeoutMs: 10000, ...body }) })
const run = async (id, body) => {
	const res = await exec(id, body)
	assert.equal(res.status, 200, await res.clone().text())
	const events = (await res.text()).trim().split('\n').map((l) => JSON.parse(l))
	return { out: events.filter((e) => e.type === 'stdout').map((e) => e.data).join(''), exit: events.at(-1) }
}
const put = (id, p, body) => api(`/sessions/${id}/file?path=${encodeURIComponent(p)}`, { method: 'PUT', body })
const get = (id, p) => api(`/sessions/${id}/file?path=${encodeURIComponent(p)}`)
const alive = (pid) => {
	try {
		process.kill(pid, 0)
		return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')) // zombies are dead
	} catch {
		return false
	}
}
const until = async (fn, ms = 8000) => {
	const end = Date.now() + ms
	while (Date.now() < end) {
		if (await fn()) return true
		await new Promise((r) => setTimeout(r, 50))
	}
	return false
}
// Starts a command that records its pid in the session and sleeps; resolves with the pid and the pending response.
async function sleeper(id, root, file) {
	const started = exec(id, { cmd: ['sh', '-c', `echo $$ > ${file}; exec sleep 60`], timeoutMs: 120000 })
	assert.ok(await until(async () => (await fs.readFile(path.join(root, file), 'utf8').catch(() => '')).trim() !== ''))
	return { started, pid: Number((await fs.readFile(path.join(root, file), 'utf8')).trim()) }
}

describe('sessions', () => {
	test('require the bearer token', async () => {
		for (const [m, p] of [['GET', '/sessions'], ['POST', '/sessions/a'], ['DELETE', '/sessions/a'], ['GET', '/sessions/a/status'], ['POST', '/sessions/a/exec'], ['GET', '/sessions/a/file?path=x']]) {
			assert.equal((await fetch(base + p, { method: m })).status, 401, `${m} ${p}`)
		}
	})

	test('creating is idempotent and makes the directory and its .tmp', async () => {
		const first = await create('alpha')
		assert.equal(first.sessionId, 'alpha')
		assert.equal(first.root, path.join(sessions, 'alpha'))
		assert.equal(typeof first.createdAt, 'number')
		assert.ok((await fs.stat(path.join(first.root, '.tmp'))).isDirectory())
		await fs.writeFile(path.join(first.root, 'kept.txt'), 'kept')
		assert.deepEqual(await create('alpha'), first)
		assert.equal(await fs.readFile(path.join(first.root, 'kept.txt'), 'utf8'), 'kept')
	})

	test('lists the sessions that exist and ignores other directories', async () => {
		await create('list-a')
		await create('list-b')
		await fs.mkdir(path.join(sessions, 'Not_A_Session'))
		const listed = await json(await api('/sessions'))
		const ids = listed.map((s) => s.sessionId)
		assert.ok(ids.includes('list-a') && ids.includes('list-b'))
		assert.ok(!ids.includes('Not_A_Session'))
		assert.deepEqual(Object.keys(listed[0]).sort(), ['createdAt', 'root', 'sessionId'])
	})

	test('refuses ids that are not session ids', async () => {
		for (const id of ['Upper', '-x', 'x-', 'a_b', 'a.b', 'a'.repeat(64), 'a%20b']) {
			const res = await api(`/sessions/${id}`, { method: 'POST' })
			assert.equal(res.status, 400, id)
			assert.equal((await res.json()).error, 'bad_session_id')
		}
		assert.equal((await api(`/sessions/${'a'.repeat(63)}`, { method: 'POST' })).status, 200)
		assert.equal((await api('/sessions/a', { method: 'POST' })).status, 200)
	})

	test('a session that does not exist is 404 for status, exec and files, and deleting it is fine', async () => {
		for (const res of [await api('/sessions/nope/status'), await exec('nope', { cmd: ['true'] }), await get('nope', 'x'), await put('nope', 'x', 'y'), await api('/sessions/nope/list?path=.'), await api('/sessions/nope/stat?path=.')]) {
			assert.equal(res.status, 404)
			assert.equal((await res.json()).error, 'session_not_found')
		}
		assert.deepEqual(await json(await api('/sessions/nope', { method: 'DELETE' })), { ok: true })
		assert.deepEqual(await json(await api('/sessions/nope', { method: 'DELETE' })), { ok: true })
		assert.equal(await fs.stat(path.join(sessions, 'nope')).catch(() => null), null)
	})

	test('status has the root status shape for the session', async () => {
		const { root } = await create('stat-s')
		await fs.writeFile(path.join(root, 'big'), Buffer.alloc(5000))
		const s = await json(await api('/sessions/stat-s/status'))
		for (const k of ['diskUsedBytes', 'diskFreeBytes', 'rootBytes', 'activeExecs', 'uptimeSec']) assert.equal(typeof s[k], 'number', k)
		assert.ok(s.rootBytes >= 5000)
		assert.equal(s.root, root)
		assert.equal((await json(await api('/sessions/stat-s/status?quick=1'))).rootBytes, 0)
	})

	test('files, list and stat work inside a session, and /workspace names its root', async () => {
		const { root } = await create('files-s')
		assert.equal((await put('files-s', 'a/b/one.txt', 'one')).status, 200)
		assert.equal((await put('files-s', '/workspace/two.txt', 'two')).status, 200)
		assert.equal((await put('files-s', path.join(root, 'three.txt'), 'three')).status, 200)
		assert.equal(await fs.readFile(path.join(root, 'two.txt'), 'utf8'), 'two')
		assert.equal(await (await get('files-s', '/workspace/a/b/one.txt')).text(), 'one')
		assert.equal(await (await get('files-s', 'three.txt')).text(), 'three')
		assert.equal(await (await get('files-s', path.join(root, 'two.txt'))).text(), 'two')
		const names = (await json(await api('/sessions/files-s/list?path=/workspace'))).map((e) => e.name)
		assert.deepEqual(names.filter((n) => !n.startsWith('.')).sort(), ['a', 'three.txt', 'two.txt'])
		assert.deepEqual(await json(await api('/sessions/files-s/stat?path=/workspace/a')), await json(await api('/sessions/files-s/stat?path=a')))
		assert.equal((await json(await api('/sessions/files-s/stat?path=two.txt'))).size, 3)
		assert.equal((await get('files-s', 'missing')).status, 404)
		assert.deepEqual(await json(await api('/sessions/files-s/file?path=/workspace/two.txt', { method: 'DELETE' })), { ok: true })
		assert.equal((await get('files-s', 'two.txt')).status, 404)
		assert.deepEqual(await json(await api('/sessions/files-s/file?path=a&recursive=1', { method: 'DELETE' })), { ok: true })
		assert.equal((await api('/sessions/files-s/stat?path=a')).status, 404)
		assert.equal((await api('/sessions/files-s/file?path=/workspace', { method: 'DELETE' })).status, 400)
	})

	test('rejects paths that leave the session root with path_escape', async () => {
		const { root: a } = await create('esc-a')
		const { root: b } = await create('esc-b')
		await fs.writeFile(path.join(b, 'secret.txt'), 'b-secret')
		await fs.symlink(b, path.join(a, 'to-b'))
		await fs.symlink(path.join(b, 'secret.txt'), path.join(a, 'secret-link'))
		const outside = ['/etc/passwd', '../esc-b/secret.txt', '/workspace/../esc-b/secret.txt', '/workspace/..', '..', path.join(b, 'secret.txt'), b, 'to-b/secret.txt', '/workspaceX/y', sessions, path.dirname(sessions)]
		for (const p of outside) {
			for (const res of [await get('esc-a', p), await put('esc-a', p, 'x'), await api(`/sessions/esc-a/stat?path=${encodeURIComponent(p)}`), await api(`/sessions/esc-a/file?path=${encodeURIComponent(p)}`, { method: 'DELETE' })]) {
				assert.equal(res.status, 400, p)
				assert.equal((await res.json()).error, 'path_escape', p)
			}
		}
		// A link that points out can't be read or written through; the link itself can be looked at and removed.
		assert.equal((await get('esc-a', 'secret-link')).status, 400)
		assert.equal((await put('esc-a', 'secret-link', 'x')).status, 400)
		assert.equal((await api('/sessions/esc-a/list?path=to-b')).status, 400)
		assert.equal((await json(await api('/sessions/esc-a/stat?path=secret-link'))).type, 'symlink')
		await json(await api('/sessions/esc-a/file?path=secret-link', { method: 'DELETE' }))
		assert.equal(await fs.readFile(path.join(b, 'secret.txt'), 'utf8'), 'b-secret')
		for (const cwd of ['/', '..', '/workspace/..', b, 'to-b']) {
			const res = await exec('esc-a', { cmd: ['pwd'], cwd })
			assert.equal(res.status, 400, cwd)
			assert.equal((await res.json()).error, 'path_escape', cwd)
		}
	})

	test('sessions are isolated: files are not shared', async () => {
		await create('iso-a')
		await create('iso-b')
		await put('iso-a', '/workspace/mine.txt', 'a')
		assert.equal((await get('iso-b', 'mine.txt')).status, 404)
		await put('iso-b', '/workspace/mine.txt', 'b')
		assert.equal(await (await get('iso-a', 'mine.txt')).text(), 'a')
		assert.equal(await (await get('iso-b', 'mine.txt')).text(), 'b')
	})

	test('exec runs in the session, resolving cwd as paths are, with its own home and temp directory', async () => {
		const { root } = await create('exec-s')
		await fs.mkdir(path.join(root, 'sub'))
		for (const cwd of [undefined, '.', 'sub', '/workspace/sub', path.join(root, 'sub')]) {
			const { out, exit } = await run('exec-s', { cmd: ['pwd'], ...(cwd ? { cwd } : {}) })
			assert.equal(out.trim(), cwd === undefined || cwd === '.' ? root : path.join(root, 'sub'), String(cwd))
			assert.equal(exit.code, 0)
		}
		assert.equal((await exec('exec-s', { cmd: ['pwd'], cwd: 'missing' })).status, 404)
		const { out } = await run('exec-s', { cmd: ['sh', '-c', 'echo "$HOME|$TMPDIR|$GOTMPDIR|$MISE_TRUSTED_CONFIG_PATHS|$PNPM_STORE_DIR|${AGENTD_TOKEN-unset}"'] })
		assert.equal(out.trim(), [root, `${root}/.tmp`, `${root}/.tmp`, root, '/data/cache/pnpm-store', 'unset'].join('|'))
		// A command's own environment wins over the session's defaults.
		assert.equal((await run('exec-s', { cmd: ['sh', '-c', 'echo $HOME'], env: { HOME: '/elsewhere' } })).out.trim(), '/elsewhere')
		// What a command writes through its home and temp directory is in the session.
		await run('exec-s', { cmd: ['sh', '-c', 'echo hi > "$HOME/from-home" && echo tmp > "$TMPDIR/from-tmp"'] })
		assert.equal(await (await get('exec-s', '/workspace/from-home')).text(), 'hi\n')
		assert.equal(await fs.readFile(path.join(root, '.tmp', 'from-tmp'), 'utf8'), 'tmp\n')
	})

	test("a command given no stdin gets /dev/null, not an open pipe (ripgrep with no path would search the pipe)", async () => {
		await create('stdin-s')
		const probe = ['sh', '-c', 'if [ -c /dev/stdin ]; then echo null; else echo open; fi']
		assert.equal((await run('stdin-s', { cmd: probe })).out.trim(), 'null')
		assert.equal((await run('stdin-s', { cmd: probe, stdin: '' })).out.trim(), 'open')
		assert.equal((await run('stdin-s', { cmd: ['cat'], stdin: 'hi' })).out, 'hi')
	})

	test('deleting a session kills its running commands and no one elses, and removes its files', async () => {
		const { root: a } = await create('del-a')
		const { root: b } = await create('del-b')
		const first = await sleeper('del-a', a, 'pid')
		const second = await sleeper('del-a', a, 'pid2')
		const other = await sleeper('del-b', b, 'pid')
		assert.ok(alive(first.pid) && alive(second.pid) && alive(other.pid))
		assert.ok((await json(await api('/sessions/del-a/status'))).activeExecs >= 3)
		assert.deepEqual(await json(await api('/sessions/del-a', { method: 'DELETE' })), { ok: true })
		assert.ok(await until(() => !alive(first.pid) && !alive(second.pid)), "the session's commands are killed")
		assert.ok(alive(other.pid), "another session's command is not")
		assert.equal(await fs.stat(a).catch(() => null), null)
		const ended = (await (await first.started).text()).trim().split('\n').map((l) => JSON.parse(l)).at(-1)
		assert.equal(ended.type, 'exit')
		assert.equal(ended.code, null)
		assert.equal((await api('/sessions/del-a/status')).status, 404)
		assert.equal((await json(await api('/sessions/del-b/status'))).sessionId, 'del-b')
		await api('/sessions/del-b', { method: 'DELETE' })
		assert.ok(await until(() => !alive(other.pid)))
		await other.started
	})

	test('a command a client abandons is killed, and a session can be made again after deleting', async () => {
		const { root } = await create('abandon')
		const controller = new AbortController()
		const started = fetch(`${base}/sessions/abandon/exec`, {
			method: 'POST',
			signal: controller.signal,
			headers: { authorization: `Bearer ${TOKEN}` },
			body: JSON.stringify({ cmd: ['sh', '-c', 'echo $$ > pid; exec sleep 60'], timeoutMs: 120000 }),
		}).catch(() => null)
		assert.ok(await until(async () => (await fs.readFile(path.join(root, 'pid'), 'utf8').catch(() => '')).trim() !== ''))
		const pid = Number((await fs.readFile(path.join(root, 'pid'), 'utf8')).trim())
		controller.abort()
		await started
		assert.ok(await until(() => !alive(pid)))
		await api('/sessions/abandon', { method: 'DELETE' })
		assert.equal((await create('abandon')).root, root)
		assert.equal((await get('abandon', 'pid')).status, 404)
	})

	test('the routes outside sessions work as before, and a server without a sessions root has no session routes', async () => {
		assert.equal((await json(await api('/health'))).ok, true)
		await create('root-visible')
		assert.ok((await json(await api('/list?path=.'))).some((e) => e.name === 'root-visible'))
		const plain = await createAgentd({ token: TOKEN, root: tmp })
		await new Promise((r) => plain.listen(0, '127.0.0.1', r))
		try {
			const res = await fetch(`http://127.0.0.1:${plain.address().port}/sessions`, { headers: { authorization: `Bearer ${TOKEN}` } })
			assert.equal(res.status, 404)
		} finally {
			plain.close()
		}
	})

	test('quiesce refuses active execs and background OS processes, freezes non-token writers, and safe delete enforces matching token and instanceId', async () => {
		const created = await create('quiesce-test')
		await put('quiesce-test', 'keep.txt', 'v1')

		// 1. Active foreground exec blocks quiesce with 409 session_busy.
		const fg = api('/sessions/quiesce-test/exec', {
			method: 'POST',
			body: JSON.stringify({ cmd: ['sh', '-c', 'echo ready > fg.flag; sleep 0.5'], timeoutMs: 5000 }),
		})
		assert.ok(await until(async () => (await get('quiesce-test', 'fg.flag')).status === 200))
		const busyFg = await api('/sessions/quiesce-test/quiesce', { method: 'POST' })
		assert.equal(busyFg.status, 409)
		assert.equal((await busyFg.json()).error, 'session_busy')
		await (await fg).text()

		// 2. Daemonized background process outliving its parent exec blocks quiesce via /proc scan on Linux.
		if (process.platform === 'linux') {
			const spawnBg = await api('/sessions/quiesce-test/exec', {
				method: 'POST',
				body: JSON.stringify({
					cmd: [
						'node',
						'-e',
						'const c = require("node:child_process").spawn("sh", ["-c", "echo $$ > bg.pid; sleep 0.6; echo bg > bg.txt"], { detached: true, stdio: "ignore" }); c.unref();',
					],
					timeoutMs: 5000,
				}),
			})
			assert.equal(spawnBg.status, 200)
			await spawnBg.text()
			assert.ok(await until(async () => (await get('quiesce-test', 'bg.pid')).status === 200, 2000))
			const bgPid = Number((await (await get('quiesce-test', 'bg.pid')).text()).trim())
			assert.ok(alive(bgPid), 'detached background process must be alive after parent exec exited')
			const busyBgBody = await json(api('/sessions/quiesce-test/quiesce', { method: 'POST' }), 409)
			assert.equal(busyBgBody.error, 'session_busy', JSON.stringify(busyBgBody))
			assert.ok(await until(async () => (await get('quiesce-test', 'bg.txt')).status === 200 && !alive(bgPid), 3000))
		}

		// 3. Quiesce on idle session freezes non-token writes/execs while allowing matching x-pim-quiesce-token.
		// Wait briefly for subreaper 40ms poll to exit after bgPid exited, capturing the last error body if quiesce never succeeds.
		let lastQuiesceBody = ''
		let q = null
		assert.ok(
			await until(async () => {
				const r = await api('/sessions/quiesce-test/quiesce', { method: 'POST' })
				lastQuiesceBody = `${r.status} ${await r.clone().text()}`
				if (r.status === 200) {
					q = await r.json()
					return true
				}
				return false
			}, 3000),
			`expected quiesce 200 after background exit, last response: ${lastQuiesceBody}`,
		)
		assert.ok(q.token)
		assert.equal(q.instanceId, created.instanceId)

		const blockedWrite = await put('quiesce-test', 'late.txt', 'nope')
		assert.equal(blockedWrite.status, 409)
		assert.equal((await blockedWrite.json()).error, 'session_frozen')

		const blockedExec = await api('/sessions/quiesce-test/exec', {
			method: 'POST',
			body: JSON.stringify({ cmd: ['echo', 'nope'], timeoutMs: 5000 }),
		})
		assert.equal(blockedExec.status, 409)
		assert.equal((await blockedExec.json()).error, 'session_frozen')

		const allowedExec = await api('/sessions/quiesce-test/exec', {
			method: 'POST',
			headers: { 'x-pim-quiesce-token': q.token },
			body: JSON.stringify({ cmd: ['echo', 'ok'], timeoutMs: 5000 }),
		})
		assert.equal(allowedExec.status, 200)
		await allowedExec.text()

		// 4. Safe delete refuses wrong/missing token, succeeds with matching token+instanceId, and stale instanceId can never delete a recreated session with the same id.
		const wrongDel = await api('/sessions/quiesce-test?safe=1&quiesceToken=wrong', { method: 'DELETE' })
		assert.equal(wrongDel.status, 409)
		assert.equal((await wrongDel.json()).error, 'session_not_frozen')

		const okDel = await api(`/sessions/quiesce-test?safe=1&quiesceToken=${encodeURIComponent(q.token)}&instanceId=${encodeURIComponent(q.instanceId)}`, { method: 'DELETE' })
		assert.equal(okDel.status, 200)

		const recreated = await create('quiesce-test')
		assert.notEqual(recreated.instanceId, q.instanceId)
		await put('quiesce-test', 'new-gen.txt', 'keep')
		const staleDel = await api(`/sessions/quiesce-test?safe=1&quiesceToken=${encodeURIComponent(q.token)}&instanceId=${encodeURIComponent(q.instanceId)}`, { method: 'DELETE' })
		assert.equal(staleDel.status, 409)
		assert.equal((await staleDel.json()).error, 'session_instance_mismatch')
		assert.equal(await (await get('quiesce-test', 'new-gen.txt')).text(), 'keep')
		await api('/sessions/quiesce-test', { method: 'DELETE' })
	})

	test('serializes concurrent same-id create/delete, enforces exclusive instanceId, strict unfreeze, and blocks raw delete while frozen', async () => {
		// 1. Concurrent first-creates all observe the exact same exclusive instanceId.
		const createdAll = await Promise.all([1, 2, 3, 4, 5].map(() => create('first-race')))
		const firstId = createdAll[0].instanceId
		assert.ok(firstId)
		for (const c of createdAll) assert.equal(c.instanceId, firstId)

		// 2. Strict unfreeze requires exact matching token + instanceId; raw DELETE without force=1 cannot bypass an active freeze!
		const q1 = await json(api('/sessions/first-race/quiesce', { method: 'POST' }), 200)
		assert.ok(q1.token)
		assert.equal(q1.instanceId, firstId)
		assert.equal((await api('/sessions/first-race/unfreeze', { method: 'POST' })).status, 400)
		await json(api('/sessions/first-race/unfreeze?token=wrong', { method: 'POST' }), 409)
		await json(api(`/sessions/first-race/unfreeze?token=${encodeURIComponent(q1.token)}&instanceId=wrong`, { method: 'POST' }), 409)
		const rawDelFrozen = await json(api('/sessions/first-race', { method: 'DELETE' }), 409)
		assert.equal(rawDelFrozen.error, 'session_frozen', JSON.stringify(rawDelFrozen))
		await json(api(`/sessions/first-race/unfreeze?token=${encodeURIComponent(q1.token)}&instanceId=${encodeURIComponent(q1.instanceId)}`, { method: 'POST' }), 200)
		await api('/sessions/first-race', { method: 'DELETE' })

		// 3. True concurrent same-id POST create racing a paused safe DELETE: old DELETE can never delete the recreated session!
		let releaseDelete
		let deletePaused
		const pausedPromise = new Promise((r) => (deletePaused = r))
		const resumeDelete = new Promise((r) => (releaseDelete = r))
		const raceTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentd-race-'))
		const raceSrv = await createAgentd({
			token: TOKEN,
			root: raceTmp,
			sessionsRoot: path.join(raceTmp, 'sessions'),
			_testHooks: {
				beforeSafeDeleteRm: async () => {
					deletePaused()
					await resumeDelete
				},
			},
		})
		await new Promise((r) => raceSrv.listen(0, '127.0.0.1', r))
		const raceBase = `http://127.0.0.1:${raceSrv.address().port}`
		const raceApi = (p, init = {}) => fetch(`${raceBase}${p}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, ...init.headers } })
		try {
			const s1 = await json(raceApi('/sessions/same-id', { method: 'POST' }), 200)
			const q = await json(raceApi('/sessions/same-id/quiesce', { method: 'POST' }), 200)
			assert.ok(q.token)
			assert.equal(q.instanceId, s1.instanceId)
			// Start safe DELETE (pauses right before fs.rm inside per-session lock).
			const delP = raceApi(`/sessions/same-id?safe=1&quiesceToken=${encodeURIComponent(q.token)}&instanceId=${encodeURIComponent(q.instanceId)}`, { method: 'DELETE' })
			await pausedPromise
			// Fire concurrent POST for the exact same session id while old DELETE is mid-flight!
			const recreateP = raceApi('/sessions/same-id', { method: 'POST' }).then((r) => r.json())
			await new Promise((r) => setTimeout(r, 50))
			releaseDelete()
			const [delRes, s2] = await Promise.all([delP, recreateP])
			assert.equal(delRes.status, 200)
			assert.notEqual(s2.instanceId, s1.instanceId)
			// New session must exist cleanly and accept writes!
			const putRes = await raceApi('/sessions/same-id/file?path=survived.txt', { method: 'PUT', body: 'new-instance-data' })
			assert.equal(putRes.status, 200)
			const getRes = await raceApi('/sessions/same-id/file?path=survived.txt')
			assert.equal(await getRes.text(), 'new-instance-data')
		} finally {
			await new Promise((r) => raceSrv.close(r))
			await fs.rm(raceTmp, { recursive: true, force: true })
		}
	})

	test('catches stealth background writer (env -i, cwd /, absolute session target) via subreaper and fails closed on /proc permission failure or missing tini', async () => {
		// 1. Stealth daemon with empty env, cwd='/', closed stdio, writing to absolute path inside session root.
		if (process.platform === 'linux') {
			const s = await create('stealth-bg')
			const targetAbs = path.join(s.root, 'stealth-late.txt')
			const spawnRes = await api('/sessions/stealth-bg/exec', {
				method: 'POST',
				body: JSON.stringify({
					cmd: [
						'node',
						'-e',
						`const c = require("node:child_process").spawn("/bin/sh", ["-c", "sleep 0.6; echo stealth > ${targetAbs}"], { cwd: "/", env: {}, detached: true, stdio: "ignore" }); c.unref();`,
					],
					timeoutMs: 5000,
				}),
			})
			assert.equal(spawnRes.status, 200)
			await spawnRes.text()
			// Parent exec exited cleanly; stealth daemon has cwd=/, env={}, stdio=ignore — subreaper MUST still catch it!
			const qBusy = await json(api('/sessions/stealth-bg/quiesce', { method: 'POST' }), 409)
			assert.equal(qBusy.error, 'session_busy', JSON.stringify(qBusy))
			assert.ok(await until(async () => (await get('stealth-bg', 'stealth-late.txt')).status === 200, 3000))
			assert.equal((await (await get('stealth-bg', 'stealth-late.txt')).text()).trim(), 'stealth')
			let lastStealthQuiesce = ''
			assert.ok(
				await until(async () => {
					const r = await api('/sessions/stealth-bg/quiesce', { method: 'POST' })
					lastStealthQuiesce = `${r.status} ${await r.clone().text()}`
					if (r.status === 200) {
						const q = await r.json()
						await api(`/sessions/stealth-bg/unfreeze?token=${encodeURIComponent(q.token)}&instanceId=${encodeURIComponent(q.instanceId)}`, { method: 'POST' })
						return true
					}
					return false
				}, 3000),
				`expected stealth-bg quiesce 200 after exit, last response: ${lastStealthQuiesce}`,
			)
			await api('/sessions/stealth-bg', { method: 'DELETE' })
		}

		// 2. /proc permission failure MUST fail closed with 409 quiesce_unverifiable (NEVER return 200 assuming 0 processes!).
		const permTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentd-proc-perm-'))
		const blockedProc = path.join(permTmp, 'blocked-proc')
		await fs.mkdir(blockedProc, { mode: 0o000 })
		const permSrv = await createAgentd({ token: TOKEN, root: permTmp, sessionsRoot: path.join(permTmp, 'sessions'), procRoot: blockedProc })
		await new Promise((r) => permSrv.listen(0, '127.0.0.1', r))
		const permBase = `http://127.0.0.1:${permSrv.address().port}`
		const permApi = (p, init = {}) => fetch(`${permBase}${p}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, ...init.headers } })
		try {
			await permApi('/sessions/perm-test', { method: 'POST' })
			const qFail = await permApi('/sessions/perm-test/quiesce', { method: 'POST' })
			assert.equal(qFail.status, 409)
			assert.equal((await qFail.json()).error, 'quiesce_unverifiable')
		} finally {
			await fs.chmod(blockedProc, 0o700).catch(() => {})
			await new Promise((r) => permSrv.close(r))
			await fs.rm(permTmp, { recursive: true, force: true })
		}

		// 3. Missing tini subreaper MUST fail closed with 409 quiesce_unverifiable!
		const noTiniTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentd-notini-'))
		const noTiniSrv = await createAgentd({ token: TOKEN, root: noTiniTmp, sessionsRoot: path.join(noTiniTmp, 'sessions'), tiniPath: false })
		await new Promise((r) => noTiniSrv.listen(0, '127.0.0.1', r))
		const noTiniBase = `http://127.0.0.1:${noTiniSrv.address().port}`
		const noTiniApi = (p, init = {}) => fetch(`${noTiniBase}${p}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, ...init.headers } })
		try {
			await noTiniApi('/sessions/notini-test', { method: 'POST' })
			const qFail = await noTiniApi('/sessions/notini-test/quiesce', { method: 'POST' })
			assert.equal(qFail.status, 409)
			assert.equal((await qFail.json()).error, 'quiesce_unverifiable')
		} finally {
			await new Promise((r) => noTiniSrv.close(r))
			await fs.rm(noTiniTmp, { recursive: true, force: true })
		}

		// 4. Transient /proc failure during subreaper sibling poll MUST keep tini alive (tri-state unknown != none) so stealth child containment survives recovery!
		if (process.platform === 'linux' && process.getuid?.() !== 0) {
			const transTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentd-proc-transient-'))
			const blockedProc = path.join(transTmp, 'blocked-proc')
			const procLink = path.join(transTmp, 'proc-link')
			const releaseFile = path.join(transTmp, 'release')
			await fs.mkdir(blockedProc, { mode: 0o000 })
			await fs.symlink('/proc', procLink)
			const swapLink = async (target) => {
				const tmpLink = `${procLink}.tmp.${Math.random().toString(16).slice(2)}`
				await fs.symlink(target, tmpLink)
				await fs.rename(tmpLink, procLink)
			}
			const transSrv = await createAgentd({ token: TOKEN, root: transTmp, sessionsRoot: path.join(transTmp, 'sessions'), procRoot: procLink })
			await new Promise((r) => transSrv.listen(0, '127.0.0.1', r))
			const transBase = `http://127.0.0.1:${transSrv.address().port}`
			const transApi = (p, init = {}) => fetch(`${transBase}${p}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, ...init.headers } })
			try {
				const sRes = await transApi('/sessions/trans-bg', { method: 'POST' })
				assert.equal(sRes.status, 200)
				const s = await sRes.json()
				const targetAbs = path.join(s.root, 'after-transient-proc.txt')
				const spawnRes = await transApi('/sessions/trans-bg/exec', {
					method: 'POST',
					body: JSON.stringify({
						cmd: [
							'node',
							'-e',
							`const c = require("node:child_process").spawn("/bin/sh", ["-c", "while [ ! -f '${releaseFile}' ]; do sleep 0.05; done; printf 'survived-proc-glitch\\n' > '${targetAbs}'"], { cwd: "/", env: {}, detached: true, stdio: "ignore" }); c.unref();`,
						],
						timeoutMs: 5000,
					}),
				})
				assert.equal(spawnRes.status, 200)
				await spawnRes.text()

				// Inject transient /proc EACCES spanning multiple 40ms sibling-poll ticks while stealth writer is still alive!
				await swapLink(blockedProc)
				await new Promise((r) => setTimeout(r, 250))
				// Recover /proc while stealth writer is STILL alive: tini must still be alive and holding subreaper ownership!
				await swapLink('/proc')
				await new Promise((r) => setTimeout(r, 80))

				const qBusyAfterRecovery = await transApi('/sessions/trans-bg/quiesce', { method: 'POST' })
				assert.equal(qBusyAfterRecovery.status, 409)
				assert.equal((await qBusyAfterRecovery.json()).error, 'session_busy')

				// Release stealth writer -> writes unique file and exits -> subreaper proves zero children -> quiesce now succeeds!
				await fs.writeFile(releaseFile, 'go\n')
				assert.ok(await until(async () => (await transApi('/sessions/trans-bg/file?path=after-transient-proc.txt')).status === 200, 3000))
				assert.equal((await (await transApi('/sessions/trans-bg/file?path=after-transient-proc.txt')).text()).trim(), 'survived-proc-glitch')
				let lastTransQuiesce = ''
				assert.ok(
					await until(async () => {
						const r = await transApi('/sessions/trans-bg/quiesce', { method: 'POST' })
						lastTransQuiesce = `${r.status} ${await r.clone().text()}`
						if (r.status === 200) {
							const q = await r.json()
							await transApi(`/sessions/trans-bg/unfreeze?token=${encodeURIComponent(q.token)}&instanceId=${encodeURIComponent(q.instanceId)}`, { method: 'POST' })
							return true
						}
						return false
					}, 3000),
					`expected trans-bg quiesce 200 after recovery+exit, last response: ${lastTransQuiesce}`,
				)
			} finally {
				await fs.chmod(blockedProc, 0o700).catch(() => {})
				await new Promise((r) => transSrv.close(r))
				await fs.rm(transTmp, { recursive: true, force: true })
			}
		}

		// 5. Same-UID PR_SET_DUMPABLE=0 process (unreadable /proc/<pid>/cwd with EACCES): MUST fail closed with 409 quiesce_unverifiable naming exact PID, comm, file, and EACCES!
		if (process.platform === 'linux' && process.getuid?.() !== 0 && existsSync('/usr/bin/perl')) {
			await create('dumpable-test')
			const sysPrctl = process.arch === 'arm64' ? 167 : 157
			const nonDumpable = spawn(
				'/usr/bin/perl',
				['-e', `syscall(${sysPrctl}, 4, 0, 0, 0, 0) == 0 or die $!; $|=1; print "READY\\n"; sleep 10;`],
				{ stdio: ['ignore', 'pipe', 'pipe'] },
			)
			try {
				await new Promise((resolve, reject) => {
					nonDumpable.stdout.once('data', resolve)
					nonDumpable.once('error', reject)
					nonDumpable.once('exit', (code) => reject(new Error(`perl exited early: ${code}`)))
				})
				const failBody = await json(api('/sessions/dumpable-test/quiesce', { method: 'POST' }), 409)
				assert.equal(failBody.error, 'quiesce_unverifiable', JSON.stringify(failBody))
				assert.match(failBody.message, new RegExp(`/proc/${nonDumpable.pid}/cwd`))
				assert.match(failBody.message, /state=[SRDT]/)
				assert.match(failBody.message, /EACCES/)
			} finally {
				nonDumpable.kill('SIGKILL')
				await new Promise((r) => nonDumpable.once('exit', r))
			}

			// Contrast: an already-exited zombie (`Z`) process (whose `/proc/<pid>/{environ,fd}` returns EACCES in Linux do_exit)
			// is positively proven dead via `/proc/<pid>/stat` and MUST NOT falsely fail quiesce!
			const zombieParent = spawn(
				'/usr/bin/perl',
				['-e', 'my $c = fork(); if ($c == 0) { exit 0; } $|=1; print "$c\\n"; sleep 10; waitpid($c, 0);'],
				{ stdio: ['ignore', 'pipe', 'pipe'] },
			)
			try {
				const zpid = (await new Promise((resolve, reject) => {
					zombieParent.stdout.once('data', (d) => resolve(d.toString().trim()))
					zombieParent.once('error', reject)
				}))
				await until(() => {
					try {
						const st = readFileSync(`/proc/${zpid}/stat`, 'utf8')
						return st.slice(st.lastIndexOf(')') + 2).startsWith('Z ')
					} catch {
						return false
					}
				}, 2000)
				const okQ = await json(api('/sessions/dumpable-test/quiesce', { method: 'POST' }), 200)
				await json(api(`/sessions/dumpable-test/unfreeze?token=${encodeURIComponent(okQ.token)}&instanceId=${encodeURIComponent(okQ.instanceId)}`, { method: 'POST' }), 200)
			} finally {
				zombieParent.kill('SIGKILL')
				await new Promise((r) => zombieParent.once('exit', r))
			}
			await api('/sessions/dumpable-test', { method: 'DELETE' })
		}

		// 6. Preexisting / post-restart sessions MUST fail closed with 409 quiesce_unverifiable so writers surviving an agentd restart can never be silently dropped!
		const restartTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentd-restart-'))
		const restartSessions = path.join(restartTmp, 'sessions')
		const srv1 = await createAgentd({ token: TOKEN, root: restartTmp, sessionsRoot: restartSessions })
		await new Promise((r) => srv1.listen(0, '127.0.0.1', r))
		const base1 = `http://127.0.0.1:${srv1.address().port}`
		const api1 = (p, init = {}) => fetch(`${base1}${p}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, ...init.headers } })
		let srv2
		try {
			// Create a session under agentd #1, write unique data, plus create a preexisting legacy directory without metadata.
			await json(api1('/sessions/restarted-session', { method: 'POST' }), 200)
			const w1 = await api1('/sessions/restarted-session/file?path=keep.txt', { method: 'PUT', body: 'must-survive-restart' })
			assert.equal(w1.status, 200)
			await fs.mkdir(path.join(restartSessions, 'preexisting-legacy', '.tmp'), { recursive: true })
			await fs.writeFile(path.join(restartSessions, 'preexisting-legacy', 'legacy.txt'), 'legacy-data')

			// Start agentd #2 against the same sessionsRoot (simulating restart with empty in-memory subreaper state).
			srv2 = await createAgentd({ token: TOKEN, root: restartTmp, sessionsRoot: restartSessions })
			await new Promise((r) => srv2.listen(0, '127.0.0.1', r))
			const base2 = `http://127.0.0.1:${srv2.address().port}`
			const api2 = (p, init = {}) => fetch(`${base2}${p}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, ...init.headers } })

			// Both the restarted session AND the preexisting legacy session MUST fail closed on quiesce!
			const qRestart = await json(api2('/sessions/restarted-session/quiesce', { method: 'POST' }), 409)
			assert.equal(qRestart.error, 'quiesce_unverifiable', JSON.stringify(qRestart))
			assert.match(qRestart.message, /predates current agentd process/)

			await json(api2('/sessions/preexisting-legacy', { method: 'POST' }), 200)
			const qLegacy = await json(api2('/sessions/preexisting-legacy/quiesce', { method: 'POST' }), 409)
			assert.equal(qLegacy.error, 'quiesce_unverifiable', JSON.stringify(qLegacy))

			// Files in both sessions remain untouched.
			assert.equal(await (await api2('/sessions/restarted-session/file?path=keep.txt')).text(), 'must-survive-restart')
			assert.equal(await (await api2('/sessions/preexisting-legacy/file?path=legacy.txt')).text(), 'legacy-data')
		} finally {
			if (srv2) await new Promise((r) => srv2.close(r))
			await new Promise((r) => srv1.close(r))
			await fs.rm(restartTmp, { recursive: true, force: true })
		}
	})
})
