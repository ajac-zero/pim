//! The triggers runtime on this computer: it runs the computer sources (`poll`, `stream`) the space wants, and only
//! those, fences anything a stopped or replaced observer still says, and holds what they observe in the on-disk spool
//! until the space has durably taken it. The wire contract is `docs/triggers-runtime.md`.
//!
//! The rules that matter most are kept as the TypeScript runtime keeps them. A source runs only after a reconcile on
//! this connection names exactly it, under a grant whose digest matches (default deny). A trigger has at most one
//! observer, fenced by its generation: the new one starts only once the old has stopped. A lease that is not renewed
//! stops every observer. A new epoch stops everything and takes older entries out unsent, leaving gaps that count them.
//! Nothing observed is ever logged; frames carry codes and ids.

use std::collections::HashMap;
use std::io::Read;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::protocol::*;
use super::spool::{Body, Entry, Limits, Spool, SpoolError};
use crate::control::{CancelToken, kill_group, now_ms};
use crate::logs::Log;
use crate::shellenv;

pub type Send_ = Arc<dyn Fn(String) + Send + Sync>;

/// Bounds and timings; tests make them small.
#[derive(Debug, Clone)]
pub struct Options {
    pub spool: Limits,
    pub min_interval_ms: u64,
    pub max_interval_ms: u64,
    pub resend_after: Duration,
    pub max_resend: Duration,
    pub stop_timeout: Duration,
    pub kill_grace: Duration,
}

