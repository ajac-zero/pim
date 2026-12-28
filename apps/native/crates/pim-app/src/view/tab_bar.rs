#![allow(dead_code)]
//! The unified Liquid Glass header: a `48px` frosted strip with breathing room for the macOS traffic lights, horizontal
//! floating capsule tabs (active = elevated crisp glass with a close `×`, inactive = translucent pills, `+` for a New
//! Tab, drag to reorder) and, on the right, compact icon buttons: Search, the unread Bell, Canvas, Computers, Files,
//! Coding, Schedule, the account menu and Settings.

use rune::{Drag, El, Phase as DragPhase, col, el, row, text};

use crate::state::{Pim, Popover};
use crate::tabs::{PageKind, Tab, TabKind, compute_tab_layout_with_inset};
use crate::theme::Tokens;
use crate::widgets::*;

pub const TAB_BAR_HEIGHT: f32 = 48.0;
/// Height of a tab capsule inside the header.
const TAB_HEIGHT: f32 = 36.0;

pub fn tab_bar(s: &Pim, t: &Tokens, window_width: f32, leading_inset: f32) -> El {
    let layout = compute_tab_layout_with_inset(window_width, s.tabs.len(), leading_inset);

    let mut tabs_row = row().key("tab-bar-tabs").h_full().gap(1.0).items_end();
    for (idx, tab) in s.tabs.tabs.iter().enumerate() {
        let is_active = idx == s.tabs.active;
        tabs_row = tabs_row.child(tab_el(s, tab, idx, is_active, layout.tab_width, layout.icon_only, layout.show_close_on_inactive, t));
    }

    let new_tab = row()
        .key("tab-new")
        .size(30.0, TAB_HEIGHT)
        .center()
        .role("button")
        .label("New tab")
        .help(format!("New tab ({})", shortcut("T")))
        .focusable(true)
        .hover_fill(t.secondary)
        .child(icon_el(LucideIcon::Plus, 15.0, t.muted_foreground))
        .on_press(|s: &mut Pim| s.open_new_tab());

    let strip = row()
        .key("tab-bar")
        .w_full()
        .h(TAB_BAR_HEIGHT)
        .pr(12.0)
        .items_end()
        .fill(t.background.alpha(if t.dark { 0.72 } else { 0.76 }))
        .border_sides([0.0, 0.0, 1.0, 0.0], t.border)
        .window_drag()
        .child(el().key("tab-bar-leading-spacer").w(leading_inset).h_full().window_drag())
        .child(tabs_row)
        .child(row().h_full().items_end().ml(2.0).child(new_tab))
        .child(el().key("tab-bar-drag-spacer").grow(1.0).min_w(8.0).h_full().window_drag())
        .child(row().h_full().center_y().child(actions(s, t)));

    col().key("header").w_full().child(strip)
}

/// The right-hand icon cluster.
fn actions(s: &Pim, t: &Tokens) -> El {
    let page = s.active_page();
    let unread = s.unread_chats().len();
    let pending = s.pending_approvals().count() + s.unread_notifications();

    let search = toolbar_icon_button("hd-search", LucideIcon::Search, &format!("Search ({})", shortcut("K")), s.palette.is_some(), t, |s| {
        s.close_popover();
        s.open_palette();
    });

    let bell_active = s.popover == Some(Popover::Unread);
    let mut bell = toolbar_icon_button(
        "hd-bell",
        LucideIcon::Bell,
        &if unread == 0 { "Unread chats".to_string() } else { format!("Unread chats ({unread})") },
        bell_active,
        t,
        |s| s.toggle_popover(Popover::Unread),
    );
    if unread > 0 {
        bell = bell.child(
            row()
                .key("hd-bell-badge")
                .absolute(15.0, -3.0)
                .h(16.0)
                .min_w(16.0)
                .px(4.0)
                .radius(8.0)
                .center()
                .fill(t.primary)
                .border(1.5, t.background)
                .child(text(if unread > 9 { "9+".to_string() } else { unread.to_string() }).font(font(10.0, 700.0)).color(t.primary_foreground)),
        );
    }

    // The Canvas toggle works on a chat; on anything else it is shown dimmed and does nothing.
    let on_chat = s.active_chat_id().is_some();
    let canvas_open = s.canvas_open();
    let canvas = if on_chat {
        toolbar_icon_button("hd-canvas", LucideIcon::PanelRight, if canvas_open { "Close Canvas" } else { "Open Canvas" }, canvas_open, t, |s| {
            s.toggle_canvas()
        })
    } else {
        row().key("hd-canvas").size(30.0, 30.0).center().role("button").label("Canvas (open a chat first)").child(icon_el(
            LucideIcon::PanelRight,
            16.0,
            t.muted_foreground.alpha(0.4),
        ))
    };

    let (_, tone) = s.outpost.badge();
    let dot_color = match tone {
        crate::outpost::Tone::Good => t.success,
        crate::outpost::Tone::Warn => t.warning,
        crate::outpost::Tone::Bad => t.destructive,
        crate::outpost::Tone::Quiet => t.muted_foreground.alpha(0.55),
    };
    let computers = toolbar_icon_button("hd-computers", LucideIcon::Monitor, "Computers and connected apps", s.popover == Some(Popover::Outposts), t, |s| {
        s.toggle_popover(Popover::Outposts)
    })
    .child(el().absolute(19.0, 4.0).size(7.0, 7.0).radius(3.5).fill(dot_color).border(1.0, t.background));

    let files = toolbar_icon_button("hd-files", LucideIcon::Folder, "Files", page == Some(PageKind::Files), t, |s| s.open_page(PageKind::Files));
    let coding = toolbar_icon_button("hd-coding", LucideIcon::Code2, "Coding", page == Some(PageKind::Coding), t, |s| s.open_page(PageKind::Coding));
    let schedule = toolbar_icon_button("hd-schedule", LucideIcon::Clock, "Schedule", page == Some(PageKind::Triggers), t, |s| s.open_page(PageKind::Triggers));

    let menu_active = s.popover == Some(Popover::UserMenu);
    let mut menu = toolbar_icon_button("hd-menu", LucideIcon::MoreHorizontal, "Account and pages", menu_active, t, |s| s.toggle_popover(Popover::UserMenu));
    if pending > 0 {
        menu = menu.child(el().absolute(20.0, 3.0).size(8.0, 8.0).radius(4.0).fill(t.warning).border(1.0, t.background));
    }
    let settings =
        toolbar_icon_button("hd-settings", LucideIcon::Settings, &format!("Settings ({})", shortcut(",")), page == Some(PageKind::Settings), t, |s| {
            s.open_page(PageKind::Settings)
        });

    row()
        .key("header-actions")
        .gap(2.0)
        .center_y()
        .child(search)
        .child(bell)
        .child(canvas)
        .child(el().w(1.0).h(16.0).mx(5.0).fill(t.border))
        .child(computers)
        .child(files)
        .child(coding)
        .child(schedule)
        .child(el().w(1.0).h(16.0).mx(5.0).fill(t.border))
        .child(menu)
        .child(settings)
}

