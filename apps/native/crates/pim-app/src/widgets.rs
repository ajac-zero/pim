#![allow(dead_code)]
//! Shared Apple macOS Liquid Glass UI primitives: bundled Lucide vector icons, circular agent avatars
//! (image -> emoji -> initial fallback), user avatars, Liquid Glass surfaces, pills, hairlines, and
//! fork branch connectors.

use pim_client::model::Agent;
use rune::tok::TextStyle;
use rune::{BackdropBlur, Color, El, LineCap, Shadow, Shape, SurfaceFit, canvas, col, el, row, text};

pub use crate::icons::LucideIcon;
use crate::images::{ImageCache, Slot, agent_icon_cache_key};
use crate::state::Pim;
use crate::theme::Tokens;

/// A text style at a size and weight.
pub fn font(size: f32, weight: f32) -> TextStyle {
    TextStyle::new(size, weight)
}

pub const BODY: f32 = 15.0;
pub const META: f32 = 13.0;

pub fn meta(t: &str, c: Color) -> El {
    text(t.to_string()).font(font(META, 400.0)).color(c)
}

pub fn icon_el(i: LucideIcon, size: f32, color: Color) -> El {
    crate::icons::lucide(i, size, color)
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

/// Which Liquid Glass material a surface is cut from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Glass {
    /// An inactive tab capsule or other small pill: barely-there frost.
    Tab,
    /// The active tab capsule: elevated, crisp white (Daylight) or dark glass (Obsidian).
    TabActive,
    /// Popovers, the palette and the PiP chat card: frosted, soft contact-hardening shadow.
    Float,
    /// The thick floating composer / prompt bar: the strongest tint and the tallest shadow.
    Pill,
}

/// Cuts `el` from Liquid Glass: Rune's GPU backdrop blur behind a translucent tint, a specular rim that is brightest
/// along the top edge (`border_gradient`), a one-pixel inner top highlight, and a contact-hardening drop shadow (a
/// tight dark core under a wide soft ambient).
pub fn glass(el: El, t: &Tokens, radius: f32, kind: Glass) -> El {
    let (fill, blur, contact, ambient) = match kind {
        Glass::Tab => (t.glass_tab, 16.0, (0.0, 0.0, 0.0), None),
        Glass::TabActive => (t.tab_active, 18.0, (1.0, 4.0, 0.9), Some((6.0, 16.0, 0.5))),
        Glass::Float => (t.glass, 28.0, (2.0, 6.0, 0.7), Some((14.0, 36.0, 0.9))),
        Glass::Pill => (t.glass_strong, 30.0, (2.0, 6.0, 0.7), Some((16.0, 40.0, 1.0))),
    };
    let top_glow =
        Shadow { x: 0.0, y: 1.0, blur: 0.0, spread: 0.0, color: if t.dark { Color::WHITE.alpha(0.10) } else { Color::WHITE.alpha(0.9) }, inset: true };
    let mut out = el.radius(radius).continuous_corners().backdrop_blur(BackdropBlur::new(blur).saturate(1.6)).fill(fill);
    out = if kind == Glass::Tab { out.border(1.0, t.rim_bottom) } else { out.border_gradient(1.0, t.rim_top, t.rim_bottom).box_shadow(top_glow) };
    if contact.2 > 0.0 {
        out = out.shadow(contact.0, contact.1, t.shadow_color.alpha(t.shadow_color.a * contact.2));
    }
    if let Some((y, b, k)) = ambient {
        out = out.shadow(y, b, t.shadow_color.alpha(t.shadow_color.a * k));
    }
    out
}

/// An elevated popover / floating card surface (crisp layered surface, no muddy blur).
pub fn frosted_surface(t: &Tokens, radius: f32) -> El {
    col()
        .radius(radius)
        .continuous_corners()
        .fill(t.popover)
        .border(1.0, t.card_border)
        .shadow(4.0, 20.0, t.shadow_color)
}

