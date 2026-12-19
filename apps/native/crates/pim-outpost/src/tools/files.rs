//! The file calls of the Outpost protocol: `stat`, `read`, `write`, `mkdir`, `rm`, `rename`, `readdir`, `find`, `grep`,
//! their scoped `static_*` cousins for app folders, and `skills_list`. They answer in the shapes `pim-computer.ts`
//! does (the server's `ComputerWorkspace` reads them), with the same conditional-write rules: a write that names the
//! version it expects (`expectedHash`, or `"absent"` for a new file) happens whole or not at all, and a version that
//! moved is a `conflict` that says what the file is now.
//!
//! Plain calls follow links but only inside the root. Scoped calls (an app's folder) follow no link at all: each part
//! of the path is opened relative to the one before it with `O_NOFOLLOW`.

use std::collections::HashMap;
use std::ffi::CString;
use std::fs::{File, Metadata};
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use regex::{Regex, RegexBuilder};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::error::{CallError, CallResult, from_io};
use crate::paths::{self, WORKSPACE};

/// A file larger than this is reported without its hash (and a write over it is not hashed).
pub const HASH_MAX_BYTES: u64 = 5 * 1_048_576;
/// The most bytes one read returns; larger files are read in parts.
pub const MAX_READ_BYTES: u64 = 1_048_576;
const APP_FILE_LIMIT: u64 = 524_288;
const SNIFF_BYTES: usize = 8192;
const MAX_GREP_FILE_BYTES: u64 = 10_000_000;

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn mtime_ms(meta: &Metadata) -> f64 {
    meta.mtime() as f64 * 1000.0 + (meta.mtime_nsec() as f64 / 1_000_000.0)
}

fn arg_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn arg_u64(args: &Value, key: &str) -> Option<u64> {
    args.get(key).and_then(|v| v.as_u64().or_else(|| v.as_f64().filter(|f| *f >= 0.0).map(|f| f as u64)))
}

/// One write at a time per target, across every connection of this process. Shell programs do not take part.
fn write_lock(target: &Path) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let mut map = LOCKS.get_or_init(Default::default).lock().unwrap();
    if map.len() > 4096 {
        map.retain(|_, lock| Arc::strong_count(lock) > 1);
    }
    map.entry(target.to_path_buf()).or_default().clone()
}

pub struct Files {
    root: PathBuf,
}

