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
pub mod pip;
mod popovers;
pub mod tab_bar;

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
        Phase::Starting => col().w_full().h_full().center().child(meta("Connecting to Pim…", t.muted_foreground)),
        Phase::SignedOut => auth::auth(s, &t),
        Phase::Ready => shell(s, &t, &k, viewport, cx, &mut layer),
    };
    let win_bg = t.background.alpha(if t.dark { 0.86 } else { 0.88 });
    let mut root = col().w_full().h_full().fill(win_bg).child(body);
    if s.phase == Phase::Ready && s.canvas_open() && s.active_chat_id().is_some() {
        root = root.child(pip::pip_chat(s, &t, viewport));
    }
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

/// The shell: the Liquid Glass header over one full-width body. A chat tab with Canvas open gives the whole body to the
/// Canvas, and the conversation floats over it as the popup chat (see [`pip::pip_chat`]).
fn shell(s: &Pim, t: &Tokens, k: &rune_kit::Kit, viewport: (f32, f32), cx: &mut Cx<Pim>, layer: &mut Vec<El>) -> El {
    let leading = effective_tab_bar_leading_inset(cfg!(target_os = "macos"), cx.titlebar_inset(), cx.is_full_screen());
    let header = tab_bar::tab_bar(s, t, viewport.0, leading);
    let body = if s.canvas_open() { canvas::canvas(s, t, k, layer, cx) } else { main_pane(s, t, k, viewport, layer) };
    col().w_full().h_full().min_h(0.0).fill(t.background).child(header).child(col().key("body").w_full().grow(1.0).min_h(0.0).child(body))
}

fn main_pane(s: &Pim, t: &Tokens, k: &rune_kit::Kit, viewport: (f32, f32), layer: &mut Vec<El>) -> El {
    let active = s.tabs.active_tab();
    match &active.kind {
        TabKind::NewTab => new_tab::new_tab(s, t, k, viewport, layer),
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
    }
}
