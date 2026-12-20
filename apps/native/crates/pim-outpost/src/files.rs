//! The files the space reads and writes: `stat`, `read`, `write` (conditional on the file's hash), `mkdir`, `rm`, `rename`, `readdir`, `find`, `grep`
//! and `edit`, under `/workspace`, which is the folder this computer grants. A port of the file calls of `services/computer/pim-computer.ts`.
//!
//! A path may name only what is under the granted folder, through `..` or a link. The path is resolved first (a link that stays inside is
//! followed, one that leaves is refused), then every open walks the resolved path one component at a time with `O_NOFOLLOW`, so a link swapped in
//! after the check is an error and not an escape.

use std::collections::VecDeque;
use std::ffi::{CString, OsStr, OsString};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::error::{CallError, CallResult};

/// The folder the space's file calls name; it is the granted root on this machine.
pub const WORKSPACE: &str = "/workspace";
/// The most bytes one read returns; larger files are read in parts.
pub const MAX_READ_BYTES: u64 = 1_048_576;
/// The largest file whose sha256 `stat` and `write` give.
pub const HASH_MAX_BYTES: u64 = 5 * 1_048_576;
const SNIFF_BYTES: usize = 8192;
const MAX_GREP_FILE_BYTES: u64 = 10_000_000;
const MAX_LINK_HOPS: usize = 40;

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Participating writes share one queue, so a hash check and the rename after it are one step against other writes through this program.
/// Programs run by a shell do not take part and may replace files at any time.
fn write_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

type Comps = Vec<OsString>;

/// The granted folder, and everything that may be done in it.
#[derive(Clone)]
pub struct Workspace {
    root: PathBuf,
}

impl Workspace {
    /// `root` must exist; it is made absolute and its own links are resolved once.
    pub fn new(root: impl AsRef<Path>) -> std::io::Result<Workspace> {
        Ok(Workspace { root: std::fs::canonicalize(root)? })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// `/workspace/a/b` as `["a", "b"]`, or a refusal for anything outside `/workspace`.
    pub fn relative(virtual_path: &str) -> Result<Comps, CallError> {
        if !virtual_path.starts_with('/') || virtual_path.contains('\0') {
            return Err(CallError::invalid(format!("{virtual_path} is not an absolute path under {WORKSPACE}")));
        }
        let mut stack: Vec<&str> = Vec::new();
        for part in virtual_path.split('/') {
            match part {
                "" | "." => {}
                ".." => {
                    stack.pop();
                }
                other => stack.push(other),
            }
        }
        match stack.split_first() {
            None => Err(CallError::new(format!("{virtual_path} is outside {WORKSPACE}"), "EACCES")),
            Some((first, rest)) if *first == "workspace" => Ok(rest.iter().map(OsString::from).collect()),
            Some(_) => Err(CallError::new(format!("{virtual_path} is outside {WORKSPACE}"), "EACCES")),
        }
    }

    /// A path on this machine as the space names it.
    pub fn virtual_of(&self, comps: &[OsString]) -> String {
        if comps.is_empty() {
            return WORKSPACE.to_string();
        }
        format!("{WORKSPACE}/{}", comps.iter().map(|c| c.to_string_lossy()).collect::<Vec<_>>().join("/"))
    }

    pub(crate) fn real(&self, comps: &[OsString]) -> PathBuf {
        comps.iter().fold(self.root.clone(), |p, c| p.join(c))
    }

    /// Resolves the links inside the folder. A link that leaves it is refused; what does not exist yet keeps its name, so a new file can be named.
    /// `follow_final` false keeps a link in the last place as it is, for what acts on the link itself (`rm`, `rename`, `stat` of a link).
    pub fn resolve(&self, virtual_path: &str, follow_final: bool) -> Result<Comps, CallError> {
        let requested = Self::relative(virtual_path)?;
        let mut resolved: Comps = Vec::new();
        let mut pending: VecDeque<OsString> = requested.into();
        let mut hops = 0;
        while let Some(part) = pending.pop_front() {
            let candidate = self.real(&resolved).join(&part);
            match std::fs::symlink_metadata(&candidate) {
                Ok(meta) if meta.file_type().is_symlink() => {
                    if pending.is_empty() && !follow_final {
                        resolved.push(part);
                        break;
                    }
                    hops += 1;
                    if hops > MAX_LINK_HOPS {
                        return Err(CallError::new(format!("ELOOP: too many levels of symbolic links '{virtual_path}'"), "ELOOP"));
                    }
                    let target = std::fs::read_link(&candidate).map_err(|e| CallError::from_io(&e, virtual_path))?;
                    let full = if target.is_absolute() { target } else { self.real(&resolved).join(target) };
                    let normal = lexical(&full);
                    let Ok(inside) = normal.strip_prefix(&self.root) else {
                        return Err(CallError::new(format!("{virtual_path} leads outside {WORKSPACE}"), "EACCES"));
                    };
                    let mut again: VecDeque<OsString> = inside.components().map(|c| c.as_os_str().to_os_string()).collect();
                    again.extend(pending.drain(..));
                    pending = again;
                    resolved.clear();
                }
                Ok(_) => resolved.push(part),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    resolved.push(part);
                    resolved.extend(pending.drain(..));
                    break;
                }
                Err(e) => return Err(CallError::from_io(&e, virtual_path)),
            }
        }
        Ok(resolved)
    }

    // ---- descriptor-relative access: every step refuses a link ----

    fn open_root(&self) -> std::io::Result<OwnedFd> {
        let path = c_path(self.root.as_os_str());
        // SAFETY: a valid NUL-terminated path; the returned descriptor is owned right away.
        let fd = unsafe { libc::open(path.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) };
        owned(fd)
    }

    /// The directory that holds `comps`' last component, opened by walking from the root without following a link.
    pub(crate) fn open_parent(&self, comps: &[OsString]) -> std::io::Result<(OwnedFd, OsString)> {
        let Some((last, dirs)) = comps.split_last() else { return Err(std::io::Error::from_raw_os_error(libc::EISDIR)) };
        let mut dir = self.open_root()?;
        for part in dirs {
            dir = open_at_dir(&dir, part)?;
        }
        Ok((dir, last.clone()))
    }

    fn open_dir(&self, comps: &[OsString]) -> std::io::Result<OwnedFd> {
        let mut dir = self.open_root()?;
        for part in comps {
            dir = open_at_dir(&dir, part)?;
        }
        Ok(dir)
    }

    pub(crate) fn open_file(&self, comps: &[OsString], flags: i32, mode: u32) -> std::io::Result<File> {
        let (parent, name) = self.open_parent(comps)?;
        open_at(&parent, &name, flags, mode)
    }

