//! Shell commands for the `exec` call: a login shell with the PATH people expect from their terminal, in a process group of its own so a
//! timeout, a cancel or Stop ends that command and everything it started, and nothing else. A port of `runCommand` in `pim-computer.ts`.

use std::io::Read;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::control::{ActiveTask, CancelToken, Capability, Control, group_alive, signal_group};
use crate::now_ms;

/// Variables of this program that no command it runs may see: the credential and everything that points at it.
pub const INTERNAL_ENV: &[&str] = &[
    "PIM_COMPUTER_TOKEN",
    "PIM_COMPUTER_TOKEN_FILE",
    "PIM_MACOS_HELPER_BIN",
    "PIM_OUTPOST_IPC_SOCKET",
    "PIM_KEYCHAIN_ACCOUNT",
    "PIM_OUTPOST_HEADLESS",
    "PIM_URL",
    "PIM_COMPUTER_ROOT",
    "PIM_BROWSER_DATA_DIR",
    "PIM_CHROME",
    "PIM_SPACESD_URL",
    "PIM_SPACESD_TOKEN_FILE",
    "DISPLAYD_URL",
    "DISPLAYD_TOKEN",
    "DISPLAYD_TOKEN_FILE",
];

/// On macOS a command starts from this list of the person's session variables and nothing else.
const DARWIN_ALLOWLIST: &[&str] = &[
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "PATH",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "LC_MESSAGES",
    "TERM",
    "COLORTERM",
    "NO_COLOR",
    "TZ",
    "SSH_AUTH_SOCK",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "EDITOR",
    "VISUAL",
    "PAGER",
    "__CF_USER_TEXT_ENCODING",
];

/// An explicit POSIX shell. Never `$SHELL`: a login shell such as `fish` rejects standard shell syntax.
pub fn posix_shell() -> &'static str {
    if Path::new("/bin/bash").exists() { "/bin/bash" } else { "/bin/sh" }
}

/// A `PATH` that keeps what a person's terminal has and adds where tools are usually installed, which a program started from the Dock or a
/// service does not inherit: `~/.local/bin`, `~/.cargo/bin`, `/opt/homebrew/{bin,sbin}`, `/usr/local/bin`, then the inherited entries, then the system's.
pub fn augmented_path(existing: Option<&str>, home: Option<&Path>) -> String {
    let mut entries: Vec<String> = Vec::new();
    let mut add = |entry: String| {
        if !entry.is_empty() && !entries.contains(&entry) {
            entries.push(entry);
        }
    };
    if let Some(home) = home {
        add(home.join(".local/bin").to_string_lossy().into_owned());
        add(home.join(".cargo/bin").to_string_lossy().into_owned());
    }
    for fixed in ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin"] {
        add(fixed.into());
    }
    for entry in existing.unwrap_or("").split(':') {
        add(entry.into());
    }
    for system in ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
        add(system.into());
    }
    entries.join(":")
}

/// A line of shell that puts each tool folder back in `PATH` where a login shell's profile took it out (Debian's and macOS's both rewrite it).
pub fn path_prelude(home: Option<&Path>) -> String {
    let quote = |s: &str| format!("'{}'", s.replace('\'', "'\\''"));
    let mut dirs: Vec<String> = Vec::new();
    if let Some(home) = home {
        dirs.push(home.join(".cargo/bin").to_string_lossy().into_owned());
        dirs.push(home.join(".local/bin").to_string_lossy().into_owned());
    }
    dirs.extend(["/usr/local/bin", "/opt/homebrew/sbin", "/opt/homebrew/bin"].map(String::from));
    dirs.iter().map(|d| format!("case \":$PATH:\" in *\":{d}:\"*) ;; *) PATH={}:\"$PATH\" ;; esac", quote(d))).collect::<Vec<_>>().join("; ") + "; export PATH"
}

