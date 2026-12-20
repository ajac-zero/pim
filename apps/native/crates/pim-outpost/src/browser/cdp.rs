//! A small Chrome DevTools Protocol client of our own, for what the engine does itself: open a page, read it, click, hover, type, answer a
//! dialog, take a screenshot, upload a file, close it. Requests are `{id, method, params, sessionId?}`; the answer to one is the message with its
//! `id`, and everything else Chrome says (events) is kept, in order, for whoever waits for it.

use std::collections::VecDeque;
use std::net::TcpStream;
use std::path::Path;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Value, json};
use tungstenite::{Message, WebSocket};

use crate::error::CallError;

const CALL_TIMEOUT: Duration = Duration::from_secs(30);

fn failure(message: impl Into<String>) -> CallError {
    CallError::new(message, "EBROWSER")
}

/// One request as DevTools reads it.
pub fn request_frame(id: u64, method: &str, params: &Value, session: Option<&str>) -> String {
    let mut frame = json!({ "id": id, "method": method, "params": params });
    if let Some(session) = session {
        frame["sessionId"] = json!(session);
    }
    frame.to_string()
}

/// A connection to the browser (or to one page of it), with calls that wait for their own answer.
pub struct CdpClient {
    socket: WebSocket<TcpStream>,
    next_id: u64,
    events: VecDeque<Value>,
    timeout: Duration,
}

impl CdpClient {
    pub fn connect(address: &str) -> Result<CdpClient, CallError> {
        Ok(CdpClient::from_socket(super::connect_websocket(address, Duration::from_millis(100))?))
    }

    pub fn from_socket(socket: WebSocket<TcpStream>) -> CdpClient {
        CdpClient { socket, next_id: 0, events: VecDeque::new(), timeout: CALL_TIMEOUT }
    }

    pub fn set_timeout(&mut self, timeout: Duration) {
        self.timeout = timeout;
    }

    /// Reads one message if there is one within the socket's read timeout. Returns whether the socket is still open.
    fn pump(&mut self, answers: &mut Vec<Value>) -> Result<(), CallError> {
        match self.socket.read() {
            Ok(Message::Text(text)) => {
                let Ok(message) = serde_json::from_str::<Value>(text.as_str()) else { return Ok(()) };
                if message.get("id").is_some() {
                    answers.push(message)
                } else {
                    self.events.push_back(message)
                }
                Ok(())
            }
            Ok(Message::Close(_)) => Err(failure("The browser closed the connection.")),
            Ok(_) => Ok(()),
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => Ok(()),
            Err(e) => Err(failure(format!("The browser connection failed: {e}"))),
        }
    }

    /// Calls a DevTools method and waits for its answer. An error answer is an error here, with the browser's own words.
    pub fn call(&mut self, method: &str, params: Value, session: Option<&str>) -> Result<Value, CallError> {
        self.next_id += 1;
        let id = self.next_id;
        self.socket.send(Message::text(request_frame(id, method, &params, session))).map_err(|e| failure(format!("The browser connection failed: {e}")))?;
        let deadline = Instant::now() + self.timeout;
        loop {
            let mut answers = Vec::new();
            self.pump(&mut answers)?;
            for answer in answers {
                // Only the answer to this call matters: calls are made one at a time, so any other id is a stale reply.
                if answer.get("id").and_then(Value::as_u64) != Some(id) {
                    continue;
                }
                if let Some(error) = answer.get("error") {
                    let message = error.get("message").and_then(Value::as_str).unwrap_or("the browser refused");
                    return Err(failure(format!("{method}: {message}")));
                }
                return Ok(answer.get("result").cloned().unwrap_or(Value::Null));
            }
            if Instant::now() > deadline {
                return Err(failure(format!("{method}: the browser didn't answer within {} seconds.", self.timeout.as_secs())));
            }
        }
    }

