//! The browser: DevTools framing against a stand-in Chrome, the driver's calls in the order a page needs them, and the `browser_*`
//! calls over the connection with a stand-in program for Chrome that only says where it listens.

mod support;

use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use pim_outpost::browser::cdp::{CdpConnection, CdpError, OWN_ID_BASE};
use pim_outpost::browser::driver::PageDriver;
use serde_json::{Value, json};
use support::*;
use tungstenite::Message;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\nfake";

/// A stand-in for Chrome's DevTools socket: it records every command and answers the ones a page needs.
struct FakeChrome {
    port: u16,
    seen: Arc<Mutex<Vec<Value>>>,
    push: Arc<Mutex<Vec<String>>>,
}

impl FakeChrome {
    fn start() -> FakeChrome {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen: Arc<Mutex<Vec<Value>>> = Arc::default();
        let push: Arc<Mutex<Vec<String>>> = Arc::default();
        let (log, pending) = (seen.clone(), push.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let (log, pending) = (log.clone(), pending.clone());
                std::thread::spawn(move || {
                    let Ok(mut ws) = tungstenite::accept(stream) else { return };
                    ws.get_ref().set_read_timeout(Some(Duration::from_millis(10))).unwrap();
                    loop {
                        for text in pending.lock().unwrap().drain(..) {
                            if ws.send(Message::text(text)).is_err() {
                                return;
                            }
                        }
                        match ws.read() {
                            Ok(Message::Text(t)) => {
                                let Ok(m) = serde_json::from_str::<Value>(t.as_str()) else { continue };
                                log.lock().unwrap().push(m.clone());
                                let (id, method) = (m["id"].clone(), m["method"].as_str().unwrap_or("").to_string());
                                let expression = m["params"]["expression"].as_str().unwrap_or("").to_string();
                                let result = match method.as_str() {
                                    "Target.createTarget" => json!({ "targetId": "T1" }),
                                    "Target.attachToTarget" => json!({ "sessionId": "S1" }),
                                    "Target.closeTarget" => json!({ "success": true }),
                                    "Page.captureScreenshot" => json!({ "data": base64::engine::general_purpose::STANDARD.encode(PNG) }),
                                    "Runtime.evaluate" if expression.contains("const selector") => {
                                        json!({ "result": { "value": { "title": "Home", "url": "https://example.test/", "text": "Welcome", "elements": ["[1 link “Docs”]", "[2 text field “Search”]"] } } })
                                    }
                                    "Runtime.evaluate" if expression.contains("getBoundingClientRect") => {
                                        json!({ "result": { "value": { "x": 100.5, "y": 50.0 } } })
                                    }
                                    "Runtime.evaluate" if expression.starts_with("document.querySelector") => {
                                        json!({ "result": { "type": "object", "objectId": "obj-1" } })
                                    }
                                    _ => json!({}),
                                };
                                let mut reply = json!({ "id": id, "result": result });
                                if let Some(session) = m.get("sessionId") {
                                    reply["sessionId"] = session.clone();
                                }
                                if ws.send(Message::text(reply.to_string())).is_err() {
                                    return;
                                }
                                if method == "Page.navigate" {
                                    let _ = ws.send(Message::text(
                                        json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 }, "sessionId": "S1" }).to_string(),
                                    ));
                                }
                            }
                            Ok(Message::Close(_)) | Err(tungstenite::Error::ConnectionClosed) => return,
                            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
                            Err(_) => return,
                            Ok(_) => {}
                        }
                    }
                });
            }
        });
        FakeChrome { port, seen, push }
    }

    fn url(&self) -> String {
        format!("ws://127.0.0.1:{}/devtools/browser/test", self.port)
    }

    fn methods(&self) -> Vec<String> {
        self.seen.lock().unwrap().iter().filter_map(|m| m["method"].as_str().map(str::to_string)).collect()
    }

    fn commands(&self, method: &str) -> Vec<Value> {
        self.seen.lock().unwrap().iter().filter(|m| m["method"] == method).cloned().collect()
    }
}

