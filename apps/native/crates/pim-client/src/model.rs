//! The shapes Pim's API speaks, as the web app reads them (`web/src/lib/pim-api.ts`, `live-view.ts`,
//! `packages/shared/src/transcript.ts`). Every field the server may leave out is optional or defaulted, so a newer
//! server's extra fields and an older one's missing fields never break reading a page.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use crate::pages::*;

// ---- account ----

/// Who the token belongs to, from `GET /api/account` (either of the shapes the server has answered with).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Account {
    pub username: Option<String>,
    pub owner_id: Option<String>,
    pub role: Option<String>,
}

impl Account {
    pub fn from_json(value: &Value) -> Account {
        // `{ username, ownerId, role, … }` or `{ account: { … }, principal: { … } }`.
        let flat = if value.get("account").map(Value::is_object).unwrap_or(false) { &value["account"] } else { value };
        let text = |key: &str, alt: &str| flat.get(key).or_else(|| flat.get(alt)).and_then(Value::as_str).map(str::to_string);
        Account { username: text("username", "name"), owner_id: text("ownerId", "owner_id"), role: text("role", "role") }
    }

    /// What the app shows for the person: the username, else a plain "Signed in".
    pub fn display_name(&self) -> String {
        self.username.clone().unwrap_or_else(|| "Signed in".into())
    }
}

// ---- sidebar ----

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentRef {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub temporary: bool,
}

/// A chat's own model choice, as its sidebar summary carries it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChosenModel {
    pub model: ModelInfo,
    #[serde(default, rename = "override")]
    pub overridden: bool,
}

/// A row of the sidebar snapshot or of a live `sidebar.summary` event.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarRow {
    pub chat_id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub busy: bool,
    #[serde(default)]
    pub unread: bool,
    #[serde(default)]
    pub stalled: bool,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub summary: Option<Value>,
}

/// A chat as the sidebar lists it: the row with its summary read out.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Session {
    pub id: String,
    pub title: Option<String>,
    pub busy: bool,
    pub unread: bool,
    pub stalled: bool,
    pub updated_at: i64,
    pub created_at: i64,
    pub response_at: Option<i64>,
    pub done: bool,
    pub tags: Vec<String>,
    pub agent: Option<AgentRef>,
    pub model: Option<ChosenModel>,
    pub thinking_level: Option<String>,
    pub context_tokens: Option<i64>,
    /// The model that last answered, whose window Pim measures the context against.
    pub context_model: Option<ModelRef>,
    pub compacting: bool,
    /// The chat an agent started this one from, for a task.
    pub started_by: Option<String>,
}

impl Session {
    pub fn from_row(row: &SidebarRow) -> Session {
        let summary = row.summary.clone().unwrap_or(Value::Null);
        let get = |key: &str| summary.get(key);
        let tags = get("tags").and_then(Value::as_array).map(|a| a.iter().filter_map(|t| t.as_str().map(str::to_string)).collect()).unwrap_or_default();
        Session {
            id: row.chat_id.clone(),
            title: row.title.clone(),
            busy: row.busy,
            unread: row.unread,
            stalled: row.stalled,
            updated_at: row.updated_at,
            created_at: get("createdAt").and_then(Value::as_i64).unwrap_or(row.updated_at),
            response_at: get("responseAt").and_then(Value::as_i64),
            // `archived` is what a row projected before Done says.
            done: get("done").or_else(|| get("archived")).and_then(Value::as_bool).unwrap_or(false),
            tags,
            agent: get("agent").and_then(|a| serde_json::from_value(a.clone()).ok()),
            model: get("model").and_then(|m| serde_json::from_value(m.clone()).ok()),
            thinking_level: get("thinkingLevel").and_then(Value::as_str).map(str::to_string),
            context_tokens: get("contextTokens").and_then(Value::as_i64),
            context_model: get("contextModel").and_then(|m| serde_json::from_value(m.clone()).ok()),
            compacting: get("compacting").and_then(Value::as_bool).unwrap_or(false),
            started_by: get("startedBy").and_then(|s| s.get("session")).and_then(Value::as_str).map(str::to_string),
        }
    }

