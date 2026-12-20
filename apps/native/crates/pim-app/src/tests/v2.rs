//! End-to-end UI, layout, and interaction tests for Native Pim v2:
//! - Rounded-top tab bar lifecycle, shortcuts, reorder, icon-only collapse, and detach-to-window
//! - Safari-inspired New Tab page, greeting, medallions, corner circles ONLY on New Tab, custom wallpaper
//! - Icon-only unified toolbar (zero text labels) and all 7 popovers + far-right User Avatar menu
//! - Global + Per-Agent Customize overrides & persistence
//! - ConversationTree single-focus inline forking, dimmed sibling peek, compaction nodes, and Session Minimap
//! - Balanced 50/50 Reply Mode targeting, attachments, and fork creation
//! - Full-bleed Canvas / OpenUI + draggable frosted PiP chat popup (drag, clamp, minimize, quick send).

use super::*;
use crate::pip::{PIP_MARGIN, PIP_TOP_INSET};
use crate::tabs::{PageKind, TabKind, compute_tab_layout};
use crate::theme::{AccentColor, Appearance, FontChoice, FontSizeChoice, Wallpaper};
use crate::tree::NodeKind;

#[test]
fn new_tab_page_has_greeting_medallions_and_corner_circles_only_on_new_tab() {
    let mut h = Harness::boot(scenes::signed_in);
    assert!(h.has("new-tab") && h.has("new-tab-greeting"));
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("Hello, Ada"), "{tree}");
    assert!(h.has("medallion-ag1") && h.has("medallion-ag2") && h.has("medallion-ag3") && h.has("medallion-add-agent"));
    assert!(h.has("new-tab-user-avatar") && h.has("new-tab-customize"), "corner circles appear on New Tab");
    assert!(!h.has("unified-toolbar"), "no active-tab toolbar on New Tab");
    assert!(!h.has("sidebar"), "no permanent sidebar");

    // Fallback greeting when account username is absent.
    h.rt.update(|s, _| s.account = None);
    h.frames(2);
    assert!(h.rt.accessibility_json().to_string().contains("\"Hello\""));

    // Clicking '+' medallion opens Agents tab, hiding corner circles and revealing the icon-only toolbar.
    h.click("medallion-add-agent");
    assert_eq!(h.rt.state.active_page(), Some(PageKind::Agents));
    assert!(!h.has("new-tab-user-avatar") && !h.has("new-tab-customize"), "no corner circles on active tabs");
    assert!(h.has("unified-toolbar"));
}

#[test]
fn tabs_support_shortcuts_cycling_close_reorder_and_detach_to_new_window() {
    let mut h = Harness::boot(scenes::signed_in);
    let spawned: Arc<Mutex<Vec<Vec<String>>>> = Arc::default();
    let sink = spawned.clone();
    h.rt.update(move |s, _| {
        s.detach_spawner = Arc::new(move |args| {
            sink.lock().unwrap().push(args.to_vec());
            Ok(())
        });
    });

    // Open multiple tabs: c1, Coding, New Tab (Cmd+T).
    h.click("recent-chat-c1");
    assert_eq!(h.rt.state.tabs.len(), 1);
    h.open_menu_page("coding");
    assert_eq!(h.rt.state.tabs.len(), 2);
    h.chord('t');
    assert_eq!(h.rt.state.tabs.len(), 3);
    assert_eq!(h.rt.state.tabs.active_tab().kind, TabKind::NewTab);

    // Cmd+1..9 switch tabs.
    h.chord('1');
    assert_eq!(h.rt.state.active_chat_id(), Some("c1"));
    h.chord('2');
    assert_eq!(h.rt.state.active_page(), Some(PageKind::Coding));
    h.chord('9');
    assert_eq!(h.rt.state.tabs.active_tab().kind, TabKind::NewTab);

    // Cmd+Shift+] and Cmd+Shift+[ cycle tabs.
    h.shift_chord(']');
    assert_eq!(h.rt.state.active_chat_id(), Some("c1"));
    h.shift_chord('[');
    assert_eq!(h.rt.state.tabs.active_tab().kind, TabKind::NewTab);

    // Cmd+W closes active tab.
    h.chord('w');
    assert_eq!(h.rt.state.tabs.len(), 2);

    // Detach active tab via Session Info popover spawns `--chat c1` and removes it from this window.
    h.chord('1');
    h.click("tb-info");
    h.click("pop-detach-tab");
    assert_eq!(*spawned.lock().unwrap(), vec![vec!["--chat".to_string(), "c1".to_string()]]);
    assert_eq!(h.rt.state.tabs.len(), 1);
    assert_eq!(h.rt.state.active_page(), Some(PageKind::Coding));

    // Closing the final tab leaves a fresh New Tab so the window is never blank.
    h.chord('w');
    assert_eq!(h.rt.state.tabs.len(), 1);
    assert_eq!(h.rt.state.tabs.active_tab().kind, TabKind::NewTab);
}

