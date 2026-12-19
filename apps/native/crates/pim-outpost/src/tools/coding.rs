//! Coding workspaces on this computer: the Outpost side of `coding_ws_*`. A session is a folder the coding harness owns
//! (`work/` is its `/workspace`, with a `home/` and a `tmp/` beside it), files in it are read and written by relative
//! path with no link allowed to lead out, and commands run in it as the person's own user with the session's own HOME.
//!
//! Teardown is safe by construction: a session is *frozen* before it is deleted for good, and a freeze is only granted
//! when nothing ever ran in the session (or provably nothing runs now). A command that ran under a freeze spends it.
//! Every command is a task of the control plane, so Stop ends its process group and no other process.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::control::{CancelToken, Capability, Control, TaskGuard, group_alive, kill_group, now_ms};
use crate::error::{CallError, CallResult, from_io};
use crate::shellenv;
use crate::tools::exec::signal_name;

const KILL_GRACE: Duration = Duration::from_millis(300);
const MAX_STDIN_FRAME: usize = 64 * 1024;
const MAX_PENDING_BYTES: usize = 4 * 1024 * 1024;
const FRAME_CHARS: usize = 32 * 1024;
const MAX_READ: usize = 1024 * 1024;
const CREDENTIAL_HELPER_COMMAND: &str = "!node /workspace/.config/pim/git/helper.mjs";

fn fail(code: &str, message: impl Into<String>) -> CallError {
    CallError::new(message, code)
}

fn valid_session_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
        && bytes[0] != b'-'
        && bytes[bytes.len() - 1] != b'-'
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Frozen {
    token: String,
    instance_id: String,
    at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Execution {
    pid: Option<i32>,
    pgid: Option<i32>,
    started_at: u64,
    ended_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Meta {
    created_at: u64,
    frozen: Option<Frozen>,
    executions: Vec<Execution>,
    ever_spawned: bool,
    uncertain: bool,
}

struct Session {
    meta: Meta,
    /// Commands that are running now, by id.
    execs: usize,
    writes: usize,
}

/// The events of a streamed command, as `ws_exec` frames carry them.
pub type OnEvent = Arc<dyn Fn(Value) + Send + Sync>;

pub struct ExecInput {
    pub session_id: String,
    pub cmd: Vec<String>,
    pub timeout_ms: u64,
    pub cwd: Option<String>,
    pub env: BTreeMap<String, String>,
    pub stdin: Option<String>,
    pub quiesce_token: Option<String>,
}

impl ExecInput {
    pub fn from_json(args: &Value) -> CallResult<ExecInput> {
        let cmd: Vec<String> =
            args.get("cmd").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default();
        if cmd.is_empty() {
            return Err(fail("EINVAL", "cmd must be a non-empty argv"));
        }
        Ok(ExecInput {
            session_id: args.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string(),
            cmd,
            timeout_ms: args.get("timeoutMs").and_then(Value::as_u64).unwrap_or(120_000),
            cwd: args.get("cwd").and_then(Value::as_str).map(str::to_string),
            env: args
                .get("env")
                .and_then(Value::as_object)
                .map(|o| o.iter().filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string()))).collect())
                .unwrap_or_default(),
            stdin: args.get("stdin").and_then(Value::as_str).map(str::to_string),
            quiesce_token: args.get("quiesceToken").and_then(Value::as_str).map(str::to_string),
        })
    }
}

/// The live side of a streamed command: input, backpressure, and ending it.
pub struct ExecHandle {
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    paused: Arc<AtomicBool>,
    abort: CancelToken,
    pgid: i32,
}

impl ExecHandle {
    pub fn write(&self, data: &str) {
        if let Some(stdin) = self.stdin.lock().unwrap().as_mut() {
            let _ = stdin.write_all(data.as_bytes());
        }
    }
    pub fn end_stdin(&self) {
        self.stdin.lock().unwrap().take();
    }
    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::SeqCst);
    }
    pub fn abort(&self) {
        self.abort.cancel();
        kill_group(self.pgid, libc::SIGTERM);
        let pgid = self.pgid;
        std::thread::spawn(move || {
            std::thread::sleep(KILL_GRACE);
            kill_group(pgid, libc::SIGKILL);
        });
    }
}

/// How a write to a session's file is made.
#[derive(Debug, Clone, Copy, Default)]
pub struct WriteOptions<'a> {
    pub truncate: bool,
    pub mode: Option<u32>,
    pub token: Option<&'a str>,
}

pub struct CodingEngine {
    pub instance_id: String,
    base: PathBuf,
    sessions: Mutex<HashMap<String, Arc<Mutex<Session>>>>,
    control: Control,
}

impl CodingEngine {
    pub fn new(base: &Path, control: Control) -> CodingEngine {
        CodingEngine { instance_id: uuid::Uuid::new_v4().to_string(), base: base.to_path_buf(), sessions: Mutex::new(HashMap::new()), control }
    }

    fn dir(&self, id: &str) -> CallResult<PathBuf> {
        if !valid_session_id(id) {
            return Err(fail("EINVAL", format!("session id {id} is not a name a coding session may have")));
        }
        Ok(self.base.join(id))
    }

    fn work(&self, id: &str) -> CallResult<PathBuf> {
        Ok(self.dir(id)?.join("work"))
    }

    fn save(&self, id: &str, meta: &Meta) -> CallResult<()> {
        let dir = self.dir(id)?;
        let temp = dir.join(format!("meta-{}.tmp", uuid::Uuid::new_v4()));
        std::fs::write(&temp, serde_json::to_vec(meta).unwrap()).map_err(|e| from_io(&e, "write", "meta.json"))?;
        std::fs::rename(&temp, dir.join("meta.json")).map_err(|e| from_io(&e, "rename", "meta.json"))
    }