impl Files {
    /// `root` is the folder `/workspace` names; it is made if it is not there.
    pub fn new(root: &Path) -> std::io::Result<Files> {
        std::fs::create_dir_all(root)?;
        Ok(Files { root: std::fs::canonicalize(root)? })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn local(&self, virtual_path: &str) -> CallResult<PathBuf> {
        paths::local(&self.root, virtual_path)
    }

    fn virtual_of(&self, path: &Path) -> String {
        paths::virtual_of(&self.root, path)
    }

    // ---- plain calls ----

    pub fn stat(&self, args: &Value) -> CallResult {
        let at = arg_str(args, "path").unwrap_or(WORKSPACE);
        let file = self.local(at)?;
        let meta = std::fs::metadata(&file).map_err(|e| from_io(&e, "stat", at))?;
        let link = std::fs::symlink_metadata(&file).map_err(|e| from_io(&e, "lstat", at))?;
        let sha256 =
            if meta.is_file() && meta.len() <= HASH_MAX_BYTES { Some(sha256_hex(&std::fs::read(&file).map_err(|e| from_io(&e, "open", at))?)) } else { None };
        Ok(json!({
            "name": file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
            "inode": meta.ino(),
            "mode": meta.mode(),
            "mtime": mtime_ms(&meta),
            "size": meta.len(),
            "isFile": meta.is_file(),
            "isDirectory": meta.is_dir(),
            "isSymbolicLink": link.file_type().is_symlink(),
            "sha256": sha256,
        }))
    }

    pub fn read(&self, args: &Value) -> CallResult {
        let at = arg_str(args, "path").unwrap_or(WORKSPACE);
        let file = self.local(at)?;
        let offset = arg_u64(args, "offset").unwrap_or(0);
        let length = arg_u64(args, "length").unwrap_or(MAX_READ_BYTES).min(MAX_READ_BYTES);
        let mut handle = File::open(&file).map_err(|e| from_io(&e, "open", at))?;
        let meta = handle.metadata().map_err(|e| from_io(&e, "fstat", at))?;
        if meta.is_dir() {
            return Err(CallError::new(format!("EISDIR: is a directory, read '{at}'"), "EISDIR"));
        }
        let size = meta.len();
        let want = length.min(size.saturating_sub(offset));
        let mut buffer = vec![0u8; want as usize];
        if want > 0 {
            handle.seek(SeekFrom::Start(offset)).map_err(|e| from_io(&e, "read", at))?;
            let mut got = 0;
            while got < buffer.len() {
                match handle.read(&mut buffer[got..]) {
                    Ok(0) => break,
                    Ok(n) => got += n,
                    Err(e) => return Err(from_io(&e, "read", at)),
                }
            }
            buffer.truncate(got);
        }
        Ok(json!({ "data": B64.encode(&buffer), "size": size }))
    }

    pub fn write(&self, args: &Value) -> CallResult {
        let at = arg_str(args, "path").ok_or_else(|| CallError::new("path is required", "EINVAL"))?;
        let file = self.local(at)?;
        let data = B64.decode(arg_str(args, "data").unwrap_or("")).map_err(|_| CallError::new("data must be base64", "EINVAL"))?;
        let mode = args.get("mode").and_then(Value::as_u64).map(|m| (m & 0o777) as u32);
        if args.get("append").and_then(Value::as_bool) == Some(true) {
            let target = std::fs::canonicalize(&file).unwrap_or_else(|_| file.clone());
            let lock = write_lock(&target);
            let _held = lock.lock().unwrap();
            let mut handle =
                std::fs::OpenOptions::new().create(true).append(true).mode(mode.unwrap_or(0o666)).open(&target).map_err(|e| from_io(&e, "open", at))?;
            handle.write_all(&data).map_err(|e| from_io(&e, "write", at))?;
            return Ok(Value::Null);
        }
        let expected = args.get("expectedHash").and_then(Value::as_str);
        let from = match arg_str(args, "from") {
            Some(from) => Some(self.local(from)?),
            None => None,
        };
        let source = match &from {
            Some(temp) => Source::Temp(temp.clone()),
            None => Source::Data(data),
        };
        self.replace(at, &file, source, expected, mode)
    }

    /// Writes a synced temporary file and renames it over `file`, after checking `expected` under the target's lock.
    fn replace(&self, at: &str, file: &Path, source: Source, expected: Option<&str>, mode: Option<u32>) -> CallResult {
        // A dangling link has no target to follow: it is replaced, not written through.
        let target = match std::fs::canonicalize(file) {
            Ok(real) => real,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => file.to_path_buf(),
            Err(e) => return Err(from_io(&e, "realpath", at)),
        };
        let lock = write_lock(&target);
        let _held = lock.lock().unwrap();
        let dir = target.parent().ok_or_else(|| CallError::new("no folder", "EINVAL"))?;
        let temp = match &source {
            Source::Temp(temp) => temp.clone(),
            Source::Data(_) => {
                dir.join(format!(".{}.pim-{}", target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), uuid::Uuid::new_v4()))
            }
        };
        let result = (|| -> CallResult {
            if let Source::Data(data) = &source {
                let mut handle =
                    std::fs::OpenOptions::new().write(true).create_new(true).mode(mode.unwrap_or(0o666)).open(&temp).map_err(|e| from_io(&e, "open", at))?;
                handle.write_all(data).map_err(|e| from_io(&e, "write", at))?;
                handle.sync_all().map_err(|e| from_io(&e, "fsync", at))?;
            }
            let before = match std::fs::metadata(&target) {
                Ok(meta) => Some(meta),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(e) => return Err(from_io(&e, "stat", at)),
            };
            if before.as_ref().is_some_and(Metadata::is_dir) {
                return Err(CallError::new(format!("EISDIR: is a directory, open '{at}'"), "EISDIR"));
            }
            if let Some(expected) = expected {
                // A conditional write that names a version hashes the file it would replace, whatever its size.
                let hash = match &before {
                    Some(meta) if meta.len() <= HASH_MAX_BYTES || expected != "absent" => {
                        Some(sha256_hex(&std::fs::read(&target).map_err(|e| from_io(&e, "open", at))?))
                    }
                    _ => None,
                };
                let code = match (&before, expected) {
                    (None, "absent") => None,
                    (None, _) => Some("missing"),
                    (Some(_), "absent") => Some("exists"),
                    (Some(_), want) if hash.as_deref() == Some(want) => None,
                    (Some(_), _) => Some("hash_mismatch"),
                };
                if let Some(code) = code {
                    let said = match code {
                        "exists" => "already exists",
                        "missing" => "is gone",
                        _ => "changed since it was read",
                    };
                    return Err(CallError::conflict(
                        format!("{at} {said}"),
                        json!({ "error": "conflict", "code": code, "path": at, "expectedHash": expected, "currentHash": hash, "currentSize": before.as_ref().map(Metadata::len), "currentMtime": before.as_ref().map(mtime_ms) }),
                    ));
                }
            }
            if let Some(before) = &before {
                std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(before.mode() & 0o7777)).map_err(|e| from_io(&e, "chmod", at))?;
            }
            let written = std::fs::metadata(&temp).map_err(|e| from_io(&e, "stat", at))?;
            let hash = if written.len() <= HASH_MAX_BYTES {
                Some(match &source {
                    Source::Data(data) => sha256_hex(data),
                    Source::Temp(_) => sha256_hex(&std::fs::read(&temp).map_err(|e| from_io(&e, "open", at))?),
                })
            } else {
                None
            };
            std::fs::rename(&temp, &target).map_err(|e| from_io(&e, "rename", at))?;
            Ok(json!({ "path": at, "sha256": hash, "size": written.len(), "mtime": mtime_ms(&written) }))
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        result
    }

    pub fn mkdir(&self, args: &Value) -> CallResult {
        let at = arg_str(args, "path").unwrap_or(WORKSPACE);
        let dir = self.local(at)?;
        let result = if args.get("recursive").and_then(Value::as_bool) == Some(true) { std::fs::create_dir_all(&dir) } else { std::fs::create_dir(&dir) };
        result.map_err(|e| from_io(&e, "mkdir", at))?;
        Ok(Value::Null)
    }

    pub fn rm(&self, args: &Value) -> CallResult {
        let at = arg_str(args, "path").unwrap_or(WORKSPACE);
        let file = self.local(at)?;
        if file == self.root {
            return Err(CallError::new(format!("{WORKSPACE} itself can't be deleted"), "EPERM"));
        }
        let recursive = args.get("recursive").and_then(Value::as_bool) == Some(true);
        let force = args.get("force").and_then(Value::as_bool) == Some(true);
        let removed = match std::fs::symlink_metadata(&file) {
            Ok(meta) if meta.is_dir() && recursive => std::fs::remove_dir_all(&file),
            Ok(meta) if meta.is_dir() => std::fs::remove_dir(&file),
            Ok(_) => std::fs::remove_file(&file),
            Err(e) => Err(e),
        };
        match removed {
            Ok(()) => Ok(Value::Null),
            Err(e) if force && e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
            Err(e) => Err(from_io(&e, "rm", at)),
        }
    }

    pub fn rename(&self, args: &Value) -> CallResult {
        let from_at = arg_str(args, "from").unwrap_or("");
        let to_at = arg_str(args, "to").unwrap_or("");
        let (from, to) = (self.local(from_at)?, self.local(to_at)?);
        std::fs::rename(from, to).map_err(|e| from_io(&e, "rename", from_at))?;
        Ok(Value::Null)
    }

    pub fn readdir(&self, args: &Value) -> CallResult {
        let at = arg_str(args, "path").unwrap_or(WORKSPACE);
        let folder = self.local(at)?;
        let mut names: Vec<String> = std::fs::read_dir(&folder)
            .map_err(|e| from_io(&e, "scandir", at))?
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        let mut entries = Vec::new();
        for name in page(names, args) {
            let full = folder.join(&name);
            let Ok(link) = std::fs::symlink_metadata(&full) else { continue };
            // A link's size and type are its target's, when it has one.
            let stat = if link.file_type().is_symlink() { std::fs::metadata(&full).unwrap_or_else(|_| link.clone()) } else { link.clone() };
            entries.push(json!({
                "name": name,
                "parentPath": self.virtual_of(&folder),
                "size": if stat.is_dir() { 0 } else { stat.len() },
                "mtime": mtime_ms(&stat),
                "isFile": stat.is_file(),
                "isDirectory": stat.is_dir(),
                "isSymbolicLink": link.file_type().is_symlink(),
            }));
        }
        Ok(Value::Array(entries))
    }

    pub fn find(&self, args: &Value) -> CallResult {
        let at = arg_str(args, "path").unwrap_or(WORKSPACE);
        let folder = self.local(at)?;
        let pattern = glob_regex(arg_str(args, "pattern").unwrap_or("**"));
        let exclude = globs(args.get("exclude"));
        let end = arg_u64(args, "offset").unwrap_or(0).saturating_add(arg_u64(args, "limit").unwrap_or(u64::MAX));
        let mut found = Vec::new();
        for entry in walk(&folder, &exclude) {
            if !pattern.is_match(&entry.relative) {
                continue;
            }
            found.push(json!({ "path": self.virtual_of(&entry.local), "type": if entry.directory { "dir" } else { "file" } }));
            if found.len() as u64 >= end {
                break;
            }
        }
        Ok(Value::Array(page(found, args)))
    }

    pub fn grep(&self, args: &Value) -> CallResult {
        let at = arg_str(args, "path").unwrap_or(WORKSPACE);
        let target = self.local(at)?;
        let query = arg_str(args, "query").unwrap_or("");
        let source = if args.get("regex").and_then(Value::as_bool) == Some(true) { query.to_string() } else { regex::escape(query) };
        let matcher = RegexBuilder::new(&source)
            .case_insensitive(args.get("ignoreCase").and_then(Value::as_bool) == Some(true))
            .size_limit(1 << 22)
            .build()
            .map_err(|e| CallError::plain(format!("Invalid regular expression: {e}")))?;
        let context = arg_u64(args, "context").unwrap_or(0).min(10) as usize;
        let include = args.get("include").map(|v| globs(Some(v)));
        let exclude = globs(args.get("exclude"));
        let end = arg_u64(args, "offset").unwrap_or(0).saturating_add(arg_u64(args, "limit").unwrap_or(u64::MAX));
        let meta = std::fs::metadata(&target).map_err(|e| from_io(&e, "stat", at))?;
        let files: Vec<PathBuf> = if meta.is_dir() {
            walk(&target, &exclude)
                .filter(|e| !e.directory && include.as_ref().is_none_or(|globs| globs.iter().any(|g| g.is_match(&e.relative))))
                .map(|e| e.local)
                .collect()
        } else {
            vec![target.clone()]
        };
        let mut matches = Vec::new();
        for file in files {
            for hit in grep_file(&file, &matcher, context) {
                let mut object = json!({ "path": self.virtual_of(&file), "line": hit.line, "text": hit.text });
                if let Some(near) = hit.context {
                    object["context"] = Value::Array(near);
                }
                matches.push(object);
            }
            if matches.len() as u64 >= end {
                break;
            }
        }
        Ok(Value::Array(page(matches, args)))
    }

    /// Replaces `old` with `new` in a text file, only if it still is the version `expected_hash` names. This is how an
    /// agent's edit is made: read, change, write back conditionally.
    pub fn edit(&self, at: &str, old: &str, new: &str, replace_all: bool, expected_hash: Option<&str>) -> CallResult {
        let file = self.local(at)?;
        let bytes = std::fs::read(&file).map_err(|e| from_io(&e, "open", at))?;
        let text = String::from_utf8(bytes.clone()).map_err(|_| CallError::new(format!("{at} is not text"), "EINVAL"))?;
        let count = if old.is_empty() { 0 } else { text.matches(old).count() };
        if count == 0 {
            return Err(CallError::new(format!("The text to replace was not found in {at}"), "ENOMATCH"));
        }
        if count > 1 && !replace_all {
            return Err(CallError::new(format!("The text to replace appears {count} times in {at}; say which, or replace all"), "EAMBIGUOUS"));
        }
        let changed = if replace_all { text.replace(old, new) } else { text.replacen(old, new, 1) };
        let hash = expected_hash.map(str::to_string).unwrap_or_else(|| sha256_hex(&bytes));
        self.write(&json!({ "path": at, "data": B64.encode(changed.as_bytes()), "expectedHash": hash }))
    }

    // ---- watches live in `Watches`; skills ----

    pub fn skills_list(&self) -> CallResult {
        let dir = self.root.join("skills");
        let mut skills = Vec::new();
        if let Ok(entries) = std::fs::read_dir(&dir) {
            let mut names: Vec<_> =
                entries.filter_map(|e| e.ok()).filter(|e| e.path().is_dir()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
            names.sort();
            for name in names.into_iter().take(500) {
                let file = dir.join(&name).join("SKILL.md");
                let Ok(mut handle) = File::open(&file) else { continue };
                let mut head = vec![0u8; 65_536];
                let n = handle.read(&mut head).unwrap_or(0);
                head.truncate(n);
                let description = front_matter(&String::from_utf8_lossy(&head), "description").unwrap_or_default();
                skills.push(json!({ "name": name, "description": description.chars().take(1024).collect::<String>(), "path": format!("{WORKSPACE}/skills/{name}/SKILL.md") }));
            }
        }
        Ok(json!({ "skills": skills }))
    }

    // ---- scoped calls: an app's folder, no link followed ----

    pub fn static_read(&self, args: &Value) -> CallResult {
        let scoped = Scoped::open(&self.root, args, false, false)?;
        let (data, hash) = scoped.read_whole(APP_FILE_LIMIT)?;
        Ok(json!({ "data": B64.encode(&data), "size": data.len(), "sha256": hash, "revision": hash }))
    }

    pub fn static_list(&self, args: &Value) -> CallResult {
        let scoped = Scoped::open(&self.root, args, true, false)?;
        let child = arg_str(args, "path").unwrap_or("");
        let mut entries: Vec<(String, bool)> =
            list_fd(&scoped.dir)?.into_iter().filter(|(_, kind)| kind.is_some()).map(|(name, kind)| (name, kind == Some(true))).collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        let entries: Vec<Value> = entries
            .into_iter()
            .map(|(name, directory)| {
                let kind = if directory { "directory" } else { "file" };
                let path = [child, name.as_str()].iter().filter(|p| !p.is_empty()).cloned().collect::<Vec<_>>().join("/");
                json!({ "name": name, "type": kind, "path": path })
            })
            .collect();
        Ok(json!({ "entries": entries }))
    }

    pub fn static_mkdir(&self, args: &Value) -> CallResult {
        Scoped::open(&self.root, args, true, true)?;
        Ok(Value::Null)
    }

    pub fn static_identity(&self, args: &Value) -> CallResult {
        let mut hasher = Sha256::new();
        let mut files = serde_json::Map::new();
        let (mut count, mut bytes, mut path_bytes) = (0usize, 0u64, 0usize);
        self.identity_visit(args, "", &mut hasher, &mut files, &mut count, &mut bytes, &mut path_bytes)?;
        Ok(json!({ "identity": hex(&hasher.finalize()), "files": files }))
    }

    #[allow(clippy::too_many_arguments)]
    fn identity_visit(
        &self,
        args: &Value,
        child: &str,
        hasher: &mut Sha256,
        files: &mut serde_json::Map<String, Value>,
        count: &mut usize,
        bytes: &mut u64,
        path_bytes: &mut usize,
    ) -> CallResult<()> {
        let with = |child: &str| {
            let mut a = args.clone();
            a["path"] = Value::String(child.to_string());
            a
        };
        *path_bytes += child.len();
        *count += 1;
        if *count > 4096 || *path_bytes > 131_072 {
            return Err(CallError::new("App folder identity exceeds the entry or path limit", "EFBIG"));
        }
        let is_dir = match Scoped::open(&self.root, &with(child), false, false) {
            Ok(scoped) => scoped.is_directory()?,
            Err(_) => true,
        };
        if is_dir {
            hasher.update(serde_json::to_vec(&json!([child, "directory"])).unwrap());
            let dir = Scoped::open(&self.root, &with(child), true, false)?;
            let mut names: Vec<String> = list_fd(&dir.dir)?.into_iter().map(|(n, _)| n).collect();
            names.sort();
            for name in names {
                let next = if child.is_empty() { name } else { format!("{child}/{name}") };
                self.identity_visit(args, &next, hasher, files, count, bytes, path_bytes)?;
            }
        } else {
            let scoped = Scoped::open(&self.root, &with(child), false, false)?;
            let (data, hash) = scoped.read_whole(4_194_304)?;
            *bytes += data.len() as u64;
            if *bytes > 33_554_432 {
                return Err(CallError::new("App folders are limited to 32 MiB", "EFBIG"));
            }
            files.insert(child.to_string(), Value::String(hash.clone()));
            hasher.update(serde_json::to_vec(&json!([child, "file", hash])).unwrap());
        }
        Ok(())
    }

    pub fn static_write(&self, args: &Value) -> CallResult {
        let expected = arg_str(args, "expectedRevision").or_else(|| arg_str(args, "expectedHash"));
        let Some(expected) = expected.filter(|e| *e == "absent" || (e.len() == 64 && e.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))))
        else {
            return Err(CallError::new("A conditional revision is required for app writes", "EINVAL"));
        };
        let data = match (arg_str(args, "text"), arg_str(args, "data")) {
            (Some(text), _) => text.as_bytes().to_vec(),
            (None, Some(data)) => B64.decode(data).map_err(|_| CallError::new("data must be base64", "EINVAL"))?,
            _ => return Err(CallError::new("App write requires text or base64 data", "EINVAL")),
        };
        if data.len() as u64 > APP_FILE_LIMIT {
            return Err(CallError::new("App file exceeds the 512 KiB transport limit", "EFBIG"));
        }
        let scoped = Scoped::open(&self.root, args, false, false)?;
        let lock = write_lock(&self.root.join(&scoped.virtual_rel));
        let _held = lock.lock().unwrap();
        let result = scoped.replace(&data, expected)?;
        Ok(json!({ "path": scoped.virtual_path, "sha256": result.0, "size": data.len(), "mtime": result.1, "revision": result.0 }))
    }
}

