// The desktop a Wayland display opens with (`DISPLAYD_BACKEND=wayland`): labwc, a stacking compositor with real titlebar buttons, and Xfce 4.20's own
// panel, desktop and settings on top of it. This file holds what a person's home is given the first time: the configuration of labwc and of Xfce, as files.
//
// They are seeded into the home (`$XDG_CONFIG_HOME/labwc` and `$XDG_CONFIG_HOME/xfce4`, which is /workspace/.home/.config in the PimOS image) only where the
// directory does not exist, and never over what a person has changed, so the desktop is theirs to rice with Xfce's settings, its panel editor, `xfconf-query`,
// `~/.themes`, `~/.icons`, `~/.local/share/fonts` and the files in `~/.config/labwc`. `pim desktop reset` (services/computer/bin/pim-cli.ts) removes both
// directories, and the next display starts with these again.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** The terminal PimOS opens: Xfce's, attached to the session `main` of the tmux server the Web Terminal uses (`tmux -L pimos`). */
export const TERMINAL = 'xfce4-terminal -e "tmux -L pimos new-session -A -s main"'

/** The browser PimOS installs (deploy/Dockerfile.pimos). */
export const BROWSER = 'pim-chromium'

/** The directories of the home's configuration that are seeded, and that `pim desktop reset` removes. */
export const SEEDED = ['labwc', 'xfce4']

/** The default wallpaper: a dark radial gradient (Arc-Dark's colors) that swaybg scales to the output. */
const WALLPAPER = readFileSync(new URL('./wallpaper.png', import.meta.url))

const xml = (body) => `<?xml version="1.0" encoding="UTF-8"?>\n${body}\n`

// The colors are Arc-Dark's: the GTK theme the apps use, so a window's titlebar and the app in it look like one thing.
const THEMERC = `# labwc's window decorations, over the built-in theme (labwc-theme(5)): the colors of Arc-Dark. The minimize, maximize and close buttons are labwc's own.
border.width: 1
window.titlebar.padding.height: 2
window.active.border.color: #5294e2
window.inactive.border.color: #2f343f
window.active.title.bg.color: #2f343f
window.inactive.title.bg.color: #383c4a
window.active.label.text.color: #d3dae3
window.inactive.label.text.color: #7c818c
window.active.button.unpressed.image.color: #d3dae3
window.inactive.button.unpressed.image.color: #7c818c
window.button.hover.bg.corner-radius: 4
window.active.shadow.size: 40
window.inactive.shadow.size: 20
menu.items.bg.color: #383c4a
menu.items.text.color: #d3dae3
menu.items.active.bg.color: #5294e2
menu.items.active.text.color: #ffffff
menu.border.color: #2f343f
menu.title.bg.color: #2f343f
menu.title.text.color: #d3dae3
osd.bg.color: #2f343f
osd.border.color: #5294e2
osd.label.text.color: #d3dae3
snapping.overlay.region.bg.color: #5294e260
snapping.overlay.edge.bg.color: #5294e260
`

const TERMINAL_ATTRIBUTE = TERMINAL.replaceAll('"', '&quot;')

const RC_XML = xml(`<labwc_config>
  <!-- labwc-config(5). Windows have a titlebar with minimize, maximize and close buttons; drag one to the edge of the screen to snap it. -->
  <theme>
    <name></name>
    <cornerRadius>6</cornerRadius>
    <font name="DejaVu Sans" size="10" />
  </theme>
  <placement>
    <policy>center</policy>
  </placement>
  <snapping>
    <range>12</range>
    <topMaximize>yes</topMaximize>
  </snapping>
  <keyboard>
    <!-- The defaults: Alt+Tab switches windows, Alt+F4 closes one, Super+arrows snap it, Super+A maximizes it. -->
    <default />
    <keybind key="A-Return">
      <action name="Execute" command="${TERMINAL_ATTRIBUTE}" />
    </keybind>
    <keybind key="W-Return">
      <action name="Execute" command="${TERMINAL_ATTRIBUTE}" />
    </keybind>
  </keyboard>
  <mouse>
    <default />
  </mouse>
</labwc_config>`)

