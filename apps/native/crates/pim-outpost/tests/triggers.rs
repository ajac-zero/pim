//! `triggers.v1` over the Outpost's connection, as `packages/server/src/computer-triggers.ts` drives it: the runtime
//! says hello inside the envelope, the space reconciles the sources it wants (each under a grant whose digest names
//! exactly it), and the runtime answers, installs, observes, and holds what it saw until the space acks it.

mod common;

use std::time::Duration;

use common::*;
use pim_outpost::triggers::protocol::{GrantScope, PROTOCOL, binding_of_token, envelope, grant_scope_hash, source_config_hash};
use pim_outpost::triggers::{Options, spool::Limits};
use serde_json::{Value, json};

struct Space {
    conn: Conn,
    connection_id: String,
}

impl Space {
    /// Reads the next triggers frame the runtime sent.
    fn next(&self, what: &str, mut want: impl FnMut(&Value) -> bool) -> Value {
        let found = self.conn.until(what, |f| f["type"] == "triggers" && want(&f["frame"]));
        assert_eq!(found["frame"]["protocol"], PROTOCOL);
        found["frame"].clone()
    }

    fn send(&self, frame: Value) {
        self.conn.send_text(&envelope(&frame));
    }

    fn reconcile(&self, epoch: u64, revision: u64, lease_ms: u64, sources: Vec<Value>) {
        let binding = binding_of_token(TOKEN).unwrap();
        self.send(json!({ "protocol": PROTOCOL, "type": "reconcile", "binding": { "space": binding.space, "runtimeId": binding.runtime_id }, "connectionId": self.connection_id, "serverEpoch": epoch, "desiredRevision": revision, "leaseMs": lease_ms, "sources": sources }));
    }

    fn ack(&self, epoch: u64, entries: &[(&Value, &str)]) {
        let results: Vec<Value> = entries
            .iter()
            .map(|(f, result)| json!({ "sequence": f["sequence"], "eventId": f["eventId"], "result": result, "reason": null, "retryAfterMs": null }))
            .collect();
        self.send(
            json!({ "protocol": PROTOCOL, "type": "ack", "connectionId": self.connection_id, "serverEpoch": epoch, "durable": true, "results": results }),
        );
    }
}

/// Every frame that arrives in the next `wait`, however busy the poll is.
fn frames_for(space: &Space, wait: Duration) -> Vec<Value> {
    let deadline = std::time::Instant::now() + wait;
    let mut out = Vec::new();
    while let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) {
        if let Some(frame) = space.conn.next_json_within(left).filter(|f| f["type"] == "triggers") {
            out.push(frame["frame"].clone());
        }
    }
    out
}

fn desired(trigger: &str, generation: i64, source: Value) -> Value {
    let binding = binding_of_token(TOKEN).unwrap();
    let source_id = format!("{trigger}#{generation}");
    let config_hash = source_config_hash(&source);
    let scope = grant_scope_hash(&GrantScope {
        space: &binding.space,
        runtime_id: &binding.runtime_id,
        trigger_id: trigger,
        source_id: &source_id,
        config_hash: &config_hash,
        grant_ref: "tgr_1",
    });
    json!({ "triggerId": trigger, "sourceId": source_id, "revision": generation, "generation": generation, "configHash": config_hash, "source": source, "grant": { "grantRef": "tgr_1", "scopeHash": scope }, "checkpoint": null })
}

fn poll(print: &str) -> Value {
    json!({ "kind": "poll", "command": format!("echo '{print}'"), "cwd": null, "intervalMs": 50, "deadlineMs": 5000 })
}

fn start(resend_ms: u64) -> (MockPim, Rig, Space) {
    let pim = MockPim::start();
    let rig = rig(Some(&pim.url()), |c| {
        c.triggers = Options {
            min_interval_ms: 50,
            resend_after: Duration::from_millis(resend_ms),
            max_resend: Duration::from_millis(resend_ms * 4),
            spool: Limits { scrub_after: Duration::from_millis(100), ..Limits::default() },
            ..Options::default()
        };
    });
    rig.outpost.connect().unwrap();
    let conn = pim.accept();
    let hello = conn.until("the runtime's hello", |f| f["type"] == "triggers" && f["frame"]["type"] == "hello")["frame"].clone();
    let binding = binding_of_token(TOKEN).unwrap();
    assert_eq!(hello["runtimeId"], binding.runtime_id.as_str(), "the runtime is the one the token names");
    assert_eq!((hello["lastEpoch"].clone(), hello["pending"].as_u64()), (Value::Null, Some(0)));
    let connection_id = hello["connectionId"].as_str().unwrap().to_string();
    (pim, rig, Space { conn, connection_id })
}

