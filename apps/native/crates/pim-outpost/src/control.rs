//! The control plane: what this computer truthfully says it can do, whether it is paused, which tasks run, and the
//! session epoch that fences stale calls. A port of `services/computer/outpost-control.ts`.
//!
//! Every capability has one of six states. A local Pause or a local revocation always wins over anything the space
//! approved earlier, and Stop kills the process group of each running task and nothing else.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

/// A thing the space can ask this computer to do. The names are the wire names `hello` advertises.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Capability {
    Files,
    Exec,
    Terminal,
    Browser,
    DesktopRead,
    DesktopControl,
    DesktopStream,
    Apps,
    Triggers,
    /// Coding workspaces (`coding_ws_*`). Their commands run as this user, so a local Pause also governs them through `Exec`.
    CodingWs,
}

impl Capability {
    pub const ALL: [Capability; 10] = [
        Capability::Files,
        Capability::Exec,
        Capability::Terminal,
        Capability::Browser,
        Capability::DesktopRead,
        Capability::DesktopControl,
        Capability::DesktopStream,
        Capability::Apps,
        Capability::Triggers,
        Capability::CodingWs,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Capability::Files => "files",
            Capability::Exec => "exec",
            Capability::Terminal => "terminal",
            Capability::Browser => "browser",
            Capability::DesktopRead => "desktop_read",
            Capability::DesktopControl => "desktop_control",
            Capability::DesktopStream => "desktop_stream",
            Capability::Apps => "apps",
            Capability::Triggers => "triggers",
            Capability::CodingWs => "coding_ws",
        }
    }

    pub fn parse(name: &str) -> Option<Capability> {
        Capability::ALL.into_iter().find(|c| c.as_str() == name)
    }
}

impl std::fmt::Display for Capability {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    /// This build can do it; nothing has said whether it may.
    Supported,
    Enabled,
    /// The person has not granted what it needs (a folder, an OS permission), or revoked it.
    PermissionBlocked,
    /// Paused, asleep, locked or logged out: it will work again by itself.
    TemporarilyUnavailable,
    /// Turned off in settings.
    Disabled,
    /// This computer or build cannot do it.
    Unsupported,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Status::Supported => "supported",
            Status::Enabled => "enabled",
            Status::PermissionBlocked => "permission_blocked",
            Status::TemporarilyUnavailable => "temporarily_unavailable",
            Status::Disabled => "disabled",
            Status::Unsupported => "unsupported",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapabilityState {
    pub status: Status,
    pub reason: Option<String>,
}

impl CapabilityState {
    fn of(status: Status) -> CapabilityState {
        CapabilityState { status, reason: None }
    }
    fn because(status: Status, reason: impl Into<String>) -> CapabilityState {
        CapabilityState { status, reason: Some(reason.into()) }
    }

    pub fn to_json(&self) -> Value {
        match &self.reason {
            Some(reason) => json!({ "status": self.status.as_str(), "reason": reason }),
            None => json!({ "status": self.status.as_str() }),
        }
    }
}

/// How the whole Outpost is, for a menu-bar light and for the space's list of computers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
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

/// What the operating system lets this process do. On macOS the three flags come from the TCC checks; elsewhere they are true.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Permissions {
    pub screen_recording: bool,
    pub accessibility: bool,
    pub app_management: bool,
    pub chrome_path: Option<String>,
}

impl Permissions {
    pub fn unrestricted(chrome_path: Option<String>) -> Permissions {
        Permissions { screen_recording: true, accessibility: true, app_management: true, chrome_path }
    }
}

/// A flag a running task checks, and a stop sets.
#[derive(Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    pub fn new() -> CancelToken {
        CancelToken::default()
    }
    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

#[derive(Clone)]
pub struct ActiveTask {
    pub task_id: String,
    pub capability: Option<Capability>,
    pub description: String,
    pub agent: Option<String>,
    /// The process group of the command this task runs, set once it is spawned. Stop signals this group and no other.
    pub pgid: Option<i32>,
    pub cancel: CancelToken,
    pub started_at_ms: u64,
}