    /// What the sidebar shows when a chat has no title yet.
    pub fn display_title(&self) -> &str {
        self.title.as_deref().filter(|t| !t.trim().is_empty()).unwrap_or("New chat")
    }

    /// A live row carries no agent or own model when the server had none to say; keep what the list already knew.
    pub fn merged_over(mut self, before: Option<&Session>) -> Session {
        if let Some(before) = before {
            if self.agent.is_none() {
                self.agent = before.agent.clone();
            }
            if self.model.is_none() {
                self.model = before.model.clone();
            }
            if self.thinking_level.is_none() {
                self.thinking_level = before.thinking_level.clone();
            }
            if self.tags.is_empty() {
                self.tags = before.tags.clone();
            }
            if self.created_at == 0 {
                self.created_at = before.created_at;
            }
        }
        self
    }
}

/// A coding thread in the sidebar snapshot (`coding` list of `GET /api/snapshot/sidebar`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodingRow {
    pub thread_id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub harness: Option<String>,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub unread: bool,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarPage {
    #[serde(default)]
    pub sessions: Vec<SidebarRow>,
    #[serde(default)]
    pub coding: Vec<CodingRow>,
    #[serde(default)]
    pub next_after: Option<String>,
    #[serde(default)]
    pub live_cursor: Option<String>,
}

// ---- transcript ----

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(tag = "type")]
pub enum MessagePart {
    #[serde(rename = "text")]
    Text { text: String },
    #[serde(rename = "thinking")]
    Thinking { text: String },
    #[serde(rename = "tool-call")]
    ToolCall {
        id: String,
        name: String,
        #[serde(default)]
        arguments: Value,
    },
    #[serde(rename = "tool-result")]
    ToolResult {
        id: String,
        #[serde(default)]
        name: String,
        #[serde(default)]
        content: Vec<Value>,
        #[serde(default)]
        error: bool,
        #[serde(default)]
        details: Option<Value>,
    },
    #[serde(rename = "image")]
    Image {
        #[serde(default, rename = "mimeType")]
        mime_type: Option<String>,
        /// Where Pim keeps a sent picture (`/api/images/…`).
        #[serde(default)]
        url: Option<String>,
        /// A picture not yet sent is inline, in base64.
        #[serde(default)]
        data: Option<String>,
    },
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
    Tool,
    Notice,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageUsage {
    #[serde(default)]
    pub input: u64,
    #[serde(default)]
    pub output: u64,
    #[serde(default)]
    pub cache_read: u64,
    #[serde(default)]
    pub cache_write: u64,
    /// Optional dollar cost of this turn/message when reported by the server.
    #[serde(default)]
    pub cost: Option<f64>,
    #[serde(default)]
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub role: Role,
    #[serde(default)]
    pub parts: Vec<MessagePart>,
    #[serde(default)]
    pub timestamp: i64,
    #[serde(default)]
    pub stop_reason: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub compaction: bool,
    #[serde(default)]
    pub direct_reply: bool,
    #[serde(default)]
    pub steer_queued: bool,
    /// The answer is still being written (snapshot rows and live partials say so).
    #[serde(default)]
    pub partial: bool,
    /// What Pim kept of this message's ```ui blocks, by block id.
    #[serde(default)]
    pub ui_state: Option<Value>,
    /// Optional per-message token usage and dollar cost.
    #[serde(default)]
    pub usage: Option<MessageUsage>,
    /// Optional direct dollar cost field on a message.
    #[serde(default)]
    pub cost: Option<f64>,
}

impl Message {
    /// The message's text parts joined as the chat draws them.
    pub fn text(&self) -> String {
        self.parts.iter().filter_map(|p| if let MessagePart::Text { text } = p { Some(text.as_str()) } else { None }).collect::<Vec<_>>().join("\n\n")
    }

