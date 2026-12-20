//! Coding workspaces on this computer: one private folder tree per coding session (`work`, `home`, `tmp`), file calls inside it, and commands
//! that run as this user with their output streamed back. A port of `CodingWorkspaceEngine` in `services/computer/pim-computer.ts`.
//!
//! A session can be frozen for a verified teardown (`quiesce`, `unfreeze`, safe `destroy`), but only when nothing was ever run in it and nothing
//! of this user's is seen running inside its folder; otherwise it is kept, and the call says so. A command is one process group, so Stop and the
//! space's `ws_exec_close` end that command and what it started.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::control::{group_alive, signal_group};
use crate::error::{CallError, CallResult};
use crate::exec::{INTERNAL_ENV, augmented_path, signal_name};
use crate::files::Workspace;
use crate::now_ms;

const KILL_GRACE: Duration = Duration::from_millis(300);
const MAX_STDIN_FRAME: usize = 64 * 1024;
const MAX_PENDING_BYTES: usize = 4 * 1024 * 1024;
const FRAME_CHARS: usize = 32 * 1024;
const MAX_READ: u64 = 1024 * 1024;
const CREDENTIAL_HELPER_COMMAND: &str = "!node /workspace/.config/pim/git/helper.mjs";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Frozen {
    token: String,
    instance_id: String,
    at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Ledger {
    pid: Option<u32>,
    pgid: Option<i32>,
    started_at: u64,
    ended_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Meta {
    created_at: u64,
    frozen: Option<Frozen>,
    #[serde(default)]
    executions: Vec<Ledger>,
    #[serde(default)]
    ever_spawned: bool,
    #[serde(default)]
    uncertain: bool,
}

struct SessionState {
    meta: Meta,
    running: usize,
    writes: usize,
    /// Process groups of the commands running now, so destroy can end them.
    groups: Vec<i32>,
}

/// How a write to a session file is made.
#[derive(Debug, Clone, Copy, Default)]
pub struct WriteOptions {
    pub truncate: bool,
    pub mode: Option<u32>,
}

pub struct ExecInput {
    pub session_id: String,
    pub cmd: Vec<String>,
    pub cwd: Option<String>,
    pub env: Vec<(String, String)>,
    pub stdin: Option<String>,
    pub timeout: Duration,
    pub quiesce_token: Option<String>,
}

impl ExecInput {
    pub fn from_args(args: &Value) -> Result<ExecInput, CallError> {
        let cmd: Vec<String> =
            args.get("cmd").and_then(Value::as_array).map(|a| a.iter().filter_map(|c| c.as_str().map(str::to_string)).collect()).unwrap_or_default();
        if cmd.is_empty() {
            return Err(CallError::invalid("cmd must be a non-empty argv"));
        }
        Ok(ExecInput {
            session_id: args.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string(),
            cmd,
            cwd: args.get("cwd").and_then(Value::as_str).map(str::to_string),
            env: args
                .get("env")
                .and_then(Value::as_object)
                .map(|o| o.iter().filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string()))).collect())
                .unwrap_or_default(),
            stdin: args.get("stdin").and_then(Value::as_str).map(str::to_string),
            timeout: Duration::from_millis(args.get("timeoutMs").and_then(Value::as_u64).unwrap_or(120_000).max(1)),
            quiesce_token: args.get("quiesceToken").and_then(Value::as_str).map(str::to_string),
        })
    }
}

struct Running {
    stdin: Mutex<Option<ChildStdin>>,
    pgid: i32,
    paused: AtomicBool,
    finished: AtomicBool,
    aborted: AtomicBool,
    queue: Mutex<Vec<Value>>,
    queue_bytes: Mutex<usize>,
}

/// What the space holds to feed and end one streamed command.
#[derive(Clone)]
pub struct ExecHandle(Arc<Running>);

impl ExecHandle {
    pub fn write(&self, data: &str) {
        if data.len() > MAX_STDIN_FRAME * 4 {
            return;
        }
        if let Some(stdin) = self.0.stdin.lock().unwrap().as_mut() {
            let _ = stdin.write_all(data.as_bytes());
        }
    }
    pub fn end_stdin(&self) {
        self.0.stdin.lock().unwrap().take();
    }
    pub fn abort(&self) {
        self.0.aborted.store(true, Ordering::SeqCst);
        if !self.0.finished.load(Ordering::SeqCst) {
            signal_group(self.0.pgid, libc::SIGTERM);
            let running = self.0.clone();
            std::thread::spawn(move || {
                std::thread::sleep(KILL_GRACE);
                if !running.finished.load(Ordering::SeqCst) {
                    signal_group(running.pgid, libc::SIGKILL);
                }
            });
        }
    }
    pub fn set_paused(&self, paused: bool) {
        self.0.paused.store(paused, Ordering::SeqCst);
    }
    pub fn pgid(&self) -> i32 {
        self.0.pgid
    }
    /// Whether the command has ended and said so.
    pub fn is_finished(&self) -> bool {
        self.0.finished.load(Ordering::SeqCst)
    }
}

pub struct CodingEngine {
    base: PathBuf,
    /// This boot's identity: a freeze taken by an earlier boot can never destroy here.
    pub instance_id: String,
    sessions: Mutex<HashMap<String, Arc<Mutex<SessionState>>>>,
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

fn valid_session(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
        && bytes[0] != b'-'
        && bytes[bytes.len() - 1] != b'-'
}

fn fail<T>(code: &str, message: impl Into<String>) -> Result<T, CallError> {
    Err(CallError::new(message, code))
}

impl CodingEngine {
    pub fn new(base: impl Into<PathBuf>) -> CodingEngine {
        CodingEngine {
            base: base.into(),
            instance_id: uuid::Uuid::new_v4().to_string(),
            sessions: Mutex::new(HashMap::new()),
            locks: Mutex::new(HashMap::new()),
        }
    }

