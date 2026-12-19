//! What this Outpost remembers about what it did, without ever keeping a secret: the secret scrubber, the durable receipt journal and a
//! bounded in-memory log for the app to show. A port of `LocalReceiptJournal` and `redactSecrets` in `services/computer/outpost-control.ts`.

use std::collections::{BTreeMap, VecDeque};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use regex::{Captures, Regex};
use serde::{Deserialize, Serialize};

use crate::now_ms;

const MASK: &str = "[REDACTED]";

struct Rules {
    token: Regex,
    url_credentials: Regex,
    header_flag: Regex,
    authorization: Regex,
    basic_flag: Regex,
    user_flag: Regex,
    secret_flag: Regex,
    bearer: Regex,
    assignment: Regex,
}

fn rules() -> &'static Rules {
    static RULES: OnceLock<Rules> = OnceLock::new();
    RULES.get_or_init(|| {
        let r = |p: &str| Regex::new(p).unwrap();
        let sensitive = r"(?:proxy-)?authorization|x-api-key|x-auth-token|api-key|private-token|cookie";
        Rules {
            token: r(r"pimc_[A-Za-z0-9_.-]+"),
            url_credentials: r(r#"(?i)([a-z][a-z0-9+.-]*://)([^\s/@'"]+:[^\s/@'"]+)@"#),
            header_flag: r(&format!(r#"(?i)((?:--header|-H)(?:=|\s+)['"]?)({sensitive})\s*:\s*[^'"\n]*"#)),
            authorization: r(r#"(?i)\b(Authorization\s*:\s*(?:(?:Bearer|Basic|Token|Digest|ApiKey|OAuth)\s+)?)[^\s'"]+"#),
            basic_flag: r(r#"((?:^|\s)-u\s+)(?:'[^'\s]*:[^']*'|"[^"\s]*:[^"]*"|[^\s'"]+:[^\s'"]+)"#),
            user_flag: r(r#"(?i)((?:^|\s)--user(?:=|\s+))(?:'[^']*'|"[^"]*"|\S+)"#),
            secret_flag: r(
                r#"(?i)((?:^|\s)--(?:(?:access|auth|bearer|refresh|client|api|private|master|session|user|app|bot|device|personal)[-_])?(?:password|passwd|pass|token|api[-_]?key|apikey|secret)(?:=|\s+))(?:'[^']*'|"[^"]*"|\S+)"#,
            ),
            bearer: r(r"(?i)\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}"),
            assignment: r(r#"(?i)\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|AUTH_KEY|PRIVATE_KEY)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)"#),
        }
    })
}

/// Masks device tokens and common inline credentials (URL passwords, `Authorization` headers, `--password` flags, `KEY=value` assignments)
/// before anything is written to a receipt or a log line. Applying it twice changes nothing more.
pub fn redact_secrets(input: &str) -> String {
    let rules = rules();
    let keep = |_: &Captures, prefix: &str| format!("{prefix}{MASK}");
    let mut out = rules.token.replace_all(input, "pimc_[REDACTED]").into_owned();
    out = rules.url_credentials.replace_all(&out, |c: &Captures| format!("{}{MASK}@", &c[1])).into_owned();
    out = rules.header_flag.replace_all(&out, |c: &Captures| format!("{}{}: {MASK}", &c[1], &c[2])).into_owned();
    out = rules.authorization.replace_all(&out, |c: &Captures| keep(c, &c[1])).into_owned();
    out = rules.basic_flag.replace_all(&out, |c: &Captures| keep(c, &c[1])).into_owned();
    out = rules.user_flag.replace_all(&out, |c: &Captures| keep(c, &c[1])).into_owned();
    out = rules.secret_flag.replace_all(&out, |c: &Captures| keep(c, &c[1])).into_owned();
    out = rules.bearer.replace_all(&out, |c: &Captures| keep(c, &c[1])).into_owned();
    out = rules.assignment.replace_all(&out, |c: &Captures| format!("{}={MASK}", &c[1])).into_owned();
    out
}

/// One short redacted line, for a menu-bar status or a receipt: the first non-empty line, whitespace collapsed, cut to `max` characters.
pub fn sanitize_summary(input: &str, max: usize) -> String {
    let first = input.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    let collapsed = redact_secrets(first).split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max {
        return collapsed;
    }
    let mut cut: String = collapsed.chars().take(max.saturating_sub(1).max(1)).collect();
    cut.push('…');
    cut
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReceiptState {
    Started,
    Completed,
    Failed,
    /// The Outpost went away mid-way: whether it happened is not known, and it is never silently run again.
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub operation_id: String,
    pub outpost_id: String,
    pub capability: String,
    pub summary: String,
    pub state: ReceiptState,
    pub timestamp_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BeginDecision {
    Proceed,
    /// The same operation already finished; its result is not repeated.
    DuplicateCompleted(Receipt),
    /// The same operation started and never said how it ended.
    UnknownPriorOutcome(Receipt),
}

/// Append-only receipts: a `0700` folder, a `0600` JSON-lines file, fsynced on every entry.
pub struct ReceiptJournal {
    path: PathBuf,
    entries: Mutex<BTreeMap<String, Receipt>>,
    order: Mutex<Vec<String>>,
}

impl ReceiptJournal {
    /// Opens (and replays) the journal. Anything still `started` was cut off by a restart, so it becomes `unknown`.
    pub fn open(path: impl Into<PathBuf>) -> std::io::Result<ReceiptJournal> {
        let journal = ReceiptJournal { path: path.into(), entries: Mutex::new(BTreeMap::new()), order: Mutex::new(Vec::new()) };
        if let Ok(text) = std::fs::read_to_string(&journal.path) {
            let mut entries = journal.entries.lock().unwrap();
            let mut order = journal.order.lock().unwrap();
            for line in text.lines().filter(|l| !l.trim().is_empty()) {
                if let Ok(receipt) = serde_json::from_str::<Receipt>(line) {
                    if !entries.contains_key(&receipt.operation_id) {
                        order.push(receipt.operation_id.clone());
                    }
                    entries.insert(receipt.operation_id.clone(), receipt);
                }
            }
            let cut_off: Vec<String> = entries.values().filter(|r| r.state == ReceiptState::Started).map(|r| r.operation_id.clone()).collect();
            drop((entries, order));
            for id in cut_off {
                let mut receipt = journal.entries.lock().unwrap()[&id].clone();
                receipt.state = ReceiptState::Unknown;
                receipt.timestamp_ms = now_ms();
                receipt.outcome = Some("Process restarted before completion; outcome unknown".into());
                journal.entries.lock().unwrap().insert(id, receipt.clone());
                journal.append(&receipt)?;
            }
        }
        Ok(journal)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn begin(&self, operation_id: &str, outpost_id: &str, capability: &str, summary: &str) -> std::io::Result<BeginDecision> {
        let existing = self.entries.lock().unwrap().get(operation_id).cloned();
        if let Some(existing) = existing {
            return Ok(match existing.state {
                ReceiptState::Completed => BeginDecision::DuplicateCompleted(existing),
                ReceiptState::Started | ReceiptState::Unknown => BeginDecision::UnknownPriorOutcome(existing),
                // A failed operation may be tried again.
                ReceiptState::Failed => return self.start(operation_id, outpost_id, capability, summary),
            });
        }
        self.start(operation_id, outpost_id, capability, summary)
    }

    fn start(&self, operation_id: &str, outpost_id: &str, capability: &str, summary: &str) -> std::io::Result<BeginDecision> {
        let receipt = Receipt {
            operation_id: operation_id.into(),
            outpost_id: outpost_id.into(),
            capability: capability.into(),
            summary: redact_secrets(summary),
            state: ReceiptState::Started,
            timestamp_ms: now_ms(),
            outcome: None,
        };
        self.remember(&receipt);
        self.append(&receipt)?;
        Ok(BeginDecision::Proceed)
    }

    pub fn finish(&self, operation_id: &str, state: ReceiptState, outcome: Option<&str>) -> std::io::Result<()> {
        let Some(mut receipt) = self.entries.lock().unwrap().get(operation_id).cloned() else { return Ok(()) };
        receipt.state = state;
        receipt.timestamp_ms = now_ms();
        if let Some(outcome) = outcome {
            receipt.outcome = Some(redact_secrets(outcome));
        }
        self.remember(&receipt);
        self.append(&receipt)
    }

    pub fn get(&self, operation_id: &str) -> Option<Receipt> {
        self.entries.lock().unwrap().get(operation_id).cloned()
    }

    /// The newest receipts first.
    pub fn recent(&self, limit: usize) -> Vec<Receipt> {
        let entries = self.entries.lock().unwrap();
        self.order.lock().unwrap().iter().rev().take(limit).filter_map(|id| entries.get(id).cloned()).collect()
    }

    fn remember(&self, receipt: &Receipt) {
        let mut entries = self.entries.lock().unwrap();
        if entries.insert(receipt.operation_id.clone(), receipt.clone()).is_none() {
            self.order.lock().unwrap().push(receipt.operation_id.clone());
        }
    }

    fn append(&self, receipt: &Receipt) -> std::io::Result<()> {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        }
        let mut file = std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&self.path)?;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        file.write_all(format!("{}\n", serde_json::to_string(receipt).map_err(std::io::Error::other)?).as_bytes())?;
        file.sync_all()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogLevel {
    Info,
    Warn,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogLine {
    pub at_ms: u64,
    pub level: LogLevel,
    pub text: String,
}

/// The last N lines the Outpost said, scrubbed of secrets, for the app's activity view. Never written to disk.
pub struct LogRing {
    capacity: usize,
    lines: Mutex<VecDeque<LogLine>>,
}

impl LogRing {
    pub fn new(capacity: usize) -> LogRing {
        LogRing { capacity: capacity.max(1), lines: Mutex::new(VecDeque::new()) }
    }

    pub fn push(&self, level: LogLevel, text: &str) -> LogLine {
        let line = LogLine { at_ms: now_ms(), level, text: sanitize_summary(text, 400) };
        let mut lines = self.lines.lock().unwrap();
        if lines.len() == self.capacity {
            lines.pop_front();
        }
        lines.push_back(line.clone());
        line
    }

    pub fn lines(&self) -> Vec<LogLine> {
        self.lines.lock().unwrap().iter().cloned().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn tokens_and_inline_credentials_never_survive() {
        let cases = [
            ("PIM_COMPUTER_TOKEN=pimc_abc123 node x.js", "pimc_abc123"),
            ("curl -H 'Authorization: Bearer sk-live-12345678' https://x", "sk-live-12345678"),
            ("curl https://user:hunter2@example.com/a", "hunter2"),
            ("psql postgres://u:p4ss@db/x", "p4ss"),
            ("tool --password swordfish --other 1", "swordfish"),
            ("tool --api-key=abcd1234 run", "abcd1234"),
            ("curl -u admin:secret https://x", "admin:secret"),
            ("export GITHUB_TOKEN=ghp_xxxxxxxx; git push", "ghp_xxxxxxxx"),
            ("echo Bearer abcdefghijkl", "abcdefghijkl"),
        ];
        for (input, secret) in cases {
            let out = redact_secrets(input);
            assert!(!out.contains(secret), "{input} -> {out}");
            assert!(out.contains(MASK) || out.contains("pimc_[REDACTED]"), "{input} -> {out}");
            assert_eq!(redact_secrets(&out), out, "redaction is stable: {out}");
        }
        assert_eq!(redact_secrets("ls -la /tmp && echo hello"), "ls -la /tmp && echo hello");
    }

    #[test]
    fn a_summary_is_one_short_clean_line() {
        assert_eq!(sanitize_summary("\n\n  echo   hi\nsecond", 100), "echo hi");
        let long = sanitize_summary(&"x".repeat(300), 20);
        assert_eq!(long.chars().count(), 20);
        assert!(long.ends_with('…'));
        assert!(!sanitize_summary("deploy --token=abc123", 100).contains("abc123"));
    }

    #[test]
    fn the_journal_is_private_durable_and_redacted() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state/receipts.jsonl");
        let journal = ReceiptJournal::open(&path).unwrap();
        assert_eq!(journal.begin("op1", "out_1", "exec", "run deploy --token=hunter22 now").unwrap(), BeginDecision::Proceed);
        journal.finish("op1", ReceiptState::Completed, Some("ok Bearer abcdefghijkl")).unwrap();
        assert_eq!(std::fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("hunter22") && !text.contains("abcdefghijkl"), "{text}");
        assert!(matches!(journal.begin("op1", "out_1", "exec", "again").unwrap(), BeginDecision::DuplicateCompleted(r) if r.state == ReceiptState::Completed));
    }

    #[test]
    fn a_receipt_left_started_by_a_restart_is_unknown_and_not_rerun() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("receipts.jsonl");
        {
            let journal = ReceiptJournal::open(&path).unwrap();
            journal.begin("op1", "out_1", "files", "write a").unwrap();
            journal.begin("op2", "out_1", "files", "write b").unwrap();
            journal.finish("op2", ReceiptState::Completed, None).unwrap();
        }
        let journal = ReceiptJournal::open(&path).unwrap();
        assert_eq!(journal.get("op1").unwrap().state, ReceiptState::Unknown);
        assert_eq!(journal.get("op2").unwrap().state, ReceiptState::Completed);
        assert!(matches!(journal.begin("op1", "out_1", "files", "write a").unwrap(), BeginDecision::UnknownPriorOutcome(_)));
        // The promotion is itself durable: a third open sees `unknown`, not `started`.
        let again = ReceiptJournal::open(&path).unwrap();
        assert_eq!(again.get("op1").unwrap().state, ReceiptState::Unknown);
        assert_eq!(again.recent(1)[0].operation_id, "op2");
    }

    #[test]
    fn a_failed_operation_may_be_tried_again() {
        let dir = tempfile::tempdir().unwrap();
        let journal = ReceiptJournal::open(dir.path().join("r.jsonl")).unwrap();
        journal.begin("op", "o", "exec", "x").unwrap();
        journal.finish("op", ReceiptState::Failed, Some("exit 1")).unwrap();
        assert_eq!(journal.begin("op", "o", "exec", "x").unwrap(), BeginDecision::Proceed);
    }

    #[test]
    fn the_log_ring_is_bounded_and_scrubbed() {
        let ring = LogRing::new(3);
        for i in 0..5 {
            ring.push(LogLevel::Info, &format!("line {i} pimc_secretvalue"));
        }
        let lines = ring.lines();
        assert_eq!(lines.len(), 3);
        assert!(lines[0].text.starts_with("line 2"));
        assert!(lines.iter().all(|l| !l.text.contains("secretvalue")));
    }
}
