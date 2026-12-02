// The process runner: what starts, probes and kills one display's processes. The allocator only
// sees this interface, so tests give it support/fake-runner.js.
//
//   contextDir(id)            -> the display's context directory
//   start(spec)               -> {pgid}; spawns the display's process group and returns at once
//   probe(spec, pgid)         -> whether the display is healthy: its processes are up, X is
//                                serving and the VNC and driver ports answer
//   probeDriver(spec)         -> whether the display's Cua Driver port answers
//   isAlive(pgid, spec)       -> whether pgid is still this display's process group
//   kill(pgid, spec)          -> ends the group, with SIGKILL after a grace period
//   removeContext(id)         -> deletes the context directory
//   listContexts()            -> [{id, pgid}] for every context directory on disk
//
// spec is {id, display, vncPort, cdpPort, driverPort, dir, geometry, env}.
//
// With DISPLAYD_BACKEND=wayland a display is a headless sway with XWayland instead of Xvnc and openbox (wayland.js), and
// there is no VNC port: pim-computer streams it (services/computer/wayland-media.ts). X11 stays the default.
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { PRIMARY_THREAD, waybarCommand, waybarConfig, WAYBAR_STYLE, swayConfig, WAYLAND_SUPERVISOR } from './wayland.js'

const run = promisify(execFile)
const INPUT_HELPER = fileURLToPath(new URL('./wayland-input.py', import.meta.url))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// One bash process is the group leader and the supervisor: it starts the X server, a private
// session bus, the window manager, the accessibility bus and the display's Cua Driver, when this computer has one (an MCP
// server on a loopback port that sees only this display's windows), writes `ready` when all are up, and
// exits, taking the group with it, as soon as any of them does. Nothing listens on TCP but the
// loopback VNC port; X itself is a unix socket guarded by the cookie in XAUTHORITY.
export const SUPERVISOR = String.raw`
set -u
umask 077
cd "$PIM_DIR"
trap 'trap - EXIT TERM; kill 0 2>/dev/null; exit 0' EXIT TERM INT
Xvnc ":$PIM_DISPLAY" -geometry "$PIM_GEOMETRY" -depth 24 -rfbport "$PIM_VNC_PORT" -localhost -SecurityTypes None \
	-nolisten tcp -auth "$XAUTHORITY" -AlwaysShared >"$PIM_DIR/xvnc.log" 2>&1 &
XVNC_PID=$!
for _ in $(seq 100); do [ -S "/tmp/.X11-unix/X$PIM_DISPLAY" ] && break; sleep 0.2; done
[ -S "/tmp/.X11-unix/X$PIM_DISPLAY" ] || { echo "xvnc socket did not appear" >"$PIM_DIR/supervisor.log"; exit 1; }
dbus-daemon --session --nofork --address="$DBUS_SESSION_BUS_ADDRESS" >"$PIM_DIR/dbus.log" 2>&1 &
DBUS_PID=$!
for _ in $(seq 50); do [ -S "$PIM_DIR/bus" ] && break; sleep 0.1; done
[ -S "$PIM_DIR/bus" ] || { echo "dbus socket did not appear" >"$PIM_DIR/supervisor.log"; exit 1; }
openbox >"$PIM_DIR/openbox.log" 2>&1 &
OPENBOX_PID=$!
ATSPI=$(command -v at-spi-bus-launcher || echo /usr/libexec/at-spi-bus-launcher)
"$ATSPI" --launch-immediately >"$PIM_DIR/atspi.log" 2>&1 &
ATSPI_PID=$!
DRIVER_PID=""
if [ -x "$PIM_DRIVER_BIN" ]; then
	"$PIM_DRIVER_BIN" serve --listen "127.0.0.1:$PIM_DRIVER_PORT" --token-file "$PIM_DIR/driver-token" >"$PIM_DIR/driver.log" 2>&1 &
	DRIVER_PID=$!
fi
sleep 0.5
touch "$PIM_DIR/ready"
STATUS=0
wait -n || STATUS=$?
{
	echo "child exited with status $STATUS"
	for entry in "xvnc:$XVNC_PID" "dbus:$DBUS_PID" "openbox:$OPENBOX_PID" "atspi:$ATSPI_PID" "driver:$DRIVER_PID"; do
		IFS=: read -r name pid <<< "$entry"
		[ -n "$pid" ] || continue
		if kill -0 "$pid" 2>/dev/null; then state=alive; else state=exited; fi
		echo "$name (pid $pid): $state"
	done
} >"$PIM_DIR/supervisor.log"
exit 1
`

const alive = (pid) => {
	try {
		process.kill(pid, 0)
		return true
	} catch (e) {
		return e.code === 'EPERM'
	}
}

const connects = (port) =>
	new Promise((resolve) => {
		const s = net.connect({ host: '127.0.0.1', port })
		const done = (ok) => (s.destroy(), resolve(ok))
		s.setTimeout(1000, () => done(false))
		s.once('connect', () => done(true))
		s.once('error', () => done(false))
	})

export class RealRunner {
	constructor({ root = '/run/pim/displays', env = process.env } = {}) {
		this.root = root
		this.backend = env.DISPLAYD_BACKEND === 'wayland' ? 'wayland' : 'x11'
		// A headless sway has no GPU to draw with; pixman is the software renderer.
		this.renderer = env.DISPLAYD_WLR_RENDERER || 'pixman'
		this.driverBin = env.DISPLAYD_DRIVER_BIN || '/usr/local/bin/cua-env-driver'
		this.baseEnv = { PATH: env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: env.HOME ?? '/', LANG: env.LANG ?? 'C.UTF-8' }
		mkdirSync(root, { recursive: true, mode: 0o700 })
	}