    fn dir(&self, session: &str) -> Result<PathBuf, CallError> {
        if !valid_session(session) {
            return fail("EINVAL", format!("session id {session} is not a name a coding session may have"));
        }
        Ok(self.base.join(session))
    }

    fn work(&self, session: &str) -> Result<PathBuf, CallError> {
        Ok(self.dir(session)?.join("work"))
    }

    /// Runs `f` alone for this session: admission, mutation, quiesce and destroy never overlap.
    fn with_session<T>(&self, session: &str, f: impl FnOnce() -> Result<T, CallError>) -> Result<T, CallError> {
        self.dir(session)?;
        let lock = self.locks.lock().unwrap().entry(session.to_string()).or_default().clone();
        let _held = lock.lock().unwrap();
        f()
    }

    fn load(&self, session: &str) -> Result<Arc<Mutex<SessionState>>, CallError> {
        let dir = self.dir(session)?;
        if let Some(found) = self.sessions.lock().unwrap().get(session) {
            return Ok(found.clone());
        }
        let raw = match std::fs::read(dir.join("meta.json")) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return fail("session_not_found", format!("no such coding session {session}")),
            Err(e) => return Err(CallError::from_io(&e, session)),
        };
        let mut meta: Meta = serde_json::from_slice(&raw).map_err(|e| CallError::new(format!("the coding session's record is not readable: {e}"), "EIO"))?;
        // A ledger entry a dead boot never closed says something may still be running that nobody is following.
        meta.uncertain = meta.uncertain || meta.executions.iter().any(|e| e.ended_at.is_none());
        meta.ever_spawned = meta.ever_spawned || !meta.executions.is_empty();
        let state = Arc::new(Mutex::new(SessionState { meta, running: 0, writes: 0, groups: vec![] }));
        self.sessions.lock().unwrap().insert(session.to_string(), state.clone());
        Ok(state)
    }

    fn save(&self, session: &str, meta: &Meta) -> Result<(), CallError> {
        let dir = self.dir(session)?;
        let temp = dir.join(format!("meta-{}.tmp", uuid::Uuid::new_v4()));
        let io = |e: std::io::Error| CallError::from_io(&e, session);
        std::fs::write(&temp, serde_json::to_vec(meta).map_err(|e| CallError::plain(e.to_string()))?).map_err(io)?;
        std::fs::rename(&temp, dir.join("meta.json")).map_err(io)
    }

    fn check_frozen(state: &SessionState, token: Option<&str>, writable: bool) -> Result<(), CallError> {
        let Some(frozen) = &state.meta.frozen else { return Ok(()) };
        if writable || token != Some(frozen.token.as_str()) {
            return fail("session_frozen", "the coding session is frozen for verified teardown");
        }
        Ok(())
    }

    /// The session's workspace and the path inside it that `rel` names: relative, `/workspace`, or `/workspace/...`.
    fn target(&self, session: &str, rel: &str) -> Result<(Workspace, String), CallError> {
        if rel.contains('\0') {
            return fail("EINVAL", "invalid path");
        }
        let virtual_path = if rel.is_empty() || rel == "/workspace" {
            "/workspace".to_string()
        } else if rel.starts_with("/workspace/") {
            rel.to_string()
        } else if rel.starts_with('/') {
            return fail("EACCES", format!("{rel} is outside the coding workspace"));
        } else {
            format!("/workspace/{rel}")
        };
        let ws = Workspace::new(self.work(session)?).map_err(|e| CallError::from_io(&e, session))?;
        Ok((ws, virtual_path))
    }

    pub fn create(&self, session: &str) -> CallResult {
        self.with_session(session, || {
            let dir = self.dir(session)?;
            let io = |e: std::io::Error| CallError::from_io(&e, session);
            std::fs::create_dir_all(&self.base).map_err(io)?;
            for part in ["work", "home", "tmp"] {
                std::fs::create_dir_all(dir.join(part)).map_err(io)?;
            }
            if !dir.join("meta.json").exists() {
                let meta = Meta { created_at: now_ms(), frozen: None, executions: vec![], ever_spawned: false, uncertain: false };
                self.save(session, &meta)?;
                self.sessions.lock().unwrap().insert(session.to_string(), Arc::new(Mutex::new(SessionState { meta, running: 0, writes: 0, groups: vec![] })));
            }
            // Idempotent: a session that exists keeps its live state, and with it the commands it is following.
            let state = self.load(session)?;
            let created_at = state.lock().unwrap().meta.created_at;
            Ok(json!({ "sessionId": session, "createdAt": created_at }))
        })
    }

    pub fn list_sessions(&self) -> CallResult {
        std::fs::create_dir_all(&self.base).map_err(|e| CallError::from_io(&e, "sessions"))?;
        let mut names: Vec<String> = std::fs::read_dir(&self.base)
            .map_err(|e| CallError::from_io(&e, "sessions"))?
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        let mut out = Vec::new();
        for name in names.into_iter().filter(|n| valid_session(n)) {
            // A half-made session directory is not a session.
            if let Ok(meta) =
                std::fs::read(self.base.join(&name).join("meta.json")).map_err(|_| ()).and_then(|b| serde_json::from_slice::<Meta>(&b).map_err(|_| ()))
            {
                out.push(json!({ "sessionId": name, "createdAt": meta.created_at }));
            }
        }
        Ok(Value::Array(out))
    }

    fn stat_json(path: &Path) -> Result<Value, std::io::Error> {
        use std::os::unix::fs::MetadataExt;
        let meta = std::fs::symlink_metadata(path)?;
        let kind = if meta.file_type().is_symlink() {
            "symlink"
        } else if meta.is_dir() {
            "dir"
        } else {
            "file"
        };
        Ok(json!({
            "name": path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
            "type": kind,
            "size": meta.len(),
            "mode": meta.mode(),
            "mtimeMs": meta.mtime() as f64 * 1000.0 + meta.mtime_nsec() as f64 / 1e6,
        }))
    }

