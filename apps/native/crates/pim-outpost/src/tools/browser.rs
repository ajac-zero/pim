//! The browser: Chrome or Chromium run by the Outpost with a profile of its own (never the person's), and the two ways
//! of using it.
//!
//! **The relay.** The server drives the browser itself: `browser_connect` opens a DevTools connection on a numbered
//! channel, and the server's DevTools messages then travel as `cdp` frames in both directions. [`BrowserHost`] starts
//! Chrome and gives each channel its socket; [`Channels`] is the per-connection bookkeeping, including who has the
//! browser (the person taking it over refuses the agent's input until they hand it back).
//!
//! **The local driver.** [`BrowserSession`] is a small Rust DevTools driver with the browser tools themselves (open,
//! read, click, type, hover, dialog, screenshot, upload, close), for the app's own use and for checking the browser
//! end to end without a server.

use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::net::{TcpStream, ToSocketAddrs};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Value, json};
use tungstenite::Message;

use super::cdp::{CdpClient, http_get_json};
use crate::control::kill_group;
use crate::error::{CallError, CallResult};
use crate::paths;
use crate::shellenv;

const START_TIMEOUT: Duration = Duration::from_secs(30);
pub const IDLE_QUIT: Duration = Duration::from_secs(30 * 60);

/// Where Chrome or Chromium is, as the person's own copy: on macOS in the Applications folders, elsewhere on the PATH.
pub fn find_chrome(env: &BTreeMap<String, String>, home: &Path, macos: bool) -> Option<PathBuf> {
    find_chrome_in(env, home, macos, Path::new("/Applications"))
}

/// [`find_chrome`] with the system's Applications folder named, so a test does not depend on what the host has installed.
pub fn find_chrome_in(env: &BTreeMap<String, String>, home: &Path, macos: bool, system_apps: &Path) -> Option<PathBuf> {
    if let Some(named) = env.get("PIM_CHROME").filter(|p| !p.is_empty()) {
        let path = PathBuf::from(named);
        if is_executable(&path) {
            return Some(path);
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if macos {
        for app in [
            "Google Chrome.app/Contents/MacOS/Google Chrome",
            "Chromium.app/Contents/MacOS/Chromium",
            "Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
        ] {
            candidates.push(system_apps.join(app));
            candidates.push(home.join("Applications").join(app));
        }
        // Chrome first in each folder, Canary last: keep the order above, but a home copy never beats /Applications.
        candidates.sort_by_key(|p| p.starts_with(home) as u8 + p.to_string_lossy().contains("Canary") as u8 * 2);
    } else {
        for dir in env.get("PATH").map(String::as_str).unwrap_or("").split(':').filter(|d| !d.is_empty()) {
            for name in ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "chrome"] {
                candidates.push(Path::new(dir).join(name));
            }
        }
    }
    candidates.into_iter().find(|p| is_executable(p))
}

fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false)
}

/// Chrome's launch flags. `--use-mock-keychain` (with `--password-store=basic`) keeps macOS from asking the person to
/// unlock the login Keychain for the browser's own cookie encryption key.
pub fn launch_args(profile: &Path, headful: bool, macos: bool, root: bool) -> Vec<String> {
    let mut args = vec![
        "--remote-debugging-port=0".to_string(),
        "--disable-blink-features=AutomationControlled".into(),
        format!("--user-data-dir={}", profile.display()),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "--password-store=basic".into(),
        "--disable-dev-shm-usage".into(),
        "--window-size=1280,800".into(),
    ];
    if macos {
        args.insert(6, "--use-mock-keychain".into());
    }
    if !headful {
        args.push("--headless=new".into());
    }
    if root {
        args.push("--no-sandbox".into());
    }
    args
}

struct HostState {
    child: Option<Child>,
    connections: usize,
    idle_since: Option<Instant>,
}

/// Chrome as the Outpost runs it: one browser, started on first use with the app's own profile folder.
pub struct BrowserHost {
    executable: Option<PathBuf>,
    profile: PathBuf,
    headful: bool,
    macos: bool,
    /// A DevTools socket that already exists, which is used as it is: for tests.
    fixed_endpoint: Option<String>,
    state: Mutex<HostState>,
    start: Mutex<()>,
}

impl BrowserHost {
    pub fn new(executable: Option<PathBuf>, profile: PathBuf, headful: bool) -> Arc<BrowserHost> {
        Arc::new(BrowserHost {
            executable,
            profile,
            headful,
            macos: cfg!(target_os = "macos"),
            fixed_endpoint: None,
            state: Mutex::new(HostState { child: None, connections: 0, idle_since: None }),
            start: Mutex::new(()),
        })
    }

    pub fn with_endpoint(endpoint: &str) -> Arc<BrowserHost> {
        Arc::new(BrowserHost {
            executable: None,
            profile: PathBuf::new(),
            headful: false,
            macos: false,
            fixed_endpoint: Some(endpoint.to_string()),
            state: Mutex::new(HostState { child: None, connections: 0, idle_since: None }),
            start: Mutex::new(()),
        })
    }

    pub fn executable(&self) -> Option<&Path> {
        self.executable.as_deref()
    }

    pub fn available(&self) -> bool {
        self.fixed_endpoint.is_some() || self.executable.is_some()
    }

    /// The DevTools address of the browser running with the profile, when one is.
    fn running_endpoint(&self) -> Option<String> {
        if let Some(fixed) = &self.fixed_endpoint {
            return Some(fixed.clone());
        }
        let text = std::fs::read_to_string(self.profile.join("DevToolsActivePort")).ok()?;
        let port: u16 = text.lines().next()?.trim().parse().ok()?;
        let version = http_get_json("127.0.0.1", port, "/json/version", Duration::from_secs(2)).ok()?;
        version.get("webSocketDebuggerUrl").and_then(Value::as_str).map(str::to_string)
    }

