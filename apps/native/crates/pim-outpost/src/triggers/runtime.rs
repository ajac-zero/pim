//! The triggers runtime: the computer's end of `triggers.v1`. The space says which computer sources (`poll`, `stream`, `process`) it wants
//! running, under a lease; this runs them, and holds what they see in a bounded spool on disk until the space has durably taken it.
//! `docs/triggers-runtime.md` is its contract.
//!
//! What it guarantees, and the tests check:
//! - **Consent is exact.** A source starts only when the host's check finds its grant is the digest of exactly that source, for this
//!   runtime, trigger and source identity; any change of what runs is another source and needs a grant again.
//! - **Generations fence.** A trigger has at most one observer. A newer generation stops the older one first; an older generation is
//!   `stale` and changes nothing; the same generation with a different source is refused. Anything a stopped observer still emits is dropped.
//! - **Epochs fence.** `serverEpoch` names the space's session with this computer. A higher one stops every observer and replaces what
//!   was unsent with gaps that count it; a lower one is refused. Nothing of an old epoch is sent in a new one.
//! - **Nothing is lost silently.** An observation is on disk before it is sent and is resent until the space settles it. What cannot be
//!   kept (a full spool, an old entry, a replaced epoch, an observer that was not running) is counted in a gap the space is sent.
//! - **A lease bounds it.** Observers run while a reconcile's lease holds, with or without a connection; then they are stopped.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use super::hash::{Binding, GrantScope, PROTOCOL, canonical, grant_scope_hash, sha256_text, source_config_hash};
use super::observers::{self, MAX_DATA_BYTES, SourceLimits};
use super::spool::{Commit, EndRecord, Entry, Spool, SpoolError};
use crate::control::now_ms;

const MAX_FRAME_FROM_SPACE: usize = 4 * 1024 * 1024;
const MAX_SOURCES: usize = 256;
const MAX_LEASE_MS: u64 = 120_000;
const MAX_CONTROL: usize = 1024;
const MAX_ID: usize = 160;
const MAX_GRANT_REF: usize = 256;

/// How a runtime is bounded in time and size. Tests shorten the times.
#[derive(Debug, Clone)]
pub struct Limits {
    pub frame_bytes: usize,
    pub resend_after: Duration,
    pub max_resend: Duration,
    pub stop_timeout: Duration,
    pub batch: usize,
    pub tick: Duration,
    pub source: SourceLimits,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            frame_bytes: 64 * 1024,
            resend_after: Duration::from_secs(30),
            max_resend: Duration::from_secs(300),
            stop_timeout: Duration::from_secs(10),
            batch: 32,
            tick: Duration::from_millis(50),
            source: SourceLimits::default(),
        }
    }
}

/// What the host's grant check is asked.
pub struct AuthRequest<'a> {
    pub binding: &'a Binding,
    pub trigger_id: &'a str,
    pub source_id: &'a str,
    pub generation: i64,
    pub config_hash: &'a str,
    pub source: &'a Value,
    pub grant_ref: &'a str,
    pub scope_hash: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Ok,
    Deny(&'static str),
}

pub type Authorizer = Arc<dyn Fn(&AuthRequest<'_>) -> Verdict + Send + Sync>;

/// The host's grant check: a `poll`, `stream` or `process` source runs only when its grant's `scopeHash` is `grant_scope_hash` of this
/// computer's binding, the trigger, its source identity, the digest of the source as given and the grant's reference. Any other kind,
/// binding or digest is refused.
pub fn exact_source_grant(binding: Binding) -> Authorizer {
    Arc::new(move |request: &AuthRequest<'_>| {
        if !matches!(request.source.get("kind").and_then(Value::as_str), Some("poll" | "stream" | "process")) {
            return Verdict::Deny("kind");
        }
        if request.binding != &binding {
            return Verdict::Deny("binding");
        }
        let config_hash = source_config_hash(request.source);
        if config_hash != request.config_hash {
            return Verdict::Deny("config_hash");
        }
        let expected = grant_scope_hash(&GrantScope {
            space: &binding.space,
            runtime_id: &binding.runtime_id,
            trigger_id: request.trigger_id,
            source_id: request.source_id,
            config_hash: &config_hash,
            grant_ref: request.grant_ref,
        });
        if request.scope_hash == expected { Verdict::Ok } else { Verdict::Deny("scope") }
    })
}

/// Where the runtime's frames go: the frame is one JSON object as text, which the transport wraps in the envelope.
pub trait Transport: Send + Sync {
    /// Sends one frame. False when it took nothing (the connection is full or gone); the runtime keeps it and tries again.
    fn send(&self, frame: &str) -> bool;
}

pub struct RuntimeOptions {
    pub binding: Binding,
    pub spool: Spool,
    pub authorize: Authorizer,
    /// Where a poll or stream whose source names no `cwd` runs.
    pub default_cwd: PathBuf,
    pub limits: Limits,
    /// Codes and counts only: never what was observed, a command or a grant.
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
}

/// What an observer is told when it offers an observation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmitResult {
    Ok,
    /// The observer is no longer this trigger's current one: it is fenced.
    Stopped,
    /// Nothing of it was kept and no gap was counted: keep it and offer it again.
    NotStarted,
    SpoolUnavailable,
    /// The spool is full. The runtime counted a gap and paused the observer; the event must not be skipped.
    Backpressure,
    TooLarge,
    Invalid,
}

/// Where one source stands, as the host or a test can see it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceStatus {
    pub trigger_id: String,
    pub source_id: String,
    pub generation: i64,
    pub state: &'static str,
}

struct Flags {
    stopped: AtomicBool,
    paused: AtomicBool,
    finished: (Mutex<bool>, Condvar),
}

struct Observer {
    source_id: String,
    revision: i64,
    generation: i64,
    config_hash: String,
    grant_ref: String,
    scope_hash: String,
    epoch: u64,
    flags: Arc<Flags>,
}

struct Conn {
    id: String,
    transport: Arc<dyn Transport>,
    reconciled_epoch: Option<u64>,
}

struct Seen {
    generation: i64,
    stopped_at: Option<u64>,
}

struct Overflow {
    count: u64,
    from: u64,
    to: u64,
    source_id: String,
    generation: i64,
}

