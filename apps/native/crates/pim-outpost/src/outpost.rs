//! The running Outpost: it keeps this computer connected to its Pim, answers what the space asks of it, and gives the app one place to
//! read what it shows (a stream of [`Event`]s and a [`Snapshot`] at any moment) and the few things the person does here: pause,
//! resume, stop what is running, and look at permissions.
//!
//! One thread owns the connection. It connects with the device's `pimc_` token, says `hello`, and reads until the socket ends, then
//! waits out a growing delay (1 s, doubling to 60 s, back to 1 s when a connection opens) and connects again. Every connection has a
//! number that only goes up; what a connection that has ended still has to say is ignored, so a late reply never lands on the next one.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, channel};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, Weak};
use std::thread::JoinHandle;
use std::time::Duration;

use crate::browser::BrowserHost;
use crate::coding::CodingEngine;
use crate::control::{Capability, Control, ControlConfig, TaskInfo};
use crate::credentials::DeviceCredentials;
use crate::events::{ConnectionState, Event, EventBus, LogLevel, LogRing, Logger, Snapshot};
use crate::files::FileOps;
use crate::journal::ReceiptJournal;
use crate::link::{Link, Services};
use crate::platform::{Platform, SettingsPane};
use crate::protocol::{self, HostInfo, OUTDATED, REPLACED};
use crate::scoped::Scoped;
use crate::triggers::{self, TRIGGERS_ENVELOPE, TriggersHost};
use crate::ws::{self, ConnectError, WsIn, WsPeer};

#[derive(Debug, Clone)]
pub struct Backoff {
    pub initial: Duration,
    pub max: Duration,
}

impl Default for Backoff {
    fn default() -> Self {
        Backoff { initial: Duration::from_secs(1), max: Duration::from_secs(60) }
    }
}

impl Backoff {
    /// The delay after this one.
    pub fn next(&self, current: Duration) -> Duration {
        (current * 2).min(self.max)
    }
}

pub struct OutpostConfig {
    pub credentials: DeviceCredentials,
    /// Where this Outpost keeps what it must remember: receipts, trigger spools, coding workspaces and its browser's profile. Private to this user.
    pub state_dir: PathBuf,
    /// The folder `/workspace` stands for. Without one, files are `permission_blocked` and commands start in the home folder.
    pub workspace_root: Option<PathBuf>,
    pub platform: Arc<dyn Platform>,
    pub headless: bool,
    pub backoff: Backoff,
    pub ping_interval: Duration,
    pub connect_timeout: Duration,
    pub log_capacity: usize,
    pub enabled: BTreeSet<Capability>,
    pub cancel_on_disconnect: bool,
    pub triggers: triggers::Limits,
}

