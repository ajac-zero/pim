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

// ---- the pages beyond chats ----

#[test]
fn approvals_are_listed_by_status_and_decided_with_the_verb_in_the_path() {
    let (c, t) = client(vec![ok(json!({ "approvals": [
        { "id": "a1", "session": "c1", "action": "http_request", "tool": "http_request", "summary": "http_request — url: https://x.test", "status": "pending", "createdAt": 5 },
        { "id": "a2", "session": null, "action": "note", "summary": "note", "status": "denied", "createdAt": 4 }
    ] }))]);
    let list = c.approvals(Some("pending")).unwrap();
    assert_eq!(only(&t).url, "https://pim.example.com/api/approvals?status=pending");
    assert_eq!((list.len(), list[0].is_pending(), list[1].is_pending(), list[1].session.clone()), (2, true, false, None));

    let decided = json!({ "id": "a1", "status": "approved", "action": "http_request", "summary": "x" });
    let (c, t) = client(vec![ok(decided.clone()), ok(decided)]);
    assert!(!c.decide_approval("a1", true, false, None).unwrap().is_pending());
    c.decide_approval("a/1", false, true, Some("Allow once")).unwrap();
    let requests = t.requests.lock().unwrap();
    assert_eq!((requests[0].method, requests[0].url.as_str()), (Method::Post, "https://pim.example.com/api/approvals/a1/approve"));
    assert_eq!(body(&requests[0]), json!({}), "a plain decision remembers nothing");
    assert_eq!(requests[1].url, "https://pim.example.com/api/approvals/a%2F1/deny");
    assert_eq!(body(&requests[1]), json!({ "always": true, "choice": "Allow once" }));
}

#[test]
fn notifications_are_listed_and_marked_read() {
    let (c, t) = client(vec![
        ok(json!({ "notifications": [
        { "id": "n1", "kind": "mention", "session": "c1", "title": "Ada", "body": "Look", "createdAt": 9, "readAt": null },
        { "id": "n2", "kind": "general", "session": null, "title": "Hi", "body": "", "createdAt": 8, "readAt": 10 }
    ] })),
        HttpResponse { status: 204, headers: vec![], body: vec![] },
    ]);
    let list = c.notifications().unwrap();
    assert_eq!((list[0].unread(), list[1].unread()), (true, false));
    c.mark_notification_read("n1").unwrap();
    let requests = t.requests.lock().unwrap();
    assert_eq!((requests[1].method, requests[1].url.as_str()), (Method::Post, "https://pim.example.com/api/notifications/n1/read"));
}

#[test]
fn triggers_change_only_the_revision_the_person_saw() {
    let page = json!({ "triggers": [{ "id": "t1", "revision": 7, "lifecycle": "enabled", "label": "Morning", "source": { "kind": "time", "schedule": "cron", "expression": "0 9 * * *" },
        "schedule": { "nextFiringAt": 1_800_000_000_000i64, "nextCheckAt": null } }], "nextCursor": null });
    let none = || HttpResponse { status: 204, headers: vec![], body: vec![] };
    let (c, t) = client(vec![
        ok(page),
        none(),
        none(),
        none(),
        ok(json!({ "runs": [{ "id": "r1", "state": "completed", "dueAt": 5, "chatId": "c9" }], "nextCursor": null })),
    ]);
    let triggers = c.triggers(None).unwrap().triggers;
    assert_eq!((triggers[0].revision, triggers[0].next_run_at()), (7, Some(1_800_000_000_000)));
    c.pause_trigger("t1", 7).unwrap();
    c.resume_trigger("t1", 8).unwrap();
    c.delete_trigger("t1", 9).unwrap();
    let runs = c.trigger_runs("t1").unwrap();
    assert_eq!(runs[0].chat_id.as_deref(), Some("c9"));
    let requests = t.requests.lock().unwrap();
    assert_eq!(requests[0].url, "https://pim.example.com/api/triggers?limit=50");
    let sent: Vec<(Method, &str, Option<&str>)> = requests[1..4].iter().map(|r| (r.method, r.url.rsplit('/').next().unwrap(), r.header("if-match"))).collect();
    assert_eq!(sent, vec![(Method::Post, "pause", Some("\"7\"")), (Method::Post, "resume", Some("\"8\"")), (Method::Delete, "t1", Some("\"9\""))]);
}

