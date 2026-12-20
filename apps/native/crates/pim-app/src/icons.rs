#![allow(dead_code)]
//! Bundled Lucide vector icon pack (MIT license, 24x24 viewBox, 1.75px rounded stroke) rasterized
//! locally via `resvg` / `usvg` at HiDPI scale and cached as tinted [`rune::Pixels`].
//!
//! Zero external network fetches at runtime: every SVG body is embedded as a static string, tinted
//! cleanly to the active theme's ink or accent color, and rasterized once per `(icon, px, rgba)`.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use resvg::{tiny_skia, usvg};
use rune::{Color, El, Pixels, SurfaceFit, el};

use crate::images::unpremultiply_rgba;

/// Rasterization scale factor for crisp Retina / HiDPI icon strokes.
pub const HIDPI_SCALE: f32 = 2.0;
/// Lucide canonical stroke width inside its 24x24 viewBox (Apple SF-Symbols-grade proportions).
pub const STROKE_WIDTH: f32 = 1.75;
/// Soft upper bound on cached rasterized icon entries so theme switching stays bounded in memory.
const MAX_CACHE_ENTRIES: usize = 512;

/// Every Lucide icon used across Native Pim v2.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LucideIcon {
    // Active tab icon-only toolbar
    Monitor,
    Search,
    Terminal,
    Gauge,
    Info,
    GitBranch,
    Pencil,
    Plus,
    X,

    // Per-message action bar
    Reply,
    RotateCcw,
    FoldVertical,
    Copy,

    // Composer & PiP controls
    Paperclip,
    Image,
    ArrowUp,
    Square,
    Minimize2,
    Maximize2,

    // Popover & page navigation
    Bot,
    Folder,
    FileText,
    Code2,
    ShieldCheck,
    Clock,
    BookOpen,
    Bell,
    Settings,
    LogOut,
    ExternalLink,

    // Activity, forks, cards & accents
    ChevronDown,
    ChevronRight,
    ChevronLeft,
    Wrench,
    Sparkles,
    // Web parity sidebar & chat
    PanelLeft,
    PanelRight,
    Tag,
    Pin,
    PinOff,
    Trash2,
    MoreHorizontal,
    Loader2,
    Check,
    Contact,
    Package,
}

