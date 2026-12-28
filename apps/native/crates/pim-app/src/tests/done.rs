//! The sidebar's Done view: finding Done chats, older ones included, opening and reopening them, and staying true to
//! Pim while pages are on their way or the connection was down.

use std::net::TcpListener;
use std::sync::mpsc;

use tungstenite::Message;

use super::*;
use crate::state::Popover;

const DONE: &str = "/api/snapshot/sidebar?limit=50&done=1";

fn chat(id: &str, title: &str, done: bool, at: i64) -> Value {
    json!({ "chatId": id, "title": title, "updatedAt": at, "summary": { "done": done } })
}

fn page(sessions: Vec<Value>, next: Option<&str>) -> Value {
    json!({ "sessions": sessions, "coding": [], "nextAfter": next, "liveCursor": null })
}

/// Pim's Live socket: what the app said on it, and frames to send it. `None` drops the connection.
struct Socket {
    send: mpsc::Sender<Option<Value>>,
    heard: Arc<Mutex<Vec<Value>>>,
    cursor: u32,
}

impl Socket {
    fn serve() -> (String, Socket) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let (send, frames) = mpsc::channel::<Option<Value>>();
        let heard: Arc<Mutex<Vec<Value>>> = Arc::default();
        let log = heard.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                stream.set_read_timeout(Some(Duration::from_millis(10))).unwrap();
                let Ok(mut socket) = tungstenite::accept(stream) else { continue };
                loop {
                    match socket.read() {
                        Ok(Message::Text(text)) => log.lock().unwrap().push(serde_json::from_str(text.as_str()).unwrap()),
                        Ok(_) => {}
                        Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
                        Err(_) => break,
                    }
                    match frames.try_recv() {
                        Ok(Some(frame)) => socket.send(Message::text(frame.to_string())).unwrap(),
                        Ok(None) => break,
                        Err(mpsc::TryRecvError::Empty) => {}
                        Err(mpsc::TryRecvError::Disconnected) => return,
                    }
                }
            }
        });
        (url, Socket { send, heard, cursor: 1 })
    }

    fn heard(&self, kind: &str, key: &str, value: &str) -> usize {
        self.heard.lock().unwrap().iter().filter(|f| f["type"] == kind && f[key] == value).count()
    }
}

/// Signed in with the sidebar read and followed over Live, against a Pim whose answers are what `fake` says.
fn boot(fake: Arc<Fake>) -> (Harness, Socket) {
    boot_sized(fake, (1180.0, 1000.0))
}

fn boot_sized(fake: Arc<Fake>, size: (f32, f32)) -> (Harness, Socket) {
    let (url, socket) = Socket::serve();
    *fake.alias.lock().unwrap() = Some(url.clone());
    let scene = |s: &mut Pim| {
        scenes::open_chat(s, false);
        // So that the list is known to be the engine's once it has chats.
        s.sidebar = Arc::default();
    };
    let mut h = Harness::boot_sized(fake, Arc::new(MemoryStore::new()), scene, false, size);
    h.rt.update(|s, _| {
        let client = s.client_for(Credentials::new(ServerUrl::parse(&url).unwrap(), TOKEN));
        s.attach(client);
    });
    h.until("the sidebar, live", |s| !s.sidebar.sessions.is_empty() && socket.heard("subscribe", "topic", "sidebar") > 0);
    h.frames(5);
    (h, socket)
}

/// Sends a Live event of the sidebar and waits until the app has applied it (it acknowledges what it applied).
fn live(h: &mut Harness, socket: &mut Socket, kind: &str, data: Value) {
    socket.cursor += 1;
    let cursor = format!("p:1:{}", socket.cursor);
    socket.send.send(Some(json!({ "type": "event", "topic": "sidebar", "cursor": cursor, "kind": kind, "data": data }))).unwrap();
    h.until("the event's ack", |_| socket.heard("ack", "cursor", &cursor) > 0);
    h.frames(3);
}

/// Live says events were missed, as after a long time offline, so the sidebar is read again.
fn missed(socket: &Socket) {
    socket.send.send(Some(json!({ "type": "snapshot_required", "topic": "sidebar", "reason": "gap" }))).unwrap();
}

