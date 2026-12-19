//! The control plane: what this Outpost can truthfully do right now, who may stop it, and what is running.
//!
//! It is `services/computer/outpost-control.ts` in Rust: per-capability states, a local pause and local permission
//! revocation that always win over what the server believes, a session epoch that only grows (so a call made for an
//! earlier state is refused as stale), and a registry of running tasks so **Stop** ends exactly those tasks' process
//! groups and nothing else on the machine.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

use crate::error::CallError;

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

    /// The name the server knows it by, in `hello` and `capabilities_update`.
    pub fn wire(self) -> &'static str {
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

    pub fn from_wire(name: &str) -> Option<Capability> {
        Capability::ALL.into_iter().find(|c| c.wire() == name)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Status {
    /// This computer can do it, and the Outpost is not connected, so nothing is being offered yet.
    Supported,
    Enabled,
    PermissionBlocked,
    TemporarilyUnavailable,
    Disabled,
    Unsupported,
}

impl Status {
    pub fn wire(self) -> &'static str {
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
pub struct Entry {
    pub status: Status,
    pub reason: Option<String>,
}

impl Entry {
    fn new(status: Status) -> Entry {
        Entry { status, reason: None }
    }
    fn because(status: Status, reason: impl Into<String>) -> Entry {
        Entry { status, reason: Some(reason.into()) }
    }
    pub fn to_json(&self) -> Value {
        match &self.reason {
            Some(reason) => json!({ "status": self.status.wire(), "reason": reason }),
            None => json!({ "status": self.status.wire() }),
        }
    }
}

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
    pub fn wire(self) -> &'static str {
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

/// What the operating system lets this app do. On Linux they are all true: there is no per-app gate to ask about.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Permissions {
    pub screen_recording: bool,
    pub accessibility: bool,
    pub automation: bool,
    pub chrome_path: Option<String>,
}

impl Permissions {
    pub fn granted(chrome_path: Option<String>) -> Permissions {
        Permissions { screen_recording: true, accessibility: true, automation: true, chrome_path }
    }
}

#[derive(Debug, Clone)]
pub struct ControlOptions {
    pub outpost_id: String,
    /// Whether the operating system gates the desktop with permissions the person grants (macOS).
    pub gated_desktop: bool,
    pub desktop_supported: bool,
    pub coding_supported: bool,
    pub triggers_supported: bool,
    pub root_granted: bool,
    pub enabled: BTreeSet<Capability>,
    pub permissions: Permissions,
}

impl ControlOptions {
    pub fn new(outpost_id: impl Into<String>) -> ControlOptions {
        ControlOptions {
            outpost_id: outpost_id.into(),
            gated_desktop: cfg!(target_os = "macos"),
            desktop_supported: cfg!(target_os = "macos"),
            coding_supported: true,
            triggers_supported: true,
            root_granted: true,
            enabled: Capability::ALL.into_iter().collect(),
            permissions: Permissions {
                screen_recording: !cfg!(target_os = "macos"),
                accessibility: !cfg!(target_os = "macos"),
                automation: !cfg!(target_os = "macos"),
                chrome_path: None,
            },
        }
    }
}

/// A running task: a call from the server, or a command it asked for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskInfo {
    pub id: String,
    pub capability: Capability,
    pub description: String,
    pub agent: Option<String>,
    pub pgid: Option<i32>,
    pub started_at_ms: u64,
}

/// Raised to ask one task to stop. Clones share the flag.
#[derive(Debug, Clone, Default)]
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

struct Task {
    info: TaskInfo,
    cancel: CancelToken,
}

struct State {
    outpost_id: String,
    gated_desktop: bool,
    desktop_supported: bool,
    coding_supported: bool,
    triggers_supported: bool,
    root_granted: bool,
    enabled: BTreeSet<Capability>,
    revoked: BTreeSet<Capability>,
    permissions: Permissions,
    paused: bool,
    locked: bool,
    sleeping: bool,
    /// False until a connection to the server is open: then what could be done is `supported`, not `enabled`.
    serving: bool,
    epoch: u64,
    next_task: u64,
    tasks: BTreeMap<String, Task>,
}

type Hook = Arc<dyn Fn() + Send + Sync>;

