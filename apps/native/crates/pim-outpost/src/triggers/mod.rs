//! The triggers runtime on this computer: it keeps the observers (a `poll`, a `stream`) the space wants running, and only those, fences
//! what a stopped or replaced observer still says, and holds observations in a bounded spool on disk until the space has durably taken them.
//! A port of `services/computer/triggers-runtime.ts` and its host, speaking `triggers.v1` (`docs/triggers-runtime.md`).
//!
//! The space stays the authority. Which sources run, under which generation and grant, comes only from the space's `reconcile` on this
//! connection; nothing on disk starts an observer. A grant is checked before every start and on every reconcile. A `process` watch needs
//! records nothing here writes, so it is refused with the code `process_unsupported`, and the Outpost says so.

pub mod spool;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{BufRead, BufReader};
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::control::{CancelToken, group_alive, signal_group};
use crate::exec::{ExecRequest, run_command};
use crate::now_ms;
use spool::{Checkpoint, Ended, Entry, Spool, SpoolLimits, observation};

pub const PROTOCOL: &str = "triggers.v1";

fn sha256_text(text: &str) -> String {
    crate::files::sha256_hex(text.as_bytes())
}

/// JSON with its keys in order, as `canonical` in `triggers-runtime.ts` writes it.
pub fn canonical(value: &Value) -> String {
    match value {
        Value::Array(items) => format!("[{}]", items.iter().map(canonical).collect::<Vec<_>>().join(",")),
        Value::Object(map) => {
            let sorted: BTreeMap<&String, &Value> = map.iter().collect();
            format!("{{{}}}", sorted.iter().map(|(k, v)| format!("{}:{}", serde_json::to_string(k).unwrap(), canonical(v))).collect::<Vec<_>>().join(","))
        }
        other => serde_json::to_string(other).unwrap(),
    }
}

/// The digest of a source's configuration, every field of it.
pub fn source_config_hash(source: &Value) -> String {
    sha256_text(&format!("{PROTOCOL}/source\n{}", canonical(source)))
}

/// The digest of what a grant consents to: one source of one trigger, on one computer, under one approval.
pub fn grant_scope_hash(space: &str, runtime_id: &str, trigger_id: &str, source_id: &str, config_hash: &str, grant_ref: &str) -> String {
    // Keys in sorted order, which `json!` over a BTreeMap-backed `Map` gives.
    let scope =
        json!({ "configHash": config_hash, "grantRef": grant_ref, "runtimeId": runtime_id, "sourceId": source_id, "space": space, "triggerId": trigger_id });
    sha256_text(&format!("{PROTOCOL}/grant\n{scope}"))
}

/// The one space this runtime serves, from its device token (`pimc_<space>_<secret>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binding {
    pub space: String,
    pub runtime_id: String,
}

pub fn binding_of(token: &str) -> Option<Binding> {
    let rest = token.strip_prefix("pimc_o_")?;
    let (id, secret) = rest.split_once('_')?;
    let valid_id = (24..=26).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit() || b.is_ascii_lowercase());
    let valid_secret = !secret.is_empty() && secret.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !(valid_id && valid_secret) {
        return None;
    }
    Some(Binding { space: format!("o_{id}"), runtime_id: format!("rt_{}", &sha256_text(&format!("{PROTOCOL}/runtime\n{}", sha256_text(token)))[..32]) })
}

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub frame_bytes: usize,
    pub data_bytes: usize,
    pub lease_ms: u64,
    pub sources: usize,
    pub inbound_bytes: usize,
    pub poll_min_interval: Duration,
    pub poll_max_interval: Duration,
    pub poll_min_deadline: Duration,
    pub poll_max_deadline: Duration,
    pub poll_stdout_bytes: usize,
    pub kill_grace: Duration,
    pub spool: SpoolLimits,
}

