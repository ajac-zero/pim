//! The whole app, driven like a person would: Rune's headless runtime runs the real view, key handling and frame loop,
//! and a fake Pim answers the requests it makes. Nothing here opens a window or a network connection.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use pim_client::api::{HttpRequest, HttpResponse, Transport};
use pim_client::credentials::{CredentialStore, Credentials, MemoryStore, ServerUrl};
use pim_client::model::Role;
use rune::{App, Env, Key, KeyEvent, Mods, Runtime};
use serde_json::{Value, json};

use crate::scenes;
use crate::state::{Nav, Phase, Pim, Target};
use crate::theme::Appearance;

mod outpost;
mod pages;

const TOKEN: &str = "pim_good";
const SERVER: &str = "https://pim.test";

/// A Pim that answers from a script and remembers what it was asked.
struct Fake {
    log: Mutex<Vec<HttpRequest>>,
    /// Paths whose answer is replaced, newest first: (method, path prefix, status, body).
    overrides: Mutex<Vec<(&'static str, String, u16, Value)>>,
    /// Paths answered with raw bytes (a picture), newest first.
    bytes: Mutex<Vec<(String, Vec<u8>)>>,
}

impl Fake {
    fn new() -> Arc<Fake> {
        Arc::new(Fake { log: Mutex::default(), overrides: Mutex::default(), bytes: Mutex::default() })
    }

