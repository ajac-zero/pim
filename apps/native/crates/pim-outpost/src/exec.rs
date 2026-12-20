//! Running a command for the space: a POSIX login shell with a `PATH` a GUI app would otherwise lack, in a process group of its own,
//! bounded in time and output, and cancellable. Stop signals that group and nothing else.
//!
//! The group is signalled only while its leader is unreaped (`Child::try_wait` has not yet said it ended): until then the
//! leader's pid, and with it the group id, cannot belong to anyone else. After it is reaped, nothing signals the group again.

use std::collections::BTreeMap;
use std::io::Read;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::control::{CancelToken, Control, OsKind, TaskHandle};
use crate::env;

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);
pub const DEFAULT_MAX_BYTES: usize = 64_000;
const KILL_GRACE: Duration = Duration::from_millis(300);
/// How long output still in the pipes is waited for after the leader exits: a background child that holds a pipe open must not hold the call.
const DRAIN: Duration = Duration::from_millis(250);

/// Signals every process of a group. Returns whether it reached one.
pub fn signal_group(pgid: i32, signal: i32) -> bool {
    pgid > 1 && unsafe { libc::killpg(pgid, signal) } == 0
}

/// Hears output as it comes.
pub type OutputSink = Arc<dyn Fn(&str) + Send + Sync>;

pub struct ExecOptions {
    pub command: String,
    pub cwd: PathBuf,
    /// `$PIM_WORKSPACE`: the folder `/workspace` stands for.
    pub root: PathBuf,
    pub timeout: Duration,
    pub max_bytes: usize,
    pub env: BTreeMap<String, String>,
    pub unset: Vec<String>,
    /// Run as a login shell (`-l`), so the user's profile sets up their tools. On by default.
    pub login: bool,
    /// Text put before the command, such as a control prelude.
    pub prelude: String,
    pub kill_grace: Duration,
    pub cancel: CancelToken,
    /// Hears the output as it comes, stdout and stderr together.
    pub on_output: Option<OutputSink>,
    /// The host environment children inherit from; the running process's own when `None`.
    pub source_env: Option<BTreeMap<String, String>>,
    pub os: OsKind,
}

