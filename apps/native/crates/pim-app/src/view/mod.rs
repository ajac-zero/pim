mod agents;
mod apps;
mod auth;
mod canvas;
mod chat;
mod coding;
mod compact;
mod composer;
mod lists;
mod mcp;
mod new_tab;
#[cfg(not(mobile))]
pub mod outpost;
mod pages;
mod palette;
pub mod pip;
pub(crate) mod popovers;
pub mod sidebar;
pub mod subscriptions;
pub mod tab_bar;

use rune::{Color, Cx, El, ScrollSpec, SurfaceFit, col, el, row, text};

use crate::state::{Phase, Pim};
use crate::tabs::{PageKind, TabKind, effective_tab_bar_leading_inset};
use crate::theme::Tokens;
use crate::widgets::*;

/// The narrowest window the desktop shell is drawn in. Below it, and on a phone, the compact one is.
const COMPACT_BELOW: f32 = 720.0;

pub fn view(s: &Pim, cx: &mut Cx<Pim>) -> El {
    let viewport = cx.window_size();
    let compact = s.mobile || viewport.0 < COMPACT_BELOW;
    let t = if compact { s.tokens().phone() } else { s.tokens() };
    crate::icons::tint_in_srgb(compact);
    let k = t.kit();
    cx.foreground(t.foreground);
    cx.focus_ring(2.0, 2.0, t.ring);
    // The compact shell keeps clear of the status bar, display cutouts, the navigation bar and the soft keyboard.
    let insets = if compact {
        let (safe, keyboard) = s.preview_insets.unwrap_or_else(|| (cx.safe_area(), cx.keyboard_inset()));
        [safe[0], safe[1], safe[2].max(keyboard), safe[3]]
    } else {
        [0.0; 4]
    };
    let [top, right, bottom, left] = insets;
    let size = (viewport.0 - left - right, viewport.1 - top - bottom);
    let mut layer: Vec<El> = Vec::new();
    let mut body = match s.phase {
        Phase::Starting => col().w_full().h_full().center().child(meta("Connecting to Pim…", t.muted_foreground)),
        Phase::SignedOut => auth::auth(s, &t, size.0, compact),
        Phase::Ready if compact => compact::shell(s, &t, &k, size, cx, &mut layer),
        Phase::Ready => shell(s, &t, &k, viewport, cx, &mut layer),
    };
    if compact {
        body = col().key("compact-insets").w_full().h_full().pt(top).pr(right).pb(bottom).pl(left).child(body);
    }
    let drawer = (compact && s.drawer_open && s.phase == Phase::Ready).then(|| compact::drawer(s, &t, viewport.0, insets));
    let active_pop = if s.phase == Phase::Ready { popovers::active_popover(s, &t, compact, viewport.0) } else { None };
    let active_pal = if s.phase == Phase::Ready { palette::palette(s, &t, viewport.0, compact, top) } else { None };
    let active_lb = if s.phase == Phase::Ready { lightbox_overlay(s, &t, viewport, compact, insets) } else { None };

    // A closed web app must stop running; hiding it under something else is Rune's job (see `webview`).
    let web_app_open = s.phase == Phase::Ready && s.canvas_open() && s.canvas.file.as_ref().and_then(canvas::web_content).is_some();
    if !web_app_open {
        crate::webview::clear();
    }

    let mut pop_host = el()
        .key("popover-host")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .hover_passes_below()
        .wheel_passes_below();
    if let Some(pop) = active_pop {
        pop_host = pop_host.child(pop);
    }
    let surface = if compact { t.background } else { t.frame };
    let mut root = col().key("app-root").w_full().h_full().fill(surface).child(body);
    if let Some(drawer) = drawer {
        root = root.child(drawer);
    }
    root = root.child(pop_host);
    if let Some(line) = &s.notice {
        root = root.child(notice(line, bottom, &t));
    }
    if let Some(overlay) = active_pal {
        root = root.child(overlay);
    }
    if let Some(lb) = active_lb {
        root = root.child(lb);
    }
    rune_kit::root(root, layer)
}

