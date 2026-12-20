//! macOS: the Keychain, the privacy permissions (TCC) and where to grant them, the screen as a PNG (CoreGraphics), the windows, an app's accessibility
//! tree (AXUIElement), and raw mouse and keyboard events (CGEvent). The checks that make an event safe to send are not here: see [`super::Desktop`].
//!
//! Nothing here asks for a permission by itself. A missing one is an error that names the System Settings pane, and `open_settings` opens it.

use std::ffi::c_void;
use std::process::Command;

use core_foundation::array::{CFArray, CFArrayRef};
use core_foundation::base::{CFGetTypeID, CFRelease, CFType, CFTypeRef, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::data::{CFData, CFDataRef};
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::number::CFNumber;
use core_foundation::string::{CFString, CFStringRef};

use super::*;
use crate::credentials::{DeviceCredentials, DeviceStore};
use crate::error::{Error, Result as OutpostResult};

// ---- the Keychain ----

const KEYCHAIN_SERVICE: &str = "dev.pim.outpost";
const KEYCHAIN_ACCOUNT: &str = "device";
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

/// The device credential as one generic password in the login Keychain, under the service `dev.pim.outpost`.
pub struct KeychainDeviceStore;

impl DeviceStore for KeychainDeviceStore {
    fn load(&self) -> OutpostResult<Option<DeviceCredentials>> {
        match security_framework::passwords::get_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
            Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|e| Error::Store(format!("The Keychain item is not readable: {e}"))),
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
            Err(e) => Err(Error::Store(format!("Keychain: {e}"))),
        }
    }

    fn save(&self, credentials: &DeviceCredentials) -> OutpostResult<()> {
        let bytes = serde_json::to_vec(credentials).map_err(|e| Error::Store(e.to_string()))?;
        security_framework::passwords::set_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, &bytes).map_err(|e| Error::Store(format!("Keychain: {e}")))
    }

    fn delete(&self) -> OutpostResult<()> {
        match security_framework::passwords::delete_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
            Err(e) => Err(Error::Store(format!("Keychain: {e}"))),
        }
    }
}

// ---- the system's C interfaces ----

#[repr(C)]
#[derive(Clone, Copy)]
struct CGPoint {
    x: f64,
    y: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CGSize {
    width: f64,
    height: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CGRect {
    origin: CGPoint,
    size: CGSize,
}

type CGImageRef = *const c_void;
type CGEventRef = *mut c_void;
type CGEventSourceRef = *mut c_void;
type AXUIElementRef = *const c_void;

const WINDOW_LIST_ON_SCREEN_ONLY: u32 = 1;
const WINDOW_LIST_EXCLUDE_DESKTOP: u32 = 1 << 4;
const WINDOW_IMAGE_DEFAULT: u32 = 0;
const NULL_WINDOW_ID: u32 = 0;
const EVENT_SOURCE_HID_SYSTEM_STATE: i32 = 1;
const HID_EVENT_TAP: u32 = 0;
const EVENT_LEFT_DOWN: u32 = 1;
const EVENT_LEFT_UP: u32 = 2;
const EVENT_RIGHT_DOWN: u32 = 3;
const EVENT_RIGHT_UP: u32 = 4;
const EVENT_MOUSE_MOVED: u32 = 5;
const FIELD_MOUSE_CLICK_STATE: u32 = 1;
const AX_VALUE_CG_POINT: u32 = 1;
const AX_VALUE_CG_SIZE: u32 = 2;
const FLAG_SHIFT: u64 = 0x0002_0000;
const FLAG_CONTROL: u64 = 0x0004_0000;
const FLAG_ALTERNATE: u64 = 0x0008_0000;
const FLAG_COMMAND: u64 = 0x0010_0000;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGMainDisplayID() -> u32;
    fn CGDisplayBounds(display: u32) -> CGRect;
    fn CGWindowListCreateImage(bounds: CGRect, list_option: u32, window_id: u32, image_option: u32) -> CGImageRef;
    fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> CFArrayRef;
    fn CGImageGetWidth(image: CGImageRef) -> usize;
    fn CGImageGetHeight(image: CGImageRef) -> usize;
    fn CGImageGetBytesPerRow(image: CGImageRef) -> usize;
    fn CGImageGetBitsPerPixel(image: CGImageRef) -> usize;
    fn CGImageGetDataProvider(image: CGImageRef) -> *const c_void;
    fn CGDataProviderCopyData(provider: *const c_void) -> CFDataRef;
    fn CGImageRelease(image: CGImageRef);
    fn CGEventSourceCreate(state_id: i32) -> CGEventSourceRef;
    fn CGEventCreateMouseEvent(source: CGEventSourceRef, kind: u32, position: CGPoint, button: u32) -> CGEventRef;
    fn CGEventCreateKeyboardEvent(source: CGEventSourceRef, key: u16, down: bool) -> CGEventRef;
    fn CGEventSetFlags(event: CGEventRef, flags: u64);
    fn CGEventSetIntegerValueField(event: CGEventRef, field: u32, value: i64);
    fn CGEventKeyboardSetUnicodeString(event: CGEventRef, length: usize, string: *const u16);
    fn CGEventPost(tap: u32, event: CGEventRef);
}

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXUIElementCreateApplication(pid: i32) -> AXUIElementRef;
    fn AXUIElementCopyAttributeValue(element: AXUIElementRef, attribute: CFStringRef, value: *mut CFTypeRef) -> i32;
    fn AXValueGetValue(value: CFTypeRef, kind: u32, out: *mut c_void) -> bool;
    fn AXValueGetType(value: CFTypeRef) -> u32;
}

