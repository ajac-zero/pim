//! The signature floating Liquid Glass composer pill: a thick frosted capsule hovering near the bottom of the chat with a
//! specular rim and soft shadow. It holds the reply field (`Reply to <Agent>…`), attachment chips, the
//! agent / thinking / model pickers and the attach and send controls.

use rune::{Color, El, Key, KeyEvent, SurfaceFit, col, el, row, spacer, text, text_input};
use rune_kit::{ControlSize, Kit, Select, SelectOption};

use crate::attach::{AttachStatus, AttachTarget};
use crate::images::is_image_path;
use crate::state::{Menu, Pim};
use crate::tabs::TabKind;
use crate::theme::Tokens;
use crate::widgets::*;

/// Widest the pill grows: the reading column.
pub const PILL_MAX_WIDTH: f32 = 760.0;
/// Room the transcript keeps clear at its end so the last message is never under the floating pill.
pub const CLEARANCE: f32 = 108.0;
/// The same under the compact composer, which is shorter.
pub const COMPACT_CLEARANCE: f32 = 100.0;
/// The smallest a finger's target is in the compact layout.
pub const TOUCH: f32 = 40.0;

/// The floating composer, drawn in an overlay that lets the transcript beneath keep scrolling.
pub fn composer_overlay(s: &Pim, t: &Tokens, k: &Kit, compact: bool, layer: &mut Vec<El>) -> El {
    col()
        .key("composer-overlay")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .justify_end()
        .items_center()
        .px(if compact { 10.0 } else { 20.0 })
        .pb(if compact { 6.0 } else { 16.0 })
        .hover_passes_below()
        .wheel_passes_below()
        .child(composer_pill(s, t, k, compact, layer))
}

fn composer_pill(s: &Pim, t: &Tokens, k: &Kit, compact: bool, layer: &mut Vec<El>) -> El {
    let agent_name = s.current_agent().map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    let running = s.active_chat_id().is_some() && s.chat.as_ref().is_some_and(|c| c.running());
    let has_text = !s.composer.text.trim().is_empty() || !s.composer_files.is_empty() || !s.pasted_images.is_empty();
    let uploading = s.uploading(AttachTarget::Composer);
    let is_new_chat = matches!(s.tabs.active_tab().kind, TabKind::NewChat { .. });

    let placeholder = if is_new_chat { format!("Message {agent_name}…") } else { format!("Reply to {agent_name}…") };
    let input = text_input(&s.composer, t.body_font(400.0))
        .key("composer-input")
        .label(format!("Message {agent_name}"))
        .placeholder(placeholder, t.muted_foreground)
        .color(t.foreground)
        .w_full()
        .min_h(if compact { 28.0 } else { 40.0 })
        .max_h(if compact { 132.0 } else { 150.0 })
        .on_edit(|s: &mut Pim| &mut s.composer)
        .on_input_key(paste_image_key)
        .on_submit(|s: &mut Pim, tx| s.send(tx));

    let mut pill_el = prompt_surface(t, compact).key("composer");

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
                .child(icon_button("reply-close", LucideIcon::X, "Close reply", t, |s| s.exit_reply_mode()))
                .px(if compact { 10.0 } else { 0.0 }),
        );
    }

    if !s.composer_files.is_empty() {
        pill_el = pill_el.child(attachment_chips(s, AttachTarget::Composer, "reply-attachment", compact, t));
    }

    if !s.pasted_images.is_empty() {
        let mut previews = row().w_full().gap(8.0).center_y();
        for (idx, img) in s.pasted_images.iter().enumerate() {
            previews = previews.child(pasted_image_thumb(idx, &img.pixels, "composer-pasted", t, move |s| s.remove_pasted_image(idx)));
        }
        pill_el = pill_el.child(previews);
    }
    pill_el = pill_el.child(prompt_field(input, compact));

    let mut controls = row()
        .w_full()
        .gap(if compact { 2.0 } else { 6.0 })
        .center_y()
        .children(attach_buttons(s, t, AttachTarget::Composer, "composer", compact));
    if is_new_chat && s.agents.len() > 1 {
        controls = controls.child(agent_picker(s, k, layer));
    }
    let (pickers, open_picker) = right_icon_pickers(s, t, k, compact, layer);
    if let Some(open) = open_picker {
        pill_el = pill_el.child(picker_row(open, compact));
    }
    controls = if compact {
        // The model sits with the other things that shape a message; only Send is at the far end.
        controls.child(pickers).child(spacer())
    } else {
        controls.child(spacer()).child(pickers)
    };

    let stop = running && !has_text;
    let (icon, fill, ink, label) = if stop {
        (LucideIcon::Square, t.foreground, t.background, "Stop")
    } else if has_text && !uploading {
        (LucideIcon::ArrowUp, t.foreground, t.background, if running { "Queue" } else { "Send" })
    } else {
        (LucideIcon::ArrowUp, t.secondary, t.muted_foreground, "Send")
    };
    let mut send = row()
        .key("composer-send")
        .size(if compact { TOUCH } else { 30.0 }, if compact { TOUCH } else { 30.0 })
        .radius(if compact { TOUCH / 2.0 } else { 15.0 })
        .center()
        .role("button")
        .label(label.to_string())
        .help(label.to_string())
        .fill(fill)
        .child(icon_el(icon, if compact { 19.0 } else { 16.0 }, ink));
    if stop {
        send = send.focusable(true).hover_brightness(1.06).on_press(|s: &mut Pim| s.abort());
    } else if has_text && !uploading {
        send = send.focusable(true).hover_brightness(1.06).on_press(|s: &mut Pim, tx: &mut rune::Tx| s.send(tx));
    }
    controls = controls.child(send);

    pill_el.child(controls)
}

