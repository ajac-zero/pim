//! The Pim Outpost engine in pure Rust: it connects a computer to a Pim as `pim-computer` does, answers the space's calls (files, shell,
//! browser, coding workspaces, triggers, and on macOS the desktop), and keeps the person in control of all of it. No UI is in it: the app
//! reads its [`events`] and [`control`] and draws them.

pub mod browser;
pub mod coding;
pub mod control;
pub mod credentials;
pub mod desktop;
pub mod env;
pub mod error;
pub mod events;
pub mod exec;
pub mod files;
pub mod journal;
pub mod link;
pub mod outpost;
pub mod pairing;
pub mod platform;
pub mod protocol;
pub mod redact;
pub mod scoped;
pub mod triggers;
pub mod ws;

pub use control::{Availability, Capability, CapabilityState, CapabilityStatus, Control};
pub use credentials::{DeviceCredentials, DeviceStore, FileDeviceStore, MemoryDeviceStore};
pub use error::{CallError, CallResult};
pub use events::{ConnectionState, Event, Snapshot};
pub use outpost::{Backoff, Outpost, OutpostConfig};
