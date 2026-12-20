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
mod popovers;
mod sidebar;

use rune::{Cx, Drag, El, Phase as DragPhase, col, row, text};

use crate::state::{Phase, Pim};
use crate::tabs::{PageKind, TabKind};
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
    let leading_inset = if cfg!(target_os = "macos") && !cx.is_full_screen() {
        cx.titlebar_inset().max(28.0)
    } else { 8.0 };
    // Sidebar
    let sidebar_w = if s.sidebar_collapsed { 0.0 } else { s.sidebar_width.clamp(220.0, 420.0) };
    let canvas_open = s.tabs.active_tab().canvas_open;
    let canvas_pct = s.canvas_width_pct.clamp(30.0, 75.0);
    let non_sidebar_w = (viewport.0 - sidebar_w).max(340.0);
    let canvas_w = if canvas_open { ((non_sidebar_w * canvas_pct / 100.0).clamp(320.0, non_sidebar_w - 340.0)).max(320.0) } else { 0.0 };
    let main_w = (non_sidebar_w - canvas_w).max(340.0);

    let mut content_row = row().w_full().grow(1.0).min_h(0.0);

    // Sidebar pane
    if !s.sidebar_collapsed {
        let sidebar_el = col().w(sidebar_w).h_full().min_w(0.0).fill(t.surface).border(1.0, t.border).child(sidebar::sidebar(s, t));
        content_row = content_row.child(sidebar_el);
        // draggable handle
        let handle = col()
            .key("sidebar-resize-handle")
            .w(6.0)
            .h_full()
            .cursor_resize_col()
            .on_drag(move |s: &mut Pim, d: &mut Drag, _| {
                if d.phase == DragPhase::Move {
                    s.sidebar_width = (s.sidebar_width + d.dx).clamp(220.0, 420.0);
                }
            });
        content_row = content_row.child(handle);
    }

    // Main content (chat or page) with top bar inset for traffic lights
    let main_content = main_pane(s, t, k, main_w, leading_inset, layer);
    content_row = content_row.child(col().w(main_w).h_full().min_w(0.0).min_h(0.0).child(main_content));

    if canvas_open {
        let canvas_handle = col()
            .key("canvas-resize-handle")
            .w(6.0)
            .h_full()
            .cursor_resize_col()
            .fill(t.border)
            .on_drag(move |s: &mut Pim, d: &mut Drag, _| {
                if d.phase == DragPhase::Move {
                    // d.dx positive moves handle right -> canvas shrinks
                    let non_sidebar = 800.0; // approximate, will be recalculated next frame
                    let delta_pct = -d.dx / non_sidebar * 100.0;
                    s.canvas_width_pct = (s.canvas_width_pct + delta_pct).clamp(30.0, 75.0);
                }
            });
        content_row = content_row.child(canvas_handle);
        let canvas_el = col().w(canvas_w).h_full().min_w(0.0).fill(t.background).child(canvas::canvas(s, t, k, layer, cx));
        content_row = content_row.child(canvas_el);
    }

    col().w_full().h_full().min_h(0.0).fill(t.background).child(content_row)
}

fn main_pane(s: &Pim, t: &Tokens, k: &rune_kit::Kit, _main_w: f32, leading_inset: f32, layer: &mut Vec<El>) -> El {
    let active = s.tabs.active_tab();
    match &active.kind {
        TabKind::NewTab => new_tab::new_tab(s, t),
        TabKind::NewChat { .. } | TabKind::Chat { .. } => chat::chat_pane(s, t, k, leading_inset, layer),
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
