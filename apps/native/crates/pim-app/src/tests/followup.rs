//! A follow-up in a chat that already has an exchange: once Pim has accepted it, it is on screen exactly once, in its
//! place, as the run goes on. Each test feeds the app Live updates shaped and ordered as Pim's server sends them,
//! through the same reducer the engine uses.

use std::sync::Arc;
use std::sync::mpsc::{Sender, channel};

use pim_client::Event;
use pim_client::live::LiveUpdate;
use pim_client::view::ChatView;

use super::*;

/// What Pim puts before the person's words, as a part of its own, when files the agent saw have changed since.
const FILES_CHANGED: &str = "[Files you changed since your last turn]\n/workspace/notes/plan.md (changed, 4096 bytes; no diff shown)\n\n";

fn user(id: &str, body: &str) -> Value {
    json!({ "id": id, "role": "user", "timestamp": 1_000, "parts": [{ "type": "text", "text": body }] })
}
fn said(id: &str, body: &str) -> Value {
    json!({ "id": id, "role": "assistant", "timestamp": 2_000, "parts": [{ "type": "text", "text": body }] })
}
/// The answer being written: its id is the conversation's, negated, for every answer of the chat.
pub(super) fn writing(body: &str) -> (&'static str, Value) {
    ("message.partial", json!({ "message": said("-7", body), "partial": true }))
}
pub(super) fn committed(message: Value) -> (&'static str, Value) {
    ("message", json!({ "message": message, "partial": false }))
}
fn queued(items: Value) -> (&'static str, Value) {
    ("queue", json!({ "items": items }))
}

/// The Live side of one chat: what the engine would hold, and the channel it tells the app through.
pub(super) struct Live {
    pub(super) view: ChatView,
    tx: Sender<Event>,
    commit: u64,
}

impl Live {
    /// One commit's events, as one frame.
    pub(super) fn commit(&mut self, h: &mut Harness, busy: bool, events: Vec<(&str, Value)>) {
        self.commit += 1;
        let events: Vec<Value> = events.into_iter().map(|(kind, data)| json!({ "kind": kind, "data": data })).collect();
        self.view.apply(&LiveUpdate {
            topic: "chat:c1".into(),
            cursor: format!("p:1:{}", self.commit),
            kind: "batch".into(),
            data: json!({ "events": events }),
            skipped: None,
        });
        self.view.busy = busy;
        self.tell(h);
    }

    pub(super) fn tell(&self, h: &mut Harness) {
        self.tx.send(Event::Chat(Arc::new(self.view.clone()))).unwrap();
        h.rt.update(|s, tx| s.drain(tx));
        h.frames(3);
    }
}

/// The app on the chat `c1`, which holds a question and its answer.
fn open(scene: fn(&mut Pim)) -> (Harness, Live) {
    let (h, live) = open_with(scene, vec![user("1", "First question"), said("2", "First answer")]);
    h.fake.answer("POST", "/api/sessions/c1/messages", 202, json!({}));
    (h, live)
}

/// The app on the chat `c1` holding these messages.
pub(super) fn open_with(scene: fn(&mut Pim), messages: Vec<Value>) -> (Harness, Live) {
    let mut h = Harness::boot(scene);
    let (tx, rx) = channel();
    h.rt.update(|s, _| s.events = Some(rx));
    let page = serde_json::from_value(json!({ "messages": messages, "liveCursor": "p:1:1" })).unwrap();
    let live = Live { view: ChatView::from_page("c1", &page, false), tx, commit: 1 };
    live.tell(&mut h);
    (h, live)
}

fn chat(s: &mut Pim) {
    scenes::signed_in(s);
    s.tabs.open_chat("c1");
}

fn over_the_canvas(s: &mut Pim) {
    scenes::canvas_openui(s);
    s.trees.clear();
}

/// Types into the input `key` and sends, then waits for Pim to have accepted it.
fn send(h: &mut Harness, key: &str, body: &str) {
    let before = h.fake.count("POST", "/api/sessions/c1/messages");
    h.click(key);
    h.type_text(body);
    h.press(Key::Enter);
    h.until_sent("the follow-up", "POST", "/api/sessions/c1/messages", before + 1);
}

/// How many texts on screen hold `body`: a bubble, or a queued line.
fn shown(h: &Harness, body: &str) -> usize {
    h.rt.elements().iter().filter(|e| !e.exiting && e.text.as_deref().is_some_and(|t| t.contains(body))).count()
}

/// Where on screen the first text holding `body` starts, from the top.
fn top(h: &Harness, body: &str) -> f32 {
    h.rt.elements().iter().find(|e| e.text.as_deref().is_some_and(|t| t.contains(body))).map(|e| e.rect[1]).unwrap_or_else(|| panic!("{body} is not on screen"))
}

