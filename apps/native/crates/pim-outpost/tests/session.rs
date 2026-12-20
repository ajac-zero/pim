//! The Outpost over a real WebSocket, against a fake space on loopback: the wire protocol, the credential in a header, reconnecting with a
//! growing wait, the session epoch, Pause, Stop, and what a closed connection ends. Nothing here touches the host's Keychain or a real Pim.

use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::symlink;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use pim_client::ServerUrl;
use pim_outpost::control::group_alive;
use pim_outpost::credentials::DeviceCredentials;
use pim_outpost::engine::EngineConfig;
use pim_outpost::events::{ConnectionState, Event};
use pim_outpost::outpost::Outpost;
use pim_outpost::protocol::triggers_frame;
use pim_outpost::session::SessionConfig;
use pim_outpost::triggers::{Limits, binding_of, grant_scope_hash, source_config_hash};
use serde_json::{Value, json};
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::{Message, WebSocket};

const TOKEN: &str = "pimc_o_abcdefghijklmnopqrstuvwx_secretvalue-1";
const SECOND: Duration = Duration::from_secs(1);

// ---- a fake space ----

struct Space {
    listener: TcpListener,
    port: u16,
}

struct Seen {
    path: String,
    authorization: Option<String>,
}

struct Conn {
    ws: WebSocket<TcpStream>,
    seen: Seen,
    pings: usize,
}

impl Space {
    fn new() -> Space {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        Space { listener, port }
    }

    fn stream(&self, timeout: Duration) -> Option<TcpStream> {
        let end = Instant::now() + timeout;
        while Instant::now() < end {
            match self.listener.accept() {
                Ok((stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                    return Some(stream);
                }
                Err(_) => std::thread::sleep(Duration::from_millis(5)),
            }
        }
        None
    }

    /// The next connection, upgraded, with what its request said.
    fn accept(&self, timeout: Duration) -> Option<Conn> {
        let stream = self.stream(timeout)?;
        let seen = Arc::new(Mutex::new(None));
        let record = seen.clone();
        let ws = tungstenite::accept_hdr(stream, move |request: &Request, response: Response| {
            *record.lock().unwrap() = Some(Seen {
                path: request.uri().path().to_string(),
                authorization: request.headers().get("authorization").and_then(|v| v.to_str().ok()).map(str::to_string),
            });
            Ok(response)
        })
        .ok()?;
        let seen = seen.lock().unwrap().take()?;
        Some(Conn { ws, seen, pings: 0 })
    }

    /// The next connection, turned away with this status before it opens.
    fn refuse(&self, timeout: Duration, status: u16) -> bool {
        let Some(stream) = self.stream(timeout) else { return false };
        let _ = tungstenite::accept_hdr(stream, move |_: &Request, _: Response| {
            let mut refusal = ErrorResponse::new(None);
            *refusal.status_mut() = tungstenite::http::StatusCode::from_u16(status).unwrap();
            Err(refusal)
        });
        true
    }
}

impl Conn {
    fn send(&mut self, value: &Value) {
        self.ws.send(Message::text(value.to_string())).unwrap();
    }

    /// Reads frames until one matches (answering `ping` with `pong` as the space does), or the time is up, or the connection ends.
    fn until(&mut self, timeout: Duration, matches: impl Fn(&Value) -> bool) -> Option<Value> {
        let end = Instant::now() + timeout;
        self.ws.get_mut().set_read_timeout(Some(Duration::from_millis(25))).unwrap();
        while Instant::now() < end {
            match self.ws.read() {
                Ok(Message::Text(text)) => {
                    if text.as_str() == "ping" {
                        self.pings += 1;
                        let _ = self.ws.send(Message::text("pong"));
                        continue;
                    }
                    let value: Value = serde_json::from_str(text.as_str()).unwrap();
                    if matches(&value) {
                        return Some(value);
                    }
                }
                Ok(Message::Close(_)) => return None,
                Ok(_) => {}
                Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
                Err(_) => return None,
            }
        }
        None
    }

    fn hello(&mut self) -> Value {
        self.until(Duration::from_secs(10), |v| v["type"] == "hello").expect("a hello")
    }

    /// Makes a call and waits for its reply.
    fn call(&mut self, id: &str, op: &str, args: Value) -> Value {
        self.send(&json!({ "type": "call", "id": id, "op": op, "args": args }));
        self.reply(id)
    }

