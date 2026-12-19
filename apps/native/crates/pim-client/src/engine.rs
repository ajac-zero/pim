//! The running client: one background thread that follows the sidebar and the open chat over Live, loads snapshots
//! over HTTP, keeps recent chats in a cache and tells the UI what changed. It owns every socket, timer and request,
//! so the UI thread never waits on the network. All its decisions are made by [`LiveCore`] and the `view` types.

use std::collections::HashSet;
use std::io::ErrorKind;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::Value;
use tungstenite::client::IntoClientRequest;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message as WsMessage, WebSocket};

use crate::api::Client;
use crate::error::Error;
use crate::live::*;
use crate::model::{ChatPage, SidebarPage};
use crate::view::*;

/// How many messages the first page of a chat holds, and how many chats the sidebar loads.
const CHAT_PAGE: u32 = 100;
const SIDEBAR_PAGE: u32 = 50;
const SIDEBAR_MAX: usize = 300;
/// How long the thread waits for the socket before looking at its own queue again.
const POLL: Duration = Duration::from_millis(40);

/// What the UI is told.
#[derive(Debug, Clone)]
pub enum Event {
    Status(LiveStatus),
    /// The socket itself opened or closed.
    Connection(bool),
    Sidebar(Arc<SidebarState>),
    /// The open chat changed (loaded, streamed to, or its messages were retried away).
    Chat(Arc<ChatView>),
    /// A notification, an approval, a setting, a file: told once, so a UI that missed it reads what it shows again.
    Notice {
        kind: String,
        data: Value,
    },
    /// The token was refused: the UI shows the sign-in screen.
    Unauthorized,
    /// A load failed; the UI keeps what it showed.
    Error(String),
}

enum Msg {
    Follow { chat: Option<String>, sidebar: bool },
    LoadEarlier,
    Say(String, Option<Value>),
    Stop,
    Forget(String),
    Snapshot { topic: String, ask: u64, reason: SnapshotReason, result: Box<Result<Loaded, Error>> },
    SidebarOlder(SidebarPage),
    Older { chat: String, result: Box<Result<ChatPage, Error>> },
    Socket(Box<Result<Ws, Error>>),
}

enum Loaded {
    Sidebar(Box<SidebarPage>),
    Chat(Box<ChatPage>),
}

type Ws = WebSocket<MaybeTlsStream<TcpStream>>;

enum Timer {
    Reconnect(u64),
    SnapshotRetry { topic: String, ask: u64, reason: SnapshotReason },
}

/// A handle to the engine thread. Dropping it stops the thread.
pub struct Engine {
    tx: Sender<Msg>,
    thread: Option<JoinHandle<()>>,
}

impl Engine {
    /// Starts following. `events` receives what changed; `wake` is called after each event is sent, so a UI that
    /// sleeps between frames can wake and read them.
    pub fn start(client: Client, events: Sender<Event>, wake: Arc<dyn Fn() + Send + Sync>) -> Engine {
        let (tx, rx) = mpsc::channel();
        let inner = Inner::new(client, events, wake, tx.clone(), rx);
        let thread = std::thread::Builder::new().name("pim-live".into()).spawn(move || inner.run()).expect("spawn the live thread");
        Engine { tx, thread: Some(thread) }
    }

    /// Follows the sidebar (when `sidebar`) and this chat, and lets every other topic go. Switching chats keeps the socket.
    pub fn follow(&self, chat: Option<&str>, sidebar: bool) {
        let _ = self.tx.send(Msg::Follow { chat: chat.map(str::to_string), sidebar });
    }

    /// Loads the page of messages before the first one of the open chat.
    pub fn load_earlier(&self) {
        let _ = self.tx.send(Msg::LoadEarlier);
    }

    /// Asks the server for something that is not a topic, such as watching a file. Dropped when the socket is not open.
    pub fn say(&self, kind: &str, data: Option<Value>) {
        let _ = self.tx.send(Msg::Say(kind.to_string(), data));
    }

    /// Drops one chat's cached snapshot, as a deleted chat's.
    pub fn forget(&self, chat: &str) {
        let _ = self.tx.send(Msg::Forget(chat.to_string()));
    }

