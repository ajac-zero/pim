//! End-to-end tests against a real sandboxd server over WebSocket: stateless execution,
//! host-tool roundtrips, persistent REPL turns, snapshot save/restore, replay memoization,
//! limit enforcement, and auth.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value as Json};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

use sandboxd::config::ServerConfig;
use sandboxd::server::AppState;

type ToolHandler = Arc<dyn Fn(&str, &Json) -> Result<Json, String> + Send + Sync>;

struct TestClient {
    ws: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    next_id: usize,
    tool_calls: Arc<AtomicUsize>,
    handler: ToolHandler,
    /// `(issued, settled)` from every idle frame, in arrival order.
    idles: Vec<(u64, u64)>,
    /// When true, tool replies are withheld until the first idle frame arrives.
    hold_replies_until_idle: bool,
}

impl TestClient {
    async fn connect(url: &str, secret: Option<&str>, handler: ToolHandler) -> Self {
        let mut request = url.into_client_request().expect("valid ws url");
        if let Some(secret) = secret {
            request.headers_mut().insert(
                "x-pim-sandboxd-secret",
                HeaderValue::from_str(secret).unwrap(),
            );
        }
        let (ws, _) = tokio_tungstenite::connect_async(request)
            .await
            .expect("ws connect");
        Self {
            ws,
            next_id: 0,
            tool_calls: Arc::new(AtomicUsize::new(0)),
            handler,
            idles: Vec::new(),
            hold_replies_until_idle: false,
        }
    }

    async fn request(&mut self, op: &str, payload: Json) -> Json {
        self.next_id += 1;
        let id = format!("req-{}", self.next_id);
        let mut frame = json!({ "type": "request", "id": id, "op": op });
        frame
            .as_object_mut()
            .unwrap()
            .extend(payload.as_object().cloned().unwrap_or_default());
        self.ws
            .send(tokio_tungstenite::tungstenite::Message::Text(
                frame.to_string().into(),
            ))
            .await
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        let mut held_replies: Vec<String> = Vec::new();
        loop {
            let frame = tokio::time::timeout_at(deadline, self.ws.next())
                .await
                .expect("timed out waiting for response")
                .expect("ws stream ended")
                .expect("ws read error");
            let text = match frame {
                tokio_tungstenite::tungstenite::Message::Text(t) => t.to_string(),
                _ => continue,
            };
            let msg: Json = serde_json::from_str(&text).unwrap();
            match msg.get("type").and_then(|t| t.as_str()) {
                Some("tool_call") => {
                    self.tool_calls.fetch_add(1, Ordering::SeqCst);
                    let name = msg["name"].as_str().unwrap_or_default().to_string();
                    let request_id = msg["requestId"].as_str().unwrap_or_default().to_string();
                    let tool_call_id = msg["toolCallId"].as_str().unwrap_or_default().to_string();
                    let reply = match (self.handler)(&name, &msg["args"]) {
                        Ok(value) => json!({
                            "type": "tool_result", "requestId": request_id,
                            "toolCallId": tool_call_id, "value": value,
                        }),
                        Err(message) => json!({
                            "type": "tool_error", "requestId": request_id,
                            "toolCallId": tool_call_id, "message": message,
                        }),
                    };
                    if self.hold_replies_until_idle {
                        held_replies.push(reply.to_string());
                    } else {
                        self.ws
                            .send(tokio_tungstenite::tungstenite::Message::Text(
                                reply.to_string().into(),
                            ))
                            .await
                            .unwrap();
                    }
                }
                Some("idle") => {
                    let issued = msg["issued"].as_u64().unwrap_or(0);
                    let settled = msg["settled"].as_u64().unwrap_or(0);
                    self.idles.push((issued, settled));
                    for held in held_replies.drain(..) {
                        self.ws
                            .send(tokio_tungstenite::tungstenite::Message::Text(held.into()))
                            .await
                            .unwrap();
                    }
                }
                Some("response") if msg["id"].as_str() == Some(id.as_str()) => return msg,
                _ => {}
            }
        }
    }
}

async fn start_server(secret: Option<&str>) -> String {
    let cfg = ServerConfig {
        secret: secret.map(|s| s.to_string()),
        ..Default::default()
    };
    let state = AppState::new(cfg);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, state.router()).await.unwrap();
    });
    format!("ws://{addr}/v1/ws")
}

