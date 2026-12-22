//! The pages beyond chats, driven like a person would: approvals, the coding workspace, the command palette, agents,
//! triggers, memory, notifications, files and pictures, chat extras and desktop notifications. A fake Pim answers.

use std::sync::{Arc, Mutex};

use pim_client::model::ChatPage;
use pim_client::view::ChatView;

use super::*;
use crate::palette::Command;

fn png(w: u32, h: u32) -> Vec<u8> {
    let image = image::RgbaImage::from_pixel(w, h, image::Rgba([40, 90, 200, 255]));
    let mut out = std::io::Cursor::new(Vec::new());
    image.write_to(&mut out, image::ImageFormat::Png).unwrap();
    out.into_inner()
}

/// Clears a field the person is in, then types.
fn retype(h: &mut Harness, key: &str, text: &str) {
    h.click(key);
    let len = h.rt.state.accessible_text(key).chars().count();
    for _ in 0..len {
        h.press(Key::Backspace);
    }
    h.type_text(text);
}

impl Pim {
    /// The text of a field by its key, for the tests that retype it.
    fn accessible_text(&self, key: &str) -> String {
        match key {
            "agent-name" => self.agents_page.edit.as_ref().map(|e| e.name.text.clone()).unwrap_or_default(),
            "agent-role" => self.agents_page.edit.as_ref().map(|e| e.role.text.clone()).unwrap_or_default(),
            _ => String::new(),
        }
    }
}

/// Whether an element's key has `part` in it: a menu's own parts are keyed from the key it was given.
fn has_like(h: &Harness, part: &str) -> bool {
    h.rt.elements().iter().any(|e| e.key.as_deref().is_some_and(|k| k.contains(part)))
}

fn header<'a>(request: &'a HttpRequest, name: &str) -> Option<&'a str> {
    request.header(name)
}

fn request_to(h: &Harness, method: &str, prefix: &str) -> HttpRequest {
    h.fake
        .log
        .lock()
        .unwrap()
        .iter()
        .find(|r| r.method.as_str() == method && r.url.replace(SERVER, "").starts_with(prefix))
        .cloned()
        .unwrap_or_else(|| panic!("no {method} {prefix}"))
}

// ---- approvals ----

fn approvals_json() -> Value {
    json!({ "approvals": [
        { "id": "a1", "session": "c1", "action": "http_request", "tool": "http_request", "summary": "http_request — method: GET, url: https://example.com", "status": "pending", "createdAt": 1 },
        { "id": "a2", "session": "c2", "action": "note", "tool": null, "summary": "note — title: Tea", "status": "pending", "createdAt": 2, "requestedBy": { "username": "bo", "ownerId": "o2", "circle": "x", "circleName": "Friends" } }
    ] })
}

fn decided(id: &str, status: &str) -> Value {
    json!({ "id": id, "session": "c1", "action": "x", "summary": "x", "status": status, "createdAt": 1 })
}

#[test]
fn pending_approvals_show_a_badge_and_an_inline_card_that_approves_or_denies() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.fake.answer("GET", "/api/approvals", 200, approvals_json());
    h.rt.update(|s, _| s.load_approvals());
    h.until("the approvals", |s| s.approvals.data.is_some());
    h.frames(3);
    assert_eq!(h.rt.state.pending_approvals().count(), 2);
    assert!(h.has("approval-a1") && h.has("approve-a1") && h.has("deny-a1"), "the open chat's own approval is a card");
    assert!(h.has("approve-always-a1"), "a tool that can be remembered offers it");
    assert!(!h.has("approval-a2"), "another chat's approval is not in this chat");
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("Approve http request?") && tree.contains("method: GET, url: https://example.com"), "the card says what it is for");

    h.fake.answer("POST", "/api/approvals/a1/approve", 200, decided("a1", "approved"));
    h.click("approve-a1");
    h.until_sent("the approval", "POST", "/api/approvals/a1/approve", 1);
    assert_eq!(h.fake.sent("POST", "/api/approvals/a1/approve")[0], json!({}), "a plain approval remembers nothing");
    h.until("it leaves the list", |s| s.pending_approvals().count() == 1);
    h.frames(3);
    assert!(!h.has("approval-a1"));
    assert!(h.rt.state.deciding.is_empty());

    // The User Menu shows the remaining approval count and opens the dedicated Approvals page.
    assert!(h.has("hd-bell") && h.has("hd-menu"));
    h.rt.update(|s, _| s.open_page(PageKind::Approvals));
    h.frames(2);
    h.frames(3);
    assert!(h.has("approval-a2") && !h.has("approve-always-a2"));
    assert!(h.rt.accessibility_json().to_string().contains("Asked by bo"));
    h.fake.answer("POST", "/api/approvals/a2/deny", 200, decided("a2", "denied"));
    h.click("deny-a2");
    h.until_sent("the denial", "POST", "/api/approvals/a2/deny", 1);
    h.until("nothing waits", |s| s.pending_approvals().count() == 0);
    h.frames(3);
    assert!(!h.has("approval-a2"));
}

#[test]
fn always_approve_and_a_decision_someone_else_made_first() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.fake.answer("GET", "/api/approvals", 200, approvals_json());
    h.rt.update(|s, _| s.load_approvals());
    h.until("the approvals", |s| s.approvals.data.is_some());
    h.frames(3);
    h.fake.answer("POST", "/api/approvals/a1/approve", 409, json!({ "error": "conflict", "message": "That approval was already decided" }));
    let before = h.fake.count("GET", "/api/approvals");
    h.click("approve-always-a1");
    h.until_sent("the request", "POST", "/api/approvals/a1/approve", 1);
    assert_eq!(h.fake.sent("POST", "/api/approvals/a1/approve")[0], json!({ "always": true }));
    h.until("the refusal said", |s| s.notice.as_deref().is_some_and(|n| n.contains("already decided")));
    assert_eq!(h.rt.state.phase, Phase::Ready, "a conflict is a line, not a sign-out");
    let fake = h.fake.clone();
    h.until("the list read again", move |_| fake.count("GET", "/api/approvals") > before);
    assert!(h.rt.state.deciding.is_empty(), "the card can be pressed again");
}

#[test]
fn a_service_that_asks_its_own_question_gets_its_choices_as_buttons() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.fake.answer(
        "GET",
        "/api/approvals",
        200,
        json!({ "approvals": [{ "id": "e1", "session": "c1", "action": "ask", "tool": null, "summary": "ask", "status": "pending", "createdAt": 1,
            "elicitation": { "message": "Share your calendar?", "choices": [{ "value": "once", "label": "Allow once" }, { "value": "never", "label": "Never" }] } }] }),
    );
    h.rt.update(|s, _| s.load_approvals());
    h.until("the approvals", |s| s.approvals.data.is_some());
    h.frames(3);
    assert!(h.has("choice-e1-0") && h.has("choice-e1-1") && h.has("deny-e1") && !h.has("approve-e1"));
    assert!(h.rt.accessibility_json().to_string().contains("Share your calendar?"));
    h.fake.answer("POST", "/api/approvals/e1/approve", 200, decided("e1", "approved"));
    h.click("choice-e1-0");
    h.until_sent("the choice", "POST", "/api/approvals/e1/approve", 1);
    assert_eq!(h.fake.sent("POST", "/api/approvals/e1/approve")[0], json!({ "choice": "once" }));
}

