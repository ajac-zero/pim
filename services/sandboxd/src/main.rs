//! sandboxd entry point: binds the configured address and serves until SIGINT/SIGTERM.
//!
//! Configuration comes from the environment (`PIM_SANDBOXD_BIND` or `PORT`,
//! `PIM_SANDBOXD_SECRET`, `PIM_SANDBOXD_MAX_HEAP_BYTES`, `PIM_SANDBOXD_SLICE_MS`,
//! `PIM_SANDBOXD_TIMEOUT_MS`, `PIM_SANDBOXD_MAX_OUTPUT_BYTES`,
//! `PIM_SANDBOXD_MAX_SOURCE_BYTES`, `PIM_SANDBOXD_MAX_CONCURRENT_EXECUTIONS`,
//! `PIM_SANDBOXD_MAX_SESSIONS`, `PIM_SANDBOXD_SESSION_IDLE_TTL_SECS`).
//!
//! `--healthcheck` is the liveness probe for container healthchecks: the runtime image
//! (`debian:bookworm-slim`) has no curl or wget, so the binary probes its own
//! `GET /healthz` on loopback and exits 0 only on a 200 answer.

use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

use sandboxd::config::ServerConfig;
use sandboxd::server::{eviction_loop, AppState};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::args().any(|arg| arg == "--healthcheck") {
        std::process::exit(healthcheck());
    }
    let cfg = ServerConfig::from_env();
    let addr: SocketAddr = cfg
        .bind
        .parse()
        .unwrap_or_else(|_| "0.0.0.0:8080".parse().expect("valid fallback bind"));
    let state = AppState::new(cfg);
    eprintln!(
        "sandboxd listening on {addr} (psychoscript rev {}, build {})",
        sandboxd::engine::PSYCHOSCRIPT_REV,
        state.build_hash()
    );
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let eviction_state = state.clone();
    tokio::spawn(eviction_loop(eviction_state));
    axum::serve(listener, state.router())
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

/// Probe `GET /healthz` on loopback at the configured bind's port: 0 when it answers 200, 1 otherwise.
/// The bind may name any local interface (`0.0.0.0:8080` in the image); the probe always uses loopback.
fn healthcheck() -> i32 {
    let cfg = ServerConfig::from_env();
    let port: u16 = cfg
        .bind
        .rsplit(':')
        .next()
        .and_then(|p| p.trim_end_matches(']').parse().ok())
        .unwrap_or(8080);
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_secs(2)) {
        Ok(stream) => stream,
        Err(_) => return 1,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    if stream
        .write_all(b"GET /healthz HTTP/1.0\r\nHost: localhost\r\n\r\n")
        .is_err()
    {
        return 1;
    }
    let mut buf = [0u8; 256];
    match stream.read(&mut buf) {
        Ok(n) if String::from_utf8_lossy(&buf[..n]).contains(" 200 ") => 0,
        _ => 1,
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("failed to install Ctrl-C handler");
    };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to install SIGTERM handler")
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}
