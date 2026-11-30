import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { RealRunner, SUPERVISOR } from '../src/runner.js'

const runner = (driver) => {
	const root = mkdtempSync(path.join(tmpdir(), 'displayd-'))
	return new RealRunner({ root, env: { PATH: process.env.PATH, HOME: root, DISPLAYD_DRIVER_BIN: driver } })
}

test('the display supervisor is valid shell, and starts the driver only where the computer has one', () => {
	assert.equal(spawnSync('bash', ['-n', '-c', SUPERVISOR]).status, 0)
	assert.match(SUPERVISOR, /if \[ -x "\$PIM_DRIVER_BIN" \]; then\n\t"\$PIM_DRIVER_BIN" serve/)
})

test('the display supervisor logs non-zero child exit diagnostics even under set -e', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'displayd-sup-'))
	const bin = path.join(dir, 'bin')
	mkdirSync(bin, { recursive: true })
	mkdirSync('/tmp/.X11-unix', { recursive: true, mode: 0o1777 })
	const display = 9000 + (process.pid % 900)
	const xSock = `/tmp/.X11-unix/X${display}`
	const dbusSock = path.join(dir, 'bus')
	const stub = (name, body) => {
		const file = path.join(bin, name)
		writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 })
		return file
	}
	const listenUnix = (sockPath) => `${JSON.stringify(process.execPath)} -e 'require("node:net").createServer().listen(process.argv[1]); setTimeout(() => process.exit(0), 5000)' ${JSON.stringify(sockPath)}`
	stub('Xvnc', `exec ${listenUnix(xSock)}`)
	stub('dbus-daemon', `exec ${listenUnix(dbusSock)}`)
	stub('openbox', 'exec sleep 5')
	stub('at-spi-bus-launcher', 'exec sleep 5')
	const driver = stub('fake-driver', 'for _ in $(seq 50); do [ -f "$PIM_DIR/ready" ] && break; sleep 0.05; done; exit 42')
	try {
		const child = spawn('bash', ['-e', '-c', SUPERVISOR, 'pim-display-test'], {
			detached: true,
			stdio: 'ignore',
			env: {
				PATH: `${bin}:${process.env.PATH}`,
				PIM_DIR: dir,
				PIM_DISPLAY: String(display),
				PIM_VNC_PORT: '5999',
				PIM_GEOMETRY: '1280x800',
				XAUTHORITY: path.join(dir, 'Xauthority'),
				DBUS_SESSION_BUS_ADDRESS: `unix:path=${dbusSock}`,
				PIM_DRIVER_BIN: driver,
				PIM_DRIVER_PORT: '3299',
			},
		})
		await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('supervisor did not exit')), 10_000)
			child.once('exit', () => {
				clearTimeout(timer)
				resolve()
			})
			child.once('error', (err) => {
				clearTimeout(timer)
				reject(err)
			})
		})
		const log = readFileSync(path.join(dir, 'supervisor.log'), 'utf8')
		assert.match(log, /child exited with status 42/)
		assert.match(log, /driver \(pid \d+\): exited/)
	} finally {
		rmSync(xSock, { force: true })
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a computer without Cua\'s driver has healthy displays: nothing is waited for on the driver\'s port', async () => {
	const none = runner('/nonexistent/cua-env-driver')
	assert.equal(none.hasDriver(), false)
	// No driver is listening on 59999, and none is wanted.
	assert.equal(await none.probeDriver({ driverPort: 59999 }), true)
})

test('where the driver is installed its port must answer', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'driver-'))
	const bin = path.join(dir, 'cua-env-driver')
	writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 })
	const have = runner(bin)
	assert.equal(have.hasDriver(), true)
	assert.equal(await have.probeDriver({ driverPort: 59999 }), false)
})
