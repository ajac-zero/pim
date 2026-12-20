//! Pim's Outpost engine in pure Rust.

pub mod browser;
pub mod coding;
pub mod control;
pub mod credentials;
pub mod engine;
pub mod error;
pub mod events;
pub mod exec;
pub mod files;
pub mod journal;
pub mod outpost;
pub mod pairing;
pub mod platform;
pub mod protocol;
pub mod session;
pub mod triggers;
pub mod watch;

/// Milliseconds since the Unix epoch.
pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[cfg(test)]
pub(crate) mod testutil {
    use std::time::{Duration, Instant};

    /// Whether a process has ended: gone, or a zombie that only waits for its parent (here, init) to reap it.
    pub fn process_gone(pid: i32) -> bool {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            // SAFETY: signal 0 only asks whether the process exists.
            let exists = unsafe { libc::kill(pid, 0) } == 0;
            // A zombie only waits to be reaped: `ps` says `Z` for its state (macOS has no /proc).
            let zombie = std::process::Command::new("ps")
                .args(["-o", "stat=", "-p", &pid.to_string()])
                .output()
                .map(|o| String::from_utf8_lossy(&o.stdout).trim_start().starts_with('Z'))
                .unwrap_or(false);
            if !exists || zombie {
                return true;
            }
            if Instant::now() > deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}
