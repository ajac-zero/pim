//! The Outpost's answers: what one connection to the space is told, and what this computer does about it. An [`Engine`] holds what lasts across
//! connections (the control plane, the receipts, the browser, the coding sessions, the triggers runtime); a [`Link`] is one connection of it, with
//! its calls in flight, its browser channels, its streamed commands and its file watches. When a link closes everything it started ends with it, and
//! nothing it was doing can answer on a later one.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Value, json};

use crate::browser::{BrowserChannel, BrowserHost, acts_on_page, find_chrome};
use crate::coding::{CodingEngine, ExecHandle, ExecInput, WriteOptions};
use crate::control::{ActiveTask, CancelToken, Capability, Control, ControlOptions, Permissions, is_mutating};
use crate::credentials::DeviceCredentials;
use crate::error::{CallError, CallResult, Error, Result};
use crate::events::{Event, EventBus};
use crate::exec::{ExecRequest, posix_shell, run_command};
use crate::files::Workspace;
use crate::journal::{BeginDecision, LogLevel, LogRing, ReceiptJournal, ReceiptState, sanitize_summary};
use crate::now_ms;
use crate::platform::{Desktop, MouseButton, Platform, Target, flatten_tree, parse_modifier};
use crate::protocol::{self, Identity, Inbound};
use crate::triggers::{Binding, Limits as TriggerLimits, TriggersRuntime, binding_of};
use crate::watch::Watches;

/// How many calls may run at once on one connection; the next one is answered `EBUSY`.
pub const MAX_CALLS: usize = 64;

pub struct EngineConfig {
    pub credentials: DeviceCredentials,
    /// Everything this Outpost keeps on this computer: the receipt journal, the browser's profile, coding sessions, the triggers' spool.
    pub state_dir: PathBuf,
    /// The folder `/workspace` stands for. None means no folder is granted, and the files capability says so.
    pub root: Option<PathBuf>,
    /// The browser to use, or none to look for Chrome or Chromium.
    pub chrome: Option<PathBuf>,
    pub headful: bool,
    pub platform: Arc<dyn Platform>,
    pub triggers: TriggerLimits,
    /// How long a stopped command has to end before it is killed outright.
    pub kill_grace: Duration,
}

impl EngineConfig {
    pub fn new(credentials: DeviceCredentials, state_dir: impl Into<PathBuf>) -> EngineConfig {
        EngineConfig {
            credentials,
            state_dir: state_dir.into(),
            root: None,
            chrome: None,
            headful: false,
            platform: crate::platform::system(),
            triggers: TriggerLimits::default(),
            kill_grace: Duration::from_millis(300),
        }
    }
}

pub struct Engine {
    pub control: Control,
    pub journal: Arc<ReceiptJournal>,
    pub logs: Arc<LogRing>,
    pub events: Arc<EventBus>,
    pub triggers: Option<TriggersRuntime>,
    workspace: Option<Workspace>,
    browser: Option<Arc<BrowserHost>>,
    coding: Arc<CodingEngine>,
    platform: Arc<dyn Platform>,
    desktop: Desktop,
    identity: Identity,
    kill_grace: Duration,
    home: PathBuf,
    current: Mutex<Option<Arc<Link>>>,
}

fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        other => other,
    }
}

fn node_arch() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    }
}

fn hostname() -> String {
    let mut buffer = [0 as libc::c_char; 256];
    // SAFETY: the buffer is 256 bytes and the call is told so; it NUL-terminates what it writes.
    if unsafe { libc::gethostname(buffer.as_mut_ptr(), buffer.len() - 1) } != 0 {
        return "computer".into();
    }
    // SAFETY: the buffer was NUL-terminated by the call above (and by its zero initialisation).
    unsafe { std::ffi::CStr::from_ptr(buffer.as_ptr()) }.to_string_lossy().into_owned()
}

fn os_release() -> String {
    // SAFETY: a zeroed `utsname` is a valid out-parameter for `uname`.
    let mut info: libc::utsname = unsafe { std::mem::zeroed() };
    if unsafe { libc::uname(&mut info) } != 0 {
        return String::new();
    }
    // SAFETY: `uname` fills `release` with a NUL-terminated string.
    unsafe { std::ffi::CStr::from_ptr(info.release.as_ptr()) }.to_string_lossy().into_owned()
}

