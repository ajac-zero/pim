//! macOS: the part of the Outpost only the operating system can answer.
//!
//! * **Permissions (TCC).** Screen Recording (`CGPreflightScreenCaptureAccess`), Accessibility (`AXIsProcessTrusted`) and
//!   Automation (`AEDeterminePermissionToAutomateTarget`, asked of Finder, never with a prompt unless the person asked
//!   for one) are read, not assumed; System Settings opens straight to the pane that grants each.
//! * **The desktop.** The screen and any window are captured with CoreGraphics and encoded as PNG with ImageIO;
//!   windows are listed with `CGWindowListCopyWindowInfo`; a window's controls are read through the Accessibility API
//!   (`AXUIElement`); mouse and keyboard are posted as `CGEvent`s. The checks that decide *where* input may go are in
//!   `tools::desktop`, and are made before any call here posts a thing.
//! * **Held input.** Every key and mouse button this code presses is recorded until it is released, so that Stop or a
//!   pause can let go of a modifier key that would otherwise stay down.
//! * **Credentials.** The device credential is a Keychain item (`credentials::KeychainDeviceStore`).
//!
//! Everything that crosses into C is in this one file, behind the `Desktop` and `Platform` traits.

use std::collections::HashSet;
use std::ffi::c_void;
use std::process::Command;
use std::sync::{Arc, Mutex};

use core_foundation::base::{CFRelease, CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::CFDictionary;
use core_foundation::number::CFNumber;
use core_foundation::string::{CFString, CFStringRef};
use core_foundation_sys::array::{CFArrayGetCount, CFArrayGetValueAtIndex, CFArrayRef};
use core_foundation_sys::base::{CFGetTypeID, CFTypeRef};
use core_foundation_sys::data::{CFDataCreateMutable, CFDataGetBytePtr, CFDataGetLength, CFMutableDataRef};
use core_foundation_sys::dictionary::{CFDictionaryGetValue, CFDictionaryRef};
use core_foundation_sys::string::CFStringGetTypeID;
use core_graphics::display::CGDisplay;
use core_graphics::event::{CGEvent, CGEventFlags, CGEventTapLocation, CGEventType, CGMouseButton, EventField};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use core_graphics::geometry::{CGPoint, CGRect, CGSize};
use core_graphics::image::CGImage;
use core_graphics::window::{
    CGWindowID, copy_window_info, create_image, kCGNullWindowID, kCGWindowImageBoundsIgnoreFraming, kCGWindowIsOnscreen, kCGWindowLayer,
    kCGWindowListExcludeDesktopElements, kCGWindowListOptionIncludingWindow, kCGWindowListOptionOnScreenOnly, kCGWindowName, kCGWindowNumber,
    kCGWindowOwnerName, kCGWindowOwnerPID,
};
use foreign_types::ForeignType;

use super::{Pane, PermissionState, Platform};
use crate::credentials::{DeviceStore, KeychainDeviceStore};
use crate::tools::desktop::{AppInfo, AxElement, AxTree, Button, Capture, Desktop, WindowInfo};

type AXUIElementRef = *const c_void;
type AXValueRef = *const c_void;

/// The Accessibility API's `kAXValueCGPointType` and `kAXValueCGSizeType`.
const AX_VALUE_CGPOINT: u32 = 1;
const AX_VALUE_CGSIZE: u32 = 2;
/// `kAXErrorAPIDisabled`: Accessibility is off for this app.
const AX_ERROR_API_DISABLED: i32 = -25211;
const MAX_AX_ELEMENTS: usize = 400;
const MAX_AX_DEPTH: usize = 14;

#[repr(C)]
struct AEDesc {
    descriptor_type: u32,
    data_handle: *mut c_void,
}

/// `'bund'`: the descriptor type that names an application by bundle identifier.
const TYPE_APPLICATION_BUNDLE_ID: u32 = u32::from_be_bytes(*b"bund");
/// `'****'`.
const TYPE_WILD_CARD: u32 = u32::from_be_bytes(*b"****");

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> bool;
    fn AXUIElementCreateApplication(pid: i32) -> AXUIElementRef;
    fn AXUIElementCopyAttributeValue(element: AXUIElementRef, attribute: CFStringRef, value: *mut CFTypeRef) -> i32;
    fn AXUIElementSetMessagingTimeout(element: AXUIElementRef, seconds: f32) -> i32;
    fn AXValueGetValue(value: AXValueRef, kind: u32, out: *mut c_void) -> bool;
    fn AXValueGetType(value: AXValueRef) -> u32;
    static kAXTrustedCheckOptionPrompt: CFStringRef;
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
    fn CGRectMakeWithDictionaryRepresentation(dictionary: CFDictionaryRef, rect: *mut CGRect) -> bool;
    fn CGEventCreateScrollWheelEvent2(source: *mut c_void, units: u32, wheel_count: u32, wheel1: i32, wheel2: i32, wheel3: i32) -> *mut c_void;
    fn CGEventPost(tap: u32, event: *mut c_void);
}