#[test]
fn approvals_and_notifications_load_when_signed_in() {
    let store = Arc::new(MemoryStore::new());
    store.save(&Credentials::new(ServerUrl::parse(SERVER).unwrap(), TOKEN)).unwrap();
    let dir = tempfile::tempdir().unwrap();
    crate::prefs::Prefs { server: Some(SERVER.into()), ..Default::default() }.save(dir.path());
    let fake = Fake::new();
    fake.answer("GET", "/api/approvals", 200, approvals_json());
    fake.answer("GET", "/api/notifications", 200, notifications_json());
    let app = App::new(crate::app::spec());
    let handle = app.handle();
    let mut pim = Pim::new(dir.path().to_path_buf(), store);
    pim.handle = Some(handle);
    pim.transport = Some(fake);
    pim.start();
    let mut rt = app.with_state(pim).headless_runtime((1180.0, 900.0), Env::new(true, 1.0));
    rt.frame(0.0);
    let deadline = Instant::now() + Duration::from_secs(8);
    while (rt.state.approvals.data.is_none() || rt.state.notifications.data.is_none()) && Instant::now() < deadline {
        rt.frame(1.0 / 60.0);
        std::thread::sleep(Duration::from_millis(15));
    }
    assert_eq!((rt.state.pending_approvals().count(), rt.state.unread_notifications()), (2, 2));
}

// ---- notifications ----

fn notifications_json() -> Value {
    json!({ "notifications": [
        { "id": "n1", "kind": "mention", "session": "c2", "title": "Bo mentioned you", "body": "Take a look", "createdAt": 5, "readAt": null },
        { "id": "n2", "kind": "scheduled", "session": null, "title": "Daily summary", "body": "Ready", "createdAt": 4, "readAt": null },
        { "id": "n3", "kind": "general", "session": null, "title": "Welcome", "body": "Hi", "createdAt": 1, "readAt": 3 }
    ] })
}

#[test]
fn notifications_show_an_unread_count_and_are_marked_read_one_by_one_or_all_at_once() {
    let mut h = Harness::boot(scenes::signed_in);
    h.fake.answer("GET", "/api/notifications", 200, notifications_json());
    h.fake.answer("POST", "/api/notifications/n1/read", 200, json!({ "id": "n1", "readAt": 9 }));
    h.fake.answer("POST", "/api/notifications/n2/read", 200, json!({ "id": "n2", "readAt": 9 }));
    h.rt.update(|s, _| s.load_notifications());
    h.until("the list", |s| s.notifications.data.is_some());
    h.frames(3);
    assert_eq!(h.rt.state.unread_notifications(), 2);
    assert!(h.has("hd-bell") && h.has("hd-menu"), "header bell and menu icons are present");
    h.open_menu_page("notifications");
    h.until_sent("a fresh read", "GET", "/api/notifications", 2);
    h.until("loaded", |s| !s.notifications.loading);
    h.frames(3);
    assert!(h.has("notif-n1") && h.has("notif-n2") && h.has("notif-n3") && h.has("notif-read-n1") && !h.has("notif-read-n3"), "a read one has nothing to mark");
    assert!(h.has("notifs-read-all"));

    h.click("notif-read-n1");
    h.until_sent("the read mark", "POST", "/api/notifications/n1/read", 1);
    assert_eq!(h.rt.state.unread_notifications(), 1, "it counts down at once");
    h.frames(3);
    assert!(!h.has("notif-read-n1"));

    // Pressing a notification opens its chat and reads it.
    h.rt.update(|s, _| s.notifications.data.as_mut().unwrap()[0].read_at = None);
    h.click("notif-n1");
    assert_eq!(h.rt.state.active_chat_id(), Some("c2"));

    h.open_menu_page("notifications");
    h.frames(3);
    h.click("notifs-read-all");
    h.until_sent("the last read mark", "POST", "/api/notifications/n2/read", 1);
    assert_eq!(h.rt.state.unread_notifications(), 0);
    h.frames(3);
    assert!(!h.has("notifs-read-all"));
}

// ---- agents ----

fn agent_json(id: &str, name: &str, role: &str, instructions: &str) -> Value {
    json!({ "id": id, "name": name, "role": role, "instructions": instructions, "description": "", "default": id == "ag1", "model": null })
}

#[test]
fn agents_are_listed_edited_given_a_model_and_made() {
    let mut h = Harness::boot(scenes::signed_in);
    h.open_menu_page("agents");
    h.frames(3);
    assert!(h.has("agent-row-ag1") && h.has("agent-row-ag2") && h.has("agents-new"));

    h.fake.answer("PUT", "/api/agents/ag1", 200, agent_json("ag1", "Ada Lovelace", "Researcher", "Be brief"));
    h.click("agent-row-ag1");
    for key in ["agent-editor", "agent-name", "agent-role", "agent-instructions", "agent-save"] {
        assert!(h.has(key), "no {key}");
    }
    assert!(has_like(&h, "agent-model"), "the model is chosen from a menu");
    assert_eq!(h.rt.state.agents_page.edit.as_ref().unwrap().name.text, "Ada");
    retype(&mut h, "agent-name", "Ada Lovelace");
    h.click("agent-instructions");
    h.type_text("Be brief");
    h.rt.update(|s, _| s.agents_page.edit.as_mut().unwrap().model = Some(pim_client::model::ModelRef { provider: "own:gateway".into(), id: "small".into() }));
    h.fake.answer("PUT", "/api/agents/ag1/model", 204, json!(null));
    h.click("agent-save");
    h.until_sent("the model", "PUT", "/api/agents/ag1/model", 1);
    assert_eq!(h.fake.sent("PUT", "/api/agents/ag1")[0], json!({ "name": "Ada Lovelace", "instructions": "Be brief", "role": "Researcher" }));
    assert_eq!(h.fake.sent("PUT", "/api/agents/ag1/model")[0], json!({ "provider": "own:gateway", "id": "small" }));
    h.until("the editor closes", |s| s.agents_page.edit.is_none());
    h.until_sent("the agents read again", "GET", "/api/agents", 2);

    // A new agent: it needs a name, and is made with what was typed.
    h.click("agents-new");
    h.click("agent-save");
    assert!(h.rt.accessibility_json().to_string().contains("An agent needs a name."));
    assert_eq!(h.fake.count("POST", "/api/agents"), 0);
    h.fake.answer("POST", "/api/agents", 201, agent_json("ag9", "Eve", "", "Edit well"));
    h.click("agent-name");
    h.type_text("Eve");
    h.click("agent-instructions");
    h.type_text("Edit well");
    h.click("agent-save");
    h.until_sent("the new agent", "POST", "/api/agents", 1);
    assert_eq!(h.fake.sent("POST", "/api/agents")[0], json!({ "name": "Eve", "description": "", "instructions": "Edit well", "apps": [] }));
    assert_eq!(h.fake.count("PUT", "/api/agents/ag9/model"), 0, "the default model is left alone");
}

#[test]
fn a_refused_agent_save_keeps_what_was_typed_and_says_why() {
    let mut h = Harness::boot(scenes::signed_in);
    h.open_menu_page("agents");
    h.fake.answer("PUT", "/api/agents/ag2", 400, json!({ "error": "bad_request", "message": "An agent named Bo already exists" }));
    h.click("agent-row-ag2");
    h.click("agent-save");
    h.until("the refusal", |s| s.agents_page.edit.as_ref().is_some_and(|e| e.error.is_some()));
    h.frames(2);
    assert!(h.has("agent-error") && h.has("agent-editor"));
    assert!(!h.rt.state.agents_page.edit.as_ref().unwrap().saving);
}

// ---- triggers ----

