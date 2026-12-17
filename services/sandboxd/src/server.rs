//! HTTP + WebSocket surface: `GET /healthz`, `GET /status`, and the multiplexed
//! `/v1/ws` protocol carrying `execute` and the `session_*` operations plus the
//! bidirectional host-tool frames (`tool_call` out, `tool_result`/`tool_error` back in).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value as Json};
use tokio::sync::{mpsc, Mutex, RwLock, Semaphore};

use crate::config::{LimitsRequest, ServerConfig};
use crate::engine::{
    build_runtime, execute_stateless, Decls, GlobalDecl, HostBridge, PendingMap, ReplSession,
    ToolDecl,
};
use crate::transform::COMPLETION_VAR;

struct SessionEntry {
    inner: Mutex<Option<ReplSession>>,
    heap_bytes: AtomicU64,
    last_used_ms: AtomicU64,
    owner_conn: String,
    decls: Decls,
    limits: crate::config::ResolvedLimits,
    created_ms: u64,
}

#[derive(Clone)]
pub struct AppState {
    cfg: ServerConfig,
    build_hash: String,
    started: Instant,
    sessions: Arc<RwLock<HashMap<String, Arc<SessionEntry>>>>,
    active_executions: Arc<AtomicUsize>,
    exec_sem: Arc<Semaphore>,
    conns: Arc<RwLock<HashMap<String, mpsc::Sender<String>>>>,
    conn_counter: Arc<AtomicU64>,
}

