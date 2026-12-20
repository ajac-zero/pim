use rune::{El, ScrollSpec, col, row, text, text_input};

use crate::state::{Pim, SidebarPanel};
use crate::theme::Tokens;
use crate::widgets::*;

/// Sidebar header with logo + Search / Tags / Notifications + collapse
pub fn sidebar(s: &Pim, t: &Tokens, top_strip: f32) -> El {
    let header = sidebar_header(s, t, top_strip);
    let search_bar = if s.sidebar_search_open {
        col().w_full().px(12.0).pb(8.0).child(
            row().w_full().h(32.0).px(8.0).radius(8.0).fill(t.muted).border(1.0, t.input).child(icon_el(LucideIcon::Search, 14.0, t.muted_foreground)).child(
                text_input(&s.sidebar_search, t.meta_font(400.0))
                    .key("sidebar-search-input")
                    .label("Search chats")
                    .placeholder("Search chats…", t.muted_foreground)
                    .color(t.foreground)
                    .grow(1.0)
                    .on_edit(|s: &mut Pim| &mut s.sidebar_search),
            ),
        )
    } else {
        col().w_full()
    };

    let new_chat_btn = row()
        .key("new-chat")
        .w_full()
        .h(36.0)
        .px(12.0)
        .radius(8.0)
        .center_y()
        .gap(8.0)
        .fill(t.primary)
        .role("button")
        .label("New chat")
        .focusable(true)
        .hover_brightness(1.06)
        .child(icon_el(LucideIcon::Plus, 16.0, t.primary_foreground))
        .child(text("New chat".to_string()).font(t.body_font(500.0)).color(t.primary_foreground))
        .on_press(|s: &mut Pim| s.new_chat(None));

    let chat_list = chats_panel(s, t);

    let footer = sidebar_footer(s, t);

    col()
        .key("sidebar")
        .w_full()
        .h_full()
        .fill(t.surface)
        .child(header)
        .child(search_bar)
        .child(col().w_full().px(12.0).py(8.0).child(new_chat_btn))
        .child(chat_list)
        .child(footer)
}

fn sidebar_header(s: &Pim, t: &Tokens, top_strip: f32) -> El {
    let waiting = s
        .sidebar
        .sessions
        .iter()
        .filter(|c| {
            c.unread
                || s.approvals
                    .data
                    .as_ref()
                    .is_some_and(|a| a.iter().any(|ap| ap.session.as_deref() == Some(&c.id) && ap.status == pim_client::pages::ApprovalStatus::Pending))
        })
        .count();
    let search_active = s.sidebar_search_open;
    let tags_active = s.sidebar_panel.is_tags();
    let notif_active = s.sidebar_panel.is_notifications();
    let bar = row()
        .key("sidebar-header")
        .w_full()
        .h(44.0)
        .px(12.0)
        .gap(2.0)
        .center_y()
        .child(row().grow(1.0).min_w(0.0).gap(6.0).center_y().child(
            row().items_center().gap(8.0).child(crate::icons::pim_logo_el(14.0)).child(text("Pim".to_string()).font(t.title_font(700.0)).color(t.foreground)),
        ))
        .child(toolbar_icon_button("sidebar-search-toggle", LucideIcon::Search, "Search chats", search_active, t, |s| {
            s.sidebar_search_open = !s.sidebar_search_open;
            if !s.sidebar_search_open {
                s.sidebar_search.clear();
            }
        }))
        .child(toolbar_icon_button("sidebar-tags", LucideIcon::Tag, "Tags", tags_active, t, |s| {
            s.sidebar_panel = if s.sidebar_panel.is_tags() { SidebarPanel::All } else { SidebarPanel::Tags };
        }))
        .child({
            let fg = if waiting > 0 { t.primary } else { t.muted_foreground };
            row()
                .key("sidebar-notifications")
                .size(28.0, 28.0)
                .radius(14.0)
                .center()
                .role("button")
                .label(if waiting > 0 { format!("Notifications ({waiting})") } else { "Notifications".into() })
                .focusable(true)
                .fill(if notif_active { t.primary.alpha(0.12) } else { rune::Color::TRANSPARENT })
                .child(icon_el(LucideIcon::Bell, 15.5, fg))
                .on_press(|s: &mut Pim| {
                    s.sidebar_panel = if s.sidebar_panel.is_notifications() { SidebarPanel::All } else { SidebarPanel::Notifications };
                })
        })
        .child(icon_button("sidebar-collapse", LucideIcon::PanelLeft, "Collapse sidebar", t, |s| s.toggle_sidebar()));
    col().w_full().pt(top_strip).child(bar).child(hairline_h(t))
}