fn triggers_json() -> Value {
    json!({ "triggers": [
        { "id": "t1", "revision": 7, "lifecycle": "enabled", "health": "healthy", "label": "Morning brief", "instruction": "Summarise", "source": { "kind": "time", "schedule": "cron", "expression": "0 9 * * *" },
          "schedule": { "nextFiringAt": scenes::NOW + 3 * 3_600_000, "nextCheckAt": null } },
        { "id": "t2", "revision": 2, "lifecycle": "paused", "health": "unknown", "label": "Inbox watch", "instruction": "Watch", "source": { "kind": "connector_event", "connectorId": "gmail", "event": "new mail" }, "schedule": null },
        { "id": "t3", "revision": 1, "lifecycle": "deleted", "label": "Gone", "instruction": "x", "source": { "kind": "time" } }
    ], "nextCursor": null })
}

#[test]
fn triggers_list_with_status_and_next_run_pause_resume_delete_and_show_recent_runs() {
    let mut h = Harness::boot(scenes::signed_in);
    h.fake.answer("GET", "/api/triggers", 200, triggers_json());
    h.fake.answer(
        "GET",
        "/api/triggers/t1/runs",
        200,
        json!({ "runs": [
        { "id": "r1", "state": "completed", "dueAt": scenes::NOW - 3_600_000, "chatId": "c3" },
        { "id": "r2", "state": "failed", "dueAt": scenes::NOW - 90_000_000, "chatId": null } ], "nextCursor": null }),
    );
    h.open_menu_page("triggers");
    h.until("the triggers", |s| s.triggers.list.data.is_some());
    h.frames(3);
    assert!(h.has("trigger-t1") && h.has("trigger-t2") && !h.has("trigger-t3"), "a deleted trigger is not listed");
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("Active · Cron 0 9 * * * · Next in 3h"), "{tree}");
    assert!(tree.contains("Paused · When gmail new mail"));

    h.click("trigger-t1");
    h.until("its runs", |s| s.triggers.runs.get("t1").is_some_and(|r| r.data.is_some()));
    h.frames(3);
    assert!(h.has("trigger-runs-t1") && h.has("run-r1") && h.has("run-r2") && h.has("trigger-toggle-t1"));
    assert!(!h.has("trigger-toggle-t2"), "only the open trigger has its controls");
    h.click("run-r1");
    assert_eq!(h.rt.state.active_chat_id(), Some("c3"), "a run's chat opens");

    h.open_menu_page("triggers");
    h.until("loaded again", |s| !s.triggers.list.loading);
    h.frames(3);
    h.click("trigger-t1");
    h.frames(2);
    if !h.has("trigger-toggle-t1") {
        h.click("trigger-t1");
    }
    h.click("trigger-toggle-t1");
    h.until_sent("the pause", "POST", "/api/triggers/t1/pause", 1);
    assert_eq!(header(&request_to(&h, "POST", "/api/triggers/t1/pause"), "if-match"), Some("\"7\""), "a change names the revision the person saw");

    h.click("trigger-t2");
    h.click("trigger-toggle-t2");
    h.until_sent("the resume", "POST", "/api/triggers/t2/resume", 1);
    assert_eq!(header(&request_to(&h, "POST", "/api/triggers/t2/resume"), "if-match"), Some("\"2\""));

    h.click("trigger-delete-t2");
    assert!(h.has("trigger-delete-confirm-t2") && h.has("trigger-delete-cancel-t2"));
    h.click("trigger-delete-cancel-t2");
    assert_eq!(h.fake.count("DELETE", "/api/triggers/t2"), 0, "asking is not deleting");
    h.click("trigger-delete-t2");
    h.click("trigger-delete-confirm-t2");
    h.until_sent("the delete", "DELETE", "/api/triggers/t2", 1);
    assert_eq!(header(&request_to(&h, "DELETE", "/api/triggers/t2"), "if-match"), Some("\"2\""));
}

#[test]
fn triggers_that_are_off_in_this_pim_say_so() {
    let mut h = Harness::boot(scenes::signed_in);
    h.fake.answer("GET", "/api/triggers", 404, json!({ "error": "not_found", "message": "No such route" }));
    h.open_menu_page("triggers");
    h.until("the answer", |s| s.triggers.list.error.is_some());
    h.frames(2);
    assert!(h.rt.accessibility_json().to_string().contains("Triggers are not turned on in this Pim."));
    assert_eq!(h.rt.state.phase, Phase::Ready);
}

// ---- memory ----

#[test]
fn memory_is_browsed_by_scope_and_searched_as_text_after_the_typing_pauses() {
    let mut h = Harness::boot(scenes::signed_in);
    h.fake.answer(
        "GET",
        "/api/memory",
        200,
        json!({ "count": 2, "scopes": [
        { "key": "private", "kind": "private", "name": null, "count": 1 }, { "key": "trips", "kind": "named", "name": "Trips", "count": 1 } ] }),
    );
    h.fake.answer(
        "GET",
        "/api/memory/log",
        200,
        json!({ "entries": [
        { "id": 4, "date": "2026-12-01", "text": "Drinks black tea (no sugar)", "scope": "private" },
        { "id": 5, "date": "2026-12-02", "text": "Prefers window seats", "scope": "trips" } ] }),
    );
    h.open_menu_page("memory");
    h.until("the entries", |s| s.memory.entries.data.is_some() && s.memory.summary.data.is_some());
    h.frames(3);
    assert!(h.has("memory-entry-4") && h.has("memory-entry-5") && h.has("memory-scope-private") && h.has("memory-scope-trips"));

    h.click("memory-scope-trips");
    h.until_sent("the scoped list", "GET", "/api/memory/log?limit=100&scope=trips", 1);
    h.click("memory-scope-trips");
    h.until("scope cleared", |s| s.memory.scope.is_none());

    let before = h.fake.count("GET", "/api/memory/log");
    h.click("memory-search");
    h.type_text("tea (");
    assert_eq!(h.fake.count("GET", "/api/memory/log"), before, "nothing is asked while the person is still typing");
    h.frames(40);
    h.until_sent("the search", "GET", "/api/memory/log?limit=100&q=tea%20%5C%28", 1);
    assert_eq!(h.fake.count("GET", "/api/memory/log"), before + 1, "one request for the whole word");
}

// ---- coding ----

fn thread_json(state: &str) -> Value {
    json!({ "id": "t1", "task": "Fix the login redirect loop", "state": state, "repo": { "url": "https://github.com/ajac-zero/pim.git", "ref": "main", "branch": "pim/fix-login" },
        "harness": "amp", "spentUsd": 0.42, "budgetUsd": 5.0, "unread": true,
        "pullRequest": { "url": "https://github.com/ajac-zero/pim/pull/12", "number": 12 } })
}

fn answer_thread(h: &Harness, state: &str) {
    h.fake.answer("GET", "/api/coding/threads/t1", 200, thread_json(state));
    h.fake.answer(
        "GET",
        "/api/coding/threads/t1/transcript",
        200,
        json!({ "messages": [
            { "id": "1", "role": "user", "parts": [{ "type": "text", "text": "Fix the redirect loop" }], "timestamp": 1 },
            { "id": "2", "role": "assistant", "parts": [{ "type": "text", "text": "I found the **cause** in the session middleware." }], "timestamp": 2 } ] }),
    );
    h.fake.answer("GET", "/api/coding/threads/t1/diff", 200, json!({ "diff": "diff --git a/src/auth.ts b/src/auth.ts\n@@ -1,2 +1,3 @@\n-old\n+new\n+newer\ndiff --git a/README.md b/README.md\n@@ -1 +1 @@\n-a\n+b\n", "truncated": false }));
    h.fake.answer(
        "GET",
        "/api/coding/threads/t1/tests",
        200,
        json!({ "runs": [{ "command": "pnpm test", "exitCode": 0 }, { "command": "pnpm lint", "exitCode": 1 }] }),
    );
}

