//! A stand-in Pim for the Outpost's tests: a WebSocket server that checks the token, speaks the space's side of the protocol, and lets
//! a test drive one connection at a time. No network beyond the loopback, no Keychain, no real Chrome.

#![allow(dead_code)]

use std::collections::VecDeque;
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use pim_outpost::credentials::DeviceCredentials;
use pim_outpost::platform::{Desktop, Platform, SettingsPane};
use pim_outpost::{Backoff, Outpost, OutpostConfig};
use serde_json::{Value, json};
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::{Message, WebSocket};

pub const TOKEN: &str = "pimc_o_abcdefghijklmnopqrstuvwx_s3cr3t";
pub const WAIT: Duration = Duration::from_secs(10);

/// What the stand-in does with the next connection that arrives.
#[derive(Clone, Copy, PartialEq)]
pub enum Next {
    Accept,
    Refuse(u16),
}

pub type Attempts = Arc<Mutex<Vec<(Instant, Option<String>)>>>;

pub struct FakePim {
    pub url: String,
    pub accepted: Receiver<ServerConn>,
    /// When each connection attempt arrived, and the Authorization header it carried.
    pub attempts: Attempts,
    next: Arc<Mutex<Next>>,
}

pub struct ServerConn {
    ws: WebSocket<TcpStream>,
    stash: VecDeque<Value>,
    pub texts: Vec<String>,
}

impl FakePim {
    pub fn start() -> FakePim {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (tx, accepted) = channel::<ServerConn>();
        let attempts: Attempts = Arc::default();
        let next = Arc::new(Mutex::new(Next::Accept));
        let (seen, mode) = (attempts.clone(), next.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let tx: Sender<ServerConn> = tx.clone();
                let (seen, mode) = (seen.clone(), mode.clone());
                std::thread::spawn(move || {
                    let refuse = std::cell::Cell::new(None::<u16>);
                    let auth = std::cell::RefCell::new(None::<String>);
                    let callback = |request: &Request, response: Response| -> Result<Response, ErrorResponse> {
                        *auth.borrow_mut() = request.headers().get("authorization").and_then(|v| v.to_str().ok()).map(str::to_string);
                        assert_eq!(request.uri().path(), "/api/computer/connect");
                        seen.lock().unwrap().push((Instant::now(), auth.borrow().clone()));
                        if let Next::Refuse(status) = *mode.lock().unwrap() {
                            refuse.set(Some(status));
                            return Err(tungstenite::http::Response::builder().status(status).body(None).unwrap());
                        }
                        Ok(response)
                    };
                    if let Ok(ws) = tungstenite::accept_hdr(stream, callback) {
                        let _ = ws.get_ref().set_read_timeout(Some(Duration::from_millis(20)));
                        let _ = tx.send(ServerConn { ws, stash: VecDeque::new(), texts: Vec::new() });
                    }
                });
            }
        });
        FakePim { url, accepted, attempts, next }
    }

    pub fn set_next(&self, next: Next) {
        *self.next.lock().unwrap() = next;
    }

    pub fn wait_connection(&self) -> ServerConn {
        self.accepted.recv_timeout(WAIT).expect("the Outpost connects")
    }

    pub fn attempt_count(&self) -> usize {
        self.attempts.lock().unwrap().len()
    }
}

impl ServerConn {
    pub fn send(&mut self, text: impl Into<String>) {
        self.ws.send(Message::text(text.into())).unwrap();
    }

    pub fn send_json(&mut self, value: Value) {
        self.send(value.to_string());
    }

    /// The next text message, within `timeout`. "ping" and the like come back as they are.
    pub fn recv_text(&mut self, timeout: Duration) -> Option<String> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            match self.ws.read() {
                Ok(Message::Text(t)) => {
                    self.texts.push(t.as_str().to_string());
                    return Some(t.as_str().to_string());
                }
                Ok(Message::Close(_)) | Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => return None,
                Ok(_) => {}
                Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
                Err(_) => return None,
            }
        }
        None
    }

    /// The next JSON message, skipping bare `ping`s; what was set aside by `reply_to` comes first.
    pub fn recv(&mut self, timeout: Duration) -> Option<Value> {
        if let Some(v) = self.stash.pop_front() {
            return Some(v);
        }
        let deadline = Instant::now() + timeout;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let text = self.recv_text(left)?;
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                return Some(v);
            }
        }
    }

    /// Reads until a message satisfies `want`; others are set aside in order and given back by later `recv`s.
    pub fn recv_where(&mut self, timeout: Duration, mut want: impl FnMut(&Value) -> bool) -> Option<Value> {
        let deadline = Instant::now() + timeout;
        // What was set aside earlier is looked at first, in order.
        if let Some(at) = self.stash.iter().position(&mut want) {
            return self.stash.remove(at);
        }
        let mut skipped = Vec::new();
        let found = loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break None;
            }
            let Some(text) = self.recv_text(left.min(Duration::from_millis(200))) else { continue };
            let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
            if want(&v) {
                break Some(v);
            }
            skipped.push(v);
        };
        for v in skipped {
            self.stash.push_back(v);
        }
        found
    }

    pub fn hello(&mut self) -> Value {
        self.recv_where(WAIT, |v| v["type"] == "hello").expect("a hello")
    }

    /// Sends a call and waits for its reply (other messages are set aside).
    pub fn call(&mut self, id: &str, op: &str, args: Value) -> Value {
        self.send_json(json!({ "type": "call", "id": id, "op": op, "args": args }));
        self.reply(id)
    }

    pub fn reply(&mut self, id: &str) -> Value {
        self.recv_where(WAIT, |v| v["type"] == "reply" && v["id"] == id).unwrap_or_else(|| panic!("a reply to {id}"))
    }

    pub fn ok(&mut self, id: &str, op: &str, args: Value) -> Value {
        let reply = self.call(id, op, args);
        assert!(reply.get("error").is_none(), "{op} failed: {reply}");
        reply["result"].clone()
    }

    pub fn err(&mut self, id: &str, op: &str, args: Value) -> Value {
        let reply = self.call(id, op, args);
        assert!(reply.get("error").is_some(), "{op} should have failed: {reply}");
        reply["error"].clone()
    }

    pub fn close(&mut self, code: u16) {
        let _ = self.ws.close(Some(tungstenite::protocol::CloseFrame { code: code.into(), reason: "".into() }));
        let _ = self.ws.flush();
    }

    /// Drops the socket without a close handshake.
    pub fn drop_hard(self) {
        let _ = self.ws.get_ref().shutdown(std::net::Shutdown::Both);
    }

    /// True once the peer has closed (a close frame or a dropped socket).
    pub fn closed_within(&mut self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            match self.ws.read() {
                Ok(Message::Close(_)) | Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => return true,
                Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
                Err(_) => return true,
                Ok(_) => {}
            }
        }
        false
    }
}

