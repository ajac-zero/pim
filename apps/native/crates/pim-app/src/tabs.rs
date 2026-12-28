#![allow(dead_code)]
//! Horizontal Liquid Glass tab state: capsule tabs for New Tab, Chat tabs, and Tool/Page tabs, graceful collapse to
//! icon-only layout when tab width tightens, tab reorder, keyboard navigation, and detach-to-new-window CLI specs.

/// Every non-chat tool/management page that can open in its own tab.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PageKind {
    Agents,
    Mcp,
    Files,
    Apps,
    Coding,
    Outpost,
    Approvals,
    Triggers,
    Memory,
    Notifications,
    Settings,
}

impl PageKind {
    pub const ALL: [PageKind; 11] = [
        PageKind::Agents,
        PageKind::Mcp,
        PageKind::Files,
        PageKind::Apps,
        PageKind::Coding,
        PageKind::Outpost,
        PageKind::Approvals,
        PageKind::Triggers,
        PageKind::Memory,
        PageKind::Notifications,
        PageKind::Settings,
    ];

    pub fn label(self) -> &'static str {
        match self {
            PageKind::Agents => "Agents",
            PageKind::Mcp => "MCP servers",
            PageKind::Files => "Files",
            PageKind::Apps => "Apps",
            PageKind::Coding => "Coding",
            PageKind::Outpost => "Outpost",
            PageKind::Approvals => "Approvals",
            PageKind::Triggers => "Triggers",
            PageKind::Memory => "Memory",
            PageKind::Notifications => "Notifications",
            PageKind::Settings => "Settings",
        }
    }

    pub fn slug(self) -> &'static str {
        match self {
            PageKind::Agents => "agents",
            PageKind::Mcp => "mcp",
            PageKind::Files => "files",
            PageKind::Apps => "apps",
            PageKind::Coding => "coding",
            PageKind::Outpost => "outpost",
            PageKind::Approvals => "approvals",
            PageKind::Triggers => "triggers",
            PageKind::Memory => "memory",
            PageKind::Notifications => "notifications",
            PageKind::Settings => "settings",
        }
    }

    pub fn from_slug(slug: &str) -> Option<PageKind> {
        match slug {
            "agents" => Some(PageKind::Agents),
            "mcp" => Some(PageKind::Mcp),
            "files" => Some(PageKind::Files),
            "apps" => Some(PageKind::Apps),
            "coding" => Some(PageKind::Coding),
            "outpost" => Some(PageKind::Outpost),
            "approvals" => Some(PageKind::Approvals),
            "triggers" => Some(PageKind::Triggers),
            "memory" => Some(PageKind::Memory),
            "notifications" => Some(PageKind::Notifications),
            "settings" => Some(PageKind::Settings),
            _ => None,
        }
    }
}

/// What a single browser tab displays.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TabKind {
    /// The Chrome-style New Tab screen: logo, prompt bar and previous chats.
    NewTab,
    /// A brand-new unsaved chat with an optional chosen agent (opens in Reply Mode).
    NewChat { agent_id: Option<String> },
    /// An existing chat conversation by session ID.
    Chat { chat_id: String },
    /// A full-width tool/management page.
    Page(PageKind),
}

impl TabKind {
    pub fn is_new_tab(&self) -> bool {
        matches!(self, TabKind::NewTab)
    }

    pub fn is_chat(&self) -> bool {
        matches!(self, TabKind::Chat { .. } | TabKind::NewChat { .. })
    }

    /// CLI arguments to launch a detached Pim window directly into this tab.
    pub fn to_cli_args(&self) -> Vec<String> {
        match self {
            TabKind::NewTab => vec!["--tab".into(), "new".into()],
            TabKind::NewChat { agent_id: Some(id) } => vec!["--tab".into(), format!("agent:{id}")],
            TabKind::NewChat { agent_id: None } => vec!["--tab".into(), "new-chat".into()],
            TabKind::Chat { chat_id } => vec!["--chat".into(), chat_id.clone()],
            TabKind::Page(page) => vec!["--tab".into(), format!("page:{}", page.slug())],
        }
    }

