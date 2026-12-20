//! Driving one page from Rust: open an address, read the page as numbered elements, click, type, hover, answer a dialog, take a
//! screenshot, put files in an upload field and close. It is what the space's agents do with `outpost_browser_*`, over the same
//! DevTools connection, and a person's own tools (a test, a script) can use it without the space.
//!
//! An element is named by the number the last [`PageDriver::read`] gave it (`[12 button “Search”]`), so what a caller clicks is what
//! it was shown.

use std::sync::Arc;
use std::sync::mpsc::Receiver;
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Value, json};

use super::cdp::{CdpConnection, CdpError, CdpEvent};

const CALL: Duration = Duration::from_secs(15);
const LOAD: Duration = Duration::from_secs(20);

/// Marks each element worth acting on with its number and describes it. Run in the page.
const SNAPSHOT_JS: &str = r#"(() => {
  const selector = 'a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[role="checkbox"],[role="tab"],[role="menuitem"],[contenteditable="true"],[tabindex]:not([tabindex="-1"])';
  document.querySelectorAll('[data-pim-ref]').forEach(e => e.removeAttribute('data-pim-ref'));
  const lines = [];
  let n = 0;
  for (const el of document.querySelectorAll(selector)) {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (r.width < 1 || r.height < 1 || style.visibility === 'hidden' || style.display === 'none') continue;
    n += 1;
    el.setAttribute('data-pim-ref', String(n));
    const role = el.getAttribute('role') || (el.tagName === 'A' ? 'link' : el.tagName === 'INPUT' ? (el.type || 'text') + ' field' : el.tagName.toLowerCase());
    const name = (el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.title || el.getAttribute('name') || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    lines.push('[' + n + ' ' + role + ' “' + name + '”]');
  }
  return { title: document.title, url: location.href, text: (document.body ? document.body.innerText : '').slice(0, 20000), elements: lines };
})()"#;

#[derive(Debug, Clone, PartialEq)]
pub struct PageView {
    pub title: String,
    pub url: String,
    pub text: String,
    pub elements: Vec<String>,
}

impl PageView {
    /// The page as the space's agents read it.
    pub fn describe(&self) -> String {
        format!("{} — {}\n{}\n\n{}", self.title, self.url, self.elements.join("\n"), self.text)
    }
}

/// A JavaScript dialog the page has open: it blocks the page until it is answered.
#[derive(Debug, Clone, PartialEq)]
pub struct Dialog {
    pub kind: String,
    pub message: String,
}

pub struct PageDriver {
    conn: Arc<CdpConnection>,
    events: Receiver<CdpEvent>,
    target: Option<String>,
    session: Option<String>,
    dialog: Option<Dialog>,
}

impl PageDriver {
    pub fn new(conn: Arc<CdpConnection>) -> PageDriver {
        let events = conn.subscribe();
        PageDriver { conn, events, target: None, session: None, dialog: None }
    }

    fn call(&self, method: &str, params: Value) -> Result<Value, CdpError> {
        self.conn.call(method, params, self.session.as_deref(), CALL)
    }

    /// Takes in what the page has said since: a dialog opening or closing.
    fn drain(&mut self) {
        while let Ok((method, params, session)) = self.events.try_recv() {
            if session.is_some() && session != self.session {
                continue;
            }
            match method.as_str() {
                "Page.javascriptDialogOpening" => {
                    self.dialog = Some(Dialog {
                        kind: params["type"].as_str().unwrap_or("alert").to_string(),
                        message: params["message"].as_str().unwrap_or("").to_string(),
                    });
                }
                "Page.javascriptDialogClosed" => self.dialog = None,
                _ => {}
            }
        }
    }

