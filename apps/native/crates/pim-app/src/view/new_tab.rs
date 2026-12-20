//! The Chrome-style New Tab screen: the official Pim pixel-art logo beside the `Pim` wordmark, a floating Liquid Glass
//! prompt bar (`Start a new chat with <Agent>…`, with an inline agent picker, attach and send) that starts a chat right in
//! the tab, and a scannable list of Previous Chats under it. It opens on `+` / `⌘T` and whenever no chat tab is open.

use rune::{Color, El, SurfaceFit, col, el, row, spacer, text, text_input};

use crate::images::{Slot, wallpaper_key};
use crate::state::{Pim, Popover};
use crate::theme::{Tokens, Wallpaper};
use crate::widgets::*;

/// Width of the centered column the hero, prompt bar and chat list share.
pub const COLUMN_WIDTH: f32 = 680.0;
/// How many previous chats the list shows.
const PREVIOUS_CHATS: usize = 60;

pub fn new_tab(s: &Pim, t: &Tokens, k: &rune_kit::Kit, viewport: (f32, f32), layer: &mut Vec<El>) -> El {
    let wp = &s.prefs.wallpaper;
    let (top_c, mid_c, bot_c) = wp.gradient_stops(t.dark);
    let dark_backdrop = wp.is_dark_backdrop(t.dark);
    let ink = if dark_backdrop { rune::hex("#f5f5f7").unwrap() } else { t.foreground };
    let muted = if dark_backdrop { rune::hex("#c7ccdb").unwrap() } else { t.muted_foreground };

    // A porcelain (or obsidian) canvas, or the wallpaper chosen in Customize.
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

    let hero = row().key("new-tab-hero").center().child(crate::icons::pim_logo_el(44.0));

    let top_pad = (viewport.1 * 0.09).clamp(24.0, 84.0);
    let column = col()
        .w_full()
        .max_w(COLUMN_WIDTH)
        .h_full()
        .min_h(0.0)
        .px(20.0)
        .pt(top_pad)
        .pb(20.0)
        .gap(22.0)
        .items_center()
        .child(hero)
        .child(prompt_bar(s, t, k, layer))
        .child(previous_chats(s, t, ink, muted));

    root.child(row().w_full().grow(1.0).min_h(0.0).justify_center().child(column))
}

