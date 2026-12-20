//! Chat Canvas:
//! - No persistent bottom prompt bar by default; full vertical breathing room for reading.
//! - Right-aligned sky-blue (Daylight) / Apple-blue (Warm Dark) user bubbles with circular user avatar on the right.
//! - Full-width unbubbled editorial assistant responses with circular agent badge on the left.
//! - Per-message action row under each assistant response: Reply, Retry, Compact, Copy, and subtle cost badge.
//! - First-class Compaction nodes in the transcript tree.
//! - Single-Focus Inline Forking: NO boxes around forks; centered active fork with curved branch connector and dimmed
//!   (~30% opacity) adjacent sibling peeking at the side margin.
//! - Balanced 50/50 split when Reply Mode is active (target conversation left, full-height Apple composer right).

use pim_client::model::Approval;
use pim_client::transcript::{Block, FenceKind, ImageSource, Step, StepStatus, reply_items, ui_block_ids};
use rune::{Color, El, ScrollSpec, SurfaceFit, col, el, row, spacer, text};
use rune_kit::{Kit, Markdown, MarkdownStyle, Spinner};

use crate::images::{Slot, fit, inline_key};
use crate::state::{Pim, ui_key};
use crate::tabs::TabKind;
use crate::theme::Tokens;
use crate::tree::{ActivitySummary, ConversationTree, NodeKind, TreeNode, format_cost};
use crate::view::composer;
use crate::widgets::*;

/// Readable width for centered full-width reading view.
pub const MAX_WIDTH: f32 = 760.0;

pub fn chat_pane(s: &Pim, t: &Tokens, k: &Kit, viewport_w: f32, layer: &mut Vec<El>) -> El {
    let reply_open = s.reply_mode.is_some();
    let left_body = match &s.tabs.active_tab().kind {
        TabKind::NewChat { .. } => new_chat_body(s, t),
        TabKind::Chat { .. } => transcript(s, t, k, layer, reply_open),
        _ => col().w_full().grow(1.0),
    };

    if reply_open {
        // Balanced 50/50 split: target conversation left, wide full-height Apple composer right.
        let half_w = ((viewport_w - 1.0) * 0.5).max(240.0);
        row()
            .key("reply-split")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .child(col().key("reply-left-pane").w(half_w).h_full().min_w(0.0).min_h(0.0).child(left_body))
            .child(hairline_v(t))
            .child(col().key("reply-right-pane").grow(1.0).h_full().min_w(0.0).min_h(0.0).child(composer::reply_composer(s, t, k, layer)))
    } else {
        col().w_full().grow(1.0).min_h(0.0).child(left_body)
    }
}

fn new_chat_body(s: &Pim, t: &Tokens) -> El {
    let agent = s.current_agent();
    let name = agent.map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    let role = agent.map(|a| a.role.as_str()).unwrap_or("");
    let color = t.agent_for(&name, agent.and_then(|a| a.color.as_deref()));
    let mut inner = col()
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .center()
        .gap(12.0)
        .px(28.0)
        .child(agent_avatar(s, agent, &name, 56.0, t).shadow(6.0, 18.0, color.alpha(0.24)))
        .child(text(format!("Chat with {name}")).font(t.title_font(600.0)).color(t.foreground));
    if !role.is_empty() {
        inner = inner.child(meta(role, t.muted_foreground));
    }
    inner = inner.child(meta("Write your message in the composer on the right to start.", t.muted_foreground).wrap());
    if s.reply_mode.is_none() {
        inner = inner.child(primary("start-reply", "Compose", t, true, |s| s.enter_reply_mode(None, Some(1))));
    }
    inner
}