/// A platform the test controls: nothing to ask the host, and a desktop only when the test gives one.
pub struct FakePlatform {
    pub permissions: Mutex<pim_outpost::control::Permissions>,
    pub os: pim_outpost::control::OsKind,
    pub desktop: Option<Arc<dyn Desktop>>,
    pub opened: Mutex<Vec<SettingsPane>>,
}

impl FakePlatform {
    pub fn linux(chrome: Option<PathBuf>) -> Arc<FakePlatform> {
        Arc::new(FakePlatform {
            permissions: Mutex::new(pim_outpost::control::Permissions {
                screen_recording: true,
                accessibility: true,
                app_management: true,
                chrome_path: chrome,
            }),
            os: pim_outpost::control::OsKind::Linux,
            desktop: None,
            opened: Mutex::default(),
        })
    }
}

impl Platform for FakePlatform {
    fn os(&self) -> pim_outpost::control::OsKind {
        self.os
    }
    fn permissions(&self) -> pim_outpost::control::Permissions {
        self.permissions.lock().unwrap().clone()
    }
    fn open_settings(&self, pane: SettingsPane) -> Result<(), String> {
        self.opened.lock().unwrap().push(pane);
        Ok(())
    }
    fn desktop(&self) -> Option<Arc<dyn Desktop>> {
        self.desktop.clone()
    }
}

pub struct Harness {
    pub pim: FakePim,
    pub outpost: Outpost,
    pub dir: tempfile::TempDir,
    pub workspace: PathBuf,
    pub platform: Arc<FakePlatform>,
}

pub fn credentials(server: &str) -> DeviceCredentials {
    DeviceCredentials { server: server.into(), outpost_id: "cmp_test".into(), device_name: "Test Mac".into(), token: TOKEN.into() }
}

pub fn config(pim: &FakePim, dir: &Path, platform: Arc<FakePlatform>) -> OutpostConfig {
    let mut config = OutpostConfig::new(credentials(&pim.url), dir.join("state"), platform);
    config.workspace_root = Some(dir.join("workspace"));
    config.backoff = Backoff { initial: Duration::from_millis(40), max: Duration::from_millis(320) };
    config.ping_interval = Duration::from_millis(200);
    config.triggers.resend_after = Duration::from_millis(200);
    config.triggers.max_resend = Duration::from_millis(400);
    config.triggers.stop_timeout = Duration::from_secs(5);
    config.triggers.source.min_interval = Duration::from_millis(50);
    config.triggers.source.min_deadline = Duration::from_millis(100);
    config.triggers.source.kill_grace = Duration::from_millis(200);
    config
}

impl Harness {
    pub fn start() -> Harness {
        Harness::with(|_| {})
    }

    pub fn with(tweak: impl FnOnce(&mut OutpostConfig)) -> Harness {
        Harness::with_platform(FakePlatform::linux(None), tweak)
    }

    pub fn with_platform(platform: Arc<FakePlatform>, tweak: impl FnOnce(&mut OutpostConfig)) -> Harness {
        let pim = FakePim::start();
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = config(&pim, dir.path(), platform.clone());
        tweak(&mut cfg);
        let workspace = cfg.workspace_root.clone().unwrap();
        let outpost = Outpost::start(cfg).expect("the Outpost starts");
        Harness { pim, outpost, workspace, dir, platform }
    }

    /// Waits for the Outpost's first connection and its hello.
    pub fn connect(&self) -> (ServerConn, Value) {
        let mut conn = self.pim.wait_connection();
        let hello = conn.hello();
        (conn, hello)
    }
}

/// Polls until `check` holds, or fails the test.
pub fn eventually(what: &str, mut check: impl FnMut() -> bool) {
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline {
        if check() {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    panic!("timed out waiting for {what}");
}

pub fn process_alive(pid: i32) -> bool {
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => !stat.rsplit(')').next().unwrap_or("").trim_start().starts_with('Z'),
        Err(_) => unsafe { libc::kill(pid, 0) == 0 },
    }
}
