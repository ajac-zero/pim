//! The browser the space's agents use on this computer: a Chrome or Chromium of their own, started here with a profile folder of its
//! own (never the person's), listening for DevTools on a local port only. The space drives it with `cdp` messages relayed over the
//! Outpost's connection (`pim-computer`'s `browser_*` calls); `driver` is the same driving done from Rust.

pub mod cdp;
pub mod driver;

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::control::OsKind;
use crate::env;
use crate::error::{CallError, CallResult};

/// How long Chrome has to say where it listens.
const START_TIMEOUT: Duration = Duration::from_secs(20);

/// The flags Chrome is started with. `--use-mock-keychain` keeps it from asking for the person's login keychain (macOS prompts for it
/// for any new profile), and the profile is the agents' own.
pub fn launch_flags(profile: &Path, headful: bool, is_root: bool) -> Vec<String> {
    let mut flags = vec![
        "--remote-debugging-port=0".to_string(),
        "--remote-debugging-address=127.0.0.1".to_string(),
        "--disable-blink-features=AutomationControlled".to_string(),
        format!("--user-data-dir={}", profile.display()),
        "--no-first-run".to_string(),
        "--no-default-browser-check".to_string(),
        "--password-store=basic".to_string(),
        "--use-mock-keychain".to_string(),
        "--disable-dev-shm-usage".to_string(),
        "--window-size=1280,800".to_string(),
    ];
    if !headful {
        flags.push("--headless=new".into());
    }
    if is_root {
        flags.push("--no-sandbox".into());
    }
    flags
}

/// Finds Chrome or Chromium: `PIM_CHROME` first, then the usual places.
pub fn find_chrome(os: OsKind, home: &Path) -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os("PIM_CHROME").map(PathBuf::from).filter(|p| p.is_file()) {
        return Some(explicit);
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if os == OsKind::Macos {
        for app in ["Google Chrome", "Chromium", "Google Chrome Canary"] {
            candidates.push(PathBuf::from(format!("/Applications/{app}.app/Contents/MacOS/{app}")));
            candidates.push(home.join(format!("Applications/{app}.app/Contents/MacOS/{app}")));
        }
    }
    let names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"];
    for dir in std::env::var("PATH").unwrap_or_default().split(':').filter(|d| !d.is_empty()) {
        candidates.extend(names.iter().map(|n| Path::new(dir).join(n)));
    }
    candidates.into_iter().find(|p| is_executable(p))
}

fn is_executable(path: &Path) -> bool {
    fs::metadata(path).map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false)
}

/// What a running Chrome says about itself in its profile folder: the port it listens on and the path of its browser socket.
pub fn parse_active_port(text: &str) -> Option<String> {
    let mut lines = text.lines();
    let port: u16 = lines.next()?.trim().parse().ok()?;
    let path = lines.next()?.trim();
    (port > 0 && path.starts_with('/')).then(|| format!("ws://127.0.0.1:{port}{path}"))
}

struct Running {
    child: Child,
    ws_url: String,
}

/// The one Chrome of this Outpost, started when first wanted.
pub struct BrowserHost {
    executable: PathBuf,
    profile: PathBuf,
    headful: bool,
    os: OsKind,
    running: Mutex<Option<Running>>,
}

impl BrowserHost {
    pub fn new(executable: PathBuf, profile: PathBuf, headful: bool, os: OsKind) -> BrowserHost {
        BrowserHost { executable, profile, headful, os, running: Mutex::new(None) }
    }

    pub fn executable(&self) -> &Path {
        &self.executable
    }

    pub fn is_running(&self) -> bool {
        let mut running = self.running.lock().unwrap_or_else(|e| e.into_inner());
        match running.as_mut() {
            Some(r) => matches!(r.child.try_wait(), Ok(None)),
            None => false,
        }
    }

    /// The DevTools address of the running Chrome, starting it first when it is not running.
    pub fn ensure_running(&self) -> CallResult<String> {
        let mut running = self.running.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(r) = running.as_mut() {
            if matches!(r.child.try_wait(), Ok(None)) {
                return Ok(r.ws_url.clone());
            }
            *running = None;
        }
        fs::create_dir_all(&self.profile).map_err(|e| CallError::io(&e, "browser profile"))?;
        fs::set_permissions(&self.profile, fs::Permissions::from_mode(0o700)).map_err(|e| CallError::io(&e, "browser profile"))?;
        // A port file left by an earlier run would send us to a Chrome that is gone.
        let port_file = self.profile.join("DevToolsActivePort");
        let _ = fs::remove_file(&port_file);
        let source = env::host_env();
        let child_env = env::child_env(&source, self.os, &Default::default(), &[]);
        let is_root = unsafe { libc::geteuid() } == 0;
        let mut child = Command::new(&self.executable)
            .args(launch_flags(&self.profile, self.headful, is_root))
            .env_clear()
            .envs(&child_env)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            // Its own group, so stopping it takes its helpers and nothing else.
            .process_group(0)
            .spawn()
            .map_err(|e| CallError::new("ENOENT", format!("Could not start the browser {}: {e}", self.executable.display())))?;
        let deadline = Instant::now() + START_TIMEOUT;
        loop {
            if let Some(url) = fs::read_to_string(&port_file).ok().as_deref().and_then(parse_active_port) {
                *running = Some(Running { child, ws_url: url.clone() });
                return Ok(url);
            }
            if let Ok(Some(status)) = child.try_wait() {
                return Err(CallError::plain(format!("The browser exited while starting ({status})")));
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                return Err(CallError::plain("The browser did not start listening in time"));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// Closes Chrome and its helpers.
    pub fn stop(&self) {
        let taken = self.running.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(mut r) = taken {
            let pgid = r.child.id() as i32;
            // The leader is unreaped here, so this group is still ours.
            crate::exec::signal_group(pgid, libc::SIGTERM);
            let deadline = Instant::now() + Duration::from_secs(3);
            while Instant::now() < deadline {
                if matches!(r.child.try_wait(), Ok(Some(_))) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            crate::exec::signal_group(pgid, libc::SIGKILL);
            let _ = r.child.wait();
        }
    }
}

impl Drop for BrowserHost {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chrome_is_started_with_its_own_profile_and_a_mock_keychain() {
        let flags = launch_flags(Path::new("/p/profile"), false, false);
        for want in [
            "--use-mock-keychain",
            "--user-data-dir=/p/profile",
            "--remote-debugging-port=0",
            "--remote-debugging-address=127.0.0.1",
            "--headless=new",
            "--no-first-run",
        ] {
            assert!(flags.iter().any(|f| f == want), "{want} in {flags:?}");
        }
        assert!(!flags.iter().any(|f| f == "--no-sandbox"));
        let headful_root = launch_flags(Path::new("/p"), true, true);
        assert!(!headful_root.iter().any(|f| f.starts_with("--headless")) && headful_root.iter().any(|f| f == "--no-sandbox"));
    }

    #[test]
    fn the_port_file_gives_the_browser_socket() {
        assert_eq!(parse_active_port("9222\n/devtools/browser/abc-123\n").as_deref(), Some("ws://127.0.0.1:9222/devtools/browser/abc-123"));
        assert_eq!(parse_active_port("0\n/devtools/browser/x"), None);
        assert_eq!(parse_active_port("9222\n"), None);
        assert_eq!(parse_active_port("nope\n/x"), None);
    }
}
