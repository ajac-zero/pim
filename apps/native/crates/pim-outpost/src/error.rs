//! The failure a call answers with: a message and a code like Node's (`ENOENT`) where there is one, as `pim-computer`'s
//! `CallError` is, so the space reads the same replies from this engine.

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

pub type CallResult<T> = Result<T, CallError>;

impl CallError {
    pub fn new(code: &str, message: impl Into<String>) -> CallError {
        CallError { message: message.into(), code: Some(code.to_string()), conflict: None }
    }

    pub fn plain(message: impl Into<String>) -> CallError {
        CallError { message: message.into(), code: None, conflict: None }
    }

    pub fn invalid(message: impl Into<String>) -> CallError {
        CallError::new("EINVAL", message)
    }

    /// The call is not one this engine knows: the space falls back or tells the person to update.
    pub fn unsupported(message: impl Into<String>) -> CallError {
        CallError::new("ENOSYS", message)
    }

    pub fn cancelled(message: impl Into<String>) -> CallError {
        CallError::new("ECANCELED", message)
    }

    /// An I/O failure as the space reads it: its code, and the space's path instead of this machine's.
    pub fn io(error: &std::io::Error, virtual_path: &str) -> CallError {
        let code = errno_name(error);
        let reason = match code.as_deref() {
            Some("ENOENT") => Some("no such file or directory"),
            Some("EEXIST") => Some("file already exists"),
            Some("ENOTDIR") => Some("not a directory"),
            Some("EISDIR") => Some("is a directory"),
            Some("ENOTEMPTY") => Some("directory not empty"),
            Some("EACCES") => Some("permission denied"),
            Some("EPERM") => Some("operation not permitted"),
            Some("ELOOP") => Some("too many levels of symbolic links"),
            _ => None,
        };
        match (code, reason) {
            (Some(code), Some(reason)) => CallError { message: format!("{code}: {reason} '{virtual_path}'"), code: Some(code), conflict: None },
            (code, _) => CallError { message: format!("{error} '{virtual_path}'"), code, conflict: None },
        }
    }

    pub fn to_wire(&self) -> Value {
        let mut out = json!({ "message": self.message });
        if let Some(code) = &self.code {
            out["code"] = json!(code);
        }
        if let Some(conflict) = &self.conflict {
            out["conflict"] = conflict.clone();
        }
        out
    }
}

impl fmt::Display for CallError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CallError {}

impl From<std::io::Error> for CallError {
    fn from(error: std::io::Error) -> CallError {
        CallError::io(&error, "")
    }
}

/// The POSIX name of an error's `errno`, for the codes the space acts on.
pub fn errno_name(error: &std::io::Error) -> Option<String> {
    #[cfg(unix)]
    {
        let name = match error.raw_os_error()? {
            libc::ENOENT => "ENOENT",
            libc::EEXIST => "EEXIST",
            libc::ENOTDIR => "ENOTDIR",
            libc::EISDIR => "EISDIR",
            libc::ENOTEMPTY => "ENOTEMPTY",
            libc::EACCES => "EACCES",
            libc::EPERM => "EPERM",
            libc::ELOOP => "ELOOP",
            libc::EINVAL => "EINVAL",
            libc::EFBIG => "EFBIG",
            libc::ENOSPC => "ENOSPC",
            _ => return None,
        };
        Some(name.to_string())
    }
    #[cfg(not(unix))]
    {
        let _ = error;
        None
    }
}
