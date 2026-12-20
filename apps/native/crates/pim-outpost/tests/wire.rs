//! The Outpost against a stand-in for Pim's connect endpoint: the handshake, `hello`, tool calls and their replies,
//! ping and pong, reconnecting with backoff, the epoch fence, pause and Stop. The frames' shapes are those
//! `packages/app/src/relay.ts` (the server's `ComputerConnection`) reads and `services/computer/pim-computer.ts` sends.

mod common;

use std::time::{Duration, Instant};

use base64::Engine as _;
use common::*;
use pim_outpost::outpost::LinkState;
use serde_json::{Value, json};

fn b64(text: &str) -> String {
    base64::engine::general_purpose::STANDARD.encode(text)
}

fn connected() -> (MockPim, Rig, Conn) {
    let pim = MockPim::start();
    let rig = rig(Some(&pim.url()), |_| {});
    rig.outpost.connect().unwrap();
    let conn = pim.accept();
    (pim, rig, conn)
}

#[test]
fn it_connects_to_the_computer_endpoint_with_the_device_token_and_says_hello() {
    let (_pim, rig, conn) = connected();
    assert_eq!(conn.path, "/api/computer/connect");
    assert_eq!(conn.authorization.as_deref(), Some(format!("Bearer {TOKEN}").as_str()));
    let hello = conn.next_json();
    assert_eq!(hello["type"], "hello");
    // every field `ComputerConnection.receive` reads
    for key in ["version", "agent", "hostname", "platform", "arch", "user", "root", "browser", "screen", "desktop", "headless", "availability", "capabilities"]
    {
        assert!(hello.get(key).is_some(), "hello lacks {key}: {hello}");
    }
    assert_eq!(hello["version"], 2, "the revision of the calls Pim speaks (PROTOCOL_VERSION)");
    assert!(hello["agent"].as_str().unwrap().starts_with("pim-outpost/"));
    assert_eq!(hello["root"], rig.root.to_str().unwrap());
    assert_eq!(hello["availability"], "online");
    assert_eq!((hello["screen"].as_bool(), hello["desktop"].as_bool()), (Some(false), Some(false)));
    // The browser is whichever Chrome the host has, or null: a Mac with Google Chrome installed must pass this too.
    match host_browser() {
        Some(path) => assert_eq!(hello["browser"], path),
        None => assert!(hello["browser"].is_null(), "no Chrome on this host, so none is reported: {hello}"),
    }
    assert!(matches!(hello["platform"].as_str(), Some("linux" | "darwin")) && matches!(hello["arch"].as_str(), Some("x64" | "arm64")));
    // `parseCapabilities`: each entry is an object with a string status, and an optional string reason
    let capabilities = hello["capabilities"].as_object().unwrap();
    for name in ["files", "exec", "terminal", "browser", "desktop_read", "desktop_control", "desktop_stream", "apps", "triggers", "coding_ws"] {
        let entry = capabilities.get(name).unwrap_or_else(|| panic!("no {name}"));
        assert!(entry["status"].is_string(), "{name}: {entry}");
        assert!(entry.get("reason").is_none_or(Value::is_string));
    }
    assert_eq!(capabilities["files"]["status"], "enabled");
    assert_eq!(capabilities["coding_ws"]["status"], "enabled", "`outpost-coding.ts` reads this one");
    assert_eq!(capabilities["desktop_control"]["status"], "unsupported", "a computer with no desktop says so");
    assert_eq!(capabilities["terminal"]["status"], "unsupported");
    common::wait_until("online", || rig.outpost.snapshot().link == LinkState::Online);
}

