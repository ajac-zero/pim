//! The Outpost inside the window. The engine (`pim-outpost`) runs in the background; this keeps the last picture of it
//! the screen draws, turns presses into its calls, and does the things that need Pim's API (pairing, unpairing) off the
//! UI thread. Nothing here waits on the network or on a command.

use std::sync::Arc;

use pim_client::Error as ClientError;
use pim_outpost::outpost::{LinkState, Snapshot};
use pim_outpost::{Outpost, OutpostConfig, Pane};
use rune::{TextEdit, Tx};

use crate::state::{Pim, line};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Busy {
    Pairing,
    Unpairing,
}

/// How an Outpost is made from the thing it calls to say "something changed". Tests give theirs, with a fake platform and
/// credential store; the app's own is the platform's.
pub type Setup = Box<dyn Fn(Arc<dyn Fn() + Send + Sync>) -> OutpostConfig + Send>;

pub struct OutpostPanel {
    pub engine: Option<Outpost>,
    pub snap: Option<Snapshot>,
    /// The name this computer is paired under: the host's, until the person changes it.
    pub name: TextEdit,
    pub busy: Option<Busy>,
    pub error: Option<String>,
    pub confirm_unpair: bool,
    pub setup: Option<Setup>,
    /// False for headless renders, which never start an Outpost.
    pub enabled: bool,
}

impl OutpostPanel {
    pub fn new() -> OutpostPanel {
        OutpostPanel {
            engine: None,
            snap: None,
            name: line(&pim_outpost::pairing::default_name()),
            busy: None,
            error: None,
            confirm_unpair: false,
            setup: None,
            enabled: true,
        }
    }

    /// What the sidebar badge says, and in what tone.
    pub fn badge(&self) -> (String, Tone) {
        let Some(snap) = &self.snap else { return ("Not paired".into(), Tone::Quiet) };
        let tasks = snap.tasks.len();
        let with_tasks = |label: &str| if tasks > 0 { format!("{label} · {tasks} {}", if tasks == 1 { "task" } else { "tasks" }) } else { label.to_string() };
        if snap.paired.is_none() {
            return ("Not paired".into(), Tone::Quiet);
        }
        if snap.paused {
            return (with_tasks("Paused"), Tone::Warn);
        }
        match &snap.link {
            LinkState::NotPaired => ("Not paired".into(), Tone::Quiet),
            LinkState::Online => (with_tasks("Online"), Tone::Good),
            LinkState::Connecting | LinkState::Reconnecting { .. } => ("Connecting".into(), Tone::Warn),
            LinkState::Offline => ("Offline".into(), Tone::Quiet),
            LinkState::Replaced => ("Replaced".into(), Tone::Bad),
            LinkState::Revoked => ("Removed".into(), Tone::Bad),
        }
    }
}

impl Default for OutpostPanel {
    fn default() -> Self {
        OutpostPanel::new()
    }
}

