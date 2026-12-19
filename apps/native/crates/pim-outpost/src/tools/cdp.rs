//! A Chrome DevTools Protocol client: JSON messages over a WebSocket, a command with an `id` that is answered by a
//! message with the same `id`, and events that carry a `method`. Nothing here knows about Pim: `browser.rs` uses it to
//! start and probe Chrome, and a test drives it against a mock DevTools socket.

use std::collections::HashMap;
use std::io::ErrorKind;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tungstenite::{Message, WebSocket};

/// One message read from the browser.
#[derive(Debug, Clone, PartialEq)]
pub enum Incoming {
    Response { id: u64, session: Option<String>, result: Result<Value, CdpError> },
    Event { method: String, params: Value, session: Option<String> },
}

#[derive(Debug, Clone, PartialEq)]
pub struct CdpError {
    pub code: i64,
    pub message: String,
}

impl std::fmt::Display for CdpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({})", self.message, self.code)
    }
}

/// The text of a command: `{"id":…,"method":…,"params":…,"sessionId":…}`.
pub fn encode_command(id: u64, method: &str, params: &Value, session: Option<&str>) -> String {
    let mut object = serde_json::Map::new();
    object.insert("id".into(), json!(id));
    object.insert("method".into(), json!(method));
    if !params.is_null() {
        object.insert("params".into(), params.clone());
    }
    if let Some(session) = session {
        object.insert("sessionId".into(), json!(session));
    }
    Value::Object(object).to_string()
}

/// Reads one message; `None` for text that is not a DevTools message.
pub fn parse_message(text: &str) -> Option<Incoming> {
    let value: Value = serde_json::from_str(text).ok()?;
    let session = value.get("sessionId").and_then(Value::as_str).map(str::to_string);
    if let Some(id) = value.get("id").and_then(Value::as_u64) {
        let result = match value.get("error") {
            Some(error) => Err(CdpError {
                code: error.get("code").and_then(Value::as_i64).unwrap_or(-1),
                message: error.get("message").and_then(Value::as_str).unwrap_or("The browser said no").to_string(),
            }),
            None => Ok(value.get("result").cloned().unwrap_or(Value::Null)),
        };
        return Some(Incoming::Response { id, session, result });
    }
    let method = value.get("method").and_then(Value::as_str)?.to_string();
    Some(Incoming::Event { method, params: value.get("params").cloned().unwrap_or(Value::Null), session })
}

/// `GET http://host:port/path` and its JSON body, over a plain socket: Chrome's `/json/version` answers on loopback.
/// The body is read by its `Content-Length` (Chrome does not always close the connection after it).
pub fn http_get_json(host: &str, port: u16, path: &str, timeout: Duration) -> Result<Value, String> {
    use std::io::{Read, Write};
    let address = (host, port).to_socket_addrs().map_err(|e| e.to_string())?.next().ok_or("no address")?;
    let mut stream = TcpStream::connect_timeout(&address, timeout).map_err(|e| e.to_string())?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    stream.write_all(format!("GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n").as_bytes()).map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    let mut buffer = [0u8; 4096];
    let deadline = Instant::now() + timeout;
    let split = loop {
        if let Some(at) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&raw[..at]).to_string();
            let body_start = at + 4;
            let length = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").and_then(|v| v.trim().parse::<usize>().ok()));
            let chunked = head.to_ascii_lowercase().contains("transfer-encoding: chunked");
            let have = raw.len() - body_start;
            let complete = match length {
                Some(n) => have >= n,
                None if chunked => raw.ends_with(b"0\r\n\r\n"),
                None => false,
            };
            if complete {
                break (head, body_start, length);
            }
        }
        if Instant::now() > deadline {
            return Err("the browser did not answer in time".into());
        }
        match stream.read(&mut buffer) {
            Ok(0) => {
                // the server closed: what came is all there is
                let at = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or("no response")?;
                break (String::from_utf8_lossy(&raw[..at]).to_string(), at + 4, None);
            }
            Ok(n) => raw.extend_from_slice(&buffer[..n]),
            Err(e) => return Err(e.to_string()),
        }
    };
    let (head, body_start, length) = split;
    if !head.starts_with("HTTP/1.1 200") && !head.starts_with("HTTP/1.0 200") {
        return Err(head.lines().next().unwrap_or("bad response").to_string());
    }
    let body = String::from_utf8_lossy(&raw[body_start..body_start + length.unwrap_or(raw.len() - body_start).min(raw.len() - body_start)]).to_string();
    let body = if head.to_ascii_lowercase().contains("transfer-encoding: chunked") { dechunk(&body) } else { body };
    serde_json::from_str(body.trim()).map_err(|e| e.to_string())
}

