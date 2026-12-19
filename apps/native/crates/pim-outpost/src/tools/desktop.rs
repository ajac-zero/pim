//! The desktop tools (`driver` calls: `get_desktop_state`, `list_apps`, `get_window_state`, `click`, `type_text`, …),
//! written once against a [`Desktop`], which an operating system implements (macOS: CoreGraphics and the Accessibility
//! API). What lives here is what must be right on every platform and can be tested without a screen: how a key name is
//! read, how a screenshot's pixels become points, how results read, and — most important — **where input may go**.
//!
//! Input goes to the window it was meant for, or nowhere. Before any click, key or scroll the target the call names
//! (`pid`, and `window_id` when given) is checked against what is on screen *now*: a click needs that window to be the
//! one in front at the point, and a key needs its app to be in front. A window that moved, closed or was covered by
//! another app refuses the input instead of landing it on whatever is there. Held keys and buttons are let go when a
//! task is cancelled or the Outpost is paused.

use std::sync::Arc;

use serde_json::{Value, json};

use crate::control::CancelToken;
use crate::error::{CallError, CallResult};

#[derive(Debug, Clone, PartialEq)]
pub struct WindowInfo {
    pub id: u32,
    pub pid: i32,
    pub app: String,
    pub title: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    /// 0 for an ordinary window; menus, docks and overlays have higher layers.
    pub layer: i32,
    pub on_screen: bool,
}