#[test]
fn tab_bar_collapses_titles_to_icon_only_when_many_tabs_are_open() {
    let mut h = Harness::boot(scenes::signed_in);
    // Open 13 tabs on a 1180px window -> layout switches to icon-only mode.
    for i in 1..=13 {
        h.rt.update(move |s, _| {
            s.tabs.open_chat(&format!("c{i}"));
        });
    }
    h.frames(3);
    let layout = compute_tab_layout(1180.0, h.rt.state.tabs.len());
    assert!(layout.icon_only, "13 tabs at 1180px should collapse to icon-only");
    let first_id = h.rt.state.tabs.tabs[0].id;
    assert!(h.has(&format!("tab-{first_id}")));
    assert!(!h.has(&format!("tab-title-{first_id}")), "tab titles hide cleanly in icon-only mode");
}

#[test]
fn active_tab_toolbar_has_icon_buttons_and_opens_every_popover() {
    let mut h = Harness::boot(|s| {
        scenes::open_chat(s, false);
        s.outposts = crate::hub::loaded(scenes::outposts());
        s.outpost.snap = Some(scenes::outpost_snapshot(pim_outpost::LinkState::Online, false, true, true, false));
    });
    h.frames(3);

    // All 7 icon buttons + far-right User Avatar exist.
    for key in ["tb-outposts", "tb-search", "tb-terminal", "tb-context", "tb-info", "tb-minimap", "tb-customize", "tb-user-avatar"] {
        assert!(h.has(key), "toolbar missing {key}");
    }

    // 1. Outposts / Connected Apps popover shows local outpost controls, TCC shortcut, remote outposts, MCPs.
    h.click("tb-outposts");
    assert!(h.has("popover-outposts") && h.has("pop-outpost-pause") && h.has("pop-tcc-Screen"));

    // 2. Terminal popover shows quick shell/coding drawer.
    h.click("tb-terminal");
    assert!(h.has("popover-terminal") && h.has("pop-open-coding") && h.has("pop-new-coding"));

    // 3. Context Ring popover shows token stats & Compact now action.
    h.click("tb-context");
    assert!(h.has("popover-context") && h.has("pop-context-compact"));
    assert!(h.rt.accessibility_json().to_string().contains("42.0k / 200.0k tokens (21%)"));

    // 4. Session Info popover shows Session ID, Copy ID, model, cost, tags, and Detach.
    h.click("tb-info");
    assert!(h.has("popover-session-info") && h.has("pop-copy-session-id") && h.has("pop-detach-tab"));
    h.click("pop-copy-session-id");
    assert_eq!(h.rt.state.notice.as_deref(), Some("Copied"));

    // 5. Session Minimap popover lists conversation nodes.
    h.click("tb-minimap");
    assert!(h.has("popover-minimap") && h.has("minimap-node-4"));

    // 6. Customize popover opens.
    h.click("tb-customize");
    assert!(h.has("popover-customize") && h.has("cust-light") && h.has("cust-dark"));

    // 7. User Avatar opens utility/navigation menu.
    h.click("tb-user-avatar");
    assert!(h.has("popover-user-menu") && h.has("menu-agents") && h.has("menu-approvals") && h.has("menu-signout"));

    // 8. Search icon opens Command Palette.
    h.click("tb-search");
    assert!(h.has("palette-input") && h.rt.state.palette.is_some());
    h.press(Key::Escape);
    assert!(h.rt.state.palette.is_none());
}

