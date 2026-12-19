//! The thin operating-system layer: what only the OS can say or do. Everything else in the Outpost is the same Rust
//! on every platform. macOS answers for its privacy permissions (Screen Recording, Accessibility, Automation), drives
//! the desktop through CoreGraphics and the Accessibility API, and keeps credentials in the Keychain; Linux has no
//! per-app permissions and no desktop this Outpost drives, and says so.

use std::sync::Arc;

use crate::credentials::DeviceStore;
use crate::tools::desktop::Desktop;

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(not(target_os = "macos"))]
pub mod linux;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pane {
    ScreenRecording,
    Accessibility,
    Automation,
}

impl Pane {
    pub const ALL: [Pane; 3] = [Pane::ScreenRecording, Pane::Accessibility, Pane::Automation];

    pub fn label(self) -> &'static str {
        match self {
            Pane::ScreenRecording => "Screen Recording",
            Pane::Accessibility => "Accessibility",
            Pane::Automation => "Automation",
        }
    }

    /// The System Settings address of the pane.
    pub fn settings_url(self) -> &'static str {
        match self {
            Pane::ScreenRecording => "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
            Pane::Accessibility => "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
            Pane::Automation => "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
        }
    }
}

/// What the person has allowed this app to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PermissionState {
    pub screen_recording: bool,
    pub accessibility: bool,
    pub automation: bool,
}

impl PermissionState {
    pub fn granted(self, pane: Pane) -> bool {
        match pane {
            Pane::ScreenRecording => self.screen_recording,
            Pane::Accessibility => self.accessibility,
            Pane::Automation => self.automation,
        }
    }
}

pub trait Platform: Send + Sync {
    fn name(&self) -> &'static str;
    /// Whether the OS gates the desktop behind permissions the person grants.
    fn gated(&self) -> bool;
    fn permissions(&self) -> PermissionState;
    /// Opens System Settings at the pane, where the person turns the permission on.
    fn open_settings(&self, pane: Pane) -> Result<(), String>;
    /// Asks the OS to prompt for a permission it has not asked about yet.
    fn request(&self, pane: Pane);
    /// The desktop this Outpost can see and drive, when the OS has one it can.
    fn desktop(&self) -> Option<Arc<dyn Desktop>>;
    fn device_store(&self) -> Box<dyn DeviceStore>;
}

/// The platform this build runs on.
pub fn current() -> Arc<dyn Platform> {
    #[cfg(target_os = "macos")]
    {
        Arc::new(macos::MacOs::new())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Arc::new(linux::Linux)
    }
}
