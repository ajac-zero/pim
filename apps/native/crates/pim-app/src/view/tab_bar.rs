#![allow(dead_code)]
//! Top Chrome/Safari rounded-top tab bar: `agent icon + title`, graceful collapse to icon-only when narrow, close `×`
//! button, `+` New Tab button, and drag-to-reorder.

use rune::{Color, Drag, El, Phase as DragPhase, col, el, row, text};

use crate::state::Pim;
use crate::tabs::{PageKind, TAB_GAP, Tab, TabKind, compute_tab_layout_with_inset};
use crate::theme::Tokens;
use crate::widgets::*;

pub const TAB_BAR_HEIGHT: f32 = 38.0;

pub fn tab_bar(s: &Pim, t: &Tokens, window_width: f32, leading_inset: f32) -> El {
    let layout = compute_tab_layout_with_inset(window_width, s.tabs.len(), leading_inset);
    let active_idx = s.tabs.active;

    let mut tabs_row = row().key("tab-bar-tabs").h(32.0).gap(TAB_GAP).items_end();
    for (idx, tab) in s.tabs.tabs.iter().enumerate() {
        let is_active = idx == active_idx;
        tabs_row = tabs_row.child(tab_el(s, tab, idx, is_active, layout.tab_width, layout.icon_only, layout.show_close_on_inactive, t));
    }

    let strip = row()
        .key("tab-bar")
        .w_full()
        .h(TAB_BAR_HEIGHT)
        .pr(10.0)
        .items_end()
        .fill(t.chrome)
        .window_drag()
        .child(el().key("tab-bar-leading-spacer").w(leading_inset).h_full().window_drag())
        .child(tabs_row)
        .child(
            row()
                .key("tab-new")
                .size(26.0, 26.0)
                .mb(3.0)
                .ml(6.0)
                .radius(13.0)
                .center()
                .role("button")
                .label("New tab")
                .help(format!("New tab ({})", shortcut("T")))
                .focusable(true)
                .hover_fill(t.tab_inactive)
                .child(icon_el(LucideIcon::Plus, 14.5, t.muted_foreground))
                .on_press(|s: &mut Pim| s.open_new_tab()),
        )
        .child(el().key("tab-bar-drag-spacer").grow(1.0).min_w(10.0).h_full().window_drag());

    col().w_full().child(strip)
}

#[allow(clippy::too_many_arguments)]
fn tab_el(s: &Pim, tab: &Tab, idx: usize, active: bool, width: f32, icon_only: bool, show_close_inactive: bool, t: &Tokens) -> El {
    let id = tab.id;
    let title = tab_title(s, tab);
    let fill = if active { if tab.kind.is_new_tab() { t.background } else { t.surface } } else { Color::TRANSPARENT };
    let hover = if active { fill } else { t.tab_inactive };
    let border_color = if active { t.border } else { Color::TRANSPARENT };

    let mut inner = row()
        .key(format!("tab-{id}"))
        .w(width)
        .h(32.0)
        .px(if icon_only { 6.0 } else { 10.0 })
        .gap(if icon_only { 4.0 } else { 8.0 })
        .center_y()
        .corners([10.0, 10.0, 0.0, 0.0])
        .continuous_corners()
        .fill(fill)
        .hover_fill(hover)
        .border_sides([1.0, 1.0, 1.0, 0.0], border_color)
        .role("tab")
        .label(title.clone())
        .help(title.clone())
        .checked(active)
        .focusable(true)
        .child(tab_icon(s, tab, active, t));

    if !icon_only {
        inner = inner.child(
            text(title)
                .key(format!("tab-title-{id}"))
                .font(font(12.5, if active { 500.0 } else { 400.0 }))
                .color(if active { t.foreground } else { t.muted_foreground })
                .truncate()
                .shrink()
                .grow(1.0),
        );
    }

    let show_close = active || show_close_inactive;
    if show_close {
        inner = inner.child(
            row()
                .key(format!("tab-close-{id}"))
                .size(18.0, 18.0)
                .radius(9.0)
                .center()
                .role("button")
                .label("Close tab")
                .help(format!("Close tab ({})", shortcut("W")))
                .focusable(true)
                .hover_fill(t.secondary)
                .child(icon_el(LucideIcon::X, 11.5, t.muted_foreground))
                .on_press(move |s: &mut Pim| s.close_tab(id)),
        );
    }

    // Drag horizontally across the strip to reorder tabs, or click to select.
    let tab_w = width.max(40.0);
    inner.on_press(move |s: &mut Pim| s.select_tab(id)).on_drag(move |s: &mut Pim, d: &mut Drag, _| match d.phase {
        DragPhase::Down => {
            d.data = idx as f32;
        }
        DragPhase::Move => {
            let start_idx = d.data.round() as isize;
            let shift = (d.dx / tab_w).round() as isize;
            let target = (start_idx + shift).clamp(0, s.tabs.len().saturating_sub(1) as isize) as usize;
            if let Some(current) = s.tabs.tabs.iter().position(|t| t.id == id)
                && current != target
            {
                s.move_tab(current, target);
            }
        }
        DragPhase::Up => {}
    })
}

