# Pim for the desktop

The native Pim app, drawn on the GPU by [Rune](https://github.com/anomalyco/rune) and written in Rust. It signs in to a Pim with an API
token and does what the web app does for chats: the sidebar, live streaming chats, the canvas beside them, and ` ```ui ` blocks drawn
natively by [openui-rune](https://github.com/ajac-zero/openui-rune). It is a Cargo workspace of its own, apart from the pnpm
workspace: nothing here is built or tested by the Node tooling.

| Crate | What it is |
| --- | --- |
| `crates/pim-client` | A client of Pim with no UI in it: the REST API, the Live protocol, credentials, the transcript rules. |
| `crates/pim-outpost` | The Outpost engine: pairs this computer with a Pim and answers its calls (files, commands, browser, coding workspaces, triggers). Pure Rust, no UI. |
| `crates/pim-app` | The window: Tokyo Night themes, sidebar, chat, canvas, settings. Binary `pim`. |
| `scripts/build-macos-app.sh` | Builds `dist/Pim.app`. |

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
real local HTTP and WebSocket server. Two tests are ignored until pointed at a running Pim (the preview works):

```sh
PIM_TEST_URL=http://localhost:8787 PIM_TEST_TOKEN=pim_… cargo test --workspace -- --ignored
```

Every screen renders headless, so a change can be looked at without a window:

```sh
cargo run -p pim-app -- --list-scenes
cargo run -p pim-app -- --snap out.png --scene chat --size 1180x760 --scale 2    # also: streaming, canvas-openui, settings-light, …
```

The macOS Keychain store only compiles on macOS. Check it from Linux with `cargo check --target aarch64-apple-darwin` on a crate that
holds just `pim-client`'s `error.rs`, `config.rs` and `store.rs`; the full crate needs a macOS C toolchain for `ring`.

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

## Not in Milestone 1

The Outpost screen lists paired computers (`GET /api/outposts`) and `pim-client` can pair and revoke them, but the Outpost itself is
Milestone 2. Also not done: images and attachments in replies and the composer, approvals, message times and hover actions, chat tabs
and folders, and the app's icon.

## The Outpost engine

`crates/pim-outpost` is `services/computer/pim-computer.ts` and its macOS Outpost in Rust, with the same wire protocol (`packages/app/src/relay.ts` reads it): it connects out to `<Pim>/api/computer/connect` with a device token (`pimc_…`), says `hello` with what it can truthfully do, and answers calls. `pim-app` does not use it yet.

- `session.rs` is the WebSocket: header auth, `ping`, a doubling wait between tries, close code 4409 (another computer took the token) stops it for good.
- `engine.rs` routes calls. Each connection is a `Link` that owns what it started; when it closes, its commands, browser channels, watches and observers end, and nothing answers later on another connection.
- `control.rs` holds the six states of each capability, Pause, local revocation, the session epoch (a call naming an older `expectedEpoch` is refused) and the tasks Stop may end, each by its own process group (`killpg`) and nothing else.
- `journal.rs` is the `0600` receipt journal in a `0700` folder, with secrets scrubbed; an operation left `started` by a restart is `unknown` and is not run again.
- `files.rs` resolves paths under `/workspace`, then opens every component with `O_NOFOLLOW` (`openat`), so a link swapped in after the check is an error. Writes take `expectedHash` and answer a typed conflict.
- `exec.rs` runs a login shell with `~/.local/bin`, `~/.cargo/bin`, `/opt/homebrew/bin` and `/usr/local/bin` on `PATH`, in its own process group.
- `browser/` starts Chrome with its own profile (`--use-mock-keychain` on macOS) and relays the space's DevTools messages; `browser/cdp.rs` is a small DevTools client.
- `coding.rs` and `triggers/` are the coding workspaces and the `triggers.v1` runtime (poll and stream; a `process` watch is reported `process_unsupported`).
- `platform/` is the part that differs by OS: on macOS the Keychain, `CGPreflightScreenCaptureAccess` and `AXIsProcessTrusted`, `CGWindowListCreateImage`, `AXUIElement` and `CGEvent`; on Linux every desktop call says it is unsupported. The checks that make input safe (the target window is still there, in front and under the point; modifiers are released when work stops) are in `platform/mod.rs` and tested with a fake desktop.

The macOS code only compiles on macOS; its logic was checked from Linux with `cargo check --target aarch64-apple-darwin` on the modules that need no C toolchain. The browser test needs Chrome (`PIM_TEST_CHROME=/path/to/chrome`) and skips itself without one.
