//! `triggers.v1` on this computer: consent, generations, epochs, leases, the spool across a restart, and the frames over the connection.

mod support;

use std::path::Path;
use std::sync::mpsc::{Receiver, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use pim_outpost::triggers::hash::{GrantScope, binding_of_token, grant_scope_hash, runtime_id_of_token};
use pim_outpost::triggers::{ENVELOPE_BYTES, Limits, TRIGGERS_ENVELOPE, TriggersHost, source_config_hash};
use serde_json::{Value, json};
use support::*;

fn envelope(frame: &Value) -> String {
    format!("{TRIGGERS_ENVELOPE}{frame}}}")
}

fn limits() -> Limits {
    let mut l =
        Limits { resend_after: Duration::from_millis(200), max_resend: Duration::from_millis(400), stop_timeout: Duration::from_secs(5), ..Limits::default() };
    l.source.min_interval = Duration::from_millis(50);
    l.source.min_deadline = Duration::from_millis(100);
    l.source.kill_grace = Duration::from_millis(200);
    l
}

/// One trigger's source as the space reconciles it, with a grant that consents to exactly it.
fn desired(trigger: &str, generation: i64, source: Value) -> Value {
    let binding = binding_of_token(TOKEN).unwrap();
    let source_id = format!("{trigger}#{generation}");
    let config_hash = source_config_hash(&source);
    let grant_ref = "tgr_1";
    let scope_hash = grant_scope_hash(&GrantScope {
        space: &binding.space,
        runtime_id: &binding.runtime_id,
        trigger_id: trigger,
        source_id: &source_id,
        config_hash: &config_hash,
        grant_ref,
    });
    json!({ "triggerId": trigger, "sourceId": source_id, "revision": generation, "generation": generation, "configHash": config_hash, "source": source, "grant": { "grantRef": grant_ref, "scopeHash": scope_hash }, "checkpoint": null })
}

fn reconcile(connection: &str, epoch: u64, revision: u64, lease_ms: u64, sources: Vec<Value>) -> Value {
    let binding = binding_of_token(TOKEN).unwrap();
    json!({ "protocol": "triggers.v1", "type": "reconcile", "binding": { "space": binding.space, "runtimeId": binding.runtime_id }, "connectionId": connection, "serverEpoch": epoch, "desiredRevision": revision, "leaseMs": lease_ms, "sources": sources })
}

fn ack(connection: &str, epoch: u64, frame: &Value, result: &str) -> Value {
    json!({ "protocol": "triggers.v1", "type": "ack", "connectionId": connection, "serverEpoch": epoch, "durable": true, "results": [{ "sequence": frame["sequence"], "eventId": frame["eventId"], "result": result, "reason": null, "retryAfterMs": null }] })
}

fn stream(command: &str) -> Value {
    json!({ "kind": "stream", "command": command, "cwd": null })
}

fn poll(command: &str, interval_ms: u64, deadline_ms: u64) -> Value {
    json!({ "kind": "poll", "command": command, "cwd": null, "intervalMs": interval_ms, "deadlineMs": deadline_ms })
}

struct Rig {
    host: TriggersHost,
    rx: Receiver<Value>,
    connection: String,
    _dir: tempfile::TempDir,
    cwd: std::path::PathBuf,
    hello: Value,
}

fn open_host(state: &Path, cwd: &Path) -> TriggersHost {
    TriggersHost::start(TOKEN, state, cwd.to_path_buf(), limits(), Arc::new(|_| {})).unwrap().expect("the token binds to a space")
}

fn attach(host: &TriggersHost) -> (Receiver<Value>, Value) {
    let (tx, rx) = channel::<Value>();
    let tx = Mutex::new(tx);
    host.attach(Arc::new(move |text: String| {
        let inner = text.strip_prefix(TRIGGERS_ENVELOPE).and_then(|r| r.strip_suffix('}')).expect("every frame is in the envelope");
        assert!(text.len() <= 64 * 1024, "within the frame bound");
        let _ = tx.lock().unwrap().send(serde_json::from_str(inner).unwrap());
        true
    }));
    let hello = rx.recv_timeout(WAIT).expect("a hello");
    assert_eq!(hello["type"], "hello");
    (rx, hello)
}

impl Rig {
    fn start() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let host = open_host(&dir.path().join("state"), &cwd);
        let (rx, hello) = attach(&host);
        let connection = hello["connectionId"].as_str().unwrap().to_string();
        Rig { host, rx, connection, _dir: dir, cwd, hello }
    }

    fn send(&self, frame: Value) {
        assert!(self.host.receive(&envelope(&frame)));
    }

    /// The next frame satisfying `want` within the wait; the others go by.
    fn next(&self, what: &str, mut want: impl FnMut(&Value) -> bool) -> Value {
        let deadline = Instant::now() + WAIT;
        while Instant::now() < deadline {
            if let Ok(f) = self.rx.recv_timeout(Duration::from_millis(100))
                && want(&f)
            {
                return f;
            }
        }
        panic!("timed out waiting for {what}");
    }

    fn of_type(&self, kind: &'static str) -> Value {
        self.next(kind, |f| f["type"] == kind)
    }

    /// Everything that arrives in `duration`.
    fn collect(&self, duration: Duration) -> Vec<Value> {
        let deadline = Instant::now() + duration;
        let mut out = Vec::new();
        while Instant::now() < deadline {
            if let Ok(f) = self.rx.recv_timeout(Duration::from_millis(50)) {
                out.push(f);
            }
        }
        out
    }

    fn sources(&self, reconciled: &Value) -> Vec<(String, String)> {
        reconciled["sources"].as_array().unwrap().iter().map(|s| (s["triggerId"].as_str().unwrap().into(), s["state"].as_str().unwrap().into())).collect()
    }
}