fn connect(chrome: &FakeChrome) -> Arc<CdpConnection> {
    Arc::new(CdpConnection::connect(&chrome.url(), None, Box::new(|| {})).unwrap())
}

// ---- framing ----

#[test]
fn the_spaces_commands_pass_through_untouched_and_this_sides_own_answers_stay_here() {
    let chrome = FakeChrome::start();
    let (tx, rx) = channel::<String>();
    let tx = Mutex::new(tx);
    let connection = CdpConnection::connect(
        &chrome.url(),
        Some(Box::new(move |text| {
            let _ = tx.lock().unwrap().send(text);
        })),
        Box::new(|| {}),
    )
    .unwrap();
    // The space's own driver numbers its commands from 1 and names its own sessions.
    assert!(connection.send_raw(json!({ "id": 1, "method": "Target.createTarget", "params": { "url": "about:blank" } }).to_string()));
    let answer: Value = serde_json::from_str(&rx.recv_timeout(WAIT).unwrap()).unwrap();
    assert_eq!(answer, json!({ "id": 1, "result": { "targetId": "T1" } }));
    // This side's own call is answered to its caller, and the space never sees that answer.
    let own = connection.call("Target.attachToTarget", json!({ "targetId": "T1", "flatten": true }), None, Duration::from_secs(5)).unwrap();
    assert_eq!(own["sessionId"], "S1");
    assert!(rx.recv_timeout(Duration::from_millis(300)).is_err(), "an answer to this side's own command is not forwarded");
    let sent = chrome.commands("Target.attachToTarget");
    assert!(sent[0]["id"].as_u64().unwrap() >= OWN_ID_BASE, "own ids never meet the space's");
    // An event goes to the space.
    connection.send_raw(json!({ "id": 2, "method": "Page.navigate", "params": { "url": "x" }, "sessionId": "S1" }).to_string());
    let mut seen = Vec::new();
    while let Ok(text) = rx.recv_timeout(Duration::from_millis(500)) {
        seen.push(serde_json::from_str::<Value>(&text).unwrap());
    }
    assert!(seen.iter().any(|m| m["method"] == "Page.loadEventFired"), "{seen:?}");
    assert!(seen.iter().any(|m| m["id"] == 2 && m["sessionId"] == "S1"), "a session id comes back as it went");
}

#[test]
fn a_call_that_is_never_answered_times_out_and_a_closed_connection_fails_the_rest() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (closed_tx, closed_rx) = channel::<()>();
    std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut ws = tungstenite::accept(stream).unwrap();
        // Reads one command, never answers, then closes.
        let _ = ws.read();
        std::thread::sleep(Duration::from_millis(400));
        let _ = ws.close(None);
        let _ = ws.flush();
        let _ = ws.read();
    });
    let closed = Mutex::new(closed_tx);
    let connection = CdpConnection::connect(
        &format!("ws://127.0.0.1:{port}/x"),
        None,
        Box::new(move || {
            let _ = closed.lock().unwrap().send(());
        }),
    )
    .unwrap();
    assert_eq!(connection.call("Page.enable", Value::Null, None, Duration::from_millis(100)), Err(CdpError::Timeout("Page.enable".into())));
    closed_rx.recv_timeout(WAIT).expect("the close is reported once");
    assert!(connection.is_closed());
    assert_eq!(connection.call("Page.enable", Value::Null, None, Duration::from_secs(1)), Err(CdpError::Closed));
    assert!(!connection.send_raw("{}".into()));
}

// ---- the driver ----