    /// The per-message dollar cost if present in either `cost` or `usage`.
    pub fn cost_usd(&self) -> Option<f64> {
        self.cost.or_else(|| self.usage.as_ref().and_then(|u| u.cost.or(u.cost_usd))).filter(|c| c.is_finite() && *c >= 0.0)
    }
}

/// A message the person sent while the agent was at work, waiting behind the run (pi's inbox item).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Queued {
    pub id: i64,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub content: Value,
}

impl Queued {
    /// The person's own words: without the block of file changes Pim puts before them.
    pub fn text(&self) -> String {
        match &self.content {
            Value::String(s) => s.clone(),
            Value::Array(parts) => parts
                .iter()
                .filter_map(|p| p.get("text").and_then(Value::as_str))
                .filter(|text| !text.starts_with(crate::transcript::FILE_CHANGES))
                .collect::<Vec<_>>()
                .join("\n"),
            _ => String::new(),
        }
    }

    /// How many pictures wait with it.
    pub fn images(&self) -> usize {
        let parts = self.content.as_array().map(Vec::as_slice).unwrap_or_default();
        parts.iter().filter(|p| p.get("type").and_then(Value::as_str) == Some("image")).count()
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatPage {
    #[serde(default)]
    pub messages: Vec<Message>,
    #[serde(default)]
    pub queue: Vec<Queued>,
    #[serde(default)]
    pub next_before: Option<String>,
    #[serde(default)]
    pub live_cursor: Option<String>,
}

// ---- agents and models ----

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub provider: String,
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub images: bool,
    /// The reasoning efforts the model takes natively, least to most; empty when it has no choice to offer.
    #[serde(default)]
    pub thinking_levels: Vec<String>,
    /// How many tokens the model's context holds, when Pim says.
    #[serde(default)]
    pub context_window: Option<i64>,
}

impl ModelInfo {
    pub fn display_name(&self) -> &str {
        if self.name.is_empty() { &self.id } else { &self.name }
    }
}

/// What an agent's `icon` field carries in Pim's API: a numeric version timestamp (from
/// `GET /api/agents`), a boolean flag, or a direct path/URL/object-key string.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentIcon {
    /// Uploaded icon version timestamp (`GET /api/agents` sends `ms(updatedAt)`).
    Version(i64),
    /// Direct API path, `/workspace/...` path, object key, or external HTTP(S) URL.
    Ref(String),
}

/// Resolved fetch target for an agent's image icon.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentIconSource {
    /// Relative path on this Pim server, fetched with Bearer authentication.
    PimApi(String),
    /// External HTTP(S) image URL, fetched without the Pim Bearer token.
    ExternalUrl(String),
}

fn deserialize_agent_icon<'de, D>(deserializer: D) -> std::result::Result<Option<AgentIcon>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value: Option<Value> = Option::deserialize(deserializer)?;
    let Some(value) = value else {
        return Ok(None);
    };
    match value {
        Value::Null => Ok(None),
        Value::Bool(true) => Ok(Some(AgentIcon::Version(1))),
        Value::Bool(false) => Ok(None),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(Some(AgentIcon::Version(i)))
            } else if let Some(u) = n.as_u64() {
                Ok(Some(AgentIcon::Version(u.min(i64::MAX as u64) as i64)))
            } else {
                Ok(None)
            }
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() { Ok(None) } else { Ok(Some(AgentIcon::Ref(trimmed.to_string()))) }
        }
        _ => Ok(None),
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub instructions: String,
    #[serde(default)]
    pub model: Option<ModelRef>,
    #[serde(default, deserialize_with = "deserialize_agent_icon")]
    pub icon: Option<AgentIcon>,
    #[serde(default, alias = "emoji")]
    pub symbol: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub default: bool,
}

