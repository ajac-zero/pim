//! The sidebar: a top bar (title, connection, New chat, search), the five sections, the agents to start a chat with, and the
//! chats, with the Done ones folded away. One column, no icon rail; the selected row has a muted fill with a 12-point radius.

use rune::{El, Icon, ScrollSpec, col, el, row, spacer, text, text_input};
use rune_kit::Spinner;

use pim_client::live::LiveStatus;
use pim_client::model::Session;

use crate::state::{Nav, Pim, Target};
use crate::theme::Tokens;
use crate::widgets::*;

pub const WIDTH: f32 = 288.0;

pub fn sidebar(s: &Pim, t: &Tokens) -> El {
    col()
        .key("sidebar")
        .w(WIDTH)
        .h_full()
        .min_h(0.0)
        .fill(t.sidebar)
        .child(top(s, t))
        .child(nav(s, t))
        .child(col().w_full().px(8.0).pt(2.0).gap(2.0).child(approvals_row(s, t)).child(crate::view::outpost::badge_row(s, t, s.nav == Nav::Outpost)))
        .child(el().h(8.0))
        .child(lists(s, t))
        .child(footer(s, t))
}

fn top(s: &Pim, t: &Tokens) -> El {
    let (label, color) = match (s.status, s.socket_up) {
        (LiveStatus::Live, _) => ("Live", t.success),
        (LiveStatus::Syncing, true) => ("Syncing", t.link),
        (LiveStatus::Syncing, false) => ("Syncing", t.muted_foreground),
        (LiveStatus::Offline, _) => ("Offline", t.destructive),
    };
    let status = row()
        .key("status")
        .h(22.0)
        .px(8.0)
        .radius(11.0)
        .gap(6.0)
        .center_y()
        .help(match s.status {
            LiveStatus::Live => "Connected: chats update as they happen",
            LiveStatus::Syncing => "Catching up with Pim",
            LiveStatus::Offline => "Not connected to Pim",
        })
        .child(dot(6.0, color))
        .child(text(label.to_string()).font(font(12.0, 400.0)).color(t.muted_foreground));
    let search = row().w_full().h(34.0).px(10.0).radius(12.0).gap(8.0).center_y().fill(t.muted).child(icon_el(&SEARCH, 14.0, t.muted_foreground)).child(
        text_input(&s.search, font(BODY, 400.0))
            .key("search")
            .label("Search chats")
            .placeholder("Search", t.muted_foreground)
            .color(t.foreground)
            .grow(1.0)
            .on_edit(|s: &mut Pim| &mut s.search)
            .on_submit(|_: &mut Pim, _| {}),
    );
    col()
        .w_full()
        .px(14.0)
        .pt(14.0)
        .pb(10.0)
        .gap(12.0)
        .child(
            row()
                .w_full()
                .h(28.0)
                .center_y()
                .gap(8.0)
                .child(text("Pim".to_string()).font(font(BODY, 500.0)).color(t.foreground))
                .child(status)
                .child(spacer())
                .child(icon_button("hide-sidebar", &SIDEBAR, "Hide sidebar", t, |s| s.toggle_sidebar())),
        )
        .child(
            row()
                .key("new-chat")
                .w_full()
                .h(36.0)
                .px(12.0)
                .radius(12.0)
                .gap(8.0)
                .center_y()
                .role("button")
                .label("New chat")
                .focusable(true)
                .fill(t.sidebar_accent)
                .hover_brightness(if t.dark { 1.15 } else { 0.96 })
                .child(icon_el(&PLUS, 14.0, t.foreground))
                .child(text("New chat".to_string()).font(font(BODY, 400.0)).color(t.foreground))
                .child(spacer())
                .child(text(shortcut("N")).font(font(12.0, 400.0)).color(t.muted_foreground))
                .on_press(|s: &mut Pim| s.new_chat(None)),
        )
        .child(search)
}