impl AppState {
    pub fn new(cfg: ServerConfig) -> Self {
        let build_hash = compute_build_hash();
        let sem = Arc::new(Semaphore::new(cfg.max_concurrent_executions.max(1)));
        Self {
            cfg,
            build_hash,
            started: Instant::now(),
            sessions: Arc::new(RwLock::new(HashMap::new())),
            active_executions: Arc::new(AtomicUsize::new(0)),
            exec_sem: sem,
            conns: Arc::new(RwLock::new(HashMap::new())),
            conn_counter: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn build_hash(&self) -> &str {
        &self.build_hash
    }

    pub fn router(self) -> Router {
        Router::new()
            .route("/healthz", get(healthz))
            .route("/status", get(status))
            .route("/v1/ws", get(ws_handler))
            .with_state(self)
    }

    fn authorized(&self, headers: &HeaderMap) -> bool {
        match &self.cfg.secret {
            None => true,
            Some(secret) => secret_matches(headers, secret),
        }
    }

    fn send_to_conn(&self, conn_id: &str, frame: String) {
        if let Ok(map) = self.conns.try_read() {
            if let Some(tx) = map.get(conn_id) {
                let _ = tx.try_send(frame);
            }
        }
    }
}

fn secret_matches(headers: &HeaderMap, secret: &str) -> bool {
    if let Some(v) = headers.get("x-pim-sandboxd-secret") {
        if v.to_str().ok() == Some(secret) {
            return true;
        }
    }
    if let Some(v) = headers.get(axum::http::header::AUTHORIZATION) {
        if let Ok(s) = v.to_str() {
            if let Some(token) = s.strip_prefix("Bearer ") {
                return token.trim() == secret;
            }
        }
    }
    false
}

/// The psychoscript build hash, read from a probe snapshot's header (the same value
/// `session_save` reports), computed once at startup.
fn compute_build_hash() -> String {
    let probe = std::panic::catch_unwind(|| {
        let rt = psychoscript::Runtime::make();
        let (session, _) = rt.session("return {};", &psychoscript::ProgramOptions::new());
        let snapshot = session.save().ok()?;
        snapshot
            .0
            .get("header")
            .and_then(|h| h.get("build"))
            .and_then(|b| b.as_str())
            .map(|s| s.to_string())
    });
    match probe {
        Ok(Some(build)) if !build.is_empty() => build,
        _ => format!("psychoscript@{}", crate::engine::PSYCHOSCRIPT_REV),
    }
}

async fn healthz() -> Response {
    (StatusCode::OK, "ok").into_response()
}

async fn status(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !state.authorized(&headers) {
        return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    }
    let sessions = state.sessions.read().await;
    let active_sessions = sessions.len();
    let mut total_heap: u64 = 0;
    let mut live_sessions = 0usize;
    for entry in sessions.values() {
        total_heap = total_heap.saturating_add(entry.heap_bytes.load(Ordering::SeqCst));
        if let Ok(guard) = entry.inner.try_lock() {
            if guard.as_ref().is_some_and(|s| s.is_live()) {
                live_sessions += 1;
            }
        }
    }
    axum::Json(json!({
        "activeSessions": active_sessions,
        "liveSessions": live_sessions,
        "activeExecutions": state.active_executions.load(Ordering::SeqCst),
        "totalHeapBytes": total_heap,
        "uptimeSecs": state.started.elapsed().as_secs(),
        "buildHash": state.build_hash,
        "psychoscriptRev": crate::engine::PSYCHOSCRIPT_REV,
        "limits": {
            "maxHeapBytes": state.cfg.max_heap_bytes,
            "sliceMs": state.cfg.slice_ms,
            "timeoutMs": state.cfg.timeout_ms,
            "maxOutputBytes": state.cfg.max_output_bytes,
            "maxSourceBytes": state.cfg.max_source_bytes,
            "maxConcurrentExecutions": state.cfg.max_concurrent_executions,
            "maxSessions": state.cfg.max_sessions,
            "sessionIdleTtlSecs": state.cfg.session_idle_ttl_secs,
        },
    }))
    .into_response()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

async fn ws_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::Query(query): axum::extract::Query<std::collections::HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    // Header auth is preferred; the `secret` query parameter covers clients whose
    // WebSocket implementation cannot send custom headers (for example browsers).
    let query_secret = query.get("secret").or_else(|| query.get("token"));
    let authorized = state.authorized(&headers)
        || match (&state.cfg.secret, query_secret) {
            (Some(expected), Some(given)) => given == expected,
            _ => false,
        };
    if !authorized {
        return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    }
    ws.on_upgrade(move |socket| handle_socket(state, socket))
}

type Bridges = Arc<std::sync::Mutex<HashMap<String, HostBridge>>>;

async fn handle_socket(state: AppState, socket: WebSocket) {
    let conn_id = format!(
        "conn-{}",
        state.conn_counter.fetch_add(1, Ordering::SeqCst) + 1
    );
    let (mut sender, mut receiver) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<String>(256);
    state
        .conns
        .write()
        .await
        .insert(conn_id.clone(), out_tx.clone());
    let writer = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if sender.send(Message::Text(frame.into())).await.is_err() {
                break;
            }
        }
    });
    let pending: PendingMap = Arc::new(std::sync::Mutex::new(HashMap::new()));
    let bridges: Bridges = Arc::new(std::sync::Mutex::new(HashMap::new()));
    let mut handles: Vec<tokio::task::JoinHandle<()>> = Vec::new();
    while let Some(Ok(message)) = receiver.next().await {
        let text = match message {
            Message::Text(t) => t.to_string(),
            Message::Ping(_) | Message::Pong(_) => continue,
            Message::Close(_) => break,
            _ => continue,
        };
        let frame: Json = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(_) => continue,
        };
        match frame.get("type").and_then(|t| t.as_str()) {
            Some("tool_result") => {
                let tool_call_id = frame
                    .get("toolCallId")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                let value = frame.get("value").cloned().unwrap_or(Json::Null);
                if let Some(tx) = pending.lock().unwrap().remove(&tool_call_id) {
                    let _ = tx.send(Ok(value));
                }
            }
            Some("tool_error") => {
                let tool_call_id = frame
                    .get("toolCallId")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                let failure = crate::engine::ToolError {
                    message: frame
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("host tool failed")
                        .to_string(),
                    name: frame
                        .get("name")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    properties: frame.get("properties").and_then(|v| v.as_object()).cloned(),
                };
                if let Some(tx) = pending.lock().unwrap().remove(&tool_call_id) {
                    let _ = tx.send(Err(failure));
                }
            }
            Some("cancel") => {
                let request_id = frame
                    .get("requestId")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default();
                if let Some(bridge) = bridges.lock().unwrap().get(request_id) {
                    bridge.cancel();
                }
            }
            Some("request") => {
                let _id = frame
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                let state2 = state.clone();
                let out2 = out_tx.clone();
                let pending2 = pending.clone();
                let bridges2 = bridges.clone();
                let conn2 = conn_id.clone();
                handles.push(tokio::spawn(async move {
                    let response = handle_request(
                        state2.clone(),
                        conn2,
                        frame,
                        out2.clone(),
                        pending2,
                        bridges2.clone(),
                    )
                    .await;
                    bridges2.lock().unwrap().remove(&response_id(&response));
                    let _ = out2.send(response).await;
                }));
            }
            _ => {}
        }
    }
    for handle in handles {
        handle.abort();
    }
    writer.abort();
    state.conns.write().await.remove(&conn_id);
}