impl Engine {
    pub fn new(config: EngineConfig, events: Arc<EventBus>) -> Result<Arc<Engine>> {
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"));
        std::fs::create_dir_all(&config.state_dir)?;
        let journal = Arc::new(ReceiptJournal::open(config.state_dir.join("receipts").join("receipts.jsonl"))?);
        let workspace = match &config.root {
            Some(root) => Some(Workspace::new(root).map_err(|e| Error::Config(format!("The folder {} cannot be used: {e}", root.display())))?),
            None => None,
        };
        let chrome = config.chrome.clone().or_else(|| find_chrome(std::env::var("PATH").ok().as_deref(), Some(&home)));
        let platform = config.platform.clone();
        let snapshot = platform.permissions();
        let binding: Option<Binding> = binding_of(&config.credentials.token);
        let mut options = ControlOptions::headless(
            config.credentials.outpost_id.clone(),
            workspace.iter().map(|w| w.root().to_string_lossy().into_owned()).collect(),
            chrome.as_ref().map(|c| c.to_string_lossy().into_owned()),
        );
        options.headless = !platform.desktop_supported();
        options.desktop_supported = platform.desktop_supported();
        options.platform_is_macos = cfg!(target_os = "macos");
        options.triggers_supported = binding.is_some();
        options.permissions = Permissions {
            screen_recording: snapshot.screen_recording,
            accessibility: snapshot.accessibility,
            app_management: true,
            chrome_path: chrome.as_ref().map(|c| c.to_string_lossy().into_owned()),
        };
        // Desktop capabilities this build cannot serve (live screen streams) stay off; reading and acting are on where the platform has a desktop.
        options.enabled.remove(&Capability::DesktopStream);
        let control = Control::new(options);
        let triggers = match binding {
            Some(binding) => Some(TriggersRuntime::open(
                binding,
                config.state_dir.join("triggers"),
                workspace.as_ref().map(|w| w.root().to_path_buf()).unwrap_or_else(|| home.clone()),
                config.triggers,
            )?),
            None => None,
        };
        let browser = chrome.as_ref().map(|exe| Arc::new(BrowserHost::new(exe, config.state_dir.join("browser").join("profile"), config.headful)));
        let identity = Identity {
            version: env!("CARGO_PKG_VERSION").to_string(),
            hostname: hostname(),
            platform: node_platform().into(),
            arch: node_arch().into(),
            release: os_release(),
            user: std::env::var("USER").or_else(|_| std::env::var("LOGNAME")).unwrap_or_default(),
            root: workspace.as_ref().map(|w| w.root().to_string_lossy().into_owned()).unwrap_or_default(),
            shell: posix_shell().to_string(),
            browser: chrome.as_ref().map(|c| c.to_string_lossy().into_owned()),
            screen: false,
            desktop: platform.desktop_supported(),
            headless: !platform.desktop_supported(),
        };
        Ok(Arc::new(Engine {
            control,
            journal,
            logs: Arc::new(LogRing::new(500)),
            events,
            triggers,
            workspace,
            browser,
            coding: Arc::new(CodingEngine::new(config.state_dir.join("coding"))),
            desktop: Desktop::new(platform.clone()),
            platform,
            identity,
            kill_grace: config.kill_grace,
            home,
            current: Mutex::new(None),
        }))
    }

    pub fn log(&self, level: LogLevel, text: &str) {
        let line = self.logs.push(level, text);
        self.events.publish(Event::Log(line));
    }

    /// Reads what the operating system lets this program do, and tells the control plane if it changed.
    pub fn refresh_permissions(&self, platform: &dyn Platform) {
        let snapshot = platform.permissions();
        let current = self.control.permissions();
        self.control.update_permissions(Permissions { screen_recording: snapshot.screen_recording, accessibility: snapshot.accessibility, ..current });
    }

    pub fn hello(&self) -> String {
        protocol::hello(&self.identity, self.control.availability().as_str(), self.control.epoch(), self.control.capabilities_json())
    }

    /// Tells the space what this computer can do now, on the connection it has. Called whenever the control plane changes.
    pub fn push_capabilities(&self) {
        let link = self.current.lock().unwrap().clone();
        if let Some(link) = link {
            link.send(protocol::capabilities_update(self.control.availability().as_str(), self.control.epoch(), self.control.capabilities_json()));
        }
    }

    /// A connection opened: it is the one calls are answered on, and the one the space's triggers speak over.
    pub fn open_link(self: &Arc<Self>, out: Sender<String>) -> Arc<Link> {
        let link = Arc::new(Link {
            engine: self.clone(),
            out,
            closed: AtomicBool::new(false),
            calls: Mutex::new(HashMap::new()),
            inflight: AtomicUsize::new(0),
            channels: Mutex::new(HashMap::new()),
            owners: Mutex::new(HashMap::new()),
            next_channel: AtomicU64::new(1),
            execs: Mutex::new(HashMap::new()),
            watches: Mutex::new(None),
        });
        if let Some(workspace) = &self.workspace {
            let sender = link.clone();
            *link.watches.lock().unwrap() = Some(Watches::start(workspace.clone(), Arc::new(move |event| sender.send(event.to_string()))));
        }
        if let Some(triggers) = &self.triggers {
            let (tx, rx) = std::sync::mpsc::channel::<String>();
            triggers.connected(tx);
            let sender = link.clone();
            std::thread::spawn(move || {
                // The frames the runtime says go out in the envelope; the loop ends when the runtime drops its end of the channel.
                while let Ok(frame) = rx.recv() {
                    if let Ok(value) = serde_json::from_str::<Value>(&frame) {
                        sender.send(protocol::triggers_frame(&value));
                    }
                }
            });
        }
        *self.current.lock().unwrap() = Some(link.clone());
        link
    }

