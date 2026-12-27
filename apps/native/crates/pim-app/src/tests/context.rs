//! The context fill bar stays true while the person stays in one chat: what Live says of the chat makes the app ask
//! Pim again, and the bar shows the live token count meanwhile.

use std::sync::mpsc::{Sender, channel};

use pim_client::engine::Event;
use pim_client::live::LiveUpdate;
use pim_client::view::SidebarState;

use super::*;
use crate::state::Popover;
use crate::view::popovers::context_reading;

const PATH: &str = "/api/sessions/c1/context";

/// The Live side of the sidebar, as the engine holds and reports it.
struct Sidebar {
    state: SidebarState,
    tx: Sender<Event>,
    commit: u64,
}

impl Sidebar {
    /// One `sidebar.summary` of a chat, carrying its whole summary as Pim sends it. Draws no frame.
    fn tell(&mut self, h: &mut Harness, chat: &str, extra: Value) {
        self.commit += 1;
        let mut summary = json!({ "agent": { "id": "ag1", "name": "Ada" }, "createdAt": 1 });
        summary.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        self.state.apply(&LiveUpdate {
            topic: "sidebar".into(),
            cursor: format!("p:1:{}", self.commit + 1),
            kind: "sidebar.summary".into(),
            data: json!({ "chatId": chat, "title": "Chat", "busy": false, "updatedAt": scenes::NOW + self.commit as i64, "summary": summary }),
            skipped: None,
        });
        self.tx.send(Event::Sidebar(Arc::new(self.state.clone()))).unwrap();
        h.rt.update(|s, tx| s.drain(tx));
    }

    fn tokens(&mut self, h: &mut Harness, tokens: i64) {
        self.tell(h, "c1", json!({ "contextTokens": tokens }));
    }
}

fn context(tokens: i64, window: i64, compact_at: Option<i64>) -> Value {
    json!({ "context": { "tokens": tokens, "window": window, "compactAt": compact_at, "model": "claude-sonnet-5-5", "provider": "own:gateway" } })
}

/// The scene's chats with nothing running, so that only what a test says changes.
fn idle_sidebar() -> SidebarState {
    let mut state = scenes::sidebar();
    state.sessions.iter_mut().for_each(|s| s.busy = false);
    state
}

/// The app on the chat `c1` with nothing yet known of its context; `first` is what Pim says of it from the start, as
/// the app may ask while booting.
fn open(first: Value) -> (Harness, Sidebar) {
    let fake = Fake::new();
    fake.answer("GET", PATH, 200, first);
    let mut snapshot = scenes::sidebar_json();
    snapshot["sessions"][0]["busy"] = json!(false);
    fake.answer("GET", "/api/snapshot/sidebar", 200, snapshot);
    let scene: fn(&mut Pim) = |s| {
        scenes::open_chat(s, false);
        s.session_context = None;
        s.context_of = None;
        s.sidebar = Arc::new(idle_sidebar());
    };
    let mut h = Harness::boot_with(fake, Arc::new(MemoryStore::new()), scene, true);
    let (tx, rx) = channel();
    h.rt.update(|s, _| s.events = Some(rx));
    (h, Sidebar { state: idle_sidebar(), tx, commit: 0 })
}

fn shown(h: &Harness) -> (i64, Option<i64>, String) {
    let r = context_reading(&h.rt.state).expect("a reading");
    (r.tokens, r.window, r.percent())
}

/// Waits for the answer to the latest request, then checks the toolbar and the popover say the same.
fn assert_shows(h: &mut Harness, tokens: &str, percent: &str) {
    let want = format!("{tokens} tokens ({percent})");
    h.until(&want, |s| context_reading(s).is_some_and(|r| r.percent() == percent) && s.context_of.as_ref().is_some());
    h.frames(3);
    if h.rt.state.popover != Some(Popover::Context) {
        h.rt.update(|s, _| s.popover = Some(Popover::Context));
        h.frames(3);
    }
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains(&format!("Context window · {percent}")), "toolbar: {percent}");
    assert!(tree.contains(&want), "popover: {want}");
}

#[test]
fn live_token_counts_refetch_the_context_while_the_chat_stays_open() {
    let (mut h, mut live) = open(context(42_000, 200_000, Some(180_000)));
    live.tokens(&mut h, 42_000);
    h.until_sent("the first context", "GET", PATH, 1);
    assert_shows(&mut h, "42.0k / 200.0k", "21%");

    for (n, tokens, text, percent) in [(2, 120_000, "120.0k / 200.0k", "60%"), (3, 18_000, "18.0k / 200.0k", "9%")] {
        h.fake.answer("GET", PATH, 200, context(tokens, 200_000, Some(180_000)));
        live.tokens(&mut h, tokens);
        h.until_sent("the refetch", "GET", PATH, n);
        assert_shows(&mut h, text, percent);
        h.until_sent("the cost", "GET", "/api/sessions/c1/cost", n);
    }

    // Saying the same again asks nothing.
    live.tokens(&mut h, 18_000);
    h.frames(10);
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(h.fake.count("GET", PATH), 3);
}

