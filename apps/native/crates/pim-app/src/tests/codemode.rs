//! Code Mode calls in the work: one line each until opened, then the script that was submitted and what it answered,
//! as they are. Fed the way Pim's server sends a run.

use base64::Engine as _;
use pim_client::view::ChatView;

use super::followup::{Live, committed, open_with, writing};
use super::*;

/// The group of work after the question.
const ACTIVITY: &str = "activity-activity:after:1";
const CALL_A: &str = "call-activity:after:1-cm_a";
const CALL_B: &str = "call-activity:after:1-cm_b";

const SCRIPT_A: &str = "// count the notes\nconst files = await tools.files.list('/workspace/notes');\n\n  text(`found ${files.length}`);";
const SCRIPT_B: &str = "throw new Error('sample failure');";
const OUTPUT_A: &str = "found 3\n**not bold** [not a link](https://example.com/x)\n<script>inert()</script>";

fn question() -> Value {
    json!({ "id": "1", "role": "user", "timestamp": 1_000, "parts": [{ "type": "text", "text": "Count my notes" }] })
}

fn calls(a: &str) -> Value {
    json!({ "id": "2", "role": "assistant", "timestamp": 2_000, "parts": [
        { "type": "tool-call", "id": "cm_a", "name": "codemode", "arguments": { "code": a } },
        { "type": "tool-call", "id": "cm_b", "name": "codemode", "arguments": { "code": SCRIPT_B } } ] })
}

fn result(id: &str, call: &str, content: Value, error: bool) -> Value {
    json!({ "id": id, "role": "tool", "timestamp": 3_000, "parts": [
        { "type": "tool-result", "id": call, "name": "codemode", "error": error, "content": content,
          "details": { "calls": [], "fullOutputPath": "/tmp/sample-full-output" } } ] })
}

fn result_a() -> Value {
    let image = image::RgbaImage::from_pixel(30, 12, image::Rgba([200, 90, 40, 255]));
    let mut png = std::io::Cursor::new(Vec::new());
    image.write_to(&mut png, image::ImageFormat::Png).unwrap();
    let data = base64::engine::general_purpose::STANDARD.encode(png.into_inner());
    result(
        "3",
        "cm_a",
        json!([
        { "type": "text", "text": "Script completed\n" },
        { "type": "text", "text": OUTPUT_A },
        { "type": "image", "mimeType": "image/png", "data": data } ]),
        false,
    )
}

fn result_b() -> Value {
    result("4", "cm_b", json!([{ "type": "text", "text": "Script failed\nScript error:\nError: sample failure\n    at main:1" }]), true)
}

fn chat(s: &mut Pim) {
    scenes::signed_in(s);
    s.tabs.open_chat("c1");
}

fn over_the_canvas(s: &mut Pim) {
    scenes::canvas_openui(s);
    s.trees.clear();
}

/// The app on a run that has just made its two calls.
fn running(scene: fn(&mut Pim)) -> (Harness, Live) {
    let (mut h, mut live) = open_with(scene, vec![question()]);
    live.commit(&mut h, true, vec![committed(calls(SCRIPT_A))]);
    (h, live)
}

/// The texts on screen, exactly as each is drawn (without what is fading out after being closed).
fn texts(h: &Harness) -> Vec<String> {
    h.rt.elements().iter().filter(|e| !e.exiting).filter_map(|e| e.text.clone()).collect()
}

fn draws(h: &Harness, body: &str) -> bool {
    texts(h).iter().any(|t| t == body)
}

fn expanded(h: &Harness, key: &str) -> Option<bool> {
    let element = h.rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key)).unwrap_or_else(|| panic!("no element {key}"));
    assert_eq!(element.role, "button");
    element.expanded
}

