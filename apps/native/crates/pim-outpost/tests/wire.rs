//! The Outpost against a stand-in Pim: the connection, the frames in both directions, reconnecting, and what a connection's end does.

mod support;

use std::time::{Duration, Instant};

use pim_outpost::ConnectionState;
use serde_json::{Value, json};
use support::*;

fn state_of(h: &Harness) -> ConnectionState {
    h.outpost.snapshot().connection
}

#[test]
fn it_connects_with_its_token_and_says_what_it_is_and_can_do() {
    let h = Harness::start();
    let (_conn, hello) = h.connect();
    assert_eq!(h.pim.attempts.lock().unwrap()[0].1.as_deref(), Some(format!("Bearer {TOKEN}").as_str()));
    assert_eq!(hello["type"], "hello");
    assert_eq!(hello["version"], 2);
    assert_eq!(hello["root"], std::fs::canonicalize(&h.workspace).unwrap().to_string_lossy().as_ref());
    assert_eq!((hello["screen"].as_bool(), hello["desktop"].as_bool(), hello["availability"].as_str()), (Some(false), Some(false), Some("online")));
    let caps = &hello["capabilities"];
    for (gate, status) in [
        ("files", "enabled"),
        ("exec", "enabled"),
        ("coding_ws", "enabled"),
        ("triggers", "enabled"),
        ("browser", "unsupported"),
        ("desktop_read", "unsupported"),
        ("desktop_control", "unsupported"),
        ("apps", "unsupported"),
        ("terminal", "unsupported"),
    ] {
        assert_eq!(caps[gate]["status"], status, "{gate}: {caps}");
    }
    eventually("the connection to be reported", || state_of(&h) == ConnectionState::Connected);
}

#[test]
fn a_call_gets_one_reply_and_the_token_never_appears_in_the_state_the_app_reads() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    assert_eq!(conn.ok("c1", "ping", json!({})), Value::Null);
    conn.ok("c2", "mkdir", json!({ "path": "/workspace/notes", "recursive": true }));
    let written = conn.ok("c3", "write", json!({ "path": "/workspace/notes/a.txt", "data": "aGVsbG8=" }));
    assert_eq!(written["size"], 5);
    let read = conn.ok("c4", "read", json!({ "path": "/workspace/notes/a.txt" }));
    assert_eq!(read, json!({ "data": "aGVsbG8=", "size": 5 }));
    let unknown = conn.err("c5", "who_knows", json!({}));
    assert_eq!(unknown["code"], "ENOSYS");
    assert!(unknown["message"].as_str().unwrap().contains("doesn't know the call who_knows"), "the relay recognises this text");
    let snapshot = serde_json::to_string(&h.outpost.snapshot()).unwrap();
    assert!(!snapshot.contains("s3cr3t"));
}

#[test]
fn it_sends_a_bare_ping_to_keep_the_connection_open() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    let started = Instant::now();
    let mut pings = 0;
    while started.elapsed() < Duration::from_secs(2) && pings < 2 {
        if conn.recv_text(Duration::from_millis(100)).as_deref() == Some("ping") {
            pings += 1;
        }
    }
    assert_eq!(pings, 2);
    conn.send("pong");
    assert_eq!(conn.ok("after", "ping", json!({})), Value::Null, "a pong is ignored, not answered");
}

