//! The Live client's frame state machine: snapshot, subscribe, event, coalesced progress, snapshot required,
//! reconnect and unauthorized, as `packages/shared/src/live-client.ts` behaves.

use std::time::Duration;

use pim_client::live::*;
use serde_json::{Value, json};

fn core() -> LiveCore {
    // Jitter at its midpoint, so every delay is exactly three quarters of its ceiling.
    LiveCore::new(|| 0.5)
}

fn sent(out: &[Output]) -> Vec<Value> {
    out.iter().filter_map(|o| if let Output::Send(s) = o { Some(serde_json::from_str(s).unwrap()) } else { None }).collect()
}

fn updates(out: &[Output]) -> Vec<LiveUpdate> {
    out.iter().filter_map(|o| if let Output::Update(u) = o { Some(u.clone()) } else { None }).collect()
}

fn statuses(out: &[Output]) -> Vec<LiveStatus> {
    out.iter().filter_map(|o| if let Output::Status(s) = o { Some(*s) } else { None }).collect()
}

fn snapshot_ask(out: &[Output], topic: &str) -> (u64, SnapshotReason) {
    out.iter()
        .find_map(|o| match o {
            Output::LoadSnapshot { topic: t, ask, reason } if t == topic => Some((*ask, *reason)),
            _ => None,
        })
        .unwrap_or_else(|| panic!("no snapshot asked for {topic}: {out:?}"))
}

fn loaded(cursor: Option<&str>) -> SnapshotResult {
    SnapshotResult::Loaded { live_cursor: cursor.map(str::to_string) }
}

fn event(topic: &str, cursor: &str, kind: &str) -> String {
    json!({ "type": "event", "topic": topic, "cursor": cursor, "kind": kind, "data": { "n": cursor } }).to_string()
}

/// Follows `sidebar`, opens the socket and answers its snapshot: the state every later test starts from.
fn live_on_sidebar(core: &mut LiveCore, cursor: Option<&str>) {
    let out = core.follow(&["sidebar"]);
    let (ask, reason) = snapshot_ask(&out, "sidebar");
    assert!(out.contains(&Output::OpenSocket), "following with no socket opens one");
    core.socket_opened();
    core.snapshot_loaded("sidebar", ask, reason, loaded(cursor));
    assert_eq!(core.status(), LiveStatus::Live);
}

#[test]
fn http_snapshot_comes_first_and_its_cursor_is_where_the_subscription_starts() {
    let mut core = core();
    let out = core.follow(&["sidebar"]);
    // Following asks for the snapshot and the socket together, and says nothing to Live yet.
    assert_eq!(snapshot_ask(&out, "sidebar"), (1, SnapshotReason::Initial));
    assert!(out.contains(&Output::OpenSocket));
    assert!(sent(&out).is_empty());
    assert_eq!(core.status(), LiveStatus::Syncing);

    // The socket opens before the snapshot arrives: still nothing to subscribe from.
    let out = core.socket_opened();
    assert!(out.contains(&Output::Connection(true)));
    assert!(sent(&out).is_empty());
    assert_eq!(core.status(), LiveStatus::Syncing);

    let out = core.snapshot_loaded("sidebar", 1, SnapshotReason::Initial, loaded(Some("p1:1:42")));
    assert_eq!(sent(&out), vec![json!({ "type": "subscribe", "topic": "sidebar", "cursor": "p1:1:42" })]);
    assert_eq!(statuses(&out), vec![LiveStatus::Live]);
}

#[test]
fn a_topic_with_no_events_subscribes_without_a_cursor() {
    let mut core = core();
    live_on_sidebar(&mut core, None);
    assert_eq!(core.cursor("sidebar"), Some(None));
}

#[test]
fn the_snapshot_arriving_before_the_socket_subscribes_when_it_opens() {
    let mut core = core();
    let out = core.follow(&["chat:abc"]);
    let (ask, reason) = snapshot_ask(&out, "chat:abc");
    assert!(sent(&core.snapshot_loaded("chat:abc", ask, reason, loaded(Some("p:1:7")))).is_empty());
    let out = core.socket_opened();
    assert_eq!(sent(&out), vec![json!({ "type": "subscribe", "topic": "chat:abc", "cursor": "p:1:7" })]);
    assert_eq!(statuses(&out), vec![LiveStatus::Live]);
}

