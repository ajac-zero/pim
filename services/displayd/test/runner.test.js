import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { RealRunner, SUPERVISOR } from '../src/runner.js'
import { WAYLAND_SUPERVISOR, waylandEnv } from '../src/wayland.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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

// --- The Wayland backend ---

const stubs = (dir, busPath) => {
	const bin = path.join(dir, 'bin')
	mkdirSync(bin, { recursive: true })
	const stub = (name, body) => writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 })
	const listenUnix = (sockPath) => `${JSON.stringify(process.execPath)} -e 'require("node:net").createServer().listen(process.argv[1]); setTimeout(() => process.exit(0), 8000)' ${JSON.stringify(sockPath)}`
	stub('dbus-daemon', `exec ${listenUnix(busPath)}`)
	// sway names its sockets itself, as the real one does, and checks that its environment is the headless one.
	stub('sway', `echo "$WLR_BACKENDS $WLR_LIBINPUT_NO_DEVICES $WLR_RENDERER \${WAYLAND_DISPLAY:-unset}" >"$PIM_DIR/sway.env"; cp "$2" "$PIM_DIR/sway.conf.seen"; touch "$XDG_RUNTIME_DIR/sway-ipc.1000.4242.sock" "$XDG_RUNTIME_DIR/wayland-0" "$XDG_RUNTIME_DIR/wayland-0.lock"; exec sleep 8`)
	// swaymsg -s SOCK exec "printenv DISPLAY > file": answers as XWayland's display would.
	stub('swaymsg', `echo ":7" >"$PIM_DIR/xdisplay"`)
	stub('at-spi-bus-launcher', 'exec sleep 8')
	// The input helper is python3 running wayland-input.py: it makes its socket, and says what it was started with.
	stub('python3', `echo "$@" >"$PIM_DIR/input.args"; exec ${JSON.stringify(process.execPath)} -e 'require("node:net").createServer().listen(process.argv[1]); setTimeout(() => process.exit(0), 8000)' "$PIM_INPUT_SOCKET"`)
	return bin
}

const waylandSpec = (dir) => ({
	id: 'w1',
	display: 100,
	vncPort: 5910,
	cdpPort: 9320,
	driverPort: 3220,
	dir,
	geometry: '1024x768',
	env: waylandEnv(1, dir),
})

test('the Wayland supervisor is valid shell', () => {
	assert.equal(spawnSync('bash', ['-n', '-c', WAYLAND_SUPERVISOR]).status, 0)
})

test('a Wayland display starts sway headless with its configuration, links its sockets and is healthy', async () => {
	const root = mkdtempSync(path.join(tmpdir(), 'displayd-wl-'))
	const dir = path.join(root, 'ctx', 'w1')
	// The stub dbus-daemon listens where the display's address says.
	const bin = stubs(root, path.join(dir, 'bus'))
	const wl = new RealRunner({ root: path.join(root, 'ctx'), env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, DISPLAYD_BACKEND: 'wayland', DISPLAYD_DRIVER_BIN: '/nonexistent' } })
	assert.equal(wl.backend, 'wayland')
	assert.equal(wl.contextDir('w1'), dir)
	const spec = waylandSpec(dir)
	const { pgid } = await wl.start(spec)
	try {
		for (let i = 0; i < 100 && !existsSync(path.join(dir, 'ready')); i++) await sleep(100)
		assert.ok(existsSync(path.join(dir, 'ready')), existsSync(path.join(dir, 'supervisor.log')) ? readFileSync(path.join(dir, 'supervisor.log'), 'utf8') : 'not ready')
		assert.equal(await wl.probe(spec, pgid), true)
		// sway was started headless, on pixman, with no parent Wayland display to nest in.
		assert.equal(readFileSync(path.join(dir, 'sway.env'), 'utf8').trim(), 'headless 1 pixman unset')
		// Its sockets are where the environment says.
		assert.equal(realpathSync(spec.env.SWAYSOCK), path.join(dir, 'run', 'sway-ipc.1000.4242.sock'))
		assert.equal(realpathSync(path.join(dir, 'run', 'wayland-1')), path.join(dir, 'run', 'wayland-0'))
		// XWayland's display is found, and joins the env file for whoever sources it.
		const env = readFileSync(path.join(dir, 'env'), 'utf8')
		assert.match(env, /^export WAYLAND_DISPLAY='wayland-1'$/m)
		assert.match(env, /^export SWAYSOCK='.*\/sway.sock'$/m)
		assert.match(env, /^export DISPLAY=':7'$/m)
		// The keyboard and pointer a headless sway lacks are kept by the input helper, on the socket the environment names.
		assert.equal(readFileSync(path.join(dir, 'input.args'), 'utf8').trim(), `${fileURLToPath(new URL('../src/wayland-input.py', import.meta.url))} --socket ${spec.env.PIM_INPUT_SOCKET}`)
		assert.match(env, /^export PIM_INPUT_SOCKET='.*\/input.sock'$/m)
		assert.equal(statSync(path.join(dir, 'env')).mode & 0o777, 0o600)
		// The configuration it was started with is the one displayd wrote for this geometry.
		assert.match(readFileSync(path.join(dir, 'sway.conf.seen'), 'utf8'), /output HEADLESS-1 resolution 1024x768/)
	} finally {
		await wl.kill(pgid, spec)
		rmSync(root, { recursive: true, force: true })
	}
	assert.equal(wl.isAlive(pgid, spec), false)
})

