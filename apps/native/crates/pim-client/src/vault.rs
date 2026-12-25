//! The coding harness vault (`/api/coding/vault`) and the subscription quota it reports, as
//! `packages/forge/src/http/vault.ts`, `packages/shared/src/quota.ts` and `packages/shared/src/harnesses.ts` have them.
//! Nothing here ever holds key material: an API key and a login code only travel to Pim.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::api::{Client, Method, encode};
use crate::error::Result;

/// Every harness the vault keeps a sign-in for, by id and name.
pub const HARNESSES: [(&str, &str); 6] = [
    ("claude-code", "Claude Code"),
    ("codex", "Codex"),
    ("antigravity", "Antigravity"),
    ("muse", "Muse Code"),
    ("mistral-vibe", "Mistral Vibe"),
    ("amp", "Amp"),
];

/// The harnesses whose subscription quota Pim can read.
pub const QUOTA_HARNESSES: [&str; 4] = ["codex", "antigravity", "muse", "mistral-vibe"];

/// The harnesses that sign in through the CLI's own login.
pub const LOGIN_HARNESSES: [&str; 5] = ["claude-code", "codex", "antigravity", "muse", "mistral-vibe"];

/// The harnesses that take an API key.
pub const API_KEY_HARNESSES: [&str; 3] = ["mistral-vibe", "amp", "muse"];

/// The name a harness is shown by; an unknown one keeps its id.
pub fn harness_name(id: &str) -> &str {
    if id == "pi" {
        return "Pi";
    }
    HARNESSES.iter().find(|(known, _)| *known == id).map_or(id, |(_, name)| name)
}

/// What is wrong with an API key before it is sent; never quotes the key.
pub fn api_key_problem(harness: &str, key: &str) -> Option<String> {
    if key.is_empty() {
        return Some("Enter the API key".into());
    }
    if !(16..=512).contains(&key.len()) {
        return Some("An API key is 16 to 512 characters long".into());
    }
    if !key.chars().all(|c| c.is_ascii_alphanumeric() || "._~+/=-".contains(c)) {
        return Some("An API key has only letters, digits and . _ ~ + / = -, with no spaces".into());
    }
    let prefix = match harness {
        "amp" => "sgamp_",
        "muse" => "LLM_",
        _ => "",
    };
    (!key.starts_with(prefix)).then(|| format!("This key should start with {prefix}"))
}

/// One quota window of a harness's plan. Percents run 0 to 100.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessQuotaBucket {
    pub id: String,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub window: Option<String>,
    #[serde(default)]
    pub used_percent: f64,
    #[serde(default)]
    pub remaining_percent: f64,
    #[serde(default)]
    pub resets_at: Option<String>,
    #[serde(default)]
    pub used: Option<f64>,
    #[serde(default)]
    pub limit: Option<f64>,
    #[serde(default)]
    pub currency: Option<String>,
}

impl HarnessQuotaBucket {
    /// `Group · Label` where the vendor groups its windows.
    pub fn title(&self) -> String {
        match self.group.as_deref().filter(|g| !g.is_empty()) {
            Some(group) => format!("{group} · {}", self.label),
            None => self.label.clone(),
        }
    }

    /// What is left, clamped to what a window can honestly show.
    pub fn percent_left(&self) -> f64 {
        if self.remaining_percent.is_finite() { self.remaining_percent.clamp(0.0, 100.0) } else { 0.0 }
    }

    /// When the window resets, in milliseconds since the epoch.
    pub fn resets_at_ms(&self) -> Option<i64> {
        self.resets_at.as_deref().and_then(parse_iso_ms)
    }
}

/// A reset credit the plan holds (Codex).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessResetCredit {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub expires_at: Option<String>,
}

/// What a harness's quota probe read at one moment.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessQuotaSnapshot {
    #[serde(default)]
    pub harness: String,
    #[serde(default)]
    pub plan: Option<String>,
    #[serde(default)]
    pub captured_at: String,
    #[serde(default)]
    pub buckets: Vec<HarnessQuotaBucket>,
    #[serde(default)]
    pub reset_credits: Vec<HarnessResetCredit>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessQuotaBucketDelta {
    pub id: String,
    #[serde(default)]
    pub used_percent: f64,
    #[serde(default)]
    pub used: Option<f64>,
    #[serde(default)]
    pub reset: bool,
}

