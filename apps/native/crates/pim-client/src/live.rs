//! The Live protocol, as a state machine with no I/O: a port of `packages/shared/src/live-client.ts`.
//!
//! One WebSocket carries a cursor per followed topic, with HTTP snapshots underneath, so what is on screen never
//! waits on the socket. Only the topics the person is looking at are followed (`sidebar` and the open
//! `chat:<id>`). Every topic loads a bounded HTTP snapshot first; its `liveCursor`
//! (`partition:projectionVersion:commitSeq`, or none when the topic had no events) is where the subscription
//! starts. A cursor names a commit, not a position, so holes are Live's to detect: it replays what is missing, or says
//! `snapshot_required` and the snapshot is read again. `coalesced_progress` is the latest of replaceable progress a
//! slow reader skipped over. Close code 4003, or a snapshot refused with 401, 403 or 410, ends the session's access.
//! A socket that drops reconnects with backoff, resuming each topic from its last cursor.
//!
//! The core never opens a socket, waits or reads the clock: it takes what happened (`socket_opened`,
//! `socket_frame`, `snapshot_loaded`, a timer firing) and returns what to do ([`Output`]). `driver.rs` does it for real.

use std::collections::HashMap;
use std::time::Duration;

use serde_json::{Value, json};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveStatus {
    /// The socket is up and every followed topic is subscribed from a snapshot.
    Live,
    /// The socket is down, or a topic is still loading its snapshot.
    Syncing,
    /// Access ended or the client was stopped.
    Offline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotReason {
    Initial,
    /// Live said the cursor can no longer be resumed (`gap`, `projection_version` or `expired`).
    Required,
}

/// A frame that carries state, as the app is told of it. `kind` is `progress` for a coalesced update.
#[derive(Debug, Clone, PartialEq)]
pub struct LiveUpdate {
    pub topic: String,
    pub cursor: String,
    pub kind: String,
    pub data: Value,
    /// For `progress`: how many updates it stands for.
    pub skipped: Option<u64>,
}

/// How loading a topic's snapshot went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SnapshotResult {
    /// Loaded; subscribe from this cursor (none: from the start).
    Loaded { live_cursor: Option<String> },
    /// Pim answered with this status. 401, 403 and 410 end access; others are tried again.
    Refused(u16),
    /// No answer.
    Failed,
}

/// What the core asks its driver to do.
#[derive(Debug, Clone, PartialEq)]
pub enum Output {
    OpenSocket,
    /// Close the socket (code 1000) and forget it.
    CloseSocket,
    /// A text frame to send.
    Send(String),
    LoadSnapshot {
        topic: String,
        ask: u64,
        reason: SnapshotReason,
    },
    Update(LiveUpdate),
    /// Something happened the page should react to now (a notification, an approval, a setting, a file): told once, never replayed.
    Notice {
        kind: String,
        data: Value,
    },
    Status(LiveStatus),
    /// The socket itself opened or closed, apart from topics syncing.
    Connection(bool),
    /// Access ended: wipe what this device kept and show the sign-in screen.
    Unauthorized,
    /// Call `reconnect_due(id)` after `delay`.
    ScheduleReconnect {
        id: u64,
        delay: Duration,
    },
    /// Call `snapshot_retry_due(topic, ask, reason)` after `delay`.
    ScheduleSnapshotRetry {
        topic: String,
        ask: u64,
        reason: SnapshotReason,
        delay: Duration,
    },
}

const MAX_BACKOFF_MS: f64 = 15_000.0;

struct Topic {
    /// Where a subscription starts: the last cursor applied, else the snapshot's. `None` until the snapshot is taken;
    /// `Some(None)` when the topic had no events.
    cursor: Option<Option<String>>,
    /// The newest commit applied, per partition: a frame at or below it is a duplicate.
    seen: HashMap<String, u128>,
    /// Counts snapshots asked for, so an answer to an older ask is ignored.
    ask: u64,
    subscribed: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Socket {
    None,
    Connecting,
    Open,
}

/// `partition:projectionVersion:commitSeq` → (partition, commit).
pub fn commit_of(cursor: &str) -> Option<(String, u128)> {
    let mut parts = cursor.split(':');
    let (partition, version, commit) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || partition.is_empty() {
        return None;
    }
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(version) || !digits(commit) {
        return None;
    }
    Some((partition.to_string(), commit.parse().ok()?))
}

pub struct LiveCore {
    topics: HashMap<String, Topic>,
    /// Followed topic names in the order they were asked for, so frames sent are deterministic.
    order: Vec<String>,
    socket: Socket,
    open: bool,
    attempt: u32,
    retry: Option<u64>,
    next_retry_id: u64,
    status: LiveStatus,
    ended: bool,
    acks: Vec<String>,
    out: Vec<Output>,
    random: Box<dyn FnMut() -> f64 + Send>,
}

impl LiveCore {
    /// `random` returns a number in `[0, 1)` for backoff jitter.
    pub fn new(random: impl FnMut() -> f64 + Send + 'static) -> LiveCore {
        LiveCore {
            topics: HashMap::new(),
            order: Vec::new(),
            socket: Socket::None,
            open: false,
            attempt: 0,
            retry: None,
            next_retry_id: 0,
            status: LiveStatus::Syncing,
            ended: false,
            acks: Vec::new(),
            out: Vec::new(),
            random: Box::new(random),
        }
    }

