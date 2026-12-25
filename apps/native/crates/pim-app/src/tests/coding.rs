//! Coding threads in the sidebar, the subscriptions on the Coding page, and what the menu bar is told.

use super::*;
use crate::hub::{StartForm, ThreadAction};

fn threads() -> Value {
    let thread = |id: &str, chat: Option<&str>, state: &str, task: &str, at: i64| {
        json!({ "id": id, "repo": "https://github.com/ajac-zero/pim.git", "branch": "pim/x", "task": task, "state": state, "harness": "codex", "chat": chat,
                "createdAt": at, "updatedAt": at, "lastTurnEndedAt": null, "lastSeenAt": null })
    };
    json!({ "threads": [
        thread("t2", Some("c1"), "idle", "Second task\nwith detail", 20),
        thread("t1", Some("c1"), "running", "First task", 10),
        thread("t3", Some("c2"), "waiting_input", "Pick a branch", 30),
        thread("t4", Some("c1"), "archived", "Old work", 5),
        thread("t5", None, "idle", "Started by hand", 40)
    ] })
}

fn vault() -> Value {
    json!({
        "harnesses": [
            { "harness": "claude-code", "connected": true, "updatedAt": 1, "byteLength": 10 },
            { "harness": "codex", "connected": true, "updatedAt": 1, "byteLength": 10, "quota": {
                "harness": "codex", "plan": "plus", "capturedAt": "2026-01-01T00:00:00Z",
                "buckets": [
                    { "id": "5h", "label": "5h", "usedPercent": 20, "remainingPercent": 80, "resetsAt": "2030-01-01T00:00:00Z" },
                    { "id": "weekly", "label": "Weekly", "usedPercent": 95, "remainingPercent": 5 }
                ],
                "resetCredits": [{ "title": "Reset" }] } },
            { "harness": "antigravity", "connected": false, "updatedAt": null, "byteLength": null },
            { "harness": "muse", "connected": false, "updatedAt": null, "byteLength": null },
            { "harness": "mistral-vibe", "connected": false, "updatedAt": null, "byteLength": null },
            { "harness": "amp", "connected": false, "updatedAt": null, "byteLength": null }
        ],
        "supported": ["claude-code", "codex", "antigravity", "muse", "mistral-vibe", "amp"]
    })
}

fn boot() -> Harness {
    let mut h = Harness::boot(scenes::signed_in);
    h.fake.answer("GET", "/api/coding/threads", 200, threads());
    h.fake.answer("GET", "/api/coding/vault", 200, vault());
    h.rt.update(|s, _| {
        s.sign_in_poll = Duration::from_millis(10);
        s.load_coding();
    });
    h.until("the threads", |s| s.coding.data.is_some());
    h.frames(2);
    h
}

fn coding_page(h: &mut Harness) {
    h.click("hd-coding");
    h.until("the vault", |s| s.vault.data.is_some());
    h.frames(2);
}

#[test]
fn the_sidebar_has_a_coding_tile_and_nests_each_chats_threads_under_it() {
    let mut h = boot();
    assert!(h.has("hd-coding"));
    for id in ["sb-coding-t1", "sb-coding-t2", "sb-coding-t3"] {
        assert!(h.has(id), "{id}");
    }
    assert!(!h.has("sb-coding-t4"), "archived threads stay out");
    assert!(!h.has("sb-coding-t5"), "a thread of no chat has no row");
    let top = |h: &Harness, key: &str| h.rt.find(key).unwrap().1;
    assert!(top(&h, "sb-chat-c1") < top(&h, "sb-coding-t1"));
    assert!(top(&h, "sb-coding-t1") < top(&h, "sb-coding-t2"), "oldest first");
    assert!(top(&h, "sb-coding-t2") < top(&h, "sb-chat-c2"));

    h.click("sb-coding-t3");
    assert_eq!(h.rt.state.active_page(), Some(PageKind::Coding));
    assert_eq!(h.rt.state.coding_ui.selected.as_deref(), Some("t3"));
}

