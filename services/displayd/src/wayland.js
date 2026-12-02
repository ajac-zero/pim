// The Wayland backend (`DISPLAYD_BACKEND=wayland`): a display is a headless `sway` instead of `Xvnc` and `openbox`.
// This file holds what is specific to it: the environment a display's clients get, the supervisor script, and the
// files sway and waybar are started with. runner.js and allocator.js choose between it and the X11 backend.
//
// Nothing here listens on TCP. The desktop is streamed by pim-computer (services/computer/wayland-media.ts), which
// captures the output with `wf-recorder` and injects input with `wtype` and `swaymsg`, in the environment below.

/** The output a headless sway creates first; the display's geometry is its resolution. */
export const OUTPUT = 'HEADLESS-1'

/** The named workspaces: the agents' places on the desktop, switched to with Alt+1..9 or Mod4+1..9. */
export const WORKSPACES = ['1: Main', '2: Groves', '3: Jens', '4: Browser', '5: Apps', '6', '7', '8', '9']

/** The environment the clients of one Wayland display get, in its context directory `dir`. */
export function waylandEnv(slot, dir) {
	return {
		XDG_RUNTIME_DIR: `${dir}/run`,
		WAYLAND_DISPLAY: `wayland-${slot}`,
		// sway names its own socket after its pid; the supervisor links it here.
		SWAYSOCK: `${dir}/sway.sock`,
		// What types and presses keys for pim-computer's stream and the desktop driver (wayland-input.py).
		PIM_INPUT_SOCKET: `${dir}/input.sock`,
		DBUS_SESSION_BUS_ADDRESS: `unix:path=${dir}/bus`,
		GTK_MODULES: 'gail:atk-bridge',
		QT_ACCESSIBILITY: '1',
		XDG_SESSION_TYPE: 'wayland',
		QT_QPA_PLATFORM: 'wayland;xcb',
		MOZ_ENABLE_WAYLAND: '1',
		// Java's toolkits assume a reparenting window manager.
		_JAVA_AWT_WM_NONREPARENTING: '1',
	}
}

/** The terminal PimOS opens: foot, attached to the session `main` of the tmux server the Web Terminal uses (`tmux -L pimos`). */
const TERMINAL = 'foot tmux -L pimos new-session -A -s main'

/** The browser PimOS installs (deploy/Dockerfile.pimos). */
const BROWSER = 'pim-chromium'

/** The thread whose display is the person's own desktop; it opens with a terminal, where an agent's display opens empty. */
export const PRIMARY_THREAD = 'primary'

/**
 * What makes sway a floating desktop: windows open floating, drag by their titlebar and resize by their edges (Alt and a drag
 * does either from anywhere in the window, `floating_modifier` above), the familiar Alt+Tab and Alt+F4 work, and the colors are
 * a dark slate. The rules for foot and chromium come after the general ones, since the last matching rule's size is the one that stays.
 */
const FLOATING_DESKTOP = [
	'# The desktop is floating and mouse-driven.',
	'default_floating_border normal 3',
	'titlebar_padding 10 6',
	'font pango:Inter 10',
	'output * bg #141821 solid_color',
	'#                       border   background text     indicator child_border',
	'client.focused          #5b6b8c  #2b3345   #ffffff  #5b6b8c   #5b6b8c',
	'client.focused_inactive #2a3040  #1c212d   #8b93a7  #2a3040   #2a3040',
	'client.unfocused        #2a3040  #1c212d   #6b7386  #2a3040   #2a3040',
	'for_window [app_id=".*"] floating enable',
	'for_window [class=".*"] floating enable',
	'for_window [app_id="foot"] resize set 960 600, move position center',
	'for_window [app_id="chromium"] resize set 1120 720, move position center',
	'bindsym Mod1+Tab focus next',
	'bindsym Mod1+F4 kill',
	'',
]

/**
 * sway's configuration for one display. `waybar` is the command that runs waybar in the bar, or null where it is not
 * installed, which leaves sway's own small bar. `terminal` opens a terminal on the first workspace when the display starts.
 * `floating` makes it the person's mouse-driven desktop: every window floats, with a titlebar and borders to drag, and apps open
 * centered at a usable size; an agent's display keeps sway's plain tiling, where its windows are laid out for it.
 */