impl WindowInfo {
    pub fn contains(&self, px: f64, py: f64) -> bool {
        px >= self.x && px < self.x + self.w && py >= self.y && py < self.y + self.h
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct AppInfo {
    pub pid: i32,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Capture {
    pub png: Vec<u8>,
    pub width_px: u32,
    pub height_px: u32,
    /// Pixels per point: 2 on a Retina display.
    pub scale: f64,
    /// Where the display's top-left is, in points.
    pub origin: (f64, f64),
}

#[derive(Debug, Clone, PartialEq)]
pub struct AxElement {
    pub index: usize,
    pub role: String,
    pub name: String,
    pub value: Option<String>,
    pub enabled: bool,
    pub focused: bool,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AxTree {
    pub window_title: String,
    pub elements: Vec<AxElement>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Button {
    Left,
    Right,
}

/// What the operating system gives the desktop tools. Every method that posts input is only called after
/// [`check_target`] has agreed.
pub trait Desktop: Send + Sync {
    fn capture_display(&self) -> Result<Capture, String>;
    fn capture_window(&self, id: u32) -> Result<Capture, String>;
    /// Every window, front to back.
    fn windows(&self) -> Vec<WindowInfo>;
    fn apps(&self) -> Vec<AppInfo>;
    fn ax_tree(&self, pid: i32, title: Option<&str>) -> Result<AxTree, String>;
    fn click(&self, x: f64, y: f64, button: Button, count: u32) -> Result<(), String>;
    /// One key press with modifier flags (CGEventFlags bits), the key down and up.
    fn key(&self, code: u16, flags: u64) -> Result<(), String>;
    fn type_text(&self, text: &str) -> Result<(), String>;
    fn scroll(&self, dx: i32, dy: i32) -> Result<(), String>;
    fn launch_app(&self, name: &str, urls: &[String]) -> Result<String, String>;
    fn quit_app(&self, pid: i32) -> Result<String, String>;
    /// Lets go of every key and mouse button this Outpost holds down.
    fn release_all(&self);
}

// ---- keys ----

/// CGEventFlags bits.
pub const FLAG_SHIFT: u64 = 0x0002_0000;
pub const FLAG_CONTROL: u64 = 0x0004_0000;
pub const FLAG_ALT: u64 = 0x0008_0000;
pub const FLAG_COMMAND: u64 = 0x0010_0000;

fn key_code(name: &str) -> Option<u16> {
    Some(match name {
        "return" | "enter" => 36,
        "tab" => 48,
        "space" | " " => 49,
        "backspace" => 51,
        "delete" | "del" => 117,
        "escape" | "esc" => 53,
        "left" | "arrowleft" => 123,
        "right" | "arrowright" => 124,
        "down" | "arrowdown" => 125,
        "up" | "arrowup" => 126,
        "home" => 115,
        "end" => 119,
        "pageup" | "page_up" => 116,
        "pagedown" | "page_down" => 121,
        "f1" => 122,
        "f2" => 120,
        "f3" => 99,
        "f4" => 118,
        "f5" => 96,
        "f6" => 97,
        "f7" => 98,
        "f8" => 100,
        "f9" => 101,
        "f10" => 109,
        "f11" => 103,
        "f12" => 111,
        "a" => 0,
        "s" => 1,
        "d" => 2,
        "f" => 3,
        "h" => 4,
        "g" => 5,
        "z" => 6,
        "x" => 7,
        "c" => 8,
        "v" => 9,
        "b" => 11,
        "q" => 12,
        "w" => 13,
        "e" => 14,
        "r" => 15,
        "y" => 16,
        "t" => 17,
        "1" => 18,
        "2" => 19,
        "3" => 20,
        "4" => 21,
        "6" => 22,
        "5" => 23,
        "=" => 24,
        "9" => 25,
        "7" => 26,
        "-" => 27,
        "8" => 28,
        "0" => 29,
        "]" => 30,
        "o" => 31,
        "u" => 32,
        "[" => 33,
        "i" => 34,
        "p" => 35,
        "l" => 37,
        "j" => 38,
        "'" => 39,
        "k" => 40,
        ";" => 41,
        "\\" => 42,
        "," => 43,
        "/" => 44,
        "n" => 45,
        "m" => 46,
        "." => 47,
        "`" => 50,
        _ => return None,
    })
}

fn modifier_flag(name: &str) -> Option<u64> {
    Some(match name {
        "cmd" | "command" | "meta" | "super" => FLAG_COMMAND,
        "ctrl" | "control" => FLAG_CONTROL,
        "alt" | "option" => FLAG_ALT,
        "shift" => FLAG_SHIFT,
        _ => return None,
    })
}

/// A key combination like `["cmd", "shift", "p"]` as its key code and modifier flags.
pub fn parse_chord(keys: &[String]) -> Option<(u16, u64)> {
    let (mut flags, mut code) = (0u64, None);
    for raw in keys {
        let name = raw.trim().to_lowercase();
        if name.is_empty() {
            continue;
        }
        if let Some(flag) = modifier_flag(&name) {
            flags |= flag;
        } else {
            code = Some(key_code(&name)?);
        }
    }
    code.map(|c| (c, flags))
}

pub fn parse_key_string(raw: &str) -> Option<(u16, u64)> {
    parse_chord(&raw.split('+').map(str::to_string).collect::<Vec<_>>())
}

// ---- where input may go ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Target {
    pub pid: Option<i32>,
    pub window_id: Option<u32>,
}

impl Target {
    pub fn from_args(args: &Value) -> Target {
        Target { pid: args.get("pid").and_then(Value::as_i64).map(|p| p as i32), window_id: args.get("window_id").and_then(Value::as_u64).map(|w| w as u32) }
    }
}

/// Why input was not sent. The text is what the agent reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FocusError {
    NoTarget,
    NoWindow(String),
    WindowGone(u32),
    WrongOwner { window: u32, wanted: i32, found: i32 },
    Covered { app: String, title: String },
    NotFrontmost { app: String },
}

impl std::fmt::Display for FocusError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FocusError::NoTarget => f.write_str("Say which app or window the input is for (pid, and window_id when it has several windows): list_apps or get_desktop_state shows them. Nothing was sent."),
            FocusError::NoWindow(app) => write!(f, "{app} has no visible window, so nothing was sent. Open or unhide it first."),
            FocusError::WindowGone(id) => write!(f, "Window {id} is no longer on screen, so nothing was sent. Look at the desktop again."),
            FocusError::WrongOwner { window, wanted, found } => write!(f, "Window {window} belongs to app {found}, not app {wanted}, so nothing was sent."),
            FocusError::Covered { app, title } => write!(f, "Another window is in front at that point ({app}{}), so nothing was sent. Bring the target forward and look again.", if title.is_empty() { String::new() } else { format!(": “{title}”") }),
            FocusError::NotFrontmost { app } => write!(f, "{app} is not the app in front, so keys would go elsewhere and nothing was sent. Bring it forward first (launch_app does)."),
        }
    }
}

fn app_name(windows: &[WindowInfo], pid: i32) -> String {
    windows.iter().find(|w| w.pid == pid).map(|w| w.app.clone()).unwrap_or_else(|| format!("app {pid}"))
}

/// Whether input for `target` may be sent now. `point` is where a pointer event lands, in points; a key or scroll
/// passes `None` and needs the target's app to be the one in front. `windows` is what is on screen, front to back.
pub fn check_target(windows: &[WindowInfo], target: Target, point: Option<(f64, f64)>) -> Result<(), FocusError> {
    let on_screen = |w: &&WindowInfo| w.on_screen && w.layer == 0 && w.w > 0.0 && w.h > 0.0;
    let wanted_pid = match (target.window_id, target.pid) {
        (None, None) => return Err(FocusError::NoTarget),
        (Some(id), pid) => {
            let window = windows.iter().find(|w| w.id == id).filter(|w| w.on_screen).ok_or(FocusError::WindowGone(id))?;
            if let Some(pid) = pid.filter(|p| *p != window.pid) {
                return Err(FocusError::WrongOwner { window: id, wanted: pid, found: window.pid });
            }
            window.pid
        }
        (None, Some(pid)) => pid,
    };
    if !windows.iter().filter(on_screen).any(|w| w.pid == wanted_pid) {
        return Err(FocusError::NoWindow(app_name(windows, wanted_pid)));
    }
    match point {
        Some((px, py)) => {
            let front = windows.iter().filter(on_screen).find(|w| w.contains(px, py));
            match front {
                Some(w) if w.pid == wanted_pid && target.window_id.is_none_or(|id| id == w.id) => Ok(()),
                Some(w) => Err(FocusError::Covered { app: w.app.clone(), title: w.title.clone() }),
                None => Err(FocusError::Covered { app: "the desktop".into(), title: String::new() }),
            }
        }
        None => match windows.iter().find(on_screen) {
            Some(front) if front.pid == wanted_pid && target.window_id.is_none_or(|id| front.id == id) => Ok(()),
            Some(_) => Err(FocusError::NotFrontmost { app: app_name(windows, wanted_pid) }),
            None => Err(FocusError::NoWindow(app_name(windows, wanted_pid))),
        },
    }
}