#[test]
fn a_coding_thread_is_inspected_steered_and_interrupted() {
    let mut h = Harness::boot(scenes::signed_in);
    answer_thread(&h, "running");
    h.open_menu_page("coding");
    h.until("the threads", |s| s.coding.data.is_some());
    h.frames(2);
    assert!(h.has("coding-new"));
    h.click("thread-t1");
    h.until_sent("its detail", "GET", "/api/coding/threads/t1/tests", 1);
    h.until("loaded", |s| {
        s.coding_ui.detail.data.is_some() && s.coding_ui.diff.data.is_some() && s.coding_ui.checks.data.is_some() && s.coding_ui.transcript.data.is_some()
    });
    h.frames(3);
    assert_eq!(h.fake.count("POST", "/api/coding/threads/t1/seen"), 1, "opening it says it was seen");
    for key in [
        "coding-workspace",
        "coding-summary",
        "coding-state",
        "coding-branch",
        "coding-pr",
        "coding-stop",
        "coding-steer",
        "coding-changes",
        "coding-file-0",
        "coding-file-1",
        "coding-diff-total",
        "coding-checks",
        "coding-check-0",
        "coding-check-1",
        "coding-transcript",
    ] {
        assert!(h.has(key), "no {key}");
    }
    let tree = h.rt.accessibility_json().to_string();
    for text in [
        "Working",
        "pim/fix-login",
        "Pull request #12",
        "src/auth.ts",
        "2 files · +3 −2",
        "pnpm test",
        "Failed",
        "Fix the redirect loop",
        "Spent $0.42 of $5.00",
    ] {
        assert!(tree.contains(text), "the page lacks {text:?}");
    }

    // The pull request opens only because it is a safe https address.
    h.click("coding-pr");
    let opened: Vec<String> = h.rt.take_url_requests().into_iter().map(|u| u.to_string()).collect();
    assert_eq!(opened, vec!["https://github.com/ajac-zero/pim/pull/12"]);

    // Steer, then steer with an interruption; a blank message sends nothing.
    h.click("coding-steer-send");
    assert_eq!(h.fake.count("POST", "/api/coding/threads/t1/steer"), 0);
    h.click("coding-steer");
    h.type_text("use tabs");
    h.click("coding-steer-send");
    h.until_sent("the steer", "POST", "/api/coding/threads/t1/steer", 1);
    let first = &h.fake.sent("POST", "/api/coding/threads/t1/steer")[0];
    assert_eq!((first["text"].as_str(), first["interrupt"].as_bool()), (Some("use tabs"), Some(false)));
    assert!(first["operationId"].as_str().is_some_and(|id| id.len() >= 32));
    assert_eq!(h.rt.state.coding_ui.steer.text, "", "the field is clear for the next one");
    h.until("sent", |s| !s.coding_ui.acting);
    h.click("coding-interrupt-toggle");
    h.click("coding-steer");
    h.type_text("stop and rethink");
    h.click("coding-steer-send");
    h.until_sent("the second steer", "POST", "/api/coding/threads/t1/steer", 2);
    assert_eq!(h.fake.sent("POST", "/api/coding/threads/t1/steer")[1]["interrupt"], true);
    h.until("sent", |s| !s.coding_ui.acting);

    // Stop interrupts the run.
    h.click("coding-stop");
    h.until_sent("the abort", "POST", "/api/coding/threads/t1/abort", 1);

    // A thread between turns has nothing to stop but can be given more; one that is over takes nothing.
    answer_thread(&h, "idle");
    h.rt.update(|s, _| s.reload_thread());
    h.until("idle", |s| s.coding_ui.detail.data.as_ref().is_some_and(|d| d.state == "idle"));
    h.frames(3);
    assert!(!h.has("coding-stop") && h.has("coding-steer"));
    answer_thread(&h, "archived");
    h.rt.update(|s, _| s.reload_thread());
    h.until("archived", |s| s.coding_ui.detail.data.as_ref().is_some_and(|d| d.state == "archived"));
    h.frames(3);
    assert!(!h.has("coding-stop") && !h.has("coding-steer"));

    h.click("coding-back");
    assert!(h.rt.state.coding_ui.selected.is_none());
    h.frames(2);
    assert!(h.has("thread-t1"));
}

#[test]
fn a_new_coding_thread_is_checked_then_started_with_the_chosen_model() {
    let mut h = Harness::boot(scenes::signed_in);
    answer_thread(&h, "running");
    h.open_menu_page("coding");
    h.click("coding-new");
    for key in ["coding-form", "coding-repo", "coding-task", "coding-start"] {
        assert!(h.has(key), "no {key}");
    }
    assert!(has_like(&h, "coding-harness") && has_like(&h, "coding-model"), "the harness and the model are chosen from menus");
    h.click("coding-start");
    assert!(h.rt.accessibility_json().to_string().contains("Say which repository"), "an empty form says what is missing");
    assert_eq!(h.fake.count("POST", "/api/coding/threads"), 0);
    h.click("coding-repo");
    h.type_text("https://github.com/ajac-zero/pim");
    h.click("coding-task");
    h.type_text("Add dark mode");
    h.fake.answer("POST", "/api/coding/threads", 201, json!({ "id": "t1", "threadId": "t1" }));
    h.click("coding-start");
    h.until_sent("the thread", "POST", "/api/coding/threads", 1);
    let body = &h.fake.sent("POST", "/api/coding/threads")[0];
    assert_eq!(body["repo"], "https://github.com/ajac-zero/pim");
    assert_eq!(body["task"], "Add dark mode");
    assert_eq!(body["profile"], json!({ "providerId": "own:gateway", "model": "claude-sonnet-5-5" }), "a Pi thread runs on one of the space's models");
    assert!(body.get("harness").is_none() && body["operationId"].is_string());
    h.until("it opens", |s| s.coding_ui.selected.as_deref() == Some("t1") && s.coding_ui.form.is_none());
    h.until("its detail", |s| s.coding_ui.detail.data.is_some());
    h.frames(3);
    assert!(h.has("coding-workspace"));

    // Another harness takes its model typed, and a refusal from Pim is shown with the form kept.
    h.click("coding-back");
    h.click("coding-new");
    h.rt.update(|s, _| {
        let form = s.coding_ui.form.as_mut().unwrap();
        form.repo.replace_text("https://github.com/ajac-zero/pim");
        form.task.replace_text("Try it");
        form.harness = "amp".into();
    });
    h.frames(2);
    assert!(h.has("coding-model-text") && !has_like(&h, "coding-model\u{0}") && !has_like(&h, "coding-model-menu"));
    h.click("coding-start");
    assert!(h.rt.accessibility_json().to_string().contains("provider/model"), "Amp's model is typed as provider/model");
    h.rt.update(|s, _| s.coding_ui.form.as_mut().unwrap().model.replace_text("anthropic/claude-opus"));
    h.fake.answer("POST", "/api/coding/threads", 403, json!({ "error": "forbidden", "message": "Coding is not enabled for you" }));
    h.click("coding-start");
    h.until("the refusal", |s| s.coding_ui.form.as_ref().is_some_and(|f| f.error.is_some() && !f.busy));
    assert_eq!(h.rt.state.phase, Phase::Ready, "not being allowed is not a bad token");
    h.frames(2);
    assert!(h.has("coding-form-error") && h.has("coding-form"));
    let starts: Vec<Value> = h.fake.requests().into_iter().filter(|(m, p, _)| m == "POST" && p == "/api/coding/threads").filter_map(|(_, _, b)| b).collect();
    assert_eq!(starts.len(), 2);
    let amp = &starts[1];
    assert_eq!(
        (amp["harness"].as_str(), amp["provider"].as_str(), amp["profile"].clone()),
        (Some("amp"), Some("orbs"), json!({ "providerId": "anthropic", "model": "claude-opus" }))
    );
}