impl LucideIcon {
    /// Complete list of bundled Lucide icons, used by tests to verify every SVG parses and renders.
    #[cfg(test)]
    pub const ALL: &'static [LucideIcon] = &[
        LucideIcon::Monitor,
        LucideIcon::Search,
        LucideIcon::Terminal,
        LucideIcon::Gauge,
        LucideIcon::Info,
        LucideIcon::GitBranch,
        LucideIcon::Pencil,
        LucideIcon::Plus,
        LucideIcon::X,
        LucideIcon::Reply,
        LucideIcon::RotateCcw,
        LucideIcon::FoldVertical,
        LucideIcon::Copy,
        LucideIcon::Paperclip,
        LucideIcon::Image,
        LucideIcon::ArrowUp,
        LucideIcon::Square,
        LucideIcon::Minimize2,
        LucideIcon::Maximize2,
        LucideIcon::Bot,
        LucideIcon::Folder,
        LucideIcon::FileText,
        LucideIcon::Code2,
        LucideIcon::ShieldCheck,
        LucideIcon::Clock,
        LucideIcon::BookOpen,
        LucideIcon::Bell,
        LucideIcon::Settings,
        LucideIcon::LogOut,
        LucideIcon::ExternalLink,
        LucideIcon::ChevronDown,
        LucideIcon::ChevronRight,
        LucideIcon::ChevronLeft,
        LucideIcon::Wrench,
        LucideIcon::Sparkles,
        LucideIcon::PanelLeft,
        LucideIcon::PanelRight,
        LucideIcon::Tag,
        LucideIcon::Pin,
        LucideIcon::PinOff,
        LucideIcon::Trash2,
        LucideIcon::MoreHorizontal,
        LucideIcon::Loader2,
        LucideIcon::Check,
        LucideIcon::Contact,
        LucideIcon::Package,
    ];

    /// Embedded Lucide SVG geometry inside a `0 0 24 24` viewBox (MIT license, https://lucide.dev).
    pub const fn svg_body(self) -> &'static str {
        match self {
            LucideIcon::Monitor => {
                r#"<rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/>"#
            }
            LucideIcon::Search => r#"<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>"#,
            LucideIcon::Terminal => r#"<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>"#,
            LucideIcon::Gauge => r#"<path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>"#,
            LucideIcon::Info => r#"<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>"#,
            LucideIcon::GitBranch => {
                r#"<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>"#
            }
            LucideIcon::Pencil => {
                r#"<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>"#
            }
            LucideIcon::Plus => r#"<path d="M5 12h14"/><path d="M12 5v14"/>"#,
            LucideIcon::X => r#"<path d="M18 6 6 18"/><path d="m6 6 12 12"/>"#,
            LucideIcon::Reply => r#"<polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/>"#,
            LucideIcon::RotateCcw => r#"<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>"#,
            LucideIcon::FoldVertical => {
                r#"<path d="M12 22v-6"/><path d="M12 8V2"/><path d="M4 12H2"/><path d="M10 12H8"/><path d="M16 12h-2"/><path d="M22 12h-2"/><path d="m15 19-3-3-3 3"/><path d="m15 5-3 3-3-3"/>"#
            }
            LucideIcon::Copy => {
                r#"<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>"#
            }
            LucideIcon::Paperclip => {
                r#"<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>"#
            }
            LucideIcon::Image => {
                r#"<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>"#
            }
            LucideIcon::ArrowUp => r#"<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>"#,
            LucideIcon::Square => r#"<rect width="12" height="12" x="6" y="6" rx="2" fill="currentColor" stroke="none"/>"#,
            LucideIcon::Minimize2 => {
                r#"<polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" x2="21" y1="10" y2="3"/><line x1="3" x2="10" y1="21" y2="14"/>"#
            }
            LucideIcon::Maximize2 => {
                r#"<polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/>"#
            }
            LucideIcon::Bot => {
                r#"<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>"#
            }
            LucideIcon::Folder => {
                r#"<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>"#
            }
            LucideIcon::FileText => {
                r#"<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>"#
            }
            LucideIcon::Code2 => r#"<path d="m18 16 4-4-4-4"/><path d="m6 8-4 4 4 4"/><path d="m14.5 4-5 16"/>"#,
            LucideIcon::ShieldCheck => {
                r#"<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>"#
            }
            LucideIcon::Clock => r#"<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>"#,
            LucideIcon::BookOpen => {
                r#"<path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>"#
            }
            LucideIcon::Bell => r#"<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>"#,
            LucideIcon::Settings => {
                r#"<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>"#
            }
            LucideIcon::LogOut => {
                r#"<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/>"#
            }
            LucideIcon::ExternalLink => r#"<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>"#,
            LucideIcon::ChevronDown => r#"<path d="m6 9 6 6 6-6"/>"#,
            LucideIcon::ChevronRight => r#"<path d="m9 18 6-6-6-6"/>"#,
            LucideIcon::ChevronLeft => r#"<path d="m15 18-6-6 6-6"/>"#,
            LucideIcon::Wrench => {
                r#"<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>"#
            }
            LucideIcon::Sparkles => {
                r#"<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/><path d="M4 17v2"/><path d="M5 18H3"/>"#
            }
            LucideIcon::PanelLeft => r#"<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>"#,
            LucideIcon::PanelRight => r#"<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/>"#,
            LucideIcon::Tag => {
                r#"<path d="M20 12a2 2 0 0 0-2-2h-6a2 2 0 0 0-1.41.59l-5.09 5.09a1 1 0 0 0 0 1.41l3 3a1 1 0 0 0 1.41 0l5.09-5.09A2 2 0 0 0 17 13v-1z"/><circle cx="7.5" cy="7.5" r="1.5"/>"#
            }
            LucideIcon::Pin => r#"<path d="M12 3v8"/><circle cx="12" cy="18" r="3"/><path d="M9 21h6"/>"#,
            LucideIcon::PinOff => r#"<path d="M12 3v4"/><circle cx="12" cy="18" r="3"/><path d="M9 21h6"/><path d="m2 2 20 20"/>"#,
            LucideIcon::Trash2 => {
                r#"<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>"#
            }
            LucideIcon::MoreHorizontal => r#"<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>"#,
            LucideIcon::Loader2 => r#"<path d="M21 12a9 9 0 1 1-6.219-8.56"/>"#,
            LucideIcon::Check => r#"<path d="M20 6 9 17l-5-5"/>"#,
            LucideIcon::Contact => {
                r#"<path d="M16 4H8a4 4 0 0 0-4 4v8a4 4 0 0 0 4 4h8a4 4 0 0 0 4-4V8a4 4 0 0 0-4-4Z"/><path d="M16 8a2 2 0 0 0-2-2 2 2 0 0 0-2 2 2 2 0 0 0 2 2 2 2 0 0 0 2-2Z"/><path d="M12 14a4 4 0 0 0-4 4"/>"#
            }
            LucideIcon::Package => {
                r#"<path d="M21 8a2 2 0 0 1-1 1.73l-7 4a2 2 0 0 1-2 0l-7-4A2 2 0 0 1 3 8V8a2 2 0 0 1 1-1.73l7-4a2 2 0 0 1 2 0l7 4A2 2 0 0 1 21 8Z"/><path d="M3.3 7 12 12l8.7-5"/><path d="M12 22V12"/>"#
            }
        }
    }

    /// Builds a standalone 24x24 Lucide SVG document tinted to `color`.
    pub fn svg_document(self, color: Color) -> String {
        let [r, g, b, _] = color_to_rgba8(color);
        let hex = format!("#{r:02x}{g:02x}{b:02x}");
        let opacity = color.a.clamp(0.0, 1.0);
        let body = self.svg_body().replace("currentColor", &hex);
        format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="{hex}" stroke-width="{STROKE_WIDTH}" stroke-linecap="round" stroke-linejoin="round"><g opacity="{opacity:.4}">{body}</g></svg>"#
        )
    }
}

