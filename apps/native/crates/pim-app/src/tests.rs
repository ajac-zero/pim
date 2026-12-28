#![allow(dead_code)]
//! The whole Native Pim v2 app, driven like a person would: Rune's headless runtime runs the real view, key handling
//! and frame loop, and a fake Pim answers the requests it makes. Nothing here opens a window or a network connection.

use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use pim_client::api::{HttpRequest, HttpResponse, Transport};
use pim_client::credentials::{CredentialStore, Credentials, MemoryStore, ServerUrl};
use pim_client::model::Role;
use rune::{App, Env, Key, KeyEvent, Mods, Runtime};
use serde_json::{Value, json};

use crate::scenes;
use crate::state::{Phase, Pim};
use crate::tabs::{PageKind, TabKind};
use crate::theme::Appearance;

mod activity;
mod agents;
mod attach;
mod codemode;
mod coding;
mod context;
mod done;
mod followup;
mod history;
mod mcp;
mod notice;
mod outpost;
mod pages;
mod paste;
mod phone;
mod providers;
mod v2;

const TOKEN: &str = "pim_good";
const SERVER: &str = "https://pim.test";

/// A Pim that answers from a script and remembers what it was asked.
struct Fake {
    log: Mutex<Vec<HttpRequest>>,
    /// Paths whose answer is replaced, newest first: (method, path prefix, status, body).
    overrides: Mutex<Vec<(&'static str, String, u16, Value)>>,
    /// Paths answered with raw bytes (a picture), newest first.
    bytes: Mutex<Vec<(String, Vec<u8>)>>,
    /// Another address this Pim is reached by, as when a test serves its Live socket.
    alias: Mutex<Option<String>>,
    /// Requests for paths with this prefix wait until it is cleared.
    held: (Mutex<Option<String>>, Condvar),
    /// The next request for a path with this prefix is answered as things stand when asked, and sent only once told to.
    stalled: Mutex<Option<(String, std::sync::mpsc::Receiver<()>)>>,
}

impl Fake {
    fn new() -> Arc<Fake> {
        Arc::new(Fake {
            log: Mutex::default(),
            overrides: Mutex::default(),
            bytes: Mutex::default(),
            alias: Mutex::default(),
            held: Default::default(),
            stalled: Mutex::default(),
        })
    }

    fn stall_next(&self, prefix: &str) -> std::sync::mpsc::Sender<()> {
        let (release, released) = std::sync::mpsc::channel();
        *self.stalled.lock().unwrap() = Some((prefix.to_string(), released));
        release
    }

    fn answer(&self, method: &'static str, prefix: &str, status: u16, body: Value) {
        self.overrides.lock().unwrap().insert(0, (method, prefix.to_string(), status, body));
    }

    fn hold(&self, prefix: Option<&str>) {
        *self.held.0.lock().unwrap() = prefix.map(str::to_string);
        self.held.1.notify_all();
    }

    fn answer_bytes(&self, prefix: &str, bytes: Vec<u8>) {
        self.bytes.lock().unwrap().insert(0, (prefix.to_string(), bytes));
    }

    fn requests(&self) -> Vec<(String, String, Option<Value>)> {
        self.log
            .lock()
            .unwrap()
            .iter()
            .map(|r| (r.method.as_str().to_string(), r.url.replace(SERVER, ""), r.body.as_ref().and_then(|b| serde_json::from_slice(b).ok())))
            .collect()
    }

    fn sent(&self, method: &str, prefix: &str) -> Vec<Value> {
        self.requests().into_iter().filter(|(m, p, _)| m == method && p.starts_with(prefix)).map(|(_, _, b)| b.unwrap_or(Value::Null)).collect()
    }

