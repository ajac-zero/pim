//! The shapes of Pim's pages beyond the chat list: approvals, notifications, triggers, memory and coding threads, as
//! `web/src/lib/pim-api.ts` and `web/src/lib/coding.ts` read them. Like [`crate::model`], every field the server may leave
//! out is optional or defaulted, so a newer server's extra fields and an older one's missing ones never break a page.

use serde::Deserialize;
use serde_json::Value;

use crate::vault::{HarnessQuotaDelta, HarnessQuotaSnapshot};

// ---- approvals ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalStatus {
    #[default]
    Pending,
    Approved,
    Denied,
}

/// What a connected service itself asks (MCP form elicitation): its words, and the choices it offers.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Elicitation {
    pub message: String,
    #[serde(default)]
    pub choices: Vec<ElicitationChoice>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ElicitationChoice {
    pub value: String,
    pub label: String,
}

/// A tool call waiting for a person's yes or no (`GET /api/approvals`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Approval {
    pub id: String,
    /// The chat that asked; `None` when a guest asked from their own space.
    #[serde(default)]
    pub session: Option<String>,
    #[serde(default)]
    pub action: String,
    /// The tool "always approve" remembers; `None` when every call needs a person's own decision.
    #[serde(default)]
    pub tool: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub status: ApprovalStatus,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub requested_by: Option<Value>,
    #[serde(default)]
    pub elicitation: Option<Elicitation>,
}

impl Approval {
    pub fn is_pending(&self) -> bool {
        self.status == ApprovalStatus::Pending
    }

    /// Who asked, when it was someone in one of the person's circles rather than their own agent.
    pub fn requester(&self) -> Option<String> {
        self.requested_by.as_ref().and_then(|r| r.get("username")).and_then(Value::as_str).map(str::to_string)
    }

    /// The line a card leads with: what the tool is, apart from the arguments it was given.
    pub fn title(&self) -> String {
        let name = if self.action.is_empty() { "A tool" } else { self.action.as_str() };
        name.replace('_', " ")
    }

    /// The arguments in `summary` (`tool — a: 1, b: 2`) without the tool's name, for a second line.
    pub fn detail(&self) -> String {
        match self.summary.split_once(" — ") {
            Some((_, rest)) => rest.to_string(),
            None if self.summary == self.action => String::new(),
            None => self.summary.clone(),
        }
    }
}

// ---- notifications ----

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub id: String,
    /// `general`, `mention` (an agent tagged the person in a chat) or `scheduled`.
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub session: Option<String>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub read_at: Option<i64>,
}

impl Notification {
    pub fn unread(&self) -> bool {
        self.read_at.is_none()
    }
}

// ---- triggers ----

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerSchedule {
    #[serde(default)]
    pub next_firing_at: Option<i64>,
}

/// A trigger or schedule: something that wakes an agent with an instruction (`GET /api/triggers`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trigger {
    pub id: String,
    /// The spec's revision, which a pause, resume or delete sends back as `If-Match`.
    #[serde(default)]
    pub revision: i64,
    /// `draft`, `enabled`, `paused`, `ended` or `deleted`.
    #[serde(default)]
    pub lifecycle: String,
    /// `unknown`, `healthy`, `waiting_computer`, `reconnecting`, `gap`, `auth_required`, `budget_blocked` or `configuration_error`.
    #[serde(default)]
    pub health: String,
    #[serde(default)]
    pub agent_id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub instruction: String,
    #[serde(default)]
    pub source: Value,
    #[serde(default)]
    pub schedule: Option<TriggerSchedule>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

impl Trigger {
    pub fn enabled(&self) -> bool {
        self.lifecycle == "enabled"
    }

    pub fn paused(&self) -> bool {
        self.lifecycle == "paused"
    }

    pub fn next_run_at(&self) -> Option<i64> {
        self.schedule.as_ref().and_then(|s| s.next_firing_at)
    }

