//! Shared Apple macOS Sequoia UI primitives: crisp 16pt icons, circular agent medallions, user avatars, frosted
//! surfaces, pills, hairlines, and vector ring helpers.

use rune::tok::TextStyle;
use rune::{BackdropBlur, Color, El, Icon, LineCap, Shape, canvas, col, el, icon, row, text};

use crate::state::Pim;
use crate::theme::Tokens;

macro_rules! icons {
    ($($name:ident = $body:expr;)*) => {
        $(pub static $name: Icon = Icon { name: concat!("pim-", stringify!($name)), view: 16.0, body: $body };)*
    };
}

icons! {
    PLUS = r#"<path d="M8 3.5V12.5M3.5 8H12.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#;
    SEARCH = r#"<circle cx="7" cy="7" r="3.8" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M10 10L12.8 12.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#;
    OUTPOST = r#"<rect x="2.5" y="3.2" width="11" height="7.2" rx="1.8" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M6 13H10M8 10.6V13" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>"#;
    TERMINAL = r#"<path d="M3.6 5.2L6.8 8L3.6 10.8M8.4 10.8H12.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    INFO = r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.35" fill="none"/><path d="M8 7.3V10.8" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/><circle cx="8" cy="5.2" r="0.85" fill="currentColor"/>"#;
    MINIMAP = r#"<circle cx="5" cy="3.8" r="1.5" stroke="currentColor" stroke-width="1.3" fill="none"/><circle cx="5" cy="12.2" r="1.5" stroke="currentColor" stroke-width="1.3" fill="none"/><circle cx="11.2" cy="8.5" r="1.5" stroke="currentColor" stroke-width="1.3" fill="none"/><path d="M5 5.3V10.7M5 6.4C5 8.2 7.5 8.5 9.7 8.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" fill="none"/>"#;
    PENCIL = r#"<path d="M10.8 3.2L12.8 5.2L6 12H3.6V9.6L10.8 3.2Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" fill="none"/>"#;
    REPLY = r#"<path d="M6.4 5L3.2 8.2L6.4 11.4M3.5 8.2H9.6C11.4 8.2 12.8 9.4 12.8 11.2V12" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    RETRY = r#"<path d="M12.4 7.8A4.4 4.4 0 1 1 11 4.6M11.6 2.8V5.2H9.2" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    COMPACT = r#"<path d="M4 4.2H12M4 11.8H12M8 2.2V6.4M6.2 4.8L8 6.6L9.8 4.8M8 13.8V9.6M6.2 11.2L8 9.4L9.8 11.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    COPY = r#"<rect x="5.6" y="5.6" width="7.4" height="7.4" rx="1.6" stroke="currentColor" stroke-width="1.3" fill="none"/><path d="M10.2 5.6V4.4C10.2 3.6 9.6 3 8.8 3H4.4C3.6 3 3 3.6 3 4.4V8.8C3 9.6 3.6 10.2 4.4 10.2H5.6" stroke="currentColor" stroke-width="1.3" fill="none"/>"#;
    ATTACH = r#"<path d="M11.2 6.8L6.8 11.2A2.4 2.4 0 0 1 3.4 7.8L8.4 2.8A1.6 1.6 0 0 1 10.7 5.1L5.8 10A0.8 0.8 0 0 1 4.7 8.9L8.9 4.7" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" fill="none"/>"#;
    DETACH = r#"<path d="M6.4 4H4.2C3.5 4 3 4.5 3 5.2V11.8C3 12.5 3.5 13 4.2 13H10.8C11.5 13 12 12.5 12 11.8V9.6M9 3H13V7M13 3L7.5 8.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    SHIELD = r#"<path d="M8 2.6L12.6 4.4V7.8C12.6 10.6 10.6 12.6 8 13.5C5.4 12.6 3.4 10.6 3.4 7.8V4.4L8 2.6Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" fill="none"/><path d="M6 8L7.4 9.4L10.2 6.6" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    CODE = r#"<path d="M6 5L3 8L6 11M10 5L13 8L10 11" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    FOLDER = r#"<path d="M2.5 5C2.5 4.2 3.1 3.6 3.9 3.6H6.2L7.5 5H12.1C12.9 5 13.5 5.6 13.5 6.4V10.6C13.5 11.4 12.9 12 12.1 12H3.9C3.1 12 2.5 11.4 2.5 10.6Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" fill="none"/>"#;
    FILE = r#"<path d="M4.2 2.6H8.6L11.8 5.8V12.2C11.8 12.8 11.3 13.4 10.6 13.4H4.2C3.5 13.4 3 12.8 3 12.2V3.8C3 3.1 3.5 2.6 4.2 2.6Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" fill="none"/>"#;
    SLIDERS = r#"<path d="M3 5H13M3 11H13" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="6" cy="5" r="1.6" fill="currentColor"/><circle cx="10.5" cy="11" r="1.6" fill="currentColor"/>"#;
    SEND = r#"<path d="M8 12.6V3.8M4.4 7.3L8 3.7L11.6 7.3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    STOP = r#"<rect x="4.6" y="4.6" width="6.8" height="6.8" rx="1.4" fill="currentColor"/>"#;
    CHEVRON_DOWN = r#"<path d="M4.5 6.4L8 9.9L11.5 6.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    CHEVRON_UP = r#"<path d="M4.5 9.6L8 6.1L11.5 9.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    CHEVRON_RIGHT = r#"<path d="M6.4 4.5L9.9 8L6.4 11.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    CHEVRON_LEFT = r#"<path d="M9.6 4.5L6.1 8L9.6 11.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    CLOSE = r#"<path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/>"#;
    WRENCH = r#"<path d="M9.8 3.4C8.5 3.4 7.5 4.4 7.5 5.7C7.5 6.1 7.6 6.4 7.7 6.7L3.4 11C3 11.4 3 12.1 3.4 12.5C3.8 12.9 4.5 12.9 4.9 12.5L9.3 8.2C9.6 8.3 9.9 8.3 10.2 8.3C11.5 8.3 12.5 7.3 12.5 6C12.5 5.7 12.4 5.4 12.3 5.1L10.9 6.5L9.5 5.1L10.9 3.7C10.5 3.5 10.2 3.4 9.8 3.4Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#;
    BELL = r#"<path d="M4.2 11V7.4C4.2 5.5 5.8 3.9 8 3.9C10.2 3.9 11.8 5.5 11.8 7.4V11L12.8 12H3.2Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/><path d="M6.8 13.6H9.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>"#;
    CLOCK = r#"<circle cx="8" cy="8" r="5.2" stroke="currentColor" stroke-width="1.3" fill="none"/><path d="M8 5V8.2L10 9.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    BOOK = r#"<path d="M3.2 3.6C3.2 3.2 3.5 2.9 3.9 2.9H12.8V11.6H4.6C3.8 11.6 3.2 12.2 3.2 13V3.6Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/><path d="M3.2 13C3.2 13.4 3.5 13.7 3.9 13.7H12.8V11.6" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/>"#;
    PERSON = r#"<circle cx="8" cy="5.6" r="2.4" stroke="currentColor" stroke-width="1.3" fill="none"/><path d="M3.4 13C3.7 10.8 5.6 9.4 8 9.4C10.4 9.4 12.3 10.8 12.6 13" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" fill="none"/>"#;
    SPARK = r#"<path d="M8 2.8L9.2 6.8L13.2 8L9.2 9.2L8 13.2L6.8 9.2L2.8 8L6.8 6.8Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/>"#;
}