#[test]
fn a_poll_is_reconciled_installed_observed_and_held_until_the_space_acks_it() {
    let (_pim, _rig, space) = start(200);
    space.reconcile(1, 1, 120_000, vec![desired("trg_1", 5, poll("{\"n\":1}"))]);
    let reconciled = space.next("the answer", |f| f["type"] == "reconciled");
    assert_eq!(
        (reconciled["serverEpoch"].as_u64(), reconciled["desiredRevision"].as_u64(), reconciled["part"].as_u64(), reconciled["parts"].as_u64()),
        (Some(1), Some(7).map(|_| 1), Some(1), Some(1))
    );
    assert_eq!(reconciled["sources"][0], json!({ "triggerId": "trg_1", "sourceId": "trg_1#5", "generation": 5, "state": "starting" }));
    let installed = space.next("installed", |f| f["type"] == "installed");
    assert_eq!((installed["triggerId"].as_str(), installed["generation"].as_i64(), installed["serverEpoch"].as_u64()), (Some("trg_1"), Some(5), Some(1)));
    assert_eq!(installed["configHash"], source_config_hash(&poll("{\"n\":1}")).as_str());
    // coverage is said before anything is observed: nothing is known of what came before this observer
    let gap = space.next("the coverage gap", |f| f["type"] == "gap");
    assert_eq!(gap["reasons"], json!({ "coverage_unknown": 1 }));
    let first = space.next("an observation", |f| f["type"] == "observation");
    assert_eq!(
        (first["triggerId"].as_str(), first["sourceId"].as_str(), first["generation"].as_i64(), first["revision"].as_i64()),
        (Some("trg_1"), Some("trg_1#5"), Some(5), Some(5))
    );
    assert_eq!(first["data"], json!({ "n": 1 }));
    assert!(first["sequence"].as_u64() > gap["sequence"].as_u64(), "the space learns of the break before what follows it");
    assert!(first["occurredAt"].is_i64() && first["checkpoint"].is_null() && first["coalesced"].is_null());
    // the first poll's success is said once
    let ok = space.next("health", |f| f["type"] == "health" && f["code"] == "poll_ok");
    assert_eq!(ok["status"], "ok");
    // not acked: it comes again, with the same id and sequence
    let again = space.next("the resend", |f| f["type"] == "observation" && f["sequence"] == first["sequence"]);
    assert_eq!(again["eventId"], first["eventId"]);
    // acked: it never comes again
    space.ack(1, &[(&gap, "accepted"), (&first, "accepted")]);
    let after = frames_for(&space, Duration::from_millis(900));
    let first_at = after.iter().position(|f| f["type"] == "observation" && f["sequence"] == first["sequence"]);
    // one resend may have been in flight when the ack went out; none follows it
    let resends = after.iter().filter(|f| f["type"] == "observation" && f["sequence"] == first["sequence"]).count();
    assert!(resends <= 1 && first_at.is_none_or(|at| at < 6), "a settled observation was sent again: {resends} times");
    assert!(after.iter().any(|f| f["type"] == "observation" && f["sequence"].as_u64() > first["sequence"].as_u64()), "later polls go on");
}