pub fn tab_title(s: &Pim, tab: &Tab) -> String {
    match &tab.kind {
        TabKind::NewTab => "New Tab".into(),
        TabKind::NewChat { agent_id } => {
            let name = agent_id
                .as_deref()
                .and_then(|id| s.agents.iter().find(|a| a.id == id))
                .or_else(|| s.agents.iter().find(|a| a.default))
                .map(|a| a.name.as_str())
                .unwrap_or("New Chat");
            format!("Chat · {name}")
        }
        TabKind::Chat { chat_id } => s.session(chat_id).map(|c| c.display_title().to_string()).unwrap_or_else(|| "Chat".into()),
        TabKind::Page(page) => page.label().to_string(),
    }
}

fn tab_icon(s: &Pim, tab: &Tab, active: bool, t: &Tokens) -> El {
    match &tab.kind {
        TabKind::NewTab => icon_el(LucideIcon::Sparkles, 14.5, if active { t.primary } else { t.muted_foreground }),
        TabKind::NewChat { agent_id } => {
            let agent = agent_id.as_deref().and_then(|id| s.agents.iter().find(|a| a.id == id)).or_else(|| s.agents.iter().find(|a| a.default));
            let name = agent.map(|a| a.name.as_str()).unwrap_or("Pim");
            agent_avatar(s, agent, name, 18.0, t)
        }
        TabKind::Chat { chat_id } => {
            let agent = s.agent_of(chat_id);
            let name = agent.map(|a| a.name.as_str()).or_else(|| s.session(chat_id).and_then(|c| c.agent.as_ref()).map(|a| a.name.as_str())).unwrap_or("Pim");
            let waiting = s.approvals_for(chat_id).count() > 0;
            let badge = agent_avatar(s, agent, name, 18.0, t);
            if waiting { row().gap(2.0).center_y().child(badge).child(dot(6.0, t.warning)) } else { badge }
        }
        TabKind::Page(page) => {
            let ic = page_icon(*page);
            let col_ink = if active { t.primary } else { t.muted_foreground };
            row().size(18.0, 18.0).center().child(icon_el(ic, 15.0, col_ink))
        }
    }
}

pub fn page_icon(page: PageKind) -> LucideIcon {
    match page {
        PageKind::Agents => LucideIcon::Bot,
        PageKind::Files => LucideIcon::Folder,
        PageKind::Coding => LucideIcon::Code2,
        PageKind::Outpost => LucideIcon::Monitor,
        PageKind::Approvals => LucideIcon::ShieldCheck,
        PageKind::Triggers => LucideIcon::Clock,
        PageKind::Memory => LucideIcon::BookOpen,
        PageKind::Notifications => LucideIcon::Bell,
        PageKind::Settings => LucideIcon::Settings,
    }
}