    fn answer(&self, method: &'static str, prefix: &str, status: u16, body: Value) {
        self.overrides.lock().unwrap().insert(0, (method, prefix.to_string(), status, body));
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
        self.log.lock().unwrap().push(request.clone());
        let path = request.url.replace(SERVER, "");
        let method = request.method.as_str();
        if request.header("authorization") != Some(&format!("Bearer {TOKEN}")) {
            return Ok(HttpResponse::json(401, &json!({ "error": "unauthorized" })));
        }
        if let Some((_, bytes)) = self.bytes.lock().unwrap().iter().find(|(p, _)| path.starts_with(p.as_str())) {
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
            ("GET", "/api/account") => ok(json!({ "username": "ada", "ownerId": "o_1", "role": "admin" })),
            ("GET", "/api/agents") => ok(json!({ "agents": [
                { "id": "ag1", "name": "Ada", "role": "Researcher", "default": true, "color": "teal", "model": null },
                { "id": "ag2", "name": "Bo", "role": "Analyst", "default": false, "color": "orange", "model": null } ] })),
            ("GET", "/api/model") => ok(json!({ "model": scenes::models()[0], "choices": scenes::models() })),
            ("GET", "/api/snapshot/sidebar") => ok(scenes::sidebar_json()),
            ("GET", "/api/snapshot/chat/c1") => ok(scenes::chat_json(false)),
            ("GET", p) if p.starts_with("/api/snapshot/chat/") => ok(json!({ "messages": [], "queue": [], "nextBefore": null, "liveCursor": null })),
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
    /// The app as launched with `scene` applied. A scene that is signed in is attached to the fake Pim; others stay signed out.
    fn boot(scene: fn(&mut Pim)) -> Harness {
        Self::boot_with(Fake::new(), Arc::new(MemoryStore::new()), scene, true)
    }

    fn boot_with(fake: Arc<Fake>, store: Arc<MemoryStore>, scene: fn(&mut Pim), attach: bool) -> Harness {
        let dir = tempfile::tempdir().unwrap();
        let app = App::new(crate::app::spec());
        let handle = app.handle();
        let mut pim = Pim::new(dir.path().to_path_buf(), store.clone());
        pim.handle = Some(handle);
        pim.transport = Some(fake.clone());
        pim.phase = Phase::SignedOut;
        scene(&mut pim);
        if attach && pim.phase == Phase::Ready {
            let client = pim.client_for(Credentials::new(ServerUrl::parse(SERVER).unwrap(), TOKEN));
            pim.attach(client);
        }
        let mut rt = app.with_state(pim).headless_runtime((1180.0, 1000.0), Env::new(true, 1.0));
        rt.frame(0.0);
        Harness { rt, fake, store, dir }
    }

    fn frames(&mut self, n: usize) {
        for _ in 0..n {
            self.rt.frame(1.0 / 60.0);
        }
    }

    /// Runs frames until `done` holds, which background work and Live events need to get there.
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

    /// Runs frames until Pim has been asked `n` times with `method` for a path that starts with `prefix`.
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

    fn type_text(&mut self, text: &str) {
        for ch in text.chars() {
            self.rt.key(key(Key::Text(ch.to_string())));
        }
        self.frames(2);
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

    // The right token connects, is kept in the store, and the server is remembered.
    for _ in 0.."pim_wrong".len() {
        h.press(Key::Backspace);
    }
    h.type_text(TOKEN);
    h.click("auth-connect");
    h.until("the sidebar", |s| s.phase == Phase::Ready && !s.sidebar.sessions.is_empty());
    assert_eq!(h.store.load(&ServerUrl::parse(SERVER).unwrap()).unwrap().as_deref(), Some(TOKEN));
    assert_eq!(crate::prefs::Prefs::load(h.dir.path()).server.as_deref(), Some(SERVER));
    assert_eq!(h.fake.count("GET", "/api/account"), 2, "one refused, one accepted");
    h.until("the account and agents", |s| s.account.is_some() && !s.agents.is_empty() && !s.models.is_empty());
    assert_eq!(h.rt.state.account.as_ref().unwrap().display_name(), "ada");
    assert!(h.has("new-chat") && h.has("chat-c1"));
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

    // The token was revoked in Pim: the next call is refused, and the screen comes back with a line saying so.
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

// ---- the sidebar ----

#[test]
fn the_sidebar_lists_agents_active_chats_and_a_done_section_that_opens() {
    let mut h = Harness::boot(scenes::signed_in);
    for page in ["Chats", "Agents", "Triggers", "Memory", "Notifications", "Outpost", "Coding", "Files"] {
        assert!(h.has(&format!("nav-{page}")), "no {page}");
    }
    assert!(!h.has("nav-Settings") && h.has("footer-settings"), "Settings is the gear in the footer");
    assert!(!h.has("agent-ag1"), "the agents to start a chat with are folded away");
    h.click("agents-section");
    assert!(h.has("agent-ag1") && h.has("agent-ag2") && h.has("agent-ag3"));
    assert!(h.has("chat-c1") && h.has("chat-c4"), "an untitled chat is listed too");
    assert!(!h.has("chat-c5"), "a Done chat is folded away");
    h.click("done-section");
    assert!(h.has("chat-c5"));
    h.click("done-section");
    assert!(!h.has("chat-c5"));
}

#[test]
fn search_filters_chats_by_title_and_agent() {
    let mut h = Harness::boot(scenes::signed_in);
    h.click("search");
    h.type_text("lisbon");
    assert!(h.has("chat-c1") && !h.has("chat-c2") && !h.has("chat-c3"));
    assert!(!h.has("agent-ag1"), "the agents step aside while searching");
    for _ in 0..6 {
        h.press(Key::Backspace);
    }
    h.type_text("cy");
    assert!(h.has("chat-c4") && !h.has("chat-c1") && !h.has("chat-c2"), "by agent name");
    // A search finds Done chats too, without opening their section.
    for _ in 0..2 {
        h.press(Key::Backspace);
    }
    h.type_text("wedding");
    assert!(h.has("chat-c5"));
}

#[test]
fn opening_a_chat_follows_it_marks_it_read_and_draws_its_transcript() {
    let mut h = Harness::boot(scenes::signed_in);
    h.click("chat-c2");
    assert_eq!(h.rt.state.target, Target::Chat("c2".into()));
    h.until_sent("the read mark", "POST", "/api/sessions/c2/read", 1);
    h.click("chat-c1");
    h.until("the transcript", |s| s.chat.as_ref().is_some_and(|c| c.id == "c1" && c.messages.len() == 5));
    h.frames(3);
    assert!(h.has("user-1") && h.has("assistant-4") && h.has("activity-activity:4"), "messages, reply and the folded work are on screen");
    assert!(h.has("done-toggle") && h.has("canvas-toggle") && h.has("composer") && h.has("send"));
}

// ---- sending ----

#[test]
fn a_first_message_makes_the_chat_with_the_chosen_agent_and_sends_it() {
    let mut h = Harness::boot(scenes::signed_in);
    h.click("new-chat");
    assert_eq!(h.rt.state.target, Target::NewChat);
    // The agent picker names whom the chat is with; Bo is chosen.
    h.rt.update(|s, _| s.new_chat_agent = Some("ag2".into()));
    h.click("composer");
    h.type_text("Hello Bo");
    h.press(Key::Enter);
    h.until_sent("the message", "POST", "/api/sessions/new1/messages", 1);
    assert_eq!(h.fake.sent("POST", "/api/sessions")[0], json!({ "agent": "ag2" }));
    let sent = &h.fake.sent("POST", "/api/sessions/new1/messages")[0];
    assert_eq!((sent["text"].as_str(), sent["content"].as_str()), (Some("Hello Bo"), Some("Hello Bo")));
    assert!(sent["operationId"].as_str().is_some_and(|id| id.len() >= 32 && sent["commandId"] == sent["operationId"]));
    h.until("the new chat open", |s| s.target == Target::Chat("new1".into()));
    assert_eq!(h.rt.state.composer.text, "", "the field is clear for the next message");
}

#[test]
fn enter_sends_and_shift_enter_adds_a_line() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.click("composer");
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
    h.click("composer");
    h.type_text("   ");
    h.press(Key::Enter);
    h.frames(10);
    assert_eq!(h.fake.count("POST", "/api/sessions/c1/messages"), 0);
}

#[test]
fn the_model_and_thinking_chosen_in_the_composer_are_set_on_the_chat_before_the_message() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.rt.update(|s, _| {
        s.pending_model = Some(pim_client::model::ModelRef { provider: "own:gateway".into(), id: "small".into() });
        s.pending_thinking = Some("medium".into());
    });
    h.click("composer");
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
    assert!(h.rt.state.pending_model.is_none() && h.rt.state.pending_thinking.is_none(), "the choice was applied, not kept to apply again");
}

#[test]
fn while_the_agent_works_send_becomes_stop_and_stop_aborts_the_run() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, true));
    h.until("the chat", |s| s.chat.is_some());
    h.frames(3);
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("\"Stop\""), "the button says Stop while the agent works");
    h.click("send");
    h.until_sent("the abort", "POST", "/api/sessions/c1/abort", 1);
    assert!(h.fake.sent("POST", "/api/sessions/c1/abort")[0]["commandId"].as_str().is_some());
}

