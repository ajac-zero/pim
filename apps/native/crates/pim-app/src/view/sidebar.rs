//! Arc-inspired left sidebar: traffic-light bar with collapse & unread bell, ⌘K search pill,
//! single-row icon Favorites bar (Files, Coding, Apps, Schedule, Computers), Pinned chats (hidden when empty),
//! + New Chat, age-grouped chat list with per-chat pin buttons, and collapsed User/Account + Settings footer.

use pim_client::model::{CodingThread, Session};
use pim_client::vault::harness_name;
use rune::{Color, El, ScrollSpec, Transition, col, el, row, text, text_input};

use crate::state::{Pim, Popover};
use crate::tabs::{PageKind, TabKind};
use crate::theme::Tokens;
use crate::widgets::*;

pub const SIDEBAR_WIDTH: f32 = 248.0;
pub const TOP_BAR_HEIGHT: f32 = 44.0;

/// A row's height: the desktop's, or a finger's when the sidebar is the compact layout's drawer.
fn tall(touch: bool, desktop: f32) -> f32 {
    if touch { 48.0 } else { desktop }
}

/// A group of chats' heading: small capitals on the desktop, a quiet sentence-case one in the drawer.
fn section_label(label: &str, touch: bool, desktop_gap: f32, t: &Tokens) -> El {
    let (shown, size) = if touch { (label.to_string(), 12.5) } else { (label.to_uppercase(), 10.5) };
    let heading = row().px(8.0).pb(if touch { 4.0 } else { desktop_gap });
    heading.child(text(shown).font(font(size, 600.0)).color(t.muted_foreground))
}

/// The sidebar. With `drawer` it is that wide and drawn for a finger, as the compact layout slides it over the screen.
pub fn sidebar(s: &Pim, t: &Tokens, leading_inset: f32, drawer: Option<f32>) -> El {
    let touch = drawer.is_some();
    let top = top_bar(s, t, leading_inset, touch);
    let search = search_pill(s, t, touch);
    let favs = favorites_row(s, t, touch);
    let pinned = pinned_chats_section(s, t, touch);
    let new_chat = new_chat_row(t, touch);
    let agents = agents_row(s, t, touch);
    let filter = chat_filter(s, t, touch);
    let chats = if s.done_view.open { done_list(s, t, touch) } else { chat_list(s, t, touch) };
    let footer = sidebar_footer(s, t, touch);

    let mut sb = col()
        .key("sidebar")
        .w(drawer.unwrap_or(SIDEBAR_WIDTH))
        .h_full()
        .min_h(0.0)
        .fill(t.frame)
        .child(top)
        .child(col().w_full().px(10.0).gap(if touch { 10.0 } else { 8.0 }).pb(6.0).child(search).child(favs));

    if let Some(pinned_el) = pinned {
        sb = sb.child(pinned_el);
    }

    sb.child(col().w_full().px(10.0).py(4.0).child(hairline_h(t)))
        .child(col().w_full().px(10.0).py(2.0).child(new_chat).child(agents))
        .child(filter)
        .child(chats)
        .child(footer)
}

