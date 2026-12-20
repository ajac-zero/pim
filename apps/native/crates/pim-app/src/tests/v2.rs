use super::*;

#[test]
fn sidebar_shows_age_groups_search_filters_and_toggles_with_cmd_b() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    assert!(h.has("sidebar") && h.has("sidebar-header") && h.has("chats-panel") && h.has("sidebar-footer"));
    assert!(h.has("new-chat") && h.has("sidebar-search-toggle") && h.has("sidebar-tags") && h.has("sidebar-notifications"));
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("Today"), "sidebar groups recent chats under Today");
    assert!(tree.contains("Plan the Lisbon trip"));

    // Search filter narrows the chat list live.
    h.click("sidebar-search-toggle");
    assert!(h.has("sidebar-search-input"));
    h.click("sidebar-search-input");
    h.type_text("Lisbon");
    let filtered = h.rt.accessibility_json().to_string();
    assert!(filtered.contains("Plan the Lisbon trip"));
    assert!(!filtered.contains("Quarterly numbers"));

    // Cmd+B collapses the sidebar and shows the expand button in the chat header.
    h.chord('b');
    assert!(h.rt.state.sidebar_collapsed && !h.has("sidebar") && h.has("expand-sidebar"));
    h.click("expand-sidebar");
    assert!(!h.rt.state.sidebar_collapsed && h.has("sidebar"));
}

#[test]
fn sidebar_footer_opens_every_tool_page() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    for (key, page) in [
        ("footer-agents", PageKind::Agents),
        ("footer-files", PageKind::Files),
        ("footer-coding", PageKind::Coding),
        ("footer-triggers", PageKind::Triggers),
        ("footer-computer", PageKind::Outpost),
        ("footer-settings", PageKind::Settings),
    ] {
        h.click(key);
        assert_eq!(h.rt.state.active_page(), Some(page), "footer {key} opens {page:?}");
    }
}

#[test]
fn canvas_opens_side_by_side_with_multi_tab_strip_and_live_openui() {
    let mut h = Harness::boot(|s| {
        scenes::canvas_openui(s);
        s.canvas_tabs = vec!["/workspace/trip.openui".into(), "/workspace/notes.md".into()];
        s.canvas_active = Some("/workspace/trip.openui".into());
    });
    assert!(h.has("sidebar") && h.has("chat-pane") && h.has("canvas"));
    assert!(h.has("canvas-tab-bar") && h.has("canvas-tab-/workspace/trip.openui") && h.has("canvas-tab-/workspace/notes.md"));
    assert!(h.has("canvas-openui") && h.rt.accessibility_json().to_string().contains("Where should I start?"));

    // Closing one tab leaves the other tab open.
    h.click("close-/workspace/notes.md");
    assert_eq!(h.rt.state.canvas_tabs, vec!["/workspace/trip.openui".to_string()]);
    assert!(h.rt.state.tabs.active_tab().canvas_open);

    // Closing the canvas collapses the right pane cleanly.
    h.click("canvas-close");
    assert!(!h.rt.state.tabs.active_tab().canvas_open && !h.has("canvas"));
}

#[test]
fn a_live_canvas_open_notice_opens_an_openui_file_beside_the_chat() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.fake.answer(
        "GET",
        "/api/files/read",
        200,
        json!({
            "path": "/workspace/trip.openui",
            "content": r#"root = Stack([Title("Live beside chat")])"#,
            "hash": "h1"
        }),
    );
    h.rt.update(|s, tx| {
        s.handle_canvas_notice(pim_client::live::CanvasNotice::OpenFile { session: Some("c1".into()), path: "/workspace/trip.openui".into(), line: None }, tx);
    });
    h.until("the live openui file", |s| s.canvas.file.as_ref().is_some_and(|f| !f.loading && f.path == "/workspace/trip.openui"));
    h.frames(3);
    assert!(h.rt.state.tabs.active_tab().canvas_open && h.has("canvas") && h.has("canvas-openui"));
    assert!(h.rt.accessibility_json().to_string().contains("Where should I start?"));
}
