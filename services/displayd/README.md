# displayd

A small host service that gives each thread of the agent computer its own X display, so two
threads never share a screen, pointer, clipboard or accessibility tree. Plain Node 22 ESM, no
dependencies. It runs on the Pim host next to [hostopsd](../hostopsd/README.md), and listens on loopback only.

This part covers leasing displays, supervising them, the HTTP API, and the queue with preemption
and a person's take-over. `DisplayAllocator` takes its runner, store and memory reader as parameters so they can grow.

## A display

One display is one process group, started by one supervisor shell: `Xvnc` (1280x800, VNC on a
loopback port only, no TCP X), `openbox`, a private `dbus-daemon` session and
`at-spi-bus-launcher` and the display's own Cua Driver (`cua-env-driver serve`, an MCP server on a
loopback port that sees only this display's windows; tools there need `delivery_mode: "foreground"`), or Pim's own driver in
its place (`DISPLAYD_DRIVER_BIN`, below). If any of them exits the group ends. Its context directory,
`/run/pim/displays/<id>/` (0700), holds what a process needs to join it:

| File | Meaning |
| --- | --- |
| `Xauthority` | The display's own cookie (0600) |
| `bus` | The private session bus socket |
| `run/` | `XDG_RUNTIME_DIR` |
| `env` | Shell-sourceable `DISPLAY`, `XAUTHORITY`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`, `GTK_MODULES=gail:atk-bridge`, `QT_ACCESSIBILITY=1` |
| `driver-token` | The driver's bearer token, 32 random hex characters (0600), written by displayd |
| `pgid`, `ready`, `*.log` | The process group, written when all five are up, and their output |

(Under the Wayland backend below, `Xauthority` and the VNC are replaced by `startup.sh` and `input.sock`.)

Display, VNC and Chrome DevTools ports come from the slot a lease holds: display `100 + slot`, VNC
`5910 + slot`, CDP `9320 + slot`, driver `3220 + slot`. A slot is free again when its lease is gone, so the ports are
unique among live displays and reserved for Chrome before it starts.

## The Wayland backend

With `DISPLAYD_BACKEND=wayland` a display is a headless `labwc` (`WLR_BACKENDS=headless`, `WLR_LIBINPUT_NO_DEVICES=1`, one output, `HEADLESS-1`, at the lease's geometry) with XWayland for X11 and Java apps,
and Xfce 4.20's own panel, desktop and settings daemon on it, running natively on Wayland, under the same private session bus (one `dbus-daemon` per display), accessibility bus and driver as the X11 backend, which stays the default.
It is the one desktop of PimOS: there is no session to choose and no X11 desktop nested in it. There is no VNC port:
pim-computer streams the display itself, as H.264 over the Computer dialog's own media plane (`services/computer/wayland-media.ts`), and Pim's desktop driver
looks at it with `grim` and drives it through the input helper below (`services/computer/desktop-driver.ts`). `deploy/pimos-wayland.packages` lists the Debian 13 packages it needs.

What is different in the context directory and the environment: the `env` file has `XDG_RUNTIME_DIR`, `WAYLAND_DISPLAY` (`wayland-<slot>`, a link to labwc's own socket, which labwc names itself),
`PIM_INPUT_SOCKET`, `DBUS_SESSION_BUS_ADDRESS`, `GTK_MODULES=gail:atk-bridge`, `QT_ACCESSIBILITY=1`, `XDG_CURRENT_DESKTOP=XFCE`, `XDG_MENU_PREFIX=xfce-`, `XDG_SESSION_TYPE=wayland` and the toolkits' Wayland switches, and `DISPLAY` once labwc has made XWayland's (its number is labwc's to choose,
so `startup.sh`, which labwc runs with `-s`, writes it to `xdisplay`, and it is added to the file and not to the lease's `env`). The output is set to the lease's geometry with `wlr-randr --output HEADLESS-1 --on --custom-mode WxH@30Hz` once labwc is up (`--on` so an output that something disabled is enabled again),
(30 Hz is the most the stream sends: `wf-recorder` sends a frame per refresh and has no rate of its own), and the stream does the same when the app asks for another size, with `--scale 1` or `--scale 2` (a HiDPI browser asks for its device pixels at 2, which GTK 3 lays out in whole numbers; the input helper's `windows` answer says the output's `scale`, and the desktop driver gives elements' places and windows' sizes in the screen's pixels, as the screenshot is). `startup.sh` (written each time the display starts) also opens the terminal on the primary desktop, which an agent's display does not have.
`labwc`'s `autostart` starts `xfsettingsd`, `xfce4-panel` and `xfdesktop`, whose output goes to `xfsettingsd.log`, `xfce4-panel.log` and `xfdesktop.log` in the context directory. The seeded `displays.xml` tells `xfsettingsd` not to open the display dialog for a new output or apply a saved profile on its own (`Notify=0`, `AutoEnableProfiles=0`), because both can disable `HEADLESS-1`. They need no GPU, logind or session manager.
xfdesktop 4.20 fills a layer of its own with black on Wayland and takes no color or image from its settings, so `swaybg` paints the seeded wallpaper (`labwc/wallpaper.png`) once xfdesktop is on the bus, over that black (one started earlier would be under it), and xfdesktop's icons are drawn above both.

The pointer is the person's own: their browser draws it over the stream (`web/src/components/computer-dialog.tsx`). The headless output has no hardware cursor, so labwc draws its pointer into the output, and from there into every frame of the stream and every screenshot, whatever the capture asks for
(`wf-recorder` and `grim` both ask for none), where it trails the browser's. So each display's environment names a cursor theme (`cursors/pim-hidden` in its context directory, `XCURSOR_PATH` and `XCURSOR_THEME`) in which every cursor is one transparent pixel, for the compositor and for its clients;
the cost is that the cursor shapes (the text beam, the resize arrows) are not mirrored in the browser, which shows its arrow.

The desktop is the person's to change. Where `$XDG_CONFIG_HOME/labwc` (`/workspace/.home/.config/labwc` in PimOS) and `$XDG_CONFIG_HOME/xfce4` do not exist, the first display that starts writes them (`src/desktop.js`), and it never writes over a directory that is there:
`labwc/rc.xml`, `themerc-override`, `autostart` and `wallpaper.png` (labwc: a titlebar with real minimize, maximize and close buttons, edge snapping, Alt+Tab, Alt+F4, Alt+drag to move or resize, Alt+Return or Super+Return for the terminal, in Arc-Dark's colors),
and for Xfce a top panel (the Applications menu, launchers for the terminal, the browser and the files, the windows' buttons and the clock), the Arc-Dark GTK theme with Papirus-Dark icons, Xfce Terminal's colors and font, and its preferred applications
(`helpers.rc`: the terminal is `xfce4-terminal -e "tmux -L pimos new-session -A -s main"`, attached to the Web Terminal's tmux server, and the browser is `pim-chromium`). The settings dialogs, the panel editor, `xfconf-query`, `~/.themes`, `~/.icons`,
`~/.local/share/fonts` and the files in `~/.config/labwc` all work, and what they change stays in the home. `pim desktop reset` removes `~/.config/xfce4` and `~/.config/labwc`, and the next display that starts is given the defaults again.

labwc has no IPC of its own and a headless one has no keyboard or pointer, and a seat with no pointer tells its clients it has none, so one more process keeps them (`src/wayland-input.py`, Python's standard library and libxkbcommon):
a virtual keyboard with one US keymap that never changes (a keymap that changes with every key, as `wtype` makes, leaves GTK's key bindings, such as Backspace and Ctrl+A in an entry, unanswered)
and a virtual pointer (`zwlr_virtual_pointer_manager_v1`), and, over the same connection, the list of windows (`zwlr_foreign_toplevel_management_v1`: title, app id and state, with activate, maximize and close). It takes
`{"op": "key", ...}`, `{"op": "text", ...}`, `{"op": "pointer", ...}`, `{"op": "move", ...}`, `{"op": "wheel", ...}`, `{"op": "windows"}` and `{"op": "activate" | "maximize" | "close", "id": N}` on the `input.sock` of the context directory (the module's docstring has each),
and types what its keymap has no key for (accents, other scripts) through `wtype`. The desktop driver takes a window's process from the accessibility bus (by its title) or, for an app that isn't on it, from the app id;
labwc doesn't say where a window is, so a window's place is known only where it is maximized or fullscreen (its contents then end at the output's corner), and reading a window's elements with `get_window_state` maximizes it.

## Leases

`acquire(threadId, spaceId)` gives a thread one display, and the same lease again if it has one.
States: `queued` (no slot, or the memory guard says no; or `timeout`) → `starting` → `active` ⇄ `idle` →
`reaping` → `gone`. `touch` is the heartbeat; a display not touched for 1 minute is `idle`, and for
10 minutes (20 once `markBrowser` is called, via `{"browser": true}` on `/touch`) it is reaped. A
display still `starting` after 30 s is killed and started once more; the second failure drops the
lease. A display whose processes die is reaped. Displays start one at a time, oldest queued first,
so the memory reading that admits the next one includes the last.

The memory guard (`src/memory.js`) scales with the computer displayd runs in. A display is admitted
only if `MemAvailable - 384 MiB >= reserve`, where the reserve is 15% of `MemTotal` clamped to 0.5–3 GiB,
and, when the computer has swap, `SwapFree >= 1 GiB`. At most `min(6, floor((MemTotal - reserve) / 512 MiB))`
displays run, so 6 on a 3.9 GiB computer and 3 on a 2 GiB one. A display holds no browser (agents browse in
pim-computer's one shared headless Chromium): its Xvnc, openbox, dbus with the accessibility bus and desktop
driver measure about 170 MiB, and the rest of the 384 MiB is for the app an agent opens there. Because the guard
reads `MemAvailable` each time, the shared browser's own use is counted as it grows.

State is kept in `state.json` in the state dir. After a restart displayd re-adopts every display
whose process group is still its own (the pidfile and the name in `/proc/<pid>/cmdline`) and that
answers a health probe, starts their idle clocks afresh, kills and forgets the rest, and reaps
context directories no lease owns. The unit uses `KillMode=process` so a restart of displayd does
not end the displays.

## Queue, preemption and take-over

A thread that cannot get a display (no free slot, or the memory guard says no) is `queued`. The
queue is first come, first served by request time; when several spaces are queued they take turns,
one lease per space per round. A lease queued for 5 minutes (`queueTimeoutMs`) is dropped and its
next `acquire` returns state `timeout` once; asking again queues afresh. Each lease still asks
for one display per thread.

When the queue is not empty and no display can start, displayd reaps the longest-idle display
whose idle time is more than 2 minutes (`minIdleMs`). A display touched within that time by a tool
call or by the viewer, or one a person has taken over, is never preempted. The preempted thread's
lease becomes `gone` with `reason: "preempted"` (shown until it asks again); its next `acquire`
queues a new lease. Its thread directory and profile data stay. After a preemption another one
for memory reasons waits 15 s for the memory to come back.

A queued lease in `acquire`, `GET /displays` and `GET /health` carries `position`,
`estimatedWaitSec` (when a holder becomes preemptable, or is reaped at its TTL at the latest) and
`holders: [{threadId, idleSec, state}]`.

`POST /control {threadId, mode: "user"|"agent"}` sets `lease.control`. While `user`, the display
counts as active, is not preempted or reaped for idleness, and pim-computer returns the retryable
error `display_user_controlled` instead of calling the driver. It reverts to `agent` after 30
minutes without `POST /touch {threadId, viewer: true}`, which is the viewer's heartbeat and
counts as activity like any touch.

## API

Loopback, JSON, `Authorization: Bearer $DISPLAYD_TOKEN` on every request.

| Request | Meaning |
| --- | --- |
| `POST /acquire {threadId, spaceId, waitMs?}` | The lease: 200 once active, 202 while queued or starting (`waitMs` waits up to 60 s) |
| `POST /touch {threadId, browser?, viewer?}` | Heartbeat; `viewer` marks the person watching the display; 404 when the thread has no display |
| `POST /control {threadId, mode}` | `user` takes the display over, `agent` hands it back; 404 when the thread has no display |
| `POST /release {threadId}` | Kills the display and waits; `{released}` |
| `GET /displays` | Every lease, queued ones with their queue status, and `claims` |
| `GET /health` | Slots, queue length, `MemAvailable`, each display's liveness now, with `driver` for the Cua Driver's, and `claims` |
| `GET /sites` | The limited sites: `{sites: {<site>: {max, domains}}}` |
| `POST /site-claim {threadId, site}` | `{granted: true}`, or `{granted: false, holders}` when `max` threads hold the site; asking again is a grant; 404 when the thread has no display or the site isn't limited |
| `POST /site-release {threadId, site}` | `{released}` |

A lease is `{id, threadId, spaceId, state, display, env, vncPort, cdpPort, driver: {base, tokenFile}, browser, createdAt,
lastTouch, attempts, lastError}`. A lease is active only once the driver at `driver.base` answers a
loopback connect; call its `POST /mcp` with `Authorization: Bearer <contents of tokenFile>`.

## Limited sites

To keep a person's account from being seen signed in from several places at once, a site can be
limited to `max` displays at a time. The limits are in `sites.json` in the state directory
(`DISPLAYD_SITES_FILE`), written with the default below when missing and read at start:

```json
{ "linkedin.com": { "max": 1, "domains": ["linkedin.com", "licdn.com"] } }
```

`domains` (default: the site's name) match a host and its subdomains. pim-computer reads the limits
from `GET /sites` (and uses the default above where displayd doesn't answer) and counts them itself,
per agent, since agents browse in its shared headless Chrome rather than on displays: an agent over a
site's limit gets none of its cookies, is told, and is the one to ask the person to use the Primary
desktop. The claims API (`POST /site-claim`, `POST /site-release`, the claims in `/displays` and
`/health`) still works for other clients; a claim ends with its thread's display (released, reaped,
preempted) or on release, and claims are kept in `state.json` and survive a restart with their displays.
Adding a site is an entry in the file.

## Run

| Variable | Default | Meaning |
| --- | --- | --- |
| `DISPLAYD_TOKEN` / `DISPLAYD_TOKEN_FILE` | required | Bearer token, or a file holding it |
| `DISPLAYD_HOST`, `DISPLAYD_PORT` | `127.0.0.1`, `9900` | Where the API listens |
| `DISPLAYD_STATE_DIR` | `/var/lib/displayd` | Holds `state.json` |
| `DISPLAYD_CONTEXT_DIR` | `/run/pim/displays` | Context directories |
| `DISPLAYD_MAX_DISPLAYS` | 6 | Lowers the hard maximum (the memory guard may already set it lower) |
| `DISPLAYD_BACKEND` | `x11` | `wayland` makes each display a headless labwc with Xfce's panel and desktop instead of Xvnc and openbox (see [The Wayland backend](#the-wayland-backend)) |
| `DISPLAYD_WLR_RENDERER` | `pixman` | The renderer a Wayland display's labwc uses; pixman needs no GPU |
| `DISPLAYD_DRIVER_BIN` | `/usr/local/bin/cua-env-driver` | The display's driver: Cua's, or Pim's own, `services/computer/desktop-driver.ts` (which needs `wmctrl`, `xdotool` and `python3-gi` with `gir1.2-atspi-2.0` and `gir1.2-gtk-3.0`), which serves the same tools and doesn't stream the display |
| `DISPLAYD_IDLE_TTL_MIN`, `DISPLAYD_BROWSER_TTL_MIN` | 10, 20 | Idle TTLs |

## Install

On the host, install `tigervnc-standalone-server openbox dbus at-spi2-core x11-xauth` (and
`xdotool xclip` for the integration script), then, from the checkout:

```sh
sudo services/displayd/install.sh
```

It creates the `displayd` user, makes `/tmp/.X11-unix`, writes `/etc/displayd/env` with a generated
token (kept when run again), installs [`displayd.service`](displayd.service) and starts it. Read
the token from that file for whatever calls the API.

## On a computer

`pim-computer install` and each start of pim-computer (so an update too) ensure displayd on a Cua
computer, without ever failing: the packages `tigervnc-standalone-server openbox dbus-x11 at-spi2-core xdotool xclip`
(with `sudo -n`; a warning without it), displayd's files from the same Pim (`/displayd.tar.gz`,
built with the web app, unpacked to `~/.displayd/app`), a token in `/etc/displayd/token` (0640,
the computer user's, made once), and a service that runs as that user: a systemd unit with
`KillMode=process` where there's systemd and sudo, else a restart loop in `~/.displayd`. State is
in `~/.displayd/state` and contexts in `/run/pim/displays`; without sudo the token and contexts
are kept in `~/.displayd`. It prints whether `/health` answers. `PIM_DISPLAYD=0` turns it off,
`=1` turns it on where cua-spacesd isn't present. Restarting displayd leaves the displays running.

## Tests

`node --test` runs the unit tests with a fake runner and a fake clock; no X needed.
`scripts/integration.sh` is not part of CI: on a host with displayd running it starts two real
displays and checks that they have separate cookies, that xdotool in one leaves the other's
pointer alone, that xclip's clipboard is not shared, that VNC is loopback only, and that release
cleans up.
