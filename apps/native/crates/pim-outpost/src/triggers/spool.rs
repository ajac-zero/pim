//! The observation spool: what an observer saw and the space has not yet durably taken, kept in one journal file so a restart or a
//! dropped connection loses nothing without saying so.
//!
//! **Each commit is one line**: 16 hex digits of the SHA-256 of its JSON, a space, and the JSON. A line is applied whole or not at all,
//! and every append is synced before it counts, so an observation is on disk before it is ever sent. A last line cut short by a crash is
//! cut off when the journal opens; a line whose digest does not match is skipped and counted. The directory is `0700` and the file
//! `0600`; a link or a path owned by someone else is refused. The journal is bounded in size and entries in age, and what leaves it
//! is accounted for by gaps, never dropped silently.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::hash::sha256_text;

#[derive(Debug, Clone)]
pub struct SpoolLimits {
    pub max_bytes: u64,
    pub ttl: Duration,
    /// Kept free for gaps, which observations cannot use.
    pub reserve_bytes: u64,
    pub max_entries: usize,
    pub reserve_entries: usize,
}

impl Default for SpoolLimits {
    fn default() -> Self {
        SpoolLimits {
            max_bytes: 32 * 1024 * 1024,
            ttl: Duration::from_secs(24 * 3600),
            reserve_bytes: 1024 * 1024,
            max_entries: 100_000,
            reserve_entries: 1_000,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum SpoolError {
    /// There is no room for another observation.
    Full,
    /// The folder or file is not one this user alone owns, or is a link.
    UnsafePath,
    Io(String),
}

impl From<std::io::Error> for SpoolError {
    fn from(e: std::io::Error) -> Self {
        SpoolError::Io(e.to_string())
    }
}

/// One observation or gap waiting for the space to take it. `frame` is what is sent, without the epoch it is sent in.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub sequence: u64,
    pub event_id: String,
    pub epoch: u64,
    pub at_ms: u64,
    pub gap: bool,
    pub frame: Value,
}

/// The fact that a generation of a trigger's source is over for good: it never runs again.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndRecord {
    pub trigger_id: String,
    pub source_id: String,
    pub generation: i64,
    pub config_hash: String,
    pub at_ms: u64,
    pub code: String,
}

/// Changes applied together or not at all.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    #[serde(default)]
    pub put: Vec<Entry>,
    #[serde(default)]
    pub del: Vec<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epoch: Option<u64>,
    #[serde(default)]
    pub ends: Vec<EndRecord>,
    #[serde(default)]
    pub unend: Vec<String>,
    #[serde(default)]
    pub next: u64,
}

struct Inner {
    file: File,
    entries: BTreeMap<u64, Entry>,
    ends: HashMap<String, EndRecord>,
    epoch: Option<u64>,
    next_sequence: u64,
    bytes: u64,
}

