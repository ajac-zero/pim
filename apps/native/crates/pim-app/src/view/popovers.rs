//! Liquid Glass popovers anchored to the header's icon buttons, the chat bar and the New Tab prompt bar:
//! 1. Computers: connected apps & Outposts (`Popover::Outposts`), the unread Bell (`Popover::Unread`) and the New Tab agent
//!    picker (`Popover::NewTabAgent`)
//! 3. Context Window Stats (`Popover::Context`)
//! 4. Session Info (`Popover::SessionInfo`)
//! 5. Interactive Session Minimap tree (`Popover::Minimap`)
//! 6. Customize Global / Per-Agent (`Popover::Customize`)
//! 7. User Utility & Navigation Menu (`Popover::UserMenu`)

use pim_client::live::LiveStatus;
use pim_client::mcp::McpState;
use pim_client::model::SessionContext;
#[cfg(not(mobile))]
use pim_outpost::Pane;
#[cfg(not(mobile))]
use pim_outpost::outpost::LinkState;
use rune::{Align, Color, El, ScrollSpec, Side, col, el, row, spacer, text, text_input};

#[cfg(not(mobile))]
use crate::outpost::OutpostAction;
use crate::state::{CustomizeScope, Pim, Popover};
use crate::tabs::PageKind;
use crate::theme::{AccentColor, Appearance, FontChoice, FontSizeChoice, Tokens, Wallpaper};
use crate::tree::{MinimapRole, format_cost};
#[cfg(not(mobile))]
use crate::view::outpost::tone_color;
use crate::view::tab_bar::page_icon;
use crate::widgets::*;

/// Renders the currently open popover (if any) with a click-outside scrim that starts under the header, so a click on
/// another header button switches popovers in one press.
pub fn active_popover(s: &Pim, t: &Tokens, compact: bool, window_w: f32) -> Option<El> {
    let pop = s.popover?;
    let (anchor_key, side, align, card) = match pop {
        Popover::Outposts => ("hd-computers", Side::Right, Align::Start, outposts_popover(s, t)),
        Popover::Unread => ("hd-bell", Side::Right, Align::Start, unread_popover(s, t)),
        Popover::NewTabAgent => ("nt-agent-pill", Side::Top, Align::Start, agent_picker_popover(s, t)),
        Popover::Context => ("tb-context", Side::Bottom, Align::End, context_popover(s, t)),
        Popover::SessionInfo if compact => ("tb-info", Side::Bottom, Align::End, chat_menu_popover(s, t)),
        Popover::SessionInfo => ("tb-info", Side::Bottom, Align::End, session_info_popover(s, t)),
        Popover::Minimap => ("tb-minimap", Side::Bottom, Align::End, minimap_popover(s, t)),
        Popover::Customize => ("hd-settings", Side::Top, Align::Start, customize_popover(s, t)),
        Popover::UserMenu => ("hd-menu", Side::Top, Align::Start, user_menu_popover(s, t, compact)),
    };
    let card = if compact { card.max_w(window_w - 24.0) } else { card };
    // In a phone's drawer there is no room beside the button, and the new chat's chip is mid-screen: open under them.
    let (side, align) = match pop {
        Popover::Outposts | Popover::Unread if compact => (Side::Bottom, Align::End),
        Popover::NewTabAgent if compact => (Side::Bottom, Align::Center),
        _ => (side, align),
    };

    let anchored = card
        .anchored_fit(anchor_key, side, align, 8.0)
        .anchored_margin(12.0)
        // Swallow presses inside the popover so the scrim does not dismiss it.
        .on_press(|_: &mut Pim| {});

    let scrim_x = if s.sidebar_open && !compact { crate::view::sidebar::SIDEBAR_WIDTH } else { 0.0 };
    Some(
        el().key("popover-scrim")
            .absolute(scrim_x, 0.0)
            .w_full()
            .h_full()
            .fill(Color::TRANSPARENT)
            .on_press(|s: &mut Pim| s.close_popover())
            .child(anchored),
    )
}

/// How full the active chat's context is, as the toolbar's bar and the popover both show it.
pub struct ContextReading {
    pub tokens: i64,
    /// `None` when neither Pim nor the model list says how much the model holds.
    pub window: Option<i64>,
    pub compact_at: Option<i64>,
}

impl ContextReading {
    pub fn fraction(&self) -> Option<f32> {
        self.window.map(|w| (self.tokens.max(0) as f32 / w as f32).clamp(0.0, 1.0))
    }

    /// The percentage as shown, a dash while the window is unknown.
    pub fn percent(&self) -> String {
        self.fraction().map_or_else(|| "–".into(), |f| format!("{}%", (f * 100.0).round() as u32))
    }

    /// Red past the point where Pim compacts and amber on the way to it; without one, fixed marks.
    pub fn color(&self, t: &Tokens) -> Color {
        let fraction = self.fraction().unwrap_or(0.0);
        let (warn, over) = match (self.compact_at, self.window) {
            (Some(at), Some(window)) if at > 0 => {
                let mark = at as f32 / window as f32;
                (0.8 * mark, mark)
            }
            _ => (0.72, 0.90),
        };
        if fraction > over {
            t.destructive
        } else if fraction > warn {
            t.warning
        } else {
            t.primary
        }
    }
}