/// A text style at a size and weight.
pub fn font(size: f32, weight: f32) -> TextStyle {
    TextStyle::new(size, weight)
}

pub const BODY: f32 = 15.0;
pub const META: f32 = 13.0;

pub fn meta(t: &str, c: Color) -> El {
    text(t.to_string()).font(font(META, 400.0)).color(c)
}

pub fn icon_el(i: &'static Icon, size: f32, color: Color) -> El {
    icon(i, size).color(color)
}

/// ⌘ on a Mac, Ctrl elsewhere.
pub fn shortcut(key: &str) -> String {
    if cfg!(target_os = "macos") { format!("⌘{key}") } else { format!("Ctrl+{key}") }
}

/// A subtle macOS hairline divider.
pub fn hairline_h(t: &Tokens) -> El {
    el().w_full().h(1.0).fill(t.border)
}

pub fn hairline_v(t: &Tokens) -> El {
    el().w(1.0).h_full().fill(t.border)
}

/// An elevated frosted Apple popover / floating card surface.
pub fn frosted_surface(t: &Tokens, radius: f32) -> El {
    col().radius(radius).continuous_corners().backdrop_blur(BackdropBlur::new(22.0).saturate(1.5)).fill(t.glass).border(1.0, t.border).shadow(
        10.0,
        28.0,
        t.shadow_color,
    )
}