/// Top frame bar rendered above the inset card when the sidebar is collapsed so the UI clears
/// the macOS traffic lights and keeps the sidebar toggle, active chat header, and unread bell
/// unified in a single headbar.
pub fn collapsed_top_bar(s: &Pim, t: &Tokens, leading_inset: f32, viewport_w: f32) -> El {
    let expand = row()
        .key("sidebar-toggle")
        .size(28.0, 28.0)
        .radius(8.0)
        .continuous_corners()
        .center()
        .role("button")
        .label("Show sidebar")
        .help(format!("Show sidebar ({})", shortcut("\\")))
        .focusable(true)
        .hover_fill(t.frame_tile_hover)
        .child(icon_el(LucideIcon::PanelLeft, 15.5, t.muted_foreground))
        .on_press(|s: &mut Pim| s.toggle_sidebar());

    let bell = unread_bell(s, t);
    let in_chat = !s.canvas_open() && matches!(s.tabs.active_tab().kind, TabKind::Chat { .. });

    if s.canvas_open() {
        let bar = crate::view::canvas::canvas_header_bar(s, t, TOP_BAR_HEIGHT);
        row()
            .key("collapsed-top-bar")
            .w_full()
            .h(TOP_BAR_HEIGHT)
            .pr(12.0)
            .gap(6.0)
            .center_y()
            .fill(t.frame)
            .window_drag()
            .child(el().w(leading_inset + 8.0).h_full().window_drag())
            .child(row().key("topbar-pim-logo").h_full().px(2.0).center_y().window_drag().child(crate::icons::pim_logo_el(13.0)))
            .child(expand)
            .child(row().grow(1.0).min_w(0.0).h_full().center_y().child(bar))
            .child(bell)
    } else if in_chat {
        let (hdr_left, hdr_right) = crate::view::chat::chat_header_parts(s, t, (viewport_w - leading_inset - 48.0).max(320.0));
        row()
            .key("collapsed-top-bar")
            .w_full()
            .h(TOP_BAR_HEIGHT)
            .pr(12.0)
            .gap(8.0)
            .center_y()
            .fill(t.frame)
            .window_drag()
            .child(el().w(leading_inset + 8.0).h_full().window_drag())
            .child(row().key("topbar-pim-logo").h_full().px(2.0).center_y().window_drag().child(crate::icons::pim_logo_el(13.0)))
            .child(expand)
            .child(
                row()
                    .key("chat-header")
                    .grow(1.0)
                    .min_w(0.0)
                    .h_full()
                    .gap(8.0)
                    .center_y()
                    .window_drag()
                    .child(hdr_left)
                    .child(hdr_right),
            )
            .child(bell)
    } else {
        row()
            .key("collapsed-top-bar")
            .w_full()
            .h(TOP_BAR_HEIGHT)
            .pr(10.0)
            .center_y()
            .fill(t.frame)
            .window_drag()
            .child(el().w(leading_inset + 8.0).h_full().window_drag())
            .child(row().key("topbar-pim-logo").h_full().px(4.0).center_y().window_drag().child(crate::icons::pim_logo_el(13.0)))
            .child(expand)
            .child(el().grow(1.0).h_full().window_drag())
            .child(bell)
    }
}

fn unread_bell(s: &Pim, t: &Tokens) -> El {
    let unread = s.unread_chats().len();
    let bell_active = s.popover == Some(Popover::Unread);
    let side = if t.phone { 44.0 } else { 28.0 };
    let mut bell = row()
        .key("hd-bell")
        .size(side, side)
        .radius(if t.phone { 22.0 } else { 8.0 })
        .continuous_corners()
        .center()
        .role("button")
        .label(if unread == 0 { "Unread chats".to_string() } else { format!("Unread chats ({unread})") })
        .help(if unread == 0 { "Unread chats".to_string() } else { format!("Unread chats ({unread})") })
        .checked(bell_active)
        .focusable(true)
        .fill(if bell_active { t.frame_active } else { Color::TRANSPARENT })
        .hover_fill(t.frame_tile_hover)
        .child(icon_el(LucideIcon::Bell, if t.phone { 21.0 } else { 15.5 }, if bell_active || t.phone { t.foreground } else { t.muted_foreground }))
        .on_press(|s: &mut Pim| s.toggle_popover(Popover::Unread));

    if unread > 0 {
        bell = bell.child(
            row()
                .key("hd-bell-badge")
                .absolute(if t.phone { 23.0 } else { 14.0 }, if t.phone { 5.0 } else { -2.0 })
                .h(15.0)
                .min_w(15.0)
                .px(3.5)
                .radius(7.5)
                .center()
                .fill(t.foreground)
                .border(1.5, t.frame)
                .child(text(if unread > 9 { "9+".to_string() } else { unread.to_string() }).font(font(9.5, 700.0)).color(t.background)),
        );
    }
    bell
}

