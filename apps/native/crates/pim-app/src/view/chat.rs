//! The center pane for chats: a thin header, the transcript, and the composer.

use pim_client::transcript::{Block, FenceKind, Item, Step, StepStatus, build_transcript, reply_items, ui_block_ids};
use rune::{El, ScrollSpec, col, el, row, spacer, text};
use rune_kit::{Kit, Markdown, MarkdownStyle, Spinner};

use crate::state::{Menu, Pim, Target, ui_key};
use crate::theme::Tokens;
use crate::view::composer;
use crate::widgets::*;

/// The transcript's readable width.
pub const MAX_WIDTH: f32 = 720.0;

pub fn chat_pane(s: &Pim, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    match &s.target {
        Target::Empty => empty(s, t),
        Target::NewChat => col().w_full().h_full().min_h(0.0).child(header(s, t)).child(new_chat_body(s, t)).child(composer::composer(s, t, k, layer)),
        Target::Chat(_) => col().w_full().h_full().min_h(0.0).child(header(s, t)).child(transcript(s, t, k, layer)).child(composer::composer(s, t, k, layer)),
    }
}

fn empty(s: &Pim, t: &Tokens) -> El {
    col().w_full().h_full().child(row().w_full().h(52.0).px(20.0).center_y().child(opener(s, t))).child(
        col().w_full().grow(1.0).center().gap(14.0).child(meta("No chat open", t.muted_foreground)).child(primary(
            "empty-new-chat",
            "New chat",
            t,
            true,
            |s| s.new_chat(None),
        )),
    )
}

/// What shows at the left of a header while the sidebar is hidden.
fn opener(s: &Pim, t: &Tokens) -> El {
    if s.sidebar_open { el().size(0.0, 0.0) } else { icon_button("show-sidebar", &SIDEBAR, "Show sidebar", t, |s| s.toggle_sidebar()) }
}

fn header(s: &Pim, t: &Tokens) -> El {
    let agent = s.current_agent();
    let agent_name = agent.map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    let color = t.agent(agent.and_then(|a| a.color.as_deref()));
    let (title, done) = match &s.target {
        Target::Chat(id) => s.session(id).map(|c| (c.display_title().to_string(), c.done)).unwrap_or_else(|| ("Chat".into(), false)),
        _ => ("New chat".into(), false),
    };
    let model = s.effective_model();
    let level = s.effective_thinking();
    let summary = match (&model, &level) {
        (Some(m), Some(l)) => format!("{} · {l}", m.display_name()),
        (Some(m), None) => m.display_name().to_string(),
        _ => String::new(),
    };
    let mut bar = row().w_full().h(52.0).px(20.0).gap(10.0).center_y().child(opener(s, t));
    bar = bar
        .child(agent_tile(&agent_name, color, 26.0, t))
        .child(text(title).font(font(BODY, 500.0)).color(t.foreground).truncate().shrink())
        .child(tag(&agent_name, t));
    bar = bar.child(spacer());
    // With the canvas beside it the pane is narrow: the composer's pickers say the same.
    if !summary.is_empty() && !s.canvas_open {
        bar = bar.child(
            row()
                .key("header-model")
                .h(28.0)
                .px(10.0)
                .radius(14.0)
                .center_y()
                .role("button")
                .label("Choose model")
                .focusable(true)
                .hover_fill(t.muted)
                .child(text(summary).font(font(META, 400.0)).color(t.muted_foreground))
                .on_press(|s: &mut Pim| s.menu = Some(Menu::Model)),
        );
    }
    if let Target::Chat(_) = &s.target {
        bar = bar.child(pill("done-toggle", if done { "Reopen" } else { "Mark done" }, t, |s| s.toggle_done()));
    }
    bar = bar.child(icon_button("canvas-toggle", &CANVAS, if s.canvas_open { "Hide canvas" } else { "Show canvas" }, t, |s| s.toggle_canvas()));
    col().w_full().child(bar).child(hairline_h(t))
}

fn new_chat_body(s: &Pim, t: &Tokens) -> El {
    let name = s.current_agent().map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    col()
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .center()
        .gap(8.0)
        .child(text(format!("Chat with {name}")).font(font(TITLE, 600.0)).color(t.foreground))
        .child(meta("Say what you want done. The first message starts the chat.", t.muted_foreground))
}