#[allow(clippy::too_many_arguments)]
fn tab_el(s: &Pim, tab: &Tab, idx: usize, active: bool, width: f32, icon_only: bool, show_close_inactive: bool, t: &Tokens) -> El {
    let id = tab.id;
    let title = tab_title(s, tab);

    let base = row().key(format!("tab-{id}")).w(width).h(TAB_HEIGHT).px(if icon_only { 6.0 } else { 10.0 }).gap(if icon_only { 4.0 } else { 8.0 }).center_y();
    let mut inner = if active {
        base.fill(t.surface).border_sides([1.0, 1.0, 0.0, 1.0], t.border)
    } else {
        base.fill(t.secondary.alpha(0.55)).border_sides([1.0, 1.0, 0.0, 1.0], t.border.alpha(0.5)).hover_fill(t.secondary)
    }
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
                .font(font(12.5, if active { 600.0 } else { 400.0 }))
                .color(if active { t.foreground } else { t.muted_foreground })
                .truncate()
                .shrink()
                .grow(1.0),
        );
    }

    if active || show_close_inactive {
        inner = inner.child(
            row()
                .key(format!("tab-close-{id}"))
                .size(18.0, 18.0)
                .radius(0.0)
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
        TabKind::NewTab => row().size(18.0, 18.0).center().child(crate::icons::pim_logo_el(8.0)),
        TabKind::NewChat { agent_id } => {
            let agent = agent_id.as_deref().and_then(|id| s.agents.iter().find(|a| a.id == id)).or_else(|| s.agents.iter().find(|a| a.default));
            let name = agent.map(|a| a.name.as_str()).unwrap_or("Pim");
            agent_avatar(s, agent, name, 18.0, t)
        }
        TabKind::Chat { chat_id } => {
            let agent = s.agent_of(chat_id);
            let name = agent.map(|a| a.name.as_str()).or_else(|| s.session(chat_id).and_then(|c| c.agent.as_ref()).map(|a| a.name.as_str())).unwrap_or("Pim");
            let badge = agent_avatar(s, agent, name, 18.0, t);
            let waiting = s.approvals_for(chat_id).count() > 0;
            let unread = !active && s.session(chat_id).is_some_and(|c| c.unread);
            match (waiting, unread) {
                (true, _) => row().gap(2.0).center_y().child(badge).child(dot(6.0, t.warning)),
                (false, true) => row().gap(2.0).center_y().child(badge).child(dot(6.0, t.primary)),
                _ => badge,
            }
        }
        TabKind::Page(page) => {
            let ink = if active { t.primary } else { t.muted_foreground };
            row().size(18.0, 18.0).center().child(icon_el(page_icon(*page), 15.0, ink))
        }
    }
}

pub fn page_icon(page: PageKind) -> LucideIcon {
    match page {
        PageKind::Agents => LucideIcon::Bot,
        PageKind::Mcp => LucideIcon::Plug,
        PageKind::Files => LucideIcon::Folder,
        PageKind::Apps => LucideIcon::LayoutGrid,
        PageKind::Coding => LucideIcon::Code2,
        PageKind::Outpost => LucideIcon::Monitor,
        PageKind::Approvals => LucideIcon::ShieldCheck,
        PageKind::Triggers => LucideIcon::Clock,
        PageKind::Memory => LucideIcon::BookOpen,
        PageKind::Notifications => LucideIcon::Bell,
        PageKind::Settings => LucideIcon::Settings,
    }
}
