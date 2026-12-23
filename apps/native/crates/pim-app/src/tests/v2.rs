use super::*;

#[test]
fn arc_shell_sidebar_and_new_tab_work_together() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    assert!(h.has("arc-shell") && h.has("sidebar") && h.has("sidebar-favorites") && h.has("sidebar-chats"));
    assert!(h.has("hd-search") && h.has("hd-files") && h.has("hd-apps") && h.has("hd-schedule") && h.has("hd-computers"));

    // Collapsing and re-expanding the sidebar via toggle button works cleanly.
    h.click("sidebar-toggle");
    assert!(!h.has("sidebar"));
    h.click("sidebar-toggle");
    assert!(h.has("sidebar"));

    // Cmd+T opens a New Tab with the official Pim hero, prompt bar, and Previous Chats list inside the inset card.
    h.chord('t');
    assert!(h.has("new-tab") && h.has("new-tab-hero") && h.has("new-tab-prompt") && !h.has("previous-chats"));
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("Plan the Lisbon trip"), "New Tab lists previous chats");

    // Clicking a previous chat opens it in the active card.
    h.click("sb-chat-c1");
    assert!(h.has("chat-pane"));
}

#[test]
fn unread_bell_popover_lists_unread_chats_and_reopens_closed_threads() {
    let mut h = Harness::boot(|s| {
        scenes::open_chat(s, false);
        if let Some(c) = std::sync::Arc::make_mut(&mut s.sidebar).sessions.iter_mut().find(|c| c.id == "c2") {
            c.unread = true;
        }
    });
    assert!(h.has("hd-bell-badge"), "unread badge shows on bell when a chat is unread");

    // Open the unread bell popover and verify unread row is listed.
    h.rt.update(|s, _tx| {
        s.popover = Some(crate::state::Popover::Unread);
    });
    h.frames(2);
    assert!(h.has("popover-unread") && h.has("unread-row-c2"));

    // Clicking the unread chat opens it and clears the popover.
    h.click("unread-row-c2");
    assert!(!h.has("popover-unread"));
    assert_eq!(h.rt.state.active_chat_id(), Some("c2"));
}

#[test]
fn canvas_is_main_content_with_floating_pip_chat_popup() {
    let mut h = Harness::boot(|s| {
        scenes::canvas_openui(s);
        s.canvas_tabs = vec!["/workspace/trip.openui".into(), "/workspace/notes.md".into()];
        s.canvas_active = Some("/workspace/trip.openui".into());
    });
    assert!(h.has("arc-shell") && h.has("canvas") && h.has("pip-chat") && !h.has("chat-pane"));
    assert!(h.has("canvas-tab-bar") && h.has("canvas-tab-/workspace/trip.openui") && h.has("canvas-tab-/workspace/notes.md"));
    assert!(h.has("canvas-openui") && h.rt.accessibility_json().to_string().contains("Where should I start?"));

    // Closing one canvas file tab leaves the other open.
    h.click("close-/workspace/notes.md");
    assert_eq!(h.rt.state.canvas_tabs, vec!["/workspace/trip.openui".to_string()]);
    assert!(h.rt.state.tabs.active_tab().canvas_open);

    // Expanding PiP or closing Canvas returns to focused single-card chat.
    h.click("canvas-close");
    assert!(!h.rt.state.tabs.active_tab().canvas_open && !h.has("canvas") && !h.has("pip-chat") && h.has("chat-pane"));
}

#[test]
fn a_live_canvas_open_notice_opens_canvas_main_with_pip_chat() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.fake.answer(
        "GET",
        "/api/files/read",
        200,
        json!({
            "path": "/workspace/trip.openui",
            "content": r#"root = Stack([Title("Live in canvas")])"#,
            "hash": "h1"
        }),
    );
    h.rt.update(|s, tx| {
        s.handle_canvas_notice(pim_client::live::CanvasNotice::OpenFile { session: Some("c1".into()), path: "/workspace/trip.openui".into(), line: None }, tx);
    });
    h.until("the live openui file", |s| s.canvas.file.as_ref().is_some_and(|f| !f.loading && f.path == "/workspace/trip.openui"));
    h.frames(3);
    assert!(h.rt.state.tabs.active_tab().canvas_open && h.has("canvas") && h.has("canvas-openui") && h.has("pip-chat"));
    assert!(h.rt.accessibility_json().to_string().contains("Where should I start?"));
}

