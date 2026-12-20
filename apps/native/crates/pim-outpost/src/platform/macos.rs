//! macOS: the Keychain store for this device's credentials, the system's permission checks (Screen Recording, Accessibility) with a
//! link to the System Settings pane that grants each, and the desktop: a screenshot of the main display through CoreGraphics, a
//! window's accessibility tree through `AXUIElement`, and mouse and keyboard input through `CGEvent`.
//!
//! Input goes only where it was aimed. Every click, scroll and key names the app it is for (`pid` or `window_id`, or an element of a
//! tree just read), and before the event is posted the top window under the point, or the frontmost app for keys, is checked to be
//! that app's. A modifier the engine holds down is let go when the call ends, however it ends, including by Stop.
//!
//! Everything that does not need the system (key names, how a screenshot's pixels map to points, how a tree is written out) is in
//! `desktop` and tested everywhere; this file is the thin part that calls the system.

use std::collections::VecDeque;
use std::ffi::c_void;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use core_foundation::base::{CFType, TCFType};
use core_foundation::string::CFString;
use core_foundation_sys::array::{CFArrayGetCount, CFArrayGetValueAtIndex, CFArrayRef};
use core_foundation_sys::base::{CFGetTypeID, CFRelease, CFTypeRef};
use core_foundation_sys::data::{CFDataGetBytePtr, CFDataGetLength, CFDataRef};
use core_foundation_sys::dictionary::{CFDictionaryGetValue, CFDictionaryRef};
use core_foundation_sys::number::{CFNumberGetTypeID, CFNumberGetValue, CFNumberRef, kCFNumberFloat64Type, kCFNumberSInt64Type};
use core_foundation_sys::string::{CFStringGetTypeID, CFStringRef};
use pim_client::{Error, Result};
use serde_json::Value;

use super::{Desktop, Platform, SettingsPane, driver_screenshot, driver_text};
use crate::control::{CancelToken, OsKind, Permissions};
use crate::credentials::{DeviceCredentials, DeviceStore};
use crate::desktop::{self, Element, Modifier, ScreenMap};
use crate::error::{CallError, CallResult};