    /// Parses `--chat <id>` or `--tab <spec>` from process arguments.
    pub fn from_cli_args(args: &[String]) -> Option<TabKind> {
        let mut iter = args.iter();
        while let Some(arg) = iter.next() {
            if arg == "--chat"
                && let Some(id) = iter.next().filter(|s| !s.trim().is_empty())
            {
                return Some(TabKind::Chat { chat_id: id.trim().to_string() });
            }
            if let Some(id) = arg.strip_prefix("--chat=").filter(|s| !s.trim().is_empty()) {
                return Some(TabKind::Chat { chat_id: id.trim().to_string() });
            }
            let spec = if arg == "--tab" { iter.next().map(String::as_str) } else { arg.strip_prefix("--tab=") };
            if let Some(spec) = spec.map(str::trim).filter(|s| !s.is_empty()) {
                if spec == "new" {
                    return Some(TabKind::NewTab);
                }
                if spec == "new-chat" {
                    return Some(TabKind::NewChat { agent_id: None });
                }
                if let Some(id) = spec.strip_prefix("chat:").filter(|s| !s.is_empty()) {
                    return Some(TabKind::Chat { chat_id: id.to_string() });
                }
                if let Some(id) = spec.strip_prefix("agent:").filter(|s| !s.is_empty()) {
                    return Some(TabKind::NewChat { agent_id: Some(id.to_string()) });
                }
                if let Some(slug) = spec.strip_prefix("page:")
                    && let Some(page) = PageKind::from_slug(slug)
                {
                    return Some(TabKind::Page(page));
                }
                if let Some(page) = PageKind::from_slug(spec) {
                    return Some(TabKind::Page(page));
                }
            }
        }
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tab {
    pub id: u64,
    pub kind: TabKind,
    /// Whether the full-bleed Canvas + PiP chat overlay is open in this tab.
    pub canvas_open: bool,
}

/// Computed geometry for the top tab bar given window width and open tab count.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TabLayout {
    pub tab_width: f32,
    /// When `true`, tabs collapse gracefully to icon-only (plus active close button).
    pub icon_only: bool,
    /// Whether inactive tabs also show their `×` close button inline.
    pub show_close_on_inactive: bool,
}

pub const TAB_MAX_WIDTH: f32 = 208.0;
pub const TAB_ICON_ONLY_THRESHOLD: f32 = 104.0;
pub const TAB_MIN_ICON_WIDTH: f32 = 44.0;
/// Horizontal gap between adjacent tabs in the top strip.
pub const TAB_GAP: f32 = 4.0;
/// Leading safe-area inset on macOS to clear the top-left traffic-light window controls.
pub const TAB_BAR_MACOS_LEADING_INSET: f32 = 76.0;
/// Leading padding on Linux and Windows (where native window controls sit outside the tab strip).
pub const TAB_BAR_DEFAULT_LEADING_INSET: f32 = 8.0;
/// Trailing width reserved for the `+` new-tab button and the header's right-hand icon cluster.
pub const TAB_BAR_TRAILING_RESERVED: f32 = 340.0;

/// Platform default leading inset before the first tab.
#[cfg(test)]
pub const fn platform_tab_bar_leading_inset() -> f32 {
    #[cfg(target_os = "macos")]
    {
        TAB_BAR_MACOS_LEADING_INSET
    }
    #[cfg(not(target_os = "macos"))]
    {
        TAB_BAR_DEFAULT_LEADING_INSET
    }
}

/// Computes the effective leading safe-area inset before the first tab.
///
/// On macOS windowed mode, reserves at least [`TAB_BAR_MACOS_LEADING_INSET`] (or the OS-reported
/// `titlebar_inset` plus breathing room when wider) so traffic lights sit cleanly to the left of
/// the first tab. In macOS full-screen mode (where traffic lights hide) and on Linux/Windows,
/// returns [`TAB_BAR_DEFAULT_LEADING_INSET`].
pub fn effective_tab_bar_leading_inset(is_macos: bool, reported_titlebar_inset: f32, is_full_screen: bool) -> f32 {
    if !is_macos || is_full_screen {
        return TAB_BAR_DEFAULT_LEADING_INSET;
    }
    let from_os = if reported_titlebar_inset > 0.0 { reported_titlebar_inset + 6.0 } else { 0.0 };
    from_os.max(TAB_BAR_MACOS_LEADING_INSET)
}

/// Computes how wide each tab should be and whether tabs collapse to icon-only mode for a given
/// leading safe-area inset.
pub fn compute_tab_layout_with_inset(window_width: f32, tab_count: usize, leading_inset: f32) -> TabLayout {
    let count = tab_count.max(1) as f32;
    let gaps = TAB_GAP * (tab_count.saturating_sub(1) as f32);
    let reserved = leading_inset.max(0.0) + TAB_BAR_TRAILING_RESERVED + gaps;
    let usable = (window_width - reserved).max(TAB_MIN_ICON_WIDTH);
    let raw = usable / count;
    let tab_width = raw.clamp(TAB_MIN_ICON_WIDTH, TAB_MAX_WIDTH);
    let icon_only = tab_width < TAB_ICON_ONLY_THRESHOLD;
    let show_close_on_inactive = tab_width >= 132.0;
    TabLayout { tab_width, icon_only, show_close_on_inactive }
}

/// Computes how wide each tab should be and whether tabs collapse to icon-only mode using the
/// current platform's default leading inset.
#[cfg(test)]
pub fn compute_tab_layout(window_width: f32, tab_count: usize) -> TabLayout {
    compute_tab_layout_with_inset(window_width, tab_count, platform_tab_bar_leading_inset())
}

/// Ordered collection of open tabs and the active tab index. Always holds at least one tab.
#[derive(Debug, Clone)]
pub struct TabStrip {
    pub tabs: Vec<Tab>,
    pub active: usize,
    next_id: u64,
}

impl Default for TabStrip {
    fn default() -> Self {
        Self::new()
    }
}

impl TabStrip {
    pub fn new() -> TabStrip {
        TabStrip { tabs: vec![Tab { id: 1, kind: TabKind::NewTab, canvas_open: false }], active: 0, next_id: 2 }
    }

