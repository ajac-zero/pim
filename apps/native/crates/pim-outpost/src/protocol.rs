//! The frames `pim-computer` and the space say to each other over `<Pim>/api/computer/connect`, as JSON text frames: `hello`,
//! `call`/`reply`, `cancel`, `cdp` streams, coding `ws_exec` streams, `event`, `capabilities_update`, and `triggers.v1` inside its envelope.
//! The plain text `ping` goes out and `pong` comes back. Read in `packages/app/src/relay.ts` (`ComputerConnection`) and
//! `services/computer/pim-computer.ts` (`Link`).

use serde_json::{Value, json};

use crate::error::CallError;

/// The revision of what the space and this computer say to each other (`PROTOCOL_VERSION` in `pim-computer.ts`). 2 is where writes became
/// conditional (`expectedHash`), `write` took `from`, `stat` gave a file's sha256, and `watch` existed.
pub const PROTOCOL_VERSION: u32 = 2;

/// Close code: another computer connected with this token, so this one stops.
pub const CLOSE_REPLACED: u16 = 4409;
/// Close code: the space speaks a newer protocol than this computer. It keeps trying and works as an older computer does.
pub const CLOSE_OUTDATED: u16 = 4410;

/// How every `triggers.v1` message on the connection begins, both ways; the frame follows as it is, then one `}`.
pub const TRIGGERS_ENVELOPE: &str = r#"{"type":"triggers","frame":"#;

/// The most bytes one frame of the space may have. Larger text is dropped, never parsed.
pub const MAX_INBOUND_BYTES: usize = 8 * 1024 * 1024;

/// What the space can say to this computer.
#[derive(Debug, Clone, PartialEq)]
pub enum Inbound {
    Call {
        id: String,
        op: String,
        args: Value,
    },
    /// `cancel` or `abort`: one call by id, or every call when no id is named.
    Cancel {
        id: Option<String>,
    },
    Cdp {
        channel: u64,
        data: String,
    },
    ExecIn {
        channel: u64,
        data: Option<String>,
        end: bool,
    },
    ExecPause {
        channel: u64,
        paused: bool,
    },
    ExecClose {
        channel: u64,
    },
    /// A `triggers.v1` frame, without its envelope.
    Triggers(String),
    Pong,
    /// A frame this computer does not act on: a newer space's, or one for a capability it does not have.
    Ignored,
}

pub fn parse_inbound(raw: &str) -> Inbound {
    if raw == "pong" {
        return Inbound::Pong;
    }
    if raw.len() > MAX_INBOUND_BYTES {
        return Inbound::Ignored;
    }
    if let Some(rest) = raw.strip_prefix(TRIGGERS_ENVELOPE) {
        return match rest.strip_suffix('}') {
            Some(frame) => Inbound::Triggers(frame.to_string()),
            None => Inbound::Ignored,
        };
    }
    let Ok(message) = serde_json::from_str::<Value>(raw) else { return Inbound::Ignored };
    let text = |key: &str| message.get(key).and_then(Value::as_str).map(str::to_string);
    let channel = message.get("channel").and_then(Value::as_u64);
    match message.get("type").and_then(Value::as_str) {
        Some("call") => match (text("id"), text("op")) {
            (Some(id), Some(op)) => Inbound::Call { id, op, args: message.get("args").filter(|a| a.is_object()).cloned().unwrap_or_else(|| json!({})) },
            _ => Inbound::Ignored,
        },
        Some("cancel") | Some("abort") => Inbound::Cancel { id: text("id") },
        Some("cdp") => match (channel, text("data")) {
            (Some(channel), Some(data)) => Inbound::Cdp { channel, data },
            _ => Inbound::Ignored,
        },
        Some("ws_exec_in") => match channel {
            Some(channel) => Inbound::ExecIn { channel, data: text("data"), end: message.get("end").and_then(Value::as_bool) == Some(true) },
            None => Inbound::Ignored,
        },
        Some("ws_exec_pause") => match channel {
            Some(channel) => Inbound::ExecPause { channel, paused: message.get("paused").and_then(Value::as_bool) == Some(true) },
            None => Inbound::Ignored,
        },
        Some("ws_exec_close") => match channel {
            Some(channel) => Inbound::ExecClose { channel },
            None => Inbound::Ignored,
        },
        _ => Inbound::Ignored,
    }
}

/// What this computer says about itself when it connects, and says again (without the identity) as `capabilities_update` when it changes.
pub struct Identity {
    pub version: String,
    pub hostname: String,
    pub platform: String,
    pub arch: String,
    pub release: String,
    pub user: String,
    /// The folder `/workspace` stands for; empty when no folder is granted.
    pub root: String,
    pub shell: String,
    pub browser: Option<String>,
    pub screen: bool,
    pub desktop: bool,
    pub headless: bool,
}

pub fn hello(identity: &Identity, availability: &str, epoch: u64, capabilities: Value) -> String {
    json!({
        "type": "hello",
        "version": PROTOCOL_VERSION,
        "agent": format!("pim-outpost/{}", identity.version),
        "hostname": identity.hostname,
        "platform": identity.platform,
        "arch": identity.arch,
        "release": identity.release,
        "user": identity.user,
        "root": identity.root,
        "shell": identity.shell,
        "browser": identity.browser,
        "screen": identity.screen,
        "desktop": identity.desktop,
        "headless": identity.headless,
        "availability": availability,
        "epoch": epoch,
        "capabilities": capabilities,
    })
    .to_string()
}

