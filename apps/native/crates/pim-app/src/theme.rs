#![allow(dead_code)]
//! Pim's Apple macOS Tahoe Liquid Glass visual language: Liquid Glass Daylight (default, crisp porcelain-white canvas with
//! frosted translucent chrome) and Dark Obsidian (smoked-glass surfaces with subtle rim light), plus Global and
//! Per-Agent Customize overrides (accent color, font family/size, New Tab wallpaper). No cyberpunk neon glow.

use rune::Color;
use rune::tok::{Family, TextStyle};
use rune_kit::{Kit, PaletteSeed};

pub const AGENT_COLORS: [&str; 10] = ["gray", "red", "orange", "amber", "green", "teal", "blue", "indigo", "violet", "pink"];

/// How the window is drawn: Liquid Glass Daylight (default) or Dark Obsidian.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Appearance {
    #[default]
    Light,
    Dark,
}

impl Appearance {
    pub fn dark(self) -> bool {
        self == Appearance::Dark
    }

    pub fn label(self) -> &'static str {
        match self {
            Appearance::Light => "Liquid Glass Daylight",
            Appearance::Dark => "Dark Obsidian",
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Appearance::Light => "light",
            Appearance::Dark => "dark",
        }
    }

    pub fn from_id(id: &str) -> Option<Appearance> {
        match id {
            "light" => Some(Appearance::Light),
            "dark" => Some(Appearance::Dark),
            _ => None,
        }
    }
}

/// Curated non-neon Apple accent colors selectable in Customize (Global or Per-Agent).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AccentColor {
    #[default]
    Cobalt,
    Plum,
    Emerald,
    Amber,
    Coral,
    Teal,
}

impl AccentColor {
    pub const ALL: [AccentColor; 6] = [AccentColor::Cobalt, AccentColor::Plum, AccentColor::Emerald, AccentColor::Amber, AccentColor::Coral, AccentColor::Teal];

    pub fn id(self) -> &'static str {
        match self {
            AccentColor::Cobalt => "cobalt",
            AccentColor::Plum => "plum",
            AccentColor::Emerald => "emerald",
            AccentColor::Amber => "amber",
            AccentColor::Coral => "coral",
            AccentColor::Teal => "teal",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            AccentColor::Cobalt => "Cobalt",
            AccentColor::Plum => "Plum",
            AccentColor::Emerald => "Emerald",
            AccentColor::Amber => "Amber",
            AccentColor::Coral => "Coral",
            AccentColor::Teal => "Teal",
        }
    }

    pub fn from_id(id: &str) -> Option<AccentColor> {
        match id {
            "cobalt" => Some(AccentColor::Cobalt),
            "plum" => Some(AccentColor::Plum),
            "emerald" => Some(AccentColor::Emerald),
            "amber" => Some(AccentColor::Amber),
            "coral" => Some(AccentColor::Coral),
            "teal" => Some(AccentColor::Teal),
            _ => None,
        }
    }

    /// Primary interactive accent color for light or dark appearance.
    pub fn color(self, dark: bool) -> Color {
        let hex_code = match (self, dark) {
            (AccentColor::Cobalt, false) => "#007aff",
            (AccentColor::Cobalt, true) => "#0a84ff",
            (AccentColor::Plum, false) => "#8944ab",
            (AccentColor::Plum, true) => "#a865cc",
            (AccentColor::Emerald, false) => "#1f8f54",
            (AccentColor::Emerald, true) => "#30a868",
            (AccentColor::Amber, false) => "#b86b00",
            (AccentColor::Amber, true) => "#d98d26",
            (AccentColor::Coral, false) => "#d64541",
            (AccentColor::Coral, true) => "#e3645c",
            (AccentColor::Teal, false) => "#0f8b8d",
            (AccentColor::Teal, true) => "#2ea5a8",
        };
        color(hex_code)
    }

    /// High-contrast link color for body prose.
    pub fn link_color(self, dark: bool) -> Color {
        if self == AccentColor::Cobalt {
            return color(if dark { "#4da3ff" } else { "#0066cc" });
        }
        self.color(dark)
    }
}