#[test]
fn computer_app_opens_as_webview_app_instead_of_raw_html() {
    assert_eq!(
        crate::state::parse_computer_app_link("/computer-apps/3b2aa838-584d-4bcb-8319-f23d0b57e687"),
        Some(("3b2aa838-584d-4bcb-8319-f23d0b57e687".into(), None))
    );
    assert_eq!(
        crate::state::parse_computer_app_link("https://pim.example.com/computer-apps/app-1?document=%2Fworkspace%2Fa.md"),
        Some(("app-1".into(), Some("%2Fworkspace%2Fa.md".into())))
    );

    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.fake.answer(
        "GET",
        "/api/computer-apps/app-42",
        200,
        json!({
            "id": "app-42",
            "title": "Joint Lab 42",
            "root": "/workspace/apps/joint-lab-42",
            "entry": "index.html",
            "assetBase": "/api/computer-app-assets/u1/app-42/id1/tok1/"
        }),
    );
    h.rt.update(|s, tx| {
        s.open_link("/computer-apps/app-42", tx);
    });
    h.until("the web app resolves", |s| s.canvas.file.as_ref().is_some_and(|f| !f.loading && f.web_url.is_some()));
    h.frames(3);
    let file = h.rt.state.canvas.file.as_ref().unwrap();
    assert_eq!(file.kind, crate::state::FileKind2::WebApp);
    assert_eq!(file.title.as_deref(), Some("Joint Lab 42"));
    assert!(file.web_url.as_deref().unwrap().ends_with("/api/computer-app-assets/u1/app-42/id1/tok1/index.html"));
    assert!(h.has("canvas-webapp") && h.has("pip-chat") && h.has("canvas-reload") && h.has("canvas-open-browser"));
}

#[test]
fn sidebar_polish_icon_favorites_collapsed_clearance_footer_and_pinned_chats() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));

    // 1. Pinned section disappears completely when nothing is pinned.
    assert!(!h.has("sidebar-pinned"), "pinned section must hide when no chats are pinned");

    // 2. Favorites are a single horizontal row of 4 icon-only buttons.
    let (fx, fy) = h.rt.find("hd-files").expect("hd-files");
    let (cx, cy) = h.rt.find("hd-apps").expect("hd-apps");
    let (sx, sy) = h.rt.find("hd-schedule").expect("hd-schedule");
    let (mx, my) = h.rt.find("hd-computers").expect("hd-computers");
    assert!((fy - cy).abs() < 1.0 && (fy - sy).abs() < 1.0 && (fy - my).abs() < 1.0);
    assert!(fx < cx && cx < sx && sx < mx);

    // 3. Footer collapses Personal into the user button (hd-menu).
    assert!(h.has("hd-menu"));
    assert!(h.rt.find_all_by_role("button", "Account and pages").len() == 1);

    // 4. Pinning a chat from the chat header shows the PINNED section; unpinning hides it again.
    let chat_id = h.rt.state.sidebar.sessions[0].id.clone();
    h.click(&format!("sb-chat-{chat_id}"));
    let pin_key = format!("pin-chat-{chat_id}");
    assert!(h.has(&pin_key));
    h.click(&pin_key);
    assert!(h.rt.state.is_chat_pinned(&chat_id));
    assert!(h.has("sidebar-pinned"), "pinned section should appear once a chat is pinned");
    h.click(&pin_key);
    assert!(!h.rt.state.is_chat_pinned(&chat_id));
    assert!(!h.has("sidebar-pinned"), "pinned section should disappear once unpinned");

    // 5. Closing the sidebar renders collapsed-top-bar so the inset card clears the macOS stoplights.
    h.click("sidebar-toggle");
    assert!(!h.rt.state.sidebar_open);
    assert!(h.has("collapsed-top-bar"));
    let (_, top_y) = h.rt.find("collapsed-top-bar").expect("collapsed-top-bar");
    let (_, body_y) = h.rt.find("body").expect("body");
    assert!(body_y > top_y + 40.0, "body must sit below collapsed top bar");
    assert_eq!(h.rt.find_all_by_role("button", "Show sidebar").len(), 1, "only one sidebar button when collapsed");
    let (_, title_y) = h.rt.find("chat-title").expect("chat-title in collapsed headbar");
    assert!(title_y < body_y, "chat header should move into the collapsed top headbar");
}

