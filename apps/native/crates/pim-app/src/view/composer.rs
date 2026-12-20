//! The signature floating Liquid Glass composer pill: a thick frosted capsule hovering near the bottom of the chat with a
//! specular rim and soft shadow. It holds the reply field (`Reply to <Agent>…`), attachment chips and path field, the
//! agent / thinking / model pickers and the attach and send controls.

use rune::{El, col, row, spacer, text, text_input};
use rune_kit::{ControlSize, Kit, Select, SelectOption};

use crate::images::is_image_path;
use crate::state::{Menu, Pim};
use crate::tabs::TabKind;
use crate::theme::Tokens;
use crate::widgets::*;

/// Widest the pill grows: the reading column.
pub const PILL_MAX_WIDTH: f32 = 760.0;
/// Room the transcript keeps clear at its end so the last message is never under the floating pill.
pub const CLEARANCE: f32 = 150.0;

/// The floating composer, drawn in an overlay that lets the transcript beneath keep scrolling.
pub fn composer_overlay(s: &Pim, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    col()
        .key("composer-overlay")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .justify_end()
        .items_center()
        .px(20.0)
        .pb(18.0)
        .hover_passes_below()
        .wheel_passes_below()
        .child(composer_pill(s, t, k, layer))
}

fn composer_pill(s: &Pim, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let agent_name = s.current_agent().map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    let running = s.active_chat_id().is_some() && s.chat.as_ref().is_some_and(|c| c.running());
    let (attachments, attaching) = s.reply_mode.as_ref().map(|r| (r.attachments.clone(), r.attaching)).unwrap_or_default();
    let has_text = !s.composer.text.trim().is_empty() || !attachments.is_empty();
    let is_new_chat = matches!(s.tabs.active_tab().kind, TabKind::NewChat { .. });

    let placeholder = if is_new_chat { format!("Message {agent_name}…") } else { format!("Reply to {agent_name}…") };
    let input = text_input(&s.composer, t.body_font(400.0))
        .key("composer-input")
        .label(format!("Message {agent_name}"))
        .placeholder(placeholder, t.muted_foreground)
        .color(t.foreground)
        .w_full()
        .min_h(28.0)
        .max_h(160.0)
        .on_edit(|s: &mut Pim| &mut s.composer)
        .on_submit(|s: &mut Pim, tx| s.send(tx));

    let mut pill_el = col().key("composer").w_full().max_w(PILL_MAX_WIDTH).px(18.0).py(14.0).gap(10.0);

    if let Some(target) = s.reply_mode.as_ref().filter(|r| r.target_node_id.is_some()) {
        pill_el = pill_el.child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(icon_el(LucideIcon::Reply, 13.0, t.primary))
                .child(
                    text(format!("Replying to {agent_name} · Turn {}", target.target_turn))
                        .key("reply-heading")
                        .font(t.meta_font(500.0))
                        .color(t.muted_foreground),
                )
                .child(spacer())
                .child(icon_button("reply-close", LucideIcon::X, "Close reply", t, |s| s.exit_reply_mode())),
        );
    }

    if !attachments.is_empty() {
        let mut chips = row().w_full().gap(6.0).center_y();
        for (idx, path) in attachments.iter().enumerate() {
            let short = path.rsplit('/').next().unwrap_or(path);
            chips = chips.child(
                row()
                    .key(format!("reply-attachment-{idx}"))
                    .h(26.0)
                    .px(10.0)
                    .radius(13.0)
                    .gap(6.0)
                    .center_y()
                    .fill(t.secondary)
                    .child(icon_el(if is_image_path(path) { LucideIcon::Image } else { LucideIcon::Paperclip }, 12.5, t.muted_foreground))
                    .child(text(short.to_string()).font(font(12.0, 500.0)).color(t.foreground))
                    .child(
                        row()
                            .key(format!("reply-attachment-rm-{idx}"))
                            .size(16.0, 16.0)
                            .radius(8.0)
                            .center()
                            .role("button")
                            .label("Remove attachment")
                            .focusable(true)
                            .child(icon_el(LucideIcon::X, 10.5, t.muted_foreground))
                            .on_press(move |s: &mut Pim| s.remove_reply_attachment(idx)),
                    ),
            );
        }
        pill_el = pill_el.child(chips);
    }

    pill_el = pill_el.child(input);

    if let Some(rm) = &s.reply_mode
        && attaching
    {
        let field = text_input(&rm.attach_input, t.meta_font(400.0))
            .key("reply-attach-input")
            .label("Attach workspace file or image path")
            .placeholder("/workspace/notes.md or /workspace/photo.png", t.muted_foreground)
            .color(t.foreground)
            .grow(1.0)
            .on_edit(|s: &mut Pim| &mut s.reply_mode.as_mut().expect("reply mode active").attach_input)
            .on_submit(|s: &mut Pim, _| {
                let p = s.reply_mode.as_ref().map(|r| r.attach_input.text.clone()).unwrap_or_default();
                s.attach_to_reply(&p);
            });
        pill_el = pill_el.child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(row().grow(1.0).h(32.0).px(12.0).radius(10.0).center_y().fill(t.surface.alpha(0.7)).border(1.0, t.input).child(field))
                .child(
                    pill("reply-attach-add", "Attach", t, |s| {
                        let p = s.reply_mode.as_ref().map(|r| r.attach_input.text.clone()).unwrap_or_default();
                        s.attach_to_reply(&p);
                    })
                    .h(32.0)
                    .px(12.0),
                ),
        );
    }

    let mut controls = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(icon_button("composer-attach", LucideIcon::Paperclip, "Attach a workspace file", t, |s| s.toggle_chat_attach()));
    controls = controls.child(pickers(s, k, layer, is_new_chat)).child(spacer());

    let stop = running && !has_text;
    let (icon, fill, ink, label) = if stop {
        (LucideIcon::Square, t.primary, t.primary_foreground, "Stop")
    } else if has_text {
        (LucideIcon::ArrowUp, t.primary, t.primary_foreground, if running { "Queue" } else { "Send" })
    } else {
        (LucideIcon::ArrowUp, t.secondary, t.muted_foreground, "Send")
    };
    let mut send = row()
        .key("composer-send")
        .size(34.0, 34.0)
        .radius(17.0)
        .center()
        .role("button")
        .label(label.to_string())
        .help(label.to_string())
        .fill(fill)
        .child(icon_el(icon, 16.0, ink));
    if stop {
        send = send.focusable(true).hover_brightness(1.06).on_press(|s: &mut Pim| s.abort());
    } else if has_text {
        send = send.focusable(true).hover_brightness(1.06).on_press(|s: &mut Pim, tx: &mut rune::Tx| s.send(tx));
    }
    controls = controls.child(send);

    glass(pill_el, t, 28.0, Glass::Pill).child(controls)
}

