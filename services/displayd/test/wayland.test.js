import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { BROWSER, TERMINAL } from '../src/desktop.js'
import { checkGeometry, OUTPUT, startupScript, WAYLAND_SUPERVISOR, waylandEnv, writeHiddenCursors } from '../src/wayland.js'

test('a display\'s environment names its own runtime directory and wayland socket, and says it is Xfce on Wayland', () => {
	assert.deepEqual(waylandEnv(3, '/run/pim/displays/abc'), {
		XDG_RUNTIME_DIR: '/run/pim/displays/abc/run',
		WAYLAND_DISPLAY: 'wayland-3',
		PIM_INPUT_SOCKET: '/run/pim/displays/abc/input.sock',
		DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/pim/displays/abc/bus',
		GTK_MODULES: 'gail:atk-bridge',
		QT_ACCESSIBILITY: '1',
		XDG_CURRENT_DESKTOP: 'XFCE',
		XDG_MENU_PREFIX: 'xfce-',
		XDG_SESSION_TYPE: 'wayland',
		QT_QPA_PLATFORM: 'wayland;xcb',
		MOZ_ENABLE_WAYLAND: '1',
		_JAVA_AWT_WM_NONREPARENTING: '1',
		XCURSOR_PATH: '/run/pim/displays/abc/cursors',
		XCURSOR_THEME: 'pim-hidden',
	})
	assert.equal(OUTPUT, 'HEADLESS-1')
})

test('the terminal and the browser are the ones the image installs: Xfce\'s terminal on the Web Terminal\'s tmux session, and pim-chromium', () => {
	assert.equal(TERMINAL, 'xfce4-terminal -e "tmux -L pimos new-session -A -s main"')
	assert.equal(BROWSER, 'pim-chromium')
})

test('only the primary display\'s startup script opens a terminal, and every one says XWayland\'s display', () => {
	const plain = startupScript()
	assert.match(plain, /^printenv DISPLAY >"\$PIM_DIR\/xdisplay"$/m)
	assert.doesNotMatch(plain, /xfce4-terminal/)
	assert.match(startupScript({ terminal: true }), new RegExp(`^exec ${TERMINAL.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&')}$`, 'm'))
	for (const script of [plain, startupScript({ terminal: true })]) assert.equal(spawnSync('sh', ['-n', '-c', script]).status, 0)
})

test('a geometry that is not WIDTHxHEIGHT is refused, not passed on to wlr-randr', () => {
	assert.equal(checkGeometry('1280x800'), '1280x800')
	assert.throws(() => checkGeometry('1280x800\nexec evil'), /not WIDTHxHEIGHT/)
	assert.throws(() => checkGeometry('--help'), /not WIDTHxHEIGHT/)
})

test('the supervisor starts labwc headless, sets the output with wlr-randr, and has no sway or waybar left in it', () => {
	assert.match(WAYLAND_SUPERVISOR, /WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1/)
	assert.match(WAYLAND_SUPERVISOR, /labwc -s "\$PIM_DIR\/startup.sh"/)
	assert.match(WAYLAND_SUPERVISOR, /wlr-randr --output "\$PIM_OUTPUT" --on --custom-mode "\$PIM_GEOMETRY@30Hz"/)
	assert.doesNotMatch(WAYLAND_SUPERVISOR, /sway|waybar/i)
})

test('the display\'s cursor theme is one transparent pixel under every name a cursor is asked for, and the only theme on its XCURSOR_PATH', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'displayd-cursors-'))
	writeHiddenCursors(dir)
	const env = waylandEnv(1, dir)
	assert.deepEqual(readdirSync(env.XCURSOR_PATH), [env.XCURSOR_THEME])
	const cursors = path.join(env.XCURSOR_PATH, env.XCURSOR_THEME, 'cursors')
	// The names toolkits ask for: CSS's (`text`, `pointer`), X11's (`left_ptr`, `xterm`) and the resize ones.
	for (const name of ['default', 'left_ptr', 'text', 'xterm', 'pointer', 'hand2', 'nwse-resize', 'bottom_right_corner', 'grabbing', 'not-allowed', 'watch']) assert.ok(readdirSync(cursors).includes(name), name)
	// Xcursor (xcursor(3)): the magic, one image chunk of 1x1 whose single pixel has alpha 0.
	const file = readFileSync(path.join(cursors, 'default'))
	assert.equal(file.toString('latin1', 0, 4), 'Xcur')
	assert.equal(file.readUInt32LE(12), 1)
	assert.deepEqual([file.readUInt32LE(28 + 16), file.readUInt32LE(28 + 20)], [1, 1])
	assert.equal(file.readUInt32LE(file.length - 4) >>> 24, 0)
	assert.equal(file.length, 28 + 36 + 4)
	assert.ok(lstatSync(path.join(cursors, 'text')).isSymbolicLink())
	rmSync(dir, { recursive: true, force: true })
})