impl Agent {
    /// Resolves how to fetch this agent's real image icon, if it has one.
    ///
    /// Pim's `GET /api/agents` returns `icon: <updatedAtMs>` when an uploaded image exists and
    /// serves it at `/api/agents/<id>/icon?v=<updatedAtMs>` (requiring Bearer auth). Direct
    /// `/api/...` paths, `/workspace/...` files, object keys, and external `https://` URLs are
    /// also resolved cleanly; unsafe schemes or traversal paths are refused.
    pub fn icon_source(&self) -> Option<AgentIconSource> {
        let icon = self.icon.as_ref()?;
        match icon {
            AgentIcon::Version(v) => Some(AgentIconSource::PimApi(format!("/api/agents/{}/icon?v={v}", crate::api::encode(&self.id)))),
            AgentIcon::Ref(raw) => {
                let s = raw.trim();
                if s.is_empty() || s.chars().any(char::is_control) {
                    return None;
                }
                if s.starts_with("https://") || s.starts_with("http://") {
                    if s.chars().any(char::is_whitespace) {
                        return None;
                    }
                    return Some(AgentIconSource::ExternalUrl(s.to_string()));
                }
                if s.starts_with("/api/") && !s.contains("..") && !s.starts_with("//") {
                    return Some(AgentIconSource::PimApi(s.to_string()));
                }
                if s.starts_with("/workspace/") && !s.split('/').any(|part| part == "..") {
                    return Some(AgentIconSource::PimApi(format!("/api/files/content?path={}", crate::api::encode(s))));
                }
                if s.contains("..") || s.starts_with('/') || s.contains("://") || s.starts_with("data:") || s.starts_with("javascript:") {
                    return None;
                }
                Some(AgentIconSource::PimApi(format!("/api/agents/{}/icon?v={}", crate::api::encode(&self.id), crate::api::encode(s))))
            }
        }
    }

    /// Returns this agent's emoji badge when `symbol`/`emoji` holds a real Unicode emoji rather
    /// than an ASCII named-icon slug (such as `"rocket"` or `"bot"`).
    pub fn emoji(&self) -> Option<&str> {
        self.symbol.as_deref().map(str::trim).filter(|s| !s.is_empty() && !s.is_ascii())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ModelRef {
    pub provider: String,
    pub id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ModelSettings {
    /// The model of agents that have none of their own.
    pub model: ModelInfo,
    #[serde(default)]
    pub choices: Vec<ModelInfo>,
    /// The providers the person added, and those an admin shared with everyone.
    #[serde(default)]
    pub providers: Vec<ModelProvider>,
    #[serde(default)]
    pub chatgpt: Option<ChatGpt>,
}

impl ModelSettings {
    pub fn model_providers(&self) -> ModelProviders {
        ModelProviders { added: self.providers.clone(), chatgpt: self.chatgpt.as_ref().is_some_and(|c| c.connected) }
    }
}

/// Whether the person's ChatGPT subscription is signed in.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ChatGpt {
    #[serde(default)]
    pub connected: bool,
}

/// One of `/api/model`'s `providers`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ModelProvider {
    /// What a choice's `provider` says: `own:<id>` or `shared:<id>`.
    pub provider: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub shared: bool,
}

/// Who serves each model, by name.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ModelProviders {
    pub added: Vec<ModelProvider>,
    /// Signed in to ChatGPT, whose plan then serves the `openai` models.
    pub chatgpt: bool,
}

impl ModelProviders {
    /// The row a choice's `provider` names. A provider an admin shared is also offered under its bare id.
    fn row(&self, provider: &str) -> Option<&ModelProvider> {
        self.added.iter().find(|p| p.provider == provider).or_else(|| self.added.iter().find(|p| p.id == provider))
    }

    /// The short name shown beside a model to say who serves it.
    pub fn name(&self, provider: &str) -> String {
        if let Some(row) = self.row(provider).filter(|r| !r.name.trim().is_empty()) {
            // The person's own provider and a shared one may be called the same.
            let namesake = row.shared && self.added.iter().any(|p| !p.shared && p.name == row.name);
            return if namesake { format!("{} (shared)", row.name) } else { row.name.clone() };
        }
        match provider {
            "openai" if self.chatgpt => "ChatGPT".into(),
            "openai-codex" => "ChatGPT".into(),
            "openai" => "OpenAI".into(),
            "anthropic" => "Anthropic".into(),
            "google" => "Google".into(),
            "gateway" => "Gateway".into(),
            "cloudflare" => "Cloudflare".into(),
            other => other.strip_prefix("own:").or_else(|| other.strip_prefix("shared:")).unwrap_or(other).to_string(),
        }
    }

