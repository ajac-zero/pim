//! The shell on a phone, or in a window too narrow for the desktop one: a single column under an app bar, and the
//! sidebar in a drawer that the bar's menu button slides over it. The caller keeps it clear of the system bars,
//! display cutouts and the soft keyboard. What a finger presses here is at least
//! [`crate::view::composer::TOUCH`] points.

use rune::{Color, Cx, El, col, el, row, text};
use rune_kit::Kit;

use crate::state::{Pim, Popover};
use crate::tabs::TabKind;
use crate::theme::Tokens;
use crate::view::{canvas, main_pane, pip, sidebar, stage_key};
use crate::widgets::*;

const HEADER_HEIGHT: f32 = 56.0;
/// An app bar button: larger than the smallest target, as the bar has the room.
const BAR_BUTTON: f32 = 44.0;

/// The app bar and the active tab under it, in `size` points.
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
    row()
        .key(key.to_string())
        .size(BAR_BUTTON, BAR_BUTTON)
        .radius(BAR_BUTTON / 2.0)
        .center()
        .role("button")
        .label(label.to_string())
        .checked(active)
        .focusable(true)
        .fill(if active { t.secondary } else { Color::TRANSPARENT })
        .press_fill(t.secondary)
        .child(icon_el(icon, 21.0, if active { t.primary } else { t.foreground }))
        .on_press(move |s: &mut Pim| on_press(s))
}

/// Menu, what is open, and the one or two things to do with it.
fn header(s: &Pim, t: &Tokens) -> El {
    let mut menu = header_button("compact-menu", LucideIcon::Menu, "Open menu", false, t, |s| {
        s.close_popover();
        s.drawer_open = true;
    });
    // What waits behind the menu.
    if !s.unread_chats().is_empty() || s.pending_approvals().count() + s.unread_notifications() > 0 {
        menu = menu.child(el().key("compact-menu-dot").absolute(28.0, 9.0).size(9.0, 9.0).radius(4.5).fill(t.primary).border(1.5, t.background));
    }

    let title = |label: String| text(label).key("compact-title").font(font(16.5, 600.0)).color(t.foreground).truncate().shrink();
    let mut middle = row().grow(1.0).min_w(0.0).gap(10.0).px(4.0).center_y().window_drag();
    let mut actions = row().center_y();
    let compose = || header_button("compact-new-chat", LucideIcon::SquarePen, "New chat", false, t, |s| s.new_chat(None));
    match &s.tabs.active_tab().kind {
        TabKind::Chat { chat_id } => {
            let agent = s.current_agent();
            let name = agent.map(|a| a.name.as_str()).unwrap_or("Pim");
            let chat = s.session(chat_id).map(|c| c.display_title().to_string()).unwrap_or_else(|| "New chat".into());
            let running = s.chat.as_ref().is_some_and(|c| c.running());
            let under = if running { format!("{name} · working…") } else { name.to_string() };
            middle = middle.child(agent_avatar(s, agent, name, 32.0, t)).child(
                col()
                    .grow(1.0)
                    .min_w(0.0)
                    .child(title(chat))
                    .child(text(under).key("compact-subtitle").font(font(12.5, 400.0)).color(t.muted_foreground).truncate().shrink()),
            );
            // The Canvas has a button only while it is up, to get back to the chat; the menu opens it.
            if s.canvas_open() {
                actions = actions.child(header_button("hd-canvas", LucideIcon::PanelRight, "Close Canvas", true, t, |s| s.toggle_canvas()));
            }
            let menu_open = s.popover == Some(Popover::SessionInfo);
            actions = actions
                .child(compose())
                .child(header_button("tb-info", LucideIcon::MoreVertical, "Chat options", menu_open, t, |s| s.toggle_popover(Popover::SessionInfo)));
        }
        // A page says its own name, large, at the top of what scrolls; a new chat needs none.
        TabKind::NewTab | TabKind::NewChat { .. } => {}
        TabKind::Page(_) => actions = actions.child(compose()),
    }

    row()
        .key("compact-header")
        .w_full()
        .h(HEADER_HEIGHT)
        .px(6.0)
        .gap(2.0)
        .center_y()
        .fill(t.background)
        .border_sides([0.0, 0.0, 1.0, 0.0], t.border)
        .child(menu)
        .child(middle)
        .child(actions)
}

/// The sidebar over the screen, with a backdrop that closes it. `insets` are the status and navigation bars'.
pub fn drawer(s: &Pim, t: &Tokens, width: f32, insets: [f32; 4]) -> El {
    // Wide enough to read, with enough backdrop left beside it to press.
    let drawer_w = (width * 0.84).min(320.0);
    let panel = col()
        .key("drawer")
        .w(drawer_w)
        .h_full()
        .pt(insets[0])
        .pb(insets[2])
        .fill(t.frame)
        .border_sides([0.0, 1.0, 0.0, 0.0], t.border)
        .shadow(0.0, 32.0, Color::BLACK.alpha(if t.dark { 0.5 } else { 0.18 }))
        .child(sidebar::sidebar(s, t, insets[3], Some(drawer_w - insets[3])))
        // A press inside is not a press on the backdrop.
        .on_background_press(|_: &mut Pim| {});
    col()
        .key("drawer-scrim")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .fill(Color::BLACK.alpha(if t.dark { 0.55 } else { 0.32 }))
        .on_background_press(|s: &mut Pim| {
            s.close_popover();
            s.drawer_open = false;
        })
        .child(panel)
}
