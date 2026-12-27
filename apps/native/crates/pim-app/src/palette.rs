//! The command palette (⌘K, Ctrl+K elsewhere): one search over chats, agents, pages, tabs, Outpost actions,
//! Customize, and theme switching.

use rune::TextEdit;

#[cfg(not(mobile))]
use crate::outpost::OutpostAction;
use crate::state::{Pim, Popover, line};
use crate::tabs::PageKind;
use crate::theme::Appearance;

/// How many results the palette shows.
pub const MAX_RESULTS: usize = 12;

pub struct Palette {
    pub input: TextEdit,
    pub selected: usize,
}

impl Palette {
    pub fn new() -> Palette {
        let mut input = line("");
        input.focused = true;
        Palette { input, selected: 0 }
    }
}

impl Default for Palette {
    fn default() -> Self {
        Palette::new()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    OpenChat(String),
    NewTab,
    CloseTab,
    DetachTab,
    NewChat,
    NewChatWith(String),
    Go(PageKind),
    SetTheme(Appearance),
    ToggleTheme,
    OpenCustomize,
    #[cfg(not(mobile))]
    Outpost(OutpostAction),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub command: Command,
    pub label: String,
    /// What kind of thing it is, shown beside the label and searched too.
    pub group: &'static str,
}

/// How well `query` matches `text`: a substring beats letters in order; `None` when it does not match. Every word of the
/// query has to match.
pub fn score(query: &str, text: &str) -> Option<i32> {
    let text = text.to_lowercase();
    let mut total = 0;
    for word in query.to_lowercase().split_whitespace() {
        total += score_word(word, &text)?;
    }
    Some(total)
}

fn score_word(word: &str, text: &str) -> Option<i32> {
    if let Some(at) = text.find(word) {
        let at_chars = text[..at].chars().count() as i32;
        let boundary = at == 0 || text[..at].ends_with([' ', '-', '_', '/', ':']);
        return Some(
            1000 - at_chars * 2
                + if at == 0 {
                    300
                } else if boundary {
                    150
                } else {
                    0
                },
        );
    }
    // The letters in order, such as "nwch" for "new chat": the tighter the better.
    let mut gaps = 0;
    let mut last: Option<usize> = None;
    let mut chars = text.char_indices().enumerate();
    for letter in word.chars() {
        let (n, _) = chars.find(|(_, (_, c))| *c == letter)?;
        if let Some(before) = last {
            gaps += (n - before - 1) as i32;
        }
        last = Some(n);
    }
    Some((500 - gaps * 10 - last.unwrap_or(0) as i32).max(1))
}

impl Pim {
    /// Everything the palette can run now, in the order it lists them for an empty search.
    pub fn palette_entries(&self) -> Vec<Entry> {
        let mut entries = vec![
            Entry { command: Command::NewChat, label: "New Chat".into(), group: "Action" },
            Entry { command: Command::NewTab, label: "New Tab".into(), group: "Tab" },
            Entry { command: Command::CloseTab, label: "Close Tab".into(), group: "Tab" },
        ];
        // A phone has one window.
        if !self.mobile {
            entries.push(Entry { command: Command::DetachTab, label: "Detach Tab to New Window".into(), group: "Tab" });
        }
        for page in PageKind::ALL.into_iter().filter(|p| !(self.mobile && *p == PageKind::Outpost)) {
            entries.push(Entry { command: Command::Go(page), label: page.label().to_string(), group: "Go to" });
        }
        let dark = self.prefs.appearance.dark();
        entries.push(Entry {
            command: Command::ToggleTheme,
            label: format!(
                "Toggle Theme ({} to {})",
                if dark { "Dark Obsidian" } else { "Liquid Glass Daylight" },
                if dark { "Liquid Glass Daylight" } else { "Dark Obsidian" }
            ),
            group: "Theme",
        });
        entries.push(Entry { command: Command::SetTheme(Appearance::Light), label: "Theme: Light (Liquid Glass Daylight)".into(), group: "Theme" });
        entries.push(Entry { command: Command::SetTheme(Appearance::Dark), label: "Theme: Dark (Dark Obsidian)".into(), group: "Theme" });
        entries.push(Entry { command: Command::OpenCustomize, label: "Customize Appearance".into(), group: "Theme" });
        #[cfg(not(mobile))]
        if !self.mobile
            && let Some(snap) = self.outpost.snap.as_ref().filter(|s| s.paired.is_some())
        {
            let action = |action, label: &str| Entry { command: Command::Outpost(action), label: label.to_string(), group: "Outpost" };
            if snap.paused {
                entries.push(action(OutpostAction::Resume, "Resume Outpost"));
            } else {
                entries.push(action(OutpostAction::Pause, "Pause Outpost"));
            }
            entries.push(action(OutpostAction::Stop, "Stop Active Task"));
            entries.push(action(OutpostAction::Reconnect, "Reconnect Outpost"));
        }
        if !self.mobile {
            entries.push(Entry { command: Command::Go(PageKind::Outpost), label: "Open Outpost".into(), group: "Outpost" });
        }
        for agent in &self.agents {
            entries.push(Entry { command: Command::NewChatWith(agent.id.clone()), label: format!("Chat with {}", agent.name), group: "Agent" });
        }
        for chat in &self.sidebar.sessions {
            entries.push(Entry { command: Command::OpenChat(chat.id.clone()), label: chat.display_title().to_string(), group: "Chat" });
        }
        entries
    }

