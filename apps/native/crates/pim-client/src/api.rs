//! Pim's REST API, typed. The client is generic over a [`Transport`] so tests answer from canned responses and the
//! app answers over HTTPS ([`UreqTransport`]). Paths and shapes follow `web/src/lib/pim-api.ts` and the routes in
//! `packages/server/src/routes/` and `packages/app/src/routes/`.

use std::io::Read;
use std::sync::Arc;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::config::Credentials;
use crate::error::{Error, Result};
use crate::model::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    Get,
    Post,
    Put,
    Patch,
    Delete,
}

impl Method {
    pub fn as_str(self) -> &'static str {
        match self {
            Method::Get => "GET",
            Method::Post => "POST",
            Method::Put => "PUT",
            Method::Patch => "PATCH",
            Method::Delete => "DELETE",
        }
    }
}

#[derive(Debug, Clone)]
pub struct HttpRequest {
    pub method: Method,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
}

impl HttpRequest {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn json(status: u16, value: &Value) -> HttpResponse {
        HttpResponse { status, headers: vec![("content-type".into(), "application/json".into())], body: serde_json::to_vec(value).unwrap() }
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

/// What actually sends a request. Implementations return the response whatever its status; only a request that got no
/// answer is an `Err`.
pub trait Transport: Send + Sync {
    fn execute(&self, request: &HttpRequest) -> Result<HttpResponse>;
}

/// Blocking HTTPS over `ureq` with rustls.
pub struct UreqTransport {
    agent: ureq::Agent,
}

impl UreqTransport {
    pub fn new() -> UreqTransport {
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(10))
            .timeout(Duration::from_secs(60))
            .user_agent(concat!("pim-native/", env!("CARGO_PKG_VERSION")))
            .redirects(0)
            .build();
        UreqTransport { agent }
    }
}

impl Default for UreqTransport {
    fn default() -> Self {
        Self::new()
    }
}

impl Transport for UreqTransport {
    fn execute(&self, request: &HttpRequest) -> Result<HttpResponse> {
        let mut call = self.agent.request(request.method.as_str(), &request.url);
        for (name, value) in &request.headers {
            call = call.set(name, value);
        }
        let outcome = match &request.body {
            Some(body) => call.send_bytes(body),
            None => call.call(),
        };
        let response = match outcome {
            Ok(r) => r,
            // A status that is not a success still has a body to read.
            Err(ureq::Error::Status(_, r)) => r,
            Err(ureq::Error::Transport(t)) => return Err(Error::Network(describe_transport(&t))),
        };
        let status = response.status();
        let headers = response.headers_names().into_iter().filter_map(|n| response.header(&n).map(|v| (n.clone(), v.to_string()))).collect();
        let mut body = Vec::new();
        response.into_reader().take(32 * 1024 * 1024).read_to_end(&mut body).map_err(|e| Error::Network(e.to_string()))?;
        Ok(HttpResponse { status, headers, body })
    }
}

fn describe_transport(t: &ureq::Transport) -> String {
    match t.kind() {
        ureq::ErrorKind::Dns => "Could not find that server. Check the address.".into(),
        ureq::ErrorKind::ConnectionFailed => "Could not connect to that server.".into(),
        _ => format!("Could not reach Pim: {t}"),
    }
}

/// The part of an error body Pim's two server generations both send: `{ error, message }`.
fn refusal_message(body: &[u8], status: u16) -> String {
    let parsed: Option<Value> = serde_json::from_slice(body).ok();
    let text = |key: &str| parsed.as_ref().and_then(|v| v.get(key)).and_then(Value::as_str).map(str::to_string);
    // The v2 server's `error` is a code such as `bad_request`; its `message` says more.
    text("message").or_else(|| text("error")).unwrap_or_else(|| format!("Pim answered {status}"))
}

/// The typed client of one Pim, as one person.
#[derive(Clone)]
pub struct Client {
    credentials: Credentials,
    transport: Arc<dyn Transport>,
}

impl Client {
    pub fn new(credentials: Credentials) -> Client {
        Client::with_transport(credentials, Arc::new(UreqTransport::new()))
    }

    pub fn with_transport(credentials: Credentials, transport: Arc<dyn Transport>) -> Client {
        Client { credentials, transport }
    }

    pub fn credentials(&self) -> &Credentials {
        &self.credentials
    }

    fn request(&self, method: Method, path: &str, body: Option<&Value>, extra: &[(&str, String)]) -> HttpRequest {
        let mut headers = vec![("authorization".to_string(), self.credentials.bearer()), ("accept".to_string(), "application/json".to_string())];
        if body.is_some() {
            headers.push(("content-type".into(), "application/json".into()));
        }
        headers.extend(extra.iter().map(|(k, v)| (k.to_string(), v.clone())));
        HttpRequest { method, url: self.credentials.server.join(path), headers, body: body.map(|b| serde_json::to_vec(b).unwrap()) }
    }