enum Source {
    Data(Vec<u8>),
    Temp(PathBuf),
}

fn page<T>(items: Vec<T>, args: &Value) -> Vec<T> {
    let offset = arg_u64(args, "offset").unwrap_or(0) as usize;
    let limit = arg_u64(args, "limit").map(|l| l as usize).unwrap_or(usize::MAX);
    items.into_iter().skip(offset).take(limit).collect()
}

/// A glob as the tools read it: `*` within a segment, `**` across them, `?` one character.
pub fn glob_regex(glob: &str) -> Regex {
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
    RegexBuilder::new(&source).dot_matches_new_line(true).build().expect("glob regex")
}

fn globs(value: Option<&Value>) -> Vec<Regex> {
    match value {
        Some(Value::Array(list)) => list.iter().filter_map(Value::as_str).map(glob_regex).collect(),
        Some(Value::String(one)) => vec![glob_regex(one)],
        _ => vec![],
    }
}

struct Walked {
    relative: String,
    local: PathBuf,
    directory: bool,
}

/// Everything under `folder`, depth first in name order. Excluded paths are skipped with everything below them; links
/// are listed but not followed.
fn walk(folder: &Path, exclude: &[Regex]) -> impl Iterator<Item = Walked> {
    fn visit(folder: &Path, prefix: &str, exclude: &[Regex], out: &mut Vec<Walked>) {
        let Ok(read) = std::fs::read_dir(folder) else { return };
        let mut entries: Vec<_> = read.filter_map(|e| e.ok()).collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            let relative = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
            if exclude.iter().any(|g| g.is_match(&relative)) {
                continue;
            }
            let directory = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            let local = entry.path();
            out.push(Walked { relative: relative.clone(), local: local.clone(), directory });
            if directory {
                visit(&local, &relative, exclude, out);
            }
        }
    }
    let mut out = Vec::new();
    visit(folder, "", exclude, &mut out);
    out.into_iter()
}