    #[cfg(test)]
    pub fn with_initial(kind: TabKind) -> TabStrip {
        TabStrip { tabs: vec![Tab { id: 1, kind, canvas_open: false }], active: 0, next_id: 2 }
    }

    fn alloc_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    pub fn len(&self) -> usize {
        self.tabs.len()
    }

    pub fn active_tab(&self) -> &Tab {
        &self.tabs[self.active.min(self.tabs.len().saturating_sub(1))]
    }

    pub fn active_tab_mut(&mut self) -> &mut Tab {
        let idx = self.active.min(self.tabs.len().saturating_sub(1));
        &mut self.tabs[idx]
    }

    pub fn open_new_tab(&mut self) -> u64 {
        let id = self.alloc_id();
        self.tabs.push(Tab { id, kind: TabKind::NewTab, canvas_open: false });
        self.active = self.tabs.len() - 1;
        id
    }

    /// Opens a chat in a tab: focuses an existing tab for that chat, or replaces an active New Tab, or appends a new tab.
    pub fn open_chat(&mut self, chat_id: &str) -> u64 {
        if let Some(idx) = self.tabs.iter().position(|t| matches!(&t.kind, TabKind::Chat { chat_id: c } if c == chat_id)) {
            self.active = idx;
            return self.tabs[idx].id;
        }
        if self.active_tab().kind == TabKind::NewTab {
            let tab = self.active_tab_mut();
            tab.kind = TabKind::Chat { chat_id: chat_id.to_string() };
            tab.canvas_open = false;
            return tab.id;
        }
        let id = self.alloc_id();
        self.tabs.push(Tab { id, kind: TabKind::Chat { chat_id: chat_id.to_string() }, canvas_open: false });
        self.active = self.tabs.len() - 1;
        id
    }

    /// Promotes the active `NewChat` tab to a saved `Chat` tab once its first message creates a session.
    pub fn promote_active_new_chat(&mut self, chat_id: &str) -> u64 {
        if matches!(self.active_tab().kind, TabKind::NewChat { .. } | TabKind::NewTab) {
            let tab = self.active_tab_mut();
            tab.kind = TabKind::Chat { chat_id: chat_id.to_string() };
            return tab.id;
        }
        self.open_chat(chat_id)
    }