    /// The session, loaded from its meta once; an execution that never ended in the file marks it uncertain.
    fn load(&self, id: &str) -> CallResult<Arc<Mutex<Session>>> {
        let dir = self.dir(id)?;
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(session) = sessions.get(id) {
            return Ok(session.clone());
        }
        let text = std::fs::read(dir.join("meta.json")).map_err(|_| fail("session_not_found", format!("no such coding session {id}")))?;
        let mut meta: Meta = serde_json::from_slice(&text).unwrap_or_default();
        if meta.created_at == 0 {
            meta.created_at = now_ms();
        }
        meta.ever_spawned = meta.ever_spawned || !meta.executions.is_empty();
        meta.uncertain = meta.uncertain || meta.executions.iter().any(|e| e.ended_at.is_none());
        let session = Arc::new(Mutex::new(Session { meta, execs: 0, writes: 0 }));
        sessions.insert(id.to_string(), session.clone());
        Ok(session)
    }

    fn check_frozen(session: &Session, token: Option<&str>, writable: bool) -> CallResult<()> {
        let Some(frozen) = &session.meta.frozen else { return Ok(()) };
        if writable || token != Some(frozen.token.as_str()) {
            return Err(fail("session_frozen", "the coding session is frozen for verified teardown"));
        }
        Ok(())
    }

    pub fn create(&self, id: &str) -> CallResult {
        let dir = self.dir(id)?;
        for sub in ["work", "home", "tmp"] {
            std::fs::create_dir_all(dir.join(sub)).map_err(|e| from_io(&e, "mkdir", id))?;
        }
        if !dir.join("meta.json").exists() {
            let meta = Meta { created_at: now_ms(), ..Default::default() };
            self.save(id, &meta)?;
            self.sessions.lock().unwrap().insert(id.to_string(), Arc::new(Mutex::new(Session { meta, execs: 0, writes: 0 })));
        }
        let session = self.load(id)?;
        let created = session.lock().unwrap().meta.created_at;
        Ok(json!({ "sessionId": id, "createdAt": created }))
    }

    pub fn list_sessions(&self) -> CallResult {
        std::fs::create_dir_all(&self.base).map_err(|e| from_io(&e, "mkdir", "coding"))?;
        let _ = std::fs::set_permissions(&self.base, std::fs::Permissions::from_mode(0o700));
        let mut names: Vec<String> = std::fs::read_dir(&self.base)
            .map_err(|e| from_io(&e, "scandir", "coding"))?
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        let mut out = Vec::new();
        for name in names.into_iter().filter(|n| valid_session_id(n)) {
            if let Some(meta) =
                std::fs::read(self.base.join(&name).join("meta.json")).ok().and_then(|b| serde_json::from_slice::<Meta>(&b).ok()).filter(|m| m.created_at > 0)
            {
                out.push(json!({ "sessionId": name, "createdAt": meta.created_at }));
            }
        }
        Ok(Value::Array(out))
    }

    /// The real path a relative path names, refusing anything that leaves the session through a link.
    fn resolve(&self, id: &str, rel: &str, follow_final: bool) -> CallResult<PathBuf> {
        if rel.contains('\0') {
            return Err(fail("EINVAL", "invalid path"));
        }
        let trimmed = if rel == "/workspace" {
            ""
        } else if let Some(rest) = rel.strip_prefix("/workspace/") {
            rest
        } else if rel.starts_with('/') {
            return Err(fail("EACCES", format!("{rel} is outside the coding workspace")));
        } else {
            rel
        };
        let work = self.work(id)?;
        let mut candidate = work.clone();
        for part in trimmed.split('/').filter(|p| !p.is_empty() && *p != ".") {
            if part == ".." {
                if candidate == work {
                    return Err(fail("EACCES", format!("{rel} is outside the coding workspace")));
                }
                candidate.pop();
            } else {
                candidate.push(part);
            }
        }
        let work_real = std::fs::canonicalize(&work).unwrap_or_else(|_| work.clone());
        if candidate == work {
            return Ok(candidate);
        }
        let mut existing = candidate.clone();
        loop {
            let probe = if follow_final || existing != candidate { existing.clone() } else { existing.parent().unwrap_or(&existing).to_path_buf() };
            match std::fs::canonicalize(&probe) {
                Ok(real) => {
                    if real != work_real && !real.starts_with(&work_real) {
                        return Err(fail("EACCES", format!("{rel} escapes the coding workspace through a symlink")));
                    }
                    return Ok(candidate);
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => match existing.parent() {
                    Some(parent) if parent != existing => existing = parent.to_path_buf(),
                    _ => return Ok(candidate),
                },
                Err(e) => return Err(from_io(&e, "realpath", rel)),
            }
        }
    }

    fn stat_of(path: &Path) -> CallResult {
        let link = std::fs::symlink_metadata(path).map_err(|e| from_io(&e, "lstat", &path.to_string_lossy()))?;
        let kind = if link.file_type().is_symlink() {
            "symlink"
        } else if link.is_dir() {
            "dir"
        } else {
            "file"
        };
        Ok(
            json!({ "name": path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), "type": kind, "size": link.len(), "mode": link.mode(), "mtimeMs": link.mtime() as f64 * 1000.0 + link.mtime_nsec() as f64 / 1e6 }),
        )
    }

    pub fn stat(&self, id: &str, rel: &str, token: Option<&str>) -> CallResult {
        let session = self.load(id)?;
        let guard = session.lock().unwrap();
        Self::check_frozen(&guard, token, false)?;
        Self::stat_of(&self.resolve(id, rel, false)?)
    }

    pub fn list(&self, id: &str, rel: &str, token: Option<&str>) -> CallResult {
        let session = self.load(id)?;
        let guard = session.lock().unwrap();
        Self::check_frozen(&guard, token, false)?;
        let dir = self.resolve(id, rel, true)?;
        if !std::fs::metadata(&dir).map_err(|e| from_io(&e, "stat", rel))?.is_dir() {
            return Err(fail("ENOTDIR", format!("{rel} is not a directory")));
        }
        let mut names: Vec<String> = std::fs::read_dir(&dir)
            .map_err(|e| from_io(&e, "scandir", rel))?
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        Ok(Value::Array(names.iter().map(|n| Self::stat_of(&dir.join(n))).collect::<CallResult<Vec<_>>>()?))
    }

