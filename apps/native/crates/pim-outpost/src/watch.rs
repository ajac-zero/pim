//! Files the space watches: when one changes, is made or goes, the space hears of it as an `event`. Changes are found by looking, a few times a
//! second, at the file's bytes (or, past the hash limit, its size and time), so a burst of writes is one event and a touch that changes nothing is none.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};

use crate::error::{CallError, CallResult};
use crate::files::Workspace;

/// The most files one connection may watch at once.
pub const MAX_WATCHES: usize = 64;
const POLL: Duration = Duration::from_millis(200);

#[derive(Debug, Clone, PartialEq)]
struct FileState {
    exists: bool,
    sha256: Option<String>,
    size: Option<u64>,
    mtime: Option<f64>,
}

impl FileState {
    fn signature(&self) -> String {
        if !self.exists {
            return "gone".into();
        }
        self.sha256.clone().unwrap_or_else(|| format!("{}:{}", self.size.unwrap_or(0), self.mtime.unwrap_or(0.0)))
    }

    fn answer(&self) -> Value {
        json!({ "watching": true, "sha256": self.sha256, "size": self.size, "exists": self.exists })
    }
}

struct Watched {
    refs: usize,
    last: FileState,
}

pub struct Watches {
    workspace: Workspace,
    entries: Mutex<HashMap<String, Watched>>,
    emit: Arc<dyn Fn(Value) + Send + Sync>,
    closed: Arc<AtomicBool>,
}

fn state_of(workspace: &Workspace, path: &str) -> FileState {
    match workspace.stat(path) {
        Ok(stat) if stat["isFile"] == true => {
            FileState { exists: true, sha256: stat["sha256"].as_str().map(str::to_string), size: stat["size"].as_u64(), mtime: stat["mtime"].as_f64() }
        }
        _ => FileState { exists: false, sha256: None, size: None, mtime: None },
    }
}

impl Watches {
    /// Starts watching nothing; its thread looks at what is watched until `close`.
    pub fn start(workspace: Workspace, emit: Arc<dyn Fn(Value) + Send + Sync>) -> Arc<Watches> {
        let watches = Arc::new(Watches { workspace, entries: Mutex::new(HashMap::new()), emit, closed: Arc::new(AtomicBool::new(false)) });
        let looking = watches.clone();
        std::thread::spawn(move || {
            while !looking.closed.load(Ordering::SeqCst) {
                std::thread::sleep(POLL);
                looking.look();
            }
        });
        watches
    }

    pub fn watch(&self, path: &str) -> CallResult {
        let mut entries = self.entries.lock().unwrap();
        if let Some(known) = entries.get_mut(path) {
            known.refs += 1;
            return Ok(known.last.answer());
        }
        if self.workspace.stat(path).is_ok_and(|s| s["isDirectory"] == true) {
            return Err(CallError::new(format!("{path} is a directory: only files can be watched"), "EISDIR"));
        }
        Workspace::relative(path)?;
        if entries.len() >= MAX_WATCHES {
            return Err(CallError::new(format!("At most {MAX_WATCHES} files can be watched at once"), "EWATCHLIMIT"));
        }
        let last = state_of(&self.workspace, path);
        let answer = last.answer();
        entries.insert(path.to_string(), Watched { refs: 1, last });
        Ok(answer)
    }

    pub fn unwatch(&self, path: &str) -> CallResult {
        let mut entries = self.entries.lock().unwrap();
        let still = match entries.get_mut(path) {
            Some(known) if known.refs > 1 => {
                known.refs -= 1;
                true
            }
            Some(_) => {
                entries.remove(path);
                false
            }
            None => false,
        };
        Ok(json!({ "watching": still }))
    }

    pub fn reset(&self) -> CallResult {
        self.entries.lock().unwrap().clear();
        Ok(Value::Null)
    }

    /// The space's own write: what the file is now is recorded, so the space is not told of what it did itself.
    pub fn note_write(&self, path: &str) {
        let now = state_of(&self.workspace, path);
        if let Some(known) = self.entries.lock().unwrap().get_mut(path) {
            known.last = now;
        }
    }

