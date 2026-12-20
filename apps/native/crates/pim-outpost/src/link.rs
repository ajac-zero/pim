//! One connection's worth of conversation: it reads the space's messages, answers each `call` on a thread of its own, and owns what
//! the connection opened (browser channels, streamed coding commands). When the connection ends, so does everything it opened and
//! every call still running for it, and nothing answers on a socket that is not this one's any more.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use serde_json::{Value, json};

use crate::browser::BrowserHost;
use crate::browser::cdp::CdpConnection;
use crate::coding::{CodingEngine, ExecEvent, ExecHandle, ExecInput};
use crate::control::{CancelToken, Capability, Control, Gate, TaskHandle, gate_for_op};
use crate::error::{CallError, CallResult};
use crate::events::Logger;
use crate::exec::{self, ExecOptions};
use crate::files::{FileOps, WORKSPACE};
use crate::journal::{Begin, Receipt, ReceiptJournal, ReceiptState};
use crate::platform::Platform;
use crate::protocol::{self, Incoming};
use crate::redact::sanitize_summary;
use crate::scoped::Scoped;
use crate::triggers::TriggersHost;

/// How many calls one connection runs at once.
const MAX_IN_FLIGHT: usize = 64;
const MAX_COMMAND: Duration = Duration::from_secs(3600);

