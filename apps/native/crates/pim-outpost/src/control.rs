//! The control plane: what this Outpost truthfully can do right now, whether the person has paused it, which tasks are running
//! and how to stop only those. It is `services/computer/outpost-control.ts` in Rust.
//!
//! Every capability has one honest state (`supported`, `enabled`, `permission_blocked`, `temporarily_unavailable`, `disabled` or
//! `unsupported`). A local pause or revocation always wins over anything the space has approved, and every change of state moves the
//! session epoch forward, so a follow-up call that was planned against an older state is refused (`ESTALE`) instead of run.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// What the person can switch on or off, and what the space is told about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Capability {
    Files,
    Exec,
    Browser,
    Desktop,
    Coding,
    Triggers,
}

impl Capability {
    pub const ALL: [Capability; 6] = [Capability::Files, Capability::Exec, Capability::Browser, Capability::Desktop, Capability::Coding, Capability::Triggers];

    pub fn name(self) -> &'static str {
        match self {
            Capability::Files => "files",
            Capability::Exec => "exec",
            Capability::Browser => "browser",
            Capability::Desktop => "desktop",
            Capability::Coding => "coding",
            Capability::Triggers => "triggers",
        }
    }

    fn gates(self) -> &'static [Gate] {
        match self {
            Capability::Files => &[Gate::Files],
            Capability::Exec => &[Gate::Exec, Gate::Terminal],
            Capability::Browser => &[Gate::Browser],
            Capability::Desktop => &[Gate::DesktopRead, Gate::DesktopControl, Gate::DesktopStream],
            Capability::Coding => &[Gate::CodingWs],
            Capability::Triggers => &[Gate::Triggers],
        }
    }
}

/// The finer names the space reads in `hello`: one capability can have several (the desktop is read, control and stream).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Gate {
    Files,
    Exec,
    Terminal,
    Browser,
    DesktopRead,
    DesktopControl,
    DesktopStream,
    Apps,
    Triggers,
    CodingWs,
}

impl Gate {
    pub const ALL: [Gate; 10] = [
        Gate::Files,
        Gate::Exec,
        Gate::Terminal,
        Gate::Browser,
        Gate::DesktopRead,
        Gate::DesktopControl,
        Gate::DesktopStream,
        Gate::Apps,
        Gate::Triggers,
        Gate::CodingWs,
    ];

    /// The key in the `capabilities` object the space reads.
    pub fn wire_name(self) -> &'static str {
        match self {
            Gate::Files => "files",
            Gate::Exec => "exec",
            Gate::Terminal => "terminal",
            Gate::Browser => "browser",
            Gate::DesktopRead => "desktop_read",
            Gate::DesktopControl => "desktop_control",
            Gate::DesktopStream => "desktop_stream",
            Gate::Apps => "apps",
            Gate::Triggers => "triggers",
            Gate::CodingWs => "coding_ws",
        }
    }

    /// The capability the person switches that governs it. Apps have none here: this Outpost does not supervise apps.
    pub fn capability(self) -> Option<Capability> {
        match self {
            Gate::Files => Some(Capability::Files),
            Gate::Exec | Gate::Terminal => Some(Capability::Exec),
            Gate::Browser => Some(Capability::Browser),
            Gate::DesktopRead | Gate::DesktopControl | Gate::DesktopStream => Some(Capability::Desktop),
            Gate::CodingWs => Some(Capability::Coding),
            Gate::Triggers => Some(Capability::Triggers),
            Gate::Apps => None,
        }
    }
}

