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
    MessageSquare,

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
    LayoutGrid,
    // Web parity sidebar & chat
    PanelLeft,
    PanelRight,
    Tag,
    Pin,
    PinOff,
    Download,
    Trash2,
    CornerDownRight,
    MoreHorizontal,
    MoreVertical,
    Menu,
    SquarePen,
    Loader2,
    Check,
    Contact,
    Package,
    Plug,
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
        LucideIcon::MessageSquare,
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
        LucideIcon::LayoutGrid,
        LucideIcon::PanelLeft,
        LucideIcon::PanelRight,
        LucideIcon::Tag,
        LucideIcon::Pin,
        LucideIcon::PinOff,
        LucideIcon::Download,
        LucideIcon::Trash2,
        LucideIcon::CornerDownRight,
        LucideIcon::MoreHorizontal,
        LucideIcon::MoreVertical,
        LucideIcon::Menu,
        LucideIcon::SquarePen,
        LucideIcon::Loader2,
        LucideIcon::Check,
        LucideIcon::Contact,
        LucideIcon::Package,
        LucideIcon::Plug,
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
            LucideIcon::MessageSquare => r#"<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>"#,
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
            LucideIcon::LayoutGrid => r#"<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>"#,
            LucideIcon::PanelLeft => r#"<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>"#,
            LucideIcon::PanelRight => r#"<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/>"#,
            LucideIcon::Tag => {
                r#"<path d="M20 12a2 2 0 0 0-2-2h-6a2 2 0 0 0-1.41.59l-5.09 5.09a1 1 0 0 0 0 1.41l3 3a1 1 0 0 0 1.41 0l5.09-5.09A2 2 0 0 0 17 13v-1z"/><circle cx="7.5" cy="7.5" r="1.5"/>"#
            }
            LucideIcon::Pin => r#"<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>"#,
            LucideIcon::Download => r#"<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>"#,
            LucideIcon::PinOff => r#"<path d="M12 3v4"/><circle cx="12" cy="18" r="3"/><path d="M9 21h6"/><path d="m2 2 20 20"/>"#,
            LucideIcon::Trash2 => {
                r#"<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>"#
            }
            LucideIcon::CornerDownRight => r#"<polyline points="15 10 20 15 15 20"/><path d="M4 4v7a4 4 0 0 0 4 4h12"/>"#,
            LucideIcon::MoreHorizontal => r#"<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>"#,
            LucideIcon::MoreVertical => r#"<circle cx="12" cy="12" r="1"/><circle cx="12" cy="5" r="1"/><circle cx="12" cy="19" r="1"/>"#,
            LucideIcon::Menu => r#"<path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h10"/>"#,
            LucideIcon::SquarePen => {
                r#"<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/>"#
            }
            LucideIcon::Loader2 => r#"<path d="M21 12a9 9 0 1 1-6.219-8.56"/>"#,
            LucideIcon::Check => r#"<path d="M20 6 9 17l-5-5"/>"#,
            LucideIcon::Contact => {
                r#"<path d="M16 4H8a4 4 0 0 0-4 4v8a4 4 0 0 0 4 4h8a4 4 0 0 0 4-4V8a4 4 0 0 0-4-4Z"/><path d="M16 8a2 2 0 0 0-2-2 2 2 0 0 0-2 2 2 2 0 0 0 2 2 2 2 0 0 0 2-2Z"/><path d="M12 14a4 4 0 0 0-4 4"/>"#
            }
            LucideIcon::Package => {
                r#"<path d="M21 8a2 2 0 0 1-1 1.73l-7 4a2 2 0 0 1-2 0l-7-4A2 2 0 0 1 3 8V8a2 2 0 0 1 1-1.73l7-4a2 2 0 0 1 2 0l7 4A2 2 0 0 1 21 8Z"/><path d="M3.3 7 12 12l8.7-5"/><path d="M12 22V12"/>"#
            }
            LucideIcon::Plug => r#"<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>"#,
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

