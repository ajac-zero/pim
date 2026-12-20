//! What the space can ask of this computer over the connection: commands and Stop, files and their conflicts, receipts, coding workspaces.

mod support;

use base64::Engine as _;
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use support::*;

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn pid_in(path: &std::path::Path) -> i32 {
    eventually("a pid file", || std::fs::read_to_string(path).map(|s| !s.trim().is_empty()).unwrap_or(false));
    std::fs::read_to_string(path).unwrap().trim().parse().unwrap()
}

// ---- shell ----

#[test]
fn a_command_runs_in_the_shared_folder_with_the_tools_a_gui_app_would_lack() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    std::fs::create_dir_all(h.workspace.join("sub")).unwrap();
    let ran = conn.ok("c1", "exec", json!({ "command": "pwd; echo \"$PIM_WORKSPACE\"; echo oops >&2; exit 3", "cwd": "/workspace/sub" }));
    assert_eq!((ran["exitCode"].as_i64(), ran["timedOut"].as_bool(), ran["truncated"].as_bool()), (Some(3), Some(false), Some(false)));
    let root = std::fs::canonicalize(&h.workspace).unwrap();
    assert_eq!(ran["stdout"], format!("{}\n{}\n", root.join("sub").display(), root.display()));
    assert_eq!(ran["stderr"], "oops\n");
    assert_eq!(ran["cwd"], root.join("sub").to_string_lossy().as_ref());
    // A cwd outside the folder is refused, and a command with no text is invalid.
    assert_eq!(conn.err("c2", "exec", json!({ "command": "true", "cwd": "/etc" }))["code"], "EACCES");
    assert_eq!(conn.err("c3", "exec", json!({ "command": "  " }))["code"], "EINVAL");
}

#[test]
fn the_login_shell_keeps_the_directories_people_install_tools_in() {
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join(".local/bin");
    std::fs::create_dir_all(&bin).unwrap();
    let tool = bin.join("pim-wire-tool");
    std::fs::write(&tool, "#!/bin/sh\necho from-local-bin\n").unwrap();
    std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
    // The Outpost runs with a GUI app's bare environment: HOME is set, PATH is minimal.
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    let ran = conn.ok("c", "exec", json!({ "command": "pim-wire-tool", "env": { "HOME": home.path().to_string_lossy(), "PATH": "/usr/bin:/bin" } }));
    assert_eq!(ran["stdout"], "from-local-bin\n", "{ran}");
}

#[test]
fn the_outposts_own_token_is_not_in_what_a_command_sees() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    let ran = conn.ok("c", "exec", json!({ "command": "env", "env": { "PIM_COMPUTER_TOKEN": TOKEN, "KEEP_ME": "yes" } }));
    let env = ran["stdout"].as_str().unwrap();
    assert!(env.contains("KEEP_ME=yes") && env.contains("PIM_WORKSPACE="));
    // Only variables of the child's own are looked at: the machine running the tests may mention these words elsewhere.
    assert!(!env.lines().any(|l| l.starts_with("PIM_COMPUTER_TOKEN=") || l.contains(TOKEN)), "the token reached the command");
}

#[test]
fn a_cancel_ends_that_calls_process_group_and_leaves_the_others_running() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    for name in ["a", "b"] {
        conn.send_json(json!({ "type": "call", "id": name, "op": "exec", "args": { "command": format!("echo $$ > {name}.pid; sleep 60 & echo $! > {name}.child; wait") } }));
    }
    let (a, a_child, b, b_child) =
        (pid_in(&h.workspace.join("a.pid")), pid_in(&h.workspace.join("a.child")), pid_in(&h.workspace.join("b.pid")), pid_in(&h.workspace.join("b.child")));
    conn.send_json(json!({ "type": "cancel", "id": "a" }));
    let reply = conn.reply("a");
    assert_eq!(reply["error"]["code"], "ECANCELED");
    eventually("a's whole group to end", || !process_alive(a) && !process_alive(a_child));
    assert!(process_alive(b) && process_alive(b_child), "b is another call's group, and keeps running");
    conn.send_json(json!({ "type": "cancel" }));
    assert_eq!(conn.reply("b")["error"]["code"], "ECANCELED", "a cancel without an id ends every call in flight");
    eventually("b's group to end", || !process_alive(b) && !process_alive(b_child));
}