    pub fn status(&self) -> LiveStatus {
        self.status
    }

    /// Whether the socket itself is up, as opposed to `status`, which is also `Syncing` while a newly followed topic
    /// loads over a socket that never dropped.
    pub fn connected(&self) -> bool {
        self.open
    }

    /// The cursor a topic would resume from, for tests and diagnostics.
    pub fn cursor(&self, topic: &str) -> Option<Option<&str>> {
        self.topics.get(topic).and_then(|t| t.cursor.as_ref()).map(|c| c.as_deref())
    }

    fn flush(&mut self) -> Vec<Output> {
        if let Some(last) = self.acks.pop() {
            self.acks.clear();
            self.send(json!({ "type": "ack", "cursor": last }));
        }
        std::mem::take(&mut self.out)
    }

    /// Follows exactly these topics: the ones that are on screen. Others are let go on the same socket.
    pub fn follow(&mut self, topics: &[&str]) -> Vec<Output> {
        if self.ended {
            return Vec::new();
        }
        let wanted: Vec<String> = topics.iter().map(|t| t.to_string()).collect();
        for name in self.order.clone() {
            if wanted.contains(&name) {
                continue;
            }
            let topic = self.topics.remove(&name);
            self.order.retain(|n| n != &name);
            if topic.is_some_and(|t| t.subscribed) {
                self.send(json!({ "type": "unsubscribe", "topic": name }));
            }
        }
        for name in &wanted {
            if self.topics.contains_key(name) {
                continue;
            }
            self.topics.insert(name.clone(), Topic { cursor: None, seen: HashMap::new(), ask: 0, subscribed: false });
            self.order.push(name.clone());
            self.snapshot(name, SnapshotReason::Initial);
        }
        if !wanted.is_empty() && self.socket == Socket::None && self.retry.is_none() {
            self.connect();
        }
        if wanted.is_empty() {
            self.hang_up();
        }
        self.refresh();
        self.flush()
    }

    /// Asks the server for something that is not a topic (watch a file, answer a canvas query); `false` when the
    /// socket is not open to say it.
    pub fn say(&mut self, kind: &str, data: Option<Value>) -> (bool, Vec<Output>) {
        if !self.open {
            return (false, Vec::new());
        }
        let mut frame = json!({ "type": "say", "kind": kind });
        if let Some(data) = data {
            frame["data"] = data;
        }
        self.send(frame);
        (true, self.flush())
    }

    /// Signing out, or access ended: nothing more is read or opened.
    pub fn stop(&mut self) -> Vec<Output> {
        self.end();
        self.flush()
    }

    fn end(&mut self) {
        self.ended = true;
        self.topics.clear();
        self.order.clear();
        self.hang_up();
        self.set_status(LiveStatus::Offline);
    }

    // ---- what happened ----

    /// The driver's socket opened.
    pub fn socket_opened(&mut self) -> Vec<Output> {
        if self.socket != Socket::Connecting {
            return Vec::new();
        }
        self.socket = Socket::Open;
        self.set_open(true);
        self.attempt = 0;
        for name in self.order.clone() {
            self.subscribe(&name);
        }
        self.refresh();
        self.flush()
    }

    /// A text frame arrived.
    pub fn socket_frame(&mut self, text: &str) -> Vec<Output> {
        if self.socket != Socket::Open {
            return Vec::new();
        }
        if let Ok(frame) = serde_json::from_str::<Value>(text) {
            self.receive(&frame);
        }
        self.flush()
    }

