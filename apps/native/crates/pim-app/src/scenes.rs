//! Named states for headless snapshots (`pim --snap out.png --scene chat`) and for the tests that drive the real view.
//! They hold made-up chats, so nothing here touches a server.

use std::sync::Arc;

use pim_client::live::LiveStatus;
use pim_client::model::*;
use pim_client::view::{ChatView, SidebarState};
use serde_json::json;

use crate::mcp::{McpConfirm, McpView};
use crate::state::{FileKind2, Loadable, OpenFile, Phase, Pim, Popover};
use crate::tabs::{PageKind, TabStrip};
use crate::theme::Appearance;
use crate::tree::ConversationTree;

pub const NOW: i64 = 1_797_700_000_000;

fn minutes(n: i64) -> i64 {
    NOW - n * 60_000
}

pub fn sidebar() -> SidebarState {
    SidebarState::from_page(&serde_json::from_value(sidebar_json()).unwrap())
}

/// The sidebar snapshot as Pim sends it.
pub fn sidebar_json() -> serde_json::Value {
    let agent = |id: &str, name: &str| json!({ "id": id, "name": name });
    json!({
        "sessions": [
            { "chatId": "c1", "title": "Plan the Lisbon trip", "busy": true, "unread": false, "updatedAt": minutes(1),
              "summary": { "agent": agent("ag1", "Ada"), "done": false, "createdAt": minutes(60), "thinkingLevel": "high", "tags": ["work"], "contextTokens": 42000 } },
            { "chatId": "c2", "title": "Quarterly numbers", "busy": false, "unread": true, "updatedAt": minutes(14),
              "summary": { "agent": agent("ag2", "Bo"), "done": false, "createdAt": minutes(300), "tags": ["ideas"] } },
            { "chatId": "c3", "title": "Fix the login redirect loop", "busy": false, "unread": false, "updatedAt": minutes(180),
              "summary": { "agent": agent("ag1", "Ada"), "done": false, "createdAt": minutes(400), "tags": ["work", "ideas"] } },
            { "chatId": "c4", "title": null, "busy": false, "unread": false, "updatedAt": minutes(2880),
              "summary": { "agent": agent("ag3", "Cy"), "done": false, "createdAt": minutes(3000) } },
            { "chatId": "c5", "title": "Wedding playlist", "busy": false, "unread": false, "updatedAt": minutes(10080),
              "summary": { "agent": agent("ag2", "Bo"), "done": true, "createdAt": minutes(11000) } }
        ],
        "coding": [], "nextAfter": null, "liveCursor": "p:1:1"
    })
}

pub fn agents() -> Vec<Agent> {
    serde_json::from_value(json!([
        { "id": "ag1", "name": "Ada", "role": "Researcher", "default": true, "color": "teal", "model": null },
        { "id": "ag2", "name": "Bo", "role": "Analyst", "default": false, "color": "orange", "model": null },
        { "id": "ag3", "name": "Cy", "role": "Writer", "default": false, "color": "violet", "model": null }
    ]))
    .unwrap()
}

pub fn models() -> Vec<ModelInfo> {
    serde_json::from_value(json!([
        { "provider": "own:gateway", "id": "claude-sonnet-5-5", "name": "Claude Sonnet 5.5", "images": true, "thinkingLevels": ["off", "low", "medium", "high"] },
        { "provider": "own:gateway", "id": "small", "name": "Small", "images": false }
    ]))
    .unwrap()
}

fn message(id: &str, role: &str, parts: serde_json::Value, at: i64) -> serde_json::Value {
    json!({ "id": id, "role": role, "parts": parts, "timestamp": at })
}

pub const FORM: &str = r#"root = Stack([header, name, plan, go])
header = Title("Where should I start?")
name = TextInput("name", "Traveller", null, null, false, "Your name")
plan = Select("style", "Style", ["Relaxed", "Packed"])
go = Button("Plan it", Action([@ToAssistant("Plan my trip")]))"#;

/// A chat with reasoning steps, a Markdown reply, a ```ui block, per-message cost, and optional streaming answer.
pub fn chat(streaming: bool) -> ChatView {
    ChatView::from_page("c1", &serde_json::from_value(chat_json(streaming)).unwrap(), streaming)
}

