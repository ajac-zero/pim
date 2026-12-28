//! The MCP servers page: the connected servers with where each stands, and one server's tools, agents and actions, or
//! the listed servers to add. Wide windows show both side by side; narrow ones show the list or what was chosen from it.

use pim_client::mcp::{ConnectedMcp, DirectoryApp, McpState, host_of, redact};
use rune::{Color, El, ScrollSpec, col, el, row, spacer, text, text_input};

use crate::mcp::{McpConfirm, McpView};
use crate::state::Pim;
use crate::theme::Tokens;
use crate::view::pages::note;
use crate::widgets::*;

/// The narrowest page the list and a server stand side by side in.
const SPLIT_FROM: f32 = 640.0;
const LIST_WIDTH: f32 = 264.0;

/// The page in `width` points.
pub fn mcp(s: &Pim, t: &Tokens, width: f32, compact: bool) -> El {
    let page = &s.mcp_page;
    let wide = !compact && width >= SPLIT_FROM;
    let loaded = s.mcp_servers.data.is_some() && page.directory.data.is_some();
    if !loaded {
        let loading = page.directory.loading || s.mcp_servers.loading;
        let failed = page.directory.error.as_ref().or(s.mcp_servers.error.as_ref()).filter(|_| !loading);
        let body = match failed {
            Some(error) => col()
                .key("mcp-load-failed")
                .w_full()
                .gap(10.0)
                .child(text("Couldn't load your MCP servers.".to_string()).font(t.body_font(500.0)).color(t.foreground))
                .child(note(&Some(redact(error)), t))
                .child(row().child(pill("mcp-retry", "Try again", t, |s| s.load_mcp()))),
            None => col().w_full().child(meta("Loading…", t.muted_foreground).key("mcp-loading")),
        };
        return scrolling("mcp-page", col().w_full().gap(12.0).child(heading(t)).child(body), t);
    }

    let servers: Vec<&ConnectedMcp> = s.remote_mcp_servers().collect();
    let chosen = match &page.view {
        McpView::Server(id) => servers.iter().copied().find(|c| c.id == *id),
        McpView::List if wide => servers.first().copied(),
        _ => None,
    };
    let detail = || match (&page.view, chosen) {
        (_, Some(server)) => details(s, server, t),
        // Just connected, and the list is on its way.
        (McpView::Server(_), None) => meta("Loading…", t.muted_foreground).key("mcp-loading"),
        _ => add_server(s, &servers, t),
    };
    let shown = chosen.map(|c| c.id.as_str()).unwrap_or("add");

    if wide {
        let selected = chosen.map(|c| c.id.as_str());
        let list = col()
            .key("mcp-list")
            .w(LIST_WIDTH)
            .h_full()
            .min_h(0.0)
            .border_sides([0.0, 1.0, 0.0, 0.0], t.border)
            .scroll(ScrollSpec { stick_bottom: false })
            .child(col().w_full().px(14.0).py(16.0).gap(12.0).child(list_body(s, &servers, selected, t)));
        row().key("mcp-page").w_full().grow(1.0).h_full().min_h(0.0).child(list).child(
            col()
                .key(format!("mcp-detail-{shown}"))
                .grow(1.0)
                .min_w(0.0)
                .h_full()
                .min_h(0.0)
                .scroll(ScrollSpec { stick_bottom: false })
                .child(col().w_full().px(24.0).py(20.0).child(detail())),
        )
    } else if page.view == McpView::List {
        let mut body = col().w_full().gap(10.0);
        if let Some(error) = &page.error {
            body = body.child(paragraph(error, t.destructive).key("mcp-error"));
        }
        scrolling("mcp-page", body.child(list_body(s, &servers, None, t).key("mcp-list-body")), t)
    } else {
        let back = row().child(ghost("mcp-back", "‹ MCP servers", t, |s| s.show_mcp(McpView::List)));
        scrolling(&format!("mcp-detail-{shown}"), col().w_full().gap(12.0).child(back).child(detail()), t)
    }
}

/// The whole page as one column that scrolls.
fn scrolling(key: &str, body: El, t: &Tokens) -> El {
    let pad = if t.phone { 16.0 } else { 24.0 };
    col()
        .key(key.to_string())
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .child(row().w_full().justify_center().child(col().w_full().max_w(720.0).px(pad).py(16.0).child(body)))
}

fn heading(t: &Tokens) -> El {
    col()
        .w_full()
        .gap(4.0)
        .child(text("MCP servers".to_string()).font(t.title_font(if t.phone { 700.0 } else { 600.0 })).color(t.foreground))
        .child(meta("Remote tool servers your agents can work with.", t.muted_foreground).wrap())
}

