// A host installed before services/ existed runs displayd from <checkout>/displayd/src/main.js (its systemd unit) and updates it with
// <checkout>/displayd/install.sh. After a git pull to this layout both paths must still work (docs/operations.md, "Transitional paths").
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

const freePort = () =>
	new Promise((resolve) => {
		const s = createServer().listen(0, '127.0.0.1', () => {
			const { port } = s.address()
			s.close(() => resolve(port))
		})
	})

test('the old main.js path starts displayd, which answers its health check', async () => {
	const tmp = mkdtempSync(path.join(os.tmpdir(), 'displayd-old-'))
	const port = await freePort()
	const child = spawn(process.execPath, [path.join(ROOT, 'displayd', 'src', 'main.js')], {
		env: { PATH: process.env.PATH, DISPLAYD_TOKEN: 'tok', DISPLAYD_PORT: String(port), DISPLAYD_STATE_DIR: tmp, DISPLAYD_CONTEXT_DIR: tmp },
		stdio: ['ignore', 'pipe', 'pipe'],
	})
	let err = ''
	child.stderr.on('data', (c) => (err += c))
	try {
		let res
		for (let i = 0; i < 50 && !res; i++) {
			res = await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: 'Bearer tok' } }).catch(() => null)
			if (!res) await new Promise((r) => setTimeout(r, 100))
		}
		assert.ok(res, `displayd did not answer: ${err}`)
		assert.equal(res.status, 200)
		assert.match(err, /transitional path displayd\/src\/main\.js/)
	} finally {
		child.kill()
		rmSync(tmp, { recursive: true, force: true })
	}
})

test('the old install.sh path runs the installer from its new place, with its arguments', () => {
	const tmp = mkdtempSync(path.join(os.tmpdir(), 'displayd-old-'))
	try {
		mkdirSync(path.join(tmp, 'displayd'))
		mkdirSync(path.join(tmp, 'services', 'displayd'), { recursive: true })
		cpSync(path.join(ROOT, 'displayd', 'install.sh'), path.join(tmp, 'displayd', 'install.sh'))
		writeFileSync(path.join(tmp, 'services', 'displayd', 'install.sh'), '#!/bin/sh\necho "new installer: $*"\n')
		chmodSync(path.join(tmp, 'services', 'displayd', 'install.sh'), 0o755)
		const r = spawnSync('bash', [path.join(tmp, 'displayd', 'install.sh'), '--node', '/x/node'], { encoding: 'utf8' })
		assert.equal(r.status, 0, r.stderr)
		assert.equal(r.stdout.trim(), 'new installer: --node /x/node')
	} finally {
		rmSync(tmp, { recursive: true, force: true })
	}
})