/// Drops the connection and waits for the app to come back.
fn reconnect(h: &mut Harness, socket: &Socket) {
    let before = socket.heard("subscribe", "topic", "sidebar");
    socket.send.send(None).unwrap();
    h.until("the reconnect", |_| socket.heard("subscribe", "topic", "sidebar") > before);
}

fn open_done(h: &mut Harness) {
    h.click("chats-filter-done");
    h.until("the Done page", |s| !s.done_view.loading && (s.done_view.read || s.done_view.error.is_some()));
    h.frames(2);
}

/// Draws frames one at a time, each of which must pass `always`, until `done` and for a while after.
fn every_frame(h: &mut Harness, mut always: impl FnMut(&Harness), mut done: impl FnMut(&Harness) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut after = 0;
    while after < 60 {
        assert!(Instant::now() < deadline, "timed out");
        h.rt.frame(1.0 / 60.0);
        always(h);
        if done(h) {
            after += 1;
        }
        std::thread::sleep(Duration::from_millis(3));
    }
}

#[test]
fn a_chat_marked_done_moves_to_the_done_view_and_back_when_reopened_there() {
    let fake = Fake::new();
    fake.answer("GET", DONE, 200, page(vec![chat("c5", "Wedding playlist", true, 10)], None));
    let (mut h, mut socket) = boot(fake);
    assert!(h.has("sb-chat-c1") && !h.has("sb-chat-c5"), "Done chats stay out of the active list");

    live(&mut h, &mut socket, "sidebar.summary", chat("c2", "Quarterly numbers", true, scenes::NOW));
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
    live(&mut h, &mut socket, "sidebar.summary", chat("c5", "Wedding playlist", false, scenes::NOW + 1));
    h.frames(30);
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
    let (mut h, _socket) = boot(fake);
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
fn a_done_page_on_its_way_never_brings_back_a_chat_deleted_meanwhile() {
    let fake = Fake::new();
    fake.answer("GET", DONE, 200, page(vec![chat("old", "Very old", true, 2), chat("kept", "Also old", true, 1)], None));
    let (mut h, mut socket) = boot(fake);

    // Live deletes the chat while the page that names it is still on its way.
    let release = h.fake.stall_next(DONE);
    h.click("chats-filter-done");
    h.until_sent("the Done page", "GET", DONE, 1);
    live(&mut h, &mut socket, "sidebar.deleted", json!({ "chatId": "old" }));
    release.send(()).unwrap();
    let gone = |h: &Harness| assert!(!h.has("sb-chat-old") && h.rt.state.session("old").is_none(), "the deleted chat came back");
    every_frame(&mut h, gone, |h| h.has("sb-chat-kept"));

    // The same while offline, where no deletion is ever heard: the list is read again, and the older answer is dropped.
    h.click("chats-filter-active");
    h.fake.answer("GET", DONE, 200, page(vec![chat("gone", "Deleted offline", true, 3), chat("kept", "Also old", true, 1)], None));
    let release = h.fake.stall_next(DONE);
    h.click("chats-filter-done");
    h.until_sent("the second page", "GET", DONE, 2);
    h.fake.answer("GET", DONE, 200, page(vec![chat("kept", "Also old", true, 1)], None));
    reconnect(&mut h, &socket);
    missed(&socket);
    h.until_sent("the read after the gap", "GET", DONE, 3);
    h.until("its page", |s| s.done_view.read);
    release.send(()).unwrap();
    let gone = |h: &Harness| assert!(!h.has("sb-chat-gone") && h.rt.state.session("gone").is_none(), "the deleted chat came back");
    every_frame(&mut h, gone, |h| h.has("sb-chat-kept"));
}

#[test]
fn the_pages_behind_the_first_are_still_read_into_the_list() {
    let fake = Fake::new();
    let first = "/api/snapshot/sidebar?limit=50";
    fake.answer("GET", first, 200, page(vec![chat("c1", "Plan the Lisbon trip", false, scenes::NOW)], Some("9:c1")));
    fake.answer("GET", &format!("{first}&after=9%3Ac1"), 200, page(vec![chat("far", "Far back", false, 1)], None));
    let (mut h, _socket) = boot(fake);
    h.until("the older page", |s| s.session("far").is_some());
}

/// An old Done chat, beyond the sidebar's first page, open from the Done view.
fn open_old_done_chat() -> (Harness, Socket) {
    let fake = Fake::new();
    fake.answer("GET", DONE, 200, page(vec![chat("old", "Very old", true, 1)], None));
    let (mut h, socket) = boot(fake);
    open_done(&mut h);
    h.click("sb-chat-old");
    h.fake.answer("GET", DONE, 200, page(vec![], None));
    (h, socket)
}

#[test]
fn an_open_done_chat_reopened_elsewhere_while_offline_is_read_again() {
    let (mut h, socket) = open_old_done_chat();
    h.fake.answer("GET", "/api/sessions/old", 500, json!({ "error": "broken" }));
    // The list now runs to a second page, which has the chat under the title it was given meanwhile.
    let first = "/api/snapshot/sidebar?limit=50";
    h.fake.answer("GET", first, 200, page(vec![chat("c1", "Plan the Lisbon trip", false, scenes::NOW)], Some("9:c1")));
    h.fake.answer("GET", &format!("{first}&after=9%3Ac1"), 200, page(vec![chat("old", "Renamed offline", false, 1)], None));
    h.fake.answer("GET", DONE, 200, page(vec![], None));
    reconnect(&mut h, &socket);
    missed(&socket);
    // Until Pim says, the list is not replaced, and it asks again.
    h.until_sent("a second ask", "GET", "/api/sessions/old", 2);
    assert!(h.rt.state.session("old").is_some_and(|c| c.done));

    h.fake.answer("GET", "/api/sessions/old", 200, json!({ "id": "old", "done": false }));
    h.until("the reopened chat", |s| s.session("old").is_some_and(|c| !c.done && c.display_title() == "Renamed offline") && s.done_view.read);
    h.frames(30);
    assert!(!h.has("sb-chat-old"), "no longer in the Done view");
    h.click("chats-filter-active");
    assert!(h.has("sb-chat-old"), "listed with the active chats");
    h.click("done-toggle");
    h.until_sent("marking it done, as for any active chat", "POST", "/api/sessions/old/done", 1);
    assert_eq!(h.fake.count("POST", "/api/sessions/old/reopen"), 0);
}

#[test]
fn an_open_done_chat_deleted_elsewhere_while_offline_leaves_the_list() {
    let (mut h, socket) = open_old_done_chat();
    h.fake.answer("GET", "/api/sessions/old", 404, json!({ "error": "not_found" }));
    reconnect(&mut h, &socket);
    missed(&socket);
    h.until("the deleted chat to go", |s| s.session("old").is_none() && s.done_view.read);
    h.frames(30);
    assert!(!h.has("sb-chat-old") && h.has("sb-chat-c5"));
    h.click("chats-filter-active");
    assert!(!h.has("sb-chat-old"));
}

/// An old Done chat from the second page of the list, left in a background tab. The Done view is never opened.
fn old_done_chat_in_a_background_tab(size: (f32, f32)) -> (Harness, Socket) {
    let fake = Fake::new();
    let first = "/api/snapshot/sidebar?limit=50";
    fake.answer("GET", first, 200, page(vec![chat("c1", "Plan the Lisbon trip", false, scenes::NOW)], Some("9:c1")));
    fake.answer("GET", &format!("{first}&after=9%3Ac1"), 200, page(vec![chat("old", "Very old", true, 1)], None));
    let (mut h, socket) = boot_sized(fake, size);
    h.until("the older page", |s| s.session("old").is_some());
    h.rt.update(|s, _| {
        s.open_chat("old");
        s.open_chat("c1");
    });
    h.frames(3);
    // By the next read of the list it is further back than the first page.
    h.fake.answer("GET", first, 200, page(vec![chat("c1", "Plan the Lisbon trip", false, scenes::NOW)], None));
    (h, socket)
}

#[test]
fn a_background_tab_reopened_elsewhere_while_offline_offers_mark_done_when_selected() {
    let (mut h, socket) = old_done_chat_in_a_background_tab((1180.0, 1000.0));
    h.fake.answer("GET", "/api/sessions/old", 200, json!({ "id": "old", "done": false }));
    reconnect(&mut h, &socket);
    missed(&socket);
    h.until("the reopened chat", |s| s.session("old").is_some_and(|c| !c.done));

    h.chord('2');
    assert_eq!(h.rt.state.active_chat_id(), Some("old"));
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("Mark done") && !tree.contains("Reopen chat"));
    assert_eq!(h.rt.state.session("old").unwrap().display_title(), "Very old", "the tab keeps its title");
    h.click("done-toggle");
    h.until_sent("mark done", "POST", "/api/sessions/old/done", 1);
    assert_eq!(h.fake.count("POST", "/api/sessions/old/reopen"), 0);
}