// ---- the system's own functions ----

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct CGPoint {
    x: f64,
    y: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct CGSize {
    width: f64,
    height: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct CGRect {
    origin: CGPoint,
    size: CGSize,
}

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGMainDisplayID() -> u32;
    fn CGDisplayBounds(display: u32) -> CGRect;
    fn CGDisplayCreateImage(display: u32) -> *mut c_void;
    fn CGImageGetWidth(image: *mut c_void) -> usize;
    fn CGImageGetHeight(image: *mut c_void) -> usize;
    fn CGImageGetBytesPerRow(image: *mut c_void) -> usize;
    fn CGImageGetBitsPerPixel(image: *mut c_void) -> usize;
    fn CGImageGetBitmapInfo(image: *mut c_void) -> u32;
    fn CGImageGetDataProvider(image: *mut c_void) -> *mut c_void;
    fn CGDataProviderCopyData(provider: *mut c_void) -> CFDataRef;
    fn CGImageRelease(image: *mut c_void);
    fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> CFArrayRef;
    fn CGEventCreateMouseEvent(source: *mut c_void, kind: u32, position: CGPoint, button: u32) -> *mut c_void;
    fn CGEventCreateKeyboardEvent(source: *mut c_void, key: u16, down: bool) -> *mut c_void;
    fn CGEventKeyboardSetUnicodeString(event: *mut c_void, length: usize, text: *const u16);
    fn CGEventSetFlags(event: *mut c_void, flags: u64);
    fn CGEventSetIntegerValueField(event: *mut c_void, field: u32, value: i64);
    fn CGEventCreateScrollWheelEvent2(source: *mut c_void, units: u32, count: u32, wheel1: i32, wheel2: i32, wheel3: i32) -> *mut c_void;
    fn CGEventPost(tap: u32, event: *mut c_void);

    fn AXIsProcessTrusted() -> bool;
    fn AXUIElementCreateApplication(pid: i32) -> CFTypeRef;
    fn AXUIElementCopyAttributeValue(element: CFTypeRef, attribute: CFStringRef, value: *mut CFTypeRef) -> i32;
    fn AXUIElementSetAttributeValue(element: CFTypeRef, attribute: CFStringRef, value: CFTypeRef) -> i32;
    fn AXValueGetValue(value: CFTypeRef, kind: u32, out: *mut c_void) -> bool;
}

const WINDOW_ON_SCREEN_ONLY: u32 = 1;
const WINDOW_EXCLUDE_DESKTOP: u32 = 16;
const HID_EVENT_TAP: u32 = 0;
const MOUSE_LEFT_DOWN: u32 = 1;
const MOUSE_LEFT_UP: u32 = 2;
const MOUSE_RIGHT_DOWN: u32 = 3;
const MOUSE_RIGHT_UP: u32 = 4;
const MOUSE_MOVED: u32 = 5;
const MOUSE_CLICK_STATE: u32 = 1;
const AX_VALUE_POINT: u32 = 1;
const AX_VALUE_SIZE: u32 = 2;
/// A picture of the screen is at most this many pixels on its longer side.
const MAX_SCREENSHOT_SIDE: u32 = 1600;
const MAX_ELEMENTS: usize = 800;
const MAX_DEPTH: usize = 8;
const SNAPSHOTS_KEPT: usize = 8;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ---- reading what the system answers in ----

fn cf_str(key: &str) -> CFString {
    CFString::new(key)
}

unsafe fn dict_get(dict: CFDictionaryRef, key: &str) -> CFTypeRef {
    let key = cf_str(key);
    unsafe { CFDictionaryGetValue(dict, key.as_concrete_TypeRef() as *const c_void) as CFTypeRef }
}

unsafe fn as_string(value: CFTypeRef) -> Option<String> {
    if value.is_null() || unsafe { CFGetTypeID(value) } != unsafe { CFStringGetTypeID() } {
        return None;
    }
    Some(unsafe { CFString::wrap_under_get_rule(value as CFStringRef) }.to_string())
}

unsafe fn as_i64(value: CFTypeRef) -> Option<i64> {
    if value.is_null() || unsafe { CFGetTypeID(value) } != unsafe { CFNumberGetTypeID() } {
        return None;
    }
    let mut out: i64 = 0;
    unsafe { CFNumberGetValue(value as CFNumberRef, kCFNumberSInt64Type, &mut out as *mut i64 as *mut c_void) }.then_some(out)
}

unsafe fn as_f64(value: CFTypeRef) -> Option<f64> {
    if value.is_null() || unsafe { CFGetTypeID(value) } != unsafe { CFNumberGetTypeID() } {
        return None;
    }
    let mut out: f64 = 0.0;
    unsafe { CFNumberGetValue(value as CFNumberRef, kCFNumberFloat64Type, &mut out as *mut f64 as *mut c_void) }.then_some(out)
}

/// One window of the screen, front to back as the system lists them.
#[derive(Debug, Clone, PartialEq)]
pub struct WindowInfo {
    pub pid: i32,
    pub owner: String,
    pub title: String,
    pub id: i64,
    pub layer: i64,
    /// x, y, width, height in points.
    pub bounds: (f64, f64, f64, f64),
}

impl WindowInfo {
    fn contains(&self, x: f64, y: f64) -> bool {
        let (bx, by, bw, bh) = self.bounds;
        x >= bx && y >= by && x < bx + bw && y < by + bh
    }
}

/// The windows on the screen, front to back.
pub fn windows() -> Vec<WindowInfo> {
    let mut out = Vec::new();
    unsafe {
        let list = CGWindowListCopyWindowInfo(WINDOW_ON_SCREEN_ONLY | WINDOW_EXCLUDE_DESKTOP, 0);
        if list.is_null() {
            return out;
        }
        for i in 0..CFArrayGetCount(list) {
            let dict = CFArrayGetValueAtIndex(list, i) as CFDictionaryRef;
            if dict.is_null() {
                continue;
            }
            let bounds = dict_get(dict, "kCGWindowBounds") as CFDictionaryRef;
            let number = |key: &str| if bounds.is_null() { 0.0 } else { as_f64(dict_get(bounds, key)).unwrap_or(0.0) };
            let Some(pid) = as_i64(dict_get(dict, "kCGWindowOwnerPID")) else { continue };
            out.push(WindowInfo {
                pid: pid as i32,
                owner: as_string(dict_get(dict, "kCGWindowOwnerName")).unwrap_or_default(),
                title: as_string(dict_get(dict, "kCGWindowName")).unwrap_or_default(),
                id: as_i64(dict_get(dict, "kCGWindowNumber")).unwrap_or(0),
                layer: as_i64(dict_get(dict, "kCGWindowLayer")).unwrap_or(0),
                bounds: (number("X"), number("Y"), number("Width"), number("Height")),
            });
        }
        CFRelease(list as CFTypeRef);
    }
    out
}

/// The app whose window is at the front of the ordinary windows.
pub fn frontmost_pid() -> Option<i32> {
    windows().into_iter().find(|w| w.layer == 0 && w.bounds.2 > 1.0 && w.bounds.3 > 1.0).map(|w| w.pid)
}

/// The window on top at a point of the screen (menu bar and dock are other layers and do not count).
fn window_at(x: f64, y: f64) -> Option<WindowInfo> {
    windows().into_iter().find(|w| w.layer == 0 && w.contains(x, y))
}

// ---- permissions, the Keychain ----

pub struct MacPlatform {
    home: PathBuf,
    desktop: Arc<MacDesktop>,
}

impl MacPlatform {
    pub fn new() -> MacPlatform {
        MacPlatform { home: std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default(), desktop: Arc::new(MacDesktop::new()) }
    }
}

impl Default for MacPlatform {
    fn default() -> Self {
        Self::new()
    }
}

impl Platform for MacPlatform {
    fn os(&self) -> OsKind {
        OsKind::Macos
    }

    /// Looks without asking: neither check puts a prompt in front of the person. App Management has no check that does not ask, and
    /// nothing here needs it.
    fn permissions(&self) -> Permissions {
        Permissions {
            screen_recording: unsafe { CGPreflightScreenCaptureAccess() },
            accessibility: unsafe { AXIsProcessTrusted() },
            app_management: true,
            chrome_path: super::chrome_for(OsKind::Macos, &self.home),
        }
    }

    fn open_settings(&self, pane: SettingsPane) -> std::result::Result<(), String> {
        let status = Command::new("/usr/bin/open").arg(pane.url()).status().map_err(|e| e.to_string())?;
        status.success().then_some(()).ok_or_else(|| format!("open exited with {status}"))
    }

    fn desktop(&self) -> Option<Arc<dyn Desktop>> {
        Some(self.desktop.clone())
    }
}

const KEYCHAIN_SERVICE: &str = "dev.pim.native.outpost";
const KEYCHAIN_ACCOUNT: &str = "device";
/// errSecItemNotFound
const ITEM_NOT_FOUND: i32 = -25300;

/// This device's credentials as one generic password in the login Keychain.
pub struct KeychainDeviceStore;

impl DeviceStore for KeychainDeviceStore {
    fn load(&self) -> Result<Option<DeviceCredentials>> {
        match security_framework::passwords::get_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
            Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|e| Error::Store(format!("The Keychain item is not readable: {e}"))),
            Err(e) if e.code() == ITEM_NOT_FOUND => Ok(None),
            Err(e) => Err(Error::Store(format!("Keychain: {e}"))),
        }
    }

    fn save(&self, credentials: &DeviceCredentials) -> Result<()> {
        let bytes = serde_json::to_vec(credentials)?;
        security_framework::passwords::set_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, &bytes).map_err(|e| Error::Store(format!("Keychain: {e}")))
    }

    fn delete(&self) -> Result<()> {
        match security_framework::passwords::delete_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == ITEM_NOT_FOUND => Ok(()),
            Err(e) => Err(Error::Store(format!("Keychain: {e}"))),
        }
    }
}

