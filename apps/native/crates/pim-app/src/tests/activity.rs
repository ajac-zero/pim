//! The agent's work in a chat: a header that opens and closes while it runs, a choice that lasts as the run goes on,
//! and the pictures its tools returned, drawn inside it and nowhere else.

use std::sync::Arc;

use base64::Engine as _;
use pim_client::view::ChatView;

use super::*;

/// The only group of work in these chats: the one after the question.
const HEAD: &str = "activity-activity:after:1";
const PIP_HEAD: &str = "pip-activity-activity:after:1";

fn png_base64(w: u32, h: u32) -> String {
    let image = image::RgbaImage::from_pixel(w, h, image::Rgba([200, 90, 40, 255]));
    let mut out = std::io::Cursor::new(Vec::new());
    image.write_to(&mut out, image::ImageFormat::Png).unwrap();
    base64::engine::general_purpose::STANDARD.encode(out.into_inner())
}

/// The chat as far as `step`: the question, a tool call, its two pictures (one Pim keeps, one inline), the answer
/// being written, and the committed answer.
fn run(step: usize) -> Vec<Value> {
    let user = json!({ "id": "1", "role": "user", "timestamp": 1_000, "parts": [{ "type": "text", "text": "Capture it" }] });
    let call = json!({ "id": "2", "role": "assistant", "timestamp": 2_000, "parts": [
        { "type": "tool-call", "id": "t1", "name": "screenshot", "arguments": {} } ] });
    let result = json!({ "id": "3", "role": "tool", "timestamp": 3_000, "parts": [
        { "type": "tool-result", "id": "t1", "name": "screenshot", "error": false, "content": [
            { "type": "image", "mimeType": "image/png", "url": "/api/images/kept" },
            { "type": "image", "mimeType": "image/png", "data": png_base64(30, 12) } ] } ] });
    let writing = json!({ "id": "-9", "role": "assistant", "timestamp": 4_000, "partial": true, "parts": [{ "type": "text", "text": "Here is" }] });
    let answer = json!({ "id": "4", "role": "assistant", "timestamp": 5_000, "parts": [{ "type": "text", "text": "Here is what I saw." }] });
    match step {
        0 => vec![user, call],
        1 => vec![user, call, result],
        2 => vec![user, call, result, writing],
        _ => vec![user, call, result, answer],
    }
}

/// What Live would have the app show: the chat brought into its tree.
fn show(s: &mut Pim, chat: &str, step: usize) {
    let page = serde_json::from_value(json!({ "messages": run(step), "liveCursor": "c:1:1" })).unwrap();
    let view = ChatView::from_page(chat, &page, step < 3);
    s.trees.entry(chat.into()).or_insert_with(|| crate::tree::ConversationTree::new(chat)).sync_from_chat(&view);
    s.chat = Some(Arc::new(view));
}

fn starting(s: &mut Pim) {
    scenes::signed_in(s);
    s.tabs.open_chat("c1");
    // A picture Pim keeps, already decoded, so nothing is fetched.
    s.images.insert_rgba("/api/images/kept".into(), 40, 20, vec![255; 40 * 20 * 4]);
    show(s, "c1", 0);
}

fn over_the_canvas(s: &mut Pim) {
    scenes::canvas_openui(s);
    // The scene's chat has message ids of its own.
    s.trees.clear();
    s.images.insert_rgba("/api/images/kept".into(), 40, 20, vec![255; 40 * 20 * 4]);
    show(s, "c1", 0);
}

fn advance(h: &mut Harness, chat: &str, step: usize) {
    h.rt.update(|s, _| show(s, chat, step));
    h.frames(3);
}

/// The sizes of the tool pictures on screen, in the order drawn.
fn tool_pictures(h: &Harness) -> Vec<(f32, f32)> {
    h.rt.elements().iter().filter(|e| e.key.as_deref().is_some_and(|k| k.contains("tool-image-"))).map(|e| (e.rect[2].round(), e.rect[3].round())).collect()
}

/// Whether the steps are drawn under the header.
fn steps_shown(h: &Harness) -> bool {
    h.rt.accessibility_json().to_string().contains("\"screenshot\"")
}

fn says(h: &Harness, text: &str) -> bool {
    h.rt.accessibility_json().to_string().contains(text)
}

