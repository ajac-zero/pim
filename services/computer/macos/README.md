# Pim Outpost for macOS (Apple Silicon)

Native macOS companion for `services/computer/pim-computer.ts` (macOS 13+ APIs, targeted for Apple Silicon / macOS Tahoe 26.6).

## Architecture

- **`PimOutpostCore`**: Swift library implementing the macOS-native primitives:
  - `ScopedFileAdapter` + `CPosixAt`: descriptor-relative `openat(..., O_NOFOLLOW | O_CLOEXEC)`, `fstatat(..., AT_SYMLINK_NOFOLLOW)`, `mkdirat`, `fchmod`, `fsync`, `renameat`, and `unlinkat` for scoped canvas-app file operations without `realpath`-only checks.
  - `MacOSKeychainStore`: stores per-device `pimc_` credentials in the macOS Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) strictly in-process inside `PimOutpostApp`. At engine launch, the app hands the credential once to the engine over an inherited `stdin` pipe closed immediately after writing — never through argv, environment variables, files, logs, local IPC, or the helper CLI. Note that a same-user process can still read engine process memory or query Keychain items its code signature is permitted to access; this boundary prevents accidental/shell exposure via argv, env, files, logs, local IPC, and the helper CLI, not isolation from arbitrary same-user memory inspection.
  - `LocalIPCServer` / `LocalIPCClient`: Unix domain socket inside a strictly verified `0700` directory (`0600` socket) authenticated via `getpeereid` (`euid == getuid()`) with bounded framing and priority control handling.
  - `PairingClient`: pairs a new Outpost via Milestone 1 `POST /api/outposts` alongside any existing devices and revokes only that device via `DELETE /api/outposts/:id`.
  - `OutpostStateMachine` & `ReceiptJournal`: truthful capability advertisement (`supported`, `enabled`, `permission_blocked`, `temporarily_unavailable`, `disabled`, `unsupported`), local revocation overriding cached server approvals, monotonic session epochs, active task tracking with process-group cancellation, and durable `0600` local receipt journaling (`receipts.jsonl`).
  - `DisplayCoordinateMapper`, `DesktopLeaseManager`, `MediaPlaneFraming`, `MacOSDesktopBridge`, `MacOSDesktopDriver`, `MacOSLiveStreamSession`: ScreenCaptureKit capture & on-demand H.264 streaming (`rcdp.v2` framing compatible with `web/src/lib/computer-screen.ts`), Accessibility (`AXUIElement`) trees, `CGEvent` input with one exclusive mutation lease and held-key release on pause/takeover.
- **`pim-outpost-helper`**: native CLI helper used by `pim-computer.ts` strictly for descriptor-relative file ops (`file-op`) and TCC permission inspection (`permissions`); it never reads or prints Keychain secrets.
- **`PimOutpostApp`**: SwiftUI `MenuBarExtra` menu-bar application showing live status, active task summaries (`Running: …`), enabled `Stop current task` cancellation, and Onboarding, Permissions, Activity, and Settings windows (not a chat client; no privileged root helper).

## Building and Running (Unsigned / Ad-Hoc Development Build)

This milestone ships an unsigned, ad-hoc-signed development build. Apple Developer Program enrollment, Developer ID signing, and notarization are not included.

```sh
# Run Swift unit tests (macOS Apple Silicon)
cd services/computer/macos
swift test

# Build an ad-hoc-signed .app bundle from source
./scripts/build-app.sh --release
```

### Node.js Packaging Note

Normal Mac onboarding should not require Homebrew, manual Node installation, or Docker. To produce a self-contained `.app` bundle with zero external prerequisites, download the official macOS arm64 Node 26 binary and pass `--bundle-node`:

```sh
./scripts/build-app.sh --release --bundle-node /path/to/node-v26-darwin-arm64/bin/node
```

When built from source without `--bundle-node` (for example in a developer checkout), `PimOutpostApp` falls back to Node 22.18+ on `/opt/homebrew/bin/node` or `/usr/local/bin/node`. Note that CI does not bundle or redistribute Node binaries in git.

Because the `.app` is ad-hoc signed rather than notarized, macOS Gatekeeper may prompt on first launch if downloaded from the internet; building locally with `./scripts/build-app.sh` avoids quarantine flags, or use right-click -> Open (or `xattr -dr com.apple.quarantine PimOutpost.app`) for local testing.