fn response_id(frame: &str) -> String {
    serde_json::from_str::<Json>(frame)
        .ok()
        .and_then(|v| v.get("id").and_then(|i| i.as_str()).map(|s| s.to_string()))
        .unwrap_or_default()
}

fn ok_response(id: &str, result: Json) -> String {
    json!({ "type": "response", "id": id, "ok": true, "result": result }).to_string()
}

fn err_response(id: &str, kind: &str, message: &str, code: Option<&str>) -> String {
    let mut error = json!({ "kind": kind, "message": message });
    if let Some(code) = code {
        error["code"] = json!(code);
    }
    json!({ "type": "response", "id": id, "ok": false, "error": error }).to_string()
}

fn decls_from(frame: &Json, base: Option<Decls>) -> Decls {
    let mut decls = base.unwrap_or_default();
    if let Some(tools) = frame.get("tools").and_then(|v| v.as_array()) {
        decls.tools = tools
            .iter()
            .filter_map(|t| {
                let name = t.get("name")?.as_str()?.to_string();
                Some(ToolDecl {
                    name,
                    js_name: t
                        .get("jsName")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    description: t
                        .get("description")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                })
            })
            .collect();
    }
    if let Some(globals) = frame.get("globals").and_then(|v| v.as_array()) {
        decls.globals = globals
            .iter()
            .filter_map(|g| {
                Some(GlobalDecl {
                    name: g.get("name")?.as_str()?.to_string(),
                    spread: g.get("spread").and_then(|v| v.as_bool()).unwrap_or(false),
                })
            })
            .collect();
    }
    if let Some(v) = frame.get("typescript").and_then(|v| v.as_bool()) {
        decls.typescript = v;
    }
    if let Some(v) = frame.get("prelude").and_then(|v| v.as_bool()) {
        decls.prelude = v;
    }
    if let Some(store) = frame.get("store").and_then(|v| v.as_object()) {
        decls.store = Some(store.clone());
    }
    if let Some(v) = frame.get("startedAt").and_then(|v| v.as_f64()) {
        decls.started_at = Some(v);
    }
    if let Some(v) = frame.get("seed").and_then(|v| v.as_u64()) {
        decls.seed = Some(v);
    }
    decls
}

fn limits_from(state: &AppState, frame: &Json) -> (crate::config::ResolvedLimits, LimitsRequest) {
    let req: LimitsRequest = frame
        .get("limits")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    (state.cfg.resolve_limits(Some(req)), req)
}

async fn handle_request(
    state: AppState,
    conn_id: String,
    frame: Json,
    out: mpsc::Sender<String>,
    pending: PendingMap,
    bridges: Bridges,
) -> String {
    let id = frame
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let op = frame
        .get("op")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let bridge = HostBridge::new(out.clone(), id.clone(), pending);
    bridges.lock().unwrap().insert(id.clone(), bridge.clone());
    let result = dispatch(&state, &conn_id, &frame, &op, bridge).await;
    match result {
        Ok(payload) => ok_response(&id, payload),
        Err((kind, message, code)) => err_response(&id, &kind, &message, code.as_deref()),
    }
}

type DispatchError = (String, String, Option<String>);

fn invalid(message: impl Into<String>) -> DispatchError {
    ("InvalidRequest".into(), message.into(), None)
}