    /// Stops following and closes the socket.
    pub fn stop(&self) {
        let _ = self.tx.send(Msg::Stop);
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        // The thread ends at its next message; it is not joined, since it may be waiting on a request.
        let _ = self.tx.send(Msg::Stop);
        self.thread.take();
    }
}

struct Inner {
    client: Client,
    events: Sender<Event>,
    wake: Arc<dyn Fn() + Send + Sync>,
    tx: Sender<Msg>,
    rx: Receiver<Msg>,
    core: LiveCore,
    socket: Option<Ws>,
    timers: Vec<(Instant, Timer)>,
    sidebar: SidebarState,
    sidebar_loaded: bool,
    chat: Option<ChatView>,
    cache: ChatCache,
    deleted: HashSet<String>,
    done: bool,
}

impl Inner {
    fn new(client: Client, events: Sender<Event>, wake: Arc<dyn Fn() + Send + Sync>, tx: Sender<Msg>, rx: Receiver<Msg>) -> Inner {
        let seed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(1) as u64;
        let mut state = seed | 1;
        // A small xorshift for backoff jitter: the sequence only has to differ between launches.
        let random = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state >> 11) as f64 / (1u64 << 53) as f64
        };
        Inner {
            client,
            events,
            wake,
            tx,
            rx,
            core: LiveCore::new(random),
            socket: None,
            timers: Vec::new(),
            sidebar: SidebarState::default(),
            sidebar_loaded: false,
            chat: None,
            cache: ChatCache::new(CHAT_CACHE_SIZE),
            deleted: HashSet::new(),
            done: false,
        }
    }

    fn emit(&self, event: Event) {
        if self.events.send(event).is_ok() {
            (self.wake)();
        }
    }

    fn run(mut self) {
        while !self.done {
            self.fire_due_timers();
            // The socket is read with a short timeout, which doubles as the wait for the next message.
            let waited = if self.socket.is_some() { self.read_socket() } else { false };
            let wait = if waited { Duration::ZERO } else { self.next_wait() };
            match self.rx.recv_timeout(wait) {
                Ok(msg) => self.handle(msg),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            while let Ok(msg) = self.rx.try_recv() {
                self.handle(msg);
            }
        }
        if let Some(mut socket) = self.socket.take() {
            let _ = socket.close(None);
        }
    }

    fn next_wait(&self) -> Duration {
        let now = Instant::now();
        let until_timer = self.timers.iter().map(|(at, _)| at.saturating_duration_since(now)).min().unwrap_or(Duration::from_millis(500));
        // With a socket open the read above already waited; without one, wait for a message or the next timer.
        if self.socket.is_some() { Duration::ZERO } else { until_timer.min(Duration::from_millis(500)) }
    }

    fn fire_due_timers(&mut self) {
        let now = Instant::now();
        let (due, later): (Vec<_>, Vec<_>) = std::mem::take(&mut self.timers).into_iter().partition(|(at, _)| *at <= now);
        self.timers = later;
        for (_, timer) in due {
            let out = match timer {
                Timer::Reconnect(id) => self.core.reconnect_due(id),
                Timer::SnapshotRetry { topic, ask, reason } => self.core.snapshot_retry_due(&topic, ask, reason),
            };
            self.perform(out);
        }
    }

    /// Reads at most one frame, waiting up to `POLL`. Returns whether a frame was handled.
    fn read_socket(&mut self) -> bool {
        let Some(socket) = self.socket.as_mut() else { return false };
        let read = socket.read();
        let _ = socket.flush();
        match read {
            Ok(WsMessage::Text(text)) => {
                let out = self.core.socket_frame(text.as_str());
                self.perform(out);
                true
            }
            Ok(WsMessage::Close(frame)) => {
                let code = frame.map(|f| u16::from(f.code)).unwrap_or(1005);
                self.socket = None;
                let out = self.core.socket_closed(code);
                self.perform(out);
                true
            }
            Ok(_) => true,
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => false,
            Err(_) => {
                self.socket = None;
                let out = self.core.socket_closed(1006);
                self.perform(out);
                true
            }
        }
    }

    fn handle(&mut self, msg: Msg) {
        match msg {
            Msg::Follow { chat, sidebar } => {
                let mut topics = Vec::new();
                if sidebar {
                    topics.push("sidebar".to_string());
                }
                if let Some(id) = &chat {
                    topics.push(format!("chat:{id}"));
                }
                if self.chat.as_ref().map(|c| &c.id) != chat.as_ref() {
                    self.chat = chat.as_ref().map(|id| ChatView { id: id.clone(), ..ChatView::default() });
                }
                let names: Vec<&str> = topics.iter().map(String::as_str).collect();
                let out = self.core.follow(&names);
                self.perform(out);
            }
            Msg::LoadEarlier => self.load_earlier(),
            Msg::Say(kind, data) => {
                let (_, out) = self.core.say(&kind, data);
                self.perform(out);
            }
            Msg::Forget(id) => {
                self.cache.forget(&id);
                self.deleted.insert(id);
            }
            Msg::Stop => {
                let out = self.core.stop();
                self.perform(out);
                self.done = true;
            }
            Msg::Snapshot { topic, ask, reason, result } => self.snapshot_arrived(&topic, ask, reason, *result),
            Msg::SidebarOlder(page) => {
                if self.sidebar_loaded {
                    self.sidebar.merge_older(&page, &self.deleted);
                    self.emit(Event::Sidebar(Arc::new(self.sidebar.clone())));
                }
            }
            Msg::Older { chat, result } => match *result {
                Ok(page) => {
                    if let Some(view) = self.chat.as_mut().filter(|c| c.id == chat) {
                        view.prepend(&page);
                        self.cache.put(&chat, view.to_cache());
                        let view = Arc::new(view.clone());
                        self.emit(Event::Chat(view));
                    }
                }
                Err(e) => self.failed(e),
            },
            Msg::Socket(result) => match *result {
                Ok(mut socket) => {
                    set_read_timeout(&mut socket, Some(POLL));
                    self.socket = Some(socket);
                    let out = self.core.socket_opened();
                    // Nobody wants this socket any more (everything was let go while it connected).
                    if !self.core.connected()
                        && let Some(mut socket) = self.socket.take()
                    {
                        let _ = socket.close(None);
                    }
                    self.perform(out);
                }
                Err(e) => {
                    // A handshake refused for a credential is the same as the server closing with 4003.
                    let code = if e.is_unauthorized() { 4003 } else { 1006 };
                    let out = self.core.socket_closed(code);
                    self.perform(out);
                }
            },
        }
    }

    fn failed(&mut self, error: Error) {
        if error.is_unauthorized() {
            let out = self.core.stop();
            self.perform(out);
            self.emit(Event::Unauthorized);
        } else {
            self.emit(Event::Error(error.message()));
        }
    }

    fn load_earlier(&mut self) {
        let Some(view) = self.chat.as_ref() else { return };
        let Some(before) = view.next_before.clone() else { return };
        let (client, tx, chat) = (self.client.clone(), self.tx.clone(), view.id.clone());
        std::thread::spawn(move || {
            let result = client.chat_page(&chat, CHAT_PAGE, Some(&before));
            let _ = tx.send(Msg::Older { chat, result: Box::new(result) });
        });
    }

    fn perform(&mut self, outputs: Vec<Output>) {
        for output in outputs {
            match output {
                Output::OpenSocket => self.open_socket(),
                Output::CloseSocket => {
                    if let Some(mut socket) = self.socket.take() {
                        let _ = socket.close(None);
                    }
                }
                Output::Send(text) => {
                    if let Some(socket) = self.socket.as_mut() {
                        let _ = socket.send(WsMessage::text(text));
                    }
                }
                Output::LoadSnapshot { topic, ask, reason } => self.load_snapshot(topic, ask, reason),
                Output::Update(update) => self.apply_update(&update),
                Output::Notice { kind, data } => {
                    if kind == "progress" {
                        if let Some(chat) = self.chat.as_mut() {
                            chat.apply_progress(&data);
                            let view = Arc::new(chat.clone());
                            self.emit(Event::Chat(view));
                        }
                    } else {
                        self.emit(Event::Notice { kind, data });
                    }
                }
                Output::Status(status) => self.emit(Event::Status(status)),
                Output::Connection(up) => self.emit(Event::Connection(up)),
                Output::Unauthorized => {
                    self.cache.clear();
                    self.chat = None;
                    if let Some(mut socket) = self.socket.take() {
                        let _ = socket.close(None);
                    }
                    self.emit(Event::Unauthorized);
                }
                Output::ScheduleReconnect { id, delay } => self.timers.push((Instant::now() + delay, Timer::Reconnect(id))),
                Output::ScheduleSnapshotRetry { topic, ask, reason, delay } => {
                    self.timers.push((Instant::now() + delay, Timer::SnapshotRetry { topic, ask, reason }))
                }
            }
        }
    }

    fn open_socket(&mut self) {
        let (client, tx) = (self.client.clone(), self.tx.clone());
        std::thread::spawn(move || {
            let _ = tx.send(Msg::Socket(Box::new(connect(&client))));
        });
    }

    fn load_snapshot(&mut self, topic: String, ask: u64, reason: SnapshotReason) {
        // A chat seen lately paints at once from its cached snapshot, and Live replays only what was missed. A reload
        // Live asked for (`Required`) bypasses the cache: its cursor is the one that could not be resumed.
        if let (Some(id), SnapshotReason::Initial) = (topic.strip_prefix("chat:"), reason)
            && let Some(cached) = self.cache.get(id).filter(|c| c.live_cursor.is_some()).cloned()
        {
            let busy = self.sidebar.session(id).is_some_and(|s| s.busy);
            let mut view = ChatView {
                id: id.to_string(),
                messages: cached.messages,
                queue: cached.queue,
                next_before: cached.next_before,
                live_cursor: cached.live_cursor.clone(),
                busy,
                ..ChatView::default()
            };
            view.writing = None;
            self.install_chat(view);
            let out = self.core.snapshot_loaded(&topic, ask, reason, SnapshotResult::Loaded { live_cursor: cached.live_cursor });
            self.perform(out);
            return;
        }
        let (client, tx) = (self.client.clone(), self.tx.clone());
        std::thread::spawn(move || {
            let result = match topic.strip_prefix("chat:") {
                Some(id) => client.chat_page(id, CHAT_PAGE, None).map(|page| Loaded::Chat(Box::new(page))),
                None => client.sidebar_page(SIDEBAR_PAGE, None).map(|page| {
                    // Older pages load behind the first: following from the first page's cursor replays everything
                    // after it, so they can only be merged into what is on screen, never move where the subscription starts.
                    let (client, tx, mut after) = (client.clone(), tx.clone(), page.next_after.clone());
                    std::thread::spawn(move || {
                        let mut count = SIDEBAR_PAGE as usize;
                        while let Some(cursor) = after.take().filter(|_| count < SIDEBAR_MAX) {
                            match client.sidebar_page(SIDEBAR_PAGE, Some(&cursor)) {
                                Ok(next) => {
                                    count += next.sessions.len();
                                    after = next.next_after.clone();
                                    if tx.send(Msg::SidebarOlder(next)).is_err() {
                                        return;
                                    }
                                }
                                Err(_) => return,
                            }
                        }
                    });
                    Loaded::Sidebar(Box::new(page))
                }),
            };
            let _ = tx.send(Msg::Snapshot { topic, ask, reason, result: Box::new(result) });
        });
    }

    fn snapshot_arrived(&mut self, topic: &str, ask: u64, reason: SnapshotReason, result: Result<Loaded, Error>) {
        let outcome = match result {
            Ok(Loaded::Sidebar(page)) => {
                self.sidebar = SidebarState::from_page(&page);
                self.sidebar_loaded = true;
                self.deleted.clear();
                if let Some(chat) = self.chat.as_mut() {
                    chat.busy = self.sidebar.session(&chat.id).is_some_and(|s| s.busy);
                }
                self.emit(Event::Sidebar(Arc::new(self.sidebar.clone())));
                SnapshotResult::Loaded { live_cursor: page.live_cursor }
            }
            Ok(Loaded::Chat(page)) => {
                let id = topic.strip_prefix("chat:").unwrap_or_default();
                // Another chat was opened while this one loaded: it is not on screen.
                if self.chat.as_ref().is_some_and(|c| c.id == id) {
                    let busy = self.sidebar.session(id).is_some_and(|s| s.busy);
                    self.install_chat(ChatView::from_page(id, &page, busy));
                }
                SnapshotResult::Loaded { live_cursor: page.live_cursor }
            }
            Err(Error::Unauthorized { status }) => SnapshotResult::Refused(status),
            Err(Error::Status { status, .. }) => SnapshotResult::Refused(status),
            Err(_) => SnapshotResult::Failed,
        };
        let out = self.core.snapshot_loaded(topic, ask, reason, outcome);
        self.perform(out);
    }

    fn install_chat(&mut self, view: ChatView) {
        self.cache.put(&view.id, view.to_cache());
        self.chat = Some(view.clone());
        self.emit(Event::Chat(Arc::new(view)));
    }

    fn apply_update(&mut self, update: &LiveUpdate) {
        if update.topic == "sidebar" {
            let change = self.sidebar.apply(update);
            for id in &change.deleted {
                self.cache.forget(id);
                self.deleted.insert(id.clone());
            }
            let mut chat_changed = false;
            if let Some(chat) = self.chat.as_mut() {
                for (id, busy) in &change.summaries {
                    if *id == chat.id {
                        chat.set_busy(*busy);
                        chat_changed = true;
                    }
                }
            }
            if change.coding_changed {
                self.emit(Event::Notice { kind: "coding".into(), data: Value::Null });
            }
            self.emit(Event::Sidebar(Arc::new(self.sidebar.clone())));
            if chat_changed && let Some(chat) = self.chat.clone() {
                self.emit(Event::Chat(Arc::new(chat)));
            }
        } else if let Some(id) = update.topic.strip_prefix("chat:") {
            let Some(chat) = self.chat.as_mut().filter(|c| c.id == id) else { return };
            if chat.apply(update) {
                let snapshot = chat.clone();
                self.cache.put(id, snapshot.to_cache());
                self.emit(Event::Chat(Arc::new(snapshot)));
            }
        }
    }
}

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