impl Default for Limits {
    fn default() -> Limits {
        Limits {
            frame_bytes: 65_536,
            data_bytes: 16_384,
            lease_ms: 120_000,
            sources: 256,
            inbound_bytes: 4 * 1024 * 1024,
            poll_min_interval: Duration::from_secs(60),
            poll_max_interval: Duration::from_secs(86_400),
            poll_min_deadline: Duration::from_secs(1),
            poll_max_deadline: Duration::from_secs(30),
            poll_stdout_bytes: 65_536,
            kill_grace: Duration::from_millis(300),
            spool: SpoolLimits::default(),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Source {
    Poll { command: String, cwd: Option<String>, interval_ms: u64, deadline_ms: u64 },
    Stream { command: String, cwd: Option<String> },
    Process { handle: String, expires_at: u64 },
}

#[derive(Clone, Debug)]
pub struct Desired {
    pub trigger_id: String,
    pub source_id: String,
    pub revision: u64,
    pub generation: u64,
    pub config_hash: String,
    pub source_json: Value,
    pub source: Source,
    pub grant_ref: String,
    pub scope_hash: String,
    pub checkpoint: Option<Checkpoint>,
}

struct Reconcile {
    binding: Binding,
    connection_id: String,
    server_epoch: u64,
    desired_revision: u64,
    lease_ms: u64,
    sources: Vec<Desired>,
    digest: String,
}

fn fields(value: &Value, allowed: &[&str]) -> Option<serde_json::Map<String, Value>> {
    let map = value.as_object()?;
    map.keys().all(|k| allowed.contains(&k.as_str())).then(|| map.clone())
}

fn text(value: Option<&Value>, max: usize, multiline: bool) -> Option<String> {
    let s = value?.as_str()?;
    let bad = |c: char| if multiline { matches!(c, '\u{0}'..='\u{8}' | '\u{b}'..='\u{1f}' | '\u{7f}') } else { matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}') };
    (!s.is_empty() && s.chars().count() <= max && !s.chars().any(bad)).then(|| s.to_string())
}

fn ident(value: Option<&Value>, max: usize) -> Option<String> {
    let s = text(value, max, false)?;
    s.bytes().all(|b| (0x21..=0x7e).contains(&b) && b != b'"' && b != b'\\').then_some(s)
}

fn int(value: Option<&Value>, min: u64, max: u64) -> Option<u64> {
    let n = value?.as_u64()?;
    (min..=max).contains(&n).then_some(n)
}

fn digest_hex(value: Option<&Value>) -> Option<String> {
    let s = value?.as_str()?;
    (s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))).then(|| s.to_string())
}

const MAX_SAFE: u64 = 9_007_199_254_740_991;

fn read_source(value: &Value) -> Option<Source> {
    let kind = value.get("kind")?.as_str()?;
    let cwd = |map: &serde_json::Map<String, Value>| -> Option<Option<String>> {
        match map.get("cwd")? {
            Value::Null => Some(None),
            other => Some(Some(text(Some(other), 4096, false)?)),
        }
    };
    match kind {
        "poll" => {
            let m = fields(value, &["kind", "command", "cwd", "intervalMs", "deadlineMs"])?;
            Some(Source::Poll {
                command: text(m.get("command"), 4000, true)?,
                cwd: cwd(&m)?,
                interval_ms: int(m.get("intervalMs"), 1, MAX_SAFE)?,
                deadline_ms: int(m.get("deadlineMs"), 1, MAX_SAFE)?,
            })
        }
        "stream" => {
            let m = fields(value, &["kind", "command", "cwd"])?;
            Some(Source::Stream { command: text(m.get("command"), 4000, true)?, cwd: cwd(&m)? })
        }
        "process" => {
            let m = fields(value, &["kind", "handle", "expiresAt"])?;
            Some(Source::Process { handle: ident(m.get("handle"), 160)?, expires_at: int(m.get("expiresAt"), 0, MAX_SAFE)? })
        }
        _ => None,
    }
}

fn read_desired(value: &Value) -> Option<Desired> {
    let m = fields(value, &["triggerId", "sourceId", "revision", "generation", "configHash", "source", "grant", "checkpoint"])?;
    let grant = fields(m.get("grant")?, &["grantRef", "scopeHash"])?;
    let checkpoint = match m.get("checkpoint")? {
        Value::Null => None,
        other => {
            let c = fields(other, &["position", "cursor"])?;
            let cursor = match c.get("cursor")? {
                Value::Null => None,
                v => Some(text(Some(v), 1024, false)?),
            };
            Some(Checkpoint { position: int(c.get("position"), 0, MAX_SAFE)?, cursor })
        }
    };
    let source_json = m.get("source")?.clone();
    Some(Desired {
        trigger_id: ident(m.get("triggerId"), 160)?,
        source_id: ident(m.get("sourceId"), 160)?,
        revision: int(m.get("revision"), 1, MAX_SAFE)?,
        generation: int(m.get("generation"), 0, MAX_SAFE)?,
        config_hash: digest_hex(m.get("configHash"))?,
        source: read_source(&source_json)?,
        source_json,
        grant_ref: ident(grant.get("grantRef"), 256)?,
        scope_hash: digest_hex(grant.get("scopeHash"))?,
        checkpoint,
    })
}

fn parse_reconcile(value: &Value, limits: &Limits) -> Option<Reconcile> {
    let m = fields(value, &["protocol", "type", "binding", "connectionId", "serverEpoch", "desiredRevision", "leaseMs", "sources"])?;
    let binding = fields(m.get("binding")?, &["space", "runtimeId"])?;
    let sources = m.get("sources")?.as_array().filter(|a| a.len() <= limits.sources)?;
    let sources: Vec<Desired> = sources.iter().map(read_desired).collect::<Option<_>>()?;
    if sources.iter().map(|s| &s.trigger_id).collect::<HashSet<_>>().len() != sources.len() {
        return None;
    }
    let lease_ms = int(m.get("leaseMs"), 1, limits.lease_ms)?;
    let digest = sha256_text(&canonical(&json!({ "sources": m.get("sources")?, "leaseMs": lease_ms })));
    Some(Reconcile {
        binding: Binding { space: ident(binding.get("space"), 160)?, runtime_id: ident(binding.get("runtimeId"), 160)? },
        connection_id: ident(m.get("connectionId"), 160)?,
        server_epoch: int(m.get("serverEpoch"), 1, MAX_SAFE)?,
        desired_revision: int(m.get("desiredRevision"), 0, MAX_SAFE)?,
        lease_ms,
        sources,
        digest,
    })
}

struct Conn {
    id: String,
    tx: Sender<String>,
    reconciled: bool,
    sent: HashSet<u64>,
}

struct Run {
    token: u64,
    desired: Desired,
    cancel: CancelToken,
    installed: bool,
    thread: Option<JoinHandle<()>>,
}

#[derive(Default)]
struct Slot {
    run: Option<Run>,
    identity: Option<(u64, String, u64, String)>,
    wanted: bool,
}

struct State {
    conn: Option<Conn>,
    desired_revision: Option<u64>,
    applied_digest: Option<String>,
    lease_until: Option<Instant>,
    slots: HashMap<String, Slot>,
    retry_at: HashMap<u64, Instant>,
    tokens: u64,
    suspended: bool,
    last_desired: Vec<Desired>,
    closed: bool,
    /// Observers that were stopped and are ending.
    finishing: Vec<JoinHandle<()>>,
}

struct Shared {
    binding: Binding,
    limits: Limits,
    default_cwd: PathBuf,
    state: Mutex<State>,
    spool: Mutex<Spool>,
}

/// The runtime, and the handle to it. Cheap to clone.
#[derive(Clone)]
pub struct TriggersRuntime {
    shared: Arc<Shared>,
}

impl TriggersRuntime {
    /// `dir` is the runtime's private folder (its spool is kept in it); a command with no `cwd` runs in `default_cwd`.
    pub fn open(binding: Binding, dir: impl Into<PathBuf>, default_cwd: impl Into<PathBuf>, limits: Limits) -> std::io::Result<TriggersRuntime> {
        let spool = Spool::open(&dir.into().join(&binding.runtime_id), limits.spool)?;
        let shared = Arc::new(Shared {
            binding,
            limits,
            default_cwd: default_cwd.into(),
            state: Mutex::new(State {
                conn: None,
                desired_revision: None,
                applied_digest: None,
                lease_until: None,
                slots: HashMap::new(),
                retry_at: HashMap::new(),
                tokens: 0,
                suspended: false,
                last_desired: vec![],
                closed: false,
                finishing: vec![],
            }),
            spool: Mutex::new(spool),
        });
        let ticker = shared.clone();
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(Duration::from_millis(50));
                if ticker.state.lock().unwrap().closed {
                    break;
                }
                ticker.tick();
            }
        });
        Ok(TriggersRuntime { shared })
    }

    pub fn binding(&self) -> &Binding {
        &self.shared.binding
    }

    /// How many observations wait for the space.
    pub fn pending(&self) -> usize {
        self.shared.spool.lock().unwrap().count()
    }

    /// The triggers with an observer running now.
    pub fn running(&self) -> Vec<String> {
        let state = self.shared.state.lock().unwrap();
        let mut running: Vec<String> = state.slots.iter().filter(|(_, s)| s.run.is_some()).map(|(id, _)| id.clone()).collect();
        running.sort();
        running
    }

    /// A socket to the space opened: it is a new connection of the runtime's, with an id of its own the space learns from `hello`.
    pub fn connected(&self, tx: Sender<String>) -> String {
        let id = format!("conn_{}", uuid::Uuid::new_v4().simple());
        let (epoch, pending) = {
            let spool = self.shared.spool.lock().unwrap();
            (spool.epoch(), spool.count())
        };
        let mut state = self.shared.state.lock().unwrap();
        let hello = json!({ "protocol": PROTOCOL, "type": "hello", "runtimeId": self.shared.binding.runtime_id, "connectionId": id, "lastEpoch": epoch, "pending": pending });
        let _ = tx.send(hello.to_string());
        state.conn = Some(Conn { id: id.clone(), tx, reconciled: false, sent: HashSet::new() });
        id
    }

    /// The socket closed. Observers keep running until the space's lease runs out, as apps do; what they say waits in the spool.
    pub fn disconnected(&self) {
        self.shared.state.lock().unwrap().conn = None;
    }

    /// A `triggers.v1` frame from the space (without its envelope).
    pub fn receive(&self, frame: &str) {
        self.shared.receive(self.clone(), frame);
    }

    /// Stops every observer while the Outpost is paused or its triggers are off, and remembers what to start again.
    pub fn suspend(&self) {
        let mut state = self.shared.state.lock().unwrap();
        state.suspended = true;
        self.shared.stop_all(&mut state, "shutdown");
    }

    pub fn resume(&self) {
        let mut state = self.shared.state.lock().unwrap();
        if !state.suspended {
            return;
        }
        state.suspended = false;
        if state.lease_until.is_some_and(|until| until > Instant::now()) {
            for desired in state.last_desired.clone() {
                self.shared.want(self.clone(), &mut state, &desired);
            }
        }
    }

    /// Stops everything, at once, and waits a moment for the observers to be gone.
    pub fn close(&self) {
        let threads = {
            let mut state = self.shared.state.lock().unwrap();
            self.shared.stop_all(&mut state, "shutdown");
            state.closed = true;
            std::mem::take(&mut state.finishing)
        };
        for thread in threads {
            let _ = thread.join();
        }
    }
}

impl Shared {
    fn send(&self, state: &State, frame: Value) {
        if let Some(conn) = &state.conn {
            let text = frame.to_string();
            if text.len() <= self.limits.frame_bytes + 1024 {
                let _ = conn.tx.send(text);
            }
        }
    }

    fn epoch(&self) -> u64 {
        self.spool.lock().unwrap().epoch().unwrap_or(0)
    }

    fn source_ref(&self, d: &Desired) -> Value {
        json!({ "protocol": PROTOCOL, "serverEpoch": self.epoch(), "triggerId": d.trigger_id, "sourceId": d.source_id, "generation": d.generation })
    }

    fn with_type(mut base: Value, kind: &str, extra: Value) -> Value {
        base["type"] = json!(kind);
        if let (Some(target), Some(extra)) = (base.as_object_mut(), extra.as_object()) {
            target.extend(extra.clone());
        }
        base
    }

    fn receive(&self, runtime: TriggersRuntime, raw: &str) {
        if raw.len() > self.limits.inbound_bytes {
            return self.reply_error("too_large");
        }
        let Ok(value) = serde_json::from_str::<Value>(raw) else { return self.reply_error("invalid") };
        if value.get("protocol").and_then(Value::as_str) != Some(PROTOCOL) {
            return self.reply_error("unsupported_protocol");
        }
        match value.get("type").and_then(Value::as_str) {
            Some("reconcile") => match parse_reconcile(&value, &self.limits) {
                Some(reconcile) => self.reconcile(runtime, reconcile),
                None => self.reply_error("invalid"),
            },
            Some("ack") => self.ack(&value),
            _ => self.reply_error("invalid"),
        }
    }