#[test]
fn a_background_tab_deleted_elsewhere_while_offline_offers_neither_when_selected() {
    // The wide window's session popover, and the narrow one's chat menu.
    for size in [(1180.0, 1000.0), (390.0, 844.0)] {
        let (mut h, socket) = old_done_chat_in_a_background_tab(size);
        h.fake.answer("GET", "/api/sessions/old", 404, json!({ "error": "not_found" }));
        reconnect(&mut h, &socket);
        missed(&socket);
        h.until("the deleted chat to go", |s| s.session("old").is_none());

        h.chord('2');
        assert_eq!(h.rt.state.active_chat_id(), Some("old"));
        let gone = |h: &Harness| assert!(!h.has("done-toggle") && h.rt.state.session("old").is_none(), "the deleted chat is offered again");
        every_frame(&mut h, gone, |_| true);
        h.rt.update(|s, _| s.toggle_popover(Popover::SessionInfo));
        h.frames(10);
        assert!(h.has("pop-canvas-toggle"), "the menu is open");
        gone(&h);
        h.rt.update(|s, _| s.toggle_done());
        h.frames(10);
        assert_eq!(h.fake.count("POST", "/api/sessions/old/"), 0);
    }
}

#[test]
fn a_pim_without_the_done_filter_is_read_until_done_chats_turn_up() {
    let fake = Fake::new();
    fake.answer("GET", DONE, 200, page(vec![chat("a1", "Active", false, 50)], Some("50:a1")));
    fake.answer("GET", &format!("{DONE}&after=50%3Aa1"), 200, page(vec![chat("a2", "Also active", false, 40), chat("old", "Very old", true, 30)], None));
    let (mut h, _socket) = boot(fake);
    open_done(&mut h);
    assert!(h.has("sb-chat-old") && h.has("sb-chat-c5") && !h.has("sb-chat-a1") && !h.has("sb-chat-a2"));
}

#[test]
fn the_search_asks_pim_and_narrows_the_list() {
    let fake = Fake::new();
    fake.answer("GET", DONE, 200, page(vec![chat("d1", "Tax return", true, 20)], None));
    fake.answer("GET", &format!("{DONE}&q=tax"), 200, page(vec![chat("old", "Old tax forms", true, 1)], None));
    fake.answer("GET", &format!("{DONE}&q=taxzz"), 200, page(vec![], None));
    let (mut h, _socket) = boot(fake);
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
    let (mut h, socket) = boot(fake);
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
    reconnect(&mut h, &socket);
    h.until("the reconnect's retry", |s| s.done_view.error.is_none() && s.done_view.read);
}

#[test]
fn with_nothing_done_the_view_says_so() {
    let fake = Fake::new();
    fake.answer("GET", "/api/snapshot/sidebar", 200, page(vec![chat("c1", "Plan the Lisbon trip", false, scenes::NOW)], None));
    let (mut h, _socket) = boot(fake);
    open_done(&mut h);
    assert!(h.has("done-empty"));
    assert!(h.rt.accessibility_json().to_string().contains("No done chats yet"));
}
