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
 * sway's configuration for one display. `waybar` is the command that runs waybar in the bar, or null where it is not
 * installed, which leaves sway's own small bar. `terminal` opens a terminal on the first workspace when the display starts.
 */
export function swayConfig({ geometry, waybar = null, terminal = false }) {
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
	if (terminal) lines.push(`exec ${TERMINAL}`, '')
	if (waybar) lines.push(`exec_always ${waybar}`)
	else lines.push('bar {', '\tposition top', '\tstatus_command while :; do date +"%a %H:%M"; sleep 30; done', '}')
	return `${lines.join('\n')}\n`
}

/** waybar's configuration: the workspaces and buttons that open a terminal and the browser on the left, the focused window's title, the time. */
export function waybarConfig() {
	return `${JSON.stringify(
		{
			layer: 'top',
			position: 'top',
			height: 22,
			'modules-left': ['sway/workspaces', 'custom/terminal', 'custom/browser'],
			'modules-center': ['sway/window'],
			'modules-right': ['clock'],
			'sway/workspaces': { 'disable-scroll': true, 'all-outputs': true },
			'custom/terminal': { format: 'Terminal', tooltip: false, 'on-click': TERMINAL },
			'custom/browser': { format: 'Browser', tooltip: false, 'on-click': BROWSER },
			'sway/window': { 'max-length': 80 },
			clock: { format: '{:%a %H:%M}' },
		},
		null,
		'\t',
	)}\n`
}

export const WAYBAR_STYLE = `* { font-family: Inter, sans-serif; font-size: 12px; min-height: 0; }
window#waybar { background: #1d1f21; color: #c5c8c6; }
#workspaces button { padding: 0 8px; color: #8a8d8b; border-radius: 0; }
#workspaces button.focused { color: #ffffff; background: #373b41; }
#clock, #window { padding: 0 10px; }
#custom-terminal, #custom-browser { padding: 0 10px; margin: 2px 2px; color: #c5c8c6; background: #373b41; border-radius: 3px; }
#custom-terminal:hover, #custom-browser:hover { background: #4b5058; }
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