#[test]
fn customize_persists_global_and_per_agent_overrides_and_custom_wallpaper() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    // Active chat c1 is with Ada (ag1). Open Customize and set Global to Emerald + Serif + Large + Sequoia Dawn.
    h.click("tb-customize");
    h.click("cust-accent-emerald");
    h.click("cust-font-serif");
    h.click("cust-size-large");
    h.click("cust-wp-sequoia-dawn");
    assert_eq!(h.rt.state.prefs.accent, AccentColor::Emerald);
    assert_eq!(h.rt.state.prefs.font, FontChoice::Serif);
    assert_eq!(h.rt.state.prefs.font_size, FontSizeChoice::Large);
    assert_eq!(h.rt.state.prefs.wallpaper, Wallpaper::SequoiaDawn);

    // Switch Customize scope to This Agent (Ada) and override Appearance -> Warm Dark + Accent -> Plum.
    h.click("cust-scope-agent");
    h.click("cust-dark");
    h.click("cust-accent-plum");
    assert_eq!(h.rt.state.prefs.appearance, Appearance::Light, "Global stays Apple Daylight");
    assert_eq!(h.rt.state.resolved_theme().appearance, Appearance::Dark, "Ada's tab resolves to Warm Dark");
    assert_eq!(h.rt.state.resolved_theme().accent, AccentColor::Plum);

    // Switch to New Tab: global Apple Daylight + Emerald applies.
    h.chord('t');
    assert_eq!(h.rt.state.resolved_theme().appearance, Appearance::Light);
    assert_eq!(h.rt.state.resolved_theme().accent, AccentColor::Emerald);

    // Set a custom local wallpaper image path from New Tab Customize corner circle and confirm persistence.
    h.click("new-tab-customize");
    h.click("cust-wallpaper-path");
    h.type_text("/tmp/my-sequoia.png");
    h.click("cust-wallpaper-apply");
    let reloaded = crate::prefs::Prefs::load(h.dir.path());
    assert_eq!(reloaded.wallpaper, Wallpaper::CustomImage("/tmp/my-sequoia.png".into()));
    assert_eq!(reloaded.resolve_theme(Some("ag1")).appearance, Appearance::Dark);
    assert_eq!(reloaded.resolve_theme(Some("ag1")).accent, AccentColor::Plum);
    assert_eq!(reloaded.resolve_theme(Some("ag2")).accent, AccentColor::Emerald);
}

#[test]
fn reply_mode_is_50_50_split_creates_inline_forks_and_compaction_nodes_in_minimap() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    // Message 4 has a child message 5, so replying to message 4 creates a fork branch!
    assert!(!h.has("reply-split") && !h.has("composer"), "no persistent composer by default");
    assert!(h.has("cost-msg-4") && h.rt.accessibility_json().to_string().contains("$0.03"));

    // Click Reply under message 4 -> balanced 50/50 split opens targeting Turn 1.
    h.click("reply-msg-4");
    assert!(h.has("reply-split") && h.has("reply-left-pane") && h.has("reply-right-pane") && h.has("composer"));
    let left_rect = h.rt.elements().into_iter().find(|e| e.key.as_deref() == Some("reply-left-pane")).unwrap().rect;
    let right_rect = h.rt.elements().into_iter().find(|e| e.key.as_deref() == Some("reply-right-pane")).unwrap().rect;
    assert!((left_rect[2] - right_rect[2]).abs() <= 2.0, "50/50 balanced split: left={left_rect:?} right={right_rect:?}");
    assert!(h.rt.accessibility_json().to_string().contains("Replying to Ada · Turn 1"));

    // Attach a workspace file in Reply Mode.
    h.click("reply-attach");
    h.click("reply-attach-input");
    h.type_text("/workspace/notes.md");
    h.click("reply-attach-add");
    assert!(h.has("reply-attachment-0"));

    // Send reply -> creates a new sibling fork under message 4 and returns to full-width reading view.
    h.click("composer");
    h.type_text("Try Porto instead");
    h.press(Key::Enter);
    h.frames(3);
    assert!(!h.has("reply-split") && h.rt.state.reply_mode.is_none());

    let tree = h.rt.state.active_tree().unwrap();
    assert_eq!(tree.branch_count(), 1, "replying to an earlier turn created a fork");
    let active_leaf = tree.active_path().last().unwrap().id.clone();
    assert!(active_leaf.starts_with("fork-user:"));
    // Only the active fork is centered; message 5 peeks dimmed at the side margin!
    assert!(h.has(&format!("fork-bar-{active_leaf}")) && h.has("fork-peek-5"));

    // Clicking the dimmed sibling switches message 5 back into center focus.
    h.click("fork-peek-5");
    assert_eq!(h.rt.state.active_tree().unwrap().active_path().last().unwrap().id, "5");
    assert!(h.has(&format!("fork-peek-{active_leaf}")));

    // Pressing Right arrow switches back to the forked branch.
    h.press(Key::Right);
    assert_eq!(h.rt.state.active_tree().unwrap().active_path().last().unwrap().id, active_leaf);

    // Clicking Compact under message 4 creates a first-class Compaction node in the tree & Session Minimap.
    h.click("compact-msg-4");
    h.until_sent("compact endpoint", "POST", "/api/sessions/c1/compact", 1);
    h.frames(2);
    let compact_id =
        h.rt.state
            .active_tree()
            .unwrap()
            .active_path()
            .into_iter()
            .find(|n| matches!(n.kind, NodeKind::Compaction { .. }))
            .map(|n| n.id.clone())
            .expect("compaction node on active path");
    assert!(h.has(&format!("compaction-{compact_id}")));

    // Open Session Minimap and click node "5" to switch directly to the uncompacted branch.
    h.click("tb-minimap");
    assert!(h.has(&format!("minimap-node-{compact_id}")) && h.has("minimap-node-5"));
    h.click("minimap-node-5");
    assert!(h.rt.state.popover.is_none());
    assert_eq!(h.rt.state.active_tree().unwrap().active_path().last().unwrap().id, "5");
}

