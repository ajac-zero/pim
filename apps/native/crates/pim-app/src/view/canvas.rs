use rune::{Cx, El, ScrollSpec, col, row, spacer, text, text_input};
use rune_kit::Kit;

use crate::state::{FileKind2, Pim};
use crate::theme::Tokens;
use crate::view::chat;
use crate::widgets::*;

/// The full-screen Canvas: every pixel of the window under the header, edge to edge. The chat floats over it as the popup
/// chat, so the Canvas only draws its own file tabs and the open file.
pub fn canvas(s: &Pim, t: &Tokens, k: &Kit, pane_w: f32, layer: &mut Vec<El>, _cx: &mut Cx<Pim>) -> El {
    let tabs = s.canvas_tabs.clone();
    let active = s.canvas_active.clone().unwrap_or_else(|| tabs.first().cloned().unwrap_or_default());
    let bar_inner = if tabs.len() > 1 {
        let mut inner = row().gap(2.0).h_full().center_y();
        for tab in &tabs {
            let is_active = tab == &active;
            let name = tab.rsplit('/').next().unwrap_or(tab);
            let close_path = tab.clone();
            let select_path = tab.clone();
            let tab_row = row()
                .h(42.0)
                .px(10.0)
                .gap(6.0)
                .center_y()
                .child(text(name.to_string()).font(t.meta_font(if is_active { 600.0 } else { 400.0 })).color(if is_active {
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
                    .label(name.to_string())
                    .focusable(true)
                    .on_press(move |s: &mut Pim| s.select_canvas_tab(&select_path)),
            );
        }
        row().key("canvas-tab-bar").w_full().h(48.0).px(8.0).gap(8.0).center_y().child(inner).child(spacer()).child(icon_button(
            "canvas-close",
            LucideIcon::X,
            "Close canvas",
            t,
            |s| s.close_canvas(),
        ))
    } else if let Some(tab) = tabs.first() {
        let name = tab.rsplit('/').next().unwrap_or(tab);
        row()
            .key("canvas-tab-single")
            .w_full()
            .h(48.0)
            .px(12.0)
            .gap(8.0)
            .center_y()
            .child(text(name.to_string()).font(t.meta_font(600.0)).color(t.foreground))
            .child(spacer())
            .child(icon_button("canvas-expand", if s.canvas_expanded { LucideIcon::Minimize2 } else { LucideIcon::Maximize2 }, if s.canvas_expanded { "Split view" } else { "Expand canvas" }, t, |s| s.toggle_canvas_expanded())).child(icon_button("canvas-close", LucideIcon::X, "Close canvas", t, |s| s.close_canvas()))
    } else {
        let single_name = s.canvas.file.as_ref().and_then(|f| f.path.rsplit('/').next()).unwrap_or("Canvas");
        row()
            .key("canvas-tab-single")
            .w_full()
            .h(48.0)
            .px(16.0)
            .center_y()
            .window_drag()
            .child(text(single_name.to_string()).font(font(14.5, 600.0)).color(t.foreground))
            .child(spacer())
            .child(icon_button("canvas-expand", if s.canvas_expanded { LucideIcon::Minimize2 } else { LucideIcon::Maximize2 }, if s.canvas_expanded { "Split view" } else { "Expand canvas" }, t, |s| s.toggle_canvas_expanded())).child(icon_button("canvas-close", LucideIcon::X, "Close canvas", t, |s| s.close_canvas()))
    };
    let tab_bar = col().w_full().child(bar_inner).child(hairline_h(t));

    let body = if let Some(file) = &s.canvas.file {
        file_view(s, file, (pane_w - 48.0).clamp(260.0, 960.0), t, k, layer)
    } else {
        col().w_full().grow(1.0).center().child(meta("No file open", t.muted_foreground))
    };

    col().key("canvas").w_full().grow(1.0).min_h(0.0).child(tab_bar).child(body)
}

fn file_view(s: &Pim, file: &crate::state::OpenFile, max_w: f32, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    if file.loading {
        return col().w_full().grow(1.0).center().child(meta("Loading…", t.muted_foreground));
    }
    let mut header = row().w_full().h(34.0).px(16.0).gap(8.0).center_y();
    let name = file.path.rsplit('/').next().unwrap_or("File");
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
    } else if file.kind != FileKind2::Image {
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
            FileKind2::Text => text(file.edit.text.clone()).font(font(14.0, 400.0).mono()).color(t.foreground).wrap().selectable(true),
        }
    });
    col()
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .child(col().w_full().child(header).child(hairline_h(t)).child(row().w_full().justify_center().child(body)))
}

fn openui(s: &Pim, file: &crate::state::OpenFile, max_w: f32, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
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