fn chats_panel(s: &Pim, t: &Tokens) -> El {
    let query = s.sidebar_search.text.to_lowercase();
    let mut sessions: Vec<pim_client::model::Session> = s.sidebar.sessions.to_vec();
    // apply search filter
    if !query.is_empty() {
        sessions.retain(|c| {
            let title = c.display_title().to_lowercase();
            let tags_match = c.tags.iter().any(|tag| tag.to_lowercase().contains(&query));
            title.contains(&query) || tags_match
        });
    }
    // notifications filter
    if s.sidebar_panel.is_notifications() {
        let pending: std::collections::HashSet<_> = s
            .approvals
            .data
            .as_ref()
            .map(|a| a.iter().filter(|ap| ap.status == pim_client::pages::ApprovalStatus::Pending).filter_map(|ap| ap.session.clone()).collect())
            .unwrap_or_default();
        sessions.retain(|c| c.unread || pending.contains(&c.id));
    }
    sessions.sort_by_key(|c| std::cmp::Reverse(c.updated_at));

    let mut list = col().w_full().gap(16.0).px(8.0).py(8.0);

    // Pinned section (native Session has no pinned flag; keep placeholder if future adds it)
    let pinned: Vec<pim_client::model::Session> = Vec::new();
    if !pinned.is_empty() {
        list = list.child(meta("Pinned", t.muted_foreground));
        for sess in pinned {
            list = list.child(chat_row(s, &sess, t, 0));
        }
    }

    // Age groups
    let now = s.now();
    let groups = group_by_age(&sessions, now);
    for (label, group) in groups {
        if group.is_empty() {
            continue;
        }
        list = list.child(meta(&label, t.muted_foreground));
        for sess in group {
            list = list.child(chat_row(s, &sess, t, 0));
        }
    }

    col().key("chats-panel").w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(list)
}

fn group_by_age(sessions: &[pim_client::model::Session], now: i64) -> Vec<(String, Vec<pim_client::model::Session>)> {
    let mut today = Vec::new();
    let mut yesterday = Vec::new();
    let mut prev7 = Vec::new();
    let mut prev30 = Vec::new();
    let mut older = Vec::new();
    for sess in sessions {
        let age = chat_age(sess.updated_at, now);
        match age.as_str() {
            "today" => today.push(sess.clone()),
            "yesterday" => yesterday.push(sess.clone()),
            "prev7" => prev7.push(sess.clone()),
            "prev30" => prev30.push(sess.clone()),
            _ => older.push(sess.clone()),
        }
    }
    vec![
        ("Today".into(), today),
        ("Yesterday".into(), yesterday),
        ("Previous 7 days".into(), prev7),
        ("Previous 30 days".into(), prev30),
        ("Older".into(), older),
    ]
}

fn chat_age(updated_at: i64, now: i64) -> String {
    let at = updated_at;
    let day_ms: i64 = 24 * 60 * 60 * 1000;
    // crude day diff based on ms
    let diff = now - at;
    if diff < day_ms {
        "today".into()
    } else if diff < 2 * day_ms {
        "yesterday".into()
    } else if diff < 7 * day_ms {
        "prev7".into()
    } else if diff < 30 * day_ms {
        "prev30".into()
    } else {
        "older".into()
    }
}

