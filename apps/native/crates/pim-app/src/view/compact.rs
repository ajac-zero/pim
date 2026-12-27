//! The shell on a phone, or in a window too narrow for the desktop one: a single column under a short header, and the
//! sidebar in a drawer that the header's menu button slides over it. The caller keeps it clear of the system bars,
//! display cutouts and the soft keyboard. What a finger presses here is at least [`TOUCH`] points.

use rune::{Color, Cx, El, col, el, row, text};
use rune_kit::Kit;

use crate::state::Pim;
use crate::tabs::TabKind;
use crate::theme::Tokens;
use crate::view::composer::TOUCH;
use crate::view::{canvas, main_pane, pip, sidebar, stage_key};
use crate::widgets::*;

const HEADER_HEIGHT: f32 = 52.0;

/// The header and the active tab under it, in `size` points.
pub fn shell(s: &Pim, t: &Tokens, k: &Kit, size: (f32, f32), cx: &mut Cx<Pim>, layer: &mut Vec<El>) -> El {
    let stage_size = (size.0, size.1 - HEADER_HEIGHT);
    let stage = if s.canvas_open() { canvas::canvas(s, t, k, size.0, true, layer, cx) } else { main_pane(s, t, k, stage_size, true, layer) };
    let mut shell = col()
        .key("compact-shell")
        .w_full()
        .h_full()
        .min_h(0.0)
        .fill(t.background)
        .child(header(s, t))
        .child(col().key(stage_key(s)).w_full().grow(1.0).min_h(0.0).child(stage));
    // There is no floating chat over the Canvas here: it would cover the app. The header's Canvas button goes back.
    if s.canvas_open() && s.standalone_canvas {
        shell = shell.child(pip::standalone_app_pip(s, t, size));
    }
    shell
}

fn header_button(key: &str, icon: LucideIcon, label: &str, active: bool, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    toolbar_icon_button(key, icon, label, active, t, on_press).size(TOUCH, TOUCH)
}

/// Menu, what is open, and the one or two things to do with it.
fn header(s: &Pim, t: &Tokens) -> El {
    let mut menu = header_button("compact-menu", LucideIcon::PanelLeft, "Open menu", false, t, |s| {
        s.close_popover();
        s.drawer_open = true;
    });
    // What waits behind the menu.
    if !s.unread_chats().is_empty() || s.pending_approvals().count() + s.unread_notifications() > 0 {
        menu = menu.child(el().key("compact-menu-dot").absolute(26.0, 8.0).size(8.0, 8.0).radius(4.0).fill(t.primary).border(1.0, t.frame));
    }

    let title = |label: String| text(label).key("compact-title").font(font(15.5, 600.0)).color(t.foreground).truncate().shrink();
    let mut middle = row().grow(1.0).min_w(0.0).gap(8.0).px(4.0).center_y().window_drag();
    let mut actions = row().gap(2.0).center_y();
    match &s.tabs.active_tab().kind {
        TabKind::Chat { chat_id } => {
            let agent = s.current_agent();
            let name = agent.map(|a| a.name.as_str()).unwrap_or("Pim");
            let chat = s.session(chat_id).map(|c| c.display_title().to_string()).unwrap_or_else(|| "New chat".into());
            middle = middle.child(agent_avatar(s, agent, name, 24.0, t)).child(title(chat));
            let open = s.canvas_open();
            actions = actions
                .child(header_button("hd-canvas", LucideIcon::PanelRight, if open { "Close Canvas" } else { "Open Canvas" }, open, t, |s| s.toggle_canvas()))
                .child(header_button("tb-info", LucideIcon::Info, "Session info", s.popover == Some(crate::state::Popover::SessionInfo), t, |s| {
                    s.toggle_popover(crate::state::Popover::SessionInfo)
                }));
        }
        kind => {
            if matches!(kind, TabKind::NewTab | TabKind::NewChat { .. }) {
                middle = middle.child(title("New chat".into()));
            } else {
                middle = middle.child(crate::icons::pim_logo_el(13.0));
                actions = actions.child(header_button("compact-new-chat", LucideIcon::Plus, "New chat", false, t, |s| s.new_chat(None)));
            }
        }
    }

    row()
        .key("compact-header")
        .w_full()
        .h(HEADER_HEIGHT)
        .px(6.0)
        .gap(4.0)
        .center_y()
        .fill(t.frame)
        .border_sides([0.0, 0.0, 1.0, 0.0], t.border)
        .child(menu)
        .child(middle)
        .child(actions)
}

/// The sidebar over the screen, with a backdrop that closes it. `insets` are the status and navigation bars'.
pub fn drawer(s: &Pim, t: &Tokens, width: f32, insets: [f32; 4]) -> El {
    let drawer_w = (width - 56.0).min(320.0);
    let panel = col()
        .key("drawer")
        .w(drawer_w)
        .h_full()
        .pt(insets[0])
        .pb(insets[2])
        .fill(t.frame)
        .shadow(0.0, 24.0, t.shadow_color)
        .child(sidebar::sidebar(s, t, insets[3], Some(drawer_w - insets[3])))
        // A press inside is not a press on the backdrop.
        .on_background_press(|_: &mut Pim| {});
    col()
        .key("drawer-scrim")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .fill(Color::BLACK.alpha(0.4))
        .on_background_press(|s: &mut Pim| {
            s.close_popover();
            s.drawer_open = false;
        })
        .child(panel)
}
