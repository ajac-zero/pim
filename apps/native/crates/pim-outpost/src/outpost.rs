//! The Outpost as the app uses it: start it from a paired credential, ask what state it is in, pause and resume it, stop what it is running, and
//! read what it did. Nothing here draws anything: `pim-app` turns [`Snapshot`]s and [`Event`]s into a window and a menu.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use crate::control::{Availability, Capability, CapabilityState, Permissions, Status, StopOutcome};
use crate::credentials::DeviceCredentials;
use crate::engine::{Engine, EngineConfig};
use crate::error::Result;
use crate::events::{ConnectionState, Event, EventBus};
use crate::journal::{LogLine, Receipt};
use crate::platform::Pane;
use crate::session::{Session, SessionConfig};

#[derive(Debug, Clone, PartialEq)]
pub struct TaskInfo {
    pub id: String,
    pub description: String,
    pub agent: Option<String>,
    pub started_at_ms: u64,
}

/// Everything the app shows, at one moment.
#[derive(Debug, Clone, PartialEq)]
pub struct Snapshot {
    pub outpost_id: String,
    pub name: String,
    pub server: String,
    pub connection: ConnectionState,
    pub availability: Availability,
    pub paused: bool,
    pub epoch: u64,
    pub capabilities: Vec<(Capability, CapabilityState)>,
    pub permissions: Permissions,
    pub tasks: Vec<TaskInfo>,
    /// Observations the space has not taken yet, and the triggers observed now.
    pub pending_observations: usize,
    pub running_triggers: Vec<String>,
}

pub struct Outpost {
    engine: Arc<Engine>,
    credentials: DeviceCredentials,
    session: Session,
    connection: Arc<Mutex<ConnectionState>>,
    stopping: Arc<AtomicBool>,
    threads: Mutex<Vec<JoinHandle<()>>>,
}

impl Outpost {
    /// Starts the engine and connects. The credential names the Pim; `config` says where this computer keeps its state and what it grants.
    pub fn start(config: EngineConfig, session: SessionConfig) -> Result<Outpost> {
        let credentials = config.credentials.clone();
        let bus = Arc::new(EventBus::new());
        let engine = Engine::new(config, bus.clone())?;
        let connection = Arc::new(Mutex::new(ConnectionState::Connecting));
        let stopping = Arc::new(AtomicBool::new(false));
        let mut threads = Vec::new();

        // The connection's state is kept from the events, so a snapshot can say it without asking the loop.
        let (events, state) = (bus.subscribe(), connection.clone());
        threads.push(std::thread::spawn(move || {
            while let Ok(event) = events.recv() {
                if let Event::Connection(new) = event {
                    let done = matches!(new, ConnectionState::Stopped | ConnectionState::Replaced);
                    *state.lock().unwrap() = new;
                    if done {
                        break;
                    }
                }
            }
        }));

        // Any change of the control plane reaches the app, the space and the triggers runtime. The space is told only when what it reads changed.
        let (watched, last_told) = (engine.clone(), Mutex::new(String::new()));
        engine.control.on_change(move || {
            watched.events.publish(Event::State);
            let advert = format!("{}|{}|{}", watched.control.availability().as_str(), watched.control.epoch(), watched.control.capabilities_json());
            let mut told = last_told.lock().unwrap();
            if *told != advert {
                *told = advert;
                drop(told);
                watched.push_capabilities();
            }
            if let Some(triggers) = &watched.triggers {
                if watched.control.capability(Capability::Triggers).status == Status::Enabled {
                    triggers.resume();
                } else {
                    triggers.suspend();
                }
            }
        });

        // What the operating system lets this program do can change while it runs: the person grants it in System Settings.
        let (engine_for_permissions, flag) = (engine.clone(), stopping.clone());
        threads.push(std::thread::spawn(move || {
            let platform = crate::platform::system();
            while !flag.load(Ordering::SeqCst) {
                for _ in 0..40 {
                    if flag.load(Ordering::SeqCst) {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                engine_for_permissions.refresh_permissions(&*platform);
            }
        }));

        let session = Session::start(engine.clone(), credentials.clone(), session);
        Ok(Outpost { engine, credentials, session, connection, stopping, threads: Mutex::new(threads) })
    }

    /// Events as they happen: connection changes, state changes, what the Outpost said, receipts.
    pub fn subscribe(&self) -> Receiver<Event> {
        self.engine.events.subscribe()
    }

    pub fn snapshot(&self) -> Snapshot {
        let control = &self.engine.control;
        let triggers = self.engine.triggers.as_ref();
        // Read once: a second lock inside the same expression would wait on the first.
        let connection = self.connection.lock().unwrap().clone();
        Snapshot {
            outpost_id: self.credentials.outpost_id.clone(),
            name: self.credentials.name.clone(),
            server: self.credentials.server.clone(),
            availability: if matches!(connection, ConnectionState::Connected { .. }) { control.availability() } else { Availability::Offline },
            connection,
            paused: control.paused(),
            epoch: control.epoch(),
            capabilities: control.capabilities().into_iter().collect(),
            permissions: control.permissions(),
            tasks: control
                .active_tasks()
                .into_iter()
                .map(|t| TaskInfo { id: t.task_id, description: t.description, agent: t.agent, started_at_ms: t.started_at_ms })
                .collect(),
            pending_observations: triggers.map(|t| t.pending()).unwrap_or(0),
            running_triggers: triggers.map(|t| t.running()).unwrap_or_default(),
        }
    }

    /// Refuses new calls (the space is told at once) until `resume`. What is running keeps running; Stop ends it.
    pub fn pause(&self) {
        self.engine.control.set_paused(true);
    }

    pub fn resume(&self) {
        self.engine.control.set_paused(false);
    }

    /// Ends what the Outpost is running for the space (each command's own process group, nothing else), and moves the epoch so what the space
    /// queued behind it is refused as stale.
    pub fn stop_current_tasks(&self) -> StopOutcome {
        self.engine.control.stop_current_tasks(Duration::from_millis(300))
    }

    /// Turns a capability off for good until the person turns it on again. This always wins over what the space approved.
    pub fn revoke(&self, capability: Capability) {
        self.engine.control.revoke_locally(capability);
    }

    pub fn restore(&self, capability: Capability) {
        self.engine.control.restore_local_grant(capability);
    }

    pub fn set_enabled(&self, capability: Capability, enabled: bool) {
        self.engine.control.set_enabled(capability, enabled);
    }

    /// The newest receipts first.
    pub fn receipts(&self, limit: usize) -> Vec<Receipt> {
        self.engine.journal.recent(limit)
    }

    pub fn logs(&self) -> Vec<LogLine> {
        self.engine.logs.lines()
    }

    /// Opens the System Settings pane where a blocked permission is granted.
    pub fn open_settings(&self, pane: Pane) -> std::result::Result<(), crate::platform::PlatformError> {
        crate::platform::system().open_settings(pane)
    }

    /// Reads the operating system's permissions again now.
    pub fn refresh_permissions(&self) {
        self.engine.refresh_permissions(&*crate::platform::system());
    }

    /// Closes the connection with a clean close, ends every command, observer and browser it started, and stops for good.
    pub fn shutdown(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        self.session.stop();
        self.engine.shutdown();
        for thread in std::mem::take(&mut *self.threads.lock().unwrap()) {
            let _ = thread.join();
        }
    }
}

impl Drop for Outpost {
    fn drop(&mut self) {
        self.shutdown();
    }
}
