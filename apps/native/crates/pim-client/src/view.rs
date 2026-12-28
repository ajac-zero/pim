//! What the app shows, and how Live updates change it: the sidebar's chat list and one open chat. All pure, so the
//! rules (`web/src/lib/live-view.ts`, `live-link.ts`) are tested without a socket.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use crate::live::LiveUpdate;
use crate::model::*;

/// The chats and coding threads the sidebar lists, most recently active first.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SidebarState {
    pub sessions: Vec<Session>,
    pub coding: Vec<CodingRow>,
    /// Where the next older page starts; `None` at the end of the list.
    pub next_after: Option<String>,
}

impl SidebarState {
    pub fn from_page(page: &SidebarPage) -> SidebarState {
        let mut state = SidebarState { sessions: Vec::new(), coding: page.coding.clone(), next_after: page.next_after.clone() };
        for row in &page.sessions {
            state.upsert(row);
        }
        state
    }

    /// One row put in its place: live rows say less than the snapshot did, so what the list knew is kept.
    pub fn upsert(&mut self, row: &SidebarRow) {
        let before = self.sessions.iter().position(|s| s.id == row.chat_id).map(|i| self.sessions.remove(i));
        let next = Session::from_row(row).merged_over(before.as_ref());
        self.sessions.push(next);
        self.sessions.sort_by_key(|s| std::cmp::Reverse(s.updated_at));
    }

    pub fn remove(&mut self, chat_id: &str) {
        self.sessions.retain(|s| s.id != chat_id);
    }

    /// Older pages arriving after the first was subscribed join the list, and say where the next one starts.
    pub fn merge_older(&mut self, page: &SidebarPage, deleted: &HashSet<String>) {
        self.merge_rows(&page.sessions, deleted);
        self.next_after = page.next_after.clone();
    }

    /// Rows read over HTTP join the list without undoing what Live said meanwhile: a chat already listed keeps the
    /// newer of the two rows, and one deleted since is not brought back.
    pub fn merge_rows(&mut self, rows: &[SidebarRow], deleted: &HashSet<String>) {
        for row in rows {
            if deleted.contains(&row.chat_id) {
                continue;
            }
            match self.sessions.iter().find(|s| s.id == row.chat_id) {
                Some(known) if known.updated_at > row.updated_at || (known.updated_at == row.updated_at && !known.kept) => {}
                _ => self.upsert(row),
            }
        }
    }

    pub fn session(&self, id: &str) -> Option<&Session> {
        self.sessions.iter().find(|s| s.id == id)
    }

    /// Active chats first, then the ones marked Done.
    pub fn active(&self) -> impl Iterator<Item = &Session> {
        self.sessions.iter().filter(|s| !s.done)
    }

    pub fn done(&self) -> impl Iterator<Item = &Session> {
        self.sessions.iter().filter(|s| s.done)
    }

