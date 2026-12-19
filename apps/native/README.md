# Pim for the desktop

The native Pim app, drawn on the GPU by [Rune](https://github.com/anomalyco/rune) and written in Rust. It signs in to a Pim with an API
token and does what the web app does for chats: the sidebar, live streaming chats, the canvas beside them, and ` ```ui ` blocks drawn
natively by [openui-rune](https://github.com/ajac-zero/openui-rune). It is a Cargo workspace of its own, apart from the pnpm
workspace: nothing here is built or tested by the Node tooling.

| Crate | What it is |
| --- | --- |
| `crates/pim-client` | A client of Pim with no UI in it: the REST API, the Live protocol, credentials, the transcript rules. |
| `crates/pim-outpost` | The Outpost in pure Rust: what lets your agents use this computer. Connects out to Pim, answers its calls, no Node and no Swift. |
| `crates/pim-app` | The window: Tokyo Night themes, sidebar, chat, canvas, settings, and this computer's Outpost. Binary `pim`. |
| `scripts/build-macos-app.sh` | Builds `dist/Pim.app`. |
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

Shortcuts: ⌘N (Ctrl+N) new chat, ⌘K search, ⌘, settings, ⌘B sidebar.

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
cargo run -p pim-app -- --snap out.png --scene chat --size 1180x760 --scale 2    # also: streaming, canvas-openui, settings-light, …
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

**`pim-app`** keeps all state in `state.rs`, draws it in `view/`, and does network work only off the UI thread. `theme.rs` holds Tokyo
Night as `web/DESIGN.md` names its tokens, and a test compares every value with `packages/shared/src/theme-data/tokyo-night.ts`.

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

## Not yet

Images and attachments in replies and the composer, approvals, message times and hover actions, chat tabs and folders, and the app's icon.
In the Outpost: streaming the desktop (`screen_*`), interactive terminals (`pty_*`), supervised app backends (`app_*`), syncing Pim's
built-in skills, a managed launcher for `process` triggers, and a list of folders to share beyond the one root.
