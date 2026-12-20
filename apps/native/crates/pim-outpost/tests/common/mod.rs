//! A stand-in for Pim's `/api/computer/connect`: a WebSocket server the Outpost connects to, which a test drives
//! frame by frame, and a fake platform so no test touches the host's Keychain, System Settings or desktop.

#![allow(dead_code)]

use std::collections::BTreeMap;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use pim_outpost::credentials::{DeviceCredential, MemoryDeviceStore};
use pim_outpost::outpost::{Outpost, OutpostConfig};
use pim_outpost::platform::{Pane, PermissionState, Platform};
use pim_outpost::session::Backoff;
use pim_outpost::tools::desktop::Desktop;
use serde_json::{Value, json};
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::{Message, WebSocket};

pub const TOKEN: &str = "pimc_o_abcdefghijklmnopqrstuvwx_secret-part_1";

pub enum Cmd {
    Text(String),
    Close(u16),
    /// Drop the TCP connection without a close frame.
    Drop,
}

/// One connection the server accepted.
pub struct Conn {
    pub index: usize,
    pub path: String,
    pub authorization: Option<String>,
    pub to_client: Sender<Cmd>,
    pub from_client: Receiver<Message>,
    /// Frames read while waiting for another: kept, in order, for the next wait.
    backlog: Mutex<std::collections::VecDeque<Value>>,
}

impl Conn {
    pub fn send(&self, value: Value) {
        self.to_client.send(Cmd::Text(value.to_string())).unwrap();
    }

    pub fn send_text(&self, text: &str) {
        self.to_client.send(Cmd::Text(text.to_string())).unwrap();
    }

    /// The next text frame that is JSON (not the bare `ping`), within a few seconds.
    pub fn next_json(&self) -> Value {
        self.next_json_within(Duration::from_secs(10)).expect("a frame from the Outpost")
    }

    pub fn next_json_within(&self, wait: Duration) -> Option<Value> {
        if let Some(held) = self.backlog.lock().unwrap().pop_front() {
            return Some(held);
        }
        self.read_json_within(wait)
    }

    fn read_json_within(&self, wait: Duration) -> Option<Value> {
        let deadline = Instant::now() + wait;
        loop {
            let left = deadline.checked_duration_since(Instant::now())?;
            match self.from_client.recv_timeout(left).ok()? {
                Message::Text(text) if text.as_str() != "ping" => return serde_json::from_str(text.as_str()).ok(),
                _ => continue,
            }
        }
    }

    /// Reads frames until one satisfies `want`, skipping the rest.
    pub fn until(&self, what: &str, mut want: impl FnMut(&Value) -> bool) -> Value {
        let deadline = Instant::now() + Duration::from_secs(15);
        // what was already read comes first
        let held: Vec<Value> = self.backlog.lock().unwrap().drain(..).collect();
        let mut skipped = Vec::new();
        let mut found = None;
        for (index, frame) in held.iter().enumerate() {
            if want(frame) {
                found = Some(index);
                break;
            }
            skipped.push(frame.clone());
        }
        if let Some(index) = found {
            let mut backlog = self.backlog.lock().unwrap();
            for frame in held[index + 1..].iter().rev() {
                backlog.push_front(frame.clone());
            }
            for frame in skipped.into_iter().rev() {
                backlog.push_front(frame);
            }
            return held[index].clone();
        }
        let mut backlog: Vec<Value> = skipped;
        loop {
            let left = deadline.checked_duration_since(Instant::now()).unwrap_or_else(|| panic!("timed out waiting for {what}"));
            let frame = self.read_json_within(left).unwrap_or_else(|| panic!("timed out waiting for {what}"));
            if want(&frame) {
                let mut held = self.backlog.lock().unwrap();
                for frame in backlog.into_iter().rev() {
                    held.push_front(frame);
                }
                return frame;
            }
            backlog.push(frame);
        }
    }

    /// Sends a call and waits for its reply.
    pub fn call(&self, id: &str, op: &str, args: Value) -> Value {
        self.send(json!({ "type": "call", "id": id, "op": op, "args": args }));
        self.until(&format!("the reply to {op}"), |f| f["type"] == "reply" && f["id"] == id)
    }

