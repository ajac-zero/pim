//! The engine against a real local server: HTTP snapshots over a socket, a real WebSocket speaking the Live frames,
//! reconnecting with the last cursor, and the end of access with close code 4003.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use pim_client::live::LiveStatus;
use pim_client::view::Earlier;
use pim_client::{Client, Credentials, Engine, Event, Liveness, ServerUrl};
use serde_json::{Value, json};
use tungstenite::protocol::CloseFrame;
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::{Message, accept_hdr};

enum ServerCmd {
    Send(Value),
    Close(u16),
    Drop,
    /// Holds the connection open without reading it again, so pings go unanswered: a half-open socket.
    Stall,
}

struct Server {
    port: u16,
    received: Arc<Mutex<Vec<Value>>>,
    current: Arc<Mutex<Option<Sender<ServerCmd>>>>,
    sockets: Arc<AtomicUsize>,
    chat_requests: Arc<AtomicUsize>,
}

const TOKEN: &str = "pim_test_token";

fn start_server() -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server { port, received: Arc::default(), current: Arc::default(), sockets: Arc::default(), chat_requests: Arc::default() };
    let (received, current, sockets, chat_requests) = (server.received.clone(), server.current.clone(), server.sockets.clone(), server.chat_requests.clone());
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (received, current, sockets, chat_requests) = (received.clone(), current.clone(), sockets.clone(), chat_requests.clone());
            std::thread::spawn(move || serve(stream, received, current, sockets, chat_requests));
        }
    });
    server
}

fn serve(
    mut stream: TcpStream,
    received: Arc<Mutex<Vec<Value>>>,
    current: Arc<Mutex<Option<Sender<ServerCmd>>>>,
    sockets: Arc<AtomicUsize>,
    chat_requests: Arc<AtomicUsize>,
) {
    let mut peeked = [0u8; 2048];
    let n = stream.peek(&mut peeked).unwrap_or(0);
    let head = String::from_utf8_lossy(&peeked[..n]).to_lowercase();
    if head.contains("upgrade: websocket") {
        let authorized = |req: &tungstenite::handshake::server::Request, resp| {
            let ok = req.headers().get("authorization").and_then(|v| v.to_str().ok()) == Some(&format!("Bearer {TOKEN}"));
            if ok { Ok(resp) } else { Err(tungstenite::http::Response::builder().status(401).body(None).unwrap()) }
        };
        let Ok(mut ws) = accept_hdr(stream.try_clone().unwrap(), authorized) else { return };
        sockets.fetch_add(1, Ordering::SeqCst);
        let (tx, rx): (Sender<ServerCmd>, Receiver<ServerCmd>) = mpsc::channel();
        *current.lock().unwrap() = Some(tx);
        stream.set_read_timeout(Some(Duration::from_millis(15))).unwrap();
        loop {
            match ws.read() {
                Ok(Message::Text(t)) => received.lock().unwrap().push(serde_json::from_str(t.as_str()).unwrap()),
                Ok(Message::Close(_)) => return,
                Ok(_) => {}
                Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
                Err(_) => return,
            }
            match rx.try_recv() {
                Ok(ServerCmd::Send(v)) => {
                    ws.send(Message::text(v.to_string())).unwrap();
                }
                Ok(ServerCmd::Close(code)) => {
                    let _ = ws.close(Some(CloseFrame { code: CloseCode::from(code), reason: "".into() }));
                    let _ = ws.flush();
                    return;
                }
                Ok(ServerCmd::Drop) => return,
                Ok(ServerCmd::Stall) => loop {
                    std::thread::park();
                },
                Err(_) => {}
            }
        }
    }
    // Plain HTTP: read the request head, answer one JSON body.
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    }
    let text = String::from_utf8_lossy(&buf).to_string();
    let path = text.split_whitespace().nth(1).unwrap_or("").to_string();
    let authorized = text.to_lowercase().contains(&format!("authorization: bearer {TOKEN}").to_lowercase());
    let (status, body) = if !authorized {
        (401, json!({ "error": "unauthorized" }))
    } else if path.starts_with("/api/snapshot/sidebar") {
        (
            200,
            json!({
                "sessions": [
                    { "chatId": "c1", "title": "Plan the trip", "busy": false, "unread": true, "stalled": false, "updatedAt": 2000,
                      "summary": { "agent": { "id": "a1", "name": "Ada" }, "done": false, "tags": [], "createdAt": 1000, "thinkingLevel": "low" } },
                    { "chatId": "c2", "title": null, "busy": false, "unread": false, "stalled": false, "updatedAt": 1000, "summary": { "done": true } }
                ],
                "coding": [{ "threadId": "t1", "title": "Fix login", "harness": "amp", "state": "running", "running": true, "unread": false, "updatedAt": 1500 }],
                "nextAfter": null,
                "liveCursor": "s:1:5"
            }),
        )
    } else if path.starts_with("/api/snapshot/chat/c1") {
        chat_requests.fetch_add(1, Ordering::SeqCst);
        (
            200,
            json!({
                "messages": [
                    { "id": "1", "role": "user", "parts": [{ "type": "text", "text": "hello" }], "timestamp": 1000, "partial": false, "uiState": {} },
                    { "id": "2", "role": "assistant", "parts": [{ "type": "text", "text": "Hi, I am Ada." }], "timestamp": 1100, "partial": false, "uiState": {} }
                ],
                "nextBefore": null, "queue": [], "liveCursor": "c:1:10"
            }),
        )
    } else if path.starts_with("/api/snapshot/chat/c8") || path.starts_with("/api/snapshot/chat/c9") {
        // Longer than a page. The older one fails for c8; for c9 it brings a message but points back at itself.
        chat_requests.fetch_add(1, Ordering::SeqCst);
        let page = |ids: &[&str]| {
            let messages: Vec<Value> =
                ids.iter().map(|id| json!({ "id": id, "role": "user", "parts": [{ "type": "text", "text": "x" }], "timestamp": 1 })).collect();
            json!({ "messages": messages, "nextBefore": "11", "queue": [], "liveCursor": "c:1:10" })
        };
        if !path.contains("before=") {
            (200, page(&["11", "12"]))
        } else if path.contains("/c8") {
            (500, json!({ "error": "boom" }))
        } else {
            (200, page(&["10"]))
        }
    } else {
        (404, json!({ "error": "not_found" }))
    };
    let body = body.to_string();
    let _ = write!(stream, "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
}