    /// Turns the New Tab `tab_id` into the chat `chat_id` it just started, keeping its place in the strip. `false` when
    /// that tab is gone or no longer a New Tab.
    pub fn promote_tab(&mut self, tab_id: u64, chat_id: &str) -> bool {
        let Some(tab) = self.tabs.iter_mut().find(|t| t.id == tab_id && t.kind.is_new_tab()) else { return false };
        tab.kind = TabKind::Chat { chat_id: chat_id.to_string() };
        tab.canvas_open = false;
        true
    }

    /// Opens a new unsaved chat tab (replacing an active New Tab if empty, else adding a tab).
    pub fn open_new_chat(&mut self, agent_id: Option<String>) -> u64 {
        if self.active_tab().kind == TabKind::NewTab {
            let tab = self.active_tab_mut();
            tab.kind = TabKind::NewChat { agent_id };
            tab.canvas_open = false;
            return tab.id;
        }
        let id = self.alloc_id();
        self.tabs.push(Tab { id, kind: TabKind::NewChat { agent_id }, canvas_open: false });
        self.active = self.tabs.len() - 1;
        id
    }

    /// Opens or focuses a Tool/Page tab.
    pub fn open_page(&mut self, page: PageKind) -> u64 {
        if let Some(idx) = self.tabs.iter().position(|t| t.kind == TabKind::Page(page)) {
            self.active = idx;
            return self.tabs[idx].id;
        }
        if self.active_tab().kind == TabKind::NewTab {
            let tab = self.active_tab_mut();
            tab.kind = TabKind::Page(page);
            tab.canvas_open = false;
            return tab.id;
        }
        let id = self.alloc_id();
        self.tabs.push(Tab { id, kind: TabKind::Page(page), canvas_open: false });
        self.active = self.tabs.len() - 1;
        id
    }

    pub fn select_id(&mut self, id: u64) -> bool {
        if let Some(idx) = self.tabs.iter().position(|t| t.id == id) {
            self.active = idx;
            true
        } else {
            false
        }
    }

    pub fn select_index(&mut self, index: usize) -> bool {
        if index < self.tabs.len() {
            self.active = index;
            true
        } else {
            false
        }
    }

    /// Browser shortcut `Cmd/Ctrl+1..9`: 1..=8 pick that tab, 9 jumps to the last tab.
    pub fn select_shortcut(&mut self, digit: u8) -> bool {
        match digit {
            1..=8 => self.select_index((digit - 1) as usize),
            9 => self.select_index(self.tabs.len().saturating_sub(1)),
            _ => false,
        }
    }

    /// Cycles active tab by `delta` (`+1` next, `-1` previous), wrapping around.
    pub fn cycle(&mut self, delta: isize) {
        if self.tabs.len() <= 1 {
            return;
        }
        let len = self.tabs.len() as isize;
        self.active = (self.active as isize + delta).rem_euclid(len) as usize;
    }

    /// Reorders a tab from index `from` to index `to`, preserving the active tab's identity.
    pub fn move_tab(&mut self, from: usize, to: usize) -> bool {
        if from >= self.tabs.len() || to >= self.tabs.len() || from == to {
            return false;
        }
        let active_id = self.active_tab().id;
        let tab = self.tabs.remove(from);
        self.tabs.insert(to, tab);
        if let Some(idx) = self.tabs.iter().position(|t| t.id == active_id) {
            self.active = idx;
        }
        true
    }

    /// Moves the active tab left (`-1`) or right (`+1`).
    #[cfg(test)]
    pub fn move_active(&mut self, delta: isize) -> bool {
        let target = self.active as isize + delta;
        if target < 0 || target >= self.tabs.len() as isize {
            return false;
        }
        self.move_tab(self.active, target as usize)
    }