    fn count(&self, method: &str, prefix: &str) -> usize {
        self.requests().iter().filter(|(m, p, _)| m == method && p.starts_with(prefix)).count()
    }
}

impl Transport for Fake {
    fn execute(&self, request: &HttpRequest) -> pim_client::Result<HttpResponse> {
        let mut request = request.clone();
        if let Some(alias) = &*self.alias.lock().unwrap() {
            request.url = request.url.replacen(alias.as_str(), SERVER, 1);
        }
        self.log.lock().unwrap().push(request.clone());
        let stalled = {
            let mut stalled = self.stalled.lock().unwrap();
            if stalled.as_ref().is_some_and(|(prefix, _)| request.url.replace(SERVER, "").starts_with(prefix.as_str())) { stalled.take() } else { None }
        };
        let answer = self.answer_to(&request);
        if let Some((_, released)) = stalled {
            let _ = released.recv_timeout(Duration::from_secs(10));
        }
        answer
    }
}

impl Fake {
    fn answer_to(&self, request: &HttpRequest) -> pim_client::Result<HttpResponse> {
        let is_pim = request.url.starts_with(SERVER);
        let path = request.url.replace(SERVER, "");
        let method = request.method.as_str();
        drop(self.held.1.wait_while(self.held.0.lock().unwrap(), |held| held.as_ref().is_some_and(|p| path.starts_with(p.as_str()))).unwrap());
        if is_pim && request.header("authorization") != Some(&format!("Bearer {TOKEN}")) {
            return Ok(HttpResponse::json(401, &json!({ "error": "unauthorized" })));
        }
        if let Some((_, bytes)) = self.bytes.lock().unwrap().iter().find(|(p, _)| path.starts_with(p.as_str()) || request.url.starts_with(p.as_str())) {
            return Ok(HttpResponse { status: 200, headers: vec![("content-type".into(), "image/png".into())], body: bytes.clone() });
        }
        if let Some((_, _, status, body)) = self.overrides.lock().unwrap().iter().find(|(m, p, _, _)| *m == method && path.starts_with(p.as_str())) {
            return Ok(HttpResponse::json(*status, body));
        }
        let ok = |v: Value| Ok(HttpResponse::json(200, &v));
        match (method, path.split('?').next().unwrap_or("")) {
            ("GET", "/api/approvals") => ok(json!({ "approvals": [] })),
            ("GET", "/api/notifications") => ok(json!({ "notifications": [] })),
            ("GET", "/api/triggers") => ok(json!({ "triggers": [], "nextCursor": null })),
            ("GET", "/api/memory") => ok(json!({ "count": 0, "scopes": [] })),
            ("GET", "/api/memory/log") => ok(json!({ "entries": [] })),
            ("GET", "/api/mcp") => ok(json!({ "servers": [{ "id": "mcp1", "name": "Gmail", "url": "", "state": "ready", "tools": [] }] })),
            ("GET", "/api/account") => ok(json!({ "username": "ada", "ownerId": "o_1", "role": "admin" })),
            ("GET", "/api/agents") => ok(json!({ "agents": [
                { "id": "ag1", "name": "Ada", "role": "Researcher", "default": true, "color": "teal", "model": null },
                { "id": "ag2", "name": "Bo", "role": "Analyst", "default": false, "color": "orange", "model": null } ] })),
            ("GET", "/api/model") => ok(json!({ "model": scenes::models()[0], "choices": scenes::models() })),
            ("GET", "/api/snapshot/sidebar") => ok(scenes::sidebar_json()),
            ("GET", "/api/snapshot/chat/c1") => ok(scenes::chat_json(false)),
            ("GET", p) if p.starts_with("/api/snapshot/chat/") => ok(json!({ "messages": [], "queue": [], "nextBefore": null, "liveCursor": null })),
            ("GET", p) if p.ends_with("/context") => ok(
                json!({ "context": { "tokens": 42000, "window": 200000, "compactAt": 180000, "keepRecent": 20000, "model": "claude-sonnet-5-5", "provider": "own:gateway" } }),
            ),
            ("GET", p) if p.ends_with("/cost") => ok(json!({ "total": 0.03, "cacheHitRatio": 0.65, "models": [], "coding": [] })),
            ("POST", p) if p.ends_with("/compact") => {
                Ok(HttpResponse::json(202, &json!({ "session": "c1", "commandId": "compact-1", "tokens": 42000, "duplicate": false })))
            }
            ("POST", p) if p.ends_with("/fork") => ok(json!({ "id": "c1-fork", "title": "Plan the Lisbon trip (fork #1)" })),
            ("GET", "/api/outposts") => ok(
                json!({ "outposts": scenes::outposts().iter().map(|o| json!({ "id": o.id, "name": o.name, "protocol": o.protocol, "machine": o.machine, "lastSeenAt": o.last_seen_at, "createdAt": o.created_at, "online": o.online, "incarnation": o.incarnation, "info": null })).collect::<Vec<_>>() }),
            ),
            ("GET", "/api/coding/threads") => ok(
                json!({ "threads": [{ "id": "t1", "repo": "https://github.com/ajac-zero/pim.git", "branch": "pim/fix", "task": "Fix the login redirect loop", "state": "running", "harness": "amp", "unread": true, "createdAt": 1, "updatedAt": 2 }] }),
            ),
            ("GET", "/api/files") => ok(
                json!({ "path": "/workspace", "entries": scenes::files().iter().map(|e| json!({ "name": e.name, "path": e.path, "type": if e.kind == pim_client::model::FileKind::Directory { "directory" } else { "file" }, "size": e.size, "updatedAt": e.updated_at })).collect::<Vec<_>>() }),
            ),
            ("GET", "/api/files/content") => {
                let hash = "a".repeat(64);
                let body = if request.url.contains("trip.openui") { scenes::FORM } else { scenes::NOTES };
                Ok(HttpResponse { status: 200, headers: vec![("etag".into(), format!("\"{hash}\""))], body: body.as_bytes().to_vec() })
            }
            ("PUT", "/api/files/content") => ok(json!({ "path": "/workspace/notes.md", "sha256": "b".repeat(64), "size": 3 })),
            ("POST", "/api/sessions") => Ok(HttpResponse::json(201, &json!({ "id": "new1" }))),
            ("POST", p) if p.ends_with("/messages") => Ok(HttpResponse::json(202, &json!({ "operationId": "x", "accepted": true }))),
            _ => Ok(HttpResponse { status: 204, headers: vec![], body: vec![] }),
        }
    }
}

struct Harness {
    rt: Runtime<Pim>,
    fake: Arc<Fake>,
    store: Arc<MemoryStore>,
    dir: tempfile::TempDir,
}

/// A color as `#rrggbb`.
fn hex(c: rune::Color) -> String {
    c.hex()[..7].to_lowercase()
}

fn key(key: Key) -> KeyEvent {
    KeyEvent { key, mods: Mods::default() }
}

impl Harness {
    fn boot(scene: fn(&mut Pim)) -> Harness {
        Self::boot_with(Fake::new(), Arc::new(MemoryStore::new()), scene, true)
    }

    fn boot_with(fake: Arc<Fake>, store: Arc<MemoryStore>, scene: fn(&mut Pim), attach: bool) -> Harness {
        Self::boot_sized(fake, store, scene, attach, (1180.0, 1000.0))
    }

