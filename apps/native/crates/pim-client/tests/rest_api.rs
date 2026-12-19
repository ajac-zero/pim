//! The typed REST client against canned responses shaped like Pim's real ones (the routes in
//! `packages/server/src/routes/`, `packages/app/src/routes/` and `gate-extras.ts`).

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use pim_client::api::{HttpRequest, HttpResponse, Method, Transport};
use pim_client::model::*;
use pim_client::{Client, Credentials, Error, ServerUrl};
use serde_json::{Value, json};

#[derive(Default)]
struct Scripted {
    requests: Mutex<Vec<HttpRequest>>,
    responses: Mutex<VecDeque<HttpResponse>>,
}

impl Transport for Scripted {
    fn execute(&self, request: &HttpRequest) -> pim_client::Result<HttpResponse> {
        self.requests.lock().unwrap().push(request.clone());
        Ok(self.responses.lock().unwrap().pop_front().expect("a response was scripted"))
    }
}

fn client(responses: Vec<HttpResponse>) -> (Client, Arc<Scripted>) {
    let transport = Arc::new(Scripted { requests: Mutex::default(), responses: Mutex::new(responses.into()) });
    let server = ServerUrl::parse("https://pim.example.com").unwrap();
    (Client::with_transport(Credentials::new(server, "pim_owner_secret"), transport.clone()), transport)
}

fn ok(value: Value) -> HttpResponse {
    HttpResponse::json(200, &value)
}

fn only(transport: &Scripted) -> HttpRequest {
    let requests = transport.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    requests[0].clone()
}

fn body(request: &HttpRequest) -> Value {
    serde_json::from_slice(request.body.as_ref().expect("a body")).unwrap()
}

#[test]
fn every_request_carries_the_bearer_token() {
    let (client, transport) = client(vec![ok(json!({ "agents": [] }))]);
    client.agents().unwrap();
    let request = only(&transport);
    assert_eq!(request.header("authorization"), Some("Bearer pim_owner_secret"));
    assert_eq!(request.url, "https://pim.example.com/api/agents");
}

#[test]
fn the_account_is_read_from_either_shape_the_server_answers_with() {
    let (c, _) = client(vec![ok(json!({ "username": "ada", "ownerId": "own_1", "role": "admin", "usage": {} }))]);
    let account = c.account().unwrap();
    assert_eq!((account.username.as_deref(), account.owner_id.as_deref(), account.role.as_deref()), (Some("ada"), Some("own_1"), Some("admin")));
    let (c, _) = client(vec![ok(
        json!({ "account": { "username": "bob", "ownerId": "own_2", "role": "member" }, "principal": { "kind": "token", "scopes": ["api:read"] } }),
    )]);
    assert_eq!(c.account().unwrap().username.as_deref(), Some("bob"));
}

#[test]
fn a_sidebar_page_reads_rows_summaries_coding_threads_and_both_cursors() {
    let page = json!({
        "sessions": [
            { "chatId": "7d1f", "title": "Trip", "busy": true, "unread": false, "stalled": false, "updatedAt": 1_700_000_200_000i64,
              "summary": { "tags": ["travel"], "createdAt": 1_700_000_000_000i64, "responseAt": null, "done": false, "archived": false,
                           "agent": { "id": "ag1", "name": "Ada" },
                           "model": { "model": { "provider": "own:gw", "id": "claude", "name": "Claude", "images": true }, "override": true },
                           "thinkingLevel": "high", "cacheRetention": null, "contextTokens": 1234, "compacting": false,
                           "startedBy": { "session": "p1", "agent": { "id": "ag2", "name": "Bo" }, "task": "t", "state": "running" } } },
            { "chatId": "9a", "title": null, "busy": false, "unread": true, "stalled": false, "updatedAt": 5, "summary": { "archived": true } }
        ],
        "coding": [{ "threadId": "th1", "title": "Fix it", "harness": "amp", "state": "running", "running": true, "unread": true, "updatedAt": 9, "summary": {} }],
        "nextAfter": "1700000000000:7d1f",
        "liveCursor": "part:3:99"
    });
    let (c, transport) = client(vec![ok(page)]);
    let got = c.sidebar_page(50, Some("1700:abc/d")).unwrap();
    assert_eq!(only(&transport).url, "https://pim.example.com/api/snapshot/sidebar?limit=50&after=1700%3Aabc%2Fd");
    assert_eq!((got.next_after.as_deref(), got.live_cursor.as_deref()), (Some("1700000000000:7d1f"), Some("part:3:99")));

    let trip = Session::from_row(&got.sessions[0]);
    assert!(trip.busy && !trip.done);
    assert_eq!(trip.tags, vec!["travel"]);
    assert_eq!(trip.agent.as_ref().unwrap().name, "Ada");
    assert_eq!(trip.thinking_level.as_deref(), Some("high"));
    assert_eq!(trip.model.as_ref().unwrap().model.display_name(), "Claude");
    assert_eq!((trip.context_tokens, trip.started_by.as_deref(), trip.created_at), (Some(1234), Some("p1"), 1_700_000_000_000));
    // A row projected before Done says `archived`; a chat with no title has a name to show.
    let old = Session::from_row(&got.sessions[1]);
    assert!(old.done && old.unread);
    assert_eq!(old.display_title(), "New chat");
    assert_eq!(got.coding[0].thread_id, "th1");
}

