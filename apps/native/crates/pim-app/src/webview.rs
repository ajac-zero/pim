//! Native embedded WebView host for static Canvas web apps and HTML files.
//!
//! On macOS, mounts a `WKWebView` subview aligned to the Canvas inset card and punches a masked,
//! hit-test-transparent cutout for the floating PiP chat popup so Rune's popup stays visible and
//! interactive above live WebGL/HTML apps. On non-macOS or headless runs, all calls are no-ops.

use std::sync::Mutex;

#[derive(Debug, Clone, PartialEq)]
pub struct WebViewRect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub radius: f32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WebViewState {
    pub frame: WebViewRect,
    pub excluded: Option<WebViewRect>,
    pub url: Option<String>,
    pub html: Option<String>,
    pub reload_seq: u64,
}

static LAST: Mutex<Option<Option<WebViewState>>> = Mutex::new(None);

#[cfg(target_os = "macos")]
mod ffi {
    use std::ffi::c_char;

    unsafe extern "C" {
        pub fn pim_macos_webview_hide(clear_content: i32);
        pub fn pim_macos_webview_sync(
            visible: i32,
            x: f64,
            y: f64,
            w: f64,
            h: f64,
            corner_r: f64,
            has_excl: i32,
            ex: f64,
            ey: f64,
            ew: f64,
            eh: f64,
            er: f64,
            url: *const c_char,
            html: *const c_char,
            reload_seq: u64,
        );
    }
}

pub fn sync(state: Option<WebViewState>, clear_on_hide: bool) {
    let Ok(mut guard) = LAST.lock() else { return };
    if guard.as_ref() == Some(&state) {
        return;
    }
    *guard = Some(state.clone());
    drop(guard);

    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        match state {
            None => unsafe {
                ffi::pim_macos_webview_hide(if clear_on_hide { 1 } else { 0 });
            },
            Some(st) => {
                let url_c = st.url.as_deref().and_then(|s| CString::new(s).ok());
                let html_c = st.html.as_deref().and_then(|s| CString::new(s).ok());
                let (has_excl, ex, ey, ew, eh, er) = match st.excluded {
                    Some(r) => (1, r.x as f64, r.y as f64, r.w as f64, r.h as f64, r.radius as f64),
                    None => (0, 0.0, 0.0, 0.0, 0.0, 0.0),
                };
                unsafe {
                    ffi::pim_macos_webview_sync(
                        1,
                        st.frame.x as f64,
                        st.frame.y as f64,
                        st.frame.w as f64,
                        st.frame.h as f64,
                        st.frame.radius as f64,
                        has_excl,
                        ex,
                        ey,
                        ew,
                        eh,
                        er,
                        url_c.as_ref().map_or(std::ptr::null(), |c| c.as_ptr()),
                        html_c.as_ref().map_or(std::ptr::null(), |c| c.as_ptr()),
                        st.reload_seq,
                    );
                }
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    let _ = (state, clear_on_hide);
}

pub fn hide(clear_content: bool) {
    sync(None, clear_content);
}