#[test]
fn a_new_generation_fences_the_old_one_and_a_stale_one_changes_nothing() {
    let (_pim, _rig, space) = start(10_000);
    space.reconcile(1, 1, 120_000, vec![desired("trg_1", 5, poll("{\"v\":\"old\"}"))]);
    space.next("old installed", |f| f["type"] == "installed" && f["generation"] == 5);
    let old = space.next("old observation", |f| f["type"] == "observation" && f["data"]["v"] == "old");
    // the same trigger, another generation with another source
    space.reconcile(1, 2, 120_000, vec![desired("trg_1", 6, poll("{\"v\":\"new\"}"))]);
    let stopped = space.next("the old one stopped", |f| f["type"] == "stopped");
    assert_eq!((stopped["reason"].as_str(), stopped["generation"].as_i64(), stopped["adapter"].as_str()), (Some("reconfigured"), Some(5), Some("returned")));
    space.next("new installed", |f| f["type"] == "installed" && f["generation"] == 6);
    let new = space.next("new observation", |f| f["type"] == "observation" && f["generation"] == 6);
    assert_eq!(new["data"], json!({ "v": "new" }));
    // nothing of the old generation is observed after it stopped
    let late_old = frames_for(&space, Duration::from_millis(400))
        .iter()
        .filter(|f| f["type"] == "observation" && f["generation"] == 5 && f["sequence"] != old["sequence"])
        .count();
    assert_eq!(late_old, 0, "a fenced observer still spoke");
    // an older generation is stale, and the observer that runs is not touched
    space.reconcile(1, 3, 120_000, vec![desired("trg_1", 5, poll("{\"v\":\"old\"}"))]);
    let answer = space.next("the answer", |f| f["type"] == "reconciled" && f["desiredRevision"] == 3);
    assert_eq!(answer["sources"][0]["state"], "stale");
    // the same generation with another source is refused, and its observer stopped
    let mut changed = desired("trg_1", 6, poll("{\"v\":\"other\"}"));
    changed["sourceId"] = json!("trg_1#6");
    space.reconcile(1, 4, 120_000, vec![changed]);
    let answer = space.next("the answer", |f| f["type"] == "reconciled" && f["desiredRevision"] == 4);
    assert_eq!(answer["sources"][0]["state"], "invalid");
}

#[test]
fn a_source_without_its_exact_grant_is_never_started() {
    let (_pim, _rig, space) = start(10_000);
    let mut forged = desired("trg_9", 1, poll("{\"x\":1}"));
    forged["grant"]["scopeHash"] = json!("0".repeat(64));
    let mut edited = desired("trg_8", 1, poll("{\"x\":1}"));
    edited["source"]["command"] = json!("echo '{\"x\":2}'");
    space.reconcile(1, 1, 120_000, vec![forged, edited]);
    let answer = space.next("the answer", |f| f["type"] == "reconciled");
    assert_eq!(answer["sources"][0]["state"], "invalid");
    assert_eq!(answer["sources"][1]["state"], "invalid");
    let denied = space.next("auth_denied", |f| f["type"] == "health" && f["code"] == "auth_denied");
    assert_eq!((denied["triggerId"].as_str(), denied["status"].as_str()), (Some("trg_9"), Some("error")));
    let mismatch = space.next("config_hash_mismatch", |f| f["type"] == "health" && f["code"] == "config_hash_mismatch");
    assert_eq!(mismatch["triggerId"], "trg_8");
    // nothing was installed or observed
    for frame in frames_for(&space, Duration::from_millis(400)) {
        assert!(!matches!(frame["type"].as_str(), Some("installed" | "observation")), "{frame}");
    }
}

#[test]
fn a_reconcile_is_refused_when_it_is_for_another_space_connection_or_is_stale_or_divergent() {
    let (_pim, _rig, space) = start(10_000);
    let binding = binding_of_token(TOKEN).unwrap();
    let base = |connection: &str, space_id: &str, epoch: u64, revision: u64, sources: Vec<Value>| json!({ "protocol": PROTOCOL, "type": "reconcile", "binding": { "space": space_id, "runtimeId": binding.runtime_id }, "connectionId": connection, "serverEpoch": epoch, "desiredRevision": revision, "leaseMs": 1000, "sources": sources });
    space.send(base(&space.connection_id, "o_someone_else", 1, 1, vec![]));
    assert_eq!(space.next("binding", |f| f["type"] == "error")["code"], "binding_mismatch");
    space.send(base("another-connection", &binding.space, 1, 1, vec![]));
    assert_eq!(space.next("connection", |f| f["type"] == "error")["code"], "wrong_connection");
    space.send(base(&space.connection_id, &binding.space, 2, 5, vec![]));
    space.next("reconciled", |f| f["type"] == "reconciled" && f["desiredRevision"] == 5);
    space.send(base(&space.connection_id, &binding.space, 1, 6, vec![]));
    assert_eq!(space.next("older epoch", |f| f["type"] == "error")["code"], "stale_epoch");
    space.send(base(&space.connection_id, &binding.space, 2, 4, vec![]));
    assert_eq!(space.next("older revision", |f| f["type"] == "error")["code"], "stale_reconcile");
    space.send(base(&space.connection_id, &binding.space, 2, 5, vec![desired("t", 1, poll("{}"))]));
    assert_eq!(space.next("divergent", |f| f["type"] == "error")["code"], "divergent_reconcile");
    // the same revision again, with the same content, only renews the lease
    space.send(base(&space.connection_id, &binding.space, 2, 5, vec![]));
    space.next("renewed", |f| f["type"] == "reconciled" && f["desiredRevision"] == 5);
    // a frame that is not a reconcile or an ack is invalid; another protocol is not spoken
    space.send(json!({ "protocol": PROTOCOL, "type": "reconcile", "leaseMs": 999_999 }));
    assert_eq!(space.next("invalid", |f| f["type"] == "error")["code"], "invalid");
    space.send(json!({ "protocol": "triggers.v9", "type": "ack" }));
    assert_eq!(space.next("protocol", |f| f["type"] == "error")["code"], "unsupported_protocol");
}

