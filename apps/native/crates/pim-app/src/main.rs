//! Pim's native desktop app. `pim` opens the window; `pim --snap out.png --scene chat` renders a scene headless.

mod app;
mod keys;
mod outpost;
mod prefs;
mod scenes;
mod state;
mod theme;
mod ui_host;
mod view;
mod widgets;

#[cfg(test)]
mod tests;

use std::sync::Arc;

use pim_client::credentials::{CredentialStore, default_store};
use rune::{App, ColorScheme};

use state::Pim;

fn main() {
    let dir = pim_client::config::config_dir();
    // Headless runs never touch the keychain or a real token.
    let headless =
        rune::extra_args().iter().any(|a| a == "--headless") || std::env::args().any(|a| a == "--snap" || a == "--tree" || a == "--script" || a == "--video");
    let store: Arc<dyn CredentialStore> = if headless { Arc::new(pim_client::credentials::MemoryStore::new()) } else { Arc::from(default_store()) };
    rune::set_app_id("dev.pim.native");
    let app = App::new_with(app::spec(), || unreachable!("replaced below")).color_scheme(ColorScheme::Dark);
    let handle = app.handle();
    app.init(move || {
        let mut pim = Pim::new(dir, store);
        pim.handle = Some(handle);
        // A headless run never starts an Outpost: it must not connect, touch the Keychain or run anything.
        pim.outpost.enabled = !headless;
        pim.start();
        pim
    })
    .on_ready(|_| {})
    .run();
}
