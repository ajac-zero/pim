//! The browser agents use on this computer: the person's Chrome or Chromium, started with a profile of its own, and a relay that carries the
//! space's DevTools messages to it and back. The space drives the page (`packages/server/src/computer-browser.ts`); this side finds, starts and
//! stops the browser, and keeps what the person is doing by hand from being clicked over. [`cdp`] is a small DevTools client of our own for the
//! engine's local use (open, read, click, type, hover, dialogs, screenshots, uploads).

pub mod cdp;

use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tungstenite::{Message, WebSocket};

use crate::error::CallError;

/// Chrome or Chromium where it usually is, or on the `PATH`.
pub fn find_chrome(path_var: Option<&str>, home: Option<&Path>) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if cfg!(target_os = "macos") {
        for app in [
            "Google Chrome.app/Contents/MacOS/Google Chrome",
            "Chromium.app/Contents/MacOS/Chromium",
            "Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
        ] {
            candidates.push(Path::new("/Applications").join(app));
            if let Some(home) = home {
                candidates.push(home.join("Applications").join(app));
            }
        }
    } else {
        for folder in path_var.unwrap_or("").split(':').filter(|f| !f.is_empty()) {
            for name in ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "chrome"] {
                candidates.push(Path::new(folder).join(name));
            }
        }
    }
    candidates.into_iter().find(|c| is_executable(c))
}

fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// How Chrome is started. `--use-mock-keychain` keeps it from asking macOS Keychain for its "Chrome Safe Storage" key, which would put a
/// password prompt in front of the person for a browser nobody opened by hand.
pub fn launch_args(profile: &Path, headful: bool, macos: bool, root: bool) -> Vec<String> {
    let mut args = vec![
        "--remote-debugging-port=0".to_string(),
        "--disable-blink-features=AutomationControlled".into(),
        format!("--user-data-dir={}", profile.display()),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "--password-store=basic".into(),
    ];
    if macos {
        args.push("--use-mock-keychain".into());
    }
    args.push("--disable-dev-shm-usage".into());
    args.push("--window-size=1280,800".into());
    if !headful {
        args.push("--headless=new".into());
    }
    if root {
        args.push("--no-sandbox".into());
    }
    args
}

/// Chrome keeps the cookies of sign-ins that last only "for the session" when it restores the last session on starting, and a browser that was
/// ended without quitting starts as if it had quit.
pub fn keep_sessions(profile: &Path) -> std::io::Result<()> {
    let file = profile.join("Default/Preferences");
    let mut preferences: Value = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}));
    for (section, entries) in [("session", json!({ "restore_on_startup": 1 })), ("profile", json!({ "exit_type": "Normal", "exited_cleanly": true }))] {
        let target = preferences.as_object_mut().unwrap().entry(section).or_insert_with(|| json!({}));
        if !target.is_object() {
            *target = json!({});
        }
        target.as_object_mut().unwrap().extend(entries.as_object().unwrap().clone());
    }
    std::fs::create_dir_all(file.parent().unwrap())?;
    std::fs::write(&file, serde_json::to_vec(&preferences)?)
}

/// A plain GET of a loopback address, for Chrome's DevTools HTTP endpoint.
fn http_get_json(port: u16, path: &str) -> Option<Value> {
    use std::io::{Read, Write};
    let mut stream = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_secs(2)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    stream.write_all(format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").as_bytes()).ok()?;
    // The body is read by its Content-Length, so a browser that keeps the connection open does not make this wait. (Chrome refuses HTTP/1.0.)
    let mut raw = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(split) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&raw[..split]).to_ascii_lowercase();
            let length: usize = head.lines().find_map(|l| l.strip_prefix("content-length:")).and_then(|v| v.trim().parse().ok())?;
            if raw.len() >= split + 4 + length {
                return serde_json::from_slice(&raw[split + 4..split + 4 + length]).ok();
            }
        }
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => {
                let split = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
                return serde_json::from_slice(&raw[split + 4..]).ok();
            }
            Ok(n) => raw.extend_from_slice(&chunk[..n]),
        }
        if raw.len() > 1 << 20 {
            return None;
        }
    }
}

