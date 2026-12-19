//! The Outpost as an app uses it: one handle that knows whether this computer is paired, connects it, pauses it,
//! stops what it is running, and says (cheaply, at any moment) what the screen should show. The app never touches the
//! protocol; it asks this for a [`Snapshot`] and calls its methods from any thread.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pim_client::Client;
use serde_json::{Value, json};

use crate::control::{Availability, CancelToken, Capability, Control, ControlOptions, Entry, Permissions, Status, TaskInfo};
use crate::credentials::{DeviceCredential, DeviceStore};
use crate::error::{Error, Result};
use crate::journal::{Receipt, ReceiptJournal};
use crate::logs::{Log, LogLine};
use crate::pairing;
use crate::paths;
use crate::platform::{Pane, PermissionState, Platform};
use crate::session::{Backoff, Ended, Endpoint, Events, Link, OUTDATED, Outbound, PROTOCOL_VERSION, REPLACED, run_connection};
use crate::settings::Settings;
use crate::shellenv;
use crate::tools::Toolbox;
use crate::tools::browser::{BrowserHost, find_chrome};
use crate::tools::coding::CodingEngine;
use crate::tools::desktop::Driver;
use crate::tools::files::Files;
use crate::triggers::{Options as TriggersOptions, TriggersRuntime};

/// Where this Outpost stands with Pim.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkState {
    /// This computer is not paired.
    NotPaired,
    /// Paired, and not connected: by the person's choice, or not yet.
    Offline,
    Connecting,
    Online,
    /// The connection broke and will be tried again.
    Reconnecting {
        retry_in: Duration,
        reason: String,
    },
    /// Another computer connected with this token, so this one stopped.
    Replaced,
    /// Pim no longer accepts the token (the computer was removed): it has to be set up again.
    Revoked,
}

impl LinkState {
    pub fn is_connected(&self) -> bool {
        matches!(self, LinkState::Online)
    }
}

pub struct OutpostConfig {
    /// The app's own folder for the Outpost: settings, receipts, the browser's profile, coding sessions, the spool.
    pub data_dir: PathBuf,
    pub store: Arc<dyn DeviceStore>,
    pub platform: Arc<dyn Platform>,
    /// What commands inherit: the app's own environment.
    pub env: BTreeMap<String, String>,
    pub backoff: Backoff,
    pub ping_every: Duration,
    /// Connect here instead of at the credential's server: for a Pim reached through a tunnel, and for tests.
    pub address_override: Option<String>,
    pub triggers: TriggersOptions,
    /// Called (from any thread) whenever there is something new to draw.
    pub wake: Arc<dyn Fn() + Send + Sync>,
}