fn dechunk(body: &str) -> String {
    let mut out = String::new();
    let mut rest = body;
    while let Some((size, after)) = rest.split_once("\r\n") {
        let Ok(n) = usize::from_str_radix(size.trim(), 16) else { break };
        if n == 0 || after.len() < n {
            break;
        }
        out.push_str(&after[..n]);
        rest = after[n..].trim_start_matches("\r\n");
    }
    out
}

type Pending = Arc<Mutex<HashMap<u64, Sender<Result<Value, CdpError>>>>>;

/// A connection to a browser's DevTools socket. Commands may be sent from any thread; events arrive on a channel.
pub struct CdpClient {
    next: Mutex<u64>,
    pending: Pending,
    outbound: Sender<String>,
    events: Mutex<Receiver<(String, Value, Option<String>)>>,
    closed: Arc<Mutex<bool>>,
}

impl CdpClient {
    pub fn connect(url: &str) -> Result<CdpClient, String> {
        let address = url::Url::parse(url).map_err(|e| e.to_string())?;
        let host = address.host_str().ok_or("no host")?.to_string();
        let port = address.port_or_known_default().ok_or("no port")?;
        let stream = TcpStream::connect_timeout(
            &(host.as_str(), port).to_socket_addrs().map_err(|e| e.to_string())?.next().ok_or("no address")?,
            Duration::from_secs(10),
        )
        .map_err(|e| e.to_string())?;
        let _ = stream.set_nodelay(true);
        let (mut socket, _) = tungstenite::client(url, stream).map_err(|e| e.to_string())?;
        let _ = socket.get_mut().set_read_timeout(Some(Duration::from_millis(25)));
        let pending: Pending = Default::default();
        let (outbound, outgoing) = mpsc::channel::<String>();
        let (event_tx, events) = mpsc::channel();
        let closed = Arc::new(Mutex::new(false));
        let (p, c) = (pending.clone(), closed.clone());
        std::thread::spawn(move || {
            pump(&mut socket, outgoing, &p, &event_tx);
            *c.lock().unwrap() = true;
            for (_, sender) in p.lock().unwrap().drain() {
                let _ = sender.send(Err(CdpError { code: -32000, message: "The browser closed the connection".into() }));
            }
        });
        Ok(CdpClient { next: Mutex::new(0), pending, outbound, events: Mutex::new(events), closed })
    }

    pub fn is_closed(&self) -> bool {
        *self.closed.lock().unwrap()
    }

