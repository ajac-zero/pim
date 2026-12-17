//! pim-sandboxd: a standalone psychoscript sandbox sidecar.
//!
//! Embeds `anomalyco/psychoscript` (pinned to rev `48cdcf4`) behind an axum WebSocket
//! protocol with bidirectional host-tool callbacks, stateless execution, persistent REPL
//! sessions with snapshot save/restore, and per-execution resource limits. See README.md.

pub mod config;
pub mod engine;
pub mod server;
pub mod transform;