#[derive(Default)]
struct State {
    connection: Option<Conn>,
    epoch: u64,
    desired_revision: Option<u64>,
    desired_digest: Option<String>,
    lease_until: Option<Instant>,
    observers: HashMap<String, Observer>,
    seen: HashMap<String, Seen>,
    /// Reports and answers waiting to go: control frames, each labelled with the epoch it belongs to (none for the connection's own).
    control: VecDeque<(Option<u64>, String)>,
    schedule: HashMap<u64, (Instant, u32)>,
    overflow: HashMap<String, Overflow>,
    last_sweep: Option<Instant>,
}

struct Shared {
    binding: Binding,
    spool: Spool,
    authorize: Authorizer,
    default_cwd: PathBuf,
    limits: Limits,
    log: Arc<dyn Fn(&str) + Send + Sync>,
    state: Mutex<State>,
    /// One reconcile at a time: stopping observers happens outside the state's lock, so two must not interleave.
    reconcile: Mutex<()>,
    closed: AtomicBool,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub struct TriggersRuntime {
    shared: Arc<Shared>,
    ticker: Mutex<Option<std::thread::JoinHandle<()>>>,
}

fn frame(kind: &str, fields: Value) -> Value {
    let mut out = Map::new();
    out.insert("protocol".into(), json!(PROTOCOL));
    out.insert("type".into(), json!(kind));
    if let Value::Object(more) = fields {
        out.extend(more);
    }
    Value::Object(out)
}

/// How many entries of a source went, and the first and last time among them.
type Span = (u64, u64, u64);

/// A gap as an entry of the spool. Its id is the one in its frame, so the space's acknowledgement of it finds it.
fn gap_entry(sequence: u64, epoch: u64, at_ms: u64, frame: Value) -> Entry {
    let event_id = frame["eventId"].as_str().unwrap_or_default().to_string();
    Entry { sequence, event_id, epoch, at_ms, gap: true, frame }
}

fn plain_id(value: &Value, max: usize) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty() && s.len() <= max && s.bytes().all(|b| (0x20..0x7f).contains(&b) && b != b'"' && b != b'\\'))
}

/// A reconcile read strictly: unknown fields, wrong types and out-of-range numbers are refused.
struct Reconcile {
    connection_id: String,
    server_epoch: u64,
    desired_revision: u64,
    lease_ms: u64,
    sources: Vec<Desired>,
    sources_digest: String,
}

struct Desired {
    trigger_id: String,
    source_id: String,
    revision: i64,
    generation: i64,
    config_hash: String,
    source: Value,
    grant_ref: String,
    scope_hash: String,
}

fn only_keys(map: &Map<String, Value>, allowed: &[&str]) -> bool {
    map.keys().all(|k| allowed.contains(&k.as_str()))
}

fn parse_reconcile(frame: &Value, binding: &Binding) -> Result<Reconcile, &'static str> {
    let map = frame.as_object().ok_or("invalid")?;
    if !only_keys(map, &["protocol", "type", "binding", "connectionId", "serverEpoch", "desiredRevision", "leaseMs", "sources"]) {
        return Err("invalid");
    }
    let b = map.get("binding").and_then(Value::as_object).ok_or("invalid")?;
    if !only_keys(b, &["space", "runtimeId"])
        || plain_id(b.get("space").unwrap_or(&Value::Null), MAX_ID).is_none()
        || plain_id(b.get("runtimeId").unwrap_or(&Value::Null), MAX_ID).is_none()
    {
        return Err("invalid");
    }
    if b["space"] != json!(binding.space) || b["runtimeId"] != json!(binding.runtime_id) {
        return Err("binding_mismatch");
    }
    let connection_id = plain_id(map.get("connectionId").unwrap_or(&Value::Null), MAX_ID).ok_or("invalid")?.to_string();
    let server_epoch = map.get("serverEpoch").and_then(Value::as_u64).filter(|e| *e >= 1 && *e <= (1 << 53)).ok_or("invalid")?;
    let desired_revision = map.get("desiredRevision").and_then(Value::as_u64).filter(|e| *e <= (1 << 53)).ok_or("invalid")?;
    let lease_ms = map.get("leaseMs").and_then(Value::as_u64).filter(|l| (1..=MAX_LEASE_MS).contains(l)).ok_or("invalid")?;
    let list = map.get("sources").and_then(Value::as_array).filter(|l| l.len() <= MAX_SOURCES).ok_or("invalid")?;
    let mut sources = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in list {
        let s = item.as_object().ok_or("invalid")?;
        if !only_keys(s, &["triggerId", "sourceId", "revision", "generation", "configHash", "source", "grant", "checkpoint"]) {
            return Err("invalid");
        }
        let trigger_id = plain_id(s.get("triggerId").unwrap_or(&Value::Null), MAX_ID).ok_or("invalid")?;
        let source_id = plain_id(s.get("sourceId").unwrap_or(&Value::Null), MAX_ID).ok_or("invalid")?;
        let grant = s.get("grant").and_then(Value::as_object).filter(|g| only_keys(g, &["grantRef", "scopeHash"])).ok_or("invalid")?;
        let grant_ref = plain_id(grant.get("grantRef").unwrap_or(&Value::Null), MAX_GRANT_REF).ok_or("invalid")?;
        let scope_hash = plain_id(grant.get("scopeHash").unwrap_or(&Value::Null), MAX_ID).ok_or("invalid")?;
        let source = s.get("source").filter(|v| v.is_object()).ok_or("invalid")?;
        if !seen.insert(trigger_id.to_string()) {
            return Err("invalid");
        }
        sources.push(Desired {
            trigger_id: trigger_id.to_string(),
            source_id: source_id.to_string(),
            revision: s.get("revision").and_then(Value::as_i64).ok_or("invalid")?,
            generation: s.get("generation").and_then(Value::as_i64).filter(|g| *g >= 0).ok_or("invalid")?,
            config_hash: plain_id(s.get("configHash").unwrap_or(&Value::Null), MAX_ID).ok_or("invalid")?.to_string(),
            source: source.clone(),
            grant_ref: grant_ref.to_string(),
            scope_hash: scope_hash.to_string(),
        });
    }
    // What "the same" means for a repeated revision: every source as given, but not the checkpoint, which moves with each observation.
    let digest_source: Vec<Value> = list
        .iter()
        .map(|item| {
            item.as_object()
                .map(|o| Value::Object(o.iter().filter(|(k, _)| *k != "checkpoint").map(|(k, v)| (k.clone(), v.clone())).collect()))
                .unwrap_or(Value::Null)
        })
        .collect();
    Ok(Reconcile { connection_id, server_epoch, desired_revision, lease_ms, sources, sources_digest: sha256_text(&canonical(&Value::Array(digest_source))) })
}

