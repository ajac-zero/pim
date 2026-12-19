//! The receipt journal: one line of JSON in `receipts.jsonl` for every call that did, or may have done, something on
//! this computer. It lives in a `0700` folder as a `0600` file, never holds a secret (summaries and outcomes are
//! redacted), and a call that was still running when the app died is read back as `unknown`, never as done or undone.
//! `LocalReceiptJournal` in `services/computer/outpost-control.ts` is its source.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::control::now_ms;
use crate::redact::redact_secrets;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReceiptState {
    Started,
    Completed,
    Failed,
    /// Stopped by the person, or the connection ended, before it finished: what it did so far stays done.
    Interrupted,
    /// Found unfinished after a restart: nobody knows how far it got.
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
pub enum Begin {
    Proceed,
    /// The same operation already finished: its result is not run again.
    DuplicateCompleted(Receipt),
    /// The same operation was started and its end is not known: it is not run again without a person saying so.
    UnknownPriorOutcome(Receipt),
}

const KEEP: usize = 500;
const COMPACT_ABOVE_BYTES: u64 = 1_048_576;

struct Inner {
    order: Vec<String>,
    entries: HashMap<String, Receipt>,
}

pub struct ReceiptJournal {
    path: PathBuf,
    inner: Mutex<Inner>,
}

impl ReceiptJournal {
    pub fn open(path: impl Into<PathBuf>) -> std::io::Result<ReceiptJournal> {
        let journal = ReceiptJournal { path: path.into(), inner: Mutex::new(Inner { order: Vec::new(), entries: HashMap::new() }) };
        journal.load()?;
        Ok(journal)
    }

    fn load(&self) -> std::io::Result<()> {
        let text = match std::fs::read_to_string(&self.path) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        let mut inner = self.inner.lock().unwrap();
        for line in text.lines().filter(|l| !l.trim().is_empty()) {
            if let Ok(receipt) = serde_json::from_str::<Receipt>(line) {
                if !inner.entries.contains_key(&receipt.operation_id) {
                    inner.order.push(receipt.operation_id.clone());
                }
                inner.entries.insert(receipt.operation_id.clone(), receipt);
            }
        }
        let unfinished: Vec<Receipt> = inner.entries.values().filter(|r| r.state == ReceiptState::Started).cloned().collect();
        for mut receipt in unfinished {
            receipt.state = ReceiptState::Unknown;
            receipt.timestamp_ms = now_ms();
            receipt.outcome = Some("The app stopped before this finished; how far it got is not known".into());
            self.append(&receipt)?;
            inner.entries.insert(receipt.operation_id.clone(), receipt);
        }
        Ok(())
    }

    fn append(&self, receipt: &Receipt) -> std::io::Result<()> {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let dir = self.path.parent().unwrap_or(Path::new("."));
        std::fs::create_dir_all(dir)?;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        let mut file = std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&self.path)?;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        file.write_all(format!("{}\n", serde_json::to_string(receipt)?).as_bytes())?;
        file.sync_all()
    }

    /// Records that `operation_id` is starting, unless it already has a receipt that says not to run it again.
    pub fn begin(&self, operation_id: &str, outpost_id: &str, capability: &str, summary: &str) -> Begin {
        let mut inner = self.inner.lock().unwrap();
        if let Some(existing) = inner.entries.get(operation_id) {
            match existing.state {
                ReceiptState::Completed => return Begin::DuplicateCompleted(existing.clone()),
                ReceiptState::Started | ReceiptState::Unknown => return Begin::UnknownPriorOutcome(existing.clone()),
                ReceiptState::Failed | ReceiptState::Interrupted => {}
            }
        }
        let receipt = Receipt {
            operation_id: operation_id.into(),
            outpost_id: outpost_id.into(),
            capability: capability.into(),
            summary: redact_secrets(summary),
            state: ReceiptState::Started,
            timestamp_ms: now_ms(),
            outcome: None,
        };
        let _ = self.append(&receipt);
        if !inner.entries.contains_key(operation_id) {
            inner.order.push(operation_id.to_string());
        }
        inner.entries.insert(operation_id.to_string(), receipt);
        Begin::Proceed
    }

    pub fn finish(&self, operation_id: &str, state: ReceiptState, outcome: Option<&str>) {
        let mut inner = self.inner.lock().unwrap();
        let Some(existing) = inner.entries.get(operation_id).cloned() else { return };
        let receipt = Receipt { state, timestamp_ms: now_ms(), outcome: outcome.map(|o| redact_secrets(o).chars().take(300).collect()), ..existing };
        let _ = self.append(&receipt);
        inner.entries.insert(operation_id.to_string(), receipt);
        let big = std::fs::metadata(&self.path).map(|m| m.len() > COMPACT_ABOVE_BYTES).unwrap_or(false);
        if big && inner.order.len() > KEEP {
            let drop = inner.order.len() - KEEP;
            let gone: Vec<String> = inner.order.drain(..drop).collect();
            for id in gone {
                inner.entries.remove(&id);
            }
            let _ = self.rewrite(&inner);
        }
    }

    fn rewrite(&self, inner: &Inner) -> std::io::Result<()> {
        use std::os::unix::fs::OpenOptionsExt;
        let temp = self.path.with_extension("jsonl.tmp");
        let mut file = std::fs::OpenOptions::new().create(true).write(true).truncate(true).mode(0o600).open(&temp)?;
        for id in &inner.order {
            if let Some(receipt) = inner.entries.get(id) {
                file.write_all(format!("{}\n", serde_json::to_string(receipt)?).as_bytes())?;
            }
        }
        file.sync_all()?;
        std::fs::rename(temp, &self.path)
    }

    pub fn get(&self, operation_id: &str) -> Option<Receipt> {
        self.inner.lock().unwrap().entries.get(operation_id).cloned()
    }

    /// The newest `limit` receipts, newest first.
    pub fn recent(&self, limit: usize) -> Vec<Receipt> {
        let inner = self.inner.lock().unwrap();
        inner.order.iter().rev().take(limit).filter_map(|id| inner.entries.get(id).cloned()).collect()
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    #[test]
    fn a_receipt_goes_started_then_completed_in_a_private_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("outpost/receipts.jsonl");
        let journal = ReceiptJournal::open(&path).unwrap();
        assert_eq!(journal.begin("call-1", "out_1", "exec", "shell: ls"), Begin::Proceed);
        assert_eq!(journal.get("call-1").unwrap().state, ReceiptState::Started);
        journal.finish("call-1", ReceiptState::Completed, Some("exit 0"));
        assert_eq!(journal.get("call-1").unwrap().state, ReceiptState::Completed);
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::read_to_string(&path).unwrap().lines().count(), 2);
    }

    #[test]
    fn a_finished_operation_is_not_run_twice_and_an_unfinished_one_is_unknown_after_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("receipts.jsonl");
        {
            let journal = ReceiptJournal::open(&path).unwrap();
            journal.begin("done", "o", "files", "write a");
            journal.finish("done", ReceiptState::Completed, None);
            journal.begin("midway", "o", "exec", "deploy");
        }
        let journal = ReceiptJournal::open(&path).unwrap();
        assert_eq!(journal.get("midway").unwrap().state, ReceiptState::Unknown);
        assert!(matches!(journal.begin("done", "o", "files", "write a"), Begin::DuplicateCompleted(_)));
        assert!(matches!(journal.begin("midway", "o", "exec", "deploy"), Begin::UnknownPriorOutcome(_)));
        // restarting again does not rewrite what is already known
        let lines = std::fs::read_to_string(&path).unwrap().lines().count();
        drop(journal);
        let again = ReceiptJournal::open(&path).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap().lines().count(), lines);
        assert_eq!(again.get("midway").unwrap().state, ReceiptState::Unknown);
    }

    #[test]
    fn nothing_secret_is_written() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("receipts.jsonl");
        let journal = ReceiptJournal::open(&path).unwrap();
        journal.begin("c", "o", "exec", "curl -H 'Authorization: Bearer abcdefgh1234' --token pimc_secret_1");
        journal.finish("c", ReceiptState::Failed, Some("API_KEY=sk-live failed"));
        let text = std::fs::read_to_string(&path).unwrap();
        for secret in ["abcdefgh1234", "pimc_secret_1", "sk-live"] {
            assert!(!text.contains(secret), "{secret} leaked: {text}");
        }
    }

    #[test]
    fn recent_lists_newest_first_and_an_interrupted_call_may_be_tried_again() {
        let dir = tempfile::tempdir().unwrap();
        let journal = ReceiptJournal::open(dir.path().join("r.jsonl")).unwrap();
        for n in 0..5 {
            journal.begin(&format!("c{n}"), "o", "exec", &format!("job {n}"));
        }
        journal.finish("c2", ReceiptState::Interrupted, Some("Stopped by you"));
        let ids: Vec<_> = journal.recent(3).into_iter().map(|r| r.operation_id).collect();
        assert_eq!(ids, ["c4", "c3", "c2"]);
        assert_eq!(journal.begin("c2", "o", "exec", "job 2"), Begin::Proceed);
    }
}
