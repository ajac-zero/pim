//! The observers that watch for a trigger on this computer: a `poll` runs a command on a cadence and reports the JSON object it prints;
//! a `stream` runs one command that keeps running and reports each JSON line it prints; a `process` source would watch one managed
//! process exit, and this computer has no launcher that makes managed processes, so it reports that it cannot start.
//!
//! Every command runs as this user in a process group of its own, with only a handful of environment variables (never the Outpost's token),
//! and is ended with SIGTERM then SIGKILL while its leader is unreaped. A command is consent, not a sandbox: what a command does is the
//! grant the person gave it.

use std::io::Read;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{RecvTimeoutError, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::runtime::{EmitResult, ObserverCtx};
use crate::exec::signal_group;

/// The bounds of what an observation may be: the store's own, so a refused one is refused here first.
pub const MAX_DATA_BYTES: usize = 16 * 1024;
pub const MAX_DEPTH: usize = 8;
pub const MAX_VALUES: usize = 16_384;
pub const POLL_STDOUT_BYTES: usize = 64 * 1024;
pub const POLL_STDERR_BYTES: usize = 16 * 1024;
pub const STREAM_LINE_BYTES: usize = 64 * 1024;
pub const STREAM_STDERR_BYTES: usize = 64 * 1024;
pub const STREAM_STDERR_WINDOW: Duration = Duration::from_secs(60);
const KILL_GRACE: Duration = Duration::from_secs(2);
const MAX_JITTER: Duration = Duration::from_secs(30);

/// How often a source may run, from the space's own bounds. They are fields so a test can run a poll in milliseconds.
#[derive(Debug, Clone)]
pub struct SourceLimits {
    pub min_interval: Duration,
    pub max_interval: Duration,
    pub min_deadline: Duration,
    pub max_deadline: Duration,
    pub command_chars: usize,
    pub kill_grace: Duration,
}

impl Default for SourceLimits {
    fn default() -> Self {
        SourceLimits {
            min_interval: Duration::from_secs(60),
            max_interval: Duration::from_secs(86_400),
            min_deadline: Duration::from_secs(1),
            max_deadline: Duration::from_secs(30),
            command_chars: 4000,
            kill_grace: KILL_GRACE,
        }
    }
}

/// The variables a trigger's command gets, of this process's own: its session and locale, never its token.
const ENV_ALLOWED: &[&str] = &["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"];

fn command_env() -> Vec<(String, String)> {
    ENV_ALLOWED.iter().filter_map(|k| std::env::var(k).ok().map(|v| (k.to_string(), v))).collect()
}

/// A source's own check, by kind: the code that says why it cannot start.
pub fn check_source(source: &Value, limits: &SourceLimits) -> Result<(), &'static str> {
    let text = |k: &str| source.get(k).and_then(Value::as_str);
    let cwd_ok = || match source.get("cwd") {
        None | Some(Value::Null) => true,
        Some(Value::String(path)) => path.starts_with('/') && !path.contains('\0'),
        _ => false,
    };
    match source.get("kind").and_then(Value::as_str) {
        Some("poll") => {
            let command = text("command").ok_or("poll_invalid_source")?;
            let interval = Duration::from_millis(source.get("intervalMs").and_then(Value::as_u64).ok_or("poll_invalid_source")?);
            let deadline = Duration::from_millis(source.get("deadlineMs").and_then(Value::as_u64).ok_or("poll_invalid_source")?);
            if command.trim().is_empty() || command.chars().count() > limits.command_chars || command.contains('\0') || !cwd_ok() {
                return Err("poll_invalid_source");
            }
            if interval < limits.min_interval || interval > limits.max_interval || deadline < limits.min_deadline || deadline > limits.max_deadline {
                return Err("poll_invalid_source");
            }
            Ok(())
        }
        Some("stream") => {
            let command = text("command").ok_or("stream_invalid_source")?;
            if command.trim().is_empty() || command.chars().count() > limits.command_chars || command.contains('\0') || !cwd_ok() {
                return Err("stream_invalid_source");
            }
            Ok(())
        }
        // Nothing here starts a managed process, so there is no handle that could name one.
        Some("process") => Err(if text("handle").is_some_and(is_uuid) { "process_unknown_handle" } else { "process_invalid_handle" }),
        _ => Err("unsupported"),
    }
}

