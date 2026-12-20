# Pim for the desktop

The native Pim app, drawn on the GPU by [Rune](https://github.com/anomalyco/rune) and written in Rust. It signs in to a Pim with an API
token and does what the web app does for chats: the sidebar, live streaming chats, the canvas beside them, and ` ```ui ` blocks drawn
natively by [openui-rune](https://github.com/ajac-zero/openui-rune). It is a Cargo workspace of its own, apart from the pnpm
workspace: nothing here is built or tested by the Node tooling.

| Crate | What it is |
| --- | --- |
| `crates/pim-client` | A client of Pim with no UI in it: the REST API, the Live protocol, credentials, the transcript rules. |
| `crates/pim-outpost` | The Outpost engine with no UI in it: it connects this computer to a Pim as `pim-computer` does, and answers the agents' calls. |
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

**`pim-outpost`** is `services/computer/pim-computer.ts` and its control plane (`outpost-control.ts`) in Rust, with no Node, SwiftUI or
Python in it. `Outpost::start` takes the device's credentials (`DeviceStore`: the Keychain on macOS, a `0600` file elsewhere; `pairing`
makes and revokes them through `pim-client`) and keeps one WebSocket to `/api/computer/connect`, with a delay that doubles from 1 s to 60 s
between attempts. The app reads `subscribe()` (events) and `snapshot()` (connection, capabilities, running tasks, recent receipts, log) and
calls `pause`, `resume`, `stop_tasks` and `refresh_permissions`; it never sees a token.

- `protocol` and `link` are the wire: `hello`, `reply`, `capabilities_update`, `cdp`, `ws_exec` and the `triggers.v1` envelope. A call is
  answered from a thread of its own; when the connection ends, what it opened and what it was running end with it, and a reply that comes
  late is dropped rather than sent to the next connection.
- `control` gives each capability (`files`, `exec`, `browser`, `desktop`, `coding`, `triggers`) one truthful state. Pause and local
  revocation win over anything the space approved, and each change moves the epoch, so a call planned on an older one is refused
  (`ESTALE`). Stop signals the process group of each running task and nothing else. `journal` keeps a `0600` receipt file in a `0700` folder
  and reads an interrupted call back as `unknown`, never as done and never run again.
- `exec`, `files`, `scoped`, `coding`: a login shell with `~/.local/bin`, Homebrew and `~/.cargo/bin` on `PATH`; files confined to
  `/workspace` with `expectedHash` conflicts and links refused (`O_NOFOLLOW`, one descriptor per folder for a hosted app's folder);
  coding workspaces with freeze and safe destroy.
- `browser` starts Chrome with its own profile and `--use-mock-keychain` and relays the space's DevTools messages; `browser::driver` drives a
  page from Rust the same way.
- `triggers` is the `triggers.v1` runtime: exact grants, generations, epochs, a lease, and a bounded spool on disk. A `process` source
  needs a managed launcher this computer does not have, so it says it cannot start.
- `platform::macos` (permissions, Keychain, CoreGraphics screenshot, `AXUIElement` tree, `CGEvent` input that checks its target window
  and lets go of held modifiers) compiles only on macOS; `desktop` holds the parts of it that need no system and is tested everywhere.
  Linux offers no desktop, terminals or apps, and says so in `hello`.

Not offered yet, and answered `ENOSYS` so the space falls back: interactive terminals, app backends, the desktop stream, skills, and file
watches.

## Not in Milestone 1

The Outpost screen lists paired computers (`GET /api/outposts`) and `pim-client` can pair and revoke them; the Outpost engine is
`pim-outpost`, and showing it in the app is Milestone 2b. Also not done: images and attachments in replies and the composer, approvals, message times and hover actions, chat tabs
and folders, and the app's icon.