#[test]
fn it_says_hello_with_the_runtime_of_its_token_and_nothing_else_until_reconciled() {
    let rig = Rig::start();
    assert_eq!(rig.hello["runtimeId"], runtime_id_of_token(TOKEN).as_str());
    assert_eq!((rig.hello["protocol"].as_str(), rig.hello["lastEpoch"].is_null(), rig.hello["pending"].as_u64()), (Some("triggers.v1"), true, Some(0)));
    assert!(rig.collect(Duration::from_millis(300)).is_empty());
    // A frame for another connection, from another protocol, or that is not JSON, is refused with a code and nothing happens.
    rig.send(reconcile("not-this-connection", 1, 1, 1000, vec![]));
    assert_eq!(rig.of_type("error")["code"], "wrong_connection");
    rig.send(json!({ "protocol": "triggers.v0", "type": "reconcile" }));
    assert_eq!(rig.of_type("error")["code"], "unsupported_protocol");
    assert!(rig.host.receive(&format!("{TRIGGERS_ENVELOPE}not json}}")), "a triggers message is taken whatever it holds");
    assert_eq!(rig.of_type("error")["code"], "invalid");
    let mut other_space = reconcile(&rig.connection, 1, 1, 1000, vec![]);
    other_space["binding"]["space"] = json!("o_someoneelsesomeoneelse");
    rig.send(other_space);
    assert_eq!(rig.of_type("error")["code"], "binding_mismatch");
    // Messages that are not triggers' are left alone for the caller.
    assert!(!rig.host.receive(r#"{"type":"call"}"#));
    assert!(ENVELOPE_BYTES > TRIGGERS_ENVELOPE.len());
}

#[test]
fn a_stream_is_installed_then_observed_and_the_gap_before_it_comes_first() {
    let rig = Rig::start();
    rig.send(reconcile(&rig.connection, 1, 1, 60_000, vec![desired("trg_1", 1, stream("printf '{\"n\":1}\\n'; sleep 30"))]));
    let reconciled = rig.of_type("reconciled");
    assert_eq!(
        (reconciled["part"].as_u64(), reconciled["parts"].as_u64(), rig.sources(&reconciled)),
        (Some(1), Some(1), vec![("trg_1".into(), "running".into())])
    );
    let first = rig.next("a gap or an observation", |f| f["type"] == "gap" || f["type"] == "observation");
    assert_eq!(
        (first["type"].as_str(), first["reasons"]["coverage_unknown"].as_u64()),
        (Some("gap"), Some(1)),
        "the break in coverage is known before anything the observer saw"
    );
    let observation = rig.of_type("observation");
    assert!(observation["sequence"].as_u64() > first["sequence"].as_u64());
    assert_eq!(
        (observation["serverEpoch"].as_u64(), observation["triggerId"].as_str(), observation["sourceId"].as_str(), observation["data"].clone()),
        (Some(1), Some("trg_1"), Some("trg_1#1"), json!({ "n": 1 }))
    );
    // It was on disk before it was sent, and it is sent again, unchanged, until the space settles it.
    let again = rig.next("a resend", |f| f["type"] == "observation");
    assert_eq!((again["eventId"].clone(), again["sequence"].clone()), (observation["eventId"].clone(), observation["sequence"].clone()));
    rig.send(ack(&rig.connection, 1, &first, "accepted"));
    rig.send(ack(&rig.connection, 1, &observation, "accepted"));
    eventually("the spool to be settled", || rig.host.runtime().spool().is_empty());
    assert!(rig.collect(Duration::from_millis(600)).iter().all(|f| f["type"] != "observation"), "a settled observation is not sent again");
}

#[test]
fn a_deferred_observation_stays_and_a_duplicate_leaves() {
    let rig = Rig::start();
    rig.send(reconcile(&rig.connection, 1, 1, 60_000, vec![desired("trg_1", 1, stream("printf '{\"n\":1}\\n'; sleep 30"))]));
    let gap = rig.of_type("gap");
    let observation = rig.of_type("observation");
    rig.send(ack(&rig.connection, 1, &gap, "duplicate"));
    let mut deferred = ack(&rig.connection, 1, &observation, "deferred");
    deferred["results"][0]["retryAfterMs"] = json!(300);
    rig.send(deferred);
    // A result for an event id that is not at that sequence, and an ack of another epoch, change nothing.
    let mut wrong = ack(&rig.connection, 1, &observation, "accepted");
    wrong["results"][0]["eventId"] = json!("evt_other");
    rig.send(wrong);
    rig.send(ack(&rig.connection, 9, &observation, "accepted"));
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(rig.host.runtime().spool().len(), 1, "only the duplicate gap left");
    let again = rig.next("a resend after the deferral", |f| f["type"] == "observation");
    assert_eq!(again["eventId"], observation["eventId"]);
}

#[test]
fn a_source_whose_grant_is_not_exactly_it_never_runs() {
    let rig = Rig::start();
    let marker = rig.cwd.join("ran");
    let command = format!("touch {}; sleep 30", marker.display());
    // The grant belongs to another command.
    let mut wrong_scope = desired("trg_1", 1, stream(&command));
    wrong_scope["grant"]["scopeHash"] = desired("trg_1", 1, stream("echo other"))["grant"]["scopeHash"].clone();
    // The digest does not match the source it is sent with.
    let mut wrong_hash = desired("trg_2", 1, stream(&command));
    wrong_hash["configHash"] = json!("0".repeat(64));
    rig.send(reconcile(&rig.connection, 1, 1, 60_000, vec![wrong_scope, wrong_hash]));
    let frames = rig.collect(Duration::from_millis(500));
    let reconciled = frames.iter().find(|f| f["type"] == "reconciled").expect("an answer");
    assert_eq!(rig.sources(reconciled), [("trg_1".to_string(), "invalid".to_string()), ("trg_2".to_string(), "invalid".to_string())]);
    let codes: Vec<(String, String)> =
        frames.iter().filter(|f| f["type"] == "health").map(|f| (f["triggerId"].as_str().unwrap().into(), f["code"].as_str().unwrap().into())).collect();
    assert!(codes.contains(&("trg_1".into(), "auth_denied".into())), "{codes:?}");
    assert!(codes.contains(&("trg_2".into(), "config_hash_mismatch".into())), "{codes:?}");
    assert!(!marker.exists(), "nothing ran");
    assert!(rig.host.runtime().sources().is_empty());
    assert!(frames.iter().all(|f| f["type"] != "installed" && f["type"] != "observation"));
}

#[test]
fn a_process_watch_with_no_launcher_says_it_cannot_start() {
    let rig = Rig::start();
    let source = json!({ "kind": "process", "handle": "123e4567-e89b-42d3-a456-426614174000", "expiresAt": 4102444800000u64 });
    rig.send(reconcile(&rig.connection, 1, 1, 60_000, vec![desired("trg_p", 1, source)]));
    let frames = rig.collect(Duration::from_millis(500));
    let reconciled = frames.iter().find(|f| f["type"] == "reconciled").expect("an answer");
    assert_eq!(rig.sources(reconciled), [("trg_p".to_string(), "invalid".to_string())]);
    let health = frames.iter().find(|f| f["type"] == "health" && f["code"] == "start_failed").expect("start_failed");
    assert_eq!(health["status"], "error");
    assert!(rig.host.runtime().sources().is_empty());
}

#[test]
fn a_poll_reports_each_samples_object_and_says_why_one_failed() {
    let rig = Rig::start();
    rig.send(reconcile(&rig.connection, 1, 1, 60_000, vec![desired("trg_poll", 1, poll("echo '{\"temp\": 21}'", 100, 2000))]));
    rig.of_type("reconciled");
    let first = rig.next("an observation", |f| f["type"] == "observation");
    let second = rig.next("a second", |f| f["type"] == "observation" && f["eventId"] != first["eventId"]);
    assert_eq!((first["data"].clone(), second["data"].clone()), (json!({ "temp": 21 }), json!({ "temp": 21 })));
    assert_eq!(first["triggerId"], "trg_poll");
    let (bad_output, failed, slow) = (
        desired("trg_bad", 1, poll("echo nope", 100, 2000)),
        desired("trg_fail", 1, poll("exit 3", 100, 2000)),
        desired("trg_slow", 1, poll("sleep 30", 100, 200)),
    );
    rig.send(reconcile(&rig.connection, 1, 2, 60_000, vec![bad_output, failed, slow]));
    let mut want: Vec<(&str, &str)> = vec![("trg_bad", "poll_invalid_output"), ("trg_fail", "poll_failed"), ("trg_slow", "poll_timeout")];
    let deadline = Instant::now() + WAIT;
    while !want.is_empty() && Instant::now() < deadline {
        if let Ok(f) = rig.rx.recv_timeout(Duration::from_millis(100)) {
            if f["type"] == "health" && f["status"] == "degraded" {
                want.retain(|(t, c)| !(f["triggerId"] == *t && f["code"] == *c));
            }
            if f["triggerId"] != "trg_poll" {
                assert_ne!(f["type"], "observation", "a failed sample is never an observation: {f}");
            }
        }
    }
    assert!(want.is_empty(), "still waiting for {want:?}");
}

#[test]
fn a_stream_that_ends_ends_its_generation_and_only_a_new_one_runs_it_again() {
    let rig = Rig::start();
    let runs = rig.cwd.join("runs");
    let source = stream(&format!("echo run >> {}; echo '{{\"a\":1}}'", runs.display()));
    rig.send(reconcile(&rig.connection, 1, 1, 60_000, vec![desired("trg_1", 1, source.clone())]));
    assert_eq!(rig.of_type("observation")["data"], json!({ "a": 1 }));
    let ended = rig.next("the end", |f| f["type"] == "health" && f["code"] == "stream_ended");
    assert_eq!(ended["status"], "error");
    let stopped = rig.of_type("stopped");
    assert_eq!((stopped["reason"].as_str(), stopped["generation"].as_i64()), (Some("ended"), Some(1)));
    assert!(rig.host.runtime().spool().end_of("trg_1").is_some());
    // The space reconciles the same generation again, as it does every few seconds: nothing runs.
    rig.send(reconcile(&rig.connection, 1, 2, 60_000, vec![desired("trg_1", 1, source.clone())]));
    assert_eq!(rig.sources(&rig.next("the answer", |f| f["type"] == "reconciled" && f["desiredRevision"] == 2)), [("trg_1".to_string(), "ended".to_string())]);
    std::thread::sleep(Duration::from_millis(400));
    assert_eq!(std::fs::read_to_string(&runs).unwrap().lines().count(), 1);
    // A new generation runs it again, and its installation removes the record of the end.
    rig.send(reconcile(&rig.connection, 1, 3, 60_000, vec![desired("trg_1", 2, source)]));
    eventually("a second run", || std::fs::read_to_string(&runs).map(|t| t.lines().count() == 2).unwrap_or(false));
    assert!(rig.host.runtime().spool().end_of("trg_1").is_none() || rig.host.runtime().spool().end_of("trg_1").unwrap().generation == 2);
}

#[test]
fn a_newer_generation_replaces_the_older_and_an_older_one_is_stale() {
    let rig = Rig::start();
    rig.send(reconcile(&rig.connection, 1, 1, 60_000, vec![desired("trg_1", 1, stream("printf '{\"v\":1}\\n'; sleep 30"))]));
    assert_eq!(rig.of_type("observation")["data"], json!({ "v": 1 }));
    rig.send(reconcile(&rig.connection, 1, 2, 60_000, vec![desired("trg_1", 2, stream("printf '{\"v\":2}\\n'; sleep 30"))]));
    let stopped = rig.next("the old one's stop", |f| f["type"] == "stopped" && f["generation"] == 1);
    assert_eq!((stopped["reason"].as_str(), stopped["adapter"].as_str()), (Some("reconfigured"), Some("returned")));
    let next = rig.next("the new one's observation", |f| f["type"] == "observation" && f["generation"] == 2);
    assert_eq!((next["data"].clone(), next["sourceId"].as_str()), (json!({ "v": 2 }), Some("trg_1#2")));
    let sources = rig.host.runtime().sources();
    assert_eq!((sources.len(), sources[0].generation), (1, 2));
    // An older generation than one already seen changes nothing.
    rig.send(reconcile(&rig.connection, 1, 3, 60_000, vec![desired("trg_1", 1, stream("touch /tmp/never-from-stale"))]));
    let answer = rig.next("the answer", |f| f["type"] == "reconciled" && f["desiredRevision"] == 3);
    assert_eq!(rig.sources(&answer), [("trg_1".to_string(), "stale".to_string())]);
    assert_eq!(rig.host.runtime().sources()[0].generation, 2);
    assert!(!Path::new("/tmp/never-from-stale").exists());
    // The same generation with a different source is refused, and stops its observer.
    let mut same_generation = desired("trg_1", 2, stream("printf '{\"v\":3}\\n'; sleep 30"));
    same_generation["sourceId"] = json!("trg_1#2");
    rig.send(reconcile(&rig.connection, 1, 4, 60_000, vec![same_generation]));
    let answer = rig.next("the answer", |f| f["type"] == "reconciled" && f["desiredRevision"] == 4);
    assert_eq!(rig.sources(&answer), [("trg_1".to_string(), "invalid".to_string())]);
    assert!(rig.host.runtime().sources().is_empty());
}

#[test]
fn a_trigger_left_out_of_the_desired_set_is_stopped() {
    let rig = Rig::start();
    let pid_file = rig.cwd.join("pid");
    rig.send(reconcile(&rig.connection, 1, 1, 60_000, vec![desired("trg_1", 1, stream(&format!("echo $$ > {}; sleep 60", pid_file.display())))]));
    eventually("the command to start", || std::fs::read_to_string(&pid_file).map(|s| !s.trim().is_empty()).unwrap_or(false));
    let pid: i32 = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
    rig.send(reconcile(&rig.connection, 1, 2, 60_000, vec![]));
    assert_eq!(rig.next("the stop", |f| f["type"] == "stopped")["reason"], "not_desired");
    eventually("the command to be gone", || !process_alive(pid));
}

#[test]
fn a_lease_that_runs_out_stops_every_observer() {
    let rig = Rig::start();
    let pid_file = rig.cwd.join("pid");
    rig.send(reconcile(&rig.connection, 1, 1, 400, vec![desired("trg_1", 1, stream(&format!("echo $$ > {}; sleep 60", pid_file.display())))]));
    eventually("the command to start", || std::fs::read_to_string(&pid_file).map(|s| !s.trim().is_empty()).unwrap_or(false));
    let pid: i32 = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
    assert_eq!(rig.next("the stop", |f| f["type"] == "stopped")["reason"], "lease_expired");
    eventually("the command to be gone", || !process_alive(pid));
    // A lease longer than the space may give is refused.
    rig.send(reconcile(&rig.connection, 1, 2, 120_001, vec![]));
    assert_eq!(rig.of_type("error")["code"], "invalid");
}

#[test]
fn a_higher_epoch_replaces_the_old_one_with_gaps_and_a_lower_one_is_refused() {
    let rig = Rig::start();
    rig.send(reconcile(&rig.connection, 1, 1, 60_000, vec![desired("trg_1", 1, stream("printf '{\"n\":1}\\n'; sleep 30"))]));
    let observation = rig.of_type("observation");
    assert_eq!(observation["serverEpoch"], 1);
    // The old epoch's entry is never settled; a new epoch replaces it.
    rig.send(reconcile(&rig.connection, 2, 1, 60_000, vec![desired("trg_1", 1, stream("printf '{\"n\":2}\\n'; sleep 30"))]));
    let answer = rig.next("the answer in the new epoch", |f| f["type"] == "reconciled" && f["serverEpoch"] == 2);
    assert_eq!(answer["serverEpoch"], 2);
    let after = rig.collect(Duration::from_millis(700));
    assert!(
        after.iter().all(|f| f.get("serverEpoch").is_none() || f["serverEpoch"] == 2 || f["type"] == "error"),
        "nothing of the old epoch is sent in the new: {after:?}"
    );
    let counted = after.iter().find(|f| f["type"] == "gap" && f["reasons"]["epoch_replaced"].as_u64() == Some(1));
    assert!(counted.is_some(), "what was never settled is counted: {after:?}");
    assert!(rig.host.runtime().spool().entries().iter().all(|e| e.epoch == 2));
    assert_eq!(rig.host.runtime().spool().last_epoch(), Some(2));
    rig.send(reconcile(&rig.connection, 1, 9, 60_000, vec![]));
    assert_eq!(rig.of_type("error")["code"], "stale_epoch");
    // The same revision with other content is refused, and a lower revision is stale.
    rig.send(reconcile(&rig.connection, 2, 5, 60_000, vec![]));
    rig.next("the answer", |f| f["type"] == "reconciled" && f["desiredRevision"] == 5);
    rig.send(reconcile(&rig.connection, 2, 5, 60_000, vec![desired("trg_2", 1, stream("true"))]));
    assert_eq!(rig.of_type("error")["code"], "divergent_reconcile");
    rig.send(reconcile(&rig.connection, 2, 4, 60_000, vec![]));
    assert_eq!(rig.of_type("error")["code"], "stale_reconcile");
}

#[test]
fn what_was_seen_survives_a_restart_and_is_sent_again_only_once_the_space_reconciles() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().join("cwd");
    std::fs::create_dir_all(&cwd).unwrap();
    let state = dir.path().join("state");
    let (event_id, sequence) = {
        let host = open_host(&state, &cwd);
        let (rx, hello) = attach(&host);
        let connection = hello["connectionId"].as_str().unwrap().to_string();
        host.receive(&envelope(&reconcile(&connection, 1, 1, 60_000, vec![desired("trg_1", 1, stream("printf '{\"n\":1}\\n'; sleep 30"))])));
        let deadline = Instant::now() + WAIT;
        let seen = loop {
            let f = rx.recv_timeout(Duration::from_millis(100));
            match f {
                Ok(f) if f["type"] == "observation" => break f,
                _ if Instant::now() > deadline => panic!("no observation"),
                _ => {}
            }
        };
        host.close();
        (seen["eventId"].clone(), seen["sequence"].clone())
    };
    let host = open_host(&state, &cwd);
    let (rx, hello) = attach(&host);
    assert_eq!(hello["lastEpoch"], 1);
    assert!(hello["pending"].as_u64().unwrap() >= 2, "the gap and the observation are still there: {hello}");
    assert!(rx.recv_timeout(Duration::from_millis(400)).is_err(), "nothing is sent until the space reconciles on this connection");
    assert!(host.runtime().sources().is_empty(), "nothing on disk starts an observer");
    let connection = hello["connectionId"].as_str().unwrap().to_string();
    host.receive(&envelope(&reconcile(&connection, 1, 1, 60_000, vec![])));
    let deadline = Instant::now() + WAIT;
    loop {
        let f = rx.recv_timeout(Duration::from_millis(100));
        match f {
            Ok(f) if f["type"] == "observation" => {
                assert_eq!((f["eventId"].clone(), f["sequence"].clone()), (event_id, sequence));
                break;
            }
            _ if Instant::now() > deadline => panic!("the observation was not sent again"),
            _ => {}
        }
    }
    host.close();
}

#[test]
fn a_token_that_names_no_space_runs_no_triggers() {
    let dir = tempfile::tempdir().unwrap();
    let host = TriggersHost::start("pimc_not-an-owner", dir.path(), dir.path().to_path_buf(), limits(), Arc::new(|_| {})).unwrap();
    assert!(host.is_none());
}

#[test]
fn over_the_connection_a_stream_is_reconciled_and_observed_in_the_envelope() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    let hello = conn.recv_where(WAIT, |v| v["type"] == "triggers" && v["frame"]["type"] == "hello").expect("the runtime says hello on the connection");
    let connection = hello["frame"]["connectionId"].as_str().unwrap().to_string();
    assert_eq!(hello["frame"]["runtimeId"], runtime_id_of_token(TOKEN).as_str());
    conn.send(envelope(&reconcile(&connection, 1, 1, 60_000, vec![desired("trg_1", 1, stream("printf '{\"n\":7}\\n'; sleep 30"))])));
    let observation = conn.recv_where(WAIT, |v| v["type"] == "triggers" && v["frame"]["type"] == "observation").expect("an observation");
    assert_eq!(observation["frame"]["data"], json!({ "n": 7 }));
    // A call still gets its one reply beside the triggers traffic; and pausing the Outpost stops no trigger by itself (the lease does).
    assert_eq!(conn.ok("c", "ping", json!({})), Value::Null);
    h.outpost.shutdown();
}