#[test]
fn a_page_is_opened_read_acted_on_and_closed_with_the_commands_chrome_expects() {
    let chrome = FakeChrome::start();
    let mut driver = PageDriver::new(connect(&chrome));
    let page = driver.open("https://example.test/").unwrap();
    assert_eq!((page.title.as_str(), page.url.as_str(), page.elements.len()), ("Home", "https://example.test/", 2));
    assert!(page.describe().contains("[2 text field “Search”]"));
    let methods = chrome.methods();
    assert_eq!(
        &methods[..7],
        ["Target.createTarget", "Target.attachToTarget", "Page.enable", "Runtime.enable", "DOM.enable", "Page.navigate", "Runtime.evaluate"]
    );
    assert_eq!(chrome.commands("Target.createTarget")[0]["params"]["url"], "about:blank");
    assert_eq!(chrome.commands("Target.attachToTarget")[0]["params"]["flatten"], true);
    let page_commands = chrome.commands("Page.navigate");
    assert_eq!((page_commands[0]["sessionId"].as_str(), page_commands[0]["params"]["url"].as_str()), (Some("S1"), Some("https://example.test/")));

    // A click: scroll to the element, then move, press and release at its centre.
    driver.click(1).unwrap();
    let mouse: Vec<Value> = chrome.commands("Input.dispatchMouseEvent");
    let kinds: Vec<&str> = mouse.iter().map(|m| m["params"]["type"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["mouseMoved", "mousePressed", "mouseReleased"]);
    assert!(mouse.iter().all(|m| m["params"]["x"] == 100.5 && m["params"]["y"] == 50.0 && m["sessionId"] == "S1"));
    assert_eq!((mouse[1]["params"]["button"].as_str(), mouse[1]["params"]["clickCount"].as_u64()), (Some("left"), Some(1)));

    // Typing replaces what the field held, and Enter follows when asked.
    driver.type_text(2, "rust outpost", true).unwrap();
    assert_eq!(chrome.commands("Input.insertText")[0]["params"]["text"], "rust outpost");
    let keys: Vec<String> = chrome
        .commands("Input.dispatchKeyEvent")
        .iter()
        .map(|k| format!("{}:{}", k["params"]["type"].as_str().unwrap(), k["params"]["key"].as_str().unwrap()))
        .collect();
    assert_eq!(keys, ["keyDown:Enter", "keyUp:Enter"]);

    driver.hover(1).unwrap();
    assert_eq!(chrome.commands("Input.dispatchMouseEvent").last().unwrap()["params"]["type"], "mouseMoved");

    assert_eq!(driver.screenshot().unwrap(), PNG);
    driver.upload(2, &["/tmp/a.pdf".to_string()]).unwrap();
    let upload = &chrome.commands("DOM.setFileInputFiles")[0];
    assert_eq!((upload["params"]["files"].clone(), upload["params"]["objectId"].as_str()), (json!(["/tmp/a.pdf"]), Some("obj-1")));

    driver.close().unwrap();
    assert_eq!(chrome.commands("Target.closeTarget")[0]["params"]["targetId"], "T1");
    driver.close().unwrap();
    assert_eq!(chrome.commands("Target.closeTarget").len(), 1, "a closed window is not closed again");
}

#[test]
fn a_dialog_the_page_opens_is_seen_and_answered() {
    let chrome = FakeChrome::start();
    let mut driver = PageDriver::new(connect(&chrome));
    driver.open("https://example.test/").unwrap();
    assert_eq!(driver.dialog(), None);
    chrome
        .push
        .lock()
        .unwrap()
        .push(json!({ "method": "Page.javascriptDialogOpening", "params": { "type": "prompt", "message": "Your name?" }, "sessionId": "S1" }).to_string());
    std::thread::sleep(Duration::from_millis(100));
    let dialog = driver.dialog().expect("the dialog is seen");
    assert_eq!((dialog.kind.as_str(), dialog.message.as_str()), ("prompt", "Your name?"));
    driver.answer_dialog(true, Some("Ada")).unwrap();
    assert_eq!(chrome.commands("Page.handleJavaScriptDialog")[0]["params"], json!({ "accept": true, "promptText": "Ada" }));
    assert_eq!(driver.dialog(), None);
}

#[test]
fn an_element_that_is_not_on_the_page_says_to_read_it_again() {
    // A page whose snapshot has no element 9: the stand-in answers the centre query with nothing.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        let mut ws = tungstenite::accept(listener.accept().unwrap().0).unwrap();
        while let Ok(Message::Text(t)) = ws.read() {
            let m: Value = serde_json::from_str(t.as_str()).unwrap();
            let result = match m["method"].as_str().unwrap() {
                "Target.createTarget" => json!({ "targetId": "T" }),
                "Target.attachToTarget" => json!({ "sessionId": "S" }),
                "Runtime.evaluate" => json!({ "result": { "value": null } }),
                _ => json!({}),
            };
            ws.send(Message::text(json!({ "id": m["id"], "result": result }).to_string())).unwrap();
            if m["method"] == "Page.navigate" {
                ws.send(Message::text(json!({ "method": "Page.loadEventFired", "params": {}, "sessionId": "S" }).to_string())).unwrap();
            }
        }
    });
    let connection = Arc::new(CdpConnection::connect(&format!("ws://127.0.0.1:{port}/x"), None, Box::new(|| {})).unwrap());
    let mut driver = PageDriver::new(connection);
    driver.open("about:blank").ok();
    let error = driver.click(9).unwrap_err();
    assert!(error.to_string().contains("There is no element 9") && error.to_string().contains("Read the page again"), "{error}");
}