/// The fetched context of the active chat, if it is this chat's.
fn fetched_context(s: &Pim) -> Option<(&SessionContext, Option<i64>)> {
    let (chat, asked_at) = s.context_of.as_ref()?;
    let ctx = s.session_context.as_ref()?;
    (s.active_chat_id() == Some(chat.as_str())).then_some((ctx, *asked_at))
}

/// The active chat's context: the fetched numbers, with the sidebar's live token count over them when it has moved on
/// since they were asked for. Before they arrive, the live count over the window of the model that answered.
pub fn context_reading(s: &Pim) -> Option<ContextReading> {
    let session = s.active_chat_id().and_then(|id| s.session(id));
    let live = session.and_then(|c| c.context_tokens);
    let known = |w: &i64| *w > 0;
    if let Some((ctx, asked_at)) = fetched_context(s) {
        let tokens = live.filter(|_| live != asked_at).unwrap_or(ctx.tokens);
        return Some(ContextReading { tokens, window: Some(ctx.window).filter(known), compact_at: ctx.compact_at });
    }
    let answered = session.and_then(|c| c.context_model.as_ref()).and_then(|m| s.models.iter().find(|c| c.provider == m.provider && c.id == m.id));
    let window = match answered {
        Some(model) => model.context_window,
        None => s.effective_model().and_then(|m| m.context_window),
    };
    live.map(|tokens| ContextReading { tokens, window: window.filter(known), compact_at: None })
}

// ---- Unread Bell ----

/// The Bell's Liquid Glass popover: every chat with an unread reply (agent badge, title, agent name, relative time and a
/// blue dot). Pressing one opens or focuses it as a tab and marks it read.
fn unread_popover(s: &Pim, t: &Tokens) -> El {
    let chats = s.unread_chats();
    let mut list = col().key("unread-list").w_full().px(6.0).py(6.0).gap(2.0);
    if chats.is_empty() {
        list = list.child(row().key("unread-empty").w_full().h(56.0).center().child(meta("You're all caught up", t.muted_foreground)));
    }
    for chat in &chats {
        let id = chat.id.clone();
        let agent = s.agent_of(&chat.id);
        let agent_name = chat.agent.as_ref().map(|a| a.name.as_str()).or(agent.map(|a| a.name.as_str())).unwrap_or("Pim");
        let title = chat.display_title().to_string();
        list = list.child(
            row()
                .key(format!("unread-row-{}", chat.id))
                .w_full()
                .h(52.0)
                .px(8.0)
                .gap(10.0)
                .radius(12.0)
                .continuous_corners()
                .center_y()
                .role("menuitem")
                .label(format!("{title}, {agent_name}, {}", ago(s.now(), chat.updated_at)))
                .help(format!("Open {title}"))
                .focusable(true)
                .hover_fill(t.secondary)
                .child(agent_avatar(s, agent, agent_name, 30.0, t))
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(2.0)
                        .child(text(title).font(t.body_font(600.0)).color(t.foreground).truncate().shrink())
                        .child(meta(&format!("{agent_name} · {}", ago(s.now(), chat.updated_at)), t.muted_foreground)),
                )
                .child(dot(9.0, t.primary).key(format!("unread-dot-{}", chat.id)))
                .on_press(move |s: &mut Pim| s.open_unread_chat(&id)),
        );
    }
    let trailing = (!chats.is_empty()).then(|| count_badge("unread-count", chats.len(), t.primary, t.primary_foreground));
    frosted_surface(t, 20.0)
        .key("popover-unread")
        .w(344.0)
        .child(popover_header("Unread", trailing, t))
        .child(hairline_h(t))
        .child(col().w_full().max_h(420.0).scroll(ScrollSpec { stick_bottom: false }).child(list))
}

// ---- New Tab agent picker ----

fn agent_picker_popover(s: &Pim, t: &Tokens) -> El {
    let chosen = s.new_tab_agent().map(|a| a.id.clone());
    let mut list = col().key("agent-picker").w_full().px(6.0).py(6.0).gap(2.0);
    for agent in &s.agents {
        let id = agent.id.clone();
        let selected = chosen.as_deref() == Some(agent.id.as_str());
        let mut item = row()
            .key(format!("ntagent-{}", agent.id))
            .w_full()
            .h(44.0)
            .px(8.0)
            .gap(10.0)
            .radius(12.0)
            .continuous_corners()
            .center_y()
            .role("menuitem")
            .label(format!("{}, {}", agent.name, agent.role))
            .checked(selected)
            .focusable(true)
            .hover_fill(t.secondary)
            .child(agent_avatar(s, Some(agent), &agent.name, 28.0, t))
            .child(
                col()
                    .grow(1.0)
                    .min_w(0.0)
                    .gap(1.0)
                    .child(text(agent.name.clone()).font(t.body_font(500.0)).color(t.foreground).truncate().shrink())
                    .child(meta(&agent.role, t.muted_foreground)),
            );
        if selected {
            item = item.child(icon_el(LucideIcon::Check, 15.0, t.primary));
        }
        list = list.child(item.on_press(move |s: &mut Pim| s.set_new_tab_agent(id.clone())));
    }
    frosted_surface(t, 20.0).key("popover-agent-picker").w(300.0).child(col().w_full().max_h(360.0).scroll(ScrollSpec { stick_bottom: false }).child(list))
}

