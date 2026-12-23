//! The web view a Canvas web app or HTML file is shown in.
//!
//! On macOS it is a `WKWebView` inside a [`NativeView`] that the Canvas places with `El::native_view`. Rune sizes it,
//! cuts out whatever is painted above it (the PiP chat, popovers, scrims) and commits both in the same transaction as
//! the frame, so a dragged PiP and the hole for it never disagree. Do not move or mask the web view from here: anything
//! that bypasses the frame lags behind it. On other platforms and in headless tests, the calls are no-ops.

use std::sync::Mutex;

use rune::NativeView;

/// What the web view shows: an address, or else the page itself.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WebContent<'a> {
    pub url: Option<&'a str>,
    pub html: Option<&'a str>,
    /// Loads the same content again when it changes.
    pub reload_seq: u64,
}

/// What was last loaded, so a frame that changes nothing loads nothing.
type Loaded = (Option<String>, Option<String>, u64);

static LOADED: Mutex<Option<Loaded>> = Mutex::new(None);

#[cfg(target_os = "macos")]
mod ffi {
    use std::ffi::{c_char, c_void};

    unsafe extern "C" {
        pub fn pim_macos_webview_load(host: *mut c_void, url: *const c_char, html: *const c_char);
        pub fn pim_macos_webview_clear();
    }
}

/// Shows `content` in `host`, loading it if it is not what is already there. Call it from the view function, which runs
/// on the main thread.
#[cfg(target_os = "macos")]
pub fn show(host: &NativeView, content: WebContent) {
    use std::ffi::CString;

    use rune::raw_window_handle::{HasWindowHandle, RawWindowHandle};

    // Unbacked in headless tests: there is no view to load into.
    let Ok(handle) = host.window_handle() else { return };
    let RawWindowHandle::AppKit(appkit) = handle.as_raw() else { return };
    let Ok(mut loaded) = LOADED.lock() else { return };
    let next = (content.url.map(str::to_string), content.html.map(str::to_string), content.reload_seq);
    if loaded.as_ref() == Some(&next) {
        return;
    }
    let url = content.url.and_then(|s| CString::new(s).ok());
    let html = content.html.and_then(|s| CString::new(s).ok());
    // SAFETY: `ns_view` is the live container `host` owns, and this is the main thread.
    unsafe {
        ffi::pim_macos_webview_load(
            appkit.ns_view.as_ptr(),
            url.as_ref().map_or(std::ptr::null(), |c| c.as_ptr()),
            html.as_ref().map_or(std::ptr::null(), |c| c.as_ptr()),
        );
    }
    *loaded = Some(next);
}

#[cfg(not(target_os = "macos"))]
pub fn show(_host: &NativeView, _content: WebContent) {}

/// Unloads the page, so an app that was closed stops running.
pub fn clear() {
    let Ok(mut loaded) = LOADED.lock() else { return };
    if loaded.take().is_none() {
        return;
    }
    // SAFETY: something was loaded, so this is the app's main thread, where `show` ran.
    #[cfg(target_os = "macos")]
    unsafe {
        ffi::pim_macos_webview_clear();
    }
}