fn flags_of(modifiers: u32) -> u64 {
    [(MOD_SHIFT, FLAG_SHIFT), (MOD_CONTROL, FLAG_CONTROL), (MOD_ALT, FLAG_ALTERNATE), (MOD_COMMAND, FLAG_COMMAND)]
        .into_iter()
        .filter(|(m, _)| modifiers & m != 0)
        .fold(0, |all, (_, flag)| all | flag)
}

/// Reads a key of a window-info dictionary.
fn dict_value(dict: &CFDictionary<CFString, CFType>, key: &str) -> Option<CFType> {
    dict.find(CFString::new(key)).map(|v| (*v).clone())
}

fn as_i64(value: &CFType) -> Option<i64> {
    value.downcast::<CFNumber>().and_then(|n| n.to_i64())
}

fn as_f64(value: &CFType) -> Option<f64> {
    value.downcast::<CFNumber>().and_then(|n| n.to_f64())
}

fn as_string(value: &CFType) -> Option<String> {
    value.downcast::<CFString>().map(|s| s.to_string())
}

pub struct MacPlatform;

impl MacPlatform {
    fn need_screen(&self) -> Result<(), PlatformError> {
        // SAFETY: no arguments, no side effects: it only reports whether the permission is granted.
        if unsafe { CGPreflightScreenCaptureAccess() } {
            Ok(())
        } else {
            Err(PlatformError::Permission(Pane::ScreenRecording, "Screen Recording permission is required in System Settings → Privacy & Security.".into()))
        }
    }

    fn need_accessibility(&self) -> Result<(), PlatformError> {
        // SAFETY: as above.
        if unsafe { AXIsProcessTrusted() } {
            Ok(())
        } else {
            Err(PlatformError::Permission(Pane::Accessibility, "Accessibility permission is required in System Settings → Privacy & Security.".into()))
        }
    }

    fn post(&self, event: CGEventRef) -> Result<(), PlatformError> {
        if event.is_null() {
            return Err(PlatformError::Failed("The system would not make the input event.".into()));
        }
        // SAFETY: `event` is a valid event made above; it is posted once and released.
        unsafe {
            CGEventPost(HID_EVENT_TAP, event);
            CFRelease(event as CFTypeRef);
        }
        Ok(())
    }

    fn source(&self) -> CGEventSourceRef {
        // SAFETY: creates a new event source; ownership passes to the caller, who releases it after use.
        unsafe { CGEventSourceCreate(EVENT_SOURCE_HID_SYSTEM_STATE) }
    }
}