fn popover_header(title: &str, trailing: Option<El>, t: &Tokens) -> El {
    let mut head =
        row().w_full().h(38.0).px(14.0).center_y().gap(8.0).child(text(title.to_string()).font(t.meta_font(600.0)).color(t.foreground)).child(spacer());
    if let Some(tr) = trailing {
        head = head.child(tr);
    }
    head
}

// ---- 1. Connected Apps & Outposts ----

fn outposts_popover(s: &Pim, t: &Tokens) -> El {
    let mut body = col().w_full().px(14.0).py(12.0).gap(12.0);

    #[cfg(not(mobile))]
    if !s.mobile {
        body = body.child(this_computer(s, t)).child(hairline_h(t));
    }

    // Remote Outposts.
    let mine = s.this_outpost_id();
    let remotes: Vec<_> = s.outposts.data.iter().flatten().filter(|o| Some(o.id.as_str()) != mine).collect();
    let (heading, none) = if s.mobile { ("Your computers", "No computers paired") } else { ("Remote Outposts", "No remote Outposts paired") };
    let mut remote_col = col().w_full().gap(6.0).child(meta(heading, t.muted_foreground));
    if remotes.is_empty() {
        remote_col = remote_col.child(meta(none, t.muted_foreground));
    } else {
        for o in remotes.iter().take(4) {
            remote_col = remote_col.child(
                row()
                    .w_full()
                    .h(26.0)
                    .gap(8.0)
                    .center_y()
                    .child(dot(7.0, if o.online { t.success } else { t.muted_foreground }))
                    .child(text(o.name.clone()).font(t.meta_font(400.0)).color(t.foreground).truncate().shrink())
                    .child(spacer())
                    .child(meta(if o.online { "Online" } else { "Offline" }, t.muted_foreground)),
            );
        }
    }
    body = body.child(remote_col).child(hairline_h(t));

    // Connected Apps / MCPs.
    let mut apps_col =
        col().w_full().gap(6.0).child(row().w_full().center_y().child(meta("Connected Apps & MCPs", t.muted_foreground)).child(spacer()).child(ghost(
            "pop-open-mcp",
            "MCP servers",
            t,
            |s| s.open_page(PageKind::Mcp),
        )));
    match &s.mcp_servers.data {
        Some(servers) if !servers.is_empty() => {
            for srv in servers.iter().take(5) {
                let state = srv.state();
                apps_col = apps_col.child(
                    row()
                        .w_full()
                        .h(26.0)
                        .gap(8.0)
                        .center_y()
                        .child(dot(
                            7.0,
                            match state {
                                McpState::Ready => t.success,
                                McpState::Failed => t.destructive,
                                _ => t.muted_foreground,
                            },
                        ))
                        .child(text(srv.title().to_string()).font(t.meta_font(400.0)).color(t.foreground).truncate().shrink())
                        .child(spacer())
                        .child(meta(state.label(), t.muted_foreground)),
                );
            }
        }
        _ => {
            apps_col = apps_col.child(meta("No external MCP connectors connected", t.muted_foreground));
        }
    }
    body = body.child(apps_col);

    let manage = (!s.mobile).then(|| ghost("pop-open-outpost", "Manage", t, |s| s.open_page(PageKind::Outpost)));
    frosted_surface(t, 16.0)
        .key("popover-outposts")
        .w(340.0)
        .child(popover_header(if s.mobile { "Connected Apps & Computers" } else { "Connected Apps & Outposts" }, manage, t))
        .child(hairline_h(t))
        .child(body)
}

/// The popover's controls for this computer's own Outpost.
#[cfg(not(mobile))]
fn this_computer(s: &Pim, t: &Tokens) -> El {
    let (badge_label, tone) = s.outpost.badge();
    let tone_c = tone_color(tone, t);
    let mut local = col().w_full().gap(8.0).child(
        row()
            .w_full()
            .center_y()
            .gap(8.0)
            .child(dot(8.0, tone_c))
            .child(text("This computer".to_string()).font(t.meta_font(600.0)).color(t.foreground))
            .child(spacer())
            .child(text(badge_label).font(font(12.0, 500.0)).color(tone_c)),
    );

    if let Some(snap) = &s.outpost.snap {
        if snap.paired.is_some() {
            let connected = matches!(snap.link, LinkState::Online | LinkState::Connecting | LinkState::Reconnecting { .. });
            let mut btns = row().w_full().gap(6.0);
            btns = btns.child(if snap.paused {
                pill("pop-outpost-resume", "Resume", t, |s| s.outpost_do(OutpostAction::Resume)).h(28.0).px(10.0)
            } else {
                pill("pop-outpost-pause", "Pause", t, |s| s.outpost_do(OutpostAction::Pause)).h(28.0).px(10.0)
            });
            btns = btns.child(if connected {
                pill("pop-outpost-reconnect", "Reconnect", t, |s| s.outpost_do(OutpostAction::Reconnect)).h(28.0).px(10.0)
            } else {
                pill("pop-outpost-connect", "Connect", t, |s| s.outpost_do(OutpostAction::Connect)).h(28.0).px(10.0)
            });
            if !snap.tasks.is_empty() {
                btns = btns.child(pill("pop-outpost-stop", "Stop", t, |s| s.outpost_do(OutpostAction::Stop)).h(28.0).px(10.0));
            }
            btns = btns.child(spacer()).child(if s.outpost.confirm_unpair {
                pill("pop-outpost-unpair-confirm", "Confirm", t, |s| s.outpost_unpair()).h(28.0).px(10.0)
            } else {
                ghost("pop-outpost-unpair", "Unpair", t, |s| s.outpost.confirm_unpair = true)
            });
            local = local.child(btns);

            // TCC permissions checklist shortcut on macOS (gated platforms).
            if snap.gated {
                let mut perms = row().w_full().gap(6.0).center_y();
                for (pane, short) in [(Pane::ScreenRecording, "Screen"), (Pane::Accessibility, "Access"), (Pane::Automation, "Auto")] {
                    let ok = snap.permissions.granted(pane);
                    let c = if ok { t.success } else { t.warning };
                    perms = perms.child(
                        row()
                            .key(format!("pop-tcc-{short}"))
                            .h(24.0)
                            .px(8.0)
                            .radius(12.0)
                            .gap(5.0)
                            .center_y()
                            .fill(c.alpha(0.14))
                            .role("button")
                            .label(format!("Open {short} permission"))
                            .focusable(true)
                            .child(dot(6.0, c))
                            .child(text(short.to_string()).font(font(11.5, 500.0)).color(c))
                            .on_press(move |s: &mut Pim| s.outpost_do(OutpostAction::OpenSettings(pane))),
                    );
                }
                local = local.child(perms);
            }
        } else {
            local = local.child(meta("Not paired yet. Enable this computer on the Outpost page.", t.muted_foreground).wrap());
        }
    }
    local
}