    // ---- the calls ----

    pub fn stat(&self, virtual_path: &str) -> CallResult {
        let comps = self.resolve(virtual_path, true)?;
        let io = |e: std::io::Error| CallError::from_io(&e, virtual_path);
        let file = if comps.is_empty() {
            None
        } else {
            Some(
                self.open_file(&comps, libc::O_RDONLY, 0)
                    .or_else(|e| if is_dir_error(&e) { Ok(self.open_dir_as_file(&comps)?) } else { Err(e) })
                    .map_err(io)?,
            )
        };
        let meta = match &file {
            Some(f) => f.metadata().map_err(io)?,
            None => std::fs::metadata(&self.root).map_err(io)?,
        };
        let is_link = Self::relative(virtual_path)
            .ok()
            .map(|c| std::fs::symlink_metadata(self.real(&c)).map(|m| m.file_type().is_symlink()).unwrap_or(false))
            .unwrap_or(false);
        let sha = match (&file, meta.is_file() && meta.len() <= HASH_MAX_BYTES) {
            (Some(f), true) => Some(sha256_file(f).map_err(io)?),
            _ => None,
        };
        Ok(json!({
            "name": comps.last().map(|c| c.to_string_lossy().into_owned()).unwrap_or_else(|| self.root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()),
            "inode": meta.ino(),
            "mode": meta.mode(),
            "mtime": mtime_ms(&meta),
            "size": meta.len(),
            "isFile": meta.is_file(),
            "isDirectory": meta.is_dir(),
            "isSymbolicLink": is_link,
            "sha256": sha,
        }))
    }

    fn open_dir_as_file(&self, comps: &[OsString]) -> std::io::Result<File> {
        Ok(File::from(self.open_dir(comps)?))
    }

    pub fn read(&self, virtual_path: &str, offset: u64, length: Option<u64>) -> CallResult {
        let comps = self.resolve(virtual_path, true)?;
        let io = |e: std::io::Error| CallError::from_io(&e, virtual_path);
        let mut file = self.open_file(&comps, libc::O_RDONLY, 0).map_err(io)?;
        let meta = file.metadata().map_err(io)?;
        if meta.is_dir() {
            return Err(CallError::new(format!("EISDIR: is a directory, read '{virtual_path}'"), "EISDIR"));
        }
        let size = meta.len();
        let want = length.unwrap_or(MAX_READ_BYTES).min(MAX_READ_BYTES).min(size.saturating_sub(offset));
        let mut buffer = vec![0u8; want as usize];
        if want > 0 {
            file.seek(SeekFrom::Start(offset)).map_err(io)?;
            let mut got = 0;
            while got < buffer.len() {
                match file.read(&mut buffer[got..]).map_err(io)? {
                    0 => break,
                    n => got += n,
                }
            }
            buffer.truncate(got);
        }
        Ok(json!({ "data": B64.encode(&buffer), "size": size }))
    }