    fn boot_sized(fake: Arc<Fake>, store: Arc<MemoryStore>, scene: fn(&mut Pim), attach: bool, size: (f32, f32)) -> Harness {
        let dir = tempfile::tempdir().unwrap();
        let app = App::new(crate::app::spec());
        let handle = app.handle();
        let mut pim = Pim::new(dir.path().to_path_buf(), store.clone());
        pim.handle = Some(handle);
        pim.transport = Some(fake.clone());
        // Never the real clipboard: a test that wants a picture says so.
        pim.clipboard_image = Arc::new(|| None);
        // Nor the real file panel.
        pim.file_picker = Arc::new(Vec::new);
        pim.phase = Phase::SignedOut;
        scene(&mut pim);
        if attach && pim.phase == Phase::Ready {
            let client = pim.client_for(Credentials::new(ServerUrl::parse(SERVER).unwrap(), TOKEN));
            pim.attach(client);
        }
        let mut rt = app.with_state(pim).headless_runtime(size, Env::new(true, 1.0));
        rt.frame(0.0);
        Harness { rt, fake, store, dir }
    }

    fn frames(&mut self, n: usize) {
        for _ in 0..n {
            self.rt.frame(1.0 / 60.0);
        }
    }

    fn until(&mut self, what: &str, mut done: impl FnMut(&Pim) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            self.frames(2);
            if done(&self.rt.state) {
                return;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        panic!("timed out waiting for {what}");
    }

    fn until_sent(&mut self, what: &str, method: &str, prefix: &str, n: usize) {
        let fake = self.fake.clone();
        self.until(what, move |_| fake.count(method, prefix) >= n);
    }

    fn click(&mut self, key: &str) {
        assert!(self.rt.find(key).is_some(), "there is no element {key}");
        self.rt.click(key);
        self.frames(2);
    }

    fn has(&self, key: &str) -> bool {
        self.rt.find(key).is_some()
    }

    fn press(&mut self, key_: Key) {
        self.rt.key(key(key_));
        self.frames(2);
    }

    fn chord(&mut self, c: char) {
        self.rt.key(KeyEvent { key: Key::Command(c), mods: Mods { cmd: true, ..Mods::default() } });
        self.frames(2);
    }

    fn shift_chord(&mut self, c: char) {
        self.rt.key(KeyEvent { key: Key::Command(c), mods: Mods { cmd: true, shift: true, ..Mods::default() } });
        self.frames(2);
    }

    fn type_text(&mut self, text: &str) {
        for ch in text.chars() {
            self.rt.key(key(Key::Text(ch.to_string())));
        }
        self.frames(2);
    }

    /// Opens a tool page via the top Liquid Glass header bar or its Account/Pages popover.
    fn open_menu_page(&mut self, slug: &str) {
        match slug {
            "files" => self.click("hd-files"),
            "coding" => { self.rt.update(|s, _| s.open_page(crate::tabs::PageKind::Coding)); self.frames(2); },
            "triggers" => self.click("hd-schedule"),
            "settings" => self.click("hd-settings"),
            other => {
                self.click("hd-menu");
                let k = format!("menu-{other}");
                self.click(&k);
            }
        }
    }
}

// ---- signing in ----

#[test]
fn first_launch_asks_for_a_server_and_a_token_and_keeps_them_only_when_pim_accepts() {
    let mut h = Harness::boot(|_| {});
    assert!(h.has("auth-server") && h.has("auth-token") && h.has("auth-connect"));

    // Nothing typed: the form says what is missing and sends nothing.
    h.click("auth-connect");
    assert!(h.rt.state.auth.error.as_deref().unwrap().contains("Enter your Pim"), "{:?}", h.rt.state.auth.error);

    // A wrong token is refused with words, and nothing is kept.
    h.click("auth-server");
    h.type_text("pim.test");
    h.click("auth-token");
    h.type_text("pim_wrong");
    assert_eq!(h.rt.state.auth.token.text, "pim_wrong");
    h.click("auth-connect");
    h.until("the refusal", |s| !s.auth.busy && s.auth.error.is_some());
    assert!(h.rt.state.auth.error.as_deref().unwrap().contains("did not accept"));
    assert_eq!(h.rt.state.phase, Phase::SignedOut);
    assert!(h.store.load(&ServerUrl::parse(SERVER).unwrap()).unwrap().is_none());

    // The right token connects, lands on the New Tab page with greeting & agent medallions, and remembers the server.
    for _ in 0.."pim_wrong".len() {
        h.press(Key::Backspace);
    }
    h.type_text(TOKEN);
    h.click("auth-connect");
    h.until("the sidebar data", |s| s.phase == Phase::Ready && !s.sidebar.sessions.is_empty());
    assert_eq!(h.store.load(&ServerUrl::parse(SERVER).unwrap()).unwrap().as_deref(), Some(TOKEN));
    assert_eq!(crate::prefs::Prefs::load(h.dir.path()).server.as_deref(), Some(SERVER));
    assert_eq!(h.fake.count("GET", "/api/account"), 2, "one refused, one accepted");
    h.until("the account and agents", |s| s.account.is_some() && !s.agents.is_empty() && !s.models.is_empty());
    h.frames(3);
    assert_eq!(h.rt.state.account.as_ref().unwrap().display_name(), "ada");
    assert!(h.has("new-tab") && h.has("new-tab-prompt") && h.has("sb-chat-c1"));
}

#[test]
fn the_token_is_masked_in_the_field() {
    let mut h = Harness::boot(|_| {});
    h.click("auth-token");
    h.type_text("pim_secret");
    assert!(h.rt.state.auth.token.is_secure());
    let tree = h.rt.accessibility_json().to_string();
    assert!(!tree.contains("pim_secret"), "a secure field never reaches the accessibility tree");
}

#[test]
fn a_saved_token_signs_in_at_launch_and_a_refused_one_returns_to_the_screen() {
    let store = Arc::new(MemoryStore::new());
    store.save(&Credentials::new(ServerUrl::parse(SERVER).unwrap(), TOKEN)).unwrap();
    let dir = tempfile::tempdir().unwrap();
    crate::prefs::Prefs { server: Some(SERVER.into()), ..Default::default() }.save(dir.path());

    let launch = |store: Arc<MemoryStore>, fake: Arc<Fake>| {
        let app = App::new(crate::app::spec());
        let handle = app.handle();
        let mut pim = Pim::new(dir.path().to_path_buf(), store);
        pim.handle = Some(handle);
        pim.transport = Some(fake);
        pim.start();
        let mut rt = app.with_state(pim).headless_runtime((1180.0, 760.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt
    };
    let fake = Fake::new();
    let mut rt = launch(store.clone(), fake.clone());
    assert_eq!(rt.state.phase, Phase::Ready, "no sign-in screen flashes for a saved token");
    let deadline = Instant::now() + Duration::from_secs(8);
    while rt.state.sidebar.sessions.is_empty() && Instant::now() < deadline {
        rt.frame(1.0 / 60.0);
        std::thread::sleep(Duration::from_millis(15));
    }
    assert_eq!(rt.state.sidebar.sessions.len(), 5);

    // Revoked token signs out and forgets stored credential.
    let fake = Fake::new();
    fake.answer("GET", "/api/account", 401, json!({ "error": "unauthorized" }));
    fake.answer("GET", "/api/agents", 401, json!({ "error": "unauthorized" }));
    let mut rt = launch(store.clone(), fake);
    let deadline = Instant::now() + Duration::from_secs(8);
    while rt.state.phase == Phase::Ready && Instant::now() < deadline {
        rt.frame(1.0 / 60.0);
        std::thread::sleep(Duration::from_millis(15));
    }
    assert_eq!(rt.state.phase, Phase::SignedOut);
    assert!(rt.state.auth.error.as_deref().unwrap().contains("did not accept"));
    assert!(store.load(&ServerUrl::parse(SERVER).unwrap()).unwrap().is_none(), "a refused token is forgotten");
}

// ---- opening chats & sending via Reply Mode ----

#[test]
fn opening_a_chat_follows_it_marks_it_read_and_draws_its_transcript_with_sidebar_and_composer() {
    let mut h = Harness::boot(scenes::signed_in);
    h.click("sb-chat-c2");
    assert_eq!(h.rt.state.active_chat_id(), Some("c2"));
    h.until_sent("the read mark", "POST", "/api/sessions/c2/read", 1);

    h.rt.update(|s, _| s.open_chat("c1"));
    h.until("the transcript", |s| s.chat.as_ref().is_some_and(|c| c.id == "c1" && c.messages.len() == 5));
    h.frames(3);
    assert!(h.has("user-1") && h.has("assistant-4") && h.has("activity-activity:after:1"));
    assert!(!h.has("reply-msg-4") && h.has("retry-msg-4") && h.has("fork-msg-4") && h.has("hd-compact") && !h.has("compact-msg-4") && h.has("cost-msg-4"));
    assert!(h.has("composer"), "persistent bottom composer is always visible in chat");
    assert!(h.has("sidebar") && h.has("arc-shell"), "Arc framed shell and sidebar are present");
}

#[test]
fn a_first_message_from_agent_medallion_makes_the_chat_and_sends_it() {
    let mut h = Harness::boot(scenes::signed_in);
    h.click("nt-agent-pill");
    h.click("ntagent-ag2");
    assert!(h.has("new-tab-prompt") && h.has("new-tab-input"));
    h.click("new-tab-input");
    h.type_text("Hello Bo");
    h.press(Key::Enter);
    h.until_sent("the message", "POST", "/api/sessions/new1/messages", 1);
    assert_eq!(h.fake.sent("POST", "/api/sessions")[0], json!({ "agent": "ag2" }));
    let sent = &h.fake.sent("POST", "/api/sessions/new1/messages")[0];
    assert_eq!((sent["text"].as_str(), sent["content"].as_str()), (Some("Hello Bo"), Some("Hello Bo")));
    assert!(sent["operationId"].as_str().is_some_and(|id| id.len() >= 32 && sent["commandId"] == sent["operationId"]));
    h.until("the new chat open", |s| s.active_chat_id() == Some("new1"));
    assert_eq!(h.rt.state.composer.text, "");
    assert!(h.has("composer"), "composer remains anchored at bottom");
}

#[test]
fn enter_sends_and_shift_enter_adds_a_line_in_reply_mode() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    assert!(h.has("composer-input"));
    h.click("composer-input");
    h.type_text("one");
    h.rt.key(KeyEvent { key: Key::Enter, mods: Mods { shift: true, ..Mods::default() } });
    h.type_text("two");
    assert_eq!(h.rt.state.composer.text, "one\ntwo");
    assert_eq!(h.fake.count("POST", "/api/sessions/c1/messages"), 0, "Shift+Enter does not send");
    h.press(Key::Enter);
    h.until_sent("the message", "POST", "/api/sessions/c1/messages", 1);
    assert_eq!(h.fake.sent("POST", "/api/sessions/c1/messages")[0]["text"], "one\ntwo");
}

#[test]
fn an_empty_composer_sends_nothing() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.click("composer-input");
    h.type_text("   ");
    h.press(Key::Enter);
    h.frames(10);
    assert_eq!(h.fake.count("POST", "/api/sessions/c1/messages"), 0);
}

#[test]
fn the_model_and_thinking_chosen_in_the_composer_are_set_on_the_chat_before_the_message() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.rt.update(|s, _| {
        s.enter_reply_mode(None, None);
        s.pending_model = Some(pim_client::model::ModelRef { provider: "own:gateway".into(), id: "small".into() });
        s.pending_thinking = Some("medium".into());
    });
    h.frames(2);
    h.click("composer-input");
    h.type_text("hi");
    h.press(Key::Enter);
    h.until_sent("the message", "POST", "/api/sessions/c1/messages", 1);
    let order: Vec<(String, String)> =
        h.fake.requests().into_iter().filter(|(m, p, _)| m != "GET" && p.starts_with("/api/sessions/c1/")).map(|(m, p, _)| (m, p)).collect();
    let steps: Vec<&str> = order.iter().map(|(_, p)| p.rsplit('/').next().unwrap()).collect();
    let (model, thinking, message) =
        (steps.iter().position(|p| *p == "model"), steps.iter().position(|p| *p == "thinking"), steps.iter().position(|p| *p == "messages"));
    assert!(model < message && thinking < message && model.is_some() && thinking.is_some(), "{steps:?}");
    assert_eq!(h.fake.sent("PUT", "/api/sessions/c1/model")[0], json!({ "provider": "own:gateway", "id": "small" }));
    assert_eq!(h.fake.sent("PUT", "/api/sessions/c1/thinking")[0], json!({ "level": "medium" }));
    assert!(h.rt.state.pending_model.is_none() && h.rt.state.pending_thinking.is_none());
}

#[test]
fn while_the_agent_works_send_becomes_stop_and_stop_aborts_the_run() {
    let mut h = Harness::boot(|s| {
        scenes::open_chat(s, true);
        s.enter_reply_mode(None, None);
    });
    h.until("the chat", |s| s.chat.is_some());
    h.frames(3);
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("\"Stop\""), "the button says Stop while the agent works");
    h.click("composer-send");
    h.until_sent("the abort", "POST", "/api/sessions/c1/abort", 1);
    assert!(h.fake.sent("POST", "/api/sessions/c1/abort")[0]["commandId"].as_str().is_some());
}