    /// A model with who serves it, as a list of choices shows it: `GPT-6 · ChatGPT`.
    pub fn label(&self, model: &ModelInfo) -> String {
        format!("{} · {}", model.display_name(), self.name(&model.provider))
    }

    /// The model's name alone, unless another of `choices` from a different provider shares it.
    pub fn title(&self, model: &ModelInfo, choices: &[ModelInfo]) -> String {
        let ambiguous = choices.iter().any(|c| c.provider != model.provider && c.display_name() == model.display_name());
        if ambiguous { self.label(model) } else { model.display_name().to_string() }
    }
}

/// The thinking levels, least to most effort (`packages/shared/src/thinking.ts`).
pub const THINKING_LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/// What a chat thinks at until its person chooses another.
pub const DEFAULT_THINKING_LEVEL: &str = "low";

/// The level a chat thinks at on a model that takes `levels`: the chosen one when the model takes it, else the default
/// level or the nearest the model takes (the first at or above it, else the one just below). `None` for a model with none to choose.
pub fn thinking_level_for(levels: &[String], chosen: Option<&str>) -> Option<String> {
    if levels.is_empty() {
        return None;
    }
    if let Some(chosen) = chosen.filter(|c| levels.iter().any(|l| l == c)) {
        return Some(chosen.to_string());
    }
    let start = THINKING_LEVELS.iter().position(|l| *l == DEFAULT_THINKING_LEVEL).unwrap_or(2);
    THINKING_LEVELS[start..]
        .iter()
        .find(|l| levels.iter().any(|x| x == *l))
        .or_else(|| THINKING_LEVELS[..start].iter().rev().find(|l| levels.iter().any(|x| x == *l)))
        .map(|l| l.to_string())
}

// ---- files ----

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    /// Absolute, under `/workspace`.
    pub path: String,
    #[serde(rename = "type")]
    pub kind: FileKind,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileKind {
    File,
    Directory,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FileListing {
    pub path: String,
    #[serde(default)]
    pub entries: Vec<FileEntry>,
}

/// A file's bytes with the hash Pim says they have, which a later write sends back as `If-Match`.
#[derive(Debug, Clone)]
pub struct FileRead {
    pub bytes: Vec<u8>,
    pub sha256: Option<String>,
}

impl FileRead {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.bytes).into_owned()
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct FileWrite {
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub size: u64,
}

/// The folder every person's files live in.
pub const FILES_ROOT: &str = "/workspace";

// ---- outposts and coding ----

/// A computer paired to this space (`GET /api/outposts`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Outpost {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub protocol: i64,
    #[serde(default)]
    pub machine: Option<String>,
    #[serde(default)]
    pub last_seen_at: Option<i64>,
    #[serde(default)]
    pub created_at: Option<i64>,
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub incarnation: Option<String>,
    #[serde(default)]
    pub info: Option<Value>,
}

/// What pairing an Outpost answers with: the token is shown only now.
#[derive(Clone, Deserialize)]
pub struct PairedOutpost {
    pub id: String,
    pub name: String,
    pub token: String,
}

impl std::fmt::Debug for PairedOutpost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PairedOutpost").field("id", &self.id).field("name", &self.name).field("token", &"<redacted>").finish()
    }
}

