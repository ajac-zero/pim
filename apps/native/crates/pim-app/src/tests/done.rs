//! The sidebar's Done view: finding Done chats, older ones included, opening and reopening them.

use super::*;

const DONE: &str = "/api/snapshot/sidebar?limit=50&done=1";

fn chat(id: &str, title: &str, done: bool, at: i64) -> Value {
    json!({ "chatId": id, "title": title, "updatedAt": at, "summary": { "done": done } })
}

fn page(sessions: Vec<Value>, next: Option<&str>) -> Value {
    json!({ "sessions": sessions, "coding": [], "nextAfter": next, "liveCursor": null })
}

/// Signed in with the sidebar read, against a Pim whose Done pages are what `fake` says.
fn boot(fake: Arc<Fake>) -> Harness {
    let scene = |s: &mut Pim| {
        scenes::open_chat(s, false);
        // So that the list is known to be the engine's once it has chats.
        s.sidebar = Arc::default();
    };
    let mut h = Harness::boot_with(fake, Arc::new(MemoryStore::new()), scene, true);
    h.until("the sidebar", |s| !s.sidebar.sessions.is_empty());
    h.frames(5);
    h
}

fn open_done(h: &mut Harness) {
    h.click("chats-filter-done");
    h.until("the Done page", |s| !s.done_view.loading && (s.done_view.read || s.done_view.error.is_some()));
    h.frames(2);
}

/// A newer row for a chat, taken into the engine's list as a Live summary is.
fn live(h: &mut Harness, row: Value) {
    let row: pim_client::model::SidebarRow = serde_json::from_value(row).unwrap();
    let (id, done) = (row.chat_id.clone(), pim_client::model::Session::from_row(&row).done);
    h.rt.state.conn.as_ref().unwrap().engine.merge_sidebar(vec![row]);
    h.until("the change", |s| s.session(&id).is_some_and(|c| c.done == done));
    h.frames(2);
}

#[test]
fn a_chat_marked_done_moves_to_the_done_view_and_back_when_reopened_there() {
    let fake = Fake::new();
    fake.answer("GET", DONE, 200, page(vec![chat("c5", "Wedding playlist", true, 10)], None));
    let mut h = boot(fake);
    assert!(h.has("sb-chat-c1") && !h.has("sb-chat-c5"), "Done chats stay out of the active list");

    live(&mut h, chat("c2", "Quarterly numbers", true, scenes::NOW));
    assert!(!h.has("sb-chat-c2"), "marked Done, it leaves the active list");
    open_done(&mut h);
    assert!(h.has("sb-chat-c2") && h.has("sb-chat-c5") && !h.has("sb-chat-c3"));

    // Opening one reads it and leaves it Done, and the view stays.
    h.click("sb-chat-c5");
    assert_eq!(h.rt.state.active_chat_id(), Some("c5"));
    assert!(h.rt.state.done_view.open && h.has("sb-chat-c2"));
    assert_eq!(h.fake.count("POST", "/api/sessions/c5/reopen") + h.fake.count("POST", "/api/sessions/c5/done"), 0);

    // Reopening is the header's own button.
    h.click("done-toggle");
    h.until_sent("reopen", "POST", "/api/sessions/c5/reopen", 1);
    live(&mut h, chat("c5", "Wedding playlist", false, scenes::NOW + 1));
    assert!(!h.has("sb-chat-c5"), "reopened, it leaves the Done view");
    h.click("chats-filter-active");
    assert!(h.has("sb-chat-c5"));
}

#[test]
fn done_chats_older_than_the_list_are_read_from_pim_a_page_at_a_time() {
    let fake = Fake::new();
    let newest = (0..40).map(|i| chat(&format!("d{i}"), &format!("Done {i}"), true, 1000 - i)).collect();
    fake.answer("GET", DONE, 200, page(newest, Some("960:d39")));
    fake.answer("GET", &format!("{DONE}&after=960%3Ad39"), 200, page(vec![chat("old", "Very old", true, 1)], None));
    let mut h = boot(fake);
    open_done(&mut h);
    // 40 of the answer and the one the sidebar already had.
    assert_eq!(h.rt.state.done_chats().len(), 41);
    assert!(h.has("done-show-more") && !h.has("sb-chat-old"));

    h.rt.wheel(100.0, 600.0, -3000.0);
    h.frames(30);
    h.click("done-show-more");
    h.until("the older page", |s| !s.done_view.has_more());
    h.frames(2);
    assert!(h.has("sb-chat-old") && !h.has("done-show-more"));
}