    pub fn running(&self) -> bool {
        self.running_endpoint().is_some()
    }

    fn ensure_started(&self) -> CallResult<String> {
        let executable = match (&self.executable, &self.fixed_endpoint) {
            (_, Some(fixed)) => return Ok(fixed.clone()),
            (Some(executable), None) => executable.clone(),
            (None, None) => {
                return Err(CallError::new(
                    "This computer has no browser: install Google Chrome or Chromium, or name one with PIM_CHROME, and restart.",
                    "ENOSYS",
                ));
            }
        };
        let _only_one_start = self.start.lock().unwrap();
        if let Some(endpoint) = self.running_endpoint() {
            return Ok(endpoint);
        }
        paths::ensure_private_dir(&self.profile).map_err(|e| CallError::new(format!("The browser's profile folder could not be made: {e}"), "EBROWSER"))?;
        let _ = std::fs::remove_file(self.profile.join("DevToolsActivePort"));
        // SAFETY: geteuid has no preconditions.
        let root = unsafe { libc::geteuid() } == 0;
        let args = launch_args(&self.profile, self.headful, self.macos, root);
        let env = shellenv::child_env(&shellenv::process_env(), &self.profile, &BTreeMap::new(), &[]);
        // Chrome is chatty on stderr: into a file in the profile (a pipe nobody reads would stop it), read only when it fails to start.
        let log_path = self.profile.join("browser.log");
        let log = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(&log_path)
            .map_err(|e| CallError::new(format!("The browser's log could not be made: {e}"), "EBROWSER"))?;
        let mut command = Command::new(&executable);
        command.args(&args).env_clear().envs(&env).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::from(log));
        command.process_group(0);
        let mut child = command.spawn().map_err(|e| CallError::new(format!("The browser could not start: {e}"), "EBROWSER"))?;
        let started = Instant::now();
        loop {
            if let Some(endpoint) = self.running_endpoint() {
                self.state.lock().unwrap().child = Some(child);
                return Ok(endpoint);
            }
            if let Ok(Some(status)) = child.try_wait() {
                let said = std::fs::read_to_string(&log_path).unwrap_or_default();
                let tail: String = said.chars().rev().take(500).collect::<Vec<_>>().into_iter().rev().collect();
                return Err(CallError::new(
                    format!("The browser quit as it started ({status}): {}", if tail.trim().is_empty() { "it said nothing" } else { tail.trim() }),
                    "EBROWSER",
                ));
            }
            if started.elapsed() > START_TIMEOUT {
                kill_group(child.id() as i32, libc::SIGKILL);
                let _ = child.wait();
                return Err(CallError::new("The browser didn't start within 30 seconds.", "EBROWSER"));
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Opens a DevTools connection of its own: what the browser says goes to `on_message`, and `on_close` runs once when
    /// the connection ends, from either side.
    pub fn connect(self: &Arc<BrowserHost>, on_message: impl Fn(String) + Send + 'static, on_close: impl Fn() + Send + 'static) -> CallResult<BrowserLink> {
        let endpoint = self.ensure_started()?;
        let url = url::Url::parse(&endpoint).map_err(|e| CallError::new(e.to_string(), "EBROWSER"))?;
        let host = url.host_str().unwrap_or("127.0.0.1").to_string();
        let port = url.port_or_known_default().unwrap_or(80);
        let address = (host.as_str(), port)
            .to_socket_addrs()
            .ok()
            .and_then(|mut a| a.next())
            .ok_or_else(|| CallError::new("Couldn't connect to the browser.", "EBROWSER"))?;
        let stream =
            TcpStream::connect_timeout(&address, Duration::from_secs(10)).map_err(|_| CallError::new("Couldn't connect to the browser.", "EBROWSER"))?;
        let _ = stream.set_nodelay(true);
        let (mut socket, _) = tungstenite::client(endpoint.as_str(), stream).map_err(|_| CallError::new("Couldn't connect to the browser.", "EBROWSER"))?;
        let _ = socket.get_mut().set_read_timeout(Some(Duration::from_millis(20)));
        {
            let mut state = self.state.lock().unwrap();
            state.connections += 1;
            state.idle_since = None;
        }
        let (tx, rx): (Sender<Option<String>>, Receiver<Option<String>>) = mpsc::channel();
        let host_ref = self.clone();
        std::thread::spawn(move || {
            'pump: loop {
                loop {
                    match rx.try_recv() {
                        Ok(Some(text)) => {
                            if socket.send(Message::text(text)).is_err() {
                                break 'pump;
                            }
                        }
                        Ok(None) => break 'pump,
                        Err(mpsc::TryRecvError::Empty) => break,
                        Err(mpsc::TryRecvError::Disconnected) => break 'pump,
                    }
                }
                match socket.read() {
                    Ok(Message::Text(text)) => on_message(text.as_str().to_string()),
                    Ok(Message::Close(_)) => break,
                    Ok(_) => {}
                    Err(tungstenite::Error::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                    Err(_) => break,
                }
            }
            let _ = socket.close(None);
            let _ = socket.flush();
            host_ref.connection_closed();
            on_close();
        });
        Ok(BrowserLink { tx })
    }

    fn connection_closed(&self) {
        let mut state = self.state.lock().unwrap();
        state.connections = state.connections.saturating_sub(1);
        if state.connections == 0 && !self.headful {
            state.idle_since = Some(Instant::now());
        }
    }

    /// Quits a browser nobody has used for a while. Called about once a second.
    pub fn tick(&self) -> bool {
        let idle = {
            let state = self.state.lock().unwrap();
            state.connections == 0 && state.idle_since.is_some_and(|since| since.elapsed() >= IDLE_QUIT)
        };
        if idle {
            self.stop();
        }
        idle
    }

    /// Asks the browser to quit (it saves its profile, cookies and all) and ends it if it has not after a while.
    pub fn stop(&self) {
        if self.fixed_endpoint.is_some() {
            return;
        }
        let endpoint = self.running_endpoint();
        let child = self.state.lock().unwrap().child.take();
        if let Some(endpoint) = endpoint
            && let Ok(client) = CdpClient::connect(&endpoint)
        {
            let _ = client.call("Browser.close", Value::Null, None, Duration::from_secs(2));
            client.close();
        }
        if let Some(mut child) = child {
            let began = Instant::now();
            while began.elapsed() < Duration::from_secs(15) && child.try_wait().ok().flatten().is_none() {
                std::thread::sleep(Duration::from_millis(100));
            }
            if child.try_wait().ok().flatten().is_none() {
                kill_group(child.id() as i32, libc::SIGKILL);
                let _ = child.wait();
            }
        }
        let _ = std::fs::remove_file(self.profile.join("DevToolsActivePort"));
        self.state.lock().unwrap().idle_since = None;
    }
}

pub struct BrowserLink {
    tx: Sender<Option<String>>,
}

impl BrowserLink {
    pub fn send(&self, text: String) {
        let _ = self.tx.send(Some(text));
    }
    pub fn close(&self) {
        let _ = self.tx.send(None);
    }
}

struct Channel {
    id: u64,
    link: BrowserLink,
    scope: String,
    /// A viewer (the person watching the page) is never refused; an agent's channel is, while the person has the browser.
    viewer: bool,
}

/// The per-connection browser bookkeeping behind `browser_connect`, `browser_disconnect`, `browser_stop`,
/// `browser_status`, `browser_control` and the `cdp` frames.
pub struct Channels {
    host: Arc<BrowserHost>,
    inner: Arc<Mutex<ChannelsInner>>,
    send: Arc<dyn Fn(String) + Send + Sync>,
}

struct ChannelsInner {
    next: u64,
    channels: BTreeMap<String, Channel>,
    /// The scopes a person has taken over, and the viewer channel that took each.
    owners: BTreeMap<String, u64>,
}

const USER_CONTROLLED: &str = "browser_user_controlled The person is using this browser. Wait until they hand back control.";

/// The DevTools methods that act on a page: an agent's are refused while the person has the browser.
pub fn is_input_method(method: &str) -> bool {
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

impl Channels {
    pub fn new(host: Arc<BrowserHost>, send: Arc<dyn Fn(String) + Send + Sync>) -> Channels {
        Channels { host, inner: Arc::new(Mutex::new(ChannelsInner { next: 1, channels: BTreeMap::new(), owners: BTreeMap::new() })), send }
    }

    fn close_key(&self, key: &str) {
        let mut inner = self.inner.lock().unwrap();
        if let Some(channel) = inner.channels.remove(key) {
            inner.owners.retain(|_, owner| *owner != channel.id);
            channel.link.close();
        }
    }

    pub fn close_all(&self) {
        let keys: Vec<String> = self.inner.lock().unwrap().channels.keys().cloned().collect();
        for key in keys {
            self.close_key(&key);
        }
    }

    /// Closes the channels an agent holds (not a person's viewers): what Stop does to the browser.
    pub fn close_agents(&self) {
        let keys: Vec<String> = self.inner.lock().unwrap().channels.iter().filter(|(_, c)| !c.viewer).map(|(k, _)| k.clone()).collect();
        for key in keys {
            self.close_key(&key);
        }
    }

    pub fn len(&self) -> usize {
        self.inner.lock().unwrap().channels.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// One `browser_*` call.
    pub fn call(&self, op: &str, args: &Value) -> CallResult {
        let thread = args.get("thread").and_then(Value::as_str).filter(|t| !t.is_empty());
        let agent = args.get("agent").and_then(Value::as_str).filter(|t| !t.is_empty());
        let key = thread.unwrap_or("").to_string();
        match op {
            "browser_control" => {
                let channel = args.get("channel").and_then(Value::as_u64).unwrap_or(0);
                let mut inner = self.inner.lock().unwrap();
                if !inner.channels.values().any(|c| c.id == channel && c.viewer) {
                    return Err(CallError::new("Browser viewer disconnected", "EBROWSER"));
                }
                let owner = inner.owners.get("").copied();
                match args.get("mode").and_then(Value::as_str) {
                    Some("user") => {
                        if owner.is_some_and(|o| o != channel) {
                            return Err(CallError::new("browser_user_controlled Another viewer has control", "EBUSY"));
                        }
                        inner.owners.insert(String::new(), channel);
                    }
                    Some("agent") => {
                        if owner == Some(channel) {
                            inner.owners.remove("");
                        }
                    }
                    _ => return Err(CallError::new("Browser control mode must be user or agent", "EINVAL")),
                }
                Ok(json!({ "userControlled": inner.owners.get("") == Some(&channel) }))
            }
            "browser_assert_control" | "browser_stop" if args.get("user").and_then(Value::as_bool) != Some(true) || op == "browser_assert_control" => {
                if self.inner.lock().unwrap().owners.contains_key("") {
                    return Err(CallError::new(USER_CONTROLLED, "EBUSY"));
                }
                if op == "browser_assert_control" {
                    return Ok(Value::Null);
                }
                self.stop(&key);
                Ok(Value::Null)
            }
            "browser_status" => Ok(json!({ "available": self.host.available(), "running": self.host.running() })),
            _ if !self.host.available() => Err(CallError::new(
                "This computer has no browser: install Google Chrome or Chromium there, or name one with PIM_CHROME, and restart.",
                "ENOSYS",
            )),
            "browser_connect" => {
                self.close_key(&key);
                let id = {
                    let mut inner = self.inner.lock().unwrap();
                    let id = inner.next;
                    inner.next += 1;
                    id
                };
                let (send, inner) = (self.send.clone(), self.inner.clone());
                let message_key = key.clone();
                let close_key = key.clone();
                let (close_send, close_inner) = (self.send.clone(), self.inner.clone());
                let link = self.host.connect(
                    move |data| {
                        if inner.lock().unwrap().channels.get(&message_key).is_some_and(|c| c.id == id) {
                            send(json!({ "type": "cdp", "channel": id, "data": data }).to_string());
                        }
                    },
                    move || {
                        let mut inner = close_inner.lock().unwrap();
                        if inner.channels.get(&close_key).is_none_or(|c| c.id != id) {
                            return;
                        }
                        inner.channels.remove(&close_key);
                        inner.owners.retain(|_, owner| *owner != id);
                        drop(inner);
                        close_send(json!({ "type": "cdp_closed", "channel": id }).to_string());
                    },
                )?;
                self.inner.lock().unwrap().channels.insert(key.clone(), Channel { id, link, scope: String::new(), viewer: agent.is_none() });
                Ok(json!({ "channel": id }))
            }
            "browser_disconnect" => {
                let wanted = args.get("channel").and_then(Value::as_u64);
                let found = self.inner.lock().unwrap().channels.iter().find(|(_, c)| Some(c.id) == wanted).map(|(k, _)| k.clone());
                if let Some(found) = found {
                    self.close_key(&found);
                }
                Ok(Value::Null)
            }
            "browser_stop" => {
                // a person's own stop (`user: true`)
                self.stop(&key);
                Ok(Value::Null)
            }
            other => Err(CallError::new(format!("This computer doesn't know the call {other}. Update Pim."), "ENOSYS")),
        }
    }

    fn stop(&self, key: &str) {
        self.close_key(key);
        self.host.stop();
    }

    /// A `cdp` frame from the server: DevTools text for the channel it names. A viewer's frames always go through; an
    /// agent's act on the page only while the person does not have the browser.
    pub fn frame(&self, channel: u64, data: &str) {
        let inner = self.inner.lock().unwrap();
        let Some(open) = inner.channels.values().find(|c| c.id == channel) else { return };
        let Ok(command) = serde_json::from_str::<Value>(data) else { return };
        if !command.is_object() {
            return;
        }
        let method = command.get("method").and_then(Value::as_str).unwrap_or("");
        if !open.viewer && inner.owners.contains_key(&open.scope) && is_input_method(method) {
            (self.send)(json!({ "type": "cdp", "channel": channel, "data": json!({ "id": command.get("id"), "sessionId": command.get("sessionId"), "error": { "code": -32000, "message": USER_CONTROLLED } }).to_string() }).to_string());
            return;
        }
        open.link.send(data.to_string());
    }
}

// ---- the local driver ----

/// A page as the person or model reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageView {
    pub url: String,
    pub title: String,
    pub text: String,
}

/// Reads the page into lines of text, numbering what can be clicked or typed into as `[12 button “Search”]`. It is the
/// script the server runs for `browserRead`, so numbers mean the same in both.
const READ_PAGE: &str = r##"(([first, max]) => {
	let next = first;
	const lines = [];
	let line = "";
	let size = 0;
	const INTERACTIVE = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],[contenteditable=""],[contenteditable=true]';
	const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|BR|DD|DETAILS|DIV|DL|DT|FIELDSET|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TBODY|TD|TFOOT|TH|THEAD|TR|UL)$/;
	const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|CANVAS|IFRAME|HEAD|META|LINK)$/;
	const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
	const flush = () => { const text = clean(line); line = ""; if (!text || size > max) return; lines.push(text); size += text.length + 1; };
	const visible = (el) => (el.checkVisibility ? el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) : true) && el.getAttribute("aria-hidden") !== "true";
	const nameOf = (el) => clean(el.getAttribute("aria-label") || (el.labels && el.labels[0] && el.labels[0].innerText) || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || el.innerText || el.value).slice(0, 80);
	const roleOf = (el) => {
		const role = el.getAttribute("role");
		if (role) return role;
		const tag = el.tagName;
		if (tag === "A") return "link";
		if (tag === "SELECT") return "select";
		if (tag === "TEXTAREA") return "textbox";
		if (tag === "SUMMARY") return "button";
		if (tag === "INPUT") {
			const type = (el.getAttribute("type") || "text").toLowerCase();
			if (["checkbox", "radio"].includes(type)) return type;
			if (["button", "submit", "reset", "image"].includes(type)) return "button";
			return type === "text" ? "textbox" : type + " field";
		}
		if (el.isContentEditable) return "textbox";
		return tag.toLowerCase();
	};
	const refOf = (el) => { let ref = el.getAttribute("data-pim-ref"); if (!ref) { ref = String(next++); el.setAttribute("data-pim-ref", ref); } return ref; };
	const token = (el, control = el) => {
		const role = roleOf(control);
		let token = "[" + refOf(el) + " " + role + " “" + nameOf(el) + "”";
		if (role === "checkbox" || role === "radio") token += control.checked ? " checked" : "";
		else if (control.tagName === "SELECT") token += " = “" + clean(control.selectedOptions[0] && control.selectedOptions[0].text) + "”";
		else if ((control.tagName === "INPUT" || control.tagName === "TEXTAREA") && control.value && control.type !== "password") token += " = “" + clean(control.value).slice(0, 80) + "”";
		return token + "]";
	};
	const walk = (node) => {
		for (const child of node.childNodes) {
			if (size > max) return;
			if (child.nodeType === 3) { line += child.textContent; continue; }
			if (child.nodeType !== 1 || SKIP.test(child.tagName) || !visible(child)) continue;
			if (child.tagName === "LABEL" && child.control && !visible(child.control)) { line += " " + token(child, child.control) + " "; continue; }
			if (child.matches(INTERACTIVE)) { line += " " + token(child) + " "; continue; }
			if (child.tagName === "IMG") { const alt = clean(child.getAttribute("alt")); if (alt) line += " (image: " + alt + ") "; continue; }
			const block = BLOCK.test(child.tagName);
			if (block) flush();
			if (/^H[1-6]$/.test(child.tagName)) line += "#".repeat(Number(child.tagName[1])) + " ";
			if (child.tagName === "LI") line += "- ";
			walk(child.shadowRoot || child);
			if (block) flush();
		}
	};
	walk(document.body || document.documentElement);
	flush();
	return { text: lines.join("\n"), truncated: size > max, next };
})"##;