export function swayConfig({ geometry, waybar = null, terminal = false, floating = false }) {
	if (!/^\d+x\d+$/.test(geometry)) throw new Error(`geometry ${geometry} is not WIDTHxHEIGHT`)
	const lines = [
		'# Written by displayd for one display; it is rewritten each time the display starts.',
		'xwayland enable',
		`output ${OUTPUT} resolution ${geometry} position 0 0`,
		'default_border pixel 1',
		'focus_follows_mouse no',
		'floating_modifier Mod1 normal',
		'',
		...WORKSPACES.slice(0, 5).map((name) => `workspace "${name}" output ${OUTPUT}`),
		'',
	]
	WORKSPACES.forEach((name, i) => {
		const n = i + 1
		// Alt and the logo key do the same, so whichever the person's own system leaves free works.
		for (const mod of ['Mod1', 'Mod4']) {
			lines.push(`bindsym ${mod}+${n} workspace number "${name}"`)
			lines.push(`bindsym ${mod}+Shift+${n} move container to workspace number "${name}"`)
		}
	})
	lines.push(
		'',
		`bindsym Mod1+Return exec ${TERMINAL}`,
		`bindsym Mod4+Return exec ${TERMINAL}`,
		'bindsym Mod1+Shift+q kill',
		'bindsym Mod4+Shift+q kill',
		'',
		'# Dialogs and popups float over the window they belong to.',
		'for_window [window_role="pop-up"] floating enable',
		'for_window [window_role="bubble"] floating enable',
		'for_window [window_role="dialog"] floating enable',
		'for_window [window_role="task_dialog"] floating enable',
		'for_window [window_type="dialog"] floating enable',
		'for_window [window_type="menu"] floating enable',
		'for_window [window_type="splash"] floating enable',
		'for_window [window_type="utility"] floating enable',
		'for_window [app_id="xdg-desktop-portal-gtk"] floating enable',
		'',
	)
	if (floating) lines.push(...FLOATING_DESKTOP)
	if (terminal) lines.push(`exec ${TERMINAL}`, '')
	if (waybar) lines.push(`exec_always ${waybar}`)
	else lines.push('bar {', '\tposition top', '\tstatus_command while :; do date +"%a %H:%M"; sleep 30; done', '}')
	return `${lines.join('\n')}\n`
}

/**
 * waybar's configuration, a desktop's bar: buttons that open a terminal and the browser, then a button for each open window
 * (click focuses it, middle-click closes it) on the left; the focused window's title in the middle; a button that closes it
 * and the time on the right.
 */
export function waybarConfig() {
	return `${JSON.stringify(
		{
			layer: 'top',
			position: 'top',
			height: 34,
			spacing: 6,
			'modules-left': ['custom/terminal', 'custom/browser', 'wlr/taskbar'],
			'modules-center': ['sway/window'],
			'modules-right': ['custom/close', 'clock'],
			'custom/terminal': { format: 'Terminal', tooltip: false, 'on-click': TERMINAL },
			'custom/browser': { format: 'Browser', tooltip: false, 'on-click': BROWSER },
			'wlr/taskbar': { format: '{icon} {app_id}', 'icon-size': 16, 'tooltip-format': '{title}', 'all-outputs': true, 'on-click': 'activate', 'on-click-middle': 'close' },
			'sway/window': { 'max-length': 80 },
			'custom/close': { format: '✕ Close', tooltip: false, 'on-click': 'swaymsg kill' },
			clock: { format: '{:%a %H:%M}' },
		},
		null,
		'\t',
	)}\n`
}

export const WAYBAR_STYLE = `* { font-family: Inter, sans-serif; font-size: 13px; min-height: 0; border: none; border-radius: 0; }
window#waybar { background: #11151e; color: #c9d1e0; }
#custom-terminal, #custom-browser, #custom-close, #taskbar button { padding: 0 12px; margin: 4px 0 4px 6px; color: #c9d1e0; background: #232a3a; border-radius: 8px; }
#custom-terminal:hover, #custom-browser:hover, #taskbar button:hover { background: #333d54; }
#custom-close { color: #f0a3a3; margin: 4px 0; }
#custom-close:hover { color: #ffffff; background: #b04a4a; }
#taskbar button { margin-left: 4px; }
#taskbar button.active { color: #ffffff; background: #3d4b6b; }
#window { padding: 0 12px; color: #8b93a7; }
#clock { padding: 0 14px 0 6px; color: #ffffff; }
`