#[test]
fn a_chat_page_reads_every_part_a_message_can_have() {
    let page = json!({
        "messages": [
            { "id": "1", "role": "user", "parts": [{ "type": "text", "text": "hi" }, { "type": "image" }], "timestamp": 10, "partial": false, "uiState": {} },
            { "id": "2", "role": "assistant", "model": { "provider": "p", "model": "m" },
              "parts": [{ "type": "thinking", "text": "**Plan**" },
                        { "type": "tool-call", "id": "c1", "name": "shell", "arguments": { "command": "ls" } },
                        { "type": "text", "text": "done" },
                        { "type": "future-part", "x": 1 }],
              "timestamp": 11, "stopReason": "toolUse", "directReply": true, "notices": [], "provenance": { "emitter": null, "contributors": [], "complete": true }, "partial": false, "uiState": { "abc": { "version": 1 } } },
            { "id": "3", "role": "tool", "parts": [{ "type": "tool-result", "id": "c1", "name": "shell", "content": [{ "type": "text", "text": "a b" }], "error": false, "details": { "n": 1 } }], "timestamp": 12, "partial": false },
            { "id": "4", "role": "assistant", "parts": [{ "type": "text", "text": "wri" }], "timestamp": 13, "partial": true },
            { "id": "5", "role": "notice", "parts": [{ "type": "text", "text": "summary" }], "timestamp": 14, "compaction": true, "partial": false }
        ],
        "queue": [{ "id": 4, "mode": "followUp", "content": [{ "type": "text", "text": "next" }] }],
        "nextBefore": "1",
        "liveCursor": "chat:1:7"
    });
    let (c, transport) = client(vec![ok(page)]);
    let got = c.chat_page("chat id/1", 100, Some("42")).unwrap();
    assert_eq!(only(&transport).url, "https://pim.example.com/api/snapshot/chat/chat%20id%2F1?limit=100&before=42");
    assert_eq!(got.messages.len(), 5);
    assert!(matches!(&got.messages[0].parts[1], MessagePart::Image { .. }));
    assert!(matches!(&got.messages[1].parts[3], MessagePart::Other), "an unknown part never breaks the page");
    assert_eq!(got.messages[1].text(), "done");
    assert!(got.messages[1].direct_reply && got.messages[3].partial && got.messages[4].compaction);
    assert!(matches!(&got.messages[2].parts[0], MessagePart::ToolResult { error: false, .. }));
    assert_eq!(got.queue[0].text(), "next");
    assert_eq!((got.next_before.as_deref(), got.live_cursor.as_deref()), (Some("1"), Some("chat:1:7")));
}

