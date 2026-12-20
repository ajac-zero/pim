//! This computer as an Outpost, driven through the window as a person would: pair it with one press, watch it connect,
//! pause it, let an agent run something, stop it, and remove it. The real engine (`pim-outpost`) runs against a stand-in
//! for Pim's connect endpoint and a fake operating system, so nothing touches a Keychain, System Settings or the network.

use std::net::TcpListener;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use pim_client::credentials::{Credentials, MemoryStore, ServerUrl};
use pim_outpost::credentials::{DeviceCredential, MemoryDeviceStore};
use pim_outpost::outpost::OutpostConfig;
use pim_outpost::session::Backoff;
use pim_outpost::tools::desktop::Desktop;
use pim_outpost::{DeviceStore, Pane, PermissionState, Platform};
use rune::{App, Env};
use serde_json::{Value, json};
use tungstenite::{Message, WebSocket};

use super::*;
use crate::outpost::Tone;

const DEVICE_TOKEN: &str = "pimc_o_abcdefghijklmnopqrstuvwx_secret-part_1";

/// One connection the Outpost made to the stand-in Pim.
enum Cmd {
    Text(String),
    Close(u16),
}

struct Conn {
    authorization: Option<String>,
    to_client: Sender<Cmd>,
    from_client: Receiver<Message>,
    backlog: Mutex<Vec<Value>>,
}

impl Conn {
    fn send(&self, value: Value) {
        self.to_client.send(Cmd::Text(value.to_string())).unwrap();
    }

    fn close_with(&self, code: u16) {
        self.to_client.send(Cmd::Close(code)).unwrap();
    }

    /// The next frame satisfying `want`; frames before it are kept for the next wait.
    fn until(&self, what: &str, mut want: impl FnMut(&Value) -> bool) -> Value {
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut skipped = Vec::new();
        let held: Vec<Value> = self.backlog.lock().unwrap().drain(..).collect();
        for frame in held {
            if want(&frame) {
                self.backlog.lock().unwrap().extend(skipped);
                return frame;
            }
            skipped.push(frame);
        }
        loop {
            let left = deadline.checked_duration_since(Instant::now()).unwrap_or_else(|| panic!("timed out waiting for {what}"));
            match self.from_client.recv_timeout(left) {
                Ok(Message::Text(text)) if text.as_str() != "ping" => {
                    let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                    if want(&frame) {
                        self.backlog.lock().unwrap().extend(skipped);
                        return frame;
                    }
                    skipped.push(frame);
                }
                Ok(_) => {}
                Err(_) => panic!("timed out waiting for {what}"),
            }
        }
    }

    fn saw_close(&self, wait: Duration) -> Option<u16> {
        let deadline = Instant::now() + wait;
        loop {
            match self.from_client.recv_timeout(deadline.checked_duration_since(Instant::now())?).ok()? {
                Message::Close(frame) => return Some(frame.map(|f| u16::from(f.code)).unwrap_or(1005)),
                _ => continue,
            }
        }
    }
}

struct MockWs {
    port: u16,
    connections: Receiver<Conn>,
    /// When set, upgrades are refused with this HTTP status.
    refuse: Arc<Mutex<Option<u16>>>,
    attempts: Arc<Mutex<usize>>,
}

