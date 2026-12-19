//! One connection to Pim, from the first byte to the last. [`run_connection`] opens `<server>/api/computer/connect`
//! with the device's `pimc_` token, says `hello`, answers the server's `call` frames, relays DevTools frames for the
//! browser, carries `triggers.v1` in its envelope, keeps the connection alive with the server's own `ping`/`pong`, and
//! ends on a shutdown, a close from either side, or a connection that went quiet. [`Link`] is what one connection
//! holds: its calls in flight, its browser channels, its file watches and its streamed coding commands. When the
//! connection ends, all of them end with it and the processes they started are stopped.

use std::collections::HashMap;
use std::io::ErrorKind;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tungstenite::client::IntoClientRequest;
use tungstenite::protocol::CloseFrame;
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

use crate::error::{CallError, CallResult};
use crate::journal::{Begin, ReceiptJournal, ReceiptState};
use crate::logs::Log;
use crate::redact::sanitize_summary;
use crate::tools::browser::Channels;
use crate::tools::coding::{ExecHandle, ExecInput};
use crate::tools::watch::Watches;
use crate::tools::{Toolbox, describe_task, needs_receipt};
use crate::triggers::TriggersRuntime;
use crate::triggers::protocol::ENVELOPE;

/// The close code a connection gets when another computer connects with the same token.
pub const REPLACED: u16 = 4409;
/// The close code of a computer that speaks an older protocol than Pim wants.
pub const OUTDATED: u16 = 4410;
/// The revision of the calls this Outpost speaks (`PROTOCOL_VERSION` in `pim-computer.ts`).
pub const PROTOCOL_VERSION: u64 = 2;

const MAX_CONCURRENT_CALLS: usize = 64;
/// How often the Outpost says `ping` unless told otherwise.
pub const PING_EVERY: Duration = Duration::from_secs(30);
const QUIET_LIMIT: Duration = Duration::from_secs(100);
const POLL: Duration = Duration::from_millis(20);

#[derive(Debug)]
pub enum Outbound {
    Text(String),
    Close(u16, String),
}

/// Reconnection delays: one second, doubling to a minute, started over by every connection that opens.
#[derive(Debug, Clone)]
pub struct Backoff {
    initial: Duration,
    max: Duration,
    next: Duration,
}

impl Backoff {
    pub fn new(initial: Duration, max: Duration) -> Backoff {
        Backoff { initial, max, next: initial }
    }
    pub fn standard() -> Backoff {
        Backoff::new(Duration::from_secs(1), Duration::from_secs(60))
    }
    /// How long to wait now; the wait after it is twice as long, up to the most.
    pub fn wait(&mut self) -> Duration {
        let wait = self.next;
        self.next = (self.next * 2).min(self.max);
        wait
    }
    pub fn reset(&mut self) {
        self.next = self.initial;
    }
}

/// What one connection holds.
pub struct Link {
    toolbox: Arc<Toolbox>,
    journal: Arc<ReceiptJournal>,
    log: Log,
    out: Sender<Outbound>,
    inflight: Mutex<HashMap<String, crate::control::CancelToken>>,
    calls: AtomicUsize,
    channels: Channels,
    watches: Watches,
    execs: Arc<Mutex<HashMap<u64, ExecHandle>>>,
    closed: AtomicBool,
    triggers: Option<Arc<TriggersRuntime>>,
}

impl Link {
    pub fn new(toolbox: Arc<Toolbox>, journal: Arc<ReceiptJournal>, log: Log, out: Sender<Outbound>, triggers: Option<Arc<TriggersRuntime>>) -> Arc<Link> {
        let send: Arc<dyn Fn(String) + Send + Sync> = {
            let out = Mutex::new(out.clone());
            Arc::new(move |text| drop(out.lock().unwrap().send(Outbound::Text(text))))
        };
        Arc::new(Link {
            channels: Channels::new(toolbox.browser.clone(), send.clone()),
            watches: Watches::new(toolbox.files.clone(), send),
            toolbox,
            journal,
            log,
            out,
            inflight: Mutex::new(HashMap::new()),
            calls: AtomicUsize::new(0),
            execs: Arc::new(Mutex::new(HashMap::new())),
            closed: AtomicBool::new(false),
            triggers,
        })
    }