    /// Writes a file: whole (replacing it atomically), appended, or taken from `from`, a file beside it that was written in parts. With
    /// `expected_hash` the write happens only if the file still has that sha256 (`"absent"`: only if it does not exist); otherwise it is a typed conflict.
    pub fn write(&self, args: &Value) -> CallResult {
        let virtual_path = str_arg(args, "path")?;
        let comps = self.resolve(virtual_path, true)?;
        let mode = args.get("mode").and_then(Value::as_u64).map(|m| (m & 0o777) as u32);
        if args.get("append").and_then(Value::as_bool) == Some(true) {
            let data = decode(args)?;
            let _guard = write_lock().lock().unwrap();
            let mut file = self
                .open_file(&comps, libc::O_WRONLY | libc::O_APPEND | libc::O_CREAT, mode.unwrap_or(0o666))
                .map_err(|e| CallError::from_io(&e, virtual_path))?;
            file.write_all(&data).map_err(|e| CallError::from_io(&e, virtual_path))?;
            return Ok(Value::Null);
        }
        let expected = match args.get("expectedHash") {
            None | Some(Value::Null) => None,
            Some(v) => Some(v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string())),
        };
        match args.get("from").and_then(Value::as_str) {
            Some(from) => {
                let temp = self.resolve(from, false)?;
                self.replace(virtual_path, &comps, Source::Temp(temp), expected.as_deref(), mode)
            }
            None => self.replace(virtual_path, &comps, Source::Data(decode(args)?), expected.as_deref(), mode),
        }
    }

    fn replace(&self, virtual_path: &str, comps: &[OsString], source: Source, expected: Option<&str>, mode: Option<u32>) -> CallResult {
        let io = |e: std::io::Error| CallError::from_io(&e, virtual_path);
        let _guard = write_lock().lock().unwrap();
        let (parent, name) = self.open_parent(comps).map_err(io)?;
        let (temp_parent, temp_name, data) = match source {
            Source::Data(data) => {
                let temp_name = OsString::from(format!(".{}.pim-{}", name.to_string_lossy(), uuid::Uuid::new_v4()));
                let mut file = open_at(&parent, &temp_name, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL, mode.unwrap_or(0o666)).map_err(io)?;
                let written = file.write_all(&data).and_then(|_| file.sync_all());
                if let Err(e) = written {
                    unlink_at(&parent, &temp_name, false);
                    return Err(io(e));
                }
                (dup(&parent).map_err(io)?, temp_name, Some(data))
            }
            Source::Temp(temp) => {
                let (tp, tn) = self.open_parent(&temp).map_err(io)?;
                (tp, tn, None)
            }
        };
        let outcome = (|| -> CallResult {
            let before = stat_at(&parent, &name).map_err(io)?;
            if let Some(before) = &before
                && before.st_mode & libc::S_IFMT == libc::S_IFDIR
            {
                return Err(CallError::new(format!("EISDIR: is a directory, open '{virtual_path}'"), "EISDIR"));
            }
            if let Some(expected) = expected {
                let now = before.as_ref();
                let size = now.map(|s| s.st_size as u64);
                let hash = match now {
                    Some(_) if size.unwrap_or(0) <= HASH_MAX_BYTES || expected != "absent" => {
                        let file = open_at(&parent, &name, libc::O_RDONLY, 0).map_err(io)?;
                        Some(sha256_file(&file).map_err(io)?)
                    }
                    _ => None,
                };
                let code = match now {
                    None if expected == "absent" => None,
                    None => Some("missing"),
                    Some(_) if expected == "absent" => Some("exists"),
                    Some(_) if hash.as_deref() == Some(expected) => None,
                    Some(_) => Some("hash_mismatch"),
                };
                if let Some(code) = code {
                    let conflict = json!({
                        "error": "conflict",
                        "code": code,
                        "path": virtual_path,
                        "expectedHash": expected,
                        "currentHash": hash,
                        "currentSize": size,
                        "currentMtime": now.map(|s| s.st_mtime as f64 * 1000.0 + s.st_mtime_nsec as f64 / 1e6),
                    });
                    let what = match code {
                        "exists" => "already exists",
                        "missing" => "is gone",
                        _ => "changed since it was read",
                    };
                    return Err(CallError::conflict(format!("{virtual_path} {what}"), conflict));
                }
            }
            if let Some(before) = &before {
                chmod_at(&temp_parent, &temp_name, before.st_mode & 0o7777).map_err(io)?;
            }
            let written = stat_at(&temp_parent, &temp_name)
                .map_err(io)?
                .ok_or_else(|| CallError::new(format!("{virtual_path}: the file to move into place is gone"), "ENOENT"))?;
            let size = written.st_size as u64;
            let hash = if size <= HASH_MAX_BYTES {
                Some(match &data {
                    Some(data) => sha256_hex(data),
                    None => sha256_file(&open_at(&temp_parent, &temp_name, libc::O_RDONLY, 0).map_err(io)?).map_err(io)?,
                })
            } else {
                None
            };
            rename_at(&temp_parent, &temp_name, &parent, &name).map_err(io)?;
            Ok(json!({ "path": virtual_path, "sha256": hash, "size": size, "mtime": written.st_mtime as f64 * 1000.0 + written.st_mtime_nsec as f64 / 1e6 }))
        })();
        if outcome.is_err() {
            unlink_at(&temp_parent, &temp_name, false);
        }
        outcome
    }

    pub fn mkdir(&self, virtual_path: &str, recursive: bool) -> CallResult {
        let comps = self.resolve(virtual_path, true)?;
        let io = |e: std::io::Error| CallError::from_io(&e, virtual_path);
        if comps.is_empty() {
            return if recursive { Ok(Value::Null) } else { Err(CallError::new(format!("EEXIST: file already exists, mkdir '{virtual_path}'"), "EEXIST")) };
        }
        let mut dir = self.open_root().map_err(io)?;
        for (index, part) in comps.iter().enumerate() {
            let last = index + 1 == comps.len();
            let name = c_path(part);
            // SAFETY: valid descriptor and component; mode 0o777 is narrowed by the umask as `mkdir` would.
            let made = unsafe { libc::mkdirat(dir.as_raw_fd(), name.as_ptr(), 0o777) };
            if made != 0 {
                let e = std::io::Error::last_os_error();
                let exists = e.raw_os_error() == Some(libc::EEXIST);
                if !(exists && (recursive || !last)) {
                    return Err(io(e));
                }
            }
            dir = open_at_dir(&dir, part).map_err(io)?;
        }
        Ok(Value::Null)
    }

    pub fn rm(&self, virtual_path: &str, recursive: bool, force: bool) -> CallResult {
        let comps = self.resolve(virtual_path, false)?;
        let io = |e: std::io::Error| CallError::from_io(&e, virtual_path);
        if comps.is_empty() {
            return Err(CallError::new(format!("{WORKSPACE} itself can't be deleted"), "EPERM"));
        }
        let (parent, name) = self.open_parent(&comps).map_err(io)?;
        match stat_at(&parent, &name).map_err(io)? {
            None if force => Ok(Value::Null),
            None => Err(CallError::new(format!("ENOENT: no such file or directory, rm '{virtual_path}'"), "ENOENT")),
            Some(st) if st.st_mode & libc::S_IFMT == libc::S_IFDIR => {
                if !recursive {
                    return Err(CallError::new(format!("EISDIR: is a directory, rm '{virtual_path}'"), "EISDIR"));
                }
                remove_tree(&parent, &name).map_err(io)?;
                Ok(Value::Null)
            }
            Some(_) => {
                unlink_checked(&parent, &name, false).map_err(io)?;
                Ok(Value::Null)
            }
        }
    }

    pub fn rename(&self, from: &str, to: &str) -> CallResult {
        let a = self.resolve(from, false)?;
        let b = self.resolve(to, false)?;
        if a.is_empty() || b.is_empty() {
            return Err(CallError::new(format!("{WORKSPACE} itself can't be moved"), "EPERM"));
        }
        let io = |e: std::io::Error| CallError::from_io(&e, from);
        let (pa, na) = self.open_parent(&a).map_err(io)?;
        let (pb, nb) = self.open_parent(&b).map_err(io)?;
        rename_at(&pa, &na, &pb, &nb).map_err(io)?;
        Ok(Value::Null)
    }

    pub fn readdir(&self, virtual_path: &str, args: &Value) -> CallResult {
        let comps = self.resolve(virtual_path, true)?;
        let folder = self.real(&comps);
        let io = |e: std::io::Error| CallError::from_io(&e, virtual_path);
        // The directory is opened without following a link first, so a swapped-in link is refused before anything is listed.
        self.open_dir(&comps).map_err(io)?;
        let mut names: Vec<OsString> = std::fs::read_dir(&folder).map_err(io)?.filter_map(|e| e.ok()).map(|e| e.file_name()).collect();
        names.sort();
        let mut entries = Vec::new();
        for name in page(names, args) {
            let full = folder.join(&name);
            let Ok(link) = std::fs::symlink_metadata(&full) else { continue };
            // A link's size and type are its target's, when it has one.
            let stat = if link.file_type().is_symlink() { std::fs::metadata(&full).unwrap_or_else(|_| link.clone()) } else { link.clone() };
            entries.push(json!({
                "name": name.to_string_lossy(),
                "parentPath": self.virtual_of(&comps),
                "size": if stat.is_dir() { 0 } else { stat.len() },
                "mtime": mtime_ms(&stat),
                "isFile": stat.is_file(),
                "isDirectory": stat.is_dir(),
                "isSymbolicLink": link.file_type().is_symlink(),
            }));
        }
        Ok(Value::Array(entries))
    }

    /// Everything under `folder`, depth first in name order, as paths relative to it. Excluded paths are skipped with everything below them;
    /// links are listed but not followed.
    fn walk(&self, folder: &[OsString], exclude: &[Regex]) -> Vec<WalkEntry> {
        let mut out = Vec::new();
        self.walk_into(folder, "", exclude, &mut out);
        out
    }

    fn walk_into(&self, folder: &[OsString], prefix: &str, exclude: &[Regex], out: &mut Vec<WalkEntry>) {
        let Ok(read) = std::fs::read_dir(self.real(folder)) else { return };
        let mut entries: Vec<(OsString, bool)> =
            read.filter_map(|e| e.ok()).map(|e| (e.file_name(), e.file_type().map(|t| t.is_dir()).unwrap_or(false))).collect();
        entries.sort();
        for (name, is_dir) in entries {
            let relative = if prefix.is_empty() { name.to_string_lossy().into_owned() } else { format!("{prefix}/{}", name.to_string_lossy()) };
            if exclude.iter().any(|g| g.is_match(&relative)) {
                continue;
            }
            let mut comps = folder.to_vec();
            comps.push(name);
            out.push(WalkEntry { relative: relative.clone(), comps: comps.clone(), directory: is_dir });
            if is_dir {
                self.walk_into(&comps, &relative, exclude, out);
            }
        }
    }

    pub fn find(&self, args: &Value) -> CallResult {
        let folder = self.resolve(args.get("path").and_then(Value::as_str).unwrap_or(WORKSPACE), true)?;
        let pattern = glob_pattern(args.get("pattern").and_then(Value::as_str).unwrap_or("**"))?;
        let exclude = globs(args.get("exclude"))?;
        let end =
            args.get("offset").and_then(Value::as_u64).unwrap_or(0).saturating_add(args.get("limit").and_then(Value::as_u64).unwrap_or(u64::MAX)) as usize;
        let mut found = Vec::new();
        for entry in self.walk(&folder, &exclude) {
            if !pattern.is_match(&entry.relative) {
                continue;
            }
            found.push(json!({ "path": self.virtual_of(&entry.comps), "type": if entry.directory { "dir" } else { "file" } }));
            if found.len() >= end {
                break;
            }
        }
        Ok(Value::Array(page(found, args)))
    }

    pub fn grep(&self, args: &Value) -> CallResult {
        let target = self.resolve(args.get("path").and_then(Value::as_str).unwrap_or(WORKSPACE), true)?;
        let query = args.get("query").and_then(Value::as_str).unwrap_or("");
        let ignore_case = args.get("ignoreCase").and_then(Value::as_bool) == Some(true);
        let source = if args.get("regex").and_then(Value::as_bool) == Some(true) { query.to_string() } else { regex::escape(query) };
        let matcher = regex::RegexBuilder::new(&source).case_insensitive(ignore_case).build().map_err(|e| CallError::invalid(format!("not a pattern: {e}")))?;
        let context = args.get("context").and_then(Value::as_u64).unwrap_or(0).min(10) as usize;
        let include = match args.get("include") {
            None | Some(Value::Null) => None,
            some => Some(globs(some)?),
        };
        let exclude = globs(args.get("exclude"))?;
        let end =
            args.get("offset").and_then(Value::as_u64).unwrap_or(0).saturating_add(args.get("limit").and_then(Value::as_u64).unwrap_or(u64::MAX)) as usize;
        let meta = std::fs::metadata(self.real(&target)).map_err(|e| CallError::from_io(&e, WORKSPACE))?;
        let files: Vec<Comps> = if meta.is_dir() {
            self.walk(&target, &exclude)
                .into_iter()
                .filter(|e| !e.directory && include.as_ref().is_none_or(|globs| globs.iter().any(|g| g.is_match(&e.relative))))
                .map(|e| e.comps)
                .collect()
        } else {
            vec![target]
        };
        let mut matches = Vec::new();
        for file in files {
            for found in self.grep_file(&file, &matcher, context) {
                let mut entry = json!({ "path": self.virtual_of(&file) });
                entry.as_object_mut().unwrap().extend(found.as_object().unwrap().clone());
                matches.push(entry);
            }
            if matches.len() >= end {
                break;
            }
        }
        Ok(Value::Array(page(matches, args)))
    }

    fn grep_file(&self, comps: &[OsString], matcher: &Regex, context: usize) -> Vec<Value> {
        let Ok(mut file) = self.open_file(comps, libc::O_RDONLY, 0) else { return vec![] };
        let Ok(meta) = file.metadata() else { return vec![] };
        if !meta.is_file() || meta.len() > MAX_GREP_FILE_BYTES {
            return vec![];
        }
        let mut bytes = Vec::new();
        if file.read_to_end(&mut bytes).is_err() || bytes[..bytes.len().min(SNIFF_BYTES)].contains(&0) {
            return vec![];
        }
        let text = String::from_utf8_lossy(&bytes);
        let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
        let mut found = Vec::new();
        for (index, line) in lines.iter().enumerate() {
            if !matcher.is_match(line) {
                continue;
            }
            let mut entry = json!({ "line": index + 1, "text": line });
            if context > 0 {
                let near: Vec<Value> = (index.saturating_sub(context)..=(index + context).min(lines.len() - 1))
                    .map(|n| json!({ "line": n + 1, "text": lines[n], "isMatch": matcher.is_match(lines[n]) }))
                    .collect();
                entry["context"] = Value::Array(near);
            }
            found.push(entry);
        }
        found
    }

    /// Replaces text in a file: `old` must occur once (or `replaceAll`), and with `expectedHash` the file must not have changed since it was read.
    pub fn edit(&self, args: &Value) -> CallResult {
        let path = str_arg(args, "path")?;
        let old = str_arg(args, "old")?;
        let new = args.get("new").and_then(Value::as_str).unwrap_or("");
        if old.is_empty() {
            return Err(CallError::invalid("old must be the text to replace"));
        }
        let current = self.read(path, 0, Some(MAX_READ_BYTES))?;
        let size = current["size"].as_u64().unwrap_or(0);
        if size > MAX_READ_BYTES {
            return Err(CallError::new(format!("{path} is too large to edit in one call"), "EFBIG"));
        }
        let bytes = B64.decode(current["data"].as_str().unwrap_or("")).unwrap_or_default();
        let text = String::from_utf8(bytes.clone()).map_err(|_| CallError::invalid(format!("{path} is not text")))?;
        let count = text.matches(old).count();
        if count == 0 {
            return Err(CallError::new(format!("the text to replace was not found in {path}"), "ENOMATCH"));
        }
        let all = args.get("replaceAll").and_then(Value::as_bool) == Some(true);
        if count > 1 && !all {
            return Err(CallError::new(format!("the text to replace occurs {count} times in {path}; make it unique or set replaceAll"), "EAMBIGUOUS"));
        }
        let edited = if all { text.replace(old, new) } else { text.replacen(old, new, 1) };
        // The edit is conditional on the file as it was read, unless the caller names another version.
        let expected = args.get("expectedHash").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| sha256_hex(&bytes));
        self.write(&json!({ "path": path, "data": B64.encode(edited.as_bytes()), "expectedHash": expected }))
    }
}