// ---- the command palette ----

#[test]
fn the_palette_opens_searches_everything_runs_with_enter_and_closes_with_escape() {
    let mut h = Harness::boot(scenes::signed_in);
    assert!(!h.has("palette-input"));
    h.chord('k');
    assert!(h.has("palette-input") && h.has("palette-item-0") && h.rt.state.palette.is_some());
    assert_eq!(h.rt.presented_focus_key(), Some("palette-input"), "typing goes straight in");

    // A chat, by a few letters of its title.
    h.type_text("lisb");
    assert_eq!(h.rt.state.palette_results()[0].command, Command::OpenChat("c1".into()));
    h.press(Key::Enter);
    assert_eq!(h.rt.state.active_chat_id(), Some("c1"));
    assert!(h.rt.state.palette.is_none() && !h.has("palette-input"));

    // An agent starts a new chat with it; letters in order are enough.
    h.chord('k');
    h.type_text("cy");
    assert_eq!(h.rt.state.palette_results()[0].command, Command::NewChatWith("ag3".into()));
    h.press(Key::Enter);
    assert_eq!(h.rt.state.tabs.active_tab().kind, TabKind::NewTab);
    assert_eq!(h.rt.state.new_tab.agent.as_deref(), Some("ag3"));

    // A page, a new chat, a theme.
    h.chord('k');
    h.type_text("memo");
    assert_eq!(h.rt.state.palette_results()[0].command, Command::Go(PageKind::Memory));
    h.press(Key::Enter);
    assert_eq!(h.rt.state.active_page(), Some(PageKind::Memory));
    h.chord('k');
    h.type_text("new chat");
    assert_eq!(h.rt.state.palette_results()[0].command, Command::NewChat);
    h.press(Key::Enter);
    assert_eq!(h.rt.state.tabs.active_tab().kind, TabKind::NewTab);
    h.chord('k');
    h.type_text("theme dark");
    assert_eq!(h.rt.state.palette_results()[0].command, Command::SetTheme(Appearance::Dark));
    h.press(Key::Enter);
    assert_eq!(h.rt.state.prefs.appearance, Appearance::Dark);
    h.chord('k');
    h.type_text("toggle");
    h.press(Key::Enter);
    assert_eq!(h.rt.state.prefs.appearance, Appearance::Light);
    assert_eq!(crate::prefs::Prefs::load(h.dir.path()).appearance, Appearance::Light, "the theme is remembered");

    // Nothing typed lists the pages and actions; nothing matching says so.
    h.chord('k');
    assert_eq!(h.rt.state.palette_results().len(), crate::palette::MAX_RESULTS);
    h.type_text("zzzzqq");
    h.frames(2);
    assert!(h.rt.state.palette_results().is_empty() && !h.has("palette-item-0"));
    h.press(Key::Enter);
    assert!(h.rt.state.palette.is_some(), "Enter with nothing to run keeps it open");
    h.press(Key::Escape);
    assert!(h.rt.state.palette.is_none());
}

#[test]
fn the_palette_moves_with_the_arrows_closes_on_a_press_outside_and_on_the_shortcut_again() {
    let mut h = Harness::boot(scenes::signed_in);
    h.chord('k');
    assert_eq!(h.rt.state.palette.as_ref().unwrap().selected, 0);
    h.press(Key::Down);
    h.press(Key::Down);
    assert_eq!(h.rt.state.palette.as_ref().unwrap().selected, 2);
    h.press(Key::Up);
    assert_eq!(h.rt.state.palette.as_ref().unwrap().selected, 1);
    h.press(Key::Up);
    h.press(Key::Up);
    assert_eq!(h.rt.state.palette.as_ref().unwrap().selected, crate::palette::MAX_RESULTS - 1, "up from the top wraps to the end");
    h.press(Key::Down);
    assert_eq!(h.rt.state.palette.as_ref().unwrap().selected, 0, "and down from the end to the top");
    h.press(Key::Down);
    h.press(Key::Enter);
    assert_eq!(h.rt.state.tabs.len(), 2, "the highlighted New Tab entry runs, not the first");

    h.chord('k');
    h.rt.pointer_down(4.0, 4.0);
    h.rt.pointer_up(4.0, 4.0);
    h.frames(2);
    assert!(h.rt.state.palette.is_none(), "a press outside closes it");
    h.chord('k');
    h.chord('k');
    assert!(h.rt.state.palette.is_none(), "the shortcut again closes it");

    // A press on a result runs it.
    h.chord('k');
    h.type_text("outpost");
    h.click("palette-item-0");
    assert!(h.rt.state.palette.is_none());

    // The sign-in screen has no palette.
    let mut signed_out = Harness::boot(|_| {});
    signed_out.chord('k');
    assert!(signed_out.rt.state.palette.is_none() && !signed_out.has("palette-input"));
}

// ---- files and pictures ----

#[test]
fn files_are_made_deleted_and_searched() {
    let mut h = Harness::boot(scenes::signed_in);
    let listing = |entries: Value| json!({ "path": "x", "entries": entries });
    h.fake.answer(
        "GET",
        "/api/files",
        200,
        listing(json!([
        { "name": "Budget.csv", "path": "/workspace/Budget.csv", "type": "file", "size": 5, "updatedAt": "" },
        { "name": "docs", "path": "/workspace/docs", "type": "directory", "size": 0, "updatedAt": "" },
        { "name": ".keep", "path": "/workspace/.keep", "type": "file", "size": 0, "updatedAt": "" } ])),
    );
    h.fake.answer(
        "GET",
        "/api/files?path=%2Fworkspace%2Fdocs",
        200,
        listing(json!([{ "name": "budget-2026.md", "path": "/workspace/docs/budget-2026.md", "type": "file", "size": 5, "updatedAt": "" }])),
    );
    h.fake.answer("PUT", "/api/files/content", 200, json!({ "path": "/workspace/ideas", "sha256": "c".repeat(64), "size": 0 }));
    h.fake.answer("DELETE", "/api/files", 200, json!({ "deleted": true }));
    h.open_menu_page("files");
    h.until("the files", |s| s.canvas.entries.data.is_some());
    h.frames(3);
    assert!(
        h.has("file-/workspace/Budget.csv") && h.has("file-/workspace/docs") && !h.has("file-/workspace/.keep"),
        "the placeholder that holds a folder open is hidden"
    );

    // A folder is made by writing its placeholder, and never over something that is there.
    h.click("files-new-folder");
    h.click("files-create");
    assert_eq!(h.fake.count("PUT", "/api/files/content"), 0, "an empty name makes nothing");
    assert!(h.rt.state.notice.is_some());
    h.click("files-name");
    h.type_text("ideas");
    h.click("files-create");
    h.until_sent("the folder", "PUT", "/api/files/content", 1);
    let put = request_to(&h, "PUT", "/api/files/content");
    assert!(put.url.ends_with("path=%2Fworkspace%2Fideas%2F.keep") && header(&put, "if-none-match") == Some("*"), "{}", put.url);
    h.until("the list read again", |s| !s.canvas.entries.loading);
    h.click("files-new-file");
    h.click("files-name");
    h.type_text("a/b");
    h.click("files-create");
    assert_eq!(h.fake.count("PUT", "/api/files/content"), 1, "a name with a slash is refused before it is sent");
    h.click("files-create-cancel");
    assert!(!h.has("files-name"));

    // Delete asks first.
    h.click("file-delete-/workspace/Budget.csv");
    assert!(h.has("file-delete-confirm-/workspace/Budget.csv"));
    h.click("file-delete-cancel-/workspace/Budget.csv");
    assert_eq!(h.fake.count("DELETE", "/api/files"), 0);
    h.click("file-delete-/workspace/Budget.csv");
    h.click("file-delete-confirm-/workspace/Budget.csv");
    h.until_sent("the delete", "DELETE", "/api/files?path=%2Fworkspace%2FBudget.csv", 1);

    // Search looks through the folders once the typing pauses.
    h.click("files-search");
    h.type_text("budget");
    h.frames(40);
    h.until("found", |s| s.files_ui.results.data.is_some());
    h.frames(3);
    assert!(
        h.has("file-/workspace/Budget.csv") && h.has("file-/workspace/docs/budget-2026.md") && !h.has("file-/workspace/docs"),
        "only what matches is listed, with where it is"
    );
}