struct Hit {
    line: usize,
    text: String,
    context: Option<Vec<Value>>,
}

fn grep_file(file: &Path, matcher: &Regex, context: usize) -> Vec<Hit> {
    let Ok(meta) = std::fs::metadata(file) else { return vec![] };
    if meta.len() > MAX_GREP_FILE_BYTES {
        return vec![];
    }
    let Ok(bytes) = std::fs::read(file) else { return vec![] };
    if bytes[..bytes.len().min(SNIFF_BYTES)].contains(&0) {
        return vec![];
    }
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let mut found = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if !matcher.is_match(line) {
            continue;
        }
        let context = (context > 0).then(|| {
            (index.saturating_sub(context)..=(index + context).min(lines.len() - 1))
                .map(|near| json!({ "line": near + 1, "text": lines[near], "isMatch": matcher.is_match(lines[near]) }))
                .collect()
        });
        found.push(Hit { line: index + 1, text: (*line).to_string(), context });
    }
    found
}

fn front_matter(text: &str, key: &str) -> Option<String> {
    let body = text.strip_prefix("---")?;
    let end = body.find("\n---")?;
    body[..end].lines().find_map(|line| line.strip_prefix(&format!("{key}:")).map(|v| v.trim().trim_matches(['"', '\'']).to_string()))
}

// ---- scoped access: openat with O_NOFOLLOW, one part at a time ----

fn cstring(name: &str) -> CallResult<CString> {
    CString::new(name).map_err(|_| CallError::new("App paths cannot hold a NUL", "EACCES"))
}

fn open_at(parent: i32, name: &str, flags: i32, mode: u32) -> std::io::Result<OwnedFd> {
    let c = CString::new(name.as_bytes()).map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: `c` is a valid NUL-terminated string and `parent` is a descriptor this process holds.
    let fd = unsafe { libc::openat(parent, c.as_ptr(), flags | libc::O_CLOEXEC, mode as libc::c_uint) };
    if fd < 0 { Err(std::io::Error::last_os_error()) } else { Ok(unsafe { OwnedFd::from_raw_fd(fd) }) }
}

/// An app's folder opened part by part: `dir` is the descriptor of its folder (or of the file's parent), `name` the file.
struct Scoped {
    dir: OwnedFd,
    name: Option<String>,
    virtual_path: String,
    virtual_rel: String,
}