#[test]
fn each_call_is_one_line_until_opened_and_opens_on_its_own() {
    let (mut h, _live) = running(chat);
    assert_eq!((expanded(&h, CALL_A), expanded(&h, CALL_B)), (Some(false), Some(false)));
    assert!(!draws(&h, SCRIPT_A) && !draws(&h, SCRIPT_B) && draws(&h, "codemode // count the notes"), "compact: {:?}", texts(&h));

    let requests = h.fake.requests().len();
    h.click(CALL_A);
    assert_eq!((expanded(&h, CALL_A), expanded(&h, CALL_B)), (Some(true), Some(false)));
    assert!(draws(&h, SCRIPT_A), "the whole script, as written: {:?}", texts(&h));
    assert!(!draws(&h, SCRIPT_B) && draws(&h, "Waiting for the result…"));
    h.click(CALL_B);
    h.click(CALL_A);
    assert_eq!((expanded(&h, CALL_A), expanded(&h, CALL_B)), (Some(false), Some(true)));
    assert!(!draws(&h, SCRIPT_A), "{:?}", texts(&h));
    assert!(draws(&h, SCRIPT_B), "{:?}", texts(&h));
    assert_eq!(h.fake.requests().len(), requests, "looking runs nothing and asks Pim nothing");
}

#[test]
fn results_fill_in_live_and_what_was_opened_stays_open_into_the_answer_and_a_replay() {
    let (mut h, mut live) = running(chat);
    h.click(CALL_A);
    live.commit(&mut h, true, vec![committed(result_b())]);
    assert_eq!(expanded(&h, CALL_A), Some(true));
    assert!(draws(&h, "Waiting for the result…"), "the other call's result is not this one's");
    assert!(!texts(&h).iter().any(|t| t.contains("sample failure\n")));

    live.commit(&mut h, true, vec![committed(result_a())]);
    assert!(draws(&h, "Script completed\n") && draws(&h, OUTPUT_A), "every part, literally: {:?}", texts(&h));
    assert!(!draws(&h, "Waiting for the result…") && !texts(&h).iter().any(|t| t.contains("sample-full-output")));
    assert!(h.rt.find_all_by_role("link", "not a link").is_empty());

    h.click(CALL_B);
    assert!(draws(&h, "Script failed\nScript error:\nError: sample failure\n    at main:1") && draws(&h, "Error"));

    // The answer arrives: the activity closes by default; opened again, both calls are as they were left.
    live.commit(&mut h, true, vec![writing("You have")]);
    live.commit(
        &mut h,
        false,
        vec![committed(json!({ "id": "5", "role": "assistant", "timestamp": 5_000, "parts": [{ "type": "text", "text": "You have three notes." }] }))],
    );
    assert!(!h.has(CALL_A));
    assert!(h.rt.elements().iter().all(|e| !e.key.as_deref().is_some_and(|k| k.contains("image"))), "no picture after the answer");
    h.click(ACTIVITY);
    assert_eq!((expanded(&h, CALL_A), expanded(&h, CALL_B)), (Some(true), Some(true)));
    assert!(draws(&h, OUTPUT_A));
    assert!(h.has("tool-image-activity:after:1-0-0"), "the call's picture is in the activity");

    // Read again from a snapshot.
    let messages = [
        question(),
        calls(SCRIPT_A),
        result_a(),
        result_b(),
        json!({ "id": "5", "role": "assistant", "timestamp": 5_000, "parts": [{ "type": "text", "text": "You have three notes." }] }),
    ];
    let page = serde_json::from_value(json!({ "messages": messages, "liveCursor": "p:1:99" })).unwrap();
    live.view = ChatView::from_page("c1", &page, false);
    live.tell(&mut h);
    assert_eq!((expanded(&h, CALL_A), expanded(&h, CALL_B)), (Some(true), Some(true)));
    assert!(draws(&h, SCRIPT_A) && draws(&h, OUTPUT_A) && draws(&h, SCRIPT_B));
}