    fn send(&self, frame: Value) {
        let _ = self.out.send(Outbound::Text(frame.to_string()));
    }

    pub fn in_flight(&self) -> usize {
        self.inflight.lock().unwrap().len()
    }

    /// A message from the server.
    pub fn receive(self: &Arc<Link>, raw: &str) {
        if self.closed.load(Ordering::SeqCst) {
            return;
        }
        // Triggers frames come first: their `hello` is not the computer's own.
        if raw.starts_with(ENVELOPE) {
            if let Some(triggers) = &self.triggers {
                triggers.receive(raw);
            }
            return;
        }
        let Ok(message) = serde_json::from_str::<Value>(raw) else { return };
        match message.get("type").and_then(Value::as_str) {
            Some("cancel") | Some("abort") => match message.get("id").and_then(Value::as_str) {
                Some(id) => {
                    if let Some(token) = self.inflight.lock().unwrap().get(id) {
                        token.cancel();
                    }
                }
                None => self.cancel_active("The call was cancelled."),
            },
            Some("cdp") => {
                if let (Some(channel), Some(data)) = (message.get("channel").and_then(Value::as_u64), message.get("data").and_then(Value::as_str)) {
                    self.channels.frame(channel, data);
                }
            }
            Some("ws_exec_in") | Some("ws_exec_pause") | Some("ws_exec_close") => self.exec_control(&message),
            Some("call") => {
                let (Some(id), Some(op)) = (message.get("id").and_then(Value::as_str), message.get("op").and_then(Value::as_str)) else { return };
                let args = message.get("args").cloned().unwrap_or_else(|| json!({}));
                if self.calls.fetch_add(1, Ordering::SeqCst) >= MAX_CONCURRENT_CALLS {
                    self.calls.fetch_sub(1, Ordering::SeqCst);
                    return self.send(
                        json!({ "type": "reply", "id": id, "error": CallError::new("This computer is busy with too many calls at once.", "EBUSY").to_json() }),
                    );
                }
                let (link, id, op) = (self.clone(), id.to_string(), op.to_string());
                std::thread::spawn(move || {
                    let reply = match link.execute(&id, &op, &args) {
                        Ok(result) => json!({ "type": "reply", "id": id, "result": result }),
                        Err(error) => json!({ "type": "reply", "id": id, "error": error.to_json() }),
                    };
                    link.calls.fetch_sub(1, Ordering::SeqCst);
                    if !link.closed.load(Ordering::SeqCst) {
                        link.send(reply);
                    }
                });
            }
            _ => {}
        }
    }

    fn exec_control(&self, message: &Value) {
        let channel = message.get("channel").and_then(Value::as_u64).unwrap_or(0);
        let mut execs = self.execs.lock().unwrap();
        let Some(handle) = execs.get(&channel) else { return };
        match message.get("type").and_then(Value::as_str) {
            Some("ws_exec_in") => {
                // stdin arrives in bounded frames; a larger one is dropped, never written whole
                if let Some(data) = message.get("data").and_then(Value::as_str).filter(|d| d.len() <= 256 * 1024) {
                    handle.write(data);
                }
                if message.get("end").and_then(Value::as_bool) == Some(true) {
                    handle.end_stdin();
                }
            }
            Some("ws_exec_pause") => handle.set_paused(message.get("paused").and_then(Value::as_bool) == Some(true)),
            _ => {
                if let Some(handle) = execs.remove(&channel) {
                    handle.abort();
                }
            }
        }
    }

    /// Cancels every call in flight and the agent's browser channels and commands.
    pub fn cancel_active(&self, _reason: &str) {
        for handle in self.execs.lock().unwrap().drain().map(|(_, h)| h) {
            handle.abort();
        }
        for token in self.inflight.lock().unwrap().values() {
            token.cancel();
        }
        self.channels.close_agents();
    }