/// The chat's snapshot page as Pim sends it.
pub fn chat_json(streaming: bool) -> serde_json::Value {
    let reply = format!(
        "Here is a **three day** plan for Lisbon:\n\n1. Alfama and the castle\n2. Belém and the pastéis\n3. A day trip to Sintra\n\nTell me how you like to travel:\n\n```ui\n{FORM}\n```\n\nI can also `book` things later."
    );
    let mut reply_msg = message("4", "assistant", json!([{ "type": "text", "text": reply }]), minutes(4));
    reply_msg["cost"] = json!(0.03);
    let mut messages = vec![
        message("1", "user", json!([{ "type": "text", "text": "Can you plan three days in Lisbon for me?" }]), minutes(5)),
        message(
            "2",
            "assistant",
            json!([{ "type": "thinking", "text": "**Checking what is open in March**\nlooking" }, { "type": "tool-call", "id": "t1", "name": "web_search", "arguments": { "query": "Lisbon attractions March" } }]),
            minutes(5) + 2_000,
        ),
        message(
            "3",
            "tool",
            json!([{ "type": "tool-result", "id": "t1", "name": "web_search", "content": [{ "type": "text", "text": "ok" }], "error": false }]),
            minutes(5) + 9_000,
        ),
        reply_msg,
        message("5", "user", json!([{ "type": "text", "text": "Great, keep it relaxed." }]), minutes(2)),
    ];
    if streaming {
        messages.push(message("6", "assistant", json!([{ "type": "tool-call", "id": "t2", "name": "shell", "arguments": { "command": "date" } }]), minutes(1)));
        let mut writing =
            message("7", "assistant", json!([{ "type": "text", "text": "Relaxed it is. Day one starts slowly with coffee in Alfama" }]), minutes(1));
        writing["partial"] = json!(true);
        messages.push(writing);
    }
    json!({ "messages": messages, "queue": [], "nextBefore": null, "liveCursor": "c:1:9" })
}

/// A signed-in window landing on the Safari-inspired New Tab page.
pub fn signed_in(s: &mut Pim) {
    s.phase = Phase::Ready;
    s.status = LiveStatus::Live;
    s.socket_up = true;
    s.sidebar = Arc::new(sidebar());
    s.agents = agents();
    s.models = models();
    s.default_model = s.models.first().cloned();
    s.account = Some(Account { username: Some("ada".into()), owner_id: Some("o_1".into()), role: Some("admin".into()) });
    s.prefs.server = Some("https://pim.example.com".into());
    s.tabs = TabStrip::new();
    s.now_ms = Some(NOW);
}

pub fn open_chat(s: &mut Pim, streaming: bool) {
    signed_in(s);
    s.tabs.open_chat("c1");
    let view = chat(streaming);
    let mut tree = ConversationTree::new("c1");
    tree.sync_from_chat(&view);
    s.trees.insert("c1".into(), tree);
    s.chat = Some(Arc::new(view));
    s.session_context = Some(SessionContext {
        tokens: 42_000,
        window: 200_000,
        compact_at: Some(180_000),
        keep_recent: Some(20_000),
        model: "claude-sonnet-5-5".into(),
        provider: "own:gateway".into(),
        input_price_per_m: Some(3.0),
        last_call_at: None,
    });
    s.context_of = Some(("c1".into(), Some(42_000)));
    s.session_cost = Some(SessionCost { total: 0.03, cache_hit_ratio: Some(0.64), models: vec![], coding: vec![] });
    s.sync_ui_blocks();
}

/// A reply with a Markdown picture from the workspace, drawn from pixels made here instead of a fetch.
pub fn chat_images(s: &mut Pim) {
    open_chat(s, false);
    let (w, h) = (640u32, 360u32);
    let mut rgba = Vec::with_capacity((w * h * 4) as usize);
    for y in 0..h {
        for x in 0..w {
            rgba.extend_from_slice(&[(40 + x * 180 / w) as u8, (110 + y * 90 / h) as u8, 220, 255]);
        }
    }
    s.images.insert_rgba("/workspace/images/pim-final-daylight-chat.png".into(), w, h, rgba);
    let text = "Here is the final daylight chat:\n\n![Pim final daylight chat](/workspace/images/pim-final-daylight-chat.png)\n\nAnd one that could not be loaded:\n\n![A missing capture](/workspace/.pim/captures/missing.png)";
    let page: ChatPage = serde_json::from_value(json!({ "messages": [
        message("1", "user", json!([{ "type": "text", "text": "Show me the final screenshot" }]), minutes(5)),
        message("2", "assistant", json!([{ "type": "text", "text": text }]), minutes(4)),
    ], "liveCursor": "c:1:1" }))
    .unwrap();
    let view = ChatView::from_page("c1", &page, false);
    let mut tree = ConversationTree::new("c1");
    tree.sync_from_chat(&view);
    s.trees.insert("c1".into(), tree);
    s.chat = Some(Arc::new(view));
    s.images.insert_slot("/workspace/.pim/captures/missing.png".into(), crate::images::Slot::Failed);
}

