//! Reading back through a chat that is longer than one page: older turns arrive as the top comes near, the turn being
//! read stays put, and a page that fails or gets nowhere waits to be asked for again.

use std::ops::Range;

use pim_client::view::Earlier;

use super::*;

const OLDER: &str = "/api/snapshot/chat/c1?limit=100&before=";

/// Messages of different heights, the person's and the agent's in turn.
fn messages(ids: Range<u32>) -> Vec<Value> {
    ids.map(|i| {
        let text = format!("Message number {i}. {}", "It goes on for a while. ".repeat((i % 5) as usize * 6));
        json!({ "id": i.to_string(), "role": if i % 2 == 0 { "assistant" } else { "user" }, "parts": [{ "type": "text", "text": text }], "timestamp": 1000 + i })
    })
    .collect()
}

fn page(messages: Vec<Value>, next_before: Option<u32>) -> Value {
    json!({ "messages": messages, "queue": [], "nextBefore": next_before.map(|n| n.to_string()), "liveCursor": "c:1:1" })
}

/// A window with chat c1 open on its newest page.
fn open(newest: Range<u32>, older: &[(u32, u16, Value)]) -> Harness {
    let fake = Fake::new();
    let before = newest.start;
    fake.answer("GET", "/api/snapshot/chat/c1", 200, page(messages(newest), Some(before)));
    for (before, status, body) in older {
        fake.answer("GET", &format!("{OLDER}{before}"), *status, body.clone());
    }
    let mut h = Harness::boot_with(fake, Arc::new(MemoryStore::new()), scenes::signed_in, true);
    h.rt.update(|s, _| s.open_chat("c1"));
    h.until("the newest page", |s| s.chat.as_ref().is_some_and(|c| !c.messages.is_empty()));
    h.frames(10);
    h
}

/// The cursors older pages were asked for with, in order.
fn asked(h: &Harness) -> Vec<String> {
    h.fake.requests().into_iter().filter_map(|(_, path, _)| path.strip_prefix(OLDER).map(str::to_string)).collect()
}

fn path(h: &Harness) -> Vec<u32> {
    h.rt.state.active_tree().unwrap().active_path().iter().map(|n| n.id.parse().unwrap()).collect()
}

fn earlier(h: &Harness) -> Earlier {
    h.rt.state.chat.as_ref().unwrap().earlier
}

fn shows(h: &mut Harness, words: &str) -> bool {
    h.rt.accessibility_json().to_string().contains(words)
}

fn scroll_up(h: &mut Harness, by: f32) {
    h.rt.wheel(600.0, 300.0, by);
    h.frames(30);
}

/// Scrolls until the oldest loaded turn's top is reached. A page asked for on the way waits until the caller lets the
/// server answer, so nothing arrives above to scroll through.
fn scroll_to_top(h: &mut Harness) {
    h.fake.hold(Some(OLDER));
    for _ in 0..40 {
        if h.rt.scroll_offset_f64("transcript").unwrap().1 < 1.0 {
            return;
        }
        scroll_up(h, 2000.0);
    }
    panic!("never reached the top");
}

/// Scrolls to the top and lets the page asked for there arrive.
fn read_older(h: &mut Harness) {
    scroll_to_top(h);
    h.fake.hold(None);
}