fn default_handler() -> ToolHandler {
    Arc::new(|name: &str, args: &Json| match name {
        "add" => {
            let a = args["a"].as_f64().unwrap_or(0.0);
            let b = args["b"].as_f64().unwrap_or(0.0);
            Ok(json!(a + b))
        }
        "fail" => Err("tool exploded".into()),
        other => Err(format!("unknown tool {other}")),
    })
}

async fn connect() -> TestClient {
    let url = start_server(None).await;
    TestClient::connect(&url, None, default_handler()).await
}

fn result_of(response: &Json) -> &Json {
    assert_eq!(response["ok"], true, "response should succeed: {response}");
    &response["result"]
}

#[tokio::test]
async fn stateless_execute_returns_value_and_logs() {
    let mut client = connect().await;
    let response = client
        .request(
            "execute",
            json!({ "code": "console.log('hi'); return [1, 2, 3].map((x) => x + 1);" }),
        )
        .await;
    let result = result_of(&response);
    assert_eq!(result["ok"], true);
    assert_eq!(result["value"], json!([2, 3, 4]));
    assert_eq!(result["logs"], json!(["hi"]));
    assert!(result["stats"]["durationMs"].is_number());
}

#[tokio::test]
async fn stateless_tool_roundtrip_and_error_propagation() {
    let mut client = connect().await;
    let tools = json!([{ "name": "add" }, { "name": "fail" }]);
    let response = client
        .request(
            "execute",
            json!({ "code": "return await tools.add({ a: 2, b: 3 });", "tools": tools }),
        )
        .await;
    assert_eq!(result_of(&response)["value"], json!(5));
    assert_eq!(client.tool_calls.load(Ordering::SeqCst), 1);

    // A tool error the script catches becomes a catchable Error with the host's message.
    let response = client
        .request(
            "execute",
            json!({
                "code": "try { await tools.fail({}); return 'no-throw'; } catch (e) { return 'caught: ' + e.message; }",
                "tools": tools,
            }),
        )
        .await;
    assert_eq!(
        result_of(&response)["value"],
        json!("caught: tool exploded")
    );

    // Uncaught, the run fails with the host error.
    let response = client
        .request(
            "execute",
            json!({ "code": "return await tools.fail({});", "tools": tools }),
        )
        .await;
    let result = result_of(&response);
    assert_eq!(result["ok"], false);
    assert!(
        result["error"]["message"]
            .as_str()
            .unwrap()
            .contains("tool exploded"),
        "{result}"
    );
}

#[tokio::test]
async fn idle_frames_report_vm_stalls_before_any_reply() {
    let mut client = connect().await;
    client.hold_replies_until_idle = true;
    let tools = json!([{ "name": "add" }]);
    // With replies withheld until the first idle, a parallel script can only finish if the VM
    // reports its stall (settled=0) before any reply is sent.
    let response = client
        .request(
            "execute",
            json!({
                "code": "const [a, b] = await Promise.all([tools.add({ a: 1, b: 1 }), tools.add({ a: 2, b: 2 })]); return a + b;",
                "tools": tools,
            }),
        )
        .await;
    assert_eq!(result_of(&response)["value"], json!(6));
    assert!(!client.idles.is_empty(), "expected idle frames");
    assert_eq!(
        client.idles[0].1, 0,
        "first idle is before any reply is consumed"
    );
    assert!(
        client.idles[0].0 >= 1,
        "first idle reports at least the first call"
    );
    assert!(
        client.idles.iter().any(|(issued, _)| *issued == 2),
        "some idle reports both parallel calls: {:?}",
        client.idles
    );
    assert!(
        client.idles.iter().all(|(issued, _)| *issued <= 2),
        "idle never over-reports issued calls: {:?}",
        client.idles
    );
}

#[tokio::test]
async fn stateless_typescript_and_prelude() {
    let mut client = connect().await;
    let response = client
        .request(
            "execute",
            json!({ "code": "const n: number = 3; return n * 2;", "typescript": true }),
        )
        .await;
    assert_eq!(result_of(&response)["value"], json!(6));

    let response = client
        .request(
            "execute",
            json!({
                "code": "text('hello'); const v = load('k'); store('k', 41); return v;",
                "prelude": true,
                "store": { "k": 7 },
            }),
        )
        .await;
    let result = result_of(&response);
    assert_eq!(result["value"], json!(7));
    assert_eq!(result["output"][0]["kind"], "text");
    assert_eq!(result["output"][0]["text"], "hello");
    assert_eq!(result["storeWrites"]["set"]["k"], json!(41));
}