thread_local! {
    /// Whether the view being built on this thread tints icons as sRGB; see [`tint_in_srgb`].
    static SRGB_TINT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// A [`Color`] is linear, and an icon's pixels are sRGB. The compact layout encodes one into the other, so that its
/// icons are exactly their token's color and stay visible on dark surfaces. The desktop keeps the deeper tint its
/// icons have always had.
pub fn tint_in_srgb(on: bool) {
    SRGB_TINT.set(on);
}

fn tinted(c: Color) -> Color {
    if !SRGB_TINT.get() {
        return c;
    }
    let encode = |v: f32| if v <= 0.003_130_8 { v * 12.92 } else { 1.055 * v.powf(1.0 / 2.4) - 0.055 };
    Color { r: encode(c.r), g: encode(c.g), b: encode(c.b), a: c.a }
}

fn color_to_rgba8(c: Color) -> [u8; 4] {
    let c = tinted(c);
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

/// Exact SVG path data for model maker logos (from web/src/components/model-logo.tsx, Lobe Icons MIT).
fn model_mark_paths(provider: &str, model_id: &str) -> &'static [&'static str] {
    let id = model_id.to_ascii_lowercase();
    let prov = provider.to_ascii_lowercase();
    if id.contains("deepseek") || prov.contains("deepseek") {
        &[
            "M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588z",
        ]
    } else if id.contains("claude") {
        &[
            "M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z",
        ]
    } else if prov.contains("anthropic") {
        &[
            "M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017l-1.344 3.46H0L6.57 3.522zm4.132 9.959L8.453 7.687 6.205 13.48H10.7z",
        ]
    } else if id.contains("gpt") || id.contains("openai") || id.contains("codex") || prov.contains("openai") {
        &[
            "M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z",
        ]
    } else if id.contains("gemini") || prov.contains("google") {
        &[
            "M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z",
        ]
    } else if id.contains("llama") || id.contains("meta") || id.contains("muse") || prov.contains("meta") {
        &[
            "M6.897 4c1.915 0 3.516.932 5.43 3.376l.282-.373c.19-.246.383-.484.58-.71l.313-.35C14.588 4.788 15.792 4 17.225 4c1.273 0 2.469.557 3.491 1.516l.218.213c1.73 1.765 2.917 4.71 3.053 8.026l.011.392.002.25c0 1.501-.28 2.759-.818 3.7l-.14.23-.108.153c-.301.42-.664.758-1.086 1.009l-.265.142-.087.04a3.493 3.493 0 01-.302.118 4.117 4.117 0 01-1.33.208c-.524 0-.996-.067-1.438-.215-.614-.204-1.163-.56-1.726-1.116l-.227-.235c-.753-.812-1.534-1.976-2.493-3.586l-1.43-2.41-.544-.895-1.766 3.13-.343.592C7.597 19.156 6.227 20 4.356 20c-1.21 0-2.205-.42-2.936-1.182l-.168-.184c-.484-.573-.837-1.311-1.043-2.189l-.067-.32a8.69 8.69 0 01-.136-1.288L0 14.468c.002-.745.06-1.49.174-2.23l.1-.573c.298-1.53.828-2.958 1.536-4.157l.209-.34c1.177-1.83 2.789-3.053 4.615-3.16L6.897 4z",
        ]
    } else if id.contains("mistral") || id.contains("devstral") || prov.contains("mistral") {
        &[
            "M3.428 3.4h3.429v3.428h3.429v3.429h-.002 3.431V6.828h3.427V3.4h3.43v13.714H24v3.429H13.714v-3.428h-3.428v-3.429h-3.43v3.428h3.43v3.429H0v-3.429h3.428V3.4zm10.286 13.715h3.428v-3.429h-3.427v3.429z",
        ]
    } else if id.contains("grok") || prov.contains("xai") {
        &[
            "M6.469 8.776L16.512 23h-4.464L2.005 8.776H6.47zm-.004 7.9l2.233 3.164L6.467 23H2l4.465-6.324zM22 2.582V23h-3.659V7.764L22 2.582zM22 1l-9.952 14.095-2.233-3.163L17.533 1H22z",
        ]
    } else {
        &["M12 2l2.4 7.2L22 12l-7.6 2.8L12 22l-2.4-7.2L2 12l7.6-2.8L12 2z"]
    }
}

fn rasterize_svg_cached(cache_key: String, svg: &str, size_pt: f32) -> Option<Pixels> {
    static CUSTOM_CACHE: OnceLock<Mutex<HashMap<String, Pixels>>> = OnceLock::new();
    let cache = CUSTOM_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(g) = cache.lock()
        && let Some(hit) = g.get(&cache_key)
    {
        return Some(hit.clone());
    }
    let px = (size_pt * HIDPI_SCALE).round().max(1.0) as u32;
    let opt = usvg::Options::default();
    let tree = usvg::Tree::from_str(svg, &opt).ok()?;
    let mut pixmap = tiny_skia::Pixmap::new(px, px)?;
    let sz = tree.size();
    let sx = px as f32 / sz.width().max(1.0);
    let sy = px as f32 / sz.height().max(1.0);
    resvg::render(&tree, tiny_skia::Transform::from_scale(sx, sy), &mut pixmap.as_mut());
    let mut rgba = pixmap.take();
    unpremultiply_rgba(&mut rgba);
    let surf = Pixels::from_rgba(px, px, rgba);
    if let Ok(mut g) = cache.lock() {
        g.insert(cache_key, surf.clone());
    }
    Some(surf)
}

fn color_hex(c: Color) -> String {
    let c = tinted(c);
    format!("#{:02x}{:02x}{:02x}", (c.r * 255.0).round() as u8, (c.g * 255.0).round() as u8, (c.b * 255.0).round() as u8)
}

/// Renders the provider/model mark SVG matching Pim web.
pub fn model_logo_el(provider: &str, model_id: &str, size: f32, color: Color) -> rune::El {
    let paths = model_mark_paths(provider, model_id);
    let hex = color_hex(color);
    let key = format!("model:{provider}:{model_id}:{}:{hex}:{}", (size * 10.0) as u32, (color.a * 100.0) as u32);
    let mut body = String::new();
    for d in paths {
        body.push_str(&format!("<path d='{d}' fill='{hex}' fill-opacity='{:.3}'/>", color.a));
    }
    let svg = format!("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'>{body}</svg>");
    if let Some(surf) = rasterize_svg_cached(key, &svg, size) {
        rune::el().size(size, size).shrink().pixels_fit(&surf, rune::SurfaceFit::Fit)
    } else {
        crate::widgets::icon_el(LucideIcon::Sparkles, size, color)
    }
}

/// Renders Pim web Slab Brain thinking-level meter SVG.
pub fn thinking_brain_el(level: Option<&str>, size: f32, color: Color) -> rune::El {
    let frac: f32 = match level.unwrap_or("off").to_ascii_lowercase().as_str() {
        "off" | "none" => 0.0,
        "minimal" => 0.25,
        "low" => 0.40,
        "medium" => 0.58,
        "high" => 0.76,
        "xhigh" => 0.90,
        "max" => 1.0,
        _ => 0.50,
    };
    let hex = color_hex(color);
    let key = format!("brain:{}:{}:{hex}:{}", (frac * 100.0) as u32, (size * 10.0) as u32, (color.a * 100.0) as u32);
    let brain = "M 12 5 C 10.6 2.1 6.4 3 6.2 6 C 3.3 6.1 2.2 9.1 3.9 11 C 1.9 13.3 3.6 16.2 6 16.3 C 6.3 19.7 10.6 20 12 17.6 C 13.4 20 17.7 19.7 18 16.3 C 20.4 16.2 22.1 13.3 20.1 11 C 21.8 9.1 20.7 6.1 17.8 6 C 17.6 3 13.4 2.1 12 5 Z";
    let top_y = 20.5 - frac * (20.5 - 1.5);
    let fill_block = if frac > 0.0 {
        format!(
            "<defs><clipPath id='b'><path d='{brain}'/></clipPath></defs><rect x='0' y='{top_y:.2}' width='24' height='24' fill='{hex}' fill-opacity='{:.3}' clip-path='url(#b)'/>",
            (color.a * 0.42).min(1.0)
        )
    } else {
        String::new()
    };
    let svg = format!(
        "<svg xmlns='http://www.w3.org/2000/svg' viewBox='1 0 22 22' fill='none'>{fill_block}<path d='{brain}' stroke='{hex}' stroke-opacity='{:.3}' stroke-width='1.85' stroke-linecap='round' stroke-linejoin='round'/><path d='M 12 5 V 17.6' stroke='{hex}' stroke-opacity='{:.3}' stroke-width='1.85' stroke-linecap='round'/></svg>",
        color.a, color.a
    );
    if let Some(surf) = rasterize_svg_cached(key, &svg, size) {
        rune::el().size(size, size).shrink().pixels_fit(&surf, rune::SurfaceFit::Fit)
    } else {
        crate::widgets::icon_el(LucideIcon::Sparkles, size, color)
    }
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
