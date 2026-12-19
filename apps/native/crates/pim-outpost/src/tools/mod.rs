//! What a call from the server can ask this computer to do. [`Toolbox::dispatch`] answers the calls that need no
//! connection (files, shell, coding workspaces, the desktop driver); the calls that live and die with one connection
//! (the browser's channels, file watches, streamed coding commands) are handled by the connection's `Link`.

pub mod browser;
pub mod cdp;
pub mod coding;
pub mod desktop;
pub mod exec;
pub mod files;
pub mod watch;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Value, json};

use crate::control::{CancelToken, Capability, Control, TaskGuard};
use crate::error::{CallError, CallResult};
use crate::paths;
use crate::redact::sanitize_summary;

use self::browser::BrowserHost;
use self::coding::CodingEngine;
use self::desktop::Driver;
use self::exec::ExecArgs;
use self::files::Files;

/// What one call is, to the person watching: which capability it uses and a short, redacted line about it.
pub struct TaskDescription {
    pub capability: Capability,
    pub summary: String,
    pub agent: Option<String>,
}

/// The calls that count as running work (and can be stopped): commands, the desktop and the browser.
pub fn describe_task(op: &str, args: &Value) -> Option<TaskDescription> {
    let agent = args.get("agent").and_then(Value::as_str).map(str::trim).filter(|a| !a.is_empty()).map(str::to_string);
    let task = |capability, summary: String| Some(TaskDescription { capability, summary: sanitize_summary(&summary, 100), agent: agent.clone() });
    match op {
        "exec" => {
            let command = args.get("command").and_then(Value::as_str).map(|c| sanitize_summary(c, 88)).unwrap_or_default();
            task(Capability::Exec, if command.is_empty() { "shell command".into() } else { format!("shell: {command}") })
        }
        "driver" => {
            let tool = args.get("tool").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()).unwrap_or("action");
            let read = matches!(tool, "get_desktop_state" | "list_apps" | "get_window_state");
            let capability = if read { Capability::DesktopRead } else { Capability::DesktopControl };
            let app = args.get("arguments").and_then(|a| a.get("name")).and_then(Value::as_str).map(str::trim).filter(|n| !n.is_empty());
            // never what was typed
            task(
                capability,
                if tool == "launch_app" {
                    format!("desktop: launch {}", app.map(|a| sanitize_summary(a, 60)).unwrap_or_else(|| "app".into()))
                } else {
                    format!("desktop: {tool}")
                },
            )
        }
        "browser_connect" | "browser_disconnect" | "browser_stop" | "browser_path" => {
            task(Capability::Browser, format!("browser: {}", &op["browser_".len()..]))
        }
        _ => None,
    }
}

/// Calls that change something here and so leave a receipt.
pub fn needs_receipt(op: &str) -> bool {
    crate::control::is_mutating(op) || op == "coding_ws_exec_open"
}

pub struct Toolbox {
    pub files: Arc<Files>,
    pub control: Control,
    pub browser: Arc<BrowserHost>,
    pub coding: Arc<CodingEngine>,
    pub driver: Option<Driver>,
    pub root: PathBuf,
    /// What commands inherit.
    pub env: BTreeMap<String, String>,
}

const NO_TERMINAL: &str = "Interactive terminals are not offered by the native Outpost yet: use shell commands.";
const NO_APPS: &str = "App backends are not offered by the native Outpost yet.";

fn enosys(message: impl Into<String>) -> CallError {
    CallError::new(message, "ENOSYS")
}

impl Toolbox {
    /// One call that needs nothing of the connection. `task` is the call's own registration with the control plane,
    /// when it has one: Stop reaches the call through it.
    pub fn dispatch(&self, op: &str, args: &Value, task: Option<&TaskGuard>, cancel: &CancelToken) -> CallResult {
        match op {
            "ping" => Ok(Value::Null),
            "stat" => self.files.stat(args),
            "read" => self.files.read(args),
            "write" => self.files.write(args),
            "mkdir" => self.files.mkdir(args),
            "rm" => self.files.rm(args),
            "rename" => self.files.rename(args),
            "readdir" => self.files.readdir(args),
            "find" => self.files.find(args),
            "grep" => self.files.grep(args),
            "static_read" => self.files.static_read(args),
            "static_list" => self.files.static_list(args),
            "static_identity" => self.files.static_identity(args),
            "static_mkdir" => self.files.static_mkdir(args),
            "static_write" => self.files.static_write(args),
            "skills_list" => self.files.skills_list(),
            "skills_status" | "skills_sync" | "skills_reset" => {
                Err(enosys("Built-in skills are installed by Pim's own Outpost app; this one only lists the skills in your folder."))
            }
            "host_commands_list" | "host_commands_add" | "host_commands_remove" => Err(enosys("Host commands need a managed Pim computer.")),
            "browser_path" => self.browser_path(args),
            "exec" => {
                let parsed = ExecArgs::from_json(args)?;
                let guard;
                let task = match task {
                    Some(task) => task,
                    None => {
                        guard = self.control.begin_task(Capability::Exec, "shell command", None);
                        &guard
                    }
                };
                exec::run_command(&self.root, &self.env, &parsed, task, None)
            }
            "terminal_read" => Ok(json!({ "version": 0, "commands": [] })),
            "driver" => {
                let driver = self
                    .driver
                    .as_ref()
                    .ok_or_else(|| enosys("This computer has no desktop tools: they need macOS with the Screen Recording and Accessibility permissions."))?;
                let tool = args.get("tool").and_then(Value::as_str).ok_or_else(|| CallError::new("tool must name one of the desktop tools", "EINVAL"))?;
                driver.call(tool, args.get("arguments").unwrap_or(&Value::Null), cancel)
            }
            "screen_open" | "screen_close" | "screen_clipboard" | "displays_list" | "display_control" => {
                Err(enosys("Streaming the desktop is not offered by the native Outpost yet."))
            }
            _ if op.starts_with("pty_") => Err(enosys(NO_TERMINAL)),
            _ if op.starts_with("app_") => Err(enosys(NO_APPS)),
            _ if op.starts_with("coding_ws_") => self.coding_call(op, args),
            _ => Err(enosys(format!("This computer doesn't know the call {op}. Update Pim."))),
        }
    }