enum Source {
    Data(Vec<u8>),
    Temp(Comps),
}

struct WalkEntry {
    relative: String,
    comps: Comps,
    directory: bool,
}

fn str_arg<'a>(args: &'a Value, key: &str) -> Result<&'a str, CallError> {
    args.get(key).and_then(Value::as_str).ok_or_else(|| CallError::invalid(format!("{key} must be a string")))
}

fn decode(args: &Value) -> Result<Vec<u8>, CallError> {
    B64.decode(args.get("data").and_then(Value::as_str).unwrap_or("")).map_err(|_| CallError::invalid("data must be base64"))
}

fn page<T>(items: Vec<T>, args: &Value) -> Vec<T> {
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let limit = args.get("limit").and_then(Value::as_u64).map(|l| l as usize).unwrap_or(usize::MAX);
    items.into_iter().skip(offset).take(limit).collect()
}

/// A glob as the tools read it: `*` within a segment, `**` across them, `?` one character.
pub fn glob_pattern(glob: &str) -> Result<Regex, CallError> {
    let chars: Vec<char> = glob.chars().collect();
    let mut source = String::from("^");
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' if chars.get(i + 1) == Some(&'*') => {
                i += 1;
                if chars.get(i + 1) == Some(&'/') {
                    i += 1;
                    source.push_str("(?:.*/)?");
                } else {
                    source.push_str(".*");
                }
            }
            '*' => source.push_str("[^/]*"),
            '?' => source.push_str("[^/]"),
            c => source.push_str(&regex::escape(&c.to_string())),
        }
        i += 1;
    }
    source.push('$');
    Regex::new(&source).map_err(|e| CallError::invalid(format!("not a glob: {e}")))
}

