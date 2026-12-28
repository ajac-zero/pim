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

    pub(crate) fn call<T: DeserializeOwned>(&self, method: Method, path: &str, body: Option<&Value>) -> Result<T> {
        let response = self.send(self.request(method, path, body, &[]))?;
        serde_json::from_slice(&response.body).map_err(|e| Error::Decode(format!("{path}: {e}")))
    }

    /// For answers with no body to read (`204`, or `{ ok: true }` that nobody needs).
    fn call_unit(&self, method: Method, path: &str, body: Option<&Value>) -> Result<()> {
        self.send(self.request(method, path, body, &[])).map(|_| ())
    }

    /// [`Client::call_unit`] for a trigger's change, which only applies to the revision the person saw (`If-Match`).
    fn call_revision(&self, method: Method, path: &str, revision: i64) -> Result<()> {
        self.send(self.request(method, path, None, &[("if-match", format!("\"{revision}\""))])).map(|_| ())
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

    /// A page of the Done chats, newest first, whose title has `query` in it; `after` as in [`Client::sidebar_page`].
    /// A Pim from before this filter answers with every chat, so the caller still reads each row's `done`.
    pub fn done_page(&self, limit: u32, query: &str, after: Option<&str>) -> Result<SidebarPage> {
        let mut path = format!("/api/snapshot/sidebar?limit={limit}&done=1");
        if !query.is_empty() {
            path.push_str(&format!("&q={}", encode(query)));
        }
        if let Some(after) = after {
            path.push_str(&format!("&after={}", encode(after)));
        }
        self.call(Method::Get, &path, None)
    }

    /// Whether a chat is Done, or `None` when it is gone.
    pub fn chat_done(&self, chat: &str) -> Result<Option<bool>> {
        match self.call::<Value>(Method::Get, &format!("/api/sessions/{}", encode(chat)), None) {
            // `archived` is what a Pim from before Done says.
            Ok(body) => Ok(Some(body.get("done").or_else(|| body.get("archived")).and_then(Value::as_bool).unwrap_or(false))),
            Err(Error::Status { status: 404, .. }) => Ok(None),
            Err(e) => Err(e),
        }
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

    /// Sends a text-only message.
    pub fn send_message(&self, chat: &str, text: &str, operation_id: &str, steer: bool) -> Result<()> {
        self.send_message_with_images(chat, text, &[], operation_id, steer)
    }

    /// Sends a message with optional inline base64 images.
    pub fn send_message_with_images(&self, chat: &str, text: &str, images: &[(String, String)], operation_id: &str, steer: bool) -> Result<()> {
        let content = if images.is_empty() {
            json!(text)
        } else {
            let mut parts: Vec<Value> = Vec::new();
            if !text.is_empty() {
                parts.push(json!({ "type": "text", "text": text }));
            }
            for (data, mime) in images {
                parts.push(json!({ "type": "image", "data": data, "mimeType": mime }));
            }
            Value::Array(parts)
        };
        let mut body = json!({ "content": content, "text": text, "operationId": operation_id, "commandId": operation_id });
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
        self.write_file_bytes(path, text.as_bytes(), if_match, create_only)
    }

    /// [`Client::write_file`] for any bytes: a PDF, a picture, a model or an archive.
    pub fn write_file_bytes(&self, path: &str, bytes: &[u8], if_match: Option<&str>, create_only: bool) -> Result<FileWrite> {
        let mut extra = vec![("content-type", "application/octet-stream".to_string())];
        if let Some(hash) = if_match {
            extra.push(("if-match", format!("\"{hash}\"")));
        }
        if create_only {
            extra.push(("if-none-match", "*".into()));
        }
        let mut request = self.request(Method::Put, &format!("/api/files/content?path={}", encode(path)), None, &extra);
        request.body = Some(bytes.to_vec());
        let response = self.send(request)?;
        serde_json::from_slice(&response.body).map_err(|e| Error::Decode(format!("write {path}: {e}")))
    }

    /// Reads a computer app's metadata (`GET /api/computer-apps/:id`), for `canvas_open_app` notices.
    pub fn computer_app(&self, id: &str) -> Result<Value> {
        self.call(Method::Get, &format!("/api/computer-apps/{}", encode(id)), None)
    }

    pub fn open_computer_app(&self, root: &str) -> Result<Value> {
        self.call(Method::Post, "/api/computer-apps", Some(&json!({ "root": root })))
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
        // A guest is refused with 403: that is said, and does not end their session.
        Ok(self.call::<Body>(Method::Get, &path, None).map_err(not_allowed)?.threads)
    }

    /// Bytes at an address on Pim (a picture's `/api/images/…`, an agent's `/api/agents/:id/icon`, or a file's content address).
    pub fn get_bytes(&self, path: &str) -> Result<Vec<u8>> {
        Ok(self.send(self.request(Method::Get, path, None, &[("accept", "*/*".into())]))?.body)
    }

    /// Bytes at an external HTTP(S) address (such as an external agent icon URL). Never attaches
    /// the user's Pim Bearer token to third-party hosts.
    pub fn get_external_bytes(&self, url: &str) -> Result<Vec<u8>> {
        let req = HttpRequest { method: Method::Get, url: url.to_string(), headers: vec![("accept".to_string(), "image/*, */*".to_string())], body: None };
        Ok(self.send(req)?.body)
    }

    // ---- chat extras ----

    /// Asks the model again in a chat held after a model error.
    pub fn retry(&self, chat: &str) -> Result<()> {
        self.call_unit(Method::Post, &format!("/api/sessions/{}/retry", encode(chat)), Some(&json!({})))
    }

    /// Has a message queued behind the agent's work join it after the agent's current step.
    pub fn steer_queued(&self, chat: &str, id: i64) -> Result<()> {
        self.call_unit(Method::Post, &format!("/api/sessions/{}/queue/{id}/steer", encode(chat)), Some(&json!({})))
    }

    /// Takes a queued message back before the agent reads it.
    pub fn cancel_queued(&self, chat: &str, id: i64) -> Result<()> {
        self.call_unit(Method::Delete, &format!("/api/sessions/{}/queue/{id}", encode(chat)), None)
    }

    /// Replaces the chat's tags.
    pub fn set_tags(&self, chat: &str, tags: &[String]) -> Result<()> {
        self.call_unit(Method::Put, &format!("/api/sessions/{}/tags", encode(chat)), Some(&json!({ "tags": tags })))
    }

    /// Context window fullness for a chat (`GET /api/sessions/:id/context`).
    pub fn session_context(&self, chat: &str) -> Result<Option<SessionContext>> {
        #[derive(serde::Deserialize)]
        struct Body {
            context: Option<SessionContext>,
        }
        Ok(self.call::<Body>(Method::Get, &format!("/api/sessions/{}/context", encode(chat)), None)?.context)
    }

    /// Total session spend and cache hit ratio (`GET /api/sessions/:id/cost`).
    pub fn session_cost(&self, chat: &str) -> Result<SessionCost> {
        self.call(Method::Get, &format!("/api/sessions/{}/cost", encode(chat)), None)
    }

    /// Compacts older context in the chat (`POST /api/sessions/:id/compact`).
    pub fn compact_chat(&self, chat: &str) -> Result<CompactResult> {
        let command_id = format!("compact-{}", uuid::Uuid::new_v4());
        self.call(Method::Post, &format!("/api/sessions/{}/compact", encode(chat)), Some(&json!({ "commandId": command_id })))
    }

    /// Retries a chat from one of the person's messages (`POST /api/sessions/:id/messages/:message/retry`).
    pub fn retry_from_message(&self, chat: &str, message_id: &str) -> Result<()> {
        let command_id = format!("retry-{}", uuid::Uuid::new_v4());
        self.call_unit(
            Method::Post,
            &format!("/api/sessions/{}/messages/{}/retry", encode(chat), encode(message_id)),
            Some(&json!({ "commandId": command_id })),
        )
    }

    /// Forks a chat at an assistant message (`POST /api/sessions/:id/fork`).
    pub fn fork_chat(&self, chat: &str, at_message_id: &str) -> Result<ForkedSession> {
        self.call(Method::Post, &format!("/api/sessions/{}/fork", encode(chat)), Some(&json!({ "at": at_message_id })))
    }

    // ---- approvals and notifications ----

    /// The tool calls waiting for a decision (`pending`), or the decided ones; every one with `None`.
    pub fn approvals(&self, status: Option<&str>) -> Result<Vec<Approval>> {
        #[derive(serde::Deserialize)]
        struct Body {
            approvals: Vec<Approval>,
        }
        let path = match status {
            Some(status) => format!("/api/approvals?status={}", encode(status)),
            None => "/api/approvals".to_string(),
        };
        Ok(self.call::<Body>(Method::Get, &path, None)?.approvals)
    }

    /// Approves or denies one call. `always` also remembers the tool; `choice` answers a connected service's own question.
    pub fn decide_approval(&self, id: &str, approve: bool, always: bool, choice: Option<&str>) -> Result<Approval> {
        let mut body = serde_json::Map::new();
        if always {
            body.insert("always".into(), json!(true));
        }
        if let Some(choice) = choice {
            body.insert("choice".into(), json!(choice));
        }
        let verb = if approve { "approve" } else { "deny" };
        self.call(Method::Post, &format!("/api/approvals/{}/{verb}", encode(id)), Some(&Value::Object(body))).map_err(|e| match e {
            // A 409 here is not a file that changed: someone decided the approval first.
            Error::Conflict { .. } => Error::Status { status: 409, message: "That approval was already decided.".into() },
            other => other,
        })
    }

    pub fn notifications(&self) -> Result<Vec<Notification>> {
        #[derive(serde::Deserialize)]
        struct Body {
            notifications: Vec<Notification>,
        }
        Ok(self.call::<Body>(Method::Get, "/api/notifications", None)?.notifications)
    }

    pub fn mark_notification_read(&self, id: &str) -> Result<()> {
        self.call_unit(Method::Post, &format!("/api/notifications/{}/read", encode(id)), Some(&json!({})))
    }

    // ---- agents ----

    /// Makes an agent. Its model is chosen after, with [`Client::set_agent_model`].
    pub fn create_agent(&self, name: &str, role: &str, description: &str, instructions: &str) -> Result<Agent> {
        let mut body = json!({ "name": name, "description": description, "instructions": instructions, "apps": [] });
        if !role.trim().is_empty() {
            body["role"] = json!(role);
        }
        self.call(Method::Post, "/api/agents", Some(&body)).map_err(not_allowed)
    }

    /// Changes an agent's name, role and instructions; what is not named stays as it is.
    pub fn update_agent(&self, id: &str, name: &str, role: &str, instructions: &str) -> Result<Agent> {
        let mut body = json!({ "name": name, "instructions": instructions });
        if !role.trim().is_empty() {
            body["role"] = json!(role);
        }
        self.call(Method::Put, &format!("/api/agents/{}", encode(id)), Some(&body)).map_err(not_allowed)
    }

    /// Chooses the model an agent runs on; `None` follows the default model again.
    pub fn set_agent_model(&self, id: &str, model: Option<&ModelRef>) -> Result<()> {
        let body = match model {
            Some(m) => json!({ "provider": m.provider, "id": m.id }),
            None => json!({ "provider": null, "id": null }),
        };
        self.call_unit(Method::Put, &format!("/api/agents/{}/model", encode(id)), Some(&body)).map_err(not_allowed)
    }

    /// Deletes an agent. Pim refuses to delete the person's last one.
    pub fn delete_agent(&self, id: &str) -> Result<()> {
        self.call_unit(Method::Delete, &format!("/api/agents/{}", encode(id)), None).map_err(not_allowed)
    }

    // ---- triggers ----

    /// A page of triggers, oldest first. A Pim whose triggers are off answers 404, which is an [`Error::Status`].
    pub fn triggers(&self, cursor: Option<&str>) -> Result<TriggerPage> {
        let mut path = "/api/triggers?limit=50".to_string();
        if let Some(cursor) = cursor {
            path.push_str(&format!("&cursor={}", encode(cursor)));
        }
        self.call(Method::Get, &path, None)
    }

    pub fn pause_trigger(&self, id: &str, revision: i64) -> Result<()> {
        self.call_revision(Method::Post, &format!("/api/triggers/{}/pause", encode(id)), revision)
    }

    pub fn resume_trigger(&self, id: &str, revision: i64) -> Result<()> {
        self.call_revision(Method::Post, &format!("/api/triggers/{}/resume", encode(id)), revision)
    }

    pub fn delete_trigger(&self, id: &str, revision: i64) -> Result<()> {
        self.call_revision(Method::Delete, &format!("/api/triggers/{}", encode(id)), revision)
    }

    pub fn trigger_runs(&self, id: &str) -> Result<Vec<TriggerRun>> {
        Ok(self.call::<TriggerRunPage>(Method::Get, &format!("/api/triggers/{}/runs?limit=10", encode(id)), None)?.runs)
    }

    // ---- memory ----

    pub fn memory(&self) -> Result<MemorySummary> {
        self.call(Method::Get, "/api/memory", None)
    }

    /// The newest memories, optionally of one scope and matching a search. Pim reads the search as a regular expression, so
    /// what a person types is escaped to match as typed.
    pub fn memory_log(&self, scope: Option<&str>, search: Option<&str>) -> Result<Vec<MemoryEntry>> {
        #[derive(serde::Deserialize)]
        struct Body {
            entries: Vec<MemoryEntry>,
        }
        let mut path = "/api/memory/log?limit=100".to_string();
        if let Some(scope) = scope.filter(|s| !s.is_empty()) {
            path.push_str(&format!("&scope={}", encode(scope)));
        }
        if let Some(search) = search.map(str::trim).filter(|s| !s.is_empty()) {
            path.push_str(&format!("&q={}", encode(&regex_escape(search))));
        }
        Ok(self.call::<Body>(Method::Get, &path, None)?.entries)
    }

    // ---- files, beyond reading and writing one ----

    /// Deletes a file, or a folder with everything in it.
    pub fn delete_file(&self, path: &str) -> Result<()> {
        self.call_unit(Method::Delete, &format!("/api/files?path={}", encode(path)), None)
    }

    /// Makes a folder. Pim keeps files, not folders: a folder is there while a file is in it, so this writes an empty
    /// `.keep` file for it to hold (the app hides it).
    pub fn create_folder(&self, path: &str) -> Result<()> {
        self.write_file(&format!("{}/{KEEP_FILE}", path.trim_end_matches('/')), "", None, true).map(|_| ())
    }

    /// Everything under `root` whose name has `query` in it, looking folder by folder, nearest first. It stops after a
    /// bounded number of folders, so a huge tree answers with what was found so far.
    pub fn search_files(&self, root: &str, query: &str) -> Result<Vec<FileEntry>> {
        const MAX_FOLDERS: usize = 200;
        const MAX_HITS: usize = 200;
        let needle = query.trim().to_lowercase();
        let mut found = Vec::new();
        if needle.is_empty() {
            return Ok(found);
        }
        let mut queue = std::collections::VecDeque::from([root.to_string()]);
        let mut looked = 0;
        while let Some(dir) = queue.pop_front() {
            if looked >= MAX_FOLDERS || found.len() >= MAX_HITS {
                break;
            }
            looked += 1;
            for entry in self.list_files(&dir)?.entries {
                if entry.name == KEEP_FILE {
                    continue;
                }
                if entry.name.to_lowercase().contains(&needle) {
                    found.push(entry.clone());
                }
                if entry.kind == FileKind::Directory {
                    queue.push_back(entry.path);
                }
            }
        }
        Ok(found)
    }

    // ---- coding threads ----

    pub fn coding_thread(&self, id: &str) -> Result<CodingDetail> {
        self.call(Method::Get, &format!("/api/coding/threads/{}", encode(id)), None)
    }

    /// What the thread and its agent said, in the shape a chat's messages have.
    pub fn coding_transcript(&self, id: &str) -> Result<Vec<Message>> {
        #[derive(serde::Deserialize)]
        struct Body {
            messages: Vec<Message>,
        }
        Ok(self.call::<Body>(Method::Get, &format!("/api/coding/threads/{}/transcript", encode(id)), None)?.messages)
    }

    pub fn coding_diff(&self, id: &str) -> Result<CodingDiff> {
        self.call(Method::Get, &format!("/api/coding/threads/{}/diff", encode(id)), None)
    }

    pub fn coding_checks(&self, id: &str) -> Result<Vec<CodingCheck>> {
        #[derive(serde::Deserialize)]
        struct Body {
            runs: Vec<CodingCheck>,
        }
        Ok(self.call::<Body>(Method::Get, &format!("/api/coding/threads/{}/tests", encode(id)), None)?.runs)
    }

    /// Tells a thread something while it works. With `interrupt` the agent stops what it is doing to read it.
    pub fn steer_coding(&self, id: &str, text: &str, interrupt: bool) -> Result<()> {
        let body = json!({ "text": text, "interrupt": interrupt, "operationId": uuid::Uuid::new_v4().to_string() });
        self.call_unit(Method::Post, &format!("/api/coding/threads/{}/steer", encode(id)), Some(&body)).map_err(not_allowed)
    }

    /// Stops the thread's current turn.
    pub fn abort_coding(&self, id: &str) -> Result<()> {
        self.call_unit(Method::Post, &format!("/api/coding/threads/{}/abort", encode(id)), Some(&json!({}))).map_err(not_allowed)
    }

    /// Says the person has seen the thread's latest output.
    pub fn coding_seen(&self, id: &str) -> Result<()> {
        self.call_unit(Method::Post, &format!("/api/coding/threads/{}/seen", encode(id)), Some(&json!({})))
    }

    /// Archives a thread. With `discard_unsaved` its workspace's files are deleted too.
    pub fn archive_coding(&self, id: &str, discard_unsaved: bool) -> Result<()> {
        let body = if discard_unsaved { json!({ "discardUnsaved": true }) } else { json!({}) };
        self.call_unit(Method::Post, &format!("/api/coding/threads/{}/archive", encode(id)), Some(&body)).map_err(not_allowed)
    }

    /// Cancels a thread that has not started yet.
    pub fn cancel_coding(&self, id: &str) -> Result<()> {
        self.call_unit(Method::Post, &format!("/api/coding/threads/{}/cancel", encode(id)), Some(&json!({}))).map_err(not_allowed)
    }

    /// Makes a paired Outpost the person's own coding pool, answering its pool id.
    pub fn register_coding_outpost(&self, computer_id: &str) -> Result<String> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Body {
            pool_id: String,
        }
        let body = json!({ "computerId": computer_id });
        Ok(self.call::<Body>(Method::Post, "/api/coding/destinations", Some(&body)).map_err(not_allowed)?.pool_id)
    }

    /// Starts a thread. The form is checked first ([`StartCoding::problem`]); a form that cannot be sent is a [`Error::Config`].
    pub fn start_coding(&self, form: &StartCoding) -> Result<Created> {
        if let Some(problem) = form.problem() {
            return Err(Error::Config(problem.to_string()));
        }
        let mut body = form.body(&uuid::Uuid::new_v4().to_string()).ok_or_else(|| Error::Config("Choose the model the thread runs on.".into()))?;
        // Amp runs in its own orbs; any other harness is pinned to the Outpost by the pool registered for it.
        if let Some(computer) = form.outpost.as_deref().filter(|_| form.harness != "amp") {
            body["pool"] = self.register_coding_outpost(computer)?.into();
        }
        self.call(Method::Post, "/api/coding/threads", Some(&body)).map_err(not_allowed)
    }
}

/// A 403 on something a person does is Pim saying they may not, not that their token is bad: it is said, and the session stays.
pub(crate) fn not_allowed(error: Error) -> Error {
    match error {
        Error::Unauthorized { status: 403 } => Error::Status { status: 403, message: "Pim says you are not allowed to do that here.".into() },
        other => other,
    }
}

/// The file Pim keeps in a folder made empty, so the folder exists; lists hide it.
pub const KEEP_FILE: &str = ".keep";

/// Whether `name` can be the name of one file or folder: not empty, not `.` or `..`, no `/`, no control characters.
pub fn valid_file_name(name: &str) -> bool {
    let name = name.trim();
    !name.is_empty() && name != "." && name != ".." && name != KEEP_FILE && !name.contains('/') && !name.chars().any(char::is_control) && name.len() <= 200
}

/// Escapes what a regular expression would read as syntax, so a search matches the text as typed.
pub fn regex_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if "\\.+*?()|[]{}^$#&-~".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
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
