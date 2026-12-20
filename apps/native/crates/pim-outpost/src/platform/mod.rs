//! What differs by operating system, kept thin: whether the system lets this process see and drive the desktop, where the browser is,
//! and the desktop itself. Everything else in the engine is the same on every platform.
//!
//! A [`Platform`] is injected into the engine, so tests supply their own and never ask the host about permissions or open its
//! Keychain.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Value, json};

use crate::control::{CancelToken, OsKind, Permissions};
use crate::error::CallResult;

#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "macos")]
pub mod macos;

/// A pane of System Settings that holds a permission this Outpost needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettingsPane {
    ScreenRecording,
    Accessibility,
    AppManagement,
}

impl SettingsPane {
    /// The address that opens the pane.
    pub fn url(self) -> &'static str {
        match self {
            SettingsPane::ScreenRecording => "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
            SettingsPane::Accessibility => "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
            SettingsPane::AppManagement => "x-apple.systempreferences:com.apple.preference.security?Privacy_AppManagement",
        }
    }
}

/// The desktop of this computer, as the `driver` call uses it (`get_desktop_state`, `list_apps`, `get_window_state`, `click`,
/// `type_text`, `press_key`, `hotkey`, `scroll`, ...). The answer is the shape the space reads: `{ content: [text and image parts], isError }`.
pub trait Desktop: Send + Sync {
    fn call(&self, tool: &str, args: &Value, cancel: &CancelToken) -> CallResult<Value>;
}

pub trait Platform: Send + Sync {
    fn os(&self) -> OsKind;
    /// What the system lets this process do now. It only looks: nothing here asks the person anything.
    fn permissions(&self) -> Permissions;
    /// Opens the System Settings pane for a permission.
    fn open_settings(&self, pane: SettingsPane) -> Result<(), String>;
    /// The desktop tools, where this platform has them.
    fn desktop(&self) -> Option<Arc<dyn Desktop>>;
}

/// The platform this build runs on.
pub fn native() -> Arc<dyn Platform> {
    #[cfg(target_os = "macos")]
    {
        Arc::new(macos::MacPlatform::new())
    }
    #[cfg(target_os = "linux")]
    {
        Arc::new(linux::LinuxPlatform::new())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        Arc::new(NoPlatform)
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
struct NoPlatform;

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
impl Platform for NoPlatform {
    fn os(&self) -> OsKind {
        OsKind::Other
    }
    fn permissions(&self) -> Permissions {
        Permissions { screen_recording: false, accessibility: false, app_management: false, chrome_path: None }
    }
    fn open_settings(&self, _: SettingsPane) -> Result<(), String> {
        Err("This platform has no settings to open".into())
    }
    fn desktop(&self) -> Option<Arc<dyn Desktop>> {
        None
    }
}

/// A desktop tool's answer made of one text part.
pub fn driver_text(text: impl Into<String>, is_error: bool) -> Value {
    json!({ "content": [{ "type": "text", "text": text.into() }], "isError": is_error })
}

/// A desktop tool's answer with a text part and a PNG.
pub fn driver_screenshot(text: impl Into<String>, png: &[u8]) -> Value {
    use base64::Engine as _;
    json!({ "content": [{ "type": "text", "text": text.into() }, { "type": "image", "data": base64::engine::general_purpose::STANDARD.encode(png), "mimeType": "image/png" }], "isError": false })
}

pub(crate) fn chrome_for(os: OsKind, home: &Path) -> Option<PathBuf> {
    crate::browser::find_chrome(os, home)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_permission_has_its_own_settings_pane() {
        assert!(SettingsPane::ScreenRecording.url().ends_with("Privacy_ScreenCapture"));
        assert!(SettingsPane::Accessibility.url().ends_with("Privacy_Accessibility"));
        assert!(SettingsPane::AppManagement.url().ends_with("Privacy_AppManagement"));
        assert!(SettingsPane::Accessibility.url().starts_with("x-apple.systempreferences:"));
    }

    #[test]
    fn a_driver_answer_is_the_shape_the_space_reads() {
        let shot = driver_screenshot("1 window", b"\x89PNG");
        assert_eq!(shot["content"][0]["text"], "1 window");
        assert_eq!(shot["content"][1]["mimeType"], "image/png");
        assert_eq!(shot["isError"], false);
        assert_eq!(driver_text("no", true)["isError"], true);
    }
}