    fn reply_error(&self, code: &str) {
        let state = self.state.lock().unwrap();
        self.send(&state, json!({ "protocol": PROTOCOL, "type": "error", "code": code }));
    }

    fn reconcile(&self, runtime: TriggersRuntime, message: Reconcile) {
        let mut state = self.state.lock().unwrap();
        if message.binding != self.binding {
            return self.send(&state, json!({ "protocol": PROTOCOL, "type": "error", "code": "binding_mismatch" }));
        }
        // Read only on the connection the runtime said hello on: a frame for another connection is dropped.
        if state.conn.as_ref().map(|c| c.id.as_str()) != Some(message.connection_id.as_str()) {
            return;
        }
        let current = self.epoch();
        if message.server_epoch < current {
            return self.send(&state, json!({ "protocol": PROTOCOL, "type": "error", "code": "stale_epoch" }));
        }
        if message.server_epoch > current {
            // A newer epoch replaces the old one: its observers stop, and what its spool held becomes a gap, in one commit.
            self.stop_all(&mut state, "epoch_replaced");
            if self.spool.lock().unwrap().set_epoch(message.server_epoch, now_ms()).is_err() {
                return self.send(&state, json!({ "protocol": PROTOCOL, "type": "error", "code": "spool_unavailable" }));
            }
            if let Some(conn) = state.conn.as_mut() {
                conn.sent.clear();
            }
            state.desired_revision = None;
            state.applied_digest = None;
        }
        match state.desired_revision {
            Some(last) if message.desired_revision < last => return,
            // The same revision again only renews the lease, and must say the same.
            Some(last) if message.desired_revision == last && state.applied_digest.as_deref() != Some(message.digest.as_str()) => {
                return self.send(&state, json!({ "protocol": PROTOCOL, "type": "error", "code": "revision_conflict" }));
            }
            _ => {}
        }
        state.desired_revision = Some(message.desired_revision);
        state.applied_digest = Some(message.digest.clone());
        state.lease_until = Some(Instant::now() + Duration::from_millis(message.lease_ms));
        state.last_desired = message.sources.clone();
        if let Some(conn) = state.conn.as_mut() {
            conn.reconciled = true;
        }
        for slot in state.slots.values_mut() {
            slot.wanted = false;
        }
        let mut results = Vec::new();
        for desired in &message.sources {
            let outcome = if state.suspended { "starting" } else { self.want(runtime.clone(), &mut state, desired) };
            results.push(json!({ "triggerId": desired.trigger_id, "sourceId": desired.source_id, "generation": desired.generation, "state": outcome }));
        }
        let unwanted: Vec<String> = state.slots.iter().filter(|(_, s)| !s.wanted).map(|(id, _)| id.clone()).collect();
        for id in unwanted {
            if let Some(mut slot) = state.slots.remove(&id)
                && let Some(run) = slot.run.take()
            {
                self.stop_run_in(&mut state, run, "not_desired");
            }
        }
        self.answer(&state, &message, results);
        self.deliver(&mut state);
    }

    /// The answer to a reconcile, in as many parts as `frame_bytes` needs.
    fn answer(&self, state: &State, message: &Reconcile, results: Vec<Value>) {
        let head = json!({ "protocol": PROTOCOL, "type": "reconciled", "serverEpoch": message.server_epoch, "desiredRevision": message.desired_revision, "leaseMs": message.lease_ms });
        let overhead = 200;
        let mut chunks: Vec<Vec<Value>> = vec![vec![]];
        let mut size = overhead;
        for result in results {
            let bytes = result.to_string().len() + 1;
            if !chunks.last().unwrap().is_empty() && size + bytes > self.limits.frame_bytes {
                chunks.push(vec![]);
                size = overhead;
            }
            chunks.last_mut().unwrap().push(result);
            size += bytes;
        }
        let parts = chunks.len();
        for (index, sources) in chunks.into_iter().enumerate() {
            self.send(state, Self::with_type(head.clone(), "reconciled", json!({ "part": index + 1, "parts": parts, "sources": sources })));
        }
    }

    fn health(&self, state: &State, d: &Desired, status: &str, code: &str) {
        self.send(state, Self::with_type(self.source_ref(d), "health", json!({ "status": status, "code": code })));
    }