impl TriggersRuntime {
    pub fn start(options: RuntimeOptions) -> TriggersRuntime {
        let shared = Arc::new(Shared {
            binding: options.binding,
            spool: options.spool,
            authorize: options.authorize,
            default_cwd: options.default_cwd,
            limits: options.limits,
            log: options.log,
            state: Mutex::new(State::default()),
            reconcile: Mutex::new(()),
            closed: AtomicBool::new(false),
        });
        {
            // Losses found on opening are counted before anything else: lines that did not read.
            let corrupt = shared.spool.corrupt_lines();
            if corrupt > 0 {
                let epoch = shared.spool.last_epoch().unwrap_or(0);
                let sequence = shared.spool.next_sequence();
                let gap = gap_entry(sequence, epoch, now_ms(), shared.gap_frame(epoch, sequence, None, "", 0, "corrupt", corrupt, now_ms(), now_ms()));
                let _ = shared.spool.commit(Commit { put: vec![gap], ..Commit::default() }, false);
                (shared.log)("spool_corrupt");
            }
        }
        // The same epoch on a new connection resumes it, so after a restart the epoch the spool last knew is the current one.
        lock(&shared.state).epoch = shared.spool.last_epoch().unwrap_or(0);
        let ticking = shared.clone();
        let handle = std::thread::Builder::new().name("pim-triggers".into()).spawn(move || ticking.tick_loop()).expect("spawn the triggers thread");
        TriggersRuntime { shared, ticker: Mutex::new(Some(handle)) }
    }

    /// A connection opened: says `hello` on it, and sends nothing else until the space reconciles on it. Returns its id.
    pub fn attach(&self, transport: Arc<dyn Transport>) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        let mut state = lock(&self.shared.state);
        state.control.clear();
        state.schedule.clear();
        let last = state.epoch.max(self.shared.spool.last_epoch().unwrap_or(0));
        let hello = frame(
            "hello",
            json!({ "runtimeId": self.shared.binding.runtime_id, "connectionId": id, "lastEpoch": if last == 0 { Value::Null } else { json!(last) }, "pending": self.shared.spool.len() }),
        );
        transport.send(&hello.to_string());
        state.connection = Some(Conn { id: id.clone(), transport, reconciled_epoch: None });
        id
    }

    /// The connection closed. Observers keep running until the lease runs out.
    pub fn detach(&self, connection_id: &str) {
        let mut state = lock(&self.shared.state);
        if state.connection.as_ref().is_some_and(|c| c.id == connection_id) {
            state.connection = None;
            state.control.clear();
        }
    }

    /// A frame from the space, as the JSON text inside the envelope.
    pub fn receive(&self, connection_id: &str, text: &str) {
        self.shared.receive(connection_id, text);
    }

    pub fn sources(&self) -> Vec<SourceStatus> {
        let state = lock(&self.shared.state);
        let mut out: Vec<SourceStatus> = state
            .observers
            .iter()
            .map(|(t, o)| SourceStatus {
                trigger_id: t.clone(),
                source_id: o.source_id.clone(),
                generation: o.generation,
                state: if o.flags.stopped.load(Ordering::SeqCst) { "ended" } else { "running" },
            })
            .collect();
        out.sort_by(|a, b| a.trigger_id.cmp(&b.trigger_id));
        out
    }

    pub fn spool(&self) -> &Spool {
        &self.shared.spool
    }

    /// Stops every observer and waits for each, within its bound.
    pub fn close(&self) {
        if self.shared.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let _reconcile = lock(&self.shared.reconcile);
        self.shared.stop_all("closing");
        if let Some(handle) = lock(&self.ticker).take() {
            let _ = handle.join();
        }
    }
}

impl Drop for TriggersRuntime {
    fn drop(&mut self) {
        self.close();
    }
}

/// What an observer holds: the way to offer what it saw, and to learn it has been stopped.
pub struct ObserverCtx {
    shared: Arc<Shared>,
    trigger_id: String,
    source_id: String,
    revision: i64,
    generation: i64,
    epoch: u64,
    flags: Arc<Flags>,
}

impl ObserverCtx {
    pub fn is_stopped(&self) -> bool {
        self.flags.stopped.load(Ordering::SeqCst) || self.shared.closed.load(Ordering::SeqCst)
    }

    pub fn is_paused(&self) -> bool {
        self.flags.paused.load(Ordering::SeqCst)
    }

    /// Sleeps in short steps; false if the observer was stopped meanwhile.
    pub fn sleep(&self, duration: Duration) -> bool {
        self.sleep_until(Instant::now() + duration)
    }

    pub fn sleep_until(&self, until: Instant) -> bool {
        while Instant::now() < until {
            if self.is_stopped() {
                return false;
            }
            std::thread::sleep(until.saturating_duration_since(Instant::now()).min(Duration::from_millis(10)));
        }
        !self.is_stopped()
    }

    /// Reports health, as codes only: `status` is `ok`, `degraded` or `error`.
    pub fn health(&self, status: &str, code: &str) {
        if self.is_stopped() {
            return;
        }
        let mut state = lock(&self.shared.state);
        if !self.current(&state) {
            return;
        }
        let f = self.report("health", json!({ "status": status, "code": code }));
        self.shared.queue(&mut state, Some(self.epoch), f);
    }

    fn current(&self, state: &State) -> bool {
        state.epoch == self.epoch && state.observers.get(&self.trigger_id).is_some_and(|o| Arc::ptr_eq(&o.flags, &self.flags))
    }