/// A coding thread as `GET /api/coding/threads` lists it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodingThread {
    pub id: String,
    #[serde(default)]
    pub repo: Value,
    #[serde(default)]
    pub branch: String,
    #[serde(default)]
    pub task: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub harness: Option<String>,
    #[serde(default)]
    pub unread: bool,
    #[serde(default)]
    pub spent_usd: Option<f64>,
    #[serde(default)]
    pub created_at: Option<i64>,
    #[serde(default)]
    pub updated_at: Option<i64>,
    /// The chat it was started from, which the sidebar shows it under.
    #[serde(default)]
    pub chat: Option<String>,
    /// When its latest turn ended: `Some(None)` before the first, `None` where the server says nothing of turns.
    #[serde(default, deserialize_with = "said")]
    pub last_turn_ended_at: Option<Option<i64>>,
    #[serde(default)]
    pub last_seen_at: Option<i64>,
}

/// A field that was sent, even as `null`.
fn said<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<i64>>, D::Error> {
    Option::deserialize(d).map(Some)
}

impl CodingThread {
    /// Whether the agent is working, or about to be.
    pub fn is_working(&self) -> bool {
        matches!(self.state.as_str(), "running" | "starting" | "queued" | "provisioning")
    }

    /// Whether there is output the person has not seen: a turn that ended after they last looked, as the web app
    /// reads it, or Pim's own `unread` where it says nothing of turns.
    pub fn has_unread(&self) -> bool {
        match self.last_turn_ended_at {
            Some(ended) => ended.is_some_and(|ended| ended > self.last_seen_at.unwrap_or(0)),
            None => self.unread,
        }
    }

    /// The first line of the task, or the repository when there is none.
    pub fn title(&self) -> String {
        match self.task.trim().lines().next() {
            Some(line) if !line.is_empty() => line.to_string(),
            _ => self.repo_name(),
        }
    }

    /// The repository's name for a row: `repo` is a URL string in the list, an object in a thread's page.
    pub fn repo_name(&self) -> String {
        let url = match &self.repo {
            Value::String(s) => s.clone(),
            Value::Object(o) => o.get("url").and_then(Value::as_str).unwrap_or("").to_string(),
            _ => String::new(),
        };
        url.trim_end_matches(".git").rsplit('/').next().unwrap_or("").to_string()
    }
}

/// What a new chat or a message answers with.
#[derive(Debug, Clone, Deserialize)]
pub struct Created {
    pub id: String,
}

// ---- session context, cost, compaction, forks and connected MCPs ----

/// Context window fullness for a chat (`GET /api/sessions/:id/context`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionContext {
    #[serde(default)]
    pub tokens: i64,
    #[serde(default)]
    pub window: i64,
    #[serde(default)]
    pub compact_at: Option<i64>,
    #[serde(default)]
    pub keep_recent: Option<i64>,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub input_price_per_m: Option<f64>,
    #[serde(default)]
    pub last_call_at: Option<String>,
}

impl SessionContext {
    /// Fraction of the context window currently in use, clamped to `0.0..=1.0`.
    pub fn fraction(&self) -> f32 {
        if self.window <= 0 {
            return 0.0;
        }
        (self.tokens.max(0) as f32 / self.window as f32).clamp(0.0, 1.0)
    }
}

/// Cost breakdown for one model in a chat (`GET /api/sessions/:id/cost`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelSpend {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub input: u64,
    #[serde(default)]
    pub output: u64,
    #[serde(default)]
    pub cache_read: u64,
    #[serde(default)]
    pub cache_write: u64,
    #[serde(default)]
    pub cost: f64,
}

/// Total spend and cache hit ratio of a chat (`GET /api/sessions/:id/cost`).
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCost {
    #[serde(default)]
    pub total: f64,
    #[serde(default)]
    pub cache_hit_ratio: Option<f64>,
    #[serde(default)]
    pub models: Vec<ModelSpend>,
    #[serde(default)]
    pub coding: Vec<ModelSpend>,
}

/// Result of `POST /api/sessions/:id/compact`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactResult {
    #[serde(default)]
    pub session: String,
    #[serde(default)]
    pub command_id: String,
    #[serde(default)]
    pub tokens: Option<i64>,
    #[serde(default)]
    pub duplicate: bool,
}