impl Default for Options {
    fn default() -> Options {
        Options {
            spool: Limits::default(),
            min_interval_ms: 60_000,
            max_interval_ms: 86_400_000,
            resend_after: Duration::from_secs(30),
            max_resend: Duration::from_secs(300),
            stop_timeout: Duration::from_secs(10),
            kill_grace: Duration::from_secs(2),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmitResult {
    Ok,
    /// The observer has been stopped or replaced: it must end.
    Stopped,
    /// Not installed yet: nothing was kept; try again.
    NotStarted,
    /// The spool is full: nothing was kept, a gap will count it.
    Backpressure,
    TooLarge,
    Invalid,
    /// The spool could not be written: nothing was kept; try again.
    SpoolUnavailable,
}

#[derive(Clone)]
pub(super) struct RunRef {
    pub(super) trigger_id: String,
    pub(super) token: u64,
}

struct Run {
    token: u64,
    desired: Desired,
    epoch: u64,
    installed: bool,
    cancel: CancelToken,
    finished: Arc<AtomicBool>,
    last_health: Option<String>,
}

struct Delivery {
    next_at: Instant,
    delay: Duration,
}

struct Ended {
    generation: i64,
    config_hash: String,
    code: String,
}

struct State {
    send: Option<Send_>,
    connection_id: Option<String>,
    reconciled_epoch: Option<u64>,
    lease_until: Option<Instant>,
    last_reconcile: Option<(u64, u64, String)>,
    runs: HashMap<String, Run>,
    seen: HashMap<String, (i64, String, String)>,
    ended: HashMap<String, Ended>,
    stopped_at: HashMap<String, i64>,
    delivery: HashMap<u64, Delivery>,
    /// What was refused while the spool was full, per source, until a gap can say so.
    overflow: HashMap<(String, String, i64), (u64, i64, i64)>,
}

pub struct TriggersRuntime {
    pub binding: Binding,
    spool: Spool,
    options: Options,
    root: PathBuf,
    log: Log,
    state: Mutex<State>,
    next_token: AtomicU64,
    closed: AtomicBool,
}

/// What the app shows of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Summary {
    pub observers: Vec<(String, bool)>,
    pub pending: usize,
    pub connected: bool,
}

impl TriggersRuntime {
    /// Opens the runtime for the space `token` names, with its spool in `state_dir/triggers`. `None` for a token of
    /// another form, or a spool folder that is not safe: such a computer runs no triggers, and says why in the log.
    pub fn open(token: &str, state_dir: &Path, root: &Path, log: Log, options: Options) -> Option<Arc<TriggersRuntime>> {
        let Some(binding) = binding_of_token(token) else {
            log.push("Triggers are off: this computer's token is not one a trigger can be bound to.");
            return None;
        };
        let spool = match Spool::open(&state_dir.join("triggers"), options.spool) {
            Ok((spool, recovery)) => {
                if recovery.torn + recovery.corrupt > 0 {
                    log.push(format!("Triggers: the spool had {} damaged lines; they were skipped.", recovery.torn + recovery.corrupt));
                }
                spool
            }
            Err(code) => {
                log.push(format!("Triggers are off: the spool is not usable ({code})."));
                return None;
            }
        };
        Some(Arc::new(TriggersRuntime {
            binding,
            spool,
            options,
            root: root.to_path_buf(),
            log,
            state: Mutex::new(State {
                send: None,
                connection_id: None,
                reconciled_epoch: None,
                lease_until: None,
                last_reconcile: None,
                runs: HashMap::new(),
                seen: HashMap::new(),
                ended: HashMap::new(),
                stopped_at: HashMap::new(),
                delivery: HashMap::new(),
                overflow: HashMap::new(),
            }),
            next_token: AtomicU64::new(1),
            closed: AtomicBool::new(false),
        }))
    }

    pub fn summary(&self) -> Summary {
        let state = self.state.lock().unwrap();
        Summary {
            observers: state.runs.iter().map(|(id, run)| (id.clone(), run.installed)).collect(),
            pending: self.spool.count(),
            connected: state.send.is_some(),
        }
    }

    pub fn spool(&self) -> &Spool {
        &self.spool
    }

    // ---- the connection ----

    /// A connection opened: `hello` goes first. Observers that kept running through a disconnect go on, and what they
    /// spooled is sent once the space reconciles on this connection.
    pub fn attach(self: &Arc<Self>, send: Send_) {
        let mut state = self.state.lock().unwrap();
        let connection_id = uuid::Uuid::new_v4().to_string();
        state.connection_id = Some(connection_id.clone());
        state.send = Some(send);
        state.reconciled_epoch = None;
        for delivery in state.delivery.values_mut() {
            delivery.next_at = Instant::now();
            delivery.delay = self.options.resend_after;
        }
        let hello = frame(
            "hello",
            json!({ "runtimeId": self.binding.runtime_id, "connectionId": connection_id, "lastEpoch": self.spool.epoch(), "pending": self.spool.count() }),
        );
        Self::push(&state, &hello);
    }

    pub fn detach(&self) {
        let mut state = self.state.lock().unwrap();
        state.send = None;
        state.connection_id = None;
        state.reconciled_epoch = None;
    }

    fn push(state: &State, frame: &Value) {
        if let Some(send) = &state.send {
            let text = envelope(frame);
            if text.len() <= FRAME_BYTES + ENVELOPE.len() + 1 {
                send(text);
            }
        }
    }

    fn error(state: &State, code: &str) {
        Self::push(state, &frame("error", json!({ "code": code })));
    }

    /// A message from the space that begins with the envelope.
    pub fn receive(self: &Arc<Self>, raw: &str) {
        let Some(inner) = open_envelope(raw) else { return };
        let message = parse_from_space(inner);
        let mut state = self.state.lock().unwrap();
        if state.connection_id.is_none() {
            return;
        }
        match message {
            Err(code) => Self::error(&state, code),
            Ok(FromSpace::Reconcile(reconcile)) => self.reconcile(&mut state, reconcile),
            Ok(FromSpace::Ack(ack)) => self.ack(&mut state, ack),
        }
    }

    fn reconcile(self: &Arc<Self>, state: &mut State, message: Reconcile) {
        if message.space != self.binding.space || message.runtime_id != self.binding.runtime_id {
            return Self::error(state, "binding_mismatch");
        }
        if state.connection_id.as_deref() != Some(message.connection_id.as_str()) {
            return Self::error(state, "wrong_connection");
        }
        let current = self.spool.epoch();
        if current.is_some_and(|c| message.server_epoch < c) {
            return Self::error(state, "stale_epoch");
        }
        let digest = sha_of(&message);
        if current == Some(message.server_epoch)
            && let Some((epoch, revision, held)) = &state.last_reconcile
            && *epoch == message.server_epoch
        {
            if message.desired_revision < *revision {
                return Self::error(state, "stale_reconcile");
            }
            if message.desired_revision == *revision && *held != digest {
                return Self::error(state, "divergent_reconcile");
            }
        }
        if current != Some(message.server_epoch) {
            // the old epoch goes quiet first: nothing of it is sent or sent again
            state.reconciled_epoch = None;
            self.stop_all(state, "epoch_replaced");
            let committed = if current.is_none() { self.spool.set_epoch(message.server_epoch) } else { self.spool.replace_epoch(message.server_epoch) };
            if committed.is_err() {
                return Self::error(state, "spool_unavailable");
            }
            let live: std::collections::HashSet<u64> = self.spool.entries().iter().map(|e| e.seq).collect();
            state.delivery.retain(|seq, _| live.contains(seq));
            state.last_reconcile = None;
        }
        state.last_reconcile = Some((message.server_epoch, message.desired_revision, digest));
        state.lease_until = Some(Instant::now() + Duration::from_millis(message.lease_ms));
        state.reconciled_epoch = Some(message.server_epoch);

        let wanted: std::collections::HashSet<&str> = message.sources.iter().map(|s| s.trigger_id.as_str()).collect();
        let gone: Vec<String> = state.runs.keys().filter(|id| !wanted.contains(id.as_str())).cloned().collect();
        for id in gone {
            self.stop_run(state, &id, "not_desired");
        }
        let results: Vec<Value> = message.sources.iter().map(|desired| json!({ "triggerId": desired.trigger_id, "sourceId": desired.source_id, "generation": desired.generation, "state": self.want(state, desired, message.server_epoch) })).collect();
        // the answer in as many parts as one frame needs
        let head = json!({ "serverEpoch": message.server_epoch, "desiredRevision": message.desired_revision, "leaseMs": message.lease_ms });
        let mut chunks: Vec<Vec<Value>> = vec![vec![]];
        let mut size = 300usize;
        for result in results {
            let bytes = result.to_string().len() + 1;
            if !chunks.last().unwrap().is_empty() && size + bytes > FRAME_BYTES {
                chunks.push(vec![]);
                size = 300;
            }
            chunks.last_mut().unwrap().push(result);
            size += bytes;
        }
        let parts = chunks.len();
        for (index, sources) in chunks.into_iter().enumerate() {
            let mut part = head.clone();
            part["part"] = json!(index + 1);
            part["parts"] = json!(parts);
            part["sources"] = json!(sources);
            Self::push(state, &frame("reconciled", part));
        }
        self.flush(state);
    }

    /// Makes one trigger's observer match what the space wants; the answer is the source's state.
    fn want(self: &Arc<Self>, state: &mut State, desired: &Desired, epoch: u64) -> &'static str {
        let id = desired.trigger_id.clone();
        let refuse = |this: &Self, state: &mut State, code: &str| -> &'static str {
            this.health_for(state, desired, epoch, "error", code);
            "invalid"
        };
        if let Some(ended) = state.ended.get(&id)
            && ended.generation == desired.generation
            && ended.config_hash == desired.config_hash
        {
            let code = ended.code.clone();
            self.health_for(state, desired, epoch, "error", &code);
            return "ended";
        }
        if let Some((generation, source_id, config_hash)) = state.seen.get(&id).cloned() {
            if desired.generation < generation {
                return "stale";
            }
            if desired.generation == generation && (desired.source_id != source_id || desired.config_hash != config_hash) {
                self.stop_run(state, &id, "invalid");
                return refuse(self, state, "generation_mismatch");
            }
        }
        if source_config_hash(&desired.source) != desired.config_hash {
            self.stop_run(state, &id, "invalid");
            return refuse(self, state, "config_hash_mismatch");
        }
        let kind = desired.source.get("kind").and_then(Value::as_str).unwrap_or("");
        let expected = grant_scope_hash(&GrantScope {
            space: &self.binding.space,
            runtime_id: &self.binding.runtime_id,
            trigger_id: &desired.trigger_id,
            source_id: &desired.source_id,
            config_hash: &desired.config_hash,
            grant_ref: &desired.grant_ref,
        });
        if !matches!(kind, "poll" | "stream" | "process") || expected != desired.scope_hash {
            // consent is for exactly this source on this computer: anything else starts nothing
            self.stop_run(state, &id, "revoked");
            return refuse(self, state, "auth_denied");
        }
        state.seen.insert(id.clone(), (desired.generation, desired.source_id.clone(), desired.config_hash.clone()));
        let same = state.runs.get(&id).is_some_and(|run| {
            run.desired.source_id == desired.source_id && run.desired.generation == desired.generation && run.desired.config_hash == desired.config_hash
        });
        if same {
            let run = state.runs.get_mut(&id).unwrap();
            if run.desired.grant_ref == desired.grant_ref && run.desired.scope_hash == desired.scope_hash {
                let installed = run.installed;
                run.epoch = epoch;
                return if installed { "running" } else { "starting" };
            }
            // the grant changed within the generation: the observer is stopped and the new grant checked before anything starts
            self.stop_run(state, &id, "consent_changed");
        } else if state.runs.contains_key(&id) {
            self.stop_run(state, &id, "reconfigured");
        }
        let after = state.runs.remove(&id).map(|run| run.finished);
        let token = self.next_token.fetch_add(1, Ordering::SeqCst);
        let finished = Arc::new(AtomicBool::new(false));
        let cancel = CancelToken::new();
        let wait_for = after.clone();
        state.runs.insert(
            id.clone(),
            Run { token, desired: desired.clone(), epoch, installed: false, cancel: cancel.clone(), finished: finished.clone(), last_health: None },
        );
        let runtime = self.clone();
        let reference = RunRef { trigger_id: id, token };
        let desired = desired.clone();
        std::thread::spawn(move || {
            if let Some(previous) = wait_for {
                let began = Instant::now();
                while !previous.load(Ordering::SeqCst) && began.elapsed() < runtime.options.stop_timeout {
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
            super::observers::run(runtime.clone(), reference, desired, cancel);
            finished.store(true, Ordering::SeqCst);
        });
        "starting"
    }

    fn stop_run(&self, state: &mut State, id: &str, reason: &str) {
        let Some(run) = state.runs.get(id) else { return };
        run.cancel.cancel();
        let (desired, epoch, installed) = (run.desired.clone(), run.epoch, run.installed);
        // fenced at once: the run leaves the table, so nothing it says is heard
        let finished = run.finished.clone();
        state.runs.remove(id);
        state.stopped_at.insert(id.to_string(), now_ms() as i64);
        // keep the finished flag reachable for the observer that follows
        let placeholder = Run { token: 0, desired: desired.clone(), epoch, installed: false, cancel: CancelToken::new(), finished, last_health: None };
        state.runs.insert(id.to_string(), placeholder);
        let adapter = if installed { "returned" } else { "not_started" };
        if state.reconciled_epoch == Some(epoch) {
            Self::push(
                state,
                &frame(
                    "stopped",
                    json!({ "serverEpoch": epoch, "triggerId": desired.trigger_id, "sourceId": desired.source_id, "generation": desired.generation, "reason": reason, "adapter": adapter }),
                ),
            );
        }
    }

    fn stop_all(&self, state: &mut State, reason: &str) {
        let ids: Vec<String> = state.runs.keys().cloned().collect();
        for id in ids {
            self.stop_run(state, &id, reason);
        }
    }

    fn health_for(&self, state: &State, desired: &Desired, epoch: u64, status: &str, code: &str) {
        if state.reconciled_epoch == Some(epoch) {
            Self::push(
                state,
                &frame(
                    "health",
                    json!({ "serverEpoch": epoch, "triggerId": desired.trigger_id, "sourceId": desired.source_id, "generation": desired.generation, "status": status, "code": code }),
                ),
            );
        }
    }

    fn ack(&self, state: &mut State, ack: Ack) {
        if state.connection_id.as_deref() != Some(ack.connection_id.as_str()) {
            return Self::error(state, "wrong_connection");
        }
        if self.spool.epoch() != Some(ack.server_epoch) || state.reconciled_epoch != Some(ack.server_epoch) {
            return;
        }
        let mut settled = Vec::new();
        for result in &ack.results {
            let Some(entry) = self.spool.entry(result.sequence).filter(|e| e.event_id == result.event_id) else { continue };
            match result.result.as_str() {
                "accepted" | "duplicate" | "rejected" => settled.push(entry.seq),
                _ => {
                    let at_least = self.options.resend_after;
                    let wait = Duration::from_millis(result.retry_after_ms.unwrap_or(0)).max(at_least);
                    state.delivery.insert(entry.seq, Delivery { next_at: Instant::now() + wait, delay: at_least });
                }
            }
        }
        if self.spool.remove(&settled).is_ok() {
            for seq in settled {
                state.delivery.remove(&seq);
            }
        }
    }

    /// Sends what is due: entries of the current epoch in sequence order, at most a batch at a time.
    fn flush(&self, state: &mut State) {
        let Some(epoch) = state.reconciled_epoch else { return };
        if state.send.is_none() || self.spool.epoch() != Some(epoch) {
            return;
        }
        let now = Instant::now();
        let mut sent = 0;
        for entry in self.spool.entries() {
            if entry.epoch != epoch || sent >= 32 {
                continue;
            }
            let delivery = state.delivery.entry(entry.seq).or_insert(Delivery { next_at: now, delay: self.options.resend_after });
            if delivery.next_at > now {
                continue;
            }
            let text = envelope(&entry.frame());
            if text.len() > FRAME_BYTES + ENVELOPE.len() + 1 {
                // spooled under a larger bound than this one: given up unsent, counted by a gap
                continue;
            }
            if let Some(send) = &state.send {
                send(text);
            }
            delivery.next_at = now + delivery.delay;
            delivery.delay = (delivery.delay * 2).min(self.options.max_resend);
            sent += 1;
        }
    }

    /// Once in a while: the lease, resends, what has outlived its time, what is due to leave the file.
    pub fn tick(self: &Arc<Self>) {
        let mut state = self.state.lock().unwrap();
        if state.lease_until.is_some_and(|until| Instant::now() >= until) {
            state.lease_until = None;
            self.log.push("Triggers: the lease ended, so every observer was stopped.");
            self.stop_all(&mut state, "lease_expired");
        }
        // a run that has finished and is only a fence can go once nothing waits for it
        state.runs.retain(|_, run| !(run.token == 0 && run.finished.load(Ordering::SeqCst)));
        if let Some(epoch) = self.spool.epoch() {
            let _ = self.spool.expire(epoch);
            if state.reconciled_epoch == Some(epoch) {
                self.record_overflow(&mut state, epoch);
            }
        }
        let live: std::collections::HashSet<u64> = self.spool.entries().iter().map(|e| e.seq).collect();
        state.delivery.retain(|seq, _| live.contains(seq));
        self.flush(&mut state);
        self.spool.scrub_if_due();
    }

    /// Stops every observer and lets go of the connection: the app is quitting or this Outpost is paused for good.
    pub fn close(self: &Arc<Self>) {
        self.closed.store(true, Ordering::SeqCst);
        let mut state = self.state.lock().unwrap();
        self.stop_all(&mut state, "shutdown");
        state.send = None;
        state.connection_id = None;
    }

    fn record_overflow(&self, state: &mut State, epoch: u64) {
        let pending: Vec<_> = state.overflow.drain().collect();
        for ((trigger_id, source_id, generation), (count, from, to)) in pending {
            let gap = Entry {
                seq: 0,
                event_id: event_id(&source_id, None),
                epoch,
                trigger_id: trigger_id.clone(),
                source_id: source_id.clone(),
                generation,
                created_ms: now_ms(),
                body: Body::Gap { reasons: [("overflow".to_string(), count)].into(), from, to },
            };
            if self.spool.put(gap).is_err() {
                state.overflow.insert((trigger_id, source_id, generation), (count, from, to));
            }
        }
    }

    // ---- what observers call ----

    fn current<'a>(&self, state: &'a mut State, run: &RunRef) -> Option<&'a mut Run> {
        state.runs.get_mut(&run.trigger_id).filter(|r| r.token == run.token && !r.cancel.is_cancelled())
    }