impl Drop for OutpostPanel {
    fn drop(&mut self) {
        // the app is closing: what agents were running here ends with it
        if let Some(engine) = self.engine.take() {
            engine.shutdown();
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Good,
    Warn,
    Bad,
    Quiet,
}

impl Pim {
    /// Makes the Outpost, and connects it at once when this computer is paired and not paused.
    pub fn init_outpost(&mut self) {
        if !self.outpost.enabled || self.outpost.engine.is_some() {
            return;
        }
        let Some(handle) = self.handle.clone() else { return };
        let wake: Arc<dyn Fn() + Send + Sync> = Arc::new(move || handle.update(|s, tx| s.sync_outpost(tx)));
        let config = match &self.outpost.setup {
            Some(setup) => setup(wake),
            None => OutpostConfig::standard(wake),
        };
        match Outpost::new(config) {
            Ok(engine) => {
                if let Some(paired) = engine.snapshot().paired {
                    self.outpost.name.replace_text(&paired.name);
                }
                if engine.should_auto_connect()
                    && let Err(e) = engine.connect()
                {
                    self.outpost.error = Some(e.to_string());
                }
                self.outpost.snap = Some(engine.snapshot());
                self.outpost.engine = Some(engine);
            }
            Err(e) => self.outpost.error = Some(e.to_string()),
        }
    }

    /// Takes the Outpost's latest picture, if it changed.
    pub fn sync_outpost(&mut self, tx: &mut Tx) {
        let Some(engine) = &self.outpost.engine else { return };
        let snap = engine.snapshot();
        if self.outpost.snap.as_ref().is_none_or(|old| old.generation != snap.generation) {
            self.outpost.snap = Some(snap);
            self.publish_menubar();
            tx.instant();
        }
    }

    fn refresh_outpost(&mut self) {
        if let Some(engine) = &self.outpost.engine {
            self.outpost.snap = Some(engine.snapshot());
        }
        self.publish_menubar();
    }

    /// The one primary action of a computer that is not paired: pair it under the name in the field and connect it.
    pub fn outpost_enable(&mut self) {
        let (Some(engine), None) = (self.outpost.engine.clone(), self.outpost.busy) else { return };
        let typed = self.outpost.name.text.trim().to_string();
        let name = if typed.is_empty() { pim_outpost::pairing::default_name() } else { typed };
        self.outpost.busy = Some(Busy::Pairing);
        self.outpost.error = None;
        self.run_with(
            move |client| {
                engine.pair(&client, &name).map_err(|e| ClientError::Config(e.to_string()))?;
                engine.connect().map_err(|e| ClientError::Config(e.to_string()))
            },
            |s, _, _| {
                s.outpost.busy = None;
                s.refresh_outpost();
                s.load_outposts();
            },
            |s, e, _| {
                s.outpost.busy = None;
                s.outpost.error = Some(e.message());
                s.refresh_outpost();
            },
        );
    }

    pub fn outpost_unpair(&mut self) {
        let (Some(engine), None) = (self.outpost.engine.clone(), self.outpost.busy) else { return };
        self.outpost.confirm_unpair = false;
        self.outpost.busy = Some(Busy::Unpairing);
        self.outpost.error = None;
        self.run_with(
            move |client| engine.unpair(&client).map_err(|e| ClientError::Config(e.to_string())),
            |s, _, _| {
                s.outpost.busy = None;
                s.refresh_outpost();
                s.load_outposts();
            },
            |s, e, _| {
                s.outpost.busy = None;
                s.outpost.error = Some(e.message());
                s.refresh_outpost();
            },
        );
    }

    /// Whether closing the window leaves the app running: on a Mac, while this computer is connected as an Outpost and the
    /// person did not turn that off. Elsewhere closing the window ends the app.
    pub fn keeps_running(&self, macos: bool) -> bool {
        use pim_outpost::outpost::LinkState;
        let outpost_active = self.outpost.snap.as_ref().is_some_and(|snap| {
            snap.paired.is_some() && !snap.paused && matches!(snap.link, LinkState::Online | LinkState::Connecting | LinkState::Reconnecting { .. })
        });
        macos && self.prefs.keep_outpost_running && (outpost_active || self.launch_at_login)
    }

    /// The app is quitting for good: the Outpost says goodbye to Pim first.
    pub fn shutdown_outpost(&mut self) {
        if let Some(engine) = self.outpost.engine.take() {
            engine.shutdown();
        }
    }

    /// The Outpost this computer is paired as.
    pub fn this_outpost_id(&self) -> Option<&str> {
        self.outpost.snap.as_ref()?.paired.as_ref().map(|p| p.outpost_id.as_str())
    }

    /// A press on one of the live controls.
    pub fn outpost_do(&mut self, action: OutpostAction) {
        let Some(engine) = self.outpost.engine.clone() else { return };
        let done = match action {
            OutpostAction::Connect => engine.connect().map_err(|e| e.to_string()),
            OutpostAction::Reconnect => engine.reconnect().map_err(|e| e.to_string()),
            OutpostAction::Pause => {
                engine.pause();
                Ok(())
            }
            OutpostAction::Resume => {
                engine.resume();
                Ok(())
            }
            OutpostAction::Stop => {
                engine.stop_current_task();
                Ok(())
            }
            OutpostAction::RefreshPermissions => {
                engine.refresh_permissions();
                Ok(())
            }
            OutpostAction::OpenSettings(pane) => engine.open_settings(pane).map_err(|e| e.to_string()),
        };
        self.outpost.error = done.err();
        self.refresh_outpost();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutpostAction {
    Connect,
    Reconnect,
    Pause,
    Resume,
    Stop,
    RefreshPermissions,
    OpenSettings(Pane),
}
