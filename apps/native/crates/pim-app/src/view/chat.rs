//! The normal linear chat view:
//! - A full-width porcelain reading canvas with a centered readable column (`MAX_WIDTH`) and generous whitespace.
//! - Soft slate-blue user bubbles on the right; calm, unbubbled assistant responses with a circular agent badge.
//! - The Liquid Glass composer pill floats over the bottom of the transcript (see `composer`).
//! - Per-message action row under each assistant response: Reply, Retry, Compact, Copy, and subtle cost badge.
//! - First-class Compaction nodes in the transcript tree.
//! - Single-Focus Inline Forking: NO boxes around forks; centered active fork with curved branch connector and dimmed
//!   (~30% opacity) adjacent sibling peeking at the side margin.
//! - Replying to an earlier turn dims the others while the composer targets it.
//! - On a phone only the latest reply shows its actions; a tap on any other message shows that one's.

use std::rc::Rc;

use pim_client::model::{Approval, Queued};
use pim_client::transcript::{Block, CodeRun, FenceKind, ImageSource, Step, StepStatus, reply_items, ui_block_ids};
use pim_client::view::{ChatView, Earlier};
use rune::{Color, El, GrowthSpec, ScrollSpec, Spring, SurfaceFit, col, edge, el, row, spacer, text};
use rune_kit::{Kit, Markdown, MarkdownStyle, MissingImage};

use crate::images::{Slot, fit, inline_key, is_image_path};
use crate::state::{Pim, Popover, ui_key};
use crate::tabs::TabKind;
use crate::theme::Tokens;
use crate::tree::{ActivitySummary, ConversationTree, NodeKind, TreeNode, format_cost};

use crate::view::composer;
use crate::view::popovers::context_reading;
use crate::widgets::*;

/// Readable width for centered full-width reading view.
pub const MAX_WIDTH: f32 = 760.0;
/// Gap between the centered conversation column and dimmed sibling peeks in the outer margin gutters.
const PEEK_GAP: f32 = 16.0;
/// Breathing room between a dimmed sibling peek and the outer window edge.
const PEEK_OUTER: f32 = 12.0;
/// Minimum gutter width required before dimmed sibling peeks appear; narrower windows hide peeks gracefully.
const PEEK_MIN_W: f32 = 112.0;
const PEEK_MAX_W: f32 = 180.0;
/// What a turn that has not been drawn yet is taken to measure.
const TURN_ESTIMATE: f32 = 120.0;

pub fn chat_pane(s: &Pim, t: &Tokens, k: &Kit, pane_w: f32, compact: bool, layer: &mut Vec<El>) -> El {
    let body = match &s.tabs.active_tab().kind {
        TabKind::Chat { .. } => transcript_linear(s, t, k, pane_w),
        _ => col().w_full().grow(1.0),
    };
    // The transcript fills the pane edge to edge; the Liquid Glass composer pill floats over its bottom.
    let stage = col().key("chat-stage").w_full().grow(1.0).min_h(0.0).child(body).child(composer::composer_overlay(s, t, k, compact, layer));
    let mut pane = col().key("chat-pane").w_full().h_full().min_h(0.0);
    // The compact shell has a header of its own.
    if s.sidebar_open && !compact {
        pane = pane.child(chat_header(s, t, pane_w));
    }
    pane.child(stage)
}

/// Arc-style inset card header: agent avatar and chat title on the left; Canvas, Done, Pin, Context, Compact and Info on the right.
fn chat_header(s: &Pim, t: &Tokens, pane_w: f32) -> El {
    let (left, right) = chat_header_parts(s, t, pane_w);
    row()
        .key("chat-header")
        .w_full()
        .h(52.0)
        .px(22.0)
        .gap(8.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], t.border)
        .window_drag()
        .child(left)
        .child(right)
}

/// Reusable (left, right) chat header controls, rendered inside the inset card when the sidebar is
/// open and hoisted directly into the collapsed top headbar when the sidebar is closed.
pub fn chat_header_parts(s: &Pim, t: &Tokens, pane_w: f32) -> (El, El) {
    let is_chat = s.tabs.active_tab().kind.is_chat();
    let title = s.active_chat_id().and_then(|id| s.session(id)).map(|sess| sess.display_title().to_string()).unwrap_or_else(|| "New chat".into());
    let agent = s.current_agent();
    let agent_name = agent.map(|a| a.name.as_str()).unwrap_or("Pim");
    let left = row()
        .grow(1.0)
        .min_w(0.0)
        .gap(10.0)
        .center_y()
        .window_drag()
        .child(agent_avatar(s, agent, agent_name, 22.0, t))
        .child(text(title).key("chat-title").font(font(14.5, 600.0)).color(t.foreground).truncate().shrink());

    let mut right = row().gap(6.0).center_y();
    let narrow = pane_w < 640.0;
    if is_chat {
        if !narrow && let Some(sess) = s.active_chat_id().and_then(|id| s.session(id)) {
            for tag in sess.tags.iter().take(3) {
                right = right.child(
                    row()
                        .px(7.0)
                        .py(2.0)
                        .radius(7.0)
                        .fill(t.muted)
                        .child(text(format!("#{tag}")).font(t.meta_font(500.0)).color(t.muted_foreground)),
                );
            }
        }
        let canvas_open = s.canvas_open();
        let canvas_btn = row()
            .key("hd-canvas")
            .h(30.0)
            .px(if narrow { 8.0 } else { 11.0 })
            .gap(if narrow { 0.0 } else { 6.0 })
            .radius(8.0)
            .continuous_corners()
            .center_y()
            .role("button")
            .label(if canvas_open { "Close Canvas" } else { "Open Canvas" })
            .checked(canvas_open)
            .focusable(true)
            .fill(if canvas_open { t.secondary } else { Color::TRANSPARENT })
            .border(1.0, t.border)
            .hover_fill(t.secondary)
            .child(icon_el(LucideIcon::PanelRight, 14.0, if canvas_open { t.foreground } else { t.muted_foreground }))
            .children(if narrow { vec![] } else { vec![text("Canvas".to_string()).font(font(12.5, 500.0)).color(t.foreground)] })
            .on_press(|s: &mut Pim| s.toggle_canvas());
        right = right.child(canvas_btn);

        if let Some(sess) = s.active_chat_id().and_then(|id| s.session(id)) {
            let (icon, label, text_lbl) = if sess.done { (LucideIcon::RotateCcw, "Reopen chat", "Reopen") } else { (LucideIcon::Check, "Mark done", "Done") };
            let done_btn = row()
                .key("done-toggle")
                .h(30.0)
                .px(if narrow { 8.0 } else { 11.0 })
                .gap(if narrow { 0.0 } else { 5.0 })
                .radius(8.0)
                .continuous_corners()
                .center_y()
                .role("button")
                .label(label.to_string())
                .focusable(true)
                .border(1.0, t.border)
                .hover_fill(t.secondary)
                .child(icon_el(icon, 13.5, t.muted_foreground))
                .children(if narrow { vec![] } else { vec![text(text_lbl.to_string()).font(font(12.5, 500.0)).color(t.foreground)] })
                .on_press(|s: &mut Pim| s.toggle_done());
            right = right.child(done_btn);
        }

        if let Some(chat_id) = s.active_chat_id().map(str::to_string) {
            let pinned = s.is_chat_pinned(&chat_id);
            let pin_id = chat_id.clone();
            right = right.child(
                row()
                    .key(format!("pin-chat-{chat_id}"))
                    .size(30.0, 30.0)
                    .radius(8.0)
                    .continuous_corners()
                    .center()
                    .role("button")
                    .label(if pinned { "Unpin chat" } else { "Pin chat" })
                    .help(if pinned { "Unpin chat" } else { "Pin chat" })
                    .checked(pinned)
                    .focusable(true)
                    .fill(if pinned { t.secondary } else { Color::TRANSPARENT })
                    .hover_fill(t.secondary)
                    .child(icon_el(LucideIcon::Pin, 14.5, if pinned { t.primary } else { t.muted_foreground }))
                    .on_press(move |s: &mut Pim| s.toggle_pin_chat(&pin_id)),
            );
        }
        let reading = context_reading(s);
        let gauge = reading.as_ref().and_then(|r| r.fraction()).unwrap_or(0.0);
        let gauge_pct = reading.as_ref().map_or_else(|| "0%".into(), |r| r.percent());
        let bar_color = reading.as_ref().map_or(t.primary, |r| r.color(t));
        let bar_w = 48.0;
        let fill_w = if gauge > 0.0 { (gauge * bar_w).clamp(3.0, bar_w) } else { 0.0 };
        let ctx_active = s.popover == Some(Popover::Context);
        let context_meter = row()
            .key("tb-context")
            .h(30.0)
            .px(9.0)
            .gap(7.0)
            .radius(8.0)
            .continuous_corners()
            .center_y()
            .role("button")
            .label(format!("Context window · {gauge_pct}"))
            .help(format!("Context window · {gauge_pct} (click for details)"))
            .checked(ctx_active)
            .focusable(true)
            .fill(if ctx_active { t.secondary } else { Color::TRANSPARENT })
            .border(1.0, t.border)
            .hover_fill(t.secondary)
            .child(
                row()
                    .w(bar_w)
                    .h(5.0)
                    .radius(2.5)
                    .fill(t.secondary)
                    .child(el().w(fill_w).h(5.0).radius(2.5).fill(bar_color)),
            )
            .child(text(gauge_pct).font(font(11.5, 500.0)).color(t.muted_foreground))
            .on_press(|s: &mut Pim| s.toggle_popover(Popover::Context));
        let compact_btn = toolbar_icon_button(
            "hd-compact",
            LucideIcon::FoldVertical,
            "Compact chat",
            false,
            t,
            |s| s.compact_at(""),
        );
        right = right
            .child(context_meter)
            .child(compact_btn)
            .child(toolbar_icon_button("tb-info", LucideIcon::Info, "Session info", s.popover == Some(Popover::SessionInfo), t, |s| {
                s.toggle_popover(Popover::SessionInfo)
            }));
    }
    (left, right)
}