pub fn forked_chat(s: &mut Pim) {
    open_chat(s, false);
    if let Some(tree) = s.trees.get_mut("c1") {
        let fork_u = tree.add_reply_fork(Some("4"), "What if we focus on Sintra palaces and coastal trains?".into(), minutes(1));
        tree.add_assistant_fork(
            Some(&fork_u),
            "We can dedicate Day 2 to Pena Palace, Quinta da Regaleira, and the evening train along the Cascais coast.".into(),
            Some(0.02),
            false,
            minutes(1) + 5_000,
        );
    }
}

pub fn files() -> Vec<FileEntry> {
    serde_json::from_value(json!([
        { "name": "docs", "path": "/workspace/docs", "type": "directory", "size": 0, "updatedAt": "2026-12-18T10:00:00Z" },
        { "name": "trip.openui", "path": "/workspace/trip.openui", "type": "file", "size": 412, "updatedAt": "2026-12-18T10:00:00Z" },
        { "name": "notes.md", "path": "/workspace/notes.md", "type": "file", "size": 1830, "updatedAt": "2026-12-18T09:00:00Z" },
        { "name": "budget.csv", "path": "/workspace/budget.csv", "type": "file", "size": 20480, "updatedAt": "2026-12-17T09:00:00Z" }
    ]))
    .unwrap()
}

pub const NOTES: &str = "# Lisbon notes\n\nThings to **book** before the trip:\n\n- [ ] Flights\n- Hotel in Alfama\n- Tickets for the castle\n\n> Pastéis de Belém open at 8.\n\nSee [the guide](https://example.com/lisbon) for more.";

pub fn canvas_notes(s: &mut Pim) {
    open_chat(s, false);
    s.tabs.active_tab_mut().canvas_open = true;
    s.canvas.entries = Loadable { data: Some(files()), loading: false, error: None };
    s.canvas.file = Some(OpenFile {
        path: "/workspace/notes.md".into(),
        kind: FileKind2::Markdown,
        edit: rune::TextEdit::new(NOTES),
        saved: NOTES.into(),
        sha256: None,
        loading: false,
        saving: false,
        editing: false,
        error: None,
        web_url: None,
        title: None,
        reload_seq: 0,
    });
}

pub fn canvas_openui(s: &mut Pim) {
    open_chat(s, false);
    s.tabs.active_tab_mut().canvas_open = true;
    s.canvas.entries = Loadable { data: Some(files()), loading: false, error: None };
    let file = OpenFile {
        path: "/workspace/trip.openui".into(),
        kind: FileKind2::OpenUi,
        edit: rune::TextEdit::new(FORM),
        saved: FORM.into(),
        sha256: None,
        loading: false,
        saving: false,
        editing: false,
        error: None,
        web_url: None,
        title: None,
        reload_seq: 0,
    };
    let key = file.key();
    s.canvas.file = Some(file);
    s.ui.feed(&key, FORM, true);
    s.ui.focus(&key);
}

pub fn outposts() -> Vec<Outpost> {
    serde_json::from_value(json!([
        { "id": "op1", "name": "Mac mini", "protocol": 2, "machine": "mini.local", "lastSeenAt": minutes(0), "createdAt": minutes(5000), "online": true, "incarnation": "i1", "info": null },
        { "id": "op2", "name": "Old laptop", "protocol": 1, "machine": null, "lastSeenAt": minutes(2000), "createdAt": minutes(9000), "online": false, "incarnation": null, "info": null }
    ]))
    .unwrap()
}