    /// Makes one trigger's observer match what the space wants, starting one only when what runs differs.
    fn want(&self, runtime: TriggersRuntime, state: &mut State, desired: &Desired) -> &'static str {
        let slot = state.slots.entry(desired.trigger_id.clone()).or_default();
        slot.wanted = true;
        let refuse = |this: &Self, state: &mut State, code: &str| -> &'static str {
            if let Some(run) = state.slots.get_mut(&desired.trigger_id).and_then(|s| s.run.take()) {
                this.stop_run_in(state, run, "invalid");
            }
            this.health(state, desired, "error", code);
            "invalid"
        };
        if desired.config_hash != source_config_hash(&desired.source_json) {
            return refuse(self, state, "config_hash_mismatch");
        }
        // The grant: this binding, this configuration, this trigger and source, under this approval.
        let expected =
            grant_scope_hash(&self.binding.space, &self.binding.runtime_id, &desired.trigger_id, &desired.source_id, &desired.config_hash, &desired.grant_ref);
        if expected != desired.scope_hash {
            if let Some(run) = state.slots.get_mut(&desired.trigger_id).and_then(|s| s.run.take()) {
                self.stop_run_in(state, run, "consent_changed");
            }
            self.health(state, desired, "error", "not_authorized");
            return "invalid";
        }
        let slot = state.slots.get_mut(&desired.trigger_id).unwrap();
        if let Some((generation, source_id, revision, config_hash)) = &slot.identity {
            if desired.generation < *generation {
                return "stale";
            }
            if desired.generation == *generation && (source_id != &desired.source_id || *revision != desired.revision || config_hash != &desired.config_hash) {
                return refuse(self, state, "generation_mismatch");
            }
        }
        slot.identity = Some((desired.generation, desired.source_id.clone(), desired.revision, desired.config_hash.clone()));
        let ended = self.spool.lock().unwrap().ended(&desired.trigger_id).cloned();
        if let Some(ended) = ended.filter(|e| e.generation == desired.generation && e.source_id == desired.source_id && e.config_hash == desired.config_hash) {
            self.health(state, desired, "error", &ended.code);
            return "ended";
        }
        let slot = state.slots.get_mut(&desired.trigger_id).unwrap();
        if let Some(run) = &slot.run {
            if run.desired.generation == desired.generation {
                if run.desired.grant_ref == desired.grant_ref && run.desired.scope_hash == desired.scope_hash {
                    return if run.installed { "running" } else { "starting" };
                }
                let run = slot.run.take().unwrap();
                self.stop_run_in(state, run, "consent_changed");
            } else {
                let run = slot.run.take().unwrap();
                self.stop_run_in(state, run, "reconfigured");
            }
        }
        match &desired.source {
            Source::Process { .. } => return refuse(self, state, "process_unsupported"),
            Source::Poll { interval_ms, deadline_ms, .. } => {
                let interval = Duration::from_millis(*interval_ms);
                let deadline = Duration::from_millis(*deadline_ms);
                let l = &self.limits;
                if interval < l.poll_min_interval || interval > l.poll_max_interval || deadline < l.poll_min_deadline || deadline > l.poll_max_deadline {
                    return refuse(self, state, "invalid_source");
                }
            }
            Source::Stream { .. } => {}
        }
        state.tokens += 1;
        let token = state.tokens;
        let cancel = CancelToken::new();
        let shared = runtime.shared.clone();
        let thread_desired = desired.clone();
        let thread_cancel = cancel.clone();
        let thread = std::thread::spawn(move || observe(shared, token, thread_desired, thread_cancel));
        state.slots.get_mut(&desired.trigger_id).unwrap().run = Some(Run { token, desired: desired.clone(), cancel, installed: false, thread: Some(thread) });
        "starting"
    }

    fn stop_run_in(&self, state: &mut State, run: Run, reason: &str) {
        run.cancel.cancel();
        self.send(state, Self::with_type(self.source_ref(&run.desired), "stopped", json!({ "reason": reason, "adapter": "returned" })));
        // The observer ends by itself once its token is cancelled; `close` waits for it.
        state.finishing.extend(run.thread);
    }

    fn stop_all(&self, state: &mut State, reason: &str) {
        let runs: Vec<Run> = state.slots.values_mut().filter_map(|s| s.run.take()).collect();
        for run in runs {
            self.stop_run_in(state, run, reason);
        }
        if reason == "epoch_replaced" || reason == "lease_expired" {
            for slot in state.slots.values_mut() {
                slot.wanted = false;
            }
        }
        if let Some(conn) = state.conn.as_mut()
            && reason != "shutdown"
        {
            conn.reconciled = false;
        }
    }

    fn ack(&self, value: &Value) {
        let Some(m) = fields(value, &["protocol", "type", "connectionId", "serverEpoch", "durable", "results"]) else { return self.reply_error("invalid") };
        let mut state = self.state.lock().unwrap();
        if m.get("durable").and_then(Value::as_bool) != Some(true)
            || state.conn.as_ref().map(|c| c.id.as_str()) != m.get("connectionId").and_then(Value::as_str)
        {
            return;
        }
        if m.get("serverEpoch").and_then(Value::as_u64) != Some(self.epoch()) {
            return;
        }
        let Some(results) = m.get("results").and_then(Value::as_array).filter(|r| r.len() <= 1024) else { return self.reply_error("invalid") };
        for result in results {
            let (Some(seq), Some(event_id), Some(outcome)) =
                (result.get("sequence").and_then(Value::as_u64), result.get("eventId").and_then(Value::as_str), result.get("result").and_then(Value::as_str))
            else {
                continue;
            };
            let known = self.spool.lock().unwrap().get(seq).is_some_and(|e| e.event_id == event_id);
            if !known {
                continue;
            }
            match outcome {
                "accepted" | "duplicate" | "rejected" => {
                    let _ = self.spool.lock().unwrap().ack(seq);
                    state.retry_at.remove(&seq);
                }
                "deferred" => {
                    let after = result.get("retryAfterMs").and_then(Value::as_u64).unwrap_or(1000).min(self.limits.spool.ttl_ms);
                    state.retry_at.insert(seq, Instant::now() + Duration::from_millis(after));
                    if let Some(conn) = state.conn.as_mut() {
                        conn.sent.remove(&seq);
                    }
                }
                _ => {}
            }
        }
        self.deliver(&mut state);
    }

    /// Sends every entry the space has not been sent on this connection (or whose retry time has come), in order.
    fn deliver(&self, state: &mut State) {
        let Some(conn) = state.conn.as_ref() else { return };
        if !conn.reconciled {
            return;
        }
        let epoch = self.epoch();
        let now = Instant::now();
        let entries: Vec<Entry> = self.spool.lock().unwrap().entries().into_iter().cloned().collect();
        let mut frames = Vec::new();
        for entry in entries {
            if conn.sent.contains(&entry.seq) || state.retry_at.get(&entry.seq).is_some_and(|at| *at > now) {
                continue;
            }
            state.retry_at.remove(&entry.seq);
            frames.push((entry.seq, entry_frame(epoch, &entry)));
        }
        let conn = state.conn.as_mut().unwrap();
        for (seq, frame) in frames {
            if conn.tx.send(frame.to_string()).is_ok() {
                conn.sent.insert(seq);
            }
        }
    }

    fn tick(&self) {
        let mut state = self.state.lock().unwrap();
        if let Some(until) = state.lease_until
            && until <= Instant::now()
            && state.slots.values().any(|s| s.run.is_some())
        {
            self.stop_all(&mut state, "lease_expired");
            state.lease_until = None;
        }
        self.deliver(&mut state);
    }

    /// An observer says something. Only the run the slot holds is heard; a stopped or replaced one is fenced and says nothing.
    fn emit(&self, token: u64, d: &Desired, data: Value, checkpoint: Option<Checkpoint>) {
        let mut state = self.state.lock().unwrap();
        if !state.slots.get(&d.trigger_id).and_then(|s| s.run.as_ref()).is_some_and(|r| r.token == token && !r.cancel.is_cancelled()) {
            return;
        }
        let too_big = serde_json::to_string(&data).map(|s| s.len() > self.limits.data_bytes).unwrap_or(true);
        let now = now_ms();
        let entry = if too_big {
            let mut gap = observation(&d.trigger_id, &d.source_id, d.revision, d.generation, now, Value::Null, None);
            gap.gap = Some(json!({ "too_large": 1, "from": now, "to": now }));
            gap
        } else {
            observation(&d.trigger_id, &d.source_id, d.revision, d.generation, now, data, checkpoint)
        };
        let dropped = self.spool.lock().unwrap().add(entry, now).unwrap_or_default();
        if !dropped.is_empty() {
            let mut gap = observation(&d.trigger_id, &d.source_id, d.revision, d.generation, now, Value::Null, None);
            gap.gap = Some(json!({ "overflow": dropped.len(), "from": dropped[0].occurred_at, "to": now }));
            let _ = self.spool.lock().unwrap().add(gap, now);
        }
        self.deliver(&mut state);
    }

    fn installed(&self, token: u64, d: &Desired) {
        let mut state = self.state.lock().unwrap();
        let current = state.slots.get_mut(&d.trigger_id).and_then(|s| s.run.as_mut()).filter(|r| r.token == token);
        if let Some(run) = current {
            run.installed = true;
            self.send(&state, Self::with_type(self.source_ref(d), "installed", json!({ "configHash": d.config_hash })));
        }
    }

    fn report(&self, token: u64, d: &Desired, status: &str, code: &str) {
        let state = self.state.lock().unwrap();
        if state.slots.get(&d.trigger_id).and_then(|s| s.run.as_ref()).is_some_and(|r| r.token == token && !r.cancel.is_cancelled()) {
            self.health(&state, d, status, code);
        }
    }

    /// An observer that ended for good: a generation that ended is not run again until the space makes a new one.
    fn ended(&self, token: u64, d: &Desired, code: &str) {
        let mut state = self.state.lock().unwrap();
        if !state.slots.get(&d.trigger_id).and_then(|s| s.run.as_ref()).is_some_and(|r| r.token == token) {
            return;
        }
        let _ = self
            .spool
            .lock()
            .unwrap()
            .end(&d.trigger_id, Ended { generation: d.generation, source_id: d.source_id.clone(), config_hash: d.config_hash.clone(), code: code.into() });
        self.health(&state, d, "error", code);
        if let Some(slot) = state.slots.get_mut(&d.trigger_id) {
            slot.run = None;
        }
    }
}

fn entry_frame(epoch: u64, entry: &Entry) -> Value {
    match &entry.gap {
        Some(reasons) => json!({
            "protocol": PROTOCOL,
            "type": "gap",
            "serverEpoch": epoch,
            "eventId": entry.event_id,
            "triggerId": entry.trigger_id,
            "sourceId": entry.source_id,
            "generation": entry.generation,
            "sequence": entry.seq,
            "reasons": reasons.as_object().map(|o| o.iter().filter(|(k, _)| *k != "from" && *k != "to").map(|(k, v)| (k.clone(), v.clone())).collect::<serde_json::Map<_, _>>()).unwrap_or_default(),
            "from": reasons.get("from").cloned().unwrap_or(json!(entry.occurred_at)),
            "to": reasons.get("to").cloned().unwrap_or(json!(entry.occurred_at)),
        }),
        None => json!({
            "protocol": PROTOCOL,
            "type": "observation",
            "serverEpoch": epoch,
            "eventId": entry.event_id,
            "triggerId": entry.trigger_id,
            "sourceId": entry.source_id,
            "revision": entry.revision,
            "generation": entry.generation,
            "sequence": entry.seq,
            "occurredAt": entry.occurred_at,
            "data": entry.data,
            "checkpoint": entry.checkpoint,
            "coalesced": Value::Null,
        }),
    }
}

// ---- the observers ----

fn observe(shared: Arc<Shared>, token: u64, desired: Desired, cancel: CancelToken) {
    shared.installed(token, &desired);
    match desired.source.clone() {
        Source::Poll { command, cwd, interval_ms, deadline_ms } => {
            poll(&shared, token, &desired, &cancel, &command, cwd.as_deref(), Duration::from_millis(interval_ms), Duration::from_millis(deadline_ms))
        }
        Source::Stream { command, cwd } => stream(&shared, token, &desired, &cancel, &command, cwd.as_deref()),
        Source::Process { .. } => shared.ended(token, &desired, "process_unsupported"),
    }
}

