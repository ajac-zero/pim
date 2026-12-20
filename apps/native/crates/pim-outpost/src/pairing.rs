//! Pairing and revoking this computer with a Pim: `POST /api/outposts` makes a new device (with its own `pimc_` token) beside any others, and
//! `DELETE /api/outposts/:id` revokes exactly one. The person's own API token authorizes both; the device token never does.

use pim_client::ServerUrl;
use pim_client::api::{HttpRequest, HttpResponse, Method, Transport};
use serde_json::{Value, json};

use crate::credentials::{DeviceCredentials, DeviceStore};
use crate::error::{Error, Result};
use crate::journal::redact_secrets;

/// A refused pairing, in words for the person.
fn refusal(status: u16, body: &[u8], requested_name: &str) -> Error {
    match status {
        401 => return Error::Unauthorized,
        403 => return Error::Pairing("Access denied. Make sure your token may pair Outposts.".into()),
        _ => {}
    }
    let parsed: Option<Value> = serde_json::from_slice(body).ok();
    let field = |key: &str| parsed.as_ref().and_then(|v| v.get(key)).and_then(Value::as_str).map(|s| redact_secrets(s.trim())).filter(|s| !s.is_empty());
    let message = field("message").or_else(|| field("error_description"));
    if status == 409 {
        let code = field("error").unwrap_or_default().to_lowercase();
        let text = message.clone().unwrap_or_default().to_lowercase();
        if code == "conflict"
            || code == "outpost_name_taken"
            || text.contains("already paired")
            || text.contains("already exists")
            || text.contains("outpost named")
        {
            return Error::Pairing(format!("An Outpost named “{requested_name}” already exists. Choose another name or revoke it first."));
        }
    }
    Error::Pairing(message.unwrap_or_else(|| format!("Pim refused the pairing (HTTP {status}).")))
}

fn request(method: Method, server: &ServerUrl, path: &str, user_token: &str, body: Option<Vec<u8>>) -> HttpRequest {
    let mut headers = vec![
        ("authorization".to_string(), format!("Bearer {}", user_token.trim())),
        ("accept".to_string(), "application/json".to_string()),
        // The server only takes a state-changing request from its own origin.
        ("origin".to_string(), server.to_string()),
    ];
    if body.is_some() {
        headers.push(("content-type".into(), "application/json".into()));
    }
    HttpRequest { method, url: server.join(path), headers, body }
}

fn send(transport: &dyn Transport, request: &HttpRequest) -> Result<HttpResponse> {
    transport.execute(request).map_err(Error::from)
}

/// Makes this computer a new device of the person's Pim and keeps its credential in `store`.
pub fn pair(transport: &dyn Transport, store: &dyn DeviceStore, server: &ServerUrl, user_token: &str, name: &str) -> Result<DeviceCredentials> {
    let name = name.trim();
    if name.is_empty() {
        return Err(Error::Config("Enter a name for this computer.".into()));
    }
    if user_token.trim().is_empty() {
        return Err(Error::Config("Enter your Pim API token.".into()));
    }
    let name: String = name.chars().take(80).collect();
    let body = serde_json::to_vec(&json!({ "name": name }))?;
    let response = send(transport, &request(Method::Post, server, "/api/outposts", user_token, Some(body)))?;
    if !(200..300).contains(&response.status) {
        return Err(refusal(response.status, &response.body, &name));
    }
    let paired: Value = serde_json::from_slice(&response.body).map_err(|_| Error::Pairing("Pim answered in a way this app does not read.".into()))?;
    let text = |key: &str| paired.get(key).and_then(Value::as_str).unwrap_or("").to_string();
    let (id, token) = (text("id"), text("token"));
    if id.is_empty() || !token.starts_with("pimc_") {
        return Err(Error::Pairing("Pim answered in a way this app does not read.".into()));
    }
    let credentials = DeviceCredentials::new(server, id, if text("name").is_empty() { name } else { text("name") }, token);
    store.save(&credentials)?;
    Ok(credentials)
}