impl OutpostConfig {
    /// The app's configuration: the platform's credential store, the real environment, the standard backoff.
    pub fn standard(wake: Arc<dyn Fn() + Send + Sync>) -> OutpostConfig {
        let platform = crate::platform::current();
        OutpostConfig {
            data_dir: paths::data_dir(),
            store: Arc::from(platform.device_store()),
            platform,
            env: shellenv::process_env(),
            backoff: Backoff::standard(),
            ping_every: crate::session::PING_EVERY,
            address_override: None,
            triggers: TriggersOptions::default(),
            wake,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairedInfo {
    pub outpost_id: String,
    pub name: String,
    pub server: String,
}

/// One row of the capability list the person reads: the six things an agent may use this computer for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapabilityRow {
    pub name: &'static str,
    pub label: &'static str,
    pub entry: Entry,
}

#[derive(Debug, Clone)]
pub struct Snapshot {
    /// Changes whenever anything below does.
    pub generation: u64,
    pub platform: &'static str,
    pub paired: Option<PairedInfo>,
    pub credential_error: Option<String>,
    pub link: LinkState,
    pub paused: bool,
    pub availability: Availability,
    pub epoch: u64,
    pub capabilities: Vec<CapabilityRow>,
    pub tasks: Vec<TaskInfo>,
    pub receipts: Vec<Receipt>,
    pub logs: Vec<LogLine>,
    pub permissions: PermissionState,
    pub gated: bool,
    pub root: PathBuf,
    pub browser: Option<PathBuf>,
    pub last_error: Option<String>,
}

struct Engine {
    stop: CancelToken,
    join: Option<std::thread::JoinHandle<()>>,
}

struct Inner {
    credential: Option<DeviceCredential>,
    credential_error: Option<String>,
    link: LinkState,
    settings: Settings,
    engine: Option<Engine>,
    out: Option<Sender<Outbound>>,
    live: Option<Arc<Link>>,
    last_error: Option<String>,
}

struct Shared {
    config: OutpostConfig,
    control: Control,
    journal: Arc<ReceiptJournal>,
    log: Log,
    generation: AtomicU64,
    inner: Mutex<Inner>,
    closing: AtomicBool,
}

#[derive(Clone)]
pub struct Outpost(Arc<Shared>);

impl Shared {
    fn bump(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        (self.config.wake)();
    }

    fn set_link(&self, state: LinkState) {
        self.inner.lock().unwrap().link = state;
        self.bump();
    }

    fn chrome(&self) -> Option<PathBuf> {
        find_chrome(&self.config.env, &shellenv::home_dir(), cfg!(target_os = "macos"))
    }

    fn permissions_now(&self) -> Permissions {
        let state = self.config.platform.permissions();
        Permissions {
            screen_recording: state.screen_recording,
            accessibility: state.accessibility,
            automation: state.automation,
            chrome_path: self.chrome().map(|p| p.to_string_lossy().into_owned()),
        }
    }

    fn root(&self) -> PathBuf {
        let settings_root = self.inner.lock().unwrap().settings.root();
        if paths::is_disallowed_root(&settings_root, &shellenv::home_dir()) { paths::default_root() } else { settings_root }
    }

    fn hello(&self) -> Value {
        let desktop = self.config.platform.desktop().is_some();
        json!({
            "type": "hello",
            "version": PROTOCOL_VERSION,
            "agent": format!("pim-outpost/{}", env!("CARGO_PKG_VERSION")),
            "hostname": hostname(),
            "platform": if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS },
            "arch": match std::env::consts::ARCH { "aarch64" => "arm64", "x86_64" => "x64", other => other },
            "release": release(),
            "user": self.config.env.get("USER").cloned().unwrap_or_default(),
            "root": self.root().to_string_lossy(),
            "shell": shellenv::command_shell(),
            "browser": self.chrome().map(|p| p.to_string_lossy().into_owned()),
            "screen": false,
            "desktop": desktop,
            "headless": !desktop,
            "availability": self.control.availability().wire(),
            "epoch": self.control.epoch(),
            "capabilities": self.control.advertisement(),
        })
    }

    /// Says what the server should know of a change: capabilities and availability.
    fn push_update(&self) {
        let out = self.inner.lock().unwrap().out.clone();
        if let Some(out) = out {
            let _ = out.send(Outbound::Text(json!({ "type": "capabilities_update", "availability": self.control.availability().wire(), "epoch": self.control.epoch(), "capabilities": self.control.advertisement() }).to_string()));
        }
    }

    fn toolbox(&self) -> Result<Arc<Toolbox>> {
        let root = self.root();
        let files = Arc::new(Files::new(&root).map_err(|e| Error::Config(format!("The folder agents use ({}) could not be made: {e}", root.display())))?);
        let data = &self.config.data_dir;
        let browser = BrowserHost::new(self.chrome(), data.join("browser-profile"), false);
        let coding = Arc::new(CodingEngine::new(&data.join("coding-workspaces"), self.control.clone()));
        let driver = self.config.platform.desktop().map(Driver::new);
        let root = files.root().to_path_buf();
        Ok(Arc::new(Toolbox { files, control: self.control.clone(), browser, coding, driver, root, env: self.config.env.clone() }))
    }
}

struct LinkEvents {
    shared: Arc<Shared>,
}

impl Events for LinkEvents {
    fn opened(&self, out: Sender<Outbound>, link: Arc<Link>) {
        {
            let mut inner = self.shared.inner.lock().unwrap();
            inner.out = Some(out);
            inner.live = Some(link);
            inner.link = LinkState::Online;
        }
        self.shared.control.set_serving(true);
        self.shared.log.push("Connected to Pim.");
        self.shared.bump();
    }