    /// Sends a request and returns the response of a success, or the error its status stands for.
    fn send(&self, request: HttpRequest) -> Result<HttpResponse> {
        let response = self.transport.execute(&request)?;
        match response.status {
            200..=299 => Ok(response),
            401 | 403 | 410 => Err(Error::Unauthorized { status: response.status }),
            // A write whose `If-Match` or `If-None-Match` no longer holds: the v2 server answers 412
            // `precondition_failed`; the older Worker 409 `conflict`. Other 409s are not about the file.
            status @ (409 | 412) => {
                let parsed: Option<Value> = serde_json::from_slice(&response.body).ok();
                let code = parsed.as_ref().and_then(|v| v.get("error")).and_then(Value::as_str);
                if status == 412 || code == Some("conflict") {
                    let hash = parsed.as_ref().and_then(|v| v.get("currentHash")).and_then(Value::as_str).map(str::to_string);
                    return Err(Error::Conflict { current_hash: hash });
                }
                Err(Error::Status { status, message: refusal_message(&response.body, status) })
            }
            status => Err(Error::Status { status, message: refusal_message(&response.body, status) }),
        }
    }

    fn call<T: DeserializeOwned>(&self, method: Method, path: &str, body: Option<&Value>) -> Result<T> {
        let response = self.send(self.request(method, path, body, &[]))?;
        serde_json::from_slice(&response.body).map_err(|e| Error::Decode(format!("{path}: {e}")))
    }

    /// For answers with no body to read (`204`, or `{ ok: true }` that nobody needs).
    fn call_unit(&self, method: Method, path: &str, body: Option<&Value>) -> Result<()> {
        self.send(self.request(method, path, body, &[])).map(|_| ())
    }

    // ---- account ----

    /// Checks the token: `GET /api/account` answers 200 for any valid credential. (`/auth/session` only reports a
    /// browser's cookie session, so it says "signed out" for a token.)
    pub fn account(&self) -> Result<Account> {
        let response = self.send(self.request(Method::Get, "/api/account", None, &[]))?;
        let value: Value = serde_json::from_slice(&response.body).map_err(|e| Error::Decode(format!("/api/account: {e}")))?;
        Ok(Account::from_json(&value))
    }

    // ---- chats ----

    /// A page of the sidebar (`limit` chats, newest first); `after` is the previous page's `next_after`.
    pub fn sidebar_page(&self, limit: u32, after: Option<&str>) -> Result<SidebarPage> {
        let mut path = format!("/api/snapshot/sidebar?limit={limit}");
        if let Some(after) = after {
            path.push_str(&format!("&after={}", encode(after)));
        }
        self.call(Method::Get, &path, None)
    }

    /// A page of a chat's messages (newest `limit`), with the cursor to follow it live from; `before` loads older ones.
    pub fn chat_page(&self, chat: &str, limit: u32, before: Option<&str>) -> Result<ChatPage> {
        let mut path = format!("/api/snapshot/chat/{}?limit={limit}", encode(chat));
        if let Some(before) = before {
            path.push_str(&format!("&before={}", encode(before)));
        }
        self.call(Method::Get, &path, None)
    }

    /// Starts a chat with an agent (the default agent when `agent` is `None`). The chat is listed once Pim projects it.
    pub fn create_chat(&self, agent: Option<&str>, title: Option<&str>) -> Result<Created> {
        let mut body = serde_json::Map::new();
        if let Some(agent) = agent {
            body.insert("agent".into(), json!(agent));
        }
        if let Some(title) = title {
            body.insert("title".into(), json!(title));
        }
        self.call(Method::Post, "/api/sessions", Some(&Value::Object(body)))
    }

    /// Sends a message. Sent again with the same `operation_id`, a message is placed once. While the agent is at work a
    /// message waits behind its run, or with `steer` joins it after the agent's current step.
    pub fn send_message(&self, chat: &str, text: &str, operation_id: &str, steer: bool) -> Result<()> {
        let mut body = json!({ "content": text, "text": text, "operationId": operation_id, "commandId": operation_id });
        if steer {
            body["whenBusy"] = json!("steer");
        }
        self.call_unit(Method::Post, &format!("/api/sessions/{}/messages", encode(chat)), Some(&body))
    }

    /// Chooses this chat's own model (`None` follows its agent's again) and thinking level (`None` is the default).
    pub fn set_chat_model(&self, chat: &str, model: Option<&ModelRef>) -> Result<()> {
        let body = match model {
            Some(m) => json!({ "provider": m.provider, "id": m.id }),
            None => json!({ "provider": null, "id": null }),
        };
        self.call_unit(Method::Put, &format!("/api/sessions/{}/model", encode(chat)), Some(&body))
    }