    /// What it watches, in a few words: a schedule's cadence, or the kind of event.
    pub fn source_summary(&self) -> String {
        let text = |key: &str| self.source.get(key).and_then(Value::as_str).map(str::to_string);
        let ms = |key: &str| self.source.get(key).and_then(Value::as_i64);
        match text("kind").as_deref() {
            Some("time") => match text("schedule").as_deref() {
                Some("cron") => format!("Cron {}", text("expression").unwrap_or_default()),
                Some("interval") => format!("Every {}", ms("everyMs").map(duration).unwrap_or_default()),
                Some("once") => "Once".to_string(),
                _ => "On a schedule".to_string(),
            },
            Some("connector_event") => format!("When {} {}", text("connectorId").unwrap_or_default(), text("event").unwrap_or_default()).trim().to_string(),
            Some("poll") => format!("Checks every {}", ms("intervalMs").map(duration).unwrap_or_default()),
            Some("stream") => "Watches a command".to_string(),
            Some("process") => "Watches a process".to_string(),
            Some("file") => format!("Watches {}", text("path").unwrap_or_default()),
            _ => "Trigger".to_string(),
        }
    }

    /// What the health says, when it is worth saying: nothing for a trigger that is fine or not yet checked.
    pub fn health_note(&self) -> Option<&'static str> {
        match self.health.as_str() {
            "waiting_computer" => Some("Waiting for your computer"),
            "reconnecting" => Some("Reconnecting"),
            "gap" => Some("Missed some events"),
            "auth_required" => Some("Needs you to sign in again"),
            "budget_blocked" => Some("Blocked by a budget"),
            "configuration_error" => Some("Misconfigured"),
            _ => None,
        }
    }
}

/// `90000` as `1m`, `3600000` as `1h`: the short forms a row has room for.
pub fn duration(ms: i64) -> String {
    let seconds = (ms / 1000).max(0);
    match seconds {
        0..=59 => format!("{seconds}s"),
        60..=3599 => format!("{}m", seconds / 60),
        3600..=86_399 => format!("{}h", seconds / 3600),
        _ => format!("{}d", seconds / 86_400),
    }
}

