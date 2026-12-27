//! The API token on a phone, kept in the platform's credential store: the Android Keystore, or the iOS Keychain.

use pim_client::Error;
use pim_client::credentials::{CredentialStore, Credentials, ServerUrl};
use rune::credentials::{CredentialError, Credentials as Platform};

const SERVICE: &str = "dev.pim.native";

/// One token per server, each under its own account of one service.
pub struct PlatformStore(pub Platform);

fn failed(error: CredentialError) -> Error {
    Error::Store(error.to_string())
}

impl CredentialStore for PlatformStore {
    fn load(&self, server: &ServerUrl) -> pim_client::Result<Option<String>> {
        let found = self.0.read_account(SERVICE, server.as_str()).map_err(failed)?;
        found.map(|c| String::from_utf8(c.secret().to_vec()).map_err(|_| Error::Store("the saved token is not text".into()))).transpose()
    }

    fn save(&self, credentials: &Credentials) -> pim_client::Result<()> {
        self.0.write_account(SERVICE, credentials.server.as_str(), credentials.token.as_bytes()).map_err(failed)
    }

    fn delete(&self, server: &ServerUrl) -> pim_client::Result<()> {
        self.0.delete_account(SERVICE, server.as_str()).map(|_| ()).map_err(failed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_one_token_per_server_and_forgets_only_the_one_asked() {
        let store = PlatformStore(Platform::memory());
        let a = ServerUrl::parse("https://a.example").unwrap();
        let b = ServerUrl::parse("https://b.example").unwrap();
        assert_eq!(store.load(&a).unwrap(), None);
        store.save(&Credentials::new(a.clone(), "pim_one")).unwrap();
        store.save(&Credentials::new(b.clone(), "pim_two")).unwrap();
        store.save(&Credentials::new(a.clone(), "pim_three")).unwrap();
        assert_eq!(store.load(&a).unwrap().as_deref(), Some("pim_three"));
        store.delete(&a).unwrap();
        assert_eq!(store.load(&a).unwrap(), None);
        assert_eq!(store.load(&b).unwrap().as_deref(), Some("pim_two"));
    }
}