    /// Stops what is running that the person could not see to stop: observers, the browser, streamed commands. For shutdown.
    pub fn shutdown(&self) {
        self.control.stop_current_tasks(self.kill_grace);
        // Taken first, so closing it (which looks at `current` too) does not wait on this lock.
        let link = self.current.lock().unwrap().take();
        if let Some(link) = link {
            link.close();
        }
        if let Some(triggers) = &self.triggers {
            triggers.close();
        }
        if let Some(browser) = &self.browser {
            browser.stop();
        }
    }

    fn workspace(&self) -> std::result::Result<&Workspace, CallError> {
        self.workspace.as_ref().ok_or_else(|| CallError::new("No folder is granted to this Outpost.", "EACCES"))
    }
}

struct Channel {
    id: u64,
    browser: BrowserChannel,
    /// The person's own view of the browser, as opposed to an agent's.
    viewer: bool,
}

/// One connection to the space.
pub struct Link {
    engine: Arc<Engine>,
    out: Sender<String>,
    closed: AtomicBool,
    calls: Mutex<HashMap<String, CancelToken>>,
    inflight: AtomicUsize,
    channels: Mutex<HashMap<String, Channel>>,
    /// Who holds the browser: the viewer channel of the person using it by hand, by scope.
    owners: Mutex<HashMap<String, u64>>,
    next_channel: AtomicU64,
    execs: Mutex<HashMap<u64, ExecHandle>>,
    watches: Mutex<Option<Arc<Watches>>>,
}

fn string_arg<'a>(args: &'a Value, key: &str) -> std::result::Result<&'a str, CallError> {
    args.get(key).and_then(Value::as_str).ok_or_else(|| CallError::invalid(format!("{key} must be a string")))
}

fn pairs(value: Option<&Value>) -> Vec<(String, String)> {
    value.and_then(Value::as_object).map(|o| o.iter().filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string()))).collect()).unwrap_or_default()
}

