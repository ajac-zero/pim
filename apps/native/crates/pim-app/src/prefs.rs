//! What the app remembers between launches besides the token: where Pim is and how the window is laid out. A small JSON
//! file in the config folder (`pim_client::config::config_dir`).

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::theme::Appearance;

#[derive(Debug, Clone, PartialEq)]
pub struct Prefs {
    /// The server last signed in to, as typed.
    pub server: Option<String>,
    pub appearance: Appearance,
    pub sidebar_open: bool,
    pub canvas_open: bool,
    /// Closing the window leaves a connected Outpost running (macOS); off, closing the window quits.
    pub keep_outpost_running: bool,
    /// Desktop notifications for a new reply or approval while the app is not the front window.
    pub notifications: bool,
}

impl Default for Prefs {
    fn default() -> Self {
        Prefs { server: None, appearance: Appearance::Dark, sidebar_open: true, canvas_open: false, keep_outpost_running: true, notifications: true }
    }
}

impl Prefs {
    pub fn path(dir: &Path) -> PathBuf {
        dir.join("prefs.json")
    }

    /// A missing or unreadable file is the defaults: preferences never keep the app from opening.
    pub fn load(dir: &Path) -> Prefs {
        let Some(value) = std::fs::read(Self::path(dir)).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { return Prefs::default() };
        let defaults = Prefs::default();
        Prefs {
            server: value.get("server").and_then(Value::as_str).map(str::to_string),
            appearance: match value.get("appearance").and_then(Value::as_str) {
                Some("light") => Appearance::Light,
                Some("dark") => Appearance::Dark,
                _ => defaults.appearance,
            },
            sidebar_open: value.get("sidebar_open").and_then(Value::as_bool).unwrap_or(defaults.sidebar_open),
            canvas_open: value.get("canvas_open").and_then(Value::as_bool).unwrap_or(defaults.canvas_open),
            keep_outpost_running: value.get("keep_outpost_running").and_then(Value::as_bool).unwrap_or(defaults.keep_outpost_running),
            notifications: value.get("notifications").and_then(Value::as_bool).unwrap_or(defaults.notifications),
        }
    }

    pub fn save(&self, dir: &Path) {
        let value = json!({
            "server": self.server,
            "appearance": if self.appearance.dark() { "dark" } else { "light" },
            "sidebar_open": self.sidebar_open,
            "canvas_open": self.canvas_open,
            "keep_outpost_running": self.keep_outpost_running,
            "notifications": self.notifications,
        });
        if std::fs::create_dir_all(dir).is_ok() {
            let _ = std::fs::write(Self::path(dir), serde_json::to_vec_pretty(&value).unwrap_or_default());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preferences_round_trip_and_a_bad_file_is_the_defaults() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(Prefs::load(dir.path()), Prefs::default());
        let prefs = Prefs {
            server: Some("https://pim.example.com".into()),
            appearance: Appearance::Light,
            sidebar_open: false,
            canvas_open: true,
            keep_outpost_running: false,
            notifications: false,
        };
        prefs.save(dir.path());
        assert_eq!(Prefs::load(dir.path()), prefs);
        std::fs::write(Prefs::path(dir.path()), "{ nope").unwrap();
        assert_eq!(Prefs::load(dir.path()), Prefs::default());
        std::fs::write(Prefs::path(dir.path()), r#"{"appearance":"sepia","sidebar_open":"yes"}"#).unwrap();
        assert_eq!(Prefs::load(dir.path()), Prefs::default(), "values of the wrong kind are ignored one by one");
    }
}