/// Font family preference in Customize.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FontChoice {
    #[default]
    System,
    Serif,
    Rounded,
    Mono,
}

impl FontChoice {
    pub const ALL: [FontChoice; 4] = [FontChoice::System, FontChoice::Serif, FontChoice::Rounded, FontChoice::Mono];

    pub fn id(self) -> &'static str {
        match self {
            FontChoice::System => "system",
            FontChoice::Serif => "serif",
            FontChoice::Rounded => "rounded",
            FontChoice::Mono => "mono",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            FontChoice::System => "SF Pro",
            FontChoice::Serif => "New York",
            FontChoice::Rounded => "Rounded",
            FontChoice::Mono => "Mono",
        }
    }

    pub fn from_id(id: &str) -> Option<FontChoice> {
        match id {
            "system" => Some(FontChoice::System),
            "serif" => Some(FontChoice::Serif),
            "rounded" => Some(FontChoice::Rounded),
            "mono" => Some(FontChoice::Mono),
            _ => None,
        }
    }

    pub fn family(self) -> Family {
        match self {
            FontChoice::System => Family::Sans,
            FontChoice::Serif => Family::Named("New York, Georgia, serif"),
            FontChoice::Rounded => Family::Named("SF Pro Rounded, ui-rounded, sans-serif"),
            FontChoice::Mono => Family::SystemMono,
        }
    }
}

/// Font size scale preference in Customize.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FontSizeChoice {
    Compact,
    #[default]
    Standard,
    Large,
}

impl FontSizeChoice {
    pub const ALL: [FontSizeChoice; 3] = [FontSizeChoice::Compact, FontSizeChoice::Standard, FontSizeChoice::Large];

    pub fn id(self) -> &'static str {
        match self {
            FontSizeChoice::Compact => "compact",
            FontSizeChoice::Standard => "standard",
            FontSizeChoice::Large => "large",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            FontSizeChoice::Compact => "Small",
            FontSizeChoice::Standard => "Medium",
            FontSizeChoice::Large => "Large",
        }
    }

    pub fn from_id(id: &str) -> Option<FontSizeChoice> {
        match id {
            "compact" => Some(FontSizeChoice::Compact),
            "standard" => Some(FontSizeChoice::Standard),
            "large" => Some(FontSizeChoice::Large),
            _ => None,
        }
    }

    pub fn body_size(self) -> f32 {
        match self {
            FontSizeChoice::Compact => 13.5,
            FontSizeChoice::Standard => 15.0,
            FontSizeChoice::Large => 16.5,
        }
    }
}

/// New Tab Page custom background: curated built-in daylight/dusk gradients or a user-picked local wallpaper path.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Wallpaper {
    #[default]
    DaylightMist,
    SequoiaDawn,
    CoastalFog,
    TwilightIndigo,
    MidnightSlate,
    CustomImage(String),
}

impl Wallpaper {
    pub const PRESETS: [(&'static str, &'static str); 5] = [
        ("daylight-mist", "Daylight Mist"),
        ("sequoia-dawn", "Sequoia Dawn"),
        ("coastal-fog", "Coastal Fog"),
        ("twilight-indigo", "Twilight Indigo"),
        ("midnight-slate", "Midnight Slate"),
    ];

    pub fn preset(id: &str) -> Option<Wallpaper> {
        match id {
            "daylight-mist" => Some(Wallpaper::DaylightMist),
            "sequoia-dawn" => Some(Wallpaper::SequoiaDawn),
            "coastal-fog" => Some(Wallpaper::CoastalFog),
            "twilight-indigo" => Some(Wallpaper::TwilightIndigo),
            "midnight-slate" => Some(Wallpaper::MidnightSlate),
            _ => None,
        }
    }