#[test]
fn pinned_chats_keep_their_threads_too() {
    let mut h = boot();
    h.rt.update(|s, _| s.prefs.pinned_chats = vec!["c2".into()]);
    h.frames(2);
    assert!(h.has("sidebar-pinned") && h.has("sb-coding-t3"));
}

#[test]
fn a_coding_notice_reads_the_threads_again_from_any_page() {
    let mut h = boot();
    let before = h.fake.count("GET", "/api/coding/threads");
    h.rt.update(|s, tx| s.handle_notice("coding", &Value::Null, tx));
    h.until_sent("the reload", "GET", "/api/coding/threads", before + 1);
}

#[test]
fn the_coding_page_shows_every_harness_with_bars_for_each_quota_window() {
    let mut h = boot();
    coding_page(&mut h);
    for id in ["claude-code", "codex", "antigravity", "muse", "mistral-vibe", "amp"] {
        assert!(h.has(&format!("harness-{id}")), "{id}");
    }
    assert!(h.has("quota-codex-0") && h.has("quota-codex-1") && h.has("quota-codex-credits"));
    assert!(h.has("harness-refresh-codex"));
    assert!(!h.has("harness-refresh-claude-code"), "Claude Code has no quota to ask about");
    assert!(h.has("harness-connect-antigravity") && !h.has("harness-key-antigravity"));
    assert!(h.has("harness-key-amp") && !h.has("harness-connect-amp"));
    assert!(h.has("harness-connect-muse") && h.has("harness-key-muse"));

    h.fake.answer(
        "POST",
        "/api/coding/vault/codex/quota/refresh",
        200,
        json!({ "harness": "codex", "quota": {
        "harness": "codex", "capturedAt": "2026-01-02T00:00:00Z", "buckets": [{ "id": "5h", "label": "5h", "usedPercent": 40, "remainingPercent": 60 }] } }),
    );
    h.click("harness-refresh-codex");
    h.until("the reading", |s| {
        s.vault_ui.refreshing.is_empty() && s.vault.data.as_ref().unwrap().status("codex").unwrap().quota.as_ref().unwrap().buckets.len() == 1
    });
}

#[test]
fn a_device_code_sign_in_is_followed_until_it_connects() {
    let mut h = boot();
    coding_page(&mut h);
    let waiting = json!({ "harness": "antigravity", "state": "waiting_code", "url": "https://auth.example/device", "userCode": "AB-12", "error": null });
    h.fake.answer("POST", "/api/coding/vault/antigravity/login", 200, waiting.clone());
    h.fake.answer("GET", "/api/coding/vault/antigravity/login", 200, waiting);
    h.click("harness-connect-antigravity");
    h.until("the code", |s| s.vault_ui.sign_in.as_ref().is_some_and(|p| p.at.is_some()));
    h.frames(2);
    assert!(h.has("harness-user-code") && h.has("harness-sign-in-open"));
    h.fake.answer(
        "GET",
        "/api/coding/vault/antigravity/login",
        200,
        json!({ "harness": "antigravity", "state": "connected", "url": null, "userCode": null, "error": null }),
    );
    h.until("connected", |s| s.vault_ui.sign_in.is_none());
}