fn is_uuid(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_digit() || (b'a'..=b'f').contains(&b) })
}

fn count_values(value: &Value, depth: usize, values: &mut usize) -> bool {
    *values += 1;
    if *values > MAX_VALUES || depth > MAX_DEPTH {
        return false;
    }
    match value {
        Value::Array(items) => items.iter().all(|v| count_values(v, depth + 1, values)),
        Value::Object(map) => map.values().all(|v| count_values(v, depth + 1, values)),
        _ => true,
    }
}

/// Reads what a command printed as one JSON object and nothing else: valid UTF-8, finite numbers (`1e999` is refused, never rounded),
/// at most 8 levels below it and 16,384 values, and 16 KiB as JSON. Data only: nothing in it is ever run.
pub fn read_json_object(bytes: &[u8]) -> Result<Value, &'static str> {
    let text = std::str::from_utf8(bytes).map_err(|_| "invalid_output")?;
    let value: Value = serde_json::from_str(text.trim()).map_err(|_| "invalid_output")?;
    if !value.is_object() {
        return Err("invalid_output");
    }
    let mut values = 0;
    if !count_values(&value, 0, &mut values) {
        return Err("invalid_output");
    }
    if serde_json::to_string(&value).map(|s| s.len()).unwrap_or(usize::MAX) > MAX_DATA_BYTES {
        return Err("output_too_large");
    }
    Ok(value)
}

/// Starts the shell with a command, in a process group of its own, stdin closed.
fn spawn_shell(command: &str, cwd: Option<&str>, default_cwd: &Path) -> std::io::Result<Child> {
    Command::new("/bin/sh")
        .arg("-c")
        .arg(command)
        .current_dir(cwd.map(Path::new).unwrap_or(default_cwd))
        .env_clear()
        .envs(command_env())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn()
}