/// ⌘ on a Mac, Ctrl elsewhere.
pub fn shortcut(key: &str) -> String {
    if cfg!(target_os = "macos") { format!("⌘{key}") } else { format!("Ctrl+{key}") }
}

fn nav(s: &Pim, t: &Tokens) -> El {
    let icon_of = |n: Nav| -> &'static Icon {
        match n {
            Nav::Chats => &CHAT,
            Nav::Agents => &PERSON,
            Nav::Triggers => &CLOCK,
            Nav::Memory => &BOOK,
            Nav::Notifications => &BELL,
            Nav::Outpost => &OUTPOST,
            Nav::Coding => &CODE,
            Nav::Files => &FOLDER,
            Nav::Settings => &SLIDERS,
        }
    };
    // Settings is the gear in the footer: the rows here are what a person moves between all day.
    let rows = Nav::ALL.iter().filter(|n| **n != Nav::Settings).map(|&n| {
        let selected = s.nav == n;
        let count = if n == Nav::Notifications { s.unread_notifications() } else { 0 };
        row()
            .key(format!("nav-{}", n.label()))
            .w_full()
            .h(30.0)
            .px(10.0)
            .radius(12.0)
            .gap(10.0)
            .center_y()
            .role("tab")
            .label(n.label().to_string())
            .checked(selected)
            .focusable(true)
            .fill(if selected { t.sidebar_accent } else { rune::Color::TRANSPARENT })
            .hover_fill(t.sidebar_accent)
            .child(icon_el(icon_of(n), 16.0, if selected { t.foreground } else { t.muted_foreground }))
            .child(text(n.label().to_string()).font(font(BODY, 400.0)).color(if selected { t.foreground } else { t.muted_foreground }))
            .child(spacer())
            .child(if count > 0 { count_badge("notifications-badge", count, t) } else { el().size(0.0, 0.0) })
            .on_press(move |s: &mut Pim| s.open_nav(n))
    });
    col().w_full().px(8.0).gap(2.0).children(rows)
}

/// A small count in a pill: how many notifications are unread, how many approvals wait.
fn count_badge(key: &str, count: usize, t: &Tokens) -> El {
    row()
        .key(key.to_string())
        .h(18.0)
        .px(6.0)
        .radius(9.0)
        .center()
        .fill(t.primary)
        .child(text(if count > 99 { "99+".to_string() } else { count.to_string() }).font(font(11.0, 600.0)).color(t.primary_foreground))
}

/// The chats that wait for a decision, as one row that opens the first of them.
fn approvals_row(s: &Pim, t: &Tokens) -> El {
    let pending: Vec<&pim_client::model::Approval> = s.pending_approvals().collect();
    if pending.is_empty() {
        return el().size(0.0, 0.0);
    }
    let first = pending.iter().find_map(|a| a.session.clone());
    let amber = t.agent(Some("amber"));
    let row_el = row()
        .key("approvals-row")
        .w_full()
        .h(30.0)
        .px(10.0)
        .radius(12.0)
        .gap(10.0)
        .center_y()
        .role("button")
        .label(format!("{} approval{} waiting", pending.len(), if pending.len() == 1 { "" } else { "s" }))
        .focusable(true)
        .fill(amber.alpha(0.14))
        .hover_fill(amber.alpha(0.24))
        .child(dot(8.0, amber))
        .child(text("Needs your approval".to_string()).font(font(BODY, 400.0)).color(t.foreground))
        .child(spacer())
        .child(count_badge("approvals-badge", pending.len(), t));
    match first {
        Some(chat) => row_el.on_press(move |s: &mut Pim| s.open_chat(&chat)),
        None => row_el,
    }
}

fn section_label(label: &str, t: &Tokens) -> El {
    row().w_full().h(26.0).px(10.0).center_y().child(text(label.to_string()).font(font(META, 400.0)).color(t.muted_foreground))
}