    pub(super) fn is_current(&self, run: &RunRef) -> bool {
        let mut state = self.state.lock().unwrap();
        self.current(&mut state, run).is_some()
    }

    /// An observer's coverage: before it is installed, the spool durably says what was not watched. Returns false when
    /// it could not be written or the observer has been fenced.
    pub(super) fn install(&self, run: &RunRef) -> bool {
        let mut state = self.state.lock().unwrap();
        let Some(epoch) = self.spool.epoch() else { return false };
        let (desired, token) = match self.current(&mut state, run) {
            Some(r) => (r.desired.clone(), r.token),
            None => return false,
        };
        let now = now_ms() as i64;
        let (reason, from) = match state.stopped_at.get(&run.trigger_id) {
            Some(at) => ("interrupted", *at),
            None => ("coverage_unknown", now),
        };
        let gap = Entry {
            seq: 0,
            event_id: event_id(&desired.source_id, None),
            epoch,
            trigger_id: desired.trigger_id.clone(),
            source_id: desired.source_id.clone(),
            generation: desired.generation,
            created_ms: now_ms(),
            body: Body::Gap { reasons: [(reason.to_string(), 1)].into(), from, to: now },
        };
        if self.spool.put(gap).is_err() {
            self.health_for(&state, &desired, epoch, "error", "spool_unavailable");
            return false;
        }
        if let Some(r) = state.runs.get_mut(&run.trigger_id).filter(|r| r.token == token) {
            r.installed = true;
            r.epoch = r.epoch.max(epoch);
        }
        if state.reconciled_epoch == Some(epoch) {
            Self::push(
                &state,
                &frame(
                    "installed",
                    json!({ "serverEpoch": epoch, "triggerId": desired.trigger_id, "sourceId": desired.source_id, "generation": desired.generation, "configHash": desired.config_hash }),
                ),
            );
        }
        self.health_for(&state, &desired, epoch, "ok", "listening");
        self.flush(&mut state);
        true
    }

