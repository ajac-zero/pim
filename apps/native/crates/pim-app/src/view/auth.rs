//! The first screen, and the one shown again when the token is refused: Pim's mark, a title, one muted sentence, the
//! fields and one primary button.

use rune::{El, col, row, text, text_input};

use crate::state::Pim;
use crate::theme::Tokens;
use crate::widgets::*;

pub fn auth(s: &Pim, t: &Tokens) -> El {
    let busy = s.auth.busy;
    let server = text_input(&s.auth.server, font(BODY, 400.0))
        .key("auth-server")
        .label("Server address")
        .placeholder("https://pim.example.com", t.muted_foreground)
        .color(t.foreground)
        .w_full()
        .on_edit(|s: &mut Pim| &mut s.auth.server)
        .on_submit(|s: &mut Pim, _| s.submit_auth());
    let token = text_input(&s.auth.token, font(BODY, 400.0))
        .key("auth-token")
        .label("API token")
        .placeholder("pim_…", t.muted_foreground)
        .color(t.foreground)
        .w_full()
        .on_edit(|s: &mut Pim| &mut s.auth.token)
        .on_submit(|s: &mut Pim, _| s.submit_auth());
    let mut form = col()
        .w(380.0)
        .gap(18.0)
        .child(row().gap(10.0).center_y().child(
            row().size(36.0, 36.0).radius(11.0).center().fill(t.primary).child(text("P".to_string()).font(font(20.0, 600.0)).color(t.primary_foreground)),
        ))
        .child(text("Connect to Pim".to_string()).font(font(TITLE, 600.0)).color(t.foreground))
        .child(text("Enter your Pim's address and an API token to use it from this Mac.".to_string()).font(font(BODY, 400.0)).color(t.muted_foreground).wrap())
        .child(field("Server", server, t))
        .child(field("API token", token, t));
    if let Some(error) = &s.auth.error {
        form = form.child(text(error.clone()).key("auth-error").font(font(META, 400.0)).color(t.destructive).wrap());
    }
    form = form.child(primary("auth-connect", if busy { "Connecting…" } else { "Connect" }, t, !busy, |s| s.submit_auth()).w_full()).child(
        meta(
            "Make a token in Pim under Settings → Account → API tokens, name it, and copy it: it is shown once. The token stays in this Mac's keychain.",
            t.muted_foreground,
        )
        .wrap(),
    );
    col().w_full().h_full().fill(t.background).center().child(form)
}
