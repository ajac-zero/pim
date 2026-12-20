use rune::{Cx, El, ScrollSpec, col, row, spacer, text, text_input};
use rune_kit::Kit;

use crate::state::{FileKind2, OpenFile, Pim};
use crate::theme::Tokens;
use crate::view::chat;
use crate::widgets::*;

/// Full-stage Canvas inside the Arc inset card. Chat floats above it as a draggable PiP popup.
pub fn canvas(s: &Pim, t: &Tokens, k: &Kit, pane_w: f32, layer: &mut Vec<El>, _cx: &mut Cx<Pim>) -> El {
    let tabs = s.canvas_tabs.clone();
    let active = s.canvas_active.clone().unwrap_or_else(|| tabs.first().cloned().unwrap_or_default());
    let active_file = s.canvas.file.as_ref();
    let is_web = active_file.is_some_and(|f| matches!(f.kind, FileKind2::WebApp | FileKind2::Html));
    let web_url = active_file.and_then(|f| f.web_url.clone());

    let mut right_actions = row().gap(4.0).center_y();
    if let Some(f) = active_file {
        if f.kind == FileKind2::Html {
            right_actions = right_actions.child(ghost("canvas-mode", if f.editing { "Preview" } else { "Source" }, t, |s| {
                if let Some(f) = s.canvas.file.as_mut() {
                    f.editing = !f.editing;
                }
            }));
        }
    }
    if is_web {
        right_actions = right_actions.child(icon_button("canvas-reload", LucideIcon::RotateCcw, "Reload app", t, |s| s.reload_canvas_web()));
        if let Some(url) = web_url {
            let open_u = url.clone();
            right_actions = right_actions.child(icon_button("canvas-open-browser", LucideIcon::ExternalLink, "Open in browser", t, move |s| {
                s.pending_open = Some(open_u.clone());
            }));
        }
    }
    right_actions = right_actions.child(icon_button("canvas-close", LucideIcon::X, "Close canvas", t, |s| s.close_canvas()));

    let bar_inner = if tabs.len() > 1 {
        let mut inner = row().gap(2.0).h_full().center_y();
        for tab in &tabs {
            let is_active = tab == &active;
            let name = tab_display_name(s, tab);
            let close_path = tab.clone();
            let select_path = tab.clone();
            let tab_row = row()
                .h(42.0)
                .px(10.0)
                .gap(6.0)
                .center_y()
                .child(text(name.clone()).font(t.meta_font(if is_active { 600.0 } else { 400.0 })).color(if is_active {
                    t.foreground
                } else {
                    t.muted_foreground
                }))
       .child(
                    row()
                        .key(format!("close-{}", tab))
                        .size(16.0, 16.0)
                        .radius(8.0)
                        .center()
                        .role("button")
                        .label("Close")
                        .child(icon_el(LucideIcon::X, 10.0, t.muted_foreground))
                        .on_press(move |s: &mut Pim| s.close_canvas_tab(&close_path)),
                );
            let indicator = col().w_full().h(2.0).fill(if is_active { t.foreground } else { rune::Color::TRANSPARENT });
            inner = inner.child(
                col()
                    .key(format!("canvas-tab-{}", tab))
                    .h(48.0)
                    .child(tab_row)
                    .child(indicator)
                    .role("button")
                    .label(name)
                    .focusable(true)
                    .on_press(move |s: &mut Pim| s.select_canvas_tab(&select_path)),
            );
        }
        row().key("canvas-tab-bar").w_full().h(48.0).px(8.0).gap(8.0).center_y().child(inner).child(spacer()).child(right_actions)
    } else if let Some(tab) = tabs.first() {
        let name = tab_display_name(s, tab);
        row()
            .key("canvas-tab-single")
            .w_full()
            .h(48.0)
            .px(16.0)
            .gap(8.0)
            .center_y()
            .window_drag()
            .child(text(name).font(font(14.0, 600.0)).color(t.foreground))
            .child(spacer())
            .child(right_actions)
    } else {
        let single_name = s
            .canvas
            .inline_ui_title
            .clone()
            .or_else(|| active_file.and_then(|f| f.title.clone()))
            .or_else(|| active_file.and_then(|f| f.path.rsplit('/').next().map(str::to_string)))
            .unwrap_or_else(|| "Canvas".into());
        row()
            .key("canvas-tab-single")
            .w_full()
            .h(48.0)
            .px(16.0)
            .center_y()
            .window_drag()
            .child(text(single_name).font(font(14.0, 600.0)).color(t.foreground))
            .child(spacer())
            .child(right_actions)
    };
    let tab_bar = col().w_full().child(bar_inner).child(hairline_h(t));

    let body = if let Some(file) = active_file {
        file_view(s, file, (pane_w - 48.0).clamp(260.0, 1080.0), t, k, layer)
    } else if let Some(key) = &s.canvas.inline_ui_key {
        inline_openui(s, key, (pane_w - 48.0).clamp(260.0, 1080.0), t, k, layer)
    } else {
        col().w_full().grow(1.0).center().child(meta("No file open", t.muted_foreground))
    };

    col().key("canvas").w_full().grow(1.0).min_h(0.0).child(tab_bar).child(body)
}