#[test]
fn a_pasted_login_code_and_an_api_key_are_sent_to_pim() {
    let mut h = boot();
    coding_page(&mut h);
    h.fake.answer(
        "POST",
        "/api/coding/vault/muse/login",
        200,
        json!({ "harness": "muse", "state": "waiting_code", "url": "https://auth.example/x", "userCode": null, "error": null }),
    );
    h.fake.answer(
        "POST",
        "/api/coding/vault/muse/login/code",
        200,
        json!({ "harness": "muse", "state": "failed", "url": null, "userCode": null, "error": "That code was not right" }),
    );
    h.click("harness-connect-muse");
    h.until("the field", |s| s.vault_ui.sign_in.as_ref().is_some_and(|p| !p.busy));
    h.frames(2);
    h.click("harness-login-code");
    h.type_text("abc123");
    h.click("harness-send-code");
    h.until("the answer", |s| s.vault_ui.sign_in.as_ref().is_some_and(|p| p.error.is_some()));
    assert_eq!(h.fake.sent("POST", "/api/coding/vault/muse/login/code"), vec![json!({ "code": "abc123" })]);

    h.fake.answer("PUT", "/api/coding/vault/amp/api-key", 200, json!({ "harness": "amp", "connected": true, "updatedAt": 2, "byteLength": null }));
    h.rt.update(|s, _| s.open_key_form("amp"));
    h.frames(2);
    h.type_text("nope");
    h.click("harness-save-key");
    assert!(h.has("harness-key-error"), "a key that cannot be right is not sent");
    assert_eq!(h.fake.count("PUT", "/api/coding/vault/amp"), 0);
    h.rt.update(|s, _| s.vault_ui.key.as_mut().unwrap().field.replace_text("sgamp_0123456789abcdef"));
    h.click("harness-save-key");
    h.until("saved", |s| s.vault_ui.key.is_none());
    assert_eq!(h.fake.sent("PUT", "/api/coding/vault/amp/api-key"), vec![json!({ "apiKey": "sgamp_0123456789abcdef" })]);
}

#[test]
fn disconnecting_asks_first() {
    let mut h = boot();
    coding_page(&mut h);
    h.fake.answer("DELETE", "/api/coding/vault/codex", 200, json!({ "harness": "codex", "connected": false, "updatedAt": null, "byteLength": null }));
    h.click("harness-disconnect-codex");
    assert_eq!(h.fake.count("DELETE", "/api/coding/vault/codex"), 0);
    h.click("harness-disconnect-codex");
    h.until_sent("the disconnect", "DELETE", "/api/coding/vault/codex", 1);
}

#[test]
fn a_new_thread_can_be_placed_on_an_outpost() {
    let mut h = boot();
    h.fake.answer("POST", "/api/coding/destinations", 200, json!({ "poolId": "outpost-op1", "computerId": "op1", "name": "Mac" }));
    h.fake.answer("POST", "/api/coding/threads", 201, json!({ "id": "t9" }));
    h.rt.update(|s, _| {
        s.open_page(PageKind::Coding);
        s.new_thread_form();
        let form: &mut StartForm = s.coding_ui.form.as_mut().unwrap();
        form.harness = "codex".into();
        form.repo.replace_text("https://github.com/a/b");
        form.task.replace_text("Do it");
        form.model.replace_text("default");
        form.outpost = Some("op1".into());
    });
    h.until("outposts", |s| s.outposts.data.is_some());
    h.frames(2);
    assert!(h.has("coding-destination-trigger"));
    h.click("coding-start");
    h.until("the thread", |s| s.coding_ui.selected.as_deref() == Some("t9"));
    assert_eq!(h.fake.sent("POST", "/api/coding/threads")[0]["pool"], "outpost-op1");
}

#[test]
fn a_thread_shows_its_quota_and_is_archived_or_discarded_only_after_a_second_press() {
    let mut h = boot();
    h.fake.answer("GET", "/api/coding/threads/t2", 200, json!({
        "id": "t2", "task": "Second task", "state": "idle", "harness": "codex", "workspaceProvider": "outpost:op1", "workspacePresent": true,
        "quota": { "harness": "codex", "capturedAt": "2026-01-01T00:00:00Z", "buckets": [{ "id": "5h", "label": "5h", "usedPercent": 10, "remainingPercent": 90 }] },
        "lastQuotaDelta": { "harness": "codex", "capturedAt": "2026-01-01T00:00:00Z", "sharedOverlap": false, "buckets": [{ "id": "5h", "usedPercent": 3 }] }
    }));
    h.rt.update(|s, _| s.open_coding_thread("t2"));
    h.until("the thread", |s| s.coding_ui.detail.data.is_some());
    h.frames(2);
    assert!(h.has("quota-thread-0") && h.has("coding-quota-delta"));
    assert!(h.has("coding-archive") && h.has("coding-discard") && !h.has("coding-cancel"));
    h.click("coding-discard");
    assert_eq!(h.rt.state.coding_ui.confirm, Some(ThreadAction::Discard));
    assert_eq!(h.fake.count("POST", "/api/coding/threads/t2/archive"), 0);
    h.click("coding-discard");
    h.until_sent("the discard", "POST", "/api/coding/threads/t2/archive", 1);
    assert_eq!(h.fake.sent("POST", "/api/coding/threads/t2/archive"), vec![json!({ "discardUnsaved": true })]);
}

