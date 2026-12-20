#![allow(dead_code)]
//! Active Tab Icon-Only Unified Toolbar (directly under the tab bar on all non-New-Tab screens).
//! ZERO text labels in the toolbar — pure crisp icon buttons that open clean popovers on click, plus the circular
//! User Avatar (`A`) pinned on the far right edge.

use rune::{Color, El, col, el, row, spacer, text};

use crate::outpost::Tone;
use crate::state::{Pim, Popover};
use crate::theme::Tokens;
use crate::widgets::*;

pub const TOOLBAR_HEIGHT: f32 = 42.0;

pub fn toolbar(s: &Pim, t: &Tokens) -> El {
    let (_, outpost_tone) = s.outpost.badge();
    let dot_color = match outpost_tone {
        Tone::Good => t.success,
        Tone::Warn => t.warning,
        Tone::Bad => t.destructive,
        Tone::Quiet => t.muted_foreground.alpha(0.55),
    };

    // 1. Connected Apps / Outposts icon with tiny green/amber status dot.
    let outposts_active = s.popover == Some(Popover::Outposts);
    let outposts_btn = row()
        .key("tb-outposts")
        .size(32.0, 30.0)
        .radius(8.0)
        .continuous_corners()
        .center()
        .role("button")
        .label("Connected apps and Outposts")
        .help("Connected Apps & Outposts")
        .checked(outposts_active)
        .focusable(true)
        .fill(if outposts_active { t.primary.alpha(if t.dark { 0.18 } else { 0.12 }) } else { Color::TRANSPARENT })
        .hover_fill(t.secondary)
        .child(icon_el(LucideIcon::Monitor, 16.0, if outposts_active { t.primary } else { t.muted_foreground }))
        .child(el().absolute(21.0, 5.0).size(7.0, 7.0).radius(3.5).fill(dot_color).border(1.0, t.surface))
        .on_press(|s: &mut Pim| s.toggle_popover(Popover::Outposts));

    // 2. Search icon -> opens Command Palette / Cmd+K jump.
    let search_btn = toolbar_icon_button("tb-search", LucideIcon::Search, "Search and jump", s.palette.is_some(), t, |s| {
        s.close_popover();
        s.open_palette();
    });

    // 3. Terminal icon (`>_`) -> toggles quick Outpost shell / Coding drawer.
    let terminal_btn = toolbar_icon_button("tb-terminal", LucideIcon::Terminal, "Outpost terminal and coding", s.popover == Some(Popover::Terminal), t, |s| {
        s.toggle_popover(Popover::Terminal);
    });

    // 4. Context Gauge icon (tinted by active state / context fullness threshold).
    let ctx_fraction = context_usage_fraction(s);
    let ctx_active = s.popover == Some(Popover::Context);
    let gauge_color = if ctx_fraction > 0.90 {
        t.destructive
    } else if ctx_fraction > 0.72 {
        t.warning
    } else if ctx_active {
        t.primary
    } else {
        t.muted_foreground
    };
    let context_btn = row()
        .key("tb-context")
        .size(30.0, 30.0)
        .radius(8.0)
        .continuous_corners()
        .center()
        .role("button")
        .label("Context window usage")
        .help(format!("Context window · {}%", (ctx_fraction * 100.0).round() as u32))
        .checked(ctx_active)
        .focusable(true)
        .fill(if ctx_active { t.primary.alpha(if t.dark { 0.18 } else { 0.12 }) } else { Color::TRANSPARENT })
        .hover_fill(t.secondary)
        .child(icon_el(LucideIcon::Gauge, 16.0, gauge_color))
        .on_press(|s: &mut Pim| s.toggle_popover(Popover::Context));

    // 5. Session Info icon (`i`).
    let info_btn = toolbar_icon_button("tb-info", LucideIcon::Info, "Session info", s.popover == Some(Popover::SessionInfo), t, |s| {
        s.toggle_popover(Popover::SessionInfo);
    });

    // 6. Session Minimap icon (git-branch tree).
    let minimap_btn = toolbar_icon_button("tb-minimap", LucideIcon::GitBranch, "Session minimap", s.popover == Some(Popover::Minimap), t, |s| {
        s.toggle_popover(Popover::Minimap);
    });

    // 7. Customize icon (pencil).
    let customize_btn = toolbar_icon_button("tb-customize", LucideIcon::Pencil, "Customize appearance", s.popover == Some(Popover::Customize), t, |s| {
        s.toggle_popover(Popover::Customize);
    });

    // Far-right pinned circular User Avatar (`A`) button opening utility/navigation popover.
    let user_active = s.popover == Some(Popover::UserMenu);
    let pending_count = s.pending_approvals().count() + s.unread_notifications();
    let initial = account_initial(s);
    let mut avatar_btn = row()
        .key("tb-user-avatar")
        .size(28.0, 28.0)
        .radius(14.0)
        .center()
        .role("button")
        .label("User menu")
        .help("Navigation & Account")
        .checked(user_active)
        .focusable(true)
        .fill(if user_active { t.primary } else { t.secondary })
        .hover_fill(if user_active { t.primary } else { t.muted })
        .border(1.0, t.border)
        .child(text(initial).font(font(12.5, 600.0)).color(if user_active { t.primary_foreground } else { t.foreground }))
        .on_press(|s: &mut Pim| s.toggle_popover(Popover::UserMenu));

    if pending_count > 0 {
        avatar_btn = avatar_btn.child(el().absolute(20.0, 0.0).size(8.0, 8.0).radius(4.0).fill(t.warning).border(1.0, t.surface));
    }

    let bar = row()
        .key("unified-toolbar")
        .w_full()
        .h(TOOLBAR_HEIGHT)
        .px(14.0)
        .gap(6.0)
        .center_y()
        .fill(t.surface)
        .child(outposts_btn)
        .child(search_btn)
        .child(terminal_btn)
        .child(el().w(1.0).h(16.0).mx(4.0).fill(t.border))
        .child(context_btn)
        .child(info_btn)
        .child(minimap_btn)
        .child(customize_btn)
        .child(spacer())
        .child(avatar_btn);

    col().w_full().child(bar).child(hairline_h(t))
}

/// Computes the context ring progress fraction (`0.0..=1.0`) from live `SessionContext` or session `context_tokens`.
pub fn context_usage_fraction(s: &Pim) -> f32 {
    if let Some(ctx) = &s.session_context {
        return ctx.fraction();
    }
    if let Some(chat_id) = s.active_chat_id()
        && let Some(tokens) = s.session(chat_id).and_then(|c| c.context_tokens)
    {
        return (tokens.max(0) as f32 / 200_000.0).clamp(0.0, 1.0);
    }
    0.0
}