/// The environment a command starts with, from `source`, with the credential's variables gone and the PATH augmented.
pub fn child_env(source: &[(String, String)], extra: &[(String, String)], unset: &[String], root: &Path, macos: bool) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = source
        .iter()
        .filter(|(k, _)| !INTERNAL_ENV.contains(&k.as_str()))
        .filter(|(k, _)| !macos || DARWIN_ALLOWLIST.contains(&k.as_str()))
        .cloned()
        .collect();
    let set = |env: &mut Vec<(String, String)>, key: &str, value: String| {
        env.retain(|(k, _)| k != key);
        env.push((key.to_string(), value));
    };
    for name in unset {
        env.retain(|(k, _)| k != name);
    }
    for (key, value) in extra {
        if !INTERNAL_ENV.contains(&key.as_str()) {
            set(&mut env, key, value.clone());
        }
    }
    let home = env.iter().find(|(k, _)| k == "HOME").map(|(_, v)| PathBuf::from(v));
    let path = env.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.clone());
    set(&mut env, "PATH", augmented_path(path.as_deref(), home.as_deref()));
    set(&mut env, "PIM_WORKSPACE", root.to_string_lossy().into_owned());
    env
}

/// Keeps a stream's first and last `max / 2` bytes, and says whether it dropped any in between.
pub struct Bounded {
    half: usize,
    head: Vec<u8>,
    tail: std::collections::VecDeque<u8>,
    pub dropped: bool,
}

impl Bounded {
    pub fn new(max: usize) -> Bounded {
        Bounded { half: (max / 2).max(1), head: Vec::new(), tail: Default::default(), dropped: false }
    }

    pub fn add(&mut self, chunk: &[u8]) {
        let room = self.half.saturating_sub(self.head.len());
        let (to_head, rest) = chunk.split_at(room.min(chunk.len()));
        self.head.extend_from_slice(to_head);
        for byte in rest {
            if self.tail.len() == self.half {
                self.tail.pop_front();
                self.dropped = true;
            }
            self.tail.push_back(*byte);
        }
    }

    pub fn text(&self) -> String {
        let tail: Vec<u8> = self.tail.iter().copied().collect();
        if self.dropped {
            format!("{}\n[… output cut …]\n{}", String::from_utf8_lossy(&self.head), String::from_utf8_lossy(&tail))
        } else {
            format!("{}{}", String::from_utf8_lossy(&self.head), String::from_utf8_lossy(&tail))
        }
    }
}

pub struct ExecRequest {
    pub command: String,
    pub cwd: PathBuf,
    /// The folder `$PIM_WORKSPACE` names.
    pub root: PathBuf,
    pub timeout: Duration,
    pub max_bytes: usize,
    pub env: Vec<(String, String)>,
    pub unset: Vec<String>,
    pub cancel: CancelToken,
    /// A task the caller registered with the control plane already; its process group is attached once the command starts.
    pub task_id: Option<String>,
    pub agent: Option<String>,
    pub kill_grace: Duration,
    pub login: bool,
    pub macos: bool,
    /// Hears the output as it comes, stdout and stderr together.
    pub on_output: Option<Arc<dyn Fn(&str) + Send + Sync>>,
}

