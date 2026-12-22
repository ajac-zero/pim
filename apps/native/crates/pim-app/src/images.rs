//! Pictures the window draws: a workspace file, a picture sent with a message, a gallery's image. Each is fetched from
//! Pim and decoded off the UI thread, kept as pixels, and drawn once it is here. Only addresses on this Pim are ever
//! fetched; a reply cannot make the app load a picture from anywhere else.

use std::collections::HashMap;
use std::sync::Arc;

use base64::Engine as _;
use pim_client::model::{Agent, AgentIconSource};
use pim_client::transcript::{Block, FenceKind, ImageSource, Item, Step, ToolImage, build_transcript, markdown_image_urls, reply_items};
use resvg::{tiny_skia, usvg};
use rune::{Image as RuneImage, ImageCache as RuneImageCache, Pixels};

use crate::state::{FileKind2, Pim};
use crate::tabs::TabKind;
use crate::theme::Wallpaper;
use crate::tree::{ActivitySummary, NodeKind};

/// The longest side a decoded picture keeps: larger ones are scaled down, so a photo does not fill the GPU.
const MAX_EDGE: u32 = 2048;
/// The most bytes of a picture that is decoded.
const MAX_BYTES: usize = 20 * 1024 * 1024;

pub enum Slot {
    Loading,
    Ready { pixels: Pixels, image: RuneImage, size: (u32, u32), rgba: Arc<Vec<u8>> },
    Failed,
}

pub struct ImageCache {
    slots: HashMap<String, Slot>,
    rune_cache: Arc<RuneImageCache>,
}

impl Default for ImageCache {
    fn default() -> Self {
        ImageCache { slots: HashMap::new(), rune_cache: Arc::new(RuneImageCache::new(Arc::new(|| {}))) }
    }
}

impl ImageCache {
    pub fn get(&self, key: &str) -> Option<&Slot> {
        self.slots.get(key)
    }

    /// Returns a ready [`rune::Image`] handle for `Markdown::images`, if decoded.
    pub fn rune_image(&self, key: &str) -> Option<RuneImage> {
        match self.slots.get(key) {
            Some(Slot::Ready { image, .. }) => Some(image.clone()),
            _ => None,
        }
    }

    /// Puts a slot in the cache as it is, so a scene or a test can show a state without fetching.
    pub fn insert_slot(&mut self, key: String, slot: Slot) {
        self.slots.insert(key, slot);
    }

    /// Puts an already decoded picture in the cache, so a scene or a test can show one without fetching it.
    pub fn insert_rgba(&mut self, key: String, w: u32, h: u32, rgba: Vec<u8>) {
        if let Some(slot) = build_ready_slot(&self.rune_cache, w, h, rgba) {
            self.slots.insert(key, slot);
        }
    }
}

fn build_ready_slot(rune_cache: &RuneImageCache, w: u32, h: u32, rgba: Vec<u8>) -> Option<Slot> {
    let raw = Arc::new(rgba.clone());
    let image = rune_cache.rgba(w, h, rgba);
    image.wait().ok()?;
    let pixels = image.pixels().clone();
    Some(Slot::Ready { pixels, image, size: (w, h), rgba: raw })
}