// ---- the desktop ----

/// A retained accessibility element, kept so a later call can act on the one the agent was shown.
struct AxRef(CFType);

// An `AXUIElementRef` is a reference-counted object the system lets any thread use.
unsafe impl Send for AxRef {}

/// An element of a snapshot: the app it is in, its centre on the screen when it has one, and a handle to act on it.
type ElementRef = (i32, Option<(f64, f64)>, CFType);

struct Snapshot {
    id: u64,
    pid: i32,
    elements: Vec<Element>,
    handles: Vec<AxRef>,
}

#[derive(Default)]
struct State {
    next_snapshot: u64,
    snapshots: VecDeque<Snapshot>,
    /// How the last screenshot maps to points, so a place in the picture can be turned into a place on the screen.
    screen: Option<ScreenMap>,
}

pub struct MacDesktop {
    state: Mutex<State>,
}

impl MacDesktop {
    pub fn new() -> MacDesktop {
        MacDesktop { state: Mutex::new(State::default()) }
    }

    fn require_screen_recording() -> CallResult<()> {
        if unsafe { CGPreflightScreenCaptureAccess() } {
            Ok(())
        } else {
            Err(CallError::new("EACCES", "Screen Recording permission is needed in System Settings"))
        }
    }

    fn require_accessibility() -> CallResult<()> {
        if unsafe { AXIsProcessTrusted() } { Ok(()) } else { Err(CallError::new("EACCES", "Accessibility permission is needed in System Settings")) }
    }

    // ---- looking ----