/// The web view is a native view above Rune's canvas, so whatever Rune paints over it has to be cut out of it by the
/// same frame that paints it. A hole that is placed separately trails a dragged PiP and tears it.
#[test]
fn the_web_view_is_cut_out_exactly_under_the_pip_in_every_frame_of_a_drag() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.fake.answer(
        "GET",
        "/api/computer-apps/app-42",
        200,
        json!({ "id": "app-42", "title": "Map", "root": "/workspace/apps/map", "entry": "index.html", "assetBase": "/assets/" }),
    );
    h.rt.update(|s, tx| s.open_link("/computer-apps/app-42", tx));
    h.until("the web app resolves", |s| s.canvas.file.as_ref().is_some_and(|f| !f.loading && f.web_url.is_some()));
    h.frames(3);

    let cut_out_is_the_pip = |h: &Harness| {
        let (pip, _) = h.rt.presented("pip-chat").expect("pip-chat");
        let views = h.rt.native_views();
        assert_eq!(views.len(), 1, "the web app is one hosted native view");
        let holes: Vec<[f32; 4]> = views[0].occluders.iter().map(|o| o.rect).collect();
        assert_eq!(holes, vec![pip], "the only hole in the web view is the PiP, where this frame drew it");
        pip
    };
    let start = cut_out_is_the_pip(&h);

    let (x, y) = (start[0] + 120.0, start[1] + 22.0);
    h.rt.pointer_down(x, y);
    let mut last = start;
    for step in 1..=20 {
        h.rt.pointer_move(x - 23.0 * step as f32, y - 11.0 * step as f32);
        h.rt.frame(1.0 / 60.0);
        let now = cut_out_is_the_pip(&h);
        assert!(now[0] < last[0] && now[1] < last[1], "the PiP follows the pointer: {last:?} to {now:?}");
        last = now;
    }
    h.rt.pointer_up(x - 460.0, y - 220.0);

    // An overlay over the whole window cuts the whole web view out, and leaves it loaded.
    h.rt.update(|s, _| s.open_palette());
    h.frames(30);
    let view = &h.rt.native_views()[0];
    assert!(
        view.occluders.iter().any(|o| o.rect[0] <= view.rect[0]
            && o.rect[1] <= view.rect[1]
            && o.rect[0] + o.rect[2] >= view.rect[0] + view.rect[2]
            && o.rect[1] + o.rect[3] >= view.rect[1] + view.rect[3]),
        "{:?}",
        view.occluders
    );

    h.rt.update(|s, _| {
        s.close_palette();
        s.close_canvas();
    });
    h.frames(3);
    assert!(h.rt.native_views().is_empty(), "a closed canvas hosts nothing");
}

#[test]
fn an_html_file_is_in_the_web_view_and_its_source_is_not() {
    let mut h = Harness::boot(|s| {
        scenes::canvas_notes(s);
        let file = s.canvas.file.as_mut().unwrap();
        file.path = "/workspace/page.html".into();
        file.kind = crate::state::FileKind2::Html;
    });
    assert_eq!(h.rt.native_views().len(), 1);
    h.click("canvas-mode");
    assert!(h.rt.native_views().is_empty(), "the source is text Rune draws");
}