    fn report(&self, kind: &str, fields: Value) -> Value {
        let mut base = json!({ "serverEpoch": self.epoch, "triggerId": self.trigger_id, "sourceId": self.source_id, "generation": self.generation });
        if let (Value::Object(b), Value::Object(f)) = (&mut base, fields) {
            b.extend(f);
        }
        frame(kind, base)
    }

    /// Offers one observation. It is on disk before this returns `Ok`, and is sent, and sent again, until the space settles it.
    pub fn emit(&self, data: Value, key: Option<&str>) -> EmitResult {
        if self.is_stopped() {
            return EmitResult::Stopped;
        }
        if !data.is_object() {
            return EmitResult::Invalid;
        }
        if serde_json::to_string(&data).map(|s| s.len()).unwrap_or(usize::MAX) > MAX_DATA_BYTES {
            return EmitResult::TooLarge;
        }
        let mut state = lock(&self.shared.state);
        if !self.current(&state) {
            return EmitResult::Stopped;
        }
        let sequence = self.shared.spool.next_sequence();
        // An id the adapter keys is the same each time that event is read again; without a key it is random.
        let event_id = match key {
            Some(key) => format!("evt_{}", &sha256_text(&format!("{}\n{key}", self.source_id))[..32]),
            None => format!("evt_{}", uuid::Uuid::new_v4().simple()),
        };
        let at = now_ms();
        let observation = self.report(
            "observation",
            json!({ "eventId": event_id, "revision": self.revision, "sequence": sequence, "occurredAt": at, "data": data, "checkpoint": Value::Null, "coalesced": Value::Null }),
        );
        if observation.to_string().len() + super::ENVELOPE_BYTES > self.shared.limits.frame_bytes {
            return EmitResult::TooLarge;
        }
        let entry = Entry { sequence, event_id, epoch: self.epoch, at_ms: at, gap: false, frame: observation };
        match self.shared.spool.commit(Commit { put: vec![entry], ..Commit::default() }, true) {
            Ok(()) => {
                self.shared.flush(&mut state);
                EmitResult::Ok
            }
            Err(SpoolError::Full) => {
                // Refused, counted, and the observer paused: it must not move on past this event.
                let o = state.overflow.entry(self.trigger_id.clone()).or_insert(Overflow {
                    count: 0,
                    from: at,
                    to: at,
                    source_id: self.source_id.clone(),
                    generation: self.generation,
                });
                o.count += 1;
                o.to = at;
                self.flags.paused.store(true, Ordering::SeqCst);
                let f = self.report("health", json!({ "status": "degraded", "code": "backpressure" }));
                self.shared.queue(&mut state, Some(self.epoch), f);
                self.shared.record_overflow(&mut state);
                EmitResult::Backpressure
            }
            Err(_) => EmitResult::SpoolUnavailable,
        }
    }

    /// This observer's source is over for good (a stream's command exited). It is recorded, so the generation never runs again,
    /// and the observer is stopped.
    pub fn end(&self, code: &str) {
        let mut state = lock(&self.shared.state);
        if !self.current(&state) {
            return;
        }
        let now = now_ms();
        let stopped_at = state.seen.get(&self.trigger_id).and_then(|s| s.stopped_at).unwrap_or(now);
        let _ = stopped_at;
        let sequence = self.shared.spool.next_sequence();
        let observer = state.observers.get(&self.trigger_id).map(|o| (o.config_hash.clone(), o.source_id.clone()));
        let Some((config_hash, source_id)) = observer else { return };
        // One commit: the end record, and a gap of its own for what the end leaves unwatched.
        let gap = gap_entry(
            sequence,
            self.epoch,
            now,
            self.shared.gap_frame(self.epoch, sequence, Some(&self.trigger_id), &source_id, self.generation, "interrupted", 1, now, now),
        );
        let end = EndRecord { trigger_id: self.trigger_id.clone(), source_id, generation: self.generation, config_hash, at_ms: now, code: code.to_string() };
        if self.shared.spool.commit(Commit { put: vec![gap], ends: vec![end], ..Commit::default() }, false).is_err() {
            // Not recorded: the end is unknown after a restart, and the observer is not stopped as ended.
            (self.shared.log)("end_unrecorded");
            return;
        }
        self.flags.stopped.store(true, Ordering::SeqCst);
        let h = self.report("health", json!({ "status": "error", "code": code }));
        self.shared.queue(&mut state, Some(self.epoch), h);
        let s = self.report("stopped", json!({ "reason": "ended", "adapter": "returned" }));
        self.shared.queue(&mut state, Some(self.epoch), s);
        state.seen.entry(self.trigger_id.clone()).and_modify(|s| s.stopped_at = Some(now));
        self.shared.flush(&mut state);
    }
}

impl Shared {
    #[allow(clippy::too_many_arguments)]
    fn gap_frame(
        &self,
        epoch: u64,
        sequence: u64,
        trigger: Option<&str>,
        source_id: &str,
        generation: i64,
        reason: &str,
        count: u64,
        from: u64,
        to: u64,
    ) -> Value {
        frame(
            "gap",
            json!({
                "serverEpoch": epoch,
                "eventId": format!("gap-{}", &sha256_text(&format!("{epoch}/{sequence}/{reason}"))[..24]),
                "triggerId": trigger,
                "sourceId": if source_id.is_empty() { Value::Null } else { json!(source_id) },
                "generation": generation,
                "sequence": sequence,
                "reasons": { reason: count },
                "from": from,
                "to": to,
            }),
        )
    }

    /// Queues a report. A report of an epoch that is no longer current is dropped; at most `MAX_CONTROL` are held, oldest health first.
    fn queue(&self, state: &mut State, epoch: Option<u64>, f: Value) {
        if epoch.is_some_and(|e| e != state.epoch) {
            return;
        }
        if state.control.len() >= MAX_CONTROL {
            let oldest_health = state.control.iter().position(|(_, s)| s.contains("\"type\":\"health\""));
            match oldest_health {
                Some(i) => {
                    state.control.remove(i);
                }
                None => {
                    state.control.pop_front();
                }
            }
        }
        state.control.push_back((epoch, f.to_string()));
        self.flush(state);
    }