/// What one turn consumed of its harness's windows.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessQuotaDelta {
    #[serde(default)]
    pub harness: String,
    #[serde(default)]
    pub captured_at: String,
    #[serde(default)]
    pub buckets: Vec<HarnessQuotaBucketDelta>,
    #[serde(default)]
    pub shared_overlap: bool,
}

/// What the API says of a person's login or key for a harness; never what it holds.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultHarnessStatus {
    pub harness: String,
    #[serde(default)]
    pub connected: bool,
    #[serde(default)]
    pub updated_at: Option<i64>,
    #[serde(default)]
    pub byte_length: Option<i64>,
    /// `subscription` or `api_key`, for a harness that takes either.
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub quota: Option<HarnessQuotaSnapshot>,
}

impl VaultHarnessStatus {
    pub fn uses_api_key(&self) -> bool {
        match self.method.as_deref() {
            Some(method) => method == "api_key",
            None => self.harness == "amp",
        }
    }

    pub fn has_quota_api(&self) -> bool {
        QUOTA_HARNESSES.contains(&self.harness.as_str())
    }
}

/// `GET /api/coding/vault`.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct VaultSummary {
    #[serde(default)]
    pub harnesses: Vec<VaultHarnessStatus>,
    #[serde(default)]
    pub supported: Vec<String>,
}

impl VaultSummary {
    pub fn status(&self, harness: &str) -> Option<&VaultHarnessStatus> {
        self.harnesses.iter().find(|h| h.harness == harness)
    }
}

/// `POST …/quota/refresh`: the fresh reading, or none when none could be read.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct QuotaRefreshResult {
    pub harness: String,
    #[serde(default)]
    pub quota: Option<HarnessQuotaSnapshot>,
}

/// Where a subscription sign-in is. With `user_code` the person types it on the page at `url` and the CLI finishes by
/// itself; without it they paste the code the page shows.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessSignIn {
    #[serde(default)]
    pub harness: String,
    /// `none`, `starting`, `waiting_code`, `completing`, `connected` or `failed`.
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub user_code: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

impl HarnessSignIn {
    /// Whether the sign-in moves on without the person sending anything, so it is asked where it is.
    pub fn needs_polling(&self) -> bool {
        matches!(self.state.as_str(), "starting" | "completing") || (self.state == "waiting_code" && self.user_code.is_some())
    }
}

/// Milliseconds since the epoch of an ISO 8601 instant (`2026-01-02T03:04:05[.6]Z` or with a `±hh:mm` offset).
pub fn parse_iso_ms(text: &str) -> Option<i64> {
    let number = |range: std::ops::Range<usize>| -> Option<i64> {
        let part = text.get(range)?;
        part.bytes().all(|b| b.is_ascii_digit()).then(|| part.parse().ok()).flatten()
    };
    let (year, month, day) = (number(0..4)?, number(5..7)?, number(8..10)?);
    let (hour, minute, second) = (number(11..13)?, number(14..16)?, number(17..19)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let mut rest = text.get(19..)?;
    let mut millis = 0;
    if let Some(fraction) = rest.strip_prefix('.') {
        let digits = fraction.bytes().take_while(u8::is_ascii_digit).count();
        millis = format!("{:0<3}", &fraction[..digits.min(3)]).parse().ok()?;
        rest = &fraction[digits..];
    }
    let offset_minutes = match rest.bytes().next() {
        Some(b'Z') | Some(b'z') => 0,
        Some(sign @ (b'+' | b'-')) => {
            let hours: i64 = rest.get(1..3)?.parse().ok()?;
            let minutes: i64 = rest.get(4..6)?.parse().ok()?;
            (hours * 60 + minutes) * if sign == b'+' { 1 } else { -1 }
        }
        _ => return None,
    };
    // Days from the civil date (Howard Hinnant's algorithm), with the year starting in March.
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 86_400 + hour * 3600 + minute * 60 + second - offset_minutes * 60) * 1000) + millis)
}

impl Client {
    pub fn coding_vault(&self) -> Result<VaultSummary> {
        self.call(Method::Get, "/api/coding/vault", None).map_err(crate::api::not_allowed)
    }

    /// Reads a harness's subscription quota now, in a short-lived workspace.
    pub fn refresh_coding_quota(&self, harness: &str) -> Result<QuotaRefreshResult> {
        self.vault_call(Method::Post, harness, "/quota/refresh", Some(&json!({})))
    }

    pub fn start_harness_login(&self, harness: &str) -> Result<HarnessSignIn> {
        self.vault_call(Method::Post, harness, "/login", Some(&json!({})))
    }