    /// A PNG of the main display, at most 1600 pixels on its longer side, and how its pixels map to points.
    fn screenshot(&self) -> CallResult<(Vec<u8>, ScreenMap)> {
        Self::require_screen_recording()?;
        unsafe {
            let display = CGMainDisplayID();
            let bounds = CGDisplayBounds(display);
            let image = CGDisplayCreateImage(display);
            if image.is_null() {
                return Err(CallError::plain("The screen could not be captured"));
            }
            let (width, height, stride, bits, info) =
                (CGImageGetWidth(image), CGImageGetHeight(image), CGImageGetBytesPerRow(image), CGImageGetBitsPerPixel(image), CGImageGetBitmapInfo(image));
            let provider = CGImageGetDataProvider(image);
            let data = if provider.is_null() { std::ptr::null() } else { CGDataProviderCopyData(provider) };
            let outcome = if data.is_null() {
                Err(CallError::plain("The screen's pixels could not be read"))
            } else if bits != 32 || (info & 0x7000) != 0x2000 {
                // Only the layout the display gives (32 bits, little-endian BGRA) is read; anything else is said, not guessed at.
                Err(CallError::plain("The screen is in a pixel format this computer does not read"))
            } else {
                let bytes = std::slice::from_raw_parts(CFDataGetBytePtr(data), CFDataGetLength(data) as usize);
                let factor = desktop::shrink_factor(width as u32, height as u32, MAX_SCREENSHOT_SIDE) as usize;
                desktop::bgra_to_rgba(bytes, width, height, stride, factor)
                    .ok_or_else(|| CallError::plain("The screen's pixels were not in the shape expected"))
                    .and_then(|(rgba, w, h)| {
                        desktop::encode_png(&rgba, w, h).map_err(CallError::plain).map(|png| {
                            (
                                png,
                                ScreenMap {
                                    image_width: w,
                                    image_height: h,
                                    origin_x: bounds.origin.x,
                                    origin_y: bounds.origin.y,
                                    points_width: bounds.size.width,
                                    points_height: bounds.size.height,
                                },
                            )
                        })
                    })
            };
            if !data.is_null() {
                CFRelease(data as CFTypeRef);
            }
            CGImageRelease(image);
            outcome
        }
    }

    fn desktop_state(&self) -> CallResult<Value> {
        let (png, map) = self.screenshot()?;
        lock(&self.state).screen = Some(map);
        let mut text = format!(
            "Screen {}x{} points, shown as a {}x{} picture. Give x and y as pixels of this picture.\nWindows, front to back:",
            map.points_width.round(),
            map.points_height.round(),
            map.image_width,
            map.image_height
        );
        for w in windows().into_iter().filter(|w| w.layer == 0 && w.bounds.2 > 1.0 && w.bounds.3 > 1.0) {
            let (x, y) = (
                (w.bounds.0 - map.origin_x) * map.image_width as f64 / map.points_width,
                (w.bounds.1 - map.origin_y) * map.image_height as f64 / map.points_height,
            );
            let (width, height) = (w.bounds.2 * map.image_width as f64 / map.points_width, w.bounds.3 * map.image_height as f64 / map.points_height);
            text.push_str(&format!("\n- pid {} {} window {} \"{}\" @ {:.0},{:.0} {:.0}x{:.0}", w.pid, w.owner, w.id, w.title, x, y, width, height));
        }
        Ok(driver_screenshot(text, &png))
    }

    fn list_apps(&self) -> Value {
        let mut seen = Vec::new();
        let mut lines = Vec::new();
        for w in windows().into_iter().filter(|w| w.layer == 0) {
            if !seen.contains(&w.pid) {
                seen.push(w.pid);
                lines.push(format!("pid {} {}", w.pid, w.owner));
            }
        }
        driver_text(if lines.is_empty() { "No app has a window on the screen.".to_string() } else { lines.join("\n") }, false)
    }

    // ---- the accessibility tree ----

    unsafe fn attribute(element: CFTypeRef, name: &str) -> Option<CFType> {
        let mut out: CFTypeRef = std::ptr::null();
        let status = unsafe { AXUIElementCopyAttributeValue(element, cf_str(name).as_concrete_TypeRef(), &mut out) };
        (status == 0 && !out.is_null()).then(|| unsafe { CFType::wrap_under_create_rule(out) })
    }

    unsafe fn describe(element: CFTypeRef, depth: usize) -> Element {
        let text = |name: &str| unsafe { Self::attribute(element, name) }.and_then(|v| unsafe { as_string(v.as_CFTypeRef()) }).unwrap_or_default();
        let value = unsafe { Self::attribute(element, "AXValue") }
            .and_then(|v| unsafe { as_string(v.as_CFTypeRef()).or_else(|| as_f64(v.as_CFTypeRef()).map(|n| n.to_string())) })
            .unwrap_or_default();
        let mut title = text("AXTitle");
        if title.is_empty() {
            title = text("AXDescription");
        }
        let point = unsafe { Self::attribute(element, "AXPosition") }.and_then(|v| {
            let mut p = CGPoint::default();
            unsafe { AXValueGetValue(v.as_CFTypeRef(), AX_VALUE_POINT, &mut p as *mut CGPoint as *mut c_void) }.then_some(p)
        });
        let size = unsafe { Self::attribute(element, "AXSize") }.and_then(|v| {
            let mut s = CGSize::default();
            unsafe { AXValueGetValue(v.as_CFTypeRef(), AX_VALUE_SIZE, &mut s as *mut CGSize as *mut c_void) }.then_some(s)
        });
        Element { role: text("AXRole"), title, value, frame: point.zip(size).map(|(p, s)| (p.x, p.y, s.width, s.height)), depth }
    }