fn top_bar(s: &Pim, t: &Tokens, leading_inset: f32, touch: bool) -> El {
    if touch {
        return row()
            .key("sidebar-top")
            .w_full()
            .h(56.0)
            .pl(leading_inset + 18.0)
            .pr(8.0)
            .gap(10.0)
            .center_y()
            .child(row().key("sidebar-pim-logo").center_y().child(crate::icons::pim_logo_el(16.0)))
            .child(text("Pim".to_string()).font(font(19.0, 700.0)).color(t.foreground))
            .child(el().grow(1.0))
            .child(unread_bell(s, t));
    }
    let label = "Hide sidebar";
    let collapse = row()
        .key("sidebar-toggle")
        .size(28.0, 28.0)
        .radius(8.0)
        .continuous_corners()
        .center()
        .role("button")
        .label(label)
        .help(format!("{label} ({})", shortcut("\\")))
        .focusable(true)
        .hover_fill(t.frame_tile_hover)
        .child(icon_el(LucideIcon::PanelLeft, 15.5, t.muted_foreground))
        .on_press(|s: &mut Pim| s.toggle_sidebar());

    let bell = unread_bell(s, t);

    row()
        .key("sidebar-top")
        .w_full()
        .h(TOP_BAR_HEIGHT)
        .pr(10.0)
        .center_y()
        .window_drag()
        .child(el().w(leading_inset + 8.0).h_full().window_drag())
        .child(row().key("sidebar-pim-logo").h_full().center_y().window_drag().child(crate::icons::pim_logo_el(13.0)))
        .child(el().grow(1.0).h_full().window_drag())
        .child(row().gap(4.0).center_y().child(collapse).child(bell))
}

fn search_pill(s: &Pim, t: &Tokens, touch: bool) -> El {
    let open = s.palette.is_some();
    row()
        .key("hd-search")
        .w_full()
        .h(if touch { 44.0 } else { 34.0 })
        .px(if touch { 16.0 } else { 10.0 })
        .gap(if touch { 10.0 } else { 8.0 })
        .radius(if touch { 22.0 } else { 10.0 })
        .continuous_corners()
        .center_y()
        .role("button")
        .label(format!("Search ({})", shortcut("K")))
        .help(format!("Search or jump ({})", shortcut("K")))
        .focusable(true)
        .fill(if open { t.frame_active } else { t.frame_tile })
        .border(1.0, if touch { Color::TRANSPARENT } else { t.border })
        .hover_fill(t.frame_tile_hover)
        .child(icon_el(LucideIcon::Search, if touch { 17.0 } else { 14.0 }, t.muted_foreground))
        .child(text("Search or jump…".to_string()).font(font(if touch { 15.0 } else { 12.5 }, 400.0)).color(t.muted_foreground).truncate().grow(1.0))
        .children((!s.mobile).then(|| text(shortcut("K")).font(font(11.0, 500.0)).color(t.muted_foreground.alpha(0.8))))
        .on_press(|s: &mut Pim| {
            s.close_popover();
            s.open_palette();
        })
}

fn favorites_row(s: &Pim, t: &Tokens, touch: bool) -> El {
    let page = s.active_page();
    let (_, tone) = s.outpost.badge();
    let outpost_dot = match tone {
        crate::outpost::Tone::Good => Some(t.success),
        crate::outpost::Tone::Warn => Some(t.warning),
        crate::outpost::Tone::Bad => Some(t.destructive),
        crate::outpost::Tone::Quiet => None,
    };

    let tile_h = if touch { 60.0 } else { 34.0 };
    // The drawer calls these two by what their pages are called.
    let (schedule, computers) = if touch { ("Triggers", "Outposts") } else { ("Schedule", "Computers") };
    row()
        .key("sidebar-favorites")
        .w_full()
        .gap(if touch { 2.0 } else { 6.0 })
        .child(fav_tile("hd-files", LucideIcon::Folder, "Files", page == Some(PageKind::Files), None, t, |s| s.open_page(PageKind::Files)).h(tile_h))
        .child(fav_tile("hd-coding", LucideIcon::Code2, "Coding", page == Some(PageKind::Coding), coding_dot(s, t), t, |s| {
            s.open_page(PageKind::Coding)
        }).h(tile_h))
        .child(fav_tile("hd-apps", LucideIcon::LayoutGrid, "Apps", page == Some(PageKind::Apps), None, t, |s| s.open_page(PageKind::Apps)).h(tile_h))
        .child(fav_tile("hd-schedule", LucideIcon::Clock, schedule, page == Some(PageKind::Triggers), None, t, |s| s.open_page(PageKind::Triggers)).h(tile_h))
        .child(fav_tile(
            "hd-computers",
            LucideIcon::Monitor,
            computers,
            s.popover == Some(Popover::Outposts) || page == Some(PageKind::Outpost),
            outpost_dot,
            t,
            |s| s.toggle_popover(Popover::Outposts),
        ).h(tile_h))
}