fn notice(line: &str, bottom_inset: f32, t: &Tokens) -> El {
    col().absolute(0.0, 0.0).w_full().h_full().justify_end().items_center().pb(24.0 + bottom_inset).child(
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

    let stage_key = stage_key(s);
    let stage_content = if s.canvas_open() {
        inset_card(t, &stage_key, canvas::canvas(s, t, k, stage_w, false, layer, cx))
    } else {
        inset_card(t, &stage_key, main_pane(s, t, k, (stage_w, viewport.1), false, layer))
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
            .child(sidebar::sidebar(s, t, leading, None))
            .child(stage)
    } else {
        col()
            .key("arc-shell")
            .w_full()
            .h_full()
            .min_h(0.0)
            .fill(t.frame)
            .child(sidebar::collapsed_top_bar(s, t, leading, viewport.0))
            .child(stage)
    };
    if s.canvas_open() {
        if s.standalone_canvas {
            frame = frame.child(pip::standalone_app_pip(s, t, viewport));
        } else if s.active_chat_id().is_some() || matches!(s.tabs.active_tab().kind, TabKind::NewChat { .. }) {
            frame = frame.child(pip::pip_chat(s, t, k, viewport));
        }
    }
    frame
}

/// A key of its own for each thing the main area can show, so none inherits another's scroll or focus.
fn stage_key(s: &Pim) -> String {
    if s.canvas_open() {
        return format!("stage-canvas-{}", s.canvas_active.as_deref().unwrap_or("none"));
    }
    match &s.tabs.active_tab().kind {
        TabKind::NewTab => "stage-new-tab".to_string(),
        TabKind::NewChat { .. } => "stage-new-chat".to_string(),
        TabKind::Chat { chat_id } => format!("stage-chat-{chat_id}"),
        TabKind::Page(p) => format!("stage-page-{}", p.slug()),
    }
}

fn inset_card(t: &Tokens, key: &str, child: El) -> El {
    col()
        .key(key.to_string())
        .w_full()
        .h_full()
        .min_h(0.0)
        .radius(12.0)
        .continuous_corners()
        .fill(t.background)
        .border(1.0, t.card_border)
        .child(child)
}

fn main_pane(s: &Pim, t: &Tokens, k: &rune_kit::Kit, viewport: (f32, f32), compact: bool, layer: &mut Vec<El>) -> El {
    let active = s.tabs.active_tab();
    match &active.kind {
        TabKind::NewTab | TabKind::NewChat { .. } => new_tab::new_tab(s, t, k, viewport, compact, layer),
        TabKind::Chat { .. } => chat::chat_pane(s, t, k, viewport.0, compact, layer),
        TabKind::Page(page) => match page {
            PageKind::Agents => agents::agents(s, t, k, viewport.0, layer),
            PageKind::Mcp => mcp::mcp(s, t, viewport.0, compact),
            PageKind::Files => pages::files(s, t),
            PageKind::Apps => apps::apps(s, t, compact),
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


/// Full-window Arc-inspired Image Inspector Lightbox opened when clicking any inline chat image.
fn lightbox_overlay(s: &Pim, t: &Tokens, viewport: (f32, f32), compact: bool, insets: [f32; 4]) -> Option<El> {
    let side = if compact { composer::TOUCH } else { 28.0 };
    let lb = s.lightbox.as_ref()?;
    let (pixels, nat_size) = match s.images.get(lb.key.trim()) {
        Some(crate::images::Slot::Ready { pixels, size, .. }) => (Some(pixels), Some(*size)),
        _ => (None, None),
    };

    let ws_path = crate::images::canonical_workspace_path(&lb.key);
    let ext_url = crate::ui_host::safe_https_url(&lb.key);

    let title = lb
        .caption
        .clone()
        .or_else(|| ws_path.as_deref().and_then(|p| p.rsplit('/').next()).map(str::to_string))
        .unwrap_or_else(|| "Image".to_string());
    let dims = nat_size.map(|(w, h)| format!("{w} × {h}")).unwrap_or_default();
    let zoom_pct = format!("{}%", (lb.zoom * 100.0).round() as u32);

    let mut right = row().gap(if compact { 0.0 } else { 4.0 }).center_y();
    right = right
        .child(
            row()
                .key("lightbox-zoom-out")
                .size(side, side)
                .radius(8.0)
                .continuous_corners()
                .center()
                .role("button")
                .label("Zoom out")
                .help("Zoom out (-)")
                .focusable(true)
                .hover_fill(t.frame_tile_hover)
                .child(text("−".to_string()).font(font(15.0, 600.0)).color(if lb.zoom > 1.01 { t.foreground } else { t.muted_foreground.alpha(0.5) }))
                .on_press(|s: &mut Pim| s.lightbox_zoom_out()),
        )
        .child(
            row()
                .key("lightbox-zoom-reset")
                .h(side)
                .px(9.0)
                .radius(8.0)
                .continuous_corners()
                .center()
                .role("button")
                .label("Reset zoom")
                .help("Reset zoom to fit (0)")
                .focusable(true)
                .fill(t.frame_tile)
                .border(1.0, t.border)
                .hover_fill(t.frame_tile_hover)
                .child(text(zoom_pct).font(font(12.0, 500.0)).color(t.foreground))
                .on_press(|s: &mut Pim| s.lightbox_reset_zoom()),
        )
        .child(
            row()
                .key("lightbox-zoom-in")
                .size(side, side)
                .radius(8.0)
                .continuous_corners()
                .center()
                .role("button")
                .label("Zoom in")
                .help("Zoom in (+)")
                .focusable(true)
                .hover_fill(t.frame_tile_hover)
                .child(icon_el(LucideIcon::Plus, 14.5, if lb.zoom < 3.99 { t.foreground } else { t.muted_foreground.alpha(0.5) }))
                .on_press(|s: &mut Pim| s.lightbox_zoom_in()),
        );

    // Downloads is a computer's folder.
    if pixels.is_some() && !s.mobile {
        right = right.child(
            row()
                .key("lightbox-download")
                .size(side, side)
                .radius(8.0)
                .continuous_corners()
                .center()
                .role("button")
                .label("Download")
                .help("Save to Downloads")
                .focusable(true)
                .hover_fill(t.frame_tile_hover)
                .child(icon_el(LucideIcon::Download, 14.5, t.foreground))
                .on_press(|s: &mut Pim| s.download_lightbox_image()),
        );
    }

    if let Some(path) = ws_path {
        right = right.child(
            row()
                .key("lightbox-open-canvas")
                .h(side)
                .px(10.0)
                .gap(6.0)
                .radius(8.0)
                .continuous_corners()
                .center_y()
                .role("button")
                .label("Open in Canvas")
                .help("Open this file in Canvas")
                .focusable(true)
                .fill(t.frame_tile)
                .border(1.0, t.border)
                .hover_fill(t.frame_tile_hover)
                .child(icon_el(LucideIcon::PanelRight, 13.5, t.muted_foreground))
                .children((!compact).then(|| text("Canvas".to_string()).font(font(12.0, 500.0)).color(t.foreground)))
                .on_press(move |s: &mut Pim| {
                    s.close_lightbox();
                    s.open_file(&path);
                }),
        );
    }

    if let Some(url) = ext_url {
        right = right.child(
            row()
                .key("lightbox-open-browser")
                .size(side, side)
                .radius(8.0)
                .continuous_corners()
                .center()
                .role("button")
                .label("Open in browser")
                .help(url.clone())
                .focusable(true)
                .hover_fill(t.frame_tile_hover)
                .child(icon_el(LucideIcon::ExternalLink, 14.0, t.muted_foreground))
                .on_press(move |s: &mut Pim| s.pending_open = Some(url.clone())),
        );
    }

    right = right.child(
        row()
            .key("lightbox-close")
            .size(side, side)
            .radius(8.0)
            .continuous_corners()
            .center()
            .role("button")
            .label("Close image")
            .help("Close (Esc)")
            .focusable(true)
            .hover_fill(t.frame_tile_hover)
            .child(icon_el(LucideIcon::X, 15.0, t.foreground))
            .on_press(|s: &mut Pim| s.close_lightbox()),
    );

    let mut left = row()
        .grow(1.0)
        .min_w(0.0)
        .gap(10.0)
        .center_y()
        .child(text(title).key("lightbox-title").font(font(13.5, 600.0)).color(t.foreground).truncate().shrink());
    if !dims.is_empty() && !compact {
        left = left.child(
            row()
                .h(22.0)
                .px(8.0)
                .radius(11.0)
                .center()
                .fill(t.frame_tile)
                .border(1.0, t.border)
                .child(text(dims).font(font(11.0, 500.0)).color(t.muted_foreground)),
        );
    }

    let toolbar = row()
        .key("lightbox-toolbar")
        .w_full()
        .max_w(860.0)
        .h(if compact { 52.0 } else { 44.0 })
        .px(if compact { 8.0 } else { 14.0 })
        .gap(if compact { 4.0 } else { 10.0 })
        .radius(14.0)
        .continuous_corners()
        .center_y()
        .fill(t.popover)
        .border(1.0, t.card_border)
        .shadow(4.0, 20.0, t.shadow_color)
        .child(left)
        .child(right)
        .on_press(|_: &mut Pim| {});

    let avail_w = if compact { viewport.0 - 24.0 } else { (viewport.0 - 80.0).max(240.0) };
    let avail_h = (viewport.1 - 136.0 - insets[0] - insets[2]).max(200.0);
    let stage = if let (Some(pixels), Some((nw, nh))) = (pixels, nat_size) {
        // Fit to viewport at 1.0x (scaling up small images modestly or keeping crisp aspect), then apply zoom.
        let scale = (avail_w / nw.max(1) as f32).min(avail_h / nh.max(1) as f32).min(2.0);
        let fit_w = (nw as f32 * scale).max(64.0);
        let fit_h = (nh as f32 * scale).max(64.0);
        let dw = fit_w * lb.zoom;
        let dh = fit_h * lb.zoom;
        let pic = el()
            .key("lightbox-image")
            .w(dw)
            .h(dh)
            .radius(12.0)
            .continuous_corners()
            .border(1.0, t.card_border)
            .shadow(8.0, 32.0, Color::BLACK.alpha(0.5))
            .pixels_fit(pixels, SurfaceFit::Fit)
            .role("button")
            .label(if lb.zoom > 1.01 { "Fit image to window" } else { "Zoom image to 200%" })
            .help("Click image to toggle 200% zoom")
            .focusable(true)
            .on_press(|s: &mut Pim| s.lightbox_toggle_zoom());

        if lb.zoom > 1.01 {
            col()
                .key("lightbox-stage")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .scroll(ScrollSpec { stick_bottom: false })
                .child(row().w_full().justify_center().py(12.0).child(pic))
        } else {
            col().key("lightbox-stage").w_full().grow(1.0).min_h(0.0).center().child(pic)
        }
    } else {
        col()
            .key("lightbox-stage")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .center()
            .child(meta("Loading image…", Color::WHITE.alpha(0.8)))
    };

    Some(
        col()
            .key("lightbox-overlay")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .px(if compact { 8.0 } else { 24.0 })
            .pt(if compact { insets[0] + 8.0 } else { 20.0 })
            .pb(if compact { insets[2] + 8.0 } else { 20.0 })
            .gap(16.0)
            .items_center()
            .fill(Color::BLACK.alpha(0.84))
            .child(toolbar)
            .child(stage)
            .on_press(|s: &mut Pim| s.close_lightbox()),
    )
}
