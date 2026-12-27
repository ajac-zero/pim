//! A client of Pim's API with no UI in it: typed REST calls, credentials, the Live protocol and the transcript
//! rules the apps share. `pim-app` draws it; a later Outpost or a command-line tool can use it unchanged.

pub mod api;
pub mod config;
pub mod engine;
pub mod error;
pub mod live;
pub mod mcp;
pub mod model;
pub mod pages;
pub mod store;
pub mod transcript;
pub mod vault;
pub mod view;

pub use api::{Client, Transport, UreqTransport};
pub use config::{Credentials, ServerUrl};
pub use engine::{Engine, Event, Liveness};
pub use error::{Error, Result};

/// Where the token is kept, and which server and token a client uses.
pub mod credentials {
    pub use crate::config::{Credentials, ServerUrl};
    pub use crate::store::{CredentialStore, FileStore, MemoryStore, default_store};
}