    /// Applies a Live update of the `sidebar` topic. Returns the id of a chat deleted by it.
    pub fn apply(&mut self, update: &LiveUpdate) -> SidebarChange {
        let mut change = SidebarChange::default();
        for (kind, data) in events_of(update) {
            match kind.as_str() {
                "sidebar.summary" => {
                    if let Ok(row) = serde_json::from_value::<SidebarRow>(data) {
                        change.summaries.push((row.chat_id.clone(), row.busy));
                        self.upsert(&row);
                    }
                }
                "sidebar.deleted" => {
                    if let Some(id) = data.get("chatId").and_then(Value::as_str) {
                        self.remove(id);
                        change.deleted.push(id.to_string());
                    }
                }
                "coding.summary" => change.coding_changed = true,
                _ => {}
            }
        }
        change
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct SidebarChange {
    /// (chat, busy) of each summary applied: which chats are at work.
    pub summaries: Vec<(String, bool)>,
    pub deleted: Vec<String>,
    /// A coding thread changed: the app reads the list again.
    pub coding_changed: bool,
}

/// What a frame carries: one event, or a batch of a commit's. A coalesced `progress` is a partial message.
fn events_of(update: &LiveUpdate) -> Vec<(String, Value)> {
    if update.kind == "batch"
        && let Some(events) = update.data.get("events").and_then(Value::as_array)
    {
        return events
            .iter()
            .map(|e| (e.get("kind").and_then(Value::as_str).unwrap_or("").to_string(), e.get("data").cloned().unwrap_or(Value::Null)))
            .collect();
    }
    let kind = if update.kind == "progress" { "message.partial" } else { update.kind.as_str() };
    vec![(kind.to_string(), update.data.clone())]
}

/// Where reading the page before the oldest loaded message stands.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Earlier {
    #[default]
    Idle,
    Loading,
    /// The request failed, or its answer got no further back: only the person asks again.
    Failed,
}

/// One open chat: its committed messages, the answer being written, and what waits behind the run.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ChatView {
    pub id: String,
    /// Committed messages, oldest first.
    pub messages: Vec<Message>,
    /// The assistant message being written, if any: it replaces itself with each partial and ends with the committed one.
    pub writing: Option<Message>,
    pub queue: Vec<Queued>,
    /// Where older messages start; `None` once the first message is loaded.
    pub next_before: Option<String>,
    pub earlier: Earlier,
    pub live_cursor: Option<String>,
    /// Whether the sidebar says the chat is at work (a tool call that writes nothing for a while still is).
    pub busy: bool,
    /// What the agent says it is doing, by tool call id (`progress` notices).
    pub lines: HashMap<String, String>,
}

impl ChatView {
    pub fn from_page(id: &str, page: &ChatPage, busy: bool) -> ChatView {
        let mut view = ChatView {
            id: id.to_string(),
            queue: page.queue.clone(),
            next_before: page.next_before.clone(),
            live_cursor: page.live_cursor.clone(),
            busy,
            ..ChatView::default()
        };
        let committed: HashSet<&str> = page.messages.iter().filter(|m| !m.partial).map(|m| m.id.as_str()).collect();
        view.messages = page.messages.iter().filter(|m| !m.partial).cloned().collect();
        view.writing = page.messages.iter().rev().find(|m| m.partial && m.role == Role::Assistant && !committed.contains(m.id.as_str())).cloned();
        view
    }

    /// Whether the agent is working: the sidebar says so, or an answer is being written.
    pub fn running(&self) -> bool {
        self.busy || self.writing.is_some()
    }

    /// Whether the last request failed and the chat waits for the person to ask the model again (`POST …/retry`).
    pub fn can_retry(&self) -> bool {
        !self.running() && self.messages.last().is_some_and(|m| m.role == Role::Assistant && m.stop_reason.as_deref() == Some("error"))
    }

    /// Older messages, a page at a time.
    pub fn prepend(&mut self, page: &ChatPage) {
        let known: HashSet<String> = self.messages.iter().map(|m| m.id.clone()).collect();
        let mut older: Vec<Message> = page.messages.iter().filter(|m| !m.partial && !known.contains(&m.id)).cloned().collect();
        // A cursor that stays put, or a page of nothing new, is not the start of the chat, and asking again by itself
        // could go on for ever.
        let stuck = page.next_before.is_some() && (page.next_before == self.next_before || older.is_empty());
        self.earlier = if stuck { Earlier::Failed } else { Earlier::Idle };
        older.append(&mut self.messages);
        self.messages = older;
        self.next_before = page.next_before.clone();
    }

    /// Keeps what paging had got to when a newer snapshot of the chat replaces `held`: the older pages, which join
    /// where the snapshot's first message is among them, the cursor before them, and whether asking from it failed. A
    /// snapshot that does not reach back that far would leave a gap, so it stands alone and the pages are read again.
    pub fn keep_older(&mut self, held: &ChatView) {
        // A snapshot of the whole chat has nothing to take.
        if self.next_before.is_none() {
            return;
        }
        let Some(first) = self.messages.first() else { return };
        let Some(at) = held.messages.iter().position(|m| m.id == first.id) else { return };
        self.messages.splice(0..0, held.messages[..at].iter().cloned());
        self.next_before = held.next_before.clone();
        self.earlier = held.earlier;
    }

    /// The sidebar says whether the chat is at work. A run that ended while the last answer is still on screen keeps it
    /// until the committed message replaces it, so a finished reply never blinks out.
    pub fn set_busy(&mut self, busy: bool) {
        self.busy = busy;
    }