#[link(name = "ImageIO", kind = "framework")]
unsafe extern "C" {
    fn CGImageDestinationCreateWithData(data: CFMutableDataRef, uti: CFStringRef, count: usize, options: CFDictionaryRef) -> *mut c_void;
    fn CGImageDestinationAddImage(destination: *mut c_void, image: *const c_void, properties: CFDictionaryRef);
    fn CGImageDestinationFinalize(destination: *mut c_void) -> bool;
}

#[link(name = "CoreServices", kind = "framework")]
unsafe extern "C" {
    fn AECreateDesc(type_code: u32, data: *const c_void, size: isize, result: *mut AEDesc) -> i16;
    fn AEDisposeDesc(desc: *mut AEDesc) -> i16;
    fn AEDeterminePermissionToAutomateTarget(target: *const AEDesc, event_class: u32, event_id: u32, ask_user_if_needed: bool) -> i32;
}

/// Whether the person has allowed this app to send Apple Events to Finder (the Automation pane), asking only when
/// `prompt` says the person just asked to be asked.
fn automation_allowed(prompt: bool) -> bool {
    let bundle = b"com.apple.finder";
    let mut target = AEDesc { descriptor_type: 0, data_handle: std::ptr::null_mut() };
    // SAFETY: `bundle` lives through the call; AECreateDesc copies it; the descriptor is disposed before returning.
    unsafe {
        if AECreateDesc(TYPE_APPLICATION_BUNDLE_ID, bundle.as_ptr().cast(), bundle.len() as isize, &mut target) != 0 {
            return false;
        }
        // 0 is authorized; -1743 not authorized; -1744 not determined yet
        let status = AEDeterminePermissionToAutomateTarget(&target, TYPE_WILD_CARD, TYPE_WILD_CARD, prompt);
        AEDisposeDesc(&mut target);
        status == 0
    }
}

pub struct MacOs {
    desktop: Arc<MacDesktop>,
}

impl MacOs {
    pub fn new() -> MacOs {
        MacOs { desktop: Arc::new(MacDesktop::new()) }
    }
}

impl Default for MacOs {
    fn default() -> MacOs {
        MacOs::new()
    }
}

impl Platform for MacOs {
    fn name(&self) -> &'static str {
        "macos"
    }

    fn gated(&self) -> bool {
        true
    }

    fn permissions(&self) -> PermissionState {
        // SAFETY: these take no arguments and only read the privacy database's answer for this process.
        unsafe {
            PermissionState { screen_recording: CGPreflightScreenCaptureAccess(), accessibility: AXIsProcessTrusted(), automation: automation_allowed(false) }
        }
    }

    fn open_settings(&self, pane: Pane) -> Result<(), String> {
        Command::new("/usr/bin/open").arg(pane.settings_url()).spawn().map(|_| ()).map_err(|e| format!("System Settings could not be opened: {e}"))
    }

    fn request(&self, pane: Pane) {
        // SAFETY: as above; each call may show the system's own prompt, once per app.
        unsafe {
            match pane {
                Pane::ScreenRecording => {
                    CGRequestScreenCaptureAccess();
                }
                Pane::Accessibility => {
                    let key = CFString::wrap_under_get_rule(kAXTrustedCheckOptionPrompt);
                    let options = CFDictionary::from_CFType_pairs(&[(key.as_CFType(), CFBoolean::true_value().as_CFType())]);
                    AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef());
                }
                Pane::Automation => {
                    automation_allowed(true);
                }
            }
        }
    }

    fn desktop(&self) -> Option<Arc<dyn Desktop>> {
        Some(self.desktop.clone())
    }

    fn device_store(&self) -> Box<dyn DeviceStore> {
        Box::new(KeychainDeviceStore)
    }
}

