//! This device's credentials (the `pimc_` token Pim made when the computer was paired, the Outpost's id, its name and the server).
//! Pairing and revoking are in `pairing`. The store is a trait so tests and headless runs never touch the host's Keychain: the macOS Keychain
//! is `platform::macos::KeychainDeviceStore`, and a `0600` file is used elsewhere.

use std::path::PathBuf;
use std::sync::Mutex;

use pim_client::config::{ServerUrl, config_dir};
use pim_client::store::write_private;
use pim_client::{Error, Result};
use serde::{Deserialize, Serialize};

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceCredentials {
    pub server: String,
    pub outpost_id: String,
    pub device_name: String,
    pub token: String,
}

impl std::fmt::Debug for DeviceCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceCredentials")
            .field("server", &self.server)
            .field("outpost_id", &self.outpost_id)
            .field("device_name", &self.device_name)
            .field("token", &"<redacted>")
            .finish()
    }
}

impl DeviceCredentials {
    pub fn server_url(&self) -> Result<ServerUrl> {
        ServerUrl::parse(&self.server)
    }
}

/// Where this device keeps its one set of credentials.
pub trait DeviceStore: Send + Sync {
    fn load(&self) -> Result<Option<DeviceCredentials>>;
    fn save(&self, credentials: &DeviceCredentials) -> Result<()>;
    fn delete(&self) -> Result<()>;
}

/// Held in memory only: for tests, and for a run that must leave nothing behind.
#[derive(Default)]
pub struct MemoryDeviceStore(Mutex<Option<DeviceCredentials>>);

impl MemoryDeviceStore {
    pub fn new() -> MemoryDeviceStore {
        MemoryDeviceStore::default()
    }
}

impl DeviceStore for MemoryDeviceStore {
    fn load(&self) -> Result<Option<DeviceCredentials>> {
        Ok(self.0.lock().unwrap_or_else(|e| e.into_inner()).clone())
    }
    fn save(&self, credentials: &DeviceCredentials) -> Result<()> {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(credentials.clone());
        Ok(())
    }
    fn delete(&self) -> Result<()> {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
        Ok(())
    }
}

/// A JSON file only its owner can read (mode 0600).
pub struct FileDeviceStore {
    path: PathBuf,
}

impl FileDeviceStore {
    pub fn new(path: impl Into<PathBuf>) -> FileDeviceStore {
        FileDeviceStore { path: path.into() }
    }

    /// `outpost-device.json` in the app's config folder.
    pub fn in_config_dir() -> FileDeviceStore {
        FileDeviceStore::new(config_dir().join("outpost-device.json"))
    }
}

impl DeviceStore for FileDeviceStore {
    fn load(&self) -> Result<Option<DeviceCredentials>> {
        match std::fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|e| Error::Store(format!("{} is not readable: {e}", self.path.display()))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(Error::Store(e.to_string())),
        }
    }
    fn save(&self, credentials: &DeviceCredentials) -> Result<()> {
        write_private(&self.path, &serde_json::to_vec_pretty(credentials)?)
    }
    fn delete(&self) -> Result<()> {
        match std::fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(Error::Store(e.to_string())),
        }
    }
}

/// The store this device uses: the macOS Keychain there, a private file in the config folder elsewhere.
pub fn default_device_store() -> Box<dyn DeviceStore> {
    #[cfg(target_os = "macos")]
    {
        Box::new(crate::platform::macos::KeychainDeviceStore)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Box::new(FileDeviceStore::in_config_dir())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> DeviceCredentials {
        DeviceCredentials {
            server: "https://pim.example.com".into(),
            outpost_id: "cmp_1".into(),
            device_name: "Ada's Mac".into(),
            token: "pimc_o_abc_secret".into(),
        }
    }

    #[test]
    fn debug_never_shows_the_token() {
        assert!(!format!("{:?}", sample()).contains("secret"));
    }

    #[test]
    fn the_file_store_is_private_and_round_trips() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested/outpost-device.json");
        let store = FileDeviceStore::new(&path);
        assert_eq!(store.load().unwrap(), None);
        store.save(&sample()).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(store.load().unwrap(), Some(sample()));
        store.delete().unwrap();
        store.delete().unwrap();
        assert_eq!(store.load().unwrap(), None);
    }

    #[test]
    fn a_corrupt_file_is_an_error_not_a_silent_unpairing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("d.json");
        std::fs::write(&path, "nope").unwrap();
        assert!(matches!(FileDeviceStore::new(&path).load(), Err(Error::Store(_))));
    }
}
