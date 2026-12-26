//! Arc-inspired New Chat screen: official Pim pixel-art logo centered in the open canvas
//! with a floating rounded prompt bar pinned at the bottom like a normal chat.

use rune::{Color, El, SurfaceFit, col, el, row, spacer, text, text_input};

use crate::images::{Slot, wallpaper_key};
use crate::state::{Pim, Popover};
use crate::theme::{Tokens, Wallpaper};
use crate::view::composer::PILL_MAX_WIDTH;
use crate::widgets::*;

pub fn new_tab(s: &Pim, t: &Tokens, k: &rune_kit::Kit, _viewport: (f32, f32), layer: &mut Vec<El>) -> El {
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
        .px(20.0)
        .pb(16.0)
        .child(prompt_bar(s, t, k, layer));

    root.child(hero).child(bottom)
}

/// The floating bottom prompt card, sized and padded to match the normal chat composer.
fn prompt_bar(s: &Pim, t: &Tokens, k: &rune_kit::Kit, layer: &mut Vec<El>) -> El {
    let agent = s.new_tab_agent();
    let agent_name = agent.map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    let can_send = (!s.new_tab.input.text.trim().is_empty() || !s.new_tab.attachments.is_empty() || !s.new_tab.pasted_images.is_empty()) && s.conn.is_some();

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

    let attach = row()
        .key("new-tab-attach")
        .size(28.0, 28.0)
        .radius(14.0)
        .center()
        .role("button")
        .label("Attach a workspace file")
        .help("Attach a workspace file")
        .focusable(true)
        .fill(t.frame_tile)
        .border(1.0, t.border)
        .hover_fill(t.frame_tile_hover)
        .child(icon_el(LucideIcon::Plus, 14.5, t.muted_foreground))
        .on_press(|s: &mut Pim| s.new_tab.attaching = !s.new_tab.attaching);

    let picker_open = s.popover == Some(Popover::NewTabAgent);
    let picker = row()
        .key("nt-agent-pill")
        .h(28.0)
        .pl(4.0)
        .pr(9.0)
        .gap(6.0)
        .radius(14.0)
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
        .child(text(agent_name).font(font(12.0, 600.0)).color(t.foreground))
        .child(icon_el(LucideIcon::ChevronDown, 12.5, t.muted_foreground))
        .on_press(|s: &mut Pim| s.toggle_popover(Popover::NewTabAgent));

    let mut send = row()
        .key("new-tab-send")
        .size(30.0, 30.0)
        .radius(15.0)
        .center()
        .role("button")
        .label("Start chat")
        .help("Start chat")
        .fill(if can_send { t.foreground } else { t.frame_tile })
        .child(icon_el(LucideIcon::ArrowUp, 15.5, if can_send { t.background } else { t.muted_foreground }));
    if can_send {
        send = send.focusable(true).hover_brightness(1.08).on_press(|s: &mut Pim, tx: &mut rune::Tx| s.send_new_tab(tx));
    }

    let controls = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(attach)
        .child(picker)
        .child(spacer())
        .child(crate::view::composer::right_icon_pickers(s, t, k, layer))
        .child(send);

    let mut bar = col()
        .key("new-tab-prompt")
        .w_full()
        .max_w(PILL_MAX_WIDTH)
        .px(16.0)
        .py(13.0)
        .gap(9.0)
        .radius(18.0)
        .continuous_corners()
        .fill(t.surface)
        .border(1.0, t.card_border)
        .shadow(4.0, 20.0, t.shadow_color);

    if !s.new_tab.attachments.is_empty() {
        let mut chips = row().w_full().gap(6.0).center_y();
        for (idx, path) in s.new_tab.attachments.iter().enumerate() {
            let short = path.rsplit('/').next().unwrap_or(path);
            chips = chips.child(
                row()
                    .key(format!("new-tab-attachment-{idx}"))
                    .h(26.0)
                    .px(10.0)
                    .radius(13.0)
                    .gap(6.0)
                    .center_y()
                    .fill(t.frame_tile)
                    .border(1.0, t.border)
                    .child(icon_el(LucideIcon::Paperclip, 12.5, t.muted_foreground))
                    .child(text(short.to_string()).font(font(12.0, 500.0)).color(t.foreground))
                    .child(
                        row()
                            .key(format!("new-tab-attachment-rm-{idx}"))
                            .size(16.0, 16.0)
                            .radius(8.0)
                            .center()
                            .role("button")
                            .label("Remove attachment")
                            .focusable(true)
                            .child(icon_el(LucideIcon::X, 10.5, t.muted_foreground))
                            .on_press(move |s: &mut Pim| {
                                if idx < s.new_tab.attachments.len() {
                                    s.new_tab.attachments.remove(idx);
                                }
                            }),
                    ),
            );
        }
        bar = bar.child(chips);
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
    if s.new_tab.attaching {
        let field = text_input(&s.new_tab.attach_input, t.meta_font(400.0))
            .key("new-tab-attach-input")
            .label("Attach workspace file path")
            .placeholder("/workspace/notes.md", t.muted_foreground)
            .color(t.foreground)
            .grow(1.0)
            .on_edit(|s: &mut Pim| &mut s.new_tab.attach_input)
            .on_submit(|s: &mut Pim, _| {
                let path = s.new_tab.attach_input.text.clone();
                s.attach_to_new_tab(&path);
            });
        bar = bar.child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(row().grow(1.0).h(32.0).px(12.0).radius(10.0).continuous_corners().center_y().fill(t.frame_tile).border(1.0, t.input).child(field))
                .child(
                    pill("new-tab-attach-add", "Attach", t, |s| {
                        let path = s.new_tab.attach_input.text.clone();
                        s.attach_to_new_tab(&path);
                    })
                    .h(32.0)
                    .px(12.0),
                ),
        );
    }
    bar.child(controls)
}
