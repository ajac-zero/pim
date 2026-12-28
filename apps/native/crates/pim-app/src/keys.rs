//! Window-wide keyboard shortcuts for Native Pim v2:
//! - `Cmd/Ctrl+T` new tab (Chrome-style New Tab screen), `Cmd/Ctrl+W` close tab, `Cmd/Ctrl+1..9` switch tab
//! - `Cmd/Ctrl+Shift+]` / `[` cycle next / previous tab
//! - `Cmd/Ctrl+K` / `Cmd/Ctrl+F` command palette
//! - `Cmd/Ctrl+N` new chat, `Cmd/Ctrl+,` settings
//! - `R` or `Cmd/Ctrl+Return` enter Reply Mode on the active chat tab
//! - `Left` / `Right` switch active sibling fork when reading a branched chat
//! - `Escape` (Android's Back) dismiss lightbox, palette, popover, the compact drawer, full-bleed
//!   Canvas, a phone's open agent form, or the MCP servers page's question or chosen server.

use rune::{Key, KeyEvent, Tx};

use crate::state::{Phase, Pim};
use crate::tabs::{PageKind, TabKind};

pub fn on_key(s: &mut Pim, key: &KeyEvent, tx: &mut Tx) -> bool {
    if s.phase != Phase::Ready {
        return false;
    }

    let handled = if key.mods.cmd && key.mods.shift && !key.mods.alt {
        match &key.key {
            Key::Command(']') | Key::Command('}') => {
                s.cycle_tabs(1);
                true
            }
            Key::Command('[') | Key::Command('{') => {
                s.cycle_tabs(-1);
                true
            }
            _ => false,
        }
    } else if key.mods.cmd && !key.mods.shift && !key.mods.alt {
        match &key.key {
            Key::Command('t') => {
                s.open_new_tab();
                true
            }
            Key::Command('w') => {
                s.close_active_tab();
                true
            }
            Key::Command('n') => {
                s.new_chat(None);
                tx.focus("composer-input", true);
                true
            }
            Key::Command('k') | Key::Command('f') => {
                if s.palette.is_some() {
                    s.close_palette();
                } else {
                    s.close_popover();
                    s.open_palette();
                    tx.focus("palette-input", true);
                }
                true
            }
            Key::Command(',') => {
                s.open_page(PageKind::Settings);
                true
            }
            Key::Command('\\') => {
                s.toggle_sidebar();
                true
            }
            Key::Command('v') => s.paste_image_if_available(),
            Key::Command(d @ '1'..='9') => {
                let digit = (*d as u8) - b'0';
                s.select_tab_shortcut(digit);
                true
            }
            Key::Enter if matches!(s.tabs.active_tab().kind, TabKind::Chat { .. } | TabKind::NewChat { .. }) && s.reply_mode.is_none() && !s.canvas_open() => {
                s.enter_reply_mode(None, None);
                tx.focus("composer", true);
                true
            }
            _ => false,
        }
    } else if !key.mods.cmd && !key.mods.alt && !key.mods.ctrl {
        match &key.key {
            Key::Escape => {
                if s.lightbox.is_some() {
                    s.close_lightbox();
                    true
                } else if s.palette.is_some() {
                    s.close_palette();
                    true
                } else if s.popover.is_some() {
                    s.close_popover();
                    true
                } else if s.mobile && s.menu.is_some() {
                    s.menu = None;
                    true
                } else if s.drawer_open {
                    s.drawer_open = false;
                    true
                } else if s.canvas_open() {
                    s.close_canvas();
                    true
                } else if s.mobile && s.active_page() == Some(PageKind::Agents) && s.agents_page.edit.is_some() {
                    s.close_agent_editor();
                    true
                } else {
                    s.mcp_back()
                }
            }
            Key::Text(ch) if s.lightbox.is_some() => match ch.as_str() {
                "+" | "=" => {
                    s.lightbox_zoom_in();
                    true
                }
                "-" | "_" => {
                    s.lightbox_zoom_out();
                    true
                }
                "0" => {
                    s.lightbox_reset_zoom();
                    true
                }
                _ => false,
            },
            _ => false,
        }
    } else {
        false
    };

    if handled {
        tx.instant();
    }
    handled
}