    /// Sends control first, then at most one batch of due entries in sequence order. An entry is sent only to a connection the space
    /// has reconciled on, in the epoch the entry belongs to.
    fn flush(&self, state: &mut State) {
        // A report of an epoch that has been replaced says nothing now, and must not hold up what follows it.
        let current = state.epoch;
        state.control.retain(|(epoch, _)| epoch.is_none_or(|e| e == current));
        let Some(conn) = state.connection.as_ref() else { return };
        let (transport, reconciled) = (conn.transport.clone(), conn.reconciled_epoch);
        while let Some((epoch, text)) = state.control.front().cloned() {
            if epoch.is_some() && epoch != reconciled {
                // Held until the space has reconciled on this connection in this epoch.
                break;
            }
            if text.len() + super::ENVELOPE_BYTES > self.limits.frame_bytes {
                (self.log)("control_too_large");
                state.control.pop_front();
                continue;
            }
            if !transport.send(&text) {
                return;
            }
            state.control.pop_front();
        }
        let Some(epoch) = reconciled else { return };
        let now = Instant::now();
        let mut sent = 0;
        for entry in self.spool.entries() {
            if sent >= self.limits.batch {
                break;
            }
            if entry.epoch != epoch {
                continue;
            }
            let (due, tries) = state.schedule.get(&entry.sequence).copied().unwrap_or((now, 0));
            if due > now {
                continue;
            }
            if !transport.send(&entry.frame.to_string()) {
                return;
            }
            let wait = (self.limits.resend_after * 2u32.saturating_pow(tries)).min(self.limits.max_resend);
            state.schedule.insert(entry.sequence, (now + wait, tries + 1));
            sent += 1;
        }
    }

    fn error(&self, state: &mut State, code: &str) {
        let text = frame("error", json!({ "code": code })).to_string();
        if let Some(conn) = &state.connection {
            conn.transport.send(&text);
        }
        (self.log)(code);
    }

    fn receive(self: &Arc<Self>, connection_id: &str, text: &str) {
        if self.closed.load(Ordering::SeqCst) {
            return;
        }
        let mut state = lock(&self.state);
        if state.connection.as_ref().map(|c| c.id.as_str()) != Some(connection_id) {
            return;
        }
        if text.len() > MAX_FRAME_FROM_SPACE {
            return self.error(&mut state, "too_large");
        }
        let Ok(value) = serde_json::from_str::<Value>(text) else { return self.error(&mut state, "invalid") };
        if value.get("protocol").and_then(Value::as_str) != Some(PROTOCOL) {
            return self.error(&mut state, "unsupported_protocol");
        }
        match value.get("type").and_then(Value::as_str) {
            Some("reconcile") => {
                drop(state);
                self.reconcile_frame(connection_id, &value);
            }
            Some("ack") => self.ack(&mut state, connection_id, &value),
            _ => self.error(&mut state, "invalid"),
        }
    }

    // ---- acknowledgements ----

    fn ack(&self, state: &mut State, connection_id: &str, value: &Value) {
        let Some(map) = value.as_object().filter(|m| only_keys(m, &["protocol", "type", "connectionId", "serverEpoch", "durable", "results"])) else {
            return self.error(state, "invalid");
        };
        let results = map.get("results").and_then(Value::as_array).filter(|r| r.len() <= 1024);
        let (Some(results), Some(epoch), Some(true)) = (results, map.get("serverEpoch").and_then(Value::as_u64), map.get("durable").and_then(Value::as_bool))
        else {
            return self.error(state, "invalid");
        };
        // Another connection's ack, and another epoch's, are ignored.
        if map.get("connectionId").and_then(Value::as_str) != Some(connection_id) || epoch != state.epoch {
            return;
        }
        let mut settled = Vec::new();
        for result in results {
            let (Some(sequence), Some(event_id)) = (result.get("sequence").and_then(Value::as_u64), result.get("eventId").and_then(Value::as_str)) else {
                continue;
            };
            let Some(entry) = self.spool.entries().into_iter().find(|e| e.sequence == sequence) else { continue };
            if entry.event_id != event_id || entry.epoch != epoch {
                (self.log)("ack_unknown");
                continue;
            }
            match result.get("result").and_then(Value::as_str) {
                Some("accepted" | "duplicate" | "rejected") => settled.push(sequence),
                Some("deferred") => {
                    let after = Duration::from_millis(result.get("retryAfterMs").and_then(Value::as_u64).unwrap_or(0)).max(self.limits.resend_after);
                    let tries = state.schedule.get(&sequence).map(|(_, t)| *t).unwrap_or(1);
                    state.schedule.insert(sequence, (Instant::now() + after, tries));
                }
                _ => {}
            }
        }
        if !settled.is_empty() && self.spool.commit(Commit { del: settled.clone(), ..Commit::default() }, false).is_ok() {
            for s in settled {
                state.schedule.remove(&s);
            }
        }
        self.maybe_resume(state);
        self.flush(state);
    }

    /// Once enough is settled that the spool is at most half full, observers paused for want of room are resumed.
    fn maybe_resume(&self, state: &mut State) {
        if self.spool.fullness() > 0.5 {
            return;
        }
        let paused: Vec<String> = state.observers.iter().filter(|(_, o)| o.flags.paused.swap(false, Ordering::SeqCst)).map(|(t, _)| t.clone()).collect();
        for trigger in paused {
            if let Some(o) = state.observers.get(&trigger) {
                let f = frame(
                    "health",
                    json!({ "serverEpoch": o.epoch, "triggerId": trigger, "sourceId": o.source_id, "generation": o.generation, "status": "ok", "code": "resumed" }),
                );
                let epoch = o.epoch;
                self.queue(state, Some(epoch), f);
            }
        }
    }

    /// Writes the gap that counts events refused for want of room. Until it is written the count is only in memory, and says so.
    fn record_overflow(&self, state: &mut State) {
        let triggers: Vec<String> = state.overflow.keys().cloned().collect();
        for trigger in triggers {
            let Some(o) = state.overflow.get(&trigger) else { continue };
            let sequence = self.spool.next_sequence();
            let epoch = state.epoch;
            let gap = gap_entry(
                sequence,
                epoch,
                now_ms(),
                self.gap_frame(epoch, sequence, Some(&trigger), &o.source_id, o.generation, "overflow", o.count, o.from, o.to),
            );
            if self.spool.commit(Commit { put: vec![gap], ..Commit::default() }, false).is_ok() {
                state.overflow.remove(&trigger);
            } else {
                (self.log)("loss_unrecorded");
            }
        }
    }

