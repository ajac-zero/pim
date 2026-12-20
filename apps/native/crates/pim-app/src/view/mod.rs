//! Native Pim v2 window shell:
//! - Zero permanent left sidebar; all horizontal width belongs to the active tab.
//! - Top Chrome/Safari rounded-top tab bar.
//! - New Tab: Safari Start Page with custom background, greeting, agent medallions, and bottom corner circles ONLY here.
//! - Active Tabs (Chat & Tool Pages): Icon-only unified toolbar directly under the tab bar, full-width content below,
//!   and full-bleed Canvas + draggable frosted PiP chat popup when Canvas is open from a chat tab.

mod auth;
mod canvas;
mod chat;
mod coding;
mod composer;
mod lists;
mod new_tab;
pub mod outpost;
mod pages;
mod palette;
mod pip;
mod popovers;
pub mod tab_bar;
pub mod toolbar;

use rune::{Cx, El, col, row, text};

use crate::state::{Phase, Pim};
use crate::tabs::{PageKind, TabKind, effective_tab_bar_leading_inset};
use crate::theme::Tokens;
use crate::widgets::*;

pub fn view(s: &Pim, cx: &mut Cx<Pim>) -> El {
    let t = s.tokens();
    let k = t.kit();
    cx.foreground(t.foreground);
    cx.focus_ring(2.0, 2.0, t.ring);
    let viewport = cx.window_size();
    let mut layer: Vec<El> = Vec::new();
    let body = match s.phase {
        Phase::Starting => col().w_full().h_full().fill(t.background).center().child(meta("Connecting to Pim…", t.muted_foreground)),
        Phase::SignedOut => auth::auth(s, &t),
        Phase::Ready => shell(s, &t, &k, viewport, cx, &mut layer),
    };
    let mut root = col().w_full().h_full().fill(t.background).child(body);
    if s.phase == Phase::Ready
        && let Some(pop) = popovers::active_popover(s, &t)
    {
        root = root.child(pop);
    }
    if let Some(line) = &s.notice {
        root = root.child(notice(line, &t));
    }
    if s.phase == Phase::Ready
        && let Some(overlay) = palette::palette(s, &t)
    {
        root = root.child(overlay);
    }
    rune_kit::root(root, layer)
}

/// A subtle Apple floating toast over the bottom of the window, which fades away automatically.
fn notice(line: &str, t: &Tokens) -> El {
    col().absolute(0.0, 0.0).w_full().h_full().justify_end().items_center().pb(24.0).child(
        row()
            .px(16.0)
            .py(10.0)
            .radius(18.0)
            .continuous_corners()
            .fill(t.popover)
            .border(1.0, t.border)
            .shadow(6.0, 20.0, t.shadow_color)
            .child(text(line.to_string()).font(t.meta_font(500.0)).color(t.foreground)),
    )
}

fn shell(s: &Pim, t: &Tokens, k: &rune_kit::Kit, viewport: (f32, f32), cx: &mut Cx<Pim>, layer: &mut Vec<El>) -> El {
    let active = s.tabs.active_tab();
    let leading_inset = effective_tab_bar_leading_inset(cfg!(target_os = "macos"), cx.titlebar_inset(), cx.is_full_screen());
    let mut frame = col().w_full().h_full().min_h(0.0).fill(t.background).child(tab_bar::tab_bar(s, t, viewport.0, leading_inset));

    if active.kind.is_new_tab() {
        // New Tab Start Page: no unified toolbar, corner circles sit inside new_tab().
        return frame.child(new_tab::new_tab(s, t));
    }

    // All non-New-Tab screens share the unified icon-only toolbar directly under the tab bar.
    frame = frame.child(toolbar::toolbar(s, t));

    // Full-bleed Canvas mode: fills 100% of the viewport below the icon-only toolbar.
    if active.canvas_open && active.kind.is_chat() {
        return frame.child(canvas::canvas(s, t, k, layer, cx)).child(pip::pip_chat(s, t, viewport));
    }
    if active.canvas_open && active.kind == TabKind::Page(PageKind::Files) && s.canvas.file.is_some() {
        return frame.child(canvas::canvas(s, t, k, layer, cx));
    }

    let main = match &active.kind {
        TabKind::NewTab => unreachable!("handled above"),
        TabKind::NewChat { .. } | TabKind::Chat { .. } => chat::chat_pane(s, t, k, viewport.0, layer),
        TabKind::Page(page) => match page {
            PageKind::Agents => lists::agents(s, t, k, layer),
            PageKind::Files => pages::files(s, t),
            PageKind::Coding => coding::coding(s, t, k, layer),
            PageKind::Outpost => pages::outposts(s, t),
            PageKind::Approvals => lists::approvals(s, t),
            PageKind::Triggers => lists::triggers(s, t),
            PageKind::Memory => lists::memory(s, t),
            PageKind::Notifications => lists::notifications(s, t),
            PageKind::Settings => pages::settings(s, t),
        },
    };

    frame.child(col().w_full().grow(1.0).min_w(0.0).min_h(0.0).child(main))
}