    /// The connection is over: everything it started is stopped, and nothing more is said on it.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.cancel_active("Connection closed");
        self.channels.close_all();
        self.watches.close_all();
        if let Some(triggers) = &self.triggers {
            triggers.detach();
        }
    }

    fn execute(self: &Arc<Link>, id: &str, op: &str, args: &Value) -> CallResult {
        if let Some(refusal) = self.toolbox.control.check_call(op, args) {
            self.log.push(format!("Refused {op}: {}", refusal.message));
            return Err(refusal);
        }
        let described = describe_task(op, args);
        let task = described.as_ref().map(|d| self.toolbox.control.begin_task(d.capability, &d.summary, d.agent.as_deref()));
        let cancel = task.as_ref().map(|t| t.cancel.clone()).unwrap_or_default();
        self.inflight.lock().unwrap().insert(id.to_string(), cancel.clone());
        let receipt = needs_receipt(op).then(|| format!("call:{id}"));
        let summary = described.as_ref().map(|d| d.summary.clone()).unwrap_or_else(|| receipt_summary(op, args));
        if let Some(operation) = &receipt {
            let capability = crate::control::capability_for_op(op, args).map(|c| c.wire()).unwrap_or("files");
            match self.journal.begin(operation, &self.toolbox.control.outpost_id(), capability, &summary) {
                Begin::Proceed => {}
                Begin::DuplicateCompleted(_) => {
                    self.inflight.lock().unwrap().remove(id);
                    return Err(CallError::new("This call already ran here, so it was not run again.", "EDUPLICATE"));
                }
                Begin::UnknownPriorOutcome(_) => {
                    self.inflight.lock().unwrap().remove(id);
                    return Err(CallError::new("This call may have run here before, and how it ended is not known, so it was not run again.", "EUNKNOWN"));
                }
            }
        }
        if matches!(op, "exec" | "driver") {
            self.log.push(format!("Running: {summary}"));
        }
        let result =
            if cancel.is_cancelled() { Err(CallError::new("The call was cancelled.", "ECANCELED")) } else { self.run(op, args, task.as_ref(), &cancel) };
        // a call that was stopped is stopped, whatever it managed to do before
        let result = match result {
            Ok(_) if cancel.is_cancelled() && task.is_some() => Err(CallError::new("Stopped by user", "ECANCELED")),
            other => other,
        };
        self.inflight.lock().unwrap().remove(id);
        if let Some(operation) = &receipt {
            match &result {
                Ok(_) => self.journal.finish(operation, ReceiptState::Completed, Some("Completed")),
                Err(e) if e.is_cancelled() => self.journal.finish(operation, ReceiptState::Interrupted, Some(&e.message)),
                Err(e) => self.journal.finish(operation, ReceiptState::Failed, Some(&e.message)),
            }
        }
        result
    }

    fn run(self: &Arc<Link>, op: &str, args: &Value, task: Option<&crate::control::TaskGuard>, cancel: &crate::control::CancelToken) -> CallResult {
        let at = || args.get("path").and_then(Value::as_str).unwrap_or("");
        match op {
            "watch" => self.watches.watch(at()),
            "unwatch" => self.watches.unwatch(at()),
            "unwatch_all" => Ok(self.watches.reset()),
            "write" => {
                let written = self.toolbox.dispatch(op, args, task, cancel)?;
                if written.is_object() {
                    self.watches.note_write(at(), &written);
                }
                Ok(written)
            }
            "browser_connect" | "browser_disconnect" | "browser_stop" | "browser_status" | "browser_control" | "browser_assert_control" => {
                self.channels.call(op, args)
            }
            "coding_ws_exec_open" => self.open_exec(args),
            _ => self.toolbox.dispatch(op, args, task, cancel),
        }
    }

    /// Opens one streamed coding command on the channel the server numbered, and answers at once; its output arrives as
    /// `ws_exec` frames until its one exit.
    fn open_exec(self: &Arc<Link>, args: &Value) -> CallResult {
        let channel = args
            .get("channel")
            .and_then(Value::as_u64)
            .filter(|c| (1..=u32::MAX as u64).contains(c))
            .ok_or_else(|| CallError::new(format!("{} isn't a channel for a new coding exec", args.get("channel").unwrap_or(&Value::Null)), "EINVAL"))?;
        if self.execs.lock().unwrap().contains_key(&channel) {
            return Err(CallError::new(format!("{channel} isn't a channel for a new coding exec"), "EINVAL"));
        }
        let input = ExecInput::from_json(args)?;
        let (out, execs) = (self.out.clone(), self.execs.clone());
        let out = Mutex::new(out);
        let on_event: crate::tools::coding::OnEvent = Arc::new(move |event| {
            if event.get("type").and_then(Value::as_str) == Some("exit") {
                execs.lock().unwrap().remove(&channel);
            }
            let _ = out.lock().unwrap().send(Outbound::Text(json!({ "type": "ws_exec", "channel": channel, "event": event }).to_string()));
        });
        let handle = self.toolbox.coding.open_exec(input, on_event)?;
        self.execs.lock().unwrap().insert(channel, handle);
        Ok(Value::Null)
    }
}