#[test]
fn done_marks_a_chat_done_and_reopen_brings_it_back() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.click("done-toggle");
    h.until_sent("done", "POST", "/api/sessions/c1/done", 1);
    let mut h = Harness::boot(|s| {
        scenes::open_chat(s, false);
        s.target = Target::Chat("c5".into());
    });
    h.click("done-toggle");
    h.until_sent("reopen", "POST", "/api/sessions/c5/reopen", 1);
}

// ---- the window ----

#[test]
fn shortcuts_start_a_chat_search_open_settings_and_fold_the_sidebar() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.chord('n');
    assert_eq!(h.rt.state.target, Target::NewChat);
    h.chord(',');
    assert_eq!(h.rt.state.nav, Nav::Settings);
    h.chord('b');
    assert!(!h.rt.state.sidebar_open && !h.has("sidebar"));
    assert!(h.has("show-sidebar"), "a button at the top brings it back");
    // Chat search shows a hidden sidebar and focuses the field.
    h.chord('f');
    assert!(h.rt.state.sidebar_open && h.has("search"));
    assert_eq!(h.rt.presented_focus_key(), Some("search"));
    h.chord('b');
    assert!(!h.rt.state.sidebar_open);
    h.chord('b');
    assert!(h.rt.state.sidebar_open);
    // The choice is remembered for the next launch.
    assert!(crate::prefs::Prefs::load(h.dir.path()).sidebar_open);
}

#[test]
fn shortcuts_do_nothing_on_the_sign_in_screen() {
    let mut h = Harness::boot(|_| {});
    h.chord('n');
    h.chord(',');
    assert_eq!(h.rt.state.nav, Nav::Chats);
    assert_eq!(h.rt.state.target, Target::Empty);
}

#[test]
fn the_theme_switches_between_tokyo_night_and_day_and_is_remembered() {
    let mut h = Harness::boot(|s| {
        scenes::signed_in(s);
        s.nav = Nav::Settings;
    });
    assert_eq!(hex(h.rt.state.tokens().background), "#1a1b26");
    h.click("theme-light");
    assert_eq!(h.rt.state.prefs.appearance, Appearance::Light);
    assert_eq!(hex(h.rt.state.tokens().background), "#e6e7ed");
    assert_eq!(crate::prefs::Prefs::load(h.dir.path()).appearance, Appearance::Light);
    h.click("theme-dark");
    assert_eq!(crate::prefs::Prefs::load(h.dir.path()).appearance, Appearance::Dark);
}