// ---- 3. Context Window Stats ----

fn context_popover(s: &Pim, t: &Tokens) -> El {
    let reading = context_reading(s);
    let frac = reading.as_ref().and_then(ContextReading::fraction).unwrap_or(0.0);
    let bar_color = reading.as_ref().map_or(t.primary, |r| r.color(t));

    let tokens_line = match &reading {
        Some(r) => match r.window {
            Some(window) => format!("{} / {} tokens ({})", format_tokens(r.tokens), format_tokens(window), r.percent()),
            None => format!("{} tokens", format_tokens(r.tokens)),
        },
        None => "No active context yet".into(),
    };
    let model_line = fetched_context(s)
        .map(|(ctx, _)| format!("{} ({})", ctx.model, ctx.provider))
        .unwrap_or_else(|| s.effective_model().map(|m| s.model_title(&m)).unwrap_or_default());
    let compact_line = reading.as_ref().and_then(|r| r.compact_at).map(|c| format!("Auto-compacts around {} tokens", format_tokens(c))).unwrap_or_default();

    let mut body = col()
        .w_full()
        .px(14.0)
        .py(12.0)
        .gap(10.0)
        .child(row().w_full().center_y().gap(8.0).child(text(tokens_line).font(t.meta_font(600.0)).color(t.foreground)))
        .child(row().w_full().h(6.0).radius(3.0).fill(t.secondary).child(el().w((frac * 262.0).clamp(6.0, 262.0)).h(6.0).radius(3.0).fill(bar_color)));
    if !model_line.is_empty() {
        body = body.child(meta(&model_line, t.muted_foreground));
    }
    if !compact_line.is_empty() {
        body = body.child(meta(&compact_line, t.muted_foreground));
    }
    if let Some((latest_id, _)) = s.active_tree().and_then(|tr| tr.latest_assistant_id()) {
        body = body.child(
            row().w_full().pt(4.0).child(
                pill("pop-context-compact", "Compact now", t, move |s| {
                    s.close_popover();
                    s.compact_at(&latest_id);
                })
                .h(28.0)
                .px(12.0),
            ),
        );
    }

    frosted_surface(t, 16.0).key("popover-context").w(290.0).child(popover_header("Context Window", None, t)).child(hairline_h(t)).child(body)
}

fn format_tokens(n: i64) -> String {
    if n >= 1_000_000 {
        format!("{:.1}M", n as f64 / 1_000_000.0)
    } else if n >= 1_000 {
        format!("{:.1}k", n as f64 / 1_000.0)
    } else {
        n.to_string()
    }
}

// ---- 4. Session Info ----