    /// What the palette shows for what is typed: the best matches first, at most [`MAX_RESULTS`].
    pub fn palette_results(&self) -> Vec<Entry> {
        let query = self.palette.as_ref().map(|p| p.input.text.trim().to_string()).unwrap_or_default();
        let mut scored: Vec<(i32, usize, Entry)> = self
            .palette_entries()
            .into_iter()
            .enumerate()
            .filter_map(|(order, entry)| {
                let by_label = score(&query, &entry.label);
                let by_group = score(&query, &format!("{} {}", entry.group, entry.label)).map(|s| s - 400);
                by_label.or(by_group).map(|s| (s, order, entry))
            })
            .collect();
        scored.sort_by_key(|(score, order, _)| (std::cmp::Reverse(*score), *order));
        scored.into_iter().take(MAX_RESULTS).map(|(_, _, entry)| entry).collect()
    }

    pub fn open_palette(&mut self) {
        self.menu = None;
        self.popover = None;
        self.palette = Some(Palette::new());
    }

    pub fn close_palette(&mut self) {
        self.palette = None;
    }

    /// Moves the highlight, wrapping at the ends.
    pub fn palette_move(&mut self, delta: i32) {
        let count = self.palette_results().len() as i32;
        if let Some(p) = self.palette.as_mut().filter(|_| count > 0) {
            p.selected = (p.selected as i32 + delta).rem_euclid(count) as usize;
        }
    }

    /// Runs the highlighted result.
    pub fn palette_run_selected(&mut self) {
        let selected = self.palette.as_ref().map(|p| p.selected).unwrap_or(0);
        if let Some(entry) = self.palette_results().into_iter().nth(selected) {
            self.palette_run(entry.command);
        }
    }

    pub fn palette_run(&mut self, command: Command) {
        self.close_palette();
        match command {
            Command::OpenChat(id) => self.open_chat(&id),
            Command::NewTab => self.open_new_tab(),
            Command::CloseTab => self.close_active_tab(),
            Command::DetachTab => {
                let id = self.tabs.active_tab().id;
                self.detach_tab(id);
            }
            Command::NewChat => self.new_chat(None),
            Command::NewChatWith(agent) => self.new_chat(Some(agent)),
            Command::Go(page) => self.open_page(page),
            Command::SetTheme(appearance) => self.set_global_appearance(appearance),
            Command::ToggleTheme => {
                let next = if self.prefs.appearance.dark() { Appearance::Light } else { Appearance::Dark };
                self.set_global_appearance(next);
            }
            Command::OpenCustomize => self.toggle_popover(Popover::Customize),
            #[cfg(not(mobile))]
            Command::Outpost(action) => self.outpost_do(action),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_substring_beats_letters_in_order_and_a_start_beats_a_middle() {
        let start = score("new", "New Chat").unwrap();
        let middle = score("chat", "New Chat").unwrap();
        let letters = score("nwct", "New Chat").unwrap();
        assert!(start > middle && middle > letters, "{start} {middle} {letters}");
        assert_eq!(score("zzz", "New Chat"), None);
        assert_eq!(score("tac", "New Chat"), None, "letters have to come in order");
        assert!(score("", "anything").is_some(), "nothing typed matches everything");
    }

    #[test]
    fn every_word_of_the_search_has_to_match() {
        assert!(score("pause out", "Pause Outpost").is_some());
        assert!(score("pause zebra", "Pause Outpost").is_none());
        assert!(score("outpost pause", "Pause Outpost").is_some(), "in any order");
    }
}
