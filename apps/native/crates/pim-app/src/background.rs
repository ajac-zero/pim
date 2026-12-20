//! Background LaunchAgent management on macOS (~/Library/LaunchAgents/dev.pim.native.plist).
//! Lets Pim start silently at login (--background) so the built-in Outpost and desktop
//! notifications stay active without needing a separate Outpost install.

use std::path::PathBuf;
#[cfg(target_os = "macos")]
use std::process::Command;

pub const LAUNCH_AGENT_LABEL: &str = "dev.pim.native";

/// Where the per-user LaunchAgent plist lives on macOS.
pub fn plist_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join("Library/LaunchAgents").join(format!("{LAUNCH_AGENT_LABEL}.plist")))
}

/// Whether the background LaunchAgent is currently installed.
pub fn is_installed() -> bool {
    #[cfg(target_os = "macos")]
    {
        plist_path().is_some_and(|p| p.exists())
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// Path to the Pim.app binary to launch in the background.
pub fn app_executable_path() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe()
        && exe.to_string_lossy().contains(".app/Contents/MacOS/")
    {
        return Some(exe);
    }
    let home = std::env::var_os("HOME")?;
    let installed = PathBuf::from(home).join("Applications/Pim.app/Contents/MacOS/pim");
    if installed.exists() {
        return Some(installed);
    }
    std::env::current_exe().ok()
}

fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// Renders the LaunchAgent plist XML for the given executable path. `inspect_socket` is where the background Pim serves
/// Rune's owner-only inspect socket, so `pim --snap-live` keeps working whenever background mode is on.
pub fn render_plist(executable: &str, inspect_socket: &str) -> String {
    let escaped = xml_escape(executable);
    let socket = xml_escape(inspect_socket);
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{escaped}</string>
    <string>--background</string>
    <string>--inspect-socket</string>
    <string>{socket}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
"#
    )
}

#[cfg(target_os = "macos")]
fn gui_domain() -> String {
    let uid = Command::new("id")
        .arg("-u")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "501".into());
    format!("gui/{uid}")
}

/// Installs and loads the macOS LaunchAgent so Pim runs in the background at login.
pub fn install() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let plist = plist_path().ok_or_else(|| "HOME is not set".to_string())?;
        let exe = app_executable_path().ok_or_else(|| "Could not find Pim.app executable".to_string())?;
        if let Some(parent) = plist.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let socket = crate::snap::socket_path(&pim_client::config::config_dir());
        let xml = render_plist(&exe.to_string_lossy(), &socket.to_string_lossy());
        std::fs::write(&plist, xml).map_err(|e| e.to_string())?;
        let domain = gui_domain();
        let target = format!("{domain}/{LAUNCH_AGENT_LABEL}");
        let _ = Command::new("launchctl").args(["bootout", &target]).output();
        let _ = Command::new("launchctl").args(["bootstrap", &domain, &plist.to_string_lossy()]).output();
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("Background LaunchAgent is only supported on macOS.".into())
    }
}

/// Unloads and removes the macOS LaunchAgent.
pub fn uninstall() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let plist = plist_path().ok_or_else(|| "HOME is not set".to_string())?;
        let domain = gui_domain();
        let target = format!("{domain}/{LAUNCH_AGENT_LABEL}");
        let _ = Command::new("launchctl").args(["bootout", &target]).output();
        match std::fs::remove_file(&plist) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn render_plist_includes_background_flag_and_crash_keepalive() {
        let xml = render_plist("/Users/test/Applications/Pim.app/Contents/MacOS/pim", "/Users/test/.config/pim/inspect.sock");
        assert!(xml.contains("<string>dev.pim.native</string>"));
        assert!(xml.contains("<string>--background</string>"));
        assert!(xml.contains("<key>RunAtLoad</key>"));
        assert!(xml.contains("<key>SuccessfulExit</key>"));
    }

    #[test]
    fn render_plist_points_the_inspect_socket_at_the_snap_live_path() {
        let dir = std::path::Path::new("/Users/test/Library/Application Support/pim");
        let socket = crate::snap::socket_path(dir);
        let xml = render_plist("/Applications/Pim.app/Contents/MacOS/pim", &socket.to_string_lossy());
        // `--inspect-socket` is followed by exactly the path `pim --snap-live` connects to.
        let args: Vec<&str> = xml.lines().map(str::trim).filter_map(|l| l.strip_prefix("<string>")?.strip_suffix("</string>")).collect();
        let at = args.iter().position(|a| *a == "--inspect-socket").expect("the plist passes --inspect-socket");
        assert_eq!(args[at + 1], socket.to_string_lossy());
        assert!(at > args.iter().position(|a| *a == "--background").unwrap(), "after the background flag");

        // A path with XML metacharacters stays well-formed.
        let odd = render_plist("/a&b/pim", "/tmp/<x>&y/inspect.sock");
        assert!(odd.contains("/a&amp;b/pim") && odd.contains("/tmp/&lt;x&gt;&amp;y/inspect.sock"));
    }
}
