//! What differs between operating systems, kept thin: the permission checks, the screen, the windows and the accessibility tree, and raw mouse
//! and keyboard events. Everything that decides whether an event may be sent (is the target window still there, still in front, is the point
//! really on it, are modifier keys let go when the work stops) is here, in code that is the same everywhere and is tested without a desktop.

#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "macos")]
pub mod macos;

use std::sync::Arc;

use serde_json::{Value, json};

use crate::control::CancelToken;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlatformError {
    /// This computer or build cannot do it.
    Unsupported(String),
    /// The operating system has not been told to allow it. The pane names where the person can.
    Permission(Pane, String),
    /// The window an event was meant for is gone, hidden, covered or not in front, so nothing was sent.
    Target(String),
    Failed(String),
}

impl std::fmt::Display for PlatformError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PlatformError::Unsupported(m) | PlatformError::Permission(_, m) | PlatformError::Target(m) | PlatformError::Failed(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for PlatformError {}

impl PlatformError {
    pub fn code(&self) -> &'static str {
        match self {
            PlatformError::Unsupported(_) => "ENOSYS",
            PlatformError::Permission(..) => "EACCES",
            PlatformError::Target(_) => "ETARGET",
            PlatformError::Failed(_) => "EIO",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pane {
    ScreenRecording,
    Accessibility,
}

/// Where System Settings opens for a permission, as a deep link `open` takes.
pub fn settings_url(pane: Pane) -> &'static str {
    match pane {
        Pane::ScreenRecording => "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        Pane::Accessibility => "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PermissionSnapshot {
    pub screen_recording: bool,
    pub accessibility: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    pub fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x < self.x + self.w && y >= self.y && y < self.y + self.h
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct WindowInfo {
    pub id: u32,
    pub pid: i32,
    pub owner: String,
    pub title: String,
    /// 0 is an ordinary window; menus, the Dock and overlays are above it.
    pub layer: i32,
    pub bounds: Rect,
}

impl WindowInfo {
    pub fn to_json(&self) -> Value {
        json!({ "window_id": self.id, "pid": self.pid, "app": self.owner, "title": self.title, "layer": self.layer, "x": self.bounds.x, "y": self.bounds.y, "w": self.bounds.w, "h": self.bounds.h })
    }
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct AxNode {
    pub role: String,
    pub title: String,
    pub value: String,
    pub position: Option<(f64, f64)>,
    pub size: Option<(f64, f64)>,
    pub children: Vec<AxNode>,
}

/// The tree as numbered elements, depth first, cut at `max` of them.
pub fn flatten_tree(root: &AxNode, max: usize) -> Value {
    fn walk(node: &AxNode, depth: usize, max: usize, out: &mut Vec<Value>, truncated: &mut bool) {
        if out.len() >= max {
            *truncated = true;
            return;
        }
        let mut element = json!({ "index": out.len(), "depth": depth, "role": node.role });
        for (key, text) in [("title", &node.title), ("value", &node.value)] {
            if !text.is_empty() {
                element[key] = json!(text);
            }
        }
        if let (Some((x, y)), Some((w, h))) = (node.position, node.size) {
            element["x"] = json!(x);
            element["y"] = json!(y);
            element["w"] = json!(w);
            element["h"] = json!(h);
        }
        out.push(element);
        for child in &node.children {
            walk(child, depth + 1, max, out, truncated);
        }
    }
    let (mut elements, mut truncated) = (Vec::new(), false);
    walk(root, 0, max, &mut elements, &mut truncated);
    json!({ "elements": elements, "truncated": truncated })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Right,
}

pub const MOD_SHIFT: u32 = 1;
pub const MOD_CONTROL: u32 = 2;
pub const MOD_ALT: u32 = 4;
pub const MOD_COMMAND: u32 = 8;

/// A modifier key as the keyboard has it: the virtual key code it is, and the flag it sets while it is down.
pub const MODIFIER_KEYS: [(u32, u16, &str); 4] = [(MOD_COMMAND, 55, "cmd"), (MOD_SHIFT, 56, "shift"), (MOD_ALT, 58, "alt"), (MOD_CONTROL, 59, "ctrl")];

pub fn parse_modifier(name: &str) -> Option<u32> {
    match name.to_ascii_lowercase().as_str() {
        "cmd" | "command" | "super" | "meta" | "win" => Some(MOD_COMMAND),
        "shift" => Some(MOD_SHIFT),
        "alt" | "option" => Some(MOD_ALT),
        "ctrl" | "control" => Some(MOD_CONTROL),
        _ => None,
    }
}

/// The macOS virtual key code for a key name (ANSI layout), for the keys agents press by name.
pub fn keycode_for(name: &str) -> Option<u16> {
    let lower = name.to_ascii_lowercase();
    let code = match lower.as_str() {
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
        "enter" | "return" => 36,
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
        "tab" => 48,
        "space" | " " => 49,
        "`" => 50,
        "backspace" | "delete" => 51,
        "esc" | "escape" => 53,
        "forwarddelete" | "del" => 117,
        "home" => 115,
        "end" => 119,
        "pageup" | "page_up" => 116,
        "pagedown" | "page_down" => 121,
        "left" => 123,
        "right" => 124,
        "down" => 125,
        "up" => 126,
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
        _ => return None,
    };
    Some(code)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseEvent {
    Move,
    Down(MouseButton),
    Up(MouseButton),
}

/// The operating system, as little of it as the engine needs. Events are raw: the checks that make them safe are [`Desktop`]'s.
pub trait Platform: Send + Sync {
    fn name(&self) -> &'static str;
    /// Whether this computer has a desktop the engine can read and drive at all.
    fn desktop_supported(&self) -> bool;
    fn permissions(&self) -> PermissionSnapshot;
    fn open_settings(&self, pane: Pane) -> Result<(), PlatformError>;
    fn screenshot_png(&self) -> Result<Vec<u8>, PlatformError>;
    /// The windows on screen, in front-to-back order.
    fn windows(&self) -> Result<Vec<WindowInfo>, PlatformError>;
    fn accessibility_tree(&self, pid: i32, max_nodes: usize) -> Result<AxNode, PlatformError>;
    fn post_mouse(&self, event: MouseEvent, x: f64, y: f64, click_count: u32) -> Result<(), PlatformError>;
    /// A key going down or up, with the modifier flags (`MOD_*`) that hold while it does.
    fn post_key(&self, code: u16, down: bool, modifiers: u32) -> Result<(), PlatformError>;
    fn post_text(&self, text: &str) -> Result<(), PlatformError>;
}

/// The window an event is for. Naming the process alone is not enough: the window must be that process's, on screen, and in front.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Target {
    pub pid: i32,
    pub window_id: u32,
}

/// Why an event was not sent to a window, if it must not be.
pub fn verify_target(windows: &[WindowInfo], target: Target, at: Option<(f64, f64)>) -> Result<(), PlatformError> {
    let window = windows
        .iter()
        .find(|w| w.id == target.window_id)
        .ok_or_else(|| PlatformError::Target(format!("Window {} is not on screen any more.", target.window_id)))?;
    if window.pid != target.pid {
        return Err(PlatformError::Target(format!("Window {} belongs to another app (pid {}), not pid {}.", window.id, window.pid, target.pid)));
    }
    match at {
        // A click lands on whatever is topmost at the point: that must be the target window.
        Some((x, y)) => {
            let top = windows.iter().find(|w| w.bounds.contains(x, y)).ok_or_else(|| PlatformError::Target(format!("Nothing is at ({x}, {y}).")))?;
            if top.id != target.window_id {
                return Err(PlatformError::Target(format!("Window {} is covering ({x}, {y}); the target is window {}.", top.id, target.window_id)));
            }
        }
        // Keys go to the frontmost ordinary window's app: that must be the target's.
        None => {
            let front = windows.iter().find(|w| w.layer == 0).ok_or_else(|| PlatformError::Target("No window is in front.".into()))?;
            if front.pid != target.pid {
                return Err(PlatformError::Target(format!("{} is in front, not the target app.", front.owner)));
            }
        }
    }
    Ok(())
}

/// Input to one window, with every check made again before every event, and everything let go when it stops.
pub struct Desktop {
    platform: Arc<dyn Platform>,
}

/// What is held down right now. When it goes out of scope, because the work finished, failed or was cancelled, every key and button it holds is released.
struct Held<'a> {
    platform: &'a dyn Platform,
    modifiers: u32,
    buttons: Vec<MouseButton>,
    at: (f64, f64),
}

impl Drop for Held<'_> {
    fn drop(&mut self) {
        for button in std::mem::take(&mut self.buttons) {
            let _ = self.platform.post_mouse(MouseEvent::Up(button), self.at.0, self.at.1, 1);
        }
        // Each modifier is let go, last pressed first, with the flags that remain.
        let mut remaining = self.modifiers;
        for (flag, code, _) in MODIFIER_KEYS.iter().rev() {
            if remaining & flag != 0 {
                remaining &= !flag;
                let _ = self.platform.post_key(*code, false, remaining);
            }
        }
        self.modifiers = 0;
    }
}

impl Desktop {
    pub fn new(platform: Arc<dyn Platform>) -> Desktop {
        Desktop { platform }
    }

    fn check(&self, target: Target, at: Option<(f64, f64)>, cancel: &CancelToken) -> Result<(), PlatformError> {
        if cancel.is_cancelled() {
            return Err(PlatformError::Failed("The action was cancelled.".into()));
        }
        verify_target(&self.platform.windows()?, target, at)
    }

    pub fn click(&self, target: Target, x: f64, y: f64, button: MouseButton, count: u32, cancel: &CancelToken) -> Result<(), PlatformError> {
        self.check(target, Some((x, y)), cancel)?;
        let mut held = Held { platform: &*self.platform, modifiers: 0, buttons: vec![], at: (x, y) };
        self.platform.post_mouse(MouseEvent::Move, x, y, 0)?;
        for n in 1..=count.clamp(1, 3) {
            // The target is checked again before every press: something may have come in front since the last event.
            self.check(target, Some((x, y)), cancel)?;
            self.platform.post_mouse(MouseEvent::Down(button), x, y, n)?;
            held.buttons.push(button);
            self.platform.post_mouse(MouseEvent::Up(button), x, y, n)?;
            held.buttons.pop();
        }
        Ok(())
    }

    pub fn type_text(&self, target: Target, text: &str, cancel: &CancelToken) -> Result<(), PlatformError> {
        for chunk in text.chars().collect::<Vec<_>>().chunks(20) {
            self.check(target, None, cancel)?;
            self.platform.post_text(&chunk.iter().collect::<String>())?;
        }
        Ok(())
    }

    /// Presses a key with modifiers: the modifiers go down, the key goes down and up, the modifiers come up, however it ends.
    pub fn press_key(&self, target: Target, key: &str, modifiers: u32, cancel: &CancelToken) -> Result<(), PlatformError> {
        let code = keycode_for(key).ok_or_else(|| PlatformError::Failed(format!("{key} is not a key this computer knows by name.")))?;
        self.check(target, None, cancel)?;
        let mut held = Held { platform: &*self.platform, modifiers: 0, buttons: vec![], at: (0.0, 0.0) };
        for (flag, modifier_code, _) in MODIFIER_KEYS {
            if modifiers & flag != 0 {
                held.modifiers |= flag;
                self.platform.post_key(modifier_code, true, held.modifiers)?;
            }
        }
        self.check(target, None, cancel)?;
        self.platform.post_key(code, true, modifiers)?;
        self.platform.post_key(code, false, modifiers)?;
        Ok(())
    }
}

/// The platform this build runs on.
pub fn system() -> Arc<dyn Platform> {
    #[cfg(target_os = "macos")]
    {
        Arc::new(macos::MacPlatform)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Arc::new(linux::LinuxPlatform)
    }
}

#[cfg(test)]
pub(crate) mod fake {
    use super::*;
    use std::sync::Mutex;

    /// Called after each event with the count so far.
    pub type AfterEvent = Box<dyn FnMut(&FakePlatform, usize) + Send>;

    /// A desktop that records what it is sent, with windows the test arranges.
    pub struct FakePlatform {
        pub windows: Mutex<Vec<WindowInfo>>,
        pub log: Mutex<Vec<String>>,
        /// Called after each event, so a test can change the desktop in the middle of an action.
        pub after_event: Mutex<Option<AfterEvent>>,
    }

    impl FakePlatform {
        pub fn new(windows: Vec<WindowInfo>) -> Arc<FakePlatform> {
            Arc::new(FakePlatform { windows: Mutex::new(windows), log: Mutex::new(vec![]), after_event: Mutex::new(None) })
        }
        pub fn log(&self) -> Vec<String> {
            self.log.lock().unwrap().clone()
        }
        fn record(&self, line: String) {
            let count = {
                let mut log = self.log.lock().unwrap();
                log.push(line);
                log.len()
            };
            if let Some(hook) = self.after_event.lock().unwrap().as_mut() {
                hook(self, count);
            }
        }
    }

    pub fn window(id: u32, pid: i32, layer: i32, x: f64, y: f64, w: f64, h: f64) -> WindowInfo {
        WindowInfo { id, pid, owner: format!("App{pid}"), title: format!("Window {id}"), layer, bounds: Rect { x, y, w, h } }
    }

    impl Platform for FakePlatform {
        fn name(&self) -> &'static str {
            "fake"
        }
        fn desktop_supported(&self) -> bool {
            true
        }
        fn permissions(&self) -> PermissionSnapshot {
            PermissionSnapshot { screen_recording: true, accessibility: true }
        }
        fn open_settings(&self, pane: Pane) -> Result<(), PlatformError> {
            self.record(format!("settings {}", settings_url(pane)));
            Ok(())
        }
        fn screenshot_png(&self) -> Result<Vec<u8>, PlatformError> {
            Ok(vec![0x89, b'P', b'N', b'G'])
        }
        fn windows(&self) -> Result<Vec<WindowInfo>, PlatformError> {
            Ok(self.windows.lock().unwrap().clone())
        }
        fn accessibility_tree(&self, pid: i32, _: usize) -> Result<AxNode, PlatformError> {
            Ok(AxNode {
                role: "AXApplication".into(),
                title: format!("App{pid}"),
                children: vec![AxNode {
                    role: "AXButton".into(),
                    title: "Go".into(),
                    position: Some((10.0, 20.0)),
                    size: Some((30.0, 8.0)),
                    ..AxNode::default()
                }],
                ..AxNode::default()
            })
        }
        fn post_mouse(&self, event: MouseEvent, x: f64, y: f64, click_count: u32) -> Result<(), PlatformError> {
            self.record(format!("mouse {event:?} {x},{y} x{click_count}"));
            Ok(())
        }
        fn post_key(&self, code: u16, down: bool, modifiers: u32) -> Result<(), PlatformError> {
            self.record(format!("key {code} {} mods={modifiers}", if down { "down" } else { "up" }));
            Ok(())
        }
        fn post_text(&self, text: &str) -> Result<(), PlatformError> {
            self.record(format!("text {text}"));
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake::*;
    use super::*;

    fn arranged() -> Arc<FakePlatform> {
        // Front to back: a menu bar item (layer 25), the Notes window over part of Safari's, then Safari's.
        FakePlatform::new(vec![
            window(9, 100, 25, 0.0, 0.0, 800.0, 24.0),
            window(2, 200, 0, 300.0, 100.0, 300.0, 300.0),
            window(1, 100, 0, 0.0, 24.0, 800.0, 600.0),
        ])
    }

    const SAFARI: Target = Target { pid: 100, window_id: 1 };
    const NOTES: Target = Target { pid: 200, window_id: 2 };

    #[test]
    fn a_click_needs_the_target_window_to_be_the_one_at_the_point() {
        let windows = arranged().windows().unwrap();
        assert!(verify_target(&windows, SAFARI, Some((50.0, 300.0))).is_ok());
        assert!(verify_target(&windows, NOTES, Some((400.0, 200.0))).is_ok());
        let covered = verify_target(&windows, SAFARI, Some((400.0, 200.0))).unwrap_err();
        assert_eq!(covered.code(), "ETARGET");
        assert!(covered.to_string().contains("Window 2 is covering"), "{covered}");
        assert!(verify_target(&windows, SAFARI, Some((5.0, 5.0))).is_err(), "the menu bar is over the top of the window");
        assert!(verify_target(&windows, SAFARI, Some((5000.0, 5.0))).is_err(), "nothing there");
    }

    #[test]
    fn a_window_that_is_gone_or_another_apps_is_refused() {
        let windows = arranged().windows().unwrap();
        assert!(verify_target(&windows, Target { pid: 100, window_id: 77 }, None).unwrap_err().to_string().contains("not on screen"));
        assert!(verify_target(&windows, Target { pid: 999, window_id: 1 }, None).unwrap_err().to_string().contains("another app"));
    }

    #[test]
    fn keys_go_to_the_frontmost_ordinary_windows_app() {
        let windows = arranged().windows().unwrap();
        assert!(verify_target(&windows, NOTES, None).is_ok(), "Notes is the frontmost ordinary window (the menu bar's layer does not count)");
        let behind = verify_target(&windows, SAFARI, None).unwrap_err();
        assert!(behind.to_string().contains("App200 is in front"), "{behind}");
        assert!(verify_target(&[], SAFARI, None).is_err());
    }

    #[test]
    fn a_click_moves_presses_and_releases_with_the_count() {
        let p = arranged();
        let desktop = Desktop::new(p.clone());
        desktop.click(SAFARI, 50.0, 300.0, MouseButton::Left, 2, &CancelToken::new()).unwrap();
        assert_eq!(
            p.log(),
            ["mouse Move 50,300 x0", "mouse Down(Left) 50,300 x1", "mouse Up(Left) 50,300 x1", "mouse Down(Left) 50,300 x2", "mouse Up(Left) 50,300 x2"]
        );
    }

    #[test]
    fn a_click_that_lands_somewhere_else_sends_nothing() {
        let p = arranged();
        let err = Desktop::new(p.clone()).click(SAFARI, 400.0, 200.0, MouseButton::Left, 1, &CancelToken::new()).unwrap_err();
        assert_eq!(err.code(), "ETARGET");
        assert!(p.log().is_empty(), "no event was sent: {:?}", p.log());
    }

    #[test]
    fn a_window_that_comes_in_front_mid_click_stops_the_rest_and_lets_go_of_the_button() {
        let p = arranged();
        // After the first press and release, something covers the point.
        *p.after_event.lock().unwrap() = Some(Box::new(|platform, count| {
            if count == 3 {
                platform.windows.lock().unwrap().insert(0, window(50, 300, 0, 0.0, 0.0, 800.0, 600.0));
            }
        }));
        let err = Desktop::new(p.clone()).click(SAFARI, 50.0, 300.0, MouseButton::Left, 2, &CancelToken::new()).unwrap_err();
        assert_eq!(err.code(), "ETARGET");
        let log = p.log();
        assert_eq!(log.len(), 3, "the second press was not sent: {log:?}");
        assert_eq!(log.iter().filter(|l| l.contains("Down")).count(), 1);
    }

    #[test]
    fn typing_is_checked_before_every_chunk() {
        let p = FakePlatform::new(vec![window(1, 100, 0, 0.0, 0.0, 100.0, 100.0)]);
        *p.after_event.lock().unwrap() = Some(Box::new(|platform, count| {
            if count == 1 {
                platform.windows.lock().unwrap().insert(0, window(2, 200, 0, 0.0, 0.0, 100.0, 100.0));
            }
        }));
        let text = "a".repeat(45);
        let err = Desktop::new(p.clone()).type_text(Target { pid: 100, window_id: 1 }, &text, &CancelToken::new()).unwrap_err();
        assert_eq!(err.code(), "ETARGET");
        assert_eq!(p.log(), [format!("text {}", "a".repeat(20))], "20 characters went, then the app in front changed");
    }

    #[test]
    fn a_hotkey_presses_modifiers_in_order_and_lets_them_go() {
        let p = FakePlatform::new(vec![window(1, 100, 0, 0.0, 0.0, 100.0, 100.0)]);
        Desktop::new(p.clone()).press_key(Target { pid: 100, window_id: 1 }, "c", MOD_COMMAND | MOD_SHIFT, &CancelToken::new()).unwrap();
        assert_eq!(
            p.log(),
            ["key 55 down mods=8", "key 56 down mods=9", "key 8 down mods=9", "key 8 up mods=9", "key 56 up mods=8", "key 55 up mods=0"],
            "the last modifier pressed is the first let go, each with the flags that still hold"
        );
        let p = FakePlatform::new(vec![window(1, 100, 0, 0.0, 0.0, 100.0, 100.0)]);
        assert!(Desktop::new(p.clone()).press_key(Target { pid: 100, window_id: 1 }, "notakey", 0, &CancelToken::new()).is_err());
        assert!(p.log().is_empty());
    }

    #[test]
    fn cancelling_or_losing_the_target_in_a_hotkey_still_releases_every_modifier() {
        let p = FakePlatform::new(vec![window(1, 100, 0, 0.0, 0.0, 100.0, 100.0)]);
        // The window goes away after the modifiers are down.
        *p.after_event.lock().unwrap() = Some(Box::new(|platform, count| {
            if count == 2 {
                platform.windows.lock().unwrap().clear();
            }
        }));
        let err = Desktop::new(p.clone()).press_key(Target { pid: 100, window_id: 1 }, "v", MOD_COMMAND | MOD_CONTROL, &CancelToken::new()).unwrap_err();
        assert_eq!(err.code(), "ETARGET");
        let log = p.log();
        assert_eq!(&log[..2], ["key 55 down mods=8", "key 59 down mods=10"]);
        assert_eq!(&log[2..], ["key 59 up mods=8", "key 55 up mods=0"], "both were let go, though the key itself was never pressed: {log:?}");

        let p = FakePlatform::new(vec![window(1, 100, 0, 0.0, 0.0, 100.0, 100.0)]);
        let cancel = CancelToken::new();
        cancel.cancel();
        assert!(Desktop::new(p.clone()).press_key(Target { pid: 100, window_id: 1 }, "a", MOD_SHIFT, &cancel).is_err());
        assert!(p.log().is_empty(), "a cancelled action sends nothing at all");
    }

    #[test]
    fn the_tree_is_numbered_depth_first_and_cut() {
        let tree = AxNode {
            role: "AXWindow".into(),
            title: "Main".into(),
            children: vec![
                AxNode { role: "AXButton".into(), title: "OK".into(), position: Some((1.0, 2.0)), size: Some((3.0, 4.0)), ..AxNode::default() },
                AxNode {
                    role: "AXGroup".into(),
                    children: vec![AxNode { role: "AXTextField".into(), value: "hi".into(), ..AxNode::default() }],
                    ..AxNode::default()
                },
            ],
            ..AxNode::default()
        };
        let flat = flatten_tree(&tree, 10);
        assert_eq!(flat["truncated"], false);
        let roles: Vec<&str> = flat["elements"].as_array().unwrap().iter().map(|e| e["role"].as_str().unwrap()).collect();
        assert_eq!(roles, ["AXWindow", "AXButton", "AXGroup", "AXTextField"]);
        assert_eq!(flat["elements"][1], json!({ "index": 1, "depth": 1, "role": "AXButton", "title": "OK", "x": 1.0, "y": 2.0, "w": 3.0, "h": 4.0 }));
        assert_eq!(flat["elements"][3]["value"], "hi");
        let cut = flatten_tree(&tree, 2);
        assert_eq!(cut["truncated"], true);
        assert_eq!(cut["elements"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn settings_links_open_the_right_privacy_panes_and_keys_have_codes() {
        assert!(settings_url(Pane::ScreenRecording).ends_with("Privacy_ScreenCapture"));
        assert!(settings_url(Pane::Accessibility).ends_with("Privacy_Accessibility"));
        assert_eq!(
            (keycode_for("Return"), keycode_for("a"), keycode_for("Escape"), keycode_for("f12"), keycode_for("nope")),
            (Some(36), Some(0), Some(53), Some(111), None)
        );
        assert_eq!((parse_modifier("Option"), parse_modifier("Cmd"), parse_modifier("x")), (Some(MOD_ALT), Some(MOD_COMMAND), None));
    }

    #[test]
    fn this_platform_says_what_it_can_do() {
        let platform = system();
        if cfg!(target_os = "linux") {
            assert!(!platform.desktop_supported());
            assert_eq!(platform.screenshot_png().unwrap_err().code(), "ENOSYS");
            assert_eq!(platform.open_settings(Pane::Accessibility).unwrap_err().code(), "ENOSYS");
            assert_eq!(platform.permissions(), PermissionSnapshot { screen_recording: true, accessibility: true });
        }
    }
}
