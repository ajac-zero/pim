//! A blocking WebSocket on one thread of its own. tungstenite's socket cannot be shared, so the thread owns it: it sends what other
//! threads queue, reads with a short timeout, and hands what arrives to a callback. The Outpost's connection to Pim and its connection
//! to Chrome's DevTools both run on it.

use std::io::{ErrorKind, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::mpsc::{Receiver, Sender, TryRecvError, channel};
use std::thread::JoinHandle;
use std::time::Duration;

use tungstenite::client::IntoClientRequest;
use tungstenite::protocol::CloseFrame;
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

/// How long the thread waits for the socket before looking at its queue again: the most a queued message waits to be sent.
const POLL: Duration = Duration::from_millis(5);

#[derive(Debug)]
pub enum WsOut {
    Text(String),
    Binary(Vec<u8>),
    Close(u16, String),
}

#[derive(Debug, PartialEq, Eq)]
pub enum WsIn {
    Text(String),
    Binary(Vec<u8>),
    /// The socket is over: the code the peer closed with, or 1006 when it just went away.
    Closed {
        code: u16,
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectError {
    /// The server refused the credential while upgrading (401 or 403).
    Unauthorized(u16),
    /// Another HTTP status refused the upgrade.
    Refused(u16),
    Network(String),
}

impl std::fmt::Display for ConnectError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ConnectError::Unauthorized(status) => write!(f, "Pim refused this computer's token ({status})"),
            ConnectError::Refused(status) => write!(f, "Pim refused the connection ({status})"),
            ConnectError::Network(m) => f.write_str(m),
        }
    }
}

/// A queue into a running socket. Cloning it gives another sender to the same socket.
#[derive(Clone)]
pub struct WsPeer {
    tx: Sender<WsOut>,
}

impl WsPeer {
    /// Queues a text message. False when the socket is already gone.
    pub fn send_text(&self, text: impl Into<String>) -> bool {
        self.tx.send(WsOut::Text(text.into())).is_ok()
    }

    pub fn send_binary(&self, bytes: Vec<u8>) -> bool {
        self.tx.send(WsOut::Binary(bytes)).is_ok()
    }

    pub fn close(&self, code: u16, reason: &str) {
        let _ = self.tx.send(WsOut::Close(code, reason.to_string()));
    }
}

pub type Socket = WebSocket<MaybeTlsStream<TcpStream>>;

fn set_read_timeout(socket: &mut Socket, timeout: Option<Duration>) {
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

/// Opens a WebSocket, over TLS for `wss`, with an optional bearer token in the `Authorization` header.
pub fn connect(url: &str, bearer: Option<&str>, timeout: Duration) -> Result<Socket, ConnectError> {
    let mut request = url.into_client_request().map_err(|e| ConnectError::Network(e.to_string()))?;
    if let Some(token) = bearer {
        request.headers_mut().insert(
            "authorization",
            format!("Bearer {token}").parse().map_err(|_| ConnectError::Network("The token has characters a header cannot hold.".into()))?,
        );
    }
    let uri = request.uri().clone();
    let host = uri.host().ok_or_else(|| ConnectError::Network("The address has no host.".into()))?.to_string();
    let port = uri.port_u16().unwrap_or(if uri.scheme_str() == Some("wss") { 443 } else { 80 });
    // `localhost` may resolve to an address the server does not listen on: try each in turn.
    let addresses: Vec<_> = (host.as_str(), port).to_socket_addrs().map_err(|e| ConnectError::Network(e.to_string()))?.collect();
    let mut failure = ConnectError::Network("Could not find that server.".into());
    let mut stream = None;
    for address in addresses {
        match TcpStream::connect_timeout(&address, timeout) {
            Ok(s) => {
                stream = Some(s);
                break;
            }
            Err(e) => failure = ConnectError::Network(e.to_string()),
        }
    }
    let stream = stream.ok_or(failure)?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    match tungstenite::client_tls_with_config(request, stream, None, None) {
        Ok((socket, _)) => Ok(socket),
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(response))) => {
            let status = response.status().as_u16();
            Err(if matches!(status, 401 | 403) { ConnectError::Unauthorized(status) } else { ConnectError::Refused(status) })
        }
        Err(e) => Err(ConnectError::Network(e.to_string())),
    }
}

/// Runs an open socket on a thread. `on` is called for each message and once, last, with `Closed`. Drop every [`WsPeer`] to close.
pub fn spawn(mut socket: Socket, name: &str, mut on: impl FnMut(WsIn) + Send + 'static) -> (WsPeer, JoinHandle<()>) {
    let (tx, rx) = channel();
    set_read_timeout(&mut socket, Some(POLL));
    let handle = std::thread::Builder::new().name(name.to_string()).spawn(move || run(socket, rx, &mut on)).expect("spawn a websocket thread");
    (WsPeer { tx }, handle)
}

fn run<S: Read + Write>(mut socket: WebSocket<S>, rx: Receiver<WsOut>, on: &mut dyn FnMut(WsIn)) {
    let mut closing = false;
    loop {
        loop {
            match rx.try_recv() {
                Ok(out) if !closing => {
                    let sent = match out {
                        WsOut::Text(text) => socket.send(Message::text(text)),
                        WsOut::Binary(bytes) => socket.send(Message::binary(bytes)),
                        WsOut::Close(code, reason) => {
                            closing = true;
                            socket.close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.into() }))
                        }
                    };
                    if sent.is_err() && !closing {
                        return on(WsIn::Closed { code: 1006, reason: String::new() });
                    }
                }
                Ok(_) => {}
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    // Everyone let go: close politely and finish when the peer answers or the socket drops.
                    if !closing {
                        closing = true;
                        let _ = socket.close(Some(CloseFrame { code: CloseCode::Normal, reason: "".into() }));
                    }
                    break;
                }
            }
        }
        let read = socket.read();
        let _ = socket.flush();
        match read {
            Ok(Message::Text(text)) => on(WsIn::Text(text.as_str().to_string())),
            Ok(Message::Binary(bytes)) => on(WsIn::Binary(bytes.to_vec())),
            Ok(Message::Close(frame)) => {
                let (code, reason) = frame.map(|f| (u16::from(f.code), f.reason.as_str().to_string())).unwrap_or((1005, String::new()));
                return on(WsIn::Closed { code, reason });
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => {
                return on(WsIn::Closed { code: if closing { 1000 } else { 1006 }, reason: String::new() });
            }
            Err(_) => return on(WsIn::Closed { code: 1006, reason: String::new() }),
        }
    }
}