    fn reply(&mut self, id: &str) -> Value {
        let wanted = id.to_string();
        self.until(Duration::from_secs(15), move |v| v["type"] == "reply" && v["id"] == wanted.as_str()).unwrap_or_else(|| panic!("no reply to {id}"))
    }

    /// Reads until the client's close frame, and gives its code.
    fn close_code(&mut self, timeout: Duration) -> Option<u16> {
        let end = Instant::now() + timeout;
        self.ws.get_mut().set_read_timeout(Some(Duration::from_millis(25))).unwrap();
        while Instant::now() < end {
            match self.ws.read() {
                Ok(Message::Close(frame)) => return frame.map(|f| u16::from(f.code)),
                Ok(_) => {}
                Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
                Err(_) => return None,
            }
        }
        None
    }
}

// ---- the Outpost under test ----

struct Fixture {
    dir: tempfile::TempDir,
    root: PathBuf,
    space: Space,
    outpost: Outpost,
    events: Receiver<Event>,
}

fn quick() -> SessionConfig {
    SessionConfig {
        backoff_min: Duration::from_millis(50),
        backoff_max: Duration::from_millis(200),
        ping_interval: Duration::from_millis(100),
        poll: Duration::from_millis(10),
        connect_timeout: SECOND,
    }
}

fn fixture(session: SessionConfig) -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap().join("pim");
    std::fs::create_dir(&root).unwrap();
    let space = Space::new();
    let server = ServerUrl::parse(&format!("http://127.0.0.1:{}", space.port)).unwrap();
    let mut config = EngineConfig::new(DeviceCredentials::new(&server, "cmp_1", "Test Mac", TOKEN), dir.path().join("state"));
    config.root = Some(root.clone());
    config.kill_grace = Duration::from_millis(100);
    config.triggers = Limits { kill_grace: Duration::from_millis(100), ..Limits::default() };
    let outpost = Outpost::start(config, session).unwrap();
    let events = outpost.subscribe();
    Fixture { dir, root, space, outpost, events }
}

fn connected(f: &Fixture) -> (Conn, Value) {
    let mut conn = f.space.accept(Duration::from_secs(10)).expect("the Outpost connects");
    let hello = conn.hello();
    (conn, hello)
}

fn wait_event(events: &Receiver<Event>, timeout: Duration, matches: impl Fn(&Event) -> bool) -> Option<Event> {
    let end = Instant::now() + timeout;
    while Instant::now() < end {
        if let Ok(event) = events.recv_timeout(Duration::from_millis(25))
            && matches(&event)
        {
            return Some(event);
        }
    }
    None
}

