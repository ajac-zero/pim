//! The folder a hosted app is granted, opened one level at a time without ever following a link (`O_NOFOLLOW` on each folder and on
//! the file), so a link planted inside the folder cannot lead a read or a write out of it. These are the `static_*` calls.
//!
//! Every step is relative to a folder already opened, so renaming a folder above the app's after the fact changes nothing.

use std::ffi::CString;
use std::fs;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::path::Path;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::error::{CallError, CallResult};
use crate::files::{self, HASH_MAX_BYTES, hex, sha256_hex};

const TRANSPORT_LIMIT: u64 = 524_288;
const MAX_IDENTITY_ENTRIES: usize = 4096;
const MAX_IDENTITY_PATH_BYTES: usize = 131_072;
const MAX_IDENTITY_BYTES: u64 = 33_554_432;

fn cstring(name: &str) -> CallResult<CString> {
    CString::new(name).map_err(|_| CallError::invalid("A path cannot hold a NUL byte"))
}

fn last_error() -> std::io::Error {
    std::io::Error::last_os_error()
}

fn symlink_refusal(error: std::io::Error, what: &str) -> CallError {
    match error.raw_os_error() {
        Some(libc::ELOOP) | Some(libc::ENOTDIR) => CallError::new("EACCES", what),
        _ => CallError::io(&error, ""),
    }
}