#[test]
fn done_marks_a_chat_done_and_reopen_brings_it_back_via_session_info_popover() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.click("done-toggle");
    h.until_sent("done", "POST", "/api/sessions/c1/done", 1);

    let mut h = Harness::boot(|s| {
        scenes::open_chat(s, false);
        s.tabs.open_chat("c5");
    });
    h.click("done-toggle");
    h.until_sent("reopen", "POST", "/api/sessions/c5/reopen", 1);
}

// ---- the window & settings ----

#[test]
fn shortcuts_do_nothing_on_the_sign_in_screen() {
    let mut h = Harness::boot(|_| {});
    h.chord('t');
    h.chord('n');
    h.chord(',');
    assert_eq!(h.rt.state.tabs.len(), 1);
    assert_eq!(h.rt.state.tabs.active_tab().kind, TabKind::NewTab);
}

#[test]
fn the_theme_switches_between_apple_daylight_and_warm_dark_and_is_remembered() {
    let mut h = Harness::boot(|s| scenes::open_page(s, PageKind::Settings));
    assert_eq!(h.rt.state.prefs.appearance, Appearance::Light, "Apple Daylight is default");
    assert_eq!(hex(h.rt.state.tokens().background), "#fbfaf7");
    h.click("theme-dark");
    assert_eq!(h.rt.state.prefs.appearance, Appearance::Dark);
    assert_eq!(hex(h.rt.state.tokens().background), "#141418");
    assert_eq!(crate::prefs::Prefs::load(h.dir.path()).appearance, Appearance::Dark);
    h.click("theme-light");
    assert_eq!(crate::prefs::Prefs::load(h.dir.path()).appearance, Appearance::Light);
}