fn transcript(s: &Pim, t: &Tokens, k: &Kit, layer: &mut Vec<El>, compact_width: bool) -> El {
    let Some(chat) = &s.chat else {
        return col().w_full().grow(1.0).min_h(0.0).center().child(meta("Loading…", t.muted_foreground));
    };
    let tree = s.active_tree();
    let style = markdown_style(t, k);
    let max_w = if compact_width { 620.0 } else { MAX_WIDTH };
    let target_id = s.reply_mode.as_ref().and_then(|r| r.target_node_id.as_deref());

    let mut column = col().w_full().max_w(max_w).px(if compact_width { 20.0 } else { 28.0 }).py(22.0).gap(20.0);

    if chat.next_before.is_some() {
        column = column.child(row().w_full().justify_center().child(ghost("load-earlier", "Show earlier messages", t, |s| s.load_earlier())));
    }

    if let Some(tree) = tree {
        let path = tree.active_path();
        if path.is_empty() && !chat.running() {
            column = column.child(col().w_full().py(40.0).center().gap(12.0).child(meta("No messages yet", t.muted_foreground)).child(primary(
                "empty-reply",
                "Reply",
                t,
                true,
                |s| s.enter_reply_mode(None, Some(1)),
            )));
        }
        for node in path {
            let dimmed_by_reply = target_id.is_some_and(|tid| tid != node.id);
            let is_reply_target = target_id == Some(node.id.as_str());
            column = column.child(tree_node_el(s, tree, node, is_reply_target, dimmed_by_reply, compact_width, t, k, &style, layer));
        }
        if let Some(act) = &tree.trailing_activity {
            column = column.child(activity(s, act, t, k));
        }
    }

    for queued in &chat.queue {
        let (steer, cancel) = (queued.id, queued.id);
        column = column.child(
            row()
                .key(format!("queued-{}", queued.id))
                .w_full()
                .gap(8.0)
                .center_y()
                .justify_end()
                .child(meta(&format!("Queued: {}", pim_client::transcript::truncate(&queued.text(), 80)), t.muted_foreground))
                .child(ghost(&format!("queued-steer-{}", queued.id), "Send now", t, move |s| s.steer_queued(steer)))
                .child(ghost(&format!("queued-cancel-{}", queued.id), "Cancel", t, move |s| s.cancel_queued(cancel))),
        );
    }

    if let Some(chat_id) = s.active_chat_id() {
        for approval in s.approvals_for(chat_id) {
            column = column.child(approval_card(s, approval, t));
        }
    }

    if chat.can_retry() {
        column = column.child(row().w_full().gap(10.0).center_y().child(meta("The model could not answer this time.", t.muted_foreground)).child(pill(
            "retry",
            "Try again",
            t,
            |s| s.retry_chat(),
        )));
    }

    let has_running_tail = tree.is_some_and(|tr| tr.trailing_activity.as_ref().is_some_and(|a| a.running))
        || tree.is_some_and(|tr| tr.active_path().last().is_some_and(|n| matches!(n.kind, NodeKind::Assistant { streaming: true, .. })));
    if chat.running() && !has_running_tail {
        column = column.child(working(t, k));
    }

    column = column.child(el().key("transcript-end").h(12.0));

    col().key("transcript").w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: true }).child(row().w_full().justify_center().child(column))
}