#[test]
fn a_memory_search_is_sent_as_the_text_typed_not_as_a_pattern() {
    let (c, t) = client(vec![ok(json!({ "entries": [{ "id": 4, "date": "2026-12-01", "text": "Tea (black)", "scope": "private" }] }))]);
    let entries = c.memory_log(Some("private"), Some(" a.b(c) ")).unwrap();
    assert_eq!(only(&t).url, "https://pim.example.com/api/memory/log?limit=100&scope=private&q=a%5C.b%5C%28c%5C%29");
    assert_eq!(entries[0].id_text(), "4");
}

#[test]
fn queued_messages_retry_and_tags_use_the_web_apps_routes() {
    let none = || HttpResponse { status: 204, headers: vec![], body: vec![] };
    let (c, t) = client(vec![none(), none(), none(), none()]);
    c.retry("c1").unwrap();
    c.steer_queued("c1", 4).unwrap();
    c.cancel_queued("c1", 4).unwrap();
    c.set_tags("c1", &["work".to_string(), "ideas".to_string()]).unwrap();
    let requests = t.requests.lock().unwrap();
    let seen: Vec<(Method, String)> = requests.iter().map(|r| (r.method, r.url.replace("https://pim.example.com", ""))).collect();
    assert_eq!(
        seen,
        vec![
            (Method::Post, "/api/sessions/c1/retry".to_string()),
            (Method::Post, "/api/sessions/c1/queue/4/steer".to_string()),
            (Method::Delete, "/api/sessions/c1/queue/4".to_string()),
            (Method::Put, "/api/sessions/c1/tags".to_string()),
        ]
    );
    assert_eq!(body(&requests[3]), json!({ "tags": ["work", "ideas"] }));
}

#[test]
fn agents_are_made_edited_and_given_a_model() {
    let agent = json!({ "id": "ag9", "name": "Eve", "role": "Editor", "instructions": "Be brief" });
    let none = HttpResponse { status: 204, headers: vec![], body: vec![] };
    let (c, t) = client(vec![HttpResponse::json(201, &agent), ok(agent.clone()), none]);
    assert_eq!(c.create_agent("Eve", "", "", "Be brief").unwrap().instructions, "Be brief");
    c.update_agent("ag9", "Eve", "Editor", "Be brief").unwrap();
    c.set_agent_model("ag9", Some(&ModelRef { provider: "own:gw".into(), id: "small".into() })).unwrap();
    let requests = t.requests.lock().unwrap();
    assert_eq!(body(&requests[0]), json!({ "name": "Eve", "description": "", "instructions": "Be brief", "apps": [] }), "no role is sent when none was given");
    assert_eq!(body(&requests[1]), json!({ "name": "Eve", "instructions": "Be brief", "role": "Editor" }));
    assert_eq!((requests[2].method, requests[2].url.as_str()), (Method::Put, "https://pim.example.com/api/agents/ag9/model"));
    assert_eq!(body(&requests[2]), json!({ "provider": "own:gw", "id": "small" }));
}

