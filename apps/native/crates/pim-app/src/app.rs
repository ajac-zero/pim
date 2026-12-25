//! The app's window spec and its per-frame work, shared by the binary and the tests.

use rune::{AppSpec, Tx};

use crate::state::Pim;
use crate::{keys, mascot, scenes, view};

pub fn spec() -> AppSpec<Pim> {
    AppSpec::<Pim> {
        min_size: Some((720.0, 480.0)),
        scenes: scenes::SCENES,
        poll: Some(poll),
        on_key: Some(keys::on_key),
        ..AppSpec::without_init("Pim", (1180.0, 760.0), view::view)
    }
}

/// Every frame: what a card or Markdown link asked to open, what the live OpenUI view asked for, and the notice's time.
pub fn poll(s: &mut Pim, now: f64, tx: &mut Tx) -> bool {
    let dt = (now - s.clock).clamp(0.0, 0.25);
    s.clock = now;
    let mut changed = false;
    if let Some(url) = s.pending_open.take() {
        s.open_link(&url, tx);
        changed = true;
    }
    if let Some(text) = s.pending_copy.take() {
        tx.copy(text);
        s.say("Copied");
        changed = true;
    }
    changed |= s.tick_pages(now, tx);
    if let Some((due, wait)) = mascot::pace(s, now) {
        changed |= due;
        tx.wake_after(wait);
    }
    s.request_images();
    let before = s.notice.clone();
    changed |= s.act_on_ui(tx);
    changed |= before != s.notice;
    if s.notice.is_some() {
        s.notice_age += dt;
        if s.notice_age > 3.0 {
            s.notice = None;
            changed = true;
        } else {
            tx.wake_after(std::time::Duration::from_millis(250));
        }
    }
    changed
}