impl ExecRequest {
    pub fn new(command: impl Into<String>, cwd: impl Into<PathBuf>, root: impl Into<PathBuf>) -> ExecRequest {
        ExecRequest {
            command: command.into(),
            cwd: cwd.into(),
            root: root.into(),
            timeout: Duration::from_secs(120),
            max_bytes: 64_000,
            env: vec![],
            unset: vec![],
            cancel: CancelToken::new(),
            task_id: None,
            agent: None,
            kill_grace: Duration::from_millis(300),
            login: true,
            macos: cfg!(target_os = "macos"),
            on_output: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecOutput {
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub truncated: bool,
}

pub fn signal_name(signal: i32) -> String {
    match signal {
        libc::SIGHUP => "SIGHUP".into(),
        libc::SIGINT => "SIGINT".into(),
        libc::SIGQUIT => "SIGQUIT".into(),
        libc::SIGABRT => "SIGABRT".into(),
        libc::SIGKILL => "SIGKILL".into(),
        libc::SIGSEGV => "SIGSEGV".into(),
        libc::SIGPIPE => "SIGPIPE".into(),
        libc::SIGALRM => "SIGALRM".into(),
        libc::SIGTERM => "SIGTERM".into(),
        other => format!("SIG{other}"),
    }
}

/// Runs a command in a login shell of its own process group, killing the whole group on timeout, cancel, Stop or shutdown. With a control
/// plane, the command is a task it can Stop: the task is registered here unless the caller registered one and named it.
pub fn run_command(request: ExecRequest, control: Option<&Control>) -> ExecOutput {
    let mut command = Command::new(posix_shell());
    if request.login {
        command.arg("-l");
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let script = if request.login { format!("{}\n{}", path_prelude(home.as_deref()), request.command) } else { request.command.clone() };
    command.arg("-c").arg(script).current_dir(&request.cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // The shell leads a new process group: setpgid(0, 0). Everything it starts joins it.
    command.process_group(0);
    command.env_clear();
    let source: Vec<(String, String)> = std::env::vars().collect();
    command.envs(child_env(&source, &request.env, &request.unset, &request.root, request.macos));

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return ExecOutput { exit_code: None, signal: None, stdout: String::new(), stderr: error.to_string(), timed_out: false, truncated: false },
    };
    let pgid = child.id() as i32;

    // Under the control plane's Stop: its own task unless the caller made one.
    let mut own_task: Option<String> = None;
    let mut cancelled_early = request.cancel.is_cancelled();
    if let Some(control) = control {
        match &request.task_id {
            Some(id) => cancelled_early |= !control.attach_task_pgid(id, pgid),
            None => {
                let id = format!("exec-{}", uuid::Uuid::new_v4());
                control.register_task(ActiveTask {
                    task_id: id.clone(),
                    capability: Some(Capability::Exec),
                    description: crate::journal::sanitize_summary(&request.command, 120),
                    agent: request.agent.clone(),
                    pgid: Some(pgid),
                    cancel: request.cancel.clone(),
                    started_at_ms: now_ms(),
                });
                own_task = Some(id);
            }
        }
    }

    let stdout = Arc::new(Mutex::new(Bounded::new(request.max_bytes)));
    let stderr = Arc::new(Mutex::new(Bounded::new(request.max_bytes)));
    let (done_tx, done_rx) = mpsc::channel::<()>();
    let mut readers = Vec::new();
    for (stream, sink) in [(child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>), stdout.clone()), (child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>), stderr.clone())] {
        let Some(mut stream) = stream else { continue };
        let hear = request.on_output.clone();
        let done = done_tx.clone();
        readers.push(std::thread::spawn(move || {
            let mut buffer = [0u8; 8192];
            let mut pending: Vec<u8> = Vec::new();
            loop {
                match stream.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        sink.lock().unwrap().add(&buffer[..n]);
                        if let Some(hear) = &hear {
                            pending.extend_from_slice(&buffer[..n]);
                            // Hand over whole characters only: a character split across reads waits for its rest.
                            let valid = match std::str::from_utf8(&pending) {
                                Ok(_) => pending.len(),
                                Err(e) => e.valid_up_to(),
                            };
                            if valid > 0 {
                                hear(&String::from_utf8_lossy(&pending[..valid]));
                                pending.drain(..valid);
                            }
                        }
                    }
                }
            }
            if let Some(hear) = &hear {
                if !pending.is_empty() {
                    hear(&String::from_utf8_lossy(&pending));
                }
            }
            let _ = done.send(());
        }));
    }
    drop(done_tx);