    pub fn preset_id(&self) -> Option<&'static str> {
        match self {
            Wallpaper::DaylightMist => Some("daylight-mist"),
            Wallpaper::SequoiaDawn => Some("sequoia-dawn"),
            Wallpaper::CoastalFog => Some("coastal-fog"),
            Wallpaper::TwilightIndigo => Some("twilight-indigo"),
            Wallpaper::MidnightSlate => Some("midnight-slate"),
            Wallpaper::CustomImage(_) => None,
        }
    }

    /// Top, middle, and bottom stops for the gradient backdrop.
    pub fn gradient_stops(&self, dark: bool) -> (Color, Color, Color) {
        match (self, dark) {
            (Wallpaper::DaylightMist, false) => (color("#f3f6fc"), color("#fafbfd"), color("#edf1f9")),
            (Wallpaper::DaylightMist, true) => (color("#151a24"), color("#0f1218"), color("#171c28")),
            (Wallpaper::SequoiaDawn, false) => (color("#fdf3eb"), color("#fbf7f5"), color("#f2edf9")),
            (Wallpaper::SequoiaDawn, true) => (color("#261d28"), color("#1b1a28"), color("#161b2a")),
            (Wallpaper::CoastalFog, false) => (color("#ebf5f4"), color("#f7fafb"), color("#edf1f8")),
            (Wallpaper::CoastalFog, true) => (color("#142329"), color("#151c27"), color("#171b26")),
            (Wallpaper::TwilightIndigo, _) => (color("#1f2442"), color("#272340"), color("#161926")),
            (Wallpaper::MidnightSlate, _) => (color("#111624"), color("#171c2b"), color("#1f2538")),
            (Wallpaper::CustomImage(_), false) => (color("#eef1f7"), color("#fbfbfd"), color("#e7ebf3")),
            (Wallpaper::CustomImage(_), true) => (color("#151822"), color("#1a1f2e"), color("#12151f")),
        }
    }

    /// Whether the chosen wallpaper has a dark surface even while the rest of the app is Daylight.
    pub fn is_dark_backdrop(&self, app_dark: bool) -> bool {
        match self {
            Wallpaper::TwilightIndigo | Wallpaper::MidnightSlate => true,
            _ => app_dark,
        }
    }
}

/// Resolved appearance & typography settings after merging Global settings and any Per-Agent override.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedTheme {
    pub appearance: Appearance,
    pub accent: AccentColor,
    pub font: FontChoice,
    pub font_size: FontSizeChoice,
    pub wallpaper: Wallpaper,
}

impl Default for ResolvedTheme {
    fn default() -> Self {
        ResolvedTheme {
            appearance: Appearance::Light,
            accent: AccentColor::Cobalt,
            font: FontChoice::System,
            font_size: FontSizeChoice::Standard,
            wallpaper: Wallpaper::DaylightMist,
        }
    }
}

fn color(hex: &str) -> Color {
    rune::hex(hex).unwrap_or_else(|| panic!("{hex} is a valid hex color"))
}

/// Complete design tokens for Apple macOS Tahoe Liquid Glass (Daylight and Dark Obsidian).
#[derive(Debug, Clone, Copy)]
pub struct Tokens {
    pub dark: bool,
    /// The compact layout's set (see [`Tokens::phone`]): views give a finger room and drop desktop chrome.
    pub phone: bool,
    /// Outer Arc window frame & sidebar tint.
    pub frame: Color,
    /// Sidebar favorite tile & search pill fill.
    pub frame_tile: Color,
    /// Hover fill for sidebar rows and tiles.
    pub frame_tile_hover: Color,
    /// Active chat pill fill in the sidebar.
    pub frame_active: Color,
    /// Crisp 1px inset card hairline border.
    pub card_border: Color,
    pub background: Color,
    pub surface: Color,
    pub chrome: Color,
    pub tab_inactive: Color,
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
    pub warning: Color,
    pub border: Color,
    pub input: Color,
    pub ring: Color,
    /// User message bubble fill & text.
    pub bubble: Color,
    pub bubble_foreground: Color,
    /// Frosted overlay glass tint (popovers, PiP, palette).
    pub glass: Color,
    /// Thicker glass tint for the floating composer pill and New Tab prompt bar.
    pub glass_strong: Color,
    /// Translucent glass fill for inactive tab capsules.
    pub glass_tab: Color,
    /// Elevated fill of the active tab capsule (crisp white / dark glass).
    pub tab_active: Color,
    /// Specular rim highlight: bright along the top edge, fading toward the bottom edge.
    pub rim_top: Color,
    pub rim_bottom: Color,
    pub shadow_color: Color,
    /// Typography settings from Customize.
    pub font_family: Family,
    pub body_size: f32,
    pub meta_size: f32,
    pub title_size: f32,
    agents: [Color; 10],
}