#[test]
fn a_chat_is_created_with_its_agent_and_a_message_sent_with_its_operation_id() {
    let (c, transport) = client(vec![
        HttpResponse::json(201, &json!({ "id": "new-chat" })),
        HttpResponse::json(202, &json!({ "operationId": "op1", "accepted": true })),
        HttpResponse::json(202, &json!({})),
    ]);
    assert_eq!(c.create_chat(Some("ag1"), None).unwrap().id, "new-chat");
    c.send_message("new-chat", "hello there", "op1", false).unwrap();
    c.send_message("new-chat", "hurry up", "op2", true).unwrap();
    let requests = transport.requests.lock().unwrap().clone();
    assert_eq!((requests[0].method, requests[0].url.as_str()), (Method::Post, "https://pim.example.com/api/sessions"));
    assert_eq!(body(&requests[0]), json!({ "agent": "ag1" }));
    assert_eq!(requests[1].url, "https://pim.example.com/api/sessions/new-chat/messages");
    assert_eq!(body(&requests[1]), json!({ "content": "hello there", "text": "hello there", "operationId": "op1", "commandId": "op1" }));
    assert_eq!(body(&requests[2])["whenBusy"], "steer");
}

#[test]
fn model_thinking_abort_done_and_reopen_use_the_routes_the_web_app_does() {
    let (c, transport) = client((0..6).map(|_| HttpResponse { status: 204, headers: vec![], body: vec![] }).collect());
    c.set_chat_model("c", Some(&ModelRef { provider: "own:gw".into(), id: "claude".into() })).unwrap();
    c.set_chat_model("c", None).unwrap();
    c.set_chat_thinking("c", Some("high")).unwrap();
    c.abort("c").unwrap();
    c.mark_done("c").unwrap();
    c.reopen("c").unwrap();
    let r = transport.requests.lock().unwrap().clone();
    let seen: Vec<(Method, String)> = r.iter().map(|r| (r.method, r.url.replace("https://pim.example.com", ""))).collect();
    assert_eq!(
        seen,
        vec![
            (Method::Put, "/api/sessions/c/model".into()),
            (Method::Put, "/api/sessions/c/model".into()),
            (Method::Put, "/api/sessions/c/thinking".into()),
            (Method::Post, "/api/sessions/c/abort".into()),
            (Method::Post, "/api/sessions/c/done".into()),
            (Method::Post, "/api/sessions/c/reopen".into()),
        ]
    );
    assert_eq!(body(&r[0]), json!({ "provider": "own:gw", "id": "claude" }));
    assert_eq!(body(&r[1]), json!({ "provider": null, "id": null }), "null goes back to the agent's model");
    assert_eq!(body(&r[2]), json!({ "level": "high" }));
    // Abort and reopen are commands the server admits by id, so a retry is placed once.
    assert!(body(&r[3])["commandId"].as_str().is_some_and(|id| id.len() >= 32));
    assert!(body(&r[5])["commandId"].as_str().is_some());
}

#[test]
fn agents_and_the_models_with_their_thinking_levels() {
    let (c, _) = client(vec![
        ok(json!({ "agents": [
            { "id": "ag1", "name": "Ada", "role": "Researcher", "description": "", "instructions": "x", "apps": [], "skills": [], "model": null, "fallbacks": [], "source": null, "published": null, "icon": null, "symbol": "rocket", "color": "teal", "default": true, "createdAt": 1, "updatedAt": 2, "memoryScope": "a", "memoryScopes": [] },
            { "id": "ag2", "name": "Bo", "role": "", "description": "", "model": { "provider": "p", "id": "m" }, "symbol": null, "color": null, "default": false }
        ] })),
        ok(json!({ "model": { "provider": "own:gw", "id": "claude", "name": "Claude", "images": true, "thinkingLevels": ["off", "low", "high"] },
                   "default": {}, "choices": [
                       { "provider": "own:gw", "id": "claude", "name": "Claude", "images": true, "thinkingLevels": ["off", "low", "high"] },
                       { "provider": "own:gw", "id": "small", "name": "Small", "images": false } ],
                   "workersAi": false, "providers": [] })),
    ]);
    let agents = c.agents().unwrap();
    assert_eq!((agents[0].name.as_str(), agents[0].default, agents[0].color.as_deref()), ("Ada", true, Some("teal")));
    assert_eq!(agents[1].model, Some(ModelRef { provider: "p".into(), id: "m".into() }));
    let models = c.models().unwrap();
    assert_eq!(models.choices.len(), 2);
    assert_eq!(models.choices[0].thinking_levels, vec!["off", "low", "high"]);
    assert!(models.choices[1].thinking_levels.is_empty());
}

