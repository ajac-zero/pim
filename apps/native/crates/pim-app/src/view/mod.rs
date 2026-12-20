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
pub mod sidebar;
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
    let mut root = col().w_full().h_full().fill(t.frame).child(body);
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
            .radius(14.0)
            .continuous_corners()
            .fill(t.popover)
            .border(1.0, t.card_border)
            .shadow(4.0, 18.0, t.shadow_color)
            .child(text(line.to_string()).font(t.meta_font(500.0)).color(t.foreground)),
    )
}

/// Arc-style framed shell: tinted outer frame + 248px collapsible left sidebar wrapping
/// an 8px bezel around rounded 12px inset card(s). Chat + Canvas renders as two side-by-side
/// rounded inset cards separated by a 6px gutter.
fn shell(s: &Pim, t: &Tokens, k: &rune_kit::Kit, viewport: (f32, f32), cx: &mut Cx<Pim>, layer: &mut Vec<El>) -> El {
    let leading = effective_tab_bar_leading_inset(cfg!(target_os = "macos"), cx.titlebar_inset(), cx.is_full_screen());
    let sidebar_w = if s.sidebar_open { sidebar::SIDEBAR_WIDTH } else { 0.0 };
    let bezel_l = if s.sidebar_open { 0.0 } else { 8.0 };
    let stage_w = (viewport.0 - sidebar_w - bezel_l - 8.0).max(320.0);

    let stage_content = if s.canvas_open() {
        if s.canvas_expanded || s.active_chat_id().is_none() {
            inset_card(t, canvas::canvas(s, t, k, stage_w, layer, cx))
        } else {
            let gutter = 6.0;
            let chat_w = ((stage_w - gutter) * 0.50).max(280.0);
            let canvas_w = ((stage_w - gutter) - chat_w).max(280.0);
            row()
                .key("split-stage")
                .w_full()
                .h_full()
                .min_h(0.0)
                .gap(gutter)
                .child(inset_card(t, main_pane(s, t, k, (chat_w, viewport.1), layer)).w(0.0).grow(1.0).min_w(0.0))
                .child(inset_card(t, canvas::canvas(s, t, k, canvas_w, layer, cx)).w(0.0).grow(1.0).min_w(0.0))
        }
    } else {
        inset_card(t, main_pane(s, t, k, (stage_w, viewport.1), layer))
    };

    let stage = col()
        .key("body")
        .grow(1.0)
        .min_w(0.0)
        .h_full()
        .min_h(0.0)
        .pt(8.0)
        .pb(8.0)
        .pr(8.0)
        .pl(bezel_l)
        .child(stage_content);

    let mut frame = row().key("arc-shell").w_full().h_full().min_h(0.0).fill(t.frame);
    if s.sidebar_open {
        frame = frame.child(sidebar::sidebar(s, t, leading));
    }
    frame.child(stage)
}

fn inset_card(t: &Tokens, child: El) -> El {
    col()
        .w_full()
        .h_full()
        .min_h(0.0)
        .radius(12.0)
        .continuous_corners()
        .fill(t.background)
        .border(1.0, t.card_border)
        .child(child)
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