#[test]
fn disconnect_asks_first_then_forgets_the_token_and_returns_to_the_sign_in_screen() {
    let store = Arc::new(MemoryStore::new());
    store.save(&Credentials::new(ServerUrl::parse(SERVER).unwrap(), TOKEN)).unwrap();
    let mut h = Harness::boot_with(
        Fake::new(),
        store.clone(),
        |s| {
            scenes::signed_in(s);
            s.nav = Nav::Settings;
        },
        true,
    );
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
    assert!(h.rt.state.sidebar.sessions.is_empty() && h.rt.state.conn.is_none(), "nothing of the account stays in memory");
}

#[test]
fn the_pages_load_what_they_show_when_opened() {
    let mut h = Harness::boot(scenes::signed_in);
    h.click("nav-Outpost");
    h.until("outposts", |s| s.outposts.data.is_some());
    h.frames(2);
    assert!(h.has("outpost-op1") && h.has("outpost-op2"));
    h.click("nav-Coding");
    h.until("threads", |s| s.coding.data.is_some());
    h.frames(2);
    assert!(h.has("thread-t1"));
    h.click("nav-Files");
    h.until("files", |s| s.canvas.entries.data.is_some());
    h.frames(2);
    assert!(h.rt.state.canvas_open, "Files opens the canvas beside it");
    assert!(h.has("file-/workspace/notes.md"));
}

#[test]
fn a_refused_call_in_the_middle_of_a_session_signs_out_while_other_failures_only_say_so() {
    let mut h = Harness::boot(scenes::signed_in);
    h.fake.answer("GET", "/api/outposts", 500, json!({ "error": "boom", "message": "Pim is having a moment" }));
    h.click("nav-Outpost");
    h.until("the error", |s| s.outposts.error.is_some());
    assert_eq!(h.rt.state.phase, Phase::Ready);
    assert_eq!(h.rt.state.outposts.error.as_deref(), Some("Pim is having a moment"));
    h.fake.answer("GET", "/api/coding/threads", 401, json!({ "error": "unauthorized" }));
    h.click("nav-Coding");
    h.until("sign-out", |s| s.phase == Phase::SignedOut);
    assert!(h.rt.state.auth.error.is_some());
}

// ---- replies ----

#[test]
fn the_newest_ui_block_is_live_and_a_submitted_form_sends_its_turn_with_a_trailer() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.until("the transcript", |s| s.chat.is_some());
    h.frames(3);
    let key = h.rt.state.ui.focus.clone().expect("the block in the reply is live");
    assert!(key.starts_with("msg:4:"), "{key}");
    // Fill the form in and press its button.
    let fields = h.rt.state.ui.live_ref().controller.collect_field_keys();
    assert!(!fields.is_empty(), "the form's fields are there");
    h.click(&fields[0]);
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
copy = Buttons([Button("Copy it", Action([@Copy("hello clipboard")]))])
open = Buttons([Button("Open docs", Action([@OpenUrl("https://example.com/docs")]))])
bad = Buttons([Button("Open bad", Action([@OpenUrl("http://example.com/insecure")]))])"#;

fn with_actions_block(s: &mut Pim) {
    scenes::open_chat(s, false);
    s.canvas_open = true;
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
        s.canvas_open = true;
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
        });
    });
    h.until("the transcript", |s| s.chat.is_some());
    h.frames(3);
    // The reply's block is live; the canvas file waits behind a card.
    assert!(h.has("ui-msg:4:".to_string().as_str()) || h.rt.elements().iter().any(|e| e.key.as_deref().is_some_and(|k| k.starts_with("ui-msg:4:"))));
    assert!(h.has("canvas-openui-card") && !h.has("canvas-openui"));
    h.click("canvas-openui-card");
    assert!(h.has("canvas-openui"));
    assert!(h.rt.elements().iter().any(|e| e.key.as_deref().is_some_and(|k| k.starts_with("ui-card-msg:4:"))), "and the reply's block takes the card's place");
}