#[test]
fn coding_threads_are_read_steered_stopped_and_started() {
    let detail = json!({ "id": "t1", "task": "Fix it", "state": "running", "repo": { "url": "https://github.com/a/b.git", "ref": "main", "branch": "pim/fix" }, "harness": "amp",
        "pullRequest": { "url": "https://github.com/a/b/pull/3", "number": 3 }, "checkpoint": { "sha": "abc", "message": "wip" }, "spentUsd": 0.5, "unread": true });
    let diff = "diff --git a/x.rs b/x.rs\n@@ -1 +1 @@\n-a\n+b\n";
    let none = || HttpResponse { status: 204, headers: vec![], body: vec![] };
    let (c, t) = client(vec![
        ok(detail),
        ok(json!({ "messages": [{ "id": "1", "role": "assistant", "parts": [{ "type": "text", "text": "hi" }], "timestamp": 1 }] })),
        ok(json!({ "diff": diff, "truncated": false })),
        ok(json!({ "runs": [{ "command": "cargo test", "exitCode": 0, "timedOut": false }, { "command": "cargo clippy", "exitCode": 1 }] })),
        none(),
        none(),
        HttpResponse::json(201, &json!({ "id": "t2" })),
    ]);
    let thread = c.coding_thread("t1").unwrap();
    assert_eq!(
        (thread.is_active(), thread.repo_name(), thread.pull_request.as_ref().map(|p| p.number), thread.repo.branch.as_str()),
        (true, "b".to_string(), Some(3), "pim/fix")
    );
    assert_eq!(c.coding_transcript("t1").unwrap()[0].text(), "hi");
    assert_eq!(c.coding_diff("t1").unwrap().files()[0].path, "x.rs");
    let checks = c.coding_checks("t1").unwrap();
    assert_eq!((checks[0].passed(), checks[1].passed()), (true, false));
    c.steer_coding("t1", "use tabs", true).unwrap();
    c.abort_coding("t1").unwrap();
    let form =
        StartCoding { repo: "https://github.com/a/b".into(), task: "Fix".into(), harness: "pi".into(), provider: "own:gw".into(), model: "small".into(), outpost: None };
    assert_eq!(c.start_coding(&form).unwrap().id, "t2");
    let requests = t.requests.lock().unwrap();
    assert_eq!(body(&requests[4])["text"], "use tabs");
    assert_eq!(body(&requests[4])["interrupt"], true);
    assert_eq!(requests[5].url, "https://pim.example.com/api/coding/threads/t1/abort");
    let started = body(&requests[6]);
    assert_eq!(
        (started["profile"].clone(), started.get("harness")),
        (json!({ "providerId": "own:gw", "model": "small" }), None),
        "a Pi thread names no harness"
    );
}

#[test]
fn a_coding_form_that_cannot_be_sent_is_never_sent() {
    let (c, t) = client(vec![]);
    let form = StartCoding { repo: "nope".into(), task: "x".into(), harness: "pi".into(), provider: String::new(), model: String::new(), outpost: None };
    assert!(matches!(c.start_coding(&form), Err(Error::Config(_))));
    assert!(t.requests.lock().unwrap().is_empty());
}

#[test]
fn files_are_deleted_made_into_folders_and_searched_nearest_first() {
    let listing = |entries: Value| ok(json!({ "path": "x", "entries": entries }));
    let none = HttpResponse { status: 204, headers: vec![], body: vec![] };
    let (c, t) = client(vec![none, ok(json!({ "path": "/workspace/new/.keep", "sha256": "a".repeat(64), "size": 0 }))]);
    c.delete_file("/workspace/old dir").unwrap();
    c.create_folder("/workspace/new/").unwrap();
    {
        let requests = t.requests.lock().unwrap();
        assert_eq!((requests[0].method, requests[0].url.as_str()), (Method::Delete, "https://pim.example.com/api/files?path=%2Fworkspace%2Fold%20dir"));
        assert_eq!(requests[1].url, "https://pim.example.com/api/files/content?path=%2Fworkspace%2Fnew%2F.keep");
        assert_eq!(requests[1].header("if-none-match"), Some("*"), "making a folder never overwrites a file");
    }
    let (c, t) = client(vec![
        listing(json!([
            { "name": "Budget.csv", "path": "/workspace/Budget.csv", "type": "file", "size": 1, "updatedAt": "" },
            { "name": "docs", "path": "/workspace/docs", "type": "directory", "size": 0, "updatedAt": "" },
            { "name": ".keep", "path": "/workspace/.keep", "type": "file", "size": 0, "updatedAt": "" }
        ])),
        listing(json!([{ "name": "budget-2026.md", "path": "/workspace/docs/budget-2026.md", "type": "file", "size": 1, "updatedAt": "" }])),
    ]);
    let found: Vec<String> = c.search_files("/workspace", "BUDGET").unwrap().into_iter().map(|e| e.path).collect();
    assert_eq!(found, vec!["/workspace/Budget.csv", "/workspace/docs/budget-2026.md"]);
    assert_eq!(t.requests.lock().unwrap().len(), 2, "one listing a folder");
}

