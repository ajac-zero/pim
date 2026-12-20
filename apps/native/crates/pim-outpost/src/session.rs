//! The connection to the space: an outbound WebSocket to `<server>/api/computer/connect`, authenticated with the device's `pimc_` token, that
//! says `hello`, answers calls, keeps itself alive with `ping`, and comes back after a loss with a growing wait. It never answers on a connection
//! other than the one a call came in on: each connection is a new session of the engine, and what the last one was doing ended with it.

use std::io::ErrorKind;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::TryRecvError;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use tungstenite::client::IntoClientRequest;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

use crate::credentials::DeviceCredentials;
use crate::engine::Engine;
use crate::events::{ConnectionState, Event};
use crate::journal::LogLevel;
use crate::now_ms;
use crate::protocol::{CLOSE_OUTDATED, CLOSE_REPLACED};

type Ws = WebSocket<MaybeTlsStream<TcpStream>>;

#[derive(Debug, Clone)]
pub struct SessionConfig {
    pub backoff_min: Duration,
    pub backoff_max: Duration,
    pub ping_interval: Duration,
    /// How long one read waits before the connection looks at what it should send.
    pub poll: Duration,
    pub connect_timeout: Duration,
}

impl Default for SessionConfig {
    fn default() -> SessionConfig {
        SessionConfig {
            backoff_min: Duration::from_secs(1),
            backoff_max: Duration::from_secs(60),
            ping_interval: Duration::from_secs(30),
            poll: Duration::from_millis(25),
            connect_timeout: Duration::from_secs(10),
        }
    }
}

/// The wait before the next try: it doubles from `min` to `max` and starts over after a connection that opened.
pub fn next_wait(current: Duration, max: Duration) -> Duration {
    (current * 2).min(max)
}

/// Why a connection ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ended {
    /// The person stopped this Outpost.
    Stopped,
    Closed {
        code: u16,
        reason: String,
    },
    Lost(String),
}

pub struct Session {
    stop: Arc<AtomicBool>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl Session {
    /// Starts connecting, and keeps connecting, until `stop`, or until another computer takes this credential.
    pub fn start(engine: Arc<Engine>, credentials: DeviceCredentials, config: SessionConfig) -> Session {
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let thread = std::thread::spawn(move || run(engine, credentials, config, flag));
        Session { stop, thread: Mutex::new(Some(thread)) }
    }

    /// Closes the connection cleanly (a close frame, code 1000) and ends the loop.
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.lock().unwrap().take() {
            let _ = thread.join();
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop();
    }
}

fn sleep_unless_stopped(stop: &AtomicBool, total: Duration) {
    let end = Instant::now() + total;
    while !stop.load(Ordering::SeqCst) && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(20).min(end.saturating_duration_since(Instant::now())));
    }
}

fn run(engine: Arc<Engine>, credentials: DeviceCredentials, config: SessionConfig, stop: Arc<AtomicBool>) {
    let publish = |state: ConnectionState| engine.events.publish(Event::Connection(state));
    let mut wait = config.backoff_min;
    let mut session = 0u64;
    while !stop.load(Ordering::SeqCst) {
        publish(ConnectionState::Connecting);
        let socket = match connect(&credentials, &config) {
            Ok(socket) => socket,
            Err(failure) => {
                let state = match failure {
                    ConnectFailure::Refused(status) => ConnectionState::Refused { status },
                    ConnectFailure::Failed(reason) => ConnectionState::Disconnected { reason, retry_in_ms: wait.as_millis() as u64 },
                };
                engine.log(LogLevel::Warn, &format!("Couldn't connect; trying again in {} s.", wait.as_secs_f32().ceil()));
                publish(state);
                sleep_unless_stopped(&stop, wait);
                wait = next_wait(wait, config.backoff_max);
                continue;
            }
        };
        session += 1;
        wait = config.backoff_min;
        publish(ConnectionState::Connected { since_ms: now_ms(), session });
        engine.log(LogLevel::Info, &format!("Connected to {}.", credentials.server));
        let ended = connection(&engine, socket, &config, &stop);
        match ended {
            Ended::Stopped => break,
            Ended::Closed { code: CLOSE_REPLACED, .. } => {
                engine.log(LogLevel::Warn, "Another computer connected with this credential, so this one stops.");
                engine.shutdown();
                publish(ConnectionState::Replaced);
                return;
            }
            Ended::Closed { code, reason } => {
                if code == CLOSE_OUTDATED {
                    engine.log(LogLevel::Warn, "Your Pim speaks a newer protocol than this app; it keeps working as an older computer does.");
                }
                publish(ConnectionState::Disconnected {
                    reason: if reason.is_empty() { format!("closed ({code})") } else { reason },
                    retry_in_ms: wait.as_millis() as u64,
                });
            }
            Ended::Lost(reason) => publish(ConnectionState::Disconnected { reason, retry_in_ms: wait.as_millis() as u64 }),
        }
        engine.log(LogLevel::Warn, &format!("Disconnected; trying again in {} s.", wait.as_secs_f32().ceil()));
        sleep_unless_stopped(&stop, wait);
        wait = next_wait(wait, config.backoff_max);
    }
    publish(ConnectionState::Stopped);
}