#[test]
fn disconnect_asks_first_then_forgets_the_token_and_returns_to_the_sign_in_screen() {
    let store = Arc::new(MemoryStore::new());
    store.save(&Credentials::new(ServerUrl::parse(SERVER).unwrap(), TOKEN)).unwrap();
    let mut h = Harness::boot_with(Fake::new(), store.clone(), |s| scenes::open_page(s, PageKind::Settings), true);
    h.click("signout");
    assert_eq!(h.rt.state.phase, Phase::Ready, "one press only asks");
    assert!(h.has("signout-confirm") && h.has("signout-cancel"));
    h.click("signout-cancel");
    assert!(h.has("signout") && !h.has("signout-confirm"));
    h.click("signout");
    h.click("signout-confirm");
    assert_eq!(h.rt.state.phase, Phase::SignedOut);
    assert!(store.load(&ServerUrl::parse(SERVER).unwrap()).unwrap().is_none());
    assert!(h.has("auth-connect"));
    assert!(h.rt.state.sidebar.sessions.is_empty() && h.rt.state.conn.is_none());
}

#[test]
fn the_pages_load_what_they_show_when_opened_via_user_menu() {
    let mut h = Harness::boot(scenes::signed_in);
    h.open_menu_page("outpost");
    h.until("outposts", |s| s.outposts.data.is_some());
    h.frames(2);
    assert!(h.has("outpost-op1") && h.has("outpost-op2"));
    h.open_menu_page("coding");
    h.until("threads", |s| s.coding.data.is_some());
    h.frames(2);
    assert!(h.has("thread-t1"));
    h.open_menu_page("files");
    h.until("files", |s| s.canvas.entries.data.is_some());
    h.frames(2);
    assert!(h.has("file-/workspace/notes.md"));
}

