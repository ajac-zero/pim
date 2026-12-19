//! Shell commands for agents. A command runs in the person's login shell (a POSIX one: `bash`, `zsh`, `sh`) with a
//! PATH that always has `~/.local/bin`, `~/.cargo/bin`, `/opt/homebrew/bin` and `/usr/local/bin`, in **a process group
//! of its own**, so that a timeout, a Stop or a lost connection ends that command and everything it started, and no
//! other process on the computer.

use std::collections::BTreeMap;
use std::io::Read;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::control::{TaskGuard, kill_group};
use crate::error::{CallError, CallResult};
use crate::paths;
use crate::shellenv;

/// Told each piece of output as it arrives.
pub type OnOutput = Arc<dyn Fn(&str) + Send + Sync>;

pub const DEFAULT_TIMEOUT_MS: u64 = 120_000;
pub const MAX_TIMEOUT_MS: u64 = 3_600_000;
pub const DEFAULT_MAX_BYTES: usize = 64_000;
const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const KILL_GRACE: Duration = Duration::from_millis(300);

/// Keeps a stream's first and last `max / 2` bytes, and says whether it dropped any in between.
pub struct Output {
    half: usize,
    head: Vec<u8>,
    tail: std::collections::VecDeque<Vec<u8>>,
    tail_bytes: usize,
    pub dropped: bool,
}

impl Output {
    pub fn new(max: usize) -> Output {
        Output { half: max / 2, head: Vec::new(), tail: Default::default(), tail_bytes: 0, dropped: false }
    }

    pub fn add(&mut self, mut chunk: &[u8]) {
        if self.head.len() < self.half {
            let room = self.half - self.head.len();
            let take = room.min(chunk.len());
            self.head.extend_from_slice(&chunk[..take]);
            chunk = &chunk[take..];
        }
        if chunk.is_empty() {
            return;
        }
        self.tail.push_back(chunk.to_vec());
        self.tail_bytes += chunk.len();
        while self.tail_bytes - self.tail.front().map_or(0, Vec::len) >= self.half {
            self.tail_bytes -= self.tail.pop_front().map_or(0, |c| c.len());
            self.dropped = true;
        }
    }

    pub fn text(&mut self) -> String {
        let mut tail: Vec<u8> = self.tail.iter().flatten().copied().collect();
        if tail.len() > self.half {
            tail.drain(..tail.len() - self.half);
            self.dropped = true;
        }
        let head = String::from_utf8_lossy(&self.head).into_owned();
        let tail = String::from_utf8_lossy(&tail).into_owned();
        if self.dropped { format!("{head}\n[… output cut …]\n{tail}") } else { head + &tail }
    }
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

#[derive(Debug, Clone, Default)]
pub struct ExecArgs {
    pub command: String,
    pub cwd: Option<String>,
    pub timeout_ms: Option<u64>,
    pub max_bytes: Option<usize>,
    pub control_prelude: Option<String>,
    pub env: BTreeMap<String, String>,
    pub unset: Vec<String>,
}

impl ExecArgs {
    pub fn from_json(args: &Value) -> CallResult<ExecArgs> {
        let command = args.get("command").and_then(Value::as_str).unwrap_or("");
        if command.trim().is_empty() {
            return Err(CallError::new("command must be a shell command", "EINVAL"));
        }
        let env = args
            .get("env")
            .and_then(Value::as_object)
            .map(|o| o.iter().filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string()))).collect())
            .unwrap_or_default();
        Ok(ExecArgs {
            command: command.to_string(),
            cwd: args.get("cwd").and_then(Value::as_str).map(str::to_string),
            timeout_ms: args.get("timeoutMs").and_then(Value::as_u64),
            max_bytes: args.get("maxBytes").and_then(Value::as_u64).map(|n| n as usize),
            control_prelude: args.get("controlPrelude").and_then(Value::as_str).map(str::to_string),
            env,
            unset: args.get("unset").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default(),
        })
    }
}