/// Ends a child's group: SIGTERM, SIGKILL after the grace while the leader is unreaped. Returns whether it was reaped in time.
fn end_group(child: &mut Child, grace: Duration) -> bool {
    let pgid = child.id() as i32;
    signal_group(pgid, libc::SIGTERM);
    let deadline = Instant::now() + grace;
    loop {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return true;
        }
        if Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    signal_group(pgid, libc::SIGKILL);
    let reap = Instant::now() + grace;
    while Instant::now() < reap {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    false
}

fn jitter(interval: Duration, slot: u64) -> Duration {
    let bytes = *uuid::Uuid::new_v4().as_bytes();
    let unit = (u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as f64) / (u32::MAX as f64);
    let _ = slot;
    Duration::from_secs_f64(interval.as_secs_f64() * 0.1 * unit).min(MAX_JITTER)
}

/// Keeps one observation until the runtime takes it or refuses it for good: a refusal that kept nothing is tried again, 1 second after,
/// doubling to 30. Returns whether the observer should go on.
fn emit_until_taken(ctx: &ObserverCtx, data: &Value, key: &str) -> Result<EmitResult, ()> {
    let mut wait = Duration::from_secs(1);
    loop {
        match ctx.emit(data.clone(), Some(key)) {
            EmitResult::Stopped => return Err(()),
            EmitResult::NotStarted | EmitResult::SpoolUnavailable => {
                if !ctx.sleep(wait) {
                    return Err(());
                }
                wait = (wait * 2).min(Duration::from_secs(30));
            }
            other => return Ok(other),
        }
    }
}

// ---- poll ----

enum PollOutcome {
    Observed(Value),
    Code(&'static str, bool),
    /// The leader could not be reaped after its group was killed: nothing more can be claimed.
    Unreaped,
}

fn run_poll_once(source: &Value, default_cwd: &Path, limits: &SourceLimits, ctx: &ObserverCtx) -> PollOutcome {
    let command = source["command"].as_str().unwrap_or("");
    let deadline = Duration::from_millis(source["deadlineMs"].as_u64().unwrap_or(1000));
    let mut child = match spawn_shell(command, source.get("cwd").and_then(Value::as_str), default_cwd) {
        Ok(child) => child,
        Err(_) => return PollOutcome::Code("poll_spawn_failed", true),
    };
    let stdout = Arc::new(Mutex::new(Vec::<u8>::new()));
    let (over_tx, over_rx) = channel::<&'static str>();
    let mut readers = Vec::new();
    for (pipe, limit, code, keep) in [
        (child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>), POLL_STDOUT_BYTES, "poll_output_too_large", true),
        (child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>), POLL_STDERR_BYTES, "poll_output_too_large", false),
    ] {
        let Some(mut pipe) = pipe else { continue };
        let (sink, tx) = (stdout.clone(), over_tx.clone());
        readers.push(std::thread::spawn(move || {
            let (mut total, mut buf) = (0usize, [0u8; 8192]);
            loop {
                match pipe.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        total += n;
                        if keep {
                            sink.lock().unwrap_or_else(|e| e.into_inner()).extend_from_slice(&buf[..n]);
                        }
                        // stderr is counted and dropped as it arrives: never kept, logged or sent.
                        if total > limit {
                            let _ = tx.send(code);
                            break;
                        }
                    }
                }
            }
        }));
    }
    drop(over_tx);
    let started = Instant::now();
    let mut ended_by: Option<&'static str> = None;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(_) => break None,
        }
        if ended_by.is_none() {
            if let Ok(code) = over_rx.try_recv() {
                ended_by = Some(code);
            } else if started.elapsed() >= deadline {
                ended_by = Some("poll_timeout");
            } else if ctx.is_stopped() {
                ended_by = Some("stopped");
            }
            if ended_by.is_some() && !end_group(&mut child, limits.kill_grace) {
                return PollOutcome::Unreaped;
            }
            continue;
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    for reader in readers {
        let _ = reader.join();
    }
    if let Some(code) = ended_by {
        return if code == "stopped" { PollOutcome::Code("stopped", false) } else { PollOutcome::Code(code, false) };
    }
    let Some(status) = status else { return PollOutcome::Code("poll_failed", false) };
    if !status.success() {
        return PollOutcome::Code("poll_failed", false);
    }
    // The leader is gone; what it left running in its group is ended, as a poll that succeeded must leave nothing behind.
    signal_group(child.id() as i32, libc::SIGKILL);
    let output = stdout.lock().unwrap_or_else(|e| e.into_inner()).clone();
    match read_json_object(&output) {
        Ok(value) => PollOutcome::Observed(value),
        Err("output_too_large") => PollOutcome::Code("poll_output_too_large", false),
        Err(_) => PollOutcome::Code("poll_invalid_output", false),
    }
}

/// Runs a poll's command on its cadence until stopped: poll `k` is due at `start + k × interval + jitter`, anchored to the start and
/// not to when polls end. A slot is skipped, not queued, when the last poll has not exited or the runtime has paused the observer.
pub fn run_poll(ctx: &ObserverCtx, source: &Value, default_cwd: &Path, limits: &SourceLimits) {
    let interval = Duration::from_millis(source["intervalMs"].as_u64().unwrap_or(60_000));
    let nonce = uuid::Uuid::new_v4().simple().to_string()[..12].to_string();
    let start = Instant::now();
    let mut slot: u64 = 0;
    let mut degraded = false;
    loop {
        let due = start + interval * slot as u32 + jitter(interval, slot);
        if !ctx.sleep_until(due) {
            return;
        }
        let this_slot = slot;
        slot += 1;
        // A late wake skips the slots it missed and runs one.
        while start + interval * slot as u32 <= Instant::now() {
            slot += 1;
        }
        if ctx.is_paused() {
            continue;
        }
        match run_poll_once(source, default_cwd, limits, ctx) {
            PollOutcome::Observed(data) => match emit_until_taken(ctx, &data, &format!("poll:{nonce}:{this_slot}")) {
                Err(()) => return,
                Ok(EmitResult::Ok) => {
                    if degraded {
                        ctx.health("ok", "poll_ok");
                        degraded = false;
                    }
                }
                Ok(EmitResult::TooLarge) => {
                    ctx.health("degraded", "poll_output_too_large");
                    degraded = true;
                }
                Ok(EmitResult::Invalid) => {
                    ctx.health("degraded", "poll_invalid_output");
                    degraded = true;
                }
                // Backpressure: dropped; the next slot samples afresh once resumed.
                Ok(_) => {}
            },
            PollOutcome::Code("stopped", _) => return,
            PollOutcome::Code(code, fatal) => {
                ctx.health(if fatal { "error" } else { "degraded" }, code);
                degraded = !fatal;
                if fatal {
                    return;
                }
            }
            PollOutcome::Unreaped => {
                ctx.health("error", "poll_unreaped");
                return;
            }
        }
    }
}