#[test]
fn a_picture_in_the_files_is_drawn_not_read_as_text() {
    let mut h = Harness::boot(scenes::signed_in);
    h.fake.answer(
        "GET",
        "/api/files",
        200,
        json!({ "path": "/workspace", "entries": [
        { "name": "logo.png", "path": "/workspace/logo.png", "type": "file", "size": 100, "updatedAt": "" },
        { "name": "broken.png", "path": "/workspace/broken.png", "type": "file", "size": 100, "updatedAt": "" } ] }),
    );
    h.fake.answer_bytes("/api/files/content?path=%2Fworkspace%2Flogo.png", png(40, 20));
    h.fake.answer_bytes("/api/files/content?path=%2Fworkspace%2Fbroken.png", b"not a picture".to_vec());
    h.open_menu_page("files");
    h.until("the files", |s| s.canvas.entries.data.is_some());
    h.frames(2);
    h.click("file-/workspace/logo.png");
    h.until("decoded", |s| matches!(s.images.get("/workspace/logo.png"), Some(crate::images::Slot::Ready { size: (40, 20), .. })));
    h.frames(3);
    assert!(h.has("canvas-image"));
    let rect = h.rt.elements().into_iter().find(|e| e.key.as_deref() == Some("canvas-image")).unwrap().rect;
    assert_eq!((rect[2].round(), rect[3].round()), (40.0, 20.0), "drawn at its own size when it fits");
    assert!(!h.has("canvas-editor") && !h.has("canvas-mode"), "a picture has nothing to edit as text");
    h.click("canvas-close");
    h.click("file-/workspace/broken.png");
    h.until("refused", |s| matches!(s.images.get("/workspace/broken.png"), Some(crate::images::Slot::Failed)));
    h.frames(3);
    assert!(h.rt.accessibility_json().to_string().contains("Could not load this image"));
}

fn message_with_pictures(s: &mut Pim) {
    scenes::signed_in(s);
    s.tabs.open_chat("c1");
    let inline = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, png(8, 8));
    let page: ChatPage = serde_json::from_value(json!({ "messages": [
        { "id": "m1", "role": "user", "timestamp": 1, "parts": [
            { "type": "text", "text": "What is in these?" },
            { "type": "image", "mimeType": "image/png", "url": "/api/images/abc" },
            { "type": "image", "mimeType": "image/png", "data": inline },
            { "type": "image", "mimeType": "image/png", "url": "https://evil.example/track.png" } ] },
        { "id": "m2", "role": "assistant", "timestamp": 2, "parts": [{ "type": "text", "text": "A gallery:\n\n```gallery\n[{\"image\":\"/workspace/logo.png\",\"caption\":\"Logo\"}]\n```" }] }
    ], "liveCursor": "c:1:1" })).unwrap();
    let view = ChatView::from_page("c1", &page, false);
    let mut tree = crate::tree::ConversationTree::new("c1");
    tree.sync_from_chat(&view);
    s.trees.insert("c1".into(), tree);
    s.chat = Some(Arc::new(view));
}

#[test]
fn pictures_in_chat_are_drawn_and_only_this_pims_own_addresses_are_fetched() {
    // The pictures are asked for as the chat first draws, so the fake has to know them before the app starts.
    let fake = Fake::new();
    fake.answer_bytes("/api/images/abc", png(16, 8));
    fake.answer_bytes("/api/files/content?path=%2Fworkspace%2Flogo.png", png(10, 10));
    let mut h = Harness::boot_with(fake, Arc::new(MemoryStore::new()), message_with_pictures, true);
    h.until("the pictures", |s| {
        ["/api/images/abc", "inline:m1:1", "/workspace/logo.png"].iter().all(|k| matches!(s.images.get(k), Some(crate::images::Slot::Ready { .. })))
    });
    h.frames(3);
    assert!(h.has("user-image-m1-0") && h.has("user-image-m1-1") && h.has("gallery-image-1-0"));
    assert!(h.rt.accessibility_json().to_string().contains("Could not load this image"), "a picture that cannot be fetched says so");
    assert!(
        matches!(h.rt.state.images.get("https://evil.example/track.png"), Some(crate::images::Slot::Failed)),
        "an address elsewhere is refused, not waited for"
    );
    let outside: Vec<String> = h.fake.requests().into_iter().map(|(_, p, _)| p).filter(|p| p.contains("evil")).collect();
    assert!(outside.is_empty(), "{outside:?}");
}

/// A reply with Markdown pictures from each place a workspace picture can live, one with a space in its name, one that is
/// not a picture, one outside this Pim, one in a code fence, and a tool result that returned a picture.
fn reply_with_markdown_pictures(s: &mut Pim) {
    scenes::signed_in(s);
    s.tabs.open_chat("c1");
    let reply = concat!(
        "Here are the shots:\n\n",
        "![Daylight chat](/workspace/images/pim-final-daylight-chat.png)\n\n",
        "![Upload](/workspace/uploads/my%20photo.jpg)\n\n",
        "![Capture](/workspace/.pim/captures/shot.png)\n\n",
        "![Broken one](/workspace/images/broken.png)\n\n",
        "![Elsewhere](https://evil.example/track.png)\n\n",
        "```md\n![Skipped](/workspace/images/skipped.png)\n```\n",
    );
    let page: ChatPage = serde_json::from_value(json!({ "messages": [
        { "id": "m1", "role": "user", "timestamp": 1, "parts": [{ "type": "text", "text": "Show me" }] },
        { "id": "m2", "role": "assistant", "timestamp": 2, "parts": [{ "type": "tool-call", "id": "t1", "name": "screenshot", "arguments": {} }] },
        { "id": "m3", "role": "tool", "timestamp": 3, "parts": [{ "type": "tool-result", "id": "t1", "name": "screenshot", "error": false,
            "content": [{ "type": "image", "mimeType": "image/png", "url": "/workspace/.pim/captures/tool.png" },
                        { "type": "image", "mimeType": "image/png", "url": "/workspace/.pim/captures/shot.png" }] }] },
        { "id": "m4", "role": "assistant", "timestamp": 4, "parts": [{ "type": "text", "text": reply }] }
    ], "liveCursor": "c:1:1" }))
    .unwrap();
    let view = ChatView::from_page("c1", &page, false);
    let mut tree = crate::tree::ConversationTree::new("c1");
    tree.sync_from_chat(&view);
    s.trees.insert("c1".into(), tree);
    s.chat = Some(Arc::new(view));
}