    /// Sends a command (to a page's `session`, or to the browser) and waits for its answer.
    pub fn call(&self, method: &str, params: Value, session: Option<&str>, timeout: Duration) -> Result<Value, CdpError> {
        let id = {
            let mut next = self.next.lock().unwrap();
            *next += 1;
            *next
        };
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if self.outbound.send(encode_command(id, method, &params, session)).is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err(CdpError { code: -32000, message: "The browser closed the connection".into() });
        }
        match rx.recv_timeout(timeout) {
            Ok(result) => result,
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(CdpError { code: -32000, message: format!("{method} timed out") })
            }
        }
    }

    /// Waits for an event named `method` (on `session` when given), up to `timeout`.
    pub fn wait_event(&self, method: &str, session: Option<&str>, timeout: Duration) -> Option<Value> {
        let deadline = Instant::now() + timeout;
        let events = self.events.lock().unwrap();
        loop {
            let left = deadline.checked_duration_since(Instant::now())?;
            match events.recv_timeout(left) {
                Ok((name, params, from)) if name == method && (session.is_none() || from.as_deref() == session) => return Some(params),
                Ok(_) => continue,
                Err(_) => return None,
            }
        }
    }

    pub fn close(&self) {
        let _ = self.outbound.send(String::new());
    }
}