/// The floating Liquid Glass prompt bar.
fn prompt_bar(s: &Pim, t: &Tokens, k: &rune_kit::Kit, layer: &mut Vec<El>) -> El {
    let agent = s.new_tab_agent();
    let agent_name = agent.map(|a| a.name.clone()).unwrap_or_else(|| "Pim".into());
    let can_send = (!s.new_tab.input.text.trim().is_empty() || !s.new_tab.attachments.is_empty() || !s.new_tab.pasted_images.is_empty()) && s.conn.is_some();

    let input = text_input(&s.new_tab.input, t.body_font(400.0))
        .key("new-tab-input")
        .label("Start a new chat")
        .placeholder(format!("Start a new chat with {agent_name}…"), t.muted_foreground)
        .color(t.foreground)
        .w_full()
        .min_h(44.0)
        .max_h(140.0)
        .on_edit(|s: &mut Pim| &mut s.new_tab.input)
        .on_submit(|s: &mut Pim, tx| s.send_new_tab(tx));

    let picker_open = s.popover == Some(Popover::NewTabAgent);
    let picker = row()
        .key("nt-agent-pill")
        .h(32.0)
        .pl(5.0)
        .pr(10.0)
        .gap(7.0)
        .radius(0.0)
        .center_y()
        .fill(if picker_open { t.primary.alpha(if t.dark { 0.22 } else { 0.12 }) } else { t.secondary.alpha(0.8) })
        .hover_fill(t.secondary)
        .role("button")
        .label(format!("Agent: {agent_name}"))
        .help("Choose an agent")
        .checked(picker_open)
        .focusable(true)
        .child(agent_avatar(s, agent, &agent_name, 22.0, t))
        .child(text(agent_name).font(t.meta_font(600.0)).color(t.foreground))
        .child(icon_el(LucideIcon::ChevronDown, 13.0, t.muted_foreground))
        .on_press(|s: &mut Pim| s.toggle_popover(Popover::NewTabAgent));

    let mut send = row()
        .key("new-tab-send")
        .size(32.0, 32.0)
        .radius(0.0)
        .center()
        .role("button")
        .label("Start chat")
        .help("Start chat")
        .fill(if can_send { t.primary } else { t.secondary })
        .child(icon_el(LucideIcon::ArrowUp, 16.0, if can_send { t.primary_foreground } else { t.muted_foreground }));
    if can_send {
        send = send.focusable(true).hover_brightness(1.06).on_press(|s: &mut Pim, tx: &mut rune::Tx| s.send_new_tab(tx));
    }

    let controls = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(icon_button("new-tab-attach", LucideIcon::Paperclip, "Attach a workspace file", t, |s| s.new_tab.attaching = !s.new_tab.attaching))
        .child(picker)
        .child(spacer())
        .child(crate::view::composer::right_icon_pickers(s, t, k, layer))
        .child(send);

    let mut bar = col().key("new-tab-prompt").w_full().px(14.0).py(12.0).gap(10.0).fill(t.surface).border(1.0, t.border);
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
                    .fill(t.secondary)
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
                .child(row().grow(1.0).h(32.0).px(12.0).radius(10.0).center_y().fill(t.surface.alpha(0.7)).border(1.0, t.input).child(field))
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

/// The Previous Chats list under the prompt bar.
fn previous_chats(s: &Pim, t: &Tokens, ink: Color, muted: Color) -> El {
    let mut chats: Vec<&pim_client::model::Session> = s.sidebar.active().collect();
    chats.sort_by_key(|c| std::cmp::Reverse(c.updated_at));
    let mut section = col().key("previous-chats").w_full().grow(1.0).min_h(0.0).gap(8.0);
    section = section.child(text("Previous chats".to_string()).font(font(12.5, 600.0)).color(muted));
    if chats.is_empty() {
        return section
            .child(row().w_full().h(52.0).px(10.0).center_y().fill(t.surface).border(1.0, t.border).child(meta("No chats yet — say hello above.", muted)));
    }
    let mut list = col().w_full().gap(1.0).px(4.0).py(4.0);
    for chat in chats.into_iter().take(PREVIOUS_CHATS) {
        list = list.child(chat_row(s, chat, t, ink, muted));
    }
    let scroll_box = col()
        .key("previous-chats-scroll")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .fill(t.surface)
        .border(1.0, t.border)
        .scroll(rune::ScrollSpec { stick_bottom: false })
        .child(list);
    section.child(scroll_box)
}

fn chat_row(s: &Pim, chat: &pim_client::model::Session, t: &Tokens, ink: Color, muted: Color) -> El {
    let id = chat.id.clone();
    let agent = s.agent_of(&chat.id);
    let agent_name = chat.agent.as_ref().map(|a| a.name.as_str()).or(agent.map(|a| a.name.as_str())).unwrap_or("Pim");
    let title = chat.display_title().to_string();
    let mut row_el = row()
        .key(format!("recent-chat-{}", chat.id))
        .w_full()
        .h(52.0)
        .px(10.0)
        .gap(12.0)
        .radius(0.0)
        .center_y()
        .hover_fill(t.secondary.alpha(0.7))
        .role("button")
        .label(title.clone())
        .help(format!("Open {title}"))
        .focusable(true)
        .child(agent_avatar_with_status(s, agent, agent_name, 30.0, chat.busy, t))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(2.0)
                .child(text(title).font(t.body_font(if chat.unread { 600.0 } else { 500.0 })).color(ink).truncate().shrink())
                .child(meta(agent_name, muted)),
        )
        .child(text(ago(s.now(), chat.updated_at)).font(t.meta_font(400.0)).color(muted));
    if chat.unread {
        row_el = row_el.child(dot(9.0, t.primary).key(format!("recent-unread-{}", chat.id)));
    }
    row_el.on_press(move |s: &mut Pim| s.open_chat(&id))
}
