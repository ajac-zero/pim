//! The browser relay and the CDP client against a real Chrome or Chromium. It is skipped (loudly) where there is none: set `PIM_TEST_CHROME` to
//! name one, or have one on the `PATH`.

use std::path::PathBuf;
use std::time::Duration;

use pim_outpost::browser::cdp::{CdpClient, Tab};
use pim_outpost::browser::{BrowserHost, find_chrome};

fn chrome() -> Option<PathBuf> {
    std::env::var_os("PIM_TEST_CHROME")
        .map(PathBuf::from)
        .or_else(|| find_chrome(std::env::var("PATH").ok().as_deref(), std::env::var_os("HOME").map(PathBuf::from).as_deref()))
}

#[test]
fn a_real_browser_opens_reads_clicks_types_answers_dialogs_and_shoots() {
    let Some(chrome) = chrome() else {
        eprintln!("skipped: no Chrome or Chromium (set PIM_TEST_CHROME)");
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let host = BrowserHost::new(chrome, dir.path().join("profile"), false);
    assert!(!host.running());
    let address = host.ensure_started().expect("the browser starts with its own profile");
    assert!(host.running());
    assert_eq!(host.ensure_started().unwrap(), address, "a running browser is reused, not started twice");

    let page = "data:text/html,<title>Pim</title><button id=b onclick=\"document.getElementById('o').textContent='clicked'\">Go</button><input id=i><p id=o>idle</p>\
                <button id=d onclick=\"setTimeout(()=>alert('sure?'),0)\">Ask</button>";
    let mut tab = Tab::open(CdpClient::connect(&address).unwrap(), page).unwrap();
    let read = tab.read().unwrap();
    assert_eq!(read.title, "Pim");
    assert!(read.text.contains("idle"), "{}", read.text);

    tab.click("#b").unwrap();
    assert_eq!(tab.eval("document.getElementById('o').textContent").unwrap(), "clicked");
    tab.type_text("#i", "héllo").unwrap();
    assert_eq!(tab.eval("document.getElementById('i').value").unwrap(), "héllo");
    tab.hover("#b").unwrap();

    tab.click("#d").unwrap();
    let dialog = tab.wait_dialog(Duration::from_secs(5)).expect("the page's alert");
    assert_eq!(dialog["message"], "sure?");
    tab.handle_dialog(true, None).unwrap();

    let png = tab.screenshot().unwrap();
    assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
    assert!(tab.click("#nothing-here").unwrap_err().message.contains("#nothing-here"));
    tab.close().unwrap();

    // The relay carries the space's own DevTools messages to the browser and its answers back.
    let (tx, rx) = std::sync::mpsc::channel();
    let tx = std::sync::Mutex::new(tx);
    let channel = host.connect(move |text| drop(tx.lock().unwrap().send(text)), || {}).unwrap();
    channel.send(r#"{"id":1,"method":"Browser.getVersion"}"#.into());
    let answer: serde_json::Value = serde_json::from_str(&rx.recv_timeout(Duration::from_secs(10)).unwrap()).unwrap();
    assert_eq!(answer["id"], 1);
    assert!(answer["result"]["product"].as_str().unwrap().contains("hrom"));
    channel.close();

    host.stop();
    assert!(!host.running());
}