    /// Closes a tab by ID; closing the last remaining tab replaces it with a fresh New Tab.
    pub fn close_tab(&mut self, id: u64) -> Option<Tab> {
        let idx = self.tabs.iter().position(|t| t.id == id)?;
        let removed = self.tabs.remove(idx);
        if self.tabs.is_empty() {
            let fresh = self.alloc_id();
            self.tabs.push(Tab { id: fresh, kind: TabKind::NewTab, canvas_open: false });
            self.active = 0;
        } else if idx < self.active {
            self.active -= 1;
        } else if self.active >= self.tabs.len() {
            self.active = self.tabs.len() - 1;
        }
        Some(removed)
    }

    pub fn close_active(&mut self) -> Option<Tab> {
        let id = self.active_tab().id;
        self.close_tab(id)
    }

    /// Detaches a tab and returns its CLI launch arguments for spawning a new Pim window.
    #[cfg(test)]
    pub fn detach_tab(&mut self, id: u64) -> Option<Vec<String>> {
        let removed = self.close_tab(id)?;
        Some(removed.kind.to_cli_args())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tab_lifecycle_open_dedup_close_cycle_reorder_and_shortcuts() {
        let mut strip = TabStrip::new();
        assert_eq!(strip.len(), 1);
        assert_eq!(strip.active_tab().kind, TabKind::NewTab);

        // Opening a chat from New Tab replaces the empty New Tab.
        let t1 = strip.open_chat("c1");
        assert_eq!(strip.len(), 1);
        assert_eq!(strip.active_tab().kind, TabKind::Chat { chat_id: "c1".into() });

        // Opening another chat appends a tab; re-opening c1 focuses it without duplicating.
        let t2 = strip.open_chat("c2");
        assert_eq!(strip.len(), 2);
        assert_eq!(strip.active, 1);
        assert_eq!(strip.open_chat("c1"), t1);
        assert_eq!(strip.active, 0);

        // Opening pages & new tab.
        let t3 = strip.open_page(PageKind::Coding);
        let t4 = strip.open_new_tab();
        assert_eq!(strip.len(), 4);
        assert_eq!(strip.active, 3);

        // Cmd+1..9 shortcuts (9 jumps to last).
        assert!(strip.select_shortcut(2));
        assert_eq!(strip.active_tab().id, t2);
        assert!(strip.select_shortcut(9));
        assert_eq!(strip.active_tab().id, t4);

        // Cycle wraps around.
        strip.cycle(1);
        assert_eq!(strip.active_tab().id, t1);
        strip.cycle(-1);
        assert_eq!(strip.active_tab().id, t4);

        // Reorder preserves active tab focus.
        strip.select_id(t3);
        assert!(strip.move_tab(2, 0));
        assert_eq!(strip.active, 0);
        assert_eq!(strip.active_tab().id, t3);
        assert!(strip.move_active(1));
        assert_eq!(strip.active, 1);
        assert_eq!(strip.active_tab().id, t3);

        // Closing all tabs leaves a fresh New Tab so the window is never empty.
        strip.close_tab(t1);
        strip.close_tab(t2);
        strip.close_tab(t3);
        strip.close_tab(t4);
        assert_eq!(strip.len(), 1);
        assert_eq!(strip.active_tab().kind, TabKind::NewTab);
    }

    #[test]
    fn tab_layout_collapses_gracefully_to_icon_only_when_narrow() {
        let roomy = compute_tab_layout(1200.0, 3);
        assert!(!roomy.icon_only);
        assert!(roomy.show_close_on_inactive);
        assert_eq!(roomy.tab_width, TAB_MAX_WIDTH);

        let medium = compute_tab_layout(1400.0, 8);
        assert!(!medium.icon_only);
        assert!(!medium.show_close_on_inactive);
        assert!(medium.tab_width >= TAB_ICON_ONLY_THRESHOLD);

        let crowded = compute_tab_layout(900.0, 12);
        assert!(crowded.icon_only);
        assert!(crowded.tab_width >= TAB_MIN_ICON_WIDTH);
        assert!(crowded.tab_width < TAB_ICON_ONLY_THRESHOLD);

        let tiny = compute_tab_layout(400.0, 20);
        assert!(tiny.icon_only);
        assert_eq!(tiny.tab_width, TAB_MIN_ICON_WIDTH);
    }

    #[test]
    fn macos_leading_safe_area_inset_is_reserved_and_subtracted_from_tab_widths() {
        // Windowed macOS reserves >= 76px for the traffic lights; larger OS-reported insets get breathing room.
        assert_eq!(effective_tab_bar_leading_inset(true, 0.0, false), TAB_BAR_MACOS_LEADING_INSET);
        assert_eq!(effective_tab_bar_leading_inset(true, 67.0, false), TAB_BAR_MACOS_LEADING_INSET);
        assert_eq!(effective_tab_bar_leading_inset(true, 76.0, false), 82.0);
        // Full-screen macOS (traffic lights hidden) and Linux/Windows use the compact 8px leading padding.
        assert_eq!(effective_tab_bar_leading_inset(true, 76.0, true), TAB_BAR_DEFAULT_LEADING_INSET);
        assert_eq!(effective_tab_bar_leading_inset(false, 76.0, false), TAB_BAR_DEFAULT_LEADING_INSET);

        // Subtracting the macOS leading inset narrows tabs and triggers icon-only collapse sooner without clipping.
        let mac = compute_tab_layout_with_inset(1260.0, 8, TAB_BAR_MACOS_LEADING_INSET);
        let non_mac = compute_tab_layout_with_inset(1260.0, 8, TAB_BAR_DEFAULT_LEADING_INSET);
        assert!(mac.tab_width < non_mac.tab_width, "macOS leading inset must reduce per-tab width: mac={mac:?} non_mac={non_mac:?}");
        assert!(mac.icon_only, "8 tabs at 1260px with the 76px macOS inset should collapse to icon-only");
        assert!(!non_mac.icon_only, "8 tabs at 1260px with the 8px inset still fit titles");

        // Total strip footprint fits cleanly inside the window width with room for the trailing drag area.
        let occupied = TAB_BAR_MACOS_LEADING_INSET + 8.0 * mac.tab_width + 7.0 * TAB_GAP + TAB_BAR_TRAILING_RESERVED;
        assert!(occupied <= 1260.0 + 0.01, "occupied width {occupied} must fit inside 1260px");
    }

    #[test]
    fn a_new_tab_is_promoted_in_place_to_the_chat_it_started() {
        let mut strip = TabStrip::new();
        let chat = strip.open_chat("c1");
        let blank = strip.open_new_tab();
        strip.select_id(chat);
        let other = strip.open_page(PageKind::Files);
        assert_eq!(strip.len(), 3);
        // The chat started from the New Tab keeps that tab's place, even after the person moved on.
        assert!(strip.promote_tab(blank, "c9"));
        assert_eq!(strip.tabs.iter().map(|t| t.id).collect::<Vec<_>>(), vec![chat, blank, other]);
        assert_eq!(strip.tabs[1].kind, TabKind::Chat { chat_id: "c9".into() });
        assert_eq!(strip.active_tab().id, other, "promoting does not steal focus");
        // A tab that is already a chat, or was closed, is not promoted again.
        assert!(!strip.promote_tab(blank, "c10"));
        strip.close_tab(blank);
        assert!(!strip.promote_tab(blank, "c9"));
    }

    #[test]
    fn detach_and_cli_args_round_trip_every_tab_kind() {
        let kinds = [
            TabKind::NewTab,
            TabKind::NewChat { agent_id: None },
            TabKind::NewChat { agent_id: Some("ag2".into()) },
            TabKind::Chat { chat_id: "c1".into() },
            TabKind::Page(PageKind::Outpost),
            TabKind::Page(PageKind::Approvals),
        ];
        for kind in kinds {
            let args = kind.to_cli_args();
            assert_eq!(TabKind::from_cli_args(&args), Some(kind.clone()), "{args:?}");
        }
        assert_eq!(TabKind::from_cli_args(&["--chat=c9".into()]), Some(TabKind::Chat { chat_id: "c9".into() }));
        assert_eq!(TabKind::from_cli_args(&["--tab=files".into()]), Some(TabKind::Page(PageKind::Files)));

        let mut strip = TabStrip::new();
        let id = strip.open_chat("c42");
        let args = strip.detach_tab(id).unwrap();
        assert_eq!(args, vec!["--chat", "c42"]);
        assert_eq!(strip.active_tab().kind, TabKind::NewTab);
    }
}