fn transcript_linear(s: &Pim, t: &Tokens, k: &Kit, pane_w: f32) -> El {
    transcript(s, t, k, pane_w < 680.0, pane_w)
}

/// Places `center` in a fixed-width centered column (`center_w` with `pad_x` horizontal padding)
/// flanked by symmetrical equal-width outer gutters (`flex-basis: 0`, `flex-grow: 1`). Any left/right
/// dimmed sibling peeks live strictly inside the outer gutters, so forked turns keep the exact same
/// X-origin and width as non-forked turns pixel-for-pixel.
fn centered_row(center_w: f32, pad_x: f32, left: Option<El>, center: El, right: Option<El>) -> El {
    let mut left_gutter = col().w(0.0).grow(1.0).min_w(0.0).items_end().clip_x();
    if let Some(el) = left {
        left_gutter = left_gutter.child(col().pl(PEEK_OUTER).pr(PEEK_GAP).child(el));
    }
    let mut right_gutter = col().w(0.0).grow(1.0).min_w(0.0).items_start().clip_x();
    if let Some(el) = right {
        right_gutter = right_gutter.child(col().pl(PEEK_GAP).pr(PEEK_OUTER).child(el));
    }
    row().w_full().items_start().child(left_gutter).child(col().w(center_w).px(pad_x).child(center)).child(right_gutter)
}

fn transcript(s: &Pim, t: &Tokens, k: &Kit, compact_width: bool, pane_w: f32) -> El {
    let Some(chat) = &s.chat else {
        return centered_spinner(s.spin_phase, t);
    };
    let tree = s.active_tree();
    let style = markdown_style(t, k);
    let max_w = if compact_width { 620.0 } else { MAX_WIDTH };
    let pad_x = if t.phone {
        16.0
    } else if compact_width {
        20.0
    } else {
        28.0
    };
    let center_w = pane_w.min(max_w);
    let content_max_w = (center_w - pad_x * 2.0).max(200.0);
    let side_margin = ((pane_w - center_w) * 0.5).max(0.0);
    let peek_avail = side_margin - PEEK_GAP - PEEK_OUTER;
    let peek_w = (!compact_width && peek_avail >= PEEK_MIN_W).then(|| peek_avail.min(PEEK_MAX_W));
    let target_id = s.reply_mode.as_ref().and_then(|r| r.target_node_id.as_deref());

    let gap = if t.phone { 16.0 } else { 18.0 };
    let mut column = col().w_full().pt(16.0).pb(if t.phone { 8.0 } else { 20.0 }).gap(gap);

    if let Some(tree) = tree {
        let path = tree.active_path();
        if !path.is_empty() || chat.next_before.is_some() {
            column = column.child(centered_row(center_w, pad_x, None, history_start(chat, t), None));
        }
        if path.is_empty() && chat.next_before.is_none() && !chat.running() {
            column = column.child(centered_row(
                center_w,
                pad_x,
                None,
                col().w_full().py(40.0).center().gap(12.0).child(meta("No messages yet", t.muted_foreground)).child(primary(
                    "empty-reply",
                    "Reply",
                    t,
                    true,
                    |s| s.enter_reply_mode(None, Some(1)),
                )),
                None,
            ));
        }
        // Only the turns in view are built, and the list holds the one being read where it is as others arrive above.
        let ids: Rc<[String]> = path.iter().map(|n| n.id.clone()).collect();
        let keys = ids.clone();
        let latest_reply = path.iter().rev().find(|n| matches!(n.kind, NodeKind::Assistant { .. })).map(|n| n.id.clone());
        let target_id = target_id.map(str::to_string);
        let (row_t, row_k, row_style) = (*t, k.clone(), style.clone());
        let turns = col()
            .key("transcript-turns")
            .w_full()
            .gap(gap)
            // A virtual list has to be a growth stack; this one does not animate.
            .growth(GrowthSpec { spring: Spring::NONE, edge: edge::NO_MASK })
            .virtual_rows_key_with(
                ids.len(),
                TURN_ESTIMATE,
                move |_: &Pim, i, emit| emit(&keys[i]),
                move |s: &Pim, i| {
                    let Some((tree, node)) = s.active_tree().and_then(|tree| Some((tree, tree.nodes.get(&ids[i])?))) else { return col() };
                    let latest = latest_reply.as_deref() == Some(node.id.as_str());
                    let dimmed_by_reply = target_id.as_deref().is_some_and(|tid| tid != node.id);
                    let is_reply_target = target_id.as_deref() == Some(node.id.as_str());
                    let mut layer = Vec::new();
                    tree_node_el(
                        s,
                        tree,
                        node,
                        latest,
                        is_reply_target,
                        dimmed_by_reply,
                        center_w,
                        pad_x,
                        content_max_w,
                        peek_w,
                        &row_t,
                        &row_k,
                        &row_style,
                        &mut layer,
                    )
                },
            )
            .on_visible_rows(|s: &mut Pim, rows| {
                s.transcript_shows_from(rows.start);
                false
            });
        column = column.child(turns);
        if let Some(act) = &tree.trailing_activity {
            column = column.child(centered_row(center_w, pad_x, None, activity(s, act, "", content_max_w, t), None));
        }
    }

    for queued in &chat.queue {
        let (steer, cancel) = (queued.id, queued.id);
        column = column.child(centered_row(
            center_w,
            pad_x,
            None,
            row()
                .key(format!("queued-{}", queued.id))
                .w_full()
                .gap(8.0)
                .center_y()
                .justify_end()
                .child(if t.phone {
                    meta(&queued_line(queued), t.muted_foreground).truncate().shrink()
                } else {
                    meta(&queued_line(queued), t.muted_foreground)
                })
                .child(ghost(&format!("queued-steer-{}", queued.id), "Send now", t, move |s| s.steer_queued(steer)))
                .child(ghost(&format!("queued-cancel-{}", queued.id), "Cancel", t, move |s| s.cancel_queued(cancel))),
            None,
        ));
    }

    if let Some(chat_id) = s.active_chat_id() {
        for approval in s.approvals_for(chat_id) {
            column = column.child(centered_row(center_w, pad_x, None, approval_card(s, approval, t), None));
        }
    }

    if chat.can_retry() {
        column = column.child(centered_row(
            center_w,
            pad_x,
            None,
            row().w_full().gap(10.0).center_y().child(meta("The model could not answer this time.", t.muted_foreground)).child(pill(
                "retry",
                "Try again",
                t,
                |s| s.retry_chat(),
            )),
            None,
        ));
    }

    let has_running_tail = tree.is_some_and(|tr| tr.trailing_activity.as_ref().is_some_and(|a| a.running))
        || tree.is_some_and(|tr| tr.active_path().last().is_some_and(|n| matches!(n.kind, NodeKind::Assistant { streaming: true, .. })));
    if chat.running() && !has_running_tail {
        column = column.child(centered_row(center_w, pad_x, None, working(t, k), None));
    }

    column = column.child(el().key("transcript-end").h(if t.phone { composer::COMPACT_CLEARANCE } else { composer::CLEARANCE }));

    col().key("transcript").w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: true }).child(column)
}