    unsafe fn walk(element: CFTypeRef, depth: usize, elements: &mut Vec<Element>, handles: &mut Vec<AxRef>, cancel: &CancelToken) {
        if elements.len() >= MAX_ELEMENTS || depth > MAX_DEPTH || cancel.is_cancelled() {
            return;
        }
        elements.push(unsafe { Self::describe(element, depth) });
        handles.push(AxRef(unsafe { CFType::wrap_under_get_rule(element) }));
        let Some(children) = (unsafe { Self::attribute(element, "AXChildren") }) else { return };
        let array = children.as_CFTypeRef() as CFArrayRef;
        for i in 0..unsafe { CFArrayGetCount(array) } {
            unsafe { Self::walk(CFArrayGetValueAtIndex(array, i), depth + 1, elements, handles, cancel) };
        }
    }

    fn window_state(&self, args: &Value, cancel: &CancelToken) -> CallResult<Value> {
        Self::require_accessibility()?;
        let pid = args.get("pid").and_then(Value::as_i64).ok_or_else(|| CallError::invalid("pid must name an app, as list_apps shows it"))? as i32;
        let (mut elements, mut handles) = (Vec::new(), Vec::new());
        unsafe {
            let app = AXUIElementCreateApplication(pid);
            if app.is_null() {
                return Err(CallError::plain(format!("There is no app with pid {pid}")));
            }
            let app = CFType::wrap_under_create_rule(app);
            // The windows of the app, not the app's whole menu bar and extras.
            match Self::attribute(app.as_CFTypeRef(), "AXWindows") {
                Some(list) => {
                    let array = list.as_CFTypeRef() as CFArrayRef;
                    for i in 0..CFArrayGetCount(array) {
                        Self::walk(CFArrayGetValueAtIndex(array, i), 0, &mut elements, &mut handles, cancel);
                    }
                }
                None => return Err(CallError::plain(format!("The app with pid {pid} has no windows that can be read"))),
            }
        }
        let query = args.get("query").and_then(Value::as_str);
        let mut state = lock(&self.state);
        state.next_snapshot += 1;
        let id = state.next_snapshot;
        let text = format!("snapshot {id}, pid {pid}; an element's token is \"{id}:N\" for its number N\n{}", desktop::describe_elements(&elements, query));
        state.snapshots.push_back(Snapshot { id, pid, elements, handles });
        while state.snapshots.len() > SNAPSHOTS_KEPT {
            state.snapshots.pop_front();
        }
        Ok(driver_text(text, false))
    }

    /// The element a token names, as its app, its centre on the screen and a handle to act on it.
    fn element(&self, token: &str) -> CallResult<ElementRef> {
        let (snapshot, number) =
            desktop::parse_token(token).ok_or_else(|| CallError::invalid(format!("{token} is not an element token; read the window again")))?;
        let state = lock(&self.state);
        let snap = state
            .snapshots
            .iter()
            .find(|s| s.id == snapshot)
            .ok_or_else(|| CallError::invalid("That element is from a window read that is no longer kept; read the window again"))?;
        let element = snap.elements.get(number - 1).ok_or_else(|| CallError::invalid(format!("There is no element {number} in snapshot {snapshot}")))?;
        Ok((snap.pid, element.centre(), snap.handles[number - 1].0.clone()))
    }

    // ---- aiming ----

    /// The app an input is for: named by `pid` or by the window it is in.
    fn target_pid(args: &Value) -> CallResult<i32> {
        if let Some(pid) = args.get("pid").and_then(Value::as_i64) {
            return Ok(pid as i32);
        }
        if let Some(id) = args.get("window_id").and_then(Value::as_i64) {
            return windows()
                .into_iter()
                .find(|w| w.id == id)
                .map(|w| w.pid)
                .ok_or_else(|| CallError::invalid(format!("There is no window {id} on the screen")));
        }
        Err(CallError::invalid("Name the app the input is for with pid or window_id, so it goes where you meant. list_apps shows them."))
    }

    /// Checks that a mouse event at a point would land in the app's own window.
    fn verify_point(pid: i32, window_id: Option<i64>, x: f64, y: f64) -> CallResult<()> {
        match window_at(x, y) {
            Some(w) if w.pid == pid && window_id.is_none_or(|id| id == w.id) => Ok(()),
            Some(w) => Err(CallError::new(
                "ETARGET",
                format!("That point is in {}'s window, not the one you named, so nothing was clicked. Look at the screen again.", w.owner),
            )),
            None => Err(CallError::new("ETARGET", "No window is at that point, so nothing was clicked.")),
        }
    }