fn lists(s: &Pim, t: &Tokens) -> El {
    let query = s.search.text.trim().to_lowercase();
    let tag_filter = s.tag_filter.clone();
    let matches = |c: &&Session| {
        let by_tag = tag_filter.as_ref().is_none_or(|tag| c.tags.contains(tag));
        by_tag
            && (query.is_empty()
                || c.display_title().to_lowercase().contains(&query)
                || c.agent.as_ref().is_some_and(|a| a.name.to_lowercase().contains(&query))
                || c.tags.iter().any(|tag| tag.to_lowercase().contains(&query)))
    };
    let active: Vec<&Session> = s.sidebar.active().filter(matches).collect();
    let done: Vec<&Session> = s.sidebar.done().filter(matches).collect();

    let mut list = col().w_full().px(8.0).gap(2.0);
    if query.is_empty() && !s.agents.is_empty() {
        // The agents to start a chat with fold away: the chats below are what is looked at most.
        list = list.child(
            row()
                .key("agents-section")
                .w_full()
                .h(26.0)
                .px(10.0)
                .gap(4.0)
                .center_y()
                .role("button")
                .label(format!("Agents, {}", s.agents.len()))
                .expanded(s.agents_open)
                .focusable(true)
                .child(icon_el(if s.agents_open { &CHEVRON_DOWN } else { &CHEVRON_RIGHT }, 12.0, t.muted_foreground))
                .child(text(format!("Agents · {}", s.agents.len())).font(font(META, 400.0)).color(t.muted_foreground))
                .on_press(|s: &mut Pim| s.agents_open = !s.agents_open),
        );
    }
    if query.is_empty() && s.agents_open {
        for agent in &s.agents {
            let id = agent.id.clone();
            list = list.child(
                row()
                    .key(format!("agent-{}", agent.id))
                    .w_full()
                    .h(34.0)
                    .px(10.0)
                    .radius(12.0)
                    .gap(10.0)
                    .center_y()
                    .role("button")
                    .label(format!("New chat with {}", agent.name))
                    .focusable(true)
                    .hover_fill(t.sidebar_accent)
                    .child(agent_tile(&agent.name, t.agent(agent.color.as_deref()), 22.0, t))
                    .child(text(agent.name.clone()).font(font(BODY, 400.0)).color(t.foreground))
                    .child(text(agent.role.clone()).font(font(META, 400.0)).color(t.muted_foreground).truncate().shrink())
                    .on_press(move |s: &mut Pim| s.new_chat(Some(id.clone()))),
            );
        }
        list = list.child(el().h(8.0));
    }
    list = list.child(section_label("Chats", t));
    let tags = s.tags();
    // Rune's rows do not wrap, so the chips go three to a row.
    for group in tags.chunks(3) {
        let mut chips = row().w_full().px(6.0).gap(4.0);
        for (name, count) in group {
            let selected = s.tag_filter.as_deref() == Some(name.as_str());
            let toggled = name.clone();
            chips = chips.child(
                row()
                    .key(format!("tag-{name}"))
                    .h(22.0)
                    .px(8.0)
                    .radius(11.0)
                    .center()
                    .role("radio")
                    .label(format!("Show chats tagged {name}"))
                    .checked(selected)
                    .focusable(true)
                    .fill(if selected { t.secondary } else { rune::Color::TRANSPARENT })
                    .border(1.0, if selected { t.input } else { t.border })
                    .hover_fill(t.sidebar_accent)
                    .child(text(format!("#{} {count}", pim_client::transcript::truncate(name, 14))).font(font(12.0, 400.0)).color(if selected {
                        t.foreground
                    } else {
                        t.muted_foreground
                    }))
                    .on_press(move |s: &mut Pim| s.toggle_tag_filter(&toggled)),
            );
        }
        list = list.child(chips);
    }
    if active.is_empty() {
        list = list.child(
            row().w_full().h(32.0).px(10.0).center_y().child(meta(if query.is_empty() { "No chats yet" } else { "No chats match" }, t.muted_foreground)),
        );
    }
    for chat in active {
        list = list.child(chat_row(s, chat, t));
    }
    if !done.is_empty() {
        let open = s.done_open || !query.is_empty();
        list = list.child(el().h(8.0)).child(
            row()
                .key("done-section")
                .w_full()
                .h(26.0)
                .px(10.0)
                .gap(4.0)
                .center_y()
                .role("button")
                .label(format!("Done, {} chats", done.len()))
                .expanded(open)
                .focusable(true)
                .child(icon_el(if open { &CHEVRON_DOWN } else { &CHEVRON_RIGHT }, 12.0, t.muted_foreground))
                .child(text(format!("Done · {}", done.len())).font(font(META, 400.0)).color(t.muted_foreground))
                .on_press(|s: &mut Pim| s.done_open = !s.done_open),
        );
        if open {
            for chat in done {
                list = list.child(chat_row(s, chat, t));
            }
        }
    }
    col().w_full().grow(1.0).min_h(0.0).child(col().key("chat-list").w_full().h_full().min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(list))
}