/// A DevTools WebSocket over plain TCP, which Chrome serves on loopback only.
pub fn connect_websocket(url: &str, read_timeout: Duration) -> Result<WebSocket<TcpStream>, CallError> {
    let parsed = url::Url::parse(url).map_err(|_| CallError::new("Chrome gave an address that is not a URL.", "EBROWSER"))?;
    let host = parsed.host_str().unwrap_or("127.0.0.1").to_string();
    let port = parsed.port().unwrap_or(80);
    let stream = TcpStream::connect_timeout(
        &std::net::ToSocketAddrs::to_socket_addrs(&(host.as_str(), port))
            .ok()
            .and_then(|mut a| a.next())
            .ok_or_else(|| CallError::new("Couldn't connect to the browser.", "EBROWSER"))?,
        Duration::from_secs(5),
    )
    .map_err(|_| CallError::new("Couldn't connect to the browser.", "EBROWSER"))?;
    let _ = stream.set_nodelay(true);
    let (mut socket, _) = tungstenite::client(url, stream).map_err(|e| CallError::new(format!("Couldn't connect to the browser: {e}"), "EBROWSER"))?;
    let _ = socket.get_mut().set_read_timeout(Some(read_timeout));
    Ok(socket)
}

/// One DevTools connection the space holds: it sends text, and hears every message and the close.
pub struct BrowserChannel {
    tx: Sender<String>,
    closing: Arc<AtomicBool>,
}

impl BrowserChannel {
    pub fn send(&self, text: String) {
        let _ = self.tx.send(text);
    }

    pub fn close(&self) {
        self.closing.store(true, Ordering::SeqCst);
    }
}

/// Carries messages between a socket and the space until either goes. `on_close` runs once, last.
pub fn relay(mut socket: WebSocket<TcpStream>, on_message: impl Fn(String) + Send + 'static, on_close: impl FnOnce() + Send + 'static) -> BrowserChannel {
    let (tx, rx): (Sender<String>, Receiver<String>) = mpsc::channel();
    let closing = Arc::new(AtomicBool::new(false));
    let flag = closing.clone();
    let _ = socket.get_mut().set_read_timeout(Some(Duration::from_millis(25)));
    std::thread::spawn(move || {
        'run: loop {
            if flag.load(Ordering::SeqCst) {
                let _ = socket.close(None);
                let _ = socket.flush();
                break;
            }
            while let Ok(text) = rx.try_recv() {
                if socket.send(Message::text(text)).is_err() {
                    break 'run;
                }
            }
            match socket.read() {
                Ok(Message::Text(text)) => on_message(text.as_str().to_string()),
                Ok(Message::Close(_)) => break,
                Ok(_) => {}
                Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
                Err(_) => break,
            }
        }
        on_close();
    });
    BrowserChannel { tx, closing }
}

/// The browser of this computer: where it is, how to start it and how to stop it.
pub struct BrowserHost {
    executable: PathBuf,
    profile: PathBuf,
    headful: bool,
    macos: bool,
    child: Mutex<Option<Child>>,
    start_lock: Mutex<()>,
}

impl BrowserHost {
    pub fn new(executable: impl Into<PathBuf>, profile: impl Into<PathBuf>, headful: bool) -> BrowserHost {
        BrowserHost {
            executable: executable.into(),
            profile: profile.into(),
            headful,
            macos: cfg!(target_os = "macos"),
            child: Mutex::new(None),
            start_lock: Mutex::new(()),
        }
    }

    pub fn executable(&self) -> &Path {
        &self.executable
    }

    fn port_file(&self) -> PathBuf {
        self.profile.join("DevToolsActivePort")
    }

    /// The DevTools address of the browser running with the profile, or none when none is.
    pub fn address(&self) -> Option<String> {
        let text = std::fs::read_to_string(self.port_file()).ok()?;
        let port: u16 = text.lines().next()?.trim().parse().ok()?;
        let version = http_get_json(port, "/json/version")?;
        version.get("webSocketDebuggerUrl").and_then(Value::as_str).map(str::to_string)
    }

    pub fn running(&self) -> bool {
        self.address().is_some()
    }

    fn prepare_profile(&self) -> std::io::Result<()> {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(&self.profile)?;
        std::fs::set_permissions(&self.profile, std::fs::Permissions::from_mode(0o700))
    }

