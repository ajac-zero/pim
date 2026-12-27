//! The sign-in screen in Apple macOS Sequoia styling: calm ceramic-white / warm-dark canvas, elevated frosted form,
//! server + API token fields, and one Apple cobalt Connect button.

use rune::{El, col, el, row, text, text_input};

use crate::state::Pim;
use crate::theme::Tokens;
use crate::widgets::*;

pub fn auth(s: &Pim, t: &Tokens, width: f32, compact: bool) -> El {
    let busy = s.auth.busy;
    let server = text_input(&s.auth.server, t.body_font(400.0))
        .key("auth-server")
        .label("Server address")
        .placeholder("https://pim.example.com", t.muted_foreground)
        .color(t.foreground)
        .w_full()
        .on_edit(|s: &mut Pim| &mut s.auth.server)
        .on_submit(|s: &mut Pim, _| s.submit_auth());
    let token = text_input(&s.auth.token, t.body_font(400.0))
        .key("auth-token")
        .label("API token")
        .placeholder("pim_…", t.muted_foreground)
        .color(t.foreground)
        .w_full()
        .on_edit(|s: &mut Pim| &mut s.auth.token)
        .on_submit(|s: &mut Pim, _| s.submit_auth());
    let mut form = col()
        .w(400f32.min(width - 24.0))
        .padding(if compact { 20.0 } else { 28.0 })
        .gap(16.0)
        .radius(20.0)
        .continuous_corners()
        .fill(t.surface)
        .border(1.0, t.border)
        .shadow(12.0, 32.0, t.shadow_color)
        .child(row().gap(10.0).center_y().child(
            row().size(40.0, 40.0).radius(20.0).center().fill(t.primary).child(text("P".to_string()).font(font(20.0, 600.0)).color(t.primary_foreground)),
        ))
        .child(crate::icons::pim_logo_el(28.0))
        .child(text("Connect to Pim".to_string()).font(t.title_font(600.0)).color(t.foreground))
        .child(text("Enter your Pim address and API token to use it natively.".to_string()).font(t.meta_font(400.0)).color(t.muted_foreground).wrap())
        .child(field("Server", server, t))
        .child(field("API token", token, t));
    if let Some(error) = &s.auth.error {
        form = form.child(text(error.clone()).key("auth-error").font(t.meta_font(400.0)).color(t.destructive).wrap());
    }
    let kept = if s.mobile { "encrypted on this phone" } else { "saved locally in a private file" };
    form = form.child(primary("auth-connect", if busy { "Connecting…" } else { "Connect" }, t, !busy, |s| s.submit_auth()).w_full()).child(
        meta(
            &format!("Make a token in Pim under Settings → Account → API tokens, name it, and copy it: it is shown once. The token is {kept}."),
            t.muted_foreground,
        )
        .wrap(),
    );
    // With the keyboard up the form is taller than the room left, so it scrolls.
    if compact {
        return col()
            .key("auth-scroll")
            .w_full()
            .h_full()
            .min_h(0.0)
            .fill(t.background)
            .scroll(rune::ScrollSpec { stick_bottom: false })
            .child(col().w_full().py(16.0).items_center().child(form));
    }
    col()
        .w_full()
        .h_full()
        .fill(t.background)
        .center()
        .child(el().absolute(0.0, 0.0).w_full().h(crate::view::tab_bar::TAB_BAR_HEIGHT).window_drag())
        .child(form)
}