fn symlink_refused(e: &std::io::Error) -> CallError {
    match e.raw_os_error() {
        Some(libc::ELOOP) | Some(libc::ENOTDIR) => CallError::new("App folders cannot contain symbolic links", "EACCES"),
        _ => from_io(e, "open", "app folder"),
    }
}

impl Scoped {
    /// `args.root` is the app's folder as `/workspace/…`, `args.path` the path inside it. With `directories` the whole
    /// path is a folder to open (and `create` makes the parts that are missing); otherwise the last part is a file.
    fn open(root: &Path, args: &Value, directories: bool, create: bool) -> CallResult<Scoped> {
        let scope = arg_str(args, "root").unwrap_or("");
        let child = arg_str(args, "path").unwrap_or("");
        let root_relative = paths::relative(scope)?;
        if child.contains('\0') || child.contains('\\') || child.starts_with('/') || child.split('/').any(|p| p == ".." || p == ".") {
            return Err(CallError::new("App paths must be relative to the granted folder without traversal", "EACCES"));
        }
        let parts: Vec<&str> = root_relative.split('/').chain(child.split('/')).filter(|p| !p.is_empty()).collect();
        let base = open_at(libc::AT_FDCWD, &root.to_string_lossy(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW, 0)
            .map_err(|e| from_io(&e, "open", WORKSPACE))?;
        let folders = if directories { parts.len() } else { parts.len().saturating_sub(1) };
        let mut dir = base;
        for part in &parts[..folders] {
            if create {
                let c = cstring(part)?;
                // SAFETY: valid descriptor and string.
                let made = unsafe { libc::mkdirat(dir.as_raw_fd(), c.as_ptr(), 0o755) };
                if made != 0 {
                    let e = std::io::Error::last_os_error();
                    if e.raw_os_error() != Some(libc::EEXIST) {
                        return Err(from_io(&e, "mkdir", part));
                    }
                }
            }
            dir = open_at(dir.as_raw_fd(), part, libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW, 0).map_err(|e| symlink_refused(&e))?;
        }
        let name = if directories { None } else { parts.last().map(|p| p.to_string()) };
        let virtual_rel = parts.join("/");
        Ok(Scoped { dir, name, virtual_path: format!("{WORKSPACE}/{virtual_rel}"), virtual_rel })
    }

    fn open_file(&self, flags: i32) -> CallResult<File> {
        let name = self.name.as_deref().unwrap_or(".");
        match open_at(self.dir.as_raw_fd(), name, flags | libc::O_NOFOLLOW | libc::O_NONBLOCK, 0) {
            Ok(fd) => Ok(File::from(fd)),
            Err(e) if e.raw_os_error() == Some(libc::ELOOP) => Err(CallError::new("App files cannot be symbolic links", "EACCES")),
            Err(e) => Err(from_io(&e, "open", &self.virtual_path)),
        }
    }

    fn is_directory(&self) -> CallResult<bool> {
        match self.open_file(libc::O_RDONLY) {
            Ok(file) => Ok(file.metadata().map(|m| m.is_dir()).unwrap_or(false)),
            Err(e) => Err(e),
        }
    }

    fn read_whole(&self, limit: u64) -> CallResult<(Vec<u8>, String)> {
        let mut file = self.open_file(libc::O_RDONLY)?;
        let meta = file.metadata().map_err(|e| from_io(&e, "fstat", &self.virtual_path))?;
        if !meta.is_file() {
            return Err(CallError::new("App assets must be regular files", "EINVAL"));
        }
        if meta.len() > limit {
            return Err(CallError::new("App file exceeds the 512 KiB transport limit", "EFBIG"));
        }
        let mut data = Vec::new();
        file.read_to_end(&mut data).map_err(|e| from_io(&e, "read", &self.virtual_path))?;
        let hash = sha256_hex(&data);
        Ok((data, hash))
    }

    fn replace(&self, data: &[u8], expected: &str) -> CallResult<(String, f64)> {
        let name = self.name.clone().ok_or_else(|| CallError::new("App write needs a file", "EINVAL"))?;
        let temp = format!(".{name}.pim-{}", uuid::Uuid::new_v4());
        let fd = open_at(self.dir.as_raw_fd(), &temp, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW, 0o666)
            .map_err(|e| from_io(&e, "open", &self.virtual_path))?;
        let mut staged = File::from(fd);
        let cleanup = |temp: &str| {
            if let Ok(c) = CString::new(temp) {
                // SAFETY: valid descriptor and string.
                unsafe { libc::unlinkat(self.dir.as_raw_fd(), c.as_ptr(), 0) };
            }
        };
        let outcome = (|| -> CallResult<(String, f64)> {
            staged.write_all(data).and_then(|_| staged.sync_all()).map_err(|e| from_io(&e, "write", &self.virtual_path))?;
            let c = cstring(&name)?;
            // SAFETY: zeroed stat is valid for fstatat to fill.
            let mut stat: libc::stat = unsafe { std::mem::zeroed() };
            let before = unsafe { libc::fstatat(self.dir.as_raw_fd(), c.as_ptr(), &mut stat, libc::AT_SYMLINK_NOFOLLOW) } == 0;
            if before && (stat.st_mode & libc::S_IFMT) == libc::S_IFLNK {
                return Err(CallError::new("App files cannot be symbolic links", "EACCES"));
            }
            if before && (stat.st_mode & libc::S_IFMT) == libc::S_IFDIR {
                return Err(CallError::new(format!("EISDIR: is a directory, open '{}'", self.virtual_path), "EISDIR"));
            }
            let current = if before { Some(self.read_whole(u64::MAX)?.1) } else { None };
            let code = match (&current, expected) {
                (None, "absent") => None,
                (None, _) => Some("missing"),
                (Some(_), "absent") => Some("exists"),
                (Some(hash), want) if hash == want => None,
                (Some(_), _) => Some("hash_mismatch"),
            };
            if let Some(code) = code {
                let said = match code {
                    "exists" => "already exists",
                    "missing" => "is gone",
                    _ => "changed since it was read",
                };
                return Err(CallError::conflict(
                    format!("{} {said}", self.virtual_path),
                    json!({ "error": "conflict", "code": code, "path": self.virtual_path, "expectedHash": expected, "currentHash": current, "currentSize": before.then_some(stat.st_size as u64), "currentMtime": before.then_some(stat.st_mtime as f64 * 1000.0) }),
                ));
            }
            if before {
                let _ = staged.set_permissions(std::fs::Permissions::from_mode(stat.st_mode as u32 & 0o7777));
            }
            let t = cstring(&temp)?;
            // SAFETY: valid descriptors and strings.
            if unsafe { libc::renameat(self.dir.as_raw_fd(), t.as_ptr(), self.dir.as_raw_fd(), c.as_ptr()) } != 0 {
                return Err(from_io(&std::io::Error::last_os_error(), "rename", &self.virtual_path));
            }
            let mtime = staged.metadata().map(|m| mtime_ms(&m)).unwrap_or(0.0);
            Ok((sha256_hex(data), mtime))
        })();
        if outcome.is_err() {
            cleanup(&temp);
        }
        outcome
    }
}

/// The names in a folder given by descriptor, with `Some(is_directory)` for files and folders and `None` for the rest.
fn list_fd(dir: &OwnedFd) -> CallResult<Vec<(String, Option<bool>)>> {
    // SAFETY: dup makes a descriptor fdopendir may own; on success closedir closes it.
    let copy = unsafe { libc::dup(dir.as_raw_fd()) };
    if copy < 0 {
        return Err(from_io(&std::io::Error::last_os_error(), "dup", "app folder"));
    }
    let handle = unsafe { libc::fdopendir(copy) };
    if handle.is_null() {
        let e = std::io::Error::last_os_error();
        unsafe { libc::close(copy) };
        return Err(from_io(&e, "opendir", "app folder"));
    }
    unsafe { libc::rewinddir(handle) };
    let mut out = Vec::new();
    loop {
        // SAFETY: handle is a live DIR*; the entry is read before the next call.
        let entry = unsafe { libc::readdir(handle) };
        if entry.is_null() {
            break;
        }
        let name = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) }.to_string_lossy().into_owned();
        if name == "." || name == ".." {
            continue;
        }
        let kind = match unsafe { (*entry).d_type } {
            libc::DT_DIR => Some(true),
            libc::DT_REG => Some(false),
            _ => None,
        };
        out.push((name, kind));
    }
    unsafe { libc::closedir(handle) };
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files() -> (tempfile::TempDir, Files) {
        let dir = tempfile::tempdir().unwrap();
        let files = Files::new(&dir.path().join("root")).unwrap();
        (dir, files)
    }

    fn put(files: &Files, path: &str, text: &str) -> Value {
        // the server makes the folder first, as `ComputerWorkspace.write` does
        let parent = path.rsplit_once('/').map(|(p, _)| p).filter(|p| !p.is_empty()).unwrap_or("/workspace");
        files.mkdir(&json!({ "path": parent, "recursive": true })).unwrap();
        files.write(&json!({ "path": path, "data": B64.encode(text) })).unwrap()
    }

    fn text_of(files: &Files, path: &str) -> String {
        let r = files.read(&json!({ "path": path })).unwrap();
        String::from_utf8(B64.decode(r["data"].as_str().unwrap()).unwrap()).unwrap()
    }

    #[test]
    fn a_file_is_written_read_and_stat_with_its_hash() {
        let (_d, f) = files();
        let written = put(&f, "/workspace/a.txt", "hello");
        assert_eq!(written["sha256"], sha256_hex(b"hello"));
        assert_eq!(written["size"], 5);
        assert_eq!(text_of(&f, "/workspace/a.txt"), "hello");
        let stat = f.stat(&json!({ "path": "/workspace/a.txt" })).unwrap();
        assert_eq!((stat["isFile"].as_bool(), stat["size"].as_u64(), stat["sha256"].as_str()), (Some(true), Some(5), Some(sha256_hex(b"hello").as_str())));
        let part = f.read(&json!({ "path": "/workspace/a.txt", "offset": 1, "length": 3 })).unwrap();
        assert_eq!((B64.decode(part["data"].as_str().unwrap()).unwrap(), part["size"].as_u64()), (b"ell".to_vec(), Some(5)));
    }

    #[test]
    fn a_missing_file_fails_like_node_with_the_spaces_path() {
        let (_d, f) = files();
        let e = f.read(&json!({ "path": "/workspace/nope.txt" })).unwrap_err();
        assert_eq!(e.code.as_deref(), Some("ENOENT"));
        assert_eq!(e.message, "ENOENT: no such file or directory, open '/workspace/nope.txt'");
    }

    #[test]
    fn an_absent_write_creates_once_and_a_second_is_a_conflict_that_names_what_is_there() {
        let (_d, f) = files();
        f.write(&json!({ "path": "/workspace/n.txt", "data": B64.encode("one"), "expectedHash": "absent" })).unwrap();
        let e = f.write(&json!({ "path": "/workspace/n.txt", "data": B64.encode("two"), "expectedHash": "absent" })).unwrap_err();
        assert_eq!(e.code.as_deref(), Some("conflict"));
        let c = e.conflict.unwrap();
        assert_eq!((c["code"].as_str(), c["currentHash"].as_str(), c["currentSize"].as_u64()), (Some("exists"), Some(sha256_hex(b"one").as_str()), Some(3)));
        assert_eq!(text_of(&f, "/workspace/n.txt"), "one");
    }

    #[test]
    fn a_hash_write_succeeds_on_the_version_it_names_and_conflicts_on_any_other() {
        let (_d, f) = files();
        let first = put(&f, "/workspace/d.txt", "v1");
        let hash = first["sha256"].as_str().unwrap().to_string();
        let second = f.write(&json!({ "path": "/workspace/d.txt", "data": B64.encode("v2"), "expectedHash": hash })).unwrap();
        // the first hash is now stale
        let stale = f.write(&json!({ "path": "/workspace/d.txt", "data": B64.encode("v3"), "expectedHash": hash })).unwrap_err();
        assert_eq!(stale.conflict.as_ref().unwrap()["code"], "hash_mismatch");
        assert_eq!(stale.conflict.as_ref().unwrap()["currentHash"], second["sha256"]);
        assert_eq!(text_of(&f, "/workspace/d.txt"), "v2");
        let missing = f.write(&json!({ "path": "/workspace/gone.txt", "data": "", "expectedHash": hash })).unwrap_err();
        assert_eq!(missing.conflict.unwrap()["code"], "missing");
        assert!(!f.root().join("gone.txt").exists());
        // no staging file is left behind by a refused write
        let leftovers: Vec<_> = std::fs::read_dir(f.root())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".pim-"))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
    }

    #[test]
    fn a_transfer_stages_in_parts_and_lands_whole_only_over_the_expected_version() {
        let (_d, f) = files();
        put(&f, "/workspace/dest.bin", "old");
        let temp = "/workspace/.dest.bin.pim-transfer-1.tmp";
        f.write(&json!({ "path": temp, "data": B64.encode("new "), "append": true })).unwrap();
        f.write(&json!({ "path": temp, "data": B64.encode("bytes"), "append": true })).unwrap();
        let wrong = f.write(&json!({ "path": "/workspace/dest.bin", "from": temp, "expectedHash": sha256_hex(b"other") })).unwrap_err();
        assert_eq!(wrong.code.as_deref(), Some("conflict"));
        assert_eq!(text_of(&f, "/workspace/dest.bin"), "old");
        assert!(!f.root().join(".dest.bin.pim-transfer-1.tmp").exists(), "a refused transfer removes its staging file, as the server expects");
        f.write(&json!({ "path": temp, "data": B64.encode("new "), "append": true })).unwrap();
        f.write(&json!({ "path": temp, "data": B64.encode("bytes"), "append": true })).unwrap();
        let done = f.write(&json!({ "path": "/workspace/dest.bin", "from": temp, "expectedHash": sha256_hex(b"old") })).unwrap();
        assert_eq!(done["sha256"], sha256_hex(b"new bytes"));
        assert_eq!(text_of(&f, "/workspace/dest.bin"), "new bytes");
        assert!(!f.root().join(".dest.bin.pim-transfer-1.tmp").exists(), "the staging file is the destination now");
        // an empty file is a transfer too
        f.write(&json!({ "path": "/workspace/.e.tmp", "data": "", "append": true })).unwrap();
        f.write(&json!({ "path": "/workspace/e", "from": "/workspace/.e.tmp", "expectedHash": "absent" })).unwrap();
        assert_eq!(f.stat(&json!({ "path": "/workspace/e" })).unwrap()["size"], 0);
    }

    #[test]
    fn edit_replaces_once_refuses_ambiguity_and_respects_the_hash() {
        let (_d, f) = files();
        let first = put(&f, "/workspace/e.txt", "a b a");
        let ambiguous = f.edit("/workspace/e.txt", "a", "z", false, None).unwrap_err();
        assert_eq!(ambiguous.code.as_deref(), Some("EAMBIGUOUS"));
        assert_eq!(f.edit("/workspace/e.txt", "q", "z", false, None).unwrap_err().code.as_deref(), Some("ENOMATCH"));
        f.edit("/workspace/e.txt", "a", "z", true, first["sha256"].as_str()).unwrap();
        assert_eq!(text_of(&f, "/workspace/e.txt"), "z b z");
        let stale = f.edit("/workspace/e.txt", "b", "c", false, first["sha256"].as_str()).unwrap_err();
        assert_eq!(stale.code.as_deref(), Some("conflict"));
        assert_eq!(text_of(&f, "/workspace/e.txt"), "z b z");
    }

    #[test]
    fn a_write_keeps_the_mode_of_the_file_it_replaces() {
        let (_d, f) = files();
        put(&f, "/workspace/run.sh", "#!/bin/sh\n");
        std::fs::set_permissions(f.root().join("run.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
        put(&f, "/workspace/run.sh", "#!/bin/sh\necho hi\n");
        assert_eq!(std::fs::metadata(f.root().join("run.sh")).unwrap().permissions().mode() & 0o777, 0o755);
    }

    #[test]
    fn a_folder_is_listed_in_name_order_and_a_page_is_cut_from_it() {
        let (_d, f) = files();
        f.mkdir(&json!({ "path": "/workspace/sub/deep", "recursive": true })).unwrap();
        for name in ["b.txt", "a.txt", "c.txt"] {
            put(&f, &format!("/workspace/{name}"), name);
        }
        let all = f.readdir(&json!({ "path": "/workspace" })).unwrap();
        let names: Vec<_> = all.as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["a.txt", "b.txt", "c.txt", "sub"]);
        assert_eq!(all[3]["isDirectory"], true);
        assert_eq!(all[0]["parentPath"], "/workspace");
        let page = f.readdir(&json!({ "path": "/workspace", "offset": 1, "limit": 2 })).unwrap();
        assert_eq!(page.as_array().unwrap().len(), 2);
        assert_eq!(page[0]["name"], "b.txt");
    }

    #[test]
    fn find_matches_globs_and_skips_what_is_excluded() {
        let (_d, f) = files();
        for path in ["src/a.rs", "src/deep/b.rs", "src/c.txt", "target/x.rs", "top.rs"] {
            put(&f, &format!("/workspace/{path}"), "x");
        }
        let found =
            |args: Value| -> Vec<String> { f.find(&args).unwrap().as_array().unwrap().iter().map(|e| e["path"].as_str().unwrap().to_string()).collect() };
        assert_eq!(found(json!({ "pattern": "**/*.rs" })), ["/workspace/src/a.rs", "/workspace/src/deep/b.rs", "/workspace/target/x.rs", "/workspace/top.rs"]);
        assert_eq!(found(json!({ "pattern": "src/*.rs" })), ["/workspace/src/a.rs"]);
        assert_eq!(found(json!({ "pattern": "**/*.rs", "exclude": ["target"] })).len(), 3);
        assert_eq!(found(json!({ "pattern": "**/*.rs", "limit": 2 })).len(), 2);
        assert_eq!(found(json!({ "pattern": "src/?.txt" })), ["/workspace/src/c.txt"]);
        let typed = f.find(&json!({ "pattern": "src" })).unwrap();
        assert_eq!(typed[0]["type"], "dir");
    }

    #[test]
    fn grep_finds_lines_with_context_and_skips_binary_files() {
        let (_d, f) = files();
        put(&f, "/workspace/a.txt", "one\nNeedle two\nthree\r\nfour");
        f.write(&json!({ "path": "/workspace/bin.dat", "data": B64.encode([0u8, b'n', b'e', b'e', b'd', b'l', b'e']) })).unwrap();
        let hits = f.grep(&json!({ "query": "needle", "ignoreCase": true, "context": 1 })).unwrap();
        assert_eq!(hits.as_array().unwrap().len(), 1);
        assert_eq!((hits[0]["path"].as_str(), hits[0]["line"].as_u64(), hits[0]["text"].as_str()), (Some("/workspace/a.txt"), Some(2), Some("Needle two")));
        assert_eq!(hits[0]["context"].as_array().unwrap().len(), 3);
        assert_eq!(hits[0]["context"][1]["isMatch"], true);
        assert!(f.grep(&json!({ "query": "needle" })).unwrap().as_array().unwrap().is_empty(), "case matters unless asked");
        let literal = f.grep(&json!({ "query": "t.o", "regex": false })).unwrap();
        assert!(literal.as_array().unwrap().is_empty(), "a plain query is not a pattern");
        assert_eq!(f.grep(&json!({ "query": "t.o", "regex": true })).unwrap().as_array().unwrap().len(), 1);
        assert!(f.grep(&json!({ "query": "(", "regex": true })).is_err());
    }

    #[test]
    fn a_symlink_that_leaves_the_root_is_not_read_written_or_deleted_through() {
        let (d, f) = files();
        let outside = d.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "secret").unwrap();
        std::os::unix::fs::symlink(&outside, f.root().join("link")).unwrap();
        assert_eq!(f.read(&json!({ "path": "/workspace/link/secret.txt" })).unwrap_err().code.as_deref(), Some("EACCES"));
        assert_eq!(f.write(&json!({ "path": "/workspace/link/new.txt", "data": "" })).unwrap_err().code.as_deref(), Some("EACCES"));
        assert_eq!(f.rm(&json!({ "path": "/workspace/link/secret.txt" })).unwrap_err().code.as_deref(), Some("EACCES"));
        assert!(outside.join("secret.txt").exists() && !outside.join("new.txt").exists());
        // even the link itself, which points outside, is judged by where it leads
        assert_eq!(f.rm(&json!({ "path": "/workspace/link" })).unwrap_err().code.as_deref(), Some("EACCES"));
        assert!(outside.join("secret.txt").exists());
    }

    #[test]
    fn delete_refuses_the_root_and_needs_recursive_for_a_folder() {
        let (_d, f) = files();
        put(&f, "/workspace/d/a.txt", "x");
        assert_eq!(f.rm(&json!({ "path": "/workspace" })).unwrap_err().code.as_deref(), Some("EPERM"));
        assert!(f.rm(&json!({ "path": "/workspace/d" })).is_err());
        f.rm(&json!({ "path": "/workspace/d", "recursive": true })).unwrap();
        assert!(f.rm(&json!({ "path": "/workspace/d" })).is_err());
        f.rm(&json!({ "path": "/workspace/d", "force": true })).unwrap();
        put(&f, "/workspace/m.txt", "x");
        f.rename(&json!({ "from": "/workspace/m.txt", "to": "/workspace/n.txt" })).unwrap();
        assert!(f.stat(&json!({ "path": "/workspace/m.txt" })).is_err() && f.stat(&json!({ "path": "/workspace/n.txt" })).is_ok());
    }

    #[test]
    fn scoped_calls_read_write_list_and_hash_an_app_folder() {
        let (_d, f) = files();
        let app = |path: &str| json!({ "root": "/workspace/apps/x", "path": path });
        f.static_mkdir(&app("assets")).unwrap();
        let first = f.static_write(&json!({ "root": "/workspace/apps/x", "path": "assets/a.txt", "text": "hi", "expectedRevision": "absent" })).unwrap();
        assert_eq!(first["revision"], sha256_hex(b"hi"));
        let read = f.static_read(&app("assets/a.txt")).unwrap();
        assert_eq!((B64.decode(read["data"].as_str().unwrap()).unwrap(), read["revision"].as_str()), (b"hi".to_vec(), Some(sha256_hex(b"hi").as_str())));
        let conflict = f.static_write(&json!({ "root": "/workspace/apps/x", "path": "assets/a.txt", "text": "no", "expectedRevision": "absent" })).unwrap_err();
        assert_eq!(conflict.conflict.unwrap()["code"], "exists");
        f.static_write(&json!({ "root": "/workspace/apps/x", "path": "assets/a.txt", "text": "ho", "expectedRevision": first["revision"] })).unwrap();
        let list = f.static_list(&app("assets")).unwrap();
        assert_eq!(list["entries"][0]["path"], "assets/a.txt");
        assert_eq!(list["entries"][0]["type"], "file");
        let id = f.static_identity(&json!({ "root": "/workspace/apps/x" })).unwrap();
        assert_eq!(id["files"]["assets/a.txt"], sha256_hex(b"ho"));
        let again = f.static_identity(&json!({ "root": "/workspace/apps/x" })).unwrap();
        assert_eq!(id["identity"], again["identity"]);
        f.static_write(&json!({ "root": "/workspace/apps/x", "path": "assets/b.txt", "text": "z", "expectedRevision": "absent" })).unwrap();
        assert_ne!(f.static_identity(&json!({ "root": "/workspace/apps/x" })).unwrap()["identity"], id["identity"], "a new file changes the folder's identity");
    }

    #[test]
    fn scoped_calls_follow_no_symlink_and_refuse_traversal_and_unconditional_writes() {
        let (d, f) = files();
        let outside = d.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "secret").unwrap();
        std::fs::create_dir_all(f.root().join("apps/x")).unwrap();
        std::os::unix::fs::symlink(&outside, f.root().join("apps/x/dir")).unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), f.root().join("apps/x/file")).unwrap();
        let root = "/workspace/apps/x";
        assert_eq!(f.static_read(&json!({ "root": root, "path": "dir/secret.txt" })).unwrap_err().code.as_deref(), Some("EACCES"));
        assert_eq!(f.static_read(&json!({ "root": root, "path": "file" })).unwrap_err().code.as_deref(), Some("EACCES"));
        assert_eq!(
            f.static_write(&json!({ "root": root, "path": "file", "text": "x", "expectedRevision": "absent" })).unwrap_err().code.as_deref(),
            Some("EACCES")
        );
        assert_eq!(std::fs::read_to_string(outside.join("secret.txt")).unwrap(), "secret");
        for bad in ["../x", "a/../b", "/etc/passwd", "a\\b", "./a"] {
            assert_eq!(f.static_read(&json!({ "root": root, "path": bad })).unwrap_err().code.as_deref(), Some("EACCES"), "{bad}");
        }
        assert_eq!(f.static_write(&json!({ "root": root, "path": "ok", "text": "x" })).unwrap_err().code.as_deref(), Some("EINVAL"));
        assert_eq!(
            f.static_write(&json!({ "root": root, "path": "ok", "text": "x".repeat(600_000), "expectedRevision": "absent" })).unwrap_err().code.as_deref(),
            Some("EFBIG")
        );
        // a root that itself passes through a link is refused as well
        std::os::unix::fs::symlink(&outside, f.root().join("apps/y")).unwrap();
        assert_eq!(f.static_read(&json!({ "root": "/workspace/apps/y", "path": "secret.txt" })).unwrap_err().code.as_deref(), Some("EACCES"));
    }

    #[test]
    fn skills_are_listed_from_their_front_matter() {
        let (_d, f) = files();
        put(&f, "/workspace/skills/deploy/SKILL.md", "---\nname: deploy\ndescription: \"Ship it\"\n---\nbody");
        put(&f, "/workspace/skills/empty/SKILL.md", "no front matter");
        let list = f.skills_list().unwrap();
        assert_eq!(list["skills"][0], json!({ "name": "deploy", "description": "Ship it", "path": "/workspace/skills/deploy/SKILL.md" }));
        assert_eq!(list["skills"][1]["description"], "");
    }

    #[test]
    fn the_glob_rules_match_the_tools_reading() {
        let g = |p: &str, s: &str| glob_regex(p).is_match(s);
        assert!(
            g("**", "a/b/c")
                && g("*.rs", "a.rs")
                && !g("*.rs", "a/b.rs")
                && g("**/*.rs", "b.rs")
                && g("**/*.rs", "a/b.rs")
                && g("a?c", "abc")
                && !g("a?c", "a/c")
                && g("a.b", "a.b")
                && !g("a.b", "aXb")
        );
    }
}