    /// The socket closed, or never opened (the driver reports a failed connection as 1006).
    pub fn socket_closed(&mut self, code: u16) -> Vec<Output> {
        if self.socket == Socket::None {
            return Vec::new();
        }
        self.socket = Socket::None;
        self.set_open(false);
        for topic in self.topics.values_mut() {
            topic.subscribed = false;
        }
        if code == 4003 {
            self.unauthorized();
            return self.flush();
        }
        self.refresh();
        if !self.topics.is_empty() {
            self.reconnect_later();
        }
        self.flush()
    }

    /// A snapshot the core asked for (`Output::LoadSnapshot`) finished.
    pub fn snapshot_loaded(&mut self, topic: &str, ask: u64, reason: SnapshotReason, result: SnapshotResult) -> Vec<Output> {
        if self.topics.get(topic).map(|t| t.ask) != Some(ask) {
            return Vec::new();
        }
        match result {
            SnapshotResult::Refused(401 | 403 | 410) => self.unauthorized(),
            SnapshotResult::Refused(_) | SnapshotResult::Failed => {
                // Not loaded: try again soon. The page keeps what it showed.
                let delay = self.backoff();
                self.out.push(Output::ScheduleSnapshotRetry { topic: topic.to_string(), ask, reason, delay });
            }
            SnapshotResult::Loaded { live_cursor } => {
                let at = live_cursor.as_deref().and_then(commit_of);
                if let Some(t) = self.topics.get_mut(topic) {
                    t.cursor = Some(live_cursor);
                    if let Some((partition, commit)) = at {
                        t.seen.insert(partition, commit);
                    }
                }
                self.subscribe(topic);
                self.refresh();
            }
        }
        self.flush()
    }

    /// The timer of `Output::ScheduleSnapshotRetry` fired.
    pub fn snapshot_retry_due(&mut self, topic: &str, ask: u64, reason: SnapshotReason) -> Vec<Output> {
        if !self.ended && self.topics.get(topic).map(|t| t.ask) == Some(ask) {
            self.snapshot(topic, reason);
        }
        self.flush()
    }

    /// The timer of `Output::ScheduleReconnect` fired.
    pub fn reconnect_due(&mut self, id: u64) -> Vec<Output> {
        if self.retry == Some(id) {
            self.connect();
        }
        self.flush()
    }

    /// Connects now instead of waiting out the backoff, as when the person comes back to the app. Does nothing unless a
    /// reconnect is being waited for; that wait's timer then finds nothing to do.
    pub fn retry_now(&mut self) -> Vec<Output> {
        if self.retry.is_some() {
            self.connect();
        }
        self.flush()
    }

    // ---- inside ----

    fn snapshot(&mut self, name: &str, reason: SnapshotReason) {
        let Some(topic) = self.topics.get_mut(name) else { return };
        topic.ask += 1;
        topic.subscribed = false;
        topic.cursor = None;
        topic.seen.clear();
        let ask = topic.ask;
        self.out.push(Output::LoadSnapshot { topic: name.to_string(), ask, reason });
    }

    fn subscribe(&mut self, name: &str) {
        if self.socket != Socket::Open {
            return;
        }
        let Some(topic) = self.topics.get_mut(name) else { return };
        let Some(cursor) = topic.cursor.clone() else { return };
        topic.subscribed = true;
        let mut frame = json!({ "type": "subscribe", "topic": name });
        if let Some(cursor) = cursor {
            frame["cursor"] = json!(cursor);
        }
        self.send(frame);
    }

    fn connect(&mut self) {
        self.retry = None;
        if self.ended {
            return;
        }
        self.socket = Socket::Connecting;
        self.out.push(Output::OpenSocket);
    }

