//! The durable receipt journal: one JSON line for each change of state of each operation, in a `0600` file inside a `0700` folder.
//! It stops a retried call from doing its side effect twice, and when this process dies mid-call the entry reads back as `unknown`
//! (never silently as done, never run again). Summaries and outcomes are redacted before they are written.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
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

/// What a call finds when it asks to begin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Begin {
    Proceed,
    /// It already completed: the caller answers from the record and does nothing.
    DuplicateCompleted(Receipt),
    /// An earlier attempt started and never reported: whether it ran is unknown, so it is not run again.
    UnknownPriorOutcome(Receipt),
}

struct Inner {
    entries: HashMap<String, Receipt>,
    order: Vec<String>,
}

pub struct ReceiptJournal {
    path: PathBuf,
    inner: Mutex<Inner>,
}

impl ReceiptJournal {
    /// Opens the journal and reads it back. An operation still `started` was interrupted by a restart: it is recorded as `unknown`.
    pub fn open(path: impl Into<PathBuf>) -> std::io::Result<ReceiptJournal> {
        let path = path.into();
        let journal = ReceiptJournal { path, inner: Mutex::new(Inner { entries: HashMap::new(), order: Vec::new() }) };
        journal.ensure_private_dir()?;
        let text = fs::read_to_string(&journal.path).unwrap_or_default();
        let mut inner = journal.inner.lock().unwrap_or_else(|e| e.into_inner());
        for line in text.lines().filter(|l| !l.trim().is_empty()) {
            // A line cut short by a crash does not read; the ones before it do.
            if let Ok(receipt) = serde_json::from_str::<Receipt>(line) {
                if !inner.entries.contains_key(&receipt.operation_id) {
                    inner.order.push(receipt.operation_id.clone());
                }
                inner.entries.insert(receipt.operation_id.clone(), receipt);
            }
        }
        let interrupted: Vec<String> = inner.order.iter().filter(|id| inner.entries[*id].state == ReceiptState::Started).cloned().collect();
        for id in interrupted {
            let mut receipt = inner.entries[&id].clone();
            receipt.state = ReceiptState::Unknown;
            receipt.timestamp_ms = now_ms();
            receipt.outcome = Some("Process restarted before completion; outcome unknown".into());
            journal.append(&receipt)?;
            inner.entries.insert(id, receipt);
        }
        drop(inner);
        Ok(journal)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn ensure_private_dir(&self) -> std::io::Result<()> {
        if let Some(dir) = self.path.parent().filter(|d| !d.as_os_str().is_empty()) {
            fs::create_dir_all(dir)?;
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }

    fn append(&self, receipt: &Receipt) -> std::io::Result<()> {
        self.ensure_private_dir()?;
        let mut file = OpenOptions::new().create(true).append(true).mode(0o600).open(&self.path)?;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        let mut line = serde_json::to_vec(receipt).map_err(std::io::Error::other)?;
        line.push(b'\n');
        file.write_all(&line)?;
        file.sync_all()
    }

    /// Records that an operation is starting, unless it has been seen before.
    pub fn begin(&self, operation_id: &str, outpost_id: &str, capability: &str, summary: &str) -> std::io::Result<Begin> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = inner.entries.get(operation_id) {
            return Ok(match existing.state {
                ReceiptState::Completed => Begin::DuplicateCompleted(existing.clone()),
                _ => Begin::UnknownPriorOutcome(existing.clone()),
            });
        }
        let receipt = Receipt {
            operation_id: operation_id.to_string(),
            outpost_id: outpost_id.to_string(),
            capability: capability.to_string(),
            summary: redact_secrets(summary),
            state: ReceiptState::Started,
            timestamp_ms: now_ms(),
            outcome: None,
        };
        self.append(&receipt)?;
        inner.order.push(operation_id.to_string());
        inner.entries.insert(operation_id.to_string(), receipt);
        Ok(Begin::Proceed)
    }

    /// Records how an operation ended. Returns the receipt as written, for whoever shows it.
    pub fn finish(&self, operation_id: &str, state: ReceiptState, outcome: Option<&str>) -> std::io::Result<Option<Receipt>> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(existing) = inner.entries.get(operation_id).cloned() else { return Ok(None) };
        let updated = Receipt { state, timestamp_ms: now_ms(), outcome: outcome.map(redact_secrets).or(existing.outcome.clone()), ..existing };
        self.append(&updated)?;
        inner.entries.insert(operation_id.to_string(), updated.clone());
        Ok(Some(updated))
    }

