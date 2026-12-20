#![allow(dead_code)]
//! Balanced 50/50 Reply Mode right-hand Prompt Composer:
//! - Quiet header (`Replying to <Agent> · Turn N` + `×` close)
//! - Generous full-height multi-paragraph draft area from below the toolbar to the bottom edge
//! - Optional attachment chips and inline attach picker
//! - Compact bottom control bar: attach file/image, model & thinking-effort picker, queue/send cobalt up-arrow button.

use rune::{El, col, row, spacer, text, text_input};
use rune_kit::{ControlSize, Kit, Select, SelectOption};

use crate::images::is_image_path;
use crate::state::{Menu, Pim};
use crate::tabs::TabKind;
use crate::theme::Tokens;
use crate::widgets::*;

pub fn reply_composer(s: &Pim, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let agent_name = s.current_agent().map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    let running = s.active_chat_id().is_some() && s.chat.as_ref().is_some_and(|c| c.running());
    let attachments = s.reply_mode.as_ref().map(|r| r.attachments.clone()).unwrap_or_default();
    let has_text = !s.composer.text.trim().is_empty() || !attachments.is_empty();
    let is_new_chat = matches!(s.tabs.active_tab().kind, TabKind::NewChat { .. });

    let heading = match s.reply_mode.as_ref() {
        Some(rm) if rm.target_node_id.is_some() => format!("Replying to {agent_name} · Turn {}", rm.target_turn),
        _ => format!("New message to {agent_name}"),
    };

    let is_fork =
        s.reply_mode.as_ref().and_then(|r| r.target_node_id.as_deref()).and_then(|tid| s.active_tree().map(|tr| tr.is_fork_target(tid))).unwrap_or(false);

    let mut header = row()
        .key("reply-header")
        .w_full()
        .h(46.0)
        .px(20.0)
        .gap(8.0)
        .center_y()
        .child(text(heading).key("reply-heading").font(t.meta_font(500.0)).color(t.muted_foreground));
    if is_fork {
        header = header.child(tag("New branch", t));
    }
    header = header.child(spacer()).child(icon_button("reply-close", LucideIcon::X, "Close Reply Mode", t, |s| s.exit_reply_mode()));

    // Generous full-height multi-paragraph draft area.
    let input = text_input(&s.composer, t.body_font(400.0))
        .key("composer")
        .label(format!("Message {agent_name}"))
        .placeholder(format!("Write a reply to {agent_name}…"), t.muted_foreground)
        .color(t.foreground)
        .w_full()
        .grow(1.0)
        .min_h(160.0)
        .on_edit(|s: &mut Pim| &mut s.composer)
        .on_submit(|s: &mut Pim, tx| s.send(tx));

    let mut draft_area = col().w_full().grow(1.0).min_h(0.0).px(22.0).py(16.0).gap(10.0).child(input);

    // Optional attachment chips row.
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
        draft_area = draft_area.child(chips);
    }

    // Inline attach file/image path picker when toggled.
    if let Some(rm) = &s.reply_mode
        && rm.attaching
    {
        let attach_field = text_input(&rm.attach_input, t.meta_font(400.0))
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
        draft_area = draft_area.child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(row().grow(1.0).h(32.0).px(10.0).radius(10.0).center_y().fill(t.surface).border(1.0, t.input).child(attach_field))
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

    // Compact bottom control bar: attach file, attach image, agent (on new chat), model & thinking picker, cobalt send button.
    let mut controls = row()
        .w_full()
        .h(52.0)
        .px(18.0)
        .gap(6.0)
        .center_y()
        .fill(t.surface)
        .child(icon_button("reply-attach", LucideIcon::Paperclip, "Attach file", t, |s| {
            if let Some(rm) = s.reply_mode.as_mut() {
                rm.attaching = !rm.attaching;
                if rm.attaching {
                    rm.attach_input.focused = true;
                }
            }
        }))
        .child(icon_button("reply-attach-image", LucideIcon::Image, "Attach image", t, |s| {
            if let Some(rm) = s.reply_mode.as_mut() {
                rm.attaching = true;
                rm.attach_input.focused = true;
                if rm.attach_input.text.trim().is_empty() {
                    rm.attach_input.replace_text("/workspace/");
                }
            }
        }));

    if is_new_chat && s.agents.len() > 1 {
        let options: Vec<SelectOption> = s.agents.iter().map(|a| SelectOption::new(a.id.clone(), a.name.clone())).collect();
        let current = s.current_agent().map(|a| a.id.clone());
        controls = controls.child(
            Select::options("agent", options)
                .current(current.as_deref())
                .open(s.menu == Some(Menu::Agent))
                .control_size(ControlSize::Large)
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

    controls = controls.child(spacer());

    let model = s.effective_model();
    if let Some(model) = &model
        && !model.thinking_levels.is_empty()
    {
        let options: Vec<SelectOption> = model.thinking_levels.iter().map(|l| SelectOption::new(l.clone(), format!("Thinking: {l}"))).collect();
        let level = s.effective_thinking();
        controls = controls.child(
            Select::options("thinking", options)
                .current(level.as_deref())
                .open(s.menu == Some(Menu::Thinking))
                .control_size(ControlSize::Large)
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
        controls = controls.child(
            Select::options("model", options)
                .current(current.as_deref())
                .open(s.menu == Some(Menu::Model))
                .control_size(ControlSize::Large)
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

    let stop = running && !has_text;
    let (ic, fill, ink, label) = if stop {
        (LucideIcon::Square, t.primary, t.primary_foreground, "Stop")
    } else if has_text {
        (LucideIcon::ArrowUp, t.primary, t.primary_foreground, if running { "Queue" } else { "Send" })
    } else {
        (LucideIcon::ArrowUp, t.secondary, t.muted_foreground, "Send")
    };

    let mut send = row()
        .key("send")
        .size(34.0, 34.0)
        .radius(17.0)
        .center()
        .role("button")
        .label(label.to_string())
        .help(label.to_string())
        .fill(fill)
        .child(icon_el(ic, 16.0, ink));
    if stop {
        send = send.focusable(true).hover_brightness(1.06).on_press(|s: &mut Pim| s.abort());
    } else if has_text {
        send = send.focusable(true).hover_brightness(1.06).on_press(|s: &mut Pim, tx: &mut rune::Tx| s.send(tx));
    }
    controls = controls.child(send);

    col()
        .key("reply-composer")
        .w_full()
        .h_full()
        .min_h(0.0)
        .fill(t.surface)
        .child(header)
        .child(hairline_h(t))
        .child(draft_area)
        .child(hairline_h(t))
        .child(controls)
}
