//! Pim's look: the Tokyo Night theme, from `packages/shared/src/theme-data/tokyo-night.ts` ("Night" for dark mode and
//! "Day", with text darkened for contrast, for light), named as `web/DESIGN.md` names its tokens. The hex strings are
//! kept as written in the web app so a test can compare them with it.

use rune::Color;
use rune_kit::{Kit, PaletteSeed};

/// One mode's tokens as written in the theme file.
#[derive(Debug, Clone, Copy)]
pub struct Raw {
    pub background: &'static str,
    pub foreground: &'static str,
    pub popover: &'static str,
    pub primary: &'static str,
    pub primary_foreground: &'static str,
    pub secondary: &'static str,
    pub secondary_foreground: &'static str,
    pub muted: &'static str,
    pub muted_foreground: &'static str,
    pub destructive: &'static str,
    pub link: &'static str,
    pub success: &'static str,
    pub border: &'static str,
    pub input: &'static str,
    pub ring: &'static str,
    pub sidebar: &'static str,
    pub sidebar_accent: &'static str,
    pub sidebar_border: &'static str,
    /// gray, red, orange, amber, green, teal, blue, indigo, violet, pink.
    pub agents: [&'static str; 10],
}

pub const AGENT_COLORS: [&str; 10] = ["gray", "red", "orange", "amber", "green", "teal", "blue", "indigo", "violet", "pink"];

pub const NIGHT: Raw = Raw {
    background: "#1a1b26",
    foreground: "#c0caf5",
    popover: "#1f2335",
    primary: "#7aa2f7",
    primary_foreground: "#1a1b26",
    secondary: "#292e42",
    secondary_foreground: "#c0caf5",
    muted: "#292e42",
    muted_foreground: "#828bb8",
    destructive: "#f7768e",
    link: "#7dcfff",
    success: "#9ece6a",
    border: "#292e42",
    input: "#3b4261",
    ring: "#7aa2f7",
    sidebar: "#16161e",
    sidebar_accent: "#292e42",
    sidebar_border: "#1f2335",
    agents: ["#a9b1d6", "#f7768e", "#ff9e64", "#e0af68", "#9ece6a", "#73daca", "#7dcfff", "#9d7cd8", "#bb9af7", "#ff007c"],
};

pub const DAY: Raw = Raw {
    background: "#e6e7ed",
    foreground: "#343b58",
    popover: "#eeeff3",
    primary: "#2e6bd6",
    primary_foreground: "#ffffff",
    secondary: "#d5d6db",
    secondary_foreground: "#343b58",
    muted: "#d5d6db",
    muted_foreground: "#5c6385",
    destructive: "#d6264f",
    link: "#2a64c9",
    success: "#587539",
    border: "#c8cad4",
    input: "#c8cad4",
    ring: "#2e6bd6",
    sidebar: "#dcdde3",
    sidebar_accent: "#cdcfd8",
    sidebar_border: "#c8cad4",
    agents: ["#6172b0", "#f52a65", "#b15c00", "#8c6c3e", "#587539", "#118c74", "#007197", "#7847bd", "#9854f1", "#d20065"],
};

impl Raw {
    /// (the web theme's token name, this value) for each token kept here, for comparing with the web app's theme file.
    #[cfg(test)]
    pub fn pairs(&self) -> Vec<(String, &'static str)> {
        let mut pairs = vec![
            ("background".to_string(), self.background),
            ("foreground".into(), self.foreground),
            ("popover".into(), self.popover),
            ("primary".into(), self.primary),
            ("primary-foreground".into(), self.primary_foreground),
            ("secondary".into(), self.secondary),
            ("secondary-foreground".into(), self.secondary_foreground),
            ("muted".into(), self.muted),
            ("muted-foreground".into(), self.muted_foreground),
            ("destructive".into(), self.destructive),
            ("link".into(), self.link),
            ("success".into(), self.success),
            ("border".into(), self.border),
            ("input".into(), self.input),
            ("ring".into(), self.ring),
            ("sidebar".into(), self.sidebar),
            ("sidebar-accent".into(), self.sidebar_accent),
            ("sidebar-border".into(), self.sidebar_border),
        ];
        pairs.extend(AGENT_COLORS.iter().zip(self.agents).map(|(name, hex)| (format!("agent-{name}"), hex)));
        pairs
    }
}

fn color(hex: &str) -> Color {
    rune::hex(hex).unwrap_or_else(|| panic!("{hex} is a color"))
}

/// A mode's tokens as colors, under the names the design document uses.
#[derive(Debug, Clone, Copy)]
pub struct Tokens {
    pub dark: bool,
    pub background: Color,
    pub foreground: Color,
    pub popover: Color,
    pub primary: Color,
    pub primary_foreground: Color,
    pub secondary: Color,
    pub muted: Color,
    pub muted_foreground: Color,
    pub destructive: Color,
    pub link: Color,
    pub success: Color,
    pub border: Color,
    pub input: Color,
    pub ring: Color,
    pub sidebar: Color,
    pub sidebar_accent: Color,
    pub sidebar_border: Color,
    /// Quiet user message surfaces: the secondary colors unless a theme sets them.
    pub bubble: Color,
    pub bubble_foreground: Color,
    agents: [Color; 10],
}

impl Tokens {
    pub fn night() -> Tokens {
        Tokens::from_raw(&NIGHT, true)
    }