#[test]
fn stop_ends_only_what_the_outpost_started_and_never_an_unrelated_process() {
    let h = Harness::start();
    // A process of the person's own, in a group of its own, that Stop must never touch.
    let mut bystander = std::process::Command::new("sleep");
    std::os::unix::process::CommandExt::process_group(&mut bystander, 0);
    let mut bystander = bystander.arg("60").spawn().unwrap();
    let (mut conn, _) = h.connect();
    conn.send_json(json!({ "type": "call", "id": "job", "op": "exec", "args": { "command": "echo $$ > job.pid; sleep 60 & echo $! > job.child; wait" } }));
    let (job, child) = (pid_in(&h.workspace.join("job.pid")), pid_in(&h.workspace.join("job.child")));
    let epoch_before = h.outpost.control().epoch();
    let stopped = h.outpost.stop_tasks();
    assert_eq!(stopped.len(), 1);
    assert_eq!(conn.reply("job")["error"]["code"], "ECANCELED");
    eventually("the job's group to end", || !process_alive(job) && !process_alive(child));
    assert!(process_alive(bystander.id() as i32), "an unrelated process is not signalled");
    assert!(h.outpost.control().epoch() > epoch_before, "Stop fences the epoch");
    assert!(h.outpost.snapshot().tasks.is_empty());
    // And the Outpost still works afterwards.
    assert_eq!(conn.ok("again", "exec", json!({ "command": "echo fine" }))["stdout"], "fine\n");
    bystander.kill().unwrap();
    bystander.wait().unwrap();
}

#[test]
fn a_timeout_kills_the_group_and_says_so() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    let ran = conn.ok("c", "exec", json!({ "command": "echo $$ > t.pid; sleep 60", "timeoutMs": 400 }));
    assert_eq!((ran["timedOut"].as_bool(), ran["signal"].as_str()), (Some(true), Some("SIGKILL")));
    eventually("the shell to be gone", || !process_alive(pid_in(&h.workspace.join("t.pid"))));
}

#[test]
fn long_output_is_cut_in_the_middle_and_says_so() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    let ran = conn.ok("c", "exec", json!({ "command": "head -c 5000 /dev/zero | tr '\\0' x; printf TAIL", "maxBytes": 200 }));
    assert_eq!(ran["truncated"], true);
    let out = ran["stdout"].as_str().unwrap();
    assert!(out.contains("[… output cut …]") && out.ends_with("TAIL") && out.len() < 400);
}

// ---- receipts ----

#[test]
fn a_mutating_call_leaves_a_private_receipt_without_its_secrets_and_is_not_run_twice() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    conn.ok("same", "exec", json!({ "command": "echo $((1+1)) > ran.txt; curl --password hunter2 -H 'Authorization: Bearer abcdefghijkl' http://127.0.0.1:1/ >/dev/null 2>&1; true" }));
    let journal = h.dir.path().join("state/receipts.jsonl");
    let text = std::fs::read_to_string(&journal).unwrap();
    assert!(text.lines().count() == 2 && text.contains("\"state\":\"completed\""), "{text}");
    assert!(!text.contains("hunter2") && !text.contains("abcdefghijkl"), "{text}");
    assert_eq!(std::fs::metadata(&journal).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(std::fs::metadata(journal.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
    // The same call id again, as a retry after a reconnect would send it: answered, not run.
    std::fs::remove_file(h.workspace.join("ran.txt")).unwrap();
    let again = conn.err("same", "exec", json!({ "command": "echo again > ran.txt" }));
    assert_eq!(again["code"], "EDUPLICATE");
    assert!(!h.workspace.join("ran.txt").exists());
    // A read leaves no receipt.
    conn.ok("read", "stat", json!({ "path": "/workspace" }));
    assert_eq!(std::fs::read_to_string(&journal).unwrap().lines().count(), 2);
}

// ---- files ----

#[test]
fn a_write_names_the_version_it_replaces_and_a_stale_one_is_a_conflict_the_space_can_read() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    let first = conn.ok("w1", "write", json!({ "path": "/workspace/doc.txt", "data": b64(b"one"), "expectedHash": "absent" }));
    let hash = first["sha256"].as_str().unwrap().to_string();
    let exists = conn.err("w2", "write", json!({ "path": "/workspace/doc.txt", "data": b64(b"clobber"), "expectedHash": "absent" }));
    assert_eq!(exists["code"], "conflict");
    assert_eq!(exists["conflict"]["code"], "exists");
    assert_eq!(exists["conflict"]["currentHash"], hash.as_str());
    conn.ok("w3", "write", json!({ "path": "/workspace/doc.txt", "data": b64(b"two"), "expectedHash": hash }));
    let stale = conn.err("w4", "write", json!({ "path": "/workspace/doc.txt", "data": b64(b"three"), "expectedHash": hash }));
    assert_eq!(stale["conflict"]["code"], "hash_mismatch");
    assert_eq!(stale["conflict"]["expectedHash"], hash.as_str());
    assert_eq!(std::fs::read_to_string(h.workspace.join("doc.txt")).unwrap(), "two");
}

#[test]
fn a_binary_transfer_stages_chunks_beside_the_destination_and_swaps_them_in_whole() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    conn.ok("m", "mkdir", json!({ "path": "/workspace/in", "recursive": true }));
    let payload: Vec<u8> = (0..=255u8).cycle().take(5000).collect();
    let temp = "/workspace/in/.big.bin.pim-transfer-abc.tmp";
    for (i, chunk) in payload.chunks(2048).enumerate() {
        conn.ok(&format!("a{i}"), "write", json!({ "path": temp, "data": b64(chunk), "append": true }));
    }
    assert!(!h.workspace.join("in/big.bin").exists(), "nothing is at the destination until the swap");
    let done = conn.ok("swap", "write", json!({ "path": "/workspace/in/big.bin", "from": temp, "expectedHash": "absent" }));
    assert_eq!(done["size"], 5000);
    assert_eq!(std::fs::read(h.workspace.join("in/big.bin")).unwrap(), payload);
    let sha = conn.ok("stat", "stat", json!({ "path": "/workspace/in/big.bin" }))["sha256"].clone();
    assert_eq!(sha, done["sha256"]);
    assert!(!h.workspace.join("in/.big.bin.pim-transfer-abc.tmp").exists());
}

