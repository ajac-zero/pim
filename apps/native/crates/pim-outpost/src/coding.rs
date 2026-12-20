//! Coding workspaces on this computer: a folder per session where Pim's coding threads keep a checkout, read and write files, and run
//! commands as this user (`coding_ws_*` calls). Each session has a `work` folder (what `/workspace` names inside it), a `home` and a `tmp`.
//!
//! A session can be frozen for a verified teardown: while frozen only the holder of its token may read, and nothing may write or run.
//! A freeze is granted only when nothing of the session can still be running (this process started nothing, and no process outside it
//! has its folder as its working directory), and a safe destroy repeats that check.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::control::{CancelToken, OsKind, TaskHandle, now_ms};
use crate::env;
use crate::error::{CallError, CallResult};
use crate::exec::{Utf8Chunks, signal_group, signal_name};

const KILL_GRACE: Duration = Duration::from_millis(300);
const MAX_STDIN_FRAME: usize = 64 * 1024;
const MAX_PENDING_BYTES: usize = 4 * 1024 * 1024;
const FRAME_CHARS: usize = 32 * 1024;
const MAX_READ: u64 = 1024 * 1024;

fn fail<T>(code: &str, message: impl Into<String>) -> CallResult<T> {
    Err(CallError::new(code, message))
}

fn valid_session_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    (1..=63).contains(&bytes.len())
        && bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
        && !bytes[0].eq(&b'-')
        && !bytes[bytes.len() - 1].eq(&b'-')
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Frozen {
    token: String,
    instance_id: String,
    at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ledger {
    pid: Option<u32>,
    pgid: Option<i32>,
    started_at: u64,
    ended_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    created_at: u64,
    #[serde(default)]
    frozen: Option<Frozen>,
    #[serde(default)]
    executions: Vec<Ledger>,
    #[serde(default)]
    ever_spawned: bool,
    #[serde(default)]
    uncertain: bool,
}

#[derive(Default)]
struct Live {
    meta: Option<Meta>,
    /// Running commands of the session, by id.
    execs: HashMap<u64, ()>,
    writes: u32,
}

/// What a streamed command tells the space.
#[derive(Debug, Clone, PartialEq)]
pub enum ExecEvent {
    Stdout(String),
    Stderr(String),
    Exit { code: Option<i32>, signal: Option<String>, timed_out: bool },
}

impl ExecEvent {
    pub fn to_json(&self) -> Value {
        match self {
            ExecEvent::Stdout(data) => json!({ "type": "stdout", "data": data }),
            ExecEvent::Stderr(data) => json!({ "type": "stderr", "data": data }),
            ExecEvent::Exit { code, signal, timed_out } => {
                let mut v = json!({ "type": "exit", "code": code });
                if let Some(signal) = signal {
                    v["signal"] = json!(signal);
                }
                if *timed_out {
                    v["timedOut"] = json!(true);
                }
                v
            }
        }
    }
}

pub struct ExecInput {
    pub session_id: String,
    pub cmd: Vec<String>,
    pub cwd: Option<String>,
    pub env: BTreeMap<String, String>,
    pub stdin: Option<String>,
    pub timeout: Duration,
    pub quiesce_token: Option<String>,
}

/// The ways to reach a command that is running.
pub struct ExecHandle {
    stdin: Arc<Mutex<Option<std::process::ChildStdin>>>,
    abort: CancelToken,
    paused: Arc<AtomicBool>,
}

impl ExecHandle {
    pub fn write(&self, data: &str) {
        if let Some(stdin) = lock(&self.stdin).as_mut() {
            let _ = stdin.write_all(data.as_bytes());
        }
    }

    pub fn end_stdin(&self) {
        *lock(&self.stdin) = None;
    }

    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::SeqCst);
    }

    pub fn abort(&self) {
        self.abort.cancel("The call was cancelled.");
    }
}

pub struct CodingEngine {
    base_dir: PathBuf,
    /// This run's identity: a freeze taken by an earlier run can never destroy here.
    instance_id: String,
    os: OsKind,
    sessions: Mutex<HashMap<String, Arc<Mutex<Live>>>>,
    /// One at a time per session: admission, mutation, quiesce and destroy never overlap.
    gates: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    next_exec: std::sync::atomic::AtomicU64,
}

impl CodingEngine {
    pub fn new(base_dir: impl Into<PathBuf>, os: OsKind) -> CodingEngine {
        CodingEngine {
            base_dir: base_dir.into(),
            instance_id: uuid::Uuid::new_v4().to_string(),
            os,
            sessions: Mutex::new(HashMap::new()),
            gates: Mutex::new(HashMap::new()),
            next_exec: std::sync::atomic::AtomicU64::new(1),
        }
    }

    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    fn gate(&self, session_id: &str) -> Arc<Mutex<()>> {
        lock(&self.gates).entry(session_id.to_string()).or_default().clone()
    }

    fn live(&self, session_id: &str) -> Arc<Mutex<Live>> {
        lock(&self.sessions).entry(session_id.to_string()).or_default().clone()
    }

    fn dir(&self, session_id: &str) -> CallResult<PathBuf> {
        if !valid_session_id(session_id) {
            return fail("EINVAL", format!("session id {session_id} is not a name a coding session may have"));
        }
        Ok(self.base_dir.join(session_id))
    }

    fn work(&self, session_id: &str) -> CallResult<PathBuf> {
        Ok(self.dir(session_id)?.join("work"))
    }

    /// The session's meta, read from disk the first time. An execution a dead run left open marks the session uncertain.
    fn load(&self, session_id: &str) -> CallResult<Arc<Mutex<Live>>> {
        let live = self.live(session_id);
        let mut guard = lock(&live);
        if guard.meta.is_none() {
            let file = self.dir(session_id)?.join("meta.json");
            let text = match fs::read_to_string(&file) {
                Ok(text) => text,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return fail("session_not_found", format!("no such coding session {session_id}")),
                Err(e) => return Err(CallError::io(&e, session_id)),
            };
            let mut meta: Meta = serde_json::from_str(&text).map_err(|e| CallError::plain(format!("The coding session's record is unreadable: {e}")))?;
            meta.ever_spawned |= !meta.executions.is_empty();
            meta.uncertain |= meta.executions.iter().any(|e| e.ended_at.is_none());
            guard.meta = Some(meta);
        }
        drop(guard);
        Ok(live)
    }