/// Lit while a coding thread works, or has output nobody has seen.
fn coding_dot(s: &Pim, t: &Tokens) -> Option<Color> {
    let threads = s.coding.data.as_deref().unwrap_or_default();
    if threads.iter().any(CodingThread::is_working) {
        Some(t.success)
    } else {
        threads.iter().any(|c| c.state != "archived" && c.has_unread()).then_some(t.link)
    }
}

/// The coding threads started from a chat, oldest first.
fn subthreads<'a>(s: &'a Pim, chat: &str) -> Vec<&'a CodingThread> {
    let mut threads: Vec<&CodingThread> =
        s.coding.data.iter().flatten().filter(|c| c.state != "archived" && c.chat.as_deref() == Some(chat)).collect();
    threads.sort_by_key(|c| c.created_at);
    threads
}

/// A coding thread under the chat it was started from: a corner mark, its status, its task and its harness.
fn subthread_row(s: &Pim, c: &CodingThread, touch: bool, t: &Tokens) -> El {
    let id = c.id.clone();
    let title = c.title();
    let active = s.active_page() == Some(PageKind::Coding) && s.coding_ui.selected.as_deref() == Some(c.id.as_str());
    let harness = harness_name(c.harness.as_deref().unwrap_or("pi")).to_string();
    let status = match c.state.as_str() {
        "waiting_input" => Some(t.warning),
        "failed" => Some(t.destructive),
        _ if c.is_working() => Some(t.success),
        _ => c.has_unread().then_some(t.link),
    };
    let mut r = row()
        .key(format!("sb-coding-{}", c.id))
        .w_full()
        .h(tall(touch, 28.0))
        .pl(18.0)
        .pr(8.0)
        .gap(6.0)
        .radius(8.0)
        .continuous_corners()
        .center_y()
        .role("button")
        .label(format!("{title}, {harness}"))
        .help(format!("{harness}: {title}"))
        .checked(active)
        .focusable(true)
        .fill(if active { t.frame_active } else { Color::TRANSPARENT })
        .hover_fill(if active { t.frame_active } else { t.frame_tile_hover })
        .child(icon_el(LucideIcon::CornerDownRight, 12.0, t.muted_foreground.alpha(0.7)))
        .child(text(title).font(font(if touch { 14.0 } else { 12.0 }, 400.0)).color(t.foreground.alpha(0.8)).truncate().shrink().grow(1.0))
        .child(text(harness).font(font(10.0, 500.0)).color(t.muted_foreground));
    if let Some(color) = status {
        r = r.child(dot(6.0, color).key(format!("sb-coding-dot-{}", c.id)));
    }
    r.on_press(move |s: &mut Pim| s.open_coding_thread(&id))
}