#[derive(Default)]
struct Held {
    keys: HashSet<u16>,
    buttons: HashSet<u8>,
}

/// The desktop of this Mac.
pub struct MacDesktop {
    held: Mutex<Held>,
}

impl MacDesktop {
    pub fn new() -> MacDesktop {
        MacDesktop { held: Mutex::new(Held::default()) }
    }

    fn source() -> Result<CGEventSource, String> {
        CGEventSource::new(CGEventSourceStateID::HIDSystemState).map_err(|_| "The system would not give this app an event source.".to_string())
    }

    fn require_access(kind: &str, ok: bool) -> Result<(), String> {
        if ok { Ok(()) } else { Err(format!("{kind} permission is required: turn it on for Pim in System Settings → Privacy & Security.")) }
    }
}

impl Default for MacDesktop {
    fn default() -> MacDesktop {
        MacDesktop::new()
    }
}

/// A CGImage as PNG bytes, through ImageIO.
fn png_of(image: &CGImage) -> Result<Vec<u8>, String> {
    // SAFETY: the mutable data, destination and UTI are created, used and released here; the image outlives the call.
    unsafe {
        let data = CFDataCreateMutable(std::ptr::null(), 0);
        if data.is_null() {
            return Err("Out of memory encoding the screenshot.".into());
        }
        let uti = CFString::new("public.png");
        let destination = CGImageDestinationCreateWithData(data, uti.as_concrete_TypeRef(), 1, std::ptr::null());
        if destination.is_null() {
            CFRelease(data as CFTypeRef);
            return Err("The screenshot could not be encoded as PNG.".into());
        }
        CGImageDestinationAddImage(destination, image.as_ptr() as *const c_void, std::ptr::null());
        let done = CGImageDestinationFinalize(destination);
        CFRelease(destination as CFTypeRef);
        let bytes = if done { std::slice::from_raw_parts(CFDataGetBytePtr(data), CFDataGetLength(data) as usize).to_vec() } else { Vec::new() };
        CFRelease(data as CFTypeRef);
        if bytes.is_empty() { Err("The screenshot could not be encoded as PNG.".into()) } else { Ok(bytes) }
    }
}

/// What a dictionary holds under `key`, or null.
fn entry(dictionary: CFDictionaryRef, key: CFStringRef) -> *const c_void {
    // SAFETY: both arguments are live CF objects.
    unsafe { CFDictionaryGetValue(dictionary, key.cast()) }
}

fn number(value: *const c_void) -> Option<f64> {
    if value.is_null() {
        return None;
    }
    // SAFETY: the value is a CFNumber owned by its dictionary (get rule).
    unsafe { CFNumber::wrap_under_get_rule(value.cast()).to_f64() }
}

fn string(value: *const c_void) -> Option<String> {
    // SAFETY: a type check first, then a get-rule wrap of a CFString owned by its container.
    unsafe {
        if value.is_null() || CFGetTypeID(value.cast()) != CFStringGetTypeID() {
            return None;
        }
        Some(CFString::wrap_under_get_rule(value.cast()).to_string())
    }
}

