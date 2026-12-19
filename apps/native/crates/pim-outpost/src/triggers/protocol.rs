//! `triggers.v1` as the Outpost speaks it: how a frame travels (inside the computer's own connection, in an envelope no
//! older Pim acts on), how the digests that tie consent to an exact source are made, and the strict reading of what the
//! space sends. `packages/server/src/computer-triggers.ts` is the other end; `services/computer/triggers-runtime.ts`
//! and `docs/triggers-runtime.md` say the rules.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::tools::files::hex;

pub const PROTOCOL: &str = "triggers.v1";
/// How every triggers message on the computer's connection begins, both ways; the frame follows as written, then `}`.
pub const ENVELOPE: &str = r#"{"type":"triggers","frame":"#;
/// What a frame from this side may weigh: every frame, control frames included.
pub const FRAME_BYTES: usize = 65_536;
/// What the space may send in one frame.
pub const INBOUND_BYTES: usize = 1_048_576;
pub const MAX_LEASE_MS: u64 = 120_000;
pub const MAX_SOURCES: usize = 256;
pub const DATA_BYTES: usize = 16 * 1024;

fn sha256_hex(text: &str) -> String {
    hex(&Sha256::digest(text.as_bytes()))
}

/// JSON with every object's keys in order, the form a digest is taken of.
pub fn canonical(value: &Value) -> String {
    match value {
        Value::Array(items) => format!("[{}]", items.iter().map(canonical).collect::<Vec<_>>().join(",")),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            format!("{{{}}}", keys.iter().map(|k| format!("{}:{}", Value::String((*k).clone()), canonical(&map[*k]))).collect::<Vec<_>>().join(","))
        }
        other => other.to_string(),
    }
}

/// The digest a source's whole configuration is consented to under.
pub fn source_config_hash(source: &Value) -> String {
    sha256_hex(&format!("{PROTOCOL}/source\n{}", canonical(source)))
}

pub struct GrantScope<'a> {
    pub space: &'a str,
    pub runtime_id: &'a str,
    pub trigger_id: &'a str,
    pub source_id: &'a str,
    pub config_hash: &'a str,
    pub grant_ref: &'a str,
}

