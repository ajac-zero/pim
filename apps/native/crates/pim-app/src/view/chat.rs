use std::collections::HashMap;

use pim_client::model::Approval;
use pim_client::transcript::{Block, FenceKind, ImageSource, markdown_image_urls, ui_block_ids};
use rune::{El, ScrollSpec, col, row, spacer, text, text_input};
use rune_kit::{Kit, Markdown, MarkdownStyle, Spinner};

use crate::images::{fit, inline_key};
use crate::state::Pim;
use crate::theme::Tokens;
use crate::tree::{ActivitySummary, NodeKind};
use crate::widgets::*;

pub const MAX_WIDTH: f32 = 760.0;

pub fn chat_pane(s: &Pim, t: &Tokens, k: &Kit, leading_inset: f32, layer: &mut Vec<El>) -> El {
    let header = chat_header(s, t, leading_inset);
    let thread = transcript(s, t, k, layer);
    let composer_el = composer_bar(s, t, k);
    col()
        .key("chat-pane")
        .w_full()
        .h_full()
        .min_h(0.0)
        .fill(t.background)
        .child(header)
        .child(hairline_h(t))
        .child(thread)
        .child(hairline_h(t))
        .child(composer_el)
}

fn chat_header(s: &Pim, t: &Tokens, leading_inset: f32) -> El {
    let active = s.tabs.active_tab();
    let is_chat = matches!(active.kind, crate::tabs::TabKind::Chat { .. } | crate::tabs::TabKind::NewChat { .. });
    let title = if is_chat {
        s.active_chat_id().and_then(|id| s.session(id)).map(|sess| sess.display_title().to_string()).unwrap_or_else(|| "New chat".into())
    } else {
        "Pim".into()
    };
    let agent = s.current_agent();
    let agent_name = agent.map(|a| a.name.as_str()).unwrap_or("Pim");
    let mut left = row().grow(1.0).min_w(0.0).gap(8.0).center_y().pl(leading_inset);
    if s.sidebar_collapsed {
        left = left.child(icon_button("expand-sidebar", LucideIcon::PanelLeft, "Expand sidebar", t, |s| s.toggle_sidebar()));
    }
    if is_chat {
        left = left.child(agent_avatar(s, agent, agent_name, 28.0, t)).child(text(title).font(t.body_font(600.0)).color(t.foreground).truncate());
    } else {
        left = left.child(text(title).font(t.title_font(600.0)).color(t.foreground));
    }
    let mut right = row().gap(6.0).center_y();
    if is_chat {
        right = right.child(icon_button("open-canvas", LucideIcon::Folder, "Open files", t, |s| s.toggle_canvas())).child(icon_button(
            "new-chat-header",
            LucideIcon::Plus,
            "New chat",
            t,
            |s| s.new_chat(None),
        ));
    }
    row().key("chat-header").w_full().h(52.0).px(12.0).gap(8.0).center_y().fill(t.background).child(left).child(right)
}

fn transcript(s: &Pim, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let Some(chat) = &s.chat else {
        if matches!(s.tabs.active_tab().kind, crate::tabs::TabKind::NewChat { .. }) {
            return new_chat_empty(s, t);
        }
        return col().w_full().grow(1.0).center().child(meta("Loading…", t.muted_foreground));
    };
    let tree = s.active_tree();
    let style = markdown_style(t, k);
    let mut column = col().w_full().py(16.0).gap(18.0);
    if let Some(tree) = tree {
        let path = tree.active_path();
        if path.is_empty() && !chat.running() {
            column = column.child(col().w_full().py(40.0).center().gap(12.0).child(meta("No messages yet", t.muted_foreground)));
        }
        for node in path {
            column = column.child(linear_node(s, tree, node, t, k, &style, layer));
        }
        if let Some(act) = &tree.trailing_activity {
            column = column.child(activity(s, act, t, k));
        }
    }
    for queued in &chat.queue {
        column = column
            .child(row().w_full().justify_end().child(meta(&format!("Queued: {}", pim_client::transcript::truncate(&queued.text(), 80)), t.muted_foreground)));
    }
    if let Some(chat_id) = s.active_chat_id() {
        for approval in s.approvals_for(chat_id) {
            column = column.child(approval_card(s, approval, t));
        }
    }
    if chat.can_retry() {
        column = column.child(row().w_full().gap(10.0).center_y().child(meta("The model could not answer.", t.muted_foreground)).child(pill(
            "retry",
            "Try again",
            t,
            |s| s.retry_chat(),
        )));
    }
    let has_running = tree.is_some_and(|tr| tr.trailing_activity.as_ref().is_some_and(|a| a.running))
        || tree.is_some_and(|tr| tr.active_path().last().is_some_and(|n| matches!(n.kind, NodeKind::Assistant { streaming: true, .. })));
    if chat.running() && !has_running {
        column = column.child(working(t, k));
    }
    column = column.child(col().h(12.0));
    // centered reading column 760px, with auto-scroll
    let centered = col().w_full().max_w(MAX_WIDTH).px(20.0).child(column);
    col().key("thread").w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: true }).child(row().w_full().justify_center().child(centered))
}