/// A circular ghost icon button (28x28 pt). Pure icon, accessible label & tooltip.
pub fn icon_button(key: &str, i: LucideIcon, label: &str, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    row()
        .key(key.to_string())
        .size(t.control(28.0), t.control(28.0))
        .radius(t.control(28.0) / 2.0)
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
pub fn toolbar_icon_button(key: &str, i: LucideIcon, label: &str, active: bool, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    let fg = if active { t.primary } else { t.muted_foreground };
    let bg = if active { t.primary.alpha(if t.dark { 0.18 } else { 0.12 }) } else { Color::TRANSPARENT };
    row()
        .key(key.to_string())
        .size(t.control(30.0), t.control(30.0))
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
        .child(icon_el(i, 16.0, fg))
        .on_press(move |s: &mut Pim| on_press(s))
}

/// A muted pill: secondary action.
pub fn pill(key: &str, label: &str, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    row()
        .key(key.to_string())
        .h(t.control(30.0))
        .px(13.0)
        .radius(t.control(30.0) / 2.0)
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
        .h(t.control(38.0))
        .px(18.0)
        .radius(t.control(38.0) / 2.0)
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
        .h(t.control(26.0))
        .px(8.0)
        .radius(t.control(26.0) / 2.0)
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

/// Which representation an agent avatar resolves to under the fallback chain:
/// real decoded `agent.icon` image -> `agent.emoji` -> colored initial letter badge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentAvatarKind {
    Image { key: String },
    Emoji(String),
    Initial(String),
}

/// Resolves the active avatar visual for `agent` using the fallback chain
/// (decoded image -> emoji -> initial letter).
pub fn resolve_agent_avatar(images: &ImageCache, agent: Option<&Agent>, fallback_name: &str) -> AgentAvatarKind {
    if let Some(ag) = agent {
        if let Some(key) = agent_icon_cache_key(ag)
            && matches!(images.get(&key), Some(Slot::Ready { .. }))
        {
            return AgentAvatarKind::Image { key };
        }
        if let Some(emoji) = ag.emoji() {
            return AgentAvatarKind::Emoji(emoji.to_string());
        }
    }
    let name = agent.map(|a| a.name.as_str()).filter(|n| !n.trim().is_empty()).unwrap_or(fallback_name);
    let letter = name.trim().chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_else(|| "P".into());
    AgentAvatarKind::Initial(letter)
}

/// Circular agent avatar/medallion rendered across tabs, New Tab, chat, PiP, popovers, and pages:
/// real clipped `agent.icon` image -> `agent.emoji` -> colored initial letter badge.
pub fn agent_avatar(s: &Pim, agent: Option<&Agent>, fallback_name: &str, size: f32, t: &Tokens) -> El {
    let name = agent.map(|a| a.name.as_str()).filter(|n| !n.trim().is_empty()).unwrap_or(fallback_name);
    let color = t.agent_for(name, agent.and_then(|a| a.color.as_deref()));
    match resolve_agent_avatar(&s.images, agent, fallback_name) {
        AgentAvatarKind::Image { key } => {
            if let Some(Slot::Ready { pixels, .. }) = s.images.get(&key) {
                return el()
                    .size(size, size)
                    .radius(size / 2.0)
                    .pixels_fit(pixels, SurfaceFit::Fill)
                    .border(0.5, if t.dark { Color::WHITE.alpha(0.14) } else { Color::BLACK.alpha(0.08) });
            }
            agent_tile(name, color, size, t)
        }
        AgentAvatarKind::Emoji(emoji) => row()
            .size(size, size)
            .radius(size / 2.0)
            .center()
            .fill(color)
            .gradient(Color::WHITE.alpha(0.18), Color::BLACK.alpha(0.10))
            .child(text(emoji).font(font(size * 0.54, 400.0)).color(Color::WHITE)),
        AgentAvatarKind::Initial(_) => agent_tile(name, color, size, t),
    }
}

/// Rich, non-neon Apple circular agent medallion initial badge (fallback when no image or emoji is set).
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

/// Curved subtle branch connector drawn above a forked turn from parent center down to centered active fork
/// and horizontally toward any dimmed left and/or right sibling peeking in the outer margin gutters.
pub fn branch_connector_el(has_left: bool, has_right: bool, color: Color) -> El {
    let w = 220.0;
    let h = 22.0;
    let mid_x = w * 0.5;
    // Vertical trunk from parent down to active centered fork.
    let mut shape = Shape::new().segment([mid_x, 0.0], [mid_x, h], 1.4, LineCap::Round, color);
    let ctrl_x = mid_x;
    let ctrl_y = h * 0.72;
    let steps = 14usize;
    let add_curve = |shape: Shape, end_x: f32| {
        let curve: Vec<[f32; 2]> = (0..=steps)
            .map(|i| {
                let t = i as f32 / steps as f32;
                let inv = 1.0 - t;
                let x = inv * inv * mid_x + 2.0 * inv * t * ctrl_x + t * t * end_x;
                let y = inv * inv * 2.0 + 2.0 * inv * t * ctrl_y + t * t * (h - 2.0);
                [x, y]
            })
            .collect();
        shape.stroke_with(curve, false, 1.3, LineCap::Round, color.alpha(0.65))
    };
    if has_right {
        shape = add_curve(shape, w - 4.0);
    }
    if has_left {
        shape = add_curve(shape, 4.0);
    }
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

/// Compact local wall-clock timestamp for chat messages (e.g. "8:42 PM", or "Dec 19, 8:42 PM" on earlier days).
pub fn format_message_time(now_ms: Option<i64>, at_ms: i64) -> String {
    let now_ms = now_ms.unwrap_or_else(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    });
    if at_ms <= 0 {
        return String::new();
    }
    #[cfg(unix)]
    {
        #[repr(C)]
        struct Tm {
            tm_sec: i32,
            tm_min: i32,
            tm_hour: i32,
            tm_mday: i32,
            tm_mon: i32,
            tm_year: i32,
            tm_wday: i32,
            tm_yday: i32,
            tm_isdst: i32,
            tm_gmtoff: isize,
            tm_zone: *const i8,
        }
        unsafe extern "C" {
            fn localtime_r(timep: *const i64, result: *mut Tm) -> *mut Tm;
        }
        let at_sec = at_ms / 1000;
        let now_sec = now_ms / 1000;
        let mut at_tm = std::mem::MaybeUninit::<Tm>::zeroed();
        let mut now_tm = std::mem::MaybeUninit::<Tm>::zeroed();
        unsafe {
            if localtime_r(&at_sec, at_tm.as_mut_ptr()).is_null() {
                return ago(now_ms, at_ms);
            }
            let at = at_tm.assume_init();
            let same_day = !localtime_r(&now_sec, now_tm.as_mut_ptr()).is_null() && {
                let now = now_tm.assume_init();
                now.tm_year == at.tm_year && now.tm_yday == at.tm_yday
            };
            let (hour12, ampm) = match at.tm_hour {
                0 => (12, "AM"),
                1..=11 => (at.tm_hour, "AM"),
                12 => (12, "PM"),
                h => (h - 12, "PM"),
            };
            if same_day {
                return format!("{hour12}:{:02} {ampm}", at.tm_min);
            }
            const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
            let mon = MONTHS.get(at.tm_mon as usize).copied().unwrap_or("");
            return format!("{mon} {}, {hour12}:{:02} {ampm}", at.tm_mday, at.tm_min);
        }
    }
    #[cfg(not(unix))]
    {
        ago(now_ms, at_ms)
    }
}

pub fn account_initial(s: &Pim) -> String {
    s.account
        .as_ref()
        .and_then(|a| a.username.as_deref())
        .and_then(|u| u.trim().chars().next())
        .map(|c| c.to_uppercase().to_string())
        .unwrap_or_else(|| "A".into())
}

/// Agent avatar with an optional top-right corner loading badge (matching Pim web).
pub fn agent_avatar_with_status(s: &Pim, agent: Option<&pim_client::model::Agent>, name: &str, size: f32, busy: bool, t: &Tokens) -> El {
    let base = agent_avatar(s, agent, name, size, t);
    if !busy {
        return base;
    }
    let badge = row().absolute(size - 10.0, -3.0).size(14.0, 14.0).radius(7.0).center().fill(t.surface).border(1.5, t.background).child(icon_el(
        LucideIcon::Loader2,
        9.5,
        t.primary,
    ));
    row().size(size, size).shrink().child(base).child(badge)
}


/// Crisp native rotating arc spinner (subtle ring track + bright 115-degree rounded arc).
pub fn spinner_el(phase: f32, size: f32, t: &Tokens) -> El {
    let r = (size * 0.5 - 2.5).max(4.0);
    let cx = size * 0.5;
    let cy = size * 0.5;
    let segs = 28usize;
    let track_pts: Vec<[f32; 2]> = (0..=segs)
        .map(|i| {
            let a = (i as f32 / segs as f32) * std::f32::consts::TAU;
            [cx + r * a.cos(), cy + r * a.sin()]
        })
        .collect();
    let arc_segs = 14usize;
    let start = phase * std::f32::consts::TAU;
    let sweep = std::f32::consts::TAU * 0.32;
    let arc_pts: Vec<[f32; 2]> = (0..=arc_segs)
        .map(|i| {
            let a = start + (i as f32 / arc_segs as f32) * sweep;
            [cx + r * a.cos(), cy + r * a.sin()]
        })
        .collect();
    let shape = Shape::new()
        .stroke_with(track_pts, false, 2.4, LineCap::Round, t.border.alpha(0.55))
        .stroke_with(arc_pts, false, 2.6, LineCap::Round, t.primary);
    canvas(shape).size(size, size)
}

/// Centered full-pane loading spinner.
pub fn centered_spinner(phase: f32, t: &Tokens) -> El {
    col()
        .w_full()
        .grow(1.0)
        .min_h(120.0)
        .center()
        .child(spinner_el(phase, 28.0, t))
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

    #[test]
    fn agent_avatar_fallback_chain_prefers_decoded_image_then_emoji_then_initial() {
        let mut cache = ImageCache::default();
        let agent: Agent = serde_json::from_value(serde_json::json!({
            "id": "ag1", "name": "Ada", "icon": 42, "symbol": "🦊"
        }))
        .unwrap();
        let key = agent_icon_cache_key(&agent).unwrap();

        // While icon is not yet cached (or loading/failed), falls back to emoji.
        assert_eq!(resolve_agent_avatar(&cache, Some(&agent), "Pim"), AgentAvatarKind::Emoji("🦊".into()));
        cache.insert_slot(key.clone(), Slot::Loading);
        assert_eq!(resolve_agent_avatar(&cache, Some(&agent), "Pim"), AgentAvatarKind::Emoji("🦊".into()));
        cache.insert_slot(key.clone(), Slot::Failed);
        assert_eq!(resolve_agent_avatar(&cache, Some(&agent), "Pim"), AgentAvatarKind::Emoji("🦊".into()));

        // Once decoded, real image wins over emoji and initial.
        cache.insert_rgba(key.clone(), 1, 1, vec![0, 122, 255, 255]);
        assert_eq!(resolve_agent_avatar(&cache, Some(&agent), "Pim"), AgentAvatarKind::Image { key });

        // Without decoded image or emoji (or with ASCII named-icon slug), falls back to initial letter.
        let plain: Agent = serde_json::from_value(serde_json::json!({
            "id": "ag2", "name": "bo", "symbol": "rocket"
        }))
        .unwrap();
        assert_eq!(resolve_agent_avatar(&cache, Some(&plain), "Pim"), AgentAvatarKind::Initial("B".into()));
        assert_eq!(resolve_agent_avatar(&cache, None, "cy"), AgentAvatarKind::Initial("C".into()));
    }
}
