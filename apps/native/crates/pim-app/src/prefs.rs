//! Persisted app preferences (`prefs.json` in `pim_client::config::config_dir`): last server, Global Customize
//! settings (Liquid Glass Daylight default / Dark Obsidian, accent color, font family & size, New Tab wallpaper), Per-Agent
//! Customize overrides, Outpost keep-alive, and desktop notifications.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use crate::theme::{AccentColor, Appearance, FontChoice, FontSizeChoice, ResolvedTheme, Wallpaper};

/// Optional per-agent overrides that layer over Global Customize settings.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AgentThemeOverride {
    pub appearance: Option<Appearance>,
    pub accent: Option<AccentColor>,
    pub font: Option<FontChoice>,
    pub font_size: Option<FontSizeChoice>,
}

impl AgentThemeOverride {
    pub fn is_empty(&self) -> bool {
        self.appearance.is_none() && self.accent.is_none() && self.font.is_none() && self.font_size.is_none()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Prefs {
    /// The server last signed in to, as typed.
    pub server: Option<String>,
    /// Global appearance: Liquid Glass Daylight (`Light`) by default.
    pub appearance: Appearance,
    /// Global accent color.
    pub accent: AccentColor,
    /// Global font family.
    pub font: FontChoice,
    /// Global font size scale.
    pub font_size: FontSizeChoice,
    /// New Tab Page custom background (built-in gradient or local wallpaper image path).
    pub wallpaper: Wallpaper,
    /// Per-agent visual overrides keyed by agent ID.
    pub per_agent: BTreeMap<String, AgentThemeOverride>,
    /// Closing the window leaves a connected Outpost running (macOS); off, closing the window quits.
    pub keep_outpost_running: bool,
    /// Desktop notifications for a new reply or approval while the app is not the front window.
    pub notifications: bool,
    /// Chat session IDs pinned to the top of the sidebar, in display order.
    pub pinned_chats: Vec<String>,
}

impl Default for Prefs {
    fn default() -> Self {
        Prefs {
            server: None,
            appearance: Appearance::Light,
            accent: AccentColor::Cobalt,
            font: FontChoice::System,
            font_size: FontSizeChoice::Standard,
            wallpaper: Wallpaper::DaylightMist,
            per_agent: BTreeMap::new(),
            keep_outpost_running: true,
            notifications: true,
            pinned_chats: Vec::new(),
        }
    }
}

impl Prefs {
    pub fn path(dir: &Path) -> PathBuf {
        dir.join("prefs.json")
    }

    /// Merges Global Customize settings with any Per-Agent overrides for `agent_id`.
    pub fn resolve_theme(&self, agent_id: Option<&str>) -> ResolvedTheme {
        let ov = agent_id.and_then(|id| self.per_agent.get(id));
        ResolvedTheme {
            appearance: ov.and_then(|o| o.appearance).unwrap_or(self.appearance),
            accent: ov.and_then(|o| o.accent).unwrap_or(self.accent),
            font: ov.and_then(|o| o.font).unwrap_or(self.font),
            font_size: ov.and_then(|o| o.font_size).unwrap_or(self.font_size),
            wallpaper: self.wallpaper.clone(),
        }
    }

    /// Removes empty agent override entries so `prefs.json` stays tidy.
    pub fn prune_agent_overrides(&mut self) {
        self.per_agent.retain(|_, ov| !ov.is_empty());
    }

    /// A missing or unreadable file is the defaults: preferences never keep the app from opening.
    pub fn load(dir: &Path) -> Prefs {
        let Some(value) = std::fs::read(Self::path(dir)).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else {
            return Prefs::default();
        };
        let defaults = Prefs::default();
        let appearance = value.get("appearance").and_then(Value::as_str).and_then(Appearance::from_id).unwrap_or(defaults.appearance);
        let accent = value.get("accent").and_then(Value::as_str).and_then(AccentColor::from_id).unwrap_or(defaults.accent);
        let font = value.get("font").and_then(Value::as_str).and_then(FontChoice::from_id).unwrap_or(defaults.font);
        let font_size = value.get("font_size").and_then(Value::as_str).and_then(FontSizeChoice::from_id).unwrap_or(defaults.font_size);
        let wallpaper = parse_wallpaper(&value).unwrap_or(defaults.wallpaper);

        let mut per_agent = BTreeMap::new();
        if let Some(map) = value.get("per_agent").and_then(Value::as_object) {
            for (agent_id, entry) in map {
                let ov = AgentThemeOverride {
                    appearance: entry.get("appearance").and_then(Value::as_str).and_then(Appearance::from_id),
                    accent: entry.get("accent").and_then(Value::as_str).and_then(AccentColor::from_id),
                    font: entry.get("font").and_then(Value::as_str).and_then(FontChoice::from_id),
                    font_size: entry.get("font_size").and_then(Value::as_str).and_then(FontSizeChoice::from_id),
                };
                if !ov.is_empty() {
                    per_agent.insert(agent_id.clone(), ov);
                }
            }
        }

        Prefs {
            server: value.get("server").and_then(Value::as_str).map(str::to_string),
            appearance,
            accent,
            font,
            font_size,
            wallpaper,
            per_agent,
            keep_outpost_running: value.get("keep_outpost_running").and_then(Value::as_bool).unwrap_or(defaults.keep_outpost_running),
            notifications: value.get("notifications").and_then(Value::as_bool).unwrap_or(defaults.notifications),
            pinned_chats: parse_pinned_chats(&value),
        }
    }

    pub fn save(&self, dir: &Path) {
        let mut per_agent_obj = Map::new();
        for (id, ov) in &self.per_agent {
            if ov.is_empty() {
                continue;
            }
            let mut item = Map::new();
            if let Some(a) = ov.appearance {
                item.insert("appearance".into(), json!(a.id()));
            }
            if let Some(c) = ov.accent {
                item.insert("accent".into(), json!(c.id()));
            }
            if let Some(f) = ov.font {
                item.insert("font".into(), json!(f.id()));
            }
            if let Some(s) = ov.font_size {
                item.insert("font_size".into(), json!(s.id()));
            }
            per_agent_obj.insert(id.clone(), Value::Object(item));
        }

        let (wallpaper_val, custom_path) = match &self.wallpaper {
            Wallpaper::CustomImage(path) => (json!("custom"), json!(path)),
            other => (json!(other.preset_id().unwrap_or("daylight-mist")), Value::Null),
        };

        let value = json!({
            "server": self.server,
            "appearance": self.appearance.id(),
            "accent": self.accent.id(),
            "font": self.font.id(),
            "font_size": self.font_size.id(),
            "wallpaper": wallpaper_val,
            "wallpaper_path": custom_path,
            "per_agent": Value::Object(per_agent_obj),
            "keep_outpost_running": self.keep_outpost_running,
            "notifications": self.notifications,
            "pinned_chats": self.pinned_chats,
        });
        if std::fs::create_dir_all(dir).is_ok() {
            let _ = std::fs::write(Self::path(dir), serde_json::to_vec_pretty(&value).unwrap_or_default());
        }
    }
}

fn parse_pinned_chats(value: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(arr) = value.get("pinned_chats").and_then(Value::as_array) {
        for item in arr {
            if let Some(id) = item.as_str().map(str::trim).filter(|s| !s.is_empty())
                && !out.iter().any(|existing: &String| existing == id)
            {
                out.push(id.to_string());
            }
        }
    }
    out
}

fn parse_wallpaper(value: &Value) -> Option<Wallpaper> {
    let kind = value.get("wallpaper").and_then(Value::as_str)?;
    if kind == "custom" {
        let path = value.get("wallpaper_path").and_then(Value::as_str)?.trim();
        return (!path.is_empty()).then(|| Wallpaper::CustomImage(path.to_string()));
    }
    Wallpaper::preset(kind)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preferences_round_trip_global_and_per_agent_customize_and_ignore_bad_values() {
        let dir = tempfile::tempdir().unwrap();
        let defaults = Prefs::load(dir.path());
        assert_eq!(defaults, Prefs::default());
        assert_eq!(defaults.appearance, Appearance::Light, "Liquid Glass Daylight is default");

        let mut per_agent = BTreeMap::new();
        per_agent.insert(
            "ag1".into(),
            AgentThemeOverride {
                appearance: Some(Appearance::Dark),
                accent: Some(AccentColor::Emerald),
                font: Some(FontChoice::Serif),
                font_size: Some(FontSizeChoice::Large),
            },
        );
        let prefs = Prefs {
            server: Some("https://pim.example.com".into()),
            appearance: Appearance::Light,
            accent: AccentColor::Plum,
            font: FontChoice::Rounded,
            font_size: FontSizeChoice::Compact,
            wallpaper: Wallpaper::CustomImage("/Users/ada/Pictures/sequoia.png".into()),
            per_agent,
            keep_outpost_running: false,
            notifications: false,
            pinned_chats: vec!["c1".into(), "c2".into()],
        };
        prefs.save(dir.path());
        let loaded = Prefs::load(dir.path());
        assert_eq!(loaded, prefs);

        // Global resolution vs per-agent override resolution.
        let global = loaded.resolve_theme(None);
        assert_eq!(global.appearance, Appearance::Light);
        assert_eq!(global.accent, AccentColor::Plum);
        assert_eq!(global.font, FontChoice::Rounded);
        assert_eq!(global.font_size, FontSizeChoice::Compact);

        let ag1 = loaded.resolve_theme(Some("ag1"));
        assert_eq!(ag1.appearance, Appearance::Dark);
        assert_eq!(ag1.accent, AccentColor::Emerald);
        assert_eq!(ag1.font, FontChoice::Serif);
        assert_eq!(ag1.font_size, FontSizeChoice::Large);
        assert_eq!(ag1.wallpaper, Wallpaper::CustomImage("/Users/ada/Pictures/sequoia.png".into()));

        let ag2 = loaded.resolve_theme(Some("ag2"));
        assert_eq!(ag2, global, "unknown agent inherits global settings");

        // Corrupt JSON or wrong field types fall back gracefully.
        std::fs::write(Prefs::path(dir.path()), "{ nope").unwrap();
        assert_eq!(Prefs::load(dir.path()), Prefs::default());
        std::fs::write(Prefs::path(dir.path()), r#"{"appearance":"sepia","accent":"neon","wallpaper":"custom","wallpaper_path":""}"#).unwrap();
        assert_eq!(Prefs::load(dir.path()), Prefs::default());
    }
}