/// A screenshot's pixel as the point on the screen it shows.
pub fn pixel_to_point(capture: &Capture, px: f64, py: f64) -> (f64, f64) {
    (capture.origin.0 + px / capture.scale, capture.origin.1 + py / capture.scale)
}

// ---- the tools ----

fn text(message: impl Into<String>) -> Value {
    json!({ "type": "text", "text": message.into() })
}

fn reply(parts: Vec<Value>, is_error: bool) -> Value {
    if is_error { json!({ "content": parts, "isError": true }) } else { json!({ "content": parts }) }
}

fn failure(message: impl Into<String>) -> Value {
    reply(vec![text(message)], true)
}

pub struct Driver {
    desktop: Arc<dyn Desktop>,
}

impl Driver {
    pub fn new(desktop: Arc<dyn Desktop>) -> Driver {
        Driver { desktop }
    }

    /// One desktop tool. A failure of the tool is an `isError` result, as the server reads Cua Driver's; only a call
    /// that cannot be made at all is an `Err`.
    pub fn call(&self, tool: &str, args: &Value, cancel: &CancelToken) -> CallResult {
        let result = match tool {
            "get_desktop_state" => self.desktop_state(),
            "list_apps" => self.list_apps(),
            "get_window_state" => self.window_state(args),
            "click" | "double_click" | "right_click" | "type_text" | "press_key" | "hotkey" | "scroll" | "launch_app" | "kill_app" => {
                if cancel.is_cancelled() {
                    return Err(CallError::new("Stopped by user", "ECANCELED"));
                }
                let done = self.act(tool, args, cancel);
                if cancel.is_cancelled() {
                    self.desktop.release_all();
                }
                done
            }
            other => failure(format!("Unsupported desktop tool: {other}")),
        };
        Ok(result)
    }

    fn desktop_state(&self) -> Value {
        match self.desktop.capture_display() {
            Err(e) => failure(e),
            Ok(shot) => {
                let windows = self.desktop.windows();
                let front = windows.iter().find(|w| w.on_screen && w.layer == 0).map(|w| w.id);
                let listing: Vec<String> = windows
                    .iter()
                    .filter(|w| w.on_screen && w.layer == 0)
                    .map(|w| {
                        format!(
                            "- window_id {}, pid {}: \"{}\" ({}) at ({}, {}), {}×{}{}",
                            w.id,
                            w.pid,
                            w.title,
                            w.app,
                            w.x as i64,
                            w.y as i64,
                            w.w as i64,
                            w.h as i64,
                            if Some(w.id) == front { " (active)" } else { "" }
                        )
                    })
                    .collect();
                let body = format!(
                    "The desktop, {}×{} (scale {}x); x and y in desktop_act are this screenshot's pixels.\nWindows:\n{}",
                    shot.width_px,
                    shot.height_px,
                    shot.scale,
                    if listing.is_empty() { "- none".to_string() } else { listing.join("\n") }
                );
                use base64::Engine as _;
                reply(
                    vec![json!({ "type": "image", "data": base64::engine::general_purpose::STANDARD.encode(&shot.png), "mimeType": "image/png" }), text(body)],
                    false,
                )
            }
        }
    }

    fn list_apps(&self) -> Value {
        let windows = self.desktop.windows();
        let lines: Vec<String> = self
            .desktop
            .apps()
            .into_iter()
            .map(|app| {
                let titles: Vec<String> =
                    windows.iter().filter(|w| w.pid == app.pid && w.on_screen && w.layer == 0).map(|w| format!("\"{}\"", w.title)).collect();
                format!("- {}, pid {}: {}", app.name, app.pid, if titles.is_empty() { "no visible windows".to_string() } else { titles.join(", ") })
            })
            .collect();
        reply(vec![text(if lines.is_empty() { "No GUI apps are open.".to_string() } else { format!("Apps:\n{}", lines.join("\n")) })], false)
    }

