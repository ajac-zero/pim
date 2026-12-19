//! The transport spool: a journal on disk of what observers saw and the space has not yet taken, so that a lost
//! connection or a restart loses nothing. It is not history: an entry leaves when the space settles it, when its time
//! to live ends (leaving a *gap* that counts it), or when its epoch is replaced.
//!
//! One file, `journal`, in a `0700` folder, `0600`, opened with `O_NOFOLLOW`. Each commit is one line: 16 hex digits of
//! the SHA-256 of its JSON, a space, and the JSON. A line whose digest does not match, or that a crash cut short, is
//! skipped on opening. Every write is synced before it counts. The file is bounded (`max_bytes`) and rewritten with
//! only what is live, before an append would pass the bound and a little after entries leave.

use std::collections::BTreeMap;
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::control::now_ms;
use crate::tools::files::hex;

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub max_bytes: u64,
    pub max_entries: usize,
    /// Entries kept free for gaps: observations may not use them.
    pub reserve_entries: usize,
    pub ttl_ms: u64,
    pub scrub_after: Duration,
}

impl Default for Limits {
    fn default() -> Limits {
        Limits { max_bytes: 32 * 1024 * 1024, max_entries: 100_000, reserve_entries: 1024, ttl_ms: 24 * 3_600_000, scrub_after: Duration::from_secs(60) }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Body {
    Observation { revision: i64, occurred_at: i64, data: Value, checkpoint: Value, coalesced: Value },
    Gap { reasons: BTreeMap<String, u64>, from: i64, to: i64 },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    pub seq: u64,
    pub event_id: String,
    pub epoch: u64,
    pub trigger_id: String,
    pub source_id: String,
    pub generation: i64,
    pub created_ms: u64,
    #[serde(flatten)]
    pub body: Body,
}

impl Entry {
    /// The frame to send for it.
    pub fn frame(&self) -> Value {
        let common = json!({ "serverEpoch": self.epoch, "eventId": self.event_id, "triggerId": self.trigger_id, "sourceId": self.source_id, "generation": self.generation, "sequence": self.seq });
        let (kind, rest) = match &self.body {
            Body::Observation { revision, occurred_at, data, checkpoint, coalesced } => {
                ("observation", json!({ "revision": revision, "occurredAt": occurred_at, "data": data, "checkpoint": checkpoint, "coalesced": coalesced }))
            }
            Body::Gap { reasons, from, to } => ("gap", json!({ "reasons": reasons, "from": from, "to": to })),
        };
        let mut frame = super::protocol::frame(kind, common);
        frame.as_object_mut().unwrap().extend(rest.as_object().unwrap().clone());
        frame
    }

    pub fn is_gap(&self) -> bool {
        matches!(self.body, Body::Gap { .. })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpoolError {
    /// The spool is at its bounds: an event is refused, never dropped silently.
    Full,
    TooLarge,
    /// A write failed (a full or failing disk): nothing of it happened.
    Unavailable,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Line {
    Put(Box<Entry>),
    Del(Vec<u64>),
    Epoch(u64),
}

struct Inner {
    epoch: Option<u64>,
    next_seq: u64,
    entries: BTreeMap<u64, Entry>,
    file_bytes: u64,
    /// Lines for entries that have left: their bytes are still in the file until it is rewritten.
    retired: u64,
    retired_since: Option<Instant>,
}

pub struct Spool {
    path: PathBuf,
    limits: Limits,
    inner: Mutex<Inner>,
}

/// What opening found.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Recovery {
    pub torn: u64,
    pub corrupt: u64,
}

fn digest(json: &str) -> String {
    hex(&Sha256::digest(json.as_bytes()))[..16].to_string()
}

impl Spool {
    pub fn open(dir: &Path, limits: Limits) -> Result<(Spool, Recovery), String> {
        match std::fs::symlink_metadata(dir) {
            Ok(meta) if meta.file_type().is_symlink() => return Err("unsafe_path".into()),
            Ok(meta) if !meta.is_dir() => return Err("unsafe_path".into()),
            _ => {}
        }
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
        let path = dir.join("journal");
        let mut inner = Inner { epoch: None, next_seq: 1, entries: BTreeMap::new(), file_bytes: 0, retired: 0, retired_since: None };
        let mut recovery = Recovery::default();
        if path.exists() {
            let meta = std::fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err("unsafe_path".into());
            }
            let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
            let text = String::from_utf8_lossy(&bytes);
            let ended_cleanly = bytes.last() == Some(&b'\n') || bytes.is_empty();
            let lines: Vec<&str> = text.split('\n').collect();
            let last = lines.len().saturating_sub(1);
            for (index, line) in lines.iter().enumerate() {
                if line.is_empty() {
                    continue;
                }
                if index == last && !ended_cleanly {
                    recovery.torn += 1;
                    continue;
                }
                let parsed = line.split_once(' ').filter(|(sum, json)| digest(json) == *sum).and_then(|(_, json)| serde_json::from_str::<Line>(json).ok());
                match parsed {
                    Some(Line::Put(entry)) => {
                        inner.next_seq = inner.next_seq.max(entry.seq + 1);
                        inner.entries.insert(entry.seq, *entry);
                    }
                    Some(Line::Del(seqs)) => {
                        for seq in seqs {
                            if inner.entries.remove(&seq).is_some() {
                                inner.retired += 1;
                            }
                        }
                    }
                    Some(Line::Epoch(epoch)) => inner.epoch = Some(epoch),
                    None => recovery.corrupt += 1,
                }
            }
            inner.file_bytes = bytes.len() as u64;
            // a torn last line is cut off so the next append starts on a line of its own
            if !ended_cleanly {
                let keep = bytes.iter().rposition(|b| *b == b'\n').map(|i| i + 1).unwrap_or(0);
                let file = std::fs::OpenOptions::new().write(true).open(&path).map_err(|e| e.to_string())?;
                file.set_len(keep as u64).and_then(|_| file.sync_all()).map_err(|e| e.to_string())?;
                inner.file_bytes = keep as u64;
            }
            // epoch lines before the last put define the order; entries of an older epoch than the current one stay (the runtime settles them)
        }
        let spool = Spool { path, limits, inner: Mutex::new(inner) };
        // opening scrubs what already left
        if spool.inner.lock().unwrap().retired > 0 || recovery.corrupt > 0 {
            let _ = spool.rewrite(&mut spool.inner.lock().unwrap());
        }
        Ok((spool, recovery))
    }

    pub fn epoch(&self) -> Option<u64> {
        self.inner.lock().unwrap().epoch
    }

    pub fn count(&self) -> usize {
        self.inner.lock().unwrap().entries.len()
    }

    pub fn retired_bytes(&self) -> u64 {
        self.inner.lock().unwrap().retired
    }

    pub fn entries(&self) -> Vec<Entry> {
        self.inner.lock().unwrap().entries.values().cloned().collect()
    }

    pub fn entry(&self, seq: u64) -> Option<Entry> {
        self.inner.lock().unwrap().entries.get(&seq).cloned()
    }

    fn append(&self, inner: &mut Inner, line: &Line) -> Result<(), SpoolError> {
        let json = serde_json::to_string(line).map_err(|_| SpoolError::Unavailable)?;
        let text = format!("{} {json}\n", digest(&json));
        if inner.file_bytes + text.len() as u64 > self.limits.max_bytes {
            self.rewrite(inner)?;
            if inner.file_bytes + text.len() as u64 > self.limits.max_bytes {
                return Err(SpoolError::Full);
            }
        }
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&self.path)
            .map_err(|_| SpoolError::Unavailable)?;
        let _ = file.set_permissions(std::fs::Permissions::from_mode(0o600));
        let before = inner.file_bytes;
        match file.write_all(text.as_bytes()).and_then(|_| file.sync_data()) {
            Ok(()) => {
                inner.file_bytes += text.len() as u64;
                Ok(())
            }
            Err(_) => {
                // cut back to the last whole line before anything else is written
                let _ = file.set_len(before);
                Err(SpoolError::Unavailable)
            }
        }
    }

    /// Rewrites the journal with only what is live, through a temporary file, synced and renamed over it.
    fn rewrite(&self, inner: &mut Inner) -> Result<(), SpoolError> {
        let temp = self.path.with_file_name("journal.tmp");
        let mut text = String::new();
        let mut push = |line: &Line| {
            let json = serde_json::to_string(line).unwrap();
            text.push_str(&format!("{} {json}\n", digest(&json)));
        };
        if let Some(epoch) = inner.epoch {
            push(&Line::Epoch(epoch));
        }
        for entry in inner.entries.values() {
            push(&Line::Put(Box::new(entry.clone())));
        }
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temp)
            .map_err(|_| SpoolError::Unavailable)?;
        file.write_all(text.as_bytes()).and_then(|_| file.sync_all()).map_err(|_| SpoolError::Unavailable)?;
        std::fs::rename(&temp, &self.path).map_err(|_| SpoolError::Unavailable)?;
        inner.file_bytes = text.len() as u64;
        inner.retired = 0;
        inner.retired_since = None;
        Ok(())
    }

    pub fn set_epoch(&self, epoch: u64) -> Result<(), SpoolError> {
        let mut inner = self.inner.lock().unwrap();
        self.append(&mut inner, &Line::Epoch(epoch))?;
        inner.epoch = Some(epoch);
        Ok(())
    }

    /// Adds an entry (an observation, or a gap, which may use the reserve). The sequence is the runtime's own,
    /// increasing and never reused.
    pub fn put(&self, mut entry: Entry) -> Result<u64, SpoolError> {
        let mut inner = self.inner.lock().unwrap();
        let room = if entry.is_gap() { self.limits.max_entries } else { self.limits.max_entries.saturating_sub(self.limits.reserve_entries) };
        if inner.entries.len() >= room {
            return Err(SpoolError::Full);
        }
        entry.seq = inner.next_seq;
        self.append(&mut inner, &Line::Put(Box::new(entry.clone())))?;
        inner.next_seq += 1;
        let seq = entry.seq;
        inner.entries.insert(seq, entry);
        Ok(seq)
    }

    /// Takes entries out (the space settled them).
    pub fn remove(&self, seqs: &[u64]) -> Result<(), SpoolError> {
        let mut inner = self.inner.lock().unwrap();
        let present: Vec<u64> = seqs.iter().copied().filter(|s| inner.entries.contains_key(s)).collect();
        if present.is_empty() {
            return Ok(());
        }
        self.append(&mut inner, &Line::Del(present.clone()))?;
        for seq in &present {
            inner.entries.remove(seq);
        }
        inner.retired += present.len() as u64;
        inner.retired_since.get_or_insert_with(Instant::now);
        Ok(())
    }

    /// Replaces the epoch: every entry of an older epoch leaves unsent, in the same commit that sets the new epoch, and a
    /// gap per source counts what left. If the commit cannot be written nothing of it happened.
    pub fn replace_epoch(&self, epoch: u64) -> Result<(), SpoolError> {
        let mut inner = self.inner.lock().unwrap();
        let now = now_ms() as i64;
        let mut counts: BTreeMap<(String, String, i64), (u64, i64, i64)> = BTreeMap::new();
        for entry in inner.entries.values().filter(|e| e.epoch != epoch) {
            let (count, from, to) = counts.entry((entry.trigger_id.clone(), entry.source_id.clone(), entry.generation)).or_insert((0, now, 0));
            *count += match &entry.body {
                Body::Gap { reasons, .. } => reasons.values().sum::<u64>(),
                Body::Observation { .. } => 1,
            };
            let at = match &entry.body {
                Body::Observation { occurred_at, .. } => *occurred_at,
                Body::Gap { from, .. } => *from,
            };
            *from = (*from).min(at);
            *to = (*to).max(at);
        }
        let old: Vec<u64> = inner.entries.values().filter(|e| e.epoch != epoch).map(|e| e.seq).collect();
        let mut next = inner.next_seq;
        let mut gaps = Vec::new();
        for ((trigger_id, source_id, generation), (count, from, to)) in counts {
            gaps.push(Entry {
                seq: next,
                event_id: super::protocol::event_id(&source_id, None),
                epoch,
                trigger_id,
                source_id,
                generation,
                created_ms: now_ms(),
                body: Body::Gap { reasons: [("epoch_replaced".to_string(), count)].into(), from, to: to.max(from) },
            });
            next += 1;
        }
        // staged in a copy of the state: the file is rewritten from it, and only then does the real state change
        let mut staged = Inner {
            epoch: Some(epoch),
            next_seq: next,
            entries: inner.entries.clone(),
            file_bytes: inner.file_bytes,
            retired: inner.retired,
            retired_since: inner.retired_since,
        };
        for seq in &old {
            staged.entries.remove(seq);
        }
        for gap in gaps {
            staged.entries.insert(gap.seq, gap);
        }
        self.rewrite(&mut staged)?;
        *inner = staged;
        Ok(())
    }

    /// Takes out what has outlived its time to live, with a gap per source that counts it, in one commit.
    pub fn expire(&self, epoch: u64) -> Result<usize, SpoolError> {
        let mut inner = self.inner.lock().unwrap();
        let now = now_ms();
        let expired: Vec<Entry> = inner.entries.values().filter(|e| now.saturating_sub(e.created_ms) > self.limits.ttl_ms).cloned().collect();
        if expired.is_empty() {
            return Ok(0);
        }
        let mut counts: BTreeMap<(String, String, i64), (u64, i64, i64)> = BTreeMap::new();
        for entry in &expired {
            let at = match &entry.body {
                Body::Observation { occurred_at, .. } => *occurred_at,
                Body::Gap { from, .. } => *from,
            };
            let slot = counts.entry((entry.trigger_id.clone(), entry.source_id.clone(), entry.generation)).or_insert((0, at, at));
            slot.0 += 1;
            slot.1 = slot.1.min(at);
            slot.2 = slot.2.max(at);
        }
        let mut next = inner.next_seq;
        let mut staged = Inner {
            epoch: inner.epoch,
            next_seq: next,
            entries: inner.entries.clone(),
            file_bytes: inner.file_bytes,
            retired: inner.retired,
            retired_since: inner.retired_since,
        };
        for entry in &expired {
            staged.entries.remove(&entry.seq);
        }
        for ((trigger_id, source_id, generation), (count, from, to)) in counts {
            let gap = Entry {
                seq: next,
                event_id: super::protocol::event_id(&source_id, None),
                epoch,
                trigger_id,
                source_id,
                generation,
                created_ms: now,
                body: Body::Gap { reasons: [("expired".to_string(), count)].into(), from, to },
            };
            staged.entries.insert(next, gap);
            next += 1;
        }
        staged.next_seq = next;
        self.rewrite(&mut staged)?;
        *inner = staged;
        Ok(expired.len())
    }

    /// Rewrites the file without the entries that left, once they have been gone for `scrub_after`.
    pub fn scrub_if_due(&self) -> bool {
        let mut inner = self.inner.lock().unwrap();
        if inner.retired > 0 && inner.retired_since.is_some_and(|since| since.elapsed() >= self.limits.scrub_after) {
            return self.rewrite(&mut inner).is_ok();
        }
        false
    }

    pub fn file_bytes(&self) -> u64 {
        self.inner.lock().unwrap().file_bytes
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn observation(trigger: &str, epoch: u64, n: i64) -> Entry {
        Entry {
            seq: 0,
            event_id: format!("ev_{trigger}_{n}"),
            epoch,
            trigger_id: trigger.into(),
            source_id: format!("{trigger}#1"),
            generation: 1,
            created_ms: now_ms(),
            body: Body::Observation {
                revision: 1,
                occurred_at: 1000 + n,
                data: json!({ "n": n, "secret": "pw" }),
                checkpoint: Value::Null,
                coalesced: Value::Null,
            },
        }
    }

    fn spool(limits: Limits) -> (tempfile::TempDir, Spool) {
        let dir = tempfile::tempdir().unwrap();
        let (spool, _) = Spool::open(&dir.path().join("triggers"), limits).unwrap();
        (dir, spool)
    }

    #[test]
    fn entries_keep_their_sequence_and_event_id_across_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("t");
        let (first, second) = {
            let (spool, recovery) = Spool::open(&folder, Limits::default()).unwrap();
            assert_eq!(recovery, Recovery::default());
            spool.set_epoch(3).unwrap();
            (spool.put(observation("t1", 3, 1)).unwrap(), spool.put(observation("t1", 3, 2)).unwrap())
        };
        assert_eq!((first, second), (1, 2));
        let (spool, _) = Spool::open(&folder, Limits::default()).unwrap();
        assert_eq!(spool.epoch(), Some(3));
        assert_eq!(spool.entries().iter().map(|e| (e.seq, e.event_id.clone())).collect::<Vec<_>>(), [(1, "ev_t1_1".to_string()), (2, "ev_t1_2".to_string())]);
        assert_eq!(spool.put(observation("t1", 3, 3)).unwrap(), 3, "a sequence is never reused");
        spool.remove(&[1, 2, 3]).unwrap();
        assert_eq!(spool.put(observation("t1", 3, 4)).unwrap(), 4, "not even after the entries left");
    }

    #[test]
    fn the_folder_and_file_are_private() {
        let (d, spool) = spool(Limits::default());
        spool.put(observation("t", 1, 1)).unwrap();
        assert_eq!(std::fs::metadata(d.path().join("triggers")).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::metadata(spool.path()).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn a_symlinked_folder_or_journal_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real");
        std::fs::create_dir_all(&real).unwrap();
        std::os::unix::fs::symlink(&real, dir.path().join("link")).unwrap();
        assert_eq!(Spool::open(&dir.path().join("link"), Limits::default()).err().as_deref(), Some("unsafe_path"));
        let folder = dir.path().join("f");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(dir.path().join("elsewhere"), "").unwrap();
        std::os::unix::fs::symlink(dir.path().join("elsewhere"), folder.join("journal")).unwrap();
        assert_eq!(Spool::open(&folder, Limits::default()).err().as_deref(), Some("unsafe_path"));
    }

    #[test]
    fn a_line_cut_short_by_a_crash_is_dropped_and_a_damaged_one_is_counted() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("t");
        {
            let (spool, _) = Spool::open(&folder, Limits::default()).unwrap();
            spool.put(observation("t", 1, 1)).unwrap();
            spool.put(observation("t", 1, 2)).unwrap();
        }
        let path = folder.join("journal");
        let mut text = std::fs::read_to_string(&path).unwrap();
        text.push_str("0123456789abcdef {\"put\":{\"seq\":9"); // torn, with no newline
        std::fs::write(&path, &text).unwrap();
        let (spool, recovery) = Spool::open(&folder, Limits::default()).unwrap();
        assert_eq!((recovery.torn, recovery.corrupt, spool.count()), (1, 0, 2));
        assert!(std::fs::read_to_string(&path).unwrap().ends_with('\n'), "appends start on a line of their own");
        spool.put(observation("t", 1, 3)).unwrap();
        drop(spool);
        // flip a byte inside the first line's JSON: its digest no longer matches
        let damaged = std::fs::read_to_string(&path).unwrap().replacen("\"n\":1", "\"n\":7", 1);
        std::fs::write(&path, damaged).unwrap();
        let (spool, recovery) = Spool::open(&folder, Limits::default()).unwrap();
        assert_eq!((recovery.corrupt, spool.count()), (1, 2));
    }

    #[test]
    fn what_the_space_settled_leaves_the_file_after_the_scrub_delay() {
        let (_d, spool) = spool(Limits { scrub_after: Duration::from_millis(50), ..Limits::default() });
        let seq = spool.put(observation("t", 1, 1)).unwrap();
        spool.put(observation("t", 1, 2)).unwrap();
        spool.remove(&[seq]).unwrap();
        assert_eq!(spool.retired_bytes(), 1);
        assert!(std::fs::read_to_string(spool.path()).unwrap().contains("ev_t_1"), "the bytes stay until the file is rewritten");
        assert!(!spool.scrub_if_due(), "not before the delay");
        std::thread::sleep(Duration::from_millis(80));
        assert!(spool.scrub_if_due());
        let text = std::fs::read_to_string(spool.path()).unwrap();
        assert!(!text.contains("ev_t_1") && text.contains("ev_t_2"));
        assert_eq!(spool.retired_bytes(), 0);
        spool.remove(&[999]).unwrap();
    }

    #[test]
    fn a_full_spool_refuses_an_observation_but_still_takes_a_gap() {
        let (_d, spool) = spool(Limits { max_entries: 4, reserve_entries: 1, ..Limits::default() });
        for n in 0..3 {
            spool.put(observation("t", 1, n)).unwrap();
        }
        assert_eq!(spool.put(observation("t", 1, 3)), Err(SpoolError::Full));
        let gap = Entry { body: Body::Gap { reasons: [("overflow".to_string(), 1)].into(), from: 1, to: 2 }, ..observation("t", 1, 9) };
        assert!(spool.put(gap.clone()).is_ok(), "the reserve is for gaps");
        assert_eq!(spool.put(gap), Err(SpoolError::Full));
    }

    #[test]
    fn the_file_never_passes_its_bound() {
        let (_d, spool) = spool(Limits { max_bytes: 4096, ..Limits::default() });
        let mut kept = 0;
        for n in 0..200 {
            match spool.put(observation("t", 1, n)) {
                Ok(seq) => {
                    kept += 1;
                    // settle all but the newest, as a space that keeps up does
                    if seq > 1 {
                        spool.remove(&[seq - 1]).unwrap();
                    }
                }
                Err(e) => panic!("a live spool of one entry must fit: {e:?}"),
            }
            assert!(spool.file_bytes() <= 4096, "{} bytes", spool.file_bytes());
        }
        assert_eq!(kept, 200);
        assert_eq!(spool.count(), 1);
        // and what cannot fit even alone is refused
        let (_d, tiny) = spool_tiny();
        assert_eq!(tiny.put(observation("t", 1, 1)), Err(SpoolError::Full));
    }

    fn spool_tiny() -> (tempfile::TempDir, Spool) {
        spool(Limits { max_bytes: 50, ..Limits::default() })
    }

    #[test]
    fn a_new_epoch_takes_out_the_old_entries_and_counts_them_in_gaps() {
        let (_d, spool) = spool(Limits::default());
        spool.set_epoch(1).unwrap();
        spool.put(observation("a", 1, 1)).unwrap();
        spool.put(observation("a", 1, 2)).unwrap();
        spool.put(observation("b", 1, 3)).unwrap();
        spool.replace_epoch(2).unwrap();
        assert_eq!(spool.epoch(), Some(2));
        let entries = spool.entries();
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().all(|e| e.is_gap() && e.epoch == 2));
        let a = entries.iter().find(|e| e.trigger_id == "a").unwrap();
        assert!(matches!(&a.body, Body::Gap { reasons, from: 1001, to: 1002 } if reasons["epoch_replaced"] == 2));
        assert!(entries[0].seq > 3 && entries[1].seq > entries[0].seq, "a gap's sequence follows what it counts");
        // the old data is gone from the file too
        assert!(!std::fs::read_to_string(spool.path()).unwrap().contains("secret"));
    }

