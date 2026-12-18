//! The `--healthcheck` subcommand the container healthcheck runs (the runtime image has no
//! curl or wget): it exits non-zero while nothing answers `GET /healthz` on the configured
//! bind's port, and zero once the server is up.

use std::net::TcpListener;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .expect("bind an ephemeral port")
        .local_addr()
        .expect("local addr")
        .port()
}

fn healthcheck(port: u16) -> bool {
    Command::new(env!("CARGO_BIN_EXE_sandboxd"))
        .arg("--healthcheck")
        .env("PIM_SANDBOXD_BIND", format!("127.0.0.1:{port}"))
        .env_remove("PORT")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[test]
fn healthcheck_follows_the_server() {
    let port = free_port();
    assert!(!healthcheck(port), "nothing listening yet: unhealthy");

    let mut server = Command::new(env!("CARGO_BIN_EXE_sandboxd"))
        .env("PIM_SANDBOXD_BIND", format!("127.0.0.1:{port}"))
        .env_remove("PORT")
        .env_remove("PIM_SANDBOXD_SECRET")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn sandboxd");
    let deadline = Instant::now() + Duration::from_secs(15);
    while !healthcheck(port) {
        assert!(Instant::now() < deadline, "sandboxd did not become healthy");
        assert!(server.try_wait().expect("wait").is_none(), "sandboxd exited early");
        std::thread::sleep(Duration::from_millis(100));
    }

    server.kill().expect("kill sandboxd");
    let _ = server.wait();
    assert!(!healthcheck(port), "server gone: unhealthy again");
}
