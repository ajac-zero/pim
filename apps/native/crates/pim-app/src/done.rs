//! The sidebar's Done view: which chats it lists, its search, and reading older Done chats from Pim a page at a time.
//! `view/sidebar.rs` draws it. The rows it reads join the engine's chat list, so Live keeps them current like any other.

use std::collections::HashSet;
use std::sync::Arc;

use pim_client::model::Session;
use rune::{TextEdit, Tx};

use crate::hub::SEARCH_DELAY;
use crate::state::{Pim, line};

/// How many chats one page asks for, and how many rows the list shows before Show more.
const PAGE: u32 = 50;
const SHOWN: usize = 36;
/// How many pages one press reads to fill the list. Only a Pim without the Done filter needs more than one.
const PAGES: u32 = 10;

pub struct DoneView {
    pub open: bool,
    pub search: TextEdit,
    pub limit: usize,
    /// The search the pages read so far answer.
    asked: String,
    due: Option<f64>,
    /// Whether the first page has answered, and where the next one starts (`None` after the last).
    pub read: bool,
    next: Option<String>,
    pub loading: bool,
    pub error: Option<String>,
    /// Counts fresh reads, so an answer to an older one is ignored.
    generation: u64,
}

impl Default for DoneView {
    fn default() -> Self {
        DoneView {
            open: false,
            search: line(""),
            limit: SHOWN,
            asked: String::new(),
            due: None,
            read: false,
            next: None,
            loading: false,
            error: None,
            generation: 0,
        }
    }
}

impl DoneView {
    /// Whether Pim may hold Done chats that have not been read yet.
    pub fn has_more(&self) -> bool {
        !self.read || self.next.is_some()
    }

    /// Whether Pim has not been asked about the search as typed yet.
    pub fn pending(&self) -> bool {
        self.search.text.trim() != self.asked
    }
}

impl Pim {
    pub fn set_done_view(&mut self, open: bool) {
        if open == self.done_view.open {
            return;
        }
        self.done_view = DoneView { open, generation: self.done_view.generation + 1, ..DoneView::default() };
        if open {
            self.load_done();
        }
    }

    /// The Done chats in the list that match the search, most recently active first.
    pub fn done_chats(&self) -> Vec<&Session> {
        let query = self.done_view.search.text.trim().to_lowercase();
        let mut chats: Vec<&Session> = self.sidebar.done().filter(|c| c.display_title().to_lowercase().contains(&query)).collect();
        chats.sort_by_key(|c| std::cmp::Reverse(c.updated_at));
        chats
    }

    pub fn show_more_done(&mut self) {
        self.done_view.limit += SHOWN;
        if self.done_chats().len() < self.done_view.limit {
            self.load_done();
        }
    }

    /// Reads the next page of Done chats. Also the Retry of one that failed.
    pub fn load_done(&mut self) {
        if !self.done_view.loading && self.done_view.has_more() {
            self.load_done_pages(PAGES);
        }
    }

    /// Reads from the newest again: the search changed, or the list Live keeps was replaced.
    pub fn restart_done(&mut self) {
        self.done_view.generation += 1;
        self.done_view.read = false;
        self.done_view.next = None;
        self.done_view.loading = false;
        self.load_done();
    }

    fn load_done_pages(&mut self, pages: u32) {
        self.done_view.loading = true;
        self.done_view.error = None;
        let (generation, query, after) = (self.done_view.generation, self.done_view.asked.clone(), self.done_view.next.clone());
        self.run_with(
            move |c| c.done_page(PAGE, &query, after.as_deref()),
            move |s, page, _| {
                if s.done_view.generation != generation {
                    return;
                }
                // Merged here so the list is right at once, and by the engine so it stays right.
                Arc::make_mut(&mut s.sidebar).merge_rows(&page.sessions, &HashSet::new());
                if let Some(conn) = &s.conn {
                    conn.engine.merge_sidebar(page.sessions);
                }
                s.done_view.read = true;
                s.done_view.next = page.next_after;
                s.done_view.loading = false;
                if pages > 1 && s.done_view.next.is_some() && s.done_chats().len() < s.done_view.limit {
                    s.load_done_pages(pages - 1);
                }
            },
            move |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                if s.done_view.generation == generation {
                    s.done_view.loading = false;
                    s.done_view.error = Some(e.message());
                }
            },
        );
    }

    /// A changed search asks Pim once the typing pauses; the chats already here are filtered at once.
    pub fn done_tick(&mut self, now: f64, tx: &mut Tx) -> bool {
        if !self.done_view.open {
            return false;
        }
        if !self.done_view.pending() {
            self.done_view.due = None;
            return false;
        }
        let due = *self.done_view.due.get_or_insert(now + SEARCH_DELAY);
        if now < due {
            tx.wake_after(std::time::Duration::from_millis(100));
            return false;
        }
        self.done_view.due = None;
        self.done_view.asked = self.done_view.search.text.trim().to_string();
        self.done_view.limit = SHOWN;
        self.restart_done();
        true
    }
}