impl ExecOptions {
    pub fn new(command: impl Into<String>, cwd: impl Into<PathBuf>, root: impl Into<PathBuf>) -> ExecOptions {
        ExecOptions {
            command: command.into(),
            cwd: cwd.into(),
            root: root.into(),
            timeout: DEFAULT_TIMEOUT,
            max_bytes: DEFAULT_MAX_BYTES,
            env: BTreeMap::new(),
            unset: Vec::new(),
            login: true,
            prelude: String::new(),
            kill_grace: KILL_GRACE,
            cancel: CancelToken::new(),
            on_output: None,
            source_env: None,
            os: OsKind::current(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecResult {
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    /// Output past `max_bytes` was cut from the middle.
    pub truncated: bool,
}

/// The first and last half of what a stream printed, with the middle cut when there was more than fits.
struct Bounded {
    half: usize,
    head: Vec<u8>,
    tail: std::collections::VecDeque<u8>,
    dropped: bool,
}

impl Bounded {
    fn new(max: usize) -> Bounded {
        Bounded { half: (max / 2).max(1), head: Vec::new(), tail: Default::default(), dropped: false }
    }

    fn add(&mut self, mut chunk: &[u8]) {
        if self.head.len() < self.half {
            let room = self.half - self.head.len();
            let take = room.min(chunk.len());
            self.head.extend_from_slice(&chunk[..take]);
            chunk = &chunk[take..];
        }
        self.tail.extend(chunk);
        while self.tail.len() > self.half {
            self.tail.pop_front();
            self.dropped = true;
        }
    }

    fn text(&self) -> (String, bool) {
        let head = String::from_utf8_lossy(&self.head).into_owned();
        let tail = String::from_utf8_lossy(&self.tail.iter().copied().collect::<Vec<u8>>()).into_owned();
        if self.dropped { (format!("{head}\n[… output cut …]\n{tail}"), true) } else { (head + &tail, false) }
    }
}

/// Decodes UTF-8 across chunk boundaries, so a character split between two reads is shown whole.
#[derive(Default)]
pub struct Utf8Chunks {
    pending: Vec<u8>,
}

impl Utf8Chunks {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let valid = match std::str::from_utf8(&self.pending) {
            Ok(_) => self.pending.len(),
            Err(e) if e.error_len().is_none() => e.valid_up_to(),
            Err(_) => self.pending.len(),
        };
        let rest = self.pending.split_off(valid);
        let out = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending = rest;
        out
    }
}

pub fn signal_name(signal: i32) -> String {
    match signal {
        libc::SIGHUP => "SIGHUP",
        libc::SIGINT => "SIGINT",
        libc::SIGQUIT => "SIGQUIT",
        libc::SIGABRT => "SIGABRT",
        libc::SIGKILL => "SIGKILL",
        libc::SIGSEGV => "SIGSEGV",
        libc::SIGPIPE => "SIGPIPE",
        libc::SIGALRM => "SIGALRM",
        libc::SIGTERM => "SIGTERM",
        libc::SIGUSR1 => "SIGUSR1",
        libc::SIGUSR2 => "SIGUSR2",
        other => return format!("SIG{other}"),
    }
    .to_string()
}

/// Builds the shell command line for `options`: the shell, its flags and the script.
fn shell_invocation(options: &ExecOptions, home: &Path) -> (String, Vec<String>) {
    let shell = env::posix_shell();
    let mut args = Vec::new();
    // `-l` only for bash: a plain `sh` may not take it.
    if options.login && shell.ends_with("bash") {
        args.push("-l".to_string());
    }
    args.push("-c".to_string());
    let prelude = if options.login { env::path_prelude(home) } else { String::new() };
    args.push(format!("{prelude}{}{}", options.prelude, options.command));
    (shell.to_string(), args)
}

/// Runs a command to its end, its timeout, or its cancellation, whichever is first. When `task` is given, its process group is
/// registered for it, so the person's Stop reaches this command and no other process.
pub fn run_command(options: ExecOptions, task: Option<&TaskHandle>) -> ExecResult {
    let source = options.source_env.clone().unwrap_or_else(env::host_env);
    let mut extra = options.env.clone();
    extra.insert("PIM_WORKSPACE".into(), options.root.to_string_lossy().into_owned());
    let child_env = env::child_env(&source, options.os, &extra, &options.unset);
    let home = child_env.get("HOME").map(PathBuf::from).unwrap_or_default();
    let (shell, args) = shell_invocation(&options, &home);

    let mut command = Command::new(shell);
    command
        .args(args)
        .current_dir(&options.cwd)
        .env_clear()
        .envs(&child_env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) => return ExecResult { exit_code: None, signal: None, stdout: String::new(), stderr: e.to_string(), timed_out: false, truncated: false },
    };
    let pgid = child.id() as i32;
    if let Some(task) = task {
        // Stopped before it began: nothing runs.
        if !task.attach_pgid(pgid) {
            options.cancel.cancel("Stopped by user");
        }
    }

    let stdout = Arc::new(Mutex::new(Bounded::new(options.max_bytes)));
    let stderr = Arc::new(Mutex::new(Bounded::new(options.max_bytes)));
    let (done_tx, done_rx) = mpsc::channel::<()>();
    let mut readers = 0;
    for (pipe, sink) in [
        (child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>), stdout.clone()),
        (child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>), stderr.clone()),
    ] {
        let Some(mut pipe) = pipe else { continue };
        readers += 1;
        let tx = done_tx.clone();
        let on_output = options.on_output.clone();
        std::thread::spawn(move || {
            let mut decoder = Utf8Chunks::default();
            let mut buf = [0u8; 8192];
            loop {
                match pipe.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        sink.lock().unwrap_or_else(|e| e.into_inner()).add(&buf[..n]);
                        if let Some(f) = &on_output {
                            let text = decoder.push(&buf[..n]);
                            if !text.is_empty() {
                                f(&text);
                            }
                        }
                    }
                }
            }
            let _ = tx.send(());
        });
    }
    drop(done_tx);

    let started = Instant::now();
    let mut timed_out = false;
    let mut terminated_at: Option<Instant> = None;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(_) => break None,
        }
        if options.cancel.is_cancelled() && terminated_at.is_none() {
            signal_group(pgid, libc::SIGTERM);
            terminated_at = Some(Instant::now());
        }
        if let Some(at) = terminated_at {
            // The leader is still unreaped (try_wait just said so), so this group id is still ours.
            if at.elapsed() >= options.kill_grace {
                signal_group(pgid, libc::SIGKILL);
            }
        }
        if !timed_out && started.elapsed() >= options.timeout {
            timed_out = true;
            signal_group(pgid, libc::SIGKILL);
        }
        std::thread::sleep(Duration::from_millis(5));
    };

    // The leader is gone; take what is still in the pipes, but not forever.
    let drain_until = Instant::now() + DRAIN;
    for _ in 0..readers {
        let left = drain_until.saturating_duration_since(Instant::now());
        if done_rx.recv_timeout(left).is_err() {
            break;
        }
    }

    let (out, cut_out) = stdout.lock().unwrap_or_else(|e| e.into_inner()).text();
    let (err, cut_err) = stderr.lock().unwrap_or_else(|e| e.into_inner()).text();
    ExecResult {
        exit_code: status.and_then(|s| s.code()),
        signal: status.and_then(|s| s.signal()).map(signal_name),
        stdout: out,
        stderr: err,
        timed_out,
        truncated: cut_out || cut_err,
    }
}