    fn save(&self, session_id: &str, meta: &Meta) -> CallResult<()> {
        let dir = self.dir(session_id)?;
        let temp = dir.join(format!("meta-{}.tmp", uuid::Uuid::new_v4()));
        fs::write(&temp, serde_json::to_vec(meta).map_err(|e| CallError::plain(e.to_string()))?).map_err(|e| CallError::io(&e, session_id))?;
        fs::rename(&temp, dir.join("meta.json")).map_err(|e| CallError::io(&e, session_id))
    }

    fn check_frozen(meta: &Meta, token: Option<&str>, writable: bool) -> CallResult<()> {
        let Some(frozen) = &meta.frozen else { return Ok(()) };
        if writable || token != Some(frozen.token.as_str()) {
            return fail("session_frozen", "the coding session is frozen for verified teardown");
        }
        Ok(())
    }

    // ---- lifecycle ----

    pub fn create(&self, session_id: &str) -> CallResult<Value> {
        let dir = self.dir(session_id)?;
        let gate = self.gate(session_id);
        let _held = lock(&gate);
        for sub in ["work", "home", "tmp"] {
            fs::create_dir_all(dir.join(sub)).map_err(|e| CallError::io(&e, session_id))?;
        }
        if !dir.join("meta.json").exists() {
            let meta = Meta { created_at: now_ms(), frozen: None, executions: Vec::new(), ever_spawned: false, uncertain: false };
            self.save(session_id, &meta)?;
            lock(&self.live(session_id)).meta = Some(meta);
        }
        let live = self.load(session_id)?;
        let created = lock(&live).meta.as_ref().map(|m| m.created_at).unwrap_or(0);
        Ok(json!({ "sessionId": session_id, "createdAt": created }))
    }

    pub fn list_sessions(&self) -> CallResult<Value> {
        fs::create_dir_all(&self.base_dir).map_err(|e| CallError::io(&e, "coding workspaces"))?;
        let _ = fs::set_permissions(&self.base_dir, fs::Permissions::from_mode(0o700));
        let mut names: Vec<String> = fs::read_dir(&self.base_dir)
            .map_err(|e| CallError::io(&e, "coding workspaces"))?
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        let mut out = Vec::new();
        for name in names.into_iter().filter(|n| valid_session_id(n)) {
            let Ok(text) = fs::read_to_string(self.base_dir.join(&name).join("meta.json")) else { continue };
            if let Ok(meta) = serde_json::from_str::<Meta>(&text) {
                out.push(json!({ "sessionId": name, "createdAt": meta.created_at }));
            }
        }
        Ok(Value::Array(out))
    }