/// The digest of what a grant consents to: one source of one trigger, on one computer, under one grant.
pub fn grant_scope_hash(scope: &GrantScope) -> String {
    let body = format!(
        "{{\"configHash\":{},\"grantRef\":{},\"runtimeId\":{},\"sourceId\":{},\"space\":{},\"triggerId\":{}}}",
        Value::String(scope.config_hash.into()),
        Value::String(scope.grant_ref.into()),
        Value::String(scope.runtime_id.into()),
        Value::String(scope.source_id.into()),
        Value::String(scope.space.into()),
        Value::String(scope.trigger_id.into()),
    );
    sha256_hex(&format!("{PROTOCOL}/grant\n{body}"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binding {
    pub space: String,
    pub runtime_id: String,
}

/// The one space this computer's runtime serves, from its token (`pimc_<owner>_<secret>`). `None` for a token of
/// another form, which runs no triggers.
pub fn binding_of_token(token: &str) -> Option<Binding> {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    let pattern = PATTERN.get_or_init(|| Regex::new(r"^pimc_(o_[0-9a-z]{24,26})_[\w-]+$").unwrap());
    let space = pattern.captures(token)?.get(1)?.as_str().to_string();
    Some(Binding { space, runtime_id: format!("rt_{}", &sha256_hex(&format!("{PROTOCOL}/runtime\n{}", sha256_hex(token)))[..32]) })
}

/// The id of an event: stable when its source gives a key (so a re-read event is a duplicate at the space), random else.
pub fn event_id(source_id: &str, key: Option<&str>) -> String {
    match key {
        Some(key) => format!("ev_{}", &sha256_hex(&format!("{PROTOCOL}/event\n{source_id}\n{key}"))[..32]),
        None => format!("ev_{}", uuid::Uuid::new_v4().simple()),
    }
}

/// The text to send for `frame`.
pub fn envelope(frame: &Value) -> String {
    format!("{ENVELOPE}{frame}}}")
}

/// The frame inside an envelope, if `raw` is one.
pub fn open_envelope(raw: &str) -> Option<&str> {
    raw.strip_prefix(ENVELOPE)?.strip_suffix('}')
}

/// Ids in the protocol are printable ASCII other than `"` and `\`, at most 160 characters.
pub fn valid_id(id: &str, max: usize) -> bool {
    !id.is_empty() && id.len() <= max && id.bytes().all(|b| (0x20..0x7f).contains(&b) && b != b'"' && b != b'\\')
}

pub fn frame(kind: &str, fields: Value) -> Value {
    let mut object = serde_json::Map::new();
    object.insert("protocol".into(), json!(PROTOCOL));
    object.insert("type".into(), json!(kind));
    if let Value::Object(more) = fields {
        object.extend(more);
    }
    Value::Object(object)
}

/// One source the space wants running, read strictly.
#[derive(Debug, Clone, PartialEq)]
pub struct Desired {
    pub trigger_id: String,
    pub source_id: String,
    pub revision: i64,
    pub generation: i64,
    pub config_hash: String,
    pub source: Value,
    pub grant_ref: String,
    pub scope_hash: String,
    pub checkpoint: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Reconcile {
    pub space: String,
    pub runtime_id: String,
    pub connection_id: String,
    pub server_epoch: u64,
    pub desired_revision: u64,
    pub lease_ms: u64,
    pub sources: Vec<Desired>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AckResult {
    pub sequence: u64,
    pub event_id: String,
    pub result: String,
    pub retry_after_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Ack {
    pub connection_id: String,
    pub server_epoch: u64,
    pub results: Vec<AckResult>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum FromSpace {
    Reconcile(Reconcile),
    Ack(Ack),
}

fn get_str<'a>(v: &'a Value, key: &str, max: usize) -> Result<&'a str, &'static str> {
    v.get(key).and_then(Value::as_str).filter(|s| valid_id(s, max)).ok_or("invalid")
}

fn get_u64(v: &Value, key: &str) -> Result<u64, &'static str> {
    v.get(key).and_then(Value::as_u64).ok_or("invalid")
}

/// Reads a frame from the space. The error is the code to answer with (`invalid`, `unsupported_protocol`, `too_large`).
pub fn parse_from_space(text: &str) -> Result<FromSpace, &'static str> {
    if text.len() > INBOUND_BYTES {
        return Err("too_large");
    }
    let value: Value = serde_json::from_str(text).map_err(|_| "invalid")?;
    let object = value.as_object().ok_or("invalid")?;
    if object.get("protocol").and_then(Value::as_str) != Some(PROTOCOL) {
        return Err("unsupported_protocol");
    }
    match object.get("type").and_then(Value::as_str) {
        Some("reconcile") => {
            let binding = object.get("binding").ok_or("invalid")?;
            let lease_ms = get_u64(&value, "leaseMs")?;
            if !(1..=MAX_LEASE_MS).contains(&lease_ms) {
                return Err("invalid");
            }
            let server_epoch = get_u64(&value, "serverEpoch")?;
            if server_epoch < 1 {
                return Err("invalid");
            }
            let list = object.get("sources").and_then(Value::as_array).ok_or("invalid")?;
            if list.len() > MAX_SOURCES {
                return Err("invalid");
            }
            let mut seen = std::collections::HashSet::new();
            let mut sources = Vec::new();
            for entry in list {
                let grant = entry.get("grant").ok_or("invalid")?;
                let trigger_id = get_str(entry, "triggerId", 160)?.to_string();
                if !seen.insert(trigger_id.clone()) {
                    return Err("invalid");
                }
                sources.push(Desired {
                    trigger_id,
                    source_id: get_str(entry, "sourceId", 160)?.to_string(),
                    revision: entry.get("revision").and_then(Value::as_i64).ok_or("invalid")?,
                    generation: entry.get("generation").and_then(Value::as_i64).ok_or("invalid")?,
                    config_hash: get_str(entry, "configHash", 160)?.to_string(),
                    source: entry.get("source").filter(|s| s.is_object()).cloned().ok_or("invalid")?,
                    grant_ref: get_str(grant, "grantRef", 256)?.to_string(),
                    scope_hash: get_str(grant, "scopeHash", 160)?.to_string(),
                    checkpoint: entry.get("checkpoint").filter(|c| !c.is_null()).cloned(),
                });
            }
            Ok(FromSpace::Reconcile(Reconcile {
                space: get_str(binding, "space", 160)?.to_string(),
                runtime_id: get_str(binding, "runtimeId", 160)?.to_string(),
                connection_id: get_str(&value, "connectionId", 160)?.to_string(),
                server_epoch,
                desired_revision: get_u64(&value, "desiredRevision")?,
                lease_ms,
                sources,
            }))
        }
        Some("ack") => {
            if object.get("durable") != Some(&Value::Bool(true)) {
                return Err("invalid");
            }
            let results = object.get("results").and_then(Value::as_array).ok_or("invalid")?;
            if results.len() > 1024 {
                return Err("invalid");
            }
            let mut out = Vec::new();
            for r in results {
                let result = r.get("result").and_then(Value::as_str).ok_or("invalid")?;
                if !matches!(result, "accepted" | "duplicate" | "rejected" | "deferred") {
                    return Err("invalid");
                }
                out.push(AckResult {
                    sequence: get_u64(r, "sequence")?,
                    event_id: get_str(r, "eventId", 160)?.to_string(),
                    result: result.into(),
                    retry_after_ms: r.get("retryAfterMs").and_then(Value::as_u64),
                });
            }
            Ok(FromSpace::Ack(Ack {
                connection_id: get_str(&value, "connectionId", 160)?.to_string(),
                server_epoch: get_u64(&value, "serverEpoch")?,
                results: out,
            }))
        }
        _ => Err("invalid"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Computed with `computer-triggers.ts`'s own functions (the same code the server runs) over the same inputs.
    const TOKEN: &str = "pimc_o_abcdefghijklmnopqrstuvwx_secret-part_1";
    const POLL_HASH: &str = "9573a4a9933309593d260668425027d0d06670319a0494208e4a9efc4da9749b";
    const STREAM_HASH: &str = "9827f02082d4ef03860e74c8dba9dffe6ee791f6001e570b3876274bedb3b426";
    const SCOPE_HASH: &str = "e68648634201e2b6b72c8e0cdddbd28f78d3cb9b79b51cfabcf9ab36ca44de2f";

    #[test]
    fn the_digests_equal_the_servers() {
        let poll = json!({ "kind": "poll", "command": "echo '{\"a\":1}'", "cwd": null, "intervalMs": 60000, "deadlineMs": 5000 });
        assert_eq!(source_config_hash(&poll), POLL_HASH);
        // key order in the source does not matter, content does
        let shuffled = json!({ "deadlineMs": 5000, "intervalMs": 60000, "cwd": null, "command": "echo '{\"a\":1}'", "kind": "poll" });
        assert_eq!(source_config_hash(&shuffled), POLL_HASH);
        assert_eq!(source_config_hash(&json!({ "kind": "stream", "command": "tail -f \"x y\" é", "cwd": "/tmp" })), STREAM_HASH);
        assert_ne!(source_config_hash(&json!({ "kind": "poll", "command": "echo hi", "cwd": null, "intervalMs": 60001, "deadlineMs": 5000 })), POLL_HASH);
        let binding = binding_of_token(TOKEN).unwrap();
        assert_eq!(binding, Binding { space: "o_abcdefghijklmnopqrstuvwx".into(), runtime_id: "rt_77a76f00d68a4a7dee9d34ffda3cf305".into() });
        assert_eq!(
            grant_scope_hash(&GrantScope {
                space: &binding.space,
                runtime_id: &binding.runtime_id,
                trigger_id: "trg_1",
                source_id: "trg_1#5",
                config_hash: POLL_HASH,
                grant_ref: "tgr_9"
            }),
            SCOPE_HASH
        );
    }

    #[test]
    fn a_token_of_another_form_has_no_binding() {
        for token in ["pim_abc", "pimc_x_y", "pimc_o_short_secret", "pimc_o_abcdefghijklmnopqrstuvwx", ""] {
            assert_eq!(binding_of_token(token), None, "{token}");
        }
    }

    #[test]
    fn the_envelope_wraps_a_frame_exactly_and_opens_it_again() {
        let f = frame("hello", json!({ "runtimeId": "rt_1" }));
        let text = envelope(&f);
        assert!(text.starts_with(r#"{"type":"triggers","frame":{"#) && text.ends_with("}}"));
        assert_eq!(serde_json::from_str::<Value>(open_envelope(&text).unwrap()).unwrap(), f);
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap()["type"], "triggers", "the whole message is JSON an older Pim ignores");
        assert_eq!(open_envelope(r#"{"type":"call"}"#), None);
        assert_eq!(f["protocol"], PROTOCOL);
    }

    #[test]
    fn event_ids_are_stable_for_a_key_and_fresh_without_one() {
        assert_eq!(event_id("t#1", Some("poll:n:3")), event_id("t#1", Some("poll:n:3")));
        assert_ne!(event_id("t#1", Some("poll:n:3")), event_id("t#2", Some("poll:n:3")));
        assert_ne!(event_id("t#1", None), event_id("t#1", None));
    }

    fn reconcile(sources: Value) -> String {
        json!({ "protocol": PROTOCOL, "type": "reconcile", "binding": { "space": "o_s", "runtimeId": "rt_1" }, "connectionId": "c1", "serverEpoch": 2, "desiredRevision": 7, "leaseMs": 120000, "sources": sources }).to_string()
    }

    fn one_source() -> Value {
        json!([{ "triggerId": "t1", "sourceId": "t1#5", "revision": 5, "generation": 5, "configHash": "h", "source": { "kind": "poll" }, "grant": { "grantRef": "g", "scopeHash": "s" }, "checkpoint": { "position": 3, "cursor": null } }])
    }

    #[test]
    fn a_reconcile_is_read_strictly() {
        let FromSpace::Reconcile(r) = parse_from_space(&reconcile(one_source())).unwrap() else { panic!() };
        assert_eq!((r.server_epoch, r.desired_revision, r.lease_ms, r.sources.len()), (2, 7, 120_000, 1));
        assert_eq!((r.sources[0].generation, r.sources[0].checkpoint.clone()), (5, Some(json!({ "position": 3, "cursor": null }))));
        // a lease of zero or over two minutes, a missing field, a repeated trigger, an odd id and another protocol are all refused
        let mut bad = serde_json::from_str::<Value>(&reconcile(one_source())).unwrap();
        bad["leaseMs"] = json!(120_001);
        assert_eq!(parse_from_space(&bad.to_string()), Err("invalid"));
        bad["leaseMs"] = json!(0);
        assert_eq!(parse_from_space(&bad.to_string()), Err("invalid"));
        let twice = json!([one_source()[0].clone(), one_source()[0].clone()]);
        assert_eq!(parse_from_space(&reconcile(twice)), Err("invalid"));
        let mut odd = one_source();
        odd[0]["triggerId"] = json!("a\"b");
        assert_eq!(parse_from_space(&reconcile(odd)), Err("invalid"));
        let mut no_grant = one_source();
        no_grant[0].as_object_mut().unwrap().remove("grant");
        assert_eq!(parse_from_space(&reconcile(no_grant)), Err("invalid"));
        assert_eq!(parse_from_space(r#"{"protocol":"triggers.v2","type":"ack"}"#), Err("unsupported_protocol"));
        assert_eq!(parse_from_space("[]"), Err("invalid"));
        assert_eq!(parse_from_space("nope"), Err("invalid"));
        assert_eq!(parse_from_space(&" ".repeat(INBOUND_BYTES + 1)), Err("too_large"));
    }

    #[test]
    fn an_ack_must_be_durable_and_its_results_known() {
        let ack = |durable: Value, result: &str| {
            json!({ "protocol": PROTOCOL, "type": "ack", "connectionId": "c1", "serverEpoch": 2, "durable": durable, "results": [{ "sequence": 4, "eventId": "ev_1", "result": result, "reason": null, "retryAfterMs": null }] }).to_string()
        };
        let FromSpace::Ack(a) = parse_from_space(&ack(json!(true), "deferred")).unwrap() else { panic!() };
        assert_eq!((a.results[0].sequence, a.results[0].result.as_str(), a.results[0].retry_after_ms), (4, "deferred", None));
        assert_eq!(parse_from_space(&ack(json!(false), "accepted")), Err("invalid"));
        assert_eq!(parse_from_space(&ack(json!(true), "maybe")), Err("invalid"));
    }
}