#[test]
fn events_advance_the_cursor_are_acked_and_duplicates_are_dropped() {
    let mut core = core();
    live_on_sidebar(&mut core, Some("p1:1:10"));

    let out = core.socket_frame(&event("sidebar", "p1:1:11", "sidebar.summary"));
    let got = updates(&out);
    assert_eq!(got.len(), 1);
    assert_eq!((got[0].topic.as_str(), got[0].kind.as_str(), got[0].cursor.as_str()), ("sidebar", "sidebar.summary", "p1:1:11"));
    assert_eq!(sent(&out), vec![json!({ "type": "ack", "cursor": "p1:1:11" })]);
    assert_eq!(core.cursor("sidebar"), Some(Some("p1:1:11")));

    // At or below what was applied (a replay overlapping the snapshot) is a duplicate: no update, no ack.
    for stale in ["p1:1:11", "p1:1:10", "p1:1:3"] {
        let out = core.socket_frame(&event("sidebar", stale, "sidebar.summary"));
        assert!(updates(&out).is_empty() && sent(&out).is_empty(), "{stale} is a duplicate");
    }
    // Another partition has its own position.
    assert_eq!(updates(&core.socket_frame(&event("sidebar", "p2:1:1", "x"))).len(), 1);
}

#[test]
fn commits_compare_as_numbers_not_text() {
    let mut core = core();
    live_on_sidebar(&mut core, Some("p:1:9"));
    // "10" < "9" as text, but 10 is newer than 9.
    assert_eq!(updates(&core.socket_frame(&event("sidebar", "p:1:10", "x"))).len(), 1);
}