/// The compact layout's chat options: what this chat runs on, and everything that can be done with it, a row each.
fn chat_menu_popover(s: &Pim, t: &Tokens) -> El {
    let card = frosted_surface(t, 20.0).key("popover-session-info").w(272.0);
    let Some(chat_id) = s.active_chat_id().map(str::to_string) else { return card };
    let session = s.session(&chat_id);
    let model = s.effective_model().map(|m| s.model_title(&m)).unwrap_or_else(|| "Default model".into());
    let thinking = s.effective_thinking().map(|l| format!(" · {l}")).unwrap_or_default();
    let cost = s.session_cost.as_ref().map(|c| c.total).filter(|c| *c > 0.0).or_else(|| s.active_tree().map(|tr| tr.active_cost_usd()).filter(|c| *c > 0.0));
    let mut about = col()
        .w_full()
        .px(18.0)
        .pt(14.0)
        .pb(12.0)
        .gap(4.0)
        .child(text(format!("{model}{thinking}")).font(font(14.0, 600.0)).color(t.foreground).truncate().shrink());
    let mut used = row().key("pop-info-context").w_full().gap(4.0).center_y();
    if let Some(reading) = context_reading(s) {
        used = used.child(meta("Context", t.muted_foreground)).child(meta(&reading.percent(), reading.color(t)));
    }
    if let Some(cost) = cost {
        used = used.child(meta(&format!("· {}", format_cost(cost)), t.muted_foreground));
    }
    about = about.child(used);
    if let Some(tags) = session.map(|c| &c.tags).filter(|tags| !tags.is_empty()) {
        let mut chips = row().w_full().pt(4.0).gap(6.0).flex_wrap();
        for name in tags.iter().take(4) {
            chips = chips.child(tag(&format!("#{name}"), t));
        }
        about = about.child(chips);
    }

    let item = |key: &str, icon: LucideIcon, label: &str| {
        row()
            .key(key.to_string())
            .w_full()
            .h(48.0)
            .px(12.0)
            .gap(14.0)
            .radius(12.0)
            .continuous_corners()
            .center_y()
            .role("menuitem")
            .label(label.to_string())
            .focusable(true)
            .press_fill(t.secondary)
            .child(icon_el(icon, 19.0, t.muted_foreground))
            .child(text(label.to_string()).font(font(15.0, 500.0)).color(t.foreground))
    };
    let pinned = s.is_chat_pinned(&chat_id);
    let canvas = s.canvas_open();
    let (pin_id, copy_id) = (chat_id.clone(), chat_id);
    let actions = col()
        .w_full()
        .padding(6.0)
        .child(item("pop-canvas-toggle", LucideIcon::PanelRight, if canvas { "Close Canvas" } else { "Open Canvas" }).on_press(|s: &mut Pim| {
            s.toggle_canvas();
            s.close_popover();
        }))
        .child(item("pop-pin-chat", LucideIcon::Pin, if pinned { "Unpin chat" } else { "Pin chat" }).on_press(move |s: &mut Pim| {
            s.toggle_pin_chat(&pin_id);
            s.close_popover();
        }))
        .children(session.map(|c| {
            let (icon, label) = if c.done { (LucideIcon::RotateCcw, "Reopen chat") } else { (LucideIcon::Check, "Mark done") };
            item("done-toggle", icon, label).on_press(|s: &mut Pim| {
                s.toggle_done();
                s.close_popover();
            })
        }))
        .child(item("pop-compact-chat", LucideIcon::FoldVertical, "Compact chat").on_press(|s: &mut Pim| {
            s.close_popover();
            s.compact_at("");
        }))
        .child(item("pop-copy-session-id", LucideIcon::Copy, "Copy chat ID").on_press(move |s: &mut Pim| {
            s.pending_copy = Some(copy_id.clone());
            s.close_popover();
        }));
    card.child(about).child(hairline_h(t)).child(actions)
}

fn session_info_popover(s: &Pim, t: &Tokens) -> El {
    let action_h = 30.0;
    let mut body = col().w_full().px(14.0).py(12.0).gap(10.0);
    let active_tab_id = s.tabs.active_tab().id;

    if let Some(chat_id) = s.active_chat_id().map(str::to_string) {
        let session = s.session(&chat_id);
        let model = s.effective_model().map(|m| s.model_title(&m)).unwrap_or_else(|| "Default".into());
        let thinking = s.effective_thinking().map(|l| format!(" · {l}")).unwrap_or_default();
        let total_cost =
            s.session_cost.as_ref().map(|c| c.total).filter(|c| *c > 0.0).or_else(|| s.active_tree().map(|tr| tr.active_cost_usd()).filter(|c| *c > 0.0));

        let copy_id = chat_id.clone();
        body = body
            .child(
                row()
                    .w_full()
                    .center_y()
                    .gap(6.0)
                    .child(meta("Session ID", t.muted_foreground))
                    .child(spacer())
                    .child(text(pim_client::transcript::truncate(&chat_id, 18)).font(font(12.0, 400.0).mono()).color(t.foreground))
                    .child(icon_button("pop-copy-session-id", LucideIcon::Copy, "Copy session ID", t, move |s| {
                        s.pending_copy = Some(copy_id.clone());
                    })),
            )
            .child(
                row()
                    .w_full()
                    .center_y()
                    .child(meta("Model", t.muted_foreground))
                    .child(spacer())
                    .child(text(format!("{model}{thinking}")).font(t.meta_font(500.0)).color(t.foreground)),
            )
            .child(
                row()
                    .w_full()
                    .center_y()
                    .child(meta("Session cost", t.muted_foreground))
                    .child(spacer())
                    .child(text(total_cost.map(format_cost).unwrap_or_else(|| "—".into())).font(t.meta_font(500.0)).color(t.foreground)),
            );

        if let Some(tags) = session.map(|c| &c.tags)
            && !tags.is_empty()
        {
            let mut tag_row = row().w_full().gap(6.0).center_y().child(meta("Tags", t.muted_foreground)).child(spacer());
            for name in tags.iter().take(4) {
                tag_row = tag_row.child(tag(&format!("#{name}"), t));
            }
            body = body.child(tag_row);
        }

        body = body.child(hairline_h(t)).child(
            row()
                .w_full()
                .gap(8.0)
                .children(session.map(|c| {
                    pill("done-toggle", if c.done { "Reopen" } else { "Mark done" }, t, |s| {
                        s.toggle_done();
                        s.close_popover();
                    })
                    .h(action_h)
                }))
                .child(
                    pill("pop-canvas-toggle", if s.canvas_open() { "Close Canvas" } else { "Open Canvas" }, t, |s| {
                        s.toggle_canvas();
                        s.close_popover();
                    })
                    .h(action_h),
                ),
        );
    } else {
        body = body.child(meta("No chat session active in this tab.", t.muted_foreground));
    }

    body = body.child(
        row()
            .key("pop-detach-tab")
            .w_full()
            .h(30.0)
            .px(8.0)
            .radius(8.0)
            .gap(6.0)
            .center_y()
            .role("button")
            .label("Detach tab to new window")
            .focusable(true)
            .hover_fill(t.secondary)
            .child(icon_el(LucideIcon::ExternalLink, 14.5, t.muted_foreground))
            .child(text("Detach tab to new window").font(t.meta_font(500.0)).color(t.foreground))
            .on_press(move |s: &mut Pim| {
                s.close_popover();
                s.detach_tab(active_tab_id);
            }),
    );

    frosted_surface(t, 16.0).key("popover-session-info").w(316.0).child(popover_header("Session Info", None, t)).child(hairline_h(t)).child(body)
}