// ---- stream ----

/// Runs a stream's command once and reports each line it prints as an event, in order. It is never started again: when it ends the
/// runtime records that, and only a new generation runs the source again.
pub fn run_stream(ctx: &ObserverCtx, source: &Value, default_cwd: &Path, limits: &SourceLimits) {
    let command = source["command"].as_str().unwrap_or("");
    let mut child = match spawn_shell(command, source.get("cwd").and_then(Value::as_str), default_cwd) {
        Ok(child) => child,
        Err(_) => return ctx.end("stream_spawn_failed"),
    };
    let (line_tx, line_rx) = channel::<Result<Vec<u8>, &'static str>>();
    let stdout = child.stdout.take();
    let reader = std::thread::spawn(move || {
        let Some(mut pipe) = stdout else { return };
        let (mut pending, mut buf) = (Vec::<u8>::new(), [0u8; 8192]);
        loop {
            match pipe.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    for byte in &buf[..n] {
                        if *byte == b'\n' {
                            if line_tx.send(Ok(std::mem::take(&mut pending))).is_err() {
                                return;
                            }
                        } else {
                            pending.push(*byte);
                            if pending.len() > STREAM_LINE_BYTES {
                                let _ = line_tx.send(Err("stream_line_too_large"));
                                return;
                            }
                        }
                    }
                }
            }
        }
        // A record left without a newline counts only at the command's own end.
        if !pending.is_empty() {
            let _ = line_tx.send(Ok(pending));
        }
    });
    let flood = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stderr_reader = child.stderr.take().map(|mut pipe| {
        let flood = flood.clone();
        std::thread::spawn(move || {
            let (mut window_start, mut total, mut buf) = (Instant::now(), 0usize, [0u8; 8192]);
            loop {
                match pipe.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if window_start.elapsed() > STREAM_STDERR_WINDOW {
                            (window_start, total) = (Instant::now(), 0);
                        }
                        total += n;
                        if total > STREAM_STDERR_BYTES {
                            flood.store(true, std::sync::atomic::Ordering::SeqCst);
                            break;
                        }
                    }
                }
            }
        })
    });
    let finish = |child: &mut Child, code: &'static str| {
        end_group(child, limits.kill_grace);
        ctx.end(code);
    };
    loop {
        if ctx.is_stopped() {
            end_group(&mut child, limits.kill_grace);
            return;
        }
        if flood.load(std::sync::atomic::Ordering::SeqCst) {
            return finish(&mut child, "stream_stderr_flood");
        }
        match line_rx.recv_timeout(Duration::from_millis(20)) {
            Ok(Ok(line)) => {
                if line.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                let data = match read_json_object(&line) {
                    Ok(data) => data,
                    Err("output_too_large") => return finish(&mut child, "stream_event_too_large"),
                    Err(_) => return finish(&mut child, "stream_invalid_output"),
                };
                // A refused event is not skipped: the command waits on its pipe until the runtime has room.
                let key = format!("stream:{}", crate::triggers::hash::sha256_text(&String::from_utf8_lossy(&line)));
                loop {
                    match ctx.emit(data.clone(), Some(&format!("{key}:{}", uuid::Uuid::new_v4().simple()))) {
                        EmitResult::Stopped => {
                            end_group(&mut child, limits.kill_grace);
                            return;
                        }
                        EmitResult::Ok | EmitResult::TooLarge | EmitResult::Invalid => break,
                        EmitResult::Backpressure | EmitResult::NotStarted | EmitResult::SpoolUnavailable => {
                            if !ctx.sleep(Duration::from_millis(100)) {
                                end_group(&mut child, limits.kill_grace);
                                return;
                            }
                        }
                    }
                }
            }
            Ok(Err(code)) => return finish(&mut child, code),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    // stdout ended: the command is over or has closed its output. Wait for it a moment, then end its group.
    let waited = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            _ if waited.elapsed() > Duration::from_secs(1) => break None,
            _ => std::thread::sleep(Duration::from_millis(10)),
        }
    };
    let _ = reader.join();
    if let Some(r) = stderr_reader {
        let _ = r.join();
    }
    if status.is_none() {
        end_group(&mut child, limits.kill_grace);
        return ctx.end("stream_output_unclosed");
    }
    // Whatever it left running in its group goes with it.
    signal_group(child.id() as i32, libc::SIGKILL);
    let ok = status.is_some_and(|s| s.success() && s.signal().is_none());
    ctx.end(if ok { "stream_ended" } else { "stream_failed" });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn poll(command: &str, interval_ms: u64, deadline_ms: u64) -> Value {
        json!({ "kind": "poll", "command": command, "cwd": null, "intervalMs": interval_ms, "deadlineMs": deadline_ms })
    }

    #[test]
    fn a_source_is_checked_against_the_spaces_bounds() {
        let limits = SourceLimits::default();
        assert_eq!(check_source(&poll("echo '{}'", 300_000, 5_000), &limits), Ok(()));
        for bad in [
            poll("echo", 59_000, 5_000),
            poll("echo", 300_000, 31_000),
            poll("echo", 300_000, 500),
            poll("  ", 300_000, 5_000),
            poll(&"x".repeat(4001), 300_000, 5_000),
        ] {
            assert_eq!(check_source(&bad, &limits), Err("poll_invalid_source"), "{bad}");
        }
        let relative_cwd = json!({ "kind": "poll", "command": "x", "cwd": "relative/dir", "intervalMs": 300000, "deadlineMs": 5000 });
        assert_eq!(check_source(&relative_cwd, &limits), Err("poll_invalid_source"));
        assert_eq!(check_source(&json!({ "kind": "stream", "command": "tail -f x", "cwd": "/tmp" }), &limits), Ok(()));
        assert_eq!(check_source(&json!({ "kind": "stream", "command": "" }), &limits), Err("stream_invalid_source"));
        assert_eq!(check_source(&json!({ "kind": "time" }), &limits), Err("unsupported"));
    }

    #[test]
    fn a_process_watch_says_why_it_cannot_start() {
        let limits = SourceLimits::default();
        let handle = "123e4567-e89b-42d3-a456-426614174000";
        assert_eq!(check_source(&json!({ "kind": "process", "handle": handle, "expiresAt": 1 }), &limits), Err("process_unknown_handle"));
        assert_eq!(check_source(&json!({ "kind": "process", "handle": "not-a-handle", "expiresAt": 1 }), &limits), Err("process_invalid_handle"));
    }

    #[test]
    fn output_is_read_as_one_bounded_json_object_and_only_data() {
        assert_eq!(read_json_object(b"  {\"a\": 1}\r\n").unwrap(), json!({ "a": 1 }));
        for bad in [&b"[1]"[..], b"{\"a\":1}{\"b\":2}", b"nope", b"{\"a\":1e999}", &[0xff, 0xfe][..], b"\"string\"", b""] {
            assert_eq!(read_json_object(bad), Err("invalid_output"), "{}", String::from_utf8_lossy(bad));
        }
        let deep = format!("{}1{}", "{\"a\":".repeat(9), "}".repeat(9));
        assert_eq!(read_json_object(deep.as_bytes()), Err("invalid_output"), "nine levels below the object");
        let shallow = format!("{}1{}", "{\"a\":".repeat(8), "}".repeat(8));
        assert!(read_json_object(shallow.as_bytes()).is_ok());
        let big = format!("{{\"s\":\"{}\"}}", "x".repeat(MAX_DATA_BYTES));
        assert_eq!(read_json_object(big.as_bytes()), Err("output_too_large"));
        let many = format!("{{\"a\":[{}]}}", vec!["1"; MAX_VALUES + 1].join(","));
        assert!(read_json_object(many.as_bytes()).is_err());
    }

    #[test]
    fn jitter_stays_within_a_tenth_of_the_interval_and_thirty_seconds() {
        for _ in 0..200 {
            assert!(jitter(Duration::from_secs(60), 0) <= Duration::from_secs(6));
            assert!(jitter(Duration::from_secs(86_400), 0) <= MAX_JITTER);
        }
    }
}