#[test]
fn file_names_are_checked_before_they_are_made() {
    use pim_client::api::valid_file_name;
    assert!(valid_file_name("notes.md") && valid_file_name(" a b "));
    for bad in ["", "  ", ".", "..", "a/b", ".keep", "x\ny"] {
        assert!(!valid_file_name(bad), "{bad:?}");
    }
}

#[test]
fn the_vault_routes_match_the_server() {
    let status = |harness: &str, connected: bool| json!({ "harness": harness, "connected": connected, "updatedAt": null, "byteLength": null });
    let sign_in = json!({ "harness": "codex", "state": "waiting_code", "url": "https://auth.example/device", "userCode": "AB-12", "error": null });
    let (c, t) = client(vec![
        ok(json!({ "harnesses": [status("codex", false)], "supported": ["codex"] })),
        ok(json!({ "harness": "codex", "quota": null })),
        ok(sign_in.clone()),
        ok(sign_in.clone()),
        ok(sign_in.clone()),
        ok(sign_in),
        ok(status("amp", true)),
        ok(status("amp", false)),
    ]);
    c.coding_vault().unwrap();
    assert_eq!(c.refresh_coding_quota("codex").unwrap().quota, None);
    assert_eq!(c.start_harness_login("codex").unwrap().user_code.as_deref(), Some("AB-12"));
    c.harness_login("codex").unwrap();
    c.send_harness_login_code("codex", "xyz").unwrap();
    c.cancel_harness_login("codex").unwrap();
    assert!(c.save_harness_api_key("amp", "sgamp_0123456789abcdef").unwrap().connected);
    assert!(!c.disconnect_harness("amp").unwrap().connected);
    let requests = t.requests.lock().unwrap();
    let seen: Vec<(Method, &str)> = requests.iter().map(|r| (r.method, r.url.trim_start_matches("https://pim.example.com"))).collect();
    assert_eq!(
        seen,
        vec![
            (Method::Get, "/api/coding/vault"),
            (Method::Post, "/api/coding/vault/codex/quota/refresh"),
            (Method::Post, "/api/coding/vault/codex/login"),
            (Method::Get, "/api/coding/vault/codex/login"),
            (Method::Post, "/api/coding/vault/codex/login/code"),
            (Method::Delete, "/api/coding/vault/codex/login"),
            (Method::Put, "/api/coding/vault/amp/api-key"),
            (Method::Delete, "/api/coding/vault/amp"),
        ]
    );
    assert_eq!(body(&requests[4]), json!({ "code": "xyz" }));
    assert_eq!(body(&requests[6]), json!({ "apiKey": "sgamp_0123456789abcdef" }));
}

