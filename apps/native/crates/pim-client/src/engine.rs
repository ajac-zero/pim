//! The running client: one background thread that follows the sidebar and the open chat over Live, loads snapshots
//! over HTTP, keeps recent chats in a cache and tells the UI what changed. It owns every socket, timer and request,
//! so the UI thread never waits on the network. All its decisions are made by [`LiveCore`] and the `view` types.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::ErrorKind;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::Value;
use socket2::{SockRef, TcpKeepalive};
use tungstenite::client::IntoClientRequest;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message as WsMessage, WebSocket};

use crate::api::Client;
use crate::error::Error;
use crate::live::*;
use crate::model::{ChatPage, Session, SidebarPage};
use crate::view::*;

/// How many messages the first page of a chat holds, and how many chats the sidebar loads.
const CHAT_PAGE: u32 = 100;
const SIDEBAR_PAGE: u32 = 50;
const SIDEBAR_MAX: usize = 300;
/// How long the thread waits for the socket before looking at its own queue again.
const POLL: Duration = Duration::from_millis(40);

/// How the thread notices a socket that is open but dead, as one is after the computer slept, changed networks or a NAT
/// forgot an idle connection: nothing fails to read, nothing just arrives.
#[derive(Debug, Clone, Copy)]
pub struct Liveness {
    /// Silence after which a ping is sent.
    pub ping_after: Duration,
    /// How long after that ping any frame has to arrive before the socket is given up.
    pub pong_wait: Duration,
    /// The same for the ping of [`Engine::probe`], when the person is waiting.
    pub probe_wait: Duration,
}

impl Default for Liveness {
    fn default() -> Self {
        Liveness { ping_after: Duration::from_secs(25), pong_wait: Duration::from_secs(10), probe_wait: Duration::from_secs(5) }
    }
}

/// What the UI is told.
#[derive(Debug, Clone)]
pub enum Event {
    Status(LiveStatus),
    /// The socket itself opened or closed.
    Connection(bool),
    Sidebar(Arc<SidebarState>),
    /// The sidebar was read again from the start: Done pages read before are gone, and one still on its way is dropped.
    SidebarReloaded,
    /// A page asked for with [`Engine::load_done`] was added to the sidebar, told before this; where the next one
    /// starts, or why it could not be read.
    DonePage {
        token: u64,
        next_after: Result<Option<String>, String>,
    },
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
    Probe,
    Forget(String),
    Hold(Vec<String>),
    Snapshot { topic: String, ask: u64, reason: SnapshotReason, result: Box<Result<Loaded, Error>> },
    SidebarOlder { epoch: u64, page: SidebarPage },
    LoadDone { token: u64, query: String, after: Option<String> },
    DonePage { token: u64, epoch: u64, result: Box<Result<SidebarPage, Error>> },
    Older { chat: String, before: String, result: Box<Result<ChatPage, Error>> },
    Socket(Box<Result<Ws, Error>>),
}