    /// The real folder a relative path names, refusing anything that leaves the session through a link. The root itself is inside.
    fn resolve(&self, session_id: &str, rel: &str, follow_final: bool) -> CallResult<PathBuf> {
        if rel.contains('\0') {
            return fail("EINVAL", "invalid path");
        }
        let rel = if rel == "/workspace" {
            ""
        } else if let Some(rest) = rel.strip_prefix("/workspace/") {
            rest
        } else if rel.starts_with('/') {
            return fail("EACCES", format!("{rel} is outside the coding workspace"));
        } else {
            rel
        };
        let work = self.work(session_id)?;
        let mut candidate = work.clone();
        for part in rel.split('/').filter(|p| !p.is_empty() && *p != ".") {
            if part == ".." {
                if candidate == work {
                    return fail("EACCES", format!("{rel} is outside the coding workspace"));
                }
                candidate.pop();
            } else {
                candidate.push(part);
            }
        }
        let work_real = fs::canonicalize(&work).unwrap_or_else(|_| work.clone());
        if candidate == work {
            return Ok(candidate);
        }
        let mut existing = candidate.clone();
        loop {
            let probe = if follow_final || existing != candidate {
                existing.clone()
            } else {
                existing.parent().map(Path::to_path_buf).unwrap_or_else(|| existing.clone())
            };
            match fs::canonicalize(&probe) {
                Ok(real) => {
                    if real != work_real && !real.starts_with(&work_real) {
                        return fail("EACCES", format!("{rel} escapes the coding workspace through a symlink"));
                    }
                    return Ok(candidate);
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => match existing.parent() {
                    Some(parent) if parent != existing && existing != work => existing = parent.to_path_buf(),
                    _ => return Ok(candidate),
                },
                Err(e) => return Err(CallError::io(&e, rel)),
            }
        }
    }

    fn stat_of(path: &Path) -> CallResult<Value> {
        use std::os::unix::fs::MetadataExt;
        let link = fs::symlink_metadata(path).map_err(|e| CallError::io(&e, &path.to_string_lossy()))?;
        let kind = if link.file_type().is_symlink() {
            "symlink"
        } else if link.is_dir() {
            "dir"
        } else {
            "file"
        };
        Ok(json!({
            "name": path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
            "type": kind,
            "size": link.len(),
            "mode": link.mode(),
            "mtimeMs": link.mtime() as f64 * 1000.0 + link.mtime_nsec() as f64 / 1e6,
        }))
    }

    /// Runs `f` with the session's gate held and its meta loaded.
    fn with_session<T>(&self, session_id: &str, f: impl FnOnce(&Arc<Mutex<Live>>) -> CallResult<T>) -> CallResult<T> {
        let gate = self.gate(session_id);
        let _held = lock(&gate);
        let live = self.load(session_id)?;
        f(&live)
    }

    fn frozen_check(live: &Arc<Mutex<Live>>, token: Option<&str>, writable: bool) -> CallResult<()> {
        let guard = lock(live);
        Self::check_frozen(guard.meta.as_ref().expect("loaded"), token, writable)
    }

    pub fn stat(&self, session_id: &str, rel: &str, token: Option<&str>) -> CallResult<Value> {
        self.with_session(session_id, |live| {
            Self::frozen_check(live, token, false)?;
            Self::stat_of(&self.resolve(session_id, rel, false)?)
        })
    }

    pub fn list(&self, session_id: &str, rel: &str, token: Option<&str>) -> CallResult<Value> {
        self.with_session(session_id, |live| {
            Self::frozen_check(live, token, false)?;
            let dir = self.resolve(session_id, rel, true)?;
            if !fs::metadata(&dir).map_err(|e| CallError::io(&e, rel))?.is_dir() {
                return fail("ENOTDIR", format!("{rel} is not a directory"));
            }
            let mut names: Vec<String> =
                fs::read_dir(&dir).map_err(|e| CallError::io(&e, rel))?.filter_map(Result::ok).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
            names.sort();
            names.iter().map(|n| Self::stat_of(&dir.join(n))).collect::<CallResult<Vec<_>>>().map(Value::Array)
        })
    }

    pub fn read(&self, session_id: &str, rel: &str, offset: u64, length: u64, token: Option<&str>) -> CallResult<Value> {
        self.with_session(session_id, |live| {
            Self::frozen_check(live, token, false)?;
            let file = self.resolve(session_id, rel, true)?;
            let mut handle = fs::OpenOptions::new().read(true).open(&file).map_err(|e| CallError::io(&e, rel))?;
            if !handle.metadata().map_err(|e| CallError::io(&e, rel))?.is_file() {
                return fail("EISDIR", format!("{rel} is not a file"));
            }
            let want = length.min(MAX_READ) as usize;
            let mut buffer = vec![0u8; want];
            let mut filled = 0;
            if want > 0 {
                handle.seek(SeekFrom::Start(offset)).map_err(|e| CallError::io(&e, rel))?;
                while filled < want {
                    match handle.read(&mut buffer[filled..]) {
                        Ok(0) => break,
                        Ok(n) => filled += n,
                        Err(e) => return Err(CallError::io(&e, rel)),
                    }
                }
            }
            buffer.truncate(filled);
            Ok(json!({ "data": B64.encode(&buffer) }))
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn write(&self, session_id: &str, rel: &str, offset: u64, data_b64: &str, truncate: bool, mode: Option<u32>, token: Option<&str>) -> CallResult<()> {
        let live = self.with_session(session_id, |live| {
            Self::frozen_check(live, token, true)?;
            if rel.is_empty() || rel == "/workspace" {
                return fail("EISDIR", format!("{rel} is the workspace directory"));
            }
            lock(live).writes += 1;
            Ok(live.clone())
        })?;
        let done = (|| {
            let file = self.resolve(session_id, rel, true)?;
            let data = B64.decode(data_b64).map_err(|_| CallError::invalid("data must be base64"))?;
            if let Some(parent) = file.parent() {
                fs::create_dir_all(parent).map_err(|e| CallError::io(&e, rel))?;
            }
            let mut handle = match fs::OpenOptions::new().read(true).write(true).open(&file) {
                Ok(h) => h,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => fs::OpenOptions::new()
                    .write(true)
                    .create(true)
                    .read(true)
                    .mode(mode.unwrap_or(0o644) & 0o777)
                    .open(&file)
                    .map_err(|e| CallError::io(&e, rel))?,
                Err(e) => return Err(CallError::io(&e, rel)),
            };
            if truncate {
                handle.set_len(0).map_err(|e| CallError::io(&e, rel))?;
            }
            if !data.is_empty() {
                handle.seek(SeekFrom::Start(offset)).and_then(|_| handle.write_all(&data)).map_err(|e| CallError::io(&e, rel))?;
            }
            if let Some(mode) = mode {
                fs::set_permissions(&file, fs::Permissions::from_mode(mode & 0o777)).map_err(|e| CallError::io(&e, rel))?;
            }
            Ok(())
        })();
        lock(&live).writes -= 1;
        done
    }

    pub fn remove(&self, session_id: &str, rel: &str, token: Option<&str>) -> CallResult<()> {
        let live = self.with_session(session_id, |live| {
            Self::frozen_check(live, token, true)?;
            if rel.is_empty() || rel == "/workspace" {
                return fail("EPERM", "the workspace root itself cannot be removed");
            }
            lock(live).writes += 1;
            Ok(live.clone())
        })?;
        let done = (|| {
            let file = self.resolve(session_id, rel, false)?;
            match fs::symlink_metadata(&file) {
                Ok(meta) if meta.is_dir() => fs::remove_dir_all(&file),
                Ok(_) => fs::remove_file(&file),
                Err(e) => Err(e),
            }
            .map_err(|e| CallError::io(&e, rel))
        })();
        lock(&live).writes -= 1;
        done
    }

    /// Processes that have `dir` (or a folder in it) as their working directory, where the platform can say; `None` where it cannot.
    fn processes_in_dir(dir: &Path) -> Option<Vec<i32>> {
        if let Ok(proc) = fs::read_dir("/proc") {
            let mut found = Vec::new();
            for entry in proc.filter_map(Result::ok) {
                let Ok(pid) = entry.file_name().to_string_lossy().parse::<i32>() else { continue };
                if let Ok(cwd) = fs::read_link(entry.path().join("cwd"))
                    && (cwd == dir || cwd.starts_with(dir))
                {
                    found.push(pid);
                }
            }
            return Some(found);
        }
        let output = Command::new("lsof").args(["-n", "-a", "-d", "cwd", "-Fn"]).output().ok()?;
        if !output.status.success() && output.stdout.is_empty() {
            return None;
        }
        let mut found = Vec::new();
        let mut pid = 0;
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            if let Some(p) = line.strip_prefix('p') {
                pid = p.parse().unwrap_or(0);
            } else if let Some(cwd) = line.strip_prefix('n')
                && pid > 0
                && (Path::new(cwd) == dir || Path::new(cwd).starts_with(dir))
            {
                found.push(pid);
            }
        }
        Some(found)
    }

    fn group_alive(pgid: i32) -> bool {
        unsafe { libc::killpg(pgid, 0) == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) }
    }

    /// How many processes of the session can still be seen, and whether the platform could look.
    fn scan_alive(&self, session_id: &str, meta: &Meta) -> (usize, bool) {
        let mut alive = meta.executions.iter().filter(|e| e.pgid.is_some_and(Self::group_alive)).count();
        let work = self.work(session_id).ok().map(|w| fs::canonicalize(&w).unwrap_or(w));
        match work.as_deref().and_then(Self::processes_in_dir) {
            Some(inside) => {
                alive += inside.into_iter().filter(|p| *p as u32 != std::process::id()).count();
                (alive, true)
            }
            None => (alive, false),
        }
    }

    pub fn quiesce(&self, session_id: &str) -> CallResult<Value> {
        self.with_session(session_id, |live| {
            let mut guard = lock(live);
            let meta = guard.meta.clone().expect("loaded");
            if let Some(frozen) = &meta.frozen {
                if frozen.instance_id == self.instance_id {
                    return Ok(json!({ "token": frozen.token, "instanceId": self.instance_id }));
                }
                return fail("session_freeze_mismatch", "the coding session was frozen by another engine instance");
            }
            if !guard.execs.is_empty() || guard.writes > 0 {
                return fail("session_busy", "the coding session still has running commands or writes");
            }
            let (alive, scanned) = self.scan_alive(session_id, &meta);
            if meta.uncertain || meta.ever_spawned || !scanned || alive > 0 {
                return fail(
                    "quiesce_unverifiable",
                    "this coding session cannot be proven free of running commands, so it is retained instead of being torn down",
                );
            }
            let frozen = Frozen { token: uuid::Uuid::new_v4().to_string(), instance_id: self.instance_id.clone(), at: now_ms() };
            let mut next = meta;
            next.frozen = Some(frozen.clone());
            self.save(session_id, &next)?;
            guard.meta = Some(next);
            Ok(json!({ "token": frozen.token, "instanceId": frozen.instance_id }))
        })
    }

    pub fn unfreeze(&self, session_id: &str, token: &str, instance_id: Option<&str>) -> CallResult<()> {
        let gate = self.gate(session_id);
        let _held = lock(&gate);
        let live = match self.load(session_id) {
            Ok(live) => live,
            Err(e) if e.code.as_deref() == Some("session_not_found") => return Ok(()),
            Err(e) => return Err(e),
        };
        let mut guard = lock(&live);
        let meta = guard.meta.clone().expect("loaded");
        let Some(frozen) = &meta.frozen else { return fail("session_not_frozen", "the coding session is not frozen") };
        if frozen.token != token {
            return fail("session_freeze_mismatch", "the freeze token does not match this coding session");
        }
        if instance_id.is_some_and(|i| i != frozen.instance_id) {
            return fail("session_instance_mismatch", "the coding session belongs to another engine instance");
        }
        let mut next = meta;
        next.frozen = None;
        self.save(session_id, &next)?;
        guard.meta = Some(next);
        Ok(())
    }

    pub fn destroy(&self, session_id: &str, safe: bool, token: Option<&str>, instance_id: Option<&str>) -> CallResult<()> {
        let dir = self.dir(session_id)?;
        let gate = self.gate(session_id);
        let _held = lock(&gate);
        if !dir.join("meta.json").exists() {
            return Ok(());
        }
        let live = self.load(session_id)?;
        if safe {
            let guard = lock(&live);
            let meta = guard.meta.clone().expect("loaded");
            let Some(frozen) = &meta.frozen else { return fail("session_not_frozen", "a safe destroy needs a freeze first") };
            if token != Some(frozen.token.as_str()) {
                return fail("session_freeze_mismatch", "the freeze token does not match this coding session");
            }
            if instance_id.is_some_and(|i| i != frozen.instance_id) {
                return fail("session_instance_mismatch", "the coding session belongs to another engine instance");
            }
            if frozen.instance_id != self.instance_id {
                return fail("session_instance_mismatch", "the coding session was frozen by another engine instance; refusing to delete it");
            }
            if meta.uncertain || meta.ever_spawned {
                return fail("quiesce_unverifiable", "this coding session cannot be proven free of running commands; refusing to delete it");
            }
            if !guard.execs.is_empty() || guard.writes > 0 {
                return fail("session_busy", "the coding session still has running commands or writes");
            }
            let (alive, scanned) = self.scan_alive(session_id, &meta);
            if !scanned || alive > 0 {
                return fail("quiesce_unverifiable", "this coding session cannot be proven free of running commands; refusing to delete it");
            }
        } else {
            // A forced destroy ends what runs first: its commands' own groups, never anything else.
            let pgids: Vec<i32> =
                lock(&live).meta.as_ref().map(|m| m.executions.iter().filter(|e| e.ended_at.is_none()).filter_map(|e| e.pgid).collect()).unwrap_or_default();
            for pgid in &pgids {
                signal_group(*pgid, libc::SIGTERM);
            }
            let deadline = Instant::now() + Duration::from_millis(500);
            while !lock(&live).execs.is_empty() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            for pgid in &pgids {
                if !lock(&live).execs.is_empty() {
                    signal_group(*pgid, libc::SIGKILL);
                }
            }
            let deadline = Instant::now() + Duration::from_millis(300);
            while !lock(&live).execs.is_empty() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        fs::remove_dir_all(&dir).map_err(|e| CallError::io(&e, session_id))?;
        lock(&self.sessions).remove(session_id);
        Ok(())
    }

    // ---- commands ----

    fn child_env(&self, session_id: &str, extra: &BTreeMap<String, String>) -> CallResult<BTreeMap<String, String>> {
        let dir = self.dir(session_id)?;
        let work = self.work(session_id)?;
        let host_value = |value: &str| -> String {
            value
                .split(':')
                .map(|part| {
                    if part == "/workspace" {
                        work.to_string_lossy().into_owned()
                    } else if let Some(rest) = part.strip_prefix("/workspace/") {
                        format!("{}/{rest}", work.display())
                    } else {
                        part.to_string()
                    }
                })
                .collect::<Vec<_>>()
                .join(":")
        };
        let mapped: BTreeMap<String, String> = extra.iter().map(|(k, v)| (k.clone(), host_value(v))).collect();
        let mut out = env::child_env(&env::host_env(), self.os, &mapped, &[]);
        out.insert("HOME".into(), dir.join("home").to_string_lossy().into_owned());
        out.insert("TMPDIR".into(), dir.join("tmp").to_string_lossy().into_owned());
        Ok(out)
    }

    /// Starts a command (an argv, not a shell line) in the session and streams its output to `on_event` until its one exit. `task`
    /// registers it with the control plane so the person's Stop ends it; `cancel` is how this call is told to stop.
    pub fn open_exec(
        &self,
        input: ExecInput,
        task: Option<&TaskHandle>,
        cancel: CancelToken,
        on_event: Arc<dyn Fn(ExecEvent) + Send + Sync>,
    ) -> CallResult<ExecHandle> {
        if input.cmd.is_empty() || input.cmd[0].is_empty() || input.cmd.iter().any(|c| c.contains('\0')) {
            return fail("EINVAL", "cmd must be a non-empty argv");
        }
        if input.stdin.as_ref().is_some_and(|s| s.len() > MAX_STDIN_FRAME) {
            return fail("EINVAL", "stdin must arrive in frames, not in the exec request");
        }
        let session_id = input.session_id.clone();
        let exec_id = self.next_exec.fetch_add(1, Ordering::SeqCst);
        let gate = self.gate(&session_id);
        let held = lock(&gate);
        let live = self.load(&session_id)?;
        Self::frozen_check(&live, input.quiesce_token.as_deref(), true)?;
        let cwd = self.resolve(&session_id, input.cwd.as_deref().unwrap_or(""), true)?;
        if !fs::metadata(&cwd).map_err(|e| CallError::io(&e, "cwd"))?.is_dir() {
            return fail("ENOTDIR", "cwd is not a directory");
        }
        let work = self.work(&session_id)?;
        let work_str = work.to_string_lossy().into_owned();
        // Paths in argv name the workspace, as cwd does; this host needs its own.
        let argv: Vec<String> = input
            .cmd
            .iter()
            .map(|a| {
                if a == "/workspace" {
                    work_str.clone()
                } else if let Some(rest) = a.strip_prefix("/workspace/") {
                    format!("{work_str}/{rest}")
                } else {
                    a.clone()
                }
            })
            .collect();
        let env = self.child_env(&session_id, &input.env)?;
        let mut child = match Command::new(&argv[0])
            .args(&argv[1..])
            .current_dir(&cwd)
            .env_clear()
            .envs(&env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .spawn()
        {
            Ok(child) => child,
            Err(e) => {
                // A command that cannot start is still one exit, as the other exec backends report it.
                on_event(ExecEvent::Stderr(format!("failed to start {}: {e}\n", input.cmd[0])));
                let code = if e.kind() == std::io::ErrorKind::NotFound { Some("ENOENT".to_string()) } else { Some("SIGKILL".to_string()) };
                on_event(ExecEvent::Exit { code: None, signal: code, timed_out: false });
                return Ok(ExecHandle { stdin: Arc::new(Mutex::new(None)), abort: cancel, paused: Arc::new(AtomicBool::new(false)) });
            }
        };
        let pgid = child.id() as i32;
        if let Some(task) = task
            && !task.attach_pgid(pgid)
        {
            cancel.cancel("Stopped by user");
        }
        {
            let mut guard = lock(&live);
            guard.execs.insert(exec_id, ());
            let meta = guard.meta.as_mut().expect("loaded");
            meta.ever_spawned = true;
            let keep = meta.executions.len().saturating_sub(63);
            meta.executions.drain(..keep);
            meta.executions.push(Ledger { pid: Some(child.id()), pgid: Some(pgid), started_at: now_ms(), ended_at: None });
            let snapshot = meta.clone();
            drop(guard);
            self.save(&session_id, &snapshot)?;
        }
        drop(held);

        let stdin = Arc::new(Mutex::new(child.stdin.take()));
        if let Some(text) = &input.stdin {
            let mut guard = lock(&stdin);
            if let Some(pipe) = guard.as_mut() {
                let _ = pipe.write_all(text.as_bytes());
            }
            *guard = None;
        }
        let paused = Arc::new(AtomicBool::new(false));
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        let pending_bytes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut readers = 0;
        // Readers keep draining while paused, up to a bound, so a slow reader of the stream cannot stall the command; past it the command is ended.
        let buffered: Arc<Mutex<std::collections::VecDeque<ExecEvent>>> = Arc::default();
        for (is_err, pipe) in [
            (false, child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>)),
            (true, child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>)),
        ] {
            let Some(mut pipe) = pipe else { continue };
            readers += 1;
            let (on_event, paused, buffered, pending_bytes, cancel, tx) =
                (on_event.clone(), paused.clone(), buffered.clone(), pending_bytes.clone(), cancel.clone(), done_tx.clone());
            std::thread::spawn(move || {
                let mut decoder = Utf8Chunks::default();
                let mut buf = [0u8; 16 * 1024];
                loop {
                    let n = match pipe.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    let text = decoder.push(&buf[..n]);
                    let mut rest = text.as_str();
                    while !rest.is_empty() {
                        let mut cut = rest.len().min(FRAME_CHARS);
                        while !rest.is_char_boundary(cut) {
                            cut -= 1;
                        }
                        let (piece, tail) = rest.split_at(cut);
                        rest = tail;
                        let event = if is_err { ExecEvent::Stderr(piece.to_string()) } else { ExecEvent::Stdout(piece.to_string()) };
                        let mut queue = lock(&buffered);
                        if paused.load(Ordering::SeqCst) || !queue.is_empty() {
                            queue.push_back(event);
                            if pending_bytes.fetch_add(piece.len(), Ordering::SeqCst) + piece.len() > MAX_PENDING_BYTES {
                                cancel.cancel("The reader of this command's output fell too far behind.");
                            }
                        } else {
                            drop(queue);
                            on_event(event);
                        }
                    }
                }
                let _ = tx.send(());
            });
        }
        drop(done_tx);

        let handle = ExecHandle { stdin: stdin.clone(), abort: cancel.clone(), paused: paused.clone() };
        let timeout = input.timeout.max(Duration::from_millis(1));
        let live_for_exit = live.clone();
        let (on_exit, session_for_exit) = (on_event.clone(), session_id.clone());
        let me = self.meta_saver();
        std::thread::spawn(move || {
            let started = Instant::now();
            let mut timed_out = false;
            let mut terminated: Option<Instant> = None;
            let status = loop {
                match child.try_wait() {
                    Ok(Some(status)) => break Some(status),
                    Ok(None) => {}
                    Err(_) => break None,
                }
                // Output held back while paused is let go as soon as the stream is resumed.
                if !paused.load(Ordering::SeqCst) {
                    let mut queue = lock(&buffered);
                    while let Some(event) = queue.pop_front() {
                        if let ExecEvent::Stdout(t) | ExecEvent::Stderr(t) = &event {
                            pending_bytes.fetch_sub(t.len().min(pending_bytes.load(Ordering::SeqCst)), Ordering::SeqCst);
                        }
                        on_exit(event);
                    }
                }
                if (cancel.is_cancelled() || (!timed_out && started.elapsed() >= timeout)) && terminated.is_none() {
                    timed_out = timed_out || (!cancel.is_cancelled());
                    signal_group(pgid, libc::SIGTERM);
                    terminated = Some(Instant::now());
                }
                if terminated.is_some_and(|at| at.elapsed() >= KILL_GRACE) {
                    // try_wait just said the leader is unreaped, so this group is still ours.
                    signal_group(pgid, libc::SIGKILL);
                }
                std::thread::sleep(Duration::from_millis(5));
            };
            for _ in 0..readers {
                if done_rx.recv_timeout(Duration::from_millis(500)).is_err() {
                    break;
                }
            }
            // Whatever was held back goes before the one exit.
            for event in lock(&buffered).drain(..) {
                on_exit(event);
            }
            {
                let mut guard = lock(&live_for_exit);
                guard.execs.remove(&exec_id);
                if let Some(meta) = guard.meta.as_mut() {
                    if let Some(entry) = meta.executions.iter_mut().rev().find(|e| e.pgid == Some(pgid)) {
                        entry.ended_at = Some(now_ms());
                    }
                    let snapshot = meta.clone();
                    drop(guard);
                    me.save(&session_for_exit, &snapshot);
                }
            }
            on_exit(ExecEvent::Exit { code: status.and_then(|s| s.code()), signal: status.and_then(|s| s.signal()).map(signal_name), timed_out });
        });
        Ok(handle)
    }

    fn meta_saver(&self) -> MetaSaver {
        MetaSaver { base_dir: self.base_dir.clone() }
    }

    /// One `coding_ws_*` call that is not the streamed exec.
    pub fn call(&self, op: &str, args: &Value) -> Option<CallResult<Value>> {
        let session = args.get("sessionId").and_then(Value::as_str).unwrap_or("");
        let rel = args.get("path").and_then(Value::as_str).unwrap_or("");
        let token = args.get("quiesceToken").and_then(Value::as_str);
        let number = |key: &str| args.get(key).and_then(Value::as_f64).map(|n| n.max(0.0) as u64).unwrap_or(0);
        Some(match op {
            "coding_ws_create" => self.create(session),
            "coding_ws_list_sessions" => self.list_sessions(),
            "coding_ws_stat" => self.stat(session, rel, token),
            "coding_ws_list" => self.list(session, rel, token),
            "coding_ws_read" => self.read(session, rel, number("offset"), number("length"), token),
            "coding_ws_write" => self
                .write(
                    session,
                    rel,
                    number("offset"),
                    args.get("data").and_then(Value::as_str).unwrap_or(""),
                    args.get("truncate").and_then(Value::as_bool) == Some(true),
                    args.get("mode").and_then(Value::as_u64).map(|m| m as u32),
                    token,
                )
                .map(|_| Value::Null),
            "coding_ws_remove" => self.remove(session, rel, token).map(|_| Value::Null),
            "coding_ws_quiesce" => self.quiesce(session),
            "coding_ws_unfreeze" => match token {
                Some(token) => self.unfreeze(session, token, args.get("instanceId").and_then(Value::as_str)).map(|_| Value::Null),
                None => fail("EINVAL", "quiesceToken must name the freeze to release"),
            },
            // Without `safe`, a destroy ends what runs first; with it, only a session proven quiet and frozen by this run is deleted.
            "coding_ws_destroy" => self
                .destroy(session, args.get("safe").and_then(Value::as_bool) == Some(true), token, args.get("instanceId").and_then(Value::as_str))
                .map(|_| Value::Null),
            "coding_ws_exec_open" => return None,
            other if other.starts_with("coding_ws_") => {
                Err(CallError::unsupported(format!("This computer doesn't know the call {other}. Update pim-computer.")))
            }
            _ => return None,
        })
    }
}

/// Writes a session's record from the thread that watches its command end.
struct MetaSaver {
    base_dir: PathBuf,
}

impl MetaSaver {
    fn save(&self, session_id: &str, meta: &Meta) {
        let dir = self.base_dir.join(session_id);
        if !dir.is_dir() {
            return;
        }
        let temp = dir.join(format!("meta-{}.tmp", uuid::Uuid::new_v4()));
        if fs::write(&temp, serde_json::to_vec(meta).unwrap_or_default()).is_ok() {
            let _ = fs::rename(&temp, dir.join("meta.json"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{Receiver, channel};

    fn engine() -> (tempfile::TempDir, CodingEngine) {
        let dir = tempfile::tempdir().unwrap();
        let engine = CodingEngine::new(dir.path().join("coding"), OsKind::Linux);
        (dir, engine)
    }

    fn run(engine: &CodingEngine, session: &str, cmd: &[&str], timeout: Duration) -> (Vec<ExecEvent>, ExecHandle) {
        let (tx, rx): (_, Receiver<ExecEvent>) = channel();
        let tx = Mutex::new(tx);
        let handle = engine
            .open_exec(
                ExecInput {
                    session_id: session.into(),
                    cmd: cmd.iter().map(|s| s.to_string()).collect(),
                    cwd: None,
                    env: BTreeMap::new(),
                    stdin: None,
                    timeout,
                    quiesce_token: None,
                },
                None,
                CancelToken::new(),
                Arc::new(move |e| {
                    let _ = lock(&tx).send(e);
                }),
            )
            .unwrap();
        let mut events = Vec::new();
        loop {
            let event = rx.recv_timeout(Duration::from_secs(20)).expect("an exit arrives");
            let done = matches!(event, ExecEvent::Exit { .. });
            events.push(event);
            if done {
                return (events, handle);
            }
        }
    }

    #[test]
    fn session_ids_are_names_not_paths() {
        for ok in ["a", "abc-123", "0a"] {
            assert!(valid_session_id(ok), "{ok}");
        }
        for bad in ["", "-a", "a-", "A", "a/b", "..", "a_b", &"a".repeat(64)] {
            assert!(!valid_session_id(bad), "{bad}");
        }
    }

    #[test]
    fn a_session_has_files_and_a_home_of_its_own() {
        let (_dir, engine) = engine();
        engine.create("s1").unwrap();
        engine.write("s1", "/workspace/src/a.txt", 0, &B64.encode("hello"), false, None, None).unwrap();
        engine.write("s1", "src/a.txt", 5, &B64.encode(" world"), false, None, None).unwrap();
        let read = engine.read("s1", "/workspace/src/a.txt", 0, 100, None).unwrap();
        assert_eq!(B64.decode(read["data"].as_str().unwrap()).unwrap(), b"hello world");
        let list = engine.list("s1", "src", None).unwrap();
        assert_eq!((list[0]["name"].as_str(), list[0]["type"].as_str(), list[0]["size"].as_u64()), (Some("a.txt"), Some("file"), Some(11)));
        assert_eq!(engine.list_sessions().unwrap().as_array().unwrap().len(), 1);
        engine.remove("s1", "src", None).unwrap();
        assert_eq!(engine.stat("s1", "src", None).unwrap_err().code.as_deref(), Some("ENOENT"));
        assert_eq!(engine.read("nope", "a", 0, 1, None).unwrap_err().code.as_deref(), Some("session_not_found"));
        assert_eq!(engine.remove("s1", "/workspace", None).unwrap_err().code.as_deref(), Some("EPERM"));
    }

    #[test]
    fn nothing_leaves_the_session_by_a_path_or_a_link() {
        let (dir, engine) = engine();
        engine.create("s1").unwrap();
        let outside = dir.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret"), "secret").unwrap();
        std::os::unix::fs::symlink(&outside, dir.path().join("coding/s1/work/link")).unwrap();
        for path in ["../x", "/etc/passwd", "a/../../x", "link/secret", "link/new"] {
            assert_eq!(engine.read("s1", path, 0, 10, None).unwrap_err().code.as_deref(), Some("EACCES"), "{path}");
        }
        assert_eq!(engine.write("s1", "link/new", 0, &B64.encode("x"), false, None, None).unwrap_err().code.as_deref(), Some("EACCES"));
        assert!(!outside.join("new").exists());
        // The link itself can be looked at and removed without following it.
        assert_eq!(engine.stat("s1", "link", None).unwrap()["type"], "symlink");
        engine.remove("s1", "link", None).unwrap();
        assert!(outside.join("secret").exists(), "removing a link leaves its target");
    }

    #[test]
    fn a_command_runs_in_the_session_with_its_own_home_and_the_workspace_mapped() {
        let (_dir, engine) = engine();
        engine.create("s1").unwrap();
        engine.write("s1", "hello.txt", 0, &B64.encode("hi"), false, None, None).unwrap();
        let (events, _) = run(&engine, "s1", &["/bin/sh", "-c", "pwd; echo $HOME; echo err >&2; exit 4"], Duration::from_secs(20));
        let out: String = events.iter().filter_map(|e| if let ExecEvent::Stdout(t) = e { Some(t.as_str()) } else { None }).collect();
        let work = engine.work("s1").unwrap();
        let work_real = fs::canonicalize(&work).unwrap();
        assert!(out.starts_with(&format!("{}\n", work_real.display())) || out.starts_with(&format!("{}\n", work.display())), "{out}");
        assert!(out.ends_with("/home\n"), "{out}");
        assert!(events.iter().any(|e| matches!(e, ExecEvent::Stderr(t) if t == "err\n")));
        assert_eq!(events.last(), Some(&ExecEvent::Exit { code: Some(4), signal: None, timed_out: false }));
        // An argument that names a workspace path is mapped to this session's folder, as cwd is.
        let (events, _) = run(&engine, "s1", &["/bin/cat", "/workspace/hello.txt"], Duration::from_secs(20));
        assert_eq!(events[0], ExecEvent::Stdout("hi".into()));
    }

    #[test]
    fn a_command_that_cannot_start_still_ends_with_one_exit() {
        let (_dir, engine) = engine();
        engine.create("s1").unwrap();
        let (events, _) = run(&engine, "s1", &["/no/such/program"], Duration::from_secs(5));
        assert!(matches!(&events[0], ExecEvent::Stderr(t) if t.starts_with("failed to start /no/such/program")));
        assert!(matches!(events.last(), Some(ExecEvent::Exit { code: None, signal: Some(s), .. }) if s == "ENOENT"));
    }

    #[test]
    fn a_timeout_ends_the_command_and_says_so() {
        let (_dir, engine) = engine();
        engine.create("s1").unwrap();
        let (events, _) = run(&engine, "s1", &["/bin/sh", "-c", "sleep 30"], Duration::from_millis(200));
        assert!(matches!(events.last(), Some(ExecEvent::Exit { timed_out: true, signal: Some(_), .. })), "{events:?}");
    }

    #[test]
    fn stdin_frames_reach_the_command_and_abort_ends_it() {
        let (_dir, engine) = engine();
        engine.create("s1").unwrap();
        let (tx, rx) = channel();
        let tx = Mutex::new(tx);
        let handle = engine
            .open_exec(
                ExecInput {
                    session_id: "s1".into(),
                    cmd: vec!["/bin/cat".into()],
                    cwd: None,
                    env: BTreeMap::new(),
                    stdin: None,
                    timeout: Duration::from_secs(30),
                    quiesce_token: None,
                },
                None,
                CancelToken::new(),
                Arc::new(move |e| {
                    let _ = lock(&tx).send(e);
                }),
            )
            .unwrap();
        handle.write("ping\n");
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), ExecEvent::Stdout("ping\n".into()));
        handle.abort();
        let exit = loop {
            if let ExecEvent::Exit { signal, .. } = rx.recv_timeout(Duration::from_secs(5)).unwrap() {
                break signal;
            }
        };
        assert_eq!(exit.as_deref(), Some("SIGTERM"));
    }

    #[test]
    fn a_frozen_session_refuses_writes_and_commands_and_reads_only_with_its_token() {
        let (_dir, engine) = engine();
        engine.create("s1").unwrap();
        let freeze = engine.quiesce("s1").unwrap();
        let token = freeze["token"].as_str().unwrap().to_string();
        assert_eq!(engine.quiesce("s1").unwrap()["token"], freeze["token"], "the same run gets the same freeze again");
        assert_eq!(engine.read("s1", "a", 0, 1, None).unwrap_err().code.as_deref(), Some("session_frozen"));
        assert_eq!(engine.stat("s1", "", Some(&token)).unwrap()["type"], "dir");
        assert_eq!(
            engine.write("s1", "a", 0, "", false, None, Some(&token)).unwrap_err().code.as_deref(),
            Some("session_frozen"),
            "even the holder cannot write"
        );
        let refused = engine.open_exec(
            ExecInput {
                session_id: "s1".into(),
                cmd: vec!["true".into()],
                cwd: None,
                env: BTreeMap::new(),
                stdin: None,
                timeout: Duration::from_secs(5),
                quiesce_token: Some(token.clone()),
            },
            None,
            CancelToken::new(),
            Arc::new(|_| {}),
        );
        assert_eq!(refused.err().and_then(|e| e.code).as_deref(), Some("session_frozen"));
        assert_eq!(engine.unfreeze("s1", "wrong", None).unwrap_err().code.as_deref(), Some("session_freeze_mismatch"));
        engine.unfreeze("s1", &token, None).unwrap();
        engine.write("s1", "a", 0, &B64.encode("x"), false, None, None).unwrap();
    }

    #[test]
    fn a_session_that_ever_ran_a_command_cannot_be_proven_quiet() {
        let (dir, engine) = engine();
        engine.create("s1").unwrap();
        run(&engine, "s1", &["/bin/sh", "-c", "true"], Duration::from_secs(5));
        assert_eq!(engine.quiesce("s1").unwrap_err().code.as_deref(), Some("quiesce_unverifiable"));
        // A forced destroy still works; a safe one needs a freeze first.
        assert_eq!(engine.destroy("s1", true, None, None).unwrap_err().code.as_deref(), Some("session_not_frozen"));
        engine.destroy("s1", false, None, None).unwrap();
        assert!(!dir.path().join("coding/s1").exists());
        engine.destroy("s1", false, None, None).unwrap();
    }

    #[test]
    fn a_safe_destroy_needs_this_runs_freeze() {
        let (dir, engine) = engine();
        engine.create("s1").unwrap();
        let token = engine.quiesce("s1").unwrap()["token"].as_str().unwrap().to_string();
        assert_eq!(engine.destroy("s1", true, Some("wrong"), None).unwrap_err().code.as_deref(), Some("session_freeze_mismatch"));
        // Another run of the engine finds the freeze on disk, and may not delete under it.
        let other = CodingEngine::new(dir.path().join("coding"), OsKind::Linux);
        assert_eq!(other.destroy("s1", true, Some(&token), None).unwrap_err().code.as_deref(), Some("session_instance_mismatch"));
        assert_eq!(other.quiesce("s1").unwrap_err().code.as_deref(), Some("session_freeze_mismatch"));
        engine.destroy("s1", true, Some(&token), None).unwrap();
        assert!(!dir.path().join("coding/s1").exists());
    }

    #[test]
    fn a_command_left_open_by_a_dead_run_makes_the_session_uncertain() {
        let (dir, engine) = engine();
        engine.create("s1").unwrap();
        let meta_file = dir.path().join("coding/s1/meta.json");
        let mut meta: Value = serde_json::from_str(&fs::read_to_string(&meta_file).unwrap()).unwrap();
        meta["executions"] = json!([{ "pid": 1, "pgid": null, "startedAt": 1, "endedAt": null }]);
        fs::write(&meta_file, meta.to_string()).unwrap();
        let fresh = CodingEngine::new(dir.path().join("coding"), OsKind::Linux);
        assert_eq!(fresh.quiesce("s1").unwrap_err().code.as_deref(), Some("quiesce_unverifiable"));
    }
}