impl std::fmt::Debug for ActiveTask {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ActiveTask").field("task_id", &self.task_id).field("description", &self.description).field("pgid", &self.pgid).finish()
    }
}

/// Why a call was refused locally.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub code: &'static str,
    pub message: String,
}

pub struct ControlOptions {
    pub outpost_id: String,
    pub headless: bool,
    pub granted_roots: Vec<String>,
    pub enabled: BTreeSet<Capability>,
    pub permissions: Permissions,
    pub platform_is_macos: bool,
    pub desktop_supported: bool,
    pub terminal_supported: bool,
    pub apps_supported: bool,
    pub triggers_supported: bool,
    pub coding_supported: bool,
}

impl ControlOptions {
    /// Everything this crate implements, on, for a computer with no desktop.
    pub fn headless(outpost_id: impl Into<String>, granted_roots: Vec<String>, chrome_path: Option<String>) -> ControlOptions {
        ControlOptions {
            outpost_id: outpost_id.into(),
            headless: true,
            granted_roots,
            enabled: Capability::ALL.into_iter().collect(),
            permissions: Permissions::unrestricted(chrome_path),
            platform_is_macos: false,
            desktop_supported: false,
            terminal_supported: false,
            apps_supported: false,
            triggers_supported: true,
            coding_supported: true,
        }
    }
}

struct State {
    outpost_id: String,
    headless: bool,
    granted_roots: Vec<String>,
    enabled: BTreeSet<Capability>,
    revoked: BTreeSet<Capability>,
    permissions: Permissions,
    platform_is_macos: bool,
    desktop_supported: bool,
    terminal_supported: bool,
    apps_supported: bool,
    triggers_supported: bool,
    coding_supported: bool,
    paused: bool,
    screen_locked: bool,
    sleeping: bool,
    logged_out: bool,
    epoch: u64,
    tasks: BTreeMap<String, ActiveTask>,
}

type Listener = Arc<dyn Fn() + Send + Sync>;

/// The Outpost's control plane. Cheap to clone: every clone is the same plane.
#[derive(Clone)]
pub struct Control {
    state: Arc<Mutex<State>>,
    listener: Arc<Mutex<Option<Listener>>>,
}

impl Control {
    pub fn new(options: ControlOptions) -> Control {
        Control {
            state: Arc::new(Mutex::new(State {
                outpost_id: options.outpost_id,
                headless: options.headless,
                granted_roots: options.granted_roots,
                enabled: options.enabled,
                revoked: BTreeSet::new(),
                permissions: options.permissions,
                platform_is_macos: options.platform_is_macos,
                desktop_supported: options.desktop_supported,
                terminal_supported: options.terminal_supported,
                apps_supported: options.apps_supported,
                triggers_supported: options.triggers_supported,
                coding_supported: options.coding_supported,
                paused: false,
                screen_locked: false,
                sleeping: false,
                logged_out: false,
                epoch: 1,
                tasks: BTreeMap::new(),
            })),
            listener: Arc::new(Mutex::new(None)),
        }
    }

    /// Called after every change of state, with no lock held. The Outpost uses it to tell the space and the app.
    pub fn on_change(&self, listener: impl Fn() + Send + Sync + 'static) {
        *self.listener.lock().unwrap() = Some(Arc::new(listener));
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }

    fn changed(&self) {
        let listener = self.listener.lock().unwrap().clone();
        if let Some(listener) = listener {
            listener();
        }
    }

    pub fn outpost_id(&self) -> String {
        self.lock().outpost_id.clone()
    }
    pub fn epoch(&self) -> u64 {
        self.lock().epoch
    }
    pub fn paused(&self) -> bool {
        self.lock().paused
    }
    pub fn headless(&self) -> bool {
        self.lock().headless
    }
    pub fn granted_roots(&self) -> Vec<String> {
        self.lock().granted_roots.clone()
    }
    pub fn permissions(&self) -> Permissions {
        self.lock().permissions.clone()
    }

