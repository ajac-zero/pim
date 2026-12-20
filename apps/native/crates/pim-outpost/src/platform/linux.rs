//! Linux: nothing to ask permission for, a browser to look for on `PATH`, and no desktop tools yet (the space is told so, and its
//! `driver` calls are answered `ENOSYS`, as `pim-computer` answers them on a machine without a desktop).

use std::path::PathBuf;
use std::sync::Arc;

use super::{Desktop, Platform, SettingsPane};
use crate::control::{OsKind, Permissions};

pub struct LinuxPlatform {
    home: PathBuf,
}

impl LinuxPlatform {
    pub fn new() -> LinuxPlatform {
        LinuxPlatform { home: std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default() }
    }
}

impl Default for LinuxPlatform {
    fn default() -> Self {
        Self::new()
    }
}

impl Platform for LinuxPlatform {
    fn os(&self) -> OsKind {
        OsKind::Linux
    }

    fn permissions(&self) -> Permissions {
        Permissions { screen_recording: true, accessibility: true, app_management: true, chrome_path: super::chrome_for(OsKind::Linux, &self.home) }
    }

    fn open_settings(&self, _: SettingsPane) -> Result<(), String> {
        Err("Linux has no permission panes to open".into())
    }

    fn desktop(&self) -> Option<Arc<dyn Desktop>> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_asks_for_nothing_and_has_no_desktop_tools() {
        let platform = LinuxPlatform::new();
        let p = platform.permissions();
        assert!(p.screen_recording && p.accessibility && p.app_management);
        assert!(platform.desktop().is_none());
        assert!(platform.open_settings(SettingsPane::Accessibility).is_err());
    }
}