#[test]
fn a_thinking_level_the_model_lacks_moves_to_the_nearest_it_takes() {
    let levels = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(thinking_level_for(&levels(&["off", "low", "high"]), Some("high")).as_deref(), Some("high"));
    assert_eq!(thinking_level_for(&levels(&["off", "low", "high"]), None).as_deref(), Some("low"));
    // No "low" or default: the first at or above it.
    assert_eq!(thinking_level_for(&levels(&["off", "medium", "max"]), Some("xhigh")).as_deref(), Some("medium"));
    // Nothing at or above the default: the one just below.
    assert_eq!(thinking_level_for(&levels(&["off", "minimal"]), None).as_deref(), Some("minimal"));
    assert_eq!(thinking_level_for(&[], Some("high")), None);
}

#[test]
fn files_are_listed_read_with_their_hash_and_written_conditionally() {
    let hash = "a".repeat(64);
    let (c, transport) = client(vec![
        ok(json!({ "path": "/workspace", "entries": [
            { "name": "notes.md", "path": "/workspace/notes.md", "type": "file", "size": 12, "updatedAt": "2026-01-01T00:00:00Z" },
            { "name": "docs", "path": "/workspace/docs", "type": "directory", "size": 0, "updatedAt": "2026-01-01T00:00:00Z" } ] })),
        HttpResponse { status: 200, headers: vec![("ETag".into(), format!("W/\"{hash}\""))], body: b"# Notes\n".to_vec() },
        HttpResponse { status: 200, headers: vec![("etag".into(), "\"not-a-hash\"".into())], body: b"x".to_vec() },
        ok(json!({ "path": "/workspace/notes.md", "sha256": "b".repeat(64), "size": 9, "mtime": 5 })),
    ]);
    let listing = c.list_files("/workspace").unwrap();
    assert_eq!(listing.entries[0].kind, FileKind::File);
    assert_eq!(listing.entries[1].kind, FileKind::Directory);
    let read = c.read_file("/workspace/notes.md").unwrap();
    assert_eq!((read.text().as_str(), read.sha256.as_deref()), ("# Notes\n", Some(hash.as_str())));
    assert_eq!(c.read_file("/workspace/x").unwrap().sha256, None, "only a real hash is kept for If-Match");
    let written = c.write_file("/workspace/notes.md", "# Notes\nmore", Some(&hash), false).unwrap();
    assert_eq!(written.size, 9);
    let requests = transport.requests.lock().unwrap().clone();
    assert_eq!(requests[0].url, "https://pim.example.com/api/files?path=%2Fworkspace");
    assert_eq!(requests[3].method, Method::Put);
    assert_eq!(requests[3].header("if-match"), Some(format!("\"{hash}\"").as_str()));
    assert_eq!(requests[3].body.as_deref(), Some("# Notes\nmore".as_bytes()));
}

#[test]
fn a_write_to_a_file_that_changed_is_a_conflict_and_other_409s_are_not() {
    let conflict = HttpResponse::json(409, &json!({ "error": "conflict", "code": "hash_mismatch", "currentHash": "c".repeat(64) }));
    // What Pim v2 answers, as seen from a running server.
    let precondition = HttpResponse::json(412, &json!({ "error": "precondition_failed", "message": "The file changed since it was read" }));
    let busy = HttpResponse::json(409, &json!({ "error": "busy", "message": "The agent is at work in this chat" }));
    let (c, _) = client(vec![conflict, precondition, busy]);
    assert_eq!(c.write_file("/workspace/a.md", "x", Some("old"), false).unwrap_err(), Error::Conflict { current_hash: Some("c".repeat(64)) });
    assert_eq!(c.write_file("/workspace/a.md", "x", Some("old"), false).unwrap_err(), Error::Conflict { current_hash: None });
    assert_eq!(
        c.write_file("/workspace/a.md", "x", None, false).unwrap_err(),
        Error::Status { status: 409, message: "The agent is at work in this chat".into() }
    );
}