#[test]
fn a_reply_streaming_in_feeds_its_block_as_it_arrives() {
    let mut h = Harness::boot(|s| {
        scenes::signed_in(s);
        s.target = Target::Chat("c1".into());
    });
    // The block's fence is still open: the first statements already draw.
    let partial = "Here:\n\n```ui\nroot = Stack([title])\ntitle = TextContent(\"Half a form\", \"large-heavy\")\n".to_string();
    let page: pim_client::model::ChatPage = serde_json::from_value(json!({ "messages": [
        { "id": "9", "role": "assistant", "parts": [{ "type": "text", "text": partial }], "timestamp": 1, "partial": true } ], "liveCursor": "c:1:1" }))
    .unwrap();
    h.rt.update(|s, _| {
        s.chat = Some(Arc::new(pim_client::view::ChatView::from_page("c1", &page, true)));
        s.sync_ui_blocks();
    });
    h.frames(3);
    assert!(h.rt.state.ui.focus.as_deref().is_some_and(|k| k.starts_with("msg:9:")));
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("Half a form"), "the heading is on screen before the fence closes");
    // Streaming never hands the fence's unfinished text to a person as a form to submit.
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
    s.chat = Some(Arc::new(pim_client::view::ChatView::from_page("c1", &page, false)));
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
        });
        h.rt.update(|s, _| s.chat = Some(Arc::new(chat)));
        h.frames(10);
    };
    add(&mut h, 1);
    assert_eq!(h.rt.scroll_at_bottom("transcript"), Some(true), "a new message at the bottom is followed");

    // Scrolling up to read stops the following: the next message arrives off screen.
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
    h.click("nav-Files");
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
    assert_eq!(h.rt.state.canvas.file.as_ref().unwrap().sha256.as_deref(), Some("b".repeat(64).as_str()), "the next save is against the new hash");
}

#[test]
fn a_save_that_finds_the_file_changed_says_so_and_keeps_what_was_typed() {
    let mut h = Harness::boot(scenes::signed_in);
    h.fake.answer("PUT", "/api/files/content", 412, json!({ "error": "precondition_failed", "message": "The file changed since it was read" }));
    h.click("nav-Files");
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
    assert!(file.dirty() && file.edit.text.contains("mine"), "the person's words are not thrown away");
}

#[test]
fn an_openui_file_draws_live_in_the_canvas() {
    let mut h = Harness::boot(scenes::signed_in);
    h.click("nav-Files");
    h.until("files", |s| s.canvas.entries.data.is_some());
    h.frames(2);
    h.click("file-/workspace/trip.openui");
    h.until("the file", |s| s.canvas.file.as_ref().is_some_and(|f| !f.loading));
    h.frames(3);
    assert!(h.has("canvas-openui"));
    assert!(h.rt.accessibility_json().to_string().contains("Where should I start?"));
    // Closing the file lets its view go.
    h.click("canvas-back");
    assert!(h.rt.state.canvas.file.is_none() && h.rt.state.ui.is_empty());
}

// ---- a real Pim ----

/// The app, signed in and talking to a running Pim over HTTP and the Live socket:
/// `PIM_TEST_URL=http://localhost:8787 PIM_TEST_TOKEN=pim_… cargo test -p pim-app -- --ignored against_a_real_pim`.
#[test]
#[ignore = "needs PIM_TEST_URL and PIM_TEST_TOKEN"]
fn against_a_real_pim() {
    let (url, token) = (std::env::var("PIM_TEST_URL").expect("PIM_TEST_URL"), std::env::var("PIM_TEST_TOKEN").expect("PIM_TEST_TOKEN"));
    let dir = tempfile::tempdir().unwrap();
    let app = App::new(crate::app::spec());
    let handle = app.handle();
    let mut pim = Pim::new(dir.path().to_path_buf(), Arc::new(MemoryStore::new()));
    pim.handle = Some(handle);
    pim.phase = Phase::SignedOut;
    let mut h = Harness {
        rt: app.with_state(pim).headless_runtime((1180.0, 1000.0), Env::new(true, 1.0)),
        fake: Fake::new(),
        store: Arc::new(MemoryStore::new()),
        dir,
    };
    h.rt.frame(0.0);

    h.click("auth-server");
    h.type_text(&url);
    h.click("auth-token");
    h.type_text(&token);
    h.click("auth-connect");
    h.until("signing in", |s| s.phase == Phase::Ready);
    h.until("Live", |s| s.status == pim_client::live::LiveStatus::Live && s.account.is_some() && !s.agents.is_empty() && !s.models.is_empty());

    h.click("new-chat");
    h.click("composer");
    h.type_text("hello from the native app");
    h.press(Key::Enter);
    h.until("the chat", |s| matches!(s.target, Target::Chat(_)));
    h.until("the reply", |s| {
        s.chat.as_ref().is_some_and(|c| c.messages.iter().any(|m| m.role == Role::Assistant && m.text().contains("hello from the native app")))
    });
    let Target::Chat(id) = h.rt.state.target.clone() else { unreachable!() };
    h.until("the chat in the sidebar", |s| s.session(&id).is_some());
    h.frames(3);
    assert!(h.has(&format!("chat-{id}")));
    assert!(h.rt.accessibility_json().to_string().contains("hello from the native app"), "the reply is drawn");
}
