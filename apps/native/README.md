# Native Pim

The native Pim app, drawn on the GPU by [Rune](https://github.com/anomalyco/rune) and written in Rust. It signs in to a Pim with an API
token and wraps everything in an Apple macOS Sequoia browser-style multi-tab interface: rounded-top tabs, a Safari-inspired New Tab page with custom backgrounds and agent medallions, an icon-only unified toolbar with popovers, live streaming chats with single-focus inline forking and compaction nodes, a 50/50 split Reply Mode, full-bleed Canvas / ` ```ui ` apps (drawn natively by [openui-rune](https://github.com/ajac-zero/openui-rune)) with a draggable frosted PiP chat popup, approvals, coding threads, agents, triggers, memory, notifications and files.
On a Mac it replaces both the web app and the older `PimOutpost.app`: it is its own Outpost. It also [runs on an Android phone](#on-an-android-phone). It is a Cargo workspace of its own, apart from the pnpm
workspace: nothing here is built or tested by the Node tooling.

| Crate | What it is |
| --- | --- |
| `crates/pim-client` | A client of Pim with no UI in it: the REST API, the Live protocol, credentials, the transcript rules. |
| `crates/pim-outpost` | The Outpost in pure Rust: what lets your agents use this computer. Connects out to Pim, answers its calls, no Node and no Swift. |
| `crates/pim-app` | The window: Apple Daylight & Warm Dark themes, rounded-top tab bar, New Tab page, icon-only toolbar & popovers, chat tree with inline forking & Reply Mode, full-bleed Canvas + PiP chat, and this computer's Outpost. Binary `pim`, and the library Android loads. Its `android/` holds the manifest and icon. |
| `assets/` | The app icon (`pim-icon.svg`, and its 1024-point `pim-icon.png`, which the build turns into `Pim.icns`). |
| `scripts/build-macos-app.sh` | Builds `dist/Pim.app`, with its icon. |
| `scripts/build-android-apk.sh` | Builds a signed APK in `dist/`. |
| `scripts/check-macos-ffi.sh` | Type-checks and lints pim-outpost's macOS code for `aarch64-apple-darwin` from any machine. |

## Run it

Rust 1.100.0 is pinned in `rust-toolchain.toml` (rustup installs it on first use). On Linux the window needs `libxkbcommon0` and
`libwayland-client0` at run time.

```sh
cd apps/native
cargo run --release -p pim-app          # opens the window
scripts/build-macos-app.sh              # dist/Pim.app, ad-hoc signed (macOS)
```

The first screen asks for your Pim's address and an API token. Make the token in Pim under **Settings → Account → API tokens** (it is
shown once). The token is kept in the macOS Keychain (service `dev.pim.native`), or in a mode 0600 file in the config folder
(`~/.config/pim`, `PIM_CONFIG_DIR` to change it) elsewhere. The app checks a token with `GET /api/account` before keeping it:
`/auth/session` only describes a browser's cookie session, so it says "signed out" for a token.

Shortcuts: ⌘T (Ctrl+T) new tab, ⌘W close tab, ⌘1–9 switch tabs, ⌘⇧[ / ⌘⇧] cycle tabs, ⌘K command palette, R or ⌘↩ Reply Mode, Left/Right switch sibling forks, ⌘, settings. Pass `--chat <id>` or `--tab <spec>` to open a detached window directly into a tab.

**Pictures and apps in chats.** A Markdown picture in a reply (`![alt](/workspace/images/a.png)`, also `/workspace/uploads/…`, `/workspace/.pim/captures/…` and Pim's own `/api/…` addresses) is fetched with your token, decoded off the UI thread and drawn inline; pressing a workspace picture opens it on the canvas. An address on any other host is never fetched. When an agent calls `canvas_open_file` (or Pim sends a `canvas_open` or `pimos_open` notice) for a `.openui` file, it opens full-bleed with the chat as the PiP popup, and the document's `workspace_read`, `workspace_write` and `workspace_list` calls run against your workspace. The open file is watched, so a change on disk reloads it.

**The command palette** (⌘K) searches chats, agents, pages, and the Outpost's actions (Pause or Resume, Stop Active Task, Reconnect, Open) as
you type, by what you typed or by its letters in order. Up and Down move, Enter runs, Escape closes. It also starts a new chat and
switches the theme.

## Checks

```sh
cargo check --workspace
cargo clippy --workspace --all-targets
cargo test --workspace                  # no network, no window, no Keychain
```

The tests run the real view, key handling and frame loop in Rune's headless runtime against a fake Pim, and the Live client against a
real local HTTP and WebSocket server. The Outpost's run its real engine against a stand-in for Pim's connect endpoint (`crates/pim-outpost/tests/`,
and the Outpost panel's in `crates/pim-app/src/tests/outpost.rs`); the browser test drives a real Chrome when `PIM_CHROME` names one or one is installed, and
is skipped otherwise. Two tests are ignored until pointed at a running Pim (the preview works):

```sh
PIM_TEST_URL=http://localhost:8787 PIM_TEST_TOKEN=pim_… cargo test --workspace -- --ignored
```

Every screen renders headless, so a change can be looked at without a window:

```sh
cargo run -p pim-app -- --list-scenes
cargo run -p pim-app -- --snap out.png --scene chat --size 1180x760 --scale 2    # also: streaming, chat-images, canvas-openui, settings-light, …
cargo run -p pim-app -- --snap out.png --scene phone-chat --size 390x844         # also: phone-drawer, phone-keyboard, phone-new-chat, …
```

The macOS Keychain stores only compile on macOS, and so does everything that talks to CoreGraphics and the Accessibility API. Check them
from Linux with `scripts/check-macos-ffi.sh`, which builds a throwaway crate that includes the real source files of pim-outpost's platform
layer (the full workspace needs a macOS C toolchain for `ring`).

## How it works

**`pim-client`** reads the same sources as the web app. `live.rs` is `packages/shared/src/live-client.ts` as a state machine that does no
I/O: it takes what happened (a frame, a snapshot, a timer) and returns what to do, so every transition of the protocol is tested
without a socket. `engine.rs` runs it on a thread with `ureq` and `tungstenite` (both on rustls): HTTP snapshots first, then the
`sidebar` and open `chat:<id>` topics from their `liveCursor`, resuming from the last cursor after a drop, with the last 25 chats kept in
memory so a chat seen lately opens at once. Close code 4003, or a snapshot refused with 401, 403 or 410, ends the session.
`transcript.rs` splits a reply into Markdown and ` ```ui `, `cards`, `gallery`, `videos`, `mermaid` and `widget` blocks and folds the
agent's tool calls into steps; its block ids match the web app's (`uiBlockId`).

**`pim-app`** keeps all state in `state.rs` (tabs in `tabs.rs`, branching turns in `tree.rs`, PiP geometry in `pip.rs`), draws it in `view/`, and does network work only off the UI thread. `theme.rs` provides Apple Daylight (default) and Warm Tinted Dark with Global and Per-Agent Customize overrides persisted in `prefs.json`.
A web app on the Canvas is a `WKWebView` hosted by Rune's `El::native_view` (`webview.rs`): Rune cuts the PiP chat and any other overlay out of it in the frame that draws them, so do not give it a window or a mask of its own.

### OpenUI

openui-rune keeps one document's state in the app's state, so **one OpenUI view is live at a time**: the newest ` ```ui ` block of the
chat, or the `.openui` file open in the canvas, whichever was focused last. Any other shows as a card ("Interactive view · Open") that
brings it into focus; each keeps its own drafts meanwhile. `@ToAssistant` sends the turn with Pim's ` ```ui-response ` trailer, `@Copy`
puts text on the clipboard, and `@OpenUrl` opens only `https` addresses without credentials.

At the pinned openui-rune revision an `@OpenUrl` button reports an empty address, so the app rewrites a copy of each document's source
to a custom `@OpenLink(url)` action (`ui_host.rs`, `through_open_link`); the file in Pim is never changed.

## The Outpost

The app is its own Outpost: **Outpost → Enable This Computer as Outpost** pairs the computer (`POST /api/outposts`), keeps the `pimc_` token
in the Keychain (a mode 0600 file elsewhere) and connects to `<server>/api/computer/connect`. A paired computer connects by itself when the
app opens, unless it was left paused. The sidebar always shows its state (Online, Connecting, Paused, Not paired) and how many tasks agents
have running; the Outpost page has Connect, Reconnect, Pause or Resume, **Stop Current Task** and Unpair, the macOS permissions with a button
to the System Settings pane of each, what each capability is doing and why, what is running, what was done, and a live log. The computers
you paired elsewhere are listed below it.

Agents see one folder as `/workspace`: `~/pim` unless `settings.json` in the app's folder says another (never the home folder or `/`). The
app's own files are in `<config folder>/outpost/` (`~/Library/Application Support/Pim/outpost` on a Mac, mode 0700): `settings.json`,
`receipts.jsonl`, the browser's profile, coding sessions and the triggers spool.

**`pim-outpost`** speaks the protocol of `services/computer/pim-computer.ts`, which `packages/app/src/relay.ts` reads; the tests check the
frames against it. What it answers:

| Call | How |
| --- | --- |
| files: `stat read write mkdir rm rename readdir find grep watch`, `static_*`, `skills_list` | `tools/files.rs`. Writes are whole-or-nothing and conditional (`expectedHash`, or `"absent"`); a lost race is a `conflict` that names what the file is now. Plain calls follow links only inside the root; the scoped `static_*` calls of an app's folder follow none (`openat` with `O_NOFOLLOW`, a part at a time). |
| `exec` | `tools/exec.rs`: the login shell when it is a POSIX one, else `/bin/bash`, with a PATH that always has `~/.local/bin`, `~/.cargo/bin`, `/opt/homebrew/bin` and `/usr/local/bin` (a Finder launch gets almost none), in a process group of its own, with a timeout and bounded output. |
| `browser_*`, `cdp` | `tools/browser.rs`: Chrome or Chromium started headless with an app-owned profile (`--use-mock-keychain` on macOS, so no Keychain prompt), and the server's DevTools frames relayed on numbered channels; a person taking the browser over refuses the agent's input. `BrowserSession` is a small Rust DevTools driver of the same tools (open, read, click, type, hover, dialog, screenshot, upload, close) used to test the browser end to end. |
| `coding_ws_*`, `coding_ws_exec_open` | `tools/coding.rs`: sessions, their files, freeze and safe teardown, and streamed commands with backpressure. |
| `triggers.v1` | `triggers/`: reconcile with grant digests that equal the server's, leases, epochs, generation fencing, `poll` and `stream` observers, and an on-disk spool (0700/0600, checksummed lines, bounded, TTL) that holds observations until the space acks them. A `process` watch reports `process_unknown_handle`: Pim has no managed launcher yet. |
| `driver` (macOS) | `tools/desktop.rs` over `platform/macos.rs`: screenshots, windows, the Accessibility tree, clicks, keys and scrolling. Input goes only to the window it names, checked against what is on screen at that moment; held keys are released on Stop or pause. |

**Safety.** `control.rs` is the control plane (`services/computer/outpost-control.ts`): per-capability states (`supported`, `enabled`,
`permission_blocked`, `temporarily_unavailable`, `disabled`, `unsupported`), a local pause that refuses every new call, a session epoch that
only grows (a call that names an older one is `ESTALE`), and a registry of running tasks. **Stop** signals exactly those tasks' process
groups (never the app's own, never group 0 or 1) and bumps the epoch. Every call that changes something leaves a receipt in `receipts.jsonl`
with secrets redacted; one that was running when the app died is read back as `unknown`, never as done. Quitting the app ends what it was
running; a force-quit cannot, and each command then ends at its own timeout.

On Linux the desktop capabilities are `unsupported` (there is no per-app permission to ask for and no desktop this Outpost drives), and
everything else works. `terminal` and `apps` are `unsupported` on every platform for now.

## What each page does

| Page | What it does |
| --- | --- |
| Chats | Streaming replies with their work folded (its header opens and closes it, also mid-run, pictures a tool returned are shown only inside it, and each Code Mode call opens on its own to the script it ran and what came back, as plain text), ` ```ui ` blocks, ` ```cards ` and ` ```gallery ` blocks (a title, meta, text, a picture, and an Open button for an `https` link), pictures sent with a message, Copy on every reply and code block, **Try again** after a failed answer, queued messages with **Send now** and **Cancel**, and each chat's tags in its row, with tag chips above the list that filter it. **Chats** and **Done** above the list switch between the active chats and the Done ones: Done has its own search, reads older Done chats from Pim a page at a time, and opening one leaves it Done until you press **Reopen** in it. A tool call waiting for a decision is a card in its chat with **Approve**, **Deny** and **Always approve** (a connected service's own choices are buttons), and the sidebar says how many wait. |
| Agents | Your agents, from the sidebar, the account menu or ⌘K: change one's name, role, instructions and model, make one, start a chat with it, or delete it (asked first; Pim keeps your last one). The list and the form sit side by side, and take turns on a phone or a narrow window. Its icon, description, connectors, fallback models, memory scopes, publishing and the choice of default agent are changed on the web. |
| MCP servers | The remote tool servers you connected, with where each stands, its tools (described, marked read-only or destructive) and the agents that use it; connect one Pim lists and sign in in the browser, reconnect a failed one, or disconnect (both asked first). Pim's own connectors are not listed here. State and tools are what Pim recorded last, not a live check. Adding a server Pim does not list, and turning tools on for an agent, are done in the web app. A narrow window or a phone shows the list, then one server, with a way back. |
| Triggers | Triggers and schedules with their state, health and next run; Pause, Resume and Delete (each change names the revision you saw, as the web app does); the recent runs of one, each opening its chat. Where a Pim has triggers off the page says so. |
| Memory | The memories, by scope, with a search that asks Pim once typing pauses. The search is sent as the text typed, not as a pattern. |
| Notifications | What Pim told you, with an unread count in the sidebar, **Mark read** and **Mark all read**; a press opens the chat. |
| Outpost | This computer as an Outpost (below), and your other computers. |
| Coding | **Subscriptions & Harnesses**: each harness's connection, a bar per subscription quota window, Refresh, Connect (subscription sign-in or API key) and Disconnect. Then the threads, active or archived; open one for its state, quota and what the last turn used, branch and pull request, changes, checks and conversation; steer, stop, cancel, archive or discard its kept workspace; or start a new one (repository, harness, model, task, and Auto/Cloud or an Outpost). The sidebar has a Coding tile and lists each chat's threads under it. |
| Files | Browse, search by name, make a file or a folder, delete (asked first); a picture (PNG, JPEG, WebP, GIF) is drawn, other files open as text. Pim keeps files, not folders, so a new folder holds an empty `.keep` file, which the lists hide. |
| Settings | Theme, **Keep Outpost running when window closes**, **Desktop notifications**, the account and the shortcuts. |

Pictures are fetched and decoded off the UI thread, scaled down to 2048 points on the long side, and only from this Pim: an address in a reply that is
elsewhere is never loaded.

## On an Android phone

The same app builds as an APK (`dev.pim.app`, labelled Pim) for Android 8.0 or newer, with Rune's Gradle-free packager. It needs a JDK,
`kotlinc` on `PATH`, and `ANDROID_HOME` pointing at an SDK with a platform, build-tools 35 or newer and an NDK.

```sh
cd apps/native
scripts/build-android-apk.sh --release                  # dist/pim-app-arm64-v8a.apk; without --release it is a slow debug build
adb install -r dist/pim-app-arm64-v8a.apk               # with USB debugging on
adb logcat -s Rune                                      # its log, and any panic
```

Without `adb`, send the APK to the phone, open it, and allow installs from the app that opened it. The APK is signed with a debug key that
the build makes once in `target/android`, so one built from another checkout cannot be installed over it: uninstall first, or pass
`--keystore` to sign with your own.

A phone, like any window narrower than 720 points, gets one column with its own look (`Tokens::phone`: warm paper or charcoal from the status bar
to the navigation bar, 16-point prose, finger-sized controls):

- the app bar has the menu, the chat and its agent, **New chat** and the chat's options (pin, done, compact, open the Canvas);
- the sidebar is a drawer behind the menu button, with its destinations labelled;
- only the latest reply shows its actions, and a tap on any other message shows that one's;
- Back closes what is on top (picture, palette, popover, drawer, Canvas) before it leaves the app.

On a phone:

- the token is sealed in the Android Keystore, and the settings are in the app's own folder;
- attaching opens the system's file picker or photo picker;
- links open in the browser, and so does a computer's web app, from a button where the Mac shows it;
- the Canvas fills the screen, with no floating chat over it;
- there is no Outpost, no notifications, no second window and no saving a picture to Downloads.

## On a Mac

Closing the window **leaves a connected Outpost running** (the app hides, and the Dock icon brings the window back) while **Keep Outpost running when
window closes** is on, which it is by default. It quits when the Outpost is not connected, is paused or not paired, or that setting is off. **Quit** (⌘Q) always
quits, and the Outpost disconnects from Pim first.

While the window is not in front the app posts a desktop notification for a new reply ("Ada has a new reply") and for an approval that waits
("An agent needs your approval"). The text is only ever who and what kind, never what was said or what the tool call is for; **Desktop
notifications** in Settings mutes them. They are posted by `osascript` (`notify-send` on Linux) with the text passed as arguments, never inside a script, and
nothing waits for it.

`scripts/build-macos-app.sh` makes `Pim.icns` from `assets/pim-icon.png` with `sips` and `iconutil` and names it in `Info.plist`; on a machine without them
it says so and builds the bundle without an icon.

### The menu bar

The app (not a headless run or a detached window) puts Pim's mark in the menu bar. Its popover shows the Outpost's state, the quota bars of every connected harness, the threads that are working or waiting for you, and Open Pim, Coding and Quit Pim. The vault is read at sign-in, when the popover opens if the reading is over a minute old, and every five minutes. The icon lasts as long as the app does: where closing the window quits Pim (see above), it goes too. `macos_menubar.m` draws what `menubar.rs` sends it.

## Not yet

Attaching images in the composer, message times and hover actions, chat tabs and folders, editing a trigger, and adding or forgetting memories.
In the Outpost: streaming the desktop (`screen_*`), interactive terminals (`pty_*`), supervised app backends (`app_*`), syncing Pim's
built-in skills, a managed launcher for `process` triggers, and a list of folders to share beyond the one root.