struct Inner {
    state: Mutex<State>,
    on_change: Mutex<Vec<Hook>>,
    on_release: Mutex<Vec<Hook>>,
}

/// The shared handle to the control plane.
#[derive(Clone)]
pub struct Control(Arc<Inner>);

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Sends `signal` to a process group, never to group 0, the init group, or this process's own group.
pub fn kill_group(pgid: i32, signal: i32) -> bool {
    if pgid <= 1 {
        return false;
    }
    // SAFETY: getpgrp has no preconditions; killpg takes plain integers.
    unsafe {
        if pgid == libc::getpgrp() {
            return false;
        }
        libc::killpg(pgid, signal) == 0
    }
}

pub fn group_alive(pgid: i32) -> bool {
    if pgid <= 1 {
        return false;
    }
    // SAFETY: signal 0 only checks that the group exists.
    unsafe { libc::killpg(pgid, 0) == 0 }
}

impl Control {
    pub fn new(options: ControlOptions) -> Control {
        Control(Arc::new(Inner {
            state: Mutex::new(State {
                outpost_id: options.outpost_id,
                gated_desktop: options.gated_desktop,
                desktop_supported: options.desktop_supported,
                coding_supported: options.coding_supported,
                triggers_supported: options.triggers_supported,
                root_granted: options.root_granted,
                enabled: options.enabled,
                revoked: BTreeSet::new(),
                permissions: options.permissions,
                paused: false,
                locked: false,
                sleeping: false,
                serving: false,
                epoch: 1,
                next_task: 0,
                tasks: BTreeMap::new(),
            }),
            on_change: Mutex::new(Vec::new()),
            on_release: Mutex::new(Vec::new()),
        }))
    }

    /// `hook` runs after any change a viewer or the server should hear of (capabilities, pause, tasks).
    pub fn on_change(&self, hook: impl Fn() + Send + Sync + 'static) {
        self.0.on_change.lock().unwrap().push(Arc::new(hook));
    }

    /// `hook` runs when held input must be let go: on pause and on Stop (a modifier key must never stay down).
    pub fn on_release(&self, hook: impl Fn() + Send + Sync + 'static) {
        self.0.on_release.lock().unwrap().push(Arc::new(hook));
    }

    fn changed(&self) {
        let hooks: Vec<Hook> = self.0.on_change.lock().unwrap().clone();
        for hook in hooks {
            hook();
        }
    }

    fn release(&self) {
        let hooks: Vec<Hook> = self.0.on_release.lock().unwrap().clone();
        for hook in hooks {
            hook();
        }
    }

    fn with<T>(&self, f: impl FnOnce(&mut State) -> T) -> T {
        f(&mut self.0.state.lock().unwrap())
    }

    pub fn outpost_id(&self) -> String {
        self.with(|s| s.outpost_id.clone())
    }

    pub fn set_outpost_id(&self, id: &str) {
        self.with(|s| s.outpost_id = id.to_string());
    }

    pub fn epoch(&self) -> u64 {
        self.with(|s| s.epoch)
    }

    pub fn paused(&self) -> bool {
        self.with(|s| s.paused)
    }

    /// Pausing refuses every new call that touches this computer at once, lets go of held keys, and bumps the epoch
    /// so a call made for the earlier state is stale. Calls already running finish unless the person stops them.
    pub fn set_paused(&self, paused: bool) -> u64 {
        let (epoch, changed) = self.with(|s| {
            if s.paused != paused {
                s.paused = paused;
                s.epoch += 1;
                (s.epoch, true)
            } else {
                (s.epoch, false)
            }
        });
        if changed {
            if paused {
                self.release();
            }
            self.changed();
        }
        epoch
    }

    pub fn set_serving(&self, serving: bool) {
        let changed = self.with(|s| std::mem::replace(&mut s.serving, serving) != serving);
        if changed {
            self.changed();
        }
    }

    pub fn set_locked(&self, locked: bool) {
        self.set_flag(|s| std::mem::replace(&mut s.locked, locked) != locked);
    }

    pub fn set_sleeping(&self, sleeping: bool) {
        self.set_flag(|s| std::mem::replace(&mut s.sleeping, sleeping) != sleeping);
    }

