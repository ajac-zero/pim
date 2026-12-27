//! How Live updates change the sidebar and the open chat (`live-view.ts`, `live-link.ts`), and the snapshot cache.

use pim_client::live::LiveUpdate;
use pim_client::model::*;
use pim_client::view::*;
use serde_json::{Value, json};

fn update(topic: &str, cursor: &str, kind: &str, data: Value) -> LiveUpdate {
    LiveUpdate { topic: topic.into(), cursor: cursor.into(), kind: kind.into(), data, skipped: None }
}

fn row(id: &str, title: &str, busy: bool, updated: i64, summary: Value) -> Value {
    json!({ "chatId": id, "title": title, "busy": busy, "unread": false, "stalled": false, "updatedAt": updated, "summary": summary })
}

fn message(id: &str, role: &str, text: &str) -> Value {
    json!({ "id": id, "role": role, "parts": [{ "type": "text", "text": text }], "timestamp": 1 })
}

fn page(messages: Vec<Value>) -> ChatPage {
    serde_json::from_value(json!({ "messages": messages, "queue": [], "nextBefore": "m1", "liveCursor": "c:1:1" })).unwrap()
}

#[test]
fn a_live_summary_keeps_the_agent_and_model_the_snapshot_knew() {
    let snapshot: SidebarPage = serde_json::from_value(json!({ "sessions": [row("a", "A", false, 10, json!({ "agent": { "id": "ag", "name": "Ada" }, "tags": ["x"], "thinkingLevel": "high" }))], "coding": [], "nextAfter": null, "liveCursor": "s:1:1" })).unwrap();
    let mut sidebar = SidebarState::from_page(&snapshot);
    let change = sidebar.apply(&update("sidebar", "s:1:2", "sidebar.summary", row("a", "Renamed", true, 20, Value::Null)));
    assert_eq!(change.summaries, vec![("a".to_string(), true)]);
    let a = sidebar.session("a").unwrap();
    assert_eq!((a.title.as_deref(), a.busy, a.updated_at), (Some("Renamed"), true, 20));
    assert_eq!((a.agent.as_ref().unwrap().name.as_str(), a.tags.clone(), a.thinking_level.as_deref()), ("Ada", vec!["x".to_string()], Some("high")));
}

#[test]
fn live_summaries_carry_the_context_size_and_the_model_that_answered() {
    let mut state = SidebarState::default();
    for tokens in [42_000, 120_000, 18_000] {
        let summary = json!({ "contextTokens": tokens, "contextModel": { "provider": "p", "id": "m" } });
        state.apply(&update("sidebar", "p:1:2", "sidebar.summary", row("c1", "Trip", false, tokens, summary)));
        let session = state.session("c1").unwrap();
        assert_eq!(session.context_tokens, Some(tokens));
        assert_eq!(session.context_model, Some(ModelRef { provider: "p".into(), id: "m".into() }));
    }
    let model: ModelInfo = serde_json::from_value(json!({ "provider": "p", "id": "m", "contextWindow": 1_000_000 })).unwrap();
    assert_eq!(model.context_window, Some(1_000_000));
}

#[test]
fn the_most_recently_active_chat_is_first_and_done_chats_are_listed_apart() {
    let mut sidebar = SidebarState::default();
    for (id, at, done) in [("old", 1, false), ("new", 3, false), ("mid", 2, true)] {
        sidebar.apply(&update("sidebar", "s:1:1", "sidebar.summary", row(id, id, false, at, json!({ "done": done }))));
    }
    assert_eq!(sidebar.active().map(|s| s.id.as_str()).collect::<Vec<_>>(), vec!["new", "old"]);
    assert_eq!(sidebar.done().map(|s| s.id.as_str()).collect::<Vec<_>>(), vec!["mid"]);
    // Bumped by a new message, "old" moves to the top.
    sidebar.apply(&update("sidebar", "s:1:2", "sidebar.summary", row("old", "old", false, 9, Value::Null)));
    assert_eq!(sidebar.sessions[0].id, "old");
}