    fn window_state(&self, args: &Value) -> Value {
        let Some(pid) = args.get("pid").and_then(Value::as_i64) else { return failure("pid names the app: list_apps or desktop_look shows it.") };
        let query = args.get("query").and_then(Value::as_str).map(|q| q.trim().to_lowercase()).filter(|q| !q.is_empty());
        match self.desktop.ax_tree(pid as i32, args.get("title").and_then(Value::as_str)) {
            Err(e) => failure(e),
            Ok(tree) => {
                let lines: Vec<String> = tree
                    .elements
                    .iter()
                    .filter(|el| {
                        query
                            .as_ref()
                            .is_none_or(|q| format!("{} {} {}", el.role, el.name, el.value.clone().unwrap_or_default()).to_lowercase().contains(q.as_str()))
                    })
                    .map(|el| {
                        let value = el
                            .value
                            .as_ref()
                            .filter(|v| **v != el.name)
                            .map(|v| format!(" = \"{}\"", v.chars().take(200).collect::<String>()))
                            .unwrap_or_default();
                        let mut states = Vec::new();
                        if !el.enabled {
                            states.push("disabled");
                        }
                        if el.focused {
                            states.push("focused");
                        }
                        let states = if states.is_empty() { String::new() } else { format!(" ({})", states.join(", ")) };
                        format!(
                            "[{}] {} \"{}\"{value}{states} at ({}, {}) {}×{}",
                            el.index, el.role, el.name, el.x as i64, el.y as i64, el.w as i64, el.h as i64
                        )
                    })
                    .collect();
                let snapshot = format!("snap-{}", uuid::Uuid::new_v4().simple().to_string().chars().take(8).collect::<String>());
                let head = format!("Snapshot {snapshot}: \"{}\", pid {pid}. An element's token is {snapshot}:N.", tree.window_title);
                let tail = if tree.truncated { "\n(Truncated to the first 400 elements; pass a query to filter.)" } else { "" };
                reply(vec![text(format!("{head}\n{}{tail}", if lines.is_empty() { "No matching elements.".to_string() } else { lines.join("\n") }))], false)
            }
        }
    }

    fn act(&self, tool: &str, args: &Value, cancel: &CancelToken) -> Value {
        let target = Target::from_args(args);
        let guard = |point: Option<(f64, f64)>| check_target(&self.desktop.windows(), target, point).map_err(|e| failure(e.to_string()));
        match tool {
            "click" | "double_click" | "right_click" => {
                let (Some(px), Some(py)) = (args.get("x").and_then(Value::as_f64), args.get("y").and_then(Value::as_f64)) else {
                    return failure("click requires numeric x and y screenshot pixels.");
                };
                let shot = match self.desktop.capture_display() {
                    Ok(shot) => shot,
                    Err(e) => return failure(e),
                };
                let (x, y) = pixel_to_point(&shot, px, py);
                if let Err(refusal) = guard(Some((x, y))) {
                    return refusal;
                }
                let (button, count) = (if tool == "right_click" { Button::Right } else { Button::Left }, if tool == "double_click" { 2 } else { 1 });
                match self.desktop.click(x, y, button, count) {
                    Ok(()) => reply(vec![text(format!("{tool} at ({}, {}).", px as i64, py as i64))], false),
                    Err(e) => failure(e),
                }
            }
            "type_text" => {
                let Some(typed) = args.get("text").and_then(Value::as_str).filter(|t| !t.is_empty()) else {
                    return failure("type_text requires non-empty text.");
                };
                // in small pieces, each sent only if the target is still the app in front, so a window that
                // changes mid-sentence does not take the rest
                let chars: Vec<char> = typed.chars().collect();
                for piece in chars.chunks(16) {
                    if cancel.is_cancelled() {
                        self.desktop.release_all();
                        return failure("Stopped by user.");
                    }
                    if let Err(refusal) = guard(None) {
                        return refusal;
                    }
                    if let Err(e) = self.desktop.type_text(&piece.iter().collect::<String>()) {
                        return failure(e);
                    }
                }
                reply(vec![text(format!("Typed {} characters.", chars.len()))], false)
            }
            "press_key" | "hotkey" => {
                let keys: Vec<String> = if tool == "hotkey" {
                    args.get("keys").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default()
                } else {
                    args.get("key").and_then(Value::as_str).map(|k| k.split('+').map(str::to_string).collect()).unwrap_or_default()
                };
                let Some((code, flags)) = parse_chord(&keys) else {
                    return failure(if tool == "hotkey" { "Invalid hotkey combination." } else { "Unsupported or missing key name." });
                };
                if let Err(refusal) = guard(None) {
                    return refusal;
                }
                match self.desktop.key(code, flags) {
                    Ok(()) => reply(vec![text(format!("Pressed {}.", keys.join("+")))], false),
                    Err(e) => failure(e),
                }
            }
            "scroll" => {
                let direction = args.get("direction").and_then(Value::as_str).unwrap_or("down");
                let amount = (args.get("amount").and_then(Value::as_f64).unwrap_or(3.0).clamp(1.0, 50.0) * 40.0) as i32;
                let (dx, dy) = match direction {
                    "left" => (amount, 0),
                    "right" => (-amount, 0),
                    "up" => (0, amount),
                    _ => (0, -amount),
                };
                if let Err(refusal) = guard(None) {
                    return refusal;
                }
                match self.desktop.scroll(dx, dy) {
                    Ok(()) => reply(vec![text(format!("Scrolled {direction}."))], false),
                    Err(e) => failure(e),
                }
            }
            "launch_app" => {
                let urls: Vec<String> =
                    args.get("urls").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default();
                let name = args.get("name").and_then(Value::as_str).unwrap_or("");
                if name.is_empty() && urls.is_empty() {
                    return failure("App not found and no URLs provided.");
                }
                match self.desktop.launch_app(name, &urls) {
                    Ok(done) => reply(vec![text(done)], false),
                    Err(e) => failure(e),
                }
            }
            "kill_app" => {
                let Some(pid) = args.get("pid").and_then(Value::as_i64) else { return failure("kill_app requires pid.") };
                // only regular apps the person can see are ever asked to quit
                if !self.desktop.apps().iter().any(|a| a.pid as i64 == pid) {
                    return failure(format!("pid {pid} is not a regular GUI app on this desktop."));
                }
                match self.desktop.quit_app(pid as i32) {
                    Ok(done) => reply(vec![text(done)], false),
                    Err(e) => failure(e),
                }
            }
            _ => failure(format!("Unsupported desktop tool: {tool}")),
        }
    }
}