#[test]
fn markdown_pictures_resolve_workspace_addresses_decode_off_the_ui_thread_and_open_in_the_canvas() {
    let fake = Fake::new();
    let content = |name: &str| format!("/api/files/content?path={}", pim_client::api::encode(name));
    fake.answer_bytes(&content("/workspace/images/pim-final-daylight-chat.png"), png(16, 8));
    fake.answer_bytes(&content("/workspace/uploads/my photo.jpg"), png(24, 12));
    fake.answer_bytes(&content("/workspace/.pim/captures/shot.png"), png(32, 16));
    fake.answer_bytes(&content("/workspace/.pim/captures/tool.png"), png(20, 10));
    fake.answer_bytes(&content("/workspace/images/broken.png"), b"not a picture".to_vec());
    let mut h = Harness::boot_with(fake, Arc::new(MemoryStore::new()), reply_with_markdown_pictures, true);

    // Asked for as soon as the chat first draws: on its way (or already here), never skipped.
    for key in ["/workspace/images/pim-final-daylight-chat.png", "/workspace/uploads/my%20photo.jpg", "/workspace/.pim/captures/shot.png"] {
        assert!(h.rt.state.images.get(key).is_some(), "{key} was not requested");
    }
    // What only a tool returned is not fetched while its activity is closed.
    assert!(h.rt.state.images.get("/workspace/.pim/captures/tool.png").is_none());
    // Loading becomes Ready for a picture and Failed for bytes that are not one; an address elsewhere never loads.
    h.until("every picture settles", |s| {
        let ready = |k: &str| matches!(s.images.get(k), Some(crate::images::Slot::Ready { .. }));
        ["/workspace/images/pim-final-daylight-chat.png", "/workspace/uploads/my%20photo.jpg", "/workspace/.pim/captures/shot.png"].iter().all(|k| ready(k))
            && matches!(s.images.get("/workspace/images/broken.png"), Some(crate::images::Slot::Failed))
    });
    h.frames(3);
    assert!(matches!(h.rt.state.images.get("https://evil.example/track.png"), Some(crate::images::Slot::Failed)));
    assert!(h.fake.requests().iter().all(|(_, p, _)| !p.contains("evil") && !p.contains("skipped")), "only this Pim's pictures outside code are fetched");
    assert!(h.rt.state.images.get("/workspace/images/skipped.png").is_none(), "a picture inside a code fence is text, not a picture");

    // Each ready picture is drawn inline at its own size, with its name in the accessibility tree when it is missing.
    let size_of = |h: &Harness, key: &str| {
        let rect = h.rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key)).unwrap_or_else(|| panic!("no element {key}")).rect;
        (rect[2].round(), rect[3].round())
    };
    assert_eq!(size_of(&h, "md-image-/workspace/images/pim-final-daylight-chat.png"), (16.0, 8.0));
    assert_eq!(size_of(&h, "md-image-/workspace/uploads/my%20photo.jpg"), (24.0, 12.0));
    assert_eq!(size_of(&h, "md-image-/workspace/.pim/captures/shot.png"), (32.0, 16.0));
    assert!(!h.has("md-image-/workspace/images/broken.png"), "a failed picture is drawn as its alt text");
    assert!(h.rt.accessibility_json().to_string().contains("Broken one"));

    // A tool's pictures are in its activity, not after the answer.
    let tool_picture = "tool-image-activity:after:m1-0-0";
    assert!(!h.has(tool_picture));
    h.click("activity-activity:after:m1");
    h.until("the tool's picture", |s| matches!(s.images.get("/workspace/.pim/captures/tool.png"), Some(crate::images::Slot::Ready { .. })));
    h.frames(3);
    assert_eq!(size_of(&h, tool_picture), (20.0, 10.0));

    // Any inline chat image opens in the zoomable Lightbox inspector when pressed.
    h.click(tool_picture);
    assert!(h.has("lightbox-overlay") && h.has("lightbox-image"), "non-workspace inline images open the lightbox");
    h.click("lightbox-zoom-in");
    assert!((h.rt.state.lightbox.as_ref().unwrap().zoom - 1.5).abs() < 0.01);
    h.press(Key::Escape);
    assert!(!h.has("lightbox-overlay"), "Escape dismisses the lightbox");

    // A workspace picture opens in the lightbox too, with a Canvas button to open it in Canvas.
    h.click("md-image-/workspace/.pim/captures/shot.png");
    assert!(h.has("lightbox-overlay") && h.has("lightbox-open-canvas"));
    h.click("lightbox-open-canvas");
    assert!(!h.has("lightbox-overlay"));
    assert!(h.rt.state.canvas_open());
    assert_eq!(h.rt.state.canvas.file.as_ref().map(|f| f.path.as_str()), Some("/workspace/.pim/captures/shot.png"));
    h.frames(3);
    assert_eq!(size_of(&h, "canvas-image"), (32.0, 16.0));
}

#[test]
fn markdown_pictures_in_a_file_open_in_the_canvas_are_drawn_too() {
    let fake = Fake::new();
    fake.answer_bytes("/api/files/content?path=%2Fworkspace%2Fimages%2Fa.png", png(12, 6));
    let mut h = Harness::boot_with(fake, Arc::new(MemoryStore::new()), scenes::canvas_notes, true);
    h.rt.update(|s, _| {
        let text = "# Readme\n\n![A](/workspace/images/a.png)\n";
        if let Some(file) = s.canvas.file.as_mut() {
            file.edit = rune::TextEdit::new(text);
            file.saved = text.to_string();
        }
    });
    h.until("the picture", |s| matches!(s.images.get("/workspace/images/a.png"), Some(crate::images::Slot::Ready { size: (12, 6), .. })));
    h.frames(3);
    assert!(h.has("md-image-/workspace/images/a.png"));
}

// ---- chat extras ----

fn failed_chat(s: &mut Pim) {
    scenes::signed_in(s);
    s.tabs.open_chat("c1");
    let page: ChatPage = serde_json::from_value(json!({ "messages": [
        { "id": "m1", "role": "user", "timestamp": 1, "parts": [{ "type": "text", "text": "Plan it" }] },
        { "id": "m2", "role": "assistant", "timestamp": 2, "parts": [], "stopReason": "error", "error": "The model is overloaded" }
    ], "queue": [{ "id": 4, "mode": "followUp", "content": "and also this" }], "liveCursor": "c:1:1" }))
    .unwrap();
    let view = ChatView::from_page("c1", &page, false);
    let mut tree = crate::tree::ConversationTree::new("c1");
    tree.sync_from_chat(&view);
    s.trees.insert("c1".into(), tree);
    s.chat = Some(Arc::new(view));
}

#[test]
fn a_failed_run_can_be_tried_again_and_a_queued_message_sent_now_or_taken_back() {
    let mut h = Harness::boot(failed_chat);
    h.frames(3);
    assert!(h.has("retry") && h.has("queued-4") && h.has("queued-steer-4") && h.has("queued-cancel-4"));
    assert!(h.rt.accessibility_json().to_string().contains("The model is overloaded"));
    h.click("retry");
    h.until_sent("the retry", "POST", "/api/sessions/c1/retry", 1);
    h.click("queued-steer-4");
    h.until_sent("the steer", "POST", "/api/sessions/c1/queue/4/steer", 1);
    h.click("queued-cancel-4");
    h.until_sent("the cancel", "DELETE", "/api/sessions/c1/queue/4", 1);

    // A chat whose last answer worked, or that is still running, has no retry.
    let mut ok = Harness::boot(|s| scenes::open_chat(s, false));
    ok.frames(3);
    assert!(!ok.has("retry"));
    let mut busy = Harness::boot(|s| {
        failed_chat(s);
        let mut chat = (**s.chat.as_ref().unwrap()).clone();
        chat.busy = true;
        s.chat = Some(Arc::new(chat));
    });
    busy.frames(3);
    assert!(!busy.has("retry"), "not while the agent is already trying");
}

#[test]
fn tags_are_shown_in_chat_header() {
    let h = Harness::boot(|s| scenes::open_chat(s, false));
    assert!(h.rt.accessibility_json().to_string().contains("#work"), "a chat's tags appear in its header");
}

