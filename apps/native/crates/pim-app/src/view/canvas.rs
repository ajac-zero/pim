//! Full-Bleed Open Canvas / OpenUI App:
//! Fills 100% of the viewport below the icon-only toolbar when opened from a chat tab or Files tab.
//! When opened from a Chat tab, the chat collapses into the draggable frosted PiP popup (`view/pip.rs`).

use rune::{Cx, El, ScrollSpec, col, row, spacer, text, text_input};
use rune_kit::Kit;

use crate::state::{FileKind2, OpenFile, Pim};
use crate::theme::Tokens;
use crate::view::{chat, pages};
use crate::widgets::*;

pub fn canvas(s: &Pim, t: &Tokens, k: &Kit, layer: &mut Vec<El>, cx: &mut Cx<Pim>) -> El {
    let viewport_w = cx.window_size().0.max(480.0);
    let content_w = (viewport_w - 64.0).clamp(400.0, 1080.0);

    let (title, body) = if let Some(inline_key) = &s.canvas.inline_ui_key {
        let label = s.canvas.inline_ui_title.clone().unwrap_or_else(|| "Interactive App".into());
        (label, inline_openui(s, inline_key, content_w, t, k, layer))
    } else if let Some(file) = &s.canvas.file {
        let label = file.path.rsplit('/').next().unwrap_or("Canvas").to_string();
        (label, file_view(s, file, content_w, t, k, layer))
    } else {
        (
            "Workspace Files".to_string(),
            col()
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .scroll(ScrollSpec { stick_bottom: false })
                .child(row().w_full().justify_center().child(col().w_full().max_w(720.0).px(24.0).py(16.0).child(pages::file_list(s, t)))),
        )
    };

    let mut bar = row().w_full().h(42.0).px(16.0).gap(8.0).center_y().fill(t.background);
    if s.canvas.file.is_some() {
        bar = bar.child(icon_button("canvas-back", LucideIcon::ChevronLeft, "Back to files", t, |s| s.close_file()));
    }
    bar = bar.child(text(title).font(t.meta_font(600.0)).color(t.foreground).truncate().shrink());
    if s.canvas.file.as_ref().is_some_and(|f| f.dirty()) {
        bar = bar.child(dot(6.0, t.primary));
    }
    bar = bar.child(spacer());
    if let Some(file) = &s.canvas.file {
        if file.kind == FileKind2::Image {
            // Images are viewed only.
        } else if file.kind == FileKind2::OpenUi {
            bar = bar.child(ghost("canvas-mode", if file.editing { "Preview" } else { "Source" }, t, |s| {
                let Some(f) = s.canvas.file.as_mut() else { return };
                f.editing = !f.editing;
                if !f.editing {
                    let (key, source) = (f.key(), f.edit.text.clone());
                    s.ui.feed(&key, &source, true);
                    s.ui.focus(&key);
                }
            }));
        } else {
            bar = bar.child(ghost("canvas-mode", if file.editing { "Preview" } else { "Edit" }, t, |s| {
                if let Some(f) = s.canvas.file.as_mut() {
                    f.editing = !f.editing;
                }
            }));
        }
        if file.dirty() {
            bar = bar.child(primary("canvas-save", if file.saving { "Saving…" } else { "Save" }, t, !file.saving, |s| s.save_file()).h(28.0).px(14.0));
        }
    }
    bar = bar.child(icon_button("canvas-close", LucideIcon::X, "Close canvas", t, |s| s.close_canvas()));

    col().key("canvas").w_full().grow(1.0).min_h(0.0).fill(t.background).child(bar).child(hairline_h(t)).child(body)
}

fn inline_openui(s: &Pim, key: &str, max_w: f32, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let inner = if s.ui.is_live(key) && s.ui.has(key) {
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
        col().key("canvas-openui").w_full().max_w(max_w).child(view)
    } else {
        let owned = key.to_string();
        row()
            .key("canvas-openui-card")
            .w_full()
            .max_w(640.0)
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
            .child(text("Focus this interactive view".to_string()).font(t.body_font(500.0)).color(t.foreground))
            .on_press(move |s: &mut Pim| s.ui.focus(&owned))
    };
    col().w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(row().w_full().justify_center().px(28.0).py(22.0).child(inner))
}

fn file_view(s: &Pim, file: &OpenFile, max_w: f32, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    if file.loading {
        return col().w_full().grow(1.0).center().child(meta("Loading…", t.muted_foreground));
    }
    let mut body = col().w_full().max_w(max_w).px(28.0).py(22.0).gap(12.0);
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
            .on_edit(|s: &mut Pim| &mut s.canvas.file.as_mut().expect("a file is open while it is edited").edit)
    } else {
        match file.kind {
            FileKind2::Markdown => {
                chat::markdown_el(s, &file.edit.text, "canvas-markdown".to_string(), false, (max_w - 56.0).max(200.0), t, &chat::markdown_style(t, k))
            }
            FileKind2::OpenUi => openui(s, file, max_w, t, k, layer),
            FileKind2::Image => chat::image_el(s, &file.path, "canvas-image".to_string(), max_w, 640.0, t),
            FileKind2::Text => text(file.edit.text.clone()).font(font(14.0, 400.0).mono()).color(t.foreground).wrap().selectable(true),
        }
    });
    col().w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(row().w_full().justify_center().child(body))
}

fn openui(s: &Pim, file: &OpenFile, max_w: f32, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let key = file.key();
    if s.ui.is_live(&key) && s.ui.has(&key) {
        let controller = &s.ui.live_ref().controller;
        if controller.tree().is_none() {
            if controller.pending_fetch_count() > 0 {
                return col().key("canvas-openui").w_full().py(24.0).center().child(meta("Loading data…", t.muted_foreground));
            }
            let detail = controller
                .problems()
                .first()
                .map(|p| p.message.clone())
                .unwrap_or_else(|| "This .openui file has no root component yet. Switch to Source to inspect it.".into());
            return col()
                .key("canvas-openui")
                .w_full()
                .gap(8.0)
                .child(text(detail).font(t.meta_font(400.0)).color(t.muted_foreground).wrap())
                .child(text(file.edit.text.clone()).font(font(13.0, 400.0).mono()).color(t.foreground).wrap().selectable(true));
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
        .continuous_corners()
        .gap(12.0)
        .center_y()
        .fill(t.surface)
        .border(1.0, t.border)
        .role("button")
        .label("Make this view live")
        .focusable(true)
        .hover_fill(t.muted)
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