fn eventually(timeout: Duration, check: impl Fn() -> bool) -> bool {
    let end = Instant::now() + timeout;
    while Instant::now() < end {
        if check() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    check()
}

fn read_pid(path: &Path) -> Option<i32> {
    std::fs::read_to_string(path).ok().and_then(|s| s.trim().parse().ok())
}

/// Ended, or a zombie waiting to be reaped.
fn process_gone(pid: i32) -> bool {
    eventually(Duration::from_secs(5), || {
        // SAFETY: signal 0 only asks whether the process exists.
        let exists = unsafe { libc::kill(pid, 0) } == 0;
        let zombie = Command::new("ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim_start().starts_with('Z'))
            .unwrap_or(false);
        !exists || zombie
    })
}

fn code_of(reply: &Value) -> Option<&str> {
    reply["error"]["code"].as_str()
}

fn b64(text: &str) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(text)
}

// ---- the tests ----

#[test]
fn it_connects_with_the_device_token_in_a_header_says_hello_and_pings() {
    let f = fixture(quick());
    let (mut conn, hello) = connected(&f);
    assert_eq!(conn.seen.path, "/api/computer/connect");
    assert_eq!(conn.seen.authorization.as_deref(), Some(format!("Bearer {TOKEN}").as_str()), "the token goes in a header, never in the address");
    assert_eq!(hello["version"], 2);
    assert!(hello["agent"].as_str().unwrap().starts_with("pim-outpost/"));
    assert_eq!((hello["epoch"].clone(), hello["availability"].clone()), (json!(1), json!("online")));
    assert_eq!(hello["root"], f.root.to_str().unwrap());
    let caps = &hello["capabilities"];
    assert_eq!(
        (caps["files"]["status"].clone(), caps["exec"]["status"].clone(), caps["coding_ws"]["status"].clone(), caps["triggers"]["status"].clone()),
        (json!("enabled"), json!("enabled"), json!("enabled"), json!("enabled"))
    );
    assert_eq!(
        (caps["desktop_control"]["status"].clone(), caps["terminal"]["status"].clone(), caps["apps"]["status"].clone()),
        (json!("unsupported"), json!("unsupported"), json!("unsupported"))
    );
    assert!(caps["desktop_control"]["reason"].is_string(), "what it cannot do says why");

    conn.until(Duration::from_millis(600), |_| false);
    assert!(conn.pings >= 2, "pings keep the connection through proxies: {}", conn.pings);
    assert!(eventually(5 * SECOND, || matches!(f.outpost.snapshot().connection, ConnectionState::Connected { session: 1, .. })));
    assert_eq!(f.outpost.snapshot().availability, pim_outpost::control::Availability::Online);

    // A clean shutdown says goodbye with a normal close.
    f.outpost.shutdown();
    assert_eq!(conn.close_code(5 * SECOND), Some(1000));
    assert!(matches!(f.outpost.snapshot().connection, ConnectionState::Stopped));
}

#[test]
fn files_and_commands_answer_calls_with_conflicts_and_receipts() {
    use std::os::unix::fs::PermissionsExt;
    let f = fixture(quick());
    let (mut conn, _) = connected(&f);

    let written = conn.call("c1", "write", json!({ "path": "/workspace/a.txt", "data": b64("v1") }));
    let hash = written["result"]["sha256"].as_str().unwrap().to_string();
    assert_eq!(std::fs::read_to_string(f.root.join("a.txt")).unwrap(), "v1");
    let stale = conn.call("c2", "write", json!({ "path": "/workspace/a.txt", "data": b64("v2"), "expectedHash": "0".repeat(64) }));
    assert_eq!(code_of(&stale), Some("conflict"));
    assert_eq!(stale["error"]["conflict"]["code"], "hash_mismatch");
    assert_eq!(stale["error"]["conflict"]["currentHash"], hash.as_str());
    assert_eq!(std::fs::read_to_string(f.root.join("a.txt")).unwrap(), "v1", "the loser changed nothing");
    let won = conn.call("c3", "write", json!({ "path": "/workspace/a.txt", "data": b64("v3"), "expectedHash": hash }));
    assert_eq!(won["result"]["size"], 2);
    assert_eq!(conn.call("c4", "read", json!({ "path": "/workspace/a.txt" }))["result"]["data"], b64("v3").as_str());

    // A link out of the folder is refused over the wire too.
    let outside = f.dir.path().join("secret.txt");
    std::fs::write(&outside, "outside").unwrap();
    symlink(&outside, f.root.join("link")).unwrap();
    assert_eq!(code_of(&conn.call("c5", "read", json!({ "path": "/workspace/link" }))), Some("EACCES"));
    assert_eq!(code_of(&conn.call("c6", "read", json!({ "path": "/etc/passwd" }))), Some("EACCES"));

    // A command runs in the granted folder and its output comes back whole.
    let ran = conn.call("c7", "exec", json!({ "command": "echo \"$PIM_WORKSPACE\"; pwd; echo err >&2; exit 4", "operationId": "op-1" }));
    assert_eq!(ran["result"]["exitCode"], 4);
    assert_eq!(ran["result"]["stdout"], format!("{}\n{}\n", f.root.display(), f.root.display()).as_str());
    assert_eq!(ran["result"]["stderr"], "err\n");
    assert_eq!(code_of(&conn.call("c8", "nonsense", json!({}))), Some("ENOSYS"));
    assert_eq!(conn.call("c9", "ping", json!({}))["result"], Value::Null);

    // The same operation does not run twice; its receipt says so; and no secret reaches the journal.
    let again = conn.call("c10", "exec", json!({ "command": "echo twice", "operationId": "op-1" }));
    assert_eq!(code_of(&again), Some("EDUPLICATE"));
    conn.call("c11", "exec", json!({ "command": "echo run --password hunter22", "operationId": "op-2" }));
    let receipts = f.outpost.receipts(10);
    assert!(receipts.iter().any(|r| r.operation_id == "op-1" && r.state == pim_outpost::journal::ReceiptState::Completed));
    let journal = f.dir.path().join("state/receipts/receipts.jsonl");
    assert_eq!(std::fs::metadata(&journal).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(std::fs::metadata(journal.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
    assert!(!std::fs::read_to_string(&journal).unwrap().contains("hunter22"));
    f.outpost.shutdown();
}

#[test]
fn pause_is_told_to_the_space_refuses_calls_and_resume_undoes_it() {
    let f = fixture(quick());
    let (mut conn, hello) = connected(&f);
    f.outpost.pause();
    let update = conn.until(5 * SECOND, |v| v["type"] == "capabilities_update").expect("the space is told at once");
    assert_eq!(update["availability"], "paused");
    assert_eq!(update["epoch"].as_u64().unwrap(), hello["epoch"].as_u64().unwrap() + 1);
    assert_eq!(update["capabilities"]["exec"]["status"], "temporarily_unavailable");
    assert_eq!(update["capabilities"]["desktop_control"]["status"], "unsupported", "what this build cannot do stays said as it is");

    let refused = conn.call("c1", "exec", json!({ "command": "echo nope > marker" }));
    assert_eq!(code_of(&refused), Some("EPAUSED"));
    assert_eq!(code_of(&conn.call("c2", "write", json!({ "path": "/workspace/w", "data": "" }))), Some("EPAUSED"));
    assert_eq!(
        code_of(&conn.call("c3", "coding_ws_create", json!({ "sessionId": "s1" }))),
        Some("EPAUSED"),
        "coding commands run as this user, so a pause governs them too"
    );
    assert!(!f.root.join("marker").exists() && !f.root.join("w").exists());
    assert_eq!(conn.call("c4", "ping", json!({}))["result"], Value::Null, "a ping touches nothing");

    f.outpost.resume();
    assert_eq!(
        conn.until(5 * SECOND, |v| v["type"] == "capabilities_update" && v["availability"] == "online").unwrap()["capabilities"]["exec"]["status"],
        "enabled"
    );
    assert_eq!(conn.call("c5", "exec", json!({ "command": "echo back" }))["result"]["stdout"], "back\n");
    f.outpost.shutdown();
}

#[test]
fn a_local_revocation_is_told_and_beats_the_space() {
    let f = fixture(quick());
    let (mut conn, _) = connected(&f);
    f.outpost.revoke(pim_outpost::control::Capability::Files);
    let update = conn.until(5 * SECOND, |v| v["type"] == "capabilities_update").unwrap();
    assert_eq!(update["capabilities"]["files"]["status"], "permission_blocked");
    assert_eq!(update["capabilities"]["exec"]["status"], "enabled");
    assert_eq!(code_of(&conn.call("c1", "read", json!({ "path": "/workspace/a" }))), Some("EACCES"));
    assert_eq!(conn.call("c2", "exec", json!({ "command": "echo ok" }))["result"]["exitCode"], 0);
    f.outpost.shutdown();
}

#[test]
fn a_reconnect_never_goes_back_in_epoch_and_stale_calls_are_refused() {
    let f = fixture(quick());
    let (mut first, hello) = connected(&f);
    let before = hello["epoch"].as_u64().unwrap();
    f.outpost.pause();
    f.outpost.resume();
    first.until(5 * SECOND, |v| v["type"] == "capabilities_update" && v["availability"] == "online").unwrap();
    drop(first);

    let (mut second, hello) = connected(&f);
    let now = hello["epoch"].as_u64().unwrap();
    assert_eq!(now, before + 2, "pause and resume each moved it, and the new connection says where it is, not where it began");
    let stale = second.call("c1", "stat", json!({ "path": "/workspace", "expectedEpoch": before }));
    assert_eq!(code_of(&stale), Some("ESTALE"));
    assert!(stale["error"]["message"].as_str().unwrap().contains(&now.to_string()));
    assert!(second.call("c2", "stat", json!({ "path": "/workspace", "expectedEpoch": now }))["result"]["isDirectory"].as_bool().unwrap());
    assert_eq!(
        code_of(&second.call("c3", "stat", json!({ "path": "/workspace", "outpostId": "cmp_other" }))),
        Some("EACCES"),
        "a call bound to another Outpost is not this one's"
    );
    assert!(eventually(5 * SECOND, || matches!(f.outpost.snapshot().connection, ConnectionState::Connected { session: 2, .. })));
    f.outpost.shutdown();
}

#[test]
fn stop_ends_the_running_commands_group_and_nothing_else_and_fences_what_was_queued() {
    let f = fixture(quick());
    let (mut conn, _) = connected(&f);
    // The person's own program, in a group of its own.
    let mut bystander = Command::new("sleep");
    bystander.arg("30").process_group(0);
    let mut bystander = bystander.spawn().unwrap();
    let bystander_group = bystander.id() as i32;

    let pidfile = f.dir.path().join("worker.pid");
    conn.send(&json!({ "type": "call", "id": "c1", "op": "exec", "args": { "command": format!("sleep 30 & echo $! > {}; wait", pidfile.display()) } }));
    assert!(eventually(10 * SECOND, || read_pid(&pidfile).is_some()), "the command started");
    let worker = read_pid(&pidfile).unwrap();
    assert_eq!(f.outpost.snapshot().tasks.len(), 1);
    let epoch = f.outpost.snapshot().epoch;

    let stopped = f.outpost.stop_current_tasks();
    assert_eq!(stopped.stopped_task_ids.len(), 1);
    assert_eq!(stopped.epoch, epoch + 1);
    assert_eq!(code_of(&conn.reply("c1")), Some("ECANCELED"));
    assert!(process_gone(worker), "what the command started ended with it");
    assert!(group_alive(bystander_group), "an unrelated process group is left alone");
    assert!(f.outpost.snapshot().tasks.is_empty());
    // A follow-up the space made against the old state is stale.
    assert_eq!(code_of(&conn.call("c2", "exec", json!({ "command": "true", "expectedEpoch": epoch }))), Some("ESTALE"));
    assert_eq!(
        conn.call("c3", "exec", json!({ "command": "true", "expectedEpoch": epoch + 1 }))["result"]["exitCode"],
        0,
        "and the Outpost works again at once"
    );
    bystander.kill().unwrap();
    bystander.wait().unwrap();
    f.outpost.shutdown();
}

#[test]
fn the_space_cancelling_a_call_ends_that_command_only() {
    let f = fixture(quick());
    let (mut conn, _) = connected(&f);
    let (a, b) = (f.dir.path().join("a.pid"), f.dir.path().join("b.pid"));
    for (id, file) in [("c1", &a), ("c2", &b)] {
        conn.send(&json!({ "type": "call", "id": id, "op": "exec", "args": { "command": format!("echo $$ > {}; sleep 30", file.display()) } }));
    }
    assert!(eventually(10 * SECOND, || read_pid(&a).is_some() && read_pid(&b).is_some()));
    conn.send(&json!({ "type": "cancel", "id": "c1" }));
    assert_eq!(code_of(&conn.reply("c1")), Some("ECANCELED"));
    assert!(process_gone(read_pid(&a).unwrap()));
    // SAFETY: signal 0 only asks whether the process exists.
    assert_eq!(unsafe { libc::kill(read_pid(&b).unwrap(), 0) }, 0, "the other call is still running");
    conn.send(&json!({ "type": "abort" }));
    assert_eq!(code_of(&conn.reply("c2")), Some("ECANCELED"));
    assert!(process_gone(read_pid(&b).unwrap()));
    f.outpost.shutdown();
}

#[test]
fn a_lost_connection_ends_what_it_started_and_the_next_one_hears_nothing_of_it() {
    let f = fixture(quick());
    let (mut conn, _) = connected(&f);
    let pidfile = f.dir.path().join("worker.pid");
    conn.send(&json!({ "type": "call", "id": "c1", "op": "exec", "args": { "command": format!("echo $$ > {}; sleep 30", pidfile.display()) } }));
    assert!(eventually(10 * SECOND, || read_pid(&pidfile).is_some()));
    let worker = read_pid(&pidfile).unwrap();
    drop(conn);
    assert!(process_gone(worker), "the command did not outlive its connection");
    let (mut next, _) = connected(&f);
    assert!(next.until(Duration::from_millis(700), |v| v["type"] == "reply").is_none(), "nothing answers on a later connection for a call of an earlier one");
    f.outpost.shutdown();
}

#[test]
fn a_streamed_coding_command_runs_in_its_session_and_a_close_ends_it() {
    let f = fixture(quick());
    let (mut conn, _) = connected(&f);
    assert!(conn.call("c1", "coding_ws_create", json!({ "sessionId": "s1" }))["result"]["sessionId"] == "s1");
    assert!(conn.call("c2", "coding_ws_write", json!({ "sessionId": "s1", "path": "hello.txt", "data": b64("hi there") })).get("error").is_none());
    assert_eq!(
        conn.call("c3", "coding_ws_read", json!({ "sessionId": "s1", "path": "hello.txt", "offset": 3, "length": 100 }))["result"]["data"],
        b64("there").as_str()
    );

    // Output arrives as `ws_exec` frames on the channel the space numbered, then exactly one exit.
    assert_eq!(
        conn.call(
            "c4",
            "coding_ws_exec_open",
            json!({ "sessionId": "s1", "channel": 7, "cmd": ["/bin/sh", "-c", "cat hello.txt; echo; echo err >&2; exit 3"] })
        )["result"],
        Value::Null
    );
    let mut out = String::new();
    let exit = loop {
        let frame = conn.until(10 * SECOND, |v| v["type"] == "ws_exec" && v["channel"] == 7).expect("the command's frames");
        match frame["event"]["type"].as_str().unwrap() {
            "exit" => break frame["event"].clone(),
            "stdout" => out.push_str(frame["event"]["data"].as_str().unwrap()),
            _ => {}
        }
    };
    assert_eq!(out, "hi there\n");
    assert_eq!(exit["code"], 3);
    assert_eq!(code_of(&conn.call("c5", "coding_ws_exec_open", json!({ "sessionId": "s1", "channel": 0, "cmd": ["true"] }))), Some("EINVAL"));

    // Standard input goes in by frames, and the space's close ends the command's group.
    let pidfile = f.dir.path().join("coding.pid");
    conn.call(
        "c6",
        "coding_ws_exec_open",
        json!({ "sessionId": "s1", "channel": 8, "cmd": ["/bin/sh", "-c", format!("echo $$ > {}; cat; sleep 30", pidfile.display())] }),
    );
    assert!(eventually(10 * SECOND, || read_pid(&pidfile).is_some()));
    conn.send(&json!({ "type": "ws_exec_in", "channel": 8, "data": "ping\n" }));
    let echoed = conn.until(10 * SECOND, |v| v["type"] == "ws_exec" && v["channel"] == 8 && v["event"]["data"] == "ping\n");
    assert!(echoed.is_some(), "stdin reached the command");
    conn.send(&json!({ "type": "ws_exec_close", "channel": 8 }));
    let exit = conn.until(10 * SECOND, |v| v["type"] == "ws_exec" && v["channel"] == 8 && v["event"]["type"] == "exit").expect("an exit");
    assert_eq!(exit["event"]["signal"], "SIGTERM");
    assert!(process_gone(read_pid(&pidfile).unwrap()));
    f.outpost.shutdown();
}

#[test]
fn a_stop_ends_a_streamed_coding_command_too() {
    let f = fixture(quick());
    let (mut conn, _) = connected(&f);
    conn.call("c1", "coding_ws_create", json!({ "sessionId": "s1" }));
    conn.call("c2", "coding_ws_exec_open", json!({ "sessionId": "s1", "channel": 9, "cmd": ["/bin/sleep", "30"] }));
    assert!(eventually(5 * SECOND, || !f.outpost.snapshot().tasks.is_empty()));
    f.outpost.stop_current_tasks();
    let exit = conn.until(10 * SECOND, |v| v["type"] == "ws_exec" && v["event"]["type"] == "exit").expect("the command ended");
    assert_eq!(exit["event"]["signal"], "SIGTERM");
    assert!(eventually(5 * SECOND, || f.outpost.snapshot().tasks.is_empty()));
    f.outpost.shutdown();
}

#[test]
fn another_computer_taking_the_credential_stops_this_one_for_good() {
    let f = fixture(quick());
    let (mut conn, _) = connected(&f);
    conn.ws.close(Some(tungstenite::protocol::CloseFrame { code: 4409u16.into(), reason: "replaced".into() })).unwrap();
    assert!(wait_event(&f.events, 10 * SECOND, |e| matches!(e, Event::Connection(ConnectionState::Replaced))).is_some());
    assert!(f.space.accept(Duration::from_millis(800)).is_none(), "it does not connect again");
    assert!(matches!(f.outpost.snapshot().connection, ConnectionState::Replaced));
    f.outpost.shutdown();
}

#[test]
fn a_refused_credential_is_reported_and_retried_with_a_growing_wait_that_a_good_connection_resets() {
    let session = SessionConfig {
        backoff_min: Duration::from_millis(150),
        backoff_max: Duration::from_millis(600),
        ping_interval: Duration::from_secs(30),
        poll: Duration::from_millis(10),
        connect_timeout: SECOND,
    };
    let f = fixture(session);
    let mut at = Vec::new();
    for _ in 0..5 {
        assert!(f.space.refuse(10 * SECOND, 401));
        at.push(Instant::now());
    }
    assert!(wait_event(&f.events, SECOND, |e| matches!(e, Event::Connection(ConnectionState::Refused { status: 401 }))).is_some());
    let gaps: Vec<u128> = at.windows(2).map(|w| (w[1] - w[0]).as_millis()).collect();
    // The wait doubles (150, 300, 600) and stops at its ceiling.
    assert!(gaps[0] >= 130 && gaps[0] < 450, "{gaps:?}");
    assert!(gaps[1] >= 270 && gaps[1] < 800, "{gaps:?}");
    assert!(gaps[2] >= 550 && gaps[2] < 1200, "{gaps:?}");
    assert!(gaps[3] >= 550 && gaps[3] < 1200, "it stays at the ceiling: {gaps:?}");

    // A connection that opens makes the next loss start over at the shortest wait.
    let (conn, _) = connected(&f);
    let lost = Instant::now();
    drop(conn);
    let (_again, _) = connected(&f);
    assert!(lost.elapsed() < Duration::from_millis(520), "the wait was reset, not 600 ms: {:?}", lost.elapsed());
    f.outpost.shutdown();
}

#[test]
fn triggers_run_over_the_same_connection_and_wait_for_the_ack() {
    let mut f = fixture(quick());
    let (mut conn, _) = connected(&f);
    let binding = binding_of(TOKEN).unwrap();
    let hello =
        conn.until(10 * SECOND, |v| v["type"] == "triggers" && v["frame"]["type"] == "hello").expect("the runtime says hello inside the envelope")["frame"]
            .clone();
    assert_eq!(hello["runtimeId"], binding.runtime_id.as_str());
    let connection_id = hello["connectionId"].as_str().unwrap().to_string();

    let source = json!({ "kind": "stream", "command": "echo '{\"n\":1}'; sleep 30", "cwd": null });
    let config_hash = source_config_hash(&source);
    let scope = grant_scope_hash(&binding.space, &binding.runtime_id, "trg_1", "trg_1#1", &config_hash, "tgr_1");
    let reconcile = json!({
        "protocol": "triggers.v1", "type": "reconcile", "binding": { "space": binding.space, "runtimeId": binding.runtime_id },
        "connectionId": connection_id, "serverEpoch": 1, "desiredRevision": 1, "leaseMs": 30_000,
        "sources": [{ "triggerId": "trg_1", "sourceId": "trg_1#1", "revision": 1, "generation": 1, "configHash": config_hash, "source": source,
                      "grant": { "grantRef": "tgr_1", "scopeHash": scope }, "checkpoint": Value::Null }],
    });
    conn.ws.send(Message::text(triggers_frame(&reconcile))).unwrap();
    let observed = conn.until(10 * SECOND, |v| v["type"] == "triggers" && v["frame"]["type"] == "observation").expect("an observation")["frame"].clone();
    assert_eq!((observed["data"].clone(), observed["triggerId"].clone(), observed["serverEpoch"].clone()), (json!({ "n": 1 }), json!("trg_1"), json!(1)));
    assert_eq!(f.outpost.snapshot().running_triggers, ["trg_1"]);
    assert_eq!(f.outpost.snapshot().pending_observations, 1, "kept until the space has it");
    let ack = json!({ "protocol": "triggers.v1", "type": "ack", "connectionId": connection_id, "serverEpoch": 1, "durable": true,
        "results": [{ "sequence": observed["sequence"], "eventId": observed["eventId"], "result": "accepted", "reason": Value::Null, "retryAfterMs": Value::Null }] });
    conn.ws.send(Message::text(triggers_frame(&ack))).unwrap();
    assert!(eventually(5 * SECOND, || f.outpost.snapshot().pending_observations == 0));

    // A pause stops the observers; resuming starts them again while the lease holds.
    f.outpost.pause();
    assert!(eventually(5 * SECOND, || f.outpost.snapshot().running_triggers.is_empty()));
    f.outpost.resume();
    assert!(eventually(5 * SECOND, || f.outpost.snapshot().running_triggers == ["trg_1"]));
    f.events = f.outpost.subscribe();
    f.outpost.shutdown();
    assert!(f.outpost.snapshot().running_triggers.is_empty());
}