// ---- 5. Interactive Session Minimap ----

fn minimap_popover(s: &Pim, t: &Tokens) -> El {
    let mut list = col().w_full().px(10.0).py(8.0).gap(4.0);
    if let Some(tree) = s.active_tree() {
        let rows = tree.minimap_rows();
        if rows.is_empty() {
            list = list.child(row().px(6.0).py(8.0).child(meta("No turns in this session yet.", t.muted_foreground)));
        } else {
            for r in rows {
                let nid = r.id.clone();
                let indent = (r.depth as f32 * 16.0).min(80.0);
                let marker_color = match r.role {
                    MinimapRole::User => t.primary,
                    MinimapRole::Assistant => {
                        let ag = s.current_agent();
                        t.agent_for(ag.map(|a| a.name.as_str()).unwrap_or("Pim"), ag.and_then(|a| a.color.as_deref()))
                    }
                    MinimapRole::Compaction => t.warning,
                    MinimapRole::System => t.muted_foreground,
                };
                let mut item = row()
                    .key(format!("minimap-node-{}", r.id))
                    .w_full()
                    .h(30.0)
                    .pl(8.0 + indent)
                    .pr(8.0)
                    .radius(8.0)
                    .gap(8.0)
                    .center_y()
                    .role("button")
                    .label(r.label.clone())
                    .checked(r.active)
                    .focusable(true)
                    .fill(if r.focused {
                        t.primary.alpha(if t.dark { 0.22 } else { 0.14 })
                    } else if r.active {
                        t.secondary.alpha(0.65)
                    } else {
                        Color::TRANSPARENT
                    })
                    .hover_fill(t.secondary)
                    .child(match r.role {
                        MinimapRole::Compaction => icon_el(LucideIcon::FoldVertical, 12.5, marker_color),
                        MinimapRole::Assistant => {
                            let ag = s.current_agent();
                            let name = ag.map(|a| a.name.as_str()).unwrap_or("Pim");
                            agent_avatar(s, ag, name, 14.0, t).opacity(if r.active { 1.0 } else { 0.5 })
                        }
                        _ => dot(7.0, if r.active { marker_color } else { marker_color.alpha(0.45) }),
                    })
                    .child(
                        text(r.label)
                            .font(font(12.5, if r.active { 500.0 } else { 400.0 }))
                            .color(if r.active { t.foreground } else { t.muted_foreground })
                            .truncate()
                            .shrink()
                            .grow(1.0),
                    );
                if r.sibling_count > 1 {
                    item = item.child(tag(&format!("{}/{}", r.sibling_index + 1, r.sibling_count), t));
                }
                list = list.child(item.on_press(move |s: &mut Pim| {
                    s.focus_tree_node(&nid);
                    s.close_popover();
                }));
            }
        }
    } else {
        list = list.child(row().px(6.0).py(8.0).child(meta("Open a chat to view its conversation tree.", t.muted_foreground)));
    }

    let branch_label = s
        .active_tree()
        .map(|tr| {
            let b = tr.branch_count();
            if b == 0 { "Linear".into() } else { format!("{b} fork{}", if b == 1 { "" } else { "s" }) }
        })
        .unwrap_or_default();

    frosted_surface(t, 16.0)
        .key("popover-minimap")
        .w(340.0)
        .child(popover_header("Session Minimap", (!branch_label.is_empty()).then(|| tag(&branch_label, t)), t))
        .child(hairline_h(t))
        .child(col().w_full().max_h(340.0).scroll(ScrollSpec { stick_bottom: false }).child(list))
}

// ---- 6. Customize (Global or Per-Agent) ----

