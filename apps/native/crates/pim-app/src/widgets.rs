//! Small pieces every screen is made of, drawn from the theme's tokens as `web/DESIGN.md` describes them: pills for
//! buttons, hairlines for dividers, one solid primary action per view.

use rune::tok::TextStyle;
use rune::{Color, El, Icon, col, el, icon, row, text};

use crate::state::Pim;
use crate::theme::Tokens;

macro_rules! icons {
    ($($name:ident = $body:expr;)*) => {
        $(pub static $name: Icon = Icon { name: concat!("pim-", stringify!($name)), view: 16.0, body: $body };)*
    };
}

icons! {
    PLUS = r#"<path d="M8 3.5V12.5M3.5 8H12.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>"#;
    SEARCH = r#"<circle cx="7" cy="7" r="3.75" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M10 10L12.75 12.75" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>"#;
    SIDEBAR = r#"<rect x="2.5" y="3" width="11" height="10" rx="2.2" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M6.2 3.2V12.8" stroke="currentColor" stroke-width="1.4"/>"#;
    CANVAS = r#"<rect x="2.5" y="3" width="11" height="10" rx="2.2" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M9.8 3.2V12.8" stroke="currentColor" stroke-width="1.4"/>"#;
    CHAT = r#"<path d="M3 4.6C3 3.7 3.7 3 4.6 3H11.4C12.3 3 13 3.7 13 4.6V9.2C13 10.1 12.3 10.8 11.4 10.8H7.6L4.8 13V10.8H4.6C3.7 10.8 3 10.1 3 9.2Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" fill="none"/>"#;
    OUTPOST = r#"<rect x="2.5" y="3.2" width="11" height="7.2" rx="1.6" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M6 13H10M8 10.6V13" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>"#;
    CODE = r#"<path d="M6 5L3 8L6 11M10 5L13 8L10 11" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    FOLDER = r#"<path d="M2.5 5C2.5 4.2 3.1 3.6 3.9 3.6H6.2L7.5 5H12.1C12.9 5 13.5 5.6 13.5 6.4V10.6C13.5 11.4 12.9 12 12.1 12H3.9C3.1 12 2.5 11.4 2.5 10.6Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" fill="none"/>"#;
    FILE = r#"<path d="M4.2 2.6H8.6L11.8 5.8V12.2C11.8 12.8 11.3 13.4 10.6 13.4H4.2C3.5 13.4 3 12.8 3 12.2V3.8C3 3.1 3.5 2.6 4.2 2.6Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" fill="none"/>"#;
    SLIDERS = r#"<path d="M3 5H13M3 11H13" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="6" cy="5" r="1.6" fill="currentColor"/><circle cx="10.5" cy="11" r="1.6" fill="currentColor"/>"#;
    SEND = r#"<path d="M8 12.6V3.8M4.4 7.3L8 3.7L11.6 7.3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    STOP = r#"<rect x="4.6" y="4.6" width="6.8" height="6.8" rx="1.4" fill="currentColor"/>"#;
    CHEVRON_DOWN = r#"<path d="M4.5 6.4L8 9.9L11.5 6.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    CHEVRON_RIGHT = r#"<path d="M6.4 4.5L9.9 8L6.4 11.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    CHEVRON_LEFT = r#"<path d="M9.6 4.5L6.1 8L9.6 11.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    CLOSE = r#"<path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>"#;
    WRENCH = r#"<path d="M9.8 3.4C8.5 3.4 7.5 4.4 7.5 5.7C7.5 6.1 7.6 6.4 7.7 6.7L3.4 11C3 11.4 3 12.1 3.4 12.5C3.8 12.9 4.5 12.9 4.9 12.5L9.3 8.2C9.6 8.3 9.9 8.3 10.2 8.3C11.5 8.3 12.5 7.3 12.5 6C12.5 5.7 12.4 5.4 12.3 5.1L10.9 6.5L9.5 5.1L10.9 3.7C10.5 3.5 10.2 3.4 9.8 3.4Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#;
    BELL = r#"<path d="M4.2 11V7.4C4.2 5.5 5.8 3.9 8 3.9C10.2 3.9 11.8 5.5 11.8 7.4V11L12.8 12H3.2Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/><path d="M6.8 13.6H9.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>"#;
    CLOCK = r#"<circle cx="8" cy="8" r="5.2" stroke="currentColor" stroke-width="1.3" fill="none"/><path d="M8 5V8.2L10 9.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#;
    BOOK = r#"<path d="M3.2 3.6C3.2 3.2 3.5 2.9 3.9 2.9H12.8V11.6H4.6C3.8 11.6 3.2 12.2 3.2 13V3.6Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/><path d="M3.2 13C3.2 13.4 3.5 13.7 3.9 13.7H12.8V11.6" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/>"#;
    PERSON = r#"<circle cx="8" cy="5.6" r="2.4" stroke="currentColor" stroke-width="1.3" fill="none"/><path d="M3.4 13C3.7 10.8 5.6 9.4 8 9.4C10.4 9.4 12.3 10.8 12.6 13" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" fill="none"/>"#;
    SPARK = r#"<path d="M8 2.8L9.2 6.8L13.2 8L9.2 9.2L8 13.2L6.8 9.2L2.8 8L6.8 6.8Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/>"#;
}