fn transcript(s: &Pim, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let Some(chat) = &s.chat else {
        return col().w_full().grow(1.0).min_h(0.0).center().child(meta("Loading…", t.muted_foreground));
    };
    let items = build_transcript(&chat.messages, chat.writing.as_ref(), &chat.queue, chat.running());
    let style = markdown_style(t, k);
    let mut column = col().w_full().max_w(MAX_WIDTH).px(24.0).py(20.0).gap(18.0);
    if chat.next_before.is_some() {
        column = column.child(row().w_full().justify_center().child(ghost("load-earlier", "Show earlier messages", t, |s| s.load_earlier())));
    }
    for item in &items {
        column = column.child(item_el(s, item, t, k, &style, layer));
    }
    if chat.running()
        && !matches!(items.last(), Some(Item::Activity { running: true, .. }))
        && !matches!(items.last(), Some(Item::Assistant { streaming: true, .. }))
    {
        column = column.child(working(t, k));
    }
    column = column.child(el().key("transcript-end").h(1.0));
    col().key("transcript").w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: true }).child(row().w_full().justify_center().child(column))
}

/// Three quiet dots' worth of "the agent is working".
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

fn item_el(s: &Pim, item: &Item, t: &Tokens, k: &Kit, style: &MarkdownStyle, layer: &mut Vec<El>) -> El {
    match item {
        Item::User { id, text: body, images, .. } => {
            let mut bubble = col().key(format!("user-{id}")).max_w(520.0).px(16.0).py(10.0).radius(18.0).gap(6.0).fill(t.bubble);
            bubble = bubble.child(text(body.clone()).font(font(BODY, 400.0)).color(t.bubble_foreground).wrap().selectable(true));
            if *images > 0 {
                bubble = bubble.child(meta(&format!("{images} image{}", if *images == 1 { "" } else { "s" }), t.muted_foreground));
            }
            row().w_full().justify_end().child(bubble)
        }
        Item::System { id, text: line } => row().key(format!("system-{id}")).w_full().justify_center().child(meta(line, t.muted_foreground).wrap()),
        Item::Queued { id, text: line } => row()
            .key(format!("queued-{id}"))
            .w_full()
            .justify_end()
            .child(meta(&format!("Queued: {}", pim_client::transcript::truncate(line, 80)), t.muted_foreground)),
        Item::Activity { id, steps, running, seconds } => activity(s, id, steps, *running, *seconds, t, k),
        Item::Assistant { id, blocks, error, streaming, .. } => {
            let message_id = id.clone();
            let sources: Vec<&str> = blocks
                .iter()
                .filter_map(|b| match b {
                    Block::Fence { kind: FenceKind::Ui, source, .. } => Some(source.as_str()),
                    _ => None,
                })
                .collect();
            let mut ids = ui_block_ids(&sources).into_iter();
            let mut column = col().key(format!("assistant-{id}")).w_full().gap(10.0);
            for (n, block) in blocks.iter().enumerate() {
                column = column.child(match block {
                    Block::Markdown(src) => markdown(src, format!("md-{id}-{n}"), *streaming && n + 1 == blocks.len(), t, style),
                    Block::Fence { kind: FenceKind::Ui, source, open, .. } => {
                        let block_id = ids.next().unwrap_or_default();
                        ui_block(s, &ui_key(&message_id, &block_id), source, *open, t, k, layer)
                    }
                    Block::Fence { kind: kind @ (FenceKind::Cards | FenceKind::Gallery | FenceKind::Videos), source, open, .. } => {
                        cards(source, *open, *kind, n, t)
                    }
                    Block::Fence { language, source, .. } => markdown(&format!("```{language}\n{source}\n```"), format!("code-{id}-{n}"), false, t, style),
                });
            }
            if let Some(error) = error {
                column = column.child(text(error.clone()).font(font(META, 400.0)).color(t.destructive).wrap());
            }
            column
        }
    }
}

fn markdown(src: &str, key: String, streaming: bool, _t: &Tokens, style: &MarkdownStyle) -> El {
    Markdown::new(src.to_string())
        .key(key)
        .streaming(streaming)
        .selectable(true)
        .on_link(|s: &mut Pim, url: &str| s.pending_open = Some(url.to_string()))
        .render(style)
}