#[tokio::test]
async fn repl_turns_keep_bindings_alive() {
    let mut client = connect().await;
    let created = client.request("session_create", json!({})).await;
    let session_id = result_of(&created)["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    macro_rules! eval {
        ($code:expr) => {
            client
                .request(
                    "session_eval",
                    json!({ "sessionId": session_id, "code": $code }),
                )
                .await
        };
    }

    let r = eval!("let x = 41;");
    assert_eq!(result_of(&r)["ok"], true, "{r}");
    let r = eval!("x + 1");
    assert_eq!(result_of(&r)["value"], json!(42), "{r}");
    let r = eval!("function inc() { return ++x; } inc();");
    assert_eq!(result_of(&r)["value"], json!(42), "{r}");
    let r = eval!("inc()");
    assert_eq!(result_of(&r)["value"], json!(43), "{r}");
    let r = eval!("x");
    assert_eq!(result_of(&r)["value"], json!(43), "{r}");
    // Redeclaring a name in a later turn reassigns the shared cell.
    let r = eval!("let x = 7; x");
    assert_eq!(result_of(&r)["value"], json!(7), "{r}");
    let r = eval!("x + 1");
    assert_eq!(result_of(&r)["value"], json!(8), "{r}");

    let info = client
        .request("session_info", json!({ "sessionId": session_id }))
        .await;
    let info = result_of(&info);
    assert_eq!(info["live"], true);
    assert_eq!(info["turns"], 7);
    assert!(info["heapBytes"].as_u64().unwrap_or(0) > 0, "{info}");
}