    fn guarded<T>(
        &self,
        session: &str,
        token: Option<&str>,
        writable: bool,
        f: impl FnOnce(&Arc<Mutex<SessionState>>) -> Result<T, CallError>,
    ) -> Result<T, CallError> {
        self.with_session(session, || {
            let state = self.load(session)?;
            Self::check_frozen(&state.lock().unwrap(), token, writable)?;
            f(&state)
        })
    }

    pub fn stat(&self, session: &str, rel: &str, token: Option<&str>) -> CallResult {
        self.guarded(session, token, false, |_| {
            let (ws, virtual_path) = self.target(session, rel)?;
            let comps = ws.resolve(&virtual_path, false)?;
            Self::stat_json(&ws.real(&comps)).map_err(|e| CallError::from_io(&e, rel))
        })
    }

    pub fn list(&self, session: &str, rel: &str, token: Option<&str>) -> CallResult {
        self.guarded(session, token, false, |_| {
            let (ws, virtual_path) = self.target(session, rel)?;
            let comps = ws.resolve(&virtual_path, true)?;
            let dir = ws.real(&comps);
            let io = |e: std::io::Error| CallError::from_io(&e, rel);
            if !std::fs::metadata(&dir).map_err(io)?.is_dir() {
                return fail("ENOTDIR", format!("{rel} is not a directory"));
            }
            let mut names: Vec<OsString> = std::fs::read_dir(&dir).map_err(io)?.filter_map(|e| e.ok()).map(|e| e.file_name()).collect();
            names.sort();
            let mut out = Vec::new();
            for name in names {
                out.push(Self::stat_json(&dir.join(name)).map_err(io)?);
            }
            Ok(Value::Array(out))
        })
    }

    pub fn read(&self, session: &str, rel: &str, offset: u64, length: u64, token: Option<&str>) -> CallResult {
        self.guarded(session, token, false, |_| {
            let (ws, virtual_path) = self.target(session, rel)?;
            let got = ws.read(&virtual_path, offset, Some(length.min(MAX_READ)))?;
            Ok(json!({ "data": got["data"] }))
        })
    }

    pub fn write(&self, session: &str, rel: &str, offset: u64, data_b64: &str, options: WriteOptions, token: Option<&str>) -> CallResult {
        let WriteOptions { truncate, mode } = options;
        self.guarded(session, token, true, |state| {
            if rel.is_empty() || rel == "/workspace" {
                return fail("EISDIR", format!("{rel} is the workspace directory"));
            }
            let (ws, virtual_path) = self.target(session, rel)?;
            let data = B64.decode(data_b64).map_err(|_| CallError::invalid("data must be base64"))?;
            state.lock().unwrap().writes += 1;
            let done = (|| {
                let comps = ws.resolve(&virtual_path, true)?;
                if let Some((_, parents)) = comps.split_last()
                    && !parents.is_empty()
                {
                    ws.mkdir(&ws.virtual_of(parents), true)?;
                }
                let io = |e: std::io::Error| CallError::from_io(&e, rel);
                let mode_bits = mode.map(|m| m & 0o777);
                let mut file = ws.open_file(&comps, libc::O_RDWR | libc::O_CREAT, mode_bits.unwrap_or(0o644)).map_err(io)?;
                if truncate {
                    file.set_len(0).map_err(io)?;
                }
                if !data.is_empty() {
                    file.seek(SeekFrom::Start(offset)).map_err(io)?;
                    file.write_all(&data).map_err(io)?;
                }
                if let Some(bits) = mode_bits {
                    use std::os::unix::fs::PermissionsExt;
                    file.set_permissions(std::fs::Permissions::from_mode(bits)).map_err(io)?;
                }
                Ok(Value::Null)
            })();
            state.lock().unwrap().writes -= 1;
            done
        })
    }

    pub fn remove(&self, session: &str, rel: &str, token: Option<&str>) -> CallResult {
        self.guarded(session, token, true, |state| {
            if rel.is_empty() || rel == "/workspace" {
                return fail("EPERM", "the workspace root itself cannot be removed");
            }
            let (ws, virtual_path) = self.target(session, rel)?;
            state.lock().unwrap().writes += 1;
            let done = ws.rm(&virtual_path, true, false);
            state.lock().unwrap().writes -= 1;
            done
        })
    }

    /// Whether anything of this user's is seen running in the session: its ledger's groups, and (where the system says) any process whose
    /// working folder is inside it. `scanned` false means the platform could not say.
    fn scan_alive(&self, session: &str, meta: &Meta) -> (usize, bool) {
        let mut alive = meta.executions.iter().filter(|e| e.pgid.is_some_and(group_alive)).count();
        let work = std::fs::canonicalize(self.work(session).unwrap_or_default()).unwrap_or_default();
        let Ok(proc) = std::fs::read_dir("/proc/self/cwd").map(|_| std::fs::read_dir("/proc")) else { return (alive, false) };
        let Ok(proc) = proc else { return (alive, false) };
        for entry in proc.filter_map(|e| e.ok()) {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.bytes().all(|b| b.is_ascii_digit()) || name.parse::<u32>().ok() == Some(std::process::id()) {
                continue;
            }
            if std::fs::read_link(entry.path().join("cwd")).is_ok_and(|cwd| cwd.starts_with(&work)) {
                alive += 1;
            }
        }
        (alive, true)
    }