fn globs(value: Option<&Value>) -> Result<Vec<Regex>, CallError> {
    match value {
        None | Some(Value::Null) => Ok(vec![]),
        Some(Value::Array(list)) => list.iter().map(|g| glob_pattern(g.as_str().unwrap_or(""))).collect(),
        Some(other) => Ok(vec![glob_pattern(other.as_str().unwrap_or(""))?]),
    }
}

fn mtime_ms(meta: &std::fs::Metadata) -> f64 {
    meta.mtime() as f64 * 1000.0 + meta.mtime_nsec() as f64 / 1e6
}

/// Normalizes `.` and `..` without touching the filesystem.
fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn is_dir_error(e: &std::io::Error) -> bool {
    e.raw_os_error() == Some(libc::EISDIR)
}

fn c_path(name: &OsStr) -> CString {
    CString::new(name.as_bytes().to_vec()).unwrap_or_else(|_| CString::new("?").unwrap())
}

fn owned(fd: i32) -> std::io::Result<OwnedFd> {
    if fd < 0 {
        let e = std::io::Error::last_os_error();
        // A link where a folder or file was resolved means one was swapped in after the check.
        return Err(if e.raw_os_error() == Some(libc::ELOOP) { std::io::Error::from_raw_os_error(libc::EACCES) } else { e });
    }
    // SAFETY: `fd` is a fresh, valid descriptor nobody else owns.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

fn dup(fd: &OwnedFd) -> std::io::Result<OwnedFd> {
    fd.try_clone()
}

fn open_at(parent: &OwnedFd, name: &OsStr, flags: i32, mode: u32) -> std::io::Result<File> {
    let cname = c_path(name);
    // SAFETY: valid descriptor and NUL-terminated name; O_NOFOLLOW keeps a final link from being followed.
    let fd = unsafe { libc::openat(parent.as_raw_fd(), cname.as_ptr(), flags | libc::O_NOFOLLOW | libc::O_CLOEXEC, mode as libc::c_uint) };
    owned(fd).map(File::from)
}

fn stat_at(parent: &OwnedFd, name: &OsStr) -> std::io::Result<Option<libc::stat>> {
    let cname = c_path(name);
    // SAFETY: as in `lstat_at`.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstatat(parent.as_raw_fd(), cname.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } == 0 {
        Ok(Some(st))
    } else {
        let e = std::io::Error::last_os_error();
        if e.kind() == std::io::ErrorKind::NotFound { Ok(None) } else { Err(e) }
    }
}