#[test]
fn a_script_still_being_written_grows_in_the_open_call() {
    let (mut h, mut live) = open_with(chat, vec![question()]);
    let partial = |script: &str| {
        let mut message = calls(script);
        message["id"] = json!("-7");
        ("message.partial", json!({ "message": message, "partial": true }))
    };
    live.commit(&mut h, true, vec![partial("const a = 1;")]);
    h.click(CALL_A);
    assert!(draws(&h, "const a = 1;"));
    live.commit(&mut h, true, vec![partial("const a = 1;\nconst b = 2;")]);
    assert!(draws(&h, "const a = 1;\nconst b = 2;"));
    live.commit(&mut h, true, vec![committed(calls(SCRIPT_A))]);
    assert!(draws(&h, SCRIPT_A) && expanded(&h, CALL_A) == Some(true));
}

#[test]
fn a_long_result_is_all_there() {
    let (mut h, mut live) = running(chat);
    let long: String = (0..4_000).map(|n| format!("line {n}: sample output\n")).collect();
    live.commit(&mut h, true, vec![committed(result("3", "cm_a", json!([{ "type": "text", "text": long }]), false))]);
    h.click(CALL_A);
    assert!(draws(&h, &long), "nothing cut");
}

#[test]
fn a_call_answers_the_keyboard_and_another_chat_keeps_its_own() {
    let (mut h, _live) = running(chat);
    let focused = |h: &Harness| h.rt.elements().iter().any(|e| e.key.as_deref() == Some(CALL_A) && e.focused);
    for _ in 0..80 {
        if focused(&h) {
            break;
        }
        h.press(Key::Tab);
    }
    assert!(focused(&h), "the call can be focused");
    h.press(Key::Text(" ".into()));
    assert_eq!(expanded(&h, CALL_A), Some(true));
    assert!(h.rt.state.call_open("activity:after:1", "cm_a"));
    h.rt.update(|s, _| s.open_chat("c2"));
    h.frames(2);
    assert!(!h.rt.state.call_open("activity:after:1", "cm_a"));
}

#[test]
fn the_popup_chat_over_the_canvas_discloses_each_call_too() {
    let (mut h, mut live) = running(over_the_canvas);
    let (a, b) = (format!("pip-{CALL_A}"), format!("pip-{CALL_B}"));
    assert_eq!((expanded(&h, &a), expanded(&h, &b)), (Some(false), Some(false)));
    h.click(&a);
    assert!(draws(&h, SCRIPT_A) && !draws(&h, SCRIPT_B));
    live.commit(&mut h, true, vec![committed(result_a()), committed(result_b())]);
    assert!(draws(&h, OUTPUT_A));
    assert_eq!((expanded(&h, &a), expanded(&h, &b)), (Some(true), Some(false)));
}

/// Minified code and long paths have nowhere to break: they wrap all the same, so none of it is cut off at the side.
#[test]
fn a_long_word_wraps_inside_its_box_in_both_chats() {
    let token = "x".repeat(600);
    for (scene, prefix) in [(chat as fn(&mut Pim), ""), (over_the_canvas, "pip-")] {
        let (mut h, mut live) = open_with(scene, vec![question()]);
        live.commit(&mut h, true, vec![committed(calls(&token))]);
        live.commit(&mut h, true, vec![committed(result("3", "cm_a", json!([{ "type": "text", "text": token }]), false))]);
        h.click(&format!("{prefix}{CALL_A}"));
        let elements = h.rt.elements();
        for kind in ["script", "result"] {
            let key = format!("call-{kind}-{prefix}activity:after:1-cm_a");
            let within = elements.iter().find(|e| e.key.as_deref() == Some(key.as_str())).unwrap_or_else(|| panic!("no element {key}")).rect;
            let drawn = elements.iter().filter(|e| e.text.as_deref() == Some(token.as_str()) && !e.exiting);
            let inside = drawn.filter(|e| e.rect[0] >= within[0] && e.rect[0] + e.rect[2] <= within[0] + within[2] + 0.5 && e.rect[3] > 40.0);
            assert!(inside.count() >= 1, "{prefix}{kind} does not wrap within {within:?}");
        }
    }
}