fn tab_display_name(s: &Pim, tab: &str) -> String {
    if let Some(f) = s.canvas.file.as_ref() {
        if f.path == tab {
            if let Some(title) = &f.title {
                return title.clone();
            }
        }
    }
    tab.rsplit('/').next().unwrap_or(tab).to_string()
}

fn file_view(s: &Pim, file: &OpenFile, max_w: f32, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    if file.loading {
        return col().w_full().grow(1.0).center().child(meta("Loading…", t.muted_foreground));
    }
    if file.kind == FileKind2::WebApp || (file.kind == FileKind2::Html && !file.editing) {
        return web_app_host(file, t);
    }

    let mut header = row().w_full().h(34.0).px(16.0).gap(8.0).center_y();
    let name = file.title.as_deref().unwrap_or_else(|| file.path.rsplit('/').next().unwrap_or("File"));
    header = header.child(text(name.to_string()).font(t.meta_font(500.0)).color(t.foreground));
    if file.dirty() {
        header = header.child(dot(6.0, t.primary));
    }
    header = header.child(spacer());
    if file.kind == FileKind2::OpenUi {
        header = header.child(ghost("canvas-mode", if file.editing { "Preview" } else { "Source" }, t, |s| {
            let Some(f) = s.canvas.file.as_mut() else { return };
            f.editing = !f.editing;
            if !f.editing {
                let (key, source) = (f.key(), f.edit.text.clone());
                s.ui.feed(&key, &source, true);
                s.ui.focus(&key);
            }
        }));
    } else if file.kind != FileKind2::Image && file.kind != FileKind2::Html {
        header = header.child(ghost("canvas-mode", if file.editing { "Preview" } else { "Edit" }, t, |s| {
            if let Some(f) = s.canvas.file.as_mut() {
                f.editing = !f.editing;
            }
        }));
    }
    if file.dirty() {
        header = header.child(primary("canvas-save", if file.saving { "Saving…" } else { "Save" }, t, !file.saving, |s| s.save_file()).h(28.0).px(14.0));
    }
    let mut body = col().w_full().max_w(max_w).px(16.0).py(16.0).gap(12.0);
    if let Some(error) = &file.error {
        body = body.child(text(error.clone()).font(t.meta_font(400.0)).color(t.destructive).wrap());
    }
    let editing = file.editing;
    body = body.child(if editing {
        text_input(&file.edit, font(14.0, 400.0).mono())
            .key("canvas-editor")
            .label("File contents")
            .color(t.foreground)
            .w_full()
            .min_h(360.0)
            .return_inserts_newline(true)
            .on_edit(|s: &mut Pim| &mut s.canvas.file.as_mut().expect("file open").edit)
    } else {
        match file.kind {
            FileKind2::Markdown => {
                chat::markdown_el(s, &file.edit.text, "canvas-markdown".to_string(), false, (max_w - 32.0).max(200.0), t, &chat::markdown_style(t, k))
            }
            FileKind2::OpenUi => openui(s, file, max_w, t, k, layer),
            FileKind2::Image => chat::image_el(s, &file.path, "canvas-image".to_string(), max_w, 640.0, t),
            FileKind2::Text | FileKind2::Html | FileKind2::WebApp => {
                text(file.edit.text.clone()).font(font(14.0, 400.0).mono()).color(t.foreground).wrap().selectable(true)
            }
        }
    });
    col()
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .child(col().w_full().child(header).child(hairline_h(t)).child(row().w_full().justify_center().child(body)))
}