#[cfg(test)]
pub mod tests {
    use std::sync::Mutex;

    use super::*;

    pub fn window(id: u32, pid: i32, app: &str, x: f64, y: f64, w: f64, h: f64) -> WindowInfo {
        WindowInfo { id, pid, app: app.into(), title: format!("{app} window"), x, y, w, h, layer: 0, on_screen: true }
    }

    #[derive(Default)]
    pub struct Fake {
        pub windows: Mutex<Vec<WindowInfo>>,
        pub posted: Mutex<Vec<String>>,
        pub released: Mutex<u32>,
    }

    impl Desktop for Fake {
        fn capture_display(&self) -> Result<Capture, String> {
            Ok(Capture { png: vec![0x89, b'P', b'N', b'G'], width_px: 2000, height_px: 1000, scale: 2.0, origin: (0.0, 0.0) })
        }
        fn capture_window(&self, _: u32) -> Result<Capture, String> {
            self.capture_display()
        }
        fn windows(&self) -> Vec<WindowInfo> {
            self.windows.lock().unwrap().clone()
        }
        fn apps(&self) -> Vec<AppInfo> {
            vec![AppInfo { pid: 10, name: "Notes".into() }, AppInfo { pid: 20, name: "Mail".into() }]
        }
        fn ax_tree(&self, pid: i32, _: Option<&str>) -> Result<AxTree, String> {
            if pid == 99 {
                return Err("Accessibility permission is required.".into());
            }
            Ok(AxTree {
                window_title: "Untitled".into(),
                elements: vec![
                    AxElement {
                        index: 0,
                        role: "AXTextArea".into(),
                        name: "Body".into(),
                        value: Some("hello".into()),
                        enabled: true,
                        focused: true,
                        x: 10.0,
                        y: 20.0,
                        w: 300.0,
                        h: 200.0,
                    },
                    AxElement {
                        index: 1,
                        role: "AXButton".into(),
                        name: "Share".into(),
                        value: None,
                        enabled: false,
                        focused: false,
                        x: 0.0,
                        y: 0.0,
                        w: 40.0,
                        h: 20.0,
                    },
                ],
                truncated: false,
            })
        }
        fn click(&self, x: f64, y: f64, button: Button, count: u32) -> Result<(), String> {
            self.posted.lock().unwrap().push(format!("click {x},{y} {button:?} {count}"));
            Ok(())
        }
        fn key(&self, code: u16, flags: u64) -> Result<(), String> {
            self.posted.lock().unwrap().push(format!("key {code} {flags:#x}"));
            Ok(())
        }
        fn type_text(&self, text: &str) -> Result<(), String> {
            self.posted.lock().unwrap().push(format!("text {text}"));
            Ok(())
        }
        fn scroll(&self, dx: i32, dy: i32) -> Result<(), String> {
            self.posted.lock().unwrap().push(format!("scroll {dx},{dy}"));
            Ok(())
        }
        fn launch_app(&self, name: &str, _: &[String]) -> Result<String, String> {
            Ok(format!("Opened {name}, pid 1."))
        }
        fn quit_app(&self, pid: i32) -> Result<String, String> {
            Ok(format!("Requested termination for pid {pid}."))
        }
        fn release_all(&self) {
            *self.released.lock().unwrap() += 1;
        }
    }