pub fn outpost_snapshot(link: pim_outpost::LinkState, paused: bool, tasks: bool, gated: bool, screen_recording: bool) -> pim_outpost::Snapshot {
    use pim_outpost::control::{Availability, Entry, Status, TaskInfo};
    use pim_outpost::journal::{Receipt, ReceiptState};
    use pim_outpost::logs::LogLine;
    use pim_outpost::outpost::{CapabilityRow, PairedInfo};
    let entry = |status, reason: Option<&str>| Entry { status, reason: reason.map(str::to_string) };
    let on = if matches!(link, pim_outpost::LinkState::Online) { Status::Enabled } else { Status::Supported };
    let row = |name, label, entry| CapabilityRow { name, label, entry };
    pim_outpost::Snapshot {
        generation: 1,
        platform: if gated { "macos" } else { "linux" },
        paired: Some(PairedInfo { outpost_id: "op_me".into(), name: "Ada's MacBook".into(), server: "https://pim.example.com".into() }),
        credential_error: None,
        link,
        paused,
        availability: if paused { Availability::Paused } else { Availability::Online },
        epoch: 3,
        capabilities: vec![
            row("files", "Files", if paused { entry(Status::TemporarilyUnavailable, Some("Outpost access is paused locally")) } else { entry(on, None) }),
            row(
                "exec",
                "Shell commands",
                if paused { entry(Status::TemporarilyUnavailable, Some("Outpost access is paused locally")) } else { entry(on, None) },
            ),
            row("browser", "Browser", entry(on, Some("Agent-owned Chrome profile (Safari is desktop-control only)"))),
            row(
                "desktop",
                "Desktop",
                if gated && !screen_recording {
                    entry(Status::PermissionBlocked, Some("Screen Recording permission required in System Settings"))
                } else if gated {
                    entry(on, None)
                } else {
                    entry(Status::Unsupported, Some("This operating system has no desktop this Outpost can see or drive"))
                },
            ),
            row("coding", "Coding workspaces", entry(on, None)),
            row("triggers", "Triggers", entry(on, None)),
        ],
        tasks: if tasks {
            vec![TaskInfo {
                id: "task-1".into(),
                capability: pim_outpost::Capability::Exec,
                description: "shell: cargo test --workspace".into(),
                agent: Some("claude".into()),
                pgid: Some(4242),
                started_at_ms: NOW as u64 - 30_000,
            }]
        } else {
            vec![]
        },
        receipts: vec![
            Receipt {
                operation_id: "call:1".into(),
                outpost_id: "op_me".into(),
                capability: "exec".into(),
                summary: "shell: git status".into(),
                state: ReceiptState::Completed,
                timestamp_ms: NOW as u64 - 120_000,
                outcome: Some("Completed".into()),
            },
            Receipt {
                operation_id: "call:2".into(),
                outpost_id: "op_me".into(),
                capability: "exec".into(),
                summary: "shell: sleep 600".into(),
                state: ReceiptState::Interrupted,
                timestamp_ms: NOW as u64 - 900_000,
                outcome: Some("Stopped by user".into()),
            },
        ],
        logs: vec![
            LogLine { seq: 1, at_ms: NOW as u64 - 300_000, text: "Connecting to https://pim.example.com.".into() },
            LogLine { seq: 2, at_ms: NOW as u64 - 299_000, text: "Connected to Pim.".into() },
            LogLine { seq: 3, at_ms: NOW as u64 - 30_000, text: "Running: shell: cargo test --workspace".into() },
        ],
        permissions: pim_outpost::PermissionState { screen_recording, accessibility: false, automation: true },
        gated,
        root: "/Users/ada/pim".into(),
        browser: Some("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into()),
        last_error: None,
    }
}

pub fn threads() -> Vec<CodingThread> {
    serde_json::from_value(json!([
        { "id": "t1", "repo": "https://github.com/ajac-zero/pim.git", "branch": "pim/fix-login", "task": "Fix the login redirect loop", "state": "running", "harness": "amp", "unread": true, "chat": "c3", "spentUsd": 0.42, "createdAt": 1, "updatedAt": 2 },
        { "id": "t2", "repo": "https://github.com/ajac-zero/site.git", "branch": "", "task": "Update the pricing page", "state": "done", "harness": "claude", "unread": false, "createdAt": 1, "updatedAt": 2 }
    ]))
    .unwrap()
}

pub fn approvals() -> Vec<Approval> {
    serde_json::from_value(json!([
        { "id": "a1", "session": "c1", "action": "http_request", "tool": "http_request", "summary": "http_request — method: GET, url: https://flights.example.com/search?to=LIS", "status": "pending", "createdAt": minutes(1) },
        { "id": "a2", "session": "c2", "action": "send_email", "tool": null, "summary": "send_email — to: bo@example.com", "status": "pending", "createdAt": minutes(2) }
    ]))
    .unwrap()
}

pub fn notifications() -> Vec<Notification> {
    serde_json::from_value(json!([
        { "id": "n1", "kind": "mention", "session": "c2", "title": "Bo mentioned you", "body": "The quarterly numbers are ready for review.", "createdAt": minutes(14), "readAt": null },
        { "id": "n2", "kind": "scheduled", "session": null, "title": "Morning brief", "body": "Three things need your attention today.", "createdAt": minutes(300), "readAt": null },
        { "id": "n3", "kind": "general", "session": null, "title": "Welcome to Pim", "body": "Ask an agent anything.", "createdAt": minutes(9000), "readAt": minutes(8000) }
    ]))
    .unwrap()
}

pub fn triggers() -> Vec<Trigger> {
    serde_json::from_value(json!([
        { "id": "t1", "revision": 7, "lifecycle": "enabled", "health": "healthy", "label": "Morning brief", "instruction": "Summarise my day", "source": { "kind": "time", "schedule": "cron", "expression": "0 9 * * *" },
          "schedule": { "nextFiringAt": NOW + 3 * 3_600_000, "nextCheckAt": null } },
        { "id": "t2", "revision": 2, "lifecycle": "paused", "health": "unknown", "label": "Inbox watch", "instruction": "Tell me about new mail", "source": { "kind": "connector_event", "connectorId": "gmail", "event": "new mail" }, "schedule": null },
        { "id": "t3", "revision": 1, "lifecycle": "enabled", "health": "waiting_computer", "label": "Watch the downloads folder", "instruction": "File what arrives", "source": { "kind": "file", "path": "/workspace/in" }, "schedule": null }
    ]))
    .unwrap()
}

pub fn memories() -> Vec<MemoryEntry> {
    serde_json::from_value(json!([
        { "id": 4, "date": "2026-12-01", "text": "Drinks black tea, no sugar.", "scope": "private" },
        { "id": 5, "date": "2026-12-02", "text": "Prefers window seats on flights and travels light.", "scope": "trips" }
    ]))
    .unwrap()
}

pub fn vault() -> pim_client::vault::VaultSummary {
    let window = |id: &str, label: &str, left: i64| json!({ "id": id, "label": label, "usedPercent": 100 - left, "remainingPercent": left, "resetsAt": "2030-01-01T00:00:00Z" });
    let status = |harness: &str, connected: bool| json!({ "harness": harness, "connected": connected });
    serde_json::from_value(json!({ "harnesses": [
        status("claude-code", true),
        { "harness": "codex", "connected": true, "quota": { "harness": "codex", "plan": "plus", "buckets": [window("5h", "5h", 72), window("weekly", "Weekly", 18)], "resetCredits": [{ "title": "Reset" }] } },
        { "harness": "antigravity", "connected": true, "quota": { "harness": "antigravity", "buckets": [window("g", "Gemini · Weekly", 6)] } },
        status("muse", false), status("mistral-vibe", false), status("amp", false)
    ] }))
    .expect("the scene's vault")
}

pub fn coding_thread(s: &mut Pim) {
    use crate::hub::loaded;
    signed_in(s);
    s.tabs.open_page(PageKind::Coding);
    s.coding = loaded(threads());
    s.coding_ui.selected = Some("t1".into());
    s.coding_ui.detail = loaded(
        serde_json::from_value(json!({ "id": "t1", "task": "Fix the login redirect loop", "state": "running", "repo": { "url": "https://github.com/ajac-zero/pim.git", "ref": "main", "branch": "pim/fix-login" },
            "harness": "amp", "spentUsd": 0.42, "budgetUsd": 5.0, "pullRequest": { "url": "https://github.com/ajac-zero/pim/pull/12", "number": 12 } }))
        .unwrap(),
    );
    s.coding_ui.diff = loaded(CodingDiff {
        diff: "diff --git a/src/auth.ts b/src/auth.ts\n@@ -1,2 +1,3 @@\n-old\n+new\n+newer\ndiff --git a/README.md b/README.md\n@@ -1 +1 @@\n-a\n+b\n".into(),
        truncated: false,
    });
    s.coding_ui.checks = loaded(serde_json::from_value(json!([{ "command": "pnpm test", "exitCode": 0 }, { "command": "pnpm lint", "exitCode": 1 }])).unwrap());
    s.coding_ui.transcript = loaded(
        serde_json::from_value(json!([
            { "id": "1", "role": "user", "parts": [{ "type": "text", "text": "Fix the redirect loop after sign-in." }], "timestamp": 1 },
            { "id": "2", "role": "assistant", "parts": [{ "type": "text", "text": "The loop comes from the **session middleware**: it redirects before the cookie is set." }], "timestamp": 2 }
        ]))
        .unwrap(),
    );
}

pub fn dark(s: &mut Pim) {
    s.prefs.appearance = Appearance::Dark;
}

/// A phone's screen, for `--size 390x844`: a status bar above, the navigation bar below, and `keyboard` points of
/// soft keyboard over the bottom.
fn phone(s: &mut Pim, keyboard: f32) {
    s.mobile = true;
    s.preview_insets = Some(([32.0, 0.0, 24.0, 0.0], keyboard));
}

type Scene = (&'static str, fn(&mut Pim));

pub const SCENES: &[Scene] = &[
    ("new-tab", signed_in),
    ("new-tab-dark", |s| {
        signed_in(s);
        dark(s);
    }),
    ("chat", |s| open_chat(s, false)),
    ("chat-dark", |s| {
        open_chat(s, false);
        dark(s);
    }),
    ("reply-mode", |s| {
        open_chat(s, false);
        s.enter_reply_mode(Some("4".into()), Some(1));
    }),
    ("chat-images", chat_images),
    ("forked-chat", forked_chat),
    ("minimap", |s| {
        forked_chat(s);
        s.popover = Some(Popover::Minimap);
    }),
    ("customize", |s| {
        open_chat(s, false);
        s.popover = Some(Popover::Customize);
    }),
    ("outpost-popover", |s| {
        open_chat(s, false);
        s.outposts = Loadable { data: Some(outposts()), loading: false, error: None };
        s.outpost.snap = Some(outpost_snapshot(pim_outpost::LinkState::Online, false, true, true, true));
        s.popover = Some(Popover::Outposts);
    }),
    ("user-menu", |s| {
        open_chat(s, false);
        s.popover = Some(Popover::UserMenu);
    }),
    ("streaming", |s| open_chat(s, true)),
    ("new-chat", |s| {
        signed_in(s);
        s.new_chat(None);
    }),
    ("canvas-notes", canvas_notes),
    ("canvas-openui", canvas_openui),
    ("lightbox", |s| {
        open_chat(s, false);
        let (w, h) = (640u32, 400u32);
        let mut rgba = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let i = ((y * w + x) * 4) as usize;
                let fx = x as f32 / w as f32;
                let fy = y as f32 / h as f32;
                rgba[i] = (32.0 + 180.0 * fx) as u8;
                rgba[i + 1] = (48.0 + 140.0 * (1.0 - fy)) as u8;
                rgba[i + 2] = (92.0 + 150.0 * fy) as u8;
                rgba[i + 3] = 255;
            }
        }
        s.images.insert_rgba("/workspace/renders/preview-render.png".into(), w, h, rgba);
        s.open_lightbox("/workspace/renders/preview-render.png", Some("Preview Render · 3D Asset Study".into()));
    }),
    ("approvals", |s| {
        open_chat(s, false);
        s.approvals = crate::hub::loaded(approvals());
    }),
    ("approvals-page", |s| {
        signed_in(s);
        s.tabs.open_page(PageKind::Approvals);
        s.approvals = crate::hub::loaded(approvals());
    }),
    ("palette", |s| {
        open_chat(s, false);
        s.open_palette();
        s.palette.as_mut().unwrap().input.replace_text("p");
    }),
    ("coding-thread", coding_thread),
    ("agents", |s| {
        signed_in(s);
        s.tabs.open_page(PageKind::Agents);
        s.edit_agent(Some("ag1"));
    }),
    ("triggers", |s| {
        signed_in(s);
        s.tabs.open_page(PageKind::Triggers);
        s.triggers.list = crate::hub::loaded(triggers());
        s.triggers.selected = Some("t1".into());
        s.triggers.runs.insert(
            "t1".into(),
            crate::hub::loaded(serde_json::from_value(json!([{ "id": "r1", "state": "completed", "dueAt": minutes(1000), "chatId": "c3" }, { "id": "r2", "state": "failed", "dueAt": minutes(2440) }])).unwrap()),
        );
    }),
    ("memory", |s| {
        signed_in(s);
        s.tabs.open_page(PageKind::Memory);
        s.memory.summary = crate::hub::loaded(MemorySummary {
            count: 2,
            scopes: vec![
                MemoryScope { key: "private".into(), kind: "private".into(), name: None, count: 1 },
                MemoryScope { key: "trips".into(), kind: "named".into(), name: Some("Trips".into()), count: 1 },
            ],
        });
        s.memory.entries = crate::hub::loaded(memories());
    }),
    ("notifications", |s| {
        signed_in(s);
        s.tabs.open_page(PageKind::Notifications);
        s.notifications = crate::hub::loaded(notifications());
    }),
    ("auth", |s| s.phase = Phase::SignedOut),
    ("auth-dark", |s| {
        s.phase = Phase::SignedOut;
        dark(s);
    }),
    ("files", |s| {
        signed_in(s);
        s.tabs.open_page(PageKind::Files);
        s.canvas.entries = Loadable { data: Some(files()), loading: false, error: None };
    }),
    ("outpost-online", |s| {
        signed_in(s);
        s.tabs.open_page(PageKind::Outpost);
        s.outposts = Loadable { data: Some(outposts()), loading: false, error: None };
        s.outpost.snap = Some(outpost_snapshot(pim_outpost::LinkState::Online, false, true, true, true));
    }),
    ("coding", |s| {
        signed_in(s);
        s.tabs.open_page(PageKind::Coding);
        s.coding = Loadable { data: Some(threads()), loading: false, error: None };
        s.vault = Loadable { data: Some(vault()), loading: false, error: None };
    }),
    ("settings", |s| {
        signed_in(s);
        s.tabs.open_page(PageKind::Settings);
    }),
    ("settings-dark", |s| {
        signed_in(s);
        s.tabs.open_page(PageKind::Settings);
        dark(s);
    }),
    ("offline", |s| {
        open_chat(s, false);
        s.status = LiveStatus::Offline;
        s.socket_up = false;
    }),
    ("tabs", |s| {
        open_chat(s, false);
        s.tabs.open_chat("c2");
        s.tabs.open_page(PageKind::Files);
        s.tabs.open_new_tab();
        s.tabs.select_shortcut(1);
    }),
    ("unread-bell", |s| {
        open_chat(s, false);
        s.popover = Some(Popover::Unread);
    }),
    ("unread-bell-dark", |s| {
        open_chat(s, false);
        dark(s);
        s.popover = Some(Popover::Unread);
    }),
    ("new-tab-agents", |s| {
        signed_in(s);
        s.popover = Some(Popover::NewTabAgent);
    }),
    ("canvas-pip", |s| {
        canvas_openui(s);
        s.canvas_tabs = vec!["/workspace/trip.openui".into(), "/workspace/notes.md".into()];
        s.canvas_active = Some("/workspace/trip.openui".into());
    }),
    ("canvas-pip-dark", |s| {
        canvas_openui(s);
        dark(s);
    }),
    ("canvas-pip-minimized", |s| {
        canvas_openui(s);
        s.pip.minimized = true;
        s.canvas_tabs = vec!["/workspace/trip.openui".into()];
        s.canvas_active = Some("/workspace/trip.openui".into());
    }),
    ("phone-chat", |s| {
        open_chat(s, false);
        phone(s, 0.0);
    }),
    ("phone-drawer", |s| {
        open_chat(s, false);
        phone(s, 0.0);
        s.drawer_open = true;
    }),
    ("phone-keyboard", |s| {
        open_chat(s, false);
        phone(s, 280.0);
        s.composer.replace_text("Can we add a day trip to Sintra?");
        s.composer.focused = true;
    }),
    ("phone-chat-dark", |s| {
        open_chat(s, false);
        phone(s, 0.0);
        dark(s);
    }),
    ("phone-drawer-dark", |s| {
        open_chat(s, false);
        phone(s, 0.0);
        dark(s);
        s.drawer_open = true;
    }),
    ("phone-new-chat", |s| {
        signed_in(s);
        phone(s, 0.0);
        s.new_chat(None);
    }),
    ("phone-settings", |s| {
        signed_in(s);
        phone(s, 0.0);
        s.tabs.open_page(PageKind::Settings);
    }),
    ("mcp", |s| mcp_page(s, McpView::List)),
    ("mcp-failed", |s| mcp_page(s, McpView::Server("m2".into()))),
    ("mcp-add", |s| mcp_page(s, McpView::Add)),
    ("mcp-empty", |s| {
        mcp_page(s, McpView::List);
        s.mcp_servers = crate::hub::loaded(Vec::new());
    }),
    ("mcp-load-failed", |s| {
        mcp_page(s, McpView::List);
        s.mcp_page.directory = Loadable { data: None, loading: false, error: Some("Could not connect to that server.".into()) };
    }),
    ("mcp-reconnect", |s| {
        mcp_page(s, McpView::Server("m2".into()));
        s.mcp_page.confirm = Some(McpConfirm::Reconnect("m2".into()));
    }),
    ("phone-mcp", |s| {
        mcp_page(s, McpView::List);
        phone(s, 0.0);
    }),
    ("phone-mcp-server", |s| {
        mcp_page(s, McpView::Server("m1".into()));
        phone(s, 0.0);
    }),
    ("phone-files", |s| {
        signed_in(s);
        phone(s, 0.0);
        s.tabs.open_page(PageKind::Files);
        s.canvas.entries = Loadable { data: Some(files()), loading: false, error: None };
    }),
];