    /// Waits for an event of this method (on this session, when one is named); events that came earlier and were not taken are found first.
    pub fn wait_event(&mut self, method: &str, session: Option<&str>, timeout: Duration) -> Option<Value> {
        let deadline = Instant::now() + timeout;
        loop {
            let found = self.events.iter().position(|e| {
                e.get("method").and_then(Value::as_str) == Some(method) && (session.is_none() || e.get("sessionId").and_then(Value::as_str) == session)
            });
            if let Some(index) = found {
                return self.events.remove(index);
            }
            let mut ignored = Vec::new();
            if self.pump(&mut ignored).is_err() || Instant::now() > deadline {
                return None;
            }
        }
    }

    pub fn close(mut self) {
        let _ = self.socket.close(None);
        let _ = self.socket.flush();
    }
}

/// One page of the browser, attached through its own session.
pub struct Tab {
    client: CdpClient,
    target_id: String,
    session: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageText {
    pub url: String,
    pub title: String,
    pub text: String,
}

impl Tab {
    /// Opens `url` in a new page and waits for it to load.
    pub fn open(mut client: CdpClient, url: &str) -> Result<Tab, CallError> {
        let target = client.call("Target.createTarget", json!({ "url": "about:blank" }), None)?;
        let target_id = target["targetId"].as_str().ok_or_else(|| failure("The browser made no page."))?.to_string();
        let attached = client.call("Target.attachToTarget", json!({ "targetId": target_id, "flatten": true }), None)?;
        let session = attached["sessionId"].as_str().ok_or_else(|| failure("The browser did not attach to the page."))?.to_string();
        let mut tab = Tab { client, target_id, session };
        tab.call("Page.enable", json!({}))?;
        tab.call("Runtime.enable", json!({}))?;
        tab.navigate(url)?;
        Ok(tab)
    }

    fn call(&mut self, method: &str, params: Value) -> Result<Value, CallError> {
        let session = self.session.clone();
        self.client.call(method, params, Some(&session))
    }

    pub fn navigate(&mut self, url: &str) -> Result<(), CallError> {
        let answer = self.call("Page.navigate", json!({ "url": url }))?;
        if let Some(text) = answer.get("errorText").and_then(Value::as_str) {
            return Err(failure(format!("The page did not open: {text}")));
        }
        let session = self.session.clone();
        self.client
            .wait_event("Page.loadEventFired", Some(&session), Duration::from_secs(20))
            .map(|_| ())
            .ok_or_else(|| failure("The page did not finish loading in 20 seconds."))
    }

    /// Evaluates a JavaScript expression in the page and gives its value.
    pub fn eval(&mut self, expression: &str) -> Result<Value, CallError> {
        let answer = self.call("Runtime.evaluate", json!({ "expression": expression, "returnByValue": true, "awaitPromise": true }))?;
        if let Some(exception) = answer.get("exceptionDetails") {
            let text =
                exception.pointer("/exception/description").or_else(|| exception.get("text")).and_then(Value::as_str).unwrap_or("the page's script failed");
            return Err(failure(text.to_string()));
        }
        Ok(answer.pointer("/result/value").cloned().unwrap_or(Value::Null))
    }

    pub fn read(&mut self) -> Result<PageText, CallError> {
        let value = self.eval("({ url: location.href, title: document.title, text: document.body ? document.body.innerText : '' })")?;
        let field = |k: &str| value.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        Ok(PageText { url: field("url"), title: field("title"), text: field("text") })
    }

    /// The middle of the first element `selector` names, scrolled into view.
    fn center(&mut self, selector: &str) -> Result<(f64, f64), CallError> {
        let quoted = serde_json::to_string(selector).unwrap();
        let value = self.eval(&format!(
            "(() => {{ const e = document.querySelector({quoted}); if (!e) return null; e.scrollIntoView({{ block: 'center', inline: 'center' }}); const r = e.getBoundingClientRect(); return {{ x: r.x + r.width / 2, y: r.y + r.height / 2 }}; }})()"
        ))?;
        match (value.get("x").and_then(Value::as_f64), value.get("y").and_then(Value::as_f64)) {
            (Some(x), Some(y)) => Ok((x, y)),
            _ => Err(failure(format!("Nothing on the page matches {selector}."))),
        }
    }