fn customize_popover(s: &Pim, t: &Tokens) -> El {
    let active_agent = s.active_tab_agent_id().and_then(|id| s.agents.iter().find(|a| a.id == id).cloned());
    let editing_agent_id = match &s.customize_scope {
        CustomizeScope::Agent(id) => Some(id.clone()),
        CustomizeScope::Global => None,
    };
    let effective = s.prefs.resolve_theme(editing_agent_id.as_deref());

    let mut body = col().w_full().px(14.0).py(12.0).gap(12.0);

    // Scope switcher: Global vs This Agent (when an agent is active).
    if let Some(agent) = &active_agent {
        let ag_id = agent.id.clone();
        let is_global = s.customize_scope == CustomizeScope::Global;
        let agent_seg = row()
            .key("cust-scope-agent")
            .grow(1.0)
            .h(28.0)
            .px(8.0)
            .gap(6.0)
            .radius(8.0)
            .continuous_corners()
            .center()
            .role("radio")
            .label(agent.name.clone())
            .checked(!is_global)
            .focusable(true)
            .fill(if !is_global { t.primary.alpha(if t.dark { 0.24 } else { 0.14 }) } else { t.muted })
            .border(1.0, if !is_global { t.primary } else { t.border })
            .child(agent_avatar(s, Some(agent), &agent.name, 16.0, t))
            .child(
                text(agent.name.clone())
                    .font(font(12.0, if !is_global { 600.0 } else { 400.0 }))
                    .color(if !is_global { t.primary } else { t.foreground })
                    .truncate()
                    .shrink(),
            )
            .on_press(move |s: &mut Pim| {
                s.customize_scope = CustomizeScope::Agent(ag_id.clone());
            });
        body = body.child(
            row()
                .w_full()
                .gap(6.0)
                .child(segment_btn("cust-scope-global", "Global", is_global, t, |s| s.customize_scope = CustomizeScope::Global))
                .child(agent_seg),
        );
    }

    // Appearance: Apple Daylight vs Warm Dark.
    body = body.child(
        col().w_full().gap(6.0).child(meta("Appearance", t.muted_foreground)).child(
            row()
                .w_full()
                .gap(6.0)
                .child(segment_btn("cust-light", Appearance::Light.label(), effective.appearance == Appearance::Light, t, |s| {
                    s.set_appearance(Appearance::Light);
                }))
                .child(segment_btn("cust-dark", Appearance::Dark.label(), effective.appearance == Appearance::Dark, t, |s| {
                    s.set_appearance(Appearance::Dark);
                })),
        ),
    );

    // Accent color swatches.
    let mut swatches = row().w_full().gap(8.0).center_y();
    for accent in AccentColor::ALL {
        let selected = effective.accent == accent;
        let swatch_c = accent.color(effective.appearance.dark());
        swatches = swatches.child(
            row()
                .key(format!("cust-accent-{}", accent.id()))
                .size(26.0, 26.0)
                .radius(13.0)
                .center()
                .role("radio")
                .label(accent.label().to_string())
                .checked(selected)
                .focusable(true)
                .fill(swatch_c)
                .border(if selected { 2.5 } else { 1.0 }, if selected { t.foreground } else { Color::BLACK.alpha(0.12) })
                .on_press(move |s: &mut Pim| s.set_accent(accent)),
        );
    }
    body = body.child(col().w_full().gap(6.0).child(meta("Accent", t.muted_foreground)).child(swatches));

    // Font family.
    let mut fonts = row().w_full().gap(4.0);
    for choice in FontChoice::ALL {
        fonts = fonts.child(segment_btn(&format!("cust-font-{}", choice.id()), choice.label(), effective.font == choice, t, move |s| {
            s.set_font(choice);
        }));
    }
    body = body.child(col().w_full().gap(6.0).child(meta("Font", t.muted_foreground)).child(fonts));

    // Font size.
    let mut sizes = row().w_full().gap(4.0);
    for size in FontSizeChoice::ALL {
        sizes = sizes.child(segment_btn(&format!("cust-size-{}", size.id()), size.label(), effective.font_size == size, t, move |s| {
            s.set_font_size(size);
        }));
    }
    body = body.child(col().w_full().gap(6.0).child(meta("Text size", t.muted_foreground)).child(sizes));

    // New Tab custom background (presets + local wallpaper image path).
    if editing_agent_id.is_none() {
        let mut presets = row().w_full().gap(6.0).center_y();
        for (id, label) in Wallpaper::PRESETS {
            let wp = Wallpaper::preset(id).unwrap_or_default();
            let selected = s.prefs.wallpaper == wp;
            let (top_c, _, bot_c) = wp.gradient_stops(t.dark);
            presets = presets.child(
                el().key(format!("cust-wp-{id}"))
                    .size(36.0, 26.0)
                    .radius(8.0)
                    .continuous_corners()
                    .fill(top_c)
                    .gradient(top_c, bot_c)
                    .border(if selected { 2.0 } else { 1.0 }, if selected { t.primary } else { t.border })
                    .role("radio")
                    .label(label.to_string())
                    .help(label.to_string())
                    .checked(selected)
                    .focusable(true)
                    .on_press(move |s: &mut Pim| s.set_wallpaper(wp.clone())),
            );
        }
        let wp_input = text_input(&s.wallpaper_input, font(12.5, 400.0))
            .key("cust-wallpaper-path")
            .label("Custom wallpaper path")
            .placeholder("/path/to/wallpaper.png", t.muted_foreground)
            .color(t.foreground)
            .grow(1.0)
            .on_edit(|s: &mut Pim| &mut s.wallpaper_input)
            .on_submit(|s: &mut Pim, _| s.apply_custom_wallpaper());
        body = body.child(
            col().w_full().gap(6.0).child(meta("New Tab Background", t.muted_foreground)).child(presets).child(
                row()
                    .w_full()
                    .gap(6.0)
                    .center_y()
                    .child(row().grow(1.0).h(30.0).px(8.0).radius(8.0).center_y().fill(t.background).border(1.0, t.input).child(wp_input))
                    .child(pill("cust-wallpaper-apply", "Apply", t, |s| s.apply_custom_wallpaper()).h(30.0).px(10.0)),
            ),
        );
    } else if let Some(ag_id) = editing_agent_id {
        body = body.child(ghost("cust-agent-reset", "Reset agent overrides to Global", t, move |s| {
            s.reset_agent_customize(&ag_id);
        }));
    }

    frosted_surface(t, 16.0).key("popover-customize").w(320.0).child(popover_header("Customize", None, t)).child(hairline_h(t)).child(body)
}