pub fn capabilities_update(availability: &str, epoch: u64, capabilities: Value) -> String {
    json!({ "type": "capabilities_update", "availability": availability, "epoch": epoch, "capabilities": capabilities }).to_string()
}

pub fn reply_ok(id: &str, result: &Value) -> String {
    json!({ "type": "reply", "id": id, "result": result }).to_string()
}

pub fn reply_err(id: &str, error: &CallError) -> String {
    json!({ "type": "reply", "id": id, "error": error.to_json() }).to_string()
}

pub fn cdp(channel: u64, data: &str) -> String {
    json!({ "type": "cdp", "channel": channel, "data": data }).to_string()
}

pub fn cdp_closed(channel: u64) -> String {
    json!({ "type": "cdp_closed", "channel": channel }).to_string()
}

pub fn exec_event(channel: u64, event: &Value) -> String {
    json!({ "type": "ws_exec", "channel": channel, "event": event }).to_string()
}

pub fn triggers_frame(frame: &Value) -> String {
    format!("{TRIGGERS_ENVELOPE}{frame}}}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calls_parse_with_their_arguments_and_default_to_none() {
        let call = parse_inbound(r#"{"type":"call","id":"call_1","op":"read","args":{"path":"/workspace/a"}}"#);
        assert_eq!(call, Inbound::Call { id: "call_1".into(), op: "read".into(), args: json!({ "path": "/workspace/a" }) });
        let bare = parse_inbound(r#"{"type":"call","id":"c","op":"ping"}"#);
        assert_eq!(bare, Inbound::Call { id: "c".into(), op: "ping".into(), args: json!({}) });
        assert_eq!(parse_inbound(r#"{"type":"call","op":"ping"}"#), Inbound::Ignored);
        assert_eq!(parse_inbound("not json"), Inbound::Ignored);
    }

    #[test]
    fn cancel_and_abort_name_one_call_or_all() {
        assert_eq!(parse_inbound(r#"{"type":"cancel","id":"c1"}"#), Inbound::Cancel { id: Some("c1".into()) });
        assert_eq!(parse_inbound(r#"{"type":"abort"}"#), Inbound::Cancel { id: None });
    }

    #[test]
    fn the_triggers_envelope_is_unwrapped_without_escaping() {
        let frame = r#"{"protocol":"triggers.v1","type":"ack"}"#;
        let raw = format!("{TRIGGERS_ENVELOPE}{frame}}}");
        assert_eq!(parse_inbound(&raw), Inbound::Triggers(frame.into()));
        assert_eq!(triggers_frame(&serde_json::from_str(frame).unwrap()), raw);
        assert_eq!(parse_inbound(&format!("{raw}x")), Inbound::Ignored, "a frame that is not closed is dropped");
    }

    #[test]
    fn streams_and_pong() {
        assert_eq!(parse_inbound("pong"), Inbound::Pong);
        assert_eq!(parse_inbound(r#"{"type":"cdp","channel":3,"data":"{}"}"#), Inbound::Cdp { channel: 3, data: "{}".into() });
        assert_eq!(
            parse_inbound(r#"{"type":"ws_exec_in","channel":9,"data":"hi","end":true}"#),
            Inbound::ExecIn { channel: 9, data: Some("hi".into()), end: true }
        );
        assert_eq!(parse_inbound(r#"{"type":"ws_exec_pause","channel":9,"paused":true}"#), Inbound::ExecPause { channel: 9, paused: true });
        assert_eq!(parse_inbound(r#"{"type":"ws_exec_close","channel":9}"#), Inbound::ExecClose { channel: 9 });
        assert_eq!(parse_inbound(r#"{"type":"pimos_reply"}"#), Inbound::Ignored);
    }

    #[test]
    fn hello_carries_what_the_relay_reads() {
        let identity = Identity {
            version: "0.1.0".into(),
            hostname: "mac".into(),
            platform: "darwin".into(),
            arch: "arm64".into(),
            release: "25".into(),
            user: "ada".into(),
            root: "/Users/ada/pim".into(),
            shell: "/bin/bash".into(),
            browser: None,
            screen: false,
            desktop: false,
            headless: true,
        };
        let value: Value = serde_json::from_str(&hello(&identity, "online", 4, json!({ "files": { "status": "enabled" } }))).unwrap();
        assert_eq!(value["type"], "hello");
        assert_eq!(value["version"], PROTOCOL_VERSION);
        assert_eq!(value["agent"], "pim-outpost/0.1.0");
        assert_eq!(value["epoch"], 4);
        assert_eq!(value["browser"], Value::Null);
        assert_eq!(value["capabilities"]["files"]["status"], "enabled");
    }

    #[test]
    fn replies_carry_a_result_or_a_coded_error_and_a_conflict() {
        let ok: Value = serde_json::from_str(&reply_ok("c1", &json!({ "a": 1 }))).unwrap();
        assert_eq!(ok, json!({ "type": "reply", "id": "c1", "result": { "a": 1 } }));
        let err: Value = serde_json::from_str(&reply_err("c1", &CallError::conflict("changed", json!({ "code": "hash_mismatch" })))).unwrap();
        assert_eq!(err["error"]["code"], "conflict");
        assert_eq!(err["error"]["conflict"]["code"], "hash_mismatch");
    }
}
