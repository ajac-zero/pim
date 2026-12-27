//! The `+` button: files chosen in the Finder are saved to `/workspace/uploads/`, shown as chips and linked from the
//! message, as Pim Web does.

use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;
use crate::attach::{AttachStatus, AttachTarget};

/// Writes `files` to this computer and has the picker choose them.
fn choose(h: &mut Harness, files: &[(&str, &[u8])]) -> Arc<AtomicUsize> {
    let paths: Vec<PathBuf> = files
        .iter()
        .map(|(name, bytes)| {
            let path = h.dir.path().join(name);
            std::fs::write(&path, bytes).unwrap();
            path
        })
        .collect();
    let asked = Arc::new(AtomicUsize::new(0));
    let count = asked.clone();
    h.rt.state.file_picker = Arc::new(move || {
        count.fetch_add(1, Ordering::SeqCst);
        paths.clone()
    });
    asked
}

/// A workspace whose uploads folder holds these names.
fn uploads(h: &Harness, names: &[&str]) {
    let entries: Vec<Value> = names.iter().map(|n| json!({ "name": n, "path": format!("/workspace/uploads/{n}"), "type": "file" })).collect();
    h.fake.answer("GET", "/api/files?path=%2Fworkspace%2Fuploads", 200, json!({ "path": "/workspace/uploads", "entries": entries }));
}

fn saved(files: &[crate::attach::Attachment], n: usize) -> bool {
    files.len() == n && files.iter().all(|a| matches!(a.status, AttachStatus::Saved(_)))
}

fn puts(h: &Harness) -> Vec<(String, Vec<u8>)> {
    h.fake
        .log
        .lock()
        .unwrap()
        .iter()
        .filter(|r| r.method.as_str() == "PUT" && r.url.contains("/api/files/content"))
        .map(|r| (r.url.replace(SERVER, ""), r.body.clone().unwrap_or_default()))
        .collect()
}

fn png() -> Vec<u8> {
    let mut out = std::io::Cursor::new(Vec::new());
    image::RgbaImage::from_pixel(3, 2, image::Rgba([200, 40, 40, 255])).write_to(&mut out, image::ImageFormat::Png).unwrap();
    out.into_inner()
}

#[test]
fn picked_files_are_saved_under_free_names_shown_as_chips_removed_and_linked_in_the_message() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    uploads(&h, &["report.pdf", "report (2).pdf"]);
    let binary: &[u8] = &[0, 159, 146, 150, 255, 0];
    choose(&mut h, &[("report.pdf", binary), ("chair.bbmodel", b"{}"), ("a[1].txt", b"hi")]);
    h.click("composer-attach");
    h.until("the uploads", |s| saved(&s.composer_files, 3));
    h.frames(3);
    assert!(!h.has("reply-attach-input"), "no path field");
    assert!(h.has("reply-attachment-0") && h.has("reply-attachment-2") && h.has("reply-attachment-status-0"));
    let names: Vec<&str> = h.rt.state.composer_files.iter().map(|a| a.name.as_str()).collect();
    assert_eq!(names, ["report (3).pdf", "chair.bbmodel", "a_1_.txt"]);
    let sent = puts(&h);
    let report = sent.iter().find(|(url, _)| url.ends_with("report%20%283%29.pdf")).expect("saved under a free name");
    assert_eq!(report.1, binary, "bytes arrive as they are");
    let put = h.fake.log.lock().unwrap().iter().find(|r| r.method.as_str() == "PUT").cloned().unwrap();
    assert_eq!(put.header("if-none-match"), Some("*"), "nothing is ever replaced");

    // Taking a saved file off the draft deletes it from the workspace.
    h.click("reply-attachment-rm-1");
    h.until_sent("the delete", "DELETE", "/api/files?path=%2Fworkspace%2Fuploads%2Fchair.bbmodel", 1);
    assert_eq!(h.rt.state.composer_files.len(), 2);

    h.click("composer-input");
    h.type_text("Look");
    h.press(Key::Enter);
    h.until_sent("the message", "POST", "/api/sessions/c1/messages", 1);
    let body = &h.fake.sent("POST", "/api/sessions/c1/messages")[0];
    let text = "Look\n\n[report (3).pdf](</workspace/uploads/report (3).pdf>)\n[a_1_.txt](</workspace/uploads/a_1_.txt>)";
    assert_eq!((body["text"].as_str(), body["content"].as_str()), (Some(text), Some(text)));
    assert!(h.rt.state.composer_files.is_empty());
    assert_eq!(h.fake.count("DELETE", "/api/files"), 1, "sending keeps the files");
}