#[test]
fn frames_for_topics_not_followed_or_not_yet_subscribed_are_ignored() {
    let mut core = core();
    let out = core.follow(&["sidebar"]);
    core.socket_opened();
    // Snapshot not loaded: not subscribed, so an event cannot be applied on top of nothing.
    assert!(updates(&core.socket_frame(&event("sidebar", "p:1:5", "x"))).is_empty());
    let (ask, reason) = snapshot_ask(&out, "sidebar");
    core.snapshot_loaded("sidebar", ask, reason, loaded(Some("p:1:1")));
    assert!(updates(&core.socket_frame(&event("chat:other", "p:1:6", "x"))).is_empty());
    // Garbage and unknown frame types change nothing.
    assert!(core.socket_frame("not json").is_empty());
    assert!(updates(&core.socket_frame(r#"{"type":"mystery"}"#)).is_empty());
}

#[test]
fn coalesced_progress_is_an_update_of_kind_progress_that_says_how_many_it_stands_for() {
    let mut core = core();
    live_on_sidebar(&mut core, Some("p:1:1"));
    let frame = json!({ "type": "coalesced_progress", "topic": "sidebar", "cursor": "p:1:9", "skipped": 6, "data": { "message": {} } });
    let out = core.socket_frame(&frame.to_string());
    let got = updates(&out);
    assert_eq!((got[0].kind.as_str(), got[0].skipped), ("progress", Some(6)));
    assert_eq!(sent(&out), vec![json!({ "type": "ack", "cursor": "p:1:9" })]);
    // It moves the cursor like any event: an older one is a duplicate.
    assert!(updates(&core.socket_frame(&event("sidebar", "p:1:8", "x"))).is_empty());
}

#[test]
fn notices_are_told_once_and_ack_nothing() {
    let mut core = core();
    live_on_sidebar(&mut core, None);
    let out = core.socket_frame(r#"{"type":"notice","kind":"approval","data":{"id":"a1"}}"#);
    assert_eq!(out, vec![Output::Notice { kind: "approval".into(), data: json!({ "id": "a1" }) }]);
}

#[test]
fn snapshot_required_reads_the_snapshot_again_and_resubscribes_from_its_cursor() {
    let mut core = core();
    live_on_sidebar(&mut core, Some("p:1:1"));
    core.socket_frame(&event("sidebar", "p:1:2", "x"));

    let out = core.socket_frame(r#"{"type":"snapshot_required","topic":"sidebar","reason":"gap"}"#);
    let (ask, reason) = snapshot_ask(&out, "sidebar");
    assert_eq!((ask, reason), (2, SnapshotReason::Required));
    assert_eq!(core.status(), LiveStatus::Syncing, "not subscribed while it reloads");
    assert_eq!(core.cursor("sidebar"), None, "the old cursor is let go");
    // Events meanwhile are not applied on top of a view that is being replaced.
    assert!(updates(&core.socket_frame(&event("sidebar", "p:1:3", "x"))).is_empty());

    let out = core.snapshot_loaded("sidebar", 2, SnapshotReason::Required, loaded(Some("p:1:30")));
    assert_eq!(sent(&out), vec![json!({ "type": "subscribe", "topic": "sidebar", "cursor": "p:1:30" })]);
    // What was seen before the reload no longer counts: 30 is the new floor, and 31 is news.
    assert!(updates(&core.socket_frame(&event("sidebar", "p:1:30", "x"))).is_empty());
    assert_eq!(updates(&core.socket_frame(&event("sidebar", "p:1:31", "x"))).len(), 1);
    assert_eq!(core.status(), LiveStatus::Live);
}

#[test]
fn a_snapshot_answered_for_an_older_ask_is_ignored() {
    let mut core = core();
    live_on_sidebar(&mut core, Some("p:1:1"));
    core.socket_frame(r#"{"type":"snapshot_required","topic":"sidebar","reason":"expired"}"#);
    // The answer to ask 1 comes after ask 2 was made.
    assert!(core.snapshot_loaded("sidebar", 1, SnapshotReason::Initial, loaded(Some("p:1:99"))).is_empty());
    assert_eq!(core.cursor("sidebar"), None);
}

#[test]
fn the_socket_dropping_reconnects_with_backoff_and_resumes_from_the_last_cursor() {
    let mut core = core();
    live_on_sidebar(&mut core, Some("p:1:1"));
    core.socket_frame(&event("sidebar", "p:1:7", "x"));

    let out = core.socket_closed(1006);
    assert!(out.contains(&Output::Connection(false)));
    assert_eq!(statuses(&out), vec![LiveStatus::Syncing]);
    // First wait: 500 ms ceiling, jitter 0.5 → 375 ms.
    let Some(Output::ScheduleReconnect { id, delay }) = out.iter().find(|o| matches!(o, Output::ScheduleReconnect { .. })).cloned() else { panic!("{out:?}") };
    assert_eq!(delay, Duration::from_millis(375));
    assert!(!core.connected());

    assert!(core.reconnect_due(id).contains(&Output::OpenSocket));
    let out = core.socket_opened();
    // No new snapshot: it resumes from the last cursor applied, and Live replays what was missed.
    assert!(!out.iter().any(|o| matches!(o, Output::LoadSnapshot { .. })));
    assert_eq!(sent(&out), vec![json!({ "type": "subscribe", "topic": "sidebar", "cursor": "p:1:7" })]);
    assert_eq!(statuses(&out), vec![LiveStatus::Live]);
    // The replayed commit that was already applied is not applied twice.
    assert!(updates(&core.socket_frame(&event("sidebar", "p:1:7", "x"))).is_empty());
    assert_eq!(updates(&core.socket_frame(&event("sidebar", "p:1:8", "x"))).len(), 1);
}

#[test]
fn backoff_doubles_to_fifteen_seconds_and_resets_when_the_socket_opens() {
    let mut core = core();
    let out = core.follow(&["sidebar"]);
    assert!(out.contains(&Output::OpenSocket));
    let mut delays = Vec::new();
    for _ in 0..8 {
        let out = core.socket_closed(1006);
        let Some(Output::ScheduleReconnect { id, delay }) = out.into_iter().find(|o| matches!(o, Output::ScheduleReconnect { .. })) else { panic!() };
        delays.push(delay.as_millis());
        core.reconnect_due(id);
    }
    // ceilings 500, 1000, 2000, 4000, 8000, 15000, 15000, 15000, each at three quarters
    assert_eq!(delays, vec![375, 750, 1500, 3000, 6000, 11250, 11250, 11250]);
    core.socket_opened();
    let out = core.socket_closed(1006);
    assert!(out.iter().any(|o| matches!(o, Output::ScheduleReconnect { delay, .. } if *delay == Duration::from_millis(375))), "an open socket resets the wait");
}

#[test]
fn a_stale_reconnect_timer_does_nothing() {
    let mut core = core();
    core.follow(&["sidebar"]);
    let out = core.socket_closed(1006);
    let Some(Output::ScheduleReconnect { id, .. }) = out.into_iter().find(|o| matches!(o, Output::ScheduleReconnect { .. })) else { panic!() };
    // Everything is let go while the timer runs: it must not open a socket nobody wants.
    core.follow(&[]);
    assert!(core.reconnect_due(id).is_empty());
}

#[test]
fn close_code_4003_ends_access_and_nothing_reconnects() {
    let mut core = core();
    live_on_sidebar(&mut core, Some("p:1:1"));
    let out = core.socket_closed(4003);
    assert!(out.contains(&Output::Unauthorized));
    assert_eq!(core.status(), LiveStatus::Offline);
    assert!(!out.iter().any(|o| matches!(o, Output::ScheduleReconnect { .. })));
    // Nothing more happens, however the driver is poked.
    assert!(core.follow(&["sidebar"]).is_empty());
    assert!(core.socket_opened().is_empty());
}

#[test]
fn a_snapshot_refused_with_401_403_or_410_ends_access() {
    for status in [401u16, 403, 410] {
        let mut core = core();
        let out = core.follow(&["chat:x"]);
        let (ask, reason) = snapshot_ask(&out, "chat:x");
        let out = core.snapshot_loaded("chat:x", ask, reason, SnapshotResult::Refused(status));
        assert!(out.contains(&Output::Unauthorized), "{status}");
        assert!(out.contains(&Output::CloseSocket), "{status}: the socket is hung up");
        assert_eq!(core.status(), LiveStatus::Offline);
    }
}

#[test]
fn a_snapshot_that_fails_is_tried_again_after_a_backoff_and_a_500_is_not_unauthorized() {
    let mut core = core();
    let out = core.follow(&["sidebar"]);
    let (ask, reason) = snapshot_ask(&out, "sidebar");
    let out = core.snapshot_loaded("sidebar", ask, reason, SnapshotResult::Refused(500));
    assert!(!out.contains(&Output::Unauthorized));
    let Some(Output::ScheduleSnapshotRetry { topic, ask, reason, delay }) = out.into_iter().find(|o| matches!(o, Output::ScheduleSnapshotRetry { .. })) else {
        panic!()
    };
    assert_eq!(delay, Duration::from_millis(375));
    let out = core.snapshot_retry_due(&topic, ask, reason);
    assert_eq!(snapshot_ask(&out, "sidebar").0, 2, "the retry is a new ask");
    // A retry timer for an ask that was superseded does nothing.
    assert!(core.snapshot_retry_due("sidebar", 1, SnapshotReason::Initial).is_empty());
}

#[test]
fn switching_chats_keeps_the_socket_and_unsubscribes_only_the_one_let_go() {
    let mut core = core();
    let out = core.follow(&["sidebar", "chat:a"]);
    core.socket_opened();
    core.snapshot_loaded("sidebar", snapshot_ask(&out, "sidebar").0, SnapshotReason::Initial, loaded(Some("s:1:1")));
    core.snapshot_loaded("chat:a", snapshot_ask(&out, "chat:a").0, SnapshotReason::Initial, loaded(Some("c:1:1")));
    assert_eq!(core.status(), LiveStatus::Live);

    let out = core.follow(&["sidebar", "chat:b"]);
    assert!(!out.contains(&Output::OpenSocket) && !out.contains(&Output::CloseSocket), "the socket stays");
    assert_eq!(sent(&out), vec![json!({ "type": "unsubscribe", "topic": "chat:a" })]);
    assert_eq!(snapshot_ask(&out, "chat:b").1, SnapshotReason::Initial);
    // Syncing while the new chat loads over a socket that never dropped, and the socket itself stays up.
    assert_eq!(core.status(), LiveStatus::Syncing);
    assert!(core.connected());

    let out = core.snapshot_loaded("chat:b", 1, SnapshotReason::Initial, loaded(Some("c:1:4")));
    assert_eq!(sent(&out), vec![json!({ "type": "subscribe", "topic": "chat:b", "cursor": "c:1:4" })]);
    assert_eq!(core.status(), LiveStatus::Live);
    // Frames for the chat let go are ignored.
    assert!(updates(&core.socket_frame(&event("chat:a", "c:1:2", "x"))).is_empty());
}

#[test]
fn following_nothing_hangs_up_and_stop_goes_offline() {
    let mut core = core();
    live_on_sidebar(&mut core, None);
    let out = core.follow(&[]);
    assert!(out.contains(&Output::CloseSocket));
    assert!(!core.connected());

    let mut core = core_for_stop();
    let out = core.stop();
    assert_eq!(statuses(&out), vec![LiveStatus::Offline]);
}

fn core_for_stop() -> LiveCore {
    let mut core = core();
    live_on_sidebar(&mut core, None);
    core
}

#[test]
fn say_needs_an_open_socket() {
    let mut core = core();
    assert!(!core.say("watch", Some(json!({ "path": "/workspace/a" }))).0);
    live_on_sidebar(&mut core, None);
    let (ok, out) = core.say("watch", Some(json!({ "path": "/workspace/a" })));
    assert!(ok);
    assert_eq!(sent(&out), vec![json!({ "type": "say", "kind": "watch", "data": { "path": "/workspace/a" } })]);
}

#[test]
fn retry_now_connects_without_waiting_and_only_while_a_reconnect_is_due() {
    let mut core = core();
    live_on_sidebar(&mut core, Some("s:1:5"));
    assert!(core.retry_now().is_empty(), "nothing to do on an open socket");

    let out = core.socket_closed(1006);
    let id = out.iter().find_map(|o| if let Output::ScheduleReconnect { id, .. } = o { Some(*id) } else { None }).unwrap();
    assert!(core.retry_now().contains(&Output::OpenSocket));
    assert!(core.retry_now().is_empty(), "one attempt at a time");
    assert!(core.reconnect_due(id).is_empty(), "the timer it cut short does nothing");
}