    /// An observer says how it is, once per change.
    pub(super) fn report_health(&self, run: &RunRef, status: &str, code: &str) {
        let mut state = self.state.lock().unwrap();
        let Some(epoch) = self.spool.epoch() else { return };
        let Some(r) = self.current(&mut state, run) else { return };
        let key = format!("{status}/{code}");
        if r.last_health.as_deref() == Some(key.as_str()) {
            return;
        }
        r.last_health = Some(key);
        let desired = r.desired.clone();
        self.health_for(&state, &desired, epoch, status, code);
    }

    /// An observer's source has ended for good: nothing restarts it, and this generation does not run again.
    pub(super) fn end(&self, run: &RunRef, code: &str) {
        let mut state = self.state.lock().unwrap();
        let Some(r) = self.current(&mut state, run) else { return };
        let desired = r.desired.clone();
        state
            .ended
            .insert(desired.trigger_id.clone(), Ended { generation: desired.generation, config_hash: desired.config_hash.clone(), code: code.to_string() });
        if let Some(epoch) = self.spool.epoch() {
            self.health_for(&state, &desired, epoch, "error", code);
        }
        self.stop_run(&mut state, &run.trigger_id, "ended");
    }

    pub(super) fn emit(&self, run: &RunRef, key: Option<&str>, occurred_at: i64, data: Value, checkpoint: Value) -> EmitResult {
        let mut state = self.state.lock().unwrap();
        let Some(epoch) = self.spool.epoch() else { return EmitResult::NotStarted };
        let Some(r) = self.current(&mut state, run) else { return EmitResult::Stopped };
        if !r.installed {
            return EmitResult::NotStarted;
        }
        let desired = r.desired.clone();
        if !valid_data(&data) {
            return EmitResult::Invalid;
        }
        if data.to_string().len() > DATA_BYTES {
            return EmitResult::TooLarge;
        }
        let entry = Entry {
            seq: 0,
            event_id: event_id(&desired.source_id, key),
            epoch,
            trigger_id: desired.trigger_id.clone(),
            source_id: desired.source_id.clone(),
            generation: desired.generation,
            created_ms: now_ms(),
            body: Body::Observation { revision: desired.revision, occurred_at, data, checkpoint, coalesced: Value::Null },
        };
        if envelope(&entry.frame()).len() > FRAME_BYTES + ENVELOPE.len() + 1 {
            return EmitResult::TooLarge;
        }
        match self.spool.put(entry) {
            Ok(seq) => {
                state.delivery.insert(seq, Delivery { next_at: Instant::now(), delay: self.options.resend_after });
                self.flush(&mut state);
                EmitResult::Ok
            }
            Err(SpoolError::Full) => {
                let slot =
                    state.overflow.entry((desired.trigger_id.clone(), desired.source_id.clone(), desired.generation)).or_insert((0, occurred_at, occurred_at));
                slot.0 += 1;
                slot.2 = occurred_at;
                self.health_for(&state, &desired, epoch, "degraded", "backpressure");
                EmitResult::Backpressure
            }
            Err(SpoolError::TooLarge) => EmitResult::TooLarge,
            Err(SpoolError::Unavailable) => {
                self.health_for(&state, &desired, epoch, "error", "spool_unavailable");
                EmitResult::SpoolUnavailable
            }
        }
    }

