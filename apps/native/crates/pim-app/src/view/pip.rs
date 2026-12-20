//! The floating Liquid Glass popup chat (PiP) in the bottom-right corner over the full-screen Canvas: a compact agent
//! header (drag it to move the card), minimize-to-pill and expand-to-chat buttons, the conversation's recent messages
//! in a scrollable list, and an inline reply bar.

use rune::{Drag, El, Phase as DragPhase, ScrollSpec, col, el, row, text, text_input};

use crate::state::Pim;
use crate::theme::Tokens;
use crate::tree::NodeKind;
use crate::widgets::*;

/// How many of the latest messages the card keeps in its scrollable list.
const RECENT_MESSAGES: usize = 24;

pub fn pip_chat(s: &Pim, t: &Tokens, viewport: (f32, f32)) -> El {
    let (x, y) = s.pip.resolved_pos(viewport);
    let (w, h) = s.pip.size();
    let agent = s.current_agent();
    let agent_name = agent.map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    let chat_title = s.active_chat_id().and_then(|id| s.session(id)).map(|c| c.display_title().to_string()).unwrap_or_else(|| agent_name.clone());
    let minimized = s.pip.minimized;

    let vp = viewport;
    let mut header = row()
        .key("pip-grabber")
        .w_full()
        .h(if minimized { h } else { 48.0 })
        .px(12.0)
        .gap(8.0)
        .center_y()
        .child(agent_avatar(s, agent, &agent_name, 24.0, t))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(1.0)
                .child(text(agent_name.clone()).font(font(12.5, 600.0)).color(t.foreground).truncate().shrink())
                .child(text(chat_title).font(font(11.0, 400.0)).color(t.muted_foreground).truncate().shrink()),
        )
        .child(icon_button(
            "pip-minimize",
            if minimized { LucideIcon::Maximize2 } else { LucideIcon::ChevronDown },
            if minimized { "Restore popup chat" } else { "Minimize to pill" },
            t,
            move |s| s.pip.toggle_minimized(vp),
        ));
    if !minimized {
        header = header.child(icon_button("pip-expand", LucideIcon::Maximize2, "Expand to chat", t, |s| s.close_canvas()));
    }
    header = header.on_drag(move |s: &mut Pim, d: &mut Drag, _| match d.phase {
        DragPhase::Down => s.pip.begin_drag(vp),
        DragPhase::Move => s.pip.drag_by(d.dx, d.dy, vp),
        DragPhase::Up => s.pip.end_drag(d.cancelled(), vp),
    });

    let radius = if minimized { h / 2.0 } else { 22.0 };
    let mut card = glass(col(), t, radius, Glass::Float).key("pip-chat").absolute(x, y).size(w, h).child(header);
    if minimized {
        return card;
    }

    // The recent conversation, as plain messages: soft slate bubbles for you, calm text for the agent.
    let mut messages = col().w_full().px(14.0).py(12.0).gap(10.0);
    let mut shown = 0;
    if let Some(tree) = s.active_tree() {
        let path = tree.active_path();
        let skip = path.len().saturating_sub(RECENT_MESSAGES);
        for node in path.into_iter().skip(skip) {
            match &node.kind {
                NodeKind::User { text: body, .. } if !body.trim().is_empty() => {
                    shown += 1;
                    messages = messages.child(
                        row().w_full().justify_end().child(
                            col()
                                .max_w(250.0)
                                .px(11.0)
                                .py(7.0)
                                .radius(15.0)
                                .continuous_corners()
                                .fill(t.bubble)
                                .child(text(pim_client::transcript::truncate(body, 600)).font(font(12.5, 400.0)).color(t.bubble_foreground).wrap().selectable(true)),
                        ),
                    );
                }
                NodeKind::Assistant { text: body, .. } if !body.trim().is_empty() => {
                    shown += 1;
                    messages = messages.child(
                        row().w_full().items_start().gap(7.0).child(agent_avatar(s, agent, &agent_name, 18.0, t)).child(
                            text(pim_client::transcript::truncate(body, 1200)).font(font(12.5, 400.0)).color(t.foreground).wrap().selectable(true).shrink(),
                        ),
                    );
                }
                NodeKind::Compaction { summary, .. } => {
                    shown += 1;
                    messages = messages.child(meta(&format!("Compacted: {summary}"), t.muted_foreground));
                }
                _ => {}
            }
        }
    }
    if shown == 0 {
        messages = messages.child(meta("Messages will appear here.", t.muted_foreground));
    }

    let has_text = !s.pip.input.text.trim().is_empty();
    let input = text_input(&s.pip.input, font(13.0, 400.0))
        .key("pip-input")
        .label("Reply")
        .placeholder(format!("Reply to {agent_name}…"), t.muted_foreground)
        .color(t.foreground)
        .grow(1.0)
        .on_edit(|s: &mut Pim| &mut s.pip.input)
        .on_submit(|s: &mut Pim, tx| s.send_pip(tx));

    let mut send_btn = row()
        .key("pip-send")
        .size(28.0, 28.0)
        .radius(14.0)
        .center()
        .role("button")
        .label("Send")
        .fill(if has_text { t.primary } else { t.secondary })
        .child(icon_el(LucideIcon::ArrowUp, 14.0, if has_text { t.primary_foreground } else { t.muted_foreground }));
    if has_text {
        send_btn = send_btn.focusable(true).hover_brightness(1.06).on_press(|s: &mut Pim, tx: &mut rune::Tx| s.send_pip(tx));
    }

    let reply_bar = row()
        .key("pip-reply-bar")
        .w_full()
        .px(10.0)
        .py(10.0)
        .child(
            row()
                .grow(1.0)
                .h(36.0)
                .pl(14.0)
                .pr(4.0)
                .gap(6.0)
                .radius(18.0)
                .continuous_corners()
                .center_y()
                .fill(t.surface.alpha(if t.dark { 0.5 } else { 0.8 }))
                .border(1.0, t.border)
                .child(input)
                .child(send_btn),
        );

    card = card
        .child(el().w_full().h(1.0).fill(t.border))
        .child(col().key("pip-messages").w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: true }).child(messages))
        .child(reply_bar);
    card
}