fn color_to_rgba8(c: Color) -> [u8; 4] {
    [
        (c.r.clamp(0.0, 1.0) * 255.0).round() as u8,
        (c.g.clamp(0.0, 1.0) * 255.0).round() as u8,
        (c.b.clamp(0.0, 1.0) * 255.0).round() as u8,
        (c.a.clamp(0.0, 1.0) * 255.0).round() as u8,
    ]
}

fn pixel_size_for(logical_size: f32, scale: f32) -> u32 {
    (logical_size * scale).round().clamp(8.0, 256.0) as u32
}

/// Rasterizes a bundled Lucide SVG icon at `logical_size * scale` pixels tinted to `color`.
/// Returns `(width, height, straight_rgba8)`.
pub fn rasterize_rgba(icon: LucideIcon, logical_size: f32, scale: f32, color: Color) -> Option<(u32, u32, Vec<u8>)> {
    let px = pixel_size_for(logical_size, scale);
    let svg = icon.svg_document(color);
    let tree = usvg::Tree::from_str(&svg, &usvg::Options::default()).ok()?;
    let mut pixmap = tiny_skia::Pixmap::new(px, px)?;
    let factor = px as f32 / 24.0;
    resvg::render(&tree, tiny_skia::Transform::from_scale(factor, factor), &mut pixmap.as_mut());
    let mut rgba = pixmap.take();
    unpremultiply_rgba(&mut rgba);
    Some((px, px, rgba))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct IconCacheKey {
    icon: LucideIcon,
    px: u32,
    rgba: [u8; 4],
}

/// Bounded in-memory cache of rasterized, tinted Lucide icons as [`Pixels`].
#[derive(Default)]
pub struct IconCache {
    entries: HashMap<IconCacheKey, Pixels>,
    renders: usize,
    hits: usize,
}

impl IconCache {
    pub fn get_or_rasterize(&mut self, icon: LucideIcon, logical_size: f32, scale: f32, color: Color) -> Option<Pixels> {
        let key = IconCacheKey { icon, px: pixel_size_for(logical_size, scale), rgba: color_to_rgba8(color) };
        if let Some(pixels) = self.entries.get(&key) {
            self.hits += 1;
            return Some(pixels.clone());
        }
        let (w, h, rgba) = rasterize_rgba(icon, logical_size, scale, color)?;
        let pixels = Pixels::from_rgba(w, h, rgba);
        if self.entries.len() >= MAX_CACHE_ENTRIES {
            self.entries.clear();
        }
        self.entries.insert(key, pixels.clone());
        self.renders += 1;
        Some(pixels)
    }

    #[cfg(test)]
    pub fn stats(&self) -> (usize, usize, usize) {
        (self.entries.len(), self.renders, self.hits)
    }
}

fn global_cache() -> &'static Mutex<IconCache> {
    static CACHE: OnceLock<Mutex<IconCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(IconCache::default()))
}

/// Renders a crisp, HiDPI-cached Lucide vector icon tinted to `color` at `size` logical points.
pub fn lucide(icon: LucideIcon, size: f32, color: Color) -> El {
    let pixels = global_cache().lock().ok().and_then(|mut cache| cache.get_or_rasterize(icon, size, HIDPI_SCALE, color));
    match pixels {
        Some(px) => el().size(size, size).pixels_fit(&px, SurfaceFit::Fit),
        None => el().size(size, size),
    }
}