    pub fn quiesce(&self, session: &str) -> CallResult {
        self.with_session(session, || {
            let state = self.load(session)?;
            let mut s = state.lock().unwrap();
            if let Some(frozen) = &s.meta.frozen {
                if frozen.instance_id == self.instance_id {
                    return Ok(json!({ "token": frozen.token, "instanceId": self.instance_id }));
                }
                return fail("session_freeze_mismatch", "the coding session was frozen by another engine instance");
            }
            if s.running > 0 || s.writes > 0 {
                return fail("session_busy", "the coding session still has running commands or writes");
            }
            let (alive, scanned) = self.scan_alive(session, &s.meta);
            if s.meta.uncertain || s.meta.ever_spawned || !scanned || alive > 0 {
                return fail(
                    "quiesce_unverifiable",
                    "this coding session cannot be proven free of running commands, so it is retained instead of being backed up and deleted",
                );
            }
            let frozen = Frozen { token: uuid::Uuid::new_v4().to_string(), instance_id: self.instance_id.clone(), at: now_ms() };
            s.meta.frozen = Some(frozen.clone());
            self.save(session, &s.meta)?;
            Ok(json!({ "token": frozen.token, "instanceId": frozen.instance_id }))
        })
    }

    pub fn unfreeze(&self, session: &str, token: &str, instance_id: Option<&str>) -> CallResult {
        self.with_session(session, || {
            let state = match self.load(session) {
                Ok(state) => state,
                Err(e) if e.code.as_deref() == Some("session_not_found") => return Ok(Value::Null),
                Err(e) => return Err(e),
            };
            let mut s = state.lock().unwrap();
            let Some(frozen) = s.meta.frozen.clone() else { return fail("session_not_frozen", "the coding session is not frozen") };
            if frozen.token != token {
                return fail("session_freeze_mismatch", "the freeze token does not match this coding session");
            }
            if instance_id.is_some_and(|id| id != frozen.instance_id) {
                return fail("session_instance_mismatch", "the coding session belongs to another engine instance");
            }
            s.meta.frozen = None;
            self.save(session, &s.meta)?;
            Ok(Value::Null)
        })
    }