/// Lets whatever is under way arrive and settle.
fn rest(h: &mut Harness) {
    for _ in 0..10 {
        h.frames(3);
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn scrolling_up_reads_a_long_chat_a_page_at_a_time_to_its_beginning() {
    let older: Vec<(u32, u16, Value)> = [(201, 161), (161, 121), (121, 81), (81, 41), (41, 1)]
        .into_iter()
        .map(|(before, start)| (before, 200, page(messages(start..before), (start > 1).then_some(start))))
        .collect();
    let mut h = open(201..241, &older);
    rest(&mut h);
    assert_eq!(asked(&h), Vec::<String>::new(), "nothing older is read while the latest message is being read");

    read_older(&mut h);
    h.until("one older page", |s| s.chat.as_ref().is_some_and(|c| c.messages.len() == 80));
    rest(&mut h);
    assert_eq!(asked(&h), ["201"], "a page that puts turns above the reader is not followed by another");

    for _ in 0..60 {
        if h.rt.state.chat.as_ref().unwrap().next_before.is_none() && h.has("turn-active-1") {
            break;
        }
        scroll_up(&mut h, 2000.0);
        rest(&mut h);
    }
    assert_eq!(asked(&h), ["201", "161", "121", "81", "41"]);
    assert_eq!(path(&h), (1..241).collect::<Vec<_>>());
    assert!(shows(&mut h, "Beginning of conversation"));
    let built = (1..241).filter(|i| h.has(&format!("turn-active-{i}"))).count();
    assert!(built < 60, "only the turns near the view are built, not {built}");
}

#[test]
fn the_turn_being_read_stays_put_as_an_older_page_arrives_above_it() {
    let mut h = open(101..141, &[(101, 200, page(messages(61..101), Some(61)))]);
    h.fake.hold(Some(OLDER));
    scroll_to_top(&mut h);
    h.until_sent("the older page", "GET", OLDER, 1);
    h.frames(10);
    assert!(shows(&mut h, "Loading earlier messages"));
    assert!(!shows(&mut h, "Beginning of conversation"));

    // More of the same while it is on its way: no second request.
    scroll_up(&mut h, 500.0);
    h.rt.update(|s, _| {
        s.load_earlier();
        s.load_earlier();
    });
    rest(&mut h);
    assert_eq!(asked(&h), ["101"]);

    let before = h.rt.find("turn-active-101").expect("the oldest loaded turn");
    h.fake.hold(None);
    h.until("the older page", |s| s.chat.as_ref().is_some_and(|c| c.messages.len() == 80));
    h.frames(30);
    let after = h.rt.find("turn-active-101").expect("still in view");
    assert!((before.1 - after.1).abs() < 1.0, "it moved from {before:?} to {after:?}");
    assert!(h.has("turn-active-100"), "what came before it is just above");
    assert_eq!(h.rt.scroll_pinned("transcript"), Some(false));
    assert_eq!(asked(&h), ["101"]);
}

#[test]
fn a_reply_streaming_in_leaves_a_reader_of_older_turns_where_they_are() {
    let mut h = open(1..81, &[]);
    h.rt.update(|s, _| {
        let mut chat = (**s.chat.as_ref().unwrap()).clone();
        chat.next_before = None;
        s.chat = Some(Arc::new(chat));
    });
    scroll_up(&mut h, 2500.0);
    let turn = (1..81).find(|i| h.rt.find(&format!("turn-active-{i}")).is_some_and(|(_, y)| y > 200.0 && y < 600.0)).expect("a turn in view");
    let key = format!("turn-active-{turn}");
    let before = h.rt.find(&key).unwrap();
    for n in 1..4 {
        let mut chat = (**h.rt.state.chat.as_ref().unwrap()).clone();
        let writing = json!({ "id": "-1", "role": "assistant", "parts": [{ "type": "text", "text": "Still writing. ".repeat(40 * n) }], "timestamp": 5000, "partial": true });
        chat.writing = Some(serde_json::from_value(writing).unwrap());
        h.rt.update(|s, _| {
            s.trees.get_mut("c1").unwrap().sync_from_chat(&chat);
            s.chat = Some(Arc::new(chat));
        });
        h.frames(10);
    }
    assert_eq!(h.rt.find(&key), Some(before));
    assert_eq!(h.rt.scroll_pinned("transcript"), Some(false));
}

#[test]
fn a_page_that_fails_waits_to_be_asked_for_again() {
    let mut h = open(11..21, &[(11, 500, json!({ "error": "boom" }))]);
    read_older(&mut h);
    h.until("the failure", |s| s.chat.as_ref().is_some_and(|c| c.earlier == Earlier::Failed));
    scroll_up(&mut h, -500.0);
    scroll_up(&mut h, 2000.0);
    rest(&mut h);
    assert_eq!(asked(&h), ["11"], "no retry on its own");
    assert!(shows(&mut h, "Earlier messages did not load."));
    assert!(!shows(&mut h, "Beginning of conversation"));

    h.fake.answer("GET", &format!("{OLDER}11"), 200, page(messages(1..11), None));
    // Pressed where it is: `click` would first settle the transcript back to its end.
    let (x, y) = h.rt.find("load-earlier").expect("Retry");
    h.rt.pointer_move(x, y);
    h.rt.pointer_down(x, y);
    h.rt.pointer_up(x, y);
    h.until("the older page", |s| s.chat.as_ref().is_some_and(|c| c.messages.len() == 20));
    h.frames(10);
    assert_eq!(path(&h), (1..21).collect::<Vec<_>>());
    assert_eq!(asked(&h), ["11", "11"]);
    assert!(shows(&mut h, "Beginning of conversation"));
}

#[test]
fn a_page_that_fails_while_another_chat_is_open_is_not_asked_for_again_on_return() {
    let mut h = open(11..21, &[(11, 500, json!({ "error": "boom" }))]);
    scroll_to_top(&mut h);
    h.until_sent("the request", "GET", OLDER, 1);
    h.rt.update(|s, _| s.open_chat("c2"));
    h.until("the other chat", |s| s.chat.as_ref().is_some_and(|c| c.id == "c2"));
    h.fake.hold(None);
    rest(&mut h);

    h.rt.update(|s, _| s.open_chat("c1"));
    h.until("the chat again", |s| s.chat.as_ref().is_some_and(|c| c.id == "c1"));
    h.frames(10);
    scroll_up(&mut h, 2000.0);
    rest(&mut h);
    assert_eq!(asked(&h), ["11"]);
    assert_eq!(earlier(&h), Earlier::Failed);
}

#[test]
fn a_cursor_that_does_not_move_is_neither_followed_nor_taken_for_the_beginning() {
    // The page overlaps what is loaded and points back at itself.
    let mut h = open(11..21, &[(11, 200, page(messages(5..15), Some(11)))]);
    read_older(&mut h);
    h.until("the older page", |s| s.chat.as_ref().is_some_and(|c| c.messages.len() == 16));
    rest(&mut h);
    assert_eq!(path(&h), (5..21).collect::<Vec<_>>(), "each message once");
    assert_eq!(earlier(&h), Earlier::Failed);
    assert_eq!(asked(&h), ["11"]);
    assert!(!shows(&mut h, "Beginning of conversation"));

    // Asking again gets nothing new: it still waits.
    h.rt.update(|s, _| s.load_earlier());
    h.until_sent("the retry", "GET", OLDER, 2);
    rest(&mut h);
    assert_eq!(asked(&h), ["11", "11"]);
    assert_eq!(earlier(&h), Earlier::Failed);
}

#[test]
fn a_page_with_nothing_to_draw_leads_on_to_the_one_before_it() {
    let calls: Vec<Value> = (5..11)
        .map(|i| json!({ "id": i.to_string(), "role": "assistant", "parts": [{ "type": "tool-call", "id": format!("t{i}"), "name": "shell", "arguments": {} }], "timestamp": 1000 + i }))
        .collect();
    let mut h = open(11..21, &[(11, 200, page(calls, Some(5))), (5, 200, page(messages(1..5), None))]);
    read_older(&mut h);
    h.until("the start", |s| s.chat.as_ref().is_some_and(|c| c.next_before.is_none()));
    h.frames(10);
    assert_eq!(asked(&h), ["11", "5"]);
    assert_eq!(path(&h).first(), Some(&1));
}

#[test]
fn a_page_still_on_its_way_stays_with_its_chat() {
    let mut h = open(11..21, &[(11, 200, page(messages(1..11), None))]);
    scroll_to_top(&mut h);
    h.until_sent("the request", "GET", OLDER, 1);

    // Away and back: still the one request, and it says so.
    h.rt.update(|s, _| s.open_chat("c2"));
    h.until("the other chat", |s| s.chat.as_ref().is_some_and(|c| c.id == "c2"));
    h.rt.update(|s, _| s.open_chat("c1"));
    h.until("this chat again", |s| s.chat.as_ref().is_some_and(|c| c.id == "c1" && c.earlier == Earlier::Loading));
    h.rt.update(|s, _| s.load_earlier());
    h.rt.update(|s, _| s.open_chat("c2"));
    h.until("the other chat again", |s| s.chat.as_ref().is_some_and(|c| c.id == "c2"));

    // It answers while another chat is open, which it leaves alone.
    h.fake.hold(None);
    rest(&mut h);
    assert!(h.rt.state.chat.as_ref().is_some_and(|c| c.id == "c2" && c.messages.is_empty()));
    assert_eq!(asked(&h), ["11"]);

    // Dropped, so the chat reads it again when its top is next in view.
    h.rt.update(|s, _| s.open_chat("c1"));
    h.until("the chat", |s| s.chat.as_ref().is_some_and(|c| c.id == "c1"));
    h.frames(10);
    read_older(&mut h);
    h.until("the older page", |s| s.chat.as_ref().is_some_and(|c| c.id == "c1" && c.messages.len() == 20));
    h.frames(10);
    assert_eq!(path(&h), (1..21).collect::<Vec<_>>());
}

/// Scrolls the transcript from the margin beside its column, where no panel inside a turn takes the wheel.
fn page_by(h: &mut Harness, by: f32) {
    h.rt.wheel(1130.0, 300.0, by);
    h.frames(30);
}

/// Brings an element of the transcript to the middle of the window, from wherever the transcript is.
fn bring(h: &mut Harness, key: &str) {
    for _ in 0..40 {
        if h.rt.scroll_offset_f64("transcript").unwrap().1 < 1.0 {
            break;
        }
        page_by(h, 3000.0);
    }
    for _ in 0..200 {
        match h.rt.find(key) {
            Some((_, y)) if (250.0..700.0).contains(&y) => return,
            Some((_, y)) if y < 250.0 => page_by(h, 100.0),
            _ => page_by(h, -150.0),
        }
    }
    panic!("never found {key}");
}

fn to_the_end(h: &mut Harness) {
    for _ in 0..40 {
        if h.rt.scroll_pinned("transcript") == Some(true) {
            return;
        }
        page_by(h, -3000.0);
    }
    panic!("never reached the end");
}

/// Presses an element where it is drawn: `click` would first settle the transcript back to its end.
fn press(h: &mut Harness, x: f32, y: f32) {
    h.rt.pointer_move(x, y);
    h.rt.pointer_down(x, y);
    h.rt.pointer_up(x, y);
    h.frames(3);
}

/// A chat of many turns whose first reply holds an interactive view and second a long Code Mode result.
fn busy_turns(s: &mut Pim) {
    let mut all = messages(0..80);
    all[1] = json!({ "id": "1", "role": "assistant", "parts": [{ "type": "text", "text": format!("Select these words.\n\n```ui\n{}\n```", scenes::FORM) }], "timestamp": 1001 });
    all[2] = json!({ "id": "2", "role": "assistant", "parts": [{ "type": "tool-call", "id": "cm", "name": "codemode", "arguments": { "code": "text('x')" } }], "timestamp": 1002 });
    let output = (0..200).map(|n| format!("output line {n}")).collect::<Vec<_>>().join("\n");
    all[3] = json!({ "id": "3", "role": "tool", "parts": [{ "type": "tool-result", "id": "cm", "name": "codemode", "error": false, "content": [{ "type": "text", "text": output }] }], "timestamp": 1003 });
    scenes::open_chat(s, false);
    let page: pim_client::model::ChatPage = serde_json::from_value(page(all, None)).unwrap();
    let view = pim_client::view::ChatView::from_page("c1", &page, false);
    let mut tree = crate::tree::ConversationTree::new("c1");
    tree.sync_from_chat(&view);
    s.trees.insert("c1".into(), tree);
    s.chat = Some(Arc::new(view));
    s.sync_ui_blocks();
    s.set_activity_open("activity:after:1", true);
    s.set_call_open("activity:after:1", "cm", true);
}

#[test]
fn a_turn_read_again_after_scrolling_far_away_is_as_it_was_left() {
    const PANEL: &str = "call-result-activity:after:1-cm";
    let mut h = Harness::boot(busy_turns);
    h.frames(10);
    let element = |h: &Harness, role: &str, name: &str| h.rt.find_all_by_role(role, name)[0].rect;

    // Fill in the form of the interactive view.
    bring(&mut h, "turn-active-1");
    let field = element(&h, "textbox", "Traveller");
    press(&mut h, field[0] + 20.0, field[1] + field[3] / 2.0);
    h.type_text("Grace");

    // Select words, and copy them.
    let words = h.rt.elements().into_iter().find(|e| e.text.as_deref() == Some("Select these words.")).expect("the words").rect;
    let y = words[1] + words[3] / 2.0;
    h.rt.pointer_move(words[0] + 1.0, y);
    h.rt.pointer_down(words[0] + 1.0, y);
    h.rt.pointer_move(words[0] + 90.0, y);
    h.rt.pointer_up(words[0] + 90.0, y);
    let copy = |h: &mut Harness| {
        h.chord('c');
        h.rt.take_copy_request().map(|w| w.content().text().to_string()).expect("something copied")
    };
    let selected = copy(&mut h);
    assert!(selected.starts_with("Select"), "{selected:?}");

    // Read on inside the result.
    bring(&mut h, PANEL);
    let (x, y) = h.rt.find(PANEL).unwrap();
    h.rt.wheel(x, y, -300.0);
    h.frames(30);
    assert_eq!(h.rt.scroll_offset_f64(PANEL), Some((0.0, 300.0)));

    to_the_end(&mut h);
    assert!(!h.has("turn-active-1") && !h.has(PANEL), "both turns are out of the window");
    assert_eq!(copy(&mut h), selected, "the selection outlasts its turn");

    bring(&mut h, PANEL);
    assert_eq!(h.rt.scroll_offset_f64(PANEL), Some((0.0, 300.0)), "the result is where it was read to");
    // Its own scrolling back to the top stays.
    let (x, y) = h.rt.find(PANEL).unwrap();
    h.rt.wheel(x, y, 1000.0);
    h.frames(30);
    to_the_end(&mut h);
    bring(&mut h, PANEL);
    assert_eq!(h.rt.scroll_offset_f64(PANEL), Some((0.0, 0.0)));

    // The form still holds what was typed, and works.
    bring(&mut h, "turn-active-1");
    for _ in 0..20 {
        if element(&h, "button", "Plan it")[1] < 700.0 {
            break;
        }
        page_by(&mut h, -100.0);
    }
    let submit = element(&h, "button", "Plan it");
    press(&mut h, submit[0] + submit[2] / 2.0, submit[1] + submit[3] / 2.0);
    h.until_sent("the form", "POST", "/api/sessions/c1/messages", 1);
    assert!(h.fake.sent("POST", "/api/sessions/c1/messages")[0]["content"].as_str().unwrap().contains("Grace"));
}

#[test]
fn a_chat_too_short_to_scroll_reads_what_came_before_by_itself() {
    let mut h = open(11..13, &[(11, 200, page(messages(9..11), Some(9))), (9, 200, page(messages(7..9), None))]);
    h.until("the start", |s| s.chat.as_ref().is_some_and(|c| c.next_before.is_none()));
    h.frames(10);
    assert_eq!(asked(&h), ["11", "9"]);
    assert_eq!(path(&h), (7..13).collect::<Vec<_>>());
    assert!(shows(&mut h, "Beginning of conversation"));
}