#[test]
fn full_bleed_open_canvas_shows_draggable_clamped_minimizable_pip_chat() {
    let mut h = Harness::boot(scenes::canvas_openui);
    h.frames(3);
    assert!(h.has("canvas") && h.has("canvas-openui"), "OpenUI app renders full-bleed");
    assert!(h.has("pip-chat") && h.has("pip-grabber") && h.has("pip-minimize") && h.has("pip-input"));

    // Canvas occupies full width (1180px).
    let canvas_rect = h.rt.elements().into_iter().find(|e| e.key.as_deref() == Some("canvas")).unwrap().rect;
    assert!((canvas_rect[2] - 1180.0).abs() < 2.0, "canvas fills 100% width: {canvas_rect:?}");

    // Drag PiP grabber far up-left and verify it moves and clamps strictly inside viewport margins.
    let (gx, gy) = h.rt.find("pip-grabber").unwrap();
    h.rt.pointer_down(gx, gy);
    h.rt.pointer_move(gx - 2000.0, gy - 2000.0);
    h.rt.pointer_up(gx - 2000.0, gy - 2000.0);
    h.frames(3);
    assert_eq!(h.rt.state.pip.resolved_pos((1180.0, 1000.0)), (PIP_MARGIN, PIP_TOP_INSET));

    // Minimize and expand PiP.
    h.click("pip-minimize");
    assert!(h.rt.state.pip.minimized && !h.has("pip-input"));
    h.click("pip-minimize");
    assert!(!h.rt.state.pip.minimized && h.has("pip-input"));

    // Quick input inside PiP sends a message to the chat.
    h.click("pip-input");
    h.type_text("From PiP");
    h.press(Key::Enter);
    h.until_sent("pip message", "POST", "/api/sessions/c1/messages", 1);
    assert_eq!(h.fake.sent("POST", "/api/sessions/c1/messages")[0]["text"], "From PiP");

    // Closing Canvas returns to the full-width chat transcript.
    h.click("canvas-close");
    assert!(!h.has("pip-chat") && h.has("transcript"));
}