impl Tokens {
    /// Liquid Glass Daylight (default): crisp porcelain-white `#fafbfd` canvas, frosted chrome, cobalt focus.
    #[cfg(test)]
    pub fn daylight() -> Tokens {
        Tokens::resolve(&ResolvedTheme { appearance: Appearance::Light, ..ResolvedTheme::default() })
    }

    /// Dark Obsidian: near-black `#0e1015` canvas, smoked-glass `#171a22` surfaces, soft off-white ink.
    #[cfg(test)]
    pub fn obsidian() -> Tokens {
        Tokens::resolve(&ResolvedTheme { appearance: Appearance::Dark, ..ResolvedTheme::default() })
    }

    pub fn resolve(theme: &ResolvedTheme) -> Tokens {
        let dark = theme.appearance.dark();
        let primary = theme.accent.color(dark);
        let link = theme.accent.link_color(dark);
        let body_size = theme.font_size.body_size();
        let meta_size = (body_size - 2.0).max(11.5);
        let title_size = body_size + 5.0;
        let font_family = theme.font.family();

        if dark {
            Tokens {
                dark: true,
                phone: false,
                frame: color("#1c1a24"),
                frame_tile: color("#272432"),
                frame_tile_hover: color("#322e40"),
                frame_active: color("#343043"),
                card_border: Color::WHITE.alpha(0.09),
                background: color("#141418"),
                surface: color("#1c1c22"),
                chrome: color("#1c1a24"),
                tab_inactive: color("#22202c"),
                foreground: color("#f2f1f5"),
                popover: color("#1e1d26"),
                primary,
                primary_foreground: color("#ffffff"),
                secondary: color("#282632"),
                muted: color("#201f29"),
                muted_foreground: color("#9794a3"),
                destructive: color("#ff5147"),
                link,
                success: color("#36c96c"),
                warning: color("#f0a030"),
                border: Color::WHITE.alpha(0.08),
                input: color("#353344"),
                ring: primary,
                bubble: color("#2b2838"),
                bubble_foreground: color("#f2f1f5"),
                glass: color("#1e1d26").alpha(0.94),
                glass_strong: color("#1c1c22").alpha(0.96),
                glass_tab: Color::WHITE.alpha(0.06),
                tab_active: color("#2d2a3a"),
                rim_top: Color::WHITE.alpha(0.16),
                rim_bottom: Color::WHITE.alpha(0.05),
                shadow_color: Color::BLACK.alpha(0.45),
                font_family,
                body_size,
                meta_size,
                title_size,
                agents: [
                    color("#8e95a8"), // gray
                    color("#e86a61"), // red / coral
                    color("#e5933a"), // orange
                    color("#dfb042"), // amber
                    color("#3fb978"), // green / emerald
                    color("#3ab0b2"), // teal
                    color("#4da3ff"), // blue / cobalt
                    color("#7b79e8"), // indigo
                    color("#b172d4"), // violet / plum
                    color("#e36694"), // pink
                ],
            }
        } else {
            Tokens {
                dark: false,
                phone: false,
                frame: color("#e7e3ec"),
                frame_tile: color("#f2f0f6"),
                frame_tile_hover: color("#dfd9e8"),
                frame_active: color("#dbd4e5"),
                card_border: Color::BLACK.alpha(0.09),
                background: color("#fbfaf7"),
                surface: color("#ffffff"),
                chrome: color("#e7e3ec"),
                tab_inactive: color("#e2dde9"),
                foreground: color("#1c1b1f"),
                popover: color("#ffffff"),
                primary,
                primary_foreground: color("#ffffff"),
                secondary: color("#edeaf2"),
                muted: color("#f3f1f6"),
                muted_foreground: color("#686573"),
                destructive: color("#d70015"),
                link,
                success: color("#1f8f54"),
                warning: color("#b86b00"),
                border: Color::BLACK.alpha(0.08),
                input: color("#d2ceda"),
                ring: primary,
                bubble: color("#e6e1ee"),
                bubble_foreground: color("#1c1b1f"),
                glass: color("#ffffff").alpha(0.96),
                glass_strong: color("#ffffff").alpha(0.98),
                glass_tab: Color::WHITE.alpha(0.65),
                tab_active: color("#ffffff"),
                rim_top: Color::WHITE.alpha(0.95),
                rim_bottom: Color::BLACK.alpha(0.06),
                shadow_color: color("#241b35").alpha(0.12),
                font_family,
                body_size,
                meta_size,
                title_size,
                agents: [
                    color("#636366"), // gray
                    color("#e04f47"), // red / coral
                    color("#d96b1f"), // orange
                    color("#c98200"), // amber
                    color("#1f8f54"), // green / emerald
                    color("#0f8b8d"), // teal
                    color("#007aff"), // blue / cobalt
                    color("#5856d6"), // indigo
                    color("#8944ab"), // violet / plum
                    color("#d6336c"), // pink
                ],
            }
        }
    }

