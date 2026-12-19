//! Pim's Outpost in pure Rust: what lets your agents use this computer, once you pair it and while it is connected.
//!
//! It connects out to `<server>/api/computer/connect` with the device's `pimc_` token and answers the server's calls:
//! files, shell commands, the browser, coding workspaces, triggers, and (on macOS) the desktop. It has no Node and no
//! Swift in it. [`Outpost`] is the handle an app holds; everything else is how it keeps its promises:
//!
//! * [`control`] says truthfully what is on and off, pauses, fences stale calls by epoch, and stops exactly the
//!   process groups of the tasks it started;
//! * [`journal`] keeps a private receipt of what was done;
//! * [`session`] is the wire protocol;
//! * [`tools`] and [`triggers`] are what the calls do;
//! * [`platform`] is the thin part only an operating system can answer.

pub mod control;
pub mod credentials;
pub mod error;
pub mod journal;
pub mod logs;
pub mod outpost;
pub mod pairing;
pub mod paths;
pub mod platform;
pub mod redact;
pub mod session;
pub mod settings;
pub mod shellenv;
pub mod tools;
pub mod triggers;

pub use control::{Availability, Capability, Control, Status};
pub use credentials::{DeviceCredential, DeviceStore, FileDeviceStore, MemoryDeviceStore};
pub use error::{CallError, Error, Result};
pub use outpost::{CapabilityRow, LinkState, Outpost, OutpostConfig, Snapshot};
pub use platform::{Pane, PermissionState, Platform};
