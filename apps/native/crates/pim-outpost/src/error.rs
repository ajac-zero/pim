//! The two kinds of failure in the engine: one a tool call answers the server with (a [`CallError`], which carries a
//! Node-style code such as `ENOENT` so the server's own handling keeps working), and one that stops the engine itself.

use std::fmt;

use serde_json::Value;

/// A failure the server gets back in a `reply`: a message, a code like Node's (`ENOENT`) where there is one, and for a
/// conditional write the conflict it found.
#[derive(Debug, Clone, PartialEq)]
pub struct CallError {
    pub message: String,
    pub code: Option<String>,
    pub conflict: Option<Value>,
}

pub type CallResult<T = Value> = std::result::Result<T, CallError>;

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

    /// The `error` member of a reply frame.
    pub fn to_json(&self) -> Value {
        let mut error = serde_json::Map::new();
        error.insert("message".into(), Value::String(self.message.clone()));
        if let Some(code) = &self.code {
            error.insert("code".into(), Value::String(code.clone()));
        }
        if let Some(conflict) = &self.conflict {
            error.insert("conflict".into(), conflict.clone());
        }
        Value::Object(error)
    }

    pub fn is_cancelled(&self) -> bool {
        self.code.as_deref() == Some("ECANCELED")
    }
}

impl fmt::Display for CallError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CallError {}

/// Describes an I/O error the way Node does (`ENOENT: no such file or directory, open '/workspace/a'`), with the
/// space's path instead of this machine's, so the server and the agent read the same words from any Outpost.
pub fn from_io(error: &std::io::Error, syscall: &str, virtual_path: &str) -> CallError {
    let (code, reason) = match error.raw_os_error() {
        Some(libc::ENOENT) => ("ENOENT", "no such file or directory"),
        Some(libc::EEXIST) => ("EEXIST", "file already exists"),
        Some(libc::ENOTDIR) => ("ENOTDIR", "not a directory"),
        Some(libc::EISDIR) => ("EISDIR", "is a directory"),
        Some(libc::ENOTEMPTY) => ("ENOTEMPTY", "directory not empty"),
        Some(libc::EACCES) => ("EACCES", "permission denied"),
        Some(libc::EPERM) => ("EPERM", "operation not permitted"),
        Some(libc::ELOOP) => ("ELOOP", "too many symbolic links encountered"),
        _ => match error.kind() {
            std::io::ErrorKind::NotFound => ("ENOENT", "no such file or directory"),
            std::io::ErrorKind::AlreadyExists => ("EEXIST", "file already exists"),
            std::io::ErrorKind::PermissionDenied => ("EACCES", "permission denied"),
            _ => return CallError::plain(format!("{error}")),
        },
    };
    CallError::new(format!("{code}: {reason}, {syscall} '{virtual_path}'"), code)
}

/// What stops or fails the engine as a whole: setting up, pairing, the connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// This computer is not paired with a Pim.
    NotPaired,
    /// The engine could not be set up or a setting is not usable.
    Config(String),
    /// A credential store failed.
    Store(String),
    /// The server could not be reached, or refused the connection.
    Network(String),
    /// The server no longer accepts this device's token (it was revoked).
    Unauthorized,
    /// Another computer connected with this token.
    Replaced,
    /// Pairing with `pim-client` failed.
    Pairing(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::NotPaired => f.write_str("This computer is not paired with a Pim yet."),
            Error::Config(m) | Error::Store(m) | Error::Network(m) | Error::Pairing(m) => f.write_str(m),
            Error::Unauthorized => f.write_str("Pim no longer accepts this computer's token. It was probably removed from Pim: set it up again."),
            Error::Replaced => f.write_str("Another computer connected with this token, so this one stopped."),
        }
    }
}

impl std::error::Error for Error {}

impl From<pim_client::Error> for Error {
    fn from(e: pim_client::Error) -> Error {
        match e {
            pim_client::Error::Store(m) => Error::Store(m),
            pim_client::Error::Network(m) => Error::Network(m),
            other => Error::Pairing(other.message()),
        }
    }
}
