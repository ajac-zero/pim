//! The credential this computer connects with, and where it is kept. Pairing (`POST /api/outposts`) gives a device its own `pimc_` token,
//! an id and a name; they are kept on the macOS Keychain, or in a mode 0600 file elsewhere, behind a trait so tests never touch the
//! host's Keychain.

use std::path::PathBuf;
use std::sync::Mutex;

use pim_client::ServerUrl;
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

/// Everything a paired computer needs to connect again.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceCredentials {
    pub server: String,
    pub outpost_id: String,
    pub name: String,
    /// The `pimc_` device token. It authenticates `/api/computer/connect` and nothing else.
    pub token: String,
}

impl DeviceCredentials {
    pub fn new(server: &ServerUrl, outpost_id: impl Into<String>, name: impl Into<String>, token: impl Into<String>) -> DeviceCredentials {
        DeviceCredentials { server: server.to_string(), outpost_id: outpost_id.into(), name: name.into(), token: token.into() }
    }

    pub fn server_url(&self) -> Result<ServerUrl> {
        ServerUrl::parse(&self.server).map_err(Error::from)
    }

    /// The address of the connection: `ws(s)://<server>/api/computer/connect`.
    pub fn connect_url(&self) -> Result<String> {
        let server = self.server_url()?;
        let rest = match server.as_str().strip_prefix("https://") {
            Some(rest) => format!("wss://{rest}"),
            None => server.as_str().replacen("http://", "ws://", 1),
        };
        Ok(format!("{rest}/api/computer/connect"))
    }
}

impl std::fmt::Debug for DeviceCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceCredentials")
            .field("server", &self.server)
            .field("outpost_id", &self.outpost_id)
            .field("name", &self.name)
            .field("token", &"<redacted>")
            .finish()
    }
}

/// A place to keep the one device credential of this computer.
pub trait DeviceStore: Send + Sync {
    fn load(&self) -> Result<Option<DeviceCredentials>>;
    fn save(&self, credentials: &DeviceCredentials) -> Result<()>;
    fn delete(&self) -> Result<()>;
}

/// Held in memory only: for tests and for runs that must leave nothing behind.
#[derive(Default)]
pub struct MemoryDeviceStore(Mutex<Option<DeviceCredentials>>);

impl MemoryDeviceStore {
    pub fn new() -> MemoryDeviceStore {
        MemoryDeviceStore::default()
    }
}

impl DeviceStore for MemoryDeviceStore {
    fn load(&self) -> Result<Option<DeviceCredentials>> {
        Ok(self.0.lock().unwrap().clone())
    }
    fn save(&self, credentials: &DeviceCredentials) -> Result<()> {
        *self.0.lock().unwrap() = Some(credentials.clone());
        Ok(())
    }
    fn delete(&self) -> Result<()> {
        *self.0.lock().unwrap() = None;
        Ok(())
    }
}

/// A JSON file only its owner can read (mode 0600) in a private folder, for Linux and for tests of the real thing.
pub struct FileDeviceStore {
    path: PathBuf,
}

impl FileDeviceStore {
    pub fn new(path: impl Into<PathBuf>) -> FileDeviceStore {
        FileDeviceStore { path: path.into() }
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
        use std::os::unix::fs::PermissionsExt;
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| Error::Store(e.to_string()))?;
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| Error::Store(e.to_string()))?;
        }
        let bytes = serde_json::to_vec_pretty(credentials).map_err(|e| Error::Store(e.to_string()))?;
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

/// The store this platform uses: the Keychain on macOS, a private file in the config folder elsewhere.
pub fn default_device_store() -> Box<dyn DeviceStore> {
    #[cfg(target_os = "macos")]
    {
        Box::new(crate::platform::macos::KeychainDeviceStore)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Box::new(FileDeviceStore::new(pim_client::config::config_dir().join("outpost").join("device.json")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn sample() -> DeviceCredentials {
        DeviceCredentials::new(&ServerUrl::parse("https://pim.example.com").unwrap(), "cmp_1", "Ada's Mac", "pimc_o_abc_secret")
    }

    #[test]
    fn the_token_is_never_printed_and_the_connect_address_follows_the_scheme() {
        assert!(!format!("{:?}", sample()).contains("secret"));
        assert_eq!(sample().connect_url().unwrap(), "wss://pim.example.com/api/computer/connect");
        let local = DeviceCredentials::new(&ServerUrl::parse("http://localhost:8787").unwrap(), "c", "n", "pimc_x");
        assert_eq!(local.connect_url().unwrap(), "ws://localhost:8787/api/computer/connect");
    }

    #[test]
    fn the_file_store_is_private_and_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("outpost/device.json");
        let store = FileDeviceStore::new(&path);
        assert_eq!(store.load().unwrap(), None);
        store.save(&sample()).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(store.load().unwrap(), Some(sample()));
        store.delete().unwrap();
        store.delete().unwrap();
        assert_eq!(store.load().unwrap(), None);
    }

    #[test]
    fn a_corrupt_file_is_an_error_not_a_silent_unpair() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("device.json");
        std::fs::write(&path, "nope").unwrap();
        assert!(matches!(FileDeviceStore::new(&path).load(), Err(Error::Store(_))));
    }

    #[test]
    fn the_memory_store_holds_one_credential() {
        let store = MemoryDeviceStore::new();
        store.save(&sample()).unwrap();
        assert_eq!(store.load().unwrap().unwrap().outpost_id, "cmp_1");
        store.delete().unwrap();
        assert_eq!(store.load().unwrap(), None);
    }
}