impl Desktop for MacDesktop {
    fn capture_display(&self) -> Result<Capture, String> {
        // SAFETY: preflight only reads the privacy state.
        Self::require_access("Screen Recording", unsafe { CGPreflightScreenCaptureAccess() })?;
        let display = CGDisplay::main();
        let image = display.image().ok_or("The screen could not be captured.")?;
        let bounds = display.bounds();
        let (width, height) = (image.width() as u32, image.height() as u32);
        let scale = if bounds.size.width > 0.0 { width as f64 / bounds.size.width } else { 1.0 };
        Ok(Capture { png: png_of(&image)?, width_px: width, height_px: height, scale, origin: (bounds.origin.x, bounds.origin.y) })
    }

    fn capture_window(&self, id: u32) -> Result<Capture, String> {
        // SAFETY: preflight only reads the privacy state.
        Self::require_access("Screen Recording", unsafe { CGPreflightScreenCaptureAccess() })?;
        // an infinite rectangle means "the window's own bounds"
        let null = CGRect::new(&CGPoint::new(f64::INFINITY, f64::INFINITY), &CGSize::new(0.0, 0.0));
        let image = create_image(null, kCGWindowListOptionIncludingWindow, id as CGWindowID, kCGWindowImageBoundsIgnoreFraming)
            .ok_or("That window could not be captured; it may have closed.")?;
        let bounds = self.windows().into_iter().find(|w| w.id == id);
        let scale = bounds.as_ref().filter(|w| w.w > 0.0).map(|w| image.width() as f64 / w.w).unwrap_or(1.0);
        Ok(Capture {
            png: png_of(&image)?,
            width_px: image.width() as u32,
            height_px: image.height() as u32,
            scale,
            origin: bounds.map(|w| (w.x, w.y)).unwrap_or((0.0, 0.0)),
        })
    }

    fn windows(&self) -> Vec<WindowInfo> {
        let Some(list) = copy_window_info(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID) else { return vec![] };
        let array = list.as_concrete_TypeRef() as CFArrayRef;
        let mut out = Vec::new();
        // SAFETY: indices are within the array's count; each element is a CFDictionary owned by the array.
        unsafe {
            for index in 0..CFArrayGetCount(array) {
                let dictionary = CFArrayGetValueAtIndex(array, index) as CFDictionaryRef;
                let (Some(id), Some(pid)) = (number(entry(dictionary, kCGWindowNumber)), number(entry(dictionary, kCGWindowOwnerPID))) else { continue };
                let mut bounds = CGRect::new(&CGPoint::new(0.0, 0.0), &CGSize::new(0.0, 0.0));
                let rect = entry(dictionary, core_graphics::window::kCGWindowBounds);
                if rect.is_null() || !CGRectMakeWithDictionaryRepresentation(rect.cast(), &mut bounds) {
                    continue;
                }
                out.push(WindowInfo {
                    id: id as u32,
                    pid: pid as i32,
                    app: string(entry(dictionary, kCGWindowOwnerName)).unwrap_or_default(),
                    title: string(entry(dictionary, kCGWindowName)).unwrap_or_default(),
                    x: bounds.origin.x,
                    y: bounds.origin.y,
                    w: bounds.size.width,
                    h: bounds.size.height,
                    layer: number(entry(dictionary, kCGWindowLayer)).unwrap_or(0.0) as i32,
                    on_screen: number(entry(dictionary, kCGWindowIsOnscreen)).map(|v| v != 0.0).unwrap_or(true),
                });
            }
        }
        out
    }

    fn apps(&self) -> Vec<AppInfo> {
        // the apps that have a window on screen, which are the ones a person can aim input at
        let mut seen = HashSet::new();
        self.windows().into_iter().filter(|w| w.layer == 0 && seen.insert(w.pid)).map(|w| AppInfo { pid: w.pid, name: w.app }).collect()
    }