#[test]
fn pause_is_advertised_at_once_and_refuses_new_calls_until_resume() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    conn.ok("before", "stat", json!({ "path": "/workspace" }));
    h.outpost.pause();
    let update = conn.recv_where(WAIT, |v| v["type"] == "capabilities_update" && v["availability"] == "paused").expect("an update");
    assert_eq!(update["capabilities"]["files"]["status"], "temporarily_unavailable");
    assert!(update["epoch"].as_u64().unwrap() > 1);
    for (id, op, args) in [
        ("p1", "exec", json!({ "command": "touch /tmp/never-from-pause" })),
        ("p2", "write", json!({ "path": "/workspace/x", "data": "" })),
        ("p3", "stat", json!({ "path": "/workspace" })),
    ] {
        assert_eq!(conn.err(id, op, args)["code"], "EPAUSED", "{op}");
    }
    assert!(!std::path::Path::new("/tmp/never-from-pause").exists());
    assert_eq!(conn.ok("p4", "ping", json!({})), Value::Null, "ping is not a capability");
    h.outpost.resume();
    let back = conn.recv_where(WAIT, |v| v["type"] == "capabilities_update" && v["availability"] == "online").expect("an update");
    assert_eq!(back["capabilities"]["files"]["status"], "enabled");
    conn.ok("after", "stat", json!({ "path": "/workspace" }));
    assert!(!h.workspace.join("x").exists());
}

#[test]
fn a_call_planned_on_an_older_epoch_is_refused_as_stale() {
    let h = Harness::start();
    let (mut conn, hello) = h.connect();
    let epoch = hello["epoch"].as_u64().unwrap();
    conn.ok("fresh", "stat", json!({ "path": "/workspace", "expectedEpoch": epoch }));
    h.outpost.pause();
    h.outpost.resume();
    let stale = conn.err("stale", "stat", json!({ "path": "/workspace", "expectedEpoch": epoch }));
    assert_eq!(stale["code"], "ESTALE");
    assert_eq!(conn.err("other", "stat", json!({ "path": "/workspace", "outpostId": "cmp_someone_else" }))["code"], "EACCES");
}

#[test]
fn it_reconnects_with_a_growing_delay_that_starts_over_when_a_connection_opens() {
    let h = Harness::start();
    let (conn, _) = h.connect();
    h.pim.set_next(Next::Refuse(503));
    conn.drop_hard();
    // 40 ms, 80 ms, 160 ms, then 320 ms at most: the gaps between attempts grow.
    eventually("several attempts", || h.pim.attempt_count() >= 6);
    let times: Vec<Instant> = h.pim.attempts.lock().unwrap().iter().map(|(t, _)| *t).collect();
    let gaps: Vec<u128> = times.windows(2).skip(1).map(|w| w[1].duration_since(w[0]).as_millis()).collect();
    assert!(gaps[0] >= 35 && gaps[1] >= 70 && gaps[2] >= 140, "{gaps:?}");
    assert!(gaps.iter().all(|g| *g < 1500), "never longer than the cap by much: {gaps:?}");
    assert_eq!(state_of(&h), ConnectionState::Reconnecting);
    // The server is back: it connects again, and the delay starts over.
    h.pim.set_next(Next::Accept);
    let (mut again, hello) = h.connect();
    assert_eq!(hello["type"], "hello");
    assert_eq!(again.ok("c", "ping", json!({})), Value::Null);
    again.drop_hard();
    let before = Instant::now();
    let _third = h.pim.wait_connection();
    assert!(before.elapsed() < Duration::from_millis(400), "back at the initial delay, not the capped one");
    eventually("three connections to be counted", || h.outpost.connection_count() >= 3);
}

#[test]
fn a_reply_that_comes_after_its_connection_ended_never_reaches_the_next_one() {
    let h = Harness::with(|c| c.cancel_on_disconnect = false);
    let (mut first, _) = h.connect();
    first.send_json(json!({ "type": "call", "id": "slow", "op": "exec", "args": { "command": "sleep 1; echo done" } }));
    eventually("the command to start", || !h.outpost.snapshot().tasks.is_empty());
    first.drop_hard();
    let (mut second, hello) = h.connect();
    assert_eq!(hello["type"], "hello");
    // The command finishes while the second connection is open; its reply belongs to the first and goes nowhere.
    eventually("the command to end", || h.outpost.snapshot().tasks.is_empty());
    assert!(second.recv_where(Duration::from_millis(700), |v| v["type"] == "reply" && v["id"] == "slow").is_none());
    assert_eq!(second.ok("fresh", "ping", json!({})), Value::Null);
}