#[test]
fn a_computer_notice_reads_who_is_online_again() {
    let mut h = Harness::boot(scenes::signed_in);
    let listing = |online: bool| json!({ "outposts": [{ "id": "op1", "name": "M1 Native", "protocol": 2, "online": online }] });
    h.fake.answer("GET", "/api/outposts", 200, listing(true));
    h.open_menu_page("outpost");
    h.until("online", |s| s.outposts.data.as_ref().is_some_and(|o| o.len() == 1 && o[0].online));
    h.fake.answer("GET", "/api/outposts", 200, listing(false));
    h.rt.update(|s, tx| s.handle_notice("computer", &Value::Null, tx));
    h.until("offline", |s| s.outposts.data.as_ref().is_some_and(|o| !o[0].online));
}

#[test]
fn a_refused_call_in_the_middle_of_a_session_signs_out_while_other_failures_only_say_so() {
    let mut h = Harness::boot(scenes::signed_in);
    h.fake.answer("GET", "/api/outposts", 500, json!({ "error": "boom", "message": "Pim is having a moment" }));
    h.open_menu_page("outpost");
    h.until("the error", |s| s.outposts.error.is_some());
    assert_eq!(h.rt.state.phase, Phase::Ready);
    assert_eq!(h.rt.state.outposts.error.as_deref(), Some("Pim is having a moment"));
    h.fake.answer("GET", "/api/coding/threads", 401, json!({ "error": "unauthorized" }));
    h.open_menu_page("coding");
    h.until("sign-out", |s| s.phase == Phase::SignedOut);
    assert!(h.rt.state.auth.error.is_some());
}

// ---- replies & OpenUI ----

#[test]
fn the_newest_ui_block_is_live_and_a_submitted_form_sends_its_turn_with_a_trailer() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.until("the transcript", |s| s.chat.is_some());
    h.frames(3);
    let key = h.rt.state.ui.focus.clone().expect("the block in the reply is live");
    assert!(key.starts_with("msg:4:"), "{key}");
    h.click("root/TextInput@name#0");
    h.type_text("Ada");
    let buttons = h.rt.find_all_by_role("button", "Plan it");
    assert_eq!(buttons.len(), 1, "the button is drawn natively");
    h.rt.click_by_role("button", "Plan it");
    h.until_sent("the turn", "POST", "/api/sessions/c1/messages", 1);
    let turn = h.fake.sent("POST", "/api/sessions/c1/messages")[0]["text"].as_str().unwrap().to_string();
    let (readable, trailer) = turn.split_once("\n\n```ui-response\n").expect("a readable part, then a trailer");
    assert!(readable.starts_with("Plan my trip"), "{readable}");
    let trailer: Value = serde_json::from_str(trailer.strip_suffix("\n```").unwrap()).unwrap();
    assert_eq!(trailer["messageId"], "4");
    assert_eq!(trailer["block"].as_str().unwrap(), pim_client::transcript::ui_block_id(scenes::FORM));
    assert_eq!(trailer["values"]["name"], "Ada");
}

const COPY_OPEN: &str = r#"root = Stack([copy, open, bad])
copy = Button("Copy it", Action([@Copy("hello clipboard")]))
open = Button("Open docs", Action([@OpenUrl("https://example.com/docs")]))
bad = Button("Open bad", Action([@OpenUrl("http://example.com/insecure")]))"#;

fn with_actions_block(s: &mut Pim) {
    scenes::open_chat(s, false);
    s.tabs.active_tab_mut().canvas_open = true;
    let file = crate::state::OpenFile {
        path: "/workspace/actions.openui".into(),
        kind: crate::state::FileKind2::OpenUi,
        edit: rune::TextEdit::new(COPY_OPEN),
        saved: COPY_OPEN.into(),
        sha256: None,
        loading: false,
        saving: false,
        editing: false,
        error: None,
        web_url: None,
        title: None,
        reload_seq: 0,
    };
    let key = file.key();
    s.canvas.file = Some(file);
    s.ui.feed(&key, COPY_OPEN, true);
    s.ui.focus(&key);
}

#[test]
fn copy_puts_text_on_the_clipboard_and_open_url_opens_only_safe_https_links() {
    let mut h = Harness::boot(with_actions_block);
    h.frames(3);
    h.rt.click_by_role("button", "Copy it");
    h.frames(4);
    assert_eq!(h.rt.state.notice.as_deref(), Some("Copied"));

    h.rt.click_by_role("button", "Open docs");
    h.frames(4);
    let opened: Vec<String> = h.rt.take_url_requests().into_iter().map(|u| u.to_string()).collect();
    assert_eq!(opened, vec!["https://example.com/docs"]);

    h.rt.click_by_role("button", "Open bad");
    h.frames(4);
    assert!(h.rt.take_url_requests().is_empty(), "http is never opened");
    assert!(h.rt.state.notice.as_deref().unwrap().contains("Only https links"));
}

