//! Arc-inspired New Chat screen: official Pim pixel-art logo centered in the open canvas
//! with a floating rounded prompt bar pinned at the bottom like a normal chat.

use rune::{Color, El, SurfaceFit, col, el, row, spacer, text, text_input};

use crate::attach::AttachTarget;
use crate::images::{Slot, wallpaper_key};
use crate::state::{Pim, Popover};
use crate::theme::{Tokens, Wallpaper};
use crate::view::composer::{PILL_MAX_WIDTH, TOUCH, attach_buttons, attachment_chips, right_icon_pickers};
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

    let hero = col()
        .key("new-tab-hero")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .center()
        .pb(24.0)
        .child(crate::icons::pim_logo_el(48.0));

    let bottom = col()
        .key("new-tab-bottom")
        .w_full()
        .items_center()
        .px(if compact { 8.0 } else { 20.0 })
        .pb(if compact { 8.0 } else { 16.0 })
        .child(prompt_bar(s, t, k, compact, layer));

    root.child(hero).child(bottom)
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
        .min_h(40.0)
        .max_h(150.0)
        .on_edit(|s: &mut Pim| &mut s.new_tab.input)
        .on_input_key(crate::view::composer::paste_image_key)
        .on_submit(|s: &mut Pim, tx| s.send_new_tab(tx));

    let picker_open = s.popover == Some(Popover::NewTabAgent);
    let picker = row()
        .key("nt-agent-pill")
        .h(if compact { TOUCH } else { 28.0 })
        .pl(if compact { 10.0 } else { 4.0 })
        .pr(9.0)
        .gap(6.0)
        .radius(if compact { TOUCH / 2.0 } else { 14.0 })
        .continuous_corners()
        .center_y()
        .fill(if picker_open { t.frame_active } else { t.frame_tile })
        .border(1.0, if picker_open { t.foreground.alpha(0.32) } else { t.border })
        .hover_fill(t.frame_tile_hover)
        .role("button")
        .label(format!("Agent: {agent_name}"))
        .help("Choose an agent")
        .checked(picker_open)
        .focusable(true)
        .child(agent_avatar(s, agent, &agent_name, 20.0, t))
        // A phone's row has no room for the name: the avatar and the placeholder say who it is.
        .children((!compact).then(|| text(agent_name.clone()).font(font(12.0, 600.0)).color(t.foreground)))
        .child(icon_el(LucideIcon::ChevronDown, 12.5, t.muted_foreground))
        .on_press(|s: &mut Pim| s.toggle_popover(Popover::NewTabAgent));

    let mut send = row()
        .key("new-tab-send")
        .size(if compact { TOUCH } else { 30.0 }, if compact { TOUCH } else { 30.0 })
        .radius(if compact { TOUCH / 2.0 } else { 15.0 })
        .center()
        .role("button")
        .label("Start chat")
        .help("Start chat")
        .fill(if can_send { t.foreground } else { t.frame_tile })
        .child(icon_el(LucideIcon::ArrowUp, 15.5, if can_send { t.background } else { t.muted_foreground }));
    if can_send {
        send = send.focusable(true).hover_brightness(1.08).on_press(|s: &mut Pim, tx: &mut rune::Tx| s.send_new_tab(tx));
    }

    let (pickers, open_picker) = right_icon_pickers(s, t, k, compact, layer);
    let controls = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .children(attach_buttons(s, t, AttachTarget::NewTab, "new-tab", compact))
        .child(picker)
        .child(spacer())
        .child(pickers)
        .child(send);

    let mut bar = col()
        .key("new-tab-prompt")
        .w_full()
        .max_w(PILL_MAX_WIDTH)
        .px(if compact { 10.0 } else { 16.0 })
        .py(if compact { 10.0 } else { 13.0 })
        .gap(9.0)
        .radius(18.0)
        .continuous_corners()
        .fill(t.surface)
        .border(1.0, t.card_border)
        .shadow(4.0, 20.0, t.shadow_color);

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
    bar = bar.child(input);
    if let Some(open) = open_picker {
        bar = bar.child(row().w_full().justify_end().child(open));
    }
    bar.child(controls)
}
