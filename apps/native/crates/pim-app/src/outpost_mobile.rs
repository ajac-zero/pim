//! On a phone there is no Outpost: agents work on computers. These are the few things the rest of the app asks of
//! `outpost.rs`, answered without the engine.

use crate::state::Pim;

// The views match on every tone; a phone only ever reports the quiet one.
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Good,
    Warn,
    Bad,
    Quiet,
}

pub struct OutpostPanel {
    pub enabled: bool,
}

impl OutpostPanel {
    pub fn new() -> OutpostPanel {
        OutpostPanel { enabled: false }
    }

    pub fn badge(&self) -> (String, Tone) {
        ("Not paired".into(), Tone::Quiet)
    }
}

impl Pim {
    pub fn init_outpost(&mut self) {}

    pub fn this_outpost_id(&self) -> Option<&str> {
        None
    }

    pub fn keeps_running(&self, _macos: bool) -> bool {
        false
    }

    pub fn shutdown_outpost(&mut self) {}
}