    pub fn day() -> Tokens {
        Tokens::from_raw(&DAY, false)
    }

    pub fn of(dark: bool) -> Tokens {
        if dark { Tokens::night() } else { Tokens::day() }
    }

    pub fn from_raw(raw: &Raw, dark: bool) -> Tokens {
        Tokens {
            dark,
            background: color(raw.background),
            foreground: color(raw.foreground),
            popover: color(raw.popover),
            primary: color(raw.primary),
            primary_foreground: color(raw.primary_foreground),
            secondary: color(raw.secondary),
            muted: color(raw.muted),
            muted_foreground: color(raw.muted_foreground),
            destructive: color(raw.destructive),
            link: color(raw.link),
            success: color(raw.success),
            border: color(raw.border),
            input: color(raw.input),
            ring: color(raw.ring),
            sidebar: color(raw.sidebar),
            sidebar_accent: color(raw.sidebar_accent),
            sidebar_border: color(raw.sidebar_border),
            bubble: color(raw.secondary),
            bubble_foreground: color(raw.secondary_foreground),
            agents: raw.agents.map(color),
        }
    }

    /// An agent's color by the name the API gives (`teal`); none, or one this theme does not know, is the quiet gray.
    pub fn agent(&self, name: Option<&str>) -> Color {
        let at = name.and_then(|n| AGENT_COLORS.iter().position(|c| *c == n)).unwrap_or(0);
        self.agents[at]
    }

    /// The kit the shared components (Markdown, OpenUI's widgets) draw with: this theme's colors under the kit's own derived tones.
    pub fn kit(&self) -> Kit {
        let mut kit = Kit::from_palette(PaletteSeed { bg: self.background, fg: self.foreground, accent: self.primary });
        let c = &mut kit.c;
        c.page = self.background;
        c.bg_base = self.background;
        c.bg_deep = self.sidebar;
        c.text_base = self.foreground;
        c.text_muted = self.muted_foreground;
        c.text_accent = self.link;
        c.border_base = self.border;
        c.border_focus = self.ring;
        c.bg_accent = self.primary;
        c.submit_fg = self.primary_foreground;
        c.danger.fg = self.destructive;
        c.success.fg = self.success;
        kit
    }
}

/// How the app is drawn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Appearance {
    Dark,
    Light,
}

