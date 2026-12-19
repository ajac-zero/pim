//! Window-wide keyboard shortcuts: Cmd (Ctrl elsewhere) with N new chat, K search, `,` settings, B the sidebar.

use rune::{KeyEvent, Tx};

use crate::state::{Nav, Phase, Pim};

pub fn on_key(s: &mut Pim, key: &KeyEvent, tx: &mut Tx) -> bool {
    if s.phase != Phase::Ready || !key.mods.cmd || key.mods.shift || key.mods.alt {
        return false;
    }
    let handled = if key.is_command('n') {
        s.new_chat(None);
        true
    } else if key.is_command('k') {
        if !s.sidebar_open {
            s.toggle_sidebar();
        }
        s.search.focused = true;
        tx.focus("search", true);
        true
    } else if key.is_command(',') {
        s.open_nav(Nav::Settings);
        true
    } else if key.is_command('b') {
        s.toggle_sidebar();
        true
    } else {
        false
    };
    if handled {
        tx.instant();
    }
    handled
}
