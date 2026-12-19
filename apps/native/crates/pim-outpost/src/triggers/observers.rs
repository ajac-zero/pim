//! The observers: one thread per running trigger. A `poll` runs its command on a cadence and sees one JSON object each
//! time; a `stream` runs its command once and sees each line it prints as an event; a `process` watch needs a managed
//! launcher Pim does not have yet, so it says so rather than pretend. What a command prints is data: parsed as JSON,
//! never run or interpreted, bounded, and never logged.

use std::io::Read;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::Value;

use super::protocol::Desired;
use super::runtime::{EmitResult, RunRef, TriggersRuntime, run_bounded, valid_data};
use crate::control::{CancelToken, kill_group, now_ms};
use crate::shellenv;

const POLL_STDOUT: usize = 64 * 1024;
const POLL_STDERR: usize = 16 * 1024;
const STREAM_LINE: usize = 64 * 1024;
const STREAM_STDERR_PER_MINUTE: usize = 64 * 1024;

pub(super) fn run(runtime: Arc<TriggersRuntime>, run: RunRef, desired: Desired, cancel: CancelToken) {
    let kind = desired.source.get("kind").and_then(Value::as_str).unwrap_or("").to_string();
    match kind.as_str() {
        "poll" => poll(runtime, run, desired, cancel),
        "stream" => stream(runtime, run, desired, cancel),
        "process" => {
            // Pim has no managed launcher yet, so no handle names a process this computer started.
            if runtime.install(&run) {
                runtime.report_health(&run, "error", "process_unknown_handle");
            }
        }
        _ => runtime.report_health(&run, "error", "unsupported"),
    }
}

fn cwd_of(runtime: &TriggersRuntime, source: &Value) -> Result<PathBuf, &'static str> {
    match source.get("cwd") {
        None | Some(Value::Null) => Ok(runtime.root().to_path_buf()),
        Some(Value::String(path)) if path.starts_with('/') && !path.contains('\0') => Ok(PathBuf::from(path)),
        _ => Err("start_failed"),
    }
}

fn sleep_unless_stopped(runtime: &TriggersRuntime, run: &RunRef, cancel: &CancelToken, wait: Duration) -> bool {
    let until = Instant::now() + wait;
    while Instant::now() < until {
        if cancel.is_cancelled() || !runtime.is_current(run) {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10).min(until.saturating_duration_since(Instant::now())));
    }
    !(cancel.is_cancelled() || !runtime.is_current(run))
}

/// Offers one event until the runtime takes it or refuses it for good. Returns false when the observer must end.
fn deliver(runtime: &TriggersRuntime, run: &RunRef, cancel: &CancelToken, key: &str, occurred_at: i64, data: Value) -> Result<(), &'static str> {
    let mut wait = Duration::from_secs(1);
    let cap = Duration::from_secs(30);
    loop {
        match runtime.emit(run, Some(key), occurred_at, data.clone(), Value::Null) {
            EmitResult::Ok => return Ok(()),
            EmitResult::Stopped => return Err("stopped"),
            EmitResult::TooLarge => return Err("too_large"),
            EmitResult::Invalid => return Err("invalid"),
            // dropped and counted in a gap: the next slot samples afresh
            EmitResult::Backpressure => return Err("backpressure"),
            EmitResult::NotStarted | EmitResult::SpoolUnavailable => {
                if !sleep_unless_stopped(runtime, run, cancel, wait.min(runtime.options().resend_after.max(Duration::from_millis(20)))) {
                    return Err("stopped");
                }
                wait = (wait * 2).min(cap);
            }
        }
    }
}

fn jitter(interval: Duration, slot: u64) -> Duration {
    let ratio = interval.as_millis() as u64 / 10;
    let mixed = (slot.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ now_ms()) % (ratio.max(1) + 1);
    Duration::from_millis(mixed.min(30_000))
}

