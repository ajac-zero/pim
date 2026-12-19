//! Where Pim is, and where this device keeps what it needs between launches.

use std::path::PathBuf;

use crate::error::{Error, Result};

/// The origin of a Pim server, such as `https://pim.example.com`: no path, query or trailing slash.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ServerUrl(String);

impl ServerUrl {
    /// Reads what a person typed. A bare host gets `https://` (`http://` for localhost and private addresses,
    /// where a certificate is unlikely); only http and https are accepted.
    pub fn parse(input: &str) -> Result<ServerUrl> {
        let trimmed = input.trim();
        if trimmed.is_empty() {
            return Err(Error::Config("Enter your Pim's address, such as https://pim.example.com.".into()));
        }
        let with_scheme = if trimmed.contains("://") {
            trimmed.to_string()
        } else {
            let host = trimmed.split(['/', ':']).next().unwrap_or("");
            let local = host == "localhost" || host.starts_with("127.") || host.starts_with("192.168.") || host.starts_with("10.") || host.ends_with(".local");
            format!("{}://{trimmed}", if local { "http" } else { "https" })
        };
        let url = url::Url::parse(&with_scheme).map_err(|_| Error::Config(format!("“{trimmed}” is not an address.")))?;
        if url.scheme() != "http" && url.scheme() != "https" {
            return Err(Error::Config("The address must start with https:// or http://.".into()));
        }
        let host = url.host_str().filter(|h| !h.is_empty()).ok_or_else(|| Error::Config(format!("“{trimmed}” has no host.")))?;
        let mut origin = format!("{}://{host}", url.scheme());
        if let Some(port) = url.port() {
            origin.push_str(&format!(":{port}"));
        }
        Ok(ServerUrl(origin))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// An absolute address on this server: `join("/api/account")`.
    pub fn join(&self, path_and_query: &str) -> String {
        format!("{}{}", self.0, path_and_query)
    }

    /// The Live socket's address (`/api/ws`), on `ws` or `wss` to match the server.
    pub fn live_socket(&self) -> String {
        let rest = self.0.strip_prefix("https://").map(|r| format!("wss://{r}")).unwrap_or_else(|| self.0.replacen("http://", "ws://", 1));
        format!("{rest}/api/ws")
    }

    pub fn is_https(&self) -> bool {
        self.0.starts_with("https://")
    }
}

impl std::fmt::Display for ServerUrl {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// What the client needs to talk to one Pim as one person.
#[derive(Clone, PartialEq, Eq)]
pub struct Credentials {
    pub server: ServerUrl,
    /// A Pim API token, sent as `Authorization: Bearer <token>`.
    pub token: String,
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credentials").field("server", &self.server).field("token", &"<redacted>").finish()
    }
}

impl Credentials {
    pub fn new(server: ServerUrl, token: impl Into<String>) -> Credentials {
        Credentials { server, token: token.into().trim().to_string() }
    }

    pub fn bearer(&self) -> String {
        format!("Bearer {}", self.token)
    }
}

/// The folder this app keeps its settings in: `~/Library/Application Support/Pim` on macOS, `$XDG_CONFIG_HOME/pim`
/// or `~/.config/pim` elsewhere, and `%APPDATA%\Pim` on Windows. `PIM_CONFIG_DIR` overrides it.
pub fn config_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("PIM_CONFIG_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(dir);
    }
    let home = || std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    if cfg!(target_os = "macos") {
        home().join("Library/Application Support/Pim")
    } else if cfg!(target_os = "windows") {
        std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(home).join("Pim")
    } else {
        std::env::var_os("XDG_CONFIG_HOME").filter(|d| !d.is_empty()).map(PathBuf::from).unwrap_or_else(|| home().join(".config")).join("pim")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bare_hosts_get_https_and_local_ones_http() {
        assert_eq!(ServerUrl::parse("pim.example.com").unwrap().as_str(), "https://pim.example.com");
        assert_eq!(ServerUrl::parse("localhost:8787").unwrap().as_str(), "http://localhost:8787");
        assert_eq!(ServerUrl::parse("192.168.1.9:8787/").unwrap().as_str(), "http://192.168.1.9:8787");
    }

    #[test]
    fn paths_queries_and_trailing_slashes_are_dropped() {
        let url = ServerUrl::parse("  https://pim.example.com/chat/abc?x=1#top ").unwrap();
        assert_eq!(url.as_str(), "https://pim.example.com");
        assert_eq!(url.join("/api/account"), "https://pim.example.com/api/account");
    }

    #[test]
    fn other_schemes_and_empty_input_are_refused() {
        assert!(ServerUrl::parse("ftp://pim.example.com").is_err());
        assert!(ServerUrl::parse("   ").is_err());
        assert!(ServerUrl::parse("https://").is_err());
    }

    #[test]
    fn the_live_socket_follows_the_scheme() {
        assert_eq!(ServerUrl::parse("https://pim.example.com").unwrap().live_socket(), "wss://pim.example.com/api/ws");
        assert_eq!(ServerUrl::parse("http://localhost:8787").unwrap().live_socket(), "ws://localhost:8787/api/ws");
    }

    #[test]
    fn credentials_never_print_the_token() {
        let credentials = Credentials::new(ServerUrl::parse("https://pim.example.com").unwrap(), " pim_secret ");
        assert_eq!(credentials.bearer(), "Bearer pim_secret");
        assert!(!format!("{credentials:?}").contains("pim_secret"));
    }
}