#[test]
fn tab_bar_reserves_leading_safe_area_and_trailing_window_drag_spacer() {
    let mut h = Harness::boot(scenes::signed_in);
    h.frames(3);
    let leading = h.rt.elements().into_iter().find(|e| e.key.as_deref() == Some("tab-bar-leading-spacer")).expect("leading safe-area spacer");
    let first_tab_id = h.rt.state.tabs.tabs[0].id;
    let first_tab = h.rt.elements().into_iter().find(|e| e.key.as_deref() == Some(&format!("tab-{first_tab_id}"))).expect("first tab");
    let drag_spacer = h.rt.elements().into_iter().find(|e| e.key.as_deref() == Some("tab-bar-drag-spacer")).expect("trailing drag spacer");

    let expected_inset = crate::tabs::platform_tab_bar_leading_inset();
    assert!((leading.rect[2] - expected_inset).abs() < 0.5, "leading spacer width should match platform inset: {leading:?}");
    assert!(first_tab.rect[0] >= expected_inset - 0.5, "first tab x={} must clear leading inset {expected_inset}", first_tab.rect[0]);
    assert!(drag_spacer.rect[2] >= 10.0, "trailing drag area stays wide enough to grab: {drag_spacer:?}");
}

#[test]
fn agent_icons_fetch_asynchronously_with_auth_for_pim_and_without_token_for_external_urls() {
    let mut png_bytes = std::io::Cursor::new(Vec::new());
    image::RgbaImage::from_pixel(16, 16, image::Rgba([0, 122, 255, 255])).write_to(&mut png_bytes, image::ImageFormat::Png).unwrap();
    let png = png_bytes.into_inner();

    let fake = Fake::new();
    fake.answer(
        "GET",
        "/api/agents",
        200,
        json!({
            "agents": [
                { "id": "ag1", "name": "Ada", "role": "Researcher", "default": true, "color": "teal", "icon": 42, "symbol": "🦊" },
                { "id": "ag2", "name": "Bo", "role": "Analyst", "default": false, "color": "orange", "icon": "https://cdn.example.com/bo.png" },
                { "id": "ag3", "name": "Cy", "role": "Writer", "default": false, "color": "violet", "icon": null, "symbol": "✨" }
            ]
        }),
    );
    fake.answer_bytes("/api/agents/ag1/icon", png.clone());
    fake.answer_bytes("https://cdn.example.com/bo.png", png);

    let mut h = Harness::boot_with(fake, Arc::new(MemoryStore::new()), scenes::signed_in, true);
    h.rt.update(|s, _| s.refresh_agents_and_models());

    // `GET /api/agents` triggers async agent icon fetches without blocking the UI thread.
    h.until("ag1 & ag2 icons decoded", |s| {
        let Some(k1) = s.agents.first().and_then(crate::images::agent_icon_cache_key) else { return false };
        let Some(k2) = s.agents.get(1).and_then(crate::images::agent_icon_cache_key) else { return false };
        matches!(s.images.get(&k1), Some(crate::images::Slot::Ready { .. })) && matches!(s.images.get(&k2), Some(crate::images::Slot::Ready { .. }))
    });

    // Verify Pim server icon request carried Bearer auth and external URL request did NOT leak the Bearer token.
    let log = h.fake.log.lock().unwrap();
    let pim_req = log.iter().find(|r| r.url.contains("/api/agents/ag1/icon?v=42")).expect("fetched Pim agent icon");
    assert_eq!(pim_req.header("authorization"), Some(format!("Bearer {TOKEN}").as_str()));
    let ext_req = log.iter().find(|r| r.url == "https://cdn.example.com/bo.png").expect("fetched external agent icon");
    assert_eq!(ext_req.header("authorization"), None, "must never send Pim Bearer token to external hosts");
    drop(log);

    // Fallback chain resolves: ag1 -> decoded image, ag2 -> decoded image, ag3 -> emoji.
    assert!(matches!(
        crate::widgets::resolve_agent_avatar(&h.rt.state.images, Some(&h.rt.state.agents[0]), "Pim"),
        crate::widgets::AgentAvatarKind::Image { .. }
    ));
    assert!(matches!(
        crate::widgets::resolve_agent_avatar(&h.rt.state.images, Some(&h.rt.state.agents[1]), "Pim"),
        crate::widgets::AgentAvatarKind::Image { .. }
    ));
    assert_eq!(
        crate::widgets::resolve_agent_avatar(&h.rt.state.images, Some(&h.rt.state.agents[2]), "Pim"),
        crate::widgets::AgentAvatarKind::Emoji("✨".into())
    );
}