    pub fn read(&self, id: &str, rel: &str, offset: u64, length: u64, token: Option<&str>) -> CallResult {
        let session = self.load(id)?;
        let guard = session.lock().unwrap();
        Self::check_frozen(&guard, token, false)?;
        let file = self.resolve(id, rel, true)?;
        let mut handle = std::fs::File::open(&file).map_err(|e| from_io(&e, "open", rel))?;
        if !handle.metadata().map_err(|e| from_io(&e, "fstat", rel))?.is_file() {
            return Err(fail("EISDIR", format!("{rel} is not a file")));
        }
        let want = (length as usize).min(MAX_READ);
        let mut buffer = vec![0u8; want];
        let mut got = 0;
        if want > 0 {
            std::io::Seek::seek(&mut handle, std::io::SeekFrom::Start(offset)).map_err(|e| from_io(&e, "read", rel))?;
            while got < want {
                match handle.read(&mut buffer[got..]) {
                    Ok(0) => break,
                    Ok(n) => got += n,
                    Err(e) => return Err(from_io(&e, "read", rel)),
                }
            }
        }
        buffer.truncate(got);
        Ok(json!({ "data": B64.encode(&buffer) }))
    }

    pub fn write(&self, id: &str, rel: &str, offset: u64, data_b64: &str, options: WriteOptions<'_>) -> CallResult {
        let WriteOptions { truncate, mode, token } = options;
        let session = self.load(id)?;
        let mut guard = session.lock().unwrap();
        Self::check_frozen(&guard, token, true)?;
        if rel.is_empty() || rel == "/workspace" {
            return Err(fail("EISDIR", format!("{rel} is the workspace directory")));
        }
        guard.writes += 1;
        let result = (|| -> CallResult {
            let file = self.resolve(id, rel, true)?;
            let data = B64.decode(data_b64).map_err(|_| fail("EINVAL", "data must be base64"))?;
            if let Some(parent) = file.parent() {
                std::fs::create_dir_all(parent).map_err(|e| from_io(&e, "mkdir", rel))?;
            }
            let mode = mode.map(|m| m & 0o777);
            let mut handle = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&file)
                .or_else(|e| {
                    if e.kind() == std::io::ErrorKind::NotFound {
                        std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(mode.unwrap_or(0o644)).open(&file)
                    } else {
                        Err(e)
                    }
                })
                .map_err(|e| from_io(&e, "open", rel))?;
            if truncate {
                handle.set_len(0).map_err(|e| from_io(&e, "truncate", rel))?;
            }
            if !data.is_empty() {
                std::io::Seek::seek(&mut handle, std::io::SeekFrom::Start(offset)).map_err(|e| from_io(&e, "write", rel))?;
                handle.write_all(&data).map_err(|e| from_io(&e, "write", rel))?;
            }
            if let Some(mode) = mode {
                handle.set_permissions(std::fs::Permissions::from_mode(mode)).map_err(|e| from_io(&e, "chmod", rel))?;
            }
            Ok(Value::Null)
        })();
        guard.writes -= 1;
        result
    }

    pub fn remove(&self, id: &str, rel: &str, token: Option<&str>) -> CallResult {
        let session = self.load(id)?;
        let mut guard = session.lock().unwrap();
        Self::check_frozen(&guard, token, true)?;
        if rel.is_empty() || rel == "/workspace" {
            return Err(fail("EPERM", "the workspace root itself cannot be removed"));
        }
        guard.writes += 1;
        let result = (|| -> CallResult {
            let file = self.resolve(id, rel, false)?;
            let meta = std::fs::symlink_metadata(&file).map_err(|e| from_io(&e, "lstat", rel))?;
            if meta.is_dir() { std::fs::remove_dir_all(&file) } else { std::fs::remove_file(&file) }.map_err(|e| from_io(&e, "rm", rel))?;
            Ok(Value::Null)
        })();
        guard.writes -= 1;
        result
    }

    /// Commands the ledger and a look at the processes can still see in the session; `scanned` is false when this
    /// platform cannot say what has its working folder in the session.
    fn scan_alive(&self, id: &str, meta: &Meta) -> (usize, bool) {
        let mut alive = meta.executions.iter().filter(|e| e.pgid.is_some_and(group_alive) || e.pid.is_some_and(pid_alive)).count();
        let work = self.work(id).ok().and_then(|w| std::fs::canonicalize(&w).ok());
        let Some(work) = work else { return (alive, false) };
        let Some(cwds) = process_cwds() else { return (alive, false) };
        alive += cwds.iter().filter(|(pid, cwd)| *pid != std::process::id() && cwd.starts_with(&work)).count();
        (alive, true)
    }

    pub fn quiesce(&self, id: &str) -> CallResult {
        let session = self.load(id)?;
        let mut guard = session.lock().unwrap();
        if let Some(frozen) = &guard.meta.frozen {
            if frozen.instance_id == self.instance_id {
                return Ok(json!({ "token": frozen.token, "instanceId": self.instance_id }));
            }
            return Err(fail("session_freeze_mismatch", "the coding session was frozen by another engine instance"));
        }
        if guard.execs > 0 || guard.writes > 0 {
            return Err(fail("session_busy", "the coding session still has running commands or writes"));
        }
        let (alive, scanned) = self.scan_alive(id, &guard.meta);
        if guard.meta.uncertain || guard.meta.ever_spawned || !scanned || alive > 0 {
            return Err(fail(
                "quiesce_unverifiable",
                "this coding session cannot be proven free of running commands, so it is retained instead of being backed up and deleted",
            ));
        }
        let frozen = Frozen { token: uuid::Uuid::new_v4().to_string(), instance_id: self.instance_id.clone(), at: now_ms() };
        guard.meta.frozen = Some(frozen.clone());
        self.save(id, &guard.meta)?;
        Ok(json!({ "token": frozen.token, "instanceId": frozen.instance_id }))
    }

    pub fn unfreeze(&self, id: &str, token: &str, instance_id: Option<&str>) -> CallResult {
        let session = match self.load(id) {
            Ok(session) => session,
            Err(e) if e.code.as_deref() == Some("session_not_found") => return Ok(Value::Null),
            Err(e) => return Err(e),
        };
        let mut guard = session.lock().unwrap();
        let Some(frozen) = guard.meta.frozen.clone() else { return Err(fail("session_not_frozen", "the coding session is not frozen")) };
        if frozen.token != token {
            return Err(fail("session_freeze_mismatch", "the freeze token does not match this coding session"));
        }
        if instance_id.is_some_and(|i| i != frozen.instance_id) {
            return Err(fail("session_instance_mismatch", "the coding session belongs to another engine instance"));
        }
        guard.meta.frozen = None;
        self.save(id, &guard.meta)?;
        Ok(Value::Null)
    }

    pub fn destroy(&self, id: &str, force: bool, safe: bool, token: Option<&str>, instance_id: Option<&str>) -> CallResult {
        let dir = self.dir(id)?;
        if !dir.join("meta.json").exists() {
            return Ok(Value::Null);
        }
        let session = self.load(id)?;
        if safe {
            let guard = session.lock().unwrap();
            let Some(frozen) = guard.meta.frozen.clone() else { return Err(fail("session_not_frozen", "a safe destroy needs a freeze first")) };
            if token != Some(frozen.token.as_str()) {
                return Err(fail("session_freeze_mismatch", "the freeze token does not match this coding session"));
            }
            if instance_id.is_some_and(|i| i != frozen.instance_id) || frozen.instance_id != self.instance_id {
                return Err(fail("session_instance_mismatch", "the coding session belongs to another engine instance; refusing to delete it"));
            }
            if guard.meta.uncertain || guard.meta.ever_spawned {
                return Err(fail("quiesce_unverifiable", "this coding session cannot be proven free of running commands; refusing to delete it"));
            }
            if guard.execs > 0 || guard.writes > 0 {
                return Err(fail("session_busy", "the coding session still has running commands or writes"));
            }
            let (alive, scanned) = self.scan_alive(id, &guard.meta);
            if !scanned || alive > 0 {
                return Err(fail("quiesce_unverifiable", "this coding session cannot be proven free of running commands; refusing to delete it"));
            }
        } else {
            let groups: Vec<i32> = session.lock().unwrap().meta.executions.iter().filter(|e| e.ended_at.is_none()).filter_map(|e| e.pgid).collect();
            for group in &groups {
                kill_group(*group, libc::SIGTERM);
            }
            let began = std::time::Instant::now();
            while session.lock().unwrap().execs > 0 && began.elapsed() < Duration::from_millis(500) {
                std::thread::sleep(Duration::from_millis(20));
            }
            for group in &groups {
                kill_group(*group, libc::SIGKILL);
            }
            let began = std::time::Instant::now();
            while session.lock().unwrap().execs > 0 && began.elapsed() < Duration::from_millis(300) {
                std::thread::sleep(Duration::from_millis(20));
            }
            let _ = force;
        }
        std::fs::remove_dir_all(&dir).map_err(|e| from_io(&e, "rm", id))?;
        self.sessions.lock().unwrap().remove(id);
        Ok(Value::Null)
    }

    fn child_env(&self, id: &str, extra: &BTreeMap<String, String>) -> CallResult<BTreeMap<String, String>> {
        let dir = self.dir(id)?;
        let work = self.work(id)?.to_string_lossy().into_owned();
        let host_value = |value: &str| -> String {
            value
                .split(':')
                .map(|part| {
                    if part == "/workspace" {
                        work.clone()
                    } else if let Some(rest) = part.strip_prefix("/workspace/") {
                        format!("{work}/{rest}")
                    } else {
                        part.to_string()
                    }
                })
                .collect::<Vec<_>>()
                .join(":")
        };
        let mut env = shellenv::child_env(&shellenv::process_env(), &self.work(id)?, &BTreeMap::new(), &["PIM_WORKSPACE".to_string()]);
        for (key, value) in extra {
            if !shellenv::INTERNAL_ENV_KEYS.contains(&key.as_str()) {
                env.insert(key.clone(), host_value(value));
            }
        }
        env.insert("HOME".into(), dir.join("home").to_string_lossy().into_owned());
        env.insert("TMPDIR".into(), dir.join("tmp").to_string_lossy().into_owned());
        Ok(env)
    }

    /// Admits and starts one command, then streams it until its one exit. The command is a task of the control plane
    /// for as long as it runs.
    pub fn open_exec(self: &Arc<CodingEngine>, input: ExecInput, on_event: OnEvent) -> CallResult<ExecHandle> {
        let id = input.session_id.clone();
        self.dir(&id)?;
        if input.cmd.is_empty() || input.cmd[0].is_empty() || input.cmd.iter().any(|c| c.contains('\0')) {
            return Err(fail("EINVAL", "cmd must be a non-empty argv"));
        }
        if input.stdin.as_ref().is_some_and(|s| s.len() > MAX_STDIN_FRAME) {
            return Err(fail("EINVAL", "stdin must arrive in frames, not in the exec request"));
        }
        let session = self.load(&id)?;
        let task = self.control.begin_task(Capability::Exec, &crate::redact::sanitize_summary(&format!("coding: {}", input.cmd.join(" ")), 88), None);
        let (mut command, frozen_token, execution_index) = {
            let mut guard = session.lock().unwrap();
            Self::check_frozen(&guard, input.quiesce_token.as_deref(), false)?;
            let cwd = self.resolve(&id, input.cwd.as_deref().unwrap_or(""), true)?;
            if !std::fs::metadata(&cwd).map(|m| m.is_dir()).unwrap_or(false) {
                return Err(fail("ENOTDIR", "cwd is not a directory"));
            }
            let work = self.work(&id)?.to_string_lossy().into_owned();
            let argv: Vec<String> = input
                .cmd
                .iter()
                .map(|a| {
                    if a == CREDENTIAL_HELPER_COMMAND {
                        format!("!node {}", shell_quote(&format!("{work}/.config/pim/git/helper.mjs")))
                    } else if a == "/workspace" {
                        work.clone()
                    } else if let Some(rest) = a.strip_prefix("/workspace/") {
                        format!("{work}/{rest}")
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
                .envs(self.child_env(&id, &input.env)?)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            command.process_group(0);
            let frozen_token = (guard.meta.frozen.is_some()).then(|| input.quiesce_token.clone()).flatten();
            guard.execs += 1;
            guard.meta.ever_spawned = true;
            let started_at = now_ms();
            guard.meta.executions.push(Execution { pid: None, pgid: None, started_at, ended_at: None });
            let keep = guard.meta.executions.len().saturating_sub(64);
            guard.meta.executions.drain(..keep);
            (command, frozen_token, guard.meta.executions.len() - 1)
        };
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(e) => {
                {
                    let mut guard = session.lock().unwrap();
                    guard.execs -= 1;
                    if let Some(entry) = guard.meta.executions.get_mut(execution_index) {
                        entry.ended_at = Some(now_ms());
                    }
                }
                on_event(json!({ "type": "stderr", "data": format!("failed to start {}: {e}\n", input.cmd[0]) }));
                let signal = if e.kind() == std::io::ErrorKind::NotFound { "ENOENT" } else { "SIGKILL" };
                on_event(json!({ "type": "exit", "code": null, "signal": signal }));
                return Ok(ExecHandle { stdin: Arc::new(Mutex::new(None)), paused: Arc::new(AtomicBool::new(false)), abort: CancelToken::new(), pgid: 0 });
            }
        };
        let pgid = child.id() as i32;
        task.attach_pgid(pgid);
        {
            let mut guard = session.lock().unwrap();
            if let Some(entry) = guard.meta.executions.get_mut(execution_index) {
                entry.pid = Some(pgid);
                entry.pgid = Some(pgid);
            }
            let _ = self.save(&id, &guard.meta);
        }
        let stdin = Arc::new(Mutex::new(child.stdin.take()));
        if let Some(text) = &input.stdin {
            if let Some(handle) = stdin.lock().unwrap().as_mut() {
                let _ = handle.write_all(text.as_bytes());
            }
            stdin.lock().unwrap().take();
        }
        let paused = Arc::new(AtomicBool::new(false));
        let abort = CancelToken::new();
        let pending: Arc<Mutex<(VecDeque<Value>, usize)>> = Arc::new(Mutex::new((VecDeque::new(), 0)));
        let timed_out = Arc::new(AtomicBool::new(false));

        let emit = {
            let (paused, pending, on_event) = (paused.clone(), pending.clone(), on_event.clone());
            Arc::new(move |kind: &'static str, text: String| {
                let mut rest = text.as_str();
                while !rest.is_empty() {
                    let mut cut = rest.len().min(FRAME_CHARS);
                    while !rest.is_char_boundary(cut) {
                        cut -= 1;
                    }
                    let (piece, tail) = rest.split_at(cut);
                    rest = tail;
                    let event = json!({ "type": kind, "data": piece });
                    let mut held = pending.lock().unwrap();
                    if paused.load(Ordering::SeqCst) || !held.0.is_empty() {
                        held.1 += piece.len();
                        held.0.push_back(event);
                        if held.1 > MAX_PENDING_BYTES {
                            kill_group(pgid, libc::SIGTERM);
                        }
                    } else {
                        drop(held);
                        on_event(event);
                    }
                }
            })
        };
        let readers: Vec<_> = [
            (child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>), "stdout"),
            (child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>), "stderr"),
        ]
        .into_iter()
        .filter_map(|(stream, kind)| {
            let mut stream = stream?;
            let emit = emit.clone();
            Some(std::thread::spawn(move || {
                let mut carry: Vec<u8> = Vec::new();
                let mut buffer = [0u8; 16 * 1024];
                loop {
                    match stream.read(&mut buffer) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            carry.extend_from_slice(&buffer[..n]);
                            // a character split across reads is shown whole
                            let valid = match std::str::from_utf8(&carry) {
                                Ok(_) => carry.len(),
                                Err(e) if e.error_len().is_none() => e.valid_up_to(),
                                Err(_) => carry.len(),
                            };
                            let text = String::from_utf8_lossy(&carry[..valid]).into_owned();
                            carry.drain(..valid);
                            if !text.is_empty() {
                                emit(kind, text);
                            }
                        }
                    }
                }
                if !carry.is_empty() {
                    emit(kind, String::from_utf8_lossy(&carry).into_owned());
                }
            }))
        })
        .collect();

        let timeout = Duration::from_millis(input.timeout_ms.max(1));
        let engine = self.clone();
        let (supervised_abort, supervised_paused, supervised_pending, supervised_timeout, on_event2) =
            (task.cancel.clone(), paused.clone(), pending.clone(), timed_out.clone(), on_event.clone());
        let handle_abort = abort.clone();
        std::thread::spawn(move || {
            let _task: TaskGuard = task;
            let started = std::time::Instant::now();
            let mut term_at: Option<std::time::Instant> = None;
            let status = loop {
                if let Ok(Some(status)) = child.try_wait() {
                    break status;
                }
                if started.elapsed() >= timeout && !supervised_timeout.swap(true, Ordering::SeqCst) {
                    kill_group(pgid, libc::SIGTERM);
                    term_at = Some(std::time::Instant::now());
                }
                if (supervised_abort.is_cancelled() || handle_abort.is_cancelled()) && term_at.is_none() {
                    kill_group(pgid, libc::SIGTERM);
                    term_at = Some(std::time::Instant::now());
                }
                if term_at.is_some_and(|at| at.elapsed() >= KILL_GRACE) {
                    kill_group(pgid, libc::SIGKILL);
                }
                // held output is let go as soon as the stream is no longer paused
                if !supervised_paused.load(Ordering::SeqCst) {
                    let mut held = supervised_pending.lock().unwrap();
                    while let Some(event) = held.0.pop_front() {
                        on_event2(event);
                    }
                    held.1 = 0;
                }
                std::thread::sleep(Duration::from_millis(5));
            };
            // the shell is gone; what it started in its group goes with it
            kill_group(pgid, libc::SIGKILL);
            for reader in readers {
                let _ = reader.join();
            }
            {
                let mut held = supervised_pending.lock().unwrap();
                while let Some(event) = held.0.pop_front() {
                    on_event2(event);
                }
            }
            {
                let mut guard = session.lock().unwrap();
                guard.execs = guard.execs.saturating_sub(1);
                if let Some(entry) = guard.meta.executions.get_mut(execution_index) {
                    entry.ended_at = Some(now_ms());
                }
                // A command that ran under a freeze spends it: what it started cannot be proven gone.
                if let (Some(token), Some(frozen)) = (&frozen_token, &guard.meta.frozen)
                    && &frozen.token == token
                {
                    guard.meta.frozen = None;
                    guard.meta.uncertain = true;
                }
                let _ = engine.save(&id, &guard.meta);
            }
            let mut exit = json!({ "type": "exit", "code": status.code(), "signal": status.signal().map(signal_name) });
            if supervised_timeout.load(Ordering::SeqCst) {
                exit["timedOut"] = json!(true);
            }
            if exit["signal"].is_null() {
                exit.as_object_mut().unwrap().remove("signal");
            }
            on_event(exit);
        });
        Ok(ExecHandle { stdin, paused, abort, pgid })
    }
}