    // ---- reconcile ----

    fn reconcile_frame(self: &Arc<Self>, connection_id: &str, value: &Value) {
        let _serial = lock(&self.reconcile);
        if self.closed.load(Ordering::SeqCst) {
            return;
        }
        let parsed = parse_reconcile(value, &self.binding);
        let mut state = lock(&self.state);
        if state.connection.as_ref().map(|c| c.id.as_str()) != Some(connection_id) {
            return;
        }
        let reconcile = match parsed {
            Ok(r) => r,
            Err(code) => return self.error(&mut state, code),
        };
        if reconcile.connection_id != connection_id {
            return self.error(&mut state, "wrong_connection");
        }
        let known = state.epoch.max(self.spool.last_epoch().unwrap_or(0));
        if reconcile.server_epoch < known {
            return self.error(&mut state, "stale_epoch");
        }
        let same_epoch = reconcile.server_epoch == state.epoch;
        if same_epoch && let Some(revision) = state.desired_revision {
            if reconcile.desired_revision < revision {
                return self.error(&mut state, "stale_reconcile");
            }
            if reconcile.desired_revision == revision && state.desired_digest.as_deref() != Some(reconcile.sources_digest.as_str()) {
                return self.error(&mut state, "divergent_reconcile");
            }
        }
        drop(state);

        // A higher epoch replaces the old one: it goes quiet first, every observer is stopped, and what was unsent becomes gaps.
        if !same_epoch && !self.replace_epoch(reconcile.server_epoch) {
            let mut state = lock(&self.state);
            return self.error(&mut state, "spool_unavailable");
        }
        let mut states: Vec<(String, String, i64, &'static str)> = Vec::new();
        for d in &reconcile.sources {
            let outcome = self.apply_source(d, reconcile.server_epoch);
            states.push((d.trigger_id.clone(), d.source_id.clone(), d.generation, outcome));
        }
        // A trigger left out is stopped: pausing, ending and deleting all look like that here.
        let wanted: std::collections::HashSet<&str> = reconcile.sources.iter().map(|d| d.trigger_id.as_str()).collect();
        let stale: Vec<String> = lock(&self.state).observers.keys().filter(|t| !wanted.contains(t.as_str())).cloned().collect();
        for trigger in stale {
            self.stop_observer(&trigger, "not_desired");
        }

        let mut state = lock(&self.state);
        state.desired_revision = Some(reconcile.desired_revision);
        state.desired_digest = Some(reconcile.sources_digest.clone());
        state.lease_until = Some(Instant::now() + Duration::from_millis(reconcile.lease_ms));
        // The answer, in numbered parts that each fit a frame, every source in exactly one.
        let mut parts: Vec<Vec<Value>> = vec![Vec::new()];
        let base = frame("reconciled", json!({ "serverEpoch": reconcile.server_epoch, "desiredRevision": reconcile.desired_revision, "leaseMs": reconcile.lease_ms, "part": 1000, "parts": 1000, "sources": [] })).to_string().len() + super::ENVELOPE_BYTES;
        let mut size = base;
        for (trigger, source, generation, outcome) in states {
            let item = json!({ "triggerId": trigger, "sourceId": source, "generation": generation, "state": outcome });
            let cost = item.to_string().len() + 1;
            if size + cost > self.limits.frame_bytes && !parts.last().is_some_and(Vec::is_empty) {
                parts.push(Vec::new());
                size = base;
            }
            size += cost;
            parts.last_mut().expect("a part").push(item);
        }
        let total = parts.len();
        // A newer answer replaces any part of an older one still queued.
        state.control.retain(|(epoch, text)| !(epoch.is_none() && text.contains("\"type\":\"reconciled\"")));
        for (i, sources) in parts.into_iter().enumerate() {
            let f = frame(
                "reconciled",
                json!({ "serverEpoch": reconcile.server_epoch, "desiredRevision": reconcile.desired_revision, "leaseMs": reconcile.lease_ms, "part": i + 1, "parts": total, "sources": sources }),
            );
            state.control.push_back((None, f.to_string()));
        }
        if let Some(conn) = state.connection.as_mut() {
            conn.reconciled_epoch = Some(reconcile.server_epoch);
        }
        self.flush(&mut state);
    }

    /// Stops every observer and sets the new epoch in one commit that takes out every older entry unsent and writes the gaps that count
    /// them. If it cannot be written nothing of it happened, and the old epoch stays as it was.
    fn replace_epoch(self: &Arc<Self>, new_epoch: u64) -> bool {
        {
            // The old epoch goes quiet first: nothing of it is sent, or sent again, on this connection.
            let mut state = lock(&self.state);
            if let Some(conn) = state.connection.as_mut() {
                conn.reconciled_epoch = None;
            }
            state.control.retain(|(epoch, _)| epoch.is_none());
        }
        self.stop_all("epoch_replaced");
        let mut state = lock(&self.state);
        let old = self.spool.entries();
        let now = now_ms();
        let mut counts: HashMap<(String, String, i64), (u64, u64, u64)> = HashMap::new();
        let mut next = self.spool.next_sequence();
        let mut gaps = Vec::new();
        for entry in old.iter().filter(|e| e.epoch != new_epoch) {
            if entry.gap {
                // A gap's own counts are carried over into the new epoch.
                let reasons = entry.frame.get("reasons").and_then(Value::as_object).cloned().unwrap_or_default();
                let trigger = entry.frame.get("triggerId").and_then(Value::as_str).map(str::to_string);
                let source = entry.frame.get("sourceId").and_then(Value::as_str).unwrap_or("").to_string();
                let generation = entry.frame.get("generation").and_then(Value::as_i64).unwrap_or(0);
                let (from, to) = (entry.frame.get("from").and_then(Value::as_u64).unwrap_or(now), entry.frame.get("to").and_then(Value::as_u64).unwrap_or(now));
                for (reason, count) in reasons {
                    gaps.push(gap_entry(
                        next,
                        new_epoch,
                        now,
                        self.gap_frame(new_epoch, next, trigger.as_deref(), &source, generation, &reason, count.as_u64().unwrap_or(1), from, to),
                    ));
                    next += 1;
                }
                continue;
            }
            let key = (
                entry.frame["triggerId"].as_str().unwrap_or("").to_string(),
                entry.frame["sourceId"].as_str().unwrap_or("").to_string(),
                entry.frame["generation"].as_i64().unwrap_or(0),
            );
            let slot = counts.entry(key).or_insert((0, entry.at_ms, entry.at_ms));
            slot.0 += 1;
            slot.1 = slot.1.min(entry.at_ms);
            slot.2 = slot.2.max(entry.at_ms);
        }
        let mut keys: Vec<_> = counts.keys().cloned().collect();
        keys.sort();
        for key in keys {
            let (count, from, to) = counts[&key];
            gaps.push(gap_entry(next, new_epoch, now, self.gap_frame(new_epoch, next, Some(&key.0), &key.1, key.2, "epoch_replaced", count, from, to)));
            next += 1;
        }
        let commit =
            Commit { put: gaps, del: old.iter().filter(|e| e.epoch != new_epoch).map(|e| e.sequence).collect(), epoch: Some(new_epoch), ..Commit::default() };
        if self.spool.commit(commit, false).is_err() {
            return false;
        }
        state.epoch = new_epoch;
        state.schedule.clear();
        state.overflow.clear();
        state.desired_revision = None;
        state.desired_digest = None;
        true
    }

    /// Decides one trigger's source: what the runtime does about it, and the state it answers with.
    fn apply_source(self: &Arc<Self>, d: &Desired, epoch: u64) -> &'static str {
        let health = |status: &str, code: &str| {
            let mut state = lock(&self.state);
            let f = frame(
                "health",
                json!({ "serverEpoch": epoch, "triggerId": d.trigger_id, "sourceId": d.source_id, "generation": d.generation, "status": status, "code": code }),
            );
            self.queue(&mut state, Some(epoch), f);
        };
        // A generation that ended for good never runs again; only a new generation does.
        if let Some(end) = self.spool.end_of(&d.trigger_id)
            && end.generation == d.generation
        {
            health("error", &end.code);
            return "ended";
        }
        let current = {
            let state = lock(&self.state);
            let seen = state.seen.get(&d.trigger_id).map(|s| s.generation);
            let observer = state
                .observers
                .get(&d.trigger_id)
                .map(|o| (o.generation, o.source_id.clone(), o.revision, o.config_hash.clone(), o.grant_ref.clone(), o.scope_hash.clone()));
            (seen, observer)
        };
        if current.0.is_some_and(|g| g > d.generation) {
            return "stale";
        }
        if source_config_hash(&d.source) != d.config_hash {
            self.stop_observer(&d.trigger_id, "invalid");
            health("error", "config_hash_mismatch");
            return "invalid";
        }
        let auth = |this: &Self| {
            (this.authorize)(&AuthRequest {
                binding: &this.binding,
                trigger_id: &d.trigger_id,
                source_id: &d.source_id,
                generation: d.generation,
                config_hash: &d.config_hash,
                source: &d.source,
                grant_ref: &d.grant_ref,
                scope_hash: &d.scope_hash,
            })
        };
        if let Some((generation, source_id, revision, config_hash, grant_ref, scope_hash)) = current.1 {
            if generation == d.generation {
                // A generation fixes its source: only the grant may change within it.
                if source_id != d.source_id || revision != d.revision || config_hash != d.config_hash {
                    self.stop_observer(&d.trigger_id, "invalid");
                    health("error", "generation_mismatch");
                    return "invalid";
                }
                if auth(self) != Verdict::Ok {
                    self.stop_observer(&d.trigger_id, "revoked");
                    health("error", "auth_denied");
                    return "invalid";
                }
                if grant_ref == d.grant_ref && scope_hash == d.scope_hash {
                    return "running";
                }
                self.stop_observer(&d.trigger_id, "consent_changed");
            } else {
                // A newer generation: the old observer is fenced and stopped before the new one starts.
                self.stop_observer(&d.trigger_id, "reconfigured");
            }
        }
        if let Verdict::Deny(_) = auth(self) {
            health("error", "auth_denied");
            return "invalid";
        }
        if let Err(code) = observers::check_source(&d.source, &self.limits.source) {
            health("error", if code == "unsupported" { "unsupported" } else { "start_failed" });
            let mut state = lock(&self.state);
            let f = frame(
                "stopped",
                json!({ "serverEpoch": epoch, "triggerId": d.trigger_id, "sourceId": d.source_id, "generation": d.generation, "reason": "start_failed", "adapter": "not_started" }),
            );
            self.queue(&mut state, Some(epoch), f);
            state.seen.insert(d.trigger_id.clone(), Seen { generation: d.generation, stopped_at: Some(now_ms()) });
            return "invalid";
        }
        self.install(d, epoch)
    }

