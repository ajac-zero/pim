//! What the app reads from the engine: a stream of events and, at any moment, one snapshot of everything it would draw. The engine
//! never calls the UI; it sends here, and the UI takes from its own receiver when it wakes.

use std::collections::{BTreeMap, VecDeque};
use std::sync::Mutex;
use std::sync::mpsc::{Receiver, Sender, channel};

use serde::Serialize;

use crate::control::{Availability, Capability, CapabilityState, TaskInfo, now_ms};
use crate::journal::Receipt;
use crate::redact::redact_secrets;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionState {
    /// Not running: before `start`, or after `stop`.
    Stopped,
    Connecting,
    Connected,
    /// Waiting out a backoff before the next attempt.
    Reconnecting,
    /// Another computer connected with this token, so this one stopped for good.
    Replaced,
    /// Pim refused the token: pair again.
    Unauthorized,
}

/// Where the engine says what it is doing.
pub type Logger = std::sync::Arc<dyn Fn(LogLevel, &str) + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LogLevel {
    Info,
    Warn,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LogLine {
    pub at_ms: u64,
    pub level: LogLevel,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Snapshot {
    pub connection: ConnectionState,
    pub availability: Availability,
    pub paused: bool,
    pub epoch: u64,
    pub capabilities: BTreeMap<Capability, CapabilityState>,
    pub tasks: Vec<TaskInfo>,
    pub recent_receipts: Vec<Receipt>,
    pub log: Vec<LogLine>,
    /// How many connections have been opened since start.
    pub connections: u64,
    pub device_name: String,
    pub outpost_id: String,
    pub server: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Connection(ConnectionState),
    /// The control plane changed (a pause, a permission, a task began or ended): read [`Snapshot`] again.
    StateChanged,
    TaskBegan(TaskInfo),
    TaskEnded {
        task_id: String,
    },
    Receipt(Receipt),
    Log(LogLine),
}

/// A bounded in-memory log: the newest lines, with secrets masked as they come in.
pub struct LogRing {
    capacity: usize,
    lines: Mutex<VecDeque<LogLine>>,
}

impl LogRing {
    pub fn new(capacity: usize) -> LogRing {
        LogRing { capacity: capacity.max(1), lines: Mutex::new(VecDeque::new()) }
    }

    pub fn push(&self, level: LogLevel, message: &str) -> LogLine {
        let line = LogLine { at_ms: now_ms(), level, message: redact_secrets(message) };
        let mut lines = self.lines.lock().unwrap_or_else(|e| e.into_inner());
        if lines.len() == self.capacity {
            lines.pop_front();
        }
        lines.push_back(line.clone());
        line
    }

    pub fn lines(&self) -> Vec<LogLine> {
        self.lines.lock().unwrap_or_else(|e| e.into_inner()).iter().cloned().collect()
    }
}

/// Fans events out to every receiver that asked. A receiver that was dropped is forgotten.
#[derive(Default)]
pub struct EventBus {
    senders: Mutex<Vec<Sender<Event>>>,
}

impl EventBus {
    pub fn subscribe(&self) -> Receiver<Event> {
        let (tx, rx) = channel();
        self.senders.lock().unwrap_or_else(|e| e.into_inner()).push(tx);
        rx
    }

    pub fn send(&self, event: Event) {
        self.senders.lock().unwrap_or_else(|e| e.into_inner()).retain(|tx| tx.send(event.clone()).is_ok());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_log_keeps_the_newest_lines_and_masks_secrets() {
        let ring = LogRing::new(3);
        for i in 0..5 {
            ring.push(LogLevel::Info, &format!("line {i} pimc_o_x_secret"));
        }
        let lines = ring.lines();
        assert_eq!(
            lines.iter().map(|l| l.message.as_str()).collect::<Vec<_>>(),
            ["line 2 pimc_[REDACTED]", "line 3 pimc_[REDACTED]", "line 4 pimc_[REDACTED]"]
        );
    }

    #[test]
    fn a_dropped_receiver_is_forgotten_and_the_rest_still_hear() {
        let bus = EventBus::default();
        let keep = bus.subscribe();
        drop(bus.subscribe());
        bus.send(Event::StateChanged);
        bus.send(Event::Connection(ConnectionState::Connected));
        assert_eq!(keep.try_iter().count(), 2);
        assert_eq!(bus.senders.lock().unwrap().len(), 1);
    }
}
