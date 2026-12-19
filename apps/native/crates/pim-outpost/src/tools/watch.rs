//! Files the space watches: when one changes (its bytes, or past the hash limit its size and time) the space hears of
//! it as an `event` frame, once for a burst of writes. A write this Outpost made itself is noted, so the space is not
//! told of its own change as if it came from outside.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};

use super::files::{Files, HASH_MAX_BYTES, sha256_hex};
use crate::error::{CallError, CallResult};
use crate::paths;

/// How long a file must be quiet before its change is reported: a burst of writes is one event.
pub const DEBOUNCE: Duration = Duration::from_millis(100);
/// The most files one connection may watch at once.
pub const MAX_WATCHES: usize = 64;

#[derive(Debug, Clone, PartialEq)]
struct State {
    exists: bool,
    ino: Option<u64>,
    sha256: Option<String>,
    size: Option<u64>,
    mtime: Option<f64>,
}

impl State {
    fn signature(&self) -> String {
        if !self.exists {
            return "gone".into();
        }
        self.sha256.clone().unwrap_or_else(|| format!("{:?}:{:?}", self.size, self.mtime))
    }
}

fn read_state(file: &std::path::Path) -> State {
    use std::os::unix::fs::MetadataExt;
    match std::fs::metadata(file) {
        Ok(meta) => {
            let sha256 = (meta.is_file() && meta.len() <= HASH_MAX_BYTES).then(|| std::fs::read(file).ok().map(|b| sha256_hex(&b))).flatten();
            State {
                exists: true,
                ino: Some(meta.ino()),
                sha256,
                size: Some(meta.len()),
                mtime: Some(meta.mtime() as f64 * 1000.0 + meta.mtime_nsec() as f64 / 1e6),
            }
        }
        Err(_) => State { exists: false, ino: None, sha256: None, size: None, mtime: None },
    }
}

struct Watched {
    refs: usize,
    virtual_path: String,
    last: State,
    /// When a change was first seen, until it has been quiet for `DEBOUNCE`.
    pending_since: Option<std::time::Instant>,
    pending_state: Option<State>,
}

pub struct Watches {
    files: Arc<Files>,
    emit: Arc<dyn Fn(String) + Send + Sync>,
    watched: Arc<Mutex<HashMap<PathBuf, Watched>>>,
    running: Arc<AtomicBool>,
    stopping: Arc<AtomicBool>,
}