fn poll(runtime: Arc<TriggersRuntime>, run: RunRef, desired: Desired, cancel: CancelToken) {
    let source = &desired.source;
    let options = runtime.options().clone();
    let command = source.get("command").and_then(Value::as_str).unwrap_or("").to_string();
    let interval = source.get("intervalMs").and_then(Value::as_u64).unwrap_or(0);
    let deadline = source.get("deadlineMs").and_then(Value::as_u64).unwrap_or(0);
    let cwd = cwd_of(&runtime, source);
    let valid = !command.trim().is_empty()
        && command.chars().count() <= 4000
        && (options.min_interval_ms..=options.max_interval_ms).contains(&interval)
        && (1..=30_000).contains(&deadline)
        && cwd.is_ok();
    if !valid {
        // a source outside the bounds is not run, and nothing is installed
        runtime.report_health(&run, "error", "start_failed");
        return;
    }
    let cwd = cwd.unwrap();
    if !runtime.install(&run) {
        return;
    }
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let interval = Duration::from_millis(interval);
    let started = Instant::now();
    let mut slot = 0u64;
    loop {
        let due = interval * slot as u32 + jitter(interval, slot);
        let wait = due.saturating_sub(started.elapsed());
        if !sleep_unless_stopped(&runtime, &run, &cancel, wait) {
            return;
        }
        let outcome = run_bounded(&command, &cwd, Duration::from_millis(deadline), POLL_STDOUT, POLL_STDERR, &cancel, options.kill_grace);
        if cancel.is_cancelled() || !runtime.is_current(&run) {
            return;
        }
        match outcome {
            Err(_) => runtime.report_health(&run, "error", "poll_spawn_failed"),
            Ok(done) if done.timed_out => runtime.report_health(&run, "degraded", "poll_timeout"),
            Ok(done) if done.overflow => runtime.report_health(&run, "degraded", "poll_output_too_large"),
            Ok(done) if !done.success => runtime.report_health(&run, "degraded", "poll_failed"),
            Ok(done) => match read_object(&done.stdout) {
                Err(code) => runtime.report_health(&run, "degraded", code),
                Ok(data) => match deliver(&runtime, &run, &cancel, &format!("poll:{nonce}:{slot}"), now_ms() as i64, data) {
                    Ok(()) => runtime.report_health(&run, "ok", "poll_ok"),
                    Err("stopped") => return,
                    Err("too_large") => runtime.report_health(&run, "degraded", "poll_output_too_large"),
                    Err("backpressure") => {}
                    Err(_) => runtime.report_health(&run, "degraded", "poll_invalid_output"),
                },
            },
        }
        slot += 1;
    }
}

/// The stream ends for good: its group is stopped, and nothing starts it again.
fn end_stream(runtime: &TriggersRuntime, run: &RunRef, child: &mut std::process::Child, pgid: i32, code: &str) {
    kill_group(pgid, libc::SIGTERM);
    std::thread::sleep(Duration::from_millis(50));
    kill_group(pgid, libc::SIGKILL);
    let _ = child.wait();
    runtime.end(run, code);
}

/// One JSON object from a command's output, whitespace around it allowed and nothing else.
pub fn read_object(bytes: &[u8]) -> Result<Value, &'static str> {
    let text = std::str::from_utf8(bytes).map_err(|_| "poll_invalid_output")?;
    let value: Value = serde_json::from_str(text.trim()).map_err(|_| "poll_invalid_output")?;
    if !valid_data(&value) {
        return Err("poll_invalid_output");
    }
    if value.to_string().len() > super::protocol::DATA_BYTES {
        return Err("poll_output_too_large");
    }
    Ok(value)
}