/// A text style at a size and weight. Weights below titles are regular and medium only.
pub fn font(size: f32, weight: f32) -> TextStyle {
    TextStyle::new(size, weight)
}

pub const BODY: f32 = 15.0;
pub const META: f32 = 13.0;
pub const TITLE: f32 = 20.0;

pub fn meta(t: &str, c: Color) -> El {
    text(t.to_string()).font(font(META, 400.0)).color(c)
}

pub fn icon_el(i: &'static Icon, size: f32, color: Color) -> El {
    icon(i, size).color(color)
}

/// A hairline under or between things: one device pixel's worth, in the border color.
pub fn hairline_h(t: &Tokens) -> El {
    el().w_full().h(1.0).fill(t.border)
}

pub fn hairline_v(t: &Tokens) -> El {
    el().w(1.0).h_full().fill(t.border)
}

/// A circular, ghost icon button 28 points across. It has no label of its own, so it names itself for assistive technology and the tooltip.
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
        .hover_fill(t.muted)
        .press_fill(t.secondary)
        .child(icon_el(i, 16.0, t.muted_foreground))
        .on_press(move |s: &mut Pim| on_press(s))
}

/// A muted pill: the secondary action.
pub fn pill(key: &str, label: &str, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    row()
        .key(key.to_string())
        .h(32.0)
        .px(14.0)
        .radius(16.0)
        .center()
        .role("button")
        .label(label.to_string())
        .focusable(true)
        .fill(t.secondary)
        .hover_fill(t.muted)
        .child(text(label.to_string()).font(font(META, 500.0)).color(t.foreground))
        .on_press(move |s: &mut Pim| on_press(s))
}

/// The solid primary pill: at most one in a view.
pub fn primary(key: &str, label: &str, t: &Tokens, enabled: bool, on_press: impl Fn(&mut Pim) + 'static) -> El {
    let fill = if enabled { t.primary } else { t.muted };
    let ink = if enabled { t.primary_foreground } else { t.muted_foreground };
    let button = row()
        .key(key.to_string())
        .h(40.0)
        .px(20.0)
        .radius(20.0)
        .center()
        .role("button")
        .label(label.to_string())
        .focusable(enabled)
        .fill(fill)
        .child(text(label.to_string()).font(font(BODY, 500.0)).color(ink));
    if enabled { button.hover_brightness(1.06).on_press(move |s: &mut Pim| on_press(s)) } else { button }
}

/// A ghost button: text only.
pub fn ghost(key: &str, label: &str, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    row()
        .key(key.to_string())
        .h(28.0)
        .px(8.0)
        .radius(14.0)
        .center()
        .role("button")
        .label(label.to_string())
        .focusable(true)
        .hover_fill(t.muted)
        .child(text(label.to_string()).font(font(META, 500.0)).color(t.muted_foreground))
        .on_press(move |s: &mut Pim| on_press(s))
}

/// A small muted tag next to a title.
pub fn tag(label: &str, t: &Tokens) -> El {
    row().h(20.0).px(8.0).radius(10.0).center().fill(t.secondary).child(text(label.to_string()).font(font(12.0, 400.0)).color(t.muted_foreground))
}

/// A colored dot: unread, status, an agent's mark.
pub fn dot(size: f32, color: Color) -> El {
    el().size(size, size).radius(size / 2.0).fill(color)
}

/// A rounded tile in an agent's color holding its first letter, as the list and the header show it where no icon is set.
pub fn agent_tile(name: &str, color: Color, size: f32, t: &Tokens) -> El {
    let letter = name.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_else(|| "?".into());
    let tint = color.alpha(if t.dark { 0.18 } else { 0.16 });
    row().size(size, size).radius(size * 0.3).center().fill(tint).child(text(letter).font(font(size * 0.5, 500.0)).color(color))
}

/// A field's frame: a muted 13-point label above, then the field with a hairline border and a 12-point radius.
pub fn field(label: &str, input: El, t: &Tokens) -> El {
    col()
        .w_full()
        .gap(6.0)
        .child(meta(label, t.muted_foreground))
        .child(row().w_full().h(40.0).px(12.0).radius(12.0).center_y().fill(t.background).border(1.0, t.input).child(input))
}

/// How long ago, in the few characters a list row has: `now`, `5m`, `3h`, `2d`, `4w`.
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

/// How far ahead, in the few characters a row has: `now`, `in 5m`, `in 3h`, `in 2d`; a time already past is `due`.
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
        assert_eq!(ago(100_000, 100_000 + 5_000), "now", "a clock a little behind the server's is still now");
        assert_eq!(ago(1_000_000, 1_000_000 - 59_000), "now");
        assert_eq!(ago(1_000_000, 1_000_000 - 61_000), "1m");
        assert_eq!(ago(10_000_000, 10_000_000 - 3_599_000), "59m");
        assert_eq!(ago(10_000_000, 10_000_000 - 3_600_000), "1h");
        assert_eq!(ago(200_000_000, 200_000_000 - 2 * 86_400_000), "2d");
        assert_eq!(ago(2_000_000_000, 2_000_000_000 - 15 * 86_400_000), "2w");
    }
}