fn linear_node(
    s: &Pim,
    tree: &crate::tree::ConversationTree,
    node: &crate::tree::TreeNode,
    t: &Tokens,
    k: &Kit,
    style: &MarkdownStyle,
    layer: &mut Vec<El>,
) -> El {
    render_node_body(s, node, MAX_WIDTH - 40.0, t, k, style, layer)
}

fn render_node_body(s: &Pim, node: &crate::tree::TreeNode, content_max_w: f32, t: &Tokens, k: &Kit, style: &MarkdownStyle, layer: &mut Vec<El>) -> El {
    match &node.kind {
        NodeKind::User { text: body, images, sources } => {
            let mut bubble = col().key(format!("user-{}", node.id)).max_w(520.0).px(16.0).py(11.0).radius(20.0).continuous_corners().gap(6.0).fill(t.bubble);
            if !body.trim().is_empty() {
                bubble = bubble.child(text(body.clone()).font(t.body_font(400.0)).color(t.bubble_foreground).wrap().selectable(true));
            }
            for (n, source) in sources.iter().enumerate() {
                let key = match source {
                    ImageSource::Url(url) => url.clone(),
                    ImageSource::Inline { .. } => inline_key(&node.id, n),
                };
                bubble = bubble.child(image_el(s, &key, format!("user-image-{}-{n}", node.id), 340.0, 260.0, t));
            }
            if *images > sources.len() {
                bubble = bubble.child(meta(
                    &format!("{} image{}", *images - sources.len(), if *images - sources.len() == 1 { "" } else { "s" }),
                    t.bubble_foreground.alpha(0.75),
                ));
            }
            row().key(format!("row-user-{}", node.id)).w_full().justify_end().items_end().gap(10.0).child(bubble).child(user_avatar(
                &account_initial(s),
                28.0,
                t,
            ))
        }
        NodeKind::System { text: line } => row().key(format!("system-{}", node.id)).w_full().justify_center().child(meta(line, t.muted_foreground).wrap()),
        NodeKind::Compaction { summary, compacted_turns, server_synced } => row()
            .key(format!("compaction-{}", node.id))
            .w_full()
            .gap(10.0)
            .center_y()
            .child(col().grow(1.0).h(1.0).fill(t.border))
            .child(
                row()
                    .px(12.0)
                    .py(6.0)
                    .radius(14.0)
                    .gap(8.0)
                    .center_y()
                    .fill(t.warning.alpha(if t.dark { 0.16 } else { 0.12 }))
                    .child(text(format!("{summary} · {compacted_turns}t")).font(font(12.0, 500.0)).color(t.foreground)),
            )
            .child(col().grow(1.0).h(1.0).fill(t.border)),
        NodeKind::Assistant { text: whole, blocks, sources: attached_images, error, streaming, cost_usd, activity: act } => {
            let agent = s.current_agent();
            let agent_name = agent.map(|a| a.name.as_str()).unwrap_or("Pim");
            let message_id = node.id.clone();
            let sources: Vec<&str> = blocks
                .iter()
                .filter_map(|b| match b {
                    Block::Fence { kind: FenceKind::Ui, source, .. } => Some(source.as_str()),
                    _ => None,
                })
                .collect();
            let mut ids = ui_block_ids(&sources).into_iter();
            let mut content = col().key(format!("assistant-{}", node.id)).grow(1.0).min_w(0.0).gap(10.0);
            if let Some(act_summary) = act {
                content = content.child(activity(s, act_summary, t, k));
            }
            for (n, block) in blocks.iter().enumerate() {
                content = content.child(match block {
                    Block::Markdown(src) => markdown_el(s, src, format!("md-{}-{n}", node.id), *streaming && n + 1 == blocks.len(), content_max_w, t, style),
                    Block::Fence { kind: FenceKind::Ui, source, open, .. } => {
                        let block_id = ids.next().unwrap_or_default();
                        ui_block(s, &crate::state::ui_key(&message_id, &block_id), source, *open, t, k, layer)
                    }
                    Block::Fence { kind: FenceKind::Gallery, source, open, .. } => gallery(s, source, *open, n, content_max_w, t),
                    Block::Fence { kind: kind @ (FenceKind::Cards | FenceKind::Videos), source, open, .. } => {
                        cards(s, source, *open, *kind, n, content_max_w, t)
                    }
                    Block::Fence { language, source, .. } => {
                        let copied = source.clone();
                        col()
                            .key(format!("code-{}-{n}", node.id))
                            .w_full()
                            .gap(2.0)
                            .child(
                                row()
                                    .w_full()
                                    .justify_end()
                                    .child(ghost(&format!("copy-code-{}-{n}", node.id), "Copy", t, move |s| s.pending_copy = Some(copied.clone()))),
                            )
                            .child(markdown_el(s, &format!("```{language}\n{source}\n```"), format!("md-code-{}-{n}", node.id), false, content_max_w, t, style))
                    }
                });
            }
            for (n, source) in attached_images.iter().enumerate() {
                let key = match source {
                    ImageSource::Url(url) => url.clone(),
                    ImageSource::Inline { .. } => inline_key(&node.id, n),
                };
                content = content.child(image_el(s, &key, format!("assistant-image-{}-{n}", node.id), content_max_w, 420.0, t));
            }
            if let Some(err) = error {
                content = content.child(text(err.clone()).font(t.meta_font(400.0)).color(t.destructive).wrap());
            }
            row().w_full().items_start().gap(12.0).child(col().pt(2.0).child(agent_avatar(s, agent, agent_name, 28.0, t))).child(content)
        }
    }
}

