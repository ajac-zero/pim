//! The command palette's overlay: a scrim over the window, a search field and the best matches under it. Up and Down
//! move through them, Enter runs one, Escape (or a press on the scrim) closes it.

use rune::{El, Key, col, row, spacer, text, text_input};

use crate::palette::Command;
use crate::state::Pim;
use crate::theme::Tokens;
use crate::widgets::*;

pub const WIDTH: f32 = 560.0;

pub fn palette(s: &Pim, t: &Tokens, window_w: f32, compact: bool, top_inset: f32) -> Option<El> {
    let state = s.palette.as_ref()?;
    let results = s.palette_results();
    let input = text_input(&state.input, font(BODY, 400.0))
        .key("palette-input")
        .label("Search commands, chats and agents")
        .placeholder("Search chats, agents, pages and actions", t.muted_foreground)
        .color(t.foreground)
        .grow(1.0)
        .on_edit(|s: &mut Pim| &mut s.palette.as_mut().expect("the palette is open").input)
        .on_submit(|s: &mut Pim, _| s.palette_run_selected());
    let mut list = col().key("palette-results").w_full().gap(2.0).px(6.0).pb(6.0);
    if results.is_empty() {
        list = list.child(row().w_full().h(36.0).px(10.0).center_y().child(meta("Nothing matches", t.muted_foreground)));
    }
    for (n, entry) in results.iter().enumerate() {
        let selected = n == state.selected.min(results.len().saturating_sub(1));
        let command: Command = entry.command.clone();
        list = list.child(
            row()
                .key(format!("palette-item-{n}"))
                .w_full()
                .h(if compact { 44.0 } else { 36.0 })
                .px(10.0)
                .radius(10.0)
                .gap(10.0)
                .center_y()
                .role("option")
                .label(entry.label.clone())
                .checked(selected)
                .fill(if selected { t.primary.alpha(if t.dark { 0.22 } else { 0.14 }) } else { rune::Color::TRANSPARENT })
                .hover_fill(t.secondary)
                .child(
                    text(entry.label.clone())
                        .font(t.body_font(if selected { 500.0 } else { 400.0 }))
                        .color(if selected { t.primary } else { t.foreground })
                        .truncate()
                        .shrink(),
                )
                .child(spacer())
                .child(meta(entry.group, t.muted_foreground))
                .on_press(move |s: &mut Pim| s.palette_run(command.clone())),
        );
    }
    let panel = frosted_surface(t, 16.0)
        .key("palette")
        .w(WIDTH.min(window_w - 24.0))
        .max_w(WIDTH)
        .child(row().w_full().h(52.0).px(16.0).gap(10.0).center_y().child(icon_el(LucideIcon::Search, 16.0, t.muted_foreground)).child(input))
        .child(hairline_h(t))
        .child(col().w_full().pt(6.0).child(list))
        // A press inside the panel is not a press on the scrim.
        .on_press(|_: &mut Pim| {});
    Some(
        col()
            .key("palette-scrim")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .items_center()
            .pt(if compact { top_inset + 12.0 } else { 96.0 })
            .fill(rune::Color::BLACK.alpha(if t.dark { 0.45 } else { 0.25 }))
            .on_key_preview(|s: &mut Pim, ev, tx| {
                let handled = match ev.key {
                    Key::Escape => {
                        s.close_palette();
                        true
                    }
                    Key::Down => {
                        s.palette_move(1);
                        true
                    }
                    Key::Up => {
                        s.palette_move(-1);
                        true
                    }
                    Key::Enter => {
                        s.palette_run_selected();
                        true
                    }
                    _ => false,
                };
                if handled {
                    tx.instant();
                }
                handled
            })
            .on_press(|s: &mut Pim| s.close_palette())
            .child(panel),
    )
}