    pub(super) fn options(&self) -> &Options {
        &self.options
    }

    pub(super) fn root(&self) -> &Path {
        &self.root
    }
}

fn sha_of(message: &Reconcile) -> String {
    let content = json!(
        message
            .sources
            .iter()
            .map(|s| json!({ "t": s.trigger_id, "s": s.source_id, "g": s.generation, "h": s.config_hash, "r": s.grant_ref, "p": s.scope_hash }))
            .collect::<Vec<_>>()
    );
    crate::tools::files::sha256_hex(canonical(&content).as_bytes())
}

/// Data that is plain JSON the runtime will carry: an object, at most 8 levels deep and 16,384 values.
pub fn valid_data(data: &Value) -> bool {
    fn count(value: &Value, depth: usize, budget: &mut usize) -> bool {
        if depth > 8 || *budget == 0 {
            return false;
        }
        *budget -= 1;
        match value {
            Value::Array(items) => items.iter().all(|v| count(v, depth + 1, budget)),
            Value::Object(map) => map.values().all(|v| count(v, depth + 1, budget)),
            _ => true,
        }
    }
    data.is_object() && count(data, 0, &mut 16_384)
}

/// Runs `command` in the shell with a small environment, in a process group of its own, up to `deadline`. Returns its
/// stdout (up to `max_stdout` bytes), whether stdout or stderr passed their bounds, whether it timed out and its status.
pub(super) fn run_bounded(
    command: &str,
    cwd: &Path,
    deadline: Duration,
    max_stdout: usize,
    max_stderr: usize,
    cancel: &CancelToken,
    grace: Duration,
) -> Result<Bounded, String> {
    let home = shellenv::home_dir();
    let source = shellenv::process_env();
    let mut env = std::collections::BTreeMap::new();
    for key in ["HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"] {
        if let Some(value) = source.get(key) {
            env.insert(key.to_string(), value.clone());
        }
    }
    env.insert("PATH".into(), shellenv::augment_path(source.get("PATH").map(String::as_str), &home));
    let mut child = Command::new(shellenv::command_shell())
        .arg("-c")
        .arg(command)
        .current_dir(cwd)
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn()
        .map_err(|e| e.to_string())?;
    let pgid = child.id() as i32;
    let overflow = Arc::new(AtomicBool::new(false));
    let read = |stream: Option<Box<dyn Read + Send>>, limit: usize, keep: bool| {
        let overflow = overflow.clone();
        std::thread::spawn(move || {
            let mut out = Vec::new();
            let mut total = 0usize;
            let Some(mut stream) = stream else { return out };
            let mut buffer = [0u8; 8192];
            while let Ok(n) = stream.read(&mut buffer) {
                if n == 0 {
                    break;
                }
                total += n;
                if total > limit {
                    overflow.store(true, Ordering::SeqCst);
                    continue;
                }
                if keep {
                    out.extend_from_slice(&buffer[..n]);
                }
            }
            out
        })
    };
    let out = read(child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>), max_stdout, true);
    let err = read(child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>), max_stderr, false);
    let started = Instant::now();
    let mut timed_out = false;
    let mut term: Option<Instant> = None;
    let status = loop {
        if let Ok(Some(status)) = child.try_wait() {
            break status;
        }
        if (started.elapsed() >= deadline || overflow.load(Ordering::SeqCst) || cancel.is_cancelled()) && term.is_none() {
            timed_out = started.elapsed() >= deadline;
            kill_group(pgid, libc::SIGTERM);
            term = Some(Instant::now());
        }
        if term.is_some_and(|at| at.elapsed() >= grace) {
            kill_group(pgid, libc::SIGKILL);
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    // whatever the command left running in its group goes with it
    kill_group(pgid, libc::SIGKILL);
    let stdout = out.join().unwrap_or_default();
    let _ = err.join();
    Ok(Bounded { stdout, overflow: overflow.load(Ordering::SeqCst), timed_out, success: status.success() && status.signal().is_none() })
}

pub(super) struct Bounded {
    pub stdout: Vec<u8>,
    pub overflow: bool,
    pub timed_out: bool,
    pub success: bool,
}
