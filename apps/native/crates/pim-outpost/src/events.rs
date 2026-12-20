//! What the engine tells the app: connection changes, state changes, what it did and what it said. The app reads them from a channel, one
//! per subscriber, and can ask for a [`Snapshot`](crate::outpost::Snapshot) at any time instead of keeping up.

use std::sync::Mutex;
use std::sync::mpsc::{Receiver, Sender, channel};

use crate::journal::{LogLine, Receipt};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectionState {
    /// Not started, or stopped by the person.
    Stopped,
    Connecting,
    Connected {
        since_ms: u64,
        session: u64,
    },
    /// The connection is down; it tries again in `retry_in_ms`.
    Disconnected {
        reason: String,
        retry_in_ms: u64,
    },
    /// The space refused the credential: it was revoked, or is not a device credential. It keeps trying, slowly.
    Refused {
        status: u16,
    },
    /// Another computer connected with this credential, so this one stopped for good.
    Replaced,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Connection(ConnectionState),
    /// The control plane changed (paused, a permission, a task began or ended): ask for a snapshot.
    State,
    Log(LogLine),
    Receipt(Receipt),
}

/// Fans events out to everyone who subscribed; a subscriber that went away is dropped.
#[derive(Default)]
pub struct EventBus {
    subscribers: Mutex<Vec<Sender<Event>>>,
}

impl EventBus {
    pub fn new() -> EventBus {
        EventBus::default()
    }

    pub fn subscribe(&self) -> Receiver<Event> {
        let (tx, rx) = channel();
        self.subscribers.lock().unwrap().push(tx);
        rx
    }

    pub fn publish(&self, event: Event) {
        self.subscribers.lock().unwrap().retain(|s| s.send(event.clone()).is_ok());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_subscriber_hears_every_event_and_a_gone_one_is_dropped() {
        let bus = EventBus::new();
        let (a, b) = (bus.subscribe(), bus.subscribe());
        bus.publish(Event::State);
        drop(b);
        bus.publish(Event::Connection(ConnectionState::Replaced));
        assert_eq!(a.try_iter().collect::<Vec<_>>(), [Event::State, Event::Connection(ConnectionState::Replaced)]);
        assert_eq!(bus.subscribers.lock().unwrap().len(), 1);
    }
}