fn chat_row(s: &Pim, chat: &Session, t: &Tokens) -> El {
    let selected = matches!(&s.target, Target::Chat(id) if *id == chat.id) && s.nav == Nav::Chats;
    let agent = chat.agent.as_ref().and_then(|a| s.agents.iter().find(|x| x.id == a.id));
    let name = chat.agent.as_ref().map(|a| a.name.as_str()).unwrap_or("Pim");
    let color = t.agent(agent.and_then(|a| a.color.as_deref()));
    let id = chat.id.clone();
    let waiting = s.approvals_for(&chat.id).count() > 0;
    let tags = if chat.tags.is_empty() { String::new() } else { format!(" · {}", chat.tags.iter().map(|t| format!("#{t}")).collect::<Vec<_>>().join(" ")) };
    let trailing: El = if waiting {
        row().key(format!("chat-approval-{}", chat.id)).size(18.0, 18.0).center().help("Waiting for your approval").child(dot(8.0, t.agent(Some("amber"))))
    } else if chat.busy {
        row().size(18.0, 18.0).center().child(Spinner::new().size(14.0).color(t.muted_foreground).essential(true).build(&t.kit()))
    } else if chat.unread {
        row().size(18.0, 18.0).center().child(dot(8.0, t.link))
    } else {
        text(ago(s.now(), chat.updated_at)).font(font(12.0, 400.0)).color(t.muted_foreground)
    };
    row()
        .key(format!("chat-{}", chat.id))
        .w_full()
        .h(52.0)
        .px(10.0)
        .radius(12.0)
        .gap(10.0)
        .center_y()
        .role("button")
        .label(chat.display_title().to_string())
        .checked(selected)
        .focusable(true)
        .fill(if selected { t.sidebar_accent } else { rune::Color::TRANSPARENT })
        .hover_fill(t.sidebar_accent)
        .child(agent_tile(name, color, 30.0, t))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(1.0)
                .child(text(chat.display_title().to_string()).font(font(BODY, 400.0)).color(t.foreground).truncate().shrink())
                .child(text(format!("{name} · {}{tags}", ago(s.now(), chat.updated_at))).font(font(META, 400.0)).color(t.muted_foreground).truncate().shrink()),
        )
        .child(trailing)
        .on_press(move |s: &mut Pim| s.open_chat(&id))
}

fn footer(s: &Pim, t: &Tokens) -> El {
    let name = s.account.as_ref().map(|a| a.display_name()).unwrap_or_else(|| "Signed in".into());
    let initial = name.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_default();
    col().w_full().child(hairline_h(t)).child(
        row()
            .w_full()
            .h(52.0)
            .px(14.0)
            .gap(10.0)
            .center_y()
            .child(row().size(28.0, 28.0).radius(14.0).center().fill(t.sidebar_accent).child(text(initial).font(font(META, 500.0)).color(t.foreground)))
            .child(text(name).font(font(BODY, 400.0)).color(t.foreground).truncate().shrink())
            .child(spacer())
            .child(icon_button("footer-settings", &SLIDERS, "Settings", t, |s| s.open_nav(Nav::Settings))),
    )
}