#[test]
fn hello_names_the_browser_the_person_pointed_the_outpost_at() {
    use std::os::unix::fs::PermissionsExt;
    // Whether or not the host has Chrome, a browser named with PIM_CHROME is the one reported.
    let dir = tempfile::tempdir().unwrap();
    let chrome = dir.path().join("my-chrome");
    std::fs::write(&chrome, "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(&chrome, std::fs::Permissions::from_mode(0o755)).unwrap();
    let pim = MockPim::start();
    let named = chrome.to_string_lossy().into_owned();
    let rig = rig(Some(&pim.url()), |config| {
        config.env.insert("PIM_CHROME".into(), named.clone());
    });
    rig.outpost.connect().unwrap();
    let conn = pim.accept();
    assert_eq!(conn.next_json()["browser"], named);
}

#[test]
fn tool_calls_are_answered_with_the_servers_reply_frames() {
    let (_pim, rig, conn) = connected();
    conn.until("hello", |f| f["type"] == "hello");
    assert_eq!(conn.call("c1", "ping", json!({})), json!({ "type": "reply", "id": "c1", "result": null }));
    assert_eq!(conn.call("c2", "mkdir", json!({ "path": "/workspace/notes", "recursive": true }))["result"], Value::Null);
    let written = conn.call("c3", "write", json!({ "path": "/workspace/notes/a.txt", "data": b64("hello"), "expectedHash": "absent" }));
    assert_eq!(written["result"]["sha256"], "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
    assert_eq!(std::fs::read_to_string(rig.root.join("notes/a.txt")).unwrap(), "hello");
    let read = conn.call("c4", "read", json!({ "path": "/workspace/notes/a.txt", "offset": 0, "length": 100 }));
    assert_eq!((read["result"]["data"].as_str(), read["result"]["size"].as_u64()), (Some(b64("hello").as_str()), Some(5)));
    let listing = conn.call("c5", "readdir", json!({ "path": "/workspace/notes" }));
    assert_eq!((listing["result"][0]["name"].as_str(), listing["result"][0]["isFile"].as_bool()), (Some("a.txt"), Some(true)));
    let run = conn.call("c6", "exec", json!({ "command": "echo hi; echo $PIM_WORKSPACE", "callId": "x", "timeoutMs": 20000, "maxBytes": 64000, "thread": "t1", "controlPrelude": "pim() { :; }" }));
    assert_eq!(run["result"]["exitCode"], 0);
    assert_eq!(run["result"]["stdout"], format!("hi\n{}\n", rig.root.display()));
    assert_eq!(run["result"]["cwd"], rig.root.to_str().unwrap());
    let found = conn.call("c7", "find", json!({ "pattern": "**/*.txt", "path": "/workspace" }));
    assert_eq!(found["result"][0], json!({ "path": "/workspace/notes/a.txt", "type": "file" }));
    // failures are `error` with a message and a Node-style code
    let missing = conn.call("c8", "read", json!({ "path": "/workspace/none" }));
    assert_eq!(missing["error"]["code"], "ENOENT");
    assert!(missing.get("result").is_none() && missing["error"]["message"].as_str().unwrap().contains("'/workspace/none'"));
    let unknown = conn.call("c9", "teleport", json!({}));
    assert_eq!(unknown["error"]["code"], "ENOSYS");
    assert!(unknown["error"]["message"].as_str().unwrap().contains("doesn't know the call teleport"));
    let desktop = conn.call("c10", "driver", json!({ "tool": "get_desktop_state", "arguments": {} }));
    assert_eq!(desktop["error"]["code"], "ENOSYS", "a computer with no desktop answers ENOSYS, which the server reports plainly");
}

#[test]
fn a_conditional_write_that_lost_the_race_answers_with_the_conflict() {
    let (_pim, _rig, conn) = connected();
    conn.until("hello", |f| f["type"] == "hello");
    let first = conn.call("a", "write", json!({ "path": "/workspace/f.txt", "data": b64("v1") }));
    let stale = first["result"]["sha256"].as_str().unwrap().to_string();
    conn.call("b", "write", json!({ "path": "/workspace/f.txt", "data": b64("v2"), "expectedHash": stale }));
    let conflict = conn.call("c", "write", json!({ "path": "/workspace/f.txt", "data": b64("v3"), "expectedHash": stale }));
    assert_eq!(conflict["error"]["code"], "conflict");
    assert_eq!(conflict["error"]["conflict"]["code"], "hash_mismatch");
    assert_eq!(conflict["error"]["conflict"]["expectedHash"], stale.as_str());
    assert!(conflict["error"]["conflict"]["currentHash"].is_string() && conflict["error"]["conflict"]["currentSize"] == 2);
}

#[test]
fn the_outpost_pings_and_ignores_the_pong() {
    let pim = MockPim::start();
    let rig = rig(Some(&pim.url()), |c| c.ping_every = Duration::from_millis(60));
    rig.outpost.connect().unwrap();
    let conn = pim.accept();
    let mut pings = 0;
    let deadline = Instant::now() + Duration::from_secs(5);
    while pings < 3 && Instant::now() < deadline {
        if let Ok(tungstenite::Message::Text(text)) = conn.from_client.recv_timeout(Duration::from_millis(200))
            && text.as_str() == "ping"
        {
            pings += 1;
        }
    }
    assert_eq!(pings, 3, "the Outpost keeps saying ping");
    // the pongs that came back were not taken for calls: the connection still works
    assert_eq!(conn.call("p", "ping", json!({}))["result"], Value::Null);
}

#[test]
fn a_lost_connection_is_made_again_with_a_growing_wait_and_a_new_hello() {
    let pim = MockPim::start();
    let rig = rig(Some(&pim.url()), |_| {});
    rig.outpost.connect().unwrap();
    let first = pim.accept();
    first.until("hello", |f| f["type"] == "hello");
    common::wait_until("online", || rig.outpost.snapshot().link == LinkState::Online);
    first.to_client.send(Cmd::Drop).unwrap();
    let second = pim.accept();
    assert_ne!(second.index, first.index);
    assert_eq!(second.next_json()["type"], "hello", "a computer that reconnects says hello again");
    // a server that refuses with a 500 is tried again, each wait longer
    *pim.refuse.lock().unwrap() = Some(500);
    let before = pim.attempt_count();
    second.to_client.send(Cmd::Drop).unwrap();
    common::wait_until("five more attempts", || pim.attempt_count() >= before + 5);
    let times: Vec<Instant> = pim.attempts.lock().unwrap()[before..before + 5].to_vec();
    let gaps: Vec<Duration> = times.windows(2).map(|w| w[1] - w[0]).collect();
    // 40 ms, then 80, then 160 (the cap), then 160 again; the first retry follows the drop
    assert!(gaps[0] >= Duration::from_millis(70), "{gaps:?}");
    assert!(gaps[1] >= Duration::from_millis(140), "{gaps:?}");
    assert!(
        gaps[2] >= Duration::from_millis(140) && gaps[2] < Duration::from_millis(1500) && gaps[3] >= Duration::from_millis(140),
        "the wait stops growing at its cap: {gaps:?}"
    );
    assert!(matches!(rig.outpost.snapshot().link, LinkState::Reconnecting { .. } | LinkState::Connecting));
    // and when the server is back the wait starts over
    *pim.refuse.lock().unwrap() = None;
    let third = pim.accept();
    assert_eq!(third.next_json()["type"], "hello");
    common::wait_until("online again", || rig.outpost.snapshot().link == LinkState::Online);
}

#[test]
fn another_computer_taking_the_token_stops_this_one_and_a_refused_token_ends_it() {
    let pim = MockPim::start();
    let rig = rig(Some(&pim.url()), |_| {});
    rig.outpost.connect().unwrap();
    let conn = pim.accept();
    conn.until("hello", |f| f["type"] == "hello");
    conn.to_client.send(Cmd::Close(4409)).unwrap();
    common::wait_until("replaced", || rig.outpost.snapshot().link == LinkState::Replaced);
    assert!(pim.no_connection_within(Duration::from_millis(600)), "a computer that was replaced does not fight for the token");

    let pim = MockPim::start();
    *pim.refuse.lock().unwrap() = Some(401);
    let rig = rig_at(&pim);
    rig.outpost.connect().unwrap();
    common::wait_until("revoked", || rig.outpost.snapshot().link == LinkState::Revoked);
    let attempts = pim.attempt_count();
    std::thread::sleep(Duration::from_millis(600));
    assert_eq!(pim.attempt_count(), attempts, "a revoked token is not tried again");
    assert!(rig.outpost.snapshot().logs.iter().any(|l| l.text.contains("no longer accepts")));
}

fn rig_at(pim: &MockPim) -> Rig {
    rig(Some(&pim.url()), |_| {})
}

#[test]
fn a_call_made_for_an_earlier_session_state_is_refused_as_stale() {
    let (_pim, rig, conn) = connected();
    let hello = conn.until("hello", |f| f["type"] == "hello");
    let epoch = hello["epoch"].as_u64().unwrap();
    assert!(conn.call("ok", "stat", json!({ "path": "/workspace", "expectedEpoch": epoch })).get("result").is_some());
    rig.outpost.pause();
    rig.outpost.resume();
    let stale = conn.call("old", "stat", json!({ "path": "/workspace", "expectedEpoch": epoch }));
    assert_eq!(stale["error"]["code"], "ESTALE");
    assert!(stale["error"]["message"].as_str().unwrap().contains(&format!("Stale session epoch {epoch}")));
    let now = rig.outpost.snapshot().epoch;
    assert!(now > epoch);
    assert!(conn.call("fresh", "stat", json!({ "path": "/workspace", "expectedEpoch": now })).get("result").is_some());
    // a call bound to another outpost is not for this one
    assert_eq!(conn.call("other", "stat", json!({ "path": "/workspace", "outpostId": "op_other" }))["error"]["code"], "EACCES");
    assert!(conn.call("mine", "stat", json!({ "path": "/workspace", "outpostId": "op_test" })).get("result").is_some());
}

#[test]
fn pausing_tells_the_server_and_refuses_new_calls_until_it_is_resumed() {
    let (_pim, rig, conn) = connected();
    conn.until("hello", |f| f["type"] == "hello");
    rig.outpost.pause();
    let update = conn.until("the pause", |f| f["type"] == "capabilities_update" && f["availability"] == "paused");
    assert_eq!(update["capabilities"]["exec"]["status"], "temporarily_unavailable");
    assert_eq!(update["capabilities"]["files"]["reason"], "Outpost access is paused locally");
    assert!(update["epoch"].as_u64().unwrap() > 1);
    for (id, op, args) in [
        ("w", "write", json!({ "path": "/workspace/x", "data": "" })),
        ("e", "exec", json!({ "command": "touch /tmp/should-not-exist-pim" })),
        ("r", "read", json!({ "path": "/workspace" })),
        ("b", "browser_connect", json!({})),
    ] {
        let reply = conn.call(id, op, args);
        assert_eq!(reply["error"]["code"], "EPAUSED", "{op}: {reply}");
    }
    assert!(!rig.root.join("x").exists() && !std::path::Path::new("/tmp/should-not-exist-pim").exists());
    assert_eq!(conn.call("p", "ping", json!({}))["result"], Value::Null, "a ping is not access");
    assert!(rig.outpost.snapshot().paused && rig.outpost.snapshot().link == LinkState::Online, "paused is not disconnected");
    rig.outpost.resume();
    let update = conn.until("the resume", |f| f["type"] == "capabilities_update" && f["availability"] == "online");
    assert_eq!(update["capabilities"]["exec"]["status"], "enabled");
    assert_eq!(conn.call("w2", "mkdir", json!({ "path": "/workspace/x" }))["result"], Value::Null);
}

#[test]
fn stop_ends_the_running_command_and_answers_its_call_as_cancelled_and_nothing_else_is_touched() {
    let (_pim, rig, conn) = connected();
    conn.until("hello", |f| f["type"] == "hello");
    let marker = rig.dir.path().join("stopped.pid");
    let script = format!("sleep 60 & echo $! > {}; wait", marker.display());
    conn.send(json!({ "type": "call", "id": "long", "op": "exec", "args": { "command": script, "timeoutMs": 120000, "agent": "claude" } }));
    common::wait_until("the task", || rig.outpost.snapshot().tasks.len() == 1 && marker.exists());
    let task = rig.outpost.snapshot().tasks[0].clone();
    assert_eq!(task.agent.as_deref(), Some("claude"));
    assert!(task.description.starts_with("shell: sleep 60"));
    // a bystander in another process group, and the task of a second connection-less caller
    let mut bystander = std::process::Command::new("sleep").arg("30").spawn().unwrap();
    let stopped = Instant::now();
    assert_eq!(rig.outpost.stop_current_task(), 1);
    let reply = conn.until("the stopped call's reply", |f| f["type"] == "reply" && f["id"] == "long");
    assert_eq!(reply["error"]["code"], "ECANCELED");
    assert!(stopped.elapsed() < Duration::from_secs(5), "Stop is quick");
    let pid: i32 = std::fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
    common::wait_until(
        "the grandchild to end",
        || unsafe { libc::kill(pid, 0) } != 0 || std::fs::read_to_string(format!("/proc/{pid}/stat")).map(|s| s.contains(") Z")).unwrap_or(false),
    );
    assert!(bystander.try_wait().unwrap().is_none(), "Stop reached a process that is not an agent's task");
    let _ = bystander.kill();
    let _ = bystander.wait();
    assert!(rig.outpost.snapshot().tasks.is_empty());
    // the receipt says it was interrupted, not that it failed or finished
    let receipts = rig.outpost.snapshot().receipts;
    assert_eq!(receipts[0].state, pim_outpost::journal::ReceiptState::Interrupted);
    assert!(receipts[0].summary.starts_with("shell: sleep 60"));
    // and the next call works
    assert_eq!(conn.call("after", "exec", json!({ "command": "echo ok" }))["result"]["stdout"], "ok\n");
}

#[test]
fn a_cancel_frame_ends_just_that_call() {
    let (_pim, _rig, conn) = connected();
    conn.until("hello", |f| f["type"] == "hello");
    conn.send(json!({ "type": "call", "id": "a", "op": "exec", "args": { "command": "sleep 60" } }));
    conn.send(json!({ "type": "call", "id": "b", "op": "exec", "args": { "command": "sleep 1; echo b-done" } }));
    std::thread::sleep(Duration::from_millis(300));
    conn.send(json!({ "type": "cancel", "id": "a" }));
    let a = conn.until("a", |f| f["type"] == "reply" && f["id"] == "a");
    assert_eq!(a["error"]["code"], "ECANCELED");
    let b = conn.until("b", |f| f["type"] == "reply" && f["id"] == "b");
    assert_eq!(b["result"]["stdout"], "b-done\n", "the other call was not cancelled");
}

#[test]
fn disconnecting_says_goodbye_and_stops_what_was_running() {
    let (pim, rig, conn) = connected();
    conn.until("hello", |f| f["type"] == "hello");
    let marker = rig.dir.path().join("gone.pid");
    conn.send(json!({ "type": "call", "id": "long", "op": "exec", "args": { "command": format!("echo $$ > {}; sleep 60", marker.display()) } }));
    common::wait_until("the command", || marker.exists() && std::fs::read_to_string(&marker).map(|s| !s.trim().is_empty()).unwrap_or(false));
    rig.outpost.disconnect();
    assert_eq!(conn.saw_close(Duration::from_secs(5)), Some(1000), "a clean close");
    let pid: i32 = std::fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
    common::wait_until(
        "the command to end",
        || unsafe { libc::kill(pid, 0) } != 0 || std::fs::read_to_string(format!("/proc/{pid}/stat")).map(|s| s.contains(") Z")).unwrap_or(false),
    );
    assert_eq!(rig.outpost.snapshot().link, LinkState::Offline);
    assert!(pim.no_connection_within(Duration::from_millis(400)), "a disconnected Outpost stays disconnected");
    // and it can be connected again
    rig.outpost.connect().unwrap();
    assert_eq!(pim.accept().next_json()["type"], "hello");
}

#[test]
fn streamed_coding_commands_and_their_session_files_work_over_the_wire() {
    let (_pim, _rig, conn) = connected();
    conn.until("hello", |f| f["type"] == "hello");
    assert_eq!(conn.call("m", "coding_ws_create", json!({ "sessionId": "thread-1" }))["result"]["sessionId"], "thread-1");
    conn.call("w", "coding_ws_write", json!({ "sessionId": "thread-1", "path": "greeting.txt", "offset": 0, "data": b64("hi from coding"), "truncate": true }));
    let read_back = conn.call("rb", "coding_ws_read", json!({ "sessionId": "thread-1", "path": "greeting.txt", "offset": 0, "length": 100 }));
    assert_eq!(read_back["result"]["data"], b64("hi from coding").as_str(), "{read_back}");
    let opened = conn.call(
        "x",
        "coding_ws_exec_open",
        json!({ "sessionId": "thread-1", "channel": 3_221_225_473u64, "cmd": ["cat", "greeting.txt"], "timeoutMs": 30000 }),
    );
    assert_eq!(opened["result"], Value::Null);
    let mut output = String::new();
    let exit = loop {
        let frame = conn.until("a ws_exec frame", |f| f["type"] == "ws_exec");
        assert_eq!(frame["channel"], 3_221_225_473u64);
        match frame["event"]["type"].as_str() {
            Some("stdout") => output.push_str(frame["event"]["data"].as_str().unwrap()),
            Some("exit") => break frame["event"].clone(),
            _ => {}
        }
    };
    assert_eq!((output.as_str(), exit["code"].as_i64()), ("hi from coding", Some(0)));
    // a channel in use is refused
    let long = conn.call("y", "coding_ws_exec_open", json!({ "sessionId": "thread-1", "channel": 7, "cmd": ["sleep", "30"] }));
    assert_eq!(long["result"], Value::Null);
    let again = conn.call("z", "coding_ws_exec_open", json!({ "sessionId": "thread-1", "channel": 7, "cmd": ["true"] }));
    assert_eq!(again["error"]["code"], "EINVAL");
    conn.send(json!({ "type": "ws_exec_close", "channel": 7 }));
    let ended = conn.until("the closed command's exit", |f| f["type"] == "ws_exec" && f["channel"] == 7 && f["event"]["type"] == "exit");
    assert!(ended["event"]["signal"].is_string());
}

#[test]
fn files_the_space_watches_are_announced_as_events() {
    let (_pim, rig, conn) = connected();
    conn.until("hello", |f| f["type"] == "hello");
    std::fs::write(rig.root.join("watched.txt"), "one").unwrap();
    conn.call("w", "watch", json!({ "path": "/workspace/watched.txt" }));
    std::fs::write(rig.root.join("watched.txt"), "two").unwrap();
    let event = conn.until("the change", |f| f["type"] == "event");
    assert_eq!(
        (event["event"].as_str(), event["path"].as_str(), event["kind"].as_str()),
        (Some("file_changed"), Some("/workspace/watched.txt"), Some("modified"))
    );
    conn.call("u", "unwatch_all", json!({}));
}

#[test]
fn receipts_are_kept_for_what_changed_and_never_hold_a_secret() {
    let (_pim, rig, conn) = connected();
    conn.until("hello", |f| f["type"] == "hello");
    conn.call("1", "write", json!({ "path": "/workspace/r.txt", "data": b64("x") }));
    conn.call("2", "exec", json!({ "command": "echo done --token pimc_leaked_value" }));
    conn.call("3", "read", json!({ "path": "/workspace/r.txt" }));
    let journal = rig.dir.path().join("outpost-data/receipts.jsonl");
    let text = std::fs::read_to_string(&journal).unwrap();
    assert!(!text.contains("pimc_leaked_value"), "{text}");
    let receipts = rig.outpost.snapshot().receipts;
    assert_eq!(receipts.len(), 2, "a read leaves no receipt");
    assert!(receipts.iter().all(|r| r.state == pim_outpost::journal::ReceiptState::Completed));
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(std::fs::metadata(&journal).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(std::fs::metadata(journal.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
}