    pub fn harness_login(&self, harness: &str) -> Result<HarnessSignIn> {
        self.vault_call(Method::Get, harness, "/login", None)
    }

    pub fn send_harness_login_code(&self, harness: &str, code: &str) -> Result<HarnessSignIn> {
        self.vault_call(Method::Post, harness, "/login/code", Some(&json!({ "code": code })))
    }

    pub fn cancel_harness_login(&self, harness: &str) -> Result<HarnessSignIn> {
        self.vault_call(Method::Delete, harness, "/login", None)
    }

    pub fn save_harness_api_key(&self, harness: &str, api_key: &str) -> Result<VaultHarnessStatus> {
        self.vault_call(Method::Put, harness, "/api-key", Some(&json!({ "apiKey": api_key })))
    }

    pub fn disconnect_harness(&self, harness: &str) -> Result<VaultHarnessStatus> {
        self.vault_call(Method::Delete, harness, "", None)
    }

    fn vault_call<T: serde::de::DeserializeOwned>(&self, method: Method, harness: &str, rest: &str, body: Option<&Value>) -> Result<T> {
        self.call(method, &format!("/api/coding/vault/{}{rest}", encode(harness)), body).map_err(crate::api::not_allowed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_instants_become_milliseconds() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso_ms("2026-03-01T12:30:00.250Z"), Some(1_772_368_200_250));
        assert_eq!(parse_iso_ms("2026-03-01T14:30:00+02:00"), parse_iso_ms("2026-03-01T12:30:00Z"));
        assert_eq!(parse_iso_ms("tomorrow"), None);
        assert_eq!(parse_iso_ms("2026-13-01T00:00:00Z"), None);
    }

    #[test]
    fn a_vault_summary_reads_the_server_shape() {
        let summary: VaultSummary = serde_json::from_value(json!({
            "harnesses": [
                { "harness": "codex", "connected": true, "updatedAt": 5, "byteLength": 900, "quota": {
                    "harness": "codex", "plan": "plus", "capturedAt": "2026-01-01T00:00:00Z",
                    "buckets": [{ "id": "5h", "label": "5h", "window": "5h", "usedPercent": 25.5, "remainingPercent": 74.5, "resetsAt": "2026-01-01T05:00:00Z" },
                                { "id": "g", "group": "Gemini", "label": "Weekly", "usedPercent": 100, "remainingPercent": -3, "resetsAt": null }],
                    "resetCredits": [{ "title": "Reset", "expiresAt": null }] } },
                { "harness": "muse", "connected": true, "updatedAt": 1, "byteLength": null, "method": "api_key" },
                { "harness": "amp", "connected": false, "updatedAt": null, "byteLength": null }
            ],
            "supported": ["claude-code", "codex", "antigravity", "muse", "mistral-vibe", "amp"]
        }))
        .unwrap();
        let codex = summary.status("codex").unwrap();
        let quota = codex.quota.as_ref().unwrap();
        assert_eq!((quota.plan.as_deref(), quota.buckets.len(), quota.reset_credits.len()), (Some("plus"), 2, 1));
        assert_eq!(quota.buckets[0].percent_left(), 74.5);
        assert_eq!(quota.buckets[1].percent_left(), 0.0);
        assert_eq!(quota.buckets[1].title(), "Gemini · Weekly");
        assert!(codex.has_quota_api() && !codex.uses_api_key());
        assert!(summary.status("muse").unwrap().uses_api_key());
        assert_eq!(summary.supported.len(), HARNESSES.len());
    }

    #[test]
    fn api_keys_are_checked_before_they_are_sent() {
        assert!(api_key_problem("amp", "sgamp_0123456789abcdef").is_none());
        assert!(api_key_problem("amp", "0123456789abcdefgh").unwrap().contains("sgamp_"));
        assert!(api_key_problem("mistral-vibe", "short").is_some());
        assert!(api_key_problem("mistral-vibe", "has a space in it here").is_some());
    }

    #[test]
    fn a_sign_in_is_polled_only_while_it_moves_by_itself() {
        let sign_in = |state: &str, user_code: Option<&str>| HarnessSignIn { state: state.into(), user_code: user_code.map(Into::into), ..Default::default() };
        assert!(sign_in("starting", None).needs_polling());
        assert!(sign_in("waiting_code", Some("AB-12")).needs_polling());
        assert!(!sign_in("waiting_code", None).needs_polling());
        assert!(!sign_in("failed", None).needs_polling());
    }
}