    fn wait_for(&mut self, method: &str, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            match self.events.recv_timeout(Duration::from_millis(50)) {
                Ok((m, params, session)) => {
                    if m == "Page.javascriptDialogOpening" && session == self.session {
                        self.dialog = Some(Dialog {
                            kind: params["type"].as_str().unwrap_or("alert").to_string(),
                            message: params["message"].as_str().unwrap_or("").to_string(),
                        });
                    }
                    if m == method && session == self.session {
                        return true;
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(_) => return false,
            }
        }
        false
    }

    /// Opens a window on `url` and reads it.
    pub fn open(&mut self, url: &str) -> Result<PageView, CdpError> {
        if let Some(target) = self.target.take() {
            let _ = self.conn.call("Target.closeTarget", json!({ "targetId": target }), None, CALL);
        }
        let created = self.conn.call("Target.createTarget", json!({ "url": "about:blank", "newWindow": true, "width": 1280, "height": 800 }), None, CALL)?;
        let target = created["targetId"].as_str().ok_or_else(|| CdpError::Protocol { code: -32000, message: "Chrome made no window".into() })?.to_string();
        let attached = self.conn.call("Target.attachToTarget", json!({ "targetId": target, "flatten": true }), None, CALL)?;
        self.session = attached["sessionId"].as_str().map(str::to_string);
        self.target = Some(target);
        self.call("Page.enable", Value::Null)?;
        self.call("Runtime.enable", Value::Null)?;
        self.call("DOM.enable", Value::Null)?;
        self.call("Page.navigate", json!({ "url": url }))?;
        self.wait_for("Page.loadEventFired", LOAD);
        self.read()
    }

    pub fn read(&mut self) -> Result<PageView, CdpError> {
        self.drain();
        let result = self.call("Runtime.evaluate", json!({ "expression": SNAPSHOT_JS, "returnByValue": true }))?;
        let v = &result["result"]["value"];
        Ok(PageView {
            title: v["title"].as_str().unwrap_or("").to_string(),
            url: v["url"].as_str().unwrap_or("").to_string(),
            text: v["text"].as_str().unwrap_or("").to_string(),
            elements: v["elements"].as_array().map(|a| a.iter().filter_map(|e| e.as_str().map(str::to_string)).collect()).unwrap_or_default(),
        })
    }

    /// The centre of element `reference` in the window, after scrolling it into view.
    fn centre_of(&self, reference: u32) -> Result<(f64, f64), CdpError> {
        let expression = format!(
            "(() => {{ const el = document.querySelector('[data-pim-ref=\"{reference}\"]'); if (!el) return null; el.scrollIntoView({{block:'center',inline:'center'}}); const r = el.getBoundingClientRect(); return {{x: r.left + r.width/2, y: r.top + r.height/2}}; }})()"
        );
        let result = self.call("Runtime.evaluate", json!({ "expression": expression, "returnByValue": true }))?;
        let v = &result["result"]["value"];
        match (v["x"].as_f64(), v["y"].as_f64()) {
            (Some(x), Some(y)) => Ok((x, y)),
            _ => Err(CdpError::Protocol { code: -32000, message: format!("There is no element {reference} on the page. Read the page again.") }),
        }
    }

    fn mouse(&self, kind: &str, x: f64, y: f64, pressed: bool) -> Result<(), CdpError> {
        let mut params = json!({ "type": kind, "x": x, "y": y });
        if pressed {
            params["button"] = json!("left");
            params["clickCount"] = json!(1);
        }
        self.call("Input.dispatchMouseEvent", params).map(|_| ())
    }

    pub fn hover(&mut self, reference: u32) -> Result<PageView, CdpError> {
        let (x, y) = self.centre_of(reference)?;
        self.mouse("mouseMoved", x, y, false)?;
        self.read()
    }

    pub fn click(&mut self, reference: u32) -> Result<PageView, CdpError> {
        let (x, y) = self.centre_of(reference)?;
        self.mouse("mouseMoved", x, y, false)?;
        self.mouse("mousePressed", x, y, true)?;
        self.mouse("mouseReleased", x, y, true)?;
        std::thread::sleep(Duration::from_millis(150));
        self.read()
    }

    /// Replaces what a field holds with `text`, and presses Enter when `submit`.
    pub fn type_text(&mut self, reference: u32, text: &str, submit: bool) -> Result<PageView, CdpError> {
        let (x, y) = self.centre_of(reference)?;
        self.mouse("mousePressed", x, y, true)?;
        self.mouse("mouseReleased", x, y, true)?;
        let focus = format!(
            "(() => {{ const el = document.querySelector('[data-pim-ref=\"{reference}\"]'); if (el && el.select) el.select(); else if (el) {{ const s = getSelection(); s.selectAllChildren(el); }} }})()"
        );
        self.call("Runtime.evaluate", json!({ "expression": focus }))?;
        self.call("Input.insertText", json!({ "text": text }))?;
        if submit {
            for kind in ["keyDown", "keyUp"] {
                self.call(
                    "Input.dispatchKeyEvent",
                    json!({ "type": kind, "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13, "text": if kind == "keyDown" { "\r" } else { "" } }),
                )?;
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        self.read()
    }

    /// The dialog the page is waiting on, if one opened.
    pub fn dialog(&mut self) -> Option<Dialog> {
        self.drain();
        self.dialog.clone()
    }

    /// Answers the open dialog.
    pub fn answer_dialog(&mut self, accept: bool, prompt_text: Option<&str>) -> Result<(), CdpError> {
        let mut params = json!({ "accept": accept });
        if let Some(text) = prompt_text {
            params["promptText"] = json!(text);
        }
        self.call("Page.handleJavaScriptDialog", params)?;
        self.dialog = None;
        Ok(())
    }

    /// The window as a PNG.
    pub fn screenshot(&self) -> Result<Vec<u8>, CdpError> {
        let result = self.call("Page.captureScreenshot", json!({ "format": "png" }))?;
        B64.decode(result["data"].as_str().unwrap_or(""))
            .map_err(|_| CdpError::Protocol { code: -32000, message: "Chrome sent a screenshot that is not base64".into() })
    }

    /// Puts files (paths on this computer) in the upload field `reference`.
    pub fn upload(&mut self, reference: u32, paths: &[String]) -> Result<(), CdpError> {
        let expression = format!("document.querySelector('[data-pim-ref=\"{reference}\"]')");
        let found = self.call("Runtime.evaluate", json!({ "expression": expression }))?;
        let object = found["result"]["objectId"]
            .as_str()
            .ok_or_else(|| CdpError::Protocol { code: -32000, message: format!("There is no element {reference} on the page. Read the page again.") })?;
        self.call("DOM.setFileInputFiles", json!({ "files": paths, "objectId": object })).map(|_| ())
    }

    /// Closes the window.
    pub fn close(&mut self) -> Result<(), CdpError> {
        if let Some(target) = self.target.take() {
            self.session = None;
            self.conn.call("Target.closeTarget", json!({ "targetId": target }), None, CALL)?;
        }
        Ok(())
    }
}
