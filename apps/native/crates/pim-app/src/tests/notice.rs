//! What Pim told the agent: its line, and the card with all of it, never wider than the chat's column.

use super::*;

/// An instruction long enough to run past both sides of any window on one line, with a path that has nowhere to break.
fn instruction() -> String {
    format!("{} /workspace/{}", "Check that the app installs and opens. ".repeat(8), "deeply-nested-directory/".repeat(5))
}

fn trigger() -> String {
    format!("[Trigger \"Verify Pim.app PR #260 install\" tg_01abc] {}", instruction())
}

/// A notice with nothing to open, whose one line is a path too long for a narrow window.
fn short() -> String {
    format!("[Scheduled task] /workspace/{}", "x".repeat(80))
}

fn notices(s: &mut Pim) {
    scenes::open_chat(s, false);
    let messages: Vec<Value> = [trigger(), short()]
        .into_iter()
        .enumerate()
        .map(|(i, said)| json!({ "id": format!("n{i}"), "role": "user", "parts": [{ "type": "text", "text": said }], "timestamp": 1000 + i }))
        .collect();
    let page: pim_client::model::ChatPage = serde_json::from_value(json!({ "messages": messages, "liveCursor": "c:1:1" })).unwrap();
    let view = pim_client::view::ChatView::from_page("c1", &page, false);
    let mut tree = crate::tree::ConversationTree::new("c1");
    tree.sync_from_chat(&view);
    s.trees.insert("c1".into(), tree);
    s.chat = Some(Arc::new(view));
}

fn rect(h: &Harness, key: &str) -> [f32; 4] {
    h.rt.elements().iter().find(|e| e.key.as_deref() == Some(key) && !e.exiting).unwrap_or_else(|| panic!("no element {key}")).rect
}

/// `child` is drawn, and is inside `container` from side to side.
fn inside(h: &Harness, container: &str, child: &str) {
    let (outer, inner) = (rect(h, container), rect(h, child));
    assert!(inner[2] > 0.0 && inner[3] > 0.0, "{child} is not drawn: {inner:?}");
    assert!(inner[0] >= outer[0] - 0.5 && inner[0] + inner[2] <= outer[0] + outer[2] + 0.5, "{child} {inner:?} leaves {container} {outer:?}");
}

#[test]
fn a_long_notice_stays_inside_the_column_and_opens_and_closes() {
    for width in [1180.0, 720.0, 480.0] {
        let mut h = Harness::boot_sized(Fake::new(), Arc::new(MemoryStore::new()), notices, true, (width, 1000.0));
        // Narrower than the app's smallest window the sidebar is put away, or the pane itself runs off the side.
        if width < 720.0 {
            h.rt.update(|s, _| s.sidebar_open = false);
        }
        h.frames(30);
        for notice in ["system-n0", "system-n1"] {
            let column = rect(&h, notice);
            assert!(column[0] >= 0.0 && column[0] + column[2] <= width, "{notice} leaves a {width} window: {column:?}");
        }
        inside(&h, "transcript", "system-n0");
        inside(&h, "system-n0", "notice-toggle-n0");
        inside(&h, "system-n0", "notice-title-n0");
        inside(&h, "system-n1", "notice-title-n1");
        let line = rect(&h, "notice-title-n0")[3];
        assert!(line < 30.0, "an expandable notice's title is one line: {line}");
        assert!(!h.has("notice-card-n0"));

        h.click("notice-toggle-n0");
        h.frames(30);
        inside(&h, "system-n0", "notice-card-n0");
        inside(&h, "notice-card-n0", "notice-detail-n0");
        let detail = rect(&h, "notice-detail-n0");
        assert!(detail[3] > line * 3.0, "the whole notice wraps: {detail:?}");
        let elements = h.rt.elements();
        assert!(elements.iter().any(|e| e.text.as_deref() == Some(trigger().as_str())), "all of it is there");

        h.click("notice-toggle-n0");
        h.frames(30);
        assert!(!h.has("notice-card-n0"), "a second press closes it");

        // With nothing more to say there is nothing to open.
        let title = rect(&h, "notice-title-n1");
        h.click("notice-toggle-n1");
        assert!(!h.has("notice-card-n1"));
        if width < 720.0 {
            assert!(title[3] > line * 1.5, "a narrow window wraps it: {title:?}");
        }
    }
}