fn segment_btn(key: &str, label: &str, selected: bool, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    row()
        .key(key.to_string())
        .grow(1.0)
        .h(28.0)
        .px(8.0)
        .radius(8.0)
        .continuous_corners()
        .center()
        .role("radio")
        .label(label.to_string())
        .checked(selected)
        .focusable(true)
        .fill(if selected { t.primary.alpha(if t.dark { 0.24 } else { 0.14 }) } else { t.muted })
        .border(1.0, if selected { t.primary } else { t.border })
        .child(text(label.to_string()).font(font(12.0, if selected { 600.0 } else { 400.0 })).color(if selected { t.primary } else { t.foreground }))
        .on_press(move |s: &mut Pim| on_press(s))
}

// ---- 7. User Utility & Navigation Menu ----

fn user_menu_popover(s: &Pim, t: &Tokens, compact: bool) -> El {
    let (row_h, confirm_h) = if compact { (44.0, 40.0) } else { (32.0, 26.0) };
    let name = s.account.as_ref().map(|a| a.display_name()).unwrap_or_else(|| "Signed in".into());
    let (status_label, status_color) = match s.status {
        LiveStatus::Live => ("Live", t.success),
        LiveStatus::Syncing => ("Syncing", t.primary),
        LiveStatus::Offline => ("Offline", t.destructive),
    };
    let approvals_count = s.pending_approvals().count();
    let unread_notifs = s.unread_notifications();

    let mut list = col().w_full().px(6.0).py(6.0).gap(2.0);
    for page in PageKind::ALL.into_iter().filter(|p| !(s.mobile && *p == PageKind::Outpost)) {
        let active = s.active_page() == Some(page);
        let badge = match page {
            PageKind::Approvals if approvals_count > 0 => Some(count_badge("menu-approvals-badge", approvals_count, t.warning, Color::WHITE)),
            PageKind::Notifications if unread_notifs > 0 => Some(count_badge("menu-notifications-badge", unread_notifs, t.primary, t.primary_foreground)),
            _ => None,
        };
        let mut item = row()
            .key(format!("menu-{}", page.slug()))
            .w_full()
            .h(row_h)
            .px(10.0)
            .radius(8.0)
            .continuous_corners()
            .gap(10.0)
            .center_y()
            .role("menuitem")
            .label(page.label().to_string())
            .focusable(true)
            .fill(if active { t.secondary } else { Color::TRANSPARENT })
            .hover_fill(t.secondary)
            .child(icon_el(page_icon(page), if compact { 19.0 } else { 15.0 }, if active { t.primary } else { t.muted_foreground }))
            .child(
                text(page.label().to_string())
                    .font(if compact { font(15.0, 500.0) } else { t.meta_font(if active { 500.0 } else { 400.0 }) })
                    .color(t.foreground),
            )
            .child(spacer());
        if let Some(b) = badge {
            item = item.child(b);
        }
        list = list.child(item.on_press(move |s: &mut Pim| {
            s.close_popover();
            s.open_page(page);
        }));
    }

    let signout_row: El = if s.confirm_sign_out {
        row()
            .w_full()
            .px(10.0)
            .py(6.0)
            .gap(6.0)
            .center_y()
            .child(pill("menu-signout-cancel", "Cancel", t, |s| s.confirm_sign_out = false).h(confirm_h).px(10.0))
            .child(spacer())
            .child(
                pill("menu-signout-confirm", "Sign out", t, |s| {
                    s.confirm_sign_out = false;
                    s.sign_out(None);
                })
                .h(confirm_h)
                .px(10.0),
            )
    } else {
        row()
            .key("menu-signout")
            .w_full()
            .h(row_h)
            .px(10.0)
            .gap(10.0)
            .radius(8.0)
            .continuous_corners()
            .center_y()
            .role("menuitem")
            .label("Sign out")
            .focusable(true)
            .hover_fill(t.destructive.alpha(0.12))
            .child(icon_el(LucideIcon::LogOut, if compact { 19.0 } else { 15.0 }, t.destructive))
            .child(text("Sign out".to_string()).font(if compact { font(15.0, 500.0) } else { t.meta_font(500.0) }).color(t.destructive))
            .on_press(|s: &mut Pim| s.confirm_sign_out = true)
    };

    frosted_surface(t, 16.0)
        .key("popover-user-menu")
        .w(if compact { 264.0 } else { 240.0 })
        .child(
            row().w_full().px(14.0).py(10.0).gap(10.0).center_y().child(user_avatar(&account_initial(s), 28.0, t)).child(
                col()
                    .grow(1.0)
                    .min_w(0.0)
                    .gap(1.0)
                    .child(text(name).font(t.meta_font(600.0)).color(t.foreground).truncate().shrink())
                    .child(row().gap(5.0).center_y().child(dot(6.0, status_color)).child(meta(status_label, t.muted_foreground))),
            ),
        )
        .child(hairline_h(t))
        .child(list)
        .child(hairline_h(t))
        .child(col().w_full().px(6.0).py(6.0).child(signout_row))
}