fn sleep_unless_cancelled(cancel: &CancelToken, total: Duration) -> bool {
    let end = Instant::now() + total;
    while Instant::now() < end {
        if cancel.is_cancelled() {
            return false;
        }
        std::thread::sleep(Duration::from_millis(20).min(end.saturating_duration_since(Instant::now())));
    }
    !cancel.is_cancelled()
}

/// What a poll's command printed, as one JSON object within the bounds.
pub fn poll_output(stdout: &str, max_data: usize) -> Result<Value, &'static str> {
    let value: Value = serde_json::from_str(stdout.trim()).map_err(|_| "poll_invalid_output")?;
    if !value.is_object() {
        return Err("poll_invalid_output");
    }
    if serde_json::to_string(&value).map(|s| s.len()).unwrap_or(usize::MAX) > max_data {
        return Err("poll_output_too_large");
    }
    Ok(value)
}

#[allow(clippy::too_many_arguments)]
fn poll(shared: &Arc<Shared>, token: u64, d: &Desired, cancel: &CancelToken, command: &str, cwd: Option<&str>, interval: Duration, deadline: Duration) {
    let folder = cwd.map(PathBuf::from).unwrap_or_else(|| shared.default_cwd.clone());
    loop {
        if cancel.is_cancelled() {
            return;
        }
        let started = Instant::now();
        let mut request = ExecRequest::new(command, &folder, &shared.default_cwd);
        request.timeout = deadline;
        request.max_bytes = shared.limits.poll_stdout_bytes;
        request.login = false;
        request.cancel = cancel.clone();
        request.kill_grace = shared.limits.kill_grace;
        let out = run_command(request, None);
        if cancel.is_cancelled() {
            return;
        }
        if out.timed_out {
            shared.report(token, d, "degraded", "poll_timeout");
        } else if out.truncated {
            shared.report(token, d, "degraded", "poll_output_too_large");
        } else if out.exit_code != Some(0) {
            shared.report(token, d, "degraded", "poll_failed");
        } else {
            match poll_output(&out.stdout, shared.limits.data_bytes) {
                Ok(data) => {
                    shared.report(token, d, "ok", "poll_ok");
                    shared.emit(token, d, data, None);
                }
                Err(code) => shared.report(token, d, "degraded", code),
            }
        }
        // The cadence is anchored to when the poll began, so a slow command does not stretch it.
        if !sleep_unless_cancelled(cancel, interval.saturating_sub(started.elapsed())) {
            return;
        }
    }
}

/// The longest line a stream's command may print; a longer one is read past and dropped, never held whole in memory.
const MAX_LINE_BYTES: usize = 1024 * 1024;

enum Line {
    Text(String),
    TooLong,
}

fn read_line_bounded(reader: &mut impl BufRead, max: usize) -> std::io::Result<Option<Line>> {
    use std::io::Read;
    let mut line = Vec::new();
    let read = reader.by_ref().take(max as u64 + 1).read_until(b'\n', &mut line)?;
    if read == 0 {
        return Ok(None);
    }
    if line.last() == Some(&b'\n') {
        line.pop();
        return Ok(Some(Line::Text(String::from_utf8_lossy(&line).into_owned())));
    }
    if line.len() <= max {
        // The stream ended without a newline: that is a line too.
        return Ok(Some(Line::Text(String::from_utf8_lossy(&line).into_owned())));
    }
    // Past the limit: skip to the end of this line.
    loop {
        let mut rest = Vec::new();
        let n = reader.by_ref().take(64 * 1024).read_until(b'\n', &mut rest)?;
        if n == 0 || rest.last() == Some(&b'\n') {
            break;
        }
    }
    Ok(Some(Line::TooLong))
}

