//! The signature floating Liquid Glass composer pill: a thick frosted capsule hovering near the bottom of the chat with a
//! specular rim and soft shadow. It holds the reply field (`Reply to <Agent>…`), attachment chips and path field, the
//! agent / thinking / model pickers and the attach and send controls.

use rune::{Color, El, Key, KeyEvent, SurfaceFit, col, el, row, spacer, text, text_input};
use rune_kit::{ControlSize, Kit, Select, SelectOption};

use crate::images::is_image_path;
use crate::state::{Menu, Pim};
use crate::tabs::TabKind;
use crate::theme::Tokens;
use crate::widgets::*;

/// Widest the pill grows: the reading column.
pub const PILL_MAX_WIDTH: f32 = 760.0;
/// Room the transcript keeps clear at its end so the last message is never under the floating pill.
pub const CLEARANCE: f32 = 108.0;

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
        .pb(16.0)
        .hover_passes_below()
        .wheel_passes_below()
        .child(composer_pill(s, t, k, layer))
}

fn composer_pill(s: &Pim, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let agent_name = s.current_agent().map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    let running = s.active_chat_id().is_some() && s.chat.as_ref().is_some_and(|c| c.running());
    let (attachments, attaching) = s.reply_mode.as_ref().map(|r| (r.attachments.clone(), r.attaching)).unwrap_or_default();
    let has_text = !s.composer.text.trim().is_empty() || !attachments.is_empty() || !s.pasted_images.is_empty();
    let is_new_chat = matches!(s.tabs.active_tab().kind, TabKind::NewChat { .. });

    let placeholder = if is_new_chat { format!("Message {agent_name}…") } else { format!("Reply to {agent_name}…") };
    let input = text_input(&s.composer, t.body_font(400.0))
        .key("composer-input")
        .label(format!("Message {agent_name}"))
        .placeholder(placeholder, t.muted_foreground)
        .color(t.foreground)
        .w_full()
        .min_h(40.0)
        .max_h(150.0)
        .on_edit(|s: &mut Pim| &mut s.composer)
        .on_input_key(paste_image_key)
        .on_submit(|s: &mut Pim, tx| s.send(tx));

    let mut pill_el = col().key("composer").w_full().max_w(PILL_MAX_WIDTH).px(16.0).py(13.0).gap(9.0).radius(18.0).continuous_corners().fill(t.surface).border(1.0, t.card_border).shadow(4.0, 20.0, t.shadow_color);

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

    if !s.pasted_images.is_empty() {
        let mut previews = row().w_full().gap(8.0).center_y();
        for (idx, img) in s.pasted_images.iter().enumerate() {
            previews = previews.child(pasted_image_thumb(idx, &img.pixels, "composer-pasted", t, move |s| s.remove_pasted_image(idx)));
        }
        pill_el = pill_el.child(previews);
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
        .child(row().key("composer-attach").size(28.0, 28.0).radius(14.0).center().role("button").label("Attach a workspace file").help("Attach a workspace file").focusable(true).fill(t.frame_tile).border(1.0, t.border).hover_fill(t.frame_tile_hover).child(icon_el(LucideIcon::Plus, 14.5, t.muted_foreground)).on_press(|s: &mut Pim| s.toggle_chat_attach()));
    if is_new_chat && s.agents.len() > 1 {
        controls = controls.child(agent_picker(s, k, layer));
    }
    controls = controls.child(spacer()).child(right_icon_pickers(s, t, k, layer));

    let stop = running && !has_text;
    let (icon, fill, ink, label) = if stop {
        (LucideIcon::Square, t.foreground, t.background, "Stop")
    } else if has_text {
        (LucideIcon::ArrowUp, t.foreground, t.background, if running { "Queue" } else { "Send" })
    } else {
        (LucideIcon::ArrowUp, t.secondary, t.muted_foreground, "Send")
    };
    let mut send = row()
        .key("composer-send")
        .size(30.0, 30.0)
        .radius(15.0)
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

    pill_el.child(controls)
}

/// `Cmd+V` in a prompt field: a picture on the clipboard is attached; anything else is left for the field to paste.
/// The window's own `Cmd+V` never sees it, since a focused field takes the key first.
pub(crate) fn paste_image_key(s: &mut Pim, key: &KeyEvent, _: &mut rune::Tx) -> bool {
    let paste = key.mods.cmd && !key.mods.shift && !key.mods.alt && matches!(key.key, Key::Command('v'));
    paste && s.paste_image_if_available()
}

/// The agent picker (new chats only).
fn agent_picker(s: &Pim, k: &Kit, layer: &mut Vec<El>) -> El {
    let options: Vec<SelectOption> = s.agents.iter().map(|a| SelectOption::new(a.id.clone(), a.name.clone())).collect();
    let current = s.current_agent().map(|a| a.id.clone());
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
        .label("Agent")
}

/// Square thumbnail preview of a pasted clipboard image with a top-right remove button.
pub(crate) fn pasted_image_thumb(idx: usize, pixels: &rune::Pixels, prefix: &str, t: &Tokens, on_remove: impl Fn(&mut Pim) + 'static) -> El {
    let thumb = el().size(56.0, 56.0).radius(10.0).continuous_corners().pixels_fit(pixels, SurfaceFit::Fill).border(1.0, t.border);
    let rm = row()
        .key(format!("{prefix}-rm-{idx}"))
        .absolute(38.0, 2.0)
        .size(16.0, 16.0)
        .radius(8.0)
        .center()
        .fill(Color::BLACK.alpha(0.72))
        .role("button")
        .label("Remove pasted image")
        .focusable(true)
        .child(icon_el(LucideIcon::X, 10.0, Color::WHITE))
        .on_press(on_remove);
    col().key(format!("{prefix}-{idx}")).size(56.0, 56.0).child(thumb).child(rm)
}

/// Model maker icon and Slab Brain thinking-level stepped slider bar, right-aligned beside Send (matching Pim web).
pub(crate) fn right_icon_pickers(s: &Pim, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let mut group = row().gap(6.0).center_y();
    let model = s.effective_model();

    if !s.models.is_empty() {
        let options = s.model_options();
        let current = model.as_ref().map(|m| format!("{}|{}", m.provider, m.id));
        let (prov, mid, title) = model.as_ref().map(|m| (m.provider.as_str(), m.id.as_str(), s.model_title(m))).unwrap_or(("", "", "Model".to_string()));
        let short_name = title.clone();
        let trigger = row()
            .key("model-trigger")
            .h(28.0)
            .px(9.0)
            .gap(6.0)
            .radius(8.0)
            .continuous_corners()
            .center_y()
            .role("button")
            .label(format!("Model: {title}"))
            .help(title)
            .focusable(true)
            .fill(t.frame_tile)
            .border(1.0, t.border)
            .hover_fill(t.frame_tile_hover)
            .child(crate::icons::model_logo_el(prov, mid, 13.5, t.foreground))
            .child(text(short_name).font(font(12.0, 500.0)).color(t.foreground))
            .on_press(|s: &mut Pim| s.toggle_menu(Menu::Model));
        if s.menu == Some(Menu::Model) {
            let popup = Select::options("model", options)
                .current(current.as_deref())
                .open(true)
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
                .label("Model");
            group = group.child(popup);
        } else {
            group = group.child(trigger);
        }
    }

    if let Some(model) = &model
        && !model.thinking_levels.is_empty()
    {
        let level = s.effective_thinking();
        let lvl_str = level.as_deref().unwrap_or("off");
        if s.menu == Some(Menu::Thinking) {
            group = group.child(thinking_slider_bar(&model.thinking_levels, level.as_deref(), t));
        }
        let lvl_cap = {
            let mut ch = lvl_str.chars();
            match ch.next() {
                Some(c) => format!("{}{}", c.to_uppercase(), ch.as_str()),
                None => "Off".to_string(),
            }
        };
        let trigger = row()
            .key("thinking-trigger")
            .h(28.0)
            .px(9.0)
            .gap(5.0)
            .radius(8.0)
            .continuous_corners()
            .center_y()
            .role("button")
            .label(format!("Thinking level: {lvl_str}"))
            .help(format!("Thinking: {lvl_str}"))
            .focusable(true)
            .fill(if s.menu == Some(Menu::Thinking) { t.secondary } else { t.muted })
            .border(1.0, t.border)
            .hover_fill(t.secondary)
            .child(crate::icons::thinking_brain_el(level.as_deref(), 13.0, t.muted_foreground))
            .child(text(lvl_cap).font(font(12.0, 500.0)).color(t.foreground))
            .on_press(|s: &mut Pim| s.toggle_menu(Menu::Thinking));
        group = group.child(trigger);
    }

    group
}

/// Discrete stepped pill slider bar for thinking level (blue active track, dot ticks, white circular thumb).
fn thinking_slider_bar(levels: &[String], current: Option<&str>, t: &Tokens) -> El {
    let count = levels.len().max(1);
    let active_idx = current.and_then(|c| levels.iter().position(|l| l.eq_ignore_ascii_case(c))).unwrap_or(0);
    let seg_w: f32 = 28.0;
    let bar_w = (count as f32 * seg_w).max(84.0);
    let bar_h: f32 = 22.0;
    let thumb_d: f32 = 20.0;
    let fill_w = ((active_idx as f32 + 0.5) * seg_w + thumb_d * 0.45).clamp(bar_h, bar_w);
    let thumb_x = ((active_idx as f32 + 0.5) * seg_w - thumb_d * 0.5).clamp(1.0, bar_w - thumb_d - 1.0);

    let mut ticks = row().absolute(0.0, 0.0).w(bar_w).h(bar_h).center_y();
    for (i, lvl) in levels.iter().enumerate() {
        let chosen = lvl.clone();
        let dot_color = if i < active_idx {
            Color::WHITE.alpha(0.55)
        } else if i == active_idx {
            Color::TRANSPARENT
        } else {
            t.muted_foreground.alpha(0.55)
        };
        ticks = ticks.child(
            row()
                .key(format!("thinking-step-{lvl}"))
                .w(seg_w)
                .h(bar_h)
                .center()
                .role("button")
                .label(format!("Thinking: {lvl}"))
                .help(lvl.clone())
                .focusable(true)
                .child(el().size(4.0, 4.0).radius(2.0).fill(dot_color))
                .on_press(move |s: &mut Pim| {
                    s.pending_thinking = Some(chosen.clone());
                    s.menu = None;
                }),
        );
    }

    let track = el()
        .key("thinking-slider-bar")
        .w(bar_w)
        .h(bar_h)
        .radius(bar_h * 0.5)
        .fill(t.secondary)
        .border(1.0, t.border)
        .child(el().absolute(0.0, 0.0).w(fill_w).h(bar_h).radius(bar_h * 0.5).fill(t.primary))
        .child(ticks)
        .child(el().absolute(thumb_x, (bar_h - thumb_d) * 0.5).size(thumb_d, thumb_d).radius(thumb_d * 0.5).fill(Color::WHITE));

    row().center_y().gap(6.0).child(track)
}