/// A circular ghost icon button (28x28 pt). Pure icon, accessible label & tooltip.
pub fn icon_button(key: &str, i: &'static Icon, label: &str, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    row()
        .key(key.to_string())
        .size(28.0, 28.0)
        .radius(14.0)
        .center()
        .role("button")
        .label(label.to_string())
        .help(label.to_string())
        .focusable(true)
        .hover_fill(t.secondary)
        .press_fill(t.muted)
        .child(icon_el(i, 15.5, t.muted_foreground))
        .on_press(move |s: &mut Pim| on_press(s))
}

/// A circular icon-only toolbar button with active state highlight (30x30 pt, zero visible text labels).
pub fn toolbar_icon_button(key: &str, i: &'static Icon, label: &str, active: bool, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    let fg = if active { t.primary } else { t.muted_foreground };
    let bg = if active { t.primary.alpha(if t.dark { 0.18 } else { 0.12 }) } else { Color::TRANSPARENT };
    row()
        .key(key.to_string())
        .size(30.0, 30.0)
        .radius(8.0)
        .continuous_corners()
        .center()
        .role("button")
        .label(label.to_string())
        .help(label.to_string())
        .checked(active)
        .focusable(true)
        .fill(bg)
        .hover_fill(if active { t.primary.alpha(0.22) } else { t.secondary })
        .child(icon_el(i, 15.5, fg))
        .on_press(move |s: &mut Pim| on_press(s))
}

/// A muted pill: secondary action.
pub fn pill(key: &str, label: &str, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    row()
        .key(key.to_string())
        .h(30.0)
        .px(13.0)
        .radius(15.0)
        .center()
        .role("button")
        .label(label.to_string())
        .focusable(true)
        .fill(t.secondary)
        .hover_fill(t.muted)
        .child(text(label.to_string()).font(t.meta_font(500.0)).color(t.foreground))
        .on_press(move |s: &mut Pim| on_press(s))
}

/// The solid primary pill: cobalt blue (or chosen Customize accent).
pub fn primary(key: &str, label: &str, t: &Tokens, enabled: bool, on_press: impl Fn(&mut Pim) + 'static) -> El {
    let fill = if enabled { t.primary } else { t.muted };
    let ink = if enabled { t.primary_foreground } else { t.muted_foreground };
    let button = row()
        .key(key.to_string())
        .h(38.0)
        .px(18.0)
        .radius(19.0)
        .center()
        .role("button")
        .label(label.to_string())
        .focusable(enabled)
        .fill(fill)
        .child(text(label.to_string()).font(t.body_font(500.0)).color(ink));
    if enabled { button.hover_brightness(1.06).on_press(move |s: &mut Pim| on_press(s)) } else { button }
}

/// A ghost button: compact text action.
pub fn ghost(key: &str, label: &str, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    row()
        .key(key.to_string())
        .h(26.0)
        .px(8.0)
        .radius(13.0)
        .center()
        .role("button")
        .label(label.to_string())
        .focusable(true)
        .hover_fill(t.secondary)
        .child(text(label.to_string()).font(t.meta_font(500.0)).color(t.muted_foreground))
        .on_press(move |s: &mut Pim| on_press(s))
}