impl Platform for MacPlatform {
    fn name(&self) -> &'static str {
        "macos"
    }

    fn desktop_supported(&self) -> bool {
        true
    }

    fn permissions(&self) -> PermissionSnapshot {
        // SAFETY: both only report whether the permission is granted.
        unsafe { PermissionSnapshot { screen_recording: CGPreflightScreenCaptureAccess(), accessibility: AXIsProcessTrusted() } }
    }

    fn open_settings(&self, pane: Pane) -> Result<(), PlatformError> {
        Command::new("/usr/bin/open")
            .arg(settings_url(pane))
            .status()
            .map_err(|e| PlatformError::Failed(e.to_string()))
            .and_then(|s| if s.success() { Ok(()) } else { Err(PlatformError::Failed("System Settings did not open.".into())) })
    }

    fn screenshot_png(&self) -> Result<Vec<u8>, PlatformError> {
        self.need_screen()?;
        // SAFETY: every call below takes what the one before made, and the image is released once, after the bytes are copied out.
        unsafe {
            let bounds = CGDisplayBounds(CGMainDisplayID());
            let image = CGWindowListCreateImage(bounds, WINDOW_LIST_ON_SCREEN_ONLY, NULL_WINDOW_ID, WINDOW_IMAGE_DEFAULT);
            if image.is_null() {
                return Err(PlatformError::Failed("The system gave no image of the screen.".into()));
            }
            let (width, height, stride, bits) = (CGImageGetWidth(image), CGImageGetHeight(image), CGImageGetBytesPerRow(image), CGImageGetBitsPerPixel(image));
            let data = CGDataProviderCopyData(CGImageGetDataProvider(image));
            CGImageRelease(image);
            if data.is_null() || bits != 32 {
                return Err(PlatformError::Failed("The screen's image is not in a format this app reads.".into()));
            }
            let data = CFData::wrap_under_create_rule(data);
            let bytes = data.bytes();
            if bytes.len() < stride * height {
                return Err(PlatformError::Failed("The screen's image was cut short.".into()));
            }
            encode_png(width, height, stride, bytes)
        }
    }

    fn windows(&self) -> Result<Vec<WindowInfo>, PlatformError> {
        // SAFETY: the returned array is owned by the caller (a "copy" function), and wrapped so it is released.
        let list = unsafe { CGWindowListCopyWindowInfo(WINDOW_LIST_ON_SCREEN_ONLY | WINDOW_LIST_EXCLUDE_DESKTOP, NULL_WINDOW_ID) };
        if list.is_null() {
            return Err(PlatformError::Failed("The system gave no list of windows.".into()));
        }
        // SAFETY: as above.
        let list: CFArray<CFType> = unsafe { CFArray::wrap_under_create_rule(list) };
        let mut windows = Vec::new();
        for item in list.iter() {
            let Some(dict) = item.downcast::<CFDictionary>() else { continue };
            // SAFETY: the dictionary of a window's info has string keys and CF values.
            let dict: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_get_rule(dict.as_concrete_TypeRef() as CFDictionaryRef) };
            let (Some(id), Some(pid)) =
                (dict_value(&dict, "kCGWindowNumber").as_ref().and_then(as_i64), dict_value(&dict, "kCGWindowOwnerPID").as_ref().and_then(as_i64))
            else {
                continue;
            };
            let bounds = dict_value(&dict, "kCGWindowBounds").and_then(|b| b.downcast::<CFDictionary>()).map(|b| {
                // SAFETY: the bounds are a dictionary of string keys and numbers.
                let b: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_get_rule(b.as_concrete_TypeRef() as CFDictionaryRef) };
                let number = |key: &str| dict_value(&b, key).as_ref().and_then(as_f64).unwrap_or(0.0);
                Rect { x: number("X"), y: number("Y"), w: number("Width"), h: number("Height") }
            });
            let Some(bounds) = bounds else { continue };
            windows.push(WindowInfo {
                id: id as u32,
                pid: pid as i32,
                owner: dict_value(&dict, "kCGWindowOwnerName").as_ref().and_then(as_string).unwrap_or_default(),
                title: dict_value(&dict, "kCGWindowName").as_ref().and_then(as_string).unwrap_or_default(),
                layer: dict_value(&dict, "kCGWindowLayer").as_ref().and_then(as_i64).unwrap_or(0) as i32,
                bounds,
            });
        }
        // The list is front to back already.
        Ok(windows)
    }

    fn accessibility_tree(&self, pid: i32, max_nodes: usize) -> Result<AxNode, PlatformError> {
        self.need_accessibility()?;
        // SAFETY: a new application element, released below.
        let app = unsafe { AXUIElementCreateApplication(pid) };
        if app.is_null() {
            return Err(PlatformError::Failed(format!("The system has no app with pid {pid}.")));
        }
        let mut budget = max_nodes.max(1);
        let mut root = AxNode { role: "AXApplication".into(), title: ax_string(app, "AXTitle").unwrap_or_default(), ..AxNode::default() };
        for window in ax_children(app, "AXWindows") {
            if budget == 0 {
                break;
            }
            root.children.push(read_node(window.as_concrete_TypeRef(), 0, &mut budget));
        }
        // SAFETY: `app` came from a "create" function.
        unsafe { CFRelease(app as CFTypeRef) };
        Ok(root)
    }

    fn post_mouse(&self, event: MouseEvent, x: f64, y: f64, click_count: u32) -> Result<(), PlatformError> {
        self.need_accessibility()?;
        let (kind, button) = match event {
            MouseEvent::Move => (EVENT_MOUSE_MOVED, 0),
            MouseEvent::Down(MouseButton::Left) => (EVENT_LEFT_DOWN, 0),
            MouseEvent::Up(MouseButton::Left) => (EVENT_LEFT_UP, 0),
            MouseEvent::Down(MouseButton::Right) => (EVENT_RIGHT_DOWN, 1),
            MouseEvent::Up(MouseButton::Right) => (EVENT_RIGHT_UP, 1),
        };
        let source = self.source();
        // SAFETY: a mouse event made from the source above; the source is released after.
        let made = unsafe { CGEventCreateMouseEvent(source, kind, CGPoint { x, y }, button) };
        if !made.is_null() && click_count > 0 {
            // SAFETY: `made` is valid.
            unsafe { CGEventSetIntegerValueField(made, FIELD_MOUSE_CLICK_STATE, click_count as i64) };
        }
        let posted = self.post(made);
        if !source.is_null() {
            // SAFETY: made by a "create" function.
            unsafe { CFRelease(source as CFTypeRef) };
        }
        posted
    }

    fn post_key(&self, code: u16, down: bool, modifiers: u32) -> Result<(), PlatformError> {
        self.need_accessibility()?;
        let source = self.source();
        // SAFETY: as in `post_mouse`.
        let made = unsafe { CGEventCreateKeyboardEvent(source, code, down) };
        if !made.is_null() {
            // SAFETY: `made` is valid.
            unsafe { CGEventSetFlags(made, flags_of(modifiers)) };
        }
        let posted = self.post(made);
        if !source.is_null() {
            // SAFETY: made by a "create" function.
            unsafe { CFRelease(source as CFTypeRef) };
        }
        posted
    }

    fn post_text(&self, text: &str) -> Result<(), PlatformError> {
        self.need_accessibility()?;
        let units: Vec<u16> = text.encode_utf16().collect();
        let source = self.source();
        let mut result = Ok(());
        for down in [true, false] {
            // SAFETY: a key event (code 0) whose characters are set from `units`, which outlives the call.
            let made = unsafe { CGEventCreateKeyboardEvent(source, 0, down) };
            if !made.is_null() {
                unsafe { CGEventKeyboardSetUnicodeString(made, units.len(), units.as_ptr()) };
            }
            result = result.and(self.post(made));
        }
        if !source.is_null() {
            // SAFETY: made by a "create" function.
            unsafe { CFRelease(source as CFTypeRef) };
        }
        result
    }
}