#[test]
fn a_lease_that_is_not_renewed_stops_every_observer_and_a_new_epoch_replaces_what_was_held() {
    let (_pim, _rig, space) = start(10_000);
    space.reconcile(1, 1, 400, vec![desired("trg_1", 1, poll("{\"n\":1}"))]);
    space.next("installed", |f| f["type"] == "installed");
    let held = space.next("an observation", |f| f["type"] == "observation");
    let stopped = space.next("the lease", |f| f["type"] == "stopped");
    assert_eq!(stopped["reason"], "lease_expired");
    // a new epoch: what the old one held and the space never took leaves unsent, counted in a gap of the new
    space.reconcile(2, 1, 120_000, vec![]);
    space.next("the answer in the new epoch", |f| f["type"] == "reconciled" && f["serverEpoch"] == 2);
    let after = frames_for(&space, Duration::from_millis(600));
    let gap = after.iter().find(|f| f["type"] == "gap" && f["reasons"]["epoch_replaced"].is_u64()).expect("a gap that counts what was replaced");
    assert_eq!((gap["serverEpoch"].as_u64(), gap["triggerId"].as_str()), (Some(2), Some("trg_1")));
    assert!(gap["reasons"]["epoch_replaced"].as_u64().unwrap() >= 1);
    // nothing of the old epoch is sent again once the new one is answered (frames sent before it are history)
    let from_new = after.iter().position(|f| f["serverEpoch"] == 2).expect("a frame of the new epoch");
    for frame in after[from_new..].iter().filter(|f| f["type"] == "observation") {
        assert_ne!(frame["eventId"], held["eventId"], "an old epoch's observation was replayed into the new one");
        assert_eq!(frame["serverEpoch"], 2);
    }
}

#[test]
fn a_stream_emits_each_line_in_order_and_ends_for_good_and_a_process_watch_says_it_cannot_start() {
    let (_pim, _rig, space) = start(10_000);
    let stream = json!({ "kind": "stream", "command": "printf '{\"a\":1}\\n{\"a\":2}\\nnot json\\n{\"a\":3}\\n'", "cwd": null });
    let process = json!({ "kind": "process", "handle": "0b1c2d3e-0000-4000-8000-000000000000", "expiresAt": 4_102_444_800_000i64 });
    space.reconcile(1, 1, 120_000, vec![desired("trg_s", 1, stream.clone()), desired("trg_p", 1, process)]);
    let seen = frames_for(&space, Duration::from_millis(1500));
    let observed: Vec<&Value> = seen.iter().filter(|f| f["type"] == "observation" && f["triggerId"] == "trg_s").collect();
    assert_eq!(
        observed.iter().map(|f| f["data"].clone()).collect::<Vec<_>>(),
        [json!({ "a": 1 }), json!({ "a": 2 })],
        "each line in order, and not the one after a line that is not JSON: {seen:?}"
    );
    assert!(observed[0]["sequence"].as_u64() < observed[1]["sequence"].as_u64());
    // a line that is not JSON ends the stream, with a code and no text of what was read
    let ended = seen.iter().find(|f| f["type"] == "health" && f["triggerId"] == "trg_s" && f["status"] == "error").expect("the stream's end");
    assert_eq!(ended["code"], "stream_invalid_output");
    assert!(!seen.iter().any(|f| f.to_string().contains("not json")), "what the command printed was sent as text");
    let unknown = seen.iter().find(|f| f["type"] == "health" && f["triggerId"] == "trg_p" && f["status"] == "error").expect("the process watch's refusal");
    assert_eq!(unknown["code"], "process_unknown_handle");
    // the same generation is not run again, whatever the space asks
    space.reconcile(1, 2, 120_000, vec![desired("trg_s", 1, stream)]);
    let answer = space.next("the answer", |f| f["type"] == "reconciled" && f["desiredRevision"] == 2);
    assert_eq!(answer["sources"][0]["state"], "ended");
}
