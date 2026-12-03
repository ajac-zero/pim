// The Wayland backend (`DISPLAYD_BACKEND=wayland`): a display is a headless `labwc` instead of `Xvnc` and `openbox`, with Xfce 4.20's own panel and desktop on it.
// This file holds what is specific to it: the environment a display's clients get, the supervisor script and the display's startup script.
// What a home is seeded with (labwc's and Xfce's configuration) is desktop.js. runner.js and allocator.js choose between this backend and the X11 one.
//
// Nothing here listens on TCP. The desktop is streamed by pim-computer (services/computer/wayland-media.ts), which captures the output with
// `wf-recorder` and injects input through the display's input helper (wayland-input.py), in the environment below.

import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { TERMINAL } from './desktop.js'

/** The output a headless labwc creates first; the display's geometry is its resolution, set with `wlr-randr`. */
export const OUTPUT = 'HEADLESS-1'

/** The environment the clients of one Wayland display get, in its context directory `dir`. */
export function waylandEnv(slot, dir) {
	return {
		XDG_RUNTIME_DIR: `${dir}/run`,
		WAYLAND_DISPLAY: `wayland-${slot}`,
		// What types, presses keys, moves the pointer and lists the windows for pim-computer's stream and the desktop driver (wayland-input.py).
		PIM_INPUT_SOCKET: `${dir}/input.sock`,
		DBUS_SESSION_BUS_ADDRESS: `unix:path=${dir}/bus`,
		GTK_MODULES: 'gail:atk-bridge',
		QT_ACCESSIBILITY: '1',
		// Xfce's own panel and desktop pick their behavior, and the Applications menu its entries, from these.
		XDG_CURRENT_DESKTOP: 'XFCE',
		XDG_MENU_PREFIX: 'xfce-',
		XDG_SESSION_TYPE: 'wayland',
		QT_QPA_PLATFORM: 'wayland;xcb',
		MOZ_ENABLE_WAYLAND: '1',
		// Java's toolkits assume a reparenting window manager.
		_JAVA_AWT_WM_NONREPARENTING: '1',
		// The pointer is drawn by the person's own browser, so the compositor draws none (writeHiddenCursors).
		XCURSOR_PATH: `${dir}/cursors`,
		XCURSOR_THEME: HIDDEN_CURSORS,
	}
}

/** The cursor theme of a display: every cursor is one transparent pixel, so none is drawn into the stream. */
export const HIDDEN_CURSORS = 'pim-hidden'

/** The names the cursors of a theme are asked for by (CSS's, X11's and the older toolkits'): those of Adwaita's own. */
const CURSOR_NAMES = `X_cursor alias all-resize all-scroll arrow bd_double_arrow bottom_left_corner bottom_right_corner bottom_side cell col-resize context-menu copy
cross cross_reverse crosshair default diamond_cross dnd-move e-resize ew-resize fd_double_arrow fleur grab grabbing hand1 hand2 help left_ptr left_side move n-resize
ne-resize nesw-resize no-drop not-allowed ns-resize nw-resize nwse-resize pointer progress question_arrow right_side row-resize s-resize sb_h_double_arrow
sb_v_double_arrow se-resize sw-resize tcross text top_left_arrow top_left_corner top_right_corner top_side vertical-text w-resize wait watch xterm zoom-in zoom-out`.split(/\s+/)

/** An Xcursor file (xcursor(3)) of one transparent pixel. */
function transparentCursor() {
	const file = Buffer.alloc(68)
	const words = [0x72756358, 16, 0x10000, 1, 0xfffd0002, 24, 28, 36, 0xfffd0002, 24, 1, 1, 1, 0, 0, 0, 0]
	words.forEach((word, i) => file.writeUInt32LE(word, i * 4))
	return file
}

/**
 * Writes the display's cursor theme into `dir/cursors`. The headless backend has no hardware cursor, so the compositor draws the pointer into the output
 * itself, and then it is in every frame that is streamed or grabbed, whatever the capture asks for; the person's browser draws their own pointer over the
 * stream, and the one in the video trails it. A theme where every cursor is transparent, and the only one on the display's `XCURSOR_PATH`, leaves
 * none for the compositor and for its clients, which ask for their cursors by name.
 */
