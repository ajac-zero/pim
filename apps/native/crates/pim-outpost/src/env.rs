//! The environment commands and browsers start with. A GUI app on macOS has a bare `PATH`, so the places people install tools
//! (`~/.local/bin`, Homebrew, `~/.cargo/bin`) are added to it; and nothing that belongs to the Outpost itself, such as its token,
//! is ever handed to a child.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use crate::control::OsKind;

/// Outpost-internal and credential-adjacent names no child inherits.
pub const INTERNAL_ENV_KEYS: &[&str] = &[
    "PIM_COMPUTER_TOKEN",
    "PIM_COMPUTER_TOKEN_FILE",
    "PIM_OUTPOST_TOKEN",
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
];

/// On macOS a child inherits only these (the user's session), never the whole environment of the app that launched it.
pub const DARWIN_ALLOWLIST: &[&str] = &[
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

const DEFAULT_PATH: &str = "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

/// The places tools live that a GUI-launched process does not have on its `PATH`.
pub fn tool_dirs(home: &Path) -> Vec<PathBuf> {
    vec![
        home.join(".local/bin"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/opt/homebrew/sbin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".cargo/bin"),
    ]
}

/// `current` with each of the tool directories that exist added at the end when it is not there already. Order and duplicates of
/// `current` are kept, so a person's own `PATH` still decides which program runs.
pub fn augment_path(current: Option<&str>, home: &Path) -> String {
    let mut parts: Vec<String> = current.filter(|p| !p.is_empty()).unwrap_or(DEFAULT_PATH).split(':').map(str::to_string).collect();
    for dir in tool_dirs(home) {
        let dir = dir.to_string_lossy().into_owned();
        if !parts.contains(&dir) && Path::new(&dir).is_dir() {
            parts.push(dir);
        }
    }
    parts.join(":")
}

/// The shell commands run in: bash when there is one, else sh. Never `$SHELL`, which may be `fish`, whose syntax is not POSIX.
pub fn posix_shell() -> &'static str {
    if Path::new("/bin/bash").exists() { "/bin/bash" } else { "/bin/sh" }
}

/// A line that puts the existing tool directories back on `PATH` after a login shell's profile has run, since a profile may
/// replace it (Debian's `/etc/profile` does). Directories already there are left where they are.
pub fn path_prelude(home: &Path) -> String {
    let dirs: Vec<String> = tool_dirs(home).into_iter().filter(|d| d.is_dir()).map(|d| shell_quote(&d.to_string_lossy())).collect();
    if dirs.is_empty() {
        return String::new();
    }
    format!(
        "for __pim_d in {}; do case \":$PATH:\" in *\":$__pim_d:\"*) ;; *) PATH=\"$PATH:$__pim_d\";; esac; done; export PATH; unset __pim_d\n",
        dirs.join(" ")
    )
}

pub fn shell_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

/// The environment of a child: the host's (or, on macOS, only the user's session variables) with `PATH` augmented, without the
/// Outpost's own variables, then `unset` taken out and `extra` added (but never an internal name).
pub fn child_env(source: &BTreeMap<String, String>, os: OsKind, extra: &BTreeMap<String, String>, unset: &[String]) -> BTreeMap<String, String> {
    let mut out: BTreeMap<String, String> = if os == OsKind::Macos {
        source.iter().filter(|(k, _)| DARWIN_ALLOWLIST.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect()
    } else {
        source.iter().filter(|(k, _)| !INTERNAL_ENV_KEYS.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect()
    };
    let home = out.get("HOME").map(PathBuf::from).or_else(|| std::env::var_os("HOME").map(PathBuf::from)).unwrap_or_default();
    let path = augment_path(out.get("PATH").map(String::as_str), &home);
    out.insert("PATH".into(), path);
    for key in unset {
        out.remove(key);
    }
    for (key, value) in extra {
        if !INTERNAL_ENV_KEYS.contains(&key.as_str()) {
            out.insert(key.clone(), value.clone());
        }
    }
    out
}

/// The running process's environment.
pub fn host_env() -> BTreeMap<String, String> {
    std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn existing_tool_directories_are_appended_once_and_order_is_kept() {
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(home.path().join(".local/bin")).unwrap();
        std::fs::create_dir_all(home.path().join(".cargo/bin")).unwrap();
        let local = home.path().join(".local/bin").to_string_lossy().into_owned();
        let path = augment_path(Some("/usr/bin:/bin"), home.path());
        assert!(path.starts_with("/usr/bin:/bin:"), "{path}");
        assert!(path.contains(&local) && path.contains(".cargo/bin"));
        // Already there: not added twice, not moved.
        let again = augment_path(Some(&format!("{local}:/usr/bin")), home.path());
        assert_eq!(again.matches(&local).count(), 1);
        assert!(again.starts_with(&local));
        // A directory that does not exist is not invented.
        assert!(!augment_path(Some("/usr/bin"), tempfile::tempdir().unwrap().path()).contains(".cargo"));
    }

    #[test]
    fn a_bare_gui_path_gets_homebrew() {
        let path = augment_path(None, Path::new("/nonexistent-home"));
        assert!(path.contains("/opt/homebrew/bin") && path.contains("/usr/local/bin"));
    }

    #[test]
    fn children_never_get_the_outpost_token_and_macos_children_get_only_the_session() {
        let source = map(&[("HOME", "/h"), ("PATH", "/usr/bin"), ("PIM_COMPUTER_TOKEN", "pimc_x"), ("AWS_SECRET_ACCESS_KEY", "s"), ("LANG", "en_US.UTF-8")]);
        let linux = child_env(&source, OsKind::Linux, &BTreeMap::new(), &[]);
        assert!(!linux.contains_key("PIM_COMPUTER_TOKEN") && linux.contains_key("AWS_SECRET_ACCESS_KEY"));
        let mac = child_env(&source, OsKind::Macos, &map(&[("PIM_COMPUTER_TOKEN", "pimc_y"), ("PIM_WORKSPACE", "/w")]), &["LANG".to_string()]);
        assert!(!mac.contains_key("AWS_SECRET_ACCESS_KEY") && !mac.contains_key("PIM_COMPUTER_TOKEN") && !mac.contains_key("LANG"));
        assert_eq!(mac.get("PIM_WORKSPACE").map(String::as_str), Some("/w"));
    }

    #[test]
    fn the_prelude_quotes_what_it_adds() {
        let home = tempfile::tempdir().unwrap();
        let odd = home.path().join(".local/bin");
        std::fs::create_dir_all(&odd).unwrap();
        let prelude = path_prelude(home.path());
        assert!(prelude.contains(&shell_quote(&odd.to_string_lossy())));
        assert_eq!(shell_quote("it's"), "'it'\\''s'");
    }
}