    fn set_flag(&self, f: impl FnOnce(&mut State) -> bool) {
        let changed = self.with(|s| {
            let changed = f(s);
            if changed {
                s.epoch += 1;
            }
            changed
        });
        if changed {
            self.changed();
        }
    }

    /// Takes in what the operating system now allows. Losing a permission bumps the epoch.
    pub fn update_permissions(&self, permissions: Permissions) {
        let changed = self.with(|s| {
            if s.permissions == permissions {
                return false;
            }
            let lost = (s.permissions.screen_recording && !permissions.screen_recording)
                || (s.permissions.accessibility && !permissions.accessibility)
                || (s.permissions.automation && !permissions.automation);
            if lost {
                s.epoch += 1;
            }
            s.permissions = permissions;
            true
        });
        if changed {
            self.changed();
        }
    }

    pub fn permissions(&self) -> Permissions {
        self.with(|s| s.permissions.clone())
    }

    /// The person turns a capability off here: it wins over anything the server has approved.
    pub fn revoke_locally(&self, capability: Capability) -> u64 {
        let epoch = self.with(|s| {
            s.revoked.insert(capability);
            s.epoch += 1;
            s.epoch
        });
        self.changed();
        epoch
    }

    pub fn restore_local_grant(&self, capability: Capability) {
        self.with(|s| s.revoked.remove(&capability));
        self.changed();
    }

    pub fn availability(&self) -> Availability {
        self.with(|s| Self::availability_of(s))
    }

    fn availability_of(s: &State) -> Availability {
        if s.paused {
            return Availability::Paused;
        }
        if s.sleeping {
            return Availability::Sleeping;
        }
        if s.locked {
            return Availability::Locked;
        }
        if s.gated_desktop && s.desktop_supported {
            let screen = (s.enabled.contains(&Capability::DesktopRead) || s.enabled.contains(&Capability::DesktopStream)) && !s.permissions.screen_recording;
            let control = s.enabled.contains(&Capability::DesktopControl) && !s.permissions.accessibility;
            if screen || control {
                return Availability::PermissionBlocked;
            }
        }
        Availability::Online
    }

    fn evaluate(s: &State, capability: Capability) -> Entry {
        use Capability::*;
        if s.revoked.contains(&capability) {
            return Entry::because(Status::PermissionBlocked, format!("Local permission for {} was revoked", capability.wire()));
        }
        if !s.enabled.contains(&capability) {
            return Entry::because(Status::Disabled, "Disabled in Outpost settings");
        }
        // What this build cannot do at all says so whatever the state of the machine.
        match capability {
            Terminal => return Entry::because(Status::Unsupported, "Interactive terminals are not offered by the native Outpost yet"),
            Apps => return Entry::because(Status::Unsupported, "App supervision is not offered by the native Outpost yet"),
            CodingWs if !s.coding_supported => return Entry::because(Status::Unsupported, "Coding workspaces need a POSIX computer"),
            Triggers if !s.triggers_supported => return Entry::because(Status::Unsupported, "Trigger observers are not enabled on this Outpost"),
            DesktopRead | DesktopControl | DesktopStream if !s.desktop_supported => {
                return Entry::because(Status::Unsupported, "This operating system has no desktop this Outpost can see or drive");
            }
            DesktopStream => return Entry::because(Status::Unsupported, "Streaming the desktop is not offered by the native Outpost yet"),
            Browser if s.permissions.chrome_path.is_none() => {
                return Entry::because(Status::Unsupported, "Google Chrome or Chromium was not found (Safari is desktop-control only)");
            }
            _ => {}
        }
        if s.paused {
            return Entry::because(Status::TemporarilyUnavailable, "Outpost access is paused locally");
        }
        if s.sleeping {
            return Entry::because(Status::TemporarilyUnavailable, "Machine is asleep");
        }
        let entry = match capability {
            Files if !s.root_granted => Entry::because(Status::PermissionBlocked, "No folder is shared with agents"),
            DesktopRead | DesktopControl if s.locked => Entry::because(Status::TemporarilyUnavailable, "Screen is locked"),
            DesktopRead if s.gated_desktop && !s.permissions.screen_recording => {
                Entry::because(Status::PermissionBlocked, "Screen Recording permission required in System Settings")
            }
            DesktopControl if s.gated_desktop && !s.permissions.accessibility => {
                Entry::because(Status::PermissionBlocked, "Accessibility permission required in System Settings")
            }
            Browser => Entry::because(Status::Enabled, "Agent-owned Chrome profile (Safari is desktop-control only)"),
            _ => Entry::new(Status::Enabled),
        };
        if entry.status == Status::Enabled && !s.serving {
            return Entry { status: Status::Supported, reason: entry.reason };
        }
        entry
    }

