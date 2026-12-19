#!/usr/bin/env bash
# Type-checks (and lints) pim-outpost's macOS code from any machine: the Keychain store, the TCC permission checks, the
# CoreGraphics capture, the Accessibility reads and the CGEvent input, all for aarch64-apple-darwin.
#
# The whole workspace cannot be cross-checked from Linux, because `ring` (via rustls) compiles C and needs a macOS toolchain.
# So this builds a throwaway crate in target/macos-ffi-check that includes the real source files of pim-outpost's
# platform layer by path, beside a stand-in for the few names they use from pim-client. On a Mac, `cargo check --workspace`
# does the same job directly.
#
#   scripts/check-macos-ffi.sh            cargo check, then cargo clippy -D warnings
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
src="$root/crates/pim-outpost/src"
work="$root/target/macos-ffi-check"
target="${TARGET:-aarch64-apple-darwin}"

rustup target add "$target" >/dev/null
rm -rf "$work"
mkdir -p "$work/src" "$work/pim-client/src"
cp "$root/rust-toolchain.toml" "$work/"

cat > "$work/Cargo.toml" <<TOML
[package]
name = "macos-ffi-check"
version = "0.0.0"
edition = "2024"
publish = false

[workspace]

[dependencies]
pim-client = { path = "pim-client" }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
uuid = { version = "1", features = ["v4"] }
base64 = "0.22"
libc = "0.2"
security-framework = "3"
core-foundation = "0.10"
core-foundation-sys = "0.8"
core-graphics = "0.25"
foreign-types = "0.5"
TOML

cat > "$work/pim-client/Cargo.toml" <<'TOML'
[package]
name = "pim-client"
version = "0.0.0"
edition = "2024"
TOML

cat > "$work/pim-client/src/lib.rs" <<'RUST'
//! Only the names pim-outpost's platform layer reaches for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    Store(String),
    Network(String),
    Other(String),
}
impl Error {
    pub fn message(&self) -> String {
        String::new()
    }
}
pub type Result<T> = std::result::Result<T, Error>;
pub mod config {
    pub struct ServerUrl(String);
    impl ServerUrl {
        pub fn parse(s: &str) -> crate::Result<ServerUrl> {
            Ok(ServerUrl(s.into()))
        }
        pub fn as_str(&self) -> &str {
            &self.0
        }
    }
    pub fn config_dir() -> std::path::PathBuf {
        std::path::PathBuf::from(".")
    }
}
pub mod store {
    pub fn write_private(_: &std::path::Path, _: &[u8]) -> crate::Result<()> {
        Ok(())
    }
}
RUST

cat > "$work/src/lib.rs" <<RUST
#![allow(dead_code)]
#[path = "$src/error.rs"]
pub mod error;
#[path = "$src/control.rs"]
pub mod control;
#[path = "$src/credentials.rs"]
pub mod credentials;
#[path = "$src/paths.rs"]
pub mod paths;
#[path = "$src/shellenv.rs"]
pub mod shellenv;
pub mod tools {
    #[path = "$src/tools/desktop.rs"]
    pub mod desktop;
    pub mod files {
        pub fn hex(bytes: &[u8]) -> String {
            bytes.iter().map(|b| format!("{b:02x}")).collect()
        }
    }
}
pub mod platform {
    #[path = "$src/platform/mod.rs"]
    mod inner;
    pub use inner::*;
}
RUST

cd "$work"
cargo check --target "$target"
cargo clippy --target "$target" -- -D warnings
echo "pim-outpost's macOS code type-checks and lints clean for $target."