fn stream(runtime: Arc<TriggersRuntime>, run: RunRef, desired: Desired, cancel: CancelToken) {
    let command = desired.source.get("command").and_then(Value::as_str).unwrap_or("").to_string();
    let cwd = cwd_of(&runtime, &desired.source);
    if command.trim().is_empty() || command.chars().count() > 4000 || cwd.is_err() {
        runtime.report_health(&run, "error", "start_failed");
        return;
    }
    let cwd = cwd.unwrap();
    if !runtime.install(&run) {
        return;
    }
    let home = shellenv::home_dir();
    let source = shellenv::process_env();
    let mut env = std::collections::BTreeMap::new();
    for key in ["HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"] {
        if let Some(value) = source.get(key) {
            env.insert(key.to_string(), value.clone());
        }
    }
    env.insert("PATH".into(), shellenv::augment_path(source.get("PATH").map(String::as_str), &home));
    let spawned = Command::new(shellenv::command_shell())
        .arg("-c")
        .arg(&command)
        .current_dir(&cwd)
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(_) => {
            runtime.report_health(&run, "error", "start_failed");
            return;
        }
    };
    let pgid = child.id() as i32;
    // stderr is counted and dropped as it arrives; a flood ends the stream
    let flood = Arc::new(std::sync::atomic::AtomicBool::new(false));
    if let Some(mut stderr) = child.stderr.take() {
        let flood = flood.clone();
        std::thread::spawn(move || {
            let mut window = Instant::now();
            let mut seen = 0usize;
            let mut buffer = [0u8; 4096];
            while let Ok(n) = stderr.read(&mut buffer) {
                if n == 0 {
                    break;
                }
                if window.elapsed() > Duration::from_secs(60) {
                    window = Instant::now();
                    seen = 0;
                }
                seen += n;
                if seen > STREAM_STDERR_PER_MINUTE {
                    flood.store(true, std::sync::atomic::Ordering::SeqCst);
                }
            }
        });
    }
    let (tx, rx) = std::sync::mpsc::sync_channel::<Option<Vec<u8>>>(64);
    let mut stdout = child.stdout.take().expect("piped");
    std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        while let Ok(n) = stdout.read(&mut buffer) {
            if n == 0 || tx.send(Some(buffer[..n].to_vec())).is_err() {
                break;
            }
        }
        let _ = tx.send(None);
    });
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let mut line: Vec<u8> = Vec::new();
    let mut index = 0u64;
    let mut take = |bytes: &[u8], runtime: &TriggersRuntime| -> Result<(), &'static str> {
        let text = std::str::from_utf8(bytes).map_err(|_| "stream_invalid_output")?;
        let text = text.strip_suffix('\r').unwrap_or(text);
        if text.trim().is_empty() {
            return Ok(());
        }
        let data: Value = serde_json::from_str(text).map_err(|_| "stream_invalid_output")?;
        if !valid_data(&data) {
            return Err("stream_invalid_output");
        }
        if data.to_string().len() > super::protocol::DATA_BYTES {
            return Err("stream_event_too_large");
        }
        match deliver(runtime, &run, &cancel, &format!("stream:{nonce}:{index}"), now_ms() as i64, data) {
            Ok(()) => {
                index += 1;
                Ok(())
            }
            Err("stopped") => Err("stopped"),
            Err("backpressure") => Err("stream_output_overflow"),
            Err(_) => Err("stream_event_too_large"),
        }
    };
    loop {
        if cancel.is_cancelled() || !runtime.is_current(&run) {
            kill_group(pgid, libc::SIGTERM);
            std::thread::sleep(Duration::from_millis(50));
            kill_group(pgid, libc::SIGKILL);
            let _ = child.wait();
            return;
        }
        if flood.load(std::sync::atomic::Ordering::SeqCst) {
            return end_stream(&runtime, &run, &mut child, pgid, "stream_stderr_flood");
        }
        match rx.recv_timeout(Duration::from_millis(20)) {
            Ok(Some(chunk)) => {
                for byte in chunk {
                    if byte == b'\n' {
                        let full = std::mem::take(&mut line);
                        match take(&full, &runtime) {
                            Ok(()) => {}
                            Err("stopped") => return end_stream(&runtime, &run, &mut child, pgid, "stream_stopped"),
                            Err(code) => return end_stream(&runtime, &run, &mut child, pgid, code),
                        }
                    } else {
                        line.push(byte);
                        if line.len() > STREAM_LINE {
                            return end_stream(&runtime, &run, &mut child, pgid, "stream_line_too_large");
                        }
                    }
                }
            }
            Ok(None) => {
                // the command's own end: a last record without a newline counts only if it parses
                if !line.is_empty() {
                    let last = std::mem::take(&mut line);
                    if let Err(code) = take(&last, &runtime)
                        && code != "stream_invalid_output"
                    {
                        return end_stream(&runtime, &run, &mut child, pgid, code);
                    }
                }
                let status = child.wait().ok();
                let code = match status {
                    Some(s) if s.success() => "stream_ended",
                    Some(s) if s.signal().is_some() => "stream_signalled",
                    _ => "stream_failed",
                };
                kill_group(pgid, libc::SIGKILL);
                return runtime.end(&run, code);
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return end_stream(&runtime, &run, &mut child, pgid, "stream_failed"),
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_poll_reads_exactly_one_json_object() {
        assert_eq!(read_object(b" {\"a\": 1}\n").unwrap(), json!({ "a": 1 }));
        for bad in [&b"[1]"[..], b"1", b"\"s\"", b"", b"{\"a\":1} {\"b\":2}", b"{\"a\":1e999}", b"{\"a\":", &[0xff, 0xfe]] {
            assert_eq!(read_object(bad), Err("poll_invalid_output"), "{bad:?}");
        }
        let deep = format!("{}1{}", "{\"a\":".repeat(9), "}".repeat(9));
        assert_eq!(read_object(deep.as_bytes()), Err("poll_invalid_output"), "nine levels is too deep");
        let big = format!("{{\"a\":\"{}\"}}", "x".repeat(20_000));
        assert_eq!(read_object(big.as_bytes()), Err("poll_output_too_large"));
    }

    #[test]
    fn jitter_stays_within_a_tenth_of_the_interval() {
        for slot in 0..50 {
            assert!(jitter(Duration::from_secs(600), slot) <= Duration::from_secs(60));
            assert!(jitter(Duration::from_secs(86_400), slot) <= Duration::from_secs(30));
        }
    }
}