impl MockWs {
    fn start() -> MockWs {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, connections) = mpsc::channel();
        let refuse: Arc<Mutex<Option<u16>>> = Arc::default();
        let attempts: Arc<Mutex<usize>> = Arc::default();
        let (refusing, counted) = (refuse.clone(), attempts.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let (auth_tx, auth_rx) = mpsc::channel();
                let (refusing, counted) = (refusing.clone(), counted.clone());
                let callback = move |request: &tungstenite::handshake::server::Request, response: tungstenite::handshake::server::Response| {
                    *counted.lock().unwrap() += 1;
                    let _ = auth_tx.send(request.headers().get("authorization").and_then(|v| v.to_str().ok()).map(str::to_string));
                    if let Some(status) = *refusing.lock().unwrap() {
                        let mut error = tungstenite::handshake::server::ErrorResponse::new(None);
                        *error.status_mut() = tungstenite::http::StatusCode::from_u16(status).unwrap();
                        return Err(error);
                    }
                    Ok(response)
                };
                let Ok(mut socket) = tungstenite::accept_hdr(stream, callback) else { continue };
                let (to_client, commands) = mpsc::channel::<Cmd>();
                let (frames, from_client) = mpsc::channel::<Message>();
                let _ = tx.send(Conn { authorization: auth_rx.recv().unwrap(), to_client, from_client, backlog: Mutex::default() });
                std::thread::spawn(move || serve(&mut socket, commands, frames));
            }
        });
        MockWs { port, connections, refuse, attempts }
    }

    fn address(&self) -> String {
        format!("ws://127.0.0.1:{}/api/computer/connect", self.port)
    }

    fn accept(&self) -> Conn {
        self.connections.recv_timeout(Duration::from_secs(15)).expect("the Outpost to connect")
    }

    fn quiet_for(&self, wait: Duration) -> bool {
        self.connections.recv_timeout(wait).is_err()
    }
}