    /// Checks that keys would go to the app, bringing it forward first when it is not.
    fn verify_frontmost(pid: i32) -> CallResult<()> {
        if frontmost_pid() == Some(pid) {
            return Ok(());
        }
        unsafe {
            let app = AXUIElementCreateApplication(pid);
            if !app.is_null() {
                let app = CFType::wrap_under_create_rule(app);
                AXUIElementSetAttributeValue(
                    app.as_CFTypeRef(),
                    cf_str("AXFrontmost").as_concrete_TypeRef(),
                    core_foundation_sys::number::kCFBooleanTrue as CFTypeRef,
                );
            }
        }
        for _ in 0..10 {
            std::thread::sleep(Duration::from_millis(50));
            if frontmost_pid() == Some(pid) {
                return Ok(());
            }
        }
        Err(CallError::new("ETARGET", "That app is not in front, so the keys would have gone to another app and nothing was typed."))
    }

    /// A place on the screen, from the picture's pixels or an element, with the app it must belong to.
    fn place(&self, args: &Value) -> CallResult<(f64, f64, i32)> {
        if let Some(token) = args.get("element_token").and_then(Value::as_str) {
            let (pid, centre, _) = self.element(token)?;
            let (x, y) = centre.ok_or_else(|| CallError::invalid("That element has no place on the screen"))?;
            return Ok((x, y, pid));
        }
        let (px, py) = (desktop::number(args, "x")?, desktop::number(args, "y")?);
        let map =
            lock(&self.state).screen.ok_or_else(|| CallError::invalid("Look at the screen first (get_desktop_state): x and y are pixels of that picture"))?;
        let (x, y) =
            map.to_point(px, py).ok_or_else(|| CallError::invalid(format!("{px},{py} is outside the {}x{} picture", map.image_width, map.image_height)))?;
        Ok((x, y, Self::target_pid(args)?))
    }

    // ---- posting events ----

    fn post_mouse(kind: u32, x: f64, y: f64, button: u32, click_state: i64) {
        unsafe {
            let event = CGEventCreateMouseEvent(std::ptr::null_mut(), kind, CGPoint { x, y }, button);
            if event.is_null() {
                return;
            }
            if click_state > 0 {
                CGEventSetIntegerValueField(event, MOUSE_CLICK_STATE, click_state);
            }
            CGEventPost(HID_EVENT_TAP, event);
            CFRelease(event as CFTypeRef);
        }
    }

    fn post_key(code: u16, down: bool, flags: u64, text: Option<&[u16]>) {
        unsafe {
            let event = CGEventCreateKeyboardEvent(std::ptr::null_mut(), code, down);
            if event.is_null() {
                return;
            }
            CGEventSetFlags(event, flags);
            if let Some(text) = text {
                CGEventKeyboardSetUnicodeString(event, text.len(), text.as_ptr());
            }
            CGEventPost(HID_EVENT_TAP, event);
            CFRelease(event as CFTypeRef);
        }
    }

    fn click(&self, args: &Value, button: u32, count: i64, cancel: &CancelToken) -> CallResult<Value> {
        Self::require_accessibility()?;
        let (x, y, pid) = self.place(args)?;
        let window = args.get("window_id").and_then(Value::as_i64);
        Self::verify_point(pid, window, x, y)?;
        let (down, up) = if button == 0 { (MOUSE_LEFT_DOWN, MOUSE_LEFT_UP) } else { (MOUSE_RIGHT_DOWN, MOUSE_RIGHT_UP) };
        Self::post_mouse(MOUSE_MOVED, x, y, button, 0);
        for n in 1..=count {
            if cancel.is_cancelled() {
                return Err(CallError::cancelled("Stopped by user"));
            }
            // Between the two halves of a double click the window may have moved: it is checked again.
            Self::verify_point(pid, window, x, y)?;
            Self::post_mouse(down, x, y, button, n);
            std::thread::sleep(Duration::from_millis(20));
            Self::post_mouse(up, x, y, button, n);
            std::thread::sleep(Duration::from_millis(40));
        }
        Ok(driver_text(format!("Clicked at {x:.0},{y:.0} in pid {pid}."), false))
    }

    fn type_text(&self, args: &Value, cancel: &CancelToken) -> CallResult<Value> {
        Self::require_accessibility()?;
        let pid = Self::target_pid(args)?;
        let text = args.get("text").and_then(Value::as_str).ok_or_else(|| CallError::invalid("text must be what to type"))?;
        let units: Vec<u16> = text.encode_utf16().collect();
        let mut typed = 0;
        for chunk in units.chunks(16) {
            if cancel.is_cancelled() {
                return Err(CallError::cancelled(format!("Stopped by user after {typed} characters")));
            }
            // Every part is checked: a window that took focus mid-way gets none of the rest.
            Self::verify_frontmost(pid)?;
            Self::post_key(0, true, 0, Some(chunk));
            Self::post_key(0, false, 0, Some(chunk));
            typed += chunk.len();
            std::thread::sleep(Duration::from_millis(15));
        }
        Ok(driver_text(format!("Typed {} characters into pid {pid}.", text.chars().count()), false))
    }