    /// The agent's line about a tool call (`notice` `progress`: `{ session, calls, text }`).
    pub fn apply_progress(&mut self, data: &Value) {
        if data.get("session").and_then(Value::as_str) != Some(self.id.as_str()) {
            return;
        }
        let (Some(text), Some(calls)) = (data.get("text").and_then(Value::as_str), data.get("calls").and_then(Value::as_array)) else { return };
        for call in calls.iter().filter_map(Value::as_str) {
            self.lines.insert(call.to_string(), text.to_string());
        }
    }

    /// Applies a Live update of this chat's topic. Returns whether anything on screen changed.
    pub fn apply(&mut self, update: &LiveUpdate) -> bool {
        let mut changed = false;
        for (kind, data) in events_of(update) {
            match kind.as_str() {
                "queue" => {
                    self.queue = data.get("items").and_then(|i| serde_json::from_value(i.clone()).ok()).unwrap_or_default();
                    changed = true;
                }
                "message.removed" => {
                    // A retry from a message took the chat back to it: what came after is no longer in the chat.
                    let gone: HashSet<String> = data
                        .get("ids")
                        .and_then(Value::as_array)
                        .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                        .unwrap_or_default();
                    self.messages.retain(|m| !gone.contains(&m.id));
                    changed = true;
                }
                "message" | "message.partial" => {
                    let Some(mut message) = data.get("message").and_then(|m| serde_json::from_value::<Message>(m.clone()).ok()) else { continue };
                    message.partial = data.get("partial").and_then(Value::as_bool).unwrap_or(false);
                    changed |= self.apply_message(message);
                }
                _ => {}
            }
        }
        self.live_cursor = Some(update.cursor.clone());
        changed
    }

    fn apply_message(&mut self, message: Message) -> bool {
        if message.partial {
            // Only an assistant answer is written live; the latest partial replaces the one before it.
            if message.role != Role::Assistant {
                return false;
            }
            self.writing = Some(message);
            return true;
        }
        if self.messages.iter().any(|m| m.id == message.id) {
            return false;
        }
        // A committed answer ends the one being written.
        if message.role == Role::Assistant {
            self.writing = None;
        }
        self.messages.retain(|m| m.id != message.id);
        self.messages.push(message);
        true
    }
}

/// A bounded cache of chat snapshots, so switching to a chat seen lately paints at once and Live replays only what was
/// missed. Least recently used goes first.
pub struct ChatCache {
    capacity: usize,
    /// Oldest use first.
    entries: Vec<(String, CachedChat)>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CachedChat {
    pub messages: Vec<Message>,
    pub queue: Vec<Queued>,
    pub next_before: Option<String>,
    pub earlier: Earlier,
    pub live_cursor: Option<String>,
}

/// How many chats the app keeps ready.
pub const CHAT_CACHE_SIZE: usize = 25;

impl ChatCache {
    pub fn new(capacity: usize) -> ChatCache {
        ChatCache { capacity: capacity.max(1), entries: Vec::new() }
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn get(&mut self, id: &str) -> Option<&CachedChat> {
        let at = self.entries.iter().position(|(k, _)| k == id)?;
        let entry = self.entries.remove(at);
        self.entries.push(entry);
        self.entries.last().map(|(_, v)| v)
    }

    pub fn put(&mut self, id: &str, chat: CachedChat) {
        self.entries.retain(|(k, _)| k != id);
        self.entries.push((id.to_string(), chat));
        if self.entries.len() > self.capacity {
            self.entries.remove(0);
        }
    }

    pub fn forget(&mut self, id: &str) {
        self.entries.retain(|(k, _)| k != id);
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

impl ChatView {
    pub fn to_cache(&self) -> CachedChat {
        CachedChat {
            messages: self.messages.clone(),
            queue: self.queue.clone(),
            next_before: self.next_before.clone(),
            // A request under way is the engine's to know about; only a failure outlasts the view.
            earlier: if self.earlier == Earlier::Failed { Earlier::Failed } else { Earlier::Idle },
            live_cursor: self.live_cursor.clone(),
        }
    }
}