#[test]
fn outposts_list_pair_rename_and_revoke() {
    let (c, transport) = client(vec![
        ok(
            json!({ "outposts": [{ "id": "op1", "name": "Mac mini", "protocol": 2, "machine": "mini.local", "lastSeenAt": 1700, "createdAt": 1600, "online": true, "incarnation": "i1", "info": { "os": "darwin" } },
                                { "id": "op2", "name": "Old", "protocol": 1, "machine": null, "lastSeenAt": null, "createdAt": null, "online": false, "incarnation": null, "info": null }] }),
        ),
        HttpResponse::json(201, &json!({ "id": "op3", "name": "Laptop", "token": "pimc_secret" })),
        ok(json!({ "id": "op3", "name": "Work laptop" })),
        ok(json!({ "ok": true })),
    ]);
    let list = c.outposts().unwrap();
    assert!(list[0].online && !list[1].online);
    assert_eq!(list[0].machine.as_deref(), Some("mini.local"));
    let paired = c.pair_outpost("Laptop").unwrap();
    assert_eq!(paired.token, "pimc_secret");
    assert!(!format!("{paired:?}").contains("pimc_secret"), "a pairing token never reaches a log");
    c.rename_outpost("op3", "Work laptop").unwrap();
    c.revoke_outpost("op3").unwrap();
    let r = transport.requests.lock().unwrap().clone();
    assert_eq!((r[1].method, body(&r[1])), (Method::Post, json!({ "name": "Laptop" })));
    assert_eq!((r[2].method, r[2].url.as_str()), (Method::Patch, "https://pim.example.com/api/outposts/op3"));
    assert_eq!((r[3].method, r[3].url.as_str()), (Method::Delete, "https://pim.example.com/api/outposts/op3"));
}

#[test]
fn coding_threads_list_with_their_repo_names() {
    let thread = json!({ "id": "th1", "url": "/coding/th1", "repo": "https://github.com/ajac-zero/pim.git", "ref": "main", "branch": "pim/fix", "task": "Fix the login", "state": "running",
                         "stateReason": null, "queue": null, "createdBy": { "type": "person" }, "parent": null, "chat": null, "harness": "amp", "spentUsd": 0.42, "budgetUsd": 5, "createdAt": 1, "updatedAt": 2,
                         "threadId": "th1", "status": "running", "unread": true, "lastTurnEndedAt": null, "lastSeenAt": null });
    let (c, transport) = client(vec![ok(json!({ "threads": [thread] })), ok(json!({ "threads": [] }))]);
    let threads = c.coding_threads(false).unwrap();
    assert_eq!((threads[0].repo_name().as_str(), threads[0].state.as_str(), threads[0].unread), ("pim", "running", true));
    assert_eq!(threads[0].spent_usd, Some(0.42));
    c.coding_threads(true).unwrap();
    assert!(transport.requests.lock().unwrap()[1].url.ends_with("/api/coding/threads?archived=1"));
}

#[test]
fn statuses_become_the_errors_the_app_acts_on() {
    for status in [401u16, 403, 410] {
        let (c, _) = client(vec![HttpResponse::json(status, &json!({ "error": "unauthorized" }))]);
        assert_eq!(c.agents().unwrap_err(), Error::Unauthorized { status }, "{status}");
    }
    // The v2 server sends a code in `error` and the words in `message`; the older Worker only `error`.
    let (c, _) = client(vec![
        HttpResponse::json(400, &json!({ "error": "bad_request", "message": "A message needs content" })),
        HttpResponse::json(500, &json!({ "error": "Something went wrong" })),
        HttpResponse { status: 502, headers: vec![], body: b"<html>".to_vec() },
    ]);
    assert_eq!(c.send_message("c", "", "o", false).unwrap_err(), Error::Status { status: 400, message: "A message needs content".into() });
    assert_eq!(c.agents().unwrap_err(), Error::Status { status: 500, message: "Something went wrong".into() });
    assert_eq!(c.agents().unwrap_err(), Error::Status { status: 502, message: "Pim answered 502".into() });
}

#[test]
fn an_answer_that_is_not_json_is_a_decode_error_naming_the_route() {
    let (c, _) = client(vec![HttpResponse { status: 200, headers: vec![], body: b"<html>login</html>".to_vec() }]);
    let Err(Error::Decode(message)) = c.agents() else { panic!() };
    assert!(message.starts_with("/api/agents:"), "{message}");
}