/// The working folder of every process this user can see, or `None` when this platform cannot say: `/proc` where there is
/// one (Linux), else `lsof` (macOS has no `/proc`).
fn process_cwds() -> Option<Vec<(u32, PathBuf)>> {
    if let Ok(proc) = std::fs::read_dir("/proc") {
        return Some(
            proc.filter_map(|e| e.ok())
                .filter_map(|entry| {
                    let pid = entry.file_name().to_str()?.parse::<u32>().ok()?;
                    Some((pid, std::fs::read_link(entry.path().join("cwd")).ok()?))
                })
                .collect(),
        );
    }
    cwds_from_lsof()
}

fn cwds_from_lsof() -> Option<Vec<(u32, PathBuf)>> {
    // a GUI app's PATH may not have /usr/sbin, where macOS keeps lsof
    let program = ["/usr/sbin/lsof", "/usr/bin/lsof"].into_iter().find(|p| Path::new(p).is_file()).unwrap_or("lsof");
    let output = Command::new(program).args(["-w", "-a", "-d", "cwd", "-Fpn"]).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    // lsof exits 1 when it could not look at some process (another user's), which is not a failure of what it did see
    if !matches!(output.status.code(), Some(0 | 1)) {
        return None;
    }
    Some(parse_lsof_cwds(&String::from_utf8_lossy(&output.stdout)))
}