fn fav_tile(
    key: &str,
    icon: LucideIcon,
    label: &str,
    active: bool,
    status_dot: Option<Color>,
    t: &Tokens,
    on_press: impl Fn(&mut Pim) + 'static,
) -> El {
    let ink = if active { t.foreground } else { t.muted_foreground };
    let mut tile = if t.phone {
        col()
            .items_center()
            .justify_center()
            .gap(6.0)
            .radius(14.0)
            .fill(if active { t.frame_active } else { Color::TRANSPARENT })
            .press_fill(t.frame_tile)
            .child(icon_el(icon, 21.0, if active { t.primary } else { t.foreground }))
            .child(text(label.to_string()).font(font(11.5, 500.0)).color(ink))
    } else {
        row()
            .h(34.0)
            .radius(10.0)
            .center()
            .fill(if active { t.frame_active } else { t.frame_tile })
            .border(1.0, if active { t.primary.alpha(0.35) } else { t.border })
            .hover_fill(t.frame_tile_hover)
            .child(icon_el(icon, 15.5, ink))
    };
    tile = tile
        .key(key.to_string())
        .w(0.0)
        .grow(1.0)
        .continuous_corners()
        .role("button")
        .label(label.to_string())
        .help(label.to_string())
        .checked(active)
        .focusable(true);

    if let Some(c) = status_dot {
        let (x, y) = if t.phone { (35.0, 9.0) } else { (29.0, 5.0) };
        tile = tile.child(el().absolute(x, y).size(6.0, 6.0).radius(3.0).fill(c));
    }

    tile.on_press(on_press)
}

fn pinned_chats_section(s: &Pim, t: &Tokens, touch: bool) -> Option<El> {
    if s.prefs.pinned_chats.is_empty() {
        return None;
    }
    let active_chat = s.active_chat_id();
    let pinned: Vec<&Session> = s
        .prefs
        .pinned_chats
        .iter()
        .filter_map(|id| s.sidebar.sessions.iter().find(|c| c.id == *id))
        .filter(|c| !c.done || (!s.done_view.open && active_chat == Some(c.id.as_str())))
        .collect();

    if pinned.is_empty() {
        return None;
    }

    let mut section = col()
        .key("sidebar-pinned")
        .w_full()
        .px(10.0)
        .pt(4.0)
        .pb(4.0)
        .gap(2.0)
        .child(section_label("Pinned", touch, 3.0, t));

    for sess in pinned {
        let is_active = active_chat == Some(sess.id.as_str());
        section = section.child(chat_row(s, sess, is_active, true, touch, t));
        for thread in subthreads(s, &sess.id) {
            section = section.child(subthread_row(s, thread, touch, t));
        }
    }
    Some(section)
}

fn new_chat_row(t: &Tokens, touch: bool) -> El {
    row()
        .key("new-chat")
        .w_full()
        .h(tall(touch, 32.0))
        .px(8.0)
        .gap(8.0)
        .radius(8.0)
        .continuous_corners()
        .center_y()
        .role("button")
        .label("New Chat")
        .help(if touch { "New Chat".to_string() } else { format!("New Chat ({})", shortcut("N")) })
        .focusable(true)
        .hover_fill(t.frame_tile_hover)
        .child(if touch {
            row().w(24.0).center().child(icon_el(LucideIcon::SquarePen, 19.0, t.foreground))
        } else {
            icon_el(LucideIcon::Plus, 14.5, t.muted_foreground)
        })
        .child(text("New Chat".to_string()).font(font(if touch { 15.5 } else { 13.0 }, 500.0)).color(t.foreground))
        .on_press(|s: &mut Pim| s.new_chat(None))
}

fn agents_row(s: &Pim, t: &Tokens, touch: bool) -> El {
    let active = s.active_page() == Some(PageKind::Agents);
    row()
        .key("sidebar-agents")
        .w_full()
        .h(tall(touch, 32.0))
        .px(8.0)
        .gap(8.0)
        .radius(8.0)
        .continuous_corners()
        .center_y()
        .role("button")
        .label("Agents")
        .checked(active)
        .focusable(true)
        .fill(if active { t.frame_active } else { Color::TRANSPARENT })
        .hover_fill(if active { t.frame_active } else { t.frame_tile_hover })
        .child(if touch {
            row().w(24.0).center().child(icon_el(LucideIcon::Bot, 19.0, t.foreground))
        } else {
            icon_el(LucideIcon::Bot, 14.5, t.muted_foreground)
        })
        .child(text("Agents".to_string()).font(font(if touch { 15.5 } else { 13.0 }, 500.0)).color(t.foreground))
        .on_press(|s: &mut Pim| s.open_page(PageKind::Agents))
}