// labwc runs this at the start of every display. It is Xfce's own, on Wayland: settings, the panel and the desktop. xfdesktop (4.20) fills a layer of its own with
// black and takes no color or image from its settings on Wayland, and a wallpaper started before it is under that layer: so swaybg paints the wallpaper (seeded beside
// this file), once xfdesktop is on the bus, and xfdesktop's icons (a layer above) are drawn over it.
const AUTOSTART = `# Run by labwc when a display starts: Xfce 4.20's settings daemon, panel and desktop, and the wallpaper over the desktop's black.
xfsettingsd >"\${PIM_DIR:-/dev/null}/xfsettingsd.log" 2>&1 &
xfce4-panel >"\${PIM_DIR:-/dev/null}/xfce4-panel.log" 2>&1 &
xfdesktop >"\${PIM_DIR:-/dev/null}/xfdesktop.log" 2>&1 &
(
	for _ in $(seq 50); do
		dbus-send --session --print-reply --dest=org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus.NameHasOwner string:org.xfce.xfdesktop 2>/dev/null | grep -q 'boolean true' && break
		sleep 0.2
	done
	sleep 0.5
	exec swaybg -i "\${XDG_CONFIG_HOME:-\$HOME/.config}/labwc/wallpaper.png" -m fill -c '#171a21' >"\${PIM_DIR:-/dev/null}/swaybg.log" 2>&1
) &
`

const launcher = (name, comment, icon, exec) => `[Desktop Entry]
Version=1.0
Type=Application
Name=${name}
Comment=${comment}
Exec=${exec}
Icon=${icon}
Terminal=false
StartupNotify=true
`

const property = (name, type, value) => `<property name="${name}" type="${type}" value="${value}"/>`

// A top panel: the Applications menu, launchers for the terminal, the browser and the files, the windows' buttons, and the clock.
const PANEL_XML = xml(`<channel name="xfce4-panel" version="1.0">
  ${property('configver', 'int', 2)}
  <property name="panels" type="array">
    <value type="int" value="1"/>
    ${property('dark-mode', 'bool', 'true')}
    <property name="panel-1" type="empty">
      ${property('position', 'string', 'p=6;x=0;y=0')}
      ${property('length', 'uint', 100)}
      ${property('position-locked', 'bool', 'true')}
      ${property('icon-size', 'uint', 20)}
      ${property('size', 'uint', 34)}
      <property name="plugin-ids" type="array">
        <value type="int" value="1"/>
        <value type="int" value="2"/>
        <value type="int" value="3"/>
        <value type="int" value="4"/>
        <value type="int" value="5"/>
        <value type="int" value="6"/>
        <value type="int" value="7"/>
        <value type="int" value="8"/>
        <value type="int" value="9"/>
      </property>
    </property>
  </property>
  <property name="plugins" type="empty">
    <property name="plugin-1" type="string" value="applicationsmenu">
      ${property('button-title', 'string', 'Applications')}
    </property>
    <property name="plugin-2" type="string" value="separator">
      ${property('style', 'uint', 0)}
    </property>
    <property name="plugin-3" type="string" value="launcher">
      <property name="items" type="array"><value type="string" value="terminal.desktop"/></property>
    </property>
    <property name="plugin-4" type="string" value="launcher">
      <property name="items" type="array"><value type="string" value="browser.desktop"/></property>
    </property>
    <property name="plugin-5" type="string" value="launcher">
      <property name="items" type="array"><value type="string" value="files.desktop"/></property>
    </property>
    <property name="plugin-6" type="string" value="separator">
      ${property('style', 'uint', 0)}
    </property>
    <property name="plugin-7" type="string" value="tasklist">
      ${property('grouping', 'uint', 0)}
      ${property('show-labels', 'bool', 'true')}
      ${property('flat-buttons', 'bool', 'true')}
    </property>
    <property name="plugin-8" type="string" value="separator">
      ${property('expand', 'bool', 'true')}
      ${property('style', 'uint', 0)}
    </property>
    <property name="plugin-9" type="string" value="clock">
      ${property('digital-layout', 'uint', 3)}
      ${property('digital-time-format', 'string', '%a %H:%M')}
    </property>
  </property>
</channel>`)

const XSETTINGS_XML = xml(`<channel name="xsettings" version="1.0">
  <property name="Net" type="empty">
    ${property('ThemeName', 'string', 'Arc-Dark')}
    ${property('IconThemeName', 'string', 'Papirus-Dark')}
  </property>
  <property name="Gtk" type="empty">
    ${property('FontName', 'string', 'DejaVu Sans 10')}
    ${property('MonospaceFontName', 'string', 'DejaVu Sans Mono 10')}
  </property>
</channel>`)