fn pump(socket: &mut WebSocket<TcpStream>, outgoing: Receiver<String>, pending: &Pending, events: &Sender<(String, Value, Option<String>)>) {
    loop {
        loop {
            match outgoing.try_recv() {
                Ok(text) if text.is_empty() => {
                    let _ = socket.close(None);
                    let _ = socket.flush();
                    return;
                }
                Ok(text) => {
                    if socket.send(Message::text(text)).is_err() {
                        return;
                    }
                }
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => return,
            }
        }
        match socket.read() {
            Ok(Message::Text(text)) => match parse_message(text.as_str()) {
                Some(Incoming::Response { id, result, .. }) => {
                    if let Some(sender) = pending.lock().unwrap().remove(&id) {
                        let _ = sender.send(result);
                    }
                }
                Some(Incoming::Event { method, params, session }) => {
                    let _ = events.send((method, params, session));
                }
                None => {}
            },
            Ok(Message::Close(_)) => return,
            Ok(_) => {}
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(_) => return,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::net::TcpListener;

    use super::*;

    #[test]
    fn a_command_is_one_json_object_with_its_id_method_params_and_session() {
        let text = encode_command(7, "Page.navigate", &json!({ "url": "https://a" }), Some("S1"));
        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap(),
            json!({ "id": 7, "method": "Page.navigate", "params": { "url": "https://a" }, "sessionId": "S1" })
        );
        let bare = encode_command(1, "Browser.getVersion", &Value::Null, None);
        assert_eq!(serde_json::from_str::<Value>(&bare).unwrap(), json!({ "id": 1, "method": "Browser.getVersion" }));
    }

    #[test]
    fn answers_and_events_and_errors_are_told_apart() {
        assert_eq!(
            parse_message(r#"{"id":3,"result":{"frameId":"F"},"sessionId":"S"}"#),
            Some(Incoming::Response { id: 3, session: Some("S".into()), result: Ok(json!({ "frameId": "F" })) })
        );
        assert_eq!(
            parse_message(r#"{"id":4,"error":{"code":-32601,"message":"'X.y' wasn't found"}}"#),
            Some(Incoming::Response { id: 4, session: None, result: Err(CdpError { code: -32601, message: "'X.y' wasn't found".into() }) })
        );
        assert_eq!(
            parse_message(r#"{"method":"Page.loadEventFired","params":{"timestamp":1.5},"sessionId":"S"}"#),
            Some(Incoming::Event { method: "Page.loadEventFired".into(), params: json!({ "timestamp": 1.5 }), session: Some("S".into()) })
        );
        assert_eq!(
            parse_message(r#"{"method":"Target.targetCreated"}"#),
            Some(Incoming::Event { method: "Target.targetCreated".into(), params: Value::Null, session: None })
        );
        assert_eq!(parse_message("not json"), None);
        assert_eq!(parse_message(r#"{"neither":1}"#), None);
    }

    #[test]
    fn chunked_bodies_are_read_through_their_size_lines() {
        assert_eq!(dechunk("5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n"), "hello world");
    }

    /// A tiny DevTools socket: answers each command with `{"id":…,"result":{"echo":<method>}}`, and sends an event first
    /// for `Page.enable`.
    fn mock_devtools() -> (String, std::thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/devtools/browser/x", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut socket = tungstenite::accept(stream).unwrap();
            let mut seen = Vec::new();
            while let Ok(Message::Text(text)) = socket.read() {
                seen.push(text.as_str().to_string());
                let command: Value = serde_json::from_str(text.as_str()).unwrap();
                let method = command["method"].as_str().unwrap().to_string();
                if method == "Page.enable" {
                    socket.send(Message::text(json!({ "method": "Page.frameNavigated", "params": { "n": 1 }, "sessionId": "S" }).to_string())).unwrap();
                }
                if method == "Browser.crash" {
                    return seen;
                }
                socket.send(Message::text(json!({ "id": command["id"], "result": { "echo": method } }).to_string())).unwrap();
            }
            seen
        });
        (url, handle)
    }

    #[test]
    fn the_client_matches_answers_to_commands_and_hands_over_events() {
        let (url, server) = mock_devtools();
        let client = CdpClient::connect(&url).unwrap();
        let first = client.call("Browser.getVersion", Value::Null, None, Duration::from_secs(5)).unwrap();
        assert_eq!(first, json!({ "echo": "Browser.getVersion" }));
        let enabled = client.call("Page.enable", json!({}), Some("S"), Duration::from_secs(5)).unwrap();
        assert_eq!(enabled["echo"], "Page.enable");
        assert_eq!(client.wait_event("Page.frameNavigated", Some("S"), Duration::from_secs(5)), Some(json!({ "n": 1 })));
        assert_eq!(client.wait_event("Never.happens", None, Duration::from_millis(50)), None);
        // commands from several threads each get their own answer
        let client = Arc::new(client);
        let threads: Vec<_> = (0..4)
            .map(|n| {
                let client = client.clone();
                std::thread::spawn(move || {
                    client.call(&format!("Test.m{n}"), Value::Null, None, Duration::from_secs(5)).unwrap()["echo"].as_str().unwrap().to_string()
                })
            })
            .collect();
        let mut echoes: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        echoes.sort();
        assert_eq!(echoes, ["Test.m0", "Test.m1", "Test.m2", "Test.m3"]);
        client.close();
        let seen = server.join().unwrap();
        assert!(seen.iter().any(|s| s.contains("\"sessionId\":\"S\"")));
    }

    #[test]
    fn a_dropped_connection_fails_a_waiting_command_at_once() {
        let (url, server) = mock_devtools();
        let client = CdpClient::connect(&url).unwrap();
        let started = Instant::now();
        let error = client.call("Browser.crash", Value::Null, None, Duration::from_secs(30)).unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(10), "waited out the whole timeout");
        assert!(error.message.contains("closed"), "{error}");
        server.join().unwrap();
        std::thread::sleep(Duration::from_millis(100));
        assert!(client.is_closed());
        assert!(client.call("Later", Value::Null, None, Duration::from_secs(1)).is_err());
    }

    #[test]
    fn the_version_endpoint_is_read_from_a_plain_http_answer() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut stream, _) = listener.accept().unwrap();
            let mut buffer = [0u8; 1024];
            let n = stream.read(&mut buffer).unwrap();
            assert!(String::from_utf8_lossy(&buffer[..n]).starts_with("GET /json/version HTTP/1.1"));
            let body = r#"{"Browser":"Chrome/1","webSocketDebuggerUrl":"ws://127.0.0.1:1/devtools/browser/abc"}"#;
            stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).as_bytes()).unwrap();
        });
        let version = http_get_json("127.0.0.1", port, "/json/version", Duration::from_secs(5)).unwrap();
        assert_eq!(version["webSocketDebuggerUrl"], "ws://127.0.0.1:1/devtools/browser/abc");
        server.join().unwrap();
        assert!(http_get_json("127.0.0.1", port, "/json/version", Duration::from_millis(300)).is_err(), "nothing listens any more");
    }
}