    fn two_windows() -> Vec<WindowInfo> {
        // Mail is in front; Notes is behind it, partly
        vec![window(2, 20, "Mail", 100.0, 100.0, 400.0, 300.0), window(1, 10, "Notes", 0.0, 0.0, 600.0, 500.0)]
    }

    #[test]
    fn key_names_and_chords_are_read_like_the_swift_driver_reads_them() {
        assert_eq!(parse_key_string("return"), Some((36, 0)));
        assert_eq!(parse_key_string("cmd+shift+p"), Some((35, FLAG_COMMAND | FLAG_SHIFT)));
        assert_eq!(parse_chord(&["Ctrl".into(), "C".into()]), Some((8, FLAG_CONTROL)));
        assert_eq!(parse_chord(&["option".into(), "left".into()]), Some((123, FLAG_ALT)));
        assert_eq!(parse_key_string("cmd"), None, "modifiers alone are not a key");
        assert_eq!(parse_key_string("cmd+nonsense"), None);
        assert_eq!(parse_key_string(""), None);
    }

    #[test]
    fn a_click_needs_its_window_to_be_in_front_at_that_point() {
        let windows = two_windows();
        let notes = Target { pid: Some(10), window_id: Some(1) };
        // where Notes shows alone
        assert_eq!(check_target(&windows, notes, Some((50.0, 50.0))), Ok(()));
        // where Mail covers it
        assert_eq!(check_target(&windows, notes, Some((150.0, 150.0))), Err(FocusError::Covered { app: "Mail".into(), title: "Mail window".into() }));
        // the same point is right for Mail
        assert_eq!(check_target(&windows, Target { pid: Some(20), window_id: None }, Some((150.0, 150.0))), Ok(()));
        // a point on no window
        assert!(matches!(check_target(&windows, notes, Some((900.0, 900.0))), Err(FocusError::Covered { .. })));
    }

    #[test]
    fn a_window_that_is_gone_or_someone_elses_refuses_input() {
        let windows = two_windows();
        assert_eq!(check_target(&windows, Target { pid: None, window_id: Some(77) }, Some((1.0, 1.0))), Err(FocusError::WindowGone(77)));
        assert_eq!(
            check_target(&windows, Target { pid: Some(20), window_id: Some(1) }, Some((1.0, 1.0))),
            Err(FocusError::WrongOwner { window: 1, wanted: 20, found: 10 })
        );
        assert_eq!(check_target(&windows, Target::default(), None), Err(FocusError::NoTarget));
        let mut hidden = two_windows();
        hidden[1].on_screen = false;
        assert_eq!(check_target(&hidden, Target { pid: Some(10), window_id: Some(1) }, Some((1.0, 1.0))), Err(FocusError::WindowGone(1)));
        assert!(matches!(check_target(&hidden, Target { pid: Some(10), window_id: None }, None), Err(FocusError::NoWindow(_))));
        // an overlay (a menu, the dock) is not a window the input is for
        let mut overlay = two_windows();
        overlay[0].layer = 25;
        assert_eq!(check_target(&overlay, Target { pid: Some(10), window_id: None }, None), Ok(()), "the app in front among ordinary windows is Notes");
    }

    #[test]
    fn keys_go_only_to_the_app_in_front() {
        let windows = two_windows();
        assert_eq!(check_target(&windows, Target { pid: Some(20), window_id: None }, None), Ok(()));
        assert!(matches!(check_target(&windows, Target { pid: Some(10), window_id: None }, None), Err(FocusError::NotFrontmost { app }) if app == "Notes"));
        assert_eq!(check_target(&windows, Target { pid: Some(20), window_id: Some(2) }, None), Ok(()));
        assert!(check_target(&windows, Target { pid: Some(10), window_id: Some(1) }, None).is_err());
    }

    #[test]
    fn refusals_say_what_to_do_and_that_nothing_was_sent() {
        for error in [
            FocusError::NoTarget,
            FocusError::WindowGone(3),
            FocusError::Covered { app: "Mail".into(), title: String::new() },
            FocusError::NotFrontmost { app: "Notes".into() },
        ] {
            assert!(error.to_string().to_lowercase().contains("nothing was sent"), "{error}");
        }
    }

    #[test]
    fn screenshot_pixels_become_points_on_the_display() {
        let shot = Capture { png: vec![], width_px: 2880, height_px: 1800, scale: 2.0, origin: (100.0, 0.0) };
        assert_eq!(pixel_to_point(&shot, 400.0, 200.0), (300.0, 100.0));
    }

    fn driver() -> (Arc<Fake>, Driver) {
        let fake = Arc::new(Fake::default());
        *fake.windows.lock().unwrap() = two_windows();
        (fake.clone(), Driver::new(fake))
    }