impl Appearance {
    pub fn dark(self) -> bool {
        self == Appearance::Dark
    }
    pub fn label(self) -> &'static str {
        match self {
            Appearance::Dark => "Tokyo Night",
            Appearance::Light => "Tokyo Night Day",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `"key": "#hex"` pairs of one mode's block in the web app's theme file.
    fn web_tokens(source: &str, mode: &str) -> Vec<(String, String)> {
        let start = source.find(&format!("\t{mode}: {{")).unwrap_or_else(|| panic!("a {mode} block"));
        let block = &source[start..];
        let block = &block[..block.find("\n\t},").expect("the block ends")];
        block
            .lines()
            .filter_map(|line| {
                let (key, value) = line.trim().trim_end_matches(',').split_once(": ")?;
                let value = value.trim_matches('"');
                value.starts_with('#').then(|| (key.trim_matches('"').to_string(), value.to_string()))
            })
            .collect()
    }

    fn web_theme() -> Option<String> {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../packages/shared/src/theme-data/tokyo-night.ts");
        std::fs::read_to_string(path).ok()
    }

    #[test]
    fn every_token_matches_the_web_apps_tokyo_night() {
        // When the app is built outside the Pim repository there is no web theme to compare with; the pinned values
        // below still hold.
        let Some(source) = web_theme() else { return };
        for (mode, raw) in [("light", &DAY), ("dark", &NIGHT)] {
            let web = web_tokens(&source, mode);
            assert!(web.len() > 40, "{mode}: the theme file was read ({} tokens)", web.len());
            for (name, hex) in raw.pairs() {
                let theirs = web.iter().find(|(k, _)| *k == name).unwrap_or_else(|| panic!("{mode}: the web theme has no {name}"));
                assert_eq!(theirs.1, hex, "{mode} {name}");
            }
        }
    }

    #[test]
    fn the_design_documents_named_tokens_have_the_values_it_describes() {
        let (n, d) = (Tokens::night(), Tokens::day());
        // "Night" navy for dark mode, with its blue as the primary.
        assert_eq!(hex(n.background), "#1a1b26");
        assert_eq!(hex(n.primary), "#7aa2f7");
        assert_eq!(hex(n.sidebar), "#16161e");
        // "Day" for light mode, text darkened for contrast.
        assert_eq!(hex(d.background), "#e6e7ed");
        assert_eq!(hex(d.foreground), "#343b58");
        assert_eq!(hex(d.primary), "#2e6bd6");
        // The bubble is the secondary color unless a theme sets one, and Tokyo Night sets none.
        assert_eq!(n.bubble.hex(), n.secondary.hex());
        assert_eq!(d.bubble_foreground.hex(), d.foreground.hex());
    }

    #[test]
    fn agent_colors_are_by_name_and_unknown_ones_are_quiet_gray() {
        let n = Tokens::night();
        assert_eq!(hex(n.agent(Some("teal"))), "#73daca");
        assert_eq!(hex(n.agent(Some("pink"))), "#ff007c");
        assert_eq!(n.agent(None).hex(), n.agent(Some("gray")).hex());
        assert_eq!(n.agent(Some("chartreuse")).hex(), n.agent(Some("gray")).hex());
    }

    /// A color as `#rrggbb`.
    fn hex(c: Color) -> String {
        c.hex()[..7].to_lowercase()
    }

    fn contrast(a: Color, b: Color) -> f32 {
        let (a, b) = (a.luminance(), b.luminance());
        (a.max(b) + 0.05) / (a.min(b) + 0.05)
    }

    #[test]
    fn body_text_meets_wcag_aa_on_the_canvas_the_sidebar_and_bubbles() {
        for t in [Tokens::night(), Tokens::day()] {
            let mode = if t.dark { "night" } else { "day" };
            assert!(contrast(t.foreground, t.background) >= 4.5, "{mode}: text on the canvas");
            assert!(contrast(t.foreground, t.sidebar) >= 4.5, "{mode}: text on the sidebar");
            assert!(contrast(t.bubble_foreground, t.bubble) >= 4.5, "{mode}: text in a bubble");
            assert!(contrast(t.muted_foreground, t.background) >= 4.5, "{mode}: muted text on the canvas");
            assert!(contrast(t.primary_foreground, t.primary) >= 4.5, "{mode}: text on the primary button");
            // Bubble fills stay within 2:1 of the canvas rather than the primary action's solid color.
            assert!(contrast(t.bubble, t.background) <= 2.0, "{mode}: a quiet bubble");
        }
    }

    #[test]
    fn the_sidebar_is_one_step_off_the_canvas_in_both_modes() {
        for t in [Tokens::night(), Tokens::day()] {
            assert_ne!(t.sidebar.hex(), t.background.hex());
            assert!(contrast(t.sidebar, t.background) < 1.3, "a step, not a different surface");
        }
    }
}