#[test]
fn the_bar_follows_live_at_once_while_the_refetch_is_out_or_fails() {
    let (mut h, mut live) = open(context(42_000, 1_000_000, None));
    live.tokens(&mut h, 42_000);
    assert_shows(&mut h, "42.0k / 1.0M", "4%");

    h.fake.answer("GET", PATH, 500, json!({ "error": "down" }));
    live.tokens(&mut h, 120_000);
    // Before any answer can have been taken in.
    assert_eq!(shown(&h), (120_000, Some(1_000_000), "12%".into()));
    h.until_sent("the refetch", "GET", PATH, 2);
    assert_shows(&mut h, "120.0k / 1.0M", "12%");
}

#[test]
fn a_model_change_refetches_the_context_and_its_window() {
    let (mut h, mut live) = open(context(42_000, 200_000, None));
    live.tokens(&mut h, 42_000);
    assert_shows(&mut h, "42.0k / 200.0k", "21%");

    // Picked in the composer.
    h.rt.update(|s, _| {
        s.pending_model = Some(pim_client::model::ModelRef { provider: "own:gateway".into(), id: "small".into() });
        s.refresh_session_meta();
    });
    h.until_sent("the refetch for the pick", "GET", PATH, 2);

    // Another model answered.
    h.fake.answer("GET", PATH, 200, context(42_000, 1_000_000, None));
    live.tell(&mut h, "c1", json!({ "contextTokens": 42_000, "contextModel": { "provider": "own:gateway", "id": "small" } }));
    h.until_sent("the refetch for the answer", "GET", PATH, 3);
    assert_shows(&mut h, "42.0k / 1.0M", "4%");
}

#[test]
fn before_pim_answers_the_window_is_the_answering_models_and_never_a_guess() {
    let (mut h, mut live) = open(json!({ "context": null }));
    h.rt.update(|s, _| s.models[1].context_window = Some(400_000));
    live.tell(&mut h, "c1", json!({ "contextTokens": 100_000, "contextModel": { "provider": "own:gateway", "id": "small" } }));
    assert_eq!(shown(&h), (100_000, Some(400_000), "25%".into()));

    // The default model's window is not listed: no percentage is made up.
    live.tokens(&mut h, 100_000);
    assert_eq!(shown(&h), (100_000, None, "–".into()));
}

#[test]
fn another_chats_context_is_never_shown() {
    let (mut h, mut live) = open(context(42_000, 200_000, Some(180_000)));
    live.tokens(&mut h, 42_000);
    assert_shows(&mut h, "42.0k / 200.0k", "21%");
    h.rt.update(|s, _| s.open_chat("c2"));
    assert!(context_reading(&h.rt.state).is_none());
}

#[test]
fn a_chat_that_has_just_started_is_asked_about_once_live_sizes_it() {
    let (mut h, mut live) = open(context(42_000, 200_000, Some(180_000)));
    h.fake.answer("GET", "/api/sessions/new1/context", 200, context(5_000, 200_000, None));
    h.rt.update(|s, _| s.open_chat("new1"));
    h.until_sent("the empty chat", "GET", "/api/sessions/new1/context", 1);
    live.tell(&mut h, "new1", json!({ "contextTokens": 5_000 }));
    h.until_sent("the first reply", "GET", "/api/sessions/new1/context", 2);
    h.until("its context", |s| context_reading(s).is_some_and(|r| r.window == Some(200_000)));
}

#[test]
fn the_bar_colours_by_where_pim_compacts() {
    let (mut h, mut live) = open(context(10_000, 200_000, Some(100_000)));
    let tokens = h.rt.state.tokens();
    live.tokens(&mut h, 10_000);
    assert_shows(&mut h, "10.0k / 200.0k", "5%");
    for (used, want) in [(80_000, tokens.primary), (90_000, tokens.warning), (101_000, tokens.destructive)] {
        live.tokens(&mut h, used);
        assert_eq!(context_reading(&h.rt.state).unwrap().color(&tokens), want, "{used}");
    }
    // Without a compaction point, the fixed marks.
    let reading = crate::view::popovers::ContextReading { tokens: 150_000, window: Some(200_000), compact_at: None };
    assert_eq!(reading.color(&tokens), tokens.warning);
}
