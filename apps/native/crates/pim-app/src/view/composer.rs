//! The composer: one rounded field at the bottom with the model and thinking pickers and the round send button.

use rune::{El, col, el, row, spacer, text_input};
use rune_kit::{ControlSize, Kit, Select, SelectOption};

use crate::state::{Menu, Pim, Target};
use crate::theme::Tokens;
use crate::widgets::*;

pub fn composer(s: &Pim, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let name = s.current_agent().map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    let running = matches!(&s.target, Target::Chat(_)) && s.chat.as_ref().is_some_and(|c| c.running());
    let has_text = !s.composer.text.trim().is_empty();
    let input = text_input(&s.composer, font(BODY, 400.0))
        .key("composer")
        .label(format!("Message {name}"))
        .placeholder(format!("Message {name}"), t.muted_foreground)
        .color(t.foreground)
        .w_full()
        .min_h(24.0)
        .max_h(190.0)
        .on_edit(|s: &mut Pim| &mut s.composer)
        .on_submit(|s: &mut Pim, tx| s.send(tx));

    let mut controls = row().w_full().h(34.0).gap(6.0).center_y();
    if matches!(s.target, Target::NewChat) && s.agents.len() > 1 {
        let options: Vec<SelectOption> = s.agents.iter().map(|a| SelectOption::new(a.id.clone(), a.name.clone())).collect();
        let current = s.current_agent().map(|a| a.id.clone());
        controls = controls.child(
            Select::options("agent", options)
                .current(current.as_deref())
                .open(s.menu == Some(Menu::Agent))
                .control_size(ControlSize::Large)
                .on_toggle(|s: &mut Pim| s.menu = if s.menu == Some(Menu::Agent) { None } else { Some(Menu::Agent) })
                .on_close(|s: &mut Pim| s.menu = None)
                .on_choose(|s: &mut Pim, id: &str, _| {
                    s.new_chat_agent = Some(id.to_string());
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
                .on_toggle(|s: &mut Pim| s.menu = if s.menu == Some(Menu::Thinking) { None } else { Some(Menu::Thinking) })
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
                .on_toggle(|s: &mut Pim| s.menu = if s.menu == Some(Menu::Model) { None } else { Some(Menu::Model) })
                .on_close(|s: &mut Pim| s.menu = None)
                .on_choose(|s: &mut Pim, id: &str, _| {
                    if let Some((provider, id)) = id.split_once('|') {
                        s.pending_model = Some(pim_client::model::ModelRef { provider: provider.into(), id: id.into() });
                        // A model with no thinking choices has nothing to apply.
                        s.pending_thinking = None;
                    }
                    s.menu = None;
                })
                .build(k, layer)
                .label("Model"),
        );
    }
    // Stop while the agent works and there is nothing to say; send otherwise.
    let stop = running && !has_text;
    let (icon, fill, ink, label) = if stop {
        (&STOP, t.primary, t.primary_foreground, "Stop")
    } else if has_text {
        (&SEND, t.primary, t.primary_foreground, "Send")
    } else {
        (&SEND, t.muted, t.muted_foreground, "Send")
    };
    let mut send = row()
        .key("send")
        .size(32.0, 32.0)
        .radius(16.0)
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

    let frame = col()
        .w_full()
        .max_w(super::chat::MAX_WIDTH - 48.0)
        .px(16.0)
        .pt(12.0)
        .pb(8.0)
        .gap(6.0)
        .radius(18.0)
        .fill(t.background)
        .border(1.0, t.input)
        .child(input)
        .child(controls);
    col().w_full().px(24.0).pb(20.0).pt(8.0).items_center().child(frame).child(el().h(0.0))
}