fn chat_list(s: &Pim, t: &Tokens, touch: bool) -> El {
    let active_chat = s.active_chat_id().map(str::to_string);
    let mut sessions: Vec<&Session> = s
        .sidebar
        .sessions
        .iter()
        .filter(|c| !s.is_chat_pinned(&c.id))
        .filter(|c| !c.done || active_chat.as_deref() == Some(c.id.as_str()))
        .collect();
    sessions.sort_by_key(|c| std::cmp::Reverse(c.updated_at));
    let total_sessions = sessions.len();
    let limit = s.sidebar_limit.max(12);
    let remaining_sessions = total_sessions.saturating_sub(limit);
    sessions.truncate(limit);

    let mut list = dated_chats(s, sessions, t, touch);
    if remaining_sessions > 0 {
        list = list.child(
            list_button("sidebar-show-more", "Show more chats", format!("Show more ({remaining_sessions})"), touch, t)
                .on_press(|s: &mut Pim| s.sidebar_limit = s.sidebar_limit.saturating_add(36)),
        );
    }
    scrolled("sidebar-chats", list)
}

/// Which chats the list below shows: the active ones, or the Done ones.
fn chat_filter(s: &Pim, t: &Tokens, touch: bool) -> El {
    let done = s.done_view.open;
    let pill = |key: &str, label: String, on: bool| {
        row()
            .key(key.to_string())
            .h(if touch { 40.0 } else { 26.0 })
            .px(if touch { 18.0 } else { 10.0 })
            .radius(if touch { 20.0 } else { 13.0 })
            .center()
            .role("button")
            .label(label.clone())
            .checked(on)
            .focusable(true)
            .fill(if on { t.frame_active } else { Color::TRANSPARENT })
            .hover_fill(if on { t.frame_active } else { t.frame_tile_hover })
            .child(text(label).font(font(if touch { 14.0 } else { 11.5 }, 600.0)).color(if on { t.foreground } else { t.muted_foreground }))
    };
    // The count is of the Done chats found so far, marked when Pim may hold more.
    let label =
        if done && s.done_view.read { format!("Done {}{}", s.done_chats().len(), if s.done_view.has_more() { "+" } else { "" }) } else { "Done".to_string() };
    row()
        .key("chat-filter")
        .w_full()
        .px(10.0)
        .pt(4.0)
        .gap(4.0)
        .child(pill("chats-filter-active", "Chats".to_string(), !done).on_press(|s: &mut Pim| s.set_done_view(false)))
        .child(pill("chats-filter-done", label, done).on_press(|s: &mut Pim| s.set_done_view(true)))
}

/// The Done view: a search over every Done chat, the ones found, and whether there are more, or why they can't be read.
fn done_list(s: &Pim, t: &Tokens, touch: bool) -> El {
    let view = &s.done_view;
    let search = row()
        .w_full()
        .h(if touch { 44.0 } else { 30.0 })
        .px(if touch { 16.0 } else { 10.0 })
        .gap(8.0)
        .radius(if touch { 22.0 } else { 8.0 })
        .continuous_corners()
        .center_y()
        .fill(t.frame_tile)
        .child(icon_el(LucideIcon::Search, if touch { 17.0 } else { 13.0 }, t.muted_foreground))
        .child(
            text_input(&view.search, font(if touch { 15.0 } else { 12.5 }, 400.0))
                .key("done-search")
                .label("Search done chats")
                .placeholder("Search done chats", t.muted_foreground)
                .color(t.foreground)
                .grow(1.0)
                .on_edit(|s: &mut Pim| &mut s.done_view.search),
        );

    let mut chats = s.done_chats();
    let found = chats.len();
    chats.truncate(view.limit);
    let mut list = dated_chats(s, chats, t, touch);
    let note = |key: &str, words: String| {
        row().key(key.to_string()).w_full().px(8.0).py(6.0).center().child(text(words).font(font(12.0, 400.0)).color(t.muted_foreground).wrap())
    };
    if let Some(error) = &view.error {
        list = list
            .child(note("done-error", error.clone()))
            .child(list_button("done-retry", "Retry", "Retry".to_string(), touch, t).on_press(|s: &mut Pim| s.load_done()));
    } else if view.loading || !view.read || (found == 0 && view.pending()) {
        list = list.child(note("done-loading", "Loading…".to_string()));
    } else if found > view.limit || view.has_more() {
        list = list.child(list_button("done-show-more", "Show more done chats", "Show more".to_string(), touch, t).on_press(|s: &mut Pim| s.show_more_done()));
    } else if found == 0 {
        let words = if view.search.text.trim().is_empty() { "No done chats yet" } else { "No done chats match" };
        list = list.child(note("done-empty", words.to_string()));
    }

    let search = col().w_full().px(10.0).pt(6.0).child(search);
    col().key("sidebar-done").transition(Transition::none()).w_full().grow(1.0).min_h(0.0).child(search).child(scrolled("sidebar-done-chats", list))
}