fn new_chat_empty(s: &Pim, t: &Tokens) -> El {
    let agent = s.current_agent();
    let name = agent.map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    let color = t.agent_for(&name, agent.and_then(|a| a.color.as_deref()));
    col()
        .w_full()
        .grow(1.0)
        .center()
        .gap(12.0)
        .px(28.0)
        .child(agent_avatar(s, agent, &name, 56.0, t).shadow(6.0, 18.0, color.alpha(0.24)))
        .child(text(format!("Chat with {name}")).font(t.title_font(600.0)).color(t.foreground))
        .child(meta("Start a new conversation", t.muted_foreground))
}

fn working(t: &Tokens, k: &Kit) -> El {
    row()
        .h(24.0)
        .gap(8.0)
        .center_y()
        .child(Spinner::new().size(14.0).color(t.muted_foreground).essential(true).build(k))
        .child(meta("Working…", t.muted_foreground))
}

pub fn markdown_style(t: &Tokens, k: &Kit) -> MarkdownStyle {
    MarkdownStyle::from_kit(k).link(t.link)
}

pub(super) fn markdown_el(s: &Pim, src: &str, key: String, streaming: bool, max_w: f32, t: &Tokens, style: &MarkdownStyle) -> El {
    let mut ready_images: HashMap<String, rune::Image> = HashMap::new();
    for url in markdown_image_urls(src) {
        if let Some(img) = s.images.rune_image(&url) {
            ready_images.insert(url, img);
        }
    }
    let img_max_w = max_w.max(200.0);
    Markdown::new(src.to_string()).key(key).max_w(img_max_w).images(ready_images).style(style.clone()).build()
}

fn composer_bar(s: &Pim, t: &Tokens, k: &Kit) -> El {
    let running = s.active_chat_id().is_some() && s.chat.as_ref().is_some_and(|c| c.running());
    let has_text = !s.composer.text.trim().is_empty();
    // centered composer card
    let input = text_input(&s.composer, t.body_font(400.0))
        .key("composer-input")
        .label("Message".into())
        .placeholder("Send a message…".into(), t.muted_foreground)
        .color(t.foreground)
        .w_full()
        .min_h(44.0)
        .max_h(160.0)
        .on_edit(|s: &mut Pim| &mut s.composer)
        .on_submit(|s: &mut Pim, tx| s.send(tx));
    let send_label = if running && !has_text { "Stop" } else { "Send" };
    let mut btn = row()
        .key("composer-send")
        .size(32.0, 32.0)
        .radius(16.0)
        .center()
        .role("button")
        .label(send_label.into())
        .fill(if has_text || running { t.primary } else { t.secondary })
        .child(icon_el(
            if running && !has_text { LucideIcon::Square } else { LucideIcon::ArrowUp },
            16.0,
            if has_text || running { t.primary_foreground } else { t.muted_foreground },
        ));
    if has_text {
        btn = btn.focusable(true).on_press(|s: &mut Pim, tx: &mut rune::Tx| s.send(tx));
    } else if running {
        btn = btn.focusable(true).on_press(|s: &mut Pim| s.abort());
    }
    let controls =
        row().w_full().gap(8.0).center_y().child(icon_button("composer-attach", LucideIcon::Paperclip, "Attach", t, |_| {})).child(spacer()).child(btn);
    let card = col()
        .w_full()
        .max_w(MAX_WIDTH)
        .px(12.0)
        .py(10.0)
        .gap(8.0)
        .radius(16.0)
        .fill(t.surface)
        .border(1.0, t.border)
        .shadow(4.0, 12.0, t.shadow_color)
        .child(input)
        .child(controls);
    col().key("composer").w_full().px(12.0).py(12.0).child(row().w_full().justify_center().child(card))
}

// Re-export helpers from original widgets for images etc.
use crate::widgets::{activity, approval_card, cards, gallery, image_el, ui_block};
