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
	// labwc names its socket itself, as the real one does, checks that its environment is the headless one, and runs its startup script (-s) with the DISPLAY XWayland would have.
	stub('labwc', `echo "$WLR_BACKENDS $WLR_LIBINPUT_NO_DEVICES $WLR_RENDERER \${WAYLAND_DISPLAY:-unset}" >"$PIM_DIR/labwc.env"; echo "$@" >"$PIM_DIR/labwc.args"; touch "$XDG_RUNTIME_DIR/wayland-0" "$XDG_RUNTIME_DIR/wayland-0.lock"; DISPLAY=:7 sh "$2" & exec sleep 8`)
	// wlr-randr sets the output's size; the terminal the primary display opens is only noted.
	stub('wlr-randr', `echo "$@" >"$PIM_DIR/randr.args"`)
	stub('xfce4-terminal', `echo "$@" >"$PIM_DIR/terminal.args"`)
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

test('a Wayland display starts labwc headless, sets its output, links its socket and is healthy', async () => {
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
		// labwc was started headless, on pixman, with no parent Wayland display to nest in, and this display's startup script.
		assert.equal(readFileSync(path.join(dir, 'labwc.env'), 'utf8').trim(), 'headless 1 pixman unset')
		assert.equal(readFileSync(path.join(dir, 'labwc.args'), 'utf8').trim(), `-s ${dir}/startup.sh`)
		// Its socket is where the environment says.
		assert.equal(realpathSync(path.join(dir, 'run', 'wayland-1')), path.join(dir, 'run', 'wayland-0'))
		// The output is the display's geometry.
		assert.equal(readFileSync(path.join(dir, 'randr.args'), 'utf8').trim(), '--output HEADLESS-1 --on --custom-mode 1024x768@30Hz')
		// XWayland's display is found, and joins the env file for whoever sources it.
		const env = readFileSync(path.join(dir, 'env'), 'utf8')
		assert.match(env, /^export WAYLAND_DISPLAY='wayland-1'$/m)
		assert.match(env, /^export XDG_CURRENT_DESKTOP='XFCE'$/m)
		assert.doesNotMatch(env, /SWAYSOCK/)
		assert.match(env, /^export DISPLAY=':7'$/m)
		// The keyboard and pointer a headless labwc lacks are kept by the input helper, on the socket the environment names.
		assert.equal(readFileSync(path.join(dir, 'input.args'), 'utf8').trim(), `${fileURLToPath(new URL('../src/wayland-input.py', import.meta.url))} --socket ${spec.env.PIM_INPUT_SOCKET}`)
		assert.match(env, /^export PIM_INPUT_SOCKET='.*\/input.sock'$/m)
		assert.equal(statSync(path.join(dir, 'env')).mode & 0o777, 0o600)
		// An agent's display has no terminal of its own.
		assert.equal(existsSync(path.join(dir, 'terminal.args')), false)
	} finally {
		await wl.kill(pgid, spec)
		rmSync(root, { recursive: true, force: true })
	}
	assert.equal(wl.isAlive(pgid, spec), false)
})

test('a Wayland display is unhealthy until its socket is there, and the X11 probes are not asked for', async () => {
	const root = mkdtempSync(path.join(tmpdir(), 'displayd-wl-'))
	const wl = new RealRunner({ root, env: { PATH: process.env.PATH, HOME: root, DISPLAYD_BACKEND: 'wayland', DISPLAYD_DRIVER_BIN: '/nonexistent' } })
	const spec = waylandSpec(path.join(root, 'w1'))
	// Not even a supervisor: not alive.
	assert.equal(await wl.probe(spec, 999999), false)
	// Without a backend named, displays are X11.
	assert.equal(runner('/nonexistent').backend, 'x11')
	rmSync(root, { recursive: true, force: true })
})

test('the home is seeded the first time a display starts and never over what it has, and only the primary display opens a terminal', () => {
	const root = mkdtempSync(path.join(tmpdir(), 'displayd-wl-'))
	const make = (home) => new RealRunner({ root: path.join(root, 'ctx'), env: { PATH: process.env.PATH, HOME: home, DISPLAYD_BACKEND: 'wayland' } })
	const dir = path.join(root, 'd')
	mkdirSync(dir)
	const spec = waylandSpec(dir)
	const fresh = path.join(root, 'fresh')
	make(fresh).writeWaylandFiles(spec)
	assert.ok(existsSync(path.join(fresh, '.config/labwc/rc.xml')))
	assert.ok(existsSync(path.join(fresh, '.config/xfce4/helpers.rc')))
	// An agent's display opens empty; the primary one opens the terminal that attaches to tmux.
	assert.doesNotMatch(readFileSync(path.join(dir, 'startup.sh'), 'utf8'), /xfce4-terminal/)
	make(fresh).writeWaylandFiles({ ...spec, threadId: 'primary' })
	assert.match(readFileSync(path.join(dir, 'startup.sh'), 'utf8'), /^exec xfce4-terminal -e "tmux -L pimos new-session -A -s main"$/m)
	assert.equal(statSync(path.join(dir, 'startup.sh')).mode & 0o777, 0o700)
	// XDG_CONFIG_HOME is where the configuration goes where it is set.
	const elsewhere = path.join(root, 'cfg')
	new RealRunner({ root: path.join(root, 'ctx'), env: { PATH: process.env.PATH, HOME: fresh, XDG_CONFIG_HOME: elsewhere, DISPLAYD_BACKEND: 'wayland' } }).writeWaylandFiles(spec)
	assert.ok(existsSync(path.join(elsewhere, 'labwc/rc.xml')))
	// What a person edited stays.
	writeFileSync(path.join(fresh, '.config/labwc/autostart'), 'my-panel &\n')
	make(fresh).writeWaylandFiles(spec)
	assert.equal(readFileSync(path.join(fresh, '.config/labwc/autostart'), 'utf8'), 'my-panel &\n')
	// A geometry that isn't WIDTHxHEIGHT never reaches the supervisor's command line.
	assert.throws(() => make(fresh).writeWaylandFiles({ ...spec, geometry: '1x1 --evil' }), /not WIDTHxHEIGHT/)
	rmSync(root, { recursive: true, force: true })
})