fn list_body(s: &Pim, servers: &[&ConnectedMcp], selected: Option<&str>, t: &Tokens) -> El {
    let page = &s.mcp_page;
    let mut body = col().w_full().gap(10.0).child(heading(t).key("mcp-heading")).child(
        row()
            .key("mcp-list-actions")
            .w_full()
            .gap(8.0)
            .center_y()
            .child(pill("mcp-add", "Add server", t, |s| s.show_mcp(McpView::Add)))
            .child(spacer())
            .child(ghost("mcp-refresh", "Refresh", t, |s| s.load_mcp())),
    );
    if let Some(error) = s.mcp_servers.error.as_ref().or(page.directory.error.as_ref()) {
        body = body.child(note(&Some(format!("Couldn't refresh, so this may be out of date. {}", redact(error))), t).key("mcp-stale"));
    }
    if servers.is_empty() {
        return body.child(meta("No MCP servers connected yet.", t.muted_foreground).key("mcp-empty").wrap());
    }
    let mut list = col().key("mcp-server-list").w_full().gap(4.0);
    for server in servers {
        let id = server.id.clone();
        let state = server.state();
        let is_selected = selected == Some(server.id.as_str());
        let mut line = row().w_full().gap(8.0).center_y().child(status(state, t));
        if state == McpState::Ready {
            line = line.child(meta(&format!("Tools: {}", server.tools.len()), t.muted_foreground).truncate().shrink());
        }
        list = list.child(
            row()
                .key(format!("mcp-server-{}", server.id))
                .w_full()
                .px(10.0)
                .py(8.0)
                .gap(10.0)
                .radius(12.0)
                .continuous_corners()
                .center_y()
                .role("button")
                .label(format!("{}, {}", server.title(), state.label()))
                .checked(is_selected)
                .focusable(true)
                .fill(if is_selected { t.secondary } else { Color::TRANSPARENT })
                .hover_fill(t.secondary)
                .child(tile(server.title(), 32.0, t))
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(2.0)
                        .child(text(server.title().to_string()).font(font(BODY, 500.0)).color(t.foreground).truncate().shrink())
                        .child(line),
                )
                .on_press(move |s: &mut Pim| s.show_mcp(McpView::Server(id.clone()))),
        );
    }
    body.child(list)
}

/// A server's first letter: the directory's logos are on other hosts, which the app never fetches.
fn tile(name: &str, size: f32, t: &Tokens) -> El {
    agent_tile(name, t.agent_for(name, None), size, t)
}

fn status(state: McpState, t: &Tokens) -> El {
    let color = match state {
        McpState::Ready => t.success,
        McpState::Failed => t.destructive,
        _ => t.muted_foreground,
    };
    row().gap(5.0).center_y().child(dot(6.0, color)).child(meta(state.label(), color))
}

fn paragraph(line: &str, color: Color) -> El {
    meta(line, color).w_full().wrap()
}

/// A secondary button that can be off while a request is out.
fn action(key: &str, label: &str, enabled: bool, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    if enabled {
        return pill(key, label, t, on_press);
    }
    row()
        .key(key.to_string())
        .h(t.control(30.0))
        .px(13.0)
        .radius(t.control(30.0) / 2.0)
        .center()
        .role("button")
        .label(label.to_string())
        .fill(t.muted)
        .child(text(label.to_string()).font(t.meta_font(500.0)).color(t.muted_foreground))
}

fn details(s: &Pim, server: &ConnectedMcp, t: &Tokens) -> El {
    let page = &s.mcp_page;
    let entry = server.app.as_ref().and_then(|app| page.directory.data.iter().flatten().find(|d| d.app_ref == *app));
    let state = server.state();
    let mut header = col().key("mcp-header").w_full().gap(8.0).child(
        row()
            .w_full()
            .gap(12.0)
            .center_y()
            .child(tile(server.title(), 40.0, t))
            .child(text(server.title().to_string()).key("mcp-title").font(font(18.0, 600.0)).color(t.foreground).truncate().shrink()),
    );
    header = header.child(
        row()
            .w_full()
            .gap(10.0)
            .flex_wrap()
            .center_y()
            .child(status(state, t))
            .child(meta(&server.host(), t.muted_foreground).key("mcp-host").truncate().shrink()),
    );
    if let Some(entry) = entry.filter(|e| !e.description.is_empty()) {
        header = header.child(paragraph(&entry.description, t.muted_foreground));
    }
    let mut body = col().w_full().gap(16.0).child(header);
    if let Some(error) = &server.error {
        body = body.child(paragraph(&redact(error), t.destructive).key("mcp-server-error"));
    }
    if let Some(error) = &page.error {
        body = body.child(paragraph(error, t.destructive).key("mcp-error"));
    }
    match (state, entry) {
        (McpState::SigningIn, _) => {
            body = body.child(paragraph("Sign in in your browser, then come back here. A sign-in link lasts 15 minutes.", t.muted_foreground).key("mcp-hint"));
        }
        (McpState::Failed, None) => {
            body = body.child(paragraph("Pim can't retry this connection. Disconnect it, then add the server again.", t.muted_foreground).key("mcp-hint"));
        }
        _ => {}
    }
    body = body.child(match &page.confirm {
        Some(confirm @ (McpConfirm::Disconnect(id) | McpConfirm::Reconnect(id))) if *id == server.id => confirmation(server, confirm, t),
        _ => actions(s, server, entry, t),
    });
    body = body.child(tools(s, server, t));
    body.child(used_by(s, server, entry.is_some(), t))
}