/// The card a prompt is written in: the composer's, and the new chat screen's.
pub(crate) fn prompt_surface(t: &Tokens, compact: bool) -> El {
    let card = col().w_full().max_w(PILL_MAX_WIDTH).continuous_corners().fill(t.surface).border(1.0, t.card_border);
    if compact {
        card.px(6.0).pt(9.0).pb(5.0).gap(2.0).radius(26.0).shadow(2.0, 10.0, t.shadow_color)
    } else {
        card.px(16.0).py(13.0).gap(9.0).radius(18.0).shadow(4.0, 20.0, t.shadow_color)
    }
}

/// The text of a prompt, lined up with the glyphs of the buttons under it in the compact card.
pub(crate) fn prompt_field(input: El, compact: bool) -> El {
    if compact { col().w_full().px(10.0).child(input) } else { input }
}

/// The open model list or thinking slider, on a row of its own in the compact card.
pub(crate) fn picker_row(open: El, compact: bool) -> El {
    let row = row().w_full();
    if compact { row.px(4.0).pb(6.0).child(open) } else { row.justify_end().child(open) }
}

/// The "+" that opens the file picker, and on a phone the button that opens its photo picker.
pub(crate) fn attach_buttons(s: &Pim, t: &Tokens, target: AttachTarget, prefix: &str, compact: bool) -> Vec<El> {
    let size = if compact { TOUCH } else { 28.0 };
    let button = |key: String, icon: LucideIcon, label: &str| {
        let button = row()
            .key(key)
            .size(size, size)
            .radius(size / 2.0)
            .center()
            .role("button")
            .label(label.to_string())
            .help(label.to_string())
            .focusable(true);
        if compact {
            button.press_fill(t.secondary).child(icon_el(icon, 20.0, t.muted_foreground))
        } else {
            button.fill(t.frame_tile).border(1.0, t.border).hover_fill(t.frame_tile_hover).child(icon_el(icon, 14.5, t.muted_foreground))
        }
    };
    let mut buttons = vec![
        button(format!("{prefix}-attach"), LucideIcon::Plus, "Attach files")
            .on_press(move |s: &mut Pim, tx: &mut rune::Tx| s.pick_attachments(target, tx)),
    ];
    if s.mobile {
        buttons.push(
            button(format!("{prefix}-photo"), LucideIcon::Image, "Attach photos")
                .on_press(move |s: &mut Pim, tx: &mut rune::Tx| s.pick_photos(target, tx)),
        );
    }
    buttons
}

/// The files attached to a draft: each with its name, how its upload stands, and a button to take it off.
pub(crate) fn attachment_chips(s: &Pim, target: AttachTarget, prefix: &str, compact: bool, t: &Tokens) -> El {
    // Three to a row, so that ten files stay inside the prompt; a phone fits one.
    let per_row = if compact { 1 } else { 3 };
    let remove = if compact { TOUCH } else { 16.0 };
    let mut rows = col().w_full().gap(6.0);
    let mut chips = row().w_full().gap(6.0).center_y();
    for (idx, file) in s.attachments(target).iter().enumerate() {
        if idx > 0 && idx % per_row == 0 {
            rows = rows.child(std::mem::replace(&mut chips, row().w_full().gap(6.0).center_y()));
        }
        let id = file.id;
        let (status, ink) = match file.status {
            AttachStatus::Uploading => ("Uploading…", t.muted_foreground),
            AttachStatus::Saved(_) => ("Saved", t.muted_foreground),
            AttachStatus::Failed => ("Failed", t.destructive),
        };
        chips = chips.child(
            row()
                .key(format!("{prefix}-{idx}"))
                .h(if compact { TOUCH } else { 26.0 })
                .px(10.0)
                .radius(13.0)
                .gap(6.0)
                .center_y()
                .fill(t.frame_tile)
                .border(1.0, t.border)
                .child(icon_el(if is_image_path(&file.name) { LucideIcon::Image } else { LucideIcon::Paperclip }, 12.5, t.muted_foreground))
                .child(text(short_name(&file.name)).font(font(12.0, 500.0)).color(t.foreground))
                .child(text(status.to_string()).key(format!("{prefix}-status-{idx}")).font(font(11.0, 400.0)).color(ink))
                .child(
                    row()
                        .key(format!("{prefix}-rm-{idx}"))
                        .size(remove, remove)
                        .radius(remove / 2.0)
                        .center()
                        .role("button")
                        .label(format!("Remove {}", file.name))
                        .focusable(true)
                        .child(icon_el(LucideIcon::X, 10.5, t.muted_foreground))
                        .on_press(move |s: &mut Pim| s.remove_attachment(target, id)),
                ),
        );
    }
    rows.child(chips)
}