/// Opens the Live socket with the bearer token, over TLS for `wss`.
fn connect(client: &Client) -> Result<Ws, Error> {
    let credentials = client.credentials();
    let url = credentials.server.live_socket();
    let mut request = url.as_str().into_client_request().map_err(|e| Error::Network(e.to_string()))?;
    request
        .headers_mut()
        .insert("authorization", credentials.bearer().parse().map_err(|_| Error::Config("The token has characters a header cannot hold.".into()))?);
    let uri = request.uri().clone();
    let host = uri.host().ok_or_else(|| Error::Config("no host".into()))?.to_string();
    let port = uri.port_u16().unwrap_or(if uri.scheme_str() == Some("wss") { 443 } else { 80 });
    // `localhost` may resolve to an IPv6 address the server does not listen on: try each in turn.
    let addresses: Vec<_> = (host.as_str(), port).to_socket_addrs().map_err(|e| Error::Network(e.to_string()))?.collect();
    let mut failure = Error::Network("Could not find that server.".into());
    let mut connected = None;
    for address in addresses {
        match TcpStream::connect_timeout(&address, Duration::from_secs(10)) {
            Ok(stream) => {
                connected = Some(stream);
                break;
            }
            Err(e) => failure = Error::Network(e.to_string()),
        }
    }
    let stream = connected.ok_or(failure)?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));
    match tungstenite::client_tls_with_config(request, stream, None, None) {
        Ok((socket, _)) => Ok(socket),
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(response))) if matches!(response.status().as_u16(), 401 | 403) => {
            Err(Error::Unauthorized { status: response.status().as_u16() })
        }
        Err(e) => Err(Error::Network(e.to_string())),
    }
}
