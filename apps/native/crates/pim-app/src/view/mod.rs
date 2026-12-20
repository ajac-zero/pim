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

use crate::state::{FileKind2, Phase, Pim};
use crate::tabs::{PageKind, TabKind, effective_tab_bar_leading_inset};
use crate::theme::Tokens;
use crate::webview::{WebViewRect, WebViewState};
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
    let active_pop = if s.phase == Phase::Ready { popovers::active_popover(s, &t) } else { None };
    let active_pal = if s.phase == Phase::Ready { palette::palette(s, &t) } else { None };
    let overlay_open = active_pop.is_some() || active_pal.is_some() || s.menu.is_some() || !layer.is_empty();

    sync_canvas_webview(s, viewport, overlay_open);

    if let Some(pop) = active_pop {
        root = root.child(pop);
    }
    if let Some(line) = &s.notice {
        root = root.child(notice(line, &t));
    }
    if let Some(overlay) = active_pal {
        root = root.child(overlay);
    }
    rune_kit::root(root, layer)
}

fn sync_canvas_webview(s: &Pim, viewport: (f32, f32), overlay_open: bool) {
    if s.phase != Phase::Ready || !s.canvas_open() {
        crate::webview::hide(true);
        return;
    }
    let Some(file) = s.canvas.file.as_ref() else {
        crate::webview::hide(true);
        return;
    };
    let wants_webview = match file.kind {
        FileKind2::WebApp => !file.loading && file.error.is_none() && file.web_url.is_some(),
        FileKind2::Html => !file.loading && !file.editing && file.error.is_none() && (file.web_url.is_some() || !file.saved.is_empty()),
        _ => false,
    };
    if !wants_webview {
        crate::webview::hide(true);
        return;
    }
    if overlay_open {
        // Temporarily hide without unloading while a popover/palette is open above the canvas.
        crate::webview::hide(false);
        return;
    }

    let sidebar_w = if s.sidebar_open { sidebar::SIDEBAR_WIDTH } else { 0.0 };
    let bezel_l = if s.sidebar_open { 0.0 } else { 8.0 };
    let stage_w = (viewport.0 - sidebar_w - bezel_l - 8.0).max(320.0);

    // Canvas header is 48px + 1px hairline inside the top bezel (or collapsed top bar) and 1px card border.
    let top_frame = if s.sidebar_open { 8.0 } else { sidebar::TOP_BAR_HEIGHT };
    let top_inset = top_frame + 49.0;
    let wv_x = sidebar_w + bezel_l + 1.0;
    let wv_y = top_inset;
    let wv_w = (stage_w - 2.0).max(0.0);
    let wv_h = (viewport.1 - top_inset - 9.0).max(0.0);

    let excluded = if s.active_chat_id().is_some() {
        let (px, py) = s.pip.resolved_pos(viewport);
        let (pw, ph) = s.pip.size();
        let pr = if s.pip.minimized { ph / 2.0 } else { 16.0 };
        Some(WebViewRect { x: px, y: py, w: pw, h: ph, radius: pr })
    } else {
        None
    };

    crate::webview::sync(
        Some(WebViewState {
            frame: WebViewRect { x: wv_x, y: wv_y, w: wv_w, h: wv_h, radius: 11.0 },
            excluded,
            url: file.web_url.clone(),
            html: if file.web_url.is_none() { Some(file.saved.clone()) } else { None },
            reload_seq: file.reload_seq,
        }),
        false,
    );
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
/// an 8px bezel around a rounded 12px inset card. When Canvas is open, Canvas takes the full
/// main inset card and Chat floats above it as a draggable, minimizable PiP popup.
fn shell(s: &Pim, t: &Tokens, k: &rune_kit::Kit, viewport: (f32, f32), cx: &mut Cx<Pim>, layer: &mut Vec<El>) -> El {
    let leading = effective_tab_bar_leading_inset(cfg!(target_os = "macos"), cx.titlebar_inset(), cx.is_full_screen());
    let sidebar_w = if s.sidebar_open { sidebar::SIDEBAR_WIDTH } else { 0.0 };
    let bezel_l = if s.sidebar_open { 0.0 } else { 8.0 };
    let stage_w = (viewport.0 - sidebar_w - bezel_l - 8.0).max(320.0);

    let stage_content = if s.canvas_open() {
        inset_card(t, canvas::canvas(s, t, k, stage_w, layer, cx))
    } else {
        inset_card(t, main_pane(s, t, k, (stage_w, viewport.1), layer))
    };

    let stage = col()
        .key("body")
        .grow(1.0)
        .min_w(0.0)
        .h_full()
        .min_h(0.0)
        .pt(if s.sidebar_open { 8.0 } else { 0.0 })
        .pb(8.0)
        .pr(8.0)
        .pl(bezel_l)
        .child(stage_content);

    let mut frame = if s.sidebar_open {
        row()
            .key("arc-shell")
            .w_full()
            .h_full()
            .min_h(0.0)
            .fill(t.frame)
            .child(sidebar::sidebar(s, t, leading))
            .child(stage)
    } else {
        col()
            .key("arc-shell")
            .w_full()
            .h_full()
            .min_h(0.0)
            .fill(t.frame)
            .child(sidebar::collapsed_top_bar(s, t, leading))
            .child(stage)
    };
    if s.canvas_open() && s.active_chat_id().is_some() {
        frame = frame.child(pip::pip_chat(s, t, viewport));
    }
    frame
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