/// Revokes this computer on the server with the person's API token (a 404 means it is already gone), then forgets the credential. When the
/// server cannot be reached, the credential stays, unless `force_local` says to forget it anyway.
pub fn unpair(transport: &dyn Transport, store: &dyn DeviceStore, credentials: &DeviceCredentials, user_token: Option<&str>, force_local: bool) -> Result<()> {
    if let Some(token) = user_token.map(str::trim).filter(|t| !t.is_empty()) {
        let server = credentials.server_url()?;
        let path = format!("/api/outposts/{}", credentials.outpost_id);
        match send(transport, &request(Method::Delete, &server, &path, token, None)) {
            Ok(response) if (200..300).contains(&response.status) || response.status == 404 => {}
            Ok(response) => {
                if !force_local {
                    return Err(refusal(response.status, &response.body, &credentials.name));
                }
            }
            Err(e) => {
                if !force_local {
                    return Err(e);
                }
            }
        }
    }
    store.delete()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credentials::MemoryDeviceStore;
    use std::sync::Mutex;

    struct Canned {
        seen: Mutex<Vec<HttpRequest>>,
        answer: Mutex<Vec<pim_client::Result<HttpResponse>>>,
    }

    impl Canned {
        fn new(answers: Vec<pim_client::Result<HttpResponse>>) -> Canned {
            Canned { seen: Mutex::new(vec![]), answer: Mutex::new(answers) }
        }
    }

    impl Transport for Canned {
        fn execute(&self, request: &HttpRequest) -> pim_client::Result<HttpResponse> {
            self.seen.lock().unwrap().push(request.clone());
            self.answer.lock().unwrap().remove(0)
        }
    }

    fn server() -> ServerUrl {
        ServerUrl::parse("https://pim.example.com").unwrap()
    }

    #[test]
    fn pairing_posts_the_name_with_the_users_token_and_keeps_the_device_token() {
        let transport = Canned::new(vec![Ok(HttpResponse::json(201, &json!({ "id": "cmp_9", "name": "Ada's Mac", "token": "pimc_o_x_secret" })))]);
        let store = MemoryDeviceStore::new();
        let paired = pair(&transport, &store, &server(), " pim_user_token ", "  Ada's Mac ").unwrap();
        assert_eq!((paired.outpost_id.as_str(), paired.name.as_str(), paired.token.as_str()), ("cmp_9", "Ada's Mac", "pimc_o_x_secret"));
        assert_eq!(store.load().unwrap().unwrap(), paired);
        let seen = transport.seen.lock().unwrap();
        assert_eq!((seen[0].method, seen[0].url.as_str()), (Method::Post, "https://pim.example.com/api/outposts"));
        assert_eq!(seen[0].header("authorization"), Some("Bearer pim_user_token"));
        assert_eq!(seen[0].header("origin"), Some("https://pim.example.com"));
        assert_eq!(serde_json::from_slice::<Value>(seen[0].body.as_ref().unwrap()).unwrap(), json!({ "name": "Ada's Mac" }));
    }

    #[test]
    fn a_refusal_keeps_nothing_and_says_why() {
        let store = MemoryDeviceStore::new();
        let denied = Canned::new(vec![Ok(HttpResponse::json(401, &json!({ "error": "unauthorized" })))]);
        assert_eq!(pair(&denied, &store, &server(), "t", "n"), Err(Error::Unauthorized));
        let taken = Canned::new(vec![Ok(HttpResponse::json(409, &json!({ "error": "conflict", "message": "An outpost named \"Mac\" already exists" })))]);
        let Err(Error::Pairing(message)) = pair(&taken, &store, &server(), "t", "Mac") else { panic!("expected a pairing error") };
        assert!(message.contains("“Mac” already exists"), "{message}");
        let odd = Canned::new(vec![Ok(HttpResponse::json(201, &json!({ "id": "c", "token": "not-a-device-token" })))]);
        assert!(matches!(pair(&odd, &store, &server(), "t", "n"), Err(Error::Pairing(_))));
        assert_eq!(store.load().unwrap(), None);
        assert!(matches!(pair(&denied, &store, &server(), "t", "   "), Err(Error::Config(_))));
        assert!(matches!(pair(&denied, &store, &server(), "  ", "n"), Err(Error::Config(_))));
    }

    #[test]
    fn a_server_message_never_leaks_a_token_into_the_error() {
        let store = MemoryDeviceStore::new();
        let leaky = Canned::new(vec![Ok(HttpResponse::json(500, &json!({ "message": "failed for pimc_o_abc_supersecret" })))]);
        let Err(Error::Pairing(message)) = pair(&leaky, &store, &server(), "t", "n") else { panic!("expected a pairing error") };
        assert!(!message.contains("supersecret"), "{message}");
    }

    #[test]
    fn unpairing_revokes_only_this_device_then_forgets_it() {
        let store = MemoryDeviceStore::new();
        let credentials = DeviceCredentials::new(&server(), "cmp_9", "Mac", "pimc_x");
        store.save(&credentials).unwrap();
        let transport = Canned::new(vec![Ok(HttpResponse::json(200, &json!({ "ok": true })))]);
        unpair(&transport, &store, &credentials, Some("pim_user"), false).unwrap();
        let seen = transport.seen.lock().unwrap();
        assert_eq!((seen[0].method, seen[0].url.as_str()), (Method::Delete, "https://pim.example.com/api/outposts/cmp_9"));
        assert_eq!(seen[0].header("authorization"), Some("Bearer pim_user"));
        assert_eq!(store.load().unwrap(), None);
    }

    #[test]
    fn an_unreachable_server_keeps_the_credential_unless_forced_and_a_404_counts_as_gone() {
        let credentials = DeviceCredentials::new(&server(), "cmp_9", "Mac", "pimc_x");
        let store = MemoryDeviceStore::new();
        store.save(&credentials).unwrap();
        let down = Canned::new(vec![Err(pim_client::Error::Network("offline".into()))]);
        assert!(unpair(&down, &store, &credentials, Some("pim_user"), false).is_err());
        assert!(store.load().unwrap().is_some());
        let down = Canned::new(vec![Err(pim_client::Error::Network("offline".into()))]);
        unpair(&down, &store, &credentials, Some("pim_user"), true).unwrap();
        assert_eq!(store.load().unwrap(), None);
        store.save(&credentials).unwrap();
        let gone = Canned::new(vec![Ok(HttpResponse::json(404, &json!({})))]);
        unpair(&gone, &store, &credentials, Some("pim_user"), false).unwrap();
        assert_eq!(store.load().unwrap(), None);
        // Without the person's token only the local credential can go.
        store.save(&credentials).unwrap();
        let none = Canned::new(vec![]);
        unpair(&none, &store, &credentials, None, false).unwrap();
        assert!(none.seen.lock().unwrap().is_empty());
        assert_eq!(store.load().unwrap(), None);
    }
}
