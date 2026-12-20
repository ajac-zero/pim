//! Pairing this computer with a Pim and revoking it, over the REST API (`POST /api/outposts`, `DELETE /api/outposts/:id`).

use pim_client::{Client, Error, Result};

use crate::credentials::{DeviceCredentials, DeviceStore};

/// Pairs this computer with the Pim `client` signs in to (`POST /api/outposts`) and keeps what it is given. Pim shows the token only
/// in this answer, so it is stored before anything else is done with it.
pub fn pair(client: &Client, device_name: &str, store: &dyn DeviceStore) -> Result<DeviceCredentials> {
    let name = device_name.trim();
    if name.is_empty() {
        return Err(Error::Config("Give this computer a name.".into()));
    }
    let paired = client.pair_outpost(name)?;
    if !paired.token.starts_with("pimc_") {
        return Err(Error::Decode("Pim answered with a token that is not a computer token.".into()));
    }
    let credentials =
        DeviceCredentials { server: client.credentials().server.to_string(), outpost_id: paired.id, device_name: paired.name, token: paired.token };
    store.save(&credentials)?;
    Ok(credentials)
}

/// Revokes this computer (`DELETE /api/outposts/:id`) and forgets its credentials. A computer Pim no longer knows (404, 410) is
/// forgotten too; any other failure keeps the credentials, so the person can try again instead of being left paired and unable to say so.
pub fn revoke(client: &Client, store: &dyn DeviceStore) -> Result<()> {
    let Some(credentials) = store.load()? else { return Ok(()) };
    match client.revoke_outpost(&credentials.outpost_id) {
        Ok(()) => {}
        Err(Error::Status { status: 404 | 410, .. }) => {}
        Err(e) => return Err(e),
    }
    store.delete()
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use pim_client::api::{HttpRequest, HttpResponse};
    use pim_client::{Credentials, ServerUrl, Transport};
    use serde_json::json;

    use super::*;
    use crate::credentials::MemoryDeviceStore;

    /// Answers each request from a queue and remembers what was asked.
    struct Script {
        answers: Mutex<Vec<HttpResponse>>,
        asked: Mutex<Vec<HttpRequest>>,
    }

    impl Transport for Script {
        fn execute(&self, request: &HttpRequest) -> Result<HttpResponse> {
            self.asked.lock().unwrap().push(request.clone());
            Ok(self.answers.lock().unwrap().remove(0))
        }
    }

    fn scripted(answers: Vec<HttpResponse>) -> (Client, Arc<Script>) {
        let script = Arc::new(Script { answers: Mutex::new(answers), asked: Mutex::default() });
        (Client::with_transport(Credentials::new(ServerUrl::parse("https://pim.example.com").unwrap(), "pim_api_token"), script.clone()), script)
    }

    #[test]
    fn pairing_asks_for_a_named_computer_and_keeps_the_token_it_is_given_once() {
        let (client, script) = scripted(vec![HttpResponse::json(200, &json!({ "id": "cmp_1", "name": "Ada's Mac", "token": "pimc_o_abc_secret" }))]);
        let store = MemoryDeviceStore::new();
        let paired = pair(&client, "  Ada's Mac ", &store).unwrap();
        assert_eq!(
            (paired.outpost_id.as_str(), paired.device_name.as_str(), paired.token.as_str(), paired.server.as_str()),
            ("cmp_1", "Ada's Mac", "pimc_o_abc_secret", "https://pim.example.com")
        );
        assert_eq!(store.load().unwrap(), Some(paired));
        let asked = script.asked.lock().unwrap();
        assert_eq!((asked[0].method.as_str(), asked[0].url.as_str()), ("POST", "https://pim.example.com/api/outposts"));
        assert_eq!(serde_json::from_slice::<serde_json::Value>(asked[0].body.as_ref().unwrap()).unwrap(), json!({ "name": "Ada's Mac" }));
        assert_eq!(asked[0].header("authorization"), Some("Bearer pim_api_token"));
    }

    #[test]
    fn a_failed_pairing_keeps_nothing_and_a_token_of_another_kind_is_refused() {
        let (client, _) = scripted(vec![HttpResponse::json(403, &json!({ "error": "no" }))]);
        let store = MemoryDeviceStore::new();
        assert!(pair(&client, "Mac", &store).is_err());
        assert_eq!(store.load().unwrap(), None);
        let (client, _) = client_with(json!({ "id": "cmp_1", "name": "Mac", "token": "pim_not_a_computer_token" }));
        assert!(matches!(pair(&client, "Mac", &store), Err(Error::Decode(_))));
        assert_eq!(store.load().unwrap(), None);
        assert!(matches!(pair(&client, "   ", &store), Err(Error::Config(_))));
    }

    fn client_with(body: serde_json::Value) -> (Client, Arc<Script>) {
        scripted(vec![HttpResponse::json(200, &body)])
    }

    fn paired_store() -> MemoryDeviceStore {
        let store = MemoryDeviceStore::new();
        store
            .save(&DeviceCredentials {
                server: "https://pim.example.com".into(),
                outpost_id: "cmp_1".into(),
                device_name: "Mac".into(),
                token: "pimc_o_abc_secret".into(),
            })
            .unwrap();
        store
    }

    #[test]
    fn revoking_forgets_the_credentials_once_pim_has_answered() {
        let (client, script) = scripted(vec![HttpResponse { status: 204, headers: vec![], body: vec![] }]);
        let store = paired_store();
        revoke(&client, &store).unwrap();
        assert_eq!(store.load().unwrap(), None);
        let asked = script.asked.lock().unwrap();
        assert_eq!((asked[0].method.as_str(), asked[0].url.as_str()), ("DELETE", "https://pim.example.com/api/outposts/cmp_1"));
    }

    #[test]
    fn a_computer_pim_no_longer_knows_is_forgotten_but_any_other_failure_keeps_the_credentials() {
        let store = paired_store();
        let (client, _) = scripted(vec![HttpResponse::json(404, &json!({ "error": "not found" }))]);
        revoke(&client, &store).unwrap();
        assert_eq!(store.load().unwrap(), None);
        let store = paired_store();
        let (client, _) = scripted(vec![HttpResponse::json(500, &json!({ "error": "boom" }))]);
        assert!(revoke(&client, &store).is_err());
        assert!(store.load().unwrap().is_some(), "the person can try again");
        // Nothing paired: nothing to ask.
        let (client, script) = scripted(vec![]);
        revoke(&client, &MemoryDeviceStore::new()).unwrap();
        assert!(script.asked.lock().unwrap().is_empty());
    }
}