    fn ax_tree(&self, pid: i32, title: Option<&str>) -> Result<AxTree, String> {
        // SAFETY: AXIsProcessTrusted takes no arguments.
        Self::require_access("Accessibility", unsafe { AXIsProcessTrusted() })?;
        // SAFETY: every AX object is created or copied here and released by `Owned`'s drop.
        unsafe {
            let application = Owned(AXUIElementCreateApplication(pid) as CFTypeRef);
            if application.0.is_null() {
                return Err(format!("There is no app with pid {pid}."));
            }
            AXUIElementSetMessagingTimeout(application.0 as AXUIElementRef, 2.0);
            let windows = copy_attribute(application.0 as AXUIElementRef, "AXWindows").map_err(ax_message)?;
            let list = windows.0 as CFArrayRef;
            let mut chosen: Option<Owned> = None;
            let mut chosen_title = String::new();
            for index in 0..CFArrayGetCount(list) {
                let window = CFArrayGetValueAtIndex(list, index) as AXUIElementRef;
                let name = copy_attribute(window, "AXTitle").ok().and_then(|v| string(v.0)).unwrap_or_default();
                if title.is_none_or(|t| name.to_lowercase().contains(&t.to_lowercase())) {
                    core_foundation_sys::base::CFRetain(window as CFTypeRef);
                    chosen = Some(Owned(window as CFTypeRef));
                    chosen_title = name;
                    break;
                }
            }
            let Some(window) = chosen else {
                return Err(format!("App {pid} has no window{}.", title.map(|t| format!(" titled “{t}”")).unwrap_or_default()));
            };
            let mut elements = Vec::new();
            let mut truncated = false;
            let mut queue: std::collections::VecDeque<(Owned, usize)> = std::collections::VecDeque::from([(window, 0)]);
            while let Some((element, depth)) = queue.pop_front() {
                if elements.len() >= MAX_AX_ELEMENTS {
                    truncated = true;
                    break;
                }
                let at = element.0 as AXUIElementRef;
                let role = copy_attribute(at, "AXRole").ok().and_then(|v| string(v.0)).unwrap_or_default();
                let name = ["AXTitle", "AXDescription", "AXHelp"]
                    .iter()
                    .find_map(|a| copy_attribute(at, a).ok().and_then(|v| string(v.0)).filter(|s| !s.is_empty()))
                    .unwrap_or_default();
                let value = copy_attribute(at, "AXValue").ok().and_then(|v| string(v.0).or_else(|| number(v.0).map(|n| n.to_string())));
                let flag = |attribute: &str, default: bool| {
                    copy_attribute(at, attribute).ok().map(|v| v.0 == CFBoolean::true_value().as_concrete_TypeRef() as CFTypeRef).unwrap_or(default)
                };
                let position = copy_attribute(at, "AXPosition").ok().and_then(|v| ax_point(v.0));
                let size = copy_attribute(at, "AXSize").ok().and_then(|v| ax_size(v.0));
                elements.push(AxElement {
                    index: elements.len(),
                    role,
                    name,
                    value,
                    enabled: flag("AXEnabled", true),
                    focused: flag("AXFocused", false),
                    x: position.map(|p| p.x).unwrap_or(0.0),
                    y: position.map(|p| p.y).unwrap_or(0.0),
                    w: size.map(|s| s.width).unwrap_or(0.0),
                    h: size.map(|s| s.height).unwrap_or(0.0),
                });
                if depth < MAX_AX_DEPTH
                    && let Ok(children) = copy_attribute(at, "AXChildren")
                {
                    let kids = children.0 as CFArrayRef;
                    for index in 0..CFArrayGetCount(kids) {
                        let child = CFArrayGetValueAtIndex(kids, index);
                        core_foundation_sys::base::CFRetain(child);
                        queue.push_back((Owned(child), depth + 1));
                    }
                }
            }
            Ok(AxTree { window_title: chosen_title, elements, truncated })
        }
    }