/// A quiet full-width button at the foot of a chat list.
fn list_button(key: &str, label: &str, words: String, touch: bool, t: &Tokens) -> El {
    row()
        .key(key.to_string())
        .w_full()
        .h(tall(touch, 30.0))
        .px(8.0)
        .radius(8.0)
        .center()
        .role("button")
        .label(label.to_string())
        .focusable(true)
        .hover_fill(t.frame_tile_hover)
        .child(text(words).font(font(11.5, 500.0)).color(t.muted_foreground))
}

/// A chat list's scrolling column. Switching between lists swaps them at once: a fade would draw one over the other.
fn scrolled(key: &str, list: El) -> El {
    col().key(key.to_string()).transition(Transition::none()).w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(list)
}

/// Chats in the order given, under how long ago each was last active.
fn dated_chats(s: &Pim, sessions: Vec<&Session>, t: &Tokens, touch: bool) -> El {
    let active_chat = s.active_chat_id();
    let now = s.now();
    let mut today = Vec::new();
    let mut yesterday = Vec::new();
    let mut week = Vec::new();
    let mut older = Vec::new();

    const DAY_MS: i64 = 86_400_000;
    for sess in sessions {
        let age = (now - sess.updated_at).max(0);
        if age < DAY_MS {
            today.push(sess);
        } else if age < 2 * DAY_MS {
            yesterday.push(sess);
        } else if age < 7 * DAY_MS {
            week.push(sess);
        } else {
            older.push(sess);
        }
    }

    let mut list = col().w_full().px(10.0).py(6.0).gap(10.0);
    for (label, group) in [("Today", today), ("Yesterday", yesterday), ("This week", week), ("Older", older)] {
        if group.is_empty() {
            continue;
        }
        let mut sec = col().key(format!("chats-{label}")).w_full().gap(2.0).child(section_label(label, touch, 2.0, t));
        for sess in group {
            let is_active = active_chat == Some(sess.id.as_str());
            sec = sec.child(chat_row(s, sess, is_active, false, touch, t));
            for thread in subthreads(s, &sess.id) {
                sec = sec.child(subthread_row(s, thread, touch, t));
            }
        }
        list = list.child(sec);
    }
    list
}