    fn receive(&mut self, frame: &Value) {
        let text = |key: &str| frame.get(key).and_then(Value::as_str).map(str::to_string);
        match frame.get("type").and_then(Value::as_str) {
            Some(kind @ ("event" | "coalesced_progress")) => {
                let (Some(name), Some(cursor)) = (text("topic"), text("cursor")) else { return };
                let Some(topic) = self.topics.get_mut(&name) else { return };
                if !topic.subscribed {
                    return;
                }
                let Some((partition, commit)) = commit_of(&cursor) else { return };
                // Delivered already, by a replay or an earlier frame.
                if topic.seen.get(&partition).is_some_and(|seen| *seen >= commit) {
                    return;
                }
                topic.seen.insert(partition, commit);
                topic.cursor = Some(Some(cursor.clone()));
                let data = frame.get("data").cloned().unwrap_or(Value::Null);
                let update = if kind == "event" {
                    LiveUpdate { topic: name, cursor: cursor.clone(), kind: text("kind").unwrap_or_default(), data, skipped: None }
                } else {
                    LiveUpdate {
                        topic: name,
                        cursor: cursor.clone(),
                        kind: "progress".into(),
                        data,
                        skipped: Some(frame.get("skipped").and_then(Value::as_u64).unwrap_or(0)),
                    }
                };
                self.out.push(Output::Update(update));
                self.acks.push(cursor);
            }
            Some("notice") => {
                let kind = text("kind").unwrap_or_default();
                self.out.push(Output::Notice { kind, data: frame.get("data").cloned().unwrap_or(Value::Null) });
            }
            Some("snapshot_required") => {
                if let Some(name) = text("topic").filter(|n| self.topics.contains_key(n)) {
                    self.snapshot(&name, SnapshotReason::Required);
                }
                self.refresh();
            }
            // `ack`, `cursor_replay` and `error` change nothing the page shows.
            _ => self.refresh(),
        }
    }

    fn unauthorized(&mut self) {
        if self.ended {
            return;
        }
        self.end();
        self.out.push(Output::Unauthorized);
    }

    fn send(&mut self, frame: Value) {
        if self.socket == Socket::Open {
            self.out.push(Output::Send(frame.to_string()));
        }
    }

    fn hang_up(&mut self) {
        self.retry = None;
        let had_socket = self.socket != Socket::None;
        self.socket = Socket::None;
        self.set_open(false);
        for topic in self.topics.values_mut() {
            topic.subscribed = false;
        }
        if had_socket {
            self.out.push(Output::CloseSocket);
        }
    }

    /// The socket connects again after a backoff; one wait at a time.
    fn reconnect_later(&mut self) {
        if self.retry.is_some() || self.ended {
            return;
        }
        self.next_retry_id += 1;
        let id = self.next_retry_id;
        self.retry = Some(id);
        let delay = self.backoff();
        self.out.push(Output::ScheduleReconnect { id, delay });
    }

    /// Exponential from 500 ms to 15 s, then jittered between half and the whole of it.
    pub fn backoff(&mut self) -> Duration {
        let ms = MAX_BACKOFF_MS.min(500.0 * 2f64.powi(self.attempt as i32));
        self.attempt = self.attempt.saturating_add(1).min(30);
        let jittered = (ms / 2.0 + (self.random)() * ms / 2.0).round();
        Duration::from_millis(jittered as u64)
    }

    fn refresh(&mut self) {
        if self.ended {
            return;
        }
        let synced = self.open && self.topics.values().all(|t| t.subscribed);
        self.set_status(if synced { LiveStatus::Live } else { LiveStatus::Syncing });
    }

    fn set_open(&mut self, open: bool) {
        if open != self.open {
            self.open = open;
            self.out.push(Output::Connection(open));
        }
    }

    fn set_status(&mut self, status: LiveStatus) {
        if status != self.status {
            self.status = status;
            self.out.push(Output::Status(status));
        }
    }
}

/// A canvas instruction delivered over LiveSocket (`canvas_open`, `pimos_open`, or `canvas_query`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CanvasNotice {
    /// Open a workspace file (such as `/workspace/demos/openui-demo.openui`) in a chat's canvas.
    OpenFile { session: Option<String>, path: String, line: Option<u32> },
    /// Open a static computer app in a chat's canvas (`canvas_open_app` / `pim app open`).
    OpenApp { session: Option<String>, app_id: String, document: Option<String> },
    /// Open an http(s) URL in the person's browser (`pimos_open` with `kind: "app"`).
    OpenBrowser { url: String },
    /// The agent asked what tabs or selection are currently open in the active chat's canvas.
    Query { session: String, request: String, what: String },
}

fn valid_workspace_path(path: &str) -> bool {
    let trimmed = path.trim();
    if !trimmed.starts_with("/workspace/") {
        return false;
    }
    if trimmed.chars().any(|c| matches!(c, '?' | '#' | '\\' | '\u{0000}'..='\u{001f}' | '\u{007f}'..='\u{009f}')) {
        return false;
    }
    let parts: Vec<&str> = trimmed.split('/').collect();
    parts.len() >= 3 && !parts[2..].iter().any(|p| p.is_empty() || *p == "." || *p == "..")
}

