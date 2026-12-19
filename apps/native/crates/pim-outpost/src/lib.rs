//! Pim's Outpost engine in pure Rust.

pub mod control;
pub mod credentials;
pub mod error;
pub mod exec;
pub mod files;
pub mod journal;
pub mod pairing;
pub mod protocol;

/// Milliseconds since the Unix epoch.
pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}