fn chmod_at(parent: &OwnedFd, name: &OsStr, mode: u32) -> std::io::Result<()> {
    let file = open_at(parent, name, libc::O_RDONLY, 0)?;
    // SAFETY: `file` is an open descriptor.
    if unsafe { libc::fchmod(file.as_raw_fd(), mode as libc::mode_t) } == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

fn rename_at(from_dir: &OwnedFd, from: &OsStr, to_dir: &OwnedFd, to: &OsStr) -> std::io::Result<()> {
    let (a, b) = (c_path(from), c_path(to));
    // SAFETY: valid descriptors and NUL-terminated names.
    if unsafe { libc::renameat(from_dir.as_raw_fd(), a.as_ptr(), to_dir.as_raw_fd(), b.as_ptr()) } == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

fn unlink_checked(parent: &OwnedFd, name: &OsStr, directory: bool) -> std::io::Result<()> {
    let cname = c_path(name);
    // SAFETY: valid descriptor and name.
    let rc = unsafe { libc::unlinkat(parent.as_raw_fd(), cname.as_ptr(), if directory { libc::AT_REMOVEDIR } else { 0 }) };
    if rc == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

fn unlink_at(parent: &OwnedFd, name: &OsStr, directory: bool) {
    let _ = unlink_checked(parent, name, directory);
}

/// Removes a directory and what is in it, walking by descriptor so a link inside is removed as a link and never followed out.
fn remove_tree(parent: &OwnedFd, name: &OsStr) -> std::io::Result<()> {
    let dir = open_at_dir(parent, name)?;
    for entry in std::fs::read_dir(format!("/dev/fd/{}", dir.as_raw_fd())).or_else(|_| std::fs::read_dir(format!("/proc/self/fd/{}", dir.as_raw_fd())))? {
        let entry = entry?;
        let child = entry.file_name();
        match stat_at(&dir, &child)? {
            Some(st) if st.st_mode & libc::S_IFMT == libc::S_IFDIR => remove_tree(&dir, &child)?,
            Some(_) => unlink_checked(&dir, &child, false)?,
            None => {}
        }
    }
    unlink_checked(parent, name, true)
}

/// Opens a folder without following a link. A link where a folder was resolved (`ENOTDIR` or `ELOOP`, by system) means one was swapped in
/// after the check, which is refused as leaving the workspace; a plain file there is still `ENOTDIR`.
fn open_at_dir(parent: &OwnedFd, name: &OsStr) -> std::io::Result<OwnedFd> {
    let cname = c_path(name);
    // SAFETY: valid descriptor and name.
    let fd = unsafe { libc::openat(parent.as_raw_fd(), cname.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
    if fd < 0 {
        let e = std::io::Error::last_os_error();
        if matches!(e.raw_os_error(), Some(libc::ENOTDIR) | Some(libc::ELOOP))
            && let Ok(Some(st)) = stat_at(parent, name)
            && st.st_mode & libc::S_IFMT == libc::S_IFLNK
        {
            return Err(std::io::Error::from_raw_os_error(libc::EACCES));
        }
        return Err(e);
    }
    owned(fd)
}

fn sha256_file(file: &File) -> std::io::Result<String> {
    let mut file = file.try_clone()?;
    file.seek(SeekFrom::Start(0))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
    }
    Ok(hex(&hasher.finalize()))
}

/// The names of the writes in progress, for tests of the temp-file hygiene.
pub fn leftover_temp_files(folder: &Path) -> Vec<OsString> {
    let mut found: Vec<OsString> = std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name())
        .filter(|n| n.as_bytes().windows(5).any(|w| w == b".pim-"))
        .collect();
    found.sort();
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn workspace() -> (tempfile::TempDir, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("pim");
        std::fs::create_dir(&root).unwrap();
        let ws = Workspace::new(&root).unwrap();
        (dir, ws)
    }

    fn put(ws: &Workspace, path: &str, text: &str) -> Value {
        let parent = path.rsplit_once('/').map(|(p, _)| p).filter(|p| !p.is_empty() && *p != "/workspace");
        if let Some(parent) = parent {
            ws.mkdir(parent, true).unwrap();
        }
        ws.write(&json!({ "path": path, "data": B64.encode(text) })).unwrap()
    }

    fn text_of(ws: &Workspace, path: &str) -> String {
        let r = ws.read(path, 0, None).unwrap();
        String::from_utf8(B64.decode(r["data"].as_str().unwrap()).unwrap()).unwrap()
    }

    #[test]
    fn paths_must_be_under_workspace() {
        assert_eq!(Workspace::relative("/workspace/a/../b").unwrap(), vec![OsString::from("b")]);
        assert_eq!(Workspace::relative("/workspace").unwrap(), Vec::<OsString>::new());
        for bad in ["/etc/passwd", "/workspace/../etc", "/workspacex/a", "relative/path", "/workspace/a\0b"] {
            assert!(Workspace::relative(bad).is_err(), "{bad}");
        }
        assert_eq!(Workspace::relative("/workspace/../etc").unwrap_err().code.as_deref(), Some("EACCES"));
        assert_eq!(Workspace::relative("nope").unwrap_err().code.as_deref(), Some("EINVAL"));
    }

    #[test]
    fn writes_create_parent_free_files_and_report_the_new_state() {
        let (_dir, ws) = workspace();
        ws.mkdir("/workspace/notes", true).unwrap();
        let written = put(&ws, "/workspace/notes/a.txt", "hello");
        assert_eq!(written["sha256"], sha256_hex(b"hello"));
        assert_eq!(written["size"], 5);
        assert_eq!(written["path"], "/workspace/notes/a.txt");
        let stat = ws.stat("/workspace/notes/a.txt").unwrap();
        assert_eq!((stat["isFile"].clone(), stat["size"].clone(), stat["sha256"].clone()), (json!(true), json!(5), json!(sha256_hex(b"hello"))));
        assert_eq!(text_of(&ws, "/workspace/notes/a.txt"), "hello");
        let part = ws.read("/workspace/notes/a.txt", 1, Some(3)).unwrap();
        assert_eq!(B64.decode(part["data"].as_str().unwrap()).unwrap(), b"ell");
        assert_eq!(part["size"], 5);
        assert!(leftover_temp_files(&ws.root().join("notes")).is_empty());
    }

    #[test]
    fn a_conditional_write_loses_with_a_typed_conflict_when_the_file_changed() {
        let (_dir, ws) = workspace();
        let first = put(&ws, "/workspace/a.txt", "v1");
        let hash = first["sha256"].as_str().unwrap().to_string();
        // Someone else changes it.
        std::fs::write(ws.root().join("a.txt"), "v2 from elsewhere").unwrap();
        let err = ws.write(&json!({ "path": "/workspace/a.txt", "data": B64.encode("mine"), "expectedHash": hash })).unwrap_err();
        assert_eq!(err.code.as_deref(), Some("conflict"));
        let conflict = err.conflict.unwrap();
        assert_eq!(conflict["code"], "hash_mismatch");
        assert_eq!(conflict["expectedHash"], hash);
        assert_eq!(conflict["currentHash"], sha256_hex(b"v2 from elsewhere"));
        assert_eq!(conflict["currentSize"], 17);
        assert_eq!(text_of(&ws, "/workspace/a.txt"), "v2 from elsewhere", "the loser changed nothing");
        assert!(leftover_temp_files(ws.root()).is_empty(), "and left no temp file");
        // With the current hash it goes through.
        let current = sha256_hex(b"v2 from elsewhere");
        ws.write(&json!({ "path": "/workspace/a.txt", "data": B64.encode("mine"), "expectedHash": current })).unwrap();
        assert_eq!(text_of(&ws, "/workspace/a.txt"), "mine");
    }

    #[test]
    fn absent_means_create_only_and_missing_means_gone() {
        let (_dir, ws) = workspace();
        ws.write(&json!({ "path": "/workspace/new.txt", "data": B64.encode("a"), "expectedHash": "absent" })).unwrap();
        let err = ws.write(&json!({ "path": "/workspace/new.txt", "data": B64.encode("b"), "expectedHash": "absent" })).unwrap_err();
        assert_eq!(err.conflict.unwrap()["code"], "exists");
        let err = ws.write(&json!({ "path": "/workspace/ghost.txt", "data": B64.encode("b"), "expectedHash": sha256_hex(b"x") })).unwrap_err();
        let conflict = err.conflict.unwrap();
        assert_eq!(conflict["code"], "missing");
        assert_eq!(conflict["currentHash"], Value::Null);
        assert!(!ws.root().join("ghost.txt").exists());
    }

    #[test]
    fn a_chunked_transfer_lands_whole_under_the_same_condition() {
        let (_dir, ws) = workspace();
        let data: Vec<u8> = (0..=255u8).cycle().take(3000).collect();
        ws.mkdir("/workspace/up", true).unwrap();
        let temp = "/workspace/up/.big.bin.part";
        ws.write(&json!({ "path": temp, "data": "", "append": true })).unwrap();
        for chunk in data.chunks(1024) {
            ws.write(&json!({ "path": temp, "data": B64.encode(chunk), "append": true })).unwrap();
        }
        let done = ws.write(&json!({ "path": "/workspace/up/big.bin", "from": temp, "expectedHash": "absent" })).unwrap();
        assert_eq!(done["sha256"], sha256_hex(&data));
        assert_eq!(std::fs::read(ws.root().join("up/big.bin")).unwrap(), data);
        assert!(!ws.root().join("up/.big.bin.part").exists(), "the part file moved into place");
        // A second transfer onto it with the first's hash is a conflict, and the part is cleaned up.
        ws.write(&json!({ "path": temp, "data": B64.encode("zz"), "append": true })).unwrap();
        let err = ws.write(&json!({ "path": "/workspace/up/big.bin", "from": temp, "expectedHash": "absent" })).unwrap_err();
        assert_eq!(err.conflict.unwrap()["code"], "exists");
        assert!(!ws.root().join("up/.big.bin.part").exists());
        assert_eq!(std::fs::read(ws.root().join("up/big.bin")).unwrap(), data);
    }

    #[test]
    fn replacing_keeps_the_files_mode() {
        use std::os::unix::fs::PermissionsExt;
        let (_dir, ws) = workspace();
        ws.write(&json!({ "path": "/workspace/run.sh", "data": B64.encode("#!/bin/sh\n"), "mode": 0o755 })).unwrap();
        put(&ws, "/workspace/run.sh", "#!/bin/sh\necho hi\n");
        assert_eq!(std::fs::metadata(ws.root().join("run.sh")).unwrap().permissions().mode() & 0o777, 0o755);
    }

    #[test]
    fn a_link_that_stays_inside_is_followed_and_one_that_leaves_is_refused() {
        let (dir, ws) = workspace();
        put(&ws, "/workspace/real.txt", "inside");
        std::fs::write(dir.path().join("secret.txt"), "outside").unwrap();
        symlink(ws.root().join("real.txt"), ws.root().join("good-link")).unwrap();
        symlink("real.txt", ws.root().join("relative-link")).unwrap();
        symlink(dir.path().join("secret.txt"), ws.root().join("bad-link")).unwrap();
        symlink("../secret.txt", ws.root().join("bad-relative")).unwrap();
        symlink(dir.path(), ws.root().join("bad-dir")).unwrap();
        assert_eq!(text_of(&ws, "/workspace/good-link"), "inside");
        assert_eq!(text_of(&ws, "/workspace/relative-link"), "inside");
        for bad in ["/workspace/bad-link", "/workspace/bad-relative", "/workspace/bad-dir/secret.txt"] {
            let err = ws.read(bad, 0, None).unwrap_err();
            assert_eq!(err.code.as_deref(), Some("EACCES"), "{bad}: {err}");
        }
        // Writing through a link that leaves must not create or change anything outside.
        let err = ws.write(&json!({ "path": "/workspace/bad-link", "data": B64.encode("pwned") })).unwrap_err();
        assert_eq!(err.code.as_deref(), Some("EACCES"));
        assert_eq!(std::fs::read_to_string(dir.path().join("secret.txt")).unwrap(), "outside");
        assert!(ws.stat("/workspace/good-link").unwrap()["isSymbolicLink"].as_bool().unwrap());
        // A link to itself ends in ELOOP, not a hang.
        symlink("loop", ws.root().join("loop")).unwrap();
        assert_eq!(ws.read("/workspace/loop", 0, None).unwrap_err().code.as_deref(), Some("ELOOP"));
    }

    #[test]
    fn a_link_swapped_in_after_the_check_is_an_error_not_an_escape() {
        let (dir, ws) = workspace();
        std::fs::write(dir.path().join("secret.txt"), "outside").unwrap();
        ws.mkdir("/workspace/sub", true).unwrap();
        put(&ws, "/workspace/sub/f.txt", "inside");
        let comps = ws.resolve("/workspace/sub/f.txt", true).unwrap();
        // Between resolving and opening, `sub` is replaced by a link out.
        std::fs::remove_dir_all(ws.root().join("sub")).unwrap();
        symlink(dir.path(), ws.root().join("sub")).unwrap();
        let err = ws.open_file(&comps, libc::O_RDONLY, 0).unwrap_err();
        assert_eq!(err.raw_os_error(), Some(libc::EACCES));
        // The final component too.
        std::fs::remove_file(ws.root().join("sub")).unwrap();
        std::fs::create_dir(ws.root().join("sub")).unwrap();
        symlink(dir.path().join("secret.txt"), ws.root().join("sub/f.txt")).unwrap();
        assert_eq!(ws.open_file(&comps, libc::O_RDONLY, 0).unwrap_err().raw_os_error(), Some(libc::EACCES));
    }

    #[test]
    fn rm_and_rename_act_on_the_link_not_what_it_points_at() {
        let (dir, ws) = workspace();
        std::fs::write(dir.path().join("keep.txt"), "mine").unwrap();
        symlink(dir.path().join("keep.txt"), ws.root().join("l")).unwrap();
        ws.rm("/workspace/l", false, false).unwrap();
        assert!(std::fs::symlink_metadata(ws.root().join("l")).is_err());
        assert_eq!(std::fs::read_to_string(dir.path().join("keep.txt")).unwrap(), "mine");
        // A directory link inside a tree is removed as a link: its target survives a recursive delete.
        std::fs::create_dir(dir.path().join("outside-dir")).unwrap();
        std::fs::write(dir.path().join("outside-dir/precious"), "x").unwrap();
        ws.mkdir("/workspace/tree/deeper", true).unwrap();
        symlink(dir.path().join("outside-dir"), ws.root().join("tree/deeper/out")).unwrap();
        ws.rm("/workspace/tree", true, false).unwrap();
        assert!(!ws.root().join("tree").exists());
        assert!(dir.path().join("outside-dir/precious").exists());
        put(&ws, "/workspace/a.txt", "a");
        ws.rename("/workspace/a.txt", "/workspace/b.txt").unwrap();
        assert_eq!(text_of(&ws, "/workspace/b.txt"), "a");
    }

    #[test]
    fn the_workspace_root_cannot_be_deleted_or_moved_and_directories_need_recursive() {
        let (_dir, ws) = workspace();
        assert_eq!(ws.rm("/workspace", true, true).unwrap_err().code.as_deref(), Some("EPERM"));
        assert_eq!(ws.rename("/workspace", "/workspace/x").unwrap_err().code.as_deref(), Some("EPERM"));
        ws.mkdir("/workspace/d", false).unwrap();
        assert_eq!(ws.mkdir("/workspace/d", false).unwrap_err().code.as_deref(), Some("EEXIST"));
        ws.mkdir("/workspace/d", true).unwrap();
        assert_eq!(ws.rm("/workspace/d", false, false).unwrap_err().code.as_deref(), Some("EISDIR"));
        assert_eq!(ws.rm("/workspace/none", false, false).unwrap_err().code.as_deref(), Some("ENOENT"));
        ws.rm("/workspace/none", false, true).unwrap();
        ws.rm("/workspace/d", true, false).unwrap();
    }

    #[test]
    fn readdir_find_and_grep_see_names_in_order() {
        let (_dir, ws) = workspace();
        put(&ws, "/workspace/src/main.rs", "fn main() {\n    println!(\"Hello\");\n}\n");
        put(&ws, "/workspace/src/lib.rs", "pub fn hello() {}\n");
        put(&ws, "/workspace/README.md", "Hello world\r\nsecond\r\n");
        put(&ws, "/workspace/node_modules/x/index.js", "hello\n");
        ws.write(&json!({ "path": "/workspace/bin.dat", "data": B64.encode([0u8, 1, 2, b'h', b'e', b'l', b'l', b'o']) })).unwrap();

        let list = ws.readdir("/workspace", &json!({})).unwrap();
        let names: Vec<&str> = list.as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["README.md", "bin.dat", "node_modules", "src"]);
        assert_eq!(list[3]["isDirectory"], true);
        assert_eq!(list[3]["size"], 0);
        assert_eq!(list[3]["parentPath"], "/workspace");
        let page = ws.readdir("/workspace", &json!({ "offset": 1, "limit": 2 })).unwrap();
        assert_eq!(page.as_array().unwrap().len(), 2);

        let rs = ws.find(&json!({ "pattern": "**/*.rs" })).unwrap();
        assert_eq!(rs, json!([{ "path": "/workspace/src/lib.rs", "type": "file" }, { "path": "/workspace/src/main.rs", "type": "file" }]));
        let excluded = ws.find(&json!({ "pattern": "**/*.js", "exclude": ["node_modules"] })).unwrap();
        assert_eq!(excluded, json!([]));
        assert_eq!(ws.find(&json!({ "pattern": "**/*.js" })).unwrap().as_array().unwrap().len(), 1);
        assert_eq!(ws.find(&json!({ "pattern": "*", "limit": 1 })).unwrap().as_array().unwrap().len(), 1);

        let hits = ws.grep(&json!({ "query": "hello", "ignoreCase": true, "exclude": ["node_modules"] })).unwrap();
        let hit_paths: Vec<&str> = hits.as_array().unwrap().iter().map(|h| h["path"].as_str().unwrap()).collect();
        assert_eq!(hit_paths, ["/workspace/README.md", "/workspace/src/lib.rs", "/workspace/src/main.rs"], "the binary file is skipped");
        assert_eq!(hits[0]["line"], 1);
        assert_eq!(hits[0]["text"], "Hello world", "CRLF is not part of the line");
        let case = ws.grep(&json!({ "query": "hello" })).unwrap();
        assert_eq!(case.as_array().unwrap().len(), 2, "case matters unless asked: lib.rs and the module file");
        let ctx = ws.grep(&json!({ "query": "println", "context": 1, "path": "/workspace/src/main.rs" })).unwrap();
        assert_eq!(ctx[0]["context"].as_array().unwrap().len(), 3);
        assert_eq!(ctx[0]["context"][1]["isMatch"], true);
        assert_eq!(ctx[0]["context"][0]["isMatch"], false);
        let re = ws.grep(&json!({ "query": "fn \\w+\\(\\)", "regex": true, "include": "**/*.rs" })).unwrap();
        assert_eq!(re.as_array().unwrap().len(), 2);
        let literal = ws.grep(&json!({ "query": "fn main()" })).unwrap();
        assert_eq!(literal.as_array().unwrap().len(), 1, "a plain query is literal, parentheses and all");
        assert!(ws.grep(&json!({ "query": "(", "regex": true })).is_err());
    }

    #[test]
    fn globs_follow_the_tools_rules() {
        let g = |p: &str, s: &str| glob_pattern(p).unwrap().is_match(s);
        assert!(g("*.rs", "a.rs") && !g("*.rs", "src/a.rs"));
        assert!(g("**/*.rs", "a.rs") && g("**/*.rs", "src/deep/a.rs"));
        assert!(g("src/**", "src/a/b") && g("a?c", "abc") && !g("a?c", "a/c"));
        assert!(g("a.b", "a.b") && !g("a.b", "axb"), "a dot is a dot");
    }

    #[test]
    fn edit_replaces_one_occurrence_and_refuses_ambiguity() {
        let (_dir, ws) = workspace();
        put(&ws, "/workspace/e.txt", "alpha beta alpha");
        let err = ws.edit(&json!({ "path": "/workspace/e.txt", "old": "alpha", "new": "A" })).unwrap_err();
        assert_eq!(err.code.as_deref(), Some("EAMBIGUOUS"));
        ws.edit(&json!({ "path": "/workspace/e.txt", "old": "beta", "new": "B" })).unwrap();
        assert_eq!(text_of(&ws, "/workspace/e.txt"), "alpha B alpha");
        ws.edit(&json!({ "path": "/workspace/e.txt", "old": "alpha", "new": "A", "replaceAll": true })).unwrap();
        assert_eq!(text_of(&ws, "/workspace/e.txt"), "A B A");
        assert_eq!(ws.edit(&json!({ "path": "/workspace/e.txt", "old": "zzz", "new": "q" })).unwrap_err().code.as_deref(), Some("ENOMATCH"));
        let stale = ws.edit(&json!({ "path": "/workspace/e.txt", "old": "B", "new": "C", "expectedHash": sha256_hex(b"old content") })).unwrap_err();
        assert_eq!(stale.conflict.unwrap()["code"], "hash_mismatch");
    }

    #[test]
    fn errors_name_the_space_path_and_a_node_style_code() {
        let (_dir, ws) = workspace();
        let err = ws.read("/workspace/missing.txt", 0, None).unwrap_err();
        assert_eq!(err.code.as_deref(), Some("ENOENT"));
        assert!(err.message.contains("/workspace/missing.txt"), "{}", err.message);
        assert!(!err.message.contains(ws.root().to_str().unwrap()), "this machine's path is not leaked");
        ws.mkdir("/workspace/d", false).unwrap();
        assert_eq!(ws.read("/workspace/d", 0, None).unwrap_err().code.as_deref(), Some("EISDIR"));
        assert_eq!(ws.write(&json!({ "path": "/workspace/d", "data": "" })).unwrap_err().code.as_deref(), Some("EISDIR"));
        assert_eq!(ws.write(&json!({ "path": "/workspace/x", "data": "!!not base64!!" })).unwrap_err().code.as_deref(), Some("EINVAL"));
    }
}
