//! OpenUI Apps launcher page: lists .openui apps from /workspace/apps, lets you open any app
//! independently of a conversation (with 0ms cached switching), or spin up a fresh chat with its author agent.

use rune::{El, ScrollSpec, col, row, spacer, text};

use crate::pim_openui::{OpenUiMeta, theme_accent};
use crate::state::Pim;
use crate::theme::Tokens;
use crate::widgets::*;

/// The apps as cards, two to a row, or one in the compact layout.
pub fn apps(s: &Pim, t: &Tokens, compact: bool) -> El {
    let per_row = if compact { 1 } else { 2 };
    let header = row()
        .w_full()
        .h(56.0)
        .px(24.0)
        .gap(12.0)
        .center_y()
        .window_drag()
        .child(icon_el(LucideIcon::LayoutGrid, 17.0, t.foreground))
        .child(text("Apps".to_string()).font(font(16.0, 600.0)).color(t.foreground))
        .child(spacer())
        .child(
            row()
                .key("apps-refresh")
                .size(30.0, 30.0)
                .radius(8.0)
                .continuous_corners()
                .center()
                .role("button")
                .label("Refresh apps")
                .help("Refresh apps")
                .focusable(true)
                .hover_fill(t.muted)
                .child(icon_el(LucideIcon::RotateCcw, 15.0, t.muted_foreground))
                .on_press(|s: &mut Pim| s.refresh_apps()),
        );

    let mut entries: Vec<_> = s
        .apps_entries
        .data
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .filter(|e| e.name.ends_with(".openui"))
        .cloned()
        .collect();
    entries.sort_by(|a, b| a.name.cmp(&b.name));

    let content = if s.apps_entries.loading && entries.is_empty() {
        {
            let mut grid = col().w_full().gap(16.0);
            for row_i in 0..2 {
                let mut r = row().w_full().gap(16.0);
                for col_i in 0..per_row {
                    let idx = row_i * per_row + col_i;
                    r = r.child(col().grow(1.0).min_w(0.0).child(skeleton_app_card(idx, t)));
                }
                grid = grid.child(r);
            }
            grid
        }
    } else if entries.is_empty() {
        col()
            .w_full()
            .py(56.0)
            .center()
            .gap(10.0)
            .child(icon_el(LucideIcon::Sparkles, 28.0, t.muted_foreground))
            .child(text("No OpenUI apps yet".to_string()).font(font(15.0, 600.0)).color(t.foreground))
            .child(meta("Ask any agent to build an interactive .openui app in /workspace/apps/", t.muted_foreground).wrap())
    } else {
        let mut grid = col().w_full().gap(16.0);
        for pair in entries.chunks(per_row) {
            let mut r = row().w_full().gap(16.0);
            for entry in pair {
                let path = entry.path.clone();
                let meta = s.apps_meta.get(&path).cloned().unwrap_or_default();
                r = r.child(col().grow(1.0).min_w(0.0).child(app_card(s, &path, &entry.name, &meta, t)));
            }
            if pair.len() < per_row {
                r = r.child(col().grow(1.0).min_w(0.0));
            }
            grid = grid.child(r);
        }
        grid
    };

    col()
        .key("apps-page")
        .w_full()
        .h_full()
        .min_h(0.0)
        .child(header)
        .child(hairline_h(t))
        .child(
            col()
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .scroll(ScrollSpec { stick_bottom: false })
                .child(col().w_full().px(24.0).py(20.0).child(content)),
        )
}

fn app_card(s: &Pim, path: &str, filename: &str, app_meta: &OpenUiMeta, t: &Tokens) -> El {
    let accent = theme_accent(app_meta.theme.as_deref(), t.primary);
    let title = app_meta
        .title
        .clone()
        .unwrap_or_else(|| filename.trim_end_matches(".openui").replace('-', " "));
    let subtitle = app_meta
        .subtitle
        .clone()
        .unwrap_or_else(|| path.to_string());
    let author = s.app_author_agent(path);
    let author_name = author.map(|a| a.name.clone()).or_else(|| app_meta.author.clone()).unwrap_or_else(|| "Groves".into());

    let banner = if let Some(bpath) = app_meta.banner.as_deref() {
        match s.images.get(bpath.trim()) {
            Some(crate::images::Slot::Ready { pixels, .. }) => rune::el().pixels_fit(pixels, rune::SurfaceFit::Fill)
                .key(format!("app-card-banner-{path}"))
                .w_full()
                .h(92.0)
                .radius(10.0)
                .continuous_corners(),
            _ => row().key(format!("app-card-banner-{path}")).w_full().h(92.0).radius(10.0).continuous_corners().fill(accent.alpha(0.14)),
        }
    } else {
        row().w_full().h(10.0).radius(6.0).fill(accent.alpha(0.55))
    };

    let open_p = path.to_string();
    let open_p2 = path.to_string();


    col()
        .key(format!("app-card-{path}"))
        .w_full()
        .min_w(0.0)
        .px(16.0)
        .py(14.0)
        .radius(14.0)
        .continuous_corners()
        .gap(10.0)
        .fill(t.surface)
        .border(1.0, accent.alpha(0.28))
        .child(
            col()
                .w_full()
                .gap(8.0)
                .role("button")
                .label(format!("Open {title}, {subtitle}"))
                .on_press(move |s: &mut Pim| s.open_standalone_app(&open_p))
                .child(banner)
                .child(text(title.clone()).font(font(15.0, 600.0)).color(t.foreground).wrap())
                .child(text(subtitle.clone()).font(t.meta_font(400.0)).color(t.muted_foreground).wrap()),
        )
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(agent_avatar(s, author, &author_name, 20.0, t))
                .child(meta(&author_name, t.muted_foreground))
                .child(spacer())

                .child(
                    row()
                        .key(format!("app-open-{path}"))
                        .px(12.0)
                        .py(6.0)
                        .radius(8.0)
                        .center_y()
                        .fill(accent)
                        .role("button")
                        .label(format!("Open {title}"))
                        .on_press(move |s: &mut Pim| s.open_standalone_app(&open_p2))
                        .child(text("Open".to_string()).font(t.meta_font(600.0)).color(rune::Color::srgba(0x0B0F14FF))),
                ),
        )
}

fn skeleton_app_card(idx: usize, t: &Tokens) -> El {
    col()
        .key(format!("app-skel-{idx}"))
        .w_full()
        .min_w(0.0)
        .px(16.0)
        .py(14.0)
        .radius(14.0)
        .continuous_corners()
        .gap(10.0)
        .fill(t.surface)
        .border(1.0, t.border)
        .child(row().w_full().h(92.0).radius(10.0).continuous_corners().fill(t.muted.alpha(0.55)))
        .child(row().w(180.0).h(16.0).radius(6.0).fill(t.muted.alpha(0.65)))
        .child(row().w_full().h(12.0).radius(5.0).fill(t.muted.alpha(0.40)))
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(row().size(20.0, 20.0).radius(10.0).fill(t.muted.alpha(0.55)))
                .child(row().w(64.0).h(12.0).radius(5.0).fill(t.muted.alpha(0.40)))
                .child(spacer())
                .child(row().w(58.0).h(26.0).radius(8.0).fill(t.muted.alpha(0.55))),
        )
}