    /// Pause or resume. Either one moves the epoch, so a call the space made against the earlier state is refused as stale.
    pub fn set_paused(&self, paused: bool) -> u64 {
        self.set_flag(|s| std::mem::replace(&mut s.paused, paused) != paused)
    }

    fn set_flag(&self, apply: impl FnOnce(&mut State) -> bool) -> u64 {
        let (changed, epoch) = {
            let mut s = self.lock();
            let changed = apply(&mut s);
            if changed {
                s.epoch += 1;
            }
            (changed, s.epoch)
        };
        if changed {
            self.changed();
        }
        epoch
    }

    pub fn set_screen_locked(&self, locked: bool) -> u64 {
        self.set_flag(|s| std::mem::replace(&mut s.screen_locked, locked) != locked)
    }
    pub fn set_sleeping(&self, sleeping: bool) -> u64 {
        self.set_flag(|s| std::mem::replace(&mut s.sleeping, sleeping) != sleeping)
    }
    pub fn set_logged_out(&self, logged_out: bool) -> u64 {
        self.set_flag(|s| std::mem::replace(&mut s.logged_out, logged_out) != logged_out)
    }
    pub fn set_granted_roots(&self, roots: Vec<String>) -> u64 {
        self.set_flag(|s| {
            s.granted_roots = roots;
            true
        })
    }
    pub fn set_enabled(&self, capability: Capability, enabled: bool) -> u64 {
        self.set_flag(|s| if enabled { s.enabled.insert(capability) } else { s.enabled.remove(&capability) })
    }

    /// The operating system's answer changed. Losing a permission moves the epoch; gaining one does not need to.
    pub fn update_permissions(&self, permissions: Permissions) {
        let changed = {
            let mut s = self.lock();
            let old = &s.permissions;
            let lost = (old.screen_recording && !permissions.screen_recording)
                || (old.accessibility && !permissions.accessibility)
                || (old.app_management && !permissions.app_management);
            let changed = s.permissions != permissions;
            s.permissions = permissions;
            if lost {
                s.epoch += 1;
            }
            changed
        };
        if changed {
            self.changed();
        }
    }

    /// A local revocation always wins over anything the space approved.
    pub fn revoke_locally(&self, capability: Capability) -> u64 {
        self.set_flag(|s| s.revoked.insert(capability))
    }

    pub fn restore_local_grant(&self, capability: Capability) {
        let changed = self.lock().revoked.remove(&capability);
        if changed {
            self.changed();
        }
    }

    pub fn bump_epoch(&self) -> u64 {
        self.set_flag(|_| true)
    }

    /// Moves the epoch forward to match an authoritative host's. It never goes back.
    pub fn sync_epoch(&self, epoch: u64) -> u64 {
        let (moved, now) = {
            let mut s = self.lock();
            let moved = epoch > s.epoch;
            if moved {
                s.epoch = epoch;
            }
            (moved, s.epoch)
        };
        if moved {
            self.changed();
        }
        now
    }

    pub fn availability(&self) -> Availability {
        let s = self.lock();
        if s.paused {
            return Availability::Paused;
        }
        if s.sleeping {
            return Availability::Sleeping;
        }
        if s.screen_locked || s.logged_out {
            return Availability::Locked;
        }
        if !s.headless && s.desktop_supported && s.platform_is_macos {
            let wants_screen = s.enabled.contains(&Capability::DesktopRead) || s.enabled.contains(&Capability::DesktopStream);
            let wants_control = s.enabled.contains(&Capability::DesktopControl);
            let wants_apps = s.enabled.contains(&Capability::Apps);
            if (wants_screen && !s.permissions.screen_recording)
                || (wants_control && !s.permissions.accessibility)
                || (wants_apps && !s.permissions.app_management)
            {
                return Availability::PermissionBlocked;
            }
        }
        Availability::Online
    }

    pub fn capabilities(&self) -> BTreeMap<Capability, CapabilityState> {
        let s = self.lock();
        Capability::ALL.into_iter().map(|c| (c, evaluate(&s, c))).collect()
    }

    pub fn capability(&self, capability: Capability) -> CapabilityState {
        evaluate(&self.lock(), capability)
    }

