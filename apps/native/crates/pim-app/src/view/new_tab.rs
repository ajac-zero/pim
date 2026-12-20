//! Safari Start Page inspired New Tab screen:
//! - Custom background (curated daylight/dusk gradients + optional user-picked local wallpaper image)
//! - Centered `"Hello, <name>"` greeting (fallback `"Hello"`)
//! - Centered horizontal row of colorful circular agent medallions + `+` medallion to create/manage agents
//! - Quiet recent chats strip below for one-click return
//! - Corner circles ONLY on the New Tab page: bottom-left User Avatar (`A`) utility menu + bottom-right pencil Customize button.

use rune::{BackdropBlur, Color, El, SurfaceFit, col, el, row, spacer, text};

use crate::images::{Slot, wallpaper_key};
use crate::state::{Pim, Popover};
use crate::tabs::PageKind;
use crate::theme::{Tokens, Wallpaper};
use crate::widgets::*;

pub fn greeting_text(s: &Pim) -> String {
    let raw = s.account.as_ref().and_then(|a| a.username.as_deref()).map(str::trim).filter(|u| !u.is_empty());
    match raw {
        Some(name) => {
            let mut chars = name.chars();
            let titled = match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => name.to_string(),
            };
            format!("Hello, {titled}")
        }
        None => "Hello".into(),
    }
}