/// BGRA rows, `stride` bytes apart, as a PNG.
fn encode_png(width: usize, height: usize, stride: usize, bytes: &[u8]) -> Result<Vec<u8>, PlatformError> {
    let mut rgba = Vec::with_capacity(width * height * 4);
    for row in 0..height {
        for pixel in bytes[row * stride..row * stride + width * 4].chunks_exact(4) {
            rgba.extend_from_slice(&[pixel[2], pixel[1], pixel[0], pixel[3]]);
        }
    }
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, width as u32, height as u32);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().map_err(|e| PlatformError::Failed(e.to_string()))?;
    writer.write_image_data(&rgba).map_err(|e| PlatformError::Failed(e.to_string()))?;
    writer.finish().map_err(|e| PlatformError::Failed(e.to_string()))?;
    Ok(out)
}

/// An accessibility attribute, as a retained value, or none when the element has not got it.
fn ax_attribute(element: AXUIElementRef, name: &str) -> Option<CFType> {
    let attribute = CFString::new(name);
    let mut value: CFTypeRef = std::ptr::null();
    // SAFETY: `value` receives a retained object on success (0), which is wrapped to be released.
    let status = unsafe { AXUIElementCopyAttributeValue(element, attribute.as_concrete_TypeRef(), &mut value) };
    if status != 0 || value.is_null() {
        return None;
    }
    // SAFETY: the "copy" function gave us one reference.
    Some(unsafe { CFType::wrap_under_create_rule(value) })
}