    /// What the compact layout draws with: the app bar, the drawer and the system bars' room are one warm paper (or
    /// neutral charcoal) instead of the desktop's tinted window frame, and prose is a size up for a hand-held screen.
    pub fn phone(mut self) -> Tokens {
        let dark = self.dark;
        let pick = |light: &str, night: &str| color(if dark { night } else { light });
        self.phone = true;
        self.background = pick("#fbfaf7", "#131316");
        self.surface = pick("#ffffff", "#1d1d23");
        self.frame = pick("#f7f5f0", "#1a1a1f");
        self.chrome = self.frame;
        self.frame_tile = pick("#eeebe4", "#25252c");
        self.frame_tile_hover = pick("#e6e2da", "#2e2e37");
        self.frame_active = pick("#ebe7df", "#2b2b33");
        self.secondary = pick("#eeebe4", "#2a2a31");
        self.muted = pick("#f1efea", "#222228");
        self.bubble = pick("#efece5", "#29292f");
        self.foreground = pick("#1c1b19", "#f2f1f3");
        self.bubble_foreground = self.foreground;
        self.muted_foreground = pick("#6b6862", "#9f9da6");
        self.input = pick("#dcd8cf", "#36363f");
        if !dark {
            self.shadow_color = color("#2b241c").alpha(0.10);
        }
        self.body_size += 1.0;
        self.title_size = 24.0;
        self
    }

    /// The side of a control a finger presses in the compact layout, or `desktop` elsewhere.
    pub fn control(&self, desktop: f32) -> f32 {
        if self.phone { 40.0 } else { desktop }
    }

    /// An agent's color by API color name (`teal`, `orange`, `violet`, …); unknown falls back to graphite.
    pub fn agent(&self, name: Option<&str>) -> Color {
        let at = name.and_then(|n| AGENT_COLORS.iter().position(|c| *c == n)).unwrap_or(0);
        self.agents[at]
    }

    /// A deterministic rich non-neon color when an agent does not name one explicitly.
    pub fn agent_for(&self, name: &str, color_name: Option<&str>) -> Color {
        if let Some(c) = color_name
            && let Some(at) = AGENT_COLORS.iter().position(|known| *known == c)
        {
            return self.agents[at];
        }
        // Skip graphite (index 0) so unnamed agents still get lively Apple icon colors.
        let hash: usize = name.bytes().fold(0usize, |acc, b| acc.wrapping_mul(31).wrapping_add(b as usize));
        self.agents[1 + (hash % (self.agents.len() - 1))]
    }

    /// Builds a `TextStyle` using the active Customize font family.
    pub fn text_style(&self, size: f32, weight: f32) -> TextStyle {
        TextStyle::new(size, weight).family(self.font_family)
    }