#[test]
fn a_deleted_chat_leaves_and_an_older_page_does_not_bring_it_back_or_undo_newer_rows() {
    let mut sidebar = SidebarState::default();
    sidebar.apply(&update("sidebar", "s:1:1", "sidebar.summary", row("a", "A new", false, 50, Value::Null)));
    sidebar.apply(&update("sidebar", "s:1:2", "sidebar.summary", row("gone", "Gone", false, 40, Value::Null)));
    let change = sidebar.apply(&update("sidebar", "s:1:3", "sidebar.deleted", json!({ "chatId": "gone" })));
    assert_eq!(change.deleted, vec!["gone".to_string()]);
    let older: SidebarPage = serde_json::from_value(json!({ "sessions": [row("a", "A stale", false, 10, Value::Null), row("gone", "Gone", false, 40, Value::Null), row("b", "B", false, 5, Value::Null)], "coding": [], "nextAfter": null, "liveCursor": null })).unwrap();
    sidebar.merge_older(&older, &["gone".to_string()].into_iter().collect());
    assert_eq!(sidebar.sessions.iter().map(|s| (s.id.as_str(), s.title.as_deref().unwrap())).collect::<Vec<_>>(), vec![("a", "A new"), ("b", "B")]);
}

#[test]
fn a_batch_applies_each_of_its_events_in_order() {
    let mut sidebar = SidebarState::default();
    let batch = update(
        "sidebar",
        "s:1:9",
        "batch",
        json!({ "events": [{ "kind": "sidebar.summary", "data": row("a", "A", true, 1, Value::Null) }, { "kind": "coding.summary", "data": {} }, { "kind": "sidebar.deleted", "data": { "chatId": "a" } }] }),
    );
    let change = sidebar.apply(&batch);
    assert!(sidebar.sessions.is_empty() && change.coding_changed);
}

#[test]
fn a_page_holds_committed_messages_and_the_answer_being_written() {
    let mut writing = message("5", "assistant", "wri");
    writing["partial"] = json!(true);
    let mut already = message("4", "assistant", "stale partial of a committed answer");
    already["partial"] = json!(true);
    let page = page(vec![message("3", "user", "hi"), message("4", "assistant", "done"), writing, already]);
    let view = ChatView::from_page("c", &page, false);
    assert_eq!(view.messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), vec!["3", "4"]);
    assert_eq!(view.writing.as_ref().map(|m| m.id.as_str()), Some("5"), "a partial of a message that is committed is not being written");
    assert!(view.running());
}

#[test]
fn partials_replace_each_other_and_the_committed_answer_ends_the_writing() {
    let mut view = ChatView::from_page("c", &page(vec![message("1", "user", "hi")]), true);
    let partial = |id: &str, text: &str| update("chat:c", "c:1:2", "message.partial", json!({ "message": message(id, "assistant", text), "partial": true }));
    assert!(view.apply(&partial("2", "He")));
    assert!(view.apply(&partial("2", "Hello")));
    assert_eq!(view.writing.as_ref().unwrap().text(), "Hello");
    // A coalesced `progress` is a partial.
    assert!(view.apply(&update("chat:c", "c:1:3", "progress", json!({ "message": message("2", "assistant", "Hello th"), "partial": true }))));
    assert_eq!(view.writing.as_ref().unwrap().text(), "Hello th");
    assert!(view.apply(&update("chat:c", "c:1:4", "message", json!({ "message": message("2", "assistant", "Hello there"), "partial": false }))));
    assert!(view.writing.is_none());
    assert_eq!(view.messages.len(), 2);
    assert_eq!(view.live_cursor.as_deref(), Some("c:1:4"));
    // The same committed message again (a replay) changes nothing on screen.
    assert!(!view.apply(&update("chat:c", "c:1:5", "message", json!({ "message": message("2", "assistant", "Hello there"), "partial": false }))));
    assert_eq!(view.messages.len(), 2);
}

#[test]
fn a_partial_that_is_not_an_assistants_is_not_drawn() {
    let mut view = ChatView::from_page("c", &page(vec![]), false);
    assert!(!view.apply(&update("chat:c", "c:1:2", "message.partial", json!({ "message": message("2", "tool", "x"), "partial": true }))));
    assert!(view.writing.is_none());
}

#[test]
fn a_retry_removes_what_came_after_and_the_queue_follows_the_run() {
    let mut view = ChatView::from_page("c", &page(vec![message("1", "user", "a"), message("2", "assistant", "b"), message("3", "user", "c")]), false);
    view.apply(&update("chat:c", "c:1:2", "message.removed", json!({ "ids": ["2", "3"] })));
    assert_eq!(view.messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), vec!["1"]);
    view.apply(&update("chat:c", "c:1:3", "queue", json!({ "items": [{ "id": 9, "mode": "followUp", "content": "later" }] })));
    assert_eq!(view.queue[0].text(), "later");
    view.apply(&update("chat:c", "c:1:4", "queue", json!({ "items": [] })));
    assert!(view.queue.is_empty());
}

