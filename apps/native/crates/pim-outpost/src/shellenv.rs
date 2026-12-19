//! The shell and environment commands run in. A GUI app started from Finder or LaunchServices gets a bare `PATH`, so
//! `claude`, `cargo`, `uv` or `gh` would not be found: the PATH given to children always carries the places those
//! tools live, and the login shell's own PATH is asked once.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

/// Variables that name the Outpost's own state or credentials: never handed to a command.
pub const INTERNAL_ENV_KEYS: &[&str] = &[
    "PIM_COMPUTER_TOKEN",
    "PIM_COMPUTER_TOKEN_FILE",
    "PIM_MACOS_HELPER_BIN",
    "PIM_OUTPOST_IPC_SOCKET",
    "PIM_KEYCHAIN_ACCOUNT",
    "PIM_OUTPOST_HEADLESS",
    "PIM_URL",
    "PIM_COMPUTER_ROOT",
    "PIM_BROWSER_DATA_DIR",
    "PIM_CHROME",
    "PIM_SPACESD_URL",
    "PIM_SPACESD_TOKEN_FILE",
    "DISPLAYD_URL",
    "DISPLAYD_TOKEN",
    "DISPLAYD_TOKEN_FILE",
    "PIM_TOKEN",
    "PIM_CONFIG_DIR",
];

/// What a command inherits on macOS: an allowlist, as the TypeScript engine does, so nothing credential-adjacent leaks.
const DARWIN_ALLOWLIST: &[&str] = &[
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "PATH",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "LC_MESSAGES",
    "TERM",
    "COLORTERM",
    "NO_COLOR",
    "TZ",
    "SSH_AUTH_SOCK",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "EDITOR",
    "VISUAL",
    "PAGER",
    "__CF_USER_TEXT_ENCODING",
];

const SYSTEM_PATH: &str = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

/// The places user-installed tools live, in the order they are searched.
pub fn tool_dirs(home: &Path) -> Vec<String> {
    vec![
        home.join(".local/bin").display().to_string(),
        home.join(".cargo/bin").display().to_string(),
        "/opt/homebrew/bin".into(),
        "/opt/homebrew/sbin".into(),
        "/usr/local/bin".into(),
    ]
}

/// `path` with the tool directories first and nothing listed twice.
pub fn augment_path(path: Option<&str>, home: &Path) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<String> = Vec::new();
    let existing = path.unwrap_or("").split(':').map(str::to_string).collect::<Vec<_>>();
    let system = SYSTEM_PATH.split(':').map(str::to_string).collect::<Vec<_>>();
    for dir in tool_dirs(home).into_iter().chain(existing).chain(system) {
        if !dir.is_empty() && seen.insert(dir.clone()) {
            out.push(dir);
        }
    }
    out.join(":")
}

/// Whether `shell` reads POSIX syntax, which the control prelude and agents' commands are written in. `fish` and
/// `nu` do not, so a person who uses them still gets a shell that runs what is sent.
pub fn is_posix_shell(shell: &str) -> bool {
    let name = Path::new(shell).file_name().and_then(|n| n.to_str()).unwrap_or("");
    matches!(name, "bash" | "zsh" | "sh" | "dash" | "ksh" | "ash")
}

/// The shell commands run in: the person's login shell when it is a POSIX one, else `/bin/bash`, else `/bin/sh`.
pub fn command_shell() -> String {
    if let Ok(shell) = std::env::var("SHELL")
        && is_posix_shell(&shell)
        && Path::new(&shell).is_file()
    {
        return shell;
    }
    if Path::new("/bin/bash").exists() { "/bin/bash".into() } else { "/bin/sh".into() }
}

/// The PATH the person's login shell builds (their profile may add `nvm`, `pyenv`, …), asked once and kept; empty
/// when the shell says nothing within a few seconds.
pub fn login_shell_path() -> Option<String> {
    static CACHE: OnceLock<Option<String>> = OnceLock::new();
    CACHE.get_or_init(|| ask_login_shell_path(&command_shell(), Duration::from_secs(4))).clone()
}

pub fn ask_login_shell_path(shell: &str, timeout: Duration) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    let mut child =
        Command::new(shell).args(["-l", "-c", "printf '%s' \"$PATH\""]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stdout.read_to_string(&mut text);
        text
    });
    let started = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) | Err(_) => return None,
            Ok(None) if started.elapsed() > timeout => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
        }
    }
    let text = reader.join().ok()?;
    // A profile that prints something before the PATH leaves it on the last line.
    let line = text.lines().last().unwrap_or("").trim().to_string();
    if line.contains('/') { Some(line) } else { None }
}