async fn dispatch(
    state: &AppState,
    conn_id: &str,
    frame: &Json,
    op: &str,
    bridge: HostBridge,
) -> Result<Json, DispatchError> {
    match op {
        "execute" => op_execute(state, frame, bridge).await,
        "session_create" => op_session_create(state, conn_id, frame).await,
        "session_eval" => op_session_eval(state, frame, bridge).await,
        "session_save" => op_session_save(state, frame).await,
        "session_restore" => op_session_restore(state, conn_id, frame, bridge).await,
        "session_close" => op_session_close(state, frame).await,
        "session_info" => op_session_info(state, frame).await,
        other => Err(invalid(format!("unknown op {other:?}"))),
    }
}

async fn op_execute(
    state: &AppState,
    frame: &Json,
    bridge: HostBridge,
) -> Result<Json, DispatchError> {
    let code = frame
        .get("code")
        .and_then(|v| v.as_str())
        .ok_or_else(|| invalid("execute requires a string `code`"))?
        .to_string();
    let decls = decls_from(frame, None);
    let (limits, _) = limits_from(state, frame);
    let _permit = state
        .exec_sem
        .acquire()
        .await
        .map_err(|_| invalid("execution semaphore closed"))?;
    state.active_executions.fetch_add(1, Ordering::SeqCst);
    let ps_limits = state.cfg.to_psychoscript_limits(limits);
    let result = execute_stateless(bridge, &code, decls, limits, ps_limits).await;
    state.active_executions.fetch_sub(1, Ordering::SeqCst);
    Ok(serde_json::to_value(result).unwrap_or(Json::Null))
}

fn new_session_id() -> String {
    use std::sync::atomic::AtomicU64 as Counter;
    static COUNTER: Counter = Counter::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    // xorshift mix of time, pid and a process counter: ids only need uniqueness here.
    let mut x = nanos ^ (std::process::id() as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15) ^ n;
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    format!("sess-{x:x}")
}

