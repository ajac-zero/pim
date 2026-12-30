//! The compact layout a phone or a narrow window gets, and what a phone does differently.

use rune::FileHandle;

use super::*;
use crate::attach::AttachStatus;

const PHONE: (f32, f32) = (390.0, 844.0);

fn phone(mobile: bool) -> Harness {
    let mut h = Harness::boot_sized(Fake::new(), Arc::new(MemoryStore::new()), |s| scenes::open_chat(s, false), true, PHONE);
    h.rt.state.mobile = mobile;
    h.frames(2);
    h
}

/// Where the element keyed `key` is, as `[x, y, width, height]`.
fn bounds(h: &Harness, key: &str) -> [f64; 4] {
    fn find(node: &Value, key: &str) -> Option<[f64; 4]> {
        if node["key"] == key {
            return Some([0, 1, 2, 3].map(|i| node["bounds"][i].as_f64().unwrap()));
        }
        node["children"].as_array()?.iter().find_map(|child| find(child, key))
    }
    let tree: Value = serde_json::from_str(&h.rt.accessibility_json().to_string()).unwrap();
    find(&tree, key).unwrap_or_else(|| panic!("there is no element {key}"))
}

#[test]
fn a_narrow_window_has_a_drawer_that_a_chat_the_backdrop_or_back_closes() {
    let mut h = phone(false);
    assert!(h.has("compact-menu") && !h.has("sidebar"));

    h.click("compact-menu");
    assert!(h.has("drawer") && h.has("sidebar"));
    h.click("sb-chat-c2");
    assert_eq!(h.rt.state.active_chat_id(), Some("c2"));
    assert!(!h.has("drawer"));

    h.click("compact-menu");
    // Beside the drawer, on the backdrop.
    h.rt.pointer_down(375.0, 400.0);
    h.rt.pointer_up(375.0, 400.0);
    h.frames(2);
    assert!(!h.has("drawer"));

    // Android's Back arrives as Escape: it closes what is on top, one thing at a time.
    h.rt.state.toggle_canvas();
    h.click("compact-menu");
    h.press(Key::Escape);
    assert!(!h.has("drawer"));
    assert!(h.rt.state.canvas_open(), "the Canvas under the drawer stays");
    h.press(Key::Escape);
    assert!(!h.rt.state.canvas_open());
}

#[test]
fn the_composer_stays_clear_of_the_system_bars_and_above_the_keyboard() {
    let mut h = phone(true);
    h.rt.set_safe_area([32.0, 0.0, 24.0, 0.0]);
    h.frames(2);
    let [_, header_top, _, _] = bounds(&h, "compact-header");
    assert_eq!(header_top, 32.0);
    let [x, y, w, height] = bounds(&h, "composer");
    assert!(x >= 0.0 && x + w <= 390.0 && y + height <= 844.0 - 24.0, "{x} {y} {w} {height}");

    h.rt.set_keyboard_inset(280.0);
    h.frames(30);
    let [_, y, _, height] = bounds(&h, "composer");
    assert!(y + height <= 844.0 - 280.0, "the composer ends at {}", y + height);
    for control in ["composer-attach", "composer-photo", "model-trigger", "thinking-trigger", "composer-send", "compact-menu", "compact-new-chat", "tb-info"] {
        let [x, _, w, height] = bounds(&h, control);
        assert!(w >= 40.0 && height >= 40.0 && x >= 0.0 && x + w <= 390.0, "{control}: {x} {w} {height}");
    }
}

#[test]
fn a_phone_attaches_what_its_picker_hands_over() {
    let mut h = phone(true);
    h.fake.answer("GET", "/api/files?path=%2Fworkspace%2Fuploads", 200, json!({ "path": "/workspace/uploads", "entries": [] }));
    for (button, name) in [("composer-attach", "notes.txt"), ("composer-photo", "beach.jpg")] {
        h.click(button);
        // A document has no path on this device, only a handle to read it by.
        h.rt.resolve_file_dialog_handles(Some(vec![FileHandle::from_bytes(name, b"hello".to_vec())])).unwrap();
        h.until("the upload", |s| s.composer_files.iter().any(|a| a.name == name && matches!(a.status, AttachStatus::Saved(_))));
    }
    let uploaded: Vec<Vec<u8>> = h.fake.log.lock().unwrap().iter().filter(|r| r.method.as_str() == "PUT").filter_map(|r| r.body.clone()).collect();
    assert_eq!(uploaded, [b"hello".to_vec(), b"hello".to_vec()]);
}

#[test]
fn a_phone_offers_nothing_only_a_computer_can_do() {
    let mut h = phone(true);
    h.click("compact-menu");
    h.click("hd-menu");
    assert!(h.has("menu-files") && !h.has("menu-outpost"));
    assert!(!h.rt.state.palette_entries().iter().any(|e| e.label.contains("Outpost") || e.label.contains("New Window")));
}

#[test]
fn the_canvas_has_a_header_button_only_while_it_is_open() {
    let mut h = phone(true);
    assert!(!h.has("hd-canvas"));
    h.click("tb-info");
    h.click("pop-canvas-toggle");
    assert!(h.rt.state.canvas_open() && !h.has("popover-session-info"));
    h.click("hd-canvas");
    assert!(!h.rt.state.canvas_open() && !h.has("hd-canvas"));
}

#[test]
fn only_the_latest_reply_shows_its_actions_until_another_message_is_tapped() {
    let mut h = phone(true);
    assert!(h.has("retry-msg-4") && h.has("fork-msg-4") && h.has("copy-msg-4"));
    assert!(!h.has("retry-msg-5") && !h.has("copy-msg-5"));
    // A tap on the words themselves, which can also be selected.
    h.click("user-5");
    assert!(h.has("retry-msg-5") && h.has("copy-msg-5"));
    h.click("user-5");
    assert!(!h.has("retry-msg-5") && h.has("retry-msg-4"), "the latest reply keeps its own");
}

#[test]
fn a_phone_chooses_the_thinking_level_by_name() {
    let mut h = phone(true);
    h.click("thinking-trigger");
    h.click("thinking-step-medium");
    assert_eq!(h.rt.state.effective_thinking().as_deref(), Some("medium"));
    assert!(!h.has("thinking-levels"));
}

#[test]
fn a_desktop_window_keeps_its_sidebar() {
    let h = Harness::boot(|s| scenes::open_chat(s, false));
    assert!(h.has("sidebar") && h.has("chat-header") && !h.has("compact-menu"));
}

#[test]
fn a_phone_shows_one_app_to_a_row_and_a_rows_label_says_what_it_shows() {
    let mut h = phone(true);
    h.rt.update(|s, _| {
        let app = |name: &str| {
            let mut entry = scenes::files()[1].clone();
            (entry.name, entry.path) = (name.into(), format!("/workspace/apps/{name}"));
            entry
        };
        s.apps_entries = crate::hub::loaded(vec![app("budget.openui"), app("trips.openui")]);
        // Listed already, so opening the page does not ask Pim again.
        s.open_page(PageKind::Apps);
    });
    h.frames(3);
    let [_, first, _, height] = bounds(&h, "app-open-/workspace/apps/budget.openui");
    let [_, second, _, _] = bounds(&h, "app-open-/workspace/apps/trips.openui");
    assert!(second >= first + height, "one card to a row: {first} {second} {height}");

    h.rt.update(|s, _| s.open_page(PageKind::Files));
    h.until("the files", |s| s.canvas.entries.data.is_some());
    h.frames(3);
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("budget.csv, 20.5 KB") && tree.contains("docs, folder"), "{tree}");
}