/// What stands above the oldest loaded turn. Its height never changes, so nothing below it moves as it does.
fn history_start(chat: &ChatView, t: &Tokens) -> El {
    let line = row().key("history-start").w_full().h(32.0).gap(10.0).center();
    match (chat.next_before.is_some(), chat.earlier) {
        (false, _) => line.child(meta("Beginning of conversation", t.muted_foreground)),
        (true, Earlier::Loading) => line.child(meta("Loading earlier messages…", t.muted_foreground)),
        (true, Earlier::Failed) => {
            line.child(meta("Earlier messages did not load.", t.muted_foreground)).child(ghost("load-earlier", "Retry", t, |s| s.load_earlier()))
        }
        // More is asked for as soon as the turns near here are in view.
        (true, Earlier::Idle) => line,
    }
}

/// Renders one node along the active branch, keeping the active turn strictly in the fixed centered column
/// (matching non-forked turns pixel-for-pixel) while any dimmed (~28% opacity) left/right adjacent sibling peeks
/// live exclusively in the outer margin gutters.
#[allow(clippy::too_many_arguments)]
fn tree_node_el(
    s: &Pim,
    _tree: &ConversationTree,
    node: &TreeNode,
    latest: bool,
    is_reply_target: bool,
    dimmed_by_reply: bool,
    center_w: f32,
    pad_x: f32,
    content_max_w: f32,
    _peek_w: Option<f32>,
    t: &Tokens,
    k: &Kit,
    style: &MarkdownStyle,
    layer: &mut Vec<El>,
) -> El {
    let main_el = render_node_body(s, node, latest, is_reply_target, content_max_w, t, k, style, layer);
    let main_el = if dimmed_by_reply { main_el.opacity(0.52) } else { main_el };
    let body_box = col().key(format!("turn-active-{}", node.id)).w_full().child(main_el);
    centered_row(center_w, pad_x, None, body_box, None)
}