fn receipt_summary(op: &str, args: &Value) -> String {
    let target = args.get("path").or_else(|| args.get("root")).or_else(|| args.get("sessionId")).and_then(Value::as_str).unwrap_or("");
    sanitize_summary(&format!("{}: {op} {target}", if op.starts_with("coding_ws_") { "coding" } else { "files" }), 100)
}

/// How a connection ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ended {
    /// The app asked it to end.
    Shutdown,
    /// The server closed it (with a code and reason), or it went quiet.
    Closed { code: Option<u16>, reason: String, opened: bool },
    /// It could not be opened, or broke: `unauthorized` when the server refused the token.
    Failed { message: String, unauthorized: bool, opened: bool },
}

pub struct Endpoint {
    pub address: String,
    pub token: String,
    /// How often to say `ping`, which Pim answers with `pong`: it keeps the connection through proxies and NATs.
    pub ping_every: Duration,
}

/// What the owner of a connection hears while it runs.
pub trait Events: Send + Sync {
    fn opened(&self, out: Sender<Outbound>, link: Arc<Link>);
    fn closed(&self);
}

type Ws = WebSocket<MaybeTlsStream<TcpStream>>;

fn set_read_timeout(socket: &mut Ws, timeout: Option<Duration>) {
    match socket.get_mut() {
        MaybeTlsStream::Plain(stream) => {
            let _ = stream.set_read_timeout(timeout);
        }
        MaybeTlsStream::Rustls(stream) => {
            let _ = stream.get_mut().set_read_timeout(timeout);
        }
        _ => {}
    }
}

/// Opens the socket with the bearer token, over TLS for `wss`. A 401 or 403 on the upgrade means the token is gone.
fn connect(endpoint: &Endpoint) -> Result<Ws, (String, bool)> {
    let mut request = endpoint.address.as_str().into_client_request().map_err(|e| (e.to_string(), false))?;
    request.headers_mut().insert(
        "authorization",
        format!("Bearer {}", endpoint.token).parse().map_err(|_| ("The token has characters a header cannot hold.".to_string(), false))?,
    );
    let uri = request.uri().clone();
    let host = uri.host().ok_or(("The address has no host.".to_string(), false))?.to_string();
    let port = uri.port_u16().unwrap_or(if uri.scheme_str() == Some("wss") { 443 } else { 80 });
    // `localhost` may resolve to an address the server does not listen on: try each in turn
    let addresses: Vec<_> = (host.as_str(), port).to_socket_addrs().map_err(|e| (e.to_string(), false))?.collect();
    let mut failure = "Could not find that server.".to_string();
    let mut connected = None;
    for address in addresses {
        match TcpStream::connect_timeout(&address, Duration::from_secs(10)) {
            Ok(stream) => {
                connected = Some(stream);
                break;
            }
            Err(e) => failure = e.to_string(),
        }
    }
    let stream = connected.ok_or((failure, false))?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));
    match tungstenite::client_tls_with_config(request, stream, None, None) {
        Ok((socket, _)) => Ok(socket),
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(response))) if matches!(response.status().as_u16(), 401 | 403) => {
            Err((format!("Pim refused this computer's token ({}).", response.status().as_u16()), true))
        }
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(response))) => {
            Err((format!("Pim answered {} instead of opening the connection.", response.status().as_u16()), false))
        }
        Err(e) => Err((e.to_string(), false)),
    }
}

