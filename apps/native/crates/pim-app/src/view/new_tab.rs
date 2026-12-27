//! Arc-inspired New Chat screen: official Pim pixel-art logo centered in the open canvas
//! with a floating rounded prompt bar pinned at the bottom like a normal chat.

use rune::{Color, El, SurfaceFit, col, el, row, spacer, text, text_input};

use crate::attach::AttachTarget;
use crate::images::{Slot, wallpaper_key};
use crate::state::{Pim, Popover};
use crate::theme::{Tokens, Wallpaper};
use crate::view::composer::{TOUCH, attach_buttons, attachment_chips, picker_row, prompt_field, prompt_surface, right_icon_pickers};
use crate::widgets::*;

pub fn new_tab(s: &Pim, t: &Tokens, k: &rune_kit::Kit, _viewport: (f32, f32), compact: bool, layer: &mut Vec<El>) -> El {
    let wp = &s.prefs.wallpaper;
    let (top_c, mid_c, bot_c) = wp.gradient_stops(t.dark);
    let dark_backdrop = wp.is_dark_backdrop(t.dark);

    let bg_alpha = if *wp == Wallpaper::default() { 0.0 } else { 0.92 };
    let mut root = col().key("new-tab").w_full().grow(1.0).min_h(0.0);
    if bg_alpha > 0.0 {
        root = root
            .fill(mid_c.alpha(bg_alpha))
            .linear_gradient(std::f32::consts::PI, [(0.0, top_c.alpha(bg_alpha)), (0.52, mid_c.alpha(bg_alpha)), (1.0, bot_c.alpha(bg_alpha))]);
    }
    if let Wallpaper::CustomImage(path) = wp
        && let Some(Slot::Ready { pixels, .. }) = s.images.get(&wallpaper_key(path))
    {
        root = root
            .child(el().key("new-tab-wallpaper-image").absolute(0.0, 0.0).w_full().h_full().pixels_fit(pixels, SurfaceFit::Fill))
            .child(el().absolute(0.0, 0.0).w_full().h_full().fill(if dark_backdrop { Color::BLACK.alpha(0.32) } else { Color::WHITE.alpha(0.36) }));
    }

    let mut hero = col()
        .key("new-tab-hero")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .center()
        .pb(24.0)
        .child(crate::icons::pim_logo_el(48.0));
    // A phone's prompt has no room to say who it is for, so the middle of the screen does.
    if compact {
        hero = hero.gap(18.0).child(text("What can I help with?").key("new-tab-greeting").font(font(21.0, 600.0)).color(t.foreground)).child(agent_chip(s, t));
    }

    let bottom = col()
        .key("new-tab-bottom")
        .w_full()
        .items_center()
        .px(if compact { 10.0 } else { 20.0 })
        .pb(if compact { 6.0 } else { 16.0 })
        .child(prompt_bar(s, t, k, compact, layer));

    root.child(hero).child(bottom)
}

/// Who the new chat is with; a press offers the others.
fn agent_chip(s: &Pim, t: &Tokens) -> El {
    let agent = s.new_tab_agent();
    let agent_name = agent.map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    let open = s.popover == Some(Popover::NewTabAgent);
    row()
        .key("nt-agent-pill")
        .h(t.control(28.0))
        .pl(if t.phone { 8.0 } else { 4.0 })
        .pr(if t.phone { 14.0 } else { 9.0 })
        .gap(if t.phone { 8.0 } else { 6.0 })
        .radius(t.control(28.0) / 2.0)
        .continuous_corners()
        .center_y()
        .fill(if open { t.frame_active } else { t.frame_tile })
        .border(1.0, if open { t.foreground.alpha(0.32) } else { t.border })
        .hover_fill(t.frame_tile_hover)
        .role("button")
        .label(format!("Agent: {agent_name}"))
        .help("Choose an agent")
        .checked(open)
        .focusable(true)
        .child(agent_avatar(s, agent, &agent_name, if t.phone { 24.0 } else { 20.0 }, t))
        .child(text(agent_name.clone()).font(font(if t.phone { 14.0 } else { 12.0 }, 600.0)).color(t.foreground))
        .child(icon_el(LucideIcon::ChevronDown, if t.phone { 15.0 } else { 12.5 }, t.muted_foreground))
        .on_press(|s: &mut Pim| s.toggle_popover(Popover::NewTabAgent))
}

/// The floating bottom prompt card, sized and padded to match the normal chat composer.
fn prompt_bar(s: &Pim, t: &Tokens, k: &rune_kit::Kit, compact: bool, layer: &mut Vec<El>) -> El {
    let agent = s.new_tab_agent();
    let agent_name = agent.map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    let has_content = !s.new_tab.input.text.trim().is_empty() || !s.new_tab.files.is_empty() || !s.new_tab.pasted_images.is_empty();
    let can_send = has_content && !s.uploading(AttachTarget::NewTab) && s.conn.is_some();

    let input = text_input(&s.new_tab.input, t.body_font(400.0))
        .key("new-tab-input")
        .label("Start a new chat")
        .placeholder(format!("Message {agent_name}…"), t.muted_foreground)
        .color(t.foreground)
        .w_full()
        .min_h(if compact { 28.0 } else { 40.0 })
        .max_h(if compact { 132.0 } else { 150.0 })
        .on_edit(|s: &mut Pim| &mut s.new_tab.input)
        .on_input_key(crate::view::composer::paste_image_key)
        .on_submit(|s: &mut Pim, tx| s.send_new_tab(tx));

    let mut send = row()
        .key("new-tab-send")
        .size(if compact { TOUCH } else { 30.0 }, if compact { TOUCH } else { 30.0 })
        .radius(if compact { TOUCH / 2.0 } else { 15.0 })
        .center()
        .role("button")
        .label("Start chat")
        .help("Start chat")
        .fill(if can_send {
            t.foreground
        } else if compact {
            t.secondary
        } else {
            t.frame_tile
        })
        .child(icon_el(LucideIcon::ArrowUp, if compact { 19.0 } else { 15.5 }, if can_send { t.background } else { t.muted_foreground }));
    if can_send {
        send = send.focusable(true).hover_brightness(1.08).on_press(|s: &mut Pim, tx: &mut rune::Tx| s.send_new_tab(tx));
    }

    let (pickers, open_picker) = right_icon_pickers(s, t, k, compact, layer);
    let mut controls = row()
        .w_full()
        .gap(if compact { 2.0 } else { 6.0 })
        .center_y()
        .children(attach_buttons(s, t, AttachTarget::NewTab, "new-tab", compact));
    controls = if compact {
        controls.child(pickers).child(spacer())
    } else {
        controls.child(agent_chip(s, t)).child(spacer()).child(pickers)
    };
    let controls = controls.child(send);

    let mut bar = prompt_surface(t, compact).key("new-tab-prompt");

    if !s.new_tab.files.is_empty() {
        bar = bar.child(attachment_chips(s, AttachTarget::NewTab, "new-tab-attachment", compact, t));
    }
    if !s.new_tab.pasted_images.is_empty() {
        let mut previews = row().w_full().gap(8.0).center_y();
        for (idx, img) in s.new_tab.pasted_images.iter().enumerate() {
            previews = previews.child(crate::view::composer::pasted_image_thumb(idx, &img.pixels, "new-tab-pasted", t, move |s| {
                s.remove_new_tab_pasted_image(idx);
            }));
        }
        bar = bar.child(previews);
    }
    bar = bar.child(prompt_field(input, compact));
    if let Some(open) = open_picker {
        bar = bar.child(picker_row(open, compact));
    }
    bar.child(controls)
}