#[test]
fn a_connection_that_ends_ends_the_commands_it_started() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    let marker = h.workspace.join("pid");
    conn.send_json(json!({ "type": "call", "id": "long", "op": "exec", "args": { "command": "echo $$ > pid; sleep 60" } }));
    eventually("the command to write its pid", || marker.exists() && std::fs::read_to_string(&marker).map(|s| !s.trim().is_empty()).unwrap_or(false));
    let pid: i32 = std::fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
    assert!(process_alive(pid));
    conn.drop_hard();
    eventually("the command to be ended", || !process_alive(pid));
}

#[test]
fn another_computer_with_this_token_ends_this_one_for_good() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    conn.close(4409);
    eventually("the replaced state", || state_of(&h) == ConnectionState::Replaced);
    let attempts = h.pim.attempt_count();
    std::thread::sleep(Duration::from_millis(400));
    assert_eq!(h.pim.attempt_count(), attempts, "it does not connect again");
    assert!(h.outpost.snapshot().log.iter().any(|l| l.message.contains("Another computer connected")));
}

#[test]
fn a_refused_token_is_not_retried() {
    let pim = FakePim::start();
    pim.set_next(Next::Refuse(401));
    let dir = tempfile::tempdir().unwrap();
    let outpost = pim_outpost::Outpost::start(config(&pim, dir.path(), FakePlatform::linux(None))).unwrap();
    eventually("the unauthorized state", || outpost.snapshot().connection == ConnectionState::Unauthorized);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(pim.attempt_count(), 1);
    assert!(outpost.snapshot().log.iter().any(|l| l.message.contains("Pair this computer again")));
}

#[test]
fn a_newer_space_closing_with_outdated_is_retried_not_given_up_on() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    conn.close(4410);
    let (_again, _) = h.connect();
    assert!(h.outpost.snapshot().log.iter().any(|l| l.message.contains("newer")));
}

#[test]
fn shutdown_closes_politely_and_ends_what_runs() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    conn.send_json(json!({ "type": "call", "id": "long", "op": "exec", "args": { "command": "sleep 60" } }));
    eventually("the command to run", || !h.outpost.snapshot().tasks.is_empty());
    let started = Instant::now();
    h.outpost.shutdown();
    assert!(started.elapsed() < Duration::from_secs(5));
    assert!(conn.closed_within(Duration::from_secs(3)), "the server sees the close");
    assert_eq!(h.outpost.snapshot().connection, ConnectionState::Stopped);
    assert!(h.outpost.snapshot().tasks.is_empty());
}

#[test]
fn the_app_reads_events_and_a_snapshot_with_no_secrets() {
    let h = Harness::start();
    let events = h.outpost.subscribe();
    let (mut conn, _) = h.connect();
    conn.ok("c", "exec", json!({ "command": "echo hi --password hunter2" }));
    eventually("a receipt", || !h.outpost.snapshot().recent_receipts.is_empty());
    let seen: Vec<String> = events.try_iter().map(|e| format!("{e:?}")).collect();
    assert!(seen.iter().any(|e| e.contains("Connection(Connected)")), "{seen:?}");
    assert!(seen.iter().any(|e| e.contains("TaskBegan")) && seen.iter().any(|e| e.contains("TaskEnded")), "{seen:?}");
    assert!(seen.iter().any(|e| e.starts_with("Receipt(")));
    let snapshot = h.outpost.snapshot();
    assert_eq!((snapshot.device_name.as_str(), snapshot.outpost_id.as_str(), snapshot.paused), ("Test Mac", "cmp_test", false));
    let everything = format!("{seen:?}{}", serde_json::to_string(&snapshot).unwrap());
    assert!(!everything.contains("hunter2") && !everything.contains("s3cr3t"), "no secret reaches what the app reads");
}