/// Placeholder surface underneath the native macOS WKWebView (also shown in headless snapshots or on errors).
fn web_app_host(file: &OpenFile, t: &Tokens) -> El {
    let title = file.title.as_deref().unwrap_or_else(|| file.path.rsplit('/').next().unwrap_or("Web App"));
    let mut inner = col().items_center().gap(10.0).max_w(420.0);
    if let Some(err) = &file.error {
        inner = inner
            .child(icon_el(LucideIcon::Info, 24.0, t.destructive))
            .child(text(title.to_string()).font(font(15.0, 600.0)).color(t.foreground))
            .child(text(err.clone()).font(t.meta_font(400.0)).color(t.destructive).wrap());
    } else {
        inner = inner
            .child(icon_el(LucideIcon::Monitor, 24.0, t.muted_foreground))
            .child(text(title.to_string()).font(font(15.0, 600.0)).color(t.foreground))
            .child(meta("Interactive web app", t.muted_foreground));
    }
    col().key("canvas-webapp").w_full().grow(1.0).min_h(0.0).center().child(inner)
}

fn inline_openui(s: &Pim, key: &str, max_w: f32, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    if s.ui.is_live(key) && s.ui.has(key) {
        let controller = &s.ui.live_ref().controller;
        if controller.tree().is_none() {
            return col().key("canvas-openui").w_full().grow(1.0).center().child(meta("Loading…", t.muted_foreground));
        }
        let mut pal = openui_rune::render::Palette::new(t.dark);
        pal.t.bg = t.background;
        pal.t.card = t.surface;
        pal.t.card_border = t.border;
        pal.t.text = t.foreground;
        pal.t.text_secondary = t.muted_foreground;
        pal.t.separator = t.border;
        pal.kit = k.clone();
        let (view, modals) = openui_rune::render::render_with::<Pim>(s, max_w, &pal, &|_, _| None);
        layer.extend(modals);
        return col()
            .key("canvas-openui")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .scroll(ScrollSpec { stick_bottom: false })
            .child(row().w_full().justify_center().child(col().w_full().max_w(max_w).px(20.0).py(20.0).child(view)));
    }
    col().w_full().grow(1.0).center().child(meta("Interactive view unavailable", t.muted_foreground))
}

fn openui(s: &Pim, file: &OpenFile, max_w: f32, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let key = file.key();
    if s.ui.is_live(&key) && s.ui.has(&key) {
        let controller = &s.ui.live_ref().controller;
        if controller.tree().is_none() {
            if controller.pending_fetch_count() > 0 {
                return col().key("canvas-openui").w_full().py(24.0).center().child(meta("Loading data…", t.muted_foreground));
            }
            let detail = controller.problems().first().map(|p| p.message.clone()).unwrap_or_else(|| "No root".into());
            return col().key("canvas-openui").w_full().gap(8.0).child(text(detail).font(t.meta_font(400.0)).color(t.muted_foreground).wrap());
        }
        let mut pal = openui_rune::render::Palette::new(t.dark);
        pal.t.bg = t.background;
        pal.t.card = t.surface;
        pal.t.card_border = t.border;
        pal.t.text = t.foreground;
        pal.t.text_secondary = t.muted_foreground;
        pal.t.separator = t.border;
        pal.kit = k.clone();
        let (view, modals) = openui_rune::render::render_with::<Pim>(s, max_w, &pal, &|_, _| None);
        layer.extend(modals);
        return col().key("canvas-openui").w_full().child(view);
    }
    let owned = key.clone();
    let source = file.saved.clone();
    row()
        .key("canvas-openui-card")
        .w_full()
        .px(16.0)
        .py(14.0)
        .radius(16.0)
        .gap(12.0)
        .center_y()
        .fill(t.surface)
        .border(1.0, t.border)
        .role("button")
        .label("Make this view live")
        .focusable(true)
        .child(icon_el(LucideIcon::Sparkles, 16.0, t.primary))
        .child(
            col()
                .grow(1.0)
                .gap(2.0)
                .child(text("Interactive view".to_string()).font(t.body_font(500.0)).color(t.foreground))
                .child(meta("One view is live at a time. Open this one.", t.muted_foreground)),
        )
        .on_press(move |s: &mut Pim| {
            s.ui.feed(&owned, &source, true);
            s.ui.focus(&owned);
        })
}
