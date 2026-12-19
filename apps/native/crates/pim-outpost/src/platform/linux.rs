//! Linux: no desktop is driven from here (the computer image's own desktop driver does that for the space), so every call that needs one says
//! so, and the permission checks, which Linux has no such thing as, say yes.

use super::*;

pub struct LinuxPlatform;

fn unsupported<T>(what: &str) -> Result<T, PlatformError> {
    Err(PlatformError::Unsupported(format!("{what} is not available from the Outpost on Linux.")))
}

impl Platform for LinuxPlatform {
    fn name(&self) -> &'static str {
        "linux"
    }
    fn desktop_supported(&self) -> bool {
        false
    }
    fn permissions(&self) -> PermissionSnapshot {
        PermissionSnapshot { screen_recording: true, accessibility: true }
    }
    fn open_settings(&self, _: Pane) -> Result<(), PlatformError> {
        unsupported("System Settings")
    }
    fn screenshot_png(&self) -> Result<Vec<u8>, PlatformError> {
        unsupported("Taking a screenshot")
    }
    fn windows(&self) -> Result<Vec<WindowInfo>, PlatformError> {
        unsupported("Reading the windows")
    }
    fn accessibility_tree(&self, _: i32, _: usize) -> Result<AxNode, PlatformError> {
        unsupported("Reading an app's accessibility tree")
    }
    fn post_mouse(&self, _: MouseEvent, _: f64, _: f64, _: u32) -> Result<(), PlatformError> {
        unsupported("Moving the mouse")
    }
    fn post_key(&self, _: u16, _: bool, _: u32) -> Result<(), PlatformError> {
        unsupported("Pressing a key")
    }
    fn post_text(&self, _: &str) -> Result<(), PlatformError> {
        unsupported("Typing")
    }
}