const MAX_PAGE_CHARS: u64 = 12_000;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);

/// One page of the browser, driven over DevTools.
pub struct BrowserSession {
    cdp: CdpClient,
    session: String,
    target: String,
    next_ref: Mutex<u64>,
}

impl BrowserSession {
    /// Opens a page of its own in the browser at `endpoint` (its `webSocketDebuggerUrl`).
    pub fn attach(endpoint: &str) -> CallResult<BrowserSession> {
        let cdp = CdpClient::connect(endpoint).map_err(|e| CallError::new(format!("Couldn't connect to the browser: {e}"), "EBROWSER"))?;
        let wrap = |e: super::cdp::CdpError| CallError::new(e.to_string(), "EBROWSER");
        let target = cdp.call("Target.createTarget", json!({ "url": "about:blank" }), None, COMMAND_TIMEOUT).map_err(wrap)?["targetId"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        let session = cdp.call("Target.attachToTarget", json!({ "targetId": target, "flatten": true }), None, COMMAND_TIMEOUT).map_err(wrap)?["sessionId"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        for domain in ["Page.enable", "Runtime.enable", "DOM.enable"] {
            cdp.call(domain, Value::Null, Some(&session), COMMAND_TIMEOUT).map_err(wrap)?;
        }
        Ok(BrowserSession { cdp, session, target, next_ref: Mutex::new(1) })
    }

    fn command(&self, method: &str, params: Value) -> CallResult {
        self.cdp.call(method, params, Some(&self.session), COMMAND_TIMEOUT).map_err(|e| CallError::new(e.to_string(), "EBROWSER"))
    }

    fn evaluate(&self, expression: &str) -> CallResult {
        let r = self.command("Runtime.evaluate", json!({ "expression": expression, "returnByValue": true, "awaitPromise": true }))?;
        if let Some(exception) = r.get("exceptionDetails") {
            return Err(CallError::new(
                format!("The page script failed: {}", exception["exception"]["description"].as_str().or(exception["text"].as_str()).unwrap_or("unknown")),
                "EBROWSER",
            ));
        }
        Ok(r["result"]["value"].clone())
    }

    /// Goes to `url` and reads the page.
    pub fn open(&self, url: &str) -> CallResult<PageView> {
        let parsed = url::Url::parse(url).map_err(|_| CallError::new(format!("“{url}” is not an address."), "EINVAL"))?;
        if !matches!(parsed.scheme(), "http" | "https" | "data" | "about") {
            return Err(CallError::new("Only http, https and data addresses can be opened.", "EINVAL"));
        }
        let r = self.command("Page.navigate", json!({ "url": url }))?;
        if let Some(error) = r.get("errorText").and_then(Value::as_str) {
            return Err(CallError::new(format!("The page did not load: {error}"), "EBROWSER"));
        }
        self.settle();
        self.read()
    }

    fn settle(&self) {
        // the load event may have fired before this looked; the document's own state is the truth
        let began = Instant::now();
        while began.elapsed() < Duration::from_secs(10) {
            if self.evaluate("document.readyState").map(|v| v == "complete").unwrap_or(false) {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// The page as text, with its buttons and fields numbered.
    pub fn read(&self) -> CallResult<PageView> {
        let first = *self.next_ref.lock().unwrap();
        let r = self.evaluate(&format!("({READ_PAGE})([{first}, {MAX_PAGE_CHARS}])"))?;
        if let Some(next) = r["next"].as_u64() {
            *self.next_ref.lock().unwrap() = next;
        }
        Ok(PageView {
            url: self.evaluate("location.href")?.as_str().unwrap_or("").into(),
            title: self.evaluate("document.title")?.as_str().unwrap_or("").into(),
            text: r["text"].as_str().unwrap_or("").into(),
        })
    }

    /// Scrolls the element numbered `reference` into view and gives its centre.
    fn point_of(&self, reference: u64) -> CallResult<(f64, f64)> {
        let script = format!(
            r#"(() => {{ const el = document.querySelector('[data-pim-ref="{reference}"]'); if (!el) return null;
            el.scrollIntoView({{ block: "center", inline: "center", behavior: "instant" }});
            const b = el.getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; }})()"#
        );
        let point = self.evaluate(&script)?;
        match (point.get(0).and_then(Value::as_f64), point.get(1).and_then(Value::as_f64)) {
            (Some(x), Some(y)) => Ok((x, y)),
            _ => Err(CallError::new(format!("There is no element {reference} on the page: read it again."), "ENOENT")),
        }
    }

    fn mouse(&self, kind: &str, x: f64, y: f64, button: &str, clicks: u32) -> CallResult<()> {
        self.command("Input.dispatchMouseEvent", json!({ "type": kind, "x": x, "y": y, "button": button, "clickCount": clicks }))?;
        Ok(())
    }

    pub fn hover(&self, reference: u64) -> CallResult<()> {
        let (x, y) = self.point_of(reference)?;
        self.mouse("mouseMoved", x, y, "none", 0)
    }

    pub fn click(&self, reference: u64) -> CallResult<()> {
        let (x, y) = self.point_of(reference)?;
        self.mouse("mouseMoved", x, y, "none", 0)?;
        self.mouse("mousePressed", x, y, "left", 1)?;
        self.mouse("mouseReleased", x, y, "left", 1)
    }

    /// Replaces what the field holds with `text`; `submit` presses Enter after it.
    pub fn type_text(&self, reference: u64, text: &str, submit: bool) -> CallResult<()> {
        let focus = format!(
            r#"(() => {{ const el = document.querySelector('[data-pim-ref="{reference}"]'); if (!el) return false; el.focus();
            if (el.select) el.select(); else {{ const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }} return true; }})()"#
        );
        if self.evaluate(&focus)? != json!(true) {
            return Err(CallError::new(format!("There is no element {reference} on the page: read it again."), "ENOENT"));
        }
        self.command("Input.insertText", json!({ "text": text }))?;
        if submit {
            for kind in ["keyDown", "keyUp"] {
                self.command(
                    "Input.dispatchKeyEvent",
                    json!({ "type": kind, "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13, "text": if kind == "keyDown" { "\r" } else { "" } }),
                )?;
            }
        }
        Ok(())
    }

    /// The dialog (alert, confirm, prompt) the page has open, if one is: its kind and message.
    pub fn pending_dialog(&self, wait: Duration) -> Option<(String, String)> {
        let opening = self.cdp.wait_event("Page.javascriptDialogOpening", Some(&self.session), wait)?;
        Some((opening["type"].as_str().unwrap_or("alert").into(), opening["message"].as_str().unwrap_or("").into()))
    }

    pub fn dialog(&self, accept: bool, prompt_text: Option<&str>) -> CallResult<()> {
        let mut params = json!({ "accept": accept });
        if let Some(text) = prompt_text {
            params["promptText"] = json!(text);
        }
        self.command("Page.handleJavaScriptDialog", params)
            .map(|_| ())
            .map_err(|e| if e.message.contains("No dialog") { CallError::new("The page has no dialog open.", "ENOENT") } else { e })
    }

    pub fn screenshot(&self) -> CallResult<Vec<u8>> {
        let r = self.command("Page.captureScreenshot", json!({ "format": "png" }))?;
        B64.decode(r["data"].as_str().unwrap_or("")).map_err(|_| CallError::new("The browser sent a screenshot that is not an image.", "EBROWSER"))
    }

    /// Gives a file field the files at `paths`, which must be real files.
    pub fn upload(&self, reference: u64, files: &[PathBuf]) -> CallResult<()> {
        for file in files {
            if !file.is_file() {
                return Err(CallError::new(format!("{} is not a file.", file.display()), "ENOENT"));
            }
        }
        let node = self.command("Runtime.evaluate", json!({ "expression": format!("document.querySelector('[data-pim-ref=\"{reference}\"]')") }))?;
        let object = node["result"]["objectId"]
            .as_str()
            .ok_or_else(|| CallError::new(format!("There is no element {reference} on the page: read it again."), "ENOENT"))?;
        self.command("DOM.setFileInputFiles", json!({ "files": files.iter().map(|f| f.display().to_string()).collect::<Vec<_>>(), "objectId": object }))?;
        Ok(())
    }

    pub fn close(&self) {
        let _ = self.cdp.call("Target.closeTarget", json!({ "targetId": self.target }), None, Duration::from_secs(5));
        self.cdp.close();
    }
}

#[cfg(test)]
mod tests {
    use std::net::TcpListener;

