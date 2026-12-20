//! Native live window snapshot via Rune's owner-only (0600) inspect socket.
//! Captures Pim's own GPU framebuffer directly to PNG without OS Screen Recording permissions.

use std::path::{Path, PathBuf};

/// Path of the owner-only Unix inspect socket inside Pim's config directory.
pub fn socket_path(dir: &Path) -> PathBuf {
    dir.join("inspect.sock")
}

/// Returns true if another live Pim process is already serving the inspect socket.
#[cfg(unix)]
pub fn is_live(dir: &Path) -> bool {
    std::os::unix::net::UnixStream::connect(socket_path(dir)).is_ok()
}

#[cfg(not(unix))]
pub fn is_live(_dir: &Path) -> bool {
    false
}

/// Ask the running Pim window to capture its own GPU framebuffer directly to `out_path` (`.png`).
#[cfg(unix)]
pub fn snap_live(dir: &Path, out_path: &Path) -> Result<String, String> {
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixStream;
    use std::time::Duration;

    let abs_out =
        if out_path.is_absolute() { out_path.to_path_buf() } else { std::env::current_dir().map_err(|e| format!("current_dir failed: {e}"))?.join(out_path) };
    let sock = socket_path(dir);
    let mut stream =
        UnixStream::connect(&sock).map_err(|e| format!("cannot connect to live Pim inspect socket at {} ({e}); is Pim.app running?", sock.display()))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let req = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "snap",
        "params": { "path": abs_out.to_string_lossy() }
    });
    let mut line = serde_json::to_string(&req).map_err(|e| format!("serialize request: {e}"))?;
    line.push('\n');
    stream.write_all(line.as_bytes()).map_err(|e| format!("write request: {e}"))?;
    stream.flush().map_err(|e| format!("flush request: {e}"))?;

    let mut reader = BufReader::new(stream);
    let mut resp_line = String::new();
    reader.read_line(&mut resp_line).map_err(|e| format!("read response: {e}"))?;
    if resp_line.trim().is_empty() {
        return Err("empty response from Pim inspect socket".into());
    }
    let resp: serde_json::Value = serde_json::from_str(&resp_line).map_err(|e| format!("invalid JSON response: {e}"))?;
    if let Some(err) = resp.get("error") {
        let msg = err.get("message").and_then(|v| v.as_str()).unwrap_or("unknown error");
        return Err(format!("snap failed: {msg}"));
    }
    Ok(abs_out.to_string_lossy().into_owned())
}

#[cfg(not(unix))]
pub fn snap_live(_dir: &Path, _out_path: &Path) -> Result<String, String> {
    Err("--snap-live is currently supported on Unix platforms only".into())
}

/// Extract `--snap-live <path>` from CLI arguments, if present.
pub fn cli_snap_live_path(args: &[String]) -> Option<PathBuf> {
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        if arg == "--snap-live" {
            return it.next().map(PathBuf::from);
        }
        if let Some(rest) = arg.strip_prefix("--snap-live=")
            && !rest.is_empty()
        {
            return Some(PathBuf::from(rest));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cli_snap_live_arg() {
        let args = vec!["pim".into(), "--snap-live".into(), "/tmp/out.png".into()];
        assert_eq!(cli_snap_live_path(&args), Some(PathBuf::from("/tmp/out.png")));

        let args_eq = vec!["pim".into(), "--snap-live=/tmp/eq.png".into()];
        assert_eq!(cli_snap_live_path(&args_eq), Some(PathBuf::from("/tmp/eq.png")));

        let none = vec!["pim".into(), "--background".into()];
        assert_eq!(cli_snap_live_path(&none), None);
    }
}