#[test]
fn a_pim_without_the_done_filter_is_read_until_done_chats_turn_up() {
    let fake = Fake::new();
    fake.answer("GET", DONE, 200, page(vec![chat("a1", "Active", false, 50)], Some("50:a1")));
    fake.answer("GET", &format!("{DONE}&after=50%3Aa1"), 200, page(vec![chat("a2", "Also active", false, 40), chat("old", "Very old", true, 30)], None));
    let mut h = boot(fake);
    open_done(&mut h);
    assert!(h.has("sb-chat-old") && h.has("sb-chat-c5") && !h.has("sb-chat-a1") && !h.has("sb-chat-a2"));
}

#[test]
fn the_search_asks_pim_and_narrows_the_list() {
    let fake = Fake::new();
    fake.answer("GET", DONE, 200, page(vec![chat("d1", "Tax return", true, 20)], None));
    fake.answer("GET", &format!("{DONE}&q=tax"), 200, page(vec![chat("old", "Old tax forms", true, 1)], None));
    fake.answer("GET", &format!("{DONE}&q=taxzz"), 200, page(vec![], None));
    let mut h = boot(fake);
    open_done(&mut h);
    h.click("done-search");
    h.type_text("tax");
    assert!(!h.has("sb-chat-c5") && h.has("sb-chat-d1"), "what is here is filtered at once");
    h.until("the search", |s| s.done_chats().len() == 2);
    h.frames(2);
    assert!(h.has("sb-chat-old"));

    h.type_text("zz");
    let fake = h.fake.clone();
    h.until("no match", move |s| fake.count("GET", &format!("{DONE}&q=taxzz")) == 1 && s.done_view.read && !s.done_view.loading);
    h.frames(2);
    assert!(h.has("done-empty"));
    assert!(h.rt.accessibility_json().to_string().contains("No done chats match"));
}

#[test]
fn a_failed_read_says_so_and_retries_by_press_or_reconnect() {
    let fake = Fake::new();
    fake.answer("GET", DONE, 500, json!({ "error": "broken" }));
    let mut h = boot(fake);
    open_done(&mut h);
    assert!(h.has("done-error") && h.has("done-retry"));
    assert!(h.has("sb-chat-c5"), "what is here still shows");

    h.fake.answer("GET", DONE, 200, page(vec![chat("old", "Very old", true, 1)], None));
    h.click("done-retry");
    h.until("the retry", |s| s.done_view.read);
    h.frames(2);
    assert!(h.has("sb-chat-old") && !h.has("done-error"));

    // Another failure, then the socket comes back.
    h.fake.answer("GET", DONE, 500, json!({ "error": "broken" }));
    h.rt.update(|s, _| s.restart_done());
    h.until("the failure", |s| s.done_view.error.is_some());
    h.fake.answer("GET", DONE, 200, page(vec![], None));
    let (tx, rx) = std::sync::mpsc::channel();
    tx.send(pim_client::Event::Connection(true)).unwrap();
    h.rt.update(|s, cx| {
        s.socket_up = false;
        s.events = Some(rx);
        s.drain(cx);
    });
    h.until("the reconnect's retry", |s| s.done_view.error.is_none() && s.done_view.read);
}

#[test]
fn with_nothing_done_the_view_says_so() {
    let fake = Fake::new();
    fake.answer("GET", "/api/snapshot/sidebar", 200, page(vec![chat("c1", "Plan the Lisbon trip", false, scenes::NOW)], None));
    let mut h = boot(fake);
    open_done(&mut h);
    assert!(h.has("done-empty"));
    assert!(h.rt.accessibility_json().to_string().contains("No done chats yet"));
}
