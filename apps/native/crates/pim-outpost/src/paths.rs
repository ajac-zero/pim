//! Where the Outpost keeps its own files, and how the space's `/workspace` maps to a folder on this computer.

use std::os::unix::fs::PermissionsExt;
use std::path::{Component, Path, PathBuf};

use crate::error::{CallError, CallResult};

/// The folder every file call of the space names; it is the Outpost's root on this machine.
pub const WORKSPACE: &str = "/workspace";

/// The app's own folder: receipts, settings, the browser's profile, coding sessions and the triggers spool.
pub fn data_dir() -> PathBuf {
    pim_client::config::config_dir().join("outpost")
}

pub fn ensure_private_dir(path: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
}

/// The folder shared with agents by default.
pub fn default_root() -> PathBuf {
    crate::shellenv::home_dir().join("pim")
}

/// Whether `folder` may be the root: never the whole disk or the bare home folder, which would hand everything over.
pub fn is_disallowed_root(folder: &Path, home: &Path) -> bool {
    let normalized = normalize(folder);
    normalized == Path::new("/") || normalized == normalize(home)
}

/// `path` with `.` and `..` resolved without touching the disk.
pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `/workspace/a/b` as `a/b` (and `/workspace` as the empty string); anything outside the workspace is refused.
pub fn relative(virtual_path: &str) -> CallResult<String> {
    if !virtual_path.starts_with('/') || virtual_path.contains('\0') {
        return Err(CallError::new(format!("{virtual_path} is not an absolute path under {WORKSPACE}"), "EINVAL"));
    }
    let resolved = normalize(Path::new(virtual_path));
    let resolved = resolved.to_string_lossy();
    if resolved == WORKSPACE {
        return Ok(String::new());
    }
    match resolved.strip_prefix(&format!("{WORKSPACE}/")) {
        Some(rest) => Ok(rest.to_string()),
        None => Err(CallError::new(format!("{virtual_path} is outside {WORKSPACE}"), "EACCES")),
    }
}

/// A path on this machine as the space names it.
pub fn virtual_of(root: &Path, local: &Path) -> String {
    match local.strip_prefix(root) {
        Ok(rest) if rest.as_os_str().is_empty() => WORKSPACE.to_string(),
        Ok(rest) => format!("{WORKSPACE}/{}", rest.to_string_lossy()),
        Err(_) => local.to_string_lossy().into_owned(),
    }
}

/// The local path for `virtual_path`, checked to be inside `root` once links are followed: the deepest part of it that
/// exists must resolve inside.
pub fn local(root: &Path, virtual_path: &str) -> CallResult<PathBuf> {
    let rest = relative(virtual_path)?;
    let target = if rest.is_empty() { root.to_path_buf() } else { root.join(&rest) };
    let mut existing = target.clone();
    loop {
        match std::fs::canonicalize(&existing) {
            Ok(real) => {
                if real != root && !real.starts_with(root) {
                    return Err(CallError::new(format!("{virtual_path} leads outside {WORKSPACE}"), "EACCES"));
                }
                return Ok(target);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && existing != root => match existing.parent() {
                Some(parent) => existing = parent.to_path_buf(),
                None => return Err(crate::error::from_io(&e, "stat", virtual_path)),
            },
            Err(e) => return Err(crate::error::from_io(&e, "stat", virtual_path)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_paths_map_to_the_root_and_nothing_outside_it() {
        assert_eq!(relative("/workspace").unwrap(), "");
        assert_eq!(relative("/workspace/a/b.txt").unwrap(), "a/b.txt");
        assert_eq!(relative("/workspace/a/../b").unwrap(), "b");
        assert_eq!(relative("/workspace/../etc/passwd").unwrap_err().code.as_deref(), Some("EACCES"));
        assert_eq!(relative("/workspacex/a").unwrap_err().code.as_deref(), Some("EACCES"));
        assert_eq!(relative("a/b").unwrap_err().code.as_deref(), Some("EINVAL"));
        assert_eq!(relative("/workspace/a\0b").unwrap_err().code.as_deref(), Some("EINVAL"));
    }

    #[test]
    fn a_link_that_leaves_the_root_is_refused_and_one_inside_is_followed() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap().join("root");
        let outside = std::fs::canonicalize(dir.path()).unwrap().join("outside");
        std::fs::create_dir_all(root.join("real")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("escape")).unwrap();
        std::os::unix::fs::symlink(root.join("real"), root.join("inside")).unwrap();
        assert_eq!(local(&root, "/workspace/escape").unwrap_err().code.as_deref(), Some("EACCES"));
        assert_eq!(
            local(&root, "/workspace/escape/new.txt").unwrap_err().code.as_deref(),
            Some("EACCES"),
            "a file that does not exist yet is judged by its folder"
        );
        assert!(local(&root, "/workspace/inside/x").is_ok());
        assert_eq!(local(&root, "/workspace").unwrap(), root);
        assert_eq!(virtual_of(&root, &root.join("real/a")), "/workspace/real/a");
    }

    #[test]
    fn the_home_folder_and_the_disk_are_not_roots() {
        let home = Path::new("/Users/ada");
        assert!(
            is_disallowed_root(Path::new("/"), home)
                && is_disallowed_root(Path::new("/Users/ada/"), home)
                && is_disallowed_root(Path::new("/Users/ada/x/.."), home)
        );
        assert!(!is_disallowed_root(Path::new("/Users/ada/pim"), home));
    }
}
