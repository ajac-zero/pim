//! What the person chose for this Outpost, kept between launches: whether it is paused (a paused Outpost must still be
//! paused after a restart, and must not connect by itself), which folder agents see, and which capabilities are on.

use std::collections::BTreeSet;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::control::Capability;

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub paused: bool,
    /// The folder agents' files live in (`/workspace`); `~/pim` when unset.
    pub root: Option<String>,
    /// Capabilities the person turned off, by wire name.
    pub disabled: BTreeSet<String>,
}

impl Settings {
    pub fn load(path: &std::path::Path) -> Settings {
        std::fs::read(path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
    }

    pub fn save(&self, path: &std::path::Path) -> std::io::Result<()> {
        let bytes = serde_json::to_vec_pretty(self)?;
        pim_client::store::write_private(path, &bytes).map_err(|e| std::io::Error::other(e.message()))
    }

    pub fn root(&self) -> PathBuf {
        self.root.as_deref().filter(|r| !r.trim().is_empty()).map(PathBuf::from).unwrap_or_else(crate::paths::default_root)
    }

    pub fn enabled(&self) -> BTreeSet<Capability> {
        Capability::ALL.into_iter().filter(|c| !self.disabled.contains(c.wire())).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_round_trip_and_a_missing_or_broken_file_means_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        assert_eq!(Settings::load(&path), Settings::default());
        let settings = Settings { paused: true, root: Some("/tmp/x".into()), disabled: ["browser".to_string()].into() };
        settings.save(&path).unwrap();
        assert_eq!(Settings::load(&path), settings);
        assert!(!settings.enabled().contains(&Capability::Browser) && settings.enabled().contains(&Capability::Files));
        std::fs::write(&path, "{").unwrap();
        assert_eq!(Settings::load(&path), Settings::default());
        assert!(Settings::default().root().ends_with("pim"));
    }
}