test('a Wayland display is unhealthy until sway\'s socket is there, and the X11 probes are not asked for', async () => {
	const root = mkdtempSync(path.join(tmpdir(), 'displayd-wl-'))
	const wl = new RealRunner({ root, env: { PATH: process.env.PATH, HOME: root, DISPLAYD_BACKEND: 'wayland', DISPLAYD_DRIVER_BIN: '/nonexistent' } })
	const spec = waylandSpec(path.join(root, 'w1'))
	// Not even a supervisor: not alive.
	assert.equal(await wl.probe(spec, 999999), false)
	// Without a backend named, displays are X11.
	assert.equal(runner('/nonexistent').backend, 'x11')
	rmSync(root, { recursive: true, force: true })
})

test('waybar is configured where it is installed, and sway\'s own bar stands in where it is not', () => {
	const root = mkdtempSync(path.join(tmpdir(), 'displayd-wl-'))
	const bin = path.join(root, 'bin')
	mkdirSync(bin)
	const make = (PATH) => new RealRunner({ root: path.join(root, 'ctx'), env: { PATH, HOME: root, DISPLAYD_BACKEND: 'wayland' } })
	const dir = path.join(root, 'd')
	mkdirSync(dir)
	const spec = waylandSpec(dir)
	make(bin).writeWaylandFiles(spec)
	assert.match(readFileSync(path.join(dir, 'sway.conf'), 'utf8'), /^bar \{$/m)
	assert.equal(existsSync(path.join(dir, 'waybar.json')), false)
	writeFileSync(path.join(bin, 'waybar'), '#!/bin/sh\n', { mode: 0o755 })
	make(bin).writeWaylandFiles(spec)
	const conf = readFileSync(path.join(dir, 'sway.conf'), 'utf8')
	assert.match(conf, new RegExp(`^exec_always waybar -c "${dir}/waybar.json" -s "${dir}/waybar.css"$`, 'm'))
	assert.doesNotMatch(conf, /^bar \{$/m)
	assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'waybar.json'), 'utf8'))['modules-left'], ['custom/terminal', 'custom/browser', 'wlr/taskbar'])
	// Only the primary desktop opens with a terminal, and floats its windows.
	assert.doesNotMatch(conf, /^exec foot/m)
	assert.doesNotMatch(conf, /^for_window \[app_id=".\*"\] floating enable$/m)
	make(bin).writeWaylandFiles({ ...spec, threadId: 'primary' })
	const primaryConf = readFileSync(path.join(dir, 'sway.conf'), 'utf8')
	assert.match(primaryConf, /^exec foot tmux -L pimos new-session -A -s main$/m)
	assert.match(primaryConf, /^for_window \[app_id=".\*"\] floating enable$/m)
	rmSync(root, { recursive: true, force: true })
})
