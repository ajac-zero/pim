//! Pictures the window draws: a workspace file, a picture sent with a message, a gallery's image. Each is fetched from
//! Pim and decoded off the UI thread, kept as pixels, and drawn once it is here. Only addresses on this Pim are ever
//! fetched; a reply cannot make the app load a picture from anywhere else.

use std::collections::HashMap;

use base64::Engine as _;
use pim_client::transcript::{Block, FenceKind, ImageSource, Item, build_transcript, reply_items};
use rune::Pixels;

use crate::state::{FileKind2, Pim};
use crate::tabs::TabKind;
use crate::theme::Wallpaper;

/// The longest side a decoded picture keeps: larger ones are scaled down, so a photo does not fill the GPU.
const MAX_EDGE: u32 = 2048;
/// The most bytes of a picture that is decoded.
const MAX_BYTES: usize = 20 * 1024 * 1024;

pub enum Slot {
    Loading,
    Ready { pixels: Pixels, size: (u32, u32) },
    Failed,
}

#[derive(Default)]
pub struct ImageCache {
    slots: HashMap<String, Slot>,
}

impl ImageCache {
    pub fn get(&self, key: &str) -> Option<&Slot> {
        self.slots.get(key)
    }
}

/// Whether a path names a picture the app draws (PNG, JPEG, WebP or GIF).
pub fn is_image_path(path: &str) -> bool {
    let lower = path.to_lowercase();
    let name = lower.split(['?', '#']).next().unwrap_or("");
    [".png", ".jpg", ".jpeg", ".webp", ".gif"].iter().any(|ext| name.ends_with(ext))
}

/// Where on this Pim a picture's reference is fetched from, when it is on this Pim: a workspace file, or one of Pim's own
/// `/api/…` addresses. A reference to anywhere else is not fetched.
pub fn api_path(reference: &str) -> Option<String> {
    let reference = reference.trim();
    if let Some(path) = reference.strip_prefix("/workspace/").map(|_| reference).filter(|p| !p.split('/').any(|part| part == "..")) {
        return Some(format!("/api/files/content?path={}", pim_client::api::encode(path)));
    }
    (reference.starts_with("/api/") && !reference.contains("..") && !reference.starts_with("//")).then(|| reference.to_string())
}

/// RGBA pixels of a PNG, JPEG, WebP or GIF, scaled down to fit [`MAX_EDGE`]; `None` when it cannot be read.
pub fn decode(bytes: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    if bytes.len() > MAX_BYTES {
        return None;
    }
    let mut image = image::load_from_memory(bytes).ok()?;
    if image.width().max(image.height()) > MAX_EDGE {
        image = image.thumbnail(MAX_EDGE, MAX_EDGE);
    }
    let rgba = image.to_rgba8();
    Some((rgba.width(), rgba.height(), rgba.into_raw()))
}

/// The size a picture is drawn at: its own, scaled down to fit the box, never up.
pub fn fit(size: (u32, u32), max_w: f32, max_h: f32) -> (f32, f32) {
    let (w, h) = (size.0.max(1) as f32, size.1.max(1) as f32);
    let scale = (max_w / w).min(max_h / h).min(1.0);
    ((w * scale).max(1.0), (h * scale).max(1.0))
}

impl Pim {
    /// Starts fetching and decoding the picture at `reference` unless it is already here or on its way.
    pub fn request_image(&mut self, reference: &str) {
        let key = reference.to_string();
        if self.images.slots.contains_key(&key) {
            return;
        }
        let Some(path) = api_path(reference) else {
            // Not on this Pim: never fetched, and drawn as a picture that is not there.
            self.images.slots.insert(key, Slot::Failed);
            return;
        };
        self.images.slots.insert(key.clone(), Slot::Loading);
        let done = key.clone();
        self.run_with(
            move |c| Ok(c.get_bytes(&path).ok().and_then(|bytes| decode(&bytes))),
            move |s, decoded, _| s.image_decoded(done, decoded),
            move |s, e, _| {
                s.images.slots.insert(key, Slot::Failed);
                if e.is_unauthorized() {
                    s.fail(e);
                }
            },
        );
    }

    /// Starts decoding a picture that was sent inline (base64).
    pub fn request_inline_image(&mut self, key: &str, data: &str) {
        if self.images.slots.contains_key(key) {
            return;
        }
        self.images.slots.insert(key.to_string(), Slot::Loading);
        let (key, data) = (key.to_string(), data.to_string());
        let done = key.clone();
        self.run_with(
            move |_| Ok(base64::engine::general_purpose::STANDARD.decode(data.as_bytes()).ok().and_then(|bytes| decode(&bytes))),
            move |s, decoded, _| s.image_decoded(done, decoded),
            move |s, _, _| {
                s.images.slots.insert(key, Slot::Failed);
            },
        );
    }

    fn image_decoded(&mut self, key: String, decoded: Option<(u32, u32, Vec<u8>)>) {
        let slot = match decoded {
            Some((w, h, rgba)) => Slot::Ready { pixels: Pixels::from_rgba(w, h, rgba), size: (w, h) },
            None => Slot::Failed,
        };
        self.images.slots.insert(key, slot);
    }