fn serve(socket: &mut WebSocket<std::net::TcpStream>, commands: Receiver<Cmd>, frames: Sender<Message>) {
    let _ = socket.get_mut().set_read_timeout(Some(Duration::from_millis(10)));
    loop {
        loop {
            match commands.try_recv() {
                Ok(Cmd::Text(text)) => {
                    if socket.send(Message::text(text)).is_err() {
                        return;
                    }
                }
                Ok(Cmd::Close(code)) => {
                    let _ = socket.close(Some(tungstenite::protocol::CloseFrame { code: code.into(), reason: "test".into() }));
                    let _ = socket.flush();
                }
                Err(mpsc::TryRecvError::Empty) => break,
                // the test let go of this connection: the socket goes with it
                Err(mpsc::TryRecvError::Disconnected) => {
                    let _ = socket.get_mut().shutdown(std::net::Shutdown::Both);
                    return;
                }
            }
        }
        match socket.read() {
            Ok(Message::Text(text)) => {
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

struct FakePlatform {
    permissions: Mutex<PermissionState>,
    opened: Mutex<Vec<Pane>>,
    gated: bool,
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
    fn device_store(&self) -> Box<dyn DeviceStore> {
        Box::new(MemoryDeviceStore::new())
    }
}

struct Computer {
    h: Harness,
    ws: MockWs,
    device: Arc<MemoryDeviceStore>,
    platform: Arc<FakePlatform>,
    root: std::path::PathBuf,
}

struct Start {
    paired: bool,
    paused: bool,
    gated: bool,
    permissions: PermissionState,
    /// Sign in to Pim (the person's session) before the Outpost starts.
    signed_in: bool,
}

impl Default for Start {
    fn default() -> Start {
        Start {
            paired: false,
            paused: false,
            gated: false,
            permissions: PermissionState { screen_recording: true, accessibility: true, automation: true },
            signed_in: true,
        }
    }
}

/// The app launched the way `main` does, with the Outpost made from a fake platform and pointed at the stand-in Pim.
fn boot(start: Start) -> Computer {
    let ws = MockWs::start();
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let (data, root) = (base.join("outpost-data"), base.join("root"));
    std::fs::create_dir_all(&data).unwrap();
    pim_outpost::settings::Settings { paused: start.paused, root: Some(root.to_string_lossy().into_owned()), disabled: Default::default() }
        .save(&data.join("settings.json"))
        .unwrap();
    let device = Arc::new(MemoryDeviceStore::new());
    if start.paired {
        device.save(&DeviceCredential { server: SERVER.into(), outpost_id: "op_me".into(), name: "Ada's Mac".into(), token: DEVICE_TOKEN.into() }).unwrap();
    }
    let platform = Arc::new(FakePlatform { permissions: Mutex::new(start.permissions), opened: Mutex::default(), gated: start.gated });
    let fake = Fake::new();
    let store = Arc::new(MemoryStore::new());
    let app = App::new(crate::app::spec());
    let handle = app.handle();
    let mut pim = Pim::new(dir.path().to_path_buf(), store.clone());
    pim.handle = Some(handle);
    pim.transport = Some(fake.clone());
    pim.phase = Phase::SignedOut;
    scenes::signed_in(&mut pim);
    pim.now_ms = None;
    let address = ws.address();
    let (device_for_setup, platform_for_setup) = (device.clone(), platform.clone());
    pim.outpost.setup = Some(Box::new(move |wake| {
        let mut env: std::collections::BTreeMap<String, String> = std::env::vars().collect();
        env.insert("PATH".into(), "/usr/bin:/bin".into());
        env.remove("PIM_CHROME");
        OutpostConfig {
            data_dir: data.clone(),
            store: device_for_setup.clone(),
            platform: platform_for_setup.clone(),
            env,
            backoff: Backoff::new(Duration::from_millis(40), Duration::from_millis(160)),
            ping_every: Duration::from_secs(30),
            address_override: Some(address.clone()),
            triggers: Default::default(),
            wake,
        }
    }));
    if start.signed_in {
        let client = pim.client_for(Credentials::new(ServerUrl::parse(SERVER).unwrap(), TOKEN));
        pim.attach(client);
    }
    pim.init_outpost();
    let mut rt = app.with_state(pim).headless_runtime((1180.0, 1000.0), Env::new(true, 1.0));
    rt.frame(0.0);
    Computer { h: Harness { rt, fake, store, dir }, ws, device, platform, root }
}

fn badge(h: &Harness) -> String {
    h.rt.state.outpost.badge().0
}

fn tasks(h: &Harness) -> usize {
    h.rt.state.outpost.snap.as_ref().map(|s| s.tasks.len()).unwrap_or(0)
}

fn clear_and_type(h: &mut Harness, key: &str, current_len: usize, text: &str) {
    h.click(key);
    for _ in 0..current_len {
        h.press(Key::Backspace);
    }
    h.type_text(text);
}

#[test]
fn an_unpaired_computer_pairs_with_one_press_connects_pauses_runs_a_task_and_stops_it_and_is_removed() {
    let mut c = boot(Start::default());
    c.h.fake.answer("POST", "/api/outposts", 201, json!({ "id": "op_new", "name": "Ada's Mac", "token": DEVICE_TOKEN }));
    c.h.fake.answer("GET", "/api/outposts", 200, json!({ "outposts": [
        { "id": "op_new", "name": "Ada's Mac", "protocol": 2, "machine": "mac", "lastSeenAt": null, "createdAt": 1, "online": false, "incarnation": null, "info": null },
        { "id": "op1", "name": "Mac mini", "protocol": 2, "machine": "mini.local", "lastSeenAt": 1, "createdAt": 1, "online": true, "incarnation": "i1", "info": null } ] }));

    // Unpaired: one primary button, the name already filled in, the badge says so, and no live controls.
    assert_eq!(c.h.rt.state.outpost.badge().0, "Not paired");
    c.h.open_menu_page("outpost");
    c.h.until("the list of computers", |s| s.outposts.data.is_some());
    c.h.frames(2);
    assert!(c.h.has("outpost-enable") && c.h.has("outpost-name") && c.h.has("hd-computers"));
    assert!(!c.h.has("outpost-pause") && !c.h.has("outpost-stop") && !c.h.has("outpost-connect"));
    assert_eq!(c.h.rt.state.outpost.name.text, pim_outpost::pairing::default_name(), "pre-filled with this computer's name");
    assert!(c.ws.quiet_for(Duration::from_millis(300)), "nothing connects before the person says so");

    // The name is editable; one press pairs, keeps the credential, and connects.
    let len = c.h.rt.state.outpost.name.text.chars().count();
    clear_and_type(&mut c.h, "outpost-name", len, "Ada's Mac");
    c.h.click("outpost-enable");
    c.h.until_sent("pairing", "POST", "/api/outposts", 1);
    assert_eq!(c.h.fake.sent("POST", "/api/outposts")[0], json!({ "name": "Ada's Mac" }));
    let conn = c.ws.accept();
    assert_eq!(conn.authorization.as_deref(), Some(format!("Bearer {DEVICE_TOKEN}").as_str()), "it connects with the device credential Pim just made");
    let hello = conn.until("hello", |f| f["type"] == "hello");
    assert_eq!(hello["availability"], "online");
    c.h.until("online", |s| s.outpost.badge().0 == "Online");
    let kept = c.device.load().unwrap().expect("the credential is kept in the store");
    assert_eq!((kept.token.as_str(), kept.outpost_id.as_str(), kept.name.as_str()), (DEVICE_TOKEN, "op_new", "Ada's Mac"));
    assert_eq!(c.h.rt.state.outpost.badge().1, Tone::Good);

    // The page now has the live controls, and lists the other computers below, without this one among them.
    c.h.frames(3);
    for key in [
        "outpost-this",
        "outpost-pause",
        "outpost-reconnect",
        "outpost-stop",
        "outpost-unpair",
        "outpost-capability-files",
        "outpost-capability-exec",
        "outpost-capability-browser",
        "outpost-capability-desktop",
        "outpost-capability-coding",
        "outpost-capability-triggers",
        "outpost-log",
    ] {
        assert!(c.h.has(key), "no {key}");
    }
    assert!(!c.h.has("outpost-enable") && !c.h.has("outpost-permission-screen-recording"), "a platform with no permissions shows none");
    assert!(c.h.has("outpost-op1") && !c.h.has("outpost-op_new"), "this computer is not listed twice");
    let log: Vec<String> = c.h.rt.state.outpost.snap.as_ref().unwrap().logs.iter().map(|l| l.text.clone()).collect();
    assert!(log.iter().any(|l| l.contains("Paired as")) && log.iter().any(|l| l.contains("Connected to Pim")), "{log:?}");

    // Pause: the badge says so, the server is told, and a new call is refused.
    c.h.click("outpost-pause");
    let update = conn.until("the pause", |f| f["type"] == "capabilities_update" && f["availability"] == "paused");
    assert_eq!(update["capabilities"]["exec"]["status"], "temporarily_unavailable");
    c.h.until("paused", |s| s.outpost.badge().0 == "Paused");
    assert!(c.h.has("outpost-resume") && !c.h.has("outpost-pause"));
    conn.send(json!({ "type": "call", "id": "blocked", "op": "exec", "args": { "command": "echo nope" } }));
    assert_eq!(conn.until("the refusal", |f| f["type"] == "reply" && f["id"] == "blocked")["error"]["code"], "EPAUSED");
    let settings = c.h.dir.path().join("outpost-data/settings.json");
    assert!(pim_outpost::settings::Settings::load(&settings).paused, "a pause is remembered, so a restart does not undo it");
    c.h.click("outpost-resume");
    assert!(!pim_outpost::settings::Settings::load(&settings).paused);
    conn.until("the resume", |f| f["type"] == "capabilities_update" && f["availability"] == "online");
    c.h.until("online again", |s| s.outpost.badge().0 == "Online");

    // A task: it shows in the badge and the activity list, and Stop Current Task, inactive until now, ends it.
    c.h.rt.click("outpost-stop");
    c.h.frames(2);
    assert_eq!(tasks(&c.h), 0, "Stop does nothing when nothing runs");
    conn.send(json!({ "type": "call", "id": "long", "op": "exec", "args": { "command": "sleep 60", "agent": "claude" } }));
    c.h.until("the task", |s| s.outpost.snap.as_ref().is_some_and(|snap| !snap.tasks.is_empty()));
    c.h.frames(2);
    assert_eq!(badge(&c.h), "Online · 1 task");
    let task = c.h.rt.state.outpost.snap.as_ref().unwrap().tasks[0].clone();
    assert!(c.h.has(&format!("outpost-task-{}", task.id)), "the running task is listed");
    c.h.click("outpost-stop");
    let stopped = conn.until("the stopped call", |f| f["type"] == "reply" && f["id"] == "long");
    assert_eq!(stopped["error"]["code"], "ECANCELED");
    c.h.until("no task", |s| s.outpost.snap.as_ref().is_some_and(|snap| snap.tasks.is_empty() && !snap.receipts.is_empty()));
    c.h.frames(2);
    assert_eq!(badge(&c.h), "Online");
    assert!(c.h.has("outpost-receipt-0"), "what was done is listed");
    assert!(c.h.rt.accessibility_json().to_string().contains("Stopped"), "the stopped command's receipt says Stopped");

    // Unpairing asks first, then removes the computer from Pim, closes the connection and forgets the credential.
    c.h.click("outpost-unpair");
    assert!(c.h.has("outpost-unpair-confirm") && c.h.has("outpost-unpair-cancel"));
    c.h.click("outpost-unpair-cancel");
    assert!(c.h.has("outpost-unpair") && c.device.load().unwrap().is_some());
    c.h.click("outpost-unpair");
    c.h.click("outpost-unpair-confirm");
    c.h.until_sent("revoking", "DELETE", "/api/outposts/op_new", 1);
    c.h.until("unpaired", |s| s.outpost.snap.as_ref().is_some_and(|snap| snap.paired.is_none()));
    assert_eq!(conn.saw_close(Duration::from_secs(5)), Some(1000));
    assert!(c.device.load().unwrap().is_none());
    c.h.frames(3);
    assert!(c.h.has("outpost-enable") && !c.h.has("outpost-pause"));
    assert_eq!(c.h.rt.state.outpost.badge().0, "Not paired");
    let _ = &c.root;
}

#[test]
fn the_computer_cannot_be_enabled_without_being_signed_in_to_pim_and_a_refused_pairing_says_why() {
    let mut c = boot(Start { signed_in: false, ..Start::default() });
    c.h.open_menu_page("outpost");
    assert!(c.h.has("outpost-enable"));
    c.h.rt.click("outpost-enable");
    c.h.frames(2);
    assert!(c.h.fake.sent("POST", "/api/outposts").is_empty(), "there is no session to pair through");
    assert!(c.ws.quiet_for(Duration::from_millis(200)));

    let mut c = boot(Start::default());
    c.h.fake.answer("POST", "/api/outposts", 400, json!({ "error": "bad_request", "message": "Your plan has no more computers" }));
    c.h.open_menu_page("outpost");
    c.h.click("outpost-enable");
    c.h.until("the refusal", |s| s.outpost.error.is_some());
    assert!(c.h.rt.state.outpost.error.as_deref().unwrap().contains("Your plan has no more computers"));
    assert!(c.device.load().unwrap().is_none(), "nothing is kept for a pairing that failed");
    assert_eq!(c.h.rt.state.outpost.badge().0, "Not paired");
    c.h.frames(2);
    assert!(c.h.has("outpost-enable"), "it can be tried again");
    assert!(c.ws.quiet_for(Duration::from_millis(200)));
}

#[test]
fn a_paired_computer_connects_by_itself_at_launch_unless_it_was_left_paused() {
    // paired and not paused: connects with no press at all, even before anyone opens the page
    let mut c = boot(Start { paired: true, ..Start::default() });
    let conn = c.ws.accept();
    assert_eq!(conn.authorization.as_deref(), Some(format!("Bearer {DEVICE_TOKEN}").as_str()));
    conn.until("hello", |f| f["type"] == "hello");
    c.h.until("online", |s| s.outpost.badge().0 == "Online");

    // paired and left paused: it does not connect by itself, says Paused, and Connect connects it, still paused
    let mut c = boot(Start { paired: true, paused: true, ..Start::default() });
    assert!(c.ws.quiet_for(Duration::from_millis(500)), "a paused Outpost is not started behind the person's back");
    assert_eq!(badge(&c.h), "Paused");
    c.h.open_menu_page("outpost");
    assert!(c.h.has("outpost-connect") && c.h.has("outpost-resume"));
    c.h.click("outpost-connect");
    let conn = c.ws.accept();
    let hello = conn.until("hello", |f| f["type"] == "hello");
    assert_eq!(hello["availability"], "paused");
    assert_eq!(hello["capabilities"]["files"]["status"], "temporarily_unavailable");
    c.h.click("outpost-resume");
    conn.until("the resume", |f| f["type"] == "capabilities_update" && f["availability"] == "online");
    c.h.until("online", |s| s.outpost.badge().0 == "Online");
}

#[test]
fn the_toolbar_outpost_popover_is_on_every_active_tab_and_opens_the_outpost_page() {
    let mut c = boot(Start { paired: true, ..Start::default() });
    c.ws.accept();
    c.h.until("online", |s| s.outpost.badge().0 == "Online");
    for page in [PageKind::Coding, PageKind::Files, PageKind::Settings] {
        c.h.rt.update(move |s, _| s.open_page(page));
        c.h.frames(2);
        assert!(c.h.has("hd-computers"), "no header computers icon on {page:?}");
    }
    c.h.click("hd-computers");
    c.h.click("hd-menu");
    c.h.click("menu-outpost");
    assert_eq!(c.h.rt.state.active_page(), Some(PageKind::Outpost));
    assert_eq!(c.h.rt.state.active_page(), Some(PageKind::Outpost));
    c.h.until("the list", |s| s.outposts.data.is_some());
    c.h.frames(2);
    assert!(c.h.has("outpost-this"));
}

#[test]
fn a_lost_connection_shows_as_connecting_and_comes_back_by_itself() {
    let mut c = boot(Start { paired: true, ..Start::default() });
    let first = c.ws.accept();
    c.h.until("online", |s| s.outpost.badge().0 == "Online");
    drop(first); // the stand-in forgets its end: the socket closes
    let second = c.ws.accept();
    second.until("hello", |f| f["type"] == "hello");
    c.h.until("online again", |s| s.outpost.badge().0 == "Online");
}

#[test]
fn permissions_are_shown_as_they_are_each_opens_its_pane_and_refresh_reads_them_again() {
    let mut c = boot(Start {
        paired: true,
        gated: true,
        permissions: PermissionState { screen_recording: false, accessibility: false, automation: true },
        ..Start::default()
    });
    c.ws.accept();
    c.h.open_menu_page("outpost");
    c.h.until("the page", |s| s.outpost.snap.is_some());
    c.h.frames(3);
    for key in [
        "outpost-permission-screen-recording",
        "outpost-permission-accessibility",
        "outpost-permission-automation",
        "outpost-open-screen-recording",
        "outpost-open-accessibility",
        "outpost-open-automation",
        "outpost-permissions-refresh",
    ] {
        assert!(c.h.has(key), "no {key}");
    }
    let tree = c.h.rt.accessibility_json().to_string();
    assert_eq!(tree.matches("Needed").count(), 2, "two permissions are missing");
    assert_eq!(tree.matches("Allowed").count(), 1);
    c.h.click("outpost-open-screen-recording");
    c.h.click("outpost-open-accessibility");
    c.h.click("outpost-open-automation");
    assert_eq!(*c.platform.opened.lock().unwrap(), [Pane::ScreenRecording, Pane::Accessibility, Pane::Automation]);
    // the person turns them on in System Settings; Refresh reads them
    *c.platform.permissions.lock().unwrap() = PermissionState { screen_recording: true, accessibility: true, automation: true };
    c.h.click("outpost-permissions-refresh");
    c.h.until("all allowed", |s| s.outpost.snap.as_ref().is_some_and(|snap| snap.permissions.screen_recording && snap.permissions.accessibility));
    c.h.frames(2);
    let tree = c.h.rt.accessibility_json().to_string();
    assert_eq!((tree.matches("Needed").count(), tree.matches("Allowed").count()), (0, 3));
}

#[test]
fn a_computer_another_one_took_the_token_from_stops_and_says_so_and_a_removed_one_is_not_retried() {
    let mut c = boot(Start { paired: true, ..Start::default() });
    let conn = c.ws.accept();
    conn.until("hello", |f| f["type"] == "hello");
    c.h.until("online", |s| s.outpost.badge().0 == "Online");
    conn.close_with(4409);
    c.h.until("replaced", |s| s.outpost.badge().0 == "Replaced");
    assert_eq!(c.h.rt.state.outpost.badge().1, Tone::Bad);
    c.h.open_menu_page("outpost");
    c.h.frames(2);
    assert!(c.h.rt.accessibility_json().to_string().contains("Another computer connected"));
    assert!(c.h.has("outpost-connect"), "the person can take the token back");
    assert!(c.ws.quiet_for(Duration::from_millis(500)), "it does not fight for the token");

    // the computer was removed in Pim: its token is refused, and that ends the trying
    *c.ws.refuse.lock().unwrap() = Some(401);
    c.h.click("outpost-connect");
    c.h.until("removed", |s| s.outpost.badge().0 == "Removed");
    let attempts = *c.ws.attempts.lock().unwrap();
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(*c.ws.attempts.lock().unwrap(), attempts, "a refused token is not tried again");
    c.h.frames(2);
    assert!(c.h.rt.accessibility_json().to_string().contains("no longer accepts"));
}

#[test]
fn the_command_palette_pauses_resumes_reconnects_and_stops_the_outpost_and_opens_its_page() {
    let mut c = boot(Start { paired: true, ..Start::default() });
    let conn = c.ws.accept();
    conn.until("hello", |f| f["type"] == "hello");
    c.h.until("online", |s| s.outpost.badge().0 == "Online");

    c.h.chord('k');
    c.h.type_text("pause out");
    assert_eq!(c.h.rt.state.palette_results()[0].label, "Pause Outpost");
    assert!(!c.h.rt.state.palette_results().iter().any(|e| e.label == "Resume Outpost"), "only what makes sense now is offered");
    c.h.press(Key::Enter);
    conn.until("the pause", |f| f["type"] == "capabilities_update" && f["availability"] == "paused");
    c.h.until("paused", |s| s.outpost.badge().0 == "Paused");

    c.h.chord('k');
    c.h.type_text("resume");
    assert_eq!(c.h.rt.state.palette_results()[0].label, "Resume Outpost");
    c.h.press(Key::Enter);
    conn.until("the resume", |f| f["type"] == "capabilities_update" && f["availability"] == "online");
    c.h.until("online again", |s| s.outpost.badge().0 == "Online");

    // A task running, stopped from the palette.
    conn.send(json!({ "type": "call", "id": "long", "op": "exec", "args": { "command": "sleep 60", "agent": "claude" } }));
    c.h.until("the task", |s| s.outpost.snap.as_ref().is_some_and(|snap| !snap.tasks.is_empty()));
    c.h.chord('k');
    c.h.type_text("stop active");
    c.h.press(Key::Enter);
    assert_eq!(conn.until("the stopped call", |f| f["type"] == "reply" && f["id"] == "long")["error"]["code"], "ECANCELED");

    // Reconnect opens a new connection; Open Outpost goes to the page.
    c.h.chord('k');
    c.h.type_text("reconnect");
    c.h.press(Key::Enter);
    let again = c.ws.accept();
    again.until("hello", |f| f["type"] == "hello");
    c.h.chord('k');
    c.h.type_text("open outpost");
    c.h.press(Key::Enter);
    assert_eq!(c.h.rt.state.active_page(), Some(PageKind::Outpost));
}

#[test]
fn an_unpaired_computer_has_no_outpost_commands_but_still_a_way_to_its_page() {
    let mut c = boot(Start::default());
    let labels: Vec<String> = c.h.rt.state.palette_entries().into_iter().map(|e| e.label).collect();
    assert!(labels.contains(&"Open Outpost".to_string()));
    assert!(!labels.iter().any(|l| l.contains("Pause") || l.contains("Reconnect") || l.contains("Stop Active")), "{labels:?}");
    c.h.chord('k');
    c.h.type_text("open outpost");
    c.h.press(Key::Enter);
    assert_eq!(c.h.rt.state.active_page(), Some(PageKind::Outpost));
}