    /// Removes a session. A `safe` destroy needs the freeze first and refuses anything it cannot prove idle; the plain one ends what runs in it.
    pub fn destroy(&self, session: &str, safe: bool, token: Option<&str>, instance_id: Option<&str>) -> CallResult {
        self.with_session(session, || {
            let dir = self.dir(session)?;
            if !dir.join("meta.json").exists() {
                return Ok(Value::Null);
            }
            let state = self.load(session)?;
            if safe {
                let s = state.lock().unwrap();
                let Some(frozen) = s.meta.frozen.clone() else { return fail("session_not_frozen", "a safe destroy needs a freeze first") };
                if token != Some(frozen.token.as_str()) {
                    return fail("session_freeze_mismatch", "the freeze token does not match this coding session");
                }
                if instance_id.is_some_and(|id| id != frozen.instance_id) {
                    return fail("session_instance_mismatch", "the coding session belongs to another engine instance");
                }
                if frozen.instance_id != self.instance_id {
                    return fail("session_instance_mismatch", "the coding session was frozen by another engine instance; refusing to delete it");
                }
                if s.meta.uncertain || s.meta.ever_spawned {
                    return fail("quiesce_unverifiable", "this coding session cannot be proven free of running commands; refusing to delete it");
                }
                if s.running > 0 || s.writes > 0 {
                    return fail("session_busy", "the coding session still has running commands or writes");
                }
                let (alive, scanned) = self.scan_alive(session, &s.meta);
                if !scanned || alive > 0 {
                    return fail("quiesce_unverifiable", "this coding session cannot be proven free of running commands; refusing to delete it");
                }
            } else {
                let groups = state.lock().unwrap().groups.clone();
                for pgid in &groups {
                    signal_group(*pgid, libc::SIGTERM);
                }
                let deadline = Instant::now() + Duration::from_millis(500);
                while state.lock().unwrap().running > 0 && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(20));
                }
                for pgid in state.lock().unwrap().groups.clone() {
                    signal_group(pgid, libc::SIGKILL);
                }
                let deadline = Instant::now() + Duration::from_millis(300);
                while state.lock().unwrap().running > 0 && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
            std::fs::remove_dir_all(&dir).map_err(|e| CallError::from_io(&e, session))?;
            self.sessions.lock().unwrap().remove(session);
            Ok(Value::Null)
        })
    }

    fn child_env(&self, session: &str, extra: &[(String, String)]) -> Result<Vec<(String, String)>, CallError> {
        let dir = self.dir(session)?;
        let work = self.work(session)?;
        let host_value = |value: &str| {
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
        let source: Vec<(String, String)> = std::env::vars().filter(|(k, _)| !INTERNAL_ENV.contains(&k.as_str())).collect();
        let mut env = crate::exec::child_env(&source, &[], &[], &work, cfg!(target_os = "macos"));
        env.retain(|(k, _)| k != "PIM_WORKSPACE");
        for (key, value) in extra {
            if !INTERNAL_ENV.contains(&key.as_str()) {
                env.retain(|(k, _)| k != key);
                env.push((key.clone(), host_value(value)));
            }
        }
        for (key, value) in [("HOME", dir.join("home")), ("TMPDIR", dir.join("tmp"))] {
            env.retain(|(k, _)| k != key);
            env.push((key.to_string(), value.to_string_lossy().into_owned()));
        }
        let path = env.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.clone());
        let home = std::env::var_os("HOME").map(PathBuf::from);
        env.retain(|(k, _)| k != "PATH");
        env.push(("PATH".into(), augmented_path(path.as_deref(), home.as_deref())));
        Ok(env)
    }

    /// Admits and starts one command, then streams it until its one exit. `on_event` hears `{"type":"stdout"|"stderr","data"}` frames and
    /// finally `{"type":"exit","code","signal"?,"timedOut"?}`.
    pub fn open_exec(self: &Arc<Self>, input: ExecInput, on_event: Arc<dyn Fn(Value) + Send + Sync>) -> Result<ExecHandle, CallError> {
        if !valid_session(&input.session_id) {
            return fail("EINVAL", format!("session id {} is not a name a coding session may have", input.session_id));
        }
        if input.cmd.is_empty() || input.cmd[0].is_empty() || input.cmd.iter().any(|c| c.contains('\0')) {
            return fail("EINVAL", "cmd must be a non-empty argv");
        }
        if input.stdin.as_ref().is_some_and(|s| s.len() > MAX_STDIN_FRAME) {
            return fail("EINVAL", "stdin must arrive in frames, not in the exec request");
        }
        let session = input.session_id.clone();
        let (running, mut child, state) = self.with_session(&session, || {
            let state = self.load(&session)?;
            Self::check_frozen(&state.lock().unwrap(), input.quiesce_token.as_deref(), false)?;
            let (ws, virtual_path) = self.target(&session, input.cwd.as_deref().unwrap_or(""))?;
            let cwd = ws.real(&ws.resolve(&virtual_path, true)?);
            if !std::fs::metadata(&cwd).map_err(|e| CallError::from_io(&e, &virtual_path))?.is_dir() {
                return fail("ENOTDIR", "cwd is not a directory");
            }
            let work = self.work(&session)?;
            let argv: Vec<String> = input
                .cmd
                .iter()
                .map(|a| {
                    if a == CREDENTIAL_HELPER_COMMAND {
                        format!("!node '{}'", work.join(".config/pim/git/helper.mjs").to_string_lossy().replace('\'', "'\\''"))
                    } else if a == "/workspace" {
                        work.to_string_lossy().into_owned()
                    } else if let Some(rest) = a.strip_prefix("/workspace/") {
                        format!("{}/{rest}", work.display())
                    } else {
                        a.clone()
                    }
                })
                .collect();
            let mut command = Command::new(&argv[0]);
            command
                .args(&argv[1..])
                .current_dir(&cwd)
                .env_clear()
                .envs(self.child_env(&session, &input.env)?)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            command.process_group(0);
            let mut child = match command.spawn() {
                Ok(child) => child,
                Err(e) => {
                    // The command could not start: it is reported as the command's own failure, as a shell would.
                    on_event(json!({ "type": "stderr", "data": format!("failed to start {}: {e}\n", input.cmd[0]) }));
                    on_event(
                        json!({ "type": "exit", "code": Value::Null, "signal": if e.kind() == std::io::ErrorKind::NotFound { "ENOENT" } else { "SIGKILL" } }),
                    );
                    return Err(CallError::new(format!("failed to start {}: {e}", input.cmd[0]), "SPAWN"));
                }
            };
            let pgid = child.id() as i32;
            let running = Arc::new(Running {
                stdin: Mutex::new(child.stdin.take()),
                pgid,
                paused: AtomicBool::new(false),
                finished: AtomicBool::new(false),
                aborted: AtomicBool::new(false),
                queue: Mutex::new(vec![]),
                queue_bytes: Mutex::new(0),
            });
            {
                let mut s = state.lock().unwrap();
                s.running += 1;
                s.groups.push(pgid);
                s.meta.ever_spawned = true;
                let keep = s.meta.executions.len().saturating_sub(63);
                s.meta.executions.drain(..keep);
                s.meta.executions.push(Ledger { pid: Some(child.id()), pgid: Some(pgid), started_at: now_ms(), ended_at: None });
                self.save(&session, &s.meta)?;
            }
            Ok((running, child, state))
        })?;

        if let Some(text) = &input.stdin
            && let Some(mut stdin) = running.stdin.lock().unwrap().take()
        {
            let _ = stdin.write_all(text.as_bytes());
        }
        let timed_out = Arc::new(AtomicBool::new(false));
        let mut readers = Vec::new();
        for (kind, stream) in [
            ("stdout", child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>)),
            ("stderr", child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>)),
        ] {
            let Some(mut stream) = stream else { continue };
            let (running, emit) = (running.clone(), on_event.clone());
            readers.push(std::thread::spawn(move || {
                let mut buffer = vec![0u8; 16 * 1024];
                let mut carry: Vec<u8> = Vec::new();
                loop {
                    let n = match stream.read(&mut buffer) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    carry.extend_from_slice(&buffer[..n]);
                    let valid = match std::str::from_utf8(&carry) {
                        Ok(_) => carry.len(),
                        Err(e) => e.valid_up_to(),
                    };
                    let text = String::from_utf8_lossy(&carry[..valid]).into_owned();
                    carry.drain(..valid);
                    for piece in frames(&text) {
                        let frame = json!({ "type": kind, "data": piece });
                        let mut queue = running.queue.lock().unwrap();
                        if running.paused.load(Ordering::SeqCst) || !queue.is_empty() {
                            *running.queue_bytes.lock().unwrap() += piece.len();
                            queue.push(frame);
                            if *running.queue_bytes.lock().unwrap() > MAX_PENDING_BYTES {
                                signal_group(running.pgid, libc::SIGTERM);
                            }
                        } else {
                            drop(queue);
                            emit(frame);
                        }
                    }
                }
                if !carry.is_empty() {
                    emit(json!({ "type": kind, "data": String::from_utf8_lossy(&carry) }));
                }
            }));
        }

        // The timeout, and a paused stream's release, are watched by one thread until the command is over.
        {
            let (running, emit, timed_out) = (running.clone(), on_event.clone(), timed_out.clone());
            let timeout = input.timeout;
            std::thread::spawn(move || {
                let started = Instant::now();
                let mut killed_at: Option<Instant> = None;
                while !running.finished.load(Ordering::SeqCst) {
                    if !running.paused.load(Ordering::SeqCst) {
                        let queued: Vec<Value> = std::mem::take(&mut *running.queue.lock().unwrap());
                        if !queued.is_empty() {
                            *running.queue_bytes.lock().unwrap() = 0;
                            queued.into_iter().for_each(&*emit);
                        }
                    }
                    if killed_at.is_none() && started.elapsed() >= timeout {
                        timed_out.store(true, Ordering::SeqCst);
                        signal_group(running.pgid, libc::SIGTERM);
                        killed_at = Some(Instant::now());
                    }
                    if killed_at.is_some_and(|at| at.elapsed() >= KILL_GRACE) {
                        signal_group(running.pgid, libc::SIGKILL);
                        killed_at = Some(Instant::now() + Duration::from_secs(3600));
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
            });
        }

        // The one exit: after the process is reaped and its output is all read.
        {
            let (running, emit, timed_out, engine) = (running.clone(), on_event.clone(), timed_out.clone(), self.clone());
            std::thread::spawn(move || {
                let status = child_wait(&mut child);
                // What the command left running in its group ends with it.
                if group_alive(running.pgid) {
                    signal_group(running.pgid, libc::SIGKILL);
                }
                for reader in readers {
                    let _ = reader.join();
                }
                running.finished.store(true, Ordering::SeqCst);
                for frame in std::mem::take(&mut *running.queue.lock().unwrap()) {
                    emit(frame);
                }
                {
                    let mut s = state.lock().unwrap();
                    s.running = s.running.saturating_sub(1);
                    s.groups.retain(|g| *g != running.pgid);
                    // A command that ran under a freeze spends it: whatever it started cannot be proven gone.
                    if let Some(entry) = s.meta.executions.iter_mut().rev().find(|e| e.pgid == Some(running.pgid)) {
                        entry.ended_at = Some(now_ms());
                    }
                    if s.meta.frozen.is_some() {
                        s.meta.frozen = None;
                        s.meta.uncertain = true;
                    }
                    let meta = s.meta.clone();
                    drop(s);
                    if engine.dir(&session).is_ok_and(|d| d.join("meta.json").exists()) {
                        let _ = engine.save(&session, &meta);
                    }
                }
                let mut exit = json!({ "type": "exit", "code": status.and_then(|s| s.code()) });
                if let Some(signal) = status.and_then(|s| s.signal()) {
                    exit["signal"] = json!(signal_name(signal));
                }
                if timed_out.load(Ordering::SeqCst) {
                    exit["timedOut"] = json!(true);
                }
                emit(exit);
            });
        }
        Ok(ExecHandle(running))
    }
}