#[test]
fn older_messages_are_prepended_without_duplicates_and_the_last_page_ends_the_history() {
    let mut view = ChatView::from_page("c", &page(vec![message("5", "user", "e"), message("6", "assistant", "f")]), false);
    assert_eq!(view.next_before.as_deref(), Some("m1"));
    let mut older = page(vec![message("3", "user", "c"), message("4", "assistant", "d"), message("5", "user", "e")]);
    older.next_before = Some("m0".into());
    view.prepend(&older);
    assert_eq!(view.messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), vec!["3", "4", "5", "6"]);
    assert_eq!(view.next_before.as_deref(), Some("m0"));
    let mut start = page(vec![message("1", "user", "a")]);
    start.next_before = None;
    view.prepend(&start);
    assert_eq!(view.next_before, None);
}

#[test]
fn tool_progress_lines_are_kept_for_the_open_chat_only() {
    let mut view = ChatView::from_page("c", &page(vec![]), true);
    view.apply_progress(&json!({ "session": "other", "calls": ["x"], "text": "Not mine" }));
    view.apply_progress(&json!({ "session": "c", "calls": ["call1", "call2"], "text": "Searching the web" }));
    assert_eq!(view.lines.get("call1").map(String::as_str), Some("Searching the web"));
    assert!(!view.lines.contains_key("x"));
}

#[test]
fn the_cache_keeps_the_most_recently_used_chats() {
    let chat = |n: &str| CachedChat { messages: vec![], queue: vec![], next_before: None, live_cursor: Some(n.into()) };
    let mut cache = ChatCache::new(3);
    for id in ["a", "b", "c"] {
        cache.put(id, chat(id));
    }
    // Looking at "a" makes "b" the oldest.
    assert!(cache.get("a").is_some());
    cache.put("d", chat("d"));
    assert!(cache.get("b").is_none() && cache.get("a").is_some() && cache.get("c").is_some() && cache.get("d").is_some());
    assert_eq!(cache.len(), 3);
    cache.forget("a");
    assert!(cache.get("a").is_none());
    // Putting a chat again replaces it rather than growing the cache.
    cache.put("c", chat("c2"));
    assert_eq!((cache.len(), cache.get("c").unwrap().live_cursor.as_deref()), (2, Some("c2")));
}

#[test]
fn a_chat_waits_to_be_tried_again_only_after_a_failed_answer_and_while_nothing_runs() {
    let failed = |busy: bool, stop: &str| {
        let mut messages = vec![message("1", "user", "hi")];
        messages.push(json!({ "id": "2", "role": "assistant", "parts": [], "timestamp": 2, "stopReason": stop, "error": "overloaded" }));
        ChatView::from_page("c", &page(messages), busy)
    };
    assert!(failed(false, "error").can_retry());
    assert!(!failed(true, "error").can_retry(), "not while the agent is already trying");
    assert!(!failed(false, "stop").can_retry(), "an answer that finished needs no retry");
    assert!(!ChatView::from_page("c", &page(vec![message("1", "user", "hi")]), false).can_retry(), "a question nobody answered is not a failed answer");
    assert!(!ChatView::from_page("c", &page(vec![]), false).can_retry());
}

#[test]
fn a_message_carries_its_pictures_and_its_text_for_the_transcript() {
    use pim_client::transcript::{ImageSource, Item, build_transcript};
    let page = page(vec![
        json!({ "id": "1", "role": "user", "timestamp": 1, "parts": [
            { "type": "text", "text": "look" },
            { "type": "image", "mimeType": "image/png", "url": "/api/images/abc" },
            { "type": "image", "mimeType": "image/jpeg", "data": "AAAA" },
            { "type": "image" } ] }),
        message("2", "assistant", "Here **it** is."),
    ]);
    let items = build_transcript(&page.messages, None, &[], false);
    let Item::User { images, sources, .. } = &items[0] else { panic!("{items:?}") };
    assert_eq!(*images, 3, "every picture is counted");
    assert_eq!(
        sources,
        &vec![ImageSource::Url("/api/images/abc".into()), ImageSource::Inline { mime: "image/jpeg".into(), data: "AAAA".into() }],
        "the ones that can be drawn are kept"
    );
    let Item::Assistant { text, .. } = &items[1] else { panic!("{items:?}") };
    assert_eq!(text, "Here **it** is.", "the reply as it was written, for Copy");
}