#[test]
fn only_one_view_is_live_and_a_card_brings_another_into_focus() {
    let mut h = Harness::boot(|s| {
        scenes::open_chat(s, false);
        s.tabs.active_tab_mut().canvas_open = true;
        s.canvas.file = Some(crate::state::OpenFile {
            path: "/workspace/trip.openui".into(),
            kind: crate::state::FileKind2::OpenUi,
            edit: rune::TextEdit::new(scenes::FORM),
            saved: scenes::FORM.into(),
            sha256: None,
            loading: false,
            saving: false,
            editing: false,
            error: None,
            web_url: None,
            title: None,
            reload_seq: 0,
        });
    });
    h.until("the transcript", |s| s.chat.is_some());
    h.frames(3);
    assert!(h.has("canvas-openui-card") && !h.has("canvas-openui"));
    h.click("canvas-openui-card");
    assert!(h.has("canvas-openui"));
}

#[test]
fn a_reply_streaming_in_feeds_its_block_as_it_arrives() {
    let mut h = Harness::boot(|s| {
        scenes::signed_in(s);
        s.tabs.open_chat("c1");
    });
    let partial = "Here:\n\n```ui\nroot = Stack([title])\ntitle = Title(\"Half a form\")\n".to_string();
    let page: pim_client::model::ChatPage = serde_json::from_value(json!({ "messages": [
        { "id": "9", "role": "assistant", "parts": [{ "type": "text", "text": partial }], "timestamp": 1, "partial": true } ], "liveCursor": "c:1:1" }))
    .unwrap();
    h.rt.update(|s, _| {
        let view = pim_client::view::ChatView::from_page("c1", &page, true);
        let tree = s.trees.entry("c1".into()).or_insert_with(|| crate::tree::ConversationTree::new("c1"));
        tree.sync_from_chat(&view);
        s.chat = Some(Arc::new(view));
        s.sync_ui_blocks();
    });
    h.frames(3);
    assert!(h.rt.state.ui.focus.as_deref().is_some_and(|k| k.starts_with("msg:9:")));
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("Half a form"), "the heading is on screen before the fence closes");
    assert!(h.rt.find_all_by_role("button", "Plan it").is_empty());
}

// ---- the transcript ----

fn long_chat(s: &mut Pim) {
    scenes::open_chat(s, false);
    let mut messages: Vec<Value> = (0..60)
        .map(|i| json!({ "id": format!("m{i}"), "role": if i % 2 == 0 { "user" } else { "assistant" }, "parts": [{ "type": "text", "text": format!("Message number {i}, with enough words to take a line of its own in the transcript.") }], "timestamp": 1000 + i }))
        .collect();
    messages.push(json!({ "id": "m61", "role": "user", "parts": [{ "type": "text", "text": "the last one" }], "timestamp": 2000 }));
    let page: pim_client::model::ChatPage = serde_json::from_value(json!({ "messages": messages, "liveCursor": "c:1:1" })).unwrap();
    let view = pim_client::view::ChatView::from_page("c1", &page, false);
    let mut tree = crate::tree::ConversationTree::new("c1");
    tree.sync_from_chat(&view);
    s.trees.insert("c1".into(), tree);
    s.chat = Some(Arc::new(view));
}

#[test]
fn the_transcript_follows_new_messages_at_the_bottom_and_leaves_a_reader_of_history_alone() {
    let mut h = Harness::boot(long_chat);
    h.frames(10);
    assert_eq!(h.rt.scroll_pinned("transcript"), Some(true), "it opens at the latest message");

    let add = |h: &mut Harness, n: usize| {
        let mut chat = (**h.rt.state.chat.as_ref().unwrap()).clone();
        chat.messages.push(pim_client::model::Message {
            id: format!("n{n}"),
            role: Role::Assistant,
            parts: vec![pim_client::model::MessagePart::Text { text: "New reply with several words in it. ".repeat(30) }],
            timestamp: 3000 + n as i64,
            stop_reason: None,
            error: None,
            compaction: false,
            direct_reply: false,
            steer_queued: false,
            partial: false,
            ui_state: None,
            usage: None,
            cost: None,
        });
        h.rt.update(|s, _| {
            if let Some(tree) = s.trees.get_mut("c1") {
                tree.sync_from_chat(&chat);
            }
            s.chat = Some(Arc::new(chat));
        });
        h.frames(10);
    };
    add(&mut h, 1);
    assert_eq!(h.rt.scroll_at_bottom("transcript"), Some(true), "a new message at the bottom is followed");

    // Scrolling up to read stops following: the next message arrives off screen.
    h.rt.wheel(600.0, 300.0, 400.0);
    h.frames(30);
    assert_eq!(h.rt.scroll_pinned("transcript"), Some(false));
    let messages = h.rt.state.chat.as_ref().unwrap().messages.len();
    add(&mut h, 2);
    assert_eq!(h.rt.state.chat.as_ref().unwrap().messages.len(), messages + 1);
    assert_eq!(h.rt.scroll_pinned("transcript"), Some(false), "reading history is never hijacked");
    assert_eq!(h.rt.scroll_at_bottom("transcript"), Some(false));
}

// ---- the canvas ----