async fn op_session_create(
    state: &AppState,
    conn_id: &str,
    frame: &Json,
) -> Result<Json, DispatchError> {
    let session_id = frame
        .get("sessionId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(new_session_id);
    let decls = decls_from(frame, None);
    let (limits, _) = limits_from(state, frame);
    let mut sessions = state.sessions.write().await;
    if let Some(existing) = sessions.get(&session_id) {
        existing.last_used_ms.store(now_ms(), Ordering::SeqCst);
        return Ok(json!({
            "sessionId": session_id,
            "created": false,
            "buildHash": state.build_hash,
            "limits": limits,
        }));
    }
    if sessions.len() >= state.cfg.max_sessions.max(1) {
        // Bound live sessions: evict the least recently used idle entry to make room.
        evict_lru_locked(state, &mut sessions).await;
    }
    let session = ReplSession::new(session_id.clone(), &decls);
    let entry = Arc::new(SessionEntry {
        inner: Mutex::new(Some(session)),
        heap_bytes: AtomicU64::new(0),
        last_used_ms: AtomicU64::new(now_ms()),
        owner_conn: conn_id.to_string(),
        decls,
        limits,
        created_ms: now_ms(),
    });
    sessions.insert(session_id.clone(), entry);
    Ok(json!({
        "sessionId": session_id,
        "created": true,
        "buildHash": state.build_hash,
        "limits": limits,
    }))
}

async fn evict_lru_locked(state: &AppState, sessions: &mut HashMap<String, Arc<SessionEntry>>) {
    let mut candidate: Option<(String, u64)> = None;
    for (id, entry) in sessions.iter() {
        if entry.inner.try_lock().is_ok() {
            let last = entry.last_used_ms.load(Ordering::SeqCst);
            if candidate.as_ref().is_none_or(|(_, at)| last < *at) {
                candidate = Some((id.clone(), last));
            }
        }
    }
    if let Some((id, _)) = candidate {
        if let Some(entry) = sessions.remove(&id) {
            evict_entry(state, &entry, &id).await;
        }
    }
}

async fn evict_entry(state: &AppState, entry: &SessionEntry, session_id: &str) {
    let taken = {
        let Ok(mut guard) = entry.inner.try_lock() else {
            return;
        };
        guard.take()
    };
    if let Some(mut session) = taken {
        let frame = session.save().ok().map(|(bytes, build)| {
            json!({
                "type": "session_evicted",
                "sessionId": session_id,
                "snapshotBase64": BASE64.encode(bytes),
                "buildHash": build,
            })
            .to_string()
        });
        session.drop_live();
        if let Some(frame) = frame {
            state.send_to_conn(&entry.owner_conn, frame);
        }
        // Keep the entry (turns + memo retained for a transparent rebuild), just not live.
        let mut guard = entry.inner.lock().await;
        *guard = Some(session);
    }
}

async fn get_entry(
    state: &AppState,
    frame: &Json,
) -> Result<(String, Arc<SessionEntry>), DispatchError> {
    let session_id = frame
        .get("sessionId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| invalid("requires a string `sessionId`"))?
        .to_string();
    let sessions = state.sessions.read().await;
    let entry = sessions.get(&session_id).cloned().ok_or_else(|| {
        (
            "NotFound".to_string(),
            format!("unknown session {session_id}"),
            None,
        )
    })?;
    Ok((session_id, entry))
}

async fn op_session_eval(
    state: &AppState,
    frame: &Json,
    bridge: HostBridge,
) -> Result<Json, DispatchError> {
    let (session_id, entry) = get_entry(state, frame).await?;
    let code = frame
        .get("code")
        .and_then(|v| v.as_str())
        .ok_or_else(|| invalid("session_eval requires a string `code`"))?
        .to_string();
    let mut decls = entry.decls.clone();
    if let Some(v) = frame.get("typescript").and_then(|v| v.as_bool()) {
        decls.typescript = v;
    }
    let (limits, req) = limits_from(state, frame);
    let limits = if frame.get("limits").is_some() {
        limits
    } else {
        let _ = req;
        entry.limits
    };
    let _permit = state
        .exec_sem
        .acquire()
        .await
        .map_err(|_| invalid("execution semaphore closed"))?;
    state.active_executions.fetch_add(1, Ordering::SeqCst);
    let ps_limits = state.cfg.to_psychoscript_limits(limits);
    let mut guard = entry.inner.lock().await;
    let mut session = guard
        .take()
        .ok_or_else(|| ("Conflict".to_string(), "session is busy".to_string(), None))?;
    drop(guard);
    let eval_result = tokio::task::spawn_blocking(move || {
        let result = session.eval_turn(bridge, &code, &decls, limits, ps_limits);
        (session, result)
    })
    .await;
    state.active_executions.fetch_sub(1, Ordering::SeqCst);
    let (session, result) =
        eval_result.map_err(|e| invalid(format!("session eval task failed: {e}")))?;
    let turns = session.turns();
    let live = session.is_live();
    {
        let mut guard = entry.inner.lock().await;
        *guard = Some(session);
    }
    entry.last_used_ms.store(now_ms(), Ordering::SeqCst);
    entry.heap_bytes.store(
        entry
            .inner
            .lock()
            .await
            .as_ref()
            .and_then(|s| s.heap_bytes())
            .unwrap_or(0),
        Ordering::SeqCst,
    );
    match result {
        Ok(exec) => {
            let mut payload = serde_json::to_value(&exec).unwrap_or(Json::Null);
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("sessionId".into(), json!(session_id));
                obj.insert("turns".into(), json!(turns));
                obj.insert("live".into(), json!(live));
                if let Some(heap) = exec.stats.heap_bytes {
                    obj.insert("heapBytes".into(), json!(heap));
                }
            }
            Ok(payload)
        }
        Err(diag) => {
            let mut payload = json!({
                "ok": false,
                "value": null,
                "output": [],
                "logs": [],
                "warnings": [],
                "error": diag,
                "sessionId": session_id,
                "turns": turns,
                "live": false,
                "limits": limits,
            });
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("stats".into(), json!({ "durationMs": 0, "heapBytes": entry.heap_bytes.load(Ordering::SeqCst) }));
            }
            Ok(payload)
        }
    }
}