	contextDir(id) {
		return path.join(this.root, id)
	}

	// Whether a program is on the PATH the display's processes get.
	hasProgram(name) {
		return this.baseEnv.PATH.split(':').some((d) => d && existsSync(path.join(d, name)))
	}

	// The files sway is started with: its configuration, and waybar's where waybar is installed.
	writeWaylandFiles(spec) {
		const waybar = this.hasProgram('waybar')
		if (waybar) {
			writeFileSync(path.join(spec.dir, 'waybar.json'), waybarConfig(), { mode: 0o600 })
			writeFileSync(path.join(spec.dir, 'waybar.css'), WAYBAR_STYLE, { mode: 0o600 })
		}
		const primary = spec.threadId === PRIMARY_THREAD
		writeFileSync(path.join(spec.dir, 'sway.conf'), swayConfig({ geometry: spec.geometry, waybar: waybar ? waybarCommand(spec.dir) : null, terminal: primary, floating: primary }), { mode: 0o600 })
	}

	async start(spec) {
		const { dir } = spec
		rmSync(dir, { recursive: true, force: true })
		mkdirSync(path.join(dir, 'run'), { recursive: true, mode: 0o700 })
		chmodSync(dir, 0o700)
		if (this.backend === 'wayland') this.writeWaylandFiles(spec)
		else {
			await run('xauth', ['-f', spec.env.XAUTHORITY, 'add', spec.env.DISPLAY, '.', randomBytes(16).toString('hex')], { env: this.baseEnv })
			chmodSync(spec.env.XAUTHORITY, 0o600)
		}
		writeFileSync(path.join(dir, 'driver-token'), randomBytes(16).toString('hex'), { mode: 0o600 })
		// A file to source, for a person or a tool that joins the display.
		const exports = Object.entries(spec.env).map(([k, v]) => `export ${k}='${v}'`)
		writeFileSync(path.join(dir, 'env'), `${exports.join('\n')}\n`, { mode: 0o600 })
		const env = { ...this.baseEnv, ...spec.env, PIM_DIR: dir, PIM_DISPLAY: String(spec.display), PIM_VNC_PORT: String(spec.vncPort), PIM_GEOMETRY: spec.geometry, PIM_DRIVER_BIN: this.driverBin, PIM_DRIVER_PORT: String(spec.driverPort), WLR_RENDERER: this.renderer, PIM_INPUT_HELPER: INPUT_HELPER }
		// $0 names the display so isAlive can tell it from an unrelated process that reuses the pid.
		const child = spawn('bash', ['-c', this.backend === 'wayland' ? WAYLAND_SUPERVISOR : SUPERVISOR, `pim-display-${spec.id}`], { env, detached: true, stdio: 'ignore' })
		child.unref()
		await new Promise((resolve, reject) => {
			child.once('spawn', resolve)
			child.once('error', reject)
		})
		writeFileSync(path.join(dir, 'pgid'), `${child.pid}\n`, { mode: 0o600 })
		return { pgid: child.pid }
	}

	isAlive(pgid, spec) {
		try {
			return alive(pgid) && readFileSync(`/proc/${pgid}/cmdline`, 'utf8').split('\0').includes(`pim-display-${spec.id}`)
		} catch {
			return false
		}
	}

	async probe(spec, pgid) {
		if (this.backend === 'wayland') return this.isAlive(pgid, spec) && existsSync(path.join(spec.dir, 'ready')) && existsSync(spec.env.SWAYSOCK) && existsSync(spec.env.PIM_INPUT_SOCKET) && existsSync(path.join(spec.env.XDG_RUNTIME_DIR, spec.env.WAYLAND_DISPLAY)) && (await this.probeDriver(spec))
		return this.isAlive(pgid, spec) && existsSync(path.join(spec.dir, 'ready')) && existsSync(`/tmp/.X11-unix/X${spec.display}`) && (await connects(spec.vncPort)) && (await this.probeDriver(spec))
	}

	// A computer without Cua's driver (the container image: Cua's binaries are not shipped) has displays without desktop tools: the display, its VNC takeover and the agents' browser on it
	// work, and the desktop tools answer that there is no driver. The display is healthy without one.
	hasDriver() {
		return existsSync(this.driverBin)
	}

	probeDriver(spec) {
		return this.hasDriver() ? connects(spec.driverPort) : Promise.resolve(true)
	}

	async kill(pgid, spec) {
		if (!this.isAlive(pgid, spec)) return
		for (const [sig, wait] of [['SIGTERM', 3000], ['SIGKILL', 2000]]) {
			try {
				process.kill(-pgid, sig)
			} catch {}
			for (let waited = 0; waited < wait && alive(pgid); waited += 100) await sleep(100)
			if (!alive(pgid)) return
		}
	}

	removeContext(id) {
		rmSync(this.contextDir(id), { recursive: true, force: true })
	}

	listContexts() {
		return readdirSync(this.root, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => {
				let pgid = null
				try {
					pgid = Number(readFileSync(path.join(this.root, e.name, 'pgid'), 'utf8')) || null
				} catch {}
				return { id: e.name, pgid }
			})
	}
}
