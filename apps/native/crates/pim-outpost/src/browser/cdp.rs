//! A Chrome DevTools Protocol connection: JSON messages over a WebSocket, a command with an `id` answered by a message with the same
//! `id`, and everything else an event. One connection serves two users. The space's own browser driver sends raw messages through it
//! and gets every message back (so its ids and sessions are its own), and this Outpost's local driver makes numbered calls whose ids
//! start high enough never to meet the space's, and whose answers are kept to itself.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};

use crate::ws::{self, WsIn, WsPeer};

/// Ids of this side's own commands start here; the space's count up from 1.
pub const OWN_ID_BASE: u64 = 1 << 40;

#[derive(Debug, Clone, PartialEq)]
pub enum CdpError {
    /// Chrome answered the command with an error.
    Protocol {
        code: i64,
        message: String,
    },
    Timeout(String),
    Closed,
    Connect(String),
}

impl std::fmt::Display for CdpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CdpError::Protocol { code, message } => write!(f, "{message} ({code})"),
            CdpError::Timeout(method) => write!(f, "Chrome did not answer {method} in time"),
            CdpError::Closed => f.write_str("The browser connection closed"),
            CdpError::Connect(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for CdpError {}

type Pending = Arc<Mutex<HashMap<u64, Sender<Result<Value, CdpError>>>>>;

/// A DevTools event: its method, its params and the session it came from.
pub type CdpEvent = (String, Value, Option<String>);
type Subscribers = Arc<Mutex<Vec<Sender<CdpEvent>>>>;

/// What one message of the protocol is, read just enough to route it.
#[derive(Debug, PartialEq)]
pub enum Frame {
    /// The answer to a command: its id, and its result or error.
    Response {
        id: u64,
        outcome: Result<Value, (i64, String)>,
        session_id: Option<String>,
    },
    Event {
        method: String,
        params: Value,
        session_id: Option<String>,
    },
}

/// Reads one DevTools message. Anything that is neither a response nor an event is `None`.
pub fn parse_frame(text: &str) -> Option<Frame> {
    let v: Value = serde_json::from_str(text).ok()?;
    let session_id = v.get("sessionId").and_then(Value::as_str).map(str::to_string);
    if let Some(id) = v.get("id").and_then(Value::as_u64) {
        let outcome = match v.get("error") {
            Some(error) => Err((
                error.get("code").and_then(Value::as_i64).unwrap_or(-32000),
                error.get("message").and_then(Value::as_str).unwrap_or("The browser failed").to_string(),
            )),
            None => Ok(v.get("result").cloned().unwrap_or(Value::Null)),
        };
        return Some(Frame::Response { id, outcome, session_id });
    }
    let method = v.get("method").and_then(Value::as_str)?.to_string();
    Some(Frame::Event { method, params: v.get("params").cloned().unwrap_or(Value::Null), session_id })
}

/// A command as it goes on the wire.
pub fn command(id: u64, method: &str, params: &Value, session_id: Option<&str>) -> String {
    let mut message = json!({ "id": id, "method": method });
    if !params.is_null() {
        message["params"] = params.clone();
    }
    if let Some(session) = session_id {
        message["sessionId"] = json!(session);
    }
    message.to_string()
}

pub struct CdpConnection {
    peer: WsPeer,
    pending: Pending,
    next_id: AtomicU64,
    closed: Arc<AtomicBool>,
    events: Subscribers,
}

impl CdpConnection {
    /// Connects to a DevTools WebSocket (`ws://127.0.0.1:<port>/devtools/...`). `forward` gets every message that is not the answer
    /// to one of this side's own commands, as the text Chrome sent; `on_close` runs once when the connection ends.
    pub fn connect(url: &str, forward: Option<Box<dyn Fn(String) + Send + Sync>>, on_close: Box<dyn Fn() + Send + Sync>) -> Result<CdpConnection, CdpError> {
        let socket = ws::connect(url, None, Duration::from_secs(10)).map_err(|e| CdpError::Connect(e.to_string()))?;
        let pending: Pending = Arc::default();
        let closed = Arc::new(AtomicBool::new(false));
        let events: Subscribers = Arc::default();
        let (p, c, ev) = (pending.clone(), closed.clone(), events.clone());
        let (peer, _thread) = ws::spawn(socket, "pim-cdp", move |incoming| match incoming {
            WsIn::Text(text) => {
                match parse_frame(&text) {
                    Some(Frame::Response { id, outcome, .. }) if id >= OWN_ID_BASE => {
                        if let Some(waiter) = p.lock().unwrap_or_else(|e| e.into_inner()).remove(&id) {
                            let _ = waiter.send(outcome.map_err(|(code, message)| CdpError::Protocol { code, message }));
                        }
                        return;
                    }
                    Some(Frame::Event { method, params, session_id }) => {
                        ev.lock().unwrap_or_else(|e| e.into_inner()).retain(|tx| tx.send((method.clone(), params.clone(), session_id.clone())).is_ok());
                    }
                    _ => {}
                }
                if let Some(forward) = &forward {
                    forward(text);
                }
            }
            WsIn::Binary(_) => {}
            WsIn::Closed { .. } => {
                c.store(true, Ordering::SeqCst);
                for (_, waiter) in p.lock().unwrap_or_else(|e| e.into_inner()).drain() {
                    let _ = waiter.send(Err(CdpError::Closed));
                }
                on_close();
            }
        });
        Ok(CdpConnection { peer, pending, next_id: AtomicU64::new(OWN_ID_BASE), closed, events })
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Sends a message the space's browser driver made, as it is.
    pub fn send_raw(&self, text: String) -> bool {
        !self.is_closed() && self.peer.send_text(text)
    }

    /// Events of this connection's pages: method, params and the session they came from.
    pub fn subscribe(&self) -> Receiver<CdpEvent> {
        let (tx, rx) = channel();
        self.events.lock().unwrap_or_else(|e| e.into_inner()).push(tx);
        rx
    }

    /// Sends a command and waits for its answer.
    pub fn call(&self, method: &str, params: Value, session_id: Option<&str>, timeout: Duration) -> Result<Value, CdpError> {
        if self.is_closed() {
            return Err(CdpError::Closed);
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = channel();
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id, tx);
        if !self.peer.send_text(command(id, method, &params, session_id)) {
            self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            return Err(CdpError::Closed);
        }
        match rx.recv_timeout(timeout) {
            Ok(outcome) => outcome,
            Err(RecvTimeoutError::Timeout) => {
                self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
                Err(CdpError::Timeout(method.to_string()))
            }
            Err(RecvTimeoutError::Disconnected) => Err(CdpError::Closed),
        }
    }

    pub fn close(&self) {
        self.peer.close(1000, "");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn responses_and_events_are_told_apart() {
        assert_eq!(
            parse_frame(r#"{"id":3,"result":{"targetId":"T"}}"#),
            Some(Frame::Response { id: 3, outcome: Ok(json!({ "targetId": "T" })), session_id: None })
        );
        assert_eq!(
            parse_frame(r#"{"id":4,"sessionId":"S","error":{"code":-32601,"message":"nope"}}"#),
            Some(Frame::Response { id: 4, outcome: Err((-32601, "nope".into())), session_id: Some("S".into()) })
        );
        assert_eq!(
            parse_frame(r#"{"method":"Page.loadEventFired","params":{"timestamp":1},"sessionId":"S"}"#),
            Some(Frame::Event { method: "Page.loadEventFired".into(), params: json!({ "timestamp": 1 }), session_id: Some("S".into()) })
        );
        assert_eq!(parse_frame("not json"), None);
        assert_eq!(parse_frame(r#"{"hello":1}"#), None);
    }

    #[test]
    fn a_command_carries_its_session_and_leaves_out_empty_params() {
        let with: Value = serde_json::from_str(&command(7, "Page.enable", &Value::Null, Some("S"))).unwrap();
        assert_eq!(with, json!({ "id": 7, "method": "Page.enable", "sessionId": "S" }));
        let without: Value = serde_json::from_str(&command(8, "Target.getTargets", &json!({ "a": 1 }), None)).unwrap();
        assert_eq!(without, json!({ "id": 8, "method": "Target.getTargets", "params": { "a": 1 } }));
    }
}