impl Link {
    pub fn send(&self, text: String) {
        // A closed connection says nothing: what was running when it closed cannot answer on another.
        if !self.closed.load(Ordering::SeqCst) {
            let _ = self.out.send(text);
        }
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// A message from the space.
    pub fn receive(self: &Arc<Self>, raw: &str) {
        match protocol::parse_inbound(raw) {
            Inbound::Call { id, op, args } => {
                if self.inflight.fetch_add(1, Ordering::SeqCst) >= MAX_CALLS {
                    self.inflight.fetch_sub(1, Ordering::SeqCst);
                    return self.send(protocol::reply_err(&id, &CallError::new("This computer is busy with too many calls.", "EBUSY")));
                }
                let link = self.clone();
                std::thread::spawn(move || {
                    link.run_call(&id, &op, args);
                    link.inflight.fetch_sub(1, Ordering::SeqCst);
                });
            }
            Inbound::Cancel { id: Some(id) } => {
                if let Some(token) = self.calls.lock().unwrap().get(&id) {
                    token.cancel();
                }
            }
            Inbound::Cancel { id: None } => self.cancel_active(),
            Inbound::Cdp { channel, data } => self.relay_cdp(channel, data),
            Inbound::ExecIn { channel, data, end } => {
                if let Some(handle) = self.execs.lock().unwrap().get(&channel) {
                    if let Some(data) = data.filter(|d| d.len() <= 256 * 1024) {
                        handle.write(&data);
                    }
                    if end {
                        handle.end_stdin();
                    }
                }
            }
            Inbound::ExecPause { channel, paused } => {
                if let Some(handle) = self.execs.lock().unwrap().get(&channel) {
                    handle.set_paused(paused);
                }
            }
            Inbound::ExecClose { channel } => {
                if let Some(handle) = self.execs.lock().unwrap().remove(&channel) {
                    handle.abort();
                }
            }
            Inbound::Triggers(frame) => {
                if let Some(triggers) = &self.engine.triggers {
                    triggers.receive(&frame);
                }
            }
            Inbound::Pong | Inbound::Ignored => {}
        }
    }

    /// The space stops what this connection started: every call in flight, every streamed command, every agent browser channel.
    pub fn cancel_active(&self) {
        for token in self.calls.lock().unwrap().values() {
            token.cancel();
        }
        for handle in std::mem::take(&mut *self.execs.lock().unwrap()).into_values() {
            handle.abort();
        }
        let keys: Vec<String> = self.channels.lock().unwrap().iter().filter(|(_, c)| !c.viewer).map(|(k, _)| k.clone()).collect();
        for key in keys {
            self.close_channel(&key);
        }
    }

    /// The connection went away: everything it started ends, and nothing more is said on it.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        for token in self.calls.lock().unwrap().values() {
            token.cancel();
        }
        for handle in std::mem::take(&mut *self.execs.lock().unwrap()).into_values() {
            handle.abort();
        }
        let keys: Vec<String> = self.channels.lock().unwrap().keys().cloned().collect();
        for key in keys {
            self.close_channel(&key);
        }
        if let Some(watches) = self.watches.lock().unwrap().take() {
            watches.close();
        }
        if let Some(triggers) = &self.engine.triggers {
            triggers.disconnected();
        }
        let mut current = self.engine.current.lock().unwrap();
        if current.as_ref().is_some_and(|c| std::ptr::eq(Arc::as_ptr(c), self)) {
            *current = None;
        }
    }

    fn close_channel(&self, key: &str) {
        let channel = self.channels.lock().unwrap().remove(key);
        if let Some(channel) = channel {
            self.owners.lock().unwrap().retain(|_, owner| *owner != channel.id);
            channel.browser.close();
        }
    }

    fn run_call(self: &Arc<Self>, id: &str, op: &str, args: Value) {
        let cancel = CancelToken::new();
        self.calls.lock().unwrap().insert(id.to_string(), cancel.clone());
        let result = self.guarded(id, op, &args, &cancel);
        self.calls.lock().unwrap().remove(id);
        self.send(match &result {
            Ok(value) => protocol::reply_ok(id, value),
            Err(error) => protocol::reply_err(id, error),
        });
    }

    /// The call, if this computer will do it now: not paused, not revoked, not for another Outpost or epoch, and, if it changes something,
    /// with a receipt that says what it was and how it ended.
    fn guarded(self: &Arc<Self>, id: &str, op: &str, args: &Value, cancel: &CancelToken) -> CallResult {
        let engine = &self.engine;
        if let Some(refusal) = engine.control.check_call(op, args) {
            return Err(CallError::new(refusal.message, refusal.code));
        }
        if !is_mutating(op) {
            return self.dispatch(id, op, args, cancel);
        }
        let operation = args.get("operationId").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| format!("call:{id}"));
        let capability = crate::control::capability_for_op(op, args).map(|c| c.as_str()).unwrap_or("none");
        let summary = match op {
            "exec" => format!("exec {}", args.get("command").and_then(Value::as_str).unwrap_or("")),
            "coding_ws_exec_open" => format!(
                "coding exec {}",
                args.get("cmd").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")).unwrap_or_default()
            ),
            _ => format!("{op} {}", args.get("path").or_else(|| args.get("from")).or_else(|| args.get("sessionId")).and_then(Value::as_str).unwrap_or("")),
        };
        let summary = sanitize_summary(&summary, 200);
        match engine.journal.begin(&operation, &engine.control.outpost_id(), capability, &summary) {
            Ok(BeginDecision::Proceed) => {}
            Ok(BeginDecision::DuplicateCompleted(_)) => {
                return Err(CallError::new(format!("{operation} already ran and finished, so it was not run again."), "EDUPLICATE"));
            }
            Ok(BeginDecision::UnknownPriorOutcome(_)) => {
                return Err(CallError::new(format!("{operation} was started before and its outcome is not known, so it was not run again."), "EUNKNOWN"));
            }
            // What cannot be recorded is not done.
            Err(e) => return Err(CallError::new(format!("The receipt journal could not be written ({e}), so nothing was done."), "EIO")),
        }
        let result = self.dispatch(id, op, args, cancel);
        let (state, outcome) = match &result {
            Ok(_) => (ReceiptState::Completed, None),
            Err(e) => (ReceiptState::Failed, Some(e.message.clone())),
        };
        let _ = engine.journal.finish(&operation, state, outcome.as_deref());
        if let Some(receipt) = engine.journal.get(&operation) {
            engine.events.publish(Event::Receipt(receipt));
        }
        result
    }

    fn dispatch(self: &Arc<Self>, id: &str, op: &str, args: &Value, cancel: &CancelToken) -> CallResult {
        let engine = &self.engine;
        match op {
            "ping" => Ok(Value::Null),
            "stat" => engine.workspace()?.stat(string_arg(args, "path")?),
            "read" => engine.workspace()?.read(
                string_arg(args, "path")?,
                args.get("offset").and_then(Value::as_u64).unwrap_or(0),
                args.get("length").and_then(Value::as_u64),
            ),
            "write" => {
                let written = engine.workspace()?.write(args)?;
                if let (Some(watches), Some(path)) = (self.watches.lock().unwrap().as_ref(), written.get("path").and_then(Value::as_str)) {
                    watches.note_write(path);
                }
                Ok(written)
            }
            "edit" => engine.workspace()?.edit(args),
            "mkdir" => engine.workspace()?.mkdir(string_arg(args, "path")?, args.get("recursive").and_then(Value::as_bool) == Some(true)),
            "rm" => engine.workspace()?.rm(
                string_arg(args, "path")?,
                args.get("recursive").and_then(Value::as_bool) == Some(true),
                args.get("force").and_then(Value::as_bool) == Some(true),
            ),
            "rename" => engine.workspace()?.rename(string_arg(args, "from")?, string_arg(args, "to")?),
            "readdir" => engine.workspace()?.readdir(string_arg(args, "path")?, args),
            "find" => engine.workspace()?.find(args),
            "grep" => engine.workspace()?.grep(args),
            "watch" | "unwatch" | "unwatch_all" => {
                engine.workspace()?;
                let watches = self.watches.lock().unwrap().clone().ok_or_else(|| CallError::new("No folder is granted to this Outpost.", "EACCES"))?;
                match op {
                    "watch" => watches.watch(string_arg(args, "path")?),
                    "unwatch" => watches.unwatch(string_arg(args, "path")?),
                    _ => watches.reset(),
                }
            }
            "exec" => self.exec(id, args, cancel),
            "terminal_read" => Ok(json!({ "version": 0, "commands": [] })),
            "coding_ws_exec_open" => self.open_coding_exec(args),
            _ if op.starts_with("coding_ws_") => self.coding_call(op, args),
            _ if op.starts_with("browser_") => self.browser_call(op, args),
            "driver" => self.driver(args, cancel),
            _ if op.starts_with("pty_") => Err(CallError::unsupported("Interactive terminals are not available on this Outpost.")),
            _ if op.starts_with("app_") => Err(CallError::unsupported("App supervision is not available on this Outpost.")),
            "screen_open" | "screen_close" | "screen_clipboard" | "displays_list" | "display_control" => {
                Err(CallError::unsupported("This computer doesn't stream its desktop."))
            }
            _ => Err(CallError::unsupported(format!("This computer doesn't know the call {op}. Update pim-computer."))),
        }
    }

    fn exec(self: &Arc<Self>, id: &str, args: &Value, cancel: &CancelToken) -> CallResult {
        let engine = &self.engine;
        let command = string_arg(args, "command")?;
        if command.trim().is_empty() {
            return Err(CallError::invalid("command must be a shell command"));
        }
        let (root, cwd): (PathBuf, PathBuf) = match &engine.workspace {
            Some(ws) => {
                let cwd = match args.get("cwd").and_then(Value::as_str) {
                    Some(virtual_path) => ws.real(&ws.resolve(virtual_path, true)?),
                    None => ws.root().to_path_buf(),
                };
                (ws.root().to_path_buf(), cwd)
            }
            None => {
                if args.get("cwd").is_some() {
                    return Err(CallError::new("No folder is granted to this Outpost, so cwd cannot name one.", "EACCES"));
                }
                (engine.home.clone(), engine.home.clone())
            }
        };
        let task_id = format!("call-{id}");
        let agent = args.get("agent").and_then(Value::as_str).map(str::to_string);
        engine.control.register_task(ActiveTask {
            task_id: task_id.clone(),
            capability: Some(Capability::Exec),
            description: sanitize_summary(command, 120),
            agent: agent.clone(),
            pgid: None,
            cancel: cancel.clone(),
            started_at_ms: now_ms(),
        });
        let script = match args.get("controlPrelude").and_then(Value::as_str) {
            Some(prelude) => format!("{prelude}\n{command}"),
            None => command.to_string(),
        };
        let mut request = ExecRequest::new(script, &cwd, &root);
        request.timeout = Duration::from_millis(args.get("timeoutMs").and_then(Value::as_u64).unwrap_or(120_000));
        request.max_bytes = args.get("maxBytes").and_then(Value::as_u64).unwrap_or(64_000) as usize;
        request.env = pairs(args.get("env"));
        request.unset =
            args.get("unset").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default();
        request.cancel = cancel.clone();
        request.task_id = Some(task_id.clone());
        request.agent = agent;
        request.kill_grace = engine.kill_grace;
        let out = run_command(request, Some(&engine.control));
        engine.control.clear_task(&task_id);
        if cancel.is_cancelled() && out.exit_code.is_none() && !out.timed_out {
            // Stopped or cancelled: the space is told so, with what the command had printed.
            return Err(CallError::cancelled("The command was stopped."));
        }
        Ok(json!({
            "exitCode": out.exit_code,
            "signal": out.signal,
            "stdout": out.stdout,
            "stderr": out.stderr,
            "timedOut": out.timed_out,
            "truncated": out.truncated,
            "cwd": cwd.to_string_lossy(),
        }))
    }

    fn coding_call(&self, op: &str, args: &Value) -> CallResult {
        let coding = &self.engine.coding;
        let session = args.get("sessionId").and_then(Value::as_str).unwrap_or("");
        let rel = args.get("path").and_then(Value::as_str).unwrap_or("");
        let token = args.get("quiesceToken").and_then(Value::as_str);
        let instance = args.get("instanceId").and_then(Value::as_str);
        match op {
            "coding_ws_create" => coding.create(session),
            "coding_ws_list_sessions" => coding.list_sessions(),
            "coding_ws_stat" => coding.stat(session, rel, token),
            "coding_ws_list" => coding.list(session, rel, token),
            "coding_ws_read" => coding.read(
                session,
                rel,
                args.get("offset").and_then(Value::as_u64).unwrap_or(0),
                args.get("length").and_then(Value::as_u64).unwrap_or(0),
                token,
            ),
            "coding_ws_write" => coding.write(
                session,
                rel,
                args.get("offset").and_then(Value::as_u64).unwrap_or(0),
                args.get("data").and_then(Value::as_str).unwrap_or(""),
                WriteOptions {
                    truncate: args.get("truncate").and_then(Value::as_bool) == Some(true),
                    mode: args.get("mode").and_then(Value::as_u64).map(|m| m as u32),
                },
                token,
            ),
            "coding_ws_remove" => coding.remove(session, rel, token),
            "coding_ws_quiesce" => coding.quiesce(session),
            "coding_ws_unfreeze" => match token {
                Some(token) => coding.unfreeze(session, token, instance),
                None => Err(CallError::invalid("quiesceToken must name the freeze to release")),
            },
            "coding_ws_destroy" => coding.destroy(session, args.get("safe").and_then(Value::as_bool) == Some(true), token, instance),
            _ => Err(CallError::unsupported(format!("This computer doesn't know the call {op}. Update pim-computer."))),
        }
    }

    /// Opens one streamed coding command on the channel the space numbered and answers at once; its output then arrives as `ws_exec` frames until its one exit.
    /// It is a task of the control plane for as long as it runs, so the person's Stop ends its process group and nothing else.
    fn open_coding_exec(self: &Arc<Self>, args: &Value) -> CallResult {
        let engine = &self.engine;
        let channel = args
            .get("channel")
            .and_then(Value::as_u64)
            .filter(|c| (1..=u32::MAX as u64).contains(c))
            .ok_or_else(|| CallError::invalid(format!("{} isn't a channel for a new coding exec", args.get("channel").unwrap_or(&Value::Null))))?;
        if self.execs.lock().unwrap().contains_key(&channel) {
            return Err(CallError::invalid(format!("{channel} isn't a channel for a new coding exec")));
        }
        let input = ExecInput::from_args(args)?;
        let task_id = format!("coding-exec-{channel}-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let cancel = CancelToken::new();
        engine.control.register_task(ActiveTask {
            task_id: task_id.clone(),
            capability: Some(Capability::Exec),
            description: sanitize_summary(&format!("coding: {}", input.cmd.join(" ")), 120),
            agent: None,
            pgid: None,
            cancel: cancel.clone(),
            started_at_ms: now_ms(),
        });
        let (link, control, finished) = (self.clone(), engine.control.clone(), task_id.clone());
        let handle = engine.coding.open_exec(
            input,
            Arc::new(move |event| {
                link.send(protocol::exec_event(channel, &event));
                if event["type"] == "exit" {
                    link.execs.lock().unwrap().remove(&channel);
                    control.clear_task(&finished);
                }
            }),
        );
        let handle = match handle {
            Ok(handle) => handle,
            Err(e) => {
                engine.control.clear_task(&task_id);
                return Err(e);
            }
        };
        if !engine.control.attach_task_pgid(&task_id, handle.pgid()) {
            // Stopped between registering and starting.
            handle.abort();
        }
        // A Stop sets the task's flag too: the command is told to end by the same path as the space's own close.
        let watching = handle.clone();
        std::thread::spawn(move || {
            while !cancel.is_cancelled() {
                std::thread::sleep(Duration::from_millis(25));
                if watching.is_finished() {
                    return;
                }
            }
            watching.abort();
        });
        self.execs.lock().unwrap().insert(channel, handle);
        Ok(Value::Null)
    }

    // ---- the browser ----

    fn relay_cdp(&self, channel: u64, data: String) {
        let guard = {
            let channels = self.channels.lock().unwrap();
            let Some(found) = channels.values().find(|c| c.id == channel) else { return };
            let method = serde_json::from_str::<Value>(&data).ok().and_then(|v| v.get("method").and_then(Value::as_str).map(str::to_string).map(|m| (m, v)));
            let Some((method, command)) = method else { return };
            if !found.viewer && !self.owners.lock().unwrap().is_empty() && acts_on_page(&method) {
                Some(command)
            } else {
                found.browser.send(data);
                None
            }
        };
        if let Some(command) = guard {
            let error = json!({ "id": command["id"], "sessionId": command["sessionId"], "error": { "code": -32000, "message": "browser_user_controlled The person is using this browser. Wait until they hand back control." } });
            self.send(protocol::cdp(channel, &error.to_string()));
        }
    }

    fn browser_call(self: &Arc<Self>, op: &str, args: &Value) -> CallResult {
        let engine = &self.engine;
        let user_controlled = || CallError::new("browser_user_controlled The person is using this browser. Wait until they hand back control.", "EBUSY");
        match op {
            "browser_control" => {
                let channel = args.get("channel").and_then(Value::as_u64).unwrap_or(0);
                if !self.channels.lock().unwrap().values().any(|c| c.id == channel && c.viewer) {
                    return Err(CallError::new("Browser viewer disconnected", "EBROWSER"));
                }
                let mut owners = self.owners.lock().unwrap();
                match args.get("mode").and_then(Value::as_str) {
                    Some("user") => {
                        if owners.get("").is_some_and(|owner| *owner != channel) {
                            return Err(CallError::new("browser_user_controlled Another viewer has control", "EBUSY"));
                        }
                        owners.insert(String::new(), channel);
                    }
                    Some("agent") => {
                        if owners.get("") == Some(&channel) {
                            owners.remove("");
                        }
                    }
                    _ => return Err(CallError::invalid("Browser control mode must be user or agent")),
                }
                return Ok(json!({ "userControlled": owners.get("") == Some(&channel) }));
            }
            "browser_assert_control" => return if self.owners.lock().unwrap().is_empty() { Ok(Value::Null) } else { Err(user_controlled()) },
            "browser_stop" if args.get("user").and_then(Value::as_bool) != Some(true) && !self.owners.lock().unwrap().is_empty() => {
                return Err(user_controlled());
            }
            _ => {}
        }
        let host = engine.browser.clone();
        if op == "browser_status" {
            return Ok(json!({ "available": host.is_some(), "running": host.as_ref().is_some_and(|h| h.running()) }));
        }
        if op == "browser_path" {
            return self.browser_path(args);
        }
        let host = host.ok_or_else(|| {
            CallError::unsupported(
                "This computer has no browser: install Google Chrome or Chromium there, or name one with PIM_CHROME, and restart the Outpost.",
            )
        })?;
        match op {
            "browser_connect" => {
                self.close_channel("");
                let id = self.next_channel.fetch_add(1, Ordering::SeqCst);
                let (on_message, on_close) = (self.clone(), self.clone());
                let channel = host.connect(
                    move |data| {
                        // Only the connection the space holds now is heard.
                        if on_message.channels.lock().unwrap().get("").is_some_and(|c| c.id == id) {
                            on_message.send(protocol::cdp(id, &data));
                        }
                    },
                    move || {
                        let mine = on_close.channels.lock().unwrap().get("").is_some_and(|c| c.id == id);
                        if mine {
                            on_close.channels.lock().unwrap().remove("");
                            on_close.owners.lock().unwrap().retain(|_, owner| *owner != id);
                            on_close.send(protocol::cdp_closed(id));
                        }
                    },
                )?;
                // A connection with no agent named is the person's own view of the browser.
                let viewer = args.get("agent").and_then(Value::as_str).is_none_or(str::is_empty);
                self.channels.lock().unwrap().insert(String::new(), Channel { id, browser: channel, viewer });
                Ok(json!({ "channel": id }))
            }
            "browser_disconnect" => {
                let wanted = args.get("channel").and_then(Value::as_u64);
                let key = self.channels.lock().unwrap().iter().find(|(_, c)| Some(c.id) == wanted).map(|(k, _)| k.clone());
                if let Some(key) = key {
                    self.close_channel(&key);
                }
                Ok(Value::Null)
            }
            "browser_stop" => {
                self.close_channel("");
                host.stop();
                Ok(Value::Null)
            }
            _ => Err(CallError::unsupported(format!("This computer doesn't know the call {op}. Update pim-computer."))),
        }
    }

    /// A real path the browser may read from (a file to upload) or write to (a folder for downloads), which must be inside the granted folder.
    fn browser_path(&self, args: &Value) -> CallResult {
        let ws = self.engine.workspace()?;
        let virtual_path = string_arg(args, "path")?;
        let comps = ws.resolve(virtual_path, true)?;
        let real = ws.real(&comps);
        let meta = std::fs::metadata(&real).map_err(|e| CallError::from_io(&e, virtual_path))?;
        let wants_directory = args.get("directory").and_then(Value::as_bool) == Some(true);
        if wants_directory != meta.is_dir() {
            return Err(CallError::invalid("The browser bridge requires a regular file for uploads or a directory for downloads"));
        }
        Ok(json!({ "path": real.to_string_lossy() }))
    }

    // ---- the desktop ----

    fn driver(&self, args: &Value, cancel: &CancelToken) -> CallResult {
        let engine = &self.engine;
        if !engine.platform.desktop_supported() {
            return Err(CallError::unsupported("This computer has no desktop the Outpost can use."));
        }
        let tool = args.get("tool").and_then(Value::as_str).unwrap_or("");
        let input = args.get("arguments").cloned().unwrap_or_else(|| json!({}));
        let text = |s: String| json!({ "type": "text", "text": s });
        let failed = |message: String| Ok(json!({ "content": [{ "type": "text", "text": message }], "isError": true }));
        let number = |key: &str| input.get(key).and_then(Value::as_f64);
        let target = || -> std::result::Result<Target, String> {
            match (input.get("pid").and_then(Value::as_i64), input.get("window_id").and_then(Value::as_u64)) {
                (Some(pid), Some(window)) => Ok(Target { pid: pid as i32, window_id: window as u32 }),
                _ => Err("pid and window_id name the window: get_desktop_state shows them.".into()),
            }
        };
        let outcome = match tool {
            "get_desktop_state" => engine.platform.windows().and_then(|windows| {
                let image = engine.platform.screenshot_png()?;
                let summary: Vec<Value> = windows.iter().map(|w| w.to_json()).collect();
                Ok(json!({ "content": [text(json!({ "windows": summary }).to_string()), { "type": "image", "data": B64.encode(image), "mimeType": "image/png" }] }))
            }),
            "list_apps" => engine.platform.windows().map(|windows| {
                let mut apps: Vec<(i32, String)> = Vec::new();
                for w in windows.iter().filter(|w| w.layer == 0) {
                    if !apps.iter().any(|(pid, _)| *pid == w.pid) {
                        apps.push((w.pid, w.owner.clone()));
                    }
                }
                json!({ "content": [text(json!({ "apps": apps.iter().map(|(pid, name)| json!({ "pid": pid, "name": name })).collect::<Vec<_>>() }).to_string())] })
            }),
            "get_window_state" => match input.get("pid").and_then(Value::as_i64) {
                Some(pid) => engine.platform.accessibility_tree(pid as i32, 400).map(|tree| json!({ "content": [text(flatten_tree(&tree, 400).to_string())] })),
                None => return failed("pid names the app: list_apps shows it.".into()),
            },
            "click" | "double_click" | "right_click" => match (target(), number("x"), number("y")) {
                (Ok(target), Some(x), Some(y)) => {
                    let (button, count) = match tool {
                        "double_click" => (MouseButton::Left, 2),
                        "right_click" => (MouseButton::Right, 1),
                        _ => (MouseButton::Left, 1),
                    };
                    engine.desktop.click(target, x, y, button, count, cancel).map(|_| json!({ "content": [text(format!("Clicked ({x}, {y}).")) ] }))
                }
                (Err(message), _, _) => return failed(message),
                _ => return failed("x and y are the place on the screen to click.".into()),
            },
            "type_text" => match (target(), input.get("text").and_then(Value::as_str)) {
                (Ok(target), Some(typed)) => engine.desktop.type_text(target, typed, cancel).map(|_| json!({ "content": [text(format!("Typed {} characters.", typed.chars().count()))] })),
                (Err(message), _) => return failed(message),
                _ => return failed("text is what to type.".into()),
            },
            "press_key" | "hotkey" => match (target(), input.get("key").and_then(Value::as_str)) {
                (Ok(target), Some(key)) => {
                    let mods: Option<u32> = input.get("modifiers").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(parse_modifier).collect::<Option<Vec<u32>>>().map(|v| v.into_iter().fold(0, |all, m| all | m))).unwrap_or(Some(0));
                    match mods {
                        Some(mods) => engine.desktop.press_key(target, key, mods, cancel).map(|_| json!({ "content": [text(format!("Pressed {key}."))] })),
                        None => return failed("A modifier must be cmd, shift, alt or ctrl.".into()),
                    }
                }
                (Err(message), _) => return failed(message),
                _ => return failed("key names the key to press.".into()),
            },
            other => return failed(format!("This Outpost does not have the desktop tool {other}.")),
        };
        // A refusal the person can fix is said as a result the agent reads; the space still gets a reply, not a failed call.
        match outcome {
            Ok(result) => Ok(result),
            Err(e) => failed(e.to_string()),
        }
    }
}