#[test]
fn the_archived_filter_lists_only_archived_threads() {
    let mut h = boot();
    coding_page(&mut h);
    assert!(h.has("thread-t1"));
    h.rt.update(|s, _| s.show_archived_threads(true));
    h.until("the archive", |s| s.coding_archive.data.is_some());
    h.frames(2);
    assert!(h.has("thread-t4") && !h.has("thread-t1"));
    assert!(h.fake.requests().iter().any(|(_, path, _)| path == "/api/coding/threads?archived=1"));
}

#[test]
fn the_menu_bar_is_told_of_quotas_and_active_threads_only_when_they_change() {
    let mut h = boot();
    let sent: Arc<Mutex<Vec<Value>>> = Arc::default();
    let sink = sent.clone();
    h.rt.update(move |s, _| {
        s.menubar = Some(Arc::new(move |json: &str| sink.lock().unwrap().push(serde_json::from_str(json).unwrap())));
        s.load_vault();
    });
    h.until("the vault", |s| s.vault.data.is_some() && !s.vault.loading);

    let snapshot = sent.lock().unwrap().last().unwrap().clone();
    assert_eq!(snapshot["signedIn"], true);
    let harnesses = snapshot["harnesses"].as_array().unwrap();
    assert_eq!(harnesses.len(), 2, "only connected ones");
    assert_eq!(harnesses[0]["status"], "Connected · Subscription");
    assert_eq!(harnesses[1]["name"], "Codex");
    assert_eq!(harnesses[1]["plan"], "plus");
    assert_eq!(harnesses[1]["credits"], "1 reset credit");
    assert_eq!(harnesses[1]["buckets"][0]["level"], "good");
    assert_eq!(harnesses[1]["buckets"][1]["level"], "bad");
    assert!(harnesses[1]["buckets"][0]["resetsAtMs"].is_i64());
    let active: Vec<&str> = snapshot["threads"].as_array().unwrap().iter().map(|t| t["id"].as_str().unwrap()).collect();
    assert_eq!(active, ["t1", "t3"], "working or waiting for the person");
    assert!(snapshot["empty"].is_null());

    let count = sent.lock().unwrap().len();
    h.rt.update(|s, _| s.publish_menubar());
    h.frames(2);
    assert_eq!(sent.lock().unwrap().len(), count);

    h.rt.update(|s, _| s.sign_out(None));
    h.frames(2);
    let out = sent.lock().unwrap().last().unwrap().clone();
    assert_eq!(out["signedIn"], false);
    assert!(out["harnesses"].as_array().unwrap().is_empty() && out["threads"].as_array().unwrap().is_empty());
    assert!(out["empty"].as_str().unwrap().contains("Sign in"));
}

#[test]
fn an_old_vault_is_read_again_when_the_menu_bar_opens() {
    let mut h = boot();
    h.rt.update(|s, _| s.load_vault());
    h.until("the vault", |s| s.vault.data.is_some());
    let count = h.fake.count("GET", "/api/coding/vault");
    h.rt.update(|s, _| s.menubar_opened());
    h.frames(4);
    assert_eq!(h.fake.count("GET", "/api/coding/vault"), count, "fresh enough");
    h.rt.update(|s, _| {
        s.now_ms = s.now_ms.map(|now| now + 61_000);
        s.menubar_opened();
    });
    h.until_sent("the reload", "GET", "/api/coding/vault", count + 1);
}

#[test]
fn a_guest_refused_the_vault_stays_signed_in() {
    let mut h = Harness::boot(scenes::signed_in);
    h.fake.answer("GET", "/api/coding/vault", 403, json!({ "error": "forbidden" }));
    h.rt.update(|s, _| s.load_vault());
    h.until("the refusal", |s| s.vault.error.is_some());
    assert_eq!(h.rt.state.phase, Phase::Ready);
}