/// The agent (new chats only), thinking-level and model pickers, compact and inline in the pill's control row.
fn pickers(s: &Pim, k: &Kit, layer: &mut Vec<El>, is_new_chat: bool) -> El {
    let mut group = row().gap(4.0).center_y();

    if is_new_chat && s.agents.len() > 1 {
        let options: Vec<SelectOption> = s.agents.iter().map(|a| SelectOption::new(a.id.clone(), a.name.clone())).collect();
        let current = s.current_agent().map(|a| a.id.clone());
        group = group.child(
            Select::options("agent", options)
                .current(current.as_deref())
                .open(s.menu == Some(Menu::Agent))
                .control_size(ControlSize::Small)
                .on_toggle(|s: &mut Pim| s.toggle_menu(Menu::Agent))
                .on_close(|s: &mut Pim| s.menu = None)
                .on_choose(|s: &mut Pim, id: &str, _| {
                    s.set_new_chat_agent(id.to_string());
                    s.menu = None;
                })
                .build(k, layer)
                .label("Agent"),
        );
    }

    let model = s.effective_model();
    if let Some(model) = &model
        && !model.thinking_levels.is_empty()
    {
        let options: Vec<SelectOption> = model.thinking_levels.iter().map(|l| SelectOption::new(l.clone(), format!("Thinking: {l}"))).collect();
        let level = s.effective_thinking();
        group = group.child(
            Select::options("thinking", options)
                .current(level.as_deref())
                .open(s.menu == Some(Menu::Thinking))
                .control_size(ControlSize::Small)
                .on_toggle(|s: &mut Pim| s.toggle_menu(Menu::Thinking))
                .on_close(|s: &mut Pim| s.menu = None)
                .on_choose(|s: &mut Pim, level: &str, _| {
                    s.pending_thinking = Some(level.to_string());
                    s.menu = None;
                })
                .build(k, layer)
                .label("Thinking level"),
        );
    }

    if !s.models.is_empty() {
        let options: Vec<SelectOption> = s.models.iter().map(|m| SelectOption::new(format!("{}|{}", m.provider, m.id), m.display_name().to_string())).collect();
        let current = model.as_ref().map(|m| format!("{}|{}", m.provider, m.id));
        group = group.child(
            Select::options("model", options)
                .current(current.as_deref())
                .open(s.menu == Some(Menu::Model))
                .control_size(ControlSize::Small)
                .on_toggle(|s: &mut Pim| s.toggle_menu(Menu::Model))
                .on_close(|s: &mut Pim| s.menu = None)
                .on_choose(|s: &mut Pim, id: &str, _| {
                    if let Some((provider, id)) = id.split_once('|') {
                        s.pending_model = Some(pim_client::model::ModelRef { provider: provider.into(), id: id.into() });
                        s.pending_thinking = None;
                    }
                    s.menu = None;
                })
                .build(k, layer)
                .label("Model"),
        );
    }
    group
}