/// Renders one node along the active branch, including single-focus inline fork connectors & dimmed (~30% opacity)
/// side-margin sibling peeks (with ZERO boxes around forks).
#[allow(clippy::too_many_arguments)]
fn tree_node_el(
    s: &Pim,
    tree: &ConversationTree,
    node: &TreeNode,
    is_reply_target: bool,
    dimmed_by_reply: bool,
    compact_width: bool,
    t: &Tokens,
    k: &Kit,
    style: &MarkdownStyle,
    layer: &mut Vec<El>,
) -> El {
    let (siblings, sib_idx) = tree.siblings_of(&node.id);
    let has_forks = siblings.len() > 1;

    let main_el = render_node_body(s, node, is_reply_target, t, k, style, layer);
    let main_el = if dimmed_by_reply { main_el.opacity(0.52) } else { main_el };

    if !has_forks {
        return main_el;
    }

    // Single-Focus Inline Forking: curved connector + compact switcher + dimmed 30% peeking sibling at the margin.
    let peek = tree.peeking_sibling(&node.id);
    let peeks_right = peek.as_ref().map(|(_, r)| *r).unwrap_or(true);
    let prev_id = node.id.clone();
    let next_id = node.id.clone();

    let connector_bar = row()
        .key(format!("fork-bar-{}", node.id))
        .w_full()
        .justify_center()
        .center_y()
        .gap(8.0)
        .child(icon_button(&format!("fork-prev-{}", node.id), LucideIcon::ChevronLeft, "Previous fork", t, move |s| {
            s.switch_fork_sibling(&prev_id, -1);
        }))
        .child(branch_connector_el(peeks_right, t.muted_foreground.alpha(0.55)))
        .child(meta(&format!("{}/{}", sib_idx + 1, siblings.len()), t.muted_foreground))
        .child(icon_button(&format!("fork-next-{}", node.id), LucideIcon::ChevronRight, "Next fork", t, move |s| {
            s.switch_fork_sibling(&next_id, 1);
        }));

    let mut stage = row().w_full().gap(16.0).items_start();
    if let Some((sib_id, on_right)) = peek
        && !compact_width
        && let Some(sib_node) = tree.nodes.get(&sib_id)
    {
        let peek_el = dimmed_sibling_peek(sib_node, t);
        if on_right {
            stage = stage.child(col().grow(1.0).min_w(0.0).child(main_el)).child(peek_el);
        } else {
            stage = stage.child(peek_el).child(col().grow(1.0).min_w(0.0).child(main_el));
        }
    } else {
        stage = stage.child(col().grow(1.0).min_w(0.0).child(main_el));
    }

    col().key(format!("fork-group-{}", node.id)).w_full().gap(4.0).child(connector_bar).child(stage)
}

/// Dimmed (~30% opacity) unboxed sibling fork peeking at the side margin; clicking switches it into center focus.
fn dimmed_sibling_peek(sib: &TreeNode, t: &Tokens) -> El {
    let preview = match &sib.kind {
        NodeKind::User { text, .. } => pim_client::transcript::truncate(text, 90),
        NodeKind::Assistant { text, .. } => pim_client::transcript::truncate(text, 110),
        NodeKind::Compaction { summary, .. } => format!("Compacted: {}", pim_client::transcript::truncate(summary, 70)),
        NodeKind::System { text } => pim_client::transcript::truncate(text, 80),
    };
    let sib_id = sib.id.clone();
    col()
        .key(format!("fork-peek-{}", sib.id))
        .w(148.0)
        .pt(4.0)
        .gap(4.0)
        .opacity(0.30)
        .role("button")
        .label("Switch to sibling fork")
        .help("Click to focus this fork")
        .focusable(true)
        .child(text(preview).font(t.meta_font(400.0)).color(t.foreground).wrap())
        .on_press(move |s: &mut Pim| s.focus_tree_node(&sib_id))
}

