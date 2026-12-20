//! Observations wait here, on disk, until the space has durably taken them. The spool is bounded in bytes, entries and age; when it must drop
//! something, the loss is recorded as a gap the space is told about, never silently. A restart finds the same entries, in the same order.
//!
//! The file is an append-only log of operations (`epoch`, `add`, `ack`, `end`), replayed on open and compacted when most of it is history.

use std::collections::BTreeMap;
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The limits of `HARD_LIMITS` in `services/computer/triggers-runtime.ts`.
#[derive(Debug, Clone, Copy)]
pub struct SpoolLimits {
    pub bytes: usize,
    pub entries: usize,
    pub ttl_ms: u64,
}

impl Default for SpoolLimits {
    fn default() -> SpoolLimits {
        SpoolLimits { bytes: 32 * 1024 * 1024, entries: 100_000, ttl_ms: 24 * 60 * 60_000 }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    pub position: u64,
    pub cursor: Option<String>,
}

/// An observation, or a gap: a record that observations were lost, with how many for each reason.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub seq: u64,
    pub event_id: String,
    pub trigger_id: Option<String>,
    pub source_id: Option<String>,
    pub revision: Option<u64>,
    pub generation: Option<u64>,
    pub occurred_at: u64,
    pub data: Value,
    pub checkpoint: Option<Checkpoint>,
    /// For a gap: `{ reason: count }`. An observation has none.
    pub gap: Option<Value>,
    pub enqueued_at: u64,
}

