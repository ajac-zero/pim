//! The floating popup chat (PiP) in the bottom-right corner over the full-screen Canvas: a compact agent
//! header (drag it to move the card), minimize-to-pill and expand-to-chat buttons, the conversation's recent
//! messages in a scrollable list (with full Markdown, code blocks, OpenUI, and clickable images), and an
//! inline reply bar.

use pim_client::transcript::ImageSource;
use rune::{Drag, El, Phase as DragPhase, ScrollSpec, col, el, row, text, text_input};
use rune_kit::Kit;

use crate::images::inline_key;
use crate::state::Pim;
use crate::theme::Tokens;
use crate::tree::NodeKind;
use crate::view::chat::{activity, image_el, markdown_style, queued_line, render_assistant_blocks, strip_upload_links};
use crate::widgets::*;

/// How many of the latest messages the card keeps in its scrollable list.
const RECENT_MESSAGES: usize = 24;

pub fn pip_chat(s: &Pim, t: &Tokens, k: &Kit, viewport: (f32, f32), layer: &mut Vec<El>) -> El {
    let (x, y) = s.pip.resolved_pos(viewport);
    let (w, h) = s.pip.size();
    let agent = s.current_agent();
    let agent_name = agent.map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    let is_new_chat = s.active_chat_id().is_none();
    let chat_title = s
        .active_chat_id()
        .and_then(|id| s.session(id))
        .map(|c| c.display_title().to_string())
        .unwrap_or_else(|| "New chat".into());
    let minimized = s.pip.minimized;

    let vp = viewport;
    let mut header = row()
        .key("pip-grabber")
        .w_full()
        .h(if minimized { h } else { 46.0 })
        .px(12.0)
        .gap(8.0)
        .center_y()
        .child(agent_avatar(s, agent, &agent_name, 24.0, t))
        .child(
            text(chat_title)
                .font(font(13.0, 600.0))
                .color(t.foreground)
                .grow(1.0)
                .min_w(0.0)
                .truncate()
                .shrink(),
        )
        .child(icon_button(
            "pip-minimize",
            if minimized { LucideIcon::Maximize2 } else { LucideIcon::Minimize2 },
            if minimized { "Restore popup chat" } else { "Minimize to pill" },
            t,
            move |s| {
                if is_new_chat && !minimized {
                    s.standalone_canvas = true;
                    s.pip.minimized = false;
                } else {
                    s.pip.toggle_minimized(vp);
                }
            },
        ));
    if !minimized {
        header = header.child(icon_button("pip-expand", LucideIcon::MessageSquare, "Switch to chat view", t, |s| s.close_canvas()));
    }
    header = header.on_drag(move |s: &mut Pim, d: &mut Drag, _| match d.phase {
        DragPhase::Down => s.pip.begin_drag(vp),
        DragPhase::Move => s.pip.drag_by(d.dx, d.dy, vp),
        DragPhase::Up => s.pip.end_drag(d.cancelled(), vp),
    });

    let radius = if minimized { h / 2.0 } else { 16.0 };
    let mut card = col()
        .key("pip-chat")
        .absolute(x, y)
        .size(w, h)
        .radius(radius)
        .continuous_corners()
        .fill(t.background)
        .border(1.0, t.card_border)
        .shadow(6.0, 24.0, t.shadow_color)
        .child(header);
    if minimized {
        return card;
    }

    let md_style = markdown_style(t, k);
    let content_max_w = (w - 28.0).max(160.0);
    let user_max_w = (w - 64.0).max(180.0);

    let mut messages = col().w_full().px(14.0).py(12.0).gap(12.0);
    let mut shown = 0;
    if let Some(tree) = s.active_tree() {
        let path = tree.active_path();
        let skip = path.len().saturating_sub(RECENT_MESSAGES);
        for node in path.into_iter().skip(skip) {
            match &node.kind {
                NodeKind::User { text: body, sources, .. } => {
                    let display = strip_upload_links(body);
                    if display.trim().is_empty() && sources.is_empty() {
                        continue;
                    }
                    shown += 1;
                    let mut bubble = col()
                        .max_w(user_max_w)
                        .px(11.0)
                        .py(7.0)
                        .gap(6.0)
                        .radius(14.0)
                        .continuous_corners()
                        .fill(t.bubble);
                    if !display.trim().is_empty() {
                        bubble = bubble.child(
                            text(display)
                                .font(font(12.5, 400.0))
                                .color(t.bubble_foreground)
                                .wrap()
                                .selectable(true),
                        );
                    }
                    for (n, source) in sources.iter().enumerate() {
                        let key = match source {
                            ImageSource::Url(url) => url.clone(),
                            ImageSource::Inline { .. } => inline_key(&node.id, n),
                        };
                        bubble = bubble.child(image_el(
                            s,
                            &key,
                            format!("pip-user-image-{}-{n}", node.id),
                            (user_max_w - 22.0).max(120.0),
                            180.0,
                            t,
                        ));
                    }
                    messages = messages.child(row().w_full().justify_end().child(bubble));
                }
                NodeKind::Assistant { text: body, blocks, error, streaming, activity: act, .. } => {
                    if body.trim().is_empty() && blocks.is_empty() && error.is_none() {
                        continue;
                    }
                    shown += 1;
                    let mut body_col = col().key(format!("pip-assistant-{}", node.id)).grow(1.0).min_w(0.0).gap(6.0);
                    if let Some(act) = act {
                        body_col = body_col.child(activity(s, act, "pip-", content_max_w, t));
                    }
                    let rendered = render_assistant_blocks(
                        s,
                        body_col,
                        &node.id,
                        "pip-",
                        blocks,
                        error.as_deref(),
                        *streaming,
                        content_max_w,
                        220.0,
                        t,
                        k,
                        &md_style,
                        layer,
                    );
                    messages = messages.child(rendered.w_full());
                }
                NodeKind::Compaction { summary, .. } => {
                    shown += 1;
                    messages = messages.child(meta(&format!("Compacted: {summary}"), t.muted_foreground).w_full().truncate());
                }
                _ => {}
            }
        }
        if let Some(act) = &tree.trailing_activity {
            messages = messages.child(activity(s, act, "pip-", content_max_w, t));
        }
    }
    let _ = shown;
    for queued in s.chat.iter().flat_map(|chat| &chat.queue) {
        let (steer, cancel) = (queued.id, queued.id);
        messages = messages.child(
            col()
                .key(format!("pip-queued-{}", queued.id))
                .w_full()
                .gap(2.0)
                .items_end()
                .child(meta(&queued_line(queued), t.muted_foreground).wrap().wrap_anywhere())
                .child(row().gap(4.0).child(ghost(&format!("pip-queued-steer-{}", queued.id), "Send now", t, move |s| s.steer_queued(steer))).child(ghost(
                    &format!("pip-queued-cancel-{}", queued.id),
                    "Cancel",
                    t,
                    move |s| s.cancel_queued(cancel),
                ))),
        );
    }

    let has_text = !s.pip.input.text.trim().is_empty();
    let input = text_input(&s.pip.input, font(13.0, 400.0))
        .key("pip-input")
        .label("Reply")
        .placeholder(if is_new_chat { format!("Ask {agent_name}…") } else { format!("Reply to {agent_name}…") }, t.muted_foreground)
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
        .fill(if has_text { t.foreground } else { t.secondary })
        .child(icon_el(
            LucideIcon::ArrowUp,
            14.0,
            if has_text { t.background } else { t.muted_foreground },
        ));
    if has_text {
        send_btn = send_btn
            .focusable(true)
            .hover_brightness(1.06)
            .on_press(|s: &mut Pim, tx: &mut rune::Tx| s.send_pip(tx));
    }

    let reply_bar = row().key("pip-reply-bar").w_full().px(10.0).py(10.0).child(
        row()
            .grow(1.0)
            .h(36.0)
            .pl(14.0)
            .pr(4.0)
            .gap(6.0)
            .radius(18.0)
            .continuous_corners()
            .center_y()
            .fill(t.surface)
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

/// Floating bottom-right action pill when an OpenUI app is opened standalone from the Apps tab:
/// instead of surfacing an unrelated previous chat, offers a fresh chat with the app's author agent.
pub fn standalone_app_pip(s: &Pim, t: &Tokens, viewport: (f32, f32)) -> El {
    let path = s.canvas.file.as_ref().map(|f| f.path.clone()).unwrap_or_default();
    let author = s.app_author_agent(&path);
    let author_name = author.map(|a| a.name.clone()).unwrap_or_else(|| "Groves".into());
    let w = 82.0f32;
    let h = 44.0f32;
    let x = (viewport.0 - w - 20.0).max(16.0);
    let y = (viewport.1 - h - 20.0).max(56.0);
    let open_p = path.clone();
    row()
        .key("pip-standalone-new-chat")
        .absolute(x, y)
        .size(w, h)
        .px(9.0)
        .gap(8.0)
        .center()
        .radius(22.0)
        .continuous_corners()
        .fill(t.background)
        .border(1.0, t.card_border)
        .shadow(6.0, 24.0, t.shadow_color)
        .role("button")
        .label(format!("New chat with {author_name}"))
        .on_press(move |s: &mut Pim| s.start_new_chat_for_app(&open_p))
        .child(agent_avatar(s, author, &author_name, 26.0, t))
        .child(
            row()
                .size(26.0, 26.0)
                .radius(13.0)
                .center()
                .fill(t.foreground)
                .child(icon_el(LucideIcon::Plus, 13.0, t.background)),
        )
}