    /// Presses a key with the modifiers held, and lets the modifiers go whatever happens in between.
    fn press(&self, keys: &[String], args: &Value, cancel: &CancelToken) -> CallResult<Value> {
        Self::require_accessibility()?;
        let pid = Self::target_pid(args)?;
        let chord = desktop::parse_chord(keys)?;
        Self::verify_frontmost(pid)?;
        let mut held = HeldModifiers::default();
        for modifier in &chord.modifiers {
            held.press(*modifier);
        }
        if cancel.is_cancelled() {
            return Err(CallError::cancelled("Stopped by user"));
        }
        Self::verify_frontmost(pid)?;
        Self::post_key(chord.key, true, chord.flags(), None);
        Self::post_key(chord.key, false, chord.flags(), None);
        drop(held);
        Ok(driver_text(format!("Pressed {} in pid {pid}.", keys.join("+")), false))
    }

    fn scroll(&self, args: &Value, cancel: &CancelToken) -> CallResult<Value> {
        Self::require_accessibility()?;
        let (x, y, pid) = self.place(args)?;
        Self::verify_point(pid, args.get("window_id").and_then(Value::as_i64), x, y)?;
        let amount = args.get("amount").and_then(Value::as_f64).unwrap_or(3.0).clamp(1.0, 50.0) as i32;
        let (dy, dx) = match args.get("direction").and_then(Value::as_str) {
            Some("up") => (amount, 0),
            Some("down") => (-amount, 0),
            Some("left") => (0, amount),
            Some("right") => (0, -amount),
            _ => return Err(CallError::invalid("direction must be up, down, left or right")),
        };
        if cancel.is_cancelled() {
            return Err(CallError::cancelled("Stopped by user"));
        }
        Self::post_mouse(MOUSE_MOVED, x, y, 0, 0);
        unsafe {
            let event = CGEventCreateScrollWheelEvent2(std::ptr::null_mut(), 1, 2, dy, dx, 0);
            if !event.is_null() {
                CGEventPost(HID_EVENT_TAP, event);
                CFRelease(event as CFTypeRef);
            }
        }
        Ok(driver_text(format!("Scrolled {} at {x:.0},{y:.0} in pid {pid}.", args["direction"].as_str().unwrap_or("")), false))
    }

    fn set_value(&self, args: &Value) -> CallResult<Value> {
        Self::require_accessibility()?;
        let token = args
            .get("element_token")
            .and_then(Value::as_str)
            .ok_or_else(|| CallError::invalid("element_token must name the element, as get_window_state shows it"))?;
        let value = args.get("value").and_then(Value::as_str).ok_or_else(|| CallError::invalid("value must be the text to put in it"))?;
        let (pid, _, element) = self.element(token)?;
        let status = unsafe { AXUIElementSetAttributeValue(element.as_CFTypeRef(), cf_str("AXValue").as_concrete_TypeRef(), cf_str(value).as_CFTypeRef()) };
        if status != 0 {
            return Err(CallError::plain(format!("That element does not take a value (accessibility error {status})")));
        }
        Ok(driver_text(format!("Set the value of {token} in pid {pid}."), false))
    }

    fn launch_app(&self, args: &Value) -> CallResult<Value> {
        let mut command = Command::new("/usr/bin/open");
        if args.get("foreground").and_then(Value::as_bool) == Some(false) {
            command.arg("-g");
        }
        match (args.get("name").and_then(Value::as_str), args.get("urls").and_then(Value::as_array)) {
            (Some(name), urls) => {
                command.args(["-a", name]);
                for url in urls.into_iter().flatten().filter_map(Value::as_str) {
                    command.arg(url);
                }
            }
            (None, Some(urls)) if !urls.is_empty() => {
                for url in urls.iter().filter_map(Value::as_str) {
                    command.arg(url);
                }
            }
            _ => return Err(CallError::invalid("launch_app needs a name or urls")),
        }
        let output = command.output().map_err(|e| CallError::plain(e.to_string()))?;
        if !output.status.success() {
            return Err(CallError::plain(String::from_utf8_lossy(&output.stderr).trim().to_string()));
        }
        std::thread::sleep(Duration::from_millis(500));
        Ok(driver_text("Opened.", false))
    }