/// The environment of a command: the app's own, less what is the Outpost's alone, with the augmented PATH and
/// `PIM_WORKSPACE`. `extra` wins over what is inherited but cannot set an internal key; `unset` removes names.
pub fn child_env(source: &BTreeMap<String, String>, root: &Path, extra: &BTreeMap<String, String>, unset: &[String]) -> BTreeMap<String, String> {
    let home = source.get("HOME").map(PathBuf::from).unwrap_or_else(home_dir);
    let mut out: BTreeMap<String, String> = if cfg!(target_os = "macos") {
        source.iter().filter(|(k, _)| DARWIN_ALLOWLIST.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect()
    } else {
        source.iter().filter(|(k, _)| !INTERNAL_ENV_KEYS.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect()
    };
    let base = match (source.get("PATH"), login_shell_path()) {
        (Some(p), Some(login)) => format!("{p}:{login}"),
        (Some(p), None) => p.clone(),
        (None, Some(login)) => login,
        (None, None) => String::new(),
    };
    out.insert("PATH".into(), augment_path(Some(&base), &home));
    for name in unset {
        out.remove(name);
    }
    for (k, v) in extra {
        if !INTERNAL_ENV_KEYS.contains(&k.as_str()) {
            out.insert(k.clone(), v.clone());
        }
    }
    out.insert("PIM_WORKSPACE".into(), root.display().to_string());
    out
}

pub fn process_env() -> BTreeMap<String, String> {
    std::env::vars().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tool_directories_come_first_and_are_never_dropped() {
        let home = Path::new("/Users/ada");
        let path = augment_path(Some("/usr/bin:/bin"), home);
        let parts: Vec<_> = path.split(':').collect();
        assert_eq!(&parts[..5], ["/Users/ada/.local/bin", "/Users/ada/.cargo/bin", "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin"]);
        assert!(parts.contains(&"/usr/bin") && parts.contains(&"/bin"));
        assert_eq!(augment_path(None, home).split(':').next(), Some("/Users/ada/.local/bin"));
    }

    #[test]
    fn a_directory_is_listed_once_even_when_the_path_has_it() {
        let path = augment_path(Some("/opt/homebrew/bin:/x:/usr/local/bin:/x"), Path::new("/h"));
        assert_eq!(path.matches("/opt/homebrew/bin").count(), 1);
        assert_eq!(path.matches("/usr/local/bin").count(), 1);
        assert_eq!(path.matches("/x").count(), 1);
    }

    #[test]
    fn only_posix_shells_run_commands() {
        assert!(is_posix_shell("/bin/zsh") && is_posix_shell("/opt/homebrew/bin/bash") && is_posix_shell("/bin/sh"));
        assert!(!is_posix_shell("/usr/bin/fish") && !is_posix_shell("/opt/homebrew/bin/nu"));
    }

    #[test]
    fn a_command_does_not_inherit_the_outposts_own_variables() {
        let source: BTreeMap<String, String> = [("HOME", "/h"), ("PATH", "/usr/bin"), ("PIM_COMPUTER_TOKEN", "pimc_x"), ("PIM_URL", "u"), ("FOO", "bar")]
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        let extra: BTreeMap<String, String> = [("PIM_COMPUTER_TOKEN".to_string(), "pimc_y".to_string()), ("OK".to_string(), "1".to_string())].into();
        let env = child_env(&source, Path::new("/ws"), &extra, &["FOO".to_string()]);
        assert!(!env.contains_key("PIM_COMPUTER_TOKEN") && !env.contains_key("PIM_URL") && !env.contains_key("FOO"));
        assert_eq!(env.get("OK").map(String::as_str), Some("1"));
        assert_eq!(env.get("PIM_WORKSPACE").map(String::as_str), Some("/ws"));
        assert!(env["PATH"].starts_with("/h/.local/bin:/h/.cargo/bin:/opt/homebrew/bin"));
    }

    #[test]
    fn the_login_shells_path_is_read_and_a_silent_shell_gives_none() {
        let dir = tempfile::tempdir().unwrap();
        let shell = dir.path().join("fakesh");
        std::fs::write(&shell, "#!/bin/sh\nprintf 'welcome\\n/from/profile/bin:/usr/bin'\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(ask_login_shell_path(shell.to_str().unwrap(), Duration::from_secs(5)).as_deref(), Some("/from/profile/bin:/usr/bin"));
        let slow = dir.path().join("slowsh");
        std::fs::write(&slow, "#!/bin/sh\nsleep 5\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&slow, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(ask_login_shell_path(slow.to_str().unwrap(), Duration::from_millis(200)), None);
    }
}