fn ax_string(element: AXUIElementRef, name: &str) -> Option<String> {
    let value = ax_attribute(element, name)?;
    if let Some(s) = value.downcast::<CFString>() {
        return Some(s.to_string());
    }
    if let Some(n) = value.downcast::<CFNumber>() {
        return n.to_i64().map(|n| n.to_string()).or_else(|| n.to_f64().map(|n| n.to_string()));
    }
    value.downcast::<CFBoolean>().map(|b| (b == CFBoolean::true_value()).to_string())
}

fn ax_children(element: AXUIElementRef, name: &str) -> Vec<CFType> {
    ax_attribute(element, name)
        .and_then(|v| {
            // SAFETY: a children attribute is an array of elements.
            if unsafe { CFGetTypeID(v.as_CFTypeRef()) } == CFArray::<CFType>::type_id() {
                Some(unsafe { CFArray::<CFType>::wrap_under_get_rule(v.as_CFTypeRef() as CFArrayRef) }.iter().map(|c| (*c).clone()).collect())
            } else {
                None
            }
        })
        .unwrap_or_default()
}

fn ax_point(element: AXUIElementRef, name: &str) -> Option<(f64, f64)> {
    let value = ax_attribute(element, name)?;
    let mut point = CGPoint { x: 0.0, y: 0.0 };
    // SAFETY: `value` is an AXValue; the type is checked before it is read into a point.
    unsafe {
        (AXValueGetType(value.as_CFTypeRef()) == AX_VALUE_CG_POINT
            && AXValueGetValue(value.as_CFTypeRef(), AX_VALUE_CG_POINT, &mut point as *mut CGPoint as *mut c_void))
        .then_some((point.x, point.y))
    }
}

fn ax_size(element: AXUIElementRef, name: &str) -> Option<(f64, f64)> {
    let value = ax_attribute(element, name)?;
    let mut size = CGSize { width: 0.0, height: 0.0 };
    // SAFETY: as in `ax_point`.
    unsafe {
        (AXValueGetType(value.as_CFTypeRef()) == AX_VALUE_CG_SIZE
            && AXValueGetValue(value.as_CFTypeRef(), AX_VALUE_CG_SIZE, &mut size as *mut CGSize as *mut c_void))
        .then_some((size.width, size.height))
    }
}

const MAX_DEPTH: usize = 12;

fn read_node(element: AXUIElementRef, depth: usize, budget: &mut usize) -> AxNode {
    *budget = budget.saturating_sub(1);
    let mut node = AxNode {
        role: ax_string(element, "AXRole").unwrap_or_default(),
        title: ax_string(element, "AXTitle").unwrap_or_default(),
        value: ax_string(element, "AXValue").unwrap_or_default(),
        position: ax_point(element, "AXPosition"),
        size: ax_size(element, "AXSize"),
        children: vec![],
    };
    if depth < MAX_DEPTH {
        for child in ax_children(element, "AXChildren") {
            if *budget == 0 {
                break;
            }
            node.children.push(read_node(child.as_concrete_TypeRef() as AXUIElementRef, depth + 1, budget));
        }
    }
    node
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modifier_flags_are_the_systems() {
        assert_eq!(flags_of(MOD_COMMAND | MOD_SHIFT), 0x0010_0000 | 0x0002_0000);
        assert_eq!(flags_of(0), 0);
    }

    #[test]
    fn a_screens_pixels_become_a_png_with_red_and_blue_the_right_way_round() {
        // 2x1, rows 12 bytes apart (padding past the pixels), BGRA: a red pixel and a blue one.
        let bytes = [0, 0, 255, 255, 255, 0, 0, 255, 9, 9, 9, 9];
        let png = encode_png(2, 1, 12, &bytes).unwrap();
        let mut decoder = png::Decoder::new(std::io::Cursor::new(png)).read_info().unwrap();
        let mut pixels = vec![0; decoder.output_buffer_size().unwrap()];
        decoder.next_frame(&mut pixels).unwrap();
        assert_eq!(pixels, [255, 0, 0, 255, 0, 0, 255, 255]);
    }
}
