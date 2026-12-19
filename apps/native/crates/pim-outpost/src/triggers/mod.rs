//! Triggers on this computer: the `triggers.v1` runtime that runs a space's `poll` and `stream` sources here, under
//! the person's grant of exactly each, and carries what they observe to the space over the Outpost's own connection.

pub mod observers;
pub mod protocol;
pub mod runtime;
pub mod spool;

pub use runtime::{Options, TriggersRuntime};