#[test]
fn a_running_activity_closes_and_opens_again_without_stopping_the_run_and_stays_as_chosen() {
    let mut h = Harness::boot(starting);
    assert!(says(&h, "Working… · 1 step") && steps_shown(&h), "open while the agent works");

    h.click(HEAD);
    assert!(!steps_shown(&h), "closed by its header while it runs");
    for step in [1, 2, 3] {
        advance(&mut h, "c1", step);
        assert!(!steps_shown(&h) && tool_pictures(&h).is_empty(), "stayed closed at step {step}");
    }
    assert!(says(&h, "Worked for"));

    h.click(HEAD);
    assert!(steps_shown(&h));
    assert_eq!(tool_pictures(&h), [(40.0, 20.0), (30.0, 12.0)], "both pictures, the inline one decoded, inside the activity");
    assert!(h.fake.sent("POST", "/api/sessions/c1/abort").is_empty(), "the run was left alone");
}

#[test]
fn an_activity_opened_again_while_running_stays_open_after_the_answer() {
    let mut h = Harness::boot(starting);
    h.click(HEAD);
    h.click(HEAD);
    for step in [1, 2, 3] {
        advance(&mut h, "c1", step);
        assert!(steps_shown(&h), "stayed open at step {step}");
        assert_eq!(tool_pictures(&h).len(), 2);
    }
}

#[test]
fn left_alone_an_activity_is_open_while_it_runs_and_closed_once_answered() {
    let mut h = Harness::boot(starting);
    advance(&mut h, "c1", 1);
    assert!(steps_shown(&h));
    assert_eq!(tool_pictures(&h).len(), 2);
    for step in [2, 3] {
        advance(&mut h, "c1", step);
        assert!(!steps_shown(&h) && tool_pictures(&h).is_empty(), "closed at step {step}");
    }
    // The committed answer took the place of the one being written, with no picture after it.
    assert!(h.has("assistant-4") && !h.has("assistant--9"));
    assert!(h.rt.elements().iter().all(|e| !e.key.as_deref().is_some_and(|k| k.contains("assistant-image") || k.contains("assistant-block-image"))));
}

#[test]
fn a_choice_made_in_one_chat_does_not_reach_another_with_the_same_message_ids() {
    let mut h = Harness::boot(starting);
    h.click(HEAD);
    h.rt.update(|s, _| {
        s.tabs.open_chat("c2");
        show(s, "c2", 0);
    });
    h.frames(3);
    assert!(steps_shown(&h), "the other chat keeps the default");
}

#[test]
fn the_header_is_a_button_that_says_whether_it_is_open_and_answers_the_keyboard() {
    let mut h = Harness::boot(starting);
    let header = |h: &Harness| h.rt.find_all_by_role("button", "Working… · 1 step").len();
    assert_eq!(header(&h), 1, "a button named for what it shows, while the run goes on");
    // Tab to it, then press it with the keyboard.
    let focused = |h: &Harness| h.rt.elements().iter().any(|e| e.key.as_deref() == Some(HEAD) && e.focused);
    for _ in 0..80 {
        if focused(&h) {
            break;
        }
        h.press(Key::Tab);
    }
    assert!(focused(&h), "the header can be focused");
    // Space presses a focused button, as on a Mac.
    h.press(Key::Text(" ".into()));
    assert!(!steps_shown(&h));
    h.press(Key::Text(" ".into()));
    assert!(steps_shown(&h));
}

#[test]
fn the_popup_chat_over_the_canvas_has_the_same_header_and_pictures() {
    let mut h = Harness::boot(over_the_canvas);
    assert!(h.has("pip-chat") && steps_shown(&h));
    h.click(PIP_HEAD);
    advance(&mut h, "c1", 1);
    assert!(!steps_shown(&h) && tool_pictures(&h).is_empty());
    h.click(PIP_HEAD);
    assert_eq!(tool_pictures(&h), [(40.0, 20.0), (30.0, 12.0)]);
    advance(&mut h, "c1", 3);
    assert!(steps_shown(&h), "the choice lasts into the answer");
    // And it is the same choice in the full chat.
    h.rt.update(|s, _| s.close_canvas());
    h.frames(3);
    assert!(h.has(HEAD) && steps_shown(&h));
    assert_eq!(tool_pictures(&h).len(), 2);
}