enum ConnectFailure {
    /// The credential was refused before the connection opened (401 or 403).
    Refused(u16),
    Failed(String),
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

/// Opens the socket with the device token, over TLS for `wss`. The token goes in a header, never in the address.
fn connect(credentials: &DeviceCredentials, config: &SessionConfig) -> Result<Ws, ConnectFailure> {
    let url = credentials.connect_url().map_err(|e| ConnectFailure::Failed(e.to_string()))?;
    let mut request = url.as_str().into_client_request().map_err(|e| ConnectFailure::Failed(e.to_string()))?;
    request.headers_mut().insert(
        "authorization",
        format!("Bearer {}", credentials.token).parse().map_err(|_| ConnectFailure::Failed("The token has characters a header cannot hold.".into()))?,
    );
    let uri = request.uri().clone();
    let host = uri.host().ok_or_else(|| ConnectFailure::Failed("The address has no host.".into()))?.to_string();
    let port = uri.port_u16().unwrap_or(if uri.scheme_str() == Some("wss") { 443 } else { 80 });
    // `localhost` may resolve to an address the server does not listen on: each is tried in turn.
    let addresses: Vec<_> = (host.as_str(), port).to_socket_addrs().map_err(|e| ConnectFailure::Failed(e.to_string()))?.collect();
    let mut failure = String::from("Could not find that server.");
    let mut stream = None;
    for address in addresses {
        match TcpStream::connect_timeout(&address, config.connect_timeout) {
            Ok(s) => {
                stream = Some(s);
                break;
            }
            Err(e) => failure = e.to_string(),
        }
    }
    let stream = stream.ok_or(ConnectFailure::Failed(failure))?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(config.connect_timeout));
    let _ = stream.set_write_timeout(Some(config.connect_timeout));
    match tungstenite::client_tls_with_config(request, stream, None, None) {
        Ok((mut socket, _)) => {
            set_read_timeout(&mut socket, Some(config.poll));
            Ok(socket)
        }
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(response))) if matches!(response.status().as_u16(), 401 | 403) => {
            Err(ConnectFailure::Refused(response.status().as_u16()))
        }
        Err(e) => Err(ConnectFailure::Failed(e.to_string())),
    }
}

/// One open connection, until it ends. Says hello, hands each message to the link, sends what the link and the engine have to say, and pings.
fn connection(engine: &Arc<Engine>, mut socket: Ws, config: &SessionConfig, stop: &AtomicBool) -> Ended {
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let link = engine.open_link(tx);
    let ended = (|| {
        if let Err(e) = socket.send(Message::text(engine.hello())) {
            return Ended::Lost(e.to_string());
        }
        // The space answers "ping" without waking; it keeps the connection through proxies and NATs.
        let mut next_ping = Instant::now() + config.ping_interval;
        loop {
            if stop.load(Ordering::SeqCst) {
                let _ = socket.close(Some(tungstenite::protocol::CloseFrame { code: 1000u16.into(), reason: "shutdown".into() }));
                let _ = socket.flush();
                return Ended::Stopped;
            }
            loop {
                match rx.try_recv() {
                    Ok(text) => {
                        if let Err(e) = socket.send(Message::text(text)) {
                            return Ended::Lost(e.to_string());
                        }
                    }
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => break,
                }
            }
            if Instant::now() >= next_ping {
                if let Err(e) = socket.send(Message::text("ping")) {
                    return Ended::Lost(e.to_string());
                }
                next_ping = Instant::now() + config.ping_interval;
            }
            match socket.read() {
                Ok(Message::Text(text)) => {
                    if text.as_str() != "pong" {
                        link.receive(text.as_str());
                    }
                }
                Ok(Message::Close(frame)) => {
                    let (code, reason) = frame.map(|f| (u16::from(f.code), f.reason.to_string())).unwrap_or((1005, String::new()));
                    return Ended::Closed { code, reason };
                }
                Ok(_) => {}
                Err(tungstenite::Error::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => return Ended::Closed { code: 1006, reason: String::new() },
                Err(e) => return Ended::Lost(e.to_string()),
            }
        }
    })();
    // What this connection started ends with it, and it never answers again.
    link.close();
    ended
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_wait_doubles_to_its_ceiling() {
        let max = Duration::from_secs(60);
        let mut wait = Duration::from_secs(1);
        let mut seen = vec![];
        for _ in 0..9 {
            seen.push(wait.as_secs());
            wait = next_wait(wait, max);
        }
        assert_eq!(seen, [1, 2, 4, 8, 16, 32, 60, 60, 60]);
    }
}
