//! One error type for everything the client does, so the app can tell "sign in again" from "try later".

use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// The server address or another setting is not usable.
    Config(String),
    /// The request never got an answer: DNS, TLS, a refused connection or a timeout.
    Network(String),
    /// Pim answered with a status that is not a success.
    Status { status: u16, message: String },
    /// The token was refused (401, 403 or 410): nothing more is read until the person signs in again.
    Unauthorized { status: u16 },
    /// A write found the file changed since it was read (HTTP 409 with `error: "conflict"`).
    Conflict { current_hash: Option<String> },
    /// Pim answered, but not in a shape this client reads.
    Decode(String),
    /// Reading or writing the credential store or a settings file failed.
    Store(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    /// Whether the credential is no longer accepted, which ends the session.
    pub fn is_unauthorized(&self) -> bool {
        matches!(self, Error::Unauthorized { .. })
    }

    /// A line for the person: the server's own words when it gave any.
    pub fn message(&self) -> String {
        match self {
            Error::Config(m) | Error::Network(m) | Error::Decode(m) | Error::Store(m) => m.clone(),
            Error::Status { message, .. } => message.clone(),
            Error::Unauthorized { .. } => "Pim did not accept this token. Make a new one in Settings → Account.".into(),
            Error::Conflict { .. } => "The file changed since you opened it.".into(),
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message())
    }
}

impl std::error::Error for Error {}

impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Error::Decode(e.to_string())
    }
}