/// "Worked for 42s", which opens to its steps; while it works the steps show as they come.
fn activity(s: &Pim, id: &str, steps: &[Step], running: bool, seconds: Option<i64>, t: &Tokens, k: &Kit) -> El {
    let open = running || s.expanded.contains(id);
    let label = if running {
        "Working…".to_string()
    } else {
        match seconds {
            Some(n) if n > 0 => format!("Worked for {n}s"),
            _ => format!("Used {} step{}", steps.len(), if steps.len() == 1 { "" } else { "s" }),
        }
    };
    let toggle_id = id.to_string();
    let mut head = row().key(format!("activity-{id}")).h(24.0).gap(6.0).center_y().role("button").label(label.clone()).expanded(open).focusable(true);
    if running {
        head = head.child(Spinner::new().size(14.0).color(t.muted_foreground).essential(true).build(k));
    } else {
        head = head.child(icon_el(if open { &CHEVRON_DOWN } else { &CHEVRON_RIGHT }, 12.0, t.muted_foreground));
    }
    head = head.child(meta(&label, t.muted_foreground));
    if !running {
        head = head.on_press(move |s: &mut Pim| {
            if !s.expanded.remove(&toggle_id) {
                s.expanded.insert(toggle_id.clone());
            }
        });
    }
    let mut column = col().w_full().gap(4.0).child(head);
    if open {
        let mut list = col().w_full().pl(18.0).gap(3.0).border_sides([1.0, 0.0, 0.0, 0.0], t.border);
        for step in steps {
            let (mark, ink) = match step {
                Step::Thinking { .. } => (&SPARK, t.muted_foreground),
                Step::Tool { status: StepStatus::Failed, .. } => (&WRENCH, t.destructive),
                Step::Tool { .. } => (&WRENCH, t.muted_foreground),
            };
            let running_step = matches!(step, Step::Tool { status: StepStatus::Running, .. });
            list = list.child(
                row()
                    .gap(8.0)
                    .center_y()
                    .child(icon_el(mark, 13.0, ink))
                    .child(text(step.label().to_string()).font(font(META, 400.0)).color(if running_step { t.foreground } else { ink }).truncate().shrink()),
            );
        }
        column = column.child(list);
    }
    column
}

fn cards(source: &str, open: bool, kind: FenceKind, n: usize, t: &Tokens) -> El {
    let Some(items) = reply_items(source) else {
        // Half an array is not yet cards.
        return row().h(24.0).center_y().child(meta(if open { "Loading…" } else { "Could not read these cards" }, t.muted_foreground));
    };
    let mut list = col().key(format!("cards-{n}")).w_full().gap(8.0);
    for (i, item) in items.iter().enumerate() {
        let title = item.title.clone().or_else(|| item.caption.clone()).or_else(|| item.image.clone()).or_else(|| item.url.clone()).unwrap_or_default();
        let detail = item.meta.clone().or_else(|| item.text.clone());
        let mut card = row().key(format!("card-{n}-{i}")).w_full().px(14.0).py(12.0).radius(18.0).gap(12.0).center_y().fill(t.muted);
        card = card.child(icon_el(if kind == FenceKind::Cards { &FILE } else { &FOLDER }, 16.0, t.muted_foreground));
        card = card.child(col().grow(1.0).min_w(0.0).gap(2.0).child(text(title).font(font(BODY, 400.0)).color(t.foreground).truncate().shrink()).child(
            match detail {
                Some(d) => meta(&d, t.muted_foreground).truncate().shrink(),
                None => el().size(0.0, 0.0),
            },
        ));
        if let Some(url) = item.url.clone() {
            card = card.help(url.clone()).role("link").focusable(true).hover_fill(t.secondary).on_press(move |s: &mut Pim| {
                s.pending_open = Some(url.clone());
            });
        }
        list = list.child(card);
    }
    list
}

/// A ```ui block: live when it is the one in focus, else a card that brings it into focus.
fn ui_block(s: &Pim, key: &str, source: &str, open: bool, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    if s.ui.is_live(key) && s.ui.has(key) {
        let mut pal = openui_rune::render::Palette::new(t.dark);
        pal.t.bg = t.background;
        pal.t.card = t.muted;
        pal.t.card_border = t.border;
        pal.t.text = t.foreground;
        pal.t.text_secondary = t.muted_foreground;
        pal.t.separator = t.border;
        pal.kit = k.clone();
        let (view, modals) = openui_rune::render::render_with::<Pim>(s, 640.0, &pal, &|_, _| None);
        layer.extend(modals);
        return col().key(format!("ui-{key}")).w_full().padding(16.0).radius(18.0).fill(t.muted).child(view);
    }
    let owned = key.to_string();
    let lines = source.lines().count();
    row()
        .key(format!("ui-card-{key}"))
        .w_full()
        .px(14.0)
        .py(12.0)
        .radius(18.0)
        .gap(12.0)
        .center_y()
        .fill(t.muted)
        .role("button")
        .label("Open interactive view")
        .focusable(true)
        .hover_fill(t.secondary)
        .child(icon_el(&SPARK, 16.0, t.muted_foreground))
        .child(
            col()
                .grow(1.0)
                .gap(2.0)
                .child(text("Interactive view".to_string()).font(font(BODY, 400.0)).color(t.foreground))
                .child(meta(&format!("{lines} lines{}", if open { " · still arriving" } else { "" }), t.muted_foreground)),
        )
        .child(text("Open".to_string()).font(font(META, 500.0)).color(t.link))
        .on_press(move |s: &mut Pim| s.ui.focus(&owned))
}