/// A small muted tag chip.
pub fn tag(label: &str, t: &Tokens) -> El {
    row().h(20.0).px(8.0).radius(10.0).center().fill(t.secondary).child(text(label.to_string()).font(font(11.5, 500.0)).color(t.muted_foreground))
}

/// A small count badge (approvals, unread notifications).
pub fn count_badge(key: &str, count: usize, fill: Color, fg: Color) -> El {
    row()
        .key(key.to_string())
        .h(18.0)
        .min_w(18.0)
        .px(6.0)
        .radius(9.0)
        .center()
        .fill(fill)
        .child(text(if count > 99 { "99+".to_string() } else { count.to_string() }).font(font(11.0, 600.0)).color(fg))
}

/// A colored dot: status, unread, dirty.
pub fn dot(size: f32, color: Color) -> El {
    el().size(size, size).radius(size / 2.0).fill(color)
}

/// Rich, non-neon Apple circular agent medallion (used on New Tab, tabs, and assistant messages).
pub fn agent_tile(name: &str, color: Color, size: f32, _t: &Tokens) -> El {
    let letter = name.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_else(|| "P".into());
    row()
        .size(size, size)
        .radius(size / 2.0)
        .center()
        .fill(color)
        .gradient(Color::WHITE.alpha(0.18), Color::BLACK.alpha(0.10))
        .child(text(letter).font(font(size * 0.46, 600.0)).color(Color::WHITE))
}

/// Circular user avatar (`A`) used on user messages, toolbar far-right, and New Tab bottom-left.
pub fn user_avatar(initial: &str, size: f32, t: &Tokens) -> El {
    let fill = if t.dark { t.secondary } else { t.surface };
    row()
        .size(size, size)
        .radius(size / 2.0)
        .center()
        .fill(fill)
        .border(1.0, t.border)
        .child(text(initial.to_string()).font(font(size * 0.46, 600.0)).color(t.foreground))
}

/// Circular progress ring vector icon for the toolbar's Context Ring.
pub fn context_ring_el(fraction: f32, size: f32, ring_color: Color, track_color: Color) -> El {
    let f = fraction.clamp(0.0, 1.0);
    let r = size * 0.36;
    let cx = size * 0.5;
    let cy = size * 0.5;
    let mut shape = Shape::new();
    let segments = 28usize;
    let track_pts: Vec<[f32; 2]> = (0..=segments)
        .map(|i| {
            let a = (i as f32 / segments as f32) * std::f32::consts::TAU - std::f32::consts::FRAC_PI_2;
            [cx + r * a.cos(), cy + r * a.sin()]
        })
        .collect();
    shape = shape.stroke_with(track_pts, false, 1.8, LineCap::Round, track_color);
    if f > 0.01 {
        let arc_steps = ((segments as f32 * f).ceil() as usize).max(2);
        let arc_pts: Vec<[f32; 2]> = (0..=arc_steps)
            .map(|i| {
                let a = (i as f32 / arc_steps as f32) * f * std::f32::consts::TAU - std::f32::consts::FRAC_PI_2;
                [cx + r * a.cos(), cy + r * a.sin()]
            })
            .collect();
        shape = shape.stroke_with(arc_pts, false, 1.9, LineCap::Round, ring_color);
    }
    canvas(shape).size(size, size)
}

