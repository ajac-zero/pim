//! Where the API token is kept. The trait lets tests (and a headless run) use memory or a file, so nothing
//! outside the macOS app ever touches the host's Keychain.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::config::{Credentials, ServerUrl};
use crate::error::{Error, Result};

/// A place to keep one token per server.
pub trait CredentialStore: Send + Sync {
    fn load(&self, server: &ServerUrl) -> Result<Option<String>>;
    fn save(&self, credentials: &Credentials) -> Result<()>;
    fn delete(&self, server: &ServerUrl) -> Result<()>;
}

/// Tokens held in memory only: for tests and for runs that must leave nothing behind.
#[derive(Default)]
pub struct MemoryStore(Mutex<BTreeMap<String, String>>);

impl MemoryStore {
    pub fn new() -> MemoryStore {
        MemoryStore::default()
    }
}

impl CredentialStore for MemoryStore {
    fn load(&self, server: &ServerUrl) -> Result<Option<String>> {
        Ok(self.0.lock().unwrap().get(server.as_str()).cloned())
    }
    fn save(&self, credentials: &Credentials) -> Result<()> {
        self.0.lock().unwrap().insert(credentials.server.to_string(), credentials.token.clone());
        Ok(())
    }
    fn delete(&self, server: &ServerUrl) -> Result<()> {
        self.0.lock().unwrap().remove(server.as_str());
        Ok(())
    }
}

/// A JSON file only its owner can read (mode 0600), for Linux and for tests of the real thing.
pub struct FileStore {
    path: PathBuf,
}

impl FileStore {
    pub fn new(path: impl Into<PathBuf>) -> FileStore {
        FileStore { path: path.into() }
    }

    fn read(&self) -> Result<BTreeMap<String, String>> {
        match std::fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| Error::Store(format!("{} is not readable: {e}", self.path.display()))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(e) => Err(Error::Store(e.to_string())),
        }
    }

    fn write(&self, map: &BTreeMap<String, String>) -> Result<()> {
        write_private(&self.path, &serde_json::to_vec_pretty(map)?)
    }
}

impl CredentialStore for FileStore {
    fn load(&self, server: &ServerUrl) -> Result<Option<String>> {
        Ok(self.read()?.get(server.as_str()).cloned())
    }
    fn save(&self, credentials: &Credentials) -> Result<()> {
        let mut map = self.read()?;
        map.insert(credentials.server.to_string(), credentials.token.clone());
        self.write(&map)
    }
    fn delete(&self, server: &ServerUrl) -> Result<()> {
        let mut map = self.read()?;
        if map.remove(server.as_str()).is_some() {
            self.write(&map)?;
        }
        Ok(())
    }
}

/// Writes a file that only its owner can read, replacing it whole.
pub fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| Error::Store(e.to_string()))?;
    }
    let temp = path.with_extension("tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp).map_err(|e| Error::Store(e.to_string()))?;
    file.write_all(bytes).and_then(|_| file.sync_all()).map_err(|e| Error::Store(e.to_string()))?;
    std::fs::rename(&temp, path).map_err(|e| Error::Store(e.to_string()))
}

/// The macOS Keychain: one generic password per server, under the service `dev.pim.native`.
#[cfg(target_os = "macos")]
pub struct KeychainStore;

#[cfg(target_os = "macos")]
const KEYCHAIN_SERVICE: &str = "dev.pim.native";

#[cfg(target_os = "macos")]
impl CredentialStore for KeychainStore {
    fn load(&self, server: &ServerUrl) -> Result<Option<String>> {
        use security_framework::passwords::get_generic_password;
        match get_generic_password(KEYCHAIN_SERVICE, server.as_str()) {
            Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
            // errSecItemNotFound
            Err(e) if e.code() == -25300 => Ok(None),
            Err(e) => Err(Error::Store(format!("Keychain: {e}"))),
        }
    }
    fn save(&self, credentials: &Credentials) -> Result<()> {
        security_framework::passwords::set_generic_password(KEYCHAIN_SERVICE, credentials.server.as_str(), credentials.token.as_bytes())
            .map_err(|e| Error::Store(format!("Keychain: {e}")))
    }
    fn delete(&self, server: &ServerUrl) -> Result<()> {
        match security_framework::passwords::delete_generic_password(KEYCHAIN_SERVICE, server.as_str()) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == -25300 => Ok(()),
            Err(e) => Err(Error::Store(format!("Keychain: {e}"))),
        }
    }
}

/// The store the app uses: the Keychain on macOS, a private file in the config folder elsewhere.
pub fn default_store() -> Box<dyn CredentialStore> {
    #[cfg(target_os = "macos")]
    {
        Box::new(KeychainStore)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Box::new(FileStore::new(crate::config::config_dir().join("credentials.json")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn credentials(server: &str, token: &str) -> Credentials {
        Credentials::new(ServerUrl::parse(server).unwrap(), token)
    }

    #[test]
    fn memory_store_keeps_one_token_per_server() {
        let store = MemoryStore::new();
        store.save(&credentials("https://a.example", "one")).unwrap();
        store.save(&credentials("https://b.example", "two")).unwrap();
        assert_eq!(store.load(&ServerUrl::parse("https://a.example").unwrap()).unwrap().as_deref(), Some("one"));
        store.delete(&ServerUrl::parse("https://a.example").unwrap()).unwrap();
        assert_eq!(store.load(&ServerUrl::parse("https://a.example").unwrap()).unwrap(), None);
        assert_eq!(store.load(&ServerUrl::parse("https://b.example").unwrap()).unwrap().as_deref(), Some("two"));
    }

    #[cfg(unix)]
    #[test]
    fn file_store_is_private_and_round_trips() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested/credentials.json");
        let store = FileStore::new(&path);
        let server = ServerUrl::parse("https://pim.example.com").unwrap();
        assert_eq!(store.load(&server).unwrap(), None);
        store.save(&credentials("https://pim.example.com", "pim_abc")).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(store.load(&server).unwrap().as_deref(), Some("pim_abc"));
        store.delete(&server).unwrap();
        assert_eq!(store.load(&server).unwrap(), None);
    }

    #[test]
    fn a_corrupt_file_is_an_error_not_a_silent_sign_out() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("credentials.json");
        std::fs::write(&path, "not json").unwrap();
        assert!(matches!(FileStore::new(&path).load(&ServerUrl::parse("https://x.example").unwrap()), Err(Error::Store(_))));
    }
}
