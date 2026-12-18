//! The psychoscript embedding: stateless execution and persistent REPL sessions.
//!
//! Stateless execution runs one program through `Runtime::execute_async` with the declared
//! tools and globals as async host functions that round-trip over the bridge to the client.
//!
//! Persistent REPL sessions keep one durable `Session` whose top-level program is the
//! accumulation of every turn (see `transform`). Each turn rebuilds that program and replays
//! the earlier turns inside it; host tool calls made by replayed turns are answered from a
//! memo recorded when they first ran, so replay never repeats a side effect on the client.
//! Because the live state is the session's own heap, `Session::save` snapshots it directly,
//! and `Runtime::restore_session` validates snapshot bytes on the way back in.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use psychoscript::{
    ClockProvider, Data, Failure, HostFunction, HostResult, HostString, HostValue, Limits,
    Namespace, Outcome, ProgramOptions, Resolved, Run, Runtime, SeededRandom, Session,
    SnapshotError, SystemClock,
};
use serde::Serialize;
use serde_json::{json, Map, Value as Json};
use tokio::sync::{mpsc, oneshot};

use crate::config::ResolvedLimits;
use crate::transform::{transform_turn, COMPLETION_VAR};

/// The git revision of psychoscript this build embeds (see Cargo.toml).
pub const PSYCHOSCRIPT_REV: &str = "48cdcf4";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDecl {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub js_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

impl ToolDecl {
    pub fn js_name(&self) -> &str {
        self.js_name.as_deref().unwrap_or(&self.name)
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalDecl {
    pub name: String,
    #[serde(default)]
    pub spread: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum OutputItem {
    #[serde(rename_all = "camelCase")]
    Text { text: String },
    #[serde(rename_all = "camelCase")]
    Console { text: String },
    #[serde(rename_all = "camelCase")]
    Image { data: String, mime_type: String },
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreWrites {
    pub set: Map<String, Json>,
    pub delete: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagOut {
    pub kind: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<(u32, u32)>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecStats {
    pub duration_ms: u64,
    pub heap_bytes: Option<u64>,
}

/// One execution's result, in the wire shape shared by `execute` and `session_eval`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<Json>,
    pub output: Vec<OutputItem>,
    pub logs: Vec<String>,
    pub warnings: Vec<DiagOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<DiagOut>,
    pub stats: ExecStats,
    pub store_writes: StoreWrites,
    /// The limits the run actually executed under (after clamping).
    pub limits: ResolvedLimits,
}

impl ExecResult {
    fn from_outcome(
        outcome: &Outcome,
        state: &RunState,
        limits: ResolvedLimits,
        started: Instant,
    ) -> Self {
        let mut output = state.outputs.lock().unwrap().clone();
        let mut logs: Vec<String> = output
            .iter()
            .filter_map(|item| match item {
                OutputItem::Console { text } => Some(text.clone()),
                _ => None,
            })
            .collect();
        logs.extend(outcome.log_lines());
        let warnings = outcome
            .warnings
            .iter()
            .map(|d| DiagOut {
                kind: d.kind.name().to_string(),
                message: d.message_lossy(),
                location: d.location,
            })
            .collect();
        let (ok, value, error) = match &outcome.result {
            Ok(data) => (true, Some(data.to_json()), None),
            Err(diag) => {
                let message = diag.message_lossy();
                if is_exit_sentinel(&message) {
                    (true, Some(Json::Null), None)
                } else {
                    (
                        false,
                        None,
                        Some(DiagOut {
                            kind: diag.kind.name().to_string(),
                            message,
                            location: diag.location,
                        }),
                    )
                }
            }
        };
        if output.is_empty() {
            // Without the prelude's console shadow, console lines surface only as logs.
            output = Vec::new();
        }
        ExecResult {
            ok,
            value,
            output,
            logs,
            warnings,
            error,
            stats: ExecStats {
                duration_ms: started.elapsed().as_millis() as u64,
                heap_bytes: state.heap_bytes(),
            },
            store_writes: state.store_writes(),
            limits,
        }
    }
}

fn is_exit_sentinel(message: &str) -> bool {
    message.starts_with("__pimExit") || message.contains("__pimExit:")
}

/// Mutable per-build run state shared by the internal host functions.
#[derive(Default)]
pub struct RunState {
    pub outputs: Mutex<Vec<OutputItem>>,
    pub store: Mutex<HashMap<String, HostValue>>,
    store_set: Mutex<Map<String, Json>>,
    store_delete: Mutex<Vec<String>>,
    run_slot: Mutex<Option<Run>>,
    segment: AtomicU64,
}

impl RunState {
    pub fn new(store_init: &Map<String, Json>) -> Self {
        let store = store_init
            .iter()
            .map(|(k, v)| (k.clone(), HostValue::from_json(v)))
            .collect();
        Self {
            store: Mutex::new(store),
            ..Default::default()
        }
    }

    pub fn heap_bytes(&self) -> Option<u64> {
        self.run_slot
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|r| r.heap_bytes())
    }

    pub fn store_writes(&self) -> StoreWrites {
        StoreWrites {
            set: self.store_set.lock().unwrap().clone(),
            delete: self.store_delete.lock().unwrap().clone(),
        }
    }

    /// Clears the per-turn output and store-write records at a turn boundary, leaving the
    /// store itself intact for later turns.
    fn turn_boundary(&self) {
        self.segment.fetch_add(1, Ordering::SeqCst);
        self.outputs.lock().unwrap().clear();
        self.store_set.lock().unwrap().clear();
        self.store_delete.lock().unwrap().clear();
    }
}

#[derive(Clone)]
pub struct MemoEntry {
    target: String,
    name: String,
    args: String,
    reply: Result<Json, ToolError>,
}

/// Replay memo shared between the retained session history and one build's bridge.
#[derive(Default)]
pub struct Memo {
    entries: Vec<MemoEntry>,
    index: usize,
    live: bool,
}

impl Memo {
    pub fn new(entries: Vec<MemoEntry>) -> Self {
        Self {
            entries,
            index: 0,
            live: false,
        }
    }
}

/// The JSON round-trip to the connected client: host calls go out as `tool_call` frames,
/// replies come back as `tool_result` / `tool_error` frames correlated by tool call id.
/// A host tool failure as the client reports it: the error the script's `catch` sees,
/// with the error's name and any extra own properties (for example a structured tool's
/// `structuredOutput`) preserved across the round trip.
#[derive(Clone, Debug, serde::Deserialize)]
pub struct ToolError {
    pub message: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub properties: Option<Map<String, Json>>,
}

/// In-flight host calls awaiting a client reply, keyed by tool call id.
pub type PendingMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Json, ToolError>>>>>;

/// Quiescence tracking for one execution's live host calls.
///
/// Psychoscript spawns every host call queued at a VM stop before it polls any of them, and it
/// polls its host tasks only once the VM itself can make no more progress without their replies:
/// every live call polled pending in the current epoch therefore means the VM is stalled — it has
/// consumed every reply received so far and its next step needs a reply that has not arrived.
/// `issued` counts the live calls registered, `settled` the replies the VM has consumed. A new
/// registration or a consumed reply starts a new epoch, so a stale poll can never report idle.
#[derive(Default)]
struct IdleTracker {
    epoch: u64,
    emitted_epoch: u64,
    issued: u64,
    settled: u64,
    live: HashMap<u64, u64>,
}

impl IdleTracker {
    fn created(&mut self) -> u64 {
        self.issued += 1;
        let id = self.issued;
        self.epoch += 1;
        self.live.insert(id, 0);
        id
    }

    /// Records that call `id` polled pending; returns `(epoch, issued, settled)` when that makes
    /// every live call polled pending in this epoch and idle was not yet reported for it.
    fn polled_pending(&mut self, id: u64) -> Option<(u64, u64, u64)> {
        if let Some(seen) = self.live.get_mut(&id) {
            *seen = self.epoch;
        }
        if !self.live.is_empty()
            && self.emitted_epoch != self.epoch
            && self.live.values().all(|seen| *seen == self.epoch)
        {
            self.emitted_epoch = self.epoch;
            Some((self.epoch, self.issued, self.settled))
        } else {
            None
        }
    }

    /// The idle frame could not be queued; let a later poll report this epoch again.
    fn emission_failed(&mut self, epoch: u64) {
        if self.emitted_epoch == epoch {
            self.emitted_epoch = epoch.saturating_sub(1);
        }
    }

    fn finished(&mut self, id: u64, replied: bool) {
        self.live.remove(&id);
        self.epoch += 1;
        if replied {
            self.settled += 1;
        }
    }
}

/// Whether one planned host call is answered from the replay memo or goes live (with the tracker
/// id it was registered under when the call was spawned, before any host future is polled).
enum CallPlan {
    Hit(Result<Json, ToolError>),
    Live(u64),
}

/// A live host call that reports VM quiescence to the tracker on every poll.
struct TrackedLive {
    inner: Pin<Box<dyn Future<Output = Result<Json, ToolError>> + Send>>,
    bridge: HostBridge,
    id: u64,
    replied: Arc<AtomicBool>,
}

impl Future for TrackedLive {
    type Output = Result<Json, ToolError>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        match self.inner.as_mut().poll(cx) {
            Poll::Pending => {
                let emission = self.bridge.idle.lock().unwrap().polled_pending(self.id);
                if let Some((epoch, issued, settled)) = emission {
                    let frame = json!({
                        "type": "idle",
                        "requestId": self.bridge.request_id,
                        "issued": issued,
                        "settled": settled,
                    })
                    .to_string();
                    if self.bridge.out.try_send(frame).is_err() {
                        self.bridge.idle.lock().unwrap().emission_failed(epoch);
                    }
                }
                Poll::Pending
            }
            Poll::Ready(reply) => {
                let replied = self.replied.load(Ordering::SeqCst);
                self.bridge.idle.lock().unwrap().finished(self.id, replied);
                Poll::Ready(reply)
            }
        }
    }
}

#[derive(Clone)]
pub struct HostBridge {
    out: mpsc::Sender<String>,
    request_id: String,
    pending: PendingMap,
    counter: Arc<AtomicU64>,
    cancelled: Arc<AtomicBool>,
    memo: Option<Arc<Mutex<Memo>>>,
    idle: Arc<Mutex<IdleTracker>>,
}

impl HostBridge {
    pub fn new(out: mpsc::Sender<String>, request_id: String, pending: PendingMap) -> Self {
        Self {
            out,
            request_id,
            pending,
            counter: Arc::new(AtomicU64::new(0)),
            cancelled: Arc::new(AtomicBool::new(false)),
            memo: None,
            idle: Arc::new(Mutex::new(IdleTracker::default())),
        }
    }

    pub fn with_memo(mut self, memo: Arc<Mutex<Memo>>) -> Self {
        self.memo = Some(memo);
        self
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    pub fn memo(&self) -> Option<Arc<Mutex<Memo>>> {
        self.memo.clone()
    }

    async fn call_live(
        &self,
        target: &str,
        name: &str,
        args: Json,
        replied: Arc<AtomicBool>,
    ) -> Result<Json, ToolError> {
        if self.cancelled.load(Ordering::SeqCst) {
            return Err(ToolError {
                message: "execution cancelled".into(),
                name: None,
                properties: None,
            });
        }
        let id = format!("c{}", self.counter.fetch_add(1, Ordering::SeqCst) + 1);
        let (tx, mut rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id.clone(), tx);
        let frame = json!({
            "type": "tool_call",
            "requestId": self.request_id,
            "toolCallId": id,
            "target": target,
            "name": name,
            "args": args,
        })
        .to_string();
        if self.out.send(frame).await.is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err(ToolError {
                message: "connection to the host client closed".into(),
                name: None,
                properties: None,
            });
        }
        loop {
            match tokio::time::timeout(std::time::Duration::from_millis(100), &mut rx).await {
                Ok(Ok(reply)) => {
                    replied.store(true, Ordering::SeqCst);
                    return reply;
                }
                Ok(Err(_)) => {
                    return Err(ToolError {
                        message: "host call dropped".into(),
                        name: None,
                        properties: None,
                    })
                }
                Err(_) => {
                    if self.cancelled.load(Ordering::SeqCst) {
                        self.pending.lock().unwrap().remove(&id);
                        return Err(ToolError {
                            message: "execution cancelled".into(),
                            name: None,
                            properties: None,
                        });
                    }
                }
            }
        }
    }

    /// Decides, synchronously at spawn time, whether this call answers from the replay memo or
    /// goes live. A live call is registered with the idle tracker here — psychoscript spawns
    /// every queued call before polling any of them, so registration must not wait for a poll.
    fn plan_call(&self, target: &str, name: &str, args: &Json) -> CallPlan {
        if let Some(memo) = &self.memo {
            let args_key = args.to_string();
            let mut guard = memo.lock().unwrap();
            if !guard.live {
                let hit = guard.entries.get(guard.index).and_then(|entry| {
                    if entry.target == target && entry.name == name && entry.args == args_key {
                        Some(entry.reply.clone())
                    } else {
                        None
                    }
                });
                if let Some(reply) = hit {
                    guard.index += 1;
                    return CallPlan::Hit(reply);
                }
                // Replay diverged from the recorded history: drop the stale
                // tail and go live from here on.
                let at = guard.index;
                guard.entries.truncate(at);
                guard.live = true;
            }
        }
        CallPlan::Live(self.idle.lock().unwrap().created())
    }

    /// Runs one live call under the idle tracker and records its reply in the replay memo.
    async fn call_tracked(
        self,
        id: u64,
        target: &'static str,
        name: String,
        args: Json,
        args_key: String,
    ) -> Result<Json, ToolError> {
        let replied = Arc::new(AtomicBool::new(false));
        let inner_bridge = self.clone();
        let inner_name = name.clone();
        let inner_replied = replied.clone();
        let tracked = TrackedLive {
            inner: Box::pin(async move {
                inner_bridge
                    .call_live(target, &inner_name, args, inner_replied)
                    .await
            }),
            bridge: self.clone(),
            id,
            replied,
        };
        let reply = tracked.await;
        if let Some(memo) = &self.memo {
            let mut guard = memo.lock().unwrap();
            guard.entries.push(MemoEntry {
                target: target.to_string(),
                name: name.to_string(),
                args: args_key,
                reply: reply.clone(),
            });
            guard.index += 1;
        }
        reply
    }
}

/// The clock a deterministically-started run reads: `started_at` plus real elapsed time
/// since the anchor instant, so replayed turns observe the same elapsed time.
struct OffsetClock {
    anchor_ms: f64,
    anchor: Instant,
}

impl ClockProvider for OffsetClock {
    fn now_ms(&self) -> Result<f64, String> {
        Ok(self.anchor_ms + self.anchor.elapsed().as_secs_f64() * 1000.0)
    }
    fn utc_offset_ms(&self, utc_ms: f64) -> (f64, String) {
        SystemClock.utc_offset_ms(utc_ms)
    }
}

/// JS prepended to a program when the request asks for the codemode prelude: the
/// `text` / `image` / `exit` / `store` / `load` helpers and a console that reports to the
/// host, mirroring what pi-codemode's QuickJS prelude gives Pim scripts. The engine's own
/// wrapper builds on `globalThis.image`, so the prelude also provides a `globalThis`.
pub const PRELUDE: &str = r#"
var globalThis = __pim_global_obj;
function __pim_fmt(v) {
  if (typeof v === "string") return v;
  if (v === undefined) return "undefined";
  try { const s = JSON.stringify(v); if (s !== undefined) return s; } catch (e) { /* fall through */ }
  return String(v);
}
var __pim_saved_console = console;
var console = {
  log: function (...a) { __pim_console_line(a.map(__pim_fmt).join(" ")); },
  info: function (...a) { __pim_console_line(a.map(__pim_fmt).join(" ")); },
  debug: function (...a) { __pim_console_line(a.map(__pim_fmt).join(" ")); },
  warn: function (...a) { __pim_console_line(a.map(__pim_fmt).join(" ")); },
  error: function (...a) { __pim_console_line(a.map(__pim_fmt).join(" ")); },
  table: function (v) { __pim_console_line(__pim_fmt(v)); },
  dir: function (v) { __pim_console_line(__pim_fmt(v)); },
  time: function (...a) { if (__pim_saved_console.time) __pim_saved_console.time(...a); },
  timeLog: function (...a) { if (__pim_saved_console.timeLog) __pim_saved_console.timeLog(...a); },
  timeEnd: function (...a) { if (__pim_saved_console.timeEnd) __pim_saved_console.timeEnd(...a); },
  group: function () {}, groupEnd: function () {}, count: function () {}, countReset: function () {},
  assert: function (cond, ...a) { if (!cond) __pim_console_line("Assertion failed" + (a.length ? ": " + a.map(__pim_fmt).join(" ") : "")); },
  trace: function (...a) { __pim_console_line(a.map(__pim_fmt).join(" ")); },
};
function text(v) { __pim_text(v === undefined ? "" : __pim_fmt(v)); }
function image(v) { __pim_image(v); }
function load(k) { return __pim_store_get(String(k)); }
function store(k, v) { __pim_store_set(String(k), v); }
function exit() { const e = new Error("exit"); e.name = "__pimExit"; throw e; }
globalThis.image = image;
globalThis.text = text;
globalThis.console = console;
globalThis.__pim_emit_image = typeof __pim_emit_image === "function" ? __pim_emit_image : undefined;
globalThis.__pim_resolve_outpost = typeof __pim_resolve_outpost === "function" ? __pim_resolve_outpost : undefined;
globalThis.__pim_outpost_call = typeof __pim_outpost_call === "function" ? __pim_outpost_call : undefined;
"#;

/// What one stateless execution (or one session build) declares beyond the internal globals.
#[derive(Clone, Debug, Default)]
pub struct Decls {
    pub tools: Vec<ToolDecl>,
    pub globals: Vec<GlobalDecl>,
    pub typescript: bool,
    pub prelude: bool,
    pub store: Option<Map<String, Json>>,
    pub started_at: Option<f64>,
    pub seed: Option<u64>,
}

fn args_to_json(args: &[HostValue], spread: bool) -> Json {
    let null_or = |v: &HostValue| v.to_json().unwrap_or(Json::Null);
    if spread {
        Json::Array(args.iter().map(null_or).collect())
    } else {
        match args.len() {
            0 => Json::Null,
            1 => null_or(&args[0]),
            _ => Json::Array(args.iter().map(null_or).collect()),
        }
    }
}

fn tool_host_function(
    bridge: HostBridge,
    target: &'static str,
    name: String,
    spread: bool,
) -> HostFunction {
    HostFunction::new_async(move |args: Vec<HostValue>, _call| {
        let bridge = bridge.clone();
        let name = name.clone();
        let args_json = args_to_json(&args, spread);
        // Planned synchronously at spawn: a live call registers with the idle tracker before
        // psychoscript polls any host future of this batch.
        let plan = bridge.plan_call(target, &name, &args_json);
        let args_key = args_json.to_string();
        let reply: Pin<Box<dyn Future<Output = Result<Json, ToolError>> + Send>> = match plan {
            CallPlan::Hit(reply) => Box::pin(async move { reply }),
            CallPlan::Live(id) => Box::pin(async move {
                bridge
                    .call_tracked(id, target, name, args_json, args_key)
                    .await
            }),
        };
        async move {
            match reply.await {
                Ok(value) => Ok(HostValue::from_json(&value)),
                Err(failure) => {
                    let mut error = match &failure.name {
                        Some(name) => {
                            psychoscript::HostError::named(name.clone(), failure.message.clone())
                        }
                        None => psychoscript::HostError::new(failure.message.clone()),
                    };
                    if let Some(properties) = &failure.properties {
                        for (key, value) in properties {
                            error = error.with_field(key.clone(), HostValue::from_json(value));
                        }
                    }
                    Err(psychoscript::HostValue::Error(Box::new(error)))
                }
            }
        }
    })
}

fn string_arg(args: &[HostValue], index: usize) -> String {
    args.get(index)
        .and_then(|v| v.as_str().map(|s| s.to_string()))
        .or_else(|| {
            args.get(index)
                .and_then(|v| v.as_host_string())
                .map(|s| s.to_string_lossy().into_owned())
        })
        .unwrap_or_default()
}

fn internal_globals(
    state: Arc<RunState>,
    on_boundary: Arc<Mutex<Box<dyn FnMut() + Send>>>,
) -> Vec<(String, HostValue)> {
    let text_state = state.clone();
    let text_fn = HostFunction::new(move |args: Vec<HostValue>, _call| {
        text_state.outputs.lock().unwrap().push(OutputItem::Text {
            text: string_arg(&args, 0),
        });
        HostValue::Undefined
    });
    let console_state = state.clone();
    let console_fn = HostFunction::new(move |args: Vec<HostValue>, _call| {
        console_state
            .outputs
            .lock()
            .unwrap()
            .push(OutputItem::Console {
                text: string_arg(&args, 0),
            });
        HostValue::Undefined
    });
    let image_state = state.clone();
    let image_fn = HostFunction::new(move |args: Vec<HostValue>, _call| -> HostResult {
        let item = image_item(args.first());
        match item {
            Some(item) => {
                image_state.outputs.lock().unwrap().push(item);
                Ok(HostValue::Undefined)
            }
            None => Err(psychoscript::HostValue::Error(Box::new(
                psychoscript::HostError::new(
                    "image() expects a data URL or an image block { type: \"image\", data, mimeType }.",
                ),
            ))),
        }
    });
    let store_get_state = state.clone();
    let store_get = HostFunction::new(move |args: Vec<HostValue>, _call| {
        let key = string_arg(&args, 0);
        store_get_state
            .store
            .lock()
            .unwrap()
            .get(&key)
            .cloned()
            .unwrap_or(HostValue::Undefined)
    });
    let store_set_state = state.clone();
    let store_set = HostFunction::new(move |args: Vec<HostValue>, _call| {
        let key = string_arg(&args, 0);
        let value = args.get(1).cloned().unwrap_or(HostValue::Undefined);
        match &value {
            HostValue::Undefined => {
                store_set_state.store.lock().unwrap().remove(&key);
                let mut delete = store_set_state.store_delete.lock().unwrap();
                if !delete.contains(&key) {
                    delete.push(key.clone());
                }
                store_set_state.store_set.lock().unwrap().remove(&key);
            }
            other => {
                store_set_state
                    .store
                    .lock()
                    .unwrap()
                    .insert(key.clone(), other.clone());
                if let Some(json) = other.to_json() {
                    store_set_state
                        .store_set
                        .lock()
                        .unwrap()
                        .insert(key.clone(), json);
                }
                let mut delete = store_set_state.store_delete.lock().unwrap();
                delete.retain(|k| k != &key);
            }
        }
        HostValue::Undefined
    });
    let boundary_state = state.clone();
    let boundary_fn = HostFunction::new(move |_args: Vec<HostValue>, _call| {
        boundary_state.turn_boundary();
        on_boundary.lock().unwrap()();
        HostValue::Undefined
    });
    vec![
        ("__pim_text".into(), HostValue::from(text_fn)),
        ("__pim_console_line".into(), HostValue::from(console_fn)),
        ("__pim_image".into(), HostValue::from(image_fn)),
        ("__pim_store_get".into(), HostValue::from(store_get)),
        ("__pim_store_set".into(), HostValue::from(store_set)),
        ("__pim_turn_boundary".into(), HostValue::from(boundary_fn)),
        ("__pim_global_obj".into(), HostValue::Object(Vec::new())),
    ]
}

fn image_item(arg: Option<&HostValue>) -> Option<OutputItem> {
    match arg? {
        HostValue::String(s) => parse_data_url(&s.to_string_lossy()),
        HostValue::Object(fields) => {
            let get = |key: &str| {
                fields
                    .iter()
                    .find(|(k, _)| k.to_string_lossy() == key)
                    .map(|(_, v)| v.clone())
            };
            let data = match get("data")? {
                HostValue::String(s) => s.to_string_lossy().into_owned(),
                _ => return None,
            };
            let mime_type = match get("mimeType") {
                Some(HostValue::String(s)) => s.to_string_lossy().into_owned(),
                _ => "application/octet-stream".into(),
            };
            Some(OutputItem::Image { data, mime_type })
        }
        _ => None,
    }
}

fn parse_data_url(text: &str) -> Option<OutputItem> {
    let rest = text.strip_prefix("data:")?;
    let (mime, data) = rest.split_once(';')?;
    let data = data.strip_prefix("base64,")?;
    Some(OutputItem::Image {
        data: data.to_string(),
        mime_type: mime.to_string(),
    })
}

/// Builds the runtime for one execution, wiring the bridge, the internal prelude globals,
/// the declared tools namespace and globals, limits, and any deterministic clock/seed.
#[allow(clippy::too_many_arguments)]
pub fn build_runtime(
    limits: &Limits,
    decls: &Decls,
    bridge: HostBridge,
    state: Arc<RunState>,
    on_boundary: Arc<Mutex<Box<dyn FnMut() + Send>>>,
    clock_anchor: Option<(f64, Instant)>,
) -> Runtime {
    let tools = decls.tools.clone();
    let globals = decls.globals.clone();
    let internal: Vec<(String, HostValue)> = internal_globals(state.clone(), on_boundary);
    let state_slot = state.clone();
    let bridge_for_tools = bridge.clone();
    let mut runtime =
        Runtime::make()
            .limits(*limits)
            .measure_heap(true)
            .globals(move |run: &Run| {
                *state_slot.run_slot.lock().unwrap() = Some(run.clone());
                let mut out: Vec<(String, HostValue)> = Vec::new();
                // Declared globals first; the tools namespace and internals follow.
                for decl in &globals {
                    let f = tool_host_function(
                        bridge_for_tools.clone(),
                        "global",
                        decl.name.clone(),
                        decl.spread,
                    );
                    out.push((decl.name.clone(), HostValue::from(f)));
                }
                if !tools.is_empty() {
                    let js_names: Vec<String> =
                        tools.iter().map(|t| t.js_name().to_string()).collect();
                    let by_js_name: HashMap<String, ToolDecl> = tools
                        .iter()
                        .map(|t| (t.js_name().to_string(), t.clone()))
                        .collect();
                    let resolve_names = js_names.clone();
                    let resolve_bridge = bridge_for_tools.clone();
                    let namespace = Namespace::new(
                        move |_path: &[HostString]| {
                            Ok(resolve_names
                                .iter()
                                .map(|n| HostString::from(n.as_str()))
                                .collect())
                        },
                        move |path: &[HostString]| {
                            let wanted = path
                                .first()
                                .map(|s| s.to_string_lossy().into_owned())
                                .unwrap_or_default();
                            match by_js_name.get(&wanted) {
                                Some(decl) => Resolved::Function(tool_host_function(
                                    resolve_bridge.clone(),
                                    "tool",
                                    decl.js_name().to_string(),
                                    false,
                                )),
                                None => Resolved::Missing(Failure::missing(format!(
                                    "tools.{wanted} does not exist."
                                ))),
                            }
                        },
                    );
                    out.push(("tools".into(), HostValue::from(namespace)));
                }
                for (name, value) in &internal {
                    out.push((name.clone(), value.clone()));
                }
                out
            });
    if let Some((anchor_ms, anchor)) = clock_anchor {
        runtime = runtime.clock(OffsetClock { anchor_ms, anchor });
    } else if let Some(started_at) = decls.started_at {
        runtime = runtime.clock(OffsetClock {
            anchor_ms: started_at,
            anchor: Instant::now(),
        });
    }
    if let Some(seed) = decls.seed {
        runtime = runtime.random(SeededRandom::new(seed));
    }
    runtime
}

fn program_options(decls: &Decls) -> ProgramOptions {
    let mut opts = ProgramOptions::new().typescript(decls.typescript);
    if decls.prelude {
        let all: Vec<Json> = decls
            .tools
            .iter()
            .map(|t| {
                let mut obj = Map::new();
                obj.insert("name".into(), json!(t.name));
                if let Some(desc) = &t.description {
                    obj.insert("description".into(), json!(desc));
                }
                Json::Object(obj)
            })
            .collect();
        opts = opts.bindings([("ALL_TOOLS", Data::from(Json::Array(all)))]);
    }
    opts
}

/// Runs one stateless program to completion on the calling (async) task.
pub async fn execute_stateless(
    bridge: HostBridge,
    code: &str,
    decls: Decls,
    limits: ResolvedLimits,
    ps_limits: Limits,
) -> ExecResult {
    let started = Instant::now();
    let store_init = decls.store.clone().unwrap_or_default();
    let state = Arc::new(RunState::new(&store_init));
    let on_boundary: Arc<Mutex<Box<dyn FnMut() + Send>>> = Arc::new(Mutex::new(Box::new(|| {})));
    let runtime = build_runtime(&ps_limits, &decls, bridge, state.clone(), on_boundary, None);
    let owned_code;
    let code = if decls.prelude {
        owned_code = format!("{PRELUDE}\n{code}");
        owned_code.as_str()
    } else {
        code
    };
    let opts = program_options(&decls);
    match runtime.execute_async(code, &opts).await {
        Ok(outcome) => ExecResult::from_outcome(&outcome, &state, limits, started),
        Err(_) => ExecResult {
            ok: false,
            value: None,
            output: state.outputs.lock().unwrap().clone(),
            logs: Vec::new(),
            warnings: Vec::new(),
            error: Some(DiagOut {
                kind: "aborted".into(),
                message: "execution interrupted".into(),
                location: None,
            }),
            stats: ExecStats {
                duration_ms: started.elapsed().as_millis() as u64,
                heap_bytes: state.heap_bytes(),
            },
            store_writes: state.store_writes(),
            limits,
        },
    }
}

/// Builds the accumulating program for a REPL session from its raw turns: a `var` header
/// declaring every top-level name ever declared, the prelude when enabled, one wrapped
/// segment per turn, and the exports object the session calls back through.
pub fn build_combined_source(turns: &[String], decls: &Decls) -> String {
    let mut names: Vec<String> = Vec::new();
    let mut segments: Vec<String> = Vec::with_capacity(turns.len());
    for raw in turns {
        let transformed = transform_turn(raw, decls.typescript);
        for name in transformed.names {
            if name != COMPLETION_VAR && !names.contains(&name) {
                names.push(name);
            }
        }
        segments.push(format!(
            "{COMPLETION_VAR} = await (async () => {{\nlet __pim_completion_cell;\n{}\nreturn __pim_completion_cell;\n}})();\n__pim_turn_boundary();\n",
            transformed.source
        ));
    }
    let mut header = format!("var {COMPLETION_VAR}");
    for name in &names {
        header.push_str(&format!(", {name}"));
    }
    header.push_str(";\n");
    let mut source = header;
    if decls.prelude {
        source.push_str(PRELUDE);
        source.push('\n');
    }
    for segment in &segments {
        source.push_str(segment);
    }
    source.push_str("return { __pim_result: () => __pim_completion };\n");
    source
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// A persistent REPL session: the accumulating turns, the recorded host-call memo, and the
/// live durable `Session` built from them. Owned behind a mutex by the server; sessions are
/// only ever touched from blocking threads because `Session` drives synchronously.
pub struct ReplSession {
    pub session_id: String,
    turns: Vec<String>,
    memo: Vec<MemoEntry>,
    live: Option<Session>,
    last_state: Option<Arc<RunState>>,
    created_ms: u64,
    pub last_used_ms: u64,
    pub created_instant: Instant,
    anchor_ms: f64,
}

impl ReplSession {
    pub fn new(session_id: String, decls: &Decls) -> Self {
        let anchor_ms = decls.started_at.unwrap_or_else(|| now_ms() as f64);
        Self {
            session_id,
            turns: Vec::new(),
            memo: Vec::new(),
            live: None,
            last_state: None,
            created_ms: now_ms(),
            last_used_ms: now_ms(),
            created_instant: Instant::now(),
            anchor_ms,
        }
    }

    pub fn turns(&self) -> usize {
        self.turns.len()
    }

    pub fn raw_turns(&self) -> &[String] {
        &self.turns
    }

    pub fn is_live(&self) -> bool {
        self.live.is_some()
    }

    pub fn created_ms(&self) -> u64 {
        self.created_ms
    }

    pub fn heap_bytes(&self) -> Option<u64> {
        self.last_state.as_ref().and_then(|s| s.heap_bytes())
    }

    pub fn drop_live(&mut self) {
        self.live = None;
    }

    /// Rebuilds the live session from the accumulated turns and returns the snapshot bytes.
    /// The rebuilt session replaces any previous live one; a failed build leaves no live
    /// session and reports the diagnostic instead of keeping a half-built state.
    fn rebuild(
        &mut self,
        bridge: HostBridge,
        decls: &Decls,
        limits: ResolvedLimits,
        ps_limits: Limits,
    ) -> Result<ExecResult, DiagOut> {
        let started = Instant::now();
        let store_init = decls.store.clone().unwrap_or_default();
        let state = Arc::new(RunState::new(&store_init));
        let memo = Arc::new(Mutex::new(Memo::new(self.memo.clone())));
        let memo_for_bridge = memo.clone();
        let bridge = bridge.with_memo(memo_for_bridge);
        let last_segment = self.turns.len().saturating_sub(1) as u64;
        let on_boundary: Arc<Mutex<Box<dyn FnMut() + Send>>> = {
            let memo = memo.clone();
            let boundary_state = state.clone();
            let callback: Box<dyn FnMut() + Send> = Box::new(move || {
                // `turn_boundary` has just advanced the segment counter: when it reaches
                // the final segment, that segment's host calls go live instead of replaying.
                if boundary_state.segment.load(Ordering::SeqCst) >= last_segment {
                    memo.lock().unwrap().live = true;
                }
            });
            Arc::new(Mutex::new(callback))
        };
        let runtime = build_runtime(
            &ps_limits,
            decls,
            bridge,
            state.clone(),
            on_boundary,
            Some((self.anchor_ms, self.created_instant)),
        );
        let source = build_combined_source(&self.turns, decls);
        let opts = program_options(decls);
        let (mut session, start_outcome) = runtime.session(source.as_str(), &opts);
        if let Err(diag) = &start_outcome.result {
            let diag = DiagOut {
                kind: diag.kind.name().to_string(),
                message: diag.message_lossy(),
                location: diag.location,
            };
            self.live = None;
            self.last_state = Some(state);
            return Err(diag);
        }
        let result_outcome = session.call("__pim_result", &[]);
        let mut result = match &result_outcome.result {
            Ok(_) => ExecResult::from_outcome(&result_outcome, &state, limits, started),
            Err(diag) => {
                let message = diag.message_lossy();
                if is_exit_sentinel(&message) {
                    let mut r = ExecResult::from_outcome(&result_outcome, &state, limits, started);
                    r.ok = true;
                    r.value = Some(Json::Null);
                    r.error = None;
                    r
                } else {
                    ExecResult {
                        ok: false,
                        value: None,
                        output: state.outputs.lock().unwrap().clone(),
                        logs: result_outcome.log_lines(),
                        warnings: Vec::new(),
                        error: Some(DiagOut {
                            kind: diag.kind.name().to_string(),
                            message,
                            location: diag.location,
                        }),
                        stats: ExecStats {
                            duration_ms: started.elapsed().as_millis() as u64,
                            heap_bytes: state.heap_bytes(),
                        },
                        store_writes: state.store_writes(),
                        limits,
                    }
                }
            }
        };
        // Start-outcome logs cover every replayed turn; the captured per-turn outputs and the
        // result call's own logs are the current turn's. Prefer the captured console lines.
        if result.logs.is_empty() {
            result.logs = start_outcome.log_lines();
        }
        if result.ok {
            self.memo = memo.lock().unwrap().entries.clone();
            self.live = Some(session);
            self.last_state = Some(state);
            self.last_used_ms = now_ms();
            Ok(result)
        } else {
            let diag = result.error.clone().unwrap_or(DiagOut {
                kind: "ExecutionFailure".into(),
                message: "session build failed".into(),
                location: None,
            });
            self.live = None;
            self.last_state = Some(state);
            Err(diag)
        }
    }

    /// Evaluates one REPL turn. On failure the tentative turn is rolled back, so the
    /// session stays at its last good turn and the next eval starts from there.
    pub fn eval_turn(
        &mut self,
        bridge: HostBridge,
        code: &str,
        decls: &Decls,
        limits: ResolvedLimits,
        ps_limits: Limits,
    ) -> Result<ExecResult, DiagOut> {
        self.turns.push(code.to_string());
        match self.rebuild(bridge, decls, limits, ps_limits) {
            Ok(result) => Ok(result),
            Err(diag) => {
                self.turns.pop();
                Err(diag)
            }
        }
    }

    /// Replays the retained turns without adding one (used after a snapshot restore).
    pub fn rebuild_live(
        &mut self,
        bridge: HostBridge,
        decls: &Decls,
        limits: ResolvedLimits,
        ps_limits: Limits,
    ) -> Result<ExecResult, DiagOut> {
        if self.turns.is_empty() {
            return Err(DiagOut {
                kind: "ExecutionFailure".into(),
                message: "session has no turns to rebuild from".into(),
                location: None,
            });
        }
        self.rebuild(bridge, decls, limits, ps_limits)
    }

    pub fn seed_turns(&mut self, turns: Vec<String>) {
        self.turns = turns;
    }

    /// Serializes the live session, returning the snapshot bytes and the build hash recorded
    /// in its header.
    pub fn save(&self) -> Result<(Vec<u8>, String), String> {
        let session = self.live.as_ref().ok_or_else(|| {
            "session is not live; evaluate a turn or restore it first".to_string()
        })?;
        let snapshot = session
            .save()
            .map_err(|e| format!("session cannot be saved now: {e:?}"))?;
        let build = snapshot
            .0
            .get("header")
            .and_then(|h| h.get("build"))
            .and_then(|b| b.as_str())
            .unwrap_or_default()
            .to_string();
        Ok((psychoscript::to_bytes(&snapshot), build))
    }

    /// Validates snapshot bytes against a runtime built from the same declarations,
    /// returning the typed snapshot error message on any mismatch.
    pub fn validate_snapshot(runtime: &Runtime, bytes: &[u8]) -> Result<(), SnapshotError> {
        let snapshot = psychoscript::from_bytes(bytes)?;
        runtime.restore_session(&snapshot).map(|_| ())
    }
}

#[cfg(test)]
mod idle_tracker_tests {
    use super::IdleTracker;

    #[test]
    fn reports_idle_once_every_live_call_has_polled() {
        let mut tracker = IdleTracker::default();
        let a = tracker.created();
        let b = tracker.created();
        assert_eq!(tracker.polled_pending(a), None);
        let (epoch, issued, settled) = tracker.polled_pending(b).expect("both polled: quiescent");
        assert_eq!((issued, settled), (2, 0));
        // A later poll in the same epoch does not report twice.
        assert_eq!(tracker.polled_pending(a), None);
        assert_eq!(tracker.polled_pending(b), None);
        let _ = epoch;
    }

    #[test]
    fn a_consumed_reply_starts_a_new_epoch() {
        let mut tracker = IdleTracker::default();
        let a = tracker.created();
        let b = tracker.created();
        assert!(tracker.polled_pending(a).is_none());
        assert!(tracker.polled_pending(b).is_some());
        tracker.finished(a, true);
        // b still owes a poll in the new epoch; stale polls from before the reply do not count.
        let (_, issued, settled) = tracker
            .polled_pending(b)
            .expect("consumed one, still waiting on one");
        assert_eq!((issued, settled), (2, 1));
    }

    #[test]
    fn a_new_call_invalidates_polls_from_before_it() {
        let mut tracker = IdleTracker::default();
        let a = tracker.created();
        assert!(tracker.polled_pending(a).is_some());
        tracker.finished(a, true);
        let b = tracker.created();
        let c = tracker.created();
        assert_eq!(tracker.polled_pending(b), None);
        let (_, issued, settled) = tracker.polled_pending(c).expect("whole batch polled");
        assert_eq!((issued, settled), (3, 1));
    }

    #[test]
    fn failed_emission_can_be_reported_again() {
        let mut tracker = IdleTracker::default();
        let a = tracker.created();
        let (epoch, _, _) = tracker.polled_pending(a).expect("quiescent");
        tracker.emission_failed(epoch);
        assert!(tracker.polled_pending(a).is_some());
    }

    #[test]
    fn an_unreplied_finish_does_not_count_as_settled() {
        let mut tracker = IdleTracker::default();
        let a = tracker.created();
        tracker.finished(a, false);
        let b = tracker.created();
        let (_, issued, settled) = tracker.polled_pending(b).expect("quiescent");
        assert_eq!((issued, settled), (2, 0));
    }
}