    /// Records the break in coverage, then starts the observer. The gap is durable before the observer can emit anything.
    fn install(self: &Arc<Self>, d: &Desired, epoch: u64) -> &'static str {
        let mut state = lock(&self.state);
        let now = now_ms();
        let previous = state.seen.get(&d.trigger_id).and_then(|s| s.stopped_at);
        let (reason, from) = match previous {
            Some(at) => ("interrupted", at),
            None => ("coverage_unknown", now),
        };
        let sequence = self.spool.next_sequence();
        let gap = gap_entry(sequence, epoch, now, self.gap_frame(epoch, sequence, Some(&d.trigger_id), &d.source_id, d.generation, reason, 1, from, now));
        let unend = if self.spool.end_of(&d.trigger_id).is_some() { vec![d.trigger_id.clone()] } else { vec![] };
        if self.spool.commit(Commit { put: vec![gap], unend, ..Commit::default() }, false).is_err() {
            let f = frame(
                "health",
                json!({ "serverEpoch": epoch, "triggerId": d.trigger_id, "sourceId": d.source_id, "generation": d.generation, "status": "error", "code": "spool_unavailable" }),
            );
            self.queue(&mut state, Some(epoch), f);
            return "invalid";
        }
        let flags = Arc::new(Flags { stopped: AtomicBool::new(false), paused: AtomicBool::new(false), finished: (Mutex::new(false), Condvar::new()) });
        state.observers.insert(
            d.trigger_id.clone(),
            Observer {
                source_id: d.source_id.clone(),
                revision: d.revision,
                generation: d.generation,
                config_hash: d.config_hash.clone(),
                grant_ref: d.grant_ref.clone(),
                scope_hash: d.scope_hash.clone(),
                epoch,
                flags: flags.clone(),
            },
        );
        state.seen.insert(d.trigger_id.clone(), Seen { generation: d.generation, stopped_at: None });
        // Installed before its first observation, and its health after.
        let installed = frame(
            "installed",
            json!({ "serverEpoch": epoch, "triggerId": d.trigger_id, "sourceId": d.source_id, "generation": d.generation, "configHash": d.config_hash }),
        );
        self.queue(&mut state, Some(epoch), installed);
        let listening = frame(
            "health",
            json!({ "serverEpoch": epoch, "triggerId": d.trigger_id, "sourceId": d.source_id, "generation": d.generation, "status": "ok", "code": "listening" }),
        );
        self.queue(&mut state, Some(epoch), listening);
        drop(state);