#[test]
fn a_link_cannot_lead_a_call_out_of_the_shared_folder() {
    let h = Harness::start();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret"), "top secret").unwrap();
    std::os::unix::fs::symlink(outside.path(), h.workspace.join("escape")).unwrap();
    let (mut conn, _) = h.connect();
    for (op, args) in [
        ("read", json!({ "path": "/workspace/escape/secret" })),
        ("write", json!({ "path": "/workspace/escape/new", "data": "" })),
        ("readdir", json!({ "path": "/workspace/escape" })),
        ("grep", json!({ "path": "/workspace/escape", "query": "secret" })),
        ("static_read", json!({ "root": "/workspace/escape", "path": "secret" })),
        ("static_write", json!({ "root": "/workspace", "path": "escape/new", "text": "x", "expectedRevision": "absent" })),
    ] {
        let error = conn.err(&format!("e-{op}"), op, args);
        assert_eq!(error["code"], "EACCES", "{op}: {error}");
    }
    assert!(!outside.path().join("new").exists());
}

#[test]
fn listing_finding_and_searching_answer_in_the_shapes_the_space_reads() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    std::fs::create_dir_all(h.workspace.join("src")).unwrap();
    std::fs::write(h.workspace.join("src/a.rs"), "fn alpha() {}\n").unwrap();
    std::fs::write(h.workspace.join("b.txt"), "alpha beta\n").unwrap();
    let list = conn.ok("l", "readdir", json!({ "path": "/workspace" }));
    assert_eq!(list[0]["name"], "b.txt");
    assert_eq!((list[1]["isDirectory"].as_bool(), list[1]["parentPath"].as_str()), (Some(true), Some("/workspace")));
    let found = conn.ok("f", "find", json!({ "pattern": "**/*.rs" }));
    assert_eq!(found, json!([{ "path": "/workspace/src/a.rs", "type": "file" }]));
    let hits = conn.ok("g", "grep", json!({ "query": "alpha" }));
    assert_eq!(hits.as_array().unwrap().len(), 2);
    assert_eq!(hits[0], json!({ "path": "/workspace/b.txt", "line": 1, "text": "alpha beta" }));
    assert_eq!(conn.ok("u", "unwatch_all", json!({})), Value::Null);
    assert_eq!(conn.err("w", "watch", json!({ "path": "/workspace/b.txt" }))["code"], "ENOSYS");
}

#[test]
fn skills_terminals_apps_and_the_desktop_say_they_are_not_here_in_words_the_space_recognises() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    for (op, args) in [
        ("skills_list", json!({})),
        ("pty_open", json!({})),
        ("app_start", json!({})),
        ("driver", json!({ "tool": "list_apps" })),
        ("screen_open", json!({ "channel": 1 })),
        ("browser_control", json!({})),
    ] {
        let error = conn.err(&format!("n-{op}"), op, args);
        assert_eq!(error["code"], "ENOSYS", "{op}");
    }
    assert_eq!(conn.ok("t", "terminal_read", json!({ "thread": "t" })), json!({ "version": 0, "commands": [] }));
}