fn render_node_body(s: &Pim, node: &TreeNode, is_reply_target: bool, t: &Tokens, k: &Kit, style: &MarkdownStyle, layer: &mut Vec<El>) -> El {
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
                let hidden = *images - sources.len();
                bubble = bubble.child(meta(&format!("{hidden} image{}", if hidden == 1 { "" } else { "s" }), t.bubble_foreground.alpha(0.75)));
            }
            row().w_full().justify_end().items_end().gap(10.0).child(bubble).child(user_avatar(&account_initial(s), 28.0, t))
        }
        NodeKind::System { text: line } => row().key(format!("system-{}", node.id)).w_full().justify_center().child(meta(line, t.muted_foreground).wrap()),
        NodeKind::Compaction { summary, compacted_turns, server_synced } => {
            let reply_id = node.id.clone();
            let turn = node.turn_index;
            let status_note = if *server_synced { "Synced" } else { "Branch" };
            let reply_btn = action_chip(&format!("reply-msg-{}", node.id), LucideIcon::Reply, "Reply", is_reply_target, t, move |s| {
                s.enter_reply_mode(Some(reply_id.clone()), Some(turn))
            });
            row()
                .key(format!("compaction-{}", node.id))
                .w_full()
                .gap(10.0)
                .center_y()
                .child(el().grow(1.0).h(1.0).fill(t.border))
                .child(
                    row()
                        .px(12.0)
                        .py(6.0)
                        .radius(14.0)
                        .gap(8.0)
                        .center_y()
                        .fill(t.warning.alpha(if t.dark { 0.16 } else { 0.12 }))
                        .child(icon_el(LucideIcon::FoldVertical, 13.5, t.warning))
                        .child(text(format!("{summary} · {compacted_turns}t · {status_note}")).font(font(12.0, 500.0)).color(t.foreground))
                        .child(reply_btn),
                )
                .child(el().grow(1.0).h(1.0).fill(t.border))
        }
        NodeKind::Assistant { text: whole, blocks, error, streaming, cost_usd, activity: act } => {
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
                    Block::Markdown(src) => markdown(src, format!("md-{}-{n}", node.id), *streaming && n + 1 == blocks.len(), t, style),
                    Block::Fence { kind: FenceKind::Ui, source, open, .. } => {
                        let block_id = ids.next().unwrap_or_default();
                        ui_block(s, &ui_key(&message_id, &block_id), source, *open, t, k, layer)
                    }
                    Block::Fence { kind: kind @ (FenceKind::Cards | FenceKind::Gallery | FenceKind::Videos), source, open, .. } => {
                        cards(s, source, *open, *kind, n, t)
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
                            .child(markdown(&format!("```{language}\n{source}\n```"), format!("md-code-{}-{n}", node.id), false, t, style))
                    }
                });
            }
            if let Some(err) = error {
                content = content.child(text(err.clone()).font(t.meta_font(400.0)).color(t.destructive).wrap());
            }

            // Per-message action row directly under each assistant response: Reply, Retry, Compact, Copy, and subtle cost badge.
            if !*streaming {
                let id_reply = node.id.clone();
                let id_retry = node.id.clone();
                let id_compact = node.id.clone();
                let turn = node.turn_index;
                let mut actions = row()
                    .key(format!("actions-{}", node.id))
                    .w_full()
                    .pt(2.0)
                    .gap(6.0)
                    .center_y()
                    .child(action_chip(&format!("reply-msg-{}", node.id), LucideIcon::Reply, "Reply", is_reply_target, t, move |s| {
                        s.enter_reply_mode(Some(id_reply.clone()), Some(turn));
                    }))
                    .child(action_chip(&format!("retry-msg-{}", node.id), LucideIcon::RotateCcw, "Retry", false, t, move |s| {
                        s.retry_message(&id_retry);
                    }))
                    .child(action_chip(&format!("compact-msg-{}", node.id), LucideIcon::FoldVertical, "Compact", false, t, move |s| {
                        s.compact_at(&id_compact);
                    }));
                if !whole.trim().is_empty() {
                    let copied = whole.clone();
                    actions = actions.child(action_chip(&format!("copy-msg-{}", node.id), LucideIcon::Copy, "Copy", false, t, move |s| {
                        s.pending_copy = Some(copied.clone());
                    }));
                }
                if let Some(cost) = cost_usd {
                    actions = actions.child(spacer()).child(
                        row()
                            .key(format!("cost-msg-{}", node.id))
                            .h(22.0)
                            .px(8.0)
                            .radius(11.0)
                            .center()
                            .fill(t.muted)
                            .child(text(format_cost(*cost)).font(font(11.5, 500.0)).color(t.muted_foreground)),
                    );
                }
                content = content.child(actions);
            }

            // Full-width unbubbled editorial assistant layout with circular agent badge on the left.
            row().w_full().items_start().gap(12.0).child(col().pt(2.0).child(agent_avatar(s, agent, agent_name, 28.0, t))).child(content)
        }
    }
}