    pub fn saw_close(&self, wait: Duration) -> Option<u16> {
        let deadline = Instant::now() + wait;
        loop {
            let left = deadline.checked_duration_since(Instant::now())?;
            match self.from_client.recv_timeout(left).ok()? {
                Message::Close(frame) => return Some(frame.map(|f| u16::from(f.code)).unwrap_or(1005)),
                _ => continue,
            }
        }
    }
}

pub struct MockPim {
    pub port: u16,
    /// When each upgrade was attempted, accepted or refused.
    pub attempts: Arc<Mutex<Vec<Instant>>>,
    pub connections: Receiver<Conn>,
    /// When set, the next upgrade is refused with this HTTP status.
    pub refuse: Arc<Mutex<Option<u16>>>,
}

impl MockPim {
    pub fn start() -> MockPim {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (connections_tx, connections) = mpsc::channel();
        let refuse: Arc<Mutex<Option<u16>>> = Arc::new(Mutex::new(None));
        let refusing = refuse.clone();
        let attempts: Arc<Mutex<Vec<Instant>>> = Default::default();
        let attempted = attempts.clone();
        std::thread::spawn(move || {
            for (index, stream) in listener.incoming().flatten().enumerate() {
                let (info_tx, info_rx) = mpsc::channel::<(String, Option<String>)>();
                let refusing = refusing.clone();
                let attempted = attempted.clone();
                let callback = move |request: &Request, response: Response| -> Result<Response, ErrorResponse> {
                    attempted.lock().unwrap().push(Instant::now());
                    let authorization = request.headers().get("authorization").and_then(|v| v.to_str().ok()).map(str::to_string);
                    let _ = info_tx.send((request.uri().path().to_string(), authorization));
                    if let Some(status) = *refusing.lock().unwrap() {
                        let mut error = ErrorResponse::new(None);
                        *error.status_mut() = tungstenite::http::StatusCode::from_u16(status).unwrap();
                        return Err(error);
                    }
                    Ok(response)
                };
                let Ok(mut socket) = tungstenite::accept_hdr(stream, callback) else { continue };
                let (path, authorization) = info_rx.recv().unwrap();
                let (to_client, commands) = mpsc::channel::<Cmd>();
                let (frames_tx, from_client) = mpsc::channel::<Message>();
                let _ = connections_tx.send(Conn { index, path, authorization, to_client, from_client, backlog: Default::default() });
                std::thread::spawn(move || serve(&mut socket, commands, frames_tx));
            }
        });
        MockPim { port, attempts, connections, refuse }
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub fn accept(&self) -> Conn {
        self.connections.recv_timeout(Duration::from_secs(15)).expect("the Outpost to connect")
    }

    pub fn attempt_count(&self) -> usize {
        self.attempts.lock().unwrap().len()
    }

    pub fn no_connection_within(&self, wait: Duration) -> bool {
        self.connections.recv_timeout(wait).is_err()
    }
}

fn serve(socket: &mut WebSocket<std::net::TcpStream>, commands: Receiver<Cmd>, frames: Sender<Message>) {
    let _ = socket.get_mut().set_read_timeout(Some(Duration::from_millis(10)));
    loop {
        while let Ok(cmd) = commands.try_recv() {
            match cmd {
                Cmd::Text(text) => {
                    if socket.send(Message::text(text)).is_err() {
                        return;
                    }
                }
                Cmd::Close(code) => {
                    let _ = socket.close(Some(tungstenite::protocol::CloseFrame { code: code.into(), reason: "test".into() }));
                    let _ = socket.flush();
                }
                Cmd::Drop => {
                    let _ = socket.get_mut().shutdown(std::net::Shutdown::Both);
                    return;
                }
            }
        }
        match socket.read() {
            Ok(Message::Text(text)) => {
                // Pim answers the computer's `ping` with `pong`, without waking anything
                if text.as_str() == "ping" {
                    let _ = socket.send(Message::text("pong"));
                }
                let _ = frames.send(Message::Text(text));
            }
            Ok(message @ Message::Close(_)) => {
                let _ = frames.send(message);
                let _ = socket.flush();
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
            Err(_) => return,
        }
    }
}

pub struct FakePlatform {
    pub permissions: Mutex<PermissionState>,
    pub opened: Mutex<Vec<Pane>>,
    pub gated: bool,
}

impl FakePlatform {
    pub fn new(gated: bool, permissions: PermissionState) -> Arc<FakePlatform> {
        Arc::new(FakePlatform { permissions: Mutex::new(permissions), opened: Mutex::new(vec![]), gated })
    }
}

impl Platform for FakePlatform {
    fn name(&self) -> &'static str {
        if self.gated { "macos" } else { "linux" }
    }
    fn gated(&self) -> bool {
        self.gated
    }
    fn permissions(&self) -> PermissionState {
        *self.permissions.lock().unwrap()
    }
    fn open_settings(&self, pane: Pane) -> Result<(), String> {
        self.opened.lock().unwrap().push(pane);
        Ok(())
    }
    fn request(&self, _pane: Pane) {}
    fn desktop(&self) -> Option<Arc<dyn Desktop>> {
        None
    }
    fn device_store(&self) -> Box<dyn pim_outpost::DeviceStore> {
        Box::new(MemoryDeviceStore::new())
    }
}

pub struct Rig {
    pub dir: tempfile::TempDir,
    pub root: PathBuf,
    pub outpost: Outpost,
    pub store: Arc<MemoryDeviceStore>,
    pub platform: Arc<FakePlatform>,
}

pub fn all_granted() -> PermissionState {
    PermissionState { screen_recording: true, accessibility: true, automation: true }
}

/// An Outpost wired to `server` (a base address) with a credential already stored, a root and a data folder of its own,
/// a fast backoff, and an environment whose PATH finds no Chrome.
/// The environment every rig's Outpost runs with: the host's, with a fixed PATH and no `PIM_CHROME`.
pub fn rig_env() -> BTreeMap<String, String> {
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    env.insert("PATH".into(), "/usr/bin:/bin".into());
    env.remove("PIM_CHROME");
    env
}

/// The browser a rig's Outpost reports in `hello`: whichever Chrome this machine has, found as the Outpost finds it. A
/// Mac with Google Chrome in `/Applications` has one; a CI machine usually has none.
pub fn host_browser() -> Option<String> {
    pim_outpost::tools::browser::find_chrome(&rig_env(), &pim_outpost::shellenv::home_dir(), cfg!(target_os = "macos"))
        .map(|p| p.to_string_lossy().into_owned())
}

pub fn rig(server: Option<&str>, edit: impl FnOnce(&mut OutpostConfig)) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap().join("pim-root");
    let data = std::fs::canonicalize(dir.path()).unwrap().join("outpost-data");
    std::fs::create_dir_all(&data).unwrap();
    pim_outpost::settings::Settings { paused: false, root: Some(root.to_string_lossy().into_owned()), disabled: Default::default() }
        .save(&data.join("settings.json"))
        .unwrap();
    let store = Arc::new(MemoryDeviceStore::new());
    if let Some(server) = server {
        pim_outpost::DeviceStore::save(
            store.as_ref(),
            &DeviceCredential { server: server.into(), outpost_id: "op_test".into(), name: "Test Mac".into(), token: TOKEN.into() },
        )
        .unwrap();
    }
    let platform = FakePlatform::new(false, all_granted());
    let env = rig_env();
    let mut config = OutpostConfig {
        data_dir: data,
        store: store.clone(),
        platform: platform.clone(),
        env,
        backoff: Backoff::new(Duration::from_millis(40), Duration::from_millis(160)),
        ping_every: Duration::from_secs(30),
        address_override: None,
        triggers: pim_outpost::triggers::Options::default(),
        wake: Arc::new(|| {}),
    };
    edit(&mut config);
    let outpost = Outpost::new(config).unwrap();
    Rig { dir, root, outpost, store, platform }
}

pub fn wait_until(what: &str, mut f: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !f() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

pub fn path_of(dir: &Path, name: &str) -> PathBuf {
    dir.join(name)
}