#[test]
fn threads_are_archived_cancelled_and_started_on_an_outpost() {
    let done = || ok(json!({ "ok": true }));
    let (c, t) = client(vec![done(), done(), done(), ok(json!({ "poolId": "outpost-op1", "computerId": "op1", "name": "Mac" })), ok(json!({ "id": "t9" }))]);
    c.archive_coding("t1", false).unwrap();
    c.archive_coding("t1", true).unwrap();
    c.cancel_coding("t1").unwrap();
    let form = StartCoding { repo: "https://github.com/a/b".into(), task: "Fix".into(), harness: "codex".into(), provider: String::new(), model: "default".into(), outpost: Some("op1".into()) };
    assert_eq!(c.start_coding(&form).unwrap().id, "t9");
    let requests = t.requests.lock().unwrap();
    assert_eq!(requests[0].url, "https://pim.example.com/api/coding/threads/t1/archive");
    assert_eq!((body(&requests[0]), body(&requests[1])), (json!({}), json!({ "discardUnsaved": true })));
    assert_eq!(requests[2].url, "https://pim.example.com/api/coding/threads/t1/cancel");
    assert_eq!((requests[3].url.as_str(), body(&requests[3])), ("https://pim.example.com/api/coding/destinations", json!({ "computerId": "op1" })));
    assert_eq!(body(&requests[4])["pool"], "outpost-op1");
}

#[test]
fn a_thread_reads_its_quota_and_the_last_turns_share_of_it() {
    let (c, _) = client(vec![ok(json!({
        "id": "t1", "state": "idle", "harness": "codex", "workspaceProvider": "outpost:x", "workspacePresent": true,
        "quota": { "harness": "codex", "capturedAt": "2026-01-01T00:00:00Z", "buckets": [{ "id": "5h", "label": "5h", "usedPercent": 10, "remainingPercent": 90 }] },
        "lastQuotaDelta": { "harness": "codex", "capturedAt": "2026-01-01T00:00:00Z", "sharedOverlap": true, "buckets": [{ "id": "5h", "usedPercent": 3, "reset": true }] }
    }))]);
    let thread = c.coding_thread("t1").unwrap();
    assert_eq!(thread.quota.as_ref().unwrap().buckets[0].remaining_percent, 90.0);
    let delta = thread.last_quota_delta.as_ref().unwrap();
    assert!(delta.shared_overlap && delta.buckets[0].reset);
    assert!(thread.workspace_retained());
}

#[test]
fn models_that_share_a_name_are_told_apart_by_who_serves_them() {
    let sol = |provider: &str| json!({ "provider": provider, "id": "gpt-6.1-sol", "name": "GPT-6.1 Sol" });
    let body = |connected: bool| {
        ok(json!({ "model": sol("openai"), "choices": [sol("openai"), sol("own:ai-gateway"), sol("shared:u2"), sol("u2"), sol("gateway"),
                       { "provider": "anthropic", "id": "claude", "name": "Claude" }],
                   "chatgpt": { "connected": connected, "email": null, "error": null },
                   "providers": [
                       { "provider": "own:ai-gateway", "id": "ai-gateway", "name": "AI Gateway", "shared": false, "models": [] },
                       { "provider": "shared:u2", "id": "u2", "name": "AI Gateway", "shared": true, "models": [] } ] }))
    };
    let (c, _) = client(vec![body(true), body(false)]);
    let models = c.models().unwrap();
    let providers = models.model_providers();
    let labels: Vec<String> = models.choices.iter().map(|m| providers.label(m)).collect();
    assert_eq!(
        labels,
        [
            "GPT-6.1 Sol · ChatGPT",
            "GPT-6.1 Sol · AI Gateway",
            "GPT-6.1 Sol · AI Gateway (shared)",
            "GPT-6.1 Sol · AI Gateway (shared)",
            "GPT-6.1 Sol · Gateway",
            "Claude · Anthropic",
        ]
    );
    // The name alone is enough only where one provider has it.
    assert_eq!(providers.title(&models.choices[0], &models.choices), "GPT-6.1 Sol · ChatGPT");
    assert_eq!(providers.title(&models.choices[5], &models.choices), "Claude");

    // Without the subscription, `openai` is not ChatGPT.
    assert_eq!(c.models().unwrap().model_providers().name("openai"), "OpenAI");
}
