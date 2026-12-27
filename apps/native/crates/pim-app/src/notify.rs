//! Desktop notifications for what happens while the window is not in front: a reply, an approval waiting.
//! On macOS, uses UNUserNotificationCenter natively so banners show Pim app icon and clicking one
//! activates Pim and opens the exact chat. On Linux, falls back to notify-send.

#[cfg(not(any(target_os = "macos", mobile)))]
use std::process::{Command, Stdio};
use std::sync::Arc;

/// Shows a notification: its title, its body, and an optional chat id to open when clicked.
pub type Notifier = Arc<dyn Fn(&str, &str, Option<&str>) + Send + Sync>;

/// A line fit for a notification: one line, no control characters, at most 80 characters.
pub fn clean(text: &str) -> String {
    let line: String = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let line = line.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= 80 { line } else { format!("{}…", line.chars().take(79).collect::<String>().trim_end()) }
}

/// The arguments the Linux helper is run with.
#[allow(dead_code)]
pub fn helper_command(title: &str, body: &str) -> Option<(&'static str, Vec<String>)> {
    let (title, body) = (clean(title), clean(body));
    Some(("notify-send", vec!["--app-name=Pim".into(), "--".into(), title, body]))
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{CStr, CString, c_char};
    use std::sync::{Arc, OnceLock};

    type ClickHandler = Arc<dyn Fn(String) + Send + Sync>;
    static CLICK_HANDLER: OnceLock<ClickHandler> = OnceLock::new();

    unsafe extern "C" {
        fn pim_macos_notify_init(on_click: extern "C" fn(*const c_char));
        fn pim_macos_notify_send(title: *const c_char, body: *const c_char, chat_id: *const c_char);
        fn pim_macos_hide_app();
        fn pim_macos_clipboard_image_png(out_ptr: *mut *mut u8, out_len: *mut usize) -> i32;
        fn pim_macos_clipboard_free(ptr: *mut u8);
        fn pim_macos_pick_files(out_ptr: *mut *mut u8) -> usize;
        fn pim_macos_pick_files_free(ptr: *mut u8);
    }

    extern "C" fn on_notification_click(raw: *const c_char) {
        let chat_id = if raw.is_null() { String::new() } else { unsafe { CStr::from_ptr(raw) }.to_string_lossy().into_owned() };
        if let Some(handler) = CLICK_HANDLER.get() {
            handler(chat_id);
        }
    }

    pub fn init(on_open_chat: ClickHandler) {
        let _ = CLICK_HANDLER.set(on_open_chat);
        unsafe { pim_macos_notify_init(on_notification_click) };
    }

    pub fn send(title: &str, body: &str, chat_id: Option<&str>) {
        let Ok(c_title) = CString::new(title) else { return };
        let Ok(c_body) = CString::new(body) else { return };
        let c_chat = chat_id.and_then(|id| CString::new(id).ok());
        let chat_ptr = c_chat.as_ref().map_or(std::ptr::null(), |s| s.as_ptr());
        unsafe { pim_macos_notify_send(c_title.as_ptr(), c_body.as_ptr(), chat_ptr) };
    }

    pub fn hide_app() {
        unsafe { pim_macos_hide_app() };
    }

    pub fn clipboard_image_png() -> Option<Vec<u8>> {
        let mut ptr: *mut u8 = std::ptr::null_mut();
        let mut len: usize = 0;
        let ok = unsafe { pim_macos_clipboard_image_png(&mut ptr, &mut len) };
        if ok == 0 || ptr.is_null() || len == 0 {
            return None;
        }
        let bytes = unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec();
        unsafe { pim_macos_clipboard_free(ptr) };
        Some(bytes)
    }

    pub fn pick_files() -> Vec<std::path::PathBuf> {
        let mut ptr: *mut u8 = std::ptr::null_mut();
        let len = unsafe { pim_macos_pick_files(&mut ptr) };
        if ptr.is_null() || len == 0 {
            return Vec::new();
        }
        let paths = super::paths_from_nul_delimited(unsafe { std::slice::from_raw_parts(ptr, len) });
        unsafe { pim_macos_pick_files_free(ptr) };
        paths
    }
}

/// The paths in a buffer of NUL-terminated UTF-8 strings, as the file panel hands them over.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn paths_from_nul_delimited(bytes: &[u8]) -> Vec<std::path::PathBuf> {
    bytes.split(|b| *b == 0).filter(|p| !p.is_empty()).filter_map(|p| std::str::from_utf8(p).ok()).map(std::path::PathBuf::from).collect()
}

/// Hides the app window on macOS (used for --background LaunchAgent startup).
pub fn hide_app() {
    #[cfg(target_os = "macos")]
    macos::hide_app();
}

/// The notifier the app uses: native UNUserNotificationCenter on macOS (with click-to-open-chat),
/// notify-send on other desktops, and nothing yet on a phone.
pub fn system_notifier(on_open_chat: Arc<dyn Fn(String) + Send + Sync>) -> Notifier {
    #[cfg(target_os = "macos")]
    {
        macos::init(on_open_chat);
        Arc::new(|title, body, chat_id| {
            let (title, body) = (clean(title), clean(body));
            macos::send(&title, &body, chat_id);
        })
    }
    #[cfg(mobile)]
    {
        let _ = on_open_chat;
        Arc::new(|_, _, _| {})
    }
    #[cfg(not(any(target_os = "macos", mobile)))]
    {
        let _ = on_open_chat;
        Arc::new(|title, body, _chat_id| {
            let Some((program, args)) = helper_command(title, body) else { return };
            let Ok(mut child) = Command::new(program).args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() else { return };
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        })
    }
}

/// Reads a PNG image from the system clipboard if one is present.
pub fn clipboard_image_png() -> Option<Vec<u8>> {
    #[cfg(target_os = "macos")]
    {
        macos::clipboard_image_png()
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

/// Asks the person for files with the Finder's open panel (macOS only; empty elsewhere and when cancelled). It blocks
/// until the panel closes, so it is called off the UI thread.
pub fn pick_files() -> Vec<std::path::PathBuf> {
    #[cfg(target_os = "macos")]
    {
        macos::pick_files()
    }
    #[cfg(not(target_os = "macos"))]
    {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_is_one_short_line_and_travels_as_arguments_not_as_script() {
        assert_eq!(clean("Ada\nreplied\t\u{7}now"), "Ada replied now");
        assert_eq!(clean(&"x".repeat(200)).chars().count(), 80);
        let (program, args) = helper_command("Pim", "has a new reply").unwrap();
        assert_eq!(program, "notify-send");
        assert_eq!(args.last().unwrap(), "has a new reply");
    }

    #[test]
    fn picked_paths_are_split_at_each_nul() {
        let paths = paths_from_nul_delimited("/tmp/a b.pdf\0/tmp/señal.glb\0".as_bytes());
        assert_eq!(paths, [std::path::PathBuf::from("/tmp/a b.pdf"), "/tmp/señal.glb".into()]);
        assert!(paths_from_nul_delimited(b"").is_empty());
    }
}