    /// Force-quits one app of the screen by its pid, and nothing else.
    fn kill_app(&self, args: &Value) -> CallResult<Value> {
        let pid = args.get("pid").and_then(Value::as_i64).ok_or_else(|| CallError::invalid("pid must name the app to quit"))? as i32;
        if pid <= 1 || pid as u32 == std::process::id() || !windows().iter().any(|w| w.pid == pid) {
            return Err(CallError::invalid(format!("{pid} is not an app with a window on the screen")));
        }
        if unsafe { libc::kill(pid, libc::SIGKILL) } != 0 {
            return Err(CallError::io(&std::io::Error::last_os_error(), &pid.to_string()));
        }
        Ok(driver_text(format!("Force-quit pid {pid}."), false))
    }
}

impl Default for MacDesktop {
    fn default() -> Self {
        Self::new()
    }
}

/// The modifiers this engine is holding down. Dropping it lets every one go, so a call that ends early, or is stopped, never leaves a
/// key stuck for the person.
#[derive(Default)]
struct HeldModifiers {
    held: Vec<Modifier>,
}

impl HeldModifiers {
    fn flags(&self) -> u64 {
        self.held.iter().fold(0, |f, m| f | m.flag())
    }

    fn press(&mut self, modifier: Modifier) {
        self.held.push(modifier);
        MacDesktop::post_key(modifier.key_code(), true, self.flags(), None);
    }
}

impl Drop for HeldModifiers {
    fn drop(&mut self) {
        while let Some(modifier) = self.held.pop() {
            MacDesktop::post_key(modifier.key_code(), false, self.flags(), None);
        }
    }
}

impl Desktop for MacDesktop {
    fn call(&self, tool: &str, args: &Value, cancel: &CancelToken) -> CallResult<Value> {
        let keys = |args: &Value| -> Vec<String> {
            args.get("keys").and_then(Value::as_array).map(|k| k.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default()
        };
        match tool {
            "get_desktop_state" => self.desktop_state(),
            "list_apps" => Ok(self.list_apps()),
            "get_window_state" => self.window_state(args, cancel),
            "click" => self.click(args, 0, 1, cancel),
            "double_click" => self.click(args, 0, 2, cancel),
            "right_click" => self.click(args, 1, 1, cancel),
            "type_text" => self.type_text(args, cancel),
            "press_key" => {
                let key = args.get("key").and_then(Value::as_str).ok_or_else(|| CallError::invalid("key must be the key to press"))?;
                self.press(&[key.to_string()], args, cancel)
            }
            "hotkey" => self.press(&keys(args), args, cancel),
            "scroll" => self.scroll(args, cancel),
            "set_value" => self.set_value(args),
            "launch_app" => self.launch_app(args),
            "kill_app" => self.kill_app(args),
            other => Err(CallError::unsupported(format!("This computer has no desktop tool {other}."))),
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_window_contains_the_points_inside_its_bounds_and_not_its_far_edges() {
        let w = WindowInfo { pid: 1, owner: "A".into(), title: String::new(), id: 5, layer: 0, bounds: (10.0, 20.0, 100.0, 50.0) };
        assert!(w.contains(10.0, 20.0) && w.contains(109.9, 69.9));
        assert!(!w.contains(110.0, 30.0) && !w.contains(50.0, 70.0) && !w.contains(9.9, 30.0));
    }

    #[test]
    fn looking_never_prompts_and_never_panics() {
        let platform = MacPlatform::new();
        let _ = platform.permissions();
        let _ = windows();
        let _ = frontmost_pid();
    }

    #[test]
    fn input_for_nobody_in_particular_is_refused_before_anything_is_posted() {
        let desktop = MacDesktop::new();
        let cancel = CancelToken::new();
        // No app named, so there is nobody to check the point against.
        for tool in ["type_text", "press_key", "hotkey"] {
            let error = desktop.call(tool, &json!({ "text": "x", "key": "a", "keys": ["cmd", "a"] }), &cancel).unwrap_err();
            assert!(error.code.is_some(), "{tool}: {error}");
        }
        let error = desktop.call("click", &json!({ "x": 5, "y": 5 }), &cancel).unwrap_err();
        assert!(error.message.contains("Look at the screen first") || error.message.contains("Accessibility"), "{error}");
        assert_eq!(desktop.call("nonsense", &json!({}), &cancel).unwrap_err().code.as_deref(), Some("ENOSYS"));
    }

    #[test]
    fn an_app_that_is_not_on_the_screen_cannot_be_force_quit() {
        let desktop = MacDesktop::new();
        let error = desktop.call("kill_app", &json!({ "pid": std::process::id() }), &CancelToken::new()).unwrap_err();
        assert_eq!(error.code.as_deref(), Some("EINVAL"));
        assert_eq!(desktop.call("kill_app", &json!({ "pid": 1 }), &CancelToken::new()).unwrap_err().code.as_deref(), Some("EINVAL"));
    }
}