/// Subtle per-message action pill (`Reply`, `Retry`, `Compact`, `Copy`); highlights in Apple cobalt when active.
fn action_chip(key: &str, ic: LucideIcon, label: &str, active: bool, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    let fg = if active { t.primary_foreground } else { t.muted_foreground };
    let bg = if active { t.primary } else { Color::TRANSPARENT };
    let hover = if active { t.primary } else { t.secondary };
    row()
        .key(key.to_string())
        .h(26.0)
        .px(9.0)
        .radius(13.0)
        .gap(5.0)
        .center_y()
        .role("button")
        .label(label.to_string())
        .checked(active)
        .focusable(true)
        .fill(bg)
        .hover_fill(hover)
        .child(icon_el(ic, 13.0, fg))
        .child(text(label.to_string()).font(font(12.0, 500.0)).color(fg))
        .on_press(move |s: &mut Pim| on_press(s))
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

fn markdown(src: &str, key: String, streaming: bool, _t: &Tokens, style: &MarkdownStyle) -> El {
    Markdown::new(src.to_string())
        .key(key)
        .streaming(streaming)
        .selectable(true)
        .on_link(|s: &mut Pim, url: &str| s.pending_open = Some(url.to_string()))
        .render(style)
}

fn activity(s: &Pim, act: &ActivitySummary, t: &Tokens, k: &Kit) -> El {
    let open = act.running || s.expanded.contains(&act.id);
    let label = if act.running {
        "Working…".to_string()
    } else {
        match act.seconds {
            Some(n) if n > 0 => format!("Worked for {n}s"),
            _ => format!("Used {} step{}", act.steps.len(), if act.steps.len() == 1 { "" } else { "s" }),
        }
    };
    let toggle_id = act.id.clone();
    let mut head = row().key(format!("activity-{}", act.id)).h(24.0).gap(6.0).center_y().role("button").label(label.clone()).expanded(open).focusable(true);
    if act.running {
        head = head.child(Spinner::new().size(14.0).color(t.muted_foreground).essential(true).build(k));
    } else {
        head = head.child(icon_el(if open { LucideIcon::ChevronDown } else { LucideIcon::ChevronRight }, 13.0, t.muted_foreground));
    }
    head = head.child(meta(&label, t.muted_foreground));
    if !act.running {
        head = head.on_press(move |s: &mut Pim| {
            if !s.expanded.remove(&toggle_id) {
                s.expanded.insert(toggle_id.clone());
            }
        });
    }
    let mut column = col().w_full().gap(4.0).child(head);
    if open {
        let mut list = col().w_full().pl(18.0).gap(3.0).border_sides([1.0, 0.0, 0.0, 0.0], t.border);
        for step in &act.steps {
            let (mark, ink) = match step {
                Step::Thinking { .. } => (LucideIcon::Sparkles, t.muted_foreground),
                Step::Tool { status: StepStatus::Failed, .. } => (LucideIcon::Wrench, t.destructive),
                Step::Tool { .. } => (LucideIcon::Wrench, t.muted_foreground),
            };
            let running_step = matches!(step, Step::Tool { status: StepStatus::Running, .. });
            list =
                list.child(
                    row().gap(8.0).center_y().child(icon_el(mark, 13.0, ink)).child(
                        text(step.label().to_string()).font(t.meta_font(400.0)).color(if running_step { t.foreground } else { ink }).truncate().shrink(),
                    ),
                );
        }
        column = column.child(list);
    }
    column
}

pub(super) fn image_el(s: &Pim, key: &str, element_key: String, max_w: f32, max_h: f32, t: &Tokens) -> El {
    match s.images.get(key) {
        Some(Slot::Ready { pixels, size }) => {
            let (w, h) = fit(*size, max_w, max_h);
            el().key(element_key).w(w).h(h).radius(12.0).continuous_corners().pixels_fit(pixels, SurfaceFit::Fit)
        }
        Some(Slot::Failed) => row().key(element_key).h(28.0).center_y().child(meta("Could not load this image", t.muted_foreground)),
        _ => row().key(element_key).w(160.0).h(96.0).radius(12.0).fill(t.muted).center().child(meta("Loading image…", t.muted_foreground)),
    }
}

fn cards(s: &Pim, source: &str, open: bool, kind: FenceKind, n: usize, t: &Tokens) -> El {
    let Some(items) = reply_items(source) else {
        return row().h(24.0).center_y().child(meta(if open { "Loading…" } else { "Could not read these cards" }, t.muted_foreground));
    };
    let mut list = col().key(format!("cards-{n}")).w_full().gap(8.0);
    for (i, item) in items.iter().enumerate() {
        let title = item.title.clone().or_else(|| item.caption.clone());
        let mut card =
            col().key(format!("card-{n}-{i}")).w_full().px(14.0).py(12.0).radius(16.0).continuous_corners().gap(6.0).fill(t.surface).border(1.0, t.border);
        if let Some(image) = &item.image {
            card = card.child(image_el(s, image, format!("card-image-{n}-{i}"), 420.0, 300.0, t));
        }
        let heading = title.clone().or_else(|| item.url.clone()).or_else(|| item.image.clone()).unwrap_or_default();
        if !heading.is_empty() {
            card = card.child(
                row()
                    .gap(8.0)
                    .center_y()
                    .child(icon_el(if kind == FenceKind::Cards { LucideIcon::FileText } else { LucideIcon::Folder }, 15.0, t.muted_foreground))
                    .child(text(heading).key(format!("card-title-{n}-{i}")).font(t.body_font(500.0)).color(t.foreground).wrap().selectable(true).shrink()),
            );
        }
        if let Some(line) = &item.meta {
            card = card.child(meta(line, t.muted_foreground).wrap().key(format!("card-meta-{n}-{i}")));
        }
        if let Some(body) = &item.text {
            card = card.child(text(body.clone()).key(format!("card-text-{n}-{i}")).font(t.meta_font(400.0)).color(t.foreground).wrap().selectable(true));
        }
        if let Some(url) = item.url.as_ref().and_then(|u| crate::ui_host::safe_https_url(u)) {
            let host = url::Url::parse(&url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_else(|| "link".into());
            card = card.child(
                row().child(
                    row()
                        .key(format!("card-link-{n}-{i}"))
                        .h(28.0)
                        .px(12.0)
                        .radius(14.0)
                        .center()
                        .role("link")
                        .label(format!("Open {host}"))
                        .help(url.clone())
                        .focusable(true)
                        .fill(t.secondary)
                        .hover_fill(t.muted)
                        .child(text(format!("Open {host}")).font(t.meta_font(500.0)).color(t.link))
                        .on_press(move |s: &mut Pim| s.pending_open = Some(url.clone())),
                ),
            );
        }
        list = list.child(card);
    }
    list
}

/// A tool call waiting for the person: rendered inline in chat AND on the Approvals page.
pub fn approval_card(s: &Pim, a: &Approval, t: &Tokens) -> El {
    let deciding = s.deciding.contains(&a.id);
    let mut card = col()
        .key(format!("approval-{}", a.id))
        .w_full()
        .px(16.0)
        .py(14.0)
        .gap(8.0)
        .radius(16.0)
        .continuous_corners()
        .border(1.0, t.warning.alpha(0.45))
        .fill(t.surface)
        .child(row().gap(8.0).center_y().child(icon_el(LucideIcon::Wrench, 15.0, t.warning)).child(
            text(format!("Approve {}?", a.title())).key(format!("approval-title-{}", a.id)).font(t.body_font(500.0)).color(t.foreground).wrap().shrink(),
        ));
    if let Some(who) = a.requester() {
        card = card.child(meta(&format!("Asked by {who}"), t.muted_foreground));
    }
    match &a.elicitation {
        Some(ask) => card = card.child(text(ask.message.clone()).font(t.meta_font(400.0)).color(t.foreground).wrap().selectable(true)),
        None => {
            let detail = a.detail();
            if !detail.is_empty() {
                card = card.child(
                    text(detail).key(format!("approval-detail-{}", a.id)).font(font(META, 400.0).mono()).color(t.muted_foreground).wrap().selectable(true),
                );
            }
        }
    }
    if let Some(reason) = &a.reason {
        card = card.child(meta(reason, t.muted_foreground).wrap());
    }
    let mut buttons = row().w_full().gap(8.0).center_y();
    match &a.elicitation {
        Some(ask) if !ask.choices.is_empty() => {
            for (n, choice) in ask.choices.iter().enumerate() {
                let (id, value) = (a.id.clone(), choice.value.clone());
                buttons =
                    buttons.child(pill(&format!("choice-{}-{n}", a.id), &choice.label, t, move |s| s.decide_approval(&id, true, false, Some(value.clone()))));
            }
            let id = a.id.clone();
            buttons = buttons.child(pill(&format!("deny-{}", a.id), "Deny", t, move |s| s.decide_approval(&id, false, false, None)));
        }
        _ => {
            let (yes, no) = (a.id.clone(), a.id.clone());
            buttons = buttons
                .child(
                    primary(&format!("approve-{}", a.id), if deciding { "Sending…" } else { "Approve" }, t, !deciding, move |s| {
                        s.decide_approval(&yes, true, false, None)
                    })
                    .h(30.0)
                    .px(14.0),
                )
                .child(pill(&format!("deny-{}", a.id), "Deny", t, move |s| s.decide_approval(&no, false, false, None)));
            if a.tool.is_some() {
                let id = a.id.clone();
                buttons = buttons
                    .child(spacer())
                    .child(ghost(&format!("approve-always-{}", a.id), "Always approve", t, move |s| s.decide_approval(&id, true, true, None)));
            }
        }
    }
    card.child(buttons)
}

/// An inline ```ui block: live when in focus, plus a button to open it full-bleed in Canvas (with PiP chat).
fn ui_block(s: &Pim, key: &str, source: &str, open: bool, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let owned_canvas = key.to_string();
    if s.ui.is_live(key) && s.ui.has(key) {
        let mut pal = openui_rune::render::Palette::new(t.dark);
        pal.t.bg = t.background;
        pal.t.card = t.surface;
        pal.t.card_border = t.border;
        pal.t.text = t.foreground;
        pal.t.text_secondary = t.muted_foreground;
        pal.t.separator = t.border;
        pal.kit = k.clone();
        let (view, modals) = openui_rune::render::render_with::<Pim>(s, 640.0, &pal, &|_, _| None);
        layer.extend(modals);
        return col()
            .key(format!("ui-{key}"))
            .w_full()
            .padding(16.0)
            .gap(10.0)
            .radius(16.0)
            .continuous_corners()
            .fill(t.surface)
            .border(1.0, t.border)
            .child(
                row()
                    .w_full()
                    .center_y()
                    .child(row().gap(6.0).center_y().child(icon_el(LucideIcon::Sparkles, 14.0, t.primary)).child(meta("Interactive App", t.muted_foreground)))
                    .child(spacer())
                    .child(ghost(&format!("open-canvas-ui-{key}"), "Open full-bleed", t, move |s| {
                        s.open_ui_in_canvas(&owned_canvas, "Interactive App");
                    })),
            )
            .child(view);
    }
    let owned = key.to_string();
    let lines = source.lines().count();
    row()
        .key(format!("ui-card-{key}"))
        .w_full()
        .px(14.0)
        .py(12.0)
        .radius(16.0)
        .continuous_corners()
        .gap(12.0)
        .center_y()
        .fill(t.surface)
        .border(1.0, t.border)
        .role("button")
        .label("Open interactive view")
        .focusable(true)
        .hover_fill(t.muted)
        .child(icon_el(LucideIcon::Sparkles, 15.5, t.primary))
        .child(
            col()
                .grow(1.0)
                .gap(2.0)
                .child(text("Interactive view".to_string()).font(t.body_font(500.0)).color(t.foreground))
                .child(meta(&format!("{lines} lines{}", if open { " · still arriving" } else { "" }), t.muted_foreground)),
        )
        .child(text("Open".to_string()).font(t.meta_font(500.0)).color(t.link))
        .on_press(move |s: &mut Pim| s.ui.focus(&owned))
}