    /// The `capabilities` object of `hello` and `capabilities_update`.
    pub fn capabilities_json(&self) -> Value {
        Value::Object(self.capabilities().into_iter().map(|(c, state)| (c.as_str().to_string(), state.to_json())).collect())
    }

    /// Whether a call may run here now: `None` when it may, otherwise why not. Pause, a local revocation, a missing permission, a lock,
    /// another Outpost's id and a stale epoch all refuse. A capability this build does not have falls through to the router's own `ENOSYS`.
    pub fn check_call(&self, op: &str, args: &Value) -> Option<Refusal> {
        let s = self.lock();
        if let Some(id) = args.get("outpostId").and_then(Value::as_str).filter(|id| !id.is_empty())
            && id != s.outpost_id
        {
            return Some(Refusal { code: "EACCES", message: format!("Call is bound to outpost {id}, not {}", s.outpost_id) });
        }
        if let Some(expected) = args.get("expectedEpoch").and_then(Value::as_u64)
            && expected != s.epoch
        {
            return Some(Refusal { code: "ESTALE", message: format!("Stale session epoch {expected}; current epoch is {}", s.epoch) });
        }
        let capability = capability_for_op(op, args)?;
        if s.paused {
            return Some(Refusal { code: "EPAUSED", message: "Outpost access is paused locally".into() });
        }
        if s.revoked.contains(&capability) {
            return Some(Refusal { code: "EACCES", message: format!("Local permission for {capability} was revoked") });
        }
        let state = evaluate(&s, capability);
        let why = || state.reason.clone().unwrap_or_else(|| format!("Capability {capability} is {}", state.status.as_str()));
        match state.status {
            Status::Enabled | Status::Supported | Status::Unsupported => None,
            Status::PermissionBlocked | Status::Disabled => Some(Refusal { code: "EACCES", message: why() }),
            Status::TemporarilyUnavailable => Some(Refusal { code: "EAGAIN", message: why() }),
        }
    }

    pub fn register_task(&self, task: ActiveTask) {
        self.lock().tasks.insert(task.task_id.clone(), task);
        self.changed();
    }

    /// Records the process group a task's command runs in. False when the task is already gone (stopped): the caller must kill what it spawned.
    pub fn attach_task_pgid(&self, task_id: &str, pgid: i32) -> bool {
        match self.lock().tasks.get_mut(task_id) {
            Some(task) => {
                task.pgid = Some(pgid);
                true
            }
            None => false,
        }
    }

    pub fn clear_task(&self, task_id: &str) {
        let removed = self.lock().tasks.remove(task_id).is_some();
        if removed {
            self.changed();
        }
    }

    pub fn active_tasks(&self) -> Vec<ActiveTask> {
        self.lock().tasks.values().cloned().collect()
    }