/** The command that starts waybar from sway's configuration, where it is installed. */
export const waybarCommand = (dir) => `waybar -c "${dir}/waybar.json" -s "${dir}/waybar.css"`

// The Wayland counterpart of the X11 supervisor (runner.js): one bash process is the group leader. It starts a private
// session bus, headless sway with XWayland, the accessibility bus, the keyboard and pointer the display lacks (wayland-input.py)
// and the display's driver, writes `ready` when they are up, and exits, taking the group with it, as soon as any of them does.
export const WAYLAND_SUPERVISOR = String.raw`
set -u
umask 077
cd "$PIM_DIR"
trap 'trap - EXIT TERM; kill 0 2>/dev/null; exit 0' EXIT TERM INT
dbus-daemon --session --nofork --address="$DBUS_SESSION_BUS_ADDRESS" >"$PIM_DIR/dbus.log" 2>&1 &
DBUS_PID=$!
for _ in $(seq 50); do [ -S "$PIM_DIR/bus" ] && break; sleep 0.1; done
[ -S "$PIM_DIR/bus" ] || { echo "dbus socket did not appear" >"$PIM_DIR/supervisor.log"; exit 1; }
# The accessibility bus starts before any client can ask the session bus for it: a second launcher would find the name taken, and end.
ATSPI=$(command -v at-spi-bus-launcher || echo /usr/libexec/at-spi-bus-launcher)
"$ATSPI" --launch-immediately >"$PIM_DIR/atspi.log" 2>&1 &
ATSPI_PID=$!
env -u WAYLAND_DISPLAY -u SWAYSOCK -u DISPLAY WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1 WLR_NO_HARDWARE_CURSORS=1 \
	sway --config "$PIM_DIR/sway.conf" >"$PIM_DIR/sway.log" 2>&1 &
SWAY_PID=$!
# sway names its sockets itself (sway-ipc.<uid>.<pid>.sock and wayland-<n>); they are linked to the names the
# display's environment promises.
REAL_IPC=""
REAL_WL=""
for _ in $(seq 100); do
	REAL_IPC=$(ls "$XDG_RUNTIME_DIR"/sway-ipc.*.sock 2>/dev/null | head -n 1)
	REAL_WL=$(ls "$XDG_RUNTIME_DIR"/wayland-* 2>/dev/null | grep -v '\.lock$' | head -n 1)
	[ -n "$REAL_IPC" ] && [ -n "$REAL_WL" ] && break
	sleep 0.2
done
[ -n "$REAL_IPC" ] && [ -n "$REAL_WL" ] || { echo "sway sockets did not appear" >"$PIM_DIR/supervisor.log"; exit 1; }
ln -sfn "$REAL_IPC" "$SWAYSOCK"
[ -e "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ] || ln -sfn "$REAL_WL" "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY"
python3 "$PIM_INPUT_HELPER" --socket "$PIM_INPUT_SOCKET" >"$PIM_DIR/input.log" 2>&1 &
INPUT_PID=$!
for _ in $(seq 50); do [ -S "$PIM_INPUT_SOCKET" ] && break; sleep 0.1; done
[ -S "$PIM_INPUT_SOCKET" ] || { echo "the input socket did not appear" >"$PIM_DIR/supervisor.log"; exit 1; }
# XWayland's display number is chosen by sway: it is read from an app sway starts, and added to the env file.
for _ in $(seq 25); do
	swaymsg -s "$SWAYSOCK" exec "printenv DISPLAY > '$PIM_DIR/xdisplay'" >/dev/null 2>&1
	sleep 0.2
	[ -s "$PIM_DIR/xdisplay" ] && break
done
if [ -s "$PIM_DIR/xdisplay" ]; then
	export DISPLAY=$(cat "$PIM_DIR/xdisplay")
	echo "export DISPLAY='$DISPLAY'" >>"$PIM_DIR/env"
fi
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
	for entry in "dbus:$DBUS_PID" "sway:$SWAY_PID" "atspi:$ATSPI_PID" "input:$INPUT_PID" "driver:$DRIVER_PID"; do
		IFS=: read -r name pid <<< "$entry"
		[ -n "$pid" ] || continue
		if kill -0 "$pid" 2>/dev/null; then state=alive; else state=exited; fi
		echo "$name (pid $pid): $state"
	done
} >"$PIM_DIR/supervisor.log"
exit 1
`