/// The MCP servers page over made-up connections: one ready, one that failed and one waiting for a sign-in.
fn mcp_page(s: &mut Pim, view: McpView) {
    signed_in(s);
    s.tabs.open_page(PageKind::Mcp);
    let servers = json!([
        { "id": "m1", "app": "pim.apps/linear", "name": "Linear", "url": "https://mcp.linear.app/mcp", "state": "ready", "agents": ["ag1", "ag2"],
          "tools": [{ "name": "list_issues" }, { "name": "delete_issue" }] },
        { "id": "m2", "app": "pim.apps/sentry", "name": "Sentry", "url": "https://mcp.sentry.dev/mcp", "state": "failed", "error": "The server did not answer in time.", "tools": [] },
        { "id": "m3", "app": "pim.apps/notion", "name": "Notion", "url": "https://mcp.notion.com/mcp", "state": "authenticating", "authUrl": "https://mcp.notion.com/authorize", "tools": [] }
    ]);
    let directory = json!([
        { "ref": "pim.apps/linear", "name": "Linear", "description": "Issues, projects and cycles.", "url": "https://mcp.linear.app/mcp" },
        { "ref": "pim.apps/sentry", "name": "Sentry", "description": "Errors and performance of your services.", "url": "https://mcp.sentry.dev/mcp" },
        { "ref": "pim.apps/notion", "name": "Notion", "description": "Pages and databases.", "url": "https://mcp.notion.com/mcp" },
        { "ref": "pim.apps/neon", "name": "Neon", "description": "Postgres projects and branches.", "url": "https://mcp.neon.tech/mcp" },
        { "ref": "custom/wiki", "name": "Team wiki", "description": "", "url": "https://wiki.example.com/mcp" }
    ]);
    let tools = json!([
        { "app": "m1", "tool": "list_issues", "description": "Lists the issues that match a filter.", "readOnly": true },
        { "app": "m1", "tool": "delete_issue", "description": "Deletes one issue.", "destructive": true }
    ]);
    s.mcp_servers = crate::hub::loaded(serde_json::from_value(servers).unwrap());
    s.mcp_page.directory = crate::hub::loaded(serde_json::from_value(directory).unwrap());
    s.mcp_page.tools = crate::hub::loaded(serde_json::from_value(tools).unwrap());
    s.mcp_page.view = view;
}

/// Helper used by tests that want to jump straight to a page tab.
#[cfg(test)]
pub fn open_page(s: &mut Pim, page: PageKind) {
    signed_in(s);
    s.tabs = TabStrip::with_initial(crate::tabs::TabKind::Page(page));
}