    fn browser_path(&self, args: &Value) -> CallResult {
        let at = args.get("path").and_then(Value::as_str).unwrap_or("");
        let local = paths::local(self.files.root(), at)?;
        let real = std::fs::canonicalize(&local).map_err(|e| crate::error::from_io(&e, "realpath", at))?;
        if real != self.files.root() && !real.starts_with(self.files.root()) {
            return Err(CallError::new(format!("{at} leads outside {}", paths::WORKSPACE), "EACCES"));
        }
        let meta = std::fs::metadata(&real).map_err(|e| crate::error::from_io(&e, "stat", at))?;
        let wants_directory = args.get("directory").and_then(Value::as_bool) == Some(true);
        if if wants_directory { !meta.is_dir() } else { !meta.is_file() } {
            return Err(CallError::new("The browser bridge requires a regular file for uploads or a directory for downloads", "EINVAL"));
        }
        Ok(json!({ "path": real.to_string_lossy() }))
    }

    fn coding_call(&self, op: &str, args: &Value) -> CallResult {
        let session = args.get("sessionId").and_then(Value::as_str).unwrap_or("");
        let rel = args.get("path").and_then(Value::as_str).unwrap_or("");
        let token = args.get("quiesceToken").and_then(Value::as_str);
        let instance = args.get("instanceId").and_then(Value::as_str);
        let number = |key: &str| args.get(key).and_then(|v| v.as_u64().or_else(|| v.as_f64().filter(|f| *f >= 0.0).map(|f| f as u64))).unwrap_or(0);
        match op {
            "coding_ws_create" => self.coding.create(session),
            "coding_ws_list_sessions" => self.coding.list_sessions(),
            "coding_ws_stat" => self.coding.stat(session, rel, token),
            "coding_ws_list" => self.coding.list(session, rel, token),
            "coding_ws_read" => self.coding.read(session, rel, number("offset"), number("length"), token),
            "coding_ws_write" => {
                let options = coding::WriteOptions {
                    truncate: args.get("truncate").and_then(Value::as_bool) == Some(true),
                    mode: args.get("mode").and_then(Value::as_u64).map(|m| m as u32),
                    token,
                };
                self.coding.write(session, rel, number("offset"), args.get("data").and_then(Value::as_str).unwrap_or(""), options)
            }
            "coding_ws_remove" => self.coding.remove(session, rel, token),
            "coding_ws_quiesce" => self.coding.quiesce(session),
            "coding_ws_unfreeze" => match token {
                Some(token) => self.coding.unfreeze(session, token, instance),
                None => Err(CallError::new("quiesceToken must name the freeze to release", "EINVAL")),
            },
            "coding_ws_destroy" => self.coding.destroy(
                session,
                args.get("force").and_then(Value::as_bool) == Some(true),
                args.get("safe").and_then(Value::as_bool) == Some(true),
                token,
                instance,
            ),
            other => Err(enosys(format!("This computer doesn't know the call {other}. Update Pim."))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_task_line_says_what_runs_and_never_what_was_typed_or_a_secret() {
        let shell = describe_task("exec", &json!({ "command": "curl -H 'Authorization: Bearer abcdefgh1234' https://x", "agent": " amp " })).unwrap();
        assert_eq!((shell.capability, shell.agent.as_deref()), (Capability::Exec, Some("amp")));
        assert!(shell.summary.starts_with("shell: curl") && !shell.summary.contains("abcdefgh1234"), "{}", shell.summary);
        let typed = describe_task("driver", &json!({ "tool": "type_text", "arguments": { "text": "hunter2" } })).unwrap();
        assert_eq!((typed.capability, typed.summary.as_str()), (Capability::DesktopControl, "desktop: type_text"));
        assert_eq!(describe_task("driver", &json!({ "tool": "get_window_state" })).unwrap().capability, Capability::DesktopRead);
        assert_eq!(describe_task("driver", &json!({ "tool": "launch_app", "arguments": { "name": "Notes" } })).unwrap().summary, "desktop: launch Notes");
        assert_eq!(describe_task("browser_connect", &json!({})).unwrap().summary, "browser: connect");
        assert!(describe_task("read", &json!({})).is_none() && describe_task("ping", &json!({})).is_none());
        assert!(needs_receipt("write") && needs_receipt("exec") && !needs_receipt("read") && !needs_receipt("ping"));
    }
}