// ---- over the connection, with a stand-in for Chrome ----

/// A program that stands in for Chrome: it records how it was started, says where it listens, and stays up.
fn fake_chrome_program(dir: &Path, port: u16) -> std::path::PathBuf {
    let script = dir.join("fake-chrome.sh");
    std::fs::write(
        &script,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{dir}/chrome-args.txt\"\nfor a in \"$@\"; do case \"$a\" in --user-data-dir=*) profile=\"${{a#--user-data-dir=}}\";; esac; done\nprintf '{port}\\n/devtools/browser/test\\n' > \"$profile/DevToolsActivePort\"\necho $$ > \"{dir}/chrome.pid\"\nexec sleep 300\n",
            dir = dir.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    script
}

/// The Outpost with the stand-in program as its Chrome, the stand-in DevTools socket it points at, and the folder where the program
/// leaves its arguments and pid (which lives as long as the returned guard).
fn harness_with_chrome() -> (Harness, FakeChrome, tempfile::TempDir) {
    let chrome = FakeChrome::start();
    let scratch = tempfile::tempdir().unwrap();
    let program = fake_chrome_program(scratch.path(), chrome.port);
    let platform = FakePlatform::linux(Some(program));
    (Harness::with_platform(platform, |_| {}), chrome, scratch)
}

#[test]
fn the_space_drives_chrome_through_a_channel_that_carries_its_commands_as_they_are() {
    let (h, chrome, _scratch) = harness_with_chrome();
    let (mut conn, hello) = h.connect();
    assert_eq!(hello["capabilities"]["browser"]["status"], "enabled");
    assert!(hello["browser"].as_str().unwrap().ends_with("fake-chrome.sh"));
    assert_eq!(conn.ok("s0", "browser_status", json!({})), json!({ "available": true, "running": false }));

    let opened = conn.ok("c1", "browser_connect", json!({}));
    let channel = opened["channel"].as_u64().unwrap();
    assert_eq!(conn.ok("s1", "browser_status", json!({}))["running"], true);

    // Chrome was started with a profile of its own, listening on a local port, with the mock keychain.
    let profile = h.dir.path().join("state/browser-profile");
    assert_eq!(std::fs::metadata(&profile).unwrap().permissions().mode() & 0o777, 0o700);

    // A DevTools command from the space goes to Chrome as it is, and the answer comes back on the same channel.
    conn.send_json(json!({ "type": "cdp", "channel": channel, "data": json!({ "id": 1, "method": "Target.createTarget", "params": { "url": "about:blank" } }).to_string() }));
    let frame = conn.recv_where(WAIT, |v| v["type"] == "cdp" && v["channel"] == channel).expect("a cdp frame");
    assert_eq!(serde_json::from_str::<Value>(frame["data"].as_str().unwrap()).unwrap(), json!({ "id": 1, "result": { "targetId": "T1" } }));
    assert_eq!(chrome.commands("Target.createTarget")[0]["id"], 1, "the space's id was not rewritten");

    // The same thread connecting again takes the old channel's place.
    let second = conn.ok("c2", "browser_connect", json!({}))["channel"].as_u64().unwrap();
    assert_ne!(second, channel);
    conn.recv_where(WAIT, |v| v["type"] == "cdp_closed" && v["channel"] == channel).expect("the old channel is closed");
    // A message for a channel that is gone is dropped, not an error.
    conn.send_json(json!({ "type": "cdp", "channel": channel, "data": "{\"id\":2,\"method\":\"X\"}" }));
    conn.ok("c3", "browser_disconnect", json!({ "channel": second }));
    conn.ok("c4", "browser_assert_control", json!({}));
}

#[test]
fn chrome_is_started_with_the_flags_that_keep_it_off_the_persons_keychain_and_profile() {
    let (h, _chrome, scratch) = harness_with_chrome();
    let (mut conn, _) = h.connect();
    conn.ok("c", "browser_connect", json!({}));
    let args = std::fs::read_to_string(scratch.path().join("chrome-args.txt")).unwrap();
    let args: Vec<&str> = args.lines().collect();
    assert!(args.contains(&"--use-mock-keychain") && args.contains(&"--remote-debugging-port=0") && args.contains(&"--no-first-run"), "{args:?}");
    let profile = args.iter().find_map(|a| a.strip_prefix("--user-data-dir=")).unwrap();
    assert_eq!(Path::new(profile), h.dir.path().join("state/browser-profile"));
}

#[test]
fn stop_and_browser_stop_let_go_of_the_window_and_close_chrome() {
    let (h, _chrome, scratch) = harness_with_chrome();
    let (mut conn, _) = h.connect();
    let channel = conn.ok("c", "browser_connect", json!({}))["channel"].as_u64().unwrap();
    // Stop lets go of the agent's hold on the browser.
    h.outpost.stop_tasks();
    conn.recv_where(WAIT, |v| v["type"] == "cdp_closed" && v["channel"] == channel).expect("Stop closes the channel");
    let again = conn.ok("c2", "browser_connect", json!({}))["channel"].as_u64().unwrap();
    assert_ne!(again, channel);
    let pid_file = scratch.path().join("chrome.pid");
    let pid: i32 = std::fs::read_to_string(pid_file).unwrap().trim().parse().unwrap();
    assert!(process_alive(pid));
    conn.ok("stop", "browser_stop", json!({}));
    eventually("chrome to be gone", || !process_alive(pid));
    assert_eq!(conn.ok("s", "browser_status", json!({}))["running"], false);
}

#[test]
fn a_file_for_the_browser_is_resolved_inside_the_shared_folder_only() {
    let (h, _chrome, _scratch) = harness_with_chrome();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret.txt"), "x").unwrap();
    std::fs::write(h.workspace.join("report.pdf"), "pdf").unwrap();
    std::fs::create_dir_all(h.workspace.join("downloads")).unwrap();
    std::os::unix::fs::symlink(outside.path().join("secret.txt"), h.workspace.join("link.txt")).unwrap();
    let (mut conn, _) = h.connect();
    let real = std::fs::canonicalize(h.workspace.join("report.pdf")).unwrap();
    assert_eq!(conn.ok("f", "browser_path", json!({ "path": "/workspace/report.pdf" }))["path"], real.to_string_lossy().as_ref());
    conn.ok("d", "browser_path", json!({ "path": "/workspace/downloads", "directory": true }));
    assert_eq!(conn.err("wrong", "browser_path", json!({ "path": "/workspace/downloads" }))["code"], "EINVAL");
    assert_eq!(conn.err("wrong2", "browser_path", json!({ "path": "/workspace/report.pdf", "directory": true }))["code"], "EINVAL");
    assert_eq!(conn.err("escape", "browser_path", json!({ "path": "/workspace/link.txt" }))["code"], "EACCES");
}

#[test]
fn without_a_browser_the_space_is_told_what_to_install() {
    let h = Harness::start();
    let (mut conn, _) = h.connect();
    assert_eq!(conn.ok("s", "browser_status", json!({})), json!({ "available": false, "running": false }));
    let error = conn.err("c", "browser_connect", json!({}));
    assert_eq!(error["code"], "ENOSYS");
    assert!(error["message"].as_str().unwrap().contains("install Google Chrome or Chromium"));
}