impl Watches {
    pub fn new(files: Arc<Files>, emit: Arc<dyn Fn(String) + Send + Sync>) -> Watches {
        Watches {
            files,
            emit,
            watched: Arc::new(Mutex::new(HashMap::new())),
            running: Arc::new(AtomicBool::new(false)),
            stopping: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn len(&self) -> usize {
        self.watched.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn resolve(&self, virtual_path: &str) -> CallResult<PathBuf> {
        let file = paths::local(self.files.root(), virtual_path)?;
        Ok(std::fs::canonicalize(&file).unwrap_or(file))
    }

    pub fn watch(&self, virtual_path: &str) -> CallResult {
        let file = self.resolve(virtual_path)?;
        {
            let mut watched = self.watched.lock().unwrap();
            if let Some(entry) = watched.get_mut(&file) {
                entry.refs += 1;
                return Ok(json!({ "watching": true }));
            }
            if watched.len() >= MAX_WATCHES {
                return Err(CallError::new(format!("At most {MAX_WATCHES} files can be watched at once"), "EWATCHLIMIT"));
            }
            if !file.parent().is_some_and(|p| p.is_dir()) {
                return Err(CallError::new(format!("ENOENT: no such file or directory, watch '{virtual_path}'"), "ENOENT"));
            }
            watched.insert(
                file.clone(),
                Watched { refs: 1, virtual_path: virtual_path.to_string(), last: read_state(&file), pending_since: None, pending_state: None },
            );
        }
        self.start();
        Ok(json!({ "watching": true }))
    }

    pub fn unwatch(&self, virtual_path: &str) -> CallResult {
        let Ok(file) = self.resolve(virtual_path) else { return Ok(json!({ "watching": false })) };
        let mut watched = self.watched.lock().unwrap();
        let left = match watched.get_mut(&file) {
            Some(entry) if entry.refs > 1 => {
                entry.refs -= 1;
                true
            }
            Some(_) => {
                watched.remove(&file);
                false
            }
            None => false,
        };
        Ok(json!({ "watching": left }))
    }

    /// Lets every watch go: the space asks again for the ones it still has.
    pub fn reset(&self) -> Value {
        self.watched.lock().unwrap().clear();
        json!({ "watching": false })
    }

    pub fn close_all(&self) {
        self.reset();
        self.stopping.store(true, Ordering::SeqCst);
    }

    /// This Outpost wrote the file: its new state is the one to compare against, so no event is made of it.
    pub fn note_write(&self, virtual_path: &str, written: &Value) {
        let Ok(file) = self.resolve(virtual_path) else { return };
        if let Some(entry) = self.watched.lock().unwrap().get_mut(&file) {
            use std::os::unix::fs::MetadataExt;
            entry.last = State {
                exists: true,
                ino: std::fs::metadata(&file).ok().map(|m| m.ino()),
                sha256: written.get("sha256").and_then(Value::as_str).map(str::to_string),
                size: written.get("size").and_then(Value::as_u64),
                mtime: written.get("mtime").and_then(Value::as_f64),
            };
            entry.pending_since = None;
            entry.pending_state = None;
        }
    }

    fn start(&self) {
        if self.running.swap(true, Ordering::SeqCst) {
            return;
        }
        self.stopping.store(false, Ordering::SeqCst);
        let (watched, emit, running, stopping) = (self.watched.clone(), self.emit.clone(), self.running.clone(), self.stopping.clone());
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(DEBOUNCE / 2);
                let mut events = Vec::new();
                {
                    let mut map = watched.lock().unwrap();
                    if map.is_empty() || stopping.load(Ordering::SeqCst) {
                        running.store(false, Ordering::SeqCst);
                        return;
                    }
                    for (file, entry) in map.iter_mut() {
                        let now = read_state(file);
                        if now.signature() == entry.last.signature() {
                            entry.pending_since = None;
                            entry.pending_state = None;
                            continue;
                        }
                        // a change is reported once it has been quiet for a moment
                        if entry.pending_state.as_ref().map(State::signature) != Some(now.signature()) {
                            entry.pending_since = Some(std::time::Instant::now());
                            entry.pending_state = Some(now);
                            continue;
                        }
                        if entry.pending_since.is_some_and(|since| since.elapsed() >= DEBOUNCE) {
                            let before = std::mem::replace(&mut entry.last, now.clone());
                            entry.pending_since = None;
                            entry.pending_state = None;
                            let kind = if !before.exists {
                                "created"
                            } else if !now.exists {
                                "deleted"
                            } else if before.ino.is_some() && before.ino != now.ino {
                                "renamed"
                            } else {
                                "modified"
                            };
                            events.push(json!({ "type": "event", "event": "file_changed", "path": entry.virtual_path, "kind": kind, "sha256": now.sha256, "size": now.size, "mtime": if now.exists { json!(now.mtime) } else { Value::Null } }));
                        }
                    }
                }
                for event in events {
                    emit(event.to_string());
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;

    use super::*;

    fn setup() -> (tempfile::TempDir, Arc<Files>, Watches, mpsc::Receiver<Value>) {
        let dir = tempfile::tempdir().unwrap();
        let files = Arc::new(Files::new(&dir.path().join("root")).unwrap());
        let (tx, rx) = mpsc::channel();
        let watches = Watches::new(files.clone(), Arc::new(move |text| drop(tx.send(serde_json::from_str(&text).unwrap()))));
        (dir, files, watches, rx)
    }

    #[test]
    fn a_change_from_outside_is_one_event_and_our_own_write_is_none() {
        let (_d, files, watches, rx) = setup();
        std::fs::write(files.root().join("a.txt"), "one").unwrap();
        watches.watch("/workspace/a.txt").unwrap();
        // a burst of writes from outside
        for n in 0..3 {
            std::fs::write(files.root().join("a.txt"), format!("two {n}")).unwrap();
        }
        let event = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            (event["event"].as_str(), event["path"].as_str(), event["kind"].as_str()),
            (Some("file_changed"), Some("/workspace/a.txt"), Some("modified"))
        );
        assert_eq!(event["sha256"], sha256_hex(b"two 2"));
        assert!(rx.recv_timeout(Duration::from_millis(400)).is_err(), "a burst is one event");
        // a write made through the Outpost is noted and is not an event
        let written = files.write(&json!({ "path": "/workspace/a.txt", "data": base64_of("three") })).unwrap();
        watches.note_write("/workspace/a.txt", &written);
        assert!(rx.recv_timeout(Duration::from_millis(500)).is_err(), "the Outpost's own write was announced");
        std::fs::remove_file(files.root().join("a.txt")).unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap()["kind"], "deleted");
        std::fs::write(files.root().join("a.txt"), "back").unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap()["kind"], "created");
    }

    fn base64_of(text: &str) -> String {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD.encode(text)
    }

    #[test]
    fn watches_are_counted_limited_and_let_go() {
        let (_d, files, watches, _rx) = setup();
        std::fs::write(files.root().join("a.txt"), "x").unwrap();
        watches.watch("/workspace/a.txt").unwrap();
        watches.watch("/workspace/a.txt").unwrap();
        assert_eq!(watches.len(), 1);
        assert_eq!(watches.unwatch("/workspace/a.txt").unwrap(), json!({ "watching": true }));
        assert_eq!(watches.unwatch("/workspace/a.txt").unwrap(), json!({ "watching": false }));
        assert!(watches.is_empty());
        for n in 0..MAX_WATCHES {
            watches.watch(&format!("/workspace/f{n}")).unwrap();
        }
        assert_eq!(watches.watch("/workspace/one-more").unwrap_err().code.as_deref(), Some("EWATCHLIMIT"));
        assert_eq!(watches.reset(), json!({ "watching": false }));
        assert!(watches.is_empty());
        assert_eq!(watches.watch("/workspace/no/such/folder/f").unwrap_err().code.as_deref(), Some("ENOENT"));
        assert_eq!(watches.watch("/etc/passwd").unwrap_err().code.as_deref(), Some("EACCES"));
    }
}