fn stream(shared: &Arc<Shared>, token: u64, d: &Desired, cancel: &CancelToken, command: &str, cwd: Option<&str>) {
    let folder = cwd.map(PathBuf::from).unwrap_or_else(|| shared.default_cwd.clone());
    let mut position = d.checkpoint.as_ref().map(|c| c.position).unwrap_or(0);
    let mut backoff = Duration::from_millis(200);
    while !cancel.is_cancelled() {
        let mut launch = Command::new(crate::exec::posix_shell());
        launch.arg("-c").arg(command).current_dir(&folder).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
        launch.env_clear().envs(crate::exec::child_env(&std::env::vars().collect::<Vec<_>>(), &[], &[], &shared.default_cwd, cfg!(target_os = "macos")));
        launch.process_group(0);
        let mut child = match launch.spawn() {
            Ok(child) => child,
            Err(_) => {
                shared.report(token, d, "error", "start_failed");
                if !sleep_unless_cancelled(cancel, backoff) {
                    return;
                }
                backoff = (backoff * 2).min(Duration::from_secs(60));
                continue;
            }
        };
        let pgid = child.id() as i32;
        let watcher = {
            let (cancel, grace) = (cancel.clone(), shared.limits.kill_grace);
            let done = Arc::new(AtomicBool::new(false));
            let flag = done.clone();
            let handle = std::thread::spawn(move || {
                while !flag.load(Ordering::SeqCst) {
                    if cancel.is_cancelled() {
                        signal_group(pgid, libc::SIGTERM);
                        std::thread::sleep(grace);
                        if group_alive(pgid) {
                            signal_group(pgid, libc::SIGKILL);
                        }
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
            });
            (done, handle)
        };
        shared.report(token, d, "ok", "stream_running");
        let started = Instant::now();
        let stdout = child.stdout.take().unwrap();
        let mut lines = BufReader::new(stdout);
        loop {
            let line = match read_line_bounded(&mut lines, MAX_LINE_BYTES) {
                Ok(Some(Line::Text(line))) => line,
                Ok(Some(Line::TooLong)) => {
                    shared.report(token, d, "degraded", "stream_line_too_long");
                    continue;
                }
                Ok(None) | Err(_) => break,
            };
            if cancel.is_cancelled() {
                break;
            }
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<Value>(&line) {
                Ok(data) if data.is_object() => {
                    position += 1;
                    shared.emit(token, d, data, Some(Checkpoint { position, cursor: None }));
                }
                _ => shared.report(token, d, "degraded", "stream_invalid_line"),
            }
        }
        if group_alive(pgid) {
            signal_group(pgid, libc::SIGKILL);
        }
        let _ = child.wait();
        watcher.0.store(true, Ordering::SeqCst);
        let _ = watcher.1.join();
        if cancel.is_cancelled() {
            return;
        }
        // The command ended on its own: said so, and started again after a pause that grows while it keeps ending at once.
        shared.report(token, d, "degraded", "stream_exited");
        if started.elapsed() > Duration::from_secs(30) {
            backoff = Duration::from_millis(200);
        }
        if !sleep_unless_cancelled(cancel, backoff) {
            return;
        }
        backoff = (backoff * 2).min(Duration::from_secs(60));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{self, Receiver};

    const TOKEN: &str = "pimc_o_abcdefghijklmnopqrstuvwx_secretvalue-1";

    fn test_limits() -> Limits {
        Limits {
            poll_min_interval: Duration::from_millis(10),
            poll_min_deadline: Duration::from_millis(100),
            kill_grace: Duration::from_millis(50),
            ..Limits::default()
        }
    }

    struct Harness {
        rt: TriggersRuntime,
        rx: Receiver<String>,
        binding: Binding,
        connection: String,
        _tmp: Option<tempfile::TempDir>,
        seen: Vec<Value>,
    }

    impl Harness {
        fn new() -> Harness {
            let tmp = tempfile::tempdir().unwrap();
            let mut h = Harness::at(tmp.path(), test_limits());
            h._tmp = Some(tmp);
            h
        }

        /// A runtime whose spool is in `dir`: a second one over the same folder is a restart.
        fn at(dir: &std::path::Path, limits: Limits) -> Harness {
            let binding = binding_of(TOKEN).unwrap();
            let rt = TriggersRuntime::open(binding.clone(), dir.join("triggers"), dir, limits).unwrap();
            let mut h = Harness { rt, rx: mpsc::channel().1, binding, connection: String::new(), _tmp: None, seen: vec![] };
            h.connect();
            h
        }

        fn connect(&mut self) -> Value {
            let (tx, rx) = mpsc::channel();
            self.connection = self.rt.connected(tx);
            self.rx = rx;
            self.next(|f| f["type"] == "hello").unwrap()
        }

        /// Reads frames until one matches (all of them are kept in `seen`), or gives up.
        fn next(&mut self, matches: impl Fn(&Value) -> bool) -> Option<Value> {
            let deadline = Instant::now() + Duration::from_secs(10);
            while Instant::now() < deadline {
                if let Ok(text) = self.rx.recv_timeout(Duration::from_millis(50)) {
                    let frame: Value = serde_json::from_str(&text).unwrap();
                    self.seen.push(frame.clone());
                    if matches(&frame) {
                        return Some(frame);
                    }
                }
            }
            None
        }

        fn quiet(&mut self, ms: u64) -> Vec<Value> {
            let end = Instant::now() + Duration::from_millis(ms);
            let mut got = Vec::new();
            while Instant::now() < end {
                if let Ok(text) = self.rx.recv_timeout(Duration::from_millis(20)) {
                    got.push(serde_json::from_str(&text).unwrap());
                }
            }
            got
        }

        fn desired(&self, trigger: &str, generation: u64, source: Value) -> Value {
            let source_id = format!("{trigger}#{generation}");
            let config_hash = source_config_hash(&source);
            let grant_ref = "tgr_1";
            json!({
                "triggerId": trigger, "sourceId": source_id, "revision": generation, "generation": generation, "configHash": config_hash, "source": source,
                "grant": { "grantRef": grant_ref, "scopeHash": grant_scope_hash(&self.binding.space, &self.binding.runtime_id, trigger, &source_id, &config_hash, grant_ref) },
                "checkpoint": Value::Null,
            })
        }

        fn reconcile(&self, epoch: u64, revision: u64, lease_ms: u64, sources: Vec<Value>) {
            self.rt.receive(
                &json!({
                    "protocol": PROTOCOL, "type": "reconcile", "binding": { "space": self.binding.space, "runtimeId": self.binding.runtime_id },
                    "connectionId": self.connection, "serverEpoch": epoch, "desiredRevision": revision, "leaseMs": lease_ms, "sources": sources,
                })
                .to_string(),
            );
        }

        fn ack(&self, epoch: u64, results: Vec<Value>) {
            self.rt.receive(
                &json!({ "protocol": PROTOCOL, "type": "ack", "connectionId": self.connection, "serverEpoch": epoch, "durable": true, "results": results })
                    .to_string(),
            );
        }
    }

    impl Drop for Harness {
        fn drop(&mut self) {
            self.rt.close();
        }
    }

    fn poll(command: &str) -> Value {
        json!({ "kind": "poll", "command": command, "cwd": Value::Null, "intervalMs": 100, "deadlineMs": 5000 })
    }

    fn stream(command: &str) -> Value {
        json!({ "kind": "stream", "command": command, "cwd": Value::Null })
    }

    fn accepted(frame: &Value) -> Value {
        json!({ "sequence": frame["sequence"], "eventId": frame["eventId"], "result": "accepted", "reason": Value::Null, "retryAfterMs": Value::Null })
    }

    #[test]
    fn digests_and_ids_match_the_typescript_runtime() {
        // Vectors from running `sourceConfigHash`, `grantScopeHash` and `runtimeIdOfToken` of the TypeScript runtime on the same inputs.
        let source = json!({ "kind": "poll", "command": "echo '{\"n\":1}' # ünï \"q\" \\ \u{1}", "cwd": null, "intervalMs": 60000, "deadlineMs": 5000 });
        assert_eq!(canonical(&source), r#"{"command":"echo '{\"n\":1}' # ünï \"q\" \\ \u0001","cwd":null,"deadlineMs":5000,"intervalMs":60000,"kind":"poll"}"#);
        let config = source_config_hash(&source);
        assert_eq!(config, "859d08a3c39300ea6958f197a31becdfb87835842f62ac8141f9dc598864db28");
        let binding = binding_of(TOKEN).unwrap();
        assert_eq!((binding.space.as_str(), binding.runtime_id.as_str()), ("o_abcdefghijklmnopqrstuvwx", "rt_a627559adcf358ff55fb13eb8231864d"));
        assert_eq!(
            grant_scope_hash(&binding.space, &binding.runtime_id, "trg_1", "trg_1#5", &config, "tgr_x"),
            "248f0954e311e07476910ffff62f588f86015a1e86a629b5b8966747ccce50fa"
        );
        for bad in
            ["", "pimc_x", "pim_o_abcdefghijklmnopqrstuvwx_s", "pimc_o_SHORT_s", "pimc_o_abcdefghijklmnopqrstuvwx_", "pimc_o_abcdefghijklmnopqrstuvwx_a b"]
        {
            assert_eq!(binding_of(bad), None, "{bad}");
        }
    }

    #[test]
    fn hello_says_what_the_runtime_last_saw_and_what_waits() {
        let mut h = Harness::new();
        let hello = h.seen[0].clone();
        assert_eq!(hello["runtimeId"], h.binding.runtime_id.as_str());
        assert_eq!((hello["lastEpoch"].clone(), hello["pending"].clone()), (Value::Null, json!(0)));
        assert_eq!(hello["connectionId"], h.connection.as_str());
        h.reconcile(4, 1, 5000, vec![]);
        h.next(|f| f["type"] == "reconciled").unwrap();
        let again = h.connect();
        assert_eq!(again["lastEpoch"], 4);
        assert_ne!(again["connectionId"], hello["connectionId"], "each socket is a new connection");
    }

    #[test]
    fn a_poll_runs_once_installed_observes_and_waits_for_the_ack() {
        let mut h = Harness::new();
        h.reconcile(1, 1, 5000, vec![h.desired("trg_1", 3, poll(r#"echo '{"unread":4}'"#))]);
        let answer = h.next(|f| f["type"] == "reconciled").unwrap();
        assert_eq!((answer["part"].clone(), answer["parts"].clone()), (json!(1), json!(1)));
        assert_eq!(answer["sources"][0], json!({ "triggerId": "trg_1", "sourceId": "trg_1#3", "generation": 3, "state": "starting" }));
        let installed = h.next(|f| f["type"] == "installed").unwrap();
        assert_eq!((installed["triggerId"].clone(), installed["generation"].clone()), (json!("trg_1"), json!(3)));
        assert_eq!(installed["configHash"], source_config_hash(&poll(r#"echo '{"unread":4}'"#)).as_str());
        let observed = h.next(|f| f["type"] == "observation").unwrap();
        assert_eq!(observed["data"], json!({ "unread": 4 }));
        assert_eq!((observed["serverEpoch"].clone(), observed["generation"].clone(), observed["sequence"].clone()), (json!(1), json!(3), json!(1)));
        assert_eq!(observed["sourceId"], "trg_1#3");
        assert!(observed["eventId"].as_str().unwrap().starts_with("ev_"));
        assert_eq!(h.rt.pending(), 1, "it is kept until the space says it has it");
        h.ack(1, vec![accepted(&observed)]);
        std::thread::sleep(Duration::from_millis(50));
        let again = h.rt.pending();
        assert!(again <= 1, "the acked entry is gone (the next poll may have added a new one)");
        h.reconcile(1, 1, 5000, vec![h.desired("trg_1", 3, poll(r#"echo '{"unread":4}'"#))]);
        let state = h.next(|f| f["type"] == "reconciled" && f["sources"][0]["state"] == "running").unwrap();
        assert_eq!(state["sources"][0]["state"], "running");
    }

    #[test]
    fn an_observation_the_space_never_acked_comes_again_with_the_same_id_after_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let first_id = {
            let mut h = Harness::at(dir.path(), test_limits());
            h.reconcile(1, 1, 5000, vec![h.desired("trg_1", 1, poll(r#"echo '{"n":1}'"#))]);
            let first = h.next(|f| f["type"] == "observation").unwrap();
            h.rt.disconnected();
            first["eventId"].as_str().unwrap().to_string()
            // Dropping the harness closes the runtime: the process goes away with the observation unacked.
        };
        let mut h = Harness::at(dir.path(), test_limits());
        let hello = h.seen[0].clone();
        assert_eq!(hello["lastEpoch"], 1, "the epoch was kept");
        assert!(hello["pending"].as_u64().unwrap() >= 1);
        h.reconcile(1, 1, 5000, vec![]);
        let resent = h.next(|f| f["type"] == "observation" && f["eventId"] == first_id.as_str()).unwrap();
        assert_eq!(resent["data"], json!({ "n": 1 }));
        assert_eq!(resent["serverEpoch"], 1);
    }

    #[test]
    fn a_deferred_observation_is_sent_again_after_the_wait_the_space_named() {
        let mut h = Harness::new();
        h.reconcile(1, 1, 5000, vec![h.desired("trg_1", 1, poll(r#"echo '{"n":1}'"#))]);
        let first = h.next(|f| f["type"] == "observation").unwrap();
        h.ack(
            1,
            vec![json!({ "sequence": first["sequence"], "eventId": first["eventId"], "result": "deferred", "reason": "backpressure", "retryAfterMs": 300 })],
        );
        let started = Instant::now();
        let again = h.next(|f| f["type"] == "observation" && f["eventId"] == first["eventId"]).unwrap();
        assert!(started.elapsed() >= Duration::from_millis(250), "not before the wait: {:?}", started.elapsed());
        assert_eq!(again["sequence"], first["sequence"]);
    }

    #[test]
    fn a_grant_for_another_source_runs_nothing() {
        let mut h = Harness::new();
        let mut wrong_scope = h.desired("trg_1", 1, poll("echo '{}'"));
        wrong_scope["grant"]["scopeHash"] = json!("0".repeat(64));
        let mut wrong_config = h.desired("trg_2", 1, poll("echo '{}'"));
        wrong_config["configHash"] = json!("1".repeat(64));
        let unknown_trigger_grant = {
            let mut d = h.desired("trg_3", 1, poll("echo '{}'"));
            d["grant"]["grantRef"] = json!("tgr_other");
            d
        };
        h.reconcile(1, 1, 5000, vec![wrong_scope, wrong_config, unknown_trigger_grant]);
        let answer = h.next(|f| f["type"] == "reconciled").unwrap();
        assert!(answer["sources"].as_array().unwrap().iter().all(|s| s["state"] == "invalid"), "{answer}");
        let codes: Vec<String> = h.seen.iter().filter(|f| f["type"] == "health").map(|f| f["code"].as_str().unwrap().to_string()).collect();
        assert!(codes.contains(&"not_authorized".to_string()) && codes.contains(&"config_hash_mismatch".to_string()), "{codes:?}");
        assert!(h.quiet(400).iter().all(|f| f["type"] != "observation" && f["type"] != "installed"));
        assert!(h.rt.running().is_empty());
        assert_eq!(h.rt.pending(), 0);
    }

    #[test]
    fn frames_for_another_space_connection_or_an_older_epoch_do_nothing() {
        let mut h = Harness::new();
        let src = h.desired("trg_1", 1, poll("echo '{}'"));
        let other_space = json!({ "protocol": PROTOCOL, "type": "reconcile", "binding": { "space": "o_other", "runtimeId": h.binding.runtime_id }, "connectionId": h.connection, "serverEpoch": 1, "desiredRevision": 1, "leaseMs": 1000, "sources": [src.clone()] });
        h.rt.receive(&other_space.to_string());
        assert_eq!(h.next(|f| f["type"] == "error").unwrap()["code"], "binding_mismatch");
        let other_connection = json!({ "protocol": PROTOCOL, "type": "reconcile", "binding": { "space": h.binding.space, "runtimeId": h.binding.runtime_id }, "connectionId": "conn_old", "serverEpoch": 1, "desiredRevision": 1, "leaseMs": 1000, "sources": [src.clone()] });
        h.rt.receive(&other_connection.to_string());
        h.rt.receive("not json");
        assert_eq!(h.next(|f| f["type"] == "error").unwrap()["code"], "invalid");
        h.rt.receive(&json!({ "protocol": "triggers.v9", "type": "reconcile" }).to_string());
        assert_eq!(h.next(|f| f["type"] == "error").unwrap()["code"], "unsupported_protocol");
        assert!(h.quiet(200).is_empty(), "the frame for another connection was dropped without a word");
        assert!(h.rt.running().is_empty());
        h.reconcile(5, 1, 5000, vec![]);
        h.next(|f| f["type"] == "reconciled").unwrap();
        h.reconcile(4, 2, 5000, vec![src]);
        assert_eq!(h.next(|f| f["type"] == "error").unwrap()["code"], "stale_epoch");
        assert!(h.rt.running().is_empty());
    }

    #[test]
    fn an_older_revision_is_ignored_and_the_same_one_may_only_say_the_same() {
        let mut h = Harness::new();
        let first = h.desired("trg_1", 1, poll("echo '{\"n\":1}'"));
        h.reconcile(1, 5, 5000, vec![first.clone()]);
        h.next(|f| f["type"] == "reconciled").unwrap();
        h.reconcile(1, 4, 5000, vec![]);
        assert!(h.quiet(150).iter().all(|f| f["type"] != "reconciled"), "an older revision is dropped");
        assert_eq!(h.rt.running(), ["trg_1"]);
        h.reconcile(1, 5, 5000, vec![]);
        assert_eq!(h.next(|f| f["type"] == "error").unwrap()["code"], "revision_conflict");
        assert_eq!(h.rt.running(), ["trg_1"], "and it changed nothing");
        h.reconcile(1, 5, 5000, vec![first]);
        h.next(|f| f["type"] == "reconciled").unwrap();
    }

    #[test]
    fn a_new_generation_stops_the_old_observer_and_nothing_of_it_is_heard_after() {
        let mut h = Harness::new();
        h.reconcile(1, 1, 5000, vec![h.desired("trg_1", 1, stream(r#"while true; do echo '{"from":"one"}'; sleep 0.02; done"#))]);
        h.next(|f| f["type"] == "observation" && f["generation"] == 1).unwrap();
        h.reconcile(1, 2, 5000, vec![h.desired("trg_1", 2, stream(r#"while true; do echo '{"from":"two"}'; sleep 0.02; done"#))]);
        let stopped = h.next(|f| f["type"] == "stopped").unwrap();
        assert_eq!((stopped["reason"].clone(), stopped["generation"].clone()), (json!("reconfigured"), json!(1)));
        let stopped_at = h.seen.len();
        h.next(|f| f["type"] == "observation" && f["generation"] == 2).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        h.quiet(50);
        let late: Vec<&Value> = h.seen[stopped_at..].iter().filter(|f| f["type"] == "observation" && f["generation"] == 1).collect();
        assert!(late.is_empty(), "the replaced observer is fenced: {late:?}");
        // An older generation arriving later is stale, not started.
        h.reconcile(1, 3, 5000, vec![h.desired("trg_1", 1, stream("echo '{}'"))]);
        let answer = h.next(|f| f["type"] == "reconciled" && f["desiredRevision"] == 3).unwrap();
        assert_eq!(answer["sources"][0]["state"], "stale");
        assert_eq!(h.rt.running(), ["trg_1"]);
    }

    #[test]
    fn a_stream_makes_an_observation_of_each_line_with_a_moving_checkpoint_and_resumes_from_one() {
        let mut h = Harness::new();
        let mut desired = h.desired("trg_1", 1, stream(r#"printf '%s\n' '{"a":1}' 'not json' '' '[1]' '{"a":2}'; sleep 30"#));
        desired["checkpoint"] = json!({ "position": 10, "cursor": null });
        h.reconcile(1, 1, 5000, vec![desired]);
        let one = h.next(|f| f["type"] == "observation").unwrap();
        let two = h.next(|f| f["type"] == "observation").unwrap();
        assert_eq!((one["data"].clone(), two["data"].clone()), (json!({ "a": 1 }), json!({ "a": 2 })));
        assert_eq!((one["checkpoint"]["position"].clone(), two["checkpoint"]["position"].clone()), (json!(11), json!(12)));
        let health: Vec<&str> = h.seen.iter().filter(|f| f["type"] == "health" && f["status"] == "degraded").map(|f| f["code"].as_str().unwrap()).collect();
        assert!(health.contains(&"stream_invalid_line"), "lines that are not objects are reported, not turned into events: {health:?}");
    }

    #[test]
    fn a_poll_that_prints_the_wrong_thing_says_so_and_observes_nothing() {
        let mut h = Harness::new();
        h.reconcile(
            1,
            1,
            5000,
            vec![
                h.desired("bad_json", 1, poll("echo not-json")),
                h.desired("array", 1, poll("echo '[1,2]'")),
                h.desired("fails", 1, poll("echo '{}'; exit 3")),
                h.desired("huge", 1, poll("printf '{\"x\":\"%s\"}' \"$(head -c 20000 /dev/zero | tr '\\0' a)\"")),
            ],
        );
        let mut codes = HashMap::new();
        let deadline = Instant::now() + Duration::from_secs(10);
        while codes.len() < 4 && Instant::now() < deadline {
            if let Some(f) = h.next(|f| f["type"] == "health" && f["status"] == "degraded") {
                codes.insert(f["triggerId"].as_str().unwrap().to_string(), f["code"].as_str().unwrap().to_string());
            }
        }
        assert_eq!(codes["bad_json"], "poll_invalid_output");
        assert_eq!(codes["array"], "poll_invalid_output");
        assert_eq!(codes["fails"], "poll_failed");
        assert_eq!(codes["huge"], "poll_output_too_large");
        assert!(h.seen.iter().all(|f| f["type"] != "observation"));
        assert_eq!(h.rt.pending(), 0);
    }

    #[test]
    fn a_line_longer_than_the_limit_is_skipped_whole_and_the_next_one_is_read() {
        let mut input = std::io::Cursor::new([b"short\n".to_vec(), vec![b'x'; 300], b"\nafter\n".to_vec(), b"no newline".to_vec()].concat());
        let mut next = |max| match read_line_bounded(&mut input, max).unwrap() {
            Some(Line::Text(t)) => Some(Some(t)),
            Some(Line::TooLong) => Some(None),
            None => None,
        };
        assert_eq!(next(100), Some(Some("short".into())));
        assert_eq!(next(100), Some(None), "300 bytes is past 100");
        assert_eq!(next(100), Some(Some("after".into())), "reading resumes at the next line");
        assert_eq!(next(100), Some(Some("no newline".into())));
        assert_eq!(next(100), None);
    }

    #[test]
    fn poll_output_is_one_bounded_json_object() {
        assert_eq!(poll_output(" {\"a\": 1}\n", 100), Ok(json!({ "a": 1 })));
        assert_eq!(poll_output("1", 100), Err("poll_invalid_output"));
        assert_eq!(poll_output("", 100), Err("poll_invalid_output"));
        assert_eq!(poll_output("{\"a\":\"0123456789\"}", 8), Err("poll_output_too_large"));
    }

    #[test]
    fn a_source_outside_the_bounds_is_invalid_and_a_process_watch_is_said_to_be_unsupported() {
        let mut h = Harness::new();
        let too_fast = json!({ "kind": "poll", "command": "true", "cwd": null, "intervalMs": 1, "deadlineMs": 5000 });
        let too_slow = json!({ "kind": "poll", "command": "true", "cwd": null, "intervalMs": 100, "deadlineMs": 999_999 });
        let process = json!({ "kind": "process", "handle": "proc_1", "expiresAt": 4_000_000_000_000u64 });
        h.reconcile(1, 1, 5000, vec![h.desired("a", 1, too_fast), h.desired("b", 1, too_slow), h.desired("c", 1, process)]);
        let answer = h.next(|f| f["type"] == "reconciled").unwrap();
        assert!(answer["sources"].as_array().unwrap().iter().all(|s| s["state"] == "invalid"), "{answer}");
        let codes: Vec<&str> = h.seen.iter().filter(|f| f["type"] == "health").map(|f| f["code"].as_str().unwrap()).collect();
        assert_eq!(codes.iter().filter(|c| **c == "invalid_source").count(), 2);
        assert!(codes.contains(&"process_unsupported"));
        assert!(h.rt.running().is_empty());
        // A frame that is not the protocol's shape at all is refused whole.
        h.rt.receive(&json!({ "protocol": PROTOCOL, "type": "reconcile", "binding": {}, "extra": 1 }).to_string());
        assert_eq!(h.next(|f| f["type"] == "error").unwrap()["code"], "invalid");
    }

    #[test]
    fn when_the_lease_runs_out_the_observers_stop_and_a_renewal_keeps_them() {
        let mut h = Harness::new();
        let src = h.desired("trg_1", 1, stream(r#"while true; do echo '{"n":1}'; sleep 0.05; done"#));
        h.reconcile(1, 1, 600, vec![src.clone()]);
        h.next(|f| f["type"] == "observation").unwrap();
        std::thread::sleep(Duration::from_millis(350));
        h.reconcile(1, 1, 600, vec![src]);
        h.next(|f| {
            f["type"] == "reconciled" && f["leaseMs"] == 600 && f["sources"][0]["state"] == "running"
                || f["type"] == "reconciled" && f["sources"][0]["state"] == "starting"
        })
        .unwrap();
        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(h.rt.running(), ["trg_1"], "renewed, so 750 ms after the first reconcile it still runs");
        let stopped = h.next(|f| f["type"] == "stopped").unwrap();
        assert_eq!(stopped["reason"], "lease_expired");
        assert!(h.rt.running().is_empty());
        h.quiet(300);
        let after = h.seen.len();
        h.quiet(300);
        assert_eq!(h.seen.len(), after, "nothing is observed once the lease is gone");
    }

    #[test]
    fn a_disconnect_does_not_stop_observers_until_the_lease_does_and_what_they_saw_waits() {
        let mut h = Harness::new();
        h.reconcile(1, 1, 700, vec![h.desired("trg_1", 1, stream(r#"while true; do echo '{"n":1}'; sleep 0.05; done"#))]);
        h.next(|f| f["type"] == "observation").unwrap();
        h.rt.disconnected();
        std::thread::sleep(Duration::from_millis(250));
        assert_eq!(h.rt.running(), ["trg_1"]);
        assert!(h.rt.pending() >= 2, "observations kept coming into the spool");
        std::thread::sleep(Duration::from_millis(700));
        assert!(h.rt.running().is_empty(), "the lease ended them");
    }

    #[test]
    fn a_new_epoch_stops_everything_and_tells_the_space_what_it_lost() {
        let mut h = Harness::new();
        h.reconcile(1, 1, 5000, vec![h.desired("trg_1", 1, poll(r#"echo '{"n":1}'"#))]);
        h.next(|f| f["type"] == "observation").unwrap();
        // The space came back in a newer epoch without having acked it.
        h.reconcile(2, 1, 5000, vec![]);
        let stopped = h.next(|f| f["type"] == "stopped").unwrap();
        assert_eq!(stopped["reason"], "epoch_replaced");
        let gap = h.next(|f| f["type"] == "gap").unwrap();
        assert_eq!(gap["serverEpoch"], 2);
        assert_eq!(gap["triggerId"], "trg_1");
        assert!(gap["reasons"]["epoch_replaced"].as_u64().unwrap() >= 1);
        h.ack(2, vec![accepted(&gap)]);
        std::thread::sleep(Duration::from_millis(60));
        assert_eq!(h.rt.pending(), 0);
        assert!(h.rt.running().is_empty());
        // An ack from the epoch before is not heard.
        h.ack(1, vec![json!({ "sequence": 99, "eventId": "x", "result": "accepted" })]);
    }

    #[test]
    fn suspend_stops_observers_and_resume_starts_them_again_within_the_lease() {
        let mut h = Harness::new();
        h.reconcile(1, 1, 5000, vec![h.desired("trg_1", 1, stream(r#"while true; do echo '{"n":1}'; sleep 0.05; done"#))]);
        h.next(|f| f["type"] == "observation").unwrap();
        h.rt.suspend();
        assert!(h.rt.running().is_empty());
        h.quiet(200);
        let pending = h.rt.pending();
        h.quiet(300);
        assert_eq!(h.rt.pending(), pending, "a paused Outpost observes nothing");
        h.rt.resume();
        assert_eq!(h.rt.running(), ["trg_1"]);
        h.next(|f| f["type"] == "observation" && f["sequence"].as_u64().unwrap() > pending as u64).unwrap();
    }

    #[test]
    fn an_observation_too_big_for_the_space_becomes_a_gap() {
        let mut h = Harness::new();
        h.reconcile(1, 1, 5000, vec![h.desired("trg_1", 1, stream(r#"head -c 20000 /dev/zero | tr '\0' a | sed 's/^/{"x":"/; s/$/"}/'; echo; sleep 30"#))]);
        let gap = h.next(|f| f["type"] == "gap").unwrap();
        assert_eq!(gap["reasons"], json!({ "too_large": 1 }));
        assert!(h.seen.iter().all(|f| f["type"] != "observation"));
    }
}
