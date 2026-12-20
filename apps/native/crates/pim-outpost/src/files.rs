//! The space's files on this computer: `/workspace` is one shared folder, and every call names a path under it. Reads and listings,
//! searches, and writes that are conditional on the version the writer last read (`expectedHash`), so a file someone else changed is
//! reported as a conflict instead of overwritten.
//!
//! A path is checked to stay in the folder after links are followed. A file is opened without following a link in its last
//! component (`O_NOFOLLOW`), and the scoped operations a hosted app uses (`scoped.rs`) open each folder on the way the same way.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use regex::{Regex, RegexBuilder};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::error::{CallError, CallResult};

pub const WORKSPACE: &str = "/workspace";
/// The most bytes one read returns; larger files are read in parts.
pub const MAX_READ_BYTES: u64 = 1_048_576;
/// The largest file whose sha256 `stat` and `write` give: the hash is of the whole file, so bigger files have none.
pub const HASH_MAX_BYTES: u64 = 5 * 1_048_576;
const MAX_GREP_FILE_BYTES: u64 = 10_000_000;
const SNIFF_BYTES: usize = 8192;

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// What a write gives back: the file as it is now.
#[derive(Debug, Clone, PartialEq)]
pub struct WriteResult {
    pub path: String,
    pub sha256: Option<String>,
    pub size: u64,
    pub mtime: f64,
}

impl WriteResult {
    pub fn to_json(&self) -> Value {
        json!({ "path": self.path, "sha256": self.sha256, "size": self.size, "mtime": self.mtime })
    }
}

/// Where the bytes of a write come from.
pub enum Source<'a> {
    Data(&'a [u8]),
    /// A file beside the target written in parts, which takes the target's place.
    Staged(PathBuf),
}

pub fn now_ms_f64() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

fn mtime_ms(meta: &fs::Metadata) -> f64 {
    meta.mtime() as f64 * 1000.0 + (meta.mtime_nsec() as f64 / 1_000_000.0)
}

/// Writes that take part share a queue per target, so two writes to one file are never interleaved. Programs a shell runs do not take part.
fn write_lock(key: String) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    let mut map = LOCKS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    // A lock nobody else holds is dropped here, so the map does not grow with every file ever written.
    map.retain(|_, lock| Arc::strong_count(lock) > 1);
    map.entry(key).or_default().clone()
}

