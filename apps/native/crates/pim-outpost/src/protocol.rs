//! The messages `pim-computer` and the space say to each other over `/api/computer/connect`, one JSON text object each. This is
//! `ComputerConnection` in `packages/app/src/relay.ts` and `Link` in `services/computer/pim-computer.ts`, from this side.
//!
//! From this computer: `hello` (what it is, what it can do), `reply` to each `call`, `capabilities_update` when its state changes, `cdp`
//! and `cdp_closed` for a browser channel, `ws_exec` for a streamed coding command, and the triggers envelope. From the space: `call`,
//! `cancel` or `abort`, `cdp`, `ws_exec_in`, `ws_exec_pause`, `ws_exec_close`, and the triggers envelope. A bare `ping` goes up and a bare
//! `pong` comes back; they keep the connection open through proxies and are not JSON.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::control::Control;
use crate::error::CallError;

/// The revision of what the space and this computer say to each other. 2 is where writes became conditional (`expectedHash`), `write`
/// took `from`, and `stat` gave a file's sha256.
pub const PROTOCOL_VERSION: u64 = 2;
/// The close code a connection gets when another computer connects with this token in its place.
pub const REPLACED: u16 = 4409;
/// The close code the space gives a computer that speaks an older protocol than it needs.
pub const OUTDATED: u16 = 4410;
pub const PING: &str = "ping";
pub const PONG: &str = "pong";

/// What `hello` says about the machine.
#[derive(Debug, Clone, Default)]
pub struct HostInfo {
    pub hostname: String,
    /// Node's names, which the space reads: `darwin`, `linux`.
    pub platform: String,
    /// Node's names: `arm64`, `x64`.
    pub arch: String,
    pub release: String,
    pub user: String,
    /// The real folder `/workspace` stands for, or empty when none is shared.
    pub root: String,
    pub shell: String,
    pub browser: Option<String>,
    pub desktop: bool,
}

impl HostInfo {
    /// Reads the machine this is running on.
    pub fn detect(root: &str, browser: Option<String>, desktop: bool) -> HostInfo {
        let mut name = [0 as libc::c_char; 256];
        let hostname = if unsafe { libc::gethostname(name.as_mut_ptr(), name.len()) } == 0 {
            unsafe { std::ffi::CStr::from_ptr(name.as_ptr()) }.to_string_lossy().into_owned()
        } else {
            String::new()
        };
        let mut uts: libc::utsname = unsafe { std::mem::zeroed() };
        let release = if unsafe { libc::uname(&mut uts) } == 0 {
            unsafe { std::ffi::CStr::from_ptr(uts.release.as_ptr()) }.to_string_lossy().into_owned()
        } else {
            String::new()
        };
        HostInfo {
            hostname,
            platform: if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS }.to_string(),
            arch: match std::env::consts::ARCH {
                "aarch64" => "arm64",
                "x86_64" => "x64",
                other => other,
            }
            .to_string(),
            release,
            user: std::env::var("USER").or_else(|_| std::env::var("LOGNAME")).unwrap_or_default(),
            root: root.to_string(),
            shell: crate::env::posix_shell().to_string(),
            browser,
            desktop,
        }
    }
}

pub fn agent() -> String {
    format!("pim-outpost/{}", env!("CARGO_PKG_VERSION"))
}

/// `hello`: sent once, as the first message of each connection.
pub fn hello(info: &HostInfo, control: &Control) -> String {
    json!({
        "type": "hello",
        "version": PROTOCOL_VERSION,
        "agent": agent(),
        "hostname": info.hostname,
        "platform": info.platform,
        "arch": info.arch,
        "release": info.release,
        "user": info.user,
        "root": info.root,
        "shell": info.shell,
        "browser": info.browser,
        "screen": false,
        "desktop": info.desktop,
        "headless": control.headless(),
        "availability": control.availability().as_str(),
        "epoch": control.epoch(),
        "capabilities": control.wire_capabilities(),
    })
    .to_string()
}

/// `capabilities_update`: what changed since `hello`, so the space stops sending what would be refused.
pub fn capabilities_update(control: &Control) -> String {
    json!({
        "type": "capabilities_update",
        "availability": control.availability().as_str(),
        "epoch": control.epoch(),
        "capabilities": control.wire_capabilities(),
    })
    .to_string()
}