export function writeHiddenCursors(dir) {
	rmSync(path.join(dir, 'cursors'), { recursive: true, force: true })
	const themeDir = path.join(dir, 'cursors', HIDDEN_CURSORS, 'cursors')
	mkdirSync(themeDir, { recursive: true })
	writeFileSync(path.join(themeDir, 'left_ptr'), transparentCursor())
	for (const name of CURSOR_NAMES) if (name !== 'left_ptr') symlinkSync('left_ptr', path.join(themeDir, name))
	writeFileSync(path.join(dir, 'cursors', HIDDEN_CURSORS, 'index.theme'), '[Icon Theme]\nName=Hidden\n')
}

/** The thread whose display is the person's own desktop; it opens with a terminal, where an agent's display opens empty. */
export const PRIMARY_THREAD = 'primary'

/** A geometry is written into a command line: it is WIDTHxHEIGHT, or it is refused. */
export function checkGeometry(geometry) {
	if (!/^\d+x\d+$/.test(geometry)) throw new Error(`geometry ${geometry} is not WIDTHxHEIGHT`)
	return geometry
}

/**
 * What labwc runs once it is up (`labwc -s`), for this display only (what every display starts is `~/.config/labwc/autostart`): it says XWayland's display
 * number, which labwc chooses, and where a terminal is asked for, opens it.
 */
export function startupScript({ terminal = false } = {}) {
	return `#!/bin/sh
# Written by displayd for one display; it is rewritten each time the display starts.
printenv DISPLAY >"$PIM_DIR/xdisplay"
${terminal ? `exec ${TERMINAL}` : 'exit 0'}
`
}

// The Wayland counterpart of the X11 supervisor (runner.js): one bash process is the group leader. It starts a private session bus (one
// per display, so Xfce's settings daemon, panel and desktop and the accessibility bus find only this display's), the accessibility bus, headless labwc
// with XWayland and Xfce's parts (labwc's autostart), the keyboard and pointer the display lacks (wayland-input.py) and the display's driver, writes `ready`
// when they are up, and exits, taking the group with it, as soon as any of them does.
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
# There is no GPU, session or input device: wlroots' headless backend draws with pixman and has one output.
env -u WAYLAND_DISPLAY -u DISPLAY WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1 WLR_NO_HARDWARE_CURSORS=1 	labwc -s "$PIM_DIR/startup.sh" >"$PIM_DIR/labwc.log" 2>&1 &
LABWC_PID=$!
# labwc names its socket itself (wayland-<n>); it is linked to the name the display's environment promises.
REAL_WL=""
for _ in $(seq 100); do
	REAL_WL=$(ls "$XDG_RUNTIME_DIR"/wayland-* 2>/dev/null | grep -v '\.lock$' | head -n 1)
	[ -n "$REAL_WL" ] && break
	sleep 0.2
done
[ -n "$REAL_WL" ] || { echo "labwc's socket did not appear" >"$PIM_DIR/supervisor.log"; exit 1; }
[ -e "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ] || ln -sfn "$REAL_WL" "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY"
# The output starts at wlroots' size: it is set to the display's, and is switched on, whatever disabled it. Its refresh rate is 30 Hz, the most the stream sends (wf-recorder sends a frame per refresh, and has no rate of its own).
for _ in $(seq 25); do
	wlr-randr --output "$PIM_OUTPUT" --on --custom-mode "$PIM_GEOMETRY@30Hz" >"$PIM_DIR/randr.log" 2>&1 && break
	sleep 0.2
done
python3 "$PIM_INPUT_HELPER" --socket "$PIM_INPUT_SOCKET" >"$PIM_DIR/input.log" 2>&1 &
INPUT_PID=$!
for _ in $(seq 50); do [ -S "$PIM_INPUT_SOCKET" ] && break; sleep 0.1; done
[ -S "$PIM_INPUT_SOCKET" ] || { echo "the input socket did not appear" >"$PIM_DIR/supervisor.log"; exit 1; }
# XWayland's display number is chosen by labwc: its startup script wrote it, and it is added to the env file.
for _ in $(seq 25); do [ -s "$PIM_DIR/xdisplay" ] && break; sleep 0.2; done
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
	for entry in "dbus:$DBUS_PID" "labwc:$LABWC_PID" "atspi:$ATSPI_PID" "input:$INPUT_PID" "driver:$DRIVER_PID"; do
		IFS=: read -r name pid <<< "$entry"
		[ -n "$pid" ] || continue
		if kill -0 "$pid" 2>/dev/null; then state=alive; else state=exited; fi
		echo "$name (pid $pid): $state"
	done
} >"$PIM_DIR/supervisor.log"
exit 1
`