    fn text_of(result: &Value) -> String {
        result["content"].as_array().unwrap().iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join("\n")
    }

    #[test]
    fn the_reads_describe_the_desktop_apps_and_a_windows_elements() {
        let (_f, d) = driver();
        let state = d.call("get_desktop_state", &json!({}), &CancelToken::new()).unwrap();
        assert_eq!(state["content"][0]["type"], "image");
        let body = text_of(&state);
        assert!(
            body.contains("2000×1000 (scale 2x)") && body.contains("window_id 2, pid 20: \"Mail window\" (Mail) at (100, 100), 400×300 (active)"),
            "{body}"
        );
        assert!(body.contains("window_id 1, pid 10") && !body.contains("pid 10: \"Notes window\" (Notes) at (0, 0), 600×500 (active)"));
        assert!(text_of(&d.call("list_apps", &json!({}), &CancelToken::new()).unwrap()).contains("- Notes, pid 10: \"Notes window\""));
        let tree = text_of(&d.call("get_window_state", &json!({ "pid": 10 }), &CancelToken::new()).unwrap());
        assert!(
            tree.contains("[0] AXTextArea \"Body\" = \"hello\" (focused) at (10, 20) 300×200") && tree.contains("[1] AXButton \"Share\" (disabled)"),
            "{tree}"
        );
        let filtered = text_of(&d.call("get_window_state", &json!({ "pid": 10, "query": "share" }), &CancelToken::new()).unwrap());
        assert!(filtered.contains("Share") && !filtered.contains("AXTextArea"));
        let denied = d.call("get_window_state", &json!({ "pid": 99 }), &CancelToken::new()).unwrap();
        assert_eq!(denied["isError"], true);
        assert_eq!(d.call("get_window_state", &json!({}), &CancelToken::new()).unwrap()["isError"], true);
    }

    #[test]
    fn a_click_lands_at_the_points_of_the_pixel_when_the_target_is_in_front() {
        let (fake, d) = driver();
        // pixel (300, 300) is point (150, 150), where Mail is in front
        let ok = d.call("click", &json!({ "x": 300, "y": 300, "pid": 20, "window_id": 2 }), &CancelToken::new()).unwrap();
        assert!(ok.get("isError").is_none(), "{ok}");
        assert_eq!(fake.posted.lock().unwrap().as_slice(), ["click 150,150 Left 1"]);
        // aimed at Notes at the same place: refused, nothing posted
        let refused = d.call("click", &json!({ "x": 300, "y": 300, "pid": 10, "window_id": 1 }), &CancelToken::new()).unwrap();
        assert_eq!(refused["isError"], true);
        assert!(text_of(&refused).contains("Another window is in front"));
        assert_eq!(fake.posted.lock().unwrap().len(), 1);
        d.call("right_click", &json!({ "x": 300, "y": 300, "pid": 20 }), &CancelToken::new()).unwrap();
        d.call("double_click", &json!({ "x": 300, "y": 300, "pid": 20 }), &CancelToken::new()).unwrap();
        assert_eq!(fake.posted.lock().unwrap()[1..], ["click 150,150 Right 1", "click 150,150 Left 2"]);
    }

    #[test]
    fn input_with_no_target_is_refused() {
        let (fake, d) = driver();
        for (tool, args) in [
            ("click", json!({ "x": 1, "y": 1 })),
            ("type_text", json!({ "text": "hi" })),
            ("press_key", json!({ "key": "return" })),
            ("hotkey", json!({ "keys": ["cmd", "c"] })),
            ("scroll", json!({})),
        ] {
            let r = d.call(tool, &args, &CancelToken::new()).unwrap();
            assert_eq!(r["isError"], true, "{tool}");
            assert!(text_of(&r).contains("Say which app or window"), "{tool}");
        }
        assert!(fake.posted.lock().unwrap().is_empty());
    }

    #[test]
    fn typing_keys_and_scrolling_go_to_the_app_in_front_and_not_to_another() {
        let (fake, d) = driver();
        let mail = |extra: Value| {
            let mut args = json!({ "pid": 20 });
            args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            args
        };
        assert!(
            d.call("type_text", &mail(json!({ "text": "hello there, this is longer than one piece" })), &CancelToken::new()).unwrap().get("isError").is_none()
        );
        let typed: Vec<String> = fake.posted.lock().unwrap().iter().filter_map(|p| p.strip_prefix("text ").map(str::to_string)).collect();
        assert!(typed.len() >= 3 && typed.iter().all(|t| t.chars().count() <= 16) && typed.concat() == "hello there, this is longer than one piece");
        d.call("hotkey", &mail(json!({ "keys": ["cmd", "shift", "p"] })), &CancelToken::new()).unwrap();
        d.call("press_key", &mail(json!({ "key": "esc" })), &CancelToken::new()).unwrap();
        d.call("scroll", &mail(json!({ "direction": "up", "amount": 2 })), &CancelToken::new()).unwrap();
        let posted = fake.posted.lock().unwrap().clone();
        assert!(
            posted.contains(&"key 35 0x120000".to_string()) && posted.contains(&"key 53 0x0".to_string()) && posted.contains(&"scroll 0,80".to_string()),
            "{posted:?}"
        );
        // aimed at Notes, which is behind Mail
        let before = posted.len();
        let r = d.call("type_text", &json!({ "pid": 10, "text": "secret" }), &CancelToken::new()).unwrap();
        assert!(text_of(&r).contains("Notes is not the app in front"));
        assert_eq!(fake.posted.lock().unwrap().len(), before);
    }