pub struct Spool {
    dir: PathBuf,
    limits: SpoolLimits,
    inner: Mutex<Inner>,
    /// Lines found corrupt when opening: the runtime reports them as a gap.
    corrupt: u64,
    /// Bytes cut off a torn last line when opening.
    torn: bool,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Makes a folder only this user may use, or checks the one there is: not a link, the user's own, its mode narrowed to `0700`.
pub fn private_folder(folder: &Path) -> Result<(), SpoolError> {
    fs::create_dir_all(folder)?;
    fs::set_permissions(folder, fs::Permissions::from_mode(0o700)).ok();
    let meta = fs::symlink_metadata(folder)?;
    if meta.file_type().is_symlink() || !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } {
        return Err(SpoolError::UnsafePath);
    }
    if meta.mode() & 0o077 != 0 {
        fs::set_permissions(folder, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn line_of(commit: &Commit) -> Vec<u8> {
    let json = serde_json::to_string(commit).unwrap_or_default();
    let digest = &sha256_text(&json)[..16];
    format!("{digest} {json}\n").into_bytes()
}

fn read_line(line: &str) -> Option<Commit> {
    let (digest, json) = line.split_once(' ')?;
    (digest == &sha256_text(json)[..16]).then(|| serde_json::from_str(json).ok())?
}

impl Inner {
    fn apply(&mut self, commit: &Commit) {
        for entry in &commit.put {
            self.next_sequence = self.next_sequence.max(entry.sequence + 1);
            self.entries.insert(entry.sequence, entry.clone());
        }
        for sequence in &commit.del {
            self.entries.remove(sequence);
        }
        if let Some(epoch) = commit.epoch {
            self.epoch = Some(epoch);
        }
        for end in &commit.ends {
            self.ends.insert(end.trigger_id.clone(), end.clone());
        }
        for trigger in &commit.unend {
            self.ends.remove(trigger);
        }
        self.next_sequence = self.next_sequence.max(commit.next);
    }
}

impl Spool {
    /// Opens (making it if need be) the spool in `dir`, reads its journal back, and rewrites it with only what is live.
    pub fn open(dir: impl Into<PathBuf>, limits: SpoolLimits) -> Result<Spool, SpoolError> {
        let dir = dir.into();
        private_folder(&dir)?;
        let path = dir.join("journal");
        let mut file = OpenOptions::new().read(true).append(true).create(true).mode(0o600).custom_flags(libc::O_NOFOLLOW).open(&path)?;
        let meta = file.metadata()?;
        if !meta.is_file() || meta.uid() != unsafe { libc::geteuid() } {
            return Err(SpoolError::UnsafePath);
        }
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        let text = String::from_utf8_lossy(&bytes);
        let mut inner = Inner { file: file.try_clone()?, entries: BTreeMap::new(), ends: HashMap::new(), epoch: None, next_sequence: 1, bytes: 0 };
        let (mut corrupt, mut torn) = (0, false);
        let complete = text.ends_with('\n') || text.is_empty();
        let lines: Vec<&str> = text.lines().collect();
        for (index, line) in lines.iter().enumerate() {
            if line.is_empty() {
                continue;
            }
            match read_line(line) {
                Some(commit) => inner.apply(&commit),
                // The last line cut short by a crash is cut off; any other line that does not read is counted.
                None if index + 1 == lines.len() && !complete => torn = true,
                None => corrupt += 1,
            }
        }
        let spool = Spool { dir, limits, inner: Mutex::new(inner), corrupt, torn };
        spool.rewrite()?;
        Ok(spool)
    }

    pub fn corrupt_lines(&self) -> u64 {
        self.corrupt
    }

    pub fn recovered_torn_line(&self) -> bool {
        self.torn
    }

    pub fn path(&self) -> PathBuf {
        self.dir.join("journal")
    }

    pub fn last_epoch(&self) -> Option<u64> {
        lock(&self.inner).epoch
    }

    pub fn next_sequence(&self) -> u64 {
        lock(&self.inner).next_sequence
    }

    pub fn bytes(&self) -> u64 {
        lock(&self.inner).bytes
    }

    pub fn entries(&self) -> Vec<Entry> {
        lock(&self.inner).entries.values().cloned().collect()
    }

    pub fn len(&self) -> usize {
        lock(&self.inner).entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn end_of(&self, trigger_id: &str) -> Option<EndRecord> {
        lock(&self.inner).ends.get(trigger_id).cloned()
    }

    /// How full the spool is, from 0 to 1, by whichever bound is nearer.
    pub fn fullness(&self) -> f64 {
        let inner = lock(&self.inner);
        let by_bytes = inner.bytes as f64 / self.limits.max_bytes as f64;
        let by_entries = inner.entries.len() as f64 / self.limits.max_entries as f64;
        by_bytes.max(by_entries)
    }

    /// Rewrites the journal as one line of what is live, through a synced temporary file renamed over it: what left the spool leaves the file.
    fn rewrite(&self) -> Result<(), SpoolError> {
        let mut inner = lock(&self.inner);
        self.rewrite_locked(&mut inner)
    }

    fn rewrite_locked(&self, inner: &mut Inner) -> Result<(), SpoolError> {
        let snapshot = Commit {
            put: inner.entries.values().cloned().collect(),
            del: vec![],
            epoch: inner.epoch,
            ends: inner.ends.values().cloned().collect(),
            unend: vec![],
            next: inner.next_sequence,
        };
        let line = line_of(&snapshot);
        let temp = self.dir.join("journal.tmp");
        let mut file = OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).custom_flags(libc::O_NOFOLLOW).open(&temp)?;
        file.write_all(&line)?;
        file.sync_all()?;
        fs::rename(&temp, self.dir.join("journal"))?;
        inner.file = OpenOptions::new().append(true).custom_flags(libc::O_NOFOLLOW).open(self.dir.join("journal"))?;
        inner.bytes = line.len() as u64;
        Ok(())
    }

    /// Applies a commit, whole or not at all. `observation` says whether it may not use what is kept back for gaps.
    pub fn commit(&self, commit: Commit, observation: bool) -> Result<(), SpoolError> {
        let mut inner = lock(&self.inner);
        let line = line_of(&Commit { next: inner.next_sequence.max(commit.put.iter().map(|e| e.sequence + 1).max().unwrap_or(0)), ..commit.clone() });
        let (max_bytes, max_entries) = if observation {
            (self.limits.max_bytes - self.limits.reserve_bytes, self.limits.max_entries - self.limits.reserve_entries)
        } else {
            (self.limits.max_bytes, self.limits.max_entries)
        };
        let added = commit.put.len();
        if inner.bytes + line.len() as u64 > max_bytes {
            // The journal never grows past its bound: rewrite it with only what is live first.
            self.rewrite_locked(&mut inner)?;
            if inner.bytes + line.len() as u64 > max_bytes {
                return Err(SpoolError::Full);
            }
        }
        if inner.entries.len() + added > max_entries + commit.del.len() && observation {
            return Err(SpoolError::Full);
        }
        // A write that fails part-way is cut back to the last whole line, so a later write is not glued to half of this one.
        let before = inner.file.metadata()?.len();
        if let Err(e) = inner.file.write_all(&line).and_then(|_| inner.file.sync_data()) {
            let _ = inner.file.set_len(before);
            return Err(e.into());
        }
        inner.bytes += line.len() as u64;
        inner.apply(&commit);
        Ok(())
    }

    /// Entries older than the time to live, which leave only together with the gaps that count them: the caller makes those.
    pub fn expired(&self, now_ms: u64) -> Vec<Entry> {
        let ttl = self.limits.ttl.as_millis() as u64;
        lock(&self.inner).entries.values().filter(|e| !e.gap && now_ms.saturating_sub(e.at_ms) > ttl).cloned().collect()
    }

    /// Takes everything out that no longer matters and rewrites the file, so what expired is out of it.
    pub fn scrub(&self) -> Result<(), SpoolError> {
        self.rewrite()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn entry(sequence: u64, gap: bool) -> Entry {
        Entry {
            sequence,
            event_id: format!("e{sequence}"),
            epoch: 1,
            at_ms: 1_000,
            gap,
            frame: json!({ "type": if gap { "gap" } else { "observation" }, "data": { "n": sequence } }),
        }
    }

    fn put(spool: &Spool, e: Entry) {
        spool.commit(Commit { put: vec![e], ..Commit::default() }, true).unwrap();
    }

    #[test]
    fn the_folder_and_journal_are_private() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("triggers/rt_1");
        let spool = Spool::open(&dir, SpoolLimits::default()).unwrap();
        put(&spool, entry(1, false));
        assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(fs::metadata(spool.path()).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn a_link_or_a_loose_folder_is_not_trusted() {
        let root = tempfile::tempdir().unwrap();
        let real = root.path().join("real");
        fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, root.path().join("link")).unwrap();
        assert_eq!(Spool::open(root.path().join("link"), SpoolLimits::default()).err(), Some(SpoolError::UnsafePath));
        // A folder somebody left open is narrowed, not refused.
        let loose = root.path().join("loose");
        fs::create_dir(&loose).unwrap();
        fs::set_permissions(&loose, fs::Permissions::from_mode(0o777)).unwrap();
        // (`set_permissions(0o700)` in `private_folder` runs first, so a folder of ours is simply made private.)
        Spool::open(&loose, SpoolLimits::default()).unwrap();
        assert_eq!(fs::metadata(&loose).unwrap().permissions().mode() & 0o777, 0o700);
        // A journal that is a link is refused.
        let dir = root.path().join("with-link");
        fs::create_dir(&dir).unwrap();
        std::os::unix::fs::symlink(root.path().join("elsewhere"), dir.join("journal")).unwrap();
        assert!(Spool::open(&dir, SpoolLimits::default()).is_err());
    }

    #[test]
    fn entries_come_back_after_a_restart_with_their_sequence_and_epoch() {
        let root = tempfile::tempdir().unwrap();
        {
            let spool = Spool::open(root.path(), SpoolLimits::default()).unwrap();
            put(&spool, entry(1, false));
            put(&spool, entry(2, false));
            spool.commit(Commit { del: vec![1], epoch: Some(5), ..Commit::default() }, false).unwrap();
        }
        let spool = Spool::open(root.path(), SpoolLimits::default()).unwrap();
        assert_eq!(spool.entries().iter().map(|e| e.sequence).collect::<Vec<_>>(), [2]);
        assert_eq!((spool.last_epoch(), spool.next_sequence()), (Some(5), 3), "a sequence is never reused");
    }

    #[test]
    fn a_torn_last_line_is_cut_off_and_a_corrupt_one_is_counted() {
        let root = tempfile::tempdir().unwrap();
        {
            let spool = Spool::open(root.path(), SpoolLimits::default()).unwrap();
            put(&spool, entry(1, false));
            put(&spool, entry(2, false));
        }
        let journal = root.path().join("journal");
        let mut file = OpenOptions::new().append(true).open(&journal).unwrap();
        file.write_all(b"0123456789abcdef {\"put\":[").unwrap();
        let spool = Spool::open(root.path(), SpoolLimits::default()).unwrap();
        assert!(spool.recovered_torn_line());
        assert_eq!(spool.len(), 2);
        drop(spool);
        // Damage a whole line in the middle: its digest no longer matches.
        let text = fs::read_to_string(&journal).unwrap();
        let mut file = OpenOptions::new().append(true).open(&journal).unwrap();
        file.write_all(b"deadbeefdeadbeef {\"put\":[]}\n").unwrap();
        file.write_all(text.lines().next().unwrap().as_bytes()).unwrap();
        file.write_all(b"\n").unwrap();
        let spool = Spool::open(root.path(), SpoolLimits::default()).unwrap();
        assert_eq!(spool.corrupt_lines(), 1);
        assert_eq!(spool.len(), 2);
    }

    #[test]
    fn observations_are_refused_when_full_but_gaps_still_fit_and_nothing_is_dropped() {
        let root = tempfile::tempdir().unwrap();
        let limits = SpoolLimits { max_entries: 10, reserve_entries: 3, ..SpoolLimits::default() };
        let spool = Spool::open(root.path(), limits).unwrap();
        for n in 1..=7 {
            put(&spool, entry(n, false));
        }
        assert_eq!(spool.commit(Commit { put: vec![entry(8, false)], ..Commit::default() }, true), Err(SpoolError::Full));
        assert_eq!(spool.len(), 7, "a refused commit changed nothing");
        spool.commit(Commit { put: vec![entry(8, true)], ..Commit::default() }, false).unwrap();
        assert!(spool.fullness() >= 0.8);
    }

    #[test]
    fn the_journal_does_not_grow_past_its_bound_but_rewrites_itself() {
        let root = tempfile::tempdir().unwrap();
        let limits = SpoolLimits { max_bytes: 6_000, reserve_bytes: 500, ..SpoolLimits::default() };
        let spool = Spool::open(root.path(), limits).unwrap();
        // Settle each entry as it goes in: the live set stays tiny while the appended bytes pile up.
        for n in 1..=60 {
            put(&spool, entry(n, false));
            spool.commit(Commit { del: vec![n], ..Commit::default() }, false).unwrap();
        }
        assert!(fs::metadata(spool.path()).unwrap().len() <= 6_000);
        assert!(spool.is_empty());
    }

    #[test]
    fn expired_entries_are_found_and_a_scrub_removes_their_bytes_from_the_file() {
        let root = tempfile::tempdir().unwrap();
        let spool = Spool::open(root.path(), SpoolLimits { ttl: Duration::from_millis(500), ..SpoolLimits::default() }).unwrap();
        let mut old = entry(1, false);
        old.frame["data"] = json!({ "secret": "needle-in-the-file" });
        put(&spool, old);
        put(&spool, entry(2, true));
        let expired = spool.expired(1_000 + 10_000);
        assert_eq!(expired.iter().map(|e| e.sequence).collect::<Vec<_>>(), [1], "gaps do not expire");
        spool.commit(Commit { del: vec![1], ..Commit::default() }, false).unwrap();
        assert!(fs::read_to_string(spool.path()).unwrap().contains("needle-in-the-file"), "until it is rewritten the bytes are still there");
        spool.scrub().unwrap();
        assert!(!fs::read_to_string(spool.path()).unwrap().contains("needle-in-the-file"));
    }

    #[test]
    fn end_records_survive_a_restart_until_a_newer_generation_removes_them() {
        let root = tempfile::tempdir().unwrap();
        let end = EndRecord {
            trigger_id: "trg_1".into(),
            source_id: "trg_1#1".into(),
            generation: 1,
            config_hash: "h".into(),
            at_ms: 5,
            code: "stream_ended".into(),
        };
        {
            let spool = Spool::open(root.path(), SpoolLimits::default()).unwrap();
            spool.commit(Commit { ends: vec![end.clone()], ..Commit::default() }, false).unwrap();
        }
        let spool = Spool::open(root.path(), SpoolLimits::default()).unwrap();
        assert_eq!(spool.end_of("trg_1"), Some(end));
        spool.commit(Commit { unend: vec!["trg_1".into()], ..Commit::default() }, false).unwrap();
        assert_eq!(Spool::open(root.path(), SpoolLimits::default()).unwrap().end_of("trg_1"), None);
    }
}