#[allow(clippy::too_many_arguments)]
fn render_node_body(
    s: &Pim,
    node: &TreeNode,
    latest: bool,
    is_reply_target: bool,
    content_max_w: f32,
    t: &Tokens,
    k: &Kit,
    style: &MarkdownStyle,
    layer: &mut Vec<El>,
) -> El {
    // The size of a message's action buttons.
    let chip = if s.mobile { 40.0 } else { 26.0 };
    match &node.kind {
        NodeKind::User { text: body, images, sources } => {
            let clean_body = strip_upload_links(body);
            // A long message wraps at the column, which on a phone is narrower than a bubble's widest.
            let widest = if content_max_w < 400.0 { content_max_w } else { 520.0 };
            // A phone's bubble stops short of the far edge, so whose message it is shows at a glance.
            let widest = if t.phone { widest.min(content_max_w * 0.86) } else { widest };
            let mut stack = col().items_end().gap(6.0).max_w(widest);
            if !sources.is_empty() {
                let (mut img_w, mut img_h) = if sources.len() == 1 { (340.0, 260.0) } else { (254.0, 190.0) };
                // A phone's column is narrower than two of these side by side.
                if content_max_w < 400.0 {
                    let per_row = sources.len().min(2) as f32;
                    let width = f32::min(img_w, (content_max_w - 6.0 * (per_row - 1.0)) / per_row);
                    (img_w, img_h) = (width, img_h * width / img_w);
                }
                for (chunk_idx, chunk) in sources.chunks(2).enumerate() {
                    let mut imgs = row().justify_end().gap(6.0);
                    for (offset, source) in chunk.iter().enumerate() {
                        let n = chunk_idx * 2 + offset;
                        let key = match source {
                            ImageSource::Url(url) => url.clone(),
                            ImageSource::Inline { .. } => inline_key(&node.id, n),
                        };
                        imgs = imgs.child(image_el(s, &key, format!("user-image-{}-{n}", node.id), img_w, img_h, t));
                    }
                    stack = stack.child(imgs);
                }
            }
            if *images > sources.len() {
                let hidden = *images - sources.len();
                stack = stack.child(meta(&format!("{hidden} image{}", if hidden == 1 { "" } else { "s" }), t.muted_foreground));
            }
            for (n, name) in uploaded_file_names(body).into_iter().enumerate() {
                stack = stack.child(
                    row()
                        .key(format!("user-file-{}-{n}", node.id))
                        .h(26.0)
                        .px(10.0)
                        .radius(13.0)
                        .gap(6.0)
                        .center_y()
                        .fill(t.bubble)
                        .border(1.0, t.card_border)
                        .child(icon_el(LucideIcon::Paperclip, 12.5, t.muted_foreground))
                        .child(text(name).font(font(12.0, 500.0)).color(t.bubble_foreground)),
                );
            }
            if !clean_body.is_empty() {
                let bubble = col()
                    .key(format!("user-{}", node.id))
                    .max_w(widest)
                    .px(16.0)
                    .py(10.5)
                    .radius(if t.phone { 20.0 } else { 16.0 })
                    .continuous_corners()
                    .gap(6.0)
                    .fill(t.bubble)
                    .child(text(clean_body.clone()).font(t.body_font(400.0)).color(t.bubble_foreground).wrap().selectable(true));
                let bubble = if t.phone { bubble } else { bubble.border(1.0, t.card_border) };
                stack = stack.child(bubble);
            }
            let user_time = format_message_time(s.now_ms, node.timestamp);
            if t.phone {
                let shown = actions_shown(s, &node.id);
                let mut stack = stack.key(format!("user-turn-{}", node.id)).on_background_press(toggle_actions(node.id.clone()));
                if shown {
                    let mut bar = row().key(format!("user-actions-{}", node.id)).gap(4.0).center_y().justify_end();
                    if !user_time.is_empty() {
                        bar = bar.child(row().pr(8.0).child(text(user_time).font(font(12.0, 400.0)).color(t.muted_foreground)));
                    }
                    if !clean_body.trim().is_empty() {
                        let copied = clean_body.clone();
                        bar = bar.child(message_action(&format!("copy-msg-{}", node.id), LucideIcon::Copy, "Copy", true, t, move |s| {
                            s.pending_copy = Some(copied.clone())
                        }));
                    }
                    let id = node.id.clone();
                    bar = bar.child(message_action(&format!("retry-msg-{}", node.id), LucideIcon::RotateCcw, "Retry", true, t, move |s| {
                        s.retry_message(&id)
                    }));
                    stack = stack.child(bar);
                }
                return row().w_full().justify_end().items_end().child(stack);
            }
            let id_retry = node.id.clone();
            let copied_user = clean_body.clone();
            let mut user_meta = row().key(format!("user-actions-{}", node.id)).pt(2.0).gap(6.0).center_y();
            let mut user_btns = row().gap(2.0).center_y().group_opacity(if s.mobile { 1.0 } else { 0.0 }, 1.0).child(action_chip(
                &format!("retry-msg-{}", node.id),
                LucideIcon::RotateCcw,
                "Retry",
                false,
                chip,
                t,
                move |s| s.retry_message(&id_retry),
            ));
            if !copied_user.trim().is_empty() {
                user_btns = user_btns.child(action_chip(
                    &format!("copy-msg-{}", node.id),
                    LucideIcon::Copy,
                    "Copy",
                    false,
                    chip,
                    t,
                    move |s| s.pending_copy = Some(copied_user.clone()),
                ));
            }
            user_meta = user_meta.child(user_btns);
            if !user_time.is_empty() {
                user_meta = user_meta.child(text(user_time).font(font(11.0, 400.0)).color(t.muted_foreground.alpha(0.75)));
            }
            stack = stack.child(user_meta);
            row().w_full().justify_end().items_end().hover_group().child(stack)
        }
        NodeKind::System { text: title, detail } => event_notice(s, &node.id, title, detail.as_deref(), t),
        NodeKind::Compaction { summary, .. } => {
            let _ = is_reply_target;
            let raw_summary = summary.trim();
            let has_body = !raw_summary.is_empty() && raw_summary != "Earlier messages were summarized.";
            let expand_key = format!("compaction-{}", node.id);
            let open = has_body && s.expanded.contains(&expand_key);
            let toggle_key = expand_key.clone();
            let mut pill = row()
                .key(format!("compaction-toggle-{}", node.id))
                .px(10.0)
                .py(4.0)
                .gap(5.0)
                .radius(999.0)
                .center_y()
                .child(meta("Earlier messages were summarized", t.muted_foreground));
            if has_body {
                pill = pill
                    .role("button")
                    .label(if open { "Hide compaction summary" } else { "Show compaction summary" })
                    .help(if open { "Hide compaction summary" } else { "Show compaction summary" })
                    .focusable(true)
                    .hover_fill(t.muted)
                    .child(icon_el(
                        if open { LucideIcon::ChevronDown } else { LucideIcon::ChevronRight },
                        12.0,
                        t.muted_foreground,
                    ))
                    .on_press(move |s: &mut Pim| {
                        if !s.expanded.remove(&toggle_key) {
                            s.expanded.insert(toggle_key.clone());
                        }
                    });
            }
            let divider = row()
                .w_full()
                .gap(10.0)
                .center_y()
                .child(el().grow(1.0).h(1.0).fill(t.border))
                .child(pill)
                .child(el().grow(1.0).h(1.0).fill(t.border));
            let mut box_col = col().key(expand_key).w_full().gap(8.0).child(divider);
            if open {
                let body = markdown_el(s, raw_summary, format!("compaction-body-{}", node.id), false, 700.0, t, style);
                box_col = box_col.child(
                    col()
                        .key(format!("compaction-card-{}", node.id))
                        .w_full()
                        .px(14.0)
                        .py(12.0)
                        .radius(10.0)
                        .continuous_corners()
                        .fill(t.muted.alpha(0.55))
                        .border(1.0, t.border)
                        .child(body),
                );
            }
            box_col
        }
        NodeKind::Assistant { text: whole, blocks, error, streaming, cost_usd, activity: act } => {
            let mut content = col().key(format!("assistant-{}", node.id)).w_full().min_w(0.0).gap(8.0).hover_group();
            if let Some(act_summary) = act {
                content = content.child(activity(s, act_summary, "", content_max_w, t));
            }
            content = render_assistant_blocks(s, content, &node.id, "", blocks, error.as_deref(), *streaming, content_max_w, 420.0, t, k, style, layer);

            // Per-message footer under each assistant response: always-visible timestamp + hover actions (Retry, Fork, Copy) + cost.
            if t.phone {
                if !*streaming {
                    if latest || actions_shown(s, &node.id) {
                        content = content.child(reply_actions(s, node, whole, *cost_usd, t));
                    }
                    if !latest {
                        content = content.on_background_press(toggle_actions(node.id.clone()));
                    }
                }
            } else if !*streaming {
                let _ = is_reply_target;
                let id_retry = node.id.clone();
                let id_fork = node.id.clone();
                let asst_time = format_message_time(s.now_ms, node.timestamp);
                let mut hover_btns = row()
                    .gap(2.0)
                    .center_y()
                    .group_opacity(if s.mobile { 1.0 } else { 0.0 }, 1.0)
                    .child(action_chip(&format!("retry-msg-{}", node.id), LucideIcon::RotateCcw, "Retry", false, chip, t, move |s| {
                        s.retry_message(&id_retry);
                    }))
                    .child(action_chip(&format!("fork-msg-{}", node.id), LucideIcon::GitBranch, "Fork", false, chip, t, move |s| {
                        s.fork_from_message(&id_fork);
                    }));
                if !whole.trim().is_empty() {
                    let copied = whole.clone();
                    hover_btns = hover_btns.child(action_chip(&format!("copy-msg-{}", node.id), LucideIcon::Copy, "Copy", false, chip, t, move |s| {
                        s.pending_copy = Some(copied.clone());
                    }));
                }
                let mut footer = row().key(format!("actions-{}", node.id)).w_full().pt(4.0).gap(8.0).center_y();
                if !asst_time.is_empty() {
                    footer = footer.child(text(asst_time).font(font(11.0, 400.0)).color(t.muted_foreground.alpha(0.75)));
                }
                footer = footer.child(hover_btns);
                if let Some(cost) = cost_usd {
                    footer = footer.child(spacer()).child(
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
                content = content.child(footer);
            }

            // Full-width unbubbled editorial assistant layout (no per-message avatar clutter).
            content
        }
    }
}

/// Whether a tap has shown a message's actions on a phone.
fn actions_shown(s: &Pim, id: &str) -> bool {
    s.expanded.contains(&format!("msg-actions-{id}"))
}

/// Shows one message's actions and puts away any other's.
fn toggle_actions(id: String) -> impl Fn(&mut Pim) + 'static {
    move |s: &mut Pim| {
        let key = format!("msg-actions-{id}");
        let shown = s.expanded.contains(&key);
        s.expanded.retain(|k| !k.starts_with("msg-actions-"));
        if !shown {
            s.expanded.insert(key);
        }
    }
}

/// A finger-sized message action. Its glyph sits at the outer edge of the target, so a row of them lines up with the
/// text above (`trailing`: with the right edge of the bubble above).
fn message_action(key: &str, icon: LucideIcon, label: &str, trailing: bool, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    let target = row().key(key.to_string()).size(composer::TOUCH, composer::TOUCH).center_y();
    let target = if trailing { target.justify_end() } else { target };
    target
        .role("button")
        .label(label.to_string())
        .focusable(true)
        .press_scale(0.86)
        .child(icon_el(icon, 18.0, t.muted_foreground))
        .on_press(move |s: &mut Pim| on_press(s))
}

/// A reply's actions on a phone, with when it was said and what it cost.
fn reply_actions(s: &Pim, node: &TreeNode, whole: &str, cost_usd: Option<f64>, t: &Tokens) -> El {
    let mut bar = row().key(format!("actions-{}", node.id)).w_full().gap(4.0).center_y();
    if !whole.trim().is_empty() {
        let copied = whole.to_string();
        bar = bar.child(message_action(&format!("copy-msg-{}", node.id), LucideIcon::Copy, "Copy", false, t, move |s| {
            s.pending_copy = Some(copied.clone())
        }));
    }
    let (retry, fork) = (node.id.clone(), node.id.clone());
    bar = bar
        .child(message_action(&format!("retry-msg-{}", node.id), LucideIcon::RotateCcw, "Retry", false, t, move |s| s.retry_message(&retry)))
        .child(message_action(&format!("fork-msg-{}", node.id), LucideIcon::GitBranch, "Fork", false, t, move |s| s.fork_from_message(&fork)))
        .child(spacer());
    let said = [Some(format_message_time(s.now_ms, node.timestamp)).filter(|t| !t.is_empty()), cost_usd.map(format_cost)];
    let said = said.into_iter().flatten().collect::<Vec<_>>().join(" · ");
    if !said.is_empty() {
        bar = bar.child(text(said).key(format!("cost-msg-{}", node.id)).font(font(12.0, 400.0)).color(t.muted_foreground));
    }
    bar
}

/// Something Pim or another agent told the agent: a centered muted line, which, when there is more to read than its
/// title, opens a card with the whole of it (the web app's `EventNotice`). Nothing in it can widen the column.
fn event_notice(s: &Pim, id: &str, title: &str, detail: Option<&str>, t: &Tokens) -> El {
    let icon = if title.starts_with("Trigger:") || title.starts_with("Scheduled task") {
        LucideIcon::Clock
    } else if title.starts_with("Coding thread ") {
        LucideIcon::Code2
    } else if title.starts_with("Approval ") {
        LucideIcon::ShieldCheck
    } else {
        LucideIcon::Bell
    };
    let expand_key = format!("notice-{id}");
    let open = detail.is_some() && s.expanded.contains(&expand_key);
    let mut line = row().key(format!("notice-toggle-{id}")).min_w(0.0).shrink().px(10.0).py(4.0).gap(6.0).radius(8.0).center_y().child(icon_el(
        icon,
        13.0,
        t.muted_foreground,
    ));
    let label = meta(title, t.muted_foreground).key(format!("notice-title-{id}"));
    if detail.is_some() {
        let toggle_key = expand_key.clone();
        line = line
            .role("button")
            .label(title.to_string())
            .help(if open { "Hide notice" } else { "Show notice" })
            .expanded(open)
            .focusable(true)
            .hover_fill(t.muted)
            .child(label.truncate())
            .child(icon_el(if open { LucideIcon::ChevronDown } else { LucideIcon::ChevronRight }, 12.0, t.muted_foreground))
            .on_press(move |s: &mut Pim| {
                if !s.expanded.remove(&toggle_key) {
                    s.expanded.insert(toggle_key.clone());
                }
            });
    } else {
        line = line.child(label.min_w(0.0).shrink().wrap().wrap_anywhere());
    }
    let mut notice = col().key(format!("system-{id}")).w_full().min_w(0.0).gap(8.0).child(row().w_full().min_w(0.0).justify_center().child(line));
    if let Some(whole) = detail.filter(|_| open) {
        notice = notice.child(
            col()
                .key(format!("notice-card-{id}"))
                .w_full()
                .min_w(0.0)
                .px(14.0)
                .py(12.0)
                .radius(10.0)
                .continuous_corners()
                .fill(t.muted)
                .border(1.0, t.border)
                .child(
                    text(whole.to_string())
                        .key(format!("notice-detail-{id}"))
                        .w_full()
                        .font(font(META, 400.0).mono())
                        .color(t.muted_foreground)
                        .wrap()
                        .wrap_anywhere()
                        .selectable(true),
                ),
        );
    }
    notice
}

/// Subtle per-message action pill (`Reply`, `Retry`, `Compact`, `Copy`); highlights in Apple cobalt when active.

pub(super) fn render_assistant_blocks(
    s: &Pim,
    mut content: El,
    node_id: &str,
    key_prefix: &str,
    blocks: &[Block],
    error: Option<&str>,
    streaming: bool,
    content_max_w: f32,
    image_max_h: f32,
    t: &Tokens,
    k: &Kit,
    style: &MarkdownStyle,
    layer: &mut Vec<El>,
) -> El {
    let sources: Vec<&str> = blocks
        .iter()
        .filter_map(|b| match b {
            Block::Fence { kind: FenceKind::Ui, source, .. } => Some(source.as_str()),
            _ => None,
        })
        .collect();
    let mut ids = ui_block_ids(&sources).into_iter();

    for (n, block) in blocks.iter().enumerate() {
        content = content.child(match block {
            Block::Markdown(src) => markdown_el(
                s,
                src,
                format!("{key_prefix}md-{node_id}-{n}"),
                streaming && n + 1 == blocks.len(),
                content_max_w,
                t,
                style,
            ),
            Block::Image(source) => {
                let key = match source {
                    ImageSource::Url(url) => url.clone(),
                    ImageSource::Inline { .. } => inline_key(&format!("{node_id}-blk"), n),
                };
                image_el(
                    s,
                    &key,
                    format!("{key_prefix}assistant-block-image-{node_id}-{n}"),
                    content_max_w,
                    image_max_h,
                    t,
                )
            }
            Block::Fence { kind: FenceKind::Ui, source, open, .. } => {
                let block_id = ids.next().unwrap_or_default();
                // A phone's card is as wide as its column, less the card's own padding.
                let ui_w = if t.phone { content_max_w - 30.0 } else { 640.0 };
                ui_block(s, &ui_key(node_id, &block_id), source, *open, ui_w, t, k, layer)
            }
            Block::Fence { kind: FenceKind::Gallery, source, open, .. } => gallery(s, source, *open, n, content_max_w, t),
            Block::Fence { kind: kind @ (FenceKind::Cards | FenceKind::Videos), source, open, .. } => {
                cards(s, source, *open, *kind, n, content_max_w, t)
            }
            Block::Fence { language, source, .. } => {
                let copied = source.clone();
                let fenced = format!("```{language}
{source}
```");
                col()
                    .key(format!("{key_prefix}code-{node_id}-{n}"))
                    .w_full()
                    .gap(2.0)
                    .child(
                        row()
                            .w_full()
                            .justify_end()
                            .child(ghost(&format!("{key_prefix}copy-code-{node_id}-{n}"), "Copy", t, move |s| {
                                s.pending_copy = Some(copied.clone())
                            })),
                    )
                    .child(markdown_el(
                        s,
                        &fenced,
                        format!("{key_prefix}md-code-{node_id}-{n}"),
                        false,
                        content_max_w,
                        t,
                        style,
                    ))
            }
        });
    }
    if let Some(err) = error {
        content = content.child(text(err.to_string()).font(t.meta_font(400.0)).color(t.destructive).wrap());
    }
    content
}

/// What a message waiting behind the run is listed as: its first words, or its pictures when it has none.
pub(super) fn queued_line(queued: &Queued) -> String {
    let text = queued.text();
    let words = match (text.trim().is_empty(), queued.images()) {
        (true, 1) => "1 image".to_string(),
        (true, n) if n > 1 => format!("{n} images"),
        _ => pim_client::transcript::truncate(&text, 80),
    };
    format!("Queued: {words}")
}

fn action_chip(key: &str, ic: LucideIcon, label: &str, active: bool, side: f32, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    let fg = if active { t.primary_foreground } else { t.muted_foreground };
    let bg = if active { t.primary } else { Color::TRANSPARENT };
    let hover = if active { t.primary } else { t.secondary };
    row()
        .key(key.to_string())
        .size(side, side)
        .radius(7.0)
        .continuous_corners()
        .center()
        .role("button")
        .label(label.to_string())
        .help(label.to_string())
        .checked(active)
        .focusable(true)
        .fill(bg)
        .hover_fill(hover)
        .child(icon_el(ic, 14.0, fg))
        .on_press(move |s: &mut Pim| on_press(s))
}

fn working(t: &Tokens, k: &Kit) -> El {
    row()
        .h(24.0)
        .gap(8.0)
        .center_y()
        .child({
            let _ = k;
            crate::icons::thinking_brain_el(Some("high"), 15.0, t.primary)
        })
        .child(meta("Working…", t.muted_foreground))
}

pub fn markdown_style(t: &Tokens, k: &Kit) -> MarkdownStyle {
    // On a phone prose matches the size a message is typed and quoted at.
    if t.phone {
        return MarkdownStyle::from_kit(&k.with_text_scale(t.body_size / k.ty.body.size)).link(t.link);
    }
    MarkdownStyle::from_kit(k).link(t.link)
}

pub(super) fn markdown_el(s: &Pim, src: &str, key: String, streaming: bool, max_w: f32, t: &Tokens, style: &MarkdownStyle) -> El {
    if crate::math::contains_math(src) {
        let segments = crate::math::split_and_format(src);
        if segments.len() == 1 {
            if let crate::math::Segment::Markdown(formatted) = &segments[0] {
                return markdown_plain_el(s, formatted, key, streaming, max_w, t, style);
            }
        }
        let mut stack = col().key(format!("{key}-math")).w_full().min_w(0.0).gap(8.0);
        for (idx, seg) in segments.into_iter().enumerate() {
            match seg {
                crate::math::Segment::Markdown(md) => {
                    if !md.trim().is_empty() {
                        stack = stack.child(markdown_plain_el(s, &md, format!("{key}-s{idx}"), streaming, max_w, t, style));
                    }
                }
                crate::math::Segment::DisplayMath(expr) => {
                    stack = stack.child(crate::math::render_display_math(&expr, format!("{key}-eq{idx}"), t));
                }
            }
        }
        return stack;
    }
    markdown_plain_el(s, src, key, streaming, max_w, t, style)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum MdPiece {
    Markdown(String),
    Image { alt: String, url: String },
}

/// Splits a Markdown fragment around Pim-hosted ![alt](url) images (skipping inline code spans
/// and backslash escapes) so images always render at their exact location in the response, even
/// inside bullet lists, numbered lists, blockquotes, links, or angle-bracketed paths with spaces.
fn split_markdown_images(src: &str) -> Vec<MdPiece> {
    if !src.contains("![") {
        return vec![MdPiece::Markdown(src.to_string())];
    }
    let bytes = src.as_bytes();
    let mut pieces = Vec::new();
    let mut seg_start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        // Skip inline code spans (one or more backticks).
        if bytes[i] == 0x60 {
            let start = i;
            while i < bytes.len() && bytes[i] == 0x60 {
                i += 1;
            }
            let ticks = i - start;
            let mut found_end = false;
            while i < bytes.len() {
                if bytes[i] == 0x60 {
                    let c_start = i;
                    while i < bytes.len() && bytes[i] == 0x60 {
                        i += 1;
                    }
                    if i - c_start == ticks {
                        found_end = true;
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            if !found_end {
                i = start + ticks;
            }
            continue;
        }
        // Skip backslash escapes.
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        // Parse ![alt](dest)
        if bytes[i] == b'!' && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            let img_start = i;
            let alt_start = i + 2;
            let mut j = alt_start;
            let mut bracket_depth = 1usize;
            while j < bytes.len() && bracket_depth > 0 {
                if bytes[j] == b'\\' && j + 1 < bytes.len() {
                    j += 2;
                    continue;
                }
                match bytes[j] {
                    b'[' => bracket_depth += 1,
                    b']' => bracket_depth -= 1,
                    _ => {}
                }
                j += 1;
            }
            if bracket_depth == 0 && j < bytes.len() && bytes[j] == b'(' {
                let alt_end = j - 1;
                j += 1;
                while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
                    j += 1;
                }
                let parsed: Option<(&str, usize)> = if j < bytes.len() && bytes[j] == b'<' {
                    let dst_start = j + 1;
                    j = dst_start;
                    while j < bytes.len() && bytes[j] != b'>' && bytes[j] != b'\n' {
                        if bytes[j] == b'\\' && j + 1 < bytes.len() {
                            j += 2;
                        } else {
                            j += 1;
                        }
                    }
                    if j < bytes.len() && bytes[j] == b'>' {
                        let dst = &src[dst_start..j];
                        let mut close = j + 1;
                        while close < bytes.len() && bytes[close] != b')' && bytes[close] != b'\n' {
                            close += 1;
                        }
                        if close < bytes.len() && bytes[close] == b')' {
                            Some((dst, close + 1))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                } else {
                    let dst_start = j;
                    let mut paren_depth = 0usize;
                    let mut dst_end = None;
                    while j < bytes.len() {
                        if bytes[j] == b'\\' && j + 1 < bytes.len() {
                            j += 2;
                            continue;
                        }
                        match bytes[j] {
                            b'(' => paren_depth += 1,
                            b')' => {
                                if paren_depth == 0 {
                                    if dst_end.is_none() {
                                        dst_end = Some(j);
                                    }
                                    break;
                                }
                                paren_depth -= 1;
                            }
                            b' ' | b'\t' if paren_depth == 0 => {
                                if dst_end.is_none() {
                                    dst_end = Some(j);
                                }
                            }
                            b'\n' => break,
                            _ => {}
                        }
                        j += 1;
                    }
                    if j < bytes.len() && bytes[j] == b')' {
                        let end = dst_end.unwrap_or(j);
                        Some((&src[dst_start..end], j + 1))
                    } else {
                        None
                    }
                };
                if let Some((raw_dst, img_end)) = parsed {
                    let url = raw_dst.trim();
                    if crate::images::api_path(url).is_some() {
                        let before = src[seg_start..img_start].trim();
                        if !before.trim().is_empty() {
                            pieces.push(MdPiece::Markdown(before.to_string()));
                        }
                        pieces.push(MdPiece::Image {
                            alt: src[alt_start..alt_end].trim().to_string(),
                            url: url.to_string(),
                        });
                        seg_start = img_end;
                        i = img_end;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    if seg_start < src.len() {
        let tail = src[seg_start..].trim_start();
        if !tail.trim().is_empty() {
            pieces.push(MdPiece::Markdown(tail.to_string()));
        }
    }
    if pieces.is_empty() {
        pieces.push(MdPiece::Markdown(src.to_string()));
    }
    pieces
}

fn markdown_plain_el(s: &Pim, src: &str, key: String, streaming: bool, max_w: f32, t: &Tokens, style: &MarkdownStyle) -> El {
    let pieces = split_markdown_images(src);
    if pieces.len() == 1 {
        if let MdPiece::Markdown(md) = &pieces[0] {
            return render_markdown_chunk(md, key, streaming, style);
        }
    }
    let img_max_w = max_w.max(200.0);
    let img_max_h = 480.0;
    let total = pieces.len();
    let mut stack = col().key(format!("{key}-imgs")).w_full().min_w(0.0).gap(8.0);
    for (idx, piece) in pieces.into_iter().enumerate() {
        match piece {
            MdPiece::Markdown(md) => {
                if !md.trim().is_empty() {
                    stack = stack.child(render_markdown_chunk(&md, format!("{key}-p{idx}"), streaming && idx + 1 == total, style));
                }
            }
            MdPiece::Image { alt, url } => {
                let caption = (!alt.is_empty()).then_some(alt);
                stack = stack.child(image_el_captioned(
                    s,
                    &url,
                    format!("md-image-{}", url.trim()),
                    img_max_w,
                    img_max_h,
                    caption,
                    t,
                ));
            }
        }
    }
    stack
}

fn render_markdown_chunk(src: &str, key: String, streaming: bool, style: &MarkdownStyle) -> El {
    Markdown::new(src.to_string())
        .key(key)
        .streaming(streaming)
        .selectable(true)
        .missing_image(MissingImage::AltText)
        .on_link(|s: &mut Pim, url: &str| s.pending_open = Some(url.to_string()))
        .render(style)
}

/// The agent's work as a disclosure: its header opens and closes it at any time, and the steps, with the pictures
/// their tools returned, are drawn only while it is open.
pub(super) fn activity(s: &Pim, act: &ActivitySummary, key_prefix: &str, max_w: f32, t: &Tokens) -> El {
    let open = s.activity_open(act);
    let n_steps = act.steps.len();
    let steps_str = format!("{n_steps} step{}", if n_steps == 1 { "" } else { "s" });
    let label = if act.running {
        if n_steps > 0 { format!("Working… · {steps_str}") } else { "Working…".to_string() }
    } else {
        match act.seconds {
            Some(n) if n > 0 && n_steps > 0 => format!("Worked for {n}s · {steps_str}"),
            Some(n) if n > 0 => format!("Worked for {n}s"),
            _ => format!("Used {steps_str}"),
        }
    };
    let toggle_id = act.id.clone();
    let head = row()
        .key(format!("{key_prefix}activity-{}", act.id))
        .h(if t.phone { 32.0 } else { 24.0 })
        .gap(5.0)
        .center_y()
        .role("button")
        .label(label.clone())
        .expanded(open)
        .focusable(true)
        .child(text(label.clone()).font(font(if t.phone { 13.5 } else { 12.5 }, 500.0)).color(t.muted_foreground))
        .child(icon_el(if open { LucideIcon::ChevronDown } else { LucideIcon::ChevronRight }, 12.5, t.muted_foreground))
        .on_press(move |s: &mut Pim| s.set_activity_open(&toggle_id, !open));
    let mut column = col().w_full().gap(6.0).child(row().child(head));
    if open {
        let mut list = col().w_full().pl(14.0).py(2.0).gap(8.0).border_sides([0.0, 0.0, 0.0, 1.0], t.border);
        for (i, step) in act.steps.iter().enumerate() {
            let running_step = matches!(step, Step::Tool { status: StepStatus::Running, .. });
            let (mark_el, ink) = match step {
                Step::Thinking { .. } => (crate::icons::thinking_brain_el(Some("medium"), 13.5, t.muted_foreground), t.muted_foreground),
                Step::Tool { status: StepStatus::Failed, .. } => (icon_el(LucideIcon::Wrench, 13.0, t.destructive), t.destructive),
                Step::Tool { .. } => (icon_el(LucideIcon::Wrench, 13.0, t.muted_foreground), t.muted_foreground),
            };
            let summary = text(step.label().to_string()).font(t.meta_font(400.0)).color(if running_step { t.foreground } else { ink }).truncate().shrink();
            let line = row().gap(10.0).center_y().child(mark_el).child(summary);
            list = match step {
                // A Code Mode call's line is its own disclosure.
                Step::Tool { id, status, code: Some(code), .. } => {
                    let shown = s.call_open(&act.id, id);
                    let (activity_id, call_id) = (act.id.clone(), id.clone());
                    let line = line
                        .key(format!("{key_prefix}call-{}-{id}", act.id))
                        .radius(6.0)
                        .role("button")
                        .label(format!("{}, script and result", step.label()))
                        .expanded(shown)
                        .focusable(true)
                        .hover_fill(t.muted)
                        .child(icon_el(if shown { LucideIcon::ChevronDown } else { LucideIcon::ChevronRight }, 12.0, t.muted_foreground))
                        .on_press(move |s: &mut Pim| s.set_call_open(&activity_id, &call_id, !shown));
                    let list = list.child(line);
                    if shown {
                        let key = format!("{key_prefix}{}-{id}", act.id);
                        list.child(code_run(s, &key, code, *status, t))
                    } else {
                        list
                    }
                }
                _ => list.child(line),
            };
            if let Step::Tool { images, .. } = step
                && !images.is_empty()
            {
                let mut pictures = col().w_full().pl(23.0).gap(6.0).items_start();
                for (n, image) in images.iter().enumerate() {
                    let element = format!("{key_prefix}tool-image-{}-{i}-{n}", act.id);
                    pictures = pictures.child(image_el(s, &image.key, element, (max_w - 38.0).min(360.0), 240.0, t));
                }
                list = list.child(pictures);
            }
        }
        column = column.child(list);
    }
    column
}

/// A Code Mode call's script and result, as literal text: nothing in them is read as Markdown, followed or run.
fn code_run(s: &Pim, key: &str, code: &CodeRun, status: StepStatus, t: &Tokens) -> El {
    let running = s.chat.as_ref().is_some_and(|c| c.running());
    let block = |name: String, parts: &[String], ink: Color| {
        let mut body = col().key(name).w_full().max_h(260.0).scroll(ScrollSpec::default()).px(10.0).py(8.0).gap(8.0).radius(8.0).fill(t.muted);
        for part in parts {
            // Minified code and long paths have no space to break at: they break wherever they must, never cut off.
            body = body.child(text(part.clone()).font(font(META, 400.0).mono()).color(ink).wrap().wrap_anywhere().selectable(true));
        }
        body
    };
    let mut column = col().w_full().pl(23.0).gap(4.0).child(meta("Script", t.muted_foreground));
    column = if code.script.is_empty() {
        column.child(meta(if running && status == StepStatus::Running { "Being written…" } else { "Not loaded" }, t.muted_foreground))
    } else {
        column.child(block(format!("call-script-{key}"), std::slice::from_ref(&code.script), t.foreground))
    };
    let failed = status == StepStatus::Failed;
    column = column.child(meta(if failed { "Error" } else { "Result" }, if failed { t.destructive } else { t.muted_foreground }));
    match &code.output {
        Some(parts) if parts.iter().any(|p| !p.is_empty()) => {
            column.child(block(format!("call-result-{key}"), parts, if failed { t.destructive } else { t.foreground }))
        }
        Some(_) => column.child(meta("No text output", t.muted_foreground)),
        None => column.child(meta(if running { "Waiting for the result…" } else { "No result" }, t.muted_foreground)),
    }
}

pub(super) fn image_el(s: &Pim, key: &str, element_key: String, max_w: f32, max_h: f32, t: &Tokens) -> El {
    image_el_captioned(s, key, element_key, max_w, max_h, None, t)
}

pub(super) fn image_el_captioned(s: &Pim, key: &str, element_key: String, max_w: f32, max_h: f32, caption: Option<String>, t: &Tokens) -> El {
    match s.images.get(key.trim()) {
        Some(Slot::Ready { pixels, size, .. }) => {
            let (w, h) = fit(*size, max_w, max_h);
            let lb_key = key.trim().to_string();
            let lb_cap = caption.filter(|c| !c.trim().is_empty());
            el().key(element_key)
                .w(w)
                .h(h)
                .radius(10.0)
                .continuous_corners()
                .border(1.0, t.border)
                .pixels_fit(pixels, SurfaceFit::Fit)
                .role("button")
                .label(lb_cap.clone().unwrap_or_else(|| "Inspect image".into()))
                .help("Click to inspect image")
                .focusable(true)
                .hover_brightness(1.04)
                .on_press(move |s: &mut Pim| s.open_lightbox(lb_key.clone(), lb_cap.clone()))
        }
        Some(Slot::Failed) => row().key(format!("{element_key}-failed")).h(28.0).center_y().child(meta(caption.as_deref().filter(|c| !c.trim().is_empty()).unwrap_or("Could not load this image"), t.muted_foreground)),
        _ => row().key(element_key).w(160.0).h(96.0).radius(10.0).continuous_corners().fill(t.muted).center().child(meta("Loading image…", t.muted_foreground)),
    }
}

fn gallery(s: &Pim, source: &str, open: bool, n: usize, max_w: f32, t: &Tokens) -> El {
    let Some(items) = reply_items(source) else {
        return row().h(24.0).center_y().child(meta(if open { "Loading images…" } else { "Could not read this gallery" }, t.muted_foreground));
    };
    let mut list = col().key(format!("gallery-{n}")).w_full().gap(12.0);
    for (i, item) in items.iter().enumerate() {
        let mut tile = col().key(format!("gallery-item-{n}-{i}")).w_full().gap(6.0);
        let cap = item.caption.as_ref().or(item.title.as_ref()).filter(|c| !c.trim().is_empty()).cloned();
        if let Some(image) = &item.image {
            tile = tile.child(image_el_captioned(s, image, format!("gallery-image-{n}-{i}"), max_w, 420.0, cap.clone(), t));
        }
        if let Some(caption) = item.caption.as_ref().or(item.title.as_ref()).filter(|c| !c.trim().is_empty()) {
            tile = tile.child(meta(caption, t.muted_foreground).wrap().key(format!("gallery-caption-{n}-{i}")));
        }
        if let Some(url) = item.url.as_ref().and_then(|u| crate::ui_host::safe_https_url(u)) {
            let host = url::Url::parse(&url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_else(|| "link".into());
            tile = tile.child(
                row().child(
                    row()
                        .key(format!("gallery-link-{n}-{i}"))
                        .h(t.control(26.0))
                        .px(if t.phone { 16.0 } else { 10.0 })
                        .radius(t.control(26.0) / 2.0)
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
        list = list.child(tile);
    }
    list
}

fn cards(s: &Pim, source: &str, open: bool, kind: FenceKind, n: usize, max_w: f32, t: &Tokens) -> El {
    let Some(items) = reply_items(source) else {
        return row().h(24.0).center_y().child(meta(if open { "Loading…" } else { "Could not read these cards" }, t.muted_foreground));
    };
    let mut list = col().key(format!("cards-{n}")).w_full().gap(8.0);
    for (i, item) in items.iter().enumerate() {
        let title = item.title.clone().or_else(|| item.caption.clone());
        let mut card =
            col().key(format!("card-{n}-{i}")).w_full().px(14.0).py(12.0).radius(16.0).continuous_corners().gap(6.0).fill(t.surface).border(1.0, t.border);
        if let Some(image) = &item.image {
            card = card.child(image_el_captioned(s, image, format!("card-image-{n}-{i}"), (max_w - 28.0).min(480.0), 340.0, title.clone(), t));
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
                        .h(t.control(28.0))
                        .px(if t.phone { 16.0 } else { 12.0 })
                        .radius(t.control(28.0) / 2.0)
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
    // A decision is a primary control: a finger's size on a phone.
    let button_h = if s.mobile { 40.0 } else { 30.0 };
    match &a.elicitation {
        Some(ask) if !ask.choices.is_empty() => {
            for (n, choice) in ask.choices.iter().enumerate() {
                let (id, value) = (a.id.clone(), choice.value.clone());
                buttons = buttons.child(
                    pill(&format!("choice-{}-{n}", a.id), &choice.label, t, move |s| s.decide_approval(&id, true, false, Some(value.clone()))).h(button_h),
                );
            }
            let id = a.id.clone();
            buttons = buttons.child(pill(&format!("deny-{}", a.id), "Deny", t, move |s| s.decide_approval(&id, false, false, None)).h(button_h));
        }
        _ => {
            let (yes, no) = (a.id.clone(), a.id.clone());
            buttons = buttons
                .child(
                    primary(&format!("approve-{}", a.id), if deciding { "Sending…" } else { "Approve" }, t, !deciding, move |s| {
                        s.decide_approval(&yes, true, false, None)
                    })
                    .h(button_h)
                    .px(14.0),
                )
                .child(pill(&format!("deny-{}", a.id), "Deny", t, move |s| s.decide_approval(&no, false, false, None)).h(button_h));
            if a.tool.is_some() {
                let id = a.id.clone();
                buttons = buttons
                    .child(spacer())
                    .child(ghost(&format!("approve-always-{}", a.id), "Always approve", t, move |s| s.decide_approval(&id, true, true, None)).h(button_h));
            }
        }
    }
    card.child(buttons)
}

/// An inline ```ui block: live when in focus, plus a button to open it full-bleed in Canvas (with PiP chat).
#[allow(clippy::too_many_arguments)]
fn ui_block(s: &Pim, key: &str, source: &str, open: bool, width: f32, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let owned_canvas = key.to_string();
    if s.ui.is_live(key) && s.ui.has(key) {
        let _ = layer;
        let view = crate::pim_openui::render(s, width, t, k);
        return col()
            .key(format!("ui-{key}"))
            .w_full()
            .padding(if t.phone { 14.0 } else { 16.0 })
            .pt(if t.phone { 6.0 } else { 16.0 })
            .gap(if t.phone { 6.0 } else { 10.0 })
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
                    .child(ghost(&format!("open-canvas-ui-{key}"), "Open in canvas", t, move |s| {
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

/// Strips Pim inline upload Markdown links (e.g. [image (152).png](</workspace/uploads/image (152).png>))
/// from a user message body so attached images render cleanly above the bubble without raw file paths.
pub(super) fn strip_upload_links(body: &str) -> String {
    let mut out = Vec::new();
    for line in body.lines() {
        let trimmed = line.trim();
        let is_upload_md =
            trimmed.starts_with('[') && (trimmed.contains("](</workspace/uploads/") || trimmed.contains("](/workspace/uploads/")) && trimmed.ends_with(')');
        if !is_upload_md {
            out.push(line);
        }
    }
    out.join(
        "
",
    )
    .trim()
    .to_string()
}

/// The names of the attached files a user message links that are not pictures (those are drawn as pictures), so a
/// message of files alone still shows what it carried.
fn uploaded_file_names(body: &str) -> Vec<String> {
    body.lines()
        .filter_map(|line| {
            let (name, path) = line.trim().strip_prefix('[')?.strip_suffix(">)")?.split_once("](</workspace/uploads/")?;
            (!is_image_path(path)).then(|| name.to_string())
        })
        .collect()
}

#[cfg(test)]
mod image_position_tests {
    use super::{MdPiece, split_markdown_images, uploaded_file_names};

    #[test]
    fn names_attached_files_that_are_not_drawn_as_pictures() {
        let body = "Look\n\n[a (2).pdf](</workspace/uploads/a (2).pdf>)\n[b.png](</workspace/uploads/b.png>)\n[elsewhere](</workspace/notes.md>)";
        assert_eq!(uploaded_file_names(body), ["a (2).pdf"]);
    }

    #[test]
    fn preserves_exact_position_of_images_between_paragraphs_and_lists() {
        let src = "Intro text.\n\n![First](/workspace/a.png)\n\n- Bullet one\n  ![Second](</workspace/uploads/image (180).png>)\n- Bullet two\n\nClosing.";
        let pieces = split_markdown_images(src);
        assert_eq!(
            pieces,
            vec![
                MdPiece::Markdown("Intro text.".into()),
                MdPiece::Image { alt: "First".into(), url: "/workspace/a.png".into() },
                MdPiece::Markdown("- Bullet one".into()),
                MdPiece::Image { alt: "Second".into(), url: "/workspace/uploads/image (180).png".into() },
                MdPiece::Markdown("- Bullet two\n\nClosing.".into()),
            ]
        );
    }

    #[test]
    fn skips_inline_code_and_external_images() {
        let src = "Use `![Code](/workspace/skip.png)` and ![Ext](https://example.com/x.png) then ![Real](/api/images/abc).";
        let pieces = split_markdown_images(src);
        assert_eq!(
            pieces,
            vec![
                MdPiece::Markdown("Use `![Code](/workspace/skip.png)` and ![Ext](https://example.com/x.png) then".into()),
                MdPiece::Image { alt: "Real".into(), url: "/api/images/abc".into() },
                MdPiece::Markdown(".".into()),
            ]
        );
    }
}