    fn look(&self) {
        let paths: Vec<(String, FileState)> = self.entries.lock().unwrap().iter().map(|(p, w)| (p.clone(), w.last.clone())).collect();
        for (path, before) in paths {
            let now = state_of(&self.workspace, &path);
            if now.signature() == before.signature() {
                continue;
            }
            let kind = match (before.exists, now.exists) {
                (false, true) => "created",
                (true, false) => "deleted",
                _ => "modified",
            };
            {
                let mut entries = self.entries.lock().unwrap();
                match entries.get_mut(&path) {
                    Some(known) if known.last == before => known.last = now.clone(),
                    // It was unwatched, or the space's own write moved it meanwhile: nothing to say.
                    _ => continue,
                }
            }
            (self.emit)(
                json!({ "type": "event", "event": "file_changed", "path": path, "kind": kind, "sha256": now.sha256, "size": now.size, "mtime": now.mtime }),
            );
        }
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.entries.lock().unwrap().clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Instant;

    fn setup() -> (tempfile::TempDir, Workspace, Arc<Watches>, mpsc::Receiver<Value>) {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::new(dir.path()).unwrap();
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let watches = Watches::start(ws.clone(), Arc::new(move |event| drop(tx.lock().unwrap().send(event))));
        (dir, ws, watches, rx)
    }

    fn event(rx: &mpsc::Receiver<Value>) -> Option<Value> {
        rx.recv_timeout(Duration::from_secs(3)).ok()
    }

    #[test]
    fn a_change_a_creation_and_a_deletion_are_each_one_event() {
        let (dir, _ws, watches, rx) = setup();
        let answer = watches.watch("/workspace/a.txt").unwrap();
        assert_eq!((answer["exists"].clone(), answer["sha256"].clone()), (json!(false), Value::Null));
        std::fs::write(dir.path().join("a.txt"), "one").unwrap();
        let created = event(&rx).unwrap();
        assert_eq!(
            (created["event"].clone(), created["kind"].clone(), created["path"].clone()),
            (json!("file_changed"), json!("created"), json!("/workspace/a.txt"))
        );
        assert_eq!(created["sha256"], crate::files::sha256_hex(b"one").as_str());
        std::fs::write(dir.path().join("a.txt"), "two!").unwrap();
        let modified = event(&rx).unwrap();
        assert_eq!((modified["kind"].clone(), modified["size"].clone()), (json!("modified"), json!(4)));
        std::fs::remove_file(dir.path().join("a.txt")).unwrap();
        assert_eq!(event(&rx).unwrap()["kind"], "deleted");
        watches.close();
    }

    #[test]
    fn rewriting_the_same_bytes_is_not_a_change_and_the_spaces_own_write_is_not_echoed() {
        let (dir, _ws, watches, rx) = setup();
        std::fs::write(dir.path().join("a.txt"), "same").unwrap();
        watches.watch("/workspace/a.txt").unwrap();
        std::fs::write(dir.path().join("a.txt"), "same").unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(600)).is_err(), "a touch that changes no byte says nothing");
        std::fs::write(dir.path().join("a.txt"), "by the space").unwrap();
        watches.note_write("/workspace/a.txt");
        assert!(rx.recv_timeout(Duration::from_millis(600)).is_err(), "the write the space made itself is known already");
        std::fs::write(dir.path().join("a.txt"), "by someone else").unwrap();
        assert_eq!(event(&rx).unwrap()["kind"], "modified");
        watches.close();
    }

    #[test]
    fn watches_are_counted_and_end_with_the_last_unwatch() {
        let (dir, _ws, watches, rx) = setup();
        std::fs::write(dir.path().join("a.txt"), "x").unwrap();
        watches.watch("/workspace/a.txt").unwrap();
        watches.watch("/workspace/a.txt").unwrap();
        assert_eq!(watches.unwatch("/workspace/a.txt").unwrap()["watching"], true);
        assert_eq!(watches.unwatch("/workspace/a.txt").unwrap()["watching"], false);
        std::fs::write(dir.path().join("a.txt"), "y").unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(600)).is_err());
        assert_eq!(watches.unwatch("/workspace/never").unwrap()["watching"], false);
        watches.watch("/workspace/a.txt").unwrap();
        watches.reset().unwrap();
        std::fs::write(dir.path().join("a.txt"), "z").unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(600)).is_err());
        watches.close();
    }

    #[test]
    fn folders_and_the_sixty_fifth_file_are_refused_and_paths_stay_in_the_workspace() {
        let (dir, _ws, watches, _rx) = setup();
        std::fs::create_dir(dir.path().join("d")).unwrap();
        assert_eq!(watches.watch("/workspace/d").unwrap_err().code.as_deref(), Some("EISDIR"));
        assert_eq!(watches.watch("/etc/passwd").unwrap_err().code.as_deref(), Some("EACCES"));
        for n in 0..MAX_WATCHES {
            watches.watch(&format!("/workspace/f{n}")).unwrap();
        }
        assert_eq!(watches.watch("/workspace/one-more").unwrap_err().code.as_deref(), Some("EWATCHLIMIT"));
        watches.watch("/workspace/f0").unwrap();
        let started = Instant::now();
        watches.close();
        assert!(started.elapsed() < Duration::from_secs(1));
    }
}