/// `-Fpn` output: a `p<pid>` line, then the `n<path>` line of that process's working folder.
fn parse_lsof_cwds(text: &str) -> Vec<(u32, PathBuf)> {
    let mut pid = None;
    let mut out = Vec::new();
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix('p') {
            pid = rest.parse::<u32>().ok();
        } else if let (Some(path), Some(pid)) = (line.strip_prefix('n'), pid) {
            out.push((pid, PathBuf::from(path)));
        }
    }
    out
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn pid_alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    pid > 1 && unsafe { libc::kill(pid, 0) } == 0
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;

    use super::*;
    use crate::control::ControlOptions;

    fn engine() -> (tempfile::TempDir, Arc<CodingEngine>, Control) {
        let dir = tempfile::tempdir().unwrap();
        let control = Control::new(ControlOptions::new("o"));
        let engine = Arc::new(CodingEngine::new(&dir.path().join("coding"), control.clone()));
        (dir, engine, control)
    }

    fn code<T>(r: CallResult<T>) -> String {
        r.err().expect("an error").code.unwrap_or_default()
    }

    fn run(engine: &Arc<CodingEngine>, args: Value) -> (Vec<Value>, ExecHandle) {
        let (tx, rx) = mpsc::channel();
        let handle = engine
            .open_exec(
                ExecInput::from_json(&args).unwrap(),
                Arc::new(move |e| {
                    let _ = tx.send(e);
                }),
            )
            .unwrap();
        let mut events = Vec::new();
        loop {
            let event = rx.recv_timeout(Duration::from_secs(20)).expect("an exit event");
            let done = event["type"] == "exit";
            events.push(event);
            if done {
                return (events, handle);
            }
        }
    }

    fn output(events: &[Value], kind: &str) -> String {
        events.iter().filter(|e| e["type"] == kind).map(|e| e["data"].as_str().unwrap()).collect()
    }

    #[test]
    fn lsofs_output_is_read_as_each_processs_working_folder() {
        let text = "p101\nn/Users/ada/pim\np202\nn/private/var/folders/x/coding/s1/work/sub dir\nxjunk\npjunk\nn/ignored\n";
        assert_eq!(parse_lsof_cwds(text), [(101, PathBuf::from("/Users/ada/pim")), (202, PathBuf::from("/private/var/folders/x/coding/s1/work/sub dir"))]);
        assert!(parse_lsof_cwds("").is_empty());
    }

    /// The path macOS takes, which has no /proc, run here where lsof is installed: it sees a command in a session.
    #[test]
    fn lsof_sees_a_process_working_in_a_folder_and_a_quiet_folder_has_none() {
        if !Path::new("/usr/bin/lsof").is_file() && !Path::new("/usr/sbin/lsof").is_file() {
            eprintln!("no lsof on this machine: skipped");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let folder = std::fs::canonicalize(dir.path()).unwrap();
        let mut child = Command::new("sleep").arg("30").current_dir(&folder).spawn().unwrap();
        let seen = cwds_from_lsof().expect("lsof answered");
        assert!(seen.iter().any(|(pid, cwd)| *pid == child.id() && cwd.starts_with(&folder)), "lsof did not report the process in {folder:?}");
        let _ = child.kill();
        let _ = child.wait();
        let quiet = tempfile::tempdir().unwrap();
        assert!(!cwds_from_lsof().unwrap().iter().any(|(_, cwd)| cwd.starts_with(std::fs::canonicalize(quiet.path()).unwrap())));
    }

    #[test]
    fn session_ids_are_dns_labels() {
        for ok in ["a", "s1", "abc-def", &"a".repeat(63)] {
            assert!(valid_session_id(ok), "{ok}");
        }
        for bad in ["", "-a", "a-", "A", "a_b", "a/b", "..", &"a".repeat(64)] {
            assert!(!valid_session_id(bad), "{bad}");
        }
    }

    #[test]
    fn a_session_holds_files_by_relative_path_and_lists_them() {
        let (_d, e, _c) = engine();
        let made = e.create("s1").unwrap();
        assert_eq!(made["sessionId"], "s1");
        assert_eq!(e.create("s1").unwrap()["createdAt"], made["createdAt"], "creating again is a no-op");
        e.write("s1", "src/a.txt", 0, &B64.encode("hello"), WriteOptions { mode: Some(0o640), ..Default::default() }).unwrap();
        e.write("s1", "/workspace/src/a.txt", 5, &B64.encode(" world"), WriteOptions::default()).unwrap();
        let read = e.read("s1", "src/a.txt", 0, 100, None).unwrap();
        assert_eq!(B64.decode(read["data"].as_str().unwrap()).unwrap(), b"hello world");
        assert_eq!(std::fs::metadata(e.work("s1").unwrap().join("src/a.txt")).unwrap().permissions().mode() & 0o777, 0o640);
        e.write("s1", "src/a.txt", 0, &B64.encode("x"), WriteOptions { truncate: true, ..Default::default() }).unwrap();
        assert_eq!(B64.decode(e.read("s1", "src/a.txt", 0, 100, None).unwrap()["data"].as_str().unwrap()).unwrap(), b"x");
        let listing = e.list("s1", "src", None).unwrap();
        assert_eq!((listing[0]["name"].as_str(), listing[0]["type"].as_str(), listing[0]["size"].as_u64()), (Some("a.txt"), Some("file"), Some(1)));
        assert_eq!(e.stat("s1", "", None).unwrap()["type"], "dir");
        e.remove("s1", "src", None).unwrap();
        assert_eq!(code(e.stat("s1", "src", None)), "ENOENT");
        assert_eq!(e.list_sessions().unwrap(), json!([{ "sessionId": "s1", "createdAt": made["createdAt"] }]));
        assert_eq!(code(e.stat("nope", "", None)), "session_not_found");
    }

    #[test]
    fn nothing_leads_out_of_the_session() {
        let (d, e, _c) = engine();
        e.create("s1").unwrap();
        std::fs::write(d.path().join("secret"), "s").unwrap();
        std::os::unix::fs::symlink(d.path(), e.work("s1").unwrap().join("out")).unwrap();
        for rel in ["../x", "a/../../x", "/etc/passwd", "out/secret", "out/new"] {
            assert_eq!(code(e.read("s1", rel, 0, 10, None)), "EACCES", "{rel}");
        }
        assert_eq!(code(e.write("s1", "out/new", 0, "", WriteOptions::default())), "EACCES");
        assert!(!d.path().join("new").exists());
        assert_eq!(code(e.remove("s1", "", None)), "EPERM");
        assert_eq!(code(e.write("s1", "", 0, "", WriteOptions::default())), "EISDIR");
        // the link itself is the session's to remove, and its target is left alone
        e.remove("s1", "out", None).unwrap();
        assert!(d.path().join("secret").exists());
        assert_eq!(code(e.create("../evil")), "EINVAL");
    }

    #[test]
    fn a_command_streams_its_output_and_exit_in_the_sessions_home() {
        let (_d, e, control) = engine();
        e.create("s1").unwrap();
        e.write("s1", "hello.txt", 0, &B64.encode("hi"), WriteOptions::default()).unwrap();
        let (events, _) = run(
            &e,
            json!({ "sessionId": "s1", "cmd": ["sh", "-c", "cat hello.txt; echo err >&2; echo $HOME; echo $ROOT_VAR; pwd; exit 4"], "env": { "ROOT_VAR": "/workspace/sub:/usr/bin" } }),
        );
        let out = output(&events, "stdout");
        let home = e.dir("s1").unwrap().join("home");
        let work = e.work("s1").unwrap();
        assert!(out.starts_with("hi"), "{out}");
        assert!(out.contains(home.to_str().unwrap()), "{out}");
        assert!(out.contains(&format!("{}/sub:/usr/bin", work.display())), "an env value naming /workspace names the real folder: {out}");
        assert!(out.trim_end().ends_with(work.file_name().unwrap().to_str().unwrap()));
        assert_eq!(output(&events, "stderr"), "err\n");
        let exit = events.last().unwrap();
        assert_eq!((exit["code"].as_i64(), exit.get("signal")), (Some(4), None));
        assert!(control.active_tasks().is_empty(), "the command's task ends with it");
    }

    #[test]
    fn stdin_frames_reach_the_command_and_a_missing_program_is_an_exit_not_a_failure() {
        let (_d, e, _c) = engine();
        e.create("s1").unwrap();
        let (events, _) = run(&e, json!({ "sessionId": "s1", "cmd": ["cat"], "stdin": "from the request" }));
        assert_eq!(output(&events, "stdout"), "from the request");
        let (tx, rx) = mpsc::channel();
        let handle = e
            .open_exec(
                ExecInput::from_json(&json!({ "sessionId": "s1", "cmd": ["sh", "-c", "read a; echo got:$a"] })).unwrap(),
                Arc::new(move |ev| drop(tx.send(ev))),
            )
            .unwrap();
        handle.write("line\n");
        let mut got = String::new();
        while let Ok(ev) = rx.recv_timeout(Duration::from_secs(10)) {
            if ev["type"] == "stdout" {
                got.push_str(ev["data"].as_str().unwrap());
            }
            if ev["type"] == "exit" {
                break;
            }
        }
        assert_eq!(got, "got:line\n");
        let (events, _) = run(&e, json!({ "sessionId": "s1", "cmd": ["definitely-not-a-program-xyz"] }));
        assert!(output(&events, "stderr").contains("failed to start"));
        assert_eq!(events.last().unwrap()["signal"], "ENOENT");
        assert_eq!(code(e.open_exec(ExecInput::from_json(&json!({ "sessionId": "s1", "cmd": [""] })).unwrap(), Arc::new(|_| {}))), "EINVAL");
    }

    #[test]
    fn a_timeout_ends_the_command_and_its_children_and_says_so() {
        let (_d, e, _c) = engine();
        e.create("s1").unwrap();
        let (events, _) = run(&e, json!({ "sessionId": "s1", "cmd": ["sh", "-c", "sleep 60 & wait"], "timeoutMs": 200 }));
        let exit = events.last().unwrap();
        assert_eq!(exit["timedOut"], true);
        assert!(exit["code"].is_null() && exit["signal"].is_string(), "{exit}");
    }

    #[test]
    fn stop_ends_a_running_command_through_the_control_plane() {
        let (_d, e, control) = engine();
        e.create("s1").unwrap();
        let (tx, rx) = mpsc::channel();
        e.open_exec(ExecInput::from_json(&json!({ "sessionId": "s1", "cmd": ["sleep", "60"] })).unwrap(), Arc::new(move |ev| drop(tx.send(ev)))).unwrap();
        assert_eq!(control.active_tasks().len(), 1);
        assert_eq!(control.active_tasks()[0].capability, Capability::Exec);
        control.stop_current_tasks(Duration::from_millis(100));
        let exit = rx.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(exit["type"], "exit");
        assert!(exit["signal"].is_string());
    }

    #[test]
    fn aborting_a_stream_ends_its_process_group() {
        let (_d, e, _c) = engine();
        e.create("s1").unwrap();
        let (tx, rx) = mpsc::channel();
        let handle = e
            .open_exec(
                ExecInput::from_json(&json!({ "sessionId": "s1", "cmd": ["sh", "-c", "sleep 60 & wait"] })).unwrap(),
                Arc::new(move |ev| drop(tx.send(ev))),
            )
            .unwrap();
        handle.abort();
        assert_eq!(rx.recv_timeout(Duration::from_secs(10)).unwrap()["type"], "exit");
    }

    #[test]
    fn a_quiet_session_can_be_frozen_and_deleted_safely_and_one_that_ran_a_command_cannot() {
        let (_d, e, _c) = engine();
        e.create("quiet").unwrap();
        let frozen = e.quiesce("quiet").unwrap();
        let token = frozen["token"].as_str().unwrap();
        assert_eq!(e.quiesce("quiet").unwrap()["token"], frozen["token"], "freezing twice gives the same freeze");
        assert_eq!(
            code(e.write("quiet", "a", 0, "", WriteOptions { token: Some(token), ..Default::default() })),
            "session_frozen",
            "a frozen session takes no writes"
        );
        assert_eq!(code(e.read("quiet", "a", 0, 1, None)), "session_frozen");
        assert_eq!(code(e.read("quiet", "a", 0, 1, Some(token))), "ENOENT", "the holder of the freeze may read");
        assert_eq!(code(e.unfreeze("quiet", "wrong", None)), "session_freeze_mismatch");
        e.unfreeze("quiet", token, None).unwrap();
        assert_eq!(code(e.unfreeze("quiet", token, None)), "session_not_frozen");
        let again = e.quiesce("quiet").unwrap();
        assert_eq!(code(e.destroy("quiet", false, true, Some("wrong"), None)), "session_freeze_mismatch");
        e.destroy("quiet", false, true, again["token"].as_str(), again["instanceId"].as_str()).unwrap();
        assert!(!e.dir("quiet").unwrap().exists());
        e.destroy("quiet", false, true, None, None).unwrap();

        e.create("busy").unwrap();
        run(&e, json!({ "sessionId": "busy", "cmd": ["true"] }));
        assert_eq!(code(e.quiesce("busy")), "quiesce_unverifiable", "something ran here, so nothing proves it is quiet");
        e.destroy("busy", true, false, None, None).unwrap();
        assert!(!e.dir("busy").unwrap().exists());
    }

    #[test]
    fn a_freeze_from_another_boot_cannot_delete() {
        let (d, e, control) = engine();
        e.create("s1").unwrap();
        let frozen = e.quiesce("s1").unwrap();
        let next = Arc::new(CodingEngine::new(&d.path().join("coding"), control));
        assert_ne!(next.instance_id, e.instance_id);
        assert_eq!(code(next.quiesce("s1")), "session_freeze_mismatch");
        assert_eq!(code(next.destroy("s1", false, true, frozen["token"].as_str(), None)), "session_instance_mismatch");
        assert!(next.dir("s1").unwrap().exists());
    }

    #[test]
    fn a_command_that_runs_under_a_freeze_spends_it() {
        let (_d, e, _c) = engine();
        e.create("s1").unwrap();
        let frozen = e.quiesce("s1").unwrap();
        let token = frozen["token"].as_str().unwrap();
        assert_eq!(code(e.open_exec(ExecInput::from_json(&json!({ "sessionId": "s1", "cmd": ["true"] })).unwrap(), Arc::new(|_| {}))), "session_frozen");
        run(&e, json!({ "sessionId": "s1", "cmd": ["true"], "quiesceToken": token }));
        assert_eq!(code(e.destroy("s1", false, true, Some(token), None)), "session_not_frozen");
        assert_eq!(code(e.quiesce("s1")), "quiesce_unverifiable");
    }

    #[test]
    fn the_credential_helper_argument_is_named_by_the_real_folder() {
        let (_d, e, _c) = engine();
        e.create("s1").unwrap();
        let (events, _) = run(&e, json!({ "sessionId": "s1", "cmd": ["echo", "!node /workspace/.config/pim/git/helper.mjs", "/workspace/a"] }));
        let out = output(&events, "stdout");
        let work = e.work("s1").unwrap().display().to_string();
        assert_eq!(out.trim_end(), format!("!node '{work}/.config/pim/git/helper.mjs' {work}/a"));
    }

    #[test]
    fn a_session_made_before_a_restart_with_an_unfinished_command_is_uncertain() {
        let (d, e, control) = engine();
        e.create("s1").unwrap();
        let dir = e.dir("s1").unwrap();
        let mut meta: Meta = serde_json::from_slice(&std::fs::read(dir.join("meta.json")).unwrap()).unwrap();
        meta.executions.push(Execution { pid: Some(999_999), pgid: Some(999_999), started_at: 1, ended_at: None });
        std::fs::write(dir.join("meta.json"), serde_json::to_vec(&meta).unwrap()).unwrap();
        let next = Arc::new(CodingEngine::new(&d.path().join("coding"), control));
        assert_eq!(code(next.quiesce("s1")), "quiesce_unverifiable");
    }
}