fn in_order(h: &Harness, bodies: &[&str]) {
    for body in bodies {
        assert_eq!(shown(h, body), 1, "{body} is on screen once");
    }
    for pair in bodies.windows(2) {
        assert!(top(h, pair[0]) < top(h, pair[1]), "{} comes before {}", pair[0], pair[1]);
    }
}

#[test]
fn a_follow_up_after_a_streamed_reply_is_shown() {
    let (mut h, mut live) = open(chat);
    send(&mut h, "composer-input", "Second question");
    live.commit(&mut h, true, vec![committed(user("3", "Second question"))]);
    live.commit(&mut h, true, vec![writing("Second ans")]);
    live.commit(&mut h, false, vec![committed(said("4", "Second answer"))]);

    send(&mut h, "composer-input", "Third question");
    live.commit(&mut h, true, vec![committed(user("5", "Third question"))]);
    assert_eq!(shown(&h, "Third question"), 1, "the follow-up after a streamed reply is shown");
    in_order(&h, &["First question", "First answer", "Second question", "Second answer", "Third question"]);
    live.commit(&mut h, true, vec![writing("Third ans")]);
    live.commit(&mut h, false, vec![committed(said("6", "Third answer"))]);
    in_order(&h, &["First answer", "Second question", "Second answer", "Third question", "Third answer"]);
    assert_eq!(h.fake.count("POST", "/api/sessions/c1/messages"), 2, "nothing was sent again");

    // Read again from a snapshot, as after a reconnect, it is the same transcript.
    let messages = [
        user("1", "First question"),
        said("2", "First answer"),
        user("3", "Second question"),
        said("4", "Second answer"),
        user("5", "Third question"),
        said("6", "Third answer"),
    ];
    let page = serde_json::from_value(json!({ "messages": messages, "liveCursor": "p:1:99" })).unwrap();
    live.view = ChatView::from_page("c1", &page, false);
    live.tell(&mut h);
    in_order(&h, &["First question", "First answer", "Second question", "Second answer", "Third question", "Third answer"]);
}

/// Pim reads the live document as it is when it projects a commit, so an answer can show up before the message it answers.
#[test]
fn a_follow_up_committed_after_its_answer_started_is_shown_above_it() {
    let (mut h, mut live) = open(chat);
    send(&mut h, "composer-input", "Second question");
    live.commit(&mut h, true, vec![writing("Second ans")]);
    live.commit(&mut h, true, vec![committed(user("3", "Second question"))]);
    in_order(&h, &["First answer", "Second question", "Second ans"]);
    live.commit(&mut h, false, vec![committed(said("4", "Second answer"))]);
    in_order(&h, &["First answer", "Second question", "Second answer"]);
}

#[test]
fn a_follow_up_queued_behind_a_run_shows_its_words_then_its_bubble() {
    let (mut h, mut live) = open(chat);
    live.commit(&mut h, true, vec![committed(user("3", "Second question"))]);
    live.commit(&mut h, true, vec![writing("Second ans")]);
    send(&mut h, "composer-input", "Also the budget");
    let content = json!([{ "type": "text", "text": FILES_CHANGED }, { "type": "text", "text": "Also the budget" }]);
    live.commit(&mut h, true, vec![queued(json!([{ "id": 9, "mode": "followUp", "content": content }]))]);
    in_order(&h, &["Second ans", "Also the budget"]);
    assert!(h.has("queued-9") && h.has("queued-cancel-9"), "and it is marked as waiting");
    assert_eq!(shown(&h, "Files you changed"), 0);

    live.commit(&mut h, true, vec![committed(said("4", "Second answer"))]);
    // It is read: the message and the queue's change come in one commit.
    let mut delivered = user("5", "Also the budget");
    delivered["parts"] = content;
    live.commit(&mut h, true, vec![committed(delivered), queued(json!([]))]);
    assert!(!h.has("queued-9"));
    in_order(&h, &["Second answer", "Also the budget"]);
    assert!(h.has("user-5"));
    assert_eq!(h.fake.count("POST", "/api/sessions/c1/messages"), 1);
}

#[test]
fn a_follow_up_steered_into_a_run_lands_after_the_work_it_joined() {
    let (mut h, mut live) = open(chat);
    live.commit(&mut h, true, vec![committed(user("3", "Second question"))]);
    live.commit(&mut h, true, vec![writing("Let me look.")]);
    send(&mut h, "composer-input", "Only this year");
    live.commit(&mut h, true, vec![queued(json!([{ "id": 9, "mode": "followUp", "content": "Only this year" }]))]);
    h.click("queued-steer-9");
    h.until_sent("the steer", "POST", "/api/sessions/c1/queue/9/steer", 1);
    live.commit(&mut h, true, vec![queued(json!([{ "id": 9, "mode": "steer", "content": "Only this year" }]))]);
    assert_eq!(shown(&h, "Only this year"), 1, "still waiting");

    let call = json!({ "id": "4", "role": "assistant", "timestamp": 2_000, "parts": [
        { "type": "text", "text": "Let me look." }, { "type": "tool-call", "id": "t1", "name": "shell", "arguments": { "command": "ls" } } ] });
    live.commit(&mut h, true, vec![committed(call)]);
    let result = json!({ "id": "5", "role": "tool", "timestamp": 3_000, "parts": [{ "type": "tool-result", "id": "t1", "name": "shell", "content": [], "error": false }] });
    live.commit(&mut h, true, vec![committed(result), committed(user("6", "Only this year")), queued(json!([]))]);
    in_order(&h, &["Second question", "Let me look.", "Only this year"]);
    live.commit(&mut h, false, vec![committed(said("8", "Files of this year."))]);
    in_order(&h, &["Second question", "Let me look.", "Only this year", "Files of this year."]);
    assert_eq!(h.fake.count("POST", "/api/sessions/c1/messages"), 1);
}

