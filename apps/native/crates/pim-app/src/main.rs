//! Pim's native desktop app (v2). `pim` opens the window; `pim --chat <id>` or `pim --tab <spec>` opens a detached
//! window directly to that tab; `pim --snap out.png --scene chat` renders a scene headless.

mod app;
mod background;
mod hub;
mod icons;
mod images;
mod keys;
mod mascot;
mod math;
mod menubar;
mod notify;
mod webview;
mod outpost;
mod palette;
mod pim_openui;
mod pip;
mod prefs;
mod scenes;
mod snap;
mod state;
mod tabs;
mod theme;
mod tree;
mod ui_host;
mod vault;
mod view;
mod widgets;

#[cfg(test)]
mod tests;

use std::sync::Arc;

use pim_client::credentials::{CredentialStore, default_store};
use rune::{App, ColorScheme};

use state::Pim;
use tabs::TabKind;

fn main() {
    let dir = pim_client::config::config_dir();
    let raw_args: Vec<String> = std::env::args().collect();
    if let Some(out_path) = snap::cli_snap_live_path(&raw_args) {
        match snap::snap_live(&dir, &out_path) {
            Ok(saved) => {
                println!("{saved}");
                return;
            }
            Err(err) => {
                eprintln!("{err}");
                std::process::exit(1);
            }
        }
    }
    let launch_tab = TabKind::from_cli_args(&raw_args).or_else(|| TabKind::from_cli_args(rune::extra_args()));
    // Headless runs never touch the keychain or a real token.
    let start_hidden = raw_args.iter().any(|a| a == "--background");
    let headless =
        rune::extra_args().iter().any(|a| a == "--headless") || raw_args.iter().any(|a| a == "--snap" || a == "--tree" || a == "--script" || a == "--video");
    let store: Arc<dyn CredentialStore> = if headless { Arc::new(pim_client::credentials::MemoryStore::new()) } else { Arc::from(default_store()) };
    let initial_prefs = prefs::Prefs::load(&dir);
    let scheme = if initial_prefs.appearance.dark() { ColorScheme::Dark } else { ColorScheme::Light };
    rune::set_app_id("dev.pim.native");
    let mut app = App::new_with(app::spec(), || unreachable!("replaced below"))
        .color_scheme(scheme)
        .transparent(true)
        // Paints the coding mascots in their slots, in the window and in headless snapshots alike.
        .compositor(mascot::Mascots::default())
        // Where a Mac's Outpost lives: closing the window hides it, and `window_closed` quits unless it keeps this computer connected.
        .on_close(|s, tx| s.window_closed(tx))
        .on_focus(|s, focused, _| s.focused = focused)
        // Quitting says goodbye to Pim first, so agents are not left calling a computer that is gone.
        .on_quit(|s, _| s.shutdown_outpost());
    if cfg!(target_os = "macos") {
        app = app.keep_running().titlebar(rune::Titlebar::new(view::sidebar::TOP_BAR_HEIGHT).traffic_lights(16.0, 15.0));
    }
    // The LaunchAgent passes `--inspect-socket` itself (see `background.rs`); otherwise serve it unless another Pim already does.
    let socket_from_args = raw_args.iter().any(|a| a == "--inspect-socket" || a.starts_with("--inspect-socket="));
    if cfg!(unix) && !headless && !socket_from_args && launch_tab.is_none() && !snap::is_live(&dir) {
        let _ = std::fs::create_dir_all(&dir);
        app = app.inspect_socket(snap::socket_path(&dir).to_string_lossy().into_owned());
    }
    let handle = app.handle();
    app.init(move || {
        let mut pim = Pim::new(dir, store);
        pim.handle = Some(handle);
        pim.launch_tab = launch_tab;
        if !headless {
            let notify_handle = pim.handle.clone();
            pim.notifier = notify::system_notifier(Arc::new(move |chat_id| {
                if let Some(h) = &notify_handle {
                    h.update(move |s, _| {
                        if !chat_id.is_empty() {
                            s.open_chat(&chat_id);
                        }
                    });
                }
            }));
            pim.launch_at_login = background::is_installed();
            // A detached window is another process: only the main one puts an icon in the menu bar.
            if let Some(handle) = pim.handle.clone().filter(|_| pim.launch_tab.is_none()) {
                menubar::install(&mut pim, handle);
            }
        }
        // A headless run never starts an Outpost: it must not connect, touch the Keychain or run anything.
        pim.outpost.enabled = !headless;
        pim.start();
        pim
    })
    .on_ready(move |_| {
        if start_hidden {
            notify::hide_app();
        }
    })
    .run();
}