/// Which gate governs a call, or none for the calls that always answer (`ping`).
pub fn gate_for_op(op: &str, args: &Value) -> Option<Gate> {
    if op == "ping" {
        return None;
    }
    if op == "exec" || op == "terminal_read" {
        return Some(Gate::Exec);
    }
    // A coding workspace runs commands as the machine's user, so the coding gate (which needs exec too) governs them all.
    if op.starts_with("coding_ws_") {
        return Some(Gate::CodingWs);
    }
    if op.starts_with("pty_") {
        return Some(Gate::Terminal);
    }
    if op.starts_with("browser_") {
        return Some(Gate::Browser);
    }
    if op.starts_with("app_") {
        return Some(Gate::Apps);
    }
    if matches!(op, "screen_open" | "screen_close" | "screen_clipboard") {
        return Some(Gate::DesktopStream);
    }
    if op == "driver" {
        let tool = args.get("tool").and_then(Value::as_str).unwrap_or("");
        return Some(if matches!(tool, "get_desktop_state" | "list_apps" | "get_window_state") { Gate::DesktopRead } else { Gate::DesktopControl });
    }
    if matches!(op, "displays_list" | "display_control") {
        return Some(Gate::DesktopControl);
    }
    if matches!(op, "stat" | "read" | "write" | "mkdir" | "rm" | "rename" | "readdir" | "find" | "grep" | "watch" | "unwatch" | "unwatch_all")
        || op.starts_with("static_")
        || op.starts_with("skills_")
    {
        return Some(Gate::Files);
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CapabilityStatus {
    /// Implemented here, but what it needs has not been checked yet, so the space is not told it works.
    Supported,
    Enabled,
    PermissionBlocked,
    TemporarilyUnavailable,
    Disabled,
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CapabilityState {
    pub status: CapabilityStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl CapabilityState {
    fn new(status: CapabilityStatus, reason: impl Into<String>) -> CapabilityState {
        CapabilityState { status, reason: Some(reason.into()) }
    }

    fn enabled() -> CapabilityState {
        CapabilityState { status: CapabilityStatus::Enabled, reason: None }
    }

    pub fn is_enabled(&self) -> bool {
        self.status == CapabilityStatus::Enabled
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Availability {
    Online,
    Paused,
    PermissionBlocked,
    Locked,
    Sleeping,
    Offline,
}

impl Availability {
    pub fn as_str(self) -> &'static str {
        match self {
            Availability::Online => "online",
            Availability::Paused => "paused",
            Availability::PermissionBlocked => "permission_blocked",
            Availability::Locked => "locked",
            Availability::Sleeping => "sleeping",
            Availability::Offline => "offline",
        }
    }
}

/// What the system lets this process do. `None` in [`ControlConfig`] means it has not been looked at yet.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Permissions {
    pub screen_recording: bool,
    pub accessibility: bool,
    pub app_management: bool,
    pub chrome_path: Option<PathBuf>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OsKind {
    Macos,
    Linux,
    Other,
}

impl OsKind {
    pub fn current() -> OsKind {
        if cfg!(target_os = "macos") {
            OsKind::Macos
        } else if cfg!(target_os = "linux") {
            OsKind::Linux
        } else {
            OsKind::Other
        }
    }
}

#[derive(Debug, Clone)]
pub struct ControlConfig {
    pub outpost_id: String,
    pub os: OsKind,
    pub headless: bool,
    /// The folders the person chose to share. Files stay `permission_blocked` while there are none.
    pub granted_roots: Vec<PathBuf>,
    pub enabled: BTreeSet<Capability>,
    pub permissions: Option<Permissions>,
    pub desktop_supported: bool,
    pub coding_supported: bool,
    pub triggers_supported: bool,
}

impl Default for ControlConfig {
    fn default() -> Self {
        ControlConfig {
            outpost_id: "local".into(),
            os: OsKind::current(),
            headless: false,
            granted_roots: Vec::new(),
            enabled: Capability::ALL.into_iter().collect(),
            permissions: None,
            desktop_supported: false,
            coding_supported: true,
            triggers_supported: true,
        }
    }
}

/// A flag a running task checks (and its process group is killed by): set once by Stop, a disconnect or a timeout.
#[derive(Clone, Default)]
pub struct CancelToken {
    inner: Arc<CancelInner>,
}

#[derive(Default)]
struct CancelInner {
    flag: AtomicBool,
    reason: Mutex<Option<String>>,
}

impl CancelToken {
    pub fn new() -> CancelToken {
        CancelToken::default()
    }

    /// The first reason wins.
    pub fn cancel(&self, reason: impl Into<String>) {
        if !self.inner.flag.swap(true, Ordering::SeqCst) {
            *lock(&self.inner.reason) = Some(reason.into());
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.inner.flag.load(Ordering::SeqCst)
    }

    pub fn reason(&self) -> Option<String> {
        lock(&self.inner.reason).clone()
    }
}

impl std::fmt::Debug for CancelToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CancelToken").field("cancelled", &self.is_cancelled()).finish()
    }
}

/// What the person sees of a running task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskInfo {
    pub task_id: String,
    pub capability: Capability,
    pub description: String,
    pub agent: Option<String>,
    pub started_at_ms: u64,
}

struct Task {
    info: TaskInfo,
    cancel: CancelToken,
    /// The process group this task started, which Stop signals and nothing else.
    pgid: Option<i32>,
}

/// What Stop did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StopOutcome {
    pub stopped_task_ids: Vec<String>,
    pub epoch: u64,
}

struct State {
    paused: bool,
    screen_locked: bool,
    sleeping: bool,
    logged_out: bool,
    headless: bool,
    granted_roots: Vec<PathBuf>,
    enabled: BTreeSet<Capability>,
    revoked: BTreeSet<Capability>,
    permissions: Option<Permissions>,
    epoch: u64,
    tasks: BTreeMap<String, Task>,
}

type Listener = Box<dyn Fn() + Send + Sync>;

/// The shared control plane. Cheap to clone through `Arc`.
pub struct Control {
    outpost_id: String,
    os: OsKind,
    desktop_supported: bool,
    coding_supported: bool,
    triggers_supported: bool,
    state: Mutex<State>,
    listeners: Mutex<Vec<Listener>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

impl Control {
    pub fn new(config: ControlConfig) -> Arc<Control> {
        Arc::new(Control {
            outpost_id: config.outpost_id,
            os: config.os,
            desktop_supported: config.desktop_supported,
            coding_supported: config.coding_supported,
            triggers_supported: config.triggers_supported,
            state: Mutex::new(State {
                paused: false,
                screen_locked: false,
                sleeping: false,
                logged_out: false,
                headless: config.headless,
                granted_roots: config.granted_roots,
                enabled: config.enabled,
                revoked: BTreeSet::new(),
                permissions: config.permissions,
                epoch: 1,
                tasks: BTreeMap::new(),
            }),
            listeners: Mutex::new(Vec::new()),
        })
    }

    /// Runs `f` after any change of state (never while the state is locked), so a session can advertise it at once.
    pub fn on_change(&self, f: impl Fn() + Send + Sync + 'static) {
        lock(&self.listeners).push(Box::new(f));
    }

    fn changed(&self) {
        for listener in lock(&self.listeners).iter() {
            listener();
        }
    }

    pub fn outpost_id(&self) -> &str {
        &self.outpost_id
    }

    pub fn epoch(&self) -> u64 {
        lock(&self.state).epoch
    }

    pub fn paused(&self) -> bool {
        lock(&self.state).paused
    }

    pub fn headless(&self) -> bool {
        lock(&self.state).headless
    }

    pub fn granted_roots(&self) -> Vec<PathBuf> {
        lock(&self.state).granted_roots.clone()
    }

    pub fn permissions(&self) -> Option<Permissions> {
        lock(&self.state).permissions.clone()
    }

    fn bump(&self, f: impl FnOnce(&mut State) -> bool) -> u64 {
        let (epoch, changed) = {
            let mut s = lock(&self.state);
            let changed = f(&mut s);
            if changed {
                s.epoch += 1;
            }
            (s.epoch, changed)
        };
        if changed {
            self.changed();
        }
        epoch
    }

    /// Pause refuses every new call that needs a capability and advertises it, until resumed. Running tasks finish or are stopped.
    pub fn set_paused(&self, paused: bool) -> u64 {
        self.bump(|s| std::mem::replace(&mut s.paused, paused) != paused)
    }

    pub fn set_screen_locked(&self, locked: bool) -> u64 {
        self.bump(|s| std::mem::replace(&mut s.screen_locked, locked) != locked)
    }

    pub fn set_sleeping(&self, sleeping: bool) -> u64 {
        self.bump(|s| std::mem::replace(&mut s.sleeping, sleeping) != sleeping)
    }

    pub fn set_logged_out(&self, out: bool) -> u64 {
        self.bump(|s| std::mem::replace(&mut s.logged_out, out) != out)
    }

    pub fn set_granted_roots(&self, roots: Vec<PathBuf>) -> u64 {
        self.bump(|s| {
            s.granted_roots = roots;
            true
        })
    }

    pub fn set_enabled(&self, capability: Capability, on: bool) -> u64 {
        self.bump(|s| if on { s.enabled.insert(capability) } else { s.enabled.remove(&capability) })
    }

    /// The person took this permission back here. It wins over anything the space has approved.
    pub fn revoke_locally(&self, capability: Capability) -> u64 {
        self.bump(|s| s.revoked.insert(capability))
    }

    pub fn restore_local_grant(&self, capability: Capability) {
        let changed = lock(&self.state).revoked.remove(&capability);
        if changed {
            self.changed();
        }
    }

    /// New system permissions. Losing one moves the epoch, so calls planned with it are fenced; gaining one only re-advertises.
    pub fn update_permissions(&self, permissions: Permissions) {
        let changed = {
            let mut s = lock(&self.state);
            let lost = s.permissions.as_ref().is_some_and(|old| {
                (old.screen_recording && !permissions.screen_recording)
                    || (old.accessibility && !permissions.accessibility)
                    || (old.app_management && !permissions.app_management)
            });
            let changed = s.permissions.as_ref() != Some(&permissions);
            if lost {
                s.epoch += 1;
            }
            s.permissions = Some(permissions);
            changed
        };
        if changed {
            self.changed();
        }
    }

    /// Advances the epoch to the one the space or host holds; it only ever moves forward.
    pub fn sync_epoch(&self, epoch: u64) -> u64 {
        let (now, moved) = {
            let mut s = lock(&self.state);
            let moved = epoch > s.epoch;
            if moved {
                s.epoch = epoch;
            }
            (s.epoch, moved)
        };
        if moved {
            self.changed();
        }
        now
    }

    pub fn availability(&self) -> Availability {
        let s = lock(&self.state);
        if s.paused {
            return Availability::Paused;
        }
        if s.sleeping {
            return Availability::Sleeping;
        }
        if s.screen_locked || s.logged_out {
            return Availability::Locked;
        }
        if self.os == OsKind::Macos
            && !s.headless
            && self.desktop_supported
            && s.enabled.contains(&Capability::Desktop)
            && let Some(p) = &s.permissions
            && (!p.screen_recording || !p.accessibility)
        {
            return Availability::PermissionBlocked;
        }
        Availability::Online
    }

    /// One state for a capability: its worst gate that the platform offers. The terminal and the desktop stream are never offered, so
    /// they do not make Exec or the desktop look unavailable.
    pub fn capability_state(&self, capability: Capability) -> CapabilityState {
        let s = lock(&self.state);
        let gates: &[Gate] = match capability {
            Capability::Exec => &[Gate::Exec],
            Capability::Desktop => &[Gate::DesktopRead, Gate::DesktopControl],
            other => other.gates(),
        };
        let rank = |st: &CapabilityState| match st.status {
            CapabilityStatus::Unsupported => 0,
            CapabilityStatus::PermissionBlocked => 1,
            CapabilityStatus::TemporarilyUnavailable => 2,
            CapabilityStatus::Disabled => 3,
            CapabilityStatus::Supported => 4,
            CapabilityStatus::Enabled => 5,
        };
        gates.iter().map(|g| self.evaluate(&s, *g)).min_by_key(rank).unwrap_or_else(CapabilityState::enabled)
    }

    /// What `hello` and `capabilities_update` carry: one entry per gate, keyed by the names the space reads.
    pub fn wire_capabilities(&self) -> Value {
        let s = lock(&self.state);
        let mut out = serde_json::Map::new();
        for gate in Gate::ALL {
            out.insert(gate.wire_name().to_string(), serde_json::to_value(self.evaluate(&s, gate)).unwrap_or(Value::Null));
        }
        Value::Object(out)
    }

    /// Every capability's state, for a settings screen.
    pub fn capabilities(&self) -> BTreeMap<Capability, CapabilityState> {
        Capability::ALL.into_iter().map(|c| (c, self.capability_state(c))).collect()
    }

    fn evaluate(&self, s: &State, gate: Gate) -> CapabilityState {
        use CapabilityStatus::*;
        let Some(capability) = gate.capability() else {
            return CapabilityState::new(Unsupported, "App supervision is not offered by the native Outpost");
        };
        if s.revoked.contains(&capability) {
            return CapabilityState::new(PermissionBlocked, format!("Local permission for {} was revoked", capability.name()));
        }
        // What the platform cannot do is the truth whatever the person switched.
        match gate {
            Gate::Terminal => return CapabilityState::new(Unsupported, "Interactive terminals are not offered by the native Outpost yet"),
            Gate::DesktopStream => return CapabilityState::new(Unsupported, "The native Outpost does not stream its desktop"),
            Gate::DesktopRead | Gate::DesktopControl if s.headless || !self.desktop_supported => {
                return CapabilityState::new(Unsupported, if s.headless { "Headless outpost mode" } else { "No desktop tools on this platform" });
            }
            Gate::CodingWs if !self.coding_supported => return CapabilityState::new(Unsupported, "Coding workspaces are not enabled on this Outpost"),
            Gate::Triggers if !self.triggers_supported => return CapabilityState::new(Unsupported, "Trigger observers are not enabled on this Outpost"),
            Gate::Browser if s.permissions.as_ref().is_some_and(|p| p.chrome_path.is_none()) => {
                return CapabilityState::new(Unsupported, "Google Chrome or Chromium was not found");
            }
            _ => {}
        }
        if !s.enabled.contains(&capability) {
            return CapabilityState::new(Disabled, "Switched off in Outpost settings");
        }
        if s.paused {
            return CapabilityState::new(TemporarilyUnavailable, "Outpost access is paused locally");
        }
        if s.sleeping {
            return CapabilityState::new(TemporarilyUnavailable, "This computer is asleep");
        }
        if s.logged_out {
            return CapabilityState::new(TemporarilyUnavailable, "The user session is logged out");
        }
        match gate {
            Gate::Files if s.granted_roots.is_empty() => CapabilityState::new(PermissionBlocked, "No folder has been shared with Pim"),
            Gate::Browser if s.permissions.is_none() => CapabilityState::new(Supported, "Chrome has not been looked for yet"),
            Gate::DesktopRead | Gate::DesktopControl => {
                if s.screen_locked {
                    return CapabilityState::new(TemporarilyUnavailable, "The screen is locked");
                }
                if self.os != OsKind::Macos {
                    return CapabilityState::enabled();
                }
                match &s.permissions {
                    None => CapabilityState::new(Supported, "System permissions have not been checked yet"),
                    Some(p) if gate == Gate::DesktopRead && !p.screen_recording => {
                        CapabilityState::new(PermissionBlocked, "Screen Recording permission is needed in System Settings")
                    }
                    Some(p) if gate == Gate::DesktopControl && !p.accessibility => {
                        CapabilityState::new(PermissionBlocked, "Accessibility permission is needed in System Settings")
                    }
                    Some(_) => CapabilityState::enabled(),
                }
            }
            Gate::CodingWs if s.revoked.contains(&Capability::Exec) || !s.enabled.contains(&Capability::Exec) => CapabilityState::new(
                if s.revoked.contains(&Capability::Exec) { PermissionBlocked } else { Disabled },
                "Coding workspaces run commands, which Exec governs",
            ),
            _ => CapabilityState::enabled(),
        }
    }

    /// Whether a call may run now: `None` when it may, or the code and message it is refused with. Refusal order: wrong Outpost,
    /// stale epoch, local pause, local revocation, then the capability's own state.
    pub fn check_call(&self, op: &str, args: &Value) -> Option<(&'static str, String)> {
        if let Some(bound) = args.get("outpostId").and_then(Value::as_str).filter(|b| !b.is_empty())
            && bound != self.outpost_id
        {
            return Some(("EACCES", format!("Call is bound to outpost {bound}, not {}", self.outpost_id)));
        }
        if let Some(expected) = args.get("expectedEpoch").and_then(Value::as_u64) {
            let current = self.epoch();
            if expected != current {
                return Some(("ESTALE", format!("Stale session epoch {expected}; current epoch is {current}")));
            }
        }
        let gate = gate_for_op(op, args)?;
        let s = lock(&self.state);
        if s.paused {
            return Some(("EPAUSED", "Outpost access is paused locally".into()));
        }
        if let Some(capability) = gate.capability()
            && s.revoked.contains(&capability)
        {
            return Some(("EACCES", format!("Local permission for {} was revoked", capability.name())));
        }
        let state = self.evaluate(&s, gate);
        match state.status {
            CapabilityStatus::Enabled => None,
            // What this platform cannot do falls through to the call's own `ENOSYS`, as `pim-computer` answers it.
            CapabilityStatus::Unsupported => None,
            CapabilityStatus::PermissionBlocked | CapabilityStatus::Disabled => {
                Some(("EACCES", state.reason.unwrap_or_else(|| format!("{} is not allowed", gate.wire_name()))))
            }
            CapabilityStatus::Supported | CapabilityStatus::TemporarilyUnavailable => {
                Some(("EAGAIN", state.reason.unwrap_or_else(|| format!("{} is not ready", gate.wire_name()))))
            }
        }
    }

    // ---- tasks ----

    /// Registers a running task. Dropping the handle ends it.
    pub fn begin_task(self: &Arc<Self>, capability: Capability, description: &str, agent: Option<&str>) -> TaskHandle {
        let task_id = format!("task-{}", uuid::Uuid::new_v4().simple());
        let cancel = CancelToken::new();
        let info = TaskInfo {
            task_id: task_id.clone(),
            capability,
            description: crate::redact::sanitize_summary(description, 120),
            agent: agent.map(str::to_string),
            started_at_ms: now_ms(),
        };
        lock(&self.state).tasks.insert(task_id.clone(), Task { info, cancel: cancel.clone(), pgid: None });
        self.changed();
        TaskHandle { control: self.clone(), task_id, cancel }
    }

    pub fn active_tasks(&self) -> Vec<TaskInfo> {
        lock(&self.state).tasks.values().map(|t| t.info.clone()).collect()
    }

    /// Stops ONLY the tasks running now: each is cancelled and its own process group gets SIGTERM at once. A task's owner holds its
    /// unreaped leader, so it alone escalates to SIGKILL after its grace (see `exec`), and no process group is ever signalled twice
    /// on a stale id. Nothing else on the machine is touched. The epoch moves on, so what was planned before Stop is fenced.
    pub fn stop_current_tasks(&self) -> StopOutcome {
        let (ids, groups, epoch) = {
            let mut s = lock(&self.state);
            let tasks: Vec<Task> = std::mem::take(&mut s.tasks).into_values().collect();
            s.epoch += 1;
            let ids: Vec<String> = tasks.iter().map(|t| t.info.task_id.clone()).collect();
            let groups: Vec<i32> = tasks.iter().filter_map(|t| t.pgid).collect();
            for task in &tasks {
                task.cancel.cancel("Stopped by user");
            }
            (ids, groups, s.epoch)
        };
        for pgid in groups {
            crate::exec::signal_group(pgid, libc::SIGTERM);
        }
        self.changed();
        StopOutcome { stopped_task_ids: ids, epoch }
    }
}

/// A running task. Its [`CancelToken`] is how Stop reaches it; dropping it removes it from the registry.
pub struct TaskHandle {
    control: Arc<Control>,
    task_id: String,
    cancel: CancelToken,
}

impl TaskHandle {
    pub fn id(&self) -> &str {
        &self.task_id
    }

    pub fn cancel_token(&self) -> CancelToken {
        self.cancel.clone()
    }

    /// Tells Stop which process group is this task's own. Returns false when the task was stopped before its process started.
    pub fn attach_pgid(&self, pgid: i32) -> bool {
        let mut s = lock(&self.control.state);
        match s.tasks.get_mut(&self.task_id) {
            Some(task) => {
                task.pgid = Some(pgid);
                true
            }
            None => false,
        }
    }
}

impl Drop for TaskHandle {
    fn drop(&mut self) {
        let removed = lock(&self.control.state).tasks.remove(&self.task_id).is_some();
        if removed {
            self.control.changed();
        }
    }
}

/// What the space is told in `hello`: `availability` and `epoch` beside the capabilities.
pub fn hello_state(control: &Control) -> Value {
    json!({
        "headless": control.headless(),
        "availability": control.availability().as_str(),
        "epoch": control.epoch(),
        "capabilities": control.wire_capabilities(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn control(os: OsKind) -> Arc<Control> {
        Control::new(ControlConfig {
            os,
            granted_roots: vec!["/tmp".into()],
            desktop_supported: os == OsKind::Macos,
            permissions: Some(Permissions { screen_recording: true, accessibility: true, app_management: true, chrome_path: Some("/usr/bin/chrome".into()) }),
            ..ControlConfig::default()
        })
    }

    fn status(c: &Control, gate: &str) -> CapabilityStatus {
        serde_json::from_value::<CapabilityState>(c.wire_capabilities()[gate].clone()).unwrap().status
    }

    #[test]
    fn every_state_is_reachable_and_truthful() {
        let c = control(OsKind::Linux);
        assert_eq!(status(&c, "files"), CapabilityStatus::Enabled);
        assert_eq!(status(&c, "desktop_read"), CapabilityStatus::Unsupported, "no desktop on this platform");
        assert_eq!(status(&c, "terminal"), CapabilityStatus::Unsupported);
        c.set_enabled(Capability::Browser, false);
        assert_eq!(status(&c, "browser"), CapabilityStatus::Disabled);
        c.revoke_locally(Capability::Exec);
        assert_eq!(status(&c, "exec"), CapabilityStatus::PermissionBlocked);
        assert_eq!(status(&c, "coding_ws"), CapabilityStatus::PermissionBlocked, "coding needs exec");
        c.set_paused(true);
        assert_eq!(status(&c, "files"), CapabilityStatus::TemporarilyUnavailable);
        let fresh = Control::new(ControlConfig { os: OsKind::Macos, desktop_supported: true, granted_roots: vec!["/tmp".into()], ..ControlConfig::default() });
        assert_eq!(status(&fresh, "desktop_read"), CapabilityStatus::Supported, "permissions not looked at yet");
        assert_eq!(status(&fresh, "browser"), CapabilityStatus::Supported);
    }

    #[test]
    fn macos_permissions_decide_the_desktop_and_availability() {
        let c = control(OsKind::Macos);
        assert_eq!(c.availability(), Availability::Online);
        c.update_permissions(Permissions { screen_recording: false, accessibility: true, app_management: true, chrome_path: None });
        assert_eq!(status(&c, "desktop_read"), CapabilityStatus::PermissionBlocked);
        assert_eq!(status(&c, "desktop_control"), CapabilityStatus::Enabled);
        assert_eq!(status(&c, "browser"), CapabilityStatus::Unsupported, "no Chrome");
        assert_eq!(c.availability(), Availability::PermissionBlocked);
        assert_eq!(c.capability_state(Capability::Desktop).status, CapabilityStatus::PermissionBlocked);
    }

    #[test]
    fn files_wait_for_a_shared_folder() {
        let c = Control::new(ControlConfig { os: OsKind::Linux, ..ControlConfig::default() });
        assert_eq!(status(&c, "files"), CapabilityStatus::PermissionBlocked);
        c.set_granted_roots(vec!["/tmp".into()]);
        assert_eq!(status(&c, "files"), CapabilityStatus::Enabled);
    }

    #[test]
    fn pause_refuses_new_calls_and_advertises_it_but_ping_still_answers() {
        let c = control(OsKind::Linux);
        let changes = Arc::new(Mutex::new(0));
        let seen = changes.clone();
        c.on_change(move || *lock(&seen) += 1);
        assert!(c.check_call("exec", &json!({})).is_none());
        let before = c.epoch();
        c.set_paused(true);
        assert!(c.epoch() > before);
        assert_eq!(c.availability(), Availability::Paused);
        assert_eq!(c.check_call("exec", &json!({})).unwrap().0, "EPAUSED");
        assert_eq!(c.check_call("write", &json!({})).unwrap().0, "EPAUSED");
        assert!(c.check_call("ping", &json!({})).is_none());
        c.set_paused(true);
        assert_eq!(*lock(&changes), 1, "setting the same state again is not a change");
        c.set_paused(false);
        assert!(c.check_call("exec", &json!({})).is_none());
    }

    #[test]
    fn a_call_planned_on_an_older_epoch_or_another_outpost_is_refused() {
        let c = control(OsKind::Linux);
        let e = c.epoch();
        assert!(c.check_call("exec", &json!({ "expectedEpoch": e })).is_none());
        c.revoke_locally(Capability::Browser);
        assert_eq!(c.check_call("exec", &json!({ "expectedEpoch": e })).unwrap().0, "ESTALE");
        assert_eq!(c.check_call("exec", &json!({ "outpostId": "other" })).unwrap().0, "EACCES");
        assert_eq!(c.check_call("browser_status", &json!({})).unwrap().0, "EACCES", "local revocation wins");
    }

    #[test]
    fn the_epoch_only_moves_forward() {
        let c = control(OsKind::Linux);
        let e = c.epoch();
        assert_eq!(c.sync_epoch(e + 5), e + 5);
        assert_eq!(c.sync_epoch(2), e + 5);
    }

    #[test]
    fn gates_follow_the_ops_pim_computer_gates() {
        let none = json!({});
        assert_eq!(gate_for_op("readdir", &none), Some(Gate::Files));
        assert_eq!(gate_for_op("static_write", &none), Some(Gate::Files));
        assert_eq!(gate_for_op("coding_ws_exec_open", &none), Some(Gate::CodingWs));
        assert_eq!(gate_for_op("driver", &json!({ "tool": "list_apps" })), Some(Gate::DesktopRead));
        assert_eq!(gate_for_op("driver", &json!({ "tool": "click" })), Some(Gate::DesktopControl));
        assert_eq!(gate_for_op("browser_connect", &none), Some(Gate::Browser));
        assert_eq!(gate_for_op("who_knows", &none), None);
    }

    #[test]
    fn tasks_register_and_clear_with_their_handle() {
        let c = control(OsKind::Linux);
        let task = c.begin_task(Capability::Exec, "echo pimc_o_abc_secret", Some("agent"));
        let listed = c.active_tasks();
        assert_eq!(listed.len(), 1);
        assert!(!listed[0].description.contains("secret"), "summaries are redacted");
        drop(task);
        assert!(c.active_tasks().is_empty());
    }

    #[test]
    fn stop_cancels_every_task_and_fences_the_epoch() {
        let c = control(OsKind::Linux);
        let a = c.begin_task(Capability::Exec, "a", None);
        let b = c.begin_task(Capability::Files, "b", None);
        let before = c.epoch();
        let outcome = c.stop_current_tasks();
        assert_eq!(outcome.stopped_task_ids.len(), 2);
        assert!(outcome.epoch > before);
        assert!(a.cancel_token().is_cancelled() && b.cancel_token().is_cancelled());
        assert_eq!(a.cancel_token().reason().as_deref(), Some("Stopped by user"));
        assert!(!a.attach_pgid(123), "a stopped task takes no process group");
    }
}