/// Opens `name` in the folder `parent` as a folder, refusing a link.
fn open_dir_at(parent: RawFd, name: &str) -> CallResult<OwnedFd> {
    let name = cstring(name)?;
    let fd = unsafe { libc::openat(parent, name.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
    if fd < 0 {
        return Err(symlink_refusal(last_error(), "App folders cannot contain symbolic links"));
    }
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

fn open_root(root: &Path) -> CallResult<OwnedFd> {
    let path = cstring(&root.to_string_lossy())?;
    let fd = unsafe { libc::open(path.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
    if fd < 0 {
        return Err(CallError::io(&last_error(), files::WORKSPACE));
    }
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

fn mkdir_at(parent: RawFd, name: &str) -> CallResult<()> {
    let name = cstring(name)?;
    if unsafe { libc::mkdirat(parent, name.as_ptr(), 0o777) } != 0 && last_error().raw_os_error() != Some(libc::EEXIST) {
        return Err(CallError::io(&last_error(), ""));
    }
    Ok(())
}

/// A child path inside the granted folder: relative, with no `..`, `.`, backslash or leading slash.
fn child_parts(child: &str) -> CallResult<Vec<&str>> {
    if child.contains('\0') || child.contains('\\') || child.starts_with('/') || child.split('/').any(|p| p == ".." || p == ".") {
        return Err(CallError::new("EACCES", "App paths must be relative to the granted folder without traversal"));
    }
    Ok(child.split('/').filter(|p| !p.is_empty()).collect())
}

/// The granted folder's files, reached through descriptors.
pub struct Scoped {
    root: std::path::PathBuf,
}

/// A folder opened on the way to a file, and the file's name in it.
struct Located {
    dir: OwnedFd,
    name: Option<String>,
}

impl Scoped {
    pub fn new(root: &Path) -> Scoped {
        Scoped { root: root.to_path_buf() }
    }

    /// Opens the scope's folder, and the folders of `child` below it, never following a link. With `create`, missing folders are made.
    fn locate(&self, scope: &str, child: &str, directories: bool, create: bool) -> CallResult<Located> {
        let scope_rel = files::relative(scope)?;
        let child_parts = child_parts(child)?;
        let mut parts: Vec<String> = scope_rel.split('/').filter(|p| !p.is_empty()).map(str::to_string).collect();
        parts.extend(child_parts.iter().map(|p| p.to_string()));
        let mut dir = open_root(&self.root)?;
        let walk_to = if directories { parts.len() } else { parts.len().saturating_sub(1) };
        for part in &parts[..walk_to] {
            if create {
                mkdir_at(dir.as_raw_fd(), part)?;
            }
            dir = open_dir_at(dir.as_raw_fd(), part)?;
        }
        let name = if directories { None } else { parts.last().cloned() };
        Ok(Located { dir, name })
    }

    fn read_file(&self, located: &Located, limit: u64) -> CallResult<Vec<u8>> {
        let name = located.name.as_deref().unwrap_or(".");
        let c = cstring(name)?;
        let fd = unsafe { libc::openat(located.dir.as_raw_fd(), c.as_ptr(), libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC) };
        if fd < 0 {
            return Err(symlink_refusal(last_error(), "App files cannot be symbolic links"));
        }
        let mut file = fs::File::from(unsafe { OwnedFd::from_raw_fd(fd) });
        let meta = file.metadata().map_err(|e| CallError::io(&e, ""))?;
        if !meta.is_file() {
            return Err(CallError::invalid("App assets must be regular files"));
        }
        if meta.len() > limit {
            return Err(CallError::new("EFBIG", "App file exceeds the 512 KiB transport limit"));
        }
        let mut data = Vec::new();
        (&mut file).take(limit + 1).read_to_end(&mut data).map_err(|e| CallError::io(&e, ""))?;
        if data.len() as u64 > limit {
            return Err(CallError::new("EFBIG", "App file exceeds the 512 KiB transport limit"));
        }
        Ok(data)
    }

    pub fn static_read(&self, scope: &str, child: &str) -> CallResult<Value> {
        self.read_with_limit(scope, child, TRANSPORT_LIMIT)
    }

    fn read_with_limit(&self, scope: &str, child: &str, limit: u64) -> CallResult<Value> {
        let data = self.read_file(&self.locate(scope, child, false, false)?, limit)?;
        let sha = sha256_hex(&data);
        Ok(json!({ "data": B64.encode(&data), "size": data.len(), "sha256": sha, "revision": sha }))
    }

    pub fn static_list(&self, scope: &str, child: &str) -> CallResult<Value> {
        let located = self.locate(scope, child, true, false)?;
        // Read the folder through the descriptor, so the listing is of the folder that was checked.
        let path = format!("/proc/self/fd/{}", located.dir.as_raw_fd());
        let listing = if Path::new("/proc/self/fd").is_dir() {
            fs::read_dir(&path)
        } else {
            fs::read_dir(self.root.join(scope.trim_start_matches("/workspace").trim_start_matches('/')).join(child))
        };
        let mut entries: Vec<Value> = Vec::new();
        for entry in listing.map_err(|e| CallError::io(&e, scope))?.filter_map(Result::ok) {
            let Ok(kind) = entry.file_type() else { continue };
            if !(kind.is_file() || kind.is_dir()) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = if child.is_empty() { name.clone() } else { format!("{child}/{name}") };
            entries.push(json!({ "name": name, "type": if kind.is_dir() { "directory" } else { "file" }, "path": path }));
        }
        entries.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
        Ok(json!({ "entries": entries }))
    }

    pub fn static_mkdir(&self, scope: &str, child: &str) -> CallResult<Value> {
        self.locate(scope, child, true, true)?;
        Ok(Value::Null)
    }

    /// Writes a file only over the revision named (`absent` or its sha256), by a staged file renamed into the folder checked.
    pub fn static_write(&self, scope: &str, child: &str, args: &Value) -> CallResult<Value> {
        let expected = args.get("expectedRevision").or_else(|| args.get("expectedHash")).and_then(Value::as_str);
        let expected = match expected {
            Some(e) if e == "absent" || (e.len() == 64 && e.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())) => e,
            _ => return Err(CallError::invalid("A conditional revision is required for app writes")),
        };
        let data = match (args.get("text").and_then(Value::as_str), args.get("data").and_then(Value::as_str)) {
            (Some(text), _) => text.as_bytes().to_vec(),
            (None, Some(b64)) => B64.decode(b64).map_err(|_| CallError::invalid("App write data must be base64"))?,
            _ => return Err(CallError::invalid("App write requires text or base64 data")),
        };
        if data.len() as u64 > TRANSPORT_LIMIT {
            return Err(CallError::new("EFBIG", "App file exceeds the 512 KiB transport limit"));
        }
        let located = self.locate(scope, child, false, false)?;
        let name = located.name.clone().ok_or_else(|| CallError::invalid("App write needs a file name"))?;
        let dirfd = located.dir.as_raw_fd();
        let name_c = cstring(&name)?;
        // The staged file is created exclusively in the checked folder.
        let temp = format!(".{name}.pim-{}", uuid::Uuid::new_v4());
        let temp_c = cstring(&temp)?;
        let fd = unsafe { libc::openat(dirfd, temp_c.as_ptr(), libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC, 0o666) };
        if fd < 0 {
            return Err(CallError::io(&last_error(), ""));
        }
        let mut file = fs::File::from(unsafe { OwnedFd::from_raw_fd(fd) });
        let discard = || unsafe {
            libc::unlinkat(dirfd, temp_c.as_ptr(), 0);
        };
        let outcome = (|| -> CallResult<Value> {
            file.write_all(&data).and_then(|_| file.sync_all()).map_err(|e| CallError::io(&e, ""))?;
            // What is there now, as a link would show it.
            let mut stat: libc::stat = unsafe { std::mem::zeroed() };
            let there = unsafe { libc::fstatat(dirfd, name_c.as_ptr(), &mut stat, libc::AT_SYMLINK_NOFOLLOW) } == 0;
            if there && (stat.st_mode & libc::S_IFMT) == libc::S_IFLNK {
                return Err(CallError::new("EACCES", "App files cannot be symbolic links"));
            }
            let current = if there {
                Some(self.read_file(&Located { dir: unsafe { OwnedFd::from_raw_fd(libc::dup(dirfd)) }, name: Some(name.clone()) }, u64::MAX / 2)?)
            } else {
                None
            };
            let hash = current.as_ref().filter(|d| d.len() as u64 <= HASH_MAX_BYTES).map(|d| sha256_hex(d));
            let code = match (&current, expected) {
                (None, "absent") => None,
                (None, _) => Some("missing"),
                (Some(_), "absent") => Some("exists"),
                (Some(_), want) if hash.as_deref() == Some(want) => None,
                (Some(_), _) => Some("hash_mismatch"),
            };
            if let Some(code) = code {
                let virtual_path = format!("{}/{}", scope.trim_end_matches('/'), child);
                return Err(CallError {
                    message: format!(
                        "{virtual_path} {}",
                        if code == "exists" {
                            "already exists"
                        } else if code == "missing" {
                            "is gone"
                        } else {
                            "changed since it was read"
                        }
                    ),
                    code: Some("conflict".into()),
                    conflict: Some(
                        json!({ "error": "conflict", "code": code, "path": virtual_path, "expectedHash": expected, "currentHash": hash, "currentSize": current.as_ref().map(Vec::len), "currentMtime": Value::Null }),
                    ),
                });
            }
            if there {
                unsafe { libc::fchmod(file.as_raw_fd(), (stat.st_mode & 0o7777) as libc::mode_t) };
            }
            if unsafe { libc::renameat(dirfd, temp_c.as_ptr(), dirfd, name_c.as_ptr()) } != 0 {
                return Err(CallError::io(&last_error(), ""));
            }
            let sha = hex(&Sha256::digest(&data));
            Ok(
                json!({ "path": format!("{}/{}", scope.trim_end_matches('/'), child), "sha256": sha, "size": data.len(), "mtime": files::now_ms_f64(), "revision": sha }),
            )
        })();
        if outcome.is_err() {
            discard();
        }
        outcome
    }

    /// A digest of the folder's whole contents, and each file's own, so the space can tell whether the app it holds is what is here.
    pub fn static_identity(&self, scope: &str) -> CallResult<Value> {
        struct Tally {
            hash: Sha256,
            files: serde_json::Map<String, Value>,
            count: usize,
            bytes: u64,
            path_bytes: usize,
        }
        fn visit(this: &Scoped, scope: &str, child: &str, tally: &mut Tally) -> CallResult<()> {
            tally.path_bytes += child.len();
            tally.count += 1;
            if tally.count > MAX_IDENTITY_ENTRIES || tally.path_bytes > MAX_IDENTITY_PATH_BYTES {
                return Err(CallError::new("EFBIG", "App folder identity exceeds the entry or path limit"));
            }
            let located = this.locate(scope, child, false, false);
            // The scope itself is a folder: list it. Anything below is a folder when opening it as one works.
            let as_dir = child.is_empty() || this.locate(scope, child, true, false).is_ok();
            let _ = located;
            if as_dir {
                tally.hash.update(serde_json::to_string(&json!([child, "directory"])).unwrap_or_default());
                let listing = this.static_list(scope, child)?;
                let mut names: Vec<String> =
                    listing["entries"].as_array().into_iter().flatten().filter_map(|e| e["name"].as_str().map(str::to_string)).collect();
                names.sort();
                for name in names {
                    let next = if child.is_empty() { name } else { format!("{child}/{name}") };
                    visit(this, scope, &next, tally)?;
                }
            } else {
                let data = this.read_with_limit(scope, child, 4_194_304)?;
                tally.bytes += data["size"].as_u64().unwrap_or(0);
                if tally.bytes > MAX_IDENTITY_BYTES {
                    return Err(CallError::new("EFBIG", "App folders are limited to 32 MiB"));
                }
                let sha = data["sha256"].as_str().unwrap_or("").to_string();
                tally.hash.update(serde_json::to_string(&json!([child, "file", sha])).unwrap_or_default());
                tally.files.insert(child.to_string(), json!(sha));
            }
            Ok(())
        }
        let mut tally = Tally { hash: Sha256::new(), files: Default::default(), count: 0, bytes: 0, path_bytes: 0 };
        visit(self, scope, "", &mut tally)?;
        Ok(json!({ "identity": hex(&tally.hash.finalize()), "files": tally.files }))
    }

    /// One `static_*` call; `None` for any other op.
    pub fn call(&self, op: &str, args: &Value) -> Option<CallResult<Value>> {
        let scope = args.get("root").and_then(Value::as_str).unwrap_or("");
        let child = args.get("path").and_then(Value::as_str).unwrap_or("");
        Some(match op {
            "static_read" => self.static_read(scope, child),
            "static_list" => self.static_list(scope, child),
            "static_identity" => self.static_identity(scope),
            "static_mkdir" => self.static_mkdir(scope, child),
            "static_write" => self.static_write(scope, child, args),
            _ => return None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, Scoped) {
        let dir = tempfile::tempdir().unwrap();
        let scoped = Scoped::new(&fs::canonicalize(dir.path()).unwrap());
        (dir, scoped)
    }

    #[test]
    fn it_reads_and_lists_the_granted_folder() {
        let (dir, scoped) = setup();
        fs::create_dir_all(dir.path().join("app/assets")).unwrap();
        fs::write(dir.path().join("app/index.html"), "<h1>hi</h1>").unwrap();
        fs::write(dir.path().join("app/assets/a.js"), "1").unwrap();
        let read = scoped.static_read("/workspace/app", "index.html").unwrap();
        assert_eq!(read["sha256"], read["revision"]);
        assert_eq!(B64.decode(read["data"].as_str().unwrap()).unwrap(), b"<h1>hi</h1>");
        let list = scoped.static_list("/workspace/app", "").unwrap();
        let names: Vec<&str> = list["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["assets", "index.html"]);
        let identity = scoped.static_identity("/workspace/app").unwrap();
        assert_eq!(identity["files"].as_object().unwrap().len(), 2);
        assert_eq!(scoped.static_identity("/workspace/app").unwrap()["identity"], identity["identity"]);
    }

    #[test]
    fn links_are_refused_at_every_level_and_nothing_leaves_the_folder() {
        let (dir, scoped) = setup();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret"), "secret").unwrap();
        fs::create_dir_all(dir.path().join("app")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret"), dir.path().join("app/file-link")).unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join("app/dir-link")).unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join("scope-link")).unwrap();
        assert_eq!(scoped.static_read("/workspace/app", "file-link").unwrap_err().code.as_deref(), Some("EACCES"));
        assert_eq!(scoped.static_read("/workspace/app", "dir-link/secret").unwrap_err().code.as_deref(), Some("EACCES"));
        assert_eq!(scoped.static_read("/workspace/scope-link", "secret").unwrap_err().code.as_deref(), Some("EACCES"));
        assert_eq!(scoped.static_mkdir("/workspace/app", "dir-link/made").unwrap_err().code.as_deref(), Some("EACCES"));
        let write = json!({ "text": "x", "expectedRevision": "absent" });
        assert_eq!(scoped.static_write("/workspace/app", "dir-link/new", &write).unwrap_err().code.as_deref(), Some("EACCES"));
        assert!(!outside.path().join("new").exists() && !outside.path().join("made").exists());
        // A link in the place of the file being replaced is refused, and the link's target is untouched.
        let replace = json!({ "text": "x", "expectedRevision": sha256_hex(b"secret") });
        assert_eq!(scoped.static_write("/workspace/app", "file-link", &replace).unwrap_err().code.as_deref(), Some("EACCES"));
        assert_eq!(fs::read_to_string(outside.path().join("secret")).unwrap(), "secret");
        for bad in ["../x", "a/../x", "/abs", "a\\b", "./x"] {
            assert_eq!(scoped.static_read("/workspace/app", bad).unwrap_err().code.as_deref(), Some("EACCES"), "{bad}");
        }
    }

    #[test]
    fn writes_need_a_revision_and_conflicts_say_what_is_there() {
        let (dir, scoped) = setup();
        fs::create_dir_all(dir.path().join("app")).unwrap();
        let no_revision = scoped.static_write("/workspace/app", "a.txt", &json!({ "text": "x" })).unwrap_err();
        assert_eq!(no_revision.code.as_deref(), Some("EINVAL"));
        let made = scoped.static_write("/workspace/app", "deep/a.txt", &json!({ "text": "one", "expectedRevision": "absent" }));
        assert_eq!(made.unwrap_err().code.as_deref(), Some("ENOENT"), "folders are made with static_mkdir");
        scoped.static_mkdir("/workspace/app", "deep").unwrap();
        let first = scoped.static_write("/workspace/app", "deep/a.txt", &json!({ "text": "one", "expectedRevision": "absent" })).unwrap();
        assert_eq!(first["revision"], json!(sha256_hex(b"one")));
        let again = scoped.static_write("/workspace/app", "deep/a.txt", &json!({ "text": "two", "expectedRevision": "absent" })).unwrap_err();
        assert_eq!(again.conflict.as_ref().unwrap()["code"], "exists");
        let stale = scoped.static_write("/workspace/app", "deep/a.txt", &json!({ "text": "two", "expectedRevision": sha256_hex(b"zero") })).unwrap_err();
        assert_eq!(stale.conflict.as_ref().unwrap()["currentHash"], json!(sha256_hex(b"one")));
        scoped.static_write("/workspace/app", "deep/a.txt", &json!({ "data": B64.encode("two"), "expectedRevision": sha256_hex(b"one") })).unwrap();
        assert_eq!(fs::read_to_string(dir.path().join("app/deep/a.txt")).unwrap(), "two");
        let leftovers = fs::read_dir(dir.path().join("app/deep")).unwrap().count();
        assert_eq!(leftovers, 1, "no staging file is left after a refused or finished write");
    }

    #[test]
    fn files_over_the_transport_limit_are_refused() {
        let (dir, scoped) = setup();
        fs::create_dir_all(dir.path().join("app")).unwrap();
        fs::write(dir.path().join("app/big"), vec![0u8; 600_000]).unwrap();
        assert_eq!(scoped.static_read("/workspace/app", "big").unwrap_err().code.as_deref(), Some("EFBIG"));
    }
}