/// Result of `POST /api/sessions/:id/fork`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkedSession {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
}

/// A connected app / MCP server (`GET /api/mcp`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedMcp {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub tool_count: Option<usize>,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn agent_from(val: Value) -> Agent {
        serde_json::from_value(val).expect("valid agent json")
    }

    #[test]
    fn agent_icon_resolves_pim_versions_paths_external_urls_and_refuses_unsafe_inputs() {
        // Pim v2 `GET /api/agents` sends a numeric millisecond timestamp when an icon was uploaded.
        let ts = agent_from(json!({ "id": "ag1", "name": "Ada", "icon": 1712345678000i64 }));
        assert_eq!(ts.icon_source(), Some(AgentIconSource::PimApi("/api/agents/ag1/icon?v=1712345678000".into())));

        // Boolean true resolves to the agent icon endpoint; false / null resolve to None.
        assert_eq!(
            agent_from(json!({ "id": "ag1", "name": "Ada", "icon": true })).icon_source(),
            Some(AgentIconSource::PimApi("/api/agents/ag1/icon?v=1".into()))
        );
        assert_eq!(agent_from(json!({ "id": "ag1", "name": "Ada", "icon": false })).icon_source(), None);
        assert_eq!(agent_from(json!({ "id": "ag1", "name": "Ada", "icon": null })).icon_source(), None);

        // Direct `/api/...` paths (agent icon, raw files, images) stay on Pim with Bearer auth.
        assert_eq!(
            agent_from(json!({ "id": "ag1", "name": "Ada", "icon": "/api/files/raw?path=/workspace/ada.png" })).icon_source(),
            Some(AgentIconSource::PimApi("/api/files/raw?path=/workspace/ada.png".into()))
        );
        // `/workspace/...` paths resolve to `/api/files/content?path=...`.
        assert_eq!(
            agent_from(json!({ "id": "ag1", "name": "Ada", "icon": "/workspace/avatars/ada icon.png" })).icon_source(),
            Some(AgentIconSource::PimApi("/api/files/content?path=%2Fworkspace%2Favatars%2Fada%20icon.png".into()))
        );
        // Uploaded S3 object keys resolve to the agent's icon endpoint with cache-busting version.
        assert_eq!(
            agent_from(json!({ "id": "ag1", "name": "Ada", "icon": "owner_1/avatar.png" })).icon_source(),
            Some(AgentIconSource::PimApi("/api/agents/ag1/icon?v=owner_1%2Favatar.png".into()))
        );
        // External HTTPS URLs resolve as ExternalUrl so the client never sends the Pim Bearer token.
        assert_eq!(
            agent_from(json!({ "id": "ag1", "name": "Ada", "icon": "https://cdn.example.com/ada.png" })).icon_source(),
            Some(AgentIconSource::ExternalUrl("https://cdn.example.com/ada.png".into()))
        );

        // Traversal paths and unsafe schemes are refused.
        for bad in [
            "",
            "   ",
            "/workspace/../etc/passwd",
            "/api/../secret",
            "//evil.test/x.png",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:image/png;base64,AA",
        ] {
            assert_eq!(agent_from(json!({ "id": "ag1", "name": "Ada", "icon": bad })).icon_source(), None, "{bad}");
        }
    }

    #[test]
    fn agent_emoji_accepts_symbol_and_emoji_fields_and_ignores_ascii_slugs() {
        assert_eq!(agent_from(json!({ "id": "ag1", "name": "Ada", "symbol": "🦊" })).emoji(), Some("🦊"));
        assert_eq!(agent_from(json!({ "id": "ag1", "name": "Ada", "emoji": "🤖" })).emoji(), Some("🤖"));
        assert_eq!(agent_from(json!({ "id": "ag1", "name": "Ada", "symbol": "rocket" })).emoji(), None);
        assert_eq!(agent_from(json!({ "id": "ag1", "name": "Ada", "symbol": "" })).emoji(), None);
    }
}