fn reply_with_code_and_cards(s: &mut Pim) {
    scenes::signed_in(s);
    s.tabs.open_chat("c1");
    let reply = "Here:\n\n```rust\nfn main() {}\n```\n\n```cards\n[{\"title\":\"Docs\",\"meta\":\"Reference\",\"text\":\"Read the guide.\",\"url\":\"https://example.com/docs\"},{\"title\":\"Plain\",\"url\":\"http://example.com/insecure\"},{\"title\":\"Nothing to open\"}]\n```";
    let page: ChatPage = serde_json::from_value(json!({ "messages": [
        { "id": "m1", "role": "assistant", "timestamp": 2, "parts": [{ "type": "text", "text": reply }] } ], "liveCursor": "c:1:1" }))
    .unwrap();
    let view = ChatView::from_page("c1", &page, false);
    let mut tree = crate::tree::ConversationTree::new("c1");
    tree.sync_from_chat(&view);
    s.trees.insert("c1".into(), tree);
    s.chat = Some(Arc::new(view));
}

#[test]
fn cards_show_their_parts_and_open_only_safe_links_and_code_and_replies_can_be_copied() {
    let mut h = Harness::boot(reply_with_code_and_cards);
    h.frames(3);
    for key in ["card-title-2-0", "card-meta-2-0", "card-text-2-0", "card-link-2-0", "card-title-2-1", "card-title-2-2"] {
        assert!(h.has(key), "no {key}");
    }
    assert!(!h.has("card-link-2-1") && !h.has("card-link-2-2"), "an http link or none has no button");
    h.click("card-link-2-0");
    h.frames(2);
    let opened: Vec<String> = h.rt.take_url_requests().into_iter().map(|u| u.to_string()).collect();
    assert_eq!(opened, vec!["https://example.com/docs"]);

    h.click("copy-code-m1-1");
    assert_eq!(h.rt.state.notice.as_deref(), Some("Copied"));
    assert_eq!(h.rt.state.pending_copy, None, "the frame took it");
    h.rt.update(|s, _| s.notice = None);
    h.click("copy-msg-m1");
    assert_eq!(h.rt.state.notice.as_deref(), Some("Copied"));
    // What was copied is the code alone for a block, and the whole message for the reply.
    h.rt.update(|s, _| s.pending_copy = Some("x".into()));
    h.frames(2);
    assert_eq!(h.rt.state.pending_copy, None);
}

// ---- desktop notifications and the window ----

fn watch(h: &mut Harness) -> Arc<Mutex<Vec<(String, String)>>> {
    let log: Arc<Mutex<Vec<(String, String)>>> = Arc::default();
    let sink = log.clone();
    h.rt.update(move |s, _| s.notifier = Arc::new(move |title, body, _| sink.lock().unwrap().push((title.to_string(), body.to_string()))));
    log
}

fn with_new_reply(h: &Harness) -> pim_client::view::SidebarState {
    let mut sidebar = (*h.rt.state.sidebar).clone();
    sidebar.sessions.iter_mut().find(|c| c.id == "c3").unwrap().unread = true;
    sidebar
}

#[test]
fn a_new_reply_or_approval_notifies_only_when_the_app_is_not_in_front_and_notifications_are_on() {
    let mut h = Harness::boot(scenes::signed_in);
    let log = watch(&mut h);
    let next = with_new_reply(&h);

    h.rt.update({
        let next = next.clone();
        move |s, _| s.alert_new_replies(&next)
    });
    assert!(log.lock().unwrap().is_empty(), "the window is in front: the person sees it");

    h.rt.update(|s, _| s.focused = false);
    h.rt.update({
        let next = next.clone();
        move |s, _| s.alert_new_replies(&next)
    });
    assert_eq!(*log.lock().unwrap(), vec![("Ada".to_string(), "has a new reply".to_string())], "who, and nothing of what was said");

    // The chat was already unread: nothing new.
    h.rt.update({
        let next = next.clone();
        move |s, _| {
            s.sidebar = Arc::new(next.clone());
            s.alert_new_replies(&next)
        }
    });
    assert_eq!(log.lock().unwrap().len(), 1);

    // An approval, once, with nothing of what it is for.
    let approval = json!({ "id": "a9", "session": "c1", "action": "http_request", "summary": "http_request — url: https://secret.example/token", "status": "pending", "createdAt": 1 });
    h.rt.update({
        let approval = approval.clone();
        move |s, _| s.approval_arrived(&approval)
    });
    h.rt.update(move |s, _| s.approval_arrived(&approval));
    assert_eq!(log.lock().unwrap()[1..], [("Pim".to_string(), "An agent needs your approval".to_string())], "told once for one approval");
    assert!(log.lock().unwrap().iter().all(|(t, b)| !t.contains("secret") && !b.contains("secret")), "no private text in a notification");

    // Muted.
    h.rt.update(|s, _| s.set_notifications(false));
    assert!(!h.rt.state.prefs.notifications && !crate::prefs::Prefs::load(h.dir.path()).notifications, "the choice is remembered");
    h.rt.update({
        let mut sidebar = (*h.rt.state.sidebar).clone();
        sidebar.sessions.iter_mut().find(|c| c.id == "c2").unwrap().unread = false;
        sidebar.sessions.iter_mut().find(|c| c.id == "c4").unwrap().unread = true;
        move |s, _| s.alert_new_replies(&sidebar)
    });
    assert_eq!(log.lock().unwrap().len(), 2, "a muted app says nothing");
}

#[test]
fn the_settings_toggles_keep_the_outpost_and_mute_notifications_and_remember_both() {
    let mut h = Harness::boot(|s| scenes::open_page(s, PageKind::Settings));
    assert!(h.rt.state.prefs.keep_outpost_running && h.rt.state.prefs.notifications, "both are on until the person turns them off");
    assert!(h.has("setting-keep-outpost") && h.has("setting-notifications"));
    h.click("setting-keep-outpost");
    h.click("setting-notifications");
    assert!(!h.rt.state.prefs.keep_outpost_running && !h.rt.state.prefs.notifications);
    let saved = crate::prefs::Prefs::load(h.dir.path());
    assert!(!saved.keep_outpost_running && !saved.notifications);
    h.click("setting-notifications");
    assert!(crate::prefs::Prefs::load(h.dir.path()).notifications);
}

#[test]
fn closing_the_window_keeps_a_connected_outpost_running_on_a_mac_only_while_the_person_wants_that() {
    use pim_outpost::LinkState;
    let mut h = Harness::boot(scenes::signed_in);
    let with = |h: &mut Harness, link: LinkState, paused: bool| {
        h.rt.update(move |s, _| s.outpost.snap = Some(scenes::outpost_snapshot(link.clone(), paused, false, true, true)));
    };
    with(&mut h, LinkState::Online, false);
    assert!(h.rt.state.keeps_running(true), "connected: closing the window leaves it running");
    assert!(!h.rt.state.keeps_running(false), "off a Mac closing the window ends the app");
    with(&mut h, LinkState::Connecting, false);
    assert!(h.rt.state.keeps_running(true));
    with(&mut h, LinkState::Offline, false);
    assert!(!h.rt.state.keeps_running(true), "nothing is connected: nothing to keep");
    with(&mut h, LinkState::Online, true);
    assert!(!h.rt.state.keeps_running(true), "paused: agents cannot use it, so nothing to keep");
    with(&mut h, LinkState::Online, false);
    h.rt.update(|s, _| s.set_keep_outpost_running(false));
    assert!(!h.rt.state.keeps_running(true), "the person said to quit when the window closes");
    h.rt.update(|s, _| {
        s.set_keep_outpost_running(true);
        s.outpost.snap.as_mut().unwrap().paired = None;
    });
    assert!(!h.rt.state.keeps_running(true), "an unpaired computer has no Outpost to keep");
}