    /// Stop: cancels every running task and signals each one's own process group (SIGTERM, then SIGKILL after `grace`). Nothing else is
    /// signalled, so the person's own programs are never touched. The epoch moves, so a follow-up the space queued for the stopped work is stale.
    pub fn stop_current_tasks(&self, grace: Duration) -> StopOutcome {
        let (tasks, epoch) = {
            let mut s = self.lock();
            let tasks: Vec<ActiveTask> = std::mem::take(&mut s.tasks).into_values().collect();
            s.epoch += 1;
            (tasks, s.epoch)
        };
        let mut pgids = Vec::new();
        for task in &tasks {
            task.cancel.cancel();
            if let Some(pgid) = task.pgid
                && signal_group(pgid, libc::SIGTERM)
            {
                pgids.push(pgid);
            }
        }
        kill_groups_later(pgids, grace);
        self.changed();
        StopOutcome { stopped_task_ids: tasks.into_iter().map(|t| t.task_id).collect(), epoch }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StopOutcome {
    pub stopped_task_ids: Vec<String>,
    pub epoch: u64,
}

fn evaluate(s: &State, capability: Capability) -> CapabilityState {
    use Capability::*;
    if s.revoked.contains(&capability) {
        return CapabilityState::because(Status::PermissionBlocked, format!("Local permission for {capability} was revoked"));
    }
    if !s.enabled.contains(&capability) {
        return CapabilityState::because(Status::Disabled, "Disabled in Outpost settings");
    }
    // What this build cannot do is said as it is, even while paused: Pause does not make it possible.
    let unsupported = match capability {
        Terminal if !s.terminal_supported => Some("Interactive terminals are not available on this Outpost"),
        Apps if !s.apps_supported => Some("App supervision is not enabled on this Outpost"),
        Triggers if !s.triggers_supported => Some("Trigger observers are not enabled on this Outpost"),
        CodingWs if !s.coding_supported => Some("Coding workspaces are not enabled on this Outpost"),
        DesktopRead | DesktopControl | DesktopStream if s.headless || !s.desktop_supported => {
            Some(if s.headless { "Headless Outpost mode" } else { "No desktop available" })
        }
        _ => None,
    };
    if let Some(reason) = unsupported {
        return CapabilityState::because(Status::Unsupported, reason);
    }
    if s.paused {
        return CapabilityState::because(Status::TemporarilyUnavailable, "Outpost access is paused locally");
    }
    if s.sleeping {
        return CapabilityState::because(Status::TemporarilyUnavailable, "Machine is asleep");
    }
    if s.logged_out {
        return CapabilityState::because(Status::TemporarilyUnavailable, "User session is logged out");
    }
    match capability {
        Files if s.granted_roots.is_empty() => CapabilityState::because(Status::PermissionBlocked, "No user-selected folder roots are granted"),
        Browser => match &s.permissions.chrome_path {
            Some(_) => CapabilityState::because(Status::Enabled, "Agent-owned Chrome profile"),
            None => CapabilityState::because(Status::Unsupported, "Google Chrome or Chromium not found"),
        },
        DesktopRead | DesktopStream | DesktopControl if s.screen_locked => CapabilityState::because(Status::TemporarilyUnavailable, "Screen is locked"),
        DesktopRead | DesktopStream if s.platform_is_macos && !s.permissions.screen_recording => {
            CapabilityState::because(Status::PermissionBlocked, "Screen Recording permission required in System Settings")
        }
        DesktopControl if s.platform_is_macos && !s.permissions.accessibility => {
            CapabilityState::because(Status::PermissionBlocked, "Accessibility permission required in System Settings")
        }
        Apps if s.platform_is_macos && !s.permissions.app_management => {
            CapabilityState::because(Status::PermissionBlocked, "App Management permission required in System Settings")
        }
        _ => CapabilityState::of(Status::Enabled),
    }
}

/// The capability that governs a wire op, or none for an op that touches nothing (`ping`) or that the router does not know.
pub fn capability_for_op(op: &str, args: &Value) -> Option<Capability> {
    match op {
        "ping" => None,
        "exec" | "terminal_read" => Some(Capability::Exec),
        // Coding workspaces run commands as this user, so the exec capability, and a local pause, govern them all.
        _ if op.starts_with("coding_ws_") => Some(Capability::Exec),
        _ if op.starts_with("pty_") => Some(Capability::Terminal),
        _ if op.starts_with("browser_") => Some(Capability::Browser),
        _ if op.starts_with("app_") => Some(Capability::Apps),
        "screen_open" | "screen_close" | "screen_clipboard" => Some(Capability::DesktopStream),
        "driver" => match args.get("tool").and_then(Value::as_str).unwrap_or("") {
            "get_desktop_state" | "list_apps" | "get_window_state" => Some(Capability::DesktopRead),
            _ => Some(Capability::DesktopControl),
        },
        "displays_list" | "display_control" => Some(Capability::DesktopControl),
        "stat" | "read" | "write" | "mkdir" | "rm" | "rename" | "readdir" | "find" | "grep" | "watch" | "unwatch" | "unwatch_all" => Some(Capability::Files),
        _ if op.starts_with("static_") || op.starts_with("skills_") => Some(Capability::Files),
        _ => None,
    }
}

/// Whether an op changes something outside the conversation: it leaves a receipt.
pub fn is_mutating(op: &str) -> bool {
    matches!(op, "write" | "mkdir" | "rm" | "rename" | "exec" | "static_write" | "static_mkdir")
        || matches!(
            op,
            "coding_ws_create"
                | "coding_ws_write"
                | "coding_ws_remove"
                | "coding_ws_destroy"
                | "coding_ws_exec_open"
                | "coding_ws_quiesce"
                | "coding_ws_unfreeze"
        )
        || op.starts_with("pty_")
        || op.starts_with("app_")
        || matches!(op, "browser_connect" | "browser_stop")
}

/// Signals a process group. Group 0 and 1 and this process's own group are never signalled, whatever the caller says.
pub fn signal_group(pgid: i32, signal: i32) -> bool {
    if pgid <= 1 {
        return false;
    }
    // SAFETY: getpgrp has no preconditions.
    if pgid == unsafe { libc::getpgrp() } {
        return false;
    }
    // SAFETY: killpg takes plain integers; the guards above keep it off this process's own group.
    unsafe { libc::killpg(pgid, signal) == 0 }
}

/// Whether any process is still in the group.
pub fn group_alive(pgid: i32) -> bool {
    if pgid <= 1 {
        return false;
    }
    // SAFETY: signal 0 only checks that the group exists.
    unsafe { libc::killpg(pgid, 0) == 0 }
}

fn kill_groups_later(pgids: Vec<i32>, grace: Duration) {
    if pgids.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline && pgids.iter().any(|g| group_alive(*g)) {
            std::thread::sleep(Duration::from_millis(10));
        }
        for pgid in pgids {
            if group_alive(pgid) {
                signal_group(pgid, libc::SIGKILL);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn control() -> Control {
        Control::new(ControlOptions::headless("out_1", vec!["/tmp/x".into()], Some("/usr/bin/chromium".into())))
    }

    #[test]
    fn a_fresh_headless_outpost_is_truthful_about_what_it_cannot_do() {
        let caps = control().capabilities();
        assert_eq!(caps[&Capability::Files].status, Status::Enabled);
        assert_eq!(caps[&Capability::Exec].status, Status::Enabled);
        assert_eq!(caps[&Capability::Browser].status, Status::Enabled);
        assert_eq!(caps[&Capability::DesktopControl].status, Status::Unsupported);
        assert_eq!(caps[&Capability::Terminal].status, Status::Unsupported);
        assert_eq!(caps[&Capability::Apps].status, Status::Unsupported);
        assert_eq!(caps[&Capability::Triggers].status, Status::Enabled);
        assert_eq!(caps[&Capability::CodingWs].status, Status::Enabled);
    }

    #[test]
    fn no_folder_blocks_files_and_no_chrome_means_unsupported_browser() {
        let c = Control::new(ControlOptions::headless("o", vec![], None));
        assert_eq!(c.capability(Capability::Files).status, Status::PermissionBlocked);
        assert_eq!(c.capability(Capability::Browser).status, Status::Unsupported);
    }

    #[test]
    fn pause_refuses_calls_advertises_and_moves_the_epoch() {
        let c = control();
        let seen = Arc::new(Mutex::new(0));
        let counter = seen.clone();
        c.on_change(move || *counter.lock().unwrap() += 1);
        assert_eq!(c.epoch(), 1);
        assert_eq!(c.set_paused(true), 2);
        assert_eq!(c.set_paused(true), 2, "pausing twice is one change");
        assert_eq!(c.availability(), Availability::Paused);
        assert_eq!(c.capability(Capability::Exec).status, Status::TemporarilyUnavailable);
        let refusal = c.check_call("exec", &json!({ "command": "ls" })).unwrap();
        assert_eq!(refusal.code, "EPAUSED");
        assert_eq!(c.check_call("ping", &json!({})), None);
        assert_eq!(c.set_paused(false), 3);
        assert_eq!(c.check_call("exec", &json!({})), None);
        assert_eq!(*seen.lock().unwrap(), 2);
    }

    #[test]
    fn a_local_revocation_wins_over_everything_and_can_be_restored() {
        let c = control();
        c.revoke_locally(Capability::Files);
        let refusal = c.check_call("read", &json!({ "path": "/workspace/a" })).unwrap();
        assert_eq!(refusal.code, "EACCES");
        assert_eq!(c.capability(Capability::Files).status, Status::PermissionBlocked);
        assert!(c.check_call("exec", &json!({})).is_none(), "only the revoked capability is refused");
        c.restore_local_grant(Capability::Files);
        assert!(c.check_call("read", &json!({})).is_none());
    }

    #[test]
    fn stale_epochs_and_other_outposts_are_refused() {
        let c = control();
        assert_eq!(c.check_call("read", &json!({ "expectedEpoch": 1 })), None);
        c.bump_epoch();
        assert_eq!(c.check_call("read", &json!({ "expectedEpoch": 1 })).unwrap().code, "ESTALE");
        assert_eq!(c.check_call("read", &json!({ "outpostId": "out_other" })).unwrap().code, "EACCES");
        assert_eq!(c.check_call("read", &json!({ "outpostId": "out_1" })), None);
    }

    #[test]
    fn the_epoch_only_moves_forward() {
        let c = control();
        assert_eq!(c.sync_epoch(9), 9);
        assert_eq!(c.sync_epoch(3), 9);
        assert_eq!(c.bump_epoch(), 10);
    }

    #[test]
    fn an_unsupported_capability_falls_through_to_the_routers_enosys() {
        let c = control();
        assert_eq!(c.check_call("pty_open", &json!({})), None);
        assert_eq!(c.check_call("driver", &json!({ "tool": "click" })), None);
    }

    #[test]
    fn macos_permissions_block_desktop_capabilities_and_the_whole_outpost() {
        let mut options = ControlOptions::headless("o", vec!["/r".into()], None);
        options.headless = false;
        options.desktop_supported = true;
        options.platform_is_macos = true;
        options.permissions = Permissions { screen_recording: false, accessibility: false, app_management: true, chrome_path: None };
        let c = Control::new(options);
        assert_eq!(c.capability(Capability::DesktopRead).status, Status::PermissionBlocked);
        assert_eq!(c.capability(Capability::DesktopControl).status, Status::PermissionBlocked);
        assert_eq!(c.availability(), Availability::PermissionBlocked);
        let epoch = c.epoch();
        c.update_permissions(Permissions { screen_recording: true, accessibility: true, app_management: true, chrome_path: None });
        assert_eq!(c.capability(Capability::DesktopRead).status, Status::Enabled);
        assert_eq!(c.availability(), Availability::Online);
        assert_eq!(c.epoch(), epoch, "gaining a permission needs no new epoch");
        c.update_permissions(Permissions { screen_recording: false, accessibility: true, app_management: true, chrome_path: None });
        assert_eq!(c.epoch(), epoch + 1, "losing one does");
    }

    #[test]
    fn locked_sleeping_and_logged_out_are_temporary() {
        let c = control();
        c.set_sleeping(true);
        assert_eq!(c.availability(), Availability::Sleeping);
        assert_eq!(c.check_call("exec", &json!({})).unwrap().code, "EAGAIN");
        c.set_sleeping(false);
        c.set_logged_out(true);
        assert_eq!(c.availability(), Availability::Locked);
        c.set_logged_out(false);
        assert_eq!(c.availability(), Availability::Online);
    }

    #[test]
    fn signal_group_never_touches_group_zero_one_or_its_own() {
        assert!(!signal_group(0, libc::SIGTERM));
        assert!(!signal_group(1, libc::SIGTERM));
        assert!(!signal_group(-5, libc::SIGTERM));
        let own = unsafe { libc::getpgrp() };
        assert!(!signal_group(own, libc::SIGTERM));
    }

    #[test]
    fn mutating_ops_are_the_ones_that_change_things() {
        assert!(is_mutating("write") && is_mutating("exec") && is_mutating("coding_ws_write"));
        assert!(!is_mutating("read") && !is_mutating("stat") && !is_mutating("coding_ws_read") && !is_mutating("ping"));
    }
}