    fn closed(&self) {
        {
            let mut inner = self.shared.inner.lock().unwrap();
            inner.out = None;
            inner.live = None;
        }
        self.shared.control.set_serving(false);
    }
}

fn hostname() -> String {
    pairing::default_name()
}

fn release() -> String {
    // SAFETY: uname fills a struct this call owns; the fields are NUL-terminated C strings.
    unsafe {
        let mut info: libc::utsname = std::mem::zeroed();
        if libc::uname(&mut info) == 0 {
            return std::ffi::CStr::from_ptr(info.release.as_ptr()).to_string_lossy().into_owned();
        }
    }
    String::new()
}

fn engine_loop(shared: Arc<Shared>, stop: CancelToken) {
    let mut backoff = shared.config.backoff.clone();
    loop {
        if stop.is_cancelled() {
            break;
        }
        let credential = shared.inner.lock().unwrap().credential.clone();
        let Some(credential) = credential else {
            shared.set_link(LinkState::NotPaired);
            break;
        };
        let toolbox = match shared.toolbox() {
            Ok(toolbox) => toolbox,
            Err(e) => {
                shared.log.push(e.to_string());
                shared.inner.lock().unwrap().last_error = Some(e.to_string());
                shared.set_link(LinkState::Offline);
                break;
            }
        };
        let triggers = TriggersRuntime::open(&credential.token, &shared.config.data_dir, &toolbox.root, shared.log.clone(), shared.config.triggers.clone());
        let address = match shared.config.address_override.clone().map(Ok).unwrap_or_else(|| credential.connect_address()) {
            Ok(address) => address,
            Err(e) => {
                shared.log.push(e.to_string());
                shared.set_link(LinkState::Offline);
                break;
            }
        };
        shared.control.set_outpost_id(&credential.outpost_id);
        shared.set_link(LinkState::Connecting);
        shared.log.push(format!("Connecting to {}.", credential.server));
        let endpoint = Endpoint { address, token: credential.token.clone(), ping_every: shared.config.ping_every };
        let events = LinkEvents { shared: shared.clone() };
        let hello = {
            let shared = shared.clone();
            move || shared.hello()
        };
        let ended = run_connection(&endpoint, &hello, toolbox.clone(), shared.journal.clone(), shared.log.clone(), triggers.clone(), &stop, &events);
        if let Some(triggers) = &triggers {
            triggers.close();
        }
        let (opened, reason) = match ended {
            Ended::Shutdown => {
                shared.log.push("Disconnected.");
                break;
            }
            Ended::Closed { code: Some(REPLACED), .. } => {
                shared.log.push(Error::Replaced.to_string());
                shared.set_link(LinkState::Replaced);
                break;
            }
            Ended::Failed { unauthorized: true, .. } => {
                shared.log.push(Error::Unauthorized.to_string());
                shared.set_link(LinkState::Revoked);
                break;
            }
            Ended::Closed { code, reason, opened } => {
                if code == Some(OUTDATED) {
                    shared.log.push("Pim wants a newer Outpost; update Pim on this computer.");
                }
                (opened, if reason.is_empty() { "The connection closed.".into() } else { reason })
            }
            Ended::Failed { message, opened, .. } => (opened, message),
        };
        if opened {
            backoff.reset();
        }
        let wait = backoff.wait();
        shared.log.push(format!("{} Trying again in {}.", if opened { "Disconnected." } else { "Couldn't connect." }, human(wait)));
        shared.inner.lock().unwrap().last_error = Some(reason.clone());
        shared.set_link(LinkState::Reconnecting { retry_in: wait, reason });
        let until = std::time::Instant::now() + wait;
        while std::time::Instant::now() < until && !stop.is_cancelled() {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    shared.bump();
}

fn human(wait: Duration) -> String {
    if wait.as_secs() >= 1 { format!("{} s", wait.as_secs()) } else { format!("{} ms", wait.as_millis()) }
}

/// The six things an agent may use this computer for, as a person reads them.
pub fn rows(capabilities: &BTreeMap<Capability, Entry>) -> Vec<CapabilityRow> {
    let rank = |s: Status| match s {
        Status::PermissionBlocked => 5,
        Status::Disabled => 4,
        Status::TemporarilyUnavailable => 3,
        Status::Unsupported => 2,
        Status::Supported => 1,
        Status::Enabled => 0,
    };
    let worst = |names: &[Capability]| {
        names.iter().filter_map(|c| capabilities.get(c)).max_by_key(|e| rank(e.status)).cloned().unwrap_or(Entry { status: Status::Unsupported, reason: None })
    };
    // The desktop is what can be seen and what can be driven; a stream of it is a separate thing nothing here offers.
    vec![
        CapabilityRow { name: "files", label: "Files", entry: worst(&[Capability::Files]) },
        CapabilityRow { name: "exec", label: "Shell commands", entry: worst(&[Capability::Exec]) },
        CapabilityRow { name: "browser", label: "Browser", entry: worst(&[Capability::Browser]) },
        CapabilityRow { name: "desktop", label: "Desktop", entry: worst(&[Capability::DesktopRead, Capability::DesktopControl]) },
        CapabilityRow { name: "coding", label: "Coding workspaces", entry: worst(&[Capability::CodingWs]) },
        CapabilityRow { name: "triggers", label: "Triggers", entry: worst(&[Capability::Triggers]) },
    ]
}

impl Outpost {
    /// Reads what this computer already has (a credential, its settings, its receipts) and connects nothing.
    pub fn new(config: OutpostConfig) -> Result<Outpost> {
        paths::ensure_private_dir(&config.data_dir).map_err(|e| Error::Config(format!("The Outpost's folder could not be made: {e}")))?;
        let settings = Settings::load(&config.data_dir.join("settings.json"));
        let (credential, credential_error) = match config.store.load() {
            Ok(credential) => (credential, None),
            Err(e) => (None, Some(e.to_string())),
        };
        let journal = Arc::new(
            ReceiptJournal::open(config.data_dir.join("receipts.jsonl")).map_err(|e| Error::Config(format!("The receipt journal could not be opened: {e}")))?,
        );
        let platform = config.platform.clone();
        let mut options = ControlOptions::new(credential.as_ref().map(|c| c.outpost_id.clone()).unwrap_or_default());
        options.gated_desktop = platform.gated();
        options.desktop_supported = platform.desktop().is_some();
        options.enabled = settings.enabled();
        let log = Log::new(400);
        let wake = config.wake.clone();
        log.on_line({
            let wake = wake.clone();
            move || wake()
        });
        let link = if credential.is_some() { LinkState::Offline } else { LinkState::NotPaired };
        let shared = Arc::new(Shared {
            control: Control::new(options),
            journal,
            log,
            generation: AtomicU64::new(1),
            inner: Mutex::new(Inner { credential, credential_error, link, settings: settings.clone(), engine: None, out: None, live: None, last_error: None }),
            closing: AtomicBool::new(false),
            config,
        });
        shared.control.update_permissions(shared.permissions_now());
        if settings.paused {
            shared.control.set_paused(true);
        }
        let weak = Arc::downgrade(&shared);
        shared.control.on_change(move || {
            if let Some(shared) = weak.upgrade() {
                shared.push_update();
                shared.bump();
            }
        });
        // permissions are granted in System Settings, not in this app: look again now and then
        if shared.config.platform.gated() {
            let weak = Arc::downgrade(&shared);
            std::thread::spawn(move || {
                loop {
                    std::thread::sleep(Duration::from_secs(3));
                    let Some(shared) = weak.upgrade() else { return };
                    if shared.closing.load(Ordering::SeqCst) {
                        return;
                    }
                    shared.control.update_permissions(shared.permissions_now());
                }
            });
        }
        Ok(Outpost(shared))
    }

    pub fn snapshot(&self) -> Snapshot {
        let shared = &self.0;
        let (credential, credential_error, link, last_error) = {
            let inner = shared.inner.lock().unwrap();
            (inner.credential.clone(), inner.credential_error.clone(), inner.link.clone(), inner.last_error.clone())
        };
        Snapshot {
            generation: shared.generation.load(Ordering::SeqCst),
            platform: shared.config.platform.name(),
            paired: credential.map(|c| PairedInfo { outpost_id: c.outpost_id, name: c.name, server: c.server }),
            credential_error,
            link,
            paused: shared.control.paused(),
            availability: shared.control.availability(),
            epoch: shared.control.epoch(),
            capabilities: rows(&shared.control.capabilities()),
            tasks: shared.control.active_tasks(),
            receipts: shared.journal.recent(20),
            logs: shared.log.tail(200),
            permissions: shared.config.platform.permissions(),
            gated: shared.config.platform.gated(),
            root: shared.root(),
            browser: shared.chrome(),
            last_error,
        }
    }

    pub fn control(&self) -> &Control {
        &self.0.control
    }

    pub fn log(&self) -> &Log {
        &self.0.log
    }

    pub fn is_paired(&self) -> bool {
        self.0.inner.lock().unwrap().credential.is_some()
    }

    /// Pairs this computer through the person's own session (`POST /api/outposts`) and keeps the credential. It does not
    /// connect: [`Outpost::connect`] does.
    pub fn pair(&self, client: &Client, name: &str) -> Result<PairedInfo> {
        let credential = pairing::pair(client, self.0.config.store.as_ref(), name)?;
        let info = PairedInfo { outpost_id: credential.outpost_id.clone(), name: credential.name.clone(), server: credential.server.clone() };
        self.0.control.set_outpost_id(&credential.outpost_id);
        {
            let mut inner = self.0.inner.lock().unwrap();
            inner.credential = Some(credential);
            inner.credential_error = None;
            inner.last_error = None;
            inner.link = LinkState::Offline;
        }
        self.0.log.push(format!("Paired as “{}”.", info.name));
        self.0.bump();
        Ok(info)
    }

    /// Removes this computer from Pim and forgets its credential. It disconnects first.
    pub fn unpair(&self, client: &Client) -> Result<()> {
        let credential = self.0.inner.lock().unwrap().credential.clone().ok_or(Error::NotPaired)?;
        self.disconnect();
        pairing::unpair(client, self.0.config.store.as_ref(), &credential)?;
        {
            let mut inner = self.0.inner.lock().unwrap();
            inner.credential = None;
            inner.link = LinkState::NotPaired;
        }
        self.0.log.push("Removed from Pim.");
        self.0.bump();
        Ok(())
    }

    /// Starts connecting in the background, and keeps the connection up (trying again, with backoff) until
    /// [`Outpost::disconnect`].
    pub fn connect(&self) -> Result<()> {
        let mut inner = self.0.inner.lock().unwrap();
        if inner.credential.is_none() {
            return Err(Error::NotPaired);
        }
        if inner.engine.as_ref().is_some_and(|e| e.join.as_ref().is_some_and(|j| !j.is_finished())) {
            return Ok(());
        }
        inner.last_error = None;
        let stop = CancelToken::new();
        let shared = self.0.clone();
        let thread_stop = stop.clone();
        let join = std::thread::spawn(move || engine_loop(shared, thread_stop));
        inner.engine = Some(Engine { stop, join: Some(join) });
        drop(inner);
        self.0.set_link(LinkState::Connecting);
        Ok(())
    }

    /// Ends the connection, and with it everything it started.
    pub fn disconnect(&self) {
        let engine = self.0.inner.lock().unwrap().engine.take();
        if let Some(mut engine) = engine {
            engine.stop.cancel();
            if let Some(join) = engine.join.take() {
                let _ = join.join();
            }
        }
        let paired = self.is_paired();
        let mut inner = self.0.inner.lock().unwrap();
        if matches!(inner.link, LinkState::Connecting | LinkState::Online | LinkState::Reconnecting { .. }) {
            inner.link = if paired { LinkState::Offline } else { LinkState::NotPaired };
        }
        drop(inner);
        self.0.bump();
    }

    /// Ends the connection and starts it again at once.
    pub fn reconnect(&self) -> Result<()> {
        self.disconnect();
        self.connect()
    }

    /// Whether the app should connect by itself at launch: paired, and not paused.
    pub fn should_auto_connect(&self) -> bool {
        self.is_paired() && !self.0.control.paused()
    }

    pub fn pause(&self) {
        self.set_paused(true);
    }

    pub fn resume(&self) {
        self.set_paused(false);
    }

    fn set_paused(&self, paused: bool) {
        self.0.control.set_paused(paused);
        let settings = {
            let mut inner = self.0.inner.lock().unwrap();
            inner.settings.paused = paused;
            inner.settings.clone()
        };
        if let Err(e) = settings.save(&self.0.config.data_dir.join("settings.json")) {
            self.0.log.push(format!("The pause could not be remembered: {e}"));
        }
        self.0.log.push(if paused { "Paused: agents cannot use this computer." } else { "Resumed." });
        self.0.bump();
    }

    /// Stops what agents are running here: each task's own process group, and nothing else.
    pub fn stop_current_task(&self) -> usize {
        let live = self.0.inner.lock().unwrap().live.clone();
        let result = self.0.control.stop_current_tasks(Duration::from_millis(300));
        if let Some(link) = live {
            link.cancel_active("Stopped by user");
        }
        if !result.stopped.is_empty() {
            self.0.log.push(format!("Stopped {} running task(s).", result.stopped.len()));
        }
        self.0.bump();
        result.stopped.len()
    }

    /// Looks again at what the operating system allows.
    pub fn refresh_permissions(&self) {
        self.0.control.update_permissions(self.0.permissions_now());
        self.0.bump();
    }

    pub fn open_settings(&self, pane: Pane) -> Result<()> {
        self.0.config.platform.request(pane);
        self.0.config.platform.open_settings(pane).map_err(Error::Config)
    }

    /// Ends everything for good: the app is quitting.
    pub fn shutdown(&self) {
        self.0.closing.store(true, Ordering::SeqCst);
        self.disconnect();
    }
}

impl Drop for Shared {
    fn drop(&mut self) {
        self.closing.store(true, Ordering::SeqCst);
    }
}