pub fn new_tab(s: &Pim, t: &Tokens) -> El {
    let wp = &s.prefs.wallpaper;
    let dark_backdrop = wp.is_dark_backdrop(t.dark);
    let (top_c, mid_c, bot_c) = wp.gradient_stops(t.dark);

    let title_color = if dark_backdrop { rune::hex("#f5f5f7").unwrap() } else { rune::hex("#1d1d1f").unwrap() };
    let sub_color = if dark_backdrop { rune::hex("#c7ccdb").unwrap() } else { rune::hex("#6e6e73").unwrap() };

    // Full-bleed wallpaper base layer.
    let mut root =
        col().key("new-tab").w_full().grow(1.0).min_h(0.0).fill(mid_c).linear_gradient(std::f32::consts::PI, [(0.0, top_c), (0.52, mid_c), (1.0, bot_c)]);

    if let Wallpaper::CustomImage(path) = wp
        && let Some(Slot::Ready { pixels, .. }) = s.images.get(&wallpaper_key(path))
    {
        root = root
            .child(el().key("new-tab-wallpaper-image").absolute(0.0, 0.0).w_full().h_full().pixels_fit(pixels, SurfaceFit::Fill))
            .child(el().absolute(0.0, 0.0).w_full().h_full().fill(if dark_backdrop { Color::BLACK.alpha(0.32) } else { Color::WHITE.alpha(0.36) }));
    }

    // Centered greeting + horizontal row of colorful circular agent medallions.
    let mut medallions = row().key("new-tab-agents").gap(22.0).center_y();
    for agent in s.agents.iter().take(7) {
        let id = agent.id.clone();
        let color = t.agent_for(&agent.name, agent.color.as_deref());
        medallions = medallions.child(
            col()
                .key(format!("medallion-{}", agent.id))
                .w(82.0)
                .items_center()
                .gap(10.0)
                .role("button")
                .label(format!("Chat with {}", agent.name))
                .help(if agent.role.is_empty() { format!("Start a chat with {}", agent.name) } else { format!("{} · {}", agent.name, agent.role) })
                .focusable(true)
                .child(
                    agent_avatar(s, Some(agent), &agent.name, 64.0, t)
                        .shadow(8.0, 20.0, color.alpha(if dark_backdrop { 0.34 } else { 0.24 }))
                        .hover_brightness(1.06),
                )
                .child(text(agent.name.clone()).font(t.meta_font(500.0)).color(title_color).truncate().max_w(82.0))
                .on_press(move |s: &mut Pim| s.new_chat(Some(id.clone()))),
        );
    }

    // `+` circular medallion to create / manage agents.
    let plus_fill = if dark_backdrop { Color::WHITE.alpha(0.12) } else { Color::BLACK.alpha(0.06) };
    let plus_hover = if dark_backdrop { Color::WHITE.alpha(0.18) } else { Color::BLACK.alpha(0.11) };
    medallions = medallions.child(
        col()
            .key("medallion-add-agent")
            .w(82.0)
            .items_center()
            .gap(10.0)
            .role("button")
            .label("Create or manage agents")
            .help("Create or manage agents")
            .focusable(true)
            .child(
                row()
                    .size(64.0, 64.0)
                    .radius(32.0)
                    .center()
                    .fill(plus_fill)
                    .hover_fill(plus_hover)
                    .border(1.0, if dark_backdrop { Color::WHITE.alpha(0.16) } else { Color::BLACK.alpha(0.08) })
                    .child(icon_el(LucideIcon::Plus, 22.0, sub_color)),
            )
            .child(text("Agents".to_string()).font(t.meta_font(500.0)).color(sub_color))
            .on_press(|s: &mut Pim| s.open_page(PageKind::Agents)),
    );

    // Optional quiet recent-chats strip below the medallions so returning to an existing chat is one click away.
    let recent: Vec<_> = s.sidebar.active().take(4).collect();
    let mut recents_block = col().items_center().gap(10.0);
    if !recent.is_empty() {
        let mut chips = row().gap(10.0).center_y();
        let chip_fill = if dark_backdrop { Color::WHITE.alpha(0.09) } else { Color::WHITE.alpha(0.76) };
        let chip_hover = if dark_backdrop { Color::WHITE.alpha(0.15) } else { Color::WHITE.alpha(0.95) };
        let chip_border = if dark_backdrop { Color::WHITE.alpha(0.12) } else { Color::BLACK.alpha(0.07) };
        for chat in recent {
            let cid = chat.id.clone();
            let agent = s.agent_of(&chat.id);
            let agent_name = chat.agent.as_ref().map(|a| a.name.as_str()).unwrap_or("Pim");
            chips = chips.child(
                row()
                    .key(format!("recent-chat-{}", chat.id))
                    .h(34.0)
                    .max_w(210.0)
                    .px(10.0)
                    .gap(8.0)
                    .radius(17.0)
                    .center_y()
                    .fill(chip_fill)
                    .hover_fill(chip_hover)
                    .border(1.0, chip_border)
                    .role("button")
                    .label(chat.display_title().to_string())
                    .focusable(true)
                    .child(agent_avatar(s, agent, agent_name, 18.0, t))
                    .child(text(chat.display_title().to_string()).font(t.meta_font(400.0)).color(title_color).truncate().shrink())
                    .on_press(move |s: &mut Pim| s.open_chat(&cid)),
            );
        }
        recents_block = recents_block.child(text("Recent conversations".to_string()).font(font(12.0, 500.0)).color(sub_color)).child(chips);
    }

    let center_content = col()
        .w_full()
        .grow(1.0)
        .center()
        .gap(32.0)
        .px(32.0)
        .pb(36.0)
        .child(text(greeting_text(s)).key("new-tab-greeting").font(t.text_style(38.0, 600.0).tracking(-0.6)).color(title_color))
        .child(medallions)
        .child(recents_block);

    // Bottom corner circles ONLY on the New Tab page.
    let pending_total = s.pending_approvals().count() + s.unread_notifications();
    let initial = account_initial(s);
    let circle_fill = if dark_backdrop { Color::WHITE.alpha(0.14) } else { Color::WHITE.alpha(0.84) };
    let circle_hover = if dark_backdrop { Color::WHITE.alpha(0.22) } else { Color::WHITE };
    let circle_border = if dark_backdrop { Color::WHITE.alpha(0.16) } else { Color::BLACK.alpha(0.08) };

    let mut avatar_btn = row()
        .key("new-tab-user-avatar")
        .size(40.0, 40.0)
        .radius(20.0)
        .center()
        .backdrop_blur(BackdropBlur::new(16.0).saturate(1.4))
        .fill(circle_fill)
        .hover_fill(circle_hover)
        .border(1.0, circle_border)
        .shadow(4.0, 14.0, t.shadow_color)
        .role("button")
        .label("Open navigation menu")
        .help("Menu & Pages")
        .focusable(true)
        .child(text(initial).font(font(15.0, 600.0)).color(title_color))
        .on_press(|s: &mut Pim| s.toggle_popover(Popover::UserMenu));

    if pending_total > 0 {
        avatar_btn = avatar_btn.child(el().absolute(28.0, 2.0).size(9.0, 9.0).radius(4.5).fill(t.primary));
    }

    let customize_btn = row()
        .key("new-tab-customize")
        .size(40.0, 40.0)
        .radius(20.0)
        .center()
        .backdrop_blur(BackdropBlur::new(16.0).saturate(1.4))
        .fill(circle_fill)
        .hover_fill(circle_hover)
        .border(1.0, circle_border)
        .shadow(4.0, 14.0, t.shadow_color)
        .role("button")
        .label("Customize appearance")
        .help("Customize")
        .focusable(true)
        .child(icon_el(LucideIcon::Pencil, 16.0, title_color))
        .on_press(|s: &mut Pim| s.toggle_popover(Popover::Customize));

    let corner_bar = row().w_full().px(22.0).pb(20.0).center_y().child(avatar_btn).child(spacer()).child(customize_btn);

    root.child(center_content).child(corner_bar)
}