impl OutpostConfig {
    pub fn new(credentials: DeviceCredentials, state_dir: impl Into<PathBuf>, platform: Arc<dyn Platform>) -> OutpostConfig {
        OutpostConfig {
            credentials,
            state_dir: state_dir.into(),
            workspace_root: None,
            platform,
            headless: false,
            backoff: Backoff::default(),
            ping_interval: Duration::from_secs(30),
            connect_timeout: Duration::from_secs(10),
            log_capacity: 500,
            enabled: Capability::ALL.into_iter().collect(),
            cancel_on_disconnect: true,
            triggers: triggers::Limits::default(),
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Interruptible waiting: a sleep that ends the moment the Outpost is told to stop.
#[derive(Default)]
struct Stopper {
    stopped: Mutex<bool>,
    changed: Condvar,
}

impl Stopper {
    fn stop(&self) {
        *lock(&self.stopped) = true;
        self.changed.notify_all();
    }

    fn is_stopped(&self) -> bool {
        *lock(&self.stopped)
    }

    /// Waits up to `duration`; true if stopped in the meantime.
    fn wait(&self, duration: Duration) -> bool {
        let guard = lock(&self.stopped);
        let (guard, _) = self.changed.wait_timeout_while(guard, duration, |stopped| !*stopped).unwrap_or_else(|e| e.into_inner());
        *guard
    }
}

#[derive(Default)]
struct Live {
    state: Option<ConnectionState>,
    link: Option<Arc<Link>>,
    peer: Option<WsPeer>,
}

struct Inner {
    config_credentials: DeviceCredentials,
    services: Arc<Services>,
    bus: Arc<EventBus>,
    ring: Arc<LogRing>,
    live: Mutex<Live>,
    stopper: Stopper,
    /// How many connections have been opened: it only goes up. A connection acts only while its number is this one.
    connections: AtomicU64,
    known_tasks: Mutex<BTreeMap<String, TaskInfo>>,
    backoff: Backoff,
    ping_interval: Duration,
    connect_timeout: Duration,
    info: HostInfo,
}

pub struct Outpost {
    inner: Arc<Inner>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

#[derive(Debug)]
pub enum StartError {
    /// The state folder, the receipt journal or the shared folder could not be set up.
    Setup(String),
}

impl std::fmt::Display for StartError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let StartError::Setup(m) = self;
        f.write_str(m)
    }
}

impl std::error::Error for StartError {}

fn setup<T, E: std::fmt::Display>(what: &str, result: Result<T, E>) -> Result<T, StartError> {
    result.map_err(|e| StartError::Setup(format!("{what}: {e}")))
}

/// The address of the space's computer socket, on `ws` or `wss` to match the server.
pub fn connect_url(server: &str) -> String {
    let rest = server.strip_prefix("https://").map(|r| format!("wss://{r}")).unwrap_or_else(|| server.replacen("http://", "ws://", 1));
    format!("{}/api/computer/connect", rest.trim_end_matches('/'))
}

impl Outpost {
    /// Sets everything up and starts connecting. Nothing here waits for the network.
    pub fn start(config: OutpostConfig) -> Result<Outpost, StartError> {
        let platform = config.platform.clone();
        let os = platform.os();
        let state_dir = config.state_dir.clone();
        setup("the state folder", crate::triggers::spool::private_folder(&state_dir).map_err(|e| format!("{e:?}")))?;
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
        let permissions = platform.permissions();
        let desktop = platform.desktop();
        let workspace_root = match &config.workspace_root {
            Some(root) => {
                setup("the shared folder", std::fs::create_dir_all(root))?;
                Some(setup("the shared folder", std::fs::canonicalize(root))?)
            }
            None => None,
        };
        let control = Control::new(ControlConfig {
            outpost_id: config.credentials.outpost_id.clone(),
            os,
            headless: config.headless,
            granted_roots: workspace_root.iter().cloned().collect(),
            enabled: config.enabled.clone(),
            permissions: Some(permissions.clone()),
            desktop_supported: desktop.is_some(),
            coding_supported: true,
            triggers_supported: true,
        });
        let bus = Arc::new(EventBus::default());
        let ring = Arc::new(LogRing::new(config.log_capacity));
        let log: Logger = {
            let (bus, ring) = (bus.clone(), ring.clone());
            Arc::new(move |level, message| bus.send(Event::Log(ring.push(level, message))))
        };
        let journal = setup("the receipt journal", ReceiptJournal::open(state_dir.join("receipts.jsonl")))?;
        let files = match &workspace_root {
            Some(root) => Some(setup("the shared folder", FileOps::new(root).map_err(|e| e.message))?),
            None => None,
        };
        let coding_dir = state_dir.join("coding-workspaces");
        setup("the coding workspaces folder", crate::triggers::spool::private_folder(&coding_dir).map_err(|e| format!("{e:?}")))?;
        let browser = permissions
            .chrome_path
            .clone()
            .map(|chrome| BrowserHost::new(chrome, state_dir.join("browser-profile"), !config.headless && os == crate::control::OsKind::Macos, os));
        let triggers_log = log.clone();
        let triggers = setup(
            "the triggers spool",
            TriggersHost::start(
                &config.credentials.token,
                &state_dir,
                workspace_root.clone().unwrap_or_else(|| home.clone()),
                config.triggers.clone(),
                Arc::new(move |m| triggers_log(LogLevel::Info, &format!("Triggers: {m}"))),
            )
            .map_err(|e| format!("{e:?}")),
        )?;
        let on_receipt = {
            let bus = bus.clone();
            Arc::new(move |receipt| bus.send(Event::Receipt(receipt)))
        };
        let services = Arc::new(Services {
            control: control.clone(),
            files,
            scoped: workspace_root.as_deref().map(Scoped::new),
            coding: Some(CodingEngine::new(coding_dir, os)),
            browser,
            platform: platform.clone(),
            journal: Some(journal),
            triggers,
            workspace_root: workspace_root.clone(),
            home,
            cancel_on_disconnect: config.cancel_on_disconnect,
            on_receipt,
            log,
        });
        let info = HostInfo::detect(
            &workspace_root.as_deref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
            permissions.chrome_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
            desktop_is_offered(&services),
        );
        let inner = Arc::new(Inner {
            config_credentials: config.credentials,
            services,
            bus,
            ring,
            live: Mutex::new(Live { state: Some(ConnectionState::Stopped), ..Live::default() }),
            stopper: Stopper::default(),
            connections: AtomicU64::new(0),
            known_tasks: Mutex::default(),
            backoff: config.backoff,
            ping_interval: config.ping_interval,
            connect_timeout: config.connect_timeout,
            info,
        });
        // Any change of state is told to the app, and advertised to the space on the open connection.
        let weak: Weak<Inner> = Arc::downgrade(&inner);
        control.on_change(move || {
            if let Some(inner) = weak.upgrade() {
                inner.state_changed();
            }
        });
        let runner = inner.clone();
        let thread =
            std::thread::Builder::new().name("pim-outpost".into()).spawn(move || runner.session_loop()).map_err(|e| StartError::Setup(e.to_string()))?;
        Ok(Outpost { inner, thread: Mutex::new(Some(thread)) })
    }

    /// Events from now on: connection changes, tasks, receipts, log lines. A receiver nobody reads from only grows until dropped.
    pub fn subscribe(&self) -> Receiver<Event> {
        self.inner.bus.subscribe()
    }

    pub fn snapshot(&self) -> Snapshot {
        self.inner.snapshot()
    }

    pub fn control(&self) -> &Arc<Control> {
        &self.inner.services.control
    }

    /// Refuses new calls, and tells the space. What is running finishes or is stopped.
    pub fn pause(&self) {
        self.inner.services.control.set_paused(true);
    }

    pub fn resume(&self) {
        self.inner.services.control.set_paused(false);
    }

    /// The person's Stop: ends what is running now (each command's own process group and nothing else) and every browser window's
    /// hold, and moves the epoch on so calls planned before it are refused.
    pub fn stop_tasks(&self) -> Vec<String> {
        let outcome = self.inner.services.control.stop_current_tasks();
        if let Some(link) = lock(&self.inner.live).link.clone() {
            link.cancel_calls("Stopped by user");
            link.close_channels();
        }
        outcome.stopped_task_ids
    }

    /// Looks at the system's permissions again (after the person changed one in System Settings) and re-advertises.
    pub fn refresh_permissions(&self) {
        self.inner.services.control.update_permissions(self.inner.services.platform.permissions());
    }

    pub fn open_settings(&self, pane: SettingsPane) -> Result<(), String> {
        self.inner.services.platform.open_settings(pane)
    }

    /// How many connections have been opened since start.
    pub fn connection_count(&self) -> u64 {
        self.inner.connections.load(Ordering::SeqCst)
    }

    /// Ends the connection, what is running, the browser and the triggers, and waits for the connection's thread.
    pub fn shutdown(&self) {
        self.inner.stopper.stop();
        self.inner.services.control.stop_current_tasks();
        if let Some(peer) = lock(&self.inner.live).peer.clone() {
            peer.close(1000, "Shutting down");
        }
        if let Some(thread) = lock(&self.thread).take() {
            let _ = thread.join();
        }
        if let Some(triggers) = &self.inner.services.triggers {
            triggers.close();
        }
        if let Some(browser) = &self.inner.services.browser {
            browser.stop();
        }
        self.inner.set_state(ConnectionState::Stopped);
    }
}

impl Drop for Outpost {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn desktop_is_offered(services: &Services) -> bool {
    services.platform.desktop().is_some()
}

impl Inner {
    fn log(&self, level: LogLevel, message: &str) {
        (self.services.log)(level, message);
    }

    fn set_state(&self, state: ConnectionState) {
        let changed = {
            let mut live = lock(&self.live);
            let changed = live.state != Some(state);
            live.state = Some(state);
            changed
        };
        if changed {
            self.bus.send(Event::Connection(state));
            self.bus.send(Event::StateChanged);
        }
    }

    /// The control plane changed: tell the app, tell it which tasks began and ended, and tell the space what it may now ask.
    fn state_changed(&self) {
        let now: BTreeMap<String, TaskInfo> = self.services.control.active_tasks().into_iter().map(|t| (t.task_id.clone(), t)).collect();
        let (began, ended) = {
            let mut known = lock(&self.known_tasks);
            let began: Vec<TaskInfo> = now.values().filter(|t| !known.contains_key(&t.task_id)).cloned().collect();
            let ended: Vec<String> = known.keys().filter(|id| !now.contains_key(*id)).cloned().collect();
            *known = now;
            (began, ended)
        };
        for task in began {
            self.bus.send(Event::TaskBegan(task));
        }
        for task_id in ended {
            self.bus.send(Event::TaskEnded { task_id });
        }
        self.bus.send(Event::StateChanged);
        let (link, peer) = {
            let live = lock(&self.live);
            (live.link.clone(), live.peer.clone())
        };
        if let (Some(link), Some(peer)) = (link, peer)
            && !link.is_closed()
        {
            peer.send_text(protocol::capabilities_update(&self.services.control));
        }
    }

    fn snapshot(&self) -> Snapshot {
        let control = &self.services.control;
        Snapshot {
            connection: lock(&self.live).state.unwrap_or(ConnectionState::Stopped),
            availability: control.availability(),
            paused: control.paused(),
            epoch: control.epoch(),
            capabilities: control.capabilities(),
            tasks: control.active_tasks(),
            recent_receipts: self.services.journal.as_ref().map(|j| j.recent(20)).unwrap_or_default(),
            log: self.ring.lines(),
            connections: self.connections.load(Ordering::SeqCst),
            device_name: self.config_credentials.device_name.clone(),
            outpost_id: self.config_credentials.outpost_id.clone(),
            server: self.config_credentials.server.clone(),
        }
    }

    fn session_loop(self: Arc<Self>) {
        let url = connect_url(&self.config_credentials.server);
        let mut wait = self.backoff.initial;
        while !self.stopper.is_stopped() {
            self.set_state(ConnectionState::Connecting);
            match ws::connect(&url, Some(&self.config_credentials.token), self.connect_timeout) {
                Err(ConnectError::Unauthorized(status)) => {
                    self.log(LogLevel::Error, &format!("Pim refused this computer's token ({status}). Pair this computer again."));
                    self.set_state(ConnectionState::Unauthorized);
                    return;
                }
                Err(error) => {
                    self.log(LogLevel::Warn, &format!("Couldn't connect ({error}); trying again in {} s.", wait.as_secs_f32()));
                    self.set_state(ConnectionState::Reconnecting);
                    if self.stopper.wait(wait) {
                        return;
                    }
                    wait = self.backoff.next(wait);
                }
                Ok(socket) => {
                    wait = self.backoff.initial;
                    match self.run_connection(socket) {
                        Some(code) if code == REPLACED => {
                            self.log(LogLevel::Warn, "Another computer connected with this token, so this one stops.");
                            self.services.control.stop_current_tasks();
                            self.set_state(ConnectionState::Replaced);
                            return;
                        }
                        Some(code) if code == OUTDATED => self.log(LogLevel::Warn, "Your Pim wants a newer computer program than this one."),
                        _ => {}
                    }
                    if self.stopper.is_stopped() {
                        return;
                    }
                    self.set_state(ConnectionState::Reconnecting);
                    self.log(LogLevel::Warn, &format!("Disconnected; trying again in {} s.", wait.as_secs_f32()));
                    if self.stopper.wait(wait) {
                        return;
                    }
                    wait = self.backoff.next(wait);
                }
            }
        }
    }

    /// Runs one connection to its end and returns the code it closed with, if it closed with one.
    fn run_connection(self: &Arc<Self>, socket: ws::Socket) -> Option<u16> {
        let number = self.connections.fetch_add(1, Ordering::SeqCst) + 1;
        let (closed_tx, closed_rx) = channel::<u16>();
        let slot: Arc<OnceLock<Arc<Link>>> = Arc::new(OnceLock::new());
        let (callback_slot, me) = (slot.clone(), Arc::downgrade(self));
        let (peer, thread) = ws::spawn(socket, "pim-outpost-socket", move |incoming| {
            let Some(inner) = me.upgrade() else { return };
            // A connection that is no longer the newest has nothing more to say.
            let current = inner.connections.load(Ordering::SeqCst) == number;
            match incoming {
                WsIn::Text(text) if current => {
                    if text == protocol::PONG {
                        return;
                    }
                    if text.starts_with(TRIGGERS_ENVELOPE) {
                        if let Some(host) = &inner.services.triggers {
                            host.receive(&text);
                        }
                        return;
                    }
                    if let Some(link) = callback_slot.get() {
                        link.receive(&text);
                    }
                }
                WsIn::Closed { code, .. } => {
                    let _ = closed_tx.send(code);
                }
                _ => {}
            }
        });
        let link = Link::new(self.services.clone(), {
            let peer = peer.clone();
            Arc::new(move |text| peer.send_text(text))
        });
        let _ = slot.set(link.clone());
        {
            let mut live = lock(&self.live);
            live.link = Some(link.clone());
            live.peer = Some(peer.clone());
        }
        peer.send_text(protocol::hello(&self.info, &self.services.control));
        if let Some(host) = &self.services.triggers {
            let sender = peer.clone();
            host.attach(Arc::new(move |text| sender.send_text(text)));
        }
        self.set_state(ConnectionState::Connected);
        self.log(LogLevel::Info, &format!("Connected to {}.", self.config_credentials.server));

        // The space answers "ping" without waking; it keeps the connection through proxies and NATs.
        let pinger = {
            let (peer, link, me) = (peer.clone(), link.clone(), Arc::downgrade(self));
            std::thread::spawn(move || {
                loop {
                    let Some(inner) = me.upgrade() else { return };
                    let due = std::time::Instant::now() + inner.ping_interval;
                    while std::time::Instant::now() < due {
                        if inner.stopper.wait(Duration::from_millis(20)) || link.is_closed() {
                            return;
                        }
                    }
                    if !peer.send_text(protocol::PING) {
                        return;
                    }
                }
            })
        };

        let mut code = None;
        loop {
            match closed_rx.recv_timeout(Duration::from_millis(50)) {
                Ok(c) => {
                    code = Some(c);
                    break;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if self.stopper.is_stopped() {
                        peer.close(1000, "Shutting down");
                        code = closed_rx.recv_timeout(Duration::from_secs(2)).ok();
                        break;
                    }
                }
            }
        }
        // Everything this connection opened ends with it, and nothing it still has to say reaches the next.
        link.close();
        if let Some(host) = &self.services.triggers {
            host.detach();
        }
        {
            let mut live = lock(&self.live);
            live.link = None;
            live.peer = None;
        }
        drop(peer);
        drop(slot);
        // The socket's thread has ended when it reported the close; one that never did is let go rather than waited for.
        if code.is_some() {
            let _ = thread.join();
        }
        let _ = pinger.join();
        code
    }
}
