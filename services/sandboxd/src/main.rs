//! sandboxd entry point: binds the configured address and serves until SIGINT/SIGTERM.
//!
//! Configuration comes from the environment (`PIM_SANDBOXD_BIND` or `PORT`,
//! `PIM_SANDBOXD_SECRET`, `PIM_SANDBOXD_MAX_HEAP_BYTES`, `PIM_SANDBOXD_SLICE_MS`,
//! `PIM_SANDBOXD_TIMEOUT_MS`, `PIM_SANDBOXD_MAX_OUTPUT_BYTES`,
//! `PIM_SANDBOXD_MAX_SOURCE_BYTES`, `PIM_SANDBOXD_MAX_CONCURRENT_EXECUTIONS`,
//! `PIM_SANDBOXD_MAX_SESSIONS`, `PIM_SANDBOXD_SESSION_IDLE_TTL_SECS`).

use std::net::SocketAddr;

use sandboxd::config::ServerConfig;
use sandboxd::server::{eviction_loop, AppState};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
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