fn chat_row(s: &Pim, sess: &pim_client::model::Session, t: &Tokens, indent: usize) -> El {
    let active = s.active_chat_id() == Some(&sess.id);
    let title = sess.display_title().to_string();
    let agent = s.agents.iter().find(|a| sess.agent.as_ref().is_some_and(|ag| ag.id == a.id));
    let agent_name = agent.map(|a| a.name.as_str()).unwrap_or("Pim");
    let bg = if active { t.primary.alpha(0.12) } else { rune::Color::TRANSPARENT };
    let mut row_el = row()
        .key(format!("chat-row-{}", sess.id))
        .w_full()
        .h(48.0)
        .px(8.0)
        .radius(8.0)
        .gap(8.0)
        .center_y()
        .fill(bg)
        .hover_fill(if active { t.primary.alpha(0.12) } else { t.muted })
        .role("button")
        .label(title.clone())
        .focusable(true);
    if indent > 0 {
        row_el = row_el.pl((indent as f32) * 16.0);
    }
    let sid = sess.id.clone();
    row_el = row_el.child(agent_avatar(s, agent, agent_name, 28.0, t)).child(
        col()
            .grow(1.0)
            .min_w(0.0)
            .gap(2.0)
            .child(text(title).font(t.body_font(500.0)).color(t.foreground).truncate().shrink())
            .child(meta(&format!("{} · {}", agent_name, ago(s.now(), sess.updated_at)), t.muted_foreground)),
    );
    if sess.busy {
        row_el = row_el.child(icon_el(LucideIcon::Loader2, 14.0, t.primary));
    } else if sess.unread {
        row_el = row_el.child(dot(8.0, t.primary));
    }
    let pending = s
        .approvals
        .data
        .as_ref()
        .is_some_and(|a| a.iter().any(|ap| ap.session.as_deref() == Some(&sess.id) && ap.status == pim_client::pages::ApprovalStatus::Pending));
    if pending {
        row_el = row_el.child(count_badge(&format!("approval-{}", sess.id), 1, t.warning, t.primary_foreground));
    }
    row_el.on_press(move |s: &mut Pim| s.open_chat(&sid.clone()))
}

fn sidebar_footer(s: &Pim, t: &Tokens) -> El {
    let active_page = s.active_page();
    let bar = row()
        .key("sidebar-footer")
        .w_full()
        .h(48.0)
        .px(10.0)
        .gap(2.0)
        .center_y()
        .fill(t.surface)
        .child(
            row()
                .key("footer-profile")
                .size(28.0, 28.0)
                .radius(14.0)
                .center()
                .role("button")
                .label("Account")
                .focusable(true)
                .child(user_avatar(&account_initial(s), 26.0, t))
                .on_press(|s: &mut Pim| s.open_page(crate::tabs::PageKind::Settings)),
        )
        .child(rune::spacer())
        .child(footer_icon("Agents", LucideIcon::Contact, active_page == Some(crate::tabs::PageKind::Agents), t, |s| {
            s.open_page(crate::tabs::PageKind::Agents)
        }))
        .child(footer_icon("Files", LucideIcon::Package, active_page == Some(crate::tabs::PageKind::Files), t, |s| s.open_page(crate::tabs::PageKind::Files)))
        .child(footer_icon("Coding", LucideIcon::Terminal, active_page == Some(crate::tabs::PageKind::Coding), t, |s| {
            s.open_page(crate::tabs::PageKind::Coding)
        }))
        .child(footer_icon("Triggers", LucideIcon::Clock, active_page == Some(crate::tabs::PageKind::Triggers), t, |s| {
            s.open_page(crate::tabs::PageKind::Triggers)
        }))
        .child(footer_icon("Computer", LucideIcon::Monitor, active_page == Some(crate::tabs::PageKind::Outpost), t, |s| {
            s.open_page(crate::tabs::PageKind::Outpost)
        }))
        .child(footer_icon("Settings", LucideIcon::Settings, active_page == Some(crate::tabs::PageKind::Settings), t, |s| {
            s.open_page(crate::tabs::PageKind::Settings)
        }));
    col().w_full().child(hairline_h(t)).child(bar)
}

fn footer_icon(label: &str, icon: LucideIcon, active: bool, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    toolbar_icon_button(&format!("footer-{}", label.to_lowercase()), icon, label, active, t, on_press)
}