async fn op_session_save(state: &AppState, frame: &Json) -> Result<Json, DispatchError> {
    let (session_id, entry) = get_entry(state, frame).await?;
    let guard = entry.inner.lock().await;
    let session = guard
        .as_ref()
        .ok_or_else(|| ("Conflict".to_string(), "session is busy".to_string(), None))?;
    match session.save() {
        Ok((bytes, build)) => Ok(json!({
            "sessionId": session_id,
            "snapshotBase64": BASE64.encode(&bytes),
            "buildHash": build,
            "bytes": bytes.len(),
        })),
        Err(message) => Err(("ExecutionFailure".into(), message, None)),
    }
}

async fn op_session_restore(
    state: &AppState,
    conn_id: &str,
    frame: &Json,
    bridge: HostBridge,
) -> Result<Json, DispatchError> {
    let snapshot_b64 = frame
        .get("snapshotBase64")
        .and_then(|v| v.as_str())
        .ok_or_else(|| invalid("session_restore requires `snapshotBase64`"))?;
    let bytes = BASE64.decode(snapshot_b64).map_err(|e| {
        (
            "SnapshotError".to_string(),
            format!("invalid snapshot base64: {e}"),
            Some("snapshot_mismatch".into()),
        )
    })?;
    let requested_id = frame
        .get("sessionId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    // Resolve declarations: request fields win, then the retained entry's, then defaults.
    let retained = match &requested_id {
        Some(id) => state.sessions.read().await.get(id).cloned(),
        None => None,
    };
    let base_decls = retained.as_ref().map(|e| e.decls.clone());
    let decls = decls_from(frame, base_decls);
    let (limits, _) = limits_from(state, frame);
    let limits = match &retained {
        Some(entry) if frame.get("limits").is_none() => entry.limits,
        _ => limits,
    };
    let ps_limits = state.cfg.to_psychoscript_limits(limits);

    // Validate the snapshot against a runtime with the same declarations. A build-hash or
    // hosts mismatch surfaces here as a typed SnapshotError.
    let validate_decls = decls.clone();
    let validate_bridge = bridge.clone();
    let validate_bytes = bytes.clone();
    let validate_limits = ps_limits;
    let validation = tokio::task::spawn_blocking(move || {
        let store_init = validate_decls.store.clone().unwrap_or_default();
        let state = Arc::new(crate::engine::RunState::new(&store_init));
        let on_boundary: Arc<std::sync::Mutex<Box<dyn FnMut() + Send>>> =
            Arc::new(std::sync::Mutex::new(Box::new(|| {})));
        let runtime = build_runtime(
            &validate_limits,
            &validate_decls,
            validate_bridge,
            state,
            on_boundary,
            None,
        );
        ReplSession::validate_snapshot(&runtime, &validate_bytes)
    })
    .await
    .map_err(|e| invalid(format!("snapshot validation task failed: {e}")))?;
    if let Err(e) = validation {
        return Err((
            "SnapshotError".into(),
            e.message,
            Some("snapshot_mismatch".into()),
        ));
    }
    let build_hash = serde_json::from_slice::<Json>(&bytes)
        .ok()
        .and_then(|v| {
            v.get("header")
                .and_then(|h| h.get("build"))
                .and_then(|b| b.as_str())
                .map(|s| s.to_string())
        })
        .unwrap_or_else(|| state.build_hash.clone());

    let request_turns: Option<Vec<String>> =
        frame.get("turns").and_then(|v| v.as_array()).map(|arr| {
            arr.iter()
                .filter_map(|t| t.as_str().map(|s| s.to_string()))
                .collect()
        });
    let session_id = match requested_id {
        Some(id) => id,
        None => new_session_id(),
    };
    let entry = {
        let mut sessions = state.sessions.write().await;
        if let Some(existing) = sessions.get(&session_id).cloned() {
            existing
        } else {
            let entry = Arc::new(SessionEntry {
                inner: Mutex::new(Some(ReplSession::new(session_id.clone(), &decls))),
                heap_bytes: AtomicU64::new(0),
                last_used_ms: AtomicU64::new(now_ms()),
                owner_conn: conn_id.to_string(),
                decls: decls.clone(),
                limits,
                created_ms: now_ms(),
            });
            sessions.insert(session_id.clone(), entry.clone());
            entry
        }
    };
    // Seed the turn history (request turns win over retained ones), then rebuild live.
    let seeded_turns = {
        let guard = entry.inner.lock().await;
        let current = guard
            .as_ref()
            .map(|s| s.raw_turns().to_vec())
            .unwrap_or_default();
        request_turns
            .clone()
            .filter(|t| !t.is_empty())
            .unwrap_or(current)
    };
    if seeded_turns.is_empty() {
        return Err((
            "InvalidRequest".into(),
            "session_restore requires the turn history (`turns`) when this sandbox has no retained copy".into(),
            Some("turns_required".into()),
        ));
    }
    let mut guard = entry.inner.lock().await;
    let mut session = guard
        .take()
        .ok_or_else(|| ("Conflict".to_string(), "session is busy".to_string(), None))?;
    drop(guard);
    session.seed_turns(seeded_turns);
    let rebuild = tokio::task::spawn_blocking(move || {
        let result = session.rebuild_live(bridge, &decls, limits, ps_limits);
        (session, result)
    })
    .await
    .map_err(|e| invalid(format!("session restore task failed: {e}")))?;
    let (session, result) = rebuild;
    let turns = session.turns();
    {
        let mut guard = entry.inner.lock().await;
        *guard = Some(session);
    }
    entry.last_used_ms.store(now_ms(), Ordering::SeqCst);
    match result {
        Ok(_) => Ok(json!({
            "sessionId": session_id,
            "restored": true,
            "turns": turns,
            "buildHash": build_hash,
        })),
        Err(diag) => Err((diag.kind, diag.message, None)),
    }
}

async fn op_session_close(state: &AppState, frame: &Json) -> Result<Json, DispatchError> {
    let (session_id, entry) = get_entry(state, frame).await?;
    {
        let mut guard = entry.inner.lock().await;
        if let Some(session) = guard.as_mut() {
            session.drop_live();
        }
    }
    entry.last_used_ms.store(now_ms(), Ordering::SeqCst);
    Ok(json!({ "sessionId": session_id, "closed": true }))
}

async fn op_session_info(state: &AppState, frame: &Json) -> Result<Json, DispatchError> {
    let (session_id, entry) = get_entry(state, frame).await?;
    let now = now_ms();
    let last_used = entry.last_used_ms.load(Ordering::SeqCst);
    let (turns, live, heap) = match entry.inner.try_lock() {
        Ok(guard) => match guard.as_ref() {
            Some(session) => (
                session.turns(),
                session.is_live(),
                session
                    .heap_bytes()
                    .unwrap_or_else(|| entry.heap_bytes.load(Ordering::SeqCst)),
            ),
            None => (0, false, entry.heap_bytes.load(Ordering::SeqCst)),
        },
        Err(_) => (0, false, entry.heap_bytes.load(Ordering::SeqCst)),
    };
    Ok(json!({
        "sessionId": session_id,
        "heapBytes": heap,
        "turns": turns,
        "live": live,
        "idleMs": now.saturating_sub(last_used),
        "createdMs": entry.created_ms,
        "lastUsedMs": last_used,
        "buildHash": state.build_hash,
        "limits": entry.limits,
    }))
}

/// Background sweep: evicts sessions idle past the configured TTL (keeping their retained
/// turn history for a transparent rebuild, and notifying the owning connection with the
/// snapshot bytes). Run for the life of the server.
pub async fn eviction_loop(state: AppState) {
    let mut tick = tokio::time::interval(std::time::Duration::from_secs(1));
    loop {
        tick.tick().await;
        let ttl_ms = state.cfg.session_idle_ttl_secs.saturating_mul(1000);
        if ttl_ms == 0 {
            continue;
        }
        let now = now_ms();
        let ids: Vec<(String, Arc<SessionEntry>)> = {
            let sessions = state.sessions.read().await;
            sessions
                .iter()
                .map(|(id, e)| (id.clone(), e.clone()))
                .collect()
        };
        for (id, entry) in ids {
            let last = entry.last_used_ms.load(Ordering::SeqCst);
            if now.saturating_sub(last) >= ttl_ms {
                evict_entry(&state, &entry, &id).await;
            }
        }
    }
}

/// Extracts the internal completion variable name for tests and tooling.
pub fn completion_var() -> &'static str {
    COMPLETION_VAR
}