    /// The running browser's address, starting it first when it is not running.
    pub fn ensure_started(&self) -> Result<String, CallError> {
        if let Some(address) = self.address() {
            return Ok(address);
        }
        let _one_at_a_time = self.start_lock.lock().unwrap();
        if let Some(address) = self.address() {
            return Ok(address);
        }
        let io = |e: std::io::Error| CallError::new(format!("The browser's profile could not be made: {e}"), "EBROWSER");
        self.prepare_profile().map_err(io)?;
        let _ = std::fs::remove_file(self.port_file());
        keep_sessions(&self.profile).map_err(io)?;
        // SAFETY: geteuid has no preconditions.
        let root = unsafe { libc::geteuid() } == 0;
        let mut command = Command::new(&self.executable);
        command.args(launch_args(&self.profile, self.headful, self.macos, root)).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
        let source: Vec<(String, String)> = std::env::vars().collect();
        command.env_clear().envs(crate::exec::child_env(&source, &[], &[], &self.profile, self.macos));
        let mut child = command.spawn().map_err(|e| CallError::new(format!("The browser could not start: {e}"), "EBROWSER"))?;
        let mut stderr = child.stderr.take();
        *self.child.lock().unwrap() = Some(child);
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if let Some(address) = self.address() {
                // Chrome says nothing more on stderr that anyone needs; the pipe is dropped so it can never fill.
                drop(stderr.take());
                return Ok(address);
            }
            let exited = self.child.lock().unwrap().as_mut().and_then(|c| c.try_wait().ok().flatten());
            if exited.is_some() {
                let mut said = String::new();
                if let Some(mut pipe) = stderr.take() {
                    use std::io::Read;
                    let _ = pipe.read_to_string(&mut said);
                }
                let tail: String = said.chars().rev().take(2000).collect::<Vec<_>>().into_iter().rev().collect();
                return Err(CallError::new(
                    format!("The browser quit as it started: {}", if tail.trim().is_empty() { "it said nothing" } else { tail.trim() }),
                    "EBROWSER",
                ));
            }
            if Instant::now() > deadline {
                self.kill();
                return Err(CallError::new("The browser didn't start within 30 seconds.", "EBROWSER"));
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// A new DevTools connection to the browser, which is started if it is not running.
    pub fn connect(&self, on_message: impl Fn(String) + Send + 'static, on_close: impl FnOnce() + Send + 'static) -> Result<BrowserChannel, CallError> {
        self.prepare_profile().map_err(|e| CallError::new(e.to_string(), "EBROWSER"))?;
        let address = self.ensure_started()?;
        let socket = connect_websocket(&address, Duration::from_millis(25))?;
        Ok(relay(socket, on_message, on_close))
    }

    /// Asks the browser to quit, which saves its profile, and ends it if it has not after a while.
    pub fn stop(&self) {
        if let Some(address) = self.address()
            && let Ok(mut socket) = connect_websocket(&address, Duration::from_millis(200))
        {
            let _ = socket.send(Message::text(json!({ "id": 1, "method": "Browser.close" }).to_string()));
            let deadline = Instant::now() + Duration::from_secs(15);
            while Instant::now() < deadline {
                let exited = self.child.lock().unwrap().as_mut().map(|c| c.try_wait().ok().flatten().is_some());
                if exited.unwrap_or_else(|| !self.running()) {
                    break;
                }
                let _ = socket.read();
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        self.kill();
    }

    fn kill(&self) {
        if let Some(mut child) = self.child.lock().unwrap().take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = std::fs::remove_file(self.port_file());
    }
}

impl Drop for BrowserHost {
    fn drop(&mut self) {
        self.kill();
    }
}

/// The DevTools methods that act on a page. While the person has the browser, a message with one of these is answered with an error instead of
/// being sent to Chrome, so an agent never clicks over what they are doing.
pub fn acts_on_page(method: &str) -> bool {
    [
        "Input.",
        "DOM.setFileInputFiles",
        "Page.navigate",
        "Page.reload",
        "Page.handleJavaScriptDialog",
        "Target.createTarget",
        "Target.closeTarget",
        "Browser.close",
    ]
    .iter()
    .any(|p| method.starts_with(p))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_args_isolate_the_profile_and_keep_macos_keychain_quiet() {
        let args = launch_args(Path::new("/p/profile"), false, true, false);
        assert!(args.contains(&"--user-data-dir=/p/profile".to_string()));
        assert!(args.contains(&"--use-mock-keychain".to_string()));
        assert!(args.contains(&"--password-store=basic".to_string()));
        assert!(args.contains(&"--headless=new".to_string()));
        assert!(args.contains(&"--remote-debugging-port=0".to_string()), "an unpredictable port, found through DevToolsActivePort");
        assert!(!args.contains(&"--no-sandbox".to_string()));
        let linux = launch_args(Path::new("/p"), true, false, true);
        assert!(!linux.contains(&"--use-mock-keychain".to_string()));
        assert!(!linux.contains(&"--headless=new".to_string()), "headful when asked");
        assert!(linux.contains(&"--no-sandbox".to_string()), "as root Chrome refuses to start without it");
    }

    #[test]
    fn chrome_is_found_by_name_on_the_path_and_must_be_executable() {
        use std::os::unix::fs::PermissionsExt;
        if cfg!(target_os = "macos") {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (dir.path().join("a"), dir.path().join("b"));
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(a.join("chromium"), "").unwrap(); // not executable
        std::fs::write(b.join("google-chrome"), "").unwrap();
        std::fs::set_permissions(b.join("google-chrome"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = format!("{}:{}", a.display(), b.display());
        assert_eq!(find_chrome(Some(&path), None), Some(b.join("google-chrome")));
        assert_eq!(find_chrome(Some(&a.display().to_string()), None), None);
        assert_eq!(find_chrome(None, None), None);
    }

    #[test]
    fn the_session_preferences_survive_and_other_preferences_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("Default")).unwrap();
        std::fs::write(dir.path().join("Default/Preferences"), r#"{"session":{"other":1},"profile":{"name":"Ada","exit_type":"Crashed"},"x":2}"#).unwrap();
        keep_sessions(dir.path()).unwrap();
        let after: Value = serde_json::from_slice(&std::fs::read(dir.path().join("Default/Preferences")).unwrap()).unwrap();
        assert_eq!(after["session"], json!({ "other": 1, "restore_on_startup": 1 }));
        assert_eq!(after["profile"], json!({ "name": "Ada", "exit_type": "Normal", "exited_cleanly": true }));
        assert_eq!(after["x"], 2);
        let fresh = tempfile::tempdir().unwrap();
        keep_sessions(fresh.path()).unwrap();
        assert!(fresh.path().join("Default/Preferences").exists());
    }

    #[test]
    fn only_page_acting_methods_are_held_back_from_an_agent() {
        for held in [
            "Input.dispatchMouseEvent",
            "Page.navigate",
            "Page.reload",
            "Target.createTarget",
            "Browser.close",
            "DOM.setFileInputFiles",
            "Page.handleJavaScriptDialog",
        ] {
            assert!(acts_on_page(held), "{held}");
        }
        for free in ["Page.captureScreenshot", "Runtime.evaluate", "DOM.getDocument", "Target.attachToTarget", "Page.enable"] {
            assert!(!acts_on_page(free), "{free}");
        }
    }

    #[test]
    fn a_browser_that_is_not_running_has_no_address() {
        let dir = tempfile::tempdir().unwrap();
        let host = BrowserHost::new("/bin/false", dir.path().join("profile"), false);
        assert_eq!(host.address(), None);
        assert!(!host.running());
        std::fs::create_dir_all(dir.path().join("profile")).unwrap();
        std::fs::write(dir.path().join("profile/DevToolsActivePort"), "1\n/devtools/browser/x").unwrap();
        assert_eq!(host.address(), None, "a leftover port file of a browser that is gone is not a running browser");
    }

    #[test]
    fn a_browser_that_quits_at_start_says_what_it_said() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("fake-chrome");
        std::fs::write(&script, "#!/bin/sh\necho 'no display available' >&2\nexit 1\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let host = BrowserHost::new(&script, dir.path().join("profile"), false);
        let err = host.ensure_started().unwrap_err();
        assert_eq!(err.code.as_deref(), Some("EBROWSER"));
        assert!(err.message.contains("no display available"), "{}", err.message);
        assert!(!host.running());
    }
}