pub fn reply_ok(id: &str, result: Value) -> String {
    json!({ "type": "reply", "id": id, "result": result }).to_string()
}

pub fn reply_err(id: &str, error: &CallError) -> String {
    json!({ "type": "reply", "id": id, "error": error.to_wire() }).to_string()
}

pub fn cdp(channel: u64, data: &str) -> String {
    json!({ "type": "cdp", "channel": channel, "data": data }).to_string()
}

pub fn cdp_closed(channel: u64) -> String {
    json!({ "type": "cdp_closed", "channel": channel }).to_string()
}

pub fn ws_exec(channel: u64, event: Value) -> String {
    json!({ "type": "ws_exec", "channel": channel, "event": event }).to_string()
}

/// A message from the space, read just enough to route it.
#[derive(Debug, Clone, PartialEq)]
pub enum Incoming {
    Call {
        id: String,
        op: String,
        args: Value,
    },
    /// Cancels one call by id, or every call in flight when there is no id.
    Cancel {
        id: Option<String>,
    },
    Cdp {
        channel: u64,
        data: String,
    },
    WsExecIn {
        channel: u64,
        data: Option<String>,
        end: bool,
    },
    WsExecPause {
        channel: u64,
        paused: bool,
    },
    WsExecClose {
        channel: u64,
    },
    /// Anything else: a message of a newer space, or a stream this computer does not offer. It is ignored, never answered.
    Ignored,
}

pub fn parse_incoming(text: &str) -> Incoming {
    let Ok(m) = serde_json::from_str::<Value>(text) else { return Incoming::Ignored };
    let channel = || m.get("channel").and_then(Value::as_u64);
    match m.get("type").and_then(Value::as_str) {
        Some("call") => match (m.get("id").and_then(Value::as_str), m.get("op").and_then(Value::as_str)) {
            (Some(id), Some(op)) => {
                Incoming::Call { id: id.to_string(), op: op.to_string(), args: m.get("args").filter(|a| a.is_object()).cloned().unwrap_or_else(|| json!({})) }
            }
            _ => Incoming::Ignored,
        },
        Some("cancel" | "abort") => Incoming::Cancel { id: m.get("id").and_then(Value::as_str).map(str::to_string) },
        Some("cdp") => match (channel(), m.get("data").and_then(Value::as_str)) {
            (Some(channel), Some(data)) => Incoming::Cdp { channel, data: data.to_string() },
            _ => Incoming::Ignored,
        },
        Some("ws_exec_in") => channel().map_or(Incoming::Ignored, |channel| Incoming::WsExecIn {
            channel,
            data: m.get("data").and_then(Value::as_str).map(str::to_string),
            end: m.get("end").and_then(Value::as_bool) == Some(true),
        }),
        Some("ws_exec_pause") => {
            channel().map_or(Incoming::Ignored, |channel| Incoming::WsExecPause { channel, paused: m.get("paused").and_then(Value::as_bool) == Some(true) })
        }
        Some("ws_exec_close") => channel().map_or(Incoming::Ignored, |channel| Incoming::WsExecClose { channel }),
        _ => Incoming::Ignored,
    }
}