impl Entry {
    fn size(&self) -> usize {
        serde_json::to_string(self).map(|s| s.len()).unwrap_or(0) + 1
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ended {
    pub generation: u64,
    pub source_id: String,
    pub config_hash: String,
    pub code: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Op {
    Epoch { epoch: u64, next_seq: u64 },
    Add { entry: Entry },
    Ack { seq: u64 },
    End { trigger_id: String, ended: Ended },
}

pub struct Spool {
    path: PathBuf,
    limits: SpoolLimits,
    epoch: Option<u64>,
    next_seq: u64,
    entries: BTreeMap<u64, Entry>,
    bytes: usize,
    ended: BTreeMap<String, Ended>,
    log_lines: usize,
}

impl Spool {
    /// Opens (and replays) the spool in `dir`, a private folder.
    pub fn open(dir: &Path, limits: SpoolLimits) -> std::io::Result<Spool> {
        std::fs::create_dir_all(dir)?;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        let mut spool =
            Spool { path: dir.join("spool.jsonl"), limits, epoch: None, next_seq: 1, entries: BTreeMap::new(), bytes: 0, ended: BTreeMap::new(), log_lines: 0 };
        if let Ok(text) = std::fs::read_to_string(&spool.path) {
            for line in text.lines() {
                // A line cut short by a crash is the end of what was written; everything before it stands.
                let Ok(op) = serde_json::from_str::<Op>(line) else { break };
                spool.log_lines += 1;
                match op {
                    Op::Epoch { epoch, next_seq } => {
                        spool.epoch = Some(epoch);
                        spool.next_seq = spool.next_seq.max(next_seq);
                    }
                    Op::Add { entry } => {
                        spool.next_seq = spool.next_seq.max(entry.seq + 1);
                        spool.bytes += entry.size();
                        spool.entries.insert(entry.seq, entry);
                    }
                    Op::Ack { seq } => {
                        if let Some(entry) = spool.entries.remove(&seq) {
                            spool.bytes -= entry.size();
                        }
                    }
                    Op::End { trigger_id, ended } => {
                        spool.ended.insert(trigger_id, ended);
                    }
                }
            }
        }
        Ok(spool)
    }

    pub fn epoch(&self) -> Option<u64> {
        self.epoch
    }
    pub fn count(&self) -> usize {
        self.entries.len()
    }
    pub fn entries(&self) -> Vec<&Entry> {
        self.entries.values().collect()
    }
    pub fn get(&self, seq: u64) -> Option<&Entry> {
        self.entries.get(&seq)
    }
    pub fn ended(&self, trigger_id: &str) -> Option<&Ended> {
        self.ended.get(trigger_id)
    }

    fn append(&mut self, op: &Op) -> std::io::Result<()> {
        let mut file = std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&self.path)?;
        file.write_all(format!("{}\n", serde_json::to_string(op).map_err(std::io::Error::other)?).as_bytes())?;
        file.sync_all()?;
        self.log_lines += 1;
        if self.log_lines > 1024 && self.log_lines > 4 * (self.entries.len() + self.ended.len() + 1) {
            self.compact()?;
        }
        Ok(())
    }

    /// Rewrites the log as only what is live, in one atomic step.
    fn compact(&mut self) -> std::io::Result<()> {
        let mut text = String::new();
        let mut push = |op: &Op| -> std::io::Result<()> {
            text.push_str(&serde_json::to_string(op).map_err(std::io::Error::other)?);
            text.push('\n');
            Ok(())
        };
        if let Some(epoch) = self.epoch {
            push(&Op::Epoch { epoch, next_seq: self.next_seq })?;
        }
        for (trigger_id, ended) in &self.ended {
            push(&Op::End { trigger_id: trigger_id.clone(), ended: ended.clone() })?;
        }
        for entry in self.entries.values() {
            push(&Op::Add { entry: entry.clone() })?;
        }
        let lines = text.lines().count();
        let temp = self.path.with_extension("tmp");
        let mut file = std::fs::OpenOptions::new().create(true).write(true).truncate(true).mode(0o600).open(&temp)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&temp, &self.path)?;
        self.log_lines = lines;
        Ok(())
    }

    /// Takes a new epoch. What the old one still held is lost to the space for good, and says so: one gap for each trigger, counting
    /// those observations as `epoch_replaced`. The new epoch and the gaps are one commit.
    pub fn set_epoch(&mut self, epoch: u64, now_ms: u64) -> std::io::Result<()> {
        let mut lost: BTreeMap<Option<String>, (Entry, u64)> = BTreeMap::new();
        for entry in self.entries.values() {
            let slot = lost.entry(entry.trigger_id.clone()).or_insert_with(|| (entry.clone(), 0));
            slot.1 += entry.gap.as_ref().map(|g| g.as_object().map(|o| o.values().filter_map(Value::as_u64).sum::<u64>()).unwrap_or(1)).unwrap_or(1);
            slot.0.occurred_at = slot.0.occurred_at.min(entry.occurred_at);
        }
        let (old_epoch, old_entries) = (self.epoch, std::mem::take(&mut self.entries));
        self.bytes = 0;
        self.epoch = Some(epoch);
        let mut gaps = Vec::new();
        for (_, (first, count)) in lost {
            let seq = self.next_seq;
            self.next_seq += 1;
            let gap = Entry {
                seq,
                event_id: format!("gap-{}", uuid::Uuid::new_v4()),
                trigger_id: first.trigger_id,
                source_id: first.source_id,
                revision: first.revision,
                generation: first.generation,
                occurred_at: now_ms,
                data: Value::Null,
                checkpoint: None,
                gap: Some(serde_json::json!({ "epoch_replaced": count, "from": first.occurred_at, "to": now_ms })),
                enqueued_at: now_ms,
            };
            self.bytes += gap.size();
            gaps.push(gap);
        }
        for gap in &gaps {
            self.entries.insert(gap.seq, gap.clone());
        }
        // The commit: the epoch and the entries that stand for the loss replace the log together.
        if let Err(e) = self.compact() {
            self.epoch = old_epoch;
            self.entries = old_entries;
            self.bytes = self.entries.values().map(Entry::size).sum();
            return Err(e);
        }
        Ok(())
    }

    /// Adds an observation. Past the limits the oldest entries go, each loss counted in a gap; an observation too big for the limits is refused.
    pub fn add(&mut self, mut entry: Entry, now_ms: u64) -> std::io::Result<Vec<Entry>> {
        entry.seq = self.next_seq;
        entry.enqueued_at = now_ms;
        self.next_seq += 1;
        let mut gaps = self.expire(now_ms)?;
        if entry.size() > self.limits.bytes {
            return Ok(gaps);
        }
        self.bytes += entry.size();
        self.append(&Op::Add { entry: entry.clone() })?;
        self.entries.insert(entry.seq, entry);
        while self.bytes > self.limits.bytes || self.entries.len() > self.limits.entries {
            let Some((&oldest, _)) = self.entries.iter().next() else { break };
            let dropped = self.entries.remove(&oldest).unwrap();
            self.bytes -= dropped.size();
            self.append(&Op::Ack { seq: oldest })?;
            gaps.push(dropped);
        }
        Ok(gaps)
    }

    /// Removes what has waited longer than the limit, and gives what it removed so the loss can be counted.
    pub fn expire(&mut self, now_ms: u64) -> std::io::Result<Vec<Entry>> {
        let stale: Vec<u64> = self.entries.values().filter(|e| now_ms.saturating_sub(e.enqueued_at) > self.limits.ttl_ms).map(|e| e.seq).collect();
        let mut gone = Vec::new();
        for seq in stale {
            if let Some(entry) = self.entries.remove(&seq) {
                self.bytes -= entry.size();
                self.append(&Op::Ack { seq })?;
                gone.push(entry);
            }
        }
        Ok(gone)
    }

    pub fn ack(&mut self, seq: u64) -> std::io::Result<bool> {
        let Some(entry) = self.entries.remove(&seq) else { return Ok(false) };
        self.bytes -= entry.size();
        self.append(&Op::Ack { seq })?;
        Ok(true)
    }

    /// Records that a trigger's generation ended for good, so nothing runs it again until the space makes a new generation.
    pub fn end(&mut self, trigger_id: &str, ended: Ended) -> std::io::Result<()> {
        self.ended.insert(trigger_id.to_string(), ended.clone());
        self.append(&Op::End { trigger_id: trigger_id.to_string(), ended })
    }

    pub fn next_seq(&mut self) -> u64 {
        let seq = self.next_seq;
        self.next_seq += 1;
        seq
    }
}

pub fn observation(trigger_id: &str, source_id: &str, revision: u64, generation: u64, occurred_at: u64, data: Value, checkpoint: Option<Checkpoint>) -> Entry {
    Entry {
        seq: 0,
        event_id: format!("ev_{}", uuid::Uuid::new_v4().simple()),
        trigger_id: Some(trigger_id.to_string()),
        source_id: Some(source_id.to_string()),
        revision: Some(revision),
        generation: Some(generation),
        occurred_at,
        data,
        checkpoint,
        gap: None,
        enqueued_at: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::os::unix::fs::PermissionsExt;

    fn entry(n: u64) -> Entry {
        observation("trg_1", "trg_1#1", 1, 1, 1000 + n, json!({ "n": n }), Some(Checkpoint { position: n, cursor: None }))
    }

    fn open(dir: &Path) -> Spool {
        Spool::open(dir, SpoolLimits::default()).unwrap()
    }

    #[test]
    fn entries_survive_a_restart_in_order_and_acks_remove_them() {
        let dir = tempfile::tempdir().unwrap();
        let spool_dir = dir.path().join("rt");
        {
            let mut spool = open(&spool_dir);
            spool.set_epoch(3, 10).unwrap();
            for n in 1..=3 {
                spool.add(entry(n), 100).unwrap();
            }
            assert!(spool.ack(2).unwrap());
            assert!(!spool.ack(2).unwrap(), "an entry is taken out once");
        }
        assert_eq!(std::fs::metadata(&spool_dir).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::metadata(spool_dir.join("spool.jsonl")).unwrap().permissions().mode() & 0o777, 0o600);
        let mut spool = open(&spool_dir);
        assert_eq!(spool.epoch(), Some(3));
        assert_eq!(spool.entries().iter().map(|e| e.data["n"].as_u64().unwrap()).collect::<Vec<_>>(), [1, 3]);
        assert_eq!(spool.entries().iter().map(|e| e.seq).collect::<Vec<_>>(), [1, 3]);
        spool.add(entry(4), 100).unwrap();
        assert_eq!(spool.entries().last().unwrap().seq, 4, "sequence numbers never repeat, even those that were acked");
    }

    #[test]
    fn a_log_cut_short_by_a_crash_keeps_everything_before_the_cut() {
        let dir = tempfile::tempdir().unwrap();
        {
            let mut spool = open(dir.path());
            spool.add(entry(1), 1).unwrap();
            spool.add(entry(2), 1).unwrap();
        }
        let path = dir.path().join("spool.jsonl");
        let mut text = std::fs::read_to_string(&path).unwrap();
        text.push_str("{\"add\":{\"entry\":{\"seq\":3,\"eve");
        std::fs::write(&path, text).unwrap();
        assert_eq!(open(dir.path()).count(), 2);
    }

    #[test]
    fn past_its_limits_the_spool_drops_the_oldest_and_hands_them_back_to_be_counted() {
        let dir = tempfile::tempdir().unwrap();
        let mut spool = Spool::open(dir.path(), SpoolLimits { bytes: 1 << 20, entries: 3, ttl_ms: 1_000 }).unwrap();
        let mut dropped = Vec::new();
        for n in 1..=5 {
            dropped.extend(spool.add(entry(n), 10).unwrap());
        }
        assert_eq!(spool.entries().iter().map(|e| e.data["n"].as_u64().unwrap()).collect::<Vec<_>>(), [3, 4, 5]);
        assert_eq!(dropped.iter().map(|e| e.data["n"].as_u64().unwrap()).collect::<Vec<_>>(), [1, 2]);
        // Age: what waited longer than the ttl goes at the next add.
        let gone = spool.add(entry(6), 10 + 1_001).unwrap();
        assert_eq!(gone.len(), 3);
        assert_eq!(spool.count(), 1);
        let bytes_limited = tempfile::tempdir().unwrap();
        let mut small = Spool::open(bytes_limited.path(), SpoolLimits { bytes: 600, entries: 100, ttl_ms: u64::MAX }).unwrap();
        let mut big = entry(1);
        big.data = json!({ "blob": "x".repeat(10_000) });
        assert!(small.add(big, 1).unwrap().is_empty());
        assert_eq!(small.count(), 0, "an observation larger than the whole spool is refused, not stored");
        for n in 0..10 {
            small.add(entry(n), 1).unwrap();
        }
        assert!(small.count() < 10, "the byte limit holds: {}", small.count());
        assert!(small.count() > 0);
    }

    #[test]
    fn a_new_epoch_turns_what_the_old_one_held_into_one_gap_for_each_trigger() {
        let dir = tempfile::tempdir().unwrap();
        let mut spool = open(dir.path());
        spool.set_epoch(1, 5).unwrap();
        spool.add(entry(1), 5).unwrap();
        spool.add(entry(2), 5).unwrap();
        let mut other = entry(3);
        other.trigger_id = Some("trg_2".into());
        spool.add(other, 5).unwrap();
        spool.set_epoch(2, 99).unwrap();
        let gaps: Vec<&Entry> = spool.entries();
        assert_eq!(gaps.len(), 2);
        assert!(gaps.iter().all(|g| g.gap.is_some() && g.data.is_null()));
        let first = gaps.iter().find(|g| g.trigger_id.as_deref() == Some("trg_1")).unwrap();
        assert_eq!(first.gap.as_ref().unwrap()["epoch_replaced"], 2);
        assert_eq!(spool.epoch(), Some(2));
        assert!(gaps.iter().all(|g| g.seq > 3), "a gap takes a sequence number of its own");
        let again = open(dir.path());
        assert_eq!((again.epoch(), again.count()), (Some(2), 2), "and the change is durable");
    }

    #[test]
    fn an_ended_generation_stays_ended_across_restarts() {
        let dir = tempfile::tempdir().unwrap();
        {
            let mut spool = open(dir.path());
            spool.end("trg_1", Ended { generation: 4, source_id: "trg_1#4".into(), config_hash: "ab".into(), code: "process_exited".into() }).unwrap();
        }
        assert_eq!(open(dir.path()).ended("trg_1").unwrap().code, "process_exited");
    }

    #[test]
    fn a_long_log_is_compacted_without_losing_a_live_entry() {
        let dir = tempfile::tempdir().unwrap();
        let mut spool = open(dir.path());
        spool.set_epoch(1, 1).unwrap();
        spool.add(entry(0), 1).unwrap();
        for n in 1..=1200 {
            spool.add(entry(n), 1).unwrap();
            spool.ack(n + 1).unwrap();
        }
        let lines = std::fs::read_to_string(dir.path().join("spool.jsonl")).unwrap().lines().count();
        assert!(lines < 2400, "history was compacted away: {lines} lines");
        let again = open(dir.path());
        assert_eq!(again.count(), 1);
        assert_eq!(again.entries()[0].data["n"], 0);
        assert_eq!(again.epoch(), Some(1));
    }
}
