//! Pairing this computer with a Pim, and unpairing it. Pairing is one call (`POST /api/outposts`) whose answer holds
//! the `pimc_` token, shown once; it is saved in the device store before anything else happens, so a crash after the
//! answer never leaves a paired computer nobody can connect.

use pim_client::Client;

use crate::credentials::{DeviceCredential, DeviceStore};
use crate::error::{Error, Result};

/// This computer's name as Pim would show it: the host name without `.local`.
pub fn default_name() -> String {
    let mut buffer = [0u8; 256];
    // SAFETY: the buffer is valid for its length, and gethostname writes at most that many bytes.
    let ok = unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } == 0;
    if ok {
        let end = buffer.iter().position(|b| *b == 0).unwrap_or(buffer.len());
        let name = String::from_utf8_lossy(&buffer[..end]).trim().trim_end_matches(".local").to_string();
        if !name.is_empty() {
            return name;
        }
    }
    "This computer".into()
}

/// Pairs this computer under `name` and keeps what Pim answered with.
pub fn pair(client: &Client, store: &dyn DeviceStore, name: &str) -> Result<DeviceCredential> {
    let name = name.trim();
    if name.is_empty() {
        return Err(Error::Config("Give this computer a name.".into()));
    }
    let paired = client.pair_outpost(name)?;
    let credential = DeviceCredential { server: client.credentials().server.to_string(), outpost_id: paired.id, name: paired.name, token: paired.token };
    store.save(&credential)?;
    Ok(credential)
}

/// Removes this computer from Pim (`DELETE /api/outposts/:id`) and forgets its credential. A computer Pim no longer
/// knows (404) is forgotten too; any other failure keeps the credential so the person can try again.
pub fn unpair(client: &Client, store: &dyn DeviceStore, credential: &DeviceCredential) -> Result<()> {
    match client.revoke_outpost(&credential.outpost_id) {
        Ok(()) => {}
        Err(pim_client::Error::Status { status: 404, .. }) => {}
        Err(e) => return Err(e.into()),
    }
    store.delete()
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use pim_client::api::{HttpRequest, HttpResponse, Transport};
    use pim_client::config::{Credentials, ServerUrl};
    use serde_json::json;

    use super::*;
    use crate::credentials::MemoryDeviceStore;

    struct Fake {
        seen: Mutex<Vec<(String, String, String)>>,
        revoke_status: u16,
    }

    impl Transport for Fake {
        fn execute(&self, request: &HttpRequest) -> pim_client::Result<HttpResponse> {
            let body = request.body.as_ref().map(|b| String::from_utf8_lossy(b).into_owned()).unwrap_or_default();
            self.seen.lock().unwrap().push((request.method.as_str().into(), request.url.clone(), body));
            Ok(match request.method.as_str() {
                "POST" => HttpResponse::json(200, &json!({ "id": "op_9", "name": "Ada's Mac", "token": "pimc_o_x_secret" })),
                _ if self.revoke_status == 200 => HttpResponse::json(200, &json!({})),
                _ => HttpResponse::json(self.revoke_status, &json!({ "error": "gone", "message": "No such computer" })),
            })
        }
    }

    fn client(fake: std::sync::Arc<Fake>) -> Client {
        Client::with_transport(Credentials::new(ServerUrl::parse("https://pim.example.com").unwrap(), "pim_user"), fake)
    }

    #[test]
    fn pairing_posts_the_name_and_keeps_the_token_in_the_store() {
        let fake = std::sync::Arc::new(Fake { seen: Mutex::new(vec![]), revoke_status: 200 });
        let store = MemoryDeviceStore::new();
        let credential = pair(&client(fake.clone()), &store, "  Ada's Mac ").unwrap();
        assert_eq!(credential.outpost_id, "op_9");
        assert_eq!(credential.server, "https://pim.example.com");
        assert_eq!(store.load().unwrap().unwrap().token, "pimc_o_x_secret");
        let seen = fake.seen.lock().unwrap();
        assert_eq!((seen[0].0.as_str(), seen[0].1.as_str()), ("POST", "https://pim.example.com/api/outposts"));
        assert_eq!(serde_json::from_str::<serde_json::Value>(&seen[0].2).unwrap(), json!({ "name": "Ada's Mac" }));
    }

    #[test]
    fn an_empty_name_is_refused_before_anything_is_sent() {
        let fake = std::sync::Arc::new(Fake { seen: Mutex::new(vec![]), revoke_status: 200 });
        assert!(matches!(pair(&client(fake.clone()), &MemoryDeviceStore::new(), "  "), Err(Error::Config(_))));
        assert!(fake.seen.lock().unwrap().is_empty());
    }

    #[test]
    fn unpairing_revokes_then_forgets_and_a_failure_keeps_the_credential() {
        let store = MemoryDeviceStore::new();
        let credential = DeviceCredential { server: "https://pim.example.com".into(), outpost_id: "op 9".into(), name: "n".into(), token: "pimc_t".into() };
        store.save(&credential).unwrap();

        let broken = std::sync::Arc::new(Fake { seen: Mutex::new(vec![]), revoke_status: 500 });
        assert!(unpair(&client(broken), &store, &credential).is_err());
        assert!(store.load().unwrap().is_some(), "a refused revoke leaves the credential to try again");

        let gone = std::sync::Arc::new(Fake { seen: Mutex::new(vec![]), revoke_status: 404 });
        unpair(&client(gone), &store, &credential).unwrap();
        assert!(store.load().unwrap().is_none());

        store.save(&credential).unwrap();
        let fine = std::sync::Arc::new(Fake { seen: Mutex::new(vec![]), revoke_status: 200 });
        unpair(&client(fine.clone()), &store, &credential).unwrap();
        assert_eq!(fine.seen.lock().unwrap()[0].1, "https://pim.example.com/api/outposts/op%209", "the id is escaped");
        assert!(store.load().unwrap().is_none());
    }
}