/// Runs a command as a task of `control` (so Stop reaches it), and says whether it was stopped.
pub fn run_as_task(control: &Arc<Control>, mut options: ExecOptions, agent: Option<&str>) -> (ExecResult, Option<String>) {
    let task = control.begin_task(crate::control::Capability::Exec, &options.command, agent);
    options.cancel = task.cancel_token();
    let cancel = options.cancel.clone();
    let result = run_command(options, Some(&task));
    (result, cancel.reason())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn quick(command: &str, dir: &Path) -> ExecOptions {
        let mut options = ExecOptions::new(command, dir, dir);
        options.timeout = Duration::from_secs(20);
        options
    }

    #[test]
    fn it_runs_a_command_and_reports_exit_code_and_streams() {
        let dir = tempfile::tempdir().unwrap();
        let ok = run_command(quick("echo out; echo err >&2; exit 3", dir.path()), None);
        assert_eq!((ok.exit_code, ok.stdout.trim(), ok.stderr.trim(), ok.timed_out), (Some(3), "out", "err", false));
        let root = run_command(quick("pwd; echo $PIM_WORKSPACE", dir.path()), None);
        let lines: Vec<&str> = root.stdout.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[1].ends_with(dir.path().file_name().unwrap().to_str().unwrap()));
    }

    #[test]
    fn a_login_shell_still_sees_the_tool_directories_a_profile_would_drop() {
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let tool = bin.join("pim-test-tool");
        std::fs::write(&tool, "#!/bin/sh\necho tool-ran\n").unwrap();
        std::fs::set_permissions(&tool, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let mut options = quick("command -v pim-test-tool && pim-test-tool", home.path());
        options.source_env =
            Some([("HOME".to_string(), home.path().to_string_lossy().into_owned()), ("PATH".to_string(), "/usr/bin:/bin".to_string())].into_iter().collect());
        let result = run_command(options, None);
        assert!(result.stdout.contains("tool-ran"), "{result:?}");
        assert_eq!(result.exit_code, Some(0));
    }

    #[test]
    fn the_outpost_token_is_not_in_a_childs_environment() {
        let dir = tempfile::tempdir().unwrap();
        let mut options = quick("env", dir.path());
        options.source_env =
            Some([("PIM_COMPUTER_TOKEN".to_string(), "pimc_o_x_secret".to_string()), ("PATH".to_string(), "/usr/bin:/bin".to_string())].into_iter().collect());
        options.env.insert("PIM_COMPUTER_TOKEN".into(), "pimc_o_y_secret".into());
        let result = run_command(options, None);
        assert!(!result.stdout.contains("PIM_COMPUTER_TOKEN") && !result.stdout.contains("secret"));
    }

    #[test]
    fn a_timeout_kills_the_whole_group() {
        let dir = tempfile::tempdir().unwrap();
        let mut options = quick("sleep 30 & echo $! > child.pid; sleep 30", dir.path());
        options.timeout = Duration::from_millis(400);
        let result = run_command(options, None);
        assert!(result.timed_out);
        assert_eq!(result.signal.as_deref(), Some("SIGKILL"));
        let child: i32 = std::fs::read_to_string(dir.path().join("child.pid")).unwrap().trim().parse().unwrap();
        std::thread::sleep(Duration::from_millis(200));
        assert!(!process_alive(child), "the background child of the same group is gone");
    }

    fn process_alive(pid: i32) -> bool {
        // A zombie is dead for our purposes; /proc says so where it exists.
        match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Ok(stat) => !stat.rsplit(')').next().unwrap_or("").trim_start().starts_with('Z'),
            Err(_) => unsafe { libc::kill(pid, 0) == 0 },
        }
    }

    #[test]
    fn long_output_is_cut_from_the_middle() {
        let dir = tempfile::tempdir().unwrap();
        let mut options = quick("head -c 10000 /dev/zero | tr '\\0' a; printf END", dir.path());
        options.max_bytes = 100;
        let result = run_command(options, None);
        assert!(result.truncated);
        assert!(result.stdout.contains("[… output cut …]") && result.stdout.ends_with("END"));
        assert!(result.stdout.len() < 200);
    }

    #[test]
    fn output_is_streamed_with_characters_whole() {
        let mut decoder = Utf8Chunks::default();
        let bytes = "héllo".as_bytes();
        assert_eq!(decoder.push(&bytes[..2]), "h");
        assert_eq!(decoder.push(&bytes[2..]), "éllo");
    }

    #[test]
    fn a_background_child_holding_the_pipe_does_not_hold_the_call() {
        let dir = tempfile::tempdir().unwrap();
        let started = Instant::now();
        let result = run_command(quick("sleep 5 & echo started", dir.path()), None);
        assert!(started.elapsed() < Duration::from_secs(3), "returned at once, not after the background sleep");
        assert!(result.stdout.contains("started"));
    }
}