    pub fn set_chat_thinking(&self, chat: &str, level: Option<&str>) -> Result<()> {
        self.call_unit(Method::Put, &format!("/api/sessions/{}/thinking", encode(chat)), Some(&json!({ "level": level })))
    }

    /// Stops the chat's run.
    pub fn abort(&self, chat: &str) -> Result<()> {
        let command = uuid::Uuid::new_v4().to_string();
        self.call_unit(Method::Post, &format!("/api/sessions/{}/abort", encode(chat)), Some(&json!({ "commandId": command })))
    }

    pub fn mark_done(&self, chat: &str) -> Result<()> {
        self.call_unit(Method::Post, &format!("/api/sessions/{}/done", encode(chat)), Some(&json!({})))
    }

    /// Makes a Done chat active again.
    pub fn reopen(&self, chat: &str) -> Result<()> {
        let command = uuid::Uuid::new_v4().to_string();
        self.call_unit(Method::Post, &format!("/api/sessions/{}/reopen", encode(chat)), Some(&json!({ "commandId": command })))
    }

    /// Marks the chat's latest answer as read.
    pub fn mark_read(&self, chat: &str) -> Result<()> {
        self.call_unit(Method::Post, &format!("/api/sessions/{}/read", encode(chat)), Some(&json!({})))
    }

    // ---- agents and models ----

    pub fn agents(&self) -> Result<Vec<Agent>> {
        #[derive(serde::Deserialize)]
        struct Body {
            agents: Vec<Agent>,
        }
        Ok(self.call::<Body>(Method::Get, "/api/agents", None)?.agents)
    }

    pub fn models(&self) -> Result<ModelSettings> {
        self.call(Method::Get, "/api/model", None)
    }

    // ---- files ----

    pub fn list_files(&self, path: &str) -> Result<FileListing> {
        self.call(Method::Get, &format!("/api/files?path={}", encode(path)), None)
    }

    pub fn read_file(&self, path: &str) -> Result<FileRead> {
        let response = self.send(self.request(Method::Get, &format!("/api/files/content?path={}", encode(path)), None, &[("accept", "*/*".into())]))?;
        let is_hash = |v: &str| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit());
        // Only a real hash is kept: it is sent back as `If-Match`, which Pim refuses for anything else.
        let sha256 = [response.header("x-file-sha256").map(str::to_string), response.header("etag").map(|e| e.trim_start_matches("W/").replace('"', ""))]
            .into_iter()
            .flatten()
            .find(|v| is_hash(v));
        Ok(FileRead { bytes: response.body, sha256 })
    }

    /// Writes a file's text. With `if_match` the write only happens while the file still has that hash; a refusal is
    /// [`Error::Conflict`]. With `create_only` it only happens when the file does not exist.
    pub fn write_file(&self, path: &str, text: &str, if_match: Option<&str>, create_only: bool) -> Result<FileWrite> {
        let mut extra = vec![("content-type", "application/octet-stream".to_string())];
        if let Some(hash) = if_match {
            extra.push(("if-match", format!("\"{hash}\"")));
        }
        if create_only {
            extra.push(("if-none-match", "*".into()));
        }
        let mut request = self.request(Method::Put, &format!("/api/files/content?path={}", encode(path)), None, &extra);
        request.body = Some(text.as_bytes().to_vec());
        let response = self.send(request)?;
        serde_json::from_slice(&response.body).map_err(|e| Error::Decode(format!("write {path}: {e}")))
    }

    // ---- outposts ----

    pub fn outposts(&self) -> Result<Vec<Outpost>> {
        #[derive(serde::Deserialize)]
        struct Body {
            outposts: Vec<Outpost>,
        }
        Ok(self.call::<Body>(Method::Get, "/api/outposts", None)?.outposts)
    }

    /// Pairs a new Outpost. Its token is in the answer and nowhere else.
    pub fn pair_outpost(&self, name: &str) -> Result<PairedOutpost> {
        self.call(Method::Post, "/api/outposts", Some(&json!({ "name": name })))
    }

    pub fn rename_outpost(&self, id: &str, name: &str) -> Result<()> {
        self.call_unit(Method::Patch, &format!("/api/outposts/{}", encode(id)), Some(&json!({ "name": name })))
    }

    pub fn revoke_outpost(&self, id: &str) -> Result<()> {
        self.call_unit(Method::Delete, &format!("/api/outposts/{}", encode(id)), None)
    }

    // ---- coding ----

    pub fn coding_threads(&self, archived: bool) -> Result<Vec<CodingThread>> {
        #[derive(serde::Deserialize)]
        struct Body {
            threads: Vec<CodingThread>,
        }
        let path = format!("/api/coding/threads{}", if archived { "?archived=1" } else { "" });
        Ok(self.call::<Body>(Method::Get, &path, None)?.threads)
    }
}

/// Percent-encodes a query value or path segment.
pub fn encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}
