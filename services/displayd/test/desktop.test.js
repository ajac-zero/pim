import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { desktopDefaults, seedDesktop, SEEDED } from '../src/desktop.js'

const home = () => mkdtempSync(path.join(tmpdir(), 'displayd-desktop-'))

test('a home with no desktop configuration is given labwc\'s and Xfce\'s, and nothing is left beside them', () => {
	const config = home()
	assert.deepEqual(seedDesktop(path.join(config, '.config')), ['labwc', 'xfce4'])
	assert.deepEqual(readdirSync(path.join(config, '.config')).sort(), ['labwc', 'xfce4'])
	const rc = readFileSync(path.join(config, '.config/labwc/rc.xml'), 'utf8')
	// The defaults keep Alt+Tab and Alt+F4 (labwc's own), and Alt+Return and Super+Return open the terminal that attaches to tmux.
	assert.match(rc, /<default \/>/)
	assert.match(rc, /<keybind key="A-Return">\s*<action name="Execute" command="xfce4-terminal -e &quot;tmux -L pimos new-session -A -s main&quot;" \/>/)
	assert.match(readFileSync(path.join(config, '.config/labwc/autostart'), 'utf8'), /^xfsettingsd .*&$/m)
	assert.match(readFileSync(path.join(config, '.config/labwc/autostart'), 'utf8'), /^xfce4-panel .*&$/m)
	assert.match(readFileSync(path.join(config, '.config/labwc/autostart'), 'utf8'), /^xfdesktop .*&$/m)
	assert.match(readFileSync(path.join(config, '.config/labwc/themerc-override'), 'utf8'), /^window\.active\.title\.bg\.color: #2f343f$/m)
	// Preferred applications: the terminal that attaches to tmux, and Chromium with its flags.
	assert.equal(readFileSync(path.join(config, '.config/xfce4/helpers.rc'), 'utf8'), 'TerminalEmulator=pim-terminal\nWebBrowser=pim-chromium\nFileManager=thunar\n')
	rmSync(config, { recursive: true, force: true })
})

test('the panel has the Applications menu, launchers for the terminal, the browser and the files, the window buttons and the clock', () => {
	const files = desktopDefaults().xfce4
	const panel = files['xfconf/xfce-perchannel-xml/xfce4-panel.xml']
	const plugins = [...panel.matchAll(/<property name="plugin-(\d+)" type="string" value="(\w+)"/g)].map((m) => [Number(m[1]), m[2]])
	assert.deepEqual(plugins.map(([, kind]) => kind), ['applicationsmenu', 'separator', 'launcher', 'launcher', 'launcher', 'separator', 'tasklist', 'separator', 'clock'])
	// Every plugin is on the panel, in order.
	assert.deepEqual([...panel.matchAll(/<value type="int" value="(\d+)"\/>/g)].map((m) => Number(m[1])).slice(1), plugins.map(([id]) => id))
	assert.match(files['panel/launcher-3/terminal.desktop'], /^Exec=xfce4-terminal -e "tmux -L pimos new-session -A -s main"$/m)
	assert.match(files['panel/launcher-4/browser.desktop'], /^Exec=pim-chromium %U$/m)
	assert.match(files['panel/launcher-5/files.desktop'], /^Exec=thunar$/m)
	assert.match(files['xfconf/xfce-perchannel-xml/xsettings.xml'], /name="ThemeName" type="string" value="Arc-Dark"/)
	// Papirus has the icons the launchers name (Adwaita 48 has them only as symbolic ones).
	assert.match(files['xfconf/xfce-perchannel-xml/xsettings.xml'], /name="IconThemeName" type="string" value="Papirus-Dark"/)
	assert.match(files['panel/launcher-3/terminal.desktop'], /^Icon=utilities-terminal$/m)
	assert.match(files['panel/launcher-4/browser.desktop'], /^Icon=web-browser$/m)
	assert.match(files['panel/launcher-5/files.desktop'], /^Icon=system-file-manager$/m)
})

test('xfsettingsd is told to leave the outputs alone: it neither opens the display dialog nor applies a profile, and there is no profile to resume', () => {
	const displays = desktopDefaults().xfce4['xfconf/xfce-perchannel-xml/displays.xml']
	assert.match(displays, /<channel name="displays" version="1.0">/)
	assert.match(displays, /name="Notify" type="int" value="0"/)
	assert.match(displays, /name="AutoEnableProfiles" type="int" value="0"/)
	assert.doesNotMatch(displays, /ActiveProfile|name="Default"/)
})

test('the wallpaper is a PNG seeded beside labwc\'s autostart, which paints it with swaybg after xfdesktop is up', () => {
	const labwc = desktopDefaults().labwc
	assert.deepEqual([...labwc['wallpaper.png'].subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
	assert.ok(labwc['wallpaper.png'].length < 64 * 1024)
	const autostart = labwc.autostart
	assert.match(autostart, /labwc\/wallpaper\.png/)
	// xfdesktop's own layer is black, and a wallpaper started before it is under it.
	assert.ok(autostart.indexOf('exec swaybg') > autostart.indexOf('xfdesktop >'))
	assert.match(autostart, /NameHasOwner string:org\.xfce\.xfdesktop/)
	assert.equal(spawnSync('sh', ['-n', '-c', autostart]).status, 0)
})

test('a directory that is there is left as the person made it, and the other is still seeded', () => {
	const config = path.join(home(), '.config')
	mkdirSync(path.join(config, 'labwc'), { recursive: true })
	writeFileSync(path.join(config, 'labwc/rc.xml'), '<labwc_config><!-- mine --></labwc_config>')
	assert.deepEqual(seedDesktop(config), ['xfce4'])
	assert.equal(readFileSync(path.join(config, 'labwc/rc.xml'), 'utf8'), '<labwc_config><!-- mine --></labwc_config>')
	assert.deepEqual(readdirSync(path.join(config, 'labwc')), ['rc.xml'])
	// Edited files survive another start; removing a directory (`pim desktop reset`) brings its defaults back.
	writeFileSync(path.join(config, 'xfce4/helpers.rc'), 'WebBrowser=firefox\n')
	assert.deepEqual(seedDesktop(config), [])
	assert.equal(readFileSync(path.join(config, 'xfce4/helpers.rc'), 'utf8'), 'WebBrowser=firefox\n')
	rmSync(path.join(config, 'xfce4'), { recursive: true })
	assert.deepEqual(seedDesktop(config), ['xfce4'])
	assert.match(readFileSync(path.join(config, 'xfce4/helpers.rc'), 'utf8'), /^WebBrowser=pim-chromium$/m)
	assert.equal(existsSync(path.join(config, 'labwc/autostart')), false)
	assert.deepEqual(SEEDED, ['labwc', 'xfce4'])
	rmSync(path.dirname(config), { recursive: true, force: true })
})