    fn click(&self, x: f64, y: f64, button: Button, count: u32) -> Result<(), String> {
        let (down, up, cg_button, code) = match button {
            Button::Left => (CGEventType::LeftMouseDown, CGEventType::LeftMouseUp, CGMouseButton::Left, 0u8),
            Button::Right => (CGEventType::RightMouseDown, CGEventType::RightMouseUp, CGMouseButton::Right, 1u8),
        };
        let point = CGPoint::new(x, y);
        for step in 1..=count.max(1) {
            let pressed = CGEvent::new_mouse_event(Self::source()?, down, point, cg_button).map_err(|_| "A mouse event could not be made.")?;
            let released = CGEvent::new_mouse_event(Self::source()?, up, point, cg_button).map_err(|_| "A mouse event could not be made.")?;
            pressed.set_integer_value_field(EventField::MOUSE_EVENT_CLICK_STATE, step as i64);
            released.set_integer_value_field(EventField::MOUSE_EVENT_CLICK_STATE, step as i64);
            self.held.lock().unwrap().buttons.insert(code);
            pressed.post(CGEventTapLocation::HID);
            released.post(CGEventTapLocation::HID);
            self.held.lock().unwrap().buttons.remove(&code);
        }
        Ok(())
    }

    fn key(&self, code: u16, flags: u64) -> Result<(), String> {
        let down = CGEvent::new_keyboard_event(Self::source()?, code, true).map_err(|_| "A key event could not be made.")?;
        let up = CGEvent::new_keyboard_event(Self::source()?, code, false).map_err(|_| "A key event could not be made.")?;
        let flags = CGEventFlags::from_bits_truncate(flags);
        down.set_flags(flags);
        up.set_flags(flags);
        self.held.lock().unwrap().keys.insert(code);
        down.post(CGEventTapLocation::HID);
        up.post(CGEventTapLocation::HID);
        self.held.lock().unwrap().keys.remove(&code);
        Ok(())
    }

    fn type_text(&self, text: &str) -> Result<(), String> {
        let down = CGEvent::new_keyboard_event(Self::source()?, 0, true).map_err(|_| "A key event could not be made.")?;
        let up = CGEvent::new_keyboard_event(Self::source()?, 0, false).map_err(|_| "A key event could not be made.")?;
        down.set_string(text);
        up.set_string(text);
        self.held.lock().unwrap().keys.insert(0);
        down.post(CGEventTapLocation::HID);
        up.post(CGEventTapLocation::HID);
        self.held.lock().unwrap().keys.remove(&0);
        Ok(())
    }

    fn scroll(&self, dx: i32, dy: i32) -> Result<(), String> {
        let source = Self::source()?;
        // SAFETY: the source outlives the call; the event it returns is posted once and released; units 0 are pixels
        // and tap 0 is the HID event tap.
        unsafe {
            let event = CGEventCreateScrollWheelEvent2(source.as_ptr().cast(), 0, 2, dy, dx, 0);
            if event.is_null() {
                return Err("A scroll event could not be made.".into());
            }
            CGEventPost(0, event);
            CFRelease(event as CFTypeRef);
        }
        Ok(())
    }

    fn launch_app(&self, name: &str, urls: &[String]) -> Result<String, String> {
        // only web addresses are opened for an agent: no file, mail or app-specific scheme
        let urls: Vec<&String> = urls.iter().filter(|u| u.starts_with("https://") || u.starts_with("http://")).collect();
        let mut command = Command::new("/usr/bin/open");
        if !name.is_empty() {
            command.arg("-a").arg(name);
        }
        command.args(urls.iter().map(|u| u.as_str()));
        let output = command.output().map_err(|e| format!("open could not run: {e}"))?;
        if output.status.success() {
            Ok(if name.is_empty() { format!("Opened {} URL(s).", urls.len()) } else { format!("Opened {name}.") })
        } else {
            Err(format!("App not found: {}", String::from_utf8_lossy(&output.stderr).trim()))
        }
    }

    fn quit_app(&self, pid: i32) -> Result<String, String> {
        // asks the app to quit, as the Quit menu item does (it may ask to save); never a kill
        let script = format!("tell application \"System Events\" to tell (first process whose unix id is {pid}) to quit");
        let output = Command::new("/usr/bin/osascript").arg("-e").arg(script).output().map_err(|e| format!("osascript could not run: {e}"))?;
        if output.status.success() {
            Ok(format!("Requested termination for pid {pid}."))
        } else {
            Err(format!("The app was not asked to quit: {}", String::from_utf8_lossy(&output.stderr).trim()))
        }
    }