#[test]
fn a_picked_picture_is_saved_and_also_sent_inline_from_the_new_tab_prompt() {
    let mut h = Harness::boot(scenes::signed_in);
    // No uploads folder yet.
    h.fake.answer("GET", "/api/files?path=%2Fworkspace%2Fuploads", 404, json!({ "error": "not_found" }));
    choose(&mut h, &[("photo.png", &png())]);
    h.click("new-tab-attach");
    h.until("the upload", |s| saved(&s.new_tab.files, 1));
    h.frames(3);
    assert!(h.has("new-tab-attachment-0") && !h.has("new-tab-attach-input"));
    assert_eq!(puts(&h), [("/api/files/content?path=%2Fworkspace%2Fuploads%2Fphoto.png".to_string(), png())]);

    h.click("new-tab-send");
    h.until_sent("the message", "POST", "/api/sessions/new1/messages", 1);
    let body = &h.fake.sent("POST", "/api/sessions/new1/messages")[0];
    let link = "[photo.png](</workspace/uploads/photo.png>)";
    let data = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, png());
    assert_eq!(body["content"], json!([{ "type": "text", "text": link }, { "type": "image", "data": data, "mimeType": "image/png" }]));
    assert!(h.rt.state.new_tab.files.is_empty());
}

#[test]
fn files_too_large_or_past_the_tenth_are_refused_with_a_line() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    let big = h.dir.path().join("big.zip");
    std::fs::File::create(&big).unwrap().set_len(25_000_001).unwrap();
    let missing = h.dir.path().join("gone.txt");
    h.rt.state.file_picker = Arc::new(move || vec![big.clone(), missing.clone()]);
    h.click("composer-attach");
    h.until("the refusal", |s| s.notice.is_some());
    let notice = h.rt.state.notice.clone().unwrap();
    assert!(notice.contains("big.zip is too large") && notice.contains("Could not read gone.txt"), "{notice}");
    assert!(h.rt.state.composer_files.is_empty());
    assert_eq!(h.fake.count("PUT", "/api/files/content"), 0);

    let names: Vec<String> = (0..12).map(|i| format!("f{i}.txt")).collect();
    let files: Vec<(&str, &[u8])> = names.iter().map(|n| (n.as_str(), b"x".as_slice())).collect();
    h.rt.state.notice = None;
    choose(&mut h, &files);
    h.click("composer-attach");
    h.until("ten uploads", |s| saved(&s.composer_files, 10));
    assert!(h.rt.state.notice.as_deref().unwrap().contains("at most 10 files"));
    assert_eq!(h.fake.count("PUT", "/api/files/content"), 10);
}

#[test]
fn cancelling_the_file_panel_changes_nothing() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    let asked = choose(&mut h, &[]);
    h.click("composer-attach");
    let count = asked.clone();
    h.until("the panel to close", move |s| count.load(Ordering::SeqCst) == 1 && !s.picking_files());
    assert!(h.rt.state.composer_files.is_empty() && h.rt.state.notice.is_none());
    assert_eq!(h.fake.count("GET", "/api/files?path=%2Fworkspace%2Fuploads"), 0);
    // And it can be opened again.
    h.click("composer-attach");
    h.until("the panel again", |_| asked.load(Ordering::SeqCst) == 2);
}

#[test]
fn a_failed_upload_keeps_the_draft_and_is_tried_again_on_send() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.fake.answer("PUT", "/api/files/content", 500, json!({ "error": "disk_full" }));
    choose(&mut h, &[("notes.txt", b"hi")]);
    h.click("composer-attach");
    h.until("the failure", |s| s.composer_files.first().is_some_and(|a| a.status == AttachStatus::Failed));
    h.click("composer-input");
    h.type_text("Here");
    h.press(Key::Enter);
    h.until("the second failure", |s| !s.uploading(AttachTarget::Composer));
    assert_eq!(h.fake.count("PUT", "/api/files/content"), 2);
    assert_eq!(h.fake.count("POST", "/api/sessions/c1/messages"), 0);
    assert_eq!(h.rt.state.composer.text, "Here");
    assert_eq!(h.rt.state.composer_files.len(), 1);

    // Closing the reply or changing tabs keeps the file, like the typed text.
    h.rt.update(|s, _| {
        s.exit_reply_mode();
        s.open_chat("c2");
        s.open_chat("c1");
    });
    assert_eq!(h.rt.state.composer_files.len(), 1);
}

#[test]
fn a_message_does_not_go_while_a_file_is_still_on_its_way() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.rt.state.composer_files.push(crate::attach::Attachment {
        id: 99,
        local: rune::FileHandle::from_path("/nowhere"),
        name: "slow.bin".into(),
        status: AttachStatus::Uploading,
        image: None,
    });
    h.frames(2);
    h.click("composer-input");
    h.type_text("now");
    h.press(Key::Enter);
    h.frames(5);
    assert_eq!(h.fake.count("POST", "/api/sessions/c1/messages"), 0);
    assert_eq!(h.rt.state.composer.text, "now");
    assert_eq!(h.rt.state.composer_files.len(), 1);
}
