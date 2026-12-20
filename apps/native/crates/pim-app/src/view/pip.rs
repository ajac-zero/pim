//! Compact, elevated, draggable frosted Picture-in-Picture (PiP) chat popup floating in the bottom-right corner
//! whenever a full-bleed Canvas / OpenUI app is open from a chat tab.

use rune::{Drag, El, Phase as DragPhase, ScrollSpec, col, el, row, text, text_input};

use crate::state::Pim;
use crate::theme::Tokens;
use crate::tree::NodeKind;
use crate::widgets::*;

pub fn pip_chat(s: &Pim, t: &Tokens, viewport: (f32, f32)) -> El {
    let (x, y) = s.pip.resolved_pos(viewport);
    let (w, h) = s.pip.size();
    let agent = s.current_agent();
    let agent_name = agent.map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    let agent_color = t.agent_for(&agent_name, agent.and_then(|a| a.color.as_deref()));
    let chat_title = s.active_chat_id().and_then(|id| s.session(id)).map(|c| c.display_title().to_string()).unwrap_or_else(|| agent_name.clone());

    let vp = viewport;
    let grabber = row()
        .key("pip-grabber")
        .w_full()
        .h(44.0)
        .px(12.0)
        .gap(8.0)
        .center_y()
        .child(agent_tile(&agent_name, agent_color, 22.0, t))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(2.0)
                .items_center()
                .child(el().w(34.0).h(4.0).radius(2.0).fill(t.muted_foreground.alpha(0.35)))
                .child(text(chat_title).font(font(12.0, 500.0)).color(t.foreground).truncate().shrink()),
        )
        .child(icon_button(
            "pip-minimize",
            if s.pip.minimized { &CHEVRON_UP } else { &CHEVRON_DOWN },
            if s.pip.minimized { "Expand chat popup" } else { "Minimize chat popup" },
            t,
            move |s| s.pip.toggle_minimized(vp),
        ))
        .child(icon_button("pip-close-canvas", &CLOSE, "Return to full chat", t, |s| s.close_canvas()))
        .on_drag(move |s: &mut Pim, d: &mut Drag, _| match d.phase {
            DragPhase::Down => s.pip.begin_drag(vp),
            DragPhase::Move => s.pip.drag_by(d.dx, d.dy, vp),
            DragPhase::Up => s.pip.end_drag(d.cancelled(), vp),
        });

    let mut popup = frosted_surface(t, 18.0).key("pip-chat").absolute(x, y).size(w, h).child(grabber);

    if s.pip.minimized {
        return popup;
    }

    // Compact recent messages list.
    let mut messages = col().w_full().px(12.0).py(10.0).gap(8.0);
    if let Some(tree) = s.active_tree() {
        let path = tree.active_path();
        let skip = path.len().saturating_sub(8);
        for node in path.into_iter().skip(skip) {
            match &node.kind {
                NodeKind::User { text: body, .. } if !body.trim().is_empty() => {
                    messages = messages.child(
                        row().w_full().justify_end().child(
                            col()
                                .max_w(240.0)
                                .px(10.0)
                                .py(7.0)
                                .radius(14.0)
                                .fill(t.bubble)
                                .child(text(pim_client::transcript::truncate(body, 180)).font(font(12.5, 400.0)).color(t.bubble_foreground).wrap()),
                        ),
                    );
                }
                NodeKind::Assistant { text: body, .. } if !body.trim().is_empty() => {
                    messages = messages.child(
                        row()
                            .w_full()
                            .items_start()
                            .gap(6.0)
                            .child(agent_tile(&agent_name, agent_color, 18.0, t))
                            .child(text(pim_client::transcript::truncate(body, 200)).font(font(12.5, 400.0)).color(t.foreground).wrap().shrink()),
                    );
                }
                NodeKind::Compaction { summary, .. } => {
                    messages = messages.child(meta(&format!("Compacted: {summary}"), t.muted_foreground));
                }
                _ => {}
            }
        }
    } else {
        messages = messages.child(meta("Chat messages will appear here.", t.muted_foreground));
    }

    let has_text = !s.pip.input.text.trim().is_empty();
    let input = text_input(&s.pip.input, font(13.0, 400.0))
        .key("pip-input")
        .label("Quick chat message")
        .placeholder(format!("Message {agent_name}…"), t.muted_foreground)
        .color(t.foreground)
        .grow(1.0)
        .on_edit(|s: &mut Pim| &mut s.pip.input)
        .on_submit(|s: &mut Pim, tx| s.send_pip(tx));

    let mut send_btn = row()
        .key("pip-send")
        .size(26.0, 26.0)
        .radius(13.0)
        .center()
        .role("button")
        .label("Send")
        .fill(if has_text { t.primary } else { t.secondary })
        .child(icon_el(&SEND, 13.0, if has_text { t.primary_foreground } else { t.muted_foreground }));
    if has_text {
        send_btn = send_btn.focusable(true).on_press(|s: &mut Pim, tx: &mut rune::Tx| s.send_pip(tx));
    }

    let footer = row()
        .w_full()
        .h(44.0)
        .px(10.0)
        .gap(6.0)
        .center_y()
        .child(row().grow(1.0).h(30.0).px(10.0).radius(15.0).center_y().fill(t.background).border(1.0, t.input).child(input))
        .child(send_btn);

    popup = popup
        .child(hairline_h(t))
        .child(col().key("pip-messages").w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(messages))
        .child(hairline_h(t))
        .child(footer);

    popup
}