    fn release_all(&self) {
        let (keys, buttons) = {
            let mut held = self.held.lock().unwrap();
            (std::mem::take(&mut held.keys), std::mem::take(&mut held.buttons))
        };
        for code in keys {
            if let Ok(source) = Self::source()
                && let Ok(up) = CGEvent::new_keyboard_event(source, code, false)
            {
                up.set_flags(CGEventFlags::empty());
                up.post(CGEventTapLocation::HID);
            }
        }
        // the modifier keys themselves, in case an event left one down
        for modifier in [55u16, 56, 58, 59] {
            if let Ok(source) = Self::source()
                && let Ok(up) = CGEvent::new_keyboard_event(source, modifier, false)
            {
                up.set_flags(CGEventFlags::empty());
                up.post(CGEventTapLocation::HID);
            }
        }
        for code in buttons {
            let (up, button) = if code == 1 { (CGEventType::RightMouseUp, CGMouseButton::Right) } else { (CGEventType::LeftMouseUp, CGMouseButton::Left) };
            if let (Ok(source), Ok(here)) = (Self::source(), Self::source().and_then(|s| CGEvent::new(s).map_err(|_| String::new())))
                && let Ok(event) = CGEvent::new_mouse_event(source, up, here.location(), button)
            {
                event.post(CGEventTapLocation::HID);
            }
        }
    }
}

/// A Core Foundation object released on drop.
struct Owned(CFTypeRef);

impl Drop for Owned {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: this was returned by a Create or Copy function (or retained), so one release balances it.
            unsafe { CFRelease(self.0) };
        }
    }
}

fn copy_attribute(element: AXUIElementRef, attribute: &str) -> Result<Owned, i32> {
    let name = CFString::new(attribute);
    let mut value: CFTypeRef = std::ptr::null();
    // SAFETY: `element` is live for the call and `value` is a valid out pointer.
    let status = unsafe { AXUIElementCopyAttributeValue(element, name.as_concrete_TypeRef(), &mut value) };
    if status == 0 && !value.is_null() { Ok(Owned(value)) } else { Err(if status == 0 { -1 } else { status }) }
}

fn ax_message(status: i32) -> String {
    if status == AX_ERROR_API_DISABLED {
        "Accessibility permission is required: turn it on for Pim in System Settings → Privacy & Security.".into()
    } else {
        format!("The app's windows could not be read (accessibility error {status}).")
    }
}

fn ax_point(value: CFTypeRef) -> Option<CGPoint> {
    let mut point = CGPoint::new(0.0, 0.0);
    // SAFETY: the type is checked before the value is read into a CGPoint.
    unsafe {
        (AXValueGetType(value as AXValueRef) == AX_VALUE_CGPOINT && AXValueGetValue(value as AXValueRef, AX_VALUE_CGPOINT, (&mut point as *mut CGPoint).cast()))
            .then_some(point)
    }
}

fn ax_size(value: CFTypeRef) -> Option<CGSize> {
    let mut size = CGSize::new(0.0, 0.0);
    // SAFETY: the type is checked before the value is read into a CGSize.
    unsafe {
        (AXValueGetType(value as AXValueRef) == AX_VALUE_CGSIZE && AXValueGetValue(value as AXValueRef, AX_VALUE_CGSIZE, (&mut size as *mut CGSize).cast()))
            .then_some(size)
    }
}

#[allow(dead_code)]
fn _type_check(_: CFType) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_pane_opens_its_own_system_settings_page() {
        assert!(Pane::ScreenRecording.settings_url().ends_with("Privacy_ScreenCapture"));
        assert!(Pane::Accessibility.settings_url().ends_with("Privacy_Accessibility"));
        assert!(Pane::Automation.settings_url().ends_with("Privacy_Automation"));
    }

    #[test]
    fn the_four_character_codes_are_the_apple_event_ones() {
        assert_eq!(TYPE_WILD_CARD, 0x2a2a2a2a);
        assert_eq!(TYPE_APPLICATION_BUNDLE_ID, 0x62756e64);
    }
}