    pub fn capability(&self, capability: Capability) -> Entry {
        self.with(|s| Self::evaluate(s, capability))
    }

    /// Every capability as the person's screen shows it: `supported` until the Outpost is connected.
    pub fn capabilities(&self) -> BTreeMap<Capability, Entry> {
        self.with(|s| Capability::ALL.into_iter().map(|c| (c, Self::evaluate(s, c))).collect())
    }

    /// What `hello` and `capabilities_update` carry: evaluated as if connected, since they are sent on a connection.
    pub fn advertisement(&self) -> Value {
        self.with(|s| {
            let was = std::mem::replace(&mut s.serving, true);
            let map: serde_json::Map<String, Value> = Capability::ALL.into_iter().map(|c| (c.wire().to_string(), Self::evaluate(s, c).to_json())).collect();
            s.serving = was;
            Value::Object(map)
        })
    }

    /// Checks a call from the server before it runs. `None` allows it; a refusal is the error to answer with: wrong
    /// Outpost, stale epoch, paused, revoked or blocked.
    pub fn check_call(&self, op: &str, args: &Value) -> Option<CallError> {
        self.with(|s| {
            if let Some(bound) = args.get("outpostId").and_then(Value::as_str).filter(|b| !b.is_empty() && *b != s.outpost_id) {
                return Some(CallError::new(format!("Call is bound to outpost {bound}, not {}", s.outpost_id), "EACCES"));
            }
            if let Some(expected) = args.get("expectedEpoch").and_then(Value::as_u64).filter(|e| *e != s.epoch) {
                return Some(CallError::new(format!("Stale session epoch {expected}; current epoch is {}", s.epoch), "ESTALE"));
            }
            let capability = capability_for_op(op, args)?;
            if s.paused {
                return Some(CallError::new("Outpost access is paused locally", "EPAUSED"));
            }
            if s.revoked.contains(&capability) {
                return Some(CallError::new(format!("Local permission for {} was revoked", capability.wire()), "EACCES"));
            }
            // A call is judged as it would be on a connection: the state of the machine, not whether anyone is connected.
            let was = std::mem::replace(&mut s.serving, true);
            let entry = Self::evaluate(s, capability);
            s.serving = was;
            match entry.status {
                Status::Enabled | Status::Supported => None,
                // The call falls through to its own handler, which says plainly why it cannot be done.
                Status::Unsupported => None,
                Status::PermissionBlocked | Status::Disabled => {
                    Some(CallError::new(entry.reason.unwrap_or_else(|| format!("Capability {} is blocked", capability.wire())), "EACCES"))
                }
                Status::TemporarilyUnavailable => {
                    Some(CallError::new(entry.reason.unwrap_or_else(|| format!("Capability {} is unavailable", capability.wire())), "EAGAIN"))
                }
            }
        })
    }

    // ---- tasks ----

    /// Registers a running task; it is cleared when the returned guard is dropped.
    pub fn begin_task(&self, capability: Capability, description: &str, agent: Option<&str>) -> TaskGuard {
        let cancel = CancelToken::new();
        let id = self.with(|s| {
            s.next_task += 1;
            let id = format!("task-{}", s.next_task);
            s.tasks.insert(
                id.clone(),
                Task {
                    info: TaskInfo {
                        id: id.clone(),
                        capability,
                        description: description.to_string(),
                        agent: agent.map(str::to_string),
                        pgid: None,
                        started_at_ms: now_ms(),
                    },
                    cancel: cancel.clone(),
                },
            );
            id
        });
        self.changed();
        TaskGuard { control: self.clone(), id, cancel }
    }