/// Curved subtle branch connector drawn above a forked turn from parent center down to centered active fork
/// and horizontally toward the dimmed sibling peeking at the side margin.
pub fn branch_connector_el(peeks_right: bool, color: Color) -> El {
    let w = 220.0;
    let h = 22.0;
    let mid_x = w * 0.5;
    // Vertical trunk from parent down to active centered fork.
    let mut shape = Shape::new().segment([mid_x, 0.0], [mid_x, h], 1.4, LineCap::Round, color);
    // Smooth quadratic bezier curving out to the peeking sibling side.
    let end_x = if peeks_right { w - 4.0 } else { 4.0 };
    let ctrl_x = mid_x;
    let ctrl_y = h * 0.72;
    let steps = 14usize;
    let curve: Vec<[f32; 2]> = (0..=steps)
        .map(|i| {
            let t = i as f32 / steps as f32;
            let inv = 1.0 - t;
            let x = inv * inv * mid_x + 2.0 * inv * t * ctrl_x + t * t * end_x;
            let y = inv * inv * 2.0 + 2.0 * inv * t * ctrl_y + t * t * (h - 2.0);
            [x, y]
        })
        .collect();
    shape = shape.stroke_with(curve, false, 1.3, LineCap::Round, color.alpha(0.65));
    canvas(shape).size(w, h)
}

/// A field's frame: muted label above, then hairline-bordered rounded Apple input.
pub fn field(label: &str, input: El, t: &Tokens) -> El {
    col()
        .w_full()
        .gap(6.0)
        .child(meta(label, t.muted_foreground))
        .child(row().w_full().h(38.0).px(12.0).radius(10.0).continuous_corners().center_y().fill(t.surface).border(1.0, t.input).child(input))
}

/// How long ago, in compact form: `now`, `5m`, `3h`, `2d`, `4w`.
pub fn ago(now_ms: i64, at_ms: i64) -> String {
    let seconds = ((now_ms - at_ms) / 1000).max(0);
    match seconds {
        0..=59 => "now".into(),
        60..=3599 => format!("{}m", seconds / 60),
        3600..=86_399 => format!("{}h", seconds / 3600),
        86_400..=1_209_599 => format!("{}d", seconds / 86_400),
        _ => format!("{}w", seconds / 604_800),
    }
}

/// How far ahead, in compact form: `in <1m`, `in 5m`, `in 3h`, `in 2d`, or `due`.
pub fn ahead(now_ms: i64, at_ms: i64) -> String {
    let seconds = (at_ms - now_ms) / 1000;
    match seconds {
        i64::MIN..=0 => "due".into(),
        1..=59 => "in <1m".into(),
        60..=3599 => format!("in {}m", seconds / 60),
        3600..=86_399 => format!("in {}h", seconds / 3600),
        _ => format!("in {}d", seconds / 86_400),
    }
}

/// User initial letter (`A`, fallback `P`).
pub fn account_initial(s: &Pim) -> String {
    s.account
        .as_ref()
        .and_then(|a| a.username.as_deref())
        .and_then(|u| u.trim().chars().next())
        .map(|c| c.to_uppercase().to_string())
        .unwrap_or_else(|| "A".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_time_ahead_is_as_short_as_a_row_needs() {
        assert_eq!(ahead(1_000_000, 1_000_000 - 5), "due");
        assert_eq!(ahead(1_000_000, 1_000_000 + 30_000), "in <1m");
        assert_eq!(ahead(1_000_000, 1_000_000 + 5 * 60_000), "in 5m");
        assert_eq!(ahead(0, 3 * 3_600_000 + 1), "in 3h");
        assert_eq!(ahead(0, 2 * 86_400_000), "in 2d");
    }

    #[test]
    fn times_are_as_short_as_a_row_needs() {
        assert_eq!(ago(100_000, 100_000), "now");
        assert_eq!(ago(100_000, 100_000 + 5_000), "now");
        assert_eq!(ago(1_000_000, 1_000_000 - 59_000), "now");
        assert_eq!(ago(1_000_000, 1_000_000 - 61_000), "1m");
        assert_eq!(ago(10_000_000, 10_000_000 - 3_599_000), "59m");
        assert_eq!(ago(10_000_000, 10_000_000 - 3_600_000), "1h");
        assert_eq!(ago(200_000_000, 200_000_000 - 2 * 86_400_000), "2d");
        assert_eq!(ago(2_000_000_000, 2_000_000_000 - 15 * 86_400_000), "2w");
    }
}