/// Runs `args.command` to its end, its timeout or its cancellation. `base_env` is the environment commands inherit
/// (the app's own, in production).
pub fn run_command(root: &Path, base_env: &BTreeMap<String, String>, args: &ExecArgs, task: &TaskGuard, on_output: Option<OnOutput>) -> CallResult {
    let cwd: PathBuf = match &args.cwd {
        Some(virtual_path) => paths::local(root, virtual_path)?,
        None => root.to_path_buf(),
    };
    let shell = shellenv::command_shell();
    let script = match &args.control_prelude {
        Some(prelude) => format!("{prelude}\n{}", args.command),
        None => args.command.clone(),
    };
    let env = shellenv::child_env(base_env, root, &args.env, &args.unset);
    let mut command = Command::new(&shell);
    command.arg("-c").arg(&script).current_dir(&cwd).env_clear().envs(&env).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // A group of its own: Stop and timeouts signal this group, never this app's.
    command.process_group(0);
    let timeout = Duration::from_millis(args.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS).clamp(1, MAX_TIMEOUT_MS));
    let max = args.max_bytes.unwrap_or(DEFAULT_MAX_BYTES).min(MAX_OUTPUT_BYTES);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) => {
            return Ok(
                json!({ "exitCode": null, "signal": null, "stdout": "", "stderr": e.to_string(), "timedOut": false, "truncated": false, "cwd": cwd.to_string_lossy() }),
            );
        }
    };
    let pgid = child.id() as i32;
    let attached = task.attach_pgid(pgid);
    let stdout = Arc::new(Mutex::new(Output::new(max)));
    let stderr = Arc::new(Mutex::new(Output::new(max)));
    let readers: Vec<_> = [
        (child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>), stdout.clone()),
        (child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>), stderr.clone()),
    ]
    .into_iter()
    .filter_map(|(stream, sink)| {
        let mut stream = stream?;
        let shown = on_output.clone();
        Some(std::thread::spawn(move || {
            let mut buffer = [0u8; 8192];
            loop {
                match stream.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        sink.lock().unwrap().add(&buffer[..n]);
                        if let Some(show) = &shown {
                            show(&String::from_utf8_lossy(&buffer[..n]));
                        }
                    }
                }
            }
        }))
    })
    .collect();

    let started = Instant::now();
    let mut timed_out = false;
    let mut cancelled = !attached || task.cancel.is_cancelled();
    let mut term_sent: Option<Instant> = None;
    let mut status = None;
    loop {
        if status.is_none() {
            status = child.try_wait().ok().flatten();
        }
        let readers_done = readers.iter().all(|r| r.is_finished());
        if status.is_some() && readers_done {
            break;
        }
        if !timed_out && started.elapsed() >= timeout {
            timed_out = true;
            kill_group(pgid, libc::SIGKILL);
        }
        if (cancelled || task.cancel.is_cancelled()) && term_sent.is_none() {
            cancelled = true;
            kill_group(pgid, libc::SIGTERM);
            term_sent = Some(Instant::now());
        }
        if term_sent.is_some_and(|at| at.elapsed() >= KILL_GRACE) {
            kill_group(pgid, libc::SIGKILL);
        }
        // The shell has gone but a command it started still holds the pipes: it is the task's, so it ends with it.
        if status.is_some() && !readers_done && (timed_out || cancelled) {
            kill_group(pgid, libc::SIGKILL);
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    // Whatever the command left running in its group goes with it.
    if timed_out || cancelled {
        kill_group(pgid, libc::SIGKILL);
    }
    for reader in readers {
        let _ = reader.join();
    }
    // a Stop may end the group before this loop saw it
    if cancelled || task.cancel.is_cancelled() {
        return Err(CallError::new("Stopped by user", "ECANCELED"));
    }
    let status = status.unwrap_or_else(|| child.wait().expect("child status"));
    let (mut out, mut err) = (stdout.lock().unwrap(), stderr.lock().unwrap());
    let (out_text, err_text) = (out.text(), err.text());
    Ok(json!({
        "exitCode": status.code(),
        "signal": status.signal().map(signal_name),
        "stdout": out_text,
        "stderr": err_text,
        "timedOut": timed_out,
        "truncated": out.dropped || err.dropped,
        "cwd": cwd.to_string_lossy(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::control::{Capability, Control, ControlOptions};

    fn env() -> BTreeMap<String, String> {
        shellenv::process_env()
    }

    fn run(root: &Path, control: &Control, args: ExecArgs) -> CallResult {
        let task = control.begin_task(Capability::Exec, "test", None);
        run_command(root, &env(), &args, &task, None)
    }

    fn setup() -> (tempfile::TempDir, PathBuf, Control) {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        (dir, root, Control::new(ControlOptions::new("o")))
    }

    fn cmd(command: &str) -> ExecArgs {
        ExecArgs { command: command.into(), ..Default::default() }
    }

    #[test]
    fn a_command_runs_in_the_root_and_reports_its_output_and_exit_code() {
        let (_d, root, control) = setup();
        let r = run(&root, &control, cmd("echo out; echo err >&2; pwd; echo $PIM_WORKSPACE; exit 3")).unwrap();
        assert_eq!(r["exitCode"], 3);
        let stdout = r["stdout"].as_str().unwrap();
        assert!(stdout.starts_with("out\n") && stdout.contains(root.to_str().unwrap()), "{stdout}");
        assert_eq!(r["stderr"], "err\n");
        assert_eq!((r["timedOut"].as_bool(), r["signal"].is_null()), (Some(false), true));
        assert_eq!(r["cwd"], root.to_str().unwrap());
    }

    #[test]
    fn a_working_folder_is_a_space_path_and_must_stay_inside_the_root() {
        let (_d, root, control) = setup();
        std::fs::create_dir_all(root.join("sub")).unwrap();
        let r = run(&root, &control, ExecArgs { cwd: Some("/workspace/sub".into()), ..cmd("pwd") }).unwrap();
        assert!(r["stdout"].as_str().unwrap().trim_end().ends_with("/sub"));
        assert_eq!(run(&root, &control, ExecArgs { cwd: Some("/workspace/../..".into()), ..cmd("pwd") }).unwrap_err().code.as_deref(), Some("EACCES"));
        let missing = run(&root, &control, ExecArgs { cwd: Some("/workspace/nope".into()), ..cmd("pwd") }).unwrap();
        assert!(
            missing["exitCode"].is_null() && !missing["stderr"].as_str().unwrap().is_empty(),
            "a folder that is not there fails the call's command, as Node's spawn does"
        );
    }

    #[test]
    fn the_path_always_has_the_tool_directories() {
        let (_d, root, control) = setup();
        let r = run(&root, &control, cmd("printf '%s' \"$PATH\"")).unwrap();
        let path = r["stdout"].as_str().unwrap();
        let home = shellenv::home_dir();
        for dir in
            [home.join(".local/bin").display().to_string(), home.join(".cargo/bin").display().to_string(), "/opt/homebrew/bin".into(), "/usr/local/bin".into()]
        {
            assert!(path.split(':').any(|p| p == dir), "{dir} missing from {path}");
        }
    }

    #[test]
    fn a_tool_in_a_tool_directory_is_found_even_when_the_apps_own_path_is_bare() {
        let (_d, root, control) = setup();
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("pim-fake-tool"), "#!/bin/sh\necho found-it\n").unwrap();
        std::fs::set_permissions(bin.join("pim-fake-tool"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let mut bare = env();
        bare.insert("HOME".into(), home.path().display().to_string());
        bare.insert("PATH".into(), "/usr/bin:/bin".into());
        let task = control.begin_task(Capability::Exec, "t", None);
        let r = run_command(&root, &bare, &cmd("pim-fake-tool"), &task, None).unwrap();
        assert_eq!((r["exitCode"].as_i64(), r["stdout"].as_str()), (Some(0), Some("found-it\n")));
    }

    #[test]
    fn the_outposts_own_variables_do_not_reach_a_command() {
        let (_d, root, control) = setup();
        let mut base = env();
        base.insert("PIM_COMPUTER_TOKEN".into(), "pimc_secret".into());
        base.insert("PIM_URL".into(), "https://pim".into());
        let task = control.begin_task(Capability::Exec, "t", None);
        let r = run_command(&root, &base, &cmd("env"), &task, None).unwrap();
        let out = r["stdout"].as_str().unwrap();
        assert!(!out.contains("pimc_secret") && !out.contains("PIM_URL"), "{out}");
    }

    #[test]
    fn a_timeout_kills_the_command_and_what_it_started() {
        let (_d, root, control) = setup();
        let marker = root.join("grandchild.pid");
        let script = format!("sleep 60 & echo $! > {}; wait", marker.display());
        let started = Instant::now();
        let r = run(&root, &control, ExecArgs { timeout_ms: Some(300), ..cmd(&script) }).unwrap();
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(r["timedOut"], true);
        assert_eq!(r["signal"], "SIGKILL");
        let pid: i32 = std::fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
        assert!(!process_alive(pid), "the grandchild survived the timeout");
    }

    #[test]
    fn stop_ends_the_command_its_child_and_its_grandchild_and_nothing_else() {
        let (_d, root, control) = setup();
        let child_pid = root.join("child.pid");
        let grand_pid = root.join("grand.pid");
        // a bystander process in another group, which a Stop must not touch
        let mut bystander = Command::new("sleep").arg("30").process_group(0).spawn().unwrap();
        let script = format!("(sh -c 'sleep 60 & echo $! > {g}; wait' & echo $! > {c}; wait) & wait", c = child_pid.display(), g = grand_pid.display());
        let task = control.begin_task(Capability::Exec, "long job", None);
        let stopper = {
            let control = control.clone();
            let (c, g) = (child_pid.clone(), grand_pid.clone());
            std::thread::spawn(move || {
                let began = Instant::now();
                while !(c.exists() && g.exists() && std::fs::read_to_string(&g).map(|s| !s.trim().is_empty()).unwrap_or(false))
                    && began.elapsed() < Duration::from_secs(10)
                {
                    std::thread::sleep(Duration::from_millis(20));
                }
                control.stop_current_tasks(Duration::from_millis(200))
            })
        };
        let result = run_command(&root, &env(), &cmd(&script), &task, None);
        let stopped = stopper.join().unwrap();
        assert_eq!(stopped.stopped.len(), 1);
        assert_eq!(result.unwrap_err().code.as_deref(), Some("ECANCELED"));
        for file in [&child_pid, &grand_pid] {
            let pid: i32 = std::fs::read_to_string(file).unwrap().trim().parse().unwrap();
            let began = Instant::now();
            while process_alive(pid) && began.elapsed() < Duration::from_secs(3) {
                std::thread::sleep(Duration::from_millis(20));
            }
            assert!(!process_alive(pid), "{} still runs after Stop", file.display());
        }
        assert!(bystander.try_wait().unwrap().is_none(), "Stop touched an unrelated process");
        let _ = bystander.kill();
        let _ = bystander.wait();
    }

    #[test]
    fn long_output_keeps_its_head_and_tail() {
        let (_d, root, control) = setup();
        let r = run(&root, &control, ExecArgs { max_bytes: Some(200), ..cmd("i=0; while [ $i -lt 2000 ]; do echo line-$i; i=$((i+1)); done") }).unwrap();
        let out = r["stdout"].as_str().unwrap();
        assert_eq!(r["truncated"], true);
        assert!(out.starts_with("line-0\n") && out.contains("[… output cut …]") && out.trim_end().ends_with("line-1999"), "{out}");
        assert!(out.len() < 400);
    }

    #[test]
    fn the_control_prelude_runs_before_the_command_and_an_empty_command_is_refused() {
        let (_d, root, control) = setup();
        let r = run(&root, &control, ExecArgs { control_prelude: Some("greet() { echo \"hi $1\"; }".into()), ..cmd("greet there") }).unwrap();
        assert_eq!(r["stdout"], "hi there\n");
        assert_eq!(ExecArgs::from_json(&json!({ "command": "  " })).unwrap_err().code.as_deref(), Some("EINVAL"));
    }

    #[test]
    fn output_keeps_nothing_but_head_and_tail_across_chunks() {
        let mut o = Output::new(10);
        for chunk in ["abc", "defgh", "ijklm", "nopqr", "stuvw"] {
            o.add(chunk.as_bytes());
        }
        let text = o.text();
        assert!(text.starts_with("abcde") && text.ends_with("tuvw".get(..).map(|_| "uvw").unwrap()) && text.contains("[… output cut …]"), "{text}");
        let mut small = Output::new(100);
        small.add(b"short");
        assert_eq!(small.text(), "short");
        assert!(!small.dropped);
    }

    fn process_alive(pid: i32) -> bool {
        // SAFETY: signal 0 only checks for existence.
        let exists = unsafe { libc::kill(pid, 0) } == 0;
        // a zombie awaiting its parent still answers kill; treat it as gone
        exists && std::fs::read_to_string(format!("/proc/{pid}/stat")).map(|s| !s.contains(") Z")).unwrap_or(true)
    }
}