fn chat_row(s: &Pim, sess: &Session, active: bool, _pinned: bool, touch: bool, t: &Tokens) -> El {
    let id = sess.id.clone();
    let title = sess.display_title().to_string();
    let waiting = s.approvals_for(&sess.id).count() > 0;
    let running = sess.busy;
    let unread = !active && sess.unread;
    let agent = sess.agent.as_ref().and_then(|r| s.agents.iter().find(|a| a.id == r.id));
    let agent_name = agent
        .map(|a| a.name.as_str())
        .or_else(|| sess.agent.as_ref().map(|r| r.name.as_str()))
        .unwrap_or("Pim");

    let indicator = if waiting {
        Some(t.warning)
    } else if running {
        Some(t.primary)
    } else if unread {
        Some(t.primary.alpha(0.75))
    } else {
        None
    };

    let mut r = row()
        .key(format!("sb-chat-{}", sess.id))
        .w_full()
        .h(tall(touch, 32.0))
        .pl(8.0)
        .pr(if touch { 12.0 } else { 8.0 })
        .gap(if touch { 10.0 } else { 8.0 })
        .radius(if touch { 12.0 } else { 8.0 })
        .continuous_corners()
        .center_y()
        .role("button")
        .label(title.clone())
        .help(title.clone())
        .checked(active)
        .focusable(true)
        .fill(if active { t.frame_active } else { Color::TRANSPARENT })
        .hover_fill(if active { t.frame_active } else { t.frame_tile_hover })
        .child(agent_avatar(s, agent, agent_name, if touch { 24.0 } else { 18.0 }, t))
        .child(
            text(title)
                .font(font(if touch { 15.5 } else { 13.0 }, if active { 600.0 } else { 400.0 }))
                .color(if active { t.foreground } else { t.foreground.alpha(0.86) })
                .truncate()
                .shrink()
                .grow(1.0),
        );

    if let Some(c) = indicator {
        r = r.child(dot(if touch { 8.0 } else { 6.0 }, c));
    }

    r.on_press(move |s: &mut Pim| s.open_chat(&id))
}

fn sidebar_footer(s: &Pim, t: &Tokens, touch: bool) -> El {
    let pending = s.pending_approvals().count() + s.unread_notifications();
    let menu_active = s.popover == Some(Popover::UserMenu);
    let page = s.active_page();

    let username = s
        .account
        .as_ref()
        .and_then(|a| a.username.as_deref())
        .filter(|u| !u.trim().is_empty())
        .unwrap_or("Anibal")
        .to_string();

    let mut user_btn = row()
        .key("hd-menu")
        .grow(1.0)
        .min_w(0.0)
        .h(tall(touch, 36.0))
        .px(8.0)
        .gap(if touch { 12.0 } else { 9.0 })
        .radius(if touch { 12.0 } else { 8.0 })
        .continuous_corners()
        .center_y()
        .role("button")
        .label("Account and pages")
        .help("Personal space, approvals, memory and agents")
        .checked(menu_active)
        .focusable(true)
        .fill(if menu_active { t.frame_active } else { Color::TRANSPARENT })
        .hover_fill(t.frame_tile_hover)
        .child(user_avatar(&account_initial(s), if touch { 32.0 } else { 24.0 }, t))
        .child(text(username).font(font(if touch { 15.5 } else { 13.0 }, 500.0)).color(t.foreground).truncate().shrink().grow(1.0));
    if pending > 0 {
        user_btn = user_btn.child(dot(6.5, t.warning));
    }
    user_btn = user_btn
        .child(icon_el(LucideIcon::MoreHorizontal, if touch { 20.0 } else { 15.0 }, t.muted_foreground))
        .on_press(|s: &mut Pim| s.toggle_popover(Popover::UserMenu));

    let settings_active = page == Some(PageKind::Settings);
    let settings_side = tall(touch, 28.0);
    let settings_btn = row()
        .key("hd-settings")
        .size(settings_side, settings_side)
        .radius(8.0)
        .continuous_corners()
        .center()
        .role("button")
        .label(format!("Settings ({})", shortcut(",")))
        .help(format!("Settings ({})", shortcut(",")))
        .checked(settings_active)
        .focusable(true)
        .fill(if settings_active { t.frame_active } else { Color::TRANSPARENT })
        .hover_fill(t.frame_tile_hover)
        .child(icon_el(LucideIcon::Settings, if touch { 21.0 } else { 15.5 }, if settings_active || touch { t.foreground } else { t.muted_foreground }))
        .on_press(|s: &mut Pim| s.open_page(PageKind::Settings));

    col()
        .key("sidebar-footer")
        .w_full()
        .px(10.0)
        .pb(if touch { 8.0 } else { 10.0 })
        .pt(4.0)
        .gap(if touch { 8.0 } else { 6.0 })
        .child(hairline_h(t))
        .child(row().w_full().gap(4.0).center_y().child(user_btn).child(settings_btn))
}