    fn mouse(&mut self, kind: &str, x: f64, y: f64, pressed: bool) -> Result<(), CallError> {
        let mut params = json!({ "type": kind, "x": x, "y": y });
        if pressed || kind == "mouseReleased" {
            params["button"] = json!("left");
            params["clickCount"] = json!(1);
        }
        self.call("Input.dispatchMouseEvent", params).map(|_| ())
    }

    pub fn hover(&mut self, selector: &str) -> Result<(), CallError> {
        let (x, y) = self.center(selector)?;
        self.mouse("mouseMoved", x, y, false)
    }

    pub fn click(&mut self, selector: &str) -> Result<(), CallError> {
        let (x, y) = self.center(selector)?;
        self.mouse("mouseMoved", x, y, false)?;
        self.mouse("mousePressed", x, y, true)?;
        self.mouse("mouseReleased", x, y, true)
    }

    /// Clicks the element, then types `text` into it a key at a time, so the page's key handlers run as they would for a person.
    pub fn type_text(&mut self, selector: &str, text: &str) -> Result<(), CallError> {
        self.click(selector)?;
        for ch in text.chars() {
            let key = ch.to_string();
            let (down, up) = if ch == '\n' {
                (
                    json!({ "type": "keyDown", "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13, "text": "\r" }),
                    json!({ "type": "keyUp", "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13 }),
                )
            } else {
                (json!({ "type": "keyDown", "key": key, "text": key }), json!({ "type": "keyUp", "key": key }))
            };
            self.call("Input.dispatchKeyEvent", down)?;
            self.call("Input.dispatchKeyEvent", up)?;
        }
        Ok(())
    }

    /// Waits for the page to open a dialog (`alert`, `confirm`, `prompt`) and gives what it says.
    pub fn wait_dialog(&mut self, timeout: Duration) -> Option<Value> {
        let session = self.session.clone();
        self.client.wait_event("Page.javascriptDialogOpening", Some(&session), timeout).map(|e| e["params"].clone())
    }

    pub fn handle_dialog(&mut self, accept: bool, prompt_text: Option<&str>) -> Result<(), CallError> {
        let mut params = json!({ "accept": accept });
        if let Some(text) = prompt_text {
            params["promptText"] = json!(text);
        }
        self.call("Page.handleJavaScriptDialog", params).map(|_| ())
    }

    pub fn screenshot(&mut self) -> Result<Vec<u8>, CallError> {
        let answer = self.call("Page.captureScreenshot", json!({ "format": "png" }))?;
        B64.decode(answer["data"].as_str().unwrap_or("")).map_err(|_| failure("The browser's screenshot was not an image."))
    }

    /// Puts files in the `<input type=file>` the selector names.
    pub fn upload(&mut self, selector: &str, files: &[&Path]) -> Result<(), CallError> {
        let document = self.call("DOM.getDocument", json!({ "depth": 0 }))?;
        let root = document.pointer("/root/nodeId").and_then(Value::as_u64).ok_or_else(|| failure("The page has no document."))?;
        let found = self.call("DOM.querySelector", json!({ "nodeId": root, "selector": selector }))?;
        let node =
            found.get("nodeId").and_then(Value::as_u64).filter(|n| *n != 0).ok_or_else(|| failure(format!("Nothing on the page matches {selector}.")))?;
        let paths: Vec<String> = files.iter().map(|f| f.to_string_lossy().into_owned()).collect();
        self.call("DOM.setFileInputFiles", json!({ "files": paths, "nodeId": node })).map(|_| ())
    }

    pub fn close(mut self) -> Result<(), CallError> {
        let id = self.target_id.clone();
        self.client.call("Target.closeTarget", json!({ "targetId": id }), None)?;
        self.client.close();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    /// A DevTools server that answers each request from `answer` (with any frames to send, in order) and records what it was sent.
    fn fake_chrome(answer: impl Fn(&Value) -> Vec<Value> + Send + 'static) -> (String, Arc<Mutex<Vec<Value>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/devtools/browser/x", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let record = seen.clone();
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut socket = tungstenite::accept(stream).unwrap();
            while let Ok(Message::Text(text)) = socket.read() {
                let request: Value = serde_json::from_str(text.as_str()).unwrap();
                record.lock().unwrap().push(request.clone());
                for frame in answer(&request) {
                    socket.send(Message::text(frame.to_string())).unwrap();
                }
            }
        });
        (url, seen)
    }

    fn reply(request: &Value, result: Value) -> Value {
        let mut frame = json!({ "id": request["id"], "result": result });
        if let Some(session) = request.get("sessionId") {
            frame["sessionId"] = session.clone();
        }
        frame
    }

    #[test]
    fn requests_are_numbered_frames_with_an_optional_session() {
        let frame: Value = serde_json::from_str(&request_frame(7, "Page.enable", &json!({}), Some("S1"))).unwrap();
        assert_eq!(frame, json!({ "id": 7, "method": "Page.enable", "params": {}, "sessionId": "S1" }));
        let bare: Value = serde_json::from_str(&request_frame(1, "Target.getTargets", &json!({ "a": 1 }), None)).unwrap();
        assert!(bare.get("sessionId").is_none());
    }

    #[test]
    fn a_call_waits_for_its_own_answer_and_keeps_the_events_that_came_first() {
        let (url, seen) = fake_chrome(|request| {
            vec![
                // An event, an answer to a call nobody is waiting for, then the real answer.
                json!({ "method": "Target.targetCreated", "params": { "n": 1 } }),
                json!({ "id": 9999, "result": { "stale": true } }),
                reply(request, json!({ "echo": request["method"] })),
            ]
        });
        let mut client = CdpClient::connect(&url).unwrap();
        let answer = client.call("Browser.getVersion", json!({}), None).unwrap();
        assert_eq!(answer, json!({ "echo": "Browser.getVersion" }));
        assert_eq!(client.call("Target.getTargets", json!({ "x": 1 }), None).unwrap(), json!({ "echo": "Target.getTargets" }));
        assert_eq!(seen.lock().unwrap().iter().map(|r| r["id"].as_u64().unwrap()).collect::<Vec<_>>(), [1, 2]);
        assert_eq!(client.wait_event("Target.targetCreated", None, Duration::from_millis(200)).unwrap()["params"]["n"], 1);
        assert!(client.wait_event("Target.targetCreated", None, Duration::from_millis(200)).is_some(), "the second call's event is still waiting");
        assert!(client.wait_event("Nothing.happens", None, Duration::from_millis(150)).is_none());
    }

    #[test]
    fn an_error_answer_is_an_error_with_the_browsers_words() {
        let (url, _) = fake_chrome(|request| vec![json!({ "id": request["id"], "error": { "code": -32000, "message": "No target with given id found" } })]);
        let mut client = CdpClient::connect(&url).unwrap();
        let err = client.call("Target.closeTarget", json!({ "targetId": "nope" }), None).unwrap_err();
        assert_eq!(err.code.as_deref(), Some("EBROWSER"));
        assert!(err.message.contains("Target.closeTarget") && err.message.contains("No target with given id found"), "{}", err.message);
    }

    #[test]
    fn a_browser_that_says_nothing_times_out_and_one_that_hangs_up_is_an_error() {
        let (url, _) = fake_chrome(|_| vec![]);
        let mut client = CdpClient::connect(&url).unwrap();
        client.set_timeout(Duration::from_millis(250));
        assert!(client.call("Page.enable", json!({}), None).unwrap_err().message.contains("didn't answer"));

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/x", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut socket = tungstenite::accept(stream).unwrap();
            let _ = socket.read();
            let _ = socket.close(None);
            let _ = socket.flush();
        });
        let mut gone = CdpClient::connect(&url).unwrap();
        assert!(gone.call("Page.enable", json!({}), None).is_err());
    }

    /// A page as a fake Chrome sees it: it answers the calls a tab makes and records the input it is sent.
    fn fake_page(request: &Value) -> Vec<Value> {
        let session = request.get("sessionId").and_then(Value::as_str);
        match (request["method"].as_str().unwrap(), session) {
            ("Target.createTarget", None) => vec![reply(request, json!({ "targetId": "T1" }))],
            ("Target.attachToTarget", None) => vec![reply(request, json!({ "sessionId": "S1" }))],
            ("Page.navigate", Some("S1")) => {
                vec![reply(request, json!({ "frameId": "F" })), json!({ "method": "Page.loadEventFired", "sessionId": "S1", "params": { "timestamp": 1 } })]
            }
            ("Runtime.evaluate", Some("S1")) => {
                let expression = request["params"]["expression"].as_str().unwrap();
                let value = if expression.contains("getBoundingClientRect") {
                    if expression.contains("#missing") { Value::Null } else { json!({ "x": 100.5, "y": 40.0 }) }
                } else if expression.contains("location.href") {
                    json!({ "url": "https://example.test/", "title": "Example", "text": "Hello\nWorld" })
                } else {
                    json!(42)
                };
                vec![reply(request, json!({ "result": { "type": "object", "value": value } }))]
            }
            ("Page.captureScreenshot", Some("S1")) => vec![reply(request, json!({ "data": B64.encode([0x89, b'P', b'N', b'G']) }))],
            ("DOM.getDocument", Some("S1")) => vec![reply(request, json!({ "root": { "nodeId": 1 } }))],
            ("DOM.querySelector", Some("S1")) => vec![reply(request, json!({ "nodeId": if request["params"]["selector"] == "#nope" { 0 } else { 7 } }))],
            (_, _) => vec![reply(request, json!({}))],
        }
    }

    fn open_fake() -> (Tab, Arc<Mutex<Vec<Value>>>) {
        let (url, seen) = fake_chrome(fake_page);
        (Tab::open(CdpClient::connect(&url).unwrap(), "https://example.test/").unwrap(), seen)
    }

    fn methods(seen: &Arc<Mutex<Vec<Value>>>) -> Vec<String> {
        seen.lock().unwrap().iter().map(|r| r["method"].as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn opening_a_page_attaches_enables_and_waits_for_the_load() {
        let (tab, seen) = open_fake();
        assert_eq!(methods(&seen), ["Target.createTarget", "Target.attachToTarget", "Page.enable", "Runtime.enable", "Page.navigate"]);
        let all = seen.lock().unwrap();
        assert_eq!(all[1]["params"], json!({ "targetId": "T1", "flatten": true }), "flat sessions: one socket, a sessionId on each page message");
        assert_eq!(all[4]["sessionId"], "S1");
        assert_eq!(all[4]["params"]["url"], "https://example.test/");
        drop(all);
        drop(tab);
    }

    #[test]
    fn read_gives_the_url_title_and_text() {
        let (mut tab, _) = open_fake();
        assert_eq!(tab.read().unwrap(), PageText { url: "https://example.test/".into(), title: "Example".into(), text: "Hello\nWorld".into() });
        assert_eq!(tab.eval("1 + 1").unwrap(), 42);
    }

    #[test]
    fn a_click_moves_presses_and_releases_at_the_elements_middle() {
        let (mut tab, seen) = open_fake();
        let before = seen.lock().unwrap().len();
        tab.click("#go").unwrap();
        let sent: Vec<Value> = seen.lock().unwrap()[before..].to_vec();
        let kinds: Vec<&str> = sent.iter().filter(|r| r["method"] == "Input.dispatchMouseEvent").map(|r| r["params"]["type"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["mouseMoved", "mousePressed", "mouseReleased"]);
        let pressed = sent.iter().find(|r| r["params"]["type"] == "mousePressed").unwrap();
        assert_eq!(pressed["params"], json!({ "type": "mousePressed", "x": 100.5, "y": 40.0, "button": "left", "clickCount": 1 }));
        assert!(
            sent[0]["params"]["expression"].as_str().unwrap().contains("document.querySelector(\"#go\")"),
            "the selector is quoted as JSON, so it cannot break out of the script"
        );
        let hover_before = seen.lock().unwrap().len();
        tab.hover("#go").unwrap();
        let hovered: Vec<String> = seen.lock().unwrap()[hover_before..].iter().filter_map(|r| r["params"]["type"].as_str().map(str::to_string)).collect();
        assert_eq!(hovered, ["mouseMoved"]);
        let err = tab.click("#missing").unwrap_err();
        assert!(err.message.contains("#missing"), "{}", err.message);
    }

    #[test]
    fn a_selector_with_quotes_stays_a_string() {
        let (mut tab, seen) = open_fake();
        let _ = tab.click("a[href=\"x\"]; alert(1)//");
        let all = seen.lock().unwrap();
        let sent = all.iter().rev().find(|r| r["method"] == "Runtime.evaluate").unwrap();
        assert!(sent["params"]["expression"].as_str().unwrap().contains(r#"querySelector("a[href=\"x\"]; alert(1)//")"#));
    }

    #[test]
    fn typing_is_a_key_down_and_up_for_each_character_and_enter_is_a_key() {
        let (mut tab, seen) = open_fake();
        let before = seen.lock().unwrap().len();
        tab.type_text("#q", "hé\n").unwrap();
        let keys: Vec<Value> = seen.lock().unwrap()[before..].iter().filter(|r| r["method"] == "Input.dispatchKeyEvent").map(|r| r["params"].clone()).collect();
        assert_eq!(keys.len(), 6);
        assert_eq!(keys[0], json!({ "type": "keyDown", "key": "h", "text": "h" }));
        assert_eq!(keys[1], json!({ "type": "keyUp", "key": "h" }));
        assert_eq!(keys[2]["text"], "é");
        assert_eq!((keys[4]["key"].clone(), keys[4]["text"].clone()), (json!("Enter"), json!("\r")));
    }

    #[test]
    fn dialogs_screenshots_uploads_and_close_use_the_right_methods() {
        let (mut tab, seen) = open_fake();
        tab.handle_dialog(true, Some("typed")).unwrap();
        tab.handle_dialog(false, None).unwrap();
        assert_eq!(tab.screenshot().unwrap(), vec![0x89, b'P', b'N', b'G']);
        tab.upload("#file", &[Path::new("/tmp/a.txt"), Path::new("/tmp/b.txt")]).unwrap();
        assert!(tab.upload("#nope", &[Path::new("/tmp/a.txt")]).unwrap_err().message.contains("#nope"));
        tab.close().unwrap();
        let all = seen.lock().unwrap();
        let find = |m: &str| all.iter().filter(|r| r["method"] == m).map(|r| r["params"].clone()).collect::<Vec<_>>();
        assert_eq!(find("Page.handleJavaScriptDialog"), [json!({ "accept": true, "promptText": "typed" }), json!({ "accept": false })]);
        assert_eq!(find("Page.captureScreenshot"), [json!({ "format": "png" })]);
        assert_eq!(find("DOM.setFileInputFiles"), [json!({ "files": ["/tmp/a.txt", "/tmp/b.txt"], "nodeId": 7 })]);
        assert_eq!(find("Target.closeTarget"), [json!({ "targetId": "T1" })]);
    }

    #[test]
    fn a_dialog_the_page_opens_is_waited_for_and_read() {
        let (url, _) = fake_chrome(|request| {
            let mut frames = fake_page(request);
            if request["method"] == "Page.enable" {
                frames.push(json!({ "method": "Page.javascriptDialogOpening", "sessionId": "S1", "params": { "type": "confirm", "message": "Sure?" } }));
                frames.push(json!({ "method": "Page.javascriptDialogOpening", "sessionId": "OTHER", "params": { "message": "not mine" } }));
            }
            frames
        });
        let mut tab = Tab::open(CdpClient::connect(&url).unwrap(), "https://example.test/").unwrap();
        let dialog = tab.wait_dialog(Duration::from_secs(1)).unwrap();
        assert_eq!((dialog["type"].clone(), dialog["message"].clone()), (json!("confirm"), json!("Sure?")));
        assert!(tab.wait_dialog(Duration::from_millis(100)).is_none(), "another page's dialog is not this page's");
    }
}