/// The capabilities object of a `hello` or update, read back (the space's reading of it, and the tests').
pub fn read_capabilities(message: &Value) -> BTreeMap<String, (String, Option<String>)> {
    message
        .get("capabilities")
        .and_then(Value::as_object)
        .map(|caps| {
            caps.iter()
                .filter_map(|(k, v)| Some((k.clone(), (v.get("status")?.as_str()?.to_string(), v.get("reason").and_then(Value::as_str).map(str::to_string)))))
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::control::{ControlConfig, OsKind};

    #[test]
    fn a_call_is_read_with_its_id_op_and_args() {
        assert_eq!(
            parse_incoming(r#"{"type":"call","id":"call_1","op":"stat","args":{"path":"/workspace"}}"#),
            Incoming::Call { id: "call_1".into(), op: "stat".into(), args: json!({ "path": "/workspace" }) }
        );
        // No args, or args that are not an object, are an empty object.
        assert_eq!(parse_incoming(r#"{"type":"call","id":"c","op":"ping"}"#), Incoming::Call { id: "c".into(), op: "ping".into(), args: json!({}) });
        assert_eq!(parse_incoming(r#"{"type":"call","id":"c","op":"ping","args":[1]}"#), Incoming::Call { id: "c".into(), op: "ping".into(), args: json!({}) });
    }

    #[test]
    fn what_is_not_ours_is_ignored_and_never_answered() {
        for text in [
            "pong",
            "not json",
            r#"{"type":"call","op":"x"}"#,
            r#"{"type":"call","id":5,"op":"x"}"#,
            r#"{"type":"screen","channel":1,"data":"x"}"#,
            r#"{"type":"future_thing"}"#,
            r#"{"type":"cdp","channel":"1","data":"x"}"#,
            "{}",
        ] {
            assert_eq!(parse_incoming(text), Incoming::Ignored, "{text}");
        }
    }

    #[test]
    fn streams_and_cancels_are_routed() {
        assert_eq!(parse_incoming(r#"{"type":"cancel","id":"c1"}"#), Incoming::Cancel { id: Some("c1".into()) });
        assert_eq!(parse_incoming(r#"{"type":"abort"}"#), Incoming::Cancel { id: None });
        assert_eq!(parse_incoming(r#"{"type":"cdp","channel":3,"data":"{\"id\":1}"}"#), Incoming::Cdp { channel: 3, data: "{\"id\":1}".into() });
        assert_eq!(
            parse_incoming(r#"{"type":"ws_exec_in","channel":9,"data":"x","end":true}"#),
            Incoming::WsExecIn { channel: 9, data: Some("x".into()), end: true }
        );
        assert_eq!(parse_incoming(r#"{"type":"ws_exec_pause","channel":9,"paused":true}"#), Incoming::WsExecPause { channel: 9, paused: true });
        assert_eq!(parse_incoming(r#"{"type":"ws_exec_close","channel":9}"#), Incoming::WsExecClose { channel: 9 });
    }

    #[test]
    fn hello_says_what_the_relay_reads() {
        let control = Control::new(ControlConfig { os: OsKind::Linux, granted_roots: vec!["/tmp".into()], ..ControlConfig::default() });
        let info = HostInfo {
            hostname: "box".into(),
            platform: "linux".into(),
            arch: "x64".into(),
            release: "6".into(),
            user: "ada".into(),
            root: "/tmp".into(),
            shell: "/bin/bash".into(),
            browser: None,
            desktop: false,
        };
        let hello: Value = serde_json::from_str(&hello(&info, &control)).unwrap();
        assert_eq!(
            (hello["type"].as_str(), hello["version"].as_u64(), hello["root"].as_str(), hello["availability"].as_str()),
            (Some("hello"), Some(PROTOCOL_VERSION), Some("/tmp"), Some("online"))
        );
        assert!(hello["agent"].as_str().unwrap().starts_with("pim-outpost/"));
        assert_eq!((hello["screen"].as_bool(), hello["desktop"].as_bool(), hello["browser"].is_null()), (Some(false), Some(false), true));
        let caps = read_capabilities(&hello);
        assert_eq!(caps["files"].0, "enabled");
        assert_eq!(caps["coding_ws"].0, "enabled");
        assert_eq!(caps["desktop_read"].0, "unsupported");
        assert_eq!(caps["apps"].0, "unsupported");
        assert!(caps["terminal"].1.is_some(), "an unsupported capability says why");
        control.set_paused(true);
        let update: Value = serde_json::from_str(&capabilities_update(&control)).unwrap();
        assert_eq!((update["type"].as_str(), update["availability"].as_str()), (Some("capabilities_update"), Some("paused")));
        assert_eq!(read_capabilities(&update)["files"].0, "temporarily_unavailable");
    }

    #[test]
    fn replies_carry_a_result_or_the_error_the_relay_reads() {
        assert_eq!(serde_json::from_str::<Value>(&reply_ok("c1", json!({ "a": 1 }))).unwrap(), json!({ "type": "reply", "id": "c1", "result": { "a": 1 } }));
        let err: Value = serde_json::from_str(&reply_err("c2", &CallError::new("ENOENT", "gone"))).unwrap();
        assert_eq!(err["error"], json!({ "message": "gone", "code": "ENOENT" }));
        let conflict =
            CallError { message: "changed".into(), code: Some("conflict".into()), conflict: Some(json!({ "error": "conflict", "code": "hash_mismatch" })) };
        assert_eq!(serde_json::from_str::<Value>(&reply_err("c3", &conflict)).unwrap()["error"]["conflict"]["code"], "hash_mismatch");
    }
}