fn child_wait(child: &mut Child) -> Option<std::process::ExitStatus> {
    child.wait().ok()
}

/// Splits text into frames of at most `FRAME_CHARS` characters.
fn frames(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    chars.chunks(FRAME_CHARS).map(|c| c.iter().collect()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn engine() -> (tempfile::TempDir, Arc<CodingEngine>) {
        let dir = tempfile::tempdir().unwrap();
        let engine = Arc::new(CodingEngine::new(dir.path().join("coding")));
        (dir, engine)
    }

    fn run(engine: &Arc<CodingEngine>, session: &str, cmd: &[&str]) -> (Vec<Value>, ExecHandle) {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let mut input = ExecInput::from_args(&json!({ "sessionId": session, "cmd": cmd })).unwrap();
        input.timeout = Duration::from_secs(20);
        let handle = engine.open_exec(input, Arc::new(move |event| drop(tx.lock().unwrap().send(event)))).unwrap();
        let mut events = Vec::new();
        loop {
            let event = rx.recv_timeout(Duration::from_secs(20)).expect("an exit event");
            let done = event["type"] == "exit";
            events.push(event);
            if done {
                break;
            }
        }
        (events, handle)
    }

    #[test]
    fn session_ids_are_names_not_paths() {
        for ok in ["a", "abc-123", "0"] {
            assert!(valid_session(ok), "{ok}");
        }
        for bad in ["", "-a", "a-", "A", "a/b", "../x", "a b", &"x".repeat(64)] {
            assert!(!valid_session(bad), "{bad}");
        }
    }

    #[test]
    fn a_session_has_files_that_cannot_leave_it() {
        let (dir, engine) = engine();
        let made = engine.create("s1").unwrap();
        assert_eq!(made["sessionId"], "s1");
        assert_eq!(engine.create("s1").unwrap()["createdAt"], made["createdAt"], "creating again is a no-op");
        engine.write("s1", "src/a.txt", 0, &B64.encode("hello world"), WriteOptions { truncate: false, mode: None }, None).unwrap();
        engine.write("s1", "/workspace/src/a.txt", 6, &B64.encode("there"), WriteOptions { truncate: false, mode: None }, None).unwrap();
        let read = engine.read("s1", "src/a.txt", 0, 100, None).unwrap();
        assert_eq!(B64.decode(read["data"].as_str().unwrap()).unwrap(), b"hello there");
        engine.write("s1", "src/a.txt", 0, &B64.encode("x"), WriteOptions { truncate: true, mode: Some(0o600) }, None).unwrap();
        let stat = engine.stat("s1", "src/a.txt", None).unwrap();
        assert_eq!((stat["type"].clone(), stat["size"].clone()), (json!("file"), json!(1)));
        assert_eq!(stat["mode"].as_u64().unwrap() & 0o777, 0o600);
        let list = engine.list("s1", "src", None).unwrap();
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert_eq!(engine.list("s1", "", None).unwrap()[0]["type"], "dir");
        for outside in ["/etc/passwd", "../other/work/x", "/workspace/../../meta.json"] {
            let err = engine.read("s1", outside, 0, 10, None).unwrap_err();
            assert_eq!(err.code.as_deref(), Some("EACCES"), "{outside}: {err}");
        }
        // A link out is refused, and the real file beside the session is untouched.
        std::fs::write(dir.path().join("secret"), "s").unwrap();
        std::os::unix::fs::symlink(dir.path().join("secret"), dir.path().join("coding/s1/work/link")).unwrap();
        assert_eq!(engine.read("s1", "link", 0, 10, None).unwrap_err().code.as_deref(), Some("EACCES"));
        assert_eq!(
            engine.write("s1", "link", 0, &B64.encode("pwn"), WriteOptions { truncate: true, mode: None }, None).unwrap_err().code.as_deref(),
            Some("EACCES")
        );
        assert_eq!(std::fs::read_to_string(dir.path().join("secret")).unwrap(), "s");
        assert_eq!(engine.write("s1", "", 0, "", WriteOptions { truncate: false, mode: None }, None).unwrap_err().code.as_deref(), Some("EISDIR"));
        assert_eq!(engine.remove("s1", "", None).unwrap_err().code.as_deref(), Some("EPERM"));
        engine.remove("s1", "src", None).unwrap();
        assert_eq!(engine.stat("s1", "src", None).unwrap_err().code.as_deref(), Some("ENOENT"));
        assert_eq!(engine.read("nope", "a", 0, 1, None).unwrap_err().code.as_deref(), Some("session_not_found"));
        assert_eq!(engine.list_sessions().unwrap(), json!([{ "sessionId": "s1", "createdAt": made["createdAt"] }]));
    }

    #[test]
    fn a_command_streams_its_output_and_one_exit_in_the_sessions_home() {
        let (_dir, engine) = engine();
        engine.create("s1").unwrap();
        engine.write("s1", "marker.txt", 0, &B64.encode("m"), WriteOptions { truncate: false, mode: None }, None).unwrap();
        let (events, _) = run(&engine, "s1", &["/bin/sh", "-c", "echo out; echo err >&2; pwd; echo \"$HOME\"; echo \"token=[$PIM_COMPUTER_TOKEN]\""]);
        let text = |kind: &str| events.iter().filter(|e| e["type"] == kind).map(|e| e["data"].as_str().unwrap()).collect::<String>();
        let out = text("stdout");
        assert!(out.starts_with("out\n"), "{out}");
        assert!(out.contains("coding/s1/work\n"), "it runs in the session's work folder: {out}");
        assert!(out.contains("coding/s1/home\n"), "HOME is the session's: {out}");
        assert!(out.ends_with("token=[]\n"), "the credential's variable is not passed: {out}");
        assert_eq!(text("stderr"), "err\n");
        let exits: Vec<_> = events.iter().filter(|e| e["type"] == "exit").collect();
        assert_eq!(exits.len(), 1);
        assert_eq!(exits[0]["code"], 0);
        assert_eq!(events.last().unwrap()["type"], "exit", "the exit is last");
        let (listed, _) = run(&engine, "s1", &["/bin/ls", "/workspace/marker.txt"]);
        let out: String = listed.iter().filter(|e| e["type"] == "stdout").map(|e| e["data"].as_str().unwrap()).collect();
        assert!(out.trim_end().ends_with("coding/s1/work/marker.txt"), "/workspace in argv maps to the session: {out}");
    }

    #[test]
    fn a_failing_or_signalled_command_says_how() {
        let (_dir, engine) = engine();
        engine.create("s1").unwrap();
        let (events, _) = run(&engine, "s1", &["/bin/sh", "-c", "exit 7"]);
        assert_eq!(events.last().unwrap()["code"], 7);
        let (events, _) = run(&engine, "s1", &["/bin/sh", "-c", "kill -9 $$"]);
        let exit = events.last().unwrap();
        assert_eq!((exit["code"].clone(), exit["signal"].clone()), (Value::Null, json!("SIGKILL")));
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let missing = ExecInput::from_args(&json!({ "sessionId": "s1", "cmd": ["/no/such/program"] })).unwrap();
        let err = engine.open_exec(missing, Arc::new(move |e| drop(tx.lock().unwrap().send(e)))).err().unwrap();
        assert_eq!(err.code.as_deref(), Some("SPAWN"));
        assert_eq!(rx.recv().unwrap()["type"], "stderr");
        assert_eq!(rx.recv().unwrap()["signal"], "ENOENT");
    }

    #[test]
    fn abort_kills_the_commands_group_and_a_timeout_says_so() {
        let (dir, engine) = engine();
        engine.create("s1").unwrap();
        let marker = dir.path().join("pid");
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let script = format!("sleep 30 & echo $! > {}; wait", marker.display());
        let input = ExecInput::from_args(&json!({ "sessionId": "s1", "cmd": ["/bin/sh", "-c", script] })).unwrap();
        let handle = engine.open_exec(input, Arc::new(move |e| drop(tx.lock().unwrap().send(e)))).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !marker.exists() {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
        handle.abort();
        let exit = loop {
            let e = rx.recv_timeout(Duration::from_secs(10)).unwrap();
            if e["type"] == "exit" {
                break e;
            }
        };
        assert_eq!(exit["signal"], "SIGTERM");
        let child: i32 = std::fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
        assert!(crate::testutil::process_gone(child), "the backgrounded child died with its group");

        let mut input = ExecInput::from_args(&json!({ "sessionId": "s1", "cmd": ["/bin/sleep", "30"] })).unwrap();
        input.timeout = Duration::from_millis(200);
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        engine.open_exec(input, Arc::new(move |e| drop(tx.lock().unwrap().send(e)))).unwrap();
        let exit = loop {
            let e = rx.recv_timeout(Duration::from_secs(10)).unwrap();
            if e["type"] == "exit" {
                break e;
            }
        };
        assert_eq!(exit["timedOut"], true);
    }

    #[test]
    fn stdin_arrives_in_frames_and_ends() {
        let (_dir, engine) = engine();
        engine.create("s1").unwrap();
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let input = ExecInput::from_args(&json!({ "sessionId": "s1", "cmd": ["/bin/cat"] })).unwrap();
        let handle = engine.open_exec(input, Arc::new(move |e| drop(tx.lock().unwrap().send(e)))).unwrap();
        handle.write("hello ");
        handle.write("héllo\n");
        handle.end_stdin();
        let mut out = String::new();
        loop {
            let e = rx.recv_timeout(Duration::from_secs(10)).unwrap();
            if e["type"] == "exit" {
                assert_eq!(e["code"], 0);
                break;
            }
            out.push_str(e["data"].as_str().unwrap());
        }
        assert_eq!(out, "hello héllo\n");
        let big = ExecInput::from_args(&json!({ "sessionId": "s1", "cmd": ["/bin/cat"], "stdin": "x".repeat(MAX_STDIN_FRAME + 1) })).unwrap();
        assert_eq!(engine.open_exec(big, Arc::new(|_| {})).err().unwrap().code.as_deref(), Some("EINVAL"));
    }

    #[test]
    fn a_session_nothing_ran_in_can_be_frozen_and_destroyed_safely_and_one_that_ran_cannot() {
        let (_dir, engine) = engine();
        engine.create("clean").unwrap();
        let frozen = engine.quiesce("clean").unwrap();
        let token = frozen["token"].as_str().unwrap().to_string();
        assert_eq!(engine.quiesce("clean").unwrap()["token"], frozen["token"], "freezing again gives the same freeze");
        // While frozen: writes are refused, reads need the token.
        assert_eq!(
            engine.write("clean", "a", 0, "", WriteOptions { truncate: false, mode: None }, Some(&token)).unwrap_err().code.as_deref(),
            Some("session_frozen")
        );
        assert_eq!(engine.read("clean", "a", 0, 1, None).unwrap_err().code.as_deref(), Some("session_frozen"));
        assert_eq!(engine.read("clean", "a", 0, 1, Some("wrong")).unwrap_err().code.as_deref(), Some("session_frozen"));
        assert_eq!(engine.destroy("clean", true, Some("wrong"), None).unwrap_err().code.as_deref(), Some("session_freeze_mismatch"));
        assert_eq!(engine.destroy("clean", true, Some(&token), Some("another-boot")).unwrap_err().code.as_deref(), Some("session_instance_mismatch"));
        engine.destroy("clean", true, Some(&token), Some(&engine.instance_id)).unwrap();
        assert_eq!(engine.list_sessions().unwrap(), json!([]));
        engine.destroy("clean", true, None, None).unwrap();

        engine.create("used").unwrap();
        run(&engine, "used", &["/bin/true"]);
        assert_eq!(engine.quiesce("used").unwrap_err().code.as_deref(), Some("quiesce_unverifiable"));
        assert_eq!(engine.destroy("used", true, None, None).unwrap_err().code.as_deref(), Some("session_not_frozen"));
        engine.destroy("used", false, None, None).unwrap();
        assert_eq!(engine.read("used", "a", 0, 1, None).unwrap_err().code.as_deref(), Some("session_not_found"));
    }

    #[test]
    fn unfreezing_needs_the_token_and_a_command_under_a_freeze_spends_it() {
        let (_dir, engine) = engine();
        engine.create("s").unwrap();
        let frozen = engine.quiesce("s").unwrap();
        let token = frozen["token"].as_str().unwrap().to_string();
        assert_eq!(engine.unfreeze("s", "wrong", None).unwrap_err().code.as_deref(), Some("session_freeze_mismatch"));
        let mut input = ExecInput::from_args(&json!({ "sessionId": "s", "cmd": ["/bin/true"] })).unwrap();
        assert_eq!(
            engine
                .open_exec(ExecInput::from_args(&json!({ "sessionId": "s", "cmd": ["/bin/true"] })).unwrap(), Arc::new(|_| {}))
                .err()
                .unwrap()
                .code
                .as_deref(),
            Some("session_frozen")
        );
        input.quiesce_token = Some(token.clone());
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        engine.open_exec(input, Arc::new(move |e| drop(tx.lock().unwrap().send(e)))).unwrap();
        while rx.recv_timeout(Duration::from_secs(10)).unwrap()["type"] != "exit" {}
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(engine.unfreeze("s", &token, None).unwrap_err().code.as_deref(), Some("session_not_frozen"), "the command spent the freeze");
        assert_eq!(engine.quiesce("s").unwrap_err().code.as_deref(), Some("quiesce_unverifiable"));
        engine.unfreeze("gone", "t", None).unwrap();
    }

    #[test]
    fn a_session_restarted_with_an_unclosed_command_is_uncertain() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("coding");
        let first = CodingEngine::new(&base);
        first.create("s").unwrap();
        let mut meta: Meta = serde_json::from_slice(&std::fs::read(base.join("s/meta.json")).unwrap()).unwrap();
        meta.executions.push(Ledger { pid: Some(1), pgid: None, started_at: 1, ended_at: None });
        std::fs::write(base.join("s/meta.json"), serde_json::to_vec(&meta).unwrap()).unwrap();
        let second = CodingEngine::new(&base);
        assert_eq!(second.quiesce("s").unwrap_err().code.as_deref(), Some("quiesce_unverifiable"));
        // A freeze from another boot is not this one's to act on.
        second.create("t").unwrap();
        let frozen = second.quiesce("t").unwrap();
        let third = CodingEngine::new(&base);
        assert_eq!(third.quiesce("t").unwrap_err().code.as_deref(), Some("session_freeze_mismatch"));
        assert_eq!(third.destroy("t", true, frozen["token"].as_str(), None).unwrap_err().code.as_deref(), Some("session_instance_mismatch"));
        third.unfreeze("t", frozen["token"].as_str().unwrap(), None).unwrap();
        assert!(base.join("t").exists());
    }

    #[test]
    fn the_credential_helper_argument_is_quoted_for_the_shell_git_runs_it_in() {
        let (dir, engine) = engine();
        engine.create("s").unwrap();
        let (events, _) = run(&engine, "s", &["/bin/sh", "-c", "printf '%s' \"$1\"", "sh", CREDENTIAL_HELPER_COMMAND]);
        let out: String = events.iter().filter(|e| e["type"] == "stdout").map(|e| e["data"].as_str().unwrap()).collect();
        assert_eq!(out, format!("!node '{}/coding/s/work/.config/pim/git/helper.mjs'", dir.path().display()));
    }
}