/// One occurrence of a trigger and what came of it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerRun {
    pub id: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub due_at: i64,
    #[serde(default)]
    pub chat_id: Option<String>,
    #[serde(default)]
    pub ended_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerPage {
    #[serde(default)]
    pub triggers: Vec<Trigger>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerRunPage {
    #[serde(default)]
    pub runs: Vec<TriggerRun>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

// ---- memory ----

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct MemoryScope {
    pub key: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub count: u64,
}

impl MemoryScope {
    pub fn label(&self) -> String {
        match (self.name.as_deref().filter(|n| !n.is_empty()), self.kind.as_str()) {
            (Some(name), _) => name.to_string(),
            (None, "private") => "Private".into(),
            (None, "everyone") => "Everyone".into(),
            (None, _) => self.key.clone(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct MemorySummary {
    #[serde(default)]
    pub count: u64,
    #[serde(default)]
    pub scopes: Vec<MemoryScope>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct MemoryEntry {
    pub id: Value,
    #[serde(default)]
    pub date: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub scope: String,
}

impl MemoryEntry {
    /// The id as a key: the server's ids are numbers or strings.
    pub fn id_text(&self) -> String {
        match &self.id {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        }
    }
}

// ---- coding threads ----

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PullRequest {
    pub url: String,
    #[serde(default)]
    pub number: i64,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct CodingRepo {
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub branch: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct CodingCheckpoint {
    #[serde(default)]
    pub sha: String,
    #[serde(default)]
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct QueuePlace {
    #[serde(default)]
    pub position: i64,
}

/// One coding thread as its page reads it (`GET /api/coding/threads/:id`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodingDetail {
    pub id: String,
    #[serde(default)]
    pub task: String,
    /// `provisioning`, `queued`, `idle`, `running`, `waiting_input`, `failed` or `archived`.
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub state_detail: Option<String>,
    #[serde(default)]
    pub repo: CodingRepo,
    #[serde(default)]
    pub harness: Option<String>,
    #[serde(default)]
    pub spent_usd: Option<f64>,
    #[serde(default)]
    pub budget_usd: Option<f64>,
    #[serde(default)]
    pub pull_request: Option<PullRequest>,
    /// The newest commit the git host does not have yet.
    #[serde(default)]
    pub checkpoint: Option<CodingCheckpoint>,
    #[serde(default)]
    pub queue: Option<QueuePlace>,
    #[serde(default)]
    pub unread: bool,
    /// Why the thread stopped, such as `login_required` or `workspace_retained`.
    #[serde(default)]
    pub state_reason: Option<String>,
    #[serde(default)]
    pub workspace_provider: String,
    /// Whether the workspace's files are still there.
    #[serde(default)]
    pub workspace_present: bool,
    /// The harness's subscription quota as last read, when it can be asked.
    #[serde(default)]
    pub quota: Option<HarnessQuotaSnapshot>,
    /// What the last turn consumed of that quota.
    #[serde(default)]
    pub last_quota_delta: Option<HarnessQuotaDelta>,
}

impl CodingDetail {
    /// Whether the workspace's files are kept and only an explicit discard deletes them (`web/src/components/coding.tsx`).
    pub fn workspace_retained(&self) -> bool {
        self.state_reason.as_deref() == Some("workspace_retained")
            || (self.workspace_provider.starts_with("outpost:") && self.workspace_present && !self.is_active())
    }

    /// Whether the agent is working, or about to be: what Stop applies to.
    pub fn is_active(&self) -> bool {
        matches!(self.state.as_str(), "running" | "provisioning" | "queued")
    }

    /// Whether a steering message can be sent: the thread is not over.
    pub fn can_steer(&self) -> bool {
        !matches!(self.state.as_str(), "archived" | "failed")
    }

    pub fn repo_name(&self) -> String {
        repo_name(&self.repo.url)
    }

    pub fn state_label(&self) -> &'static str {
        state_label(&self.state)
    }
}

pub fn state_label(state: &str) -> &'static str {
    match state {
        "provisioning" => "Setting up",
        "queued" => "Queued",
        "idle" => "Idle",
        "running" => "Working",
        "waiting_input" => "Needs you",
        "failed" => "Failed",
        "archived" => "Archived",
        _ => "Unknown",
    }
}

/// `pim` from `https://github.com/ajac-zero/pim.git`.
pub fn repo_name(url: &str) -> String {
    url.trim_end_matches('/').trim_end_matches(".git").rsplit('/').next().unwrap_or("").to_string()
}

/// A thread's diff against where it started (`GET …/diff`).
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct CodingDiff {
    #[serde(default)]
    pub diff: String,
    #[serde(default)]
    pub truncated: bool,
}

/// One file of a diff, with its lines added and removed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileChange {
    pub path: String,
    pub added: usize,
    pub removed: usize,
}

impl CodingDiff {
    /// The files a unified diff touches, in order, with the lines added and removed in each.
    pub fn files(&self) -> Vec<FileChange> {
        let mut files: Vec<FileChange> = Vec::new();
        let mut in_hunk = false;
        for line in self.diff.lines() {
            if let Some(rest) = line.strip_prefix("diff --git ") {
                // `a/path b/path`: the new name is what the thread left.
                let path = rest.rsplit_once(" b/").map(|(_, b)| b).unwrap_or(rest).to_string();
                files.push(FileChange { path, added: 0, removed: 0 });
                in_hunk = false;
            } else if line.starts_with("@@") {
                in_hunk = true;
            } else if in_hunk && let Some(file) = files.last_mut() {
                if line.starts_with('+') {
                    file.added += 1;
                } else if line.starts_with('-') {
                    file.removed += 1;
                }
            }
        }
        files
    }
}

/// A check the thread ran (`GET …/tests`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodingCheck {
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub exit_code: Option<i64>,
    #[serde(default)]
    pub timed_out: bool,
}

impl CodingCheck {
    pub fn passed(&self) -> bool {
        self.exit_code == Some(0) && !self.timed_out
    }
}

/// What a new coding thread needs: where, what, and which model does it.
#[derive(Debug, Clone, PartialEq)]
pub struct StartCoding {
    pub repo: String,
    pub task: String,
    pub harness: String,
    /// A Pi thread's model provider (the model's own is `model`); the others do not use it.
    pub provider: String,
    pub model: String,
    /// The paired Outpost to run on; none lets Pim place it.
    pub outpost: Option<String>,
}

/// The coding harnesses a thread can start on, by id and name.
pub const START_HARNESSES: [(&str, &str); 7] = [
    ("pi", "Pi"),
    ("claude-code", "Claude Code"),
    ("codex", "Codex"),
    ("antigravity", "Antigravity"),
    ("muse", "Muse Code"),
    ("mistral-vibe", "Mistral Vibe"),
    ("amp", "Amp"),
];

/// The most a task may say.
pub const MAX_TASK: usize = 2000;

impl StartCoding {
    /// The profile the API takes (`web/src/lib/coding.ts`, `startProfile`): a Pi thread names one of the space's models, an
    /// Amp thread types `provider/model`, and another harness's model is its CLI's own, under the vendor's name.
    pub fn profile(harness: &str, provider: &str, model: &str) -> Option<(String, String)> {
        let model = model.trim();
        if model.is_empty() {
            return None;
        }
        match harness {
            "pi" => {
                let provider = provider.trim();
                (!provider.is_empty()).then(|| (provider.to_string(), model.to_string()))
            }
            "amp" => {
                let (provider, name) = model.split_once('/')?;
                let (provider, name) = (provider.trim(), name.trim());
                (!provider.is_empty() && !name.is_empty()).then(|| (provider.to_string(), name.to_string()))
            }
            "muse" => Some(("meta".to_string(), model.to_string())),
            other => Some((other.to_string(), model.to_string())),
        }
    }

    /// What is wrong with the form, in a line; `None` when it can be sent.
    pub fn problem(&self) -> Option<&'static str> {
        let repo = self.repo.trim();
        if repo.is_empty() {
            return Some("Say which repository, such as https://github.com/owner/name.");
        }
        let looks_right = repo.strip_prefix("https://").is_some_and(|rest| {
            let parts: Vec<&str> = rest.trim_end_matches('/').split('/').collect();
            parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':')))
        });
        if !looks_right {
            return Some("The repository is an https address such as https://github.com/owner/name.");
        }
        let task = self.task.trim();
        if task.is_empty() {
            return Some("Say what the thread should do.");
        }
        if task.chars().count() > MAX_TASK {
            return Some("The task is too long: keep it under 2000 characters.");
        }
        if Self::profile(&self.harness, &self.provider, &self.model).is_none() {
            return Some(if self.harness == "amp" { "Amp's model is typed as provider/model." } else { "Choose the model the thread runs on." });
        }
        None
    }

    /// The body of `POST /api/coding/threads`.
    pub fn body(&self, operation_id: &str) -> Option<Value> {
        let (provider, model) = Self::profile(&self.harness, &self.provider, &self.model)?;
        let mut body = serde_json::json!({
            "repo": self.repo.trim().trim_end_matches('/'),
            "task": self.task.trim(),
            "profile": { "providerId": provider, "model": model },
            "operationId": operation_id,
        });
        if self.harness != "pi" {
            body["harness"] = self.harness.clone().into();
        }
        if self.harness == "amp" {
            body["provider"] = "orbs".into();
        }
        Some(body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_diff_is_summarised_by_file_with_lines_added_and_removed() {
        let diff = CodingDiff {
            diff: "diff --git a/src/a.rs b/src/a.rs\nindex 1..2 100644\n--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1,2 +1,3 @@\n keep\n-old\n+new\n+newer\ndiff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-a\n+b\n"
                .into(),
            truncated: false,
        };
        assert_eq!(
            diff.files(),
            vec![FileChange { path: "src/a.rs".into(), added: 2, removed: 1 }, FileChange { path: "README.md".into(), added: 1, removed: 1 }],
            "the --- and +++ header lines are not counted as changes"
        );
    }

    #[test]
    fn the_start_profile_follows_each_harness() {
        assert_eq!(StartCoding::profile("pi", "own:gw", "small"), Some(("own:gw".into(), "small".into())));
        assert_eq!(StartCoding::profile("pi", "", "small"), None, "a Pi thread needs one of the space's models");
        assert_eq!(StartCoding::profile("amp", "", "anthropic/claude"), Some(("anthropic".into(), "claude".into())));
        assert_eq!(StartCoding::profile("amp", "", "claude"), None, "Amp's is typed provider/model");
        assert_eq!(StartCoding::profile("muse", "", "default"), Some(("meta".into(), "default".into())));
        assert_eq!(StartCoding::profile("codex", "", " "), None);
    }

    #[test]
    fn a_start_form_names_what_is_wrong_before_it_is_sent() {
        let form = |repo: &str, task: &str| StartCoding {
            repo: repo.into(),
            task: task.into(),
            harness: "codex".into(),
            provider: String::new(),
            model: "default".into(),
            outpost: None,
        };
        assert!(form("", "do it").problem().unwrap().contains("repository"));
        assert!(form("git@github.com:a/b.git", "do it").problem().unwrap().contains("https"));
        assert!(form("https://github.com/a", "do it").problem().unwrap().contains("https"));
        assert!(form("https://github.com/a/b", " ").problem().unwrap().contains("what the thread"));
        assert_eq!(form("https://github.com/a/b/", "do it").problem(), None);
        let body = form("https://github.com/a/b/", " do it ").body("op1").unwrap();
        assert_eq!(
            body,
            json!({ "repo": "https://github.com/a/b", "task": "do it", "profile": { "providerId": "codex", "model": "default" }, "operationId": "op1", "harness": "codex" })
        );
    }

    #[test]
    fn an_approval_reads_its_summary_and_who_asked() {
        let approval: Approval = serde_json::from_value(json!({
            "id": "a1", "session": "c1", "action": "http_request", "tool": "http_request", "args": {}, "status": "pending",
            "summary": "http_request — method: GET, url: https://example.com", "createdAt": 5, "expiresAt": null,
            "requestedBy": { "username": "bo", "circle": "c", "circleName": "Friends", "ownerId": "o" }
        }))
        .unwrap();
        assert!(approval.is_pending());
        assert_eq!(approval.title(), "http request");
        assert_eq!(approval.detail(), "method: GET, url: https://example.com");
        assert_eq!(approval.requester().as_deref(), Some("bo"));
        let bare: Approval = serde_json::from_value(json!({ "id": "a2", "action": "note", "summary": "note", "status": "approved" })).unwrap();
        assert_eq!((bare.detail(), bare.is_pending()), (String::new(), false));
    }

    #[test]
    fn a_trigger_says_what_it_watches() {
        let t = |source: Value| -> Trigger { serde_json::from_value(json!({ "id": "t", "revision": 3, "lifecycle": "enabled", "source": source })).unwrap() };
        assert_eq!(t(json!({ "kind": "time", "schedule": "cron", "expression": "0 9 * * *" })).source_summary(), "Cron 0 9 * * *");
        assert_eq!(t(json!({ "kind": "time", "schedule": "interval", "everyMs": 5_400_000 })).source_summary(), "Every 1h");
        assert_eq!(t(json!({ "kind": "poll", "intervalMs": 60_000 })).source_summary(), "Checks every 1m");
        assert_eq!(t(json!({ "kind": "file", "path": "/workspace/in" })).source_summary(), "Watches /workspace/in");
    }
}
