//! The split pane beside a chat: the workspace's files, Markdown you can read and edit, and `.openui` files drawn live.

use rune::{Cx, El, ScrollSpec, col, row, spacer, text, text_input};
use rune_kit::{Kit, Markdown};

use crate::state::{FileKind2, OpenFile, Pim};
use crate::theme::Tokens;
use crate::view::{chat, pages};
use crate::widgets::*;

pub const WIDTH: f32 = 440.0;

pub fn canvas(s: &Pim, t: &Tokens, k: &Kit, layer: &mut Vec<El>, _cx: &mut Cx<Pim>) -> El {
    let body = match &s.canvas.file {
        Some(file) => file_view(s, file, t, k, layer),
        None => {
            col().w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(col().w_full().px(12.0).py(8.0).child(pages::file_list(s, t)))
        }
    };
    let title = s.canvas.file.as_ref().map(|f| f.path.rsplit('/').next().unwrap_or("").to_string()).unwrap_or_else(|| "Canvas".into());
    let mut bar = row().w_full().h(52.0).px(14.0).gap(8.0).center_y();
    if s.canvas.file.is_some() {
        bar = bar.child(icon_button("canvas-back", &CHEVRON_LEFT, "Back to files", t, |s| s.close_file()));
    }
    bar = bar.child(text(title).font(font(BODY, 500.0)).color(t.foreground).truncate().shrink());
    if s.canvas.file.as_ref().is_some_and(|f| f.dirty()) {
        bar = bar.child(dot(6.0, t.link));
    }
    bar = bar.child(spacer());
    if let Some(file) = &s.canvas.file {
        if file.kind == FileKind2::Image {
            // A picture is only looked at.
        } else if file.kind != FileKind2::OpenUi || file.editing {
            bar = bar.child(ghost("canvas-mode", if file.editing { "Preview" } else { "Edit" }, t, |s| {
                if let Some(f) = s.canvas.file.as_mut() {
                    f.editing = !f.editing;
                }
            }));
        } else {
            bar = bar.child(ghost("canvas-mode", "Edit source", t, |s| {
                if let Some(f) = s.canvas.file.as_mut() {
                    f.editing = true;
                }
            }));
        }
        if file.dirty() {
            bar = bar.child(primary("canvas-save", if file.saving { "Saving…" } else { "Save" }, t, !file.saving, |s| s.save_file()).h(30.0).px(14.0));
        }
    }
    bar = bar.child(icon_button("canvas-close", &CLOSE, "Hide canvas", t, |s| s.toggle_canvas()));
    col().key("canvas").w(WIDTH).h_full().min_h(0.0).fill(t.background).child(bar).child(hairline_h(t)).child(body)
}

fn file_view(s: &Pim, file: &OpenFile, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    if file.loading {
        return col().w_full().grow(1.0).center().child(meta("Loading…", t.muted_foreground));
    }
    let mut body = col().w_full().px(16.0).py(14.0).gap(12.0);
    if let Some(error) = &file.error {
        body = body.child(text(error.clone()).font(font(META, 400.0)).color(t.destructive).wrap());
    }
    let editing = file.editing;
    body = body.child(if editing {
        text_input(&file.edit, font(14.0, 400.0).mono())
            .key("canvas-editor")
            .label("File contents")
            .color(t.foreground)
            .w_full()
            .min_h(240.0)
            .return_inserts_newline(true)
            .on_edit(|s: &mut Pim| &mut s.canvas.file.as_mut().expect("a file is open while it is edited").edit)
    } else {
        match file.kind {
            FileKind2::Markdown => Markdown::new(file.edit.text.clone())
                .key("canvas-markdown")
                .selectable(true)
                .on_link(|s: &mut Pim, url: &str| s.pending_open = Some(url.to_string()))
                .render(&chat::markdown_style(t, k)),
            FileKind2::OpenUi => openui(s, file, t, k, layer),
            FileKind2::Image => chat::image_el(s, &file.path, "canvas-image".to_string(), WIDTH - 32.0, 600.0, t),
            FileKind2::Text => text(file.edit.text.clone()).font(font(14.0, 400.0).mono()).color(t.foreground).wrap().selectable(true),
        }
    });
    col().w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(body)
}

fn openui(s: &Pim, file: &OpenFile, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let key = file.key();
    if s.ui.is_live(&key) && s.ui.has(&key) {
        let mut pal = openui_rune::render::Palette::new(t.dark);
        pal.t.bg = t.background;
        pal.t.card = t.muted;
        pal.t.card_border = t.border;
        pal.t.text = t.foreground;
        pal.t.text_secondary = t.muted_foreground;
        pal.t.separator = t.border;
        pal.kit = k.clone();
        let (view, modals) = openui_rune::render::render_with::<Pim>(s, WIDTH - 32.0, &pal, &|_, _| None);
        layer.extend(modals);
        return col().key("canvas-openui").w_full().child(view);
    }
    let owned = key.clone();
    let source = file.saved.clone();
    row()
        .key("canvas-openui-card")
        .w_full()
        .px(14.0)
        .py(12.0)
        .radius(18.0)
        .gap(12.0)
        .center_y()
        .fill(t.muted)
        .role("button")
        .label("Make this view live")
        .focusable(true)
        .hover_fill(t.secondary)
        .child(icon_el(&SPARK, 16.0, t.muted_foreground))
        .child(
            col()
                .grow(1.0)
                .gap(2.0)
                .child(text("Interactive view".to_string()).font(font(BODY, 400.0)).color(t.foreground))
                .child(meta("One view is live at a time. Open this one.", t.muted_foreground)),
        )
        .on_press(move |s: &mut Pim| {
            s.ui.feed(&owned, &source, true);
            s.ui.focus(&owned);
        })
}