// Xfce Terminal keeps its settings in Xfconf: a dark palette, a monospace font and no menubar.
const TERMINAL_XML = xml(`<channel name="xfce4-terminal" version="1.0">
  ${property('font-name', 'string', 'DejaVu Sans Mono 11')}
  ${property('misc-always-show-tabs', 'bool', 'false')}
  ${property('misc-menubar-default', 'bool', 'false')}
  ${property('misc-default-geometry', 'string', '100x30')}
  ${property('scrolling-bar', 'string', 'TERMINAL_SCROLLBAR_NONE')}
  ${property('color-foreground', 'string', '#d3dae3')}
  ${property('color-background', 'string', '#1e2129')}
  ${property('color-cursor', 'string', '#5294e2')}
  ${property('color-palette', 'string', '#1e2129;#cc575d;#39b252;#d4a84f;#5294e2;#a272c4;#34b5b5;#d3dae3;#505666;#e0757b;#5ccd73;#e6c068;#79adf0;#b98fd6;#58cfcf;#ffffff')}
</channel>`)

// xfsettingsd manages the outputs of every display it starts on: by default (Notify=1, AutoEnableProfiles=3) it opens xfce4-display-settings for a new output, which saves a
// profile named Default, and applies a saved profile to the outputs. On a display's only output (HEADLESS-1, with no make, model or serial) that can leave it disabled, so
// wf-recorder captured nothing and the desktop never connected. The output's size is displayd's (wlr-randr), so xfsettingsd is told to leave outputs alone, and there is
// no ActiveProfile for it to resume.
const DISPLAYS_XML = xml(`<channel name="displays" version="1.0">
  ${property('Notify', 'int', 0)}
  ${property('AutoEnableProfiles', 'int', 0)}
</channel>`)

// Xfce's preferred applications (helpers.rc): the ids are exo helpers, which deploy/Dockerfile.pimos installs for the terminal that attaches to tmux and for the browser.
const HELPERS_RC = `TerminalEmulator=pim-terminal
WebBrowser=pim-chromium
FileManager=thunar
`

/** What a home is given, by the directory of its configuration and the path in it. */
export function desktopDefaults() {
	return {
		labwc: { 'rc.xml': RC_XML, 'themerc-override': THEMERC, autostart: AUTOSTART, 'wallpaper.png': WALLPAPER },
		xfce4: {
			'helpers.rc': HELPERS_RC,
			'panel/launcher-3/terminal.desktop': launcher('Terminal', 'The terminal, attached to tmux', 'utilities-terminal', TERMINAL),
			'panel/launcher-4/browser.desktop': launcher('Browser', 'Chromium', 'web-browser', `${BROWSER} %U`),
			'panel/launcher-5/files.desktop': launcher('Files', 'The file manager', 'system-file-manager', 'thunar'),
			'xfconf/xfce-perchannel-xml/xfce4-panel.xml': PANEL_XML,
			'xfconf/xfce-perchannel-xml/xsettings.xml': XSETTINGS_XML,
			'xfconf/xfce-perchannel-xml/xfce4-terminal.xml': TERMINAL_XML,
			'xfconf/xfce-perchannel-xml/displays.xml': DISPLAYS_XML,
		},
	}
}

/**
 * Writes the defaults into `configHome` for each of the directories that is not there, and returns the names of those it wrote. A directory is built beside its
 * place and renamed into it, so two displays that start together make it once and neither sees half of it.
 */
export function seedDesktop(configHome) {
	const defaults = desktopDefaults()
	const seeded = []
	for (const name of SEEDED) {
		const target = path.join(configHome, name)
		if (existsSync(target)) continue
		const staging = `${target}.seed-${process.pid}-${Math.random().toString(36).slice(2)}`
		try {
			for (const [file, content] of Object.entries(defaults[name])) {
				mkdirSync(path.dirname(path.join(staging, file)), { recursive: true })
				writeFileSync(path.join(staging, file), content)
			}
			renameSync(staging, target)
			seeded.push(name)
		} catch {
			// Another display put it there first, or the home can't be written: the display starts with what there is.
		} finally {
			rmSync(staging, { recursive: true, force: true })
		}
	}
	return seeded
}