fn client(port: u16, token: &str) -> Client {
    Client::new(Credentials::new(ServerUrl::parse(&format!("http://127.0.0.1:{port}")).unwrap(), token))
}

/// What the UI would know after reading every event so far: events arrive in no fixed order between topics, so
/// tests wait on the accumulated state, not on the next event.
struct Probe {
    events: Receiver<Event>,
    sidebar: Option<Arc<pim_client::view::SidebarState>>,
    chat: Option<Arc<pim_client::view::ChatView>>,
    statuses: Vec<LiveStatus>,
    unauthorized: bool,
}

impl Probe {
    fn new(events: Receiver<Event>) -> Probe {
        Probe { events, sidebar: None, chat: None, statuses: vec![], unauthorized: false }
    }

    fn wait(&mut self, what: &str, mut done: impl FnMut(&Probe) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if done(self) {
                return;
            }
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            if let Ok(event) = self.events.recv_timeout(Duration::from_millis(50)) {
                match event {
                    Event::Sidebar(s) => self.sidebar = Some(s),
                    Event::Chat(c) => self.chat = Some(c),
                    Event::Status(s) => self.statuses.push(s),
                    Event::Unauthorized => self.unauthorized = true,
                    _ => {}
                }
            }
        }
    }
}

fn wait_until(what: &str, mut check: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if check() {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    panic!("timed out waiting for {what}");
}

fn send(server: &Server, cmd: ServerCmd) {
    server.current.lock().unwrap().as_ref().expect("a socket is connected").send(cmd).unwrap();
}

fn frame(topic: &str, cursor: &str, kind: &str, data: Value) -> Value {
    json!({ "type": "event", "topic": topic, "cursor": cursor, "kind": kind, "data": data })
}

#[test]
fn follows_streams_reconnects_and_ends_with_4003() {
    let server = start_server();
    let (tx, events) = mpsc::channel();
    let mut probe = Probe::new(events);
    let engine = Engine::start(client(server.port, TOKEN), tx, Arc::new(|| {}));
    engine.follow(Some("c1"), true);

    // The HTTP snapshots arrive first and fill the sidebar and the chat, then each topic is subscribed from its
    // snapshot's cursor and the status turns live.
    probe.wait("the snapshots and live", |p| p.sidebar.is_some() && p.chat.is_some() && p.statuses.last() == Some(&LiveStatus::Live));
    let sidebar = probe.sidebar.clone().unwrap();
    assert_eq!(sidebar.sessions.len(), 2);
    assert_eq!(sidebar.sessions[0].id, "c1");
    assert_eq!(sidebar.sessions[0].agent.as_ref().unwrap().name, "Ada");
    assert!(sidebar.sessions[1].done);
    assert_eq!(sidebar.coding[0].thread_id, "t1");
    let chat = probe.chat.clone().unwrap();
    assert_eq!(chat.messages.len(), 2);
    assert_eq!(chat.live_cursor.as_deref(), Some("c:1:10"));
    wait_until("both subscriptions", || server.received.lock().unwrap().iter().filter(|f| f["type"] == "subscribe").count() == 2);
    let subs: Vec<Value> = server.received.lock().unwrap().iter().filter(|f| f["type"] == "subscribe").cloned().collect();
    assert!(subs.contains(&json!({ "type": "subscribe", "topic": "sidebar", "cursor": "s:1:5" })));
    assert!(subs.contains(&json!({ "type": "subscribe", "topic": "chat:c1", "cursor": "c:1:10" })));

    // An answer streams in: partials replace each other, and the committed message ends it.
    let partial =
        |text: &str| json!({ "message": { "id": "3", "role": "assistant", "parts": [{ "type": "text", "text": text }], "timestamp": 1200 }, "partial": true });
    send(
        &server,
        ServerCmd::Send(frame(
            "sidebar",
            "s:1:6",
            "sidebar.summary",
            json!({ "chatId": "c1", "title": "Plan the trip", "busy": true, "unread": false, "updatedAt": 2100 }),
        )),
    );
    send(&server, ServerCmd::Send(frame("chat:c1", "c:1:11", "message.partial", partial("Sure, let"))));
    probe.wait("a partial", |p| p.chat.as_ref().and_then(|c| c.writing.as_ref()).is_some_and(|w| w.text() == "Sure, let"));
    assert!(probe.chat.as_ref().unwrap().running());
    send(
        &server,
        ServerCmd::Send(json!({ "type": "coalesced_progress", "topic": "chat:c1", "cursor": "c:1:13", "skipped": 1, "data": partial("Sure, let me plan") })),
    );
    probe.wait("the coalesced partial", |p| p.chat.as_ref().and_then(|c| c.writing.as_ref()).is_some_and(|w| w.text() == "Sure, let me plan"));
    let committed = json!({ "message": { "id": "3", "role": "assistant", "parts": [{ "type": "text", "text": "Sure, let me plan it." }], "timestamp": 1300 }, "partial": false });
    send(&server, ServerCmd::Send(frame("chat:c1", "c:1:14", "message", committed)));
    probe.wait("the committed answer", |p| p.chat.as_ref().is_some_and(|c| c.messages.len() == 3 && c.writing.is_none()));
    assert_eq!(probe.chat.as_ref().unwrap().messages[2].text(), "Sure, let me plan it.");
    // The acks follow what was applied.
    wait_until("an ack of the last cursor", || server.received.lock().unwrap().iter().any(|f| f["type"] == "ack" && f["cursor"] == "c:1:14"));

    // The socket drops. It reconnects, resuming each topic from its last cursor; chats are not read again over HTTP.
    let before = server.chat_requests.load(Ordering::SeqCst);
    let mark = probe.statuses.len();
    send(&server, ServerCmd::Drop);
    probe.wait("the status to leave live and come back", |p| {
        let seen = &p.statuses[mark..];
        seen.iter().position(|s| *s == LiveStatus::Syncing).is_some_and(|i| seen[i..].contains(&LiveStatus::Live))
    });
    assert_eq!(server.sockets.load(Ordering::SeqCst), 2);
    wait_until("the resubscriptions", || server.received.lock().unwrap().iter().filter(|f| f["type"] == "subscribe").count() == 4);
    let again: Vec<Value> = server.received.lock().unwrap().iter().filter(|f| f["type"] == "subscribe").skip(2).cloned().collect();
    assert!(again.contains(&json!({ "type": "subscribe", "topic": "sidebar", "cursor": "s:1:6" })), "{again:?}");
    assert!(again.contains(&json!({ "type": "subscribe", "topic": "chat:c1", "cursor": "c:1:14" })), "{again:?}");
    assert_eq!(server.chat_requests.load(Ordering::SeqCst), before, "resuming reads no new snapshot");

    // Access ends: 4003 closes the socket and nothing reconnects.
    send(&server, ServerCmd::Close(4003));
    probe.wait("unauthorized", |p| p.unauthorized);
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(server.sockets.load(Ordering::SeqCst), 2, "no reconnect after 4003");
    engine.stop();
}

#[test]
fn a_refused_token_is_unauthorized_from_the_snapshot() {
    let server = start_server();
    let (tx, events) = mpsc::channel();
    let mut probe = Probe::new(events);
    let engine = Engine::start(client(server.port, "pim_wrong"), tx, Arc::new(|| {}));
    engine.follow(None, true);
    probe.wait("unauthorized", |p| p.unauthorized);
    assert_eq!(server.sockets.load(Ordering::SeqCst), 0, "a refused socket handshake never counts as a session");
}

#[test]
fn switching_chats_keeps_the_socket_and_a_chat_seen_lately_paints_from_the_cache() {
    let server = start_server();
    let (tx, events) = mpsc::channel();
    let mut probe = Probe::new(events);
    let engine = Engine::start(client(server.port, TOKEN), tx, Arc::new(|| {}));
    engine.follow(Some("c1"), true);
    probe.wait("the chat and live", |p| p.chat.is_some() && p.statuses.last() == Some(&LiveStatus::Live));
    assert_eq!(server.chat_requests.load(Ordering::SeqCst), 1);

    // Away to no chat and back: the second open is served from memory, and the socket never dropped.
    engine.follow(None, true);
    wait_until("the unsubscribe", || server.received.lock().unwrap().iter().any(|f| f["type"] == "unsubscribe" && f["topic"] == "chat:c1"));
    probe.chat = None;
    engine.follow(Some("c1"), true);
    probe.wait("the chat again", |p| p.chat.as_ref().is_some_and(|c| c.messages.len() == 2));
    assert_eq!(server.chat_requests.load(Ordering::SeqCst), 1, "no second HTTP read");
    assert_eq!(server.sockets.load(Ordering::SeqCst), 1, "one socket throughout");
    wait_until("resubscribed from the cached cursor", || {
        server.received.lock().unwrap().iter().filter(|f| f["topic"] == "chat:c1" && f["type"] == "subscribe").count() == 2
    });
    engine.stop();
}

#[test]
fn a_page_that_failed_still_waits_to_be_asked_for_after_the_chat_is_read_again() {
    // c8 fails and holds nothing older than the newest page; c9 gets one message further and then nowhere.
    for (id, held) in [("c8", 2), ("c9", 3)] {
        let server = start_server();
        let (tx, events) = mpsc::channel();
        let mut probe = Probe::new(events);
        let engine = Engine::start(client(server.port, TOKEN), tx, Arc::new(|| {}));
        engine.follow(Some(id), true);
        probe.wait("the chat and live", |p| p.chat.is_some() && p.statuses.last() == Some(&LiveStatus::Live));
        engine.load_earlier();
        probe.wait("the failure", |p| p.chat.as_ref().is_some_and(|c| c.earlier == Earlier::Failed));
        let state = |p: &Probe| p.chat.as_ref().map(|c| (c.messages.len(), c.next_before.clone(), c.earlier));
        let failed = Some((held, Some("11".to_string()), Earlier::Failed));
        assert_eq!(state(&probe), failed, "{id}");

        // Live can no longer resume, so the newest page is read again.
        probe.chat = None;
        send(&server, ServerCmd::Send(json!({ "type": "snapshot_required", "topic": format!("chat:{id}"), "reason": "gap" })));
        probe.wait("the chat read again", |p| p.chat.is_some());
        assert_eq!(server.chat_requests.load(Ordering::SeqCst), 3, "{id}");
        assert_eq!(state(&probe), failed, "{id} after the reload");

        // So does opening it again from memory.
        engine.follow(None, true);
        probe.chat = None;
        engine.follow(Some(id), true);
        probe.wait("the chat again", |p| p.chat.is_some());
        assert_eq!(state(&probe), failed, "{id} from the cache");

        // Asking is still what reads it again.
        engine.load_earlier();
        wait_until("the retry", || server.chat_requests.load(Ordering::SeqCst) == 4);
        engine.stop();
    }
}

/// An engine that is live on the sidebar, with these liveness timings.
fn live_with(server: &Server, liveness: Liveness) -> (Engine, Probe) {
    let (tx, events) = mpsc::channel();
    let mut probe = Probe::new(events);
    let engine = Engine::start_with(client(server.port, TOKEN), tx, Arc::new(|| {}), liveness);
    engine.follow(None, true);
    probe.wait("live", |p| p.sidebar.is_some() && p.statuses.last() == Some(&LiveStatus::Live));
    (engine, probe)
}

fn subscribes(server: &Server) -> usize {
    server.received.lock().unwrap().iter().filter(|f| f["type"] == "subscribe").count()
}

const QUIET: Duration = Duration::from_secs(60);

#[test]
fn a_ping_nobody_answers_reconnects_and_resumes() {
    let server = start_server();
    let liveness = Liveness { ping_after: Duration::from_millis(200), pong_wait: Duration::from_millis(300), probe_wait: QUIET };
    let (engine, mut probe) = live_with(&server, liveness);

    // A server that answers pings is silent for several of them and keeps its socket.
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(server.sockets.load(Ordering::SeqCst), 1);

    let mark = probe.statuses.len();
    send(&server, ServerCmd::Stall);
    probe.wait("a new socket that is live", |p| p.statuses[mark..].contains(&LiveStatus::Syncing) && p.statuses.last() == Some(&LiveStatus::Live));
    wait_until("the resubscription", || subscribes(&server) == 2);
    assert_eq!(server.sockets.load(Ordering::SeqCst), 2);
    assert_eq!(server.received.lock().unwrap().last().unwrap()["cursor"], "s:1:5");
    engine.stop();
}

#[test]
fn probing_checks_an_open_socket_at_once() {
    let server = start_server();
    let liveness = Liveness { ping_after: QUIET, pong_wait: QUIET, probe_wait: Duration::from_millis(300) };
    let (engine, mut probe) = live_with(&server, liveness);

    // A healthy socket answers and stays.
    engine.probe();
    std::thread::sleep(Duration::from_millis(700));
    assert_eq!(server.sockets.load(Ordering::SeqCst), 1);

    let mark = probe.statuses.len();
    send(&server, ServerCmd::Stall);
    // Nothing would be noticed for a minute without the probe.
    std::thread::sleep(Duration::from_millis(200));
    engine.probe();
    probe.wait("a new socket that is live", |p| p.statuses[mark..].contains(&LiveStatus::Syncing) && p.statuses.last() == Some(&LiveStatus::Live));
    assert_eq!(server.sockets.load(Ordering::SeqCst), 2);
    engine.stop();
}