    /// Starts decoding a user-picked local wallpaper image off the UI thread.
    pub fn request_local_wallpaper(&mut self, path: &str) {
        let key = wallpaper_key(path);
        if self.images.slots.contains_key(&key) {
            return;
        }
        self.images.slots.insert(key.clone(), Slot::Loading);
        let done = key.clone();
        let path_owned = path.to_string();
        let Some(handle) = self.handle.clone() else {
            let decoded = std::fs::read(&path_owned).ok().and_then(|bytes| decode(&bytes));
            self.image_decoded(done, decoded);
            return;
        };
        std::thread::spawn(move || {
            let decoded = std::fs::read(&path_owned).ok().and_then(|bytes| decode(&bytes));
            handle.update(move |s, _| s.image_decoded(done, decoded));
        });
    }

    /// Asks for every picture the open chat, the open file, and any custom wallpaper show. Cheap when nothing changed since the last frame.
    pub fn request_images(&mut self) {
        if let Wallpaper::CustomImage(path) = &self.prefs.wallpaper.clone() {
            self.request_local_wallpaper(path);
        }
        let chat_id = match &self.tabs.active_tab().kind {
            TabKind::Chat { chat_id } => chat_id.clone(),
            _ => String::new(),
        };
        let marker = (
            self.chat.as_ref().map(|c| std::sync::Arc::as_ptr(c) as usize).unwrap_or(0),
            format!("{chat_id}|{}", self.canvas.file.as_ref().map(|f| f.path.as_str()).unwrap_or("")),
        );
        if marker == self.image_scan {
            return;
        }
        self.image_scan = marker;
        if let Some(file) = self.canvas.file.as_ref().filter(|f| f.kind == FileKind2::Image) {
            let path = file.path.clone();
            self.request_image(&path);
        }
        let Some(chat) = self.chat.clone() else { return };
        for item in build_transcript(&chat.messages, chat.writing.as_ref(), &chat.queue, chat.running()) {
            match item {
                Item::User { id, sources, .. } => {
                    for (n, source) in sources.iter().enumerate() {
                        match source {
                            ImageSource::Url(url) => self.request_image(url),
                            ImageSource::Inline { data, .. } => self.request_inline_image(&inline_key(&id, n), data),
                        }
                    }
                }
                Item::Assistant { blocks, .. } => {
                    for block in blocks {
                        if let Block::Fence { kind: FenceKind::Gallery | FenceKind::Cards, source, open: false, .. } = block
                            && let Some(items) = reply_items(&source)
                        {
                            for image in items.iter().filter_map(|i| i.image.as_deref()) {
                                self.request_image(image);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

/// The key an inline picture of a message is kept under.
pub fn inline_key(message: &str, n: usize) -> String {
    format!("inline:{message}:{n}")
}

/// The key a local New Tab wallpaper is kept under.
pub fn wallpaper_key(path: &str) -> String {
    format!("wallpaper:{path}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(w: u32, h: u32) -> Vec<u8> {
        let image = image::RgbaImage::from_pixel(w, h, image::Rgba([10, 200, 30, 255]));
        let mut out = std::io::Cursor::new(Vec::new());
        image.write_to(&mut out, image::ImageFormat::Png).unwrap();
        out.into_inner()
    }

    #[test]
    fn only_pictures_on_this_pim_have_an_address_to_fetch() {
        assert_eq!(api_path("/workspace/a b.png").as_deref(), Some("/api/files/content?path=%2Fworkspace%2Fa%20b.png"));
        assert_eq!(api_path("/api/images/abc").as_deref(), Some("/api/images/abc"));
        for refused in
            ["https://evil.test/x.png", "//evil.test/x.png", "/workspace/../etc/passwd.png", "/api/../x", "file:///etc/passwd", "data:image/png;base64,AA", ""]
        {
            assert_eq!(api_path(refused), None, "{refused}");
        }
    }

    #[test]
    fn pictures_are_recognised_by_extension_and_decoded_within_bounds() {
        assert!(is_image_path("/workspace/A.PNG") && is_image_path("x.jpeg") && is_image_path("x.webp") && is_image_path("x.gif"));
        assert!(!is_image_path("/workspace/notes.md") && !is_image_path("x.png.txt") && !is_image_path("svg"));
        let (w, h, rgba) = decode(&png(3, 2)).unwrap();
        assert_eq!((w, h, rgba.len()), (3, 2, 3 * 2 * 4));
        let (w, h, _) = decode(&png(4096, 8)).unwrap();
        assert_eq!((w, h), (2048, 4), "a wide picture is scaled to fit, keeping its shape");
        assert!(decode(b"not a picture").is_none());
    }

    #[test]
    fn a_picture_is_drawn_no_larger_than_itself_or_its_box() {
        assert_eq!(fit((100, 50), 360.0, 320.0), (100.0, 50.0));
        assert_eq!(fit((720, 360), 360.0, 320.0), (360.0, 180.0));
        assert_eq!(fit((100, 1000), 360.0, 320.0), (32.0, 320.0));
    }
}