    pub fn get(&self, operation_id: &str) -> Option<Receipt> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).entries.get(operation_id).cloned()
    }

    /// The newest `limit` operations, newest first.
    pub fn recent(&self, limit: usize) -> Vec<Receipt> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.order.iter().rev().take(limit).filter_map(|id| inner.entries.get(id).cloned()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mode(path: &Path) -> u32 {
        fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn the_file_and_its_folder_are_private_and_hold_no_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pim/receipts.jsonl");
        let journal = ReceiptJournal::open(&path).unwrap();
        assert_eq!(journal.begin("op-1", "out_1", "exec", "curl -H 'Authorization: Bearer abcdefghijkl' https://u:hunter2@x.example").unwrap(), Begin::Proceed);
        journal.finish("op-1", ReceiptState::Failed, Some("pimc_o_abc_secret was rejected")).unwrap();
        assert_eq!((mode(&path), mode(path.parent().unwrap())), (0o600, 0o700));
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains("abcdefghijkl") && !text.contains("hunter2") && !text.contains("secret"), "{text}");
        assert_eq!(text.lines().count(), 2, "one line per change of state");
    }

    #[test]
    fn a_completed_operation_is_not_run_twice() {
        let dir = tempfile::tempdir().unwrap();
        let journal = ReceiptJournal::open(dir.path().join("r/receipts.jsonl")).unwrap();
        assert_eq!(journal.begin("op", "o", "files", "write a.txt").unwrap(), Begin::Proceed);
        journal.finish("op", ReceiptState::Completed, Some("ok")).unwrap();
        assert!(matches!(journal.begin("op", "o", "files", "write a.txt").unwrap(), Begin::DuplicateCompleted(r) if r.outcome.as_deref() == Some("ok")));
    }

    #[test]
    fn an_interrupted_operation_reads_back_as_unknown_and_is_not_rerun() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("r/receipts.jsonl");
        {
            let journal = ReceiptJournal::open(&path).unwrap();
            journal.begin("op", "o", "exec", "rm -rf build").unwrap();
            // The process dies here: no finish.
        }
        let journal = ReceiptJournal::open(&path).unwrap();
        let receipt = journal.get("op").unwrap();
        assert_eq!(receipt.state, ReceiptState::Unknown);
        assert!(matches!(journal.begin("op", "o", "exec", "rm -rf build").unwrap(), Begin::UnknownPriorOutcome(_)));
        // And it stays unknown on the next start too: it was written down.
        assert_eq!(ReceiptJournal::open(&path).unwrap().get("op").unwrap().state, ReceiptState::Unknown);
    }

    #[test]
    fn a_torn_last_line_does_not_lose_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("r/receipts.jsonl");
        let journal = ReceiptJournal::open(&path).unwrap();
        journal.begin("a", "o", "exec", "one").unwrap();
        journal.finish("a", ReceiptState::Completed, None).unwrap();
        drop(journal);
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"{\"operationId\":\"b\",\"outp").unwrap();
        let journal = ReceiptJournal::open(&path).unwrap();
        assert_eq!(journal.get("a").unwrap().state, ReceiptState::Completed);
        assert!(journal.get("b").is_none());
        assert_eq!(journal.recent(10).len(), 1);
    }

    #[test]
    fn recent_lists_newest_first() {
        let dir = tempfile::tempdir().unwrap();
        let journal = ReceiptJournal::open(dir.path().join("r/receipts.jsonl")).unwrap();
        for id in ["a", "b", "c"] {
            journal.begin(id, "o", "files", id).unwrap();
        }
        let ids: Vec<String> = journal.recent(2).into_iter().map(|r| r.operation_id).collect();
        assert_eq!(ids, ["c", "b"]);
    }
}