fn actions(s: &Pim, server: &ConnectedMcp, entry: Option<&DirectoryApp>, t: &Tokens) -> El {
    let busy = s.mcp_page.busy.as_deref();
    let idle = busy.is_none();
    let connecting = entry.is_some_and(|e| busy == Some(e.app_ref.as_str()));
    let state = server.state();
    let mut actions = row().key("mcp-actions").w_full().gap(8.0).flex_wrap().center_y();
    if state == McpState::SigningIn
        && let Some(address) = server.auth_url.clone()
    {
        actions = actions.child(primary("mcp-sign-in", "Sign in", t, idle, move |s| s.open_mcp_sign_in(&address)));
    }
    if entry.is_some() && matches!(state, McpState::Failed | McpState::SigningIn) {
        let id = server.id.clone();
        let label = match (connecting, state) {
            (true, _) => "Connecting…",
            (false, McpState::Failed) => "Reconnect",
            _ => "Start sign-in again",
        };
        actions = actions.child(action("mcp-reconnect", label, idle, t, move |s| s.ask_mcp(McpConfirm::Reconnect(id.clone()))));
    }
    let id = server.id.clone();
    let label = if busy == Some(server.id.as_str()) { "Disconnecting…" } else { "Disconnect" };
    actions.child(action("mcp-disconnect", label, idle, t, move |s| s.ask_mcp(McpConfirm::Disconnect(id.clone()))))
}

fn confirmation(server: &ConnectedMcp, confirm: &McpConfirm, t: &Tokens) -> El {
    let name = server.title();
    let (question, verb) = match confirm {
        McpConfirm::Disconnect(_) => {
            (format!("Disconnect {name}? Your agents lose its tools and the permissions you set for them, and triggers watching it are paused."), "Disconnect")
        }
        McpConfirm::Reconnect(_) => (
            format!(
                "Reconnect {name}? This replaces the connection: tool permissions set on it for your agents are lost, and triggers watching it are paused."
            ),
            "Reconnect",
        ),
    };
    col()
        .key("mcp-confirmation")
        .w_full()
        .px(14.0)
        .py(12.0)
        .gap(10.0)
        .radius(12.0)
        .border(1.0, t.destructive.alpha(0.5))
        .child(text(question).key("mcp-question").font(font(META, 400.0)).color(t.foreground).w_full().wrap())
        .child(
            row()
                .gap(8.0)
                .child(pill("mcp-confirm-cancel", "Cancel", t, |s| s.mcp_page.confirm = None))
                .child(pill("mcp-confirm", verb, t, |s| s.confirm_mcp())),
        )
}

fn tools(s: &Pim, server: &ConnectedMcp, t: &Tokens) -> El {
    let page = &s.mcp_page;
    let mut section = col().key("mcp-tools-section").w_full().gap(8.0).child(meta(&format!("Tools ({})", server.tools.len()), t.muted_foreground));
    if server.tools.is_empty() {
        let line = if server.state() == McpState::Ready { "This server reports no tools." } else { "Its tools appear once it's connected." };
        return section.child(paragraph(line, t.muted_foreground));
    }
    if page.tools.error.is_some() {
        section = section.child(paragraph("Tool descriptions couldn't be loaded. Refresh to try again.", t.destructive).key("mcp-tools-error"));
    }
    let mut list = col().key("mcp-tools").w_full().radius(12.0).continuous_corners().border(1.0, t.border);
    for (n, tool) in server.tools.iter().enumerate() {
        let info = page.tools.data.iter().flatten().find(|i| i.app.as_deref() == Some(server.id.as_str()) && i.tool == tool.name);
        let mut head = row().w_full().gap(8.0).flex_wrap().center_y().child(text(tool.name.clone()).font(font(META, 500.0).mono()).color(t.foreground).wrap());
        if info.is_some_and(|i| i.read_only) {
            head = head.child(tag("Read-only", t));
        }
        if info.is_some_and(|i| i.destructive) {
            head = head.child(tag("Can delete", t));
        }
        let mut item = col().key(format!("mcp-tool-{}", tool.name)).w_full().px(12.0).py(10.0).gap(4.0).child(head);
        if let Some(description) = info.and_then(|i| i.description.as_deref()).filter(|d| !d.is_empty()) {
            item = item.child(paragraph(description, t.muted_foreground));
        }
        if n > 0 {
            list = list.child(el().w_full().h(1.0).fill(t.border));
        }
        list = list.child(item);
    }
    section.child(list).child(paragraph("Tools are as Pim recorded them when the server last connected, not a live check.", t.muted_foreground))
}