    use super::*;

    fn env(path: &str) -> BTreeMap<String, String> {
        [("PATH".to_string(), path.to_string())].into()
    }

    fn touch_exec(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    }

    #[test]
    fn chrome_is_found_in_the_applications_folders_on_macos_and_on_the_path_elsewhere() {
        let dir = tempfile::tempdir().unwrap();
        // the system's Applications folder is the test's own, so a Chrome installed on this machine changes nothing
        let system = dir.path().join("system-apps");
        let bin = dir.path().join("bin");
        touch_exec(&bin.join("chromium"));
        assert_eq!(find_chrome_in(&env(bin.to_str().unwrap()), dir.path(), false, &system), Some(bin.join("chromium")));
        assert_eq!(find_chrome_in(&env("/nonexistent"), dir.path(), false, &system), None);
        let named = dir.path().join("my-chrome");
        touch_exec(&named);
        let mut by_name = env("/nonexistent");
        by_name.insert("PIM_CHROME".into(), named.display().to_string());
        assert_eq!(find_chrome_in(&by_name, dir.path(), true, &system), Some(named));
        // a copy in the home folder is found on macOS, and Safari-like absence is a clean None
        let home_app = dir.path().join("Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
        touch_exec(&home_app);
        assert_eq!(find_chrome_in(&env(""), dir.path(), true, &system), Some(home_app.clone()));
        // and the system folder's copy is preferred to the home one
        let system_app = system.join("Google Chrome.app/Contents/MacOS/Google Chrome");
        touch_exec(&system_app);
        assert_eq!(find_chrome_in(&env(""), dir.path(), true, &system), Some(system_app));
    }

    #[test]
    fn chrome_starts_with_a_mock_keychain_on_macos_and_a_private_profile() {
        let profile = Path::new("/data/outpost/browser-profile");
        let mac = launch_args(profile, false, true, false);
        assert!(mac.contains(&"--use-mock-keychain".to_string()) && mac.contains(&"--password-store=basic".to_string()));
        assert!(mac.contains(&"--user-data-dir=/data/outpost/browser-profile".to_string()));
        assert!(mac.contains(&"--remote-debugging-port=0".to_string()) && mac.contains(&"--headless=new".to_string()));
        assert!(!mac.contains(&"--no-sandbox".to_string()));
        let linux = launch_args(profile, true, false, true);
        assert!(!linux.contains(&"--use-mock-keychain".to_string()) && !linux.contains(&"--headless=new".to_string()));
        assert!(linux.contains(&"--no-sandbox".to_string()), "a browser run as root cannot sandbox");
    }

    #[test]
    fn a_missing_browser_is_said_plainly() {
        let host = BrowserHost::new(None, PathBuf::from("/tmp/none"), false);
        let (send, _seen) = recorder();
        let channels = Channels::new(host, send);
        assert_eq!(channels.call("browser_status", &json!({})).unwrap(), json!({ "available": false, "running": false }));
        let error = channels.call("browser_connect", &json!({})).unwrap_err();
        assert_eq!(error.code.as_deref(), Some("ENOSYS"));
        assert!(error.message.contains("no browser"));
    }

    type Sink = Arc<dyn Fn(String) + Send + Sync>;

    fn recorder() -> (Sink, Arc<Mutex<Vec<Value>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        (Arc::new(move |text: String| log.lock().unwrap().push(serde_json::from_str(&text).unwrap())), seen)
    }

    /// A DevTools socket that records what it receives and answers `{"id":…,"result":{}}`, accepting several clients.
    fn echo_browser() -> (String, Arc<Mutex<Vec<Value>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/devtools/browser/x", listener.local_addr().unwrap());
        let received = Arc::new(Mutex::new(Vec::new()));
        let log = received.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let log = log.clone();
                std::thread::spawn(move || {
                    let mut socket = tungstenite::accept(stream).unwrap();
                    while let Ok(Message::Text(text)) = socket.read() {
                        let command: Value = serde_json::from_str(text.as_str()).unwrap();
                        log.lock().unwrap().push(command.clone());
                        if command["method"] == "Test.hangup" {
                            let _ = socket.close(None);
                            return;
                        }
                        let _ = socket.send(Message::text(json!({ "id": command["id"], "result": { "ok": true } }).to_string()));
                    }
                });
            }
        });
        (url, received)
    }

    fn wait_for<T>(what: &str, mut f: impl FnMut() -> Option<T>) -> T {
        let began = Instant::now();
        loop {
            if let Some(v) = f() {
                return v;
            }
            assert!(began.elapsed() < Duration::from_secs(10), "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn a_channel_relays_devtools_both_ways_and_says_when_it_closes() {
        let (endpoint, received) = echo_browser();
        let host = BrowserHost::with_endpoint(&endpoint);
        let (send, seen) = recorder();
        let channels = Channels::new(host, send);
        let opened = channels.call("browser_connect", &json!({ "thread": "t1" })).unwrap();
        let id = opened["channel"].as_u64().unwrap();
        channels.frame(id, &json!({ "id": 5, "method": "Page.navigate", "params": { "url": "https://a" } }).to_string());
        let frame = wait_for("the browser's answer", || seen.lock().unwrap().iter().find(|f| f["type"] == "cdp").cloned());
        assert_eq!(
            (frame["channel"].as_u64(), serde_json::from_str::<Value>(frame["data"].as_str().unwrap()).unwrap()),
            (Some(id), json!({ "id": 5, "result": { "ok": true } }))
        );
        assert_eq!(received.lock().unwrap()[0]["method"], "Page.navigate");
        // a second connect for the same thread replaces the first, which the server asked for and is not told of
        let again = channels.call("browser_connect", &json!({ "thread": "t1" })).unwrap();
        assert_ne!(again["channel"], opened["channel"]);
        assert_eq!(channels.len(), 1);
        channels.call("browser_disconnect", &json!({ "channel": again["channel"] })).unwrap();
        assert!(channels.is_empty());
        // a browser that hangs up is told to the server
        let third = channels.call("browser_connect", &json!({ "thread": "t2" })).unwrap()["channel"].as_u64().unwrap();
        channels.frame(third, &json!({ "id": 1, "method": "Test.hangup" }).to_string());
        wait_for("the hang-up", || seen.lock().unwrap().iter().any(|f| f["type"] == "cdp_closed" && f["channel"] == third).then_some(()));
        assert!(channels.is_empty());
        assert!(
            !seen.lock().unwrap().iter().any(|f| f["type"] == "cdp_closed" && (f["channel"] == id || f["channel"] == again["channel"])),
            "a close the server asked for was announced"
        );
    }

    #[test]
    fn while_the_person_has_the_browser_an_agents_input_is_refused_and_a_viewers_is_not() {
        let (endpoint, received) = echo_browser();
        let host = BrowserHost::with_endpoint(&endpoint);
        let (send, seen) = recorder();
        let channels = Channels::new(host, send);
        let agent = channels.call("browser_connect", &json!({ "thread": "t", "agent": "a1" })).unwrap()["channel"].as_u64().unwrap();
        let viewer = channels.call("browser_connect", &json!({ "thread": "" })).unwrap()["channel"].as_u64().unwrap();
        assert_eq!(channels.call("browser_assert_control", &json!({})).unwrap(), Value::Null);
        assert_eq!(channels.call("browser_control", &json!({ "channel": viewer, "mode": "user" })).unwrap(), json!({ "userControlled": true }));
        assert!(channels.call("browser_assert_control", &json!({})).unwrap_err().message.starts_with("browser_user_controlled"));
        channels.frame(agent, &json!({ "id": 9, "method": "Input.dispatchMouseEvent" }).to_string());
        let refused = wait_for("the refusal", || seen.lock().unwrap().iter().find(|f| f["type"] == "cdp" && f["channel"] == agent).cloned());
        let body: Value = serde_json::from_str(refused["data"].as_str().unwrap()).unwrap();
        assert_eq!(body["id"], 9);
        assert!(body["error"]["message"].as_str().unwrap().starts_with("browser_user_controlled"));
        // reading is not input: it goes through
        channels.frame(agent, &json!({ "id": 10, "method": "Runtime.evaluate" }).to_string());
        wait_for("the read", || received.lock().unwrap().iter().any(|c| c["method"] == "Runtime.evaluate").then_some(()));
        assert!(!received.lock().unwrap().iter().any(|c| c["method"] == "Input.dispatchMouseEvent"), "the person's browser was driven");
        channels.frame(viewer, &json!({ "id": 11, "method": "Input.dispatchMouseEvent" }).to_string());
        wait_for("the viewer's input", || received.lock().unwrap().iter().any(|c| c["id"] == 11).then_some(()));
        assert!(channels.call("browser_control", &json!({ "channel": agent, "mode": "user" })).is_err(), "only a viewer can take over");
        assert_eq!(channels.call("browser_control", &json!({ "channel": viewer, "mode": "agent" })).unwrap(), json!({ "userControlled": false }));
        assert!(channels.call("browser_assert_control", &json!({})).is_ok());
    }

    #[test]
    fn input_methods_are_the_ones_that_act_on_a_page() {
        for method in ["Input.dispatchKeyEvent", "Page.navigate", "DOM.setFileInputFiles", "Target.closeTarget", "Browser.close", "Page.handleJavaScriptDialog"]
        {
            assert!(is_input_method(method), "{method}");
        }
        for method in ["Runtime.evaluate", "Page.captureScreenshot", "DOM.getDocument", "Target.getTargets"] {
            assert!(!is_input_method(method), "{method}");
        }
    }

    /// The real thing, when a Chrome is on this machine (PIM_CHROME, or one agent-browser installed).
    fn real_chrome() -> Option<PathBuf> {
        if let Some(found) = find_chrome(&shellenv::process_env(), &shellenv::home_dir(), cfg!(target_os = "macos")) {
            return Some(found);
        }
        let browsers = shellenv::home_dir().join(".agent-browser/browsers");
        std::fs::read_dir(browsers).ok()?.filter_map(|e| e.ok()).map(|e| e.path().join("chrome")).find(|p| is_executable(p))
    }

    #[test]
    fn a_real_chrome_is_started_driven_and_stopped() {
        let Some(chrome) = real_chrome() else {
            eprintln!("no Chrome on this machine: skipped");
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("profile");
        let host = BrowserHost::new(Some(chrome), profile.clone(), false);
        let (send, seen) = recorder();
        let channels = Channels::new(host.clone(), send);
        // through the relay, as the server drives it
        let channel = channels.call("browser_connect", &json!({ "thread": "t" })).unwrap()["channel"].as_u64().unwrap();
        assert!(host.running());
        assert_eq!(std::fs::metadata(&profile).unwrap().permissions().mode() & 0o777, 0o700);
        channels.frame(channel, &json!({ "id": 1, "method": "Browser.getVersion" }).to_string());
        let answer = wait_for("Browser.getVersion", || seen.lock().unwrap().iter().find(|f| f["type"] == "cdp").cloned());
        assert!(answer["data"].as_str().unwrap().contains("product"), "{answer}");
        // and with the local driver
        let endpoint = host.running_endpoint().unwrap();
        let session = BrowserSession::attach(&endpoint).unwrap();
        let page = r#"<title>Pim test</title><h1>Hello</h1><input aria-label="Name"><button onclick="document.title='clicked '+document.querySelector('input').value">Go</button><button onmouseover="document.body.dataset.hovered='yes'">Hover me</button><button onclick="alert('careful')">Alert</button><input type="file" aria-label="Pick">"#;
        let view = session.open(&format!("data:text/html,{}", page.replace('#', "%23").replace(' ', "%20"))).unwrap();
        assert_eq!(view.title, "Pim test");
        assert!(view.text.contains("# Hello") && view.text.contains("[1 textbox “Name”]") && view.text.contains("[2 button “Go”]"), "{}", view.text);
        session.type_text(1, "Ada", false).unwrap();
        session.click(2).unwrap();
        assert_eq!(session.read().unwrap().title, "clicked Ada");
        session.hover(3).unwrap();
        assert_eq!(session.evaluate("document.body.dataset.hovered").unwrap(), "yes");
        let png = session.screenshot().unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        let upload = dir.path().join("upload.txt");
        std::fs::write(&upload, "hi").unwrap();
        session.upload(5, std::slice::from_ref(&upload)).unwrap();
        assert_eq!(session.evaluate("document.querySelector('[data-pim-ref=\"5\"]').files[0].name").unwrap(), "upload.txt");
        assert_eq!(session.upload(5, &[dir.path().join("missing")]).unwrap_err().code.as_deref(), Some("ENOENT"));
        assert_eq!(session.click(99).unwrap_err().code.as_deref(), Some("ENOENT"));
        assert!(session.open("file:///etc/passwd").is_err(), "only web addresses open");
        assert!(session.dialog(true, None).is_err(), "no dialog is open");
        session.close();
        channels.close_all();
        host.stop();
        wait_for("the browser to stop", || (!host.running()).then_some(()));
        assert!(!profile.join("DevToolsActivePort").exists());
    }

    use std::os::unix::fs::PermissionsExt;
}