    #[test]
    fn what_outlived_its_time_to_live_is_never_sent_and_is_counted() {
        let (_d, spool) = spool(Limits { ttl_ms: 0, ..Limits::default() });
        spool.set_epoch(1).unwrap();
        spool.put(observation("t", 1, 1)).unwrap();
        std::thread::sleep(Duration::from_millis(5));
        assert_eq!(spool.expire(1).unwrap(), 1);
        let entries = spool.entries();
        assert_eq!(entries.len(), 1);
        assert!(matches!(&entries[0].body, Body::Gap { reasons, .. } if reasons["expired"] == 1));
        assert!(!std::fs::read_to_string(spool.path()).unwrap().contains("secret"));
    }

    #[test]
    fn a_frame_carries_the_fields_the_space_reads() {
        let frame = Entry { seq: 4, ..observation("t", 2, 1) }.frame();
        for key in [
            "protocol",
            "type",
            "serverEpoch",
            "eventId",
            "triggerId",
            "sourceId",
            "revision",
            "generation",
            "sequence",
            "occurredAt",
            "data",
            "checkpoint",
            "coalesced",
        ] {
            assert!(frame.get(key).is_some(), "{key} missing from {frame}");
        }
        assert_eq!((frame["type"].as_str(), frame["sequence"].as_u64(), frame["serverEpoch"].as_u64()), (Some("observation"), Some(4), Some(2)));
        let gap = Entry { seq: 5, body: Body::Gap { reasons: [("interrupted".to_string(), 1)].into(), from: 1, to: 2 }, ..observation("t", 2, 1) }.frame();
        for key in ["reasons", "from", "to", "sequence", "eventId", "sourceId", "generation"] {
            assert!(gap.get(key).is_some(), "{key}");
        }
        assert_eq!(gap["type"], "gap");
    }
}