enum Loaded {
    /// The first page, and Pim's word on each open chat that is not on it: whether it is Done, or `None` when it is gone.
    Sidebar {
        page: Box<SidebarPage>,
        said: HashMap<String, Option<bool>>,
    },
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
        Self::start_with(client, events, wake, Liveness::default())
    }

    /// [`Engine::start`] with its own liveness timings.
    pub fn start_with(client: Client, events: Sender<Event>, wake: Arc<dyn Fn() + Send + Sync>, liveness: Liveness) -> Engine {
        let (tx, rx) = mpsc::channel();
        let mut inner = Inner::new(client, events, wake, tx.clone(), rx);
        inner.liveness = liveness;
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

    /// Reads a page of the Done chats into the sidebar's list, and answers with [`Event::DonePage`] naming `token`.
    pub fn load_done(&self, token: u64, query: &str, after: Option<&str>) {
        let _ = self.tx.send(Msg::LoadDone { token, query: query.to_string(), after: after.map(str::to_string) });
    }

    /// The chats open in tabs. A list read again keeps the row of each one that is not on its first page, once Pim has
    /// said it is still there and whether it is Done.
    pub fn hold(&self, chats: Vec<String>) {
        let _ = self.tx.send(Msg::Hold(chats));
    }

    /// Asks the server for something that is not a topic, such as watching a file. Dropped when the socket is not open.
    pub fn say(&self, kind: &str, data: Option<Value>) {
        let _ = self.tx.send(Msg::Say(kind.to_string(), data));
    }

    /// Drops one chat's cached snapshot, as a deleted chat's.
    pub fn forget(&self, chat: &str) {
        let _ = self.tx.send(Msg::Forget(chat.to_string()));
    }

    /// Checks on the connection now: an open socket is pinged and dropped unless something arrives shortly, and a wait
    /// to reconnect is cut short.
    pub fn probe(&self) {
        let _ = self.tx.send(Msg::Probe);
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
    liveness: Liveness,
    /// When the last frame of any kind arrived on the socket.
    last_heard: Instant,
    /// By when something must arrive, once a ping is out.
    ping_deadline: Option<Instant>,
    timers: Vec<(Instant, Timer)>,
    sidebar: SidebarState,
    sidebar_loaded: bool,
    /// Counts the sidebar's snapshots: a page asked for under an older one may hold what has since changed.
    epoch: u64,
    chat: Option<ChatView>,
    /// The chats open in tabs.
    tabs: Vec<String>,
    /// The chats with a page of older messages on its way: one at a time each.
    paging: HashSet<String>,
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
            liveness: Liveness::default(),
            last_heard: Instant::now(),
            ping_deadline: None,
            timers: Vec::new(),
            sidebar: SidebarState::default(),
            sidebar_loaded: false,
            epoch: 0,
            chat: None,
            tabs: Vec::new(),
            paging: HashSet::new(),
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
            // After the read, so an answer already waiting is counted before the deadline is judged.
            self.check_liveness();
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
        // Sends what reading queued (the answer to a server's ping) and what an earlier write could not.
        let flushed = match &read {
            Ok(WsMessage::Close(_)) => {
                let _ = socket.flush();
                Ok(())
            }
            _ => socket.flush(),
        };
        if read.is_ok() {
            self.last_heard = Instant::now();
            self.ping_deadline = None;
        }
        let handled = match read {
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
                self.lose_socket();
                return true;
            }
        };
        if flushed.is_err_and(|e| is_fatal(&e)) {
            self.lose_socket();
        }
        handled
    }

    /// Drops a socket that no longer works, without saying goodbye on it, and lets the core reconnect.
    fn lose_socket(&mut self) {
        if self.socket.take().is_some() {
            let out = self.core.socket_closed(1006);
            self.perform(out);
        }
    }

    /// Writes one frame; `false` when the socket is beyond use. A write that only timed out stays queued.
    fn write(&mut self, message: WsMessage) -> bool {
        match self.socket.as_mut().map(|socket| socket.send(message)) {
            Some(Err(e)) => !is_fatal(&e),
            _ => true,
        }
    }

    /// Pings, expecting to hear something within `wait`; a sooner deadline already set stays.
    fn ping(&mut self, wait: Duration) {
        let deadline = Instant::now() + wait;
        self.ping_deadline = Some(self.ping_deadline.map_or(deadline, |d| d.min(deadline)));
        if !self.write(WsMessage::Ping(Default::default())) {
            self.lose_socket();
        }
    }

    fn check_liveness(&mut self) {
        if self.socket.is_none() {
            return;
        }
        let now = Instant::now();
        match self.ping_deadline {
            Some(deadline) if now >= deadline => self.lose_socket(),
            None if now.duration_since(self.last_heard) >= self.liveness.ping_after => self.ping(self.liveness.pong_wait),
            _ => {}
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
            Msg::Probe => {
                if self.socket.is_some() {
                    self.ping(self.liveness.probe_wait);
                } else {
                    let out = self.core.retry_now();
                    self.perform(out);
                }
            }
            Msg::Forget(id) => {
                self.cache.forget(&id);
                self.deleted.insert(id);
            }
            Msg::Hold(chats) => self.tabs = chats,
            Msg::Stop => {
                let out = self.core.stop();
                self.perform(out);
                self.done = true;
            }
            Msg::Snapshot { topic, ask, reason, result } => self.snapshot_arrived(&topic, ask, reason, *result),
            Msg::SidebarOlder { epoch, page } => {
                if epoch == self.epoch {
                    self.sidebar.merge_older(&page, &self.deleted);
                    self.emit(Event::Sidebar(Arc::new(self.sidebar.clone())));
                }
            }
            Msg::LoadDone { token, query, after } => {
                let (client, tx, epoch) = (self.client.clone(), self.tx.clone(), self.epoch);
                std::thread::spawn(move || {
                    let result = client.done_page(SIDEBAR_PAGE, &query, after.as_deref());
                    let _ = tx.send(Msg::DonePage { token, epoch, result: Box::new(result) });
                });
            }
            Msg::DonePage { token, epoch, result } => match *result {
                Ok(page) => {
                    // One asked for before the list was read again is dropped: the UI, told of the reload, asks afresh.
                    if epoch == self.epoch && self.sidebar_loaded {
                        self.sidebar.merge_rows(&page.sessions, &self.deleted);
                        self.emit(Event::Sidebar(Arc::new(self.sidebar.clone())));
                        self.emit(Event::DonePage { token, next_after: Ok(page.next_after) });
                    }
                }
                Err(e) if e.is_unauthorized() => self.failed(e),
                Err(e) => self.emit(Event::DonePage { token, next_after: Err(e.message()) }),
            },
            Msg::Older { chat, before, result } => self.older_arrived(&chat, &before, *result),
            Msg::Socket(result) => match *result {
                Ok(mut socket) => {
                    set_read_timeout(&mut socket, Some(POLL));
                    self.socket = Some(socket);
                    self.last_heard = Instant::now();
                    self.ping_deadline = None;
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
        let Some(view) = self.chat.as_mut() else { return };
        let Some(before) = view.next_before.clone() else { return };
        if !self.paging.insert(view.id.clone()) {
            return;
        }
        view.earlier = Earlier::Loading;
        let (client, tx, chat) = (self.client.clone(), self.tx.clone(), view.id.clone());
        let view = Arc::new(view.clone());
        self.emit(Event::Chat(view));
        std::thread::spawn(move || {
            let result = client.chat_page(&chat, CHAT_PAGE, Some(&before));
            let _ = tx.send(Msg::Older { chat, before, result: Box::new(result) });
        });
    }

    fn older_arrived(&mut self, chat: &str, before: &str, result: Result<ChatPage, Error>) {
        self.paging.remove(chat);
        let result = match result {
            Err(e) if e.is_unauthorized() => return self.failed(e),
            result => result,
        };
        // An answer for a chat no longer open is dropped, and so is one for a place the view has since moved from.
        let Some(view) = self.chat.as_mut().filter(|c| c.id == chat && c.earlier == Earlier::Loading) else {
            // Not on screen to say so, but a failure all the same: opening the chat again must not ask by itself.
            if result.is_err()
                && let Some(cached) = self.cache.get(chat).filter(|c| c.next_before.as_deref() == Some(before)).cloned()
            {
                self.cache.put(chat, CachedChat { earlier: Earlier::Failed, ..cached });
            }
            return;
        };
        if view.next_before.as_deref() != Some(before) {
            view.earlier = Earlier::Idle;
        } else {
            match result {
                Ok(page) => view.prepend(&page),
                Err(_) => view.earlier = Earlier::Failed,
            }
        }
        self.cache.put(chat, view.to_cache());
        let view = Arc::new(view.clone());
        self.emit(Event::Chat(view));
    }

    fn perform(&mut self, outputs: Vec<Output>) {
        // A send that fails is acted on after the rest of this batch, which was decided while the socket was up.
        let mut lost = false;
        for output in outputs {
            match output {
                Output::OpenSocket => self.open_socket(),
                Output::CloseSocket => {
                    if let Some(mut socket) = self.socket.take() {
                        let _ = socket.close(None);
                    }
                }
                Output::Send(text) => {
                    if !self.write(WsMessage::text(text)) {
                        self.socket = None;
                        lost = true;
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
        if lost {
            let out = self.core.socket_closed(1006);
            self.perform(out);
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
                earlier: cached.earlier,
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
                None => client.sidebar_page(SIDEBAR_PAGE, None).map(|page| Loaded::Sidebar { page: Box::new(page), said: HashMap::new() }),
            };
            let _ = tx.send(Msg::Snapshot { topic, ask, reason, result: Box::new(result) });
        });
    }

    fn snapshot_arrived(&mut self, topic: &str, ask: u64, reason: SnapshotReason, result: Result<Loaded, Error>) {
        let outcome = match result {
            Ok(Loaded::Sidebar { page, mut said }) => {
                // A chat open in a tab, or followed, from far back in the list is not on the first page. What was known of
                // it may have changed while nothing was heard, so Pim is asked before the new list replaces the old.
                let open: BTreeSet<&str> = self.tabs.iter().map(String::as_str).chain(self.chat.as_ref().map(|c| c.id.as_str())).collect();
                let held: Vec<Session> =
                    open.into_iter().filter(|id| page.sessions.iter().all(|r| r.chat_id != *id)).filter_map(|id| self.sidebar.session(id)).cloned().collect();
                let unasked: Vec<String> = held.iter().filter(|s| !said.contains_key(&s.id)).map(|s| s.id.clone()).collect();
                if !unasked.is_empty() {
                    let (client, tx, topic) = (self.client.clone(), self.tx.clone(), topic.to_string());
                    std::thread::spawn(move || {
                        let asked = unasked.into_iter().try_for_each(|id| -> Result<(), Error> {
                            said.insert(id.clone(), client.chat_done(&id)?);
                            Ok(())
                        });
                        // A failure other than a refused token retries the whole snapshot.
                        let result =
                            asked.map(|()| Loaded::Sidebar { page, said }).map_err(|e| if e.is_unauthorized() { e } else { Error::Network(e.message()) });
                        let _ = tx.send(Msg::Snapshot { topic, ask, reason, result: Box::new(result) });
                    });
                    return;
                }
                self.sidebar = SidebarState::from_page(&page);
                self.sidebar_loaded = true;
                self.epoch += 1;
                self.deleted.clear();
                for mut row in held {
                    match said.get(&row.id).copied().flatten() {
                        Some(done) => {
                            (row.done, row.busy, row.unread, row.kept) = (done, false, false, true);
                            self.sidebar.sessions.push(row);
                        }
                        None => {
                            self.cache.forget(&row.id);
                            self.deleted.insert(row.id);
                        }
                    }
                }
                self.sidebar.sessions.sort_by_key(|s| std::cmp::Reverse(s.updated_at));
                self.load_sidebar_rest(page.next_after.clone());
                if let Some(chat) = self.chat.as_mut() {
                    chat.busy = self.sidebar.session(&chat.id).is_some_and(|s| s.busy);
                }
                self.emit(Event::Sidebar(Arc::new(self.sidebar.clone())));
                self.emit(Event::SidebarReloaded);
                SnapshotResult::Loaded { live_cursor: page.live_cursor }
            }
            Ok(Loaded::Chat(page)) => {
                let id = topic.strip_prefix("chat:").unwrap_or_default();
                // Another chat was opened while this one loaded: it is not on screen.
                if self.chat.as_ref().is_some_and(|c| c.id == id) {
                    let busy = self.sidebar.session(id).is_some_and(|s| s.busy);
                    let mut view = ChatView::from_page(id, &page, busy);
                    if let Some(held) = &self.chat {
                        view.keep_older(held);
                    }
                    self.install_chat(view);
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

    /// Reads the pages behind the first. Following from the first page's cursor replays everything after it, so they can
    /// only be merged into what is on screen, never move where the subscription starts.
    fn load_sidebar_rest(&self, mut after: Option<String>) {
        let (client, tx, epoch) = (self.client.clone(), self.tx.clone(), self.epoch);
        std::thread::spawn(move || {
            let mut count = SIDEBAR_PAGE as usize;
            while let Some(cursor) = after.take().filter(|_| count < SIDEBAR_MAX) {
                match client.sidebar_page(SIDEBAR_PAGE, Some(&cursor)) {
                    Ok(page) => {
                        count += page.sessions.len();
                        after = page.next_after.clone();
                        if tx.send(Msg::SidebarOlder { epoch, page }).is_err() {
                            return;
                        }
                    }
                    Err(_) => return,
                }
            }
        });
    }

    fn install_chat(&mut self, mut view: ChatView) {
        // Left and opened again while a page was still on its way.
        if self.paging.contains(&view.id) {
            view.earlier = Earlier::Loading;
        }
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

/// Whether a write failed for good. A timeout leaves the frame queued for the next flush.
fn is_fatal(error: &tungstenite::Error) -> bool {
    !matches!(error, tungstenite::Error::Io(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted))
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
    let keepalive = TcpKeepalive::new().with_time(Duration::from_secs(30)).with_interval(Duration::from_secs(10));
    let _ = SockRef::from(&stream).set_tcp_keepalive(&keepalive);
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

#[cfg(test)]
mod tests {
    use std::net::{Shutdown, TcpListener};

    use super::*;
    use crate::config::{Credentials, ServerUrl};

    #[test]
    fn a_send_that_fails_drops_the_socket_and_schedules_a_reconnect() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || tungstenite::accept(listener.accept().unwrap().0).unwrap());
        let client = Client::new(Credentials::new(ServerUrl::parse(&format!("http://127.0.0.1:{port}")).unwrap(), "t"));
        let (events, seen) = mpsc::channel();
        let (tx, rx) = mpsc::channel();
        let mut inner = Inner::new(client.clone(), events, Arc::new(|| {}), tx, rx);
        // Follow by hand, so that only the socket is involved: no snapshot is loaded.
        inner.core.follow(&["sidebar"]);
        inner.handle(Msg::Socket(Box::new(connect(&client))));
        assert!(inner.core.connected());
        let _server = server.join().unwrap();

        let MaybeTlsStream::Plain(stream) = inner.socket.as_ref().unwrap().get_ref() else { panic!("a plain socket") };
        stream.shutdown(Shutdown::Write).unwrap();
        inner.handle(Msg::Say("watch_file".into(), None));

        assert!(inner.socket.is_none());
        assert!(!inner.core.connected());
        assert!(inner.timers.iter().any(|(_, t)| matches!(t, Timer::Reconnect(_))));
        assert!(seen.try_iter().any(|e| matches!(e, Event::Connection(false))));
    }
}
