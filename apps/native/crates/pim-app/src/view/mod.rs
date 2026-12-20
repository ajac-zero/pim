//! The window, drawn from [`Pim`] and nothing else.

mod auth;
mod canvas;
mod chat;
mod coding;
mod composer;
mod lists;
pub mod outpost;
mod pages;
mod palette;
pub mod sidebar;

use rune::{Cx, El, col, row, text};

use crate::state::{Nav, Phase, Pim};
use crate::theme::Tokens;
use crate::widgets::*;

pub fn view(s: &Pim, cx: &mut Cx<Pim>) -> El {
    let t = s.tokens();
    let k = t.kit();
    let mut layer: Vec<El> = Vec::new();
    let body = match s.phase {
        Phase::Starting => col().w_full().h_full().fill(t.background).center().child(meta("Connecting to Pim…", t.muted_foreground)),
        Phase::SignedOut => auth::auth(s, &t),
        Phase::Ready => shell(s, &t, &k, cx, &mut layer),
    };
    let body = col().w_full().h_full().fill(t.background).child(body);
    let body = match &s.notice {
        Some(line) => body.child(notice(line, &t)),
        None => body,
    };
    let body = match palette::palette(s, &t).filter(|_| s.phase == Phase::Ready) {
        Some(overlay) => body.child(overlay),
        None => body,
    };
    rune_kit::root(body, layer)
}

/// A line over the bottom of the window, which goes by itself.
fn notice(line: &str, t: &Tokens) -> El {
    col().absolute(0.0, 0.0).w_full().h_full().justify_end().items_center().pb(24.0).child(
        row().px(16.0).py(10.0).radius(18.0).fill(t.popover).border(1.0, t.border).child(text(line.to_string()).font(font(META, 400.0)).color(t.foreground)),
    )
}

fn shell(s: &Pim, t: &Tokens, k: &rune_kit::Kit, cx: &mut Cx<Pim>, layer: &mut Vec<El>) -> El {
    let main = match s.nav {
        Nav::Chats => chat::chat_pane(s, t, k, layer),
        Nav::Agents => lists::agents(s, t, k, layer),
        Nav::Triggers => lists::triggers(s, t),
        Nav::Memory => lists::memory(s, t),
        Nav::Notifications => lists::notifications(s, t),
        Nav::Outpost => pages::outposts(s, t),
        Nav::Coding => coding::coding(s, t, k, layer),
        Nav::Files => pages::files(s, t),
        Nav::Settings => pages::settings(s, t),
    };
    let mut shell = row().w_full().h_full().grow(1.0).min_h(0.0).fill(t.background);
    if s.sidebar_open {
        shell = shell.child(sidebar::sidebar(s, t)).child(rune::el().w(1.0).h_full().fill(t.sidebar_border));
    }
    shell = shell.child(col().grow(1.0).min_w(0.0).h_full().min_h(0.0).child(main));
    if s.canvas_open {
        shell = shell.child(hairline_v(t)).child(canvas::canvas(s, t, k, layer, cx));
    }
    shell
}