#[tokio::test]
async fn repl_tool_calls_are_memoized_across_replay() {
    let mut client = connect().await;
    let created = client
        .request("session_create", json!({ "tools": [{ "name": "add" }] }))
        .await;
    let session_id = result_of(&created)["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    let r = client
        .request(
            "session_eval",
            json!({
                "sessionId": session_id,
                "code": "const total = await tools.add({ a: 20, b: 22 }); total",
            }),
        )
        .await;
    assert_eq!(result_of(&r)["value"], json!(42), "{r}");
    assert_eq!(client.tool_calls.load(Ordering::SeqCst), 1);

    // The next turn replays the first internally; the host must not be called again.
    let r = client
        .request(
            "session_eval",
            json!({ "sessionId": session_id, "code": "total + 1" }),
        )
        .await;
    assert_eq!(result_of(&r)["value"], json!(43), "{r}");
    assert_eq!(
        client.tool_calls.load(Ordering::SeqCst),
        1,
        "replay must answer from the memo, not the host"
    );
}

#[tokio::test]
async fn session_save_drop_restore_roundtrip() {
    let mut client = connect().await;
    let created = client.request("session_create", json!({})).await;
    let session_id = result_of(&created)["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    for code in ["let items = [1, 2, 3];", "items.push(4);"] {
        let r = client
            .request(
                "session_eval",
                json!({ "sessionId": session_id, "code": code }),
            )
            .await;
        assert_eq!(result_of(&r)["ok"], true, "{r}");
    }
    let saved = client
        .request("session_save", json!({ "sessionId": session_id }))
        .await;
    let saved = result_of(&saved).clone();
    assert!(saved["snapshotBase64"].as_str().unwrap().len() > 100);
    assert!(saved["buildHash"].as_str().unwrap().contains('+'));

    let closed = client
        .request("session_close", json!({ "sessionId": session_id }))
        .await;
    assert_eq!(result_of(&closed)["closed"], true);

    // Restore with explicit turn history rebuilds the live session from the snapshot check.
    let restored = client
        .request(
            "session_restore",
            json!({
                "sessionId": session_id,
                "snapshotBase64": saved["snapshotBase64"],
                "turns": ["let items = [1, 2, 3];", "items.push(4);"],
            }),
        )
        .await;
    assert_eq!(result_of(&restored)["restored"], true, "{restored}");

    let r = client
        .request(
            "session_eval",
            json!({ "sessionId": session_id, "code": "items" }),
        )
        .await;
    assert_eq!(result_of(&r)["value"], json!([1, 2, 3, 4]), "{r}");

    // Garbage snapshot bytes fail as a typed SnapshotError, not a protocol error.
    let bad = BASE64.encode(b"not a snapshot");
    let response = client
        .request(
            "session_restore",
            json!({ "sessionId": "whatever", "snapshotBase64": bad, "turns": ["1"] }),
        )
        .await;
    assert_eq!(response["ok"], false, "{response}");
    assert_eq!(response["error"]["kind"], "SnapshotError");
    assert_eq!(response["error"]["code"], "snapshot_mismatch");
}

#[tokio::test]
async fn limits_reject_oversized_heap_and_infinite_loops() {
    let mut client = connect().await;

    let r = client
        .request(
            "execute",
            json!({
                "code": "let s = ''; for (let i = 0; i < 200000; i++) s += 'abcdefghij'; return s.length;",
                "limits": { "maxHeapBytes": 262144 },
            }),
        )
        .await;
    let result = result_of(&r);
    assert_eq!(result["ok"], false, "{result}");
    assert!(
        result["error"]["kind"].as_str().unwrap().contains("Memory")
            || result["error"]["message"]
                .as_str()
                .unwrap()
                .contains("max_heap_bytes"),
        "{result}"
    );

    let r = client
        .request(
            "execute",
            json!({
                "code": "while (true) {}",
                "limits": { "timeoutMs": 150, "sliceMs": 60000 },
            }),
        )
        .await;
    let result = result_of(&r);
    assert_eq!(result["ok"], false, "{result}");
    assert_eq!(result["error"]["kind"], "TimeoutExceeded", "{result}");

    let r = client
        .request(
            "execute",
            json!({
                "code": "while (true) {}",
                "limits": { "timeoutMs": 60000, "sliceMs": 120 },
            }),
        )
        .await;
    let result = result_of(&r);
    assert_eq!(result["ok"], false, "{result}");
    assert_eq!(result["error"]["kind"], "SliceExceeded", "{result}");
}

/// `timeoutMs` budgets active execution, not time spent waiting on the host: a host call that
/// answers long after the timeout — a human approval is the standing example — resumes the run
/// instead of killing it, while synchronous runaway code still stops at the budget (above).
#[tokio::test]
async fn host_waits_do_not_consume_the_execution_timeout() {
    let handler: ToolHandler = Arc::new(|name: &str, args: &Json| match name {
        "slow" => {
            let ms = args["ms"].as_u64().unwrap_or(0);
            std::thread::sleep(Duration::from_millis(ms));
            Ok(json!(ms))
        }
        other => Err(format!("unknown tool {other}")),
    });
    let url = start_server(None).await;
    let mut client = TestClient::connect(&url, None, handler).await;
    let tools = json!([{ "name": "slow" }]);

    // 300ms of active budget; the host reply lands after ~1200ms of waiting.
    let r = client
        .request(
            "execute",
            json!({
                "code": "return await tools.slow({ ms: 1200 });",
                "tools": tools,
                "limits": { "timeoutMs": 300, "sliceMs": 60000 },
            }),
        )
        .await;
    let result = result_of(&r);
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["value"], json!(1200));

    // Concurrent outstanding calls: both waits outlast the budget, both still deliver.
    let r = client
        .request(
            "execute",
            json!({
                "code": "const [a, b] = await Promise.all([tools.slow({ ms: 800 }), tools.slow({ ms: 800 })]); return a + b;",
                "tools": tools,
                "limits": { "timeoutMs": 300, "sliceMs": 60000 },
            }),
        )
        .await;
    let result = result_of(&r);
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["value"], json!(1600));
}

#[tokio::test]
async fn auth_secret_is_required_when_configured() {
    let url = start_server(Some("s3cret")).await;
    // Without the secret the upgrade is refused.
    let mut request = url.as_str().into_client_request().expect("valid ws url");
    request.headers_mut().remove("x-pim-sandboxd-secret");
    let refused_status = match tokio_tungstenite::connect_async(request).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            Some(response.status().as_u16())
        }
        Err(other) => panic!("unexpected error: {other}"),
        Ok(_) => None,
    };
    assert_eq!(refused_status, Some(401));

    // With the secret the same server accepts and serves requests.
    let mut client = TestClient::connect(&url, Some("s3cret"), default_handler()).await;
    let response = client
        .request("execute", json!({ "code": "return 1 + 1;" }))
        .await;
    assert_eq!(result_of(&response)["value"], json!(2));
}

#[tokio::test]
async fn healthz_and_status_over_http() {
    let url = start_server(None).await;
    let addr = url
        .trim_start_matches("ws://")
        .trim_end_matches("/v1/ws")
        .to_string();
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    stream
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut buf = String::new();
    stream.read_to_string(&mut buf).await.unwrap();
    assert!(buf.starts_with("HTTP/1.1 200"), "{buf}");
    assert!(buf.contains("ok"), "{buf}");
}