/// Parses a LiveSocket notice (`kind`, `data`) into a typed [`CanvasNotice`], matching
/// `packages/server/src/canvas-tools.ts`, `packages/app/src/pimos-hooks.ts`, and `web/src/lib/pimos-links.ts`.
pub fn parse_canvas_notice(kind: &str, data: &Value) -> Option<CanvasNotice> {
    let obj = data.as_object()?;
    let non_empty = |key: &str| obj.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    match kind {
        "canvas_open" => {
            let path = non_empty("path").filter(|p| valid_workspace_path(p))?;
            let session = non_empty("session").or_else(|| non_empty("chatId"));
            let line = obj.get("line").and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok()).filter(|n| *n > 0);
            Some(CanvasNotice::OpenFile { session, path, line })
        }
        "pimos_open" => {
            let session = non_empty("chatId").or_else(|| non_empty("session"));
            let target = obj.get("target")?.as_object()?;
            let t_str = |key: &str| target.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
            match target.get("kind").and_then(Value::as_str)? {
                "file" => {
                    let path = t_str("path").filter(|p| valid_workspace_path(p))?;
                    Some(CanvasNotice::OpenFile { session, path, line: None })
                }
                "computer-app" => {
                    let app_id = t_str("appId")?;
                    let document = match t_str("document") {
                        Some(doc) if valid_workspace_path(&doc) => Some(doc),
                        Some(_) => return None,
                        None => None,
                    };
                    Some(CanvasNotice::OpenApp { session, app_id, document })
                }
                "app" => {
                    let url = t_str("url")?;
                    let lower = url.to_ascii_lowercase();
                    (lower.starts_with("https://") || lower.starts_with("http://")).then_some(CanvasNotice::OpenBrowser { url })
                }
                _ => None,
            }
        }
        "canvas_query" => {
            let session = non_empty("session")?;
            let request = non_empty("request")?;
            let what = non_empty("what")?;
            Some(CanvasNotice::Query { session, request, what })
        }
        _ => None,
    }
}

#[cfg(test)]
mod canvas_notice_tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn canvas_notices_name_a_workspace_file_an_app_or_a_page_and_refuse_anything_else() {
        let open = |session: Option<&str>, path: &str, line| CanvasNotice::OpenFile { session: session.map(str::to_string), path: path.into(), line };
        assert_eq!(
            parse_canvas_notice("canvas_open", &json!({ "session": "c1", "path": "/workspace/demos/openui-demo.openui", "line": 7 })),
            Some(open(Some("c1"), "/workspace/demos/openui-demo.openui", Some(7)))
        );
        assert_eq!(
            parse_canvas_notice("pimos_open", &json!({ "chatId": "c2", "target": { "kind": "file", "path": "/workspace/a.md" } })),
            Some(open(Some("c2"), "/workspace/a.md", None))
        );
        assert_eq!(
            parse_canvas_notice("pimos_open", &json!({ "target": { "kind": "computer-app", "appId": "app1", "document": "/workspace/a.openui" } })),
            Some(CanvasNotice::OpenApp { session: None, app_id: "app1".into(), document: Some("/workspace/a.openui".into()) })
        );
        assert_eq!(
            parse_canvas_notice("pimos_open", &json!({ "target": { "kind": "app", "url": "https://example.com/x" } })),
            Some(CanvasNotice::OpenBrowser { url: "https://example.com/x".into() })
        );
        assert_eq!(
            parse_canvas_notice("canvas_query", &json!({ "session": "c1", "request": "r1", "what": "tabs" })),
            Some(CanvasNotice::Query { session: "c1".into(), request: "r1".into(), what: "tabs".into() })
        );

        for (kind, data) in [
            ("canvas_open", json!({ "path": "/etc/passwd" })),
            ("canvas_open", json!({ "path": "/workspace/../x.openui" })),
            ("canvas_open", json!({ "path": "/workspace/x.openui?y=1" })),
            ("canvas_open", json!({ "path": "/workspace/" })),
            ("pimos_open", json!({ "target": { "kind": "app", "url": "javascript:alert(1)" } })),
            ("pimos_open", json!({ "target": { "kind": "computer-app", "appId": "a", "document": "/tmp/x" } })),
            ("canvas_query", json!({ "session": "c1" })),
            ("file_changed", json!({ "path": "/workspace/x.openui" })),
        ] {
            assert_eq!(parse_canvas_notice(kind, &data), None, "{kind} {data}");
        }
    }
}
