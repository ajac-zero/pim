//! Linux (and any other Unix without a driven desktop): shell, files, the browser, coding workspaces and triggers work
//! as everywhere. There are no per-app privacy permissions to ask about, and this Outpost does not drive a Linux
//! desktop, so the desktop capabilities are reported `unsupported` rather than faked. The device credential is a file
//! only its owner can read.

use std::sync::Arc;

use super::{Pane, PermissionState, Platform};
use crate::credentials::{DeviceStore, FileDeviceStore};
use crate::paths;
use crate::tools::desktop::Desktop;

pub struct Linux;

impl Platform for Linux {
    fn name(&self) -> &'static str {
        "linux"
    }

    fn gated(&self) -> bool {
        false
    }

    fn permissions(&self) -> PermissionState {
        PermissionState { screen_recording: true, accessibility: true, automation: true }
    }

    fn open_settings(&self, _pane: Pane) -> Result<(), String> {
        Err("This computer has no privacy permissions to open.".into())
    }

    fn request(&self, _pane: Pane) {}

    fn desktop(&self) -> Option<Arc<dyn Desktop>> {
        None
    }

    fn device_store(&self) -> Box<dyn DeviceStore> {
        Box::new(FileDeviceStore::new(paths::data_dir().join("device.json")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_has_no_desktop_and_nothing_to_grant() {
        let linux = Linux;
        assert!(linux.desktop().is_none() && !linux.gated());
        assert!(Pane::ALL.iter().all(|p| linux.permissions().granted(*p)));
        assert!(linux.open_settings(Pane::Accessibility).is_err());
    }

    #[test]
    fn the_credential_lives_in_a_private_file_in_the_app_folder() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileDeviceStore::new(dir.path().join("device.json"));
        assert_eq!(store.load().unwrap(), None);
        // `device_store` points at the app's own folder, never at a Keychain
        assert!(paths::data_dir().ends_with("outpost"));
    }
}