    #[test]
    fn a_window_that_changes_mid_sentence_takes_no_more_of_it() {
        let fake = Arc::new(Fake::default());
        *fake.windows.lock().unwrap() = two_windows();
        struct Swap(Arc<Fake>);
        impl Desktop for Swap {
            fn capture_display(&self) -> Result<Capture, String> {
                self.0.capture_display()
            }
            fn capture_window(&self, id: u32) -> Result<Capture, String> {
                self.0.capture_window(id)
            }
            fn windows(&self) -> Vec<WindowInfo> {
                self.0.windows()
            }
            fn apps(&self) -> Vec<AppInfo> {
                self.0.apps()
            }
            fn ax_tree(&self, p: i32, t: Option<&str>) -> Result<AxTree, String> {
                self.0.ax_tree(p, t)
            }
            fn click(&self, x: f64, y: f64, b: Button, c: u32) -> Result<(), String> {
                self.0.click(x, y, b, c)
            }
            fn key(&self, code: u16, flags: u64) -> Result<(), String> {
                self.0.key(code, flags)
            }
            fn type_text(&self, text: &str) -> Result<(), String> {
                self.0.type_text(text)?;
                // after the first piece, Notes comes to the front
                *self.0.windows.lock().unwrap() = vec![window(1, 10, "Notes", 0.0, 0.0, 600.0, 500.0), window(2, 20, "Mail", 100.0, 100.0, 400.0, 300.0)];
                Ok(())
            }
            fn scroll(&self, dx: i32, dy: i32) -> Result<(), String> {
                self.0.scroll(dx, dy)
            }
            fn launch_app(&self, n: &str, u: &[String]) -> Result<String, String> {
                self.0.launch_app(n, u)
            }
            fn quit_app(&self, p: i32) -> Result<String, String> {
                self.0.quit_app(p)
            }
            fn release_all(&self) {
                self.0.release_all()
            }
        }
        let d = Driver::new(Arc::new(Swap(fake.clone())));
        let r = d.call("type_text", &json!({ "pid": 20, "text": "a".repeat(100) }), &CancelToken::new()).unwrap();
        assert_eq!(r["isError"], true);
        assert_eq!(fake.posted.lock().unwrap().len(), 1, "only the first piece was typed");
    }

    #[test]
    fn a_cancelled_call_sends_nothing_and_lets_go_of_what_is_held() {
        let (fake, d) = driver();
        let cancel = CancelToken::new();
        cancel.cancel();
        assert_eq!(d.call("click", &json!({ "x": 1, "y": 1, "pid": 20 }), &cancel).unwrap_err().code.as_deref(), Some("ECANCELED"));
        assert!(fake.posted.lock().unwrap().is_empty());
        // a call cancelled after it began sends no more
        let live = CancelToken::new();
        let r = d.call("hotkey", &json!({ "keys": ["cmd", "c"], "pid": 20 }), &live).unwrap();
        assert!(r.get("isError").is_none());
        live.cancel();
        let r = d.call("type_text", &json!({ "pid": 20, "text": "late" }), &live).unwrap_err();
        assert_eq!(r.code.as_deref(), Some("ECANCELED"));
    }

    #[test]
    fn launch_and_quit_are_bounded_to_what_is_asked_and_what_is_a_regular_app() {
        let (_f, d) = driver();
        assert!(text_of(&d.call("launch_app", &json!({ "name": "Notes" }), &CancelToken::new()).unwrap()).starts_with("Opened Notes"));
        assert_eq!(d.call("launch_app", &json!({}), &CancelToken::new()).unwrap()["isError"], true);
        assert!(text_of(&d.call("kill_app", &json!({ "pid": 20 }), &CancelToken::new()).unwrap()).contains("Requested termination"));
        let refused = d.call("kill_app", &json!({ "pid": 1 }), &CancelToken::new()).unwrap();
        assert!(refused["isError"] == true && text_of(&refused).contains("not a regular GUI app"));
        assert_eq!(d.call("nonsense", &json!({}), &CancelToken::new()).unwrap()["isError"], true);
    }
}