/// Runs one connection to its end.
#[allow(clippy::too_many_arguments)]
pub fn run_connection(
    endpoint: &Endpoint,
    build_hello: &dyn Fn() -> Value,
    toolbox: Arc<Toolbox>,
    journal: Arc<ReceiptJournal>,
    log: Log,
    triggers: Option<Arc<TriggersRuntime>>,
    shutdown: &crate::control::CancelToken,
    events: &dyn Events,
) -> Ended {
    let mut socket = match connect(endpoint) {
        Ok(socket) => socket,
        Err((message, unauthorized)) => return Ended::Failed { message, unauthorized, opened: false },
    };
    set_read_timeout(&mut socket, Some(POLL));
    let (tx, rx): (Sender<Outbound>, Receiver<Outbound>) = mpsc::channel();
    let link = Link::new(toolbox.clone(), journal, log.clone(), tx.clone(), triggers.clone());
    if socket.send(Message::text(build_hello().to_string())).is_err() {
        return Ended::Failed { message: "The connection broke as it opened.".into(), unauthorized: false, opened: true };
    }
    if let Some(triggers) = &triggers {
        let out = Mutex::new(tx.clone());
        triggers.attach(Arc::new(move |text| drop(out.lock().unwrap().send(Outbound::Text(text)))));
    }
    events.opened(tx.clone(), link.clone());
    let mut last_inbound = Instant::now();
    let mut last_ping = Instant::now();
    let mut last_tick = Instant::now();
    let mut last_slow_tick = Instant::now();
    let ended = 'run: loop {
        if shutdown.is_cancelled() {
            let _ = socket.close(Some(CloseFrame { code: CloseCode::Normal, reason: "Outpost stopped".into() }));
            let _ = socket.flush();
            break Ended::Shutdown;
        }
        while let Ok(outbound) = rx.try_recv() {
            let sent = match outbound {
                Outbound::Text(text) => socket.send(Message::text(text)),
                Outbound::Close(code, reason) => socket.close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.into() })),
            };
            if let Err(e) = sent {
                break 'run Ended::Closed { code: None, reason: e.to_string(), opened: true };
            }
        }
        if last_ping.elapsed() >= endpoint.ping_every {
            last_ping = Instant::now();
            if socket.send(Message::text("ping")).is_err() {
                break Ended::Closed { code: None, reason: "The connection broke.".into(), opened: true };
            }
        }
        if last_tick.elapsed() >= Duration::from_millis(250) {
            last_tick = Instant::now();
            if let Some(triggers) = &triggers {
                triggers.tick();
            }
        }
        if last_slow_tick.elapsed() >= Duration::from_secs(1) {
            last_slow_tick = Instant::now();
            toolbox.browser.tick();
        }
        if last_inbound.elapsed() > QUIET_LIMIT {
            break Ended::Closed { code: None, reason: "Pim stopped answering.".into(), opened: true };
        }
        match socket.read() {
            Ok(Message::Text(text)) => {
                last_inbound = Instant::now();
                if text.as_str() != "pong" {
                    link.receive(text.as_str());
                }
            }
            Ok(Message::Close(frame)) => {
                break Ended::Closed {
                    code: frame.as_ref().map(|f| u16::from(f.code)),
                    reason: frame.map(|f| f.reason.to_string()).unwrap_or_default(),
                    opened: true,
                };
            }
            Ok(_) => last_inbound = Instant::now(),
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(tungstenite::Error::ConnectionClosed) | Err(tungstenite::Error::AlreadyClosed) => {
                break Ended::Closed { code: None, reason: "The connection closed.".into(), opened: true };
            }
            Err(e) => break Ended::Closed { code: None, reason: e.to_string(), opened: true },
        }
    };
    link.close();
    events.closed();
    ended
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_wait_doubles_to_a_minute_and_starts_over_after_a_connection() {
        let mut backoff = Backoff::standard();
        let waits: Vec<u64> = (0..9).map(|_| backoff.wait().as_secs()).collect();
        assert_eq!(waits, [1, 2, 4, 8, 16, 32, 60, 60, 60]);
        backoff.reset();
        assert_eq!(backoff.wait(), Duration::from_secs(1));
        let mut small = Backoff::new(Duration::from_millis(10), Duration::from_millis(25));
        assert_eq!((small.wait(), small.wait(), small.wait()), (Duration::from_millis(10), Duration::from_millis(20), Duration::from_millis(25)));
    }
}