/// What every connection's calls use. The Outpost makes it once.
pub struct Services {
    pub control: Arc<Control>,
    pub files: Option<FileOps>,
    pub scoped: Option<Scoped>,
    pub coding: Option<CodingEngine>,
    pub browser: Option<BrowserHost>,
    pub platform: Arc<dyn Platform>,
    pub journal: Option<ReceiptJournal>,
    pub triggers: Option<TriggersHost>,
    /// The real folder `/workspace` stands for, and where commands start. Without one only the home folder is a place to start in.
    pub workspace_root: Option<PathBuf>,
    pub home: PathBuf,
    /// End what a connection started when it ends, rather than letting it finish for nobody.
    pub cancel_on_disconnect: bool,
    pub on_receipt: Arc<dyn Fn(Receipt) + Send + Sync>,
    pub log: Logger,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub struct Link {
    services: Arc<Services>,
    send: Arc<dyn Fn(String) -> bool + Send + Sync>,
    closed: AtomicBool,
    calls: Mutex<HashMap<String, CancelToken>>,
    channels: Mutex<HashMap<u64, Arc<CdpConnection>>>,
    channel_of: Mutex<HashMap<String, u64>>,
    execs: Mutex<HashMap<u64, ExecHandle>>,
    next_channel: AtomicU64,
}

/// What a call's receipt says about it, without what it carried: a path and a command (redacted), never the bytes written.
fn receipt_for(op: &str, args: &Value) -> Option<(&'static str, String)> {
    let text = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("");
    Some(match op {
        "exec" => ("exec", sanitize_summary(text("command"), 100)),
        "write" => ("files", format!("write {}", text("path"))),
        "mkdir" => ("files", format!("mkdir {}", text("path"))),
        "rm" => ("files", format!("delete {}", text("path"))),
        "rename" => ("files", format!("rename {} to {}", text("from"), text("to"))),
        "static_write" => ("files", format!("write {}/{}", text("root"), text("path"))),
        "static_mkdir" => ("files", format!("mkdir {}/{}", text("root"), text("path"))),
        "coding_ws_exec_open" => (
            "exec",
            sanitize_summary(
                &format!(
                    "coding: {}",
                    args.get("cmd").and_then(Value::as_array).map(|c| c.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")).unwrap_or_default()
                ),
                100,
            ),
        ),
        "coding_ws_write" | "coding_ws_remove" | "coding_ws_destroy" | "coding_ws_create" => ("exec", format!("{op} {}", text("sessionId"))),
        "driver" => {
            let tool = args.get("tool").and_then(Value::as_str).unwrap_or("");
            if matches!(tool, "get_desktop_state" | "list_apps" | "get_window_state") {
                return None;
            }
            ("desktop_control", format!("desktop {tool}"))
        }
        "browser_connect" | "browser_stop" => ("browser", op.to_string()),
        _ => return None,
    })
}

impl Link {
    pub fn new(services: Arc<Services>, send: Arc<dyn Fn(String) -> bool + Send + Sync>) -> Arc<Link> {
        Arc::new(Link {
            services,
            send,
            closed: AtomicBool::new(false),
            calls: Mutex::default(),
            channels: Mutex::default(),
            channel_of: Mutex::default(),
            execs: Mutex::default(),
            next_channel: AtomicU64::new(1),
        })
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub fn in_flight(&self) -> usize {
        lock(&self.calls).len()
    }

    fn send(&self, text: String) -> bool {
        !self.is_closed() && (self.send)(text)
    }

    /// A message from the space. A call is answered later, from its own thread; everything else is handled here.
    pub fn receive(self: &Arc<Self>, text: &str) {
        match protocol::parse_incoming(text) {
            Incoming::Call { id, op, args } => {
                if self.in_flight() >= MAX_IN_FLIGHT {
                    self.send(protocol::reply_err(&id, &CallError::new("EAGAIN", "This computer is busy with too many calls at once.")));
                    return;
                }
                let this = self.clone();
                std::thread::Builder::new().name("pim-call".into()).spawn(move || this.run_call(id, op, args)).ok();
            }
            Incoming::Cancel { id: Some(id) } => {
                if let Some(token) = lock(&self.calls).get(&id) {
                    token.cancel("The call was cancelled.");
                }
            }
            Incoming::Cancel { id: None } => self.cancel_calls("The call was cancelled."),
            Incoming::Cdp { channel, data } => {
                let connection = lock(&self.channels).get(&channel).cloned();
                if let Some(connection) = connection {
                    connection.send_raw(data);
                }
            }
            Incoming::WsExecIn { channel, data, end } => {
                if let Some(handle) = lock(&self.execs).get(&channel) {
                    // Stdin arrives in bounded frames; a larger one is a protocol violation and is dropped, never written whole.
                    if let Some(data) = data.filter(|d| d.len() <= 256 * 1024) {
                        handle.write(&data);
                    }
                    if end {
                        handle.end_stdin();
                    }
                }
            }
            Incoming::WsExecPause { channel, paused } => {
                if let Some(handle) = lock(&self.execs).get(&channel) {
                    handle.set_paused(paused);
                }
            }
            Incoming::WsExecClose { channel } => {
                if let Some(handle) = lock(&self.execs).remove(&channel) {
                    handle.abort();
                }
            }
            Incoming::Ignored => {}
        }
    }

    pub fn cancel_calls(&self, reason: &str) {
        for token in lock(&self.calls).values() {
            token.cancel(reason);
        }
    }

    /// Closes what the connection opened. With `cancel_on_disconnect` the calls still running are ended too: the space is not waiting.
    pub fn close(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        for (_, handle) in lock(&self.execs).drain() {
            handle.abort();
        }
        if self.services.cancel_on_disconnect {
            self.cancel_calls("Connection closed");
        }
        // The connection is over: there is nobody to tell.
        for (_, connection) in lock(&self.channels).drain() {
            connection.close();
        }
        lock(&self.channel_of).clear();
    }

    /// Closes every browser channel: the window Chrome shows stays, and the agent loses its hold on it.
    pub fn close_channels(&self) {
        let open: Vec<(u64, Arc<CdpConnection>)> = lock(&self.channels).drain().collect();
        for (channel, connection) in open {
            connection.close();
            // The space is told, so it does not go on believing it holds a window it has lost.
            self.send(protocol::cdp_closed(channel));
        }
        lock(&self.channel_of).clear();
    }

    fn run_call(self: Arc<Self>, id: String, op: String, args: Value) {
        let control = &self.services.control;
        if let Some((code, message)) = control.check_call(&op, &args) {
            self.send(protocol::reply_err(&id, &CallError::new(code, message)));
            return;
        }
        // The same call twice is not run twice; one that began and never reported is not run again either.
        let receipt = receipt_for(&op, &args);
        let operation = format!("call:{id}");
        if let (Some(journal), Some((capability, summary))) = (&self.services.journal, &receipt) {
            match journal.begin(&operation, control.outpost_id(), capability, summary) {
                Ok(Begin::Proceed) => {}
                Ok(Begin::DuplicateCompleted(_)) => return self.refuse(&id, "EDUPLICATE", "This call already completed here; it was not run again."),
                Ok(Begin::UnknownPriorOutcome(_)) => {
                    return self.refuse(
                        &id,
                        "EUNKNOWN",
                        "An earlier attempt of this call was interrupted, so whether it ran is unknown; it was not run again.",
                    );
                }
                Err(e) => return self.refuse(&id, "EIO", &format!("This computer could not write its receipt, so it did not run the call: {e}")),
            }
        }
        let cancel = CancelToken::new();
        lock(&self.calls).insert(id.clone(), cancel.clone());
        let outcome = self.dispatch(&id, &op, &args, &cancel);
        lock(&self.calls).remove(&id);
        if let (Some(journal), Some(_)) = (&self.services.journal, &receipt) {
            let (state, text) = match &outcome {
                Ok(_) => (ReceiptState::Completed, "Completed".to_string()),
                Err(e) => (ReceiptState::Failed, e.message.chars().take(120).collect()),
            };
            if let Ok(Some(done)) = journal.finish(&operation, state, Some(&text)) {
                (self.services.on_receipt)(done);
            }
        }
        self.send(match outcome {
            Ok(result) => protocol::reply_ok(&id, result),
            Err(error) => protocol::reply_err(&id, &error),
        });
    }

    fn refuse(&self, id: &str, code: &str, message: &str) {
        self.send(protocol::reply_err(id, &CallError::new(code, message)));
    }

    fn files(&self) -> CallResult<&FileOps> {
        self.services.files.as_ref().ok_or_else(|| CallError::new("EACCES", "No folder has been shared with Pim"))
    }

    fn dispatch(self: &Arc<Self>, id: &str, op: &str, args: &Value, cancel: &CancelToken) -> CallResult<Value> {
        let unknown = || CallError::unsupported(format!("This computer doesn't know the call {op}. Update pim-computer."));
        match op {
            "ping" => Ok(Value::Null),
            "exec" => self.exec(id, args, cancel),
            // Nothing watches a terminal here.
            "terminal_read" => Ok(json!({ "version": 0, "commands": [] })),
            o if o.starts_with("pty_") => Err(CallError::unsupported("Interactive terminals are not offered by this computer yet.")),
            o if o.starts_with("static_") => match &self.services.scoped {
                Some(scoped) => scoped.call(o, args).unwrap_or_else(|| Err(unknown())),
                None => Err(CallError::new("EACCES", "No folder has been shared with Pim")),
            },
            o if o.starts_with("skills_") => Err(CallError::unsupported("This computer doesn't keep skills. Update pim-computer.")),
            "coding_ws_exec_open" => self.open_coding_exec(args),
            o if o.starts_with("coding_ws_") => match &self.services.coding {
                Some(engine) => engine.call(o, args).unwrap_or_else(|| Err(unknown())),
                None => Err(CallError::unsupported(format!("This computer doesn't offer coding workspaces ({o}). Update pim-computer."))),
            },
            "driver" => self.driver(id, args, cancel),
            o if o.starts_with("browser_") => self.browser(o, args),
            o if o.starts_with("app_") => Err(CallError::unsupported("App backends are not offered by this computer yet.")),
            o if o.starts_with("screen_") || o.starts_with("displays_") || matches!(o, "display_control" | "clipboard") => {
                Err(CallError::unsupported("This computer doesn't stream its desktop."))
            }
            o => match gate_for_op(o, args) {
                Some(Gate::Files) => self.files()?.call(o, args).unwrap_or_else(|| Err(unknown())),
                _ => Err(unknown()),
            },
        }
    }

    // ---- exec ----

    fn start_dir(&self, args: &Value) -> CallResult<PathBuf> {
        match args.get("cwd").and_then(Value::as_str) {
            Some(cwd) => self.files()?.local(cwd),
            None => Ok(self.services.workspace_root.clone().unwrap_or_else(|| self.services.home.clone())),
        }
    }

    fn exec(&self, id: &str, args: &Value, cancel: &CancelToken) -> CallResult<Value> {
        let command = args
            .get("command")
            .and_then(Value::as_str)
            .filter(|c| !c.trim().is_empty())
            .ok_or_else(|| CallError::invalid("command must be a shell command"))?;
        let cwd = self.start_dir(args)?;
        let root = self.services.workspace_root.clone().unwrap_or_else(|| self.services.home.clone());
        let mut options = ExecOptions::new(command, &cwd, root);
        options.os = self.services.platform.os();
        if let Some(ms) = args.get("timeoutMs").and_then(Value::as_u64) {
            options.timeout = Duration::from_millis(ms).clamp(Duration::from_millis(1), MAX_COMMAND);
        }
        if let Some(max) = args.get("maxBytes").and_then(Value::as_u64) {
            options.max_bytes = (max as usize).clamp(2, 1_000_000);
        }
        if let Some(env) = args.get("env").and_then(Value::as_object) {
            options.env = env.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect();
        }
        if let Some(unset) = args.get("unset").and_then(Value::as_array) {
            options.unset = unset.iter().filter_map(Value::as_str).map(str::to_string).collect();
        }
        if let Some(prelude) = args.get("controlPrelude").and_then(Value::as_str) {
            options.prelude = format!("{prelude}\n");
        }
        let task = self.services.control.begin_task(Capability::Exec, command, args.get("agent").and_then(Value::as_str));
        // From here Stop and the space's cancel reach the same flag: the task's.
        let task_cancel = task.cancel_token();
        lock(&self.calls).insert(id.to_string(), task_cancel.clone());
        if cancel.is_cancelled() {
            task_cancel.cancel(cancel.reason().unwrap_or_default());
        }
        options.cancel = task_cancel.clone();
        let result = exec::run_command(options, Some(&task));
        if task_cancel.is_cancelled() {
            return Err(CallError::cancelled(task_cancel.reason().unwrap_or_else(|| "Stopped by user".into())));
        }
        Ok(json!({
            "exitCode": result.exit_code,
            "signal": result.signal,
            "stdout": result.stdout,
            "stderr": result.stderr,
            "timedOut": result.timed_out,
            "truncated": result.truncated,
            "cwd": cwd.to_string_lossy(),
        }))
    }

    fn open_coding_exec(self: &Arc<Self>, args: &Value) -> CallResult<Value> {
        let engine =
            self.services.coding.as_ref().ok_or_else(|| CallError::unsupported("This computer doesn't offer coding exec streams. Update pim-computer."))?;
        let channel = args.get("channel").and_then(Value::as_u64).filter(|c| (1..=0xffff_ffff).contains(c));
        let Some(channel) = channel.filter(|c| !lock(&self.execs).contains_key(c)) else {
            return Err(CallError::invalid(format!(
                "{} isn't a channel for a new coding exec",
                args.get("channel").map(|c| c.to_string()).unwrap_or_default()
            )));
        };
        let cmd: Vec<String> =
            args.get("cmd").and_then(Value::as_array).map(|c| c.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
        if cmd.is_empty() {
            return Err(CallError::invalid("cmd must be a non-empty argv"));
        }
        let input = ExecInput {
            session_id: args.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string(),
            cmd: cmd.clone(),
            cwd: args.get("cwd").and_then(Value::as_str).map(str::to_string),
            env: args
                .get("env")
                .and_then(Value::as_object)
                .map(|e| e.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect())
                .unwrap_or_default(),
            stdin: args.get("stdin").and_then(Value::as_str).map(str::to_string),
            timeout: Duration::from_millis(args.get("timeoutMs").and_then(Value::as_u64).unwrap_or(120_000)),
            quiesce_token: args.get("quiesceToken").and_then(Value::as_str).map(str::to_string),
        };
        // Registered with the control plane for as long as it runs, so the person's Stop ends this command's group and nothing else.
        let task = self.services.control.begin_task(Capability::Exec, &format!("coding: {}", cmd.join(" ")), None);
        let cancel = task.cancel_token();
        let held: Arc<Mutex<Option<TaskHandle>>> = Arc::new(Mutex::new(None));
        let weak: Weak<Link> = Arc::downgrade(self);
        let on_event: Arc<dyn Fn(ExecEvent) + Send + Sync> = {
            let held = held.clone();
            Arc::new(move |event: ExecEvent| {
                let Some(link) = weak.upgrade() else { return };
                let exit = matches!(event, ExecEvent::Exit { .. });
                link.send(protocol::ws_exec(channel, event.to_json()));
                if exit {
                    lock(&link.execs).remove(&channel);
                    *lock(&held) = None;
                }
            })
        };
        let handle = engine.open_exec(input, Some(&task), cancel, on_event)?;
        *lock(&held) = Some(task);
        lock(&self.execs).insert(channel, handle);
        Ok(Value::Null)
    }

    // ---- the desktop ----

    fn driver(&self, id: &str, args: &Value, cancel: &CancelToken) -> CallResult<Value> {
        let Some(desktop) = self.services.platform.desktop() else {
            return Err(CallError::unsupported("This computer has no desktop tools."));
        };
        let tool = args.get("tool").and_then(Value::as_str).ok_or_else(|| CallError::invalid("tool must name one of the desktop's tools"))?;
        let arguments = args.get("arguments").cloned().unwrap_or_else(|| json!({}));
        let read_only = matches!(tool, "get_desktop_state" | "list_apps" | "get_window_state");
        let task = (!read_only).then(|| self.services.control.begin_task(Capability::Desktop, &format!("desktop: {tool}"), None));
        let token = task.as_ref().map(TaskHandle::cancel_token).unwrap_or_else(|| cancel.clone());
        lock(&self.calls).insert(id.to_string(), token.clone());
        if cancel.is_cancelled() {
            token.cancel(cancel.reason().unwrap_or_default());
        }
        let result = desktop.call(tool, &arguments, &token);
        if token.is_cancelled() {
            return Err(CallError::cancelled(token.reason().unwrap_or_else(|| "Stopped by user".into())));
        }
        result
    }

    // ---- the browser ----

    fn browser(self: &Arc<Self>, op: &str, args: &Value) -> CallResult<Value> {
        let host = self.services.browser.as_ref();
        match op {
            "browser_status" => Ok(json!({ "available": host.is_some(), "running": host.is_some_and(BrowserHost::is_running) })),
            // Nobody else uses this browser, so there is nobody to hand it back from.
            "browser_assert_control" => Ok(Value::Null),
            "browser_path" => self.browser_path(args),
            "browser_connect" => {
                let host = host.ok_or_else(|| {
                    CallError::unsupported("This computer has no browser: install Google Chrome or Chromium there, or name one with PIM_CHROME, and restart.")
                })?;
                let url = host.ensure_running()?;
                let key = args.get("thread").and_then(Value::as_str).unwrap_or("").to_string();
                // A new connection of the same thread takes the old one's place.
                if let Some(old) = lock(&self.channel_of).remove(&key)
                    && let Some(connection) = lock(&self.channels).remove(&old)
                {
                    connection.close();
                    self.send(protocol::cdp_closed(old));
                }
                let channel = self.next_channel.fetch_add(1, Ordering::SeqCst);
                let (forward_to, closed_to) = (Arc::downgrade(self), Arc::downgrade(self));
                let connection = CdpConnection::connect(
                    &url,
                    Some(Box::new(move |data| {
                        if let Some(link) = forward_to.upgrade() {
                            link.send(protocol::cdp(channel, &data));
                        }
                    })),
                    Box::new(move || {
                        if let Some(link) = closed_to.upgrade()
                            && lock(&link.channels).remove(&channel).is_some()
                        {
                            link.send(protocol::cdp_closed(channel));
                        }
                    }),
                )
                .map_err(|e| CallError::plain(e.to_string()))?;
                lock(&self.channels).insert(channel, Arc::new(connection));
                lock(&self.channel_of).insert(key, channel);
                Ok(json!({ "channel": channel }))
            }
            "browser_disconnect" => {
                if let Some(connection) = args.get("channel").and_then(Value::as_u64).and_then(|c| lock(&self.channels).remove(&c)) {
                    connection.close();
                }
                Ok(Value::Null)
            }
            "browser_stop" => {
                self.close_channels();
                if let Some(host) = host {
                    host.stop();
                }
                Ok(Value::Null)
            }
            // Only a viewer that takes the browser over needs this, and none is offered.
            _ => Err(CallError::unsupported(format!("This computer doesn't know the call {op}. Update pim-computer."))),
        }
    }

    /// A file for a page to upload, or a folder for downloads, as the real path under the shared folder, so the browser never names a path outside it.
    fn browser_path(&self, args: &Value) -> CallResult<Value> {
        let files = self.files()?;
        let virtual_path = args.get("path").and_then(Value::as_str).unwrap_or(WORKSPACE);
        let local = files.local(virtual_path)?;
        let resolved = std::fs::canonicalize(&local).map_err(|e| CallError::io(&e, virtual_path))?;
        if resolved != files.root() && !resolved.starts_with(files.root()) {
            return Err(CallError::new("EACCES", format!("{virtual_path} leads outside {WORKSPACE}")));
        }
        let meta = std::fs::metadata(&resolved).map_err(|e| CallError::io(&e, virtual_path))?;
        let wants_directory = args.get("directory").and_then(Value::as_bool) == Some(true);
        if wants_directory != meta.is_dir() || (!wants_directory && !meta.is_file()) {
            return Err(CallError::invalid("The browser bridge requires a regular file for uploads or a directory for downloads"));
        }
        Ok(json!({ "path": resolved.to_string_lossy() }))
    }

    /// Where the shared folder is, for whoever shows it.
    pub fn workspace_root(&self) -> Option<&Path> {
        self.services.workspace_root.as_deref()
    }
}
