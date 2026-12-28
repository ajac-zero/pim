//! Remote MCP servers as Pim keeps them: the person's connections (`/api/mcp`), the directory they connect from
//! (`/api/app-directory`), connecting and disconnecting one, and what each of its tools does
//! (`/api/permissions?agent=`). Shapes follow `packages/server/src/connector-service.ts`. Pim offers no call that
//! checks a server live or rediscovers its tools on demand: state and tools are what it recorded last.

use serde::Deserialize;
use serde_json::json;

use crate::api::{Client, Method, encode, not_allowed};
use crate::error::Result;

/// One of the person's connections (`GET /api/mcp`).
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedMcp {
    pub id: String,
    /// The directory entry it connects, by its `ref`; `None` for one this Pim does not offer.
    #[serde(default)]
    pub app: Option<String>,
    #[serde(default)]
    pub name: String,
    /// Empty for a connector Pim implements itself, which is not an MCP server.
    #[serde(default)]
    pub url: Option<String>,
    /// `ready`, `authenticating` or `failed`.
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub error: Option<String>,
    /// Where to sign in, while it waits for the person to.
    #[serde(default)]
    pub auth_url: Option<String>,
    /// The ids of the agents that work with it.
    #[serde(default)]
    pub agents: Vec<String>,
    #[serde(default)]
    pub tools: Vec<McpTool>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct McpTool {
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpState {
    Ready,
    SigningIn,
    Failed,
    Connecting,
}

impl McpState {
    pub fn label(self) -> &'static str {
        match self {
            McpState::Ready => "Connected",
            McpState::SigningIn => "Waiting for you to sign in",
            McpState::Failed => "Couldn't connect",
            McpState::Connecting => "Connecting",
        }
    }
}

impl ConnectedMcp {
    pub fn is_mcp(&self) -> bool {
        self.url.as_deref().is_some_and(|u| !u.is_empty())
    }

    pub fn state(&self) -> McpState {
        match self.state.as_str() {
            "ready" => McpState::Ready,
            "authenticating" => McpState::SigningIn,
            "failed" => McpState::Failed,
            _ => McpState::Connecting,
        }
    }

    pub fn title(&self) -> &str {
        if self.name.is_empty() { &self.id } else { &self.name }
    }

    /// The server's host alone: an address can carry a token in its path or query.
    pub fn host(&self) -> String {
        host_of(self.url.as_deref().unwrap_or(""))
    }
}

/// An address without anything that could be a secret.
pub fn host_of(address: &str) -> String {
    let Ok(url) = url::Url::parse(address) else { return String::new() };
    match (url.host_str(), url.port()) {
        (Some(host), Some(port)) => format!("{host}:{port}"),
        (Some(host), None) => host.to_string(),
        (None, _) => String::new(),
    }
}

/// A connector this Pim offers (`GET /api/app-directory`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DirectoryApp {
    #[serde(rename = "ref")]
    pub app_ref: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// Its MCP server; `None` for a connector Pim implements itself.
    #[serde(default)]
    pub url: Option<String>,
}

/// How a connect stands (`POST /api/mcp`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConnect {
    pub id: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub auth_url: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

/// What one tool of a connection is, as the permissions screen describes it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
    /// The connection's id; `None` for Pim's own tools.
    #[serde(default)]
    pub app: Option<String>,
    pub tool: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub destructive: bool,
}

/// `text` with what looks like a credential replaced, for a server's error that may echo one: bearer tokens, known key
/// prefixes, `name=value` secrets, and the user info and query of an address.
pub fn redact(text: &str) -> String {
    const PREFIXES: [&str; 8] = ["pim_", "pimc_", "sk-", "ghp_", "gho_", "github_pat_", "xox", "eyJ"];
    const NAMES: [&str; 4] = ["token", "secret", "password", "key"];
    let mut bearer = false;
    text.split_inclusive(char::is_whitespace)
        .map(|piece| {
            let word = piece.trim_end();
            let space = &piece[word.len()..];
            let bare = word.trim_matches(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'));
            let after_bearer = std::mem::replace(&mut bearer, bare.eq_ignore_ascii_case("bearer"));
            let clean = if (after_bearer && bare.len() >= 8) || (bare.len() >= 16 && PREFIXES.iter().any(|p| bare.starts_with(p))) {
                "[REDACTED]".to_string()
            } else if let Some((scheme, rest)) = word.split_once("://") {
                let (address, secret) = match rest.find(['?', '#']) {
                    Some(at) => (&rest[..at], "?[REDACTED]"),
                    None => (rest, ""),
                };
                let end = address.find('/').unwrap_or(address.len());
                let address = match address[..end].rfind('@') {
                    Some(at) => format!("[REDACTED]{}", &address[at..]),
                    None => address.to_string(),
                };
                format!("{scheme}://{address}{secret}")
            } else if let Some((name, _)) =
                word.split_once('=').filter(|(name, value)| !value.is_empty() && NAMES.iter().any(|n| name.to_ascii_lowercase().contains(n)))
            {
                format!("{name}=[REDACTED]")
            } else {
                word.to_string()
            };
            clean + space
        })
        .collect()
}

impl Client {
    /// The person's connections, MCP servers and Pim's own connectors alike.
    pub fn mcp_servers(&self) -> Result<Vec<ConnectedMcp>> {
        #[derive(Deserialize)]
        struct Body {
            #[serde(default)]
            servers: Vec<ConnectedMcp>,
        }
        Ok(self.call::<Body>(Method::Get, "/api/mcp", None)?.servers)
    }

    pub fn app_directory(&self) -> Result<Vec<DirectoryApp>> {
        #[derive(Deserialize)]
        struct Body {
            apps: Vec<DirectoryApp>,
        }
        Ok(self.call::<Body>(Method::Get, "/api/app-directory", None)?.apps)
    }

    /// Connects a directory entry. A failed or unfinished connection to it is replaced by a new one, so nothing set on
    /// the old one carries over.
    pub fn connect_mcp(&self, app_ref: &str) -> Result<McpConnect> {
        self.call(Method::Post, "/api/mcp", Some(&json!({ "app": app_ref }))).map_err(not_allowed)
    }

    pub fn disconnect_mcp(&self, id: &str) -> Result<()> {
        self.call::<serde_json::Value>(Method::Delete, &format!("/api/mcp/{}", encode(id)), None).map(|_| ()).map_err(not_allowed)
    }

    /// Every connection's tools, described as `agent` has them.
    pub fn mcp_tool_info(&self, agent: &str) -> Result<Vec<McpToolInfo>> {
        #[derive(Deserialize)]
        struct Body {
            tools: Vec<McpToolInfo>,
        }
        Ok(self.call::<Body>(Method::Get, &format!("/api/permissions?agent={}", encode(agent)), None)?.tools)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_servers_host_is_ever_shown() {
        assert_eq!(host_of("https://user:hunter2@mcp.example.com:8443/t/abc?key=1"), "mcp.example.com:8443");
        assert_eq!(host_of("https://mcp.example.com/sse#secret"), "mcp.example.com");
        assert_eq!(host_of("not an address"), "");
    }

    #[test]
    fn a_servers_error_keeps_its_words_and_loses_its_credentials() {
        let said = redact("401 from https://u:pw@mcp.test/x?access_token=abc123: Bearer abcdefghij rejected\nkey=hunter2 sk-proj-0123456789abcdef");
        assert_eq!(said, "401 from https://[REDACTED]@mcp.test/x?[REDACTED] Bearer [REDACTED] rejected\nkey=[REDACTED] [REDACTED]");
        assert_eq!(redact("The token expired. Connect it again."), "The token expired. Connect it again.");
    }
}