    pub fn attach_pgid(&self, task: &str, pgid: i32) -> bool {
        self.with(|s| match s.tasks.get_mut(task) {
            Some(t) => {
                t.info.pgid = Some(pgid);
                true
            }
            None => false,
        })
    }

    fn clear_task(&self, id: &str) {
        if self.with(|s| s.tasks.remove(id).is_some()) {
            self.changed();
        }
    }

    pub fn active_tasks(&self) -> Vec<TaskInfo> {
        self.with(|s| s.tasks.values().map(|t| t.info.clone()).collect())
    }

    /// Stops what is running for the server: each task is asked to stop and its own process group gets SIGTERM, then
    /// SIGKILL after `grace`. Nothing else is signalled. The epoch moves so that follow-up calls made before the Stop
    /// are refused as stale, and held input is let go.
    pub fn stop_current_tasks(&self, grace: Duration) -> StopResult {
        let (ids, groups, epoch) = self.with(|s| {
            let mut ids = Vec::new();
            let mut groups = Vec::new();
            for task in s.tasks.values() {
                task.cancel.cancel();
                ids.push(task.info.id.clone());
                if let Some(pgid) = task.info.pgid {
                    groups.push(pgid);
                }
            }
            s.tasks.clear();
            s.epoch += 1;
            (ids, groups, s.epoch)
        });
        for pgid in &groups {
            kill_group(*pgid, libc::SIGTERM);
        }
        if !groups.is_empty() {
            std::thread::spawn(move || {
                std::thread::sleep(grace);
                for pgid in groups {
                    kill_group(pgid, libc::SIGKILL);
                }
            });
        }
        self.release();
        self.changed();
        StopResult { stopped: ids, epoch }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StopResult {
    pub stopped: Vec<String>,
    pub epoch: u64,
}

/// A registered task. Dropping it clears the task.
pub struct TaskGuard {
    control: Control,
    id: String,
    pub cancel: CancelToken,
}

impl TaskGuard {
    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn attach_pgid(&self, pgid: i32) -> bool {
        self.control.attach_pgid(&self.id, pgid)
    }
}

impl Drop for TaskGuard {
    fn drop(&mut self) {
        self.control.clear_task(&self.id);
    }
}

/// Which capability governs a call. `None`: nothing gates it (a ping, or a call this Outpost does not know).
pub fn capability_for_op(op: &str, args: &Value) -> Option<Capability> {
    use Capability::*;
    if op == "ping" {
        return None;
    }
    if op == "exec" || op == "terminal_read" || op.starts_with("coding_ws_") {
        return Some(Exec);
    }
    if op.starts_with("pty_") {
        return Some(Terminal);
    }
    if op.starts_with("browser_") {
        return Some(Browser);
    }
    if op.starts_with("app_") {
        return Some(Apps);
    }
    if matches!(op, "screen_open" | "screen_close" | "screen_clipboard") {
        return Some(DesktopStream);
    }
    if op == "driver" {
        let tool = args.get("tool").and_then(Value::as_str).unwrap_or("");
        return Some(if matches!(tool, "get_desktop_state" | "list_apps" | "get_window_state" | "screenshot") { DesktopRead } else { DesktopControl });
    }
    if matches!(op, "displays_list" | "display_control") {
        return Some(DesktopControl);
    }
    if matches!(op, "stat" | "read" | "write" | "mkdir" | "rm" | "rename" | "readdir" | "find" | "grep" | "watch" | "unwatch" | "unwatch_all")
        || op.starts_with("static_")
        || op.starts_with("skills_")
    {
        return Some(Files);
    }
    None
}

/// Whether a call changes anything on this computer (or acts for the person): what a pause must stop first.
pub fn is_mutating(op: &str) -> bool {
    matches!(op, "write" | "mkdir" | "rm" | "rename" | "exec" | "driver" | "browser_connect" | "static_write" | "static_mkdir" | "skills_sync" | "skills_reset")
        || op.starts_with("coding_ws_") && !matches!(op, "coding_ws_stat" | "coding_ws_list" | "coding_ws_read" | "coding_ws_list_sessions")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn control(f: impl FnOnce(&mut ControlOptions)) -> Control {
        let mut options = ControlOptions::new("out_1");
        options.gated_desktop = true;
        options.desktop_supported = true;
        options.permissions = Permissions::granted(Some("/usr/bin/chromium".into()));
        f(&mut options);
        Control::new(options)
    }

    #[test]
    fn nothing_is_enabled_until_connected_then_everything_the_machine_can_do_is() {
        let c = control(|_| {});
        assert_eq!(c.capability(Capability::Files).status, Status::Supported);
        c.set_serving(true);
        assert_eq!(c.capability(Capability::Files).status, Status::Enabled);
        assert_eq!(c.capability(Capability::Exec).status, Status::Enabled);
        assert_eq!(c.capability(Capability::Terminal).status, Status::Unsupported);
        assert_eq!(c.capability(Capability::DesktopStream).status, Status::Unsupported);
        // the advertisement is what a connection says, whether or not the flag is up yet
        let c = control(|_| {});
        assert_eq!(c.advertisement()["files"]["status"], "enabled");
        assert_eq!(c.capability(Capability::Files).status, Status::Supported);
    }

    #[test]
    fn a_missing_permission_blocks_the_capability_and_the_whole_outpost() {
        let c = control(|o| o.permissions = Permissions { screen_recording: false, accessibility: true, automation: true, chrome_path: None });
        c.set_serving(true);
        let read = c.capability(Capability::DesktopRead);
        assert_eq!(read.status, Status::PermissionBlocked);
        assert!(read.reason.unwrap().contains("Screen Recording"));
        assert_eq!(c.capability(Capability::DesktopControl).status, Status::Enabled);
        assert_eq!(c.capability(Capability::Browser).status, Status::Unsupported);
        assert_eq!(c.availability(), Availability::PermissionBlocked);
        c.update_permissions(Permissions { screen_recording: true, accessibility: true, automation: true, chrome_path: None });
        assert_eq!(c.availability(), Availability::Online);
    }

    #[test]
    fn linux_reports_the_desktop_honestly() {
        let c = control(|o| {
            o.gated_desktop = false;
            o.desktop_supported = false;
        });
        c.set_serving(true);
        for cap in [Capability::DesktopRead, Capability::DesktopControl, Capability::DesktopStream] {
            assert_eq!(c.capability(cap).status, Status::Unsupported);
        }
        assert_eq!(c.availability(), Availability::Online);
        assert!(c.check_call("driver", &json!({ "tool": "click" })).is_none(), "an unsupported capability falls through to its own explanation");
    }

    #[test]
    fn pausing_refuses_new_calls_at_once_advertises_it_and_moves_the_epoch() {
        let c = control(|_| {});
        c.set_serving(true);
        let changes = Arc::new(Mutex::new(0));
        let seen = changes.clone();
        c.on_change(move || *seen.lock().unwrap() += 1);
        let before = c.epoch();
        assert!(c.check_call("write", &json!({})).is_none());
        c.set_paused(true);
        assert!(c.epoch() > before);
        assert_eq!(*changes.lock().unwrap(), 1);
        for op in ["write", "exec", "read", "browser_connect", "coding_ws_create", "driver"] {
            assert_eq!(c.check_call(op, &json!({})).unwrap().code.as_deref(), Some("EPAUSED"), "{op}");
        }
        assert!(c.check_call("ping", &json!({})).is_none());
        assert_eq!(c.availability(), Availability::Paused);
        assert_eq!(c.advertisement()["exec"]["status"], "temporarily_unavailable");
        assert_eq!(c.advertisement()["files"]["reason"], "Outpost access is paused locally");
        c.set_paused(true);
        assert_eq!(*changes.lock().unwrap(), 1, "pausing twice says nothing twice");
        c.set_paused(false);
        assert!(c.check_call("exec", &json!({})).is_none());
        assert_eq!(c.advertisement()["exec"]["status"], "enabled");
    }

    #[test]
    fn a_local_revocation_wins_and_a_stale_epoch_or_wrong_outpost_is_refused() {
        let c = control(|_| {});
        c.revoke_locally(Capability::Exec);
        assert_eq!(c.check_call("exec", &json!({})).unwrap().code.as_deref(), Some("EACCES"));
        assert!(c.check_call("read", &json!({})).is_none());
        c.restore_local_grant(Capability::Exec);
        assert!(c.check_call("exec", &json!({})).is_none());
        let epoch = c.epoch();
        assert!(c.check_call("read", &json!({ "expectedEpoch": epoch })).is_none());
        c.bump_for_test();
        assert_eq!(c.check_call("read", &json!({ "expectedEpoch": epoch })).unwrap().code.as_deref(), Some("ESTALE"));
        assert_eq!(c.check_call("read", &json!({ "outpostId": "other" })).unwrap().code.as_deref(), Some("EACCES"));
        assert!(c.check_call("read", &json!({ "outpostId": "out_1" })).is_none());
    }

    #[test]
    fn the_epoch_only_grows() {
        let c = control(|_| {});
        let mut last = c.epoch();
        for step in [
            |c: &Control| {
                c.set_paused(true);
            },
            |c: &Control| {
                c.set_paused(false);
            },
            |c: &Control| c.set_locked(true),
            |c: &Control| {
                c.revoke_locally(Capability::Files);
            },
            |c: &Control| {
                c.stop_current_tasks(Duration::from_millis(1));
            },
        ] {
            step(&c);
            assert!(c.epoch() > last);
            last = c.epoch();
        }
    }

    #[test]
    fn stop_kills_only_the_tasks_own_group_and_releases_input() {
        let c = control(|_| {});
        let released = Arc::new(Mutex::new(0));
        let seen = released.clone();
        c.on_release(move || *seen.lock().unwrap() += 1);
        // an unrelated process in a group of its own that Stop must not touch
        let mut bystander = spawn_group("sleep 30");
        let mut mine = spawn_group("sleep 30");
        let task = c.begin_task(Capability::Exec, "sleep", Some("agent-1"));
        assert!(task.attach_pgid(mine.id() as i32));
        assert_eq!(c.active_tasks().len(), 1);
        assert_eq!(c.active_tasks()[0].agent.as_deref(), Some("agent-1"));
        let result = c.stop_current_tasks(Duration::from_millis(100));
        assert_eq!(result.stopped.len(), 1);
        assert!(task.cancel.is_cancelled());
        assert_eq!(*released.lock().unwrap(), 1);
        assert!(mine.wait().is_ok(), "the task's process group is ended");
        assert!(bystander.try_wait().unwrap().is_none(), "an unrelated process keeps running");
        let _ = bystander.kill();
        let _ = bystander.wait();
        assert!(c.active_tasks().is_empty());
    }

    #[test]
    fn dropping_a_task_clears_it_and_never_signals_group_zero() {
        let c = control(|_| {});
        {
            let task = c.begin_task(Capability::Files, "read", None);
            assert_eq!(c.active_tasks().len(), 1);
            drop(task);
        }
        assert!(c.active_tasks().is_empty());
        assert!(!kill_group(0, libc::SIGTERM) && !kill_group(1, libc::SIGTERM) && !kill_group(-5, libc::SIGTERM));
        // SAFETY: getpgrp has no preconditions.
        assert!(!kill_group(unsafe { libc::getpgrp() }, 0), "this process's own group is never signalled");
    }

    #[test]
    fn calls_map_to_the_capability_that_governs_them() {
        assert_eq!(capability_for_op("exec", &json!({})), Some(Capability::Exec));
        assert_eq!(capability_for_op("coding_ws_exec_open", &json!({})), Some(Capability::Exec));
        assert_eq!(capability_for_op("driver", &json!({ "tool": "get_window_state" })), Some(Capability::DesktopRead));
        assert_eq!(capability_for_op("driver", &json!({ "tool": "click" })), Some(Capability::DesktopControl));
        assert_eq!(capability_for_op("static_write", &json!({})), Some(Capability::Files));
        assert_eq!(capability_for_op("ping", &json!({})), None);
        assert!(is_mutating("write") && is_mutating("coding_ws_write") && !is_mutating("read") && !is_mutating("coding_ws_read"));
    }

    fn spawn_group(command: &str) -> std::process::Child {
        use std::os::unix::process::CommandExt;
        let mut cmd = std::process::Command::new("sh");
        cmd.arg("-c").arg(command);
        cmd.process_group(0);
        cmd.spawn().unwrap()
    }

    impl Control {
        fn bump_for_test(&self) {
            self.set_locked(true);
        }
    }
}