fn used_by(s: &Pim, server: &ConnectedMcp, listed: bool, t: &Tokens) -> El {
    let names: Vec<&str> = server.agents.iter().filter_map(|id| s.agents.iter().find(|a| a.id == *id)).map(|a| a.name.as_str()).collect();
    let line = if names.is_empty() { "No agent works with it".to_string() } else { format!("Used by {}", names.join(", ")) };
    let hint = if listed {
        "Its tools are off for each agent until you turn them on in that agent's settings, in Pim's web app."
    } else {
        "This Pim doesn't list this server, so agent settings can't add it."
    };
    col()
        .key("mcp-agents")
        .w_full()
        .gap(6.0)
        .child(meta("Agents", t.muted_foreground))
        .child(text(line).key("mcp-used-by").font(font(META, 400.0)).color(t.foreground).w_full().wrap())
        .child(paragraph(hint, t.muted_foreground))
}

/// The listed MCP servers not yet connected.
fn add_server(s: &Pim, connected: &[&ConnectedMcp], t: &Tokens) -> El {
    let page = &s.mcp_page;
    let offered: Vec<&DirectoryApp> = page
        .directory
        .data
        .iter()
        .flatten()
        .filter(|d| d.url.as_deref().is_some_and(|u| !u.is_empty()) && !connected.iter().any(|c| c.app.as_deref() == Some(d.app_ref.as_str())))
        .collect();
    let unlisted = if s.account.as_ref().is_some_and(|a| a.role.as_deref() == Some("admin")) {
        "To add a server that isn't listed here, use Pim's web app."
    } else {
        "Only this Pim's admin can add servers that aren't listed here."
    };
    let mut body = col()
        .key("mcp-add-server")
        .w_full()
        .gap(12.0)
        .child(text("Add server".to_string()).key("mcp-add-title").font(font(18.0, 600.0)).color(t.foreground))
        .child(paragraph(unlisted, t.muted_foreground).key("mcp-unlisted"));
    if let Some(error) = &page.error {
        body = body.child(paragraph(error, t.destructive).key("mcp-error"));
    }
    if offered.is_empty() {
        return body.child(paragraph("No listed MCP servers are left to connect.", t.muted_foreground));
    }
    let search = text_input(&page.search, font(BODY, 400.0))
        .key("mcp-search")
        .label("Search servers")
        .placeholder("Search servers", t.muted_foreground)
        .color(t.foreground)
        .grow(1.0)
        .on_edit(|s: &mut Pim| &mut s.mcp_page.search);
    body = body.child(
        row()
            .key("mcp-search-field")
            .w_full()
            .h(40.0)
            .px(12.0)
            .radius(12.0)
            .gap(8.0)
            .center_y()
            .fill(t.muted)
            .child(icon_el(LucideIcon::Search, 14.5, t.muted_foreground))
            .child(search),
    );
    let query = page.search.text.to_lowercase();
    let found: Vec<&DirectoryApp> = offered
        .into_iter()
        .filter(|d| {
            let text = format!("{} {}", d.name, d.description).to_lowercase();
            query.split_whitespace().all(|word| text.contains(word))
        })
        .collect();
    if found.is_empty() {
        return body.child(paragraph("No servers match your search.", t.muted_foreground));
    }
    let idle = page.busy.is_none();
    for app in found {
        let app_ref = app.app_ref.clone();
        let about = if app.description.is_empty() { host_of(app.url.as_deref().unwrap_or("")) } else { app.description.clone() };
        let label = if page.busy.as_deref() == Some(app.app_ref.as_str()) { "Connecting…" } else { "Connect" };
        body = body.child(
            row()
                .key(format!("mcp-offered-{}", app.app_ref))
                .w_full()
                .gap(10.0)
                .center_y()
                .child(tile(&app.name, 32.0, t))
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(2.0)
                        .child(text(app.name.clone()).font(font(BODY, 500.0)).color(t.foreground).truncate().shrink())
                        .child(meta(&about, t.muted_foreground).truncate().shrink()),
                )
                .child(
                    action(&format!("mcp-connect-{}", app.app_ref), label, idle, t, move |s| s.connect_mcp(&app_ref)).label(format!("Connect {}", app.name)),
                ),
        );
    }
    body
}