/// A name cut in the middle to fit a chip, keeping its end and so its extension.
fn short_name(name: &str) -> String {
    let chars: Vec<char> = name.chars().collect();
    if chars.len() <= 22 {
        return name.to_string();
    }
    format!("{}…{}", chars[..12].iter().collect::<String>(), chars[chars.len() - 9..].iter().collect::<String>())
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
/// In the compact layout the two are the halves of one labelled pill, and the open menu or slider is returned for a row
/// of its own.
pub(crate) fn right_icon_pickers(s: &Pim, t: &Tokens, k: &Kit, compact: bool, layer: &mut Vec<El>) -> (El, Option<El>) {
    let mut group = if compact {
        row().h(TOUCH).radius(TOUCH / 2.0).center_y().fill(t.frame_tile).min_w(0.0).shrink()
    } else {
        row().gap(6.0).center_y()
    };
    let mut above = None;
    let model = s.effective_model();
    let choose_model = |s: &mut Pim, id: &str| {
        if let Some((provider, id)) = id.split_once('|') {
            s.pending_model = Some(pim_client::model::ModelRef { provider: provider.into(), id: id.into() });
            s.pending_thinking = None;
            s.refresh_session_meta();
        }
        s.menu = None;
    };
    // A bordered chip on the desktop, a borderless half of the pill on a phone.
    let trigger_box = |key: &str| {
        let chip = row().key(key.to_string()).gap(5.0).center_y().focusable(true);
        if compact {
            chip.h(TOUCH).px(12.0).radius(TOUCH / 2.0).press_fill(t.secondary)
        } else {
            chip.radius(8.0).continuous_corners().border(1.0, t.border).h(28.0).px(9.0)
        }
    };

    if !s.models.is_empty() {
        let current = model.as_ref().map(|m| format!("{}|{}", m.provider, m.id));
        let (prov, mid, title) = model.as_ref().map(|m| (m.provider.as_str(), m.id.as_str(), s.model_title(m))).unwrap_or(("", "", "Model".to_string()));
        let mut trigger = trigger_box("model-trigger")
            .gap(6.0)
            .role("button")
            .label(format!("Model: {title}"))
            .help(title.clone())
            .child(crate::icons::model_logo_el(prov, mid, if compact { 15.0 } else { 13.5 }, t.foreground))
            .on_press(|s: &mut Pim| s.toggle_menu(Menu::Model));
        trigger = if compact {
            // The mark already says whose model it is.
            let short = title.strip_prefix("Claude ").unwrap_or(&title).to_string();
            trigger.min_w(0.0).shrink().child(text(short).font(font(13.5, 500.0)).color(t.foreground).truncate().shrink())
        } else {
            trigger.fill(t.frame_tile).hover_fill(t.frame_tile_hover).child(text(title).font(font(12.0, 500.0)).color(t.foreground))
        };
        if s.menu != Some(Menu::Model) {
            group = group.child(trigger);
        } else if compact {
            // The list has a row of its own; its chip stays to close it.
            above = Some(model_list(s, current.as_deref(), t, choose_model));
            group = group.child(trigger);
        } else {
            // The open menu stands where its chip was.
            let popup = Select::options("model", s.model_options())
                .current(current.as_deref())
                .open(true)
                .control_size(ControlSize::Small)
                .on_toggle(|s: &mut Pim| s.toggle_menu(Menu::Model))
                .on_close(|s: &mut Pim| s.menu = None)
                .on_choose(move |s: &mut Pim, id: &str, _| choose_model(s, id))
                .build(k, layer)
                .label("Model");
            group = group.child(popup);
        }
    }

    if let Some(model) = &model
        && !model.thinking_levels.is_empty()
    {
        let level = s.effective_thinking();
        let lvl_str = level.as_deref().unwrap_or("off");
        if s.menu == Some(Menu::Thinking) {
            if compact {
                above = Some(thinking_chips(&model.thinking_levels, level.as_deref(), t));
            } else {
                group = group.child(thinking_slider_bar(&model.thinking_levels, level.as_deref(), t));
            }
        }
        let lvl_cap = capitalized(lvl_str);
        let mut trigger = trigger_box("thinking-trigger")
            .role("button")
            .label(format!("Thinking level: {lvl_str}"))
            .help(format!("Thinking: {lvl_str}"))
            .child(crate::icons::thinking_brain_el(level.as_deref(), if compact { 15.0 } else { 13.0 }, t.muted_foreground))
            .on_press(|s: &mut Pim| s.toggle_menu(Menu::Thinking));
        trigger = if compact {
            if !s.models.is_empty() {
                group = group.child(el().w(1.0).h(18.0).fill(t.border));
            }
            trigger.child(text(lvl_cap).font(font(13.5, 500.0)).color(t.muted_foreground))
        } else {
            trigger
                .fill(if s.menu == Some(Menu::Thinking) { t.secondary } else { t.muted })
                .hover_fill(t.secondary)
                .child(text(lvl_cap).font(font(12.0, 500.0)).color(t.foreground))
        };
        group = group.child(trigger);
    }

    (group, above)
}

/// Discrete stepped pill slider bar for thinking level (blue active track, dot ticks, white circular thumb).
fn thinking_slider_bar(levels: &[String], current: Option<&str>, t: &Tokens) -> El {
    let count = levels.len().max(1);
    let active_idx = current.and_then(|c| levels.iter().position(|l| l.eq_ignore_ascii_case(c))).unwrap_or(0);
    let (seg_w, bar_h): (f32, f32) = (28.0, 22.0);
    let bar_w = (count as f32 * seg_w).max(84.0);
    let thumb_d = bar_h - 2.0;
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

fn capitalized(word: &str) -> String {
    let mut chars = word.chars();
    chars.next().map(|c| format!("{}{}", c.to_uppercase(), chars.as_str())).unwrap_or_default()
}

/// The models in the compact card: a row each, the current one ticked.
fn model_list(s: &Pim, current: Option<&str>, t: &Tokens, choose: impl Fn(&mut Pim, &str) + Copy + 'static) -> El {
    let mut list = col().key("model-list").w_full().max_h(264.0).scroll(rune::ScrollSpec { stick_bottom: false });
    for model in &s.models {
        let id = format!("{}|{}", model.provider, model.id);
        let name = s.model_providers.label(model).to_string();
        let selected = current == Some(id.as_str());
        let mut item = row()
            .key(format!("model-option-{id}"))
            .w_full()
            .h(44.0)
            .px(8.0)
            .gap(10.0)
            .radius(14.0)
            .continuous_corners()
            .center_y()
            .role("menuitem")
            .label(name.clone())
            .checked(selected)
            .focusable(true)
            .fill(if selected { t.frame_tile } else { Color::TRANSPARENT })
            .press_fill(t.secondary)
            .child(text(name).font(font(14.5, 500.0)).color(t.foreground).truncate().shrink().grow(1.0));
        if selected {
            item = item.child(icon_el(LucideIcon::Check, 17.0, t.primary));
        }
        list = list.child(item.on_press(move |s: &mut Pim| choose(s, &id)));
    }
    list
}

/// The thinking levels in the compact card, named: a phone has no hover to say what a dot stands for.
fn thinking_chips(levels: &[String], current: Option<&str>, t: &Tokens) -> El {
    let mut chips = row().key("thinking-levels").w_full().flex_wrap().gap(6.0);
    for level in levels {
        let chosen = level.clone();
        let selected = current.is_some_and(|c| c.eq_ignore_ascii_case(level));
        chips = chips.child(
            row()
                .key(format!("thinking-step-{level}"))
                .h(TOUCH)
                .px(14.0)
                .radius(TOUCH / 2.0)
                .center()
                .role("button")
                .label(format!("Thinking: {level}"))
                .checked(selected)
                .focusable(true)
                .fill(if selected { t.foreground } else { t.frame_tile })
                .press_brightness(0.95)
                .child(text(capitalized(level)).font(font(13.5, 500.0)).color(if selected { t.background } else { t.foreground }))
                .on_press(move |s: &mut Pim| {
                    s.pending_thinking = Some(chosen.clone());
                    s.menu = None;
                }),
        );
    }
    chips
}