/// Renders the official 8x4 pixel-art Pim logo (matching web/public/favicon.svg) at the requested height.
pub fn pim_logo_el(height: f32) -> rune::El {
    use rune::el;
    let cell = (height / 4.0).max(1.0);
    let w = cell * 8.0;
    let h = cell * 4.0;
    let coral = Color::srgb(0xe48a7a);
    let blue = Color::srgb(0x4f8eb3);
    let amber = Color::srgb(0xeab65d);
    let purple = Color::srgb(0xa88cd6);
    let rects: [(f32, f32, f32, f32, Color); 12] = [
        (0.0, 0.0, 3.0, 1.0, coral),
        (0.0, 1.0, 1.0, 1.0, blue),
        (2.0, 1.0, 1.0, 1.0, coral),
        (4.0, 1.0, 4.0, 1.0, purple),
        (0.0, 2.0, 2.0, 1.0, blue),
        (3.0, 2.0, 1.0, 1.0, amber),
        (5.0, 2.0, 1.0, 1.0, purple),
        (7.0, 2.0, 1.0, 1.0, purple),
        (0.0, 3.0, 1.0, 1.0, blue),
        (3.0, 3.0, 1.0, 1.0, amber),
        (5.0, 3.0, 1.0, 1.0, purple),
        (7.0, 3.0, 1.0, 1.0, purple),
    ];
    let mut box_el = el().w(w).h(h).shrink();
    for (x, y, rw, rh, col) in rects {
        box_el = box_el.child(el().absolute(x * cell, y * cell).w(rw * cell).h(rh * cell).fill(col));
    }
    box_el
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_bundled_lucide_icon_rasterizes_with_visible_tinted_pixels() {
        let accent = Color { r: 0.0, g: 0.48, b: 1.0, a: 1.0 };
        for &icon in LucideIcon::ALL {
            let (w, h, rgba) = rasterize_rgba(icon, 16.0, HIDPI_SCALE, accent).unwrap_or_else(|| panic!("icon {icon:?} failed to rasterize"));
            assert_eq!((w, h), (32, 32), "16pt @ 2x HiDPI should rasterize to 32x32 px for {icon:?}");
            assert_eq!(rgba.len(), (w * h * 4) as usize);

            let mut opaque_count = 0usize;
            for px in rgba.as_chunks::<4>().0 {
                if px[3] > 200 {
                    opaque_count += 1;
                    // Strong blue accent tint: B >> R, G ~ 122.
                    assert!(px[2] > 220 && px[0] < 30, "icon {icon:?} pixel {px:?} should reflect blue tint");
                }
            }
            assert!(opaque_count > 10, "icon {icon:?} should paint visible strokes (got {opaque_count} opaque pixels)");
        }
    }

    #[test]
    fn icon_cache_reuses_rasterized_entries_and_separates_colors_and_sizes() {
        let mut cache = IconCache::default();
        let ink_light = Color { r: 0.11, g: 0.11, b: 0.12, a: 1.0 };
        let ink_accent = Color { r: 0.0, g: 0.48, b: 1.0, a: 1.0 };

        assert!(cache.get_or_rasterize(LucideIcon::Search, 16.0, HIDPI_SCALE, ink_light).is_some());
        assert!(cache.get_or_rasterize(LucideIcon::Search, 16.0, HIDPI_SCALE, ink_light).is_some());
        assert_eq!(cache.stats(), (1, 1, 1), "second lookup with same icon/size/color hits cache");

        // Changing tint color or size creates a distinct cached rasterization.
        assert!(cache.get_or_rasterize(LucideIcon::Search, 16.0, HIDPI_SCALE, ink_accent).is_some());
        assert!(cache.get_or_rasterize(LucideIcon::Search, 22.0, HIDPI_SCALE, ink_light).is_some());
        assert_eq!(cache.stats(), (3, 3, 1));

        // Semi-transparent tint preserves alpha scaling.
        let (_, _, faded) = rasterize_rgba(LucideIcon::Plus, 16.0, HIDPI_SCALE, Color { r: 1.0, g: 0.0, b: 0.0, a: 0.5 }).unwrap();
        let max_alpha = faded.as_chunks::<4>().0.iter().map(|p| p[3]).max().unwrap_or(0);
        assert!((110..=145).contains(&max_alpha), "0.5 alpha tint should cap peak alpha near 128, got {max_alpha}");
    }
}