/// `/workspace/a/b` as `a/b`: the part of an absolute path after the workspace folder, or a refusal for anything outside it.
pub fn relative(virtual_path: &str) -> CallResult<String> {
    if !virtual_path.starts_with('/') || virtual_path.contains('\0') {
        return Err(CallError::invalid(format!("{virtual_path} is not an absolute path under {WORKSPACE}")));
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in virtual_path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    let resolved = format!("/{}", parts.join("/"));
    if resolved == WORKSPACE {
        return Ok(String::new());
    }
    match resolved.strip_prefix("/workspace/") {
        Some(rest) => Ok(rest.to_string()),
        None => Err(CallError::new("EACCES", format!("{virtual_path} is outside {WORKSPACE}"))),
    }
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
    RegexBuilder::new(&source).dot_matches_new_line(true).build().expect("an escaped glob is a regex")
}

fn globs(value: Option<&Value>) -> Vec<Regex> {
    match value {
        Some(Value::Array(list)) => list.iter().filter_map(Value::as_str).map(glob_regex).collect(),
        Some(Value::String(one)) => vec![glob_regex(one)],
        _ => Vec::new(),
    }
}

fn page<T: Clone>(items: &[T], args: &Value) -> Vec<T> {
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let limit = args.get("limit").and_then(Value::as_u64).map(|l| l as usize).unwrap_or(usize::MAX);
    items.iter().skip(offset).take(limit).cloned().collect()
}

struct Walked {
    relative: String,
    local: PathBuf,
    directory: bool,
}

/// Everything under `folder`, depth first in name order. Excluded paths are skipped with everything below them; links are listed but
/// not followed.
fn walk(folder: &Path, exclude: &[Regex], prefix: &str, out: &mut Vec<Walked>, stop_at: usize) {
    let Ok(read) = fs::read_dir(folder) else { return };
    let mut entries: Vec<_> = read.filter_map(Result::ok).collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        if out.len() >= stop_at {
            return;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let rel = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
        if exclude.iter().any(|g| g.is_match(&rel)) {
            continue;
        }
        let directory = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        out.push(Walked { relative: rel.clone(), local: entry.path(), directory });
        if directory {
            walk(&entry.path(), exclude, &rel, out, stop_at);
        }
    }
}

/// The files of one root, as the space names them.
pub struct FileOps {
    root: PathBuf,
}

impl FileOps {
    /// `root` must exist; it is resolved once, so every later check compares real paths.
    pub fn new(root: impl AsRef<Path>) -> CallResult<FileOps> {
        let root = fs::canonicalize(root.as_ref()).map_err(|e| CallError::io(&e, WORKSPACE))?;
        Ok(FileOps { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn virtual_of(&self, local: &Path) -> String {
        match local.strip_prefix(&self.root) {
            Ok(rest) if rest.as_os_str().is_empty() => WORKSPACE.to_string(),
            Ok(rest) => format!("{WORKSPACE}/{}", rest.to_string_lossy()),
            Err(_) => local.to_string_lossy().into_owned(),
        }
    }

    /// The local path for a space's path, checked to be in the root after links are followed: the deepest part of it that exists must
    /// resolve inside.
    pub fn local(&self, virtual_path: &str) -> CallResult<PathBuf> {
        let rest = relative(virtual_path)?;
        let target = if rest.is_empty() { self.root.clone() } else { rest.split('/').fold(self.root.clone(), |p, part| p.join(part)) };
        let mut existing = target.clone();
        loop {
            match fs::canonicalize(&existing) {
                Ok(real) => {
                    if real != self.root && !real.starts_with(&self.root) {
                        return Err(CallError::new("EACCES", format!("{virtual_path} leads outside {WORKSPACE}")));
                    }
                    return Ok(target);
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound && existing != self.root => {
                    existing = existing.parent().map(Path::to_path_buf).unwrap_or_else(|| self.root.clone());
                }
                Err(e) => return Err(CallError::io(&e, virtual_path)),
            }
        }
    }

    /// Opens what a path names without following a link in its last component. The path was resolved first, so a link met on the
    /// way has already been checked to stay inside; one planted afterwards in the last place is refused.
    fn open_real(&self, file: &Path, options: &mut OpenOptions, virtual_path: &str) -> CallResult<File> {
        let real = match fs::canonicalize(file) {
            Ok(real) => real,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => file.to_path_buf(),
            Err(e) => return Err(CallError::io(&e, virtual_path)),
        };
        options.custom_flags(libc::O_NOFOLLOW).open(&real).map_err(|e| CallError::io(&e, virtual_path))
    }

    // ---- stat, read, list ----

    pub fn stat(&self, virtual_path: &str) -> CallResult<Value> {
        let file = self.local(virtual_path)?;
        let meta = fs::metadata(&file).map_err(|e| CallError::io(&e, virtual_path))?;
        let link = fs::symlink_metadata(&file).map_err(|e| CallError::io(&e, virtual_path))?;
        let sha = if meta.is_file() && meta.len() <= HASH_MAX_BYTES {
            Some(sha256_hex(&fs::read(&file).map_err(|e| CallError::io(&e, virtual_path))?))
        } else {
            None
        };
        Ok(json!({
            "name": file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
            "inode": meta.ino(),
            "mode": meta.mode(),
            "mtime": mtime_ms(&meta),
            "size": meta.len(),
            "isFile": meta.is_file(),
            "isDirectory": meta.is_dir(),
            "isSymbolicLink": link.file_type().is_symlink(),
            "sha256": sha,
        }))
    }

    pub fn read(&self, virtual_path: &str, offset: u64, length: Option<u64>) -> CallResult<Value> {
        let file = self.local(virtual_path)?;
        let mut handle = self.open_real(&file, OpenOptions::new().read(true), virtual_path)?;
        let size = handle.metadata().map_err(|e| CallError::io(&e, virtual_path))?.len();
        if handle.metadata().map(|m| m.is_dir()).unwrap_or(false) {
            return Err(CallError::new("EISDIR", format!("EISDIR: is a directory, read '{virtual_path}'")));
        }
        let want = length.unwrap_or(MAX_READ_BYTES).min(MAX_READ_BYTES).min(size.saturating_sub(offset));
        let mut buffer = vec![0u8; want as usize];
        if want > 0 {
            handle.seek(SeekFrom::Start(offset)).map_err(|e| CallError::io(&e, virtual_path))?;
            let mut filled = 0;
            while filled < buffer.len() {
                match handle.read(&mut buffer[filled..]) {
                    Ok(0) => break,
                    Ok(n) => filled += n,
                    Err(e) => return Err(CallError::io(&e, virtual_path)),
                }
            }
            buffer.truncate(filled);
        }
        Ok(json!({ "data": B64.encode(&buffer), "size": size }))
    }

    pub fn readdir(&self, virtual_path: &str, args: &Value) -> CallResult<Value> {
        let folder = self.local(virtual_path)?;
        let mut names: Vec<String> = fs::read_dir(&folder)
            .map_err(|e| CallError::io(&e, virtual_path))?
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        let parent = self.virtual_of(&folder);
        let mut entries = Vec::new();
        for name in page(&names, args) {
            let full = folder.join(&name);
            let Ok(link) = fs::symlink_metadata(&full) else { continue };
            // A link's size and type are its target's, when it has one.
            let meta = if link.file_type().is_symlink() { fs::metadata(&full).unwrap_or_else(|_| link.clone()) } else { link.clone() };
            entries.push(json!({
                "name": name,
                "parentPath": parent,
                "size": if meta.is_dir() { 0 } else { meta.len() },
                "mtime": mtime_ms(&meta),
                "isFile": meta.is_file(),
                "isDirectory": meta.is_dir(),
                "isSymbolicLink": link.file_type().is_symlink(),
            }));
        }
        Ok(Value::Array(entries))
    }

    pub fn find(&self, args: &Value) -> CallResult<Value> {
        let folder = self.local(args.get("path").and_then(Value::as_str).unwrap_or(WORKSPACE))?;
        let pattern = glob_regex(args.get("pattern").and_then(Value::as_str).unwrap_or("**"));
        let end = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize
            + args.get("limit").and_then(Value::as_u64).map(|l| l as usize).unwrap_or(usize::MAX / 2);
        let mut walked = Vec::new();
        walk(&folder, &globs(args.get("exclude")), "", &mut walked, usize::MAX);
        let mut found = Vec::new();
        for entry in walked {
            if !pattern.is_match(&entry.relative) {
                continue;
            }
            found.push(json!({ "path": self.virtual_of(&entry.local), "type": if entry.directory { "dir" } else { "file" } }));
            if found.len() >= end {
                break;
            }
        }
        Ok(Value::Array(page(&found, args)))
    }

    pub fn grep(&self, args: &Value) -> CallResult<Value> {
        let target = self.local(args.get("path").and_then(Value::as_str).unwrap_or(WORKSPACE))?;
        let query = args.get("query").and_then(Value::as_str).unwrap_or("");
        let source = if args.get("regex").and_then(Value::as_bool) == Some(true) { query.to_string() } else { regex::escape(query) };
        let matcher = RegexBuilder::new(&source)
            .case_insensitive(args.get("ignoreCase").and_then(Value::as_bool) == Some(true))
            .build()
            .map_err(|e| CallError::invalid(format!("That is not a pattern this computer can search with: {e}")))?;
        let context = args.get("context").and_then(Value::as_u64).unwrap_or(0).min(10) as usize;
        let include = args.get("include").map(|v| globs(Some(v)));
        let end = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize
            + args.get("limit").and_then(Value::as_u64).map(|l| l as usize).unwrap_or(usize::MAX / 2);
        let mut files = Vec::new();
        if fs::metadata(&target).map_err(|e| CallError::io(&e, &self.virtual_of(&target)))?.is_dir() {
            let mut walked = Vec::new();
            walk(&target, &globs(args.get("exclude")), "", &mut walked, usize::MAX);
            for entry in walked {
                if entry.directory || include.as_ref().is_some_and(|inc| !inc.iter().any(|g| g.is_match(&entry.relative))) {
                    continue;
                }
                files.push(entry.local);
            }
        } else {
            files.push(target);
        }
        let mut matches = Vec::new();
        for file in files {
            matches.extend(self.grep_file(&file, &matcher, context));
            if matches.len() >= end {
                break;
            }
        }
        Ok(Value::Array(page(&matches, args)))
    }

    fn grep_file(&self, file: &Path, matcher: &Regex, context: usize) -> Vec<Value> {
        let Ok(meta) = fs::metadata(file) else { return Vec::new() };
        if meta.len() > MAX_GREP_FILE_BYTES {
            return Vec::new();
        }
        let Ok(bytes) = fs::read(file) else { return Vec::new() };
        if bytes[..bytes.len().min(SNIFF_BYTES)].contains(&0) {
            return Vec::new();
        }
        let text = String::from_utf8_lossy(&bytes);
        let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
        let path = self.virtual_of(file);
        let mut found = Vec::new();
        for (index, line) in lines.iter().enumerate() {
            if !matcher.is_match(line) {
                continue;
            }
            let mut hit = json!({ "path": path, "line": index + 1, "text": line });
            if context > 0 {
                let from = index.saturating_sub(context);
                let to = (index + context).min(lines.len() - 1);
                hit["context"] = Value::Array((from..=to).map(|n| json!({ "line": n + 1, "text": lines[n], "isMatch": matcher.is_match(lines[n]) })).collect());
            }
            found.push(hit);
        }
        found
    }

    // ---- writes ----

    pub fn mkdir(&self, virtual_path: &str, recursive: bool) -> CallResult<()> {
        let folder = self.local(virtual_path)?;
        let made = if recursive { fs::create_dir_all(&folder) } else { fs::create_dir(&folder) };
        made.map_err(|e| CallError::io(&e, virtual_path))
    }

    pub fn rm(&self, virtual_path: &str, recursive: bool, force: bool) -> CallResult<()> {
        let file = self.local(virtual_path)?;
        if file == self.root {
            return Err(CallError::new("EPERM", format!("{WORKSPACE} itself can't be deleted")));
        }
        let removed = match fs::symlink_metadata(&file) {
            Ok(meta) if meta.is_dir() => {
                if recursive {
                    fs::remove_dir_all(&file)
                } else {
                    fs::remove_dir(&file)
                }
            }
            Ok(_) => fs::remove_file(&file),
            Err(e) => Err(e),
        };
        match removed {
            Err(e) if force && e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            other => other.map_err(|e| CallError::io(&e, virtual_path)),
        }
    }

    pub fn rename(&self, from: &str, to: &str) -> CallResult<()> {
        fs::rename(self.local(from)?, self.local(to)?).map_err(|e| CallError::io(&e, from))
    }

    /// Appends bytes to a file, creating it: how a large file is written in parts to a staging file before it takes its place.
    pub fn append(&self, virtual_path: &str, data: &[u8]) -> CallResult<()> {
        let file = self.local(virtual_path)?;
        let target = fs::canonicalize(&file).unwrap_or(file);
        let parent = target.parent().map(Path::to_path_buf).unwrap_or_default();
        let lock = write_lock(format!("{}:{}", parent.display(), target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()));
        let _held = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut handle = self.open_real(&target, OpenOptions::new().append(true).create(true).mode(0o666), virtual_path)?;
        handle.write_all(data).map_err(|e| CallError::io(&e, virtual_path))
    }

    /// Writes `data` over a file, or puts a staged file in its place, only if the file is the version `expected` names
    /// (`"absent"` to create only, or the sha256 last read). A write that finds anything else changes nothing and says what is there.
    pub fn write(&self, virtual_path: &str, source: Source<'_>, expected: Option<&str>, mode: Option<u32>) -> CallResult<WriteResult> {
        let file = self.local(virtual_path)?;
        // A link that leads nowhere has no target to write through: it is replaced.
        let target = match fs::canonicalize(&file) {
            Ok(real) => real,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => file.clone(),
            Err(e) => return Err(CallError::io(&e, virtual_path)),
        };
        let parent = target.parent().map(Path::to_path_buf).unwrap_or_default();
        let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let lock = write_lock(format!("{}:{name}", parent.display()));
        let _held = lock.lock().unwrap_or_else(|e| e.into_inner());

        let (temp, owns_temp) = match &source {
            Source::Staged(path) => (path.clone(), false),
            Source::Data(_) => (parent.join(format!(".{name}.pim-{}", uuid::Uuid::new_v4())), true),
        };
        let cleanup = |temp: &Path| {
            let _ = fs::remove_file(temp);
        };
        let outcome = (|| -> CallResult<WriteResult> {
            if let Source::Data(data) = &source {
                let mut handle = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(mode.unwrap_or(0o666) & 0o777)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&temp)
                    .map_err(|e| CallError::io(&e, virtual_path))?;
                handle.write_all(data).and_then(|_| handle.sync_all()).map_err(|e| CallError::io(&e, virtual_path))?;
            }
            let before = match fs::metadata(&target) {
                Ok(meta) => Some(meta),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(e) => return Err(CallError::io(&e, virtual_path)),
            };
            if before.as_ref().is_some_and(fs::Metadata::is_dir) {
                return Err(CallError::new("EISDIR", format!("EISDIR: is a directory, open '{virtual_path}'")));
            }
            if let Some(expected) = expected {
                // A conditional write naming a version hashes the file it would replace whatever its size; only the reported hash stays bounded.
                let hash = match &before {
                    Some(meta) if meta.len() <= HASH_MAX_BYTES || expected != "absent" => {
                        Some(sha256_hex(&fs::read(&target).map_err(|e| CallError::io(&e, virtual_path))?))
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
                    let message = match code {
                        "exists" => "already exists",
                        "missing" => "is gone",
                        _ => "changed since it was read",
                    };
                    return Err(CallError {
                        message: format!("{virtual_path} {message}"),
                        code: Some("conflict".into()),
                        conflict: Some(json!({
                            "error": "conflict",
                            "code": code,
                            "path": virtual_path,
                            "expectedHash": expected,
                            "currentHash": hash,
                            "currentSize": before.as_ref().map(|m| m.len()),
                            "currentMtime": before.as_ref().map(mtime_ms),
                        })),
                    });
                }
            }
            if let Some(before) = &before {
                fs::set_permissions(&temp, fs::Permissions::from_mode(before.mode() & 0o7777)).map_err(|e| CallError::io(&e, virtual_path))?;
            }
            let written = fs::metadata(&temp).map_err(|e| CallError::io(&e, virtual_path))?;
            let hash = if written.len() <= HASH_MAX_BYTES {
                Some(match &source {
                    Source::Data(data) => sha256_hex(data),
                    Source::Staged(_) => sha256_hex(&fs::read(&temp).map_err(|e| CallError::io(&e, virtual_path))?),
                })
            } else {
                None
            };
            fs::rename(&temp, &target).map_err(|e| CallError::io(&e, virtual_path))?;
            Ok(WriteResult { path: virtual_path.to_string(), sha256: hash, size: written.len(), mtime: mtime_ms(&written) })
        })();
        if outcome.is_err() && owns_temp {
            cleanup(&temp);
        }
        outcome
    }

    /// Edits a text file: each edit's `old` text must occur exactly once in the file as it was read, and no two edits may overlap.
    /// The write is conditional on the version read (or on `expected`, when the caller read it earlier).
    pub fn edit(&self, virtual_path: &str, edits: &[(String, String)], expected: Option<&str>) -> CallResult<WriteResult> {
        let file = self.local(virtual_path)?;
        let bytes = fs::read(&file).map_err(|e| CallError::io(&e, virtual_path))?;
        let text = String::from_utf8(bytes.clone()).map_err(|_| CallError::invalid(format!("{virtual_path} is not text")))?;
        let mut spans: Vec<(usize, usize, &str)> = Vec::new();
        for (old, new) in edits {
            if old.is_empty() {
                return Err(CallError::invalid("An edit needs the text it replaces"));
            }
            let mut found = text.match_indices(old.as_str());
            let (at, _) = found.next().ok_or_else(|| CallError::invalid(format!("The text to replace was not found in {virtual_path}")))?;
            if found.next().is_some() {
                return Err(CallError::invalid(format!("The text to replace occurs more than once in {virtual_path}; include more around it")));
            }
            spans.push((at, at + old.len(), new));
        }
        spans.sort_by_key(|s| s.0);
        if spans.windows(2).any(|w| w[0].1 > w[1].0) {
            return Err(CallError::invalid("Two edits overlap"));
        }
        let mut out = String::with_capacity(text.len());
        let mut cursor = 0;
        for (from, to, new) in spans {
            out.push_str(&text[cursor..from]);
            out.push_str(new);
            cursor = to;
        }
        out.push_str(&text[cursor..]);
        let read_hash = sha256_hex(&bytes);
        self.write(virtual_path, Source::Data(out.as_bytes()), Some(expected.unwrap_or(&read_hash)), None)
    }

    /// One call of the files protocol. Returns `None` for an op that is not a file op, so the caller can try its others.
    pub fn call(&self, op: &str, args: &Value) -> Option<CallResult<Value>> {
        let path = || args.get("path").and_then(Value::as_str).unwrap_or(WORKSPACE).to_string();
        let flag = |key: &str| args.get(key).and_then(Value::as_bool) == Some(true);
        Some(match op {
            "stat" => self.stat(&path()),
            "read" => self.read(&path(), args.get("offset").and_then(Value::as_u64).unwrap_or(0), args.get("length").and_then(Value::as_u64)),
            "write" => self.call_write(args),
            "mkdir" => self.mkdir(&path(), flag("recursive")).map(|_| Value::Null),
            "rm" => self.rm(&path(), flag("recursive"), flag("force")).map(|_| Value::Null),
            "rename" => {
                let (from, to) = (args.get("from").and_then(Value::as_str).unwrap_or(""), args.get("to").and_then(Value::as_str).unwrap_or(""));
                self.rename(from, to).map(|_| Value::Null)
            }
            "readdir" => self.readdir(&path(), args),
            "find" => self.find(args),
            "grep" => self.grep(args),
            // Nothing is watched here, so there is nothing to let go of.
            "unwatch" | "unwatch_all" => Ok(Value::Null),
            "watch" => Err(CallError::unsupported("This computer doesn't watch files yet. Update pim-computer.")),
            _ => return None,
        })
    }

    fn call_write(&self, args: &Value) -> CallResult<Value> {
        let path = args.get("path").and_then(Value::as_str).unwrap_or("");
        let data = B64.decode(args.get("data").and_then(Value::as_str).unwrap_or("")).map_err(|_| CallError::invalid("data must be base64"))?;
        if args.get("append").and_then(Value::as_bool) == Some(true) {
            self.append(path, &data)?;
            return Ok(Value::Null);
        }
        let expected = args.get("expectedHash").and_then(Value::as_str);
        let mode = args.get("mode").and_then(Value::as_u64).map(|m| m as u32 & 0o777);
        let result = match args.get("from").and_then(Value::as_str) {
            Some(from) => self.write(path, Source::Staged(self.local(from)?), expected, mode)?,
            None => self.write(path, Source::Data(&data), expected, mode)?,
        };
        Ok(result.to_json())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ops() -> (tempfile::TempDir, FileOps) {
        let dir = tempfile::tempdir().unwrap();
        let ops = FileOps::new(dir.path()).unwrap();
        (dir, ops)
    }

    fn put(ops: &FileOps, path: &str, text: &str) -> WriteResult {
        let parent = path.rsplit_once('/').map(|(p, _)| p).filter(|p| !p.is_empty()).unwrap_or("/workspace");
        ops.mkdir(parent, true).unwrap();
        ops.write(path, Source::Data(text.as_bytes()), None, None).unwrap()
    }

    #[test]
    fn paths_are_confined_to_the_workspace() {
        assert_eq!(relative("/workspace").unwrap(), "");
        assert_eq!(relative("/workspace/a/./b/../c").unwrap(), "a/c");
        assert_eq!(relative("/workspace/../etc/passwd").unwrap_err().code.as_deref(), Some("EACCES"));
        assert_eq!(relative("/workspace/../../workspace/x").unwrap(), "x");
        assert_eq!(relative("workspace/a").unwrap_err().code.as_deref(), Some("EINVAL"));
        assert_eq!(relative("/workspacefoo").unwrap_err().code.as_deref(), Some("EACCES"));
    }

    #[test]
    fn a_link_that_leaves_the_folder_is_refused_even_for_files_that_do_not_exist_yet() {
        let (dir, ops) = ops();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.txt"), "secret").unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join("escape")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret.txt"), dir.path().join("secret-link")).unwrap();
        for path in ["/workspace/escape/secret.txt", "/workspace/escape/new.txt", "/workspace/secret-link"] {
            assert_eq!(ops.read(path, 0, None).unwrap_err().code.as_deref(), Some("EACCES"), "{path}");
        }
        assert_eq!(ops.write("/workspace/escape/new.txt", Source::Data(b"x"), None, None).unwrap_err().code.as_deref(), Some("EACCES"));
        assert!(!outside.path().join("new.txt").exists());
    }

    #[test]
    fn a_link_inside_the_folder_is_followed_and_reported_as_a_link() {
        let (dir, ops) = ops();
        put(&ops, "/workspace/real.txt", "real");
        std::os::unix::fs::symlink(dir.path().join("real.txt"), dir.path().join("alias.txt")).unwrap();
        let stat = ops.stat("/workspace/alias.txt").unwrap();
        assert_eq!((stat["isSymbolicLink"].as_bool(), stat["size"].as_u64()), (Some(true), Some(4)));
        let data = ops.read("/workspace/alias.txt", 0, None).unwrap();
        assert_eq!(B64.decode(data["data"].as_str().unwrap()).unwrap(), b"real");
    }

    #[test]
    fn write_and_stat_agree_on_the_hash_and_reads_come_in_parts() {
        let (_dir, ops) = ops();
        let written = put(&ops, "/workspace/dir/a.txt", "hello world");
        assert_eq!(written.sha256.as_deref(), Some(sha256_hex(b"hello world").as_str()));
        assert_eq!(ops.stat("/workspace/dir/a.txt").unwrap()["sha256"], json!(written.sha256));
        let part = ops.read("/workspace/dir/a.txt", 6, Some(3)).unwrap();
        assert_eq!((B64.decode(part["data"].as_str().unwrap()).unwrap(), part["size"].as_u64()), (b"wor".to_vec(), Some(11)));
        assert_eq!(ops.read("/workspace/dir/a.txt", 50, None).unwrap()["data"], json!(""));
    }

    #[test]
    fn a_conditional_write_names_exactly_the_version_it_replaces() {
        let (_dir, ops) = ops();
        let first = put(&ops, "/workspace/a.txt", "one");
        let hash = first.sha256.unwrap();
        // "absent" only creates.
        let exists = ops.write("/workspace/a.txt", Source::Data(b"x"), Some("absent"), None).unwrap_err();
        assert_eq!(exists.code.as_deref(), Some("conflict"));
        assert_eq!(exists.conflict.as_ref().unwrap()["code"], "exists");
        assert_eq!(exists.conflict.as_ref().unwrap()["currentHash"], json!(hash));
        // A missing file has no version to match.
        let missing = ops.write("/workspace/nope.txt", Source::Data(b"x"), Some(&hash), None).unwrap_err();
        assert_eq!(missing.conflict.as_ref().unwrap()["code"], "missing");
        // Somebody else changed it: a stale hash writes nothing.
        ops.write("/workspace/a.txt", Source::Data(b"two"), Some(&hash), None).unwrap();
        let stale = ops.write("/workspace/a.txt", Source::Data(b"three"), Some(&hash), None).unwrap_err();
        assert_eq!(stale.conflict.as_ref().unwrap()["code"], "hash_mismatch");
        assert_eq!(fs::read_to_string(ops.local("/workspace/a.txt").unwrap()).unwrap(), "two");
        // Creating with "absent" works when it is not there, and leaves no staging file behind.
        ops.write("/workspace/new.txt", Source::Data(b"n"), Some("absent"), None).unwrap();
        let leftovers: Vec<_> =
            fs::read_dir(ops.root()).unwrap().filter_map(Result::ok).filter(|e| e.file_name().to_string_lossy().contains(".pim-")).collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
    }

    #[test]
    fn a_write_keeps_the_mode_of_the_file_it_replaces() {
        let (_dir, ops) = ops();
        let path = "/workspace/run.sh";
        ops.write(path, Source::Data(b"#!/bin/sh\n"), None, Some(0o755)).unwrap();
        ops.write(path, Source::Data(b"#!/bin/sh\necho\n"), None, None).unwrap();
        assert_eq!(fs::metadata(ops.local(path).unwrap()).unwrap().mode() & 0o777, 0o755);
    }

    #[test]
    fn a_transfer_stages_chunks_then_swaps_them_in_under_the_same_condition() {
        let (_dir, ops) = ops();
        let call = |op: &str, args: Value| ops.call(op, &args).unwrap();
        let dest = "/workspace/out/big.bin";
        let temp = "/workspace/out/.big.bin.pim-transfer-1.tmp";
        call("mkdir", json!({ "path": "/workspace/out", "recursive": true })).unwrap();
        let payload: Vec<u8> = (0..=255u8).cycle().take(3000).collect();
        for chunk in payload.chunks(1024) {
            call("write", json!({ "path": temp, "data": B64.encode(chunk), "append": true })).unwrap();
        }
        let done = call("write", json!({ "path": dest, "from": temp, "expectedHash": "absent" })).unwrap();
        assert_eq!(done["sha256"], json!(sha256_hex(&payload)));
        assert!(!ops.local(temp).unwrap().exists(), "the staging file took the target's place");
        assert_eq!(fs::read(ops.local(dest).unwrap()).unwrap(), payload);
        // A second transfer onto it, still expecting nothing there, is a conflict and the destination is untouched.
        call("write", json!({ "path": temp, "data": B64.encode(b"other"), "append": true })).unwrap();
        let err = call("write", json!({ "path": dest, "from": temp, "expectedHash": "absent" })).unwrap_err();
        assert_eq!(err.conflict.as_ref().unwrap()["code"], "exists");
        assert_eq!(fs::read(ops.local(dest).unwrap()).unwrap(), payload);
        call("rm", json!({ "path": temp, "force": true })).unwrap();
        call("rm", json!({ "path": temp, "force": true })).unwrap();
    }

    #[test]
    fn edit_replaces_text_that_occurs_once_and_rejects_the_rest() {
        let (_dir, ops) = ops();
        put(&ops, "/workspace/e.txt", "alpha beta alpha gamma");
        let none = ops.edit("/workspace/e.txt", &[("delta".into(), "x".into())], None).unwrap_err();
        assert!(none.message.contains("not found"));
        let twice = ops.edit("/workspace/e.txt", &[("alpha".into(), "x".into())], None).unwrap_err();
        assert!(twice.message.contains("more than once"));
        ops.edit("/workspace/e.txt", &[("beta".into(), "B".into()), ("gamma".into(), "G".into())], None).unwrap();
        assert_eq!(fs::read_to_string(ops.local("/workspace/e.txt").unwrap()).unwrap(), "alpha B alpha G");
        // Conditional on the version the caller read.
        let stale = ops.edit("/workspace/e.txt", &[("B".into(), "b".into())], Some(&sha256_hex(b"older")));
        assert_eq!(stale.unwrap_err().conflict.unwrap()["code"], "hash_mismatch");
    }

    #[test]
    fn readdir_find_and_grep_see_the_tree_in_name_order() {
        let (_dir, ops) = ops();
        put(&ops, "/workspace/src/main.rs", "fn main() {\n    println!(\"Hello\");\n}\n");
        put(&ops, "/workspace/src/lib.rs", "pub fn hello() {}\n");
        put(&ops, "/workspace/node_modules/dep/index.js", "hello\n");
        put(&ops, "/workspace/notes.md", "hello notes\r\nsecond\r\n");
        fs::write(ops.local("/workspace/bin.dat").unwrap(), [0u8, 1, 2]).unwrap();
        let list = ops.readdir("/workspace", &json!({})).unwrap();
        let names: Vec<&str> = list.as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["bin.dat", "node_modules", "notes.md", "src"]);
        assert_eq!(ops.readdir("/workspace", &json!({ "offset": 1, "limit": 2 })).unwrap().as_array().unwrap().len(), 2);
        let found = ops.find(&json!({ "pattern": "**/*.rs", "exclude": ["node_modules"] })).unwrap();
        let paths: Vec<&str> = found.as_array().unwrap().iter().map(|e| e["path"].as_str().unwrap()).collect();
        assert_eq!(paths, ["/workspace/src/lib.rs", "/workspace/src/main.rs"]);
        let hits = ops.grep(&json!({ "query": "hello", "ignoreCase": true, "exclude": ["node_modules"], "context": 1 })).unwrap();
        let hits = hits.as_array().unwrap();
        let places: Vec<(String, u64)> = hits.iter().map(|h| (h["path"].as_str().unwrap().to_string(), h["line"].as_u64().unwrap())).collect();
        assert_eq!(places, [("/workspace/notes.md".into(), 1), ("/workspace/src/lib.rs".into(), 1), ("/workspace/src/main.rs".into(), 2)]);
        assert_eq!(hits[0]["text"], "hello notes", "a carriage return is not part of the line");
        assert_eq!(hits[2]["context"].as_array().unwrap().len(), 3);
        // A regex, and a literal that looks like one.
        assert_eq!(ops.grep(&json!({ "query": "fn \\w+\\(", "regex": true, "path": "/workspace/src" })).unwrap().as_array().unwrap().len(), 2);
        assert_eq!(ops.grep(&json!({ "query": "fn (", "path": "/workspace/src" })).unwrap().as_array().unwrap().len(), 0);
        assert_eq!(ops.grep(&json!({ "query": "(", "regex": true })).unwrap_err().code.as_deref(), Some("EINVAL"));
    }

    #[test]
    fn globs_match_like_the_tools_say() {
        assert!(glob_regex("**/*.ts").is_match("a/b/c.ts") && glob_regex("**/*.ts").is_match("c.ts"));
        assert!(glob_regex("*.ts").is_match("c.ts") && !glob_regex("*.ts").is_match("a/c.ts"));
        assert!(glob_regex("a?c").is_match("abc") && !glob_regex("a?c").is_match("a/c"));
        assert!(glob_regex("src/**").is_match("src/a/b") && glob_regex("a.b").is_match("a.b") && !glob_regex("a.b").is_match("axb"));
    }

    #[test]
    fn rm_rename_and_the_workspace_itself() {
        let (_dir, ops) = ops();
        put(&ops, "/workspace/d/a.txt", "a");
        assert_eq!(ops.rm("/workspace", true, false).unwrap_err().code.as_deref(), Some("EPERM"));
        assert_eq!(ops.rm("/workspace/d", false, false).unwrap_err().code.as_deref(), Some("ENOTEMPTY"));
        ops.rename("/workspace/d/a.txt", "/workspace/d/b.txt").unwrap();
        ops.rm("/workspace/d", true, false).unwrap();
        assert_eq!(ops.rm("/workspace/d", true, false).unwrap_err().code.as_deref(), Some("ENOENT"));
        ops.rm("/workspace/d", true, true).unwrap();
        let err = ops.stat("/workspace/d").unwrap_err();
        assert_eq!((err.code.as_deref(), err.message.as_str()), (Some("ENOENT"), "ENOENT: no such file or directory '/workspace/d'"));
    }

    #[test]
    fn writes_to_one_file_do_not_interleave() {
        let (_dir, ops) = ops();
        let ops = Arc::new(ops);
        let hash = put(&ops, "/workspace/counter.txt", "0").sha256.unwrap();
        // Ten writers all expect the version they read: exactly one wins.
        let wins: usize = (0..10)
            .map(|i| {
                let ops = ops.clone();
                let hash = hash.clone();
                std::thread::spawn(move || ops.write("/workspace/counter.txt", Source::Data(format!("writer {i}").as_bytes()), Some(&hash), None).is_ok())
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|t| t.join().unwrap() as usize)
            .sum();
        assert_eq!(wins, 1);
    }
}