/// Decodes percent-encoded UTF-8 sequences in a workspace path without touching plain spaces.
fn decode_percent(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Validates and canonicalizes a `/workspace/...` file path (matching `web/src/lib/files.ts::ownedImageUrl`).
pub fn canonical_workspace_path(reference: &str) -> Option<String> {
    let reference = reference.trim();
    if !reference.starts_with("/workspace/") {
        return None;
    }
    let decoded = decode_percent(reference)?;
    if !decoded.starts_with("/workspace/") {
        return None;
    }
    if decoded.chars().any(|c| matches!(c, '?' | '#' | '\\' | '\u{0000}'..='\u{001f}' | '\u{007f}'..='\u{009f}')) {
        return None;
    }
    let parts: Vec<&str> = decoded.split('/').collect();
    if parts.len() < 3 || parts[2..].iter().any(|part| part.is_empty() || *part == "." || *part == "..") {
        return None;
    }
    Some(decoded)
}

/// Whether a path names a picture the app draws (PNG, JPEG, WebP or GIF).
pub fn is_image_path(path: &str) -> bool {
    let lower = path.to_lowercase();
    let name = lower.split(['?', '#']).next().unwrap_or("");
    [".png", ".jpg", ".jpeg", ".webp", ".gif"].iter().any(|ext| name.ends_with(ext))
}

/// Where on this Pim a picture's reference is fetched from, when it is on this Pim: a workspace file
/// (`/workspace/images/...`, `/workspace/uploads/...`, `/workspace/.pim/captures/...`), or one of Pim's own
/// `/api/…` addresses (`/api/images/<id>`, `/api/coding/<id>/attachments/<id>`, `/api/files/content?path=...`).
/// A reference to anywhere else is not fetched.
pub fn api_path(reference: &str) -> Option<String> {
    let reference = reference.trim();
    if reference.starts_with("/workspace/") {
        let path = canonical_workspace_path(reference)?;
        return Some(format!("/api/files/content?path={}", pim_client::api::encode(&path)));
    }
    if reference.starts_with("/api/")
        && !reference.starts_with("//")
        && !reference.contains("..")
        && !reference.chars().any(|c| matches!(c, '\u{0000}'..='\u{001f}' | '\u{007f}'..='\u{009f}'))
    {
        return Some(reference.to_string());
    }
    None
}

/// RGBA pixels of a PNG, JPEG, WebP, GIF, or SVG, scaled down to fit [`MAX_EDGE`]; `None` when it cannot be read.
pub fn decode(bytes: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    if bytes.len() > MAX_BYTES {
        return None;
    }
    if let Ok(mut image) = image::load_from_memory(bytes) {
        if image.width().max(image.height()) > MAX_EDGE {
            image = image.thumbnail(MAX_EDGE, MAX_EDGE);
        }
        let rgba = image.to_rgba8();
        return Some((rgba.width(), rgba.height(), rgba.into_raw()));
    }
    decode_svg(bytes, 256)
}

/// Rasterizes an SVG document into straight RGBA pixels up to `target_edge` px on its longer side.
pub fn decode_svg(bytes: &[u8], target_edge: u32) -> Option<(u32, u32, Vec<u8>)> {
    if bytes.is_empty() || bytes.len() > 2 * 1024 * 1024 {
        return None;
    }
    let prefix = &bytes[..bytes.len().min(512)];
    let Ok(head) = std::str::from_utf8(prefix) else { return None };
    if !head.contains("<svg") {
        return None;
    }
    // Never read files or external resources from an untrusted SVG.
    let opts = usvg::Options {
        image_href_resolver: usvg::ImageHrefResolver { resolve_data: Box::new(|_, _, _| None), resolve_string: Box::new(|_, _| None) },
        ..Default::default()
    };
    let tree = usvg::Tree::from_data(bytes, &opts).ok()?;
    let size = tree.size();
    let (sw, sh) = (size.width().max(1.0), size.height().max(1.0));
    let scale = (target_edge.min(MAX_EDGE) as f32 / sw.max(sh)).max(0.01);
    let w = (sw * scale).ceil().clamp(1.0, MAX_EDGE as f32) as u32;
    let h = (sh * scale).ceil().clamp(1.0, MAX_EDGE as f32) as u32;
    let mut pixmap = tiny_skia::Pixmap::new(w, h)?;
    let ts = tiny_skia::Transform::from_scale(w as f32 / sw, h as f32 / sh);
    resvg::render(&tree, ts, &mut pixmap.as_mut());
    // Convert premultiplied RGBA from tiny-skia to straight RGBA expected by `Pixels::from_rgba`.
    let mut rgba = pixmap.take();
    unpremultiply_rgba(&mut rgba);
    Some((w, h, rgba))
}

/// Converts premultiplied RGBA8 (as produced by `tiny_skia::Pixmap`) into straight RGBA8.
pub fn unpremultiply_rgba(rgba: &mut [u8]) {
    for px in rgba.as_chunks_mut::<4>().0 {
        let a = px[3];
        if a > 0 && a < 255 {
            let af = a as f32 / 255.0;
            px[0] = ((px[0] as f32 / af).round().clamp(0.0, 255.0)) as u8;
            px[1] = ((px[1] as f32 / af).round().clamp(0.0, 255.0)) as u8;
            px[2] = ((px[2] as f32 / af).round().clamp(0.0, 255.0)) as u8;
        }
    }
}

/// Cache key under which an agent's resolved icon source is stored in [`ImageCache`].
pub fn agent_icon_key(source: &AgentIconSource) -> String {
    match source {
        AgentIconSource::PimApi(path) => format!("agent-icon:{path}"),
        AgentIconSource::ExternalUrl(url) => format!("agent-icon:{url}"),
    }
}

/// Cache key for an agent's image icon, if the agent has a fetchable icon source.
pub fn agent_icon_cache_key(agent: &Agent) -> Option<String> {
    agent.icon_source().map(|src| agent_icon_key(&src))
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
        let key = reference.trim().to_string();
        if key.is_empty() || self.images.slots.contains_key(&key) {
            return;
        }
        let Some(path) = api_path(&key) else {
            // Not on this Pim: never fetched, and drawn as a picture that is not there.
            self.images.slots.insert(key, Slot::Failed);
            return;
        };
        if self.conn.is_none() {
            return;
        }
        self.images.slots.insert(key.clone(), Slot::Loading);
        let done = key.clone();
        let rune_cache = Arc::clone(&self.images.rune_cache);
        self.run_with(
            move |c| match c.get_bytes(&path) {
                Ok(bytes) => Ok(decode(&bytes).and_then(|(w, h, rgba)| build_ready_slot(&rune_cache, w, h, rgba))),
                Err(e) if e.is_unauthorized() => Err(e),
                Err(_) => Ok(None),
            },
            move |s, slot, tx| {
                s.image_slot_ready(done, slot);
                tx.instant();
            },
            move |s, e, tx| {
                s.images.slots.insert(key, Slot::Failed);
                if e.is_unauthorized() {
                    s.fail(e);
                }
                tx.instant();
            },
        );
    }

    /// Starts decoding a picture that was sent inline (base64).
    pub fn request_inline_image(&mut self, key: &str, data: &str) {
        if self.images.slots.contains_key(key) {
            return;
        }
        let rune_cache = Arc::clone(&self.images.rune_cache);
        if self.conn.is_none() || self.handle.is_none() {
            let slot = base64::engine::general_purpose::STANDARD
                .decode(data.as_bytes())
                .ok()
                .and_then(|bytes| decode(&bytes))
                .and_then(|(w, h, rgba)| build_ready_slot(&rune_cache, w, h, rgba));
            self.image_slot_ready(key.to_string(), slot);
            return;
        }
        self.images.slots.insert(key.to_string(), Slot::Loading);
        let (key, data) = (key.to_string(), data.to_string());
        let done = key.clone();
        self.run_with(
            move |_| {
                Ok(base64::engine::general_purpose::STANDARD
                    .decode(data.as_bytes())
                    .ok()
                    .and_then(|bytes| decode(&bytes))
                    .and_then(|(w, h, rgba)| build_ready_slot(&rune_cache, w, h, rgba)))
            },
            move |s, slot, tx| {
                s.image_slot_ready(done, slot);
                tx.instant();
            },
            move |s, _, tx| {
                s.images.slots.insert(key, Slot::Failed);
                tx.instant();
            },
        );
    }

    fn image_slot_ready(&mut self, key: String, slot: Option<Slot>) {
        self.images.slots.insert(key, slot.unwrap_or(Slot::Failed));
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
        let rune_cache = Arc::clone(&self.images.rune_cache);
        let Some(handle) = self.handle.clone() else {
            let slot = std::fs::read(&path_owned).ok().and_then(|bytes| decode(&bytes)).and_then(|(w, h, rgba)| build_ready_slot(&rune_cache, w, h, rgba));
            self.image_slot_ready(done, slot);
            return;
        };
        std::thread::spawn(move || {
            let slot = std::fs::read(&path_owned).ok().and_then(|bytes| decode(&bytes)).and_then(|(w, h, rgba)| build_ready_slot(&rune_cache, w, h, rgba));
            handle.update(move |s, tx| {
                s.image_slot_ready(done, slot);
                tx.instant();
            });
        });
    }

    /// Starts fetching and decoding an agent's image icon asynchronously (never blocking the UI thread).
    /// Hits the Pim server with the user's Bearer token for `/api/...` paths and fetches external
    /// HTTP(S) URLs without attaching the Pim token.
    pub fn request_agent_icon_source(&mut self, source: AgentIconSource) {
        let key = agent_icon_key(&source);
        if self.images.slots.contains_key(&key) || self.conn.is_none() {
            return;
        }
        self.images.slots.insert(key.clone(), Slot::Loading);
        let done = key.clone();
        let rune_cache = Arc::clone(&self.images.rune_cache);
        self.run_with(
            move |c| {
                let bytes = match &source {
                    AgentIconSource::PimApi(path) => match c.get_bytes(path) {
                        Ok(b) => Some(b),
                        Err(e) if e.is_unauthorized() => return Err(e),
                        Err(_) => None,
                    },
                    AgentIconSource::ExternalUrl(url) => c.get_external_bytes(url).ok(),
                };
                Ok(bytes.and_then(|b| decode(&b)).and_then(|(w, h, rgba)| build_ready_slot(&rune_cache, w, h, rgba)))
            },
            move |s, slot, tx| {
                s.image_slot_ready(done, slot);
                tx.instant();
            },
            move |s, e, tx| {
                s.images.slots.insert(key, Slot::Failed);
                if e.is_unauthorized() {
                    s.fail(e);
                }
                tx.instant();
            },
        );
    }

    /// Requests real image icons for every loaded agent that has one and isn't yet cached or loading.
    pub fn request_agent_icons(&mut self) {
        let pending: Vec<AgentIconSource> =
            self.agents.iter().filter_map(Agent::icon_source).filter(|src| !self.images.slots.contains_key(&agent_icon_key(src))).collect();
        for source in pending {
            self.request_agent_icon_source(source);
        }
    }

    fn request_blocks_images(&mut self, msg_id: &str, blocks: &[Block]) {
        for (n, block) in blocks.iter().enumerate() {
            match block {
                Block::Markdown(src) => {
                    for url in markdown_image_urls(src) {
                        self.request_image(&url);
                    }
                }
                Block::Image(ImageSource::Url(url)) => self.request_image(url),
                Block::Image(ImageSource::Inline { data, .. }) => self.request_inline_image(&inline_key(&format!("{msg_id}-blk"), n), data),
                Block::Fence { kind: FenceKind::Gallery | FenceKind::Cards, source, .. } => {
                    if let Some(items) = reply_items(source) {
                        for image in items.iter().filter_map(|i| i.image.as_deref()) {
                            self.request_image(image);
                        }
                    }
                }
                _ => {}
            }
        }
    }

    /// The activities of the active branch that show their steps.
    fn open_activities(&self) -> Vec<&ActivitySummary> {
        let Some(tree) = self.active_tree() else { return Vec::new() };
        tree.active_path()
            .into_iter()
            .filter_map(|n| match &n.kind {
                NodeKind::Assistant { activity, .. } => activity.as_ref(),
                _ => None,
            })
            .chain(tree.trailing_activity.as_ref())
            .filter(|a| self.activity_open(a))
            .collect()
    }

    /// Asks for every picture the open chat, the open file, loaded agents, and any custom wallpaper show.
    /// Cheap when nothing changed since the last frame.
    pub fn request_images(&mut self) {
        self.request_agent_icons();
        if let Wallpaper::CustomImage(path) = &self.prefs.wallpaper.clone() {
            self.request_local_wallpaper(path);
        }
        let chat_id = match &self.tabs.active_tab().kind {
            TabKind::Chat { chat_id } => chat_id.clone(),
            _ => String::new(),
        };
        let tree_count = self.active_tree().map(|tr| tr.nodes.len()).unwrap_or(0);
        let file_sig = self.canvas.file.as_ref().map(|f| format!("{}:{}:{}", f.path, f.loading, f.edit.text.len())).unwrap_or_default();
        let connected = self.conn.is_some();
        let open = self.open_activities().iter().map(|a| a.id.as_str()).collect::<Vec<_>>().join(",");
        let marker =
            (self.chat.as_ref().map(|c| std::sync::Arc::as_ptr(c) as usize).unwrap_or(0), format!("{connected}|{chat_id}|{tree_count}|{file_sig}|{open}"));
        if marker == self.image_scan {
            return;
        }
        self.image_scan = marker;
        if let Some(file) = self.canvas.file.as_ref() {
            match file.kind {
                FileKind2::Image => {
                    let path = file.path.clone();
                    self.request_image(&path);
                }
                FileKind2::Markdown if !file.loading => {
                    let urls = markdown_image_urls(&file.edit.text);
                    for url in urls {
                        self.request_image(&url);
                    }
                }
                _ => {}
            }
        }
        if let Some(chat) = self.chat.clone() {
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
                    Item::Assistant { id, blocks, .. } => self.request_blocks_images(&id, &blocks),
                    _ => {}
                }
            }
        }
        // Also scan any local fork nodes in the active ConversationTree (which may not be in `self.chat`).
        let tree_nodes: Vec<(String, Vec<Block>, Vec<ImageSource>)> = self
            .active_tree()
            .map(|tr| {
                tr.active_path()
                    .into_iter()
                    .filter_map(|n| match &n.kind {
                        NodeKind::Assistant { blocks, .. } => Some((n.id.clone(), blocks.clone(), Vec::new())),
                        NodeKind::User { sources, .. } => Some((n.id.clone(), Vec::new(), sources.clone())),
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default();
        for (id, blocks, sources) in tree_nodes {
            self.request_blocks_images(&id, &blocks);
            for (n, source) in sources.iter().enumerate() {
                match source {
                    ImageSource::Url(url) => self.request_image(url),
                    ImageSource::Inline { data, .. } => self.request_inline_image(&inline_key(&id, n), data),
                }
            }
        }
        // A tool's pictures are fetched once its activity is open.
        let tool_images: Vec<ToolImage> = self
            .open_activities()
            .into_iter()
            .flat_map(|a| &a.steps)
            .filter_map(|step| match step {
                Step::Tool { images, .. } => Some(images),
                Step::Thinking { .. } => None,
            })
            .flatten()
            .cloned()
            .collect();
        for image in tool_images {
            match &image.source {
                ImageSource::Url(_) => self.request_image(&image.key),
                ImageSource::Inline { data, .. } => self.request_inline_image(&image.key, data),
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
        assert_eq!(api_path("/workspace/a%20b.png").as_deref(), Some("/api/files/content?path=%2Fworkspace%2Fa%20b.png"));
        assert_eq!(
            api_path("/workspace/images/pim-final-daylight-chat.png").as_deref(),
            Some("/api/files/content?path=%2Fworkspace%2Fimages%2Fpim-final-daylight-chat.png")
        );
        assert_eq!(api_path("/workspace/uploads/photo.jpg").as_deref(), Some("/api/files/content?path=%2Fworkspace%2Fuploads%2Fphoto.jpg"));
        assert_eq!(api_path("/workspace/.pim/captures/shot.webp").as_deref(), Some("/api/files/content?path=%2Fworkspace%2F.pim%2Fcaptures%2Fshot.webp"));
        assert_eq!(api_path("/api/images/abc").as_deref(), Some("/api/images/abc"));
        assert_eq!(api_path("/api/coding/t1/attachments/a1").as_deref(), Some("/api/coding/t1/attachments/a1"));
        for refused in [
            "https://evil.test/x.png",
            "//evil.test/x.png",
            "/workspace/../etc/passwd.png",
            "/workspace/%2e%2e/etc/passwd.png",
            "/workspace/x.png?foo=bar",
            "/api/../x",
            "file:///etc/passwd",
            "data:image/png;base64,AA",
            "",
        ] {
            assert_eq!(api_path(refused), None, "{refused}");
        }
    }

    #[test]
    fn decodes_png_jpeg_webp_and_gif_formats() {
        let img = image::RgbaImage::from_pixel(4, 3, image::Rgba([20, 140, 220, 255]));
        for fmt in [image::ImageFormat::Png, image::ImageFormat::Jpeg, image::ImageFormat::WebP, image::ImageFormat::Gif] {
            let mut buf = std::io::Cursor::new(Vec::new());
            if fmt == image::ImageFormat::Jpeg {
                image::DynamicImage::ImageRgba8(img.clone()).to_rgb8().write_to(&mut buf, fmt).unwrap();
            } else {
                img.write_to(&mut buf, fmt).unwrap();
            }
            let (w, h, rgba) = decode(&buf.into_inner()).unwrap_or_else(|| panic!("decode failed for {fmt:?}"));
            assert_eq!((w, h, rgba.len()), (4, 3, 4 * 3 * 4), "{fmt:?}");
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

    #[test]
    fn svg_agent_icons_decode_to_rgba_pixels() {
        let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#007aff"/></svg>"##;
        let (w, h, rgba) = decode(svg).expect("valid svg decodes");
        assert_eq!((w, h), (256, 256));
        assert_eq!(rgba.len(), (w * h * 4) as usize);
        // Center pixel should be opaque Apple blue.
        let mid = ((128 * 256 + 128) * 4) as usize;
        assert!(rgba[mid + 3] > 250 && rgba[mid + 2] > 240 && rgba[mid] < 10);
    }
}
