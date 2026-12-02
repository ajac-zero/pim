import assert from 'node:assert/strict'
import { test } from 'node:test'
import { OUTPUT, swayConfig, WORKSPACES, waybarConfig, waylandEnv } from '../src/wayland.js'

test('sway\'s configuration has XWayland, the named workspaces, the shortcuts and floating dialogs', () => {
	const conf = swayConfig({ geometry: '1280x800' })
	const lines = conf.split('\n')
	assert.ok(lines.includes('xwayland enable'))
	assert.ok(lines.includes(`output ${OUTPUT} resolution 1280x800 position 0 0`))
	assert.equal(OUTPUT, 'HEADLESS-1')
	assert.deepEqual(WORKSPACES.slice(0, 5), ['1: Main', '2: Groves', '3: Jens', '4: Browser', '5: Apps'])
	for (const name of WORKSPACES.slice(0, 5)) assert.ok(lines.includes(`workspace "${name}" output HEADLESS-1`), name)
	// Alt+1..9 and Mod4+1..9 switch to a workspace by number, so a window's workspace keeps whatever name it was given.
	for (const mod of ['Mod1', 'Mod4']) {
		assert.ok(lines.includes(`bindsym ${mod}+1 workspace number "1: Main"`))
		assert.ok(lines.includes(`bindsym ${mod}+5 workspace number "5: Apps"`))
		assert.ok(lines.includes(`bindsym ${mod}+9 workspace number "9"`))
		assert.ok(lines.includes(`bindsym ${mod}+Shift+2 move container to workspace number "2: Groves"`))
		assert.ok(lines.includes(`bindsym ${mod}+Return exec foot tmux -L pimos new-session -A -s main`))
	}
	assert.ok(lines.includes('bindsym Mod1+Shift+q kill'))
	assert.ok(lines.includes('for_window [window_role="dialog"] floating enable'))
	assert.ok(lines.includes('for_window [window_type="menu"] floating enable'))
})

test('a terminal opens at start only where it is asked for, on the Web Terminal\'s tmux server', () => {
	assert.ok(!/^exec foot/m.test(swayConfig({ geometry: '1280x800' })))
	assert.ok(swayConfig({ geometry: '1280x800', terminal: true }).split('\n').includes('exec foot tmux -L pimos new-session -A -s main'))
})

test('waybar has buttons that open a terminal and the browser', () => {
	const bar = JSON.parse(waybarConfig())
	assert.deepEqual(bar['modules-left'], ['sway/workspaces', 'custom/terminal', 'custom/browser'])
	assert.equal(bar['custom/terminal']['on-click'], 'foot tmux -L pimos new-session -A -s main')
	assert.equal(bar['custom/browser']['on-click'], 'pim-chromium')
})

test('the bar is waybar where it is given, and sway\'s own otherwise', () => {
	assert.match(swayConfig({ geometry: '1280x800', waybar: 'waybar -c /x/waybar.json' }), /^exec_always waybar -c \/x\/waybar.json$/m)
	assert.doesNotMatch(swayConfig({ geometry: '1280x800', waybar: 'waybar' }), /^bar \{/m)
	const fallback = swayConfig({ geometry: '1280x800' })
	assert.match(fallback, /^bar \{$/m)
	assert.doesNotMatch(fallback, /waybar/)
})

test('a geometry that is not WIDTHxHEIGHT is refused, not written into a configuration sway would read as commands', () => {
	assert.throws(() => swayConfig({ geometry: '1280x800\nexec evil' }), /not WIDTHxHEIGHT/)
	assert.throws(() => swayConfig({ geometry: 'big' }), /not WIDTHxHEIGHT/)
})

test('a display\'s environment names its own runtime directory, wayland socket and sway socket', () => {
	assert.deepEqual(waylandEnv(3, '/run/pim/displays/abc'), {
		XDG_RUNTIME_DIR: '/run/pim/displays/abc/run',
		WAYLAND_DISPLAY: 'wayland-3',
		SWAYSOCK: '/run/pim/displays/abc/sway.sock',
		PIM_INPUT_SOCKET: '/run/pim/displays/abc/input.sock',
		DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/pim/displays/abc/bus',
		GTK_MODULES: 'gail:atk-bridge',
		QT_ACCESSIBILITY: '1',
		XDG_SESSION_TYPE: 'wayland',
		QT_QPA_PLATFORM: 'wayland;xcb',
		MOZ_ENABLE_WAYLAND: '1',
		_JAVA_AWT_WM_NONREPARENTING: '1',
	})
})