#[test]
fn a_follow_up_after_try_again_is_shown() {
    let (mut h, mut live) = open(chat);
    live.commit(&mut h, true, vec![committed(user("3", "Second question"))]);
    let mut failed = said("4", "Half an answer");
    failed["stopReason"] = json!("error");
    failed["error"] = json!("The model could not answer");
    live.commit(&mut h, false, vec![committed(failed)]);
    // Trying again takes the chat back to the question, then answers it anew.
    live.commit(&mut h, true, vec![("message.removed", json!({ "ids": ["4"] }))]);
    live.commit(&mut h, false, vec![committed(said("6", "A whole answer"))]);
    send(&mut h, "composer-input", "Third question");
    live.commit(&mut h, true, vec![committed(user("7", "Third question"))]);
    assert_eq!(shown(&h, "Third question"), 1, "the follow-up after trying again is shown");
    in_order(&h, &["Second question", "A whole answer", "Third question"]);
    assert_eq!(shown(&h, "Half an answer"), 0, "the answer that was taken back is gone");
}

#[test]
fn a_follow_up_that_arrived_while_another_page_was_up_is_there_on_return() {
    let (mut h, mut live) = open(chat);
    send(&mut h, "composer-input", "Second question");
    // The person looks at another page before the run reports; the app goes on following the chat.
    h.rt.update(|s, _| s.open_page(PageKind::Settings));
    h.frames(3);
    live.commit(&mut h, true, vec![committed(user("3", "Second question"))]);
    live.commit(&mut h, false, vec![committed(said("4", "Second answer"))]);
    h.rt.update(|s, _| s.open_chat("c1"));
    h.frames(3);
    in_order(&h, &["First answer", "Second question", "Second answer"]);
}

#[test]
fn the_popup_chat_shows_a_queued_follow_up_then_its_bubble() {
    let (mut h, mut live) = open(over_the_canvas);
    live.commit(&mut h, true, vec![committed(user("3", "Second question"))]);
    send(&mut h, "pip-input", "Also the budget");
    live.commit(&mut h, true, vec![queued(json!([{ "id": 9, "mode": "followUp", "content": "Also the budget" }]))]);
    assert_eq!(shown(&h, "Also the budget"), 1, "waiting, and said so");
    assert!(h.has("pip-queued-9") && h.has("pip-queued-steer-9") && h.has("pip-queued-cancel-9"));
    live.commit(&mut h, true, vec![committed(said("4", "Second answer"))]);
    live.commit(&mut h, true, vec![committed(user("5", "Also the budget")), queued(json!([]))]);
    in_order(&h, &["Second answer", "Also the budget"]);
    assert_eq!(h.fake.count("POST", "/api/sessions/c1/messages"), 1);
}

#[test]
fn a_queued_picture_with_no_words_is_still_listed() {
    let (mut h, mut live) = open(chat);
    let content = json!([{ "type": "text", "text": FILES_CHANGED }, { "type": "image", "mimeType": "image/png", "data": "AAAA" }]);
    live.commit(&mut h, true, vec![queued(json!([{ "id": 9, "mode": "followUp", "content": content }]))]);
    assert_eq!(shown(&h, "Queued: 1 image"), 1);
}

/// A first message, for comparison: a chat with nothing before it has nothing to hang it off.
#[test]
fn a_first_message_is_shown_once() {
    let mut h = Harness::boot(chat);
    let (tx, rx) = channel();
    h.rt.update(|s, _| s.events = Some(rx));
    let page = serde_json::from_value(json!({ "messages": [], "liveCursor": "p:1:1" })).unwrap();
    let mut live = Live { view: ChatView::from_page("c1", &page, false), tx, commit: 1 };
    live.tell(&mut h);
    live.commit(&mut h, true, vec![committed(user("1", "Very first question"))]);
    live.commit(&mut h, true, vec![writing("Very first ans")]);
    live.commit(&mut h, false, vec![committed(said("2", "Very first answer"))]);
    in_order(&h, &["Very first question", "Very first answer"]);
}