    pub fn body_font(&self, weight: f32) -> TextStyle {
        self.text_style(self.body_size, weight)
    }

    pub fn meta_font(&self, weight: f32) -> TextStyle {
        self.text_style(self.meta_size, weight)
    }

    pub fn title_font(&self, weight: f32) -> TextStyle {
        self.text_style(self.title_size, weight)
    }

    /// The kit shared components (Markdown, OpenUI widgets) draw with.
    pub fn kit(&self) -> Kit {
        let mut kit = Kit::from_palette(PaletteSeed { bg: self.background, fg: self.foreground, accent: self.primary });
        let c = &mut kit.c;
        c.page = self.background;
        c.bg_base = self.background;
        c.bg_deep = self.chrome;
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

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(c: Color) -> String {
        c.hex()[..7].to_lowercase()
    }

    fn contrast(a: Color, b: Color) -> f32 {
        let (a, b) = (a.luminance(), b.luminance());
        (a.max(b) + 0.05) / (a.min(b) + 0.05)
    }

    #[test]
    fn liquid_glass_tokens_match_spec_in_daylight_and_obsidian() {
        let day = Tokens::daylight();
        assert!(!day.dark);
        assert_eq!(hex(day.background), "#fbfaf7");
        assert_eq!(hex(day.tab_active), "#ffffff");
        assert!(day.glass.a < 1.0 && day.glass_strong.a < 1.0 && day.glass_tab.a < 1.0, "Liquid Glass surfaces are translucent");
        assert!(day.rim_top.a > day.rim_bottom.a, "the specular rim is brightest along the top edge");
        assert_eq!(hex(day.foreground), "#1c1b1f");
        assert_eq!(hex(day.muted_foreground), "#686573");
        assert_eq!(hex(day.primary), "#007aff");

        let dark = Tokens::obsidian();
        assert!(dark.dark);
        assert_eq!(hex(dark.background), "#141418");
        assert_eq!(hex(dark.surface), "#1c1c22");
        assert!(dark.glass.a < 1.0 && dark.glass_strong.a < 1.0, "smoked glass is translucent");
        assert_eq!(hex(dark.foreground), "#f2f1f5");
        assert_eq!(hex(dark.primary), "#0a84ff");
    }

    #[test]
    fn daylight_and_obsidian_body_and_bubble_text_meet_wcag_aa() {
        for t in [Tokens::daylight(), Tokens::obsidian(), Tokens::daylight().phone(), Tokens::obsidian().phone()] {
            let mode = format!("{}{}", if t.dark { "obsidian" } else { "daylight" }, if t.phone { " phone" } else { "" });
            assert!(contrast(t.foreground, t.background) >= 4.5, "{mode}: body on canvas");
            assert!(contrast(t.foreground, t.surface) >= 4.5, "{mode}: body on surface");
            assert!(contrast(t.foreground, t.chrome) >= 4.5, "{mode}: body on chrome");
            assert!(contrast(t.muted_foreground, t.background) >= 4.5, "{mode}: muted on canvas");
            assert!(!t.phone || contrast(t.muted_foreground, t.frame) >= 4.5, "{mode}: muted on the drawer");
            assert!(contrast(t.bubble_foreground, t.bubble) >= 4.5, "{mode}: user bubble");
        }
    }

    #[test]
    fn customize_overrides_apply_accent_font_and_size() {
        let resolved = ResolvedTheme {
            appearance: Appearance::Dark,
            accent: AccentColor::Emerald,
            font: FontChoice::Serif,
            font_size: FontSizeChoice::Large,
            wallpaper: Wallpaper::TwilightIndigo,
        };
        let t = Tokens::resolve(&resolved);
        assert!(t.dark);
        assert_eq!(t.primary, AccentColor::Emerald.color(true));
        assert_eq!(t.body_size, 16.5);
        assert_eq!(t.font_family, FontChoice::Serif.family());
        assert_eq!(hex(t.primary), "#30a868");
    }
}
