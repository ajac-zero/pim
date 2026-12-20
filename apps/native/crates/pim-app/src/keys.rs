//! Window-wide keyboard shortcuts for Native Pim v2:
//! - `Cmd/Ctrl+T` new tab, `Cmd/Ctrl+W` close tab, `Cmd/Ctrl+1..9` switch tab
//! - `Cmd/Ctrl+Shift+]` / `[` cycle next / previous tab
//! - `Cmd/Ctrl+K` / `Cmd/Ctrl+F` command palette
//! - `Cmd/Ctrl+N` new chat, `Cmd/Ctrl+,` settings
//! - `R` or `Cmd/Ctrl+Return` enter Reply Mode on the active chat tab
//! - `Left` / `Right` switch active sibling fork when reading a branched chat
//! - `Escape` dismiss palette, popover, Reply Mode, or full-bleed Canvas.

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
                tx.focus("composer", true);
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
                if s.palette.is_some() {
                    s.close_palette();
                    true
                } else if s.popover.is_some() {
                    s.close_popover();
                    true
                } else if s.reply_mode.is_some() {
                    s.exit_reply_mode();
                    true
                } else if s.canvas_open() {
                    s.close_canvas();
                    true
                } else {
                    false
                }
            }
            Key::Text(ch) if ch.eq_ignore_ascii_case("r") => {
                if matches!(s.tabs.active_tab().kind, TabKind::Chat { .. })
                    && s.palette.is_none()
                    && s.popover.is_none()
                    && s.reply_mode.is_none()
                    && !s.canvas_open()
                {
                    s.enter_reply_mode(None, None);
                    tx.focus("composer", true);
                    true
                } else {
                    false
                }
            }
            Key::Left | Key::Right
                if matches!(s.tabs.active_tab().kind, TabKind::Chat { .. })
                    && s.palette.is_none()
                    && s.popover.is_none()
                    && s.reply_mode.is_none()
                    && !s.canvas_open() =>
            {
                let delta = if matches!(key.key, Key::Right) { 1 } else { -1 };
                s.active_tree_mut().and_then(|tr| tr.switch_active_fork(delta)).is_some()
            }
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
