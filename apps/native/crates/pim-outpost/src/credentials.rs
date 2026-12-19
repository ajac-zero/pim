//! Where this computer's device credential is kept: the `pimc_` token Pim made when the computer was paired, with the
//! Outpost's id and the name it was paired under. The trait lets tests (and any headless run) use memory or a file, so
//! nothing but the real macOS app ever touches the host's Keychain.

use std::path::PathBuf;
use std::sync::Mutex;

use pim_client::config::ServerUrl;
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceCredential {
    pub server: String,
    pub outpost_id: String,
    pub name: String,
    /// The `pimc_…` token: shown once when pairing, and only ever kept here.
    pub token: String,
}

impl DeviceCredential {
    pub fn server_url(&self) -> Result<ServerUrl> {
        ServerUrl::parse(&self.server).map_err(|e| Error::Config(e.message()))
    }

    /// `ws://` or `wss://` address of the connect endpoint for this server.
    pub fn connect_address(&self) -> Result<String> {
        let server = self.server_url()?;
        let rest = server.as_str().strip_prefix("https://").map(|r| format!("wss://{r}")).unwrap_or_else(|| server.as_str().replacen("http://", "ws://", 1));
        Ok(format!("{rest}/api/computer/connect"))
    }
}

impl std::fmt::Debug for DeviceCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceCredential")
            .field("server", &self.server)
            .field("outpost_id", &self.outpost_id)
            .field("name", &self.name)
            .field("token", &"<redacted>")
            .finish()
    }
}

pub trait DeviceStore: Send + Sync {
    fn load(&self) -> Result<Option<DeviceCredential>>;
    fn save(&self, credential: &DeviceCredential) -> Result<()>;
    fn delete(&self) -> Result<()>;
}

/// Held in memory only: for tests.
#[derive(Default)]
pub struct MemoryDeviceStore(Mutex<Option<DeviceCredential>>);

impl MemoryDeviceStore {
    pub fn new() -> MemoryDeviceStore {
        MemoryDeviceStore::default()
    }
}

impl DeviceStore for MemoryDeviceStore {
    fn load(&self) -> Result<Option<DeviceCredential>> {
        Ok(self.0.lock().unwrap().clone())
    }
    fn save(&self, credential: &DeviceCredential) -> Result<()> {
        *self.0.lock().unwrap() = Some(credential.clone());
        Ok(())
    }
    fn delete(&self) -> Result<()> {
        *self.0.lock().unwrap() = None;
        Ok(())
    }
}

/// A JSON file only its owner can read (mode 0600): how Linux keeps it.
pub struct FileDeviceStore {
    path: PathBuf,
}

impl FileDeviceStore {
    pub fn new(path: impl Into<PathBuf>) -> FileDeviceStore {
        FileDeviceStore { path: path.into() }
    }
}

impl DeviceStore for FileDeviceStore {
    fn load(&self) -> Result<Option<DeviceCredential>> {
        match std::fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|e| Error::Store(format!("{} is not readable: {e}", self.path.display()))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(Error::Store(e.to_string())),
        }
    }
    fn save(&self, credential: &DeviceCredential) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(credential).map_err(|e| Error::Store(e.to_string()))?;
        pim_client::store::write_private(&self.path, &bytes).map_err(Error::from)
    }
    fn delete(&self) -> Result<()> {
        match std::fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(Error::Store(e.to_string())),
        }
    }
}

/// The macOS Keychain: one generic password under the service `dev.pim.outpost`, which holds the credential as JSON.
#[cfg(target_os = "macos")]
pub struct KeychainDeviceStore;

#[cfg(target_os = "macos")]
const KEYCHAIN_SERVICE: &str = "dev.pim.outpost";
#[cfg(target_os = "macos")]
const KEYCHAIN_ACCOUNT: &str = "device";
/// errSecItemNotFound
#[cfg(target_os = "macos")]
const NOT_FOUND: i32 = -25300;

#[cfg(target_os = "macos")]
impl DeviceStore for KeychainDeviceStore {
    fn load(&self) -> Result<Option<DeviceCredential>> {
        match security_framework::passwords::get_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
            Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|e| Error::Store(format!("The Keychain item is not readable: {e}"))),
            Err(e) if e.code() == NOT_FOUND => Ok(None),
            Err(e) => Err(Error::Store(format!("Keychain: {e}"))),
        }
    }
    fn save(&self, credential: &DeviceCredential) -> Result<()> {
        let bytes = serde_json::to_vec(credential).map_err(|e| Error::Store(e.to_string()))?;
        security_framework::passwords::set_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, &bytes).map_err(|e| Error::Store(format!("Keychain: {e}")))
    }
    fn delete(&self) -> Result<()> {
        match security_framework::passwords::delete_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == NOT_FOUND => Ok(()),
            Err(e) => Err(Error::Store(format!("Keychain: {e}"))),
        }
    }
}

/// The store the app uses: the Keychain on macOS, a private file in the app's folder elsewhere.
pub fn default_device_store() -> Box<dyn DeviceStore> {
    #[cfg(target_os = "macos")]
    {
        Box::new(KeychainDeviceStore)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Box::new(FileDeviceStore::new(crate::paths::data_dir().join("device.json")))
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    fn sample() -> DeviceCredential {
        DeviceCredential { server: "https://pim.example.com".into(), outpost_id: "op_1".into(), name: "Ada's Mac".into(), token: "pimc_o_abc_secret".into() }
    }

    #[test]
    fn the_file_store_is_private_and_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested/device.json");
        let store = FileDeviceStore::new(&path);
        assert_eq!(store.load().unwrap(), None);
        store.save(&sample()).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(store.load().unwrap(), Some(sample()));
        store.delete().unwrap();
        assert_eq!(store.load().unwrap(), None);
        store.delete().unwrap();
    }

    #[test]
    fn a_corrupt_file_is_an_error_not_an_unpaired_computer() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("device.json");
        std::fs::write(&path, "nope").unwrap();
        assert!(matches!(FileDeviceStore::new(&path).load(), Err(Error::Store(_))));
    }

    #[test]
    fn the_token_never_prints_and_the_connect_address_follows_the_scheme() {
        assert!(!format!("{:?}", sample()).contains("secret"));
        assert_eq!(sample().connect_address().unwrap(), "wss://pim.example.com/api/computer/connect");
        let local = DeviceCredential { server: "http://localhost:8787".into(), ..sample() };
        assert_eq!(local.connect_address().unwrap(), "ws://localhost:8787/api/computer/connect");
    }
}