// ---- coding workspaces ----

#[test]
fn a_coding_command_streams_its_output_and_one_exit_over_a_channel_of_its_own() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    conn.ok("create", "coding_ws_create", json!({ "sessionId": "thread-1" }));
    conn.ok("write", "coding_ws_write", json!({ "sessionId": "thread-1", "path": "/workspace/in.txt", "offset": 0, "data": b64(b"from the file\n") }));
    assert_eq!(
        conn.ok("open", "coding_ws_exec_open", json!({ "sessionId": "thread-1", "channel": 77, "cmd": ["/bin/cat", "/workspace/in.txt"], "timeoutMs": 20000 })),
        Value::Null
    );
    let mut out = String::new();
    let exit = loop {
        let frame = conn.recv_where(WAIT, |v| v["type"] == "ws_exec" && v["channel"] == 77).expect("a frame");
        match frame["event"]["type"].as_str().unwrap() {
            "stdout" => out.push_str(frame["event"]["data"].as_str().unwrap()),
            "exit" => break frame["event"].clone(),
            _ => {}
        }
    };
    assert_eq!(out, "from the file\n");
    assert_eq!((exit["code"].as_i64(), exit.get("timedOut")), (Some(0), None));
    // A channel in use is not offered twice, and one that ended may be used again.
    conn.ok("again", "coding_ws_exec_open", json!({ "sessionId": "thread-1", "channel": 77, "cmd": ["/bin/true"], "timeoutMs": 20000 }));
}

#[test]
fn stdin_pause_and_close_reach_a_running_coding_command_and_stop_ends_it() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    conn.ok("create", "coding_ws_create", json!({ "sessionId": "thread-2" }));
    conn.ok("open", "coding_ws_exec_open", json!({ "sessionId": "thread-2", "channel": 5, "cmd": ["/bin/cat"], "timeoutMs": 60000 }));
    conn.send_json(json!({ "type": "ws_exec_in", "channel": 5, "data": "ping\n" }));
    let echoed = conn.recv_where(WAIT, |v| v["type"] == "ws_exec" && v["event"]["type"] == "stdout").unwrap();
    assert_eq!(echoed["event"]["data"], "ping\n");
    assert_eq!(h.outpost.snapshot().tasks.len(), 1, "a running coding command is a task Stop can end");
    let epoch = h.outpost.control().epoch();
    h.outpost.stop_tasks();
    let exit = conn.recv_where(WAIT, |v| v["type"] == "ws_exec" && v["event"]["type"] == "exit").unwrap();
    assert_eq!(exit["event"]["signal"], "SIGTERM");
    assert!(h.outpost.control().epoch() > epoch);
    // A command closed by the space ends the same way.
    conn.ok("open2", "coding_ws_exec_open", json!({ "sessionId": "thread-2", "channel": 6, "cmd": ["/bin/cat"], "timeoutMs": 60000 }));
    conn.send_json(json!({ "type": "ws_exec_pause", "channel": 6, "paused": true }));
    conn.send_json(json!({ "type": "ws_exec_close", "channel": 6 }));
    let exit = conn.recv_where(WAIT, |v| v["type"] == "ws_exec" && v["channel"] == 6 && v["event"]["type"] == "exit").unwrap();
    assert_eq!(exit["event"]["type"], "exit");
}

#[test]
fn coding_calls_obey_pause_and_a_frozen_session_refuses_what_changes_it() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    conn.ok("c", "coding_ws_create", json!({ "sessionId": "thread-3" }));
    let freeze = conn.ok("q", "coding_ws_quiesce", json!({ "sessionId": "thread-3" }));
    let token = freeze["token"].as_str().unwrap();
    assert_eq!(conn.err("w", "coding_ws_write", json!({ "sessionId": "thread-3", "path": "a", "data": "", "quiesceToken": token }))["code"], "session_frozen");
    assert_eq!(conn.ok("s", "coding_ws_stat", json!({ "sessionId": "thread-3", "path": "", "quiesceToken": token }))["type"], "dir");
    conn.ok("u", "coding_ws_unfreeze", json!({ "sessionId": "thread-3", "quiesceToken": token }));
    h.outpost.pause();
    assert_eq!(conn.err("p", "coding_ws_list_sessions", json!({}))["code"], "EPAUSED");
}