        let ctx = ObserverCtx {
            shared: self.clone(),
            trigger_id: d.trigger_id.clone(),
            source_id: d.source_id.clone(),
            revision: d.revision,
            generation: d.generation,
            epoch,
            flags: flags.clone(),
        };
        let (source, cwd, limits) = (d.source.clone(), self.default_cwd.clone(), self.limits.source.clone());
        std::thread::Builder::new()
            .name("pim-observer".into())
            .spawn(move || {
                match source.get("kind").and_then(Value::as_str) {
                    Some("poll") => observers::run_poll(&ctx, &source, &cwd, &limits),
                    Some("stream") => observers::run_stream(&ctx, &source, &cwd, &limits),
                    _ => {}
                }
                let (done, cv) = &ctx.flags.finished;
                *lock(done) = true;
                cv.notify_all();
            })
            .expect("spawn an observer");
        "running"
    }

    /// Fences an observer at once (from that moment its emissions are refused), waits for it within the stop timeout, and says why it stopped.
    fn stop_observer(&self, trigger: &str, reason: &str) {
        let taken = {
            let mut state = lock(&self.state);
            let Some(observer) = state.observers.remove(trigger) else { return };
            state.seen.entry(trigger.to_string()).and_modify(|s| s.stopped_at = Some(now_ms()));
            observer.flags.stopped.store(true, Ordering::SeqCst);
            observer
        };
        let (done, cv) = &taken.flags.finished;
        let deadline = Instant::now() + self.limits.stop_timeout;
        let mut finished = lock(done);
        while !*finished {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            finished = cv.wait_timeout(finished, left).unwrap_or_else(|e| e.into_inner()).0;
        }
        let adapter = if *finished { "returned" } else { "timed_out" };
        drop(finished);
        let mut state = lock(&self.state);
        let f = frame(
            "stopped",
            json!({ "serverEpoch": taken.epoch, "triggerId": trigger, "sourceId": taken.source_id, "generation": taken.generation, "reason": reason, "adapter": adapter }),
        );
        // `end` already said it stopped.
        let already = self.spool.end_of(trigger).is_some_and(|e| e.generation == taken.generation);
        if !already {
            self.queue(&mut state, Some(taken.epoch), f);
        }
    }

    fn stop_all(&self, reason: &str) {
        let triggers: Vec<String> = lock(&self.state).observers.keys().cloned().collect();
        for trigger in triggers {
            self.stop_observer(&trigger, reason);
        }
    }

    // ---- the clock ----

    fn tick_loop(self: Arc<Self>) {
        while !self.closed.load(Ordering::SeqCst) {
            std::thread::sleep(self.limits.tick);
            let mut expired_lease = false;
            {
                let mut state = lock(&self.state);
                if state.lease_until.is_some_and(|t| Instant::now() >= t) {
                    state.lease_until = None;
                    expired_lease = true;
                }
            }
            if expired_lease {
                let _serial = lock(&self.reconcile);
                (self.log)("lease_expired");
                self.stop_all("lease_expired");
            }
            let mut state = lock(&self.state);
            self.sweep(&mut state);
            if !state.overflow.is_empty() {
                self.record_overflow(&mut state);
            }
            self.maybe_resume(&mut state);
            self.flush(&mut state);
        }
    }

    /// Entries held longer than the time to live leave unsent, in one commit with the gaps that count them, and the file is rewritten.
    fn sweep(&self, state: &mut State) {
        if state.last_sweep.is_some_and(|t| t.elapsed() < Duration::from_secs(1)) {
            return;
        }
        state.last_sweep = Some(Instant::now());
        let now = now_ms();
        let expired = self.spool.expired(now);
        if expired.is_empty() {
            return;
        }
        let mut counts: HashMap<(String, String, i64, u64), Span> = HashMap::new();
        for e in &expired {
            let key = (
                e.frame["triggerId"].as_str().unwrap_or("").to_string(),
                e.frame["sourceId"].as_str().unwrap_or("").to_string(),
                e.frame["generation"].as_i64().unwrap_or(0),
                e.epoch,
            );
            let slot = counts.entry(key).or_insert((0, e.at_ms, e.at_ms));
            slot.0 += 1;
            slot.1 = slot.1.min(e.at_ms);
            slot.2 = slot.2.max(e.at_ms);
        }
        let first = self.spool.next_sequence();
        let gaps: Vec<Entry> = counts
            .into_iter()
            .zip(first..)
            .map(|(((trigger, source, generation, epoch), (count, from, to)), sequence)| {
                gap_entry(sequence, epoch, now, self.gap_frame(epoch, sequence, Some(&trigger), &source, generation, "expired", count, from, to))
            })
            .collect();
        if self.spool.commit(Commit { put: gaps, del: expired.iter().map(|e| e.sequence).collect(), ..Commit::default() }, false).is_ok() {
            let _ = self.spool.scrub();
            (self.log)("spool_expired");
        }
    }
}