    let started = Instant::now();
    let mut timed_out = false;
    let mut terminating_since: Option<Instant> = None;
    let mut killed_hard = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(_) => break None,
        }
        if !timed_out && started.elapsed() >= request.timeout {
            timed_out = true;
            signal_group(pgid, libc::SIGKILL);
            killed_hard = true;
        }
        if terminating_since.is_none() && (cancelled_early || request.cancel.is_cancelled()) {
            terminating_since = Some(Instant::now());
            signal_group(pgid, libc::SIGTERM);
        }
        if let Some(since) = terminating_since {
            if !killed_hard && since.elapsed() >= request.kill_grace {
                signal_group(pgid, libc::SIGKILL);
                killed_hard = true;
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    // The shell has gone; anything it started that is still running is part of this command and ends with it.
    if group_alive(pgid) {
        signal_group(pgid, libc::SIGKILL);
    }
    // A reader waits for the pipe to close, which a surviving child could hold open: give it a moment, then let it go.
    let waiting_until = Instant::now() + Duration::from_secs(2);
    for _ in 0..readers.len() {
        let left = waiting_until.saturating_duration_since(Instant::now());
        if done_rx.recv_timeout(left).is_err() {
            break;
        }
    }
    if let (Some(control), Some(id)) = (control, &own_task) {
        control.clear_task(id);
    }
    let (stdout, stderr) = (stdout.lock().unwrap(), stderr.lock().unwrap());
    ExecOutput {
        exit_code: status.and_then(|s| s.code()),
        signal: status.and_then(|s| s.signal()).map(signal_name),
        stdout: stdout.text(),
        stderr: stderr.text(),
        timed_out,
        truncated: stdout.dropped || stderr.dropped,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::control::ControlOptions;

    fn run(command: &str) -> ExecOutput {
        let dir = tempfile::tempdir().unwrap();
        run_command(ExecRequest::new(command, dir.path(), dir.path()), None)
    }

    #[test]
    fn the_path_keeps_the_terminals_entries_and_adds_the_usual_tool_folders() {
        let path = augmented_path(Some("/usr/bin:/custom/bin:/bin"), Some(Path::new("/Users/ada")));
        let entries: Vec<&str> = path.split(':').collect();
        for wanted in ["/Users/ada/.local/bin", "/Users/ada/.cargo/bin", "/opt/homebrew/bin", "/usr/local/bin", "/custom/bin"] {
            assert!(entries.contains(&wanted), "{wanted} missing from {path}");
        }
        assert_eq!(entries.iter().filter(|e| **e == "/usr/bin").count(), 1, "no entry twice: {path}");
        assert!(entries.iter().position(|e| *e == "/Users/ada/.local/bin") < entries.iter().position(|e| *e == "/usr/bin"));
        // A Dock-launched program's bare PATH is repaired.
        assert!(augmented_path(Some("/usr/bin:/bin:/usr/sbin:/sbin"), Some(Path::new("/h"))).contains("/opt/homebrew/bin"));
        assert!(augmented_path(None, None).contains("/usr/local/bin"));
    }

    #[test]
    fn a_command_never_sees_the_credential_and_gets_the_workspace() {
        let source = vec![
            ("HOME".to_string(), "/home/ada".to_string()),
            ("PIM_COMPUTER_TOKEN".to_string(), "pimc_secret".to_string()),
            ("PIM_URL".to_string(), "https://x".to_string()),
            ("PATH".to_string(), "/usr/bin".to_string()),
            ("KEEP".to_string(), "1".to_string()),
        ];
        let env = child_env(&source, &[("PIM_COMPUTER_TOKEN".into(), "evil".into()), ("EXTRA".into(), "2".into())], &["KEEP".into()], Path::new("/work"), false);
        let get = |k: &str| env.iter().find(|(key, _)| key == k).map(|(_, v)| v.as_str());
        assert_eq!(get("PIM_COMPUTER_TOKEN"), None);
        assert_eq!(get("PIM_URL"), None);
        assert_eq!(get("KEEP"), None, "unset variables are removed");
        assert_eq!(get("EXTRA"), Some("2"));
        assert_eq!(get("PIM_WORKSPACE"), Some("/work"));
        assert!(get("PATH").unwrap().contains("/home/ada/.local/bin"));
        let mac = child_env(&[("HOME".into(), "/h".into()), ("SECRET_THING".into(), "x".into()), ("LANG".into(), "C".into())], &[], &[], Path::new("/w"), true);
        assert!(mac.iter().all(|(k, _)| k != "SECRET_THING"), "macOS starts from an allowlist");
        assert!(mac.iter().any(|(k, _)| k == "LANG"));
    }

    #[test]
    fn output_keeps_its_ends_and_says_it_cut_the_middle() {
        let mut b = Bounded::new(10);
        b.add(b"0123456789abcdefghij");
        assert!(b.dropped);
        assert_eq!(b.text(), "01234\n[… output cut …]\nfghij");
        let mut small = Bounded::new(100);
        small.add(b"hello");
        assert!(!small.dropped);
        assert_eq!(small.text(), "hello");
    }

    #[test]
    fn it_runs_a_command_and_reports_exit_stdout_and_stderr() {
        let out = run("echo out; echo err >&2; exit 3");
        assert_eq!(out.exit_code, Some(3));
        assert_eq!(out.stdout.trim(), "out");
        assert_eq!(out.stderr.trim(), "err");
        assert!(!out.timed_out && !out.truncated);
        assert_eq!(run("true").exit_code, Some(0));
    }

    #[test]
    fn a_login_shell_still_finds_the_usual_tool_folders_and_the_workspace() {
        let out = run("echo \"$PIM_WORKSPACE\"; echo \"$PATH\"");
        let mut lines = out.stdout.lines();
        assert!(lines.next().unwrap().starts_with('/'));
        let path = lines.next().unwrap();
        for wanted in ["/opt/homebrew/bin", "/usr/local/bin", ".local/bin", ".cargo/bin"] {
            assert!(path.contains(wanted), "{wanted} missing from {path}");
        }
    }

    #[test]
    fn a_command_that_runs_too_long_is_killed_with_its_children() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("child-pid");
        let mut request = ExecRequest::new(format!("sleep 30 & echo $! > {}; wait", marker.display()), dir.path(), dir.path());
        request.timeout = Duration::from_millis(400);
        let started = Instant::now();
        let out = run_command(request, None);
        assert!(out.timed_out);
        assert!(started.elapsed() < Duration::from_secs(10));
        let child: i32 = std::fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
        std::thread::sleep(Duration::from_millis(100));
        // SAFETY: signal 0 only asks whether the process exists.
        assert_ne!(unsafe { libc::kill(child, 0) }, 0, "the backgrounded child died with its group");
    }

    #[test]
    fn long_output_is_bounded_but_streams_whole_to_a_listener() {
        let dir = tempfile::tempdir().unwrap();
        let heard = Arc::new(Mutex::new(String::new()));
        let sink = heard.clone();
        let mut request = ExecRequest::new("head -c 100000 /dev/zero | tr '\\0' 'x'", dir.path(), dir.path());
        request.max_bytes = 1000;
        request.on_output = Some(Arc::new(move |text| sink.lock().unwrap().push_str(text)));
        let out = run_command(request, None);
        assert!(out.truncated);
        assert!(out.stdout.len() < 1200);
        assert_eq!(heard.lock().unwrap().len(), 100_000);
    }

    #[test]
    fn stop_kills_only_the_tasks_own_process_group() {
        let control = Control::new(ControlOptions::headless("o", vec!["/r".into()], None));
        let dir = tempfile::tempdir().unwrap();
        // An unrelated process in its own group, which stands for the person's own programs.
        let mut bystander = Command::new("sleep");
        bystander.arg("30").process_group(0);
        let mut bystander = bystander.spawn().unwrap();
        let bystander_group = bystander.id() as i32;

        let worker = {
            let control = control.clone();
            let path = dir.path().to_path_buf();
            std::thread::spawn(move || run_command(ExecRequest::new("sleep 30 & wait", &path, &path), Some(&control)))
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        while control.active_tasks().iter().all(|t| t.pgid.is_none()) {
            assert!(Instant::now() < deadline, "the task never registered");
            std::thread::sleep(Duration::from_millis(10));
        }
        let task = control.active_tasks().remove(0);
        let epoch = control.epoch();
        let stopped = control.stop_current_tasks(Duration::from_millis(200));
        assert_eq!(stopped.stopped_task_ids, vec![task.task_id]);
        assert_eq!(stopped.epoch, epoch + 1);
        let out = worker.join().unwrap();
        assert!(out.exit_code != Some(0));
        assert!(!group_alive(task.pgid.unwrap()), "the task's group is gone");
        assert!(group_alive(bystander_group), "an unrelated process group is left alone");
        assert!(control.active_tasks().is_empty());
        bystander.kill().unwrap();
        bystander.wait().unwrap();
    }

    #[test]
    fn a_cancelled_token_ends_the_command() {
        let dir = tempfile::tempdir().unwrap();
        let mut request = ExecRequest::new("sleep 30", dir.path(), dir.path());
        let cancel = request.cancel.clone();
        request.kill_grace = Duration::from_millis(100);
        let worker = std::thread::spawn(move || run_command(request, None));
        std::thread::sleep(Duration::from_millis(150));
        cancel.cancel();
        let out = worker.join().unwrap();
        assert_eq!(out.signal.as_deref(), Some("SIGTERM"));
        assert!(!out.timed_out);
    }

    #[test]
    fn a_missing_working_folder_is_reported_not_panicked() {
        let out = run_command(ExecRequest::new("true", "/nonexistent/folder", "/tmp"), None);
        assert_eq!(out.exit_code, None);
        assert!(!out.stderr.is_empty());
    }
}