#[test]
fn a_file_opens_in_the_canvas_edits_and_saves_against_the_hash_it_was_read_with() {
    let mut h = Harness::boot(scenes::signed_in);
    h.open_menu_page("files");
    h.until("files", |s| s.canvas.entries.data.is_some());
    h.frames(2);
    h.click("file-/workspace/notes.md");
    h.until("the file", |s| s.canvas.file.as_ref().is_some_and(|f| !f.loading));
    h.frames(2);
    assert!(h.has("canvas-markdown"), "Markdown is read as Markdown");
    assert!(!h.has("canvas-save"), "nothing to save yet");
    h.click("canvas-mode");
    h.click("canvas-editor");
    h.type_text("!");
    assert!(h.rt.state.canvas.file.as_ref().unwrap().dirty());
    h.frames(2);
    assert!(h.has("canvas-save"));
    h.click("canvas-save");
    h.until_sent("the write", "PUT", "/api/files/content", 1);
    let put = h.fake.log.lock().unwrap().iter().find(|r| r.method.as_str() == "PUT").cloned().unwrap();
    assert_eq!(put.header("if-match"), Some(format!("\"{}\"", "a".repeat(64)).as_str()));
    assert!(String::from_utf8_lossy(put.body.as_ref().unwrap()).contains('!'));
    h.until("saved", |s| s.canvas.file.as_ref().is_some_and(|f| !f.dirty()));
    assert_eq!(h.rt.state.canvas.file.as_ref().unwrap().sha256.as_deref(), Some("b".repeat(64).as_str()));
}

#[test]
fn a_save_that_finds_the_file_changed_says_so_and_keeps_what_was_typed() {
    let mut h = Harness::boot(scenes::signed_in);
    h.fake.answer("PUT", "/api/files/content", 412, json!({ "error": "precondition_failed", "message": "The file changed since it was read" }));
    h.open_menu_page("files");
    h.until("files", |s| s.canvas.entries.data.is_some());
    h.frames(2);
    h.click("file-/workspace/notes.md");
    h.until("the file", |s| s.canvas.file.as_ref().is_some_and(|f| !f.loading));
    h.click("canvas-mode");
    h.click("canvas-editor");
    h.type_text("mine");
    h.frames(2);
    h.click("canvas-save");
    h.until("the refusal", |s| s.canvas.file.as_ref().is_some_and(|f| f.error.is_some()));
    let file = h.rt.state.canvas.file.as_ref().unwrap();
    assert!(file.error.as_deref().unwrap().contains("changed in Pim"));
    assert!(file.dirty() && file.edit.text.contains("mine"));
}

#[test]
fn an_openui_file_draws_live_in_the_canvas() {
    let mut h = Harness::boot(scenes::signed_in);
    h.open_menu_page("files");
    h.until("files", |s| s.canvas.entries.data.is_some());
    h.frames(2);
    h.click("file-/workspace/trip.openui");
    h.until("the file", |s| s.canvas.file.as_ref().is_some_and(|f| !f.loading));
    h.frames(3);
    assert!(h.has("canvas-openui"));
    assert!(h.rt.accessibility_json().to_string().contains("Where should I start?"));
    h.click("canvas-close");
    assert!(!h.rt.state.tabs.active_tab().canvas_open);
}

#[test]
fn pim_v3_openui_demo_renders_title_sliders_table_and_reactive_math() {
    use openui_rune::HostState;
    const DEMO: &str = r#"$hours = 4
$rate = 3
heading = Title("Interactive project planner")
intro = Text("Canvas demo - Sample data, not a real estimate. Move the sliders to recalculate.")
hours = Slider("hours", "Hours per day", 1, 8, $hours, 1, "h")
rate = Slider("rate", "Tasks per hour", 1, 6, $rate, 1)
result = Text("Daily capacity: " + ($hours * $rate) + " tasks")
summary = Card([hours, rate, result], "Capacity calculator")
r1 = TableRow(["Design", "Ready", "6"])
r2 = TableRow(["Build", "In progress", "12"])
r3 = TableRow(["Review", "Queued", "4"])
table = Table(["Stage", "Status", "Sample tasks"], [r1, r2, r3])
reset = Button("Reset calculator", @Reset($hours, $rate))
root = Stack([heading, intro, summary, table, reset])"#;
    let mut h = Harness::boot(|s| {
        scenes::open_chat(s, false);
        s.tabs.active_tab_mut().canvas_open = true;
        let file = crate::state::OpenFile {
            path: "/workspace/demos/openui-demo.openui".into(),
            kind: crate::state::FileKind2::OpenUi,
            edit: rune::TextEdit::new(DEMO),
            saved: DEMO.into(),
            sha256: None,
            loading: false,
            saving: false,
            editing: false,
            error: None,
            web_url: None,
            title: None,
            reload_seq: 0,
        };
        let key = file.key();
        s.canvas.file = Some(file);
        s.ui.feed(&key, DEMO, true);
        s.ui.focus(&key);
    });
    h.frames(3);
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("Interactive project planner"), "Title rendered");
    assert!(tree.contains("Capacity calculator"), "Card title rendered");
    assert!(tree.contains("Hours per day"), "Slider label rendered");
    assert!(tree.contains("Daily capacity: 12 tasks"), "Reactive math rendered");
    assert!(tree.contains("Design") && tree.contains("In progress") && tree.contains("Queued"), "Table rows rendered");
    assert!(!tree.contains("No rows"), "Table is not empty");

    h.rt.update(|s, _| {
        s.openui().controller.write("$hours", openui_lang::Value::Num(6.0));
    });
    h.frames(2);
    let updated = h.rt.accessibility_json().to_string();
    assert!(updated.contains("Daily capacity: 18 tasks"), "Updated reactive math rendered: {updated}");

    h.rt.click_by_role("button", "Reset calculator");
    h.frames(3);
    let after_reset = h.rt.accessibility_json().to_string();
    assert!(after_reset.contains("Daily capacity: 12 tasks"), "Reset restored $hours*$rate to 12");
}
