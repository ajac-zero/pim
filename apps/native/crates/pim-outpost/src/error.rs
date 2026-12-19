//! What a call can fail with, in the shape the space reads: a message, a Node-style code (`ENOENT`, `EACCES`, `ECANCELED`)
//! and, for a conditional write that lost, the file's current state.

use std::fmt;

use serde_json::{Value, json};

/// A failure the space gets back in a `reply`.
#[derive(Debug, Clone, PartialEq)]
pub struct CallError {
    pub message: String,
    pub code: Option<String>,
    /// Set when a write's condition was not met: the space turns it into a typed conflict.
    pub conflict: Option<Value>,
}

pub type CallResult = std::result::Result<Value, CallError>;

impl CallError {
    pub fn new(message: impl Into<String>, code: &str) -> CallError {
        CallError { message: message.into(), code: Some(code.to_string()), conflict: None }
    }

    pub fn plain(message: impl Into<String>) -> CallError {
        CallError { message: message.into(), code: None, conflict: None }
    }

    pub fn conflict(message: impl Into<String>, conflict: Value) -> CallError {
        CallError { message: message.into(), code: Some("conflict".into()), conflict: Some(conflict) }
    }

    pub fn invalid(message: impl Into<String>) -> CallError {
        CallError::new(message, "EINVAL")
    }

    pub fn unsupported(message: impl Into<String>) -> CallError {
        CallError::new(message, "ENOSYS")
    }

    pub fn cancelled(reason: &str) -> CallError {
        CallError::new(reason, "ECANCELED")
    }

    /// The `error` object of a reply frame.
    pub fn to_json(&self) -> Value {
        let mut out = json!({ "message": self.message });
        if let Some(code) = &self.code {
            out["code"] = json!(code);
        }
        if let Some(conflict) = &self.conflict {
            out["conflict"] = conflict.clone();
        }
        out
    }

    /// A filesystem error as the space reads one: Node's code, and the space's path instead of this machine's.
    pub fn from_io(error: &std::io::Error, virtual_path: &str) -> CallError {
        use std::io::ErrorKind::*;
        let (code, reason) = match error.kind() {
            NotFound => ("ENOENT", "no such file or directory"),
            AlreadyExists => ("EEXIST", "file already exists"),
            PermissionDenied => ("EACCES", "permission denied"),
            NotADirectory => ("ENOTDIR", "not a directory"),
            IsADirectory => ("EISDIR", "is a directory"),
            DirectoryNotEmpty => ("ENOTEMPTY", "directory not empty"),
            _ => match error.raw_os_error() {
                Some(libc::ELOOP) => ("ELOOP", "too many levels of symbolic links"),
                Some(libc::EPERM) => ("EPERM", "operation not permitted"),
                Some(libc::EISDIR) => ("EISDIR", "is a directory"),
                Some(libc::ENOTDIR) => ("ENOTDIR", "not a directory"),
                Some(libc::EXDEV) => ("EXDEV", "cross-device link"),
                _ => return CallError::new(format!("{error} '{virtual_path}'"), "EIO"),
            },
        };
        CallError::new(format!("{code}: {reason} '{virtual_path}'"), code)
    }
}

impl fmt::Display for CallError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CallError {}

/// Anything the engine does outside a call: pairing, storing credentials, starting up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// A setting is not usable.
    Config(String),
    /// Pim could not be reached, or refused.
    Network(String),
    /// Pim refused the credential (401, 403 or 410).
    Unauthorized,
    /// The device credential store failed.
    Store(String),
    /// Pairing was refused or its answer was not understood.
    Pairing(String),
    Io(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Config(m) | Error::Network(m) | Error::Store(m) | Error::Pairing(m) | Error::Io(m) => f.write_str(m),
            Error::Unauthorized => f.write_str("Pim did not accept this credential."),
        }
    }
}

impl std::error::Error for Error {}

impl From<pim_client::Error> for Error {
    fn from(e: pim_client::Error) -> Self {
        match e {
            pim_client::Error::Unauthorized { .. } => Error::Unauthorized,
            pim_client::Error::Config(m) => Error::Config(m),
            pim_client::Error::Store(m) => Error::Store(m),
            other => Error::Network(other.message()),
        }
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e.to_string())
    }
}

impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Error::Io(e.to_string())
    }
}
